/**
 * Unit tests for the `tasks.clearArchived(...)` branch in handleTaskMove
 * (src/main/ipc/handlers/task-move.ts), the inverse of the auto-archive-into-Done
 * bookkeeping.
 *
 * This file drives the REAL handler (mirrors task-move-complete-analytics.test.ts's
 * harness) with a mocked TaskRepository exposing `clearArchived: vi.fn()`, so it
 * observes what the handler actually DOES: the conditional reachable and
 * invoked, `toLane` resolved from the right swimlane, the condition not
 * inverted. The repository method itself runs against a real SQLite in
 * tests/unit/done-move-bookkeeping.test.ts.
 *
 * Every scenario targets a lane with `auto_spawn: false` (Priority 2.5 in
 * task-move.ts) or a same-lane reorder, both of which return early with no
 * worktree/spawnAgent work - the clearArchived branch runs unconditionally
 * before any of those branches, so this keeps the harness to the same minimal
 * mock surface task-move-complete-analytics.test.ts uses.
 *
 * Covers the four branches of `Boolean(task.archived_at) && toLane?.role !== 'done'`:
 *   1. archived task, Done -> non-Done lane: clearArchived called
 *   2. archived task, reorder WITHIN Done (toLane.role stays 'done'): not called
 *   3. non-archived task, Done -> non-Done lane: not called (nothing to clear)
 *   4. archived task OUTSIDE Done moved to another non-Done lane (legacy row):
 *      still called - keyed on the task's own flag, not the source lane
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Task, Swimlane } from '../../src/shared/types';

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));

vi.mock('../../src/main/git/git-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/git-client')>()),
  gitAt: vi.fn(() => ({
    diffSummary: vi.fn(async () => ({ insertions: 0, deletions: 0, changed: 0 })),
  })),
}));

vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({})) }));
vi.mock('../../src/main/db/repositories/task-repository', () => ({ TaskRepository: class {} }));
vi.mock('../../src/main/db/repositories/session-repository', () => ({
  SessionRepository: class {
    getLatestForTask = vi.fn(() => null);
    getSummaryForTask = vi.fn(() => null);
    updateGitStats = vi.fn();
    updateAppliedSettings = vi.fn();
  },
}));
vi.mock('../../src/main/db/repositories/swimlane-repository', () => ({ SwimlaneRepository: class {} }));
vi.mock('../../src/main/db/repositories/action-repository', () => ({ ActionRepository: class {} }));
vi.mock('../../src/main/db/repositories/attachment-repository', () => ({ AttachmentRepository: class {} }));

vi.mock('../../src/main/git/worktree-manager', () => ({
  WorktreeManager: class {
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

vi.mock('../../src/main/transition-engine/injection-plan', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/transition-engine/injection-plan')>()),
  prepareInjectionPlan: vi.fn(() => null),
}));

vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: { get: vi.fn(() => undefined) },
}));

vi.mock('../../src/main/ipc/handlers/backlog', () => ({ abortBacklogPromotion: vi.fn() }));
vi.mock('../../src/main/ipc/handlers/session-metrics', () => ({ captureSessionMetrics: vi.fn(), refineTranscriptTokens: vi.fn(), refineTranscriptToolCounts: vi.fn() }));

vi.mock('../../src/main/agent/shared', () => ({
  interpolateTemplate: vi.fn((template: string) => template),
  resolveBridgeScript: vi.fn(() => '/mock/bridge.js'),
  execVersion: vi.fn(async () => '1.0.0'),
}));

const mockGetProjectRepos = vi.fn();
const mockEnsureTaskWorktree = vi.fn(async () => null);
const mockEnsureTaskBranchCheckout = vi.fn(async () => {});
const mockSpawnAgent = vi.fn(async () => {});
// Phase 1 runs the source column's exit automations on every move. An empty
// summary keeps it quiet instead of logging a TypeError per test.
const mockCreateTransitionEngine = vi.fn(() => ({ executeTransition: vi.fn(async () => ({ failures: [] })) }));

vi.mock('../../src/main/ipc/helpers/index', () => ({
  getProjectRepos: (...args: unknown[]) => mockGetProjectRepos(...args),
  ensureTaskWorktree: (...args: unknown[]) => mockEnsureTaskWorktree(...args),
  ensureTaskBranchCheckout: (...args: unknown[]) => mockEnsureTaskBranchCheckout(...args),
  spawnAgent: (...args: unknown[]) => mockSpawnAgent(...args),
  createTransitionEngine: (...args: unknown[]) => mockCreateTransitionEngine(...args),
  cleanupTaskResources: vi.fn(async () => {}),
  deleteTaskWorktree: vi.fn(async () => true),
  reapTaskLeftovers: vi.fn(async () => ({ tasksLeftRunningInWorktree: new Set<string>() })),
  scheduleDoneWorktreeRemovalRetry: vi.fn(),
  reportAutomationFailures: vi.fn(),
  autoSpawnForTask: vi.fn(async () => {}),
}));
vi.mock('../../src/main/pr/pr-linking', () => ({
  autoLinkPRForTask: vi.fn(),
}));
const mockClearHeldMessages = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/held-messages/held-messages', () => ({
  clearHeldMessages: (...args: unknown[]) => mockClearHeldMessages(...args),
}));

const mockRefreshStoppedMark = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/automations/stopped-mark', () => ({
  refreshStoppedMark: (...args: unknown[]) => mockRefreshStoppedMark(...args),
}));

const mockStopDesignServe = vi.hoisted(() => vi.fn(async (_taskId: string, _swimlaneId: string): Promise<void> => {}));
const mockDesignServeReport = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/design-serve/design-serve', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/design-serve/design-serve')>()),
  stopDesignServeIfLeftColumn: (taskId: string, swimlaneId: string) => mockStopDesignServe(taskId, swimlaneId),
  designServeReporter: { report: (...args: unknown[]) => mockDesignServeReport(...args) },
}));

// The page's own life is in design-browser.test.ts; here only that a column change ends it.
const mockForgetDesignBrowser = vi.hoisted(() => vi.fn((_taskId: string): number => 0));
vi.mock('../../src/main/browser/design-browser', () => ({
  forgetDesignBrowser: (taskId: string) => mockForgetDesignBrowser(taskId),
  closeDesignBrowser: vi.fn(() => 0),
  rememberedDesignUrl: vi.fn(() => null),
}));

import { handleTaskMove } from '../../src/main/ipc/handlers/task-move';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-clear-archived-001',
    display_id: 1,
    title: 'My Task',
    description: '',
    swimlane_id: 'lane-done',
    position: 0,
    agent: 'claude',
    session_id: null,
    worktree_path: null,
    branch_name: 'my-task',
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
    session_target: 'main',
    session_spawn_strategy: 'create_or_resume',
    created_at: '2025-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function makeTaskRepo(task: Task) {
  return {
    getById: vi.fn(() => ({ ...task })),
    move: vi.fn(),
    update: vi.fn(),
    list: vi.fn(() => [{ ...task }]),
    archive: vi.fn(),
    clearArchived: vi.fn(),
    setWorktreeSkipReason: vi.fn(),
  };
}

function makeSwimlaneRepo(lanes: Swimlane[]) {
  const laneMap = new Map(lanes.map((lane) => [lane.id, lane]));
  return {
    getById: vi.fn((id: string) => laneMap.get(id) ?? null),
    listAll: vi.fn(() => Array.from(laneMap.values())),
  };
}

function makeContext(taskRepo: unknown, swimlaneRepo: unknown) {
  const sessionManager = {
    drainQueue: vi.fn(),
    columnBlocks: vi.fn(() => false),
    holdColumnSlot: vi.fn(() => () => undefined),
    removeByTaskId: vi.fn(),
    listShellPanesOfTask: vi.fn(() => []),
    killByTaskId: vi.fn(),
    listSessions: vi.fn(() => []),
    suspend: vi.fn(async () => {}),
    // Phase 1 reconciles task.session_id against the registry before the
    // Priority ladder; a live row for the pointed-at id keeps these fixtures
    // on the branches they exercise.
    getSession: vi.fn((id: string) => ({ id, status: 'running' })),
    findLiveSessionByTaskId: vi.fn(() => null),
  };
  const context = {
    currentProjectId: 'proj-test',
    currentProjectPath: '/mock/project',
    boardEvents: { emitBoardChanged: vi.fn() },
    mainWindow: { isDestroyed: vi.fn(() => false), webContents: { send: vi.fn() } },
    sessionManager,
    configManager: { getEffectiveConfig: vi.fn(() => ({ git: { defaultBaseBranch: 'main' } })) },
    boardConfigManager: { getDefaultBaseBranch: vi.fn(() => null) },
    terminalSubmitScheduler: { cancel: vi.fn(), scheduleKeystrokes: vi.fn() },
    projectRepo: { getById: vi.fn(() => ({ id: 'proj-test', default_agent: 'claude' })) },
  };
  mockGetProjectRepos.mockReturnValue({
    tasks: taskRepo,
    swimlanes: swimlaneRepo,
    actions: { getTransitionsFor: vi.fn(() => []) },
    attachments: { deleteByTaskId: vi.fn() },
  });
  return context;
}

const DONE_LANE_ID = 'lane-done';
const AUTO_SPAWN_OFF_LANE_ID = 'lane-no-spawn';
const CUSTOM_LANE_ID = 'lane-custom';

async function move(task: Task, targetSwimlaneId: string, lanes: Swimlane[]) {
  const swimlaneRepo = makeSwimlaneRepo(lanes);
  const taskRepo = makeTaskRepo(task);
  const context = makeContext(taskRepo, swimlaneRepo);

  await handleTaskMove(context as never, {
    taskId: task.id,
    targetSwimlaneId,
    targetPosition: 0,
  }, 'renderer');

  return { taskRepo };
}

describe('handleTaskMove clears archived_at on a move out of Done', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('clears archived_at when an archived task moves from Done to a non-Done lane', async () => {
    const doneLane = makeSwimlane(DONE_LANE_ID, { role: 'done' });
    const noSpawnLane = makeSwimlane(AUTO_SPAWN_OFF_LANE_ID, { role: null, auto_spawn: false });
    const task = makeTask({ swimlane_id: DONE_LANE_ID, archived_at: '2025-06-01T00:00:00.000Z' });

    const { taskRepo } = await move(task, AUTO_SPAWN_OFF_LANE_ID, [doneLane, noSpawnLane]);

    expect(taskRepo.clearArchived).toHaveBeenCalledTimes(1);
    expect(taskRepo.clearArchived).toHaveBeenCalledWith(task.id);
  });

  it('does NOT clear archived_at when the move is a reorder WITHIN Done', async () => {
    // Red: inverting the handler's `!== 'done'` to `=== 'done'` makes this
    // assertion fail (clearArchived would be called once).
    const doneLane = makeSwimlane(DONE_LANE_ID, { role: 'done' });
    const task = makeTask({ swimlane_id: DONE_LANE_ID, archived_at: '2025-06-01T00:00:00.000Z' });

    const { taskRepo } = await move(task, DONE_LANE_ID, [doneLane]);

    expect(taskRepo.clearArchived).not.toHaveBeenCalled();
  });

  it('does NOT clear anything for a non-archived task moving out of Done', async () => {
    const doneLane = makeSwimlane(DONE_LANE_ID, { role: 'done' });
    const noSpawnLane = makeSwimlane(AUTO_SPAWN_OFF_LANE_ID, { role: null, auto_spawn: false });
    const task = makeTask({ swimlane_id: DONE_LANE_ID, archived_at: null });

    const { taskRepo } = await move(task, AUTO_SPAWN_OFF_LANE_ID, [doneLane, noSpawnLane]);

    expect(taskRepo.clearArchived).not.toHaveBeenCalled();
  });

  it('does NOT clear anything for a task assembled without the archived_at column', async () => {
    // A Task built without the column carries `undefined`, which a `!== null`
    // test reads as archived. That slip made the handler try to unarchive on
    // ordinary moves and shipped as a unit-tier failure across split-lock-cas.
    const doneLane = makeSwimlane(DONE_LANE_ID, { role: 'done' });
    const noSpawnLane = makeSwimlane(AUTO_SPAWN_OFF_LANE_ID, { role: null, auto_spawn: false });
    const task = makeTask({ swimlane_id: DONE_LANE_ID, archived_at: undefined as unknown as null });

    const { taskRepo } = await move(task, AUTO_SPAWN_OFF_LANE_ID, [doneLane, noSpawnLane]);

    expect(taskRepo.clearArchived).not.toHaveBeenCalled();
  });

  it('still clears a legacy archived task parked OUTSIDE Done (keyed on the flag, not the source lane)', async () => {
    const customLane = makeSwimlane(CUSTOM_LANE_ID, { role: null, auto_spawn: false });
    const otherLane = makeSwimlane(AUTO_SPAWN_OFF_LANE_ID, { role: null, auto_spawn: false });
    // A legacy row: archived_at set but sitting in a non-Done lane (e.g. its
    // Done-role lane was deleted, or an older code path archived it there).
    const task = makeTask({ swimlane_id: CUSTOM_LANE_ID, archived_at: '2025-06-01T00:00:00.000Z' });

    const { taskRepo } = await move(task, AUTO_SPAWN_OFF_LANE_ID, [customLane, otherLane]);

    expect(taskRepo.clearArchived).toHaveBeenCalledTimes(1);
    expect(taskRepo.clearArchived).toHaveBeenCalledWith(task.id);
  });
});

// A stop belongs to the visit that just ended, and a session the move keeps gets
// no turn end to say so. Without the refresh a card moved on would keep wearing
// the agent-stopped mark in its new column.
describe('handleTaskMove refreshes the stopped mark when the task changes column', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('once on a move to another column', async () => {
    const fromLane = makeSwimlane(CUSTOM_LANE_ID, { role: null, auto_spawn: false });
    const toLane = makeSwimlane(AUTO_SPAWN_OFF_LANE_ID, { role: null, auto_spawn: false });
    const task = makeTask({ swimlane_id: CUSTOM_LANE_ID });

    await move(task, AUTO_SPAWN_OFF_LANE_ID, [fromLane, toLane]);

    expect(mockRefreshStoppedMark).toHaveBeenCalledTimes(1);
    expect(mockRefreshStoppedMark).toHaveBeenCalledWith(expect.anything(), 'proj-test', task.id);
  });

  it('not on a reorder within the same column', async () => {
    const lane = makeSwimlane(CUSTOM_LANE_ID, { role: null, auto_spawn: false });
    const task = makeTask({ swimlane_id: CUSTOM_LANE_ID });

    await move(task, CUSTOM_LANE_ID, [lane]);

    expect(mockRefreshStoppedMark).not.toHaveBeenCalled();
  });
});

// A served build serves the column it started in (#1495). What an owner loses if this goes: a dev
// server that keeps running under a task that moved on, or a card that cannot move because a shell
// would not stop.
describe('handleTaskMove ends a Design agent\'s served build on leaving its column', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStopDesignServe.mockImplementation(async () => {});
  });

  it('asks once, with the column the task moved to, on a move to another column', async () => {
    const fromLane = makeSwimlane(CUSTOM_LANE_ID, { role: null, auto_spawn: false });
    const toLane = makeSwimlane(AUTO_SPAWN_OFF_LANE_ID, { role: null, auto_spawn: false });
    const task = makeTask({ swimlane_id: CUSTOM_LANE_ID });

    await move(task, AUTO_SPAWN_OFF_LANE_ID, [fromLane, toLane]);

    expect(mockStopDesignServe).toHaveBeenCalledTimes(1);
    expect(mockStopDesignServe).toHaveBeenCalledWith(task.id, AUTO_SPAWN_OFF_LANE_ID);
  });

  it('never asks on a reorder within the same column', async () => {
    const lane = makeSwimlane(CUSTOM_LANE_ID, { role: null, auto_spawn: false });
    const task = makeTask({ swimlane_id: CUSTOM_LANE_ID });

    await move(task, CUSTOM_LANE_ID, [lane]);

    expect(mockStopDesignServe).not.toHaveBeenCalled();
  });

  it('reports a rejection and still completes the move', async () => {
    const failure = new Error('the shell would not end');
    mockStopDesignServe.mockRejectedValue(failure);
    const fromLane = makeSwimlane(CUSTOM_LANE_ID, { role: null, auto_spawn: false });
    const toLane = makeSwimlane(AUTO_SPAWN_OFF_LANE_ID, { role: null, auto_spawn: false });
    const task = makeTask({ swimlane_id: CUSTOM_LANE_ID });

    const { taskRepo } = await move(task, AUTO_SPAWN_OFF_LANE_ID, [fromLane, toLane]);

    expect(taskRepo.move).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(mockDesignServeReport).toHaveBeenCalledWith(failure, { tags: { stage: 'column_exit' } }));
  });
});

// The Design agent's hidden browser page belongs to the column visit it drew in (#1517). What an
// owner loses if this goes: a page nothing on screen shows or closes, kept open under a task that
// moved on, and a next Designer that reopens an address the new column's build no longer serves.
describe('handleTaskMove closes the Design agent\'s hidden page on leaving its column', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockStopDesignServe.mockImplementation(async () => {});
  });

  it('closes it and forgets its address on a move to another column, once the move is written', async () => {
    const fromLane = makeSwimlane(CUSTOM_LANE_ID, { role: null, auto_spawn: false });
    const toLane = makeSwimlane(AUTO_SPAWN_OFF_LANE_ID, { role: null, auto_spawn: false });
    const task = makeTask({ swimlane_id: CUSTOM_LANE_ID });

    const { taskRepo } = await move(task, AUTO_SPAWN_OFF_LANE_ID, [fromLane, toLane]);

    expect(mockForgetDesignBrowser.mock.calls).toEqual([[task.id]]);
    expect(taskRepo.move.mock.invocationCallOrder[0]).toBeLessThan(mockForgetDesignBrowser.mock.invocationCallOrder[0]);
  });

  it('keeps it on a reorder within the same column, where the Designer may be mid-turn', async () => {
    const lane = makeSwimlane(CUSTOM_LANE_ID, { role: null, auto_spawn: false });
    const task = makeTask({ swimlane_id: CUSTOM_LANE_ID });

    await move(task, CUSTOM_LANE_ID, [lane]);

    expect(mockForgetDesignBrowser).not.toHaveBeenCalled();
  });
});

describe('handleTaskMove clears the messages held for the task\'s next agent', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('on a move into Done, in the tick it archives the task', async () => {
    const workLane = makeSwimlane(CUSTOM_LANE_ID, { role: null, auto_spawn: false });
    const doneLane = makeSwimlane(DONE_LANE_ID, { role: 'done', auto_spawn: false });
    const task = makeTask({ swimlane_id: CUSTOM_LANE_ID });

    const { taskRepo } = await move(task, DONE_LANE_ID, [workLane, doneLane]);

    expect(taskRepo.archive).toHaveBeenCalledWith(task.id);
    expect(mockClearHeldMessages).toHaveBeenCalledWith('proj-test', task.id);
  });

  it('not on a move into a column that starts no agent, where they wait for the next start', async () => {
    const workLane = makeSwimlane(CUSTOM_LANE_ID, { role: null, auto_spawn: true });
    const noSpawnLane = makeSwimlane(AUTO_SPAWN_OFF_LANE_ID, { role: null, auto_spawn: false });
    const task = makeTask({ swimlane_id: CUSTOM_LANE_ID });

    await move(task, AUTO_SPAWN_OFF_LANE_ID, [workLane, noSpawnLane]);

    expect(mockClearHeldMessages).not.toHaveBeenCalled();
  });

  it('not on a reorder within Done', async () => {
    const doneLane = makeSwimlane(DONE_LANE_ID, { role: 'done' });
    const task = makeTask({ swimlane_id: DONE_LANE_ID, archived_at: '2025-06-01T00:00:00.000Z' });

    await move(task, DONE_LANE_ID, [doneLane]);

    expect(mockClearHeldMessages).not.toHaveBeenCalled();
  });
});
