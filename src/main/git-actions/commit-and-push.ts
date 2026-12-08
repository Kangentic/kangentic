import { remoteGitRunnerFor } from '../git/remote-git';
import { isOptionShapedRef } from '../git/base-ref';
import { isSafeBranchName } from '../git/push-command';
import { HOST_SHA_SHAPE } from '../git/worktree-head';
import { withTempTextFile } from '../shared/temp-text-file';
import type { GitWorkDetail } from '../git/work-state';
import { classifyGitRun, failureLine, FAILURE_OUTPUT_MAX_CHARS, type GitActionFailure } from './failure';
import { outputTail, runGitCaptured, type CapturedGitRun } from './run-git-captured';

/** The outcome of one git step: the step's failure, or null when it worked. */
export type StepOutcome = GitActionFailure | null;

function failureOf(step: GitActionFailure['step'], run: CapturedGitRun): GitActionFailure {
  return classifyGitRun(step, run, outputTail(run, FAILURE_OUTPUT_MAX_CHARS));
}

/**
 * Undo `git add -A` after a commit that failed. Nothing was staged before it
 * (that is when it runs), so unstaging everything restores the index exactly.
 * Left staged, the next Commit would take these versions and miss what the agent
 * changed to fix the hook. `restore --staged`, not `reset`, which would also drop
 * a merge in progress. Before the first commit there is no HEAD to restore from, and
 * only then is `rm --cached` the same undo: with a HEAD it stages the deletion of
 * every file, which the next Commit would take.
 */
async function unstageAll(directory: string, hasHead: boolean): Promise<void> {
  await runGitCaptured(directory, hasHead
    ? ['restore', '--staged', '--', ':/']
    : ['rm', '-r', '--cached', '-q', '--', '.']);
}

/** Commit what is staged, or every change when nothing is. Never skips hooks. */
export async function commitChanges(directory: string, work: GitWorkDetail, message: string): Promise<StepOutcome> {
  const stageAll = work.stagedFileCount === 0;
  let hasHead = true;
  if (stageAll) {
    // Only git's own "no such revision" (exit 1) means there is no commit yet.
    hasHead = (await runGitCaptured(directory, ['rev-parse', '--verify', '--quiet', 'HEAD'])).exitCode !== 1;
    const added = await runGitCaptured(directory, ['add', '-A', '--', ':/']);
    if (added.exitCode !== 0) return failureOf('commit', added);
  }
  // A host has no file of this computer's, so its message is an argument there.
  const committed = remoteGitRunnerFor(directory)
    ? await runGitCaptured(directory, ['commit', '-m', message])
    : await withTempTextFile(message, (filePath) => runGitCaptured(directory, ['commit', '-F', filePath]));
  if (committed.exitCode === 0) return null;
  if (stageAll) await unstageAll(directory, hasHead);
  return failureOf('commit', committed);
}

/**
 * Where a push goes: a remote's name, or a fork PR's head repository by URL
 * (`work.pushUrl`), the branch, and whether it is the branch's first push. A
 * fork's branch is never published: its head is already there.
 */
export interface PushDestination {
  /** The remote's name, or the fork's URL. */
  target: string;
  /** How a person reads `target`: the remote's name, or the fork's `owner/repo`. */
  label: string;
  branch: string;
  publish: boolean;
  /** Pushed to a fork by URL: no remote-tracking ref moves, so nothing records it but the task. */
  byUrl: boolean;
}

/**
 * Whether a remote (a name or a URL) and a branch can go to git as positional
 * arguments: neither reads as an option, and the branch makes a plain
 * `refs/heads/<branch>`. Checked here, not with `--`, which every git a host
 * runs would have to honor the same way.
 */
function isPassableTarget(target: string, branch: string): boolean {
  return !isOptionShapedRef(target) && isSafeBranchName(branch) && !/[\s:]/.test(branch);
}

export function pushDestination(work: GitWorkDetail): PushDestination | null {
  if (work.branch === null) return null;
  if (work.pushUrl) {
    if (!work.pushTarget) return null;
    return { target: work.pushUrl, label: work.pushRepository ?? work.pushUrl, branch: work.pushTarget, publish: false, byUrl: true };
  }
  if (work.pushRemote === null) return null;
  return { target: work.pushRemote, label: work.pushRemote, branch: work.pushTarget ?? work.branch, publish: work.pushTarget === null, byUrl: false };
}

/**
 * Push HEAD to its branch on the remote, named in full so `push.default` cannot
 * change where it lands. Never forces. `-u` only on the first push, when the
 * branch is its own; a push by URL has no remote to track.
 */
export async function pushCommits(directory: string, work: GitWorkDetail): Promise<StepOutcome> {
  const destination = pushDestination(work);
  if (!destination) {
    const message = work.pushUrl ? 'The pull request names no branch to push to' : 'This repository has no remote';
    return { for: 'user', step: 'push', message };
  }
  // A fork's URL and branch come from a host's answer: refuse one git would read as an option.
  if (!isPassableTarget(destination.target, destination.branch)) {
    return { for: 'user', step: 'push', message: `Git cannot push to ${destination.label}/${destination.branch}` };
  }
  const pushed = await runGitCaptured(directory, [
    'push',
    ...(destination.publish ? ['-u'] : []),
    destination.target,
    `HEAD:refs/heads/${destination.branch}`,
  ]);
  return pushed.exitCode === 0 ? null : failureOf('push', pushed);
}

/**
 * Bring a fork PR's newer head into the checkout: fetch its branch from the
 * fork, then fast-forward to the head the host named, not `FETCH_HEAD`, so a
 * fetch that raced another cannot swap what is merged. The merge also proves
 * the fetch brought that commit. Never merges or rebases: a branch that moved
 * on both sides is `cannot-ff`, for the agent. `beforeMerge` runs with no await
 * between it and the merge, so the caller's occupancy check holds for it.
 */
export async function pullPullRequestHead(directory: string, work: GitWorkDetail, beforeMerge: () => void = () => {}): Promise<StepOutcome> {
  const source = work.pushUrl ?? work.pushRemote;
  const branch = work.pushTarget;
  const sha = work.pullRequestHeadSha;
  if (!source || !branch || !sha) return { for: 'user', step: 'pull', message: 'The pull request names no branch to pull from' };
  if (!isPassableTarget(source, branch) || !HOST_SHA_SHAPE.test(sha)) {
    return { for: 'user', step: 'pull', message: 'The pull request names a branch git cannot pull from' };
  }
  const fetched = await runGitCaptured(directory, ['fetch', '--no-tags', source, `refs/heads/${branch}`]);
  if (fetched.unfinished || fetched.exitCode !== 0) {
    const classified = failureOf('pull', fetched);
    return classified.for === 'user' ? classified : { for: 'user', step: 'pull', message: failureLine(fetched) };
  }
  beforeMerge();
  const merged = await runGitCaptured(directory, ['merge', '--ff-only', sha]);
  if (merged.exitCode === 0) return null;
  // A merge that did not run (a timeout, a host that went away) is the user's; one git refused is the agent's.
  const classified = failureOf('pull', merged);
  return merged.unfinished ? classified : { for: 'agent', step: 'pull', output: outputTail(merged, FAILURE_OUTPUT_MAX_CHARS) };
}
