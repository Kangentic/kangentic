/**
 * Starting a workflow whose plan takes in tasks that already started and wait for another (#1431).
 * Start resets each of them to To Do first. The cases in workflow-join-where-it-is.test.ts cover
 * the confirmation, the order and a reset that fails. This file holds three edges around them.
 *
 * What a user loses if these go:
 * - a task that started again while the resets ran is reset again, or joins running, on a
 *   confirmation that named other work;
 * - a plan that takes in a waiting task is refused for a route it never needed, or one that takes
 *   in a task that waits for nothing is accepted with a route its column is not on, and the step
 *   check then moves it on from a column the route never visits;
 * - a waiter on another board is reset on the wrong board, or not found.
 *
 * Real workflow service over migrated SQLite on two boards. Only the task move, the pause and the
 * renderer send are stubbed, as in the neighbouring file.
 *
 * Tier: Unit.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';

const harness = vi.hoisted(() => ({ dbs: new Map<string, unknown>(), runtime: null as unknown }));
vi.mock('../../src/main/db/database', () => ({
  getExistingProjectDb: (projectId: string) => harness.dbs.get(projectId) ?? null,
  getProjectDb: (projectId: string) => {
    const db = harness.dbs.get(projectId);
    if (!db) throw new Error(`No database for ${projectId}`);
    return db;
  },
}));
const taskMove = vi.hoisted(() => ({ handleTaskMove: vi.fn() }));
vi.mock('../../src/main/ipc/handlers/task-move', () => taskMove);
vi.mock('../../src/main/ipc/handlers/session-pause', () => ({ pauseTaskSession: vi.fn() }));
vi.mock('../../src/main/ipc/send-to-renderer', () => ({ sendToRenderer: vi.fn() }));
const usage = vi.hoisted(() => ({ trackFeatureUsed: vi.fn() }));
vi.mock('../../src/main/analytics/usage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/analytics/usage')>()),
  trackFeatureUsed: usage.trackFeatureUsed,
}));
vi.mock('../../src/main/workflows/workflow-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/workflows/workflow-runtime')>()),
  requireWorkflowRuntimeContext: () => harness.runtime,
}));

const { runProjectMigrations } = await import('../../src/main/db/migrations/project-schema');
const { TaskRepository } = await import('../../src/main/db/repositories/task-repository');
const { SwimlaneRepository } = await import('../../src/main/db/repositories/swimlane-repository');
const { WorkflowRepository } = await import('../../src/main/db/repositories/workflow-repository');
const service = await import('../../src/main/workflows/workflow-service');
const { setWorkflowWake } = await import('../../src/main/workflows/workflow-wake');

import { openTestDatabase } from './helpers/test-database';
import type { IpcContext } from '../../src/main/ipc/ipc-context';

describe('starting a workflow that resets started waiters', () => {
  let context: IpcContext;

  function database(projectId: string): Database.Database {
    const db = openTestDatabase();
    db.exec('PRAGMA foreign_keys = ON');
    runProjectMigrations(db);
    harness.dbs.set(projectId, db);
    return db;
  }

  beforeEach(() => {
    harness.dbs.clear();
    taskMove.handleTaskMove.mockReset();
    usage.trackFeatureUsed.mockClear();
    database('home');
    database('mobile');
    const projects = [
      { id: 'home', name: 'kangentic', path: '/projects/home' },
      { id: 'mobile', name: 'kangentic-mobile', path: '/projects/mobile' },
    ];
    context = {
      projectRepo: {
        listHidden: () => [],
        list: () => projects,
        getById: (id: string) => projects.find((project) => project.id === id),
      },
      boardEvents: { emitBoardChanged: vi.fn() },
      mainWindow: { isDestroyed: () => false, webContents: { send: vi.fn() } },
    } as unknown as IpcContext;
  });

  afterEach(() => {
    setWorkflowWake(null);
    for (const projectDatabase of harness.dbs.values()) (projectDatabase as Database.Database).close();
    harness.dbs.clear();
  });

  const dbOf = (projectId: string) => harness.dbs.get(projectId) as Database.Database;
  const tasksOf = (projectId: string) => new TaskRepository(dbOf(projectId));
  const lanesOf = (projectId: string) => new SwimlaneRepository(dbOf(projectId)).listAll();
  const lane = (projectId: string, name: string) => lanesOf(projectId).find((candidate) => candidate.name === name)!;
  const todoLane = (projectId: string) => lanesOf(projectId).find((candidate) => candidate.role === 'todo')!;
  const createTask = (projectId: string, title: string, laneName?: string) => tasksOf(projectId).create({
    title,
    description: '',
    swimlane_id: laneName ? lane(projectId, laneName).id : todoLane(projectId).id,
  });
  const stateOf = (workflowId: string) => new WorkflowRepository(dbOf('home')).getById(workflowId)?.state;
  const moveTo = (projectId: string, taskId: string, swimlaneId: string) =>
    dbOf(projectId).prepare('UPDATE tasks SET swimlane_id = ? WHERE id = ?').run(swimlaneId, taskId);

  /** A draft where one started task waits for "Release", which Start creates. */
  function draftWithWaiter(waiterId: string) {
    return service.createWorkflowWithPlan(context, 'home', {}, {
      title: 'CSV import',
      tasks: [
        { key: 'release', title: 'Release' },
        { key: 'waiter', title: 'Waiter', existingTask: waiterId },
      ],
      links: [{ blocker: 'release', blocked: 'waiter' }],
    });
  }

  describe('a waiter that started again while the resets ran', () => {
    it('makes the Start refuse to go on without a new confirmation, and the workflow stays a draft', async () => {
      const waiter = createTask('home', 'Waiter', 'Executing');
      const workflow = draftWithWaiter(waiter.id);
      let movesSeen = 0;
      taskMove.handleTaskMove.mockImplementation(async (_context: unknown, input: { taskId: string; targetSwimlaneId: string }, _origin: unknown, projectId: string) => {
        movesSeen += 1;
        moveTo(projectId, input.taskId, input.targetSwimlaneId);
        // The owner, or an automation, starts it again before the reset is done with. Once only,
        // so a Start that resets it again ends instead of looping.
        if (movesSeen === 1) moveTo(projectId, input.taskId, lane(projectId, 'Executing').id);
      });

      await expect(service.startWorkflow(context, 'home', workflow.id, { resetTaskIds: [waiter.id] }))
        .rejects.toThrow('Start it again to confirm.');

      expect(movesSeen).toBe(1);
      expect(usage.trackFeatureUsed).not.toHaveBeenCalled();
      expect(stateOf(workflow.id)).toBe('draft');
      expect(tasksOf('home').getById(waiter.id)?.workflow_id).toBeNull();
    });
  });

  describe('a route that does not include the column a task is in', () => {
    it('is accepted for a started waiter, by a plan save and by Start, which resets it', async () => {
      const waiter = createTask('home', 'Waiter', 'Executing');
      const workflow = service.createWorkflowWithPlan(context, 'home', {}, {
        title: 'CSV import',
        tasks: [
          { key: 'release', title: 'Release' },
          { key: 'waiter', title: 'Waiter', existingTask: waiter.id, skip: ['Executing'] },
        ],
        links: [{ blocker: 'release', blocked: 'waiter' }],
      });
      taskMove.handleTaskMove.mockImplementation(async (_context: unknown, input: { taskId: string; targetSwimlaneId: string }, _origin: unknown, projectId: string) => {
        moveTo(projectId, input.taskId, input.targetSwimlaneId);
      });

      await service.startWorkflow(context, 'home', workflow.id, { resetTaskIds: [waiter.id] });

      expect(stateOf(workflow.id)).toBe('running');
      // One Start, though it plans a second time after the resets.
      expect(usage.trackFeatureUsed.mock.calls).toEqual([['workflow']]);
      expect(tasksOf('home').getById(waiter.id)).toMatchObject({ workflow_id: workflow.id, swimlane_id: todoLane('home').id });
    });

    it('is refused at a plan save for a started task that waits for nothing', () => {
      const started = createTask('home', 'Started', 'Executing');

      expect(() => service.createWorkflowWithPlan(context, 'home', {}, {
        title: 'CSV import',
        tasks: [{ key: 'started', title: 'Started', existingTask: started.id, skip: ['Executing'] }],
        links: [],
      })).toThrow(/is in Executing, so its route must include Executing/);
    });

    it('is refused at Start for a task that moved on since the plan was saved, and nothing is reset', async () => {
      const task = createTask('home', 'Moves on');
      const workflow = service.createWorkflowWithPlan(context, 'home', {}, {
        title: 'CSV import',
        tasks: [{ key: 'task', title: 'Moves on', existingTask: task.id, skip: ['Executing'] }],
        links: [],
      });
      moveTo('home', task.id, lane('home', 'Executing').id);

      await expect(service.startWorkflow(context, 'home', workflow.id))
        .rejects.toThrow(/is in Executing, so its route must include Executing/);

      expect(taskMove.handleTaskMove).not.toHaveBeenCalled();
      expect(stateOf(workflow.id)).toBe('draft');
    });
  });

  describe('a waiter on another board', () => {
    it('is listed with its own board\'s id, not the home board\'s', () => {
      const homeWaiter = createTask('home', 'Home waiter', 'Executing');
      const mobileWaiter = createTask('mobile', 'Mobile waiter', 'Code Review');
      const workflow = service.createWorkflowWithPlan(context, 'home', {}, {
        title: 'CSV import',
        tasks: [
          { key: 'release', title: 'Release' },
          { key: 'home', title: 'Home waiter', existingTask: homeWaiter.id },
          { key: 'mobile', title: 'Mobile waiter', existingTask: mobileWaiter.id, project: 'kangentic-mobile' },
        ],
        links: [{ blocker: 'release', blocked: 'home' }, { blocker: 'release', blocked: 'mobile' }],
      });

      expect(service.startedWaiters('home', workflow.draft!)).toEqual([
        { projectId: 'home', taskId: homeWaiter.id, displayId: homeWaiter.display_id },
        { projectId: 'mobile', taskId: mobileWaiter.id, displayId: mobileWaiter.display_id },
      ]);
    });
  });
});
