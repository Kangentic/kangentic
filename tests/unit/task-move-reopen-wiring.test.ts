/**
 * The wiring of a person's reopen in handleTaskMove (#1334), on the mocked
 * harness of task-move-rollback.test.ts. The pieces are pinned elsewhere
 * (`isReopenMove` and the lock in workflow-lock-check-reopen.test.ts,
 * `pauseForReopen` and `undoReopen` in workflow-service.test.ts); this file
 * pins only that the handler calls them at the right points:
 *   - a reopen move pauses the workflow BEFORE the move, and takes the pause
 *     back AFTER it however the move ended (it resolved, or threw);
 *   - no records, or no reopen, means no undo;
 *   - an undo that fails never turns a finished move into a rejection.
 *
 * What a user loses if it breaks: a card taken out of Done runs with the rest
 * of the workflow still going, or a failed move leaves the workflow paused.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Task, Swimlane } from '../../src/shared/types';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../../src/main/git/git-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/git-client')>()),
  gitAt: vi.fn(() => ({ diffSummary: vi.fn(async () => ({ insertions: 0, deletions: 0, changed: 0 })) })),
}));
vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({})) }));
vi.mock('../../src/main/db/repositories/task-repository', () => ({ TaskRepository: class {} }));
vi.mock('../../src/main/db/repositories/session-repository', () => ({
  SessionRepository: class {
    getLatestForTask = vi.fn(() => null);
    updateGitStats = vi.fn();
  },
}));
vi.mock('../../src/main/db/repositories/swimlane-repository', () => ({ SwimlaneRepository: class {} }));
vi.mock('../../src/main/db/repositories/action-repository', () => ({ ActionRepository: class {} }));
vi.mock('../../src/main/db/repositories/attachment-repository', () => ({ AttachmentRepository: class {} }));
vi.mock('../../src/main/git/worktree-manager', () => ({
  WorktreeManager: class {
    withLock = vi.fn(async (fn: () => Promise<unknown>) => fn());
    removeWorktree = vi.fn(async () => true);
    pruneWorktrees = vi.fn(async () => {});
    removeBranch = vi.fn(async () => {});
    static scheduleBackgroundPrune = vi.fn();
  },
}));
vi.mock('../../src/main/analytics/analytics', () => ({ trackEvent: vi.fn() }));
vi.mock('../../src/main/pr/pr-linking', () => ({ autoLinkPRForTask: vi.fn() }));
vi.mock('../../src/main/transition-engine/session-lifecycle', () => ({
  markRecordExited: vi.fn(),
  markRecordSuspended: vi.fn(),
}));
vi.mock('../../src/main/transition-engine/spawn-progress', () => ({
  emitSpawnProgress: vi.fn(),
  clearSpawnProgress: vi.fn(),
  createProgressCallback: vi.fn(() => vi.fn()),
}));
vi.mock('../../src/main/transition-engine/agent-resolver', () => ({
  resolveTargetAgent: vi.fn(() => ({ agent: 'claude', isHandoff: false })),
}));
vi.mock('../../src/main/ipc/handlers/backlog', () => ({ abortBacklogPromotion: vi.fn() }));
vi.mock('../../src/main/ipc/handlers/session-metrics', () => ({
  captureSessionMetrics: vi.fn(),
  refineTranscriptTokens: vi.fn(),
  refineTranscriptToolCounts: vi.fn(),
}));
vi.mock('../../src/main/agent/shared', () => ({
  interpolateTemplate: vi.fn((template: string) => template),
  resolveBridgeScript: vi.fn(() => '/mock/bridge.js'),
  execVersion: vi.fn(async () => '1.0.0'),
}));

// The lock and the reopen are the subject's neighbours: this file decides what they answer.
const mockCheckWorkflowMove = vi.fn(() => null);
const mockIsReopenMove = vi.fn(() => false);
const mockReadTaskForPrecheck = vi.fn();
vi.mock('../../src/main/workflows/workflow-lock-check', () => ({
  checkWorkflowMove: (...args: unknown[]) => mockCheckWorkflowMove(...(args as [])),
  isReopenMove: (...args: unknown[]) => mockIsReopenMove(...(args as [])),
  readTaskForWorkflowPrecheck: (...args: unknown[]) => mockReadTaskForPrecheck(...args),
}));
const mockPauseForReopen = vi.fn();
const mockUndoReopen = vi.fn();
vi.mock('../../src/main/workflows/workflow-reopen', () => ({
  pauseForReopen: (...args: unknown[]) => mockPauseForReopen(...args),
  undoReopen: (...args: unknown[]) => mockUndoReopen(...args),
}));

const mockGetProjectRepos = vi.fn();
const mockEnsureTaskWorktree = vi.fn(async () => null);
vi.mock('../../src/main/ipc/helpers/index', () => ({
  getProjectRepos: (...args: unknown[]) => mockGetProjectRepos(...args),
  ensureTaskWorktree: (...args: unknown[]) => mockEnsureTaskWorktree(...args),
  ensureTaskBranchCheckout: vi.fn(async () => {}),
  spawnAgent: vi.fn(async () => {}),
  createTransitionEngine: vi.fn(() => ({ executeTransition: vi.fn(async () => ({ failures: [] })) })),
  cleanupTaskResources: vi.fn(async () => {}),
  deleteTaskWorktree: vi.fn(async () => true),
  autoSpawnForTask: vi.fn(async () => {}),
}));

import { handleTaskMove } from '../../src/main/ipc/handlers/task-move';

const TASK_ID = 'task-aaa00001';
const DONE_LANE_ID = 'lane-done';
const TARGET_LANE_ID = 'lane-doing';
const MOVE_INPUT = { taskId: TASK_ID, targetSwimlaneId: TARGET_LANE_ID, targetPosition: 0 };
const RECORDS = [{ homeProjectId: 'proj-test', workflowId: 'workflow-1', entries: [{ taskId: TASK_ID, reopenedAt: '2026-01-01T00:00:00.000Z' }] }];

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: TASK_ID, display_id: 1, title: 'My Task', description: '', swimlane_id: DONE_LANE_ID, position: 0,
    agent: null, session_id: null, worktree_path: null, branch_name: null, pr_number: null, pr_url: null,
    base_branch: null, use_worktree: null, labels: [], priority: 0, attachment_count: 0, archived_at: null,
    created_at: '2025-01-01T00:00:00.000Z', updated_at: '2025-01-01T00:00:00.000Z', ...overrides,
  } as Task;
}

function makeLane(id: string, overrides: Partial<Swimlane> = {}): Swimlane {
  return {
    id, name: `Lane ${id}`, role: null, position: 0, color: '#888', icon: null, is_archived: false, is_ghost: false,
    permission_mode: null, auto_spawn: true, auto_command: null, plan_exit_target_id: null, agent_override: null,
    model_override: null, effort_override: null, handoff_context: false, created_at: '2025-01-01T00:00:00.000Z',
    ...overrides,
  } as Swimlane;
}

describe('handleTaskMove: a reopen pauses the workflow and takes the pause back', () => {
  let taskRepo: { getById: ReturnType<typeof vi.fn>; move: ReturnType<typeof vi.fn>; update: ReturnType<typeof vi.fn>; list: ReturnType<typeof vi.fn>; archive: ReturnType<typeof vi.fn> };
  let context: never;

  beforeEach(() => {
    vi.clearAllMocks();
    mockCheckWorkflowMove.mockReturnValue(null);
    mockIsReopenMove.mockReturnValue(false);
    mockPauseForReopen.mockResolvedValue(RECORDS);
    mockUndoReopen.mockResolvedValue(undefined);
    mockEnsureTaskWorktree.mockResolvedValue(null);
    const task = makeTask({ workflow_id: 'workflow-1', workflow_project_id: 'proj-test' } as Partial<Task>);
    mockReadTaskForPrecheck.mockReturnValue(task);
    taskRepo = {
      getById: vi.fn(() => ({ ...task, session_id: null })),
      move: vi.fn(),
      update: vi.fn(),
      list: vi.fn(() => [{ ...task }]),
      archive: vi.fn(),
    };
    const lanes = new Map([[DONE_LANE_ID, makeLane(DONE_LANE_ID, { role: 'done' })], [TARGET_LANE_ID, makeLane(TARGET_LANE_ID)]]);
    mockGetProjectRepos.mockReturnValue({
      tasks: taskRepo,
      swimlanes: { getById: vi.fn((id: string) => lanes.get(id) ?? null), list: vi.fn(() => [...lanes.values()]) },
      actions: { getTransitionsFor: vi.fn(() => []) },
      attachments: { deleteByTaskId: vi.fn() },
    });
    context = {
      currentProjectId: 'proj-test',
      currentProjectPath: '/mock/project',
      boardEvents: { emitBoardChanged: vi.fn() },
      mainWindow: { isDestroyed: vi.fn(() => false), webContents: { send: vi.fn() } },
      sessionManager: {
        removeByTaskId: vi.fn(), killByTaskId: vi.fn(), listSessions: vi.fn(() => []), suspend: vi.fn(async () => {}),
        drainQueue: vi.fn(), columnBlocks: vi.fn(() => false), isResuming: vi.fn(() => false),
        holdColumnSlot: vi.fn(() => () => undefined), getSession: vi.fn((id: string) => ({ id, status: 'running' })),
        findLiveSessionByTaskId: vi.fn(() => null),
      },
      configManager: { getEffectiveConfig: vi.fn(() => ({ git: { defaultBaseBranch: 'main' } })) },
      boardConfigManager: { getDefaultBaseBranch: vi.fn(() => null) },
      terminalSubmitScheduler: { cancel: vi.fn(), scheduleKeystrokes: vi.fn() },
      projectRepo: { getById: vi.fn(() => ({ id: 'proj-test', default_agent: 'claude' })) },
    } as never;
  });

  it('pauses before the move, and takes the same records back after a move that resolved', async () => {
    mockIsReopenMove.mockReturnValue(true);

    await handleTaskMove(context, MOVE_INPUT, 'renderer');

    expect(mockPauseForReopen).toHaveBeenCalledTimes(1);
    expect(mockPauseForReopen).toHaveBeenCalledWith(context, 'proj-test', [expect.objectContaining({ id: TASK_ID, workflow_id: 'workflow-1' })]);
    expect(mockIsReopenMove).toHaveBeenCalledWith('proj-test', expect.objectContaining({ id: TASK_ID }), TARGET_LANE_ID, 'renderer');
    // The move really ran, and the pause came first.
    expect(taskRepo.move).toHaveBeenCalled();
    expect(mockPauseForReopen.mock.invocationCallOrder[0]).toBeLessThan(taskRepo.move.mock.invocationCallOrder[0]);
    expect(mockUndoReopen).toHaveBeenCalledTimes(1);
    expect(mockUndoReopen).toHaveBeenCalledWith(context, 'proj-test', RECORDS);
    expect(taskRepo.move.mock.invocationCallOrder[0]).toBeLessThan(mockUndoReopen.mock.invocationCallOrder[0]);
  });

  it('takes the pause back when the move throws, and the original error propagates', async () => {
    mockIsReopenMove.mockReturnValue(true);
    mockEnsureTaskWorktree.mockRejectedValue(new Error('git error: branch locked'));

    await expect(handleTaskMove(context, MOVE_INPUT, 'renderer')).rejects.toThrow('Worktree setup failed');

    expect(mockPauseForReopen).toHaveBeenCalledTimes(1);
    expect(mockUndoReopen).toHaveBeenCalledTimes(1);
    expect(mockUndoReopen).toHaveBeenCalledWith(context, 'proj-test', RECORDS);
  });

  it('never undoes when the workflow made no pause (no records)', async () => {
    mockIsReopenMove.mockReturnValue(true);
    mockPauseForReopen.mockResolvedValue([]);

    await handleTaskMove(context, MOVE_INPUT, 'renderer');

    expect(mockPauseForReopen).toHaveBeenCalledTimes(1);
    expect(mockUndoReopen).not.toHaveBeenCalled();
  });

  it('never pauses or undoes when the move is no reopen', async () => {
    mockIsReopenMove.mockReturnValue(false);

    await handleTaskMove(context, MOVE_INPUT, 'renderer');

    expect(mockPauseForReopen).not.toHaveBeenCalled();
    expect(mockUndoReopen).not.toHaveBeenCalled();
  });

  it('does not turn a finished move into a rejection when the undo fails', async () => {
    mockIsReopenMove.mockReturnValue(true);
    mockUndoReopen.mockRejectedValue(new Error('database busy'));

    await expect(handleTaskMove(context, MOVE_INPUT, 'renderer')).resolves.toBeUndefined();

    expect(mockUndoReopen).toHaveBeenCalledTimes(1);
  });
});
