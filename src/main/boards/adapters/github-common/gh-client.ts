import which from 'which';
import { msg } from '@lingui/core/runtime-macro';
import { translateText } from '../../../i18n/main-i18n';
import { execFileAsync } from '../../../utility-process/off-main-exec';
import { childProcessEnv } from '../../../shared/child-env';
import type { ExternalIssue } from '../../../../shared/types';
import {
  type DownloadedAttachment,
  downloadFile,
  DOWNLOAD_CONCURRENCY,
  extractInlineImageUrls,
} from '../../shared';
import { RefusalError } from '../../../../shared/error-reporting/refusal';
import { execFailureWithoutCommandLine, isEmptyCliAnswer, reportUnclassifiedDefect, startPrReadRun, type PrReadRun } from '../../shared/unclassified-defect';
import type { PRLookupCaller } from '../../../pr/shared/pr-connector';


/** Raw issue shape from the GitHub REST API. */
interface GitHubIssueRaw {
  number: number;
  title: string;
  body: string | null;
  html_url: string;
  state: string;
  labels: Array<{ name: string }>;
  assignee: { login: string } | null;
  milestone: { title: string; number: number } | null;
  reactions: Record<string, number>;
  created_at: string;
  updated_at: string;
  pull_request?: unknown;
}

/** Raw project item shape from gh project item-list --format json. */
interface GitHubProjectItemRaw {
  id: string;
  title: string;
  labels?: string[];
  assignees?: string[];
  status?: string;
  repository?: string;
  content?: {
    body?: string;
    number?: number;
    repository?: string;
    title?: string;
    type?: string;       // 'Issue' | 'PullRequest'
    url?: string;
    createdAt?: string;
    updatedAt?: string;
  };
}

const COMMAND_TIMEOUT = 15_000;

/**
 * Variables that make gh write terminal output into a pipe. With either set,
 * gh colors `--json` output, which no reader here can parse, so every PR read
 * fails until the variable goes (measured with `GH_FORCE_TTY=1`, Sentry
 * DESKTOP-6J). Matched case-insensitively, as Windows names are.
 */
const GH_TERMINAL_OUTPUT_ENV_KEYS: ReadonlySet<string> = new Set(['GH_FORCE_TTY', 'CLICOLOR_FORCE']);

/**
 * A GitHub repository named without a checkout. Used for a remote project's
 * empty stand-in folder. `gh pr` / `gh run` take `--repo`; `gh api` has no
 * `--repo` flag, so it takes `GH_REPO` and `--hostname` instead.
 */
export interface GhNamedRepository {
  /** `[HOST/]OWNER/REPO` for `--repo` and `GH_REPO`. */
  repository: string;
  /** Host for `gh api --hostname`. `GH_REPO` alone still talks to github.com. */
  hostname: string;
}

/** Main's environment for gh, without the variables that make it color piped output. */
function ghChildEnv(namedRepository?: string): Record<string, string> {
  const environment = childProcessEnv();
  for (const key of Object.keys(environment)) {
    const upper = key.toUpperCase();
    if (GH_TERMINAL_OUTPUT_ENV_KEYS.has(upper)) delete environment[key];
    if (upper === 'GH_REPO') delete environment[key];
  }
  if (namedRepository) environment.GH_REPO = namedRepository;
  return environment;
}

/** Spawn gh: `execFileAsync` with gh's environment, and `GH_REPO` when named. */
function execGh(
  ghPath: string,
  args: string[],
  options: { cwd?: string; timeout: number; maxBuffer?: number; namedRepository?: string },
): Promise<{ stdout: string; stderr: string }> {
  const { namedRepository, ...run } = options;
  return execFileAsync(ghPath, args, { ...run, env: ghChildEnv(namedRepository) });
}

/**
 * Name the repository without a checkout. `gh pr` and `gh run` take
 * `--repo=[HOST/]OWNER/REPO` (same attached form `createPullRequest` uses).
 * `gh api` has no `--repo` flag: it takes `--hostname` here, and `GH_REPO` in
 * the child env, so `{owner}` / `{repo}` placeholders still fill.
 */
function withNamedRepository(args: readonly string[], named: GhNamedRepository | undefined): string[] {
  if (!named) return [...args];
  if (args[0] === 'api') return [args[0], `--hostname=${named.hostname}`, ...args.slice(1)];
  const flag = `--repo=${named.repository}`;
  if (args.length >= 2) return [args[0], args[1], flag, ...args.slice(2)];
  return [...args, flag];
}

/**
 * When a named repository is set, omit cwd. A remote project's stand-in
 * folder is not a git repo, and passing it would let gh walk into a parent
 * checkout on this computer.
 */
function ghRunOptions(options: {
  cwd?: string;
  named?: GhNamedRepository;
  timeout: number;
  maxBuffer?: number;
}): { cwd?: string; timeout: number; maxBuffer?: number } {
  const run: { cwd?: string; timeout: number; maxBuffer?: number } = { timeout: options.timeout };
  if (options.maxBuffer !== undefined) run.maxBuffer = options.maxBuffer;
  if (!options.named && options.cwd) run.cwd = options.cwd;
  return run;
}

function runGh(
  ghPath: string,
  args: readonly string[],
  options: { cwd?: string; named?: GhNamedRepository; timeout: number; maxBuffer?: number },
): Promise<{ stdout: string; stderr: string }> {
  return execGh(ghPath, withNamedRepository(args, options.named), {
    ...ghRunOptions(options),
    namedRepository: args[0] === 'api' ? options.named?.repository : undefined,
  });
}

/**
 * GitHub's raw mergeability vocabularies, as `gh pr list --json` renders them.
 * Cast at the `JSON.parse` boundary; every consumer keeps a fallback branch
 * because the wire can carry a value newer than these lists. `reviewDecision`
 * includes `''`, which is how `gh` renders a null decision (no review required
 * and none left).
 */
export type GhMergeable = 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
export type GhMergeStateStatus = 'BEHIND' | 'BLOCKED' | 'CLEAN' | 'DIRTY' | 'DRAFT' | 'HAS_HOOKS' | 'UNKNOWN' | 'UNSTABLE';
export type GhReviewDecision = 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | '';
export type GhCheckRunStatus = 'QUEUED' | 'IN_PROGRESS' | 'COMPLETED' | 'WAITING' | 'PENDING' | 'REQUESTED';
export type GhCheckRunConclusion =
  | 'ACTION_REQUIRED' | 'TIMED_OUT' | 'CANCELLED' | 'FAILURE' | 'SUCCESS' | 'NEUTRAL' | 'SKIPPED' | 'STARTUP_FAILURE' | 'STALE';
export type GhStatusState = 'EXPECTED' | 'ERROR' | 'FAILURE' | 'PENDING' | 'SUCCESS';

/**
 * One entry of `statusCheckRollup`: a check run (GitHub Actions and other
 * Checks API apps, with a lifecycle `status` and a `conclusion` once complete)
 * or a legacy commit status context (a single `state`). `gh` carries no
 * `isRequired` on either, so the connector cannot tell a required check from
 * an optional one. It reads the rollup at the two places the answer can change
 * the verdict: when `mergeStateStatus` says BLOCKED or BEHIND, the two states a
 * merge bypass clears, and when a PR that would otherwise read `ready` still
 * has a required review outstanding.
 */
export type GhStatusCheckRollupItem =
  | {
    __typename: 'CheckRun';
    name: string;
    status: GhCheckRunStatus;
    conclusion: GhCheckRunConclusion | null;
    /** The check's page; for an Actions job, `.../actions/runs/<run>/job/<job id>`. */
    detailsUrl?: string;
    /** The Actions workflow the job belongs to ("CI"); empty for a non-Actions check app. */
    workflowName?: string;
    /** When this run started; a re-run of the same check carries a later one. */
    startedAt?: string;
  }
  | { __typename: 'StatusContext'; context: string; state: GhStatusState; targetUrl?: string; startedAt?: string };

/** `gh pr view <n> --json url,statusCheckRollup`: the PR's checks and its page. */
export interface GhPrChecks {
  url: string;
  statusCheckRollup?: GhStatusCheckRollupItem[];
}

