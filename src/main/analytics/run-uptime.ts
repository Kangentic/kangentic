import fs from 'node:fs';
import { atomicWriteJson } from '../config/board-config/atomic-write';
import { isQuitBy, quitByNoted, type QuitBy } from '../quit-cause';

/**
 * Run-duration reporting for the app_launch event.
 *
 * A closing event cannot be delivered from the quit path. Every shutdown entry
 * point runs synchronous cleanup and exits before the SDK's one-POST-per-event
 * request can complete, and .claude/rules/synchronous-shutdown.md forbids
 * holding the quit for a network call, so `app_close` was fired on every quit
 * and landed on none of them. Instead the run's uptime is checkpointed to disk
 * while the app runs and reported on the NEXT launch as properties of
 * app_launch. That is delivery-proof by construction: it survives a hard
 * kill, an OS shutdown, a power loss, and a crash, which are exactly the
 * endings a close event could never report.
 *
 * Why its own file rather than analytics-usage.json (the lifetime flags):
 *
 * - The checkpoint rewrites the file once a minute. A truncate-then-write torn
 *   by a power loss would blank the LIFETIME flags and re-fire every
 *   onboarding_milestone and feature_first_use, so the run record lives in its
 *   own file and is written atomically (tmp + rename).
 * - Every write here is synchronous. The lifetime flags use an async write
 *   chain, which cannot be ordered against the synchronous quit-path write: a
 *   checkpoint already in the thread pool when the user quits would land last
 *   and mislabel a clean quit as abrupt. Sync main-thread writes are strictly
 *   ordered, so the exit write is always the last one. The record is about
 *   120 bytes, well under a millisecond to write.
 *
 * What counts as which exit:
 *
 * - `clean`: performShutdown ran (window close, Cmd+Q, Ctrl+C, SIGTERM, a
 *   closed hosting terminal (SIGHUP), an OS shutdown or log-off that reached
 *   the app, an update install, a restart to change Graphics acceleration).
 * - `failsafe`: performShutdown ran but Electron's teardown hung and the hard
 *   failsafe force-killed the process tree. Before this, that ending was
 *   visible only in the project log.
 * - `abrupt`: no exit was recorded (a crash, a kill, a power loss).
 *
 * Uptime is wall-clock and includes time asleep, as the old app_close
 * durationSeconds did. This module deliberately imports nothing from
 * analytics.ts: it returns properties and index.ts attaches them, so the
 * quit path touches disk only.
 */

/** How often the running uptime is checkpointed. One minute: the report is
 *  bucketed at minute granularity, so a finer cadence buys nothing. */
export const RUN_UPTIME_CHECKPOINT_INTERVAL_MS = 60_000;

export type RunExit = 'clean' | 'failsafe' | 'abrupt';

/** The on-disk shape. `exit` is null until the quit path records one.
 *
 *  `at` is the wall-clock moment of THIS write, so the last one on disk is
 *  the last moment the run was known alive. For a `clean` or `failsafe` exit
 *  that is the exit itself; for an `abrupt` one it is the final checkpoint,
 *  which is the only clock an abrupt ending leaves behind. gpu-health.ts's
 *  gpuEndedPreviousRun (the Sentry report gate and the acceleration recovery)
 *  uses it to tell "the GPU crash-looped as this run ended" from "the GPU
 *  crash-looped forty minutes before something unrelated killed it". */
interface RunRecord {
  uptimeSeconds: number;
  exit: 'clean' | 'failsafe' | null;
  at?: string;
  /** What began the quit (`quit-cause.ts`). Only beside an exit. */
  quitBy?: QuitBy;
}

export interface PreviousRun {
  uptimeSeconds: number;
  exit: RunExit;
  /** Absent on a pre-upgrade record written before `at` existed. */
  lastAliveAt: string | null;
  /** What began the quit. Absent when the run recorded none: an abrupt end, or a build before the
   *  field. For a crash report only (`native_crash.quit_by`), so `previousRunLaunchProps` leaves
   *  it out of the usage event. */
  quitBy?: QuitBy;
}

