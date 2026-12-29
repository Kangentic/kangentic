/**
 * The shared parts of every handled-error report main sends: the path-free copy,
 * the dedupe mark, the one predicate that says which failures are not defects, and
 * the latched reporter each dispatcher chokepoint uses.
 *
 * An error's message is never sent. In this codebase it holds paths, branch names,
 * task and workflow titles, org and repo names and search queries, so every report
 * goes out as `Handled <source> failure: <ErrorName>` with the original frames.
 * Grouping is Sentry's default (source-mapped in-app frames), except for an
 * environment failure (an errno or a SQLite code), which groups on
 * `['handled-env', name, code]` so one cause on many call paths is one issue.
 * A `warning` adds a `warning` word to either default (`fingerprintOf`).
 *
 * This module imports only `reportHandledError` from `error-reporting.ts`, so a unit
 * test that mocks that one export can load any reporter built on it. The pty host,
 * retrieval, dictation and spawn workers never import it: they relay a fixed code to
 * main, which reports (`.claude/rules/error-reporting.md`).
 */

import { reportHandledError, type ErrorReportContexts, type HandledReportLevel } from './error-reporting';
import { isShuttingDown } from '../shutdown-state';
import { isAbortError } from '../shared/abort-utils';
import { isUserConfigurationError } from '../../shared/error-reporting/user-configuration-error';
import { errnoTagOf, errorCodeOf, errorNameOf, framesOf, isRuntimeDefect, pathFreeCopy, syscallOf } from '../../shared/error-reporting/handled-error-copy';
import type { GitStderrKind } from '../git/git-command-error';
import type { PasteFailureFacts, PasteOutputBucket, PasteSubmitError } from '../pty/paste-engine';

export { errorCodeOf, errorNameOf, pathFreeCopy, syscallOf } from '../../shared/error-reporting/handled-error-copy';

/**
 * True for a failure that is ours or the machine's: a runtime defect (`TypeError`,
 * `RangeError`, `ReferenceError`) or one that carries an errno or a SQLite code.
 *
 * For a catch whose common failure is another program's own outcome carried as a plain
 * `Error`: an agent CLI that exited, timed out, was not signed in or hit its rate limit, an
 * adapter's reader that found nothing it could use. A reporter cannot tell that from a defect
 * by class, and filing it would open an issue for a user's sign-in. Such a site reports only
 * what passes this.
 */
export function isDefectOrEnvironmentFailure(error: unknown): boolean {
  return isRuntimeDefect(error) || errorCodeOf(error) !== undefined;
}

/** The most distinct keys one chokepoint reports in a run. */
export const DEFAULT_CHOKEPOINT_KEY_CAP = 25;

/**
 * Error classes thrown by design: refusals meant for the caller, the user's own
 * environment, and failures a caller already handles. Matched by `name`, which each
 * class sets explicitly (the main bundle is minified, so a class that leaves `name`
 * unset reads as `Error`). `handled-report.test.ts` constructs each one and pins it.
 * Matching by name keeps this module's import graph free of every subsystem it names.
 */
export const EXPECTED_FAILURE_NAMES: ReadonlySet<string> = new Set([
  // Refusals
  'WorkflowRequestError',
  'StaleWorkflowRevisionError',
  'CommandTerminalStartError',
  'CommandTerminalSlotTakenError',
  'AgentCwdMissingError',
  'AgentCommandTooLongError',
  // A check turn on an account that gave no answer: a timeout or no network (task #1278)
  'PlanCheckError',
  // Automation outcomes the adapter classified
  'AutomationRetryableError',
  'AutomationPermanentError',
  'AutomationTimeoutError',
  // The tracker and PR clients
  'GhUnavailableError',
  'GhTransientError',
  'AzUnavailableError',
  'AzTransientError',
  'AsanaError',
  'LinearError',
  'TrelloError',
  // Atlassian, kangentic.com or the network did not answer a Jira sign-in renewal
  'JiraRefreshUnavailableError',
  'PRResolverUnavailableError',
  'PRResolverTransientError',
  // The SSH link and remote git
  'HostUnreachableError',
  // A request the host never answered: its wait ran out behind a dropped link, or the link stopped
  'HostRequestUnansweredError',
  'UnsupportedOnHostError',
  'RemoteGitUnavailableError',
  'HostTransferError',
  // A mobile relay dial that never opened: the network or the relay, which the client cannot tell apart
  'RelayDialError',
  // Workers that are down
  'RetrievalUnavailableError',
  'HostUnavailableError',
  'PtyHostTimeoutError',
  'PtyHostExitedError',
  'ModelLoadError',
  'ModelDownloadError',
  // A model file the host or the network did not serve: a timeout, or a 408, 429 or 5xx answer
  'ModelDownloadUnavailableError',
  // The Browser pane driver
  'GuestBusyError',
  'KeyboardFocusNotInGuestError',
  'PageNotAnsweringError',
  'NavigationRefusedByPageError',
  // An abort that is not a DOMException (Node's `AbortError` from `fs`, `fetch`)
  'AbortError',
]);

