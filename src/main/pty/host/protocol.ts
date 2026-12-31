/**
 * The messages between main and the pty host (`kangentic-pty-host`, see
 * `pty-host-entry.ts`), the utility process that owns every node-pty instance
 * and the per-chunk work on its output: the headless xterm, the scrollback
 * ring, the raw transcript, and the adapters' output detectors.
 *
 * Three kinds travel over one ordered channel:
 * - Commands, main to host, fire-and-forget (`PtyHostCommand`). Order is the
 *   contract: a write posted before a kill lands before it.
 * - Requests, main to host, answered once (`PtyHostRequest`, matched by id).
 * - Events, host to main (`PtyHostEvent`), in the order the host produced them.
 *
 * A terminal's keystrokes and output do not use it. Each renderer has its own
 * port to the host (`RendererPort`, `src/shared/pty/pty-port-protocol.ts`), so
 * typing never waits on main's event loop. A renderer's scrollback request
 * still comes through main, ordered after the resize main applied first, and
 * its answer goes out on that renderer's port, after the output flushed before
 * the sample: the order the replay's held-byte drop relies on.
 *
 * Every field is plain data, because the utility process path structured-clones
 * it. The in-process host used by unit tests passes the same objects by
 * reference.
 */

import type { Profiler } from 'node:inspector';
import type { ActivityState, ExitSequenceStep, HistoryViewOpenResult, ProgramStatusFacts, SessionEvent, SessionUsagePatch } from '../../../shared/types';
import type { EventLoopLagReport, LagRecord } from '../../diagnostics/event-loop-lag';
import type { HostRoundTripReading } from '../../diagnostics/pty-round-trip-probe';
import type { StopProcessRequest, StopProcessResult, TaggedReapRequest, TaggedReapResult, TaskProbeRequest, TaskProbeResult } from '../process-tag/tagged-reap';
import type { HostMemoryCensusRequest, HostMemoryCensusResult } from '../process-tag/memory-census';
import type { WriteOrigin } from '../prompt-draft-ledger';
import type { FromPtyHostPortMessage, ScrollbackInvokeResult } from '../../../shared/pty/pty-port-protocol';
import type { AgentExitWaitResult } from './exited-root-wait';
import type { HelperSessionRecord, RemoteHostRequest } from '../../remote/protocol/messages';
import type { HostRequestLinkFacts, YesNo } from '../../remote/link/host-request-unanswered-error';
import type { AppNapActivityState, AppNapCheckResult } from '../../platform/app-nap-activity';

/** Where and how to spawn one PTY, plus the session state the host keeps. */
export interface PtyHostSpawnParams {
  /** Main's id for this PTY, unique for the life of the main process. A
   *  session id is not enough: a respawn can reuse it while the old PTY is
   *  still exiting. */
  ptyId: number;
  sessionId: string;
  projectId: string;
  /** The adapter's registry name, so the host can run its output detectors.
   *  Null for a session with no agent (a bare shell, a script). */
  agentName: string | null;
  /** A Command Terminal: no transcript, no pre-TUI strip. */
  transient: boolean;
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
  /** The session whose scrollback and geometry the new one inherits (a
   *  resume or respawn). Its state stays: main drops the task's earlier
   *  sessions with `removeSession` once it knows the spawn was not cancelled
   *  in the round trip, so a cancel leaves them as they were. */
  carryoverFromSessionId: string | null;
  /** The agent's own session id is already known (caller-owned id), so the
   *  host need not scan the output for one. */
  agentSessionIdKnown: boolean;
  /** The runs of the launch command that could be a session id (`quotedIdTokens`),
   *  which the output scan passes over: the terminal echoes the prompt, and an
   *  id quoted in it is not this session's. A host program from before it
   *  ignores the field, and main drops such an id as it arrives. */
  quotedSessionIds?: readonly string[];
  /** The adapter's exit sequence (keys and `{ delayMs }` pauses), the one
   *  main's kill and suspend write. The host writes it to an agent its shell
   *  left running (`dead-root-orphans.ts`), so that agent exits on its own. */
  exitSequence?: ExitSequenceStep[];
  /** The task the PTY runs for (its `KANGENTIC_TASK_ID` tag), so a task reap
   *  can wait for what its exited shell left running (`exited-root-wait.ts`). */
  taskId?: string | null;
  /** Main's `Date.now()` as it sent the request. The time the request waited
   *  for the host's loop counts against main's budget for the answer, so a
   *  retry's window counts it too (`retryWindowMs`). */
  sentAtMs?: number;
  /** The SSH host this PTY runs on (#913), or absent for this computer. The link
   *  hub routes on it; the local core never sees a spawn that carries one. */
  hostId?: string;
}

