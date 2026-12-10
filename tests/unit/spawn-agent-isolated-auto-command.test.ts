/**
 * Regression tests for auto_command injection through the real spawnAgent
 * fallback (src/main/ipc/helpers/agent-spawn.ts).
 *
 * The protected critical path: a column's auto_command MUST reach the agent.
 *
 * Two bugs these pin, both found live in /preview:
 *
 *  1. spawnAgent decided resume-vs-fresh with a TASK-LEVEL resume check
 *     (getLatestForTask) while executeSpawnAgent decides it ISOLATION-SCOPED.
 *     Dragging a task with a suspended MAIN session into an ISOLATED column made
 *     the task-level check see the main session as "resumable", so the spawn
 *     mis-routed the auto_command and dropped it. Fixed by scoping spawnAgent's
 *     resume check to the destination isolation.
 *
 *  2. A fresh isolated session has no task prompt (skipPromptTemplate), so it
 *     sits idle, never emits a 'thinking' event, and the keystroke scheduler
 *     waits out its full 30s fallback before the auto_command appears - reading
 *     as "the command never ran". Fixed by delivering the auto_command as the
 *     session's INITIAL PROMPT when there is no task prompt to run (resume, or
 *     fresh + skipPromptTemplate), keeping the keystroke only for a fresh spawn
 *     whose prompt slot is taken by the task description.
 *
 * resumePrompt is the 4th arg of resumeSuspendedSession; asserting it carries
 * the command (vs. a scheduleKeystrokes call) tells us which delivery path ran.
 * These cover the {main, isolated} x {fresh-promptless, fresh-with-task-prompt,
 * resume} matrix.
 *
 * The real spawnAgent is exercised end to end; only the engine, repos, and
 * context are injected mocks, plus resolveTargetAgent (force isHandoff=false to
 * reach the normal fallback) and agentRegistry (supply the destination
 * sessionType). resolveIsolatedSwimlaneId, isResumeEligible, interpolateTaskTemplate,
 * and resolveTaskTemplateVars run for real - they are the logic under test.
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { AutomationTaskFilter, Task, Swimlane, SessionRecord } from '../../src/shared/types';
import type { PendingPrompt } from '../../src/main/automations/shared/automation-adapter';

vi.mock('../../src/main/transition-engine/agent-resolver', () => ({
  resolveTargetAgent: vi.fn(() => ({ agent: 'claude', isHandoff: false })),
}));

vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: { get: vi.fn(() => ({ sessionType: 'claude_agent' })) },
}));

// These mocks are only exercised by the handoff-branch describe block below.
// They are harmless for the normal-path tests (those tests never enter hasHandoffContext).
vi.mock('../../src/main/transition-engine/spawn-progress', () => ({
  emitSpawnProgress: vi.fn(),
  emitSpawnWaiting: vi.fn(),
  clearSpawnProgress: vi.fn(),
  createProgressCallback: vi.fn(() => vi.fn()),
  getInFlightSpawnProgress: vi.fn(() => ({})),
}));

vi.mock('../../src/main/db/database', () => ({
  getProjectDb: vi.fn(() => ({})),
}));

/**
 * A message with line breaks is pasted once the fresh agent's first turn ends
 * (see the paste describe block at the end). Each wait parks here until a test
 * ends it; the keystroke cases above never wait.
 */
const turnWaits = vi.hoisted(() => [] as Array<{ sessionId: string; resolve: (result: 'completed') => void }>);

vi.mock('../../src/main/transition-engine/turn-completion', () => ({
  waitForTurnCompletion: vi.fn((_sessionManager: unknown, sessionId: string) =>
    new Promise<'completed'>((resolve) => { turnWaits.push({ sessionId, resolve }); })),
}));

/**
 * The column's message moved out of `swimlanes.auto_command` and into the
 * column's first enabled `send_message` enter automation, so `spawnAgent` reads
 * it through `AutomationRepository` now. The matrix these tests vary is
 * {main, isolated} x {fresh-promptless, fresh-with-task-prompt, resume}, not
 * where the message is stored, so they keep expressing it as a lane field and
 * `makeSwimlane` seeds the row the read path actually uses. The db mock above
 * returns `{}`, which has no `prepare`, so the repository itself is faked.
 */
const columnMessages = vi.hoisted(() => new Map<string, string>());

/** A column message row's delivery mode, per column. Absent means `immediate`, the row default. */
const columnMessageModes = vi.hoisted(() => new Map<string, 'immediate' | 'deferred'>());

/** A message row's Condition and Frequency limit, as the automations table holds them. */
type MessageGuard = { condition: string | null; max_runs: number | null; filter?: AutomationTaskFilter | null };

/**
 * The Condition and Frequency limit a column's seeded message row carries, per
 * column. Absent means a plain row (null for both), which is every case outside
 * the guarded-message describe at the end of the file.
 */
const columnMessageGuards = vi.hoisted(() => new Map<string, MessageGuard>());

vi.mock('../../src/main/db/repositories/automation-repository', () => ({
  AutomationRepository: class {
    listForColumn(swimlaneId: string) {
      const message = columnMessages.get(swimlaneId);
      if (!message) return [];
      const guard = columnMessageGuards.get(swimlaneId);
      return [{
        id: `automation-${swimlaneId}`,
        swimlane_id: swimlaneId,
        name: 'Message',
        type: 'send_message' as const,
        trigger: 'enter' as const,
        position: 0,
        enabled: true,
        config: { message, mode: columnMessageModes.get(swimlaneId) ?? 'immediate' },
        condition: guard?.condition ?? null,
        max_runs: guard?.max_runs ?? null,
        filter: guard?.filter ?? null,
        created_at: '2025-01-01T00:00:00.000Z',
        updated_at: '2025-01-01T00:00:00.000Z',
      }];
    }
  },
}));

beforeEach(() => {
  columnMessages.clear();
  columnMessageModes.clear();
  columnMessageGuards.clear();
});

vi.mock('../../src/main/db/repositories/handoff-repository', () => ({
  HandoffRepository: class {
    insert = vi.fn(() => ({ id: 'handoff-rec-1' }));
    updateToSession = vi.fn();
  },
}));

vi.mock('../../src/main/agent/handoff/session-history-reference', () => ({
  buildSessionHistoryReference: vi.fn(() => '[handoff context: mock]'),
}));

// Held messages are claimed from the project database; the claim is faked so a
// test can hand spawnAgent one. The rest of the module stays real.
vi.mock('../../src/main/held-messages/held-messages', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/held-messages/held-messages')>();
  return { ...actual, claimHeldMessages: vi.fn(() => null) };
});

import { spawnAgent } from '../../src/main/ipc/helpers/agent-spawn';
import { claimHeldMessages, type HeldClaim } from '../../src/main/held-messages/held-messages';
import { resolveTargetAgent } from '../../src/main/transition-engine/agent-resolver';
import { agentRegistry } from '../../src/main/agent/agent-registry';
import { buildSessionHistoryReference } from '../../src/main/agent/handoff/session-history-reference';

const TASK_ID = 'task-aaa00001';
const EXEC_LANE_ID = 'lane-exec';
const ISOLATED_LANE_ID = 'lane-review-isolated';
const FRESH_PTY_SESSION_ID = 'pty-fresh-1';

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: TASK_ID,
    display_id: 1,
    title: 'My Task',
    description: 'Do the thing',
    swimlane_id: EXEC_LANE_ID,
    position: 0,
    agent: 'claude',
    agent_override: null,
    model_override: null,
    effort_override: null,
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
  };
}