/** Network and stream errnos: the user's connection or a peer that went away. */
export const NETWORK_ERRNOS: ReadonlySet<string> = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENETUNREACH',
  'ENETDOWN',
  'EHOSTUNREACH',
  'EHOSTDOWN',
  'EADDRNOTAVAIL',
  'ENETRESET',
  'ESHUTDOWN',
  'EPROTO',
  'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_SOCKET',
  'UND_ERR_HEADERS_TIMEOUT',
  'UND_ERR_BODY_TIMEOUT',
  'CERT_HAS_EXPIRED',
  'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
  'SELF_SIGNED_CERT_IN_CHAIN',
]);

/**
 * Chromium's codes for the user's connection, their proxy, or the server's side of it, as
 * Electron's `net.fetch` gives them (`CHROMIUM_NET_ERROR`). A list and not every
 * `net::ERR_*`: `ERR_UNSAFE_PORT` and `ERR_INVALID_URL` arrive in the same shape and are our
 * defects, so a code this list does not know still reports.
 */
const CHROMIUM_NETWORK_CODES: ReadonlySet<string> = new Set([
  'ERR_NETWORK_CHANGED',
  'ERR_NETWORK_IO_SUSPENDED',
  'ERR_NETWORK_ACCESS_DENIED',
  'ERR_INTERNET_DISCONNECTED',
  'ERR_ADDRESS_UNREACHABLE',
  'ERR_NAME_NOT_RESOLVED',
  'ERR_NAME_RESOLUTION_FAILED',
  'ERR_DNS_TIMED_OUT',
  'ERR_DNS_SERVER_FAILURE',
  'ERR_DNS_REFUSED',
  'ERR_DNS_MALFORMED_RESPONSE',
  'ERR_TIMED_OUT',
  'ERR_CONNECTION_TIMED_OUT',
  'ERR_CONNECTION_CLOSED',
  'ERR_CONNECTION_RESET',
  'ERR_CONNECTION_REFUSED',
  'ERR_CONNECTION_ABORTED',
  'ERR_CONNECTION_FAILED',
  'ERR_SOCKET_NOT_CONNECTED',
  'ERR_EMPTY_RESPONSE',
  'ERR_INCOMPLETE_CHUNKED_ENCODING',
  'ERR_CONTENT_LENGTH_MISMATCH',
  'ERR_HTTP2_PING_FAILED',
  'ERR_HTTP2_PROTOCOL_ERROR',
  'ERR_QUIC_PROTOCOL_ERROR',
  'ERR_QUIC_HANDSHAKE_FAILED',
  'ERR_TUNNEL_CONNECTION_FAILED',
  'ERR_PROXY_CONNECTION_FAILED',
  'ERR_PROXY_AUTH_UNSUPPORTED',
  'ERR_PROXY_AUTH_REQUESTED',
  'ERR_PROXY_CERTIFICATE_INVALID',
  'ERR_MANDATORY_PROXY_CONFIGURATION_FAILED',
  'ERR_SOCKS_CONNECTION_FAILED',
  'ERR_SOCKS_CONNECTION_HOST_UNREACHABLE',
  'ERR_SSL_PROTOCOL_ERROR',
  'ERR_SSL_VERSION_OR_CIPHER_MISMATCH',
  'ERR_CERT_COMMON_NAME_INVALID',
  'ERR_CERT_DATE_INVALID',
  'ERR_CERT_AUTHORITY_INVALID',
  'ERR_CERT_REVOKED',
  'ERR_CERT_INVALID',
]);

/**
 * What `net.fetch` rejects with: a plain `Error` whose whole message is the code, with no
 * `code` and no `cause` (measured on Electron 45.7.0, Sentry DESKTOP-26).
 * `isTransientUpdaterError` in `updater.ts` matches any `net::ERR_` anywhere in a message
 * and stays its own rule: electron-updater puts the code inside longer text, and that match
 * decides a usage count.
 */
