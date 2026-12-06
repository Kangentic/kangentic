import type { Session, Task } from '../../shared/types';
import { getExistingProjectDb } from '../db/database';
import { TaskRepository } from '../db/repositories/task-repository';
import { notifyWorkflowOfTask } from './workflow-changed';
import { workflowEngineReporter } from './workflow-report';

/** The part of the session manager the refresh listens to. */
export interface WorkflowSessionEvents {
  on(event: 'session-changed' | 'session-removed', listener: (sessionId: string, session: Session) => void): unknown;
  off(event: 'session-changed' | 'session-removed', listener: (sessionId: string, session: Session) => void): unknown;
}

/** How the refresh reads a task's workflow. A seam for tests. */
export type WorkflowTaskReader = (projectId: string, taskId: string) => Pick<Task, 'workflow_id' | 'workflow_project_id'> | null;

function readTaskFromProject(projectId: string, taskId: string): Pick<Task, 'workflow_id' | 'workflow_project_id'> | null {
  const db = getExistingProjectDb(projectId);
  return db ? new TaskRepository(db).getById(taskId) ?? null : null;
}

/**
 * A workflow reads Paused once every working task's agent is paused
 * (`workflowShownState`), so a task's agent pausing or coming back changes
 * how its workflow shows. Tell the Workflows view each time a task session's
 * status changes or its row goes away: a card's Resume can bring a task back
 * under a new session id and drop the paused row, which only the removal
 * shows. `notifyWorkflowChanged` coalesces a burst into one push.
 *
 * Returns the unsubscriber.
 */
export function registerWorkflowSessionRefresh(
  sessionManager: WorkflowSessionEvents,
  readTask: WorkflowTaskReader = readTaskFromProject,
): () => void {
  const lastStatusById = new Map<string, Session['status']>();
  const notifyFor = (session: Session): void => {
    if (session.transient || !session.taskId) return;
    // Never throws: a listener that throws stops the session manager's later
    // listeners for this emit (the usage flush, analytics, the renderer push).
    try {
      notifyWorkflowOfTask(readTask(session.projectId, session.taskId), session.projectId);
    } catch (error) {
      // The Workflows list keeps its last read of this task's workflow until the next change.
      workflowEngineReporter.report(error, { tags: { stage: 'session_refresh_read' } });
    }
  };
  const onChanged = (sessionId: string, session: Session): void => {
    if (lastStatusById.get(sessionId) === session.status) return;
    lastStatusById.set(sessionId, session.status);
    notifyFor(session);
  };
  const onRemoved = (sessionId: string, session: Session): void => {
    lastStatusById.delete(sessionId);
    notifyFor(session);
  };
  sessionManager.on('session-changed', onChanged);
  sessionManager.on('session-removed', onRemoved);
  return () => {
    sessionManager.off('session-changed', onChanged);
    sessionManager.off('session-removed', onRemoved);
    lastStatusById.clear();
  };
}
