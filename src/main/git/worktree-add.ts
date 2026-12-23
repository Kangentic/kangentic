import fs from 'node:fs';
import { gitAt, type GitClient } from './git-client';
import { GitCommandError, type WorktreeLeft } from './git-command-error';
import { parseWorktreePorcelain } from './worktree-porcelain';
import { isSamePath } from '../shared/paths';

/**
 * `git worktree add`, `git switch -c` and `git checkout`, which all run the repository's
 * `post-checkout` hook last and exit non-zero when it does. By then the checkout is finished,
 * so such a hook would fail every start in the project over a checkout with nothing wrong with
 * it. Git's exit code cannot tell that from a checkout that stopped halfway, so what is on disk
 * decides, and any doubt leaves it a failure.
 *
 * Main keeps the hook's output in its own log. It is the project's text, so a report never
 * carries it.
 */

/**
 * The per-command `-c core.longpaths=true` a checkout passes on Windows, to
 * prevent "Filename too long" errors when the project contains deeply nested
 * files (e.g. .NET migrations). It does not modify the project's git config.
 * Windows-only (uses the \\?\ extended-length path prefix); macOS/Linux have
 * a 1024-4096 byte PATH_MAX and are unaffected. Read per call, not at module
 * load, so a test that stubs `process.platform` sees its own platform.
 */
export function longPathsCommandConfig(): string[] {
  return process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : [];
}

/**
 * Where the new worktree's HEAD has to be. `detachedAt` is the commit `startCommitOf` read before
 * the add, or null when there was none to read, which leaves a failed add a failure.
 */
export type ExpectedHead = { branch: string } | { detachedAt: string | null };

export interface WorktreeAdd {
  worktreePath: string;
  /** The whole git command, `-c` options included. */
  args: string[];
  expected: ExpectedHead;
  /** The caller found an empty folder it could not delete, and adds into it. */
  reusesEmptyFolder: boolean;
  signal?: AbortSignal;
}

/** What a failed add left, or `finished` when the worktree is whole and only the exit code was not. */
type AfterFailedAdd = WorktreeLeft | 'finished';

/** The last of a hook's output a log line keeps. A host's script cuts its copy to the same length. */
export const HOOK_OUTPUT_LOG_CHARS = 2_000;

/**
 * The commit `startPoint` names now, or null when git cannot say. Read before the checkout runs: a
 * start point is often `origin/<base>`, and a fetch that lands during the checkout moves it, so
 * reading it after a failed one would compare the new HEAD with a commit git was never asked for.
 */
export async function startCommitOf(git: GitClient, startPoint: string): Promise<string | null> {
  try {
    return (await commitOf(git, startPoint)) || null;
  } catch {
    // report-ok: the checkout that follows names the same start point, and its error is thrown.
    return null;
  }
}

/**
 * Run a `worktree add`. Resolves when git made the worktree, a non-zero exit after it
 * finished included. Rejects with git's own error otherwise, which then says what the add
 * left behind (`GitCommandError.worktreeLeft`), read here before anyone cleans up.
 */
export async function addWorktree(git: GitClient, add: WorktreeAdd): Promise<void> {
  const wasFree = await folderIsFree(add.worktreePath, add.reusesEmptyFolder);
  try {
    await git.raw(add.args);
  } catch (error) {
    if (!(error instanceof GitCommandError) || add.signal?.aborted) throw error;
    // A worktree that was there before the add is not the add's, however whole it looks.
    const after = wasFree ? await stateAfterFailedAdd(git, add) : 'unknown';
    if (after !== 'finished') {
      error.worktreeLeft = after;
      throw error;
    }
    logFinishedAnyway('worktree add', add.worktreePath, error);
  }
}

/**
 * Run a spare worktree's `switch -c <branchName> <startPoint>`, the claim's one mutation.
 * Only HEAD is read after a failure: git moves it once the files are written, and the
 * spare's setup script may have changed files long before the claim. `startCommit` is what
 * `startCommitOf` read before the claim.
 */
export async function switchToNewBranch(
  worktreeGit: GitClient,
  claim: { worktreePath: string; args: string[]; branchName: string; startCommit: string | null },
): Promise<void> {
  try {
    await worktreeGit.raw(claim.args);
  } catch (error) {
    if (!(error instanceof GitCommandError) || !await isOnNewBranch(worktreeGit, claim.branchName, claim.startCommit)) throw error;
    logFinishedAnyway('switch', claim.worktreePath, error);
  }
}

/**
 * Run `git checkout <ref>` in a folder that is checked out already. A failed one counts when HEAD
 * is where the ref asked for. Git moves it last, after the files, and a checkout it refuses leaves
 * it alone. `mustBeClean` also asks for no changed tracked file, for a caller that promises it.
 */