const CHROMIUM_NET_ERROR = /^net::(ERR_[A-Z0-9_]+)$/;

const reportedErrors = new WeakSet<object>();

/**
 * Errors whose report was handed to Sentry: sent now, or a latched repeat of a
 * key that was sent earlier this run. A subset of `reportedErrors`, which also
 * holds errors marked while error reporting was off or a send was skipped. A
 * failure toast says the issue was reported only for these (`ipc-handler-report.ts`).
 */
const sentErrors = new WeakSet<object>();

/** True when `error`, or the error it wraps (`cause`, one level), is in `marks`. */
function inSetOrCause(marks: WeakSet<object>, error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  if (marks.has(error)) return true;
  const cause = (error as { cause?: unknown }).cause;
  return cause !== null && typeof cause === 'object' && marks.has(cause);
}

function markSent(error: unknown): void {
  if (error !== null && typeof error === 'object') sentErrors.add(error);
}

/**
 * True when `error`, or the error it wraps (`cause`, one level), had its report
 * handed to Sentry in this run, by this send or by an earlier send of the same
 * failure key.
 */
export function wasSentToErrorReporting(error: unknown): boolean {
  return inSetOrCause(sentErrors, error);
}

/**
 * Mark `error` (the ORIGINAL, never the copy a reporter sends) as reported, so a
 * chokepoint further up the stack skips it. Every reporter calls this. Both
 * `reportedErrors` and `sentErrors` hold originals, because a rethrown original
 * is what a later chokepoint sees, never the copy that went out.
 */
export function markReported(error: unknown): void {
  if (error !== null && typeof error === 'object') reportedErrors.add(error);
}

/**
 * True when `error`, or the error it wraps (`cause`, one level), was marked. A
 * wrapper (`wrapWorktreeSetupError`) is rethrown past a reporter that marked the
 * cause it was handed, so the wrapper alone would look unreported.
 */
export function isReported(error: unknown): boolean {
  return inSetOrCause(reportedErrors, error);
}

/** A short lowercase word, so nothing but a fixed cause can ride the tag. */
const GIT_CAUSE = /^[a-z_]{1,40}$/;

/**
 * What a failed git command refused on (`GitCommandError.gitCause`), on the
 * error or one level down its `cause`, where a wrapper such as
 * `wrapWorktreeSetupError` leaves it. Read by shape, so this module imports no
 * git code. git's own text never leaves: Sentry DESKTOP-4A was a `git:diffFiles`
 * failure that could not say why.
 */
export function gitCauseOf(error: unknown): string | undefined {
  const wrapped = (error as { cause?: unknown } | null | undefined)?.cause;
  for (const candidate of [error, wrapped]) {
    const gitCause = (candidate as { gitCause?: unknown } | null | undefined)?.gitCause;
    if (typeof gitCause === 'string' && GIT_CAUSE.test(gitCause)) return gitCause;
  }
  return undefined;
}

/**
 * The OS's reason on git's own lines (`GitCommandError.osReason`), on the error or one
 * level down its `cause`, read by shape like `gitCauseOf` and only beside a git cause, so
 * another class's field of that name never rides the tag. `other` is sent too, as the launch
 * report sends it: it says git named no reason this knows.
 */
export function gitOsReasonOf(error: unknown): string | undefined {
  for (const candidate of errorAndCause(error)) {
    const { gitCause, osReason } = (candidate ?? {}) as { gitCause?: unknown; osReason?: unknown };
    if (typeof gitCause !== 'string' || !GIT_CAUSE.test(gitCause)) continue;
    if (typeof osReason === 'string' && GIT_CAUSE.test(osReason)) return osReason;
  }
  return undefined;
}

/**
 * Every word `GitStderrKind` can take, so none of git's text can ride the tag. A `Record`, so a word
 * added to that type and missing here fails the typecheck. The import is of the type alone.
 */
const GIT_STDERR_KINDS: Record<GitStderrKind, true> = { empty: true, fatal_line: true, error_line: true, other_text: true };

/**
 * What kind of text a failed git command left on stderr (`GitCommandError.stderrKind`), on
 * the error or one level down its `cause`, read by shape like `gitCauseOf`. It tells a
 * refusal git worded and this app does not know from one with nothing to read, which
 * `git_cause: other` could not (Sentry DESKTOP-8P).
 */
