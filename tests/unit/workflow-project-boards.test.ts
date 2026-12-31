/**
 * A workflow in a project with several boards (#1075), on real SQLite and the
 * real command handlers. Both boards use the same column names, so anything
 * that forgets the board finds the other one's column. Without these a user
 * loses the board they named: a planned bug is created on the wrong board, or
 * a plan points at a board that was deleted under it.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type Database from 'better-sqlite3';

const harness = vi.hoisted(() => ({ dbs: new Map<string, unknown>(), context: null as unknown }));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp', isPackaged: false } }));
vi.mock('../../src/main/db/database', () => ({
  getExistingProjectDb: (projectId: string) => harness.dbs.get(projectId) ?? null,
  getProjectDb: (projectId: string) => {
    const db = harness.dbs.get(projectId);
    if (!db) throw new Error(`No database for ${projectId}`);
    return db;
  },
}));
vi.mock('../../src/main/ipc/handlers/task-move', () => ({ handleTaskMove: vi.fn() }));
vi.mock('../../src/main/ipc/handlers/session-pause', () => ({ pauseTaskSession: vi.fn() }));
vi.mock('../../src/main/ipc/send-to-renderer', () => ({ sendToRenderer: vi.fn() }));
vi.mock('../../src/main/workflows/workflow-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/workflows/workflow-runtime')>()),
  requireWorkflowRuntimeContext: () => harness.context,
}));

const { commandHandlers } = await import('../../src/main/agent/commands');
const { TaskRepository } = await import('../../src/main/db/repositories/task-repository');
const { WorkflowRepository } = await import('../../src/main/db/repositories/workflow-repository');
const { runProjectMigrations } = await import('../../src/main/db/migrations/project-schema');
const { boardDeleteBlock } = await import('../../src/main/project-boards/project-board-delete');
const { describeColumnsForPlanning } = await import('../../src/main/workflows/workflow-agent-prompt');
const { formatWorkflow } = await import('../../src/main/workflows/workflow-format');
const service = await import('../../src/main/workflows/workflow-service');
const view = await import('../../src/main/workflows/workflow-view-service');

import { openTestDatabase } from './helpers/test-database';
import { openTwoBoards, type TwoBoards } from './helpers/two-boards';
import type { CommandContext } from '../../src/main/agent/commands/types';
import type { IpcContext } from '../../src/main/ipc/ipc-context';

describe('a workflow in a project with two boards', () => {
  let shop: TwoBoards;
  let context: IpcContext;

  beforeEach(() => {
    harness.dbs.clear();
    shop = openTwoBoards();
    harness.dbs.set('shop', shop.db);
    const lone = openTestDatabase();
    runProjectMigrations(lone);
    harness.dbs.set('lone', lone);
    const projects = [
      { id: 'shop', name: 'storefront', path: '/projects/shop' },
      { id: 'lone', name: 'docs-site', path: '/projects/lone' },
    ];
    context = {
      projectRepo: {
        listHidden: () => [],
        list: () => projects,
        getById: (id: string) => projects.find((project) => project.id === id),
      },
      boardEvents: { emitBoardChanged: vi.fn() },
      mainWindow: { isDestroyed: () => false, webContents: { send: vi.fn() } },
      configManager: { load: () => ({}) },
      sessionManager: {
        listSessions: () => [],
        getActivityCache: () => ({}),
        findLiveSessionByTaskId: () => undefined,
        hasLiveOrStartingSession: () => false,
        isTurnHeldByBackgroundWork: () => false,
        automatedKeysBlocker: () => null,
      },
      terminalSubmitScheduler: { hasPending: () => false },
    } as unknown as IpcContext;
    harness.context = context;
  });

  const caller = (projectId: string, extra: Partial<CommandContext> = {}): CommandContext =>
    ({ projectId, getProjectDb: () => harness.dbs.get(projectId), ...extra }) as unknown as CommandContext;
  const save = (task: Record<string, unknown>, from = caller('shop')) =>
    commandHandlers.save_workflow({ title: 'Fixes', tasks: [{ key: 'bug', title: 'Fix it', ...task }] }, from);
  const workflowsOf = (projectId: string) => new WorkflowRepository(harness.dbs.get(projectId) as Database.Database).listAll();
  const plannedIn = (projectId: string) => workflowsOf(projectId)[0].draft!.tasks[0];
  const createdTasks = () => new TaskRepository(shop.db).list();

  it('refuses a planned task that names no board, lists them, and saves nothing', async () => {
    const reply = await save({});
    expect(reply.success).toBe(false);
    expect(reply.error).toContain('"Default"');
    expect(reply.error).toContain('"Bugfix"');
    expect(reply.error).toContain('Nothing was saved.');
    expect(workflowsOf('shop')).toHaveLength(0);
  });

  it('resolves a route on the named board, and Start creates the task in that board\'s To Do', async () => {
    const reply = await save({ board: 'bugfix', routeStart: 'Executing' });
    expect(reply.error).toBeUndefined();
    expect(plannedIn('shop')).toMatchObject({ board_id: shop.other.id, route_start_swimlane_id: shop.column('other', 'Executing').id });

    await service.startWorkflow(context, 'shop', workflowsOf('shop')[0].id, {});
    expect(createdTasks().map((task) => task.swimlane_id)).toEqual([shop.column('other', 'To Do').id]);
  });

  it('creates tasks of one plan on both boards', async () => {
    const reply = await commandHandlers.save_workflow({
      title: 'Both',
      tasks: [{ key: 'a', title: 'A', board: 'Bugfix' }, { key: 'b', title: 'B', board: 'Default' }],
    }, caller('shop'));
    expect(reply.error).toBeUndefined();
    await service.startWorkflow(context, 'shop', workflowsOf('shop')[0].id, {});
    const columnByTitle = Object.fromEntries(createdTasks().map((task) => [task.title, task.swimlane_id]));
    expect(columnByTitle).toEqual({ A: shop.column('other', 'To Do').id, B: shop.column('home', 'To Do').id });
  });

  it('prints the board as save_workflow takes it, so a plan read and saved back keeps it', async () => {
    await save({ board: 'Bugfix' });
    const text = formatWorkflow(service.readWorkflow(context, 'shop', workflowsOf('shop')[0].id));
    expect(text).toContain('board "Bugfix"');

    await service.startWorkflow(context, 'shop', workflowsOf('shop')[0].id, {});
    expect(formatWorkflow(service.readWorkflow(context, 'shop', workflowsOf('shop')[0].id))).toContain('In To Do on the "Bugfix" board');
  });

  it('puts a task\'s own agent on its own board only while it names no project', async () => {
    const own = new TaskRepository(shop.db).create({ title: 'Mine', description: '', swimlane_id: shop.column('other', 'Executing').id });
    const agent = caller('shop', { ownBoardTaskId: own.id });
    expect((await save({ project: 'storefront' }, agent)).error).toContain('several boards');
    expect((await save({}, agent)).error).toBeUndefined();
    expect(plannedIn('shop').board_id).toBe(shop.other.id);
  });

  it('takes a board task in on the board it is on, and refuses to name another for it', async () => {
    const card = new TaskRepository(shop.db).create({ title: 'Known bug', description: '', swimlane_id: shop.column('other', 'To Do').id });
    const refused = await save({ existingTask: card.id, board: 'Default' });
    expect(refused.error).toContain('is on another board');
    expect((await save({ existingTask: card.id, routeStart: 'Executing' })).error).toBeUndefined();
    expect(plannedIn('shop')).toMatchObject({ existing_task_id: card.id, board_id: null, route_start_swimlane_id: shop.column('other', 'Executing').id });
  });

  it('adds a task to a started workflow on the board it names, and refuses without one', async () => {
    await save({ board: 'Default' });
    const [workflow] = workflowsOf('shop');
    await service.startWorkflow(context, 'shop', workflow.id, {});
    const add = (extra: Record<string, unknown>) =>
      commandHandlers.add_workflow_task({ workflow: workflow.id, title: 'Late bug', ...extra }, caller('shop'));

    expect((await add({})).error).toContain('several boards');
    expect(createdTasks()).toHaveLength(1);
    expect((await add({ board: 'Bugfix' })).error).toBeUndefined();
    expect(createdTasks().find((task) => task.title === 'Late bug')?.swimlane_id).toBe(shop.column('other', 'To Do').id);
  });

  it('asks nothing and stores nothing in a project with one board', async () => {
    expect((await save({}, caller('lone'))).error).toBeUndefined();
    expect(plannedIn('lone').board_id).toBeNull();
    const text = formatWorkflow(service.readWorkflow(context, 'lone', workflowsOf('lone')[0].id));
    expect(text).not.toContain('board "');
    expect(describeColumnsForPlanning('lone')).toMatch(/^1\. Planning: /);
  });

  it('lists each board\'s columns under its name for the workflow agent', () => {
    shop.swimlanes.update({ id: shop.column('other', 'Executing').id, name: 'Repairing' });
    const text = describeColumnsForPlanning('shop');
    const bugfix = text.slice(text.indexOf('Board "Bugfix":'));
    expect(text).toContain('Board "Default":');
    expect(bugfix).toContain('Repairing');
    expect(bugfix).not.toContain('Executing:');
  });

  it('holds a board a plan of any project puts a task on, and Start refuses one that is gone', async () => {
    expect(boardDeleteBlock(context, 'shop', shop.other.id)).toBeNull();
    expect((await save({ project: 'storefront', board: 'Bugfix' }, caller('lone'))).error).toBeUndefined();
    expect(boardDeleteBlock(context, 'shop', shop.other.id)).toEqual({ kind: 'workflows', titles: ['Fixes'] });
    expect(boardDeleteBlock(context, 'shop', shop.home.id)).toBeNull();

    shop.db.prepare('DELETE FROM swimlanes WHERE board_id = ?').run(shop.other.id);
    shop.boards.deleteIfEmpty(shop.other.id);
    expect(() => service.planStart(context, 'lone', workflowsOf('lone')[0].id)).toThrow('a board its project no longer has');
  });

  it('moves a planned task to another board from the form: its route starts over, its base branch stays', () => {
    const workflow = service.createWorkflow('shop', {});
    const key = view.addViewTask(context, 'shop', workflow.id, { title: 'Fix it', projectId: 'shop', boardId: shop.home.id, base_branch: 'develop' });
    view.setViewRoute(context, 'shop', workflow.id, key, [shop.column('home', 'Executing').id]);
    expect(plannedIn('shop').route_start_swimlane_id).toBe(shop.column('home', 'Executing').id);

    view.updatePlannedTask(context, 'shop', workflow.id, key, { projectId: 'shop', boardId: shop.home.id, title: 'Fix it now' });
    expect(plannedIn('shop').route_start_swimlane_id).toBe(shop.column('home', 'Executing').id);

    view.updatePlannedTask(context, 'shop', workflow.id, key, { projectId: 'shop', boardId: shop.other.id });
    expect(plannedIn('shop')).toMatchObject({ board_id: shop.other.id, route_start_swimlane_id: null, base_branch: 'develop' });
    const detail = view.readWorkflowDetail(context, 'shop', workflow.id);
    expect(detail.tasks[0].boardId).toBe(shop.other.id);
    expect(detail.boardNames[shop.other.id]).toBe('Bugfix');
  });
});
