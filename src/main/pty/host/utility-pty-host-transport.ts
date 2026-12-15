/**
 * Main's transport to the `kangentic-pty-host` utility process
 * (`pty-host-entry.ts`), which owns every PTY.
 *
 * The shape follows the other workers (`retrieval-client.ts`): a fork through
 * `UTILITY_PROCESS_STDIO` with stderr captured, an init handshake, a
 * request-id map, and a restart policy that is the route to crash telemetry.
 * What differs, because terminals are the app's core:
 *
 * - Forked eagerly and kept for the app's life. Commands and requests posted
 *   before it is ready queue in the process's own message pipe, in order.
 * - A crash restarts the host at once (then after 1, 5 and 15 s), as VS Code
 *   restarts its pty host. Every PTY the dead host held is reported exited,
 *   and main replays its focus and tap sets to the new one.
 * - Past the crash cap it does not latch off: it falls back to the host core
 *   running inside main (`InProcessPtyHostTransport`), which is how every
 *   terminal ran before the host existed. A slower app beats no terminals.
 * - A request with no answer rejects by type: `PtyHostTimeoutError` when a
 *   running host let its budget run out, `PtyHostExitedError` when the host
 *   exited first or was still down. An error the host sends back stays a plain
 *   `Error`. A timeout cancels nothing in the host, so a caller can ask for the
 *   late answer (`onLateResult`): a reap main gave up on may still kill.
 * - The host runs reaps and Stops one batch at a time. It posts
 *   `batch-started` as each starts, and every request of that method still
 *   waiting gets its budget back, so time spent queued never counts.
 * - A heartbeat (VS Code's intervals) logs a host that stops answering, and
 *   reports the stall once it ends, with how it ended and the host's stderr.
 * - Quit posts `shutdown`; the host flushes, kills, waits for the exit
 *   callbacks and exits itself. Its pid joins the before-quit drain.
 */

import path from 'node:path';
import { app, utilityProcess, type MessagePortMain, type UtilityProcess } from 'electron';
import { recordRelayedSyncSpan, relayLagRecord } from '../../diagnostics/event-loop-lag';
import { markPtyHostRunningInMain } from '../../diagnostics/descriptor-table';
import { MAIN_TIMER_LATE_MS } from '../../utility-process/late-timer';
import { isProcessAppNapState, type ProcessAppNapState } from '../../platform/app-nap-activity';
import { unpacked } from '../../utility-process/paths';
import { STDERR_DRAIN_BOUND_MS, UtilityRestartPolicy } from '../../utility-process/restart-policy';
import { killChildTreeByPid } from '../../shared/child-tree-stop';
import { StderrTail, UTILITY_PROCESS_STDIO, captureWorkerStderr } from '../../utility-process/stderr-tail';
import type { PtyHostLifecycleListener, PtyHostRequestOptions, PtyHostTransport } from './pty-host-client';
import type { HostSchedulingGap, HostSchedulingGapMark } from './host-scheduling-gap';
import {
  type FromPtyHostMessage,
  type PtyHostCommand,
  type PtyHostEvent,
  type PtyHostMethod,
  type PtyHostRequest,
  type PtyHostRequestMap,
  type QueuedPtyHostMethod,
  type ToPtyHostMessage,
  fromPtyHostError,
} from './protocol';
import { HOST_STDERR_SETTLE_MS, PtyHostExitedError, PtyHostTimeoutError, noteTimeoutFacts } from './pty-host-request-errors';
import {
  isHeldOrNone,
  isOsSchedulingStall,
  notePtyHostOsSchedulingStall,
  recordPtyHostStallAtQuit,
  reportPtyHostHeartbeatStall,
  stallMayBeOsScheduling,
  type PtyHostHeartbeatStall,
  type PtyHostHeartbeatStallOutcome,
} from './pty-host-report';
import { sessionManagerReporter } from '../session-manager-report';

const SERVICE_NAME = 'kangentic-pty-host';
/** VS Code's pty host restart cap. */
const MAX_CRASHES = 5;
/** The first restart is immediate: every terminal is waiting on it. */
const RESTART_BACKOFF_MS: readonly number[] = [0, 1_000, 5_000, 15_000];
/** How often a restart waiting out its backoff checks the policy again. */
const RESTART_POLL_MS = 250;
/** A request's budget. The host answers between output chunks; a scrollback
 *  sample waits at most a 400 ms repaint settle plus a 1 s serialize. */
const REQUEST_TIMEOUT_MS = 15_000;
/** VS Code's heartbeat: a beat every 5 s, unresponsive after 11 s. */
const HEARTBEAT_INTERVAL_MS = 5_000;
const HEARTBEAT_UNRESPONSIVE_MS = 11_000;
/** A threshold timer this late did not watch the host: the machine slept, or main's own loop
 *  did not run, for over four times the ping's budget. The budget ran out while nothing was
 *  measuring, so the beat says nothing about the host and is voided (Sentry DESKTOP-43 fired
 *  15.7 h late). Four budgets is far above any hold of main the stall report exists to name,
 *  and a host that stays frozen is still caught by the next beat, whose timer fires on time. */
const HEARTBEAT_UNMEASURED_LATE_MS = 4 * REQUEST_TIMEOUT_MS;
/** A threshold timer this late says main's own loop did not run for 5 s (`MAIN_TIMER_LATE_MS`,
 *  shared with the retrieval worker's ready timer). A late beat with no new watchdog line measured
 *  main, not the host, and is voided (Sentry DESKTOP-43 on 0.62.0 fired 18.7 s late with no
 *  line). A late beat with a line still reports, since the host was held too. */
