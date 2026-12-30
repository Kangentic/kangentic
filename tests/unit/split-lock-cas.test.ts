/**
 * Split-lock CAS invariants for TASK_MOVE and SESSION_RESUME.
 *
 * After the 2026-04-20 refactor, both handlers use a three-phase pattern:
 *   Phase 1 (locked)   - DB mutations + PTY kill/suspend dispatch
 *   Phase 2 (unlocked) - ensureTaskWorktree (serialized per-project by
 *                        WorktreeManager.projectQueues)
 *   Phase 3 (locked)   - re-read task state and bail if invariants changed
 *                        during the Phase 2 gap
 *
 * These tests exercise the CAS bail-out in Phase 3: if a concurrent handler
 * mutates task.swimlane_id or task.session_id while Phase 2 is holding the
 * lock open, Phase 3 must detect the change and skip the spawn rather than
 * producing a stale PTY or a duplicate session.
 *
 * task-lifecycle-lock is the REAL implementation so the handler-level lock
 * semantics are observable; only I/O helpers, repos, and sessionManager are
 * mocked.
 */

import { describe, it, expect, vi, beforeEach, type MockInstance } from 'vitest';
import type { Session } from '../../src/shared/types';

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------

const capturedHandlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, handler: (...args: unknown[]) => unknown) => {
      capturedHandlers.set(channel, handler);
    }),
    on: vi.fn(),
  },
}));

vi.mock('node:fs', () => ({
  default: {
    existsSync: vi.fn(() => false),
  },
}));

vi.mock('../../src/main/git/git-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/git-client')>()),
  gitAt: vi.fn(() => ({ diffSummary: vi.fn(async () => ({ insertions: 0, deletions: 0, changed: 0 })) })),
}));

vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({})) }));
vi.mock('../../src/main/db/repositories/session-repository', () => ({
  SessionRepository: class {
    // No own-record row, so the capture sites fall back to getLatestForTask.
    findByAnyId = vi.fn(() => undefined);
    getLatestForTask = vi.fn(() => null);
    insert = vi.fn();
    updateStatus = vi.fn();
    updateGitStats = vi.fn();
  },
}));

vi.mock('../../src/main/git/worktree-manager', () => ({
  WorktreeManager: class {
    withLock = vi.fn(async (fn: () => Promise<unknown>) => fn());
    removeWorktree = vi.fn(async () => {});
    pruneWorktrees = vi.fn(async () => {});
    removeBranch = vi.fn(async () => {});
    static scheduleBackgroundPrune = vi.fn();
  },
}));

vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: vi.fn(),
}));

// handleTaskMove fires this itself now (it used to live at the call sites these
// tests bypass), so without the mock every successful move here runs the real
// helper against mocked repositories. It swallows its own errors, so the damage
// is invisible rather than absent - the same reason the other task-move suites
// already mock it.
vi.mock('../../src/main/pr/pr-linking', () => ({
  autoLinkPRForTask: vi.fn(),
}));

vi.mock('../../src/main/transition-engine/session-lifecycle', () => ({
  markRecordExited: vi.fn(),
  markRecordSuspended: vi.fn(),
  promoteRecord: vi.fn(),
  recoverStaleSessionId: vi.fn(),
}));

vi.mock('../../src/main/transition-engine/agent-resolver', () => ({
  resolveTargetAgent: vi.fn(() => ({ agent: 'claude', isHandoff: false })),
}));

vi.mock('../../src/main/transition-engine/spawn-progress', () => ({
  emitSpawnProgress: vi.fn(),
  clearSpawnProgress: vi.fn(),
  createProgressCallback: vi.fn(() => vi.fn()),
  claimSpawnProgress: vi.fn(() => ({ onProgress: vi.fn(), release: vi.fn() })),
}));

vi.mock('../../src/main/agent/shared', () => ({
  interpolateTemplate: vi.fn((template: string) => template),
}));

vi.mock('../../src/main/ipc/handlers/session-metrics', () => ({
  captureSessionMetrics: vi.fn(),
  refineTranscriptTokens: vi.fn(),
  refineTranscriptToolCounts: vi.fn(),
}));

// The backlog handler exposes abortBacklogPromotion, imported by task-move.
vi.mock('../../src/main/ipc/handlers/backlog', () => ({
  abortBacklogPromotion: vi.fn(),
}));

// Mocked IPC helpers - configured per test
const mockGetProjectRepos = vi.fn();
const mockEnsureTaskWorktree = vi.fn(async () => {});
const mockEnsureTaskBranchCheckout = vi.fn(async () => {});
const mockSpawnAgent = vi.fn(async () => {});
const mockCreateTransitionEngine = vi.fn();
const mockCleanupTaskResources = vi.fn(async () => {});
const mockDeleteTaskWorktree = vi.fn(async () => true);
const mockResolveSpawnOverrides = vi.fn((..._args: unknown[]) => ({}));
const mockNotifySpawnBlocked = vi.fn((..._args: unknown[]) => {});

vi.mock('../../src/main/ipc/helpers', () => ({
  getProjectRepos: (...args: unknown[]) => mockGetProjectRepos(...args),
  // sessions.ts imports it for the exit handler's startup-failure notice. A
  // spy rather than a missing export: a SESSION_RESUME that started passing a
  // failure hook through it would otherwise hit a missing-export error that
  // resumeTaskSession's hook guard swallows, and the no-notice test below
  // would stay green.
  notifySpawnBlocked: (...args: unknown[]) => mockNotifySpawnBlocked(...args),
  // Read by SESSION_RESUME's Phase 3 just before the engine call; the scenarios
  // that stop at a Phase 1 or Phase 2 exit never reach it.
  resolveSpawnOverrides: (...args: unknown[]) => mockResolveSpawnOverrides(...args),
  ensureTaskWorktree: (...args: unknown[]) => mockEnsureTaskWorktree(...args),
  ensureTaskBranchCheckout: (...args: unknown[]) => mockEnsureTaskBranchCheckout(...args),
  spawnAgent: (...args: unknown[]) => mockSpawnAgent(...args),
  createTransitionEngine: (...args: unknown[]) => mockCreateTransitionEngine(...args),
  cleanupTaskResources: (...args: unknown[]) => mockCleanupTaskResources(...args),
  deleteTaskWorktree: (...args: unknown[]) => mockDeleteTaskWorktree(...args),
}));

// Import under test AFTER all mocks are registered
import { registerTaskMoveHandlers, handleTaskMove } from '../../src/main/ipc/handlers/task-move';
import { registerSessionHandlers } from '../../src/main/ipc/handlers/sessions';
import { IPC } from '../../src/shared/ipc-channels';
import { resolveTargetAgent } from '../../src/main/transition-engine/agent-resolver';
import { claimSpawnProgress, clearSpawnProgress } from '../../src/main/transition-engine/spawn-progress';
import { abortInFlightResume } from '../../src/main/ipc/handlers/session-resume-controllers';
import { withTaskLock } from '../../src/main/ipc/task-lifecycle-lock';

