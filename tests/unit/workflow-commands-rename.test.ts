/**
 * kangentic_rename_workflow: an agent renames a workflow in any state, as the
 * Workflows view's Rename does. On 2026-12-17 a release workflow started as
 * "Release 0.74.0" became a patch, and no tool could rename it once started.
 * Real, migrated SQLite and the real handler and service. The handler is read
 * from the command registry, which is how the MCP tool reaches it by name.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type Database from 'better-sqlite3';

const harness = vi.hoisted(() => ({ dbs: new Map<string, unknown>(), runtime: null as unknown }));
vi.mock('../../src/main/db/database', () => ({
  getExistingProjectDb: (projectId: string) => harness.dbs.get(projectId) ?? null,
  getProjectDb: (projectId: string) => {
    const projectDatabase = harness.dbs.get(projectId);
    if (!projectDatabase) throw new Error(`No database for ${projectId}`);
    return projectDatabase;
  },
}));
vi.mock('../../src/main/ipc/handlers/task-move', () => ({ handleTaskMove: vi.fn() }));
vi.mock('../../src/main/ipc/handlers/session-pause', () => ({ pauseTaskSession: vi.fn() }));
vi.mock('../../src/main/ipc/send-to-renderer', () => ({ sendToRenderer: vi.fn() }));
vi.mock('../../src/main/workflows/workflow-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/workflows/workflow-runtime')>()),
  requireWorkflowRuntimeContext: () => harness.runtime,
}));

const { runProjectMigrations } = await import('../../src/main/db/migrations/project-schema');
const { WorkflowRepository } = await import('../../src/main/db/repositories/workflow-repository');
const { commandHandlers } = await import('../../src/main/agent/commands');
const handleRenameWorkflow = commandHandlers.rename_workflow;
const service = await import('../../src/main/workflows/workflow-service');

import { openTestDatabase } from './helpers/test-database';
import type { CommandContext } from '../../src/main/agent/commands/types';
import type { IpcContext } from '../../src/main/ipc/ipc-context';

describe('kangentic_rename_workflow', () => {
  let database: Database.Database;
  let commandContext: CommandContext;
  let context: IpcContext;

  beforeEach(() => {
    harness.dbs.clear();
    database = openTestDatabase();
    database.exec('PRAGMA foreign_keys = ON');
    runProjectMigrations(database);
    harness.dbs.set('home', database);
    const projects = [{ id: 'home', name: 'kangentic', path: '/projects/home' }];
    context = {
      projectRepo: {
        listHidden: () => [],
        list: () => projects,
        getById: (id: string) => projects.find((project) => project.id === id),
      },
      boardEvents: { emitBoardChanged: vi.fn() },
      boardConfigManager: { getBoardProfiles: () => [] },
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
    harness.runtime = context;
    commandContext = { projectId: 'home', getProjectDb: () => database } as unknown as CommandContext;
  });

  const storedTitle = (workflowId: string) => new WorkflowRepository(database).getById(workflowId)?.title;

  it('renames a workflow that has not started, and gives the new revision a plan save needs', async () => {
    const workflow = service.createWorkflow('home', { title: 'Release 0.74.0' });

    const response = await handleRenameWorkflow({ workflow: 'Release 0.74.0', title: '  Release 0.73.1 ' }, commandContext);

    expect(response.success).toBe(true);
    const revision = new WorkflowRepository(database).getById(workflow.id)!.revision;
    expect(response.message).toBe(`Renamed "Release 0.74.0" to "Release 0.73.1". Its revision is now ${revision}; pass that to kangentic_save_workflow.`);
    expect(storedTitle(workflow.id)).toBe('Release 0.73.1');
  });

  it('renames a running workflow by id and announces its board, so the cards redraw', async () => {
    const workflow = service.createWorkflow('home', { title: 'Release 0.74.0' });
    service.savePlan(context, 'home', workflow.id, { tasks: [{ key: 'release', title: 'Release 0.74.0' }], links: [] });
    await service.startWorkflow(context, 'home', workflow.id);
    const emit = vi.mocked(context.boardEvents.emitBoardChanged);
    emit.mockClear();

    const response = await handleRenameWorkflow({ workflow: workflow.id, title: 'Release 0.73.1' }, commandContext);

    expect(response).toMatchObject({ success: true, message: 'Renamed "Release 0.74.0" to "Release 0.73.1".' });
    expect(response.data).toEqual({ id: workflow.id, title: 'Release 0.73.1', previousTitle: 'Release 0.74.0' });
    expect(storedTitle(workflow.id)).toBe('Release 0.73.1');
    expect(emit.mock.calls.map(([event]) => event.projectId)).toContain('home');
  });

  it('refuses an empty or blank name and keeps the old one', async () => {
    const workflow = service.createWorkflow('home', { title: 'Usage budgets' });

    for (const title of ['', '   ']) {
      const response = await handleRenameWorkflow({ workflow: workflow.id, title }, commandContext);
      expect(response.success).toBe(false);
      expect(response.error).toMatch(/title is required|A workflow needs a name/);
    }
    expect(storedTitle(workflow.id)).toBe('Usage budgets');
  });

  it('lets a workflow take its own name in another case, since it is not its own namesake', async () => {
    const workflow = service.createWorkflow('home', { title: 'Release 0.74.0' });

    const response = await handleRenameWorkflow({ workflow: workflow.id, title: 'release 0.74.0' }, commandContext);

    expect(response.success).toBe(true);
    expect(storedTitle(workflow.id)).toBe('release 0.74.0');
  });

  // A finished workflow still answers a title selector, so its name is taken too.
  it('refuses a finished workflow\'s name in any case, which would leave neither reachable by title', async () => {
    const finished = service.createWorkflow('home', { title: 'Release 0.73.1' });
    new WorkflowRepository(database).setState(finished.id, 'done');
    const workflow = service.createWorkflow('home', { title: 'Release 0.74.0' });

    const response = await handleRenameWorkflow({ workflow: workflow.id, title: 'release 0.73.1' }, commandContext);

    expect(response).toMatchObject({ success: false, error: 'Another workflow here is already named "Release 0.73.1". Pick another name, or rename that one first.' });
    expect(storedTitle(workflow.id)).toBe('Release 0.74.0');
  });
});
