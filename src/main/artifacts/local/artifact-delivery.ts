/**
 * Deliver what the Artifacts view sends (#1370): notes, an Edit, or a New
 * canvas ask. It goes to the Design agent's session when one is set ([35],
 * `design-agent.ts`), else pasted into the task's running agent, else held for
 * the task's next agent, as a Changes comment is (`send-comment.ts`).
 *
 * The view's capture, with each note's numbered mark drawn on it, is written
 * next to the session's other captures and named to the agent by path. A held
 * message and a project on a host carry the notes as text only: a file on this
 * computer is not where that agent will run.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { IpcContext } from '../../ipc/ipc-context';
import type { ArtifactBoardSize, ArtifactNoteInput, ArtifactNoteRect, ArtifactSendInput, ArtifactSendResult, LocalArtifact } from '../../../shared/types';
import { VIEWER_MAX_STROKES } from '../../../shared/artifacts/artifact-viewer-protocol';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { holdTaskMessage } from '../../held-messages/held-messages';
import { getProjectDb } from '../../db/database';
import { SentSessionMessageRepository } from '../../db/repositories/sent-session-message-repository';
import { pathForAgent, sessionCaptureDir } from '../../ipc/helpers/session-captures';
import { translatePasteSubmitError } from '../../ipc/helpers/paste-error-message';
import { PasteSubmitError } from '../../pty/terminal-submit';
import { agentRegistry } from '../../agent/agent-registry';
import { remoteGitRunnerFor } from '../../git/remote-git';
import { buildEditMessage, buildNotesMessage, type ArtifactMessageBrief } from './artifact-messages';
import { closeArtifactBuild } from './artifact-builds';
import { designAgentBrief, forgetBriefing } from '../design-agent-prompt';
import { guideDelivery, type GuideConversation } from '../design-guide-delivery';
import { designGuideText } from '../../../shared/artifacts/design-guide';
import { createChokepointReporter } from '../../analytics/handled-report';
import type { LocalArtifactStore } from './local-artifact-store';

const MAX_NOTES = 50;
const MAX_NOTE_CHARS = 4_000;
const MAX_CAPTURE_BYTES = 20 * 1024 * 1024;

/** A held message's conversation: the next agent's, which exists nowhere yet. */
const NO_CONVERSATION: GuideConversation = { id: null, reportsCompaction: false };

