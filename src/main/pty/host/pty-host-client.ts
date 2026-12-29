/**
 * Main's side of the pty host: the handle a session row holds for its PTY, and
 * the client that talks to the host through a transport.
 *
 * The transport is either the `kangentic-pty-host` utility process
 * (`utility-pty-host-transport.ts`, production) or the same `PtyHostCore`
 * running in this process (`InProcessPtyHostTransport`, unit tests), so both
 * paths run the one core and the one protocol.
 */

import { EventEmitter } from 'node:events';
import type { AgentParser, HistoryViewOpenResult } from '../../../shared/types';
import { PTY_HOST_LOST_EXIT_CODE } from '../../../shared/pty/pty-host';
import type { TranscriptSink } from '../buffer/transcript-writer';
import { HostUnavailableError, type OffMainPty, type OffMainPtyOptions } from '../../utility-process/off-main-pty';
import type { CliChildProcess, CliStdin, OffMainCliOptions } from '../../utility-process/off-main-cli';
import { killChildTreeByPid } from '../../shared/child-tree-stop';
import { PtyHostCore } from './pty-host-core';
import {
  cliStopMessage,
  fromPtyHostError,
  type CliStopMode,
  type HostExecRequest,
  type HostExecResult,
  type HostProcessInfo,
  type PtyHostCommand,
  type PtyHostDiagnostics,
  type PtyHostEvent,
  type PtyHostMethod,
  type PtyHostRawSpawnResult,
  type PtyHostRequestMap,
  type PtyHostSpawnParams,
  type PtyHostSpawnResult,
  type RendererPort,
  type SeedFrameResult,
} from './protocol';
import type { RemoteHostRequest, RemoteSessionRoute } from '../../remote/protocol/messages';
import type { ScrollbackInvokeResult } from '../../../shared/pty/pty-port-protocol';
import type { StopProcessRequest, StopProcessResult, TaggedReapRequest, TaggedReapResult, TaskProbeRequest, TaskProbeResult } from '../process-tag/tagged-reap';
import type { HostMemoryCensusRequest, HostMemoryCensusResult } from '../process-tag/memory-census';
import type { AgentExitWaitResult } from './exited-root-wait';
import type { AppNapCheckResult } from '../../platform/app-nap-activity';
import { SPAWN_REQUEST_TIMEOUT_MS } from './root-pid-gate';
import { sessionManagerReporter } from '../session-manager-report';
import { ptyHostTimeoutFactsOf, type PtyHostLateAnswer } from './pty-host-request-errors';
import { LINK_REQUEST_TIMEOUT_MS } from '../../remote/link/link-request-timeout';
import { noteHostRequestWait } from '../../remote/link/host-request-unanswered-error';

/**
 * How long a spawn main gave up on waits for the host's late answer before its
 * report says none came. A swapped-out host that resumes answers within seconds;
 * one still silent a minute on is held, or its fork hung.
 */
export const LATE_SPAWN_ANSWER_BOUND_MS = 60_000;

/** A listener registration that can be undone. */
export interface PtyDisposable {
  dispose(): void;
}

/**
 * What main needs of a live PTY: its pid and grid, and the three operations.
 * The subset of node-pty's `IPty` the session code always used, so the rows,
 * the kill paths and the shutdown helpers kept their shape.
 */
export interface PtyHandle {
  readonly ptyId: number;
  /**
   * The process id on THIS machine, or null for a PTY that runs on a remote host (#913). There is
   * deliberately no number to stand in for "none": 0 names Kangentic's own process group to
   * `process.kill`, and -1 names every process the user owns. Anything that signals, waits on or
   * lists by pid must handle null, and `tsc` fails the site that does not.
   */
  readonly pid: number | null;
  readonly cols: number;
  readonly rows: number;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  /**
   * The row is letting go of this PTY: what a renderer types into it from here
   * on is dropped, as it was when every keystroke crossed main and found the
   * row's handle nulled. Main's own writes (the exit sequence) still reach it.
   */
  sealUserInput(): void;
}

export interface PtyHostLifecycleListener {
  /** The host died: every PTY it held is gone with it. */
  onHostDown(): void;
  /** A host is up and answering; `restarted` when an earlier one died. */
  onHostUp(restarted: boolean): void;
}

/** How long past the link's own wait a `remote` request stays open, so the link's answer arrives first. */
const REMOTE_ANSWER_GRACE_MS = 2_000;

/**
 * The wait of anything a host answers. It outlasts the link's own, so the link's answer, which says whether the
 * link was down, comes first. A spawn that waited 15 s here failed first, naming nothing (Sentry DESKTOP-69).
 */
const REMOTE_REQUEST_TIMEOUT_MS = LINK_REQUEST_TIMEOUT_MS + REMOTE_ANSWER_GRACE_MS;

/** How one request is waited for. */
export interface PtyHostRequestOptions<Result> {
  /** Replaces the transport's default budget for this request. */
  timeoutMs?: number;
  /**
   * The answer of a request whose budget ran out while the host still ran it.
   * A timeout cancels nothing in the host, so a reap it gave up on can still
   * kill; this is how that answer reaches a report. Called at most once, and
   * never for a request no running host had, or once the host that had it exits.
   */
  onLateResult?: (result: Result) => void;
  /** Called at most once, when the host that owed a late answer exits before it sends one. */
  onLateLost?: () => void;
  /** Called at most once, when the late answer is an error (never passed to `onLateResult`). */
  onLateError?: () => void;
  /**
   * False to reject the moment the budget runs out: no turn for an answer queued
   * behind the timer, and no second budget for a timer that fired late. The
   * heartbeat's ping judges a late timer itself (`HEARTBEAT_LATE_TIMER_MS`), so
   * its rejection must stay where the stall report expects it.
   */
  lateTimerGuard?: boolean;
}