export function gitStderrKindOf(error: unknown): string | undefined {
  for (const candidate of errorAndCause(error)) {
    const stderrKind = (candidate as { stderrKind?: unknown } | null | undefined)?.stderrKind;
    if (typeof stderrKind === 'string' && Object.hasOwn(GIT_STDERR_KINDS, stderrKind)) return stderrKind;
  }
  return undefined;
}

/** A git subcommand's shape (`merge-base`, `for-each-ref`), so nothing but a fixed word can ride the tag. */
const GIT_SUBCOMMAND = /^[a-z][a-z-]{0,30}$/;

/**
 * Which git command failed (`GitCommandError.gitSubcommand`), on the error or one
 * level down its `cause`, read by shape like `gitCauseOf`. A churn read runs
 * several, and Sentry DESKTOP-5N could not say which one refused.
 */
export function gitSubcommandOf(error: unknown): string | undefined {
  const wrapped = (error as { cause?: unknown } | null | undefined)?.cause;
  for (const candidate of [error, wrapped]) {
    const subcommand = (candidate as { gitSubcommand?: unknown } | null | undefined)?.gitSubcommand;
    if (typeof subcommand === 'string' && GIT_SUBCOMMAND.test(subcommand)) return subcommand;
  }
  return undefined;
}

/** The words `GitBinaryKind` (`git/git-detector.ts`) can take, so no path can ride the tag. */
const GIT_BINARY = /^(?:exe|script_shim|other)$/;

/**
 * What PATH offered as `git` when a git run could not start (`gitBinary`, set by
 * `runGitCommand`), on the error or one level down its `cause`, read by shape like
 * `gitCauseOf`. The extension's kind only, never the path. Sentry DESKTOP-5S could
 * not tell a git missing from PATH from one only a script shim reaches.
 */
export function gitBinaryOf(error: unknown): string | undefined {
  const wrapped = (error as { cause?: unknown } | null | undefined)?.cause;
  for (const candidate of [error, wrapped]) {
    const gitBinary = (candidate as { gitBinary?: unknown } | null | undefined)?.gitBinary;
    if (typeof gitBinary === 'string' && GIT_BINARY.test(gitBinary)) return gitBinary;
  }
  return undefined;
}

/**
 * An Azure DevOps server code, or `none`. The shape of `AZ_SERVER_CODE_PATTERN`
 * in `boards/adapters/azure-devops/client.ts`, anchored and without its global
 * flag, kept here so this module imports no board code.
 */
const AZ_SERVER_CODE = /^(?:(?:TF|VS)\d{5,6}|none)$/;

/**
 * The Azure DevOps server code that refused an az import call or a work item
 * title read (`azServerCode`, set in `azure-devops/client.ts`), or `none` when az's
 * answer carried no code, on the error or one level down its `cause`. Only the
 * code leaves: az's stderr quotes the user's query and project. Sentry DESKTOP-47
 * came back with a refusal it could not name.
 */
export function azServerCodeOf(error: unknown): string | undefined {
  const wrapped = (error as { cause?: unknown } | null | undefined)?.cause;
  for (const candidate of [error, wrapped]) {
    const azServerCode = (candidate as { azServerCode?: unknown } | null | undefined)?.azServerCode;
    if (typeof azServerCode === 'string' && AZ_SERVER_CODE.test(azServerCode)) return azServerCode;
  }
  return undefined;
}

/** `error`, then the error it wraps (`cause`, one level), where a wrapper leaves the detail. */
function errorAndCause(error: unknown): unknown[] {
  const wrapped = (error as { cause?: unknown } | null | undefined)?.cause;
  return wrapped === undefined || wrapped === null ? [error] : [error, wrapped];
}

/** A signal name (`SIGKILL`), so nothing else can ride the tag. */
const SIGNAL_NAME = /^SIG[A-Z0-9]{2,10}$/;

/**
 * How a child process ended, read by shape from the error or the one it wraps:
 * `spawnWithAbort`'s `exitCode`, `signal` and `timedOut`
 * (`src/main/git/spawn-with-abort.ts`), and Node's `execFile` rejection, whose
 * `code` is the exit code as a number. Node always sets `killed` beside it, which
 * is what tells that `code` from another class's numeric one (a `DOMException`'s).
 * A failed git, gh, az, CLI or script call throws a plain `Error` whose text is
 * withheld, so without these a report could not tell an exit from a kill from a
 * timeout (Sentry DESKTOP-3D). Only an integer, a signal name and a boolean leave.
 */
