/**
 * Unit tests for the model/effort-change restart and live-injection branches
 * in handleTaskMove (src/main/ipc/handlers/task-move.ts).
 *
 * These branches fire inside Priority 3 (task has a live session, same agent,
 * same track). The decision tree as of the current behavior:
 *
 *   1. MODEL or EFFORT change (`prepareInjectionPlan` returns a `restartReason`)
 *      -> suspend + respawn via Phase 3. The resumed spawn re-applies the new
 *      model + effort as launch flags and delivers the auto_command or plan-exit
 *      continuation as its prompt. Nothing is typed: a live `/model` left the
 *      agent paused after a Planning -> Executing handoff, and a mid-turn
 *      `/effort` writes nothing the verifier can confirm.
 *
 *   2. Column message only (a non-null plan with `restartReason: null`) -> live
 *      injection: `scheduleKeystrokes` fires and the session stays alive.
 *      Nothing is recorded as applied.
 *
 *   3. PERMISSION delta alone (or no delta at all) -> keep the live session alive.
 *      A permission change NEVER restarts: in the canonical Planning -> Executing
 *      flow the user already approved the plan in-session, so the spawn-time
 *      permission mode is a stale signal that must not churn the PTY.
 *
 * Which delta counts (applied vs live effort, pins, the project tier, a null
 * "Default" target) is decided inside prepareInjectionPlan and pinned in
 * injection-plan.test.ts; here the plan is stubbed and only the handler's
 * reaction to it is tested.
 *
 * Also covers continuationPrompt and suppressAutoCommand threading through to
 * spawnAgent, which is exercised on the restart path.
 *
 * Harness modeled on the former task-move-permission-respawn.test.ts; the
 * permission-mode columns (`permission_mode: 'plan'` / `'auto'`) remain in the
 * fixtures but are exercised only to confirm they do NOT restart anymore.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Task, Swimlane } from '../../src/shared/types';

const hoisted = vi.hoisted(() => ({
  activeRecord: null as Record<string, unknown> | null,
  updateAppliedSettings: vi.fn(),
}));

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
    getLatestForTask = vi.fn(() => hoisted.activeRecord);
    getLatestForTaskByTypeAndIsolation = vi.fn(() => hoisted.activeRecord);
    updateGitStats = vi.fn();
    updateAppliedSettings = hoisted.updateAppliedSettings;
    // Mirrors the real compare-and-set on the one seeded record: it moves only
    // when the record's status is in the expected-from list, and nulls the
    // agent session id when asked to.
    compareAndUpdateStatus = vi.fn((
      recordId: string,
      expectedFrom: string | string[],
      to: string,
      extra?: { suspended_by?: string | null; agent_session_id?: null },
    ) => {
      const record = hoisted.activeRecord;
      if (!record || record.id !== recordId) return false;
      const fromList = Array.isArray(expectedFrom) ? expectedFrom : [expectedFrom];
      if (!fromList.includes(record.status as string)) return false;
      record.status = to;
      if (extra?.agent_session_id === null) record.agent_session_id = null;
      if (extra?.suspended_by !== undefined) record.suspended_by = extra.suspended_by;
      return true;
    });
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

// settleQueuedRecord stays REAL so the queued-record cases below observe the
// record's end state. It calls the module's own markRecordExited, which reaches
// the browser lane and viewport code, so those two are stubbed.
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

// Only the plan builder is mocked. `resolveReportedEffort` stays real, so the
// live and first reported effort the handler hands the plan come from the
// session manager as in production.
vi.mock('../../src/main/transition-engine/injection-plan', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/transition-engine/injection-plan')>()),
  prepareInjectionPlan: vi.fn(() => null),
}));

vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: { get: vi.fn(() => undefined) },
}));

vi.mock('../../src/main/ipc/handlers/backlog', () => ({ abortBacklogPromotion: vi.fn() }));
vi.mock('../../src/main/ipc/handlers/session-metrics', () => ({ captureSessionMetrics: vi.fn(), refineTranscriptTokens: vi.fn(), refineTranscriptToolCounts: vi.fn() }));

// interpolateTaskTemplate/resolveTaskTemplateVars are the REAL implementations
// (dynamically imported below), not stubs: the live-inject branch in
// task-move.ts feeds toLane.auto_command through them, and a test that stubs
// them out would only prove wiring, never the {{baseBranch}} effective-default
// fix itself (see the "live-inject: {{baseBranch}}" describe block below).
// Both source modules are pure (no DB/electron deps), so importing them for
// real here is safe.
vi.mock('../../src/main/agent/shared', async () => {
  const { interpolateTaskTemplate } = await import('../../src/main/agent/shared/template-utils');
  const { resolveTaskTemplateVars } = await import('../../src/main/agent/shared/task-template-resolvers');
  return {
    interpolateTemplate: vi.fn((template: string) => template),
    resolveBridgeScript: vi.fn(() => '/mock/bridge.js'),
    execVersion: vi.fn(async () => '1.0.0'),
    interpolateTaskTemplate,
    resolveTaskTemplateVars,
  };
});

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
  autoSpawnForTask: vi.fn(async () => {}),
}));
vi.mock('../../src/main/pr/pr-linking', () => ({
  autoLinkPRForTask: vi.fn(),
}));

import { handleTaskMove } from '../../src/main/ipc/handlers/task-move';
import { markRecordSuspended } from '../../src/main/transition-engine/session-lifecycle';
import { prepareInjectionPlan } from '../../src/main/transition-engine/injection-plan';
import { emitSpawnProgress } from '../../src/main/transition-engine/spawn-progress';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: 'task-aaa00001',
    display_id: 1,
    title: 'My Task',
    description: '',
    swimlane_id: 'lane-planning',
    position: 0,
    agent: 'claude',
    session_id: 'active-session-1',
    worktree_path: '/mock/project/.kangentic/worktrees/my-task',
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

function makeContext(taskRepo: unknown, swimlaneRepo: unknown) {
  const sessionManager = {
    drainQueue: vi.fn(),
    columnBlocks: vi.fn(() => false),
    isResuming: vi.fn(() => false),
    holdColumnSlot: vi.fn(() => () => undefined),
    removeByTaskId: vi.fn(),
    killByTaskId: vi.fn(),
    listSessions: vi.fn(() => []),
    suspend: vi.fn(async () => {}),
    // Phase 1 reconciles task.session_id against the registry before the
    // Priority ladder; a live row for the pointed-at id keeps these fixtures
    // on the live-session branches they exercise.
    getSession: vi.fn((id: string) => ({ id, status: 'running' })),
    findLiveSessionByTaskId: vi.fn(() => null),
    // Read by resolveReportedEffort. Empty = the agent reports no effort, so
    // the effort delta sources from the session record, as these cases assume.
    getUsageCache: vi.fn((): Record<string, unknown> => ({})),
    getFirstReportedEffort: vi.fn((_sessionId: string): string | null => null),
    reportedPlanMode: vi.fn((): boolean | null => null),
  };
  const context = {
    currentProjectId: 'proj-test',
    currentProjectPath: '/mock/project',
    boardEvents: { emitBoardChanged: vi.fn() },
    mainWindow: { isDestroyed: vi.fn(() => false), webContents: { send: vi.fn() } },
    sessionManager,
    configManager: {
      getEffectiveConfig: vi.fn(() => ({
        git: { defaultBaseBranch: 'main' },
        agent: { permissionMode: 'acceptEdits' },
      })),
    },
    boardConfigManager: { getDefaultBaseBranch: vi.fn(() => null), getBoardProfiles: vi.fn(() => []) },
    terminalSubmitScheduler: { cancel: vi.fn(), scheduleKeystrokes: vi.fn() },
    projectRepo: { getById: vi.fn(() => ({ id: 'proj-test', default_agent: 'claude' })) },
  };
  mockGetProjectRepos.mockReturnValue({
    tasks: taskRepo,
    swimlanes: swimlaneRepo,
    actions: { getTransitionsFor: vi.fn(() => []) },
    // The column's message lives in its automations now, so the live-inject
    // branch reads them through `resolveColumnMessage`. An empty list is the
    // right default here: these cases drive model/effort deltas, not messages.
    automations: { listForColumn: vi.fn(() => []), getForTrigger: vi.fn(() => []) },
    automationRuns: { start: vi.fn(), finish: vi.fn(), recordSkipped: vi.fn() },
    // getPathsForTask is required by the live-inject branch (resolveTaskTemplateVars'
    // attachmentPaths); real code always has this from getProjectRepos.
    attachments: { deleteByTaskId: vi.fn(), getPathsForTask: vi.fn(() => []) },
  });
  return context;
}

const PLANNING_LANE_ID = 'lane-planning';
const EXECUTING_LANE_ID = 'lane-executing';
const DONE_LANE_ID = 'lane-done';

/**
 * The destination column's message to its agent.
 *
 * It lives in a `send_message` enter automation now rather than in
 * `swimlanes.auto_command`, and the live-injection path reads it through
 * `resolveColumnMessage`. The cases below are about INTERPOLATING that message,
 * so they seed the row the path actually reads.
 */
