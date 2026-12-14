/**
 * Tells Sentry when the task leftover reap stops working on a machine, once
 * per stage and code per launch. Every reap failure errs toward killing
 * nothing, which is safe and silent: without a report, a platform whose reader
 * stopped loading (a packaging fault) or whose scan stopped listing processes
 * would simply stop cleaning up, and nobody would know.
 *
 * The event carries a fixed message and code, never the failure's own text,
 * which can come from a process scan (`task-process-tag.md`: nothing a reader
 * sees leaves it). The one exception is a reader that would not load: that
 * text is a koffi or dlopen error about this install, and it goes into a
 * context block with paths stripped, so the issue still groups by code. A
 * reap that failed in a scan pass also carries that pass as a `pass` tag,
 * which says whether anything had been signalled. A step whose tool failed
 * also carries how, as a fixed `cause` tag (`ToolFailureCause`). A failure
 * that ran out of time also carries `host_gap`, whether the OS stopped running
 * the pty host while it ran. A failure of the one retry below also carries
 * `retried`. Every report names who reaped as a `caller` tag
 * (`TaskReapCaller`). All of them stay out of the message and the
 * once-per-launch key, so the issue never splits by any of them.
 *
 * A reap that ran out of time in pass `first` signalled nothing, so
 * `settleTaskReapFailure` asks the caller to run it once more, whatever the
 * gap: `lsappinfo` ran out of its 7 s both while the OS did not run the host (a
 * Mac in the background) and while it did (the app in front), and nothing else
 * reaps a Command Terminal's leftovers at the time (Sentry DESKTOP-71). A
 * timeout while the OS did not run the host is no defect of the reap, so it is
 * counted in place of a report.
 *
 * A Command Terminal's reaper runs a reap that did not finish once more a
 * minute later, so its reports wait for that reap (`TaskReapReportHold`): sent
 * with `later_reap: failed` when it fails too, counted when it finishes or
 * never runs.
 *
 * Main-only: the pty host never imports analytics or Sentry
 * (`pty-host-out-of-process.md`), so the host carries the code back in the
 * reap's result and main reports it here.
 */

import { reportHandledError, type ErrorReportContexts } from '../analytics/error-reporting';
import { sanitizeErrorMessage, trackEvent } from '../analytics/analytics';
import { redactPaths } from '../../shared/error-reporting/sentry-breadcrumbs';
import { isShuttingDown } from '../shutdown-state';
import { hostRequestCauseOf } from './host/pty-host-request-errors';
import { settledHostGapSince, type HostSchedulingGap, type HostSchedulingGapMark } from './host/host-scheduling-gap';
import type { ToolFailureCause } from './process-tag/process-scan';
import type { ReapFailureCode, ReapPass } from './process-tag/tagged-reap';

/** Why the request to the pty host failed, when it got no result back. */
export type HostRequestFailure = 'host_timeout' | 'host_exited' | 'host_error';

/**
 * A reap's own codes, plus what main sees itself. `host_timeout`: a running
 * pty host did not answer within the budget, which starts when the request's
 * batch starts. `host_exited`: the host exited before it answered, or was still
 * down. `host_error`: any other rejection of the request. `wsl_error`: the
 * in-distro reap for a WSL shell failed (`wsl-reap.ts`).
 */
export type TaskReapFailure = ReapFailureCode | HostRequestFailure | 'wsl_error';

/** The code for a rejected host request, by the transport's error type and never its message. */
export function hostFailureCodeOf(error: unknown): HostRequestFailure {
  return hostRequestCauseOf(error) ?? 'host_error';
}

/** `reap`: a terminal transition or the startup sweep. `stop`: the user's Stop on one listed process. */
export type TaskReapStage = 'reap' | 'stop';

/**
 * Who ran the reap, sent as a `caller` tag (Sentry DESKTOP-71 could not say).
 * `leftover_list`: the user's Stop on a process the leftover list shows.
 */