function makeSwimlane(id: string, overrides: Partial<Swimlane> = {}): Swimlane {
  // `auto_command` is this file's shorthand for "this column sends a message".
  // The field itself is retired, so seed the automation the engine reads while
  // leaving it set, which also proves the lane field is no longer the source.
  if (overrides.auto_command) columnMessages.set(id, overrides.auto_command);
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

function makeRecord(overrides: Partial<SessionRecord> = {}): SessionRecord {
  return {
    id: 'rec-1',
    task_id: TASK_ID,
    session_type: 'claude_agent',
    isolated_swimlane_id: null,
    agent_session_id: 'agent-sid-1',
    pty_session_id: null,
    status: 'suspended',
    suspended_by: 'system',
    permission_mode: null,
    started_at: '2026-01-01T00:00:00.000Z',
    exited_at: null,
    exit_code: null,
    duration_ms: null,
    cost_usd: null,
    input_tokens: null,
    output_tokens: null,
    model: null,
    effort: null,
    ...overrides,
  } as SessionRecord;
}

/**
 * Build the injected dependencies. `manualPauseRecord` feeds getLatestForTask
 * (drives only the manual-pause guard + handoff probe). `resumeRecord` feeds the
 * isolation-scoped getLatestForTaskByTypeAndIsolation (drives the fix). getById
 * returns no-session first (so the fallback runs) then a freshly-spawned session.
 *
 * `projectId` is only set by handoff-branch tests; when undefined, `projectRepo`
 * is never accessed by spawnAgent (it gates on `options.projectId`).
 */
function makeDeps(args: {
  manualPauseRecord: SessionRecord | null;
  resumeRecord: SessionRecord | undefined;
  /** Extra task fields applied to the getById returns the auto_command interpolation reads. */
  taskFields?: Partial<Task>;
  /**
   * Optional attachments repo mock, forwarded to spawnAgent's `attachments`
   * option exactly like a real getProjectRepos() call site would. Omitted by
   * default so existing tests are unaffected ({{attachments}} resolves []).
   */
  attachments?: { getPathsForTask: ReturnType<typeof vi.fn> };
  /**
   * What the enter group's one Condition call answers for the first message's
   * Evaluation (#1303), handed to `joinCondition.onAnswer` as the runner does
   * before any row runs. Undefined leaves the Evaluation unanswered by the group.
   */
  joinedAnswer?: { met: boolean; reason: string | null } | null;
  /** What the Evaluation asked on its own answers (`engine.checkRowConditions`). A function may abort mid-call. */
  aloneAnswer?: { met: boolean; reason: string | null } | null | (() => { met: boolean; reason: string | null } | null);
}) {
  // Keyed on whether the session has actually been started, NOT on the call
  // count. This used to hand back a session-less task on the FIRST call and a
  // spawned one on every call after, which silently coupled the fixture to how
  // many times `spawnAgent` happens to read the task. Running the column's
  // enter automations added a read ahead of the fallback's own
  // `if (afterAutomations.session_id) return` guard, so the guard saw a spawned
  // session, returned early, and every assertion in this file failed at once
  // while the production path was correct.
  let sessionStarted = false;
  const getById = vi.fn(() => makeTask({
    session_id: sessionStarted ? FRESH_PTY_SESSION_ID : null,
    ...args.taskFields,
  }));

  const tasks = { getById };
  const sessionRepo = {
    getLatestForTask: vi.fn(() => args.manualPauseRecord),
    getLatestForTaskByTypeAndIsolation: vi.fn(() => args.resumeRecord),
  };
  // Stands in for the automations runner, which is what now carries a column's
  // message to the spawn. The real runner starts the agent for a `send_message`
  // row that needs one, handing the row's text in as the candidate opening
  // prompt, and then asks the adapter to deliver it; `deliverToAgent` no-ops
  // when the spawn already took that exact string as its prompt. Reproducing
  // both calls here is what keeps the prompt-slot-vs-keystroke matrix below
  // testing the real branch, rather than a fallback that never sees a message.
  const engine = {
    executeTransition: vi.fn(async (
      _task: Task,
      lane: Swimlane,
      _trigger: string,
      runOptions: {
        startAgent: (pendingPrompt?: PendingPrompt) => Promise<void>;
        deliverToAgent: (message: string, mode: 'immediate' | 'deferred') => Promise<void>;
        suppressAgentMessages?: boolean;
        joinCondition?: { row: { id: string; condition: string | null }; onAnswer: (answer: { met: boolean; reason: string | null } | null) => void };
      },
    ) => {
      // The runner hands the joined Evaluation's answer back before any row runs.
      if (runOptions.joinCondition && args.joinedAnswer !== undefined) runOptions.joinCondition.onAnswer(args.joinedAnswer);
      const message = columnMessages.get(lane.id);
      if (!message || runOptions.suppressAgentMessages) {
        return { outcomes: [], failures: [], startedAgent: false };
      }
      const mode = columnMessageModes.get(lane.id) ?? 'immediate';
      await runOptions.startAgent({ message, mode });
      await runOptions.deliverToAgent(message, mode);
      return { outcomes: [], failures: [], startedAgent: true };
    }),
    // The Evaluation asked alone, when no enter group call carried it.
    checkRowConditions: vi.fn(async (_task: Task, _lane: Swimlane, _trigger: string, rows: Array<{ id: string }>) => {
      const configured = typeof args.aloneAnswer === 'function' ? args.aloneAnswer() : args.aloneAnswer;
      if (configured === undefined || configured === null) return { ok: false as const, reason: 'No answer.', callId: null };
      return { ok: true as const, answers: new Map([[rows[0].id, configured]]) };
    }),
    // What the engine reports; nothing by default, as for a prompt that rode the command line.
    resumeSuspendedSession: vi.fn(async (): Promise<{ startOver: null; recapOnly: false; unsentPrompt: string | null } | undefined> => {
      sessionStarted = true;
      return undefined;
    }),
  };
  const scheduleKeystrokes = vi.fn();
  const submitContent = vi.fn(async () => undefined);
  // mainWindow and projectRepo are only accessed when options.projectId is set
  // (handoff path). They are present here so the same `context` shape works for
  // both normal-path and handoff-path tests without requiring a cast.
  const context = {
    terminalSubmitScheduler: { scheduleKeystrokes, hasPending: vi.fn(() => false) },
    // Read only by a pasted message: the session check and the paste itself.
    sessionManager: {
      getSession: vi.fn((id: string) => ({ id, status: 'running' })),
      awaitInputReady: vi.fn(async () => true),
      pasteQueuesMidTurn: vi.fn(() => false),
      isAgentLaunching: vi.fn(() => false),
      awaitAgentLaunched: vi.fn(async () => true),
      // Read when held messages rode the opening: they count as delivered once it runs.
      agentStartPending: vi.fn(() => false),
    },
    terminalSubmit: { submitContent },
    mainWindow: { isDestroyed: vi.fn(() => false), webContents: { send: vi.fn() } },
    projectRepo: { getById: vi.fn(() => null) },
    configManager: {
      getEffectiveConfig: vi.fn(() => ({
        agent: { permissionMode: 'acceptEdits' },
        git: { defaultBaseBranch: 'main' },
      })),
    },
    // resolveDefaultBaseBranch (git-stats-capture.ts) reads this for the
    // team-shared board default; undefined falls through to the git config
    // default above, matching resolveAutoCommandVars in agent-spawn.ts.
    boardConfigManager: { getDefaultBaseBranch: vi.fn(() => undefined) },
  };

  return {
    tasks,
    sessionRepo,
    engine,
    scheduleKeystrokes,
    submitContent,
    context,
    attachments: args.attachments,
    // The task spawnAgent is HANDED, not just the one `getById` returns. The
    // task's own `auto_command` is read off that argument, so the two have to
    // agree or a per-task command set here would never be seen.
    taskFields: args.taskFields,
  };
}

async function runSpawn(
  toLane: Swimlane,
  deps: ReturnType<typeof makeDeps>,
  skipPromptTemplate = false,
  suppressAutoCommand = false,
  projectId?: string,
  projectPath?: string | null,
) {
  await spawnAgent({
    context: deps.context as never,
    engine: deps.engine as never,
    tasks: deps.tasks as never,
    sessionRepo: deps.sessionRepo as never,
    task: makeTask({ swimlane_id: toLane.id, session_id: null, ...deps.taskFields }),
    fromSwimlaneId: EXEC_LANE_ID,
    toLane,
    skipPromptTemplate,
    suppressAutoCommand,
    projectId,
    projectPath,
    attachments: deps.attachments as never,
  });
}

/** The resumePrompt is the 4th positional arg of resumeSuspendedSession. */
function resumePromptArg(engine: ReturnType<typeof makeDeps>['engine']): unknown {
  return engine.resumeSuspendedSession.mock.calls[0]?.[3];
}

describe('spawnAgent auto_command injection (isolation-scoped resume check)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('ISOLATED + fresh, no task prompt: runs the auto_command as the INITIAL PROMPT (immediate), even with a suspended MAIN session present', async () => {
    const isolatedLane = makeSwimlane(ISOLATED_LANE_ID, {
      session_target: 'isolated',
      auto_command: '/code-review',
    });
    // A suspended MAIN session is present (just suspended by the column switch);
    // a task-level resume check would falsely treat it as resumable here.
    const deps = makeDeps({
      manualPauseRecord: makeRecord({ id: 'rec-main', isolated_swimlane_id: null, status: 'suspended', suspended_by: 'system' }),
      resumeRecord: undefined, // no prior ISOLATED session -> genuinely fresh
    });

    // skipPromptTemplate=true: entered from a non-To-Do column, so the isolated
    // session gets no task prompt - the auto_command becomes its first prompt.
    await runSpawn(isolatedLane, deps, true);

    // The isolation-scoped lookup decided this destination (NOT getLatestForTask).
    expect(deps.sessionRepo.getLatestForTaskByTypeAndIsolation)
      .toHaveBeenCalledWith(TASK_ID, 'claude_agent', ISOLATED_LANE_ID);
    // Delivered as the initial prompt - no 30s keystroke fallback.
    expect(resumePromptArg(deps.engine)).toBe('/code-review');
    expect(deps.scheduleKeystrokes).not.toHaveBeenCalled();
  });

  it('ISOLATED + fresh: a {{baseBranch}} placeholder in the auto_command interpolates the task base branch into the initial prompt', async () => {
    // `/code-review {{baseBranch}}` scopes the review against the branch the
    // task actually forked from, not a guessed default. Verifies
    // resolveAutoCommandVars + interpolateTaskTemplate wire task.base_branch
    // through to the delivered command.
    //
    // On the TASK's command, which is the one `agent-spawn` still interpolates
    // itself. A COLUMN's message is an automation field now, so the runner
    // substitutes it through `interpolateAutomationConfig` against the engine's
    // own template vars, and this file mocks the engine. The three variables
    // these tests pin are resolved by the same `resolveTaskTemplateVars` on
    // both paths.
    const isolatedLane = makeSwimlane(ISOLATED_LANE_ID, { session_target: 'isolated' });
    const deps = makeDeps({
      manualPauseRecord: null,
      resumeRecord: undefined,
      taskFields: { base_branch: 'develop', auto_command: '/code-review {{baseBranch}}' },
    });

    await runSpawn(isolatedLane, deps, true);

    expect(resumePromptArg(deps.engine)).toBe('/code-review develop');
    expect(deps.scheduleKeystrokes).not.toHaveBeenCalled();
  });

  it('ISOLATED + fresh: a null task.base_branch falls back to the effective project default, not empty (regression: base_branch is a per-task OVERRIDE, not the resolved value)', async () => {
    const isolatedLane = makeSwimlane(ISOLATED_LANE_ID, { session_target: 'isolated' });
    const deps = makeDeps({
      manualPauseRecord: null,
      resumeRecord: undefined,
      taskFields: { base_branch: null, auto_command: '/code-review {{baseBranch}}' },
    });

    await runSpawn(isolatedLane, deps, true);

    // Not '/code-review' (empty) and not '/code-review ' (trailing space) -
    // the default from configManager.getEffectiveConfig().git.defaultBaseBranch.
    expect(resumePromptArg(deps.engine)).toBe('/code-review main');
    expect(deps.scheduleKeystrokes).not.toHaveBeenCalled();
  });

  it('ISOLATED + fresh: a {{attachments}} placeholder interpolates the paths from options.attachments.getPathsForTask (regression: attachments plumbing must reach resolveTaskTemplateVars)', async () => {
    // Verifies the AttachmentRepository option added to AgentSpawnOptions
    // actually threads through spawnAgent -> resolveAutoCommandVars ->
    // resolveTaskTemplateVars -> interpolateTaskTemplate, and is not silently
    // dropped (which would leave {{attachments}} resolving to []).
    const isolatedLane = makeSwimlane(ISOLATED_LANE_ID, { session_target: 'isolated' });
    const getPathsForTask = vi.fn(() => ['/mock/a.png', '/mock/b.png']);
    const deps = makeDeps({
      manualPauseRecord: null,
      resumeRecord: undefined,
      attachments: { getPathsForTask },
      taskFields: { auto_command: '/code-review {{attachments}}' },
    });

    await runSpawn(isolatedLane, deps, true);

    // getPathsForTask resolves attachmentPaths ({{attachments}} joins them on
    // newlines, see TASK_TEMPLATE_RESOLVERS.attachments in
    // task-template-resolvers.ts), called with the task's own id.
    expect(getPathsForTask).toHaveBeenCalledWith(TASK_ID);
    expect(resumePromptArg(deps.engine)).toBe('/code-review \n/mock/a.png\n/mock/b.png');
    expect(deps.scheduleKeystrokes).not.toHaveBeenCalled();
  });

  it('ISOLATED + fresh: a {{projectPath}} placeholder resolves options.projectPath, distinct from task.worktree_path (regression: resolveAutoCommandVars must not drop or swap this field)', async () => {
    // Coverage hole: task-template-vars-parity.test.ts pins the projectPath
    // RESOLVER against a hand-built context; task-template-vars-parity-style
    // call-site coverage exists for transition-engine.ts (transition-engine.test.ts)
    // and for task-move.ts's live-inject branch, but agent-spawn.ts's
    // resolveAutoCommandVars (line ~222: `projectPath: options.projectPath ?? null`)
    // had no test asserting the INTERPOLATED value. Every prior test in this
    // file that reaches resolveAutoCommandVars calls runSpawn without a
    // projectPath, so options.projectPath was always undefined and this field
    // was never exercised with a real value. The task's worktree_path is given
    // a value DISTINCT from options.projectPath so a regression that swapped
    // the two (or dropped the field, resolving '') could not pass vacuously.
    const isolatedLane = makeSwimlane(ISOLATED_LANE_ID, { session_target: 'isolated' });
    const deps = makeDeps({
      manualPauseRecord: null,
      resumeRecord: undefined,
      taskFields: {
        worktree_path: '/mock/worktrees/my-task',
        auto_command: '/code-review {{projectPath}}',
      },
    });

    await runSpawn(isolatedLane, deps, true, false, undefined, '/mock/main-project');

    // Red: swapping resolveAutoCommandVars' `projectPath: options.projectPath ?? null`
    // for `task.worktree_path`, or dropping the field entirely, makes this
    // '/code-review /mock/worktrees/my-task' or '/code-review' instead.
    expect(resumePromptArg(deps.engine)).toBe('/code-review /mock/main-project');
    expect(deps.scheduleKeystrokes).not.toHaveBeenCalled();
  });

  it('ISOLATED + fresh from To Do (task prompt present): auto_command follows the task prompt as a keystroke', async () => {
    const isolatedLane = makeSwimlane(ISOLATED_LANE_ID, {
      session_target: 'isolated',
      auto_command: '/code-review',
    });
    const deps = makeDeps({ manualPauseRecord: null, resumeRecord: undefined });

    // skipPromptTemplate=false: the task description owns the prompt slot, so the
    // auto_command must be injected afterward as a keystroke.
    await runSpawn(isolatedLane, deps, false);

    expect(resumePromptArg(deps.engine)).toBeUndefined();
    expect(deps.scheduleKeystrokes).toHaveBeenCalledTimes(1);
    expect(deps.scheduleKeystrokes).toHaveBeenCalledWith(
      TASK_ID,
      FRESH_PTY_SESSION_ID,
      [{ text: '/code-review', verify: 'submitted' }],
      expect.objectContaining({ freshlySpawned: true }),
    );
  });

  it('ISOLATED + resume: re-entering the isolated column resumes with the auto_command as the resume prompt, no keystroke', async () => {
    const isolatedLane = makeSwimlane(ISOLATED_LANE_ID, {
      session_target: 'isolated',
      auto_command: '/code-review',
    });
    const isolatedRecord = makeRecord({ id: 'rec-iso', isolated_swimlane_id: ISOLATED_LANE_ID, agent_session_id: 'agent-iso' });
    const deps = makeDeps({ manualPauseRecord: isolatedRecord, resumeRecord: isolatedRecord });

    await runSpawn(isolatedLane, deps, true);

    expect(resumePromptArg(deps.engine)).toBe('/code-review');
    expect(deps.scheduleKeystrokes).not.toHaveBeenCalled();
  });

  it('MAIN + resume: a resumable main session receives the auto_command as the resume prompt (unchanged)', async () => {
    const normalLane = makeSwimlane(EXEC_LANE_ID, { session_target: 'main', auto_command: '/standup' });
    const mainRecord = makeRecord({ id: 'rec-main', isolated_swimlane_id: null, agent_session_id: 'agent-main' });
    const deps = makeDeps({ manualPauseRecord: mainRecord, resumeRecord: mainRecord });

    await runSpawn(normalLane, deps, true);

    // Destination isolation is null (main) - the scoped lookup is asked for it.
    expect(deps.sessionRepo.getLatestForTaskByTypeAndIsolation)
      .toHaveBeenCalledWith(TASK_ID, 'claude_agent', null);
    expect(resumePromptArg(deps.engine)).toBe('/standup');
    expect(deps.scheduleKeystrokes).not.toHaveBeenCalled();
  });

  it('MAIN + fresh from To Do: auto_command injected as a keystroke after the task prompt (unchanged)', async () => {
    const normalLane = makeSwimlane(EXEC_LANE_ID, { session_target: 'main', auto_command: '/standup' });
    const deps = makeDeps({ manualPauseRecord: null, resumeRecord: undefined });

    await runSpawn(normalLane, deps, false);

    expect(resumePromptArg(deps.engine)).toBeUndefined();
    expect(deps.scheduleKeystrokes).toHaveBeenCalledTimes(1);
    expect(deps.scheduleKeystrokes).toHaveBeenCalledWith(
      TASK_ID,
      FRESH_PTY_SESSION_ID,
      [{ text: '/standup', verify: 'submitted' }],
      expect.objectContaining({ freshlySpawned: true }),
    );
  });
});

