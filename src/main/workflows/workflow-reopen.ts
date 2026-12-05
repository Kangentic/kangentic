import { IPC } from '../../shared/ipc-channels';
import type { Task, Workflow, WorkflowReopenedTask, WorkflowReopenNoticeEvent } from '../../shared/types';
import { getExistingProjectDb, getProjectDb } from '../db/database';
import { TaskRepository } from '../db/repositories/task-repository';
import { WorkflowRepository } from '../db/repositories/workflow-repository';
import { sendToRenderer } from '../ipc/send-to-renderer';
import type { IpcContext } from '../ipc/ipc-context';
import { notifyWorkflowChanged } from './workflow-changed';
import { workflowEngineReporter } from './workflow-report';
import { WorkflowRequestError } from './workflow-requests';
import { pauseWorkflow, resumeWorkflow } from './workflow-service';
import { workflowTasks } from './workflow-tasks';

/**
 * A person reopening a done task (#1334). Taking a finished task out of Done
 * un-finishes a blocker, so the rest of the workflow must not run on while the
 * person works it: the workflow pauses around it, every other agent pauses, and
 * the reopened task's own agent comes back with the move. Once every reopened
 * task is back in Done, the engine resumes the workflow (`reopenResume` in the
 * engine core, carried out by `resumeAfterReopen` below).
 *
 * Only a reopen's own pause resumes by itself. A workflow paused by hand stays
 * paused for its Resume, and a Resume before the tasks are back just runs.
 * The wait lives in `workflows.reopened_tasks`, so it survives a restart.
 */

/**
 * What one reopen did to one workflow, so a move that then fails can undo it.
 * The entries carry their reopen times: an undo takes back only an entry that is
 * still this reopen's, never a later reopen of the same task.
 */
export interface ReopenRecord {
  homeProjectId: string;
  workflowId: string;
  entries: WorkflowReopenedTask[];
}

/** A task in Done that a person reopened. */
type ReopenedTaskFields = Pick<Task, 'id' | 'display_id' | 'workflow_id' | 'workflow_project_id'>;

/**
 * Pause each workflow these done tasks are in, before a person's move takes
 * them out of Done. A running workflow pauses with the tasks recorded and says
 * so; one a reopen already paused adds them to its wait, quietly; one paused by
 * hand is left as it is. Returns what it did, for `undoReopen`. A pause that
 * fails partway takes back every pause this call made before it rethrows, since
 * the caller gets no records to undo.
 */
export async function pauseForReopen(
  context: IpcContext,
  projectId: string,
  tasks: ReadonlyArray<ReopenedTaskFields>,
): Promise<ReopenRecord[]> {
  const groups = new Map<string, { homeProjectId: string; workflowId: string; tasks: ReopenedTaskFields[] }>();
  for (const task of tasks) {
    if (!task.workflow_id) continue;
    const homeProjectId = task.workflow_project_id ?? projectId;
    const key = `${homeProjectId}\n${task.workflow_id}`;
    const group = groups.get(key) ?? { homeProjectId, workflowId: task.workflow_id, tasks: [] };
    group.tasks.push(task);
    groups.set(key, group);
  }
  const records: ReopenRecord[] = [];
  for (const { homeProjectId, workflowId, tasks: reopened } of groups.values()) {
    const reopenedAt = new Date().toISOString();
    const record: ReopenRecord = { homeProjectId, workflowId, entries: reopened.map((task) => ({ taskId: task.id, reopenedAt })) };
    try {
      const workflow = readWorkflow(homeProjectId, workflowId);
      if (!workflow) continue;
      if (workflow.state === 'running' && await pausedHere(context, record, reopened)) {
        records.push(record);
        continue;
      }
      if (appendReopened(homeProjectId, workflowId, record.entries)) records.push(record);
    } catch (error) {
      // A pause may have been written before the failure: this one, and every
      // one made before it, which the caller never gets to undo.
      await undoReopen(context, projectId, [...records, record]);
      throw error;
    }
  }
  return records;
}

/**
 * Pause a running workflow for a reopen and say so. False when another reopen
 * or a Pause got there first, so the caller reads it again.
 */
async function pausedHere(context: IpcContext, record: ReopenRecord, reopened: readonly ReopenedTaskFields[]): Promise<boolean> {
  try {
    await pauseWorkflow(context, record.homeProjectId, record.workflowId, 'a done task being reopened', { reopenedTasks: record.entries });
  } catch (error) {
    if (error instanceof WorkflowRequestError) return false;
    throw error;
  }
  announceReopenNotice(context, record.homeProjectId, record.workflowId, 'paused', reopened.map((task) => task.display_id));
  return true;
}

/** Add reopened tasks to a reopen's pause. False when the workflow is not one (running, done, or paused by hand). */
function appendReopened(homeProjectId: string, workflowId: string, entries: WorkflowReopenedTask[]): boolean {
  const repository = new WorkflowRepository(getProjectDb(homeProjectId));
  const workflow = repository.getById(workflowId);
  if (workflow?.state !== 'paused' || !workflow.reopened_tasks) return false;
  const added = new Set(entries.map((entry) => entry.taskId));
  repository.setReopenedTasks(workflowId, [...workflow.reopened_tasks.filter((entry) => !added.has(entry.taskId)), ...entries]);
  notifyWorkflowChanged(homeProjectId, workflowId);
  return true;
}

/**
 * Take back a reopen whose move did not take its task out of Done (it failed,
 * or a newer move of the task replaced it): each task still in Done from before
 * its reopen leaves the wait. When the wait empties, the pause the reopen made
 * has nothing left to wait for, so the workflow resumes, quietly. A task the
 * move did take out of Done (it failed later on) stays in the wait, and so does
 * one a later reopen recorded again. Safe to call after a move that worked.
 */
