import { trackEvent } from '../analytics/analytics';
import { reportHandledError } from '../analytics/error-reporting';
import { redactEventText } from '../analytics/redact-event-paths';
import type { LateTimerBucket } from './late-timer';
import type { ProcessAppNapState } from '../platform/app-nap-activity';
import { summarizeStderrTail, watchdogLine, type StderrSource } from './stderr-tail';

/**
 * Restart policy shared by the utility processes we own
 * (`kangentic-embeddings`, `kangentic-line-count`, `kangentic-worktree-copy`,
 * `kangentic-dictation`, `kangentic-retrieval`, `kangentic-pty-host`).
 *
 * The first two clients used to re-fork immediately on the next request, bounded only by
 * a crash cap. A worker that dies on startup therefore burned its whole cap in
 * a few milliseconds: three exits inside four seconds, then the subsystem was
 * permanently dead for the rest of the app run, silently. That signature is
 * exactly what arrived in error reporting as three un-attributable
 * `'Utility' process exited with 'abnormal-exit'` events.
 *
 * This policy fixes both halves:
 *
 * - **Backoff.** A crash makes the next spawn attempt wait, so a crash-looping
 *   worker cannot burn its cap in one burst. Callers degrade during the wait
 *   exactly as they already do when the worker is absent (semantic search falls
 *   back to lexical; line counts fall back to inline), so backing off costs
 *   correctness nothing.
 * - **Decay.** The cap is checked against a WINDOW, not the app's lifetime: if
 *   nothing has crashed for `decayMs`, the count resets and the subsystem gets
 *   another chance. Without this, one transient burst disables a feature until
 *   the app restarts, which matters most for the line-count client, a module
 *   singleton nothing ever replaces.
 *
 * The decay is deliberately checked on the next SPAWN ATTEMPT rather than on a
 * successful run: once the cap is reached the client short-circuits and never
 * calls the worker again, so a success-triggered reset could never fire and
 * would be dead code.
 *
 * Telemetry follows the same volume/diagnostic split the spawn paths use, with
 * the analytics side shaped as at most two events per service per app run: one
 * on the FIRST crash (how many installs hit this) and one when the cap
 * latches (how many installs' subsystem gave up), each carrying `phase`. It
 * used to tick on every crash, which with three crashes per five-minute decay
 * window read as "71 crashes a day" when it was a handful of installs looping,
 * and could not tell those two apart. The single Sentry report at the latch
 * answers "which service died, why each crash in the window happened, and what
 * it printed before dying". A crash the policy recovers from is not reported
 * as an issue, because it is not actionable on its own; its stderr still goes
 * to the main console (and so to the project log) so a local trail exists
 * either way.
 */
export interface UtilityRestartPolicyOptions {
  /** The `serviceName` passed to `utilityProcess.fork`, reused as the tag. */
  service: string;
  /** Crashes within the decay window before the subsystem gives up. */
  maxCrashes?: number;
  /** Delay before the Nth retry. The last value repeats if the cap is higher. */
  backoffMs?: readonly number[];
  /** Quiet period after which the crash count resets. */
  decayMs?: number;
  /** Injectable clock for tests. */
  now?: () => number;
  /**
   * Also report the FIRST crash of a run, not only the latch. For a worker whose
   * every crash costs the user something the latch would hide: each pty host
   * crash ends every terminal. Its own issue, fingerprinted
   * `['utility-process-first-crash', service, cause]`; the latch keeps its own.
   */
  reportFirstCrash?: boolean;
  /**
   * Stop forking for the rest of the run once a crash's stderr shows a native
   * module that could not be loaded (`ERR_DLOPEN_FAILED`). A DLL or shared
   * library missing from the machine does not appear while the app runs, so
   * the decay window would only re-fork a worker that dies the same way
   * (DESKTOP-38). The latch is reported once, as an environment failure.
   */
  latchOnLoadFailure?: boolean;
}

/** Services whose first crash was reported this run. Module scope, like `trackedCrashPhases`. */
const firstCrashReported = new Set<string>();

/** The stderr text that marks a native module the worker could not load. */
const LOAD_FAILURE_CODE = 'ERR_DLOPEN_FAILED';

/**
 * Services that cannot load a native module this run, each with the line the
 * in-app signal shows. Module scope, like `trackedCrashPhases`: the embed
 * client builds a fresh policy whenever the engine rebuilds it, and a rebuilt
 * client must not fork again. Never decays; the next app run starts clear.
 * A service enters it once, so its one report goes out when it does.
 */
