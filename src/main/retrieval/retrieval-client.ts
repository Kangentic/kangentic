/**
 * Main's client for the retrieval worker (`worker/retrieval-worker.ts`, the
 * `kangentic-retrieval` utility process), which owns every read and write of
 * the retrieval index.
 *
 * The shape follows the other workers (`line-count-client.ts`,
 * `dictation-client.ts`): a lazy fork through `UTILITY_PROCESS_STDIO` with
 * stderr captured, a restart policy that is the only route to crash telemetry,
 * a request-id map, a stale-exit guard with per-child kill tracking, and a
 * synchronous `dispose()` for the before-quit path. What differs:
 *
 * - An init handshake. The worker is forked with no arguments, so main sends
 *   what it cannot work out: the projects directory (a `--data-dir` override
 *   is argv-only) and the unpacked sqlite-vec binary (resolving it needs
 *   `app`). Requests queue behind the `ready` reply.
 * - No idle recycle. The worker holds the index connections and runs the
 *   background passes, so it lives until dispose or a crash.
 * - A call that times out kills the worker. A stuck worker may be holding the
 *   database's write lock, and main's own writes would otherwise wait on it
 *   until SQLite's busy timeout. The kill counts as a crash, so a worker that
 *   keeps sticking latches off rather than looping. A call or ready timer whose
 *   window measured something else gets its budget once more first: main's own
 *   loop not running (the timer fired late), or the OS not running the worker
 *   (its watchdog wrote `process not scheduled`). Two cases fail the call and
 *   leave the worker running, since neither holds a write lock: the app in the
 *   background with the worker's App Nap activity held and no other connection
 *   holding a project database's write lock (`writeLockHeld`, which asks
 *   SQLite), and a worker its watchdog says is held in a WAL checkpoint, for up
 *   to `CHECKPOINT_HOLD_MAX_MS` (`heldInCheckpoint`). A hidden Mac used up
 *   every bounded re-arm, one release each (Sentry DESKTOP-63), so the
 *   background case waits for the app to come to the front instead of a count.
 * - A fork that has not said ready is bounded the same way: in the background,
 *   with evidence the OS is not running it, it waits until the app is in front
 *   and then gets one budget (`onReadyTimer`). A call queued on it fails after
 *   its own budget instead of waiting with it (`awaitReady`).
 * - Worker events (`graph-changed`, `graph-progress`) and, after a crash, a
 *   `respawned` event, so the retrieval service can replay what a new worker
 *   has not seen.
 */

import path from 'node:path';
import { EventEmitter } from 'node:events';
import { app, utilityProcess, type UtilityProcess } from 'electron';
import { PATHS } from '../config/paths';
import { isSqliteError, isSqliteStatementDefect } from '../db/sqlite-error';
import { recordRelayedSyncSpan } from '../diagnostics/event-loop-lag';
import { recordRetrievalWriteHold } from '../diagnostics/sqlite-busy-holders';
import { MAIN_TIMER_LATE_MS, lateTimerBucket } from '../utility-process/late-timer';
import { unpacked } from '../utility-process/paths';
import { UtilityRestartPolicy } from '../utility-process/restart-policy';
import { StderrTail, UTILITY_PROCESS_STDIO, captureWorkerStderr, watchdogLine } from '../utility-process/stderr-tail';
import { resolveVecLoadablePath } from './vec-extension';
import { isVecLoadCause } from './vec-load-cause';
import { isCheckpointHoldLine } from './worker/checkpoint-labels';
import {
  createChokepointReporter,
  errorCodeOf,
  errorNameOf,
  sendHandledFailure,
  type ChokepointReporter,
} from '../analytics/handled-report';
import { isRuntimeDefect } from '../../shared/error-reporting/handled-error-copy';
import { noteAppNapProcessFailure, runStateTags } from '../analytics/run-state-tags';
import { firstRunAfterUpdate } from '../analytics/usage';
import { appMayBeDescheduled } from '../pty/host/pty-host-report';
import { isProcessAppNapState, type AppNapCheckResult, type ProcessAppNapState } from '../platform/app-nap-activity';
import { RETRIEVAL_APP_NAP_FAILURE_CODES, UNPACKED_MISSING_BUCKETS } from './worker/protocol';
import type {
  AppNapHeldMessage,
  FromWorkerMessage,
  InitMessage,
  MethodParams,
  MethodResult,
  RequestMessage,
  RetrievalEventName,
  RetrievalMethod,
} from './worker/protocol';
import type { KnowledgeGraphBuildProgress } from '../../shared/types';

const SERVICE_NAME = 'kangentic-retrieval';
/** The worker's checkpoint thread, built beside the worker (`scripts/build.js`). */
const CHECKPOINT_THREAD_BUNDLE = 'retrieval-checkpoint-thread.js';
const MAX_CRASHES = 3;
/** An interactive call's budget. The worker answers between the steps of its
 *  background jobs, and no step runs longer than a conversation KNN (under
 *  400 ms measured), so anything near this is a stuck worker. */
export const INTERACTIVE_TIMEOUT_MS = 15_000;
/** How long closing one project's database may take before the worker is
 *  shut down instead. The close runs between a job's steps. */
const CLOSE_PROJECT_TIMEOUT_MS = 3_000;
/** How long a forked worker may take to say ready. A call's own budget starts
 *  only after ready, so a worker stuck starting (a native module load that
 *  never returns) would otherwise hold every call with no end. */