export interface PtyHostTransport {
  /** Send a command. Commands and requests keep their order. */
  post(command: PtyHostCommand): void;
  /** Hand the host a renderer's direct port, in order with the commands
   *  around it (`attachRendererPort` in the core). */
  attachRendererPort(rendererId: number, port: RendererPort): void;
  request<M extends PtyHostMethod>(
    method: M,
    params: PtyHostRequestMap[M]['params'],
    options?: PtyHostRequestOptions<PtyHostRequestMap[M]['result']>,
  ): Promise<PtyHostRequestMap[M]['result']>;
  /** Install the one listener every host event goes to. */
  setEventListener(listener: (event: PtyHostEvent) => void): void;
  /** The host process's pid while it runs, for the quit drain; null in-process. */
  readonly hostPid: number | null;
  /** The app is quitting: flush transcripts, and for a utility host, exit once
   *  every PTY has, within `exitWaitMs`. Synchronous. */
  shutdown(exitWaitMs?: number): void;
  /** Hear of a host dying and coming back (a utility process only). */
  setLifecycleListener?(listener: PtyHostLifecycleListener): void;
  /** Stop the process tree a dead host left behind for one of its PTYs. Only a
   *  utility host implements it: the one host whose PTYs can outlive it. */
  stopLostPtyTree?(pid: number): void;
  /** What to run the host core on if the utility process keeps crashing. */
  setFallbackFactory?(factory: () => PtyHostTransport): void;
}

export { PTY_HOST_LOST_EXIT_CODE };

/** A session PTY's exit. `signal` is null for a normal exit and when the host was lost. */
export type PtyExitListener = (exitCode: number, signal?: number | null) => void;

export interface PtyHostLifecycleHandler {
  /** The host died; these sessions' PTYs were reported exited. */
  onHostLost(sessionIds: string[]): void;
  /** A replacement host is up: replay what it needs to know. */
  onHostRestarted(): void;
}

/**
 * A PTY that lives in the host. `cols` and `rows` are main's mirror of what it
 * last asked for, which is what node-pty reports too. Once the host reports the
 * exit, `kill()` throws ESRCH and `resize()` throws, as node-pty does on a dead
 * child, so `safeKillPty` and the resize paths keep their meaning.
 */
export class RemotePty implements PtyHandle {
  private exited = false;
  private firstKillSentAtMs: number | null = null;
  private currentCols: number;
  private currentRows: number;

  constructor(
    readonly ptyId: number,
    /** Null for a PTY on a remote host: a pid there names nothing on this machine (see `PtyHandle.pid`). */
    readonly pid: number | null,
    cols: number,
    rows: number,
    private readonly transport: Pick<PtyHostTransport, 'post'>,
    /** The session this PTY was spawned for, for host-loss reporting. */
    readonly sessionId: string = '',
    /** The SSH host it runs on (#913), or null for a PTY on this computer. */
    readonly hostId: string | null = null,
  ) {
    this.currentCols = cols;
    this.currentRows = rows;
  }

  get cols(): number {
    return this.currentCols;
  }

  get rows(): number {
    return this.currentRows;
  }

  /** The host reported the child's exit. */
  markExited(): void {
    this.exited = true;
  }

  get hasExited(): boolean {
    return this.exited;
  }

  /**
   * When main first asked the host to kill it, or null when it never did. The first, since the host ignores every
   * kill after it: one that arrived and did not end the shell is never repeated (Sentry DESKTOP-6S).
   */
  get killSentAtMs(): number | null {
    return this.firstKillSentAtMs;
  }

  /** Runs on a remote host (#913), so it has no pid here and a local host's death does not end it. */
  get isOnRemoteHost(): boolean {
    return this.pid === null;
  }

  write(data: string): void {
    if (this.exited) return;
    this.transport.post({ type: 'write', ptyId: this.ptyId, data });
  }

  resize(cols: number, rows: number): void {
    if (this.exited) throw new Error('Cannot resize a pty that has already exited');
    this.currentCols = cols;
    this.currentRows = rows;
    this.transport.post({ type: 'resizePty', ptyId: this.ptyId, cols, rows });
  }

  kill(): void {
    if (this.exited) {
      const error = new Error('kill ESRCH') as NodeJS.ErrnoException;
      error.code = 'ESRCH';
      throw error;
    }
    this.firstKillSentAtMs ??= Date.now();
    this.transport.post({ type: 'kill', ptyId: this.ptyId });
  }

  sealUserInput(): void {
    if (this.exited) return;
    this.transport.post({ type: 'sealUserInput', ptyId: this.ptyId });
  }
}

export type PtyHostSpawnOutcome =
  | { ok: true; pty: RemotePty }
  | { ok: false; error: Error; previousScrollback: string };

/**
 * A raw PTY running in the host (`spawnRaw`): the probes' handle. Output and
 * exit arrive as events, routed here by ptyId.
 */