const loadFailures = new Map<string, string>();

const DEFAULT_MAX_CRASHES = 3;
/**
 * Chosen so the cap cannot be burned inside the four-second window the real
 * incident showed: the third crash cannot occur before t+6s. A shorter first
 * delay (250ms was tried) still let three crashes land inside four seconds,
 * which would have left the reported signature intact while looking fixed.
 * The cost of waiting is only that the caller degrades a little longer, which
 * it already does whenever the worker is absent.
 */
export const DEFAULT_BACKOFF_MS: readonly number[] = [1_000, 5_000, 15_000];
const DEFAULT_DECAY_MS = 5 * 60_000;
/**
 * How long a crash's log line and latch report wait for the dying worker's
 * stderr pipe to end. Electron 44.5.0 drains a utility process's output after
 * `exit`, so the exception text that explains the crash can arrive just after
 * it is recorded; measured on 44.5.1, `end` follows `exit` by about 3 ms. The
 * bound is only for a pipe that never ends.
 */
export const STDERR_DRAIN_BOUND_MS = 500;

type CrashPhase = 'first' | 'latched';

/**
 * Why a worker counted as crashed. Only `exit` is a process exit; the other
 * three are a fork that threw, a worker that never said ready, and a worker
 * the client killed for not answering a request. Sentry DESKTOP-1Q latched on
 * "exit code unknown" and could not say which of those three it was.
 */
export type UtilityCrashCause = 'exit' | 'fork_failed' | 'ready_timeout' | 'request_timeout';

/** What a client knows about a crash beyond its exit code. */
export interface UtilityCrashDetail {
  cause: UtilityCrashCause;
  /** The request a `request_timeout` was waiting on. A fixed method name from
   *  the worker's protocol, never content: it goes into the report. */
  method?: string;
  /** The other requests pending at that moment, fixed method names, repeats
   *  kept so the report can count them. */
  pendingMethods?: readonly string[];
  /** For a `ready_timeout`: whether the child emitted Electron's `spawn` event,
   *  so a worker that never launched reads apart from one that launched and
   *  stayed silent (Sentry DESKTOP-63). */
  spawned?: boolean;
  /** For a `ready_timeout`: how late main's ready timer fired. A late timer
   *  measured main, not the worker. */
  readyTimerLate?: LateTimerBucket;
  /** For a `request_timeout`: how late main's call timer last fired. On time,
   *  the worker was the process that did not run. */
  requestTimerLate?: LateTimerBucket;
  /** The worker's own App Nap activity as it last told main, for a worker that
   *  holds one (the retrieval worker). `unreported`: it never said, which a
   *  worker that never ran its first task cannot (Sentry DESKTOP-63). */
  appNapActivity?: ProcessAppNapState;
  /** For a `ready_timeout` or `request_timeout`: whether the worker's own
   *  watchdog wrote a `process not scheduled` line inside the timer's window.
   *  Such a timer is re-armed once, so a crash with `yes` missed its budget a
   *  second time after the OS gave the worker no CPU (Sentry DESKTOP-63). */
  workerNotScheduled?: boolean;
}

/** The `utility_process` context every crash report carries. A type alias, not
 *  an interface, so it fits the reporter's `Record<string, unknown>` contexts. */
type UtilityProcessReportContext = {
  service: string;
  exitCode: number | null;
  crashCount: number;
  stderrTail: string;
  /** The newest crash's `appNapActivity`, for a service that passes one. */
  appNapActivity?: ProcessAppNapState;
};

interface UtilityCrashRecord extends UtilityCrashDetail {
  exitCode: number | null;
  /** This crash's stderr, when it had a process to read one from. A `fork_failed`
   *  has none. Held by reference and read lazily: the pipe can still be draining
   *  when the `exit` that recorded the crash fires, and the latch report comes
   *  two backoffs after the first crash, by which time the text has landed. */
  stderr?: StderrSource;
}

/**
 * The analytics phases already sent this app run, keyed by service. Module
 * scope rather than a field on the policy, deliberately: the embed client
 * builds a fresh policy in its constructor and the engine rebuilds that client
 * on every model or acceleration change and whenever warm-hold drops (a
 * project switch, semantic search turned off), so a per-instance latch would
 * re-fire "first crash" on every switch. The cap the event promises is two per
 * service per RUN, and a run is the process. `reportedLatch` stays per
 * instance and re-arms per decay window, since Sentry dedups on its side.
 */