/**
 * Recovery move out of Done: spawnAgent is called with suppressAutoCommand=true
 * (handleTaskMove sets it when fromLane.role === 'done'). The destination
 * column's auto_command must NOT be delivered, by either path, so the restored
 * session resumes idle. A non-archived Done-out move (MCP move_task, legacy
 * rows) reaches this fallback; the drag-out-of-Done path is covered separately
 * in task-archive-handler.test.ts.
 */
describe('spawnAgent auto_command suppression on recovery move out of Done', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('resume-eligible destination: resumes with NO prompt and schedules no keystroke', async () => {
    const normalLane = makeSwimlane(EXEC_LANE_ID, { session_target: 'main', auto_command: '/merge-back' });
    const mainRecord = makeRecord({ id: 'rec-main', isolated_swimlane_id: null, agent_session_id: 'agent-main' });
    const deps = makeDeps({ manualPauseRecord: mainRecord, resumeRecord: mainRecord });

    // skipPromptTemplate=true (any non-To-Do source, which Done always is) +
    // suppressAutoCommand=true.
    await runSpawn(normalLane, deps, true, true);

    // The session still resumes (config/overrides apply), but with no prompt.
    expect(deps.engine.resumeSuspendedSession).toHaveBeenCalledTimes(1);
    expect(resumePromptArg(deps.engine)).toBeUndefined();
    expect(deps.scheduleKeystrokes).not.toHaveBeenCalled();
  });

  it('fresh-spawn outcome: no keystroke scheduled, session sits idle', async () => {
    const normalLane = makeSwimlane(EXEC_LANE_ID, { session_target: 'main', auto_command: '/merge-back' });
    // No resumable session -> the fallback spawns fresh. skipPromptTemplate=true
    // means the fresh session is promptless, and suppression keeps it that way.
    const deps = makeDeps({ manualPauseRecord: null, resumeRecord: undefined });

    await runSpawn(normalLane, deps, true, true);

    expect(resumePromptArg(deps.engine)).toBeUndefined();
    expect(deps.scheduleKeystrokes).not.toHaveBeenCalled();
  });
});