export async function checkOutRef(git: GitClient, checkout: { directory: string; ref: string; mustBeClean?: boolean }): Promise<void> {
  try {
    await git.checkout(checkout.ref);
  } catch (error) {
    if (!(error instanceof GitCommandError) || !await isCheckedOut(git, checkout.ref, checkout.mustBeClean ?? false)) throw error;
    logFinishedAnyway('checkout', checkout.directory, error);
  }
}

async function isCheckedOut(git: GitClient, ref: string, mustBeClean: boolean): Promise<boolean> {
  try {
    const head = (await git.raw(['symbolic-ref', '-q', 'HEAD'])).trim();
    if (head !== `refs/heads/${ref}`) {
      // A tag or a commit detaches HEAD at its commit. A local branch never does, so HEAD detached
      // at a branch's commit is not on the branch.
      if (head !== '' || await isLocalBranch(git, ref)) return false;
      if (await commitOf(git, 'HEAD') !== await commitOf(git, ref)) return false;
    }
    if (!mustBeClean) return true;
    const status = (await git.raw(['status', '--porcelain', '--branch', '--untracked-files=no'])).trimEnd().split('\n');
    return status[0].startsWith('## ') && status.length === 1;
  } catch {
    // report-ok: a check that fails leaves the checkout a failure, and git's own error is thrown.
    return false;
  }
}

async function isLocalBranch(git: GitClient, name: string): Promise<boolean> {
  return (await git.raw(['for-each-ref', '--format=%(refname)', `refs/heads/${name}`])).split('\n').includes(`refs/heads/${name}`);
}

async function isOnNewBranch(worktreeGit: GitClient, branchName: string, startCommit: string | null): Promise<boolean> {
  if (startCommit === null) return false;
  try {
    const head = (await worktreeGit.raw(['symbolic-ref', '-q', 'HEAD'])).trim();
    if (head !== `refs/heads/${branchName}`) return false;
    return await commitOf(worktreeGit, 'HEAD') === startCommit;
  } catch {
    // report-ok: an unreadable HEAD leaves the switch a failure, and its own error is thrown.
    return false;
  }
}

async function stateAfterFailedAdd(git: GitClient, add: WorktreeAdd): Promise<AfterFailedAdd> {
  try {
    if (await folderIsFree(add.worktreePath, true)) return 'none';
    const listed = await listedWorktree(git, add.worktreePath);
    if (!listed || listed.locked) return 'partial';
    const onExpectedHead = 'branch' in add.expected
      ? listed.branch === add.expected.branch
      : listed.branch === null && listed.head !== null && listed.head === add.expected.detachedAt;
    if (!onExpectedHead) return 'modified';
    // The add's own long path option again: the worktree's config gets it only later, and git
    // without it reads every file past 260 characters as deleted.
    // The branch header proves git answered: a status that was cut short prints nothing, which
    // would otherwise read as a clean tree.
    const status = (await gitAt(add.worktreePath).raw([...longPathsCommandConfig(), 'status', '--porcelain', '--branch', '--untracked-files=all'])).trimEnd().split('\n');
    if (!status[0].startsWith('## ')) return 'unknown';
    return status.length === 1 ? 'finished' : 'modified';
  } catch {
    // report-ok: a check that fails leaves the add a failure, and git's own error is thrown.
    return 'unknown';
  }
}

async function listedWorktree(git: GitClient, worktreePath: string) {
  const realPath = await fs.promises.realpath(worktreePath);
  const entries = parseWorktreePorcelain(await git.raw(['worktree', 'list', '--porcelain']));
  return entries.find((entry) => isSamePath(entry.path, realPath) || isSamePath(entry.path, worktreePath));
}

async function commitOf(git: GitClient, revision: string): Promise<string> {
  return (await git.raw(['rev-parse', '--verify', `${revision}^{commit}`])).trim();
}

/** Nothing at the path, or an empty folder when `emptyCounts`. Unreadable is not free. */
async function folderIsFree(folder: string, emptyCounts: boolean): Promise<boolean> {
  try {
    const entries = await fs.promises.readdir(folder);
    return emptyCounts && entries.length === 0;
  } catch (error) {
    // report-ok: ENOENT is the answer, and any other failure keeps a failed add a failure.
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

function logFinishedAnyway(command: string, folder: string, error: GitCommandError): void {
  console.warn(
    `[WORKTREE] git ${command} exited ${error.exitCode} after it finished ${folder}, as a failing post-checkout hook makes it do. `
    + `The checkout is used as it is. Git wrote:\n${error.stderr.trim().slice(-HOOK_OUTPUT_LOG_CHARS)}`,
  );
}
