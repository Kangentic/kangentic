import PQueue from 'p-queue';
import type { ProjectBoardDeleteBlock, ProjectBoardDeleteResult, Task } from '../../shared/types';
import { getProjectDb } from '../db/database';
import { BoardRepository } from '../db/repositories/board-repository';
import { SwimlaneRepository, deleteSwimlaneRowWithReferences } from '../db/repositories/swimlane-repository';
import { TaskRepository } from '../db/repositories/task-repository';
import { writeTransaction } from '../db/transaction';
import { handlerStepReporter } from '../ipc/helpers/handler-step-report';
import { deleteTaskWithCleanup } from '../ipc/helpers/task-delete';
import { announceTaskBoardChange, reloadInMainWindow } from '../ipc/helpers/task-write-announce';
import type { IpcContext } from '../ipc/ipc-context';
import { workflowOfTask } from '../workflows/workflow-home';
import { draftsPlannedOnBoard } from '../workflows/workflow-tasks';
import { announceBoards, boardRowOrThrow, pruneBoardFromProfiles, requireCurrentProject } from './project-board-service';

/** The same two at a time a bulk delete runs, since git work queues per project anyway. */
const DELETE_CONCURRENCY = 2;

/**
 * One board at a time. Two deletes that overlap would each see the other's board
 * still there, and delete the tasks of both before one is refused as the last.
 */
const boardDeletes = new PQueue({ concurrency: 1 });

/** Every task on a board, the ones in Done included. */
export function tasksOnBoard(projectId: string, boardId: string): Task[] {
  const db = getProjectDb(projectId);
  const tasks = new TaskRepository(db);
  return new SwimlaneRepository(db).listForBoard(boardId).flatMap((column) => tasks.listAllInSwimlane(column.id));
}

/** Why the board may not be deleted now, or null. An agent's tool asks this before it asks the user. */
export function boardDeleteBlock(context: IpcContext, projectId: string, boardId: string): ProjectBoardDeleteBlock | null {
  if (new BoardRepository(getProjectDb(projectId)).list().length <= 1) return { kind: 'last-board' };
  const tasks = tasksOnBoard(projectId, boardId);
  const working = tasks.filter((task) => context.sessionManager.hasLiveOrStartingSession(task.id));
  if (working.length > 0) return { kind: 'agents', tasks: working.map((task) => ({ displayId: task.display_id, title: task.title })) };

  // A workflow that cannot be read throws out of here: deleting its tasks on a
  // failed read is the one answer that cannot be undone.
  const titleByWorkflow = new Map<string, string>();
  for (const task of tasks) {
    const workflow = workflowOfTask(task, projectId);
    if (workflow && workflow.state !== 'done') titleByWorkflow.set(workflow.id, workflow.title);
  }
  const titles = [...titleByWorkflow.values(), ...draftsPlannedOnBoard(context, projectId, boardId)];
  return titles.length > 0 ? { kind: 'workflows', titles } : null;
}

/**
 * Delete a board with every task on it (#1075). The confirmation is the
 * caller's: the left panel's dialog, or the owner's yes to an agent.
 *
 * Tasks go first, each through the delete a card's own menu runs, so its
 * session, worktree and attachments go with it. One that fails stops the rest
 * and keeps the board, with what is left on it. The columns and the board go
 * together after that, so no half of a board is ever left.
 *
 * `agreedTaskIds` is what an agent's user said yes to. A task that is not in it
 * stops the delete before anything goes.
 */
export function deleteProjectBoard(
  context: IpcContext,
  projectId: string,
  boardId: string,
  agreedTaskIds?: ReadonlySet<string>,
): Promise<ProjectBoardDeleteResult> {
  // `add` types its answer as possibly void, for a queued job that is aborted. None is here.
  return boardDeletes.add(() => deleteBoardNow(context, projectId, boardId, agreedTaskIds)) as Promise<ProjectBoardDeleteResult>;
}