/**
 * Recovery move out of Done with the HANDOFF branch active.
 *
 * Scenario: a task's agent_override differs from the destination column's
 * agent (e.g. Done -> a Codex column), so resolveTargetAgent returns
 * isHandoff=true. The destination column also has handoff_context=true and
 * an auto_command. suppressAutoCommand must silence the auto_command at the
 * gated check on line 279 of agent-spawn.ts:
 *
 *   if (!options.suppressAutoCommand && toLane.auto_command?.trim()) {
 *     ...scheduleKeystrokes(...)
 *   }
 *
 * The existing recovery tests (describe block above) force isHandoff=false to
 * reach the normal fallback; these tests specifically exercise the handoff branch
 * (hasHandoffContext=true) to close the untested gap.
 *
 * Mock requirements to reach hasHandoffContext=true:
 *   - resolveTargetAgent returns isHandoff=true (overridden per-test via mockReturnValueOnce)
 *   - toLane.handoff_context !== false (set to true)
 *   - options.projectId is defined (passed to runSpawn)
 *   - sessionRepo.getLatestForTask returns non-null (manualPauseRecord set)
 * tasks.getById must return a task WITH session_id so the post-spawn gate
 * (currentTask?.session_id) is truthy and scheduleKeystrokes is reached.
 */
describe('spawnAgent auto_command suppression on recovery move out of Done (handoff branch)', () => {
  const PROJECT_ID = 'proj-handoff-test';

  beforeEach(() => {
    vi.clearAllMocks();
    // Point the default agentRegistry.get to null so locateSessionHistoryFile is
    // never called (the source-adapter branch gates on the returned object being
    // truthy). Without this, the mock returns { sessionType: 'claude_agent' }
    // which lacks locateSessionHistoryFile and would throw inside the try/catch,
    // continuing cleanly but logging a spurious error. Returning null is cleaner.
    vi.mocked(agentRegistry.get).mockReturnValue(null as never);
  });

  it('handoff branch + suppressAutoCommand=true: scheduleKeystrokes is NOT called', async () => {
    // This is the required gap assertion: handoff path taken, suppression active,
    // scheduleKeystrokes must be silent. Without the !options.suppressAutoCommand
    // guard on line 279 of agent-spawn.ts, this test fails.
    const codexLane = makeSwimlane('lane-codex', {
      session_target: 'main',
      auto_command: '/merge-back',
      handoff_context: true,
      agent_override: 'codex',
    });
    // manualPauseRecord non-null satisfies hasHandoffContext's getLatestForTask check.
    // taskFields: { session_id: FRESH_PTY_SESSION_ID } ensures the post-spawn
    // tasks.getById call returns a session-owning task (reaching the gate).
    const priorRecord = makeRecord({ id: 'rec-claude', isolated_swimlane_id: null, agent_session_id: 'claude-session-1' });
    const deps = makeDeps({
      manualPauseRecord: priorRecord,
      resumeRecord: undefined,
      taskFields: { session_id: FRESH_PTY_SESSION_ID },
    });

    // Override the module-level mock for this single call: isHandoff=true forces
    // the handoff branch. The default returns false, so existing tests are unaffected.
    vi.mocked(resolveTargetAgent).mockReturnValueOnce({ agent: 'codex', isHandoff: true });

    await runSpawn(codexLane, deps, true, true, PROJECT_ID);

    // The handoff spawn ran (resumeSuspendedSession was called with the target agent).
    expect(deps.engine.resumeSuspendedSession).toHaveBeenCalledTimes(1);
    // The auto_command must NOT have been injected.
    expect(deps.scheduleKeystrokes).not.toHaveBeenCalled();
  });

  it('handoff branch + suppressAutoCommand=false: scheduleKeystrokes IS called (positive companion)', async () => {
    // Positive companion: same handoff setup but without suppression, confirming
    // the gate works in both directions. Guards against accidentally removing it
    // and having the suppression test pass vacuously.
    const codexLane = makeSwimlane('lane-codex', {
      session_target: 'main',
      auto_command: '/merge-back',
      handoff_context: true,
      agent_override: 'codex',
    });
    const priorRecord = makeRecord({ id: 'rec-claude', isolated_swimlane_id: null, agent_session_id: 'claude-session-1' });
    const deps = makeDeps({
      manualPauseRecord: priorRecord,
      resumeRecord: undefined,
      taskFields: { session_id: FRESH_PTY_SESSION_ID },
    });

    vi.mocked(resolveTargetAgent).mockReturnValueOnce({ agent: 'codex', isHandoff: true });

    // suppressAutoCommand=false (default): the auto_command must be scheduled.
    await runSpawn(codexLane, deps, true, false, PROJECT_ID);

    expect(deps.engine.resumeSuspendedSession).toHaveBeenCalledTimes(1);
    expect(deps.scheduleKeystrokes).toHaveBeenCalledTimes(1);
    expect(deps.scheduleKeystrokes).toHaveBeenCalledWith(
      TASK_ID,
      FRESH_PTY_SESSION_ID,
      [{ text: '/merge-back', verify: 'submitted' }],
      expect.objectContaining({ freshlySpawned: true }),
    );
  });
});

/** The spawn overrides are the 8th positional arg of resumeSuspendedSession. */
function spawnOverridesArg(engine: ReturnType<typeof makeDeps>['engine']): { carriedMessageJoinsTemplate?: boolean } | undefined {
  return engine.resumeSuspendedSession.mock.calls[0]?.[7] as { carriedMessageJoinsTemplate?: boolean } | undefined;
}

/**
 * A fresh spawn whose prompt slot holds the task template (#1138). A Design
 * column's contract, 1,139 characters on one line, went out after the spawn as a
 * paste that waited out the agent's whole 26-minute first turn, so that turn ran
 * without it. An `immediate` message that is not a slash command now joins the
 * opening after the template: `spawnAgent` hands it to the engine as the carried
 * message with `carriedMessageJoinsTemplate`, and sends nothing after the spawn.
 */
