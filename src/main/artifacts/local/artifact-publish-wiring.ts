/**
 * Connects the publisher (`artifact-publish.ts`) to the app: the Design agent
 * session's paste, its links and turn ends, the artifact's record, and the push
 * that tells every window a Publish ended. Registered once per run, with the
 * other artifact detection (`artifact-detection.ts`).
 */

import { BrowserWindow, webContents } from 'electron';
import { IPC } from '../../../shared/ipc-channels';
import type { ArtifactPublishEndedEvent } from '../../../shared/types';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { agentRegistry } from '../../agent/agent-registry';
import { createChokepointReporter } from '../../analytics/handled-report';
import { getProjectDb } from '../../db/database';
import { TaskRepository } from '../../db/repositories/task-repository';
import { translatePasteSubmitError } from '../../ipc/helpers/paste-error-message';
import type { IpcContext } from '../../ipc/ipc-context';
import { broadcast } from '../../pop-out/window-broadcast';
import { PasteSubmitError } from '../../pty/terminal-submit';
import type { TransientTurnEndedPayload } from '../../pty/session-manager';
import { announceArtifactsChanged } from '../artifact-linking';
import type { PublishedArtifactLinks } from '../artifact-detection';
import { designAgentBrief, forgetBriefing } from '../design-agent-prompt';
import { createArtifactPublisher, setActiveArtifactPublisher, type BoundPublish } from './artifact-publish';
import { reportPublishWithoutLink } from './artifact-publish-report';
import { localArtifactEvents, refreshLocalArtifactIndex } from './local-artifact-service';
import { publishButtonsShown } from './publish-buttons-shown';
import { publishButtonKey } from '../../../shared/artifacts/local-artifacts';

const artifactPublishReporter = createChokepointReporter('artifact_publish');

async function bindPublished(context: IpcContext, publish: BoundPublish): Promise<void> {
  const artifact = await publish.store.setPublished(publish.taskId, publish.artifactId, {
    url: publish.url,
    version: publish.version,
    form: publish.form,
    files: publish.files,
    ...(publish.accountId ? { accountId: publish.accountId } : {}),
    publishedAt: new Date().toISOString(),
  });
  if (!artifact) throw new RefusalError('That artifact is gone.');
  const { changed } = await refreshLocalArtifactIndex(publish.store, new TaskRepository(getProjectDb(publish.projectId)), publish.taskId);
  if (changed) announceArtifactsChanged(context, publish.projectId, publish.taskId);
  localArtifactEvents.emit('changed', { projectId: publish.projectId, taskId: publish.taskId, artifactId: publish.artifactId, version: null });
}

/** Whether a window the person can see, not minimized or hidden, shows this Publish button. */
function publishButtonOnScreen(projectId: string, taskId: string, artifactId: string, version: number): boolean {
  return publishButtonsShown.windowsShowing(publishButtonKey(projectId, taskId, artifactId, version)).some((windowId) => {
    const contents = webContents.fromId(windowId);
    const window = contents && !contents.isDestroyed() ? BrowserWindow.fromWebContents(contents) : null;
    return window !== null && !window.isDestroyed() && window.isVisible() && !window.isMinimized();
  });
}

async function submitPublish(context: IpcContext, sessionId: string, payload: string): Promise<void> {
  const agentName = context.sessionManager.getSessionAgentName(sessionId);
  const adapter = agentName ? agentRegistry.get(agentName) : undefined;
  try {
    await context.terminalSubmit.submitContent(sessionId, payload, {
      bracketed: true,
      source: 'artifact-publish',
      verifier: adapter?.getSubmissionVerifier?.('paste') ?? undefined,
    });
  } catch (caught) {
    if (caught instanceof PasteSubmitError) {
      // refusal-wrap-ok: classified as the paste engine's own refusal just above.
      throw new RefusalError(translatePasteSubmitError(caught), { cause: caught });
    }
    throw caught;
  }
}

export function registerArtifactPublishing(context: IpcContext): void {
  const publisher = createArtifactPublisher({
    now: () => Date.now(),
    setTimer: (run, delayMs) => setTimeout(run, delayMs),
    clearTimer: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
    submit: (sessionId, payload) => submitPublish(context, sessionId, payload),
    briefFor: designAgentBrief,
    briefed: forgetBriefing,
    accountOf: (sessionId) => context.sessionManager.getSession(sessionId)?.accountId ?? null,
    taskTitleOf: (projectId, taskId) => new TaskRepository(getProjectDb(projectId)).getById(taskId)?.title ?? null,
    buttonShown: publishButtonOnScreen,
    bind: (publish) => bindPublished(context, publish),
    ended: (event: ArtifactPublishEndedEvent) => broadcast(context.mainWindow, IPC.ARTIFACTS_PUBLISH_ENDED, event),
    report: (error, stage) => artifactPublishReporter.report(error, { tags: { stage } }),
    reportNoLink: (sessionId, failure, publishTool) => reportPublishWithoutLink({
      failure,
      agent: context.sessionManager.getSessionAgentName(sessionId) ?? 'unknown',
      publishTool,
    }),
  });
  setActiveArtifactPublisher(publisher);

  // The publish tool's own hook names the link. The message trail reads no transient session, so
  // a link only quoted in the Design agent's reply never arrives, and the hook is the one source.
  context.sessionManager.on('artifact-links', (sessionId: string, published: PublishedArtifactLinks) => publisher.onLinks(sessionId, published.urls));
  context.sessionManager.on('artifact-publish-no-link', (sessionId: string) => publisher.onPublishWithoutLink(sessionId));
  // A Design agent's session is transient, so its turn ends on the transient event, never 'turn-ended'.
  context.sessionManager.on('transient-turn-ended', (payload: TransientTurnEndedPayload) => publisher.onTurnEnded(payload.sessionId, payload.turnStartedAt));
  context.sessionManager.on('exit', (sessionId: string) => publisher.onSessionGone(sessionId, context.sessionManager.agentDiedUnasked(sessionId)));
  // `endDesignAgentSession` removes the row before its exit lands, so a removal is an end of ours and
  // never a failure. A sweep, a quit and a lost host keep the row, so the `exit` above judges those.
  context.sessionManager.on('session-removed', (sessionId: string) => publisher.onSessionGone(sessionId));
}
