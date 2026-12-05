import fs from 'node:fs';
import path from 'node:path';
import { atomicWriteJson } from '../config/board-config/atomic-write';
import { trackEvent } from '../analytics/analytics';
import type { LinuxProcessSnapshot, ZygoteState } from './linux-gpu-zygote';
import type { GpuGraphicsStatus } from '../../shared/types';

/**
 * Records GPU-process deaths within one app run and persists them for the
 * NEXT launch to report.
 *
 * Why not report live, the way UtilityRestartPolicy does for our own worker
 * processes (`src/main/utility-process/restart-policy.ts`): a GPU process
 * that keeps failing can end in `content::IntentionallyCrashBrowserForUnusableGpuProcess`
 * (Chromium's `LOG(FATAL)` when every fallback mode - hardware, software GL,
 * display compositor - has been tried and failed), which kills the whole
 * app synchronously. Sentry's transport is async, so a live report queued at
 * that moment never transmits. The record on disk is what survives;
 * `readPendingGpuEscalation` / `clearGpuEscalation` let the next boot report
 * it once, the same way a minidump itself arrives with `found_at_startup`.
 *
 * WHY EVERY DEATH WRITES, not only a latch at 3. The threshold used to gate
 * the write, mirroring Chromium's own 3-crashes-in-5-minutes judgment. Two
 * things made that wrong:
 *
 *   1. The killing death never reaches JS. Chromium calls
 *      `GpuProcessHost::RecordProcessCrash` (and therefore the LOG(FATAL))
 *      from the delegate, BEFORE the observer notification Electron emits
 *      `child-process-gone` from. Measured on Linux in Electron 41: six
 *      SIGKILLs of the GPU process produced five `child-process-gone` events
 *      and then the fatal. So whatever is going to be on disk has to already
 *      be there.
 *   2. DESKTOP-18's install died 8 to 12 seconds after launch, seven runs
 *      running. A threshold that needs three observed deaths first is racing
 *      a window that short for no benefit.
 *
 * The threshold did not disappear, it MOVED to report time
 * (`shouldReportEscalation`), where it can also consider how the previous run
 * ended. Writing is cheap and local; reporting is what must not cry wolf.
 *
 * WHY A FALLBACK WRITES TOO (DESKTOP-W). Some GPU failures reach JS as no
 * death at all, so a whole incident can end in the fatal with nothing on disk:
 *
 *   - A launch failure. Through Electron 41, Electron overrode
 *     `BrowserChildProcessCrashed` and `...Killed` but not
 *     `BrowserChildProcessLaunchFailed`, so a GPU process that failed to START
 *     emitted nothing. Electron 44 overrides it and emits `child-process-gone`
 *     with `launch-failed`, which `recordGpuProcessGone` counts as a fault, but
 *     the launch failure that ends in the fatal still never reaches JS (the
 *     ordering in point 1 above). Measured on Linux in Electron 44.5.1 with the
 *     zygote killed: five of the six launch failures arrived and were written
 *     before the fatal (the record is pinned in tests/unit/gpu-health.test.ts).
 *   - A death Chromium reads as a normal termination. On Linux the GPU process
 *     forks from the unsandboxed zygote, and when that zygote cannot answer,
 *     `GetTerminationStatus` defaults to NORMAL_TERMINATION, which
 *     `OnChildDisconnected` drops without a crash count or an observer.
 *
 * A dead zygote produces both at once: the GPU's death is silent, and every
 * relaunch through it is a launch failure. Reproduced on Linux in Electron 41
 * by killing the unsandboxed zygote and then the GPU process: six launch
 * failures inside 2 ms, then the fatal, and not one `child-process-gone`.
 *
 * What does reach JS on every desktop route to the fatal is the fallback to
 * Chromium's last rung. `FallBackToNextGpuMode` into DISPLAY_COMPOSITOR calls
 * `OnGpuBlocked`, which notifies `gpu-info-update`, and from then on
 * `app.getGPUFeatureStatus().gpu_compositing` reads degraded. The notify is
 * posted a full GPU launch round trip before the fatal, so queue order, not
 * timing slack, is what puts the listener first. In the reproduction the
 * listener's synchronous write was on disk before the process died, in the
 * same millisecond as the fatal.
 * `recordGpuModeObservation` records that transition and moves `lastAt`, so
 * the next launch's near-end check counts it as a GPU failure, unless a
 * non-fault death just before it explains it (see WHICH EXITS COUNT below).
 *
 * Only a transition AWAY from hardware compositing writes, with one exception.
 * A machine that is degraded from its first read (our own software mode, a
 * blocklisted driver, a VM) never had hardware to lose, and its boot-time
 * status churn would otherwise write a record on every launch. The exception
 * is Linux with the GPU's zygote already dead (`linux-gpu-zygote.ts`): that
 * is never a normal state, so a degraded read then writes whatever came
 * before it. Three shapes stay uncovered:
 *
 *   - a machine that already sits on the last rung, whose fatal comes with no
 *     further `gpu-info-update` at all;
 *   - a Linux machine that never composited on the GPU and whose zygote is
 *     alive but cannot fork (at the process limit, say);
 *   - a Windows or macOS machine that never composited on the GPU, where
 *     there is no zygote to check.
 *
 * On Linux each fallback also records whether that zygote was alive and how
 * close the user was to their process limit. A dead zygote and a failed fork
 * both produce DESKTOP-W's stack, and they need different fixes.
 *
 * A boot-time write can overwrite a previous run's record before the report
 * block in whenReady reads it, because the writers are installed at module
 * scope and each write rebuilds the file from this run's state alone. The
 * recovery decision is not affected. It reads the record at module scope,
 * before any GPU process exists, and the software mode it engages never reads
 * hardware, so it never writes. What can be lost is the report of anything the
 * previous run survived: a fallback, or a crash loop that reached the report
 * threshold.
 *
 * WHICH EXITS COUNT, decided when the record is READ, never when it is
 * written. The writers record every non-clean GPU exit, because the record is
 * also the triage trail. The recovery and the report then count only FAULT
 * deaths (`isGpuFaultDeath`): a reason that names a failure in the GPU process
 * itself, with an exit code that does not mean the session was ending. Judging
 * at read time also covers a record an older version wrote.
 *
 * Both halves are needed, because the reason alone lies. A Windows shutdown
 * with the dev instance open wrote this sequence in 126 ms: the GPU exited
 * `killed` with `0x40010004` (DBG_TERMINATE_PROCESS), then Chromium relaunched
 * it four times and each relaunch died `crashed` with `0xC000026B`
 * (STATUS_DLL_INIT_FAILED_LOGOFF), because Windows will not start a graphics
 * process while the session is ending. Chromium sends every exit code it does
 * not recognize to `crashed`. The main process died with them and recorded no
 * exit, so the run read `abrupt`, and a rule that counted any GPU exit near an
 * abrupt end turned a healthy GPU's acceleration off and blamed it on
 * "repeated failures". Counting faults only, that record holds none.
 *
 * A death after the quit began is never a fault either, whatever its reason
 * and code, and the record marks it (`quitBegun`). At a quit the GPU's Linux
 * zygote can be gone first, so each relaunch fails `launch-failed` with exit
 * code 1002, five inside 10 ms, and the next launch reported that teardown as
 * a crash loop (Sentry DESKTOP-4T, whose runs each ended in DESKTOP-W's
 * quit-time fatal with `quit_begun` true).
 *
 * Telemetry still follows the restart-policy precedent: `gpu_process_gone`
 * ticks usage analytics on the FIRST fault death and again when the fault count
 * crosses the threshold (never once per death, and never for a kill or a
 * teardown exit), because an unbounded per-crash count is
 * exactly what made three utility-process crashes read as "71 crashes a day"
 * before that policy existed.
 */

