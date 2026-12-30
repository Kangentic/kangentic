/**
 * Unit tests for shutdown-race protection in handleTaskMove and the
 * TASK_MOVE IPC handler registration (src/main/ipc/handlers/task-move.ts).
 *
 * The synchronous before-quit handler closes SQLite while async work in
 * Phase 2 / Phase 3 is in flight. Without these guards, the resumed
 * Phase 3 calls taskRepo.update -> better-sqlite3 throws "The database
 * connection is not open", and Electron's default ipcMain error reporter
 * logs a noisy stack trace.
 *
 * The fix has three parts (mirrored by these tests):
 *   1. Early-exit between Phase 1 and Phase 2 when isShuttingDown() is true.
 *   2. Early-exit at the top of the Phase 3 lock body.
 *   3. IPC-level try/catch that swallows errors when isShuttingDown() is true.
 *
 * Strategy: invoke handleTaskMove directly (named export). Phase 1 is driven
 * through its happy path so it returns a MoveSpawnPlan. The shutdown flag is
 * mocked via vi.mock('../../src/main/shutdown-state') so each test can set
 * its return value precisely. For Phase 3 entry coverage, the flag flips
 * inside ensureTaskWorktree's mock (a Phase 2 step), so by the time Phase 3
 * acquires the lock, the guard fires. The IPC test exercises the registered
 * handler via the mocked ipcMain.handle capture.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Task, Swimlane } from '../../src/shared/types';

// ---------------------------------------------------------------------------
// Hoisted mocks (must appear before any import of the module under test)
// ---------------------------------------------------------------------------

// Capture the registered IPC handler so we can invoke it in the IPC swallow test.
const ipcHandlers = new Map<string, (...args: unknown[]) => unknown>();

vi.mock('electron', () => ({
  ipcMain: {
    handle: vi.fn((channel: string, fn: (...args: unknown[]) => unknown) => {
      ipcHandlers.set(channel, fn);
    }),
  },
}));

vi.mock('../../src/main/git/git-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/git-client')>()),
  gitAt: vi.fn(() => ({
    diffSummary: vi.fn(async () => ({ insertions: 0, deletions: 0, changed: 0 })),
  })),
}));

vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({})) }));
vi.mock('../../src/main/db/repositories/task-repository', () => ({
  TaskRepository: class {},
}));
// The one session record the queued-settle tests seed. Null everywhere else, so
// the other tests keep "no own-record row".
const { queuedRecordState } = vi.hoisted(() => ({
  queuedRecordState: {
    record: null as null | {
      id: string;
      task_id: string;
      status: string;
      agent_session_id: string | null;
      /** Set at the insert of a queued launch that minted its id: what makes it a fresh start. */
      agent_never_ran_at: string | null;
      session_type: string;
      started_at: string;
      suspended_by: string | null;
      /** Set when a launch failed: such a row keeps its prompt wherever the task goes. */
      launch_failed_at?: string | null;
    },
    /** True when getLatestForTask should answer with `record` (a task with no live session). */
    latestIsRecord: false,
  },
}));
vi.mock('../../src/main/db/repositories/session-repository', () => ({
  SessionRepository: class {
    // No own-record row unless a test seeds one, so the capture sites fall
    // back to getLatestForTask.
    findByAnyId = vi.fn(() => queuedRecordState.record ?? undefined);
    getLatestForTask = vi.fn(() => (queuedRecordState.latestIsRecord ? queuedRecordState.record : null));
    getSummaryForTask = vi.fn(() => null);
    updateGitStats = vi.fn();
    // Mirrors the real compare-and-set: moves the seeded record only when its
    // current status is in the expected-from list, and nulls the agent session
    // id when asked to.
    compareAndUpdateStatus = vi.fn((
      recordId: string,
      expectedFrom: string | string[],
      to: string,
      extra?: { suspended_by?: string | null; agent_session_id?: null },
    ) => {
      const record = queuedRecordState.record;
      if (!record || record.id !== recordId) return false;
      const fromList = Array.isArray(expectedFrom) ? expectedFrom : [expectedFrom];
      if (!fromList.includes(record.status)) return false;
      record.status = to;
      if (extra?.agent_session_id === null) record.agent_session_id = null;
      if (extra?.suspended_by !== undefined) record.suspended_by = extra.suspended_by;
      return true;
    });
  },
}));
vi.mock('../../src/main/db/repositories/swimlane-repository', () => ({
  SwimlaneRepository: class {},
}));
vi.mock('../../src/main/db/repositories/action-repository', () => ({
  ActionRepository: class {},
}));
vi.mock('../../src/main/db/repositories/attachment-repository', () => ({
  AttachmentRepository: class {},
}));