export function processExitTagsOf(error: unknown): Record<string, string> {
  const tags: Record<string, string> = {};
  for (const candidate of errorAndCause(error)) {
    if (candidate === null || typeof candidate !== 'object') continue;
    const fields = candidate as { exitCode?: unknown; code?: unknown; signal?: unknown; timedOut?: unknown };
    const nodeExitCode = 'killed' in candidate ? fields.code : undefined;
    const exitCode = typeof fields.exitCode === 'number' ? fields.exitCode : nodeExitCode;
    if (tags.exit_code === undefined && typeof exitCode === 'number' && Number.isSafeInteger(exitCode)) {
      tags.exit_code = String(exitCode);
    }
    if (tags.exit_signal === undefined && typeof fields.signal === 'string' && SIGNAL_NAME.test(fields.signal)) {
      tags.exit_signal = fields.signal;
    }
    if (tags.timed_out === undefined && typeof fields.timedOut === 'boolean') {
      tags.timed_out = String(fields.timedOut);
    }
  }
  return tags;
}

/**
 * What a wrapper wraps: the class name and the errno of its `cause`, one level.
 * A wrapper reads `Error` and carries no code of its own, so a report of one said
 * nothing about the `SqliteError` or `ENOSPC` underneath.
 */
export function causeTagsOf(error: unknown): Record<string, string> {
  const wrapped = (error as { cause?: unknown } | null | undefined)?.cause;
  if (wrapped === undefined || wrapped === null) return {};
  const tags: Record<string, string> = { cause_name: errorNameOf(wrapped) };
  const causeErrno = errnoTagOf(wrapped);
  if (causeErrno) tags.cause_errno = causeErrno;
  return tags;
}

/**
 * The codes and facts a `PasteSubmitError` carries (`pty/paste-engine.ts`). The
 * import is type-only, so this module loads no pty code, and each record must
 * name every member of the engine's union: a code, reason or bucket the engine
 * adds fails the typecheck here instead of dropping its tag.
 */
const PASTE_CODE_MEMBERS: Record<PasteSubmitError['code'], true> = {
  aborted: true,
  timeout: true,
  'no-submission-evidence': true,
  held: true,
};
const PASTE_REASON_MEMBERS: Record<PasteFailureFacts['reason'], true> = { 'paste-mode-off': true, 'no-signal': true };
const PASTE_OUTPUT_BUCKET_MEMBERS: Record<PasteOutputBucket, true> = { '0': true, '1-9': true, '10-49': true, '50+': true };
const PASTE_CODES: ReadonlySet<string> = new Set(Object.keys(PASTE_CODE_MEMBERS));
const PASTE_REASONS: ReadonlySet<string> = new Set(Object.keys(PASTE_REASON_MEMBERS));
const PASTE_OUTPUT_BUCKETS: ReadonlySet<string> = new Set(Object.keys(PASTE_OUTPUT_BUCKET_MEMBERS));
const PASTE_FLAG_TAGS = [
  ['firstWindowTakesData', 'paste_first_window_data'],
  ['retried', 'paste_retried'],
  ['pasteModeOff', 'paste_mode_off'],
  ['settleOutput', 'paste_settle_output'],
] as const satisfies ReadonlyArray<readonly [keyof PasteFailureFacts, string]>;
const PASTE_BUCKET_TAGS = [
  ['firstWindowBytes', 'paste_first_bytes'],
  ['retryWindowBytes', 'paste_retry_bytes'],
] as const satisfies ReadonlyArray<readonly [keyof PasteFailureFacts, string]>;

/**
 * What a paste that failed saw (`PasteSubmitError.code` and `.facts`), as tags,
 * on the error or one level down its `cause`. Read by shape, and only values in
 * the fixed sets above leave: byte counts go as buckets, never text. Sentry
 * DESKTOP-52 was a paste with no sign of a submit that could not say which case
 * it was.
 */
