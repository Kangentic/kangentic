import type { Project, Task, Workflow, WorkflowDraftTask } from '../../shared/types';
import { getExistingProjectDb } from '../db/database';
import { isSqliteError } from '../db/sqlite-error';
import { TaskRepository } from '../db/repositories/task-repository';
import { WorkflowRepository } from '../db/repositories/workflow-repository';
import type { IpcContext } from '../ipc/ipc-context';
import { lanesOfPlanned } from './workflow-lanes';
import { workflowEngineReporter } from './workflow-report';

/** A workflow's task in a project hidden because its SSH host was removed. */
export interface HiddenWorkflowTask {
  projectId: string;
  /** The project's name, which no other read answers for a hidden project. */
  projectName: string;
  task: Task;
}

/**
 * Every created task of a workflow, across every project, with its project id.
 * Its own module, a plain read, so the workflow agent can ask which boards its
 * workflow is on without importing the service that ends it. A registered
 * project whose database file is gone has no tasks, and is not given an empty
 * database for asking.
 */
export function workflowTasks(context: IpcContext, homeProjectId: string, workflowId: string): Array<{ projectId: string; task: Task }> {
  return readWorkflowTasks(context, homeProjectId, workflowId).tasks;
}

/**
 * `workflowTasks`, plus the projects whose database would not open or read
 * during the read. A task on one of those is missing from `tasks` without being
 * gone, which is what `linkEndState` needs to tell apart.
 *
 * A board hidden because its SSH host was removed reads the same way: its tasks
 * are left out of `tasks`, since nothing can act on them, and it counts as unread
 * when it holds any, so nothing reads the workflow as having fewer tasks than it
 * has. `hiddenTasks` names them, for the view's reason and a delete's release.
 *
 * Only a SQLite failure (a locked, corrupt or half-migrated file) makes a
 * project unread. Anything else is a bug and reaches the caller. Swallowed, it
 * would read as a board holding none of the workflow's tasks and hide the bug.
 */
export function readWorkflowTasks(
  context: IpcContext,
  homeProjectId: string,
  workflowId: string,
): { tasks: Array<{ projectId: string; task: Task }>; unreadProjectIds: Set<string>; hiddenTasks: HiddenWorkflowTask[] } {
  const unreadProjectIds = new Set<string>();
  const tasksOn = (project: Pick<Project, 'id'>): Task[] => {
    try {
      const db = getExistingProjectDb(project.id);
      if (!db) return [];
      return new TaskRepository(db).listByWorkflow(workflowId)
        .filter((task) => (task.workflow_project_id ?? project.id) === homeProjectId);
    } catch (error) {
      if (!isSqliteError(error)) throw error;
      // An unread board's tasks are missing from every read of the workflow: the view
      // shows fewer cards, and nothing completes or resumes until it reads again.
      workflowEngineReporter.report(error, { tags: { stage: 'tasks_read' } });
      unreadProjectIds.add(project.id);
      return [];
    }
  };
  const found = context.projectRepo.list().flatMap((project) => tasksOn(project).map((task) => ({ projectId: project.id, task })));
  const hiddenTasks = context.projectRepo.listHidden().flatMap((project) => {
    const tasks = tasksOn(project);
    if (tasks.length > 0) unreadProjectIds.add(project.id);
    return tasks.map((task) => ({ projectId: project.id, projectName: project.name, task }));
  });
  return { tasks: found, unreadProjectIds, hiddenTasks };
}

/**
 * The other boards a workflow plans on: every project one of its tasks is on
 * (planned or created) and every one its agent asked to read
 * (`agent_read_project_ids`), less its home, in that order and each once. What
 * its agent reads (`readableProjectsOf`) and whose columns `{{columns}}`
 * describes. A plain id read: callers decide which of them they can use.
 */
export function workflowBoardProjectIds(context: IpcContext, homeProjectId: string, workflow: Workflow): string[] {
  const projectIds = new Set<string>();
  for (const planned of workflow.draft?.tasks ?? []) {
    if (planned.project_id) projectIds.add(planned.project_id);
  }
  for (const { projectId } of workflowTasks(context, homeProjectId, workflow.id)) projectIds.add(projectId);
  for (const projectId of workflow.agent_read_project_ids) projectIds.add(projectId);
  projectIds.delete(homeProjectId);
  return [...projectIds];
}

