/**
 * Stage, unstage and discard whole files in a task's checkout or a Command
 * Terminal's, from the Changes panel. These work while the agent runs, because
 * staging moves only the index, and a discard re-reads the file and refuses
 * when it changed since the user looked at it.
 *
 * Every named path goes through `--literal-pathspecs`, so a route file such as
 * `app/[id]/page.tsx` names that file and never a glob. "All" keeps git's `:/`
 * magic, which literal mode turns off.
 */

import fs from 'node:fs';
import path from 'node:path';
import type { GitDiscardFileInput, GitFileSnapshot, GitStageFilesInput } from '../../shared/git/git-work-state';
import { RefusalError } from '../../shared/error-reporting/refusal';
import { assertTargetUsable, isDirectoryActionRunning, type ResolvedGitTarget } from './action-target';
import { runGitCaptured, type CapturedGitRun } from './run-git-captured';
import { failureLine } from './failure';
import { remoteGitRunnerFor } from '../git/remote-git';

/** Staging touches only the index, so a run that takes longer than this is stuck. */
const STAGE_TIMEOUT_MS = 30_000;

/** Git's own reason, for a toast: what it refused and why. */
function gitRefusal(run: CapturedGitRun): RefusalError {
  if (run.unfinished === 'timeout') return new RefusalError('Git did not finish in time');
  if (run.unfinished === 'unavailable') return new RefusalError(run.stderr || 'The host did not answer');
  return new RefusalError(failureLine(run) || 'Git could not change this file');
}

async function runOrRefuse(directory: string, args: readonly string[]): Promise<CapturedGitRun> {
  const run = await runGitCaptured(directory, args, { timeoutMs: STAGE_TIMEOUT_MS });
  if (run.exitCode !== 0) throw gitRefusal(run);
  return run;
}

/**
 * Paths the renderer named, checked and normalized: an array of repo-relative
 * file paths that stay inside the checkout. Each one reaches git after `--`, so
 * a name that looks like an option is still a path.
 */
export function checkedPaths(paths: unknown): string[] {
  if (!Array.isArray(paths)) throw new RefusalError('No file was named');
  const checked = new Set<string>();
  for (const entry of paths) {
    if (typeof entry !== 'string' || entry.length === 0) throw new RefusalError('No file was named');
    // A backslash separates folders only on Windows; elsewhere it is part of a file name.
    const slashed = process.platform === 'win32' ? entry.replace(/\\/g, '/') : entry;
    const normalized = path.posix.normalize(slashed);
    if (normalized === '.' || normalized === './') throw new RefusalError('No file was named');
    if (path.posix.isAbsolute(normalized) || /^[A-Za-z]:[\\/]/.test(normalized) || normalized === '..' || normalized.startsWith('../')) {
      throw new RefusalError('That file is outside this checkout');
    }
    checked.add(normalized);
  }
  if (checked.size === 0) throw new RefusalError('No file was named');
  return [...checked];
}

/** Per folder, one staging change at a time, in click order. A second click waits for the first. */
const stagingQueues = new Map<string, Promise<unknown>>();

async function inStagingQueue<T>(directory: string, run: () => Promise<T>): Promise<T> {
  const key = path.resolve(directory);
  const previous = stagingQueues.get(key) ?? Promise.resolve();
  // report-ok: the earlier change's failure was its own caller's; this one runs either way
  const next = previous.then(run, run);
  // report-ok: the queue keeps only that the change ended; `next` below hands its failure to the caller
  const settled = next.then(() => undefined, () => undefined);
  stagingQueues.set(key, settled);
  try {
    return await next;
  } finally {
    if (stagingQueues.get(key) === settled) stagingQueues.delete(key);
  }
}

/**
 * The checked-out branch, or null when HEAD is detached. One git run: staging
 * needs only the branch, not the counts a commit reads. An unborn branch (no
 * commit yet) still names its branch.
 */
async function readCheckedOutBranch(directory: string): Promise<string | null> {
  const run = await runGitCaptured(directory, ['symbolic-ref', '--quiet', '--short', 'HEAD'], { timeoutMs: STAGE_TIMEOUT_MS });
  if (run.exitCode === 0) return run.stdout.trim() || null;
  // git's own "not a symbolic ref": a detached HEAD.
  if (run.exitCode === 1) return null;
  throw gitRefusal(run);
}

