import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import { slugify, computeAutoBranchName, hasAutoBranchShape } from '../../shared/utils/slugify';
import type { GitBranchChoice, WorktreeSkipReason } from '../../shared/types';
import { taskUsesWorktree, storedWorktreeChoice } from '../../shared/git/worktree-choice';
import { describeWorktreePathLengthCause } from './windows-path-budget';
import { GitUserStateError, StaleWorktreeDirectoryError, WorktreeSetupScriptError, isRepositoryStateRefusal, worktreeFailureCause } from './worktree-errors';
import { isXcodeLicenseRefusal } from './git-command-error';
import { worktreesRootFor, taskWorktreeFolderFor, taskWorktreePathFor } from './task-worktree-folder';
import { abortWorktreeSetup, isWorktreeCreationInFlight, waitForWorktreeCreation } from './worktree-creation-registry';
import { isGitRepo, isInsideWorktree } from './git-checks';
import { resolveWorktreeBase, describeUnresolvableBase, refResolvesLocally } from './base-branch';
import { classifyBaseRef, fixedBaseStartPoint, isFixedBase, preferredBranchStartPoint } from './base-ref';
import { linkNodeModules } from './node-modules-link';
import { clearMovedWorktreeLinks, clearWorktreeLinks, linkWorktreeFolders } from './worktree-links';
import { hasGlobMagic, isClaudePath, linkedFoldersOf, normalizeEntry } from './worktree-copy/entry-path';
import { copyEntries } from './worktree-copy/copy-entries';
import { worktreeCopyClient } from './worktree-copy/worktree-copy-client';
import { moveIntoRemovedWorktrees } from './removed-worktrees';
import { removalBlockOf, type RemovalBlock } from './removal-block';
import { fetchIfStale, type FetchIfStaleOutcome } from './fetch-throttle';
import {
  removeWithRetry,
  isRemovalTimeoutError,
  type RemoveWithRetryOptions,
  type WorktreeRemovalTimeoutError,
} from './rm-with-retry';
import { runGitWithTimeout as runGitWithTimeoutShared } from './git-spawn';
import { gitAt, type GitClient } from './git-client';
import { addWorktree, checkOutRef, longPathsCommandConfig, startCommitOf, switchToNewBranch } from './worktree-add';
import { parseWorktreePorcelain } from './worktree-porcelain';
import { remoteWorktreeBackendFor, WorktreeNotOursError, type RemoteWorktreeBackend, type WorktreeOwner } from './remote-worktree';
import { isMarkedForAnotherTask } from './worktree-task-mark';
import { runInitScript, INIT_SCRIPT_TIMEOUT_MS } from './run-init-script';
import {
  reapProcessesForWorktree,
  describeWorktreeHolders,
  describeHolder,
  type WorktreeHolder,
} from './zombie-reaper';
import { getInstalledGitVersion, isVersionAtLeast } from './git-version';
import { WORKTREE_SPARSE_PATTERNS } from './sparse-exclusion';
import { createChokepointReporter } from '../analytics/handled-report';
import { trackEvent } from '../analytics/analytics';
import { gitWorktreeReporter } from './git-worktree-report';

/**
 * First git whose `sparse-checkout set` accepts `--no-cone`. Older git does
 * not reject the flag: it stores `--no-cone` as one more pattern and exits 0,
 * so the version decides the command form, not a try-and-fall-back.
 */
const SPARSE_SET_NO_CONE_MIN_GIT_VERSION = '2.35.0';

/**
 * Upper bound on the parallel checkout workers `git worktree add` gets. Measured
 * `worktree add` on a 3,388-file repo on Windows: 1 worker 1.65 s, 2 workers
 * 1.53 s, 4 workers 0.89 s, 8 workers 0.66 s, and one per core (32) no better
 * than 8. On Linux, 8 workers took it from 269 ms to 111 ms.
 */
const MAX_CHECKOUT_WORKERS = 8;

/**
 * Record a worktree's base branch as `kangentic.baseBranch` in that worktree's
 * OWN config (`config.worktree`). `/pull-request`, `/merge-pull-request`,
 * `/merge-back` and local-only-commits read it to pick the target branch.
 *
 * A plain `git config` from a linked worktree writes the repo's SHARED
 * `.git/config`, so every worktree used to read whichever base was written
 * last: worktree A wrote `develop`, worktree B wrote `main`, and A then read
 * `main`. `--worktree` needs `extensions.worktreeConfig`, which the
 * sparse-checkout step turns on. Without it git refuses with exit 128 and
 * writes nothing (git 2.25 and 2.51 both), so the shared write stays as the
 * fallback. Readers keep calling plain `git config kangentic.baseBranch`: a
 * worktree's own value wins, and one created before this reads the shared one.
 */
export async function writeWorktreeBaseBranch(worktreeGit: Pick<GitClient, 'raw'>, baseBranch: string): Promise<void> {
  try {
    await worktreeGit.raw(['config', '--worktree', 'kangentic.baseBranch', baseBranch]);
  } catch {
    // report-ok: git refuses `--worktree` while extensions.worktreeConfig is off, and the
    // shared write below is the fallback. Its own failure rejects to the caller.
    await worktreeGit.raw(['config', 'kangentic.baseBranch', baseBranch]);
  }
}

/**
 * `-c checkout.workers=N` for `git worktree add`, so its checkout writes files
 * with up to MAX_CHECKOUT_WORKERS processes instead of one. git hands `-c` on to
 * the inner `reset --hard` and to each worker, `core.longpaths` included. Files
 * that need a filter driver (Git LFS), symlinks, and case-colliding paths are
 * still written one at a time, git stays sequential below 100 files, and git
 * before 2.32 ignores the key. Empty when the user set checkout.workers
 * themselves, so their value applies exactly as it did before.
 */
async function parallelCheckoutConfig(git: Pick<GitClient, 'raw'>): Promise<string[]> {
  try {
    if ((await git.raw(['config', '--get', 'checkout.workers'])).trim()) return [];
  } catch {
    // report-ok: `git config --get` exits 1 when the key is unset, which is the answer.
  }
  const workers = Math.min(os.availableParallelism(), MAX_CHECKOUT_WORKERS);
  return workers > 1 ? ['-c', `checkout.workers=${workers}`] : [];
}

/**
 * Re-emit the `init-script` progress label this often while the init script
 * runs. spawn-progress's SPAWN_PROGRESS_TTL_MS is 120s, so a multi-minute
 * install would otherwise be TTL-pruned from the queryable map on the next
 * syncSessions/HMR reconcile; the heartbeat keeps the card label alive.
 */
const INIT_SCRIPT_PROGRESS_HEARTBEAT_MS = 30_000;

/**
 * Wall-clock ceiling for git ops in the worktree-removal path. Small repos
 * complete in <500ms, but `git worktree remove --force` on heavy node_modules
 * (observed 5-12s on real repos during batch retry-cleanup) needs
 * headroom. On timeout we abort the child so the per-project git queue keeps
 * moving instead of cascading.
 */
const GIT_REMOVAL_TIMEOUT_MS = 15_000;

/**
 * Wall-clock budget for the file-deletion work of one `thorough` removal
 * attempt (the node_modules step plus the manual-rm fallback plus the git calls
 * between them).
 *
 * Without it the manual fallback is bounded by the TREE, not the clock: Node
 * applies its `{ maxRetries, retryDelay }` ladder per locked path, so a
 * directory pinned by a live process ground for 402716ms in one observed
 * incident while the `create-worktree` job held the per-project git queue and
 * nothing reached the UI or the error log. A stray directory is recoverable and
 * an indefinite hang is not, so the removal now gives up and the create fails
 * with a message naming the path. The trade is deliberate: a case that used to
 * "succeed" after several minutes of grinding now fails in under a minute.
 */
const THOROUGH_REMOVAL_BUDGET_MS = 30_000;

/**
 * Budget for the removal retry that follows a successful orphan reap. Once the
 * holder is dead the removal should complete immediately; if it does not,
 * nothing else on this path will help, so the second attempt gets a short
 * budget rather than a second full one.
 */
const POST_REAP_REMOVAL_BUDGET_MS = 10_000;

/**
 * Sub-cap on the node_modules step, which runs FIRST inside every removal
 * attempt and is the one step that can silently spend the whole budget:
 * `removeNodeModulesPath` swallows its own errors, so a locked node_modules
 * grinds to its deadline and then returns normally. Without this cap
 * `git worktree remove` and the manual rm would both inherit a spent clock and
 * run at the 1s floor, which turns git's real verdict ("is not a working tree",
 * the line that tells you what happened) into a timeout abort.
 *
 * Clamped to half the remaining budget as well, so the steps after it always
 * keep at least half. Grinding here is the least valuable place to spend the
 * clock anyway: node_modules removal only exists to make the git removal cheap,
 * and the manual fallback has to walk the same tree regardless.
 */
const NODE_MODULES_REMOVAL_BUDGET_MS = 10_000;

/**
 * Cap on the worktree-removing listener. It is a local handle release that
 * takes milliseconds, but it is awaited AHEAD of every `[WORKTREE]` log line,
 * so a listener that hangs there produces no diagnostic output at all and
 * silently reproduces the hang this file is bounding.
 */
const REMOVING_LISTENER_TIMEOUT_MS = 2_000;

/**
 * A git-queue holder older than this logs its heartbeat at `warn` instead of
 * `log`. Only warn and error survive `shouldPersist` on a production build
 * (`src/main/diagnostics/log-mirror.ts`), so this is what puts a wedged queue
 * into an error-level log tail instead of leaving it invisible.
 */
const GIT_QUEUE_SLOW_WARN_MS = 60_000;

/**
 * How hard to try when removing a worktree's files. The same enum tunes both
 * the node_modules step and the manual-removal fallback.
 *
 *   thorough - full backoff (the historical default), under a
 *              THOROUGH_REMOVAL_BUDGET_MS wall clock. Used where a failure
 *              surfaces an error to the user (worktree CREATE, project delete),
 *              so it is worth grinding through transient Windows locks - but
 *              only for as long as a transient lock plausibly lasts. It is the
 *              only profile with a clock, because it is the only one whose
 *              retry budget was otherwise unbounded.
 *   moderate - a pinned path fails in a few seconds, but bulk deletion of an
 *              unpinned tree is unaffected. Used on the user-facing Done-move
 *              and cleanup paths so a held handle can never hold the git queue
 *              for minutes; the partial-delete -> husk-reuse -> startup-retry
 *              net (see removeWorktree) finishes the job eventually.
 *   fast     - a single attempt, no backoff. Used by the background startup
 *              retry pass, which is already deferred to the next open.
 */
export type WorktreeRemovalProfile = 'thorough' | 'moderate' | 'fast';

/**
 * Which path asked for a removal, sent as the `caller` tag of a failure. The
 * stack cannot say: Sentry DESKTOP-3P's frames were cut at an `await` inside
 * the removal, above every caller.
 */
export type WorktreeRemovalCaller =
  /** A Done move's in-place delete after its move aside failed (`deleteTaskWorktree`). */
  | 'done_fallback'
  /** A Done move's scheduled retries of that removal but the last (`scheduleDoneWorktreeRemovalRetry`). */
  | 'done_retry_delayed'
  /**
   * The last scheduled retry, 30 minutes after the Done move. Its failure is a
   * folder that outlived every retry, so it reports whatever its shape, unless
   * the reap kept a process there and told the user.
   */
  | 'done_retry_final'
  /** A retry after the user stopped a process from the leftover list, a Stop that finished late included. */
  | 'done_retry_stop'
  /** A retry after the leftover list's recheck found a process had ended on its own. */
  | 'done_retry_recheck'
  /** A retry after a reap main had stopped waiting for stopped a process. */
  | 'done_retry_late_reap'
  /** A reset to To Do, a Backlog demote or a delete (`cleanupTaskResources`). */
  | 'cleanup'
  /** The leftovers of a worktree creation that failed (the task move's stale cleanup). */
  | 'stale_cleanup'
  /** The next project open's retry of a removal that failed (`retryFailedDoneCleanups`). */
  | 'startup_retry'
  | 'mcp_delete'
  | 'project_delete'
  | 'spare'
  /** A creation clearing a stale folder at its own path. */
  | 'create_clear'
  | 'other';

/** The paths that retry a Done move's removal, each its own word (Sentry DESKTOP-3P sent one word for all four). */
export type DoneRetryCaller = Extract<WorktreeRemovalCaller, `done_retry_${string}`>;

/** What every removal takes. */
export interface WorktreeRemovalOptions {
  /**
   * The task whose worktree this is, or null when it is no task's (a spare). Required, so every caller says
   * it: on an SSH host another installation's task can hold the same folder, and a removal there with no
   * owner removes nothing (#1194). A worktree on this computer is not checked against it.
   */
  owner: WorktreeOwner | null;
  timeoutMs?: number;
  removalProfile?: WorktreeRemovalProfile;
  /**
   * The caller holds this path in the creation registry and is removing what it
   * made (a spare worktree's build or claim discarding it). Every other removal
   * refuses a held path.
   */
  ownCreation?: boolean;
  /** Who asked, for the failure report. `other` when left out. */
  caller?: WorktreeRemovalCaller;
  /**
   * The task's leftover reap left a process working inside this worktree: kept,
   * not stopped, or stopping is turned off. A removal right after the reap takes
   * its verdict, and a Done retry without one asks whether a reported process
   * still runs. Such a process holds the folder on Windows, and the user was told
   * about it, so a failure is counted and not reported (Sentry DESKTOP-3P).
   */
  reapLeftRunning?: boolean;
  /**
   * How long the folder has stayed since the Done move's removal failed, for a
   * `done_retry_final` failure's `stayed_for` tag.
   */
  stayedForMs?: number;
}

/** How long a folder has stayed after its Done move, as a fixed word. */
export function stayedForBucket(stayedForMs: number): string {
  const minutes = stayedForMs / 60_000;
  if (minutes < 1) return '<1m';
  if (minutes < 5) return '1-5m';
  if (minutes < 30) return '5-30m';
  if (minutes < 120) return '30m-2h';
  return '2h+';
}

/** Which part of the worktree the manual removal last failed on. Never the path itself. */
export type RemovalPathClass = 'root' | '.git' | 'node_modules' | 'other' | 'none';

/** One removal attempt's outcome (`tryGitRemoval`). */
interface GitRemovalAttempt {
  removed: boolean;
  timedOut: boolean;
  /** The last errno the manual removal failed on, when there was one. */
  errno?: string;
  /** A link inside the folder would not come out, so nothing was removed. */
  refused?: boolean;
  /** The syscall of that last failure (`removalSyscallOf`). */
  syscall?: string;
  /** Where in the worktree that last failure was (`removalPathClassOf`). */
  pathClass?: RemovalPathClass;
  /** What kept that entry on disk (`removalBlockOf`). */
  blockedBy?: RemovalBlock;
}

/** The syscalls a removal makes. Any other reads as `other`, so a tag never carries free text. */
const REMOVAL_SYSCALLS: ReadonlySet<string> = new Set(['rmdir', 'unlink', 'rename', 'scandir', 'opendir', 'lstat', 'stat', 'open', 'chmod', 'readlink', 'rm']);

/** A failed removal's syscall as a fixed word: one of `REMOVAL_SYSCALLS`, `other`, or `none` when the error named none. */
export function removalSyscallOf(syscall: unknown): string {
  if (typeof syscall !== 'string' || syscall === '') return 'none';
  return REMOVAL_SYSCALLS.has(syscall) ? syscall : 'other';
}

/**
 * Where a failed removal's path sits in the worktree: the folder itself, its
 * `.git`, anything under a `node_modules`, or somewhere else. `none` when the
 * error named no path. The path never leaves: it holds the task's folder name.
 */