/** One GPU death, in order. The SEQUENCE is the diagnosis: it shows how
 *  Chromium walked its fallback ladder, which a single end-state snapshot
 *  cannot. `compositing` and `webgl` are the two `app.getGPUFeatureStatus()`
 *  values that move as it does; the full status of the latest write is kept
 *  separately on the record.
 *
 *  They are read when `child-process-gone` fires, which is AFTER Chromium
 *  handled the death. So an entry names the rung the death left behind: the
 *  death that triggers a fallback already reads the lower rung. Measured on
 *  Windows, three kills read `enabled`, `enabled`, `disabled_software`, and
 *  the third was a hardware death. */
export interface GpuDeathRecord {
  reason: string;
  exitCode: number | null;
  at: string;
  compositing: string;
  webgl: string;
  /** True when the app had begun quitting at this death. Absent otherwise,
   *  and on a record an older version wrote. Such a death is the quit's
   *  teardown, never a GPU fault (`isGpuFaultDeath`). */
  quitBegun?: boolean;
}

/** One observed step down Chromium's GPU ladder: the moment
 *  `app.getGPUFeatureStatus()` changed while compositing was no longer on the
 *  GPU. Unlike a death, this can be the ONLY trace of an incident (see the
 *  module doc). */
export interface GpuModeChangeRecord {
  at: string;
  compositing: string;
  webgl: string;
  /** Linux only: the GPU zygote and process-limit reading at this moment.
   *  Absent on other platforms. */
  linux?: LinuxProcessSnapshot;
}

export interface GpuHealthOptions {
  /** Fault deaths within the decay window before the second analytics tick
   *  fires. No longer gates the durable write, which happens on every death. */
  maxCrashes?: number;
  /** Quiet period after which the crash count resets. */
  decayMs?: number;
  /** Injectable clock for tests. */
  now?: () => number;
  /** Reads Chromium's current GPU mode at the moment of THIS death or mode
   *  observation (Electron's `app.getGPUFeatureStatus()`, via the caller -
   *  this module stays Electron-free). Called inside a try/catch, never in the
   *  argument expression: a throw out here would lose the write AND escape
   *  into the Electron event emit. Omitted in most tests; defaults to `{}`. */
  getFeatureStatus?: () => Record<string, string>;
  /** Linux only (`linux-gpu-zygote.ts`). Read by `recordGpuModeObservation`
   *  on a degraded status only, so a healthy update never touches `/proc`. */
  readLinuxProcessSnapshot?: () => LinuxProcessSnapshot;
  /** `recordGpuProcessGone` only: whether the app had begun quitting when this
   *  GPU process died (the caller's `isShuttingDown()`, so this module stays
   *  free of main's state). */
  quitBegun?: boolean;
}

/** Matches Chromium's own 3-crashes-in-5-minutes judgment. Now the REPORT
 *  threshold and the analytics latch point, not the write threshold. */
const DEFAULT_MAX_CRASHES = 3;
const DEFAULT_DECAY_MS = 5 * 60_000;

/** A chronic looper must not grow the file without bound. `count` stays the
 *  true total, so trimming the middle costs no information that matters:
 *  the first deaths name the rung that failed initially and the last name
 *  where it ended up. */
const MAX_DEATHS = 20;
/** Chromium only ever steps DOWN its ladder within a run, so a handful of
 *  changes is the realistic ceiling. The cap is for a status that flickers. */
const MAX_MODE_CHANGES = 8;

/** `reason` on a record that holds a fallback but no death, which is the
 *  DESKTOP-W launch-failure shape. */
const HARDWARE_FALLBACK_REASON = 'hardware-fallback';

/** The durable record, rewritten on every death and every fallback. Bounded
 *  to a single latest incident, never a growing list. A later, separate crash
 *  burst in the same run (after a decay reset) replaces the deaths. The mode
 *  changes stay, because Chromium never climbs back up its ladder within a
 *  run, so a fallback is still current when the next burst arrives. */
export interface GpuEscalationRecord {
  /** The LATEST death's reason and exit code, kept as scalars because the
   *  Sentry tags need them flat. `'hardware-fallback'` and null when the
   *  record holds a fallback but no death. The per-death history is in
   *  `deaths`. */
  reason: string;
  exitCode: number | null;
  /** Total deaths counted in the window, which can exceed `deaths.length`
   *  once the middle has been trimmed. Deaths only: 0 on a fallback-only
   *  record. */
  count: number;
  /** The earliest and latest GPU failure this record knows of, a death or a
   *  fallback, of any kind. `lastAt` is what the same-run check reads. The
   *  near-end check reads the latest FAULT instead (`summarizeGpuFaults`). */
  firstAt: string;
  lastAt: string;
  appVersion: string;
  /** `app.getGPUFeatureStatus()` at the LATEST write. This is the ESCALATING
   *  run's state, not the reporting run's - the boot that reads and reports
   *  this record may have come up on working hardware GL. Read alongside a
   *  live `getGPUFeatureStatus()` call at report time, never in place of one. */
  featureStatus: Record<string, string>;
  deaths: GpuDeathRecord[];
  /** Each observed step down the ladder, in order. Empty on a record written
   *  before these existed. */
  modeChanges: GpuModeChangeRecord[];
}