export async function undoReopen(context: IpcContext, projectId: string, records: readonly ReopenRecord[]): Promise<void> {
  for (const record of records) {
    try {
      const repository = new WorkflowRepository(getProjectDb(record.homeProjectId));
      const workflow = repository.getById(record.workflowId);
      if (workflow?.state !== 'paused' || !workflow.reopened_tasks) continue;
      const neverLeft = new Set(record.entries.filter((recorded) => {
        // Still this reopen's entry: a later reopen of the task wrote its own time.
        const current = workflow.reopened_tasks!.find((candidate) => candidate.taskId === recorded.taskId);
        return current?.reopenedAt === recorded.reopenedAt && stillInDoneFromBefore(projectId, recorded.taskId, recorded.reopenedAt);
      }).map((recorded) => recorded.taskId));
      if (neverLeft.size === 0) continue;
      const remaining = workflow.reopened_tasks.filter((entry) => !neverLeft.has(entry.taskId));
      if (remaining.length > 0) {
        repository.setReopenedTasks(record.workflowId, remaining);
        notifyWorkflowChanged(record.homeProjectId, record.workflowId);
        continue;
      }
      await resumeWorkflow(context, record.homeProjectId, record.workflowId, 'a reopen whose move failed');
    } catch (error) {
      // The workflow stays paused, with the Resume button to run it again.
      workflowEngineReporter.report(error, { tags: { stage: 'reopen_undo' } });
      console.warn(`[WORKFLOW] Could not take back the reopen of workflow ${record.workflowId.slice(0, 8)}:`, error);
    }
  }
}

/** The task has been in Done since before it was reopened: the move never took it out. */
function stillInDoneFromBefore(projectId: string, taskId: string, reopenedAt: string): boolean {
  const db = getExistingProjectDb(projectId);
  const task = db ? new TaskRepository(db).getById(taskId) : undefined;
  return Boolean(task?.archived_at) && task!.archived_at! <= reopenedAt;
}

/**
 * The engine found every reopened task back in Done: resume the workflow and
 * say so. `waitedOn` is the wait the engine read. A wait that changed since (a
 * person reopened a task again) is left for the engine's next pass. The check
 * and `resumeWorkflow`'s state write run with no await between them, so no
 * reopen lands in between. A resume the workflow refuses (a board hidden since)
 * forgets the wait, so the engine does not ask again every pass, and the
 * workflow waits for its Resume. Any other failure keeps the wait and rethrows,
 * for the engine to try again later.
 */
export async function resumeAfterReopen(
  context: IpcContext,
  homeProjectId: string,
  workflowId: string,
  taskIds: readonly string[],
  waitedOn: readonly WorkflowReopenedTask[],
): Promise<void> {
  const displayIds = reopenedDisplayIds(context, homeProjectId, workflowId, taskIds);
  if (!sameWait(readWorkflow(homeProjectId, workflowId)?.reopened_tasks ?? null, waitedOn)) {
    console.log(`[WORKFLOW] The reopen wait of ${workflowId.slice(0, 8)} changed before its resume; the next pass reads it again`);
    return;
  }
  try {
    await resumeWorkflow(context, homeProjectId, workflowId, 'its reopened tasks being back in Done');
  } catch (error) {
    if (!(error instanceof WorkflowRequestError)) throw error;
    forgetReopenWait(homeProjectId, workflowId);
    console.log(`[WORKFLOW] Reopened tasks of ${workflowId.slice(0, 8)} are back in Done, but it did not resume: ${error.message}`);
    return;
  }
  announceReopenNotice(context, homeProjectId, workflowId, 'resumed', displayIds);
}

/** The stored wait is still the one the engine read: the same tasks, each with the same reopen time. */
function sameWait(stored: readonly WorkflowReopenedTask[] | null, waitedOn: readonly WorkflowReopenedTask[]): boolean {
  if (!stored || stored.length !== waitedOn.length) return false;
  const times = new Map(stored.map((entry) => [entry.taskId, entry.reopenedAt]));
  return waitedOn.every((entry) => times.get(entry.taskId) === entry.reopenedAt);
}

/** Forget a reopen's wait: the pause stands as a manual one. */
export function forgetReopenWait(homeProjectId: string, workflowId: string): void {
  new WorkflowRepository(getProjectDb(homeProjectId)).setReopenedTasks(workflowId, null);
  notifyWorkflowChanged(homeProjectId, workflowId);
}

function reopenedDisplayIds(context: IpcContext, homeProjectId: string, workflowId: string, taskIds: readonly string[]): number[] {
  const wanted = new Set(taskIds);
  return workflowTasks(context, homeProjectId, workflowId)
    .filter(({ task }) => wanted.has(task.id))
    .map(({ task }) => task.display_id)
    .sort((left, right) => left - right);
}

function readWorkflow(homeProjectId: string, workflowId: string): Workflow | undefined {
  const db = getExistingProjectDb(homeProjectId);
  return db ? new WorkflowRepository(db).getById(workflowId) : undefined;
}

/** The "Workflow paused" or "Workflow resumed" toast. */
function announceReopenNotice(
  context: IpcContext,
  homeProjectId: string,
  workflowId: string,
  kind: WorkflowReopenNoticeEvent['kind'],
  taskDisplayIds: number[],
): void {
  console.log(`[WORKFLOW] ${kind === 'paused' ? 'Paused' : 'Resumed'} workflow ${workflowId.slice(0, 8)} for reopened ${taskDisplayIds.map((id) => `#${id}`).join(', ')}`);
  const event: WorkflowReopenNoticeEvent = { projectId: homeProjectId, workflowId, kind, taskDisplayIds };
  sendToRenderer(context.mainWindow, IPC.WORKFLOW_REOPEN_NOTICE, event);
}
