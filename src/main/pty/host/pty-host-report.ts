/**
 * Main's half of the pty host's handled-failure relay. The host cannot import
 * Sentry (`pty-host-out-of-process.md`), so it sends a fixed code and the error's
 * shape (`handledError`, `host-handled-error.ts`), and this reports it. The
 * in-process fallback emits the same event through the same listener
 * (`SessionManager`), so it reports the same way.
 *
 * Also the heartbeat stall: a host that stops answering freezes every terminal,
 * and the transport only logged it. The transport says how the stall ended and
 * hands over the host's stderr; this redacts it and reads the watchdog's line.
 *
 * Main-only: imports analytics.
 */

import fs from 'node:fs';
import { createChokepointReporter, sendHandledFailure } from '../../analytics/handled-report';
import { atomicWriteJson } from '../../config/board-config/atomic-write';
import { redactEventText } from '../../analytics/redact-event-paths';
import { noteAppNapProcessFailure, runStateTags } from '../../analytics/run-state-tags';
import { DEFAULT_STDERR_TAIL_BYTES, watchdogLine, watchdogLineCount } from '../../utility-process/stderr-tail';
import { APP_NAP_HOST_FAILURE_CODES, fromPtyHostError, type PtyHostEvent } from './protocol';
import { isProcessAppNapState, type ProcessAppNapState } from '../../platform/app-nap-activity';

const hostFailureReporter = createChokepointReporter('pty_host');

/** Report one `handledError` the host relayed. The host sends each code once per run already. */
export function reportPtyHostHandledError(event: Extract<PtyHostEvent, { type: 'handledError' }>): void {
  // The host's App Nap opt-out failed: every event says so, whatever main holds.
  if (APP_NAP_HOST_FAILURE_CODES.has(event.code)) noteAppNapProcessFailure();
  hostFailureReporter.report(fromPtyHostError(event.error), { tags: { code: event.code } });
}

let heartbeatStallReported = false;

/**
 * How a stalled heartbeat ended. `answered`: the host answered late.
 * `host_exited`: it exited before it answered, and a restart followed.
 * `no_answer`: it had not answered when the ping's request budget ran out,
 * and nothing restarted it. `shutdown`: the app quit while it was still
 * waiting, reported by the next launch (`recordPtyHostStallAtQuit`).
 */
export type PtyHostHeartbeatStallOutcome = 'answered' | 'host_exited' | 'no_answer' | 'shutdown';

export interface PtyHostHeartbeatStall {
  /** The threshold the ping passed. */
  unansweredMs: number;
  outcome: PtyHostHeartbeatStallOutcome;
  /** How long after it was sent the ping was answered, or null when it was not. */
  answeredAfterMs: number | null;
  /** How late main's own threshold timer fired. A late timer with no watchdog
   *  line in the host's stderr says main's loop was held, not the host's. */
  timerLateMs: number;
  /** The methods of the other requests waiting on the host, sorted. */
  inFlight: string[];
  /** The host's stderr tail, home-redacted at capture, or '' when there is none. */
  stderrTail: string;
  /** Watchdog lines the tail held when the beat was sent. The tail spans the
   *  host's life, so its newest line can be a hold long before this stall; it
   *  names this stall's step only when the count grew. */
  watchdogLinesBefore: number;
  /** The host's own App Nap activity as it last told main, read when the stall
   *  was seen. The `app_nap_activity` tag is main's, so without this a stall
   *  could not say whether the host held one (Sentry DESKTOP-43 on 0.66.0). */
  hostAppNapActivity: ProcessAppNapState;
}

/**
 * A heartbeat the host did not answer in time: its terminal thread is held, so
 * every terminal is frozen. Once per run, since a stuck host misses every beat.
 * Sent when the stall ends, so it says how (Sentry DESKTOP-43 carried only the
 * threshold), with the host's stderr tail and the step its event-loop watchdog
 * named. The fingerprint stays fixed, so every outcome is one issue. A stall
 * that `isOsSchedulingStall` says was the OS never comes here.
 */
export function reportPtyHostHeartbeatStall(stall: PtyHostHeartbeatStall): void {
  if (heartbeatStallReported) return;
  heartbeatStallReported = true;
  sendHeartbeatStall(stall);
}

