import { reportHandledError, type ErrorReportContexts, type HandledReportLevel } from '../analytics/error-reporting';
import { createChokepointReporter, errorCodeOf, errorNameOf, markReported } from '../analytics/handled-report';
import { trackEvent } from '../analytics/analytics';
import { CLI_OUTPUT_LENGTH_BUCKETS } from '../shared/cli-output-shape';

/**
 * Reports an account problem to Sentry (task #1057). Most agents' account support was built from
 * each CLI's source and docs, with no second account to run it on, so a wrong guess shows up
 * first on a user's machine: this is how it reaches us.
 *
 * Only fixed facts leave the process: the agent, the problem, an entry's name, a kind. Never a
 * folder path (it holds the user's name), an email, or a key. A provider's own error text goes
 * through `scrubFailureDetail`, which cuts addresses and paths out of it.
 */
export type AccountProblem =
  /** A link or required copy of an account folder could not be made, so the account is blocked. */
  | 'folder-link-failed'
  /** An entry in an account folder is not Kangentic's to replace (a file where a link goes). */
  | 'folder-entry-user-owned'
  /**
   * What an account folder held was the account's own and was kept aside: entries that clashed
   * with the default home's, or text a person wrote where an import line goes.
   */
  | 'folder-entries-kept-aside'
  /**
   * A setting, server or approval changed from a session on an account was replaced by the
   * default home's at that account's next spawn. Nothing is copied back, so this is the only
   * word that it happened. Sent with the entry's name, never what changed.
   */
  | 'folder-change-replaced'
  /** No account could be prepared for a spawn, so it ran on the agent's own login. */
  | 'spawn-account-unresolved'
  /** A sign-in's terminal ended by itself and the login could not be read back. */
  | 'sign-in-not-recognized'
  /** A session on an account Kangentic read as signed in started signed out. */
  | 'session-not-signed-in'
  /** A session's turn failed soon after it was moved to another account. */
  | 'turn-failed-after-move'
  /** The provider refused a conversation on this account (the adapter knows its words). */
  | 'conversation-refused'
  /**
   * The provider refused a turn on the account itself (a lapsed plan, an organization that no
   * longer allows it), so it takes no session until a check turn is answered (task #1278). Sent
   * with the hook's error code as a tag, never the provider's words.
   */
  | 'plan-refused'
  /** The CLI answered a usage read with something the adapter could not read. */
  | 'usage-read-unreadable'
  /** A usage read gave no windows (the run failed, or its cache was missing or old), so the account kept its last values. */
  | 'usage-read-empty'
  /** The CLI gave no answer about an account's login, so the account kept its last status. */
  | 'identity-read-failed'
  /**
   * The login in an account's home is no longer the one its row named (a `/login` in a session, a
   * sign-in outside Kangentic). Sent with how it was reconciled, never the email.
   */
  | 'identity-changed';

/**
 * The level each problem reports at (`HandledReportLevel`). Keyed by every problem, so a new one
 * fails typecheck until it chooses: `error` when the user saw something fail or lost a change,
 * `warning` when the account kept its last values or was reconciled with nothing shown.
 * Each value is an object so the `report-warning` scan sees a `level` property.
 */
const ACCOUNT_PROBLEM_LEVELS: Record<AccountProblem, { level: HandledReportLevel }> = {
  'folder-link-failed': { level: 'error' },
  'folder-entry-user-owned': { level: 'error' },
  // report-warning: the account's own entries were kept aside, and the account works; nothing failed.
  'folder-entries-kept-aside': { level: 'warning' },
  'folder-change-replaced': { level: 'error' },
  'spawn-account-unresolved': { level: 'error' },
  'sign-in-not-recognized': { level: 'error' },
  'session-not-signed-in': { level: 'error' },
  'turn-failed-after-move': { level: 'error' },
  'conversation-refused': { level: 'error' },
  'plan-refused': { level: 'error' },
  // report-warning: the account kept its last usage values; no failure is shown.
  'usage-read-unreadable': { level: 'warning' },
  // report-warning: the account kept its last usage values; no failure is shown.
  'usage-read-empty': { level: 'warning' },
  // report-warning: the account kept its last status; no failure is shown.
  'identity-read-failed': { level: 'warning' },
  // report-warning: the account was reconciled to the new login with no failure shown.
  'identity-changed': { level: 'warning' },
};

export type AccountProblemFacts = Record<string, string | number | boolean | null>;

/** The `reason` of a `spawn-account-unresolved` with every row signed out or without a plan. */
export const ALL_SIGNED_OUT = 'all-signed-out';

