/**
 * A turn end that gave the agent a message gets no workflow decision
 * (src/main/automations/turn-end/turn-end-runner.ts).
 *
 * A column's On agent turn end Send message row starts the agent's next turn.
 * The workflow step judges "this turn ended, is the work done", so judging the
 * turn the message interrupts would move the task on a turn the message is
 * about to continue. The turn that answers the message gets the decision.
 *
 * Driven through `registerTurnEndAutomations` and the session manager's
 * 'turn-ended' event, the way the app drives it. The transition engine is a
 * fake whose `executeTransition` calls the `deliverToAgent` option the runner
 * hands it, and swallows a delivery's rejection as the real runner does (it
 * records a failed row and goes on), so "the step ran after a failed delivery"
 * is the runner's own decision rather than an escaped throw. `clearSpawnProgress`
 * runs in the pass's `finally`, so it is the barrier that the pass finished: a
 * "step was not called" assertion waits on it instead of a fixed sleep.
 *
 * The last block is the turn identity race: the user starts a new turn while
 * the Condition check is out, and that turn fails (`turn_failed`) back to idle,
 * which emits no turn end. Idle again, the old re-check passed and the rows ran
 * on the old turn's reply. The fake session manager's `isLatestTurn` compares
 * against a work serial the test moves, the way the activity engine moves it
 * when the agent reports new work (the "continue" prompt).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { EventEmitter } from 'node:events';
import type { ColumnAutomation } from '../../src/shared/types';
import type { IpcContext } from '../../src/main/ipc/ipc-context';

interface DeliverOptions {
  signal: AbortSignal;
  deliverToAgent: (message: string, mode: string, signal: AbortSignal) => Promise<void>;
}

const hoisted = vi.hoisted(() => ({
  runWorkflowStep: vi.fn(),
  workflowStepApplies: vi.fn(),
  deliverMessageToSession: vi.fn(),
  clearSpawnProgress: vi.fn(),
  executeTransition: vi.fn(),
  checkConditions: vi.fn(),
  recordSkipped: vi.fn(),
  heldMoveReason: vi.fn((): string | null => null),
  rows: [] as unknown[],
  task: {} as Record<string, unknown>,
  column: {} as Record<string, unknown>,
}));

vi.mock('../../src/main/db/repositories/session-repository', () => ({
  SessionRepository: class {
    // No recovery resume carried a cut-off turn in (carried-owner-turn.ts).
    takeCarriedOwnerTurn = () => null;
    findByAnyId = vi.fn(() => null);
  },
}));
vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({})) }));
vi.mock('../../src/main/ipc/helpers/project-repos', () => ({
  getProjectRepos: vi.fn(() => ({
    tasks: { getById: () => hoisted.task, list: () => [] },
    swimlanes: { getById: () => hoisted.column, listAll: () => [] },
    automations: { getForTrigger: () => hoisted.rows },
    automationRuns: { hasRunSince: () => false, hasSkipSince: () => false, countRuns: () => 0, recordSkipped: hoisted.recordSkipped },
    taskMoves: { visitStartedAt: () => null, currentVisit: () => null },
    attachments: {},
  })),
}));
vi.mock('../../src/main/ipc/helpers/agent-spawn', () => ({
  createTransitionEngine: vi.fn(() => ({
    executeTransition: hoisted.executeTransition,
    resolveGroupTemplateVars: vi.fn(() => ({})),
    conditionCheckInput: vi.fn(() => ({})),
    conditionCheckCall: vi.fn(() => ({ projectId: null, taskId: null, swimlaneId: null, job: 'condition_check' })),
    checkConditions: hoisted.checkConditions,
  })),
  resolveInjectionVerifier: vi.fn(() => undefined),
}));
vi.mock('../../src/main/ipc/helpers/automation-failures', () => ({ reportAutomationFailures: vi.fn() }));
vi.mock('../../src/main/ipc/handlers/system', () => ({ showDesktopNotification: vi.fn() }));
vi.mock('../../src/main/ipc/handlers/task-move', () => ({ handleTaskMove: vi.fn() }));
vi.mock('../../src/main/transition-engine/spawn-progress', () => ({
  createProgressCallback: vi.fn(() => vi.fn()),
  clearSpawnProgress: hoisted.clearSpawnProgress,
}));
vi.mock('../../src/main/transition-engine/turn-completion', () => ({
  waitForTurnCompletion: vi.fn(async () => 'completed'),
}));
vi.mock('../../src/main/retrieval/retrieval-client', () => ({ retrievalClient: { call: vi.fn() } }));
vi.mock('../../src/main/retrieval/remote-targets', () => ({ collectRemoteTargets: vi.fn(() => []) }));
vi.mock('../../src/main/agent/agent-registry', () => ({ agentRegistry: { get: vi.fn(), list: vi.fn(() => []) } }));
vi.mock('../../src/main/automations/automation-registry', () => ({ automationRegistry: { get: vi.fn(() => ({})) } }));
vi.mock('../../src/main/automations/move-target', () => ({ resolveMoveTarget: vi.fn(), routeOf: vi.fn() }));
vi.mock('../../src/main/workflows/workflow-step', () => ({
  heldMoveReason: hoisted.heldMoveReason,
  runWorkflowStep: hoisted.runWorkflowStep,
  workflowStepApplies: hoisted.workflowStepApplies,
}));
vi.mock('../../src/main/automations/turn-end/deliver-message', () => ({
  deliverMessageToSession: hoisted.deliverMessageToSession,
  deliverMessageAfterMove: vi.fn(),
}));

const { registerTurnEndAutomations, AGENT_NOT_IDLE_REASON } = await import('../../src/main/automations/turn-end/turn-end-runner');

const SESSION_ID = 'session-1';
const PROJECT_ID = 'project-1';
const MAIN_WINDOW = { isDestroyed: () => false };

const KEEP_GOING_ROW = {
  id: 'row-keep-going',
  type: 'send_message',
  name: 'Keep going',
  config: { message: 'Keep going' },
  condition: null,
  max_runs: null,
} as unknown as ColumnAutomation;

/** A row the Automation agent has to answer for, so the pass waits on a check. */
const CLEAN_REVIEW_ROW = {
  id: 'row-clean-review',
  type: 'move_to_column',
  name: 'On to Testing',
  config: { targetColumn: 'Testing' },
  condition: 'The review is clean',
  max_runs: null,
} as unknown as ColumnAutomation;

