import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { Stats } from 'node:fs';
import { clearAccessRules } from './access-rules';
import fs from './original-fs';
import { renameWithRetry, TRANSIENT_HANDLE_CODES } from '../fs/directory-move';
import { gitWorktreeReporter } from './git-worktree-report';
import { isLinkEntry } from './link-check';
import { blockedPathInside, isAccessRefusal, markRulesCleared, removalBlockOf } from './removal-block';
import { isAnyInitScriptRunning, whenNoInitScriptRuns } from './run-init-script';
import { isShuttingDown } from '../shutdown-state';
import { wasSentToErrorReporting } from '../analytics/handled-report';
import type { ProjectFolderLeft } from '../../shared/types';

/**
 * Worktrees a Done move set aside, and the deleter that empties them.
 *
 * A Done move used to delete its worktree in place: the node_modules first,
 * outside the git queue, then the checkout inside it. A pnpm worktree's
 * node_modules is tens of thousands of files, and that delete shared the disk
 * with the next task's install and slowed it. The delete often starts before
 * the install does, so checking for a running install only when the delete
 * starts would change nothing.
 *
 * So the move renames the worktree into
 * `<project>/.kangentic/removed-worktrees/` at once. git and the board see it
 * gone (`WorktreeManager.moveWorktreeAside`). This module then deletes the
 * folder in small batches, and before each batch it waits while any
 * Post-Worktree Script runs (`whenNoInitScriptRuns`). A script that starts
 * mid-delete therefore shares the disk with one batch at most.
 *
 * Restart: nothing here is persisted but the folder itself. Every project open
 * calls `scheduleRemovedWorktreeDeletion` (from `cleanupStaleResourcesAsync`),
 * so a copy a quit left behind is deleted on the next open. A quit never
 * waits for the deleter (`.claude/rules/synchronous-shutdown.md`): it stops
 * between batches once `isShuttingDown()` says so.
 */

/** The folder under `.kangentic/` that holds worktrees moved aside for deletion. */
export const REMOVED_WORKTREES_FOLDER = 'removed-worktrees';

/**
 * Entries removed together between two looks at the gate. A script that starts
 * mid-delete shares the disk with at most this many unlinks, plus the
 * directories they finish emptying. Measured on Windows over 6,239 entries of
 * real npm packages: this walker took 2.2 to 2.5 s against 1.5 to 1.7 s for
 * `fs.promises.rm`, which keeps the whole libuv pool busy. Slower is fine for
 * a delete nothing waits on, and it leaves the disk more room.
 */
const DELETE_BATCH_SIZE = 8;

export function removedWorktreesRootFor(projectPath: string): string {
  return path.join(projectPath, '.kangentic', REMOVED_WORKTREES_FOLDER);
}

/**
 * Refuse to delete anything that is not a direct child of this project's
 * removed-worktrees folder, as `assertRemovableWorktreePath` does for the
 * worktrees folder.
 */
export function assertRemovedWorktreeEntry(projectPath: string, entryPath: string): void {
  const root = path.resolve(removedWorktreesRootFor(projectPath));
  const relative = path.relative(root, path.resolve(entryPath));
  // The separator checks below already refuse anything deeper, so only `..`
  // itself is left to refuse here, never a child whose name starts with dots.
  const isDirectChild = relative !== ''
    && relative !== '..'
    && !path.isAbsolute(relative)
    && !relative.includes(path.sep)
    && !relative.includes('/');
  if (!isDirectChild) {
    throw new Error(`Refusing to delete ${entryPath}: it is not a direct child of ${root}.`);
  }
}

/**
 * Rename `sourcePath` into `root` under a name unique per move, which also
 * records when it moved (`asideTimeOf`). Throws when the rename fails, with
 * nothing moved.
 */