/**
 * A reason whose level differs from its problem's. It gets an issue of its own, since an issue's
 * priority is its first event's.
 */
const REASON_LEVELS: Partial<Record<AccountProblem, Record<string, { level: HandledReportLevel }>>> = {
  // report-warning: every account is signed out or has no plan, so the agent starts and says so itself; nothing of ours failed.
  'spawn-account-unresolved': { [ALL_SIGNED_OUT]: { level: 'warning' } },
};

/**
 * Fixed words a caller wants searchable on the event, beside the three every report carries: how a
 * CLI run failed, its exit code, the shape of an answer it could not read, the CLI's version. Facts
 * go in a context, which Sentry cannot filter by.
 */
export type AccountProblemTags = Record<string, string>;

/**
 * One report per problem, agent and reason per run. A refresh repeats every few minutes, and the
 * facts vary (a provider's text, a count), so a key that held them all never latched. The reason is
 * the one fact in the key, because it is a fixed word and names a different failure: a usage read's
 * `cache-stale` early in a run used to spend the report a later `run-failed` needed.
 */
const reported = new Set<string>();

/** A fixed word, as every `reason` a caller sends is. Anything else stays out of the latch key. */
const FIXED_REASON = /^[a-z][a-z-]{0,31}$/;

function reasonOf(facts: AccountProblemFacts): string {
  return typeof facts.reason === 'string' && FIXED_REASON.test(facts.reason) ? facts.reason : '';
}

const TAG_NAME = /^[a-z][a-z_]{0,31}$/;
/** One short token: a fixed word, a number, a version. No space, slash or backslash, so no path or sentence. */
const TAG_VALUE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,47}$/;

/** `output_length`'s own fixed words, two of which open with a `<` that `TAG_VALUE` refuses. */
const OUTPUT_LENGTHS: ReadonlySet<string> = new Set(CLI_OUTPUT_LENGTH_BUCKETS);

function isSendableTagValue(name: string, value: string): boolean {
  return name === 'output_length' ? OUTPUT_LENGTHS.has(value) : TAG_VALUE.test(value);
}

/** The caller's tags that are safe to send: a plain name and one short token each. */
function sendableTags(tags: AccountProblemTags): Record<string, string> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(tags)) {
    if (TAG_NAME.test(name) && isSendableTagValue(name, value)) kept[name] = value;
  }
  return kept;
}

/**
 * What a provider's failure text is about, in one fixed word. The text itself is never sent:
 * `scrubFailureDetail` removes addresses and paths, but a provider's own words can still name the
 * user's organization or workspace.
 */
export type FailureDetailClass = 'usage_limit' | 'auth' | 'network' | 'server' | 'refused' | 'empty' | 'other';

export function classifyFailureDetail(detail: string): FailureDetailClass {
  const text = detail.toLowerCase();
  if (text.trim().length === 0) return 'empty';
  if (/usage limit|rate limit|quota|too many requests|\b429\b|limit reached/.test(text)) return 'usage_limit';
  if (/unauthori[sz]ed|forbidden|\b401\b|\b403\b|log ?in|sign ?in|credential|token|api key/.test(text)) return 'auth';
  if (/network|econn|enotfound|etimedout|timed? ?out|offline|socket|dns/.test(text)) return 'network';
  if (/\b5\d\d\b|overloaded|internal server|service unavailable|bad gateway/.test(text)) return 'server';
  if (/refus|not allowed|denied|not found/.test(text)) return 'refused';
  return 'other';
}

/** The facts with any `detail` text replaced by its class and length. */
function sendableFacts(facts: AccountProblemFacts): AccountProblemFacts {
  const { detail, ...rest } = facts;
  if (typeof detail !== 'string') return facts;
  return { ...rest, detail_class: classifyFailureDetail(detail), detail_length: detail.length };
}