describe('spawnAgent: an immediate column message follows the task template in the opening', () => {
  const CONTRACT = `Design phase. ${'Draw the design canvas and end each turn with the sign-off line. '.repeat(18)}`;
  const SHORT_PROSE = 'Run the tests before you finish.';

  async function settle(): Promise<void> {
    for (let tick = 0; tick < 10; tick++) await Promise.resolve();
  }

  beforeEach(() => {
    vi.clearAllMocks();
    turnWaits.length = 0;
    vi.mocked(claimHeldMessages).mockReturnValue(null);
  });

  it.each([
    { label: 'over the paste threshold', message: CONTRACT },
    { label: 'short prose', message: SHORT_PROSE },
  ])('MAIN + fresh from To Do: a message $label rides the opening and is not sent again', async ({ message }) => {
    expect(CONTRACT.length).toBeGreaterThan(1000);
    const normalLane = makeSwimlane(EXEC_LANE_ID, { session_target: 'main', auto_command: message });
    const deps = makeDeps({ manualPauseRecord: null, resumeRecord: undefined });

    await runSpawn(normalLane, deps, false);
    await settle();

    expect(resumePromptArg(deps.engine)).toBe(message);
    expect(spawnOverridesArg(deps.engine)?.carriedMessageJoinsTemplate).toBe(true);
    // Red before the fix: the long one waited on the first turn for its paste,
    // and the short one was typed into that turn.
    expect(turnWaits).toHaveLength(0);
    expect(deps.scheduleKeystrokes).not.toHaveBeenCalled();
    expect(deps.submitContent).not.toHaveBeenCalled();
  });

  it('a column that always starts fresh lets the message follow the template its spawn will run', async () => {
    const freshLane = makeSwimlane(EXEC_LANE_ID, { session_spawn_strategy: 'always_spawn_new', auto_command: SHORT_PROSE });
    const mainRecord = makeRecord({ id: 'rec-main', isolated_swimlane_id: null, agent_session_id: 'agent-main' });
    const deps = makeDeps({ manualPauseRecord: mainRecord, resumeRecord: mainRecord });

    await runSpawn(freshLane, deps, false);

    expect(resumePromptArg(deps.engine)).toBe(SHORT_PROSE);
    expect(spawnOverridesArg(deps.engine)?.carriedMessageJoinsTemplate).toBe(true);
    expect(deps.scheduleKeystrokes).not.toHaveBeenCalled();
  });

  it('a slash command never follows the template: it runs only as a prompt\'s first word', async () => {
    const normalLane = makeSwimlane(EXEC_LANE_ID, { session_target: 'main', auto_command: '/standup' });
    const deps = makeDeps({ manualPauseRecord: null, resumeRecord: undefined });

    await runSpawn(normalLane, deps, false);

    expect(resumePromptArg(deps.engine)).toBeUndefined();
    expect(spawnOverridesArg(deps.engine)?.carriedMessageJoinsTemplate).toBe(false);
    expect(deps.scheduleKeystrokes).toHaveBeenCalledTimes(1);
  });

  it('a task command that is a slash command keeps the row out of the opening too', async () => {
    const normalLane = makeSwimlane(EXEC_LANE_ID, { session_target: 'main', auto_command: SHORT_PROSE });
    const deps = makeDeps({ manualPauseRecord: null, resumeRecord: undefined, taskFields: { auto_command: '/task-command' } });

    await runSpawn(normalLane, deps, false);

    // The task's command replaces the row's message, and that is what is judged.
    expect(resumePromptArg(deps.engine)).toBeUndefined();
    expect(deps.scheduleKeystrokes).toHaveBeenCalledWith(
      TASK_ID,
      FRESH_PTY_SESSION_ID,
      [{ text: '/task-command', verify: 'submitted' }],
      expect.objectContaining({ freshlySpawned: true }),
    );
  });

  it('a deferred message waits for the template\'s turn, as before', async () => {
    const normalLane = makeSwimlane(EXEC_LANE_ID, { session_target: 'main', auto_command: CONTRACT });
    columnMessageModes.set(EXEC_LANE_ID, 'deferred');
    const deps = makeDeps({ manualPauseRecord: null, resumeRecord: undefined });

    await runSpawn(normalLane, deps, false);
    await settle();

    expect(resumePromptArg(deps.engine)).toBeUndefined();
    expect(turnWaits.map((wait) => wait.sessionId)).toEqual([FRESH_PTY_SESSION_ID]);
    turnWaits[0].resolve('completed');
    await settle();
    expect(deps.submitContent).toHaveBeenCalledWith(FRESH_PTY_SESSION_ID, CONTRACT, expect.anything());
  });

  it('a message the engine could not fit in the opening goes out after the spawn, once', async () => {
    const normalLane = makeSwimlane(EXEC_LANE_ID, { session_target: 'main', auto_command: CONTRACT });
    const deps = makeDeps({ manualPauseRecord: null, resumeRecord: undefined });
    deps.engine.resumeSuspendedSession.mockImplementationOnce(async () => {
      deps.tasks.getById.mockImplementation(() => makeTask({ session_id: FRESH_PTY_SESSION_ID }));
      return { startOver: null, recapOnly: false, unsentPrompt: CONTRACT };
    });

    await runSpawn(normalLane, deps, false);
    await settle();

    expect(turnWaits.map((wait) => wait.sessionId)).toEqual([FRESH_PTY_SESSION_ID]);
    turnWaits[0].resolve('completed');
    await settle();
    expect(deps.submitContent).toHaveBeenCalledTimes(1);
    expect(deps.submitContent).toHaveBeenCalledWith(FRESH_PTY_SESSION_ID, CONTRACT, expect.anything());
  });

  it('held messages follow the column\'s message in the opening, and settle with it', async () => {
    const claim = {
      projectId: 'project-held',
      taskId: TASK_ID,
      ids: ['held-1'],
      text: '1. Check the migration.',
      commit: vi.fn<(sessionId: string) => void>(),
      fail: vi.fn<(reason: string) => void>(),
      release: vi.fn<(options?: { flush?: boolean }) => void>(),
      isSettled: vi.fn(() => false),
    } satisfies HeldClaim;
    vi.mocked(claimHeldMessages).mockReturnValueOnce(claim);
    const normalLane = makeSwimlane(EXEC_LANE_ID, { session_target: 'main', auto_command: SHORT_PROSE });
    const deps = makeDeps({ manualPauseRecord: null, resumeRecord: undefined });

    await runSpawn(normalLane, deps, false, false, 'project-held');
    await settle();

    expect(resumePromptArg(deps.engine)).toBe(`${SHORT_PROSE}\n\n${claim.text}`);
    // Not typed again, not released back on hold, and delivered once the session runs.
    expect(deps.scheduleKeystrokes).not.toHaveBeenCalled();
    expect(deps.submitContent).not.toHaveBeenCalled();
    expect(claim.release).not.toHaveBeenCalled();
    expect(claim.commit).toHaveBeenCalledWith(FRESH_PTY_SESSION_ID);
  });
});

/**
 * A column message with line breaks on the cold spawn path, where it cannot
 * ride the opening (a `deferred` row, or the engine had no room for it).
 *
 * Keystrokes flatten line breaks to spaces, so a multi-line message is pasted
 * instead. A freshly spawned agent's TUI is not ready at once, so the paste
 * waits for the agent's first turn to end, whatever the row's mode. The prompt
 * slot is untouched: when the spawn takes the message as its opening prompt,
 * nothing is typed or pasted after it.
 */
