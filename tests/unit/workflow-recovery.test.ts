/**
 * A running workflow task whose turn ends without its step done is recovered:
 * it moves on, or the user gets one notice saying why it cannot
 * (src/main/workflows/workflow-recovery.ts).
 *
 * The incident (2026-10-25): a service the agent's shell calls go through
 * stopped answering for five minutes, so the agent could not commit or run its
 * gate, and it ended its turn listing what it still had to do, without its
 * column's completion marker. The step check said "not done", correctly, and
 * nothing came after it: no retry, no notice. The idle sweep paused the session
 * half an hour later, and the workflow sat for 7.7 hours.
 *
 * Driven through `registerTurnEndAutomations` and the session manager's events,
 * the way the app drives them, with the real step check (`runWorkflowStep`) and
 * the real recovery. The Automation agent is a script that answers each
 * Condition from the reply's text, the way a careful one would; the run log is
 * the real repository on SQLite; time is faked, so the schedule's minutes pass
 * at once. Replies are written for this test, not copied from any board.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type DatabaseType from 'better-sqlite3';
import type { ColumnAutomation, Swimlane } from '../../src/shared/types';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { TranscriptAnchor } from '../../src/main/agent/shared/transcript-anchor';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { AutomationRunRepository } from '../../src/main/db/repositories/automation-run-repository';
import { TaskMoveRepository } from '../../src/main/db/repositories/task-move-repository';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { IPC } from '../../src/shared/ipc-channels';
import { nextOnRoute } from '../../src/shared/workflows/workflow-route';
import { matchFinalLine } from '../../src/shared/automations/final-line-match';
import { supersedeTurnEndWork, trackTurnEndFollowUp } from '../../src/main/automations/turn-end/turn-end-passes';
import { resetAbandonedTurnsForTests } from '../../src/main/automations/turn-end/abandoned-turns';
import {
  cancelWorkflowRecovery,
  isUnderWorkflowRecovery,
  resetWorkflowRecoveryForTests,
  WORKING_WAIT_MS,
} from '../../src/main/workflows/workflow-recovery-state';
import { setLimitWaitLookup } from '../../src/main/accounts/limit-wait';
import { markOwnCallSession } from '../../src/main/ipc/handlers/own-call-turn-wait';
import { workflowMemoryGate } from '../../src/main/workflows/workflow-memory-gate';
import type { OpenWork } from '../../src/main/activity-engine/open-work-ledger';
import { openTestDatabase } from './helpers/test-database';
import { GIBIBYTE, windowsSample } from './helpers/host-memory-sample';

interface CheckInput {
  agentReply: string | null;
  rows: Array<{ automationId: string; condition: string }>;
}

const hoisted = vi.hoisted(() => ({
  database: null as unknown,
  repos: null as unknown,
  rows: [] as unknown[],
  task: {} as Record<string, unknown>,
  /** A second workflow task in the same column, for the tests that put two through the memory gate. */
  otherTask: null as Record<string, unknown> | null,
  /** The tasks of the workflow, as the recovery reads them to name the siblings whose PR landed. */
  workflowTasks: vi.fn(),
  workflowState: 'running',
  check: vi.fn(),
  handleTaskMove: vi.fn(),
  deliverMessageToSession: vi.fn(),
  executeTransition: vi.fn(),
  retrievalCall: vi.fn(),
}));

vi.mock('../../src/main/db/repositories/session-repository', () => ({
  SessionRepository: class {
    // No recovery resume carried a cut-off turn in (carried-owner-turn.ts).
    takeCarriedOwnerTurn = () => null;
    findByAnyId = () => ({ session_type: 'claude_agent', agent_session_id: 'agent-session-1', cwd: '/mock/project' });
  },
}));
vi.mock('../../src/main/db/database', () => ({
  getProjectDb: vi.fn(() => hoisted.database),
  getExistingProjectDb: vi.fn(() => hoisted.database),
}));
vi.mock('../../src/main/ipc/helpers/project-repos', () => ({ getProjectRepos: vi.fn(() => hoisted.repos) }));
vi.mock('../../src/main/ipc/helpers/agent-spawn', () => ({
  createTransitionEngine: vi.fn(() => ({
    executeTransition: hoisted.executeTransition,
    resolveGroupTemplateVars: vi.fn(() => ({})),
    conditionCheckInput: vi.fn(() => ({})),
    conditionCheckCall: vi.fn(() => ({})),
    checkConditions: vi.fn(async () => ({ ok: true, answers: new Map() })),
  })),
  resolveInjectionVerifier: vi.fn(() => null),
  conditionCheckDeps: vi.fn(() => ({})),
}));
vi.mock('../../src/main/ipc/helpers/automation-failures', () => ({ reportAutomationFailures: vi.fn() }));
vi.mock('../../src/main/ipc/handlers/system', () => ({ showDesktopNotification: vi.fn() }));
vi.mock('../../src/main/ipc/handlers/task-move', () => ({ handleTaskMove: hoisted.handleTaskMove }));
vi.mock('../../src/main/transition-engine/spawn-progress', () => ({
  createProgressCallback: vi.fn(() => vi.fn()),
  clearSpawnProgress: vi.fn(),
}));
vi.mock('../../src/main/transition-engine/turn-completion', () => ({ waitForTurnCompletion: vi.fn(async () => 'completed') }));
vi.mock('../../src/main/retrieval/retrieval-client', () => ({ retrievalClient: { call: hoisted.retrievalCall } }));
vi.mock('../../src/main/retrieval/remote-targets', () => ({ collectRemoteTargets: vi.fn(() => []) }));
vi.mock('../../src/main/agent/agent-registry', () => ({ agentRegistry: { get: vi.fn(), list: vi.fn(() => []) } }));
vi.mock('../../src/main/automations/automation-registry', () => ({ automationRegistry: { get: vi.fn(() => ({})) } }));
vi.mock('../../src/main/automations/move-target', () => ({ resolveMoveTarget: vi.fn(() => ({ ok: false, reason: 'No such column.' })), routeOf: vi.fn() }));
vi.mock('../../src/main/automations/turn-end/deliver-message', () => ({
  deliverMessageToSession: hoisted.deliverMessageToSession,
  deliverMessageAfterMove: vi.fn(),
}));
vi.mock('../../src/main/automations/condition-check/condition-check', () => ({ checkAutomationConditions: hoisted.check }));
vi.mock('../../src/main/workflows/workflow-home', () => ({
  workflowOfTask: vi.fn(() => ({ id: 'workflow-1', state: hoisted.workflowState })),
  // As the real one: a task whose own automations are paused is no step task.
  isRunningWorkflowStepTask: vi.fn(() => hoisted.workflowState === 'running'),
  isInWorkflow: vi.fn(() => true),
}));
vi.mock('../../src/main/workflows/workflow-changed', () => ({ notifyWorkflowChanged: vi.fn(), notifyWorkflowOfTask: vi.fn() }));
// Only the read the recovery makes for its siblings is replaced; the rest of the module stays real.
vi.mock('../../src/main/workflows/workflow-tasks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/workflows/workflow-tasks')>()),
  workflowTasks: hoisted.workflowTasks,
}));
vi.mock('../../src/main/ipc/send-to-renderer', () => ({ sendToRenderer: vi.fn() }));

const { registerTurnEndAutomations, catchUpAfterResume } = await import('../../src/main/automations/turn-end/turn-end-runner');
const {
  nudgeMessage,
  RECOVERY_DELAYS_MS,
  OUTAGE_RETRY_MS,
  HOLD_RECHECK_MS,
} = await import('../../src/main/workflows/workflow-recovery');
const { sendToRenderer } = await import('../../src/main/ipc/send-to-renderer');
const { checkForHungTurns, stopWorkflowHangCheck, INTERRUPT_LANDING_MS } = await import('../../src/main/workflows/workflow-hang-check');
const { agentRegistry } = await import('../../src/main/agent/agent-registry');

/** Below the 2 GB pressure threshold of a 64 GB commit limit. */
const LOW_COMMIT_BYTES = 1 * GIBIBYTE;
/** Past its 4 GB recovery line. */
const RECOVERED_COMMIT_BYTES = 8 * GIBIBYTE;

const SESSION_ID = 'session-1';
/** The second task's session, for the tests that put two tasks through the memory gate. */
const OTHER_SESSION_ID = 'session-other';
/** Its turn's serial, apart from the first session's `workSerial`, which `startTurn` and `endTurn` move. */
const OTHER_WORK_SERIAL = 7;
const PROJECT_ID = 'project-1';
const MARKER = 'Implementation: complete';
const ANCHOR: TranscriptAnchor = { agentSessionId: 'agent-session-1', byteOffset: 1_000 };
const MINUTE = 60_000;

/** The incident's reply, written fresh: it stopped with work left that it can do itself. */
const STALLED_REPLY = 'I could not finish: the service that approves shell commands stopped answering, so the last edits are '
  + 'uncommitted and the gate has not run.\n\n**To finish:** commit the working tree, run the gate, and fix what it finds.';
const FINISHED_REPLY = `The gate passed on the committed tree.\n\n${MARKER}`;
/** The agent's words while its gate runs: what holds it is the open shell, never these words. */
const BACKGROUND_REPLY = 'The gate is still running in the background. I will report when it finishes.';
const OWNER_QUESTION = 'which layout do you want, the side panel or the drawer?';
/** A real question, named the one way a workflow agent stops for the owner. */
const QUESTION_REPLY = `Two layouts would work here, and they change what the user sees.\n\nNeeds owner: ${OWNER_QUESTION}`;
/** A gate the memory reaper stopped: a resource blocker, which the nudge answers by itself. */
const REAPED_REPLY = 'The gate was killed by the memory reaper while the machine was low on memory. I will not start it again on my own.';

/**
 * The Automation agent, scripted: each Condition answered from the reply's
 * text. The step is done on the marker. The blocker rows read a reaped gate
 * and failures that also happen on main. Anything else is a stall with no
 * blocker. `serviceDown` makes every check fail, as an outage does.
 */
let serviceDown = false;
function scriptedCheck(_deps: unknown, input: CheckInput): unknown {
  if (serviceDown) {
    return { ok: false, reason: 'The Automation agent could not check the condition: 529 overloaded', cause: 'failed', callId: null };
  }
  const reply = input.agentReply ?? '';
  const answers = new Map<string, { met: boolean; reason: string }>();
  for (const row of input.rows) {
    if (row.automationId === 'workflow-step') {
      const met = reply.includes(MARKER);
      answers.set(row.automationId, { met, reason: met ? 'It ends on the marker.' : 'It stopped before its marker; the gate has not passed' });
    } else if (row.automationId === 'workflow-step-blocker:resource') {
      const met = reply.includes('low on memory');
      answers.set(row.automationId, { met, reason: met ? 'The memory reaper killed the gate.' : 'Nothing was stopped for memory.' });
    } else if (row.automationId === 'workflow-step-blocker:main-fails-too') {
      const met = reply.includes('fail on main too');
      answers.set(row.automationId, { met, reason: met ? 'The same tests fail on main.' : 'It names no failure on main.' });
    } else {
      throw new Error(`An unexpected condition row: ${row.automationId}`);
    }
  }
  return { ok: true, answers, agentName: 'Scripted agent', callId: null };
}

interface FakeSessionManager extends EventEmitter {
  setTaskStopped: ReturnType<typeof vi.fn>;
  getActivityCache: () => Record<string, string>;
  isLatestTurn: (sessionId: string, workSerial: number) => boolean;
  currentWorkSerial: (sessionId: string) => number | undefined;
  currentTurnAnchor: (sessionId: string) => TranscriptAnchor | null;
  hadLeftPlanModeBy: () => boolean;
  isInternalAgentEvent: () => boolean;
  getSession: (sessionId: string) => unknown;
  getPendingDraft: (sessionId: string) => string | null;
  getFocusedSessions: () => Set<string>;
  getLastUserInputAt: (sessionId: string) => number | null;
  getOpenWork: (sessionId: string) => OpenWork;
  automatedKeysBlocker: (sessionId: string) => string | null;
  listSessions: () => unknown[];
  getActivityReason: (sessionId: string) => unknown;
  getSessionAgentName: (sessionId: string) => string;
  getSessionCliTarget: (sessionId: string) => null;
  getReportedTranscriptPath: (sessionId: string) => string | null;
  write: (sessionId: string, data: string) => void;
  signalUserInterrupt: (sessionId: string) => void;
  isTurnHeldByBackgroundWork: (sessionId: string) => boolean;
  getBackgroundShellOutputBytes: (sessionId: string, shellId: string) => Promise<number | null>;
  getHeldBackgroundShellIds: (sessionId: string) => string[];
  reportsBackgroundCommands: (sessionId: string) => boolean;
}

