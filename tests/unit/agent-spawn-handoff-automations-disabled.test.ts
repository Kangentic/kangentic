/**
 * What the cross-agent handoff branch of `spawnAgent` delivers for a task whose
 * automations the user disabled (src/main/ipc/helpers/agent-spawn.ts, the
 * `canTaskRunAutomations(currentTask).ok` gate ahead of `resolveColumnMessage`).
 *
 * A handoff runs no enter group, so it delivers the column's Send message row
 * itself, through `deliverAgentMessageInBackground`, once the new session
 * exists. A task with its automations disabled is sent no column message there
 * either: the row is simply not read. The task's OWN `auto_command` is the
 * task's input, not an automation, so it still goes out, and as the task-tier
 * pin it keeps the default `immediate` mode instead of borrowing the column
 * row's.
 *
 * - disabled, column message only: nothing is delivered.
 * - enabled, the same column message: delivered once (the control, so the line
 *   above is shown to be able to fail).
 * - disabled, column message and the task's own command: the command is
 *   delivered once, `immediate`, and the column's text never is.
 *
 * Harness: the handoff half of agent-spawn-expired-withhold.test.ts, trimmed to
 * what a handoff needs. The engine is stubbed (`resumeSuspendedSession` resolves
 * an ordinary outcome), delivery is observed and never run, and the gate reads
 * `currentTask` from `tasks.getById` AFTER the resume, not from the `task`
 * argument, so the switch is set on both, except in the last two tests, which
 * set it on only one to show the stored row is the one read.
 *
 * Red-green: make `canTaskRunAutomations` answer ok for every task and the
 * first test fails with the column's text delivered, and the third fails with
 * the command delivered in the column row's `deferred` mode, not `immediate`.
 * Make it refuse every task and only the control fails, with nothing delivered.
 * The third test also fails if a disabled task's own command is dropped along
 * with the column's message. Gate on the `task` argument instead of the
 * re-read `currentTask` and both stored-row tests fail, one with the column's
 * text delivered and the other with nothing delivered.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { AutoCommandMode, Swimlane, Task } from '../../src/shared/types';
import type { SpawnOutcome } from '../../src/main/transition-engine/transition-engine';
import { serializeOwedMessages, type OwedMessage } from '../../src/main/transition-engine/owed-messages';
import type { InjectionReport } from '../../src/main/transition-engine/terminal-submit-scheduler';

const mockTaskGetById = vi.fn();
const mockEnsureTaskWorktree = vi.fn();
const mockEnsureTaskBranchCheckout = vi.fn();
const mockNotifySpawnBlocked = vi.fn();

const mockExecuteTransition = vi.hoisted(() => vi.fn());
const mockRunLegacySpawnAgent = vi.hoisted(() => vi.fn<(...callArguments: unknown[]) => Promise<unknown>>(async () => undefined));
const mockResumeSuspendedSession = vi.hoisted(() => vi.fn());
const mockDeliverAgentMessageInBackground = vi.hoisted(() => vi.fn());
const mockListForColumn = vi.fn();

// The engine and the agent registry are stubbed so the module loads without
// pulling in SessionManager -> node-pty and every agent adapter.
vi.mock('../../src/main/transition-engine/transition-engine', () => ({
  TransitionEngine: class {
    executeTransition = mockExecuteTransition;
    runLegacySpawnAgent = mockRunLegacySpawnAgent;
    resumeSuspendedSession = mockResumeSuspendedSession;
  },
}));
vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: { get: vi.fn(() => ({ sessionType: 'claude_agent' })) },
}));

vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({})) }));
// The handoff branch writes an audit row; the repository is not under test.
vi.mock('../../src/main/db/repositories/handoff-repository', () => ({
  HandoffRepository: class {
    insert = vi.fn(() => ({ id: 'handoff-1' }));
    updateToSession = vi.fn();
  },
}));
// Delivery is observed, never run: the real one schedules keystrokes and timers.
// The pure slash-command check stays real: the handoff reads it to place the typed opening.
vi.mock('../../src/main/automations/turn-end/agent-message-delivery', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/automations/turn-end/agent-message-delivery')>();
  return {
    isSlashCommand: original.isSlashCommand,
    deliverAgentMessageInBackground: mockDeliverAgentMessageInBackground,
  };
});
// Resolving the template variables for a delivered message reads a dev-port lease, which needs a database.
vi.mock('../../src/main/dev-ports/dev-port-allocator', () => ({
  getDevPortForTask: vi.fn(() => null),
}));
vi.mock('../../src/main/db/repositories/swimlane-repository', () => ({
  SwimlaneRepository: class {
    getById = vi.fn(() => undefined);
  },
}));
vi.mock('../../src/main/db/repositories/session-repository', () => ({
  SessionRepository: class {
    getLatestForTask() {
      return undefined;
    }
    getLatestForTaskByTypeAndIsolation() {
      return undefined;
    }
  },
}));
vi.mock('../../src/main/ipc/helpers/project-repos', () => ({
  getProjectRepos: vi.fn(() => ({
    tasks: { getById: (...args: unknown[]) => mockTaskGetById(...args), update: vi.fn() },
    swimlanes: { getById: vi.fn(() => undefined) },
    automations: { listForColumn: (...args: unknown[]) => mockListForColumn(...args) },
    automationRuns: {},
    attachments: {},
  })),
}));
vi.mock('../../src/main/ipc/helpers/task-git', () => ({
  ensureTaskWorktree: (...args: unknown[]) => mockEnsureTaskWorktree(...args),
  ensureTaskBranchCheckout: (...args: unknown[]) => mockEnsureTaskBranchCheckout(...args),
  notifySpawnBlocked: (...args: unknown[]) => mockNotifySpawnBlocked(...args),
  notifyConversationExpired: vi.fn(),
}));
vi.mock('../../src/main/diagnostics/project-log-context', () => ({
  runWithProjectLogContext: vi.fn((_name: string, fn: () => unknown) => fn()),
}));

import { spawnAgent } from '../../src/main/ipc/helpers/agent-spawn';

const TASK_ID = 'task-handoff-held';
const LANE_ID = 'lane-review';
const PROJECT_ID = 'proj-1';
const COLUMN_TEXT = 'Review the diff';
const TASK_COMMAND = 'Run the checks';

function makeLane(overrides: Partial<Swimlane> = {}): Swimlane {
  return {
    id: LANE_ID,
    name: 'Review',
    role: null,
    auto_spawn: true,
    session_target: 'main',
    session_spawn_strategy: 'create_or_resume',
    agent_override: null,
    model_override: null,
    effort_override: null,
    permission_mode: null,
    auto_command: null,
    handoff_context: false,
    plan_exit_target_id: null,
    ...overrides,
  } as Swimlane;
}

function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: TASK_ID,
    display_id: 1,
    title: 'Hand off to another agent',
    description: '',
    labels: [],
    worktree_path: null,
    branch_name: null,
    base_branch: null,
    swimlane_id: LANE_ID,
    profile_id: null,
    agent: null,
    agent_override: null,
    model_override: null,
    effort_override: null,
    permission_mode: null,
    run_mode: 'column_settings',
    auto_command: null,
    session_id: null,
    automations_disabled: false,
    ...overrides,
  } as Task;
}

function makeContext(sessionManager: Record<string, unknown> = {}) {
  return {
    projectRepo: {
      getById: vi.fn(() => ({
        id: PROJECT_ID, name: 'Example', path: '/mock/project', default_agent: 'claude', default_model: null, default_effort: null,
      })),
    },
    boardConfigManager: { getBoardProfiles: vi.fn(() => []), getDefaultBaseBranch: vi.fn(() => null) },
    sessionManager: { findLiveSessionByTaskId: vi.fn(() => undefined), getSession: vi.fn(() => undefined), ...sessionManager },
    mainWindow: { isDestroyed: vi.fn(() => false), webContents: { send: vi.fn() } },
    terminalSubmitScheduler: { scheduleKeystrokes: vi.fn() },
    configManager: {
      getEffectiveConfig: vi.fn(() => ({
        agent: { permissionMode: 'default' },
        git: {},
        mcpServer: { enabled: true },
      })),
    },
  } as never;
}

/** The column's first enabled Send message row, as the handoff delivery reads it. */
function columnMessageRow(mode: AutoCommandMode) {
  return {
    id: 'row-1',
    type: 'send_message',
    trigger: 'enter',
    enabled: true,
    position: 0,
    config: { message: COLUMN_TEXT, mode },
    condition: null,
    max_runs: null,
  };
}

