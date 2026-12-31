import { gitAt, type GitClient } from './git-client';
import { isGitRepo } from './git-checks';
import { isNotARepositoryError } from './git-command-error';
import { gitWorktreeReporter } from './git-worktree-report';
import { RemoteGitUnavailableError, remoteGitRunnerFor } from './remote-git';
import { viaGitRead } from './git-read-queue';
import { isSafeBranchName } from './push-command';
import { isOptionShapedRef, TAG_REF_PREFIX } from './base-ref';

/**
 * `gitAt`'s own error for a folder that is not there (`git-client.ts` keeps simple-git's
 * words for it). A relocated project or a reclaimed worktree is expected, so the two reads
 * below that report their failures leave this one out. Read by its text, here, so a test
 * that replaces the client needs no export beyond `gitAt`.
 */
const MISSING_DIRECTORY = /directory that does not exist/;

function isMissingDirectory(error: unknown): boolean {
  return error instanceof Error && MISSING_DIRECTORY.test(error.message);
}

/**
 * Whether git found no repository because the folder is a plain one. git says the same of
 * a `.git` that is damaged (an empty HEAD, no objects folder, a worktree's file that names
 * a folder that is gone), and that one is a failure. A host's folder cannot be looked at
 * from here, so git's answer stands for it, as it does for the branch list.
 */
function isPlainFolder(error: unknown, repoCwd: string): boolean {
  return isNotARepositoryError(error) && (remoteGitRunnerFor(repoCwd) !== null || !isGitRepo(repoCwd));
}

/**
 * Read the worktree's live HEAD: the actual branch (preferred over the stored
 * slug, which agents rename) and the tip commit SHA (an immutable anchor we
 * persist so resolution survives worktree deletion and renames).
 *
 * `branch` is null on a detached HEAD or any git error; `sha` is null only on
 * a git error. Best-effort: callers treat null as "keep what we already have".
 *
 * Queued through the global read cap (`viaGitRead`) so a burst of callers
 * (batch Done-moves, PR-link fan-in) cannot spawn unbounded git children; the
 * never-throws catch stays inside the queued job so the contract holds.
 */
export async function readWorktreeHead(worktreePath: string): Promise<{ branch: string | null; sha: string | null }> {
  return viaGitRead(() => readWorktreeHeadUnqueued(worktreePath));
}

/**
 * Unqueued variant of {@link readWorktreeHead} for interactive single-flight
 * panel paths (the Changes panel header in branch-summary.ts, the commit
 * graph in commit-graph.ts). Those refresh on every pane open and fs.watch
 * fire and must not wait behind the global read cap while a BACKGROUND churn
 * capture holds a slot (git-read-queue.ts exempts interactive paths by
 * design). Burst-prone callers (batch Done-moves, PR-link fan-in) use the
 * queued readWorktreeHead instead.
 */
export async function readWorktreeHeadUnqueued(
  worktreePath: string,
  options?: { rethrowUnavailable?: boolean },
): Promise<{ branch: string | null; sha: string | null }> {
  try {
    const git = gitAt(worktreePath);
    const branchRaw = (await git.revparse(['--abbrev-ref', 'HEAD'])).trim();
    const sha = (await git.revparse(['HEAD'])).trim();
    return {
      branch: branchRaw && branchRaw !== 'HEAD' ? branchRaw : null,
      sha: sha || null,
    };
  } catch (error) {
    // A host that could not be asked (#913) is not a detached HEAD. A caller that shows the branch asks to
    // hear it, so it can keep what it showed instead of drawing "Detached HEAD" for a link that is down.
    if (options?.rethrowUnavailable && error instanceof RemoteGitUnavailableError) throw error;
    // Worktree gone or git error.
    return { branch: null, sha: null };
  }
}

