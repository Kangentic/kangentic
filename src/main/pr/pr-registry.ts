/**
 * PR connector registry - the platform-agnostic dispatch layer. The rest of the
 * codebase calls these functions without knowing which providers are registered:
 *
 *   matchesPRCommand(detail)  - flag a Bash command as a PR command (activity)
 *   detectPR(scrollback)      - extract a PR URL from terminal scrollback
 *   resolvePR*(...)           - authoritative provider lookups (CLI / API)
 *
 * To add a provider: implement the `PRConnector` contract under
 * `adapters/<provider>/`, then import it and add it to the `connectors` array
 * below. Keep all provider-specific logic inside its adapter - no provider-name
 * branching here (mirrors .claude/rules/agent-adapters-boundary.md).
 *
 * `matchesRemote` is REQUIRED on the contract and is the reason a second
 * provider can exist at all: the `resolvePR*` functions dispatch only to the
 * connectors that OWN the repo's remote, so a connector whose CLI is missing
 * can neither pre-empt the owner nor let an unowned repo report a clean
 * "no PR" - which `pr-linking.ts` would act on by CLEARING the task's link.
 * The dispatch rules live in `shared/pr-dispatch.ts`; read its header before
 * changing them.
 */

import type { PRConnector, DetectedPR, ResolvedPR, PRResolveOptions, PRCheck, PRChecks, PRCreateInput, PRCreated, PRCreateBlock } from './shared/pr-connector';
import { UNNAMED_FORK_REPOSITORY } from './shared/pr-connector';
import { prReporter } from './pr-report';
import { PRResolverUnavailableError } from './shared/pr-errors';
import { dispatchResolve, selectOwningConnectors, type ResolveKind } from './shared/pr-dispatch';
import { readRemoteUrls, readRemotes } from '../git/git-remotes';
import { gitHubPRConnector } from './adapters/github/github-connector';
import { azureDevOpsPRConnector } from './adapters/azure-devops/azure-devops-connector';
import { gitLabMRConnector } from './adapters/gitlab/gitlab-connector';
import { bitbucketPRConnector } from './adapters/bitbucket/bitbucket-connector';

// Re-export the contract + errors so consumers have a single import surface.
export type { PRConnector, DetectedPR, ResolvedPR, PRState, PRMergeReadiness, PRResolveOptions, PRLookupCaller } from './shared/pr-connector';
export { PRCreateError, PRResolverUnavailableError, PRResolverTransientError, PRSignInRequiredError } from './shared/pr-errors';

// --- Registry: add new providers here ---
const connectors: PRConnector[] = [
  gitHubPRConnector,
  azureDevOpsPRConnector,
  gitLabMRConnector,
  bitbucketPRConnector,
];

/**
 * The registered connectors, read-only, so `tests/unit/pr-connector-gate.test.ts`
 * can assert over the REAL array rather than a hand-maintained copy. That guard
 * is the CI backstop for `matchesRemote`: the contract can require the member
 * but not that it discriminates, and a connector that claims every remote
 * silently re-opens the clean-miss link wipe this whole layer prevents.
 * Not for dispatch - callers use the functions below.
 */
export const registeredPRConnectors: readonly PRConnector[] = connectors;

// --- Platform-agnostic API ---

/** Check if a Bash command detail matches any registered PR connector. */
export function matchesPRCommand(commandDetail: string): boolean {
  return connectors.some((connector) => connector.matchesCommand(commandDetail));
}

/**
 * Try all registered connectors against scrollback, return first match.
 *
 * Deliberately NOT remote-gated: it takes no cwd, it is the DEGRADATION
 * fallback used precisely when the resolver could not run (often because the
 * remotes were unreadable, so there would be nothing to gate on), and it only
 * ever ADDS a link - which blocks the link-clearing path rather than arming it.
 * Connectors' URL patterns are host-specific and disjoint, so first-match is
 * unambiguous.
 */
export function detectPR(scrollback: string): DetectedPR | null {
  for (const connector of connectors) {
    const result = connector.extract(scrollback);
    if (result) return result;
  }
  return null;
}