export const HEARTBEAT_LATE_TIMER_MS = MAIN_TIMER_LATE_MS;
/** How long a late beat's end waits before it reads the host's stderr. Main resumes with its
 *  overdue timers, the threshold and the ping's timeout, before it reads the pipe, so the line
 *  the watchdog wrote during the hold lands after them. */
export const LATE_BEAT_SETTLE_MS = HOST_STDERR_SETTLE_MS;
/**
 * How long an answered stall waits for the host's own watchdog line, read every
 * `LATE_BEAT_SETTLE_MS`, when macOS may have left the host unrun
 * (`stallMayBeOsScheduling`). The descheduled host writes the line
 * once the OS runs it again, and main may resume later still: on 0.70.0 main's
 * threshold timer fired 4.3 s late and one read 1 s after the answer missed it
 * (Sentry DESKTOP-43). Under 16 s on purpose: `settlingStall` is one slot, and
 * the next beat cannot stall and end sooner than the interval plus the
 * threshold after this one ended.
 */
export const HOST_GAP_LINE_WAIT_MS = 10_000;
/** Late answers kept waiting at once. A live host whose reap hung never answers,
 *  so past this the oldest entry goes rather than one per reap for the run. */
const MAX_LATE_RESULTS = 64;

/**
 * Where to fork the host from. Windows and Linux fork it from the unpacked
 * tree, where node-pty's ConPTY conout worker thread loads from a real
 * directory. macOS forks it from inside the asar: node-pty finds its
 * spawn-helper by rewriting `app.asar` to `app.asar.unpacked` in its own
 * path (lib/unixTerminal.js), which on an already unpacked path doubles to
 * `app.asar.unpacked.unpacked` and no terminal spawns. From the asar, node-pty
 * and better-sqlite3 load as they did in main, with Electron's asar support
 * (asar-fs-wrapper, active in utility processes) redirecting their native
 * binaries to the unpacked tree.
 */
export function ptyHostEntryPath(bundleDirectory: string, platform: NodeJS.Platform = process.platform): string {
  const bundled = path.join(bundleDirectory, 'pty-host.js');
  return platform === 'darwin' ? bundled : unpacked(bundled);
}

/**
 * Where the host starts its spawn worker from (`spawn-worker-entry.ts`): the
 * unpacked tree on every platform. A worker thread loads its file with Node's
 * own loader, so the bundle is a real file, not one inside the asar.
 */
export function ptyHostSpawnWorkerPath(bundleDirectory: string): string {
  return unpacked(path.join(bundleDirectory, 'pty-host-spawn-worker.js'));
}

/** Where the host starts its transcript worker from (`transcript-worker-entry.ts`),
 *  unpacked as the spawn worker is. better-sqlite3 loads from the tree beside it. */
export function ptyHostTranscriptWorkerPath(bundleDirectory: string): string {
  return unpacked(path.join(bundleDirectory, 'pty-host-transcript-worker.js'));
}

interface PendingRequest {
  method: PtyHostMethod;
  /** The request's budget, restarted in full when a batch of its method starts. */
  budgetMs: number;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  /** Where the answer goes if it arrives after the budget ran out. */
  onLateResult?: (result: unknown) => void;
  /** Told when the late answer is an error. */
  onLateError?: () => void;
  /** Told when the host that owed the late answer exits first. */
  onLateLost?: () => void;
  /** Undefined only between the entry's creation and its first arming. */
  timer: ReturnType<typeof setTimeout> | undefined;
  /** Wall-clock time the current timer was armed, so its firing can say how late it was. */
  armedAt: number;
  /** Its timer gives a queued answer one turn and a late firing a second budget (`lateTimerGuard`). */
  guarded: boolean;
  /** The timer already fired late once and was given its budget again (`MAIN_TIMER_LATE_MS`). */
  rearmed: boolean;
  /** How late the firing that re-armed it was, so a timeout after the re-arm still says main was held. */
  lateBeforeRearmMs: number;
  /** The host's stderr when the request was sent. Kept here because a host restart replaces `childStderr`. */
  stderrTail: StderrTail | null;
  /** `StderrTail.watchdogLinesSeen` at the send, so a timeout can say whether the host was held after it. */
  watchdogLinesSeenBefore: number;
  /** For an `exec`, the other execs waiting when it was sent (`PtyHostTimeoutFacts.execQueue`). */
  execsWaitingAtSend: number;
}

/**
 * The one request method whose queue depth a timeout counts (`execQueue`). The host runs
 * an exec on its spawn worker, behind every exec ahead of it. CLI runs and git starts share
 * that worker but are not requests main counts.
 */
const SPAWN_WORKER_METHOD: PtyHostMethod = 'exec';

/** A late answer main still waits for: where it goes, who to tell if it is an error, and if its host dies first. */
interface LateResultWaiter {
  onLateResult?: (result: unknown) => void;
  onLateError?: () => void;
  onLateLost?: () => void;
}

/** One heartbeat's ping, from its send until it settles. */
interface HeartbeatBeat {
  startedAt: number;
  /** The host's stderr when the beat was sent. Kept here because a host exit
   *  drops `childStderr` before the ping's rejection runs. */
  stderrTail: StderrTail | null;
  /** Watchdog lines in that tail when the beat was sent, so the report names
   *  only a hold written during this stall. */
  watchdogLinesBefore: number;
  /** `StderrTail.watchdogLinesSeen` when the beat was sent. Decides a late beat
   *  (`mainHeldNotHost`), so a trim that drops an old line cannot hide a new one. */
  watchdogLinesSeenBefore: number;
  /** `StderrTail.notScheduledLinesSeen` when the beat was sent, so a stall can
   *  say the OS did not run the host during it (`isOsSchedulingStall`). */
  notScheduledLinesSeenBefore: number;
  /** Set when the ping passed `HEARTBEAT_UNRESPONSIVE_MS`. */
  stalled: boolean;
  /** How late the threshold timer fired on main's own loop. */
  timerLateMs: number;
  /** The other requests waiting on the host when the stall was seen. */
  inFlight: string[];
  /** The host's own App Nap activity as it last said, read when the stall was seen. */
  hostAppNapActivity: ProcessAppNapState;
  /** An agent was working when the stall was seen, so `none` is not an idle app's (`stallMayBeOsScheduling`). */
  agentWorking: boolean;
  /** The stall was handed to the report once, whichever way it ended first. */
  ended: boolean;
}