const trackedCrashPhases = new Map<string, Set<CrashPhase>>();

/** Forget the per-run phase latches (vitest shares module instances). */
export function resetUtilityCrashTelemetryForTests(): void {
  trackedCrashPhases.clear();
  firstCrashReported.clear();
  loadFailures.clear();
}

export class UtilityRestartPolicy {
  private readonly service: string;
  private readonly maxCrashes: number;
  private readonly backoffMs: readonly number[];
  private readonly decayMs: number;
  private readonly now: () => number;
  private readonly reportFirstCrash: boolean;
  private readonly latchOnLoadFailure: boolean;

  private crashCount = 0;
  private lastCrashAt: number | null = null;
  /** Why each crash in the current window happened and what it printed, oldest
   *  first, bounded to the cap. */
  private crashRecords: UtilityCrashRecord[] = [];
  /** One Sentry report per latch, not one per crash after the latch. */
  private reportedLatch = false;

  constructor(options: UtilityRestartPolicyOptions) {
    this.service = options.service;
    this.maxCrashes = options.maxCrashes ?? DEFAULT_MAX_CRASHES;
    this.backoffMs = options.backoffMs ?? DEFAULT_BACKOFF_MS;
    this.decayMs = options.decayMs ?? DEFAULT_DECAY_MS;
    this.now = options.now ?? Date.now;
    this.reportFirstCrash = options.reportFirstCrash === true;
    this.latchOnLoadFailure = options.latchOnLoadFailure === true;
  }

  /**
   * True when the subsystem has given up and callers should stop trying. Reads
   * the decay window, so a client that polls this after a quiet period sees it
   * clear itself rather than staying latched for the app's lifetime. A load
   * failure (`latchOnLoadFailure`) is the exception: it holds for the run.
   */
  get exhausted(): boolean {
    if (this.loadFailed) return true;
    this.decayIfQuiet();
    return this.crashCount >= this.maxCrashes;
  }

  /**
   * True once this service's worker could not load a native module this run
   * (`latchOnLoadFailure`). Read lazily from the newest crash's stderr as well
   * as from the drained crash report, since the text can land just after the
   * exit that recorded the crash, even after the drain bound. Reading it can
   * therefore set the latch and send its one report, and so can reading
   * `exhausted`, `maySpawn()` and `lastCrashDescription`, which go through it.
   * A policy that did not opt in reads false even when another policy for the
   * same service latched.
   */
  get loadFailed(): boolean {
    this.latchIfLoadFailed();
    return this.latchOnLoadFailure && loadFailures.has(this.service);
  }

  /** Latch the service when the newest crash's stderr shows a load failure, and
   *  report it the first time. The report is sent here, where the latch is set,
   *  so stderr that lands after the crash's drain bound is still reported. */
  private latchIfLoadFailed(): void {
    if (!this.latchOnLoadFailure || loadFailures.has(this.service)) return;
    const newest = this.crashRecords[this.crashRecords.length - 1];
    const stderr = newest?.stderr?.snapshot() ?? '';
    if (!newest || !stderr.includes(LOAD_FAILURE_CODE)) return;
    loadFailures.set(this.service, describeCrashWithStderr(newest, stderr));
    this.trackCrashOnce('latched', newest);
    this.reportLoadFailure(newest, this.crashCount);
  }

  /**
   * Whether a fork may be attempted right now. False while the subsystem is
   * exhausted, and false during the backoff window after a crash.
   */
  maySpawn(): boolean {
    if (this.exhausted) return false;
    if (this.crashCount === 0 || this.lastCrashAt === null) return true;
    const backoffIndex = Math.min(this.crashCount, this.backoffMs.length) - 1;
    const waitMs = this.backoffMs[backoffIndex] ?? 0;
    return this.now() - this.lastCrashAt >= waitMs;
  }