let runFilePath: string | null = null;
let runStartedAt: number | null = null;
let exitRecorded = false;
let previousRun: PreviousRun | null = null;

/** A previous run is only one whose record carries a finite uptime. A missing
 *  file (first run), a pre-upgrade config dir, or a corrupt record all read as
 *  "no previous run" and app_launch simply omits the properties. */
function readPreviousRun(filePath: string): PreviousRun | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf-8')) as Partial<RunRecord> | null;
    const uptimeSeconds = parsed?.uptimeSeconds;
    if (typeof uptimeSeconds !== 'number' || !Number.isFinite(uptimeSeconds)) return null;
    const exit = parsed?.exit === 'clean' || parsed?.exit === 'failsafe' ? parsed.exit : 'abrupt';
    const lastAliveAt = typeof parsed?.at === 'string' ? parsed.at : null;
    const quitBy = exit !== 'abrupt' && isQuitBy(parsed?.quitBy) ? parsed.quitBy : null;
    return { uptimeSeconds, exit, lastAliveAt, ...(quitBy ? { quitBy } : {}) };
  } catch {
    return null;
  }
}

/** Never throws. The exit write runs inside performShutdown BEFORE the
 *  synchronous cleanup that kills the PTYs, so a throw here (ENOSPC, an AV
 *  refusing the rename) would skip the kill and hang teardown until the hard
 *  failsafe. A run record that cannot be written costs one launch's duration,
 *  nothing more. */
function writeRun(record: RunRecord): void {
  if (!runFilePath) return;
  try {
    atomicWriteJson(runFilePath, record);
  } catch {
    try {
      fs.writeFileSync(runFilePath, JSON.stringify(record, null, 2) + '\n');
    } catch {
      // Unwritable config dir: give up on this run's record.
    }
  }
}

function elapsedSeconds(nowMs: number): number {
  if (runStartedAt === null) return 0;
  return Math.max(0, Math.round((nowMs - runStartedAt) / 1000));
}

/**
 * Read the previous run's record WITHOUT starting this run's.
 *
 * `initRunUptimeTracking` cannot serve this: it runs inside whenReady, and
 * index.ts's graphics decision has to happen at module scope, because
 * app.disableHardwareAcceleration() throws once the app is ready. This
 * is the same pure read, callable earlier, and it touches no module state so
 * the two cannot interfere.
 */
export function peekPreviousRun(filePath: string): PreviousRun | null {
  return readPreviousRun(filePath);
}

/**
 * Read the previous run's record, then start this run's. Called once at
 * startup from index.ts with a path under the global config dir. Sync read
 * and write, matching the other startup config reads.
 */
export function initRunUptimeTracking(filePath: string, startedAtMs: number): void {
  previousRun = readPreviousRun(filePath);
  runFilePath = filePath;
  runStartedAt = startedAtMs;
  exitRecorded = false;
  writeRun({ uptimeSeconds: 0, exit: null, at: new Date(startedAtMs).toISOString() });
}

/**
 * Checkpoint the running uptime. A no-op before init and after an exit has
 * been recorded, so a tick that fires during teardown cannot overwrite the
 * exit record with an open one.
 */
export function checkpointRunUptime(nowMs: number = Date.now()): void {
  if (runStartedAt === null || exitRecorded) return;
  writeRun({ uptimeSeconds: elapsedSeconds(nowMs), exit: null, at: new Date(nowMs).toISOString() });
}

/**
 * Record how this run ended. `clean` is written by performShutdown; `failsafe`
 * by the hard-failsafe timer, which fires after `clean` and overwrites it,
 * since a quit that had to be force-killed did not end cleanly. Synchronous
 * disk write only, never a network call (synchronous-shutdown.md rule 3).
 *
 * It says what began the quit too, which the routes that know note before
 * performShutdown runs. Never call it again to add a fact learned later: `at` on a
 * `clean` record is the moment the quit began, and native-crash-event.ts reads it as that.
 */
