/**
 * Send a saved prompt to an agent that is already running, or hold it for a
 * task's next agent. A new Command Terminal that opens with a prompt is the
 * other way in, through `startCommandTerminal`; both read the prompt here.
 *
 * A task with a live agent gets the prompt pasted, as a person's own message.
 * A task with none gets it held (src/main/held-messages), so its next agent
 * opens with it. A Command Terminal always has its agent, so a send to one is
 * never held.
 */

import type { IpcContext } from '../ipc/ipc-context';
import type { BoardPromptSendResult } from '../../shared/types';
import { resolveBoardPrompts } from '../../shared/board/board-prompts';
import { isCommandTerminalSession } from '../../shared/sessions/session-owner';
import { RefusalError } from '../../shared/error-reporting/refusal';
import { getProjectRepos, resolveProjectContext } from '../ipc/helpers/project-repos';
import { translatePasteSubmitError } from '../ipc/helpers/paste-error-message';
import { PasteSubmitError } from '../pty/terminal-submit';
import { agentRegistry } from '../agent/agent-registry';
import { holdTaskMessage } from '../held-messages/held-messages';

const SUBMIT_SOURCE = 'board-prompt';

/**
 * The message of the prompt `promptId` saved in the project at `projectPath`,
 * built-in included, with its line endings made `\n`. Refused when it is gone.
 */
export function resolveSavedPromptMessage(context: IpcContext, projectPath: string, promptId: unknown): string {
  if (typeof promptId !== 'string' || promptId.length === 0) throw new RefusalError('Pick a saved prompt.');
  const prompts = resolveBoardPrompts(context.configManager.loadProjectOverrides(projectPath)?.boardPrompts);
  const body = prompts.find((prompt) => prompt.id === promptId)?.body;
  if (body === undefined) throw new RefusalError('That prompt is no longer saved in this project.');
  return body.replace(/\r\n?/g, '\n');
}

/** Paste `message` into a running agent as a person's own message. */
async function pasteIntoAgent(context: IpcContext, sessionId: string, message: string): Promise<void> {
  const agentName = context.sessionManager.getSessionAgentName(sessionId);
  const adapter = agentName ? agentRegistry.get(agentName) : undefined;
  const verifier = adapter?.getSubmissionVerifier?.('paste') ?? undefined;
  try {
    await context.terminalSubmit.submitContent(sessionId, message, {
      bracketed: true,
      source: SUBMIT_SOURCE,
      // The person picked the prompt from a menu, so it is their message.
      origin: 'person',
      verifier,
    });
  } catch (caught) {
    if (caught instanceof PasteSubmitError) {
      // refusal-wrap-ok: classified as the paste engine's own refusal just above.
      throw new RefusalError(translatePasteSubmitError(caught), { cause: caught });
    }
    throw caught;
  }
}

/** Send a saved prompt to a task's agent, or hold it for the task's next one. */
export async function sendBoardPromptToTask(
  context: IpcContext,
  taskId: string,
  promptId: string,
  projectId?: string | null,
): Promise<BoardPromptSendResult> {
  const { projectId: resolvedProjectId, projectPath } = resolveProjectContext(context, projectId);
  if (!resolvedProjectId || !projectPath) throw new RefusalError('No project is open');
  const message = resolveSavedPromptMessage(context, projectPath, promptId);
  const task = getProjectRepos(context, resolvedProjectId).tasks.getById(taskId);
  if (!task) throw new RefusalError('Task not found');

  // Liveness, not `task.session_id`: a paused agent's id can outlive its PTY.
  const liveSession = context.sessionManager.findLiveSessionByTaskId(taskId);
  const sessionId = liveSession && context.sessionManager.isWritable(liveSession.id) ? liveSession.id : null;
  if (!sessionId) {
    // holdTaskMessage refuses Done, archived and over-long messages with its own reason.
    const outcome = holdTaskMessage(context, { projectId: resolvedProjectId, taskId, message });
    if (outcome.status === 'refused') throw new RefusalError(outcome.error);
    return { outcome: 'held' };
  }
  await pasteIntoAgent(context, sessionId, message);
  return { outcome: 'sent' };
}

/** Send a saved prompt to a running Command Terminal. */
export async function sendBoardPromptToCommandTerminal(
  context: IpcContext,
  sessionId: unknown,
  promptId: unknown,
): Promise<BoardPromptSendResult> {
  // Both ids arrive from IPC unchecked: a missing session reads as an ended one, and
  // resolveSavedPromptMessage refuses a missing prompt id.
  const session = typeof sessionId === 'string' ? context.sessionManager.getSession(sessionId) : undefined;
  // The terminal's own project, never the current one: the panel may be in a detached window.
  const projectPath = session && isCommandTerminalSession(session) && session.projectId
    ? resolveProjectContext(context, session.projectId).projectPath
    : null;
  if (!session || !projectPath) throw new RefusalError('That Command Terminal is no longer running.');
  const message = resolveSavedPromptMessage(context, projectPath, promptId);
  if (!context.sessionManager.isWritable(session.id)) throw new RefusalError('That Command Terminal is still starting. Try again in a moment.');
  await pasteIntoAgent(context, session.id, message);
  return { outcome: 'sent' };
}
