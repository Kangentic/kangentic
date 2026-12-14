/**
 * PR connector contract - the platform-agnostic interface every hosting provider
 * (GitHub, GitLab, Bitbucket, Azure DevOps) implements. Kept in a leaf module so
 * both the registry (`pr-registry.ts`) and each provider adapter
 * (`adapters/<provider>/`) can import the types without forming an import cycle.
 *
 * Verb taxonomy across the PR subsystem:
 *   detect*  - parse a PR reference from text / scrollback (no network)
 *   resolve* - authoritative provider lookup (CLI / API)
 *   link*    - resolve + persist to a task (see pr-linking.ts)
 *   refresh* - bulk re-link across a project (see pr-refresh.ts)
 */

import type { PRState, PRMergeReadiness, PRCheck, PRChecks, PRCreateBlock, PRHead } from '../../../shared/types';

export type { PRState, PRMergeReadiness, PRCheck, PRChecks, PRCreateBlock, PRHead };
import { UNNAMED_FORK_REPOSITORY } from '../../../shared/types';

export { UNNAMED_FORK_REPOSITORY };

/**
 * `PRHead.repository` from a connector's own fields: null for a PR whose head
 * is in the base repository, the fork's path when the host names it, else
 * `UNNAMED_FORK_REPOSITORY`. Never null for a fork, which would read its
 * branch as origin's and offer it for publishing.
 */
export function forkRepositoryOf(isCrossRepository: boolean | null | undefined, named: string | null | undefined): string | null {
  if (!isCrossRepository) return null;
  return named || UNNAMED_FORK_REPOSITORY;
}

export interface DetectedPR {
  url: string;
  number: number;
}

/**
 * Authoritative resolver result - richer than DetectedPR because it comes from a
 * structured API query (e.g. `gh pr list --json`) rather than scrollback text.
 */
export interface ResolvedPR {
  url: string;
  number: number;
  state: PRState;
  baseRefName?: string;
  updatedAt?: string;
  /**
   * Normalized merge readiness, when THIS resolve could judge it. Omitted means
   * "this tier or connector cannot determine it" and the linker keeps the stored
   * verdict; it never means "not ready". A returned `unknown` is different: the
   * platform was asked and has no verdict yet. The linker holds a determined
   * stored verdict through a bounded re-poll before conceding to it, because
   * GitHub answers `UNKNOWN` for a few seconds after every push while it
   * recomputes, and blanking the card for that window is a flicker, not news.
   * Each connector folds its own platform vocabulary into this enum inside its
   * adapter; the generic layer never sees a raw platform string, which
   * `tests/unit/pr-connector-gate.test.ts` enforces over the real registry.
   */
  mergeReadiness?: PRMergeReadiness;
  /**
   * Where the PR's commits live, when this resolve read them. Omitted means
   * "this tier did not read the head" and the linker keeps the stored one. A
   * fork PR names its head repository here, which is how the checkout learns
   * that work pushed to the fork by URL is pushed, and where Push goes.
   */
  head?: PRHead;
}

/**
 * What started a PR resolve, as one fixed word: the refresh scheduler's poll
 * (`refresh_poll`), a link pass that shows nothing when its read fails
 * (`link_pass`: after a push, a commit, a promote, a turn, a move, a task save, or
 * an agent's task write), a person's Refresh pull request button (`person`), or
 * the `kangentic_link_pr` tool (`agent`). A link pass may follow a person's action;
 * what decides the word is whether a failed read shows them anything.
 */
export type PRLookupCaller = 'refresh_poll' | 'link_pass' | 'person' | 'agent';

/**
 * Per-resolve options the generic layer forwards from project config. The
 * linker reads them once per resolve (`git.*` in the effective config) and
 * hands the same object to every tier; it never knows which provider will
 * answer, and a connector never reads config itself.
 *
 * Branch policies are not an option: a connector whose verdict needs a call of
 * its own to include them (Azure DevOps) always makes it, so "ready" means the
 * same thing on every host. It was once `git.prEvaluateBranchPolicies`, off by
 * default for the cost, and an Azure PR then never read ready at all.
 *
 * `resolveByCommit` takes them for `lookupCaller` alone: the commit tier cannot
 * judge merge readiness on any shipped connector (Azure's `pullrequestquery`
 * matches completed PRs only and projects no `mergeStatus`; GitHub's REST
 * commit-pulls payload carries no mergeability fields), so `bypassCountsAsReady`
 * changes nothing there.
 */