export function removalPathClassOf(worktreePath: string, failedPath: unknown): RemovalPathClass {
  if (typeof failedPath !== 'string' || failedPath === '') return 'none';
  const relative = path.relative(path.resolve(worktreePath), path.resolve(failedPath));
  if (relative === '') return 'root';
  // A climb is `..` as a whole segment: a child named `..cache` is inside the worktree.
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) return 'other';
  const segments = relative.split(/[\\/]+/);
  if (segments[0] === '.git') return '.git';
  if (segments.includes('node_modules')) return 'node_modules';
  return 'other';
}

/** One report per removal failure shape per run: a held folder repeats at every retry. */
const worktreeRemovalReporter = createChokepointReporter('worktree_removal');

/**
 * The callers whose no-holder folder refusal is counted: the Done move's own
 * removal, its scheduled retries but the last, and the cold open's retry. A
 * failure of any leaves a folder a later step or the next launch removes, so no
 * user sees it. The last step (`done_retry_final`) is left out on purpose.
 */
const NO_HOLDER_COUNTED_CALLERS: ReadonlySet<WorktreeRemovalCaller> = new Set<WorktreeRemovalCaller>(['done_fallback', 'done_retry_delayed', 'startup_retry']);

/**
 * The callers that remove a folder in the background, after the board already
 * moved: the Done move's own removal, every scheduled retry and the cold open's
 * retry. Their failures report as `warning`. A user's own removal (a delete, a
 * move back that clears the folder) stays `error`.
 *
 * A project delete is in the list for another reason: its last step removes the
 * whole `.kangentic` folder, this worktree with it, for another 30 seconds. What
 * still stays is reported there as an `error`, with the toast, so one delete
 * raises one. A project that is itself a worktree has no such step, and its
 * user is shown nothing about this folder either.
 */
const BACKGROUND_REMOVAL_CALLERS: ReadonlySet<WorktreeRemovalCaller> = new Set<WorktreeRemovalCaller>(['done_fallback', 'done_retry_delayed', 'done_retry_final', 'startup_retry', 'project_delete']);

/** Send a failed removal to usage analytics as a count, in place of a Sentry report. */
function countWorktreeRemovalFailure(
  input: { profile: WorktreeRemovalProfile; caller: WorktreeRemovalCaller },
  errno: string,
  reason: 'reap_left_running' | 'no_holder_seen',
  message: string,
): void {
  console.log(`[WORKTREE] Counting but not reporting a removal failure (${reason}): caller=${input.caller} errno=${errno}`);
  trackEvent('app_error', {
    source: 'worktree_removal',
    message,
    reason,
    caller: input.caller,
    profile: input.profile,
    errno,
    platform: process.platform,
  });
}

/**
 * The worktree folder itself, or a folder inside it that its `rmdir` could not
 * remove (`other` with `rmdir`). Either is a working directory or a file manager
 * open there, which no probe sees. A held file (`unlink`), `.git` and
 * `node_modules` name a part to look at, so they are not this shape.
 */
function isUnexplainedFolderRefusal(attempt: GitRemovalAttempt): boolean {
  return attempt.pathClass === 'root' || (attempt.pathClass === 'other' && attempt.syscall === 'rmdir');
}

/**
 * A worktree that could not be removed: the folder stays on disk, retried at the
 * next startup, which can repeat indefinitely. Fixed facts only: the profile,
 * whether it timed out, whether anything was seen holding it, the errno, whether
 * a link refused it, the caller, and where and in which syscall the manual
 * removal last failed. Never a holder's command line or the folder's path.
 *
 * Three shapes are counted and not reported (Sentry DESKTOP-3P):
 *
 * - A folder the task's own reap left a process working in. The process holds
 *   it, the leftover-processes toast told the user, and the removal is retried
 *   once the process ends (15 events, every one `EBUSY` on Windows).
 * - A Done move's own removal or its scheduled retries but the last
 *   (`done_fallback`, `done_retry_delayed`), on Windows, refused `EBUSY`
 *   on the folder itself, or on the `rmdir` of a folder inside it (0.64.0, the
 *   owner's call on 2026-12-01), with no holder seen, no timeout and no refusal. Every
 *   probe came back empty. The reap left nothing of the task there, and the
 *   holder scan found nothing or failed (a failed or timed-out scan names no
 *   one either). The one holder of Kangentic's ever measured, the Changes
 *   panel's folder watch, is released before every attempt. So the event reads
 *   the same for an editor, Explorer, an indexer or antivirus as for a handle of
 *   ours, and another one cannot point at anything new. The folder stays and the
 *   startup retry removes it, so no user sees it. This has a cost. A future
 *   Kangentic handle leak in a worktree shows only as a usage analytics count.
 * - The cold open's retry (`startup_retry`), on Windows, refused `EBUSY` on the
 *   `rmdir` of a folder inside the worktree (0.68.0) or on the folder itself
 *   (0.67.0, a second install), with the same guards. Both are the owner's calls
 *   on 2026-12-02. At a cold open Kangentic runs nothing in a Done task's
 *   worktree, so the holder is outside the app. The cost is that a folder
 *   something outside the app holds at every launch shows only as a usage analytics
 *   count.
 *
 * Every other shape still reports. The history is in
 * docs/telemetry/error-reporting.md, "Counted, not reported".
 *
 * The last scheduled retry (`done_retry_final`, 30 minutes after the Done move)
 * is not one of those callers, so a folder still there then reports, with
 * `stayed_for`, whatever held it. Only a process the reap kept there and told
 * the user about stays counted, by the owner's call on 2026-12-01.
 *
 * `holders: none` is no evidence against a kept process: the holder scan reads
 * command lines, and a process holding the folder only as its working directory
 * cannot be seen on Windows.
 *
 * Two more fixed values say what the holder count cannot. `holder_tree` is
 * whether a holder it names is Kangentic's own (`kangentic`, a descendant of
 * the main process), only outside the app (`outside`), or none was named
 * (`none`); it is part of the shape, so a run reports each. `reaped` is whether
 * this attempt's reap ended a process (`some` or `none`), one occurrence's fact
 * kept out of the latch key. Never a holder's name or command line: those stay
 * in the local `[WORKTREE] remove finished` line.
 */
function reportWorktreeRemovalFailure(input: {
  profile: WorktreeRemovalProfile;
  timedOut: boolean;
  holders: boolean;
  holderTree: HolderTree;
  reapedAny: boolean;
  attempt: GitRemovalAttempt;
  caller: WorktreeRemovalCaller;
  reapLeftRunning: boolean;
  stayedForMs?: number;
}): void {
  const errno = input.attempt.errno ?? 'none';
  if (input.reapLeftRunning) {
    countWorktreeRemovalFailure(input, errno, 'reap_left_running', 'A worktree the reap left a process in could not be removed');
    return;
  }
  if (
    process.platform === 'win32'
    && input.attempt.errno === 'EBUSY'
    && isUnexplainedFolderRefusal(input.attempt)
    && !input.holders
    && !input.timedOut
    // A refused attempt carries no errno today, so this guards a future one that does.
    && input.attempt.refused !== true
    && NO_HOLDER_COUNTED_CALLERS.has(input.caller)
  ) {
    countWorktreeRemovalFailure(input, errno, 'no_holder_seen', 'A worktree no probe saw a holder of could not be removed');
    return;
  }
  const failure = new Error('A worktree could not be removed') as NodeJS.ErrnoException;
  failure.name = 'WorktreeRemovalFailedError';
  if (input.attempt.errno) failure.code = input.attempt.errno;
  worktreeRemovalReporter.report(failure, {
    tags: {
      profile: input.profile,
      timed_out: String(input.timedOut),
      holders: input.holders ? 'some' : 'none',
      holder_tree: input.holderTree,
      refused: String(input.attempt.refused === true),
      caller: input.caller,
      path_class: input.attempt.pathClass ?? 'none',
      syscall: input.attempt.syscall ?? 'none',
      platform: process.platform,
    },
    // Whether this attempt's reap ended a process, and how long the folder has stayed since
    // the Done move for the last scheduled retry. One occurrence's facts, so they stay out of
    // the latch key.
    detailTags: {
      reaped: input.reapedAny ? 'some' : 'none',
      ...(input.attempt.blockedBy ? { blocked_by: input.attempt.blockedBy } : {}),
      ...(input.caller === 'done_retry_final' && input.stayedForMs !== undefined
        ? { stayed_for: stayedForBucket(input.stayedForMs) }
        : {}),
    },
    // report-warning: the board already moved, and the folder stays on disk for a later retry, or a project
    // delete's last step tries it again and reports what stays; no user sees this one.
    level: BACKGROUND_REMOVAL_CALLERS.has(input.caller) ? 'warning' : 'error',
  });
}

/** Whether a named holder is Kangentic's own, as the closed `holder_tree` tag. */
type HolderTree = 'kangentic' | 'outside' | 'none';

/** One holder's side, shared by the tag and the local log line so the two cannot drift. */
function holderTreeLabel(holder: WorktreeHolder): Exclude<HolderTree, 'none'> {
  return holder.fromKangentic ? 'kangentic' : 'outside';
}

export function holderTreeOf(holders: readonly WorktreeHolder[]): HolderTree {
  if (holders.length === 0) return 'none';
  return holders.some((holder) => holderTreeLabel(holder) === 'kangentic') ? 'kangentic' : 'outside';
}

/**
 * The outcome of creating (or reusing) a task's worktree. `worktreeFolder` is
 * the directory name the caller must persist via
 * `TaskRepository.setWorktreeFolder`, so the same task lands on the same path
 * forever - including across a Done round-trip, which nulls `worktree_path` and
 * therefore makes the move back out a fresh creation.
 */
export interface WorktreeCreateResult {
  worktreePath: string;
  branchName: string;
  worktreeFolder: string;
  /**
   * The base branch this worktree was ACTUALLY cut from, after
   * `resolveWorktreeBase` picked it against the repo's real refs. Callers
   * persist it (`tasks.resolved_base_branch`) because `tasks.base_branch` is
   * only ever set when a user names one explicitly, so most tasks record no
   * base at all and every base-relative guard downstream falls back to the
   * project default. That is what made the PR linker's commits-ahead-of-base
   * guard unsound for a worktree cut from a long-lived integration branch.
   *
   * NULL when the worktree attached to a branch that ALREADY EXISTED. That path
   * passes no start point to `git worktree add`, so the branch keeps whatever
   * base it was originally cut from and the resolved value describes a
   * creation that did not happen. Reporting it anyway would be worse than
   * reporting nothing: `resolved_base_branch` is what promotes a base from a
   * guess to a KNOWN one, and the linker treats a known base as licence to run
   * Tier 6 and to score `disambiguate`'s base-match bonus. A task attached to a
   * long-lived `feature/x` and stamped with `main` would sit on `feature/x`'s
   * tip, fail the base-tip bail against the wrong branch, and magnet onto
   * `feature/x`'s own PR - the exact mislink that bail exists to prevent.
   *
   * One attach still reports it: the task's own auto-generated branch whose tip
   * IS the resolved start point. That is what a creation aborted during its
   * post-worktree script leaves behind, and attaching to it is the same cut.
   */
  baseBranch: string | null;
  /**
   * The commit the branch was cut at (full hash), recorded as
   * `tasks.fork_point_sha` so a completed task's view can diff an unmerged
   * branch from where it actually started. Null under exactly the rule that
   * withholds `baseBranch`: an attach to a branch that already existed did not
   * cut anything here. Also null when the read fails, which is non-fatal.
   */
  forkPointSha: string | null;
}

/**
 * `ensureWorktree` created nothing, and this is why. `'reused'` means the task
 * already has a live worktree on disk and keeps it (the caller should not
 * persist that). Every other reason means the agent will run in the shared
 * project checkout; callers persist it via
 * `TaskRepository.setWorktreeSkipReason` so a surface can eventually say so
 * (nothing reads it back yet, see `WorktreeSkipReason`). This used
 * to be a bare `null` for all of them, which is how "running unisolated in the
 * checkout the app runs from" stayed invisible.
 */
export interface WorktreeSkipped {
  skipped: true;
  reason: WorktreeSkipReason | 'reused';
}

export type EnsureWorktreeResult = WorktreeCreateResult | WorktreeSkipped;

/**
 * What `setUpWorktree` puts into a freshly created worktree: the files, folders
 * and glob matches copied from the project root, the node_modules link (on
 * unless `false`), the linked folders, and the user's Post-Worktree Script. The
 * shape of `config.git`'s matching keys.
 */
export interface WorktreeSetup {
  copyFiles: string[];
  linkNodeModules?: boolean;
  linkFolders?: string[];
  initScript?: string | null;
}

/**
 * The guards `ensureWorktree` runs before it resolves a base branch, in its
 * order: a live worktree to reuse, worktrees off for the task, a project that
 * is not a git repo, and one that is itself a worktree. Synchronous, so
 * `prepareStaleWorktreeForCreation` runs the same check outside the git queue
 * and clears nothing where `ensureWorktree` stops short. The base-branch guards
 * (no commits, an unresolvable base) need git and stay in `ensureWorktree`.
 * `ensureTaskWorktree` runs it too, before it offers a task a spare worktree.
 */
export function worktreeSkipBeforeBase(
  task: { worktree_path: string | null; use_worktree?: number | null },
  projectPath: string,
  worktreesEnabled: boolean,
): WorktreeSkipped['reason'] | null {
  // Trust worktree_path only if the worktree still genuinely exists on disk.
  // A Done cleanup that could not delete the directory (Windows pinned-CWD)
  // leaves worktree_path set pointing at an emptied husk with no `.git` file;
  // trusting it blindly would silently no-op the move-back and resume nothing.
  // A missing or husk directory falls through to createWorktree, which
  // recomputes the identical (deterministic) path and recreates the worktree.
  if (task.worktree_path && fs.existsSync(task.worktree_path) && isInsideWorktree(task.worktree_path)) return 'reused';
  if (!taskUsesWorktree(worktreesEnabled, storedWorktreeChoice(task.use_worktree))) return 'disabled';
  if (!isGitRepo(projectPath)) return 'not-a-repo';
  if (isInsideWorktree(projectPath)) return 'nested-worktree';
  return null;
}

/**
 * git's words for a branch rename it answers "no" to: the new name is taken (an older git
 * capitalizes it), or the old one is gone, which is what an agent that renamed its own
 * branch leaves. Read here to decide a report and never sent. They are git's English, as
 * `gitFailureCause`'s are: a git that prints another language is reported once per run.
 */
const BRANCH_RENAME_ANSWERS = /a branch named '.*' already exists|no branch named '|refname .* not found/i;

/**
 * git's words for a branch delete with nothing to do: the branch is already gone, or a
 * worktree still has it out, which is what a removal that failed leaves behind.
 */
const BRANCH_REMOVE_ANSWERS = /branch '.*' not found|cannot delete branch '.*' (?:checked out|used by worktree) at\b/i;

function messageMatches(error: unknown, phrase: RegExp): boolean {
  return error instanceof Error && phrase.test(error.message);
}

/** One `[WORKTREE] create step=<name> done in <n>ms` line, timed from `startedAt`. */
function logCreateStep(step: string, startedAt: number, detail = ''): void {
  console.log(`[WORKTREE] create step=${step} done in ${Date.now() - startedAt}ms${detail}`);
}

const REMOVAL_PROFILE_OPTIONS: Record<WorktreeRemovalProfile, RemoveWithRetryOptions | undefined> = {
  thorough: { budgetMs: THOROUGH_REMOVAL_BUDGET_MS },
  moderate: { delays: [0, 500], innerMaxRetries: 2 },
  fast: { delays: [0], innerMaxRetries: 0 },
};