/** The claim SESSION_RESUME took, from the mocked claimSpawnProgress. */
function resumeClaim(): { onProgress: MockInstance; release: MockInstance } | undefined {
  return vi.mocked(claimSpawnProgress).mock.results[0]?.value as { onProgress: MockInstance; release: MockInstance } | undefined;
}

// ---------------------------------------------------------------------------
// Shared fixtures
// ---------------------------------------------------------------------------

interface MockTask {
  id: string;
  title: string;
  swimlane_id: string;
  position: number;
  worktree_path: string | null;
  session_id: string | null;
  branch_name: string | null;
  base_branch: string | null;
  agent: string;
}

interface MockSwimlane {
  id: string;
  role: string | null;
  auto_spawn: boolean;
  auto_command: string | null;
  permission_mode: string | null;
  agent_override: string | null;
}

function createMockTask(id: string, overrides: Partial<MockTask> = {}): MockTask {
  return {
    id,
    title: `Task ${id}`,
    swimlane_id: 'lane-todo',
    position: 0,
    worktree_path: null,
    session_id: null,
    branch_name: null,
    base_branch: null,
    agent: 'claude',
    ...overrides,
  };
}

function createMockSwimlane(id: string, overrides: Partial<MockSwimlane> = {}): MockSwimlane {
  return {
    id,
    role: null,
    auto_spawn: true,
    auto_command: null,
    permission_mode: null,
    agent_override: null,
    ...overrides,
  };
}

function createMockContext() {
  return {
    currentProjectId: 'proj-1',
    currentProjectPath: '/mock/project',
    boardEvents: { emitBoardChanged: vi.fn() },
    mainWindow: {
      isDestroyed: vi.fn(() => false),
      webContents: { send: vi.fn() },
    },
    sessionManager: {
      drainQueue: vi.fn(),
      columnBlocks: vi.fn(() => false),
      holdColumnSlot: vi.fn(() => () => undefined),
      listSessions: vi.fn(() => []),
      getSession: vi.fn(() => null),
      // Required by reconcileTaskSessionRef's heal-by-taskId fallback.
      // Default to undefined (no live session) so existing CAS scenarios
      // see the stale-clear behavior they did before the fallback was
      // introduced.
      findLiveSessionByTaskId: vi.fn(() => undefined),
      getSessionTaskId: vi.fn(() => null),
      getSessionProjectId: vi.fn(() => null),
      killByTaskId: vi.fn(),
      removeByTaskId: vi.fn(),
      suspend: vi.fn(async () => {}),
      kill: vi.fn(async () => {}),
      getActivityCache: vi.fn(() => ({})),
      getUsageCache: vi.fn(() => ({})),
      getEventsCache: vi.fn(() => ({})),
      on: vi.fn(),
      off: vi.fn(),
    },
    configManager: {
      getEffectiveConfig: vi.fn(() => ({ git: { defaultBaseBranch: 'main' } })),
    },
    boardConfigManager: {
      getDefaultBaseBranch: vi.fn(() => null),
    },
    terminalSubmitScheduler: {
      scheduleKeystrokes: vi.fn(),
      cancel: vi.fn(),
    },
    projectRepo: {
      getById: vi.fn(() => ({ default_agent: 'claude' })),
    },
  };
}

// ---------------------------------------------------------------------------
// Test suite: TASK_MOVE Phase 3 CAS
// ---------------------------------------------------------------------------