export function pasteFactsOf(error: unknown): Record<string, string> {
  const wrapped = (error as { cause?: unknown } | null | undefined)?.cause;
  for (const candidate of [error, wrapped]) {
    if (!(candidate instanceof Error) || candidate.name !== 'PasteSubmitError') continue;
    const code = (candidate as { code?: unknown }).code;
    if (typeof code !== 'string' || !PASTE_CODES.has(code)) continue;
    const tags: Record<string, string> = { paste_code: code };
    const facts = (candidate as { facts?: unknown }).facts;
    if (facts === null || typeof facts !== 'object') return tags;
    const record = facts as Record<string, unknown>;
    if (typeof record.reason === 'string' && PASTE_REASONS.has(record.reason)) tags.paste_reason = record.reason;
    for (const [field, tag] of PASTE_FLAG_TAGS) {
      if (typeof record[field] === 'boolean') tags[tag] = String(record[field]);
    }
    for (const [field, tag] of PASTE_BUCKET_TAGS) {
      const bucket = record[field];
      if (typeof bucket === 'string' && PASTE_OUTPUT_BUCKETS.has(bucket)) tags[tag] = bucket;
    }
    return tags;
  }
  return {};
}

/**
 * True for the user's connection, not our code: a network errno, a stream torn down
 * by its peer, `fetch failed` (Node's `TypeError`) whose cause is one of those, or a
 * network code of Electron's `net.fetch` (`CHROMIUM_NETWORK_CODES`).
 */
export function isNetworkFailure(error: unknown): boolean {
  const code = errorCodeOf(error);
  if (code && (NETWORK_ERRNOS.has(code) || code.startsWith('ERR_STREAM_'))) return true;
  if (error instanceof TypeError && error.message === 'fetch failed') {
    const cause = (error as { cause?: unknown }).cause;
    return cause === undefined || isNetworkFailure(cause);
  }
  if (!code && error instanceof Error && error.name === 'Error') {
    const chromiumCode = CHROMIUM_NET_ERROR.exec(error.message)?.[1];
    return chromiumCode !== undefined && CHROMIUM_NETWORK_CODES.has(chromiumCode);
  }
  return false;
}

/**
 * True when `error` is not a defect worth an issue: the app is quitting, the work
 * was aborted, the user's configuration or environment refused it, a refusal meant
 * for the caller, or the network. Every chokepoint asks this before it reports.
 */
export function isExpectedFailure(error: unknown): boolean {
  if (isShuttingDown()) return true;
  if (isExpectedOwnClass(error)) return true;
  // A wrapper is judged by what it wraps, one level: `wrapWorktreeSetupError`
  // wraps a dirty tree (`GitUserStateError`) in a plain Error with `cause`.
  const cause = (error as { cause?: unknown } | null | undefined)?.cause;
  return cause !== undefined && cause !== error && isExpectedOwnClass(cause);
}

/**
 * The git causes (`GitCommandError.gitCause`) that are the user's environment,
 * not a defect. `dubious_ownership`: git will not read a repository another
 * user owns until the user lists it in `safe.directory`, which a project inside
 * a WSL distro or on a network share meets from Git for Windows (Sentry
 * DESKTOP-67). Kangentic never adds the folder itself: the base branch picker
 * shows git's own text, which names the command to run. `xcode_license`: a Mac's
 * git runs nothing until the Xcode license is accepted, so one Mac failed every
 * read that reports, and the picker shows that text too.
 */
const EXPECTED_GIT_CAUSES: ReadonlySet<string> = new Set(['dubious_ownership', 'xcode_license']);

function isExpectedOwnClass(error: unknown): boolean {
  if (isAbortError(error)) return true;
  if (isUserConfigurationError(error)) return true;
  if (error instanceof Error && EXPECTED_FAILURE_NAMES.has(error.name)) return true;
  // Read by shape, as `gitCauseOf` reads it, so this module imports no git code. On this
  // error only: `isExpectedFailure` asks again of its cause.
  const gitCause = (error as { gitCause?: unknown } | null | undefined)?.gitCause;
  if (typeof gitCause === 'string' && EXPECTED_GIT_CAUSES.has(gitCause)) return true;
  // A user's own Post-Worktree Script that exited non-zero by itself (Sentry DESKTOP-3D), by
  // shape too. A start reports through `reportPreflightFailure`, which skips it first. A branch
  // switch makes its worktree with no start, so its rejection reaches the IPC wrap.
  if (error instanceof Error && error.name === 'WorktreeSetupScriptError' && (error as { plainExit?: unknown }).plainExit === true) return true;
  return isNetworkFailure(error);
}

/**
 * True for an environment failure: an errno (`ENOSPC`, `EACCES`), libuv's Windows
 * `UNKNOWN`, or a SQLite code. It groups on `['handled-env', name, code]`, never
 * on the call path.
 */
export function isEnvironmentFailure(error: unknown): boolean {
  const code = errorCodeOf(error);
  return code !== undefined && (/^E[A-Z0-9]{2,}$/.test(code) || code === 'UNKNOWN' || code.startsWith('SQLITE_'));
}

