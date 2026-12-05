import type { Task, Workflow, WorkflowState } from '../../shared/types';
import { getExistingProjectDb } from '../db/database';
import { SwimlaneRepository } from '../db/repositories/swimlane-repository';
import { TaskRepository } from '../db/repositories/task-repository';
import { WorkflowRepository } from '../db/repositories/workflow-repository';
import { workflowEngineReporter } from './workflow-report';

/**
 * The workflow a task is in, read in its home project's database, where a
 * workflow lives. Null for an ordinary task, for a workflow that was deleted,
 * and for a home project that is gone: the home is an id the task stores, so it
 * can outlive its project, and the read never creates that project's database
 * again (`getExistingProjectDb`). Throws only when a home that exists cannot be
 * read, which each caller already handles its own way.
 *
 * A leaf module, importing only the database layer and the workflow reporter
 * (itself a leaf), so the lock check, the step check, the board's notifications
 * and the phone's wire can all use it.
 */
export function workflowOfTask(task: Pick<Task, 'workflow_id' | 'workflow_project_id'>, projectId: string): Workflow | null {
  if (!task.workflow_id) return null;
  const homeDb = getExistingProjectDb(task.workflow_project_id ?? projectId);
  if (!homeDb) return null;
  return new WorkflowRepository(homeDb).getById(task.workflow_id) ?? null;
}

/**
 * Is the task in a workflow that still exists? For a check that refuses an
 * action to protect the task's workflow (a Backlog demote, a move to another
 * project, joining another workflow).
 *
 * A membership whose workflow is gone is no membership. A deleted workflow's
 * Done tasks keep theirs, and one moved back to To Do would otherwise be refused
 * all three for a workflow nothing can show or remove it from. A home that
 * cannot be read counts as a membership, so the refusal still protects it.
 */
export function isInWorkflow(task: Pick<Task, 'workflow_id' | 'workflow_project_id'>, projectId: string): boolean {
  if (!task.workflow_id) return false;
  try {
    return workflowOfTask(task, projectId) !== null;
  } catch (error) {
    // Fails closed: a task whose workflow is gone is then refused a Backlog demote, a
    // move to another project and a place in another workflow.
    workflowEngineReporter.report(error, { tags: { stage: 'membership_read' } });
    return true;
  }
}

/**
 * The state of the workflow a task is in, or null: no workflow, one that is
 * gone, or a home that cannot be read. Null on a failed read, so a home that
 * cannot be read never strands a start.
 */
export function taskWorkflowState(task: Pick<Task, 'workflow_id' | 'workflow_project_id'>, projectId: string): WorkflowState | null {
  if (!task.workflow_id) return null;
  try {
    return workflowOfTask(task, projectId)?.state ?? null;
  } catch (error) {
    // Fails open: a paused workflow then reads as not paused, so the startup pass or a
    // workflow's own move starts an agent the Pause was meant to hold.
    workflowEngineReporter.report(error, { tags: { stage: 'workflow_state_read' } });
    return null;
  }
}

/**
 * Is the task in a paused workflow? For the paths where the workflow, not a
 * person, would start the task's agent (a move the workflow ran, the startup
 * pass): a paused workflow starts nothing.
 */
export function isTaskWorkflowPaused(task: Pick<Task, 'workflow_id' | 'workflow_project_id'>, projectId: string): boolean {
  return taskWorkflowState(task, projectId) === 'paused';
}

/**
 * Does a paused workflow hold this task's agent at startup? A task a person
 * reopened out of Done is the one the reopen's pause leaves working (#1334),
 * so it is not held; every other member is. Fails open like
 * `taskWorkflowState`: an unreadable workflow holds nothing.
 */
export function isTaskHeldByWorkflowPause(task: Pick<Task, 'id' | 'workflow_id' | 'workflow_project_id'>, projectId: string): boolean {
  if (!task.workflow_id) return false;
  try {
    const workflow = workflowOfTask(task, projectId);
    if (workflow?.state !== 'paused') return false;
    return !(workflow.reopened_tasks ?? []).some((entry) => entry.taskId === task.id);
  } catch (error) {
    workflowEngineReporter.report(error, { tags: { stage: 'workflow_state_read' } });
    return false;
  }
}

/**
 * Is the task in a running workflow, in a column between To Do and Done? Its
 * step check judges every turn end there, and says itself when the agent waits
 * on the user or the task stalls, so the generic idle notices leave it alone,
 * and the hang check watches its turns. False on any read that fails, which
 * keeps the generic notice.
 */
export function isRunningWorkflowStepTask(projectId: string, taskId: string): boolean {
  try {
    const db = getExistingProjectDb(projectId);
    if (!db) return false;
    const task = new TaskRepository(db).getById(taskId);
    if (!task || task.archived_at || !task.workflow_id) return false;
    const role = new SwimlaneRepository(db).getById(task.swimlane_id)?.role;
    if (role === 'todo' || role === 'done') return false;
    return workflowOfTask(task, projectId)?.state === 'running';
  } catch (error) {
    // A workflow task then gets the generic idle notice on every turn end, and the hang
    // check stops watching its turns.
    workflowEngineReporter.report(error, { tags: { stage: 'step_task_read' } });
    return false;
  }
}