/** A thrown error, flattened for the wire. */
export interface PtyHostError extends HostRequestLinkFacts {
  message: string;
  /** The error's class name (`PtyHostTimeoutError`, `TypeError`). Optional: the
   *  SSH helper on a host speaks this protocol too, and an older one sends none. */
  name?: string;
  code?: string;
  errno?: number;
  stack?: string;
}

/**
 * A failure the host handled and main should hear of, by a fixed code. The host
 * cannot import Sentry (`pty-host-boundary.test.ts`), so it relays the code and
 * the error's shape, and main reports it (`pty-host-report.ts`). Each code is
 * sent once per host run (`host-handled-error.ts`).
 */
export type PtyHostHandledErrorCode =
  | 'transcript_flush'
  /** A project's database would not open for transcripts, so every chunk is dropped unflushed. A
   *  lock is not one: the chunk is kept and tried again. */
  | 'transcript_open'
  /** The transcript worker died too often or never started, so the host's own thread writes them. */
  | 'transcript_worker_fallback'
  | 'root_pin'
  /** A PTY root's exit time could not be read off its pin, so what its shell left is not cleaned up. */
  | 'root_exit_read'
  | 'cli_pin'
  /** The Windows process API would not load, so no PTY root is pinned and no orphan cleanup runs. */
  | 'orphan_api_load'
  | 'orphan_cleanup'
  | 'pty_kill'
  | 'spawn_worker_fallback'
  /** A Stop script's process scan failed, so the script never runs after a pause. */
  | 'task_tree_probe'
  /** The low-memory census's scan failed, so the census reads `failed`, sent once per run. */
  | 'host_memory_census'
  /** The Toolhelp process listing failed, and the PowerShell probe stands in for the host's life. */
  | 'process_table_fallback'
  /** A replay's drain listener threw: a phone's tap loses those bytes. */
  | 'drain_listener'
  /** An SSH host's helper refused to rebind a session to its PTY here, so its terminal stays blank. */
  | 'remote_rebind'
  /** The snapshot after a reconnect failed on the helper, so lost and exited sessions go unnoticed. */
  | 'remote_reconcile'
  /** One of the link's own handlers threw on a helper message, a handshake or a gap. */
  | 'remote_handler'
  /** An SSH host's helper sent a frame that passed its checksums and still broke the protocol. */
  | 'remote_frame'
  /** The helper's listening-ports read failed, so every forward for the host stays waiting. */
  | 'port_forward_poll'
  /** macOS: koffi, libobjc or a class would not load, so the host takes no App Nap opt-out this run. */
  | 'app_nap_load'
  /** macOS: the host's App Nap activity would not begin, end or pass its self-check (`app-nap-activity.ts`). */
  | 'app_nap_begin'
  | 'app_nap_end'
  | 'app_nap_check'
  /** The host's App Nap holder threw on a session change. */
  | 'app_nap_holder'
  /**
   * A live PTY's console input refused a write, so typed or queued input was lost.
   * node-pty leaves that socket's error unheard (`guardConsoleInput`, Sentry DESKTOP-77).
   */
  | 'console_input_write'
  | 'uncaught';

/**
 * The host codes that mean its App Nap activity no longer runs this run, so main's
 * `app_nap_activity` tag reads `failed` (`pty-host-report.ts`). The holder's code is
 * not one: the holder keeps running after a listener throws.
 */
export const APP_NAP_HOST_FAILURE_CODES: ReadonlySet<PtyHostHandledErrorCode> = new Set<PtyHostHandledErrorCode>([
  'app_nap_load',
  'app_nap_begin',
  'app_nap_end',
  'app_nap_check',
]);

/** A short-lived PTY with no session behind it (the Claude model picker
 *  probe, the Antigravity print runner): its output goes back to main raw,
 *  with none of the session pipeline. */
export interface PtyHostRawSpawnParams {
  ptyId: number;
  file: string;
  /** Arguments, or on Windows one command line node-pty passes on as written. */
  args: string[] | string;
  cwd: string;
  env: Record<string, string>;
  cols: number;
  rows: number;
  name: string;
}

export type PtyHostRawSpawnResult =
  | { ok: true; pid: number }
  | { ok: false; error: PtyHostError };

/**
 * How a run started for main is stopped (`child-tree-stop.ts`).
 * - `tree`: the run and what it started, with the grace: `taskkill /T /F` on
 *   Windows, the process group's SIGTERM then SIGKILL on POSIX. Nothing once
 *   the run has exited.
 * - `treeNow`: the same tree with no grace, and on POSIX the group even after
 *   the run exited, until its output closes. A script that timed out or was
 *   aborted is stopped this way: what it left running in the background still
 *   holds its output open, and the caller settles only once that closes.
 * - `process`: the one process, with no `taskkill`. For a program known to
 *   start nothing, stopped early because its answer is already in hand.
 */
