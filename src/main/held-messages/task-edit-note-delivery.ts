/**
 * Whether a task has an agent, and how a note about another session's edit to
 * the task reaches it (#1501). The note itself is built in
 * `agent/commands/task-edit-note.ts`.
 *
 * A running agent gets the note once its turn ends, in order with the
 * column's own messages, the way a git action's failure reaches it
 * (`git-actions/failure-delivery.ts`). A paste that never reached the agent is
 * held instead, so the note is never lost. An agent that ran before and is not
 * running now, or one still starting or queued, gets it held for its next
 * start: a resume never sends the description again (`resolveSpawnIntent`). A
 * task whose agent never started gets nothing, since its first agent reads the
 * description anyway.
 *
 * A starting agent's note is held with no `sentToSession`. The hold hands it to
 * the live session (`flushHeldIfLive`), whose paste waits for the first turn
 * end, or it goes at the session's first `running` status. Only an agent a
 * task's opening resumed keeps it until that agent ends a turn
 * (`deferHeldUntilTurnEnd`): `sentToSession` would spend a paid turn on it, and
 * only a person's message may do that.
 */

import type { IpcContext } from '../ipc/ipc-context';
import type { SwimlaneRole, Task } from '../../shared/types';
import { getProjectDb } from '../db/database';
import { SessionRepository } from '../db/repositories/session-repository';
import { SwimlaneRepository } from '../db/repositories/swimlane-repository';
import { isResumeEligible } from '../transition-engine/spawn-intent';
import { pasteAgentMessageInBackground } from '../automations/turn-end/agent-message-delivery';
import { agentCanRun, type TaskAgentState } from '../agent/commands/task-edit-note';
import { holdTaskMessage } from './held-messages';

/** The task's agent state, with the live session it was read from when there is one. */
function readAgentState(
  context: IpcContext,
  projectId: string,
  task: Task,
  knownRole: SwimlaneRole | null | undefined,
): { state: TaskAgentState; liveSessionId: string | null } {
  const { sessionManager } = context;
  const live = sessionManager.findLiveSessionByTaskId(task.id);
  if (live) {
    if (live.status === 'queued') return { state: 'queued', liveSessionId: live.id };
    if (!sessionManager.isWritable(live.id) || sessionManager.agentStartPending(live.id)) return { state: 'starting', liveSessionId: live.id };
    return { state: 'running', liveSessionId: live.id };
  }
  if (task.archived_at !== null) return { state: 'none', liveSessionId: null };
  const projectDatabase = getProjectDb(projectId);
  const role = knownRole !== undefined ? knownRole : (new SwimlaneRepository(projectDatabase).getById(task.swimlane_id)?.role ?? null);
  if (!agentCanRun(task, role)) return { state: 'none', liveSessionId: null };
  const latest = new SessionRepository(projectDatabase).getLatestForTask(task.id);
  if (latest?.status === 'queued') return { state: 'queued', liveSessionId: null };
  return { state: isResumeEligible(latest) ? 'suspended' : 'none', liveSessionId: null };
}

/**
 * The task's agent, from the live registry first and its session records
 * after. Never `task.session_id`, which drifts. A task in To Do or Done, or
 * archived, has none: no agent runs there. `role` is its column's role when
 * the caller already holds it; omitted, it is read.
 */
export function taskAgentState(context: IpcContext, projectId: string, task: Task, role?: SwimlaneRole | null): TaskAgentState {
  return readAgentState(context, projectId, task, role).state;
}

/** Send the note to the task's agent, and say which state it was routed by. */
export function deliverTaskEditNote(context: IpcContext, projectId: string, task: Task, note: string): TaskAgentState {
  const { state, liveSessionId } = readAgentState(context, projectId, task, undefined);
  if (state === 'none') return state;
  const hold = (): void => {
    const held = holdTaskMessage(context, { projectId, taskId: task.id, message: note });
    if (held.status === 'refused') console.warn(`[held-messages] An edit note for task #${task.display_id} was not held: ${held.error}`);
  };
  // Only a running agent is pasted to now: every other state holds the note for the next start.
  if (state !== 'running' || liveSessionId === null) {
    hold();
    return state;
  }
  pasteAgentMessageInBackground(context, {
    taskId: task.id,
    sessionId: liveSessionId,
    message: note,
    onOutcome: (report) => {
      if (report.outcome !== 'confirmed' && report.textReachedAgent === false) hold();
    },
  });
  return state;
}