/**
 * Raw PR shape from `gh pr list --json` with `PR_JSON_FIELDS`. `state` is
 * GitHub's uppercase enum: OPEN | CLOSED | MERGED. `isCrossRepository` is true
 * for PRs opened from a fork - the disambiguator filters those out so a fork
 * PR that happens to share a branch name can't be mislinked.
 */
export interface GhPrListItem {
  number: number;
  url: string;
  state: 'OPEN' | 'CLOSED' | 'MERGED';
  isDraft: boolean;
  headRefName: string;
  baseRefName: string;
  updatedAt: string;
  isCrossRepository?: boolean;
  /**
   * The commit the PR landed on its base branch: the merge commit (merge), the
   * squashed commit (squash), or the new base tip (rebase). Used by commit-based
   * resolution to reject a PR whose merge product IS the commit being resolved
   * from - that commit is shared base history, never the task's own work.
   * Populated from the REST `merge_commit_sha` on the commit-pulls path only.
   */
  mergeCommitOid?: string;
  /**
   * GitHub's mergeability triple plus the check rollup, requested on the
   * `gh pr list` / `gh pr view` paths and left undefined on the commit-pulls
   * REST path, which does not carry them (the mirror of `mergeCommitOid`,
   * populated on that path only). Raw GitHub vocabulary, deliberately NOT
   * normalized here: this client is shared with the board importers, so PR
   * semantics stay in the PR connector. The unions name the values this code
   * knows; the cast happens where `JSON.parse` returns, and the connector's
   * fallback branches catch anything newer.
   */
  mergeable?: GhMergeable;
  mergeStateStatus?: GhMergeStateStatus;
  reviewDecision?: GhReviewDecision;
  statusCheckRollup?: GhStatusCheckRollupItem[];
  /**
   * The PR's head commit, repository and owner, and whether its author lets
   * maintainers push to it. Raw, like the mergeability fields: the PR connector
   * reads them. gh answers `nameWithOwner: ""` on `headRepository` (measured),
   * so the path is the owner's login over the repository's name. A deleted fork
   * answers a null repository.
   */
  headRefOid?: string;
  headRepository?: { name?: string } | null;
  headRepositoryOwner?: { login?: string } | null;
  maintainerCanModify?: boolean;
}

/**
 * JSON field set requested from `gh pr list` / `gh pr view`. Both commands
 * accept the same field list, so the mergeability triple and the check rollup
 * cost no extra call. `statusCheckRollup` is a per-check-run array on every
 * PR in the list (about 7 KB for a PR with 26 checks), which is the price of
 * telling "a required check is still running" apart from "a required check
 * failed": `mergeStateStatus` folds both into BLOCKED. `--limit 30` on the
 * list path and `PR_MAX_BUFFER` on both bound the payload.
 */
const PR_JSON_FIELDS =
  'number,url,state,isDraft,headRefName,baseRefName,updatedAt,isCrossRepository,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,'
  + 'headRefOid,headRepository,headRepositoryOwner,maintainerCanModify';

/** With the check rollup in the projection a busy branch can pass Node's 1 MB default; matches the Azure client's cap. */
const PR_MAX_BUFFER = 10 * 1024 * 1024;
/** A create waits on GitHub to open the pull request, so it gets longer than a read. */
const CREATE_PR_TIMEOUT = 60_000;

/** A failed job's log downloads in a few seconds; a long job's can take longer. */
const JOB_LOG_TIMEOUT = 60_000;
/** A failed job's whole log can come back (gh's UNKNOWN STEP fallback); 64 MB bounds it. */
const JOB_LOG_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * The two fields neither `gh pr list --json` nor `gh pr view --json` can
 * project: whether the authenticated viewer can bypass branch protection and
 * merge the PR immediately, and which status checks the base branch's
 * protection actually requires. `{owner}` / `{repo}` are gh's own
 * placeholders, filled from the remote of the repo at `cwd`, so no owner/name
 * parsing is needed. `-F number=<n>` is typed (an Int), which the `Int!`
 * variable needs.
 *
 * `baseRef.branchProtectionRule`, NOT `Ref.refUpdateRule`. They look
 * interchangeable and are not: `refUpdateRule` reports the rules as they apply
 * to the VIEWER, so on a repo where the viewer is an admin and `enforce_admins`
 * is off it answers `requiredStatusCheckContexts: []` while the branch really
 * requires five. That is empty for exactly the viewer this call exists to serve.
 * `branchProtectionRule` reports the rule itself and is readable by a plain
 * member (measured against two real repos).
 */
const MERGE_BYPASS_QUERY =
  'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){viewerCanMergeAsAdmin baseRef{branchProtectionRule{requiredStatusCheckContexts}}}}}';

/**
 * What `resolveMergeBypass` answers: GitHub's raw `viewerCanMergeAsAdmin` plus
 * the base branch's required status-check contexts. No PR semantics (this
 * client is shared with the board importers); the PR connector decides what
 * they mean for a verdict.
 */
export interface GhMergeBypass {
  /**
   * GraphQL `PullRequest.viewerCanMergeAsAdmin`: "can the viewer bypass branch
   * protections and merge the pull request immediately". A CAPABILITY, not a
   * state - observed `true` on a PR with a failed check run. It misses a
   * ruleset's named bypass actors: observed `false` for a user a ruleset lets
   * bypass, whose GitHub page offers the bypass merge (`resolveRulesetBypass`).
   */
  viewerCanMergeAsAdmin: boolean;
  /**
   * The context names the base branch's CLASSIC protection requires, or `null`
   * when there is no readable rule: a branch with no classic protection (a repo
   * on rulesets answers `branchProtectionRule: null` with no error), or a
   * payload this code cannot read. An empty array is a real answer, meaning the
   * branch is protected but requires no status checks.
   */
  requiredStatusCheckContexts: string[] | null;
  /**
   * True only when GitHub itself answered `branchProtectionRule: null`. That is
   * what `requiredStatusCheckContexts` null cannot say, since it also covers an
   * unreadable payload, and the connector asks about rulesets only on this
   * answer because the ruleset reads cannot see classic protection.
   */
  branchHasNoClassicRule: boolean;
}

/**
 * The status checks a BRANCH's classic protection requires, keyed by branch
 * rather than by PR, so the connector can cache one answer per base branch.
 * The same field `MERGE_BYPASS_QUERY` reads off `baseRef`, and for the same
 * reason (`branchProtectionRule`, never the viewer-relative `refUpdateRule`).
 * Measured live: a protected branch answers its context list, an unprotected
 * one `branchProtectionRule: null`, a missing ref `ref: null`.
 */
const REQUIRED_STATUS_CHECKS_QUERY =
  'query($owner:String!,$name:String!,$ref:String!){repository(owner:$owner,name:$name){ref(qualifiedName:$ref){branchProtectionRule{requiredStatusCheckContexts}}}}';

/**
 * The viewer's permission on a PR's head repository. `maintainerCanModify`
 * alone cannot say whether a push will land: an org member and a collaborator
 * on the fork can push with it off. Measured live: a fork answers its
 * `nameWithOwner` and `viewerPermission: READ` for a viewer with no access.
 */
const HEAD_PERMISSION_QUERY =
  'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){pullRequest(number:$number){headRepository{viewerPermission}}}}';

/** The GraphQL envelope `resolveHeadRepositoryPermission` reads; every level may be absent or null. */
interface GhHeadPermissionRaw {
  data?: {
    repository?: {
      pullRequest?: { headRepository?: { viewerPermission?: unknown } | null } | null;
    } | null;
  } | null;
}

/** The GraphQL envelope `resolveRequiredStatusChecks` reads; every level may be absent or null. */
interface GhRequiredStatusChecksRaw {
  data?: {
    repository?: {
      ref?: { branchProtectionRule?: { requiredStatusCheckContexts?: unknown } | null } | null;
    } | null;
  } | null;
}

/**
 * What the active rulesets impose on one branch, from
 * `repos/{owner}/{repo}/rules/branches/<branch>`, which flattens every ruleset
 * that applies into one rule per row. A branch no ruleset covers answers `[]`,
 * so every field is empty on a classic-protection repo. Only ACTIVE rules are
 * listed, so a ruleset in evaluate mode never appears.
 */