/** A late beat that ended and is waiting out `LATE_BEAT_SETTLE_MS` before it decides. */
interface SettlingStall {
  beat: HeartbeatBeat;
  outcome: PtyHostHeartbeatStallOutcome;
  answeredAfterMs: number | null;
  timer: ReturnType<typeof setTimeout>;
}

export interface UtilityPtyHostTransportOptions {
  projectsDir: string;
  /** Where a heartbeat stall the app quits on is written for the next launch
   *  to report (`recordPtyHostStallAtQuit`). Without one it is dropped. */
  stallAtQuitFilePath?: string;
  /** Whether any agent is working now (`anyAgentWorking`). A stall with no App
   *  Nap activity held is the OS only when none is. Without it, one is assumed
   *  to be, so that stall reports. */
  agentWorking?: () => boolean;
}

export class UtilityPtyHostTransport implements PtyHostTransport {
  private child: UtilityProcess | null = null;
  private childStderr: StderrTail | null = null;
  private readonly pending = new Map<number, PendingRequest>();
  /**
   * Timed-out requests the running host may still answer, by id, oldest first.
   * An entry goes when its answer arrives, with the host that owed it, or as
   * the oldest once `MAX_LATE_RESULTS` are waiting.
   */
  private readonly lateResults = new Map<number, LateResultWaiter>();
  private nextRequestId = 1;
  private listener: ((event: PtyHostEvent) => void) | null = null;
  private lifecycle: PtyHostLifecycleListener | null = null;
  private readonly restartPolicy = new UtilityRestartPolicy({
    service: SERVICE_NAME,
    maxCrashes: MAX_CRASHES,
    backoffMs: RESTART_BACKOFF_MS,
    // Each host crash ends every terminal, so the first one of a run reports,
    // not only the fifth inside the window.
    reportFirstCrash: true,
  });
  /** Set once the crash cap is reached: the host core runs in main from then on. */
  private fallback: PtyHostTransport | null = null;
  private fallbackFactory: (() => PtyHostTransport) | null = null;
  /** Messages for a host that is restarting after a crash, sent once it is up,
   *  each with the ports it transfers (a renderer's, for `attachRendererPort`). */
  private readonly queuedWhileDown: Array<{ message: ToPtyHostMessage; transfer?: MessagePortMain[] }> = [];
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatInFlight = false;
  /** The beat whose ping has not settled yet, for a quit that ends its stall. */
  private currentBeat: HeartbeatBeat | null = null;
  /** `watchdogLinesSeen` when last read, and when a new line was last noticed (`hostHeldWithin`). */
  private watchdogLinesNoted = 0;
  private hostHoldNotedAt: number | null = null;
  /** The late beat waiting out its settle, for a quit that lands inside it. */
  private settlingStall: SettlingStall | null = null;
  private shuttingDown = false;
  private hadHost = false;
  /** A host exited unexpectedly since the last `ready`, before or after its
   *  own. Commands posted straight to it died with it, so the next `ready` is
   *  a restart even when the lost host never said ready itself. */
  private lostSinceReady = false;
  /** The current host's App Nap activity as it last said (`appNapState`), for a
   *  stall's report: a host that is not answering cannot be asked then (Sentry
   *  DESKTOP-43). `unreported` from each fork until the host says. */
  private hostAppNapState: ProcessAppNapState = 'unreported';

  constructor(private readonly options: UtilityPtyHostTransportOptions) {}

  get hostPid(): number | null {
    if (this.fallback) return null;
    return this.child?.pid ?? null;
  }

  stopLostPtyTree(pid: number): void {
    killChildTreeByPid(pid);
  }

  setEventListener(listener: (event: PtyHostEvent) => void): void {
    this.listener = listener;
    this.fallback?.setEventListener(listener);
  }

  setLifecycleListener(listener: PtyHostLifecycleListener): void {
    this.lifecycle = listener;
  }

  setFallbackFactory(factory: () => PtyHostTransport): void {
    this.fallbackFactory = factory;
  }

  /** Fork the host now, ahead of the first spawn. */
  start(): void {
    if (this.fallback || this.shuttingDown) return;
    this.ensureChild();
  }

  post(command: PtyHostCommand): void {
    if (this.fallback) {
      this.fallback.post(command);
      return;
    }
    this.send(command);
  }

  /** Hand a renderer's port to the host, transferred with the message, in order
   *  with every command posted before and after it. */
  attachRendererPort(rendererId: number, port: MessagePortMain): void {
    if (this.fallback) {
      this.fallback.attachRendererPort(rendererId, port);
      return;
    }
    this.send({ type: 'attachRendererPort', rendererId }, [port]);
  }