/** Shared plumbing for the three resolve functions: read the remotes once, then dispatch. */
async function resolveVia(
  repoCwd: string,
  kind: ResolveKind,
  invoke: (connector: PRConnector) => Promise<ResolvedPR | null>,
): Promise<ResolvedPR | null> {
  return dispatchResolve({
    connectors,
    remoteUrls: await readRemoteUrls(repoCwd),
    repoCwd,
    kind,
    invoke,
  });
}

/**
 * Authoritatively resolve the PR for a branch via the connectors that own this
 * repo's remote. Throws `PRResolverUnavailableError` / `PRResolverTransientError`
 * when no owning connector could complete a check, so the caller degrades to
 * `detectPR` instead of treating it as "no PR".
 */
export async function resolvePRForBranch(
  repoCwd: string,
  branchName: string,
  baseBranch?: string,
  options?: PRResolveOptions,
): Promise<ResolvedPR | null> {
  // Non-null asserted: dispatchResolve only invokes connectors it filtered on `kind`.
  return resolveVia(repoCwd, 'resolveForBranch', (connector) =>
    connector.resolveForBranch!(repoCwd, branchName, baseBranch, options),
  );
}

/**
 * Resolve a PR by number via the connectors that own this repo's remote.
 * `options` is forwarded untouched (see `PRResolveOptions`); a caller that only
 * needs the PR's state, like `local-only-commits.ts`, omits it.
 */
export async function resolvePRByNumber(
  repoCwd: string,
  prNumber: number,
  options?: PRResolveOptions,
): Promise<ResolvedPR | null> {
  return resolveVia(repoCwd, 'resolveByNumber', (connector) =>
    connector.resolveByNumber!(repoCwd, prNumber, options),
  );
}

/** The connector whose platform a pull request URL is on, with the repository it names. */
function pullRequestOwner(url: string): { connector: PRConnector; repository: string } | null {
  for (const connector of connectors) {
    const repository = connector.pullRequestRepository?.(url) ?? null;
    if (repository) return { connector, repository };
  }
  return null;
}

/**
 * Whether a task's own PR lives in a repository none of the project's remotes
 * name (#1369): a PR the task sent to another repository, made its own through
 * `kangentic_link_pr`. Such a PR is read by its URL alone. Its number means
 * nothing to the project's repository, where it names an unrelated PR or none,
 * and a miss there would clear the link.
 *
 * Every remote counts, not only `origin`: in a fork checkout `origin` is the
 * fork and the PRs go to `upstream`, and those are the project's own.
 *
 * False when it cannot be told: a URL no connector reads, a connector that
 * cannot read a remote's repository, or remotes that could not be read (`null`)
 * or are empty. The ladder then runs as it always has, and its own degrade keeps
 * an unreadable remote from clearing anything. Pure.
 */
export function isForeignPullRequest(url: string, remoteUrls: readonly string[] | null): boolean {
  const owner = pullRequestOwner(url);
  if (!owner?.connector.remoteRepository || !remoteUrls || remoteUrls.length === 0) return false;
  const { connector, repository } = owner;
  return !remoteUrls.some((remoteUrl) => connector.remoteRepository?.(remoteUrl) === repository);
}

/** {@link isForeignPullRequest} for the repository at `repoCwd`. Never throws: `readRemoteUrls` never rejects. */
export async function pullRequestIsForeignTo(url: string, repoCwd: string): Promise<boolean> {
  return isForeignPullRequest(url, await readRemoteUrls(repoCwd));
}

/**
 * Resolve a pull request by its URL, through the connector whose platform the
 * URL is on rather than the one owning the project's remote (#1369). Throws
 * `PRResolverUnavailableError` when no connector reads that URL, so the caller
 * degrades and keeps the link instead of clearing it.
 */
export async function resolvePRByUrl(url: string, repoCwd: string, options?: PRResolveOptions): Promise<ResolvedPR | null> {
  const owner = pullRequestOwner(url);
  if (!owner?.connector.resolveByUrl) {
    throw new PRResolverUnavailableError('No connector reads this pull request by its URL.');
  }
  return owner.connector.resolveByUrl(url, repoCwd, options);
}