export interface GhBranchRules {
  /** The distinct rulesets on this branch that carry a `pull_request` rule. */
  pullRequestRulesetIds: number[];
  /**
   * The distinct rulesets that carry any rule that can stop a merge: every
   * `pullRequestRulesetIds` entry, plus each ruleset with a rule outside
   * `GH_RULE_TYPES_THAT_NEVER_BLOCK_A_BYPASS`.
   */
  mergeBlockingRulesetIds: number[];
  /** Every context a `required_status_checks` rule names, across all rulesets. */
  requiredStatusCheckContexts: string[];
}

/**
 * The rule types that cannot stop a viewer who bypasses the required review.
 * `required_status_checks` is here because the connector checks those contexts
 * itself. `copilot_code_review` only requests a review, and GitHub's docs say
 * Copilot's reviews do not count toward required approvals by default. The other
 * three only touch creating, deleting or force-pushing a ref. It is an allowlist
 * so that a type GitHub adds later counts as blocking, and the chip stays
 * `blocked` rather than reading a false `ready`. GitHub's docs say `merge_queue`,
 * deployments, signatures and code scanning can all stop a merge.
 */
const GH_RULE_TYPES_THAT_NEVER_BLOCK_A_BYPASS: ReadonlySet<unknown> = new Set([
  'creation', 'deletion', 'non_fast_forward', 'required_status_checks', 'copilot_code_review',
]);

/** Sent as `per_page`. A full page may have more rows behind it, so it reads as unknown. */
const BRANCH_RULES_PAGE_SIZE = 100;

/**
 * REST `current_user_can_bypass` on a single ruleset. Viewer-relative, and only
 * the single-ruleset endpoint carries it: the `rulesets` list omits the field.
 */
export type GhRulesetBypassMode = 'always' | 'pull_requests_only' | 'exempt' | 'never';

const GH_RULESET_BYPASS_MODES: ReadonlySet<unknown> = new Set<GhRulesetBypassMode>([
  'always', 'pull_requests_only', 'exempt', 'never',
]);

function isRulesetBypassMode(value: unknown): value is GhRulesetBypassMode {
  return GH_RULESET_BYPASS_MODES.has(value);
}

/**
 * One row of the branch-rules answer, as much of it as `resolveBranchRules`
 * reads. A row carries `parameters` only for rule types that have any: a
 * `deletion` row has none. Replayed from `tests/fixtures/github-branch-rules.json`.
 */
interface GhBranchRuleRaw {
  type?: unknown;
  ruleset_id?: unknown;
  parameters?: { required_status_checks?: unknown } | null;
}

/**
 * Read the branch-rules rows into `GhBranchRules`, or null when any row this
 * code needs cannot be read. Fails the WHOLE answer closed, for the reason
 * `readRequiredContexts` gives: a partially-read list looks complete.
 */
function readBranchRules(rows: unknown): GhBranchRules | null {
  if (!Array.isArray(rows) || rows.length >= BRANCH_RULES_PAGE_SIZE) return null;
  const pullRequestRulesetIds = new Set<number>();
  const mergeBlockingRulesetIds = new Set<number>();
  const requiredStatusCheckContexts = new Set<string>();
  for (const row of rows as Array<GhBranchRuleRaw | null>) {
    if (row?.type === 'required_status_checks') {
      const checks = row.parameters?.required_status_checks;
      if (!Array.isArray(checks)) return null;
      for (const check of checks as Array<{ context?: unknown } | null>) {
        if (typeof check?.context !== 'string') return null;
        requiredStatusCheckContexts.add(check.context);
      }
    }
    if (GH_RULE_TYPES_THAT_NEVER_BLOCK_A_BYPASS.has(row?.type)) continue;
    const rulesetId = row?.ruleset_id;
    if (typeof rulesetId !== 'number' || !Number.isInteger(rulesetId)) return null;
    mergeBlockingRulesetIds.add(rulesetId);
    if (row?.type === 'pull_request') pullRequestRulesetIds.add(rulesetId);
  }
  return {
    pullRequestRulesetIds: [...pullRequestRulesetIds],
    mergeBlockingRulesetIds: [...mergeBlockingRulesetIds],
    requiredStatusCheckContexts: [...requiredStatusCheckContexts],
  };
}

/** The GraphQL envelope `resolveMergeBypass` reads; every level may be absent or null. */
interface GhMergeBypassRaw {
  data?: {
    repository?: {
      pullRequest?: {
        viewerCanMergeAsAdmin?: unknown;
        baseRef?: { branchProtectionRule?: { requiredStatusCheckContexts?: unknown } | null } | null;
      } | null;
    } | null;
  } | null;
}

/**
 * The required-context list, or null when it is absent or carries anything but
 * strings. Fails the WHOLE list closed rather than filtering, because a
 * partially-read list looks complete to the caller and would under-require.
 */
function readRequiredContexts(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const contexts: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string') return null;
    contexts.push(entry);
  }
  return contexts;
}

/**
 * Once-per-cause warning for the bypass probe, mirroring the Azure client's
 * `warnPolicyEvaluationOnce`. Keyed on the failure text alone, so one
 * repo-wide cause (a revoked scope, a GHE host without GraphQL) prints once
 * however many PRs it touches. Bounded, evicting the oldest entry so a message
 * that varies per PR cannot grow it without limit.
 */
const bypassProbeWarningsShown = new Set<string>();
/** The most distinct causes each once-per-cause warning set remembers. */
const MAX_WARNING_CAUSES_SHOWN = 32;

/**
 * The one line that names WHY a `gh` call failed. An execFile rejection's
 * `message` opens with the whole command line, which embeds the PR number and
 * so would defeat the once-per-cause dedupe; gh's reason is the first
 * non-empty line of stderr. Falls back to the message's first line for errors
 * this module raised itself (a `JSON.parse` failure has no stderr).
 */
function describeGhFailure(error: unknown): string {
  const failure = error as { message?: string; stderr?: string };
  const stderrLine = failure.stderr?.split('\n').map((line) => line.trim()).find((line) => line.length > 0);
  if (stderrLine) return stderrLine;
  const message = error instanceof Error ? error.message : String(error);
  return message.split('\n')[0];
}

/**
 * Print `warning` the first time `cause` enters `shown`. Bounded at
 * `MAX_WARNING_CAUSES_SHOWN`, evicting the oldest cause, so a message that
 * varies per call cannot grow the set without limit.
 */
function warnOncePerCause(shown: Set<string>, cause: string, warning: string): void {
  if (shown.has(cause)) return;
  if (shown.size >= MAX_WARNING_CAUSES_SHOWN) {
    const oldest = shown.values().next().value;
    if (oldest !== undefined) shown.delete(oldest);
  }
  shown.add(cause);
  console.warn(warning);
}

/** Once-per-cause warning for the required-checks read, bounded like the bypass one. */
const requiredChecksWarningsShown = new Set<string>();

function warnRequiredChecksOnce(baseRefName: string, message: string): void {
  warnOncePerCause(
    requiredChecksWarningsShown,
    message,
    `[github] required status checks read failed for base "${baseRefName}", merge readiness keeps GitHub's own verdict: ${message}`,
  );
}

/** Once-per-cause warning for the two ruleset reads, bounded like the bypass one. */
const rulesetWarningsShown = new Set<string>();

function warnRulesetReadOnce(subject: string, message: string): void {
  warnOncePerCause(
    rulesetWarningsShown,
    message,
    `[github] ruleset read failed for ${subject}, merge readiness stays blocked: ${message}`,
  );
}

function warnBypassProbeOnce(prNumber: number, message: string): void {
  warnOncePerCause(
    bypassProbeWarningsShown,
    message,
    `[github] merge bypass probe failed for PR #${prNumber}, merge readiness stays blocked: ${message}`,
  );
}

/**
 * Thrown by resolver paths when the `gh` CLI is missing or unauthenticated, so
 * callers can degrade to the scrollback scraper instead of treating it as a
 * "no PR found" result.
 */
export class GhUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GhUnavailableError';
  }
}