export interface ArtifactDeliveryScope {
  projectId: string;
  projectPath: string;
  taskId: string;
  store: LocalArtifactStore;
  /** The Design agent's session to paste into, started when there is none yet; null when no Design agent is set. */
  designAgentSession: () => Promise<string | null>;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function checkedRect(value: unknown): ArtifactNoteRect | undefined {
  const rect = typeof value === 'object' && value !== null ? value as Record<string, unknown> : null;
  return rect && isFiniteNumber(rect.x) && isFiniteNumber(rect.y) && isFiniteNumber(rect.width) && isFiniteNumber(rect.height)
    ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
    : undefined;
}

function checkedBoardSize(value: unknown): ArtifactBoardSize | undefined {
  const size = typeof value === 'object' && value !== null ? value as Record<string, unknown> : null;
  return size && isFiniteNumber(size.width) && isFiniteNumber(size.height) && size.width > 0 && size.height > 0
    ? { width: size.width, height: size.height }
    : undefined;
}

/** The renderer's notes, checked: a malformed note never reaches the agent's prompt. */
export function checkedNotes(value: unknown): ArtifactNoteInput[] {
  if (!Array.isArray(value)) return [];
  const notes: ArtifactNoteInput[] = [];
  for (const entry of value.slice(0, MAX_NOTES)) {
    if (typeof entry !== 'object' || entry === null) continue;
    const note = entry as Record<string, unknown>;
    if (typeof note.text !== 'string' || note.text.trim() === '' || !isFiniteNumber(note.number)) continue;
    const board = isFiniteNumber(note.board) && note.board >= 0 ? Math.floor(note.board) : null;
    const rect = checkedRect(note.rect);
    const drawn = Array.isArray(note.drawn)
      ? note.drawn.slice(0, VIEWER_MAX_STROKES).map(checkedRect).filter((shape): shape is ArtifactNoteRect => shape !== undefined)
      : [];
    const boardSize = drawn.length > 0 ? checkedBoardSize(note.boardSize) : undefined;
    notes.push({
      number: Math.floor(note.number),
      text: note.text.slice(0, MAX_NOTE_CHARS),
      board,
      ...(typeof note.boardTitle === 'string' ? { boardTitle: note.boardTitle.slice(0, 200) } : {}),
      ...(typeof note.selector === 'string' ? { selector: note.selector.slice(0, 300) } : {}),
      ...(typeof note.elementText === 'string' ? { elementText: note.elementText.slice(0, 120) } : {}),
      ...(rect ? { rect } : {}),
      ...(drawn.length > 0 ? { drawn } : {}),
      ...(boardSize ? { boardSize } : {}),
      ...(note.version === 'original' || (isFiniteNumber(note.version) && note.version >= 1) ? { version: note.version === 'original' ? 'original' as const : Math.floor(note.version) } : {}),
    });
  }
  return notes;
}

function checkedInput(raw: unknown): ArtifactSendInput {
  if (typeof raw !== 'object' || raw === null) throw new RefusalError('Write a note first');
  const input = raw as Record<string, unknown>;
  const kind = input.kind;
  if (kind !== 'notes' && kind !== 'edit') throw new RefusalError('Write a note first');
  const artifactId = typeof input.artifactId === 'string' ? input.artifactId : null;
  const version = input.version === 'original' ? 'original' as const : isFiniteNumber(input.version) && input.version >= 1 ? Math.floor(input.version) : null;
  const notes = checkedNotes(input.notes);
  if (kind === 'notes' && notes.length === 0) throw new RefusalError('Write a note first');
  if (artifactId === null) throw new RefusalError('That artifact is gone.');
  const capture = typeof input.capturePngBase64 === 'string' && input.capturePngBase64.length > 0 ? input.capturePngBase64 : undefined;
  return { kind, artifactId, version, notes, ...(capture ? { capturePngBase64: capture } : {}) };
}

/** The capture written beside the session's others, named as the agent will see it. */
async function writeCapture(context: IpcContext, projectPath: string, sessionId: string, pngBase64: string): Promise<{ absolutePath: string; agentPath: string } | null> {
  const bytes = Buffer.from(pngBase64, 'base64');
  if (bytes.length === 0 || bytes.length > MAX_CAPTURE_BYTES) return null;
  const captureDir = sessionCaptureDir(projectPath, sessionId);
  await fs.promises.mkdir(captureDir, { recursive: true });
  const absolutePath = path.join(captureDir, `artifact-${Date.now()}.png`);
  await fs.promises.writeFile(absolutePath, bytes);
  const agentCwd = context.sessionManager.getSessionCommandCwd(sessionId) ?? projectPath;
  return { absolutePath, agentPath: pathForAgent(agentCwd, absolutePath).split(path.sep).join('/') };
}

function messageFor(input: ArtifactSendInput, artifact: LocalArtifact, capturePath: string | null, about: ArtifactMessageBrief): string {
  if (input.kind === 'edit') return buildEditMessage(artifact, input.notes, capturePath, about);
  return buildNotesMessage(artifact, input.version, input.notes, capturePath, about);
}

/** The conversation a session's messages go to, for the guide's delivery record. */
export function guideConversationOf(context: IpcContext, sessionId: string): GuideConversation {
  const agentName = context.sessionManager.getSessionAgentName(sessionId);
  const adapter = agentName ? agentRegistry.get(agentName) : undefined;
  return {
    id: context.sessionManager.getSession(sessionId)?.agentSessionId ?? null,
    reportsCompaction: adapter?.reportsCompaction === true,
  };
}

const artifactPromptReporter = createChokepointReporter('local_artifacts');

/**
 * Deliver with the notes kept as the next version's prompt, which the Timeline shows. They are
 * written first, since an agent may save before the send returns, and taken back when it fails.
 * A prompt that could not be written never stops the send: the version then says "No prompt".
 */
async function keepingPrompt(scope: ArtifactDeliveryScope, input: ArtifactSendInput & { artifactId: string }, deliver: () => Promise<void>): Promise<void> {
  const notes = input.notes.map((note) => note.text.trim());
  const keep = async (work: () => Promise<void>): Promise<void> => {
    if (notes.length === 0) return;
    try {
      await work();
    } catch (error) {
      artifactPromptReporter.report(error, { tags: { stage: 'prompt' } });
    }
  };
  await keep(() => scope.store.addPendingPrompt(scope.taskId, input.artifactId, notes));
  try {
    await deliver();
  } catch (caught) {
    await keep(() => scope.store.dropPendingPrompt(scope.taskId, input.artifactId, notes));
    throw caught;
  }
}

/** The last delivery asked for, per project and task. */
const lastDelivery = new Map<string, Promise<unknown>>();

/**
 * Deliver what the view sent, after what it sent before (`inDeliveryOrder`). The view never waits
 * on a send, so several can be asked for while the agent is still starting.
 * They reach it one at a time and in order, or two pastes would mix in its
 * prompt. One that fails does not stop the next.
 */
export function sendArtifactMessage(context: IpcContext, scope: ArtifactDeliveryScope, rawInput: unknown): Promise<ArtifactSendResult> {
  return inDeliveryOrder(scope.projectId, scope.taskId, () => deliverArtifactMessage(context, scope, rawInput));
}

/** Run `deliver` after every delivery asked for before it on the task, a Publish's paste included. */
export function inDeliveryOrder<T>(projectId: string, taskId: string, deliver: () => Promise<T>): Promise<T> {
  const key = `${projectId}:${taskId}`;
  const previous = lastDelivery.get(key);
  // report-ok: each delivery's rejection goes to its own caller, the IPC handler, which reports it
  const delivery = previous ? previous.then(deliver, deliver) : deliver();
  lastDelivery.set(key, delivery);
  const forget = (): void => {
    if (lastDelivery.get(key) === delivery) lastDelivery.delete(key);
  };
  // report-ok: the same rejection goes to the caller, which reports it
  delivery.then(forget, forget);
  return delivery;
}

async function deliverArtifactMessage(context: IpcContext, scope: ArtifactDeliveryScope, rawInput: unknown): Promise<ArtifactSendResult> {
  const input = checkedInput(rawInput);
  const artifact = await scope.store.get(scope.taskId, input.artifactId);
  if (!artifact) throw new RefusalError('That artifact is gone.');
  if (input.kind === 'edit' && !artifact.original) throw new RefusalError('That artifact has no Original to build from.');

  // The Design agent first, then the task's own running agent.
  const designSessionId = await scope.designAgentSession();
  let sessionId = designSessionId;
  if (!sessionId) {
    const live = context.sessionManager.findLiveSessionByTaskId(scope.taskId);
    sessionId = live && context.sessionManager.isWritable(live.id) ? live.id : null;
    // Its agent exited and left its shell open. It is retired as the absence sweep would, so the
    // message waits for the task's next agent rather than running in that shell.
    if (sessionId && await context.sessionManager.hasAgentLeft(sessionId)) {
      context.sessionManager.retireAgentlessSession(sessionId);
      if (context.sessionManager.isWritable(sessionId)) throw new RefusalError('The agent just exited. Try again in a minute.');
      sessionId = null;
    }
  }

  const guide = designGuideText(context.configManager.load().artifacts?.designGuide);
  if (!sessionId) {
    const message = messageFor(input, artifact, null, { guide: guideDelivery(scope.projectId, null, guide, NO_CONVERSATION).guide });
    // A second press of Edit before an agent runs asks for the same thing
    // again. The next agent gets one copy, not two.
    const alreadyHeld = new SentSessionMessageRepository(getProjectDb(scope.projectId))
      .listHeldForTask(scope.taskId)
      .some((held) => held.message === message);
    if (alreadyHeld) return { outcome: 'held', sessionId: null };
    await keepingPrompt(scope, input, async () => {
      const outcome = holdTaskMessage(context, { projectId: scope.projectId, taskId: scope.taskId, message });
      if (outcome.status === 'refused') throw new RefusalError(outcome.error);
    });
    return { outcome: 'held', sessionId: null };
  }
  const session = sessionId;

  const isRemoteProject = remoteGitRunnerFor(scope.projectPath) !== null;
  const capture = input.capturePngBase64 && !isRemoteProject
    ? await writeCapture(context, scope.projectPath, sessionId, input.capturePngBase64)
    : null;
  const agentName = context.sessionManager.getSessionAgentName(sessionId);
  const adapter = agentName ? agentRegistry.get(agentName) : undefined;
  const guideNow = guideDelivery(scope.projectId, sessionId, guide, guideConversationOf(context, sessionId));
  const payload = messageFor(input, artifact, capture?.agentPath ?? null, {
    brief: designSessionId ? designAgentBrief(designSessionId) : null,
    guide: guideNow.guide,
  });
  const verifier = adapter?.getSubmissionVerifier?.('paste') ?? undefined;
  // The notes ask for a new version, even when the agent takes them inside the turn it is in.
  // Before the paste, whose confirmation can come after the agent's answering save.
  closeArtifactBuild(scope.projectId, scope.taskId, input.artifactId);
  try {
    await keepingPrompt(scope, input, () => context.terminalSubmit.submitContent(session, payload, {
      bracketed: true,
      source: 'artifact-notes',
      // A person's own notes on an artifact they are looking at. An Edit with none is Kangentic's text.
      ...(input.notes.length > 0 ? { origin: 'person' as const } : {}),
      verifier,
    }));
  } catch (caught) {
    // An Edit with no notes is Kangentic's text, recorded with its guide before the paste. The
    // paste's own failure takes that record back (`TerminalSubmit`, `recordKangenticTypedFailed`).
    if (capture) {
      // report-ok: removing an unread capture file; a miss leaves one file the session's cleanup removes
      await fs.promises.rm(capture.absolutePath, { force: true }).catch(() => undefined);
    }
    if (caught instanceof PasteSubmitError) {
      // refusal-wrap-ok: classified as the paste engine's own refusal just above.
      throw new RefusalError(translatePasteSubmitError(caught), { cause: caught });
    }
    throw caught;
  }
  if (designSessionId) forgetBriefing(designSessionId);
  guideNow.delivered();
  return { outcome: 'sent', sessionId };
}