export class RemoteRawPty implements OffMainPty {
  private exited = false;
  private readonly dataListeners = new Set<(data: string) => void>();
  private readonly exitListeners = new Set<(event: { exitCode: number; signal?: number }) => void>();

  constructor(
    readonly ptyId: number,
    readonly pid: number,
    private readonly transport: Pick<PtyHostTransport, 'post'>,
  ) {}

  write(data: string): void {
    if (this.exited) return;
    this.transport.post({ type: 'write', ptyId: this.ptyId, data });
  }

  resize(cols: number, rows: number): void {
    if (this.exited) return;
    this.transport.post({ type: 'resizePty', ptyId: this.ptyId, cols, rows });
  }

  kill(): void {
    if (this.exited) return;
    this.transport.post({ type: 'kill', ptyId: this.ptyId });
  }

  onData(listener: (data: string) => void): PtyDisposable {
    this.dataListeners.add(listener);
    return { dispose: () => this.dataListeners.delete(listener) };
  }

  onExit(listener: (event: { exitCode: number; signal?: number }) => void): PtyDisposable {
    this.exitListeners.add(listener);
    return { dispose: () => this.exitListeners.delete(listener) };
  }

  deliverData(data: string): void {
    for (const listener of this.dataListeners) listener(data);
  }

  deliverExit(exitCode: number, signal: number | null): void {
    if (this.exited) return;
    this.exited = true;
    const event = signal === null ? { exitCode } : { exitCode, signal };
    for (const listener of this.exitListeners) listener(event);
    this.dataListeners.clear();
    this.exitListeners.clear();
  }
}

/** An agent CLI run's stdout or stderr. The host reads the pipe as it fills,
 *  so `resume()` has nothing to do; it is here for callers that drain a local
 *  child's output. */
class RemoteCliOutput extends EventEmitter {
  resume(): this {
    return this;
  }
}

class RemoteCliStdin extends EventEmitter implements CliStdin {
  private ended = false;

  constructor(
    private readonly processId: number,
    private readonly transport: Pick<PtyHostTransport, 'post'>,
  ) {
    super();
  }

  write(chunk: string): boolean {
    if (this.ended) return false;
    this.transport.post({ type: 'cliWrite', processId: this.processId, data: chunk });
    return true;
  }

  end(chunk?: string): void {
    if (this.ended) return;
    this.ended = true;
    this.transport.post({ type: 'cliEndInput', processId: this.processId, ...(chunk === undefined ? {} : { data: chunk }) });
  }
}

/**
 * An agent CLI run in the host (`cliSpawn`): what `spawnCli` returns when a
 * host is registered. It emits what a local child process emits, in the order
 * the host saw it: `spawn`, `data` on `stdout` and `stderr`, `exit`, then
 * `close`, or `error` for a run that failed to start.
 */
export class RemoteCliProcess extends EventEmitter implements CliChildProcess {
  pid: number | undefined = undefined;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  readonly stdout = new RemoteCliOutput();
  readonly stderr = new RemoteCliOutput();
  readonly stdin: RemoteCliStdin;
  private closed = false;

  constructor(
    readonly processId: number,
    private readonly transport: Pick<PtyHostTransport, 'post'>,
    /** The app never stops this run by itself (`PtyHostCliSpawnParams.outlivesApp`). */
    private readonly outlivesApp = false,
  ) {
    super();
    this.stdin = new RemoteCliStdin(processId, transport);
  }

  get hasClosed(): boolean {
    return this.closed;
  }

  /** Any signal stops the whole tree, which is what every caller wants. */
  kill(): boolean {
    this.stopTree();
    return true;
  }

  stopTree(mode: CliStopMode = 'tree'): void {
    if (this.closed) return;
    // `treeNow` reaches what an exited run left holding its output open (POSIX),
    // so it is sent until the run closes. Every other stop is for a live run.
    const exited = this.exitCode !== null || this.signalCode !== null;
    if (exited && mode !== 'treeNow') return;
    this.transport.post(cliStopMessage(this.processId, mode));
  }

  deliverSpawned(pid: number | null): void {
    this.pid = pid ?? undefined;
    this.emit('spawn');
  }

  deliverData(stream: 'stdout' | 'stderr', data: Uint8Array): void {
    const chunk = Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    (stream === 'stdout' ? this.stdout : this.stderr).emit('data', chunk);
  }

  /** With no listener an `error` event throws, here on main; such a caller
   *  hears of the failure through `exit` and `close` instead. */
  deliverError(error: Error): void {
    if (this.listenerCount('error') > 0) this.emit('error', error);
  }

  deliverExit(code: number | null, signal: string | null): void {
    this.exitCode = code;
    this.signalCode = signal as NodeJS.Signals | null;
    this.emit('exit', code, this.signalCode);
  }

  deliverClose(code: number | null, signal: string | null): void {
    if (this.closed) return;
    this.closed = true;
    this.emit('close', code, signal as NodeJS.Signals | null);
  }

  /** The host died with this run in it: fail it the way a killed child ends. */
  deliverHostLost(): void {
    if (this.closed) return;
    // Its pipes went with the host, but on Windows a child outlives its parent.
    // A run that outlives the app is left running: only this handle ends.
    if (!this.outlivesApp && this.pid !== undefined && this.exitCode === null && this.signalCode === null) killChildTreeByPid(this.pid);
    this.deliverError(new Error('The pty host stopped while the agent was running'));
    if (this.exitCode === null && this.signalCode === null) this.deliverExit(null, 'SIGKILL');
    this.deliverClose(null, 'SIGKILL');
  }
}

