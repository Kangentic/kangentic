/**
 * Tests for the "lock Advanced overrides on first spawn" behavior in
 * `spawnAgent` -> `runSpawnPreamble` / `lockAdvancedOverridesOnFirstSpawn`
 * (src/main/transition-engine/spawn-preamble.ts, wired in
 * src/main/ipc/helpers/agent-spawn.ts).
 *
 * A task authored in Agent Override mode (`run_mode: 'agent_override'`) gets
 * ALL FOUR of Agent/Model/Effort/Permission locked, the moment it spawns for
 * the very first time ever, to the values the Advanced tab displayed when the
 * user configured it: task override -> the lane the task lived in at config
 * time (the settings lane; a drag move passes the SOURCE lane) -> project
 * default / global permission mode. The DESTINATION column's settings never
 * leak into the locked contract. A task in Column Settings mode is untouched.
 *
 * The gate is the persisted MODE, not "is any field pinned": override mode with
 * all four left on inherit stores no pins at all and must still lock.
 *
 * Harness mirrors spawn-agent-continuation-prompt.test.ts: the real
 * spawnAgent runs end to end with injected engine/repos/context mocks. The
 * REAL agent resolver runs too (deliberately unmocked), so these tests also
 * pin the preamble's ordering contract: the lock runs BEFORE agent
 * resolution, and the resolved agent is what reaches the engine.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Task, Swimlane } from '../../src/shared/types';

vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: { get: vi.fn(() => ({ sessionType: 'claude_agent' })) },
}));

// agent-spawn.ts imports ONLY `trackEvent` from analytics/analytics (not
// sanitizeErrorMessage or any other export), so this mock is a complete
// replacement, not a partial one that would silently drop an export the
// other describe blocks in this file rely on.
const mockTrackEvent = vi.fn();
vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: (...args: unknown[]) => mockTrackEvent(...args),
}));
const mockReportHandledError = vi.fn();
vi.mock('../../src/main/analytics/error-reporting', () => ({
  reportHandledError: (...args: unknown[]) => mockReportHandledError(...args),
}));

import { resetLaunchReports } from '../../src/main/pty/agent-launch-report';
import { isReported } from '../../src/main/analytics/handled-report';
import { spawnAgent } from '../../src/main/ipc/helpers/agent-spawn';

const TASK_ID = 'task-lock-001';
const TO_LANE_ID = 'lane-executing';
const FROM_LANE_ID = 'lane-todo';
const PROJECT_ID = 'project-001';

/**
 * `run_mode` defaults to whatever the repository would have derived for the
 * given pins (`applyProfileExclusivity`: any pin implies override mode), so a
 * fixture is always a row the repository could actually have written. Pass
 * `run_mode` explicitly to build the case pins cannot express - override mode
 * with all four still on inherit.
 */
function makeTask(overrides: Partial<Task> = {}): Task {
  const merged = {
    id: TASK_ID,
    display_id: 1,
    title: 'My Task',
    description: 'Do the thing',
    swimlane_id: TO_LANE_ID,
    position: 0,
    agent: null,
    agent_override: null,
    model_override: null,
    effort_override: null,
    permission_mode: null,
    session_id: null,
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
  } as Task;
  const pinsAnyField = merged.agent_override !== null || merged.model_override !== null
    || merged.effort_override !== null || merged.permission_mode !== null;
  return { run_mode: pinsAnyField ? 'agent_override' : 'column_settings', ...merged } as Task;
}

function makeSwimlane(overrides: Partial<Swimlane> = {}): Swimlane {
  return {
    id: TO_LANE_ID,
    name: 'Executing',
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
  } as Swimlane;
}

/**
 * The destination column deliberately differs from the project defaults in
 * EVERY field, so any leak of destination settings into the locked values is
 * caught by every test below.
 */
function makeDestinationLane(): Swimlane {
  return makeSwimlane({
    agent_override: null,
    model_override: 'sonnet-5',
    effort_override: 'high',
    permission_mode: 'acceptEdits',
  });
}

const PROJECT_ROW = {
  id: PROJECT_ID,
  name: 'Mock Project',
  path: '/mock/project',
  default_agent: 'claude',
  default_model: 'claude-opus-4-8',
  default_effort: 'xhigh',
};