/**
 * The fingerprint for `error`: environment failures group by name and code, the
 * rest by stack. A `warning` gains a `warning` word either way, since Sentry sets
 * an issue's priority from its first event, and a warning that came first in an
 * issue an error also reports into would hide every later error there at medium
 * priority. An environment fingerprint names no source, so a churn write's
 * `ENOENT` (warning) and an IPC handler's (error) would share one; and two
 * callers of one throw site (a Done move's background worktree removal and a
 * user's own) share their frames. `{{ default }}` keeps Sentry's stack grouping
 * and adds the word to it.
 */
export function fingerprintOf(error: unknown, level: HandledReportLevel = 'error'): string[] | undefined {
  if (!isEnvironmentFailure(error)) return level === 'warning' ? ['{{ default }}', 'warning'] : undefined;
  const fingerprint = ['handled-env', errorNameOf(error), errorCodeOf(error) ?? 'none'];
  return level === 'warning' ? [...fingerprint, 'warning'] : fingerprint;
}

/** The first frame of the error's stack, for a latch key only (never sent). */
export function firstFrameOf(error: unknown): string {
  const frames = framesOf(error instanceof Error ? error.stack : undefined);
  const firstLine = frames.split('\n').find((line) => line.trim().length > 0);
  return firstLine?.trim() ?? '';
}

/**
 * Send one handled failure from `source`, path-free, with the tags every report
 * carries (`source`, `error_name`, and `errno`, `syscall`, `git_cause`,
 * `git_os_reason`, `git_stderr`, `git_subcommand`, `az_server_code` and the
 * `paste_*` facts when the error has them) plus the caller's own short enums.
 * A failed child process adds `exit_code`, `exit_signal` and `timed_out`, and a
 * wrapper adds `cause_name` and `cause_errno`; a caller's own tag of the same
 * name wins, and none of them is in a latch key or a fingerprint.
 * Marks the original reported, and sent when Sentry took the report. Returns
 * whether it did.
 * Does not latch and does not filter: a caller that wants either uses
 * `createChokepointReporter`.
 * `level` is `error` unless the user saw nothing fail (`HandledReportLevel`). With
 * no `fingerprint`, the report gets `fingerprintOf(error, level)`.
 */
export function sendHandledFailure(
  source: string,
  error: unknown,
  tags: Record<string, string> = {},
  contexts: ErrorReportContexts = {},
  fingerprint?: string[],
  level: HandledReportLevel = 'error',
): boolean {
  const allTags: Record<string, string> = {
    ...processExitTagsOf(error),
    ...causeTagsOf(error),
    ...tags,
    source,
    error_name: errorNameOf(error),
  };
  const errno = errnoTagOf(error);
  if (errno) allTags.errno = errno;
  const syscall = syscallOf(error);
  if (syscall) allTags.syscall = syscall;
  const gitCause = gitCauseOf(error);
  if (gitCause) allTags.git_cause = gitCause;
  const gitOsReason = gitOsReasonOf(error);
  if (gitOsReason) allTags.git_os_reason = gitOsReason;
  const gitStderr = gitStderrKindOf(error);
  if (gitStderr) allTags.git_stderr = gitStderr;
  const gitSubcommand = gitSubcommandOf(error);
  if (gitSubcommand) allTags.git_subcommand = gitSubcommand;
  const gitBinary = gitBinaryOf(error);
  if (gitBinary) allTags.git_binary = gitBinary;
  const azServerCode = azServerCodeOf(error);
  if (azServerCode) allTags.az_server_code = azServerCode;
  Object.assign(allTags, pasteFactsOf(error));
  markReported(error);
  const sent = reportHandledError(pathFreeCopy(source, error), allTags, contexts, fingerprint ?? fingerprintOf(error, level), level);
  if (sent) markSent(error);
  return sent;
}

/** How long a dispatched call ran before it failed. */
export type RanForBucket = '<1s' | '1-5s' | '5-30s' | '30s+';

/**
 * Bucket the time a dispatched call (an IPC handler, an MCP tool) ran before it
 * failed, for the `ran_for` tag. It tells a throw on entry from a call that hung
 * until something timed it out, which the error's name alone never does.
 */
export function ranForBucket(elapsedMs: number): RanForBucket {
  if (elapsedMs < 1_000) return '<1s';
  if (elapsedMs < 5_000) return '1-5s';
  if (elapsedMs < 30_000) return '5-30s';
  return '30s+';
}