/**
 * The low-memory census request over a transport, so main can send it from the
 * sampler without a handle on the session manager's own client: a second
 * `PtyHostClient` on the same transport would take its event listener.
 */
export function requestHostMemoryCensus(
  transport: Pick<PtyHostTransport, 'request'>,
  request: HostMemoryCensusRequest,
  timeoutMs: number,
): Promise<HostMemoryCensusResult> {
  return transport.request('censusHostMemory', request, { timeoutMs });
}

/** The pty host's App Nap self-check over a transport, for the same reason as the census above. */
export function requestPtyHostAppNapCheck(
  transport: Pick<PtyHostTransport, 'request'>,
  timeoutMs: number,
): Promise<AppNapCheckResult> {
  return transport.request('appNapSelfCheck', {}, { timeoutMs });
}

/** Typed access to the host, and the exit routing for each PTY. */
export class PtyHostClient {
  private nextPtyId = 1;
  private nextProcessId = 1;
  private readonly handles = new Map<number, RemotePty>();
  private readonly rawHandles = new Map<number, RemoteRawPty>();
  private readonly cliHandles = new Map<number, RemoteCliProcess>();
  private readonly exitListeners = new Map<number, PtyExitListener>();
  private eventHandler: ((event: PtyHostEvent) => void) | null = null;
  private lifecycleHandler: PtyHostLifecycleHandler | null = null;

  constructor(readonly transport: PtyHostTransport) {
    transport.setEventListener((event) => this.dispatch(event));
    transport.setLifecycleListener?.({
      onHostDown: () => this.reportHostLost(),
      onHostUp: (restarted) => {
        if (restarted) this.lifecycleHandler?.onHostRestarted();
      },
    });
  }

  /** Where every event other than a PTY's exit goes. */
  setEventHandler(handler: (event: PtyHostEvent) => void): void {
    this.eventHandler = handler;
  }

  /** Hear of the host dying and of its replacement. */
  setLifecycleHandler(handler: PtyHostLifecycleHandler): void {
    this.lifecycleHandler = handler;
  }

  /**
   * The host died: report every PTY it held as exited, through each one's own
   * exit listener, so the sessions end exactly as a PTY exit ends them.
   */
  private reportHostLost(): void {
    // A closed pseudo console (Windows) or a hangup (POSIX) usually ends what a
    // PTY ran, but nothing guarantees it. An agent left running would go on
    // editing its worktree beside the session recovery resumes on the new host,
    // so each tree still live is stopped by pid before its exit is reported.
    const stopTree = (pid: number): void => {
      if (pid > 0) this.transport.stopLostPtyTree?.(pid);
    };
    // A probe's raw PTY died with the host too.
    const rawHandles = [...this.rawHandles.values()];
    this.rawHandles.clear();
    for (const rawHandle of rawHandles) {
      stopTree(rawHandle.pid);
      rawHandle.deliverExit(PTY_HOST_LOST_EXIT_CODE, null);
    }
    // So did every agent CLI run. A run never restarts on the new host: a
    // second run would be a second paid answer.
    const cliHandles = [...this.cliHandles.values()];
    this.cliHandles.clear();
    for (const cliHandle of cliHandles) {
      try {
        cliHandle.deliverHostLost();
      } catch (error) {
        // The run's caller never hears that it ended, so an Ask, a summary or
        // a script it waits on hangs until its own timeout, if it has one.
        sessionManagerReporter.report(error, { tags: { stage: 'host_lost_exit' } });
        console.error('[pty-host] an agent run could not be failed after the host was lost:', error);
      }
    }
    const lostSessionIds: string[] = [];
    for (const { handle, listener } of this.takeLiveHandles()) {
      if (handle.pid !== null) stopTree(handle.pid);
      handle.markExited();
      if (handle.sessionId) lostSessionIds.push(handle.sessionId);
      try {
        listener?.(PTY_HOST_LOST_EXIT_CODE);
      } catch (error) {
        // The session's exit handling did not finish, so its row can stay
        // running with no PTY behind it and recovery may not resume it.
        sessionManagerReporter.report(error, { tags: { stage: 'host_lost_exit' } });
        console.error('[pty-host] exit handling after the host was lost failed:', error);
      }
    }
    this.lifecycleHandler?.onHostLost(lostSessionIds);
  }

  get hostPid(): number | null {
    return this.transport.hostPid;
  }

  post(command: PtyHostCommand): void {
    this.transport.post(command);
  }

  /** Add or remove an SSH host's link, or ask its helper (#913). The result depends on the operation. */
  remote(request: RemoteHostRequest): Promise<unknown> {
    // A helper request outlasts the link's own wait, the one it names or the link's default, or it would fail
    // here while the host still ran it. The grace lets the link's answer, a timeout included, arrive first. With
    // the transport's 15 s default, a request naming no wait failed here first, as a bare PtyHostTimeoutError
    // that said nothing of the helper call, before the link's 30 s answer could name it (Sentry DESKTOP-2P).
    if (request.op === 'helper') {
      return this.transport.request('remote', request, { timeoutMs: (request.timeoutMs ?? LINK_REQUEST_TIMEOUT_MS) + REMOTE_ANSWER_GRACE_MS });
    }
    return this.transport.request('remote', request);
  }