vi.mock('../../src/main/git/worktree-manager', () => ({
  WorktreeManager: class {
    withLock = vi.fn(async (fn: () => Promise<unknown>) => fn());
    removeWorktree = vi.fn(async () => true);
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
const mockAutoLinkPRForTask = vi.fn();
vi.mock('../../src/main/pr/pr-linking', () => ({
  autoLinkPRForTask: (...args: unknown[]) => mockAutoLinkPRForTask(...args),
}));

// settleQueuedRecord stays REAL so the queued-settle tests observe the record's
// end state. It calls the module's own markRecordExited, which reaches the
// browser lane and viewport code, so those two are stubbed below.
vi.mock('../../src/main/transition-engine/session-lifecycle', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/transition-engine/session-lifecycle')>()),
  markRecordExited: vi.fn(),
  markRecordSuspended: vi.fn(),
}));
vi.mock('../../src/main/browser/browser-lane-manager', () => ({
  destroyLanesForSession: vi.fn(),
}));
vi.mock('../../src/main/browser/viewport-override', () => ({
  releaseViewportOverridesForSession: vi.fn(async () => {}),
}));

const mockClearSpawnProgress = vi.fn();
vi.mock('../../src/main/transition-engine/spawn-progress', () => ({
  emitSpawnProgress: vi.fn(),
  clearSpawnProgress: (...args: unknown[]) => mockClearSpawnProgress(...args),
  createProgressCallback: vi.fn(() => vi.fn()),
}));

vi.mock('../../src/main/transition-engine/agent-resolver', () => ({
  resolveTargetAgent: vi.fn(() => ({ agent: 'claude', isHandoff: false })),
}));

vi.mock('../../src/main/ipc/handlers/backlog', () => ({
  abortBacklogPromotion: vi.fn(),
}));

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

// Shutdown flag mock - controlled per test. vi.hoisted ensures the vi.fn is
// initialized before the vi.mock factory runs (vi.mock is hoisted to the top
// of the file by vitest's compiler).
const { mockIsShuttingDown } = vi.hoisted(() => ({
  mockIsShuttingDown: vi.fn(() => false),
}));
vi.mock('../../src/main/shutdown-state', () => ({
  isShuttingDown: mockIsShuttingDown,
  setShuttingDown: vi.fn(),
}));

// Helpers that drive Phase 2 / Phase 3 - configured per test
const mockGetProjectRepos = vi.fn();
const mockEnsureTaskWorktree = vi.fn(async () => null);
const mockEnsureTaskBranchCheckout = vi.fn(async () => {});
const mockSpawnAgent = vi.fn(async () => {});
// Phase 1 runs the source column's exit automations on every move. An empty
// summary keeps it quiet instead of logging a TypeError per test.
const mockCreateTransitionEngine = vi.fn(() => ({ executeTransition: vi.fn(async () => ({ failures: [] })) }));
const mockCleanupTaskResources = vi.fn(async () => {});
const mockDeleteTaskWorktree = vi.fn(async () => true);

vi.mock('../../src/main/ipc/helpers/index', () => ({
  getProjectRepos: (...args: unknown[]) => mockGetProjectRepos(...args),
  ensureTaskWorktree: (...args: unknown[]) => mockEnsureTaskWorktree(...args),
  ensureTaskBranchCheckout: (...args: unknown[]) => mockEnsureTaskBranchCheckout(...args),
  spawnAgent: (...args: unknown[]) => mockSpawnAgent(...args),
  createTransitionEngine: (...args: unknown[]) => mockCreateTransitionEngine(...args),
  cleanupTaskResources: (...args: unknown[]) => mockCleanupTaskResources(...args),
  deleteTaskWorktree: (...args: unknown[]) => mockDeleteTaskWorktree(...args),
  autoSpawnForTask: vi.fn(async () => {}),
  // The Done branch reaps what the task left running after its session exits
  // and before the worktree delete. Inert here; covered by
  // session-leftover-reap-wiring.test.ts and task-tagged-reap.test.ts.
  reapTaskLeftovers: vi.fn(async () => ({ tasksLeftRunningInWorktree: new Set<string>() })),
  // A move out of a column that is not To Do runs its exit automations and
  // reports their failures through this.
  reportAutomationFailures: vi.fn(),
}));

// ---------------------------------------------------------------------------
// Import under test (after all mocks)
// ---------------------------------------------------------------------------

import { handleTaskMove, registerTaskMoveHandlers } from '../../src/main/ipc/handlers/task-move';
import { markRecordSuspended } from '../../src/main/transition-engine/session-lifecycle';
import { IPC } from '../../src/shared/ipc-channels';

// ---------------------------------------------------------------------------
// Helper types and factory functions
// ---------------------------------------------------------------------------

interface MockTaskRepo {
  getById: ReturnType<typeof vi.fn>;
  move: ReturnType<typeof vi.fn>;
  update: ReturnType<typeof vi.fn>;
  list: ReturnType<typeof vi.fn>;
  archive: ReturnType<typeof vi.fn>;
}

interface MockSwimlaneRepo {
  getById: ReturnType<typeof vi.fn>;
  list: ReturnType<typeof vi.fn>;
}

interface MockSessionManager {
  removeByTaskId: ReturnType<typeof vi.fn>;
  listShellPanesOfTask: ReturnType<typeof vi.fn>;
  killByTaskId: ReturnType<typeof vi.fn>;
  listSessions: ReturnType<typeof vi.fn>;
  suspend: ReturnType<typeof vi.fn>;
  drainQueue: ReturnType<typeof vi.fn>;
  columnBlocks: ReturnType<typeof vi.fn>;
  getSession: ReturnType<typeof vi.fn>;
  findLiveSessionByTaskId: ReturnType<typeof vi.fn>;
}

interface MockContext {
  currentProjectId: string;
  currentProjectPath: string;
  boardEvents: { emitBoardChanged: ReturnType<typeof vi.fn> };
  mainWindow: {
    isDestroyed: ReturnType<typeof vi.fn>;
    webContents: { send: ReturnType<typeof vi.fn> };
  };
  sessionManager: MockSessionManager;
  configManager: { getEffectiveConfig: ReturnType<typeof vi.fn> };
  boardConfigManager: { getDefaultBaseBranch: ReturnType<typeof vi.fn> };
  terminalSubmitScheduler: {
    cancel: ReturnType<typeof vi.fn>;
    scheduleKeystrokes: ReturnType<typeof vi.fn>;
  };
  projectRepo: { getById: ReturnType<typeof vi.fn> };
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-aaa00001',
    display_id: 1,
    title: 'My Task',
    description: '',
    swimlane_id: 'lane-todo',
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
    ...overrides,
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

function makeSessionManager(): MockSessionManager {
  return {
    removeByTaskId: vi.fn(),
    listShellPanesOfTask: vi.fn(() => []),
    killByTaskId: vi.fn(),
    listSessions: vi.fn(() => []),
    suspend: vi.fn(async () => {}),
    drainQueue: vi.fn(),
    columnBlocks: vi.fn(() => false),
    // Phase 1 reconciles task.session_id against the registry before the
    // Priority ladder; a live row for the pointed-at id keeps these fixtures
    // on the branches they exercise.
    getSession: vi.fn((id: string) => ({ id, status: 'running' })),
    findLiveSessionByTaskId: vi.fn(() => null),
  };
}

function makeTaskRepo(task: Task): MockTaskRepo {
  return {
    getById: vi.fn(() => ({ ...task })),
    move: vi.fn(),
    update: vi.fn(),
    list: vi.fn(() => [{ ...task }]),
    archive: vi.fn(),
  };
}

function makeSwimlaneRepo(lanes: Swimlane[]): MockSwimlaneRepo {
  const laneMap = new Map(lanes.map((lane) => [lane.id, lane]));
  return {
    getById: vi.fn((id: string) => laneMap.get(id) ?? null),
    listAll: vi.fn(() => Array.from(laneMap.values())),
  };
}

function makeContext(
  taskRepo: MockTaskRepo,
  swimlaneRepo: MockSwimlaneRepo,
): MockContext {
  const sessionManager = makeSessionManager();
  const context: MockContext = {
    currentProjectId: 'proj-test',
    currentProjectPath: '/mock/project',
    boardEvents: { emitBoardChanged: vi.fn() },
    mainWindow: {
      isDestroyed: vi.fn(() => false),
      webContents: { send: vi.fn() },
    },
    sessionManager,
    configManager: {
      getEffectiveConfig: vi.fn(() => ({ git: { defaultBaseBranch: 'main' } })),
    },
    boardConfigManager: {
      getDefaultBaseBranch: vi.fn(() => null),
    },
    terminalSubmitScheduler: {
      cancel: vi.fn(),
      scheduleKeystrokes: vi.fn(),
    },
    projectRepo: {
      getById: vi.fn(() => ({ id: 'proj-test', default_agent: 'claude' })),
    },
  };

  mockGetProjectRepos.mockReturnValue({
    tasks: taskRepo,
    swimlanes: swimlaneRepo,
    actions: { getTransitionsFor: vi.fn(() => []) },
    attachments: { deleteByTaskId: vi.fn() },
  });

  return context;
}

// ---------------------------------------------------------------------------
// Shared constants
// ---------------------------------------------------------------------------

const SOURCE_LANE_ID = 'lane-todo';
const TARGET_LANE_ID = 'lane-doing';

const MOVE_INPUT = {
  taskId: 'task-aaa00001',
  targetSwimlaneId: TARGET_LANE_ID,
  targetPosition: 0,
};

// ---------------------------------------------------------------------------
// Suite
// ---------------------------------------------------------------------------

describe('handleTaskMove shutdown protection', () => {
  let sourceLane: Swimlane;
  let targetLane: Swimlane;
  let task: Task;
  let taskRepo: MockTaskRepo;
  let swimlaneRepo: MockSwimlaneRepo;

  beforeEach(() => {
    vi.clearAllMocks();
    mockClearSpawnProgress.mockClear();
    mockIsShuttingDown.mockReturnValue(false);
    ipcHandlers.clear();

    sourceLane = makeSwimlane(SOURCE_LANE_ID, { role: 'todo' });
    targetLane = makeSwimlane(TARGET_LANE_ID, { role: null, auto_spawn: true });

    task = makeTask({
      id: 'task-aaa00001',
      swimlane_id: SOURCE_LANE_ID,
      session_id: null,
    });

    taskRepo = makeTaskRepo(task);
    swimlaneRepo = makeSwimlaneRepo([sourceLane, targetLane]);

    // Default Phase 2 mocks resolve cleanly.
    mockEnsureTaskWorktree.mockReset();
    mockEnsureTaskWorktree.mockResolvedValue(null);
    mockEnsureTaskBranchCheckout.mockReset();
    mockEnsureTaskBranchCheckout.mockResolvedValue(undefined);
    mockSpawnAgent.mockReset();
    mockSpawnAgent.mockResolvedValue(undefined);
  });

  // =========================================================================
  // Test 1: Early-exit between Phase 1 and Phase 2 when shutdown is in progress
  //
  // If isShuttingDown() returns true after Phase 1 returns a plan, the handler
  // must skip Phase 2 git work and Phase 3 spawn. Phase 1's DB writes already
  // committed. autoSpawnTasks on next launch will spawn for the new column.
  // =========================================================================

  it('skips Phase 2 and Phase 3 when shutdown started before Phase 2', async () => {
    mockIsShuttingDown.mockImplementation(() => true);

    const context = makeContext(taskRepo, swimlaneRepo);

    await expect(
      handleTaskMove(context as never, MOVE_INPUT, 'renderer'),
    ).resolves.toBeUndefined();

    // Phase 1 forward move ran (DB write committed before shutdown checked).
    expect(taskRepo.move).toHaveBeenCalledTimes(1);
    // Phase 2 and Phase 3 helpers must NOT run.
    expect(mockEnsureTaskWorktree).not.toHaveBeenCalled();
    expect(mockEnsureTaskBranchCheckout).not.toHaveBeenCalled();
    expect(mockSpawnAgent).not.toHaveBeenCalled();

    // The announce block's own shutdown gate. This is the one case where the
    // move DID commit (taskRepo.move above) and yet must stay silent, so
    // `moveCommitted` alone would not have suppressed it: dropping
    // `!isShuttingDown()` from the guard makes every assertion below fail.
    // The DB is already closed and the window is going away, but sendToRenderer
    // would still record the push into the dev IPC log and the board-changed
    // bus would still wake a phone subscription mid-teardown.
    expect(context.boardEvents.emitBoardChanged).not.toHaveBeenCalled();
    expect(context.mainWindow.webContents.send).not.toHaveBeenCalled();
    expect(mockAutoLinkPRForTask).not.toHaveBeenCalled();
  });

  // =========================================================================
  // Test 2: Early-exit inside the Phase 3 lock body when shutdown started during Phase 2
  //
  // If isShuttingDown() flips to true during Phase 2 git work, Phase 3 must
  // bail before calling getProjectRepos / spawnAgent (which would access a
  // closed DB and produce the original "database connection is not open" log).
  // The try/finally must still call clearSpawnProgress to clean the UI.
  // =========================================================================

  it('bails inside Phase 3 lock when shutdown flips during Phase 2', async () => {
    // Flip the flag as a Phase 2 side effect: ensureTaskWorktree resolves
    // (no error) but isShuttingDown() returns true after.
    mockEnsureTaskWorktree.mockImplementation(async () => {
      mockIsShuttingDown.mockReturnValue(true);
      return null;
    });

    const context = makeContext(taskRepo, swimlaneRepo);

    await expect(
      handleTaskMove(context as never, MOVE_INPUT, 'renderer'),
    ).resolves.toBeUndefined();

    // Phase 2 ran (it's where the flag flipped).
    expect(mockEnsureTaskWorktree).toHaveBeenCalledTimes(1);
    expect(mockEnsureTaskBranchCheckout).toHaveBeenCalledTimes(1);
    // Phase 3 spawn must NOT run.
    expect(mockSpawnAgent).not.toHaveBeenCalled();

    // The two announce points straddle the flip: the commit-time bus emit
    // fired inside Phase 1, before ensureTaskWorktree flipped the flag, and
    // the settle-time emit plus the renderer push were then gated. Exactly one
    // emit pins that the shared closure re-reads isShuttingDown() on EVERY
    // call rather than capturing it once: a captured value would emit twice,
    // and dropping the commit-time emit would emit zero times.
    expect(context.boardEvents.emitBoardChanged).toHaveBeenCalledTimes(1);
    expect(context.mainWindow.webContents.send).not.toHaveBeenCalled();
    // The Phase 3 try/finally still clears spawn progress so the renderer UI
    // doesn't get stuck on "starting agent".
    expect(mockClearSpawnProgress).toHaveBeenCalledWith(
      context.mainWindow,
      task.id,
    );
  });

  // =========================================================================
  // Test 3: IPC handler swallows errors when isShuttingDown() is true
  //
  // Backstop for any future code path that slips a DB write past the early-exit
  // guards. The registered ipcMain.handle wrapper must catch and silently
  // return when isShuttingDown() is true, so Electron's default error reporter
  // doesn't log "Error occurred in handler for 'task:move': ..." on shutdown.
  // =========================================================================

  it('IPC handler swallows errors when shutdown is in progress', async () => {
    const context = makeContext(taskRepo, swimlaneRepo);

    // Force a Phase 2 throw that resembles the real shutdown error.
    mockEnsureTaskWorktree.mockImplementation(async () => {
      mockIsShuttingDown.mockReturnValue(true);
      throw new TypeError('The database connection is not open');
    });

    registerTaskMoveHandlers(context as never);

    const handler = ipcHandlers.get(IPC.TASK_MOVE);
    expect(handler).toBeDefined();

    // Should resolve, not throw - the wrapper catches because isShuttingDown().
    await expect(
      (handler as (...args: unknown[]) => Promise<unknown>)({}, MOVE_INPUT),
    ).resolves.toBeUndefined();
  });

  // =========================================================================
  // Test 4: Phase 1 inner-await race (the actual user-reported scenario)
  //
  // The user moved a task with an active session to Done and then closed the
  // app. Phase 1 (Priority 2, target=Done) hits:
  //   markRecordSuspended(...)              // sync OK
  //   await sessionManager.suspend(...)     // awaits while DB closes
  //   tasks.update({ session_id: null })    // throws against closed DB
  // The outer catch at task-move.ts:564 runs and would normally call rollback
  // (which itself touches the closed DB). The shutdown guard at the top of
  // that catch must bail silently so neither the original error nor the
  // rollback error escape.
  // =========================================================================

  it('silences the Phase 1 post-await DB write when shutdown closes the DB mid-suspend', async () => {
    // Task has an active session and target lane is Done.
    const doneLaneId = 'lane-done';
    const doneLane = makeSwimlane(doneLaneId, { role: 'done', auto_spawn: false });
    swimlaneRepo = makeSwimlaneRepo([sourceLane, doneLane]);

    task = makeTask({
      id: 'task-aaa00001',
      swimlane_id: SOURCE_LANE_ID,
      session_id: 'pty-session-active',
    });
    taskRepo = makeTaskRepo(task);

    const context = makeContext(taskRepo, swimlaneRepo);

    // Simulate shutdown firing during sessionManager.suspend(): the await
    // resolves cleanly, but the post-await tasks.update at line 226 hits a
    // closed DB and throws. Phase 1's outer try has only a finally (no
    // catch), so the throw propagates to the IPC wrapper - which is where
    // the swallow lives. We register the handler and invoke it directly to
    // exercise the real production path (handleTaskMove + IPC wrapper).
    context.sessionManager.suspend.mockImplementation(async () => {
      mockIsShuttingDown.mockReturnValue(true);
    });
    taskRepo.update.mockImplementation(() => {
      throw new TypeError('The database connection is not open');
    });

    registerTaskMoveHandlers(context as never);
    const handler = ipcHandlers.get(IPC.TASK_MOVE);
    expect(handler).toBeDefined();

    const moveToDoneInput = {
      taskId: 'task-aaa00001',
      targetSwimlaneId: doneLaneId,
      targetPosition: 0,
    };

    // The IPC wrapper's catch swallows the closed-DB error because
    // isShuttingDown() returns true at that point.
    await expect(
      (handler as (...args: unknown[]) => Promise<unknown>)({}, moveToDoneInput),
    ).resolves.toBeUndefined();

    // Phase 1's earlier sync writes ran successfully before the await.
    expect(taskRepo.move).toHaveBeenCalledTimes(1);
    expect(taskRepo.archive).toHaveBeenCalledWith('task-aaa00001');
    // sessionManager.suspend was awaited (the race window).
    expect(context.sessionManager.suspend).toHaveBeenCalledWith('pty-session-active');
    // The post-await tasks.update was attempted (and threw the simulated
    // closed-DB error).
    expect(taskRepo.update).toHaveBeenCalledWith({ id: 'task-aaa00001', session_id: null });
  });

  // =========================================================================
  // Test 5: IPC handler re-throws errors when NOT shutting down
  //
  // The shutdown swallow must not mask real errors during normal operation.
  // When isShuttingDown() is false, errors thrown by handleTaskMove must
  // propagate to Electron's IPC layer like before.
  // =========================================================================

  it('IPC handler re-throws errors when not shutting down', async () => {
    const context = makeContext(taskRepo, swimlaneRepo);

    // Phase 2 throws during normal operation (not shutdown).
    mockEnsureTaskWorktree.mockRejectedValue(new Error('git error: branch locked'));
    mockIsShuttingDown.mockReturnValue(false);

    registerTaskMoveHandlers(context as never);

    const handler = ipcHandlers.get(IPC.TASK_MOVE);
    expect(handler).toBeDefined();

    // Real errors must surface. The outer handler in handleTaskMove wraps
    // worktree errors as 'Worktree setup failed: ...'.
    await expect(
      (handler as (...args: unknown[]) => Promise<unknown>)({}, MOVE_INPUT),
    ).rejects.toThrow('Worktree setup failed');
  });

  // =========================================================================
  // Test 6: The commit-time renderer push honors the shutdown gate
  //
  // Every origin but the renderer's own sends a quiet board reload at the
  // commit point (MOVE_COMMIT_PUSH_BY_ORIGIN); for an agent move it is
  // TASK_SESSION_RESYNC. Once the quit has begun the window is going away and
  // sendToRenderer would still record the push, so the commit point is gated
  // the way the settle-time push is.
  // =========================================================================

  it('sends no commit-time renderer push for an agent move once shutdown has begun', async () => {
    mockIsShuttingDown.mockReturnValue(true);
    const context = makeContext(taskRepo, swimlaneRepo);

    await expect(
      handleTaskMove(context as never, MOVE_INPUT, 'agent', 'proj-test'),
    ).resolves.toBeUndefined();

    // The move reached its commit point, so a silent window is the gate's
    // doing and not an earlier bail.
    expect(taskRepo.move).toHaveBeenCalledTimes(1);
    const pushedChannels = context.mainWindow.webContents.send.mock.calls
      .map((call: unknown[]) => call[0]);
    expect(pushedChannels).not.toContain(IPC.TASK_SESSION_RESYNC);
    // The settle-time TASK_UPDATED_BY_AGENT is gated too: no push at all.
    expect(pushedChannels).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// A task queued for its column's slot has a session record in 'queued' that
// never ran. Moving it to a column that parks it (Done, or a column with
// auto_spawn off) settles that record through settleQueuedRecord, which reads
// what the record is off its row, never off the session:
//   - a queued RESUME keeps its conversation: the record ends 'suspended' with
//     agent_session_id intact, so the task comes back to the same conversation;
//   - a queued FRESH start never ran: a move ends its wait, so it ends 'exited'
//     and gives up the id minted for it, since no CLI wrote that conversation
//     and a later spawn would --resume into "No conversation found".
// Both records carry a non-null agent_session_id (a fresh start has a minted
// one), so the never-ran mark the insert put on the fresh start is the only
// thing separating the two outcomes. The resume-side assertions fail if the
// handler goes back to marking the record exited; the fresh-side ones fail if
// a move keeps a fresh start the way a quit does.
// task-move.ts also settles a queued record in suspendLiveSessionForRespawn
// (the settings/handoff respawn). That call is reachable only through
// task-move-settings-restart.test.ts's prepareInjectionPlan stub and is not
// covered here.
// ---------------------------------------------------------------------------

describe('handleTaskMove settles a queued session record when it parks the task', () => {
  const QUEUED_PTY_SESSION_ID = 'pty-session-queued';
  const QUEUED_RECORD_ID = 'record-queued-001';
  const MINTED_AGENT_SESSION_ID = 'agent-conversation-abc';

  function seedQueuedRecord(kind: 'resume' | 'fresh-start'): void {
    queuedRecordState.record = {
      id: QUEUED_RECORD_ID,
      task_id: 'task-aaa00001',
      status: 'queued',
      agent_session_id: MINTED_AGENT_SESSION_ID,
      agent_never_ran_at: kind === 'fresh-start' ? '2026-01-01T00:00:00.000Z' : null,
      session_type: 'claude_agent',
      started_at: '2026-01-01T00:00:00.000Z',
      suspended_by: null,
    };
  }

  /** Move the queued task into `targetLane` and return the context. */
  async function moveQueuedTask(targetLane: Swimlane, kind: 'resume' | 'fresh-start') {
    seedQueuedRecord(kind);
    const sourceLane = makeSwimlane(SOURCE_LANE_ID, { role: 'todo' });
    const swimlaneRepo = makeSwimlaneRepo([sourceLane, targetLane]);
    const task = makeTask({
      id: 'task-aaa00001',
      swimlane_id: SOURCE_LANE_ID,
      session_id: QUEUED_PTY_SESSION_ID,
    });
    const taskRepo = {
      ...makeTaskRepo(task),
      setWorktreeSkipReason: vi.fn(),
    };
    const context = makeContext(taskRepo, swimlaneRepo);
    // The session says the opposite of the row: a flag that drifted
    // must not reach the record.
    context.sessionManager.getSession.mockImplementation((id: string) => ({ id, status: 'queued', resuming: kind !== 'resume' }));

    await handleTaskMove(context as never, {
      taskId: task.id,
      targetSwimlaneId: targetLane.id,
      targetPosition: 0,
    }, 'renderer');

    return { context, taskRepo };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsShuttingDown.mockReturnValue(false);
    ipcHandlers.clear();
  });

  afterEach(() => {
    queuedRecordState.record = null;
    queuedRecordState.latestIsRecord = false;
  });

  describe('Done column', () => {
    const doneLane = () => makeSwimlane('lane-done', { role: 'done', auto_spawn: false });

    it('keeps the conversation of a queued resume: suspended, agent_session_id intact', async () => {
      const { context, taskRepo } = await moveQueuedTask(doneLane(), 'resume');

      expect(queuedRecordState.record?.status).toBe('suspended');
      expect(queuedRecordState.record?.agent_session_id).toBe(MINTED_AGENT_SESSION_ID);
      expect(queuedRecordState.record?.suspended_by).toBe('system');
      // The move itself still parked the session and cleared the pointer.
      expect(context.sessionManager.suspend).toHaveBeenCalledWith(QUEUED_PTY_SESSION_ID);
      expect(taskRepo.update).toHaveBeenCalledWith({ id: 'task-aaa00001', session_id: null });
    });

    it('exits a queued fresh start and gives up its minted agent_session_id', async () => {
      await moveQueuedTask(doneLane(), 'fresh-start');

      expect(queuedRecordState.record?.status).toBe('exited');
      expect(queuedRecordState.record?.agent_session_id).toBeNull();
    });
  });

  describe('column with auto_spawn off', () => {
    const parkingLane = () => makeSwimlane('lane-review', { role: null, auto_spawn: false });

    it('keeps the conversation of a queued resume: suspended, agent_session_id intact', async () => {
      const { context, taskRepo } = await moveQueuedTask(parkingLane(), 'resume');

      expect(queuedRecordState.record?.status).toBe('suspended');
      expect(queuedRecordState.record?.agent_session_id).toBe(MINTED_AGENT_SESSION_ID);
      expect(queuedRecordState.record?.suspended_by).toBe('system');
      expect(context.sessionManager.suspend).toHaveBeenCalledWith(QUEUED_PTY_SESSION_ID);
      expect(taskRepo.update).toHaveBeenCalledWith({ id: 'task-aaa00001', session_id: null });
    });

    it('exits a queued fresh start and gives up its minted agent_session_id', async () => {
      await moveQueuedTask(parkingLane(), 'fresh-start');

      expect(queuedRecordState.record?.status).toBe('exited');
      expect(queuedRecordState.record?.agent_session_id).toBeNull();
    });

    // A pause or a quit kept a queued fresh start as 'suspended' for Resume in
    // the column it queued in. The task has no live session now, so the move
    // finds the row through getLatestForTask. Its prompt was built for the old
    // column, so a Resume here must not open on it.
    describe('a task with no live session whose latest record was kept by a pause or a quit', () => {
      function seedKeptRecord(overrides: {
        agent_never_ran_at: string | null;
        launch_failed_at?: string | null;
      }): void {
        queuedRecordState.record = {
          id: QUEUED_RECORD_ID,
          task_id: 'task-aaa00001',
          status: 'suspended',
          agent_session_id: 'minted-id',
          agent_never_ran_at: overrides.agent_never_ran_at,
          launch_failed_at: overrides.launch_failed_at ?? null,
          session_type: 'claude_agent',
          started_at: '2026-01-01T00:00:00.000Z',
          suspended_by: 'user',
        };
        queuedRecordState.latestIsRecord = true;
      }

      async function moveSessionlessTaskIntoParkingLane(): Promise<void> {
        const parkingLane = makeSwimlane('lane-review', { role: null, auto_spawn: false });
        const sourceLane = makeSwimlane(SOURCE_LANE_ID, { role: 'todo' });
        const task = makeTask({ id: 'task-aaa00001', swimlane_id: SOURCE_LANE_ID, session_id: null });
        const taskRepo = {
          ...makeTaskRepo(task),
          setWorktreeSkipReason: vi.fn(),
        };
        const context = makeContext(taskRepo, makeSwimlaneRepo([sourceLane, parkingLane]));

        await handleTaskMove(context as never, {
          taskId: task.id,
          targetSwimlaneId: parkingLane.id,
          targetPosition: 0,
        }, 'renderer');
      }

      it('ends a kept fresh start and gives up its minted agent_session_id', async () => {
        seedKeptRecord({ agent_never_ran_at: '2026-01-01T00:00:00.000Z' });

        await moveSessionlessTaskIntoParkingLane();

        expect(queuedRecordState.record?.status).toBe('exited');
        expect(queuedRecordState.record?.agent_session_id).toBeNull();
      });

      // A workflow Resume brings an agent back in this column only when a pause stopped
      // it (#1345), so the move must not write 'system' over the pause.
      it('leaves a kept resume suspended by the pause, with its conversation id', async () => {
        seedKeptRecord({ agent_never_ran_at: null });

        await moveSessionlessTaskIntoParkingLane();

        expect(queuedRecordState.record?.status).toBe('suspended');
        expect(queuedRecordState.record?.suspended_by).toBe('user');
        expect(markRecordSuspended).not.toHaveBeenCalled();
        expect(queuedRecordState.record?.agent_session_id).toBe('minted-id');
      });

      it('leaves a failed launch alone, since it keeps its prompt wherever the task goes', async () => {
        seedKeptRecord({
          agent_never_ran_at: '2026-01-01T00:00:00.000Z',
          launch_failed_at: '2026-01-01T00:01:00.000Z',
        });

        await moveSessionlessTaskIntoParkingLane();

        expect(queuedRecordState.record?.status).toBe('suspended');
        expect(queuedRecordState.record?.agent_session_id).toBe('minted-id');
      });
    });
  });
});

// ---------------------------------------------------------------------------
// The same wrapper tells the main window about a move made from another window
// (the detached Agent Monitor), whose own stores the main window cannot see.
// It announces at the move's commit point (`onCommitted`), so the main board
// is current before a Done move's teardown, and again from a `finally`, so a
// move that committed and then failed is still announced; a throw in there
// would replace the move's own error, which is why the shutdown gate sits on it
// too. The helper's sender rules are pinned in task-write-announce.test.ts.
// ---------------------------------------------------------------------------

describe('TASK_MOVE wrapper announces a move from another window', () => {
  const MAIN_WINDOW_WEB_CONTENTS_ID = 1;
  const FROM_OTHER_WINDOW = { sender: { id: 2, isDestroyed: () => false } };
  const FROM_MAIN_WINDOW = { sender: { id: MAIN_WINDOW_WEB_CONTENTS_ID, isDestroyed: () => false } };
  let taskRepo: MockTaskRepo;
  let swimlaneRepo: MockSwimlaneRepo;

  beforeEach(() => {
    vi.clearAllMocks();
    mockIsShuttingDown.mockReturnValue(false);
    ipcHandlers.clear();
    taskRepo = makeTaskRepo(makeTask({ id: 'task-aaa00001', swimlane_id: SOURCE_LANE_ID }));
    swimlaneRepo = makeSwimlaneRepo([
      makeSwimlane(SOURCE_LANE_ID, { role: 'todo' }),
      makeSwimlane(TARGET_LANE_ID, { role: null, auto_spawn: true }),
    ]);
    mockEnsureTaskWorktree.mockReset();
    mockEnsureTaskWorktree.mockResolvedValue(null);
    mockEnsureTaskBranchCheckout.mockReset();
    mockEnsureTaskBranchCheckout.mockResolvedValue(undefined);
    mockSpawnAgent.mockReset();
    mockSpawnAgent.mockResolvedValue(undefined);
  });

  function registeredMoveHandler(context: MockContext): (...args: unknown[]) => Promise<unknown> {
    Object.assign(context.mainWindow.webContents, { id: MAIN_WINDOW_WEB_CONTENTS_ID });
    registerTaskMoveHandlers(context as never);
    const handler = ipcHandlers.get(IPC.TASK_MOVE);
    if (!handler) throw new Error('TASK_MOVE handler not registered');
    return handler as (...args: unknown[]) => Promise<unknown>;
  }

  function otherWindowPushes(context: MockContext): unknown[][] {
    return context.mainWindow.webContents.send.mock.calls
      .filter((call: unknown[]) => call[0] === IPC.TASK_CHANGED_IN_OTHER_WINDOW);
  }

  it('pushes the move\'s project to the main window at the commit and again at settle', async () => {
    const context = makeContext(taskRepo, swimlaneRepo);
    await registeredMoveHandler(context)(FROM_OTHER_WINDOW, MOVE_INPUT, 'proj-test');
    expect(otherWindowPushes(context)).toEqual([
      [IPC.TASK_CHANGED_IN_OTHER_WINDOW, 'proj-test'],
      [IPC.TASK_CHANGED_IN_OTHER_WINDOW, 'proj-test'],
    ]);
  });

  it('still pushes at settle when the move committed and then failed', async () => {
    mockEnsureTaskWorktree.mockRejectedValue(new Error('git error: branch locked'));
    const context = makeContext(taskRepo, swimlaneRepo);
    await expect(registeredMoveHandler(context)(FROM_OTHER_WINDOW, MOVE_INPUT, 'proj-test'))
      .rejects.toThrow('Worktree setup failed');
    // The forward move was written before Phase 2 failed, so the board changed.
    expect(taskRepo.move).toHaveBeenCalled();
    expect(otherWindowPushes(context)).toEqual([
      [IPC.TASK_CHANGED_IN_OTHER_WINDOW, 'proj-test'],
      [IPC.TASK_CHANGED_IN_OTHER_WINDOW, 'proj-test'],
    ]);
  });

  it('reaches the main window on a Done move while the worktree removal is still running', async () => {
    // The detached Agent Monitor moved a task to Done. The settle-time push
    // waits for the suspend, reap and worktree removal, so without the
    // commit-time one the main board kept the card in its old column, with a
    // paused session offering a Resume main refused.
    const doneLaneId = 'lane-done';
    const doneTaskRepo = {
      ...makeTaskRepo(makeTask({ id: 'task-aaa00001', swimlane_id: SOURCE_LANE_ID, worktree_path: '/mock/project/.kangentic/worktrees/1' })),
      setWorktreeSkipReason: vi.fn(),
    };
    const doneSwimlaneRepo = makeSwimlaneRepo([
      makeSwimlane(SOURCE_LANE_ID, { role: null }),
      makeSwimlane(doneLaneId, { role: 'done', auto_spawn: false }),
    ]);
    let releaseRemoval: (deleted: boolean) => void = () => {};
    mockDeleteTaskWorktree.mockImplementationOnce(
      () => new Promise<boolean>((resolve) => { releaseRemoval = resolve; }),
    );
    const context = makeContext(doneTaskRepo, doneSwimlaneRepo);

    const move = registeredMoveHandler(context)(FROM_OTHER_WINDOW, { ...MOVE_INPUT, targetSwimlaneId: doneLaneId }, 'proj-test');
    // Released in a `finally` so a failed assertion cannot leave the task's
    // lifecycle lock held for the cases after this one.
    try {
      for (let attempt = 0; attempt < 200 && mockDeleteTaskWorktree.mock.calls.length === 0; attempt++) {
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(mockDeleteTaskWorktree).toHaveBeenCalledTimes(1);
      expect(doneTaskRepo.archive).toHaveBeenCalledTimes(1);
      expect(otherWindowPushes(context)).toEqual([[IPC.TASK_CHANGED_IN_OTHER_WINDOW, 'proj-test']]);
    } finally {
      releaseRemoval(true);
    }
    await move;

    expect(otherWindowPushes(context)).toHaveLength(2);
  });

  it('sends nothing for the main window\'s own move', async () => {
    const context = makeContext(taskRepo, swimlaneRepo);
    await registeredMoveHandler(context)(FROM_MAIN_WINDOW, MOVE_INPUT, 'proj-test');
    expect(otherWindowPushes(context)).toEqual([]);
  });

  it.each([
    ['another window', FROM_OTHER_WINDOW],
    ['the main window itself', FROM_MAIN_WINDOW],
  ])('puts a move from %s on the bus exactly twice, because the wrapper adds no emit of its own', async (_label, event) => {
    // handleTaskMove announces at the commit point and again at settle, for every
    // caller. The wrapper hands announceTaskWrite a null board change; a wrapper
    // that named one would make a third event, and a phone would re-read the
    // board once more for every drag.
    const context = makeContext(taskRepo, swimlaneRepo);
    await registeredMoveHandler(context)(event, MOVE_INPUT, 'proj-test');

    const expectedEmit = { projectId: 'proj-test', change: 'task-updated', ids: [MOVE_INPUT.taskId] };
    expect(context.boardEvents.emitBoardChanged.mock.calls).toEqual([[expectedEmit], [expectedEmit]]);
  });

  it('sends nothing at settle once the app started shutting down after the commit', async () => {
    mockEnsureTaskWorktree.mockImplementation(async () => {
      mockIsShuttingDown.mockReturnValue(true);
      throw new TypeError('The database connection is not open');
    });
    const context = makeContext(taskRepo, swimlaneRepo);
    await expect(registeredMoveHandler(context)(FROM_OTHER_WINDOW, MOVE_INPUT, 'proj-test')).resolves.toBeUndefined();
    // Only the commit-time push, sent before the quit began.
    expect(otherWindowPushes(context)).toEqual([[IPC.TASK_CHANGED_IN_OTHER_WINDOW, 'proj-test']]);
  });

  it('sends nothing at all when the app is already shutting down at the commit', async () => {
    mockIsShuttingDown.mockReturnValue(true);
    const context = makeContext(taskRepo, swimlaneRepo);
    await registeredMoveHandler(context)(FROM_OTHER_WINDOW, MOVE_INPUT, 'proj-test');
    expect(otherWindowPushes(context)).toEqual([]);
  });
});