function messageAutomation(message: string) {
  return [{
    id: 'row-message',
    swimlane_id: EXECUTING_LANE_ID,
    name: 'Message',
    type: 'send_message',
    trigger: 'enter',
    position: 0,
    enabled: true,
    config: { message },
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
  }];
}

/** Re-point the repos mock with a seeded column message, keeping the rest. */
function seedColumnMessage(
  taskRepo: unknown,
  swimlaneRepo: unknown,
  message: string,
  getPathsForTask: () => string[] = () => [],
): void {
  mockGetProjectRepos.mockReturnValue({
    tasks: taskRepo,
    swimlanes: swimlaneRepo,
    actions: { getTransitionsFor: vi.fn(() => []) },
    automations: {
      listForColumn: vi.fn(() => messageAutomation(message)),
      // Empty: the ENTER GROUP runs separately from the message the injection
      // burst carries, and these cases are about the burst.
      getForTrigger: vi.fn(() => []),
    },
    automationRuns: { start: vi.fn(), finish: vi.fn(), recordSkipped: vi.fn() },
    attachments: { deleteByTaskId: vi.fn(), getPathsForTask },
  });
}

function makeLanes(executingOverrides: Partial<Swimlane> = {}) {
  const planningLane = makeSwimlane(PLANNING_LANE_ID, { permission_mode: 'plan' });
  const executingLane = makeSwimlane(EXECUTING_LANE_ID, {
    permission_mode: 'auto',
    ...executingOverrides,
  });
  const swimlaneRepo = {
    getById: vi.fn((id: string) =>
      id === PLANNING_LANE_ID ? planningLane
      : id === EXECUTING_LANE_ID ? executingLane
      : null,
    ),
    list: vi.fn(() => [planningLane, executingLane]),
  };
  return { planningLane, executingLane, swimlaneRepo };
}