export const READY_TIMEOUT_MS = 30_000;
/** How long a worker held in a WAL checkpoint is left running, counted from
 *  the first call that hold failed, before it is killed anyway, so a dead disk
 *  still ends. Time, not a count of calls: calls that were pending together
 *  all time out within one budget. */
export const CHECKPOINT_HOLD_MAX_MS = 60_000;

/** The worker is not available: latched off after crashes, disposed, or it
 *  died or stuck mid-call. Callers answer with their degraded result. */
export class RetrievalUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RetrievalUnavailableError';
  }
}

interface PendingCall {
  /** Named in the crash record when another call times out while this one waits. */
  method: RetrievalMethod;
  resolve: (result: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
}

/** One call's timer across its re-arms (`armCallTimer`). */
interface CallTimerState {
  timeoutMs: number;
  /** Re-armed once already because main's own timer fired late. */
  rearmed: boolean;
  /** Re-armed once already because the worker reported a gap the OS gave it. */
  gapRearmed: boolean;
  /** The latest firing that re-armed it, so the crash record never reads on time after a late one. */
  lateBeforeRearmMs: number;
  /** `StderrTail.notScheduledLinesSeen` when the call was sent, so only a gap inside its window counts. */
  notScheduledLinesBefore: number;
}

export interface RetrievalClientEvents {
  /** `progress` comes with `graph-progress` only. */
  event: [event: RetrievalEventName, projectId: string, progress?: KnowledgeGraphBuildProgress];
  /** A worker is up and answering (the first, or a replacement). */
  ready: [];
  /** A worker became ready after an earlier one exited. */
  respawned: [];
  /** The worker that was up is gone (exited, stuck, or disposed). */
  down: [];
}

export class RetrievalClient extends EventEmitter<RetrievalClientEvents> {
  private child: UtilityProcess | null = null;
  private ready: Promise<void> | null = null;
  /** Rejects `ready`, for a child dropped before it said so. */
  private failReady: ((error: Error) => void) | null = null;
  private childStderr: StderrTail | null = null;
  private readonly pending = new Map<number, PendingCall>();
  private nextRequestId = 1;
  private disposed = false;
  /** A worker was forked (or a fork tried) before, so the next one to say
   *  ready replaces it. Set at the fork, not at ready: a first worker that dies
   *  before ready failed the calls queued on it (the open project's sweep among
   *  them), and its replacement must still announce `respawned` to replay them. */
  private forkedBefore = false;
  /** A worker said ready and has not gone since, so `down` fires once per up. */
  private workerUp = false;
  /** Children whose exit has landed, so a close never waits for one again. */
  private readonly exitedChildren = new WeakSet<UtilityProcess>();
  private readonly restartPolicy: UtilityRestartPolicy;
  /** How many watchdog lines the worker's stderr held at its last message. A
   *  held loop sends nothing, so a line past this count is the current hold. */
  private watchdogLinesAtLastMessage = 0;
  /** When the current checkpoint hold first failed a call without a kill, or null. */
  private checkpointHoldSince: number | null = null;
  /** Whether main holds its App Nap activity, which the worker mirrors
   *  (`worker/worker-app-nap.ts`). Sent in each fork's `init`, so a worker
   *  started mid-turn holds one from its start. */
  private appNapHeld = false;
  /** The current worker's App Nap state as it last said, for its crash report:
   *  a worker that is not answering cannot be asked. `unreported` from each
   *  fork until the worker says, so one that never ran reads apart from `none`. */
  private workerAppNapState: ProcessAppNapState = 'unreported';
  /** A worker that went since the last one said ready wrote a `process not
   *  scheduled` line. A new fork's tail starts empty, so this is what tells its
   *  ready timer the OS was already leaving the worker unrun. Cleared when a
   *  worker says ready (`carryNotScheduled`). */
  private previousWorkerNotScheduled = false;
  /** Asks SQLite whether another connection holds a project database's write
   *  lock (`db/write-lock-probe.ts`), set at startup. With none set the lock
   *  reads held, which keeps every kill. */
  private writeLockProbe: (() => boolean) | null = null;
  /** Calls failed this run with the worker left running in the background, for the log. */
  private backgroundTimeoutsLeftRunning = 0;

  constructor(restartPolicy?: UtilityRestartPolicy) {
    super();
    this.restartPolicy = restartPolicy
      ?? new UtilityRestartPolicy({ service: SERVICE_NAME, maxCrashes: MAX_CRASHES });
  }

  /** Why the worker is off, for status: the newest crash, or null. */
  get unavailableReason(): string | null {
    if (this.disposed) return 'The retrieval worker was shut down';
    if (!this.restartPolicy.maySpawn()) {
      return this.restartPolicy.lastCrashDescription
        ? `The retrieval worker stopped (${this.restartPolicy.lastCrashDescription})`
        : 'The retrieval worker is restarting';
    }
    return null;
  }