/**
 * Whether a registered connector reads this URL as one of its platform's pull
 * requests. Pure. Unlike `isPullRequestLink` (`shared/issue-links/issue-reference.ts`),
 * which reads the hosts an issue link names (the public ones and the servers it
 * is handed), this asks the connectors, so every connector's own hosts count.
 */
export function isConnectorPullRequestUrl(url: string): boolean {
  return pullRequestOwner(url) !== null;
}

/**
 * Can the commit anchor be TRUSTED for this repo? True only when every owning
 * connector that implements `resolveByCommit` declares
 * `verifiesCommitOwnership`, so a repo owned by a connector that does not (or
 * that forgot to say) keeps the commit tier switched off rather than leaning on
 * the linker's cheap base-relative gate to catch a mislink it cannot see.
 *
 * Conservative on every uncertain path: unreadable remotes, no owning
 * connector, and no commit-capable owner all answer false. NEVER THROWS, unlike
 * the resolvers - a degrade here would be indistinguishable from "the commit
 * tier is not available", and the tiers below it must still run. That rests on
 * `readRemoteUrls` never rejecting and `matchesRemote` being synchronous and
 * pure; both are pinned in `git-remotes.test.ts` and `pr-connector-gate.test.ts`.
 *
 * Call it with the SAME `repoCwd` the commit dispatch will use, and select
 * owners the same way `dispatchResolve` does for `resolveByCommit`
 * (`allowSecondaryFallback: true`). A gate that judged a different repo path or
 * a different owner set would answer about connectors the tier never reaches.
 * Sharing the path also makes it free: `readRemoteUrls` caches on the resolved
 * path, so the gate warms the entry `resolvePRByCommit` reads a line later.
 */
export async function commitAnchorSelfVerifies(repoCwd: string): Promise<boolean> {
  const remoteUrls = await readRemoteUrls(repoCwd);
  if (!remoteUrls) return false;
  const owners = selectOwningConnectors(connectors, remoteUrls, { allowSecondaryFallback: true });
  const capable = owners.filter((connector) => connector.resolveByCommit);
  return capable.length > 0 && capable.every((connector) => connector.verifiesCommitOwnership === true);
}

/** Builds web links to one repository's commits; see {@link commitWebLinks}. */
export interface CommitWebLinks {
  /** The connector's platform name, for the link's tooltip ("Open on GitHub"). */
  providerName: string;
  url(sha: string): string | null;
}

/**
 * Web links to the commits of the repository at `repoCwd`, from the connector
 * that owns its PRIMARY remote (`origin` first), or null when none does or the
 * remotes cannot be read. Only the primary remote is consulted, so a repo
 * whose `origin` no connector owns never links to an `upstream`'s pages.
 * Whether a given commit has been pushed is the caller's check. NEVER THROWS:
 * `readRemoteUrls` never rejects and `commitWebUrl` is pure.
 */
export async function commitWebLinks(repoCwd: string): Promise<CommitWebLinks | null> {
  const remoteUrls = await readRemoteUrls(repoCwd);
  if (!remoteUrls || remoteUrls.length === 0) return null;
  const primary = remoteUrls.slice(0, 1);
  const owner = selectOwningConnectors(connectors, primary, { allowSecondaryFallback: false })
    .find((connector) => connector.commitWebUrl);
  if (!owner?.commitWebUrl) return null;
  const build = owner.commitWebUrl.bind(owner);
  return { providerName: owner.name, url: (sha) => build(primary, sha) };
}

/**
 * Where a fork PR's head lives, for the checkout at `repoCwd`: a remote that
 * already points at the head repository (the fork owner's own clone) by name,
 * else the head repository's git URL built from the PRIMARY remote's host and
 * protocol by the connector that owns it. Null when neither can be told. NEVER
 * THROWS: `readRemoteUrls` never rejects and `headRepositoryUrl` is pure.
 */