function sendHeartbeatStall(stall: PtyHostHeartbeatStall): void {
  const error = new Error('The pty host did not answer a heartbeat');
  error.name = 'PtyHostHeartbeatStallError';
  // Free host stderr, home-redacted at capture only, so it can still hold
  // project roots and worktree slugs (task titles), as restart-policy.ts says.
  const stderrTail = redactEventText(stall.stderrTail);
  // No new line: main's own loop was held, or the host's watchdog never ran.
  const heldStep = watchdogLineCount(stderrTail) > stall.watchdogLinesBefore ? watchdogLine(stderrTail) : null;
  sendHandledFailure(
    'pty_host',
    error,
    { code: 'heartbeat_stall', outcome: stall.outcome },
    {
      // Flat values only: Sentry normalizes contexts to depth 3.
      pty_host: {
        unansweredMs: stall.unansweredMs,
        outcome: stall.outcome,
        answeredAfterMs: stall.answeredAfterMs,
        neverAnswered: stall.answeredAfterMs === null,
        timerLateMs: stall.timerLateMs,
        inFlight: stall.inFlight,
        heldStep,
        hostAppNapActivity: stall.hostAppNapActivity,
      },
      // The shape every utility-process report carries its stderr in.
      utility_process: {
        service: 'kangentic-pty-host',
        stderrTail: stderrTail || '(no stderr captured)',
      },
    },
    ['pty-host', 'heartbeat-stall'],
  );
}

/** What a stalled beat's host wrote while the beat waited, read from its stderr. */
export interface StallStderrFacts {
  /** The host's watchdog wrote an `event loop held` line: its own loop was held. */
  newHeldLines: boolean;
  /** The host's watchdog wrote a `process not scheduled` line: the OS did not run it. */
  newNotScheduledLines: boolean;
}

/**
 * Whether a stall is the OS, not the host: it was answered, the host's own
 * watchdog says the OS did not run it and nothing held its loop, and the app
 * was in a state where macOS may do that (`stallMayBeOsScheduling`).
 *
 * Sentry DESKTOP-43 showed both ways a background Mac gets there. On 0.67.0 the
 * host held its activity, answered after 11.5 s, and its stderr held four
 * `process not scheduled for` 4 to 6 s lines and no held line. On 0.72.0 nothing
 * was running, so neither process held one, and the host answered after 13.7 s
 * with only such lines, of 113 to 444 s. Such a stall is counted here and kept
 * out of Sentry. A recent wake is not enough on its own. A host the OS left
 * unrun writes the line when it runs again, so a stall with no new line reports.
 */
export function isOsSchedulingStall(
  outcome: PtyHostHeartbeatStallOutcome,
  hostAppNapActivity: ProcessAppNapState,
  agentWorking: boolean,
  stderrFacts: StallStderrFacts,
): boolean {
  if (outcome !== 'answered') return false;
  if (stderrFacts.newHeldLines || !stderrFacts.newNotScheduledLines) return false;
  return stallMayBeOsScheduling(hostAppNapActivity, agentWorking);
}

/** A process that holds its App Nap activity, or that holds none and never failed to. Only macOS has either. */
export function isHeldOrNone(state: string): boolean {
  return state === 'held' || state === 'none';
}

/**
 * Whether macOS may have left the host unrun with the app doing nothing wrong:
 * the app is in the background, and main and the host each held their App Nap
 * activity or had no reason to. The activity is all the app can ask of macOS,
 * and it is held only while an agent works, so `none` with nothing running is
 * the design. `none` with an agent working is a hold that should have been on,
 * and that still reports, as do `failed`, `unsupported` and `unreported`.
 *
 * Its own check, not a wider `appMayBeDescheduled`. The browser driver counts
 * only an app that holds its activity, and the retrieval client waits on that
 * one with no limit.
 */
export function stallMayBeOsScheduling(hostAppNapActivity: ProcessAppNapState, agentWorking: boolean): boolean {
  const tags = runStateTags();
  if (tags.app_focused !== 'no') return false;
  if (!isHeldOrNone(hostAppNapActivity) || !isHeldOrNone(tags.app_nap_activity)) return false;
  const bothHeld = hostAppNapActivity === 'held' && tags.app_nap_activity === 'held';
  return bothHeld || !agentWorking;
}