export function reportAccountProblem(
  problem: AccountProblem,
  agent: string,
  facts: AccountProblemFacts = {},
  error?: unknown,
  tags: AccountProblemTags = {},
): void {
  // Mark the caller's error first, so a chokepoint it is rethrown into skips it even
  // when this problem already reported and the latch below returns early.
  if (error !== undefined) markReported(error);
  const reason = reasonOf(facts);
  const reasonLevel = REASON_LEVELS[problem]?.[reason]?.level;
  const key = `${problem}:${agent}:${reason}`;
  if (reported.has(key)) return;
  reported.add(key);
  console.warn(`[ACCOUNTS] ${problem} (${agent})`, facts);
  // A caller's error names what failed, and its message can hold a folder path or an address:
  // only its class and errno leave, never its text, each through the shared shape checks.
  const errno = errorCodeOf(error);
  const causeContext: ErrorReportContexts = error instanceof Error
    ? { cause: { name: errorNameOf(error), ...(errno ? { errno } : {}) } }
    : {};
  reportHandledError(
    new Error(`Agent account problem: ${problem} (${agent})`),
    // The three fixed tags last, so a caller's tag can never replace one.
    { ...sendableTags(tags), subsystem: 'agent_accounts', account_problem: problem, agent },
    { account: sendableFacts(facts), ...causeContext },
    // One issue per problem and agent, whatever call path or reason found it. The problem in it
    // keeps a warning problem's issue apart from an error problem's, and a reason with a level of
    // its own is named beside it.
    ['agent-accounts', problem, agent, ...(reasonLevel ? [reason, reasonLevel] : [])],
    reasonLevel ?? ACCOUNT_PROBLEM_LEVELS[problem].level,
  );
}

/** Why an account problem was counted in place of a report. Fixed words only. */
export type AccountProblemCountReason =
  /**
   * Every failed CLI run in the streak timed out while the pty host's watchdog wrote a `process
   * not scheduled` line: the OS did not run the host (Sentry DESKTOP-4E, a hidden Mac).
   */
  | 'run_timed_out_host_not_scheduled'
  /**
   * A stale usage read whose plan check left the account marked refused: the plan ran out, which
   * is the state the check exists to find (Sentry DESKTOP-4E).
   */
  | 'cache_stale_plan_refused'
  /**
   * The installed CLI is older than a flag the usage read needs, so no read ran (Sentry DESKTOP-4E:
   * Claude Code 2.1.138, which does not know `--safe-mode`).
   */
  | 'cli_too_old'
  /**
   * The agent's own home took a login a folder account holds while no Kangentic window held the
   * focus and no Kangentic sign-in ran, and the folder still holds it: a sign-in outside Kangentic
   * (Sentry DESKTOP-4R). Only for an agent that keeps each home's login apart
   * (`homeLoginsKeptApart`), so no account's own process can write it.
   */
  | 'outside_sign_in_while_away';

/** The fixed analytics message for each count reason. */
const COUNT_REASON_MESSAGES: Record<AccountProblemCountReason, string> = {
  run_timed_out_host_not_scheduled: 'An agent account read timed out while the OS did not run the pty host',
  cache_stale_plan_refused: 'A stale usage read on an account whose plan check found it refused',
  cli_too_old: 'A usage read was skipped on an agent CLI too old for the flags it needs',
  outside_sign_in_while_away: 'An agent home took a listed login while the app was away and no Kangentic sign-in ran',
};

/** Sends an account problem to usage analytics as `app_error`, in place of a Sentry report. */
export function countAccountProblem(problem: AccountProblem, agent: string, reason: AccountProblemCountReason): void {
  console.log(`[ACCOUNTS] Counting but not reporting ${problem} (${agent}): ${reason}`);
  trackEvent('app_error', {
    source: 'agent_accounts',
    message: COUNT_REASON_MESSAGES[reason],
    reason,
    account_problem: problem,
    agent,
    platform: process.platform,
  });
}

/**
 * A defect in the accounts code itself, outside `reportAccountProblem`'s named
 * problems: a session that could not continue at its usage limit, or move to
 * another account. The `stage` tag says which.
 */
export const accountsReporter = createChokepointReporter('accounts');

/** For tests: forget what this run reported. */
export function resetAccountProblemReports(): void {
  reported.clear();
  accountsReporter.reset();
}

const DETAIL_LIMIT = 200;

/**
 * A provider's error text made safe to send: addresses, home folders, any other absolute path and
 * long opaque runs (ids, tokens) replaced, and cut to a line. A web address keeps its path.
 */
export function scrubFailureDetail(detail: string): string {
  return detail
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '<email>')
    .replace(/(?:[A-Za-z]:\\|\/)(?:Users|home)[\\/][^\\/\s"']+/g, '<home>')
    // Any path left: a drive path, or a rooted one that is not part of a web address.
    .replace(/(?<![\w:/<>])(?:[A-Za-z]:\\|\/)[^\\/\s"'<>]+(?:[\\/][^\\/\s"'<>]+)+/g, '<path>')
    .replace(/[A-Za-z0-9_-]{24,}/g, '<id>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, DETAIL_LIMIT);
}