export async function pullRequestHeadLocation(
  repoCwd: string,
  repository: string,
): Promise<{ remote: string } | { url: string } | null> {
  // Every builder refuses the marker's shape today; this keeps a new one from building a URL out of it.
  if (repository === UNNAMED_FORK_REPOSITORY) return null;
  const remotes = await readRemotes(repoCwd);
  if (!remotes || remotes.length === 0) return null;
  const owner = selectOwningConnectors(connectors, [remotes[0].url], { allowSecondaryFallback: false })[0];
  const url = owner?.headRepositoryUrl?.(remotes[0].url, repository) ?? null;
  if (!owner || !url) return null;
  // Keys carry the host on some platforms, so compare the built URL's key, not the bare path.
  const wanted = owner.remoteRepository?.(url) ?? null;
  const matching = wanted === null ? undefined : remotes.find((remote) => owner.remoteRepository?.(remote.url) === wanted);
  return matching ? { remote: matching.name } : { url };
}

/** A full-length sha no repository holds, used only to read a repository's web address back. */
const SENTINEL_SHA = '0'.repeat(40);

/** A web address in a form two spellings of one place share: no scheme, no `www.`, decoded, lower case, no trailing slash. */
function comparableWebUrl(url: string): string {
  let decoded = url.trim();
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // report-ok: a malformed escape is compared as written, which can only fail to match.
  }
  return decoded.replace(/^[a-z]+:\/\//i, '').replace(/^www\./i, '').replace(/\/+$/, '').toLowerCase();
}

/**
 * Whether the pull request at `prUrl` lives in the repository at `repoCwd`,
 * judged against the repository's PRIMARY remote, as {@link commitWebLinks} is.
 * Every connector builds its PR and commit pages under one repository address
 * (GitHub's `/pull/` and `/commit/`, GitLab's `/-/merge_requests/` and
 * `/-/commit/`, Bitbucket's `/pull-requests/` and `/commits/`, Azure's
 * `/pullrequest/` and `/commit/`), so the commit page of a sentinel sha gives
 * that address with no provider named here. A PR number is only meaningful in
 * its own repository: the linker resolves a stored number against the
 * project's remote, so a link to another repository's PR would resolve to the
 * project's PR of the same number. False when no connector owns the remote or
 * the remotes cannot be read. NEVER THROWS.
 */
export async function pullRequestBelongsToRepo(repoCwd: string, prUrl: string): Promise<boolean> {
  const links = await commitWebLinks(repoCwd);
  const commitUrl = links?.url(SENTINEL_SHA) ?? null;
  if (!commitUrl) return false;
  const repositoryUrl = commitUrl.replace(/\/(?:-\/)?commits?\/0{40}$/, '');
  if (repositoryUrl === commitUrl) return false;
  return comparableWebUrl(prUrl).startsWith(`${comparableWebUrl(repositoryUrl)}/`);
}

/**
 * The connector that lists checks for the repository at `repoCwd`: the owner of
 * its PRIMARY remote (`origin` first) that implements `listChecks`, or null.
 * Checks are read where the PR lives, so a secondary remote is never consulted,
 * same as {@link commitWebLinks}. A PR in another repository (`prUrl`, #1369)
 * lists none: its number would read the project's own PR of that number.
 * NEVER THROWS.
 */
async function checksConnector(repoCwd: string, prUrl: string | null): Promise<PRConnector | null> {
  const remoteUrls = await readRemoteUrls(repoCwd);
  if (!remoteUrls || remoteUrls.length === 0) return null;
  if (prUrl && isForeignPullRequest(prUrl, remoteUrls)) return null;
  return selectOwningConnectors(connectors, remoteUrls.slice(0, 1), { allowSecondaryFallback: false })
    .find((connector) => connector.listChecks) ?? null;
}

/**
 * The CI checks of PR `prNumber`, from the connector that owns this repo's
 * primary remote. Null when no owner lists checks, the PR is gone, or `prUrl`
 * names a PR in another repository; a missing method means "no checks to
 * show", never an error. Throws the connector's resolver errors when its CLI is
 * unavailable.
 */
export async function listPRChecks(repoCwd: string, prNumber: number, prUrl: string | null = null): Promise<PRChecks | null> {
  const connector = await checksConnector(repoCwd, prUrl);
  if (!connector?.listChecks) return null;
  return connector.listChecks(repoCwd, prNumber);
}

/**
 * One listed check's log tail for the agent (see `PRConnector.fetchCheckLog`).
 * Null when the owner cannot read logs or the check has none.
 */
