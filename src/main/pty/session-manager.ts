import { EventEmitter } from 'node:events';
import { promises as fsPromises } from 'node:fs';
import path from 'node:path';
import { v4 as uuidv4 } from 'uuid';
import { isAbortError } from '../shared/abort-utils';
import { findLiveCommandTerminalSession, findLiveShellPaneSession, isCommandTerminalSession, isShellPaneSession, isWorkflowAgentSession, shellPaneOwnerMatches, takesNoAgentSlot } from '../../shared/sessions/session-owner';
import { translateText } from '../i18n/main-i18n';
import { commandTerminalDisplayName, normalizeCommandTerminalName } from '../../shared/command-terminal/command-terminal-name';

/**
 * Renderer key used when a caller does not identify itself (headless callers, and
 * tests that drive `setFocusedSessions` directly). Real renderers key on their
 * webContents id, which is never negative.
 */
export const SHARED_RENDERER_ID = -1;
import { resolveDebugDumpDir } from '../diagnostics/debug-dump-resolver';
import { ShellResolver } from './spawn/shell-resolver';
import { SessionQueue, isColumnExempt, type ColumnHolder, type GatedInput, type QueueGate, type QueuedInput } from './session-queue';
import { SessionHistoryReader } from './readers/session-history-reader';
import { StatusFileReader } from './readers/status-file-reader';
import { SessionTelemetry } from '../activity-engine/session-telemetry';
import type { OpenWork } from '../activity-engine/open-work-ledger';
import { withRateLimitAgent } from '../activity-engine/rate-limit-ledger';
import { forgetAutomatedKeysSession } from './automated-keys-guard';
import type { TranscriptSink } from './buffer/transcript-writer';
import { SessionIdManager } from './lifecycle/session-id-manager';
import { isQuotedSessionId, quotedIdTokens } from './lifecycle/quoted-session-ids';
import { SessionFileManager } from './lifecycle/session-file-manager';
import { awaitSessionExit, gracefulPtyShutdown } from './shutdown/session-suspend';
import { killAllSessions, writeExitSequence } from './shutdown/session-shutdown';
import type { PtyKillReport } from './shutdown/session-shutdown';
import { DeferredKillRegistry, KILL_GRACE_MS, isYoungSession } from './lifecycle/deferred-kill';
import { AGENT_EXIT_REQUEST_TIMEOUT_MS } from './host/exited-root-wait';
import { PTY_EXIT_DRAIN_DEADLINE_MS } from './shutdown/exit-callback-drain';
import { HostProcessTreeProbe } from './host/host-process-tree-probe';
import { reportPtyHostHandledError } from './host/pty-host-report';
import type { OffMainPty, OffMainPtyOptions } from '../utility-process/off-main-pty';
import type { CliChildProcess, OffMainCliOptions } from '../utility-process/off-main-cli';

/** How long before the quit drain's deadline the pty host gives up waiting
 *  for exits and exits itself, so main never stops waiting first. */
const HOST_EXIT_MARGIN_MS = 200;

/** How long a terminal its host says is gone has for its own exit to arrive, behind the session's last hook records. */
const GONE_TERMINAL_EXIT_WAIT_MS = 2_000;
import { FirstOutputTracker } from './lifecycle/first-output-tracker';
import { AGENT_READY_CEILING_MS, AGENT_START_CEILING_MS, UNRUN_LINE_CEILING_MS } from './lifecycle/agent-output-tracker';
import { disposeAdapterAttachment, releaseCommandHold, removeAdapterHooks } from './lifecycle/adapter-lifecycle';
import { safeKillPty } from './lifecycle/pty-kill';
import { DEFAULT_PTY_COLS, DEFAULT_PTY_ROWS, performSpawn, type RejoinSpawn } from './lifecycle/session-spawn-flow';
import { waitForOutputSettle } from './output-settle';
import { SessionRegistry, toSession, filterCacheByProject, isLiveSession, isSyntheticSessionEvent, type AgentRanSignal, type ManagedSession, type ManagedSessionSummary, type SuspendedPlaceholderInput } from './session-registry';
import { AgentBatchShimUnresolvedError, AgentStartRefusedError } from './spawn/pty-spawn';
import type { RemoteHostRequest, RemoteSessionRoute } from '../remote/protocol/messages';
import type { RemoteSessionRelay } from '../remote/remote-session-relay';
import type { LetGoTerminal, LiveSpawnRefusalSettler } from '../remote/live-spawn-refusal';
import type { WriteOrigin } from './prompt-draft-ledger';
import type { RendererPort } from './host/protocol';
import type { ScrollbackInvokeResult } from '../../shared/pty/pty-port-protocol';
import { recordTerminalTrace, traceTerminal } from './terminal-trace';
import { InProcessPtyHostTransport, PTY_HOST_LOST_EXIT_CODE, PtyHostClient, type PtyHandle, type PtyHostTransport, type RemotePty } from './host/pty-host-client';
import type {
  HostExecRequest,
  HostExecResult,
  HostProcessInfo,
  PtyHostDevMethod,
  PtyHostEvent,
  PtyHostRequestMap,
  SeedFrameResult,
} from './host/protocol';
import { isShuttingDown } from '../shutdown-state';
import type { QuitBy } from '../quit-cause';
import { DEFAULT_CONFIG, EventType, PromptReason } from '../../shared/types';
import type { HistoryViewOpenResult, ShellPaneOwner, SuspendedBy } from '../../shared/types';
import { reportUnrecognizedHistoryView } from './history-view-report';
import { isActive } from '../../shared/activity-engine/activity-state';
import type {
  PermissionMode,
  Session,
  SessionUsage,
  ActivityState,
  ActivityReason,
  SessionEvent,
  SessionResumer,
  SpawnRemote,
  SpawnSessionInput,
  PerToolStat,
  PtyResizeOrigin,
  SessionResizeResult,
  StartBlockedReason,
  StoredCliTarget,
} from '../../shared/types';
import type {
  ActivityEngineOptions,
  ActivityStatsSnapshot,
  BackgroundShellServiceOutcome,
  TurnStartCause,
} from '../activity-engine/engine';
import type { TranscriptAnchor, TranscriptPositionSource } from '../agent/shared/transcript-anchor';
import { hostPathForTarget, isPlainIdName, placeFromStored } from '../agent/shared/cli-target';
import { headlessCliPath } from '../agent/shared/shim-launch';
import { mergeToolBreakdowns, type ToolCallTotals } from '../usage-stats/tool-call-totals';
import { execFileAsync } from '../utility-process/off-main-exec';
import { TASK_PROCESS_TAG_ENV, isValidTaskTagValue, parseWslShellSpec, type WslShellSpec } from './process-tag/task-process-tag';
import { reapTaggedProcessesInWsl, wslReapSpecs } from './process-tag/wsl-reap';
import { childProcessEnv } from '../shared/child-env';
import { resolveTaskDirectories } from './process-tag/task-directories';
import { hostFailureCodeOf, mayAskForRetry, reportOrHoldTaskReapFailure, settleTaskReapFailure, type TaskReapCaller, type TaskReapFailureSettlement, type TaskReapFailureToSettle, type TaskReapReportHold } from './task-reap-failure-report';
import { hostSchedulingGap, type HostSchedulingGapMark } from './host/host-scheduling-gap';
import { sessionManagerReporter } from './session-manager-report';
import {
  LAUNCH_ABANDON_MS,
  classifiedOutputOf,
  countStopBeforeShellsUsualLine,
  endedOnItsOwn,
  exitFactTags,
  hasAgentOwnRunEvidence,
  hasAgentRunEvidence,
  isIdentifiedFailureClass,
  isLaunchRetryPointless,
  launchNeverStarted,
  launchOwesAgentSign,
  launchRetryReporterOf,
  launchShowedNoAgent,
  launchTagsOf,
  logLaunchStep,
  noteSessionIdCaptureWindowPassed,
  noteTypedLineRan,
  reportLaunchRecovered,
  reportSessionIdCaptureOutcome,
  reportPreflightFailure,
  reportSessionLaunchFailure,
  reportStalledStart,
  launcherTag,
  stoppedBeforeShellsUsualLine,
  typedLineUnseen,
  type LaunchEndedBy,
  type LaunchOutputClass,
  type LaunchOutputReader,
  type LaunchRetryOutcome,
  type LaunchRetryTag,
  type LaunchStage,
  type LaunchTags,
  type SessionLaunchFailure,
} from './agent-launch-report';
import { shellAtBarePrompt, shellLineStateOf } from './launch-output-class';
import { agentProcessPresenceOf, isLaunchedProgramUnder, type AgentProcessPresence } from './host/agent-process-presence';
import { leftoverLogLine, type LeftoverProcessEntry, type StopProcessOutcome, type StopProcessRequest, type StopProcessResult, type TaggedReapRequest, type TaggedReapResult, type TaskProbeEntry } from './process-tag/tagged-reap';

/** How many captured agent session ids the run keeps for the store checks (`claimedAgentSessionIds`). */
const CLAIMED_AGENT_SESSION_ID_LIMIT = 512;

/** How long one reap batch, or one Stop, may run in the host: two scans, the
 *  1 s grace between them, the kills and a survivor check. Counted from when
 *  the batch starts, not from the send: the host runs them one at a time, and
 *  a request queued behind a batch gets its budget back when its own starts
 *  (`batch-started`). A batch that killed three processes measured 1.07 s on
 *  an idle Windows machine and 8.5 s at most pinned to one core beside three
 *  busy threads (445 processes), so this keeps 3x headroom over the slow case. */
const TASK_REAP_TIMEOUT_MS = 30_000;
/**
 * How long a Stop script's probe waits for the host. One scan and one connection
 * read, about 50 ms measured, and outside the reap queue, so anything near this
 * bound is a host in trouble, and no probe answer means no script.
 */
const TASK_PROBE_TIMEOUT_MS = 5_000;
/** How long a task reap waits for a parked PTY of its task to exit: the
 *  deferred force-kill's grace plus the same kill propagation `suspend()`
 *  allows (`gracefulPtyShutdown`). */
const PARKED_EXIT_WAIT_MS = KILL_GRACE_MS + 1500;
/** How long a suspend waits on the host for the scrollback its last-resort
 *  agent session id scan reads. The scan is a fallback; the suspend is not. */
const SUSPEND_SCROLLBACK_SCAN_TIMEOUT_MS = 2_000;
/** How long a teardown waits for a spawn it cancelled to settle, matching
 *  awaitExit's own safety timeout for a PTY that never reports its exit. */
const SPAWN_SETTLE_TIMEOUT_MS = 10_000;
/** The leftover list's recheck: one handle read per process, so a host this
 *  slow is busy, and the next recheck asks again. */
const REPORTED_PROCESS_CHECK_TIMEOUT_MS = 5_000;
/** A worktree holder's stop by creation time (`stopProcessByCreationTime`),
 *  which waits inside the project's git queue. One measured 1.1 s on Windows,
 *  most of it the reap's 1 s grace. The host runs Stops one at a time, and
 *  only another Stop starting gives a waiting one its budget back. The removal
 *  posts every holder's Stop at once, so a Stop that hangs holds that queue
 *  this long at most, about the removal reap's own 5 s scan cap, where a
 *  reap's budget would hold it 30 s. */
const WORKTREE_HOLDER_STOP_TIMEOUT_MS = 5_000;

/**
 * The events a session hidden until adopted still emits: raw output signals,
 * which a surface subscribes to only for a session it shows. Every other event
 * of a hidden session is kept from listeners (`SessionManager.emit`).
 */
const EVENTS_A_HIDDEN_SESSION_EMITS: ReadonlySet<string | symbol> = new Set(['output-seen', 'data', 'data-tap', 'pty-resize']);
/** Where a hidden session's 'exit' goes instead, for `awaitExit` alone. */
const HIDDEN_SESSION_EXIT = 'hidden-session-exit';
/** How often `awaitAltScreen` reads the alt-screen mirror while it waits. */
const ALT_SCREEN_POLL_MS = 100;
/**
 * `awaitStartupDrawn`: the quiet that ends an agent's startup drawing, and the
 * longest it waits. Codex 0.171.0 paused 340 ms between its first frame and its last.
 */
const STARTUP_DRAWN_IDLE_MS = 600;
const STARTUP_DRAWN_CAP_MS = 5_000;
/**
 * How long after its SessionStart an agent judged fullscreen may still enter the alternate
 * screen (`awaitInputReady`). Measured on Claude 2.1.358: at most 560 ms after the hook, and
 * usually before it. The rest is room for a slow computer.
 */
const LATE_ALT_SCREEN_MS = 5_000;
/** How often `awaitInputReady` reads the screen of an agent that started outside the alternate screen. */
const CLASSIC_SCREEN_READ_MS = 1_000;
/**
 * How long `hasAgentLeft` waits for the process of a launch whose agent has not
 * reported itself, and how often it looks. The launch line runs the agent within
 * a second or so, and Windows may scan the program first. `awaitLateLaunchLine`
 * looks as often while a slow shell has not run that line.
 */
const AGENT_PROCESS_WAIT_MS = 5_000;
const AGENT_PROCESS_POLL_MS = 250;
/**
 * How long a Reset terminal repaint holds its first resize leg before putting the
 * grid back (`resetTerminal`), which is how long the child's frame sits a row short.
 * Claude Code 2.1.319 on Windows answered each leg in 17 to 38 ms and repainted
 * even with no gap at all. Linux needs the gap. A Node 24 child on a Linux pty saw
 * no resize in any of 30 rounds at 0 ms, because it read the winsize after both
 * legs, and saw the short leg in all 30 at 60 ms, with its event loop busy 40 ms in
 * every 45 too (17 of 30 at 20 ms). macOS was not measured. A child that misses the
 * short leg still gets the parser's frame.
 */
export const TERMINAL_REPAINT_LEG_GAP_MS = 60;

/**
 * A Command Terminal's per-session directory, created by `startCommandTerminal` under the folder its command was
 * built for. A remote session's `cwd` is the host's folder, which names nothing on this computer.
 */
function commandTerminalSessionDirectory(session: ManagedSession): string {
  return path.join(session.commandCwd ?? session.cwd, '.kangentic', 'sessions', session.id);
}

/** Best-effort: the directory only holds the bridges' status and event files. */
async function removeCommandTerminalDirectory(sessionDirectory: string): Promise<void> {
  try {
    await fsPromises.rm(sessionDirectory, { recursive: true, force: true });
  } catch {
    // report-ok: removing an ended Command Terminal's folder, which holds only its
    // bridges' status and event files. One a handle still holds stays on disk.
  }
}

/**
 * Report, count or ask for a retry of a failed reap or Stop
 * (`settleTaskReapFailure`). Never rejects.
 */
function settleReapFailure(failure: TaskReapFailureToSettle): Promise<TaskReapFailureSettlement> {
  return settleTaskReapFailure(failure).catch((reportError: unknown) => {
    // report-ok: the reporter itself threw, so there is nothing left to report
    // through. The reap's own result stands, and the caller never retries.
    console.warn('[TASK-REAP] a reap failure report failed:', reportError);
    return 'reported' as const;
  });
}

/**
 * What one host reap request gave main in time, its retry's included: the pids
 * it killed, its entries, and whether it failed. `failed` is the last attempt's:
 * true when its answer carried a failure or no answer came in time.
 */
interface HostReapOutcome {
  killedPids: number[];
  entries: LeftoverProcessEntry[];
  failed: boolean;
}

/** A host reap request that got no answer in time. */
const UNANSWERED_HOST_REAP_OUTCOME: HostReapOutcome = { killedPids: [], entries: [], failed: true };

/**
 * Where a reap's failure reports go: the caller's word, sent as a `caller` tag,
 * and the caller's hold when it reaps again later (`TaskReapReportHold`). The
 * same two fields a failure carries, so a failure spreads it in.
 */
type TaskReapReportRoute = Pick<TaskReapFailureToSettle, 'caller' | 'hold'>;

/**
 * Log what a host reap answered, whether in time or after main stopped waiting,
 * and return its failure for `settleReapFailure`, or null when it did not fail.
 * A request that may not retry is the one retry, so its failure carries `retried`.
 */
function noteHostReapResult(result: TaggedReapResult, hostGapMark: HostSchedulingGapMark, mayRetry: boolean, route: TaskReapReportRoute): TaskReapFailureToSettle | null {
  let failure: TaskReapFailureToSettle | null = null;
  if (result.failureReason) {
    console.warn(`[TASK-REAP] reap failed (non-fatal): ${result.failureReason}`);
    const code = result.failureCode ?? 'reap_error';
    failure = {
      stage: 'reap',
      code,
      loadError: code === 'reader_load' ? result.failureReason : null,
      pass: result.failurePass,
      cause: result.failureCause,
      hostGapMark,
      mayRetry,
      retried: !mayRetry,
      ...route,
    };
  }
  // Processes whose environment could not be read (elevated on Windows,
  // non-dumpable on Linux, CS_RESTRICT under SIP on macOS) may carry the
  // tag unseen. A count only: never which ones, never their contents.
  if (result.unreadableCount > 0) {
    console.log(`[TASK-REAP] ${result.unreadableCount} same-user process(es) had an unreadable environment and were not checked`);
  }
  // What was left running, and why, so a kept process can be explained from
  // the log alone. The killed ones are logged by pid where the reap returns.
  for (const entry of result.entries) {
    const line = leftoverLogLine(entry);
    if (line) console.log(`[TASK-REAP] ${line}`);
  }
  return failure;
}

/**
 * Log and report a Stop the host ran but could not finish, whether it answered
 * in time or later. A Stop is never retried: the user can press it again.
 */
function noteHostStopResult(result: StopProcessResult, hostGapMark: HostSchedulingGapMark): void {
  if (!result.failureCode) return;
  console.warn(`[TASK-REAP] stop failed (non-fatal): ${result.failureReason}`);
  // A Stop never loads the reader (the reap that listed the process did), so no load error rides along.
  void settleReapFailure({
    stage: 'stop',
    code: result.failureCode,
    pass: result.failurePass,
    cause: result.failureCause,
    hostGapMark,
    mayRetry: false,
    caller: 'leftover_list',
  });
}

/** The sent ids the host has not heard of, as the field a write command carries them in. Taken once. */
function takeUnpostedQuotedIds(session: ManagedSession): { quotedSessionIds?: string[] } {
  const unposted = session.unpostedQuotedSessionIds;
  if (!unposted?.length) return {};
  session.unpostedQuotedSessionIds = undefined;
  return { quotedSessionIds: unposted };
}

/** A session a host kept running, and what its record counted of this run before the app last let go of it. */
export type RemoteSessionAdoption = SpawnSessionInput & {
  id: string;
  remote: SpawnRemote;
  /** The command and prompt the agent was started with, from the record. A take-back types neither. */
  openingText?: string | null;
  runSoFar?: { toolBreakdown: PerToolStat[]; compactionCount: number };
  /** The model the record last saw the agent report, shown until the agent reports one again. */
  modelSoFar?: { id: string; displayName: string };
  /** Occupancy the record last saw, shown until the agent reports one again. */
  occupancySoFar?: number;
};

/** A spawn inside doSpawn(): see `SessionManager.spawnsInFlight`. */
interface InFlightSpawn {
  taskId: string;
  projectId: string;
  /** A Command Terminal or a workflow's own agent, which holds no column's slot. */
  columnExempt: boolean;
  cancelled: boolean;
  /** The exit of the PTY a cancelled spawn's host had already started. */
  abandonedPtyExit: Promise<void> | null;
  /** Resolves once the spawn has finished, or been abandoned and its PTY exited. */
  settled: Promise<void>;
}

export interface SessionManagerOptions {
  /**
   * Override activity-engine timings. Production code does not pass
   * this; tests use it to shrink debounce/escape-hatch/watchdog
   * windows so assertions don't have to wall-clock-wait the production
   * defaults.
   */
  activityEngineOptions?: ActivityEngineOptions;
  /**
   * How long a session must stay unwatched before its grid is parked back at
   * the resting grid (see scheduleRestingGridRestore). Production uses the
   * default; tests shrink it so they need neither fake timers nor a wall-clock
   * wait.
   */
  restingGridDelayMs?: number;
  /**
   * Where the PTYs live. Production passes the `kangentic-pty-host` utility
   * process (`host/utility-pty-host-transport.ts`); without one the host core
   * runs in this process, which is what the unit tests use.
   */
  ptyHostTransport?: PtyHostTransport;
}

/**
 * The `'transient-turn-ended'` event's payload: a transient session (a Command Terminal, a
 * workflow's or a Design agent's) ended a turn. Kept off `'turn-ended'`, whose listeners act
 * on a task's own agent.
 */
export interface TransientTurnEndedPayload {
  sessionId: string;
  /** When the turn began (epoch ms), or null when the engine never saw it begin. */
  turnStartedAt: number | null;
}

/**
 * The `'turn-ended'` event's payload: a turn the agent itself ended has
 * settled (`ActivityEngineCallbacks.onTurnEnded`). Carries the session that
 * ended the turn, which for an isolated column (Code Review) is that column's
 * session, never the task's main one.
 */
export interface TurnEndedPayload {
  sessionId: string;
  taskId: string;
  projectId: string;
  agentSessionId: string | null;
  isolatedSwimlaneId: string | null;
  /**
   * When the turn began (epoch ms), or null when the engine never saw it begin.
   * A consumer compares it with when the task entered its column, so a turn
   * that started before a move is never judged by the new column.
   */
  turnStartedAt: number | null;
  /**
   * The turn's identity: how much work the agent had reported when the turn
   * ended (`SessionEngineState.workSerial`). A consumer that acts on the turn
   * later asks `SessionManager.isLatestTurn` with it.
   */
  workSerial: number;
  /**
   * Where the turn began in the session's transcript, or null when that is not
   * known (an agent with no window read, a fresh spawn's first turn, a session
   * whose trail had not been read). A consumer reads the turn's reply from it
   * (`readSessionFinalReply`), so a turn that wrote no text never hands on the
   * text an earlier turn ended on. A byte offset, not a time: the CLI stamps
   * its transcript with its own clock.
   */
  transcriptAnchor: TranscriptAnchor | null;
  /**
   * True on a drain's turn end whose turn was already reported held
   * (`'turn-ended-held'`, `ActivityEngineCallbacks.onTurnEndedHeld`), so a
   * consumer that acted then does not act on the same turn again. Absent or
   * false everywhere else.
   */
  heldReported?: boolean;
}

/**
 * The `'turn-anchor'` event's payload: where a task session's open turn began
 * in its transcript, or null once its turn end took that (or a turn with none,
 * such as a fresh spawn's first turn whose conversation id was not minted at
 * spawn). Persisted on the session row so a restart that
 * cuts the turn off before its Stop can hand the position to the recovery
 * resume (`carried-owner-turn.ts`). Only a turn start, a read that moves the
 * anchor, and a turn end announce it: a quit, kill or exit never clears it.
 */
export interface TurnAnchorPayload {
  sessionId: string;
  taskId: string;
  projectId: string;
  anchor: TranscriptAnchor | null;
  /** When the turn began (epoch ms), or null when `anchor` is null. */
  turnStartedAt: number | null;
}

/** How long the board's stop of a task lasts (`SessionManager.setTaskStopped`). */
export type TaskStop = 'turn' | 'visit';

/**
 * The `'session-resumed'` event's payload: a task session spawned to resume a
 * conversation (a Resume, a workflow's Resume, or recovery at launch or after
 * a pty host crash) is running. It comes back idle with no turn end, so a
 * listener that acts on turn ends learns of it here. `workSerial` is the
 * session's work serial as it came back: a turn the user starts after the
 * resume moves it (`SessionManager.isLatestTurn`). A resume begins no turn, so
 * it has no turn start and no transcript anchor.
 */
export type SessionResumedPayload = Omit<TurnEndedPayload, 'turnStartedAt' | 'transcriptAnchor'> & {
  /** Who resumed it: a person, or Kangentic after a restart (`'recovery'`). */
  resumedBy: SessionResumer;
};

/** Per-session pipeline numbers for the dev terminal-pipeline route. */
export interface SessionPipelineStats {
  sessionId: string;
  taskId: string;
  status: string;
  focused: boolean;
  pendingBytes: number;
  scrollbackBytes: number;
  paused: boolean;
  inFlightBytes: number;
}

/** Every dimension main and the host know for one session's terminal. */
export interface SessionTerminalDimensions {
  sessionId: string;
  taskId: string;
  status: string;
  ptyCols: number | null;
  ptyRows: number | null;
  lastCols: number | null;
  lastRows: number | null;
  lastDesktopCols: number | null;
  lastDesktopRows: number | null;
  pendingResizeCols: number | null;
  pendingResizeRows: number | null;
  pendingRepaintAt: number | null;
  pendingRepaintStacked: boolean;
  inAltScreen: boolean;
  geometryChangedAtRingIndex: number | null;
}

/**
 * The mobile bridge's answers to the two questions the resting-grid park
 * must ask, injected via setMobileTerminalProbe because the dependency
 * points the other way (the bridge listens to this manager, never vice
 * versa). `isSizeHeld` is the armed terminal-size-guard entry - the actual
 * hold, which no last-writer origin heuristic can stand in for: a desktop
 * resize makes itself the last writer while the guard stays armed. And
 * `hasStreamSubscriber` is the interest that makes a park worth a reflow at
 * all: the park exists so a phone does not mirror whatever strip the last
 * desktop surface left behind, so a desktop nobody paired (no probe) or a
 * session no phone is streaming must never pay its SIGWINCH + repaint.
 * `hasStreamSubscriber` also answers the idle sweep (`isTaskOpen`): only a
 * phone's open task screen asks for terminal bytes.
 */
export interface MobileTerminalProbe {
  isSizeHeld(sessionId: string): boolean;
  hasStreamSubscriber(sessionId: string): boolean;
}

/**
 * Where a session's earlier runs come from: the stored records of its track
 * (the same task and isolated swimlane), which only the database layer can
 * read. Injected via setEarlierRunsSource, since the pty layer has no
 * database. Every resume is a new record, so these are what keep a resumed
 * session's tool-call count and per-tool table from starting at zero.
 */
export interface EarlierRunsSource {
  /** The stored tool totals of the track's records, the live one excluded. */
  readToolTotals(session: Session): ToolCallTotals;
  /**
   * Fill the per-tool Tokens estimates those records lack (a run that ended at
   * app quit stores none). Started without waiting at spawn; resolves true
   * when any record changed, and never rejects.
   */
  fillMissingResultTokens(session: Session): Promise<boolean>;
}

/**
 * Long enough that switching a session between surfaces (which unfocuses and
 * refocuses within a frame or two) never reshapes the PTY in the gap, short
 * enough that a phone watching a session the desktop just stopped showing gets
 * a usable grid while the user is still looking at it.
 */
const RESTING_GRID_DELAY_MS = 1000;

/**
 * The grid an unwatched session rests at: DETAIL-shaped, deliberately not the
 * 120x30 spawn default (user decision 2026-08-02, from a live A/B on the
 * phone). The phone mirrors this grid 1:1, and a phone-fitted narrow grid was
 * built, tested end to end, and judged LESS readable than the desktop's own
 * layout - Claude Code draws its rules and boxes for a wide frame, and at
 * ~49 cols they dominate every line while the text wraps. Resting at the
 * size a task detail typically fits means the phone's view is identical
 * whether the detail is open or closed, and pan/zoom spends the density.
 */
const RESTING_GRID_COLS = 210;
const RESTING_GRID_ROWS = 48;

/**
 * The row floor for a session a phone is actively streaming. Below this, the
 * phone's 1:1 mirror is a sliver of its screen with no recovery available
 * away from the desk (user decision 2026-08-02: that view must never reach a
 * phone). The bottom terminal panel's strip (~14 rows) sits well below the
 * floor; any realistic task detail sits well above it, so detail-driven grids
 * always win. Enforced in resize() (refuse desktop shrinks below the floor
 * while a phone streams) and at subscribe time (park a session already stuck
 * below the floor even though a desktop surface holds it).
 */
const MOBILE_USABLE_MIN_ROWS = 20;

/**
 * How long after a session's PTY spawns before the agent-absence sweep may
 * judge it. This is the one window where "no agent process under the shell" is
 * genuinely expected rather than a fault: the SHELL starts first, Kangentic
 * writes the agent CLI command to its stdin ~100ms later (a further 200ms
 * behind a Windows cwd fixup - see session-spawn-flow), and the CLI process
 * still has to start; a heavy shell profile can stall even reading that stdin.
 *
 * Past this grace a launch whose agent showed it ran is judged on the process
 * tree alone. One that never showed it is judged here only when its output
 * already names a cause; otherwise it waits for `launchStartBoundMs`. A
 * shell still in its profile shows the same empty tree as an agent that left,
 * and on one install a Windows PowerShell profile held every board launch past
 * this grace, so each was paused and retried with its line still waiting
 * (Sentry DESKTOP-2E). A SLOW-STARTING agent never needed this grace at all -
 * its process exists from the moment it launches, it has just not drawn a
 * frame yet, which is exactly the distinction that makes the process tree a
 * safer signal than a first-output timeout.
 */
const AGENT_SPAWN_GRACE_MS = 30_000;

/**
 * How long a launch gets to show its agent once the shell has run its typed
 * line. It matters only for a line that ran late: one that ran in the first
 * minute is judged at `AGENT_START_CEILING_MS` as before.
 *
 * A slow Windows PowerShell ran the line 100 s after the spawn, and the launch
 * was judged at 124 s with nothing shown yet, then paused and started again. The
 * retry showed its agent 9 s after its own line (Sentry DESKTOP-2E on 0.74.0).
 * `AGENT_SPAWN_GRACE_MS` would have given that launch 6 s more. This is 2.5
 * times the silence it had shown and over 6 times what the retry took. It covers
 * only the time to a live process, since the sweep leaves a shell with one alone.
 *
 * It is also longer than `launchOutputCheckIntervalMs` ever is (45 s), so a read
 * owed to what the line printed comes before the launch is judged.
 */
const LATE_LINE_START_GRACE_MS = 60_000;

/**
 * How long a shell that looks stopped (`shellLineStateOf`) must print nothing before the wait
 * for its typed line ends.
 *
 * Windows PowerShell draws its prompt before it reads the line that waits for it: 2.7 s and
 * 3.4 s before, after a profile of 20 s and 150 s, on a fast computer
 * (`scripts/probe-powershell-slow-shell-typed-line.js`). The computers this wait is for are
 * many times slower. A long quiet costs an ordinary failure nothing, since a shell that stops in
 * its first minute is still judged at `AGENT_START_CEILING_MS`.
 */
const SHELL_STOPPED_QUIET_MS = 60_000;

/**
 * When the first look at a line that has not run comes, and how often it repeats. The first is
 * early enough for its read to answer by `AGENT_START_CEILING_MS`. A look asks the host for the
 * output only when that is new and quiet, and for the processes only past the ceiling. The two
 * timers that judge a launch at its bound (`armLaunchStartBound`, `armUnjudgedLaunchCheck`) look
 * again at the same pace, since a look can move the bound.
 */
const UNRUN_LINE_FIRST_LOOK_MS = AGENT_START_CEILING_MS - 10_000;
const UNRUN_LINE_LOOK_INTERVAL_MS = 5_000;

/**
 * The shortest wait before the start bound reads a pending launch's output
 * again (`checkPendingLaunchOutput`). The read asks the pty host for the raw
 * ring, so output costs one read per wait, not one per chunk.
 */
const LAUNCH_OUTPUT_CHECK_INTERVAL_MS = 2_000;

/**
 * The wait after a read, which grows to half the time spent past the grace.
 * An agent with no hooks that streams output for the whole bound costs about
 * ten reads, not one every 2 s. A failed launch goes quiet, so the read that
 * follows its last output still comes, a little later. It stops growing at the
 * 45 s it reaches by `AGENT_START_CEILING_MS`, under `LATE_LINE_START_GRACE_MS`.
 */
function launchOutputCheckIntervalMs(elapsedMs: number | null): number {
  if (elapsedMs === null) return LAUNCH_OUTPUT_CHECK_INTERVAL_MS;
  const untilCeilingMs = Math.min(elapsedMs, AGENT_START_CEILING_MS);
  return Math.max(LAUNCH_OUTPUT_CHECK_INTERVAL_MS, (untilCeilingMs - AGENT_SPAWN_GRACE_MS) / 2);
}

/** Epoch ms a session spawned, or null when its start time does not parse. */
function launchStartedAtMs(session: ManagedSession): number | null {
  const startedAtMs = Date.parse(session.startedAt);
  return Number.isFinite(startedAtMs) ? startedAtMs : null;
}

/** Milliseconds since a session spawned, or null when its start time does not parse. */
function launchElapsedMs(session: ManagedSession): number | null {
  const startedAtMs = launchStartedAtMs(session);
  return startedAtMs === null ? null : Date.now() - startedAtMs;
}

/**
 * When a launch that shows no sign of its agent is judged, in ms from its spawn.
 * Every place that asks "is this launch's bound up" asks here.
 *
 * - The shell ran the typed line: the later of `AGENT_START_CEILING_MS` and
 *   `LATE_LINE_START_GRACE_MS` after the line.
 * - It has not: `UNRUN_LINE_CEILING_MS`, or `AGENT_START_CEILING_MS` once its output
 *   showed it stopped (`lineWaitOver`, `armUnrunLineLook`).
 *
 * It moves when the line runs and when the wait ends, either way, so a timer armed for
 * it looks again every few seconds past `AGENT_START_CEILING_MS`.
 *
 * A line stamped once the wait for it was over moves nothing, so a launch already judged
 * stays judged. `AgentOutputTracker` counts from the first chunk, so a stamp can land
 * just past either ceiling.
 */
function launchStartBoundMs(session: ManagedSession): number {
  const unrunLineBoundMs = session.lineWaitOver === true ? AGENT_START_CEILING_MS : UNRUN_LINE_CEILING_MS;
  const startedAtMs = launchStartedAtMs(session);
  if (startedAtMs === null || typeof session.agentOutputAt !== 'number') return unrunLineBoundMs;
  const lineRanAfterMs = session.agentOutputAt - startedAtMs;
  if (lineRanAfterMs >= unrunLineBoundMs) return unrunLineBoundMs;
  return Math.max(AGENT_START_CEILING_MS, lineRanAfterMs + LATE_LINE_START_GRACE_MS);
}

/**
 * True for a session whose PTY runs on an SSH host (#913). Read from `hostId`,
 * which the row keeps after its PTY is gone, and from a live PTY with no pid
 * here, which is how a host PTY's handle says the same thing.
 */
function isOnSshHost(session: ManagedSession): boolean {
  return typeof session.hostId === 'string' || (session.pty !== null && session.pty.pid === null);
}

/**
 * How long a Command Terminal the process tree cannot judge (a WSL shell, a
 * session on an SSH host, or the bg-shell watcher off) waits after its
 * agent's SessionEnd for a SessionStart before it ends. `/clear` and a `/resume` choice each send
 * SessionEnd then SessionStart with the agent still running, and this path has
 * no tree to tell that from an exit, so the settle must outlast the gap.
 *
 * Measured on Claude Code 2.1.294 with `scripts/probe-claude-exit-paths.js`:
 * `/clear` ran the two hooks 148 ms apart, and a `/resume` choice 116 ms
 * apart. A `/resume` picker left open for 8 s ran no hook at all, so a user
 * browsing it is not on the clock. 5 s is more than 30 times the larger gap,
 * and it also outlasts Claude's own exit after the hook (its SessionEnd
 * budget, 1.5 s by default, then about 0.6 s; the measured exits are in
 * docs/architecture/sessions/agent-absence-sweep.md).
 * Gemini CLI's hooks reference documents a SessionEnd and a SessionStart for
 * `/clear` too, with no stated gap.
 */
const COMMAND_TERMINAL_AGENT_END_SETTLE_MS = 5_000;

/**
 * A session's transcript position as sampled from its `TranscriptPositionSource`,
 * and the idle copy kept from one: `settling` while a trail read is running or
 * armed, so a landing read can still move the copy (see transcriptReadLanded).
 */
interface TranscriptPositionSample {
  anchor: TranscriptAnchor | null;
  settling: boolean;
}

/**
 * Where a turn began, keyed to the turn by its start stamp. `followsReadInFlight`
 * while the trail read that was running when the turn was stamped has yet to
 * land: that read started before the turn, so its landing moves the anchor once.
 */
interface TurnTranscriptAnchor {
  turnStartedAt: number;
  anchor: TranscriptAnchor | null;
  followsReadInFlight: boolean;
}

/** An idle copy no landing read moves any more: it holds a position, and no read is still out. */
function isFixedIdleCopy(copy: TranscriptPositionSample): boolean {
  return copy.anchor !== null && !copy.settling;
}

export class SessionManager extends EventEmitter {
  private registry = new SessionRegistry();
  /**
   * PTYs whose force-kill is waiting out the exit-sequence grace. Parked OUTSIDE
   * the registry row: `kill()` nulls `session.pty` at once as it always did, so
   * nothing that walks the registry (a respawn's sibling drain, `awaitExit`'s
   * status checks) can see or cut short a deferred PTY. See
   * lifecycle/deferred-kill.ts for why the grace exists.
   */
  private deferredKills = new DeferredKillRegistry({ killPty: safeKillPty });
  private shellResolver = new ShellResolver();
  private configuredShell: string | null = null;
  /** Which sessions' agents are on screen (`markAgentReady`), and the
   *  backstop timer for each one still waiting. */
  private firstOutputTracker = new FirstOutputTracker();
  /**
   * Sessions launched while their worktree's setup script runs and not yet
   * adopted by their task's spawn (`spawn({ hiddenUntilAdopted })`,
   * `adoptSession`). The database knows nothing of them, so no listener may:
   * `emit` keeps every event of theirs from listeners but the raw output
   * signals, and the lookups that hand a task its session skip them.
   */
  private readonly hiddenUntilAdopted = new Set<string>();
  /**
   * SSH hosts whose link is not connected right now (#913). A session on one of them hears nothing, so
   * its silence is held against it by neither the activity watchdog nor the idle timeout. Only a link
   * event changes it; a drop never changes a session's own state.
   */
  private readonly hostsWithLinkDown = new Set<string>();
  /**
   * Sessions whose agent draws its input box in the alternate screen
   * (`spawn({ inputInAlternateScreen })`). Until the TUI enters it, any screen
   * on show is one the agent draws first, so `awaitInputReady` holds a
   * background paste back. It takes a session out once the agent reported its
   * start and never entered that screen, since its renderer was misjudged.
   */
  private readonly inputInAlternateScreen = new Set<string>();
  /**
   * Sessions whose agent has taken a prompt (its hook reported one). Such an
   * agent is past every screen it shows before its input box, whatever its
   * renderer, so `awaitInputReady` no longer needs the alternate screen for it.
   */
  private readonly tookPrompt = new Set<string>();
  /**
   * The pty host: every PTY, its output pipeline (ring, headless parser,
   * transcript, detectors), backpressure and the redraw filter live there.
   */
  private readonly host: PtyHostClient;
  /** Set by `killAll()`: how long the pty host may wait for exits after
   *  `dispose()`, so it is gone inside the quit drain's deadline. */
  private hostExitWaitMs: number | undefined;
  /** Keeps a remote session's folder in step with its host's (#913); null until startup sets it. */
  private remoteSessionRelay: RemoteSessionRelay | null = null;
  private liveSpawnRefusalSettler: LiveSpawnRefusalSettler | null = null;
  /** Main's mirror of each session's alternate-screen state, from the host. */
  private inAltScreen = new Map<string, boolean>();
  /** Main's mirror of whether each session's program turned on bracketed paste (mode 2004), from the host. */
  private bracketedPasteModes = new Map<string, boolean>();
  /** The column count each session's ring was last sized to, mirroring the
   *  host's buffer so `resize()` reports colsChanged synchronously. */
  private bufferCols = new Map<string, number>();
  /** Raw output subscriptions per session (`subscribeDataTap`). */
  private dataTapRefs = new Map<string, number>();
  /** Where an in-process host writes transcripts (unit tests). */
  private transcriptSinkFor: ((projectId: string) => TranscriptSink | null) | null = null;
  /** Whether a session's plan approval decision approves its next plan (`setPlanApprovalLookup`). */
  private planApprovalLookup: ((sessionId: string) => boolean) | null = null;
  /** Whether a task has a window open in any renderer (`setTaskWindowLookup`). */
  private taskWindowLookup: ((projectId: string, taskId: string) => boolean) | null = null;
  /**
   * Sessions currently visible in the renderer (terminal panel + command bar overlay).
   * Only these sessions' PTY data is emitted via IPC - background sessions
   * accumulate silently in the scrollback buffer. This eliminates O(N) IPC
   * flooding when many sessions run concurrently.
   *
   * Default-closed: an empty set means NO session's data is forwarded. The
   * renderer pushes the real set from AppLayout's first render
   * (useFocusedSessionsSync) and sends a legitimately empty set when no
   * terminal is visible (Backlog view, hidden panel); an unfocused session
   * catches up via getScrollback() on focus. Any headless caller listening on
   * the manager's 'data' event must call setFocusedSessions first. The
   * focus-independent seams are 'data-tap' (raw bytes, for a session someone
   * holds a `subscribeDataTap` on) and 'output-seen' (no bytes, every session).
   */
  private focusedSessionIds = new Set<string>();
  /**
   * Per-renderer visible sets, unioned into `focusedSessionIds` above. The union
   * is what gates emitting at all; the individual sets are the ROUTING TABLE for
   * which renderer each session's bytes belong to (a session is hosted by exactly
   * one renderer, because the task-detail owner registry says so).
   */
  private focusedByRenderer = new Map<number, Set<string>>();
  /**
   * Main's mirror of each session's unsent prompt text. The ledger itself runs
   * in the pty host (`PromptDraftLedger`), where every write reaches the PTY,
   * a renderer's keystrokes included, which no longer cross this process; the
   * host reports each change (`promptDraft`). Read by keystroke injection so an
   * auto_command never concatenates onto a draft.
   */
  private promptDraftMirror = new Map<string, string>();
  /** When a person last typed into each session (epoch ms), from the host's `userInput` reports. */
  private lastUserInputAt = new Map<string, number>();
  /** Renderers that hold a direct port to the host, to re-issue on a host restart. */
  private portRenderers = new Set<number>();
  /**
   * Terminal dimensions from a resize that arrived before the session's PTY
   * existed (the renderer mounted and fit its container before the auto-resume
   * spawn landed, or while the session was queued/suspended awaiting spawn).
   * performSpawn consumes this so the PTY spawns at the real fitted size
   * instead of the 120x30 default, so no post-spawn corrective resize (and its
   * stale-geometry repaint window) is needed. Keyed by session id, independent of
   * the registry so it survives the registry.delete of a same-id spawn: a queue
   * promotion, which is also where the resting-grid park stashes for a queued
   * placeholder. A board respawn mints a NEW id, so it reads the replaced row's
   * stash as that row's grid (successorGridFor) and then drops it
   * (forgetSessionGrid). Otherwise consumed at spawn (takePendingResize), with
   * anything a promotion's placeholder stashed during the host round trip
   * dropped once the new row is registered, or dropped on kill. A phone's
   * grid is never stashed.
   */
  private pendingResizes = new Map<string, { cols: number; rows: number }>();
  /**
   * The restore leg of a Reset terminal repaint still waiting on its gap, by
   * session id (see `resetTerminal`), with the rows it puts back. A real resize
   * drops the entry, since from there the grid is that resize's and the restore
   * has nothing to put back.
   */
  private terminalRepaintRestores = new Map<string, { timer: NodeJS.Timeout; rows: number }>();
  /**
   * The last grid a DESKTOP-origin resize set per session - the restore
   * target when a paired phone that resized the PTY (fit-to-phone mode)
   * releases it. Written on every desktop-origin resize (live or pre-spawn
   * stash); lazily seeded with the current PTY grid the first time a
   * mobile-origin resize arrives for a session the desktop never resized,
   * so the restore always lands on what the desktop last had, never on a
   * phone-shaped grid. Cleared on kill/remove with pendingResizes.
   */
  private lastDesktopDimensions = new Map<string, { cols: number; rows: number }>();
  /** See MobileTerminalProbe; null until the bridge attaches (or forever, unpaired). */
  private mobileTerminalProbe: MobileTerminalProbe | null = null;
  /** See EarlierRunsSource; null until the IPC layer wires it (and in unit tests). */
  private earlierRunsSource: EarlierRunsSource | null = null;
  /** See TranscriptPositionSource; null until the IPC layer wires it (and in unit tests). */
  private transcriptPositionSource: TranscriptPositionSource | null = null;
  /**
   * Each session's transcript position as of its last commit to idle: where
   * its next turn begins. Copied at idle rather than when the turn starts,
   * because the engine can notice a turn after the turn has written text, and
   * a copy taken then could already cover that text. A copy taken at idle
   * predates any later turn. `settling` while a read pending at the commit
   * has yet to land (see transcriptReadLanded).
   */
  private idleTranscriptAnchors = new Map<string, TranscriptPositionSample>();
  /**
   * Every agent session id a session of this run captured, by the session that
   * captured it. Kept past the row's removal, since a sibling that exited before
   * a session settles still owns its rollout (Sentry DESKTOP-36 on 0.63.0). The
   * store check excludes other sessions' ids (`claimedSessionIdsBesides`).
   * Bounded, oldest out first.
   */
  private claimedAgentSessionIds = new Map<string, string>();
  /** The tasks the board has stopped, and how long each stop lasts (`setTaskStopped`). */
  private stoppedTasks = new Map<string, TaskStop>();
  /** The anchor of each session's current turn (see noteTurnStarted). */
  private turnTranscriptAnchors = new Map<string, TurnTranscriptAnchor>();
  /**
   * When each session's current turn was started by its spawn or by new input,
   * never by a plan approval (see workTurnStartedAt).
   */
  private workTurnStarts = new Map<string, number>();
  /**
   * Pending resting-grid restores, keyed by session. See
   * scheduleRestingGridRestore.
   */
  private restingGridTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * Pending Command Terminal end settles, keyed by session. See
   * noteCommandTerminalAgentEvent.
   */
  private agentEndSettleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * The start bound's output reads in progress or cooling down, keyed by
   * session, and whether output landed since the read began. See
   * checkPendingLaunchOutput. An entry lives at most one read plus its
   * cooldown (launchOutputCheckIntervalMs, under 45 s inside the bound).
   */
  private readonly launchOutputChecks = new Map<string, { outputSinceRead: boolean }>();
  /**
   * Per-renderer sets of sessions with an xterm MOUNTED, unioned into
   * mountedSessionIds below. Broader than focus on purpose: a PARKED terminal
   * (Backlog view, occluded window) is unfocused but still mounted, holding a
   * grid it will never re-send - xterm emits a resize only when its OWN size
   * changes. Reshaping such a PTY leaves the two permanently disagreeing, so
   * a mounted session's grid is never parked.
   */
  private mountedByRenderer = new Map<number, Set<string>>();
  private mountedSessionIds = new Set<string>();

  // Sub-modules owned by SessionManager. Cross-wired in the constructor
  // below; `telemetry` and `sessionHistoryReader` form a cycle (the
  // telemetry's onAgentSessionId attaches the history reader; the reader
  // calls back into telemetry) which is resolved via definite-
  // assignment (`!`) so their callbacks can reference each other.
  private sessionQueue: SessionQueue;
  private telemetry!: SessionTelemetry;
  private sessionHistoryReader!: SessionHistoryReader;
  private statusFileReader: StatusFileReader;
  private sessionFiles: SessionFileManager;
  private sessionIdManager: SessionIdManager;
  /** Where an account keeps its login (`setAccountHomeResolver`). Null until the account handlers set it. */
  private accountHomeResolver: ((accountId: string) => string | null | undefined) | null = null;
  private activityEngineOptions: ActivityEngineOptions | undefined;
  private restingGridDelayMs: number;

  constructor(options: SessionManagerOptions = {}) {
    super();
    // The mobile bridge's read-stream feed attaches per-subscription listeners
    // (data-tap/activity/usage/event) for every session a paired phone streams,
    // on top of the app's own baseline listeners. That legitimately crosses
    // Node's default max of 10 per event, so raise the cap to keep a normal
    // multi-session fan-out from tripping a spurious MaxListenersExceededWarning
    // (a genuine leak still shows as an unbounded climb well past this).
    this.setMaxListeners(100);
    this.activityEngineOptions = options.activityEngineOptions;
    this.restingGridDelayMs = options.restingGridDelayMs ?? RESTING_GRID_DELAY_MS;

    this.sessionQueue = new SessionQueue({
      // A promotion holds a slot while it spawns, as a direct spawn does: its
      // placeholder is 'queued', which countRunning does not count, so for the
      // host round trip the limit would otherwise read one low and let a direct
      // spawn past it.
      spawner: async (input) => {
        this.spawningCount++;
        try {
          await this.doSpawn(input);
        } catch (error) {
          // A teardown took the session over while it spawned: not a failure.
          if (isAbortError(error)) return;
          // Its folder went while it waited, or its command cannot start. The
          // queue moves on either way, so the row is settled here, or the card
          // would read Queued for good.
          if (error instanceof AgentStartRefusedError && input.id) {
            // A direct start's refusal is reported by its caller. A promotion has
            // none, and the one refusal that is a launcher gap still has to say so.
            if (error instanceof AgentBatchShimUnresolvedError) {
              reportPreflightFailure({ cause: 'queued_start', error, agent: input.agentName ?? null, startPath: input.startPath });
            }
            this.refuseQueuedStart(input.id, error);
            return;
          }
          throw error;
        } finally {
          this.spawningCount--;
        }
      },
      getActiveCount: () => this.activeCount,
      // The configured cap arrives through setMaxConcurrent when the config is
      // applied; until then the queue holds the same default a fresh config has.
      maxConcurrent: DEFAULT_CONFIG.agent.maxConcurrentSessions,
    });

    const transport: PtyHostTransport = options.ptyHostTransport ?? this.createInProcessHost();
    // A utility host that keeps crashing falls back to the core in this
    // process, which is how every terminal ran before the host existed.
    transport.setFallbackFactory?.(() => this.createInProcessHost());
    this.host = new PtyHostClient(transport);
    this.host.setEventHandler((event) => this.handleHostEvent(event));
    this.host.setLifecycleHandler({
      // The host died and its PTYs were reported exited (each through the
      // spawn flow's own exit handling). The IPC layer resumes the sessions,
      // but only those the host took down: one main was already ending (a
      // suspend inside its exit window, a kill inside its grace) stays ended
      // rather than being resumed against that intent.
      onHostLost: (sessionIds) => {
        const takenDown = sessionIds.filter((sessionId) => {
          const session = this.registry.get(sessionId);
          return !session || (session.status !== 'suspended' && session.intentionalExit !== true);
        });
        this.emit('pty-host-lost', takenDown);
      },
      onHostRestarted: () => {
        // The new host knows nothing. Every renderer's port died with the old
        // one, so the IPC layer issues each a new one first (synchronously,
        // inside this emit); then what gates its output.
        this.emit('renderer-ports-lost', [...this.portRenderers]);
        for (const [rendererId, sessionIds] of this.focusedByRenderer) {
          this.host.post({ type: 'setRendererFocus', rendererId, sessionIds: [...sessionIds] });
        }
        this.publishTapped();
        this.emit('pty-host-restarted');
      },
    });

    this.sessionIdManager = new SessionIdManager({
      hasAgentSessionId: (id) => this.telemetry.hasAgentSessionId(id),
      notifyAgentSessionId: (id, capturedId, source) => this.telemetry.notifyAgentSessionId(id, capturedId, source),
      sessionExists: (id) => this.registry.has(id),
      agentSessionIdOf: (id) => this.registry.get(id)?.agentSessionId ?? null,
      claimedSessionIdsBesides: (id) => {
        const session = this.registry.get(id);
        return session ? this.claimedSessionIdsBesides(session) : new Set<string>();
      },
      typedLineRanAt: (id) => this.registry.get(id)?.agentOutputAt ?? null,
      mayHaveBeenPrompted: (id) => {
        const session = this.registry.get(id);
        // A row that is gone, or a spawn that did not say how its prompt went in, proves nothing.
        if (!session || session.openingPrompt !== 'none') return true;
        return session.hasUserInput === true
          || session.hasSystemSubmit === true
          || typeof session.promptObservedAt === 'number';
      },
      onCaptureWindowPassed: (id) => {
        const session = this.registry.get(id);
        if (!session) return;
        const storeEvidence = session.agentParser?.runtime?.sessionId?.storeEvidence;
        const loginEvidence = session.agentParser?.runtime?.sessionId?.loginEvidence;
        const hookLoadEvidence = session.agentParser?.runtime?.sessionId?.hookLoadEvidence;
        const cliTarget = session.cliTarget ?? null;
        // The login the session read is in its account's home, which may not be the agent's own.
        const accountHome = this.accountHomeOf(session);
        // A session on a host runs a CLI this computer cannot ask, and one whose account home
        // cannot be told read a login nobody can name, so either reads `unknown`. The check runs
        // the CLI with no shell, so it gets the batch shim a PowerShell or Git Bash launch ran a
        // sibling of: that sibling does not start outside its shell.
        const launchedCliPath = session.hostId || accountHome === undefined ? null : session.agentCliPath ?? null;
        const cliPath = launchedCliPath === null || cliTarget ? launchedCliPath : headlessCliPath(launchedCliPath);
        // The store check is asked about this session, so it takes the spawn time. It runs again when a
        // never-captured session settles, so a conversation made after the window is still found.
        const startedAtMs = Date.parse(session.startedAt);
        const spawnedAt = Number.isFinite(startedAtMs) ? new Date(startedAtMs) : undefined;
        // The ids other sessions claimed are read at each call: the check runs again at the settle,
        // and a sibling's id can arrive between the two.
        noteSessionIdCaptureWindowPassed(
          session,
          storeEvidence
            ? () => storeEvidence({ cwd: session.commandCwd, cliTarget, spawnedAt, claimedSessionIds: this.claimedSessionIdsBesides(session) })
            : null,
          loginEvidence ? () => loginEvidence({ cliPath, cliTarget, accountHome: accountHome ?? null }) : null,
          hookLoadEvidence
            ? (phase) => hookLoadEvidence({ cwd: session.commandCwd ?? session.cwd, eventsOutputPath: session.eventsOutputPath ?? null, cliTarget, spawnedAt, phase })
            : null,
          {
            conversationStartsAtFirstPrompt: session.agentParser?.runtime?.sessionId?.conversationStartsAtFirstPrompt === true,
            readOutput: this.launchOutputReaderOf(session),
          },
        );
      },
      onCaptureOutcome: (id, outcome) => {
        reportSessionIdCaptureOutcome(id, outcome, this.registry.get(id)?.status ?? null, (session) => this.launchOutputReaderOf(session));
      },
    });

    this.telemetry = new SessionTelemetry({
      onUsageChange: (sessionId, usage) => this.emit('usage', sessionId, usage),
      onActivityChange: (sessionId, activity, reason) => {
        // The host's redraw filter reads the current activity (a repaint
        // after a resize must not wake an idle session).
        this.host.post({ type: 'setActivity', sessionId, activity });
        // activity-state-ok: granular, only a commit to idle ends a turn; a
        // permission prompt is the same turn and must not move its anchor.
        if (activity === 'idle') this.idleTranscriptAnchors.set(sessionId, this.sampleTranscriptPosition(sessionId));
        if (isActive(activity)) this.releaseTurnStop(sessionId);
        this.timeDesignAgentTurn(sessionId, activity);
        this.emit('activity', sessionId, activity, this.withStoppedMark(sessionId, reason));
      },
      // A separate event, not 'activity', and that separation is load-bearing
      // rather than tidy. Ten listeners read 'activity' as "the state changed",
      // and several of them ACT on it: the mobile push notifier wakes a phone,
      // the desktop notifier raises a toast, turn-completion drives auto-move,
      // the terminal submit scheduler releases queued keystrokes, and the
      // interval recorder opens and closes `session_activity_intervals` rows.
      // A long turn reports a reason ~180 times against ~3 real transitions, so
      // routing these onto 'activity' would fire all of that on a refresh whose
      // only new information is which reason to draw.
      onReasonChange: (sessionId, activity, reason) =>
        this.emit('activity-reason', sessionId, activity, this.withStoppedMark(sessionId, reason)),
      // Its own event too, not an 'activity' idle: that idle also comes from an
      // interrupt, a failed turn, PTY silence and the watchdogs, and the
      // listeners here (column automations, workflow steps) act only on a turn
      // the agent finished. A listener that throws must not unwind the engine's
      // commit, so the emit is guarded.
      onTurnEnded: (sessionId, turnStartedAt, workSerial, heldReported) => {
        const session = this.registry.get(sessionId);
        if (!session) return;
        if (session.transient) {
          // Its own event: the board's turn-end listeners act on a task's agent, and a transient
          // session is none. A Design agent's Publish waits on its turn end (#1370).
          try {
            this.emit('transient-turn-ended', { sessionId, turnStartedAt } satisfies TransientTurnEndedPayload);
          } catch (error) {
            sessionManagerReporter.report(error, { tags: { stage: 'transient_turn_ended_listener' } });
          }
          return;
        }
        const payload: TurnEndedPayload = {
          sessionId,
          taskId: session.taskId,
          projectId: session.projectId,
          agentSessionId: session.agentSessionId ?? null,
          isolatedSwimlaneId: session.isolatedSwimlaneId ?? null,
          turnStartedAt,
          workSerial,
          transcriptAnchor: this.takeTurnAnchor(sessionId, turnStartedAt),
          ...(heldReported ? { heldReported: true } : {}),
        };
        try {
          this.emit('turn-ended', payload);
        } catch (error) {
          // A listener that throws stops the ones after it: the column's turn-end
          // automations and the workflow's step check never run for this turn.
          sessionManagerReporter.report(error, { tags: { stage: 'turn_ended_listener' } });
          console.error(`[SESSION] turn-ended listener threw for ${sessionId.slice(0, 8)}:`, error);
        }
      },
      // The turn ended and only background work it left holds the session.
      // The anchor is read, not taken: the drain's own turn end takes it, and a
      // tool-less wake of the same turn still reads from where the turn began.
      onTurnEndedHeld: (sessionId, turnStartedAt, workSerial) => {
        const session = this.registry.get(sessionId);
        if (!session || session.transient) return;
        const payload: TurnEndedPayload = {
          sessionId,
          taskId: session.taskId,
          projectId: session.projectId,
          agentSessionId: session.agentSessionId ?? null,
          isolatedSwimlaneId: session.isolatedSwimlaneId ?? null,
          turnStartedAt,
          workSerial,
          transcriptAnchor: this.peekTurnAnchor(sessionId, turnStartedAt),
        };
        try {
          this.emit('turn-ended-held', payload);
        } catch (error) {
          // As above, for the turn end reported while background work holds the
          // session: its listeners after the one that threw never hear of it.
          sessionManagerReporter.report(error, { tags: { stage: 'turn_ended_held_listener' } });
          console.error(`[SESSION] turn-ended-held listener threw for ${sessionId.slice(0, 8)}:`, error);
        }
      },
      onTurnStarted: (sessionId, turnStartedAt, cause) => this.noteTurnStarted(sessionId, turnStartedAt, cause),
      onEvent: (sessionId, event) => {
        // The agent's own hook: evidence it runs, for an agent that starts
        // without drawing anything the stream can see.
        if (event.type === EventType.SessionStart) {
          this.markAgentReady(sessionId);
          const startedSession = this.registry.get(sessionId);
          if (startedSession) startedSession.agentStartObservedAt ??= Date.now();
        }
        // Any hook proves the agent ran. Not a SessionEnd: a kill synthesizes one.
        const hookSession = event.type === EventType.SessionEnd ? undefined : this.registry.get(sessionId);
        if (hookSession) {
          hookSession.agentHookObservedAt ??= Date.now();
          const synthetic = isSyntheticSessionEvent(event);
          if (!synthetic) hookSession.agentOwnEventAt ??= Date.now();
          // A stand-in made before the shell ran the typed line is no agent yet, for an
          // adapter that reports its start. It counts when that line runs (`agentOutput`).
          if (!synthetic) this.noteAgentRan(hookSession, 'hook');
          else if (!launchOwesAgentSign(hookSession)) this.noteAgentRan(hookSession, 'synthetic_event');
        }
        if (event.type === EventType.Prompt) {
          this.tookPrompt.add(sessionId);
          // A prompt the agent received, not PTY output standing in for one: the
          // tracker pushes that for a session's first frame, and the session-id
          // report counts a capture from this moment (Sentry DESKTOP-4C).
          const promptSession = event.detail === PromptReason.PtyActivity ? undefined : this.registry.get(sessionId);
          if (promptSession) {
            promptSession.promptObservedAt ??= Date.now();
            // It took a prompt, so the person is past the screen its start stopped at, and typed
            // to it there rather than sending from the view.
            this.setStartStalled(sessionId, false);
          }
        }
        this.noteCommandTerminalAgentEvent(sessionId, event);
        this.emit('event', sessionId, event);
      },
      onIdleTimeout: (sessionId) => {
        const session = this.registry.get(sessionId);
        if (session) this.emit('idle-timeout', sessionId, session.taskId, this.telemetry.idleTimeoutMinutes);
      },
      onPlanExit: (sessionId) => this.emit('plan-exit', sessionId),
      onPRCandidate: (sessionId) => {
        // A `gh pr ...` Bash command finished - this is just the hint that NOW is
        // a good time to resolve. The authoritative branch->PR query happens in
        // the IPC listener; forward the raw scrollback so it can degrade to
        // scraping if gh is unavailable.
        void this.host.getRawScrollback(sessionId).then(
          (scrollback) => this.emit('pr-candidate', sessionId, scrollback),
          // report-ok: the host could not hand over the scrollback (down or restarting).
          // The candidate still fires, and the listener's branch query needs no text.
          () => this.emit('pr-candidate', sessionId, ''),
        );
      },
      onBranchPushed: (sessionId, branch) => {
        // The agent's own `git push` named this branch as its destination. The
        // IPC listener records it on the task as the per-task PR anchor; no
        // resolve fires here, the PR does not exist yet.
        this.emit('branch-pushed', sessionId, branch);
      },
      onArtifactPublished: (sessionId, urls, title) => {
        // A publish tool answered with links. The IPC listener keeps the
        // recognised ones on the task as the agent's publish, named by its title.
        this.emit('artifact-links', sessionId, { urls, title, source: 'publish' });
      },
      onArtifactPublishedWithoutLink: (sessionId) => {
        // A publish tool answered with no link; a Publish waiting on it says so if it fails.
        this.emit('artifact-publish-no-link', sessionId);
      },
      agentSessionIdOf: (sessionId) => this.registry.get(sessionId)?.agentSessionId ?? null,
      onAgentSessionId: (sessionId, agentReportedId, options) => {
        // Agent session ID capture covers four cases (the fourth is below):
        // 1. Fresh capture: agent_session_id was null (Codex/Gemini), now captured from hooks/PTY output.
        // 2. Stale recovery: agent_session_id was pre-specified (Claude --resume) but the agent
        //    created a different session (--resume failed silently). DB needs the correct ID.
        // 3. Mid-session move: the agent moved the live conversation to a NEW id (Claude /clear,
        //    or a fork into Claude Code's background daemon), a SessionStart hook said so, and
        //    the status file re-reported it, so this callback fires AGAIN mid-session.
        //    Everything below is repeat-safe: the mutation is value-guarded, and the history
        //    re-attach is blocked by hasReceivedStatus (see the note further down).
        // recoverStaleSessionId() handles all cases - emit unconditionally.
        const session = this.registry.get(sessionId);
        if (!session) return;
        // Every caller here heard the id from the agent or found it in a file the
        // agent wrote. A caller-owned id set at spawn never comes this way.
        session.agentIdReportedAt ??= Date.now();
        this.noteAgentRan(session, 'session_id');
        // On a host the id comes from the host, and the readers here build paths from it (#913). This is
        // where every such id enters, so none that could climb out of a folder reaches a row or a reader.
        // Below the lines above: the agent did run, and a launch read as never started gets a second turn.
        if (session.hostId && !isPlainIdName(agentReportedId)) {
          console.warn(`[SESSION] dropped an agent session id from a host for ${sessionId.slice(0, 8)}: it is no plain name`);
          return;
        }
        // A session past the capture window was waiting on this: a late capture, not a miss.
        // Below the drop above, so an id the row never takes stays a miss.
        this.sessionIdManager.noteCaptured(sessionId, options.source);
        this.rememberClaimedAgentSessionId(agentReportedId, sessionId);
        // The host can stop scanning this session's output for an id, unless this one was only worked
        // out, when the agent's own report is still wanted to confirm it.
        if (!options.inferred) this.host.post({ type: 'setAgentSessionIdKnown', sessionId });
        // Reflect the captured ID on the live Session so the renderer (and
        // tests) can observe it via sessions.list() without a DB round-trip.
        if (session.agentSessionId !== agentReportedId) {
          session.agentSessionId = agentReportedId;
          this.emit('session-changed', sessionId, toSession(session));
        }
        // A session on a host starts copying the transcript this id names (#913).
        this.remoteSessionRelay?.setAgentSessionId(sessionId, agentReportedId);
        this.emit('agent-session-id', sessionId, session.taskId, session.projectId, agentReportedId);
        // Hand off to the session-history reader if the adapter declares
        // a native history hook. Fire-and-forget - the reader logs any
        // failures and degrades gracefully to PtyActivityTracker.
        //
        // For Claude the transcript reader is a background-session FALLBACK,
        // and processStatusUpdate's id capture routes back here. The
        // guard skips a re-attach once status.json has been handed off. Note:
        // on the normal Claude path this callback fires synchronously nested
        // inside the FIRST onUsageParsed - before StatusFileReader sets
        // firstStatusDelivered - so hasReceivedStatus is still false here and
        // the guard does not fire. The no-race guarantee on that path instead
        // comes from SessionHistoryReader.attach being idempotent (the eager
        // spawn-time attach already holds the slot) plus the detach in
        // onFirstStatus (fired right after onUsageParsed) cancelling any
        // in-flight re-attach. The guard covers any path where an id capture
        // could arrive after that handoff - including the mid-session fork
        // (case 3 above): a status-reported id CHANGE implies a prior status
        // write (no adapter reports session ids via both a hook/PTY channel
        // and parseStatus), so by the time it fires here firstStatusDelivered
        // is already true and the deliberately-detached transcript fallback
        // stays detached. status.json remains the live telemetry source for
        // the forked conversation.
        const historyHook = session.agentParser?.runtime?.sessionHistory;
        if (historyHook && !this.statusFileReader.hasReceivedStatus(sessionId)) {
          // 4. A hook moved the conversation with no status channel behind it
          //    (`followsSessionStartMoves`, Qwen's /clear): the tail still holds
          //    the old conversation's file, and an attach is a no-op while it
          //    does, so it is released first and the attach below reads the new
          //    conversation from its start. A move that lands after the session
          //    ended attaches nothing: its cleanup already released the tail.
          if (options?.conversationMoved) {
            if (session.status !== 'running') return;
            this.sessionHistoryReader.detach(sessionId);
          }
          // No startAtEnd here. Cases 1 and 2 are a fresh file under a newly
          // captured id, whose early entries we want. Case 4 is a new
          // conversation (a /clear or /branch, read from its start), or an
          // in-TUI /resume of an older one, where reading from the start is
          // still right: the history parser this case serves reports the
          // latest usage snapshot, which the usage cache replaces, not adds. A
          // spawn-time resume of an existing file never reaches here: the
          // idempotent spawn-time attach (which passes startAtEnd) holds it.
          // A moved conversation's file may not exist until its first prompt,
          // so that attach waits for it while the session runs (`waitForFile`).
          this.sessionHistoryReader.attach({
            sessionId,
            agentSessionId: agentReportedId,
            cwd: session.cwd,
            hook: historyHook,
            agentName: session.agentName,
            cliTarget: session.cliTarget,
            reportsBackgroundCommands: session.reportsBackgroundCommands,
            waitForFile: options?.conversationMoved
              ? () => this.registry.get(sessionId)?.status === 'running'
              : undefined,
          }).catch((error: unknown) => {
            // The reader catches its own file and parser failures, so this is the
            // attach itself: the session shows no model, tokens or context.
            sessionManagerReporter.report(error, { tags: { stage: 'history_attach' } });
            console.warn(`[session-history] attach failed for session=${sessionId.slice(0, 8)}:`, error);
          });
        }
      },
      onSessionStartTranscriptPath: (sessionId, agentSessionId, transcriptPath) =>
        this.noteSessionStartTranscriptPath(sessionId, agentSessionId, transcriptPath),
      // The session's own place and the transcript its agent reported, for the
      // adapter's check that a background session's hook is the conversation
      // moving rather than a copy starting beside it.
      confirmsBackgroundMove: async (sessionId, fromAgentSessionId, toAgentSessionId) => {
        const session = this.registry.get(sessionId);
        const confirm = session?.agentParser?.runtime?.statusFile?.confirmsBackgroundMove;
        if (!session || !confirm) return false;
        return confirm({
          cwd: session.cwd,
          fromAgentSessionId,
          toAgentSessionId,
          cliTarget: session.cliTarget,
          transcriptPath: this.telemetry.getReportedTranscriptPath(sessionId),
        });
      },
      // A Command Terminal is never paused: it has no task record to resume
      // in place, so a suspend ends the terminal the user was looking at (its
      // conversation only survives as an Earlier row). The sweep
      // skips it before it times anything out. A workflow's own agent and a
      // Design agent are transient too but stay in the sweep: each resumes.
      // An agent that cannot resume is skipped for the same reason: a pause
      // would end its conversation.
      isIdleTimeoutExempt: (sessionId) => {
        // A session launched hidden sits idle at its input box until its
        // task's setup script ends, and has no task record to pause.
        if (this.hiddenUntilAdopted.has(sessionId)) return true;
        const session = this.registry.get(sessionId);
        // A session on a host whose link is down (#913): its silence is the link's, not a stuck agent's.
        if (session !== undefined && this.isOnHostWithLinkDown(session)) return true;
        return session !== undefined
          && (isCommandTerminalSession(session) || session.idlePauseLosesConversation === true);
      },
      isTaskOpen: (sessionId) => this.isTaskOpen(sessionId),
      // Silence from a session on a host whose link is down is not a stuck agent (#913): no hook and no
      // output can arrive, and its agent goes on running there. Nor is silence from a shell that has
      // not run the typed line: no agent is there yet, and its wait (4 minutes) outlasts the
      // watchdog's (3), so the task would read idle, and notify, before its agent started.
      isActivityHeld: (sessionId) => {
        const session = this.registry.get(sessionId);
        return session !== undefined && (this.isOnHostWithLinkDown(session) || this.isLaunchLinePending(sessionId));
      },
      // The idle sweep's suspend. A task's agent is NOT suspended here: the
      // 'idle-timeout' listener (ipc/handlers/sessions.ts) pauses it through
      // `pauseTaskSession`, which records the pause before the PTY goes down.
      // Suspending here first left the record `running` for a quit in the
      // gap to resume on the next launch. A workflow's own agent has no task
      // record to write, so it is suspended here.
      requestSuspend: (sessionId) => {
        const session = this.registry.get(sessionId);
        if (session && isWorkflowAgentSession(session)) void this.suspend(sessionId);
      },
      isSessionRunning: (sessionId) => this.registry.get(sessionId)?.status === 'running',
      getSessionRootPid: (sessionId) => {
        // Null for a PTY on a remote host: it has no pid here (#913), so the watcher lists no tree for
        // it and still reads its transcript (#1387). Undefined only for a session with no PTY.
        const session = this.registry.get(sessionId);
        return session?.pty ? session.pty.pid : undefined;
      },
      resolveBackgroundShellOutputFile: (sessionId, shellId) => this.backgroundShellOutputFile(sessionId, shellId),
      reportTerminatedBackgroundShells: (sessionId, shellIds) => {
        const session = this.registry.get(sessionId);
        if (!session?.agentSessionId) return [];
        return session.agentParser?.runtime?.backgroundShells
          ?.reportTerminatedShells?.({
            cwd: session.cwd,
            agentSessionId: session.agentSessionId,
            shellIds,
            cliTarget: session.cliTarget,
            transcriptPath: this.telemetry.getReportedTranscriptPath(sessionId),
          }) ?? [];
      },
      reportsBackgroundShellEnds: (sessionId) => {
        const session = this.registry.get(sessionId);
        return Boolean(session?.agentSessionId && session.agentParser?.runtime?.backgroundShells?.reportTerminatedShells);
      },
      reportRejectedPermissionTools: (sessionId, toolIds, sinceMs) => {
        const session = this.registry.get(sessionId);
        if (!session?.agentSessionId) return [];
        return session.agentParser?.runtime?.permissionPrompts
          ?.reportRejectedPromptTools?.({
            cwd: session.cwd,
            agentSessionId: session.agentSessionId,
            toolIds,
            sinceMs,
            cliTarget: session.cliTarget,
            transcriptPath: this.telemetry.getReportedTranscriptPath(sessionId),
          }) ?? [];
      },
      isAgentAbsenceCandidate: (sessionId) => this.isAgentAbsenceCandidate(sessionId),
      retireAgentlessSession: (sessionId) => this.retireAgentlessSession(sessionId),
      approvesPlanAutomatically: (sessionId) => this.planApprovalLookup?.(sessionId) ?? false,
      mayApprovePlanTool: (sessionId, toolName) =>
        this.registry.get(sessionId)?.agentParser?.mayApprovePlanTool?.(toolName) === true,
    }, {
      activityEngineOptions: this.activityEngineOptions,
      // The background-shell watcher's process table comes from the pty host
      // (Toolhelp on Windows, `ps` on POSIX; `host-process-table.ts`).
      processTreeProbe: new HostProcessTreeProbe(() => this.host.listProcesses()),
      // Activity-engine debug snapshots land at `<projectRoot>/.kangentic/debug/<sessionId>.json`
      // when `developer.activityDebugOverlay` is on (toggled in Settings →
      // Developer). When that toggle is off, falls back to the existing
      // env-based path used by production installs. Returns `undefined` when
      // neither applies, disabling the dump entirely. The resolver is
      // configured by `installDiagnostics()` at process startup.
      //
      // Pass the function (not its current return value) so SessionTelemetry
      // re-resolves on every snapshot write - this lets toggle changes flip
      // the dump on/off live without restarting the session.
      debugDumpDir: resolveDebugDumpDir,
    });

    this.sessionHistoryReader = new SessionHistoryReader({
      // Stamped like a status line's usage: a history file can carry rate limits too (Codex).
      onUsageUpdate: (sessionId, usage) => {
        const session = this.registry.get(sessionId);
        this.telemetry.setSessionUsage(sessionId, withRateLimitAgent(usage, session?.agentName, session?.accountId));
      },
      onEvents: (sessionId, events) => this.telemetry.ingestEvents(sessionId, events, {
        suppressesPtyTracker: this.historySuppressesPtyFallback(sessionId),
      }),
      onActivity: (sessionId, activity) => this.telemetry.forceActivity(sessionId, activity),
      onFirstTelemetry: (sessionId) => {
        // Only suppress PTY detection when the adapter uses hooks_and_pty
        // (meaning hook or history events drive activity transitions; Kimi's
        // wire.jsonl is one). For pure PTY adapters (Aider), session history
        // provides usage data (model, tokens) but NOT real-time activity
        // signals, so the silence timer must remain active. A history file
        // that carries only part of the picture beside hooks (Codex's rollout)
        // opts out with `suppressesPtyFallback: false`, so a session whose
        // hooks never flow keeps the tracker.
        const session = this.registry.get(sessionId);
        const activityKind = session?.agentParser?.runtime?.activity?.kind;
        if (activityKind === 'hooks_and_pty' && this.historySuppressesPtyFallback(sessionId)) {
          this.telemetry.suppressPty(sessionId);
        }
      },
    });

    this.statusFileReader = new StatusFileReader({
      onUsageParsed: (sessionId, usage) => {
        const session = this.registry.get(sessionId);
        this.telemetry.processStatusUpdate(
          sessionId,
          withRateLimitAgent(this.usageOnHost(sessionId, usage), session?.agentName, session?.accountId),
        );
      },
      onEventsParsed: (sessionId, rawLines, events) => {
        // Every line here is one the agent's hook wrote through the event bridge
        // (or a WSL or host relay of it), never a stand-in the engine or the PTY
        // tracker pushes, so this is the session-id report's `hook_seen`. A status
        // line's events come with no lines, and do not count.
        const hookSession = rawLines.length > 0 ? this.registry.get(sessionId) : undefined;
        if (hookSession) {
          hookSession.agentHookLineAt ??= Date.now();
          for (const event of events) {
            if (event.type === EventType.SessionEnd) hookSession.agentAnnouncedEndAt = Date.now();
            if (event.type === EventType.SessionStart) hookSession.agentAnnouncedEndAt = null;
          }
          this.telemetry.notifyHookLines(sessionId);
        }
        this.telemetry.captureHookSessionIds(sessionId, rawLines);
        // Before the events, and on every batch: a SessionStart that moves the
        // conversation is what lets the status channel follow a new id. After
        // captureHookSessionIds, which seeds the id a move is measured against.
        this.telemetry.noteSessionStartHooks(sessionId, rawLines);
        this.telemetry.ingestEvents(sessionId, events);
      },
      onFirstStatus: (sessionId) => {
        // status.json just started flowing - it is authoritative (full usage
        // replace incl. Claude's own used_percentage, cost, rate limits). Stop
        // the transcript-based fallback reader (Claude's runtime.sessionHistory)
        // so its partial-merge can never overwrite fresher status data; detach
        // also cancels any in-flight re-attach. No-op for adapters (Codex,
        // Gemini) that never emit a parseable status, so onFirstStatus never
        // fires for them.
        this.sessionHistoryReader.detach(sessionId);
      },
    });

    this.sessionFiles = new SessionFileManager(
      this.sessionHistoryReader,
      this.statusFileReader,
    );

    // The host dropped the PTY's write queue, its draft and its backpressure
    // accounting when the PTY exited.
    this.on('exit', (sessionId: string) => {
      // The prompt died with the PTY; a remembered draft would otherwise be
      // reported as discarded by the next session to reuse this id. The host
      // sends a null `promptDraft` on its own exit; this covers a lost host,
      // whose PTYs exit here with nothing to send it.
      this.promptDraftMirror.delete(sessionId);
      this.lastUserInputAt.delete(sessionId);
      forgetAutomatedKeysSession(sessionId);
      // Nothing left to reshape either: a respawn spawns at the desktop grid.
      this.cancelRestingGridRestore(sessionId);
      // A deferred force-kill whose PTY exited on its own inside the grace has
      // nothing left to kill. The spawn flow's onExit stays attached through a
      // kill() (only the quit path detaches it), so this event is the cancel
      // signal - the registry deliberately attaches no PTY listener of its own.
      this.deferredKills.cancel(sessionId);
    });
  }

  /** The host core in this process: the unit tests' host, and the fallback. */
  private createInProcessHost(): InProcessPtyHostTransport {
    return new InProcessPtyHostTransport({
      // In-process the detectors are the row's own adapter instance.
      resolveAgent: (sessionId) => this.registry.get(sessionId)?.agentParser,
      transcriptSinkFor: (projectId) => this.transcriptSinkFor?.(projectId) ?? null,
    });
  }

  /** The session runs on an SSH host whose link is down. */
  private isOnHostWithLinkDown(session: ManagedSession): boolean {
    return typeof session.hostId === 'string' && this.hostsWithLinkDown.has(session.hostId);
  }

  /** A host's link came back: what it was down for is neither idle time nor silence. */
  private noteLinkRestored(hostId: string): void {
    const sessionIds: string[] = [];
    for (const session of this.registry.values()) {
      // A shell pane runs no agent, so the activity engine holds no state for it (`tracksActivity`).
      if (session.hostId === hostId && session.status === 'running' && !isShellPaneSession(session)) sessionIds.push(session.id);
    }
    this.telemetry.noteLinkRestored(sessionIds);
    // A host launch whose output named a cause while its link went down was
    // stamped and not retired (`isHostLaunchFailureIdentified` refuses a down
    // link), and the stamp stops any further read, so nothing else would ever
    // retire it. The retirement re-checks the candidate guard itself. A stamped
    // launch already reported (`launchFailureNoted`) was retired before the drop,
    // and the `agent-never-started` listener owns its pause: a second retirement
    // here would kill the agent under that pause.
    for (const sessionId of sessionIds) {
      const session = this.registry.get(sessionId);
      if (typeof session?.launchFailureIdentifiedAt === 'number' && session.launchFailureNoted !== true) this.retireAgentlessSession(sessionId);
    }
  }

  /**
   * Apply one event from the pty host. The host runs the per-chunk work; what
   * main needs of it arrives here, in the order the host produced it.
   */
  private handleHostEvent(event: PtyHostEvent): void {
    switch (event.type) {
      case 'promptDraft':
        if (event.draft === null) this.promptDraftMirror.delete(event.sessionId);
        else this.promptDraftMirror.set(event.sessionId, event.draft);
        // An SSH host's older program does not say. Typed text most often leaves the prompt by Enter.
        if (event.draft === null && event.sent !== false) this.noteDesignAgentMessage(event.sessionId);
        return;
      case 'userInput':
        // A renderer types on its own port to the host, so main hears of a
        // human's first key or text here, not through write().
        this.markUserInput(event.sessionId);
        // Only here, never in `markUserInput`: a paste Kangentic sends marks
        // the session used too, and must not read as a person at the keys.
        this.lastUserInputAt.set(event.sessionId, event.at ?? Date.now());
        return;
      case 'tap':
        // Raw output for a session someone subscribed to (subscribeDataTap):
        // every flushed slice, plus bytes a replay drained before they could
        // flush. Never the renderer's channel and never in backpressure. The
        // end offset lets the phone's seed drop bytes it already holds.
        this.emit('data-tap', event.sessionId, event.data, event.endOffset);
        return;
      case 'outputSeen': {
        const outputSession = this.registry.get(event.sessionId);
        if (outputSession && outputSession.firstOutputAt == null) {
          outputSession.firstOutputAt = Date.now();
          logLaunchStep(outputSession, 'first_output');
        }
        if (outputSession) outputSession.lastOutputAt = Date.now();
        this.telemetry.activityEngine.markPtyChunk(event.sessionId);
        // Production stuck-pending-tools signal: a single timestamp write so a
        // long quiet foreground tool (a test run streaming output with no hook
        // event or status heartbeat for >5 min) is not force-idled. A no-op
        // for an unknown id, so it needs no registry guard.
        this.telemetry.activityEngine.markPtyOutput(event.sessionId);
        this.emit('output-seen', event.sessionId);
        // A launch the start bound still waits on: does what the shell just
        // printed name why its agent never ran? A cheap test first, so a
        // running agent's output costs nothing here.
        if (outputSession && this.awaitsLaunchStart(outputSession)) this.checkPendingLaunchOutput(event.sessionId);
        return;
      }
      // These re-create per-session state too (the first-output latch and
      // the alt-screen mirror), so a session removed while its parked PTY
      // still writes its exit screen is dropped here like the cases below.
      case 'firstOutput': {
        const session = this.registry.get(event.sessionId);
        if (!session || session.firstOutputDetected) return;
        session.firstOutputDetected = true;
        // The adapter's detector lifts the launch overlay only for a session
        // with no agent, whose shell IS the output. An agent session waits for
        // markAgentReady's evidence: this match can be the shell's own
        // startup frame (pwsh emits the cursor-hide escape Claude's detector
        // matches), seconds before the agent runs.
        if (!session.agentParser) this.markAgentReady(event.sessionId);
        // For the same reason this trigger DISARMS only when the stream was
        // already in the alt buffer - the output provably came from the TUI.
        // Otherwise the jiggle still fires (for an inline-mode agent this is
        // the only trigger, and one extra repaint is harmless) but the flag
        // stays armed for the alt-screen-entry trigger, which is what actually
        // reaches a fullscreen agent that boots after the shell. `resuming`
        // is NOT cleared here: the card and the context bar read it for their
        // "Resuming agent..." label until the model name lands.
        this.reassertGeometryForBootingChild(event.sessionId, {
          trigger: 'first-output',
          disarm: event.inAltScreen,
        });
        return;
      }
      case 'agentOutput': {
        const launchedSession = this.registry.get(event.sessionId);
        if (launchedSession && launchedSession.agentOutputAt == null) {
          launchedSession.agentOutputAt = Date.now();
          logLaunchStep(launchedSession, 'typed_line_ran');
          noteTypedLineRan(launchedSession);
          this.setStartSlow(launchedSession, false);
          // The stand-in kept back above counts from here, so whoever waits on it is told.
          if (launchedSession.reportsAgentStart === true && typeof launchedSession.agentHookObservedAt === 'number') {
            this.noteAgentRan(launchedSession, 'synthetic_event');
          }
        }
        this.markAgentReady(event.sessionId);
        return;
      }
      case 'altScreen': {
        if (!this.registry.has(event.sessionId)) return;
        this.inAltScreen.set(event.sessionId, event.inAltScreen);
        if (!event.inAltScreen) return;
        // The TUI's first composed frame: the one boot signal a shell
        // preamble cannot fake (see the arming comment in resize()). This
        // trigger always disarms - a child that just switched buffers is
        // demonstrably parsing output, so the re-delivered geometry lands.
        //
        // Stamp the FIRST entry only: it is the upper bound on when Claude
        // armed its fullscreen boot canary, which is what kill() reads to
        // decide whether the force-kill must wait for the exit sequence. A
        // later re-entry is not a boot and must not re-open the window.
        const session = this.registry.get(event.sessionId);
        if (session) {
          session.altScreenEnteredAt ??= Date.now();
          this.noteAgentRan(session, 'alt_screen');
        }
        // No shell enters the alt buffer, so this is the agent's first frame.
        this.markAgentReady(event.sessionId);
        this.reassertGeometryForBootingChild(event.sessionId, {
          trigger: 'alt-screen-enter',
          disarm: true,
        });
        return;
      }
      case 'pasteMode':
        if (this.registry.has(event.sessionId)) this.bracketedPasteModes.set(event.sessionId, event.bracketed);
        return;
      // The rest re-create per-session state, so each is dropped for a
      // session no longer in the registry (removed while its PTY exits).
      case 'ptyIdle':
        if (this.tracksActivity(event.sessionId)) this.telemetry.notifyPtyIdle(event.sessionId);
        return;
      case 'ptyData':
        if (this.tracksActivity(event.sessionId)) this.telemetry.notifyPtyData(event.sessionId);
        return;
      case 'agentSessionId':
        if (!this.registry.has(event.sessionId)) return;
        if (this.telemetry.hasAgentSessionId(event.sessionId)) return;
        // A host program from before `quotedSessionIds` still reads one of these back. It stops
        // scanning after one capture, so the hook or the suspend scan gives the real id.
        if (isQuotedSessionId(event.capturedId, this.registry.get(event.sessionId)?.quotedSessionIds ?? [])) return;
        this.telemetry.notifyAgentSessionId(event.sessionId, event.capturedId, 'output');
        return;
      case 'streamTelemetry':
        if (!this.registry.has(event.sessionId)) return;
        if (event.usage) {
          const session = this.registry.get(event.sessionId);
          this.telemetry.setSessionUsage(event.sessionId, withRateLimitAgent(event.usage, session?.agentName, session?.accountId));
        }
        if (event.events && event.events.length > 0) {
          this.telemetry.ingestEvents(event.sessionId, event.events, {
            suppressesPtyTracker: this.streamSuppressesPtyFallback(event.sessionId),
          });
        }
        return;
      case 'programStatus': {
        // Kept for the launch and session-id reports only. It is no sign of work and moves nothing else.
        const session = this.registry.get(event.sessionId);
        if (session) session.programStatus = event.facts;
        return;
      }
      case 'trace':
        recordTerminalTrace(event.sessionId, event.event, event.detail, event.ts, 'pty-host');
        return;
      case 'remoteLink':
        // An SSH host's connection changed (#913). Its own event: a drop never ends a session, and the
        // sessions on the host are neither marked exited nor respawned because of it. It does change what
        // silence means: while the link is down the activity watchdog and the idle timeout wait.
        if (event.state === 'connected') {
          if (this.hostsWithLinkDown.delete(event.hostId)) this.noteLinkRestored(event.hostId);
        } else {
          this.hostsWithLinkDown.add(event.hostId);
        }
        this.emit('remote-link', { hostId: event.hostId, state: event.state, detail: event.detail });
        return;
      case 'hookFile':
        // A remote agent's hook file, sent across the link (#913). The relay that registered the
        // session writes it into the hook folder the inbox reads (`remote-session-relay.ts`).
        this.emit('remote-hook-file', event);
        return;
      case 'fileChunk':
        // A piece of a remote agent's transcript (#913), written at its offset into the copy the
        // viewer, the search index and the token ledger read.
        this.emit('remote-file-chunk', event);
        return;
      case 'remoteSessions':
        // The lost ones already ended through their exit listeners (PtyHostClient). The adoptable ones
        // are live agents on a host that this app holds no session for yet: ones a quit left running,
        // which startup recovery takes back (`rejoin-sessions.ts`) once the link is up, and any another
        // computer or an earlier run started. Only logged here; recovery adopts by the session records.
        if (event.adoptable.length > 0) {
          console.log(`[remote] host ${event.hostId.slice(0, 8)} runs ${event.adoptable.length} session(s) this app has not taken back`);
        }
        return;
      case 'handledError':
        // A failure the host handled, relayed by a fixed code for main to report.
        reportPtyHostHandledError(event);
        return;
      case 'appNapState':
        // Kept by the utility transport for a stall's report, which never forwards it.
        return;
      case 'exit':
      case 'rawData':
      case 'rawExit':
      case 'cliSpawned':
      case 'cliData':
      case 'cliError':
      case 'cliExit':
      case 'cliClose':
        // Routed per PTY or per CLI run by the host client, never here.
        return;
      default: {
        const unknownEvent: never = event;
        console.warn('[SessionManager] unknown pty host event', unknownEvent);
      }
    }
  }

  /**
   * Receive a session's raw output as 'data-tap' events until the returned
   * function is called. Reference-counted per session: the host sends a
   * session's bytes to main only while someone holds a subscription, so a
   * flood in an unwatched session costs main nothing.
   */
  subscribeDataTap(sessionId: string): () => void {
    this.dataTapRefs.set(sessionId, (this.dataTapRefs.get(sessionId) ?? 0) + 1);
    this.publishTapped();
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const remaining = (this.dataTapRefs.get(sessionId) ?? 1) - 1;
      if (remaining > 0) this.dataTapRefs.set(sessionId, remaining);
      else this.dataTapRefs.delete(sessionId);
      this.publishTapped();
    };
  }

  private publishTapped(): void {
    this.host.post({ type: 'setTapped', sessionIds: [...this.dataTapRefs.keys()] });
  }

  /** The pty host process's pid while it runs (null in-process), for the quit
   *  drain: the host flushes and exits after the PTYs die. */
  getPtyHostPid(): number | null {
    return this.host.hostPid;
  }

  /**
   * Give the manager the relay that keeps a remote session's folder in step with its host's (#913). The
   * host's hook files arrive as `remote-hook-file` events, which it writes into the hook folder the
   * inbox reads. Set once at startup; without it a spawn onto a host fails with a sentence.
   */
  setRemoteSessionRelay(relay: RemoteSessionRelay): void {
    this.remoteSessionRelay = relay;
    this.on('remote-hook-file', (event: Extract<PtyHostEvent, { type: 'hookFile' }>) => relay.deliver(event));
    this.on('remote-file-chunk', (event: Extract<PtyHostEvent, { type: 'fileChunk' }>) => relay.deliverChunk(event));
    // An id a CLI's index names comes back as `onAgentSessionId`, like any other, and stays open to the agent's own report.
    relay.onSessionIdFound((sessionId, agentSessionId) => this.telemetry.notifyInferredAgentSessionId(sessionId, agentSessionId));
  }

  /**
   * Give the manager what settles a start a host refused because the task's earlier PTY is still alive there
   * (`live-spawn-refusal.ts`, Sentry DESKTOP-6M). Set once at startup beside the relay; without it the refusal
   * stands and the start fails with the host's words.
   */
  setLiveSpawnRefusalSettler(settler: LiveSpawnRefusalSettler): void {
    this.liveSpawnRefusalSettler = settler;
  }

  /**
   * For a reader of an ending session's transcript: resolves once a session on a host has its last export
   * here, bounded. Null when there is nothing to wait for, which is every session that is not exported.
   */
  remoteTranscriptSettled(sessionId: string): Promise<void> | null {
    return this.remoteSessionRelay?.transcriptSettled(sessionId) ?? null;
  }

  /** Add or remove an SSH host's link, or ask its helper, through the pty host that holds the links (#913). */
  async remoteHostRequest(request: RemoteHostRequest): Promise<unknown> {
    const answer = await this.host.remote(request);
    // A pty host that restarted routes these sessions again, and has not heard that their agents work.
    // Without this it holds no App Nap activity for them until the next change.
    if (request.op === 'addHost' && request.sessions) {
      const activityCache = this.getActivityCache();
      for (const { sessionId } of request.sessions) {
        const activity = activityCache[sessionId];
        if (isActive(activity)) this.host.post({ type: 'setActivity', sessionId, activity });
      }
    }
    return answer;
  }

  /** The live PTYs held on one SSH host, which its `addHost` carries after the pty host restarted. */
  liveRemotePtys(hostId: string): RemoteSessionRoute[] {
    return this.host.liveRemotePtys(hostId);
  }

  /**
   * The terminals on one SSH host this app has let go of and has not heard the exit of (Sentry DESKTOP-6S), with
   * what is known of their kill. Told by the PTY handle: no registry row has it as its `pty`, and no spawn or
   * take-back is under way for its session, whose handle exists before its row does.
   */
  letGoRemoteTerminals(hostId: string): Map<string, LetGoTerminal> {
    const letGo = new Map<string, LetGoTerminal>();
    for (const handle of this.letGoRemoteHandles(hostId)) {
      letGo.set(handle.sessionId, { killSentAtMs: handle.killSentAtMs, parked: this.deferredKills.isParked(handle) });
    }
    return letGo;
  }

  private letGoRemoteHandles(hostId: string): RemotePty[] {
    const inUse = new Set<PtyHandle>();
    for (const session of this.registry.values()) {
      if (session.pty) inUse.add(session.pty);
    }
    // A cancelled spawn stays in flight until its terminal exits. That terminal has been killed, so it is let go of too.
    const isStarting = (sessionId: string): boolean => {
      const inFlight = this.spawnsInFlight.get(sessionId);
      return inFlight !== undefined && !(inFlight.cancelled && inFlight.abandonedPtyExit !== null);
    };
    // Its session holding a newer PTY counts as in use too: a hangup names the session, and would reach that one.
    return this.host.liveRemoteHandles(hostId).filter((handle) => !inUse.has(handle) && !this.registry.get(handle.sessionId)?.pty
      && !isStarting(handle.sessionId) && !this.adoptionsInFlight.has(handle.sessionId));
  }

  /** Send the ordinary kill to a terminal this app let go of without one. */
  killLetGoRemoteTerminal(hostId: string, sessionId: string): void {
    for (const handle of this.letGoRemoteHandles(hostId)) {
      if (handle.sessionId === sessionId && !this.deferredKills.isParked(handle)) safeKillPty(handle);
    }
  }

  /**
   * The host says a terminal this app let go of is gone. Its exit is settled here when none is delivered within
   * `GONE_TERMINAL_EXIT_WAIT_MS`: the host counts a terminal gone before it sends the exit, and an exit settled
   * ahead of the session's last hook records would lose them.
   */
  settleGoneRemoteTerminal(hostId: string, sessionId: string, exitCode: number | null): void {
    for (const handle of this.letGoRemoteHandles(hostId)) {
      if (handle.sessionId !== sessionId || this.goneTerminalTimers.has(handle)) continue;
      const timer = setTimeout(() => {
        this.goneTerminalTimers.delete(handle);
        // Not one that exited meanwhile, or that a session took back into use.
        if (this.letGoRemoteHandles(hostId).includes(handle)) this.host.settleGoneRemoteHandle(handle, exitCode);
      }, GONE_TERMINAL_EXIT_WAIT_MS);
      timer.unref();
      this.goneTerminalTimers.set(handle, timer);
    }
  }

  private readonly goneTerminalTimers = new Map<RemotePty, NodeJS.Timeout>();

  /** Run a one-shot child process in the pty host (`off-main-exec.ts`). */
  execInPtyHost(request: HostExecRequest, timeoutMs: number): Promise<HostExecResult> {
    return this.host.exec(request, timeoutMs);
  }

  /** Spawn a probe's raw PTY in the pty host (`off-main-pty.ts`). */
  spawnRawInPtyHost(file: string, args: string[] | string, options: OffMainPtyOptions): Promise<OffMainPty> {
    return this.host.spawnRaw(file, args, options);
  }

  /** Start an agent CLI run in the pty host (`off-main-cli.ts`). */
  spawnCliInPtyHost(command: string, args: string[], options: OffMainCliOptions): CliChildProcess {
    return this.host.spawnCli(command, args, options);
  }

  /**
   * Close the pty host's handle on a project's database before it is deleted.
   * Never rejects: a host that is down holds no handle.
   */
  async closeProjectInPtyHost(projectId: string): Promise<void> {
    try {
      await this.host.transport.request('closeProject', { projectId });
    } catch (error) {
      // A host that is down holds no handle, and the reporter skips that by name.
      // A host that is up and failed the close still holds the file: on Windows
      // the delete that follows leaves the project's database in app data.
      sessionManagerReporter.report(error, { tags: { stage: 'project_close' } });
      console.warn('[pty-host] closing a project database failed:', error);
    }
  }

  /**
   * Every session event goes through here. A session hidden until adopted
   * emits only the raw output signals, which no surface subscribes to for a
   * session it cannot see. Its 'exit' goes to `awaitExit` alone
   * (`HIDDEN_SESSION_EXIT`), so a discard can wait on it while no listener
   * reports an exit for a session nobody was told about. Everything else waits
   * for `adoptSession`, which announces the session as it stands then.
   */
  override emit(eventName: string | symbol, ...args: unknown[]): boolean {
    const sessionId = args[0];
    if (this.hiddenUntilAdopted.size > 0 && typeof sessionId === 'string' && this.hiddenUntilAdopted.has(sessionId)
      && !EVENTS_A_HIDDEN_SESSION_EMITS.has(eventName)) {
      if (eventName === 'exit') {
        const delivered = super.emit(HIDDEN_SESSION_EXIT, ...args);
        // The exit a removal left pending (`remove`): with the row gone, so
        // is the reason to hide it.
        if (!this.registry.get(sessionId)) this.hiddenUntilAdopted.delete(sessionId);
        return delivered;
      }
      return false;
    }
    return super.emit(eventName, ...args);
  }

  /** True while `sessionId` was launched hidden and no spawn has adopted it. */
  isHiddenUntilAdopted(sessionId: string): boolean {
    return this.hiddenUntilAdopted.has(sessionId);
  }

  /**
   * Hand a session launched hidden to its task: it becomes an ordinary session
   * from here on. Announces it as it stands now (its status, its activity with
   * the idle clock started over, its usage, and its agent being on screen), the
   * pushes a spawn makes along the way, which the hidden launch kept back.
   * Returns false when the session is not hidden or no longer running, in
   * which case nothing changes and the caller discards it.
   */
  adoptSession(sessionId: string): boolean {
    const session = this.registry.get(sessionId);
    if (!this.hiddenUntilAdopted.has(sessionId) || !session?.pty || session.status !== 'running') return false;
    this.hiddenUntilAdopted.delete(sessionId);
    this.emit('session-changed', sessionId, toSession(session));
    if (!this.telemetry.restartIdleClock(sessionId)) {
      const activity = this.telemetry.getActivityCache()[sessionId];
      if (activity) this.emit('activity', sessionId, activity, this.getActivityReason(sessionId));
    }
    const usage = this.telemetry.getUsageCache()[sessionId];
    if (usage) this.emit('usage', sessionId, usage);
    if (this.firstOutputTracker.hasEmitted(sessionId)) this.emit('first-output', sessionId);
    return true;
  }

  /**
   * Whether the agent of `sessionId` is on screen (`markAgentReady`): its first
   * output, its alt-screen entry, its SessionStart hook, or the ceiling.
   * Resolves at once when it already is, false when the session exits or
   * `timeoutMs` passes first. For a caller about to type into an agent it
   * launched earlier, which must not type before the CLI reads its input.
   */
  awaitAgentReady(sessionId: string, timeoutMs: number): Promise<boolean> {
    if (this.firstOutputTracker.hasEmitted(sessionId)) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      const finish = (ready: boolean): void => {
        clearTimeout(timer);
        this.removeListener('first-output', onReady);
        this.removeListener('exit', onExit);
        this.removeListener(HIDDEN_SESSION_EXIT, onExit);
        resolve(ready);
      };
      const onReady = (readySessionId: string): void => {
        if (readySessionId === sessionId) finish(true);
      };
      const onExit = (exitedSessionId: string): void => {
        if (exitedSessionId === sessionId) finish(false);
      };
      const timer = setTimeout(() => finish(this.firstOutputTracker.hasEmitted(sessionId)), timeoutMs);
      this.on('first-output', onReady);
      this.on('exit', onExit);
      this.on(HIDDEN_SESSION_EXIT, onExit);
      if (this.firstOutputTracker.hasEmitted(sessionId)) finish(true);
    });
  }

  /**
   * Whether the session's TUI has entered the alternate screen, waiting at
   * most `timeoutMs` for it. Resolves false once the session is gone or the
   * time runs out. An agent that may take its first prompt typed draws its
   * input box there, and any screen it shows first (Claude's approval of a
   * new project MCP server) outside it, so this tells the two apart: typing
   * into the earlier screen would answer it. An abort of `signal` ends the
   * wait with false at once: the caller holds the task lock while it waits.
   */
  awaitAltScreen(sessionId: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    if (this.inAltScreen.get(sessionId) === true) return Promise.resolve(true);
    if (timeoutMs <= 0 || signal?.aborted || !this.registry.get(sessionId)?.pty) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      const deadline = Date.now() + timeoutMs;
      const finish = (atInput: boolean): void => {
        clearInterval(poll);
        signal?.removeEventListener('abort', onAbort);
        resolve(atInput);
      };
      const onAbort = (): void => finish(false);
      const poll = setInterval(() => {
        if (this.inAltScreen.get(sessionId) === true) {
          finish(true);
          return;
        }
        if (Date.now() >= deadline || !this.registry.get(sessionId)?.pty) finish(false);
      }, ALT_SCREEN_POLL_MS);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  /**
   * Whether the session's agent is at its input box, waiting at most
   * `timeoutMs`. True at once for an agent not known to draw its input box in
   * the alternate screen (`SpawnSessionInput.inputInAlternateScreen`), since
   * nothing can tell its input box apart. For one that does, true once its TUI
   * is in the alternate screen, so a paste never lands in a screen the agent
   * shows first (Claude's approval of a new project MCP server), or once it
   * has taken a prompt, which puts it past every such screen.
   *
   * A launch judged fullscreen can still draw classic, and that agent never
   * enters the alternate screen. A renderer variable set only in the user's
   * shell profile does that, since it reaches the agent but not Kangentic. Its SessionStart tells it
   * apart. Measured on Claude 2.1.358 with
   * `scripts/probe-claude-startup-screens.js`, on both renderers: the hook did
   * not run while the trust prompt, the bypass warning, a new MCP server's
   * approval, an external import, a settings error or an unapproved API key was
   * on screen. The hook alone does not mean classic, since a fullscreen start
   * twice entered the alternate screen after it. So the wait also gives it
   * `LATE_ALT_SCREEN_MS`, and reads the screen for a prompt that opens after the
   * hook (Claude's account prompt). An agent that has exited and left its shell
   * open looks the same, so the wait also turns down one that entered the
   * alternate screen before, announced its end, or is gone from the process
   * tree. The session then leaves
   * `inputInAlternateScreen`, so `awaitStartupDrawn` waits for its drawing. This
   * wait does not ask for quiet output itself: Claude's idle screen can animate,
   * and that wait has a cap.
   *
   * A queued session has no PTY yet and is about to start, so the wait holds
   * through its promotion rather than reading it as gone.
   */
  async awaitInputReady(sessionId: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    if (!this.inputInAlternateScreen.has(sessionId)) return true;
    const deadline = Date.now() + timeoutMs;
    let nextScreenReadAt = 0;
    for (;;) {
      if (this.inAltScreen.get(sessionId) === true || this.tookPrompt.has(sessionId)) return true;
      const session = this.registry.get(sessionId);
      if (!session || (session.status !== 'queued' && !session.pty)) return false;
      if (Date.now() >= nextScreenReadAt && this.startedOutsideAltScreen(session)) {
        nextScreenReadAt = Date.now() + CLASSIC_SCREEN_READ_MS;
        const isAtClassicInputBox = await this.automatedKeysScreenBlocker(sessionId) === null && !await this.hasAgentLeft(sessionId);
        // Read again: the agent can have ended, or entered the alternate screen, during those reads.
        const current = this.registry.get(sessionId);
        if (isAtClassicInputBox && current?.pty && this.startedOutsideAltScreen(current)) {
          this.inputInAlternateScreen.delete(sessionId);
          return true;
        }
      }
      if (signal?.aborted || Date.now() >= deadline) return false;
      await new Promise<void>((resolve) => setTimeout(resolve, ALT_SCREEN_POLL_MS));
    }
  }

  /**
   * Whether the agent reported its start long enough ago to have entered the
   * alternate screen by now, never did, and has not said it ended. One that
   * entered it and is out of it again has likely exited, and a paste would run
   * in the shell it left.
   */
  private startedOutsideAltScreen(session: ManagedSession): boolean {
    const startedAt = session.agentStartObservedAt;
    return typeof startedAt === 'number' && Date.now() - startedAt >= LATE_ALT_SCREEN_MS
      && session.altScreenEnteredAt === undefined
      && typeof session.agentAnnouncedEndAt !== 'number';
  }

  /**
   * Wait until an agent just launched has stopped drawing its startup screen.
   * For a caller about to paste the first message into an agent whose input box
   * `awaitInputReady` cannot tell apart: the paste engine reads the first output
   * after its paste as that text showing, and startup frames would pass for it.
   * Resolves at once for an agent that wait does know, and when `signal` fires.
   */
  async awaitStartupDrawn(sessionId: string, signal: AbortSignal): Promise<void> {
    if (this.inputInAlternateScreen.has(sessionId)) return;
    const stopped = new Error('stopped waiting for the startup screen');
    try {
      await waitForOutputSettle(this, sessionId, {
        event: 'data-tap',
        idleMs: STARTUP_DRAWN_IDLE_MS,
        capMs: STARTUP_DRAWN_CAP_MS,
        floorMs: 0,
        signal,
        abortError: () => stopped,
      });
    } catch (error) {
      if (error !== stopped) throw error;
    }
  }

  /**
   * Whether the session's agent is still starting: its shell runs, but the
   * agent is not on screen yet (`markAgentReady`), so keys typed now would
   * reach the shell rather than the agent. The same evidence that lifts the
   * launch overlay ends it: the agent's first visible text after the shell ran
   * the launch line, its alternate-screen entry, or its SessionStart hook.
   *
   * Bounded by `AGENT_READY_CEILING_MS` from the spawn, the backstop the
   * overlay itself uses, so an agent that never shows that evidence holds a
   * message 15 s at most and an old session never reads as starting. A queued
   * session is not starting here: it has no PTY, and the scheduler waits for
   * its promotion itself.
   */
  isAgentLaunching(sessionId: string): boolean {
    const session = this.registry.get(sessionId);
    if (!session || session.status !== 'running' || !session.pty) return false;
    if (Date.now() - Date.parse(session.startedAt) >= AGENT_READY_CEILING_MS) return false;
    return !this.firstOutputTracker.hasEmitted(sessionId);
  }

  /**
   * Wait until `isAgentLaunching` reads false. Resolves true at once for a
   * session already started, false when it ends, `signal` fires, or
   * `timeoutMs` passes first. A queued session is waited through its
   * promotion. For a caller about to type or paste into a session it did not
   * start and cannot vouch for (an exit row's message right after the
   * column's spawn).
   */
  async awaitAgentLaunched(sessionId: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      const session = this.registry.get(sessionId);
      if (!session) return false;
      if (session.status !== 'queued') {
        if (session.status !== 'running' || !session.pty) return false;
        if (!this.isAgentLaunching(sessionId)) return true;
      }
      if (signal?.aborted || Date.now() >= deadline) return false;
      await new Promise<void>((resolve) => setTimeout(resolve, ALT_SCREEN_POLL_MS));
    }
  }

  /** Drop the hidden sessions from a session-keyed map handed to a reader outside. */
  private withoutHidden<Value>(entries: Record<string, Value>): Record<string, Value> {
    if (this.hiddenUntilAdopted.size === 0) return entries;
    const visible: Record<string, Value> = {};
    for (const [sessionId, value] of Object.entries(entries)) {
      if (!this.hiddenUntilAdopted.has(sessionId)) visible[sessionId] = value;
    }
    return visible;
  }

  /**
   * The session's agent is on screen: emit 'first-output', once, which lifts
   * the launch overlay in every renderer (`sessionFirstOutput`) and enters
   * `getFirstOutputCache`. Evidence, whichever lands first: the agent's first
   * visible text after the shell ran the spawn command (the pty host's
   * `agentOutput`), its first alt-screen entry, its SessionStart hook, or
   * the AGENT_READY_CEILING_MS backstop. A session with no agent takes its
   * raw first output instead. Never the adapter's first-output detector for
   * an agent session: the shell's startup frame can match it.
   *
   * A stopped row is skipped. `suspend()` stamps 'suspended' and `kill()`
   * stamps `intentionalExit` (its row still reads 'running') before the PTY
   * exits, and the ceiling, a late host event or a SessionStart can land in
   * that gap. Its exit is what lifts its overlay. A `queued` row is not
   * skipped, since a queue promotion's row reads `queued` through the host
   * round trip and a session with no agent has no other signal to lift on.
   */
  private markAgentReady(sessionId: string): void {
    const session = this.registry.get(sessionId);
    if (!session || session.intentionalExit === true) return;
    if (session.status === 'exited' || session.status === 'suspended') return;
    if (!this.firstOutputTracker.markEmitted(sessionId)) return;
    this.emit('first-output', sessionId);
  }

  /**
   * Arm the backstop for a session whose agent never shows the evidence
   * `markAgentReady` waits for. Armed after the spawn resolves, so a queue
   * promotion, which reuses its placeholder's id, is past the sibling drain
   * that clears the tracker for that id. A no-op once the agent is on screen.
   */
  private armAgentReadyCeiling(sessionId: string): void {
    const session = this.registry.get(sessionId);
    if (!session?.agentParser || session.status !== 'running') return;
    this.firstOutputTracker.armCeiling(sessionId, AGENT_READY_CEILING_MS, () => {
      session.readyCeilingAt ??= Date.now();
      this.markAgentReady(sessionId);
    });
  }

  /**
   * Where the sweep cannot judge a session (`canTreeJudgeAgent`), a launch that
   * never started would otherwise never be noticed. A timer sees it instead, and
   * only reports: it pauses nothing, because nothing here saw the agent gone.
   * It follows the sweep's own bound (`launchStartBoundMs`), which can move, so past
   * `AGENT_START_CEILING_MS` it looks again every few seconds.
   */
  private armUnjudgedLaunchCheck(sessionId: string): void {
    const session = this.registry.get(sessionId);
    if (!session?.agentParser || this.canTreeJudgeAgent(session)) return;
    if (!launchNeverStarted(session)) return;
    const arm = (delayMs: number): void => {
      const timer = setTimeout(() => {
        if (this.registry.get(sessionId) !== session) return;
        if (session.status !== 'running' || session.pty === null) return;
        if (this.isHiddenUntilAdopted(sessionId) || !launchNeverStarted(session)) return;
        const remainingMs = launchStartBoundMs(session) - (launchElapsedMs(session) ?? Infinity);
        if (remainingMs > 0) {
          arm(Math.min(remainingMs, UNRUN_LINE_LOOK_INTERVAL_MS));
          return;
        }
        // A host's hooks wait on the host while its link is down, so a healthy
        // agent there shows no evidence it ran. Its silence is the link's.
        if (this.isOnHostWithLinkDown(session)) return;
        this.reportLaunchOf(session, 'never_started', { extraTags: { judge: 'timer' } });
      }, delayMs);
      if (typeof timer.unref === 'function') timer.unref();
    };
    arm(AGENT_START_CEILING_MS);
  }

  /**
   * May this failed launch get its one retry? Only with no sign the agent ran,
   * so no prompt runs twice and no second paid turn starts, and no cause the
   * adapter identified as the user's, and no line the shell refused as too long,
   * neither of which a second launch can fix, and no wait to the end for a line that
   * never ran: the same shell would take the same four minutes again. A cause nobody
   * identified retries, since it may be ours. Asked after the pause, since a late hook can land while
   * the session goes down, and it waits for the output read the report posted. A
   * retry is never retried. A shell that died before its typed line ran proves
   * the agent never started whatever its adapter reports. A stand-in the shell's
   * output made is a sign only once the shell is seen to run the typed line, since
   * before that no agent had the prompt (`launchOwesAgentSign`, Sentry DESKTOP-4Z).
   * A shell whose clear is not recognized never shows the line. So the adapter must
   * also report its start and have shown no sign of its own.
   */
  async mayRetryLaunch(sessionId: string): Promise<boolean> {
    const session = this.registry.get(sessionId);
    if (!session || session.startPath === 'retry' || session.unrunLineCeilingPassed === true) return false;
    const outputClass = await session.launchOutputRead;
    if (outputClass && isLaunchRetryPointless(outputClass)) return false;
    if (isShuttingDown()) return false;
    return launchOwesAgentSign(session)
      || (session.shellDiedBeforeLaunch === true && !hasAgentRunEvidence(session));
  }

  /**
   * Whether this task session is a fresh launch that minted its agent session
   * id and whose CLI never ran, by Kangentic's own observation of the launch:
   * no sign the agent started, and either the terminal never printed a byte, or
   * the adapter reports its start and the shell never ran the typed line. Its
   * record then names no conversation (`SessionRecord.agent_never_ran_at`).
   *
   * Either test alone is not enough. A shell whose clear the handoff test does
   * not know never shows the typed line run (`AgentOutputTracker`), so for an
   * adapter with no start report that silence proves nothing. A terminal that
   * printed nothing at all held no CLI, whatever the adapter.
   *
   * A resume never answers true. Its conversation was written by an earlier
   * launch, whether or not this one ran.
   *
   * Neither does an agent on an SSH host. Its output crosses the link late, so
   * a terminal silent here may hold a CLI that already ran there, and only the
   * host proves a conversation absent (`ssh-remote.md`).
   *
   * Synchronous, for the quit path. False for an unknown id, a Command
   * Terminal, a workflow's agent, an agent hidden until adopted and an agent
   * on an SSH host.
   */
  agentNeverRan(sessionId: string): boolean {
    const session = this.registry.get(sessionId);
    return session !== undefined && this.agentNeverRanIn(session);
  }

  private agentNeverRanIn(session: ManagedSession): boolean {
    if (!this.isMintedLaunchWithNoSign(session)) return false;
    if (typeof session.firstOutputAt !== 'number') return true;
    return session.reportsAgentStart === true && typeof session.agentOutputAt !== 'number';
  }

  /** A task's fresh launch on this computer that minted its agent session id and showed no sign its agent ran. */
  private isMintedLaunchWithNoSign(session: ManagedSession): boolean {
    if (session.mintedAgentSessionId !== true || !session.agentSessionId) return false;
    if (session.transient || session.workflowId || this.isHiddenUntilAdopted(session.id)) return false;
    return !isOnSshHost(session) && !hasAgentRunEvidence(session);
  }

  /**
   * Whether a fresh launch ended with its typed line run and its agent never seen: a CLI stopped
   * while it still booted (the unproven lead of Sentry DESKTOP-7D). Its record names an id no
   * conversation may exist under.
   *
   * That is not proof, so `agentNeverRan` stays false and the listener looks for a transcript before
   * it marks anything. A Claude whose hooks were silent looks the same from here and holds a real
   * conversation, so this also asks for what makes that unlikely: an adapter that reports its start,
   * hooks that had a `node` to run, no person at the keys, and an end inside the start bound, past
   * which a launch still up is more likely a working agent than a slow one.
   */
  private agentUnseenAfterLineRan(session: ManagedSession): boolean {
    if (!this.isMintedLaunchWithNoSign(session)) return false;
    if (session.reportsAgentStart !== true || typeof session.agentOutputAt !== 'number') return false;
    if (session.hasUserInput === true) return false;
    const hooksCouldRun = session.hooksRunNode !== true
      || session.nodeOnPathAtSpawn === 'yes' || session.nodeOnPathAtSpawn === 'login_shell';
    const elapsedMs = launchElapsedMs(session);
    return hooksCouldRun && elapsedMs !== null && elapsedMs <= launchStartBoundMs(session);
  }

  /** True for a task's session whose shell exited on its own before its typed line ran (`noteLaunchEnded`). */
  shellDiedBeforeLaunch(sessionId: string): boolean {
    return this.registry.get(sessionId)?.shellDiedBeforeLaunch === true;
  }

  /**
   * Park a launch whose shell died before its typed line ran as a paused row,
   * in place and under its own id, so it reads as a pause leaves one: the
   * task's Resume, and the row `mayRetryLaunch` and `markStartBlocked` read.
   * Only the exited row that launch left; anything else is declined.
   */
  parkFailedLaunch(sessionId: string): boolean {
    const session = this.registry.get(sessionId);
    if (!session || session.status !== 'exited' || session.shellDiedBeforeLaunch !== true) return false;
    session.status = 'suspended';
    session.exitCode = null;
    this.emit('session-changed', sessionId, toSession(session));
    return true;
  }

  /** What the report found in this launch's output. Undefined when it read nothing. */
  async launchOutputClass(sessionId: string): Promise<LaunchOutputClass | undefined> {
    return this.registry.get(sessionId)?.launchOutputRead;
  }

  /** True while an adapter that reports its start has not shown this launch ran (`launchOwesAgentSign`). */
  agentStartPending(sessionId: string): boolean {
    const session = this.registry.get(sessionId);
    return session !== undefined && launchOwesAgentSign(session);
  }

  /**
   * The CLI ran and named its own startup failure, which the user is shown. Only a launch with no
   * sign its agent ran is weighed for a retry, so this one never was, and the report says so
   * (Sentry DESKTOP-7D). A launch that was weighed already sent its report, which leaves this silent.
   */
  noteAgentExitedAtStart(sessionId: string): void {
    const session = this.registry.get(sessionId);
    if (session) this.reportLaunchOf(session, 'agent_exited', { extraTags: { retry: 'not_considered' satisfies LaunchRetryTag } });
  }

  /**
   * What the recovery of a failed launch calls with the word for its retry. Asked for before the
   * pause: the row can be gone by the time the retry settles. Says nothing for an unknown id.
   */
  launchRetryReporter(sessionId: string): (outcome: LaunchRetryOutcome) => void {
    const session = this.registry.get(sessionId);
    return session ? launchRetryReporterOf(session) : () => undefined;
  }

  /**
   * A Design agent was gone before it reached its input box, asked before its row is
   * removed. It is transient, so the exit listener that reports a task's agent skips it,
   * and `noteLaunchEnded` says nothing once the agent showed it ran. Its shell may still
   * be up (`hasAgentLeft` found it empty), which `exit_by` `agent` says. An end that was
   * ours, a quit and a lost host are not its failure. `unwatched` is a start no message
   * had asked for yet. It is the session's one launch report, whoever gets there first.
   */
  noteDesignAgentExitedAtStart(sessionId: string, unwatched: boolean): void {
    const session = this.registry.get(sessionId);
    if (!session || isShuttingDown()) return;
    const shellExited = session.status === 'exited';
    if (shellExited && (session.exitCode === PTY_HOST_LOST_EXIT_CODE || !endedOnItsOwn(session))) return;
    this.reportLaunchOf(session, 'agent_exited', {
      extraTags: shellExited ? exitFactTags(session) : { exit_by: 'agent' },
      unwatched,
    });
  }

  /**
   * A Design agent's start did not reach its input box in its wait, and stays up for the
   * person to answer what holds it. Judged now, while its output is what it stopped on,
   * rather than at a kill minutes later (Sentry DESKTOP-2J): see `reportStalledStart`.
   * `unwatched` is a start no message had asked for yet. A quit reports nothing.
   */
  noteDesignAgentStalledAtStart(sessionId: string, unwatched: boolean): void {
    const session = this.registry.get(sessionId);
    if (!session || isShuttingDown()) return;
    reportStalledStart(session, this.launchOutputReaderOf(session), unwatched);
  }

  /**
   * The launches a quit is about to end that a person gave up on, by the same
   * test as `noteLaunchEnded`. Synchronous, for the quit path: no exit listener
   * runs there, so these go on disk for the next launch (`abandoned-launches.ts`).
   * `quitBy` says what began the quit, so a person installing an update reads as
   * that and not as a person giving up (Sentry DESKTOP-2N).
   */
  abandonedLaunchTags(now: number = Date.now(), quitBy: QuitBy = 'user'): LaunchTags[] {
    const launches: LaunchTags[] = [];
    for (const session of this.registry.values()) {
      if (session.status !== 'running' || !this.mayReportAbandoned(session, now)) continue;
      const endedBy: LaunchEndedBy = 'quit';
      // Nothing can read the process table or the host's ring inside a quit. The
      // class is the start bound's last read before it (`checkPendingLaunchOutput`).
      const agentProcess: AgentProcessPresence = 'unknown';
      const seen = session.launchOutputSeen;
      launches.push({
        ...launchTagsOf(session, now),
        ended_by: endedBy,
        quit_by: quitBy,
        agent_process: agentProcess,
        output_class: seen?.outputClass ?? 'not_read',
        ...seen?.detailTags,
      });
    }
    return launches;
  }

  /**
   * Whether ending this session now would make an `abandoned` report: an
   * adapter that reports its start, a launch that never showed it ran, no
   * report yet, past `LAUNCH_ABANDON_MS`, not an agent hidden until adopted.
   * The quit's own check leaves out the shutdown test, since it runs inside one.
   */
  private mayReportAbandoned(session: ManagedSession, now: number = Date.now()): boolean {
    if (!session.agentParser || session.launchFailureNoted === true) return false;
    if (this.isHiddenUntilAdopted(session.id) || !launchNeverStarted(session)) return false;
    return now - Date.parse(session.startedAt) >= LAUNCH_ABANDON_MS;
  }

  /**
   * Post a read of whether this session's shell still has an agent under it,
   * for the `abandoned` report its exit will make, without waiting for it.
   * Called where Kangentic decides to end the launch, before the kill or the
   * exit sequence reaches the agent: read at the exit, a live agent the hangup
   * already ended would read `absent`. On POSIX the host's kill waits for a
   * listing still out (`PtyHostCore`), so the read sees the shell's children
   * before the hangup re-parents them. On Windows nothing holds the kill, so the
   * host is told the shell's pid and vouches for the children it left
   * (`markShellsChildren`). A WSL shell's agent lives in the distro, where no
   * host listing reaches, so it reads `unknown`.
   *
   * The read of what the launch printed is posted here too, for the same
   * report. At the exit the row may already be gone (a kill, then a remove,
   * then the exit), and every abandoned report read nothing (Sentry
   * DESKTOP-2N). A launch that printed nothing posts none.
   */
  private noteAgentProcessBeforeEnd(session: ManagedSession, shellPid: number | null): void {
    if (isShuttingDown() || !this.mayReportAbandoned(session)) return;
    // Read now: the session's folder, which holds the launcher, can be gone by the exit (DESKTOP-2J).
    session.launcherAtEnd = launcherTag(session);
    const readOutput = this.launchOutputReaderOf(session);
    if (readOutput) {
      const launchOutput = readOutput();
      // report-ok: only keeps a rejection that lands before the exit from going unhandled.
      // The abandoned report reads this same promise and sends `unreadable` for it.
      launchOutput.catch(() => undefined);
      session.launchOutputAtEnd = launchOutput;
    }
    // A host's PTY has no pid here, so no local listing can name its agent: it reads `unknown`.
    if (parseWslShellSpec(session.shell) !== null || shellPid === null || !(shellPid > 0)) {
      session.agentProcessAtEnd = Promise.resolve('unknown');
      return;
    }
    session.agentProcessAtEnd = this.host.listProcesses(shellPid).then(
      (rows) => agentProcessPresenceOf(rows, shellPid),
      // report-ok: the host could not list processes (down or restarting). The
      // abandoned-launch report still goes, with agent_process as the fixed `unknown`.
      (): AgentProcessPresence => 'unknown',
    );
  }

  /** The agent showed it ran, once. On a retry, that makes this launch a recovery. */
  private noteAgentRan(session: ManagedSession, by: AgentRanSignal): void {
    if (!typedLineUnseen(session)) this.setStartSlow(session, false);
    if (typeof session.agentRanAt === 'number') return;
    session.agentRanAt = Date.now();
    session.agentRanBy = by;
    logLaunchStep(session, 'agent_ran');
    if (session.startPath === 'retry') reportLaunchRecovered(session);
    this.emit('agent-ran', session.id);
  }

  /**
   * The read of what this launch printed, or null when there is none to read. A
   * session whose row has gone has no ring, and one with no output yet holds
   * only what a resume seeded it with. The ring outlives the PTY's exit, until
   * the row is removed.
   */
  private launchOutputReaderOf(session: ManagedSession): LaunchOutputReader {
    const ringIsThisLaunchs = this.registry.get(session.id) === session && typeof session.firstOutputAt === 'number';
    return ringIsThisLaunchs ? () => this.getLaunchOutput(session.id) : null;
  }

  /**
   * Report this session's launch failure. The ring's read is posted now, so a
   * kill that follows cannot lose it. A report made after the kill (`abandoned`)
   * passes the read its ending already posted (`noteAgentProcessBeforeEnd`).
   */
  private reportLaunchOf(
    session: ManagedSession,
    stage: LaunchStage,
    options: Partial<Pick<SessionLaunchFailure, 'extraTags' | 'onlyWhenIdentified' | 'agentProcess' | 'readOutput' | 'unwatched'>> = {},
  ): void {
    reportSessionLaunchFailure({
      session,
      stage,
      readOutput: this.launchOutputReaderOf(session),
      ...options,
    });
  }

  /**
   * A session's PTY exited. Report it if the launch had not shown its agent ran.
   *
   * On its own, that is a shell that died before the agent: `shell_exit`, for any
   * adapter once the typed line never ran, because the CLI always runs under a
   * shell that outlives it. For an adapter that reports its start, its silence is
   * enough. Ended by Kangentic, it counts only past `LAUNCH_ABANDON_MS`, since a
   * quick Stop is no failure, and only for an adapter whose silence means
   * something. A host loss has its own report, a hidden agent was never the
   * task's, and a report from a quit would never land (`recordAbandonedLaunches`
   * covers the quit).
   *
   * A task's shell that died on its own before its typed line ran, having
   * printed nothing, is marked `shellDiedBeforeLaunch`, whether or not a report
   * already went: the exit listener parks the row and gives the launch its one
   * retry, as the sweep's never-started path does (Sentry DESKTOP-3X).
   */
  private noteLaunchEnded(
    session: ManagedSession,
    exit: { exitCode: number; signal: number | null; intentional: boolean },
  ): void {
    if (session.agentParser) logLaunchStep(session, 'exited');
    // Taken once, here, so a paused row keeps no copy of the ring past its exit.
    const launchOutputAtEnd = session.launchOutputAtEnd;
    session.launchOutputAtEnd = undefined;
    if (!session.agentParser) return;
    if (isShuttingDown() || exit.exitCode === PTY_HOST_LOST_EXIT_CODE) return;
    if (this.isHiddenUntilAdopted(session.id) || hasAgentRunEvidence(session)) return;
    // Whoever ended it, and whether or not a pause or park lands after: a
    // record whose CLI never ran must not be resumed (Sentry DESKTOP-2M). The
    // ids come off the session itself, since its row may already be gone.
    if (this.agentNeverRanIn(session)) {
      this.emit('launch-ended-before-agent-ran', session.id, session.projectId, session.taskId);
    } else if (this.agentUnseenAfterLineRan(session)) {
      this.emit('launch-ended-agent-unseen', session.id, session.projectId, session.taskId);
    }
    const typedLineNeverRan = typeof session.agentOutputAt !== 'number';
    // Only a task's session: a Command Terminal and a workflow agent are both
    // transient, and neither has a task to park or retry.
    if (!exit.intentional && typedLineNeverRan && typeof session.firstOutputAt !== 'number' && !session.transient) {
      session.shellDiedBeforeLaunch = true;
    }
    if (session.launchFailureNoted === true) return;
    const exitTags = { exit_code: String(exit.exitCode), exit_signal: exit.signal === null ? 'none' : String(exit.signal) };
    if (!exit.intentional) {
      if (session.reportsAgentStart === true || typedLineNeverRan) {
        this.reportLaunchOf(session, 'shell_exit', { extraTags: exitTags });
      }
      return;
    }
    if (!this.mayReportAbandoned(session)) return;
    const endedBy: LaunchEndedBy = session.status === 'suspended' ? 'pause' : 'kill';
    // Stopped while this shell was still loading: sooner than an earlier launch
    // of it took to run its line (Sentry DESKTOP-2J). Counted, not reported.
    if (stoppedBeforeShellsUsualLine(session)) {
      session.launchFailureNoted = true;
      countStopBeforeShellsUsualLine(session, endedBy);
      return;
    }
    this.reportLaunchOf(session, 'abandoned', {
      // `paused_by`: who paused it, as its record says. A Done move, a column
      // move, a workflow's suspend and every kill name nobody, so read `none`.
      extraTags: { ...exitTags, ended_by: endedBy, paused_by: endedBy === 'pause' ? (session.suspendedBy ?? 'none') : 'none' },
      // Read when the launch was ended (`noteAgentProcessBeforeEnd`). An ending
      // that posted none, a kill from another path, still carries the tag.
      agentProcess: session.agentProcessAtEnd ?? Promise.resolve('unknown'),
      // Posted at the same decision, before the kill. Without one, read now.
      ...(launchOutputAtEnd ? { readOutput: () => launchOutputAtEnd } : {}),
    });
  }

  /**
   * Re-deliver the PTY's geometry to a child that was still booting when a
   * resize was applied (see `ManagedSession.resizeAppliedBeforeTuiReady`).
   * A resize applied to a RUNNING child reliably reaches it (verified live:
   * a hand-resize healed a stuck frame mid-turn), so the whole question is
   * WHEN the child is demonstrably up. Two triggers fire this, at most one
   * jiggle each: the adapter's first-output latch (which a shell preamble
   * can trip early - it disarms only when the output provably came from the
   * TUI) and the stream's first alt-screen entry (which nothing but the TUI
   * can produce, and which always disarms). Task #573's live recurrence
   * (2026-08-30) is the case the second trigger exists for: pwsh's preamble
   * tripped first-output ~80ms after spawn, the fit resize then read as
   * post-first-output and never armed under the old criterion, and the
   * agent booting seconds later composed at the spawn width all turn.
   *
   * The re-assert is a jiggle - cols-1, then cols back - because a same-dims
   * delivery can be deduplicated anywhere in the chain (our own resize() would
   * noop it, and ConPTY/terminals may too); two genuine changes cannot. It
   * calls `session.pty.resize()` directly, NOT this.resize(): the ladder's
   * same-dims short-circuit would eat the restore leg, and its side effects
   * (pty-resize broadcasts burning the renderer's echo re-assert budget and
   * re-seeding phone frames, bufferManager.onResize stacking a repaint-settle
   * upgrade) are churn for a net-unchanged geometry that was already clamped
   * and policy-approved when it was first applied. cols-1 rather than cols+1
   * so the transient never exceeds the mounted xterm's grid. Back-to-back legs
   * are safe even if the chain coalesces them: the coalesced final size still
   * differs from the child's stale belief.
   *
   * Unconditional across platforms on purpose: the lost-resize window is
   * ConPTY-specific (a POSIX pty's winsize is kernel state the child reads at
   * TUI init), but on POSIX the jiggle costs only one extra SIGWINCH repaint
   * at first output, and one ungated code path means CI's Linux unit tests
   * exercise exactly what Windows ships.
   */
  private reassertGeometryForBootingChild(
    sessionId: string,
    { trigger, disarm }: { trigger: 'first-output' | 'alt-screen-enter'; disarm: boolean },
  ): void {
    const session = this.registry.get(sessionId);
    if (!session?.pty || !session.resizeAppliedBeforeTuiReady) return;
    if (disarm) session.resizeAppliedBeforeTuiReady = false;
    const { cols, rows } = session.pty;
    const jiggleCols = Math.max(2, cols - 1);
    if (jiggleCols === cols) return;
    try {
      session.pty.resize(jiggleCols, rows);
    } catch (error) {
      // report-ok: a resize on a PTY that just exited, whose exit path owns cleanup.
      // Nothing landed, so the child still holds `cols`.
      traceTerminal(sessionId, 'resize-reassert-failed', { trigger, leg: 'jiggle', message: String(error) });
      return;
    }
    try {
      session.pty.resize(cols, rows);
      traceTerminal(sessionId, 'resize-reassert', { trigger, cols, rows, jiggleCols });
    } catch (error) {
      // report-ok: the handle throws for a PTY that exited between the two legs, and
      // its exit path owns cleanup. Traced for the terminal forensics.
      // The narrow leg landed but the restore did not: node-pty caches dims
      // only on a successful resize, so the child sits at cols-1 until the
      // next real resize. The leg field lets forensics tell this stranded
      // case from the harmless jiggle-leg failure above.
      traceTerminal(sessionId, 'resize-reassert-failed', { trigger, leg: 'restore', message: String(error) });
    }
  }

  /**
   * The Reset terminal action. Clears stuck modes in the host, where the bytes
   * reach the parser, the ring and every terminal showing the session (see
   * `terminal-mode-reset.ts`), then asks the session for a repaint.
   *
   * A live agent keeps its alt screen and input modes, because nothing the
   * action can do gives them back. A suspended session's agent still holds them
   * until its PTY is gone, since it is exiting on that PTY. Nothing else owns
   * them, so a bare shell or an exited session clears everything. This reads
   * `agentParser`, the same "was an agent meant to run here" test the absence
   * sweep uses, never an agent's name.
   *
   * The repaint is a resize, never a keystroke, because Reset must not type into
   * the agent and a redraw key is specific to one agent. It shares the shape of
   * `reassertGeometryForBootingChild` (direct `pty.resize` legs, so no pty-resize
   * broadcast and no repaint settle) with two differences. The legs change rows,
   * since a rows-only repaint carries a full erase and a shell's lines do not
   * reflow through ConPTY. And they sit a gap apart, because the child already
   * holds the final grid here, and two legs it reads as one are no change at all.
   *
   * Only a running session in the alt screen repaints. A suspended one is mid-exit,
   * and `resize` refuses to reshape it for the same reason. A normal-buffer session's
   * replay is already whole, and a short leg costs it a line of history through
   * ConPTY (docs/architecture/sessions/output-streaming.md).
   *
   * On Windows ConPTY redraws its own screen on the resize, and it never saw the
   * reset. So a shell leaving a stuck alt screen gets back the text ConPTY still
   * holds there, which is what its next output addresses, but no modes.
   */
  resetTerminal(sessionId: string): void {
    const session = this.registry.get(sessionId);
    if (!session) return;
    const agentOwnsModes = session.pty !== null && session.status !== 'exited' && !!session.agentParser;
    const inAltScreen = this.inAltScreen.get(sessionId) === true;
    this.host.post({ type: 'resetTerminalModes', sessionId, keepInputModes: agentOwnsModes });
    if (session.status !== 'running' || session.pty === null || !inAltScreen) return;
    if (this.terminalRepaintRestores.has(sessionId)) return;

    const pty = session.pty;
    const { rows } = pty;
    const jiggleRows = Math.max(2, rows - 1);
    if (jiggleRows === rows) return;
    try {
      this.host.post({ type: 'markResized', sessionId });
      pty.resize(pty.cols, jiggleRows);
    } catch (error) {
      // report-ok: a resize on a PTY that just exited, whose exit path owns cleanup.
      traceTerminal(sessionId, 'terminal-repaint-failed', { leg: 'jiggle', message: String(error) });
      return;
    }
    const timer = setTimeout(() => {
      this.terminalRepaintRestores.delete(sessionId);
      const current = this.registry.get(sessionId);
      if (current?.pty !== pty || current.status !== 'running') return;
      try {
        this.host.post({ type: 'markResized', sessionId });
        pty.resize(pty.cols, rows);
        traceTerminal(sessionId, 'terminal-repaint', { cols: pty.cols, rows, jiggleRows });
      } catch (error) {
        // report-ok: the PTY exited during the gap between the legs, and its exit path
        // owns cleanup. Traced for the terminal forensics.
        traceTerminal(sessionId, 'terminal-repaint-failed', { leg: 'restore', message: String(error) });
      }
    }, TERMINAL_REPAINT_LEG_GAP_MS);
    // Never hold the process open for a repaint.
    if (typeof timer.unref === 'function') timer.unref();
    this.terminalRepaintRestores.set(sessionId, { timer, rows });
  }

  private cancelTerminalRepaintRestore(sessionId: string): void {
    const restore = this.terminalRepaintRestores.get(sessionId);
    if (restore === undefined) return;
    clearTimeout(restore.timer);
    this.terminalRepaintRestores.delete(sessionId);
  }

  /**
   * The app-wide agent cap, from `agentSessionCap`. Null is no limit (the Agent queue switch is
   * off): the queue then holds an agent only for its column's own limit. Infinity stays inside the
   * queue and never reaches config or a wire.
   */
  setMaxConcurrent(max: number | null): void {
    this.sessionQueue.setMaxConcurrent(max ?? Number.POSITIVE_INFINITY);
  }

  setIdleTimeout(minutes: number): void {
    this.telemetry.setIdleTimeout(minutes);
  }

  /**
   * Hydrate known context windows from persisted metrics
   * (config `discoveredContextWindowsByAgent`), relayed from
   * `applyRuntimeConfig`. See `SessionTelemetry.hydrateKnownWindows`.
   */
  hydrateDiscoveredContextWindows(entries: Array<{ modelId: string; contextWindowSize: number }>): void {
    this.telemetry.hydrateKnownWindows(entries);
  }

  /**
   * Enable transcript capture, once at startup: `sinkFor` is where a project's
   * transcripts are written. Each session writes to its own project's sink
   * (see `TranscriptWriter`). Without this, PTY output is not persisted (only
   * kept in the in-memory ring buffer).
   */
  enableTranscripts(sinkFor: (projectId: string) => TranscriptSink | null): void {
    // Read only by an in-process host. The utility process opens each
    // project's database itself and writes there, so the pieces never cross
    // main (sending them to another process measured at 13 times main's
    // major-GC time).
    this.transcriptSinkFor = sinkFor;
  }

  /**
   * Tell the activity pipeline which sessions Kangentic approves plans for
   * (`PlanApprovalWriter.approves`), so the plan approval gate can hold a plan
   * prompt's permission idle until the approver's marker drops it. Unset, no
   * idle is ever held.
   */
  setPlanApprovalLookup(lookup: (sessionId: string) => boolean): void {
    this.planApprovalLookup = lookup;
  }

  /**
   * Tell the idle sweep which tasks have a window open: main's record of every
   * task-detail window, in any renderer, and the windows left open in the saved
   * layout of a project the owner switched away from. Injected because both live
   * in the IPC layer. Unset, no window is open.
   */
  setTaskWindowLookup(lookup: (projectId: string, taskId: string) => boolean): void {
    this.taskWindowLookup = lookup;
  }

  /**
   * The session's task is open: a task window in any renderer, a window the
   * owner left open in a project they switched away from, or its screen on a
   * paired phone. Its agent is never paused for being idle, because closing the
   * window is how the owner lets it sleep. Asked by the idle sweep and again,
   * under the task lock, by the pause it starts. The bottom panel does not count:
   * it picks a tab by itself.
   */
  isTaskOpen(sessionId: string): boolean {
    const session = this.registry.get(sessionId);
    if (!session) return false;
    // A Design agent is open while the task it draws for is. A Command Terminal
    // and a workflow's own agent have no task.
    const taskId = session.designAgentFor ?? (session.transient ? null : session.taskId);
    if (taskId === null) return false;
    if (this.taskWindowLookup?.(session.projectId, taskId)) return true;
    return this.mobileTerminalProbe?.hasStreamSubscriber(sessionId) === true;
  }

  dispose(): void {
    try {
      this.telemetry.dispose();
    } finally {
      // Flush every transcript. A utility host then exits once every PTY's exit
      // callback has landed (killAll posted the kills, a young one's after its
      // grace), within the bound killAll worked out from the drain's deadline.
      // In a finally: killAll has put the host in the drain's report, so a host
      // never told to exit holds the quit to the deadline and is then left behind.
      this.host.shutdown(this.hostExitWaitMs);
    }
    for (const sessionId of [...this.restingGridTimers.keys()]) this.cancelRestingGridRestore(sessionId);
    for (const sessionId of [...this.terminalRepaintRestores.keys()]) this.cancelTerminalRepaintRestore(sessionId);
    for (const sessionId of [...this.agentEndSettleTimers.keys()]) this.cancelAgentEndSettle(sessionId);
    for (const timer of this.goneTerminalTimers.values()) clearTimeout(timer);
    this.goneTerminalTimers.clear();
  }

  /**
   * Set which sessions a RENDERER currently has visible (terminal panel, command
   * bar overlay, task-detail windows).
   *
   * Keyed by renderer, not global, because more than one renderer can host a
   * terminal: the detached Agent Monitor is its own window with its own visible
   * set. A single shared set meant last-writer-wins, so two renderers publishing
   * focus would silently starve each other's terminals of PTY data.
   *
   * The emit gate stays the UNION (`isSessionFocused`), so nothing about when
   * data is produced changes; what the per-renderer split buys is knowing WHERE
   * to send it.
   */
  setFocusedSessions(sessionIds: string[], rendererId = SHARED_RENDERER_ID): void {
    const previousForRenderer = this.focusedByRenderer.get(rendererId);
    if (sessionIds.length === 0) this.focusedByRenderer.delete(rendererId);
    else this.focusedByRenderer.set(rendererId, new Set(sessionIds));
    this.recomputeFocusedUnion();
    // The host routes each session's output to the ports of the renderers that
    // show it, so it gets each renderer's set, not only the union.
    this.host.post({ type: 'setRendererFocus', rendererId, sessionIds: [...sessionIds] });
    // Prior in-flight accounting is stale for the sessions THIS renderer just
    // changed: one leaving its visible set would otherwise stay paused forever,
    // because that renderer no longer acks its data. Resume those and clear
    // their counters; backpressure rebuilds from zero as fresh data flows to the
    // now-focused terminals (the scrollback replay catches them up).
    //
    // Scoped to the caller's own sessions on purpose. This used to be a blanket
    // `backpressure.reset()`, which was safe only while a single renderer
    // published focus. The detached Agent Monitor is a second publisher, and its
    // effect re-runs on any session-list change, so a blanket reset would
    // force-resume a PTY the OTHER window is still actively throttling and zero
    // its unacked byte count, defeating backpressure for a session this renderer
    // has no relationship to.
    const affectedSessionIds = new Set(previousForRenderer);
    for (const sessionId of sessionIds) affectedSessionIds.add(sessionId);
    this.host.post({ type: 'releaseBackpressure', sessionIds: [...affectedSessionIds] });
    for (const sessionId of affectedSessionIds) this.reconsiderRestingGrid(sessionId);
  }

  /**
   * Set which sessions a RENDERER has an xterm mounted for. Same whole-set
   * replace, keyed by renderer, as setFocusedSessions - and published by the
   * terminals themselves rather than derived from view state, because "is a
   * grid held" is a mount fact, not a visibility one.
   */
  setMountedSessions(sessionIds: string[], rendererId = SHARED_RENDERER_ID): void {
    const previousForRenderer = this.mountedByRenderer.get(rendererId);
    if (sessionIds.length === 0) this.mountedByRenderer.delete(rendererId);
    else this.mountedByRenderer.set(rendererId, new Set(sessionIds));
    this.recomputeMountedUnion();
    const affectedSessionIds = new Set(previousForRenderer);
    for (const sessionId of sessionIds) affectedSessionIds.add(sessionId);
    for (const sessionId of affectedSessionIds) this.reconsiderRestingGrid(sessionId);
  }

  /** Sessions some renderer still has an xterm mounted for. */
  getMountedSessions(): Set<string> {
    return this.mountedSessionIds;
  }

  /** A session is HELD while any renderer shows it or holds a grid for it. */
  private isSessionHeld(sessionId: string): boolean {
    return this.focusedSessionIds.has(sessionId) || this.mountedSessionIds.has(sessionId);
  }

  private reconsiderRestingGrid(sessionId: string): void {
    if (this.isSessionHeld(sessionId)) this.cancelRestingGridRestore(sessionId);
    else this.scheduleRestingGridRestore(sessionId);
  }

  /**
   * Park a session's grid at the resting grid once NO renderer is
   * showing it.
   *
   * A PTY has exactly one grid, and every surface that displays a session fits
   * that grid to its own box. The bottom panel is a wide, short strip, so a
   * session last shown there is left at something like 306x14 - and nothing
   * gave it back, so the agent kept working in a 14-row window and any other
   * reader inherited one. That is worst on a phone, which mirrors the grid 1:1
   * and cannot fill its screen from 14 rows, but a 14-row TUI is a poor frame
   * for the agent itself too.
   *
   * Fires only when NOTHING holds the session: no renderer shows it and none
   * has an xterm mounted for it (see mountedByRenderer - a parked terminal
   * still holds its grid, and reshaping under one is unrecoverable).
   *
   * Deliberately debounced rather than fired on unfocus: switching surfaces
   * unfocuses and refocuses within a frame or two, and a restore in that gap
   * would add two reflows to every switch. Waiting means only a session that
   * STAYS unwatched is reshaped.
   *
   * Cost when it does fire: the next open of that session pays a marker settle
   * (~20-40ms, measured in the rows-only-settle work) because the grid changed
   * while it was away. That is the same cost any surface switch already pays.
   */
  private scheduleRestingGridRestore(sessionId: string): void {
    if (this.restingGridTimers.has(sessionId)) return;
    const timer = setTimeout(() => {
      this.restingGridTimers.delete(sessionId);
      this.restoreRestingGrid(sessionId);
    }, this.restingGridDelayMs);
    // Never hold the process open for housekeeping.
    if (typeof timer.unref === 'function') timer.unref();
    this.restingGridTimers.set(sessionId, timer);
  }

  private cancelRestingGridRestore(sessionId: string): void {
    const timer = this.restingGridTimers.get(sessionId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.restingGridTimers.delete(sessionId);
  }

  private restoreRestingGrid(sessionId: string): void {
    // The debounced path additionally requires a phone actually streaming
    // this session: the park is a mobile feature, and a desktop with no
    // watcher must never pay its reflow.
    this.parkRestingGrid(sessionId, { requireStreamSubscriber: true });
  }

  private parkRestingGrid(
    sessionId: string,
    options: { requireStreamSubscriber: boolean; forSubscribingPhone?: boolean },
  ): void {
    // Re-check everything at fire time: a session can be shown again, gone,
    // or handed to a phone during the wait.
    const session = this.registry.get(sessionId);
    if (!session) return;
    // A queued placeholder has no PTY yet, but its promotion keeps this id and
    // spawns at the grid stashed for it (takePendingResize), so the park below
    // stashes the resting grid and the PTY is born there, with no reflow
    // mid-boot. Every other row without a running PTY is left alone: a
    // suspended or exited row's successor spawns under a NEW id, so a stash
    // there would never be read.
    const awaitingPromotion = session.status === 'queued' && !session.pty;
    if (!awaitingPromotion && (!session.pty || session.status !== 'running')) return;
    // A desktop surface holding the grid normally blocks the park outright.
    // The subscribe-time caller overrides two holds that would otherwise
    // strand the phone:
    // - A grid below the phone floor. The only surface that holds one is the
    //   bottom panel's strip, and a phone subscribing to it would be stuck in
    //   a sliver view it cannot escape from away from the desk. The panel then
    //   renders the resting grid clipped - the same state it is in whenever a
    //   task detail owns the grid.
    // - A focus claim with no xterm mounted anywhere (a minimized pop-out
    //   monitor, a detail window whose Changes view unmounted its terminal).
    //   It holds no grid, so nothing can disagree with the reshape, and the
    //   surface fits the PTY to itself when its terminal does mount.
    if (this.isSessionHeld(sessionId)) {
      if (options.forSubscribingPhone !== true) return;
      const belowFloor = session.pty !== null && session.pty.rows < MOBILE_USABLE_MIN_ROWS;
      const holdsNoGrid = !this.mountedSessionIds.has(sessionId);
      if (!belowFloor && !holdsNoGrid) return;
    }
    // No probe means no bridge attached, which means no paired phone exists:
    // the park never fires and an unpaired desktop behaves exactly as it did
    // before the park existed.
    const probe = this.mobileTerminalProbe;
    if (!probe) return;
    // An armed size guard is a live phone hold. Asked of the guard registry,
    // never a last-writer origin: a desktop resize makes itself the last
    // writer while the guard stays armed, and parking then would reshape the
    // PTY out from under the still-holding phone.
    if (probe.isSizeHeld(sessionId)) return;
    if (options.requireStreamSubscriber && !probe.hasStreamSubscriber(sessionId)) return;
    if (session.pty && session.pty.cols === RESTING_GRID_COLS && session.pty.rows === RESTING_GRID_ROWS) return;
    // For a queued placeholder this stashes rather than reshapes (see resize).
    this.resize(sessionId, RESTING_GRID_COLS, RESTING_GRID_ROWS, 'park');
  }

  /**
   * Immediate park on behalf of a phone whose read-stream subscribe is being
   * served RIGHT NOW: the subscription is not registered yet (the snapshot is
   * built first), so the caller vouches for the interest the probe cannot see
   * and skips the debounce so the one seed already carries the resting grid.
   * Every other fire-time check still applies - a mounted terminal at a
   * usable grid and a phone-held grid are never touched.
   */
  parkRestingGridForMobileSubscriber(sessionId: string): void {
    this.cancelRestingGridRestore(sessionId);
    this.parkRestingGrid(sessionId, { requireStreamSubscriber: false, forSubscribingPhone: true });
  }

  /**
   * Re-run the resting-grid decision after a mobile size-guard release: the
   * guard restored the desktop grid, and if nothing else holds the session it
   * should park again after the usual debounce (which is what lets the phone
   * see park dims and re-request its grid on its next visit).
   */
  reconsiderRestingGridAfterMobileRelease(sessionId: string): void {
    this.reconsiderRestingGrid(sessionId);
  }

  /** See MobileTerminalProbe. Called once by the mobile bridge when it attaches. */
  setMobileTerminalProbe(probe: MobileTerminalProbe): void {
    this.mobileTerminalProbe = probe;
  }

  /** See EarlierRunsSource. Called once by the IPC layer at registration. */
  setEarlierRunsSource(source: EarlierRunsSource): void {
    this.earlierRunsSource = source;
  }

  /** See TranscriptPositionSource. Called once by the IPC layer at registration. */
  setTranscriptPositionSource(source: TranscriptPositionSource): void {
    this.transcriptPositionSource = source;
  }

  /**
   * The session's transcript position now, and whether a read of it is still
   * pending. Never throws: it runs inside the engine's commit.
   */
  private sampleTranscriptPosition(sessionId: string): TranscriptPositionSample {
    const source = this.transcriptPositionSource;
    if (!source) return { anchor: null, settling: false };
    try {
      return { anchor: source.transcriptPosition(sessionId), settling: source.hasPendingRead(sessionId) };
    } catch (error) {
      // With no anchor the next turn end cannot tell the turn's own reply from
      // the message an earlier turn ended on.
      sessionManagerReporter.report(error, { tags: { stage: 'message_trail_read' } });
      console.error(`[SESSION] transcript position read threw for ${sessionId.slice(0, 8)}:`, error);
      return { anchor: null, settling: false };
    }
  }

  /** Whether a trail read of the session is running now. Never throws, as above. */
  private trailReadInFlight(sessionId: string): boolean {
    const source = this.transcriptPositionSource;
    if (!source) return false;
    try {
      return source.hasReadInFlight(sessionId);
    } catch (error) {
      // Read as no read running, a turn stamped mid-read keeps an anchor that
      // sits before the last turn's closing text.
      sessionManagerReporter.report(error, { tags: { stage: 'message_trail_read' } });
      console.error(`[SESSION] transcript read-in-flight check threw for ${sessionId.slice(0, 8)}:`, error);
      return false;
    }
  }

  /**
   * A trail read of the session landed (`MessageTrailTracker`). The read a
   * turn end's Stop starts can land after the commit to idle: the engine
   * commits once its stability window has passed, and the retrieval worker can
   * take longer. The idle copy then sits before the turn's final text, and the
   * next turn, if it writes none, would hand that text on. So while a read
   * pending at the commit is still out, each landing read moves the copy. Once
   * none is pending the copy is fixed, and a read a later event starts never
   * moves it. A copy that is still null takes any read: the turn start would
   * read the position then anyway.
   *
   * A turn stamped before such a read landed took the copy as it stood. The
   * read running at the stamp started before the turn, so its landing moves
   * that turn's anchor, once (noteTurnStarted), unless that read never lands
   * (transcriptReadDropped).
   *
   * A position the landing does not know (null, as after the agent session id
   * changed) leaves the copy's position and the turn's anchor where they were.
   * An anchor into the old file is safe: the reply read ignores it.
   */
  transcriptReadLanded(sessionId: string): void {
    const copy = this.idleTranscriptAnchors.get(sessionId);
    if (copy && !isFixedIdleCopy(copy)) {
      const sample = this.sampleTranscriptPosition(sessionId);
      this.idleTranscriptAnchors.set(sessionId, { anchor: sample.anchor ?? copy.anchor, settling: sample.settling });
    }
    const turn = this.turnTranscriptAnchors.get(sessionId);
    if (turn?.followsReadInFlight) {
      turn.followsReadInFlight = false;
      const sampledAnchor = this.sampleTranscriptPosition(sessionId).anchor ?? turn.anchor;
      const anchorChanged = sampledAnchor?.agentSessionId !== turn.anchor?.agentSessionId
        || sampledAnchor?.byteOffset !== turn.anchor?.byteOffset;
      turn.anchor = sampledAnchor;
      if (anchorChanged) this.announceTurnAnchor(sessionId, sampledAnchor, turn.turnStartedAt);
    }
  }

  /**
   * A trail read running for the session will never land: the tracker dropped
   * the session's state while it ran (an eviction at its session cap, a prune).
   * A turn following that read keeps the anchor it has. The next read to land
   * comes from a fresh state, which starts at the file's end after the turn
   * began, so following it could skip the turn's own text. An idle copy still
   * settling is left for that next read, since while the session stays idle
   * the file's end is where its next turn begins.
   */
  transcriptReadDropped(sessionId: string): void {
    const turn = this.turnTranscriptAnchors.get(sessionId);
    if (turn) turn.followsReadInFlight = false;
  }

  /**
   * Where the turn the engine just stamped began. After idle, the copy taken
   * when the session went idle, or the position now when none was taken yet (a
   * resumed session goes idle before its first trail read). At a plan
   * approval, the position now, which covers the plan once the read that
   * reaches it has landed, and nothing after it: the implementation needs a new
   * model call. At a seed (a fresh spawn), the start of the conversation
   * (`seedTurnAnchor`), or none.
   *
   * A read running at the stamp may be the one that reaches the last text
   * before the turn (an idle copy still settling, or the plan just written), so
   * the turn follows it to where it lands. Only a running read: one merely
   * armed on its trailing timer starts after the stamp and could cover the new
   * turn's own text. The cost is a turn stamped before an armed read fired,
   * which keeps the earlier position.
   *
   * The turn's own first event can still be what started the running read. A
   * prompt starts none, but the `tool_start` that opens a turn with no prompt
   * (a background job's notification) starts one before the engine stamps the
   * turn when no read is running and the last began at least
   * `MESSAGE_TRAIL_MIN_INTERVAL_MS` ago. That read covers the text the turn
   * wrote before its first tool call, so a turn whose last message has no
   * text then has an empty reply, never an earlier turn's.
   */
  private noteTurnStarted(sessionId: string, turnStartedAt: number, cause: TurnStartCause): void {
    if (cause !== 'plan-approval') this.workTurnStarts.set(sessionId, turnStartedAt);
    let anchor: TranscriptAnchor | null;
    let mayStillMove: boolean;
    switch (cause) {
      case 'seed': {
        const seedAnchor = this.seedTurnAnchor(sessionId);
        // Byte 0 is where the turn began whatever a read lands on, so it never follows one.
        this.turnTranscriptAnchors.set(sessionId, { turnStartedAt, anchor: seedAnchor, followsReadInFlight: false });
        this.announceTurnAnchor(sessionId, seedAnchor, turnStartedAt);
        return;
      }
      case 'idle': {
        const copy = this.idleTranscriptAnchors.get(sessionId);
        this.idleTranscriptAnchors.delete(sessionId);
        anchor = copy?.anchor ?? this.sampleTranscriptPosition(sessionId).anchor;
        mayStillMove = copy === undefined || !isFixedIdleCopy(copy);
        break;
      }
      case 'plan-approval':
        anchor = this.sampleTranscriptPosition(sessionId).anchor;
        mayStillMove = true;
        break;
    }
    const followsReadInFlight = mayStillMove && this.trailReadInFlight(sessionId);
    this.turnTranscriptAnchors.set(sessionId, { turnStartedAt, anchor, followsReadInFlight });
    this.announceTurnAnchor(sessionId, anchor, turnStartedAt);
  }

  /**
   * Where a fresh spawn's seeded first turn began: byte 0 of the conversation
   * the spawn named, marked as one Kangentic opened (`opensConversation`), so a
   * read of the owner's messages in it leaves the opening prompt out by its
   * place (kangentic.com #173).
   *
   * Null unless both hold. First, the launch minted the conversation id before
   * the agent ran (an adapter that takes a caller's id, or a chat made for the
   * start), so the file is new. Second, the launch opened on a prompt. With no
   * opening prompt the first message could be the owner's, and leaving it out
   * by place would drop it. An agent that learns its id once it runs, or a
   * launch whose opening is unknown, gets null, and such a read fails closed.
   */
  private seedTurnAnchor(sessionId: string): TranscriptAnchor | null {
    const session = this.registry.get(sessionId);
    if (!session || session.mintedAgentSessionId !== true || !session.agentSessionId) return null;
    if (session.openingPrompt !== 'command_line' && session.openingPrompt !== 'typed') return null;
    return { agentSessionId: session.agentSessionId, byteOffset: 0, opensConversation: true };
  }

  /**
   * Announce the session's open turn again (`'turn-anchor'`), from the entry
   * its turn start stored, or nothing once a turn end took it. A fresh spawn's
   * seeded turn is announced inside the spawn, before the caller has written
   * the session's record, so its write can find no row. The caller calls this
   * once the record exists, so a restart in the first turn still has the turn
   * to carry.
   */
  reannounceOpenTurn(sessionId: string): void {
    const turn = this.turnTranscriptAnchors.get(sessionId);
    if (!turn?.anchor) return;
    this.announceTurnAnchor(sessionId, turn.anchor, turn.turnStartedAt);
  }

  /**
   * Tell listeners where a task session's open turn began (`'turn-anchor'`).
   * Never for a Command Terminal, which runs no turn-end rows. A listener that
   * throws must not unwind the engine's commit this runs inside.
   */
  private announceTurnAnchor(sessionId: string, anchor: TranscriptAnchor | null, turnStartedAt: number | null): void {
    const session = this.registry.get(sessionId);
    if (!session || session.transient || !session.taskId) return;
    const payload: TurnAnchorPayload = {
      sessionId,
      taskId: session.taskId,
      projectId: session.projectId,
      anchor,
      turnStartedAt: anchor ? turnStartedAt : null,
    };
    try {
      this.emit('turn-anchor', payload);
    } catch (error) {
      // report-ok: today's one listener defers `recordOpenTurn`, which reports its own failures; this keeps a later listener's throw out of the engine's commit.
      console.error(`[SESSION] turn-anchor listener threw for ${sessionId.slice(0, 8)}:`, error);
    }
  }

  /**
   * The anchor of the turn that began at `turnStartedAt`, consumed. An entry
   * stored under another stamp belongs to another turn, and reading from it
   * would judge that turn's reply, so this turn end gets none. A held entry's
   * turn is no longer open either way, so its persisted start is cleared.
   */
  private takeTurnAnchor(sessionId: string, turnStartedAt: number | null): TranscriptAnchor | null {
    const stored = this.turnTranscriptAnchors.get(sessionId);
    this.turnTranscriptAnchors.delete(sessionId);
    if (stored) this.announceTurnAnchor(sessionId, null, null);
    return stored && stored.turnStartedAt === turnStartedAt ? stored.anchor : null;
  }

  /** The anchor `takeTurnAnchor` would return, left in place for it. */
  private peekTurnAnchor(sessionId: string, turnStartedAt: number | null): TranscriptAnchor | null {
    const stored = this.turnTranscriptAnchors.get(sessionId);
    return stored && stored.turnStartedAt === turnStartedAt ? stored.anchor : null;
  }

  /** Drop a session's transcript anchors: it ends no more turns under this id. */
  private forgetTranscriptAnchors(sessionId: string): void {
    this.idleTranscriptAnchors.delete(sessionId);
    this.turnTranscriptAnchors.delete(sessionId);
    this.workTurnStarts.delete(sessionId);
  }

  /**
   * Read the session's earlier runs and hand their tool-call count to
   * telemetry, which adds it to every stamped count (and re-emits the usage
   * when that count changed). Returns the session snapshot the source read and
   * the totals, or null for a session with no track (a Command Terminal has no
   * record) or a failed read, which leaves the count at this run's alone
   * rather than failing a spawn or a read.
   */
  private refreshEarlierRunTotals(sessionId: string): { session: Session; totals: ToolCallTotals } | null {
    const source = this.earlierRunsSource;
    const row = this.registry.get(sessionId);
    if (!source || !row || row.transient) return null;
    const session = toSession(row);
    try {
      const totals = source.readToolTotals(session);
      this.telemetry.setEarlierToolCallCount(sessionId, totals.toolCallCount);
      return { session, totals };
    } catch (error) {
      // A missing database already reads as zero, so this is the read failing:
      // the card's tool-call count leaves out the task's earlier runs.
      sessionManagerReporter.report(error, { tags: { stage: 'earlier_run_totals' } });
      return null;
    }
  }

  /**
   * Spawn-time load of a task session's earlier runs (performSpawn calls it
   * right after telemetry.initSession, before any usage can be stamped), plus
   * the Tokens fill for the runs that have none, started without waiting.
   */
  private loadEarlierRuns(sessionId: string): void {
    const refreshed = this.refreshEarlierRunTotals(sessionId);
    if (refreshed) void this.earlierRunsSource?.fillMissingResultTokens(refreshed.session);
  }

  /**
   * Give the pty host a renderer's direct port (one end of a
   * `MessageChannelMain` the IPC layer brokers; the renderer holds the other).
   * Its keystrokes go to the host on it and its sessions' output comes back on
   * it, so neither waits on this process's event loop. A reload asks again,
   * and the host replaces the old port.
   */
  attachRendererPort(rendererId: number, port: RendererPort): void {
    this.portRenderers.add(rendererId);
    this.host.attachRendererPort(rendererId, port);
  }

  /** The renderer is gone: the host drops its port and its visible set. */
  detachRendererPort(rendererId: number): void {
    if (!this.portRenderers.delete(rendererId)) return;
    this.host.post({ type: 'forgetRenderer', rendererId });
  }

  /**
   * User pressed Ctrl+C in the terminal. Forwarded to telemetry's
   * `UserInterruptCoordinator`, which arms a settle timer; if the
   * agent's own hooks don't recover the engine state within the
   * window, telemetry synthesizes an Interrupted event. The renderer
   * has already sent \x03 to the PTY via the normal `write` path -
   * this is purely a parallel signal for engine recovery.
   *
   * Named `signalUserInterrupt` (not `notifyUserInterrupt`) to convey
   * "fire-and-forget signal to a downstream coordinator" rather than
   * "telemetry call". The IPC handler invokes this; the actual
   * coordinator method is `UserInterruptCoordinator.notify`.
   */
  signalUserInterrupt(sessionId: string): void {
    this.telemetry.notifyUserInterrupt(sessionId);
  }

  /** Return the union of every renderer's focused session IDs. */
  getFocusedSessions(): Set<string> {
    return this.focusedSessionIds;
  }

  /**
   * Drop a renderer's claims when its window goes away - BOTH its focus set
   * and its mounted set (kept under the original name because it is the one
   * teardown call site, wired once per renderer in the session IPC handlers).
   * Its terminals died with it, so neither claim can be renewed.
   */
  clearFocusedSessionsFor(rendererId: number): void {
    const departingSessionIds = this.focusedByRenderer.get(rendererId);
    const departingMountedIds = this.mountedByRenderer.get(rendererId);
    const hadMounted = this.mountedByRenderer.delete(rendererId);
    if (hadMounted) this.recomputeMountedUnion();
    if (!this.focusedByRenderer.delete(rendererId)) {
      // Nothing focused, but its terminals still died with it.
      for (const sessionId of departingMountedIds ?? []) this.reconsiderRestingGrid(sessionId);
      return;
    }
    this.recomputeFocusedUnion();
    this.host.post({ type: 'setRendererFocus', rendererId, sessionIds: [] });
    // A closed window leaves its sessions unwatched exactly as an unfocus
    // does; park their grids on the same delay.
    for (const sessionId of new Set([...(departingSessionIds ?? []), ...(departingMountedIds ?? [])])) {
      this.reconsiderRestingGrid(sessionId);
    }
    // Rescue only the sessions this renderer was the LAST consumer of. Their
    // in-flight bytes can never be acked (the window that was reading them is
    // gone), so without this a session that crossed the high-water mark just as
    // its sole renderer died would stay paused forever and the agent would
    // stall. A session another renderer still has visible keeps its accounting,
    // which the blanket reset this replaces would have wrongly zeroed.
    const orphanedSessionIds = [...(departingSessionIds ?? [])].filter((sessionId) => !this.focusedSessionIds.has(sessionId));
    if (orphanedSessionIds.length > 0) this.host.post({ type: 'releaseBackpressure', sessionIds: orphanedSessionIds });
  }

  private recomputeFocusedUnion(): void {
    const union = new Set<string>();
    for (const sessionIds of this.focusedByRenderer.values()) {
      for (const sessionId of sessionIds) union.add(sessionId);
    }
    // Trace the EDGES of the emit gate. This union is what decides whether a
    // session's PTY data reaches any renderer at all, so a session silently
    // leaving it is the difference between "the terminal is stale" and "the
    // terminal is broken" - and until now it produced no trace on either side,
    // which is why a gap in a session's byte stream was unattributable.
    //
    // Gated at the BLOCK, not left to traceTerminal's own early return: the
    // detail objects are built by the caller, so an ungated block allocates one
    // per changed session in production to hand to a no-op. Same reason the
    // renderer's hot trace sites pass thunks.
    if (__KANGENTIC_DEV__) {
      for (const sessionId of union) {
        if (!this.focusedSessionIds.has(sessionId)) {
          traceTerminal(sessionId, 'focus-union-gained', { renderers: this.focusedByRenderer.size });
        }
      }
      for (const sessionId of this.focusedSessionIds) {
        if (!union.has(sessionId)) {
          traceTerminal(sessionId, 'focus-union-lost', { renderers: this.focusedByRenderer.size });
        }
      }
    }
    // The host derives the same union from the per-renderer sets it is sent.
    this.focusedSessionIds = union;
  }

  private recomputeMountedUnion(): void {
    const union = new Set<string>();
    for (const sessionIds of this.mountedByRenderer.values()) {
      for (const sessionId of sessionIds) union.add(sessionId);
    }
    this.mountedSessionIds = union;
  }

  setShell(shell: string | null): void {
    this.configuredShell = shell;
  }

  /** Return the resolved shell name (configured or system default). */
  async getShell(): Promise<string> {
    return this.configuredShell || await this.shellResolver.getDefaultShell();
  }

  // Tracks sessions currently inside doSpawn() but not yet stored in the
  // sessions map. Included in activeCount so shouldQueue() sees the true load.
  private spawningCount = 0;

  private get activeCount(): number {
    return this.spawningCount + this.registry.countRunning();
  }

  /**
   * Every spawn inside doSpawn(), by session id. A spawn waits on the shell
   * and then on the pty host's round trip, and a teardown can land in either
   * wait: a To Do move that kills and removes a queued task's placeholder while
   * its promotion spawns, a suspend, a task delete. kill(), suspend() and the
   * task-wide teardowns mark the matching spawn cancelled, and the spawn flow
   * then stops what the host started instead of registering it
   * (`abandonCancelledSpawn`).
   */
  private readonly spawnsInFlight = new Map<string, InFlightSpawn>();
  /** Agents being taken back from a host, by session id (`adoptRemoteSession`). */
  private readonly adoptionsInFlight = new Map<string, Promise<Session | null>>();

  /** Restarts in place keeping their column slot: see `holdColumnSlot`. */
  private readonly columnSlotHolds = new Set<ColumnHolder>();

  /**
   * Wait for spawns to settle, at most as long as awaitExit waits for a PTY.
   * A teardown that removes a working directory waits here for a spawn it
   * cancelled, whose PTY holds that directory until it exits.
   */
  private awaitSpawnsSettled(spawns: InFlightSpawn[]): Promise<void> {
    if (spawns.length === 0) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const safetyTimeout = setTimeout(() => {
        console.warn('[SessionManager] a cancelled spawn did not settle in time; its PTY may still hold the working directory');
        resolve();
      }, SPAWN_SETTLE_TIMEOUT_MS);
      void Promise.all(spawns.map((spawn) => spawn.settled)).then(() => {
        clearTimeout(safetyTimeout);
        resolve();
      });
    });
  }

  private cancelSpawnInFlight(sessionId: string): void {
    const inFlight = this.spawnsInFlight.get(sessionId);
    if (inFlight) this.markSpawnCancelled(sessionId, inFlight);
  }

  private cancelTaskSpawnsInFlight(taskId: string): void {
    for (const [sessionId, inFlight] of this.spawnsInFlight) {
      if (inFlight.taskId === taskId) this.markSpawnCancelled(sessionId, inFlight);
    }
  }

  /**
   * The host is told too, once: a ConPTY whose output never connected is
   * otherwise spawned again before the answer (`root-pid-gate.ts`), and a
   * teardown waiting on this spawn to settle would wait out that attempt. A
   * cancel that lands once the second attempt has started still waits it out:
   * node-pty holds a kill until a ConPTY's first output, so the host cannot end
   * it sooner.
   */
  private markSpawnCancelled(sessionId: string, inFlight: InFlightSpawn): void {
    if (inFlight.cancelled) return;
    inFlight.cancelled = true;
    this.host.post({ type: 'cancelSpawn', sessionId });
  }

  get queuedCount(): number {
    return this.sessionQueue.length;
  }

  /**
   * Agent slots in use across every project: running and starting agents, the count the queue
   * holds against the cap. A shell pane runs no agent and is not counted.
   */
  get agentSlotsInUse(): number {
    return this.activeCount;
  }

  /**
   * Queued sessions waiting for an agent slot. One waiting on its column claims
   * none: it could not take a slot if it were free, and counting it would read
   * the whole app as full.
   */
  get waitingForSlotCount(): number {
    return this.sessionQueue.length - this.sessionQueue.blockedCount;
  }

  /**
   * Agent slots free right now: the app-wide cap less every running, starting
   * and queued session. The workflow engine starts no more tasks than this, so
   * To Do stays its durable queue and nothing piles into the in-memory one.
   * Infinity while the Agent queue is off (`setMaxConcurrent(null)`): callers
   * only compare and count down, and it never goes on a wire.
   */
  getFreeAgentSlots(): number {
    return Math.max(0, this.sessionQueue.maxConcurrentSessions - this.activeCount - this.waitingForSlotCount);
  }

  /** Install what the queue asks about a column's agent limit. */
  setQueueGate(gate: QueueGate): void {
    this.sessionQueue.setGate(gate);
  }

  /**
   * Whether this task's column holds it back, global slots aside. A running
   * agent arriving in a full column asks this: it already holds a global slot,
   * so a full app is no reason to pause it.
   */
  columnBlocks(input: GatedInput): boolean {
    return this.sessionQueue.gateBlocks(input);
  }

  /**
   * Re-check the queue after something that frees a place without freeing a
   * process: a task leaving a limited column, or a column's limit changing.
   * Nothing to do on an empty queue, so a caller on the move path pays nothing.
   */
  drainQueue(): void {
    if (this.sessionQueue.length === 0) return;
    this.sessionQueue.notifySlotFreed();
    this.emit('queue-changed');
  }

  /** Queued sessions in queue order, for anything that reports the line. */
  listQueuedInputs(): readonly QueuedInput[] {
    return this.sessionQueue.entries;
  }

  /**
   * Have a waiting session start with these settings. Its place in line, its id
   * and its prompt stay as they are. False when it has left the queue, was queued
   * with no way to rebuild (a startup spawn), or the rebuild threw, so its command
   * stands. An adapter's build writes files and may throw, and the callers have
   * already saved the settings, one of them in a loop over every affected task.
   */
  rebuildQueuedCommand(sessionId: string, settings: { model: string | null; effort: string | null }): boolean {
    const input = this.sessionQueue.entries.find((entry) => entry.id === sessionId);
    if (!input?.rebuildCommand) return false;
    try {
      return this.sessionQueue.replaceCommand(sessionId, input.rebuildCommand(settings));
    } catch (error) {
      // The settings were saved, yet the waiting agent starts with its old
      // command: the model or effort the user just chose is not the one it runs.
      sessionManagerReporter.report(error, { tags: { stage: 'queued_command_rebuild' } });
      console.error(`[SessionManager] Could not rebuild the queued command for session ${sessionId.slice(0, 8)}:`, error);
      return false;
    }
  }

  /**
   * Keep a task's column slot across an in-place restart, whose suspend would
   * otherwise hand it to the next task in line. The caller releases it once the
   * task's new spawn has been made. A task with no slot has nothing to keep: a
   * hold would let a queued task's restart past the tasks ahead of it.
   */
  holdColumnSlot(projectId: string, taskId: string): () => void {
    const holdsSlot = this.listColumnHolders().some((holder) => holder.projectId === projectId && holder.taskId === taskId);
    if (!holdsSlot) return () => undefined;
    const hold: ColumnHolder = { projectId, taskId, sessionId: null };
    this.columnSlotHolds.add(hold);
    return () => {
      this.columnSlotHolds.delete(hold);
      this.drainQueue();
    };
  }

  /** A project's tasks holding a column slot or queued for one. */
  listColumnClaims(projectId: string): Set<string> {
    const claims = new Set<string>();
    for (const holder of this.listColumnHolders()) {
      if (holder.projectId === projectId) claims.add(holder.taskId);
    }
    for (const input of this.sessionQueue.entries) {
      if (input.projectId === projectId && !isColumnExempt(input)) claims.add(input.taskId);
    }
    return claims;
  }

  /**
   * Who holds a slot in whichever column they are in: running agents, spawns on
   * their way (a promotion's row still reads queued until the host answers), and
   * restarts keeping theirs. A waiting or idle agent holds it. A paused one has
   * no running row. Read from the registry, because the database's status is not
   * reliable: both startup paths record every session as running.
   */
  listColumnHolders(): ColumnHolder[] {
    const holders = new Map<string, ColumnHolder>();
    const add = (holder: ColumnHolder): void => {
      holders.set(`${holder.projectId}:${holder.taskId}`, holder);
    };
    for (const session of this.registry.values()) {
      if (session.status !== 'running' || isColumnExempt(session)) continue;
      add({ projectId: session.projectId, taskId: session.taskId, sessionId: session.id });
    }
    for (const [sessionId, inFlight] of this.spawnsInFlight) {
      if (!inFlight.cancelled && !inFlight.columnExempt) add({ projectId: inFlight.projectId, taskId: inFlight.taskId, sessionId });
    }
    for (const hold of this.columnSlotHolds) add(hold);
    return [...holders.values()];
  }

  /** Lightweight session counts without allocating mapped Session objects. */
  getSessionCounts(): { active: number; suspended: number; total: number } {
    return this.registry.getSessionCounts();
  }

  async spawn(input: SpawnSessionInput): Promise<Session> {
    if (isShuttingDown()) {
      // The caller handed this command over, so nothing else releases the
      // hold its build took (adapter-lifecycle.releaseCommandHold).
      if (input.id) releaseCommandHold(input.agentParser, input.cwd, input.id);
      throw new Error('Cannot spawn session during shutdown');
    }

    // Marked before the spawn, so a queued session keeps it through promotion.
    if (input.inputInAlternateScreen && input.id) this.inputInAlternateScreen.add(input.id);

    if (input.hiddenUntilAdopted) return this.spawnHidden(input);

    // A task's own spawn supersedes an agent launched hidden for it during its
    // setup script (a start that reached the task lock first once the script
    // ended). That agent ends the way every kill ends one, and has exited,
    // before this one starts in its folder; the sibling drain would otherwise
    // find its live PTY and kill it with no grace (pty-teardown-grace).
    if (this.hiddenUntilAdopted.size > 0 && input.taskId) await this.discardHiddenForTask(input.taskId);

    if (this.sessionQueue.shouldQueue(input)) {
      // Return a queued placeholder immediately (don't block the caller).
      // SessionQueue will promote it to a running PTY when a slot opens.
      const id = input.id ?? uuidv4();
      const inputWithId = { ...input, id };
      const session: ManagedSession = {
        id,
        taskId: input.taskId,
        projectId: input.projectId,
        pty: null,
        status: 'queued',
        shell: '',
        cwd: input.cwd,
        commandCwd: input.cwd,
        startedAt: new Date().toISOString(),
        exitCode: null,
        resuming: input.resuming ?? false,
        transient: input.transient ?? false,
        workflowId: input.workflowId ?? null,
        shellFor: input.shellFor ?? null,
        designAgentFor: input.designAgentFor ?? null,
        commandTerminalSlot: input.commandTerminalSlot ?? null,
        commandTerminalBranch: input.commandTerminalBranch ?? null,
        isolatedSwimlaneId: input.isolatedSwimlaneId,
        exitSequence: input.exitSequence ?? ['\x03'],
        agentParser: input.agentParser,
        permissionMode: input.permissionMode ?? null,
      };
      this.registry.set(id, session);
      this.sessionQueue.enqueue(inputWithId);
      this.emit('session-changed', id, toSession(session));
      return toSession(session);
    }

    // Reserve a slot so concurrent spawn() calls see the correct count. A shell
    // pane and a Design agent take no agent slot (`shouldQueue` exempts them), so
    // they reserve none.
    const reservesSlot = !takesNoAgentSlot(input);
    if (reservesSlot) this.spawningCount++;
    try {
      return await this.doSpawn(input);
    } catch (error) {
      if (error instanceof AgentStartRefusedError) {
        // No row keeps this id, so the row's removal never clears it.
        if (input.id) this.inputInAlternateScreen.delete(input.id);
        this.showRefusedStart(input, error.reason);
      }
      throw error;
    } finally {
      if (reservesSlot) this.spawningCount--;
      // Essential on failure path (doSpawn throws before onExit is registered).
      // On success path this is a no-op absorbed by the reentrancy guard -
      // the real promotion happens later in onExit when the PTY exits.
      this.sessionQueue.notifySlotFreed();
    }
  }

  /**
   * A direct start refused before it had a PTY. The caller raises the notice,
   * but a toast closes, so the card holds the reason too: a suspended row, which
   * is also what gives the task its Resume. A row the task already has takes the
   * reason instead, and a live one is left as it is, since the old agent kept
   * running through the refusal.
   */
  private showRefusedStart(input: SpawnSessionInput, reason: StartBlockedReason): void {
    if (input.transient) return;
    const placeholder = this.registerSuspendedPlaceholder({
      taskId: input.taskId,
      projectId: input.projectId,
      cwd: input.cwd,
      startBlockedReason: reason,
    });
    if (placeholder) return;
    const paused = this.registry.listByTaskId(input.taskId).find((row) => row.status === 'suspended');
    if (paused) this.markStartBlocked(paused.id, reason);
  }

  /**
   * A queued start refused before it had a PTY. A task's listener pauses it and
   * says why (`ipc/handlers/sessions.ts`). `emit` is false with no listener, and
   * a transient session has no task to pause.
   */
  private refuseQueuedStart(sessionId: string, error: AgentStartRefusedError): void {
    const session = this.registry.get(sessionId);
    if (!session) return;
    console.warn(`[SessionManager] Refused to start queued session ${sessionId.slice(0, 8)}: ${error.message}`);
    if (!session.transient && this.emit('agent-start-refused', sessionId, toSession(session), error)) return;
    this.retireRefusedStart(sessionId);
  }

  /**
   * Spawn a session hidden until adopted (`SpawnSessionInput.hiddenUntilAdopted`).
   * Never queued: an early launch exists only to save the queue-free start, so
   * with no slot free it is refused and the task's spawn starts the agent later
   * as usual. The id is hidden before the PTY exists, so not one of its events
   * reaches a listener. A spawn that fails leaves no hidden row behind.
   */
  private async spawnHidden(input: SpawnSessionInput): Promise<Session> {
    const id = input.id ?? uuidv4();
    if (this.sessionQueue.shouldQueue(input)) {
      releaseCommandHold(input.agentParser, input.cwd, id);
      // `spawn()` marked it before handing over; nothing else would clear it.
      this.inputInAlternateScreen.delete(id);
      throw new Error('No agent slot is free for an early launch');
    }
    this.hiddenUntilAdopted.add(id);
    this.spawningCount++;
    try {
      const session = await this.doSpawn({ ...input, id });
      if (session.status !== 'running' && this.registry.get(id)) {
        // A failed spawn's exited placeholder: nothing shows it, so it goes.
        this.remove(id);
      }
      return session;
    } catch (error) {
      // The launcher gets this error, not a handle, so nothing else will end a
      // row the spawn left: one whose PTY started (a failure after the host
      // ran it) ends here, still hidden, the way a discard ends it.
      const row = this.registry.get(id);
      if (row?.pty) {
        this.kill(id);
        const exited = this.awaitExit(id);
        this.remove(id);
        await exited;
      } else if (row) {
        this.remove(id);
      } else {
        this.hiddenUntilAdopted.delete(id);
      }
      this.inputInAlternateScreen.delete(id);
      throw error;
    } finally {
      this.spawningCount--;
      this.sessionQueue.notifySlotFreed();
    }
  }

  /**
   * End every session of `taskId` still hidden until adopted: the kill, the
   * exit wait taken while the row exists, the removal, then the wait. It stays
   * hidden throughout, so no listener learns of it, and its handle's own
   * discard later finds nothing left to end.
   */
  private async discardHiddenForTask(taskId: string): Promise<void> {
    const exits: Promise<void>[] = [];
    for (const session of this.registry.listByTaskId(taskId)) {
      if (!this.hiddenUntilAdopted.has(session.id)) continue;
      console.log(`[SessionManager] Ending the hidden early agent ${session.id.slice(0, 8)} of task ${taskId.slice(0, 8)}: the task's own spawn is starting`);
      this.kill(session.id);
      exits.push(this.awaitExit(session.id));
      this.remove(session.id);
    }
    await Promise.all(exits);
  }

  /**
   * Take back a session a host kept running while the app was closed (#913). The host's agent is rebound
   * to a PTY made here and registered as a session under its own id; nothing is started or typed. Null
   * when the host no longer holds it alive (it exited while nobody was attached), in which case nothing
   * changed and the caller settles the record. Rejects when the host cannot be asked or the registration
   * fails: the agent is untouched and the caller leaves the record for a later attempt.
   *
   * Two recovery passes can ask for one record, since a project's cold open and its host's first connection
   * overlap, and a later pass finds it still `running`. A session already held is the answer, and a take under
   * way is shared. A second take would drain the first as its sibling and release its files off the host.
   */
  adoptRemoteSession(input: RemoteSessionAdoption): Promise<Session | null> {
    const held = this.registry.get(input.id);
    if (held?.status === 'running') return Promise.resolve(toSession(held));
    const underWay = this.adoptionsInFlight.get(input.id);
    if (underWay) return underWay;
    const adoption = this.takeBackRemoteSession(input).finally(() => this.adoptionsInFlight.delete(input.id));
    this.adoptionsInFlight.set(input.id, adoption);
    return adoption;
  }

  private async takeBackRemoteSession({ runSoFar, modelSoFar, occupancySoFar, openingText, ...input }: RemoteSessionAdoption): Promise<Session | null> {
    const grid = input.restoredGrid ?? { cols: DEFAULT_PTY_COLS, rows: DEFAULT_PTY_ROWS };
    const adopted = await this.host.adoptRemoteSessions(input.remote.hostId, [{ sessionId: input.id, cols: grid.cols, rows: grid.rows }]);
    const pty = adopted.get(input.id);
    if (!pty) return null;
    try {
      const session = await this.doSpawn({ ...input, command: '', resuming: true, seedIdle: true }, { pty, openingText });
      if (runSoFar) this.telemetry.restoreRunTotals(session.id, runSoFar.toolBreakdown, runSoFar.compactionCount);
      if (modelSoFar) this.telemetry.seedModelIfUnreported(session.id, modelSoFar);
      if (occupancySoFar !== undefined) this.telemetry.seedOccupancyIfUnknown(session.id, occupancySoFar);
      this.markTakenBackAgentRunning(session.id);
      // The screen is already up. An idle agent writes nothing, so without this
      // the card sits at the record's seed (or 0%) until the next turn. A TUI
      // that still holds `Auto · 9.2%` is the live figure, and it also replaces
      // a seed that a previous `agent about` on this computer had polluted.
      this.seedUsageFromScreen(session.id, input.agentParser);
      return session;
    } catch (error) {
      // The agent keeps running; only this handle, which nothing will use, is dropped.
      this.host.forgetRemoteHandle(pty);
      throw error;
    }
  }

  /**
   * A taken-back agent is on screen the moment it is registered: it ran before the quit and is running
   * now. Nothing else says so. The launch overlay lifts on the agent's first output, the ready ceiling or
   * its start hook, and an idle agent writes none of them, so the terminal stayed on "Resuming agent..."
   * for as long as the agent had nothing to say (a Cursor task the user was not watching). The same
   * evidence keeps the launch reports from judging a session that never launched here as one whose agent
   * never started.
   */
  private markTakenBackAgentRunning(sessionId: string): void {
    const session = this.registry.get(sessionId);
    if (!session) return;
    session.agentStartObservedAt ??= Date.now();
    this.markAgentReady(sessionId);
  }

  /**
   * Read occupancy and the live model from the screen the host is already
   * showing. Fire-and-forget: a missed read leaves the record's seed, and the
   * agent's next paint fills in. `settle` is false because nothing is resizing.
   */
  private seedUsageFromScreen(sessionId: string, parser: SpawnSessionInput['agentParser'] | undefined): void {
    if (!parser?.usageFromOutput) return;
    void this.host.getScrollback(sessionId, false).then((screen) => {
      if (!this.registry.has(sessionId)) return;
      const usage = parser.usageFromOutput?.(screen ?? '');
      if (usage) this.telemetry.setSessionUsage(sessionId, usage);
      // report-ok: a missed read leaves the record's seed on the card, and the agent's
      // next paint fills the figure in.
    }).catch(() => undefined);
  }

  private async doSpawn(input: SpawnSessionInput, rejoin?: RejoinSpawn): Promise<Session> {
    // The id is fixed here rather than in the spawn flow, so a teardown that
    // lands before the host answers can find this spawn by it.
    const id = input.id ?? uuidv4();
    let markSettled: () => void = () => undefined;
    const inFlight: InFlightSpawn = {
      taskId: input.taskId,
      projectId: input.projectId,
      columnExempt: isColumnExempt(input),
      cancelled: false,
      abandonedPtyExit: null,
      settled: new Promise<void>((resolve) => { markSettled = resolve; }),
    };
    this.spawnsInFlight.set(id, inFlight);
    const settle = (): void => {
      if (this.spawnsInFlight.get(id) === inFlight) this.spawnsInFlight.delete(id);
      markSettled();
    };
    try {
      const session = await this.performTrackedSpawn({ ...input, id }, rejoin);
      // A failed spawn's row is exited with no PTY, so no exit will release
      // the hold its command took (adapter-lifecycle.releaseCommandHold).
      if (session.status === 'exited') releaseCommandHold(input.agentParser, input.cwd, id);
      // A new PTY is a grid nothing has laid out yet, and only a focus or
      // mount change ever re-ran the park decision. Run it now, so a PTY that
      // comes up unheld while a phone streams its id is parked after the usual
      // debounce (a surface that opens the session inside it cancels the
      // park, as on any switch).
      if (session.status === 'running') this.reconsiderRestingGrid(id);
      // A rejoined agent is long past its launch: no overlay to lift, no first output to wait for.
      // A shell pane runs no agent: there is no launch to watch.
      if (session.status === 'running' && !rejoin && !isShellPaneSession(input)) {
        const spawned = this.registry.get(id);
        if (spawned) logLaunchStep(spawned, 'spawned');
        this.armAgentReadyCeiling(id);
        this.armUnjudgedLaunchCheck(id);
        this.armLaunchStartBound(id);
        this.armUnrunLineLook(id);
      }
      if (session.status === 'running' && input.resuming && !input.transient && !rejoin) {
        this.announceResumed(id, input.agentSessionId ?? null, input.resumedBy ?? 'user');
      }
      return session;
    } catch (error) {
      // A spawn that never became a session (a teardown overtook it, the quit
      // began, the host failed) has nothing else to release its command's
      // hold. From the input: a cancelled spawn registered no row to release
      // from. A failure after the PTY's row was registered leaves an agent
      // running, and stripping its folder's file would pull its hooks or MCP
      // entry from under it, so that row keeps the hold for its exit to end.
      if (!this.registry.get(id)?.pty) releaseCommandHold(input.agentParser, input.cwd, id);
      throw error;
    } finally {
      // An abandoned spawn settles once the PTY the host started has exited;
      // until then it is still in flight for a teardown waiting on it.
      if (inFlight.abandonedPtyExit) void inFlight.abandonedPtyExit.then(settle);
      else settle();
    }
  }

  /**
   * Say that a task session resumed a conversation. Guarded as the turn end's
   * emit is: a listener that throws must not fail the spawn that already ran.
   * The conversation's id is the one the resume named until the session
   * reports its own.
   */
  private announceResumed(sessionId: string, resumedAgentSessionId: string | null, resumedBy: SessionResumer): void {
    const session = this.registry.get(sessionId);
    if (!session) return;
    const payload: SessionResumedPayload = {
      sessionId,
      taskId: session.taskId,
      projectId: session.projectId,
      agentSessionId: session.agentSessionId ?? resumedAgentSessionId,
      isolatedSwimlaneId: session.isolatedSwimlaneId ?? null,
      workSerial: this.telemetry.getWorkSerial(sessionId) ?? 0,
      resumedBy,
    };
    try {
      this.emit('session-resumed', payload);
    } catch (error) {
      // A listener that throws stops the ones after it, so the resume's
      // follow-ups (its catch-up turn end, its held messages) never run.
      sessionManagerReporter.report(error, { tags: { stage: 'session_resumed_listener' } });
      console.error(`[SESSION] session-resumed listener threw for ${sessionId.slice(0, 8)}:`, error);
    }
  }

  private performTrackedSpawn(input: SpawnSessionInput, rejoin?: RejoinSpawn): Promise<Session> {
    return performSpawn(input, {
      registry: this.registry,
      host: this.host,
      telemetry: this.telemetry,
      sessionIdManager: this.sessionIdManager,
      sessionFiles: this.sessionFiles,
      statusFileReader: this.statusFileReader,
      sessionHistoryReader: this.sessionHistoryReader,
      sessionQueue: this.sessionQueue,
      firstOutputTracker: this.firstOutputTracker,
      // Called only where the host was just handed a fresh buffer (a spawn and a failed spawn), so it also
      // resets the mirrors of that buffer's modes. A caller that only records a width change would wipe them.
      setBufferCols: (sessionId, cols) => {
        this.bufferCols.set(sessionId, cols);
        this.inAltScreen.delete(sessionId);
        this.bracketedPasteModes.delete(sessionId);
      },
      getShell: () => this.getShell(),
      takePendingResize: (sessionId) => {
        const dims = this.pendingResizes.get(sessionId);
        this.pendingResizes.delete(sessionId);
        return dims;
      },
      forgetSessionGrid: (sessionId) => {
        this.pendingResizes.delete(sessionId);
        this.lastDesktopDimensions.delete(sessionId);
        this.cancelRestingGridRestore(sessionId);
      },
      forgetTranscriptAnchors: (sessionId) => this.forgetTranscriptAnchors(sessionId),
      discardPendingResize: (sessionId) => {
        this.pendingResizes.delete(sessionId);
      },
      inheritedGrid: (predecessor) => this.successorGridFor(predecessor),
      restoredGrid: (grid) => this.vetRestoredGrid(grid),
      emit: (event, ...args) => this.emit(event, ...args),
      loadEarlierRuns: (sessionId) => this.loadEarlierRuns(sessionId),
      isSpawnCancelled: (sessionId) => this.spawnsInFlight.get(sessionId)?.cancelled === true,
      onSpawnAbandoned: (sessionId, ptyExited) => {
        const inFlight = this.spawnsInFlight.get(sessionId);
        if (inFlight) inFlight.abandonedPtyExit = ptyExited;
      },
      onLaunchEnded: (session, exit) => this.noteLaunchEnded(session, exit),
      onPtyExited: (sessionId) => {
        // An exit lifts the overlay on its own (the renderers read it), so the
        // backstop has nothing left to do, and must not mark a dead row.
        this.firstOutputTracker.disarmCeiling(sessionId);
        this.endCommandTerminalAfterPtyExit(sessionId);
        this.endShellPaneAfterPtyExit(sessionId);
      },
      ...(this.remoteSessionRelay ? { remoteSessions: this.remoteSessionRelay } : {}),
      ...(this.liveSpawnRefusalSettler ? { liveSpawnRefusal: this.liveSpawnRefusalSettler } : {}),
    }, rejoin);
  }

  /**
   * The grid a respawn's successor starts at, from the row it replaces. Every
   * board respawn mints a new id, so without this the successor spawned at
   * 120x30 and whatever showed the old session reshaped it mid-boot: the
   * surface's mount fit, or a streaming phone's resting-grid park, each a
   * resize plus two boot-time geometry re-asserts. Starting at the old grid
   * makes those a no-op.
   *
   * Only a predecessor that was live or suspended hands its grid on. A killed
   * one (`intentionalExit`, which only kill() sets, even on a row that was
   * already suspended) or a crashed one is an end, not a respawn, and kill
   * clears its stash for the same reason. That exclusion is in memory only: a
   * later resume of the same conversation can still restore the grid from its
   * session record (vetRestoredGrid), which is harmless and not worth chasing
   * through the database. A resize stashed while it was suspended is newer than
   * its last live grid, so it wins. A sub-floor grid is the bottom panel's strip: it
   * carries over only while a surface still holds the predecessor (and will
   * fit the successor to the same box), so a successor nothing shows never
   * starts in that letterbox.
   */
  private successorGridFor(predecessor: ManagedSession): { cols: number; rows: number } | undefined {
    if (predecessor.status !== 'running' && predecessor.status !== 'suspended') return undefined;
    if (predecessor.intentionalExit === true) return undefined;
    const grid = this.pendingResizes.get(predecessor.id) ?? predecessor.lastPtyGrid;
    if (!grid) return undefined;
    if (grid.rows < MOBILE_USABLE_MIN_ROWS && !this.isSessionHeld(predecessor.id)) return undefined;
    return { cols: grid.cols, rows: grid.rows };
  }

  /**
   * Vet a grid read back from a session record for a resume no in-memory row
   * speaks for (see SpawnSessionInput.restoredGrid). It comes off disk, so it
   * must be a real grid; and since the old session is gone, nothing can still
   * be holding a strip-shaped one, so a sub-floor grid (the bottom panel's
   * strip) is dropped rather than starting the agent in that letterbox.
   */
  private vetRestoredGrid(grid: { cols: number; rows: number }): { cols: number; rows: number } | undefined {
    if (!Number.isFinite(grid.cols) || !Number.isFinite(grid.rows)) return undefined;
    const cols = Math.floor(grid.cols);
    const rows = Math.floor(grid.rows);
    if (cols < 2 || rows < MOBILE_USABLE_MIN_ROWS) return undefined;
    return { cols, rows };
  }

  /**
   * True when the session has a live PTY that `write()` will actually deliver
   * to (as opposed to a suspended/queued/exited session still in the registry
   * with a null pty, whose writes `write()` silently drops). Lets a caller
   * distinguish "delivered" from "dropped" instead of assuming existence means
   * writability.
   */
  isWritable(sessionId: string): boolean {
    // A session launched hidden waits for its task's opening prompt: nothing
    // may type into it first (a held-message flush, an MCP or phone send).
    if (this.hiddenUntilAdopted.has(sessionId)) return false;
    return !!this.registry.get(sessionId)?.pty;
  }

  /**
   * Enqueue bytes for the session's PTY.
   *
   * `origin` tells the prompt-draft ledger whether these bytes are something a
   * human typed. It defaults to `'system'` so an unmarked caller can never be
   * mistaken for user input; the human-facing entry points that come through
   * here (dictation, the mobile bridge's interactive terminal and
   * permission-prompt answers) pass `'user'` explicitly. A renderer's own
   * keystrokes reach the host on its port and are tagged `'user'` there.
   */
  write(sessionId: string, data: string, origin: WriteOrigin = 'system'): void {
    const session = this.registry.get(sessionId);
    if (!session?.pty || data.length === 0) return;
    // Into the PTY's write queue in the host, which a renderer's keystrokes
    // share: 4 KB chunks, a bracketed paste kept whole, FIFO across every
    // writer, so a key typed during a paste can never land inside it.
    if (origin === 'system') this.noteSentText(sessionId, data);
    this.host.post({ type: 'enqueueWrite', ptyId: session.pty.ptyId, data, origin, ...takeUnpostedQuotedIds(session) });
  }

  /**
   * Text Kangentic is about to type into a session whose agent has not reported
   * its id yet. The terminal echoes it, so an id quoted in it must not be read
   * back as the session's own (GitHub #392). `write()` calls this for its own
   * system text; a caller that types through `writeRaw` calls it with the whole
   * text first, since a piece can end inside an id. A person's keystrokes and
   * the slash commands they send are left out on purpose, because
   * `/resume <id>` names the conversation they do go to. An agent whose output
   * is never scanned for an id has nothing to note.
   */
  noteSentText(sessionId: string, text: string): void {
    const session = this.registry.get(sessionId);
    if (!session?.agentParser?.runtime?.sessionId?.fromOutput || this.telemetry.hasAgentSessionId(sessionId)) return;
    const known = new Set(session.quotedSessionIds);
    const added = quotedIdTokens(text, session.agentSessionId).filter((token) => !known.has(token));
    if (added.length === 0) return;
    session.quotedSessionIds = [...known, ...added];
    session.unpostedQuotedSessionIds = [...(session.unpostedQuotedSessionIds ?? []), ...added];
  }

  /**
   * Record that someone typed, pasted or sent something into this session
   * (`Session.hasUserInput`), once, and announce it on 'session-changed'. A
   * Command Terminal that is still unused is replaced in place when the user
   * resumes an earlier conversation from it. Content delivered by paste
   * (`TerminalSubmit.submitContent`: the phone, dictation, Browser Send) calls
   * this directly, since it reaches the PTY as raw writes. It passes
   * `messageSent`, which a key or a paste with no Enter does not: only a
   * message starts a Design agent's clock at once (`noteDesignAgentMessage`).
   */
  markUserInput(sessionId: string, options: { messageSent?: boolean } = {}): void {
    const session = this.registry.get(sessionId);
    if (!session) return;
    if (!session.hasUserInput) {
      session.hasUserInput = true;
      this.emit('session-changed', sessionId, toSession(session));
    }
    if (options.messageSent) {
      this.noteDesignAgentMessage(sessionId);
    } else if (session.designAgentFor && !this.telemetry.isActivityReadFromOutput(sessionId)) {
      // Not every message shows as unsent text first (history recall, a paste that ends in a
      // newline). Hooks report no echo, so after a key their next turn is a real one.
      session.designAgentMessaged = true;
    }
  }

  /** A message went to a Design agent, so its activity from here on is a turn (#1516). */
  private noteDesignAgentMessage(sessionId: string): void {
    const session = this.registry.get(sessionId);
    if (!session?.designAgentFor) return;
    session.designAgentMessaged = true;
    // It can already read as working, from its boot or the echo of the typing, and then no
    // commit follows to start the clock.
    const activity = this.telemetry.getSessionActivity(sessionId);
    if (activity) this.timeDesignAgentTurn(sessionId, activity);
  }

  /** Record whether a Design agent's start waits on a person (`Session.startStalled`), and announce a change. */
  setStartStalled(sessionId: string, stalled: boolean): void {
    const session = this.registry.get(sessionId);
    if (!session || Boolean(session.startStalled) === stalled) return;
    session.startStalled = stalled;
    this.emit('session-changed', sessionId, toSession(session));
  }

  /**
   * Time a Design agent's turn for its bar (#1516), and announce a change. Any commit to idle ends
   * it, so an interrupted or failed turn stops the count too, which 'transient-turn-ended' would
   * not. A prompt that waits on a person is the same turn. The start is kept here because the
   * engine moves its own at a plan approval. Before a message in this run, activity is the CLI
   * booting, or redrawing the conversation it resumed. For an agent read by its output, activity
   * over unsent text is the echo of the typing, so the clock waits for that text to be sent.
   */
  private timeDesignAgentTurn(sessionId: string, activity: ActivityState): void {
    const session = this.registry.get(sessionId);
    if (!session?.designAgentFor || session.status !== 'running') return;
    const startedAt = session.designAgentTurnStartedAt;
    if (isActive(activity) && !startedAt && session.designAgentMessaged) {
      if (this.promptDraftMirror.has(sessionId) && this.telemetry.isActivityReadFromOutput(sessionId)) return;
      session.designAgentTurnStartedAt = new Date().toISOString();
      session.designAgentLastTurnMs = null;
    // activity-state-ok: granular, only a commit to idle ends a turn, never a permission prompt.
    } else if (activity === 'idle' && startedAt) {
      session.designAgentTurnStartedAt = null;
      session.designAgentLastTurnMs = Math.max(0, Date.now() - Date.parse(startedAt));
    } else {
      return;
    }
    this.emit('session-changed', sessionId, toSession(session));
  }

  /**
   * Record that Kangentic typed a command into this session as keystrokes
   * (`ManagedSession.hasSystemSubmit`), once. Nothing is announced: the
   * renderer's replica does not carry it.
   */
  markSystemSubmit(sessionId: string): void {
    const session = this.registry.get(sessionId);
    if (!session || session.hasSystemSubmit) return;
    session.hasSystemSubmit = true;
  }

  /**
   * The live sessions spawned in `homeAccountId`'s home now run as `toAccountId` (task #1113): a
   * `/login` replaced the login there. Each one that changes is announced, so its context bar
   * draws the new account's limits. Their records keep the home they started in. Returns how many
   * sessions it changed.
   */
  repointAccount(homeAccountId: string, toAccountId: string): number {
    let changed = 0;
    for (const session of this.registry.values()) {
      if (session.homeAccountId !== homeAccountId || session.accountId === toAccountId) continue;
      if (session.status !== 'running' && session.status !== 'queued') continue;
      session.accountId = toAccountId;
      changed += 1;
      this.emit('session-changed', session.id, toSession(session));
    }
    return changed;
  }

  /** The account whose home a session was spawned in, or null for none (an agent with no accounts). */
  getSessionHomeAccountId(sessionId: string): string | null {
    return this.registry.get(sessionId)?.homeAccountId ?? null;
  }

  /**
   * Says where an account keeps its login: its folder, or null for one in the agent's own home.
   * Undefined for an account the resolver does not know. The account handlers set it, since the
   * accounts live there and a session row holds only the account's id.
   */
  setAccountHomeResolver(resolver: (accountId: string) => string | null | undefined): void {
    this.accountHomeResolver = resolver;
  }

  /** Note that `sessionId` captured `agentSessionId`, for the store checks of the other sessions. */
  private rememberClaimedAgentSessionId(agentSessionId: string, sessionId: string): void {
    this.claimedAgentSessionIds.delete(agentSessionId);
    this.claimedAgentSessionIds.set(agentSessionId, sessionId);
    while (this.claimedAgentSessionIds.size > CLAIMED_AGENT_SESSION_ID_LIMIT) {
      const oldest = this.claimedAgentSessionIds.keys().next().value;
      if (oldest === undefined) break;
      this.claimedAgentSessionIds.delete(oldest);
    }
  }

  /**
   * The agent session ids other sessions of this run hold or captured, for a store check about
   * `session`: a conversation with one of them is someone else's. Never this session's own: the
   * ids it captured and the one its row holds are left out, whoever else claims them.
   */
  private claimedSessionIdsBesides(session: ManagedSession): ReadonlySet<string> {
    const ownIds = new Set<string>();
    const othersIds: string[] = [];
    for (const [agentSessionId, claimingSessionId] of this.claimedAgentSessionIds) {
      if (claimingSessionId === session.id) ownIds.add(agentSessionId);
      else othersIds.push(agentSessionId);
    }
    if (session.agentSessionId) ownIds.add(session.agentSessionId);
    for (const other of this.registry.values()) {
      if (other.id !== session.id && other.agentSessionId) othersIds.push(other.agentSessionId);
    }
    return new Set(othersIds.filter((agentSessionId) => !ownIds.has(agentSessionId)));
  }

  /**
   * The home a session's CLI read its login from: an account's folder, or null for the agent's
   * own home (a session with no account ran there too). Undefined when it cannot be told.
   */
  private accountHomeOf(session: ManagedSession): string | null | undefined {
    if (!session.homeAccountId) return null;
    return this.accountHomeResolver?.(session.homeAccountId);
  }

  /** Put the reason a start failed on its row, for the card. A row already replaced is a no-op. */
  markStartBlocked(sessionId: string, reason: StartBlockedReason): void {
    const session = this.registry.get(sessionId);
    if (!session) return;
    session.startBlockedReason = reason;
    this.emit('session-changed', sessionId, toSession(session));
  }

  /**
   * A refused promotion, when no task can hold the failure:
   * nothing paused the row, so it is taken off `queued` here or it stays there.
   * A Command Terminal ends, and anything else exits as a failed spawn does.
   */
  retireRefusedStart(sessionId: string): void {
    const session = this.registry.get(sessionId);
    if (!session || session.status !== 'queued') return;
    if (isCommandTerminalSession(session)) {
      this.endCommandTerminalForAgentExit(sessionId, session, { immediate: true });
      return;
    }
    session.status = 'exited';
    session.exitCode = -1;
    this.emit('session-changed', sessionId, toSession(session));
    this.emit('exit', sessionId, -1);
  }

  /**
   * Resolve once the session's write queue has flushed all enqueued bytes
   * to the PTY. Used by callers that need to sequence follow-up keystrokes
   * after a large paste (e.g. the embedded browser pane sends payload ->
   * await drain -> Escape -> Enter so the submit keystrokes don't race the
   * chunked drain loop and split the paste mid-stream).
   * Resolves immediately when the session has no live PTY, and when the host
   * cannot answer (its PTYs, queue included, went with it).
   */
  drain(sessionId: string): Promise<void> {
    const pty = this.registry.get(sessionId)?.pty;
    if (!pty) return Promise.resolve();
    // report-ok: a host that cannot answer took its PTYs, write queues included, with
    // it, so there is nothing left to drain and the caller goes on.
    return this.host.drainWrites(pty.ptyId).then(() => undefined, () => undefined);
  }

  /**
   * Text the user has typed into this session's prompt and not yet sent, or
   * null when the prompt looks empty, from main's mirror of the host's ledger.
   * The mirror trails a keystroke by the host's `promptDraft` event, so it
   * suits the pause checks, which ask again on their next sweep. Keystroke
   * injection reads `readPendingDraft` instead.
   */
  getPendingDraft(sessionId: string): string | null {
    return this.promptDraftMirror.get(sessionId) ?? null;
  }

  /**
   * When a person last typed into this session (epoch ms), or null, from the
   * host's `userInput` reports: at most ten seconds behind a keystroke, and
   * never moved by a write Kangentic makes. Workflow recovery reads it as the
   * user being there, where a terminal merely on screen is not.
   */
  getLastUserInputAt(sessionId: string): number | null {
    return this.lastUserInputAt.get(sessionId) ?? null;
  }

  /**
   * The draft as the host's ledger holds it now, for keystroke injection, which
   * decides from it whether to clear the prompt and reports what it discarded.
   * A renderer's keystrokes reach the host on its port, ahead of this request,
   * so a key typed just before an injection is counted. Falls back to the
   * mirror when there is no live PTY or the host cannot answer.
   */
  readPendingDraft(sessionId: string): Promise<string | null> {
    if (!this.registry.get(sessionId)?.pty) return Promise.resolve(this.getPendingDraft(sessionId));
    return this.host.getPromptDraft(sessionId).then(
      (draft) => draft,
      // report-ok: the host could not answer (down or restarting), and main's mirror
      // of the draft is the documented fallback. It trails by one promptDraft event.
      () => this.getPendingDraft(sessionId),
    );
  }

  /**
   * Write `data` to the session's PTY in a single, un-chunked `pty.write`
   * call. This BYPASSES the per-session FIFO write queue and the 4KB
   * chunking that the queue enforces.
   *
   * Use this only when atomicity matters more than backpressure-friendly
   * chunking, e.g. for the bracketed-paste-and-submit packet
   * (`\e[200~ ... \e[201~\r`) where chunking can split the close marker
   * and the trailing Enter across separate kernel reads, causing the TUI
   * to see them as racing events. Empirically reproduced via
   * `scripts/paste-harness.js` `split-cr`: 4/5 success vs `combined-cr`
   * 10/10 success.
   *
   * Caller responsibility: await `drain(sessionId)` first if the queue
   * may have pending bytes; otherwise `writeRaw` can interleave with
   * still-draining chunks.
   */
  writeRaw(sessionId: string, data: string): void {
    const session = this.registry.get(sessionId);
    if (!session?.pty || data.length === 0) return;
    if (session.unpostedQuotedSessionIds?.length) {
      this.host.post({ type: 'write', ptyId: session.pty.ptyId, data, ...takeUnpostedQuotedIds(session) });
      return;
    }
    session.pty.write(data);
  }

  resize(
    sessionId: string,
    cols: number,
    rows: number,
    // 'spawn' is excluded: the spawn grid is announced by performSpawn's own
    // pty-resize emit, never passed through resize(). Deriving from the shared
    // type keeps the two unions linked when PtyResizeOrigin grows.
    origin: Exclude<PtyResizeOrigin, 'spawn'> = 'desktop',
  ): SessionResizeResult {
    const session = this.registry.get(sessionId);

    // Guard against NaN/Infinity from layout edge cases (e.g. getComputedStyle
    // returning "" during unmount, yielding parseInt -> NaN)
    if (!Number.isFinite(cols) || !Number.isFinite(rows)) {
      traceTerminal(sessionId, 'resize-invalid', { origin, cols, rows });
      return { colsChanged: false };
    }

    // Clamp to valid dimensions (node-pty throws on 0 or negative)
    const clampedCols = Math.max(2, Math.floor(cols));
    const clampedRows = Math.max(1, Math.floor(rows));

    // A queued or suspended session stashes the dims instead of reshaping. A
    // resize can beat the auto-resume spawn (the renderer mounts and fits
    // before the main-process spawn lands), arrive while a session awaits
    // (re)spawn, or land in suspend's marked-but-alive window: suspend() sets
    // status BEFORE gracefulPtyShutdown resolves, so `session.pty` can still be
    // non-null for up to ~3s of teardown, and reshaping that dying PTY would
    // SIGWINCH a mid-exit agent and re-broadcast an echo that arms further
    // re-asserts on other mounted terminals. Stashing records the INTENT so
    // performSpawn spawns the respawned PTY at the real size, closing the
    // stale-geometry race at the source.
    if (session && (session.status === 'queued' || session.status === 'suspended')) {
      // The floor applies to the stash too: a sub-floor desktop fit landing
      // in the suspended window (mid-suspend, pre-respawn) would otherwise
      // respawn the PTY at the strip while a phone streams it, and pair the
      // seed's ptyDimensions with a frame serialized at the old grid. The
      // desktop's INTENT is still recorded below, exactly like the live
      // refusal.
      const subFloorForStreamingPhone =
        origin === 'desktop' &&
        clampedRows < MOBILE_USABLE_MIN_ROWS &&
        this.mobileTerminalProbe?.hasStreamSubscriber(sessionId) === true;
      // A phone's grid is never stashed. The one row a phone can resize here
      // is a suspended one still tearing down (a queued row has no PTY, so the
      // interactive-terminal verb refuses it), and its successor starts at
      // this stash (successorGridFor). An exit disarms the size guard without
      // restoring, so nothing would give that grid back.
      const stashed = origin !== 'mobile' && !subFloorForStreamingPhone;
      if (stashed) {
        this.pendingResizes.set(sessionId, { cols: clampedCols, rows: clampedRows });
      }
      if (origin === 'desktop') {
        this.lastDesktopDimensions.set(sessionId, { cols: clampedCols, rows: clampedRows });
      }
      traceTerminal(sessionId, 'resize-stash', {
        origin,
        cols: clampedCols,
        rows: clampedRows,
        status: session.status,
        stashed,
      });
      return { colsChanged: false };
    }

    if (!session?.pty) {
      // No session, or an exited/killed one. Never stash here - the session is
      // not coming back, and xterm never re-sends unchanged dims, so a
      // resurrected 120x30 would stick forever. Distinct trace event from
      // 'resize-stash' so the merged trace separates "nothing to resize" from
      // "deferred to the respawn".
      traceTerminal(sessionId, 'resize-ignored', {
        origin,
        cols: clampedCols,
        rows: clampedRows,
        status: session?.status ?? 'unknown',
      });
      return { colsChanged: false };
    }

    // Someone is sizing this session again, so the pending park is moot -
    // whatever fired the resize is either showing it or holding its grid.
    this.cancelRestingGridRestore(sessionId);

    if (origin === 'desktop') {
      // Only a REAL desktop resize may set the restore target. The park
      // resizes through this same method (it must - the buffer settle, the
      // activity suppression, and the pty-resize emit below all matter), and
      // recording ITS resting grid here is exactly the clobber that made a later
      // release-size "restore" a phone to the park instead of the desktop.
      this.lastDesktopDimensions.set(sessionId, { cols: clampedCols, rows: clampedRows });
    } else if (!this.lastDesktopDimensions.has(sessionId)) {
      // First mobile- or park-origin resize for a session the desktop never
      // resized: snapshot the current grid as the restore target before
      // changing it.
      this.lastDesktopDimensions.set(sessionId, { cols: session.pty.cols, rows: session.pty.rows });
    }

    if (
      origin === 'desktop' &&
      clampedRows < MOBILE_USABLE_MIN_ROWS &&
      this.mobileTerminalProbe?.hasStreamSubscriber(sessionId) === true
    ) {
      // A phone mirrors this grid 1:1 and cannot make a strip taller, so a
      // sub-floor grid renders a sliver of the phone screen with no way to
      // recover away from the desktop. The bottom terminal panel is the case
      // that hits this: its wide short strip (~306x14) grabs the grid
      // whenever it becomes the surviving surface (user decision 2026-08-02:
      // that view must never reach a phone). Refusing here leaves the panel
      // rendering the taller grid clipped - exactly what it already does
      // while a task detail owns the grid - and it self-heals: the next
      // panel-layout fit after the phone unsubscribes goes through, and the
      // restore target above already records what the desktop wanted. The
      // refusal happens BEFORE bufferManager.onResize so the headless
      // parser's grid never diverges from the real PTY. Desktops with no
      // streaming phone never take this branch.
      //
      // The cancel above assumed the resize would be honored; a REFUSED
      // resize must not eat a pending park, or a sub-floor session whose
      // rescue was mid-debounce would strand on the sliver. Re-running the
      // decision re-checks everything at fire time, so this is free when no
      // park is actually due.
      this.reconsiderRestingGrid(sessionId);
      traceTerminal(sessionId, 'resize-refused', {
        origin,
        cols: clampedCols,
        rows: clampedRows,
        ptyCols: session.pty.cols,
        ptyRows: session.pty.rows,
        reason: 'sub-floor-mobile-hold',
      });
      // `refused` tells the echo re-assert (the width-drift self-heal) that
      // main is deliberately holding this grid, so it stops immediately
      // instead of burning its retry budget against the floor. `held` names
      // the grid kept, so the refused terminal can conform to it (resize its
      // own grid to the PTY's and scale its font to fit) instead of showing
      // the taller frame clipped.
      return { colsChanged: false, refused: true, held: { cols: session.pty.cols, rows: session.pty.rows } };
    }

    // The host's buffer keeps its headless parser on the new grid and arms the
    // repaint settle; colsChanged reports against main's mirror of the width
    // that buffer last had, which only this method and the spawn change.
    const previousBufferCols = this.bufferCols.get(sessionId);
    const colsChanged = previousBufferCols !== undefined && clampedCols !== previousBufferCols;
    if (previousBufferCols !== undefined) this.bufferCols.set(sessionId, clampedCols);
    // This resize names the grid now, so a Reset repaint's restore has nothing to
    // put back. Below the refusals, because a refused resize leaves the short leg
    // for the restore to undo.
    this.cancelTerminalRepaintRestore(sessionId);
    this.host.post({ type: 'resizeBuffer', sessionId, cols: clampedCols, rows: clampedRows });
    if (clampedCols === session.pty.cols && clampedRows === session.pty.rows) {
      // The grid is not changing, so reshaping the PTY, suppressing activity
      // transitions, and emitting pty-resize would all be pure churn - the
      // emit especially: a task-detail remount re-sends its unchanged fit
      // (xterm only skips re-sending within one instance's lifetime), and
      // broadcasting it made every subscribed phone re-seed a byte-identical
      // frame over the relay (measured live 2026-08-02). The bookkeeping
      // above still ran: the park cancel and the desktop restore target
      // record INTENT, and the buffer manager saw the call so its
      // initial-resize-establishes-dimensions semantics hold.
      traceTerminal(sessionId, 'resize-noop', { origin, cols: clampedCols, rows: clampedRows });
      return { colsChanged };
    }
    try {
      session.pty.resize(clampedCols, clampedRows);
    } catch (error) {
      // report-ok: a resize on a PTY that has exited, whose exit path owns cleanup.
      // node-pty throws a plain Error once the child has exited but before
      // onExit has nulled session.pty (up to ~1s on Windows, where the exit
      // event waits on the conout flush). Same hazard the jiggle ladder in
      // reassertGeometryForBootingChild guards; the exit path owns the
      // cleanup, so record it and return instead of rejecting the renderer's
      // resize invoke.
      traceTerminal(sessionId, 'resize-failed', {
        origin,
        cols: clampedCols,
        rows: clampedRows,
        message: String(error),
      });
      return { colsChanged };
    }
    // What a respawn's successor will start at (successorGridFor). Not a
    // phone's grid: the size guard gives that back on release, but an exit
    // disarms the guard without restoring, so a successor that inherited a
    // phone-shaped grid would keep it with nothing to undo it.
    if (origin !== 'mobile') session.lastPtyGrid = { cols: clampedCols, rows: clampedRows };
    // A resize applied while the agent is still booting can be lost: ConPTY
    // only delivers a resize to a connected client, and in the spawn window
    // the child is still starting behind the shell (and, under WSL, two
    // interop hops). Arm the post-boot re-assert so the geometry is
    // re-delivered once the child demonstrably exists. The criterion is
    // "the stream has not entered the alt buffer yet", NOT the first-output
    // latch: pwsh 7.6's startup preamble carries the cursor-hide escape that
    // adapter first-output detectors match (src/main/shared/paths.ts,
    // buildSpawnClearPrelude), so on that shell the latch reads "agent up"
    // within tens of ms of spawn while the agent is seconds away - exactly
    // the window whose resize is lost (task #573's live recurrence,
    // 2026-08-30). No shell enters the alt buffer, so a pre-alt-screen
    // resize always arms.
    //
    // This reads the CURRENT alt-screen state, not a once-ever latch, so a
    // booted TUI that drops to the normal buffer (`\x1b[?1049l`, or an RIS
    // `\x1bc`) and is resized during that excursion re-arms too, and its
    // next re-entry jiggles a child that was never booting. Deliberate: the
    // cost is one redundant re-delivery of geometry the child already has,
    // and a running child absorbs it, so it is not worth a second piece of
    // sticky per-session state to suppress.
    //
    // An inline-mode session's mid-turn resize arms a flag no remaining
    // trigger consumes - a dormant boolean that dies with the session, not a
    // jiggle. Any origin arms - the loss is about timing, not who asked.
    const preTuiReady = this.inAltScreen.get(sessionId) !== true;
    if (preTuiReady) {
      session.resizeAppliedBeforeTuiReady = true;
    }
    traceTerminal(sessionId, 'resize-applied', {
      origin,
      cols: clampedCols,
      rows: clampedRows,
      preTuiReady,
    });
    // Mark resize time so the host's redraw filter can suppress idle->thinking
    // transitions during the redraw burst that follows.
    this.host.post({ type: 'markResized', sessionId });
    // The mobile bridge's seam onto grid changes, mirroring 'data-tap':
    // read-stream forwards this to subscribed phones as a terminal-resize
    // event so their renderer matches the grid before the repaint bytes land.
    // The IPC handler also forwards it to renderers (SESSION_PTY_RESIZED) so
    // the mounted owner xterm can detect and heal a width divergence; the
    // origin lets it leave phone- and park-held grids alone.
    this.emit('pty-resize', sessionId, clampedCols, clampedRows, origin);
    return { colsChanged };
  }

  /**
   * The grid the session's terminal bytes are currently laid out for: the
   * live PTY's dimensions, or for a queued/suspended session the stashed
   * pre-spawn resize, falling back to the spawn defaults. Null only when
   * the session does not exist.
   */
  getDimensions(sessionId: string): { cols: number; rows: number } | null {
    const session = this.registry.get(sessionId);
    if (!session) return null;
    if (session.pty) {
      // A Reset repaint's short leg is not the session's grid. A phone seeded from
      // this during the gap would keep it, since the restore leg broadcasts nothing.
      const rows = this.terminalRepaintRestores.get(sessionId)?.rows ?? session.pty.rows;
      return { cols: session.pty.cols, rows };
    }
    const pending = this.pendingResizes.get(sessionId);
    if (pending) return { ...pending };
    return { cols: DEFAULT_PTY_COLS, rows: DEFAULT_PTY_ROWS };
  }

  /**
   * The restore target for a phone-held grid: the last desktop-origin
   * dimensions (see lastDesktopDimensions). Null when nothing was recorded,
   * i.e. no resize of either origin has touched the session.
   */
  getLastDesktopDimensions(sessionId: string): { cols: number; rows: number } | null {
    const dims = this.lastDesktopDimensions.get(sessionId);
    return dims ? { ...dims } : null;
  }

  /**
   * Fully remove a session from all internal maps: kill the PTY, clean up
   * session files, and delete from sessions/usage/activity caches.
   * Used during project deletion to prevent cross-project bleed.
   */
  remove(sessionId: string): void {
    // kill() may emit 'exit' events that depend on the session still being
    // in the map (the exit handler looks up the session by ID). Delete AFTER.
    const session = this.registry.get(sessionId);
    this.sessionIdManager.removeSession(sessionId);
    if (session) disposeAdapterAttachment(session);
    this.kill(sessionId);
    // Full cleanup including file deletion - the session is not coming back.
    this.sessionFiles.detachAndDelete(sessionId);
    // Announce the removal as its OWN fact, before the row disappears, so the
    // payload still carries taskId / projectId.
    //
    // kill() nulls session.pty synchronously but never touches status for a
    // PTY-backed session (a young session's real exit can still be up to
    // KILL_GRACE_MS away), and the renderer's SESSION_EXIT handler
    // deliberately ignores an intentional exit (App.tsx) so it never
    // self-corrects. Without a push a caller that reaches remove() before the
    // natural 'exit' - or a syncSessions() that lands mid-grace - leaves the
    // renderer holding a 'running' row for a session that no longer exists
    // anywhere in main: the board keeps painting a spinner and the bottom
    // panel keeps a tab for an agent that is gone.
    //
    // This used to be a 'session-changed' emit carrying a forced 'exited'
    // status. That channel's only renderer handler is an UPSERT, so for a task
    // moved to To Do (whose rows the renderer evicts optimistically the moment
    // the move starts) the removal announcement re-inserted an exited row for
    // a PTY, worktree, and session directory that no longer existed, and its
    // usage entry filled a context bar under a black terminal (#661). A
    // removal and a status change cannot share one channel: the renderer
    // drops this id, and every per-session map entry keyed on it, on
    // 'session-removed' (SESSION_REMOVED). Covers the awaited-exit case and
    // the direct-remove case (project deletion, SESSION_RESET) alike.
    if (session) {
      this.emit('session-removed', sessionId, toSession(session));
    }
    this.registry.delete(sessionId);
    // A PTY still ending on an SSH host keeps its session there until its exit lands (session-spawn-flow.ts posts the
    // removal then). Removed now, an older host program forgets the entry that keeps a second agent off the task while
    // this one still runs (Sentry DESKTOP-6M). A quit before that exit never posts the removal, and
    // the host's program then keeps the ended session's ledger entry and ring until it restarts.
    const removeAtExit = session !== undefined && this.host.hasLiveRemotePty(sessionId);
    if (removeAtExit) session.removeFromHostAtExit = true;
    this.clearSessionCaches(sessionId, { keepOnHost: removeAtExit });
    // After the removal's own emits, which a hidden session keeps to itself.
    // A running row's exit is still on its way (kill() above nulled its PTY;
    // the exit stamps the status), so the id stays hidden until that exit lands
    // (`emit`): the exit, and every event its handler sends, reaches
    // `awaitExit` alone, and no listener reports a session nobody was told of.
    if (session?.status !== 'running') this.hiddenUntilAdopted.delete(sessionId);
  }

  /**
   * Drop what the auxiliary modules hold for a session id once its registry
   * row is gone: buffer, transcript, telemetry, first-output latch, and resize
   * bookkeeping. The tail shared by `remove()` and the exited-row eviction in
   * `registerSuspendedPlaceholder`, which differ only in what happens to the
   * PTY and the on-disk session files before this runs.
   */
  private clearSessionCaches(sessionId: string, options: { keepOnHost?: boolean } = {}): void {
    // The host drops the ring, the transcript (flushing what is pending), its
    // first-output latch and the redraw filter's state.
    if (options.keepOnHost !== true) this.host.post({ type: 'removeSession', sessionId });
    this.telemetry.removeSession(sessionId);
    this.firstOutputTracker.removeSession(sessionId);
    this.inAltScreen.delete(sessionId);
    this.bracketedPasteModes.delete(sessionId);
    this.inputInAlternateScreen.delete(sessionId);
    this.tookPrompt.delete(sessionId);
    this.bufferCols.delete(sessionId);
    this.forgetTranscriptAnchors(sessionId);
    this.cancelAgentEndSettle(sessionId);
  }

  /**
   * Every shell pane an owner has, in any status (#1302). A Command Terminal's
   * slot names a terminal only within its project, so that owner needs the
   * project; a task id is unique on its own.
   */
  listShellPanes(owner: ShellPaneOwner, projectId?: string): ManagedSession[] {
    const shells: ManagedSession[] = [];
    for (const session of this.registry.values()) {
      if (!session.shellFor || !shellPaneOwnerMatches(session.shellFor, owner)) continue;
      if (projectId !== undefined && session.projectId !== projectId) continue;
      shells.push(session);
    }
    return shells;
  }

  /** Every shell pane a task owns, in any status (#1302). */
  listShellPanesOfTask(taskId: string): ManagedSession[] {
    return this.listShellPanes({ kind: 'task', taskId });
  }

  /** The live shell pane of an owner in a project, if one runs (#1302). */
  findLiveShellPane(projectId: string, owner: ShellPaneOwner): Session | undefined {
    const live = findLiveShellPaneSession([...this.registry.values()], projectId, owner);
    return live ? toSession(live) : undefined;
  }

  /**
   * End a shell pane: killed at once (it runs no agent, so there is no exit to
   * wait out), its exit awaited, and its row removed, which pushes
   * `session-removed` and closes its pane. Resolves once the PTY has exited.
   */
  endShellPane(sessionId: string): Promise<void> {
    const session = this.registry.get(sessionId);
    if (!session || !isShellPaneSession(session)) return Promise.resolve();
    const exited = this.awaitRowExit(sessionId);
    this.remove(sessionId);
    return exited;
  }

  /**
   * Kill every PTY session belonging to a task, regardless of whether the
   * task's session_id field has been written to the DB yet. This handles
   * the race where a concurrent handleTaskMove spawned a session but
   * hasn't updated the task record.
   *
   * Every row, not the first match: while a respawn is queued the task
   * transiently holds `[suspended, queued]`, and a first-match kill left the
   * queued row to be promoted into a task the caller had just torn down.
   */
  killByTaskId(taskId: string): void {
    // A spawn for the task still in flight has no row yet; it is cancelled too.
    this.cancelTaskSpawnsInFlight(taskId);
    for (const session of this.registry.listByTaskId(taskId)) this.kill(session.id);
  }

  /**
   * Fully remove every PTY session belonging to a task from all internal
   * maps. Like killByTaskId but also cleans up caches and session files.
   *
   * The removal itself is synchronous. The promise resolves once every spawn
   * for the task that was still in flight has settled, and every row it
   * removed has exited: one the host had started holds the working directory
   * until its PTY exits, and it had no row for a kill-and-awaitExit to wait
   * on. A caller about to remove that directory awaits it; one that is not can
   * ignore it. It never rejects (each wait is bounded by a safety timeout).
   */
  removeByTaskId(taskId: string, options: { keepShellPanes?: boolean } = {}): Promise<void> {
    this.cancelTaskSpawnsInFlight(taskId);
    this.stoppedTasks.delete(taskId);
    // Each row's exit, captured while the row still exists (an exit wait made
    // after the remove finds no row and resolves at once): a young session's
    // kill waits out its exit-sequence grace, and its PTY holds the working
    // directory until then (.claude/rules/pty-teardown-grace.md).
    const rowExits: Promise<void>[] = [];
    for (const session of this.registry.listByTaskId(taskId)) {
      rowExits.push(this.awaitRowExit(session.id));
      this.remove(session.id);
    }
    // The task's shell pane registers under its own id, so it is found by its
    // owner. It ends here by default, because most callers end the task's
    // working folder too (a To Do move removes the worktree, a delete removes
    // the task) and a live shell would hold that folder open. A caller that
    // clears only the agent (a reset, a move's rollback, a To Do move of a task
    // with no worktree) keeps it running (#1302).
    const shells = options.keepShellPanes ? [] : this.listShellPanesOfTask(taskId);
    for (const shell of shells) {
      rowExits.push(this.awaitRowExit(shell.id));
      this.remove(shell.id);
    }
    // Read after the loop, and cancelled again: each remove frees a slot, and
    // the queue can start a promotion of this task's next row inside it. A
    // cancelled spawn stays tracked until it settles, so none is missed.
    this.cancelTaskSpawnsInFlight(taskId);
    const inFlightForTask = [...this.spawnsInFlight.values()].filter((inFlight) => inFlight.taskId === taskId);
    return Promise.all([this.awaitSpawnsSettled(inFlightForTask), ...rowExits]).then(() => undefined);
  }

  /**
   * Announce a session a caller ended with `kill()` + `awaitExit()` and is
   * KEEPING in the registry (no `remove()`, no `suspend()`): re-emit the row
   * on 'session-changed' with its resolved status. The PTY's natural exit
   * emits only 'exit', which the renderer ignores for an intentional end (it
   * cannot tell a suspend from a hard end without racing the suspended status
   * push), so without this the renderer's replica stays at 'running' for a
   * session main knows is finished: the card keeps its spinner and the bottom
   * panel its tab. `remove()` and `suspend()` announce themselves, and
   * `retireAgentlessSession` does the same inline; the cleanup_worktree
   * transition action is the caller here. Every kill site is classified by
   * `tests/unit/session-kill-followup.test.ts`. See
   * .claude/rules/session-replica-contract.md.
   */
  announceSessionEnded(sessionId: string): void {
    const session = this.registry.get(sessionId);
    if (!session) return;
    if (session.status === 'running' || session.status === 'queued') {
      // awaitExit resolved without onExit stamping the row (its safety
      // timeout, or a PTY-less row): the session is ended either way.
      session.status = 'exited';
      if (session.exitCode === null) session.exitCode = -1;
    }
    this.emit('session-changed', sessionId, toSession(session));
  }

  /**
   * End a Command Terminal for good: the desktop's Stop, a phone's
   * `command-terminal` stop, and the agent-absence sweep finding its agent gone
   * (C2) all come through here. Refuses a task session, which this path must
   * never tear down.
   *
   * kill, capture the exit, THEN remove: awaitExit resolves at once for a row
   * that is gone, and a young session's kill waits out its exit-sequence grace
   * (see kill()). The call returns now, so a window closes at once; only the
   * session directory's delete waits for the shell, so a still-exiting agent's
   * SessionEnd hook writes into a directory that exists. The PTY's exit still
   * reaches the captured wait after the remove, so the delete follows the exit
   * (awaitExit's 10 s safety timeout bounds a PTY that never reports one).
   * `remove()` emits `session-removed`, which is how the renderer closes the
   * terminal's window and a subscribed phone gets `session-ended`.
   *
   * `remove()` deletes a session's files itself (SessionFileManager's
   * `detachAndDelete`), so the files are detached first, keeping them on disk:
   * that leaves the delete below as the only one. It also covers a Stop that
   * lands mid-suspend, whose paths the suspend already detached.
   *
   * `immediate` skips the exit-sequence grace for a caller that knows the agent
   * is already gone (the sweep), where the sequence would only reach a shell.
   */
  endCommandTerminal(sessionId: string, options?: { immediate?: boolean; respawn?: boolean }): 'ended' | 'not-found' | 'not-command-terminal' {
    const session = this.registry.get(sessionId);
    if (!session) return 'not-found';
    // A workflow's own agent is transient too, but no Command Terminal: it is
    // ended through its workflow (`endWorkflowAgent`), never by a terminal Stop.
    if (!isCommandTerminalSession(session)) return 'not-command-terminal';
    // Main starts it again in its slot (a move to another account): the
    // removal's snapshot says so, for the window and the leftover reaper.
    // Written on every end, so a mark a throwing kill left behind never
    // reaches a later, final end.
    session.commandTerminalRespawn = options?.respawn === true;
    const sessionDirectory = commandTerminalSessionDirectory(session);
    this.kill(sessionId, options);
    const sessionExited = this.awaitExit(sessionId);
    this.sessionFiles.detachPreservingFiles(sessionId);
    this.remove(sessionId);
    void sessionExited.then(() => removeCommandTerminalDirectory(sessionDirectory));
    return 'ended';
  }

  /**
   * A Command Terminal whose PTY exited on its own (a crash, a shell that
   * ended, the pty host lost) ends too: its row and directory go, its window
   * closes, and its slot frees, so a transient row exists exactly while its
   * PTY runs. Called by the spawn flow AFTER the PTY's 'exit' has been
   * emitted, so every exit listener (the crash push, a phone's
   * `session-ended`, the renderer's status patch) has already read the row.
   *
   * A suspend ends it the same way: a Command Terminal has no session record
   * to resume in place (its conversation is offered back from the panel's
   * Earlier list, as a new terminal), so a suspended row would only hold its
   * slot and a window on a dead PTY. No automatic path suspends one: the idle sweep skips it
   * (`isIdleTimeoutExempt`), and a project relocate kills it. This is the
   * backstop for a suspend that reaches one anyway.
   *
   * Skipped during quit: `killAll()` exits every terminal, and its bounded
   * drain (synchronous-shutdown.md) is no place for removals and broadcasts.
   * A row a Stop already removed is not found and costs nothing.
   *
   * A workflow's own agent keeps its row, as a task's agent does: its Pause is
   * a suspend, and the Workflows pane shows the paused agent from that row
   * until the user resumes it.
   */
  private endCommandTerminalAfterPtyExit(sessionId: string): void {
    if (isShuttingDown()) return;
    const session = this.registry.get(sessionId);
    if (!session || !isCommandTerminalSession(session)) return;
    const sessionDirectory = commandTerminalSessionDirectory(session);
    this.remove(sessionId);
    void removeCommandTerminalDirectory(sessionDirectory);
  }

  /**
   * A shell pane (#1302) ends with its PTY: `exit`, a kill, or a crash. Nothing
   * resumes a shell, so its row goes at once and the `session-removed` push
   * closes its pane; the next Show starts a new shell. Skipped during quit, as
   * above.
   */
  private endShellPaneAfterPtyExit(sessionId: string): void {
    if (isShuttingDown()) return;
    const session = this.registry.get(sessionId);
    if (!session || !isShellPaneSession(session)) return;
    this.remove(sessionId);
  }

  /**
   * Whether the activity engine hears this session's PTY signals: every
   * registered session but a shell pane, which runs no agent and so is never
   * thinking or idle (its spawn skips `initSession` too).
   */
  private tracksActivity(sessionId: string): boolean {
    const session = this.registry.get(sessionId);
    return session !== undefined && !isShellPaneSession(session);
  }

  /**
   * Every process as pid, parent pid and name, from the pty host's table
   * (Toolhelp on Windows, `ps` on POSIX); no process is opened. [] when the
   * host cannot answer, which a caller must read as "no table", never as
   * "nothing is running".
   */
  async listProcesses(): Promise<HostProcessInfo[]> {
    try {
      return await this.host.listProcesses();
    } catch {
      // report-ok: the host did not answer or is restarting. [] is the documented
      // answer for no table, which a caller reads as unknown.
      return [];
    }
  }

  /**
   * Kill what the given tasks left running: every process carrying a task's
   * `KANGENTIC_TASK_ID` tag and working inside that task's project or worktree
   * (see `process-tag/reap-plan.ts` for what is spared: shared processes,
   * visible apps, tmux servers). The pty host scans and kills, and protects
   * this process's own tree and every PTY it still holds. The same reap also
   * runs inside a WSL distro: the configured shell's, when it is WSL, and each
   * of `wslDistros`, the distros the tasks' CLIs ran in.
   *
   * Call it only after every session of these tasks has exited. With `stop`
   * false (the user turned stopping off) nothing is killed and the report
   * lists what is still running. Returns what the user is told: the processes
   * stopped, not stopped, and left running, each under a short label. Never
   * throws.
   *
   * A host reap that runs past its budget returns nothing here, but the host
   * still finishes it and may kill. `onLateEntries` gets that reap's entries
   * when its answer arrives, so the kills still reach a report.
   *
   * `onIncomplete` is called once when the reap did not finish: the host
   * reap's answer, after its one retry, still carried a failure, none came in
   * time, or an in-distro WSL reap failed. A caller that nothing else reaps for
   * later (a Command Terminal) runs it again then.
   */
  async reapTaskProcesses(
    projectPath: string | null,
    tasks: ReadonlyArray<{ id: string; worktreePath: string | null }>,
    options: {
      stop: boolean;
      onLateEntries?: (entries: LeftoverProcessEntry[]) => void;
      onIncomplete?: () => void;
      /** Distros the tasks' sessions ran a CLI in, from their `cli_target`. */
      wslDistros?: readonly string[];
      /** Who reaps, sent as a `caller` tag on a failure report. */
      caller: TaskReapCaller;
      /** The caller reaps again later, and a failure report waits for that reap. */
      reportHold?: TaskReapReportHold;
    },
  ): Promise<LeftoverProcessEntry[]> {
    const validTasks = tasks.filter((task) => isValidTaskTagValue(task.id));
    if (validTasks.length === 0) return [];
    await this.awaitTaskExits(validTasks.map((task) => task.id));
    const killedPids: number[] = [];
    const entries: LeftoverProcessEntry[] = [];
    // A task with no usable directory can have nothing killed or reported, so
    // it costs no scan of every process's environment.
    const reapTasks = (await Promise.all(validTasks.map(async (task) => ({
      taskId: task.id,
      directories: await resolveTaskDirectories(projectPath, task.worktreePath),
      // report-ok: a worktree folder that is already gone has no real path, and its
      // stored form is used.
      worktreePath: task.worktreePath ? await fsPromises.realpath(task.worktreePath).catch(() => task.worktreePath) : null,
    })))).filter((task) => task.directories.length > 0);
    if (reapTasks.length === 0) return [];
    const route: TaskReapReportRoute = { caller: options.caller, hold: options.reportHold ?? null };
    const hostReap = await this.requestHostReap(
      { tasks: reapTasks, mainPid: process.pid, stop: options.stop },
      true,
      options.onLateEntries,
      route,
    );
    killedPids.push(...hostReap.killedPids);
    entries.push(...hostReap.entries);
    let incomplete = false;
    const noteIncomplete = (): void => {
      if (incomplete) return;
      incomplete = true;
      options.onIncomplete?.();
    };
    if (hostReap.failed) noteIncomplete();
    // The distro's reap kills and reports nothing back by name, so it runs only
    // while stopping is on. A CLI path into a distro gives its session a WSL
    // shell of its own whatever shell is configured, so the reap runs in each
    // distro a task's CLI ran in as well as in the configured shell's.
    if (process.platform === 'win32' && options.stop) {
      // report-ok: getDefaultShell falls back to a fixed shell and does not reject, so
      // this only keeps the reap from throwing. No shell names no distro of its own.
      const shellSpec = parseWslShellSpec(await this.getShell().catch(() => ''));
      for (const wslSpec of wslReapSpecs(shellSpec, options.wslDistros ?? [])) {
        killedPids.push(...await this.reapInDistro(wslSpec, reapTasks, noteIncomplete, route));
      }
    }
    if (killedPids.length > 0) {
      console.log(`[TASK-REAP] killed ${killedPids.length} leftover process(es) for ${validTasks.length} task(s): ${killedPids.join(', ')}`);
    }
    return entries;
  }

  /**
   * One host reap request, its mark taken as it goes out, so a tool that ran out
   * of time can ask whether the OS stopped running the pty host meanwhile. A
   * timeout in pass `first` (`settleTaskReapFailure`) runs the reap once more as a
   * new request with its own batch budget, whatever the gap: nothing was
   * signalled, so a second request is safe, and a Command Terminal's leftovers
   * are otherwise reaped again only a minute later (Sentry DESKTOP-71).
   * `mayRetry` is false only for that second request, so a chain retries once at
   * most, whether the failure came in time or in a late answer, and that
   * request's failure carries `retried`.
   *
   * Only a failure that may retry is waited on here: inside a task lock that is
   * one more batch budget for the retry. Every other one settles behind the
   * caller, so a reap inside a task lock never waits on the gap's settle to
   * report. Never throws.
   */
  private async requestHostReap(
    request: TaggedReapRequest,
    mayRetry: boolean,
    onLateEntries: ((entries: LeftoverProcessEntry[]) => void) | undefined,
    route: TaskReapReportRoute,
  ): Promise<HostReapOutcome> {
    const retried = !mayRetry;
    const hostGapMark = hostSchedulingGap.mark();
    let result: TaggedReapResult;
    try {
      result = await this.host.reapTaggedProcesses(
        request,
        TASK_REAP_TIMEOUT_MS,
        (lateResult) => {
          this.settleLateHostReap(request, lateResult, hostGapMark, mayRetry, onLateEntries, route).catch((error: unknown) => {
            // The transport's own catch around this callback sees only a synchronous throw.
            sessionManagerReporter.report(error, { tags: { stage: 'late_reap_answer' } });
            console.warn('[TASK-REAP] a late reap answer could not be handled:', error);
          });
        },
      );
    } catch (error) {
      console.warn('[TASK-REAP] host reap failed (non-fatal):', error);
      // Never retried: a reap that timed out still runs in the host, and its late answer still comes.
      void settleReapFailure({ stage: 'reap', code: hostFailureCodeOf(error), hostGapMark, mayRetry: false, retried, ...route });
      return UNANSWERED_HOST_REAP_OUTCOME;
    }
    const failure = noteHostReapResult(result, hostGapMark, mayRetry, route);
    const outcome: HostReapOutcome = { killedPids: result.killedPids, entries: result.entries, failed: failure !== null };
    if (!failure) return outcome;
    if (!mayAskForRetry(failure)) {
      void settleReapFailure(failure);
      return outcome;
    }
    if (await settleReapFailure(failure) !== 'retry') return outcome;
    const retry = await this.retryHostReapOnce(request, onLateEntries, route);
    // The retry's own scan lists every process again, so its entries stand alone:
    // merged, a process the first answer listed would show twice in the toast.
    return { killedPids: [...result.killedPids, ...retry.killedPids], entries: retry.entries, failed: retry.failed };
  }

  /** The one retry `settleTaskReapFailure` asked for, as a new request that may not retry again. */
  private retryHostReapOnce(
    request: TaggedReapRequest,
    onLateEntries: ((entries: LeftoverProcessEntry[]) => void) | undefined,
    route: TaskReapReportRoute,
  ): Promise<HostReapOutcome> {
    console.log('[TASK-REAP] a reap tool ran out of time before anything was signalled: reaping once more');
    return this.requestHostReap(request, false, onLateEntries, route);
  }

  /**
   * The answer of a host reap main stopped waiting for: logged, its kills and
   * entries handed on as an answer in time would be, then its failure settled,
   * which may run the reap once more for the tasks with no live or starting
   * session. That retry's entries reach `onLateEntries` too, whenever they come.
   */
  private async settleLateHostReap(
    request: TaggedReapRequest,
    lateResult: TaggedReapResult,
    hostGapMark: HostSchedulingGapMark,
    mayRetry: boolean,
    onLateEntries: ((entries: LeftoverProcessEntry[]) => void) | undefined,
    route: TaskReapReportRoute,
  ): Promise<void> {
    const failure = noteHostReapResult(lateResult, hostGapMark, mayRetry, route);
    const noteFinished = (outcome: Pick<HostReapOutcome, 'killedPids' | 'entries'>): void => {
      if (outcome.killedPids.length > 0) {
        console.log(`[TASK-REAP] a reap that timed out finished later: killed ${outcome.killedPids.length} leftover process(es) for ${request.tasks.length} task(s): ${outcome.killedPids.join(', ')}`);
      }
      if (outcome.entries.length > 0) onLateEntries?.(outcome.entries);
    };
    noteFinished(lateResult);
    if (!failure || await settleReapFailure(failure) !== 'retry') return;
    // The caller's task lock is long released. A task that has a live or
    // starting session again may have that session's detached processes in the
    // same folders, which the host protects only under a held PTY, so the retry
    // leaves it out, as the in-distro WSL reap does.
    const idleTasks = request.tasks.filter((task) => !this.hasLiveOrStartingSession(task.taskId));
    if (idleTasks.length === 0) {
      // No retry runs, so the failure settles as one that may not retry: counted
      // when the OS did not run the host, reported otherwise.
      await settleReapFailure({ ...failure, mayRetry: false });
      return;
    }
    noteFinished(await this.retryHostReapOnce({ ...request, tasks: idleTasks }, onLateEntries, route));
  }

  /**
   * The task reap inside one WSL distro (`wsl-reap.ts`). Returns the pids it
   * killed; a failure is logged and reported, never thrown.
   */
  private async reapInDistro(
    wslSpec: WslShellSpec,
    reapTasks: ReadonlyArray<{ taskId: string; directories: readonly string[] }>,
    onFailed: () => void,
    route: TaskReapReportRoute,
  ): Promise<number[]> {
    const killedPids: number[] = [];
    // The distro's script cannot tell which processes run under a PTY this
    // app holds, which the host protects, so it leaves out every task that
    // has a live session again or is starting one. That is read here, after
    // the host reap, and again just before the script runs, since the
    // `wsl.exe` listings before it can take seconds. The startup sweep is
    // the caller that can meet one: a To Do task dragged back into a running
    // column while its reap ran. A session that starts during the script's
    // own run (about a second) can still lose its agent. Every other caller
    // waited for its tasks' sessions to exit, so it loses nothing.
    const leftOutTaskIds = new Set<string>();
    const reapableInDistro = (taskId: string): boolean => {
      if (!this.hasLiveOrStartingSession(taskId)) return true;
      leftOutTaskIds.add(taskId);
      return false;
    };
    const distroTasks = reapTasks.filter((task) => reapableInDistro(task.taskId));
    if (distroTasks.length > 0) {
      killedPids.push(...await reapTaggedProcessesInWsl(wslSpec, distroTasks, async (file, args, execOptions) => {
        // Main holds a task tag when Kangentic runs from a task's terminal.
        // Passed on, it would tag the script's own subshells, which its
        // scan would then read as that task's processes.
        const environment: NodeJS.ProcessEnv = childProcessEnv(execOptions.env);
        delete environment[TASK_PROCESS_TAG_ENV];
        const output = await execFileAsync(file, args, {
          timeout: execOptions.timeoutMs,
          env: environment,
          windowsHide: true,
        });
        return output.stdout;
      }, (error) => {
        // The error's text can name task directories: local log only.
        console.warn('[TASK-REAP] WSL reap failed (non-fatal):', error);
        reportOrHoldTaskReapFailure({ stage: 'reap', code: 'wsl_error', caller: route.caller }, route.hold);
        onFailed();
      }, reapableInDistro));
    }
    if (leftOutTaskIds.size > 0) {
      console.log(`[TASK-REAP] WSL reap left out ${leftOutTaskIds.size} task(s) with a live or starting session`);
    }
    return killedPids;
  }

  /**
   * Stop one process a reap reported, with everything under it, after the
   * user asked for it from the leftover list. The pty host re-checks its
   * identity and keeps Kangentic's tree and every held PTY out of reach.
   * Never throws: a host failure reads as `failed`. A Stop the host ran but
   * could not finish (a scan that threw or listed nothing) is reported by its
   * code and pass, as a reap's is; a refusal or a survivor is an answer.
   *
   * A Stop that runs past its budget reads `failed` here, but the host still
   * finishes it. `onLateOutcome` gets the outcome it reached, so the row and
   * the worktree it held can catch up.
   */
  async stopReportedProcess(
    pid: number,
    startKey: string,
    onLateOutcome?: (outcome: StopProcessOutcome) => void,
  ): Promise<StopProcessOutcome> {
    let result: StopProcessResult;
    const hostGapMark = hostSchedulingGap.mark();
    try {
      result = await this.host.stopReportedProcess(
        { pid, startKey, mainPid: process.pid },
        TASK_REAP_TIMEOUT_MS,
        (lateResult) => {
          noteHostStopResult(lateResult, hostGapMark);
          console.log(`[TASK-REAP] a stop that timed out finished later: ${lateResult.outcome}`);
          onLateOutcome?.(lateResult.outcome);
        },
      );
    } catch (error) {
      console.warn('[TASK-REAP] stop failed (non-fatal):', error);
      void settleReapFailure({ stage: 'stop', code: hostFailureCodeOf(error), hostGapMark, mayRetry: false, caller: 'leftover_list' });
      return 'failed';
    }
    noteHostStopResult(result, hostGapMark);
    return result.outcome;
  }

  /**
   * Stop a process that holds a worktree its removal could not delete, with
   * everything under it, by the creation time the removal's own scan read
   * (`zombie-reaper.ts`, Windows). The pty host stops it only while that pid
   * still names the process created then, through the same identity-checked
   * kill and protections a Stop uses. Never throws: anything but an answer in
   * time reads `failed`.
   *
   * The removal runs inside its project's git queue, and the host runs Stops
   * one at a time, so this waits at most `WORKTREE_HOLDER_STOP_TIMEOUT_MS`,
   * not a reap's budget: a Stop queued behind a slow one would otherwise hold
   * every worktree operation of the project. One that times out still finishes in the host, and the removal
   * falls through to naming its holders, as a failed kill did before. Its
   * failures stay in the local log, as the kill by pid it replaced did: they
   * are not a Stop the user asked for.
   */
  async stopProcessByCreationTime(pid: number, startedAtMs: number): Promise<StopProcessOutcome> {
    const request: StopProcessRequest = { pid, startKey: '', startedAtMs, mainPid: process.pid };
    try {
      const result = await this.host.stopReportedProcess(request, WORKTREE_HOLDER_STOP_TIMEOUT_MS, (lateResult) => {
        console.log(`[REAPER] a worktree holder stop that timed out finished later: ${lateResult.outcome} (pid=${pid})`);
      });
      if (result.failureCode) console.warn(`[REAPER] worktree holder stop failed (pid=${pid}): ${result.failureReason}`);
      return result.outcome;
    } catch (error) {
      // report-ok: a holder stop only logs, by decision, since it is not a Stop the
      // user asked for. Failed, the removal goes on to name its holders, as a failed
      // kill by pid did.
      console.warn(`[REAPER] worktree holder stop failed (pid=${pid}):`, error instanceof Error ? error.message : String(error));
      return 'failed';
    }
  }

  /**
   * Wait for what a reap or a probe would otherwise read as a leftover. A young
   * session of an agent that is typed into, which kill() tore down moments ago,
   * is still running: its PTY is parked for the exit grace before the force-kill
   * (pty-teardown-grace.md). Until it exits the host protects it and everything
   * under it, so a reap now would leave the agent's children running. That
   * happens on a Done move whose session was stopped just before, where
   * suspend() has no PTY left to wait for. A mature session's kill() parks
   * nothing, so this does not cover one killed without its exit awaited; every
   * terminal transition awaits it. A Done move's suspend() waits for the exit
   * only up to its grace plus 1.5 s, so a PTY slower than that to report its exit
   * is still held here.
   *
   * The PTY's exit is the SHELL's. The agent it started gets the console's close
   * and is often still exiting (its SessionEnd hooks, its transcript, its
   * fullscreen boot record), and a reap would terminate it as a tagged leftover,
   * as a probe would read it as one. The host waits, bounded, for the agent each
   * task's exited shells left running to go by itself (`host/exited-root-wait.ts`).
   */
  private async awaitTaskExits(taskIds: string[]): Promise<void> {
    const parkedSessionIds = this.deferredKills.sessionsAwaitingExit(new Set(taskIds));
    if (parkedSessionIds.length > 0) {
      const exited = await Promise.all(parkedSessionIds.map((sessionId) => awaitSessionExit(this, sessionId, PARKED_EXIT_WAIT_MS)));
      if (exited.includes(false)) {
        console.warn('[TASK-REAP] a parked PTY did not exit within the wait; the host still protects it and what runs under it');
      }
    }
    await this.awaitAgentExitOf(taskIds, '[TASK-REAP]');
  }

  /**
   * What these tasks still have running in their folders, and with
   * `connections`, whether anything outside a task's tree is connected to it.
   * Signals nothing. Waits, as a reap does, for an agent still exiting, so it is
   * never read as something left running. A WSL task's processes run inside its
   * distro, out of the host's sight, so it reads as nothing running.
   *
   * Null when the host could not tell, which is never "nothing runs". Never
   * throws.
   */
  async probeTaskProcesses(
    projectPath: string | null,
    tasks: ReadonlyArray<{ id: string; worktreePath: string | null }>,
    options: { connections: boolean },
  ): Promise<TaskProbeEntry[] | null> {
    const validTasks = tasks.filter((task) => isValidTaskTagValue(task.id));
    if (validTasks.length === 0) return [];
    try {
      await this.awaitTaskExits(validTasks.map((task) => task.id));
      const probeTasks = (await Promise.all(validTasks.map(async (task) => ({
        taskId: task.id,
        directories: await resolveTaskDirectories(projectPath, task.worktreePath),
        // report-ok: a worktree folder that is already gone has no real path, and its
        // stored form is used.
        worktreePath: task.worktreePath ? await fsPromises.realpath(task.worktreePath).catch(() => task.worktreePath) : null,
      })))).filter((task) => task.directories.length > 0);
      if (probeTasks.length === 0) return [];
      const result = await this.host.probeTaskProcesses(
        { tasks: probeTasks, mainPid: process.pid, readConnections: options.connections },
        TASK_PROBE_TIMEOUT_MS,
      );
      return result.failed ? null : result.entries;
    } catch (error) {
      // No answer reads as could not tell, so a project's Stop script never runs
      // after an idle pause. A scan that fails in the host is relayed from there
      // (`task_tree_probe`), and a host that is down or slow is skipped by name.
      sessionManagerReporter.report(error, { tags: { stage: 'task_tree_probe' } });
      console.warn('[STOP-SCRIPT] host probe failed (non-fatal):', error);
      return null;
    }
  }

  /**
   * Whether each process a report named still runs, by pid and start key:
   * `true`, `false` (it ended), or `null` (the host could not tell). The
   * leftover list asks while it, or a toast that names a running process, is
   * on screen. Never throws: a host that cannot answer answers `null` for
   * every one, which changes no row.
   */
  async checkReportedProcesses(identities: Array<{ pid: number; startKey: string }>): Promise<Array<boolean | null>> {
    if (identities.length === 0) return [];
    try {
      const answers = await this.host.checkReportedProcesses(identities, REPORTED_PROCESS_CHECK_TIMEOUT_MS);
      return identities.map((_identity, index) => answers[index] ?? null);
    } catch {
      // report-ok: a host that cannot answer reads as cannot tell for every process,
      // which changes no row, and the list asks again on its next recheck.
      return identities.map(() => null);
    }
  }

  /**
   * May the bg-shell watcher's agent-absence sweep judge this session?
   *
   * The watcher owns only the process-tree question ("is anything running under
   * this PTY?"); every session-shaped arm lives here.
   *
   * A Command Terminal IS judged. It runs the project's agent CLI typed into its
   * shell exactly as a task session does (`startCommandTerminal`), so "no agent
   * under the shell" means its agent exited and only a bare shell is left. Its
   * retirement ENDS the terminal (`endCommandTerminal`) rather than keeping an
   * exited row: a phone must never be left typing into that shell. A transient
   * session whose agent signalled its own end (`agentEndSignaledAt`) skips the
   * spawn grace below, so a `/exit` inside the first 30 s still ends promptly.
   * The WSL arm below still applies to it: a WSL Command Terminal is ended by
   * the end settle instead (`noteCommandTerminalAgentEvent`). A workflow's own
   * agent is transient but no Command Terminal: it is judged and retired like a
   * task's agent, keeping an exited row.
   *
   * Each arm below excludes a case where "no agent process under the shell" is
   * NOT a fault:
   *
   * - no `agentParser`: nothing was ever meant to run an agent CLI under this
   *   PTY (a `run_script` session, a bare-shell spawn).
   * - a WSL shell: the premise "the agent is a Win32 descendant of the PTY
   *   root" does not hold there, so the tree signal is unreadable rather than
   *   merely empty. See the guard below.
   * - not `running`, or no live `pty`: a queued, suspended or already-exited
   *   session has no live tree to judge, and an ordinary exit is not a phantom.
   * - inside the spawn grace: the shell starts FIRST and Kangentic writes the
   *   CLI command to its stdin ~100ms later (+200ms more behind a Windows cwd
   *   fixup), then the process still has to start - and a heavy shell profile
   *   can stall even that. This is the one window where "no agent yet" is
   *   genuinely expected. A SLOW-STARTING agent is not in it: its process
   *   exists, it just has not drawn its first frame.
   * - a launch with no evidence its agent ran, short of `launchStartBoundMs`
   *   (the start bound: `AGENT_START_CEILING_MS`, a grace after a line the
   *   shell ran late, or `UNRUN_LINE_CEILING_MS` while it may still run it): a shell slower than the grace to reach the agent
   *   command shows the same empty tree as an agent that exited. Judged then, a
   *   Command Terminal is ended outright, and a task is paused and retried while
   *   its typed line is still waiting to run, which is what a Windows
   *   PowerShell profile past 30 s did on every launch (Sentry DESKTOP-2E). Evidence
   *   is anything `hasAgentOwnRunEvidence` reads (its SessionStart, its first
   *   alt-screen entry, a hook or status line of its own, an id it reported),
   *   none of which a shell emits. Two things a shell's output does make are not
   *   evidence: the first-output latch, and the PTY tracker's stand-in events
   *   (`isSyntheticSessionEvent`), which ended a launch at 33 s with its line
   *   still waiting (Sentry DESKTOP-4Z). A stand-in does not become evidence once
   *   the line runs either, since it was made before it.
   *   A launch whose output already names its cause (`launchFailureIdentifiedAt`,
   *   from `checkPendingLaunchOutput`) is judged at the grace: a missing
   *   conversation or a line the shell refused needs no wait. The ceiling bounds
   *   the wait for an agent that shows nothing (a PTY-only adapter, a launch that
   *   failed in words nobody classified), which would otherwise stay a bare
   *   shell forever. The cost is that such an adapter's agent, exiting inside
   *   its first two minutes, is counted until the bound: two minutes, or four
   *   under a shell whose clear and prompt are both unrecognized.
   * - a session on an SSH host: the watcher has no tree for it, so it is a
   *   candidate only when its adapter reports its start and showed none, and
   *   its output names a cause or shows the shell's prompt back, past the
   *   grace, with its link up (`isHostLaunchFailureIdentified`). Its silence never makes it one, so an
   *   agent there that exits after it ran keeps a `running` row.
   */
  private isAgentAbsenceCandidate(sessionId: string): boolean {
    const session = this.registry.get(sessionId);
    if (!session) return false;
    if (!session.agentParser) return false;
    // A WSL session's PTY root is `wsl.exe`, and the agent is NOT a Win32
    // descendant of it either way: a distro-native CLI is a Linux process in
    // another PID namespace, and the interop path Kangentic actually uses (see
    // docs/platforms/shells-and-paths.md) launches the Windows binary through WSL's binfmt
    // host rather than under this `wsl.exe`. The Windows probe enumerates
    // `Win32_Process`, so a perfectly healthy WSL agent presents an EMPTY
    // descendant set - indistinguishable from a phantom, and every guard above
    // passes. Judging one would force-kill live work, which is the severe
    // failure direction; refusing to judge it only leaves the pre-existing
    // phantom, which is the status quo. `canTreeJudgeAgent` holds that test
    // through `parseWslShellSpec`, the same detector the spawn uses, so the end
    // settle covers the WSL shells this arm refuses. Its watcher half is
    // always true here: only the sweep, which lives in the watcher, asks.
    // A session on an SSH host has no tree here either. The end settle covers
    // it too, and it is judged on its output alone (`judgesByIdentifiedOutput`).
    if (this.judgesByIdentifiedOutput(session)) return this.isHostLaunchFailureIdentified(session);
    if (!this.canTreeJudgeAgent(session)) return false;
    if (session.status !== 'running' || session.pty === null) return false;
    // The agent said it is ending, so it demonstrably ran: the grace, which
    // exists for an agent that has not started yet, no longer applies.
    const commandTerminal = isCommandTerminalSession(session);
    if (commandTerminal && typeof session.agentEndSignaledAt === 'number') return true;
    const elapsedMs = launchElapsedMs(session);
    if (elapsedMs === null || elapsedMs < AGENT_SPAWN_GRACE_MS) return false;
    if (hasAgentOwnRunEvidence(session) || elapsedMs >= launchStartBoundMs(session)) return true;
    return typeof session.launchFailureIdentifiedAt === 'number';
  }

  /**
   * A launch the start bound is still waiting on: one the sweep could judge,
   * past its grace and short of its bound, with no sign of its agent's own and
   * no cause named yet. Only such a launch has its output read.
   */
  private awaitsLaunchStart(session: ManagedSession): boolean {
    if (!session.agentParser || session.status !== 'running' || session.pty === null) return false;
    if (hasAgentOwnRunEvidence(session) || typeof session.launchFailureIdentifiedAt === 'number') return false;
    const elapsedMs = launchElapsedMs(session);
    if (elapsedMs === null || elapsedMs < AGENT_SPAWN_GRACE_MS || elapsedMs >= launchStartBoundMs(session)) return false;
    return this.canTreeJudgeAgent(session) || this.judgesByIdentifiedOutput(session);
  }

  /**
   * Arm the start bound's two looks for a launch the sweep can judge, or the
   * first of them for a host launch judged on its output (the unjudged-launch
   * check covers the rest). At the grace, read its output once,
   * since a shell that failed early may print nothing after it. At the
   * ceiling, ask the sweep to look now, so a launch that never showed its agent
   * is judged within seconds of the bound rather than at the 60 s cadence. The
   * bound can move past the ceiling, so that look repeats every few seconds until it is up.
   * Both re-check the row, which a respawn or removal may have replaced.
   *
   * A launch on an SSH host gets the grace read too, since its output is all
   * that can judge it, and no ceiling look: the sweep has no tree for it, and
   * the unjudged-launch check reports it at its start bound instead.
   */
  private armLaunchStartBound(sessionId: string): void {
    const session = this.registry.get(sessionId);
    if (!session?.agentParser || hasAgentOwnRunEvidence(session)) return;
    const treeJudged = this.canTreeJudgeAgent(session);
    if (!treeJudged && !this.judgesByIdentifiedOutput(session)) return;
    const startedAtMs = launchStartedAtMs(session);
    if (startedAtMs === null) return;
    // A timer can fire a few ms before `Date.now()` reaches its target (Node
    // starts it from the loop's cached time), and the looks test the clock, so
    // one that is early waits out the rest rather than finding nothing to do.
    const arm = (atElapsedMs: number, look: () => void): void => {
      const remainingMs = startedAtMs + atElapsedMs - Date.now();
      const timer = setTimeout(() => {
        if (this.registry.get(sessionId) !== session) return;
        if (Date.now() < startedAtMs + atElapsedMs) {
          arm(atElapsedMs, look);
          return;
        }
        look();
      }, Math.max(0, remainingMs));
      if (typeof timer.unref === 'function') timer.unref();
    };
    arm(AGENT_SPAWN_GRACE_MS, () => this.checkPendingLaunchOutput(sessionId));
    if (!treeJudged) return;
    const lookAtBound = (): void => {
      if (session.status !== 'running' || session.pty === null) return;
      if (hasAgentOwnRunEvidence(session)) return;
      const boundMs = launchStartBoundMs(session);
      const elapsedMs = Date.now() - startedAtMs;
      if (elapsedMs < boundMs) {
        arm(Math.min(boundMs, elapsedMs + UNRUN_LINE_LOOK_INTERVAL_MS), lookAtBound);
        return;
      }
      this.telemetry.requestAgentAbsenceCheck(sessionId);
    };
    arm(AGENT_START_CEILING_MS, lookAtBound);
  }

  /**
   * Look at a launch whose shell has not run the typed line, from just before
   * `AGENT_START_CEILING_MS` until the line runs, the agent shows a sign, or the bound is up.
   * A throttled Windows PowerShell had the line on its screen at 124 s and was stopped there, and
   * the retry started the same slow shell over (Sentry DESKTOP-2E on 0.77.0).
   *
   * Each look does two things. It ends the wait (`lineWaitOver`) for a shell its output shows
   * stopped, once that output has been quiet for `SHELL_STOPPED_QUIET_MS`. And past the ceiling it
   * marks a launch still waiting as slow, for its card (`Session.startSlow`), unless the agent
   * is up under a shell whose clear was not recognized.
   *
   * Output is read once it is quiet and only when it is new since the last read, so a shell that
   * printed nothing is waited on without a read. A read that fails ends nothing and is made again.
   * Unlike `checkPendingLaunchOutput` it runs wherever the launch is, since the unjudged-launch
   * check follows the same bound.
   */
  private armUnrunLineLook(sessionId: string): void {
    const session = this.registry.get(sessionId);
    if (!session?.agentParser || !typedLineUnseen(session)) return;
    let readThroughAt: number | null = null;
    const lookAgainIn = (delayMs: number): void => {
      const timer = setTimeout(() => { void look(); }, Math.max(0, delayMs));
      if (typeof timer.unref === 'function') timer.unref();
    };
    const mayStillRun = (): boolean => this.registry.get(sessionId) === session && this.isLaunchLinePending(sessionId);
    const look = async (): Promise<void> => {
      const lastOutputAt = session.lastOutputAt ?? null;
      const isQuiet = lastOutputAt !== null && Date.now() - lastOutputAt >= SHELL_STOPPED_QUIET_MS;
      if (mayStillRun() && isQuiet && lastOutputAt !== readThroughAt && !this.isOnHostWithLinkDown(session)) {
        const rawScrollback = await this.readOutputOfUnrunLine(sessionId);
        // Output that landed during the read is not in the answer, so it is read later.
        if (rawScrollback !== null && session.lastOutputAt === lastOutputAt) {
          readThroughAt = lastOutputAt;
          if (this.isShellStoppedAt(session, rawScrollback) && typedLineUnseen(session)) session.lineWaitOver = true;
        }
      }
      const isPastCeiling = (launchElapsedMs(session) ?? 0) >= AGENT_START_CEILING_MS;
      const isSlow = isPastCeiling && mayStillRun() && session.lineWaitOver !== true && !await this.isLaunchedAgentUp(session);
      // Asked after every await: the line can run, or the session end, during one.
      if (!mayStillRun() || session.lineWaitOver === true) {
        this.setStartSlow(session, false);
        return;
      }
      if (isPastCeiling) this.setStartSlow(session, isSlow);
      const elapsedMs = launchElapsedMs(session) ?? 0;
      const nextLooks = [UNRUN_LINE_LOOK_INTERVAL_MS, launchStartBoundMs(session) - elapsedMs];
      const quietInMs = (session.lastOutputAt ?? 0) + SHELL_STOPPED_QUIET_MS - Date.now();
      if (quietInMs > 0) nextLooks.push(quietInMs);
      lookAgainIn(Math.min(...nextLooks));
    };
    lookAgainIn(UNRUN_LINE_FIRST_LOOK_MS - (launchElapsedMs(session) ?? 0));
  }

  /** A launch's raw output for `armUnrunLineLook`, or null when the host could not hand it over. */
  private async readOutputOfUnrunLine(sessionId: string): Promise<string | null> {
    try {
      return await this.getLaunchOutput(sessionId);
    } catch (error) {
      // report-ok: the host could not hand over the launch output, down or restarting. The next look reads again.
      console.warn(
        `[START_BOUND] Unrun line look failed for ${sessionId.slice(0, 8)}:`,
        error instanceof Error ? error.message : String(error),
      );
      return null;
    }
  }

  /** `shellLineStateOf` for one read. A throw is a defect in it, and ends no wait. */
  private isShellStoppedAt(session: ManagedSession, rawScrollback: string): boolean {
    try {
      return shellLineStateOf(rawScrollback, session.typedLineEcho) === 'stopped';
    } catch (error) {
      // report-warning: the launch is waited on to its full bound, so the user sees no failure.
      sessionManagerReporter.report(error, { tags: { stage: 'shell_line_state' }, level: 'warning' });
      return false;
    }
  }

  /**
   * Whether the launched program runs under the shell of a launch that never showed its typed
   * line: the shell's clear was not recognized, and the agent is up. False where the tree cannot say,
   * and for a CLI that runs as `node` (`isLaunchedProgramUnder`), so its card can still say the
   * start is slow until the agent shows a sign or the bound is up.
   */
  private async isLaunchedAgentUp(session: ManagedSession): Promise<boolean> {
    const shellPid = session.pty?.pid;
    if (!shellPid || !this.canTreeJudgeAgent(session)) return false;
    return isLaunchedProgramUnder(await this.listProcesses(), shellPid, session.agentCliPath);
  }

  /** Say on `session-changed` that a start is slow, or no longer is (`Session.startSlow`). */
  private setStartSlow(session: ManagedSession, startSlow: boolean): void {
    if (Boolean(session.startSlow) === startSlow) return;
    session.startSlow = startSlow;
    // A row that has ended, is ending or left says nothing of its start, and a push would bring it back.
    if (session.status !== 'running' || session.pty === null || this.registry.get(session.id) !== session) return;
    this.emit('session-changed', session.id, toSession(session));
  }

  /**
   * Read a pending launch's output and stamp `launchFailureIdentifiedAt` when it
   * names a cause, then ask the sweep to look now: a missing CLI path, a
   * conversation the CLI could not find, or a line the shell refused is a
   * failed launch whatever the clock says, and the person should not wait two
   * minutes for its notice. `classifiedOutputOf` reads it, as it does for the
   * launch report, so a word a person mistyped does not end the launch here
   * either. It only looks. The sweep reports once, when it judges.
   *
   * Called at the grace and on new output after it. One read at a time, then a
   * cooldown (`launchOutputCheckIntervalMs`); output that lands meanwhile is
   * read once the cooldown ends. A read or classification that fails is logged
   * and left to the next output, or to the bound.
   *
   * It reads `getLaunchOutput`, not the whole ring: a retry or a resume opens
   * with its predecessor's bytes (the host's carry-over), and the last launch's
   * failure line would otherwise judge this one at the grace.
   *
   * A launch on an SSH host is the exception to "it only looks". The watcher
   * has no tree for it (its PTY has no pid here), so a request to the sweep
   * would go nowhere and the task would keep a bare remote shell (DESKTOP-4Y).
   * It is judged here instead, through the sweep's own retirement and its
   * `agent-never-started` pause. A line that names a cause does this, and so
   * does the shell's prompt coming back after an unclassified line
   * (`isHostPromptBack`), never silence, since nothing here saw the agent's
   * process gone. A link that drops during the read leaves the stamp
   * unretired, and `noteLinkRestored` retires it when the link returns.
   */
  private checkPendingLaunchOutput(sessionId: string): void {
    const session = this.registry.get(sessionId);
    if (!session || !this.awaitsLaunchStart(session) || typeof session.firstOutputAt !== 'number') {
      this.launchOutputChecks.delete(sessionId);
      return;
    }
    const existing = this.launchOutputChecks.get(sessionId);
    if (existing) {
      existing.outputSinceRead = true;
      return;
    }
    const check = { outputSinceRead: false };
    this.launchOutputChecks.set(sessionId, check);
    const startCooldown = (): void => {
      const timer = setTimeout(() => {
        if (this.launchOutputChecks.get(sessionId) !== check) return;
        this.launchOutputChecks.delete(sessionId);
        if (check.outputSinceRead) this.checkPendingLaunchOutput(sessionId);
      }, launchOutputCheckIntervalMs(launchElapsedMs(session)));
      if (typeof timer.unref === 'function') timer.unref();
    };
    this.getLaunchOutput(sessionId)
      .then((rawScrollback) => {
        if (this.registry.get(sessionId) !== session || !this.awaitsLaunchStart(session)) return;
        const { outputClass, readTags } = classifiedOutputOf(session, rawScrollback);
        // Kept for a quit, which cannot read the ring (`abandonedLaunchTags`, Sentry DESKTOP-2N).
        session.launchOutputSeen = { outputClass, detailTags: readTags };
        if (!isIdentifiedFailureClass(outputClass)) {
          if (this.isHostPromptBack(session, outputClass, rawScrollback)) {
            session.launchFailureIdentifiedAt = Date.now();
            session.launchFailureIdentifiedBy = 'prompt_back';
            this.retireAgentlessSession(sessionId);
          }
          return;
        }
        session.launchFailureIdentifiedAt = Date.now();
        session.launchFailureIdentifiedBy = 'named_cause';
        if (this.judgesByIdentifiedOutput(session)) {
          // Its report carries `judge: sweep` though no sweep ran: the path is
          // the sweep's own retirement. A host session shows in Sentry by
          // `typed_line_bytes=0` (a host launch builds no typed line) and by
          // having no `agent_process` tag, which only a launch ended by a pause
          // or kill sends. The prompt-back case above carries `judge: prompt_back`.
          this.retireAgentlessSession(sessionId);
          return;
        }
        this.telemetry.requestAgentAbsenceCheck(sessionId);
      })
      // report-ok: the host could not hand over the launch output, down or restarting.
      // The cooldown below runs the check again when more output arrives.
      .catch((error: unknown) => {
        console.warn(
          `[START_BOUND] Launch output check failed for ${sessionId.slice(0, 8)}:`,
          error instanceof Error ? error.message : String(error),
        );
      })
      .finally(startCooldown);
  }

  /**
   * Can the agent-absence sweep's process tree judge this session? Not with
   * the bg-shell watcher off (the sweep lives in it), not under a WSL shell
   * (see the WSL arm in `isAgentAbsenceCandidate`), and not on an SSH host:
   * its PTY has no pid here, so the watcher has no tree to list and only reads
   * its transcript (`getSessionRootPid`). The host's own core can list its
   * processes, but nothing routes that request to a host yet (`REQUEST_ROUTES`).
   */
  private canTreeJudgeAgent(session: ManagedSession): boolean {
    return this.telemetry.hasAgentAbsenceSweep && parseWslShellSpec(session.shell) === null && !isOnSshHost(session);
  }

  /**
   * Whether this session's agent has exited and only its shell is left, read
   * from the process table now. The agent-absence sweep notices the same later,
   * for a launch with no sign of its agent at its start bound. This is for a caller about to paste, whose text that
   * shell would run as commands. False where the tree cannot say: under WSL, on
   * an SSH host, and for a launch that has not shown its agent yet.
   *
   * Some agents (Codex) report nothing until their first message, so all that
   * says one ran is the stand-in its first frame made, which the shell's output
   * makes too. A listing then can be taken before the shell has started the agent,
   * so for a launch still inside its start bound a missing process is looked for
   * again before it counts as gone. That look is short, and a slow shell can take
   * longer to run the line. So a caller that acts on a true asks `isLaunchLinePending`
   * first, before this look, because the line can run during it.
   */
  async hasAgentLeft(sessionId: string): Promise<boolean> {
    const session = this.registry.get(sessionId);
    const shellPid = session?.pty?.pid;
    if (!session?.agentParser || session.status !== 'running' || !shellPid) return false;
    if (!this.canTreeJudgeAgent(session)) return false;
    if (!hasAgentRunEvidence(session) && !this.isAgentAbsenceCandidate(sessionId)) return false;
    const elapsedMs = launchElapsedMs(session);
    const mayStillStart = !hasAgentOwnRunEvidence(session) && elapsedMs !== null && elapsedMs < launchStartBoundMs(session);
    const deadline = Date.now() + (mayStillStart ? AGENT_PROCESS_WAIT_MS : 0);
    for (;;) {
      if (agentProcessPresenceOf(await this.listProcesses(), shellPid) !== 'absent') return false;
      if (Date.now() >= deadline) return true;
      await new Promise<void>((resolve) => setTimeout(resolve, AGENT_PROCESS_POLL_MS));
      // Its shell ended meanwhile: the caller reads that off the session's row.
      if (this.registry.get(sessionId)?.pty?.pid !== shellPid) return false;
    }
  }

  /**
   * Whether a launch inside its start bound has shown no sign that its shell ran the
   * typed line: nothing seen of the line, nothing of the agent's own, and no cause
   * named. An empty process tree there is a slow shell's as much as an exited
   * agent's (Sentry DESKTOP-4Z). A shell whose clear is not recognized never shows
   * the line, so an agent that exited in one reads as pending until the bound.
   */
  isLaunchLinePending(sessionId: string): boolean {
    const session = this.registry.get(sessionId);
    if (!session?.agentParser || session.status !== 'running' || session.pty === null) return false;
    if (!typedLineUnseen(session) || typeof session.launchFailureIdentifiedAt === 'number') return false;
    const elapsedMs = launchElapsedMs(session);
    return elapsedMs !== null && elapsedMs < launchStartBoundMs(session);
  }

  /**
   * Wait for a slow shell to run a launch's typed line (`isLaunchLinePending`), for a
   * caller that saw it pending and whose agent then looks gone. True once the line ran
   * or the agent made a sign of its own, at once when that already happened. False when
   * the bound passes, the output names a cause, the session ends or `signal` fires.
   */
  async awaitLateLaunchLine(sessionId: string, signal: AbortSignal): Promise<boolean> {
    while (this.isLaunchLinePending(sessionId)) {
      if (signal.aborted) return false;
      await new Promise<void>((resolve) => setTimeout(resolve, AGENT_PROCESS_POLL_MS));
    }
    const session = this.registry.get(sessionId);
    if (!session || session.status !== 'running' || session.pty === null) return false;
    return !typedLineUnseen(session);
  }

  /**
   * Is this session judged on its launch output alone, where the tree cannot
   * judge it? Only a session on an SSH host whose adapter reports its start
   * (`reportsAgentStart`). For any other adapter a classified line can be the
   * live agent's own output (a tool's "command not found"), and with no tree to
   * confirm the agent gone, a retirement would end it. A WSL shell and a
   * watcher that is off keep their own paths: the unjudged-launch report and
   * the end settle.
   */
  private judgesByIdentifiedOutput(session: ManagedSession): boolean {
    return isOnSshHost(session) && session.reportsAgentStart === true;
  }

  /**
   * A host launch whose agent exited at start in words no class matched: the
   * output read `other`, and after the typed line the shell's own bare prompt is
   * the newest line again (`other_from=agent_exited` and `shellAtBarePrompt`),
   * with no sign of the agent's own and the link up. The prompt coming back is the
   * shell's word that the command ended, so it is judged like a named cause
   * (Sentry DESKTOP-2E: a Claude on a host exited in under a second and the task
   * kept a bare remote shell). `agent_running` and `unknown` say nothing of the
   * agent, so they keep waiting, and so does a newest line that only starts with
   * the prompt, which a live agent's own output can do.
   */
  private isHostPromptBack(session: ManagedSession, outputClass: LaunchOutputClass, rawScrollback: string): boolean {
    if (outputClass !== 'other' || !this.judgesByIdentifiedOutput(session)) return false;
    if (this.isOnHostWithLinkDown(session) || !launchShowedNoAgent(session)) return false;
    // Read off the detail tags just taken from the same output, so the common
    // `agent_running` read scans the ring once.
    if (session.launchOutputSeen?.detailTags.other_from !== 'agent_exited') return false;
    return shellAtBarePrompt(rawScrollback);
  }

  /**
   * The one way a host session is a candidate: a launch past its grace whose
   * output named a cause, or showed the shell's prompt back after an
   * unclassified line (`launchFailureIdentifiedAt`), from an adapter that
   * reports its start and showed none (`launchShowedNoAgent`), with its link up.
   * Never silence and never the ceiling, since no process check backs it: a
   * wrong read here would end a live agent on the host.
   * Its running, evidence and grace guards mirror the tree arm of
   * `isAgentAbsenceCandidate` on purpose, so a change to one is owed the other.
   */
  private isHostLaunchFailureIdentified(session: ManagedSession): boolean {
    if (session.status !== 'running' || session.pty === null) return false;
    if (this.isOnHostWithLinkDown(session) || !launchShowedNoAgent(session)) return false;
    if (typeof session.launchFailureIdentifiedAt !== 'number') return false;
    const elapsedMs = launchElapsedMs(session);
    return elapsedMs !== null && elapsedMs >= AGENT_SPAWN_GRACE_MS;
  }

  /**
   * A Command Terminal's agent hooks report its own lifecycle. A SessionEnd
   * (a `/exit`) asks the agent-absence sweep to look now rather than at its
   * next 60 s turn, so the terminal ends within seconds of the agent leaving
   * and no bare shell lingers. A SessionStart clears the stamp and withdraws
   * the request: `/clear` and a `/resume` choice send both, with the agent
   * still running, and the sweep's process-tree check is what keeps such a
   * terminal alive either way.
   * The first SessionStart is also the evidence the sweep waits for before it
   * judges the terminal at all (`agentStartObservedAt`, stamped in `onEvent`).
   *
   * Where the tree cannot judge (`canTreeJudgeAgent`), the SessionEnd is the
   * only signal there is, so it arms the end settle instead: with no
   * SessionStart inside `COMMAND_TERMINAL_AGENT_END_SETTLE_MS`, the terminal
   * ends (`endCommandTerminalAfterAgentEndSettle`). There is no process-tree
   * backstop on that path, which is why it never replaces the sweep where the
   * sweep works. An agent with no SessionEnd hook, under WSL, on an SSH host or
   * with the watcher off, still outlives its agent until its PTY exits.
   *
   * Task sessions and a workflow's own agent are untouched: the sweep's slower
   * cadence is fine for a row that only needs its status corrected.
   */
  private noteCommandTerminalAgentEvent(sessionId: string, event: SessionEvent): void {
    if (event.type !== EventType.SessionEnd && event.type !== EventType.SessionStart) return;
    const session = this.registry.get(sessionId);
    if (!session || !isCommandTerminalSession(session)) return;
    if (event.type === EventType.SessionStart) {
      session.agentEndSignaledAt = null;
      this.telemetry.cancelAgentAbsenceCheck(sessionId);
      this.cancelAgentEndSettle(sessionId);
      return;
    }
    // The synthetic SessionEnd a kill emits finds no live PTY and is no
    // candidate; only a running terminal's own end is worth a look.
    if (session.status !== 'running' || session.pty === null) return;
    session.agentEndSignaledAt = Date.now();
    if (this.canTreeJudgeAgent(session)) {
      this.telemetry.requestAgentAbsenceCheck(sessionId);
      return;
    }
    // A later SessionEnd restarts the settle: the timer that runs out is
    // always the one armed by the latest SessionEnd.
    this.cancelAgentEndSettle(sessionId);
    const timer = setTimeout(() => {
      this.agentEndSettleTimers.delete(sessionId);
      this.endCommandTerminalAfterAgentEndSettle(sessionId);
    }, COMMAND_TERMINAL_AGENT_END_SETTLE_MS);
    if (typeof timer.unref === 'function') timer.unref();
    this.agentEndSettleTimers.set(sessionId, timer);
  }

  private cancelAgentEndSettle(sessionId: string): void {
    const timer = this.agentEndSettleTimers.get(sessionId);
    if (timer === undefined) return;
    clearTimeout(timer);
    this.agentEndSettleTimers.delete(sessionId);
  }

  /**
   * The end settle ran out with no SessionStart after the agent's SessionEnd:
   * the agent exited, so end the terminal. What keeps a live agent's terminal
   * is the cancels: a SessionStart, a later SessionEnd's re-arm, and the row's
   * removal each clear the timer. The row is re-checked here only because it
   * may have been suspended, or its PTY may have exited, during the settle.
   *
   * Not `immediate`: unlike the sweep, nothing here saw the agent's process
   * gone, so `kill()` decides as it does for a Stop (a young session gets the
   * exit sequence and the grace; a mature one is killed at once).
   */
  private endCommandTerminalAfterAgentEndSettle(sessionId: string): void {
    const session = this.registry.get(sessionId);
    if (!session || !isCommandTerminalSession(session)) return;
    if (session.status !== 'running' || session.pty === null) return;
    this.endCommandTerminalForAgentExit(sessionId, session);
  }

  /**
   * End a Command Terminal whose agent exited, however that was noticed (the
   * sweep, or the end settle). `agent-absent` goes first so the IPC layer can
   * read the CLI's last words for a failure notice before the row is removed.
   */
  private endCommandTerminalForAgentExit(sessionId: string, session: ManagedSession, killOptions?: { immediate?: boolean }): void {
    this.emit('agent-absent', sessionId, toSession(session));
    this.endCommandTerminal(sessionId, killOptions);
  }

  /**
   * Retire a `running` session whose agent CLI exited while its shell PTY
   * survived, so nothing ever marked the session finished.
   *
   * Routed through `kill()` deliberately: that path already does the entire job
   * (record marked exited, panel tab dropped, phantom count corrected, queue
   * slot freed, hooks stripped, transcript flushed) and its `intentionalExit`
   * flag suppresses the renderer's "Session crashed" toast - the agent's own
   * exit was the event, and Kangentic is only noticing it late. Because that
   * flag also silences the exit listener's startup-failure read, the
   * retirement first emits `agent-absent` so the IPC layer can read the CLI's
   * last words and raise a notice when they name a failure.
   *
   * The reported exit code is forced to 0 because this WAS a normal end. A
   * force-kill reports an abnormal code on every platform, and
   * `SessionRepository.getInterruptedExited` resumes exactly those on the next
   * launch - so leaving the real code would resurrect the very conversation the
   * user `/exit`-ed, contradicting that query's "clean exit 0 is excluded".
   *
   * The candidate guard is re-checked here: the watcher decides asynchronously,
   * and the session may have been suspended or killed during that gap.
   *
   * Public for the `agent-never-started` listener, which calls it a second time
   * when the pause it tried did not land. The sweep cannot: the watcher lets a
   * session go once it reports it absent, so it never judges this row again.
   */
  retireAgentlessSession(sessionId: string): void {
    if (!this.isAgentAbsenceCandidate(sessionId)) return;
    const session = this.registry.get(sessionId);
    if (!session) return;
    const elapsedMs = launchElapsedMs(session);
    if (session.lineWaitOver !== true && typedLineUnseen(session) && elapsedMs !== null && elapsedMs >= UNRUN_LINE_CEILING_MS) {
      session.unrunLineCeilingPassed = true;
    }
    if (session.reportsAgentStart !== true && !hasAgentRunEvidence(session)) {
      // This adapter's silence proves nothing, so only the shell's own words
      // make this a failed launch. It retires as usual either way. A launch with a
      // stand-in skips this call. The call takes the session's one launch report even
      // when it sends nothing, and the session-id report still owes that launch its answer.
      this.reportLaunchOf(session, 'never_started', { extraTags: { judge: 'sweep' }, onlyWhenIdentified: true });
    }
    if (launchShowedNoAgent(session) && session.launchFailureNoted !== true) {
      // A host launch judged by its prompt coming back (`isHostPromptBack`) says so.
      const promptBack = session.launchFailureIdentifiedBy === 'prompt_back';
      this.reportLaunchOf(session, 'never_started', { extraTags: { judge: promptBack ? 'prompt_back' : 'sweep' } });
      // A task keeps its way back: it pauses rather than exits, so its Resume
      // stands, and the conversation does not read as one the user ended. A
      // Command Terminal ends below, and a workflow's agent keeps the exited row
      // its pane restarts from. `emit` is false with no listener and for a session
      // hidden until adopted, which no listener may learn of: both retire below.
      if (!session.transient && this.emit('agent-never-started', sessionId, toSession(session))) return;
    }
    // A Command Terminal ENDS when its agent exits (desktop and phone alike):
    // its window closes as it does on Stop, and no shell is left for a phone's
    // `interactive-terminal` to type into. It has no task record to resume or
    // report on, so the exit-code override and the kept `exited` row
    // below do not apply. Immediate, since the tree saw the agent gone (or, on
    // an SSH host, its output named why it never started). A
    // workflow's own agent takes the task path: its exited row is how the pane
    // notices a resume that failed and starts it over.
    if (isCommandTerminalSession(session)) {
      this.endCommandTerminalForAgentExit(sessionId, session, { immediate: true });
      return;
    }
    // Say WHY the agent is gone while its last words are still readable. The
    // kill below arrives at the exit listener as INTENTIONAL (the CLI's own
    // end was the event; the sweep only noticed it late), and that listener
    // rightly treats an intentional exit as carrying no failure, so an agent
    // that ended at boot with its own account of why (a `--resume` whose
    // conversation the CLI could not find) reached the user as a card that
    // went quiet. The IPC layer asks the adapter to read the raw ring and
    // raises the notice; the ring survives the kill, so ordering here is for
    // clarity rather than correctness.
    this.emit('agent-absent', sessionId, toSession(session));
    session.overrideExitCode = 0;
    // Immediate: the agent is already gone, so the exit-sequence grace would
    // only type `/exit` into a bare shell, and the `exited` stamp below would
    // let a later awaitExit resolve while that shell still held the cwd.
    this.kill(sessionId, { immediate: true });
    // Announce the retirement as a STATUS change, not just an exit.
    //
    // Measured in a live preview: without this, main and the DB were correct
    // (`exited`, code 0) while the board kept counting the agent and the bottom
    // panel kept its tab - the two symptoms this sweep exists to remove. The
    // renderer's SESSION_EXIT handler deliberately returns early on an
    // INTENTIONAL exit (App.tsx) because it cannot tell a suspend from a hard
    // end without racing the suspended status push, so it never runs its own
    // `updateSessionStatus`. `session-changed` is the authoritative channel
    // (broadcast as SESSION_STATUS) and carries the resolved status, so it has
    // no such ambiguity.
    //
    // Set here rather than waiting for the PTY's async onExit: the emit must
    // carry the final status, and onExit's own assignment is the same value
    // (it only skips when the status is already 'suspended', which a candidate
    // never is).
    session.status = 'exited';
    session.exitCode = 0;
    this.emit('session-changed', sessionId, toSession(session));
  }

  /**
   * End a session deliberately. Synchronous and never resumable (that is
   * `suspend()`); the registry row survives until the PTY's onExit or a
   * `remove()`, which is what lets `kill` -> `awaitExit` -> `remove` wait for
   * the process before touching its cwd.
   *
   * A YOUNG session (inside Claude Code's fullscreen boot-canary window, see
   * lifecycle/deferred-kill.ts) gets the adapter's exit sequence and a 1500 ms
   * grace before the force-kill, exactly as `suspend()` gives every session; a
   * mature one is killed at once as before. Either way `session.pty` is nulled
   * synchronously, so `write()` / `resize()` no-op and a respawn cannot find the
   * old PTY. `options.immediate` skips the grace for a caller that KNOWS the
   * agent is already gone (the agent-absence sweep), where the exit sequence
   * would only be typed into a bare shell and the caller stamps `exited` at
   * once, which would let `awaitExit` resolve before the shell dies.
   */
  kill(sessionId: string, options?: { immediate?: boolean }): void {
    // A promotion of this session still waiting on the host must not register
    // it afterwards (remove() comes through here too).
    this.cancelSpawnInFlight(sessionId);
    const session = this.registry.get(sessionId);
    // Every kill() is a deliberate Kangentic-initiated teardown (user kill,
    // session reset, task delete, worktree cleanup, move-to-To-Do/Backlog,
    // project relocate, shutdown), never a crash. Mark the session BEFORE the
    // force-kill so the async onExit handler (session-spawn-flow.ts) and the
    // queued-session direct emit below tag the 'exit' event intentional, so the
    // renderer suppresses the false "Session crashed" notification. A genuine
    // crash never calls kill() - the PTY's onExit fires on its own with
    // intentionalExit unset. Unlike suspend(), kill() does not set
    // status='suspended' (a hard reset is 'exited', not resumable), so this
    // orthogonal marker carries the intent.
    if (session) session.intentionalExit = true;
    // Drop any queued pre-spawn resize: a killed session will not respawn to
    // consume it, and a stale entry keyed by this id must not survive. The
    // desktop-dims restore target dies with the session for the same reason.
    this.pendingResizes.delete(sessionId);
    this.lastDesktopDimensions.delete(sessionId);
    this.cancelRestingGridRestore(sessionId);
    this.cancelTerminalRepaintRestore(sessionId);
    this.forgetTranscriptAnchors(sessionId);
    // Release backpressure BEFORE the kill so a paused session is resumed
    // (lets any buffered output flush) and its accounting entry is dropped
    // immediately, rather than waiting for the exit. Posted ahead of the kill,
    // so the host applies it first; the exit's own release is a no-op.
    this.host.post({ type: 'releaseBackpressure', sessionIds: [sessionId] });
    if (session?.pty) {
      const ptyRef = session.pty;
      // Read before nulling: the quit drain probes the child pid, not the wrapper.
      // A PTY on a remote host has none: the quit drain probes local pids only.
      const childPid = ptyRef.pid ?? undefined;
      // Posted ahead of the exit sequence and the kill, and never waited for.
      this.noteAgentProcessBeforeEnd(session, ptyRef.pid);
      // A renderer's keystrokes stop reaching it now, and anything still
      // queued for it is dropped, as when they crossed this process and found
      // the handle nulled. The exit sequence below is written past the seal.
      ptyRef.sealUserInput();
      session.pty = null; // prevent double-kill (conpty heap corruption on Windows)
      // An agent whose console close is its graceful exit (Claude on Windows
      // and Linux, measured with the scripts/probe-claude-exit-paths* probes)
      // is closed at once at any age: typed keys would be read as an interrupt
      // by a busy turn and as an answer by an open permission prompt.
      // awaitExit() and the reap wait for its own exit after the close
      // (host/exited-root-wait.ts).
      // A shell pane runs no agent: there is nothing to type an exit into.
      if (options?.immediate !== true && !isShellPaneSession(session) && session.consoleCloseIsGraceful !== true && isYoungSession(session)) {
        // Written straight to the PTY, not through the write queue, which the
        // seal above disposed in the host. The onData / onExit disposables move to the parked entry so the
        // quit path can still detach them after remove() has deleted this row;
        // they stay attached until then, because the onExit they carry is what
        // emits 'exit' (awaitExit) and cancels the timer on a natural exit.
        writeExitSequence(ptyRef, session.exitSequence);
        const ptyDisposables = session.ptyDisposables;
        session.ptyDisposables = undefined;
        this.deferredKills.schedule({ sessionId, taskId: session.taskId, ptyRef, pid: childPid, ptyDisposables });
      } else {
        safeKillPty(ptyRef);
      }
    }
    // Remove from queue if queued, and mark as exited.
    // Queued sessions have no PTY, so onExit never fires. Emit the exit
    // event explicitly so the DB listener marks the record as exited. A
    // promotion still spawning has left the queue but has not started, so it
    // is the same case; emitted here, before a remove() deletes the row the
    // listener reads its project from, or the record would stay 'queued'.
    const dequeued = this.sessionQueue.remove(sessionId);
    const promotionInFlight = session?.status === 'queued' && this.spawnsInFlight.has(sessionId);
    if ((dequeued || promotionInFlight) && session) {
      session.status = 'exited';
      session.exitCode = -1;
      // It never ran, so no PTY exit releases its command's hold. A cancelled
      // promotion also releases in doSpawn; the second release is a no-op.
      removeAdapterHooks(session);
      // Queued sessions never spawn a PTY, so onExit (which reads
      // intentionalExit) never runs; forward the flag on this direct emit.
      this.emit('exit', sessionId, -1, true);
    }
    // A slot may have opened - let the queue promote
    this.sessionQueue.notifySlotFreed();
  }

  /**
   * Wait for a session's PTY process to exit. Returns immediately if the
   * process is already dead (pty is null) or the session doesn't exist.
   *
   * Uses the 'exit' event emitted by onExit (line 368) as the signal.
   * Safety timeout (10s) prevents hanging if onExit never fires (conpty bug).
   *
   * A spawn of this session still in flight (a promotion the caller's kill
   * just cancelled) is waited for first: the PTY its host may have started
   * holds the working directory until it exits, and has no row to wait on.
   *
   * The PTY's exit is its shell's. An agent whose console close is its
   * graceful exit outlives its shell, still running its SessionEnd hooks and
   * writing its transcript in the session's cwd, so it is waited for too.
   */
  awaitExit(sessionId: string): Promise<void> {
    // Read now: callers remove() the row right after asking.
    const session = this.registry.get(sessionId);
    const inFlight = this.spawnsInFlight.get(sessionId);
    const shellExit = inFlight
      ? this.awaitSpawnsSettled([inFlight]).then(() => this.awaitRowExit(sessionId))
      : this.awaitRowExit(sessionId);
    if (session?.consoleCloseIsGraceful !== true) return shellExit;
    const taskId = session.taskId;
    return shellExit.then(() => this.awaitAgentExitOf([taskId], '[SessionManager]'));
  }

  /**
   * Wait, bounded, for the agent each task's killed or exited shells left
   * running to finish its own exit (`host/exited-root-wait.ts`). Answers at
   * once where the host keeps no ledger (the in-process core, a WSL root).
   * Never throws.
   */
  private async awaitAgentExitOf(taskIds: string[], logPrefix: string): Promise<void> {
    try {
      const agentExit = await this.host.awaitAgentExit(taskIds, AGENT_EXIT_REQUEST_TIMEOUT_MS);
      if (agentExit.stillRunning.length > 0) {
        // A warning, so the log keeps it with Persist Console Logs off. After a
        // mid-board kill nothing ends an agent that outlived the wait, and this
        // line is the only record that one did (Sentry DESKTOP-62). Image names
        // and an 8-character task prefix, as `[TASK-REAP] kept` lines carry.
        const tasks = taskIds.map((taskId) => taskId.slice(0, 8)).join(', ');
        console.warn(`${logPrefix} ${agentExit.stillRunning.length} process(es) the exited shell of task ${tasks} left were still running after ${agentExit.waitedMs} ms: ${agentExit.stillRunning.join(', ')}`);
      }
    } catch (error) {
      // report-ok: the host could not answer the wait, down or past its timeout. The
      // caller goes on as it does when the wait runs out its bound.
      console.warn(`${logPrefix} agent exit wait failed (non-fatal):`, error instanceof Error ? error.message : String(error));
    }
  }

  private awaitRowExit(sessionId: string): Promise<void> {
    const session = this.registry.get(sessionId);
    // Session doesn't exist, already exited, or suspended - resolve immediately.
    // IMPORTANT: Do NOT check session.pty here. kill() sets pty=null before
    // the process actually dies (to prevent double-kill on Windows conpty).
    // Checking pty would cause awaitExit to resolve before file handles are
    // released, leading to EPERM/hang during worktree removal on Windows.
    if (!session || session.status === 'exited' || session.status === 'suspended' || session.status === 'queued') {
      return Promise.resolve();
    }

    return new Promise<void>((resolve) => {
      const stopListening = (): void => {
        this.removeListener('exit', onExit);
        // A session launched hidden reports its exit here instead (see `emit`).
        this.removeListener(HIDDEN_SESSION_EXIT, onExit);
      };
      const safetyTimeout = setTimeout(() => {
        stopListening();
        console.warn(`[SessionManager] awaitExit safety timeout for session ${sessionId.slice(0, 8)} - process may still hold handles`);
        resolve();
      }, 10_000);

      const onExit = (exitedSessionId: string) => {
        if (exitedSessionId === sessionId) {
          clearTimeout(safetyTimeout);
          stopListening();
          resolve();
        }
      };

      this.on('exit', onExit);
      this.on(HIDDEN_SESSION_EXIT, onExit);

      // Re-check after subscribing (process may have exited between the
      // initial check and event registration)
      const currentSession = this.registry.get(sessionId);
      if (!currentSession || currentSession.status === 'exited' || currentSession.status === 'suspended' || currentSession.status === 'queued') {
        clearTimeout(safetyTimeout);
        stopListening();
        resolve();
      }
    });
  }

  /**
   * Suspend a session: gracefully exit the agent, then kill the PTY.
   * Preserves session files on disk so the session can be resumed later.
   *
   * Sends the agent's exit sequence and waits up to 1500ms for the process
   * to exit naturally. This gives the agent time to flush its conversation
   * transcript (JSONL) to disk, which is required for --resume to work.
   * Force-kills if still alive. An agent whose console close is its graceful
   * exit is closed at once instead, and the suspend resolves once that agent,
   * not just its shell, has exited (bounded; `host/exited-root-wait.ts`), so
   * a caller that resumes it or moves its folder next never overlaps it.
   *
   * Unlike kill(), the onExit handler will NOT clean up files because
   * file paths are nulled before the PTY is destroyed.
   *
   * `suspendedBy` is who paused it, the value its record carries
   * (`pauseTaskSession` passes it). It rides the row to the renderer so the card
   * can say "Paused while idle". A caller that names nobody (a Done move, a
   * settings restart) leaves a plain "Paused", unless the row was already
   * suspended, which keeps who paused it first.
   */
  async suspend(sessionId: string, options: { suspendedBy?: SuspendedBy } = {}): Promise<void> {
    // A promotion still waiting on the host would otherwise come back running.
    // Its settle is waited for below, as the PTY's exit is: a Done move removes
    // the worktree once the suspend resolves.
    this.cancelSpawnInFlight(sessionId);
    const inFlight = this.spawnsInFlight.get(sessionId);
    const session = this.registry.get(sessionId);
    if (!session) {
      // A direct spawn has no row until its host round trip returns, but the
      // PTY the host started for it may already hold the working directory.
      if (inFlight) await this.awaitSpawnsSettled([inFlight]);
      return;
    }

    // Release this session's hold on what its adapter wrote before closing
    // down. Prevents hook accumulation across sessions. Both this path and
    // the onExit handler call removeAdapterHooks; holds are keyed by session
    // id, so the second call is a no-op and never touches the hold of the
    // task's next session.
    removeAdapterHooks(session);

    // Close watchers and detach telemetry readers WITHOUT deleting
    // files - they persist for resume. Null out paths so the onExit
    // handler's cleanup skips settings.json deletion. See
    // SessionFileManager.detachPreservingFiles.
    this.sessionFiles.detachPreservingFiles(sessionId);

    // Flush transcript to DB before killing PTY
    this.host.post({ type: 'finalizeTranscript', sessionId });

    // Synthetic session_end before we kill - Claude Code's hook won't fire
    this.telemetry.emitSessionEnd(sessionId);

    // Clear subagent depth - session is no longer active
    this.telemetry.clearSessionTracking(sessionId);
    this.forgetTranscriptAnchors(sessionId);

    // A second suspend that names nobody (a relocate queued behind an idle
    // pause, whose record write is skipped) keeps who paused the row first.
    const alreadySuspended = session.status === 'suspended';
    // Mark suspended BEFORE killing so the async onExit handler preserves it
    session.status = 'suspended';
    // Before the emit below, so the first paused paint already has it.
    if (options.suspendedBy !== undefined || !alreadySuspended) {
      session.suspendedBy = options.suspendedBy ?? null;
    }

    // ...and TELL the renderer now, not after the shutdown below. That await is
    // up to 1500ms for a natural exit plus another 1500ms for kill propagation,
    // and the bottom panel's tab set is `status === 'running'`
    // (derivePanelSessions), so emitting only at the end left a tab for a
    // session the user had already watched leave the board - the card gone, the
    // agent gone, a dead terminal still tabbed for seconds. A user-initiated
    // Pause never showed it because the store writes that status optimistically;
    // a main-driven suspend (move to Done, idle timeout, settings restart) had
    // no such write and wore the full delay.
    //
    // The trailing emit stays: it carries the post-shutdown session, including
    // an agent session id recovered from the final scrollback scan below.
    this.emit('session-changed', sessionId, toSession(session));

    // Resume a backpressure-paused PTY so the agent's exit-sequence output is
    // not held back during the graceful shutdown window.
    this.host.post({ type: 'releaseBackpressure', sessionIds: [sessionId] });

    if (session.pty) {
      // Posted ahead of the exit sequence and the kill, and never waited for.
      this.noteAgentProcessBeforeEnd(session, session.pty.pid);
      // Send exit sequence, wait up to 1500ms for natural exit, then
      // force-kill and wait another 1500ms for kill propagation so
      // callers that immediately delete the CWD (worktree removal on
      // move-to-Done) don't race Windows ConPTY still holding handles.
      // See session-suspend.gracefulPtyShutdown.
      await gracefulPtyShutdown({
        ptyRef: session.pty,
        exitSequence: session.exitSequence,
        consoleCloseIsGraceful: session.consoleCloseIsGraceful === true,
        emitter: this,
        sessionId,
        clearPty: () => {
          // As in kill(): a renderer's keystrokes stop reaching it from here.
          session.pty?.sealUserInput();
          session.pty = null;
        },
        killPty: safeKillPty,
      });
      // A close ends the shell at once and the agent a moment later: wait for
      // it, or a resume, a handoff's transcript read or a folder move overlaps
      // its SessionEnd hooks and transcript writes.
      if (session.consoleCloseIsGraceful === true) await this.awaitAgentExitOf([session.taskId], '[SUSPEND]');
    }

    // Last-resort: scan this PTY's output for agent session ID if not yet
    // captured. Handles Gemini printing session ID at shutdown, Codex
    // startup header missed by streaming handler, etc. Uses raw (pre-TUI)
    // scrollback so startup headers remain in scope. Skipped once the id is
    // known, and bounded otherwise: a host that is down or restarting would
    // hold the caller's task lock, and the queue's freed slot, for the
    // transport's whole request timeout. Own output only, because a respawn carries
    // the task's earlier ring over and that agent's exit summary names its own id.
    if (!this.telemetry.hasAgentSessionId(sessionId)) {
      // report-ok: a host that is down or slow, or an answer too large to send back,
      // gives no scrollback to scan. This is the last look for an agent session id,
      // and the suspend must not wait on it.
      const rawScrollback = await this.host.getRawScrollback(sessionId, { timeoutMs: SUSPEND_SCROLLBACK_SCAN_TIMEOUT_MS, ownOutputOnly: true }).catch(() => '');
      this.sessionIdManager.scanScrollback(sessionId, session.agentParser, rawScrollback, session.quotedSessionIds);
    }

    this.emit('session-changed', sessionId, toSession(session));

    // Remove from queue (queued sessions have no PTY yet) and promote
    this.sessionQueue.remove(sessionId);
    this.sessionQueue.notifySlotFreed();

    if (inFlight) await this.awaitSpawnsSettled([inFlight]);
  }

  async getScrollback(sessionId: string): Promise<string> {
    // If a geometry-changing resize just fired, the host waits for the agent
    // TUI's async repaint to land before sampling, so the replay shows the
    // frame at the fitted geometry rather than the stale pre-resize one (see
    // PtyBufferManager.waitForResizeRepaint). Skipped when the session has no
    // live PTY (suspended/killed, or queued pre-spawn): no process means no
    // SIGWINCH repaint can ever arrive, so a wait armed just before teardown
    // would only burn its deadline against a repaint that cannot come.
    // Alt-screen sessions and sessions whose byte ring spans a geometry change
    // get the parsed-grid frame, everything else the raw byte replay (see
    // PtyBufferManager.getReplaySnapshot). The reply rides the same ordered
    // channel as the session's output, so no flushed slice overtakes it.
    return this.host.getScrollback(sessionId, !!this.registry.get(sessionId)?.pty);
  }

  /**
   * A renderer's replay (`getScrollback` above), answered on that renderer's
   * port. The request still comes through here, so the host applies every
   * resize this process sent before it ahead of the sample; the answer goes on
   * the port that carries the session's output, after what was flushed before
   * the sample, which is the order the renderer's held-byte drop relies on.
   */
  getScrollbackForRenderer(sessionId: string, rendererId: number, requestId: number): Promise<ScrollbackInvokeResult> {
    return this.host.getScrollbackForRenderer(sessionId, !!this.registry.get(sessionId)?.pty, rendererId, requestId);
  }

  /**
   * The MOBILE seed frame: a snapshot of the PARSED grid from the per-session
   * headless xterm, serialized as a self-contained escape-sequence frame the
   * phone cold-replays into a fresh terminal. Unlike a raw 512KB byte replay,
   * this never drops a fullscreen TUI's write-once static cells whose drawing
   * bytes have aged out of the byte window (getScrollback serves the same
   * frame to the desktop when the session is in the alt screen).
   *
   * Keeps the same repaint settle as getScrollback, skipped likewise when no
   * live PTY can deliver a repaint, so the grid is never serialized
   * mid-repaint at a stale geometry.
   */
  async getSerializedFrame(sessionId: string): Promise<string> {
    return this.host.getSerializedFrame(sessionId, !!this.registry.get(sessionId)?.pty);
  }

  /**
   * getSerializedFrame plus the parser offset the snapshot covers, for the
   * read-stream seed. A subscriber that taps the session BEFORE asking drops
   * every 'data-tap' chunk ending at or before `barrierOffset` (the seed
   * holds it) and slices the one that straddles it, so output racing the seed
   * reaches the phone exactly once.
   *
   * `scrollbackLines` caps the history rows above the grid (default
   * SERIALIZED_SCROLLBACK_LINES; 0 is the grid alone), for a seed that would
   * not fit the wire at full depth. Each call is its own snapshot with its own
   * `barrierOffset`.
   */
  async getSeedFrame(sessionId: string, scrollbackLines?: number): Promise<SeedFrameResult> {
    return this.host.getSeedFrame(sessionId, !!this.registry.get(sessionId)?.pty, scrollbackLines);
  }

  /**
   * The UNPROCESSED byte ring, exactly as it arrived from the PTY.
   *
   * The forensics read, and the only one that can answer "did these bytes ever
   * exist?". Every other view is downstream of a parser: the transcript is
   * ANSI-stripped, the serialized frame is a re-render of the parsed grid, and
   * the renderer's xterm is a second parse of the same stream. When rows are
   * missing from a frame, all of those agree with each other whether the agent
   * omitted the rows or something here dropped them - the raw ring is what
   * separates the two.
   *
   * No settle and no slicing: a diagnostic wants the bytes as they are, not a
   * replay-shaped view of them. The exit listener reads it for the same reason
   * when it asks an adapter whether the CLI's last words name a startup
   * failure: at exit there is no process left to repaint, and what matters is
   * what the CLI wrote. Async because the ring lives in the pty host.
   *
   * `tailChars` asks the host for only the ring's end, for a reader that scans
   * only the last of it, so a session on an SSH host sends less across the
   * link. A host program from before it sends the whole ring, so such a
   * reader still cuts its own tail.
   */
  getRawScrollback(sessionId: string, options: { tailChars?: number } = {}): Promise<string> {
    return this.host.getRawScrollback(sessionId, options);
  }

  /**
   * What this launch's own PTY printed, without the ring a respawn carried over
   * from the session it replaced. A retry or a resume opens with its
   * predecessor's last lines, so reading the whole ring could take the last
   * launch's failure for this one's. The launch report and the start bound
   * (`checkPendingLaunchOutput`) classify this.
   */
  getLaunchOutput(sessionId: string): Promise<string> {
    return this.host.getOwnRawOutput(sessionId);
  }

  /**
   * The Agent Monitor's output peek: the last few meaningful rendered lines.
   *
   * Deliberately does NOT wait for a resize repaint, unlike the two readers
   * above. That settle exists so a REPLAY is never captured mid-repaint at a
   * stale width, which matters when the captured frame becomes the terminal the
   * user then looks at. The peek is a few lines of throwaway text resampled on a
   * timer, so a mid-repaint sample self-corrects on the next tick.
   */
  getOutputPeek(sessionId: string): Promise<string[]> {
    return this.host.getOutputPeek(sessionId);
  }

  /**
   * The find bar's history view: the session's agent writes its whole
   * conversation into the terminal's normal buffer, through its own keys
   * (`AgentHistoryView`). The host types them and decides when, off the screen
   * it parses (`host/history-view.ts`), so a key never lands in the wrong view.
   */
  openHistoryView(sessionId: string): Promise<HistoryViewOpenResult> {
    const session = this.registry.get(sessionId);
    if (!session || session.status !== 'running' || session.pty === null) return Promise.resolve('not-running');
    // Read now: the row can be replaced while the host waits on the agent.
    const reportFacts = {
      agentName: session.agentName,
      agentCliVersion: session.agentCliVersion,
      hostId: session.hostId,
      cliTarget: session.cliTarget,
      shell: session.shell,
    };
    return this.host.openHistoryView(sessionId).then((result) => {
      if (result === 'unrecognized-view') reportUnrecognizedHistoryView(reportFacts);
      return result;
    });
  }

  /** Put the agent back on its own screen. Nothing is typed unless the view is still open. */
  closeHistoryView(sessionId: string): void {
    if (!this.registry.get(sessionId)?.pty) return;
    this.host.post({ type: 'closeHistoryView', sessionId });
  }

  /**
   * Dev diagnostics: per-session terminal output-pipeline stats - the pending
   * (un-flushed) buffer and scrollback sizes, backpressure state (paused +
   * in-flight bytes), and whether the session is currently emitting to the
   * renderer (focused). Surfaced by the inspection server's terminal-pipeline
   * route to diagnose terminal-driven lag: a paused session with high in-flight
   * bytes, or a ballooning pending buffer, points straight at a flooding agent.
   */
  async getPipelineStats(): Promise<SessionPipelineStats[]> {
    const diagnostics = await this.host.getDiagnostics();
    const bySession = new Map(diagnostics.pipeline.map((entry) => [entry.sessionId, entry]));
    const stats: SessionPipelineStats[] = [];
    for (const session of this.registry.values()) {
      const buffer = bySession.get(session.id);
      stats.push({
        sessionId: session.id,
        taskId: session.taskId,
        status: session.status,
        focused: this.focusedSessionIds.has(session.id),
        pendingBytes: buffer?.pendingBytes ?? 0,
        scrollbackBytes: buffer?.scrollbackBytes ?? 0,
        paused: buffer?.paused ?? false,
        inFlightBytes: buffer?.inFlightBytes ?? 0,
      });
    }
    return stats;
  }

  /**
   * Dev diagnostics: one of the pty host's dev-only requests (the round-trip
   * probe, the host's own lag report, a CPU profile of its thread), for the
   * inspection server. A production host refuses every one of them.
   */
  requestPtyHostDiagnostic<M extends PtyHostDevMethod>(
    method: M,
    params: PtyHostRequestMap[M]['params'],
    timeoutMs?: number,
  ): Promise<PtyHostRequestMap[M]['result']> {
    return this.host.transport.request(method, params, timeoutMs === undefined ? undefined : { timeoutMs });
  }

  /**
   * Dev diagnostics: every dimension main and the host know for each session's
   * terminal.
   *
   * The renderer can only see its own xterm's grid, so a PTY whose geometry has
   * drifted from the grid showing it is invisible from there - and that
   * divergence is exactly the failure where a terminal opens with its content
   * wrapped or clipped and no refit ever corrects it (xterm only re-sends
   * dimensions when ITS OWN size changes, so a mismatch has no path back).
   *
   * `ptyCols`/`ptyRows` is the live PTY grid. `lastCols`/`lastRows` is the
   * geometry the bytes now in the scrollback were drawn at.
   * `lastDesktopDimensions` is the size the desktop last asked for, and
   * `pendingResize` a size stashed for a session with no PTY yet. Comparing
   * them against the renderer's grid (see the `dims` section of the
   * terminal-state route) localizes a drift to a specific layer instead of
   * leaving it to be inferred from pixels.
   */
  async getTerminalDimensions(): Promise<SessionTerminalDimensions[]> {
    const diagnostics = await this.host.getDiagnostics();
    const bySession = new Map(diagnostics.dimensions.map((entry) => [entry.sessionId, entry]));
    const rows: SessionTerminalDimensions[] = [];
    for (const session of this.registry.values()) {
      const buffer = bySession.get(session.id);
      const desktop = this.lastDesktopDimensions.get(session.id) ?? null;
      const pending = this.pendingResizes.get(session.id) ?? null;
      rows.push({
        sessionId: session.id,
        taskId: session.taskId,
        status: session.status,
        ptyCols: session.pty?.cols ?? null,
        ptyRows: session.pty?.rows ?? null,
        lastCols: buffer?.lastCols ?? null,
        lastRows: buffer?.lastRows ?? null,
        lastDesktopCols: desktop?.cols ?? null,
        lastDesktopRows: desktop?.rows ?? null,
        pendingResizeCols: pending?.cols ?? null,
        pendingResizeRows: pending?.rows ?? null,
        pendingRepaintAt: buffer?.pendingRepaintAt ?? null,
        pendingRepaintStacked: buffer?.pendingRepaintStacked ?? false,
        inAltScreen: buffer?.inAltScreen ?? false,
        geometryChangedAtRingIndex: buffer?.geometryChangedAtRingIndex ?? null,
      });
    }
    return rows;
  }

  getSession(sessionId: string): Session | undefined {
    return this.registry.getSession(sessionId);
  }

  /**
   * Ids of the running sessions whose agent runs on this computer, the ones an
   * app restart would stop. A session on an SSH host is left out: a quit leaves
   * it running and the next launch takes it back. So is one hidden until adopted.
   */
  localRunningSessionIds(): string[] {
    const sessionIds: string[] = [];
    for (const session of this.registry.values()) {
      if (session.status !== 'running') continue;
      if (isOnSshHost(session) || this.isHiddenUntilAdopted(session.id)) continue;
      sessionIds.push(session.id);
    }
    return sessionIds;
  }

  listSessions(): Session[] {
    const sessions = this.registry.listSessions();
    if (this.hiddenUntilAdopted.size === 0) return sessions;
    return sessions.filter((session) => !this.hiddenUntilAdopted.has(session.id));
  }

  /** Registry rows carrying `agentName`, for the cross-project Agent Monitor.
   *  See SessionRegistry.listManagedSummaries for why this is separate from listSessions. */
  listManagedSummaries(): ManagedSessionSummary[] {
    const summaries = this.registry.listManagedSummaries();
    if (this.hiddenUntilAdopted.size === 0) return summaries;
    return summaries.filter((summary) => !this.hiddenUntilAdopted.has(summary.id));
  }

  /** Return cached usage data for all sessions (survives renderer reloads). */
  getUsageCache(): Record<string, SessionUsage> {
    return this.withoutHidden(this.telemetry.getUsageCache());
  }

  /**
   * The transcript path the session's agent last reported in its live usage,
   * or null. A reader passes it as `reportedPath`: an agent can keep writing a
   * resumed conversation outside the folder the cwd maps to.
   */
  getReportedTranscriptPath(sessionId: string): string | null {
    return this.telemetry.getReportedTranscriptPath(sessionId);
  }

  /**
   * The transcript path the session's agent has reported by either of its two
   * reports: the status line's (`getReportedTranscriptPath`), else the
   * SessionStart hook's while the session is still on the conversation that
   * hook named. For a session record written after its agent started, an early
   * agent adopted once its worktree's setup script ends: its hook fired while
   * it was hidden, with no record to write to.
   *
   * Either one is a path on this computer. The cached usage holds the status
   * line's path as the CLI wrote it, a Linux path for a CLI in a WSL distro, so
   * it is mapped here as `usageOnHost` maps it for the `'usage'` listener. The
   * hook's was mapped when it was kept.
   */
  getAgentReportedTranscriptPath(sessionId: string): string | null {
    const session = this.registry.get(sessionId);
    const fromStatusLine = this.telemetry.getReportedTranscriptPath(sessionId);
    if (fromStatusLine) return hostPathForTarget(fromStatusLine, placeFromStored(session?.cliTarget ?? null));
    const fromHook = session?.sessionStartTranscript;
    return fromHook && fromHook.agentSessionId === session.agentSessionId ? fromHook.transcriptPath : null;
  }

  /**
   * A SessionStart hook named its conversation's transcript file. Kept on the
   * row and announced (`'transcript-path'`) when it speaks for this session's
   * own conversation, so the session record holds a path the agent reported
   * even when its status line reports none before the session ends. Records
   * of never-turned sessions reached a restart that way, and the resume check
   * then had nothing to prove the conversation gone from (Sentry DESKTOP-2M;
   * see `persistHookTranscriptPath`).
   *
   * Announced on every such hook, not once: the record's write only fills an
   * empty path, so a repeat costs one statement that changes nothing.
   *
   * Passed over:
   *  - a hook that names another conversation. Every process started with the
   *    session's `--settings` fires it, and Claude Code's background daemon
   *    runs an empty spare beside the conversation it moved.
   *  - a Command Terminal and a workflow's own agent, which have no record.
   *  - a session on a host (#913). Its hook payload is the host's word, and a
   *    path from it would be opened on this computer. The resume check answers
   *    `unknown` for a host whatever a row holds.
   */
  private noteSessionStartTranscriptPath(sessionId: string, agentSessionId: string, transcriptPath: string): void {
    const session = this.registry.get(sessionId);
    if (!session || session.transient || session.hostId) return;
    if (session.agentSessionId !== agentSessionId) return;
    // A CLI in a WSL distro reports its Linux path, as its status line does (`usageOnHost`).
    const pathOnThisMachine = hostPathForTarget(transcriptPath, placeFromStored(session.cliTarget ?? null));
    session.sessionStartTranscript = { agentSessionId, transcriptPath: pathOnThisMachine };
    this.emit('transcript-path', sessionId, pathOnThisMachine);
  }

  /**
   * The first effort level a session's agent reported after it launched, or
   * null. Read with the live level by `resolveReportedEffort`.
   */
  getFirstReportedEffort(sessionId: string): string | null {
    return this.telemetry.getFirstReportedEffort(sessionId);
  }

  /**
   * Upsert a partial SessionUsage entry for a session. Thin wrapper
   * around SessionTelemetry.setSessionUsage for external callers.
   */
  setSessionUsage(sessionId: string, partial: Partial<SessionUsage>): void {
    this.telemetry.setSessionUsage(sessionId, partial);
  }

  /**
   * Record a Command Terminal's auto-derived name (`CommandTerminalNamer`), or
   * the name a resume seeds it with.
   *
   * First write wins, so a later re-derivation cannot silently rename a
   * terminal the user already knows by name, and a terminal the user named
   * (or cleared) refuses it outright, which also covers a naming call still in
   * flight when the user renamed. An applied name is announced on
   * 'session-changed', which carries it to the renderer's replica (the window
   * title reads it there), the Agent Monitor, and a phone's board feed.
   * Returns whether it applied; unknown or non-transient sessions are ignored.
   */
  setCommandTerminalLabel(sessionId: string, label: string): boolean {
    const session = this.registry.get(sessionId);
    if (!session || !isCommandTerminalSession(session)) return false;
    if (session.commandTerminalLabel || session.commandTerminalNamedByUser) return false;
    const trimmed = label.trim();
    if (!trimmed) return false;
    session.commandTerminalLabel = trimmed;
    this.emit('session-changed', sessionId, toSession(session));
    return true;
  }

  /**
   * The user renames a Command Terminal. Unlike the derived name this replaces
   * whatever the terminal is called, and a null, empty or slot-title name
   * clears it back to "Command Terminal N" (`normalizeCommandTerminalName`).
   * Either way the terminal is marked named by the user, so the namer never
   * names it afterward. Announced once on 'session-changed'; returns whether
   * the name changed. Unknown or non-Command-Terminal sessions are refused.
   */
  renameCommandTerminal(sessionId: string, name: string | null): boolean {
    const session = this.registry.get(sessionId);
    if (!session || !isCommandTerminalSession(session)) return false;
    const label = normalizeCommandTerminalName(name, session.commandTerminalSlot, translateText);
    const changed = (session.commandTerminalLabel ?? null) !== label;
    if (!changed && session.commandTerminalNamedByUser) return false;
    session.commandTerminalLabel = label;
    session.commandTerminalNamedByUser = true;
    this.emit('session-changed', sessionId, toSession(session));
    return changed;
  }

  /**
   * Record where a Command Terminal's checkout actually sits now.
   *
   * The spawn stamps the branch it checked out, but the main checkout's HEAD is
   * shared with the user's own git usage, non-worktree task spawns, and every
   * other terminal, so that stamp goes stale the moment any of them moves it.
   * The renderer re-derives the branch from live HEAD (on reattach and on every
   * watcher fire) and mirrors it here, so the Monitor row and a post-reload
   * adopt name the branch the repo is on. LAST write wins, the opposite of the
   * label: HEAD moves, and the newest reading is the true one. Blank values and
   * unknown or non-transient sessions are ignored.
   */
  setCommandTerminalBranch(sessionId: string, branch: string): void {
    const session = this.registry.get(sessionId);
    if (!session || !isCommandTerminalSession(session)) return;
    const trimmed = branch.trim();
    if (!trimmed) return;
    session.commandTerminalBranch = trimmed;
  }

  /** Return cached activity state for all sessions (survives renderer reloads). */
  getActivityCache(): Record<string, ActivityState> {
    return this.withoutHidden(this.telemetry.getActivityCache());
  }

  /** Return the latest ActivityReason for a session, or null if unknown. */
  getActivityReason(sessionId: string): ActivityReason | null {
    const reason = this.telemetry.getActivityReason(sessionId);
    return reason && this.withStoppedMark(sessionId, reason);
  }

  /**
   * Say whether the board has stopped this task (`automations/stopped-mark.ts`,
   * which decides from the run log). Keyed on the task, not the session: a
   * resume gives the same stop a new session. A change goes out as a
   * reason-only refresh on the task's idle session, because the idle's own push
   * left before the turn-end rows ran. A session that is not idle shows it at
   * its next idle.
   *
   * `'turn'` lasts until the agent's next turn begins: that turn's idle lands
   * before its pass has judged it, and a mark that said stopped there would
   * claim something nobody knows yet. Its pass sets the stop again if it holds,
   * so a `'turn'` stop read from the log while that turn runs counts for
   * nothing: the pass that read it can finish after the turn began.
   * `'visit'` is a spent row's, which no later turn can change.
   */
  setTaskStopped(taskId: string, stop: TaskStop | null): void {
    const wasStopped = this.stoppedTasks.has(taskId);
    const activities = this.telemetry.getActivityCache();
    const sessions = this.registry.listByTaskId(taskId);
    const turnRunning = sessions.some((session) => isActive(activities[session.id]));
    const standing = stop === 'turn' && turnRunning ? null : stop;
    if (standing === null) this.stoppedTasks.delete(taskId);
    else this.stoppedTasks.set(taskId, standing);
    if (wasStopped === (standing !== null)) return;
    for (const session of sessions) {
      // activity-state-ok: granular, only an idle reason carries the flag.
      if (activities[session.id] !== 'idle' || this.hiddenUntilAdopted.has(session.id)) continue;
      const reason = this.getActivityReason(session.id);
      if (reason) this.emit('activity-reason', session.id, 'idle', reason);
    }
  }

  /** The reason with `stopped` set or left off, for a finished turn only. */
  private withStoppedMark(sessionId: string, reason: ActivityReason): ActivityReason {
    if (reason.kind !== 'idle') return reason;
    const taskId = this.registry.get(sessionId)?.taskId;
    return taskId !== undefined && this.stoppedTasks.has(taskId) ? { ...reason, stopped: true } : reason;
  }

  /** The agent began a turn, so a stop that lasts one turn is unknown until that turn is judged. */
  private releaseTurnStop(sessionId: string): void {
    const taskId = this.registry.get(sessionId)?.taskId;
    if (taskId !== undefined && this.stoppedTasks.get(taskId) === 'turn') this.stoppedTasks.delete(taskId);
  }

  /**
   * Is the turn that ended at `workSerial` (a `TurnEndedPayload`'s) still the
   * session's latest? Any work the agent reports after it (a prompt, a tool, a
   * subagent) moves the serial, so a turn the user began after that turn end
   * makes this false even once it has failed or been interrupted back to idle,
   * which emits no turn end of its own. PTY output does not move it, so an
   * agent's trailing paint never does. An unknown session is never the same
   * turn.
   */
  isLatestTurn(sessionId: string, workSerial: number): boolean {
    const current = this.telemetry.getWorkSerial(sessionId);
    return current !== undefined && current === workSerial;
  }

  /**
   * The session's work serial now (`SessionEngineState.workSerial`), or
   * undefined for an unknown session. A turn end abandoned for newer work is
   * re-judged under it once that work ended with no turn end of its own
   * (`abandoned-turns.ts`).
   */
  currentWorkSerial(sessionId: string): number | undefined {
    return this.telemetry.getWorkSerial(sessionId);
  }

  /**
   * Is the session's latest turn over, its end reported held: its agent's Stop
   * landed, and only background work the turn left running keeps it thinking
   * (`'turn-ended-held'`)? Its agent sits at its prompt and takes input.
   */
  isTurnHeldByBackgroundWork(sessionId: string): boolean {
    return this.telemetry.isTurnHeldByBackgroundWork(sessionId);
  }

  /**
   * The named background shells the activity engine still holds the session
   * for: live by the watcher's last look, never an exempt service. Narrower
   * than `getOpenWork().backgroundShells`, which also keeps a shell the engine
   * drained on a guess until its real end arrives.
   */
  getHeldBackgroundShellIds(sessionId: string): string[] {
    return this.telemetry.getHeldBackgroundShellIds(sessionId);
  }

  /** A background shell's output file as this computer can open it, or null when there is none to read. */
  private backgroundShellOutputFile(sessionId: string, shellId: string): string | null {
    const session = this.registry.get(sessionId);
    if (!session) return null;
    // A CLI in a WSL distro (`cliTarget`) keeps these files in the distro.
    return session.agentParser?.runtime?.backgroundShells?.resolveOutputFile({
      cwd: session.cwd,
      shellId,
      cliTarget: session.cliTarget,
      reportedPath: this.telemetry.getReportedShellOutputPath(sessionId, shellId),
    }) ?? null;
  }

  /**
   * How many bytes a background shell's output file holds, or null when the
   * agent keeps none Kangentic can find. A hint for a person or an agent
   * reading about the shell, never a hang signal: a gate that redirects to its
   * own log holds 0 bytes here while it runs fine.
   */
  async getBackgroundShellOutputBytes(sessionId: string, shellId: string): Promise<number | null> {
    const outputFile = this.backgroundShellOutputFile(sessionId, shellId);
    if (!outputFile) return null;
    try {
      return (await fsPromises.stat(outputFile)).size;
    } catch {
      // report-ok: the shell's output file is not there, which is the documented null.
      return null;
    }
  }

  /**
   * Where the session's latest stamped turn began in its transcript, or null
   * when that is not known. A turn end consumes its turn's entry
   * (`takeTurnAnchor`); one that ended any other way (a watchdog, an idle hint)
   * leaves it here until the next turn starts, so a reader can ask whether
   * that turn wrote a reply of its own.
   */
  currentTurnAnchor(sessionId: string): TranscriptAnchor | null {
    return this.turnTranscriptAnchors.get(sessionId)?.anchor ?? null;
  }

  /**
   * When the session's current turn began as work: at its spawn, or when new
   * input took it out of idle. Null for an unknown session or one with no turn
   * yet. A plan approval re-stamps `turnStartedAt` but not this: the approval's
   * plan-exit move commits before that re-stamp when the task lock is free, so
   * the re-stamp would place the turn in the column the move just entered. The
   * agent's own "next" is judged from here (`kangentic_move_task`).
   */
  workTurnStartedAt(sessionId: string): number | null {
    return this.workTurnStarts.get(sessionId) ?? null;
  }

  /**
   * Is this a tool event from an internal CLI agent, which the activity engine
   * only logs (`ActivityEngine.isInternalAgentEvent`)? The turn-end runner asks
   * it of an interrupt, which is the user's work unless nobody saw that agent.
   */
  isInternalAgentEvent(sessionId: string, event: SessionEvent): boolean {
    return this.telemetry.isInternalAgentEvent(sessionId, event);
  }

  /**
   * Had this session's agent left plan mode by `atMs` (epoch ms, the app's
   * clock): it reported plan mode, then reported being out of it, and had not
   * reported re-entering it by then. False when it never reported plan mode or
   * reports no mode at all (`SessionEvent.planMode`).
   */
  hadLeftPlanModeBy(sessionId: string, atMs: number): boolean {
    return this.telemetry.hadLeftPlanModeBy(sessionId, atMs);
  }

  /**
   * Whether this session's agent last reported being in plan mode, or null when
   * it has reported nothing since it started or resumed, or reports no mode at
   * all. An approved ExitPlanMode counts as a report that it left.
   */
  reportedPlanMode(sessionId: string): boolean | null {
    return this.telemetry.reportedPlanMode(sessionId);
  }

  /**
   * Assert that this session's current idle is authoritative - the caller knows
   * from outside the hook stream that the agent is parked and started no work.
   * Used by the settings-change restart, whose resumed session sends no prompt
   * but whose `--resume` context reload would otherwise trip the status
   * heartbeat's force-thinking recovery. See `ActivityEngine.markIdleAuthoritative`.
   */
  markIdleAuthoritative(sessionId: string): void {
    this.telemetry.markIdleAuthoritative(sessionId);
  }

  /**
   * The session's agent marked these background shells as services it leaves
   * running after its turn (the `kangentic_mark_background_service` MCP tool).
   * See `ActivityEngine.markBackgroundShellsAsServices`. Null when no running
   * session has this id. A row that exited keeps its engine state, so the
   * status check, not the row's presence, is what keeps a late mark from
   * ending a dead session's held turn and firing its turn-end automations.
   */
  markBackgroundShellsAsServices(sessionId: string, shellIds: readonly string[]): BackgroundShellServiceOutcome[] | null {
    if (this.registry.get(sessionId)?.status !== 'running') return null;
    return this.telemetry.markBackgroundShellsAsServices(sessionId, shellIds);
  }

  /**
   * Whether this session's agent reports its background commands
   * (`AgentAdapter.backgroundCommands`, stamped on the row at spawn). The MCP
   * server offers `kangentic_mark_background_service` only then: for any other
   * agent nothing ever starts a tracked shell, so a mark could only park an id.
   */
  reportsBackgroundCommands(sessionId: string): boolean {
    return this.registry.get(sessionId)?.reportsBackgroundCommands === true;
  }

  /**
   * Whether this session's history file may turn the PTY tracker off
   * (`sessionHistory.suppressesPtyFallback`, default true). False for a file
   * that reports only part of the activity beside hooks (Codex's rollout).
   */
  private historySuppressesPtyFallback(sessionId: string): boolean {
    return this.registry.get(sessionId)?.agentParser?.runtime?.sessionHistory?.suppressesPtyFallback !== false;
  }

  /**
   * Whether events the session's PTY stream parser reports may turn the PTY
   * tracker off (`streamOutput.suppressesPtyFallback`, default true). False for
   * a parser that reports only the waits beside hooks (Goose's and Codex's
   * program status).
   */
  private streamSuppressesPtyFallback(sessionId: string): boolean {
    return this.registry.get(sessionId)?.agentParser?.runtime?.streamOutput?.suppressesPtyFallback !== false;
  }

  /** Return cached ActivityReason for all sessions (HMR/full-reload reconcile). */
  getActivityReasonsCache(): Record<string, ActivityReason> {
    const reasons = this.withoutHidden(this.telemetry.getActivityReasonsCache());
    return Object.fromEntries(Object.entries(reasons).map(([sessionId, reason]) => [sessionId, this.withStoppedMark(sessionId, reason)]));
  }

  /**
   * Rich activity stats snapshot for the debug overlay (Developer tab).
   * Returns null for unknown sessions.
   */
  getActivityStatsSnapshot(sessionId: string): ActivityStatsSnapshot | null {
    return this.telemetry.getActivityStatsSnapshot(sessionId);
  }

  /** Return cached events for a specific session (survives renderer reloads). */
  getEventsForSession(sessionId: string): SessionEvent[] {
    return this.telemetry.getEventsForSession(sessionId);
  }

  /**
   * What the session still has open: tool calls with no end, background shells
   * it waits on, subagents left running past a turn end. Read from the hook
   * events, never from the activity engine's display state, whose resets are
   * not evidence that any of it ended (`open-work-ledger.ts`).
   */
  getOpenWork(sessionId: string): OpenWork {
    return this.telemetry.getOpenWork(sessionId);
  }

  /**
   * Whether the activity engine holds the session at a permission prompt. A
   * prompt takes typed keys and pasted text as its answer, so automated keys
   * and a pasted file both wait for it to close. Claude Code was seen leaving
   * bracketed paste on with a prompt open, so this is the signal a paste reads
   * besides the paste mode.
   */
  permissionPromptOpen(sessionId: string): boolean {
    // activity-state-ok: granular, a permission prompt is the one state that
    // must never take keys or a paste.
    return this.telemetry.getSessionActivity(sessionId) === 'permission';
  }

  /**
   * Why Kangentic may not type into this session right now, or null when it
   * may. Every automated keystroke asks first (`automated-keys-guard.ts`): a
   * permission prompt takes typed keys as its answer, so an Enter would approve
   * a tool call nobody saw. The engine's permission flag is one signal, and a
   * tool call with no end is the other: the flag has been cleared early (a
   * parallel subagent's start) with the prompt still on screen.
   */
  automatedKeysBlocker(sessionId: string): string | null {
    if (this.permissionPromptOpen(sessionId)) return 'a permission prompt is open';
    // An agent that reports its start and has not may be at a screen its CLI draws
    // before it runs: Claude's bypass warning or trust prompt, whose focused choice
    // is "No, exit", so an automated Enter there ends Claude. The submit scheduler's
    // 30 s fallback could type a column message into one (read from the code, beside
    // Sentry DESKTOP-2E). The keys wait for the start.
    const session = this.registry.get(sessionId);
    if (session && launchOwesAgentSign(session)) return 'the agent has not shown it started';
    const openCall = this.telemetry.getOpenWork(sessionId).toolCalls[0];
    if (openCall) return `the ${openCall.tool} tool call has not ended`;
    return null;
  }

  /**
   * True while the session's shell holds no agent yet, so keys typed now would go into
   * the shell. `launchOwesAgentSign` says it for an agent that reports its start. Any
   * other (Codex) shows only the typed line running, and a slow shell takes up to
   * `UNRUN_LINE_CEILING_MS` to run it. A shell whose clear is not recognized never shows
   * that, so the launched program under the shell ends the hold too. Any other process does
   * not while the launch is waited on: a profile runs a prompt theme, conda or git, and the
   * keys would go into the shell. Where the program cannot be found (WSL, an SSH host, the
   * background-shell watcher off, a CLI that runs as `node`) the hold ends with the launch's
   * own wait.
   */
  private async isShellWithoutAgent(session: ManagedSession): Promise<boolean> {
    if (!session.agentParser || !typedLineUnseen(session)) return false;
    const shellPid = session.pty?.pid;
    const rows = shellPid && this.canTreeJudgeAgent(session) ? await this.listProcesses() : [];
    // Asked again: the line can run during the listing.
    if (!typedLineUnseen(session)) return false;
    if (shellPid && agentProcessPresenceOf(rows, shellPid) === 'absent') return true;
    return this.isLaunchLinePending(session.id) && !(shellPid && isLaunchedProgramUnder(rows, shellPid, session.agentCliPath));
  }

  /**
   * What automated keys must wait for that main cannot read from its own state, or null:
   * a shell that has not started the agent (`isShellWithoutAgent`), or a prompt on the
   * screen its CLI reports through no hook (`AgentParser.promptHoldingKeys`). Asked beside
   * `automatedKeysBlocker`, which reads what main holds, while the screen and the process
   * table live in the pty host. `settle` is false because nothing is resizing. Never rejects.
   */
  async automatedKeysScreenBlocker(sessionId: string): Promise<string | null> {
    const session = this.registry.get(sessionId);
    if (session?.pty && await this.isShellWithoutAgent(session)) return 'the shell has not started the agent';
    const parser = session?.agentParser;
    if (!session?.pty || !parser?.promptHoldingKeys) return null;
    try {
      const { frame } = await this.host.getSeedFrame(sessionId, false, 0);
      return parser.promptHoldingKeys(frame);
    } catch (error) {
      // An unread screen holds nothing back, as before this check.
      sessionManagerReporter.report(error, { tags: { stage: 'screen_prompt_read' } });
      return null;
    }
  }

  /**
   * Cumulative ToolEnd count for this run of a session. Tracked independently
   * of the bounded event cache so captureSessionMetrics can write a faithful
   * tool_call_count even after the cache has rolled past 500 events. Per run on
   * purpose: it is written to this run's record, and the task summary sums
   * records. The count across runs is the stamped `usage.toolCallCount`.
   */
  getToolCallCount(sessionId: string): number {
    return this.telemetry.getToolCallCount(sessionId);
  }

  /**
   * Per-tool aggregate snapshot for this run of a session. Used by
   * captureSessionMetrics to persist a JSON breakdown so the completed task
   * view can render a per-tool table for archived tasks. Per run for the
   * same reason as getToolCallCount; see refreshToolBreakdownAcrossRuns.
   */
  getToolBreakdown(sessionId: string): PerToolStat[] {
    return this.telemetry.getToolBreakdown(sessionId);
  }

  /**
   * The per-tool table the context bar's tool-call popover shows: the session
   * track's earlier runs, read fresh from their records, merged by tool name
   * with this run's live rows. Not a plain read: the fresh read also refreshes
   * the earlier-run count the pill adds, and re-emits the usage when that
   * count changed, so a write that landed on an earlier record after the spawn
   * (a run-end backfill, a Tokens fill) reaches both views together.
   */
  refreshToolBreakdownAcrossRuns(sessionId: string): PerToolStat[] {
    const liveRows = this.telemetry.getToolBreakdown(sessionId);
    const refreshed = this.refreshEarlierRunTotals(sessionId);
    if (!refreshed) return liveRows;
    return mergeToolBreakdowns([refreshed.totals.toolBreakdown, liveRows]);
  }

  /**
   * Context-compaction count for a session's current run (Claude PreCompact
   * hook). Per-run; captureSessionMetrics persists it so the per-task lifetime
   * rollup can SUM it across the task's session records.
   */
  getCompactionCount(sessionId: string): number {
    return this.telemetry.getCompactionCount(sessionId);
  }

  /** Return cached events for all sessions (survives renderer reloads). */
  getEventsCache(): Record<string, SessionEvent[]> {
    return this.withoutHidden(this.telemetry.getEventsCache());
  }

  /**
   * Map of sessionId -> true for every session whose agent is on screen
   * (`markAgentReady`). Unscoped (the set is tiny). Lets the renderer rebuild
   * `sessionFirstOutput` after an HMR reload so a running session that already
   * produced output is not flashed back to its "Starting agent..." boot state.
   */
  getFirstOutputCache(): Record<string, boolean> {
    const result: Record<string, boolean> = {};
    for (const sessionId of this.firstOutputTracker.snapshot()) {
      if (!this.hiddenUntilAdopted.has(sessionId)) result[sessionId] = true;
    }
    return result;
  }

  /** Return cached usage data filtered to a specific project. */
  getUsageCacheForProject(projectId: string): Record<string, SessionUsage> {
    return filterCacheByProject(
      this.getUsageCache(),
      (sessionId) => this.registry.getSessionProjectId(sessionId),
      projectId,
    );
  }

  /** Return cached activity state filtered to a specific project. */
  getActivityCacheForProject(projectId: string): Record<string, ActivityState> {
    return filterCacheByProject(
      this.getActivityCache(),
      (sessionId) => this.registry.getSessionProjectId(sessionId),
      projectId,
    );
  }

  /** Return cached ActivityReason filtered to a specific project. */
  getActivityReasonsCacheForProject(projectId: string): Record<string, ActivityReason> {
    return filterCacheByProject(
      this.getActivityReasonsCache(),
      (sessionId) => this.registry.getSessionProjectId(sessionId),
      projectId,
    );
  }

  /** Return cached events filtered to a specific project. */
  getEventsCacheForProject(projectId: string): Record<string, SessionEvent[]> {
    return filterCacheByProject(
      this.getEventsCache(),
      (sessionId) => this.registry.getSessionProjectId(sessionId),
      projectId,
    );
  }

  /** Return the projectId for a given session, or undefined if not found. */
  getSessionProjectId(sessionId: string): string | undefined {
    return this.registry.getSessionProjectId(sessionId);
  }

  /** Return the taskId for a given session, or undefined if not found. A
   *  Command Terminal's is synthetic (its process tag, no task row); ask
   *  `getCommandTerminalSlot` first wherever that matters. */
  getSessionTaskId(sessionId: string): string | undefined {
    return this.registry.getSessionTaskId(sessionId);
  }

  /** The task a Design agent session designs for (#1370); undefined for any other session. */
  getDesignAgentFor(sessionId: string): string | undefined {
    return this.registry.getSession(sessionId)?.designAgentFor ?? undefined;
  }

  /**
   * Whether a session that has exited lost its agent with nobody asking for it: no
   * stop of ours, no SessionEnd from the agent (a typed `/exit` sends one), no quit
   * and no lost pty host, which reports itself. Asked from an `exit` listener, where
   * the row is still held. The exit's own `intentional` flag cannot answer it: an
   * agent that died and left its shell open is ended by the absence sweep, through
   * `kill()`.
   */
  agentDiedUnasked(sessionId: string): boolean {
    const session = this.registry.get(sessionId);
    if (!session || session.status !== 'exited' || isShuttingDown()) return false;
    if (session.exitCode === PTY_HOST_LOST_EXIT_CODE || typeof session.agentAnnouncedEndAt === 'number') return false;
    return endedOnItsOwn(session);
  }

  /** The session's Command Terminal slot, or undefined when the session is
   *  unknown or not a Command Terminal (a task's agent, a workflow agent). */
  getCommandTerminalSlot(sessionId: string): string | undefined {
    const session = this.registry.getSession(sessionId);
    if (!session || !isCommandTerminalSession(session)) return undefined;
    return session.commandTerminalSlot ?? undefined;
  }

  /** The name of a project's live Command Terminal in `slot`, in English: an agent reads it. */
  getCommandTerminalName(projectId: string, slot: string): string | undefined {
    const session = this.findLiveCommandTerminalSession(projectId, slot);
    if (!session) return undefined;
    return commandTerminalDisplayName(session.commandTerminalLabel, slot);
  }

  /**
   * The live (running or queued) Command Terminal session in a project's slot,
   * or undefined. A Command Terminal's Browser pane is keyed by its project and
   * slot, which outlive any one session id (a branch switch or a resume in
   * place respawns the slot under a new id).
   */
  findLiveCommandTerminalSession(projectId: string, slot: string): Session | undefined {
    return findLiveCommandTerminalSession(this.registry.listSessions(), projectId, slot);
  }

  /** Return the adapter name (e.g. "claude", "codex") for a given session,
   *  or undefined if not found or the spawn predates agentName tracking. */
  getSessionAgentName(sessionId: string): string | undefined {
    return this.registry.getSessionAgentName(sessionId);
  }

  /** The keys that move the session's agent prompt cursor to the end of the input
   *  (`AgentAdapter.promptEndKeys`), or '' for a shell or an unmeasured agent. */
  getPromptEndKeys(sessionId: string): string {
    return this.registry.get(sessionId)?.agentParser?.promptEndKeys ?? '';
  }

  /**
   * Whether an Enter on this session should show up as a turn starting: it is
   * idle, and its agent's activity comes only from hooks, so a submit fires one.
   * False mid-turn, where a submitted message queues and starts no turn, at a
   * permission prompt, and for an agent read from the PTY, whose hooks may never
   * flow. The paste engine reads this to decide whether output alone proves a
   * submit.
   */
  expectsTurnAfterSubmit(sessionId: string): boolean {
    const activityKind = this.registry.get(sessionId)?.agentParser?.runtime?.activity?.kind;
    return activityKind === 'hooks' && this.telemetry.getSessionActivity(sessionId) === 'idle';
  }

  /**
   * Whether the session's agent queues a message pasted mid-turn and takes it
   * in that turn (`AdapterRuntimeStrategy.pasteQueuesMidTurn`). False for a
   * shell or an agent that has not said so.
   */
  pasteQueuesMidTurn(sessionId: string): boolean {
    return this.registry.get(sessionId)?.agentParser?.runtime?.pasteQueuesMidTurn === true;
  }

  /** The text the session's agent shows for a paste this long (`AdapterRuntimeStrategy.longPasteShownAs`), or undefined. */
  pasteShownAs(sessionId: string, characters: number): RegExp | undefined {
    const longPaste = this.registry.get(sessionId)?.agentParser?.runtime?.longPasteShownAs;
    return longPaste && characters > longPaste.overCharacters ? longPaste.pattern : undefined;
  }

  /**
   * The folder the session's command was built for, which its agent works in.
   * Differs from `Session.cwd` when the PTY started in the home folder and the
   * shell moved into this one (a UNC path under cmd).
   */
  getSessionCommandCwd(sessionId: string): string | undefined {
    return this.registry.get(sessionId)?.commandCwd;
  }

  /** Where the session's CLI runs when it is not this machine (a WSL distro), or null. */
  getSessionCliTarget(sessionId: string): StoredCliTarget | null {
    return this.registry.get(sessionId)?.cliTarget ?? null;
  }

  /** What deciding where the session's printed paths live needs, or null for an unknown session. */
  getSessionPathContext(sessionId: string): { shell: string; commandCwd: string; cliTarget: StoredCliTarget | null; projectId: string } | null {
    const session = this.registry.get(sessionId);
    if (!session) return null;
    return {
      shell: session.shell,
      commandCwd: session.commandCwd,
      cliTarget: session.cliTarget ?? null,
      projectId: session.projectId,
    };
  }

  /**
   * Whether the session's program turned bracketed paste (mode 2004) on, as
   * the pty host last reported it. Null when nothing reported it yet, or the
   * session runs on an SSH host whose program predates the report: a caller
   * brackets then, as a paste always did.
   */
  bracketedPasteMode(sessionId: string): boolean | null {
    return this.bracketedPasteModes.get(sessionId) ?? null;
  }

  /**
   * A status line's usage with its transcript path as this machine reads it. A
   * CLI in a WSL distro reports its Linux path, which every reader of the
   * usage cache (the metrics refine, the resume guard) would find missing.
   */
  private usageOnHost(sessionId: string, usage: SessionUsage): SessionUsage {
    if (!usage.transcriptPath) return usage;
    const place = placeFromStored(this.registry.get(sessionId)?.cliTarget ?? null);
    if (!place) return usage;
    return { ...usage, transcriptPath: hostPathForTarget(usage.transcriptPath, place) };
  }

  /** The resolved permission mode the session spawned under, or null when the
   *  spawn passed none (a Command Terminal) or the session is unknown. */
  getSessionPermissionMode(sessionId: string): PermissionMode | null {
    return this.registry.getSessionPermissionMode(sessionId);
  }

  /**
   * Register a suspended placeholder session for a task whose pause was held
   * (the user's or Kangentic's, `isHeldPause`) before app restart. The placeholder has no PTY but makes the renderer
   * show "Paused" state and the "Resume session" button.
   *
   * Idempotent per task: returns null, inserting and emitting nothing, when
   * the task already holds a live or suspended row (see
   * `SessionRegistry.registerSuspendedPlaceholder` for the contract). An
   * exited row is replaced, and its per-session caches are cleared here the
   * way `remove()` clears them, minus the kill and the on-disk file deletion
   * the row no longer needs.
   *
   * Emits `session-changed` so the renderer's onStatus listener evicts any
   * stale prior session entry for the same taskId immediately. Without this
   * push the renderer would only learn about the placeholder via the next
   * syncSessions(), leaving a window where stale sessions[] entries from
   * before a project switch can mask the real placeholder state.
   */
  registerSuspendedPlaceholder(input: SuspendedPlaceholderInput): Session | null {
    const exitedRows = this.registry.listByTaskId(input.taskId).filter((row) => row.status === 'exited');
    const session = this.registry.registerSuspendedPlaceholder(input);
    if (!session) return null;
    // The registry inserted, so every pre-existing row was exited and is gone
    // from the map; drop what the other modules still hold for those ids.
    for (const exitedRow of exitedRows) {
      this.sessionIdManager.removeSession(exitedRow.id);
      disposeAdapterAttachment(exitedRow);
      this.sessionFiles.removeSession(exitedRow.id);
      this.clearSessionCaches(exitedRow.id);
      // A row that leaves the registry announces it, here as in remove(): the
      // placeholder's own status push below makes it the task's only row in the
      // renderer, but only a removal push drops the evicted id's per-session
      // map entries (usage, activity, events) with it.
      this.emit('session-removed', exitedRow.id, toSession(exitedRow));
    }
    this.emit('session-changed', session.id, session);
    return session;
  }

  /** Check whether a session (any status) already exists for a given task. */
  hasSessionForTask(taskId: string): boolean {
    return this.registry.hasSessionForTask(taskId);
  }

  /**
   * Find the first live (running/queued) Session for a task. Used by
   * reconcileTaskSessionRef to heal `task.session_id` drift when the
   * registry still holds a live PTY for the task but the DB pointer was
   * cleared (or points at a now-suspended id).
   */
  findLiveSessionByTaskId(taskId: string): Session | undefined {
    const session = this.registry.findLiveSessionByTaskId(taskId);
    // A session launched hidden is not the task's until its spawn adopts it.
    if (session && this.hiddenUntilAdopted.has(session.id)) return undefined;
    return session;
  }

  /**
   * Whether the task has an agent worth preserving state for: a live session
   * that is NOT already being killed. See `SessionRegistry.hasLiveSessionForTask`.
   */
  hasLiveSessionForTask(taskId: string): boolean {
    return this.registry.hasLiveSessionForTask(taskId);
  }

  /**
   * Whether the task has a running or queued session, one being torn down
   * included, or a spawn still in flight: anything whose PTY the pty host
   * holds or is about to.
   */
  hasLiveOrStartingSession(taskId: string): boolean {
    if (this.registry.findLiveSessionByTaskId(taskId)) return true;
    for (const inFlight of this.spawnsInFlight.values()) {
      if (inFlight.taskId === taskId) return true;
    }
    return false;
  }

  /** The same for a whole project: its tasks' agents, Command Terminals, shells, and hidden ones. */
  hasLiveOrStartingSessionInProject(projectId: string): boolean {
    if (this.registry.listSessions().some((session) => session.projectId === projectId && isLiveSession(session))) return true;
    return [...this.spawnsInFlight.values()].some((inFlight) => inFlight.projectId === projectId);
  }

  /**
   * Whether this session's teardown is already under way (suspend()'s or
   * kill()'s exit-sequence write, possibly followed by a force-kill). See
   * `SessionRegistry.isSessionTeardownInFlight`.
   */
  isSessionTeardownInFlight(sessionId: string): boolean {
    return this.registry.isSessionTeardownInFlight(sessionId);
  }

  /**
   * Synchronously kill every PTY and clean up. Runs from Electron's
   * `before-quit` handler. Must NOT become async - see
   * session-shutdown.killAllSessions and
   * .claude/rules/synchronous-shutdown.md. Returns the PtyKillReport the
   * before-quit exit-callback drain waits on.
   *
   * `allowGrace` lets a young session's force-kill ride the drain's own timer
   * instead of landing now; pass it only on a route where the drain WILL run.
   * Default false, so a caller that does not say so gets the instant kill and
   * every previously deferred PTY flushed. `dispose()` deliberately leaves the
   * deferred registry alone: it runs one statement after this, and a flush
   * there would undo the deferral the drain is about to wait on.
   */
  killAll(options?: { allowGrace?: boolean }): PtyKillReport {
    const report = killAllSessions(this.shutdownContext(), {
      allowGrace: options?.allowGrace === true,
      deferredKills: this.deferredKills,
    });
    // The PTYs' exit callbacks land in the pty host, which exits itself once
    // they have (or at its own deadline), after `dispose()` posts its shutdown.
    // The drain waits for that process too, so the quit never tears the host
    // down while one of those callbacks is in flight (Sentry DESKTOP-C and
    // DESKTOP-2A, in the host). Counted as one more kill so the blind count
    // stays right. The host's own wait ends inside the drain's deadline, which
    // a deferred kill extends by its grace.
    this.hostExitWaitMs = PTY_EXIT_DRAIN_DEADLINE_MS
      + (report.deferredCount > 0 ? KILL_GRACE_MS : 0)
      - HOST_EXIT_MARGIN_MS;
    // Every live host, whatever this report holds. An empty report says nothing
    // about the host: a raw probe, a PTY killed just before the quit, and a
    // spawn still in its round trip all have an exit to land and no session
    // row. An idle host exits at once, so the wait costs the drain's settle.
    const hostPid = this.host.hostPid;
    if (hostPid === null) return report;
    return { ...report, pids: [...report.pids, hostPid], killedCount: report.killedCount + 1 };
  }

  private shutdownContext() {
    return {
      sessions: this.registry.raw(),
      sessionQueue: this.sessionQueue,
      sessionFiles: this.sessionFiles,
      firstOutputTracker: this.firstOutputTracker,
      killPty: safeKillPty,
    };
  }
}