/** Live main session record. Phase 1 reads it via getLatestForTask. */
function setActiveRecord(
  permissionMode: string | null,
  appliedModel: string | null = null,
  appliedEffort: string | null = null,
) {
  hoisted.activeRecord = {
    id: 'rec-main',
    task_id: 'task-aaa00001',
    isolated_swimlane_id: null,
    agent_session_id: 'agent-A',
    status: 'running',
    started_at: '2026-01-01T00:00:00Z',
    session_type: 'claude_agent',
    permission_mode: permissionMode,
    applied_model: appliedModel,
    applied_effort: appliedEffort,
  };
}

/** Phase 1 sees the task with a live session; Phase 3 re-reads it moved with no session. */
function makeTaskRepo() {
  return {
    getById: vi.fn()
      .mockReturnValueOnce(makeTask({ swimlane_id: PLANNING_LANE_ID, session_id: 'active-session-1' }))
      .mockReturnValue(makeTask({ swimlane_id: EXECUTING_LANE_ID, session_id: null })),
    move: vi.fn(),
    update: vi.fn(),
    list: vi.fn(() => [makeTask()]),
    archive: vi.fn(),
  };
}

/**
 * A non-archived task sitting in a Done-role lane (MCP move_task / legacy row)
 * dragged to an active lane. The Done move suspended the session, so Phase 1
 * sees session_id=null and the move reaches Priority 4 -> Phase 3 spawnAgent.
 * The target lane carries an auto_command to prove it is suppressed on the
 * recovery move.
 */
function makeDoneOutSetup() {
  const doneLane = makeSwimlane(DONE_LANE_ID, { role: 'done' });
  const executingLane = makeSwimlane(EXECUTING_LANE_ID, { auto_command: '/merge-back' });
  const swimlaneRepo = {
    getById: vi.fn((id: string) =>
      id === DONE_LANE_ID ? doneLane
      : id === EXECUTING_LANE_ID ? executingLane
      : null,
    ),
    list: vi.fn(() => [doneLane, executingLane]),
  };
  const taskRepo = {
    getById: vi.fn()
      .mockReturnValueOnce(makeTask({ swimlane_id: DONE_LANE_ID, session_id: null }))
      .mockReturnValue(makeTask({ swimlane_id: EXECUTING_LANE_ID, session_id: null })),
    move: vi.fn(),
    update: vi.fn(),
    list: vi.fn(() => [makeTask()]),
    archive: vi.fn(),
  };
  return { swimlaneRepo, taskRepo };
}