  /**
   * The live PTYs this client holds on one SSH host. A local host that restarts takes every link with it
   * while these keep running there, so they are sent with the host's `addHost` to be routed again.
   */
  liveRemotePtys(hostId: string): RemoteSessionRoute[] {
    return this.liveRemoteHandles(hostId).map((handle) => ({ sessionId: handle.sessionId, ptyId: handle.ptyId }));
  }

  /** The same PTYs as handles, which say whether and when a kill was sent. */
  liveRemoteHandles(hostId: string): RemotePty[] {
    return [...this.handles.values()].filter((handle) => handle.hostId === hostId && !handle.hasExited);
  }

  /** Whether this session's PTY is on an SSH host and has not been reported exited. */
  hasLiveRemotePty(sessionId: string): boolean {
    return [...this.handles.values()].some((handle) => handle.isOnRemoteHost && handle.sessionId === sessionId && !handle.hasExited);
  }

  /**
   * End the handle of a PTY its host says is gone, through its own exit listener. The host delivers no exit for a
   * PTY whose id it lost over a restart, and the handle would then count as live for the rest of the run, which
   * holds an update of the host's program. An exit that still arrives finds no handle and does nothing.
   */
  settleGoneRemoteHandle(handle: RemotePty, exitCode: number | null): void {
    if (this.handles.get(handle.ptyId) !== handle) return;
    const listener = this.exitListeners.get(handle.ptyId);
    this.handles.delete(handle.ptyId);
    this.exitListeners.delete(handle.ptyId);
    handle.markExited();
    try {
      listener?.(exitCode ?? PTY_HOST_LOST_EXIT_CODE);
    } catch (error) {
      // As in endLostRemoteSessions: the start waiting on this must not fail for the old session's exit handling.
      sessionManagerReporter.report(error, { tags: { stage: 'host_lost_exit' } });
      console.error('[pty-host] exit handling for a remote session that was gone failed:', error);
    }
  }

  /**
   * Take on sessions a host kept running while this app was closed (#913). Each gets a handle under a
   * fresh PTY id, the helper rebinds the session to it, and the ones the host no longer holds alive are
   * returned as `null`: their handles are dropped, and their exit is the caller's to settle.
   */
  async adoptRemoteSessions(
    hostId: string,
    sessions: ReadonlyArray<{ sessionId: string; cols: number; rows: number }>,
  ): Promise<Map<string, RemotePty | null>> {
    const made = sessions.map((session) => {
      const ptyId = this.nextPtyId;
      this.nextPtyId += 1;
      const handle = new RemotePty(ptyId, null, session.cols, session.rows, this.transport, session.sessionId, hostId);
      this.handles.set(ptyId, handle);
      return handle;
    });
    const result = new Map<string, RemotePty | null>(made.map((handle) => [handle.sessionId, null]));
    try {
      const outcomes = await this.transport.request('remote', {
        op: 'adopt',
        hostId,
        sessions: made.map((handle) => ({ sessionId: handle.sessionId, ptyId: handle.ptyId })),
      }, {
        // The link asks the host for its snapshot, then rebinds every session at once: two of its waits.
        timeoutMs: 2 * LINK_REQUEST_TIMEOUT_MS + REMOTE_ANSWER_GRACE_MS,
      }) as Array<{ sessionId: string; rejoined: boolean }>;
      for (const handle of made) {
        if (outcomes.find((outcome) => outcome.sessionId === handle.sessionId)?.rejoined) result.set(handle.sessionId, handle);
      }
    } finally {
      for (const handle of made) {
        if (result.get(handle.sessionId) !== handle) this.handles.delete(handle.ptyId);
      }
    }
    return result;
  }

  /** Drop a handle `adoptRemoteSessions` made that no session took. The agent behind it is left running. */
  forgetRemoteHandle(handle: PtyHandle): void {
    this.handles.delete(handle.ptyId);
    this.exitListeners.delete(handle.ptyId);
  }