/**
 * Thrown when a gh call fails transiently (network error, GitHub 5xx, rate-limit
 * 403/429, or a timeout) rather than because there is genuinely no PR. Callers
 * must NOT treat this as "not found" or overwrite an existing link - the truth is
 * "couldn't check", so the prior link is preserved.
 */
export class GhTransientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GhTransientError';
  }
}

/**
 * Classify a failed gh invocation. Inspects message + stderr + node error fields:
 *   - 'unavailable': gh missing / unauthenticated -> degrade to scraper.
 *   - 'transient': network / 5xx / rate-limit / timeout -> preserve, don't report not-found.
 *   - 'not-found': gh ran cleanly but matched nothing.
 */
function classifyGhError(error: unknown): 'unavailable' | 'transient' | 'not-found' {
  const err = error as { message?: string; stderr?: string; code?: string; killed?: boolean };
  const text = `${err.message ?? ''}\n${err.stderr ?? ''}`;
  // execFile kills on timeout (killed=true / ETIMEDOUT) -> transient.
  if (err.killed || err.code === 'ETIMEDOUT') return 'transient';
  if (/HTTP 401|not logged|auth|login/i.test(text)) return 'unavailable';
  if (/HTTP 4(03|29)|HTTP 5\d\d|rate limit|ECONNRESET|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|timed? ?out|network|temporar/i.test(text)) {
    return 'transient';
  }
  return 'not-found';
}

/**
 * A repository whose remotes are not GitHub. `gh` exits 1 with
 * "none of the git remotes configured for this repository point to a known
 * GitHub host. To tell gh about a new GitHub host, please use `gh auth login`".
 */
const GH_REPO_MISMATCH_PATTERN = /none of the git remotes|no git remotes (found|configured)|known GitHub host/i;

/**
 * gh asked git in a folder that is not a repository. That is not "no PR":
 * nothing was searched. A remote project's stand-in is this shape when `--repo`
 * was omitted. Classified 'unavailable' so the linker degrades instead of
 * clearing the task's link.
 */
const GH_NOT_A_GIT_REPO_PATTERN = /not a git repository/i;

/**
 * gh rejected the argv itself (`unknown flag: --repo` on `gh api`, a usage
 * dump). That is not a search that found nothing. Classified unavailable so
 * the linker degrades instead of clearing the task's link.
 */
const GH_USAGE_ERROR_PATTERN = /unknown flag|Usage:/i;

/** Map a classified gh error to the throw the resolver paths use (null = swallow as not-found). */
function ghErrorToThrow(error: unknown): GhUnavailableError | GhTransientError | null {
  const message = error instanceof Error ? error.message : String(error);
  const text = `${message}\n${(error as { stderr?: string }).stderr ?? ''}`;
  // Tested BEFORE the classifier, because gh's repo-mismatch message ENDS with
  // "please use `gh auth login`" and so trips `classifyGhError`'s auth pattern -
  // which made a permanent host mismatch report as "gh is not authenticated"
  // and tell the user to re-login when gh was working perfectly.
  //
  // It stays classified 'unavailable', NOT 'not-found'. Once the registry's
  // ownership gate is in place this branch is only reachable when our own
  // remote read says GitHub owns the repo and gh disagrees (a submodule cwd, an
  // `insteadOf` rewrite, a host alias). gh did not run cleanly there, so a
  // clean 'not-found' would let pr-linking.ts CLEAR the task's link.
  if (GH_REPO_MISMATCH_PATTERN.test(text)) {
    return new GhUnavailableError(
      `This repository's git remotes do not point at a GitHub host, so gh cannot resolve a PR here.\n${message}`,
    );
  }
  if (GH_NOT_A_GIT_REPO_PATTERN.test(text)) {
    return new GhUnavailableError(
      `This folder is not a git repository, so gh cannot resolve a PR here.\n${message}`,
    );
  }
  if (GH_USAGE_ERROR_PATTERN.test(text)) {
    return new GhUnavailableError(
      `gh rejected the command, so it cannot resolve a PR here.\n${message}`,
    );
  }
  switch (classifyGhError(error)) {
    case 'unavailable':
      return new GhUnavailableError(`gh CLI not authenticated. Run: gh auth login\n${message}`);
    case 'transient':
      return new GhTransientError(`Temporary GitHub/gh error - try again.\n${message}`);
    default:
      return null;
  }
}

/**
 * What a PR read throws when gh's answer was unreadable. Fixed: the `SyntaxError` behind it
 * quotes gh's output, and this message reaches the Refresh PR toast and an agent's paste.
 */
const GH_OUTPUT_UNREADABLE = 'The GitHub CLI answered with output Kangentic could not read. Try again.';

/** What a PR read throws when gh exited cleanly and printed nothing. */
const GH_OUTPUT_EMPTY = 'The GitHub CLI answered with nothing. Try again.';

/**
 * The throw for a failed PR read (null = gh ran cleanly and found nothing). A gh that printed
 * nothing at all is transient and not reported (`isEmptyCliAnswer`). What gh never
 * said (output that will not parse, a throw of this client's own) is reported, then thrown as
 * transient, so the linker keeps the task's link rather than reading it as "no PR"
 * (`unclassified-defect.ts`). It is taken FIRST: `ghErrorToThrow` matches words like "login"
 * and "network" in the error's message, and a `SyntaxError`'s message quotes gh's output, so
 * output that happened to say one read as a signed-out gh and carried the output into the
 * thrown message. Then gh's own failure classifies as before. `output` is the stdout the read
 * tried to parse, when it got that far, and `run` who asked and how long gh ran.
 */
function ghReadFailureToThrow(
  error: unknown,
  stage: string,
  output?: string,
  run?: PrReadRun,
): GhUnavailableError | GhTransientError | null {
  if (isEmptyCliAnswer(error, output)) return new GhTransientError(GH_OUTPUT_EMPTY);
  if (reportUnclassifiedDefect(error, 'github', stage, output, run)) return new GhTransientError(GH_OUTPUT_UNREADABLE);
  return ghErrorToThrow(error);
}

/**
 * gh's own words for a refused sign-in: a 401, a signed-out gh, or a token
 * missing a scope. Read only on the import path; see `importGhErrorToThrow`.
 */
const GH_SIGN_IN_REFUSED_PATTERN = /HTTP 401|Bad credentials|not logged in|authentication token|gh auth login/i;

/** The fields of a failed exec that the import classifier reads, checked rather than cast. */
interface GhExecFailureFields {
  stderr: string;
  /** An errno string (`ENOENT`), the exit code as a number, or null after a kill. */
  code: string | number | null | undefined;
  killed: boolean;
}

function readGhExecFailure(error: unknown): GhExecFailureFields {
  if (typeof error !== 'object' || error === null) return { stderr: '', code: undefined, killed: false };
  const { stderr, code, killed } = error as { stderr?: unknown; code?: unknown; killed?: unknown };
  return {
    stderr: typeof stderr === 'string' ? stderr : '',
    code: typeof code === 'string' || typeof code === 'number' || code === null ? code : undefined,
    killed: killed === true,
  };
}

/** gh's `error:` line, or its first line when there is none. */
function ghStderrReasonLine(stderr: string): string | undefined {
  const lines = stderr.split('\n').map((line) => line.trim()).filter((line) => line.length > 0);
  return lines.find((line) => /^error\b/i.test(line)) ?? lines[0];
}

/**
 * The throw for a failed `gh` call on the import fetch (the Import dialog's
 * sync), the GitHub twin of the Azure DevOps client's `importAzErrorToThrow`
 * (Sentry DESKTOP-47). The default is the ORIGINAL error, not null: on import
 * a swallowed failure would read as an empty repository, and an unrecognized
 * gh failure is a defect that should still report.
 *
 * Classifies on gh's own answer (stderr, errno, the timeout kill) and never on
 * `message`: execFile's message opens with the command line, which carries the
 * repository and the search text, and `classifyGhError`'s bare `auth|login`
 * pattern would read a repository named `oauth-lib` as a sign-in failure.
 * gh also prints the request URL on stderr (`HTTP 404: Not Found (<url>)`),
 * so URLs are dropped from stderr before it is classified.
 *
 * That same bare pattern also matches gh's own answer for an owner that does
 * not exist ("Could not resolve to a User with the login of '<owner>'"), so an
 * `unavailable` stands here only when gh's words say the sign-in was refused.
 * The gate lives here and not in `classifyGhError`, which the PR resolvers share.
 */