  /**
   * Ask the worker. `timeoutMs` null is a background job with no budget; an
   * interactive call keeps the default. Rejects with
   * `RetrievalUnavailableError` when the worker cannot answer, and with the
   * worker's own error when the handler threw.
   */
  async call<Method extends RetrievalMethod>(
    method: Method,
    params: MethodParams<Method>,
    options: { timeoutMs?: number | null } = {},
  ): Promise<MethodResult<Method>> {
    const child = this.ensureSpawned();
    if (!child || !this.ready) throw new RetrievalUnavailableError(this.unavailableReason ?? 'The retrieval worker is unavailable');
    const timeoutMs = options.timeoutMs === undefined ? INTERACTIVE_TIMEOUT_MS : options.timeoutMs;
    // A worker that is up answers at once; only a call queued on a starting one waits.
    if (this.workerUp || timeoutMs === null) await this.ready;
    else await awaitReady(this.ready, timeoutMs);
    if (child !== this.child) throw new RetrievalUnavailableError('The retrieval worker exited');
    const requestId = this.nextRequestId++;
    return new Promise<MethodResult<Method>>((resolve, reject) => {
      const timer = timeoutMs === null ? null : this.armCallTimer(child, requestId, method, {
        timeoutMs,
        rearmed: false,
        gapRearmed: false,
        lateBeforeRearmMs: 0,
        notScheduledLinesBefore: this.childStderr?.notScheduledLinesSeen() ?? 0,
      });
      this.pending.set(requestId, { method, resolve: resolve as (result: unknown) => void, reject, timer });
      const message: RequestMessage<Method> = { type: 'request', id: requestId, method, params };
      try {
        child.postMessage(message);
      } catch {
        this.settle(requestId, new RetrievalUnavailableError('The retrieval worker exited'));
      }
    });
  }

  /**
   * Main began or ended its App Nap activity (`index.ts` wraps the one its
   * holder drives). The worker holds its own on the same edges. A worker that
   * is not running hears it in its next `init`. Never forks.
   */
  setAppNapHeld(held: boolean): void {
    if (this.appNapHeld === held) return;
    this.appNapHeld = held;
    const child = this.child;
    if (!child) return;
    const message: AppNapHeldMessage = { type: 'appNapHeld', held };
    try {
      child.postMessage(message);
    } catch {
      // report-ok: the worker is exiting; its replacement's init carries the value.
    }
  }

  /** How to ask whether another connection holds a project database's write lock; `index.ts` sets it. */
  setWriteLockProbe(probe: (() => boolean) | null): void {
    this.writeLockProbe = probe;
  }

  /**
   * A call's timer. It runs on main, so a firing over `MAIN_TIMER_LATE_MS`
   * late measured main's loop (held, or the app not scheduled), not the worker,
   * and gets its budget once more, as the ready timer and the pty host's
   * requests (`lateTimerGuard`) do. A reply that queued behind a late firing
   * lands inside that second budget. The crash record keeps the later of the
   * two firings' lateness, as the pty host's requests do (`lateBeforeRearmMs`),
   * so a call whose first firing was late never reads as main on time.
   *
   * A window in which the worker's own watchdog wrote `process not scheduled`
   * measured the OS, so it gets its budget once more as well, on its own count
   * (Sentry DESKTOP-63 on 0.67.0), as the ready timer does.
   */
  private armCallTimer(
    child: UtilityProcess,
    requestId: number,
    method: RetrievalMethod,
    state: CallTimerState,
  ): ReturnType<typeof setTimeout> {
    const armedAt = Date.now();
    const timer = setTimeout(() => {
      const lateMs = Math.max(0, Date.now() - armedAt - state.timeoutMs);
      // No turn before deciding, unlike the ready timer. A stderr chunk can be
      // queued behind this timer only if main was held, and a hold over
      // MAIN_TIMER_LATE_MS re-arms below, which lets the chunk land. In the
      // background with the worker held, no line is needed: the call fails and
      // the worker is left running unless it holds the write lock.
      this.onTimeout(child, requestId, method, state, lateMs);
    }, state.timeoutMs);
    timer.unref();
    return timer;
  }