  request<M extends PtyHostMethod>(
    method: M,
    params: PtyHostRequestMap[M]['params'],
    options?: PtyHostRequestOptions<PtyHostRequestMap[M]['result']>,
  ): Promise<PtyHostRequestMap[M]['result']> {
    if (this.fallback) return this.fallback.request(method, params, options);
    const requestId = this.nextRequestId;
    this.nextRequestId += 1;
    return new Promise<PtyHostRequestMap[M]['result']>((resolve, reject) => {
      const budgetMs = options?.timeoutMs ?? REQUEST_TIMEOUT_MS;
      const entry: PendingRequest = {
        method,
        budgetMs,
        resolve: resolve as (result: unknown) => void,
        reject,
        onLateResult: options?.onLateResult as ((result: unknown) => void) | undefined,
        onLateError: options?.onLateError,
        onLateLost: options?.onLateLost,
        timer: undefined,
        armedAt: 0,
        guarded: options?.lateTimerGuard !== false,
        rearmed: false,
        lateBeforeRearmMs: 0,
        stderrTail: null,
        watchdogLinesSeenBefore: 0,
        execsWaitingAtSend: method === SPAWN_WORKER_METHOD ? this.execsWaiting() : 0,
      };
      this.pending.set(requestId, entry);
      this.armTimer(requestId, entry);
      const message: PtyHostRequest<M> = { type: 'request', id: requestId, method, params };
      this.send(message);
      // Read after the send, which forks a host that was not up yet. Null while a restart waits.
      entry.stderrTail = this.childStderr;
      entry.watchdogLinesSeenBefore = this.childStderr?.watchdogLinesSeen() ?? 0;
    });
  }

  /**
   * Arm a request's timeout on its entry. The timer runs on main's loop, so when
   * main itself did not run for most of the budget (a held loop, a swapped-out
   * or descheduled app), it measured main, not the host (Sentry DESKTOP-69). A
   * timer that fired over `MAIN_TIMER_LATE_MS` late is armed again once, as the
   * retrieval worker's ready timer is, and that re-arm is what a held main relies
   * on. Every firing also gives an answer queued behind it one turn. On Windows
   * (Electron 45.4.1) a utility-process reply that arrived while main was held
   * reached main before the overdue timer in 48 of 48 trials, so the turn caught
   * nothing there. It stays for the platforms that were not measured. The re-arm
   * only lengthens main's wait: the host sizes a ConPTY retry from the spawn's
   * own send (`retryWindowMs`), on its own clock. It reads the wall clock on
   * purpose: a sleep inside the budget reads as late too, and the host slept as
   * well.
   */
  private armTimer(requestId: number, entry: PendingRequest): void {
    entry.armedAt = Date.now();
    const budgetMs = entry.budgetMs;
    const timer = setTimeout(() => {
      const lateMs = Math.max(0, Date.now() - entry.armedAt - budgetMs);
      if (entry.guarded) setImmediate(() => this.onRequestTimer(requestId, timer, lateMs));
      else this.onRequestTimer(requestId, timer, lateMs);
    }, budgetMs);
    timer.unref();
    entry.timer = timer;
  }

  /**
   * A request's timeout, one turn after its timer fired. A request still queued
   * for a host that is down never reached a running one, so it fails as a lost
   * host, not a slow one: the task reap reports the two apart (`host_exited`,
   * `host_timeout`). A running host keeps working on a request that timed out, so
   * a caller that asked for its late answer still gets it. Its `timerLateMs` is the
   * latest any of its timers fired, so a timeout after a re-arm still says main
   * was held.
   */
  private onRequestTimer(requestId: number, timer: ReturnType<typeof setTimeout>, lateMs: number): void {
    const entry = this.pending.get(requestId);
    // Answered during the turn, or given its budget back by `batch-started` since.
    if (!entry || entry.timer !== timer) return;
    if (entry.guarded && lateMs > MAIN_TIMER_LATE_MS && !entry.rearmed) {
      entry.rearmed = true;
      entry.lateBeforeRearmMs = lateMs;
      console.info(`[pty-host] the ${entry.method} request's timer fired ${Math.round(lateMs / 1000)} s late; main's loop did not run, waiting again`);
      this.armTimer(requestId, entry);
      return;
    }
    this.pending.delete(requestId);
    const neverPosted = this.queuedWhileDown.some(({ message }) => message.type === 'request' && message.id === requestId);
    if (neverPosted) {
      entry.reject(new PtyHostExitedError(`The pty host exited and did not answer ${entry.method} in time`));
      return;
    }
    if (entry.onLateResult || entry.onLateError || entry.onLateLost) {
      this.lateResults.set(requestId, { onLateResult: entry.onLateResult, onLateError: entry.onLateError, onLateLost: entry.onLateLost });
      if (this.lateResults.size > MAX_LATE_RESULTS) {
        const oldestId = this.lateResults.keys().next().value;
        if (oldestId !== undefined) this.lateResults.delete(oldestId);
      }
    }
    const error = new PtyHostTimeoutError(entry.method);
    const { stderrTail, watchdogLinesSeenBefore } = entry;
    noteTimeoutFacts(error, {
      method: entry.method,
      timerLateMs: Math.max(lateMs, entry.lateBeforeRearmMs),
      hostHeld: () => (stderrTail ? stderrTail.watchdogLinesSeen() > watchdogLinesSeenBefore : null),
      lateAnswer: null,
      // This one is already out of `pending`, so the count is of the others.
      execQueue: entry.method === SPAWN_WORKER_METHOD ? { atSend: entry.execsWaitingAtSend, atTimeout: this.execsWaiting() } : null,
    });
    entry.reject(error);
  }

  /** Exec requests main is still waiting on the host for. */
  private execsWaiting(): number {
    let count = 0;
    for (const entry of this.pending.values()) {
      if (entry.method === SPAWN_WORKER_METHOD) count += 1;
    }
    return count;
  }