function importGhErrorToThrow(error: unknown): unknown {
  const failure = readGhExecFailure(error);
  const stderrWithoutUrls = failure.stderr.replace(/https?:\/\/\S+/g, '');
  const classification = classifyGhError({ stderr: stderrWithoutUrls, code: failure.code, killed: failure.killed });
  const reason = ghStderrReasonLine(failure.stderr);
  const detail = reason ? `\n${reason}` : '';
  switch (classification) {
    case 'unavailable':
      if (!GH_SIGN_IN_REFUSED_PATTERN.test(stderrWithoutUrls)) return error;
      return new GhUnavailableError(`gh CLI is not signed in or lacks a scope. Run: gh auth login${detail}`);
    case 'transient':
      return new GhTransientError(`GitHub did not answer. Try again.${detail}`);
    default:
      return error;
  }
}

/**
 * `execGh` for the import fetch: a gh failure leaves as the classified
 * throw. Wraps the exec only, so a `JSON.parse` failure on gh's output still
 * reaches the reporter.
 */
async function execGhForImport(
  ghPath: string,
  args: string[],
  options: { timeout: number },
): Promise<{ stdout: string; stderr: string }> {
  try {
    return await execGh(ghPath, args, options);
  } catch (error: unknown) {
    throw importGhErrorToThrow(error);
  }
}

/** gh answered and refused to create a pull request. `output` is what it printed. */
export class GhPrCreateError extends Error {
  constructor(readonly output: string) {
    super('gh refused to create the pull request');
    this.name = 'GhPrCreateError';
  }
}

/**
 * The throw for a failed `gh pr create`. Classified on gh's own answer and never
 * on `message`, which opens with the command line: a title or a branch that says
 * "login" or "network" must not read as a sign-in or a connection failure.
 */
function createPrGhErrorToThrow(error: unknown): Error {
  const failure = readGhExecFailure(error);
  const stderrWithoutUrls = failure.stderr.replace(/https?:\/\/\S+/g, '');
  if (failure.code === 'ENOENT') return new GhUnavailableError('gh CLI not found. Install it from https://cli.github.com');
  if (failure.killed || failure.code === 'ETIMEDOUT') return new GhTransientError('GitHub did not answer.');
  if (GH_SIGN_IN_REFUSED_PATTERN.test(stderrWithoutUrls)) {
    return new GhUnavailableError('gh CLI is not signed in or lacks a scope. Run: gh auth login');
  }
  if (/HTTP 5\d\d|HTTP 429|rate limit|ECONNRESET|ENOTFOUND|EAI_AGAIN|could not resolve host|error connecting|connection (refused|reset|timed out)/i.test(stderrWithoutUrls)) {
    return new GhTransientError(ghStderrReasonLine(failure.stderr) ?? 'GitHub did not answer.');
  }
  return new GhPrCreateError(failure.stderr.trim() || 'gh exited with no message');
}

/** Raw PR shape from the REST endpoint `repos/{owner}/{repo}/commits/{sha}/pulls`. */
interface GhCommitPullRaw {
  number: number;
  html_url: string;
  state: string;          // 'open' | 'closed' (REST does not surface 'merged' here)
  draft?: boolean;
  merged_at?: string | null;
  merge_commit_sha?: string | null;
  maintainer_can_modify?: boolean;
  head?: { ref?: string; sha?: string; repo?: { full_name?: string } | null };
  base?: { ref?: string; repo?: { full_name?: string } | null };
  updated_at?: string;
}

/** Normalize a REST commit-pull object into the camelCase GhPrListItem shape. */
function normalizeCommitPull(raw: GhCommitPullRaw): GhPrListItem {
  const state: GhPrListItem['state'] = raw.merged_at ? 'MERGED' : (raw.state === 'closed' ? 'CLOSED' : 'OPEN');
  // A fork PR has a head repo distinct from the base repo (or a null head repo
  // when the fork was deleted). Same-repo PRs share the full_name.
  const headRepo = raw.head?.repo?.full_name ?? null;
  const baseRepo = raw.base?.repo?.full_name ?? null;
  const isCrossRepository = headRepo == null || (baseRepo != null && headRepo !== baseRepo);
  const [headOwner, headName] = (headRepo ?? '').split('/');
  return {
    ...(raw.head?.sha ? { headRefOid: raw.head.sha } : {}),
    headRepository: headOwner && headName ? { name: headName } : null,
    headRepositoryOwner: headOwner && headName ? { login: headOwner } : null,
    ...(typeof raw.maintainer_can_modify === 'boolean' ? { maintainerCanModify: raw.maintainer_can_modify } : {}),
    number: raw.number,
    url: raw.html_url,
    state,
    isDraft: raw.draft ?? false,
    headRefName: raw.head?.ref ?? '',
    baseRefName: raw.base?.ref ?? '',
    updatedAt: raw.updated_at ?? '',
    isCrossRepository,
    mergeCommitOid: raw.merge_commit_sha ?? undefined,
  };
}

/**
 * Shift an ISO 8601 instant back by one second, so a `since` filter whose
 * boundary may be exclusive still returns items that changed on the boundary
 * itself. An unparseable value is returned untouched rather than turned into an
 * epoch date, which would re-fetch the entire history.
 */
function rewindOneSecond(isoTimestamp: string): string {
  const parsed = new Date(isoTimestamp);
  if (Number.isNaN(parsed.getTime())) return isoTimestamp;
  return new Date(parsed.getTime() - 1000).toISOString();
}

export class GitHubImporter {
  private ghPath: string | null = null;
  private detectPromise: Promise<string | null> | null = null;

  /** Find the gh CLI binary path with caching. */
  async detect(): Promise<string | null> {
    if (this.ghPath) return this.ghPath;
    if (this.detectPromise) return this.detectPromise;

    this.detectPromise = this.performDetection();
    try {
      return await this.detectPromise;
    } finally {
      this.detectPromise = null;
    }
  }

  private async performDetection(): Promise<string | null> {
    try {
      const ghPath = await which('gh');
      this.ghPath = ghPath;
      return ghPath;
    } catch {
      return null;
    }
  }

  /** Check if gh CLI is authenticated. */
  async checkAuth(): Promise<{ authenticated: boolean; error?: string }> {
    const ghPath = await this.detect();
    if (!ghPath) {
      return { authenticated: false, error: translateText(msg`gh CLI not found. Install it from https://cli.github.com`) };
    }
    try {
      await execGh(ghPath, ['auth', 'status'], { timeout: COMMAND_TIMEOUT });
      return { authenticated: true };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      return { authenticated: false, error: `${translateText(msg`gh CLI not authenticated. Run: gh auth login`)}\n${message}` };
    }
  }

  /**
   * Resolve open/closed/merged PRs whose head ref matches `branchName`.
   * `named` names the repository without a checkout (`--repo` on `pr` / `run`).
   * Without it, `cwd` is the folder gh detects the repo from.
   *
   * Returns the raw list (caller disambiguates). Throws GhUnavailableError when
   * gh is missing/unauthenticated, GhTransientError when gh failed transiently or
   * its answer could not be read; returns [] when the query runs but finds no PR.
   */
  async resolvePRByBranch(cwd: string, branchName: string, named?: GhNamedRepository, caller?: PRLookupCaller): Promise<GhPrListItem[]> {
    const ghPath = await this.detect();
    if (!ghPath) {
      throw new GhUnavailableError('gh CLI not found. Install it from https://cli.github.com');
    }
    let stdout: string | undefined;
    const readRun = startPrReadRun(caller);
    try {
      ({ stdout } = await runGh(
        ghPath,
        [
          'pr', 'list',
          '--head', branchName,
          '--state', 'all',
          '--json', PR_JSON_FIELDS,
          '--limit', '30',
        ],
        { cwd, named, timeout: COMMAND_TIMEOUT, maxBuffer: PR_MAX_BUFFER },
      ));
      const parsed = JSON.parse(stdout) as GhPrListItem[];
      return Array.isArray(parsed) ? parsed : [];
    } catch (error: unknown) {
      // Auth/missing -> degrade to scraper; transient (network/5xx/timeout) or an
      // answer gh never gave (unparseable output, a throw of ours) -> preserve
      // link; anything else is a genuine "no PR" -> []. A folder that is not a
      // git repository is unavailable, not this branch.
      const toThrow = ghReadFailureToThrow(error, 'pr_by_branch', stdout, readRun());
      if (toThrow) throw toThrow;
      return [];
    }
  }

