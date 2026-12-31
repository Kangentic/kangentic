/**
 * A task moving between a project's two boards (#1075), through the real move
 * and restore handlers on real, migrated SQLite. Both boards use the same column
 * names. The git, agent and engine work stands in.
 *
 * What a user loses without these: a card moved between boards forgets its PR
 * and held messages, counts as finished twice, or keeps a workflow route that
 * names the columns of the board it left.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const harness = vi.hoisted(() => ({
  database: null as unknown,
  ipcHandlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  repos: null as unknown,
  spawnAgent: vi.fn(async (): Promise<void> => {}),
  executeTransition: vi.fn(async (..._args: unknown[]) => ({ failures: [] })),
  clearHeldMessages: vi.fn(),
  trackEvent: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, handler: (...args: unknown[]) => Promise<unknown>) => harness.ipcHandlers.set(channel, handler),
    on: vi.fn(),
  },
}));
vi.mock('../../src/main/db/database', () => ({
  getProjectDb: () => harness.database,
  getExistingProjectDb: () => harness.database,
}));
vi.mock('../../src/main/ipc/helpers', () => ({
  getProjectRepos: () => harness.repos,
  ensureTaskWorktree: vi.fn(async () => null),
  ensureTaskBranchCheckout: vi.fn(async () => {}),
  createTransitionEngine: () => ({ executeTransition: harness.executeTransition }),
  spawnAgent: harness.spawnAgent,
  notifySpawnBlocked: vi.fn(),
  reportAutomationFailures: vi.fn(),
  cleanupTaskSession: vi.fn(async () => {}),
  cleanupTaskResources: vi.fn(async () => {}),
  deleteTaskWorktree: vi.fn(async () => true),
  reapTaskLeftovers: vi.fn(async () => ({ tasksLeftRunningInWorktree: new Set<string>() })),
  scheduleDoneWorktreeRemovalRetry: vi.fn(),
  autoSpawnForTask: vi.fn(async () => {}),
}));
vi.mock('../../src/main/ipc/helpers/project-repos', () => ({
  resolveProjectContext: () => ({ projectId: 'project-1', projectPath: '/mock/project' }),
  getProjectRepos: () => harness.repos,
}));
vi.mock('../../src/main/ipc/helpers/task-profile', () => ({ loadTaskProfile: () => null }));
vi.mock('../../src/main/ipc/helpers/task-write-announce', () => ({
  announceTaskWrite: vi.fn(),
  announceTaskBoardChange: vi.fn(),
  announceToMainWindow: vi.fn(),
}));
vi.mock('../../src/main/held-messages/held-messages', () => ({ clearHeldMessages: harness.clearHeldMessages }));
vi.mock('../../src/main/workflows/workflow-changed', () => ({ notifyWorkflowOfTask: vi.fn() }));
vi.mock('../../src/main/workflows/workflow-reopen', () => ({
  pauseForReopen: vi.fn(async () => []),
  undoReopen: vi.fn(async () => {}),
}));
vi.mock('../../src/main/analytics/analytics', () => ({ trackEvent: harness.trackEvent }));
vi.mock('../../src/main/analytics/usage', () => ({ trackMilestone: vi.fn() }));
vi.mock('../../src/main/pr/pr-linking', () => ({
  autoLinkPRForTask: vi.fn(),
  cancelVerdictRepollsForTask: vi.fn(),
}));
vi.mock('../../src/main/git/worktree-manager', () => ({
  GitQueuePriority: { USER: 0, BACKGROUND: 10 },
  WorktreeManager: class {
    static scheduleBackgroundPrune = vi.fn();
  },
}));

import { handleTaskMove } from '../../src/main/ipc/handlers/task-move';
import { registerTaskArchiveHandlers } from '../../src/main/ipc/handlers/task-archive';
import { checkWorkflowMove, checkWorkflowMoveForAgent } from '../../src/main/workflows/workflow-lock-check';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import { WorkflowRepository } from '../../src/main/db/repositories/workflow-repository';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import { IPC } from '../../src/shared/ipc-channels';
import type { Task } from '../../src/shared/types';
import { openTwoBoards, type TwoBoards } from './helpers/two-boards';

const PROJECT_ID = 'project-1';
const FINISHED_AT = '2026-10-04T11:30:00.000Z';
const PR_URL = 'https://github.com/owner/repo/pull/7';

type BoardKey = 'home' | 'other';

function makeContext(): IpcContext {
  return {
    currentProjectId: PROJECT_ID,
    currentProjectPath: '/mock/project',
    boardEvents: { emitBoardChanged: vi.fn() },
    mainWindow: { isDestroyed: () => false, webContents: { send: vi.fn() } },
    sessionManager: {
      drainQueue: vi.fn(),
      columnBlocks: () => false,
      holdColumnSlot: () => () => undefined,
      killByTaskId: vi.fn(),
      removeByTaskId: vi.fn(),
      listSessions: () => [],
      listShellPanesOfTask: () => [],
      suspend: vi.fn(async () => {}),
      getSession: () => undefined,
      findLiveSessionByTaskId: () => null,
      hasLiveOrStartingSession: () => false,
    },
    configManager: { getEffectiveConfig: () => ({ git: { defaultBaseBranch: 'main' } }) },
    boardConfigManager: { getDefaultBaseBranch: () => null },
    terminalSubmitScheduler: { cancel: vi.fn(), scheduleKeystrokes: vi.fn(), hasPending: () => false },
    projectRepo: { getById: () => ({ id: PROJECT_ID, default_agent: 'claude' }) },
  } as unknown as IpcContext;
}

describe('a task moving between two boards', () => {
  let project: TwoBoards;
  let tasks: TaskRepository;

  beforeEach(() => {
    vi.clearAllMocks();
    harness.spawnAgent.mockImplementation(async () => {});
    project = openTwoBoards();
    tasks = new TaskRepository(project.db);
    harness.database = project.db;
    harness.repos = { tasks, swimlanes: project.swimlanes, automations: {}, automationRuns: {}, attachments: {} };
  });

  afterEach(() => project.db.close());

  const columnId = (board: BoardKey, name: string) => project.column(board, name).id;

  const move = (task: Task, toSwimlaneId: string) => handleTaskMove(
    makeContext(), { taskId: task.id, targetSwimlaneId: toSwimlaneId, targetPosition: 0 }, 'renderer', PROJECT_ID, '/mock/project',
  );

  const taskIn = (board: BoardKey, column: string) => tasks.create({
    title: 'Fix the login page', description: '', swimlane_id: columnId(board, column),
  });

  describe('from one To Do to another', () => {
    const linkedTaskIn = (column: string) => {
      const created = taskIn('home', column);
      return tasks.update({
        id: created.id, pushed_branch: 'fix-login', pr_url: PR_URL, pr_number: 7, pr_state: 'open',
      });
    };

    it('keeps the PR link and the held messages, since it is no reset', async () => {
      const task = linkedTaskIn('To Do');

      await move(task, columnId('other', 'To Do'));

      expect(tasks.getById(task.id)).toMatchObject({
        swimlane_id: columnId('other', 'To Do'), pr_url: PR_URL, pr_number: 7, pushed_branch: 'fix-login',
      });
      expect(harness.clearHeldMessages).not.toHaveBeenCalled();
    });

    it('still forgets both on a move from a working column to the other board\'s To Do', async () => {
      const task = linkedTaskIn('Executing');

      await move(task, columnId('other', 'To Do'));

      expect(tasks.getById(task.id)).toMatchObject({ pr_url: null, pr_number: null, pushed_branch: null });
      expect(harness.clearHeldMessages).toHaveBeenCalledWith(PROJECT_ID, task.id);
    });
  });

  describe('from one Done to another', () => {
    it('keeps the day it finished, counts no second completion and runs the new Done\'s enter rows', async () => {
      const created = taskIn('home', 'Done');
      project.db.prepare('UPDATE tasks SET archived_at = ? WHERE id = ?').run(FINISHED_AT, created.id);

      await move(tasks.getById(created.id)!, columnId('other', 'Done'));

      expect(tasks.getById(created.id)).toMatchObject({ swimlane_id: columnId('other', 'Done'), archived_at: FINISHED_AT });
      expect(harness.trackEvent.mock.calls.map(([name]) => name)).not.toContain('task_complete');
      const entered = harness.executeTransition.mock.calls.filter(([, , trigger]) => trigger === 'enter');
      expect(entered.map(([, lane]) => (lane as { id: string }).id)).toEqual([columnId('other', 'Done')]);
    });
  });

  describe('with a wait the other board has no column for', () => {
    /** A card in `column` of the home board with a wait on Code Review, which the other board lacks. */
    const waitingTaskIn = (column: string, state: 'running' | 'paused' | 'done'): Task => {
      project.swimlanes.delete(columnId('other', 'Code Review'));
      const workflows = new WorkflowRepository(project.db);
      const workflowId = workflows.create({ title: 'Fixes' }).id;
      workflows.setState(workflowId, state);
      const created = tasks.create({
        title: 'Budgets API',
        description: '',
        swimlane_id: columnId('home', column),
        workflow: {
          workflow_id: workflowId,
          workflow_project_id: PROJECT_ID,
          route_start_swimlane_id: null,
          route_last_swimlane_id: null,
          skipped_swimlane_ids: [],
          canvas_x: null,
          canvas_y: null,
        },
      });
      tasks.setWaits(created.id, [columnId('home', 'Code Review')]);
      return tasks.getById(created.id)!;
    };

    const byHand = (task: Task, toSwimlaneId: string) => checkWorkflowMove(makeContext(), {
      projectId: PROJECT_ID, task, toSwimlaneId, origin: 'renderer', moverIsTaskAgent: false,
    });

    it('refuses a move by hand while the wait is still ahead, and the card stays', async () => {
      const task = waitingTaskIn('Planning', 'paused');

      await expect(move(task, columnId('other', 'Executing'))).rejects.toThrow('Code Review');

      expect(tasks.getById(task.id)?.swimlane_id).toBe(columnId('home', 'Planning'));
    });

    it('refuses the task\'s own agent too, before its move is fired', () => {
      const task = waitingTaskIn('Planning', 'running');

      expect(checkWorkflowMoveForAgent(PROJECT_ID, task, columnId('other', 'Executing'), true)).toContain('Code Review');
    });

    it('lets the card go once the wait is behind it', () => {
      const task = waitingTaskIn('Testing', 'paused');

      expect(byHand(task, columnId('other', 'Testing'))).toBeNull();
      expect(checkWorkflowMoveForAgent(PROJECT_ID, task, columnId('other', 'Testing'), true)).toBeNull();
    });

    it('holds nothing once the workflow is done', () => {
      const task = waitingTaskIn('Planning', 'done');

      expect(byHand(task, columnId('other', 'Executing'))).toBeNull();
      expect(checkWorkflowMoveForAgent(PROJECT_ID, task, columnId('other', 'Executing'), true)).toBeNull();
    });
  });

  describe('for a workflow task', () => {
    /** Home-board route, skip and wait, in `column` of the home board, archived when that is Done. */
    const workflowTaskIn = (column: string): Task => {
      const workflows = new WorkflowRepository(project.db);
      const workflowId = workflows.create({ title: 'Fixes' }).id;
      // Finished, so the workflow lock holds the card for nobody.
      workflows.setState(workflowId, 'done');
      const created = tasks.create({
        title: 'Budgets API',
        description: '',
        swimlane_id: columnId('home', column),
        workflow: {
          workflow_id: workflowId,
          workflow_project_id: PROJECT_ID,
          route_start_swimlane_id: columnId('home', 'Planning'),
          route_last_swimlane_id: columnId('home', 'Done'),
          skipped_swimlane_ids: [columnId('home', 'Testing')],
          canvas_x: null,
          canvas_y: null,
        },
      });
      tasks.setWaits(created.id, [columnId('home', 'Code Review')]);
      if (column === 'Done') tasks.archive(created.id);
      return tasks.getById(created.id)!;
    };

    const routeOn = (board: BoardKey) => ({
      route_start_swimlane_id: columnId(board, 'Planning'),
      route_last_swimlane_id: columnId(board, 'Done'),
      skipped_swimlane_ids: [columnId(board, 'Testing')],
      wait_swimlane_ids: [columnId(board, 'Code Review')],
    });

    it('points the route at the new board when the move runs', async () => {
      const task = workflowTaskIn('Planning');

      await move(task, columnId('other', 'Planning'));

      expect(tasks.getById(task.id)).toMatchObject(routeOn('other'));
    });

    it('gives the old route back when the move fails and the card goes back', async () => {
      const task = workflowTaskIn('Planning');
      let routeWhileStarting: unknown = null;
      harness.spawnAgent.mockImplementation(async () => {
        routeWhileStarting = tasks.getById(task.id)?.wait_swimlane_ids;
        throw new Error('the agent did not start');
      });

      await move(task, columnId('other', 'Executing')).catch(() => {});

      expect(routeWhileStarting).toEqual([columnId('other', 'Code Review')]);
      expect(tasks.getById(task.id)).toMatchObject({ swimlane_id: columnId('home', 'Planning'), ...routeOn('home') });
    });

    it('points the route at the board an unarchive restores it to', async () => {
      registerTaskArchiveHandlers(makeContext());
      const task = workflowTaskIn('Done');

      await harness.ipcHandlers.get(IPC.TASK_UNARCHIVE)!({}, { id: task.id, targetSwimlaneId: columnId('other', 'Executing') }, PROJECT_ID);

      expect(tasks.getById(task.id)).toMatchObject({ archived_at: null, ...routeOn('other') });
    });

    it('points every route at the board a bulk unarchive restores to', async () => {
      registerTaskArchiveHandlers(makeContext());
      const first = workflowTaskIn('Done');
      const second = workflowTaskIn('Done');

      await harness.ipcHandlers.get(IPC.TASK_BULK_UNARCHIVE)!({}, [first.id, second.id], columnId('other', 'Executing'), PROJECT_ID);

      expect(tasks.getById(first.id)).toMatchObject(routeOn('other'));
      expect(tasks.getById(second.id)).toMatchObject(routeOn('other'));
    });
  });
});