  private ensureSpawned(): UtilityProcess | null {
    if (this.child) return this.child;
    if (this.disposed || !this.restartPolicy.maySpawn()) return null;

    const workerPath = unpacked(path.join(__dirname, 'retrieval-worker.js'));
    const replacesWorker = this.forkedBefore;
    this.forkedBefore = true;
    // The worker inherits main's environment as it is now, and its commit and
    // code sweeps run `git` from PATH. That includes Crashpad's pipe name on
    // Windows, on purpose: the worker reports its own crashes through it
    // (shared/child-env.ts). Startup extends PATH from the login
    // shell (`restoreShellEnv`, macOS and Linux) before it creates the window,
    // and every call that forks comes after that.
    let child: UtilityProcess;
    try {
      child = utilityProcess.fork(workerPath, [], { serviceName: SERVICE_NAME, stdio: UTILITY_PROCESS_STDIO });
    } catch (error) {
      console.warn('[retrieval] retrieval worker fork failed:', error);
      this.restartPolicy.recordCrash(null, undefined, { cause: 'fork_failed' });
      return null;
    }
    this.child = child;
    this.workerAppNapState = 'unreported';
    // Whether the child launched at all, for a ready timeout's report: a worker
    // that never spawned is not one that spawned and stayed silent.
    let spawned = false;
    child.once('spawn', () => {
      spawned = true;
    });
    const stderrTail = new StderrTail();
    this.childStderr = stderrTail;
    this.watchdogLinesAtLastMessage = 0;
    this.checkpointHoldSince = null;
    captureWorkerStderr(child, stderrTail, !app.isPackaged);
    let resolveReady: () => void = () => undefined;
    let failReady: (error: Error) => void = () => undefined;
    this.ready = new Promise<void>((resolve, reject) => {
      resolveReady = resolve;
      failReady = reject;
    });
    this.failReady = failReady;
    // Set the moment `ready` is handled, before any promise callback runs, so
    // a ready timer that fired just ahead of it can tell.
    let readySeen = false;
    // Read at the fork: the drop of this fork sets the field again for the next one.
    const notScheduledBeforeThisFork = this.previousWorkerNotScheduled;
    const markReady = (): void => {
      readySeen = true;
      this.previousWorkerNotScheduled = false;
      resolveReady();
    };
    // A caller awaiting readiness gets the rejection; nobody else must see it
    // as unhandled.
    this.ready.catch(() => undefined);
    // The ready timer runs on main. When main itself did not run for most of
    // the window (a held loop, or a background app the OS was not scheduling:
    // Sentry DESKTOP-63, 12 timeouts with no stderr), it measured main, not the
    // worker. So a timer that fired over MAIN_TIMER_LATE_MS late is re-armed
    // once, and every firing first gives a `ready` queued behind it one turn.
    // It reads the wall clock on purpose. The timer runs on a monotonic clock
    // that skips a sleep on macOS and Linux, so a sleep inside the window
    // reads as late too and waits again: the worker slept as well. The
    // event's `since_wake` tag tells a sleep from a held main.
    //
    // The worker's own watchdog says when the OS did not run it: a `process not
    // scheduled` line. A window that holds one measured the OS, not the worker
    // (Sentry DESKTOP-63 on 0.67.0: every process held its App Nap activity, and
    // a worker that wrote `process not scheduled for 4 s` was still killed as a
    // failed start). With the app in front it is re-armed once, on a budget of
    // its own, since a main that was late may already have used the first. The
    // fork's tail is new, so any such line in it was written inside this window.
    // On Windows a wake from sleep can write the line too, which costs a stuck
    // worker one more budget there.
    //
    // In the background, one more budget was never enough: a hidden Mac used up
    // every such re-arm (Sentry DESKTOP-63, rounds 0.65.0 to 0.70.0). So with the
    // app in the background, main holding its App Nap activity, and a gap line
    // from this fork or from the forks before it that never said ready
    // (`notScheduledBeforeThisFork`), the fork waits for as long as the app stays
    // behind. A fork the OS never ran far enough to start its watchdog writes
    // nothing and reads `unreported`, so the evidence has to come from around
    // it. Once a firing finds the app in front, the fork gets one full budget
    // counted from there, and then it counts. Calls do not wait with it: each
    // has its own budget for the wait on ready (`awaitReady`). A native load
    // that hangs in the background counts once the app is in front.
    let readyTimer: ReturnType<typeof setTimeout> | null = null;
    let rearmed = false;
    let gapRearmed = false;
    let waitedInBackground = false;
    let frontBudgetGiven = false;
    // How late the firing that re-armed it was. The report keeps the later of
    // the two, so a first firing that measured a held main is never lost to an
    // on-time second one (DESKTOP-63 is triaged on this field).
    let lateBeforeRearmMs = 0;
    const armReadyTimer = (): void => {
      const armedAt = Date.now();
      readyTimer = setTimeout(() => {
        const lateMs = Math.max(0, Date.now() - armedAt - READY_TIMEOUT_MS);
        // An Electron utility-process message is its own task on main's loop,
        // and one that arrived while main was held can still be queued behind
        // this timer. One turn lets it run first.
        setImmediate(() => onReadyTimer(lateMs));
      }, READY_TIMEOUT_MS);
      readyTimer.unref();
    };
    const onReadyTimer = (lateMs: number): void => {
      if (readySeen || child !== this.child) return;
      if (lateMs > MAIN_TIMER_LATE_MS && !rearmed) {
        rearmed = true;
        lateBeforeRearmMs = lateMs;
        console.info(`[retrieval] the retrieval worker's ready timer fired ${Math.round(lateMs / 1000)} s late; main's loop did not run, waiting again`);
        armReadyTimer();
        return;
      }
      const workerNotScheduled = stderrTail.notScheduledLinesSeen() > 0;
      const rearm = (): void => {
        lateBeforeRearmMs = Math.max(lateBeforeRearmMs, lateMs);
        armReadyTimer();
      };
      // Main's own activity, which reads `unsupported` off macOS: `appNapHeld`
      // is set on every platform, and there no OS leaves the worker unrun.
      const osLeftItUnrun = (workerNotScheduled || notScheduledBeforeThisFork) && appMayBeDescheduled();
      if (osLeftItUnrun) {
        if (!waitedInBackground) console.info('[retrieval] the retrieval worker has not started, in the background with the OS not running it; waiting until the app is in front');
        waitedInBackground = true;
        // A return to the background earns the next return to the front its own budget.
        frontBudgetGiven = false;
        rearm();
        return;
      }
      if (waitedInBackground && !frontBudgetGiven) {
        frontBudgetGiven = true;
        // The one budget in front covers this fork's own gap line too.
        gapRearmed = true;
        console.info('[retrieval] the app is in front and the retrieval worker has not started; waiting one more budget');
        rearm();
        return;
      }
      if (workerNotScheduled && !gapRearmed) {
        gapRearmed = true;
        console.info('[retrieval] the retrieval worker was not scheduled during its start; waiting again');
        rearm();
        return;
      }
      console.warn('[retrieval] the retrieval worker did not start in time; restarting it');
      this.restartPolicy.recordCrash(null, stderrTail, {
        cause: 'ready_timeout',
        spawned,
        readyTimerLate: lateTimerBucket(Math.max(lateMs, lateBeforeRearmMs)),
        workerNotScheduled,
        appNapActivity: this.workerAppNapState,
      });
      this.drop(new RetrievalUnavailableError('The retrieval worker did not start in time'));
    };
    armReadyTimer();
    const clearReadyTimer = (): void => {
      if (readyTimer) clearTimeout(readyTimer);
      readyTimer = null;
    };
    // report-ok: the timer goes however readiness ended. A rejection is a
    // RetrievalUnavailableError that a waiting call gets. A crash or a late start behind it
    // goes to restartPolicy.recordCrash, and a drop on purpose is no failure.
    this.ready.then(clearReadyTimer, clearReadyTimer);
    child.on('message', (message: unknown) => this.onWorkerMessage(child, message, markReady, replacesWorker));
    child.on('exit', (code: number) => {
      this.exitedChildren.add(child);
      failReady(new RetrievalUnavailableError('The retrieval worker exited before it was ready'));
      this.onWorkerExit(child, code, stderrTail);
    });
    const init: InitMessage = {
      type: 'init',
      projectsDir: PATHS.projectsDir,
      vecLoadablePath: vecLoadablePathOrNull(),
      checkpointThreadPath: unpacked(path.join(__dirname, CHECKPOINT_THREAD_BUNDLE)),
      appNapHeld: this.appNapHeld,
    };
    child.postMessage(init);
    return child;
  }