  async spawn(params: Omit<PtyHostSpawnParams, 'ptyId' | 'sentAtMs'>): Promise<PtyHostSpawnOutcome> {
    const ptyId = this.nextPtyId;
    this.nextPtyId += 1;
    let result: PtyHostSpawnResult;
    const sentAtMs = Date.now();
    // How a spawn main gave up on ended, for its report (Sentry DESKTOP-69): the
    // host answered late, died first, or said nothing within the bound.
    let settleLateAnswer: ((answer: PtyHostLateAnswer) => void) | null = null;
    let lateAnswerBound: ReturnType<typeof setTimeout> | null = null;
    const lateAnswer = new Promise<PtyHostLateAnswer>((resolve) => {
      settleLateAnswer = (answer) => {
        settleLateAnswer = null;
        if (lateAnswerBound) clearTimeout(lateAnswerBound);
        resolve(answer);
      };
    });
    try {
      // The budget the host sizes a retry of a never-connected ConPTY against,
      // counted from this send.
      result = await this.transport.request('spawn', { ...params, ptyId, sentAtMs }, {
        timeoutMs: params.hostId === undefined ? SPAWN_REQUEST_TIMEOUT_MS : REMOTE_REQUEST_TIMEOUT_MS,
        // The PTY it started is killed below; the answer only says the host did answer, and when.
        onLateResult: () => settleLateAnswer?.({ outcome: 'late', answeredAfterMs: Date.now() - sentAtMs }),
        onLateLost: () => settleLateAnswer?.({ outcome: 'host_exited', answeredAfterMs: null }),
        // A fork that hung and then failed: the host did answer, with an error.
        onLateError: () => settleLateAnswer?.({ outcome: 'late_error', answeredAfterMs: Date.now() - sentAtMs }),
      });
    } catch (error) {
      // report-ok: returned as a failed spawn, which performSpawn hands to
      // handleSpawnFailure, and that reports it through recordSpawnFailure.
      // The host was lost or did not answer in time. A host that still runs
      // the request later would start a PTY no handle holds, so a kill follows
      // it (commands keep their order, and an unknown ptyId is a no-op). To the
      // session this is a spawn that failed, and it is reported as one: a
      // throw here skipped the failure path and left a promoted queue row
      // `queued` for good. A timeout's report waits for the late answer.
      noteHostRequestWait(error, { method: 'spawn', waitedMs: Date.now() - sentAtMs });
      const facts = ptyHostTimeoutFactsOf(error);
      if (facts) {
        facts.lateAnswer = lateAnswer;
        lateAnswerBound = setTimeout(() => settleLateAnswer?.({ outcome: 'none', answeredAfterMs: null }), LATE_SPAWN_ANSWER_BOUND_MS);
        lateAnswerBound.unref();
      }
      this.transport.post({ type: 'kill', ptyId });
      return { ok: false, error: error instanceof Error ? error : new Error(String(error)), previousScrollback: '' };
    }
    if (!result.ok) {
      return { ok: false, error: fromPtyHostError(result.error), previousScrollback: result.previousScrollback };
    }
    // A spawn on a remote host answers with a pid on THAT machine. Keeping it would let a local
    // kill, wait or probe signal an unrelated process here, so the handle carries none (#913).
    const handle = new RemotePty(ptyId, params.hostId === undefined ? result.pid : null, params.cols, params.rows, this.transport, params.sessionId, params.hostId ?? null);
    this.handles.set(ptyId, handle);
    return { ok: true, pty: handle };
  }

  /**
   * Run `listener` when this PTY exits. The disposable detaches it; the quit
   * path does, so a late exit cannot land on a torn-down session.
   */
  onPtyExit(ptyId: number, listener: PtyExitListener): PtyDisposable {
    this.exitListeners.set(ptyId, listener);
    return {
      dispose: () => {
        if (this.exitListeners.get(ptyId) === listener) this.exitListeners.delete(ptyId);
      },
    };
  }

  /** The wait of a request about a session on an SSH host, or undefined for the transport's own. */
  private remoteWait(isItsHandle: (handle: RemotePty) => boolean): { timeoutMs: number } | undefined {
    for (const handle of this.handles.values()) {
      if (handle.hostId !== null && isItsHandle(handle)) return { timeoutMs: REMOTE_REQUEST_TIMEOUT_MS };
    }
    return undefined;
  }

  private sessionWait(sessionId: string): { timeoutMs: number } | undefined {
    return this.remoteWait((handle) => handle.sessionId === sessionId);
  }

  getScrollback(sessionId: string, settle: boolean): Promise<string> {
    return this.transport.request('getScrollback', { sessionId, settle }, this.sessionWait(sessionId));
  }

  /** A renderer's replay, answered on its port (`getScrollbackForRenderer` in the core). */
  getScrollbackForRenderer(sessionId: string, settle: boolean, rendererId: number, requestId: number): Promise<ScrollbackInvokeResult> {
    return this.transport.request('getScrollbackForRenderer', { sessionId, settle, rendererId, requestId }, this.sessionWait(sessionId));
  }

  /** Resolve once the PTY's write queue has written everything queued so far. */
  drainWrites(ptyId: number): Promise<true> {
    return this.transport.request('drainWrites', { ptyId }, this.remoteWait((handle) => handle.ptyId === ptyId));
  }

  /** The host ledger's draft for the session, now (`getPromptDraft` in the core). */
  getPromptDraft(sessionId: string): Promise<string | null> {
    return this.transport.request('getPromptDraft', { sessionId }, this.sessionWait(sessionId));
  }

  attachRendererPort(rendererId: number, port: RendererPort): void {
    this.transport.attachRendererPort(rendererId, port);
  }

  getSerializedFrame(sessionId: string, settle: boolean): Promise<string> {
    return this.transport.request('getSerializedFrame', { sessionId, settle }, this.sessionWait(sessionId));
  }

  getSeedFrame(sessionId: string, settle: boolean, scrollbackLines?: number): Promise<SeedFrameResult> {
    return this.transport.request('getSeedFrame', { sessionId, settle, scrollbackLines }, this.sessionWait(sessionId));
  }

  /** `tailChars` asks for only the ring's end; a host program from before it sends the whole ring. */
  getRawScrollback(sessionId: string, options: { timeoutMs?: number; tailChars?: number } = {}): Promise<string> {
    const params = options.tailChars === undefined ? { sessionId } : { sessionId, tailChars: options.tailChars };
    return this.transport.request('getRawScrollback', params, options.timeoutMs === undefined ? this.sessionWait(sessionId) : { timeoutMs: options.timeoutMs });
  }