/**
 * The titles of the workflows, not started yet, that plan a task on this board
 * (#1075), whichever project they belong to. Their planned tasks are no rows on
 * the board, so nothing on it shows them.
 */
export function draftsPlannedOnBoard(context: IpcContext, projectId: string, boardId: string): string[] {
  const isOnBoard = (planned: WorkflowDraftTask): boolean => lanesOfPlanned(projectId, planned)[0]?.board_id === boardId;
  return context.projectRepo.list().flatMap((project) => {
    try {
      return draftsPlanning(project.id, projectId, isOnBoard).map((workflow) => workflow.title);
    } catch (error) {
      if (!isSqliteError(error)) throw error;
      // A plan missed here is not lost: its Start refuses and names what is gone.
      workflowEngineReporter.report(error, { tags: { stage: 'drafts_read' } });
      return [];
    }
  });
}

/**
 * The workflows, not started yet, that plan a task in this project, whichever
 * project they belong to, one hidden with its SSH host included. Throws when a
 * project cannot be read, because an agent's project delete is refused then.
 */
export function draftsPlannedInProject(context: IpcContext, projectId: string): Workflow[] {
  return context.projectRepo.listIncludingHidden().flatMap((project) => draftsPlanning(project.id, projectId, () => true));
}

/** The workflows of one project, not started yet, that plan a matching task in another or in itself. */
function draftsPlanning(homeProjectId: string, projectId: string, matches: (planned: WorkflowDraftTask) => boolean): Workflow[] {
  const db = getExistingProjectDb(homeProjectId);
  if (!db) return [];
  return new WorkflowRepository(db).listOpen()
    .filter((workflow) => (workflow.draft?.tasks ?? []).some((planned) =>
      (planned.project_id ?? homeProjectId) === projectId && matches(planned)));
}

/** The names of the hidden boards among these tasks, each once. */
export function hiddenBoardsOf(hiddenTasks: readonly HiddenWorkflowTask[]): string[] {
  return [...new Set(hiddenTasks.map((entry) => entry.projectName))];
}

/**
 * Where one end of a link stands, against a read of its workflow's tasks:
 * - `present`: the read found the task.
 * - `gone`: provably gone. Its project is no longer registered, or its project's
 *   database opens and the task is not there, or is in another workflow now. A
 *   delete removes its links; this is a link whose removal failed.
 * - `held`: missing from the read, but not provably gone. Its project's database
 *   would not open (in this read, or now), or the task is there and still in
 *   this workflow (created after the read). The link keeps holding, as the
 *   engine reads a blocker it cannot see as not done.
 *
 * Presence is by task id alone, whatever project the link names: a workflow
 * task never moves to another project (`handleMoveTaskToProject` refuses it),
 * so a stale project id can never make a live task read as gone.
 *
 * A project in `unreadProjectIds` is not opened again: its open already failed
 * in this read, and `getProjectDb`'s busy timeout would stall main for seconds
 * a link. An unregistered project is never opened, so no database is created
 * for a stale id.
 *
 * Only a SQLite failure of the lookup holds, as in `readWorkflowTasks`; any
 * other failure is a bug and reaches the caller.
 */
export function linkEndState(
  context: IpcContext,
  end: { projectId: string; taskId: string },
  workflowId: string,
  presentTaskIds: ReadonlySet<string>,
  unreadProjectIds: ReadonlySet<string>,
): 'present' | 'gone' | 'held' {
  if (presentTaskIds.has(end.taskId)) return 'present';
  if (unreadProjectIds.has(end.projectId)) return 'held';
  try {
    if (!context.projectRepo.getById(end.projectId)) {
      // Hidden because its host was removed is not deleted: the link keeps holding until the host is added back.
      return context.projectRepo.isHidden(end.projectId) ? 'held' : 'gone';
    }
    // A registered project whose file is missing is held, not read as gone: it
    // is not provably so, and `getProjectDb` would create an empty one.
    const projectDb = getExistingProjectDb(end.projectId);
    if (!projectDb) return 'held';
    const task = new TaskRepository(projectDb).getById(end.taskId);
    if (!task || task.workflow_id !== workflowId) return 'gone';
    return 'held';
  } catch (error) {
    if (!isSqliteError(error)) throw error;
    // A link whose end cannot be looked up keeps holding: the task that waits on it
    // never starts, and the view counts a blocker it cannot name.
    workflowEngineReporter.report(error, { tags: { stage: 'task_hold' } });
    return 'held';
  }
}
