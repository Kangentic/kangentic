/**
 * The one way Kangentic itself puts an artifact on a task (#1056): a link an
 * agent published, or one found in its messages or its terminal. A person's
 * edit and an agent's MCP call write through `TaskRepository.update`'s
 * `artifactChanges` instead, and announce themselves the way any other task
 * edit does.
 *
 * Mirrors PR linking (`pr/pr-linking.ts`): resolve the task from a task id or
 * a live session, write, and tell the board on the quiet channel. Detection is
 * the app keeping a task's links current on its own, so it never raises "Task
 * updated by agent".
 */

import { IPC } from '../../shared/ipc-channels';
import type { Task, TaskArtifactInput, TaskArtifactSource } from '../../shared/types';
import { createChokepointReporter } from '../analytics/handled-report';
import { getExistingProjectDb } from '../db/database';
import { getProjectRepos } from '../ipc/helpers/project-repos';
import type { IpcContext } from '../ipc/ipc-context';
import { sendToRenderer } from '../ipc/send-to-renderer';
import { reportUnrecognisedArtifactDomains } from './artifact-domain-report';
import { isArtifactPublishLink } from './local/artifact-publish';

const artifactLinkReporter = createChokepointReporter('artifact_link');

export interface LinkArtifactsOptions {
  /** The task, by id. */
  taskId?: string;
  /** Or the session that produced the links. A Command Terminal has no task, so its links go nowhere. */
  sessionId?: string;
  /** Defaults to the session's project, else the open one. */
  projectId?: string | null;
  artifacts: readonly TaskArtifactInput[];
  /** `publish` for an agent's own publish, `detected` for a link read out of text. */
  source: TaskArtifactSource;
}

/** Add `artifacts` to the task and tell the board. Returns the task when something was added or named, else null. */
export function linkArtifacts(context: IpcContext, options: LinkArtifactsOptions): Task | null {
  const sessionId = options.sessionId;
  // A link a Publish made is its local artifact's page, not a new link on the task.
  const offered = sessionId
    ? options.artifacts.filter((artifact) => !isArtifactPublishLink(sessionId, artifact.url))
    : options.artifacts;
  if (offered.length === 0) return null;

  const session = sessionId ? context.sessionManager.getSession(sessionId) : undefined;
  // A Design agent's session is transient, but it works for the task it names.
  const designedTaskId = sessionId ? context.sessionManager.getDesignAgentFor(sessionId) : undefined;
  if (session?.transient && !designedTaskId) return null;

  const projectId = options.projectId
    ?? (sessionId ? context.sessionManager.getSessionProjectId(sessionId) : null)
    ?? context.currentProjectId;
  if (!projectId) return null;

  let repos: ReturnType<typeof getProjectRepos>;
  try {
    // A deleted project, whose database file is gone. Opening it would make a new one.
    if (!getExistingProjectDb(projectId)) return null;
    repos = getProjectRepos(context, projectId);
  } catch (error) {
    // The link is lost. A quit is skipped by the reporter, and so is a file that cannot be
    // opened, which the open's own notifier reported. A closed database opens again here.
    artifactLinkReporter.report(error, { tags: { link_source: options.source } });
    return null;
  }
  const { tasks } = repos;

  const taskId = options.taskId
    ?? designedTaskId
    ?? (sessionId ? context.sessionManager.getSessionTaskId(sessionId) : undefined)
    ?? (sessionId ? tasks.getBySessionId(sessionId)?.id : undefined);
  if (!taskId) return null;

  // The task's own local artifact pages, quoted later by any agent, stay off its links too.
  const localPages = new Set((tasks.getById(taskId)?.local_artifacts ?? []).flatMap((summary) => (summary.published ? [summary.published.url] : [])));
  const kept = localPages.size > 0 ? offered.filter((artifact) => !localPages.has(artifact.url)) : offered;
  if (kept.length === 0) return null;

  // A publish records the account its session ran on (task #1248), so the task can say which
  // account holds each link once a move has spread them over two. The id only, never an email.
  const accountId = options.source === 'publish' ? session?.accountId ?? undefined : undefined;
  const artifacts = accountId ? kept.map((artifact) => ({ ...artifact, accountId })) : [...kept];
  const result = tasks.applyArtifactChanges(taskId, { add: artifacts, source: options.source });
  if (!result?.changed) return null;

  reportUnrecognisedArtifactDomains(result.added.map((artifact) => artifact.url), options.source);
  announceArtifactsChanged(context, projectId, taskId);
  return tasks.getById(taskId) ?? null;
}

/**
 * Tell the board a task's artifacts changed, without a toast. The renderer
 * reloads its tasks on this channel exactly as it does for a PR link the app
 * resolved on its own; the monitor and a paired phone hear the board event.
 */
export function announceArtifactsChanged(context: IpcContext, projectId: string, taskId: string): void {
  sendToRenderer(context.mainWindow, IPC.TASK_PR_LINK_CHANGED, projectId);
  context.boardEvents.emitBoardChanged({ projectId, change: 'task-updated', ids: [taskId] });
}