  /** The bytes this session's PTY produced, without the ring a respawn carried over. */
  getOwnRawOutput(sessionId: string): Promise<string> {
    return this.transport.request('getRawScrollback', { sessionId, ownOutputOnly: true }, this.sessionWait(sessionId));
  }

  getOutputPeek(sessionId: string): Promise<string[]> {
    return this.transport.request('getOutputPeek', { sessionId }, this.sessionWait(sessionId));
  }

  /** The find bar's history view (`HistoryViews.open` in the host). */
  openHistoryView(sessionId: string): Promise<HistoryViewOpenResult> {
    return this.transport.request('openHistoryView', { sessionId }, this.sessionWait(sessionId));
  }

  /**
   * Spawn a raw PTY in the host for a probe. Rejects with
   * `HostUnavailableError` when the host cannot be asked, and with the spawn's
   * own error when it failed there.
   */
  async spawnRaw(file: string, args: string[] | string, options: OffMainPtyOptions): Promise<RemoteRawPty> {
    const ptyId = this.nextPtyId;
    this.nextPtyId += 1;
    let result: PtyHostRawSpawnResult;
    try {
      result = await this.transport.request('spawnRaw', { ptyId, file, args, ...options }, { timeoutMs: SPAWN_REQUEST_TIMEOUT_MS });
    } catch (error) {
      // The caller spawns locally instead. A host that only timed out may
      // still run the request, and the probe would then run twice, so a kill
      // follows it (an unknown ptyId is a no-op).
      this.transport.post({ type: 'kill', ptyId });
      throw new HostUnavailableError(error instanceof Error ? error.message : String(error));
    }
    if (!result.ok) throw fromPtyHostError(result.error);
    const handle = new RemoteRawPty(ptyId, result.pid, this.transport);
    this.rawHandles.set(ptyId, handle);
    return handle;
  }

  /**
   * Start an agent CLI run in the host (`host-cli-processes.ts`). Returns at
   * once; a spawn that fails there arrives as the handle's `error` event.
   */
  spawnCli(command: string, args: string[], options: OffMainCliOptions): RemoteCliProcess {
    const processId = this.nextProcessId;
    this.nextProcessId += 1;
    const handle = new RemoteCliProcess(processId, this.transport, options.outlivesApp === true);
    this.cliHandles.set(processId, handle);
    this.transport.post({ type: 'cliSpawn', params: { processId, command, args, ...options } });
    return handle;
  }

  /** Run a one-shot child process in the host (see `host-exec.ts`). */
  exec(request: HostExecRequest, timeoutMs: number): Promise<HostExecResult> {
    return this.transport.request('exec', request, { timeoutMs });
  }

  /** The process table, from the host's persistent probe. With a PTY root about to
   *  be killed, that shell's children come back marked (`HostProcessInfo.startedByShell`). */
  listProcesses(shellPid?: number): Promise<HostProcessInfo[]> {
    return this.transport.request('listProcesses', shellPid === undefined ? {} : { shellPid });
  }

  /**
   * Kill what the given tasks left running (see `process-tag/tagged-reap.ts`).
   * `onLateResult` gets the answer of a reap that ran past `timeoutMs`.
   */
  reapTaggedProcesses(
    request: TaggedReapRequest,
    timeoutMs: number,
    onLateResult?: (result: TaggedReapResult) => void,
  ): Promise<TaggedReapResult> {
    return this.transport.request('reapTaggedProcesses', request, { timeoutMs, onLateResult });
  }

  /**
   * Stop one process a reap reported (see `process-tag/tagged-reap.ts`).
   * `onLateResult` gets the answer of a Stop that ran past `timeoutMs`.
   */
  stopReportedProcess(
    request: StopProcessRequest,
    timeoutMs: number,
    onLateResult?: (result: StopProcessResult) => void,
  ): Promise<StopProcessResult> {
    return this.transport.request('stopReportedProcess', request, { timeoutMs, onLateResult });
  }

  /** Whether each reported process still runs (see `process-tag/tagged-reap.ts`). */
  checkReportedProcesses(identities: Array<{ pid: number; startKey: string }>, timeoutMs: number): Promise<Array<boolean | null>> {
    return this.transport.request('checkReportedProcesses', { identities }, { timeoutMs });
  }

  /** What these tasks have running, signalling nothing (see `process-tag/task-tree-probe.ts`). */
  probeTaskProcesses(request: TaskProbeRequest, timeoutMs: number): Promise<TaskProbeResult> {
    return this.transport.request('probeTaskProcesses', request, { timeoutMs });
  }

  /** Wait for what these tasks' exited shells left running to exit (see `exited-root-wait.ts`). */
  awaitAgentExit(taskIds: string[], timeoutMs: number): Promise<AgentExitWaitResult> {
    return this.transport.request('awaitAgentExit', { taskIds }, { timeoutMs });
  }

  getDiagnostics(): Promise<PtyHostDiagnostics> {
    return this.transport.request('getDiagnostics', {});
  }

  shutdown(exitWaitMs?: number): void {
    this.transport.shutdown(exitWaitMs);
  }