type CrashPhase = 'first' | 'latched';

let crashCount = 0;
/** The fault deaths among `crashCount` (isGpuFaultDeath), which is what the
 *  analytics `latched` tick counts. Decays with it. */
let faultCrashCount = 0;
let firstCrashAt: number | null = null;
let lastCrashAt: number | null = null;
let deaths: GpuDeathRecord[] = [];
/** Per-run analytics phase gate, mirroring restart-policy.ts's
 *  `trackedCrashPhases` (there keyed by service; GPU has only one). This
 *  Set alone is what holds the telemetry to two ticks per run: it is NOT
 *  cleared by a decay reset, so a second incident later in the same run
 *  updates the record without ticking usage analytics again. It does not gate the
 *  write, which happens on every death. */
const trackedPhases = new Set<CrashPhase>();

/** Per-run: whether Chromium was ever seen compositing on the GPU. A degraded
 *  read before that is where this machine starts, not a fallback. */
let hardwareCompositingSeen = false;
/** The feature status last recorded as a mode change, so an identical read
 *  writes nothing. `gpu-info-update` fires on every GPU process restart, and
 *  in DISPLAY_COMPOSITOR mode each one repeats the same degraded status. */
let lastModeChangeSignature: string | null = null;
let modeChanges: GpuModeChangeRecord[] = [];
let firstModeChangeAt: number | null = null;
let lastModeChangeAt: number | null = null;

/** Forget all module state (vitest shares module instances). */
export function resetGpuHealthForTests(): void {
  crashCount = 0;
  faultCrashCount = 0;
  firstCrashAt = null;
  lastCrashAt = null;
  deaths = [];
  trackedPhases.clear();
  hardwareCompositingSeen = false;
  lastModeChangeSignature = null;
  modeChanges = [];
  firstModeChangeAt = null;
  lastModeChangeAt = null;
}

function decayIfQuiet(nowMs: number, decayMs: number): void {
  if (crashCount === 0 || lastCrashAt === null) return;
  if (nowMs - lastCrashAt < decayMs) return;
  crashCount = 0;
  faultCrashCount = 0;
  firstCrashAt = null;
  lastCrashAt = null;
  deaths = [];
}

function trackPhaseOnce(phase: CrashPhase, reason: string, exitCode: number | null): void {
  if (trackedPhases.has(phase)) return;
  trackedPhases.add(phase);
  trackEvent('gpu_process_gone', { reason, exitCode: exitCode ?? -1, phase });
}

/** Append, then trim from the middle so the first and last entries both
 *  survive. The split point is derived from `maximum` rather than passed in,
 *  because a head at or above `maximum` would splice past the end, remove
 *  nothing, and let the list grow without limit again. */
function appendKeepingEnds<Entry>(list: Entry[], entry: Entry, maximum: number): void {
  list.push(entry);
  if (list.length > maximum) {
    list.splice(Math.floor(maximum / 2), 1);
  }
}

function readFeatureStatus(options: GpuHealthOptions): Record<string, string> | null {
  try {
    return options.getFeatureStatus?.() ?? {};
  } catch {
    return null;
  }
}

/** Build the durable record from module state and write it. Both writers go
 *  through here, so a death never drops a recorded fallback and a fallback
 *  never drops the deaths that led to it. */
function persistRecord(filePath: string, appVersion: string, featureStatus: Record<string, string>): void {
  const failureTimes = [firstCrashAt, lastCrashAt, firstModeChangeAt, lastModeChangeAt].filter(
    (value): value is number => value !== null,
  );
  if (failureTimes.length === 0) return;
  const latestDeath = deaths[deaths.length - 1];
  writeEscalation(filePath, {
    reason: latestDeath?.reason ?? HARDWARE_FALLBACK_REASON,
    exitCode: latestDeath?.exitCode ?? null,
    count: crashCount,
    firstAt: new Date(Math.min(...failureTimes)).toISOString(),
    lastAt: new Date(Math.max(...failureTimes)).toISOString(),
    appVersion,
    featureStatus,
    deaths: [...deaths],
    modeChanges: [...modeChanges],
  });
}

/** Never throws. Mirrors run-uptime.ts's writeRun: an unwritable config dir
 *  costs this one record, nothing more. mkdir first, matching
 *  crash-capture.ts's writeRecord, so a fresh install (configDir not yet
 *  created) does not silently drop the very first write. */
function writeEscalation(filePath: string, record: GpuEscalationRecord): void {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
  } catch {
    return;
  }
  try {
    atomicWriteJson(filePath, record);
  } catch {
    try {
      fs.writeFileSync(filePath, JSON.stringify(record, null, 2) + '\n');
    } catch {
      // Unwritable config dir: give up on this record.
    }
  }
}

/**
 * Record a GPU child-process-gone death. Callers filter to non-`clean-exit`
 * GPU events before calling this (crash-capture.ts already does, for the
 * local crash-record write this complements).
 *
 * Writes on EVERY death (see the module doc). The report threshold lives in
 * `shouldReportEscalation`, not here.
 */
export function recordGpuProcessGone(
  filePath: string,
  reason: string,
  exitCode: number | null | undefined,
  appVersion: string,
  options: GpuHealthOptions = {},
): void {
  const maxCrashes = options.maxCrashes ?? DEFAULT_MAX_CRASHES;
  const decayMs = options.decayMs ?? DEFAULT_DECAY_MS;
  const now = options.now ?? Date.now;
  const nowMs = now();
  const normalizedExitCode = exitCode ?? null;

  decayIfQuiet(nowMs, decayMs);

  crashCount += 1;
  if (firstCrashAt === null) firstCrashAt = nowMs;
  lastCrashAt = nowMs;

  // A throwing getFeatureStatus must not lose the write or escape into the
  // child-process-gone emit (see GpuHealthOptions).
  const featureStatus = readFeatureStatus(options) ?? {};

  const death: GpuDeathRecord = {
    reason,
    exitCode: normalizedExitCode,
    at: new Date(nowMs).toISOString(),
    compositing: featureStatus.gpu_compositing ?? 'unknown',
    webgl: featureStatus.webgl ?? 'unknown',
  };
  if (options.quitBegun === true) death.quitBegun = true;

  // Usage analytics counts GPU FAULTS only. A kill, a session-teardown exit or a
  // death after the quit began is still written to the record below for
  // triage, but ticking it would make every Windows shutdown with the app
  // open read as a GPU death on the dashboard.
  if (isGpuFaultDeath(death)) {
    faultCrashCount += 1;
    trackPhaseOnce('first', reason, normalizedExitCode);
    if (faultCrashCount >= maxCrashes) trackPhaseOnce('latched', reason, normalizedExitCode);
  }

  appendKeepingEnds(deaths, death, MAX_DEATHS);

  persistRecord(filePath, appVersion, featureStatus);
}