describe('a running workflow task whose turn ends without its step done', () => {
  const openDatabases: DatabaseType.Database[] = [];
  let runs: AutomationRunRepository;
  let lanes: Swimlane[];
  let workingLane: Swimlane;
  let nextLane: Swimlane;
  let taskId: string;
  /** The second task, once a test adds it (`addOtherWorkflowTask`), or null. */
  let otherTaskId: string | null;
  /** What the second session shows: idle by default, and nothing in these tests moves it. */
  let otherActivity: string;
  let taskCounter = 0;
  let sessionManager: FakeSessionManager;
  let context: IpcContext;
  let workSerial: number;
  let activity: string;
  let currentReply: string | null;
  let replyAt: number;
  let draft: string | null;
  let focused: Set<string>;
  /** The user typing into the terminal: their last input is always just now. */
  let userTyping: boolean;
  /** What the session's hook events still have open (`SessionManager.getOpenWork`). */
  let openWork: OpenWork;
  /** Why the session cannot take automated keys, or null (`automatedKeysBlocker`). */
  let keysBlocker: string | null;
  let notifyDesktop: ReturnType<typeof vi.fn>;
  let notifyPhone: ReturnType<typeof vi.fn>;
  /** What the session shows it is working on; a busy turn by default once it thinks. */
  let activityReason: unknown;
  /** Keys written to the terminal outside a message delivery (the hang check's interrupt). */
  let typed: string[];
  /** The agent's Stop landed and only background work it left holds the session thinking. */
  let heldByBackgroundWork: boolean;
  /** What each background shell's output file holds, by id; absent reads as not known. */
  let outputBytes: Record<string, number>;
  /** The shells the activity engine still holds the session for; the ledger's `openWork` can keep more. */
  let engineHeldShellIds: string[];
  let historyDirectory: string;
  let historyFile: string;

  afterEach(() => {
    resetWorkflowRecoveryForTests();
    stopWorkflowHangCheck();
    fs.rmSync(historyDirectory, { recursive: true, force: true });
    vi.useRealTimers();
    for (const opened of openDatabases.splice(0)) opened.close();
    vi.restoreAllMocks();
  });

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    vi.setSystemTime(new Date('2026-10-25T06:18:00.000Z'));
    vi.clearAllMocks();
    resetAbandonedTurnsForTests();
    resetWorkflowRecoveryForTests();
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    serviceDown = false;
    hoisted.workflowState = 'running';

    const database = openTestDatabase();
    openDatabases.push(database);
    database.exec('PRAGMA foreign_keys = ON');
    runProjectMigrations(database);
    hoisted.database = database;
    // Every column runs an agent, so a turn-end row can run in it.
    lanes = new SwimlaneRepository(database).listAll().map((lane) => ({ ...lane, auto_spawn: true }));
    workingLane = lanes.find((lane) => lane.role === null)!;
    runs = new AutomationRunRepository(database);

    // The runner and recovery keep per-task state in module maps, so each test owns its task.
    taskCounter += 1;
    taskId = `task-${taskCounter}`;
    database
      .prepare('INSERT INTO tasks (id, title, description, swimlane_id, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(taskId, 'Rework the status badges', '', workingLane.id, 0, '2026-10-25T05:00:00.000Z', '2026-10-25T05:00:00.000Z');
    database
      .prepare('INSERT INTO task_moves (id, task_id, from_swimlane_id, to_swimlane_id, origin, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), taskId, null, workingLane.id, 'workflow', null, '2026-10-25T05:30:00.000Z');

    hoisted.task = {
      id: taskId,
      title: 'Rework the status badges',
      description: '',
      labels: [],
      pr_url: null,
      pr_state: null,
      pr_merge_readiness: null,
      archived_at: null,
      session_id: SESSION_ID,
      swimlane_id: workingLane.id,
      agent: 'claude',
      workflow_id: 'workflow-1',
      workflow_project_id: null,
      route_start_swimlane_id: null,
      route_last_swimlane_id: null,
      skipped_swimlane_ids: [],
      wait_swimlane_ids: [],
      automations_disabled: 0,
    };
    nextLane = nextOnRoute(lanes, hoisted.task as never, workingLane.id)!;
    hoisted.rows = [];
    hoisted.otherTask = null;
    otherTaskId = null;
    otherActivity = 'idle';
    // The siblings the recovery reads: none, until a test lists some.
    hoisted.workflowTasks.mockReset();
    hoisted.workflowTasks.mockImplementation(() => []);
    hoisted.repos = {
      tasks: { getById: (id: string) => (hoisted.otherTask !== null && id === hoisted.otherTask.id ? hoisted.otherTask : hoisted.task), list: () => [] },
      swimlanes: { getById: (id: string) => lanes.find((lane) => lane.id === id) ?? null, listAll: () => lanes },
      automations: { getForTrigger: () => hoisted.rows },
      automationRuns: runs,
      taskMoves: new TaskMoveRepository(database),
      attachments: {},
    };

    // The move the step makes: the task is in the target column afterwards,
    // and a move out of the column supersedes the task's turn-end work, as
    // `handleTaskMove` does.
    hoisted.handleTaskMove.mockReset();
    hoisted.handleTaskMove.mockImplementation(async (_context: unknown, input: { taskId: string; targetSwimlaneId: string }) => {
      supersedeTurnEndWork(input.taskId, { exceptOwnGroup: true });
      hoisted.task = { ...hoisted.task, swimlane_id: input.targetSwimlaneId };
    });
    hoisted.check.mockReset();
    hoisted.check.mockImplementation(async (deps: unknown, input: CheckInput) => scriptedCheck(deps, input));
    hoisted.deliverMessageToSession.mockReset();
    hoisted.deliverMessageToSession.mockImplementation(async () => undefined);
    hoisted.retrievalCall.mockReset();
    hoisted.retrievalCall.mockImplementation(async () => (currentReply === null ? null : { text: currentReply, uuid: 'reply', ts: replyAt }));
    // A Text match row the test arms: on its marker, it moves the task as a
    // Move to column row's own move does.
    hoisted.executeTransition.mockReset();
    hoisted.executeTransition.mockImplementation(async (task: { id: string }, _column: unknown, _trigger: string, options: { onlyIds: ReadonlySet<string>; agentReply?: string | null }) => {
      for (const row of hoisted.rows as ColumnAutomation[]) {
        if (!options.onlyIds.has(row.id)) continue;
        const started = { id: randomUUID(), automation: row, taskId: task.id };
        const match = matchFinalLine(row.final_line ?? '', options.agentReply);
        if (!match.met) {
          runs.recordSkipped(started, match.reason);
          continue;
        }
        runs.start(started);
        supersedeTurnEndWork(task.id, { exceptOwnGroup: true });
        hoisted.task = { ...hoisted.task, swimlane_id: nextLane.id };
        runs.finish(started.id, 'succeeded', `Moved to ${nextLane.name}.`);
      }
      return { results: [] };
    });

    workSerial = 41;
    activity = 'idle';
    currentReply = null;
    replyAt = Date.now();
    draft = null;
    focused = new Set();
    userTyping = false;
    openWork = { toolCalls: [], backgroundShells: [], backgroundSubagents: [] };
    keysBlocker = null;
    workflowMemoryGate.resetForTests();
    notifyDesktop = vi.fn();
    notifyPhone = vi.fn();
    activityReason = { kind: 'turn-active' };
    typed = [];
    heldByBackgroundWork = false;
    outputBytes = {};
    engineHeldShellIds = [];
    historyDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-recovery-history-'));
    historyFile = path.join(historyDirectory, 'agent-session-1.jsonl');
    fs.writeFileSync(historyFile, '{}\n');
    stopWorkflowHangCheck();
    sessionManager = Object.assign(new EventEmitter(), {
      setTaskStopped: vi.fn(),
      getActivityCache: () => ({ [SESSION_ID]: activity, ...(otherTaskId !== null ? { [OTHER_SESSION_ID]: otherActivity } : {}) }),
      isLatestTurn: (sessionId: string, serial: number) => (sessionId === SESSION_ID && serial === workSerial)
        || (otherTaskId !== null && sessionId === OTHER_SESSION_ID && serial === OTHER_WORK_SERIAL),
      currentWorkSerial: (sessionId: string) => (otherTaskId !== null && sessionId === OTHER_SESSION_ID ? OTHER_WORK_SERIAL : workSerial),
      currentTurnAnchor: () => ANCHOR,
      hadLeftPlanModeBy: () => false,
      isInternalAgentEvent: () => false,
      getSession: (sessionId: string) => {
        if (sessionId === SESSION_ID) {
          return { id: SESSION_ID, taskId, projectId: PROJECT_ID, status: 'running', transient: false, workflowId: null, agentSessionId: 'agent-session-1', isolatedSwimlaneId: null };
        }
        if (otherTaskId !== null && sessionId === OTHER_SESSION_ID) {
          return { id: OTHER_SESSION_ID, taskId: otherTaskId, projectId: PROJECT_ID, status: 'running', transient: false, workflowId: null, agentSessionId: 'agent-session-1', isolatedSwimlaneId: null };
        }
        return undefined;
      },
      getPendingDraft: () => draft,
      getFocusedSessions: () => focused,
      getLastUserInputAt: () => (userTyping ? Date.now() : null),
      getOpenWork: () => openWork,
      automatedKeysBlocker: () => keysBlocker,
      listSessions: () => [{
        id: SESSION_ID, taskId, projectId: PROJECT_ID, status: 'running', transient: false, workflowId: null,
        agentSessionId: 'agent-session-1', cwd: historyDirectory,
      }],
      getActivityReason: () => activityReason,
      getSessionAgentName: () => 'claude',
      getSessionCliTarget: () => null,
      getReportedTranscriptPath: () => null,
      write: (_sessionId: string, data: string) => { typed.push(data); },
      // The engine's own settling of an interrupt; the tests drive the idle themselves.
      signalUserInterrupt: () => undefined,
      isTurnHeldByBackgroundWork: (sessionId: string) => sessionId === SESSION_ID && heldByBackgroundWork,
      getBackgroundShellOutputBytes: async (_sessionId: string, shellId: string) => outputBytes[shellId] ?? null,
      getHeldBackgroundShellIds: (sessionId: string) => (sessionId === SESSION_ID ? engineHeldShellIds : []),
      reportsBackgroundCommands: () => true,
    });
    context = {
      sessionManager,
      mainWindow: { isDestroyed: () => false },
      projectRepo: { getById: () => ({ path: '/mock/project' }) },
      boardConfigManager: { getBoardProfiles: () => [] },
      terminalSubmitScheduler: { hasPending: () => false },
      desktopNotifier: { notifyWorkflowTask: notifyDesktop },
      mobileBridgeService: { notifyWorkflowTask: notifyPhone },
    } as unknown as IpcContext;
    registerTurnEndAutomations(context);
  });

  /** Lets every pass, attempt and immediate the events started run to its end. */
  async function settle(): Promise<void> {
    for (let round = 0; round < 40; round += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  }

  async function wait(milliseconds: number): Promise<void> {
    await vi.advanceTimersByTimeAsync(milliseconds);
    await settle();
  }

  /** The agent ends a turn with its own Stop: idle first, then the turn end, as the engine emits them. */
  async function endTurn(serial: number, reply: string | null): Promise<void> {
    workSerial = serial;
    activity = 'idle';
    currentReply = reply;
    replyAt = Date.now();
    sessionManager.emit('activity', SESSION_ID, 'idle');
    sessionManager.emit('turn-ended', {
      sessionId: SESSION_ID,
      taskId,
      projectId: PROJECT_ID,
      agentSessionId: 'agent-session-1',
      isolatedSwimlaneId: null,
      turnStartedAt: Date.now() - MINUTE,
      workSerial: serial,
      transcriptAnchor: ANCHOR,
    });
    await settle();
  }

  /** A nudge landed: the agent starts a turn on it. */
  function startTurn(serial: number): void {
    workSerial = serial;
    activity = 'thinking';
    sessionManager.emit('activity', SESSION_ID, 'thinking');
  }

  const nudges = (): string[] => hoisted.deliverMessageToSession.mock.calls.map((call) => (call[1] as { message: string }).message);
  const stallNotices = (): unknown[] => notifyDesktop.mock.calls.filter((call) => (call[0] as { kind: string }).kind === 'stalled');
  const recoveryRows = () => runs.listForTask(taskId).filter((run) => (run.type as string) === 'workflow_recovery');
  /** The nudges tried for one task, a rejected delivery included. */
  const deliveriesTo = (deliveredTaskId: string): number => hoisted.deliverMessageToSession.mock.calls
    .filter((call) => (call[1] as { taskId: string }).taskId === deliveredTaskId).length;

  /**
   * A second workflow task in the same column, with its own session, idle and on
   * its own turn serial. Its rows are written for the run log, whose foreign keys
   * need the task. Returns its id.
   */
  function addOtherWorkflowTask(): string {
    const id = `${taskId}-other`;
    otherTaskId = id;
    const database = hoisted.database as DatabaseType.Database;
    database
      .prepare('INSERT INTO tasks (id, title, description, swimlane_id, position, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(id, 'Add the export button', '', workingLane.id, 1, '2026-10-25T05:00:00.000Z', '2026-10-25T05:00:00.000Z');
    database
      .prepare('INSERT INTO task_moves (id, task_id, from_swimlane_id, to_swimlane_id, origin, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(randomUUID(), id, null, workingLane.id, 'workflow', null, '2026-10-25T05:30:00.000Z');
    hoisted.otherTask = { ...hoisted.task, id, title: 'Add the export button', session_id: OTHER_SESSION_ID };
    return id;
  }

  /** A check that ends because the task moved on: the step gives no verdict, so the pass arms nothing. */
  const NO_VERDICT_CHECK = { ok: false, reason: 'The condition check was stopped because the task moved on.', cause: 'stopped', callId: null };

  /**
   * Holds the next step check open, so a turn-end pass stays running while time
   * passes. Releasing it answers the check with `answer`, or the scripted
   * answer for the reply when none is given.
   */
  function holdNextCheck(answer?: unknown): { release: () => void } {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    hoisted.check.mockImplementationOnce(async (deps: unknown, input: CheckInput) => {
      await gate;
      return answer === undefined ? scriptedCheck(deps, input) : answer;
    });
    return { release };
  }

  it('replays the incident: one nudge at five minutes, and the next turn moves the task with nobody there', async () => {
    await endTurn(41, STALLED_REPLY);

    // Judged stopped before done: no notice, and the idle sweep is held off.
    expect(hoisted.task.swimlane_id).toBe(workingLane.id);
    expect(isUnderWorkflowRecovery(taskId)).toBe(true);
    expect(nudges()).toHaveLength(0);
    expect(notifyDesktop).not.toHaveBeenCalled();

    await wait(RECOVERY_DELAYS_MS[0] - 1_000);
    expect(nudges()).toHaveLength(0);
    await wait(1_000);

    // One line, typed into its terminal: the step, why, and what to do.
    expect(nudges()).toHaveLength(1);
    expect(nudges()[0]).toContain(`The ${workingLane.name} step is not done yet`);
    expect(nudges()[0]).toContain('Carry on from where you stopped.');
    // It answers a "shall I go on?" rather than inviting one.
    expect(nudges()[0]).toContain('Go ahead with this step\'s own work without asking first.');
    // The one way to stop: the agent's own line, for the three things only the owner can settle.
    expect(nudges()[0]).toContain('end on the line "Needs owner: <the question>". Otherwise act on it.');
    expect(nudges()[0]).not.toContain('\n');
    expect(recoveryRows()).toEqual([expect.objectContaining({ status: 'succeeded', detail: 'Recovery 1 of 4: asked the agent to carry on.' })]);

    // The service is back: the agent commits, runs its gate and ends on its marker.
    startTurn(42);
    await endTurn(42, FINISHED_REPLY);

    expect(hoisted.task.swimlane_id).toBe(nextLane.id);
    expect(isUnderWorkflowRecovery(taskId)).toBe(false);
    expect(nudges()).toHaveLength(1);
    expect(notifyDesktop).not.toHaveBeenCalled();
    expect(notifyPhone).not.toHaveBeenCalled();
  });

  it('replays the incident where the column\'s own Text match row moves the task on', async () => {
    hoisted.rows = [{
      id: 'row-on-to-review',
      swimlane_id: workingLane.id,
      name: 'On to the next column',
      type: 'move_to_column',
      trigger: 'turn_end',
      position: 0,
      enabled: true,
      config: { targetColumn: nextLane.name },
      condition: null,
      final_line: MARKER,
      max_runs: null,
      created_at: '2026-01-01T00:00:00.000Z',
      updated_at: '2026-01-01T00:00:00.000Z',
    } satisfies ColumnAutomation];

    await endTurn(41, STALLED_REPLY);
    await wait(RECOVERY_DELAYS_MS[0]);
    expect(nudges()).toHaveLength(1);

    startTurn(42);
    await endTurn(42, FINISHED_REPLY);

    expect(hoisted.task.swimlane_id).toBe(nextLane.id);
    expect(isUnderWorkflowRecovery(taskId)).toBe(false);
    // The row moved it, so the step check had nothing left to do.
    expect(hoisted.handleTaskMove).not.toHaveBeenCalled();
  });

  it('logs a step check that fails, retries it, and a finished turn still moves the task', async () => {
    serviceDown = true;
    await endTurn(41, FINISHED_REPLY);

    // Red before: a check that could not run wrote nothing and armed nothing.
    const failed = runs.listForTask(taskId).find((run) => (run.type as string) === 'workflow_step');
    expect(failed).toEqual(expect.objectContaining({ status: 'failed', condition_met: null }));
    expect(failed?.detail).toContain('The step check could not run');
    expect(isUnderWorkflowRecovery(taskId)).toBe(true);
    expect(hoisted.task.swimlane_id).toBe(workingLane.id);

    // The check works again by the first attempt, which judges the same reply.
    serviceDown = false;
    await wait(RECOVERY_DELAYS_MS[0]);

    expect(hoisted.task.swimlane_id).toBe(nextLane.id);
    expect(nudges()).toHaveLength(0);
    expect(isUnderWorkflowRecovery(taskId)).toBe(false);
  });

  it('in an outage, sends one notice on time and moves the task once the service is back, with nobody there', async () => {
    serviceDown = true;
    await endTurn(41, STALLED_REPLY);

    // The whole schedule passes with every check failing: nothing is nudged,
    // and nothing is spent toward the nudges.
    const schedule = RECOVERY_DELAYS_MS.reduce((total, delay) => total + delay, 0);
    await wait(schedule);
    expect(nudges()).toHaveLength(0);
    expect(stallNotices()).toHaveLength(1);
    expect(notifyPhone).toHaveBeenCalledTimes(1);
    expect(stallNotices()[0]).toEqual([expect.objectContaining({ projectId: PROJECT_ID, taskId, kind: 'stalled' })]);
    // Still recovering: the hourly re-check keeps the session alive for when the service returns.
    expect(isUnderWorkflowRecovery(taskId)).toBe(true);

    // Two more hours of outage: no second notice.
    await wait(2 * OUTAGE_RETRY_MS);
    expect(stallNotices()).toHaveLength(1);

    // The service comes back at night. The next hourly re-check nudges, and the
    // nudged turn finishes the step.
    serviceDown = false;
    await wait(OUTAGE_RETRY_MS);
    expect(nudges()).toHaveLength(1);
    startTurn(42);
    await endTurn(42, FINISHED_REPLY);

    expect(hoisted.task.swimlane_id).toBe(nextLane.id);
    expect(stallNotices()).toHaveLength(1);
  });

  it('gives a nudged turn that fails its next attempt, and the failed nudge does not count', async () => {
    await endTurn(41, STALLED_REPLY);
    await wait(RECOVERY_DELAYS_MS[0]);
    expect(nudges()).toHaveLength(1);

    // The nudged turn fails (an API error): no turn end, back to idle.
    startTurn(42);
    sessionManager.emit('event', SESSION_ID, { type: 'turn_failed', timestamp: Date.now() });
    activity = 'idle';
    currentReply = null;
    sessionManager.emit('activity', SESSION_ID, 'idle');
    await settle();

    expect(recoveryRows()[0]).toEqual(expect.objectContaining({ status: 'failed' }));
    expect(isUnderWorkflowRecovery(taskId)).toBe(true);

    await wait(RECOVERY_DELAYS_MS[1]);
    expect(nudges()).toHaveLength(2);
  });

  /** The gate the agent left running in the background, open in its hook events. */
  function leaveGateRunning(): void {
    openWork = { ...openWork, backgroundShells: [{ id: 'gate-shell', command: 'npm run verify', since: Date.now() }] };
  }

  it('leaves an agent waiting on its own background job alone for an hour, then nudges it to check on it', async () => {
    leaveGateRunning();
    await endTurn(41, BACKGROUND_REPLY);
    expect(isUnderWorkflowRecovery(taskId)).toBe(true);
    // Read from the open shell, with no second check about the wording.
    expect(hoisted.check).toHaveBeenCalledTimes(1);

    await wait(RECOVERY_DELAYS_MS[0]);
    expect(nudges()).toHaveLength(0);

    await wait(WORKING_WAIT_MS - RECOVERY_DELAYS_MS[0]);
    expect(nudges()).toHaveLength(1);
    expect(nudges()[0]).toContain('Check on the work you left running');
  });

  // Antigravity's hold: a command whose end nobody reported kept the task an hour.
  it('waits no longer than the time limit of the work left open, when all of it has one', async () => {
    const held = { id: 'background-work', command: null, since: Date.now(), expiresAt: Date.now() + 30 * MINUTE };
    openWork = { ...openWork, backgroundShells: [held] };
    await endTurn(41, BACKGROUND_REPLY);

    await wait(31 * MINUTE);
    expect(nudges()).toHaveLength(0);
    // The limit closed it, with no turn end to say so.
    openWork = { ...openWork, backgroundShells: [] };
    await wait(MINUTE);
    expect(nudges()).toHaveLength(1);
  });

  it('keeps the full hour when any of the work left open has no time limit', async () => {
    openWork = {
      ...openWork,
      backgroundShells: [
        { id: 'background-work', command: null, since: Date.now(), expiresAt: Date.now() + 30 * MINUTE },
        { id: 'gate-shell', command: 'npm run verify', since: Date.now() },
      ],
    };
    await endTurn(41, BACKGROUND_REPLY);

    await wait(WORKING_WAIT_MS - MINUTE);
    expect(nudges()).toHaveLength(0);
    await wait(MINUTE);
    expect(nudges()).toHaveLength(1);
  });

  // Red before: "still working" came from the reply's wording, so the same
  // words with nothing left running waited an hour on a gate that was gone.
  it('nudges an agent whose reply says it waits on a gate that is not running, on the first step', async () => {
    await endTurn(41, BACKGROUND_REPLY);

    await wait(RECOVERY_DELAYS_MS[0]);
    expect(nudges()).toHaveLength(1);
    expect(nudges()[0]).toContain('Carry on from where you stopped.');
  });

  it('judges the turn the background job woke the agent for, and does not nudge', async () => {
    leaveGateRunning();
    await endTurn(41, BACKGROUND_REPLY);
    await wait(20 * MINUTE);

    // The gate finished and woke the agent, which ended on its marker.
    openWork = { ...openWork, backgroundShells: [] };
    startTurn(42);
    await endTurn(42, FINISHED_REPLY);

    expect(hoisted.task.swimlane_id).toBe(nextLane.id);
    await wait(WORKING_WAIT_MS);
    expect(nudges()).toHaveLength(0);
  });

  /**
   * The agent's Stop lands with a background command still alive: the engine
   * reports the turn end held, as for the hung `python3 -` a subagent left,
   * which held a finished task nearly nine hours with its exit line unread.
   */
  async function endHeldTurn(serial: number, reply: string | null): Promise<void> {
    workSerial = serial;
    activity = 'thinking';
    heldByBackgroundWork = true;
    currentReply = reply;
    replyAt = Date.now();
    sessionManager.emit('turn-ended-held', {
      sessionId: SESSION_ID,
      taskId,
      projectId: PROJECT_ID,
      agentSessionId: 'agent-session-1',
      isolatedSwimlaneId: null,
      turnStartedAt: Date.now() - MINUTE,
      workSerial: serial,
      transcriptAnchor: ANCHOR,
    });
    await settle();
  }

  /** The command a subagent left, waiting on stdin that never comes. */
  function leaveHungCommand(ageMs: number): void {
    openWork = {
      ...openWork,
      backgroundShells: [{ id: 'bzmas9lu2', command: 'python3 - <<\'EOF\' 2>/dev/null || node -e "console.log(\'no python\')"', since: Date.now() - ageMs }],
    };
    outputBytes = { bzmas9lu2: 0 };
    engineHeldShellIds = ['bzmas9lu2'];
  }

  /** The agent stops its command: the engine drains it and the ledger closes it. */
  function stopHungCommand(): void {
    openWork = { ...openWork, backgroundShells: [] };
    engineHeldShellIds = [];
    heldByBackgroundWork = false;
  }

  describe('a Stop held by background work the agent left', () => {
    it('judges the finished reply at the Stop, holds the move, and nudges at once naming the command and whose it is', async () => {
      leaveHungCommand(10 * MINUTE);
      await endHeldTurn(41, FINISHED_REPLY);
      await wait(0);

      // Done, but a move would leave the hung command running with no agent.
      expect(hoisted.task.swimlane_id).toBe(workingLane.id);
      expect(hoisted.handleTaskMove).not.toHaveBeenCalled();
      const step = runs.listForTask(taskId).find((run) => (run.type as string) === 'workflow_step');
      expect(step?.detail).toContain('Step done. Held:');
      expect(step?.detail).toContain('bzmas9lu2');

      expect(nudges()).toHaveLength(1);
      const nudge = nudges()[0];
      expect(nudge).toContain(`moves on to ${nextLane.name}`);
      expect(nudge).toContain('bzmas9lu2');
      expect(nudge).toContain('python3 -');
      expect(nudge).toContain('running 10 min, output file 0 bytes');
      expect(nudge).toContain('It is this session\'s own work, even if a subagent started it.');
      expect(nudge).toContain('kangentic_mark_background_service');
      // #803: a shell whose end Kangentic missed held the move until the agent marked it.
      expect(nudge).toContain('or has already ended');
      expect(nudge).toContain('Then end your turn.');
      // Typed as keystrokes: one line, under the paste threshold.
      expect(nudge).not.toContain('\n');
      expect(nudge.length).toBeLessThan(1000);
    });

    // An agent with no declared background commands (Antigravity) is never offered the tool.
    it('never tells an agent that is not offered the service tool to call it', async () => {
      sessionManager.reportsBackgroundCommands = () => false;
      leaveHungCommand(10 * MINUTE);
      await endHeldTurn(41, FINISHED_REPLY);
      await wait(0);

      expect(nudges()).toHaveLength(1);
      expect(nudges()[0]).not.toContain('kangentic_mark_background_service');
      expect(nudges()[0]).toContain('Otherwise let it finish. Then end your turn.');
    });

    it('moves the task at the next Stop with nothing left running, whatever that reply says', async () => {
      leaveHungCommand(10 * MINUTE);
      await endHeldTurn(41, FINISHED_REPLY);
      await wait(0);
      expect(nudges()).toHaveLength(1);

      // The agent stops its command and says so, without repeating its exit line.
      stopHungCommand();
      startTurn(42);
      await endTurn(42, 'Stopped bzmas9lu2: it was waiting on stdin.');

      expect(hoisted.task.swimlane_id).toBe(nextLane.id);
      expect(isUnderWorkflowRecovery(taskId)).toBe(false);
      // One check paid for, at the held Stop. The release moves with none.
      expect(hoisted.check).toHaveBeenCalledTimes(1);
    });

    it('does not move on a reply that ends on the Needs owner line: the owner is asked', async () => {
      leaveHungCommand(10 * MINUTE);
      await endHeldTurn(41, FINISHED_REPLY);
      await wait(0);

      stopHungCommand();
      startTurn(42);
      await endTurn(42, QUESTION_REPLY);

      expect(hoisted.task.swimlane_id).toBe(workingLane.id);
      expect(isUnderWorkflowRecovery(taskId)).toBe(false);
      expect(notifyDesktop).toHaveBeenCalledWith(expect.objectContaining({ kind: 'waiting' }));
    });

    it('a reply not done with the command open waits from when the command started, so a long-hung one is nudged at once', async () => {
      // The agent believed its hung `python -` was a migration build and
      // waited on it; nothing it waited on would wake it. Counted from the
      // verdict, each new turn on the same command restarted the hour.
      leaveHungCommand(WORKING_WAIT_MS - 10 * MINUTE);
      await endHeldTurn(41, BACKGROUND_REPLY);

      await wait(10 * MINUTE - 1_000);
      expect(nudges()).toHaveLength(0);
      await wait(1_000);

      expect(nudges()).toHaveLength(1);
      expect(nudges()[0]).toContain('Check on the work you left running');
      expect(nudges()[0]).toContain('bzmas9lu2');
      expect(nudges()[0]).toContain('If it waits on input or is no longer needed, stop it.');
    });

    it('a working verdict whose command then ends with no turn of its own is a stall on the schedule, not an hour', async () => {
      leaveHungCommand(MINUTE);
      await endHeldTurn(41, BACKGROUND_REPLY);

      // The command ends; the drain's turn end is the same turn, already judged.
      stopHungCommand();
      activity = 'idle';
      sessionManager.emit('activity', SESSION_ID, 'idle');
      sessionManager.emit('turn-ended', {
        sessionId: SESSION_ID,
        taskId,
        projectId: PROJECT_ID,
        agentSessionId: 'agent-session-1',
        isolatedSwimlaneId: null,
        turnStartedAt: Date.now() - MINUTE,
        workSerial: 41,
        transcriptAnchor: ANCHOR,
        heldReported: true,
      });
      await settle();
      // Judged once, at the held Stop.
      expect(hoisted.check).toHaveBeenCalledTimes(1);

      await wait(RECOVERY_DELAYS_MS[0]);
      expect(nudges()).toHaveLength(1);
      expect(nudges()[0]).toContain('Carry on from where you stopped.');
    });

    it('moves a done task whose only open shell is one the engine already drained on a guess', async () => {
      // The ledger keeps a shell the engine dropped until its real end, and
      // that end can be lost. Held on such a shell, the move would never run:
      // the hold reads only the shells the engine still holds.
      leaveHungCommand(10 * MINUTE);
      engineHeldShellIds = [];

      await endTurn(41, FINISHED_REPLY);

      expect(hoisted.task.swimlane_id).toBe(nextLane.id);
      expect(nudges()).toHaveLength(0);
    });

    it('pays for no second check on a wake that repeats the working verdict, and judges one with a new last line', async () => {
      // A Monitor's every event can wake the agent for a turn of its own,
      // each with its own held Stop. Answered with the same last line, it
      // could only be judged the same.
      leaveHungCommand(MINUTE);
      await endHeldTurn(41, BACKGROUND_REPLY);
      expect(hoisted.check).toHaveBeenCalledTimes(1);

      startTurn(42);
      await endHeldTurn(42, BACKGROUND_REPLY);
      expect(hoisted.check).toHaveBeenCalledTimes(1);

      // The agent's exit line, with the command still open: judged, and the move held.
      startTurn(43);
      await endHeldTurn(43, FINISHED_REPLY);
      expect(hoisted.check).toHaveBeenCalledTimes(2);
      expect(hoisted.task.swimlane_id).toBe(workingLane.id);
      expect(runs.listForTask(taskId).some((run) => (run.type as string) === 'workflow_step' && (run.detail ?? '').startsWith('Step done. Held:'))).toBe(true);
    });
  });

  it('sends the notice at once for the agent\'s own Needs owner line, nudges nothing, and lets the idle sweep apply', async () => {
    await endTurn(41, QUESTION_REPLY);

    expect(notifyDesktop).toHaveBeenCalledTimes(1);
    expect(notifyDesktop).toHaveBeenCalledWith(expect.objectContaining({ kind: 'waiting', sessionId: SESSION_ID, reason: OWNER_QUESTION }));
    // The phone's notice names the waiting session, so it can wait for the task's Design agent (#1457).
    expect(notifyPhone).toHaveBeenCalledWith(expect.objectContaining({ detail: `Waiting on you: ${OWNER_QUESTION}`, waitingSessionId: SESSION_ID }));
    expect(isUnderWorkflowRecovery(taskId)).toBe(false);
    // Only the owner can settle it, so the card wears the pennant.
    expect(sessionManager.setTaskStopped).toHaveBeenLastCalledWith(taskId, 'turn');
    // Read in code: no check is paid for the line.
    expect(hoisted.check).not.toHaveBeenCalled();

    await wait(3 * 60 * MINUTE);
    expect(nudges()).toHaveLength(0);
  });

  // The owner's rule: whether a stall needs the owner is the agent's own call.
  // A question with no Needs owner line is a stall like any other, and its
  // nudge tells the agent how to say so if only the owner can settle it.
  it('nudges a question that does not end on the Needs owner line, and tells nobody', async () => {
    await endTurn(41, 'Two layouts would work here. Which one do you want: the side panel or the drawer?');

    expect(notifyDesktop).not.toHaveBeenCalled();
    await wait(RECOVERY_DELAYS_MS[0]);
    expect(nudges()).toHaveLength(1);
    expect(nudges()[0]).toContain('"Needs owner: <the question>"');

    // The agent names it the one way that stops the workflow: the notice goes out then.
    startTurn(42);
    await endTurn(42, QUESTION_REPLY);
    expect(notifyDesktop).toHaveBeenCalledWith(expect.objectContaining({ kind: 'waiting', reason: OWNER_QUESTION }));
    expect(isUnderWorkflowRecovery(taskId)).toBe(false);
  });

  it('answers a gate the memory reaper stopped: memory is back, run it again, one run at a time', async () => {
    await endTurn(41, REAPED_REPLY);
    await wait(RECOVERY_DELAYS_MS[0]);

    expect(nudges()).toHaveLength(1);
    expect(nudges()[0]).toContain('The machine has memory to spare again');
    expect(nudges()[0]).toContain('one run at a time');
    // Never the general "carry on" when the blocker is known.
    expect(nudges()[0]).not.toContain('Carry on from where you stopped.');
  });

  // The claim is the agent's own, so the nudge has it checked: a wrong claim
  // told "not this step's to fix" would leave a regression the step made.
  it('tells an agent whose failures it says also happen on main to check that, record those, and fix the rest', async () => {
    hoisted.task = { ...hoisted.task, resolved_base_branch: 'main' };
    await endTurn(41, 'Three tests fail, and two of them fail on main too on a clean checkout. The gate is not green.');
    await wait(RECOVERY_DELAYS_MS[0]);

    expect(nudges()[0]).toContain('Run the failing tests on a separate clean checkout of main to check, leaving this branch as it is.');
    expect(nudges()[0]).toContain('Record the ones that fail there too, and that main fails them: those are not this step\'s to fix.');
    expect(nudges()[0]).toContain('Fix any that pass on main, then carry on.');
  });

  it('holds a nudge while memory reads low, spends nothing, and sends it once memory recovers', async () => {
    // The sampler's minute tick, as the app feeds the gate.
    let remainingBytes = LOW_COMMIT_BYTES;
    let sampling = true;
    const tick = (): void => {
      if (!sampling) return;
      workflowMemoryGate.onSample(windowsSample(remainingBytes));
      setTimeout(tick, MINUTE);
    };
    tick();
    try {
      await endTurn(41, REAPED_REPLY);
      await wait(RECOVERY_DELAYS_MS[0] + 30 * MINUTE);

      // Nothing typed into low memory, and one row says why.
      expect(nudges()).toHaveLength(0);
      expect(recoveryRows().filter((run) => run.detail?.includes('held while memory is low'))).toHaveLength(1);

      // Memory recovers: the held nudge goes on the next look, as the first of four.
      remainingBytes = RECOVERED_COMMIT_BYTES;
      await wait(HOLD_RECHECK_MS + MINUTE);
      expect(nudges()).toHaveLength(1);
      expect(nudges()[0]).toContain('(8.0 GB free)');
      expect(recoveryRows().some((run) => run.detail === 'Recovery 1 of 4: asked the agent to carry on.')).toBe(true);
    } finally {
      sampling = false;
    }
  });

  // The one question in a real board's workflow history asked to go on with
  // the step's own work, and the person answered by moving the card on.
  it('nudges an agent that only asks whether to go on with its own work, and tells nobody', async () => {
    await endTurn(41, 'The review fixes are in, but nothing is committed yet. Should I commit and run the gate now?');

    expect(notifyDesktop).not.toHaveBeenCalled();
    expect(isUnderWorkflowRecovery(taskId)).toBe(true);
    await wait(RECOVERY_DELAYS_MS[0]);
    expect(nudges()).toHaveLength(1);
    expect(nudges()[0]).toContain('without asking first');
  });

  it('sends exactly one notice when four nudged turns run and still do not finish, then lets the idle sweep apply', async () => {
    await endTurn(41, STALLED_REPLY);
    for (let attempt = 0; attempt < RECOVERY_DELAYS_MS.length; attempt += 1) {
      await wait(RECOVERY_DELAYS_MS[attempt]);
      expect(nudges()).toHaveLength(attempt + 1);
      startTurn(42 + attempt);
      await endTurn(42 + attempt, STALLED_REPLY);
    }

    expect(stallNotices()).toHaveLength(1);
    expect(isUnderWorkflowRecovery(taskId)).toBe(false);
    // Nothing more: no fifth nudge, no second notice.
    await wait(5 * OUTAGE_RETRY_MS);
    expect(nudges()).toHaveLength(RECOVERY_DELAYS_MS.length);
    expect(stallNotices()).toHaveLength(1);
    // The latch is in the run log, so a restart sends it no second time.
    resetWorkflowRecoveryForTests();
    replyAt = Date.now() - MINUTE;
    await catchUpAfterResume(context, { sessionId: SESSION_ID, taskId, projectId: PROJECT_ID, agentSessionId: 'agent-session-1', isolatedSwimlaneId: null, workSerial });
    await settle();
    await wait(2 * OUTAGE_RETRY_MS);
    expect(stallNotices()).toHaveLength(1);
    expect(nudges()).toHaveLength(RECOVERY_DELAYS_MS.length);
  });

  // Red before: once a task had stalled, recovery read its run log as spent
  // for the rest of the visit, so a second stop on the same task was silent.
  it('starts over after a stall when a turn it did not start stops again: new nudges, and one notice for the new stall', async () => {
    await endTurn(41, STALLED_REPLY);
    for (let attempt = 0; attempt < RECOVERY_DELAYS_MS.length; attempt += 1) {
      await wait(RECOVERY_DELAYS_MS[attempt]);
      startTurn(42 + attempt);
      await endTurn(42 + attempt, STALLED_REPLY);
    }
    expect(stallNotices()).toHaveLength(1);
    expect(isUnderWorkflowRecovery(taskId)).toBe(false);

    // Morning: the user types "continue" and leaves. The agent stops again.
    await wait(6 * OUTAGE_RETRY_MS);
    startTurn(60);
    await endTurn(60, STALLED_REPLY);

    expect(isUnderWorkflowRecovery(taskId)).toBe(true);
    expect(runs.listForTask(taskId).some((run) => (run.type as string) === 'workflow_recovery_start')).toBe(true);
    await wait(RECOVERY_DELAYS_MS[0]);
    expect(nudges()).toHaveLength(RECOVERY_DELAYS_MS.length + 1);

    // That one runs out too: its own notice, once.
    startTurn(61);
    await endTurn(61, STALLED_REPLY);
    for (let attempt = 1; attempt < RECOVERY_DELAYS_MS.length; attempt += 1) {
      await wait(RECOVERY_DELAYS_MS[attempt]);
      startTurn(62 + attempt);
      await endTurn(62 + attempt, STALLED_REPLY);
    }
    expect(nudges()).toHaveLength(2 * RECOVERY_DELAYS_MS.length);
    expect(stallNotices()).toHaveLength(2);
  });

  it('carries its recovery on through the turns its own nudges start, so they never start it over', async () => {
    await endTurn(41, STALLED_REPLY);
    await wait(RECOVERY_DELAYS_MS[0]);
    startTurn(42);
    await endTurn(42, STALLED_REPLY);

    expect(runs.listForTask(taskId).some((run) => (run.type as string) === 'workflow_recovery_start')).toBe(false);
    // The second attempt comes on the schedule's second step, not the first.
    await wait(RECOVERY_DELAYS_MS[0]);
    expect(nudges()).toHaveLength(1);
    await wait(RECOVERY_DELAYS_MS[1] - RECOVERY_DELAYS_MS[0]);
    expect(nudges()).toHaveLength(2);
  });

  it('holds a nudge off while the user is typing into the terminal, without holding off the schedule', async () => {
    userTyping = true;
    await endTurn(41, STALLED_REPLY);

    // Typing the whole night: every attempt is held through to the next one's
    // turn, the last through an hour, and the notice still goes out.
    const schedule = RECOVERY_DELAYS_MS.reduce((total, delay) => total + delay, 0);
    await wait(schedule + OUTAGE_RETRY_MS + 2 * MINUTE);
    expect(nudges()).toHaveLength(0);
    expect(stallNotices()).toHaveLength(1);
    expect(recoveryRows().some((run) => run.detail?.includes('held off, you typed into it in the last few minutes'))).toBe(true);
    // A held attempt reuses its verdict: the step was judged at the turn end only.
    expect(hoisted.check).toHaveBeenCalledTimes(2);

    // The user leaves: the next look nudges.
    userTyping = false;
    await wait(OUTAGE_RETRY_MS);
    expect(nudges()).toHaveLength(1);
  });

  // Red before: a terminal left on screen held one task an hour overnight with
  // nobody at the keys.
  it('does not take a terminal left on screen for the user', async () => {
    focused = new Set([SESSION_ID]);
    await endTurn(41, STALLED_REPLY);
    await wait(RECOVERY_DELAYS_MS[0]);
    expect(nudges()).toHaveLength(1);
  });

  it('holds a nudge while the session cannot take keys, and tells the owner of a call left open on an idle agent', async () => {
    // The lost prompt: the engine reads idle, and a tool call has no end.
    openWork = { ...openWork, toolCalls: [{ id: 'artifact-call', tool: 'Artifact', since: Date.now() }] };
    keysBlocker = 'the Artifact tool call has not ended';
    await endTurn(41, STALLED_REPLY);

    await wait(RECOVERY_DELAYS_MS[0]);
    expect(nudges()).toHaveLength(0);
    expect(isUnderWorkflowRecovery(taskId)).toBe(true);

    // Still open past ten minutes (`OPEN_CALL_NOTICE_MS`): most likely a
    // prompt nobody answered. The owner is told, and nothing was ever typed
    // into it.
    await wait(6 * MINUTE);
    expect(nudges()).toHaveLength(0);
    expect(notifyDesktop).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'waiting',
      reason: 'it may be waiting on a permission prompt for Artifact, which nothing has answered.',
    }));
    expect(isUnderWorkflowRecovery(taskId)).toBe(false);
  });

  it('records keys that reached a permission prompt as their own outcome, and does not count them', async () => {
    const { KeysReachedPermissionPromptError } = await import('../../src/main/pty/automated-keys-guard');
    hoisted.deliverMessageToSession.mockRejectedValueOnce(new KeysReachedPermissionPromptError());
    await endTurn(41, STALLED_REPLY);
    await wait(RECOVERY_DELAYS_MS[0]);

    expect(recoveryRows()).toEqual([expect.objectContaining({
      status: 'failed',
      detail: 'Recovery 1 of 4: the nudge\'s keys reached a permission prompt, so they may have answered it. It does not count.',
    })]);
    // The next look comes a minute on, still as the first of four.
    await wait(HOLD_RECHECK_MS + 1_000);
    expect(nudges()).toHaveLength(2);
    expect(recoveryRows().some((run) => run.detail === 'Recovery 1 of 4: asked the agent to carry on.')).toBe(true);
  });

  it('does not nudge while the user has text typed into the prompt', async () => {
    draft = 'half a thought';
    await endTurn(41, STALLED_REPLY);
    await wait(RECOVERY_DELAYS_MS[0] + RECOVERY_DELAYS_MS[1] - MINUTE);
    expect(nudges()).toHaveLength(0);

    draft = null;
    await wait(2 * MINUTE);
    expect(nudges()).toHaveLength(1);
  });

  it('does not nudge an agent at a permission prompt', async () => {
    await endTurn(41, STALLED_REPLY);
    activity = 'permission';
    await wait(RECOVERY_DELAYS_MS[0]);

    expect(nudges()).toHaveLength(0);
    expect(isUnderWorkflowRecovery(taskId)).toBe(false);
  });

  it('cancels a pending recovery when the workflow is paused', async () => {
    await endTurn(41, STALLED_REPLY);
    expect(isUnderWorkflowRecovery(taskId)).toBe(true);

    cancelWorkflowRecovery('workflow-1');
    hoisted.workflowState = 'paused';
    await wait(3 * 60 * MINUTE);

    expect(isUnderWorkflowRecovery(taskId)).toBe(false);
    expect(nudges()).toHaveLength(0);
    expect(notifyDesktop).not.toHaveBeenCalled();
  });

  it('after a person resumes a parked task, judges it again within one step of its schedule', async () => {
    await endTurn(41, STALLED_REPLY);
    expect(isUnderWorkflowRecovery(taskId)).toBe(true);

    // Recovery's memory goes, the run log stays. A person resumes the
    // session, whose reply the step check already judged.
    resetWorkflowRecoveryForTests();
    replyAt = Date.now() - MINUTE;
    await wait(10 * MINUTE);
    await catchUpAfterResume(context, { sessionId: SESSION_ID, taskId, projectId: PROJECT_ID, agentSessionId: 'agent-session-1', isolatedSwimlaneId: null, workSerial, resumedBy: 'user' });
    await settle();

    expect(isUnderWorkflowRecovery(taskId)).toBe(true);
    await wait(RECOVERY_DELAYS_MS[0]);
    expect(nudges()).toHaveLength(1);
    expect(nudges()[0]).not.toContain('Kangentic restarted');
  });

  // Red before: the rebuilt recovery counted its 24 hours from the first attempt in the run log, so
  // the pause (or a wait at a usage limit) spent it: no nudge, no notice.
  it.each([
    ['a step check already judged', true],
    ['no step check has judged yet', false],
  ])('after a person resumes a task paused for over a day, goes on from the nudges it had, for a reply %s', async (_label, isJudged) => {
    await endTurn(41, STALLED_REPLY);
    await wait(RECOVERY_DELAYS_MS[0]);
    startTurn(42);
    await endTurn(42, STALLED_REPLY);
    expect(nudges()).toHaveLength(1);

    resetWorkflowRecoveryForTests();
    replyAt = Date.now() - MINUTE;
    await wait(30 * 60 * MINUTE);
    if (!isJudged) replyAt = Date.now();
    await catchUpAfterResume(context, { sessionId: SESSION_ID, taskId, projectId: PROJECT_ID, agentSessionId: 'agent-session-1', isolatedSwimlaneId: null, workSerial, resumedBy: 'user' });
    await settle();
    expect(isUnderWorkflowRecovery(taskId)).toBe(true);

    await wait(RECOVERY_DELAYS_MS[1]);
    expect(nudges()).toHaveLength(2);
    expect(recoveryRows().some((run) => run.detail?.includes('Recovery 2 of 4'))).toBe(true);
  });

  // Red before: recovery kept each task's pre-quit "work left running" verdict
  // and waited an hour on a gate that died with the quit.
  it('after Kangentic restarts the agent, drops the old working verdict and nudges at once, saying its background commands stopped', async () => {
    leaveGateRunning();
    await endTurn(41, BACKGROUND_REPLY);
    expect(nudges()).toHaveLength(0);

    // The app quits and relaunches: the gate died with the old process, and
    // the resumed session has nothing open.
    resetWorkflowRecoveryForTests();
    openWork = { toolCalls: [], backgroundShells: [], backgroundSubagents: [] };
    replyAt = Date.now() - MINUTE;
    await wait(30 * MINUTE);
    await catchUpAfterResume(context, { sessionId: SESSION_ID, taskId, projectId: PROJECT_ID, agentSessionId: 'agent-session-1', isolatedSwimlaneId: null, workSerial, resumedBy: 'recovery' });
    await settle();
    await wait(1_000);

    expect(nudges()).toHaveLength(1);
    expect(nudges()[0]).toContain('Kangentic restarted, so the background commands you started before it (such as a gate run) were stopped. Start them again.');
    // A fresh recovery, from its first step, with a row that says why.
    expect(runs.listForTask(taskId).some((run) => (run.type as string) === 'workflow_recovery_start'
      && run.detail?.includes('Kangentic started this agent again after a restart'))).toBe(true);
    expect(recoveryRows().some((run) => run.detail === 'Recovery 1 of 4: asked the agent to carry on.')).toBe(true);

    // Said once: the next nudge does not repeat it.
    startTurn(42);
    await endTurn(42, STALLED_REPLY);
    await wait(RECOVERY_DELAYS_MS[1]);
    expect(nudges()).toHaveLength(2);
    expect(nudges()[1]).not.toContain('Kangentic restarted');
  });

  // A turn that never ends keeps the session busy at every attempt. Recovery
  // looks again each step, but only until its day is up.
  it('stops looking at a session that stays busy past the 24-hour limit', async () => {
    await endTurn(41, STALLED_REPLY);
    startTurn(42);

    await wait(23 * 60 * MINUTE);
    expect(isUnderWorkflowRecovery(taskId)).toBe(true);

    await wait(2 * 60 * MINUTE);
    expect(isUnderWorkflowRecovery(taskId)).toBe(false);
    expect(nudges()).toHaveLength(0);
  });

  it('cancels recovery when the task moves on by any other hand', async () => {
    await endTurn(41, STALLED_REPLY);

    supersedeTurnEndWork(taskId);
    await wait(3 * 60 * MINUTE);

    expect(isUnderWorkflowRecovery(taskId)).toBe(false);
    expect(nudges()).toHaveLength(0);
  });

  // Red before: the attempt cleared the working wait before it held, so the
  // hold's re-check read a wait that was new and armed another hour.
  it('holds a working wait that ran out for a minute while the user is there, not for another hour', async () => {
    userTyping = true;
    leaveGateRunning();
    await endTurn(41, BACKGROUND_REPLY);

    // The hour runs out with the user in the terminal: the nudge is held.
    await wait(WORKING_WAIT_MS + 1_000);
    expect(nudges()).toHaveLength(0);
    expect(isUnderWorkflowRecovery(taskId)).toBe(true);

    // The user leaves. The next look is a minute on, and it nudges.
    userTyping = false;
    await wait(HOLD_RECHECK_MS + 1_000);
    expect(nudges()).toHaveLength(1);
    expect(nudges()[0]).toContain('Check on the work you left running');
  });

  // Red before: the attempt ended the working wait before any of its holds, not
  // only the presence check's. A hold after that (the keys guard, the memory
  // gate) left the next try reading a wait that was new, and armed another hour.
  describe('a working wait that ran out, held by something after the presence check', () => {
    const holds = [
      {
        name: 'memory reads low',
        hold: (): void => workflowMemoryGate.onSample(windowsSample(LOW_COMMIT_BYTES)),
        clear: (): void => workflowMemoryGate.onSample(windowsSample(RECOVERED_COMMIT_BYTES)),
      },
      {
        name: 'the gate is busy with another task\'s nudge',
        hold: (): void => { expect(workflowMemoryGate.tryAcquire('task:another', 'session-another').go).toBe(true); },
        clear: (): void => workflowMemoryGate.release('task:another'),
      },
      {
        name: 'the session cannot take keys',
        hold: (): void => { keysBlocker = 'the Artifact tool call has not ended'; },
        clear: (): void => { keysBlocker = null; },
      },
    ];

    it.each(holds)('nudges within two minutes of the hold clearing, not an hour later, when $name', async ({ hold, clear }) => {
      leaveGateRunning();
      await endTurn(41, BACKGROUND_REPLY);
      const presenceChecks = vi.spyOn(sessionManager, 'getPendingDraft');

      // The hold is in place a second before the hour is up, so it is there when the wait runs out.
      await wait(WORKING_WAIT_MS - 1_000);
      hold();
      presenceChecks.mockClear();
      await wait(2_000);

      // The attempt came, got past the presence check, and was held after it.
      expect(presenceChecks).toHaveBeenCalled();
      expect(nudges()).toHaveLength(0);
      expect(isUnderWorkflowRecovery(taskId)).toBe(true);

      clear();
      await wait(2 * HOLD_RECHECK_MS);
      expect(nudges()).toHaveLength(1);
      expect(nudges()[0]).toContain('Check on the work you left running');
    });
  });

  // The user is taken to be there for five minutes after their last input
  // (`PRESENCE_WINDOW_MS`). The ages are written out, one minute either side.
  describe('the window in which the user\'s last input holds a nudge', () => {
    /** The user last typed this long before the first attempt comes due. */
    function userLastTypedBeforeTheFirstAttempt(milliseconds: number): ReturnType<typeof vi.fn> {
      const typedAt = Date.now() + RECOVERY_DELAYS_MS[0] - milliseconds;
      const lastInput = vi.fn(() => typedAt);
      sessionManager.getLastUserInputAt = lastInput;
      return lastInput;
    }

    it('does not hold a nudge for input six minutes old', async () => {
      const lastInput = userLastTypedBeforeTheFirstAttempt(6 * MINUTE);
      await endTurn(41, STALLED_REPLY);

      await wait(RECOVERY_DELAYS_MS[0] + 1_000);

      expect(lastInput).toHaveBeenCalled();
      expect(nudges()).toHaveLength(1);
    });

    it('holds a nudge for input four minutes old, and sends it once the input has aged past the window', async () => {
      const lastInput = userLastTypedBeforeTheFirstAttempt(4 * MINUTE);
      await endTurn(41, STALLED_REPLY);

      await wait(RECOVERY_DELAYS_MS[0] + 1_000);
      expect(lastInput).toHaveBeenCalled();
      expect(nudges()).toHaveLength(0);
      expect(isUnderWorkflowRecovery(taskId)).toBe(true);

      // The input is old enough two looks on, and nothing else holds the nudge.
      await wait(3 * HOLD_RECHECK_MS);
      expect(nudges()).toHaveLength(1);
    });
  });

  // The siblings a nudge names (`landedSiblings`): tasks of the same workflow
  // whose PR merged into this task's base branch since this step began.
  describe('the siblings a nudge names as merged', () => {
    /** Before this task entered its column (its first move into it is at 05:30), and after. */
    const ARCHIVED_BEFORE_THE_VISIT = '2026-10-25T05:00:00.000Z';
    const ARCHIVED_DURING_THE_VISIT = '2026-10-25T06:00:00.000Z';

    /** A task of the same workflow, as the board lists it: merged into main and archived during the visit unless a field says otherwise. */
    function sibling(fields: Record<string, unknown>): { projectId: string; task: Record<string, unknown> } {
      return {
        projectId: PROJECT_ID,
        task: {
          id: `sibling-${String(fields.display_id)}`,
          title: 'A sibling',
          pr_state: 'merged',
          archived_at: ARCHIVED_DURING_THE_VISIT,
          resolved_base_branch: 'main',
          base_branch: 'main',
          ...fields,
        },
      };
    }

    beforeEach(() => {
      hoisted.task = { ...hoisted.task, resolved_base_branch: 'main', base_branch: 'main' };
    });

    it('names only a sibling that merged into this task\'s base branch since the visit began', async () => {
      hoisted.workflowTasks.mockImplementation(() => [
        sibling({ display_id: 11, title: 'Pipeline stages' }),
        // The base is the resolved one, else the configured one.
        sibling({ display_id: 12, title: 'Export button', resolved_base_branch: null }),
        sibling({ display_id: 13, title: 'Develop work', resolved_base_branch: 'develop' }),
        sibling({ display_id: 14, title: 'Archived early', archived_at: ARCHIVED_BEFORE_THE_VISIT }),
        sibling({ display_id: 15, title: 'Still open', pr_state: 'open' }),
        sibling({ display_id: 16, title: 'No PR', pr_state: null }),
        sibling({ display_id: 17, title: 'On the board', archived_at: null }),
        // This task itself, listed with its workflow's other tasks.
        sibling({ display_id: 18, title: 'Rework the status badges', id: taskId }),
      ]);
      await endTurn(41, STALLED_REPLY);

      await wait(RECOVERY_DELAYS_MS[0]);

      expect(nudges()).toHaveLength(1);
      expect(nudges()[0].match(/Task #\d+/g)).toEqual(['Task #11', 'Task #12']);
      expect(nudges()[0]).toContain('Task #11 (Pipeline stages) merged into main since this step began.');
      expect(nudges()[0]).toContain('Task #12 (Export button) merged into main since this step began.');
      // A fact, not an order: the general instruction still goes with it.
      expect(nudges()[0]).toContain('Carry on from where you stopped.');
    });

    it('reads the siblings from the project the workflow lives in', async () => {
      hoisted.task = { ...hoisted.task, workflow_project_id: 'home-project' };
      await endTurn(41, STALLED_REPLY);

      await wait(RECOVERY_DELAYS_MS[0]);

      expect(hoisted.workflowTasks).toHaveBeenCalledWith(context, 'home-project', 'workflow-1');
    });

    it('names a sibling once, and names a sibling that merged since at the next nudge', async () => {
      const landedFirst = sibling({ display_id: 11, title: 'Pipeline stages' });
      const landedLater = sibling({ display_id: 12, title: 'Export button', archived_at: '2026-10-25T06:30:00.000Z' });
      let listed = [landedFirst];
      hoisted.workflowTasks.mockImplementation(() => listed);
      await endTurn(41, STALLED_REPLY);

      // The first nudge, at 06:23, names the sibling that merged at 06:00.
      await wait(RECOVERY_DELAYS_MS[0]);
      expect(nudges()[0].match(/Task #\d+/g)).toEqual(['Task #11']);

      // Another lands at 06:30, and the second nudge, at 06:38, names only that one.
      listed = [landedFirst, landedLater];
      startTurn(42);
      await endTurn(42, STALLED_REPLY);
      await wait(RECOVERY_DELAYS_MS[1]);
      expect(nudges()).toHaveLength(2);
      expect(nudges()[1].match(/Task #\d+/g)).toEqual(['Task #12']);
    });

    it('names none when the board cannot be read, and the nudge still goes', async () => {
      hoisted.workflowTasks.mockImplementation(() => { throw new Error('the board could not be read'); });
      await endTurn(41, STALLED_REPLY);

      await wait(RECOVERY_DELAYS_MS[0]);

      expect(nudges()).toHaveLength(1);
      expect(nudges()[0]).not.toContain('merged into');
      expect(nudges()[0]).toContain('Carry on from where you stopped.');
      expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('workflow siblings'), expect.any(Error));
    });
  });

  // Two workflow tasks stall together and their nudges take turns in the
  // memory gate: the second is typed only after the first one's turn is under
  // way, and a minute after the first went (`PACE_MS`).
  //
  // The second stalls 30 seconds after the first, so the first is nudged at 300
  // seconds and the second is due at 330. Stalled together, the second's re-check
  // would fall exactly one pace after the first's release (`HOLD_RECHECK_MS` and
  // `PACE_MS` are both a minute), and the pace would never be what held it.
  describe('two stalled tasks, one nudge at a time', () => {
    /** The first task stalls now, the second 30 seconds on. Returns the second's id. */
    async function stallTwoTasksThirtySecondsApart(): Promise<string> {
      const otherId = addOtherWorkflowTask();
      await endTurn(41, STALLED_REPLY);
      await wait(30_000);
      sessionManager.emit('activity', OTHER_SESSION_ID, 'idle');
      await settle();
      expect(isUnderWorkflowRecovery(otherId)).toBe(true);
      return otherId;
    }

    /** Runs to one second past the first task's nudge, at 301 seconds. */
    async function runPastTheFirstNudge(): Promise<void> {
      await wait(RECOVERY_DELAYS_MS[0] - 30_000 + 1_000);
      expect(deliveriesTo(taskId)).toBe(1);
    }

    it('types the second task\'s nudge only once the first one\'s turn is under way and a minute has passed', async () => {
      const otherId = await stallTwoTasksThirtySecondsApart();
      await runPastTheFirstNudge();

      // The first agent starts its turn, through the activity path the turn-end runner listens on.
      sessionManager.emit('activity', SESSION_ID, 'thinking');
      await settle();

      // The second is due at 330 seconds. Nothing is in flight, but the first went only 30 seconds ago.
      await wait(30_000);
      expect(deliveriesTo(otherId)).toBe(0);

      // Its next look, at 390 seconds, finds the pace passed. A held look spent nothing.
      await wait(60_000);
      expect(deliveriesTo(otherId)).toBe(1);
      expect(deliveriesTo(taskId)).toBe(1);
      expect(runs.listForTask(otherId).filter((run) => (run.type as string) === 'workflow_recovery').map((run) => run.detail))
        .toEqual(['Recovery 1 of 4: asked the agent to carry on.']);
    });

    // Red before: the attempt told the gate its session only after the
    // delivery resolved, and a verified delivery resolves after the agent's
    // prompt hook has committed thinking. The gate missed that thinking and
    // held the second task for the full turn wait, three minutes, not one.
    it('frees the queue when the first agent\'s turn starts before its nudge is confirmed', async () => {
      const otherId = await stallTwoTasksThirtySecondsApart();
      hoisted.deliverMessageToSession.mockImplementationOnce(async () => {
        sessionManager.emit('activity', SESSION_ID, 'thinking');
      });
      await runPastTheFirstNudge();
      expect(recoveryRows().map((run) => [run.status, run.detail]))
        .toEqual([['succeeded', 'Recovery 1 of 4: asked the agent to carry on.']]);

      // Due at 330 seconds: the first went only 30 seconds ago.
      await wait(30_000);
      expect(deliveriesTo(otherId)).toBe(0);

      // The look at 390 seconds finds the pace passed, not the three-minute turn wait.
      await wait(60_000);
      expect(deliveriesTo(otherId)).toBe(1);
    });

    it('keeps the second task\'s nudge behind a first whose turn never starts, until the gate stops waiting for it', async () => {
      const otherId = await stallTwoTasksThirtySecondsApart();
      await runPastTheFirstNudge();

      // Looks at 330, 390 and 450 seconds: the first went at 300 and has not started its turn.
      await wait(150_000);
      expect(deliveriesTo(otherId)).toBe(0);

      // The look at 510 seconds is past the three minutes the gate waits for a turn to start (`TURN_WAIT_MS`).
      await wait(60_000);
      expect(deliveriesTo(otherId)).toBe(1);
    });

    it('does not hold the second task\'s nudge behind a first whose delivery failed', async () => {
      const otherId = await stallTwoTasksThirtySecondsApart();
      hoisted.deliverMessageToSession.mockRejectedValueOnce(new Error('the terminal was closed'));
      await runPastTheFirstNudge();
      expect(recoveryRows()).toEqual([
        expect.objectContaining({ status: 'failed', detail: 'Recovery 1 of 4: the nudge was not delivered: the terminal was closed' }),
      ]);

      // Nothing was typed, so the gate moved on at once: the second goes when it is due, at 330 seconds.
      await wait(30_000);
      expect(deliveriesTo(otherId)).toBe(1);
    });
  });

  describe('the nudge, typed into the agent\'s terminal', () => {
    // Red before: an Esc, a Ctrl+C or a paste marker in the reason (the
    // Automation agent's words about a reply that can quote anything), or in a
    // column's name, was typed into the agent as a keystroke.
    const plainInput = {
      columnName: 'Executing',
      reason: null,
      leftRunning: false,
      blockers: [],
      restarted: false,
      memory: { low: false, freeBytes: null },
      canMarkServices: true,
      landedSiblings: [],
      baseBranch: 'main',
    };

    it('is one line with no control character, from the reason and the column name alike', () => {
      const message = nudgeMessage({
        ...plainInput,
        columnName: 'Code\x1b Review',
        reason: 'It printed \x1b[201~ then \x03 and stopped\x7f\nbefore the \u009bgate.',
      });

      expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
      expect(message.startsWith(
        'The Code Review step is not done yet: It printed [201~ then and stopped before the gate. Carry on from where you stopped.',
      )).toBe(true);
    });

    // Red before: a reason cut at 200 characters lost its "..." to the period
    // the sentence added, and read "free memor." to the agent.
    it('keeps a cut reason\'s ellipsis rather than ending it mid-word with a period', () => {
      const message = nudgeMessage({ ...plainInput, reason: 'The gate was stopped to free memory and the agent says it will not...' });
      expect(message).toContain('not done yet: The gate was stopped to free memory and the agent says it will not... Carry on');
    });

    it('names each fact it knows and drops the general carry-on', () => {
      const message = nudgeMessage({
        ...plainInput,
        restarted: true,
        blockers: ['resource', 'main-fails-too'],
        memory: { low: false, freeBytes: 12 * GIBIBYTE },
        landedSiblings: [{ number: 69, title: 'Pipeline \x1b stages' }],
        baseBranch: 'develop',
      });

      expect(message).toMatch(/^The Executing step is not done yet\. Kangentic restarted/);
      expect(message).toContain('The machine has memory to spare again (12.0 GB free).');
      expect(message).toContain('Run the failing tests on a separate clean checkout of develop to check, leaving this branch as it is.');
      // A fact, not an order: the sibling's merge may have nothing to do with this step.
      expect(message).toContain('Task #69 (Pipeline stages) merged into develop since this step began.');
      expect(message).not.toContain('Merge develop into your branch');
      expect(message).not.toContain('Carry on from where you stopped.');
      expect(message).toContain('Go ahead with this step\'s own work without asking first.');
      expect(message).not.toMatch(/[\u0000-\u001f\u007f-\u009f]/);
    });

    // Red before: the sibling line once was an order, so it stood in for the
    // general one. As a fact, a nudge with only a sibling to name lost both
    // the check's reason and "Carry on", and told the agent nothing to do.
    it('keeps the reason and the general carry-on when a sibling\'s merge is the only fact it knows', () => {
      const message = nudgeMessage({
        ...plainInput,
        reason: 'The tests were not run yet...',
        landedSiblings: [{ number: 69, title: 'Pipeline stages' }],
        baseBranch: 'develop',
      });

      expect(message).toContain('The Executing step is not done yet: The tests were not run yet...');
      expect(message).toContain('Task #69 (Pipeline stages) merged into develop since this step began. Carry on from where you stopped.');
    });

    it('gives no free-memory figure where the platform reports a level, not bytes', () => {
      const message = nudgeMessage({ ...plainInput, blockers: ['resource'], memory: { low: false, freeBytes: null } });
      expect(message).toContain('The machine has memory to spare again. Run what was stopped');
    });
  });

  describe('an agent that goes idle with no turn end', () => {
    // Red before: only a turn end armed recovery, so a turn that ended with no
    // Stop (a failed turn, an interrupt) sat parked for good.
    it('is recovered on the schedule: the first nudge at the first step', async () => {
      sessionManager.emit('activity', SESSION_ID, 'idle');
      await settle();

      expect(isUnderWorkflowRecovery(taskId)).toBe(true);
      await wait(RECOVERY_DELAYS_MS[0] - 1_000);
      expect(nudges()).toHaveLength(0);
      await wait(1_000);

      expect(nudges()).toHaveLength(1);
      expect(nudges()[0]).toContain(`The ${workingLane.name} step is not done yet`);
    });

    it('is left alone when its last turn end asked the user something', async () => {
      await endTurn(41, QUESTION_REPLY);
      expect(notifyDesktop).toHaveBeenCalledTimes(1);
      const checksAtTheQuestion = hoisted.check.mock.calls.length;

      // Minutes later it goes idle again, still waiting on the answer.
      await wait(3 * MINUTE);
      sessionManager.emit('activity', SESSION_ID, 'idle');
      await settle();

      expect(isUnderWorkflowRecovery(taskId)).toBe(false);
      await wait(3 * 60 * MINUTE);
      expect(nudges()).toHaveLength(0);
      expect(notifyDesktop).toHaveBeenCalledTimes(1);
      expect(hoisted.check).toHaveBeenCalledTimes(checksAtTheQuestion);
    });

    // Red before (#925): a card a person dragged into this column, then resumed,
    // had its last column's reply judged as this column's step. One that read
    // done moved the card past work it never did.
    it('nudges, and judges nothing, when its last reply was written before it moved into this column', async () => {
      // The reply, done by its marker, was written in the last column...
      currentReply = FINISHED_REPLY;
      replyAt = Date.now() - 10 * MINUTE;
      // ...and a person then dragged the card into this one.
      const otherLane = lanes.find((lane) => lane.role === null && lane.id !== workingLane.id)!;
      (hoisted.database as DatabaseType.Database)
        .prepare('INSERT INTO task_moves (id, task_id, from_swimlane_id, to_swimlane_id, origin, reason, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(randomUUID(), taskId, otherLane.id, workingLane.id, 'renderer', null, new Date(Date.now() - MINUTE).toISOString());

      // Resumed there: it comes back idle, with no turn end.
      sessionManager.emit('activity', SESSION_ID, 'idle');
      await settle();
      await wait(RECOVERY_DELAYS_MS[0]);

      expect(hoisted.check).not.toHaveBeenCalled();
      expect(hoisted.handleTaskMove).not.toHaveBeenCalled();
      expect(nudges()).toHaveLength(1);
      expect(nudges()[0]).toContain(`The ${workingLane.name} step is not done yet: your last reply was written before this task moved to ${workingLane.name}.`);
    });

    // #916. The agent moved its own task, and the move keeps its session until
    // the turn that made it ends. That idle lands while the task already sits in
    // the new column with the old session, which the move is about to end.
    it('is left alone when the idle ends the turn that moved its own task', async () => {
      const release = markOwnCallSession(SESSION_ID);
      try {
        sessionManager.emit('activity', SESSION_ID, 'idle');
        await settle();
      } finally {
        release();
      }

      expect(isUnderWorkflowRecovery(taskId)).toBe(false);
      await wait(3 * 60 * MINUTE);
      expect(nudges()).toHaveLength(0);
    });

    // A column that is not a working column has no step for recovery to finish.
    it.each(['todo', 'done'] as const)('is left alone in a %s column', async (role) => {
      const restingLane = lanes.find((lane) => lane.role === role);
      expect(restingLane).toBeDefined();
      hoisted.task = { ...hoisted.task, swimlane_id: restingLane!.id };

      sessionManager.emit('activity', SESSION_ID, 'idle');
      await settle();

      expect(isUnderWorkflowRecovery(taskId)).toBe(false);
      await wait(3 * 60 * MINUTE);
      expect(nudges()).toHaveLength(0);
      expect(hoisted.check).not.toHaveBeenCalled();
    });
  });

  // Red before: `ensureEntry` and `attempt` only overwrote the entry's session
  // id, so a respawned task's attempt acted on the old session's verdict.
  it('forgets the old session\'s verdict when the task has a new session, and judges its turn again', async () => {
    await endTurn(41, STALLED_REPLY);
    const checksAtTheStop = hoisted.check.mock.calls.length;

    // The task is respawned. The new session counts its turns from the start,
    // so its work serial reaches the old session's 41, and it finished the step.
    const newSessionId = 'session-2';
    hoisted.task = { ...hoisted.task, session_id: newSessionId };
    sessionManager.getSession = (sessionId: string) => (sessionId === newSessionId
      ? { id: newSessionId, taskId, projectId: PROJECT_ID, status: 'running', transient: false, workflowId: null, agentSessionId: 'agent-session-1', isolatedSwimlaneId: null }
      : undefined);
    sessionManager.getActivityCache = () => ({ [newSessionId]: 'idle' });
    sessionManager.isLatestTurn = (sessionId: string, serial: number) => sessionId === newSessionId && serial === workSerial;
    currentReply = FINISHED_REPLY;
    replyAt = Date.now();

    await wait(RECOVERY_DELAYS_MS[0]);

    // The step was checked again on the new session's turn, not nudged on the old verdict.
    expect(hoisted.check.mock.calls.length).toBeGreaterThan(checksAtTheStop);
    expect(nudges()).toHaveLength(0);
    expect(hoisted.task.swimlane_id).toBe(nextLane.id);
    expect(isUnderWorkflowRecovery(taskId)).toBe(false);
  });

  // Red before: the stall was written to the log and sent to the desktop and
  // the phone, but the in-app toast was never pushed.
  it('pushes the in-app toast when recovery runs out', async () => {
    await endTurn(41, STALLED_REPLY);
    for (let attempt = 0; attempt < RECOVERY_DELAYS_MS.length; attempt += 1) {
      await wait(RECOVERY_DELAYS_MS[attempt]);
      startTurn(42 + attempt);
      await endTurn(42 + attempt, STALLED_REPLY);
    }
    expect(stallNotices()).toHaveLength(1);

    const toasts = vi.mocked(sendToRenderer).mock.calls.filter((call) => call[1] === IPC.WORKFLOW_STALLED);
    expect(toasts).toHaveLength(1);
    expect(toasts[0][0]).toBe(context.mainWindow);
    expect(toasts[0][2]).toEqual({
      workflowId: 'workflow-1',
      projectId: PROJECT_ID,
      taskId,
      taskTitle: 'Rework the status badges',
      reason: 'It stopped before its marker; the gate has not passed',
    });
    // The same words the desktop notice carries.
    expect(stallNotices()[0]).toEqual([expect.objectContaining({ reason: (toasts[0][2] as { reason: string }).reason })]);
  });

  // A recovery attempt that comes due while a turn end's pass is still running
  // waits for that pass (one pass per task), and is not lost.
  describe('a recovery attempt that comes due while a turn end\'s pass is running', () => {
    // The pass is held in its step check from the second turn end on. The
    // first turn end's verdict armed the attempt, which comes due meanwhile.
    async function holdSecondTurnEnd(answer?: unknown): Promise<{ release: () => void }> {
      await endTurn(41, STALLED_REPLY);
      const held = holdNextCheck(answer);
      startTurn(42);
      await endTurn(42, STALLED_REPLY);
      return held;
    }

    // Red before: the queued attempt found the pass's own verdict already
    // armed, and still ran, nudging at once instead of on the schedule.
    it('leaves the schedule to the verdict the pass gives, and nudges one step after it', async () => {
      const held = await holdSecondTurnEnd();

      await wait(RECOVERY_DELAYS_MS[0]);
      expect(nudges()).toHaveLength(0);
      expect(isUnderWorkflowRecovery(taskId)).toBe(true);

      // The pass ends stopped, which arms the next step. The attempt that came
      // due behind it has nothing to add.
      held.release();
      await settle();
      expect(nudges()).toHaveLength(0);
      expect(isUnderWorkflowRecovery(taskId)).toBe(true);

      await wait(RECOVERY_DELAYS_MS[0] - 1_000);
      expect(nudges()).toHaveLength(0);
      await wait(1_000);
      expect(nudges()).toHaveLength(1);
      expect(recoveryRows()[0].detail).toContain('Recovery 1 of 4');
    });

    // Red before: a request that found a pass running was dropped when it could
    // not queue, and a pass that arms nothing left the task with no timer.
    it('runs the moment the pass ends when the pass arms nothing', async () => {
      const held = await holdSecondTurnEnd(NO_VERDICT_CHECK);

      await wait(RECOVERY_DELAYS_MS[0]);
      expect(nudges()).toHaveLength(0);

      held.release();
      await settle();

      // The queued attempt judged the second turn and nudged, with no timer to wait on.
      expect(nudges()).toHaveLength(1);
    });

    // The attempt cannot queue behind a turn end: that turn end outranks it
    // and judges a newer turn. It is armed again for a minute on, so a turn
    // end that arms nothing does not leave the task with no timer.
    it('is armed again for a minute on when a turn end is queued behind the pass', async () => {
      const held = await holdSecondTurnEnd(NO_VERDICT_CHECK);
      // A second Stop for the same turn queues behind the held pass, and its
      // check ends with no verdict too.
      hoisted.check.mockImplementationOnce(async () => NO_VERDICT_CHECK);
      await endTurn(42, STALLED_REPLY);

      await wait(RECOVERY_DELAYS_MS[0]);
      expect(nudges()).toHaveLength(0);

      held.release();
      await settle();
      expect(nudges()).toHaveLength(0);
      expect(isUnderWorkflowRecovery(taskId)).toBe(true);

      await wait(HOLD_RECHECK_MS + 1_000);
      expect(nudges()).toHaveLength(1);
    });

    // A turn end that arrives after the attempt queued replaces it, for the
    // same reason, and the attempt is armed again the same way.
    it('is armed again for a minute on when a turn end replaces it in the queue', async () => {
      const held = await holdSecondTurnEnd(NO_VERDICT_CHECK);
      await wait(RECOVERY_DELAYS_MS[0]);
      hoisted.check.mockImplementationOnce(async () => NO_VERDICT_CHECK);
      await endTurn(42, STALLED_REPLY);

      held.release();
      await settle();
      expect(nudges()).toHaveLength(0);
      expect(isUnderWorkflowRecovery(taskId)).toBe(true);

      await wait(HOLD_RECHECK_MS + 1_000);
      expect(nudges()).toHaveLength(1);
    });
  });

  // Red before: the catch re-armed at the same delay without moving the
  // schedule's step, so an attempt that kept throwing retried every five
  // minutes for a day and never reached the notice.
  it('spends the schedule\'s step on an attempt that throws, and still ends in one notice', async () => {
    const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await endTurn(41, STALLED_REPLY);

    // Every attempt throws, from the part of it that looks for the user.
    const stoppedAt = Date.now();
    const attemptOffsets: number[] = [];
    sessionManager.getPendingDraft = () => {
      attemptOffsets.push(Date.now() - stoppedAt);
      throw new Error('The prompt could not be read.');
    };

    const schedule = RECOVERY_DELAYS_MS.reduce((total, delay) => total + delay, 0);
    await wait(schedule + OUTAGE_RETRY_MS + MINUTE);

    // Each attempt comes one schedule step after the one that threw. Past the
    // schedule's end, the hourly cadence, and then the notice.
    expect(attemptOffsets).toEqual([5, 20, 50, 110, 170].map((minutes) => minutes * MINUTE));
    expect(errorLog).toHaveBeenCalledWith(expect.stringContaining('A recovery attempt for task'), expect.any(Error));
    expect(stallNotices()).toHaveLength(1);
    expect(nudges()).toHaveLength(0);

    // It keeps looking hourly, and says nothing more.
    await wait(3 * OUTAGE_RETRY_MS);
    expect(stallNotices()).toHaveLength(1);
    expect(isUnderWorkflowRecovery(taskId)).toBe(true);
  });

  // A hung turn ends no turn. The hang check interrupts it, and recovery must
  // take the interrupted turn on a fresh schedule, the way it takes any stop.
  describe('a turn that hangs, through the hang check', () => {
    beforeEach(() => {
      vi.mocked(agentRegistry.get).mockImplementation(() => ({
        hungTurn: { quietLimitMs: 20 * MINUTE, interruptKeys: '\x1b' },
        locateSessionHistoryFile: async () => historyFile,
        statSubagentTranscripts: () => null,
      }) as never);
    });

    /** The agent starts a turn and hangs in it: busy, and nothing written for 25 minutes. */
    function hangInTurn(serial: number): void {
      startTurn(serial);
      activityReason = { kind: 'turn-active' };
      const quietSince = new Date(Date.now() - 25 * MINUTE);
      fs.utimesSync(historyFile, quietSince, quietSince);
    }

    /** The interrupt lands: the agent goes idle with no turn end and writes no reply. */
    async function interruptLands(): Promise<void> {
      activity = 'idle';
      currentReply = null;
      sessionManager.emit('activity', SESSION_ID, 'idle');
      await settle();
    }

    // Red before: a hung turn after a spent recovery found the visit's stall
    // row, read its recovery as spent, and was never nudged at all.
    it('nudges an interrupted turn five minutes after it goes idle, even after a spent recovery', async () => {
      await endTurn(41, STALLED_REPLY);
      for (let attempt = 0; attempt < RECOVERY_DELAYS_MS.length; attempt += 1) {
        await wait(RECOVERY_DELAYS_MS[attempt]);
        startTurn(42 + attempt);
        await endTurn(42 + attempt, STALLED_REPLY);
      }
      expect(stallNotices()).toHaveLength(1);
      const nudgesBefore = nudges().length;

      // Morning: the user types, and that turn hangs.
      await wait(2 * MINUTE);
      hangInTurn(60);
      await checkForHungTurns(context);
      expect(typed).toEqual(['\x1b']);
      expect(runs.listForTask(taskId).some((run) => (run.type as string) === 'workflow_interrupt')).toBe(true);

      await interruptLands();
      expect(isUnderWorkflowRecovery(taskId)).toBe(true);
      await wait(RECOVERY_DELAYS_MS[0]);
      expect(nudges()).toHaveLength(nudgesBefore + 1);
    });

    // Red before: the hang notice's stall row read as a spent schedule, so an
    // agent that came back waited the hourly cadence for its first nudge.
    it('nudges an agent that comes back after the hang notice on the first step, not an hour later', async () => {
      hangInTurn(41);
      await checkForHungTurns(context);
      expect(typed).toEqual(['\x1b']);

      // The interrupt does not land: the user is told, once.
      await wait(INTERRUPT_LANDING_MS + MINUTE);
      await checkForHungTurns(context);
      expect(stallNotices()).toEqual([[expect.objectContaining({ kind: 'stalled', reason: expect.stringContaining('stopped responding') })]]);

      // Later the agent is reachable again and goes idle.
      await wait(10 * MINUTE);
      await interruptLands();
      expect(isUnderWorkflowRecovery(taskId)).toBe(true);
      await wait(RECOVERY_DELAYS_MS[0]);
      expect(nudges()).toHaveLength(1);
      expect(typed).toEqual(['\x1b']);
    });
  });

  describe('a reply that cannot be read', () => {
    // A read that failed is not a turn with no reply: judging it as one would
    // call a question a stall and nudge over it. The idle-only arming leaves no
    // verdict in hand, so the first attempt has to read the reply itself.
    it('is not judged, nudged or counted, and the next attempt reads it again', async () => {
      currentReply = STALLED_REPLY;
      replyAt = Date.now();
      hoisted.retrievalCall.mockRejectedValueOnce(new Error('the transcript worker is restarting'));
      sessionManager.emit('activity', SESSION_ID, 'idle');
      await settle();
      expect(isUnderWorkflowRecovery(taskId)).toBe(true);

      await wait(RECOVERY_DELAYS_MS[0]);
      expect(hoisted.check).not.toHaveBeenCalled();
      expect(nudges()).toHaveLength(0);
      expect(stallNotices()).toHaveLength(0);
      expect(isUnderWorkflowRecovery(taskId)).toBe(true);

      // It spent the schedule's step, so the retry comes at the second one.
      await wait(RECOVERY_DELAYS_MS[1] - 1_000);
      expect(nudges()).toHaveLength(0);
      await wait(1_000);
      expect(hoisted.check).toHaveBeenCalled();
      expect(nudges()).toHaveLength(1);
      expect(recoveryRows()[0].detail).toContain('Recovery 2 of 4');
    });
  });

  describe('a nudge that cannot be delivered', () => {
    it('is logged as failed, retried on the schedule, and does not spend one of the four nudges', async () => {
      await endTurn(41, STALLED_REPLY);
      hoisted.deliverMessageToSession.mockRejectedValueOnce(new Error('the terminal was closed'));
      await wait(RECOVERY_DELAYS_MS[0]);

      expect(recoveryRows()).toEqual([
        expect.objectContaining({ status: 'failed', detail: 'Recovery 1 of 4: the nudge was not delivered: the terminal was closed' }),
      ]);
      expect(stallNotices()).toHaveLength(0);
      expect(isUnderWorkflowRecovery(taskId)).toBe(true);

      // The retry comes at the second step, and the agent takes it.
      await wait(RECOVERY_DELAYS_MS[1] - 1_000);
      expect(hoisted.deliverMessageToSession).toHaveBeenCalledTimes(1);
      await wait(1_000);
      expect(hoisted.deliverMessageToSession).toHaveBeenCalledTimes(2);

      // Three more nudges ran their turns and the schedule is out, with only
      // three of the four spent: the notice goes out and the hourly look goes on.
      for (let attempt = 1; attempt < RECOVERY_DELAYS_MS.length; attempt += 1) {
        startTurn(42 + attempt);
        await endTurn(42 + attempt, STALLED_REPLY);
        if (attempt < RECOVERY_DELAYS_MS.length - 1) await wait(RECOVERY_DELAYS_MS[attempt + 1]);
      }
      expect(recoveryRows().filter((run) => run.status === 'succeeded')).toHaveLength(3);
      expect(stallNotices()).toHaveLength(1);
      const stall = runs.listForTask(taskId).find((run) => (run.type as string) === 'workflow_stalled');
      expect(stall?.attempts).toBe(3);
      expect(isUnderWorkflowRecovery(taskId)).toBe(true);
      // Recovery has run out, so nothing else will try: the card wears the pennant.
      expect(sessionManager.setTaskStopped).toHaveBeenCalledWith(taskId, 'turn');
    });
  });

  describe('a moved task\'s message still waiting for the agent (#804)', () => {
    const MOVED_MESSAGE = 'Fix the two review findings, then end your turn.';

    /** A Move to column message parked on the agent's turn, as `deliverMessageAfterMove` leaves it. */
    function parkMoveMessage(): { controller: AbortController; report: ReturnType<typeof vi.fn> } {
      const controller = new AbortController();
      const report = vi.fn();
      trackTurnEndFollowUp(taskId, controller, { message: MOVED_MESSAGE, report });
      return { controller, report };
    }

    it('sends the move\'s message in place of the nudge, once, and stops the waiting delivery', async () => {
      await endTurn(41, STALLED_REPLY);
      const parked = parkMoveMessage();
      await wait(RECOVERY_DELAYS_MS[0]);

      // Red before #804: the generic "carry on" went first and the message never came.
      expect(nudges()).toEqual([MOVED_MESSAGE]);
      expect(parked.controller.signal.aborted).toBe(true);
      expect(parked.report).toHaveBeenCalledWith({ kind: 'sent-by-recovery' });
      expect(recoveryRows()).toEqual([
        expect.objectContaining({ status: 'succeeded', detail: 'Recovery 1 of 4: sent the moved task\'s waiting message in place of a nudge.' }),
      ]);

      // The next attempt has no message waiting: it nudges as before.
      startTurn(42);
      await endTurn(42, STALLED_REPLY);
      await wait(RECOVERY_DELAYS_MS[1]);
      expect(nudges()).toHaveLength(2);
      expect(nudges()[1]).toContain('Carry on from where you stopped.');
    });

    it('holds the message for the task\'s agent when its delivery fails, so it is not lost', async () => {
      await endTurn(41, STALLED_REPLY);
      const parked = parkMoveMessage();
      hoisted.deliverMessageToSession.mockRejectedValueOnce(new Error('the terminal was closed'));
      await wait(RECOVERY_DELAYS_MS[0]);

      expect(nudges()).toEqual([MOVED_MESSAGE]);
      // Red without the hold: the attempt's failure took the message with it.
      expect(parked.report).toHaveBeenCalledTimes(1);
      expect(parked.report).toHaveBeenCalledWith({ kind: 'held' });
      const held = (hoisted.database as DatabaseType.Database)
        .prepare('SELECT message FROM session_messages_sent WHERE task_id = ? AND status = \'held\'')
        .all(taskId) as Array<{ message: string }>;
      expect(held.map((row) => row.message)).toEqual([MOVED_MESSAGE]);
    });

    it('holds the message when its keys reached a permission prompt, which took them as an answer', async () => {
      const { KeysReachedPermissionPromptError } = await import('../../src/main/pty/automated-keys-guard');
      await endTurn(41, STALLED_REPLY);
      const parked = parkMoveMessage();
      hoisted.deliverMessageToSession.mockRejectedValueOnce(new KeysReachedPermissionPromptError());
      await wait(RECOVERY_DELAYS_MS[0]);

      expect(nudges()).toEqual([MOVED_MESSAGE]);
      // The Enter answered a prompt, so the agent never read the message as one.
      // Red if this error is special-cased to hold nothing: the message is lost.
      expect(parked.report).toHaveBeenCalledTimes(1);
      expect(parked.report).toHaveBeenCalledWith({ kind: 'held' });
      const held = (hoisted.database as DatabaseType.Database)
        .prepare('SELECT message FROM session_messages_sent WHERE task_id = ? AND status = \'held\'')
        .all(taskId) as Array<{ message: string }>;
      expect(held.map((row) => row.message)).toEqual([MOVED_MESSAGE]);
    });

    it('gives the delivery the short paste quiet limit and accepts a held session, for the moved message and a plain nudge alike', async () => {
      await endTurn(41, STALLED_REPLY);
      parkMoveMessage();
      await wait(RECOVERY_DELAYS_MS[0]);
      expect(hoisted.deliverMessageToSession).toHaveBeenCalledTimes(1);
      expect(hoisted.deliverMessageToSession.mock.calls[0][1]).toEqual(
        expect.objectContaining({ message: MOVED_MESSAGE, idleWithoutQuietMs: 10_000, acceptHeld: true }),
      );

      // The next attempt has no message parked: a plain nudge carries the same options.
      startTurn(42);
      await endTurn(42, STALLED_REPLY);
      await wait(RECOVERY_DELAYS_MS[1]);
      expect(hoisted.deliverMessageToSession).toHaveBeenCalledTimes(2);
      expect(hoisted.deliverMessageToSession.mock.calls[1][1]).toEqual(
        expect.objectContaining({ idleWithoutQuietMs: 10_000, acceptHeld: true }),
      );
    });

    it('reports the message superseded and holds nothing when a move stopped the attempt that could not send it', async () => {
      await endTurn(41, STALLED_REPLY);
      const parked = parkMoveMessage();
      hoisted.deliverMessageToSession.mockImplementationOnce(async () => {
        // A move out of the column supersedes the recovery, which aborts the attempt's signal.
        supersedeTurnEndWork(taskId);
        throw new Error('the attempt was stopped');
      });
      await wait(RECOVERY_DELAYS_MS[0]);

      expect(nudges()).toEqual([MOVED_MESSAGE]);
      // Red without the signal.aborted branch: the message was held for an agent the move no longer wants it for.
      expect(parked.report).toHaveBeenCalledTimes(1);
      expect(parked.report).toHaveBeenCalledWith({ kind: 'superseded' });
      const held = (hoisted.database as DatabaseType.Database)
        .prepare('SELECT message FROM session_messages_sent WHERE task_id = ? AND status = \'held\'')
        .all(taskId) as Array<{ message: string }>;
      expect(held).toEqual([]);
    });

    it('reports the message not held, with the refusal, when the task is in Done and the hold is refused', async () => {
      await endTurn(41, STALLED_REPLY);
      const parked = parkMoveMessage();
      hoisted.deliverMessageToSession.mockImplementationOnce(async () => {
        // The task is archived while the delivery runs, so nothing may be held for it.
        (hoisted.database as DatabaseType.Database)
          .prepare('UPDATE tasks SET archived_at = ? WHERE id = ?')
          .run('2026-10-25T07:00:00.000Z', taskId);
        throw new Error('the terminal was closed');
      });
      await wait(RECOVERY_DELAYS_MS[0]);

      expect(parked.report).toHaveBeenCalledTimes(1);
      expect(parked.report).toHaveBeenCalledWith({ kind: 'not-held', reason: expect.stringContaining('is in Done') });
      const held = (hoisted.database as DatabaseType.Database)
        .prepare('SELECT message FROM session_messages_sent WHERE task_id = ? AND status = \'held\'')
        .all(taskId) as Array<{ message: string }>;
      expect(held).toEqual([]);
    });
  });

  describe('a step with no Automation agent to judge it', () => {
    it('tells the user once a visit that they move the card, nudges nothing, and leaves no recovery', async () => {
      hoisted.check.mockImplementation(async () => ({
        ok: false,
        reason: 'Set up an Automation agent in Settings > Workflows to check this condition.',
        cause: 'unavailable',
        callId: null,
      }));
      await endTurn(41, STALLED_REPLY);

      expect(notifyDesktop).toHaveBeenCalledTimes(1);
      expect(notifyDesktop).toHaveBeenCalledWith(expect.objectContaining({
        kind: 'waiting',
        reason: 'no Automation agent can judge this step, so drag the card on when it is done.',
      }));
      expect(notifyPhone).toHaveBeenCalledWith(expect.objectContaining({
        detail: 'Waiting on you: no Automation agent can judge this step, so drag the card on when it is done.',
      }));
      expect(isUnderWorkflowRecovery(taskId)).toBe(false);

      // Another turn end in the same visit says nothing more.
      startTurn(42);
      await endTurn(42, STALLED_REPLY);
      await wait(3 * 60 * MINUTE);
      expect(notifyDesktop).toHaveBeenCalledTimes(1);
      expect(nudges()).toHaveLength(0);
      expect(isUnderWorkflowRecovery(taskId)).toBe(false);
    });
  });

  describe('a step that was done but whose move failed', () => {
    it('is judged again on the schedule, moves the task, and nudges nothing', async () => {
      const errorLog = vi.spyOn(console, 'error').mockImplementation(() => undefined);
      hoisted.handleTaskMove.mockRejectedValueOnce(new Error('the worktree is locked'));
      await endTurn(41, FINISHED_REPLY);

      expect(hoisted.task.swimlane_id).toBe(workingLane.id);
      expect(errorLog).toHaveBeenCalled();
      expect(isUnderWorkflowRecovery(taskId)).toBe(true);

      await wait(RECOVERY_DELAYS_MS[0]);
      expect(hoisted.task.swimlane_id).toBe(nextLane.id);
      expect(isUnderWorkflowRecovery(taskId)).toBe(false);
      expect(nudges()).toHaveLength(0);
      expect(notifyDesktop).not.toHaveBeenCalled();
    });
  });

  describe('a restart while the agent waits on the user', () => {
    it('does not arm a recovery for the question that was already told', async () => {
      await endTurn(41, QUESTION_REPLY);
      expect(notifyDesktop).toHaveBeenCalledTimes(1);
      const checksAtTheQuestion = hoisted.check.mock.calls.length;

      resetWorkflowRecoveryForTests();
      replyAt = Date.now() - MINUTE;
      await catchUpAfterResume(context, { sessionId: SESSION_ID, taskId, projectId: PROJECT_ID, agentSessionId: 'agent-session-1', isolatedSwimlaneId: null, workSerial });
      await settle();

      expect(isUnderWorkflowRecovery(taskId)).toBe(false);
      await wait(3 * 60 * MINUTE);
      expect(nudges()).toHaveLength(0);
      expect(notifyDesktop).toHaveBeenCalledTimes(1);
      expect(hoisted.check).toHaveBeenCalledTimes(checksAtTheQuestion);
    });
  });

  describe('an attempt that finds the agent not ready to be nudged', () => {
    it('leaves a busy agent alone, judges nothing, and nudges once it is idle again', async () => {
      await endTurn(41, STALLED_REPLY);
      const checksAtTheStop = hoisted.check.mock.calls.length;

      // The agent is working on something when the attempt comes due.
      activity = 'thinking';
      await wait(RECOVERY_DELAYS_MS[0]);
      expect(nudges()).toHaveLength(0);
      expect(hoisted.check.mock.calls.length).toBe(checksAtTheStop);
      expect(isUnderWorkflowRecovery(taskId)).toBe(true);

      activity = 'idle';
      await wait(RECOVERY_DELAYS_MS[0]);
      expect(nudges()).toHaveLength(1);
      expect(recoveryRows()[0].detail).toContain('Recovery 1 of 4');
    });

    it('stops quietly when the session is no longer running, such as a pause or an exit', async () => {
      await endTurn(41, STALLED_REPLY);
      sessionManager.getSession = () => ({
        id: SESSION_ID, taskId, projectId: PROJECT_ID, status: 'exited', transient: false, workflowId: null, agentSessionId: 'agent-session-1', isolatedSwimlaneId: null,
      });
      await wait(RECOVERY_DELAYS_MS[0]);

      expect(isUnderWorkflowRecovery(taskId)).toBe(false);
      await wait(3 * 60 * MINUTE);
      expect(nudges()).toHaveLength(0);
      expect(notifyDesktop).not.toHaveBeenCalled();
    });

    it('looks again a minute on when a newer turn began after the verdict, rather than typing over it', async () => {
      await endTurn(41, STALLED_REPLY);
      sessionManager.isLatestTurn = () => false;
      await wait(RECOVERY_DELAYS_MS[0]);
      expect(nudges()).toHaveLength(0);
      expect(isUnderWorkflowRecovery(taskId)).toBe(true);

      sessionManager.isLatestTurn = (sessionId: string, serial: number) => sessionId === SESSION_ID && serial === workSerial;
      await wait(HOLD_RECHECK_MS + 1_000);
      expect(nudges()).toHaveLength(1);
    });
  });

  describe('an attempt that judges a turn with no turn end', () => {
    it('tells the user when the agent\'s last message asks them something, and nudges nothing', async () => {
      currentReply = QUESTION_REPLY;
      replyAt = Date.now();
      sessionManager.emit('activity', SESSION_ID, 'idle');
      await settle();
      expect(isUnderWorkflowRecovery(taskId)).toBe(true);
      expect(notifyDesktop).not.toHaveBeenCalled();

      await wait(RECOVERY_DELAYS_MS[0]);

      expect(notifyDesktop).toHaveBeenCalledTimes(1);
      expect(notifyDesktop).toHaveBeenCalledWith(expect.objectContaining({ kind: 'waiting', sessionId: SESSION_ID, reason: OWNER_QUESTION }));
      expect(nudges()).toHaveLength(0);
      expect(isUnderWorkflowRecovery(taskId)).toBe(false);
    });
  });

  // Task #1541: each agent stopped at a weekly limit got paid step checks and nudges that could
  // only meet the same limit.
  describe('an agent waiting at its account\'s usage limit', () => {
    let atLimit: boolean;

    beforeEach(() => {
      atLimit = true;
      setLimitWaitLookup((sessionId) => atLimit && sessionId === SESSION_ID);
    });

    afterEach(() => {
      setLimitWaitLookup(null);
      vi.mocked(agentRegistry.get).mockReset();
    });

    const CONTINUED_SESSION_ID = 'session-continued';

    /** The task's session is now a new one, idle, as after the restart that continues it. */
    function moveTaskToContinuedSession(): void {
      hoisted.task.session_id = CONTINUED_SESSION_ID;
      sessionManager.getSession = (sessionId: string) => (sessionId === CONTINUED_SESSION_ID
        ? { id: CONTINUED_SESSION_ID, taskId, projectId: PROJECT_ID, status: 'running', transient: false, workflowId: null, agentSessionId: 'agent-session-1', isolatedSwimlaneId: null }
        : undefined);
      sessionManager.getActivityCache = () => ({ [CONTINUED_SESSION_ID]: 'idle' });
      sessionManager.isLatestTurn = (sessionId: string, serial: number) => sessionId === CONTINUED_SESSION_ID && serial === workSerial;
    }

    it('is not judged, nudged or told about for longer than a day, and is recovered once the wait ends', async () => {
      // The limit cut the turn short: idle, with no turn end.
      currentReply = STALLED_REPLY;
      sessionManager.emit('activity', SESSION_ID, 'idle');
      await settle();

      await wait(30 * 60 * MINUTE);
      expect(hoisted.check).not.toHaveBeenCalled();
      expect(nudges()).toHaveLength(0);
      expect(stallNotices()).toHaveLength(0);
      expect(recoveryRows()).toHaveLength(0);
      expect(isUnderWorkflowRecovery(taskId)).toBe(true);

      atLimit = false;
      await wait(HOLD_RECHECK_MS);
      // One judged turn: the step, then what blocks it.
      expect(hoisted.check).toHaveBeenCalledTimes(2);
      expect(nudges()).toHaveLength(1);
    });

    // Red before: the restart leaves the task with no session for a moment. An attempt then dropped
    // the entry, and the run log's first attempt, from before the wait, made the new one spent.
    it('keeps its recovery through the restart that continues it, after a wait longer than a day', async () => {
      atLimit = false;
      await endTurn(41, STALLED_REPLY);
      await wait(RECOVERY_DELAYS_MS[0]);
      expect(nudges()).toHaveLength(1);

      // The nudged turn meets the limit: it fails, with no turn end.
      atLimit = true;
      workSerial = 42;
      activity = 'idle';
      sessionManager.emit('activity', SESSION_ID, 'idle');
      await settle();
      await wait(30 * 60 * MINUTE);

      hoisted.task.session_id = null;
      await wait(2 * HOLD_RECHECK_MS);
      expect(isUnderWorkflowRecovery(taskId)).toBe(true);

      // It continues in a new session, whose first turn fails too.
      atLimit = false;
      moveTaskToContinuedSession();
      sessionManager.emit('activity', CONTINUED_SESSION_ID, 'idle');
      await settle();
      await wait(RECOVERY_DELAYS_MS[1]);
      expect(stallNotices()).toHaveLength(0);
      expect(nudges()).toHaveLength(2);
    });

    // In the next two the new session says nothing before the attempt, so the attempt is the first
    // to see it: the entry is still the old session's, which waits at no limit.
    it('is not judged or nudged when the attempt finds the task in a new session at its limit', async () => {
      atLimit = false;
      await endTurn(41, STALLED_REPLY);
      hoisted.check.mockClear();
      moveTaskToContinuedSession();
      setLimitWaitLookup((sessionId) => atLimit && sessionId === CONTINUED_SESSION_ID);
      atLimit = true;

      await wait(RECOVERY_DELAYS_MS[0]);
      expect(hoisted.check).not.toHaveBeenCalled();
      expect(nudges()).toHaveLength(0);
      expect(isUnderWorkflowRecovery(taskId)).toBe(true);

      atLimit = false;
      await wait(HOLD_RECHECK_MS);
      expect(nudges()).toHaveLength(1);
    });

    it('sends no stall notice for a spent schedule when the task is in a new session at its limit', async () => {
      atLimit = false;
      await endTurn(41, STALLED_REPLY);
      for (let attempt = 0; attempt < RECOVERY_DELAYS_MS.length - 1; attempt += 1) {
        await wait(RECOVERY_DELAYS_MS[attempt]);
        startTurn(42 + attempt);
        await endTurn(42 + attempt, STALLED_REPLY);
      }
      // The last nudge's turn meets the limit: no turn end, so the notice is the next attempt's.
      await wait(RECOVERY_DELAYS_MS[RECOVERY_DELAYS_MS.length - 1]);
      expect(nudges()).toHaveLength(RECOVERY_DELAYS_MS.length);
      activity = 'idle';
      moveTaskToContinuedSession();
      setLimitWaitLookup((sessionId) => sessionId === CONTINUED_SESSION_ID);

      await wait(OUTAGE_RETRY_MS);
      expect(stallNotices()).toHaveLength(0);
      expect(isUnderWorkflowRecovery(taskId)).toBe(true);
    });

    // The computer slept past the reset: the agent's turn ends before the recheck's timer runs.
    it('does not count a wait it slept through when a turn end comes before the next attempt', async () => {
      currentReply = STALLED_REPLY;
      sessionManager.emit('activity', SESSION_ID, 'idle');
      await settle();
      await wait(RECOVERY_DELAYS_MS[0]);

      // The clock moves and no timer fires.
      vi.setSystemTime(Date.now() + 30 * 60 * MINUTE);
      atLimit = false;
      await endTurn(42, STALLED_REPLY);
      expect(isUnderWorkflowRecovery(taskId)).toBe(true);

      await wait(RECOVERY_DELAYS_MS[0]);
      expect(nudges()).toHaveLength(1);
    });

    it('is not taken for a hung turn while it shows working', async () => {
      vi.mocked(agentRegistry.get).mockImplementation(() => ({
        hungTurn: { quietLimitMs: 20 * MINUTE, interruptKeys: '\x1b' },
        locateSessionHistoryFile: async () => historyFile,
        statSubagentTranscripts: () => null,
      }) as never);
      startTurn(41);
      const quietSince = new Date(Date.now() - 25 * MINUTE);
      fs.utimesSync(historyFile, quietSince, quietSince);
      await checkForHungTurns(context);
      expect(typed).toEqual([]);

      atLimit = false;
      await checkForHungTurns(context);
      expect(typed).toEqual(['\x1b']);
    });

    it('is not judged on a resume either, and its reply is judged after the wait', async () => {
      currentReply = STALLED_REPLY;
      replyAt = Date.now() - MINUTE;
      await catchUpAfterResume(context, { sessionId: SESSION_ID, taskId, projectId: PROJECT_ID, agentSessionId: 'agent-session-1', isolatedSwimlaneId: null, workSerial, resumedBy: 'recovery' });
      await settle();
      await wait(60 * MINUTE);
      expect(hoisted.check).not.toHaveBeenCalled();
      expect(isUnderWorkflowRecovery(taskId)).toBe(true);

      atLimit = false;
      await wait(HOLD_RECHECK_MS);
      // One judged turn: the step, then what blocks it.
      expect(hoisted.check).toHaveBeenCalledTimes(2);
      expect(nudges()).toHaveLength(1);
    });
  });

  describe('a recovery that runs for a day', () => {
    it('stops looking after 24 hours of an outage, having told the user once', async () => {
      serviceDown = true;
      await endTurn(41, STALLED_REPLY);

      await wait(23 * 60 * MINUTE);
      expect(isUnderWorkflowRecovery(taskId)).toBe(true);
      expect(stallNotices()).toHaveLength(1);

      await wait(2 * 60 * MINUTE);
      expect(isUnderWorkflowRecovery(taskId)).toBe(false);
      const checksAtTheEnd = hoisted.check.mock.calls.length;
      await wait(3 * 60 * MINUTE);
      expect(hoisted.check.mock.calls.length).toBe(checksAtTheEnd);
      expect(stallNotices()).toHaveLength(1);
      expect(nudges()).toHaveLength(0);
    });

    it('does not start the 24 hours again when a nudged turn ends', async () => {
      serviceDown = true;
      await endTurn(41, STALLED_REPLY);
      await wait(22 * 60 * MINUTE);

      // The service is back late in the day, and the next hourly attempt nudges.
      serviceDown = false;
      await wait(OUTAGE_RETRY_MS);
      expect(nudges()).toHaveLength(1);
      startTurn(42);
      await endTurn(42, STALLED_REPLY);
      expect(isUnderWorkflowRecovery(taskId)).toBe(true);

      await wait(3 * OUTAGE_RETRY_MS);
      expect(isUnderWorkflowRecovery(taskId)).toBe(false);
      expect(nudges()).toHaveLength(1);
    });

    // Paused and resumed before the next attempt came due, so the recovery was never dropped.
    it('starts the 24 hours again on a resume that finds its recovery still held, with one notice', async () => {
      serviceDown = true;
      await endTurn(41, STALLED_REPLY);
      await wait(23 * 60 * MINUTE);

      await catchUpAfterResume(context, { sessionId: SESSION_ID, taskId, projectId: PROJECT_ID, agentSessionId: 'agent-session-1', isolatedSwimlaneId: null, workSerial, resumedBy: 'user' });
      await settle();

      await wait(2 * 60 * MINUTE);
      expect(isUnderWorkflowRecovery(taskId)).toBe(true);

      await wait(23 * 60 * MINUTE);
      expect(isUnderWorkflowRecovery(taskId)).toBe(false);
      expect(stallNotices()).toHaveLength(1);
    });
  });
});
