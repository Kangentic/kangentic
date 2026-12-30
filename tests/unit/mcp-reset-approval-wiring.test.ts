/**
 * The wiring that lets an agent's reset of other tasks' running work ask the owner first (#1431).
 *
 * What a user loses if these go: the two workflow tools that reset running tasks hand their handler
 * a context that reads as a person's call, so the guard is silent and a running task is reset with
 * no question. Or a task on another board has its work read from the wrong board, so a clean-looking
 * worktree of the home board hides the uncommitted files of the real one.
 *
 * Part 1 captures the tools the real registerWorkflowTools registers. Part 2 runs the real send-back
 * handler and the real guard over two migrated boards, with only the read of the task's work and the
 * owner's answer stubbed.
 *
 * Not covered here: that buildCommandContextForProject resolves a task's base branch against the
 * other board's path. Loading that module needs the ~170 lines of mocks mcp-project-context.test.ts
 * holds, so it is one test to add to that file (its two readTaskRunningWork tests use the home board).
 *
 * Tier: Unit.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';

const harness = vi.hoisted(() => ({
  dbs: new Map<string, unknown>(),
  runtime: null as unknown,
  callHandler: vi.fn(() => ({ content: [{ type: 'text' as const, text: 'ok' }] })),
}));
vi.mock('../../src/main/db/database', () => ({
  getExistingProjectDb: (projectId: string) => harness.dbs.get(projectId) ?? null,
  getProjectDb: (projectId: string) => {
    const db = harness.dbs.get(projectId);
    if (!db) throw new Error(`No database for ${projectId}`);
    return db;
  },
}));
vi.mock('../../src/main/agent/mcp-http/handler-helpers', () => ({
  callHandler: harness.callHandler,
  runHandler: vi.fn(),
  withProject: vi.fn((_resolver: unknown, _selector: unknown, run: (context: never) => unknown) => run({ projectId: 'home' } as never)),
  detectCrossProjectMention: vi.fn(() => []),
  sanitizeProjectName: vi.fn((name: string) => name),
  BOARD_SELECTOR_DESCRIPTION: 'optional board selector',
  PROJECT_SELECTOR_DESCRIPTION: 'optional project selector',
}));
const taskMove = vi.hoisted(() => ({ handleTaskMove: vi.fn() }));
vi.mock('../../src/main/ipc/handlers/task-move', () => taskMove);
vi.mock('../../src/main/ipc/handlers/session-pause', () => ({ pauseTaskSession: vi.fn() }));
vi.mock('../../src/main/ipc/send-to-renderer', () => ({ sendToRenderer: vi.fn() }));
vi.mock('../../src/main/workflows/workflow-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/workflows/workflow-runtime')>()),
  requireWorkflowRuntimeContext: () => harness.runtime,
}));

const { registerWorkflowTools } = await import('../../src/main/agent/mcp-http/workflow-tools');
const { runProjectMigrations } = await import('../../src/main/db/migrations/project-schema');
const { TaskRepository } = await import('../../src/main/db/repositories/task-repository');
const { SwimlaneRepository } = await import('../../src/main/db/repositories/swimlane-repository');
const service = await import('../../src/main/workflows/workflow-service');
const { setWorkflowWake } = await import('../../src/main/workflows/workflow-wake');
const { handleSendWorkflowTaskToTodo } = await import('../../src/main/agent/commands/workflow-commands');
const { approveRunningWork } = await import('../../src/main/agent/commands/running-work-guard');

import { openTestDatabase } from './helpers/test-database';
import type { CommandContext } from '../../src/main/agent/commands/types';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { Task } from '../../src/shared/types';

type FakeToolHandler = (args: Record<string, unknown>) => unknown;

function registeredTools(caller: { taskId: string | null; sessionId: string | null }): Map<string, FakeToolHandler> {
  const handlers = new Map<string, FakeToolHandler>();
  const server = {
    registerTool: vi.fn((toolName: string, _config: unknown, handler: FakeToolHandler) => {
      handlers.set(toolName, handler);
    }),
  };
  registerWorkflowTools(server as never, {} as never, caller);
  return handlers;
}

describe('the workflow tools that reset running tasks', () => {
  beforeEach(() => {
    harness.callHandler.mockClear();
  });

  it.each([
    ['kangentic_start_workflow', { workflow: 'CSV import' }],
    ['kangentic_send_workflow_task_to_todo', { workflow: 'CSV import', task: '212' }],
  ])('%s hands its handler an agent\'s context with the caller\'s task and session', (toolName, toolArguments) => {
    const handlers = registeredTools({ taskId: 'task-caller', sessionId: 'session-caller' });

    handlers.get(toolName)!(toolArguments);

    const [, params, context] = harness.callHandler.mock.lastCall as unknown as [string, Record<string, unknown>, Record<string, unknown>];
    expect(context).toMatchObject({ callerKind: 'agent', callerTaskId: 'task-caller', callerSessionId: 'session-caller' });
    // The caller rides the context, never the params, where an agent could set it.
    expect(Object.keys(params)).not.toContain('callerKind');
    expect(Object.keys(params)).not.toContain('callerSessionId');
  });

  it('marks a caller with no task or session as an agent too, so the guard still asks', () => {
    const handlers = registeredTools({ taskId: null, sessionId: null });

    handlers.get('kangentic_start_workflow')!({ workflow: 'CSV import' });

    const [, , context] = harness.callHandler.mock.lastCall as unknown as [string, unknown, Record<string, unknown>];
    expect(context).toMatchObject({ callerKind: 'agent', callerTaskId: null, callerSessionId: null });
  });
});

describe('which board a task\'s running work is read on', () => {
  const unapproved = { kind: 'unapproved' as const, reply: 'Nothing has changed yet. Ask the user.' };
  let context: IpcContext;
  let readTaskRunningWork: ReturnType<typeof vi.fn>;
  let resolveOwnerApproval: ReturnType<typeof vi.fn>;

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
    readTaskRunningWork = vi.fn(async () => ({ liveAgent: true, worktree: null }));
    resolveOwnerApproval = vi.fn(async () => unapproved);
  });

  afterEach(() => {
    setWorkflowWake(null);
    for (const projectDatabase of harness.dbs.values()) (projectDatabase as Database.Database).close();
    harness.dbs.clear();
  });

  const dbOf = (projectId: string) => harness.dbs.get(projectId) as Database.Database;
  const tasksOf = (projectId: string) => new TaskRepository(dbOf(projectId));
  const laneId = (projectId: string, name: string) => new SwimlaneRepository(dbOf(projectId)).listAll().find((candidate) => candidate.name === name)!.id;

  function agentContext(): CommandContext {
    harness.runtime = { ...context, boardConfigManager: { getBoardProfiles: () => [] }, sessionManager: { listSessions: () => [] } };
    return {
      projectId: 'home',
      getProjectDb: () => dbOf('home'),
      callerKind: 'agent',
      callerTaskId: null,
      callerSessionId: 'session-terminal',
      readTaskRunningWork,
      resolveOwnerApproval,
    } as unknown as CommandContext;
  }

  /** A started, paused workflow with one task on each board, both started. */
  async function pausedWorkflowWithTaskOnEachBoard() {
    const workflow = service.createWorkflowWithPlan(context, 'home', {}, {
      title: 'CSV import',
      tasks: [
        { key: 'api', title: 'Home api' },
        { key: 'ui', title: 'Mobile ui', project: 'kangentic-mobile' },
      ],
      links: [],
    });
    await service.startWorkflow(context, 'home', workflow.id);
    const homeTask = tasksOf('home').listByWorkflow(workflow.id)[0];
    const mobileTask = tasksOf('mobile').listByWorkflow(workflow.id)[0];
    dbOf('home').prepare('UPDATE tasks SET swimlane_id = ? WHERE id = ?').run(laneId('home', 'Executing'), homeTask.id);
    dbOf('mobile').prepare('UPDATE tasks SET swimlane_id = ? WHERE id = ?').run(laneId('mobile', 'Executing'), mobileTask.id);
    dbOf('home').prepare("UPDATE workflows SET state = 'paused' WHERE id = ?").run(workflow.id);
    return { workflow, homeTask, mobileTask };
  }

  it('reads a task on another board with that board\'s id, and asks the owner about it under that id', async () => {
    const { workflow, mobileTask } = await pausedWorkflowWithTaskOnEachBoard();

    const response = await handleSendWorkflowTaskToTodo(
      { workflow: workflow.id, task: mobileTask.id, taskProject: 'kangentic-mobile' },
      agentContext(),
    );

    expect(response).toEqual({ success: false, error: unapproved.reply });
    expect(readTaskRunningWork).toHaveBeenCalledTimes(1);
    expect(readTaskRunningWork.mock.calls[0][0]).toMatchObject({ id: mobileTask.id });
    expect(readTaskRunningWork.mock.calls[0][1]).toBe('mobile');
    expect(resolveOwnerApproval).toHaveBeenCalledWith('session-terminal', [
      { projectId: 'mobile', taskId: mobileTask.id, displayId: mobileTask.display_id },
    ]);
  });

  it('reads a task on the call\'s own board with the home board\'s id', async () => {
    const { workflow, homeTask } = await pausedWorkflowWithTaskOnEachBoard();

    await handleSendWorkflowTaskToTodo({ workflow: workflow.id, task: homeTask.id }, agentContext());

    expect(readTaskRunningWork.mock.calls[0][1]).toBe('home');
  });

  it('reads on the context\'s own board when the guard is called without a board', async () => {
    const task = { id: 'task-1', display_id: 7, title: 'Importer' } as Task;

    await approveRunningWork(agentContext(), task, { kind: 'todo', columnName: 'To Do' });
    await approveRunningWork(agentContext(), task, { kind: 'todo', columnName: 'To Do' }, 'mobile');

    expect(readTaskRunningWork.mock.calls.map((readCall) => readCall[1])).toEqual(['home', 'mobile']);
  });
});