/** The app is in the background and main holds its App Nap activity: when the hidden Mac left processes unrun. */
export function appMayBeDescheduled(): boolean {
  const tags = runStateTags();
  return tags.app_nap_activity === 'held' && tags.app_focused === 'no';
}

let osSchedulingStallCount = 0;

/** Count a stall `isOsSchedulingStall` kept out of Sentry, in the log only. It
 *  leaves the once-per-run latch alone, so a real stall later still reports. */
export function notePtyHostOsSchedulingStall(answeredAfterMs: number | null): void {
  osSchedulingStallCount += 1;
  const answeredAfterSuffix = answeredAfterMs === null ? '' : ` after ${answeredAfterMs} ms`;
  console.info(`[pty-host] answered a heartbeat${answeredAfterSuffix}; the OS did not run it, with the app in the background and every App Nap activity held or no agent working, so it is not reported (${osSchedulingStallCount} this run)`);
}

/** Where a stall the app quit on waits, under the config directory, for the next launch. */
export const PTY_HOST_STALL_AT_QUIT_FILE_NAME = 'pty-host-stall-at-quit.json';

/**
 * Write a stall the app is quitting on. A host that never answers usually ends
 * this way: a person quits a window of frozen terminals. Nothing sent from the
 * quit path lands (`synchronous-shutdown.md`, rule 3), so this follows
 * `abandoned-launches.ts`: one synchronous disk write on the way out, read and
 * reported by the next launch. A person who never opens the app again is not
 * reported, which is the cost of adding no wait to a quit.
 */
export function recordPtyHostStallAtQuit(filePath: string, stall: PtyHostHeartbeatStall): void {
  atomicWriteJson(filePath, stall);
}

/** Longest stderr tail a recorded stall carries back: twice the tail it was cut from. */
const MAX_RECORDED_STDERR_CHARS = 2 * DEFAULT_STDERR_TAIL_BYTES;
const MAX_RECORDED_IN_FLIGHT = 16;
const METHOD_NAME = /^[A-Za-z]{1,40}$/;

function isCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

/** A recorded stall read back, or null for anything else: anything can edit a file on disk. */
function parseRecordedStall(value: unknown): PtyHostHeartbeatStall | null {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.outcome !== 'shutdown' || record.answeredAfterMs !== null) return null;
  if (!isCount(record.unansweredMs) || !isCount(record.timerLateMs) || !isCount(record.watchdogLinesBefore)) return null;
  if (typeof record.stderrTail !== 'string' || !Array.isArray(record.inFlight)) return null;
  const inFlight = record.inFlight.filter((method): method is string => typeof method === 'string' && METHOD_NAME.test(method));
  return {
    unansweredMs: record.unansweredMs,
    outcome: 'shutdown',
    answeredAfterMs: null,
    timerLateMs: record.timerLateMs,
    inFlight: inFlight.slice(0, MAX_RECORDED_IN_FLIGHT),
    stderrTail: record.stderrTail.slice(-MAX_RECORDED_STDERR_CHARS),
    watchdogLinesBefore: record.watchdogLinesBefore,
    // A file 0.66.0 wrote has no such field, and anything can edit a file on disk.
    hostAppNapActivity: isProcessAppNapState(record.hostAppNapActivity) ? record.hostAppNapActivity : 'unreported',
  };
}

/**
 * Report the stall the last run quit on, then delete it. Deleted first, so a
 * report that throws cannot send the same stall on every start. It is the last
 * run's, so this run's once-per-run latch is left alone.
 */
export function reportPtyHostStallFromLastRun(filePath: string): void {
  let contents: string;
  try {
    contents = fs.readFileSync(filePath, 'utf-8');
  } catch {
    // report-ok: no file is the usual start, a last run that quit on no stall.
    return;
  }
  fs.rmSync(filePath, { force: true });
  let parsed: unknown;
  try {
    parsed = JSON.parse(contents);
  } catch {
    // report-ok: a file this app did not write whole holds nothing to report; it is deleted above.
    return;
  }
  const stall = parseRecordedStall(parsed);
  if (stall) sendHeartbeatStall(stall);
}

/** Test-only: forget what this run reported. */
export function resetPtyHostReports(): void {
  hostFailureReporter.reset();
  heartbeatStallReported = false;
  osSchedulingStallCount = 0;
}
