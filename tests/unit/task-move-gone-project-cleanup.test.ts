/**
 * `handleTaskMove`'s stale-resource cleanup is skipped when the project folder is
 * gone (Sentry DESKTOP-4N). The cleanup builds a second `WorktreeManager` on the
 * same folder, which throws the same missing-folder error and logs a "Stale
 * resource cleanup failed" warning for a folder that holds nothing to clean.
 *
 * The harness mirrors task-move-stale-branch-cleanup.test.ts: WorktreeManager is
 * a hoisted stand-in that counts constructions, `ensureTaskWorktree` is the
 * failing step, and `isProjectFolderMissing` is the real classifier.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Task, Swimlane } from '../../src/shared/types';

const { constructedManagers, mockWithLock, mockPruneWorktrees, mockRemoveBranch } = vi.hoisted(() => ({
  constructedManagers: { count: 0 },
  mockWithLock: vi.fn(async (fn: () => Promise<unknown>) => fn()),
  mockPruneWorktrees: vi.fn(async () => {}),
  mockRemoveBranch: vi.fn(async () => {}),
}));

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
  GitQueuePriority: { USER: 0, BACKGROUND: 10 },
  WorktreeManager: class {
    constructor() {
      constructedManagers.count += 1;
    }
    withLock = mockWithLock;
    removeWorktree = vi.fn(async () => true);
    pruneWorktrees = mockPruneWorktrees;
    removeBranch = mockRemoveBranch;
    static scheduleBackgroundPrune = vi.fn();
  },
}));
vi.mock('../../src/main/analytics/analytics', () => ({ trackEvent: vi.fn() }));
vi.mock('../../src/main/transition-engine/session-lifecycle', () => ({
  markRecordExited: vi.fn(),
  markRecordSuspended: vi.fn(),
}));
vi.mock('../../src/main/transition-engine/spawn-progress', () => ({
  emitSpawnProgress: vi.fn(),
  emitSpawnWaiting: vi.fn(),
  clearSpawnProgress: vi.fn(),
  createProgressCallback: vi.fn(() => vi.fn()),
  getInFlightSpawnProgress: vi.fn(() => ({})),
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
vi.mock('../../src/main/shutdown-state', () => ({
  isShuttingDown: vi.fn(() => false),
  setShuttingDown: vi.fn(),
}));

const mockEnsureTaskWorktree = vi.fn();
const mockGetProjectRepos = vi.fn();

vi.mock('../../src/main/ipc/helpers/index', () => ({
  getProjectRepos: (...args: unknown[]) => mockGetProjectRepos(...args),
  ensureTaskWorktree: (...args: unknown[]) => mockEnsureTaskWorktree(...args),
  ensureTaskBranchCheckout: vi.fn(async () => {}),
  spawnAgent: vi.fn(async () => {}),
  createTransitionEngine: vi.fn(() => ({})),
  cleanupTaskResources: vi.fn(async () => {}),
  deleteTaskWorktree: vi.fn(async () => true),
  autoSpawnForTask: vi.fn(async () => {}),
}));
vi.mock('../../src/main/pr/pr-linking', () => ({ autoLinkPRForTask: vi.fn() }));

import { handleTaskMove } from '../../src/main/ipc/handlers/task-move';
import { ProjectFolderMissingError } from '../../src/main/git/worktree-errors';

const TASK_ID = 'task-gone-project-0001';
const SOURCE_LANE_ID = 'lane-todo';
const TARGET_LANE_ID = 'lane-doing';

function makeTask(): Task {
  return {
    id: TASK_ID,
    display_id: 1,
    title: 'Rework notifications',
    description: '',
    swimlane_id: SOURCE_LANE_ID,
    position: 0,
    agent: null,
    session_id: null,
    worktree_path: null,
    branch_name: null,
    pr_number: null,
    pr_url: null,
    base_branch: null,
    use_worktree: null,
    labels: [],
    priority: 0,
    attachment_count: 0,
    archived_at: null,
    created_at: '2025-01-01T00:00:00.000Z',
    updated_at: '2025-01-01T00:00:00.000Z',
  };
}

function makeSwimlane(id: string, overrides: Partial<Swimlane> = {}): Swimlane {
  return {
    id,
    name: `Lane ${id}`,
    role: null,
    position: 0,
    color: '#888',
    icon: null,
    is_archived: false,
    is_ghost: false,
    permission_mode: null,
    auto_spawn: true,
    auto_command: null,
    plan_exit_target_id: null,
    agent_override: null,
    model_override: null,
    effort_override: null,
    handoff_context: false,
    created_at: '2025-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeContext() {
  return {
    currentProjectId: 'proj-gone',
    currentProjectPath: '/mock/gone-project',
    boardEvents: { emitBoardChanged: vi.fn() },
    mainWindow: { isDestroyed: vi.fn(() => false), webContents: { send: vi.fn() } },
    sessionManager: {
      drainQueue: vi.fn(),
      columnBlocks: vi.fn(() => false),
      isResuming: vi.fn(() => false),
      holdColumnSlot: vi.fn(() => () => undefined),
      removeByTaskId: vi.fn(),
      killByTaskId: vi.fn(),
      listSessions: vi.fn(() => []),
      suspend: vi.fn(async () => {}),
      getSession: vi.fn((id: string) => ({ id, status: 'running' })),
      findLiveSessionByTaskId: vi.fn(() => null),
    },
    configManager: { getEffectiveConfig: vi.fn(() => ({ git: { defaultBaseBranch: 'main' } })) },
    boardConfigManager: { getDefaultBaseBranch: vi.fn(() => null) },
    terminalSubmitScheduler: { cancel: vi.fn(), scheduleKeystrokes: vi.fn() },
    projectRepo: { getById: vi.fn(() => ({ id: 'proj-gone', default_agent: 'claude' })) },
  };
}

/** Move a task whose worktree step fails with `failure`; the move rejects by design. */
async function runMoveFailingWith(failure: Error): Promise<void> {
  const task = makeTask();
  const sourceLane = makeSwimlane(SOURCE_LANE_ID, { role: 'todo' });
  const targetLane = makeSwimlane(TARGET_LANE_ID);
  mockGetProjectRepos.mockReturnValue({
    tasks: {
      getById: vi.fn(() => ({ ...task })),
      move: vi.fn(),
      update: vi.fn(),
      list: vi.fn(() => [{ ...task }]),
      archive: vi.fn(),
    },
    swimlanes: {
      getById: vi.fn((id: string) => (id === SOURCE_LANE_ID ? sourceLane : id === TARGET_LANE_ID ? targetLane : null)),
      list: vi.fn(() => [sourceLane, targetLane]),
    },
    actions: { getTransitionsFor: vi.fn(() => []) },
    attachments: { deleteByTaskId: vi.fn() },
  });
  mockEnsureTaskWorktree.mockRejectedValue(failure);

  await expect(
    handleTaskMove(makeContext() as never, { taskId: task.id, targetSwimlaneId: TARGET_LANE_ID, targetPosition: 0 }, 'renderer'),
  ).rejects.toThrow();
}

let warnSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.clearAllMocks();
  constructedManagers.count = 0;
  mockWithLock.mockImplementation(async (fn: () => Promise<unknown>) => fn());
  warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('handleTaskMove stale cleanup after a worktree failure', () => {
  it('attempts no cleanup when the project folder is gone', async () => {
    await runMoveFailingWith(new ProjectFolderMissingError());

    expect(constructedManagers.count).toBe(0);
    expect(mockPruneWorktrees).not.toHaveBeenCalled();
    expect(mockRemoveBranch).not.toHaveBeenCalled();
    expect(warnSpy.mock.calls.some((call) => String(call[0]).includes('Stale resource cleanup failed'))).toBe(false);
  });

  it('attempts the cleanup for any other worktree failure', async () => {
    await runMoveFailingWith(new Error("fatal: 'branch' is already used by worktree at '/repo'"));

    expect(constructedManagers.count).toBe(1);
    expect(mockPruneWorktrees).toHaveBeenCalledTimes(1);
  });
});