export type CliStopMode = 'tree' | 'treeNow' | 'process';

/**
 * The `cliStop` message for a mode, as main posts it to the host and the host
 * posts it to its spawn worker. `tree` is the default and is left off.
 */
export function cliStopMessage(processId: number, mode: CliStopMode): { type: 'cliStop'; processId: number; mode?: CliStopMode } {
  return mode === 'tree' ? { type: 'cliStop', processId } : { type: 'cliStop', processId, mode };
}

/**
 * A child process the host runs for main with its stdio streamed
 * (`off-main-cli.ts`): an agent CLI's headless run, git, a script, `ssh`.
 */
export interface PtyHostCliSpawnParams {
  /** Main's id for this run, unique for the life of the main process. */
  processId: number;
  command: string;
  args: string[];
  cwd: string;
  /** Run through the platform shell (a Windows `.cmd` or `.bat` shim). */
  shell: boolean;
  env: Record<string, string>;
  /** Lead a process group (POSIX), so a stop signals what the CLI started. */
  detached: boolean;
  /**
   * `ignore` gives the run no pipes: its stdin is closed and its output goes
   * nowhere, so nothing of it crosses the host. For a run nobody reads, which
   * an unread pipe would block once it fills. Piped when omitted.
   */
  stdio?: 'pipe' | 'ignore';
  /** Windows: false shows the run's console window. Hidden when omitted. */
  windowsHide?: boolean;
  /**
   * A run the app never stops by itself: the host's shutdown leaves it running
   * and does not wait for it, and a lost host or spawn worker ends only main's
   * handle on it, never its process. For what a user started to outlast the
   * app (a shortcut command, a script). An explicit stop still stops it.
   */
  outlivesApp?: boolean;
  /**
   * A file opened as the run's stdin in place of a pipe. For input too large
   * to send as `cliWrite` text, which has no backpressure.
   */
  stdinFile?: string;
  /**
   * The command is a user's own: a project's script, a run-script automation,
   * a shortcut command. The host's refusal to start this app's own executable
   * does not apply to it. That refusal guards runs Kangentic builds, and it
   * compares a bare first word by name, which in a dev build is `electron`.
   * Main ran a user's command unchecked while it started them, and refusing
   * one is never Kangentic's to do.
   */
  userCommand?: boolean;
  /** Windows: pass `args` to the program as written, with no quoting added
   *  (a cmd script, `ScriptInvocation.windowsVerbatimArguments`). */
  windowsVerbatimArguments?: boolean;
  /** Dev builds: the main-side code that asked for the run, for the spawn
   *  span's label (`spawn-caller.ts`). */
  caller?: string;
}

export type PtyHostSpawnResult =
  | { ok: true; pid: number }
  /** The spawn threw. `previousScrollback` is the carry-over the host had read,
   *  so main can show it with the failure's diagnostic. */
  | { ok: false; error: PtyHostError; previousScrollback: string };

/**
 * A renderer's direct port to the host (`MessagePortMain`, from main or, in
 * the utility process, from its parent port). Structural, so the host core
 * imports nothing of electron.
 */