describe('spawnAgent: a multi-line column message is pasted after the first turn', () => {
  const MULTI_LINE = 'Review the diff.\nList every finding.\nThen fix them.';

  /** Let the background paste's awaits run. */
  async function settle(): Promise<void> {
    for (let tick = 0; tick < 10; tick++) await Promise.resolve();
  }

  beforeEach(() => {
    vi.clearAllMocks();
    turnWaits.length = 0;
  });

  it('MAIN + fresh from To Do, deferred: pastes the message once the first turn ends, never as keystrokes', async () => {
    const normalLane = makeSwimlane(EXEC_LANE_ID, { session_target: 'main', auto_command: MULTI_LINE });
    columnMessageModes.set(EXEC_LANE_ID, 'deferred');
    const deps = makeDeps({ manualPauseRecord: null, resumeRecord: undefined });

    await runSpawn(normalLane, deps, false);

    // Red: scheduling the message as keystrokes, as before, lands here.
    expect(deps.scheduleKeystrokes).not.toHaveBeenCalled();
    await settle();
    expect(turnWaits.map((wait) => wait.sessionId)).toEqual([FRESH_PTY_SESSION_ID]);
    expect(deps.submitContent).not.toHaveBeenCalled();

    turnWaits[0].resolve('completed');
    await settle();
    expect(deps.submitContent).toHaveBeenCalledWith(FRESH_PTY_SESSION_ID, MULTI_LINE, expect.anything());
  });

  it('ISOLATED + fresh, no task prompt: the message still rides the spawn prompt slot, and is not pasted again', async () => {
    const isolatedLane = makeSwimlane(ISOLATED_LANE_ID, { session_target: 'isolated', auto_command: MULTI_LINE });
    const deps = makeDeps({ manualPauseRecord: null, resumeRecord: undefined });

    await runSpawn(isolatedLane, deps, true);
    await settle();

    expect(resumePromptArg(deps.engine)).toBe(MULTI_LINE);
    expect(deps.scheduleKeystrokes).not.toHaveBeenCalled();
    expect(turnWaits).toHaveLength(0);
    expect(deps.submitContent).not.toHaveBeenCalled();
  });

  it('handoff branch: an immediate destination message rides the new agent\'s opening, and is not pasted', async () => {
    vi.mocked(agentRegistry.get).mockReturnValue(null as never);
    const codexLane = makeSwimlane('lane-codex', {
      session_target: 'main',
      auto_command: MULTI_LINE,
      handoff_context: true,
      agent_override: 'codex',
    });
    const priorRecord = makeRecord({ id: 'rec-claude', isolated_swimlane_id: null, agent_session_id: 'claude-session-1' });
    const deps = makeDeps({
      manualPauseRecord: priorRecord,
      resumeRecord: undefined,
      taskFields: { session_id: FRESH_PTY_SESSION_ID },
    });
    vi.mocked(resolveTargetAgent).mockReturnValueOnce({ agent: 'codex', isHandoff: true });

    await runSpawn(codexLane, deps, true, false, 'proj-handoff-test');
    await settle();

    // Red before #1138: it waited out the new agent's first turn for its paste.
    expect(resumePromptArg(deps.engine)).toBe(MULTI_LINE);
    expect(spawnOverridesArg(deps.engine)?.carriedMessageJoinsTemplate).toBe(true);
    expect(turnWaits).toHaveLength(0);
    expect(deps.submitContent).not.toHaveBeenCalled();
    expect(deps.scheduleKeystrokes).not.toHaveBeenCalled();
  });

  it('handoff branch: pastes a deferred destination message once the new agent finishes its first turn', async () => {
    vi.mocked(agentRegistry.get).mockReturnValue(null as never);
    const codexLane = makeSwimlane('lane-codex', {
      session_target: 'main',
      auto_command: MULTI_LINE,
      handoff_context: true,
      agent_override: 'codex',
    });
    columnMessageModes.set('lane-codex', 'deferred');
    const priorRecord = makeRecord({ id: 'rec-claude', isolated_swimlane_id: null, agent_session_id: 'claude-session-1' });
    const deps = makeDeps({
      manualPauseRecord: priorRecord,
      resumeRecord: undefined,
      taskFields: { session_id: FRESH_PTY_SESSION_ID },
    });
    vi.mocked(resolveTargetAgent).mockReturnValueOnce({ agent: 'codex', isHandoff: true });

    await runSpawn(codexLane, deps, true, false, 'proj-handoff-test');

    // Red: the handoff's own keystroke scheduling lands here.
    expect(deps.scheduleKeystrokes).not.toHaveBeenCalled();
    await settle();
    expect(turnWaits.map((wait) => wait.sessionId)).toEqual([FRESH_PTY_SESSION_ID]);

    turnWaits[0].resolve('completed');
    await settle();
    expect(deps.submitContent).toHaveBeenCalledWith(FRESH_PTY_SESSION_ID, MULTI_LINE, expect.anything());
  });
});

/**
 * The cross-agent handoff delivers the destination column's message after the
 * new agent starts, and it runs no enter group, so nothing on that path can
 * check a row's Condition or Frequency limit. Delivering a guarded row would
 * skip both, so the handoff leaves it unsent. A task's own command is a
 * different tier with no row behind it, and still goes out.
 */