  private onWorkerMessage(child: UtilityProcess, message: unknown, markReady: () => void, replacesWorker: boolean): void {
    if (child !== this.child || typeof message !== 'object' || message === null) return;
    // The loop ran: whatever hold the watchdog wrote about before this is over.
    this.watchdogLinesAtLastMessage = this.childStderr?.watchdogLineCount() ?? 0;
    this.checkpointHoldSince = null;
    const record = message as FromWorkerMessage;
    if (record.type === 'ready') {
      markReady();
      this.workerUp = true;
      this.emit('ready');
      if (replacesWorker) this.emit('respawned');
      return;
    }
    if (record.type === 'reply') {
      const failure = record.ok ? null : workerFailure(record);
      // Reported here, the one place every failed call passes, because its
      // callers degrade and carry on (`reportFailedCall`).
      const method = this.pending.get(record.id)?.method;
      if (failure && method) reportFailedCall(method, failure, record.ok ? undefined : record.dbFileExists);
      this.settle(record.id, failure, record.ok ? record.result : undefined);
      return;
    }
    if (record.type === 'handledError') {
      reportRetrievalWorkerFailure(record);
      return;
    }
    if (record.type === 'appNapState') {
      // Checked, since a type does not survive the wire.
      if (isProcessAppNapState(record.state)) this.workerAppNapState = record.state;
      return;
    }
    if (record.type === 'event') {
      this.emit('event', record.event, record.projectId, record.progress);
      return;
    }
    if (record.type === 'slow-span') {
      recordRelayedSyncSpan(`worker:${record.label}`, record.ms);
      return;
    }
    if (record.type === 'write-hold') {
      recordRetrievalWriteHold(record.heldMs);
      return;
    }
    if (record.type === 'log') logFromWorker(record.level, record.text);
  }

  private settle(requestId: number, error: Error | null, result?: unknown): void {
    const entry = this.pending.get(requestId);
    if (!entry) return;
    this.pending.delete(requestId);
    if (entry.timer) clearTimeout(entry.timer);
    if (error) entry.reject(error);
    else entry.resolve(result);
  }

  private onTimeout(
    child: UtilityProcess,
    requestId: number,
    method: RetrievalMethod,
    state: CallTimerState,
    lateMs: number,
  ): void {
    const entry = this.pending.get(requestId);
    if (!entry || child !== this.child) return;
    if (lateMs > MAIN_TIMER_LATE_MS && !state.rearmed) {
      console.info(`[retrieval] ${method}'s timer fired ${Math.round(lateMs / 1000)} s late; main's loop did not run, waiting again`);
      entry.timer = this.armCallTimer(child, requestId, method, {
        ...state,
        rearmed: true,
        lateBeforeRearmMs: Math.max(state.lateBeforeRearmMs, lateMs),
      });
      return;
    }
    if (this.workerMayBeDescheduled() && !this.writeLockHeld()) {
      // The app is in the background with the worker's activity held, which is
      // when a hidden Mac ran the worker in slices of seconds: on 0.70.0 one
      // working through a backlog used every re-arm and was killed, and its
      // replacement met the same queue (Sentry DESKTOP-63). A held write lock is
      // why a stuck worker is killed, and none is held. So fail this call, its
      // caller degrades, and the worker keeps its work. With the app in front the
      // next call that times out kills as before.
      this.backgroundTimeoutsLeftRunning += 1;
      console.info(`[retrieval] ${method} did not answer in time with the app in the background; the retrieval worker holds no write lock, left running (${this.backgroundTimeoutsLeftRunning} this run)`);
      this.settle(requestId, new RetrievalUnavailableError('The retrieval worker is behind'));
      return;
    }
    const workerNotScheduled = (this.childStderr?.notScheduledLinesSeen() ?? 0) > state.notScheduledLinesBefore;
    if (workerNotScheduled && !state.gapRearmed) {
      // The worker's watchdog says the OS did not run it inside this window. A
      // held write lock is why a stuck worker is killed, and a worker with no
      // CPU is not stuck. It gets its budget once more, counted from now.
      console.info(`[retrieval] the retrieval worker was not scheduled while ${method} waited; waiting again`);
      entry.timer = this.armCallTimer(child, requestId, method, {
        ...state,
        gapRearmed: true,
        lateBeforeRearmMs: Math.max(state.lateBeforeRearmMs, lateMs),
      });
      return;
    }
    if (this.heldInCheckpoint()) {
      // A PASSIVE checkpoint holds no write lock, and a held write lock is why a
      // stuck worker is killed. A kill would also throw the copy away, so the
      // next worker meets the same WAL and holds again (Sentry DESKTOP-4P: five
      // latches in 80 minutes). Fail this call so its caller degrades, and let
      // the checkpoint finish, up to the ceiling.
      console.warn(`[retrieval] ${method} did not answer in time; the retrieval worker is checkpointing, left running`);
      this.settle(requestId, new RetrievalUnavailableError('The retrieval worker is checkpointing'));
      return;
    }
    console.warn(`[retrieval] ${method} did not answer in time; restarting the retrieval worker`);
    // What else was waiting, read before `drop` settles it all. Background jobs
    // count too: one holding the worker between steps is what a timeout most
    // likely means, and its name is the only trace a packaged build keeps.
    const pendingMethods: RetrievalMethod[] = [];
    for (const [pendingId, pendingEntry] of this.pending) {
      if (pendingId !== requestId) pendingMethods.push(pendingEntry.method);
    }
    // A stuck worker counts toward the crash cap, recorded now: its exit, when
    // it lands, may come after the next worker is already running.
    this.restartPolicy.recordCrash(null, this.childStderr ?? undefined, {
      cause: 'request_timeout',
      method,
      pendingMethods,
      requestTimerLate: lateTimerBucket(Math.max(lateMs, state.lateBeforeRearmMs)),
      workerNotScheduled,
      appNapActivity: this.workerAppNapState,
    });
    this.drop(new RetrievalUnavailableError(`The retrieval worker did not answer ${method} in time`));
  }