export interface RendererPort {
  postMessage(message: FromPtyHostPortMessage): void;
  on(event: 'message', listener: (messageEvent: { data: unknown }) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  start(): void;
  close(): void;
}

export type PtyHostCommand =
  /** Straight to the PTY, ahead of anything queued: the exit sequence, a
   *  bracketed-paste packet after a `drainWrites`, a probe's keys.
   *  `quotedSessionIds` adds to the spawn's own, for text sent after the start.
   *  It rides the write because a host program from before it throws on a
   *  command type it does not know, and ignores a field. */
  | { type: 'write'; ptyId: number; data: string; quotedSessionIds?: readonly string[] }
  /** Through the PTY's write queue (4 KB chunks, a bracketed paste kept whole),
   *  which the renderer's keystrokes share, and into the prompt-draft ledger. */
  | { type: 'enqueueWrite'; ptyId: number; data: string; origin: WriteOrigin; quotedSessionIds?: readonly string[] }
  /** Main took this PTY off its row (a kill, a suspend's end, a respawn): drop
   *  what a renderer types into it from here on, and anything still queued. */
  | { type: 'sealUserInput'; ptyId: number }
  /** Reshape the PTY itself (the child sees a SIGWINCH). */
  | { type: 'resizePty'; ptyId: number; cols: number; rows: number }
  /** Reshape the session's headless parser and arm the repaint settle. */
  | { type: 'resizeBuffer'; sessionId: string; cols: number; rows: number }
  /** A PTY resize was applied: start the redraw grace that keeps the repaint
   *  from reading as new activity. */
  | { type: 'markResized'; sessionId: string }
  /** The Reset terminal action: feed the clearing sequence into the session's
   *  stream. `keepInputModes` while a live agent owns the alt screen and input
   *  modes. Reaches the parser and the renderers, never the PTY. */
  | { type: 'resetTerminalModes'; sessionId: string; keepInputModes: boolean }
  /** Put an agent the find bar's history view wrote out back on its own screen
   *  (`HistoryViews.close`). Nothing is typed unless that view is still open. */
  | { type: 'closeHistoryView'; sessionId: string }
  | { type: 'kill'; ptyId: number }
  /** One renderer's visible sessions: their output goes to that renderer's
   *  port. The union of every renderer's set gates the flush. */
  | { type: 'setRendererFocus'; rendererId: number; sessionIds: string[] }
  /** The renderer is gone: drop its port and its visible set. */
  | { type: 'forgetRenderer'; rendererId: number }
  /** Sessions a phone streams: these emit `tap` for every flushed byte. A
   *  renderer acknowledges what it consumed on its own port (`ack`). */
  | { type: 'setTapped'; sessionIds: string[] }
  /** Forget these sessions' in-flight accounting and resume their PTYs. */
  | { type: 'releaseBackpressure'; sessionIds: string[] }
  /** The session's activity changed; the host's redraw filter reads it. */
  | { type: 'setActivity'; sessionId: string; activity: ActivityState }
  /** The agent's session id was captured another way; stop scanning for it. */
  | { type: 'setAgentSessionIdKnown'; sessionId: string }
  | { type: 'finalizeTranscript'; sessionId: string }
  /** The session left main's registry: drop everything the host keeps for it. */
  | { type: 'removeSession'; sessionId: string }
  /** A teardown cancelled the session's spawn while it waited on the host. A
   *  ConPTY of it whose output never connected is not spawned again
   *  (`root-pid-gate.ts`); main stops whatever the answer brings back. */
  | { type: 'cancelSpawn'; sessionId: string }
  /** Seed a session's ring with no PTY behind it (a failed spawn's diagnostic). */
  | { type: 'initSession'; sessionId: string; scrollback: string; cols: number }
  /** Start an agent CLI run. A command, so main has its handle at once; a
   *  spawn that fails comes back as `cliError`. */
  | { type: 'cliSpawn'; params: PtyHostCliSpawnParams }
  | { type: 'cliWrite'; processId: number; data: string }
  /** End the run's stdin, after writing `data` when given. */
  | { type: 'cliEndInput'; processId: number; data?: string }
  /** Stop the run. With no `mode`, the run and what it started (`taskkill /T
   *  /F` on Windows, the process group's SIGTERM then SIGKILL on POSIX). */
  | { type: 'cliStop'; processId: number; mode?: CliStopMode }
  /** The app is quitting: flush every transcript. Main has already posted
   *  every kill (a young session's after its grace). The utility process then
   *  waits for the exit callbacks and exits itself, so none lands after Node
   *  has stopped (Sentry DESKTOP-C, now in this process). `exitWaitMs` bounds
   *  that wait inside main's quit drain, so the host is gone before main stops
   *  waiting for it. */
  | { type: 'shutdown'; exitWaitMs?: number };

export interface PtyHostPipelineStats {
  sessionId: string;
  pendingBytes: number;
  scrollbackBytes: number;
  paused: boolean;
  inFlightBytes: number;
}

export interface PtyHostDimensionStats {
  sessionId: string;
  lastCols: number;
  lastRows: number;
  pendingRepaintAt: number | null;
  pendingRepaintStacked: boolean;
  inAltScreen: boolean;
  geometryChangedAtRingIndex: number | null;
}

export interface PtyHostDiagnostics {
  pipeline: PtyHostPipelineStats[];
  dimensions: PtyHostDimensionStats[];
}

/** What a one-shot child process may be given. Encoding is always utf8. */
export interface HostExecOptions {
  cwd?: string;
  env?: Record<string, string>;
  timeout?: number;
  maxBuffer?: number;
  windowsHide?: boolean;
  /** What a run past its `timeout` is sent; SIGTERM by default. */
  killSignal?: NodeJS.Signals;
}

/** A one-shot child process for the host to run: `exec` through a shell, or
 *  `execFile` without one, as `node:child_process` names them. `caller`, in
 *  dev builds, names the main-side code that asked, for the spawn span's
 *  label (`spawn-caller.ts`). */
export type HostExecRequest =
  | { kind: 'exec'; command: string; options: HostExecOptions; caller?: string }
  | { kind: 'execFile'; file: string; args: string[]; options: HostExecOptions; caller?: string };

/** A failed run, with what `promisify(exec)` attaches to its rejection. */
export interface HostExecFailure extends PtyHostError {
  /** The exit status, when the process ran and exited non-zero. */
  exitCode: number | null;
  killed: boolean;
  signal: string | null;
  stdout: string;
  stderr: string;
  cmd?: string;
}

export type HostExecResult =
  | { ok: true; stdout: string; stderr: string }
  | { ok: false; error: HostExecFailure };

/** One row of the process table, as the process-tree probe reports it. */
export interface HostProcessInfo {
  pid: number;
  ppid: number;
  comm: string;
  /** Set on a child of the request's `shellPid` when that shell is gone from the
   *  listing and the child's creation time shows it was the shell's (`markShellsChildren`). */
  startedByShell?: true;
}

/**
 * Scrollback rows the headless parser retains and a seed frame includes by
 * default. The CURRENT on-screen grid is always serialized in full regardless
 * of this value; these rows give the phone a little history above the fold.
 * A few hundred lines is ample for a phone seed and keeps both the retained
 * buffer and the per-serialize cost bounded. It is shared so the phone's
 * read-stream handler can ask for fewer rows when a seed would not fit the
 * wire (`getSeedFrame`'s `scrollbackLines`) and scale that request from this.
 */
export const SERIALIZED_SCROLLBACK_LINES = 500;

/**
 * The phone's seed frame with the parser offset its snapshot covers, so tap
 * chunks at or before `barrierOffset` can be dropped as already seeded, and
 * the time spent in the repaint settle and in the serialize.
 */
export interface SeedFrameResult {
  frame: string;
  barrierOffset: number;
  settleMs: number;
  serializeMs: number;
}

export interface PtyHostRequestMap {
  spawn: { params: PtyHostSpawnParams; result: PtyHostSpawnResult };
  /** The desktop replay. `settle` waits for a pending resize's repaint first,
   *  which only a live PTY can deliver. */
  getScrollback: { params: { sessionId: string; settle: boolean }; result: string };
  /** The same replay for a renderer, answered on that renderer's port after
   *  the output flushed before the sample (`sentToPort`), or here when the
   *  host holds no port for it. */
  getScrollbackForRenderer: {
    params: { sessionId: string; settle: boolean; rendererId: number; requestId: number };
    result: ScrollbackInvokeResult;
  };
  /** Resolve once the PTY's write queue has written everything queued so far. */
  drainWrites: { params: { ptyId: number }; result: true };
  /** The session's unsent prompt text as the host's ledger holds it now, null
   *  when the prompt looks empty. Fresher than main's `promptDraft` mirror: a
   *  renderer's keystrokes reach the host on its port, not through main. */
  getPromptDraft: { params: { sessionId: string }; result: string | null };
  /** The parsed-grid frame, with the same settle (the prompt-options probe). */
  getSerializedFrame: { params: { sessionId: string; settle: boolean }; result: string };
  /** The phone's seed frame, with the same settle (see SeedFrameResult).
   *  `scrollbackLines` caps the history rows above the grid (default
   *  SERIALIZED_SCROLLBACK_LINES); 0 serializes the grid alone. */
  getSeedFrame: { params: { sessionId: string; settle: boolean; scrollbackLines?: number }; result: SeedFrameResult };
  /**
   * `ownOutputOnly` leaves out the ring a respawn carried over (`PtyBufferManager.getRawScrollback`).
   * `tailChars` answers only the ring's last that many characters, for a caller that reads only the end. A
   * host program from before it answers the whole ring, so the caller still cuts its own tail.
   */
  getRawScrollback: { params: { sessionId: string; ownOutputOnly?: boolean; tailChars?: number }; result: string };
  getOutputPeek: { params: { sessionId: string }; result: string[] };
  /** The find bar's history view (`HistoryViews.open`). A request, so the bar
   *  learns whether the agent wrote its conversation out. */
  openHistoryView: { params: { sessionId: string }; result: HistoryViewOpenResult };
  getDiagnostics: { params: Record<string, never>; result: PtyHostDiagnostics };
  ping: { params: Record<string, never>; result: 'pong' };
  /** Add, remove or ask an SSH host (#913). The pty host holds the links, so a remote terminal
   *  shares each renderer's one port with the local ones. The result depends on `op`. */
  remote: { params: RemoteHostRequest; result: unknown };
  /** Close the host's handle on a project's database. A request, not a
   *  command, so a project delete can wait for it before unlinking the file
   *  (Windows will not unlink a file another process has open). */
  closeProject: { params: { projectId: string }; result: true };
  /** Run a one-shot child process here, so its CreateProcess (synchronous on
   *  the calling thread on Windows) does not block main. */
  exec: { params: HostExecRequest; result: HostExecResult };
  /** The whole process table, from `host-process-table.ts`: a Toolhelp
   *  snapshot on Windows, `ps` on POSIX. `shellPid` names a PTY root about to be
   *  killed, whose children the host then marks (`startedByShell`, Windows only). */
  listProcesses: { params: { shellPid?: number }; result: HostProcessInfo[] };
  /** Kill what these tasks left running: processes carrying a task's
   *  `KANGENTIC_TASK_ID` tag and working inside its directories, minus what is
   *  shared or protected (`process-tag/reap-plan.ts`). Concurrent requests
   *  share one scan. */
  reapTaggedProcesses: { params: TaggedReapRequest; result: TaggedReapResult };
  /** Stop one process a reap reported, and everything under it, after the
   *  user asked for it by name; its identity is re-checked first. */
  stopReportedProcess: { params: StopProcessRequest; result: StopProcessResult };
  /** Whether each reported process (pid and start key) still runs: true,
   *  false (ended), or null (cannot tell). Reads identities only, no scan,
   *  and runs outside the reap and Stop queues. */
  checkReportedProcesses: { params: { identities: Array<{ pid: number; startKey: string }> }; result: Array<boolean | null> };
  /** What these tasks have running in their folders, and whether anything
   *  outside a task's tree is connected to it. Scans and signals nothing, and
   *  runs outside the reap and Stop queues (`process-tag/task-tree-probe.ts`). */
  probeTaskProcesses: { params: TaskProbeRequest; result: TaskProbeResult };
  /** One read-only census of the commit charge by who holds it, at the start
   *  of a low-memory spell (`process-tag/memory-census.ts`). Windows only;
   *  sums and counts, never a pid or a name. Outside the reap and Stop queues. */
  censusHostMemory: { params: HostMemoryCensusRequest; result: HostMemoryCensusResult };
  /** Wait, bounded, for what these tasks' exited shells left running to exit
   *  by itself, before a reap (`exited-root-wait.ts`). Runs outside the reap
   *  and Stop queues, so waits for several tasks overlap. */
  awaitAgentExit: { params: { taskIds: string[] }; result: AgentExitWaitResult };
  /** Spawn a raw PTY (no session). `write`, `resizePty` and `kill` reach it
   *  by its ptyId like any other; its output arrives as `rawData`. */
  spawnRaw: { params: PtyHostRawSpawnParams; result: PtyHostRawSpawnResult };
  /** macOS: begin and end one App Nap activity in this host, after the launch
   *  settles (`app-nap-activity.ts`). A core with no activity, such as the
   *  in-process fallback, answers `unsupported`. */
  appNapSelfCheck: { params: Record<string, never>; result: AppNapCheckResult };
  /** Dev builds only (a production host refuses every `dev*` method):
   *  open the round-trip probe's window (`pty-round-trip-probe.ts`). */
  devArmRoundTripProbe: { params: { durationMs: number }; result: { armedAt: number; armedUntil: number } };
  /** What the round-trip probe recorded in its last window. */
  devReadRoundTripProbe: { params: Record<string, never>; result: HostRoundTripReading };
  /** This thread's own event-loop lag report, every span label included. */
  devLagReport: { params: Record<string, never>; result: EventLoopLagReport };
  /** A CPU profile of this thread for `durationMs` (`thread-cpu-profile.ts`). */
  devCpuProfile: { params: { durationMs: number }; result: Profiler.Profile };
}

export type PtyHostMethod = keyof PtyHostRequestMap;

/** The requests only a dev build's host answers: every `dev*` method above. */
export type PtyHostDevMethod = Extract<PtyHostMethod, `dev${string}`>;

export interface PtyHostRequest<M extends PtyHostMethod = PtyHostMethod> {
  type: 'request';
  id: number;
  method: M;
  params: PtyHostRequestMap[M]['params'];
}

export type PtyHostEvent =
  | { type: 'exit'; ptyId: number; sessionId: string; exitCode: number; signal: number | null }
  /** The session's unsent prompt text changed (`PromptDraftLedger`, kept here
   *  because every write reaches the PTY here, in the order the PTY gets it).
   *  Null once the prompt looks empty. Main mirrors it for `getPendingDraft`.
   *  `sent` comes with a null draft: true when Enter emptied it, false for a
   *  Ctrl+C, a backspace or the session's exit. An SSH host's older program
   *  leaves it out. */
  | { type: 'promptDraft'; sessionId: string; draft: string | null; sent?: boolean }
  /** A write that carried a key or text from a human (`origin` 'user',
   *  `writeCarriesUserContent`): the first one of a session, then at most once
   *  per `USER_INPUT_REPORT_INTERVAL_MS`. A renderer's keystrokes reach the host
   *  on its own port and never cross main, so main learns here that the session
   *  was used (`Session.hasUserInput`) and when a person last typed into it
   *  (`at`, epoch ms), which workflow recovery reads as the user being there. */
  | { type: 'userInput'; sessionId: string; at?: number }
  /** Output for a tapped session: every flushed slice, and the bytes a replay
   *  sample drained before they could flush. `endOffset` is the cumulative
   *  parser offset just past `data` (compare getSeedFrame's barrierOffset). */
  | { type: 'tap'; sessionId: string; data: string; endOffset: number }
  /** The adapter's first-output marker. `inAltScreen` is the stream's state
   *  at that moment. */
  | { type: 'firstOutput'; sessionId: string; inAltScreen: boolean }
  /** The agent's first visible text after the shell ran the spawn command
   *  (`AgentOutputTracker`). Once per session, for a session with an agent. */
  | { type: 'agentOutput'; sessionId: string }
  | { type: 'altScreen'; sessionId: string; inAltScreen: boolean }
  /** The program turned bracketed paste (mode 2004) on or off. An older SSH
   *  helper never sends it, and main then reads the mode as unknown. */
  | { type: 'pasteMode'; sessionId: string; bracketed: boolean }
  /** The PTY produced output. Coalesced in the utility process; each carries
   *  how many chunks it stands for. */
  | { type: 'outputSeen'; sessionId: string; chunks: number }
  /** The adapter's idle detector matched. */
  | { type: 'ptyIdle'; sessionId: string }
  /** Output that is not a redraw: new activity. Coalesced like `outputSeen`. */
  | { type: 'ptyData'; sessionId: string }
  | { type: 'agentSessionId'; sessionId: string; capturedId: string }
  | { type: 'streamTelemetry'; sessionId: string; usage?: SessionUsagePatch; events?: SessionEvent[] }
  /** What the CLI's own status records said so far (`StreamOutputParser.statusFacts`), sent when the
   *  parser starts and when a fact changes. Never part of `streamTelemetry`, which counts as activity.
   *  An older SSH helper never sends it, and main then reads both facts as unknown. */
  | { type: 'programStatus'; sessionId: string; facts: ProgramStatusFacts }
  /** A terminal lifecycle trace entry (dev builds only). */
  | { type: 'trace'; sessionId: string; event: string; detail?: Record<string, unknown>; ts: number }
  /** Output of a raw PTY, every chunk as it arrives. */
  | { type: 'rawData'; ptyId: number; data: string }
  | { type: 'rawExit'; ptyId: number; exitCode: number; signal: number | null }
  /** An agent CLI run started (its `spawn` event). */
  | { type: 'cliSpawned'; processId: number; pid: number | null }
  /** A chunk of its stdout or stderr, as the bytes arrived. */
  | { type: 'cliData'; processId: number; stream: 'stdout' | 'stderr'; data: Uint8Array }
  | { type: 'cliError'; processId: number; error: PtyHostError }
  | { type: 'cliExit'; processId: number; code: number | null; signal: string | null }
  /** Its stdio closed, after the last `cliData`; the run is over. */
  | { type: 'cliClose'; processId: number; code: number | null; signal: string | null }
  /** An SSH host's connection changed state (#913). Only the link hub emits it, and it is its
   *  own push: a drop is never an `exit`, because every agent on the host keeps running.
   *  `detail` is the reason in the peer's or ssh's own words, null when there is none. */
  | { type: 'remoteLink'; hostId: string; state: 'connecting' | 'connected' | 'reconnecting' | 'stopped'; detail: string | null }
  /** What a link found on connect that the app must settle (#913). `lost` are sessions the app held
   *  alive that the host no longer has; `adoptable` are live ones the app holds no row for. A
   *  `lost` session is over, so it ends as an exit does. An `adoptable` one is logged and left
   *  running: nothing adopts it yet, and the next quit's `suspendAll` ends it on the helper's clock. */
  | { type: 'remoteSessions'; hostId: string; lost: string[]; adoptable: HelperSessionRecord[] }
  /** A hook file a remote agent published on its host, sent once (#913). Kangentic writes it into the
   *  same folder on its own disk, where the WSL hook transport's inbox reads it. `status` is the
   *  status line's JSON, which replaces the last. */
  | { type: 'hookFile'; sessionId: string; folder: 'inbox' | 'requests' | 'status'; name: string; content: string; claim?: boolean }
  /** A piece of a file a remote agent keeps appending to on its host, its transcript (#913). `data` is
   *  base64 and goes at `offset` in Kangentic's copy; `reset` empties the copy first (the file was
   *  replaced or shortened). `key` is the name the app gave the file when it asked for it. */
  | { type: 'fileChunk'; sessionId: string; key: string; offset: number; reset: boolean; size: number; data: string }
  /** A failure the host handled, by a fixed code, for main to report. Never the message's text: main
   *  sends only the name, code and frames. The in-process core emits it the same way. */
  | { type: 'handledError'; code: PtyHostHandledErrorCode; error: PtyHostError }
  /** macOS: the host's own App Nap activity changed state (`app-nap-activity.ts`), and once at its
   *  start. The transport keeps the last one for a heartbeat stall's report, since a host that is
   *  not answering cannot be asked then (Sentry DESKTOP-43). Only the utility host sends it. */
  | { type: 'appNapState'; state: AppNapActivityState };

export type PtyHostReply =
  | { type: 'reply'; id: number; ok: true; result: unknown }
  | { type: 'reply'; id: number; ok: false; error: PtyHostError };

/** The first message to a utility host: what it cannot work out itself (it is
 *  forked with no arguments, so a `--data-dir` override never reaches it). */
export interface PtyHostInitMessage {
  type: 'init';
  projectsDir: string;
  /** Main's executable, so the host refuses to launch it too: on macOS the
   *  host runs from the Helper bundle, whose `execPath` is not the app's. */
  mainExecutable?: string;
  /** The spawn worker's bundle (`pty-host-spawn-worker.js`, unpacked in a
   *  packaged build), resolved by main: the host cannot import `electron`, and
   *  on macOS it runs from inside the asar. */
  spawnWorkerPath?: string;
  /** The transcript worker's bundle (`pty-host-transcript-worker.js`), the same way. */
  transcriptWorkerPath?: string;
}

/** A renderer's port, transferred with this message (`MessagePortMain`). The
 *  in-process host takes the port as an argument instead. */
export interface PtyHostAttachRendererPortMessage {
  type: 'attachRendererPort';
  rendererId: number;
}

/** Everything main sends the utility process. */
export type ToPtyHostMessage = PtyHostInitMessage | PtyHostCommand | PtyHostRequest | PtyHostAttachRendererPortMessage;

/** Everything the utility process sends main. */
export type FromPtyHostMessage =
  | PtyHostEvent
  | PtyHostReply
  /** Initialized; requests are answered from here on. */
  | { type: 'ready' }
  /** A console line, for main's log. */
  | { type: 'log'; level: 'log' | 'info' | 'warn' | 'error'; text: string }
  /** A span of 16 ms or more on the host's thread (dev builds only). */
  | { type: 'slow-span'; label: string; ms: number }
  /** A stall of the host's own thread, or a delay window that held a block
   *  (dev builds only). Main's lag journal keeps it past a restart. */
  | { type: 'lag-record'; record: LagRecord }
  /** A reap batch or a Stop started running. Main restarts the budget of every
   *  request of `method` still waiting, so time spent queued behind a batch
   *  never counts against it. The transport consumes it; no listener sees it. */
  | { type: 'batch-started'; method: QueuedPtyHostMethod };

/** The requests the host runs one at a time, in its own queue (`TaggedReaper`). */
export type QueuedPtyHostMethod = 'reapTaggedProcesses' | 'stopReportedProcess';

function yesOrNo(value: unknown): YesNo | undefined {
  return value === 'yes' || value === 'no' ? value : undefined;
}

export function toPtyHostError(error: unknown): PtyHostError {
  if (error instanceof Error) {
    const errno = error as NodeJS.ErrnoException;
    const { hostGap, hostTookRequest } = error as { hostGap?: unknown; hostTookRequest?: unknown };
    return {
      message: error.message,
      name: error.name,
      code: typeof errno.code === 'string' ? errno.code : undefined,
      errno: typeof errno.errno === 'number' ? errno.errno : undefined,
      stack: error.stack,
      hostGap: yesOrNo(hostGap),
      hostTookRequest: yesOrNo(hostTookRequest),
    };
  }
  return { message: String(error) };
}

/** Rebuild a thrown-looking Error from its wire form, keeping name, code and
 *  errno for callers that classify on them. */
export function fromPtyHostError(wire: PtyHostError): Error {
  const error = new Error(wire.message) as NodeJS.ErrnoException;
  if (typeof wire.name === 'string' && /^[A-Za-z_$][\w$]{0,63}$/.test(wire.name)) error.name = wire.name;
  if (wire.code !== undefined) error.code = wire.code;
  if (wire.errno !== undefined) error.errno = wire.errno;
  if (wire.stack !== undefined) error.stack = wire.stack;
  const hostGap = yesOrNo(wire.hostGap);
  const hostTookRequest = yesOrNo(wire.hostTookRequest);
  if (hostGap || hostTookRequest) Object.assign(error, { ...(hostGap ? { hostGap } : {}), ...(hostTookRequest ? { hostTookRequest } : {}) });
  return error;
}