  /**
   * Resolve a single PR by its number via `gh pr view`. The exact, branch-independent
   * anchor used to refresh an already-linked PR's state.
   *
   * Throws GhUnavailableError when gh is missing/unauthenticated, GhTransientError
   * when gh failed transiently or its answer could not be read; returns null when
   * the number no longer resolves (deleted/wrong repo).
   */
  async resolvePRByNumber(cwd: string, prNumber: number, named?: GhNamedRepository, caller?: PRLookupCaller): Promise<GhPrListItem | null> {
    const ghPath = await this.detect();
    if (!ghPath) {
      throw new GhUnavailableError('gh CLI not found. Install it from https://cli.github.com');
    }
    let stdout: string | undefined;
    const readRun = startPrReadRun(caller);
    try {
      ({ stdout } = await runGh(
        ghPath,
        [
          'pr', 'view', String(prNumber),
          '--json', PR_JSON_FIELDS,
        ],
        { cwd, named, timeout: COMMAND_TIMEOUT, maxBuffer: PR_MAX_BUFFER },
      ));
      return JSON.parse(stdout) as GhPrListItem;
    } catch (error: unknown) {
      const toThrow = ghReadFailureToThrow(error, 'pr_by_number', stdout, readRun());
      if (toThrow) throw toThrow;
      return null;
    }
  }

  /**
   * Issue `issueNumber`'s title, for a task's issue link (#1317). `repository` is
   * `[host/]owner/repo`, so gh needs no checkout and reads the same way for a
   * remote project. Throws like `resolvePRByNumber`; null when the number does
   * not resolve to an issue there.
   */
  async viewIssue(repository: string, issueNumber: string): Promise<{ title: string } | null> {
    if (!/^\d{1,9}$/.test(issueNumber) || repository.startsWith('-')) return null;
    const ghPath = await this.detect();
    if (!ghPath) {
      throw new GhUnavailableError('gh CLI not found. Install it from https://cli.github.com');
    }
    let stdout: string | undefined;
    try {
      ({ stdout } = await execGh(
        ghPath,
        ['issue', 'view', issueNumber, '--repo', repository, '--json', 'title'],
        { timeout: COMMAND_TIMEOUT, maxBuffer: PR_MAX_BUFFER },
      ));
      const parsed = JSON.parse(stdout) as { title?: unknown };
      return typeof parsed.title === 'string' ? { title: parsed.title } : null;
    } catch (error: unknown) {
      const toThrow = ghReadFailureToThrow(execFailureWithoutCommandLine(error), 'issue_by_number', stdout);
      if (toThrow) throw toThrow;
      return null;
    }
  }

  /**
   * PR `prNumber`'s page and full check rollup, for the Checks list. Raw GitHub
   * vocabulary; the PR connector normalizes it. Throws like `resolvePRByNumber`,
   * so an answer that could not be read keeps the list the user last saw; null
   * when the number no longer resolves.
   */
  async viewPullRequestChecks(cwd: string, prNumber: number, named?: GhNamedRepository): Promise<GhPrChecks | null> {
    const ghPath = await this.detect();
    if (!ghPath) {
      throw new GhUnavailableError('gh CLI not found. Install it from https://cli.github.com');
    }
    let stdout: string | undefined;
    try {
      ({ stdout } = await runGh(
        ghPath,
        ['pr', 'view', String(prNumber), '--json', 'url,statusCheckRollup'],
        { cwd, named, timeout: COMMAND_TIMEOUT, maxBuffer: PR_MAX_BUFFER },
      ));
      return JSON.parse(stdout) as GhPrChecks;
    } catch (error: unknown) {
      const toThrow = ghReadFailureToThrow(error, 'pr_checks', stdout);
      if (toThrow) throw toThrow;
      return null;
    }
  }

  /**
   * Create a pull request and return its URL. `--repo` and `--head` name both
   * sides, so gh reads no checkout and neither pushes nor forks. Every value
   * rides `--flag=value`, so one that starts with a dash is never an option.
   */
  async createPullRequest(input: {
    repository: string;
    head: string;
    base: string;
    title: string;
    bodyFile: string;
    draft: boolean;
  }): Promise<string> {
    const ghPath = await this.detect();
    if (!ghPath) {
      throw new GhUnavailableError('gh CLI not found. Install it from https://cli.github.com');
    }
    try {
      const { stdout } = await execGh(
        ghPath,
        [
          'pr', 'create',
          `--repo=${input.repository}`,
          `--head=${input.head}`,
          `--base=${input.base}`,
          `--title=${input.title}`,
          `--body-file=${input.bodyFile}`,
          ...(input.draft ? ['--draft'] : []),
        ],
        { timeout: CREATE_PR_TIMEOUT, maxBuffer: PR_MAX_BUFFER },
      );
      return stdout.trim();
    } catch (error: unknown) {
      throw createPrGhErrorToThrow(error);
    }
  }

  /**
   * The log of an Actions job's failed steps (`gh run view --job <id>
   * --log-failed`), raw. Each line is `<job>\t<step>\t<timestamp> <text>`, and gh
   * documents that it may name the step `UNKNOWN STEP` and return the whole job
   * log, so the caller keys on error markers, never step names. A failed job's
   * log runs to about 100 KB; the buffer and timeout leave room for far more.
   * Null when gh cannot read it (expired logs, a job it cannot find). A throw of
   * this client's own is reported and thrown as transient, like the PR reads.
   */
  async viewJobFailedLog(cwd: string, jobId: string, named?: GhNamedRepository): Promise<string | null> {
    const ghPath = await this.detect();
    if (!ghPath) {
      throw new GhUnavailableError('gh CLI not found. Install it from https://cli.github.com');
    }
    try {
      const { stdout } = await runGh(
        ghPath,
        ['run', 'view', '--job', jobId, '--log-failed'],
        { cwd, named, timeout: JOB_LOG_TIMEOUT, maxBuffer: JOB_LOG_MAX_BUFFER },
      );
      return stdout;
    } catch (error: unknown) {
      // Raw text, so nothing here parses: only a throw of ours is never gh's answer.
      const toThrow = ghReadFailureToThrow(error, 'job_log');
      if (toThrow) throw toThrow;
      return null;
    }
  }

  /**
   * The viewer's merge bypass for PR `prNumber` and the base branch's required
   * status checks, in one GraphQL call. `named` fills `{owner}` / `{repo}` via
   * `GH_REPO` and `--hostname`; without it, gh reads them from the repo at
   * `cwd`. See `GhMergeBypass` for
   * what each field means and `MERGE_BYPASS_QUERY` for why the rule is read off
   * `baseRef`.
   *
   * `null` for ANY failure (gh missing, unauthenticated, transient, a payload
   * without a boolean at the expected path, a PR the repo does not have). It
   * never throws and never routes through `ghErrorToThrow`: this is an
   * enrichment of a resolve that already succeeded, and a throw here would fail
   * that resolve and freeze `pr_state` for the sweep. The cause is warned once
   * per distinct message. A readable bypass with an UNREADABLE rule is not a
   * failure: it answers with `requiredStatusCheckContexts: null`, which the
   * connector reads as "fall back to the rollup alone".
   */
  async resolveMergeBypass(cwd: string, prNumber: number, named?: GhNamedRepository): Promise<GhMergeBypass | null> {
    // Embedded verbatim in the typed `-F number=` argument.
    if (!Number.isInteger(prNumber) || prNumber <= 0) return null;
    const ghPath = await this.detect();
    if (!ghPath) return null;
    try {
      const { stdout } = await runGh(
        ghPath,
        [
          'api', 'graphql',
          '-F', 'owner={owner}',
          '-F', 'name={repo}',
          '-F', `number=${prNumber}`,
          '-f', `query=${MERGE_BYPASS_QUERY}`,
        ],
        { cwd, named, timeout: COMMAND_TIMEOUT },
      );
      const parsed = JSON.parse(stdout) as GhMergeBypassRaw | null;
      const pullRequest = parsed?.data?.repository?.pullRequest;
      if (typeof pullRequest?.viewerCanMergeAsAdmin !== 'boolean') return null;
      const classicRule = pullRequest.baseRef?.branchProtectionRule;
      return {
        viewerCanMergeAsAdmin: pullRequest.viewerCanMergeAsAdmin,
        requiredStatusCheckContexts: readRequiredContexts(classicRule?.requiredStatusCheckContexts),
        branchHasNoClassicRule: classicRule === null,
      };
    } catch (error: unknown) {
      warnBypassProbeOnce(prNumber, describeGhFailure(error));
      return null;
    }
  }