export async function fetchPRCheckLog(
  repoCwd: string,
  prNumber: number,
  check: PRCheck,
  maxChars: number,
  prUrl: string | null = null,
): Promise<string | null> {
  if (!check.hasLog) return null;
  const connector = await checksConnector(repoCwd, prUrl);
  if (!connector?.fetchCheckLog) return null;
  return connector.fetchCheckLog(repoCwd, prNumber, check, maxChars);
}

/**
 * The connector that creates pull requests for the repository at `repoCwd`: the
 * owner of its PRIMARY remote that implements `createPullRequest`, or null. A
 * pull request is created where the branch was pushed, so a secondary remote is
 * never consulted. NEVER THROWS.
 */
async function createConnector(repoCwd: string): Promise<PRConnector | null> {
  const remoteUrls = await readRemoteUrls(repoCwd);
  if (!remoteUrls || remoteUrls.length === 0) return null;
  return selectOwningConnectors(connectors, remoteUrls.slice(0, 1), { allowSecondaryFallback: false })
    .find((connector) => connector.createPullRequest) ?? null;
}

/** Whether Create pull request can be offered for a repository, and why it is off when it is. */
export interface CreatePullRequestAvailability {
  /** A connector that owns the primary remote creates pull requests. */
  canCreate: boolean;
  /** Set when `canCreate` is true but the owner cannot create one now (see `PRConnector.createBlockedReason`). */
  blocked: PRCreateBlock | null;
}

/**
 * Whether Create pull request can be offered for this repository, and the
 * reason it is off when the owner cannot create one now. Reads remotes and the
 * owner's saved state only, never a CLI or the network. NEVER THROWS: a reason
 * that cannot be read leaves Create on, and the create's own refusal answers.
 */
export async function createPullRequestAvailability(repoCwd: string): Promise<CreatePullRequestAvailability> {
  const connector = await createConnector(repoCwd);
  if (!connector) return { canCreate: false, blocked: null };
  if (!connector.createBlockedReason) return { canCreate: true, blocked: null };
  try {
    return { canCreate: true, blocked: await connector.createBlockedReason(repoCwd) };
  } catch (error) {
    prReporter.report(error, { tags: { stage: 'create_blocked_reason' } });
    return { canCreate: true, blocked: null };
  }
}

/**
 * For each pull request link, the host's name when Kangentic holds no sign-in
 * for its server (see `PRConnector.signInMissingFor`). The connector whose
 * `extract` claims a link answers for it; a link no connector claims, or whose
 * connector cannot tell, is left out. Saved state only. NEVER THROWS: a link
 * whose answer cannot be read is left out, so its tip simply adds no line.
 */
export async function pullRequestSignInsMissing(prUrls: readonly string[]): Promise<Record<string, string>> {
  const missing: Record<string, string> = {};
  await Promise.all([...new Set(prUrls)].map(async (prUrl) => {
    const connector = connectors.find((candidate) => candidate.extract(prUrl) !== null);
    if (!connector?.signInMissingFor) return;
    try {
      const provider = await connector.signInMissingFor(prUrl);
      if (provider) missing[prUrl] = provider;
    } catch (error) {
      prReporter.report(error, { tags: { stage: 'sign_in_missing' } });
    }
  }));
  return missing;
}

/** Create a pull request (see `PRConnector.createPullRequest`). Throws the connector's errors. */
export async function createPullRequest(repoCwd: string, input: PRCreateInput): Promise<PRCreated> {
  const connector = await createConnector(repoCwd);
  if (!connector?.createPullRequest) {
    throw new PRResolverUnavailableError('No connector creates pull requests for this repository.');
  }
  return connector.createPullRequest(repoCwd, input);
}

/** Resolve the PR associated with a commit SHA via the connectors that own this repo's remote. */
export async function resolvePRByCommit(
  repoCwd: string,
  commitSha: string,
  branchHint?: string,
  options?: PRResolveOptions,
): Promise<ResolvedPR | null> {
  return resolveVia(repoCwd, 'resolveByCommit', (connector) =>
    connector.resolveByCommit!(repoCwd, commitSha, branchHint, options),
  );
}