function makeDeps(args: { latestSession: unknown; task: Task }) {
  const update = vi.fn();
  const getById = vi.fn(() => args.task);
  const tasks = { getById, update };
  const sessionRepo = {
    getLatestForTask: vi.fn(() => args.latestSession),
    getLatestForTaskByTypeAndIsolation: vi.fn(() => undefined),
  };
  // `executeTransition` takes an options object now, not a positional
  // `agentOverride`. The resolved agent still reaches this leg, inside the
  // `legacySpawnAgent` closure the runner calls for a legacy `spawn_agent` row,
  // so the fake invokes that closure and records the agent it forwards.
  const runLegacySpawnAgent = vi.fn(async () => {});
  const engine = {
    executeTransition: vi.fn(async (
      _task: unknown,
      _lane: unknown,
      _trigger: string,
      runOptions: { legacySpawnAgent: (config: Record<string, unknown>) => Promise<void> },
    ) => {
      await runOptions.legacySpawnAgent({});
      return { outcomes: [], failures: [], startedAgent: false };
    }),
    runLegacySpawnAgent,
    resumeSuspendedSession: vi.fn(async () => {}),
  };
  const context = {
    mainWindow: { isDestroyed: vi.fn(() => false), webContents: { send: vi.fn() } },
    terminalSubmitScheduler: { scheduleKeystrokes: vi.fn() },
    projectRepo: { getById: vi.fn(() => PROJECT_ROW) },
    configManager: {
      getEffectiveConfig: vi.fn(() => ({
        agent: { permissionMode: 'auto' },
        git: { defaultBaseBranch: 'main' },
      })),
    },
    // resolveDefaultBaseBranch (git-stats-capture.ts) reads this for the
    // team-shared board default; undefined falls through to the git config
    // default above, matching resolveAutoCommandVars in agent-spawn.ts. No
    // fixture here sets a truthy auto_command today, but every real spawnAgent
    // context carries this shape - keep the mock honest.
    boardConfigManager: { getDefaultBaseBranch: vi.fn(() => undefined) },
  };
  return { tasks, sessionRepo, engine, context };
}

async function runSpawn(
  task: Task,
  toLane: Swimlane,
  deps: ReturnType<typeof makeDeps>,
  settingsSourceLane?: Swimlane | null,
  extraOptions: { skipPromptTemplate?: boolean; suppressAutoCommand?: boolean } = {},
) {
  await spawnAgent({
    context: deps.context as never,
    engine: deps.engine as never,
    tasks: deps.tasks as never,
    sessionRepo: deps.sessionRepo as never,
    task,
    fromSwimlaneId: FROM_LANE_ID,
    toLane,
    projectId: PROJECT_ID,
    projectPath: '/mock/project',
    ...(settingsSourceLane !== undefined ? { settingsSourceLane } : {}),
    ...extraOptions,
  });
}

describe('spawnAgent: a To Do or Done column never spawns, whatever its flag says', () => {
  // Lives here for the harness: this file runs the real spawnAgent end to
  // end. The flag can land on a role lane over MCP (`update_column` has no
  // role guard) or through a Board Profile fold, and this chokepoint used to
  // honor it for a task created, promoted, or restored straight into To Do,
  // spawning a live agent behind a card the renderer treats as sessionless
  // (#661). The move path never reaches here for a todo target
  // (task-move.ts branches on role first), so this is the create-shaped hole.
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([['todo'], ['done']] as const)('neither spawns nor locks overrides into a %s column with auto_spawn on', async (role) => {
    const task = makeTask({ model_override: 'fable-5' });
    const deps = makeDeps({ latestSession: undefined, task });

    await runSpawn(task, makeSwimlane({ name: 'Role lane', role, auto_spawn: true }), deps);

    // Pre-fix both fired: the engine spawned and the preamble locked the
    // task's overrides on what it took to be a first spawn.
    expect(deps.engine.executeTransition).not.toHaveBeenCalled();
    expect(deps.engine.resumeSuspendedSession).not.toHaveBeenCalled();
    expect(deps.tasks.update).not.toHaveBeenCalled();
  });

  it('still spawns into a custom column (role null) with auto_spawn on', async () => {
    const task = makeTask();
    const deps = makeDeps({ latestSession: undefined, task });

    await runSpawn(task, makeDestinationLane(), deps);

    expect(deps.engine.executeTransition).toHaveBeenCalledTimes(1);
  });
});