  /**
   * Record an unexpected worker exit. Intentional teardowns (idle recycle,
   * dispose, quit) must NOT be passed here - a recycle is not a crash, and
   * counting one would latch a perfectly healthy subsystem.
   *
   * `detail` says why. Without it the crash is an `exit`, with the code
   * reading "unknown" when there is none, so only a cause that is not an exit
   * has to be named. Every catch around `utilityProcess.fork` passes
   * `fork_failed`.
   */
  recordCrash(exitCode: number | null | undefined, stderr?: StderrSource, detail?: UtilityCrashDetail): void {
    this.decayIfQuiet();
    this.crashCount += 1;
    this.lastCrashAt = this.now();
    const cause = detail?.cause ?? 'exit';
    const record: UtilityCrashRecord = {
      cause,
      exitCode: exitCode ?? null,
      method: detail?.method,
      pendingMethods: detail?.pendingMethods,
      spawned: detail?.spawned,
      readyTimerLate: detail?.readyTimerLate,
      requestTimerLate: detail?.requestTimerLate,
      appNapActivity: detail?.appNapActivity,
      workerNotScheduled: detail?.workerNotScheduled,
      stderr,
    };
    this.crashRecords.push(record);
    while (this.crashRecords.length > this.maxCrashes) this.crashRecords.shift();

    // Everything that decides the subsystem's state stays synchronous: the
    // count and backoff above, the telemetry, and whether this crash latches.
    // Only the two places that PRINT the stderr wait for it (below).
    const crashNumber = this.crashCount;
    this.trackCrashOnce('first', record);

    const latchesNow = this.crashCount >= this.maxCrashes && !this.reportedLatch;
    // Copied now, like `crashNumber`. The report can wait on the stderr drain,
    // and a crash recorded meanwhile would shift the bounded list.
    const crashesAtLatch = latchesNow ? [...this.crashRecords] : [];
    if (latchesNow) {
      this.reportedLatch = true;
      // The same moment as the Sentry report is decided, so the two surfaces
      // stay aligned on when a subsystem gave up.
      this.trackCrashOnce('latched', record);
    }

    // Decided now, like the latch, so a crash recorded while the stderr drains
    // cannot take the first report's place.
    const reportsFirstCrash = this.reportFirstCrash && !latchesNow && !firstCrashReported.has(this.service);
    if (reportsFirstCrash) firstCrashReported.add(this.service);

    const emit = (): void => {
      this.logCrash(record, crashNumber);
      // Read after the drain, so the stderr that names the load failure is in.
      // A load failure is its own report (sent by the latch), in place of the
      // latch or first-crash one.
      if (this.loadFailed) return;
      if (latchesNow) this.reportLatch(record, crashNumber, crashesAtLatch);
      else if (reportsFirstCrash) this.reportFirst(record, crashNumber);
    };

    // The dying worker's stderr can still be arriving (see
    // STDERR_DRAIN_BOUND_MS), so the log line and the report wait for the pipe
    // to end, bounded. A source with nothing pending answers null and both run
    // now. A report deferred by the bound is lost if the app quits inside those
    // 500 ms; that is acceptable, because intentional exits (quit, dispose, an
    // idle recycle) never reach recordCrash, so the only loss is a crash that
    // happens to coincide with the user quitting.
    const drained = stderr?.whenDrained?.(STDERR_DRAIN_BOUND_MS) ?? null;
    if (drained === null) {
      emit();
      return;
    }
    void drained.then(emit).catch((error: unknown) => {
      console.error('[utility-process] could not log a worker crash:', error);
    });
  }

  /** Every crash leaves its stderr in the main console, which the log mirror
   *  persists (warn is never gated) to <project>/.kangentic/logs/<date>.log,
   *  so the text survives locally even with error reporting off. The line
   *  uses the in-app signal's words, so a worker that hung reads as one
   *  rather than as an exit with code unknown. Every cause ends in the same
   *  `(crash N of M)`, which the package smoke matches. */
  private logCrash(record: UtilityCrashRecord, crashNumber: number): void {
    const tail = this.latestStderr();
    console.warn(
      `[utility-process] ${this.service} ${describeCrashForPeople(record)} (crash ${crashNumber} of ${this.maxCrashes})`,
      tail ? `\n${tail}` : '(no stderr captured)',
    );
  }

  /** Reported from here rather than from the SDK's app-level
   *  `child-process-gone` listener because only this side knows the service
   *  name, why each crash happened, and that it was unintentional. The SDK's
   *  own utility-process event is filtered out in error-reporting.ts precisely
   *  because it can carry none of that. */
  private reportLatch(
    record: UtilityCrashRecord,
    crashNumber: number,
    crashes: readonly UtilityCrashRecord[],
  ): void {
    reportHandledError(
      // The message is the issue's grouping key, so it stays "exited" for every
      // cause. The cause tag and the crash list say what happened.
      new Error(`${this.service} worker exited repeatedly (exit code ${record.exitCode ?? 'unknown'})`),
      this.reportTags(record, crashNumber),
      {
        utility_process: {
          ...this.reportContext(record, crashNumber),
          // One line per crash, not one object: Sentry normalizes contexts to
          // depth 3, which turns an object inside this list into "[Object]".
          crashes: crashes.map(describeCrashRecord).map((line) => redactEventText(line)),
        },
      },
      // One issue per service and cause. The message carries the exit code,
      // which would otherwise split one service's latch across codes.
      ['utility-process-latched', this.service, record.cause],
    );
  }