  private dispatch(event: PtyHostEvent): void {
    switch (event.type) {
      case 'cliSpawned':
        this.cliHandles.get(event.processId)?.deliverSpawned(event.pid);
        return;
      case 'cliData':
        this.cliHandles.get(event.processId)?.deliverData(event.stream, event.data);
        return;
      case 'cliError':
        this.cliHandles.get(event.processId)?.deliverError(fromPtyHostError(event.error));
        return;
      case 'cliExit':
        this.cliHandles.get(event.processId)?.deliverExit(event.code, event.signal);
        return;
      case 'cliClose': {
        const cliHandle = this.cliHandles.get(event.processId);
        this.cliHandles.delete(event.processId);
        cliHandle?.deliverClose(event.code, event.signal);
        return;
      }
      default:
        break;
    }
    if (event.type === 'rawData') {
      this.rawHandles.get(event.ptyId)?.deliverData(event.data);
      return;
    }
    if (event.type === 'rawExit') {
      const rawHandle = this.rawHandles.get(event.ptyId);
      this.rawHandles.delete(event.ptyId);
      rawHandle?.deliverExit(event.exitCode, event.signal);
      return;
    }
    if (event.type === 'remoteSessions') {
      this.endLostRemoteSessions(event.lost);
      // Main's session manager hears it too. The adoptable ones are reported, not adopted: nothing takes them on yet.
      this.eventHandler?.(event);
      return;
    }
    if (event.type === 'exit') {
      const handle = this.handles.get(event.ptyId);
      handle?.markExited();
      this.handles.delete(event.ptyId);
      const listener = this.exitListeners.get(event.ptyId);
      this.exitListeners.delete(event.ptyId);
      listener?.(event.exitCode, event.signal);
      return;
    }
    this.eventHandler?.(event);
  }

  /**
   * A host's reconnect found sessions it no longer holds: the daemon there was restarted, or the
   * machine was, and their PTYs went with it. Each ends as a lost local host ends its PTYs, through
   * its own exit listener with the lost code, and the recovery path resumes the agents.
   */
  private endLostRemoteSessions(lostSessionIds: readonly string[]): void {
    const lost = new Set(lostSessionIds);
    const lostSessions: string[] = [];
    for (const handle of [...this.handles.values()]) {
      if (!handle.isOnRemoteHost || !lost.has(handle.sessionId)) continue;
      const listener = this.exitListeners.get(handle.ptyId);
      this.handles.delete(handle.ptyId);
      this.exitListeners.delete(handle.ptyId);
      handle.markExited();
      lostSessions.push(handle.sessionId);
      try {
        listener?.(PTY_HOST_LOST_EXIT_CODE);
      } catch (error) {
        // As above, for a session its SSH host reported lost after a reconnect.
        sessionManagerReporter.report(error, { tags: { stage: 'host_lost_exit' } });
        console.error('[pty-host] exit handling after a remote session was lost failed:', error);
      }
    }
    if (lostSessions.length > 0) this.lifecycleHandler?.onHostLost(lostSessions);
  }

  /**
   * The PTYs a dead local host took with it. A PTY on a remote host (#913) is not one of them: the
   * local host crashing says nothing of an agent running on another machine, whose end is reported by
   * its own link once it reconciles (`remote-link.ts`), never by this.
   */
  private takeLiveHandles(): Array<{ handle: RemotePty; listener: PtyExitListener | undefined }> {
    const live = [...this.handles.values()]
      .filter((handle) => !handle.isOnRemoteHost)
      .map((handle) => ({ handle, listener: this.exitListeners.get(handle.ptyId) }));
    for (const { handle } of live) {
      this.handles.delete(handle.ptyId);
      this.exitListeners.delete(handle.ptyId);
    }
    return live;
  }
}

export interface InProcessPtyHostOptions {
  resolveAgent(sessionId: string, agentName: string | null): AgentParser | undefined;
  transcriptSinkFor(projectId: string): TranscriptSink | null;
}

/**
 * The host core run inside this process: commands and events are synchronous
 * calls, requests resolve on the next microtask. Used by unit tests, which
 * mock node-pty and drive output synchronously, and as the host when no
 * utility process is configured.
 */
export class InProcessPtyHostTransport implements PtyHostTransport {
  readonly core: PtyHostCore;
  readonly hostPid = null;
  private listener: ((event: PtyHostEvent) => void) | null = null;

  constructor(options: InProcessPtyHostOptions) {
    this.core = new PtyHostCore({
      emit: (event) => this.listener?.(event),
      resolveAgent: options.resolveAgent,
      transcriptSinkFor: options.transcriptSinkFor,
      coalesceMs: 0,
    });
  }

  post(command: PtyHostCommand): void {
    this.core.handleCommand(command);
  }

  /** In this process the port is main's own end, so typing runs on main's loop:
   *  the fallback after repeated host crashes, and the unit tests' host. */
  attachRendererPort(rendererId: number, port: RendererPort): void {
    this.core.attachRendererPort(rendererId, port);
  }

  request<M extends PtyHostMethod>(method: M, params: PtyHostRequestMap[M]['params']): Promise<PtyHostRequestMap[M]['result']> {
    try {
      return Promise.resolve(this.core.handleRequest(method, params));
    } catch (error) {
      return Promise.reject(error);
    }
  }

  setEventListener(listener: (event: PtyHostEvent) => void): void {
    this.listener = listener;
  }

  shutdown(): void {
    this.core.finalizeTranscripts();
    this.core.disposeProcessTable();
  }
}
