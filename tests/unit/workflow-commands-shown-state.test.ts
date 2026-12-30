/**
 * #1358: kangentic_list_workflows and kangentic_get_workflow tell an agent the
 * SHOWN state of a running workflow, the one the app draws: Paused when every
 * working task's agent was paused by a person or the idle timeout. The stored
 * state stays `running`. Real, migrated SQLite and the real handlers.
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
const { TaskRepository } = await import('../../src/main/db/repositories/task-repository');
const { SwimlaneRepository } = await import('../../src/main/db/repositories/swimlane-repository');
const { handleListWorkflows, handleGetWorkflow } = await import('../../src/main/agent/commands/workflow-commands');
const service = await import('../../src/main/workflows/workflow-service');

import { openTestDatabase } from './helpers/test-database';
import type { CommandContext } from '../../src/main/agent/commands/types';
import type { IpcContext } from '../../src/main/ipc/ipc-context';

describe('MCP workflow reads name the shown state', () => {
  let database: Database.Database;
  let commandContext: CommandContext;
  let context: IpcContext;
  const agentSessions: Array<Record<string, unknown>> = [];

  beforeEach(() => {
    harness.dbs.clear();
    agentSessions.length = 0;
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
        listSessions: () => agentSessions,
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

  const laneId = (name: string) => new SwimlaneRepository(database).listAll().find((lane) => lane.name === name)!.id;

  /** A running workflow whose one working task sits in Executing. */
  async function runningWithWorkingTask() {
    const workflow = service.createWorkflow('home', {});
    service.savePlan(context, 'home', workflow.id, { tasks: [{ key: 'api', title: 'Budgets API' }], links: [] });
    await service.startWorkflow(context, 'home', workflow.id);
    const task = new TaskRepository(database).listByWorkflow(workflow.id)[0];
    new TaskRepository(database).move({ taskId: task.id, targetSwimlaneId: laneId('Executing'), targetPosition: 0 }, { origin: 'workflow' });
    return { workflow, task };
  }

  it('says paused, and why, when the only working task\'s agent a person paused', async () => {
    const { workflow, task } = await runningWithWorkingTask();
    agentSessions.push({ id: 'paused-api', taskId: task.id, status: 'suspended', suspendedBy: 'user' });

    const listed = handleListWorkflows({}, commandContext) as { success: boolean; message: string; data: Array<Record<string, unknown>> };
    expect(listed.data).toEqual([{ id: workflow.id, title: workflow.title, state: 'running', shownState: 'paused' }]);
    expect(listed.message).toContain('every working task paused');

    const got = handleGetWorkflow({ workflow: workflow.id }, commandContext) as { message: string; data: Record<string, unknown> };
    expect(got.data).toMatchObject({ shownState: 'paused' });
    expect((got.data.workflow as { state: string }).state).toBe('running');
    expect(got.message).toContain('every working task paused');
  });

  it('says running when no agent is paused, or one was paused by the app itself', async () => {
    const { workflow, task } = await runningWithWorkingTask();

    const noPause = handleListWorkflows({}, commandContext) as { data: Array<Record<string, unknown>>; message: string };
    expect(noPause.data[0]).toMatchObject({ state: 'running', shownState: 'running' });
    expect(noPause.message).not.toContain('every working task paused');

    agentSessions.push({ id: 'paused-api', taskId: task.id, status: 'suspended', suspendedBy: 'system' });
    const afterQuit = handleGetWorkflow({ workflow: workflow.id }, commandContext) as { message: string; data: Record<string, unknown> };
    expect(afterQuit.data).toMatchObject({ shownState: 'running' });
    expect(afterQuit.message).not.toContain('every working task paused');
  });
});