describe('spawnAgent lock-Advanced-overrides-on-first-spawn', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('locks ALL FOUR fields to the settings-lane/project/global chain, never the destination column', async () => {
    const task = makeTask({ model_override: 'fable-5' });
    // Drag move: the source lane (To Do) has no overrides of its own, so the
    // dialog displayed project defaults + the global permission mode.
    const sourceLane = makeSwimlane({ id: FROM_LANE_ID, name: 'To Do', role: 'todo', auto_spawn: false });
    const deps = makeDeps({ latestSession: undefined, task });

    await runSpawn(task, makeDestinationLane(), deps, sourceLane);

    expect(deps.tasks.update).toHaveBeenCalledWith({
      id: TASK_ID,
      agent_override: 'claude',
      model_override: 'fable-5',
      effort_override: 'xhigh',
      permission_mode: 'auto',
    });
    // The in-memory task is updated too, so the spawn already in flight
    // resolves against the locked values (not the destination column's).
    expect(task.effort_override).toBe('xhigh');
    expect(task.permission_mode).toBe('auto');
  });

  it('resolves inherited fields against the settings lane when it has its own overrides', async () => {
    const task = makeTask({ model_override: 'fable-5' });
    const sourceLane = makeSwimlane({
      id: FROM_LANE_ID,
      name: 'Staging',
      effort_override: 'low',
      permission_mode: 'plan',
    });
    const deps = makeDeps({ latestSession: undefined, task });

    await runSpawn(task, makeDestinationLane(), deps, sourceLane);

    expect(deps.tasks.update).toHaveBeenCalledWith({
      id: TASK_ID,
      agent_override: 'claude',
      model_override: 'fable-5',
      effort_override: 'low',
      permission_mode: 'plan',
    });
  });

  it('falls back to the destination lane as settings lane when settingsSourceLane is omitted (creation/promotion into a spawn column)', async () => {
    const task = makeTask({ model_override: 'fable-5' });
    const deps = makeDeps({ latestSession: undefined, task });

    await runSpawn(task, makeDestinationLane(), deps);

    expect(deps.tasks.update).toHaveBeenCalledWith({
      id: TASK_ID,
      agent_override: 'claude',
      model_override: 'fable-5',
      effort_override: 'high',
      permission_mode: 'acceptEdits',
    });
  });

  it('falls back to project/global defaults when the settings lane is null (source lane no longer resolves)', async () => {
    const task = makeTask({ effort_override: 'max' });
    const deps = makeDeps({ latestSession: undefined, task });

    await runSpawn(task, makeDestinationLane(), deps, null);

    expect(deps.tasks.update).toHaveBeenCalledWith({
      id: TASK_ID,
      agent_override: 'claude',
      model_override: 'claude-opus-4-8',
      effort_override: 'max',
      permission_mode: 'auto',
    });
  });

  it('a permission-only pin also triggers the lock', async () => {
    const task = makeTask({ permission_mode: 'plan' });
    const sourceLane = makeSwimlane({ id: FROM_LANE_ID, name: 'To Do', role: 'todo', auto_spawn: false });
    const deps = makeDeps({ latestSession: undefined, task });

    await runSpawn(task, makeDestinationLane(), deps, sourceLane);

    expect(deps.tasks.update).toHaveBeenCalledWith({
      id: TASK_ID,
      agent_override: 'claude',
      model_override: 'claude-opus-4-8',
      effort_override: 'xhigh',
      permission_mode: 'plan',
    });
  });

  it('locks all four when the task is in override mode with nothing pinned', async () => {
    // The regression this column exists for. Selecting Agent Override and
    // leaving every field on inherit pins nothing, so the old "is any field
    // set" gate skipped the lock and the task quietly followed the columns for
    // its whole life. The persisted mode is the gate now, so it locks - to the
    // SETTINGS lane's values, not the destination's.
    const task = makeTask({ run_mode: 'agent_override' });
    const sourceLane = makeSwimlane({
      id: FROM_LANE_ID,
      name: 'To Do',
      role: 'todo',
      auto_spawn: false,
      model_override: 'fable-5',
    });
    const deps = makeDeps({ latestSession: undefined, task });

    await runSpawn(task, makeDestinationLane(), deps, sourceLane);

    expect(deps.tasks.update).toHaveBeenCalledWith({
      id: TASK_ID,
      agent_override: 'claude',
      model_override: 'fable-5',
      effort_override: 'xhigh',
      permission_mode: 'auto',
    });
  });

  it('does not lock anything on first ever spawn in column-settings mode', async () => {
    const task = makeTask();
    const deps = makeDeps({ latestSession: undefined, task });

    await runSpawn(task, makeDestinationLane(), deps, makeSwimlane({ id: FROM_LANE_ID, role: 'todo' }));

    expect(deps.tasks.update).not.toHaveBeenCalled();
  });

  it('does not lock when run_mode is column_settings even though a field is pinned (gate reads the persisted MODE, not "is anything pinned")', async () => {
    // This exact combination - a pin present but run_mode explicitly
    // column_settings - is not reachable through TaskRepository: its
    // exclusivity (applyProfileExclusivity) always derives run_mode from the
    // pins on both create() and update(), so no normal write can produce it.
    // It exists only via a hand-edited or drifted database row. The test
    // documents the gate's discriminator rather than guarding a live bug: the
    // old gate ("does the task have any of the four fields set") would have
    // locked here, since permission_mode is pinned; the new gate keys on the
    // persisted mode alone and must not.
    //
    // makeTask's spread order lets an explicit `run_mode` in `overrides` win
    // over the pins-derived default (verified: `{ run_mode: computed,
    // ...merged }`, and `merged` already carries the explicit override), so
    // passing both `permission_mode` and `run_mode: 'column_settings'` here
    // actually builds this state.
    const task = makeTask({ permission_mode: 'plan', run_mode: 'column_settings' });
    const deps = makeDeps({ latestSession: undefined, task });

    await runSpawn(task, makeDestinationLane(), deps, makeSwimlane({ id: FROM_LANE_ID, role: 'todo' }));

    expect(deps.tasks.update).not.toHaveBeenCalled();
  });

  it('DOES re-lock a task reset to To Do and redragged, because it is leaving a todo-role settings lane', async () => {
    // No session record (wiped by the To-Do reset), and task.agent is still
    // set from its original first spawn - so this is NOT a fresh first-ever
    // spawn. It locks anyway: a task sitting in To Do is unpinned by design
    // (kangentic.com #80), so departing a todo-role settings lane triggers the
    // lock exactly like a genuine first-ever spawn does. Before this gate
    // widened, a task in this exact shape (past its first spawn, switched to
    // Agent Override while sitting in To Do) could never lock again - its
    // inherited fields stayed dynamic for the rest of the task's life, so the
    // Advanced dialog's placeholder and the next spawn's actual model could
    // permanently disagree.
    const task = makeTask({ agent: 'claude', model_override: 'fable-5' });
    const deps = makeDeps({ latestSession: undefined, task });

    await runSpawn(task, makeDestinationLane(), deps, makeSwimlane({ id: FROM_LANE_ID, role: 'todo' }));

    expect(deps.tasks.update).toHaveBeenCalledWith({
      id: TASK_ID,
      agent_override: 'claude',
      model_override: 'fable-5',
      effort_override: 'xhigh',
      permission_mode: 'auto',
    });
  });

  it('does NOT lock a task past its first spawn when the settings lane is a non-todo working column', async () => {
    // The other half of the gate: leaving To Do locks, but a move between two
    // ordinary working columns (neither first-ever-spawn nor departing To Do)
    // must not. Otherwise every drag of an already-pinned task would silently
    // re-lock it, which defeats "leaves the task alone once it has spawned"
    // for the common case (Planning -> Executing -> Code Review, none of
    // which is To Do).
    const task = makeTask({ agent: 'claude', model_override: 'fable-5' });
    const deps = makeDeps({ latestSession: undefined, task });
    const workingSettingsLane = makeSwimlane({ id: FROM_LANE_ID, name: 'Executing', role: null });

    await runSpawn(task, makeDestinationLane(), deps, workingSettingsLane);

    expect(deps.tasks.update).not.toHaveBeenCalled();
  });

  it('locks then resolves: a conflicting destination agent_override loses to the just-locked settings-lane agent', async () => {
    // The settings lane pins codex; the destination column says claude. The
    // lock must persist codex (settings lane, the values the dialog showed)
    // AND the spawn must actually run codex - the lock runs BEFORE agent
    // resolution, so the just-locked task.agent_override wins over the
    // destination column's agent_override. This is the create-path divergence
    // bug shape: a locked agent that never reaches the engine.
    const task = makeTask({ model_override: 'fable-5' });
    const sourceLane = makeSwimlane({ id: FROM_LANE_ID, name: 'Staging', agent_override: 'codex' });
    const destinationLane = makeSwimlane({ agent_override: 'claude' });
    const deps = makeDeps({ latestSession: undefined, task });

    await runSpawn(task, destinationLane, deps, sourceLane);

    expect(deps.tasks.update).toHaveBeenCalledWith(
      expect.objectContaining({ id: TASK_ID, agent_override: 'codex' }),
    );
    // The resolved agent reaches the engine on BOTH legs: the transition (now
    // through the legacySpawnAgent closure, 5th argument) and the fallback
    // resume (6th).
    expect(deps.engine.executeTransition).toHaveBeenCalledTimes(1);
    expect(deps.engine.runLegacySpawnAgent.mock.calls[0][4]).toBe('codex');
    expect(deps.engine.resumeSuspendedSession).toHaveBeenCalledTimes(1);
    expect(deps.engine.resumeSuspendedSession.mock.calls[0][5]).toBe('codex');
  });

  it('previously-spawned unarchive shape: no re-lock, and the resume keeps the task agent', async () => {
    // The unarchive handlers route through spawnAgent with skipPromptTemplate
    // + suppressAutoCommand. For a task that already spawned (session record
    // in hand, task.agent set), the lock must no-op and the resolved agent
    // must stay the task's agent - an unarchive never silently flips agents.
    const task = makeTask({ agent: 'claude', model_override: 'fable-5' });
    const suspendedRecord = { status: 'suspended', suspended_by: null };
    const deps = makeDeps({ latestSession: suspendedRecord, task });

    await runSpawn(task, makeDestinationLane(), deps, undefined, {
      skipPromptTemplate: true,
      suppressAutoCommand: true,
    });

    expect(deps.tasks.update).not.toHaveBeenCalled();
    expect(deps.engine.executeTransition).toHaveBeenCalledTimes(1);
    expect(deps.engine.runLegacySpawnAgent.mock.calls[0][4]).toBe('claude');
    expect(deps.engine.resumeSuspendedSession).toHaveBeenCalledTimes(1);
    expect(deps.engine.resumeSuspendedSession.mock.calls[0][5]).toBe('claude');
  });
});