/**
 * Retry options for one step of a removal, with the budget narrowed to what is
 * left of `deadline`. Steps run in sequence (node_modules, then git, then the
 * manual rm), so each has to inherit the REMAINING budget rather than a fresh
 * copy of the profile's; otherwise a three-step removal costs three budgets.
 *
 * A profile with no `budgetMs` gets no deadline and is returned untouched, so
 * `moderate` and `fast` keep exactly the shape they had before.
 */
function removalOptionsFor(
  profile: WorktreeRemovalProfile,
  deadline: number | undefined,
): RemoveWithRetryOptions | undefined {
  const base = REMOVAL_PROFILE_OPTIONS[profile];
  if (deadline === undefined) return base;
  return { ...base, budgetMs: Math.max(0, deadline - Date.now()) };
}

/**
 * The deadline a removal attempt should run under, or undefined when the
 * profile is already bounded by its own retry shape.
 */
function removalDeadlineFor(
  profile: WorktreeRemovalProfile,
  budgetMs: number,
): number | undefined {
  return REMOVAL_PROFILE_OPTIONS[profile]?.budgetMs === undefined
    ? undefined
    : Date.now() + budgetMs;
}

/**
 * The deadline the node_modules step runs under: the smaller of
 * NODE_MODULES_REMOVAL_BUDGET_MS and half of what the attempt has left. See
 * that constant for why this step in particular needs its own ceiling.
 */
function nodeModulesDeadline(deadline: number | undefined): number | undefined {
  if (deadline === undefined) return undefined;
  const remaining = Math.max(0, deadline - Date.now());
  return Date.now() + Math.min(NODE_MODULES_REMOVAL_BUDGET_MS, Math.floor(remaining / 2));
}

/**
 * Narrow a git call's timeout to what is left of the removal deadline. The 1s
 * floor keeps a nearly-expired deadline from handing `spawnWithAbort` a zero or
 * negative timeout; it is also the only way the overall budget can be overrun,
 * and then by at most a second per call.
 */
function gitTimeoutWithin(timeoutMs: number, deadline: number | undefined): number {
  if (deadline === undefined) return timeoutMs;
  return Math.max(1_000, Math.min(timeoutMs, deadline - Date.now()));
}

/**
 * Compact holder summary for the removal's warn-level log line. The local log
 * file keeps it. Sentry never does: `[WORKTREE]` is not a breadcrumb tag
 * (src/shared/error-reporting/sentry-breadcrumbs.ts), because the line carries the worktree
 * path and each holder's command line.
 */
function formatHolderLog(holders: readonly WorktreeHolder[]): string {
  if (holders.length === 0) return ' holders=none';
  const described = holders
    .map((holder) => `pid=${holder.pid} tree=${holderTreeLabel(holder)} cmd=${holder.commandLine.slice(0, 200)}`)
    .join(' | ');
  return ` holders=${holders.length} ${described}`;
}

/**
 * Race `promise` against a timer. The loser keeps running (there is no way to
 * cancel it), but `Promise.race` has already attached a handler to it, so a
 * late rejection cannot surface as an unhandled rejection.
 */
function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const guard = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
    timer.unref?.();
  });
  return Promise.race([promise, guard]).finally(() => {
    if (timer) clearTimeout(timer);
  }) as Promise<T>;
}

/**
 * What a removal attempt did. `removed` is the historical boolean; the rest
 * exists so `createWorktree` can tell the user WHY the path is still there.
 */
export interface WorktreeRemovalOutcome {
  removed: boolean;
  /** The file-deletion work hit its wall-clock budget rather than a hard error. */
  timedOut: boolean;
  /**
   * Processes whose command line references the path. Empty when none were
   * found, when the scan failed, or under NODE_ENV=test where it never runs.
   */
  holders: WorktreeHolder[];
}

/**
 * Scan timeout for the pre-removal orphan reap, per profile. `fast` (background
 * retry) uses the tighter boot-sweep cap; the user-facing profiles give a cold
 * PowerShell `Get-CimInstance` room to start.
 */
const REAP_SCAN_TIMEOUT_MS: Record<WorktreeRemovalProfile, number> = {
  thorough: 5000,
  moderate: 5000,
  fast: 1500,
};

/**
 * Wrapper that pins the (cwd, args, timeoutMs) call shape used by the
 * worktree-removal path. The shared helper accepts an optional external
 * AbortSignal that this path doesn't currently use.
 */