describe('handleTaskMove model/effort restart and live-injection', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.activeRecord = null;
    hoisted.updateAppliedSettings.mockReset();
    mockEnsureTaskWorktree.mockResolvedValue(null);
    mockEnsureTaskBranchCheckout.mockResolvedValue(undefined);
    mockSpawnAgent.mockResolvedValue(undefined);
    vi.mocked(prepareInjectionPlan).mockReturnValue(null);
  });

  // =========================================================================
  // Headline behavior change: permission-only delta no longer restarts
  // =========================================================================

  it('permission delta alone keeps the live session alive (no respawn)', async () => {
    // The canonical Planning (plan mode) -> Executing (auto mode) move must NOT
    // restart the session anymore. The user approved the plan in-session and Claude
    // already left plan mode, so the spawn-time permission_mode is a stale signal.
    const { swimlaneRepo } = makeLanes(); // planning=plan, executing=auto
    setActiveRecord('plan');
    const taskRepo = makeTaskRepo();
    const context = makeContext(taskRepo, swimlaneRepo);
    // prepareInjectionPlan returns null (no model/effort delta).
    vi.mocked(prepareInjectionPlan).mockReturnValue(null);

    await handleTaskMove(context as never, {
      taskId: 'task-aaa00001',
      targetSwimlaneId: EXECUTING_LANE_ID,
      targetPosition: 0,
    }, 'renderer');

    // Permission-only delta: keep alive.
    expect(markRecordSuspended).not.toHaveBeenCalled();
    expect(context.sessionManager.suspend).not.toHaveBeenCalled();
    expect(mockSpawnAgent).not.toHaveBeenCalled();
  });

  // =========================================================================
  // Model change -> suspend + respawn via Phase 3
  // =========================================================================

  it('model change suspends and respawns via Phase 3', async () => {
    const { swimlaneRepo } = makeLanes();
    setActiveRecord('plan');
    const taskRepo = makeTaskRepo();
    const context = makeContext(taskRepo, swimlaneRepo);
    // prepareInjectionPlan signals a model change via restartReason.
    vi.mocked(prepareInjectionPlan).mockReturnValue({
      sequence: [],
      verifier: null,
      restartReason: 'model',
    });

    await handleTaskMove(context as never, {
      taskId: 'task-aaa00001',
      targetSwimlaneId: EXECUTING_LANE_ID,
      targetPosition: 0,
    }, 'renderer');

    expect(markRecordSuspended).toHaveBeenCalledWith(expect.anything(), 'rec-main', 'system');
    expect(context.sessionManager.suspend).toHaveBeenCalledWith('active-session-1');
    expect(taskRepo.update).toHaveBeenCalledWith({ id: 'task-aaa00001', session_id: null });
    expect(emitSpawnProgress).toHaveBeenCalledWith(context.mainWindow, 'task-aaa00001', 'switching-model');
    // Phase 3 spawns into the executing lane.
    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    const spawnArg = mockSpawnAgent.mock.calls[0][0] as { toLane: Swimlane };
    expect(spawnArg.toLane.id).toBe(EXECUTING_LANE_ID);
    // Live slash injection must NOT fire alongside a restart.
    expect(context.terminalSubmitScheduler.scheduleKeystrokes).not.toHaveBeenCalled();
  });

  // =========================================================================
  // A running agent arriving in a column with no room
  // =========================================================================

  describe('arriving in a full column', () => {
    const moveIn = (context: ReturnType<typeof makeContext>) => handleTaskMove(context as never, {
      taskId: 'task-aaa00001',
      targetSwimlaneId: EXECUTING_LANE_ID,
      targetPosition: 0,
    }, 'renderer');

    it('pauses the running agent and resumes through Phase 3, which queues it', async () => {
      const { swimlaneRepo } = makeLanes();
      setActiveRecord('plan');
      const taskRepo = makeTaskRepo();
      const context = makeContext(taskRepo, swimlaneRepo);
      context.sessionManager.columnBlocks.mockReturnValue(true);

      await moveIn(context);

      expect(context.sessionManager.columnBlocks).toHaveBeenCalledWith({ taskId: 'task-aaa00001', projectId: expect.any(String) });
      // 'system', so nothing reads it as a hold a person put on the task.
      expect(markRecordSuspended).toHaveBeenCalledWith(expect.anything(), 'rec-main', 'system');
      expect(context.sessionManager.suspend).toHaveBeenCalledWith('active-session-1');
      expect(emitSpawnProgress).toHaveBeenCalledWith(context.mainWindow, 'task-aaa00001', 'queuing-for-column');
      expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
      expect(context.terminalSubmitScheduler.scheduleKeystrokes).not.toHaveBeenCalled();
    });

    it('keeps the agent running when the column has room', async () => {
      const { swimlaneRepo } = makeLanes();
      setActiveRecord('plan');
      const taskRepo = makeTaskRepo();
      const context = makeContext(taskRepo, swimlaneRepo);

      await moveIn(context);

      expect(context.sessionManager.suspend).not.toHaveBeenCalled();
      expect(mockSpawnAgent).not.toHaveBeenCalled();
    });

    it('leaves a queued session queued: it holds no slot, and its new column gates it', async () => {
      const { swimlaneRepo } = makeLanes();
      setActiveRecord('plan');
      const taskRepo = makeTaskRepo();
      const context = makeContext(taskRepo, swimlaneRepo);
      context.sessionManager.columnBlocks.mockReturnValue(true);
      context.sessionManager.getSession.mockReturnValue({ id: 'active-session-1', status: 'queued' });

      await moveIn(context);

      expect(context.sessionManager.suspend).not.toHaveBeenCalled();
    });

    it('re-checks the line after every move, since a task that kept its agent frees its old column', async () => {
      const { swimlaneRepo } = makeLanes();
      setActiveRecord('plan');
      const taskRepo = makeTaskRepo();
      const context = makeContext(taskRepo, swimlaneRepo);

      await moveIn(context);

      expect(context.sessionManager.suspend).not.toHaveBeenCalled();
      expect(context.sessionManager.drainQueue).toHaveBeenCalled();
    });
  });

  // =========================================================================
  // A queued session whose move needs a settings restart
  //
  // A task queued for its column's slot has a record in 'queued' that never ran.
  // The restart parks it through suspendLiveSessionForRespawn, which settles the
  // record by what the session was: a queued RESUME keeps its conversation
  // (suspended, agent_session_id intact); a queued FRESH start never ran, so it
  // exits and gives up the id minted for it. Both records carry a non-null
  // agent_session_id, so isResuming is the only thing separating the outcomes.
  // =========================================================================

  describe('restart of a queued session', () => {
    async function moveQueuedTaskWithRestart(resuming: boolean) {
      const { swimlaneRepo } = makeLanes();
      setActiveRecord('plan');
      hoisted.activeRecord = { ...hoisted.activeRecord, status: 'queued', suspended_by: null };
      const taskRepo = makeTaskRepo();
      const context = makeContext(taskRepo, swimlaneRepo);
      context.sessionManager.getSession.mockImplementation((id: string) => ({ id, status: 'queued' }));
      // Keyed on the PTY session id so a call with any other id reads as fresh.
      context.sessionManager.isResuming.mockImplementation(
        (id: string) => resuming && id === 'active-session-1',
      );
      vi.mocked(prepareInjectionPlan).mockReturnValue({
        sequence: [],
        verifier: null,
        restartReason: 'model',
      });

      await handleTaskMove(context as never, {
        taskId: 'task-aaa00001',
        targetSwimlaneId: EXECUTING_LANE_ID,
        targetPosition: 0,
      }, 'renderer');

      return context;
    }

    it('keeps the conversation of a queued resume: suspended, agent_session_id intact', async () => {
      const context = await moveQueuedTaskWithRestart(true);

      expect(context.sessionManager.isResuming).toHaveBeenCalledWith('active-session-1');
      expect(hoisted.activeRecord?.status).toBe('suspended');
      expect(hoisted.activeRecord?.agent_session_id).toBe('agent-A');
      expect(hoisted.activeRecord?.suspended_by).toBe('system');
      // The restart still parked the session and respawned through Phase 3.
      expect(context.sessionManager.suspend).toHaveBeenCalledWith('active-session-1');
      expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    });

    it('exits a queued fresh start and gives up its minted agent_session_id', async () => {
      const context = await moveQueuedTaskWithRestart(false);

      expect(context.sessionManager.isResuming).toHaveBeenCalledWith('active-session-1');
      expect(hoisted.activeRecord?.status).toBe('exited');
      expect(hoisted.activeRecord?.agent_session_id).toBeNull();
      expect(context.sessionManager.suspend).toHaveBeenCalledWith('active-session-1');
      expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    });
  });

  // =========================================================================
  // Effort-only change -> suspend + respawn, never a typed `/effort`
  // =========================================================================

  it('effort-only change suspends and respawns, types nothing, and records nothing', async () => {
    const { swimlaneRepo } = makeLanes({ permission_mode: null, effort_override: 'xhigh' });
    setActiveRecord('acceptEdits');
    const taskRepo = makeTaskRepo();
    const context = makeContext(taskRepo, swimlaneRepo);
    vi.mocked(prepareInjectionPlan).mockReturnValue({
      sequence: [],
      verifier: null,
      restartReason: 'effort',
    });

    await handleTaskMove(context as never, {
      taskId: 'task-aaa00001',
      targetSwimlaneId: EXECUTING_LANE_ID,
      targetPosition: 0,
    }, 'renderer');

    expect(context.sessionManager.suspend).toHaveBeenCalledWith('active-session-1');
    expect(markRecordSuspended).toHaveBeenCalledWith(expect.anything(), 'rec-main', 'system');
    // The effort label, not "Switching model...".
    expect(emitSpawnProgress).toHaveBeenCalledWith(context.mainWindow, 'task-aaa00001', 'applying-settings');
    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    expect(context.terminalSubmitScheduler.scheduleKeystrokes).not.toHaveBeenCalled();
    // The respawn records `applied_effort` from its own `--effort` flag.
    expect(hoisted.updateAppliedSettings).not.toHaveBeenCalled();
  });

  it('plan-exit with an effort-only change restarts with the continuation prompt and types nothing', async () => {
    // The case this restart exists for: Planning (xhigh) -> Executing (high) on
    // the same model, auto-moved when the user approves the plan. The agent is
    // mid-turn, so a typed `/effort high` could not be confirmed. The restart
    // carries the continuation as the resumed spawn's prompt instead.
    const { swimlaneRepo } = makeLanes({ effort_override: 'high' });
    setActiveRecord('plan', null, 'xhigh');
    const taskRepo = makeTaskRepo();
    const context = makeContext(taskRepo, swimlaneRepo);
    vi.mocked(prepareInjectionPlan).mockReturnValue({
      sequence: [],
      verifier: null,
      restartReason: 'effort',
    });

    const continuation = "The session restarted to apply the Executing column's settings. Proceed with implementing the approved plan.";
    await handleTaskMove(
      context as never,
      { taskId: 'task-aaa00001', targetSwimlaneId: EXECUTING_LANE_ID, targetPosition: 0 },
      'renderer',
      undefined,
      undefined,
      { continuationPrompt: continuation },
    );

    expect(context.sessionManager.suspend).toHaveBeenCalledWith('active-session-1');
    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    const spawnArg = mockSpawnAgent.mock.calls[0][0] as { continuationPrompt?: string; toLane: Swimlane };
    expect(spawnArg.continuationPrompt).toBe(continuation);
    expect(spawnArg.toLane.id).toBe(EXECUTING_LANE_ID);
    expect(context.terminalSubmitScheduler.scheduleKeystrokes).not.toHaveBeenCalled();
  });

  it('a restart plan that also carries the column message still restarts rather than typing it', async () => {
    // The respawn delivers the column message as its prompt; typing it into
    // the session being suspended would lose it.
    const { swimlaneRepo } = makeLanes({ permission_mode: null, effort_override: 'xhigh' });
    setActiveRecord('acceptEdits');
    const taskRepo = makeTaskRepo();
    const context = makeContext(taskRepo, swimlaneRepo);
    vi.mocked(prepareInjectionPlan).mockReturnValue({
      sequence: [{ text: 'implement the task', verify: 'submitted' }],
      verifier: null,
      restartReason: 'effort',
    });

    await handleTaskMove(context as never, {
      taskId: 'task-aaa00001',
      targetSwimlaneId: EXECUTING_LANE_ID,
      targetPosition: 0,
    }, 'renderer');

    expect(context.sessionManager.suspend).toHaveBeenCalledWith('active-session-1');
    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    expect(context.terminalSubmitScheduler.scheduleKeystrokes).not.toHaveBeenCalled();
  });

  // =========================================================================
  // settingsSourceLane threading (fromLane, not toLane, reaches spawnAgent)
  //
  // lockAdvancedOverridesOnFirstSpawn resolves still-inherited Advanced
  // fields against the lane the task left, never the destination the New
  // Task / Edit dialog never showed the user. task-move.ts must thread the
  // SOURCE lane (captured once at Phase 1 as `fromLane`) through every
  // MoveSpawnPlan return site to the eventual spawnAgent call as
  // `settingsSourceLane`. Red-green: reverting task-move.ts's
  // `settingsSourceLane: fromLane ?? null` to omit the field (or pass toLane)
  // makes this test fail; restoring it makes it pass.
  // =========================================================================

  it('threads the SOURCE lane (Planning), not the destination (Executing), to spawnAgent as settingsSourceLane', async () => {
    const { planningLane, swimlaneRepo } = makeLanes();
    setActiveRecord('plan');
    const taskRepo = makeTaskRepo();
    const context = makeContext(taskRepo, swimlaneRepo);
    vi.mocked(prepareInjectionPlan).mockReturnValue({
      sequence: [],
      verifier: null,
      restartReason: 'model',
    });

    await handleTaskMove(context as never, {
      taskId: 'task-aaa00001',
      targetSwimlaneId: EXECUTING_LANE_ID,
      targetPosition: 0,
    }, 'renderer');

    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    const spawnArg = mockSpawnAgent.mock.calls[0][0] as {
      settingsSourceLane?: Swimlane | null;
      toLane: Swimlane;
    };
    expect(spawnArg.settingsSourceLane?.id).toBe(PLANNING_LANE_ID);
    expect(spawnArg.settingsSourceLane?.id).toBe(planningLane.id);
    expect(spawnArg.settingsSourceLane?.id).not.toBe(spawnArg.toLane.id);
  });

  // =========================================================================
  // continuationPrompt threading (model-change restart path)
  // =========================================================================

  it('threads options.continuationPrompt through to spawnAgent on a model-change restart', async () => {
    const { swimlaneRepo } = makeLanes();
    setActiveRecord('plan');
    const taskRepo = makeTaskRepo();
    const context = makeContext(taskRepo, swimlaneRepo);
    vi.mocked(prepareInjectionPlan).mockReturnValue({
      sequence: [],
      verifier: null,
      restartReason: 'model',
    });

    const continuation = "The session restarted to apply the Executing column's settings. Proceed with implementing the approved plan.";
    await handleTaskMove(
      context as never,
      { taskId: 'task-aaa00001', targetSwimlaneId: EXECUTING_LANE_ID, targetPosition: 0 },
      'renderer',
      undefined,
      undefined,
      { continuationPrompt: continuation },
    );

    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    const spawnArg = mockSpawnAgent.mock.calls[0][0] as { continuationPrompt?: string };
    expect(spawnArg.continuationPrompt).toBe(continuation);
  });

  it('omits continuationPrompt when the caller passes no options (user drag)', async () => {
    const { swimlaneRepo } = makeLanes();
    setActiveRecord('plan');
    const taskRepo = makeTaskRepo();
    const context = makeContext(taskRepo, swimlaneRepo);
    vi.mocked(prepareInjectionPlan).mockReturnValue({
      sequence: [],
      verifier: null,
      restartReason: 'model',
    });

    await handleTaskMove(context as never, {
      taskId: 'task-aaa00001',
      targetSwimlaneId: EXECUTING_LANE_ID,
      targetPosition: 0,
    }, 'renderer');

    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    const spawnArg = mockSpawnAgent.mock.calls[0][0] as { continuationPrompt?: string };
    expect(spawnArg.continuationPrompt).toBeUndefined();
  });

  // =========================================================================
  // suppressAutoCommand threading
  // =========================================================================

  it('suppresses auto_command on the first move OUT of Done (recovery move)', async () => {
    const { swimlaneRepo, taskRepo } = makeDoneOutSetup();
    const context = makeContext(taskRepo, swimlaneRepo);

    await handleTaskMove(context as never, {
      taskId: 'task-aaa00001',
      targetSwimlaneId: EXECUTING_LANE_ID,
      targetPosition: 0,
    }, 'renderer');

    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    const spawnArg = mockSpawnAgent.mock.calls[0][0] as { suppressAutoCommand?: boolean };
    expect(spawnArg.suppressAutoCommand).toBe(true);
  });

  it('does NOT suppress auto_command on a normal move with a model-change restart', async () => {
    // A move from a normal active lane with a model change restarts via Phase 3;
    // suppression must be false so the destination column's auto_command injects.
    const { swimlaneRepo } = makeLanes();
    setActiveRecord('plan');
    const taskRepo = makeTaskRepo();
    const context = makeContext(taskRepo, swimlaneRepo);
    vi.mocked(prepareInjectionPlan).mockReturnValue({
      sequence: [],
      verifier: null,
      restartReason: 'model',
    });

    await handleTaskMove(context as never, {
      taskId: 'task-aaa00001',
      targetSwimlaneId: EXECUTING_LANE_ID,
      targetPosition: 0,
    }, 'renderer');

    expect(mockSpawnAgent).toHaveBeenCalledTimes(1);
    const spawnArg = mockSpawnAgent.mock.calls[0][0] as { suppressAutoCommand?: boolean };
    expect(spawnArg.suppressAutoCommand).toBe(false);
  });

  // =========================================================================
  // Column message only -> live injection, nothing recorded
  // =========================================================================

  it('a plan carrying only the column message injects it live and records nothing', async () => {
    // No settings delta (restartReason null), so the session stays alive and
    // the message is typed in. Nothing is recorded as applied: no model or
    // effort changed.
    const { swimlaneRepo } = makeLanes({ permission_mode: null });
    setActiveRecord('acceptEdits');
    const taskRepo = makeTaskRepo();
    const context = makeContext(taskRepo, swimlaneRepo);
    vi.mocked(prepareInjectionPlan).mockReturnValue({
      sequence: [{ text: 'implement the task', verify: 'submitted' }],
      verifier: null,
      restartReason: null,
    });

    await handleTaskMove(context as never, {
      taskId: 'task-aaa00001',
      targetSwimlaneId: EXECUTING_LANE_ID,
      targetPosition: 0,
    }, 'renderer');

    expect(context.terminalSubmitScheduler.scheduleKeystrokes).toHaveBeenCalledTimes(1);
    expect(hoisted.updateAppliedSettings).not.toHaveBeenCalled();
    expect(context.sessionManager.suspend).not.toHaveBeenCalled();
    expect(mockSpawnAgent).not.toHaveBeenCalled();
  });

  it('a null plan keeps the session alive with no fallback respawn of its own', async () => {
    // The handler used to run its own effort diff after a null plan and
    // respawn for adapters with no live `/effort`. That second source of truth
    // is gone: the plan decides every restart, so a null plan means "nothing
    // to do" even when the record and the column disagree on effort.
    const { swimlaneRepo } = makeLanes({ permission_mode: null, effort_override: 'xhigh' });
    setActiveRecord('acceptEdits', null, 'low');
    const taskRepo = makeTaskRepo();
    const context = makeContext(taskRepo, swimlaneRepo);
    vi.mocked(prepareInjectionPlan).mockReturnValue(null);

    await handleTaskMove(context as never, {
      taskId: 'task-aaa00001',
      targetSwimlaneId: EXECUTING_LANE_ID,
      targetPosition: 0,
    }, 'renderer');

    expect(context.sessionManager.suspend).not.toHaveBeenCalled();
    expect(markRecordSuspended).not.toHaveBeenCalled();
    expect(mockSpawnAgent).not.toHaveBeenCalled();
    expect(context.terminalSubmitScheduler.scheduleKeystrokes).not.toHaveBeenCalled();
  });

  it('passes the live and first reported effort on the prepareInjectionPlan input', async () => {
    // The plan is the only thing that decides an effort restart, and it needs
    // what the agent reports to catch an `/effort` the user typed by hand, and
    // its first report to read a silent downgrade as already applied.
    // Dropping either from that call site would pass every handler test that
    // stubs the plan's return value, but must fail here.
    const { swimlaneRepo } = makeLanes({ permission_mode: null, effort_override: 'xhigh' });
    setActiveRecord('acceptEdits', null, 'xhigh');
    const taskRepo = makeTaskRepo();
    const context = makeContext(taskRepo, swimlaneRepo);
    // A decoy entry under a different session id proves the lookup keys off
    // the task's OWN session_id ('active-session-1'), not just any populated entry.
    context.sessionManager.getUsageCache.mockReturnValue({
      'other-session': { model: { id: 'claude-sonnet-4-5', displayName: 'Sonnet 4.5', effort: 'low' } },
      'active-session-1': { model: { id: 'claude-opus-4-8', displayName: 'Opus 4.8', effort: 'medium' } },
    });
    context.sessionManager.getFirstReportedEffort.mockImplementation(
      (sessionId: string) => (sessionId === 'active-session-1' ? 'high' : 'low'),
    );
    vi.mocked(prepareInjectionPlan).mockReturnValue(null);

    await handleTaskMove(context as never, {
      taskId: 'task-aaa00001',
      targetSwimlaneId: EXECUTING_LANE_ID,
      targetPosition: 0,
    }, 'renderer');

    // Two calls: the session's fate, decided before the exit group and the one
    // that decides the restart (`readLiveSessionFate`), and the injection's own
    // plan for the message. Both read the reported effort.
    expect(vi.mocked(prepareInjectionPlan)).toHaveBeenCalledTimes(2);
    for (const [planArg] of vi.mocked(prepareInjectionPlan).mock.calls) {
      expect(planArg.liveEffort).toBe('medium');
      expect(planArg.firstReportedEffort).toBe('high');
    }
  });
});