describe('TASK_MOVE split-lock CAS', () => {
  let context: ReturnType<typeof createMockContext>;
  let doingLane: MockSwimlane;
  let todoLane: MockSwimlane;
  let task: MockTask;
  let storedTask: MockTask;

  beforeEach(() => {
    vi.clearAllMocks();
    capturedHandlers.clear();

    doingLane = createMockSwimlane('lane-doing', { auto_spawn: true });
    todoLane = createMockSwimlane('lane-todo', { role: 'todo' });
    task = createMockTask('task-1', { swimlane_id: 'lane-todo' });
    storedTask = { ...task };

    const taskRepo = {
      getById: vi.fn(() => storedTask),
      move: vi.fn((input: { taskId: string; targetSwimlaneId: string; targetPosition: number }) => {
        storedTask = { ...storedTask, swimlane_id: input.targetSwimlaneId, position: input.targetPosition };
      }),
      update: vi.fn((patch: Partial<MockTask> & { id: string }) => {
        storedTask = { ...storedTask, ...patch };
      }),
      archive: vi.fn(),
    };
    const swimlaneRepo = {
      listAll: vi.fn(() => []),
      getById: vi.fn((id: string) => ({ 'lane-doing': doingLane, 'lane-todo': todoLane }[id] ?? null)),
    };
    const actionsRepo = { getTransitionsFor: vi.fn(() => []) };
    const attachmentRepo = { add: vi.fn(), deleteByTaskId: vi.fn(), listForTask: vi.fn(() => []) };

    mockGetProjectRepos.mockReturnValue({
      tasks: taskRepo,
      swimlanes: swimlaneRepo,
      actions: actionsRepo,
      attachments: attachmentRepo,
    });

    mockCreateTransitionEngine.mockReturnValue({
      executeTransition: vi.fn(async () => ({ outcomes: [], failures: [], startedAgent: false })),
      resumeSuspendedSession: vi.fn(async () => {}),
    });

    context = createMockContext();
    registerTaskMoveHandlers(context as never);
  });

  it('calls spawnAgent on a normal Priority 4 move (To Do → Doing)', async () => {
    await handleTaskMove(context as never, {
      taskId: 'task-1',
      targetSwimlaneId: 'lane-doing',
      targetPosition: 0,
    }, 'renderer');

    expect(mockEnsureTaskWorktree).toHaveBeenCalledTimes(1);
    expect(mockEnsureTaskBranchCheckout).toHaveBeenCalledTimes(1);
    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
  });

  /**
   * Arm `mockEnsureTaskWorktree` to block until the returned `release` callback
   * is called, and return a `phase2Entered` promise that resolves the moment
   * the handler enters Phase 2. Awaiting `phase2Entered` gives a deterministic
   * sync point instead of relying on microtask scheduling.
   */
  function armPhase2Hold(): { phase2Entered: Promise<void>; release: () => void } {
    let release!: () => void;
    let signalEntered!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const phase2Entered = new Promise<void>((resolve) => { signalEntered = resolve; });
    mockEnsureTaskWorktree.mockImplementation(async () => {
      signalEntered();
      await hold;
    });
    return { phase2Entered, release };
  }

  it('bails out of spawn when swimlane_id changes during Phase 2 (concurrent move wins)', async () => {
    const { phase2Entered, release } = armPhase2Hold();

    const movePromise = handleTaskMove(context as never, {
      taskId: 'task-1',
      targetSwimlaneId: 'lane-doing',
      targetPosition: 0,
    }, 'renderer');

    await phase2Entered;

    // Simulate a concurrent Priority 1 move that put the task back in To Do.
    // The CAS check in Phase 3 reads task.swimlane_id via getById.
    storedTask = { ...storedTask, swimlane_id: 'lane-todo' };

    release();
    await movePromise;

    // ensureTaskWorktree ran once (Phase 2). But the CAS check saw the mutated
    // swimlane_id and skipped the spawn.
    expect(mockEnsureTaskWorktree).toHaveBeenCalledTimes(1);
    expect(mockSpawnAgent).not.toHaveBeenCalled();
  });

  it('bails out of spawn when session_id is set during Phase 2 (another handler spawned)', async () => {
    const { phase2Entered, release } = armPhase2Hold();

    const movePromise = handleTaskMove(context as never, {
      taskId: 'task-1',
      targetSwimlaneId: 'lane-doing',
      targetPosition: 0,
    }, 'renderer');

    await phase2Entered;

    // Simulate another handler having spawned a session during our Phase 2 gap.
    storedTask = { ...storedTask, session_id: 'sess-other' };

    release();
    await movePromise;

    expect(mockSpawnAgent).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Test suite: Priority 3a agent handoff path
// ---------------------------------------------------------------------------

describe('TASK_MOVE Priority 3a - agent handoff', () => {
  let context: ReturnType<typeof createMockContext>;
  let doingLane: MockSwimlane;
  let reviewLane: MockSwimlane;
  let task: MockTask;
  let storedTask: MockTask;
  let resolveTargetAgentMock: MockInstance;

  beforeEach(() => {
    vi.clearAllMocks();
    capturedHandlers.clear();

    // resolveTargetAgent is vi.fn() - grab the mocked reference.
    resolveTargetAgentMock = vi.mocked(resolveTargetAgent);

    doingLane = createMockSwimlane('lane-doing', { auto_spawn: true });
    // Review lane uses a different agent - triggers 3a handoff.
    reviewLane = createMockSwimlane('lane-review', {
      auto_spawn: true,
      agent_override: 'codex',
    });
    // Task already has an active session (it's running in Doing).
    task = createMockTask('task-3a', {
      swimlane_id: 'lane-doing',
      session_id: 'sess-running',
      agent: 'claude',
    });
    storedTask = { ...task };

    const taskRepo = {
      getById: vi.fn(() => storedTask),
      move: vi.fn((input: { taskId: string; targetSwimlaneId: string; targetPosition: number }) => {
        storedTask = { ...storedTask, swimlane_id: input.targetSwimlaneId, position: input.targetPosition };
      }),
      update: vi.fn((patch: Partial<MockTask> & { id: string }) => {
        storedTask = { ...storedTask, ...patch };
      }),
      archive: vi.fn(),
    };
    const swimlaneRepo = {
      listAll: vi.fn(() => []),
      getById: vi.fn((id: string) => ({
        'lane-doing': doingLane,
        'lane-review': reviewLane,
      }[id] ?? null)),
    };
    const actionsRepo = { getTransitionsFor: vi.fn(() => []) };
    const attachmentRepo = { add: vi.fn(), deleteByTaskId: vi.fn(), listForTask: vi.fn(() => []) };

    mockGetProjectRepos.mockReturnValue({
      tasks: taskRepo,
      swimlanes: swimlaneRepo,
      actions: actionsRepo,
      attachments: attachmentRepo,
    });

    mockCreateTransitionEngine.mockReturnValue({
      executeTransition: vi.fn(async () => ({ outcomes: [], failures: [], startedAgent: false })),
      resumeSuspendedSession: vi.fn(async () => {}),
    });

    context = createMockContext();
    // Phase 1 now reconciles task.session_id against the registry before the
    // Priority ladder; the shared context's `getSession` answers null for
    // every id (the SESSION_RESUME scenarios above want a stale pointer), so
    // this session has to read as live for the handoff branch to see it.
    context.sessionManager.getSession.mockImplementation((id: string) => (
      id === 'sess-running' ? { id, taskId: 'task-3a', status: 'running' } : null
    ));
    registerTaskMoveHandlers(context as never);
  });

  it('suspends running session in Phase 1 then calls spawnAgent in Phase 3 (handoff)', async () => {
    // Simulate agent change: claude (running) -> codex (target lane)
    resolveTargetAgentMock.mockReturnValueOnce({ agent: 'codex', isHandoff: true });

    await handleTaskMove(context as never, {
      taskId: 'task-3a',
      targetSwimlaneId: 'lane-review',
      targetPosition: 0,
    }, 'renderer');

    // Phase 1 must have suspended the old session.
    expect(context.sessionManager.suspend).toHaveBeenCalledWith('sess-running');

    // Phase 2 must have run ensureTaskWorktree.
    expect(mockEnsureTaskWorktree).toHaveBeenCalledTimes(1);

    // Phase 3 must have spawned a new agent session.
    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);

    // Verify the spawned call targets the correct lane (lane-review).
    const spawnCall = mockSpawnAgent.mock.calls[0][0] as { toLane: MockSwimlane };
    expect(spawnCall.toLane).toMatchObject({ id: 'lane-review' });
  });

  it('skips spawn in Phase 3 when another handler sets session_id during Phase 2 (handoff CAS)', async () => {
    resolveTargetAgentMock.mockReturnValueOnce({ agent: 'codex', isHandoff: true });

    const { phase2Entered, release } = (() => {
      let releaseFn!: () => void;
      let signalFn!: () => void;
      const hold = new Promise<void>((resolve) => { releaseFn = resolve; });
      const entered = new Promise<void>((resolve) => { signalFn = resolve; });
      mockEnsureTaskWorktree.mockImplementation(async () => {
        signalFn();
        await hold;
      });
      return { phase2Entered: entered, release: releaseFn };
    })();

    const movePromise = handleTaskMove(context as never, {
      taskId: 'task-3a',
      targetSwimlaneId: 'lane-review',
      targetPosition: 0,
    }, 'renderer');

    await phase2Entered;

    // Simulate a concurrent spawn that already wrote session_id during our gap.
    storedTask = { ...storedTask, session_id: 'sess-concurrent' };

    release();
    await movePromise;

    // Phase 3 CAS check must bail: session_id already set -> no duplicate spawn.
    expect(mockSpawnAgent).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Test suite: TASK_MOVE AbortError cleanup
// ---------------------------------------------------------------------------

describe('TASK_MOVE AbortError cleanup', () => {
  let context: ReturnType<typeof createMockContext>;
  let doingLane: MockSwimlane;
  let task: MockTask;
  let storedTask: MockTask;

  beforeEach(() => {
    vi.clearAllMocks();
    capturedHandlers.clear();

    doingLane = createMockSwimlane('lane-doing', { auto_spawn: true });
    task = createMockTask('task-abort', { swimlane_id: 'lane-todo' });
    storedTask = { ...task };

    // First call (Phase 1): task has no active session, so Phase 1 returns a
    // plan that proceeds into Phase 2. Subsequent calls (the unified rollback's
    // getById in task-move.ts) see session_id set, simulating a partially
    // spawned PTY whose session_id was written onto the task row before
    // AbortError surfaced. This exercises the rollback's conditional update
    // branch (the realistic scenario the conditional exists to handle), matching
    // the canonical pattern in tests/unit/task-move-rollback.test.ts.
    const taskRepo = {
      getById: vi.fn()
        .mockImplementationOnce(() => storedTask)
        .mockImplementation(() => ({ ...storedTask, session_id: 'sess-partial' })),
      move: vi.fn((input: { taskId: string; targetSwimlaneId: string; targetPosition: number }) => {
        storedTask = { ...storedTask, swimlane_id: input.targetSwimlaneId, position: input.targetPosition };
      }),
      update: vi.fn((patch: Partial<MockTask> & { id: string }) => {
        storedTask = { ...storedTask, ...patch };
      }),
      archive: vi.fn(),
    };
    const swimlaneRepo = {
      listAll: vi.fn(() => []),
      getById: vi.fn((id: string) => ({ 'lane-doing': doingLane, 'lane-todo': createMockSwimlane('lane-todo', { role: 'todo' }) }[id] ?? null)),
    };
    const actionsRepo = { getTransitionsFor: vi.fn(() => []) };
    const attachmentRepo = { add: vi.fn(), deleteByTaskId: vi.fn(), listForTask: vi.fn(() => []) };

    mockGetProjectRepos.mockReturnValue({
      tasks: taskRepo,
      swimlanes: swimlaneRepo,
      actions: actionsRepo,
      attachments: attachmentRepo,
    });

    mockCreateTransitionEngine.mockReturnValue({
      executeTransition: vi.fn(async () => ({ outcomes: [], failures: [], startedAgent: false })),
      resumeSuspendedSession: vi.fn(async () => {}),
    });

    context = createMockContext();
    registerTaskMoveHandlers(context as never);
  });

  // Regression note: this test was added in commit 2173804 (perf(ipc): shrink
  // withTaskLock scope around slow git + PTY I/O) and silently regressed by
  // commit 796fdf2 (fix(task-move): revert task to source column when spawn
  // fails), which generalized the AbortError-only cleanup into a unified
  // rollback path and made tasks.update({ session_id: null }) conditional on
  // current.session_id being non-null. The optimization is correct (writing
  // null when already null is a no-op), but the test fixture needed updating
  // to drive getById toward the conditional branch its name advertises.
  it('fires clearSpawnProgress, removes session, nulls session_id, and returns (not throws) on AbortError mid-Phase-2', async () => {
    // Hold Phase 2 so we can inject an AbortError from inside ensureTaskWorktree.
    let triggerAbort!: () => void;
    let signalEntered!: () => void;
    const phase2Entered = new Promise<void>((resolve) => { signalEntered = resolve; });

    mockEnsureTaskWorktree.mockImplementation(async (_ctx: unknown, _task: unknown, _tasks: unknown, _path: unknown, _opts: unknown) => {
      signalEntered();
      // DOMException with name 'AbortError' is what isAbortError() checks for.
      throw new DOMException('The operation was aborted', 'AbortError');
    });

    // Launch a first move and wait for it to reach Phase 2.
    const firstMovePromise = handleTaskMove(context as never, {
      taskId: 'task-abort',
      targetSwimlaneId: 'lane-doing',
      targetPosition: 0,
    }, 'renderer');

    await phase2Entered;

    // A second move for the same task aborts the first's controller via the
    // abortInFlightMove(taskId) call at the top of handleTaskMove
    // (runs before any lock is acquired). The second move's own Phase 1 then
    // reads getById and sees session_id='sess-partial' (injected by the
    // sequenced mock above), routing it into Priority 3c (same agent, no
    // auto_command, keep session alive) which returns null without entering
    // Phase 2. We only care that the first move's cleanup ran correctly.
    const secondMovePromise = handleTaskMove(context as never, {
      taskId: 'task-abort',
      targetSwimlaneId: 'lane-doing',
      targetPosition: 1,
    }, 'renderer');

    // Neither move should throw - AbortError is caught and returns void.
    await expect(firstMovePromise).resolves.toBeUndefined();
    // Let the second move settle too.
    await secondMovePromise.catch(() => {});

    // clearSpawnProgress must have been called for the aborted move's task.
    const clearSpawnProgressMock = vi.mocked(clearSpawnProgress);
    expect(clearSpawnProgressMock).toHaveBeenCalled();
    const taskIdArg = clearSpawnProgressMock.mock.calls.find(
      (callArgs) => callArgs[1] === 'task-abort',
    );
    expect(taskIdArg).toBeDefined();

    // removeByTaskId must have been called inside the locked micro-step cleanup.
    expect(context.sessionManager.removeByTaskId).toHaveBeenCalledWith('task-abort', { keepShellPanes: true });

    // session_id must have been nulled in the locked micro-step. The rollback's
    // getById sees the partial session_id (sess-partial) injected by the
    // sequenced mock above, so the conditional update fires.
    const lastRepos = mockGetProjectRepos.mock.results.at(-1)?.value as { tasks: { update: MockInstance } };
    expect(lastRepos?.tasks.update).toHaveBeenCalledWith({ id: 'task-abort', session_id: null });
  });
});

// ---------------------------------------------------------------------------
// Test suite: SESSION_RESUME AbortError cleanup
// ---------------------------------------------------------------------------

describe('SESSION_RESUME AbortError cleanup', () => {
  let context: ReturnType<typeof createMockContext>;
  let doingLane: MockSwimlane;
  let task: MockTask;
  let storedTask: MockTask;

  beforeEach(() => {
    vi.clearAllMocks();
    capturedHandlers.clear();

    doingLane = createMockSwimlane('lane-doing', { auto_spawn: true });
    task = createMockTask('task-resume-abort', { swimlane_id: 'lane-doing', session_id: null });
    storedTask = { ...task };

    const taskRepo = {
      getById: vi.fn(() => storedTask),
      update: vi.fn((patch: Partial<MockTask> & { id: string }) => {
        storedTask = { ...storedTask, ...patch };
      }),
    };
    const swimlaneRepo = {
      listAll: vi.fn(() => []),
      getById: vi.fn((id: string) => ({ 'lane-doing': doingLane }[id] ?? null)),
    };

    mockGetProjectRepos.mockReturnValue({
      tasks: taskRepo,
      swimlanes: swimlaneRepo,
      actions: { getTransitionsFor: vi.fn(() => []) },
      attachments: { add: vi.fn(), listForTask: vi.fn(() => []) },
    });

    mockCreateTransitionEngine.mockReturnValue({
      resumeSuspendedSession: vi.fn(async () => {}),
    });

    context = createMockContext();
    context.sessionManager.getSession.mockImplementation((id: string) => ({ id, taskId: 'task-resume-abort' }));

    registerSessionHandlers(context as never);
  });

  it('returns null and leaves the task\'s rows and session_id alone on AbortError mid-Phase-2', async () => {
    const handler = capturedHandlers.get(IPC.SESSION_RESUME);
    if (!handler) throw new Error('SESSION_RESUME handler not registered');

    let signalEntered!: () => void;
    const phase2Entered = new Promise<void>((resolve) => { signalEntered = resolve; });

    mockEnsureTaskWorktree.mockImplementation(async (_context: unknown, _task: unknown, _tasks: unknown, _path: unknown, _options: unknown) => {
      signalEntered();
      // Whatever the task holds when the abort lands belongs to the path that
      // took it over: here, a session_id another spawn has written.
      storedTask = { ...storedTask, session_id: 'sess-newer' };
      // DOMException with name 'AbortError' is what isAbortError() checks for.
      throw new DOMException('The operation was aborted', 'AbortError');
    });

    const firstResumePromise = handler(null, 'task-resume-abort') as Promise<unknown>;

    await phase2Entered;

    // Result must be null - AbortError is swallowed and null returned.
    const result = await firstResumePromise;
    expect(result).toBeNull();

    // No cleanup: an abort lands before this resume registers a row or writes
    // session_id. A removeByTaskId here dropped the task's paused row, which a
    // newer resume and a paired phone's feed still read, and nulling
    // session_id would orphan the other path's session.
    expect(context.sessionManager.removeByTaskId).not.toHaveBeenCalled();
    expect(storedTask.session_id).toBe('sess-newer');

    // The aborted resume releases its own "Resuming session..." label, which
    // clears it only while no other spawn has labelled the task since.
    expect(claimSpawnProgress).toHaveBeenCalledWith(context.mainWindow, 'task-resume-abort');
    expect(resumeClaim()?.release).toHaveBeenCalledTimes(1);
  });

  it('drops a progress report the git phase makes after the abort, so it cannot take the label back', async () => {
    const handler = capturedHandlers.get(IPC.SESSION_RESUME);
    if (!handler) throw new Error('SESSION_RESUME handler not registered');

    mockEnsureTaskWorktree.mockImplementation(async (_context: unknown, _task: unknown, _tasks: unknown, _path: unknown, options: unknown) => {
      const { onProgress } = options as { onProgress: (phase: string) => void };
      onProgress('init-script');
      // A newer resume or a Pause cancels this one while the post-worktree
      // script runs, and the script's heartbeat ticks once more before the
      // git phase rejects.
      abortInFlightResume('task-resume-abort');
      onProgress('init-script');
      throw new DOMException('The operation was aborted', 'AbortError');
    });

    const result = await handler(null, 'task-resume-abort');
    expect(result).toBeNull();

    const claim = resumeClaim();
    expect(claim?.onProgress.mock.calls).toEqual([['resuming'], ['init-script']]);
    expect(claim?.release).toHaveBeenCalledTimes(1);
  });

  it('stops before accepting or labelling when the abort lands while it waits for the lock', async () => {
    const handler = capturedHandlers.get(IPC.SESSION_RESUME);
    if (!handler) throw new Error('SESSION_RESUME handler not registered');

    // Hold the task lock so the resume queues behind it, then cancel it there.
    let releaseLock!: () => void;
    const lockHeld = withTaskLock('task-resume-abort', () => new Promise<void>((resolve) => { releaseLock = resolve; }));
    const resumePromise = handler(null, 'task-resume-abort') as Promise<unknown>;
    abortInFlightResume('task-resume-abort');
    releaseLock();
    await lockHeld;

    expect(await resumePromise).toBeNull();
    expect(claimSpawnProgress).not.toHaveBeenCalled();
    expect(mockEnsureTaskWorktree).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// Test suite: TASK_MOVE Phase 2 error path revert
// ---------------------------------------------------------------------------

describe('TASK_MOVE Phase 2 worktree error - revert locked micro-step', () => {
  let context: ReturnType<typeof createMockContext>;
  let doingLane: MockSwimlane;
  let todoLane: MockSwimlane;
  let task: MockTask;
  let storedTask: MockTask;
  let taskRepoMock: { getById: MockInstance; move: MockInstance; update: MockInstance; archive: MockInstance };

  beforeEach(() => {
    vi.clearAllMocks();
    capturedHandlers.clear();

    doingLane = createMockSwimlane('lane-doing', { auto_spawn: true });
    todoLane = createMockSwimlane('lane-todo', { role: 'todo' });
    task = createMockTask('task-revert', { swimlane_id: 'lane-todo', position: 2 });
    storedTask = { ...task };

    taskRepoMock = {
      getById: vi.fn(() => storedTask),
      move: vi.fn((input: { taskId: string; targetSwimlaneId: string; targetPosition: number }) => {
        storedTask = { ...storedTask, swimlane_id: input.targetSwimlaneId, position: input.targetPosition };
      }),
      update: vi.fn((patch: Partial<MockTask> & { id: string }) => {
        storedTask = { ...storedTask, ...patch };
      }),
      archive: vi.fn(),
    };
    const swimlaneRepo = {
      listAll: vi.fn(() => []),
      getById: vi.fn((id: string) => ({ 'lane-doing': doingLane, 'lane-todo': todoLane }[id] ?? null)),
    };
    const actionsRepo = { getTransitionsFor: vi.fn(() => []) };
    const attachmentRepo = { add: vi.fn(), deleteByTaskId: vi.fn(), listForTask: vi.fn(() => []) };

    mockGetProjectRepos.mockReturnValue({
      tasks: taskRepoMock,
      swimlanes: swimlaneRepo,
      actions: actionsRepo,
      attachments: attachmentRepo,
    });

    mockCreateTransitionEngine.mockReturnValue({
      executeTransition: vi.fn(async () => ({ outcomes: [], failures: [], startedAgent: false })),
      resumeSuspendedSession: vi.fn(async () => {}),
    });

    context = createMockContext();
    registerTaskMoveHandlers(context as never);
  });

  it('reverts task to original column and re-throws wrapped error when ensureTaskWorktree fails', async () => {
    // Simulate a non-abort worktree failure (e.g. git branch already exists).
    mockEnsureTaskWorktree.mockRejectedValueOnce(new Error('branch already exists'));

    await expect(
      handleTaskMove(context as never, {
        taskId: 'task-revert',
        targetSwimlaneId: 'lane-doing',
        targetPosition: 0,
      }, 'renderer'),
    ).rejects.toThrow('Worktree setup failed: branch already exists');

    // Forward move ran: task went to lane-doing.
    // Revert move must have called tasks.move with original args.
    const moveCalls = taskRepoMock.move.mock.calls as Array<[{ taskId: string; targetSwimlaneId: string; targetPosition: number }]>;
    const revertCall = moveCalls.find(
      ([callArgs]) => callArgs.targetSwimlaneId === 'lane-todo' && callArgs.targetPosition === 2,
    );
    expect(revertCall).toBeDefined();

    // The revert must restore the task back to the original position in To Do.
    expect(revertCall?.[0]).toMatchObject({
      taskId: 'task-revert',
      targetSwimlaneId: 'lane-todo',
      targetPosition: 2,
    });
  });
});

// ---------------------------------------------------------------------------
// Test suite: SESSION_RESUME Phase 3 dedup
// ---------------------------------------------------------------------------

describe('SESSION_RESUME split-lock dedup', () => {
  let context: ReturnType<typeof createMockContext>;
  let doingLane: MockSwimlane;
  let task: MockTask;
  let storedTask: MockTask;

  beforeEach(() => {
    vi.clearAllMocks();
    capturedHandlers.clear();

    doingLane = createMockSwimlane('lane-doing', { auto_spawn: true });
    // Suspended task: has no session_id, is in a non-todo lane.
    task = createMockTask('task-2', { swimlane_id: 'lane-doing', session_id: null });
    storedTask = { ...task };

    const taskRepo = {
      getById: vi.fn(() => storedTask),
      update: vi.fn((patch: Partial<MockTask> & { id: string }) => {
        storedTask = { ...storedTask, ...patch };
      }),
    };
    const swimlaneRepo = {
      listAll: vi.fn(() => []),
      getById: vi.fn((id: string) => ({ 'lane-doing': doingLane }[id] ?? null)),
    };

    mockGetProjectRepos.mockReturnValue({
      tasks: taskRepo,
      swimlanes: swimlaneRepo,
      actions: { getTransitionsFor: vi.fn(() => []) },
      attachments: { add: vi.fn(), listForTask: vi.fn(() => []) },
    });

    mockCreateTransitionEngine.mockReturnValue({
      resumeSuspendedSession: vi.fn(async () => {
        // Simulate the engine setting session_id on the task
        storedTask = { ...storedTask, session_id: 'sess-fresh' };
      }),
    });

    context = createMockContext();
    // Real getSession returns a full Session DTO with status. Phase 3's
    // reconciler narrowed its dedup check to live (running/queued) sessions
    // so a stale suspended/exited reference falls through to fresh-spawn
    // instead of being returned as if it were the resumed session - the mock
    // has to mirror that contract. Type the return as Session so missing
    // fields surface at compile time if downstream code starts reading them.
    const mockSession = (id: string): Session => ({
      id,
      taskId: 'task-2',
      projectId: 'proj-1',
      pid: 12345,
      status: 'running',
      shell: '/bin/bash',
      cwd: '/mock/project',
      startedAt: new Date().toISOString(),
      exitCode: null,
      resuming: false,
    });
    context.sessionManager.getSession.mockImplementation(mockSession);

    registerSessionHandlers(context as never);
  });

  it('returns existing session (not a duplicate) when another handler wrote session_id during Phase 2', async () => {
    const handler = capturedHandlers.get(IPC.SESSION_RESUME);
    if (!handler) throw new Error('SESSION_RESUME handler not registered');

    // Hold Phase 2 until we simulate another handler's spawn completing. The
    // phase2Entered deferred gives a deterministic signal that we're inside
    // ensureTaskWorktree - no reliance on microtask scheduling.
    let release!: () => void;
    let signalEntered!: () => void;
    const hold = new Promise<void>((resolve) => { release = resolve; });
    const phase2Entered = new Promise<void>((resolve) => { signalEntered = resolve; });
    mockEnsureTaskWorktree.mockImplementation(async () => {
      signalEntered();
      await hold;
    });

    const resumePromise = handler(null, 'task-2');

    await phase2Entered;

    // Simulate a concurrent spawn (e.g. from TASK_MOVE handoff) that wrote
    // session_id during our Phase 2 gap.
    storedTask = { ...storedTask, session_id: 'sess-other' };

    release();
    const result = await resumePromise;

    // Phase 3 bails out BEFORE building the transition engine or calling
    // resumeSuspendedSession - returning the existing session instead of
    // spawning a duplicate.
    expect(mockCreateTransitionEngine).not.toHaveBeenCalled();
    expect(result).toMatchObject({ id: 'sess-other' });
  });

  it('labels the resume "resuming" before the git phase, hands the git phase a callback that reports through the claim, and releases it once the resume resolves', async () => {
    const handler = capturedHandlers.get(IPC.SESSION_RESUME);
    if (!handler) throw new Error('SESSION_RESUME handler not registered');

    let onProgressSeenByGitPhase: unknown;
    let releasedDuringGitPhase = true;
    mockEnsureTaskWorktree.mockImplementation(async (_context: unknown, _task: unknown, _tasks: unknown, _path: unknown, options: unknown) => {
      onProgressSeenByGitPhase = (options as { onProgress?: unknown }).onProgress;
      // The label is up, and not yet released, while the git phase runs.
      releasedDuringGitPhase = (resumeClaim()?.release.mock.calls.length ?? 0) > 0;
      // Phase 3 then resolves through its dedup return (this harness does not
      // drive a full engine spawn); the finally runs the same either way.
      storedTask = { ...storedTask, session_id: 'sess-other' };
    });

    await handler(null, 'task-2');

    expect(releasedDuringGitPhase).toBe(false);

    expect(claimSpawnProgress).toHaveBeenCalledWith(context.mainWindow, 'task-2');
    const claim = resumeClaim();
    expect(claim?.onProgress).toHaveBeenCalledWith('resuming');
    // A guard around the claim's callback (see the abort suite), which reports
    // through the claim while the resume is not aborted.
    expect(typeof onProgressSeenByGitPhase).toBe('function');
    (onProgressSeenByGitPhase as (phase: string) => void)('fetching');
    expect(claim?.onProgress).toHaveBeenCalledWith('fetching');
    expect(claim?.release).toHaveBeenCalledTimes(1);
    // Never the unconditional clear, which would wipe another spawn's label.
    expect(clearSpawnProgress).not.toHaveBeenCalled();
  });

  it('releases the label when the git phase fails', async () => {
    const handler = capturedHandlers.get(IPC.SESSION_RESUME);
    if (!handler) throw new Error('SESSION_RESUME handler not registered');
    mockEnsureTaskWorktree.mockImplementation(async () => {
      throw new Error('fetch failed');
    });

    await expect(handler(null, 'task-2')).rejects.toThrow(/Worktree setup failed/);
    expect(resumeClaim()?.release).toHaveBeenCalledTimes(1);
  });

  // The phone's start-session hands resumeTaskSession an onFailed hook that
  // sends the spawn-blocked notice, because the phone was answered before the
  // work ran and has no rejection to show. The desktop Resume passes none: its
  // invoke rejects and the renderer toasts that rejection, so a notice here
  // would be a second toast for the same failure.
  it.each([
    ['the git phase', 'Worktree setup failed: fetch failed', (): void => {
      mockEnsureTaskWorktree.mockImplementation(async () => {
        throw new Error('fetch failed');
      });
    }],
    ['the engine resume', 'spawn exploded', (): void => {
      // clearAllMocks keeps implementations, so an earlier test's throw or hold
      // would still be armed on the git phase.
      mockEnsureTaskWorktree.mockImplementation(async () => {});
      mockCreateTransitionEngine.mockReturnValue({
        resumeSuspendedSession: vi.fn(async () => {
          throw new Error('spawn exploded');
        }),
      });
    }],
  ])('rejects without sending a spawn-blocked notice when %s fails', async (_label, expectedMessage, armFailure) => {
    const handler = capturedHandlers.get(IPC.SESSION_RESUME);
    if (!handler) throw new Error('SESSION_RESUME handler not registered');
    armFailure();

    await expect(handler(null, 'task-2')).rejects.toThrow(expectedMessage);

    expect(mockNotifySpawnBlocked).not.toHaveBeenCalled();
    const blockedSends = context.mainWindow.webContents.send.mock.calls.filter(([channel]) => channel === IPC.TASK_SPAWN_BLOCKED);
    expect(blockedSends).toEqual([]);
  });

  // The IPC handler is a one-line delegation to resumeTaskSession. Every call
  // above passes only a task id, so dropping either trailing argument from that
  // delegation would leave them all green. This one drives a full resume.
  it('forwards the resume prompt and the explicit project id to the resume, not the ambient project', async () => {
    const handler = capturedHandlers.get(IPC.SESSION_RESUME);
    if (!handler) throw new Error('SESSION_RESUME handler not registered');

    // clearAllMocks keeps implementations, so an earlier test's hold or throw
    // would still be armed here.
    mockEnsureTaskWorktree.mockImplementation(async () => {});
    const resumeSuspendedSession = vi.fn(async (..._args: unknown[]) => {
      // The engine records the spawned session on the task, as the real one does.
      storedTask = { ...storedTask, session_id: 'sess-fresh' };
    });
    mockCreateTransitionEngine.mockReturnValue({ resumeSuspendedSession });
    // The ambient project is 'proj-1'. The explicit one resolves its path from
    // the project repo, as resolveProjectContext does for a non-current project.
    context.projectRepo.getById.mockImplementation(() => ({ default_agent: 'claude', path: '/mock/other-project' }));

    await handler(null, 'task-2', '/resume-prompt', 'proj-2');

    expect(resumeSuspendedSession).toHaveBeenCalledTimes(1);
    // Argument 4 of engine.resumeSuspendedSession is the resume prompt.
    const resumeArguments = resumeSuspendedSession.mock.calls[0] as unknown[];
    expect(resumeArguments[3]).toBe('/resume-prompt');

    // createTransitionEngine(context, automations, automationRuns, tasks,
    // sessionRepo, attachmentRepo, projectId, projectPath): the engine is built
    // for the explicit project and its path.
    const engineArguments = mockCreateTransitionEngine.mock.calls[0] as unknown[];
    expect(engineArguments[6]).toBe('proj-2');
    expect(engineArguments[7]).toBe('/mock/other-project');

    // Every repository read in the resume (Phase 1, the reconcile, Phase 3)
    // targets the explicit project, never the ambient 'proj-1'.
    expect(mockGetProjectRepos).toHaveBeenCalled();
    for (const [, projectIdArgument] of mockGetProjectRepos.mock.calls) {
      expect(projectIdArgument).toBe('proj-2');
    }
  });

  // An 'always_spawn_new' column forces a fresh conversation when a task ENTERS
  // it. A Resume is not an entry: it brings back the conversation that was
  // paused, so it must never forward the column's forceFresh. Forwarding it
  // retired the paused conversation and started a blank one.
  it('resumes the paused conversation in an always-spawn-new column instead of starting a fresh one', async () => {
    const handler = capturedHandlers.get(IPC.SESSION_RESUME);
    if (!handler) throw new Error('SESSION_RESUME handler not registered');

    mockEnsureTaskWorktree.mockImplementation(async () => {});
    // The agent rides along with the model it was resolved for (#821): the
    // Resume names no agent of its own, so dropping it here would launch the
    // project default with this column's model.
    mockResolveSpawnOverrides.mockReturnValueOnce({ agent: 'codex', isolatedSwimlaneId: 'lane-review', forceFresh: true });
    const resumeSuspendedSession = vi.fn(async (..._args: unknown[]) => {
      storedTask = { ...storedTask, session_id: 'sess-resumed' };
    });
    mockCreateTransitionEngine.mockReturnValue({ resumeSuspendedSession });

    await handler(null, 'task-2');

    expect(resumeSuspendedSession).toHaveBeenCalledTimes(1);
    // Argument 8 of engine.resumeSuspendedSession is the spawn overrides.
    const spawnOverrides = (resumeSuspendedSession.mock.calls[0] as unknown[])[7];
    // `owedPromptOpening` is the Resume button's alone: the engine asks it for
    // the opening when it proves the paused conversation never ran.
    expect(spawnOverrides).toEqual({
      agent: 'codex',
      isolatedSwimlaneId: 'lane-review',
      forceFresh: false,
      keepSessionMode: true,
      owedPromptOpening: expect.any(Function),
      // What a conversation that starts over opens on: the column's first message.
      firstMessage: '{{task_xml}}{{workflow_xml}}{{attachments}}',
    });
  });
});

// ---------------------------------------------------------------------------
// Test suite: SESSION_RESUME Phase 1 self-heal
//
// Pins the contract: when the renderer's view drifts (e.g. after rapid project
// switches show a stale "Resume session" button on a task whose PTY is
// actually running), clicking Resume must NOT throw "Task X already has an
// active session". Instead the handler returns the existing live Session so
// the renderer's resumeSession action evicts the stale entry and reattaches.
//
// Pre-fix behavior: Phase 1 threw on any liveSession - leaving the user
// stuck until app restart or destructive Reset Session.
// ---------------------------------------------------------------------------

describe('SESSION_RESUME Phase 1 self-heal (live session already exists)', () => {
  let context: ReturnType<typeof createMockContext>;
  let doingLane: MockSwimlane;
  let task: MockTask;
  let storedTask: MockTask;

  beforeEach(() => {
    vi.clearAllMocks();
    capturedHandlers.clear();

    doingLane = createMockSwimlane('lane-doing', { auto_spawn: true });
    // Task points at a session that the registry says is live (running). The
    // renderer's stale view believes the session is suspended; the user clicks
    // Resume.
    task = createMockTask('task-self-heal', {
      swimlane_id: 'lane-doing',
      session_id: 'sess-live',
    });
    storedTask = { ...task };

    const taskRepo = {
      getById: vi.fn(() => storedTask),
      update: vi.fn((patch: Partial<MockTask> & { id: string }) => {
        storedTask = { ...storedTask, ...patch };
      }),
    };
    const swimlaneRepo = {
      listAll: vi.fn(() => []),
      getById: vi.fn((id: string) => ({ 'lane-doing': doingLane }[id] ?? null)),
    };

    mockGetProjectRepos.mockReturnValue({
      tasks: taskRepo,
      swimlanes: swimlaneRepo,
      actions: { getTransitionsFor: vi.fn(() => []) },
      attachments: { add: vi.fn(), listForTask: vi.fn(() => []) },
    });

    mockCreateTransitionEngine.mockReturnValue({
      resumeSuspendedSession: vi.fn(async () => {}),
    });

    context = createMockContext();
    // Registry says the session is live (running) - this is the truth main
    // process sees, even though the renderer's sessions[] array still shows
    // status='suspended' from a stale state.
    const liveSession: Session = {
      id: 'sess-live',
      taskId: 'task-self-heal',
      projectId: 'proj-1',
      pid: 54321,
      status: 'running',
      shell: '/bin/bash',
      cwd: '/mock/project',
      startedAt: new Date().toISOString(),
      exitCode: null,
      resuming: false,
      agentSessionId: null,
    };
    context.sessionManager.getSession.mockImplementation(() => liveSession);

    registerSessionHandlers(context as never);
  });

  it('returns the live session without throwing or entering Phase 2', async () => {
    const handler = capturedHandlers.get(IPC.SESSION_RESUME);
    if (!handler) throw new Error('SESSION_RESUME handler not registered');

    const result = await handler(null, 'task-self-heal');

    // Self-heal: returns the live session so the renderer can reattach.
    expect(result).toMatchObject({
      id: 'sess-live',
      taskId: 'task-self-heal',
      status: 'running',
    });

    // Phase 2 (worktree I/O) and Phase 3 (transition engine) MUST NOT run -
    // there's nothing to spawn.
    expect(mockEnsureTaskWorktree).not.toHaveBeenCalled();
    expect(mockCreateTransitionEngine).not.toHaveBeenCalled();
    // Nothing spawns, so no "Resuming session..." label is put up over the
    // live session the card already shows.
    expect(claimSpawnProgress).not.toHaveBeenCalled();
  });

  it('does not clear task.session_id when returning the live session', async () => {
    const handler = capturedHandlers.get(IPC.SESSION_RESUME);
    if (!handler) throw new Error('SESSION_RESUME handler not registered');

    await handler(null, 'task-self-heal');

    // The reconciler only clears task.session_id when the registry reference
    // is stale. A live session must NOT trigger the clear - that would orphan
    // the running PTY from its task.
    const lastRepos = mockGetProjectRepos.mock.results.at(-1)?.value as { tasks: { update: MockInstance } };
    const updateCalls = (lastRepos?.tasks.update.mock.calls ?? []) as Array<[Partial<MockTask> & { id: string }]>;
    const sessionIdNullingCall = updateCalls.find(
      ([patch]) => patch.id === 'task-self-heal' && patch.session_id === null,
    );
    expect(sessionIdNullingCall).toBeUndefined();
  });
});

/**
 * SESSION_SUSPEND runs the same reconcile SESSION_RESUME does (#682
 * follow-up). On the raw pointer, a pause on a task whose CLI had ended by
 * itself marked its exited record `suspended` and suspended a registry row
 * that was not live.
 */
describe('SESSION_SUSPEND reconciles task.session_id before suspending', () => {
  let context: ReturnType<typeof createMockContext>;
  let storedTask: MockTask;

  function registryRow(status: 'running' | 'exited'): Session {
    return {
      id: 'sess-pointer',
      taskId: 'task-pause',
      projectId: 'proj-1',
      pid: 54321,
      status,
      shell: '/bin/bash',
      cwd: '/mock/project',
      startedAt: new Date().toISOString(),
      exitCode: status === 'exited' ? 0 : null,
      resuming: false,
      agentSessionId: null,
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    capturedHandlers.clear();

    const doingLane = createMockSwimlane('lane-doing', { auto_spawn: true });
    storedTask = createMockTask('task-pause', { swimlane_id: 'lane-doing', session_id: 'sess-pointer' });
    mockGetProjectRepos.mockReturnValue({
      tasks: {
        getById: vi.fn(() => storedTask),
        update: vi.fn((patch: Partial<MockTask> & { id: string }) => {
          storedTask = { ...storedTask, ...patch };
        }),
      },
      swimlanes: { listAll: vi.fn(() => []), getById: vi.fn((id: string) => ({ 'lane-doing': doingLane }[id] ?? null)) },
      actions: { getTransitionsFor: vi.fn(() => []) },
      attachments: { add: vi.fn(), listForTask: vi.fn(() => []) },
    });
    context = createMockContext();
    registerSessionHandlers(context as never);
  });

  it('does nothing for a pointer at an exited registry row, and clears the pointer', async () => {
    context.sessionManager.getSession.mockImplementation(() => registryRow('exited'));
    const handler = capturedHandlers.get(IPC.SESSION_SUSPEND);
    if (!handler) throw new Error('SESSION_SUSPEND handler not registered');

    await handler(null, 'task-pause');

    expect(context.sessionManager.suspend).not.toHaveBeenCalled();
    expect(storedTask.session_id).toBeNull();
  });

  it('suspends the live session the pointer names', async () => {
    context.sessionManager.getSession.mockImplementation(() => registryRow('running'));
    const handler = capturedHandlers.get(IPC.SESSION_SUSPEND);
    if (!handler) throw new Error('SESSION_SUSPEND handler not registered');

    await handler(null, 'task-pause');

    expect(context.sessionManager.suspend).toHaveBeenCalledWith('sess-pointer', { suspendedBy: 'user' });
  });

  it('resolves undefined for a task with no live session, without leaking the not-live outcome', async () => {
    context.sessionManager.getSession.mockImplementation(() => registryRow('exited'));
    const handler = capturedHandlers.get(IPC.SESSION_SUSPEND);
    if (!handler) throw new Error('SESSION_SUSPEND handler not registered');

    const result = await handler(null, 'task-pause');

    // The pause is a silent no-op for the desktop Pause button: the handler
    // returns Promise<void>, so pauseTaskSession's 'not-live' outcome must not
    // reach the renderer.
    expect(result).toBeUndefined();
  });

  it('routes the repository lookups to an explicit projectId, not the current project', async () => {
    context.sessionManager.getSession.mockImplementation(() => registryRow('running'));
    const handler = capturedHandlers.get(IPC.SESSION_SUSPEND);
    if (!handler) throw new Error('SESSION_SUSPEND handler not registered');
    // project-scoped-ipc.md: the renderer stamps the project at interaction
    // time, so it can differ from whatever project is current when the handler
    // finally runs.
    expect(context.currentProjectId).toBe('proj-1');

    await handler(null, 'task-pause', 'proj-explicit');

    // Both reconcileTaskSessionRef and applySuspendDbWrites look the repos up,
    // so every recorded lookup must carry the explicit id. The positive
    // assertions guard the negative one against passing vacuously.
    expect(mockGetProjectRepos).toHaveBeenCalledWith(context, 'proj-explicit');
    expect(mockGetProjectRepos).not.toHaveBeenCalledWith(context, 'proj-1');
    const lookedUpProjectIds = mockGetProjectRepos.mock.calls.map((callArguments: unknown[]) => callArguments[1]);
    expect(new Set(lookedUpProjectIds)).toEqual(new Set(['proj-explicit']));
    expect(context.sessionManager.suspend).toHaveBeenCalledWith('sess-pointer', { suspendedBy: 'user' });
  });

  it('rejects when no project is open and touches nothing', async () => {
    // A live row is armed on purpose: were the no-project guard missing, the
    // handler would reconcile it and suspend a real session.
    context.sessionManager.getSession.mockImplementation(() => registryRow('running'));
    (context as { currentProjectId: string | null }).currentProjectId = null;
    const handler = capturedHandlers.get(IPC.SESSION_SUSPEND);
    if (!handler) throw new Error('SESSION_SUSPEND handler not registered');
    // Registration may have looked repos up; only the handler's own calls count.
    mockGetProjectRepos.mockClear();

    await expect(handler(null, 'task-pause')).rejects.toThrow(/No project is currently open/);

    expect(context.sessionManager.suspend).not.toHaveBeenCalled();
    // No repository lookup means no tasks.update could have run either.
    expect(mockGetProjectRepos).not.toHaveBeenCalled();
    expect(storedTask.session_id).toBe('sess-pointer');

    // The throw happens inside withTaskLock; the lock must have been released
    // so the next operation on the same task is not wedged behind it.
    await expect(withTaskLock('task-pause', async () => 'ran')).resolves.toBe('ran');
  });
});