  /**
   * Whether the OS may be leaving the worker unrun: the app is in the
   * background and the worker said it holds its App Nap activity. A focused
   * app, or a worker with no activity, keeps today's kill. Reads the worker's
   * own activity, where `appMayBeDescheduled` (`pty-host-report.ts`) reads main's.
   */
  private workerMayBeDescheduled(): boolean {
    return this.workerAppNapState === 'held' && runStateTags().app_focused === 'no';
  }

  /**
   * Whether another connection holds a project database's write lock, by the
   * probe `index.ts` set. No probe, or one that fails, reads held, which keeps
   * the kill: a worker left holding the lock would make every write on main
   * wait out its busy timeout.
   */
  private writeLockHeld(): boolean {
    const probe = this.writeLockProbe;
    if (!probe) return true;
    try {
      return probe();
    } catch (error) {
      writeLockProbeReporter.report(error, { tags: { stage: 'call_timeout' } });
      return true;
    }
  }

  /**
   * Whether the worker's loop is held in a WAL checkpoint right now, and has
   * not been failing calls for longer than `CHECKPOINT_HOLD_MAX_MS`: the
   * watchdog wrote a line since the worker's last message, and the newest line
   * names a checkpoint label. Checkpoints normally run on the worker's
   * checkpoint thread and hold no loop; this covers its in-loop fallback.
   */
  private heldInCheckpoint(): boolean {
    const stderr = this.childStderr;
    if (!stderr) return false;
    if (stderr.watchdogLineCount() <= this.watchdogLinesAtLastMessage) return false;
    const line = watchdogLine(stderr.snapshot());
    if (line === null || !isCheckpointHoldLine(line)) return false;
    const now = Date.now();
    this.checkpointHoldSince ??= now;
    return now - this.checkpointHoldSince < CHECKPOINT_HOLD_MAX_MS;
  }

  private onWorkerExit(child: UtilityProcess, exitCode: number, stderrTail: StderrTail): void {
    // A worker already dropped (disposed, or killed for sticking) was dealt
    // with then. `drop` nulls `this.child` before it kills, so that exit is
    // never the current child's, whether it lands before or after a
    // replacement was forked.
    if (child !== this.child) return;
    this.carryNotScheduled(stderrTail);
    this.child = null;
    this.ready = null;
    this.failReady = null;
    const exited = new RetrievalUnavailableError('The retrieval worker exited');
    for (const requestId of [...this.pending.keys()]) this.settle(requestId, exited);
    this.markDown();
    if (!this.disposed) this.restartPolicy.recordCrash(exitCode, stderrTail, { cause: 'exit', appNapActivity: this.workerAppNapState });
  }

  /**
   * OR-ed, never overwritten: a fork the OS never ran writes nothing, and its
   * empty tail must not clear the gap line a fork before it wrote. `markReady`
   * clears the flag, so it carries only across forks that never started.
   */
  private carryNotScheduled(stderrTail: StderrTail): void {
    this.previousWorkerNotScheduled ||= stderrTail.notScheduledLinesSeen() > 0;
  }

  private markDown(): void {
    if (!this.workerUp) return;
    this.workerUp = false;
    this.emit('down');
  }

  /** Let go of the current worker now: every call waiting on it fails with
   *  `error`, and its exit, whenever it lands, is not read as a crash. */
  private drop(error: RetrievalUnavailableError): void {
    const child = this.child;
    if (child && this.childStderr) this.carryNotScheduled(this.childStderr);
    this.child = null;
    this.ready = null;
    this.failReady?.(error);
    this.failReady = null;
    for (const requestId of [...this.pending.keys()]) this.settle(requestId, error);
    this.markDown();
    if (!child) return;
    try {
      child.postMessage({ type: 'shutdown' });
    } catch {
      // The kill below is the real teardown.
    }
    child.kill();
  }