export interface ChokepointReportOptions {
  /** Short enums only (`channel`, `tool`, `verb`, `stage`). Never a title, path or message. */
  tags?: Record<string, string>;
  /**
   * Short enums that describe this one occurrence and are left out of the latch
   * key: a timing bucket (`ran_for`), which path asked (`caller`). In `tags`,
   * one defect that fails fast once and slow once would be two keys and two
   * reports. The first occurrence's values are the ones sent.
   */
  detailTags?: Record<string, string>;
  /**
   * Tags sent with the report but left out of the latch key: an id that joins
   * this event to another system's record (`relay_dial_id`). A per-occurrence
   * value in `tags` would make every occurrence a new key, so one defect would
   * report again on each one and spend the cap.
   */
  correlationTags?: Record<string, string>;
  contexts?: ErrorReportContexts;
  /**
   * Only for a source whose frames cannot split an issue (a preload callback,
   * whose error crossed the context bridge and kept only the preload's own
   * frames). Defaults to `fingerprintOf(error, level)`: the environment
   * fingerprint, or Sentry's stack grouping for a code defect, each with a
   * `warning` word for a warning. Never an IPC channel.
   */
  fingerprint?: string[];
  /**
   * `warning` only when the user saw nothing fail: the app recovered, or the
   * failure was in the background. Say why with `// report-warning: <reason>`,
   * which the coverage scan requires. Defaults to `error`. Per call, since one
   * chokepoint (the IPC wrap) carries both kinds. Not part of the latch key.
   */
  level?: HandledReportLevel;
}

export interface ChokepointReporter {
  /** Report `error` once per key per run. Returns true when it sent a report. */
  report(error: unknown, options?: ChokepointReportOptions): boolean;
  /** Test-only: forget the latch. */
  reset(): void;
}

export interface ChokepointReporterOptions {
  /** The most distinct keys reported in a run. */
  cap?: number;
  /**
   * Which errors this chokepoint reports at all, after `isExpectedFailure` and
   * `isReported` have skipped theirs. Defaults to every error.
   */
  shouldReport?: (error: unknown) => boolean;
}

/**
 * A latched reporter for one dispatcher chokepoint (`source`). It skips expected
 * failures and errors already reported, reports each key once per run, and stops
 * after `cap` keys, so a repeating throw cannot flood the project.
 */
export function createChokepointReporter(source: string, options: ChokepointReporterOptions = {}): ChokepointReporter {
  const cap = options.cap ?? DEFAULT_CHOKEPOINT_KEY_CAP;
  const reportedKeys = new Set<string>();
  // The keys whose first report Sentry took, so a latched repeat of one can
  // still say it was reported.
  const sentKeys = new Set<string>();
  return {
    report(error, reportOptions = {}) {
      try {
        if (isExpectedFailure(error) || isReported(error)) return false;
        if (options.shouldReport && !options.shouldReport(error)) return false;
        const tags = reportOptions.tags ?? {};
        const pasteFacts = pasteFactsOf(error);
        const key = [
          Object.entries(tags).map(([tagKey, value]) => `${tagKey}=${value}`).join(','),
          errorNameOf(error),
          errorCodeOf(error) ?? '',
          // Every git failure throws from one line, so the cause and the command are what tell two apart.
          gitCauseOf(error) ?? '',
          gitSubcommandOf(error) ?? '',
          gitBinaryOf(error) ?? '',
          // Every az import failure throws from one line too.
          azServerCodeOf(error) ?? '',
          // Every paste failure is one error class; its code and reason tell the cases apart.
          `${pasteFacts.paste_code ?? ''},${pasteFacts.paste_reason ?? ''}`,
          firstFrameOf(error),
        ].join('|');
        if (reportedKeys.has(key)) {
          markReported(error);
          if (sentKeys.has(key)) markSent(error);
          return false;
        }
        if (reportedKeys.size >= cap) return false;
        reportedKeys.add(key);
        const sent = sendHandledFailure(
          source,
          error,
          { ...reportOptions.correlationTags, ...reportOptions.detailTags, ...tags },
          reportOptions.contexts,
          reportOptions.fingerprint,
          reportOptions.level,
        );
        if (sent) sentKeys.add(key);
        return true;
      } catch {
        // report-ok: this is the reporter; a failed send must never break the path that called it.
        return false;
      }
    },
    reset() {
      reportedKeys.clear();
      sentKeys.clear();
    },
  };
}