export interface PRResolveOptions {
  /**
   * Who asked for this resolve, for a report of a read that failed in a way the
   * CLI never said (`reportUnclassifiedDefect`). A background pass (`refresh_poll`,
   * `link_pass`) keeps the link and shows nothing, so it reports at `warning`; a
   * person's or an agent's ask reports at `error`. Omitted reads as asked for.
   * Sentry DESKTOP-7M could not tell which it was.
   */
  lookupCaller?: PRLookupCaller;
  /**
   * Count the viewer's own merge bypass as `ready`. `git.prBypassCountsAsReady`,
   * default on. GitHub is the connector that pays for it: one `gh api graphql`
   * probe per PR still waiting on a required review, whether GitHub calls that
   * `BLOCKED` or `BEHIND` (every check settled green), never one per open PR
   * per sweep, and the answer folds that PR to `ready`. A viewer the probe
   * refuses on a branch with no classic rule falls through to REST reads of the
   * branch's rulesets, cached per base. Both paths read the base branch's
   * required checks, so a failed, in-flight, or not-yet-reported one still
   * reads `blocked` whatever the bypass says. The
   * verdict becomes viewer-relative. Azure DevOps ignores it (its bypass lives
   * in the security namespace and is out of scope).
   */
  bypassCountsAsReady?: boolean;
}

export interface PRConnector {
  /** Platform name for logging (e.g. "GitHub", "GitLab") */
  name: string;

  /**
   * Does this connector OWN the repository behind these git remote fetch URLs?
   * `origin` comes first. Return true when any URL is one this platform hosts.
   * Must be pure: no subprocess, no network.
   *
   * REQUIRED, unlike the resolvers. A connector with no gate is eligible on
   * every remote, and a connector that is eligible everywhere and cleanly
   * misses produces a clean `not-found` - which is exactly what makes
   * `pr-linking.ts` CLEAR a task's PR link. Making this optional with a
   * `?? true` default would re-open that hole.
   *
   * Being required is not the same as being safe: a future connector can still
   * write `matchesRemote: () => true` and type-check. What actually holds the
   * invariant is `dispatchResolve`'s "no owner -> throw" branch and the tier
   * deferral in `pr-linking.ts`; this member is what lets them do their job.
   */
  matchesRemote(remoteUrls: readonly string[]): boolean;

  /** Does this Bash command detail look like a PR command for this platform? */
  matchesCommand(commandDetail: string): boolean;

  /** Extract a PR URL + number from raw PTY scrollback text. */
  extract(scrollback: string): DetectedPR | null;

  /**
   * Authoritatively resolve the PR for a branch via the platform API.
   * `repoCwd` is the checkout whose remotes identify the repository. Each
   * adapter decides how the CLI finds that repository. Returns null when no
   * PR matches the head ref; throws `PRResolverUnavailableError` when the CLI
   * is unavailable so the caller can degrade to `extract`. Optional - platforms
   * without an API resolver are skipped. `options` carries the per-project
   * readiness settings (see `PRResolveOptions`).
   */
  resolveForBranch?(
    repoCwd: string,
    branchName: string,
    baseBranch?: string,
    options?: PRResolveOptions,
  ): Promise<ResolvedPR | null>;

  /**
   * Resolve a PR by its number - the most exact anchor, immune to branch renames.
   * Used to refresh an already-linked PR's state. Returns null if the number no
   * longer exists; throws `PRResolverUnavailableError` when the CLI is unavailable.
   * `options` carries the per-project readiness settings (see `PRResolveOptions`).
   */
  resolveByNumber?(repoCwd: string, prNumber: number, options?: PRResolveOptions): Promise<ResolvedPR | null>;

  /**
   * The repository a pull request URL lives in, as a lowercased key, or null
   * when the URL is not a pull request on this platform. Pure, like
   * `matchesRemote`. The key is the one `remoteRepository` gives that
   * repository's git remote, which is how the linker tells a task's own PR in
   * ANOTHER repository (#1369) from one in the project's: a number in another
   * repository means nothing to `resolveByNumber`, which reads the project's.
   * Optional, with `remoteRepository` and `resolveByUrl`: a connector without
   * them keeps every PR on the ladder.
   */
  pullRequestRepository?(url: string): string | null;

  /** The repository a git remote fetch URL names, keyed as `pullRequestRepository` keys it, or null. Pure. */
  remoteRepository?(remoteUrl: string): string | null;

  /**
   * The git URL of a fork PR's head repository (`PRHead.repository`), on the
   * host and in the protocol of `originUrl` (SSH or HTTPS), so a push there
   * signs in the way a push to origin does. Null when `originUrl` is not this
   * platform's. Pure, like `remoteRepository`. Optional: without it a fork PR
   * offers no Push and no Pull.
   */
  headRepositoryUrl?(originUrl: string, repository: string): string | null;

  /**
   * Resolve a pull request by its own URL, in whatever repository it lives in,
   * for a task whose own PR is in another repository than the project's.
   * `repoCwd` is the project's checkout, for a CLI that needs a folder to run
   * in; the repository comes from the URL. Null when the PR no longer exists;
   * throws the resolver errors like the others.
   */
  resolveByUrl?(url: string, repoCwd: string, options?: PRResolveOptions): Promise<ResolvedPR | null>;