export type TaskReapCaller =
  | 'done_move'
  | 'task_cleanup'
  | 'mcp_delete'
  | 'project_delete'
  | 'startup_sweep'
  | 'command_terminal'
  | 'lost_command_terminal'
  | 'leftover_list';

/**
 * A report a hold may keep back, with everything `reportTaskReapFailure` sends
 * apart from `later_reap`. Only `stage` and `code` are in the once-per-launch key.
 */
export interface HeldTaskReapReport {
  stage: TaskReapStage;
  code: TaskReapFailure;
  caller: TaskReapCaller;
  /** The reader's load error, sent only for `reader_load`. */
  loadError?: string | null;
  pass?: ReapPass | null;
  cause?: ToolFailureCause | null;
  hostGap?: HostSchedulingGap | null;
  retried?: boolean;
}

/** One report. `laterReap`: the caller's later reap failed too (`TaskReapReportHold`). */
export interface TaskReapReport extends HeldTaskReapReport {
  laterReap?: 'failed' | null;
}

const reported = new Set<string>();
/** Stage and code pairs counted this run because the OS did not run the pty host (`countTaskReapHostNotScheduled`). */
const countedHostNotScheduled = new Set<string>();
/** Stage, code and outcome triples counted this run because a later reap settled them (`TaskReapReportHold`). */
const countedBehindLaterReap = new Set<string>();

export function reportTaskReapFailure(report: TaskReapReport): void {
  const { stage, code, loadError, pass, cause, hostGap, retried, caller, laterReap } = report;
  const key = `${stage}:${code}`;
  if (reported.has(key)) return;
  reported.add(key);
  const contexts: ErrorReportContexts = code === 'reader_load' && loadError
    // redactPaths first: sanitizeErrorMessage stops a path at its first space,
    // which leaves the rest of a profile folder like `C:\Users\First Last\...`.
    ? { task_reap: { loadError: sanitizeErrorMessage(redactPaths(loadError)) } }
    : {};
  const tags: Record<string, string> = { source: 'task_reap', stage, code };
  if (pass) tags.pass = pass;
  if (cause) tags.cause = cause;
  if (hostGap) tags.host_gap = hostGap;
  if (retried) tags.retried = 'yes';
  tags.caller = caller;
  if (laterReap) tags.later_reap = laterReap;
  // Fingerprinted: the stack differs per caller (a Done move, the startup sweep, a Stop),
  // which split one cause into several issues. The stage in it keeps a reap's warning out of
  // a Stop's issue.
  reportHandledError(
    new Error(`Task leftover ${stage} failed: ${code}`),
    tags,
    contexts,
    ['task-reap', stage, code],
    // report-warning: a reap is background cleanup after a transition; only a Stop shows the user `failed`.
    stage === 'stop' ? 'error' : 'warning',
  );
}

/**
 * Count a reap or Stop that ran out of time while the OS did not run the pty
 * host, in place of its report. Logged each time, sent to usage analytics once
 * per stage and code per run, and it spends no report, so a failure with no gap
 * later in the run still reports.
 *
 * Known cost: on a Mac hidden for hours, almost any window of several seconds
 * holds one such line, so `yes` says the host was not run at some point while
 * the reap waited, not that this is what ran out its time. A tool that hangs
 * while the host runs, on that machine, is counted here and not reported. The
 * watchdog runs on every OS, so a Windows or Linux machine that slept or was
 * throttled mid-reap is counted the same way; `platform` says which.
 */
export function countTaskReapHostNotScheduled(stage: TaskReapStage, code: TaskReapFailure): void {
  console.warn(`[TASK-REAP] ${stage} ran out of time (${code}) while the OS did not run the pty host, so nothing is reported.`);
  const key = `${stage}:${code}`;
  if (countedHostNotScheduled.has(key)) return;
  countedHostNotScheduled.add(key);
  trackEvent('app_error', {
    source: 'task_reap',
    message: 'A task leftover reap ran out of time while the OS did not run the pty host',
    reason: 'reap_tool_timeout_host_not_scheduled',
    stage,
    code,
    platform: process.platform,
  });
}