// =============================================================================
// Coverage gap (task-template-vars-parity fix): the live-inject branch above
// (Priority 3c, "same agent, live session") builds `interpolatedAuto` by
// calling the REAL resolveTaskTemplateVars/interpolateTaskTemplate against
// toLane.auto_command - but every test above uses makeLanes(), whose
// executingLane defaults `auto_command: null`, so `toLane?.auto_command?.trim()`
// is always falsy there and this call is never reached. Two things were
// therefore unverified: (1) the barrel mock upstream never even provided these
// two functions (so a real call would throw "not a function"), and (2) nothing
// pinned that {{baseBranch}} resolves to the effective project default (not
// empty) on THIS call site, mirroring the fix already pinned for spawnAgent
// (spawn-agent-isolated-auto-command.test.ts) and send_command
// (transition-engine.test.ts).
// =============================================================================
describe('handleTaskMove live-inject: template variable resolution ({{baseBranch}}, {{attachments}}, {{projectPath}}; task-template-vars-parity fix)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.activeRecord = null;
    hoisted.updateAppliedSettings.mockReset();
    mockEnsureTaskWorktree.mockResolvedValue(null);
    mockEnsureTaskBranchCheckout.mockResolvedValue(undefined);
    mockSpawnAgent.mockResolvedValue(undefined);
    vi.mocked(prepareInjectionPlan).mockReturnValue(null);
  });

  it('interpolates the destination auto_command with the effective default base branch, not empty', async () => {
    // task.base_branch is null (see makeTask defaults), so the pre-fix
    // buildAutoCommandVars/interpolateTemplate path resolved {{baseBranch}} to
    // '' (task.base_branch || ''), leaving the literal placeholder text
    // replaced by an empty string: '/merge-back '. The fix resolves it to the
    // effective project default ('main', from configManager.getEffectiveConfig
    // in makeContext) via the real interpolateTaskTemplate drop-and-collapse
    // semantics: '/merge-back main'.
    const { swimlaneRepo } = makeLanes({ permission_mode: null });
    setActiveRecord('acceptEdits');
    const taskRepo = makeTaskRepo();
    const context = makeContext(taskRepo, swimlaneRepo);
    seedColumnMessage(taskRepo, swimlaneRepo, '/merge-back {{baseBranch}}');

    await handleTaskMove(context as never, {
      taskId: 'task-aaa00001',
      targetSwimlaneId: EXECUTING_LANE_ID,
      targetPosition: 0,
    }, 'renderer');

    // The fate asks first with no message; the injection plan is the last call.
    expect(vi.mocked(prepareInjectionPlan)).toHaveBeenCalledTimes(2);
    const planArg = vi.mocked(prepareInjectionPlan).mock.calls.at(-1)?.[0] as { autoCommand?: string };
    // Red: reverting to the old buildAutoCommandVars/interpolateTemplate shape
    // makes this '/merge-back ' (trailing space, no branch name), never
    // '/merge-back main'.
    expect(planArg.autoCommand).toBe('/merge-back main');
  });

  it('threads the task attachments repo into {{attachments}} resolution via getPathsForTask', async () => {
    const { swimlaneRepo } = makeLanes({ permission_mode: null });
    setActiveRecord('acceptEdits');
    const taskRepo = makeTaskRepo();
    const context = makeContext(taskRepo, swimlaneRepo);
    const getPathsForTask = vi.fn(() => ['/mock/project/screenshot.png']);
    seedColumnMessage(taskRepo, swimlaneRepo, '/code-review {{attachments}}', getPathsForTask);

    await handleTaskMove(context as never, {
      taskId: 'task-aaa00001',
      targetSwimlaneId: EXECUTING_LANE_ID,
      targetPosition: 0,
    }, 'renderer');

    // Wiring: the destructured `attachments` repo (added by this diff to
    // handleTaskMove's getProjectRepos call) reaches resolveTaskTemplateVars
    // via getPathsForTask, not a stub. The exact collapse/whitespace shape of
    // {{attachments}} interpolation is pinned separately in
    // task-template-vars-parity.test.ts; this only proves the real path
    // resolved (rather than an empty array from a caller that forgot to pass
    // `attachments` through).
    expect(getPathsForTask).toHaveBeenCalledWith('task-aaa00001');
    const planArg = vi.mocked(prepareInjectionPlan).mock.calls.at(-1)?.[0] as { autoCommand?: string };
    expect(planArg.autoCommand).toContain('/mock/project/screenshot.png');
  });

  // Coverage hole (see the {{projectPath}} addition to task-template-vars.ts):
  // this call site's `projectPath: resolvedProjectPath` (task-move.ts ~line 694)
  // had no test asserting the INTERPOLATED value. An explicit projectPath
  // ('/mock/explicit-project') is passed as the 5th positional arg (see
  // resolveProjectContext / `resolvedProjectPath = projectPath !== undefined
  // ? projectPath : context.currentProjectPath`), distinct from BOTH
  // context.currentProjectPath ('/mock/project', the ambient ipc-context ---
  // resolving to that instead would be exactly the project-scoped-ipc.md bug:
  // a cross-project move silently reading the wrong project's checkout) and
  // task.worktree_path ('/mock/project/.kangentic/worktrees/my-task', the
  // raw-read {{worktreePath}} keyword this must never fall back to). Three
  // distinct candidate values means a regression that swapped in any one of
  // the other two, or dropped the field (resolving ''), cannot pass this
  // assertion vacuously.
  it('interpolates {{projectPath}} to the resolved project path, never the ambient currentProjectPath or task.worktree_path', async () => {
    const { swimlaneRepo } = makeLanes({ permission_mode: null });
    setActiveRecord('acceptEdits');
    const taskRepo = makeTaskRepo();
    const context = makeContext(taskRepo, swimlaneRepo);
    seedColumnMessage(taskRepo, swimlaneRepo, '/code-review {{projectPath}}');

    await handleTaskMove(context as never, {
      taskId: 'task-aaa00001',
      targetSwimlaneId: EXECUTING_LANE_ID,
      targetPosition: 0,
    }, 'renderer', undefined, '/mock/explicit-project');

    // The fate asks first with no message; the injection plan is the last call.
    expect(vi.mocked(prepareInjectionPlan)).toHaveBeenCalledTimes(2);
    const planArg = vi.mocked(prepareInjectionPlan).mock.calls.at(-1)?.[0] as { autoCommand?: string };
    // Red: swapping `projectPath: resolvedProjectPath` for
    // `context.currentProjectPath` makes this '/code-review /mock/project';
    // for `task.worktree_path` it makes
    // '/code-review /mock/project/.kangentic/worktrees/my-task'; dropping the
    // field makes it '/code-review'.
    expect(planArg.autoCommand).toBe('/code-review /mock/explicit-project');
  });
});