  /** A worker process exists now (up, or starting). */
  get running(): boolean {
    return this.child !== null;
  }

  /** Tell a running worker something that matters only to a running worker
   *  (a job to stop). Forks none, and never rejects. */
  notifyRunning<Method extends RetrievalMethod>(method: Method, params: MethodParams<Method>): void {
    if (!this.child) return;
    void this.call(method, params).catch(() => undefined);
  }

  /**
   * Let go of a project's database in the worker, so its files can be deleted:
   * Windows refuses to unlink a file another process holds open. Never forks a
   * worker to do it. A worker that does not close it in time is shut down, and
   * this waits for its exit, which closes every handle it had.
   */
  async closeProject(projectId: string): Promise<void> {
    const child = this.child;
    if (!child) return;
    try {
      await this.call('project.close', { projectId }, { timeoutMs: CLOSE_PROJECT_TIMEOUT_MS });
      return;
    } catch (error) {
      console.warn(`[retrieval] the worker did not close project ${projectId}; shutting it down:`, error instanceof Error ? error.message : error);
    }
    // A worker that exited during the close holds no handle, and its exit
    // event has already fired: waiting for it would cost the whole timeout.
    if (this.exitedChildren.has(child)) return;
    const exited = new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, CLOSE_PROJECT_TIMEOUT_MS);
      timer.unref();
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
    });
    if (child === this.child) this.drop(new RetrievalUnavailableError('The retrieval worker was restarted to release a project'));
    await exited;
  }

  /** Synchronous shutdown for the before-quit path. */
  dispose(): void {
    this.disposed = true;
    this.drop(new RetrievalUnavailableError('The retrieval worker was shut down'));
  }
}

/**
 * Wait for a starting worker for at most `timeoutMs`. A fork in the background
 * may wait for as long as the app stays behind (`onReadyTimer`), and a call
 * with a budget must not wait with it: the call fails, its caller degrades, and
 * the fork is left starting. Not `failReady`, which rejects every caller and the
 * fork's own readiness with it.
 */