/**
 * How a caller's later reap went. `failed`: it failed too. `done`: it finished.
 * `skipped`: it never ran, because a terminal runs under the tag again.
 * `none_due`: the first reap finished, so no later reap was scheduled.
 */
export type LaterReapOutcome = 'failed' | 'done' | 'skipped' | 'none_due';

/**
 * Holds a reap's failure reports until the same caller's later reap settles
 * them (Sentry DESKTOP-71). A Command Terminal is reaped once more a minute
 * after a reap that did not finish, and a failure that later reap fixes broke
 * nothing, so reporting it at the first failure filed a cleanup that worked as a
 * defect. A held report goes out once, with `later_reap: failed`, when the later
 * reap fails too; it is counted, not reported, when the later reap finished or
 * never ran. A quit drops what is held. A report that arrives after the
 * outcome (a late host answer) is settled by it at once. Holding spends no
 * report key, so another caller's failure of the same code still reports.
 */
export class TaskReapReportHold {
  private outcome: LaterReapOutcome | null = null;
  private readonly held: HeldTaskReapReport[] = [];

  hold(report: HeldTaskReapReport): void {
    if (this.outcome === null) this.held.push(report);
    else settleHeldReport(report, this.outcome);
  }

  /** The first call wins; a later one changes nothing. */
  settle(outcome: LaterReapOutcome): void {
    if (this.outcome !== null) return;
    this.outcome = outcome;
    for (const report of this.held.splice(0)) settleHeldReport(report, outcome);
  }
}

function settleHeldReport(report: HeldTaskReapReport, outcome: LaterReapOutcome): void {
  if (outcome === 'failed') reportTaskReapFailure({ ...report, laterReap: 'failed' });
  else if (outcome === 'none_due') reportTaskReapFailure(report);
  else countTaskReapFailureBehindLaterReap(report, outcome);
}

/**
 * How a Command Terminal reaper settles its hold once a reap ends: the later
 * reap's outcome, `none_due` when the first reap finished, or `reap_later` when
 * the first one did not and the later reap is due. Both reapers read it, so they
 * settle alike; whether the later reap may still run is each caller's own check.
 */
export function holdOutcomeAfterReap(attempt: 'first' | 'later', finished: boolean): LaterReapOutcome | 'reap_later' {
  if (attempt === 'later') return finished ? 'done' : 'failed';
  return finished ? 'none_due' : 'reap_later';
}

/**
 * Count a held failure the later reap settled without a report: logged each
 * time, sent to usage analytics once per stage, code and outcome per run.
 */
function countTaskReapFailureBehindLaterReap(report: HeldTaskReapReport, outcome: 'done' | 'skipped'): void {
  console.log(`[TASK-REAP] a ${report.stage} that failed (${report.code}) is not reported: the later reap ${outcome === 'done' ? 'finished' : 'did not run'}`);
  const key = `${report.stage}:${report.code}:${outcome}`;
  if (countedBehindLaterReap.has(key)) return;
  countedBehindLaterReap.add(key);
  const event: Record<string, string> = {
    source: 'task_reap',
    message: outcome === 'done'
      ? 'A task leftover reap failed and the later reap finished'
      : 'A task leftover reap failed and the later reap did not run',
    reason: outcome === 'done' ? 'reap_failed_later_reap_done' : 'reap_failed_later_reap_skipped',
    stage: report.stage,
    code: report.code,
    platform: process.platform,
  };
  if (report.caller) event.caller = report.caller;
  trackEvent('app_error', event);
}

/** Send a report, or keep it in `hold` when the caller has one. */
export function reportOrHoldTaskReapFailure(report: HeldTaskReapReport, hold: TaskReapReportHold | null | undefined): void {
  if (hold) hold.hold(report);
  else reportTaskReapFailure(report);
}