  /** The tags every utility-process report carries. Each is a fixed
   *  vocabulary or a number, never content, so it is safe as a tag. */
  private reportTags({ exitCode, cause, spawned, readyTimerLate, requestTimerLate }: UtilityCrashRecord, crashNumber: number): Record<string, string> {
    const tags: Record<string, string> = {
      source: 'utility_process',
      service: this.service,
      exitCode: String(exitCode ?? 'unknown'),
      crashCount: String(crashNumber),
      cause,
    };
    // Only a client that knows them passes them (the retrieval worker's ready timer).
    if (spawned !== undefined) tags.spawned = yesOrNo(spawned);
    if (readyTimerLate !== undefined) tags.ready_timer_late = readyTimerLate;
    if (requestTimerLate !== undefined) tags.request_timer_late = requestTimerLate;
    return tags;
  }

  /** The `utility_process` context every report carries. The stderr is
   *  content, so it goes in a context, never a tag or the message: a tag would
   *  fragment grouping and a varying message would split the issue. This is
   *  what turns "exit code 1" into the module name or stack that explains it. */
  private reportContext({ exitCode, appNapActivity }: UtilityCrashRecord, crashNumber: number): UtilityProcessReportContext {
    const context: UtilityProcessReportContext = {
      service: this.service,
      exitCode: exitCode ?? null,
      crashCount: crashNumber,
      // Free worker stderr, home-redacted at capture only, so it still held
      // project roots, worktree slugs (task titles) and transcript folders.
      stderrTail: redactEventText(this.latestStderr() ?? '(no stderr captured)'),
    };
    if (appNapActivity !== undefined) context.appNapActivity = appNapActivity;
    return context;
  }

  /** A worker that could not load a native module (`latchOnLoadFailure`), once
   *  per service per run. The machine is missing something the module links
   *  against, so it groups as an environment failure, not on its frames. The
   *  stderr tail names the module and the loader's reason. */
  private reportLoadFailure(record: UtilityCrashRecord, crashNumber: number): void {
    reportHandledError(
      new Error(`${this.service} worker could not load a native module (${LOAD_FAILURE_CODE})`),
      { ...this.reportTags(record, crashNumber), code: LOAD_FAILURE_CODE },
      { utility_process: this.reportContext(record, crashNumber) },
      ['handled-env', 'utility-process-load-failed', this.service, LOAD_FAILURE_CODE],
    );
  }

  /** The first crash of a run, for a service that asked (`reportFirstCrash`). */
  private reportFirst(record: UtilityCrashRecord, crashNumber: number): void {
    reportHandledError(
      new Error(`${this.service} worker exited (exit code ${record.exitCode ?? 'unknown'})`),
      { ...this.reportTags(record, crashNumber), phase: 'first' },
      { utility_process: this.reportContext(record, crashNumber) },
      ['utility-process-first-crash', this.service, record.cause],
    );
  }

  /** Send the analytics event for `phase` once per service per app run. The
   *  exit code rides along, -1 when there is none, and so does the cause,
   *  because -1 alone cannot tell a fork that threw from a worker that hung.
   *  The crash count does not, because it is a constant per phase (1 on
   *  `first`, the cap on `latched`, or 1 on a `latched` sent for a load
   *  failure) and already lives on the Sentry tag. */
  private trackCrashOnce(phase: CrashPhase, { exitCode, cause }: UtilityCrashRecord): void {
    let phases = trackedCrashPhases.get(this.service);
    if (!phases) {
      phases = new Set<CrashPhase>();
      trackedCrashPhases.set(this.service, phases);
    }
    if (phases.has(phase)) return;
    phases.add(phase);
    trackEvent('utility_worker_crashed', {
      service: this.service,
      exitCode: exitCode ?? -1,
      cause,
      phase,
    });
  }

  /** The newest crash's stderr that is non-empty at read time, or null. */
  latestStderr(): string | null {
    for (let index = this.crashRecords.length - 1; index >= 0; index -= 1) {
      const snapshot = this.crashRecords[index].stderr?.snapshot();
      if (snapshot) return snapshot;
    }
    return null;
  }