/** Every `gpu_compositing` value Chromium reports for GPU compositing starts
 *  with `enabled` (`enabled`, `enabled_on`, `enabled_readback`, ...). */
function isHardwareCompositing(compositing: string): boolean {
  return compositing.startsWith('enabled');
}

/** A value that names software or no compositing. Anything else (a missing or
 *  unrecognized value) is not evidence either way. */
function isDegradedCompositing(compositing: string): boolean {
  return compositing.startsWith('disabled') || compositing.startsWith('unavailable');
}

/** The whole status map, not just `gpu_compositing`: a SOFTWARE_GL rung and
 *  the DISPLAY_COMPOSITOR rung below it both read `disabled_software` there,
 *  and `lastAt` has to reach the second one. */
function featureStatusSignature(featureStatus: Record<string, string>): string {
  return JSON.stringify(Object.keys(featureStatus).sort().map((key) => [key, featureStatus[key]]));
}

function tryReadLinuxProcessSnapshot(options: GpuHealthOptions): LinuxProcessSnapshot | null {
  try {
    return options.readLinuxProcessSnapshot?.() ?? null;
  } catch {
    return null;
  }
}

/**
 * Record Chromium's GPU mode from a `gpu-info-update`. Writes when the run has
 * been seen compositing on the GPU and now is not, or when the status changes
 * again after that. On Linux it also writes when the GPU's zygote is dead,
 * with or without earlier hardware compositing. See the module doc for why
 * this is the one signal a launch-failure ladder leaves. Never throws.
 */
export function recordGpuModeObservation(
  filePath: string,
  appVersion: string,
  options: GpuHealthOptions = {},
): void {
  const featureStatus = readFeatureStatus(options);
  const compositing = featureStatus?.gpu_compositing;
  if (!featureStatus || typeof compositing !== 'string') return;

  if (isHardwareCompositing(compositing)) {
    hardwareCompositingSeen = true;
    lastModeChangeSignature = null;
    return;
  }
  if (!isDegradedCompositing(compositing)) return;

  const linux = tryReadLinuxProcessSnapshot(options);
  if (!hardwareCompositingSeen && linux?.zygote !== 'dead') return;

  const signature = featureStatusSignature(featureStatus);
  if (signature === lastModeChangeSignature) return;
  lastModeChangeSignature = signature;

  const nowMs = (options.now ?? Date.now)();
  if (firstModeChangeAt === null) firstModeChangeAt = nowMs;
  lastModeChangeAt = nowMs;
  const modeChange: GpuModeChangeRecord = {
    at: new Date(nowMs).toISOString(),
    compositing,
    webgl: featureStatus.webgl ?? 'unknown',
  };
  if (linux) modeChange.linux = linux;
  appendKeepingEnds(modeChanges, modeChange, MAX_MODE_CHANGES);

  // No decay here, unlike a death. Deaths from minutes ago may already be on
  // disk as a crash loop the next launch reports, and clearing them because a
  // fallback came later would overwrite that record with a fallback-only one.
  persistRecord(filePath, appVersion, featureStatus);
}

const ZYGOTE_STATES: readonly ZygoteState[] = ['alive', 'dead', 'unknown'];

/** A mode change's `linux` block, or null when absent or not an object. The
 *  zygote state has to be one of the three the probe writes, since a report
 *  that says "dead" on bad data would send a triage the wrong way. */
function normalizeLinuxProcessSnapshot(value: unknown): LinuxProcessSnapshot | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const snapshot = value as Record<string, unknown>;
  const zygote = ZYGOTE_STATES.find((state) => state === snapshot.zygote) ?? 'unknown';
  return {
    zygote,
    schedulingEntities: typeof snapshot.schedulingEntities === 'number' ? snapshot.schedulingEntities : null,
    maxUserProcesses: typeof snapshot.maxUserProcesses === 'string' ? snapshot.maxUserProcesses : null,
  };
}

/** A missing file, a pre-upgrade config dir, or a corrupt record all read as
 *  "nothing pending" - the same stance `run-uptime.ts`'s `readPreviousRun`
 *  takes for the same reasons. `featureStatus`, `deaths` and `modeChanges`
 *  tolerate a missing or wrong-shaped value rather than invalidating the whole
 *  record: they are context, not the fact that matters (a GPU failure
 *  happened, and when). A record written before `deaths` or `modeChanges`
 *  existed reads back with an empty one. */