  /**
   * Resolve the PR associated with a commit SHA. An immutable anchor that
   * survives worktree deletion and branch renames - used to backfill Done /
   * no-worktree tasks. `branchHint` (the task's known branch) disambiguates when
   * a commit belongs to several PRs and guards against linking an unrelated PR
   * that merely contains the same commit. Returns null when no PR matches; throws
   * `PRResolverUnavailableError` when the CLI is unavailable.
   */
  resolveByCommit?(repoCwd: string, commitSha: string, branchHint?: string, options?: PRResolveOptions): Promise<ResolvedPR | null>;

  /**
   * Does `resolveByCommit` prove the commit is the returned PR's OWN work,
   * rather than history it merely inherited from its base?
   *
   * This is the question the linker cannot answer for itself. Its
   * commits-ahead-of-base gate is a cheap early-out measured against a base the
   * task may not have recorded, so it can only ever be a filter, never a proof.
   * The proof has to come from the connector, and how it gets there is
   * platform-specific: GitHub filters client-side (a merge-commit check plus a
   * per-candidate base-history probe), while Azure's `pullrequestquery` matches
   * only a PR's own source commits server-side and needs no filter at all.
   *
   * Declare it explicitly. A connector that omits it is treated as NOT
   * self-verifying and the linker SKIPS the commit tier for that repo entirely,
   * which is the safe direction: a missing declaration costs a link that another
   * tier will usually still make, where a wrong one costs a mislink that no
   * later resolve can clear (a hit suppresses the confident-not-found clear
   * permanently). `tests/unit/pr-connector-gate.test.ts` fails on a registered
   * connector that implements `resolveByCommit` without declaring this, so the
   * choice cannot be made by omission.
   */
  verifiesCommitOwnership?: boolean;

  /**
   * The web page for one commit of the repository behind these remote fetch
   * URLs (`origin` first), or null when none of them is this platform's. Must
   * be pure, like `matchesRemote`: no subprocess, no network. Whether the
   * commit has been pushed is the caller's question, not this one's. Optional:
   * a platform without it simply shows no commit links.
   */
  commitWebUrl?(remoteUrls: readonly string[], sha: string): string | null;

  /**
   * The CI checks of PR `prNumber`, normalized: one row per check (a superseded
   * run of the same check dropped), each with its own web page. Run from inside
   * the repo at `repoCwd`. Returns null when the PR no longer exists; throws
   * `PRResolverUnavailableError` / `PRResolverTransientError` like the resolvers.
   * Optional: a host without it lists no checks, and the Changes panel's Pull
   * request section shows its header alone.
   */
  listChecks?(repoCwd: string, prNumber: number): Promise<PRChecks | null>;

  /**
   * The log of one failed check this connector listed (`check.hasLog`), cut to
   * the part an agent needs: up to the last error line, at most `maxChars`, ANSI
   * free (`tailToLastError`). Null when the check has no readable log. Throws the
   * resolver errors when the CLI is unavailable.
   */
  fetchCheckLog?(repoCwd: string, prNumber: number, check: PRCheck, maxChars: number): Promise<string | null>;

  /**
   * Create a pull request from a branch that is already on the remote. Never
   * pushes. Throws `PRResolverUnavailableError` / `PRResolverTransientError` like
   * the resolvers, and `PRCreateError` with the CLI's own output when the
   * platform refused. Optional: a host without it offers no Create pull request.
   */
  createPullRequest?(repoCwd: string, input: PRCreateInput): Promise<PRCreated>;

  /**
   * Why Create pull request is off on this repository although this connector
   * creates them, or null when it is on: Kangentic holds no sign-in for the
   * server, or the one it holds can only read. The Changes panel keeps Create
   * visible but off with this reason, rather than hiding it. Read on every git
   * state read, so it must be cheap: saved state only, never a network wait.
   * Optional: a connector that signs in through a CLI's own login (`gh`, `az`)
   * learns of a missing sign-in only when the create runs.
   */
  createBlockedReason?(repoCwd: string): Promise<PRCreateBlock | null>;

  /**
   * The host's name as people read it ("Bitbucket") when Kangentic holds no
   * sign-in for the server the pull request at `prUrl` lives on, or holds one the
   * host last answered 401 for, else null. The registry asks only the connector
   * whose `extract` claims the URL. Saved state and the connector's own last answer
   * only, never a network wait, like `createBlockedReason`. Optional: a connector
   * that signs in through a CLI's own login learns of it only when a call runs.
   */
  signInMissingFor?(prUrl: string): Promise<string | null>;
}

export interface PRCreateInput {
  /** The branch on the remote that holds the commits. */
  head: string;
  /** The branch it goes into. */
  base: string;
  title: string;
  body: string;
  draft: boolean;
}

export interface PRCreated {
  number: number;
  url: string;
}