  /**
   * Hand a late answer to the caller that asked for it, once. An error answer has
   * no result to pass on, so only `onLateError` hears of it: a spawn's report says
   * the host answered late with an error, not that it never answered.
   */
  private deliverLateResult(requestId: number, ok: boolean, result: unknown): void {
    const waiter = this.lateResults.get(requestId);
    if (!waiter) return;
    this.lateResults.delete(requestId);
    if (!ok) {
      try {
        waiter.onLateError?.();
      } catch (error) {
        sessionManagerReporter.report(error, { tags: { stage: 'late_answer_error' } });
      }
      return;
    }
    try {
      waiter.onLateResult?.(result);
    } catch (error) {
      // A reap or a Stop that timed out still ran in the host. Its late answer
      // is the only word of what it killed, so the toast and the Done worktree
      // retry that hang off it never happen.
      sessionManagerReporter.report(error, { tags: { stage: 'late_reap_answer' } });
      console.warn('[pty-host] a late answer could not be handled:', error);
    }
  }

  /**
   * The host started a reap batch or a Stop: every request of that method
   * still waiting gets its full budget again from now. The host runs them one
   * at a time, so a request queued behind a healthy batch is charged only for
   * its own; it times out when the batch running overruns, or when the host
   * stops answering.
   */
  private restartBudgets(method: QueuedPtyHostMethod): void {
    for (const [requestId, entry] of this.pending) {
      if (entry.method !== method) continue;
      clearTimeout(entry.timer);
      this.armTimer(requestId, entry);
    }
  }

  shutdown(exitWaitMs?: number): void {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.stopHeartbeat();
    this.recordStallAtQuit();
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = null;
    if (this.fallback) {
      this.fallback.shutdown();
      return;
    }
    const child = this.child;
    if (!child) return;
    try {
      child.postMessage({ type: 'shutdown', exitWaitMs } satisfies PtyHostCommand);
    } catch {
      // report-ok: a host that cannot take the shutdown message is already on its way
      // out, and the kill ends it, which is what the quit wanted.
      child.kill();
    }
  }

  private send(message: ToPtyHostMessage, transfer?: MessagePortMain[]): void {
    const child = this.ensureChild();
    if (!child) {
      this.queuedWhileDown.push({ message, transfer });
      return;
    }
    try {
      child.postMessage(message, transfer);
    } catch {
      // report-ok: the host died between the check and the post. onHostExit rejects
      // every request it held and hands the crash to restartPolicy.recordCrash.
    }
  }

  private ensureChild(): UtilityProcess | null {
    if (this.child) return this.child;
    if (this.shuttingDown || this.fallback || this.restartTimer) return null;
    if (!this.restartPolicy.maySpawn()) return null;

    const hostPath = ptyHostEntryPath(__dirname);
    let child: UtilityProcess;
    try {
      child = utilityProcess.fork(hostPath, [], { serviceName: SERVICE_NAME, stdio: UTILITY_PROCESS_STDIO });
    } catch (error) {
      // report-ok: restartPolicy.recordCrash below takes it as fork_failed and does the
      // reporting, and afterHostLost schedules the next attempt.
      console.warn('[pty-host] fork failed:', error);
      this.restartPolicy.recordCrash(null, undefined, { cause: 'fork_failed' });
      this.afterHostLost();
      return null;
    }
    this.child = child;
    this.hostAppNapState = 'unreported';
    const stderrTail = new StderrTail();
    this.childStderr = stderrTail;
    captureWorkerStderr(child, stderrTail, !app.isPackaged);
    child.on('message', (message: unknown) => this.onHostMessage(child, message));
    child.on('exit', (code: number) => this.onHostExit(child, code, stderrTail));
    child.postMessage({
      type: 'init',
      projectsDir: this.options.projectsDir,
      mainExecutable: process.execPath,
      spawnWorkerPath: ptyHostSpawnWorkerPath(__dirname),
      transcriptWorkerPath: ptyHostTranscriptWorkerPath(__dirname),
    } satisfies ToPtyHostMessage);
    // Whatever was posted while the previous host was down goes after init,
    // except a request whose caller already timed out (`switchToFallback`
    // skips it too): that caller was told it failed and may retry, and an
    // exec that writes (`git worktree remove --force`) would then run twice.
    for (const { message, transfer } of this.queuedWhileDown.splice(0)) {
      if (message.type === 'request' && !this.pending.has(message.id)) continue;
      child.postMessage(message, transfer);
    }
    return child;
  }

  private onHostMessage(child: UtilityProcess, message: unknown): void {
    if (child !== this.child || typeof message !== 'object' || message === null) return;
    const record = message as FromPtyHostMessage;
    switch (record.type) {
      case 'reply': {
        const entry = this.pending.get(record.id);
        if (!entry) {
          this.deliverLateResult(record.id, record.ok, record.ok ? record.result : null);
          return;
        }
        this.pending.delete(record.id);
        clearTimeout(entry.timer);
        if (record.ok) entry.resolve(record.result);
        else entry.reject(fromPtyHostError(record.error));
        return;
      }
      case 'ready': {
        const restarted = this.hadHost || this.lostSinceReady;
        this.hadHost = true;
        this.lostSinceReady = false;
        this.startHeartbeat();
        this.lifecycle?.onHostUp(restarted);
        return;
      }
      case 'log':
        logFromHost(record.level, record.text);
        return;
      case 'slow-span':
        recordRelayedSyncSpan(`pty-host:${record.label}`, record.ms);
        return;
      case 'lag-record':
        relayLagRecord('pty-host', record.record);
        return;
      case 'batch-started':
        this.restartBudgets(record.method);
        return;
      case 'appNapState':
        // Checked, since a type does not survive the wire.
        if (isProcessAppNapState(record.state)) this.hostAppNapState = record.state;
        return;
      default:
        this.listener?.(record);
    }
  }