describe('spawnAgent lock-Advanced-overrides-on-first-spawn -- project model/effort gated by agent match (cross-agent)', () => {
  // Model/effort ids are adapter-specific: a project on `claude` with
  // `default_model: 'claude-opus-4-8'` must not be LOCKED IN for a task whose
  // locked agent is `codex` (projectModelDefaultsApply, spawn-preamble.ts).
  // Every test in the parent describe above locks an agent-override task whose
  // agent happens to equal PROJECT_ROW.default_agent ('claude'), so this gate
  // was never exercised there.
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('does not lock in the project model/effort when the LOCKED agent differs from the project default', async () => {
    const task = makeTask({ agent_override: 'codex' });
    const sourceLane = makeSwimlane({ id: FROM_LANE_ID, name: 'To Do', role: 'todo', auto_spawn: false });
    const deps = makeDeps({ latestSession: undefined, task });

    await runSpawn(task, makeDestinationLane(), deps, sourceLane);

    expect(deps.tasks.update).toHaveBeenCalledWith({
      id: TASK_ID,
      agent_override: 'codex',
      model_override: null,
      effort_override: null,
      permission_mode: 'auto',
    });
  });

  it('control: still locks in the project model/effort when the LOCKED agent matches the project default', async () => {
    const task = makeTask({ agent_override: 'claude' });
    const sourceLane = makeSwimlane({ id: FROM_LANE_ID, name: 'To Do', role: 'todo', auto_spawn: false });
    const deps = makeDeps({ latestSession: undefined, task });

    await runSpawn(task, makeDestinationLane(), deps, sourceLane);

    expect(deps.tasks.update).toHaveBeenCalledWith({
      id: TASK_ID,
      agent_override: 'claude',
      model_override: 'claude-opus-4-8',
      effort_override: 'xhigh',
      permission_mode: 'auto',
    });
  });
});

