import type { Session, Swimlane, Task, WorkflowPausedTask } from '../../shared/types';
import { taskPlace } from '../../shared/workflows/workflow-route';
import { taskSessionStatesOf } from '../../shared/sessions/session-resume-eligibility';
import { getExistingProjectDb } from '../db/database';
import { SessionRepository } from '../db/repositories/session-repository';
import type { IpcContext } from '../ipc/ipc-context';

/** When a paused session's agent was paused, from its record. A seam for tests. */
export type PausedAtReader = (projectId: string, sessionId: string) => string | null;

function readPausedAt(projectId: string, sessionId: string): string | null {
  const db = getExistingProjectDb(projectId);
  return db ? new SessionRepository(db).findByAnyId(sessionId)?.suspended_at ?? null : null;
}

/**
 * A workflow's working tasks (started, past To Do, not done) whose agent a
 * person or the idle timeout paused, with no live agent beside it. A pause the
 * app made itself (a quit, a move, a settings restart) is not counted: it is
 * not one a person made, and counting it would show every running workflow as
 * Paused across a restart. What `workflowShownState` reads.
 *
 * One registry scan for the whole workflow, and one record read per paused
 * task for its pause time. A placeholder a restart registered for a paused task
 * keeps who paused it, so the answer holds across a restart.
 */
export function pausedWorkflowTasks(
  context: Pick<IpcContext, 'sessionManager'>,
  members: ReadonlyArray<{ projectId: string; task: Task }>,
  lanesOf: (projectId: string) => Swimlane[],
  pausedAtOf: PausedAtReader = readPausedAt,
): WorkflowPausedTask[] {
  if (members.length === 0) return [];
  const sessions = context.sessionManager.listSessions();
  const { pausedSessionIdByTaskId } = taskSessionStatesOf(sessions);
  if (pausedSessionIdByTaskId.size === 0) return [];
  const sessionById = new Map<string, Session>(sessions.map((session) => [session.id, session]));
  const paused: WorkflowPausedTask[] = [];
  for (const { projectId, task } of members) {
    const sessionId = pausedSessionIdByTaskId.get(task.id);
    if (!sessionId) continue;
    const suspendedBy = sessionById.get(sessionId)?.suspendedBy ?? null;
    if (suspendedBy !== 'user' && suspendedBy !== 'auto') continue;
    const lanes = lanesOf(projectId);
    if (taskPlace(lanes, task) !== 'working') continue;
    const columnName = lanes.find((lane) => lane.id === task.swimlane_id)?.name ?? '';
    paused.push({ taskId: task.id, displayId: task.display_id, columnName, suspendedBy, pausedAt: pausedAtOf(projectId, sessionId) });
  }
  return paused;
}