describe('spawnAgent handoff branch: a column message with a Condition or a Frequency limit', () => {
  const PROJECT_ID = 'proj-handoff-guard';
  const MULTI_LINE = 'Review the diff.\nList every finding.';

  /** Let a background delivery's awaits run before asserting nothing happened. */
  async function settle(): Promise<void> {
    for (let tick = 0; tick < 10; tick++) await Promise.resolve();
  }

  /** A codex destination column with the given message, and the guard its row carries. */
  function makeHandoffLane(message: string, guard?: MessageGuard): Swimlane {
    const lane = makeSwimlane('lane-codex', {
      session_target: 'main',
      auto_command: message,
      handoff_context: true,
      agent_override: 'codex',
    });
    if (guard) columnMessageGuards.set(lane.id, guard);
    return lane;
  }

  function makeHandoffDeps(taskFields: Partial<Task> = {}) {
    return makeDeps({
      // Non-null satisfies hasHandoffContext's getLatestForTask check.
      manualPauseRecord: makeRecord({ id: 'rec-claude', isolated_swimlane_id: null, agent_session_id: 'claude-session-1' }),
      resumeRecord: undefined,
      taskFields: { session_id: FRESH_PTY_SESSION_ID, ...taskFields },
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    turnWaits.length = 0;
    vi.mocked(agentRegistry.get).mockReturnValue(null as never);
  });

  const GUARDED_CASES: Array<{ label: string; message: string; guard: MessageGuard }> = [
    { label: 'a Condition', message: '/merge-back', guard: { condition: 'The PR is ready to merge.', max_runs: null } },
    { label: 'a Frequency limit', message: '/merge-back', guard: { condition: null, max_runs: 1 } },
    { label: 'a Frequency limit of zero', message: '/merge-back', guard: { condition: null, max_runs: 0 } },
    { label: 'a Condition, with line breaks', message: MULTI_LINE, guard: { condition: 'The PR is ready to merge.', max_runs: null } },
  ];

  it.each(GUARDED_CASES)('delivers nothing for a first row with $label', async ({ message, guard }) => {
    const deps = makeHandoffDeps();
    vi.mocked(resolveTargetAgent).mockReturnValueOnce({ agent: 'codex', isHandoff: true });

    await runSpawn(makeHandoffLane(message, guard), deps, true, false, PROJECT_ID);
    await settle();

    // The handoff did run: the new agent was started.
    expect(deps.engine.resumeSuspendedSession).toHaveBeenCalledTimes(1);
    // Red before the fix: the guarded message went out as keystrokes (or, with
    // line breaks, as a paste waiting on the first turn), skipping both checks.
    expect(deps.scheduleKeystrokes).not.toHaveBeenCalled();
    expect(turnWaits).toHaveLength(0);
    expect(deps.submitContent).not.toHaveBeenCalled();
    // Nor does it ride the new agent's opening (#1138), which would skip both
    // checks just the same. A multi-line message is not a slash command, so it
    // is the case that would join the opening if the guard were not read first.
    const resumeArguments = vi.mocked(deps.engine.resumeSuspendedSession).mock.calls[0];
    expect(resumeArguments[3]).toBeUndefined();
    expect(resumeArguments[7]).toEqual(expect.objectContaining({ carriedMessageJoinsTemplate: false }));
  });

  const UNGUARDED_CASES: Array<{ label: string; guard?: MessageGuard }> = [
    { label: 'no Condition and no Frequency limit' },
    { label: 'a blank Condition and a null Frequency limit', guard: { condition: '   ', max_runs: null } },
  ];

  it.each(UNGUARDED_CASES)('still delivers a first row with $label', async ({ guard }) => {
    const deps = makeHandoffDeps();
    vi.mocked(resolveTargetAgent).mockReturnValueOnce({ agent: 'codex', isHandoff: true });

    await runSpawn(makeHandoffLane('/merge-back', guard), deps, true, false, PROJECT_ID);

    expect(deps.engine.resumeSuspendedSession).toHaveBeenCalledTimes(1);
    expect(deps.scheduleKeystrokes).toHaveBeenCalledTimes(1);
    expect(deps.scheduleKeystrokes).toHaveBeenCalledWith(
      TASK_ID,
      FRESH_PTY_SESSION_ID,
      [{ text: '/merge-back', verify: 'submitted' }],
      expect.objectContaining({ freshlySpawned: true }),
    );
  });

  it('still delivers the task\'s own auto_command when the column\'s first row is guarded', async () => {
    const deps = makeHandoffDeps({ auto_command: '/task-command' });
    vi.mocked(resolveTargetAgent).mockReturnValueOnce({ agent: 'codex', isHandoff: true });

    await runSpawn(
      makeHandoffLane('/merge-back', { condition: 'The PR is ready to merge.', max_runs: 1 }),
      deps,
      true,
      false,
      PROJECT_ID,
    );

    // The task's command has no row behind it and nothing to check, so it goes
    // out; the column's guarded message does not ride along with it.
    expect(deps.scheduleKeystrokes).toHaveBeenCalledTimes(1);
    expect(deps.scheduleKeystrokes).toHaveBeenCalledWith(
      TASK_ID,
      FRESH_PTY_SESSION_ID,
      [{ text: '/task-command', verify: 'submitted' }],
      expect.objectContaining({ freshlySpawned: true }),
    );
  });
});

/**
 * A handoff tells the new agent it can read the prior session over MCP
 * (`kangentic_get_session_history`) only when its adapter reaches Kangentic's MCP
 * server at all: `kangenticMcp` declared, of either kind. The flag was Claude's
 * alone before, so a Codex or Gemini agent that could call the tool was never
 * told. The source is Claude with a session file in every case below and the
 * target is never Claude, so only the target adapter decides. The real prompt
 * text is built (the mock forwards to the real builder for these cases), so the
 * line is checked in the prefix the engine receives.
 */
describe('spawnAgent handoff branch: telling the new agent it can read the prior session over MCP', () => {
  const PROJECT_ID = 'proj-handoff-mcp';
  const SOURCE_SESSION_FILE = '/mock/claude-session.jsonl';
  const MCP_TOOL_LINE = 'kangentic_get_session_history';

  /** The prefix is the 7th argument of resumeSuspendedSession, after the target agent. */
  function handoffPrefixArg(engine: ReturnType<typeof makeDeps>['engine']): unknown {
    return engine.resumeSuspendedSession.mock.calls[0]?.[6];
  }

  /**
   * Run a Claude -> `targetAgent` handoff whose registry knows Claude (with a
   * session file) and the given target adapter. The column has no message, so
   * nothing is delivered after the spawn and only the prefix is under test.
   */
  async function handOffTo(targetAgent: string, targetAdapter: Record<string, unknown>) {
    const adapters: Record<string, Record<string, unknown>> = {
      claude: { sessionType: 'claude_agent', locateSessionHistoryFile: vi.fn(async () => SOURCE_SESSION_FILE) },
      [targetAgent]: { sessionType: `${targetAgent}_agent`, ...targetAdapter },
    };
    vi.mocked(agentRegistry.get).mockImplementation(((name: string) => adapters[name] ?? null) as never);
    const actual = await vi.importActual<typeof import('../../src/main/agent/handoff/session-history-reference')>(
      '../../src/main/agent/handoff/session-history-reference',
    );
    vi.mocked(buildSessionHistoryReference).mockImplementationOnce(actual.buildSessionHistoryReference);

    const lane = makeSwimlane('lane-target', { session_target: 'main', handoff_context: true, agent_override: targetAgent });
    const deps = makeDeps({
      manualPauseRecord: makeRecord({ id: 'rec-claude', isolated_swimlane_id: null, agent_session_id: 'claude-session-1' }),
      resumeRecord: undefined,
      taskFields: { session_id: FRESH_PTY_SESSION_ID },
    });
    vi.mocked(resolveTargetAgent).mockReturnValueOnce({ agent: targetAgent, isHandoff: true });

    await runSpawn(lane, deps, true, false, PROJECT_ID);
    expect(deps.engine.resumeSuspendedSession).toHaveBeenCalledTimes(1);
    return deps;
  }

  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    // Leave the registry as the earlier handoff blocks do: nothing registered.
    vi.mocked(agentRegistry.get).mockReturnValue(null as never);
  });

  it.each([
    { targetAgent: 'codex', kangenticMcp: 'per-session' },
    { targetAgent: 'gemini', kangenticMcp: 'shared-folder' },
  ])('a $targetAgent target declaring $kangenticMcp MCP is told it can read the prior session', async ({ targetAgent, kangenticMcp }) => {
    const deps = await handOffTo(targetAgent, { kangenticMcp });

    expect(buildSessionHistoryReference).toHaveBeenCalledWith({
      sourceAgent: 'claude',
      sessionFilePath: SOURCE_SESSION_FILE,
      targetHasMcpAccess: true,
    });
    // Red: tying the flag to Claude (as it was), or to one kind of MCP wiring,
    // leaves this false for a target that is not Claude.
    expect(handoffPrefixArg(deps.engine)).toContain(MCP_TOOL_LINE);
  });

  // The handoff's prompt is the target's first turn, so tools that arrive after it are no help.
  it.each([
    { label: 'that declares no Kangentic MCP access', targetAgent: 'aider', targetAdapter: {} },
    { label: 'whose first turn has no MCP tools', targetAgent: 'antigravity', targetAdapter: { kangenticMcp: 'per-session', kangenticMcpMissesFirstTurn: true } },
  ])('a target $label gets the session file but no mention of the tool', async ({ targetAgent, targetAdapter }) => {
    const deps = await handOffTo(targetAgent, targetAdapter);

    expect(buildSessionHistoryReference).toHaveBeenCalledWith({
      sourceAgent: 'claude',
      sessionFilePath: SOURCE_SESSION_FILE,
      targetHasMcpAccess: false,
    });
    const prefix = handoffPrefixArg(deps.engine);
    expect(prefix).toContain(SOURCE_SESSION_FILE);
    // Red: a flag that is true for every target points an agent with no Kangentic
    // tools at one it cannot call.
    expect(prefix).not.toContain(MCP_TOOL_LINE);
  });

  it('locates the source session file through the transcript path its agent reported', async () => {
    // A resumed conversation can sit outside the folder the cwd maps to; the
    // path on the row is how the source adapter follows it.
    const reportedPath = '/mock/home/.claude/projects/-mock-project/claude-session-1.jsonl';
    const locateSessionHistoryFile = vi.fn(async () => SOURCE_SESSION_FILE);
    const adapters: Record<string, Record<string, unknown>> = {
      claude: { sessionType: 'claude_agent', locateSessionHistoryFile },
      codex: { sessionType: 'codex_agent', kangenticMcp: 'per-session' },
    };
    vi.mocked(agentRegistry.get).mockImplementation(((name: string) => adapters[name] ?? null) as never);

    const lane = makeSwimlane('lane-target', { session_target: 'main', handoff_context: true, agent_override: 'codex' });
    const deps = makeDeps({
      manualPauseRecord: makeRecord({
        id: 'rec-claude',
        isolated_swimlane_id: null,
        agent_session_id: 'claude-session-1',
        cwd: '/mock/project',
        transcript_path: reportedPath,
      }),
      resumeRecord: undefined,
      taskFields: { session_id: FRESH_PTY_SESSION_ID },
    });
    vi.mocked(resolveTargetAgent).mockReturnValueOnce({ agent: 'codex', isHandoff: true });

    await runSpawn(lane, deps, true, false, PROJECT_ID);

    // Red: dropping the row's path leaves the fourth argument undefined.
    expect(locateSessionHistoryFile).toHaveBeenCalledWith('claude-session-1', '/mock/project', null, reportedPath);
  });
});

/**
 * The column's built-in "Send first message" row (#965): what a task's first
 * agent in the column opens on. Off, the column's own first message takes the
 * opening, a slash command included, which is how a board makes `/opsx-apply`
 * the first word an agent reads. Reworded, it replaces the task template, and
 * nothing joins a first message that is a slash command.
 */