/** The work serial the turn end reports: the turn's identity. */
const TURN_WORK_SERIAL = 41;
/** The serial once the user's "continue" prompt starts a newer turn. */
const NEXT_TURN_WORK_SERIAL = 42;

interface FakeSessionManager extends EventEmitter {
  getActivityCache: () => Record<string, string>;
  isLatestTurn: (sessionId: string, workSerial: number) => boolean;
  currentWorkSerial: (sessionId: string) => number | undefined;
  currentTurnAnchor: (sessionId: string) => null;
}

describe('a turn end and the workflow step', () => {
  let sessionManager: FakeSessionManager;
  let activity: Record<string, string>;
  /** The agent's Stop landed and only background work it left keeps the session thinking. */
  let heldByBackgroundWork: boolean;
  /** The session's current work serial, which new work the agent reports moves. */
  let currentWorkSerial: number;
  let taskCounter = 0;
  let taskId: string;

  beforeEach(() => {
    vi.clearAllMocks();
    hoisted.runWorkflowStep.mockImplementation(async () => undefined);
    hoisted.workflowStepApplies.mockImplementation(() => true);
    hoisted.deliverMessageToSession.mockImplementation(async () => undefined);
    hoisted.checkConditions.mockImplementation(async () => ({
      ok: true,
      answers: new Map([[CLEAN_REVIEW_ROW.id, { met: true, reason: 'No findings.' }]]),
    }));
    // The fake engine runs the row the way the real runner does: it hands the
    // row's message to `deliverToAgent`, and a rejection is the row's failure,
    // recorded and not thrown.
    hoisted.executeTransition.mockImplementation(async (_task: unknown, _column: unknown, _trigger: string, options: DeliverOptions) => {
      try {
        await options.deliverToAgent('Keep going', 'immediate', options.signal);
      } catch {
        // A failed row.
      }
      return { results: [] };
    });

    // The runner keeps one pass per task in a module-level map, so each test
    // owns its task.
    taskCounter += 1;
    taskId = `task-${taskCounter}`;
    hoisted.task = {
      id: taskId,
      archived_at: null,
      session_id: SESSION_ID,
      swimlane_id: 'lane-executing',
      agent: 'claude',
      workflow_id: 'workflow-1',
      workflow_project_id: null,
    };
    hoisted.column = { id: 'lane-executing', name: 'Executing', role: null, auto_spawn: true };
    hoisted.rows = [KEEP_GOING_ROW];

    activity = { [SESSION_ID]: 'idle' };
    heldByBackgroundWork = false;
    hoisted.heldMoveReason.mockImplementation(() => null);
    currentWorkSerial = TURN_WORK_SERIAL;
    sessionManager = Object.assign(new EventEmitter(), {
      getActivityCache: () => activity,
      isTurnHeldByBackgroundWork: () => heldByBackgroundWork,
      isLatestTurn: (sessionId: string, workSerial: number) =>
        sessionId === SESSION_ID && workSerial === currentWorkSerial,
      currentWorkSerial: () => currentWorkSerial,
      // Where the newer turn began is unknown, so an abandoned turn end is never judged again here.
      currentTurnAnchor: () => null,
    });
    registerTurnEndAutomations({
      sessionManager,
      mainWindow: MAIN_WINDOW,
      projectRepo: { getById: () => ({ path: '/mock/project' }) },
    } as unknown as IpcContext);
  });

  /** Fire a turn end and wait for the pass to finish: its `finally` clears the spawn progress. */
  async function endTurn(): Promise<void> {
    sessionManager.emit('turn-ended', {
      sessionId: SESSION_ID,
      taskId,
      projectId: PROJECT_ID,
      agentSessionId: 'agent-session-1',
      isolatedSwimlaneId: null,
      turnStartedAt: null,
      workSerial: TURN_WORK_SERIAL,
      transcriptAnchor: null,
    });
    await vi.waitFor(() => expect(hoisted.clearSpawnProgress).toHaveBeenCalledWith(MAIN_WINDOW, taskId));
  }

  it('gives the workflow step no turn end when a row delivered the agent a message', async () => {
    await endTurn();

    expect(hoisted.deliverMessageToSession).toHaveBeenCalledTimes(1);
    expect(hoisted.deliverMessageToSession).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      taskId,
      sessionId: SESSION_ID,
      message: 'Keep going',
    }));
    expect(hoisted.runWorkflowStep).not.toHaveBeenCalled();
  });

  it('runs the workflow step when the row\'s delivery failed, since no turn was started', async () => {
    hoisted.deliverMessageToSession.mockRejectedValue(new Error('The agent never took the paste.'));

    await endTurn();

    expect(hoisted.deliverMessageToSession).toHaveBeenCalledTimes(1);
    expect(hoisted.runWorkflowStep).toHaveBeenCalledTimes(1);
  });

  it('runs the workflow step when the rows ran and delivered no message', async () => {
    // A notify or webhook row: the engine runs it and never calls deliverToAgent.
    hoisted.executeTransition.mockImplementation(async () => ({ results: [] }));

    await endTurn();

    expect(hoisted.executeTransition).toHaveBeenCalledTimes(1);
    expect(hoisted.deliverMessageToSession).not.toHaveBeenCalled();
    expect(hoisted.runWorkflowStep).toHaveBeenCalledTimes(1);
  });

  it('runs the workflow step when the column has no turn-end rows at all', async () => {
    hoisted.rows = [];

    await endTurn();

    expect(hoisted.executeTransition).not.toHaveBeenCalled();
    expect(hoisted.runWorkflowStep).toHaveBeenCalledTimes(1);
  });

  it('runs the workflow step when the agent is no longer idle and the rows were held back', async () => {
    // The check can take a while; a row must not land on a running turn. The
    // rows run nothing, so there is no message to wait on, and the step makes
    // its own idle check. The held-back row says why.
    activity[SESSION_ID] = 'thinking';

    await endTurn();

    expect(hoisted.executeTransition).not.toHaveBeenCalled();
    expect(hoisted.recordSkipped).toHaveBeenCalledWith(expect.objectContaining({ automation: KEEP_GOING_ROW, taskId }), AGENT_NOT_IDLE_REASON);
    expect(hoisted.runWorkflowStep).toHaveBeenCalledTimes(1);
  });

  it('hands the step the task\'s column and the turn end it is judging', async () => {
    hoisted.rows = [];

    await endTurn();

    expect(hoisted.runWorkflowStep).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      columnId: 'lane-executing',
      payload: expect.objectContaining({ taskId, sessionId: SESSION_ID }),
    }));
  });

  it('runs no step for a task that is not in a running workflow, message or not', async () => {
    hoisted.workflowStepApplies.mockImplementation(() => false);

    await endTurn();

    expect(hoisted.deliverMessageToSession).toHaveBeenCalledTimes(1);
    expect(hoisted.runWorkflowStep).not.toHaveBeenCalled();
  });

  describe('a new turn while the check is out', () => {
    beforeEach(() => {
      hoisted.rows = [CLEAN_REVIEW_ROW];
      hoisted.executeTransition.mockImplementation(async () => ({ results: [] }));
    });

    it('runs the rows when the turn the check judged is still the latest (the control)', async () => {
      await endTurn();

      expect(hoisted.checkConditions).toHaveBeenCalledTimes(1);
      expect(hoisted.executeTransition).toHaveBeenCalledTimes(1);
      expect(hoisted.runWorkflowStep).toHaveBeenCalledTimes(1);
    });

    // A forward row that skipped on its Condition's no did not move the task. The
    // step gets the pass's own answer, so it can refuse to move the task in the
    // row's place without asking the row's question a second time.
    it('hands the step the rows\' Condition answers from this pass', async () => {
      const said = { met: false, reason: 'Two findings are still open.' };
      hoisted.checkConditions.mockImplementation(async () => ({ ok: true, answers: new Map([[CLEAN_REVIEW_ROW.id, said]]) }));

      await endTurn();

      expect(hoisted.checkConditions).toHaveBeenCalledTimes(1);
      const [, stepInput] = hoisted.runWorkflowStep.mock.calls[0] as [unknown, { rowConditionAnswers: ReadonlyMap<string, unknown> }];
      expect(stepInput.rowConditionAnswers.get(CLEAN_REVIEW_ROW.id)).toEqual(said);
    });

    it('runs no row and no step when a newer turn failed back to idle during the check', async () => {
      // The user typed "continue" while the check was out, and that turn ended
      // in an API error: idle again, with no turn end of its own.
      hoisted.checkConditions.mockImplementation(async () => {
        sessionManager.emit('event', SESSION_ID, { ts: Date.now(), type: 'prompt' });
        currentWorkSerial = NEXT_TURN_WORK_SERIAL;
        sessionManager.emit('event', SESSION_ID, { ts: Date.now(), type: 'turn_failed', detail: 'server_error' });
        activity[SESSION_ID] = 'idle';
        return { ok: true, answers: new Map([[CLEAN_REVIEW_ROW.id, { met: true, reason: 'No findings.' }]]) };
      });

      await endTurn();

      expect(hoisted.checkConditions).toHaveBeenCalledTimes(1);
      expect(hoisted.executeTransition).not.toHaveBeenCalled();
      expect(hoisted.runWorkflowStep).not.toHaveBeenCalled();
    });

    it('asks nothing when a newer turn began before the check could start', async () => {
      currentWorkSerial = NEXT_TURN_WORK_SERIAL;

      await endTurn();

      expect(hoisted.checkConditions).not.toHaveBeenCalled();
      expect(hoisted.executeTransition).not.toHaveBeenCalled();
      expect(hoisted.runWorkflowStep).not.toHaveBeenCalled();
    });
  });

  // A hung `python -` the agent left in the background kept one finished
  // workflow task thinking for nearly nine hours: the turn end waits for the
  // drain, so its exit line was never read. A running workflow's task is
  // judged at the Stop instead, once, and the drain runs only what is left.
  describe('a Stop held by background work the agent left', () => {
    const EXIT_ROW = {
      id: 'row-exit',
      type: 'move_to_column',
      name: 'On to Code Review',
      trigger: 'turn_end',
      final_line: 'Implementation: complete',
      config: {},
      condition: null,
      max_runs: null,
    } as unknown as ColumnAutomation;

    interface ExecuteOptions {
      onlyIds: ReadonlySet<string>;
      holdMoves?: string;
    }

    function turnEndPayload(extra: Record<string, unknown> = {}): Record<string, unknown> {
      return {
        sessionId: SESSION_ID,
        taskId,
        projectId: PROJECT_ID,
        agentSessionId: 'agent-session-1',
        isolatedSwimlaneId: null,
        turnStartedAt: null,
        workSerial: TURN_WORK_SERIAL,
        transcriptAnchor: null,
        ...extra,
      };
    }

    /** The rows each `executeTransition` call was handed, in order. */
    function rowsRun(): string[][] {
      return hoisted.executeTransition.mock.calls.map((call) => [...(call[3] as ExecuteOptions).onlyIds]);
    }

    beforeEach(() => {
      hoisted.rows = [KEEP_GOING_ROW, EXIT_ROW];
      hoisted.executeTransition.mockImplementation(async () => ({ results: [] }));
      // The held pass's step answers: the turn was judged.
      hoisted.runWorkflowStep.mockImplementation(async () => ({ verdict: 'working', reason: null, workSerial: TURN_WORK_SERIAL }));
      activity[SESSION_ID] = 'thinking';
      heldByBackgroundWork = true;
    });

    async function endHeldTurn(): Promise<void> {
      hoisted.clearSpawnProgress.mockClear();
      sessionManager.emit('turn-ended-held', turnEndPayload());
      await vi.waitFor(() => expect(hoisted.clearSpawnProgress).toHaveBeenCalledWith(MAIN_WINDOW, taskId));
    }

    it('judges the step and runs the rows behind a Text match at the Stop, leaving the rest for the drain', async () => {
      await endHeldTurn();

      expect(rowsRun()).toEqual([[EXIT_ROW.id]]);
      expect(hoisted.runWorkflowStep).toHaveBeenCalledTimes(1);
      expect(hoisted.runWorkflowStep).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ acceptHeld: true }));
    });

    it('at the drain of that same turn, runs only the rows with no Text match, and judges nothing again', async () => {
      await endHeldTurn();
      hoisted.executeTransition.mockClear();
      hoisted.runWorkflowStep.mockClear();
      hoisted.clearSpawnProgress.mockClear();
      activity[SESSION_ID] = 'idle';
      heldByBackgroundWork = false;

      sessionManager.emit('turn-ended', turnEndPayload({ heldReported: true }));
      await vi.waitFor(() => expect(hoisted.clearSpawnProgress).toHaveBeenCalledWith(MAIN_WINDOW, taskId));

      expect(rowsRun()).toEqual([[KEEP_GOING_ROW.id]]);
      expect(hoisted.runWorkflowStep).not.toHaveBeenCalled();
    });

    it('a drain whose held pass judged nothing (its step went unanswered) judges the turn in full', async () => {
      // The step found the turn busy again: no verdict, so the held turn is not served.
      hoisted.runWorkflowStep.mockImplementation(async () => undefined);
      await endHeldTurn();
      hoisted.executeTransition.mockClear();
      hoisted.runWorkflowStep.mockClear();
      hoisted.clearSpawnProgress.mockClear();
      activity[SESSION_ID] = 'idle';
      heldByBackgroundWork = false;

      sessionManager.emit('turn-ended', turnEndPayload({ heldReported: true }));
      await vi.waitFor(() => expect(hoisted.clearSpawnProgress).toHaveBeenCalledWith(MAIN_WINDOW, taskId));

      expect(rowsRun()).toEqual([[KEEP_GOING_ROW.id, EXIT_ROW.id]]);
      expect(hoisted.runWorkflowStep).toHaveBeenCalledTimes(1);
    });

    it('a drain whose held end no pass judged (the pass was replaced) runs everything, as a turn end always has', async () => {
      activity[SESSION_ID] = 'idle';
      heldByBackgroundWork = false;

      await endTurn();

      expect(rowsRun()).toEqual([[KEEP_GOING_ROW.id, EXIT_ROW.id]]);
      expect(hoisted.runWorkflowStep).toHaveBeenCalledTimes(1);
    });

    it('runs nothing for a task in no running workflow: its rows keep waiting for the drain', async () => {
      hoisted.workflowStepApplies.mockImplementation(() => false);

      sessionManager.emit('turn-ended-held', turnEndPayload());
      // Nothing to wait on: give the immediate and the pass a turn to run.
      await new Promise((resolve) => setTimeout(resolve, 20));

      expect(hoisted.executeTransition).not.toHaveBeenCalled();
      expect(hoisted.runWorkflowStep).not.toHaveBeenCalled();
    });

    it('holds a move while background work is open, naming it, rather than moving the task away from it', async () => {
      const reason = 'Held: the move waits until the agent\'s background command boeb2h7eo ends.';
      hoisted.heldMoveReason.mockImplementation(() => reason);

      await endHeldTurn();

      expect((hoisted.executeTransition.mock.calls[0][3] as ExecuteOptions).holdMoves).toBe(reason);
    });
  });
});
