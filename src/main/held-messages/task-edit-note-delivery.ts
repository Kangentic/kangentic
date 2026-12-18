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
import type { Task } from '../../shared/types';
import { getProjectDb } from '../db/database';
import { SessionRepository } from '../db/repositories/session-repository';
import { SwimlaneRepository } from '../db/repositories/swimlane-repository';
import { isResumeEligible } from '../transition-engine/spawn-intent';
import { pasteAgentMessageInBackground } from '../automations/turn-end/agent-message-delivery';
import type { TaskAgentState } from '../agent/commands/task-edit-note';
import { holdTaskMessage } from './held-messages';

/**
 * The task's agent, from the live registry first and its session records
 * after. Never `task.session_id`, which drifts. A task in To Do or Done, or
 * archived, has none: no agent runs there.
 */
export function taskAgentState(context: IpcContext, projectId: string, task: Task): TaskAgentState {
  const { sessionManager } = context;
  const live = sessionManager.findLiveSessionByTaskId(task.id);
  if (live) {
    if (live.status === 'queued') return 'queued';
    if (!sessionManager.isWritable(live.id) || sessionManager.agentStartPending(live.id)) return 'starting';
    return 'running';
  }
  if (task.archived_at !== null) return 'none';
  const db = getProjectDb(projectId);
  const role = new SwimlaneRepository(db).getById(task.swimlane_id)?.role ?? null;
  if (role === 'todo' || role === 'done') return 'none';
  const latest = new SessionRepository(db).getLatestForTask(task.id);
  if (latest?.status === 'queued') return 'queued';
  return isResumeEligible(latest) ? 'suspended' : 'none';
}

/** Send the note to the task's agent, and say which state it was routed by. */
export function deliverTaskEditNote(context: IpcContext, projectId: string, task: Task, note: string): TaskAgentState {
  const state = taskAgentState(context, projectId, task);
  if (state === 'none') return state;
  const hold = (): void => {
    const held = holdTaskMessage(context, { projectId, taskId: task.id, message: note });
    if (held.status === 'refused') console.warn(`[held-messages] An edit note for task #${task.display_id} was not held: ${held.error}`);
  };
  const sessionId = state === 'running' ? context.sessionManager.findLiveSessionByTaskId(task.id)?.id : undefined;
  if (!sessionId) {
    hold();
    return state;
  }
  pasteAgentMessageInBackground(context, {
    taskId: task.id,
    sessionId,
    message: note,
    onOutcome: (report) => {
      if (report.outcome !== 'confirmed' && report.textReachedAgent === false) hold();
    },
  });
  return state;
}
