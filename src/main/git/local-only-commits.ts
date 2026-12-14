import { gitAt, type GitClient } from './git-client';
import { branchAddsNothing, type ReadGit } from './branch-adds-nothing';
import { RemoteGitUnavailableError } from './remote-git';
import { HOST_SHA_SHAPE } from './worktree-head';
import { resolvePRByNumber, pullRequestIsForeignTo } from '../pr/pr-registry';
import type { PRState } from '../../shared/types';

/** PR context for the merged-state signal (squash-merge, which patch-id cannot detect). */
export interface PrMergeContext {
  prNumber?: number | null;
  prState?: PRState | null;
  /** The linked PR's URL. A PR in another repository has no number this checkout can read. */
  prUrl?: string | null;
  /**
   * The linked PR's head commits as the task stores them. A push to a fork by URL
   * moves no remote-tracking ref, so its commits are on no `--remotes` ref yet
   * recoverable from the fork. Each is excluded only when the checkout has it.
   */
  prHeadShas?: readonly string[] | null;
}

/** A local branch to count in place of the checkout's HEAD, for a task whose worktree is gone. */
export interface LocalBranch {
  name: string;
  /** The task's base. The project folder's own config does not record it, as a worktree's does. */
  baseBranch: string;
}

/** Time budget for the best-effort `gh` merged-state lookup; matches the probe's fetch ceiling. */
const PR_LOOKUP_TIMEOUT_MS = 5_000;

/**
 * Count commits whose work exists ONLY on this local branch and nowhere
 * recoverable - the commits a worktree/branch deletion would actually destroy.
 * A commit is NOT counted when it is:
 *   - reachable from any remote ref (pushed, so recoverable from the remote), or
 *   - already present in the base branch by patch-id - a rebase, merge-commit,
 *     or cherry-pick re-creates the commit under a new SHA, so it is unreachable
 *     from the remote by SHA yet its work is on the base branch, or
 *   - part of a PR the task already stores as merged (no git call, no network), or
 *   - on a branch whose content is already in its base (`branchAddsNothing`) -
 *     a squash-merge collapses N commits into a single commit whose patch-id
 *     matches none of them, but merging the branch into its base changes
 *     nothing. Local, no network, and it needs no linked PR, or
 *   - part of a PR a fresh lookup finds merged - the fallback for a squash the
 *     base has since rewritten, so the branch no longer merges clean.
 *
 * Best-effort: every failure path returns a count no smaller than the
 * provably-local set, so the result can only drop false positives, never hide
 * genuinely at-risk work.
 */
export async function countLocalOnlyCommits(checkPath: string, pr?: PrMergeContext, branch?: LocalBranch): Promise<number> {
  const git = gitAt(checkPath);
  const tip = branch ? `refs/heads/${branch.name}` : 'HEAD';

  // Commits on the branch reachable from no remote ref (by SHA). Anything pushed is
  // recoverable from the remote and excluded here, a fork PR's head included.
  const pushedHeads = await existingCommits(git, pr?.prHeadShas ?? []);
  const localOnly = (await git.raw(['rev-list', tip, '--not', '--remotes', ...pushedHeads]))
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
  if (localOnly.length === 0) return 0;

  const base = branch?.baseBranch ?? await resolveBaseBranch(git);

  // Drop commits already present in the base branch by CONTENT (patch-id). This
  // is what makes a rebase-merged branch read clean: the rebased copies live on
  // origin/<base> under new SHAs, and `git cherry` marks the originals '-'.
  const contentMerged = await contentMergedShas(git, base, tip);
  const remaining = localOnly.filter((sha) => !contentMerged.has(sha));
  if (remaining.length === 0) return 0;

  // A stored 'merged' answers with no git call and no network.
  if (pr?.prState === 'merged') return 0;

  // Patch-id cannot see a squash. Merging a squash-merged branch into its base
  // changes nothing, so deleting it loses nothing, with or without a linked PR.
  // The Changes panel asks the same check, so the two agree when they name the same base.
  // The base branch itself is skipped: with no `origin/<base>` the check compares
  // it with itself and would clear every commit.
  const isBase = branch ? branch.name === base : await isOnBranch(git, base);
  if (!isBase && await branchAddsNothing(readGitOrNull(git), base, tip)) return 0;

  // A squash the base has since rewritten no longer merges clean. A bounded
  // fresh lookup of the linked PR catches "merged just now, stored state not
  // refreshed".
  if (await isPrMergedNow(checkPath, pr)) return 0;

  return remaining.length;
}