export function readPendingGpuEscalation(filePath: string): GpuEscalationRecord | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Partial<GpuEscalationRecord> | null;
    if (
      typeof parsed?.reason !== 'string' ||
      typeof parsed?.count !== 'number' ||
      !Number.isFinite(parsed.count) ||
      typeof parsed?.firstAt !== 'string' ||
      typeof parsed?.lastAt !== 'string' ||
      typeof parsed?.appVersion !== 'string'
    ) {
      return null;
    }
    const featureStatus =
      parsed.featureStatus && typeof parsed.featureStatus === 'object' && !Array.isArray(parsed.featureStatus)
        ? (parsed.featureStatus as Record<string, string>)
        : {};
    // Normalized, not just filtered. A predicate that asserts `is
    // GpuDeathRecord` while checking only two of the five fields hands the
    // Sentry context an object the type system swears is complete and which
    // is actually missing `compositing` / `webgl` / `exitCode`. Nothing
    // throws (a missing property reads `undefined` and JSON.stringify drops
    // it), so the only symptom is a triage that silently lost the very
    // sequence this record exists to carry. The two identifying fields still
    // gate an entry in or out; the rest fall back the same way the
    // record-level `exitCode` and `featureStatus` above already do, and
    // 'unknown' is what the writer itself records when a mode is unavailable.
    // Widened back to `unknown` first, deliberately. `parsed` is a
    // `Partial<GpuEscalationRecord>` cast over `JSON.parse`, so the element
    // type already CLAIMS to be a GpuDeathRecord while the bytes on disk
    // promise nothing, and validating against that claim would check the
    // cast rather than the data.
    const rawDeaths: unknown[] = Array.isArray(parsed.deaths) ? (parsed.deaths as unknown[]) : [];
    const deathList: GpuDeathRecord[] = rawDeaths.flatMap((entry): GpuDeathRecord[] => {
      if (!entry || typeof entry !== 'object') return [];
      const death = entry as Record<string, unknown>;
      // The two identifying fields gate an entry in or out. The rest fall
      // back the same way the record-level `exitCode` and `featureStatus`
      // do, and 'unknown' is exactly what the writer records when Chromium
      // reports no value for a mode.
      if (typeof death.reason !== 'string' || typeof death.at !== 'string') return [];
      const normalized: GpuDeathRecord = {
        reason: death.reason,
        exitCode: typeof death.exitCode === 'number' ? death.exitCode : null,
        at: death.at,
        compositing: typeof death.compositing === 'string' ? death.compositing : 'unknown',
        webgl: typeof death.webgl === 'string' ? death.webgl : 'unknown',
      };
      if (death.quitBegun === true) normalized.quitBegun = true;
      return [normalized];
    });
    // Same normalization as `deaths`, for the same reason. `at` is the one
    // identifying field.
    const rawModeChanges: unknown[] = Array.isArray(parsed.modeChanges) ? (parsed.modeChanges as unknown[]) : [];
    const modeChangeList: GpuModeChangeRecord[] = rawModeChanges.flatMap((entry): GpuModeChangeRecord[] => {
      if (!entry || typeof entry !== 'object') return [];
      const modeChange = entry as Record<string, unknown>;
      if (typeof modeChange.at !== 'string') return [];
      const normalized: GpuModeChangeRecord = {
        at: modeChange.at,
        compositing: typeof modeChange.compositing === 'string' ? modeChange.compositing : 'unknown',
        webgl: typeof modeChange.webgl === 'string' ? modeChange.webgl : 'unknown',
      };
      const linux = normalizeLinuxProcessSnapshot(modeChange.linux);
      if (linux) normalized.linux = linux;
      return [normalized];
    });
    return {
      reason: parsed.reason,
      exitCode: typeof parsed.exitCode === 'number' ? parsed.exitCode : null,
      count: parsed.count,
      firstAt: parsed.firstAt,
      lastAt: parsed.lastAt,
      appVersion: parsed.appVersion,
      featureStatus,
      deaths: deathList,
      modeChanges: modeChangeList,
    };
  } catch {
    return null;
  }
}

/**
 * True when this record was written by the run that is asking, rather than by
 * a previous one.
 *
 * This exists because the WRITER is installed at module scope
 * (`installDiagnostics`, index.ts) while the READER runs inside
 * `app.whenReady()` after `createWindow()` and an `await`. A GPU that
 * crash-loops from startup writes a record in that gap, and without this
 * guard the same run reads it, clears it, and reports it - with the async
 * Sentry POST racing the LOG(FATAL) that is about to kill the process. The
 * record is then gone and the next launch finds nothing pending. DESKTOP-18's
 * seven runs each died 8 to 12 seconds in, entirely inside that window.
 *
 * An undateable record counts as a previous run's: reporting one twice is
 * recoverable, losing one is not.
 */
export function isEscalationFromCurrentRun(record: GpuEscalationRecord, processStartIso: string): boolean {
  const lastAt = Date.parse(record.lastAt);
  const processStart = Date.parse(processStartIso);
  if (!Number.isFinite(lastAt) || !Number.isFinite(processStart)) return false;
  return lastAt >= processStart;
}

/** Reasons that name a failure in the GPU process itself. Everything else is
 *  something done TO the process (`killed`: Task Manager, taskkill, a signal)
 *  or a memory event (`oom`, `memory-eviction`), and software rendering fixes
 *  none of those. An allow-list, so a reason a future Electron adds counts
 *  only once someone decides it should. */
const GPU_FAULT_REASONS: ReadonlySet<string> = new Set(['crashed', 'abnormal-exit', 'launch-failed', 'integrity-failure']);

/** Windows exit codes that mean the session or its console was ending, not
 *  that the GPU failed. Records store `exitCode` signed (`-1073741205`), so
 *  the comparison is on the unsigned value. No POSIX exit status reaches this
 *  range, so the set needs no platform guard. */
const GPU_SESSION_TEARDOWN_EXIT_CODES: ReadonlySet<number> = new Set([
  // STATUS_DLL_INIT_FAILED_LOGOFF: Windows refused to start a graphics process
  // because the window station is shutting down. Chromium reports it `crashed`.
  0xc000026b,
  // DBG_TERMINATE_PROCESS: the OS terminated the process as the session ended.
  0x40010004,
  // STATUS_CONTROL_C_EXIT: a console Ctrl+C or console close, which is how
  // children of an `npm start` terminal die.
  0xc000013a,
]);

/** A death that says the GPU process itself failed: an allow-listed reason
 *  AND an exit code outside the session-teardown set, in a run that had not
 *  begun quitting. Never the reason alone, because Chromium reports an
 *  unrecognized exit code as `crashed` (see the module doc's WHICH EXITS
 *  COUNT). A null exit code with a fault reason still counts: nothing says it
 *  was teardown. */
export function isGpuFaultDeath(death: Pick<GpuDeathRecord, 'reason' | 'exitCode' | 'quitBegun'>): boolean {
  if (death.quitBegun === true) return false;
  if (!GPU_FAULT_REASONS.has(death.reason)) return false;
  if (death.exitCode === null) return true;
  return !GPU_SESSION_TEARDOWN_EXIT_CODES.has(death.exitCode >>> 0);
}

/** How close before a fallback a non-fault death has to be to explain it.
 *  Chromium steps down its ladder on the counted failure itself, so the
 *  fallback lands within one GPU launch round trip of the death that caused
 *  it: 1 ms after the third SIGKILL on Linux, and inside the 126 ms the
 *  shutdown incident spanned. Five seconds is slack, not a measurement. */
const FALLBACK_EXPLAINED_BY_DEATH_MS = 5_000;