/** The previous agent's record: it exists, so a handoff has context to package. */
const handoffSessionRepo = {
  getLatestForTask: () => ({
    id: 'record-previous',
    status: 'exited',
    suspended_by: null,
    agent_session_id: null,
    cwd: '/mock/project',
  }),
  getLatestForTaskByTypeAndIsolation: () => undefined,
};

/** An ordinary resume: the conversation did not expire, so the handoff delivers as it always did. */
const ORDINARY_OUTCOME: SpawnOutcome = { startOver: null, recapOnly: false, unsentPrompt: null };

beforeEach(() => {
  vi.clearAllMocks();
  mockTaskGetById.mockReset();
  mockExecuteTransition.mockReset();
  mockResumeSuspendedSession.mockReset();
  mockListForColumn.mockReset();
  mockListForColumn.mockReturnValue([]);
  mockDeliverAgentMessageInBackground.mockReset();
  mockRunLegacySpawnAgent.mockReset();
  mockRunLegacySpawnAgent.mockResolvedValue(undefined);
});

describe('spawnAgent: a cross-agent handoff for a task with its automations disabled', () => {
  let consoleLogSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    consoleLogSpy.mockRestore();
  });

  /**
   * Drive a cross-agent handoff: the task last ran codex and the target column
   * runs claude. The task reads back with a session once the engine resumes it,
   * and the column's message and the task's own command are what the branch
   * decides whether to deliver.
   */
  async function runHandoff(scenario: {
    /** The switch on the stored row, which the gate reads once the new session exists. */
    automationsDisabled: boolean;
    /** The switch on the `task` argument the handoff was started with. Defaults to the stored row's. */
    argumentAutomationsDisabled?: boolean;
    columnMessageMode?: AutoCommandMode;
    taskAutoCommand?: string | null;
    /** What the engine reports for the resume. Defaults to an ordinary outcome. */
    outcome?: SpawnOutcome;
    /** Leave the column with no Send message row. Defaults to a column that has one. */
    withoutColumnMessage?: boolean;
    /** The new session's registry. Defaults to one that holds no row for it. */
    sessionManager?: Record<string, unknown>;
    /** The session records. Defaults to the previous agent's alone. */
    sessionRepo?: Record<string, unknown>;
    recordAutoCommandOutcome?: (...callArguments: unknown[]) => void;
  }): Promise<void> {
    const { automationsDisabled, columnMessageMode = 'immediate', taskAutoCommand = null } = scenario;
    const argumentAutomationsDisabled = scenario.argumentAutomationsDisabled ?? automationsDisabled;
    mockResumeSuspendedSession.mockResolvedValue(scenario.outcome ?? ORDINARY_OUTCOME);
    mockListForColumn.mockReturnValue(scenario.withoutColumnMessage ? [] : [columnMessageRow(columnMessageMode)]);
    // The gate reads this row, not the `task` argument below.
    mockTaskGetById.mockImplementation(() => makeTask({
      agent: 'codex',
      auto_command: taskAutoCommand,
      session_id: 'session-new',
      automations_disabled: automationsDisabled,
    }));

    await spawnAgent({
      context: makeContext(scenario.sessionManager),
      engine: {
        executeTransition: mockExecuteTransition,
        runLegacySpawnAgent: mockRunLegacySpawnAgent,
        resumeSuspendedSession: mockResumeSuspendedSession,
      } as never,
      tasks: {
        getById: (...args: unknown[]) => mockTaskGetById(...args),
        update: vi.fn(),
        recordAutoCommandOutcome: scenario.recordAutoCommandOutcome ?? vi.fn(),
      } as never,
      sessionRepo: { ...handoffSessionRepo, ...scenario.sessionRepo } as never,
      task: makeTask({ agent: 'codex', auto_command: taskAutoCommand, automations_disabled: argumentAutomationsDisabled }),
      fromSwimlaneId: 'lane-previous',
      toLane: makeLane({ agent_override: 'claude', handoff_context: true }),
      projectId: PROJECT_ID,
      projectPath: '/mock/project',
    });

    // The handoff branch ran, and not the normal one: it resumes the target
    // agent through the engine itself and starts no enter group. A "delivers
    // nothing" result is therefore the branch's decision and not a path that
    // never got there.
    expect(mockExecuteTransition).not.toHaveBeenCalled();
    expect(mockResumeSuspendedSession).toHaveBeenCalledTimes(1);
    expect(mockResumeSuspendedSession.mock.calls[0][5]).toBe('claude');
  }

  function deliveredMessages(): string[] {
    return mockDeliverAgentMessageInBackground.mock.calls.map((call) => (call[1] as { message: string }).message);
  }

  /** The message the handoff handed the engine for the new agent's opening (#1138), the resume's 4th argument. */
  function openingMessage(): unknown {
    return mockResumeSuspendedSession.mock.calls[0][3];
  }

  it('delivers nothing when the column has a message and the task has no command of its own', async () => {
    await runHandoff({ automationsDisabled: true });

    expect(mockDeliverAgentMessageInBackground).not.toHaveBeenCalled();
    expect(openingMessage()).toBeUndefined();
  });

  it('puts the column\'s message in the new agent\'s opening for an enabled task (the control)', async () => {
    await runHandoff({ automationsDisabled: false });

    // The command line carried it, so nothing is typed after the spawn.
    expect(openingMessage()).toBe(COLUMN_TEXT);
    expect(mockResumeSuspendedSession.mock.calls[0][7]).toEqual(expect.objectContaining({ carriedMessageJoinsTemplate: true }));
    expect(mockDeliverAgentMessageInBackground).not.toHaveBeenCalled();
  });

  it('delivers a deferred column message once after the spawn, for an enabled task', async () => {
    await runHandoff({ automationsDisabled: false, columnMessageMode: 'deferred' });

    expect(openingMessage()).toBeUndefined();
    expect(mockDeliverAgentMessageInBackground).toHaveBeenCalledTimes(1);
    expect(mockDeliverAgentMessageInBackground).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        taskId: TASK_ID,
        sessionId: 'session-new',
        message: COLUMN_TEXT,
        mode: 'deferred',
        freshlySpawned: true,
      }),
    );
  });

  it('still gives the new agent the task\'s own auto_command, in its opening, and never the column\'s text', async () => {
    // The column row is deferred so the mode shows where the message came
    // from: the task's pin has no row, keeps the default, and so rides the opening.
    await runHandoff({ automationsDisabled: true, columnMessageMode: 'deferred', taskAutoCommand: TASK_COMMAND });

    expect(openingMessage()).toBe(TASK_COMMAND);
    expect(mockDeliverAgentMessageInBackground).not.toHaveBeenCalled();
  });

  // A CLI that takes no starting prompt hands the task's opening back as
  // `typedOpening`. The handoff must type it, ahead of the column's message
  // (textLeftToType), or the new agent sits idle with no first prompt. A
  // deferred row, so the column's message is not in that opening already.
  it('types the engine\'s typed opening ahead of the column\'s message in one delivery', async () => {
    await runHandoff({
      automationsDisabled: false,
      columnMessageMode: 'deferred',
      outcome: { startOver: null, recapOnly: false, unsentPrompt: null, typedOpening: 'Fix the bug' },
    });

    expect(deliveredMessages()).toEqual([`Fix the bug\n\n${COLUMN_TEXT}`]);
  });

  // Behind an immediate row the typed opening already holds the message
  // (`textLeftToType` over the engine's opening), so it is typed once, alone.
  it('types the typed opening alone when the column\'s message rode in it', async () => {
    const opening = `Fix the bug\n\n${COLUMN_TEXT}`;
    await runHandoff({
      automationsDisabled: false,
      outcome: { startOver: null, recapOnly: false, unsentPrompt: null, typedOpening: opening },
    });

    expect(deliveredMessages()).toEqual([opening]);
  });

  it('types the typed opening alone when the column sends no message', async () => {
    await runHandoff({
      automationsDisabled: false,
      withoutColumnMessage: true,
      outcome: { startOver: null, recapOnly: false, unsentPrompt: null, typedOpening: 'Fix the bug' },
    });

    expect(deliveredMessages()).toEqual(['Fix the bug']);
  });

  // The gate reads the stored row, re-read when the handoff resolves the
  // column's message (just before the spawn, so the message can ride the
  // opening), not the `task` argument it started with: the user can throw the
  // switch after the move began. In each case the argument and the stored row
  // disagree.
  it('delivers nothing when the stored row says disabled and the task argument says enabled', async () => {
    await runHandoff({ automationsDisabled: true, argumentAutomationsDisabled: false });

    // Red: gating on the `task` argument delivers the column's text.
    expect(mockDeliverAgentMessageInBackground).not.toHaveBeenCalled();
    expect(openingMessage()).toBeUndefined();
  });

  it('sends the column\'s message when the stored row says enabled and the task argument says disabled', async () => {
    await runHandoff({ automationsDisabled: false, argumentAutomationsDisabled: true });

    // Red: gating on the `task` argument holds a message the task is owed.
    expect(openingMessage()).toBe(COLUMN_TEXT);
  });

  // A handoff into a full column queues, and its record keeps the column's
  // message for the next start. Without this, pausing the waiting card tells
  // the user the message failed, though the Resume will send it.
  describe('queued behind a full column', () => {
    async function pauseQueuedHandoff(recordStatus: 'suspended' | 'exited') {
      const recordAutoCommandOutcome = vi.fn();
      let owedMessages: string | null = null;
      await runHandoff({
        automationsDisabled: false,
        columnMessageMode: 'deferred',
        recordAutoCommandOutcome,
        sessionManager: { getSession: vi.fn(() => ({ id: 'session-new', status: 'queued' })), agentStartPending: vi.fn(() => false) },
        sessionRepo: {
          findByAnyId: () => ({ id: 'session-new', status: recordStatus, owed_messages: owedMessages }),
          markMessagesOwed: (_sessionId: string, swimlaneId: string, messages: ReadonlyArray<OwedMessage>) => {
            owedMessages = serializeOwedMessages(swimlaneId, messages);
            return true;
          },
        },
      });
      const { onOutcome } = mockDeliverAgentMessageInBackground.mock.calls[0][1] as { onOutcome: (report: InjectionReport) => void };
      onOutcome({
        taskId: TASK_ID, sessionId: 'session-new', commands: [COLUMN_TEXT], outcome: 'failed', unconfirmedCommands: [COLUMN_TEXT],
        discardedDraft: null, interruptedTurn: false, escalated: false, textReachedAgent: false,
      });
      return { recordAutoCommandOutcome, owedMessages };
    }

    it('keeps the column message on its record and reports no failure when the card is paused', async () => {
      const { recordAutoCommandOutcome, owedMessages } = await pauseQueuedHandoff('suspended');

      expect(owedMessages).toBe(serializeOwedMessages(LANE_ID, [{ message: COLUMN_TEXT, mode: 'deferred' }]));
      expect(recordAutoCommandOutcome).not.toHaveBeenCalled();
    });

    it('reports the failure when its session ended and nothing will send it again (the control)', async () => {
      const { recordAutoCommandOutcome } = await pauseQueuedHandoff('exited');

      expect(recordAutoCommandOutcome).toHaveBeenCalledWith(TASK_ID, expect.objectContaining({ state: 'failed' }));
    });
  });
});