describe('spawnAgent: the column\'s first message', () => {
  async function settle(): Promise<void> {
    for (let tick = 0; tick < 10; tick++) await Promise.resolve();
  }

  const skipArg = (engine: ReturnType<typeof makeDeps>['engine']): unknown => engine.resumeSuspendedSession.mock.calls[0]?.[2];
  const firstMessageArg = (engine: ReturnType<typeof makeDeps>['engine']): unknown => (
    (engine.resumeSuspendedSession.mock.calls[0]?.[7] as { firstMessage?: string } | undefined)?.firstMessage
  );

  beforeEach(() => {
    vi.clearAllMocks();
    turnWaits.length = 0;
    vi.mocked(claimHeldMessages).mockReturnValue(null);
  });

  it('an untouched column opens a first agent on the default task template', async () => {
    const lane = makeSwimlane(EXEC_LANE_ID, { session_target: 'main' });
    const deps = makeDeps({ manualPauseRecord: null, resumeRecord: undefined });

    await runSpawn(lane, deps, false);

    expect(skipArg(deps.engine)).toBe(false);
    expect(firstMessageArg(deps.engine)).toBe('{{task_xml}}{{workflow_xml}}{{attachments}}');
  });

  // Red trigger: keep skipPromptTemplate as the only gate and the slash row
  // arrives after a turn spent on the task template.
  it('off, the column\'s immediate slash command is the whole opening', async () => {
    const lane = makeSwimlane(EXEC_LANE_ID, { session_target: 'main', auto_command: '/opsx-apply {{title}}', first_message_enabled: false });
    const deps = makeDeps({ manualPauseRecord: null, resumeRecord: undefined });

    await runSpawn(lane, deps, false);
    await settle();

    expect(skipArg(deps.engine)).toBe(true);
    expect(String(resumePromptArg(deps.engine))).toMatch(/^\/opsx-apply /);
    expect(deps.scheduleKeystrokes).not.toHaveBeenCalled();
  });

  it('reworded, the column\'s message replaces the task template', async () => {
    const lane = makeSwimlane(EXEC_LANE_ID, { session_target: 'main', first_message: '/opsx-apply {{title}}' });
    const deps = makeDeps({ manualPauseRecord: null, resumeRecord: undefined });

    await runSpawn(lane, deps, false);

    expect(skipArg(deps.engine)).toBe(false);
    expect(firstMessageArg(deps.engine)).toBe('/opsx-apply {{title}}');
  });

  // Red trigger: let an immediate message follow a slash first message and it
  // becomes the command's arguments.
  it('nothing joins a reworded first message that is a slash command', async () => {
    const lane = makeSwimlane(EXEC_LANE_ID, {
      session_target: 'main',
      first_message: '/opsx-apply {{title}}',
      auto_command: 'Run the tests before you finish.',
    });
    const deps = makeDeps({ manualPauseRecord: null, resumeRecord: undefined });

    await runSpawn(lane, deps, false);
    await settle();

    expect(resumePromptArg(deps.engine)).toBeUndefined();
    expect(spawnOverridesArg(deps.engine)?.carriedMessageJoinsTemplate).toBe(false);
  });

  it('a start that is not a first agent sends no first message, reworded or not', async () => {
    const lane = makeSwimlane(EXEC_LANE_ID, { session_target: 'main', first_message: '/opsx-apply {{title}}' });
    const deps = makeDeps({ manualPauseRecord: null, resumeRecord: undefined });

    await runSpawn(lane, deps, true);

    expect(skipArg(deps.engine)).toBe(true);
    expect(firstMessageArg(deps.engine)).toBeUndefined();
  });

  // #1303 (GitHub #1068): the built-in row's Condition. A task it misses opens
  // as if the row were off, so the column's message takes the opening.
  describe('with a Condition', () => {
    const NOT_BUG: AutomationTaskFilter = { priorities: { with: [], without: [] }, labels: { with: [], without: ['bug'] } };

    // Red trigger: read only `first_message_enabled` and a bug task opens on the
    // task template, with /fix-bug after it as a second turn.
    it('stands aside for a task its Task lines miss, so the column\'s slash command is the whole opening', async () => {
      const lane = makeSwimlane(EXEC_LANE_ID, { session_target: 'main', auto_command: '/fix-bug {{title}}', first_message_filter: NOT_BUG });
      const deps = makeDeps({ manualPauseRecord: null, resumeRecord: undefined, taskFields: { labels: ['bug'] } });

      await runSpawn(lane, deps, false);
      await settle();

      expect(skipArg(deps.engine)).toBe(true);
      expect(firstMessageArg(deps.engine)).toBeUndefined();
      expect(String(resumePromptArg(deps.engine))).toMatch(/^\/fix-bug /);
    });

    it('opens on the template for a task its Task lines match', async () => {
      const lane = makeSwimlane(EXEC_LANE_ID, { session_target: 'main', first_message_filter: NOT_BUG });
      const deps = makeDeps({ manualPauseRecord: null, resumeRecord: undefined, taskFields: { labels: ['docs'] } });

      await runSpawn(lane, deps, false);

      expect(skipArg(deps.engine)).toBe(false);
      expect(firstMessageArg(deps.engine)).toBe('{{task_xml}}{{workflow_xml}}{{attachments}}');
    });

    // Red trigger: keep the handoff reading a row's Task lines as a guard and a
    // bug task handed to another agent opens on nothing at all.
    it('on a handoff, hands the opening to the column row whose Task lines match the task', async () => {
      const lane = makeSwimlane('lane-codex', {
        session_target: 'main',
        auto_command: '/fix-bug',
        handoff_context: true,
        agent_override: 'codex',
        first_message_filter: NOT_BUG,
      });
      columnMessageGuards.set(lane.id, { condition: null, max_runs: null, filter: { priorities: { with: [], without: [] }, labels: { with: ['bug'], without: [] } } });
      const deps = makeDeps({
        manualPauseRecord: makeRecord({ id: 'rec-claude', isolated_swimlane_id: null, agent_session_id: 'claude-session-1' }),
        resumeRecord: undefined,
        taskFields: { session_id: FRESH_PTY_SESSION_ID, labels: ['bug'] },
      });
      vi.mocked(agentRegistry.get).mockReturnValue(null as never);
      vi.mocked(resolveTargetAgent).mockReturnValueOnce({ agent: 'codex', isHandoff: true });

      await runSpawn(lane, deps, false, false, 'proj-handoff-first-message');
      await settle();

      expect(deps.engine.resumeSuspendedSession).toHaveBeenCalledTimes(1);
      expect(skipArg(deps.engine)).toBe(true);
      const delivered = [
        String(resumePromptArg(deps.engine) ?? ''),
        ...vi.mocked(deps.scheduleKeystrokes).mock.calls.map((call) => JSON.stringify(call[2])),
      ].join('\n');
      expect(delivered).toContain('/fix-bug');
    });

    describe('with an Evaluation', () => {
      const EVALUATION = 'The task is small';

      // Red trigger: drop `joinCondition` from the executeTransition call and
      // the Evaluation is never asked by the group, so a no is never heard.
      it('rides the enter group: a no from its call stands the first message aside, so the column\'s slash command opens', async () => {
        const lane = makeSwimlane(EXEC_LANE_ID, { session_target: 'main', auto_command: '/fix-bug {{title}}', first_message_condition: EVALUATION });
        const deps = makeDeps({ manualPauseRecord: null, resumeRecord: undefined, joinedAnswer: { met: false, reason: 'Large.' } });

        await runSpawn(lane, deps, false);
        await settle();

        const runOptions = deps.engine.executeTransition.mock.calls[0]?.[3] as { joinCondition?: { row: { condition: string | null } } };
        expect(runOptions.joinCondition?.row.condition).toBe(EVALUATION);
        expect(deps.engine.checkRowConditions).not.toHaveBeenCalled();
        expect(skipArg(deps.engine)).toBe(true);
        expect(firstMessageArg(deps.engine)).toBeUndefined();
        expect(String(resumePromptArg(deps.engine))).toMatch(/^\/fix-bug /);
      });

      it('rides the enter group: a yes from its call opens on the template, with no second call', async () => {
        const lane = makeSwimlane(EXEC_LANE_ID, { session_target: 'main', auto_command: '/fix-bug {{title}}', first_message_condition: EVALUATION });
        const deps = makeDeps({ manualPauseRecord: null, resumeRecord: undefined, joinedAnswer: { met: true, reason: 'Small.' } });

        await runSpawn(lane, deps, false);
        await settle();

        expect(deps.engine.checkRowConditions).not.toHaveBeenCalled();
        expect(skipArg(deps.engine)).toBe(false);
        expect(firstMessageArg(deps.engine)).toBe('{{task_xml}}{{workflow_xml}}{{attachments}}');
      });

      it('asks alone when the enter group never carried it, and a no stands the first message aside', async () => {
        // No message row: the group runs nothing and never hands an answer back.
        const lane = makeSwimlane(EXEC_LANE_ID, { session_target: 'main', first_message_condition: EVALUATION });
        const deps = makeDeps({ manualPauseRecord: null, resumeRecord: undefined, aloneAnswer: { met: false, reason: 'Large.' } });

        await runSpawn(lane, deps, false);
        await settle();

        expect(deps.engine.checkRowConditions).toHaveBeenCalledTimes(1);
        const askedRows = deps.engine.checkRowConditions.mock.calls[0][3];
        expect(askedRows.map((row) => row.id)).toEqual([`first-message:${EXEC_LANE_ID}`]);
        expect(skipArg(deps.engine)).toBe(true);
        expect(firstMessageArg(deps.engine)).toBeUndefined();
      });

      it('asks alone for a start that is not a first agent: no call, no first message', async () => {
        const lane = makeSwimlane(EXEC_LANE_ID, { session_target: 'main', first_message_condition: EVALUATION });
        const deps = makeDeps({ manualPauseRecord: null, resumeRecord: undefined, aloneAnswer: { met: true, reason: null } });

        await runSpawn(lane, deps, true);

        expect(deps.engine.checkRowConditions).not.toHaveBeenCalled();
        expect(firstMessageArg(deps.engine)).toBeUndefined();
      });

      // Red trigger: drop the `throwIfAborted()` after `resolve()` and the spawn
      // goes on with no first message, for a move that was superseded.
      it('an abort that lands while it is asked alone throws an abort error and spawns nothing', async () => {
        const controller = new AbortController();
        const lane = makeSwimlane(EXEC_LANE_ID, { session_target: 'main', first_message_condition: EVALUATION });
        const deps = makeDeps({
          manualPauseRecord: null,
          resumeRecord: undefined,
          aloneAnswer: () => {
            controller.abort();
            return { met: false, reason: 'Late.' };
          },
        });

        await expect(spawnAgent({
          context: deps.context as never,
          engine: deps.engine as never,
          tasks: deps.tasks as never,
          sessionRepo: deps.sessionRepo as never,
          task: makeTask({ swimlane_id: lane.id, session_id: null }),
          fromSwimlaneId: EXEC_LANE_ID,
          toLane: lane,
          signal: controller.signal,
        })).rejects.toMatchObject({ name: 'AbortError' });
        expect(deps.engine.resumeSuspendedSession).not.toHaveBeenCalled();
      });
    });
  });
});