  /**
   * The viewer's permission on PR `prNumber`'s head repository, GraphQL's raw
   * `RepositoryPermission` (`ADMIN`, `MAINTAIN`, `WRITE`, `TRIAGE`, `READ`), or
   * null for a deleted fork and for ANY failure. Never throws, for the reason
   * `resolveMergeBypass` gives. The connector asks only for a fork PR whose
   * author turned off edits by maintainers, since a viewer who can write to the
   * fork (its owner, an org member, a collaborator) can push there anyway.
   */
  async resolveHeadRepositoryPermission(cwd: string, prNumber: number, named?: GhNamedRepository): Promise<string | null> {
    if (!Number.isInteger(prNumber) || prNumber <= 0) return null;
    const ghPath = await this.detect();
    if (!ghPath) return null;
    try {
      const { stdout } = await runGh(
        ghPath,
        [
          'api', 'graphql',
          '-F', 'owner={owner}',
          '-F', 'name={repo}',
          '-F', `number=${prNumber}`,
          '-f', `query=${HEAD_PERMISSION_QUERY}`,
        ],
        { cwd, named, timeout: COMMAND_TIMEOUT },
      );
      const parsed = JSON.parse(stdout) as GhHeadPermissionRaw | null;
      const permission = parsed?.data?.repository?.pullRequest?.headRepository?.viewerPermission;
      return typeof permission === 'string' ? permission : null;
    } catch (error: unknown) { // report-ok: an unread permission is null, which offers Push as a host that does not say; a refused push then shows git's reason
      warnBypassProbeOnce(prNumber, describeGhFailure(error));
      return null;
    }
  }

  /**
   * The status checks `baseRefName`'s classic protection requires, from the
   * repo at `cwd`. `{ contexts: null }` is a real answer meaning "no readable
   * rule" (an unprotected branch, a repo on rulesets, a ref that does not
   * exist); `null` is a failure (gh missing, unauthenticated, transient, an
   * unreadable payload). Never throws, for the reason `resolveMergeBypass`
   * gives: it enriches a resolve that already succeeded. The cause is warned
   * once per distinct message.
   */
  async resolveRequiredStatusChecks(
    cwd: string,
    baseRefName: string,
    named?: GhNamedRepository,
  ): Promise<{ contexts: string[] | null } | null> {
    // Embedded verbatim in the `-F ref=` argument; an empty or option-shaped
    // name is never a real branch.
    if (!baseRefName || baseRefName.startsWith('-')) return null;
    const ghPath = await this.detect();
    if (!ghPath) return null;
    try {
      const { stdout } = await runGh(
        ghPath,
        [
          'api', 'graphql',
          '-F', 'owner={owner}',
          '-F', 'name={repo}',
          '-f', `ref=refs/heads/${baseRefName}`,
          '-f', `query=${REQUIRED_STATUS_CHECKS_QUERY}`,
        ],
        { cwd, named, timeout: COMMAND_TIMEOUT },
      );
      const parsed = JSON.parse(stdout) as GhRequiredStatusChecksRaw | null;
      const repositoryPayload = parsed?.data?.repository;
      // No repository object at all is an answer this code cannot read, not
      // "no rule": a rule-less branch still carries `repository`.
      if (repositoryPayload == null) return null;
      return { contexts: readRequiredContexts(repositoryPayload.ref?.branchProtectionRule?.requiredStatusCheckContexts) };
    } catch (error: unknown) {
      warnRequiredChecksOnce(baseRefName, describeGhFailure(error));
      return null;
    }
  }

  /**
   * What the active rulesets impose on `baseRefName`, from the repo at `cwd`.
   * See `GhBranchRules`. `null` for any failure, including a payload this code
   * cannot read. Never throws, for the reason `resolveMergeBypass` gives. The
   * name is URL-encoded because a branch such as `release/1.0` is one path
   * segment here (measured: the encoded form matches a `release/*` ruleset).
   */
  async resolveBranchRules(cwd: string, baseRefName: string, named?: GhNamedRepository): Promise<GhBranchRules | null> {
    // Embedded in the endpoint argument; an empty or option-shaped name is
    // never a real branch.
    if (!baseRefName || baseRefName.startsWith('-')) return null;
    const ghPath = await this.detect();
    if (!ghPath) return null;
    try {
      const { stdout } = await runGh(
        ghPath,
        ['api', `repos/{owner}/{repo}/rules/branches/${encodeURIComponent(baseRefName)}?per_page=${BRANCH_RULES_PAGE_SIZE}`],
        { cwd, named, timeout: COMMAND_TIMEOUT },
      );
      return readBranchRules(JSON.parse(stdout));
    } catch (error: unknown) {
      warnRulesetReadOnce(`base "${baseRefName}"`, describeGhFailure(error));
      return null;
    }
  }

  /**
   * The viewer's `current_user_can_bypass` on one ruleset, from the repo at
   * `cwd`. `{ currentUserCanBypass: null }` is a real answer (GitHub reports
   * null, or a value this code does not know); `null` is a failure. The repo
   * endpoint serves an organization's ruleset too (measured). Never throws, for
   * the reason `resolveMergeBypass` gives.
   */
  async resolveRulesetBypass(
    cwd: string,
    rulesetId: number,
    named?: GhNamedRepository,
  ): Promise<{ currentUserCanBypass: GhRulesetBypassMode | null } | null> {
    // Embedded verbatim in the endpoint argument.
    if (!Number.isInteger(rulesetId) || rulesetId <= 0) return null;
    const ghPath = await this.detect();
    if (!ghPath) return null;
    try {
      const { stdout } = await runGh(
        ghPath,
        ['api', `repos/{owner}/{repo}/rulesets/${rulesetId}`],
        { cwd, named, timeout: COMMAND_TIMEOUT },
      );
      const parsed = JSON.parse(stdout) as { current_user_can_bypass?: unknown } | null;
      const mode = parsed?.current_user_can_bypass;
      return { currentUserCanBypass: isRulesetBypassMode(mode) ? mode : null };
    } catch (error: unknown) {
      warnRulesetReadOnce(`ruleset ${rulesetId}`, describeGhFailure(error));
      return null;
    }
  }

  /**
   * Resolve PRs associated with a commit SHA via the REST endpoint
   * `repos/{owner}/{repo}/commits/{sha}/pulls`. `{owner}/{repo}` fill from
   * `GH_REPO` and `--hostname` when `named` is given, otherwise from the remote
   * of the repo at `cwd`.
   *
   * Returns the list normalized to GhPrListItem (caller disambiguates). Throws
   * GhUnavailableError when gh is missing/unauthenticated, GhTransientError when
   * gh failed transiently or its answer could not be read; returns [] otherwise.
   */
  async resolvePRByCommit(cwd: string, commitSha: string, named?: GhNamedRepository, caller?: PRLookupCaller): Promise<GhPrListItem[]> {
    const ghPath = await this.detect();
    if (!ghPath) {
      throw new GhUnavailableError('gh CLI not found. Install it from https://cli.github.com');
    }
    let stdout: string | undefined;
    const readRun = startPrReadRun(caller);
    try {
      ({ stdout } = await runGh(
        ghPath,
        ['api', `repos/{owner}/{repo}/commits/${commitSha}/pulls`],
        { cwd, named, timeout: COMMAND_TIMEOUT },
      ));
      const parsed = JSON.parse(stdout) as GhCommitPullRaw[];
      return Array.isArray(parsed) ? parsed.map(normalizeCommitPull) : [];
    } catch (error: unknown) {
      const toThrow = ghReadFailureToThrow(error, 'pr_by_commit', stdout, readRun());
      if (toThrow) throw toThrow;
      return [];
    }
  }