async function deleteBoardNow(
  context: IpcContext,
  projectId: string,
  boardId: string,
  agreedTaskIds?: ReadonlySet<string>,
): Promise<ProjectBoardDeleteResult> {
  const project = await requireCurrentProject(context, projectId);
  const db = getProjectDb(projectId);
  const boards = new BoardRepository(db);
  const swimlanes = new SwimlaneRepository(db);
  boardRowOrThrow(boards, boardId);
  const refusal = boardDeleteBlock(context, projectId, boardId);
  if (refusal) return { deleted: false, block: refusal, deletedTaskCount: 0 };
  if (agreedTaskIds && tasksOnBoard(projectId, boardId).some((task) => !agreedTaskIds.has(task.id))) {
    return { deleted: false, block: { kind: 'tasks-added' }, deletedTaskCount: 0 };
  }

  const { stopped, deletedTaskCount } = await deleteTasksOfBoard(context, projectId, project.path, boardId);
  if (stopped) return { deleted: false, block: stopped, deletedTaskCount };

  const columns = swimlanes.listForBoard(boardId);
  const block = writeTransaction(db, (): ProjectBoardDeleteBlock | null => {
    // Asked again: a task or a second delete can have come in while the tasks
    // were going.
    const remaining = boards.list().filter((board) => board.id !== boardId);
    if (remaining.length === 0) return { kind: 'last-board' };
    if (tasksOnBoard(projectId, boardId).length > 0) return { kind: 'tasks-added' };
    if (boards.getById(boardId)?.is_home) boards.setHome(remaining[0].id);
    for (const column of columns) deleteSwimlaneRowWithReferences(db, column.id);
    boards.deleteIfEmpty(boardId);
    return null;
  })();
  if (block) return { deleted: false, block, deletedTaskCount };

  const manager = context.boardConfigManager;
  const columnIds = columns.map((column) => column.id);
  // Both before the write-back, which reads these files. The board is gone, so
  // neither may stop what follows.
  manager.removeLocalColumns(projectId, project.path, columnIds);
  const notPrunedReason = pruneBoardFromProfiles(context, project, columns);
  const notSavedReason = manager.writeBackForProject(projectId, project.path) ?? notPrunedReason;
  announceBoards(context, projectId, columnIds);
  return { deleted: true, notSavedReason };
}

/** Delete the board's tasks. `stopped` is why it did not get through them, or null when all went. */
async function deleteTasksOfBoard(
  context: IpcContext,
  projectId: string,
  projectPath: string,
  boardId: string,
): Promise<{ stopped: ProjectBoardDeleteBlock | null; deletedTaskCount: number }> {
  const columnIds = new Set(new SwimlaneRepository(getProjectDb(projectId)).listForBoard(boardId).map((column) => column.id));
  const waiting = tasksOnBoard(projectId, boardId);
  const attempted: string[] = [];
  let deletedTaskCount = 0;
  let stopped: ProjectBoardDeleteBlock | null = null;

  const worker = async (): Promise<void> => {
    for (let task = waiting.shift(); task && !stopped; task = waiting.shift()) {
      const { id, display_id: displayId, title } = task;
      try {
        // Asked inside the task's lock. A task moved to another board in the
        // meantime is not this board's to delete, and an agent that started
        // since the check stops the whole delete.
        const deleted = await deleteTaskWithCleanup(context, projectId, projectPath, id, (current) => {
          if (!columnIds.has(current.swimlane_id)) return false;
          if (!context.sessionManager.hasLiveOrStartingSession(id)) return true;
          stopped = { kind: 'agents', tasks: [{ displayId, title }] };
          return false;
        });
        if (deleted) {
          attempted.push(id);
          deletedTaskCount += 1;
        }
      } catch (error) {
        handlerStepReporter.report(error, { tags: { area: 'project_boards', step: 'delete_task' } });
        // Its attachments may be gone though the row stayed, as for a failed TASK_DELETE.
        attempted.push(id);
        stopped = { kind: 'task-failed', displayId, reason: error instanceof Error ? error.message : String(error) };
      }
    }
  };
  await Promise.all(Array.from({ length: DELETE_CONCURRENCY }, worker));
  if (attempted.length > 0) {
    announceTaskBoardChange(context, projectId, { change: 'task-deleted', ids: attempted });
    // Here too, for a delete that stops part way.
    reloadInMainWindow(context, projectId);
  }
  return { stopped, deletedTaskCount };
}