function runGitWithTimeout(
  projectPath: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<{ stdout: string; stderr: string }> {
  return runGitWithTimeoutShared(projectPath, args, { timeoutMs });
}

/** Background prune debounce per project. */
const backgroundPruneTimestamps = new Map<string, number>();
const BACKGROUND_PRUNE_COOLDOWN_MS = 10 * 60 * 1000; // 10 minutes

/**
 * Actionable message for a stale worktree directory that could not be removed
 * and is not a reusable empty husk. `reason` distinguishes a directory that
 * still holds files (`not-empty`) from one that could not even be listed
 * (`unreadable`); both mean a process is holding it, but the unreadable case
 * must not falsely claim the directory is non-empty. Names the likely blockers
 * so the toast that surfaces this (via TASK_MOVE -> renderer) tells the user
 * what to close.
 */
/**
 * Append the path-length explanation to a worktree failure when length is a
 * plausible cause, leaving the error untouched otherwise.
 *
 * This is the only place path length is surfaced to the user, and it fires only
 * on an error they are already seeing, so it cannot false-positive on a project
 * that has no native toolchain. Predicting the failure instead would warn most
 * users about something that will never happen to them.
 */
function withPathLengthCause(error: unknown, worktreePath: string): Error {
  const wrapped = error instanceof Error ? error : new Error(String(error));
  const cause = describeWorktreePathLengthCause(worktreePath, wrapped);
  if (cause) return new GitUserStateError(`${wrapped.message} ${cause}`, { cause: wrapped });
  return isRepositoryStateRefusal(wrapped.message) ? new GitUserStateError(wrapped.message, { cause: wrapped }) : wrapped;
}

/**
 * Refuse to recursively delete anything that is not a worktree directory of this
 * project.
 *
 * `removeWorktree` runs a retried recursive removal that is deliberately
 * aggressive about Windows file locks, on a path that is COMPUTED (from a stored
 * column, a display_id, or a legacy slug). A bug anywhere in that derivation - a
 * null folder name, a failed `path.join`, a `..` inside a task title - would
 * point that machinery at a directory nobody meant to delete. The cost of this
 * check is one string comparison; the cost of not having it is unbounded.
 */
export function assertRemovableWorktreePath(projectPath: string, worktreePath: string): void {
  const resolved = path.resolve(worktreePath);
  if (path.parse(resolved).root === resolved) {
    throw new Error(`Refusing to remove a filesystem root as a worktree: ${resolved}`);
  }
  const worktreesRoot = path.resolve(worktreesRootFor(projectPath));
  const relative = path.relative(worktreesRoot, resolved);
  // Exactly one segment below the worktrees root: not the root itself, not an
  // ancestor (`..`), not a grandchild, and not on another drive (`path.relative`
  // returns an absolute path when there is no relative route).
  const isDirectChild = relative !== ''
    && !relative.startsWith('..')
    && !path.isAbsolute(relative)
    && !relative.includes(path.sep)
    && !relative.includes('/');
  if (!isDirectChild) {
    throw new Error(
      `Refusing to remove ${resolved}: it is not a direct child of ${worktreesRoot}.`,
    );
  }
}

function staleWorktreeError(
  worktreePath: string,
  reason: 'not-empty' | 'unreadable',
  holders: readonly WorktreeHolder[] = [],
): string {
  const detail = reason === 'not-empty'
    ? 'could not be removed and is not empty'
    : 'could not be removed and could not be inspected';
  // Naming the holder is the whole point of the scan, so it replaces the guess
  // rather than following it. The generic list stays for the (common) case
  // where the holder is an image the scan does not enumerate.
  const blame = holders.length > 0
    ? `Held by ${holders.map(describeHolder).join(', ')}. Close it and retry.`
    : `A process is likely holding files in it. Close anything using this `
      + `path (an open agent terminal or editor, the Kangentic /preview dev server, or `
      + `antivirus/search indexing) and retry.`;
  // The `Cannot create worktree:` prefix is load-bearing: describeSpawnFailure
  // in ipc/helpers/task-git.ts suppresses its own "Worktree setup failed"
  // prefix for a message that already starts this way.
  return `Cannot create worktree: a stale directory at ${worktreePath} ${detail}. ${blame}`;
}

// ---------------------------------------------------------------------------
// Per-project priority queue for git-mutating operations
// ---------------------------------------------------------------------------

/**
 * Priority for a queued git operation. LOWER number runs sooner, so the
 * default (USER) wins over background maintenance. A user-initiated spawn
 * enqueued behind a slow/failing background cleanup jumps ahead of every
 * other *waiting* background job - it still has to let the one currently
 * running op finish (so the `.git` lock is never contended), but it no longer
 * sits behind a pile of doomed cleanup removals.
 */
export enum GitQueuePriority {
  USER = 0,
  BACKGROUND = 10,
}

/** A single git-mutating operation waiting on (or running in) a project queue. */
interface GitJob {
  priority: number;
  /** Monotonic enqueue counter; FIFO tiebreak within equal priority. */
  seq: number;
  /** Short identifier for logs and the waiting-card label (e.g. `remove-worktree:1a2b3c4d`). */
  label: string;
  /** Wall-clock at enqueue, for "waited Nms" logging. */
  enqueuedAt: number;
  run: () => Promise<unknown>;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  /** Re-emit progress while parked; cleared when the job dequeues or settles. */
  waitTimer: ReturnType<typeof setInterval> | null;
  /** Latest wait callback, invoked at enqueue and on each waitTimer tick. */
  onWaitProgress?: (info: GitWaitProgress) => void;
}

/**
 * Per-project scheduler state. `running` is true while exactly one job's
 * `run()` is in flight (this is what preserves the one-op-at-a-time guarantee
 * that prevents `.git` lock contention). `waiting` is kept sorted by
 * (priority asc, seq asc) so `shift()` always yields the next job to run.
 * `runningJob` describes that in-flight op so parked jobs can report what they
 * are waiting behind.
 */
interface ProjectQueue {
  running: boolean;
  runningJob: { label: string; startedAt: number } | null;
  waiting: GitJob[];
}

const projectQueues = new Map<string, ProjectQueue>();

/** Monotonic counter for FIFO ordering within a priority band. */
let gitJobSeq = 0;

/**
 * What a job still waiting in a project's git queue rejects with when the project closes
 * (`WorktreeManager.clearQueue`). A caller that reports its own failures reads this to
 * leave that one out: the project went away, and nothing failed.
 */
export const GIT_QUEUE_CLEARED_MESSAGE = 'Git queue cleared (project closed)';

/** How often a long-running queue holder logs a heartbeat. */
const GIT_QUEUE_HEARTBEAT_MS = 15_000;
/** How often a parked job re-emits its wait progress to the renderer. */
const GIT_WAIT_PROGRESS_INTERVAL_MS = 5_000;

/** Normalize project path for use as a queue key (Windows is case-insensitive). */
function queueKey(projectPath: string): string {
  return process.platform === 'win32' ? projectPath.toLowerCase() : projectPath;
}

/** Progress reported to a parked job while it waits for the queue. */
export interface GitWaitProgress {
  /**
   * Number of jobs that will run before this one (snapshot at enqueue; only
   * ever an upper bound as the queue drains).
   */
  jobsAhead: number;
  /** Internal label of the op currently holding the queue, or null if none. */
  runningLabel: string | null;
  /** Milliseconds the running op has held the queue, or 0 if none. */
  runningElapsedMs: number;
}

/** Options accepted by withGitLock / withLock. */
interface GitLockOptions {
  /** Lower = runs sooner. Defaults to GitQueuePriority.USER. The enum type
   *  keeps `GitReadPriority` values (the read queue's OPPOSITE-direction
   *  constants) from type-checking here. */
  priority?: GitQueuePriority;
  /**
   * Short identifier for logs and the waiting-card label (e.g.
   * `remove-worktree:1a2b3c4d`). Defaults to `git-op`.
   */
  label?: string;
  /**
   * Called when the job cannot start immediately (something is running or
   * already queued): once synchronously at enqueue, then every ~5s while it
   * stays parked. The timer is cleared the instant the job dequeues to run, so
   * the job's own progress labels take over from there. Lets the renderer show
   * what a waiting task is blocked behind and for how long.
   */
  onWaitProgress?: (info: GitWaitProgress) => void;
}

// ---------------------------------------------------------------------------
// WorktreeManager class
// ---------------------------------------------------------------------------

export class WorktreeManager {
  private git: GitClient;
  /** Set for a project on an SSH host: its repository is on the host, so its worktrees are made and removed there. */
  private readonly remote: RemoteWorktreeBackend | null;

  /** `git` is for tests; the default runs each git command in the pty host (`git-client.ts`). */
  constructor(private projectPath: string, git?: GitClient) {
    this.remote = git ? null : remoteWorktreeBackendFor(projectPath);
    // For a remote project this is a client on the empty shell folder: the operations that matter are
    // delegated to the host below, and the rest find no repository here, as they did before.
    this.git = git ?? gitAt(projectPath);
  }

  /**
   * Serialize a git-mutating operation on this project's queue.
   * Only one op per project runs at a time; when the runner frees, the
   * highest-priority waiting job runs next (FIFO within equal priority).
   */
  withLock<T>(operation: () => Promise<T>, options?: GitLockOptions): Promise<T> {
    return WorktreeManager.withGitLock(this.projectPath, operation, options);
  }

  /**
   * Serialize a git-mutating operation on the given project's queue. Exactly
   * one operation runs at a time per project (no `.git` lock contention), but
   * waiting operations are ordered by priority so a user-initiated spawn does
   * not sit behind a slow/failing background cleanup. A failed operation does
   * not block subsequent ones (the runner always advances).
   */
  static withGitLock<T>(
    projectPath: string,
    operation: () => Promise<T>,
    options?: GitLockOptions,
  ): Promise<T> {
    const key = queueKey(projectPath);
    let queue = projectQueues.get(key);
    if (!queue) {
      queue = { running: false, runningJob: null, waiting: [] };
      projectQueues.set(key, queue);
    }

    return new Promise<T>((resolve, reject) => {
      const job: GitJob = {
        priority: options?.priority ?? GitQueuePriority.USER,
        seq: gitJobSeq++,
        label: options?.label ?? 'git-op',
        enqueuedAt: Date.now(),
        run: operation as () => Promise<unknown>,
        resolve: resolve as (value: unknown) => void,
        reject,
        waitTimer: null,
        onWaitProgress: options?.onWaitProgress,
      };

      if (!queue!.running && queue!.waiting.length === 0) {
        // Runner free and nothing queued: start immediately, no wait signal.
        WorktreeManager.runJob(key, queue!, job);
        return;
      }

      // Parked behind the running op and/or other waiters. Insert first so the
      // progress snapshot reflects the job's real position, then emit once and
      // re-emit on a timer so the waiting card shows what it is blocked behind
      // and for how long. The timer is cleared in runJob (dequeue) and
      // clearQueue (project close).
      WorktreeManager.insertSorted(queue!.waiting, job);
      if (job.onWaitProgress) {
        job.onWaitProgress(WorktreeManager.waitProgressFor(queue!, job));
        job.waitTimer = setInterval(() => {
          job.onWaitProgress?.(WorktreeManager.waitProgressFor(queue!, job));
        }, GIT_WAIT_PROGRESS_INTERVAL_MS);
        job.waitTimer.unref?.();
      }
    });
  }

  /**
   * Snapshot a parked job's wait state. `jobsAhead` counts the running op plus
   * every equal-or-higher-priority waiter ahead of `job` (only ever an upper
   * bound as the queue drains). The running op's label and elapsed let the
   * renderer name the blocker.
   */
  private static waitProgressFor(queue: ProjectQueue, job: GitJob): GitWaitProgress {
    const aheadInWaiting = queue.waiting.filter(
      (other) => other !== job && other.priority <= job.priority,
    ).length;
    return {
      jobsAhead: (queue.running ? 1 : 0) + aheadInWaiting,
      runningLabel: queue.runningJob?.label ?? null,
      runningElapsedMs: queue.runningJob ? Date.now() - queue.runningJob.startedAt : 0,
    };
  }

  /** Insert a job into `waiting`, keeping it sorted by (priority asc, seq asc). */
  private static insertSorted(waiting: GitJob[], job: GitJob): void {
    let insertionIndex = waiting.length;
    for (let candidateIndex = 0; candidateIndex < waiting.length; candidateIndex++) {
      if (job.priority < waiting[candidateIndex].priority
        || (job.priority === waiting[candidateIndex].priority && job.seq < waiting[candidateIndex].seq)) {
        insertionIndex = candidateIndex;
        break;
      }
    }
    waiting.splice(insertionIndex, 0, job);
  }

  /** Run a job, then drain the next waiter regardless of how this one settled. */
  private static runJob(key: string, queue: ProjectQueue, job: GitJob): void {
    queue.running = true;
    const startedAt = Date.now();
    queue.runningJob = { label: job.label, startedAt };

    // The job is no longer parked: stop re-emitting its wait progress.
    if (job.waitTimer) {
      clearInterval(job.waitTimer);
      job.waitTimer = null;
    }

    console.log(`[GIT_QUEUE] start ${job.label} (waited ${startedAt - job.enqueuedAt}ms, ${queue.waiting.length} waiting)`);

    // Heartbeat so a multi-minute holder is visible in logs (stuck vs slow).
    // `.unref()` so it never keeps the process alive on its own. Past
    // GIT_QUEUE_SLOW_WARN_MS it escalates to `warn`, because a `log` line is
    // dropped entirely on a production build and a wedged queue that leaves no
    // trace in an error-level tail is how one stayed invisible for 6.7 minutes.
    const heartbeat = setInterval(() => {
      const elapsedMs = Date.now() - startedAt;
      const line = `[GIT_QUEUE] ${job.label} still running (${Math.round(elapsedMs / 1000)}s, ${queue.waiting.length} waiting)`;
      if (elapsedMs >= GIT_QUEUE_SLOW_WARN_MS) {
        console.warn(line);
      } else {
        console.log(line);
      }
    }, GIT_QUEUE_HEARTBEAT_MS);
    heartbeat.unref?.();

    const settle = () => {
      clearInterval(heartbeat);
      console.log(`[GIT_QUEUE] done ${job.label} in ${Date.now() - startedAt}ms`);
      queue.runningJob = null;
      WorktreeManager.runNext(key);
    };

    // Both arms advance the runner, so a thrown/rejected op never wedges the
    // queue (this preserves the old `previous.then(op, () => op())` behavior).
    Promise.resolve()
      .then(job.run)
      .then(
        (value) => { job.resolve(value); settle(); },
        // report-ok: the error is handed on: it rejects the job's own promise, the one
        // `withGitLock` returned, and that caller reports or handles it.
        (error) => { job.reject(error); settle(); },
      );
  }

  /** Mark the runner free and start the next-highest-priority waiting job. */
  private static runNext(key: string): void {
    const queue = projectQueues.get(key);
    // The queue may have been cleared (project closed) while a job ran; the
    // finished job simply stops and does not recreate the queue.
    if (!queue) return;
    queue.running = false;
    const next = queue.waiting.shift();
    if (next) WorktreeManager.runJob(key, queue, next);
  }

  /**
   * Remove the queue entry for a project (e.g. on project close/delete).
   * Any still-waiting jobs are rejected so their callers don't hang forever.
   * A job that is currently running is left to settle; `runNext` then finds
   * no queue entry and stops cleanly.
   */
  static clearQueue(projectPath: string): void {
    const key = queueKey(projectPath);
    const queue = projectQueues.get(key);
    if (queue) {
      for (const job of queue.waiting) {
        if (job.waitTimer) {
          clearInterval(job.waitTimer);
          job.waitTimer = null;
        }
        job.reject(new Error(GIT_QUEUE_CLEARED_MESSAGE));
      }
      queue.waiting.length = 0;
    }
    projectQueues.delete(key);
  }

  /**
   * Guard + create worktree in one call. Every guard that stops short of
   * creating returns a `WorktreeSkipped` naming WHY, so callers can persist the
   * reason to `task.worktree_skip_reason` instead of inferring it from a bare
   * null (recorded for any surface that wants to say "running in the checkout
   * the app runs from"; no renderer reads it back yet):
   *   - 'reused': a live worktree already exists on disk and is kept as is.
   *   - 'disabled': `worktreesEnabled` (project) is off, or the task picked Project.
   *   - 'not-a-repo': the project path has no `.git`.
   *   - 'nested-worktree': the project path is itself a worktree; git cannot nest them.
   *   - 'no-commits': unborn HEAD, so there is no ref to branch from.
   * `worktreesEnabled` is the feature switch (`taskUsesWorktree`): off, even a
   * task created with Worktree picked runs in the project folder. The live-
   * directory reuse above runs first, so a task that already has a worktree
   * keeps it when the switch goes off. No per-task choice overrides a
   * structural reason. An unresolvable base branch throws instead (see
   * `resolveWorktreeBase`).
   *
   * This is the git phase only, run inside `withLock`. A created worktree is
   * not ready until the caller runs `setUpWorktree` on it after the lock is
   * released.
   */
  async ensureWorktree(
    task: { id: string; title: string; display_id: number; worktree_path: string | null; worktree_folder?: string | null; branch_name?: string | null; base_branch?: string | null; use_worktree?: number | null },
    gitConfig: { worktreesEnabled: boolean; defaultBaseBranch: string },
    options?: { onProgress?: (phase: string) => void; signal?: AbortSignal; onFetchOutcome?: (outcome: FetchIfStaleOutcome) => void },
  ): Promise<EnsureWorktreeResult> {
    // A project on a host: its repository, its base branch and its worktrees are on the host.
    if (this.remote) return this.remote.ensureWorktree(task, gitConfig, options);
    const skipReason = worktreeSkipBeforeBase(task, this.projectPath, gitConfig.worktreesEnabled);
    if (skipReason) return { skipped: true, reason: skipReason };

    // Resolve the base branch against the repo's ACTUAL refs before ever calling
    // `git worktree add`, instead of handing it a name that may not exist. A `master`-only
    // repo falls back past the hardcoded 'main' default and works; a genuinely broken base
    // fails loudly with a written reason.
    //
    // Also covers the no-commits case (a freshly `git init`-ed repo has an unborn HEAD, so
    // `git worktree add` fails on ANY ref): Kangentic itself produces that state when it
    // initialises a repo for a folder that had none (see `ensureGitRepo`), and the user's very
    // next action is usually a task move. Running in the project directory is the honest answer;
    // worktrees start working on their own once there is a first commit. Living here (rather than
    // at each `ensureWorktree` caller) means every entry point gets the same guard as the
    // normal task-move path.
    const resolution = await resolveWorktreeBase(
      this.projectPath,
      task.base_branch ?? null,
      gitConfig.defaultBaseBranch || 'main',
      { signal: options?.signal },
    );
    if (resolution.kind === 'no-commits') return { skipped: true, reason: 'no-commits' };
    if (resolution.kind === 'unresolvable') {
      throw new GitUserStateError(describeUnresolvableBase(resolution));
    }

    // The fetch outcome is NOT threaded into resolveWorktreeBase's own fetch
    // pass: a candidate miss there either resolves via another candidate (not
    // a stale-base event) or ends in the already-loud unresolvable throw above.
    return this.createWorktree(task, resolution.baseBranch, task.branch_name, {
      onProgress: options?.onProgress,
      signal: options?.signal,
      verifiedStartPoint: resolution.startPoint,
      onFetchOutcome: options?.onFetchOutcome,
    });
  }

  /**
   * Create a worktree for a task.
   *
   * The BRANCH is named from a slug of the task title (it shows up in PRs and
   * `git branch`, so it stays readable). The DIRECTORY is named from the task's
   * `display_id`, which keeps the path short - Kangentic's own scheme used to
   * spend 49 characters of Windows' 260-character MAX_PATH before any toolchain
   * added anything, and the title-derived slug was the larger, unbounded half.
   *
   * A task's worktree folder is chosen exactly once and never changes:
   *   - `worktree_folder` non-null: use it verbatim. This covers every worktree
   *     created before the numeric scheme (backfilled by migration, or recovered
   *     from the task's session history by `recoverLegacyWorktreeFolder`) and
   *     every one created after it.
   *   - `worktree_folder` null: the folder is `String(display_id)`, and the
   *     caller persists it via `TaskRepository.setWorktreeFolder`.
   *   - Invariant: whenever `worktree_path` is non-null,
   *     `path.basename(worktree_path) === worktree_folder`.
   *   - Parsers accept both the legacy `<slug>-<8hex>` form and the numeric
   *     form. Nothing on disk is ever renamed or relocated.
   *
   * That stability is load-bearing, not cosmetic. A Done move nulls
   * `worktree_path`, so moving back out is a FRESH creation; if it landed at a
   * different path, the agent's transcript would be orphaned (Claude keys it by
   * a slug of the cwd, `~/.claude/projects/<slug-of-cwd>/<id>.jsonl`, so
   * `--resume` reports "No conversation found"). The browser cookie jar is NOT a
   * reason here any more: it is keyed by task identity (`browserPartitionForTask`),
   * so a path change no longer drops it - only the transcript keeps this invariant.
   *
   * Callers must wrap with `withLock()` to serialize concurrent operations
   * on the same project and prevent git lock contention.
   *
   * This is creation's GIT phase only. The copied files, the node_modules link
   * and the Post-Worktree Script are `setUpWorktree`'s, which the caller runs
   * after the lock is released, so a slow script never holds the project's git
   * queue. Each step logs `[WORKTREE] create step=<name> done in <n>ms`.
   */
  async createWorktree(
    task: { id: string; title: string; display_id: number; worktree_path?: string | null; worktree_folder?: string | null },
    baseBranch: string = 'main',
    customBranchName?: string | null,
    options?: {
      onProgress?: (phase: string) => void;
      signal?: AbortSignal;
      /**
       * A ref already observed to resolve (supplied by `ensureWorktree` from its
       * `resolveWorktreeBase` call), used as the start point whenever the fetch below does
       * not demonstrably land `origin/<branch>`. Without it, a fetch failure falls back to the
       * bare branch name, which does not resolve for a base that exists only as
       * `origin/<branch>` and was never checked out locally. Optional; omitting it keeps the
       * plain fetch-or-bare-name behavior.
       */
      verifiedStartPoint?: string;
      /**
       * Observes the base fetch's real outcome (fetched / throttled / a
       * classified failure). The `verifiedStartPoint` fallback below makes a
       * failed fetch invisible in the RESULT - the worktree is still created,
       * just from the last fetched state - so callers that surface staleness
       * need this seam. WorktreeManager stays IPC-agnostic; the caller decides
       * what a failure means to the user.
       */
      onFetchOutcome?: (outcome: FetchIfStaleOutcome) => void;
    },
  ): Promise<WorktreeCreateResult> {
    const shortId = task.id.slice(0, 8);

    // `display_id` is `INTEGER DEFAULT NULL` in SQL but `number` in TypeScript,
    // and rowToTask spreads the raw row. Fail loudly rather than materializing a
    // directory literally named "null".
    if (!Number.isInteger(task.display_id) || task.display_id <= 0) {
      throw new Error(
        `Cannot create worktree for task ${task.id}: display_id is ${String(task.display_id)}, `
        + 'which is not a positive integer.',
      );
    }

    // Reuse the folder this task has always used, falling back to its stored
    // path (belt and braces for a row the migration somehow missed) before
    // choosing the numeric name for the first time. See the JSDoc above for why
    // this must never change once chosen. The same helper keys the creation
    // registry (`ensureTaskWorktree`), so the two can never name different paths.
    const folderName = taskWorktreeFolderFor(task);

    // The branch stays title-derived and readable, independent of the folder. A
    // caller-supplied custom name always wins verbatim.
    const branchName = customBranchName
      ?? computeAutoBranchName(slugify(task.title) || 'task', shortId);

    const worktreesDir = worktreesRootFor(this.projectPath);
    const worktreePath = taskWorktreePathFor(task, this.projectPath);

    // Ensure worktrees dir exists
    try {
      await fs.promises.mkdir(worktreesDir, { recursive: true });
    } catch (err) {
      console.error(`[WORKTREE] Failed to create worktrees directory: ${worktreesDir}`, err);
      throw new Error(`Cannot create worktrees directory at ${worktreesDir}: ${(err as Error).message}`, { cause: err });
    }

    // Fetch the latest from origin so worktrees start from up-to-date code.
    // Uses throttle cache to skip redundant fetches within FETCH_THROTTLE_MS.
    // Emit 'fetching' here (not eagerly before the lock) so a job that parked
    // in the queue flips from the "Waiting..." label to "Fetching latest..."
    // the instant it actually starts the fetch.
    options?.onProgress?.('fetching');
    // Read alongside the fetch; it only shapes the `worktree add` below and never rejects.
    const checkoutWorkersConfigPromise = parallelCheckoutConfig(this.git);
    const startPoint = await this.resolveCreationStartPoint(baseBranch, options);
    options?.onProgress?.('creating-worktree');
    options?.signal?.throwIfAborted();

    // Check if the branch already exists (stale branch from failed cleanup,
    // or pre-existing custom branch)
    let branchExists = false;
    try {
      await this.git.raw(['rev-parse', '--verify', branchName]);
      branchExists = true;
    } catch {
      // report-ok: the branch does not exist, and the worktree add below creates it.
    }
    // This task's own auto-generated branch, still at the start point, is what an
    // aborted creation leaves behind (see the init-script catch below). Attaching
    // to it is the same cut a new branch would be, so its base is known. Any
    // other existing branch keeps its base withheld (see the return below).
    const attachesAtStartPoint = branchExists
      && branchName === computeAutoBranchName(slugify(task.title) || 'task', shortId)
      && await this.branchTipEquals(branchName, startPoint);
    options?.signal?.throwIfAborted();

    // Create worktree: attach to existing branch or create a new one.
    // Callers must wrap with withLock() to serialize concurrent operations.
    // Use full removeWorktree (git worktree remove --force + EPERM retries)
    // instead of a single rmSync. On Windows, file handles from a recently
    // killed PTY may still be held, and rmSync fails with EPERM.
    let reuseEmptyHusk = false;
    if (fs.existsSync(worktreePath)) {
      // A first creation already stepped aside (`avoidFolderOfAnotherTask`). This is a task pinned to
      // the folder, whose conversation is filed under its path, so it cannot take another.
      if (await isMarkedForAnotherTask(worktreePath, task.id)) {
        throw new WorktreeNotOursError(`Worktree folder ${path.basename(worktreePath)} is marked as another task's,`
          + ' or its mark could not be read, so it was left alone and this task has no worktree.');
      }
      const staleStartedAt = Date.now();
      // Internal, deliberately: this clears a stale husk so a fresh worktree
      // can be created at the SAME path. The worktree-removed listener means
      // "this path no longer holds a worktree", which is not true a moment
      // later here, so it must not fire (Codex would drop the directory's
      // trust table immediately before the new worktree starts using it).
      // `ownCreation`: this creation holds the path in the creation registry,
      // and a removal refuses any path whose creation is in flight but this one.
      const outcome = await this.removeWorktreeInternal(worktreePath, { ownCreation: true, caller: 'create_clear' });
      if (!outcome.removed) {
        // The directory could not be deleted. On Windows a process holding it
        // as its current directory (an agent terminal, an open editor, the
        // Kangentic /preview dev server, or antivirus) blocks the final rmdir
        // even though removeWorktree already cleared the contents. A pinned-CWD
        // directory can still be populated by another process, and `git worktree
        // add` accepts an existing EMPTY directory, so reuse the husk in place
        // rather than failing the move-back. Only the genuinely-stuck case
        // (real files still held) is fatal.
        //
        // A removal that hit its budget rather than a hard error does NOT
        // short-circuit this: an emptied-but-pinned directory is still a
        // reusable husk, and failing it would regress the pinned-CWD case above
        // into an error the user cannot clear. The listing decides, as before.
        let leftover: string[];
        try {
          leftover = fs.readdirSync(worktreePath);
        } catch (error) {
          const errnoError = error as NodeJS.ErrnoException;
          console.warn(
            `[WorktreeManager] Could not inspect stale worktree dir: ${worktreePath} `
            + `(code=${errnoError.code ?? 'unknown'} errno=${errnoError.errno ?? '?'} syscall=${errnoError.syscall ?? '?'}): ${errnoError.message}`
          );
          throw new StaleWorktreeDirectoryError(staleWorktreeError(worktreePath, 'unreadable', outcome.holders), { cause: error });
        }
        if (leftover.length > 0) {
          throw new StaleWorktreeDirectoryError(staleWorktreeError(worktreePath, 'not-empty', outcome.holders));
        }
        reuseEmptyHusk = true;
      }
      logCreateStep('stale-dir', staleStartedAt, ` (reuseHusk=${reuseEmptyHusk})`);
      options?.signal?.throwIfAborted();
    } else if (task.worktree_path) {
      // The folder went behind git's back. Git still has it registered and
      // refuses to add it again ("missing but already registered worktree"),
      // and the branch stays checked out there. Pruned rather than `--force`d,
      // so a genuine conflict with another worktree still surfaces. A failed
      // prune is left for the add, whose refusal prunes once more below.
      try {
        await this.git.raw(['worktree', 'prune']);
      } catch (error) {
        // report-ok: a prune that fails leaves the registration, and git refuses the worktree add
        // below. That refusal prunes and adds once more, and a second failure throws to the caller.
        console.warn(`[WORKTREE] prune before recreating ${worktreePath} failed: ${(error as Error).message}`);
      }
      options?.signal?.throwIfAborted();
    }
    const longPathsConfig = longPathsCommandConfig();
    // Reusing an empty husk needs --force so git clears any stale
    // `.git/worktrees/<id>` registration whose directory still exists (plain
    // prune only removes registrations for missing dirs). --force is gated on
    // the husk path so the normal create still surfaces a genuine "branch
    // already checked out in another worktree" error.
    const forceFlag = reuseEmptyHusk ? ['--force'] : [];
    const commandConfig = [...longPathsConfig, ...await checkoutWorkersConfigPromise];
    const addToBranch = (attach: boolean): Promise<void> => addWorktree(this.git, {
      worktreePath,
      args: [
        ...commandConfig, 'worktree', 'add', ...forceFlag,
        ...(attach ? [worktreePath, branchName] : ['-b', branchName, worktreePath, startPoint]),
      ],
      expected: { branch: branchName },
      reusesEmptyFolder: reuseEmptyHusk,
      signal: options?.signal,
    });
    const addStartedAt = Date.now();
    try {
      try {
        await addToBranch(branchExists);
      } catch (error) {
        if (!(await this.clearStaleRegistration(error, worktreePath, options?.signal))) throw error;
        // `worktree add -b` makes the branch before it looks at the path, so the refused
        // attempt left it behind and a second `-b` would fail on it.
        await addToBranch(branchExists || await this.localBranchExists(branchName));
      }
      console.log(branchExists
        ? `[WORKTREE] Created worktree (existing branch): ${branchName}`
        : `[WORKTREE] Created worktree (new branch): ${branchName} from ${startPoint}`);
    } catch (error) {
      throw withPathLengthCause(error, worktreePath);
    }
    logCreateStep('worktree-add', addStartedAt);

    await this.configureNewWorktree(worktreePath, baseBranch);

    // `branchExists` took the no-start-point form of `worktree add` above, so
    // `baseBranch` describes a cut that never happened. Report nothing rather
    // than a guess (see `WorktreeCreateResult.baseBranch`), unless the branch is
    // this task's own and still at the start point. A branch the retry above
    // attached to was cut here, by the attempt git refused.
    const cutHere = !branchExists || attachesAtStartPoint;
    return {
      worktreePath,
      branchName,
      worktreeFolder: folderName,
      baseBranch: cutHere ? baseBranch : null,
      // Read off the new branch itself: right after the cut its tip IS the
      // commit it was cut at, whatever ref name the start point went by.
      forkPointSha: cutHere ? await this.branchTip(branchName) : null,
    };
  }

  /**
   * Prune git's records after a `worktree add` it refused because the path is still registered
   * to a folder that is gone. True when the caller should add again.
   *
   * `createWorktree` prunes ahead of the add only when the task's row names a path. A row that
   * lost its path (a Done move clears it) can still meet a registration whose own prune failed,
   * and then the task failed at every launch (Sentry DESKTOP-8M). Pruning before every first
   * creation would cost each start a git process, so this one runs on the refusal.
   *
   * Never `--force`: git words a branch checked out elsewhere, and a worktree somebody locked,
   * differently, and both still surface. The phrase is git's English, so a git that prints
   * another language keeps the refusal.
   */
  private async clearStaleRegistration(addError: unknown, worktreePath: string, signal?: AbortSignal): Promise<boolean> {
    if (worktreeFailureCause(addError) !== 'worktree_path_registered' || fs.existsSync(worktreePath)) return false;
    signal?.throwIfAborted();
    try {
      await this.git.raw(['worktree', 'prune']);
    } catch (error) {
      // report-ok: the registration stays, and the caller throws the add's own refusal.
      console.warn(`[WORKTREE] prune of the stale registration at ${worktreePath} failed: ${(error as Error).message}`);
      return false;
    }
    signal?.throwIfAborted();
    console.log(`[WORKTREE] Cleared a stale registration at ${worktreePath}; adding it again`);
    return true;
  }

  /**
   * The start point a new worktree's branch is cut from: fetch `baseBranch`
   * (throttled), then take `origin/<base>` only when the fetch demonstrably
   * landed it, else `verifiedStartPoint`, else whatever the fetch returned.
   * Logs `create step=fetch`. Shared by `createWorktree`, a spare worktree's
   * build and a task's claim of one, so all three cut from the same ref.
   */
  async resolveCreationStartPoint(
    baseBranch: string,
    options?: { signal?: AbortSignal; verifiedStartPoint?: string; onFetchOutcome?: (outcome: FetchIfStaleOutcome) => void },
  ): Promise<string> {
    const fetchStartedAt = Date.now();
    // A tag or a commit does not move, so there is nothing to fetch: `git fetch
    // origin <sha>` would only report a failure (and pin a stale-base note on
    // the spawn) for a base that is exactly where the user put it. The tag's
    // full ref, not its bare name, so a branch of the same name cannot shadow it.
    const baseRef = await classifyBaseRef(this.projectPath, baseBranch);
    if (isFixedBase(baseRef)) {
      logCreateStep('fetch', fetchStartedAt, ` (skipped: ${baseRef.kind} base)`);
      options?.signal?.throwIfAborted();
      return fixedBaseStartPoint(baseRef);
    }
    const fetched = await fetchIfStale(this.git, this.projectPath, baseBranch, {
      signal: options?.signal,
      onOutcome: options?.onFetchOutcome,
    });
    // A fetch that actually landed `origin/<branch>` wins (freshest code). Otherwise fall back
    // to a ref already OBSERVED to resolve, because both of fetchIfStale's other outcomes give
    // a start point that can fail `git worktree add`: on failure it returns the bare branch
    // name, which does not resolve for a base that exists only as `origin/<branch>`; and on
    // success it reports the fetch PROCESS exit code, which is not the same as the ref landing
    // in refs/remotes/origin/ (a narrowed remote.origin.fetch refspec, or a fetch that only
    // populated FETCH_HEAD, both exit 0). resolveWorktreeBase re-verifies for the same reason.
    //
    // A landed fetch still yields to a local base that is AHEAD of origin (a
    // merge not pushed yet): origin unless local is ahead, the rule
    // `preferredBranchStartPoint` holds for every cut.
    const startPoint = fetched === `origin/${baseBranch}` && await refResolvesLocally(this.projectPath, fetched)
      // The fetch can move origin, never the local branch, so its sha is reused.
      ? (await preferredBranchStartPoint(this.projectPath, baseBranch, { localSha: baseRef.kind === 'branch' ? baseRef.localSha : null }) ?? fetched)
      : (options?.verifiedStartPoint ?? fetched);
    logCreateStep('fetch', fetchStartedAt);
    options?.signal?.throwIfAborted();
    return startPoint;
  }

  /**
   * Post-creation configuration of a worktree `git worktree add` just made.
   * `core.longpaths` and sparse-checkout's `extensions.worktreeConfig` land in
   * the repo's SHARED `.git/config` (a plain `git config` from a linked
   * worktree writes there); the sparse settings and the base branch land in
   * this worktree's own `config.worktree`. They were previously wrapped in
   * Promise.all under the assumption they touched independent parts of the
   * .git state - but on Windows concurrent writes to the same config file
   * intermittently race on the lock ("could not lock config file... File
   * exists"), silently swallowing sparse-checkout init and leaving
   * `.claude/commands/` materialized. Serial execution costs a handful of
   * milliseconds and eliminates the race. Logs `create step=configure`.
   */
  private async configureNewWorktree(worktreePath: string, baseBranch: string): Promise<void> {
    const configureStartedAt = Date.now();
    const wtGit = gitAt(worktreePath);

    // Persist long paths for later git commands in every worktree (Windows only).
    if (process.platform === 'win32') {
      try {
        await wtGit.raw(['config', 'core.longpaths', 'true']);
      } catch {
        // report-ok: the write goes to the repo's shared config, which every worktree
        // creation writes again, and the add above already passed the setting per command.
      }
    }

    // Exclude .claude/commands/ via sparse-checkout (see WORKTREE_SPARSE_PATTERNS).
    // On git 2.35+ one `set --no-cone` turns sparse-checkout on and removes only
    // the excluded paths. Older git needs `init` first, and `init` applies its
    // own top-level-files-only default before `set` runs: it deletes every file
    // below the root and `set` writes them all back, which was about half of a
    // 4 s worktree creation on a 3,400-file repo on Windows. On git 2.25.0 both
    // forms fail in a linked worktree (it cannot create the worktree's `info/`
    // directory, fixed in 2.26), and the worktree keeps the full tree.
    const gitVersion = await getInstalledGitVersion();
    try {
      if (gitVersion && isVersionAtLeast(gitVersion, SPARSE_SET_NO_CONE_MIN_GIT_VERSION)) {
        await wtGit.raw(['sparse-checkout', 'set', '--no-cone', ...WORKTREE_SPARSE_PATTERNS]);
      } else {
        await wtGit.raw(['sparse-checkout', 'init', '--no-cone']);
        await wtGit.raw(['sparse-checkout', 'set', ...WORKTREE_SPARSE_PATTERNS]);
      }
    } catch (sparseError) {
      // report-ok: sparse-checkout fails in a linked worktree on git 2.25.0, the user's git
      // version, and the worktree keeps the full tree.
      console.warn('[WORKTREE] Sparse-checkout not available (worktrees need git 2.26+), skipping:', sparseError);
    }

    // After sparse-checkout, which turns on the per-worktree config this needs.
    try {
      await writeWorktreeBaseBranch(wtGit, baseBranch);
    } catch (error) {
      // The creation goes on, but with no record merge-back and /pull-request fall back to
      // 'main' for this worktree, whatever base it was cut from.
      gitWorktreeReporter.report(error, { tags: { stage: 'base_branch_write' } });
    }
    logCreateStep('configure', configureStartedAt);
  }

  /**
   * The git phase of a spare worktree's build (`spare-worktree.ts`): a
   * detached `git worktree add` of `<worktrees>/<folderName>` at the fetched
   * `baseBranch`, configured exactly as a task's worktree is (long paths,
   * sparse checkout, `kangentic.baseBranch`). No branch: the task that claims
   * the spare creates its own (`switchSpareToNewBranch`). Callers wrap it in
   * `withLock`. Throws when the folder already exists, which a fresh random
   * name never should.
   */
  async createSpareCheckout(
    folderName: string,
    baseBranch: string,
    options?: { signal?: AbortSignal; verifiedStartPoint?: string },
  ): Promise<string> {
    const worktreesDir = worktreesRootFor(this.projectPath);
    const worktreePath = path.join(worktreesDir, folderName);
    if (fs.existsSync(worktreePath)) {
      throw new Error(`Cannot build a spare worktree at ${worktreePath}: the folder already exists.`);
    }
    await fs.promises.mkdir(worktreesDir, { recursive: true });
    const checkoutWorkersConfigPromise = parallelCheckoutConfig(this.git);
    const startPoint = await this.resolveCreationStartPoint(baseBranch, options);
    const [checkoutWorkersConfig, startCommit] = await Promise.all([checkoutWorkersConfigPromise, startCommitOf(this.git, startPoint)]);
    const commandConfig = [...longPathsCommandConfig(), ...checkoutWorkersConfig];
    const addStartedAt = Date.now();
    try {
      await addWorktree(this.git, {
        worktreePath,
        args: [...commandConfig, 'worktree', 'add', '--detach', worktreePath, startPoint],
        expected: { detachedAt: startCommit },
        reusesEmptyFolder: false,
        signal: options?.signal,
      });
    } catch (error) {
      throw withPathLengthCause(error, worktreePath);
    }
    logCreateStep('worktree-add', addStartedAt, ` (spare, detached at ${startPoint})`);
    await this.configureNewWorktree(worktreePath, baseBranch);
    return worktreePath;
  }

  /**
   * True when local branch `branchName` exists. Never rejects. Reads the hash
   * rather than trusting the exit alone: the git client rejects a failed command
   * only when it wrote to stderr, so `--quiet` would read a missing branch as
   * present.
   */
  async localBranchExists(branchName: string): Promise<boolean> {
    try {
      const sha = (await this.git.raw(['rev-parse', '--verify', `refs/heads/${branchName}^{commit}`])).trim();
      return sha.length > 0;
    } catch {
      // report-ok: git fails when the branch does not exist, which is the answer.
      return false;
    }
  }

  /**
   * A task's claim of a spare worktree, its one mutation of the checkout:
   * `git switch -c <branchName> <startPoint>` in the spare, which moves the
   * spare's detached HEAD to the fetched base (a fast-forward when the base only
   * moved on, and still right when it was rewritten), then records
   * `kangentic.baseBranch`. Returns the fork point, the new branch's tip.
   *
   * The spare stays where it is. It is never `git worktree move`d: pnpm links
   * packages with junctions holding absolute targets, and `.modules.yaml`
   * records the old folder, so a moved spare has every package link dangling,
   * and `pnpm install --frozen-lockfile` then exits 0 over the broken tree
   * (docs/audits/spare-worktree-audit.md). Callers wrap it in `withLock`.
   */
  async switchSpareToNewBranch(
    sparePath: string,
    branchName: string,
    startPoint: string,
    baseBranch: string,
  ): Promise<string | null> {
    const spareGit = gitAt(sparePath);
    const [checkoutWorkersConfig, startCommit] = await Promise.all([parallelCheckoutConfig(spareGit), startCommitOf(spareGit, startPoint)]);
    const commandConfig = [...longPathsCommandConfig(), ...checkoutWorkersConfig];
    const switchStartedAt = Date.now();
    await switchToNewBranch(spareGit, {
      worktreePath: sparePath, args: [...commandConfig, 'switch', '-c', branchName, startPoint], branchName, startCommit,
    });
    logCreateStep('switch', switchStartedAt, ` (spare, ${branchName} at ${startPoint})`);
    try {
      await writeWorktreeBaseBranch(spareGit, baseBranch);
    } catch (error) {
      // The claim goes on, as in configureNewWorktree, and the task's merge-back then
      // targets 'main' whatever base the spare was cut from.
      gitWorktreeReporter.report(error, { tags: { stage: 'base_branch_write' } });
    }
    return this.branchTip(branchName);
  }

  /** The branch's tip commit (full hash), or null when it does not resolve. */
  private async branchTip(branchName: string): Promise<string | null> {
    try {
      const tip = (await this.git.raw(['rev-parse', '--verify', `refs/heads/${branchName}^{commit}`])).trim();
      return tip || null;
    } catch {
      // report-ok: git fails when the branch does not resolve, and null is the documented
      // value for a fork point that could not be read.
      return null;
    }
  }

  /**
   * Creation's SETUP phase: copy the configured files from the project root,
   * link node_modules, then run the user's Post-Worktree Script, in a worktree
   * `createWorktree` just made.
   *
   * Runs OUTSIDE `withLock`. None of it touches `.git` state on Kangentic's
   * behalf, and the script can take minutes (an `npm install`), so holding the
   * project's git queue through it stalled every other task's creation, Done
   * cleanup and auto-fetch. A script that runs git itself runs alongside that
   * work; git's own lock files keep the two from corrupting each other. What
   * keeps a removal or a second creation off this directory meanwhile is the
   * creation registry (`worktree-creation-registry.ts`), which the caller holds
   * for the whole creation.
   *
   * A failed copy or a failed script rejects; the caller records nothing, so
   * the next creation at this path clears the half-made worktree. An abort
   * rejects with an AbortError (see the script's catch below).
   */
  async setUpWorktree(
    worktreePath: string,
    setup: WorktreeSetup,
    options?: { onProgress?: (phase: string) => void; signal?: AbortSignal },
  ): Promise<void> {
    await this.prepareWorktreeFiles(worktreePath, setup, options);
    await this.runWorktreeInitScript(worktreePath, setup, options);
  }

  /**
   * The fast half of the setup phase: copy the configured files and link
   * node_modules. Split from the script so a caller that starts the agent while
   * the script runs (`ensureTaskWorktree`'s init-script modes) has every file
   * the CLI reads at launch in place first.
   */
  async prepareWorktreeFiles(
    worktreePath: string,
    setup: WorktreeSetup,
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    // Nothing here applies to a worktree on a host: the files to copy and the node_modules to link are on
    // this computer's side of the project, which is an empty folder for a remote one.
    if (this.remote) return;
    await this.copyWorktreeFiles(worktreePath, setup, options);

    // Link node_modules from root so worktree agents can run typecheck/test
    // without a slow npm install. Non-fatal if it fails. Linking is the default
    // (undefined/true link); only an explicit `false` skips it, e.g. so an
    // initScript install can own the worktree's deps instead of sharing root's.
    const shouldLinkNodeModules = setup.linkNodeModules ?? true;
    if (shouldLinkNodeModules) {
      const linkStartedAt = Date.now();
      await linkNodeModules(worktreePath, this.projectPath);
      logCreateStep('link-node-modules', linkStartedAt);
    }
    await this.linkFolders(worktreePath, setup);
    options?.signal?.throwIfAborted();
  }

  /**
   * Link the configured folders. Alone, it is the link step a task's claim of a
   * spare runs: unlike `linkNodeModules` it deletes nothing, so it only adds a
   * folder the project gained after the build.
   */
  async linkFolders(worktreePath: string, setup: Pick<WorktreeSetup, 'linkFolders'>): Promise<void> {
    if (!setup.linkFolders?.length) return;
    const linkStartedAt = Date.now();
    await linkWorktreeFolders(worktreePath, this.projectPath, setup.linkFolders);
    logCreateStep('link-folders', linkStartedAt);
  }

  /**
   * Copy the configured entries from the project root into a worktree, the
   * first step of `prepareWorktreeFiles`. Alone, it is what a task's claim of a
   * spare worktree runs: the spare's node_modules link step must not run again,
   * because `linkNodeModules` deletes a real node_modules directory, which is
   * the spare's install.
   *
   * A list of plain files runs here, a few small copies with no process to
   * start, async so a busy main still yields between them. A folder or a glob
   * sends the whole list to the copy worker: `COPY_LIMITS` bounds that walk and
   * copy to seconds of IO, which stay off main, and a list over the limits
   * rejects before anything is copied. Either way `copyEntries` does the work.
   */
  async copyWorktreeFiles(
    worktreePath: string,
    setup: Pick<WorktreeSetup, 'copyFiles' | 'linkNodeModules' | 'linkFolders'>,
    options?: { signal?: AbortSignal },
  ): Promise<void> {
    const signal = options?.signal;
    signal?.throwIfAborted();
    const copyStartedAt = Date.now();
    const request = {
      projectPath: this.projectPath,
      worktreePath,
      entries: setup.copyFiles,
      linkedFolders: linkedFoldersOf(setup),
    };
    const result = (await this.needsCopyWorker(setup.copyFiles))
      ? await worktreeCopyClient.copy(request, signal)
      : await copyEntries(request, signal);
    logCreateStep('copy-files', copyStartedAt, ` (files=${result.copied} unchanged=${result.unchanged} skippedLinks=${result.skippedLinks})`);
    signal?.throwIfAborted();
  }

  /** True when an entry of the list is a folder or a glob, the work `copyWorktreeFiles` keeps off main. */
  private async needsCopyWorker(entries: string[]): Promise<boolean> {
    for (const entry of entries) {
      const file = normalizeEntry(entry);
      if (!file || isClaudePath(file)) continue;
      try {
        if ((await fs.promises.stat(path.join(this.projectPath, file))).isDirectory()) return true;
      } catch {
        // report-ok: no such path, so it is a glob or there is nothing to copy.
        if (hasGlobMagic(file)) return true;
      }
    }
    return false;
  }

  /**
   * The slow half of the setup phase: the user's Post-Worktree Script, run
   * after `prepareWorktreeFiles`. Resolves at once when no script is set.
   */
  async runWorktreeInitScript(
    worktreePath: string,
    setup: WorktreeSetup,
    options?: { onProgress?: (phase: string) => void; signal?: AbortSignal },
  ): Promise<void> {
    options?.signal?.throwIfAborted();

    // The script is the user's own shell text for THIS computer, and its folder is a stand-in here for a
    // worktree on a host. Running it would install dependencies in an empty folder on the wrong machine.
    if (this.remote) return;

    // Run the user's Post-Worktree Script (git.initScript) last, so it sees the
    // copied files and the linked (or deliberately absent) node_modules. A
    // non-zero exit or timeout is FATAL: it rejects the setup, failing the task
    // move / agent spawn, exactly like a failed copyFile above. An abort (a
    // superseding move, a cancelled spawn, shutdown) rejects with an AbortError
    // instead, see the catch below.
    const initScript = setup.initScript?.trim();
    if (initScript) {
      options?.onProgress?.('init-script');
      // npm install can take minutes; re-emit the phase so the card label
      // survives the 120s spawn-progress TTL during a long run. An abort stops
      // it at once: the script's tree takes up to a few seconds to die after
      // one, and a tick then would put "Running setup script..." back over
      // the label of the move that superseded this one.
      const heartbeat = setInterval(() => options?.onProgress?.('init-script'), INIT_SCRIPT_PROGRESS_HEARTBEAT_MS);
      const stopHeartbeat = () => clearInterval(heartbeat);
      options?.signal?.addEventListener('abort', stopHeartbeat, { once: true });
      const scriptStartedAt = Date.now();
      try {
        console.log(`[INIT-SCRIPT] Running post-worktree script in ${worktreePath}: ${initScript}`);
        const { stdout, stderr } = await runInitScript(initScript, worktreePath, {
          timeoutMs: INIT_SCRIPT_TIMEOUT_MS,
          signal: options?.signal,
        });
        const elapsedMs = Date.now() - scriptStartedAt;
        if (stdout.trim()) console.log(`[INIT-SCRIPT] stdout:\n${stdout.trim()}`);
        if (stderr.trim()) console.log(`[INIT-SCRIPT] stderr:\n${stderr.trim()}`);
        console.log(`[INIT-SCRIPT] Post-worktree script completed in ${elapsedMs}ms`);
        logCreateStep('init-script', scriptStartedAt);
      } catch (error) {
        const elapsedMs = Date.now() - scriptStartedAt;
        // An abort is not a failure. Every caller skips its failure handling
        // for an AbortError, and task-move's failure handling queues a stale
        // cleanup behind the per-project git lock. The superseding move's own
        // create job is usually queued there first, so the cleanup used to run
        // after it and delete the worktree it had just made, auto-generated
        // branch included (reproduced twice in /preview). The half-made
        // worktree left here is never recorded, so the next creation at this
        // path clears its directory through `createWorktree`'s stale-directory
        // branch. Its branch survives, so that creation attaches to it, and
        // still reports the base while the branch sits at the start point
        // (`attachesAtStartPoint`).
        if (options?.signal?.aborted) {
          console.log(`[INIT-SCRIPT] Post-worktree script stopped in ${worktreePath} after ${elapsedMs}ms: creation was aborted`);
          throw new DOMException('Worktree creation was aborted during the post-worktree script', 'AbortError');
        }
        console.error(`[INIT-SCRIPT] Post-worktree script failed in ${worktreePath} after ${elapsedMs}ms:`, error);
        const failure = withPathLengthCause(error, worktreePath);
        // A path-length failure is the user's to fix and keeps its own type.
        // Anything else is the script's, typed so a report can name it.
        if (failure instanceof GitUserStateError) throw failure;
        throw new WorktreeSetupScriptError(failure.message, { cause: failure });
      } finally {
        stopHeartbeat();
        options?.signal?.removeEventListener('abort', stopHeartbeat);
      }
    }
  }

  /** True when local branch `branchName` and `startPoint` name the same commit. Never rejects. */
  private async branchTipEquals(branchName: string, startPoint: string): Promise<boolean> {
    try {
      const branchTip = (await this.git.raw(['rev-parse', '--verify', `refs/heads/${branchName}^{commit}`])).trim();
      const startPointTip = (await this.git.raw(['rev-parse', '--verify', `${startPoint}^{commit}`])).trim();
      return branchTip !== '' && branchTip === startPointTip;
    } catch {
      // report-ok: a ref that does not resolve cannot match the start point, and false only
      // withholds the base from the creation's result.
      return false;
    }
  }

  /**
   * Rename the git branch for a task after a title edit.
   * Only renames the branch ref -- the worktree directory stays unchanged.
   * Returns the new branch name on success, null if skipped or failed.
   */
  async renameBranch(
    taskId: string,
    oldBranchName: string,
    newTitle: string,
  ): Promise<string | null> {
    // A branch named the older way, with its base as a folder, comes out in
    // the current form, which also frees it from that folder's ref conflict.
    const newBranchName = computeAutoBranchName(slugify(newTitle) || 'task', taskId.slice(0, 8));

    if (newBranchName === oldBranchName) return null; // slug didn't change

    try {
      await this.git.raw(['branch', '-m', oldBranchName, newBranchName]);
      return newBranchName;
    } catch (error) {
      // A rename that fails leaves the branch under the old title with nothing said. Two
      // refusals are answers and are not reported: the new name is taken, or the old one is
      // gone because the agent renamed its own branch.
      if (!messageMatches(error, BRANCH_RENAME_ANSWERS)) {
        gitWorktreeReporter.report(error, { tags: { stage: 'branch_rename' } });
      }
      console.error('[WORKTREE] Branch rename failed:', error);
      return null;
    }
  }

  /**
   * Remove a worktree directory. Returns false when the directory could not be
   * removed (file handles still held) so the caller leaves `worktree_path` set
   * for the next project-open retry pass.
   *
   * Steps, in order:
   *   1. Clear the worktree's node_modules (junction-safe; never traverses into
   *      a junction's target, so the main repo's node_modules is protected) and
   *      run `git worktree remove --force`, falling back to manual recursive rm.
   *   2. ONLY IF step 1 failed: reap orphaned processes pinning this worktree
   *      (zombie Electron/node left by E2E `_electron.launch()` or `/preview`)
   *      and retry step 1 once.
   *
   * The process reap is LAZY by design: a clean Done-move (no pinning orphan,
   * the overwhelming common case) never runs the OS process scan, so dragging a
   * task to Done pays zero added cost. The scan only fires on the rare delete
   * that a held handle actually blocks, where it is the cheapest way to unstick
   * the directory instead of leaving a husk. It is skipped entirely under
   * `NODE_ENV=test`: E2E owns its own leaked-process sweep (the janitor), and a
   * test's apps are parented by the Playwright worker anyway.
   *
   * `options.timeoutMs` caps each git call. `options.removalProfile` (default
   * `thorough`) tunes the retry budget; `moderate` makes a still-pinned path
   * fail in seconds instead of grinding for minutes while it holds the queue. A
   * false return is not a dead end: the caller logs a partial-delete warning and
   * leaves `worktree_path` set, so the directory is reused as an empty husk on
   * the next `createWorktree` (see `ensureWorktree`) and/or removed by the
   * startup retry pass (`retryFailedDoneCleanups`).
   */
  async removeWorktree(
    worktreePath: string,
    options: WorktreeRemovalOptions,
  ): Promise<boolean> {
    if (this.remote) return this.removeRemoteWorktree(worktreePath, options);
    const { removed } = await this.removeWorktreeInternal(worktreePath, options);
    // One of the two notification points for the whole app, with
    // `moveWorktreeAside` (a Done move's rename). There are seven call sites
    // for worktree removal (Done move, task delete, archive, MCP delete,
    // project close, startup retry, branch-switch cleanup), and they are
    // hand-copied rather than routed through one helper - notifying at each
    // one is how a leak gets shipped, which is exactly what happened to the
    // MCP delete path. Notifying HERE is unmissable by construction.
    if (removed) await notifyWorktreeRemoved(worktreePath);
    return removed;
  }

  /**
   * Remove a worktree on a host, with the same checks and notifications as a local removal: a path that is
   * not a direct child of the project's worktrees folder is refused, a creation still setting one up is
   * left alone, and the listener that clears an agent's per-directory state hears of it once it is gone.
   *
   * True also when the folder on the host is not this task's: it is left there, and the caller drops the
   * task's path as it does after a removal, since a retry would get the same answer.
   */
  private async removeRemoteWorktree(
    worktreePath: string,
    options: Pick<WorktreeRemovalOptions, 'owner' | 'ownCreation'>,
  ): Promise<boolean> {
    assertRemovableWorktreePath(this.projectPath, worktreePath);
    if (!options.ownCreation && isWorktreeCreationInFlight(worktreePath)) {
      console.warn(`[WORKTREE] remove skipped: ${worktreePath} (a creation is still setting it up)`);
      return false;
    }
    if (!options.owner) {
      console.warn(`[WORKTREE] remove skipped: ${worktreePath} is on a host and no task was named as its owner`);
      return false;
    }
    await notifyWorktreeRemoving(worktreePath);
    const removal = await this.remote!.removeWorktree(worktreePath, options.owner);
    if (removal === 'failed') return false;
    await notifyWorktreeRemoved(worktreePath);
    return true;
  }

  /**
   * Take a worktree off its path at once and leave its files to the batched
   * deleter (`removed-worktrees.ts`), which waits while any Post-Worktree
   * Script runs. For a Done move: its in-place delete of a real node_modules
   * ran beside the next task's install and slowed it.
   *
   * Callers wrap it in `withLock` (it prunes git's worktree records) and call
   * `scheduleRemovedWorktreeDeletion` once the task row no longer names the path.
   *
   * Steps, in order: refuse a path a creation still holds; release our own
   * handles under it (`notifyWorktreeRemoving`); rename the directory into
   * `.kangentic/removed-worktrees/`; remove the copy's node_modules LINK
   * (never a real directory) so it holds no link to the root's node_modules;
   * delete the copy's `.git` file so nothing treats it as a worktree; then
   * `git worktree prune`. The path is pinned per task, so a move back out of
   * Done adds the same path on the same branch, and without the prune git
   * refuses it as a missing but registered worktree. A link the copy keeps
   * because its removal failed is still safe: the deleter removes a link as a
   * link and never enters it.
   *
   * Returns true when the path no longer holds a worktree (an already-gone
   * path counts). Returns false when the move was refused or the rename failed,
   * with nothing changed: the caller then removes the worktree in place, as
   * before this existed.
   */
  async moveWorktreeAside(worktreePath: string, options: Pick<WorktreeRemovalOptions, 'owner' | 'timeoutMs' | 'ownCreation'>): Promise<boolean> {
    // A worktree on a host is removed there. Its files are not here to hand to the batched deleter, so the
    // caller schedules no deletion for it (it reads the true this returns as a copy awaiting the deleter,
    // which finds nothing in `removed-worktrees/` for a remote project and has nothing to do).
    if (this.remote) return this.removeRemoteWorktree(worktreePath, options);
    assertRemovableWorktreePath(this.projectPath, worktreePath);
    // `ownCreation`: as for `removeWorktree`, the caller holds the path and is
    // discarding what it made (a spare worktree).
    if (!options?.ownCreation && isWorktreeCreationInFlight(worktreePath)) {
      console.warn(`[WORKTREE] move aside skipped: ${worktreePath} (a creation is still setting it up)`);
      return false;
    }
    await notifyWorktreeRemoving(worktreePath);

    const startedAt = Date.now();
    if (fs.existsSync(worktreePath)) {
      const movedTo = await moveIntoRemovedWorktrees(this.projectPath, worktreePath);
      if (!movedTo) return false;
      await clearMovedWorktreeLinks(movedTo);
      try {
        await fs.promises.unlink(path.join(movedTo, '.git'));
      } catch {
        // report-ok: already gone, or not a file. The deleter takes whatever is left.
      }
      console.log(`[WORKTREE] moved aside: ${worktreePath} -> ${movedTo} in ${Date.now() - startedAt}ms`);
    }

    try {
      await runGitWithTimeout(this.projectPath, ['worktree', 'prune'], options?.timeoutMs ?? GIT_REMOVAL_TIMEOUT_MS);
    } catch (error) {
      // report-ok: the directory is gone either way. The debounced background prune the
      // Done move schedules, or the next removal's own prune, clears the record, and a
      // record still there fails the next worktree add at this path, which throws.
      console.warn(`[WORKTREE] prune after moving ${worktreePath} aside failed (non-fatal): ${(error as Error).message}`);
    }
    await notifyWorktreeRemoved(worktreePath);
    return true;
  }

  private async removeWorktreeInternal(
    worktreePath: string,
    options?: Omit<WorktreeRemovalOptions, 'owner'>,
  ): Promise<WorktreeRemovalOutcome> {
    assertRemovableWorktreePath(this.projectPath, worktreePath);

    // A creation still in flight here (its setup script runs outside the git
    // queue) owns the directory: refuse rather than delete a worktree that is
    // being set up, and never wait, since this runs inside the queue. Every
    // caller already handles a false outcome as "could not remove". The one
    // removal a creation may make while it holds the path is its own
    // stale-directory clear.
    if (!options?.ownCreation && isWorktreeCreationInFlight(worktreePath)) {
      console.warn(`[WORKTREE] remove skipped: ${worktreePath} (a creation is still setting it up)`);
      return { removed: false, timedOut: false, holders: [] };
    }

    // Release our own OS handles under this path first. Deliberately ahead of
    // the existsSync bail: a path that is ALREADY gone is exactly the case
    // where a watcher left armed on it is spinning right now, so that is the
    // one call we least want to skip. Bounded, because it is also ahead of
    // every log line below.
    await notifyWorktreeRemoving(worktreePath);

    if (!fs.existsSync(worktreePath)) return { removed: true, timedOut: false, holders: [] };

    const timeoutMs = options?.timeoutMs ?? GIT_REMOVAL_TIMEOUT_MS;
    const profile = options?.removalProfile ?? 'thorough';
    const removeStartedAt = Date.now();
    console.log(`[WORKTREE] remove start: ${worktreePath} (profile=${profile})`);

    // Happy path: clear node_modules + git remove (manual-rm fallback). No
    // process scan, so a clean Done-move pays nothing for the reap machinery.
    const first = await this.tryGitRemoval(
      worktreePath,
      profile,
      timeoutMs,
      removalDeadlineFor(profile, THOROUGH_REMOVAL_BUDGET_MS),
    );
    if (first.removed) {
      console.log(`[WORKTREE] remove finished: ${worktreePath} removed=true total=${Date.now() - removeStartedAt}ms`);
      return { removed: true, timedOut: false, holders: [] };
    }
    let timedOut = first.timedOut;
    let lastAttempt = first;

    // Removal failed: a process is holding the directory. The usual culprit is
    // an orphaned app-under-test (zombie Electron/node from E2E or /preview)
    // pinning node_modules. Reap any such process SCOPED TO THIS WORKTREE, then
    // retry once. This is the ONLY place the scan runs, so it never taxes a
    // clean move. Skipped in tests (the E2E janitor owns leaked-process sweeps).
    let reapedAny = false;
    if (process.env.NODE_ENV !== 'test') {
      const reapStartedAt = Date.now();
      const reaped = await reapProcessesForWorktree({
        worktreePath,
        scanTimeoutMs: REAP_SCAN_TIMEOUT_MS[profile],
        failureReporter: gitWorktreeReporter,
      });
      console.log(`[WORKTREE] remove step=reap done in ${Date.now() - reapStartedAt}ms (killed=${reaped.length})`);
      reapedAny = reaped.length > 0;
      if (reapedAny) {
        // The holder is dead, so this should be immediate. A short budget, not
        // a second full one: if it is still stuck, more grinding will not help.
        const second = await this.tryGitRemoval(
          worktreePath,
          profile,
          timeoutMs,
          removalDeadlineFor(profile, POST_REAP_REMOVAL_BUDGET_MS),
        );
        if (second.removed) {
          console.log(`[WORKTREE] remove finished: ${worktreePath} removed=true total=${Date.now() - removeStartedAt}ms`);
          return { removed: true, timedOut: false, holders: [] };
        }
        timedOut = timedOut || second.timedOut;
        lastAttempt = second;
      }
    }

    // Still pinned (nothing to reap, or the pin is AV / an editor / something we
    // do not own). Name whoever we can see holding it: it is the only chance to
    // turn "could not be removed" into something the user can act on. After a
    // reap that ended nothing the reap's 5s scan answers it for free; after one
    // that ended a process the cache is dropped and this scans again, so a
    // process the reap ended is never named.
    const holders = process.env.NODE_ENV === 'test'
      ? []
      : await describeWorktreeHolders(worktreePath, REAP_SCAN_TIMEOUT_MS[profile]);

    // Best-effort prune so git's metadata is consistent; leave the husk for the
    // husk-reuse + startup-retry net.
    try {
      await runGitWithTimeout(this.projectPath, ['worktree', 'prune'], timeoutMs);
    } catch {
      // report-ok: the removal already failed, and reportWorktreeRemovalFailure below
      // reports it. A record this prune leaves is cleared by the next removal's prune.
    }
    // warn, not log: on a production build this is the only line that records
    // the failure at all (see GIT_QUEUE_SLOW_WARN_MS for the same reasoning).
    console.warn(
      `[WORKTREE] remove finished: ${worktreePath} removed=false timedOut=${timedOut} `
      + `total=${Date.now() - removeStartedAt}ms${formatHolderLog(holders)}`,
    );
    reportWorktreeRemovalFailure({
      profile,
      timedOut,
      holders: holders.length > 0,
      holderTree: holderTreeOf(holders),
      reapedAny,
      attempt: lastAttempt,
      caller: options?.caller ?? 'other',
      reapLeftRunning: options?.reapLeftRunning === true,
      stayedForMs: options?.stayedForMs,
    });
    return { removed: false, timedOut, holders };
  }

  /**
   * One removal attempt: clear node_modules (junction-safe, bounded by profile),
   * `git worktree remove --force`, then a manual recursive rm + prune fallback.
   * Returns true on success, false if the directory could not be removed. Touches
   * NO process scanning, so it is safe to call on the happy path and to retry.
   */
  private async tryGitRemoval(
    worktreePath: string,
    profile: WorktreeRemovalProfile,
    timeoutMs: number,
    deadline?: number,
  ): Promise<GitRemovalAttempt> {
    // A link left in place would take `git worktree remove` into its target:
    // measured on Windows, it deleted what a junction pointed at.
    if (!(await clearLinksAndNodeModules(worktreePath, profile, deadline))) {
      console.warn(`[WORKTREE] remove refused: a linked folder in ${worktreePath} would not come out`);
      return { removed: false, timedOut: false, refused: true };
    }

    const gitStartedAt = Date.now();
    try {
      await runGitWithTimeout(
        this.projectPath,
        ['worktree', 'remove', worktreePath, '--force'],
        gitTimeoutWithin(timeoutMs, deadline),
      );
      return { removed: true, timedOut: false };
    } catch (error) {
      // report-ok: git refuses or times out on a held or unregistered folder, and the manual
      // removal below takes over. Its failure is returned, and removeWorktreeInternal
      // reports it through reportWorktreeRemovalFailure.
      console.log(`[WORKTREE] remove step=git-remove failed in ${Date.now() - gitStartedAt}ms, falling back to manual removal: ${(error as Error).message}`);
    }

    // Stat-first recursive removal with exponential backoff (per profile).
    // Windows NTFS transient locks (EBUSY, ENOTEMPTY, EPERM) on .git/objects/pack/*
    // and lingering child-process handles need longer than the old 2s window.
    // Also handles EISDIR explicitly (dirent race where a child flips from
    // file to directory mid-walk), which Node's recursive rm can surface on
    // nested node_modules left by sub-package npm installs.
    const manualStartedAt = Date.now();
    try {
      await removeWithRetry(worktreePath, removalOptionsFor(profile, deadline));
    } catch (error) {
      // report-ok: the failure is returned as this attempt's outcome, and
      // removeWorktreeInternal reports it through reportWorktreeRemovalFailure.
      const timedOut = isRemovalTimeoutError(error);
      if (timedOut) {
        console.warn(
          `[WORKTREE] remove step=manual-rm timed out after ${Date.now() - manualStartedAt}ms `
          + `(budget ${(error as WorktreeRemovalTimeoutError).budgetMs}ms): ${worktreePath}`,
        );
      }
      // A timeout carries the last errno failure as its cause, and that is the
      // diagnostic worth printing; the timeout itself only says we stopped.
      const diagnosticError = (timedOut ? (error as Error).cause ?? error : error) as NodeJS.ErrnoException;
      console.warn(
        `[WorktreeManager] Could not remove worktree after retries: ${worktreePath} `
        + `(code=${diagnosticError.code ?? 'unknown'} errno=${diagnosticError.errno ?? '?'} `
        + `syscall=${diagnosticError.syscall ?? '?'} path=${diagnosticError.path ?? '?'}): ${diagnosticError.message}`
      );
      return {
        removed: false,
        timedOut,
        errno: typeof diagnosticError.code === 'string' ? diagnosticError.code : undefined,
        syscall: removalSyscallOf(diagnosticError.syscall),
        pathClass: removalPathClassOf(worktreePath, diagnosticError.path),
        blockedBy: await removalBlockOf(diagnosticError),
      };
    }
    // The folder is gone, which is what a removal is. The prune only tidies git's records, so its
    // failure is its own outcome: sharing the `try` above, it read as a folder that would not
    // come out (Sentry DESKTOP-8R).
    try {
      await runGitWithTimeout(this.projectPath, ['worktree', 'prune'], gitTimeoutWithin(timeoutMs, deadline));
    } catch (error) {
      // report-ok: a registration left behind is cleared by the next prune, or by
      // `clearStaleRegistration` when a task comes back to this path.
      console.warn(`[WORKTREE] prune after removing ${worktreePath} failed: ${(error as Error).message}`);
    }
    console.log(`[WORKTREE] remove step=manual-rm done in ${Date.now() - manualStartedAt}ms`);
    return { removed: true, timedOut: false };
  }

  async removeBranch(branchName: string): Promise<void> {
    try {
      await runGitWithTimeout(this.projectPath, ['branch', '-D', branchName], GIT_REMOVAL_TIMEOUT_MS);
    } catch (error) {
      // Two refusals are answers and are not reported: the branch may not exist, or a
      // worktree whose removal failed (and reported itself) still has it out. Nor is a Mac
      // whose Xcode license is not accepted, where git runs nothing: this runner's error
      // carries no `gitCause`, so the reporter cannot skip it. Anything else, a git that hung
      // and was killed included, leaves a dead branch behind each task.
      if (!isXcodeLicenseRefusal(error) && !messageMatches(error, BRANCH_REMOVE_ANSWERS)) {
        gitWorktreeReporter.report(error, { tags: { stage: 'branch_remove' } });
      }
    }
  }

  /**
   * Delete a branch only when every commit on it is also on another branch, a tag or a remote. False when it
   * stays: it holds commits nothing else has, it does not exist, or git could not say.
   */
  async removeBranchIfNothingLost(branchName: string): Promise<boolean> {
    try {
      const { stdout } = await runGitWithTimeout(
        this.projectPath,
        ['rev-list', '--count', `refs/heads/${branchName}`, '--not', `--exclude=${branchName}`, '--branches', '--tags', '--remotes'],
        GIT_REMOVAL_TIMEOUT_MS,
      );
      if (stdout.trim() !== '0') return false;
    } catch {
      // report-ok: git fails here for a branch that does not exist, which is the usual answer when the creation
      // never reached it. Any other failure keeps the branch, and the next creation attaches to it.
      return false;
    }
    await this.removeBranch(branchName);
    return true;
  }

  /**
   * The base picker's list: origin's branches newest first, then the local
   * branches origin does not have, newest first and marked `local`. A local
   * branch shaped like a task's own (`hasAutoBranchShape`) is left out: every
   * task leaves one, and they would bury the rest. Any of them can still be
   * typed into the picker.
   */
  async listBranchChoices(): Promise<GitBranchChoice[]> {
    // `lstrip=2`, not `short`: a short name is disambiguated, so a branch that
    // shares its name with a tag would list as `heads/<name>`.
    const [remote, localRaw] = await Promise.all([
      this.listRemoteBranches(),
      this.git.raw(['for-each-ref', '--sort=-committerdate', '--format=%(refname:lstrip=2)', 'refs/heads/'])
        // report-ok: with no local list the base picker shows origin's branches alone, and
        // any branch can still be typed into it.
        .catch(() => ''),
    ]);
    const remoteNames = new Set(remote);
    const localOnly = localRaw.split('\n')
      .map((line) => line.trim())
      .filter((name) => name && !remoteNames.has(name) && !hasAutoBranchShape(name));
    return [
      ...remote.map((name) => ({ name, local: false })),
      ...localOnly.map((name) => ({ name, local: true })),
    ];
  }

  /**
   * List remote branches sorted by most recent commit first.
   * Fetches from origin first (fails silently if offline).
   */
  async listRemoteBranches(): Promise<string[]> {
    // --no-auto-gc: the branch picker waits on this, and on Windows a due gc
    // would run inside the fetch (see fetchIfStale).
    try {
      await this.git.raw(['fetch', '--prune', '--no-auto-gc']);
    } catch {
      // report-ok: offline or no remote, and the list below comes from the refs already fetched.
    }
    // %(refname:short) shortens origin/HEAD to bare "origin" -- filter by
    // requiring the origin/ prefix before stripping it, which excludes both
    // the HEAD symref and any non-origin remotes.
    const raw = await this.git.raw(['branch', '-r', '--sort=-committerdate', '--format=%(refname:short)']);
    const seen = new Set<string>();
    return raw.split('\n')
      .map(l => l.trim())
      .filter(l => l.startsWith('origin/') && !l.endsWith('/HEAD'))
      .map(l => l.slice('origin/'.length))
      .filter(l => {
        if (!l || seen.has(l)) return false;
        seen.add(l);
        return true;
      });
  }

  /**
   * Checkout a branch in the main repo for non-worktree tasks.
   * Throws if the working tree is dirty or the branch doesn't exist.
   *
   * The dirty check runs even when the branch is ALREADY current, so the
   * postcondition is uniform: every successful return means "on this branch,
   * with no uncommitted tracked changes". It previously returned early on a
   * same-branch call, which is the common case (a repeat move of a task already
   * on its branch), so callers were reading a guarantee the function had not
   * established.
   *
   * Untracked and ignored files are deliberately not counted. `git checkout`
   * preserves them, so rejecting them would block every project with a
   * `node_modules` or a `build/` directory.
   */
  async checkoutBranch(branchName: string): Promise<void> {
    // HEAD is read before the dirty check only so the message can tell the truth.
    // The check itself still runs in both cases, which is the uniform
    // postcondition described above.
    const currentBranch = (await this.git.revparse(['--abbrev-ref', 'HEAD'])).trim();
    const status = await this.git.status();
    const trackedChanges = status.files.filter(
      file => file.index !== '?' && file.working_dir !== '?',
    );
    if (trackedChanges.length > 0) {
      throw new GitUserStateError(
        currentBranch === branchName
          ? `Cannot start work on '${branchName}': the main repo has uncommitted changes. `
            + 'Commit or stash them, or enable worktree mode for this task.'
          : `Cannot switch to branch '${branchName}': you have uncommitted changes. `
            + 'Commit or stash your changes, or enable worktree mode for this task.',
      );
    }

    if (currentBranch === branchName) return;

    await checkOutRef(this.git, { directory: this.projectPath, ref: branchName, mustBeClean: true });
  }

  async pruneWorktrees(): Promise<void> {
    await runGitWithTimeout(this.projectPath, ['worktree', 'prune'], GIT_REMOVAL_TIMEOUT_MS);
  }

  /**
   * Schedule a background prune for this project. Debounced per-project
   * (at most once per 10 minutes). Acquires the git lock to avoid
   * contention with concurrent worktree operations. Never throws.
   */
  static scheduleBackgroundPrune(projectPath: string): void {
    const key = process.platform === 'win32' ? projectPath.toLowerCase() : projectPath;
    const lastPrune = backgroundPruneTimestamps.get(key);
    if (lastPrune && Date.now() - lastPrune < BACKGROUND_PRUNE_COOLDOWN_MS) return;
    backgroundPruneTimestamps.set(key, Date.now());

    WorktreeManager.withGitLock(projectPath, async () => {
      // Bounded git call (matches pruneWorktrees): an unbounded simple-git
      // prune that hangs on a held .git lock would set queue.running and never
      // release, wedging every later op (incl. user spawns) on this project.
      await runGitWithTimeout(projectPath, ['worktree', 'prune'], GIT_REMOVAL_TIMEOUT_MS);
      console.log(`[WORKTREE] Background prune completed for ${projectPath}`);
    }, { priority: GitQueuePriority.BACKGROUND, label: 'background-prune' }).catch((error) => {
      // report-ok: the queue was cleared by a project close, or the prune timed out on a held
      // .git lock. The next removal's own prune clears the record, and a record still there
      // fails only a later worktree add at that path, which throws.
      console.warn(`[WORKTREE] Background prune failed (non-fatal): ${(error as Error).message}`);
    });
  }

  async listWorktrees(): Promise<string[]> {
    return parseWorktreePorcelain(await this.git.raw(['worktree', 'list', '--porcelain'])).map((worktree) => worktree.path);
  }

  /**
   * The worktree path holding `branchName`, or null when no worktree has it
   * checked out.
   *
   * Git allows a branch in only ONE working tree at a time, so this answers
   * "will `git worktree add` refuse this branch?" BEFORE anything is created.
   * The main checkout is always the first record `git worktree list` prints, so
   * a branch the user simply has checked out counts as held.
   *
   * Deliberately does NOT prune first. A stale registration makes `git worktree
   * add` fail with the same "already used by worktree" error until it is
   * pruned, so reporting it matches git's real behaviour - and naming the path
   * is what tells the caller which stale entry to clear.
   */
  async findWorktreeHoldingBranch(branchName: string): Promise<string | null> {
    const porcelain = await this.git.raw(['worktree', 'list', '--porcelain']);
    return parseWorktreeBranches(porcelain).get(branchName) ?? null;
  }
}

/**
 * Map each branch checked out in one of this repository's worktrees to the path
 * holding it, from `git worktree list --porcelain` output. A detached or bare
 * worktree has no entry. Exported for direct unit testing, since a branch paired
 * with another record's path is silent when wrong.
 */
export function parseWorktreeBranches(porcelain: string): Map<string, string> {
  const branchToWorktreePath = new Map<string, string>();
  for (const worktree of parseWorktreePorcelain(porcelain)) {
    if (worktree.branch) branchToWorktreePath.set(worktree.branch, worktree.path);
  }
  return branchToWorktreePath;
}

/**
 * Clear a worktree's node_modules ahead of removal (junction-safe). Pure
 * filesystem work - it touches NO `.git` state, so a caller may run it OUTSIDE
 * `WorktreeManager.withLock` to keep the slow node_modules removal (irreducibly
 * multi-second under antivirus on a real install) off the per-project git queue.
 * Same-path races are excluded by the per-task `withTaskLock` the removal callers
 * (`deleteTaskWorktree`, `cleanupTaskResources`) already hold.
 *
 * Does NOT scan or kill processes: the orphaned-pinner reap is deferred to
 * `removeWorktree`'s failure path so a clean Done-move (the common case) pays no
 * process-scan cost. Idempotent (node_modules removal no-ops on ENOENT), so it
 * is correct to call this before the lock AND have `removeWorktree` clear
 * node_modules again inside each removal attempt. Never throws
 * (removeNodeModulesPath swallows its own errors). The junction guards in
 * `clearWorktreeLinks` and `removeNodeModulesPath` are load-bearing.
 *
 * Waits first for a creation still in flight at this path
 * (`worktree-creation-registry.ts`): its setup script runs outside the git queue
 * and may still be writing here. A move aborts its task's creation before it
 * cleans up, so that wait is as long as the script's process tree takes to die.
 * A script running after its worktree was recorded (the background mode, where
 * the agent was not held for it) has no move left to abort it, so it is stopped
 * here first, and the wait is again only for its tree to die.
 */
export async function prepareWorktreeForRemoval(
  worktreePath: string,
  profile: WorktreeRemovalProfile,
  deadline?: number,
): Promise<void> {
  const waitStartedAt = Date.now();
  if (abortWorktreeSetup(worktreePath)) {
    console.log(`[WORKTREE] remove step=setup-stop: stopped the setup script still running in ${worktreePath}`);
  }
  if (await waitForWorktreeCreation(worktreePath)) {
    console.log(`[WORKTREE] remove step=creation-wait done in ${Date.now() - waitStartedAt}ms: ${worktreePath}`);
  }
  await clearLinksAndNodeModules(worktreePath, profile, deadline);
}

/**
 * The links-and-node_modules step of a removal, without
 * `prepareWorktreeForRemoval`'s wait. Returns false when a link would not come
 * out, so the worktree must not be deleted recursively.
 */
async function clearLinksAndNodeModules(
  worktreePath: string,
  profile: WorktreeRemovalProfile,
  deadline?: number,
): Promise<boolean> {
  if (!fs.existsSync(worktreePath)) return true;

  const nodeModulesStartedAt = Date.now();
  const cleared = await clearWorktreeLinks(worktreePath, {
    removeOptions: removalOptionsFor(profile, nodeModulesDeadline(deadline)),
  });
  console.log(`[WORKTREE] remove step=node-modules done in ${Date.now() - nodeModulesStartedAt}ms`);
  return cleared;
}

/**
 * Clear the node_modules of a stale directory a creation is about to replace,
 * OUTSIDE the git queue. `createWorktree` clears a leftover directory at its
 * path inside the queue, and a real node_modules there (an install an aborted
 * creation left behind) took 15.8 s in one measured create job, holding every
 * other git operation in the project for that long. Clearing it first leaves
 * the in-queue removal only the checkout to delete.
 *
 * Runs only when a directory is at the path and `ensureWorktree`'s
 * synchronous guards (`worktreeSkipBeforeBase`) would let it go on. A repo with
 * no commits or an unresolvable base still gets here, since those checks need
 * git; the node_modules it clears is one the next creation would clear anyway.
 * The caller holds the path in the creation registry, so this never waits on
 * it (it does not go through `prepareWorktreeForRemoval`, which would wait on
 * its own creation). Its budget is NODE_MODULES_REMOVAL_BUDGET_MS, the
 * in-queue step's cap: a superseding move and a Done move's removal both wait
 * on the registry hold this runs inside. Reports the `creating-worktree` phase
 * before it starts. Returns whether it found a stale directory. A folder marked as
 * another task's is not stale: it stays whole, and `createWorktree` refuses it.
 * Never throws.
 */
export async function prepareStaleWorktreeForCreation(
  task: { id: string; display_id: number; worktree_path: string | null; worktree_folder?: string | null; use_worktree?: number | null },
  projectPath: string,
  gitConfig: { worktreesEnabled: boolean },
  onProgress?: (phase: string) => void,
): Promise<boolean> {
  if (worktreeSkipBeforeBase(task, projectPath, gitConfig.worktreesEnabled)) return false;
  const worktreePath = taskWorktreePathFor(task, projectPath);
  if (!fs.existsSync(worktreePath)) return false;
  if (await isMarkedForAnotherTask(worktreePath, task.id)) return false;

  onProgress?.('creating-worktree');
  const nodeModulesStartedAt = Date.now();
  await clearWorktreeLinks(worktreePath, {
    removeOptions: removalOptionsFor('thorough', removalDeadlineFor('thorough', NODE_MODULES_REMOVAL_BUDGET_MS)),
  });
  logCreateStep('stale-node-modules', nodeModulesStartedAt);
  return true;
}

// ---------------------------------------------------------------------------
// Worktree-removed listener
// ---------------------------------------------------------------------------

/**
 * Notified once per successful worktree removal, from the two chokepoints in
 * `WorktreeManager`: `removeWorktree`, and `moveWorktreeAside` for a Done move.
 *
 * The contract is "this path no longer holds a worktree", NOT "a live worktree
 * was just deleted": removal succeeds trivially for a path that was already
 * gone, and the startup retry pass fires it for exactly that case. A listener
 * must therefore be idempotent and safe on an absent directory. It is also not
 * called for the husk clear inside `createWorktree`, where the path is about to
 * be reused.
 *
 * Registered by the main process at startup rather than imported here, so this
 * low-level git module keeps its dependency direction: it must not reach into
 * the agent registry (and the resulting import cycle) just to announce that a
 * directory is gone.
 *
 * The consumer is per-directory state an agent CLI keeps in a GLOBAL config
 * file, which nothing else would ever clean up. Codex is the motivating case:
 * its directory trust lives in `~/.codex/config.toml` keyed by path, and
 * Kangentic writes one entry per task worktree, so it would otherwise leave one
 * dead entry behind per task, forever.
 */
type WorktreeRemovedListener = (worktreePath: string) => Promise<void>;

let worktreeRemovedListener: WorktreeRemovedListener | null = null;

export function setWorktreeRemovedListener(listener: WorktreeRemovedListener | null): void {
  worktreeRemovedListener = listener;
}

async function notifyWorktreeRemoved(worktreePath: string): Promise<void> {
  if (!worktreeRemovedListener) return;
  try {
    await worktreeRemovedListener(worktreePath);
  } catch (error) {
    // Best-effort: the worktree is already gone, and a failure here only
    // leaves a stale entry behind. It must never fail the removal, so it is
    // reported: an agent CLI's per-directory entries would pile up unseen.
    gitWorktreeReporter.report(error, { tags: { stage: 'removed_listener' } });
    console.warn('[WORKTREE] worktree-removed listener failed (non-fatal):', error);
  }
}

/**
 * Notified BEFORE any removal attempt, from `removeWorktreeInternal`.
 *
 * The contract is "drop any OS handle you hold under this path, I am about to
 * delete it", which is why it is deliberately paired with the *internal*
 * method rather than the public one: unlike the removed-listener above, it is
 * also correct for the husk clear inside `createWorktree`, whose own failure
 * path blames "a process holding it" for the husks it leaves behind. We are one
 * of those holders.
 *
 * Two concrete consumers, both measured:
 *  - `DiffWatcher` keeps a RECURSIVE `fs.watch` on the worktree root plus two
 *    on `<mainRepo>/.git/worktrees/<name>`, which `git worktree remove --force`
 *    also deletes. On Windows a directory watch whose target is deleted emits
 *    `rename` at ~150k events/sec forever, with no `error` event, stopping only
 *    on close(). Nothing released those handles on removal; only project
 *    relocation ever called `releaseUnder`.
 *  - An open handle inside the tree is what the retry, process-reap and husk
 *    machinery below exists to fight.
 *
 * Registered by the main process at startup for the same dependency-direction
 * reason as the removed-listener: this module must not reach up into the IPC
 * context or the mobile bridge to find their watchers.
 */
type WorktreeRemovingListener = (worktreePath: string) => Promise<void>;

let worktreeRemovingListener: WorktreeRemovingListener | null = null;

export function setWorktreeRemovingListener(listener: WorktreeRemovingListener | null): void {
  worktreeRemovingListener = listener;
}

async function notifyWorktreeRemoving(worktreePath: string): Promise<void> {
  if (!worktreeRemovingListener) return;
  try {
    // Bounded because this await sits ahead of the `remove start:` log and
    // every other `[WORKTREE]` line: a listener that hangs here produces no
    // diagnostic output at all, which is the exact failure mode the removal
    // budget below exists to end.
    await withTimeout(
      worktreeRemovingListener(worktreePath),
      REMOVING_LISTENER_TIMEOUT_MS,
      'worktree-removing listener',
    );
  } catch (error) {
    // Best-effort: failing to release a handle must never block the removal.
    // The worst case is the pre-existing behaviour: our own watch still holds
    // the folder, the removal fails on it, and nothing says why. So it is reported.
    gitWorktreeReporter.report(error, { tags: { stage: 'removing_listener' } });
    console.warn('[WORKTREE] worktree-removing listener failed (non-fatal):', error);
  }
}