/**
 * spawnAgent's fallback resume is "the deepest silent failure on the board
 * path" (see the comment at its call site): nothing else reaches the user
 * when it throws, so the analytics/error-reporting instrumentation there is
 * the only signal that a resume failed at all. Two things can silently
 * regress: the `isAbortError` guard moving BELOW the new instrumentation
 * (which would report a user cancellation as a failure and page Sentry for
 * it), and the instrumentation being dropped from the non-abort path
 * entirely (which would make resume failures invisible again).
 */
describe('spawnAgent - resume failure analytics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetLaunchReports();
  });

  it('reports spawn_failed and forwards the handled error when resumeSuspendedSession rejects, without letting it propagate', async () => {
    const task = makeTask({ model_override: 'fable-5' });
    const deps = makeDeps({ latestSession: undefined, task });
    const resumeError = new Error('CLI exited unexpectedly');
    deps.engine.resumeSuspendedSession = vi.fn(async () => {
      throw resumeError;
    });

    // Must resolve (not reject) - the catch swallows the error.
    await runSpawn(task, makeDestinationLane(), deps);

    expect(mockTrackEvent).toHaveBeenCalledWith('spawn_failed', { agent: 'claude', reason: 'resume' });
    expect(mockReportHandledError).toHaveBeenCalledTimes(1);
    const [reported, tags] = mockReportHandledError.mock.calls[0];
    // A launch report carries a fixed message, never the error's own text, and the
    // original is marked so the IPC wrap does not send it a second time.
    expect((reported as Error).message).toBe('Agent launch failed: preflight (agent_start)');
    expect((reported as Error).message).not.toContain('CLI exited');
    expect(isReported(resumeError)).toBe(true);
    expect(tags).toMatchObject({ source: 'agent_launch', stage: 'preflight', cause: 'agent_start', agent: 'claude', start_path: 'board' });
  });

  it('notifies the user that the agent did not start, so the card no longer lies', async () => {
    // The #538 symptom on the spawn step: the task moved, no session existed,
    // and nothing but a console line said so. notifySpawnBlocked is NOT mocked
    // here, so this asserts the real IPC push reaches the window.
    const task = makeTask({ model_override: 'fable-5' });
    const deps = makeDeps({ latestSession: undefined, task });
    deps.engine.resumeSuspendedSession = vi.fn(async () => {
      throw new Error('worktree is locked');
    });

    await runSpawn(task, makeDestinationLane(), deps);

    const send = deps.context.mainWindow.webContents.send as ReturnType<typeof vi.fn>;
    const blockedCall = send.mock.calls.find((call) => call[0] === 'task:spawnBlocked');
    expect(blockedCall, 'expected a task:spawnBlocked push').toBeDefined();
    expect(blockedCall?.[3]).toBe('worktree is locked');
  });

  it('surfaces a missing agent CLI with its remedy, counts it, but keeps it OUT of Sentry', async () => {
    // The DESKTOP-5 contract in one case: a missing CLI is user configuration,
    // so it must reach the USER (with the path-override pointer) and the
    // usage analytics counter, but never the issue stream. reportHandledError is
    // mocked in this suite, so the exclusion itself is asserted in
    // error-reporting-switch.test.ts; here we assert the call still happens
    // with the typed error, which is what that exclusion keys on.
    const { AgentCliNotFoundError } = await import(
      '../../src/main/agent/shared/agent-cli-not-found'
    );
    const task = makeTask({ model_override: 'fable-5' });
    const deps = makeDeps({ latestSession: undefined, task });
    const cliError = new AgentCliNotFoundError('codex', 'Codex CLI');
    deps.engine.resumeSuspendedSession = vi.fn(async () => {
      throw cliError;
    });

    await runSpawn(task, makeDestinationLane(), deps);

    // Volume signal survives - this is where "how often are users hitting a
    // missing CLI" gets answered.
    expect(mockTrackEvent).toHaveBeenCalledWith('spawn_failed', { agent: 'claude', reason: 'resume' });
    // Handed to the reporter as the TYPED error, which is what lets
    // reportHandledError drop it (launch-user-setup-exclusion.test.ts runs that).
    expect(mockReportHandledError.mock.calls[0][0]).toBe(cliError);

    const send = deps.context.mainWindow.webContents.send as ReturnType<typeof vi.fn>;
    const blockedCall = send.mock.calls.find((call) => call[0] === 'task:spawnBlocked');
    expect(blockedCall?.[3]).toBe(cliError.message);
    expect(blockedCall?.[3]).toContain('Settings > Agent');
    expect(blockedCall?.[3]).not.toMatch(/CLI CLI/i);
  });

  it('rethrows an AbortError WITHOUT reporting spawn_failed or forwarding to Sentry', async () => {
    // The ordering contract: `if (isAbortError(error)) throw error;` sits
    // ABOVE the trackEvent/reportHandledError calls. A user-cancelled spawn
    // (project close, task deleted mid-spawn) must never count as a failure.
    const task = makeTask({ model_override: 'fable-5' });
    const deps = makeDeps({ latestSession: undefined, task });
    const abortError = new DOMException('The operation was aborted', 'AbortError');
    deps.engine.resumeSuspendedSession = vi.fn(async () => {
      throw abortError;
    });

    await expect(runSpawn(task, makeDestinationLane(), deps)).rejects.toBe(abortError);

    expect(mockTrackEvent).not.toHaveBeenCalled();
    expect(mockReportHandledError).not.toHaveBeenCalled();
  });
});