export function recordRunExit(kind: 'clean' | 'failsafe', nowMs: number = Date.now()): void {
  if (runStartedAt === null) return;
  exitRecorded = true;
  writeRun({ uptimeSeconds: elapsedSeconds(nowMs), exit: kind, at: new Date(nowMs).toISOString(), quitBy: quitByNoted() });
}

/**
 * The previous run's properties for app_launch, or `{}` on a first run. The
 * raw seconds are kept beside the bucket because Umami aggregates numeric
 * event data (sum, average, min, max), which is what gives a run duration now
 * that no close event lands; the bucket gives the breakdown table.
 */
export function previousRunLaunchProps(): Record<string, string | number> {
  if (!previousRun) return {};
  return {
    lastRunUptimeSeconds: previousRun.uptimeSeconds,
    lastRunUptime: bucketUptimeSeconds(previousRun.uptimeSeconds),
    lastRunExit: previousRun.exit,
  };
}

/**
 * The last moment the PREVIOUS run was known alive, or null on a first run or
 * a record written before `at` existed.
 *
 * Deliberately separate from previousRunLaunchProps: that function's return
 * value is spread straight into an analytics event, and an exact wall-clock
 * timestamp is not a telemetry property. This one is read locally, by
 * gpu-health.ts's report gate.
 */
export function previousRunLastAliveAt(): string | null {
  return previousRun?.lastAliveAt ?? null;
}

/**
 * One local log line naming how the PREVIOUS run ended, e.g.
 * `[startup] previous run: exit=abrupt uptime=4h12m lastAliveAt=<iso>`.
 *
 * Reads the record initRunUptimeTracking took before it started this run's,
 * so it can be called any time after that. Logged by a dev build only
 * (index.ts), to tell a closed terminal from a crash. A crash shows an
 * `abrupt` exit with the last checkpoint time, beside a log with no
 * `[SHUTDOWN]` lines.
 */
export function previousRunLogLine(): string {
  if (!previousRun) return '[startup] previous run: none';
  const lastAliveAt = previousRun.lastAliveAt ?? 'unknown';
  return `[startup] previous run: exit=${previousRun.exit} uptime=${formatUptimeSeconds(previousRun.uptimeSeconds)} lastAliveAt=${lastAliveAt}`;
}

function formatUptimeSeconds(totalSeconds: number): string {
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = Math.floor(totalSeconds % 60);
  if (hours > 0) return `${hours}h${minutes}m`;
  if (minutes > 0) return `${minutes}m${seconds}s`;
  return `${seconds}s`;
}

/** Bucket a run's uptime so the dashboard reads as a distribution. */
export function bucketUptimeSeconds(seconds: number): string {
  if (seconds < 60) return '<1m';
  if (seconds < 5 * 60) return '1-5m';
  if (seconds < 30 * 60) return '5-30m';
  if (seconds < 2 * 3600) return '30m-2h';
  if (seconds < 8 * 3600) return '2-8h';
  return '8h+';
}

/**
 * How long THIS run has been up, in the same buckets, for the `run_uptime` tag
 * every Sentry event carries (`run-state-tags.ts`). `unknown` before
 * `initRunUptimeTracking` has run, which is the stretch before the app is ready.
 * Wall-clock, time asleep included, like the checkpoint.
 */
export function currentRunUptimeBucket(nowMs: number = Date.now()): string {
  if (runStartedAt === null) return 'unknown';
  return bucketUptimeSeconds(elapsedSeconds(nowMs));
}

/** Reset module state between unit tests (vitest shares module instances). */
export function resetRunUptimeForTests(): void {
  runFilePath = null;
  runStartedAt = null;
  exitRecorded = false;
  previousRun = null;
}