  /** One line describing the newest crash in the window, for the in-app
   *  signal: `exited with code 1: Error: Cannot find module 'sharp'`, or
   *  `did not answer projects.summaries in time` for a worker that hung. Null
   *  when nothing has crashed, or once the window has decayed. */
  get lastCrashDescription(): string | null {
    if (this.loadFailed) return loadFailures.get(this.service) ?? null;
    this.decayIfQuiet();
    const newest = this.crashRecords[this.crashRecords.length - 1];
    if (this.crashCount === 0 || !newest) return null;
    return describeCrashWithStderr(newest, this.latestStderr() ?? '');
  }

  /** Forget the crash history. Called internally by `decayIfQuiet` once the
   *  window has passed, and by tests. No client calls it directly today; it is
   *  public so a client that gains a deliberate "try again now" control can
   *  clear the latch without reaching into private state. It does not clear a
   *  load failure (`latchOnLoadFailure`), which is kept per service for the
   *  run: a retry would load the same missing library again. */
  reset(): void {
    this.crashCount = 0;
    this.lastCrashAt = null;
    this.crashRecords = [];
    this.reportedLatch = false;
  }

  private decayIfQuiet(): void {
    if (this.crashCount === 0 || this.lastCrashAt === null) return;
    if (this.now() - this.lastCrashAt < this.decayMs) return;
    this.reset();
  }
}

/** One crash in the words the in-app signal uses. Only an `exit` has a code;
 *  the rest say what the worker failed to do. */
function describeCrashForPeople(record: UtilityCrashRecord): string {
  switch (record.cause) {
    case 'exit':
      return `exited with code ${record.exitCode ?? 'unknown'}`;
    case 'fork_failed':
      return 'failed to start';
    case 'ready_timeout':
      return 'did not start in time';
    case 'request_timeout':
      return record.method ? `did not answer ${record.method} in time` : 'did not answer in time';
  }
}

/** The in-app line for a crash: what happened, then the first error line of
 *  `stderr` when it has one (`exited with code 1: Error: Cannot find module 'sharp'`). */
function describeCrashWithStderr(record: UtilityCrashRecord, stderr: string): string {
  const whatHappened = describeCrashForPeople(record);
  const summary = summarizeStderrTail(stderr);
  return summary ? `${whatHappened}: ${summary}` : whatHappened;
}

/** A flag as the word both the tag and the crash line carry. */
function yesOrNo(value: boolean): 'yes' | 'no' {
  return value ? 'yes' : 'no';
}

/** One crash as a fixed-format line for the latch report:
 *  `exit code=1`, `ready_timeout spawned=no ready_timer_late=on_time worker_gap=no app_nap=unreported`, or
 *  `request_timeout method=projects.summaries pending=transcript.usage(12),index.rebuild request_timer_late=on_time worker_gap=no app_nap=held`.
 *  Pending names keep their first-seen order, with a count once one repeats.
 *  A crash whose worker wrote a watchdog line ends with it, as
 *  `watchdog="[retrieval-worker] event loop held 5 s in index:chunk-window"`, read
 *  from that crash's own stderr at report time. `stderrTail` is one worker's text
 *  and cannot say which of the crashes it came from. */
function describeCrashRecord(record: UtilityCrashRecord): string {
  const parts: string[] = [record.cause];
  if (record.exitCode !== null) parts.push(`code=${record.exitCode}`);
  if (record.method) parts.push(`method=${record.method}`);
  if (record.pendingMethods && record.pendingMethods.length > 0) {
    const counts = new Map<string, number>();
    for (const method of record.pendingMethods) counts.set(method, (counts.get(method) ?? 0) + 1);
    const pending = [...counts].map(([method, count]) => (count > 1 ? `${method}(${count})` : method));
    parts.push(`pending=${pending.join(',')}`);
  }
  if (record.spawned !== undefined) parts.push(`spawned=${yesOrNo(record.spawned)}`);
  if (record.readyTimerLate !== undefined) parts.push(`ready_timer_late=${record.readyTimerLate}`);
  if (record.requestTimerLate !== undefined) parts.push(`request_timer_late=${record.requestTimerLate}`);
  if (record.workerNotScheduled !== undefined) parts.push(`worker_gap=${yesOrNo(record.workerNotScheduled)}`);
  if (record.appNapActivity !== undefined) parts.push(`app_nap=${record.appNapActivity}`);
  const held = record.stderr ? watchdogLine(record.stderr.snapshot()) : null;
  if (held) parts.push(`watchdog="${held}"`);
  return parts.join(' ');
}