  private onHostExit(child: UtilityProcess, exitCode: number, stderrTail: StderrTail): void {
    if (child !== this.child) return;
    this.child = null;
    this.childStderr = null;
    this.stopHeartbeat();
    const lost = new PtyHostExitedError();
    for (const [requestId, entry] of this.pending) {
      clearTimeout(entry.timer);
      entry.reject(lost);
      this.pending.delete(requestId);
    }
    // The late answers this host owed died with it. A caller waiting on one is told now, not at its bound.
    const lostWaiters = [...this.lateResults.values()];
    this.lateResults.clear();
    for (const waiter of lostWaiters) {
      try {
        waiter.onLateLost?.();
      } catch (error) {
        sessionManagerReporter.report(error, { tags: { stage: 'late_answer_lost' } });
      }
    }
    if (this.shuttingDown) return;
    this.lostSinceReady = true;
    console.error(`[pty-host] exited unexpectedly (code ${exitCode}); every terminal it held has ended`);
    this.restartPolicy.recordCrash(exitCode, stderrTail);
    this.lifecycle?.onHostDown();
    this.afterHostLost();
  }

  /**
   * Restart the host once the policy's backoff allows it (at once after a
   * first crash), or fall back to the in-process core past the cap. Polls the
   * policy rather than computing the delay, so the policy stays the one
   * source of the backoff.
   */
  private afterHostLost(firstAttemptDelayMs = 0): void {
    if (this.shuttingDown || this.restartTimer) return;
    this.restartTimer = setTimeout(() => {
      this.restartTimer = null;
      if (this.shuttingDown) return;
      if (this.restartPolicy.exhausted) {
        this.switchToFallback();
        return;
      }
      if (!this.restartPolicy.maySpawn() || !this.ensureChild()) this.afterHostLost(RESTART_POLL_MS);
    }, firstAttemptDelayMs);
    this.restartTimer.unref?.();
  }

  private switchToFallback(): void {
    if (!this.fallbackFactory) {
      console.error('[pty-host] gave up restarting and has no in-process fallback; terminals are unavailable');
      return;
    }
    console.error('[pty-host] gave up restarting after repeated crashes; running terminals in the main process for the rest of this run');
    // Every terminal's pipes and files are main's from here, so a descriptor report says so.
    markPtyHostRunningInMain();
    const fallback = this.fallbackFactory();
    if (this.listener) fallback.setEventListener(this.listener);
    this.fallback = fallback;
    // Requests that were waiting for a restart are answered by the fallback.
    for (const { message, transfer } of this.queuedWhileDown.splice(0)) {
      if (message.type === 'init') continue;
      if (message.type === 'request') {
        const entry = this.pending.get(message.id);
        if (!entry) continue;
        this.pending.delete(message.id);
        clearTimeout(entry.timer);
        fallback.request(message.method, message.params).then(entry.resolve, entry.reject);
        continue;
      }
      if (message.type === 'attachRendererPort') {
        const port = transfer?.[0];
        if (port) fallback.attachRendererPort(message.rendererId, port);
        continue;
      }
      fallback.post(message);
    }
    this.lifecycle?.onHostUp(true);
  }

