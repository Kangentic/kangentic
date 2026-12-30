import type Database from 'better-sqlite3';
import type { Swimlane, Task } from '../../shared/types';
import { columnsOnSameBoard } from '../../shared/board/columns-on-board';
import { getExistingProjectDb } from '../db/database';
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

/**
 * The columns a planned task will run through: the board of the task it takes
 * in, or the home board for one Start creates.
 */
export function lanesOfPlanned(projectId: string, existingTaskId: string | null | undefined): Swimlane[] {
  return readLanes(projectId, (db) => {
    const lanes = new SwimlaneRepository(db);
    const existing = existingTaskId ? takenInTask(db, existingTaskId) : undefined;
    return existing ? columnsOnSameBoard(lanes.listAll(), existing.swimlane_id) : lanes.listHome();
  });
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