/** The checkout is one a staging change may touch. A commit or push in the folder goes first. */
async function readUsableTarget(resolved: ResolvedGitTarget): Promise<void> {
  if (isDirectoryActionRunning(resolved.directory)) throw new RefusalError('Wait for the commit or push to finish');
  if (!remoteGitRunnerFor(resolved.directory) && !fs.existsSync(resolved.directory)) {
    throw new RefusalError('The folder is gone');
  }
  assertTargetUsable(resolved, { branch: await readCheckedOutBranch(resolved.directory) });
}

async function hasHead(directory: string): Promise<boolean> {
  // Only git's own "no such revision" (exit 1) means there is no commit yet.
  return (await runGitCaptured(directory, ['rev-parse', '--verify', '--quiet', 'HEAD'], { timeoutMs: STAGE_TIMEOUT_MS })).exitCode !== 1;
}

/** The git arguments for a stage or unstage. Exported for the unit test. */
export function stagingArgs(input: { paths: readonly string[] | 'all'; staged: boolean }, withHead: boolean): string[] {
  const all = input.paths === 'all';
  const named = all ? [] : checkedPaths(input.paths);
  const literal = all ? [] : ['--literal-pathspecs'];
  if (input.staged) return [...literal, 'add', '-A', '--', ...(all ? [':/'] : named)];
  if (withHead) return [...literal, 'restore', '--staged', '--', ...(all ? [':/'] : named)];
  // Before the first commit there is no HEAD to restore from. `-f` because a file
  // edited after it was staged differs from both the index and the work tree,
  // which `rm` otherwise refuses; `--ignore-unmatch` so a path already gone from
  // the index does not fail the others.
  return [...literal, 'rm', '-r', '-f', '--cached', '-q', '--ignore-unmatch', '--', ...(all ? ['.'] : named)];
}

export async function stageFilesInTarget(resolved: ResolvedGitTarget, input: GitStageFilesInput): Promise<void> {
  if (input.paths !== 'all') checkedPaths(input.paths);
  return inStagingQueue(resolved.directory, async () => {
    await readUsableTarget(resolved);
    const withHead = input.staged ? true : await hasHead(resolved.directory);
    await runOrRefuse(resolved.directory, stagingArgs(input, withHead));
  });
}

/**
 * The object id git would store for the file as it is on disk now, or null when
 * there is no file. Git hashes it, so line ending and filter rules apply the
 * same way each time, and it works for a project on a host.
 */
async function readObjectId(directory: string, file: string): Promise<string | null> {
  const run = await runGitCaptured(directory, ['--literal-pathspecs', 'hash-object', '--', file], { timeoutMs: STAGE_TIMEOUT_MS });
  if (run.exitCode === 0) return run.stdout.trim() || null;
  if (run.unfinished !== null) throw gitRefusal(run);
  // Only the OS's "no such file" means the file is not there. A file git could
  // not open for another reason (permission denied) is a refusal, never
  // "missing", or a discard would delete it. A host that prints this in another
  // language refuses too, which is the safe side.
  if (/no such file or directory|does not exist/i.test(run.stderr)) return null;
  throw gitRefusal(run);
}

export async function snapshotFileInTarget(resolved: ResolvedGitTarget, file: string): Promise<GitFileSnapshot> {
  const [checked] = checkedPaths([file]);
  return { path: checked, objectId: await readObjectId(resolved.directory, checked) };
}

async function isTracked(directory: string, file: string): Promise<boolean> {
  const run = await runOrRefuse(directory, ['--literal-pathspecs', 'ls-files', '--', file]);
  return run.stdout.trim().length > 0;
}

export async function discardFileInTarget(resolved: ResolvedGitTarget, input: GitDiscardFileInput): Promise<void> {
  const [file] = checkedPaths([input.path]);
  return inStagingQueue(resolved.directory, async () => {
    await readUsableTarget(resolved);
    const directory = resolved.directory;
    // Tracked first, then the check, then the discard: the check sits next to the
    // run it guards, so an agent write lands in as short a gap as git allows.
    const tracked = await isTracked(directory, file);
    const now = await readObjectId(directory, file);
    if (now !== input.expectedObjectId) {
      throw new RefusalError(`${path.posix.basename(file)} changed since it was shown. Look again before discarding.`);
    }
    if (tracked) {
      await runOrRefuse(directory, ['--literal-pathspecs', 'restore', '--worktree', '--', file]);
      return;
    }
    // Untracked: git deletes only this file. No -d, so a folder is never removed.
    await runOrRefuse(directory, ['--literal-pathspecs', 'clean', '-f', '-q', '--', file]);
  });
}