/** One failed reap or Stop, as main settles it. */
export interface TaskReapFailureToSettle {
  stage: TaskReapStage;
  code: TaskReapFailure;
  caller: TaskReapCaller;
  /** The caller reaps again later, and the report waits for that reap (`TaskReapReportHold`). */
  hold?: TaskReapReportHold | null;
  /** The reader's load error, sent only for `reader_load`. */
  loadError?: string | null;
  pass?: ReapPass | null;
  cause?: ToolFailureCause | null;
  /** Taken when the request went out (`hostSchedulingGap.mark()`). */
  hostGapMark: HostSchedulingGapMark;
  /** The caller can run the reap again once: no retry ran yet in its chain. */
  mayRetry: boolean;
  /** This failure is the retry's own, sent as a `retried` tag. */
  retried?: boolean;
}

/**
 * What became of a failure. `retry`: the caller runs the reap once more, and
 * nothing was sent. `counted`: `countTaskReapHostNotScheduled`. `reported`: the
 * report went out, its key was already spent this run, or the caller's hold
 * keeps it for the later reap.
 */
export type TaskReapFailureSettlement = 'retry' | 'counted' | 'reported';

/** A failure that ran out of time: a tool's own timeout, or the host's answer past its budget. */
function ranOutOfTime(failure: TaskReapFailureToSettle): boolean {
  return failure.cause === 'timeout' || failure.code === 'host_timeout';
}

/**
 * Whether a failure is worth waiting on before the caller goes on: only one
 * that settles as a retry. Every other settle can run behind the caller. A
 * subset of `ranOutOfTime`: a `host_timeout` carries no cause or pass, so it
 * never qualifies.
 */
export function mayAskForRetry(failure: TaskReapFailureToSettle): boolean {
  return failure.mayRetry && failure.stage === 'reap' && failure.pass === 'first' && failure.cause === 'timeout';
}

/**
 * Report, count, or ask for a retry of a failed reap or Stop.
 *
 * - A timeout in pass `first` of a reap with no retry run yet: nothing was
 *   signalled, so the caller runs the reap once more as a new host request,
 *   whatever the gap, and nothing is sent. Decided before the gap is read,
 *   whose settle would only hold the caller's task lock longer.
 * - Any other failure that ran out of time settles the host's scheduling gap
 *   (`settledHostGapSince`): `yes` is counted, not reported; `no` or `unknown`
 *   is reported, with `host_gap`. A `host_timeout` never retries, since the
 *   host still runs that reap and its late answer still arrives.
 *
 * Any other failure reports at once. Never rejects.
 */
export async function settleTaskReapFailure(failure: TaskReapFailureToSettle): Promise<TaskReapFailureSettlement> {
  const { stage, code } = failure;
  const loadError = failure.loadError ?? null;
  const pass = failure.pass ?? null;
  const cause = failure.cause ?? null;
  const retried = failure.retried === true;
  const caller = failure.caller;
  if (!ranOutOfTime(failure)) {
    reportOrHoldTaskReapFailure({ stage, code, loadError, pass, cause, retried, caller }, failure.hold);
    return 'reported';
  }
  if (mayAskForRetry(failure) && !isShuttingDown()) return 'retry';
  const hostGap = await settledHostGapSince(failure.hostGapMark);
  if (hostGap === 'yes') {
    countTaskReapHostNotScheduled(stage, code);
    return 'counted';
  }
  reportOrHoldTaskReapFailure({ stage, code, loadError, pass, cause, hostGap, retried, caller }, failure.hold);
  return 'reported';
}

/** Forget what this launch reported and counted. Tests only. */
export function resetTaskReapFailureReports(): void {
  reported.clear();
  countedHostNotScheduled.clear();
  countedBehindLaterReap.clear();
}
