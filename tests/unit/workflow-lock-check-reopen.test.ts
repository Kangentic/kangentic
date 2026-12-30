/**
 * The lock's reopen rule (#1334), on real, migrated SQLite: a person taking a
 * workflow task out of Done into a working column is a reopen
 * (`isReopenMove`), and the lock reads an archived task as coming from Done
 * whichever column its row still names. The pure predicate behind it
 * (`workflowMoveRefusal`) is covered in workflow-core.test.ts; this file pins
 * what main gathers for it.
 *
 * What a user loses if it breaks: a reopened card moves with no pause, so the
 * workflow runs on with a blocker un-finished, or a card in Done stays stuck.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';

const harness = vi.hoisted(() => ({ dbs: new Map<string, unknown>() }));
vi.mock('../../src/main/db/database', () => ({
  getExistingProjectDb: (projectId: string) => harness.dbs.get(projectId) ?? null,
  getProjectDb: (projectId: string) => {
    const database = harness.dbs.get(projectId);
    if (!database) throw new Error(`No database for ${projectId}`);
    return database;
  },
}));

import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { WorkflowRepository } from '../../src/main/db/repositories/workflow-repository';
import { checkWorkflowMove, checkWorkflowMoveForAgent, isReopenMove } from '../../src/main/workflows/workflow-lock-check';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { Task } from '../../src/shared/types';
import { openTestDatabase } from './helpers/test-database';

const PROJECT_ID = 'project-1';
const ARCHIVED_AT = '2026-10-04T11:30:00.000Z';

describe('the lock\'s reopen rule', () => {
  let database: Database.Database;
  let laneIds: Record<string, string>;
  let workflowId: string;

  beforeEach(() => {
    database = openTestDatabase();
    runProjectMigrations(database);
    harness.dbs.set(PROJECT_ID, database);
    laneIds = {};
    for (const lane of new SwimlaneRepository(database).listAll()) laneIds[lane.name] = lane.id;
    const workflows = new WorkflowRepository(database);
    workflowId = workflows.create({ title: 'Usage budgets' }).id;
    workflows.markStarted(workflowId);
  });

  afterEach(() => {
    harness.dbs.clear();
    database.close();
  });

  const doneLaneId = () => new SwimlaneRepository(database).listAll().find((lane) => lane.role === 'done')!.id;
  const todoLaneId = () => new SwimlaneRepository(database).listAll().find((lane) => lane.role === 'todo')!.id;

  /** A task in the workflow (or in none), in `laneId`, archived when it is in Done. */
  function taskIn(laneId: string, options: { archived?: boolean; inWorkflow?: boolean } = {}): Task {
    const tasks = new TaskRepository(database);
    const created = tasks.create({
      title: 'Budgets API',
      description: '',
      swimlane_id: laneId,
      ...(options.inWorkflow === false ? {} : {
        workflow: {
          workflow_id: workflowId,
          workflow_project_id: PROJECT_ID,
          route_start_swimlane_id: null,
          route_last_swimlane_id: null,
          skipped_swimlane_ids: [],
          canvas_x: null,
          canvas_y: null,
        },
      }),
    });
    if (options.archived) database.prepare('UPDATE tasks SET archived_at = ? WHERE id = ?').run(ARCHIVED_AT, created.id);
    return tasks.getById(created.id)!;
  }

  describe('isReopenMove', () => {
    it('is true for a person moving a task out of Done into a working column', () => {
      const task = taskIn(doneLaneId(), { archived: true });
      expect(isReopenMove(PROJECT_ID, task, laneIds.Executing, 'renderer')).toBe(true);
    });

    it('reads an archived task as in Done even when its row still names another column', () => {
      const task = taskIn(laneIds.Executing, { archived: true });
      expect(isReopenMove(PROJECT_ID, task, laneIds.Planning, 'renderer')).toBe(true);
    });

    it('is false into To Do, which is a send-back, and into Done', () => {
      const task = taskIn(doneLaneId(), { archived: true });
      expect(isReopenMove(PROJECT_ID, task, todoLaneId(), 'renderer')).toBe(false);
      expect(isReopenMove(PROJECT_ID, task, doneLaneId(), 'renderer')).toBe(false);
    });

    it('is false for an agent, or any origin that is not a person', () => {
      const task = taskIn(doneLaneId(), { archived: true });
      expect(isReopenMove(PROJECT_ID, task, laneIds.Executing, 'agent')).toBe(false);
      expect(isReopenMove(PROJECT_ID, task, laneIds.Executing, 'workflow')).toBe(false);
      expect(isReopenMove(PROJECT_ID, task, laneIds.Executing, 'automation')).toBe(false);
    });

    it('is false for a task in no workflow, and for a task that is not in Done', () => {
      const ordinary = taskIn(doneLaneId(), { archived: true, inWorkflow: false });
      expect(isReopenMove(PROJECT_ID, ordinary, laneIds.Executing, 'renderer')).toBe(false);
      const working = taskIn(laneIds.Planning);
      expect(isReopenMove(PROJECT_ID, working, laneIds.Executing, 'renderer')).toBe(false);
    });
  });

  describe('a person\'s move of an archived task in a running workflow', () => {
    const context = {} as IpcContext;
    const move = (task: Task, toSwimlaneId: string) => checkWorkflowMove(context, {
      projectId: PROJECT_ID,
      task,
      toSwimlaneId,
      origin: 'renderer',
      moverIsTaskAgent: false,
    });

    it('is allowed when its row names To Do, because the archive puts it in Done', () => {
      // The control: the same card, not archived, is a To Do card, which only the engine starts.
      expect(move(taskIn(todoLaneId()), laneIds.Planning)).toBe('Pause the workflow to move tasks.');
      expect(move(taskIn(todoLaneId(), { archived: true }), laneIds.Planning)).toBeNull();
    });

    it('is refused into To Do, where the person must pause the workflow first', () => {
      expect(move(taskIn(doneLaneId(), { archived: true }), todoLaneId())).toBe('Pause the workflow to move tasks.');
    });
  });

  describe('an agent\'s move of an archived task in a running workflow', () => {
    it('is still refused, whichever column the row names', () => {
      const task = taskIn(laneIds.Executing, { archived: true });
      expect(checkWorkflowMoveForAgent(PROJECT_ID, task, laneIds.Planning, false)).toMatch(/Usage budgets/);
    });
  });
});