/**
 * A commit sha as a PR host names it, before git is asked about it: hex only,
 * so it can never read as an option. A host may abbreviate it, hence 7 and up.
 * The work state, the Done move's unpushed-commit count and the linker all check a
 * host's sha with this one shape, so they agree on which heads count.
 */
export const HOST_SHA_SHAPE = /^[0-9a-f]{7,64}$/i;

/** A full sha as `rev-parse` prints it (SHA-1 or SHA-256). */
const FULL_SHA_SHAPE = /^[0-9a-f]{40,64}$/i;

/**
 * The full sha of `sha` when the checkout at `worktreePath` holds that commit,
 * else null. `sha` may be short, since a host may abbreviate a pull request's
 * head, so a caller compares the answer, never the input, with a full sha.
 * Runs where the checkout lives (`gitAt` reaches an SSH host). Queued like
 * `readWorktreeHead`, and never throws: a missing commit, a gone folder and an
 * unreachable host all answer null, which every caller reads as "not here yet".
 */
export async function resolveCommitInCheckout(worktreePath: string, sha: string): Promise<string | null> {
  if (!HOST_SHA_SHAPE.test(sha)) return null;
  return viaGitRead(async () => {
    try {
      const full = (await gitAt(worktreePath).raw(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`])).trim();
      return FULL_SHA_SHAPE.test(full) ? full : null;
    } catch {
      // report-ok: `--verify --quiet` exits 1 for a commit the checkout does not hold, which is the
      // answer asked for; a gone folder or a host that is down reads the same, and the caller asks again.
      return null;
    }
  });
}

/**
 * Whether `ancestor` is `descendant` or a commit before it, in the checkout at
 * `worktreePath`. Both are full shas from `resolveCommitInCheckout`. Reads the
 * merge base's oid, never `--is-ancestor`'s exit code: `gitAt` resolves a
 * non-zero exit with an empty stderr, so its "no" would read as "yes" (as
 * `mergeBaseOf` in diff-service.ts notes). Never throws: no common commit, a
 * gone folder and a down host all read as "no", which leaves the caller
 * writing what it was given.
 */
export async function isAncestorInCheckout(worktreePath: string, ancestor: string, descendant: string): Promise<boolean> {
  if (![ancestor, descendant].every((sha) => FULL_SHA_SHAPE.test(sha))) return false;
  return viaGitRead(async () => {
    try {
      const base = (await gitAt(worktreePath).raw(['merge-base', ancestor, descendant])).trim();
      return base.toLowerCase() === ancestor.toLowerCase();
    } catch {
      // report-ok: a gone folder or a down host answers "no", the same as an unrelated pair, and the
      // caller then records the head it was given.
      return false;
    }
  });
}

/** The commits a checkout gained since one commit (`readCommitsSince`). */
export interface CommitsSince {
  /** HEAD now, abbreviated. */
  head: string;
  /** At most `limit` of them, the newest ones, oldest first. */
  commits: Array<{ sha: string; subject: string }>;
  /** How many older ones `limit` left out. */
  omitted: number;
}

/**
 * The first-parent commits from `fromSha` (exclusive) to the checkout's HEAD:
 * the history an isolated column's session added (task #952). First-parent,
 * so a merge of the base branch reads as one commit, not as everything the
 * base gained. After a rebase `fromSha` is no ancestor of HEAD, and the list is
 * everything reachable from HEAD and not from it, which is what changed.
 *
 * Null on any git error, or for a `fromSha` that is not a plain hex object
 * name. Never throws. Queued through the global read cap, as its siblings are.
 */
export async function readCommitsSince(worktreePath: string, fromSha: string, limit: number): Promise<CommitsSince | null> {
  if (!HEX_SHA_PATTERN.test(fromSha)) return null;
  return viaGitRead(async () => {
    try {
      const git = gitAt(worktreePath);
      const range = `${fromSha}..HEAD`;
      const head = (await git.revparse(['--short', 'HEAD'])).trim();
      const total = Number.parseInt((await git.raw(['rev-list', '--count', '--first-parent', range])).trim(), 10);
      if (!head || Number.isNaN(total)) return null;
      const commits = total === 0 ? [] : (await git.raw(['log', '--first-parent', '--reverse', `-n${limit}`, '--format=%h%x09%s', range]))
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line !== '')
        .map((line) => {
          const tab = line.indexOf('\t');
          return tab < 0 ? { sha: line, subject: '' } : { sha: line.slice(0, tab), subject: line.slice(tab + 1) };
        });
      return { head, commits, omitted: Math.max(0, total - commits.length) };
    } catch {
      // report-ok: the anchor commit no longer resolves, or the worktree is gone. Null reads
      // as no history to list, and the return recap goes out without a commit list.
      return null;
    }
  });
}

/**
 * The tip commit of a LOCAL branch by name, read from the main repo, or null
 * when the branch does not exist or cannot be read.
 *
 * For the paths that discard a checkout whose directory is already gone (the
 * startup worktree-missing fallbacks, the Backlog resource sweep): the worktree
 * HEAD cannot be read any more, but the branch ref lives in the shared ref
 * store and survives the directory, so its tip is still capturable as the
 * task's `head_sha`. A named ref is per task, unlike the checkout's HEAD.
 *
 * Never throws and never hands git an option-shaped name: the `refs/heads/`
 * prefix defuses a leading dash, and `isSafeBranchName` refuses the rest.
 * Queued through the global read cap like its siblings.
 */
export async function readLocalBranchSha(repoCwd: string, branchName: string): Promise<string | null> {
  if (!isSafeBranchName(branchName)) return null;
  return viaGitRead(async () => {
    try {
      const git = gitAt(repoCwd);
      const sha = (await git.revparse(['--verify', '--quiet', `${LOCAL_REF_PREFIX}${branchName}`])).trim();
      return HEX_SHA_PATTERN.test(sha) ? sha : null;
    } catch {
      // report-ok: the branch is missing, or `gitAt()` itself threw on a missing directory.
      // Null is the documented answer, and the caller records no head_sha.
      return null;
    }
  });
}

/**
 * Whether `sha` has any commits of its own beyond `baseBranch` - i.e. it is
 * genuinely a task's work and not a base-branch tip a freshly-branched worktree
 * sits on. A fresh worktree is branched from the base with zero commits, so its
 * HEAD equals the base tip, which equals the last-merged PR's commit; the
 * commit-SHA PR anchor must not run there or it attributes that PR to the task.
 *
 * `rev-list --count <base>..<sha>` is the number of commits reachable from `sha`
 * but not from `baseBranch`, which is 0 exactly when `sha` is already contained
 * in `baseBranch`. Unlike a parent-count merge check this also catches the
 * single-parent commits that `gh pr merge --rebase` / `--squash` produce (the
 * team default). The commit survives in the object store after the worktree is
 * reclaimed, so this works from the main repo too.
 *
 * Fails SAFE: on any git error (bad base ref, missing object) returns false so
 * the caller skips the commit anchor rather than risking a mis-link.
 *
 * Queued through the global read cap (`viaGitRead`), same as readWorktreeHead.
 */
export async function hasCommitsAheadOfBase(repoCwd: string, baseBranch: string, sha: string): Promise<boolean> {
  return viaGitRead(async () => {
    try {
      const git = gitAt(repoCwd);
      const commitCountOutput = (await git.raw(['rev-list', '--count', `${baseBranch}..${sha}`])).trim();
      return Number.parseInt(commitCountOutput, 10) > 0;
    } catch {
      // report-ok: a base ref or commit that does not resolve here reads as no commits
      // ahead, so the caller skips the commit anchor instead of risking a wrong PR link.
      return false;
    }
  });
}

/**
 * Whether `sha` is already CONTAINED in `ref` - the inverse question to
 * {@link hasCommitsAheadOfBase}, asked about someone else's branch. `rev-list
 * --count <ref>..<sha>` is 0 exactly when every commit reachable from `sha` is
 * already reachable from `ref`.
 *
 * TRI-STATE, unlike `hasCommitsAheadOfBase`. `null` means "cannot tell" (the ref
 * is not present locally, the object is missing, the ref is option-shaped and so
 * refused, or git errored) so the caller
 * can fall back to whatever rule it used before instead of reading a git failure
 * as an answer. A two-value contract would force an unfetched ref to mean either
 * "reject every candidate" (a badge silently disappears) or "accept every
 * candidate" (the mislink this helper exists to prevent).
 *
 * Prefers `origin/<ref>` over the bare local `<ref>`, matching every other base
 * comparison in this folder (branch-summary.ts, commit-graph.ts,
 * local-only-commits.ts, diff-service.ts). Callers ask about a branch name that
 * lives on the REMOTE, and a local branch that is BEHIND origin reports commits
 * ahead that the remote already contains - failing open in exactly the direction
 * that matters. A `ref` that already carries a remote prefix produces
 * `origin/origin/<ref>`, which simply throws and falls through to the bare form:
 * that is the intended handling, not an oversight.
 *
 * Queued through the global read cap (`viaGitRead`), same as the helpers above.
 */
export async function isShaContainedInRef(repoCwd: string, ref: string, sha: string): Promise<boolean | null> {
  // `ref` is remote-controlled: it arrives as `baseRefName` off the GitHub REST
  // payload, and git permits a leading dash (`git check-ref-format
  // refs/heads/-x` exits 0). The bare-ref fallback below would then hand git an
  // argv token STARTING with `-`, which `rev-list` parses as an option rather
  // than a revision: `--output=<path>..<sha>` creates and truncates that file as
  // this process's user. A `--` separator cannot fix it (in `rev-list`, `--`
  // separates revisions from pathspecs), so reject an option-shaped ref outright.
  // No legitimate branch name starts with a dash.
  if (!ref || !sha || isOptionShapedRef(ref)) return null;
  return viaGitRead(async () => {
    try {
      const git = gitAt(repoCwd);
      for (const candidateRef of [`origin/${ref}`, ref]) {
        let commitCountOutput: string;
        try {
          commitCountOutput = (await git.raw(['rev-list', '--count', `${candidateRef}..${sha}`])).trim();
        } catch {
          // report-ok: this ref form does not resolve here (never fetched, or no remote),
          // so the next is tried.
          continue;
        }
        const aheadCount = Number.parseInt(commitCountOutput, 10);
        return Number.isNaN(aheadCount) ? null : aheadCount === 0;
      }
      return null;
    } catch (error) {
      // `gitAt()` itself throws when repoCwd is not an existing directory (a
      // relocated project, a reclaimed worktree): expected, and not reported.
      // Anything else that lands here is a defect that would read as "cannot
      // tell" for every PR, with nothing said. The outer try keeps the
      // never-answers-with-a-failure contract INSIDE the queued job, as
      // git-read-queue.ts requires: a rejection here would surface to
      // pr-linking.ts as a non-PRResolver error, which clears the task's PR link.
      if (!isMissingDirectory(error)) gitWorktreeReporter.report(error, { tags: { stage: 'head_read' } });
      return null;
    }
  });
}

/** What a worktree holds that a teardown of it would take away (`readWorktreeWork`). */
export interface WorktreeWork {
  /** The checked-out branch, null on a detached HEAD. */
  branch: string | null;
  /** Null when no ref form of the base resolves, so nothing could count them. */
  commitsNotOnBase: number | null;
  uncommittedFiles: number;
}

/** See {@link readWorktreeWork} for the ref order and what `--cherry-pick` leaves out. */
async function countCommitsNotOnBase(git: ReturnType<typeof gitAt>, baseBranch: string): Promise<number | null> {
  if (!baseBranch || baseBranch.startsWith('-')) return null;
  for (const candidateRef of [`origin/${baseBranch}`, baseBranch]) {
    try {
      const countOutput = (await git.raw(['rev-list', '--count', '--right-only', '--cherry-pick', `${candidateRef}...HEAD`])).trim();
      const count = Number.parseInt(countOutput, 10);
      return Number.isNaN(count) ? null : count;
    } catch {
      // report-ok: this ref form does not resolve here (never fetched, or no remote), so
      // the next is tried.
    }
  }
  return null;
}

/**
 * The work a worktree holds that its base branch does not: its commits and its
 * uncommitted files. Asked before something ends a task's work, so `null`
 * means "cannot tell" and the caller refuses. That is why this does not build
 * on {@link hasCommitsAheadOfBase}, which answers false on a git error. A base
 * that does not resolve leaves only `commitsNotOnBase` null, because a teardown
 * that keeps the branch never needs that count.
 *
 * `--cherry-pick` leaves out a commit whose patch already landed on the base, so
 * a rebase-merged branch reads as nothing left. A squash merge still counts,
 * which errs toward asking. `origin/<base>` first, as in
 * {@link isShaContainedInRef}: a local base behind origin would count commits
 * the remote already holds.
 *
 * Never throws. Counts nothing for an option-shaped base, for the reason
 * {@link isShaContainedInRef} gives. Queued through the global read cap.
 */
export async function readWorktreeWork(worktreePath: string, baseBranch: string): Promise<WorktreeWork | null> {
  return viaGitRead(async () => {
    try {
      const git = gitAt(worktreePath);
      const status = await git.status();
      const branch = (await git.revparse(['--abbrev-ref', 'HEAD'])).trim();
      return {
        branch: branch && branch !== 'HEAD' ? branch : null,
        commitsNotOnBase: await countCommitsNotOnBase(git, baseBranch),
        uncommittedFiles: status.files.length,
      };
    } catch {
      // report-ok: null means cannot tell, and both callers then refuse to end the task's
      // work and say the branch could not be read.
      return null;
    }
  });
}

/** What removing a checkout would destroy that is nowhere else. */
export type CheckoutLoss = 'none' | 'uncommitted' | 'commits-on-no-branch' | 'own-repository' | 'unreadable';

/**
 * Whether removing this checkout loses work, with its repository and branches
 * kept. Ignored files do not count, as everywhere a worktree is removed.
 *
 * `--show-prefix` is empty only at the top of a checkout. Git climbs out of a
 * folder that is none, and would answer for the repository around it. A clone
 * holds its own branches, so they go with it: its two git directories are one.
 *
 * A git that was killed reads as an empty answer here, so each answer is checked
 * for what git always prints. `status -b` always prints its `## ` line.
 *
 * Never throws, and what cannot be read is `unreadable`, never `none`.
 */
export async function readCheckoutLoss(directory: string): Promise<CheckoutLoss> {
  return viaGitRead(async () => {
    try {
      const git = gitAt(directory);
      const [gitDirectory, commonDirectory] = (await git.raw(['rev-parse', '--git-dir', '--git-common-dir'])).trim().split(/\r?\n/);
      if (!gitDirectory || !commonDirectory) return 'unreadable';
      if ((await git.revparse(['--show-prefix'])).trim()) return 'unreadable';
      if (gitDirectory === commonDirectory) return 'own-repository';
      const [branchLine, ...changes] = (await git.raw(['status', '--porcelain', '-b', '-u', '--null'])).split('\0').filter(Boolean);
      if (!branchLine?.startsWith('## ')) return 'unreadable';
      if (changes.length > 0) return 'uncommitted';
      const unreachable = (await git.raw(['rev-list', '--count', 'HEAD', '--not', '--branches', '--remotes', '--tags'])).trim();
      if (!/^\d+$/.test(unreachable)) return 'unreadable';
      return unreachable === '0' ? 'none' : 'commits-on-no-branch';
    } catch {
      // report-ok: the caller refuses the delete and names the folder that could not be read.
      return 'unreadable';
    }
  });
}

/** Which refs, if any, have a given commit as their exact tip. */
export interface RefsPointingAtSha {
  /**
   * REMOTE branch names whose tip is exactly the sha, remote prefix stripped and
   * deduped across remotes. Never contains `HEAD`, never an option-shaped name,
   * never the base branch. Local branches are deliberately absent.
   */
  remoteBranches: string[];
  /**
   * True when the sha is also a BASE tip: `refs/heads/<base>`, any remote's
   * `<base>`, `refs/tags/<base>`, or a remote's `HEAD` symref points at it, or
   * the base is a commit and names this sha. The tag is read only when
   * `remoteBranches` is not empty, since the flag only ever empties that list.
   * Callers bail on this, because a sha that is a base tip belongs to whatever
   * last landed on base, never to the task sitting on it.
   */
  pointsAtBaseTip: boolean;
}

/** A value git will accept as an object name. Anything else is refused unread. */
const HEX_SHA_PATTERN = /^[0-9a-f]{7,64}$/i;
const LOCAL_REF_PREFIX = 'refs/heads/';
const REMOTE_REF_PREFIX = 'refs/remotes/';
/** A full object name, SHA-1 or SHA-256. */
const FULL_SHA_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
/**
 * One line of `for-each-ref --format='%(objectname) %(refname)'`. Strict on
 * purpose: several unit suites mock the git client's `raw` with one catch-all
 * string, and anything that is not this shape must read as no ref at all. The
 * object name is checked by comparing it with the resolved sha, which
 * {@link FULL_SHA_PATTERN} already validated, so this does not restate it.
 */
const REF_TIP_LINE = /^(\S+) (refs\/\S+)$/;

/**
 * The full, lowercase object name of `sha`, or null when it names no commit.
 * An abbreviated sha is resolved by git rather than compared by prefix: a short
 * sha two commits share must not match refs on the other one.
 */
async function resolveFullSha(git: GitClient, sha: string): Promise<string | null> {
  const lowered = sha.toLowerCase();
  if (FULL_SHA_PATTERN.test(lowered)) return lowered;
  const resolved = (await git.raw(['rev-parse', '--verify', '--quiet', `${lowered}^{commit}`])).trim().toLowerCase();
  return FULL_SHA_PATTERN.test(resolved) ? resolved : null;
}

/**
 * Whether `refs/tags/<baseBranch>` is at `fullSha`, read through to the commit
 * when it is an annotated tag. Reading `%(*objectname)` peels the tag object,
 * which is safe here only because the pattern lists the base's own tag: over
 * every tag, one broken tag fails the read. for-each-ref also matches a pattern
 * up to a slash (`refs/tags/v2` lists `refs/tags/v2/x`), so the refname is
 * compared exactly.
 */
async function baseTagPointsAt(git: GitClient, baseBranch: string, fullSha: string): Promise<boolean> {
  const baseTag = `${TAG_REF_PREFIX}${baseBranch}`;
  const output = await git.raw([
    'for-each-ref',
    '--format=%(refname)%09%(objectname)%09%(*objectname)',
    baseTag,
  ]);
  for (const line of output.split('\n')) {
    const [refname, objectName, peeledObjectName] = line.trim().split('\t');
    if (refname !== baseTag) continue;
    if (objectName === fullSha || peeledObjectName === fullSha) return true;
  }
  return false;
}

/**
 * The remote branches whose TIP is exactly `sha`, plus whether `sha` is also a
 * base tip. One `for-each-ref` lists every branch ref with its tip and gives
 * both, and a second reads the base's own tag only when there is a candidate
 * and no branch already signalled the base.
 *
 * Neither read uses `--points-at`, which parses every listed ref's object: one
 * ref naming an object the repository does not hold failed the whole read and
 * switched this tier off for every task in that repository (Sentry DESKTOP-6B).
 *
 * This is the anchor for the PR ladder's last tier: a task whose local worktree
 * branch is the Kangentic slug while the branch actually PUSHED as the PR source
 * carries a team-convention name. Nothing reconciles the two, so the branch tiers
 * query the slug and miss, and the commit tier is gated off once the PR has
 * merged into base (`rev-list --count <base>..<sha>` is 0 by then).
 *
 * LOCAL refs are read but NEVER returned as candidates. Linked worktrees share
 * this repo's ref store, so several other tasks' slug branches routinely sit on
 * the same tip (measured: five local branches point at HEAD in a fresh Kangentic
 * worktree). None of them is a PR source branch, and querying one spends a
 * provider round trip on a guaranteed miss. They matter only for the base
 * signal, which is what a worktree cut OFFLINE from a stale local base produces:
 * there `origin/<base>` has moved on and does not point at the sha, but
 * `refs/heads/<base>` still does.
 *
 * `refs/remotes/<remote>/HEAD` is dropped as a candidate because
 * `%(refname:short)` renders it as the bare remote name (`origin`), which is not
 * a branch. It is promoted to a base signal instead, since a sha at the default
 * branch's tip is a base tip whatever `base_branch` claims.
 *
 * The `refs/remotes/` prefix requirement is load-bearing, not defensive. Several
 * unit suites mock the git client's `raw` with a single catch-all string
 * (`pr-remote-gate-no-wipe.test.ts`, `pr-link-degrade-hints.test.ts`), and a
 * lenient parser would read `'0'` as a branch name and spend a provider call on
 * it. Real `for-each-ref` output is always a full object name and a full
 * refname, and git forbids whitespace and control characters in a ref name, so
 * splitting on newlines and the one space is exact.
 *
 * Fails SAFE and NEVER throws, the same contract as {@link isShaContainedInRef}:
 * an empty result skips the tier. The outer try wraps `gitAt()` itself,
 * which throws synchronously when `repoCwd` does not exist (a relocated project,
 * a reclaimed worktree); a rejection escaping here would reach pr-linking.ts as
 * a non-PRResolver error and suppress its confident-not-found clear.
 *
 * `pointsAtBaseTip` is a two-state answer to a three-state question, and it is
 * only safe because of one invariant: EVERY path that could not read the refs
 * returns `remoteBranches: []` alongside it. `false` therefore never means
 * "could not tell" in any way a caller can act on, since the caller drives the
 * tier off the branch list and consults the flag only to EMPTY a list that was
 * genuinely read. Keep that pairing. A future failure path that returned some
 * branches with `pointsAtBaseTip: false` would turn the base-tip bail into a
 * fail-open, which is the fresh-worktree magnet this whole tier is guarded
 * against. The result is built only after every read succeeds, so a tag read
 * that fails after the branch read worked still returns the empty pair. The six
 * failure cases in `worktree-head.test.ts` assert the whole object rather than
 * one field, so breaking the pairing goes red.
 *
 * Queued through the global read cap (`viaGitRead`), same as the helpers above.
 */
export async function readRefsPointingAtSha(
  repoCwd: string,
  sha: string,
  baseBranch: string,
): Promise<RefsPointingAtSha> {
  const empty: RefsPointingAtSha = { remoteBranches: [], pointsAtBaseTip: false };
  // `sha` comes from tasks.head_sha, which a pasted value or a future writer
  // could make option-shaped. Only an abbreviated sha reaches git, as the
  // `<sha>^{commit}` argument of `rev-parse`, and refusing a non-hex value unread
  // keeps the guard local and costs no subprocess. Same guard class as
  // isShaContainedInRef above.
  if (!sha || !HEX_SHA_PATTERN.test(sha)) return empty;

  return viaGitRead(async () => {
    try {
      const git = gitAt(repoCwd);
      const fullSha = await resolveFullSha(git, sha);
      if (!fullSha) return empty;

      // Every branch ref with its tip, compared with the sha here rather than
      // through `--points-at`. `--points-at` parses every listed ref's object, so
      // one ref naming an object the repository does not hold (`fatal: malformed
      // object at '<ref>'`, Sentry DESKTOP-6B) failed the whole read and switched
      // this tier off for every task in that repository. `%(objectname)` reads no
      // object, so a broken ref is listed like any other and simply never matches.
      const output = await git.raw([
        'for-each-ref',
        '--format=%(objectname) %(refname)',
        LOCAL_REF_PREFIX,
        REMOTE_REF_PREFIX,
      ]);

      const seen = new Set<string>();
      const remoteBranches: string[] = [];
      // A base that is a commit names the sha itself (full or abbreviated).
      let pointsAtBaseTip = HEX_SHA_PATTERN.test(baseBranch) && fullSha.startsWith(baseBranch.toLowerCase());

      for (const line of output.split('\n')) {
        const match = REF_TIP_LINE.exec(line.trim());
        if (!match || match[1] !== fullSha) continue;
        const refname = match[2];

        // Local refs are a base signal only, never a candidate.
        if (refname.startsWith(LOCAL_REF_PREFIX)) {
          if (refname === `${LOCAL_REF_PREFIX}${baseBranch}`) pointsAtBaseTip = true;
          continue;
        }
        if (!refname.startsWith(REMOTE_REF_PREFIX)) continue;

        // A base stored remote-qualified ("origin/develop") matches here.
        if (refname === `${REMOTE_REF_PREFIX}${baseBranch}`) {
          pointsAtBaseTip = true;
          continue;
        }

        const withoutPrefix = refname.slice(REMOTE_REF_PREFIX.length);
        const separator = withoutPrefix.indexOf('/');
        // `refs/remotes/<remote>` on its own names no branch.
        if (separator < 0) continue;
        const name = withoutPrefix.slice(separator + 1);

        // The default-branch symref: not a branch, and proof of a base tip.
        if (name === 'HEAD') {
          pointsAtBaseTip = true;
          continue;
        }
        // A base stored bare ("develop"), matched on ANY remote.
        if (name === baseBranch) {
          pointsAtBaseTip = true;
          continue;
        }
        if (!name || name.startsWith('-')) continue;
        if (seen.has(name)) continue;
        seen.add(name);
        remoteBranches.push(name);
      }

      // A task's base can be a tag (`base-ref.ts`), and a fresh worktree cut from
      // it sits on the tag's commit, which may also be some remote branch's tip.
      // Only the base's own tag is read, so an unrelated broken tag cannot fail it.
      // Read only when there is a candidate the signal could empty, so a resolve
      // with no remote branch at the sha costs one subprocess, as it always did.
      // A failure here still returns `empty` from the catch below, never the
      // branches read above beside a `false` it could not check.
      if (!pointsAtBaseTip && baseBranch && remoteBranches.length > 0) {
        pointsAtBaseTip = await baseTagPointsAt(git, baseBranch, fullSha);
      }

      return { remoteBranches, pointsAtBaseTip };
    } catch (error) {
      // A repoCwd that is gone (a relocated project, a reclaimed worktree) is expected,
      // and so is one that is a plain folder, which has no refs (Sentry DESKTOP-6B).
      // Any other failure skips the PR ladder's last tier, so a branch pushed under
      // another name never gets its PR linked, and nothing says the refs went unread.
      const nothingToRead = isMissingDirectory(error) || isPlainFolder(error, repoCwd);
      // report-warning: one way of linking a PR is skipped, the branch and PR reads before it stand, and nothing is shown.
      if (!nothingToRead) gitWorktreeReporter.report(error, { tags: { stage: 'refs_read' }, level: 'warning' });
      return empty;
    }
  });
}