function awaitReady(ready: Promise<void>, timeoutMs: number): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new RetrievalUnavailableError('The retrieval worker has not started')), timeoutMs);
    timer.unref();
    ready.then(() => {
      clearTimeout(timer);
      resolve();
    }, (error: unknown) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/** The error a failed reply rejects with, its class and errno restored so a caller can classify it. */
function workerFailure(reply: Extract<FromWorkerMessage, { type: 'reply'; ok: false }>): Error {
  const error = new Error(reply.error) as NodeJS.ErrnoException;
  if (reply.errorName) error.name = reply.errorName;
  if (reply.errorCode) error.code = reply.errorCode;
  return error;
}

/**
 * A call the worker answered with a failure. Every caller of `call()` catches
 * the rejection and degrades (a viewer shows Retry, a report goes out without a
 * section, a token count keeps its snapshot), so before this a defect in a
 * worker handler reached nobody: the worker cannot report, and only the
 * `sqlite_vec_load` relay below did.
 *
 * Reported for the two classes that are never an expected answer: a runtime
 * defect (`TypeError`, `RangeError`, `ReferenceError`) and a SQLite failure.
 * `reportFailedCall` picks the level. A plain `Error` a handler throws on
 * purpose (a project that closed mid-call, a file that is gone) is not reported here, since the worker's handlers do not yet say which of theirs are
 * refusals. A worker that is down rejects with `RetrievalUnavailableError`, an
 * expected class, and never comes through this path at all.
 *
 * The error is rebuilt in main from the reply (`workerFailure`), so every
 * failure carries the same frames and Sentry's stack grouping would fold them
 * into one issue. It groups by method, name and code instead, with a `warning`
 * word for a warning, the same exception the relayed worker failure below takes.
 * `method` is a fixed `RetrievalMethod`.
 * The reply's message never leaves: the copy is path-free like every other.
 */
const retrievalCallReporter: ChokepointReporter = createChokepointReporter('retrieval_call', {
  shouldReport: (error) => isRuntimeDefect(error) || (errorCodeOf(error)?.startsWith('SQLITE_') ?? false),
});

/**
 * The write-lock probe failed with something other than `SQLITE_BUSY` (a closed
 * or broken connection). The worker is killed as if the lock were held, so the
 * cost is a restart; the report says the probe could not answer.
 */
const writeLockProbeReporter: ChokepointReporter = createChokepointReporter('retrieval_write_lock_probe');

/**
 * The methods only the app's own passes call: indexing, the archive, storage upkeep, embedding,
 * writing summaries and naming map regions. No person or agent waits on one, and each caller
 * catches the failure and carries on. Only the summary pass shows anything: Settings says a call
 * failed and when it is tried again. A method that is not here has someone waiting on it, or has
 * not been sorted yet, and stays an error.
 */
const BACKGROUND_METHODS: ReadonlySet<RetrievalMethod> = new Set<RetrievalMethod>([
  'index.session',
  'index.sweep',
  'index.commandTerminalConversation',
  'index.offTaskAgentTurns',
  'index.buildWhenQuiet',
  'archive.session',
  'archive.sweep',
  'transcripts.convertLegacy',
  'vec.migrateLayout',
  'embed.nextBatch',
  'embed.write',
  'summary.fingerprint',
  'summary.candidates',
  'summary.save',
  'graph.requestRegionNames',
]);

/**
 * The level follows who was waiting. A background pass the machine stopped (a lock, a full disk,
 * a file that would not open) is a warning in an issue of its own (Sentry DESKTOP-8K), and
 * anything else is an error. The latch needs no word for the level: the method, the name and the
 * code decide it, and all three are in the key. `dbFileExists` is checked, since a type does not
 * survive the wire.
 */
function reportFailedCall(method: RetrievalMethod, error: Error, dbFileExists: unknown): void {
  const code = errorCodeOf(error);
  const stoppedInBackground = BACKGROUND_METHODS.has(method) && isSqliteError(error) && !isSqliteStatementDefect(error);
  retrievalCallReporter.report(error, {
    tags: { method },
    detailTags: typeof dbFileExists === 'boolean' ? { db_file_exists: dbFileExists ? 'yes' : 'no' } : {},
    fingerprint: ['retrieval-call', method, errorNameOf(error), code ?? 'none', ...(stoppedInBackground ? ['warning'] : [])],
    // report-warning: only the app's own passes call these methods, so nobody waits on one and the pass that called it carries on.
    level: stoppedInBackground ? 'warning' : 'error',
  });
}

const reportedWorkerFailures = new Set<string>();

/**
 * A failure the worker relayed by a fixed code (`HandledErrorMessage`), reported once per code and
 * level per run. A sqlite-vec that came late and loaded is a warning in an issue of its own: search
 * by meaning worked, and nobody saw the gap (Sentry DESKTOP-4Q). The level is in the latch key
 * because a restarted worker loads again, and a load that recovered must not silence one that did not.
 */
function reportRetrievalWorkerFailure(message: Extract<FromWorkerMessage, { type: 'handledError' }>): void {
  // The worker's App Nap opt-out failed: every event says so, whatever main holds.
  if (RETRIEVAL_APP_NAP_FAILURE_CODES.has(message.code)) noteAppNapProcessFailure();
  const recovered = message.code === 'sqlite_vec_load' && message.lateLoad === 'loaded';
  const latchKey = recovered ? `${message.code}:recovered` : message.code;
  if (reportedWorkerFailures.has(latchKey)) return;
  reportedWorkerFailures.add(latchKey);
  const error = new Error(`The retrieval worker reported ${message.code}`) as NodeJS.ErrnoException;
  error.name = message.errorName ?? 'Error';
  if (message.errorCode) error.code = message.errorCode;
  // Fixed words only: the cause is an enum the worker read from the loader's
  // message, and the message itself never crossed the process line. Both are
  // checked here, since a type does not survive the wire.
  const tags: Record<string, string> = { code: message.code };
  if (message.loadCause !== undefined) tags.load_cause = isVecLoadCause(message.loadCause) ? message.loadCause : 'other';
  if (typeof message.fileExists === 'boolean') tags.vec_file_exists = message.fileExists ? 'yes' : 'no';
  if (typeof message.dirExists === 'boolean') tags.vec_dir_exists = message.dirExists ? 'yes' : 'no';
  if (message.unpackedMissing !== undefined && UNPACKED_MISSING_BUCKETS.has(message.unpackedMissing)) tags.unpacked_missing = message.unpackedMissing;
  if (typeof message.fileAppeared === 'boolean') tags.vec_file_appeared = message.fileAppeared ? 'yes' : 'no';
  if (message.lateLoad !== undefined) {
    tags.vec_late_load = message.lateLoad === 'loaded' || isVecLoadCause(message.lateLoad) ? message.lateLoad : 'other';
  }
  // Read in main: whether an installer just ran is main's to know, not the worker's.
  if (message.code === 'sqlite_vec_load') tags.first_run_after_update = firstRunAfterUpdate();
  // The fingerprint leaves the cause and the file facts out, so DESKTOP-4Q keeps grouping its events.
  // Only the recovered load splits off, since a warning never shares an issue with an error.
  const fingerprint = ['retrieval-worker', message.code, message.errorCode ?? message.errorName ?? 'none', ...(recovered ? ['warning'] : [])];
  // report-warning: the extension loaded seconds later, so search by meaning works and nobody saw it missing.
  sendHandledFailure('retrieval_worker', error, tags, {}, fingerprint, recovered ? 'warning' : 'error');
}

/** A worker log line into main's log. An error also went to the worker's
 *  stderr, which a dev build already passes through, so it is printed here only
 *  in a packaged build, where nothing else would show it. */
function logFromWorker(level: 'log' | 'info' | 'warn' | 'error', text: string): void {
  if (level === 'error' && !app.isPackaged) return;
  console[level](`[retrieval-worker] ${text}`);
}

function vecLoadablePathOrNull(): string | null {
  try {
    return resolveVecLoadablePath();
  } catch {
    return null;
  }
}

export const retrievalClient = new RetrievalClient();

/**
 * The worker's App Nap self-check, for `runAppNapSelfChecks` after the boot
 * settles, which passes the budget. Forks the worker when none is running.
 * Null when it cannot answer (latched off or shut down); a worker that hangs is
 * already a logged crash, which the packaged smoke fails on.
 */
export async function requestRetrievalWorkerAppNapCheck(timeoutMs: number): Promise<AppNapCheckResult | null> {
  try {
    return await retrievalClient.call('appNap.selfCheck', {}, { timeoutMs });
  } catch (error) {
    // An unavailable worker is the expected outcome here; anything else is the caller's to report.
    if (error instanceof RetrievalUnavailableError) return null;
    throw error;
  }
}