export interface GpuFaultSummary {
  /** Fault deaths in the record, a lower bound once the middle of `deaths`
   *  has been trimmed. */
  faultCount: number;
  /** Whether a fallback happened with no non-fault death just before it. A
   *  launch-failure ladder (DESKTOP-W) leaves only this. */
  unexplainedFallback: boolean;
  /** The latest fault death or unexplained fallback, or null when the record
   *  holds neither. */
  lastFaultAt: string | null;
  /** The latest FAULT death, or null when there is none. The Sentry report
   *  names this one rather than the record's latest death, which in a crash
   *  loop cut short by a shutdown is a teardown exit. */
  lastFaultDeath: GpuDeathRecord | null;
}

/**
 * The part of a record that counts as GPU failure. A record written before
 * `deaths` existed has only its `count` and times, so it is taken as `count`
 * fault deaths at `lastAt`: a false rescue on a pre-upgrade record is one
 * launch in software, while a missed one is an install that cannot start.
 */
export function summarizeGpuFaults(record: GpuEscalationRecord): GpuFaultSummary {
  let faultCount = 0;
  let lastFaultMs = Number.NEGATIVE_INFINITY;
  const noteFault = (atIso: string): void => {
    const atMs = Date.parse(atIso);
    if (Number.isFinite(atMs) && atMs > lastFaultMs) lastFaultMs = atMs;
  };

  if (record.deaths.length === 0 && record.count > 0) {
    faultCount = record.count;
    noteFault(record.lastAt);
  }
  const nonFaultDeathTimes: number[] = [];
  let lastFaultDeath: GpuDeathRecord | null = null;
  for (const death of record.deaths) {
    if (isGpuFaultDeath(death)) {
      faultCount += 1;
      noteFault(death.at);
      // `deaths` is in order, so the last fault seen is the latest.
      lastFaultDeath = death;
    } else {
      const atMs = Date.parse(death.at);
      if (Number.isFinite(atMs)) nonFaultDeathTimes.push(atMs);
    }
  }

  let unexplainedFallback = false;
  for (const modeChange of record.modeChanges) {
    const atMs = Date.parse(modeChange.at);
    if (!Number.isFinite(atMs)) continue;
    const explained = nonFaultDeathTimes.some(
      (deathMs) => deathMs <= atMs && atMs - deathMs <= FALLBACK_EXPLAINED_BY_DEATH_MS,
    );
    if (explained) continue;
    unexplainedFallback = true;
    noteFault(modeChange.at);
  }

  return {
    faultCount,
    unexplainedFallback,
    lastFaultAt: Number.isFinite(lastFaultMs) ? new Date(lastFaultMs).toISOString() : null,
    lastFaultDeath,
  };
}

/** How close the latest GPU fault has to be to the previous run's last known
 *  sign of life to count as part of how that run ended. One run-uptime
 *  checkpoint interval (60s) plus slack: the checkpoint is the only clock we
 *  have for an abrupt end, so the tolerance has to exceed its granularity. */
const DEATH_NEAR_RUN_END_MS = 90_000;

export interface EscalationReportContext {
  /** `previousRunLaunchProps().lastRunExit` - 'clean' | 'failsafe' | 'abrupt'. */
  previousRunExit: string | null;
  /** The previous run's last `at` checkpoint (run-uptime.ts). Null on a first
   *  run or a pre-upgrade record. */
  lastKnownAliveAt: string | null;
}

/**
 * Whether the previous run DIED of repeated GPU faults, rather than merely
 * having had a GPU exit. This is the one condition that turns graphics
 * acceleration off and tells the user so, and all three parts are required:
 *
 *   1. The run ended `abrupt`. On its own that is far too broad: it means only
 *      that no exit was recorded, which covers a renderer OOM (DESKTOP-16's
 *      shape), a native PTY crash, a task-manager kill, and a power loss.
 *   2. The GPU FAULTED repeatedly: 3+ fault deaths, or a fallback no non-fault
 *      death explains. Chromium's fatal is only reachable after it has fallen
 *      back, which takes three counted failures, so a lone crash cannot have
 *      killed the app. The fallback clause is what catches DESKTOP-W, whose
 *      launch failures leave only the fallback. Kills and session-teardown
 *      exits never count (`isGpuFaultDeath`), which is what keeps a Windows
 *      shutdown from reading as a GPU crash loop.
 *   3. The latest fault sits near the end of that run, so a machine that fell
 *      back at boot and died of something else twenty minutes later is not
 *      blamed on its GPU.
 */
export function gpuEndedPreviousRun(record: GpuEscalationRecord, context: EscalationReportContext): boolean {
  if (context.previousRunExit !== 'abrupt') return false;
  if (!context.lastKnownAliveAt) return false;
  const faults = summarizeGpuFaults(record);
  if (faults.faultCount < DEFAULT_MAX_CRASHES && !faults.unexplainedFallback) return false;
  if (faults.lastFaultAt === null) return false;
  const lastFault = Date.parse(faults.lastFaultAt);
  const lastAlive = Date.parse(context.lastKnownAliveAt);
  if (!Number.isFinite(lastFault) || !Number.isFinite(lastAlive)) return false;
  return lastFault >= lastAlive - DEATH_NEAR_RUN_END_MS;
}

/**
 * Whether a pending record is worth a Sentry issue. Deliberately WIDER than
 * `gpuEndedPreviousRun`: a run that hit the threshold and then exited cleanly
 * means Chromium fell back on its own and survived, which is worth knowing
 * about even though the user needs no recovery and sees nothing.
 *
 * The threshold counts FAULT deaths, not every death, so a session teardown
 * burst files nothing. A fallback-only record on a run that survived is NOT
 * reported either. VMs and broken-GL machines can fall back at every boot, and
 * a report per launch from each of them would be noise that buries the real
 * shape.
 */
export function shouldReportEscalation(
  record: GpuEscalationRecord,
  context: EscalationReportContext,
  options: { maxCrashes?: number } = {},
): boolean {
  if (summarizeGpuFaults(record).faultCount >= (options.maxCrashes ?? DEFAULT_MAX_CRASHES)) return true;
  return gpuEndedPreviousRun(record, context);
}

/** A PCI id in the hex form every lookup table uses, so 0x10de reads as NVIDIA. */
function formatPciId(value: unknown): string {
  return typeof value === 'number' ? `0x${value.toString(16).padStart(4, '0')}` : 'unknown';
}

