import type Database from 'better-sqlite3';
import type { ProjectBoard, Swimlane, Task, WorkflowDraftTask } from '../../shared/types';
import { boardNameOf } from '../../shared/board/project-boards';
import { columnsOnSameBoard } from '../../shared/board/columns-on-board';
import { getExistingProjectDb } from '../db/database';
import { BoardRepository } from '../db/repositories/board-repository';
import { SwimlaneRepository } from '../db/repositories/swimlane-repository';
import { TaskRepository } from '../db/repositories/task-repository';
import { workflowEngineReporter } from './workflow-report';

/**
 * A project's columns, or none when its database cannot be read or its project
 * is gone. Its own module, a plain read, so the plan approval resolver can read a
 * task's route without importing the workflow service that calls it.
 *
 * `safeLanes` holds every board's columns, for a lookup by id. A route, a To Do,
 * a Done or a column's name belongs to one board, so those are read from
 * `lanesOfTask` or `lanesOfPlanned`.
 */
export function safeLanes(projectId: string): Swimlane[] {
  return readLanes(projectId, (db) => new SwimlaneRepository(db).listAll());
}

/** The columns of the board a task is on. */
export function lanesOfTask(projectId: string, task: Pick<Task, 'swimlane_id'>): Swimlane[] {
  return columnsOnSameBoard(safeLanes(projectId), task.swimlane_id);
}

/** Which board a planned task runs on: the one it is planned on, or that of the task it takes in. */
export type PlannedPlace = Partial<Pick<WorkflowDraftTask, 'board_id' | 'existing_task_id'>>;

/**
 * The columns a planned task will run through: the board of the task it takes
 * in, or the one Start creates it on. The project's first board for a plan that
 * names none, and no columns for one whose board is gone.
 */
export function lanesOfPlanned(projectId: string, planned: PlannedPlace): Swimlane[] {
  return readLanes(projectId, (db) => {
    const lanes = new SwimlaneRepository(db);
    const existing = planned.existing_task_id ? takenInTask(db, planned.existing_task_id) : undefined;
    if (existing) return columnsOnSameBoard(lanes.listAll(), existing.swimlane_id);
    return planned.board_id ? lanes.listForBoard(planned.board_id) : lanes.listHome();
  });
}

/**
 * The name of the board these columns are on, or null in a project with one
 * board, where a board's name means nothing. Reads each project's boards once.
 */
export function boardNameReader(): (projectId: string, lanes: readonly Swimlane[]) => string | null {
  const boardsByProject = new Map<string, ProjectBoard[]>();
  return (projectId, lanes) => {
    let boards = boardsByProject.get(projectId);
    if (!boards) {
      boards = readBoards(projectId);
      boardsByProject.set(projectId, boards);
    }
    const board = boards.length > 1 ? boards.find((candidate) => candidate.id === lanes[0]?.board_id) : undefined;
    return board ? boardNameOf(board) : null;
  };
}

function readBoards(projectId: string): ProjectBoard[] {
  try {
    const db = getExistingProjectDb(projectId);
    return db ? new BoardRepository(db).list() : [];
  } catch (error) {
    // The task is then named without its board, as in a project with one.
    workflowEngineReporter.report(error, { tags: { stage: 'boards_read' } });
    return [];
  }
}

/** The task a plan takes in, or undefined when it is gone or cannot be read, which leaves the home board's columns. */
function takenInTask(db: Database.Database, taskId: string): Task | undefined {
  try {
    return new TaskRepository(db).getById(taskId);
  } catch (error) {
    workflowEngineReporter.report(error, { tags: { stage: 'take_in_read' } });
    return undefined;
  }
}

function readLanes(projectId: string, read: (db: Database.Database) => Swimlane[]): Swimlane[] {
  try {
    const db = getExistingProjectDb(projectId);
    return db ? read(db) : [];
  } catch (error) {
    // A board that reads as having no columns shows every task with no route and no
    // place, refuses a new workflow from its To Do task, and skips its tasks on Resume.
    workflowEngineReporter.report(error, { tags: { stage: 'lanes_read' } });
    return [];
  }
}