  /** Fetch issues from a GitHub repository using gh api. */
  async fetchIssues(
    repository: string,
    page: number,
    perPage: number,
    searchQuery?: string,
    state?: string,
    since?: string,
  ): Promise<{ issues: GitHubIssueRaw[]; hasNextPage: boolean }> {
    const ghPath = await this.detect();
    if (!ghPath) throw new RefusalError('gh CLI not found');

    const issueState = state ?? 'open';

    // Use gh api for proper pagination support
    const queryParams = new URLSearchParams({
      state: issueState,
      page: String(page),
      per_page: String(perPage),
      sort: 'updated',
      direction: 'desc',
    });
    // GitHub's REST issues endpoint filters on `updated_at` against `since`, but
    // documents the boundary as "after", where Azure DevOps's WIQL clause is an
    // explicit `>=`. Both adapters feed the same MAX(remote_updated_at) watermark,
    // so the two have to agree. Rewinding one second makes this side inclusive
    // whichever way GitHub's boundary actually falls: GitHub timestamps have
    // one-second resolution, so an item updated in the same second as the watermark
    // would otherwise be skipped by every later incremental fetch. The cost is
    // re-fetching at most one second of items, which upserts idempotently - the
    // same trade the Azure DevOps side already takes deliberately.
    if (since) queryParams.set('since', rewindOneSecond(since));

    if (searchQuery) {
      // Use the GitHub search API for text queries
      const searchParams = new URLSearchParams({
        q: `repo:${repository} is:issue ${issueState !== 'all' ? `is:${issueState}` : ''} ${searchQuery}`.trim(),
        page: String(page),
        per_page: String(perPage),
      });

      const { stdout } = await execGhForImport(
        ghPath,
        ['api', `search/issues?${searchParams.toString()}`, '--jq', '.items'],
        { timeout: COMMAND_TIMEOUT },
      );

      const issues = JSON.parse(stdout) as GitHubIssueRaw[];
      // Filter out pull requests (GitHub search API includes them)
      const filteredIssues = issues.filter((issue) => !issue.pull_request);
      return {
        issues: filteredIssues,
        hasNextPage: filteredIssues.length >= perPage,
      };
    }

    const { stdout } = await execGhForImport(
      ghPath,
      ['api', `repos/${repository}/issues?${queryParams.toString()}`],
      { timeout: COMMAND_TIMEOUT },
    );

    const issues = JSON.parse(stdout) as GitHubIssueRaw[];
    // GitHub issues API also returns pull requests - filter them out
    const filteredIssues = issues.filter((issue) => !issue.pull_request);
    return {
      issues: filteredIssues,
      hasNextPage: issues.length >= perPage,
    };
  }

  /** Fetch all items from a GitHub Project using gh project item-list. */
  async fetchProjectItems(
    owner: string,
    projectNumber: number,
  ): Promise<{ items: GitHubProjectItemRaw[] }> {
    const ghPath = await this.detect();
    if (!ghPath) throw new RefusalError('gh CLI not found');

    const { stdout } = await execGhForImport(
      ghPath,
      ['project', 'item-list', String(projectNumber), '--owner', owner, '--format', 'json', '--limit', '500'],
      { timeout: 30_000 },
    );

    const parsed = JSON.parse(stdout) as { items: GitHubProjectItemRaw[]; totalCount: number };
    // Filter out pull requests - keep issues and draft issues (drafts have no content)
    const filteredItems = parsed.items.filter(
      (item) => !item.content?.type || item.content.type !== 'PullRequest',
    );
    return { items: filteredItems };
  }

  /** Check if gh CLI has the project scope for GitHub Projects access. */
  async checkProjectScope(): Promise<{ hasScope: boolean; error?: string }> {
    const ghPath = await this.detect();
    if (!ghPath) return { hasScope: false, error: translateText(msg`gh CLI not found`) };
    try {
      // Try listing projects for current user - will fail if no project scope
      await execGh(ghPath, ['project', 'list', '--owner', '@me', '--limit', '1', '--format', 'json'], { timeout: COMMAND_TIMEOUT });
      return { hasScope: true };
    } catch (error: unknown) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('scope') || message.includes('permission') || message.includes('401')) {
        return { hasScope: false, error: translateText(msg`GitHub Projects requires the "project" scope. Run: gh auth refresh -s project`) };
      }
      // If it fails for another reason (e.g., no projects), that's fine
      return { hasScope: true };
    }
  }

  /** Map raw GitHub issues to ExternalIssue format, marking already-imported ones. */
  mapToExternalIssues(
    rawIssues: GitHubIssueRaw[],
    alreadyImportedIds: Set<string>,
  ): ExternalIssue[] {
    return rawIssues.map((issue) => {
      const externalId = String(issue.number);
      const body = issue.body ?? '';
      return {
        externalId,
        externalSource: 'github_issues' as const,
        externalUrl: issue.html_url,
        title: issue.title,
        body,
        labels: issue.labels.map((label) => label.name),
        assignee: issue.assignee?.login ?? null,
        state: issue.state,
        stateCategory: issue.state === 'closed' ? 'closed' : 'open',
        createdAt: issue.created_at,
        updatedAt: issue.updated_at,
        alreadyImported: alreadyImportedIds.has(externalId),
        attachmentCount: extractInlineImageUrls(body).length,
      };
    });
  }

  /** Map raw GitHub Project items to ExternalIssue format. */
  mapProjectItemsToExternalIssues(
    items: GitHubProjectItemRaw[],
    alreadyImportedIds: Set<string>,
  ): ExternalIssue[] {
    return items.map((item) => {
      const externalId = item.id;
      const body = item.content?.body ?? '';
      const labels = item.labels ?? [];
      const assignee = item.assignees && item.assignees.length > 0 ? item.assignees[0] : null;
      return {
        externalId,
        externalSource: 'github_projects' as const,
        externalUrl: item.content?.url ?? '',
        title: item.title,
        body,
        labels,
        assignee,
        state: item.status ?? 'unknown',
        // GitHub Projects statuses are freeform columns, not an open/closed axis,
        // and the Import dialog hides the state toggle for projects, so every item
        // stays in the 'open' bucket and always shows under the default filter.
        stateCategory: 'open',
        createdAt: item.content?.createdAt ?? new Date().toISOString(),
        updatedAt: item.content?.updatedAt ?? new Date().toISOString(),
        alreadyImported: alreadyImportedIds.has(externalId),
        attachmentCount: extractInlineImageUrls(body).length,
      };
    });
  }

  /** Download inline images from a markdown body, respecting size limits and concurrency. */
  async downloadInlineImages(markdownBody: string): Promise<{
    attachments: DownloadedAttachment[];
    skippedCount: number;
  }> {
    const imageUrls = extractInlineImageUrls(markdownBody);
    if (imageUrls.length === 0) {
      return { attachments: [], skippedCount: 0 };
    }

    const attachments: DownloadedAttachment[] = [];
    let skippedCount = 0;

    // Process in batches for concurrency limiting
    for (let batchStart = 0; batchStart < imageUrls.length; batchStart += DOWNLOAD_CONCURRENCY) {
      const batch = imageUrls.slice(batchStart, batchStart + DOWNLOAD_CONCURRENCY);
      const results = await Promise.allSettled(
        batch.map((imageInfo) => downloadFile(imageInfo.url, imageInfo.filename)),
      );

      for (const result of results) {
        if (result.status === 'fulfilled' && result.value) {
          attachments.push(result.value);
        } else {
          skippedCount++;
        }
      }
    }

    return { attachments, skippedCount };
  }

  invalidateCache(): void {
    this.ghPath = null;
    this.detectPromise = null;
  }
}