/** One adapter from `app.getGPUInfo`, on one line. */
function describeGpuDevice(entry: unknown): string {
  const device = (entry ?? {}) as Record<string, unknown>;
  const parts = [`vendor=${formatPciId(device.vendorId)}`, `device=${formatPciId(device.deviceId)}`];
  if (typeof device.driverVersion === 'string') parts.push(`driver=${device.driverVersion}`);
  if (typeof device.driverVendor === 'string') parts.push(`driverVendor=${device.driverVendor}`);
  if (device.active === true) parts.push('active');
  return parts.join(' ');
}

/** One death on one line. See buildGpuProcessContext for why it is a string. */
function describeGpuDeath(death: GpuDeathRecord): string {
  return `${death.reason} code=${death.exitCode ?? 'none'} at=${death.at}`
    + ` compositing=${death.compositing} webgl=${death.webgl}`
    + (death.quitBegun === true ? ' quit=begun' : '');
}

/** One step down the ladder on one line, with the Linux reading when there is
 *  one. That reading is what separates a dead zygote from a fork refused at the
 *  process limit, and a null field stays visible as `unknown`. */
function describeGpuModeChange(modeChange: GpuModeChangeRecord): string {
  const parts = [`at=${modeChange.at}`, `compositing=${modeChange.compositing}`, `webgl=${modeChange.webgl}`];
  const { linux } = modeChange;
  if (linux) {
    parts.push(
      `zygote=${linux.zygote}`,
      `schedulingEntities=${linux.schedulingEntities ?? 'unknown'}`,
      `maxUserProcesses=${linux.maxUserProcesses ?? 'unknown'}`,
    );
  }
  return parts.join(' ');
}

/** What a report knows that the record does not, read on the boot that files it. */
export interface GpuReportFacts {
  /** `app.getGPUFeatureStatus()`, passed through, so this module stays Electron-free. */
  featureStatusOnReport: object;
  previousRunExit: unknown;
  /** The raw `app.getGPUInfo('complete')` result, or null when it failed. */
  gpuInfoOnReport: unknown;
  killedTheLastRun: boolean;
  softwareRenderingEngaged: boolean;
}

/**
 * The `gpu_process` Sentry context (DESKTOP-29).
 *
 * Sentry normalizes contexts to depth 3, and `normalizeDepth` is deliberately
 * left at that default: raising it is global, grows every event, and widens what
 * redact-event-paths.ts walks. So an object inside a list here arrives as
 * "[Object]", and DESKTOP-29 lost its `deaths`, its `modeChanges` and the Linux
 * reading that way. `deaths` and `modeChanges` are one line per entry, the same
 * shape `utility_process.crashes` has always had. Fixed fields only, no paths.
 *
 * `previousRunExit` separates the two shapes seen so far: 'abrupt' means the
 * escalating run ended in a browser-process kill (DESKTOP-W's shape); 'clean' or
 * 'failsafe' means Chromium recovered on its own (DESKTOP-15's).
 *
 * TWO feature-status reads, deliberately not one: `featureStatusAtEscalation` is
 * what Chromium's GPU mode was at the record's latest write, a death or a
 * fallback (captured back then); `featureStatusOnReport` is what it is on THIS
 * boot, which may already differ (a machine that recovers on its own, or one
 * still stuck). Reporting only the live read would claim to describe the failure
 * while actually describing whatever came up afterwards.
 */
export function buildGpuProcessContext(record: GpuEscalationRecord, facts: GpuReportFacts): Record<string, unknown> {
  return {
    reason: record.reason,
    exitCode: record.exitCode,
    count: record.count,
    // The deaths that counted as GPU faults. `count` includes kills and
    // session-teardown exits, which the recovery ignores, so the gap between
    // the two says how much of the record was noise.
    faultDeathCount: summarizeGpuFaults(record).faultCount,
    firstAt: record.firstAt,
    lastAt: record.lastAt,
    escalatedInVersion: record.appVersion,
    featureStatusAtEscalation: record.featureStatus,
    featureStatusOnReport: facts.featureStatusOnReport,
    previousRunExit: facts.previousRunExit,
    // The SEQUENCE, which is the thing a single end-state snapshot could never
    // say: how Chromium walked its fallback ladder. Each entry names the rung
    // its death left behind, so the death that triggered a fallback already
    // reads the lower one. This is what the next occurrence needs for anyone to
    // name a cause.
    deaths: record.deaths.map(describeGpuDeath),
    // Each step down the ladder that Chromium announced, which on a
    // launch-failure ladder is the only trace of the incident. On Linux each
    // step carries whether the GPU's zygote was alive.
    modeChanges: record.modeChanges.map(describeGpuModeChange),
    gpuInfoOnReport: summarizeGpuInfo(facts.gpuInfoOnReport),
    killedTheLastRun: facts.killedTheLastRun,
    softwareRenderingEngaged: facts.softwareRenderingEngaged,
  };
}

/**
 * Cut `app.getGPUInfo('complete')` down to the fields a triage would actually
 * read.
 *
 * Measured on Electron 41: the raw object serializes to about 6.5-7 KB, and it
 * shares the `gpu_process` Sentry context with the `deaths` sequence. If that
 * context is ever truncated, the sequence is what gets lost, and the sequence
 * is the entire reason this record carries per-death detail at all. So the
 * open-ended half is trimmed and the bounded half keeps its room.
 *
 * `glRenderer` is the field that actually names a software fallback in
 * practice ("Microsoft Basic Render Driver" on a Windows run with
 * --disable-gpu). `isSoftwareRendering` came back undefined on that same run,
 * so it is kept only as a cheap extra where a platform does populate it, never
 * relied on.
 *
 * Takes `unknown` so this module stays Electron-free; it only reshapes a plain
 * object and never throws on a shape it does not recognize.
 */
export function summarizeGpuInfo(info: unknown): Record<string, unknown> | null {
  if (!info || typeof info !== 'object') return null;
  const source = info as Record<string, unknown>;
  const auxAttributes = (source.auxAttributes ?? {}) as Record<string, unknown>;
  const devices = Array.isArray(source.gpuDevice) ? source.gpuDevice : [];
  return {
    // The adapters themselves: which one was active, and on what driver. One
    // string, not a list: this sits a level below `deaths`, where depth 3 turns
    // an array of any kind into "[Array]" (see buildGpuProcessContext).
    gpuDevice: devices.slice(0, 4).map(describeGpuDevice).join('; '),
    machineModelName: source.machineModelName,
    machineModelVersion: source.machineModelVersion,
    glRenderer: auxAttributes.glRenderer,
    glVendor: auxAttributes.glVendor,
    glVersion: auxAttributes.glVersion,
    isSoftwareRendering: auxAttributes.isSoftwareRendering,
  };
}