/** `git.raw` for branchAddsNothing: stdout, or null when git refused. A down host throws. */
function readGitOrNull(git: GitClient): ReadGit {
  return async (args) => {
    try {
      return await git.raw([...args]);
    } catch (error) { // report-ok: a refused ref, a conflicting merge or a git older than 2.38 is an answer here, and a down host is rethrown
      if (error instanceof RemoteGitUnavailableError) throw error;
      return null;
    }
  };
}

/**
 * The full sha of each commit the checkout holds, from shas a host named. One
 * absent here (a PR head never fetched) is left out, since `rev-list` would
 * refuse it and count nothing.
 */
async function existingCommits(git: GitClient, shas: readonly string[]): Promise<string[]> {
  const resolved = await Promise.all(shas.filter((sha) => HOST_SHA_SHAPE.test(sha)).map(async (sha) => {
    try {
      const full = (await git.raw(['rev-parse', '--verify', '--quiet', `${sha}^{commit}`])).trim();
      return HOST_SHA_SHAPE.test(full) ? full : null;
    } catch (error) { // report-ok: a commit the checkout does not have is an answer here, and a down host is rethrown
      if (error instanceof RemoteGitUnavailableError) throw error;
      return null;
    }
  }));
  return [...new Set(resolved.filter((full): full is string => full !== null))];
}

/** Whether HEAD is the local branch `branch`. A detached HEAD is on no branch. */
async function isOnBranch(git: GitClient, branch: string): Promise<boolean> {
  try {
    return (await git.raw(['symbolic-ref', '--short', '-q', 'HEAD'])).trim() === branch;
  } catch {
    // report-ok: a detached HEAD exits 1 here, and it is on no branch.
    return false;
  }
}

/** SHAs reachable from `tip` whose patch-id already exists in the base branch. */
async function contentMergedShas(git: GitClient, base: string, tip: string): Promise<Set<string>> {
  // `origin/<base>` first (current after the probe's fetch), then local `<base>`.
  for (const upstream of [`origin/${base}`, base]) {
    try {
      const output = await git.raw(['cherry', '-v', upstream, tip]);
      const merged = new Set<string>();
      for (const line of output.split('\n')) {
        const trimmed = line.trim();
        // `git cherry` prints '+ <sha> <subject>' (absent upstream) or
        // '- <sha> <subject>' (present upstream by patch-id).
        if (!trimmed.startsWith('-')) continue;
        const sha = trimmed.split(/\s+/)[1];
        if (sha) merged.add(sha);
      }
      return merged;
    } catch {
      // report-ok: the upstream ref is missing, so the next is tried. Giving up only keeps
      // the unpushed-commits warning (no false negative).
      continue;
    }
  }
  return new Set();
}

/** The base branch the worktree forked from, recorded at creation; falls back to 'main'. */
async function resolveBaseBranch(git: GitClient): Promise<string> {
  try {
    const configured = (await git.raw(['config', 'kangentic.baseBranch'])).trim();
    if (configured) return configured;
  } catch {
    // report-ok: the key is not set (older worktree, or branched outside Kangentic), and
    // 'main' stands in.
  }
  return 'main';
}

/** Whether a fresh lookup finds the task's linked PR merged (covers squash and any merge strategy). */
async function isPrMergedNow(checkPath: string, pr?: PrMergeContext): Promise<boolean> {
  if (pr?.prNumber == null) return false;
  // Its number here names another PR, whose merge says nothing about this branch.
  if (pr.prUrl && await pullRequestIsForeignTo(pr.prUrl, checkPath)) return false;
  try {
    const resolved = await withTimeout(resolvePRByNumber(checkPath, pr.prNumber), PR_LOOKUP_TIMEOUT_MS);
    return resolved?.state === 'merged';
  } catch {
    // report-ok: gh is missing, signed out, offline or timed out, and the unpushed-commits
    // warning is kept.
    return false;
  }
}

/** Resolve `promise`, or reject after `timeoutMs`, so a hung `gh` cannot stall the Done dialog. */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('pr-lookup-timeout')), timeoutMs);
    promise.then(
      (value) => { clearTimeout(timer); resolve(value); },
      (error) => { clearTimeout(timer); reject(error); },
    );
  });
}