  /**
   * A ping every `HEARTBEAT_INTERVAL_MS`. One that passes
   * `HEARTBEAT_UNRESPONSIVE_MS` is logged at once and reported when it
   * settles, so the report says how the stall ended: answered late, the host
   * exited, no answer within the ping's budget, or the app quit. A beat whose
   * threshold timer fires over `HEARTBEAT_UNMEASURED_LATE_MS` late spanned a
   * sleep or a held main loop, and reports nothing. One over
   * `HEARTBEAT_LATE_TIMER_MS` late reports only when the host's watchdog wrote
   * a line during it (`mainHeldNotHost`). One the host answered while the OS
   * did not run it, by its own watchdog, with the app in the background and
   * every activity held or no agent working, is logged and counted, not sent
   * (`isOsSchedulingStall`).
   */
  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimer = setInterval(() => {
      this.noteHostHolds(Date.now());
      if (this.heartbeatInFlight) return;
      this.heartbeatInFlight = true;
      const beat: HeartbeatBeat = {
        startedAt: Date.now(),
        stderrTail: this.childStderr,
        watchdogLinesBefore: this.childStderr?.watchdogLineCount() ?? 0,
        watchdogLinesSeenBefore: this.childStderr?.watchdogLinesSeen() ?? 0,
        notScheduledLinesSeenBefore: this.childStderr?.notScheduledLinesSeen() ?? 0,
        stalled: false,
        timerLateMs: 0,
        inFlight: [],
        hostAppNapActivity: this.hostAppNapState,
        agentWorking: true,
        ended: false,
      };
      this.currentBeat = beat;
      const warnTimer = setTimeout(() => {
        const timerLateMs = Math.max(0, Date.now() - beat.startedAt - HEARTBEAT_UNRESPONSIVE_MS);
        // A beat that spans a sleep never stalls, so however its ping settles, nothing is sent.
        if (timerLateMs > HEARTBEAT_UNMEASURED_LATE_MS) {
          console.info(`[pty-host] a heartbeat spanned ${Math.round(timerLateMs / 1000)} s with main not running; not measured`);
          return;
        }
        beat.stalled = true;
        beat.timerLateMs = timerLateMs;
        beat.inFlight = this.pendingMethodsBesidePing();
        beat.hostAppNapActivity = this.hostAppNapState;
        beat.agentWorking = this.options.agentWorking?.() ?? true;
        console.warn(`[pty-host] has not answered a heartbeat for ${HEARTBEAT_UNRESPONSIVE_MS / 1000} s; terminals may be stalled`);
      }, HEARTBEAT_UNRESPONSIVE_MS);
      warnTimer.unref();
      this.request('ping', {}, { lateTimerGuard: false }).then(() => {
        const elapsedMs = Date.now() - beat.startedAt;
        if (beat.stalled) console.warn(`[pty-host] answered a heartbeat after ${elapsedMs} ms`);
        this.endStall(beat, 'answered', elapsedMs);
      }, (error: unknown) => {
        // A ping that fails is how a stall ends without an answer.
        if (error instanceof PtyHostExitedError) this.endStall(beat, 'host_exited', null);
        else if (error instanceof PtyHostTimeoutError) this.endStall(beat, 'no_answer', null);
        else {
          // Anything else is the host answering its ping with an error. The core's
          // ping only returns, so this is the host's request dispatch failing, and
          // every other request fails with it. A stall this beat measured stays
          // unended: an error reply is neither an answer nor a lost host, and a
          // stall report would have to invent its outcome.
          sessionManagerReporter.report(error, { tags: { stage: 'heartbeat_ping' } });
        }
      }).finally(() => {
        clearTimeout(warnTimer);
        if (this.currentBeat === beat) this.currentBeat = null;
        this.heartbeatInFlight = false;
      });
    }, HEARTBEAT_INTERVAL_MS);
    this.heartbeatTimer.unref();
  }

  /**
   * The quit ends a stall still waiting. A host that never answers usually
   * ends this way: a person quits a window of frozen terminals. Nothing
   * sent from the quit path lands (`synchronous-shutdown.md`, rule 3), so it
   * goes on disk for the next launch to report. The ping's own rejection, when
   * the host exits, is then the quit's and reports nothing.
   */
  private recordStallAtQuit(): void {
    // No settle here: the quit path is synchronous, so the tail is read as it stands.
    // A late beat that ended just before the quit is still waiting out its settle.
    const settling = this.settlingStall;
    if (settling) {
      this.settlingStall = null;
      clearTimeout(settling.timer);
      if (!this.mainHeldNotHost(settling.beat) && !this.isOsSchedulingBeat(settling.beat, settling.outcome)) {
        this.writeStallAtQuit(this.stallOf(settling.beat, settling.outcome, settling.answeredAfterMs));
      }
    }
    const beat = this.currentBeat;
    if (!beat?.stalled || beat.ended) return;
    beat.ended = true;
    if (this.mainHeldNotHost(beat)) return;
    this.writeStallAtQuit(this.stallOf(beat, 'shutdown', null));
  }

  private writeStallAtQuit(stall: PtyHostHeartbeatStall): void {
    const filePath = this.options.stallAtQuitFilePath;
    if (!filePath) return;
    try {
      recordPtyHostStallAtQuit(filePath, stall);
    } catch (error) {
      // report-ok: a report from the quit path never lands; the disk write was the one way it could.
      console.warn('[pty-host] could not record a heartbeat stall for the next launch:', error);
    }
  }

  private stallOf(beat: HeartbeatBeat, outcome: PtyHostHeartbeatStallOutcome, answeredAfterMs: number | null): PtyHostHeartbeatStall {
    return {
      unansweredMs: HEARTBEAT_UNRESPONSIVE_MS,
      outcome,
      answeredAfterMs,
      timerLateMs: beat.timerLateMs,
      inFlight: beat.inFlight,
      stderrTail: beat.stderrTail?.snapshot() ?? '',
      watchdogLinesBefore: beat.watchdogLinesBefore,
      hostAppNapActivity: beat.hostAppNapActivity,
    };
  }

  /** Report a stalled beat's end, once. A beat that never stalled reports nothing. */
  private endStall(beat: HeartbeatBeat, outcome: PtyHostHeartbeatStallOutcome, answeredAfterMs: number | null): void {
    if (!beat.stalled || beat.ended) return;
    beat.ended = true;
    // The host a quit shuts down exits too; that stall is the quit's to record.
    if (this.shuttingDown) return;
    const late = beat.timerLateMs > HEARTBEAT_LATE_TIMER_MS;
    // A host that answered, and held its activity or had none to hold, may have
    // been the OS's to run. Its watchdog writes the line that says so as the
    // host resumes, the same moment it answers, and the line comes on another
    // pipe, so this waits out the settle too before it decides.
    const mayBeOsScheduling = outcome === 'answered' && isHeldOrNone(beat.hostAppNapActivity);
    const settles = late || mayBeOsScheduling;
    const send = (): void => {
      if (settles) {
        // A quit during the settle recorded it (`recordStallAtQuit`) and cleared this timer.
        if (this.shuttingDown) return;
        if (this.mainHeldNotHost(beat)) {
          console.info(`[pty-host] a heartbeat timer fired ${Math.round(beat.timerLateMs / 1000)} s late with no hold in the host; main's loop was held, not measured`);
          return;
        }
        if (this.isOsSchedulingBeat(beat, outcome)) {
          notePtyHostOsSchedulingStall(answeredAfterMs);
          return;
        }
      }
      reportPtyHostHeartbeatStall(this.stallOf(beat, outcome, answeredAfterMs));
    };
    // A host that exited can still be draining its last stderr, the
    // watchdog's line among it (see `StderrTail.whenDrained`).
    const drained = outcome === 'host_exited' && beat.stderrTail ? beat.stderrTail.whenDrained(STDERR_DRAIN_BOUND_MS) : null;
    if (drained) {
      void drained.then(send);
    } else if (settles) {
      // In the background with every activity held or no agent working, the
      // host's line can land well after one settle, so it is polled for, up to
      // HOST_GAP_LINE_WAIT_MS.
      const pollsForHostLine = mayBeOsScheduling && stallMayBeOsScheduling(beat.hostAppNapActivity, beat.agentWorking);
      const settleStartedAt = Date.now();
      const armSettle = (): void => {
        const settling: SettlingStall = {
          beat,
          outcome,
          answeredAfterMs,
          timer: setTimeout(() => {
            if (this.settlingStall === settling) this.settlingStall = null;
            // A quit mid-wait clears this timer (`recordStallAtQuit`), so it never fires after one.
            const keepsWaiting = pollsForHostLine
              && !this.hostLineSince(beat)
              && Date.now() - settleStartedAt < HOST_GAP_LINE_WAIT_MS;
            if (keepsWaiting) {
              armSettle();
              return;
            }
            send();
          }, LATE_BEAT_SETTLE_MS),
        };
        settling.timer.unref();
        // Each step holds the slot, so a quit mid-wait still records the stall.
        this.settlingStall = settling;
      };
      armSettle();
    } else {
      send();
    }
  }

  /** The host's watchdog wrote a held or a not-scheduled line since the beat was sent. */
  private hostLineSince(beat: HeartbeatBeat): boolean {
    const stderrTail = beat.stderrTail;
    if (!stderrTail) return false;
    return stderrTail.watchdogLinesSeen() > beat.watchdogLinesSeenBefore
      || stderrTail.notScheduledLinesSeen() > beat.notScheduledLinesSeenBefore;
  }

  /**
   * A beat whose threshold timer fired over `HEARTBEAT_LATE_TIMER_MS` late,
   * with no watchdog line written in the host since it was sent. Main's own
   * loop did not run, and the host's did, so the beat says nothing about the
   * host.
   */
  private mainHeldNotHost(beat: HeartbeatBeat): boolean {
    if (beat.timerLateMs <= HEARTBEAT_LATE_TIMER_MS) return false;
    return (beat.stderrTail?.watchdogLinesSeen() ?? 0) <= beat.watchdogLinesSeenBefore;
  }

  /** The stall was the OS, by the host's own watchdog (`isOsSchedulingStall`). */
  private isOsSchedulingBeat(beat: HeartbeatBeat, outcome: PtyHostHeartbeatStallOutcome): boolean {
    const stderrTail = beat.stderrTail;
    if (!stderrTail) return false;
    return isOsSchedulingStall(outcome, beat.hostAppNapActivity, beat.agentWorking, {
      newHeldLines: stderrTail.watchdogLinesSeen() > beat.watchdogLinesSeenBefore,
      newNotScheduledLines: stderrTail.notScheduledLinesSeen() > beat.notScheduledLinesSeenBefore,
    });
  }

  /**
   * Whether the host's own event-loop watchdog wrote a line within `windowMs`:
   * its loop was held, by its own evidence. A `SQLITE_BUSY` report names it
   * (`sqlite-busy-holders.ts`), since the host's transcript writer is one of the
   * connections that can hold a project database's lock. Not the ping: main is
   * the thread blocked in the busy wait, so its pings read late either way.
   * Noticed on each heartbeat tick and on each call, so the time is when main
   * saw the line, at most one tick after the host wrote it. `unknown` with no
   * host stderr to read, the in-process fallback's included.
   */
  hostHeldWithin(windowMs: number, now: number = Date.now()): 'yes' | 'no' | 'unknown' {
    if (this.fallback || !this.childStderr) return 'unknown';
    this.noteHostHolds(now);
    return this.hostHoldNotedAt !== null && now - this.hostHoldNotedAt <= windowMs ? 'yes' : 'no';
  }

  /**
   * The host's stderr and its `process not scheduled` line count now, for
   * `notScheduledSince` at the end of some work (`host-scheduling-gap.ts`). No
   * tail in the in-process fallback or before the host's first fork.
   */
  notScheduledMark(): HostSchedulingGapMark {
    const tail = this.fallback ? null : this.childStderr;
    return { tail, seen: tail?.notScheduledLinesSeen() ?? 0 };
  }

  /**
   * Whether the host's watchdog wrote a `process not scheduled` line since the
   * mark. `unknown` with no tail at either end, or a host restarted between
   * them, whose new tail counts from zero.
   */
  notScheduledSince(mark: HostSchedulingGapMark): HostSchedulingGap {
    const tail = this.fallback ? null : this.childStderr;
    if (mark.tail === null || tail === null || tail !== mark.tail) return 'unknown';
    return tail.notScheduledLinesSeen() > mark.seen ? 'yes' : 'no';
  }

  private noteHostHolds(now: number): void {
    const seen = this.childStderr?.watchdogLinesSeen() ?? 0;
    if (seen > this.watchdogLinesNoted) this.hostHoldNotedAt = now;
    // A restarted host starts a new tail, whose count starts again from zero.
    this.watchdogLinesNoted = seen;
  }

  /** The methods of the requests waiting on the host, the heartbeat's own ping left out. */
  private pendingMethodsBesidePing(): string[] {
    const methods = new Set<string>();
    for (const entry of this.pending.values()) {
      if (entry.method !== 'ping') methods.add(entry.method);
    }
    return [...methods].sort();
  }

  private stopHeartbeat(): void {
    if (this.heartbeatTimer) clearInterval(this.heartbeatTimer);
    this.heartbeatTimer = null;
  }
}

/** A host log line into main's log. An error also went to the host's stderr,
 *  which a dev build already passes through, so it is printed here only in a
 *  packaged build, where nothing else would show it. */
function logFromHost(level: 'log' | 'info' | 'warn' | 'error', text: string): void {
  if (level === 'error' && !app.isPackaged) return;
  // `[pty-host-log]`, not `[pty-host]`: the host's own text is not vetted for
  // user content, so it stays out of the Sentry breadcrumbs.
  console[level](`[pty-host-log] ${text}`);
}