/** Best-effort. Called after a record has been reported, so it fires once
 *  rather than on every subsequent launch. A missing file is not an error.
 *
 *  `onlyIfLastAt` makes this a compare-and-clear: a crash loop can write a
 *  FRESH record between the read and this call, and an unconditional unlink
 *  would take it. Pass the `lastAt` that was actually reported. */
export function clearGpuEscalation(filePath: string, options: { onlyIfLastAt?: string } = {}): void {
  try {
    if (options.onlyIfLastAt !== undefined) {
      const current = readPendingGpuEscalation(filePath);
      if (current && current.lastAt !== options.onlyIfLastAt) return;
    }
    fs.unlinkSync(filePath);
  } catch {
    // Missing, or unwritable: nothing more to do either way.
  }
}

/**
 * `app.getGPUFeatureStatus().webgl` values under which a page gets no WebGL
 * context at all (Sentry DESKTOP-32: terminals retried WebGL every two minutes
 * for a whole run on a Linux whose Chromium found no GPU).
 *
 * Measured on Electron 45.1.0 (docs/platforms/gpu-failures.md): `disabled_off`
 * with a null `getContext('webgl2')`, under xvfb with no GPU (vendor and device
 * 0x0000, the Sentry machines' shape) and under WSLg's blocklisted driver. The
 * other three carry no software fallback either, but were not seen.
 *
 * `unavailable_software` is deliberately NOT here: with
 * `--enable-unsafe-swiftshader` on the same no-GPU machine it reads
 * `unavailable_software` AND the page gets a working WebGL2 context. Our own
 * software mode, which also reads it on Windows, is handled by
 * `GpuGraphicsStatus.softwareRendering` instead.
 *
 * An unlisted or missing value counts as available, so a status nobody has
 * measured keeps the terminal's retry schedule and its report, which carries
 * the status, rather than turning WebGL off. macOS has not been measured.
 */
const WEBGL_UNAVAILABLE_STATUSES: ReadonlySet<string> = new Set([
  'disabled_off',
  'disabled_off_ok',
  'unavailable_off',
  'unavailable_off_ok',
]);

/** The status word sent when the GPU process never reported inside the wait. */
export const WEBGL_STATUS_PENDING = 'pending';

export interface WebglAvailability {
  available: boolean;
  /** The Chromium feature-status word (or `pending` / `unknown`), a fixed
   *  enum never carrying user text, so it is safe as a report context. */
  status: string;
}

/** Electron 45 has no `webgl2` key in the feature status, so `webgl` it is. */
export function resolveWebglAvailability(featureStatus: { webgl?: string }): WebglAvailability {
  const status = typeof featureStatus.webgl === 'string' ? featureStatus.webgl : 'unknown';
  return { available: !WEBGL_UNAVAILABLE_STATUSES.has(status), status };
}

export interface WebglAvailabilityGateOptions {
  /** Registers a listener for Electron's `gpu-info-update`. */
  subscribe(listener: () => void): void;
  getFeatureStatus(): { webgl?: string };
  /** How long `read` waits for the first update before answering `pending`. */
  timeoutMs: number;
}

export interface WebglAvailabilityGate {
  read(): Promise<WebglAvailability>;
}

/**
 * Answers WebGL availability only once the GPU process has reported.
 *
 * Until the first `gpu-info-update`, `getFeatureStatus()` reads a PRELIMINARY
 * `webgl: disabled_off` on every platform measured (Windows with a working
 * GPU, WSLg and xvfb), at `whenReady` and still at the page's first load. The
 * first update carried the settled value in all six runs, `enabled` on a real
 * GPU. An answer read before it would turn WebGL off for every user.
 *
 * So `read` waits for that first update, bounded by `timeoutMs`. On a timeout
 * it answers available with `pending`, which is how terminals behaved before
 * this gate. The flag is sticky, so a renderer reload later in the run reads
 * at once. The status is classified at answer time, not copied at the update,
 * so a later read sees the current value.
 *
 * Subscribe at module scope in main. The GPU process starts after `whenReady`,
 * so a listener registered there cannot miss the first update.
 */
export function createWebglAvailabilityGate(options: WebglAvailabilityGateOptions): WebglAvailabilityGate {
  let gpuReported = false;
  const waiters = new Set<() => void>();
  options.subscribe(() => {
    if (gpuReported) return;
    gpuReported = true;
    for (const wake of waiters) wake();
    waiters.clear();
  });
  return {
    async read(): Promise<WebglAvailability> {
      if (!gpuReported) {
        await new Promise<void>((resolve) => {
          const wake = (): void => {
            clearTimeout(timer);
            resolve();
          };
          const timer = setTimeout(() => {
            waiters.delete(wake);
            resolve();
          }, options.timeoutMs);
          waiters.add(wake);
        });
      }
      if (!gpuReported) return { available: true, status: WEBGL_STATUS_PENDING };
      return resolveWebglAvailability(options.getFeatureStatus());
    },
  };
}

/** The status word sent in software mode, where no GPU process exists to ask. */
export const WEBGL_STATUS_SOFTWARE_RENDERING = 'software-rendering';

export interface GpuGraphicsStatusSources {
  /** This launch's pre-whenReady graphics decision. */
  softwareRendering: boolean;
  gate: WebglAvailabilityGate;
  /** Reads and clears the one-shot recovery notice for this caller. Called
   *  after the wait, in the same tick as the answer. */
  takeNotice(): boolean;
}

/**
 * The `gpuHealth:status` answer. Software mode skips the gate: no GPU process
 * will ever report, `softwareRendering` already decides the terminals, and the
 * recovery notice, which only a software launch carries, should not sit behind
 * a wait. The notice is taken after the wait, so two reads that overlap cannot
 * both take it.
 */
export async function readGpuGraphicsStatus(sources: GpuGraphicsStatusSources): Promise<GpuGraphicsStatus> {
  const webgl: WebglAvailability = sources.softwareRendering
    ? { available: false, status: WEBGL_STATUS_SOFTWARE_RENDERING }
    : await sources.gate.read();
  return {
    softwareRendering: sources.softwareRendering,
    webglAvailable: webgl.available,
    webglFeatureStatus: webgl.status,
    noticePending: sources.takeNotice(),
  };
}