export async function moveIntoFolderWithUniqueName(root: string, sourcePath: string): Promise<string> {
  const uniqueName = `${path.basename(sourcePath)}-${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
  const destination = path.join(root, uniqueName);
  await fs.promises.mkdir(root, { recursive: true });
  await renameWithRetry(sourcePath, destination);
  return destination;
}

/** Older than anything `moveIntoFolderWithUniqueName` wrote, so the "time" is a word. */
const EARLIEST_ASIDE_TIME_MS = Date.UTC(2026, 0, 1);

/** When `moveIntoFolderWithUniqueName` made this name, or null for any other name. */
export function asideTimeOf(name: string): number | null {
  const match = /-([0-9a-z]+)-[0-9a-f]{6}$/.exec(name);
  if (!match) return null;
  const movedAtMs = parseInt(match[1], 36);
  return Number.isFinite(movedAtMs) && movedAtMs >= EARLIEST_ASIDE_TIME_MS ? movedAtMs : null;
}

/**
 * Rename `worktreePath` into the removed-worktrees folder. The name is unique
 * per move, because a task can reach Done again before its first copy is gone.
 * Returns the new path, or null when the rename failed: a process still holds
 * the directory (Windows refuses to rename a directory with a file open in
 * it), or the folders are on different volumes. On null nothing moved.
 */
export async function moveIntoRemovedWorktrees(projectPath: string, worktreePath: string): Promise<string | null> {
  try {
    return await moveIntoFolderWithUniqueName(removedWorktreesRootFor(projectPath), worktreePath);
  } catch (error) {
    // report-ok: a process still holds the directory, or the folders are on different
    // volumes. Every caller then removes the worktree in place through removeWorktree, which
    // reports its own failure through worktreeRemovalReporter.
    const errnoError = error as NodeJS.ErrnoException;
    console.warn(
      `[REMOVED-WORKTREES] Could not move ${worktreePath} aside `
      + `(code=${errnoError.code ?? 'unknown'}): ${errnoError.message}`,
    );
    return null;
  }
}

// ---------------------------------------------------------------------------
// Link-safe tree delete
// ---------------------------------------------------------------------------

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | undefined)?.code;
}

/**
 * Retry the codes Windows returns for a moment while antivirus or the search
 * indexer still holds a handle (`TRANSIENT_HANDLE_CODES`): a parent's `rmdir`
 * right after its children went can read ENOTEMPTY. The in-place removal this
 * replaced retried them too (`rm-with-retry.ts`); without a retry one such
 * moment would leave the whole copy for the next project open.
 */
const TRANSIENT_RETRY_DELAYS_MS = [100, 200, 400] as const;

export async function retryTransient(operation: () => Promise<void>): Promise<void> {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await operation();
      return;
    } catch (error) {
      const code = errorCode(error);
      if (!code || !TRANSIENT_HANDLE_CODES.has(code) || attempt >= TRANSIENT_RETRY_DELAYS_MS.length) throw error;
      await new Promise((resolve) => setTimeout(resolve, TRANSIENT_RETRY_DELAYS_MS[attempt]));
    }
  }
}

/**
 * Run `operation`, and on macOS and Linux, when it fails because the parent
 * directory is read-only, make the parent writable once and run it again.
 * Removing an entry needs write access to its directory there, and some tools
 * leave their folders read-only (Go's module cache sets 0o555). Windows has no
 * such bit on a directory, so it never gets here.
 *
 * Never for the root of a delete. Its parent is outside the tree, and a project
 * delete's is the user's own project folder, whose mode is not ours to change.
 */
async function withWritableParent(entryPath: string, position: EntryPosition, operation: () => Promise<void>): Promise<void> {
  try {
    await operation();
  } catch (error) {
    const code = errorCode(error);
    if (position === 'root' || process.platform === 'win32' || (code !== 'EACCES' && code !== 'EPERM')) throw error;
    await fs.promises.chmod(path.dirname(entryPath), 0o700);
    await operation();
  }
}

/** Whether an entry is the folder a delete was asked for, or something under it. */
type EntryPosition = 'root' | 'inside';

/**
 * How many entries of one walk may use up their retries before the rest get one
 * try each. A walk goes on past an entry that stays, so without a bound a folder
 * of a thousand held files would spend 700 ms on each. The entries of one batch
 * run together and each asks before it starts, so the batch that reaches the
 * bound can pass it by up to `DELETE_BATCH_SIZE - 1`.
 */
const MAX_LASTING_FAILURES_RETRIED = 3;

interface TreeDeletion {
  /** Resolves false to stop before the next batch. */
  beforeBatch: () => Promise<boolean>;
  onRemoved: () => void;
  /** Told the errno of each failure the walk goes on past, not only the one it rejects with. */
  onKept?: (code: string | undefined) => void;
}

/** One walk: what it was asked, and what it could not remove so far. */
interface TreeWalk extends TreeDeletion {
  /** The entry's own error the walk rejects with: the first refused one's, else the first. */
  failure: NodeJS.ErrnoException | null;
  /** Entries that failed through every retry. */
  lastingFailures: number;
}

/** `retryTransient`, until enough entries of this walk have used it up. */
async function retryWithin(walk: TreeWalk, operation: () => Promise<void>): Promise<void> {
  if (walk.lastingFailures >= MAX_LASTING_FAILURES_RETRIED) return operation();
  try {
    await retryTransient(operation);
  } catch (error) {
    if (TRANSIENT_HANDLE_CODES.has(errorCode(error) ?? '')) walk.lastingFailures += 1;
    throw error;
  }
}

/** Whether the filesystem answered with this error. Any other is a defect: Node's own codes start with `ERR_`. */
function isFilesystemError(error: unknown): error is NodeJS.ErrnoException {
  const code: unknown = errorCode(error);
  return typeof code === 'string' && !code.startsWith('ERR_');
}

/**
 * Note an entry that would not go, so the walk can go on without it. A defect
 * ends the walk instead. The error keeps its own errno and stack, and always
 * names the entry. A refused entry takes the place of one a program only holds:
 * the hold ends by itself, and the refusal is what the user has to be told about.
 */
function recordFailure(walk: TreeWalk, entryPath: string, error: unknown): void {
  if (!isFilesystemError(error)) throw error;
  walk.onKept?.(error.code);
  if (walk.failure && (isAccessRefusal(walk.failure.code) || !isAccessRefusal(error.code))) return;
  error.path ??= entryPath;
  walk.failure = error;
}

/** Remove a link itself, never what it points at. */
async function removeLink(walk: TreeWalk, entryPath: string, stats: Stats, position: EntryPosition): Promise<void> {
  await retryWithin(walk, () => withWritableParent(entryPath, position, async () => {
    // A junction `lstat` reported as a directory: rmdir removes the reparse
    // point and leaves the target alone.
    if (process.platform === 'win32' && stats.isDirectory()) {
      await fs.promises.rmdir(entryPath);
      return;
    }
    try {
      await fs.promises.unlink(entryPath);
    } catch (error) {
      // A directory symlink on Windows, on a Node that refuses to unlink one.
      if (process.platform === 'win32' && errorCode(error) === 'EPERM') {
        await fs.promises.rmdir(entryPath);
        return;
      }
      throw error;
    }
  }));
}

async function removeFile(walk: TreeWalk, entryPath: string, position: EntryPosition): Promise<void> {
  await retryWithin(walk, () => withWritableParent(entryPath, position, async () => {
    try {
      await fs.promises.unlink(entryPath);
    } catch (error) {
      // Windows refuses to unlink a read-only file until the attribute is cleared.
      if (process.platform === 'win32' && errorCode(error) === 'EPERM') {
        await fs.promises.chmod(entryPath, 0o666);
        await fs.promises.unlink(entryPath);
        return;
      }
      throw error;
    }
  }));
}

/**
 * Remove one entry that is not a real directory: a link, a file, or a path
 * already gone. Returns 'directory' for a real directory, which the caller
 * empties and removes itself.
 */
async function removeUnlessDirectory(walk: TreeWalk, entryPath: string, position: EntryPosition): Promise<'removed' | 'directory'> {
  let stats: Stats;
  try {
    stats = await fs.promises.lstat(entryPath);
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return 'removed';
    throw error;
  }
  try {
    // A throw here leaves the entry where it is: not entered, and not deleted.
    if (await isLinkEntry(entryPath, stats)) {
      await removeLink(walk, entryPath, stats, position);
      return 'removed';
    }
    if (stats.isDirectory()) return 'directory';
    await removeFile(walk, entryPath, position);
    return 'removed';
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return 'removed';
    throw error;
  }
}

async function removeEmptyDirectory(walk: TreeWalk, directoryPath: string, position: EntryPosition): Promise<void> {
  try {
    await retryWithin(walk, () => withWritableParent(directoryPath, position, () => fs.promises.rmdir(directoryPath)));
  } catch (error) {
    if (errorCode(error) !== 'ENOENT') throw error;
  }
}

/** What came of emptying a directory: nothing left in it, something that would not go, or a stop. */
type DirectoryOutcome = 'emptied' | 'left' | 'stopped';

/**
 * Empty `directoryPath`, batch by batch. An entry that will not go is recorded
 * and the rest is still removed: one folder Windows denies access to used to
 * keep everything after it on disk (Sentry DESKTOP-86, DESKTOP-96).
 */
async function deleteDirectoryContents(directoryPath: string, walk: TreeWalk): Promise<DirectoryOutcome> {
  let names: string[];
  try {
    names = await fs.promises.readdir(directoryPath);
  } catch (error) {
    // report-ok: recorded, and thrown from the walk's root once the rest is removed. A walk
    // told to stop drops it, and the next delete of the folder meets it again.
    if (errorCode(error) === 'ENOENT') return 'emptied';
    recordFailure(walk, directoryPath, error);
    return 'left';
  }
  let somethingLeft = false;
  for (let batchStart = 0; batchStart < names.length; batchStart += DELETE_BATCH_SIZE) {
    if (!(await walk.beforeBatch())) return 'stopped';
    const batch = names.slice(batchStart, batchStart + DELETE_BATCH_SIZE)
      .map((name) => path.join(directoryPath, name));
    // Counted the moment each one goes, whatever order `readdir` returned
    // them in, so a stop or a look at the count mid-tree sees every removal.
    // allSettled, so nothing of the batch is still running when a stop
    // resolves, an error ends the walk or the drain moves on.
    const outcomes = await Promise.allSettled(batch.map(async (entryPath) => {
      const outcome = await removeUnlessDirectory(walk, entryPath, 'inside');
      if (outcome === 'removed') walk.onRemoved();
      return outcome;
    }));
    const subdirectories: string[] = [];
    for (const [index, outcome] of outcomes.entries()) {
      if (outcome.status === 'rejected') {
        recordFailure(walk, batch[index], outcome.reason);
        somethingLeft = true;
      } else if (outcome.value === 'directory') {
        subdirectories.push(batch[index]);
      }
    }
    for (const subdirectory of subdirectories) {
      const outcome = await deleteDirectoryContents(subdirectory, walk);
      if (outcome === 'stopped') return 'stopped';
      // Not tried when something is left in it: its `rmdir` can only answer ENOTEMPTY,
      // and every parent up to the root would spend its retries on that.
      if (outcome === 'left' || !(await tryRemoveEmptiedDirectory(walk, subdirectory))) somethingLeft = true;
    }
  }
  return somethingLeft ? 'left' : 'emptied';
}

/** Remove a directory whose contents went. False when it would not go. */
async function tryRemoveEmptiedDirectory(walk: TreeWalk, directoryPath: string): Promise<boolean> {
  try {
    await removeEmptyDirectory(walk, directoryPath, 'inside');
  } catch (error) {
    // report-ok: recorded, and thrown from the walk's root once the rest is removed. A walk
    // told to stop drops it, and the next delete of the folder meets it again.
    recordFailure(walk, directoryPath, error);
    return false;
  }
  walk.onRemoved();
  return true;
}

/**
 * Delete `rootPath` and everything under it, without ever entering a link.
 * After a task is moved out of Done, links in its removed copy point into live
 * code: pnpm's junctions name their absolute targets under the worktree's old
 * path, which the restored worktree re-creates. `fs.rm({ recursive })` gives no
 * promise about junctions on Windows, so this walks the tree itself: it `lstat`s
 * every entry, removes a link as a link, and enters only real directories.
 * Returns 'stopped' when `beforeBatch` said to stop, with the rest left on disk.
 *
 * An entry that will not go does not keep its siblings: everything else is
 * removed first, and then this rejects with one such entry's own error, whose
 * `path` names it: the first one access is refused to, else the first.
 */
export async function deleteTreeWithoutFollowingLinks(
  rootPath: string,
  deletion: TreeDeletion,
): Promise<'deleted' | 'stopped'> {
  const walk: TreeWalk = { ...deletion, failure: null, lastingFailures: 0 };
  if (await removeUnlessDirectory(walk, rootPath, 'root') === 'removed') return 'deleted';
  const outcome = await deleteDirectoryContents(rootPath, walk);
  if (outcome === 'stopped') return 'stopped';
  if (walk.failure) throw walk.failure;
  await removeEmptyDirectory(walk, rootPath, 'root');
  return 'deleted';
}

/**
 * Delete one copy in this project's removed-worktrees folder. On macOS, when any
 * entry of it answers `EACCES`, clear the access rules on what is left of the copy
 * and delete once more (Sentry DESKTOP-8B). The first walk removed everything that
 * would go, so that is a few folders and one command, however many of them a rule
 * denies. The walk may reject with another entry's `EPERM`, so its error alone
 * does not say whether one answered `EACCES`.
 *
 * Only for these copies, never in the walker itself: it also deletes folders
 * Kangentic did not set aside, whose rules are not ours to change.
 */
async function deleteRemovedCopy(
  projectPath: string,
  entryPath: string,
  deletion: TreeDeletion,
): Promise<'deleted' | 'stopped'> {
  assertRemovedWorktreeEntry(projectPath, entryPath);
  let accessDenied = false;
  const onKept = (code: string | undefined): void => { accessDenied ||= code === 'EACCES'; };
  try {
    return await deleteTreeWithoutFollowingLinks(entryPath, { ...deletion, onKept });
  } catch (error) {
    // A refusal to remove the copy's own folder ends the walk, so it is only in the error.
    onKept(errorCode(error));
    // A code defect ends the walk with its own error, whatever was refused before it.
    if (process.platform !== 'darwin' || !accessDenied || !isAccessRefusal(errorCode(error))) throw error;
  }
  if (!(await deletion.beforeBatch())) return 'stopped';
  const cleared = await clearAccessRules(entryPath);
  try {
    return await deleteTreeWithoutFollowingLinks(entryPath, deletion);
  } catch (error) {
    if (cleared) markRulesCleared(error);
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Per-project drain
// ---------------------------------------------------------------------------

export type RemovedWorktreeDeletionPhase = 'idle' | 'deleting' | 'waiting-for-init-script';

interface ProjectDrain {
  projectPath: string;
  phase: RemovedWorktreeDeletionPhase;
  /** Entries removed by this drain so far, for the tests and the log. */
  removedEntries: number;
  /** A schedule arrived while this drain ran: list the folder again before ending. */
  rerun: boolean;
  /**
   * Entries that failed in this drain. A rerun skips them instead of walking
   * them again for each Done move that lands. The next project open retries, and
   * so does the second look at a refused copy (`scheduleConfirmation`), which
   * clears this.
   */
  failedNames: Set<string>;
  stopRequested: boolean;
  resolveStop: () => void;
  stopped: Promise<void>;
  done: Promise<void>;
}

const drains = new Map<string, ProjectDrain>();

// ---------------------------------------------------------------------------
// Telling the user about a copy that will not go
// ---------------------------------------------------------------------------

/**
 * How long access to a copy has to stay refused before the user is told. A folder
 * another program is about to let go of answers exactly like one whose rights
 * deny this user (`removal-block.ts`), so one refusal says nothing yet.
 */
export const REFUSAL_CONFIRM_MS = 30_000;

/** The second look runs a little after that, so the wait has always passed when it lands. */
const CONFIRM_TIMER_SLACK_MS = 1000;

/** A copy from an earlier run is retried in silence: the user was told then, or not at all. */
const RUN_STARTED_AT_MS = Date.now() - process.uptime() * 1000;

interface RefusedCopy {
  /** The entry the delete stopped at, which has to be the same one the next time. */
  blockedPath: string | undefined;
  firstRefusedAt: number;
  told: boolean;
}

/** Copies this run was refused access to, by their path. */
const refusedCopies = new Map<string, RefusedCopy>();
/** One pending second look per project, by `drainKey`. */
const confirmTimers = new Map<string, NodeJS.Timeout>();

type RemovedWorktreeLeftListener = (folderLeft: ProjectFolderLeft) => void;
let removedWorktreeLeftListener: RemovedWorktreeLeftListener | null = null;

/** Called once per copy that stays on disk because access to it is refused. */
export function setRemovedWorktreeLeftListener(listener: RemovedWorktreeLeftListener | null): void {
  removedWorktreeLeftListener = listener;
}

function cancelConfirmation(key: string): void {
  clearTimeout(confirmTimers.get(key));
  confirmTimers.delete(key);
}

/** Look at this project's copies again once a refusal has had time to end. */
function scheduleConfirmation(projectPath: string): void {
  const key = drainKey(projectPath);
  if (confirmTimers.has(key)) return;
  const timer = setTimeout(() => {
    confirmTimers.delete(key);
    if (isShuttingDown()) return;
    // A drain still running skips what failed in it, which is the copy to look at.
    drains.get(key)?.failedNames.clear();
    scheduleRemovedWorktreeDeletion(projectPath);
  }, REFUSAL_CONFIRM_MS + CONFIRM_TIMER_SLACK_MS);
  timer.unref();
  confirmTimers.set(key, timer);
}

/**
 * A copy set aside in this run was refused. The first time, plan a second look.
 * When the same entry is still refused after `REFUSAL_CONFIRM_MS`, report it and
 * tell the user where it is, once. Every later project open retries it in silence.
 */
async function noteRefusedCopy(drain: ProjectDrain, entryPath: string, name: string, error: unknown): Promise<void> {
  const setAsideAt = asideTimeOf(name);
  if (setAsideAt === null || setAsideAt < RUN_STARTED_AT_MS) return;
  const blockedBy = await removalBlockOf(error);
  if (blockedBy === 'held' || blockedBy === 'other') return;
  if (drain.stopRequested || isShuttingDown()) return;

  const blockedPath = blockedPathInside(entryPath, error);
  const known = refusedCopies.get(entryPath);
  if (known?.told) return;
  if (!known || known.blockedPath !== blockedPath) {
    refusedCopies.set(entryPath, { blockedPath, firstRefusedAt: Date.now(), told: false });
    scheduleConfirmation(drain.projectPath);
    return;
  }
  if (Date.now() - known.firstRefusedAt < REFUSAL_CONFIRM_MS) {
    scheduleConfirmation(drain.projectPath);
    return;
  }
  known.told = true;
  gitWorktreeReporter.report(error, { tags: { stage: 'removed_drain' }, detailTags: { blocked_by: blockedBy } });
  removedWorktreeLeftListener?.({
    path: entryPath,
    reported: wasSentToErrorReporting(error),
    ...(blockedPath ? { blockedPath } : {}),
  });
}

/** Test seam: awaited before every batch, so a test can hold the deleter mid-delete. */
let batchHookForTests: (() => Promise<void>) | null = null;

function drainKey(projectPath: string): string {
  const resolved = path.resolve(projectPath);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Delete every folder in this project's removed-worktrees folder, in the
 * background. Idempotent: a call while the project's drain runs makes that
 * drain list the folder once more before it ends. Never throws.
 */
export function scheduleRemovedWorktreeDeletion(projectPath: string): void {
  const key = drainKey(projectPath);
  const existing = drains.get(key);
  if (existing && !existing.stopRequested) {
    existing.rerun = true;
    return;
  }
  // A drain told to stop is ending because its project folder is about to
  // move or go (`stopRemovedWorktreeDeletion`). Starting another after it
  // would put a deleter back inside that folder. The copy this call wanted
  // deleted waits for the next project open, which sweeps the folder.
  if (existing) return;
  let resolveStop: () => void = () => undefined;
  const stopped = new Promise<void>((resolve) => { resolveStop = resolve; });
  const drain: ProjectDrain = {
    projectPath,
    phase: 'deleting',
    removedEntries: 0,
    rerun: false,
    failedNames: new Set(),
    stopRequested: false,
    resolveStop,
    stopped,
    done: Promise.resolve(),
  };
  drains.set(key, drain);
  drain.done = runDrain(drain, key)
    .catch((error: unknown) => {
      // Nothing else empties `removed-worktrees/`. A deleter that stops on an error leaves
      // every copy a Done move sets aside on disk, and the folder grows without bound.
      gitWorktreeReporter.report(error, { tags: { stage: 'removed_deleter' } });
      console.warn('[REMOVED-WORKTREES] Deleter stopped on an error (non-fatal):', error);
    })
    .finally(() => {
      drain.phase = 'idle';
      // A drain that ended normally already left the map (see runDrain); this
      // covers a stop, a quit and an error.
      if (drains.get(key) === drain) drains.delete(key);
    });
}

/**
 * Stop this project's deleter after the batch in flight, and resolve once it
 * has stopped. For a project folder about to move or go: a handle the deleter
 * holds inside it would fail the move on Windows. A schedule that arrives
 * while it stops starts nothing (see `scheduleRemovedWorktreeDeletion`).
 */
export async function stopRemovedWorktreeDeletion(projectPath: string): Promise<void> {
  const key = drainKey(projectPath);
  const drain = drains.get(key);
  // A second look at a refused copy would start a deleter inside the folder later, whether or
  // not one runs now. The drain below plans none once it is told to stop.
  cancelConfirmation(key);
  if (!drain) return;
  drain.stopRequested = true;
  drain.resolveStop();
  await drain.done;
}

/**
 * True when `rootPath` is still there and a link sits anywhere under it, or it
 * cannot be read far enough to tell. Never enters a link, and never throws. It
 * reads every entry left, which is nothing after a delete that worked.
 */
async function mayHoldLink(rootPath: string): Promise<boolean> {
  const pending = [rootPath];
  for (let current = pending.pop(); current !== undefined; current = pending.pop()) {
    let stats: Stats;
    try {
      stats = await fs.promises.lstat(current);
      if (await isLinkEntry(current, stats)) return true;
    } catch (error) {
      // report-ok: ENOENT means the entry is gone. Any other failure answers true, the
      // cannot-tell value, which the project delete's report carries as `links_cleared: no`.
      if (errorCode(error) === 'ENOENT') continue;
      return true;
    }
    if (!stats.isDirectory()) continue;
    try {
      for (const name of await fs.promises.readdir(current)) pending.push(path.join(current, name));
    } catch (error) {
      // report-ok: ENOENT means the folder went while it was read. Any other failure answers
      // true, the cannot-tell value, as above.
      if (errorCode(error) === 'ENOENT') continue;
      return true;
    }
  }
  return false;
}

/**
 * Delete this project's removed worktrees now, without waiting for init
 * scripts, and resolve when done. For a project delete, which removes the whole
 * `.kangentic/` folder next.
 *
 * Resolves true when a copy that may still hold a link is left on disk: its
 * delete failed, and a link sits under it or it could not be read far enough to
 * tell. A copy left with no link in it resolves false: nothing leads out of it.
 */
export async function deleteRemovedWorktreesNow(projectPath: string): Promise<boolean> {
  await stopRemovedWorktreeDeletion(projectPath);
  const root = removedWorktreesRootFor(projectPath);
  for (const name of await listRemovedWorktrees(root)) {
    const entryPath = path.join(root, name);
    try {
      await deleteRemovedCopy(projectPath, entryPath, { beforeBatch: async () => true, onRemoved: () => undefined });
    } catch (error) {
      gitWorktreeReporter.report(error, {
        tags: { stage: 'removed_delete' },
        detailTags: { blocked_by: await removalBlockOf(error) },
        // report-warning: the `.kangentic` removal that follows walks this copy again for 30
        // seconds, and reports as an error whatever still stays and the user is told about.
        level: 'warning',
      });
      console.warn(`[REMOVED-WORKTREES] Could not delete ${name} (code=${errorCode(error) ?? 'unknown'}): ${(error as Error).message}`);
    }
  }
  return mayHoldLink(root);
}

/** The folder's entries, or none when it is missing or cannot be read. */
async function listRemovedWorktrees(root: string): Promise<string[]> {
  try {
    return await fs.promises.readdir(root);
  } catch (error) {
    // report-ok: ENOENT when nothing was ever moved aside. A folder that cannot be read is
    // left alone, and the drain lists it again at the next project open.
    if (errorCode(error) !== 'ENOENT') {
      console.warn(`[REMOVED-WORKTREES] Could not list ${root} (code=${errorCode(error) ?? 'unknown'})`);
    }
    return [];
  }
}

async function runDrain(drain: ProjectDrain, key: string): Promise<void> {
  const root = removedWorktreesRootFor(drain.projectPath);
  for (;;) {
    drain.rerun = false;
    for (const name of await listRemovedWorktrees(root)) {
      if (drain.stopRequested || isShuttingDown()) return;
      if (drain.failedNames.has(name)) continue;
      await deleteOneEntry(drain, path.join(root, name), name);
    }
    if (drain.stopRequested || isShuttingDown()) return;
    // Nothing awaits between this check and leaving the map. A schedule that
    // came before it set `rerun`, and the folder is listed again. One that
    // comes after it finds no drain and starts its own. So no schedule lands
    // on a drain that has already ended and loses its copy until the next
    // project open.
    if (!drain.rerun) {
      if (drains.get(key) === drain) drains.delete(key);
      return;
    }
  }
}

async function deleteOneEntry(drain: ProjectDrain, entryPath: string, name: string): Promise<void> {
  const startedAt = Date.now();
  const removedBefore = drain.removedEntries;
  let waitedMs = 0;
  const shouldStop = (): boolean => drain.stopRequested || isShuttingDown();
  const beforeBatch = async (): Promise<boolean> => {
    if (batchHookForTests) await batchHookForTests();
    if (shouldStop()) return false;
    if (isAnyInitScriptRunning()) {
      drain.phase = 'waiting-for-init-script';
      const waitStartedAt = Date.now();
      console.log(`[REMOVED-WORKTREES] Waiting for init scripts to finish before deleting more of ${name}`);
      // A script can start the moment the last one ends, so ask again after each wait.
      while (isAnyInitScriptRunning() && !shouldStop()) {
        await Promise.race([whenNoInitScriptRuns(), drain.stopped]);
      }
      waitedMs += Date.now() - waitStartedAt;
      drain.phase = 'deleting';
    }
    return !shouldStop();
  };
  try {
    const outcome = await deleteRemovedCopy(drain.projectPath, entryPath, {
      beforeBatch,
      onRemoved: () => { drain.removedEntries += 1; },
    });
    if (outcome === 'deleted') {
      refusedCopies.delete(entryPath);
      console.log(
        `[REMOVED-WORKTREES] Deleted ${name}: ${drain.removedEntries - removedBefore} entries `
        + `in ${Date.now() - startedAt}ms (waited ${waitedMs}ms for init scripts)`,
      );
    }
  } catch (error) {
    // A held handle or a read-only entry keeps the copy on disk. It is left for the next
    // project open, which lists the folder again. This drain's reruns skip it. A copy set
    // aside in this run that access is refused to is looked at once more, and one still
    // refused then is reported by noteRefusedCopy, which tells the user too.
    drain.failedNames.add(name);
    console.warn(
      `[REMOVED-WORKTREES] Could not delete ${name} (code=${errorCode(error) ?? 'unknown'}), `
      + `will try again later: ${(error as Error).message}`,
    );
    // A defect, not an answer from the filesystem: every later pass would end on it too. Not
    // thrown, or the copies after this one would wait for the next project open.
    if (!isFilesystemError(error)) {
      gitWorktreeReporter.report(error, {
        tags: { stage: 'removed_entry' },
        // report-warning: a background delete, so nothing on screen failed.
        level: 'warning',
      });
      return;
    }
    await noteRefusedCopy(drain, entryPath, name, error);
  }
}

// ---------------------------------------------------------------------------
// Test seams
// ---------------------------------------------------------------------------

/** What this project's deleter is doing, and how many entries it has removed. Tests only. */
export function _removedWorktreeDeletionStateForTests(projectPath: string): { phase: RemovedWorktreeDeletionPhase; removedEntries: number } {
  const drain = drains.get(drainKey(projectPath));
  return drain ? { phase: drain.phase, removedEntries: drain.removedEntries } : { phase: 'idle', removedEntries: 0 };
}

/** Resolves when this project's deleter has nothing left to do. Tests only. */
export async function _whenRemovedWorktreeDeletionIdleForTests(projectPath: string): Promise<void> {
  for (;;) {
    const drain = drains.get(drainKey(projectPath));
    if (!drain) return;
    await drain.done;
  }
}

/** Awaited before every batch while set. Tests only. */
export function _setRemovedWorktreeBatchHookForTests(hook: (() => Promise<void>) | null): void {
  batchHookForTests = hook;
}

/** Forget every drain, as a restart does. Tests only. */
export function _resetRemovedWorktreeDeletionForTests(): void {
  for (const drain of drains.values()) {
    drain.stopRequested = true;
    drain.resolveStop();
  }
  drains.clear();
  for (const key of [...confirmTimers.keys()]) cancelConfirmation(key);
  refusedCopies.clear();
  removedWorktreeLeftListener = null;
  batchHookForTests = null;
}
