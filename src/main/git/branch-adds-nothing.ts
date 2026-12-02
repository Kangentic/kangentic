/**
 * Whether a branch adds anything its base lacks, by content rather than by
 * commit count. A squash-merged branch keeps commits that no remote ref holds,
 * and a branch with its base merged back in counts that merge as ahead, yet
 * neither has a change to push or to open a pull request for. The work state
 * and the Changes panel header both ask this, so their answers agree.
 *
 * Local: it never fetches. Callers ask only for a branch that has commits
 * ahead or on no remote, so a clean checkout pays nothing. The full check is
 * four git calls, about 330 ms on Windows for a diverged branch in the
 * Kangentic repository, and the work state is read every few seconds. So the
 * answer is kept per pair of commits, and a repeat read costs the one call that
 * names them. The work state poll and the Changes panel header can ask about
 * the same pair at once, so a check in flight is shared rather than run twice.
 */

import { isOptionShapedRef } from './base-ref';

/** Runs one git command in the checkout: its stdout, or null when git refused. A host that could not be asked throws. */
export type ReadGit = (args: readonly string[]) => Promise<string | null>;

/**
 * Answers by `<base sha>:<HEAD sha>`. The answer depends on those two commits
 * alone, so it holds in any checkout and only a new commit on either side asks
 * again. Oldest dropped first past the cap.
 */
const answerByCommits = new Map<string, boolean>();
const ANSWER_CAP = 256;

/** Checks still running, by the same key, so a second caller waits on the first. */
const checkInFlight = new Map<string, Promise<boolean>>();

const OBJECT_ID = /^[0-9a-f]{40,64}$/;

interface ResolvedCommits {
  baseRef: string;
  key: string;
}

/**
 * The base ref work is counted against (`origin/<base>` when it exists, else
 * the local `<base>`), with the base and HEAD commits from the same call.
 */
async function resolveCommits(readGit: ReadGit, baseBranch: string): Promise<ResolvedCommits | null> {
  if (!baseBranch || isOptionShapedRef(baseBranch)) return null;
  for (const baseRef of [`origin/${baseBranch}`, baseBranch]) {
    const output = await readGit(['rev-parse', `${baseRef}^{commit}`, 'HEAD']);
    if (output === null) continue;
    const [baseSha, headSha] = output.split(/\r?\n/).map((line) => line.trim());
    if (baseSha && headSha && OBJECT_ID.test(baseSha) && OBJECT_ID.test(headSha)) {
      return { baseRef, key: `${baseSha}:${headSha}` };
    }
  }
  return null;
}

function remember(key: string, answer: boolean): boolean {
  if (answerByCommits.size >= ANSWER_CAP) {
    const oldest = answerByCommits.keys().next().value;
    if (oldest !== undefined) answerByCommits.delete(oldest);
  }
  answerByCommits.set(key, answer);
  return answer;
}

/**
 * True when HEAD's content is already in its base:
 * - HEAD's tree equals the base's tree, or its fork point's tree (the base
 *   merged back into a branch whose own work had landed by squash).
 * - Merging HEAD into the base changes nothing (a squash-merged branch before
 *   any merge back). `merge-tree --write-tree` needs git 2.38; older git, or a
 *   conflict, answers null, which reads as "adds something", the safe side.
 *   It stores the merged trees in the object database. Equal trees share one
 *   object, so a repeat read adds nothing.
 *
 * A merge that git refused is kept as "adds something". A refusal earlier in
 * the check keeps nothing, so the next read asks again.
 */
export async function branchAddsNothing(readGit: ReadGit, baseBranch: string): Promise<boolean> {
  const commits = await resolveCommits(readGit, baseBranch);
  if (commits === null) return false;
  const known = answerByCommits.get(commits.key);
  if (known !== undefined) return known;
  const running = checkInFlight.get(commits.key);
  if (running) return running;
  const check = checkContent(readGit, commits);
  checkInFlight.set(commits.key, check);
  try {
    return await check;
  } finally {
    checkInFlight.delete(commits.key);
  }
}

async function checkContent(readGit: ReadGit, commits: ResolvedCommits): Promise<boolean> {
  const { baseRef } = commits;
  const mergeBase = (await readGit(['merge-base', baseRef, 'HEAD']))?.trim();
  if (!mergeBase) return false;
  const trees = await readGit(['rev-parse', 'HEAD^{tree}', `${baseRef}^{tree}`, `${mergeBase}^{tree}`]);
  if (trees === null) return false;
  const [headTree, baseTree, forkTree] = trees.split(/\r?\n/).map((line) => line.trim());
  if (!headTree || !baseTree) return false;
  if (headTree === baseTree || headTree === forkTree) return remember(commits.key, true);
  const merged = await readGit(['merge-tree', '--write-tree', baseRef, 'HEAD']);
  // A conflict, a git older than 2.38 and a refusal all arrive as null. Each
  // reads as "adds something", the safe side, and is kept like any answer, so a
  // branch that conflicts with its base does not pay the merge on every read.
  // A host that could not be asked throws instead and keeps nothing.
  if (merged === null) return remember(commits.key, false);
  return remember(commits.key, merged.split(/\r?\n/)[0]?.trim() === baseTree);
}
