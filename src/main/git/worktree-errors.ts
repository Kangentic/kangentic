/**
 * What a git step can fail with before an agent starts, typed at the throw site
 * so a launch report can tell a bug from the state of someone's repository
 * without reading text that holds their branch names.
 */

import { UserConfigurationError } from '../../shared/error-reporting/user-configuration-error';
import { GIT_INVALID_PATH, GIT_NO_SPACE, GIT_NOT_A_REPOSITORY, GIT_PERMISSION_DENIED, GIT_REF_LOCK, GIT_SMUDGE_FILTER, GIT_XCODE_LICENSE } from './git-command-error';

/**
 * What a start or a git read tells the user when the project's own folder is
 * gone. Kept in one place so the move's toast and the Changes view say the same.
 */
export const PROJECT_FOLDER_MISSING_MESSAGE = 'The project folder is missing. It was moved, deleted, or is on a drive that is not connected.';

/**
 * A start refused because the project's folder is gone: moved, deleted, or on a
 * drive that is not connected. The user's environment, not a defect, so it stays
 * out of Sentry and counts as `project_folder_missing` (Sentry DESKTOP-4N, which
 * read it as `worktree_other`). A missing WORKTREE is not this: the agent's own
 * start reports that (`AgentCwdMissingError`), since the folder can be our leak.
 */
export class ProjectFolderMissingError extends UserConfigurationError {
  constructor(options?: ErrorOptions) {
    super(PROJECT_FOLDER_MISSING_MESSAGE);
    this.name = 'ProjectFolderMissingError';
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

/** The stat failures that mean the folder is not there. Any other (EACCES) is not "moved, deleted, or unplugged". */
const FOLDER_GONE_CODES: ReadonlySet<string> = new Set(['ENOENT', 'ENOTDIR']);

/** True when a failed stat's code says the folder is not there: ENOENT or ENOTDIR, never EACCES or EIO. */
export function isFolderGoneCode(code: string | undefined): boolean {
  return code !== undefined && FOLDER_GONE_CODES.has(code);
}

/**
 * True for `gitAt`'s `GitDirectoryMissingError` when the folder it read is not
 * there: its stat failed ENOENT or ENOTDIR, or found no directory (no cause). An
 * EACCES or any other code is false, so that error still reports. Matched by
 * name: tests replace the git client with partial mocks. The one test of "gone"
 * that a start and a git read share, so the two cannot disagree on a folder.
 */
export function isFolderGoneError(error: unknown): boolean {
  if (!(error instanceof Error) || error.name !== 'GitDirectoryMissingError') return false;
  const statCode = (error.cause as NodeJS.ErrnoException | undefined)?.code;
  return statCode === undefined || FOLDER_GONE_CODES.has(statCode);
}

/**
 * The error to throw for a git client the project folder could not give: `gitAt`'s
 * `GitDirectoryMissingError` becomes `ProjectFolderMissingError` when the folder is
 * not there (`isFolderGoneError`). Anything else comes back as it was, an EACCES
 * included, so it still reports. The caller passes a project on an SSH host
 * through unchanged, since its folder here is a stand-in (`ssh-remote.md`: only
 * the host proves a path absent).
 */
export function projectFolderMissingOr(error: unknown): unknown {
  return isFolderGoneError(error) ? new ProjectFolderMissingError({ cause: error }) : error;
}

/**
 * A git step refused because of the repository's own state: the user's to
 * resolve, and nothing a release can fix, so it stays out of Sentry
 * (`user-configuration-error.ts`). The message is unchanged. It reads as it did.
 */
export class GitUserStateError extends UserConfigurationError {
  constructor(message: string, options?: ErrorOptions) {
    super(message);
    this.name = 'GitUserStateError';
    if (options?.cause !== undefined) this.cause = options.cause;
  }
}

/**
 * An entry of the copy list is over the fixed limit. The folder is the user's
 * and so is the setting, so it fails the start and stays out of Sentry.
 */
export class WorktreeCopyLimitError extends UserConfigurationError {
  constructor(message: string) {
    super(message);
    this.name = 'WorktreeCopyLimitError';
  }
}

/**
 * A worktree's folder could not be cleared. Usually something outside Kangentic
 * holds it, but it can be a process of ours, so this one is reported.
 */
export class StaleWorktreeDirectoryError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'StaleWorktreeDirectoryError';
  }
}

/**
 * A worktree's Post-Worktree Script failed. Typed at the throw so a launch report
 * can tell it from a git refusal: both leave only "a child exited with code 1"
 * behind, and the script's output is the user's, so it never leaves either.
 */
export class WorktreeSetupScriptError extends Error {
  /** A spawn's errno (an `ENOENT` shell), so the launch report's `errno` tag survives the wrap. */
  readonly code?: string | number;
  /**
   * How the script ended, from `spawnWithAbort`'s fields (`SpawnExitFields`): its
   * exit code, the signal that ended it, or that the timeout stopped it. Sentry
   * DESKTOP-3D carried none of these and could not tell which.
   */
  readonly exitCode?: number;
  readonly signal?: string;
  readonly timedOut?: boolean;
  /** The script ran and exited non-zero by itself. `isExpectedFailure` reads this by shape. */
  readonly plainExit: boolean;

  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'WorktreeSetupScriptError';
    const cause = options?.cause as { code?: unknown; exitCode?: unknown; signal?: unknown; timedOut?: unknown } | null | undefined;
    const causeCode = cause?.code;
    if (typeof causeCode === 'string' || typeof causeCode === 'number') this.code = causeCode;
    if (typeof cause?.exitCode === 'number') this.exitCode = cause.exitCode;
    if (typeof cause?.signal === 'string') this.signal = cause.signal;
    if (typeof cause?.timedOut === 'boolean') this.timedOut = cause.timedOut;
    this.plainExit = isChosenExitCode(this.exitCode)
      && this.signal === undefined && this.timedOut !== true && typeof this.code !== 'string';
  }
}

/**
 * True for an exit code a script can choose for itself. Not a negative one, which is
 * libuv's errno for a child it could not start, and not an NTSTATUS error (0xC0000000
 * to 0xCFFFFFFF): Windows has no signals, so that range is how it says a process was
 * ended by a closed console (0xC000013A) or never initialised (0xC0000142). `exit -1`
 * reads as 0xFFFFFFFF there, which is the script's own.
 */
function isChosenExitCode(exitCode: number | undefined): boolean {
  if (exitCode === undefined || !Number.isInteger(exitCode) || exitCode <= 0) return false;
  return exitCode < 0xC0000000 || exitCode > 0xCFFFFFFF;
}

function isPlainSetupScriptExitClass(error: unknown): boolean {
  return error instanceof WorktreeSetupScriptError && error.plainExit;
}

/**
 * True for a Post-Worktree Script that ran and exited non-zero by itself, or for a
 * wrapper of one (one level of `cause`, as `wrapWorktreeSetupError` wraps). The
 * script is the user's and the card shows what it printed, so that is not a defect
 * (Sentry DESKTOP-3D). A signal, the timeout, a Windows status that ended it and a
 * shell that never started are not here, since each can be Kangentic's.
 */
export function isPlainSetupScriptExit(error: unknown): boolean {
  if (isPlainSetupScriptExitClass(error)) return true;
  return isPlainSetupScriptExitClass((error as { cause?: unknown } | null | undefined)?.cause);
}

/** git's words when the branch sits in another worktree. */
const BRANCH_IN_ANOTHER_WORKTREE = /is already (?:checked out|used by worktree) at\b/i;

/**
 * git's own words for the one refusal that is the repository's state: the branch
 * sits in another worktree. A branch or folder that already exists is not here.
 * The worktree folder is Kangentic's own, so one left behind is likely our
 * leftover, and a branch we were about to create means our check was wrong.
 */
const REPOSITORY_STATE_REFUSALS: readonly RegExp[] = [
  BRANCH_IN_ANOTHER_WORKTREE,
];

/** True for a `git worktree add` failure that is the repository's own state. */
export function isRepositoryStateRefusal(message: string): boolean {
  return REPOSITORY_STATE_REFUSALS.some((refusal) => refusal.test(message));
}

/** The fixed cause a launch report sends for a failed worktree step. */
export type WorktreeFailureCause =
  | 'project_folder_missing'
  | 'stale_directory'
  | 'worktree_setup_script'
  | 'worktree_smudge_filter'
  | 'worktree_invalid_path'
  | 'worktree_branch_checked_out'
  | 'worktree_branch_exists'
  | 'worktree_path_registered'
  /** The folder is gone and somebody locked its worktree (`git worktree lock`), so no prune clears it. */
  | 'worktree_path_locked'
  | 'worktree_path_exists'
  | 'worktree_invalid_reference'
  | 'worktree_invalid_branch_name'
  | 'worktree_ref_lock'
  | 'worktree_not_a_repository'
  | 'worktree_xcode_license'
  | 'worktree_permission'
  | 'worktree_no_space'
  | 'worktree_other';

/**
 * git's `fatal:` lines for each refusal, in the order they are tried. Each was
 * read off real git (`tests/unit/worktree-failure-cause-real-git.test.ts`
 * produces it), except two. `worktree_no_space` is the OS's ENOSPC text git
 * passes on, since no test can fill a disk. `worktree_xcode_license` is Apple's
 * text (`GIT_REFUSALS` says where it is from). Order matters where one line holds
 * another's words. A ref lock's line also says `Unable to create '...lock': File
 * exists`, and a missing worktree's says `already registered`, so both come
 * before the bare `already exists`. A smudge filter prints to the same stderr as git
 * and can say any of these, so git's own line for it is tried first.
 *
 * The phrases are git's English. A git that prints another language matches
 * none of them and sends `worktree_other`, so the report loses detail and
 * never misnames a cause. The tests pin `LC_ALL=C` for that reason.
 *
 * The seven that any git command can hit are `git-command-error.ts`'s, which
 * names them for every other report.
 */
const WORKTREE_REFUSALS: ReadonlyArray<readonly [WorktreeFailureCause, RegExp]> = [
  ['worktree_smudge_filter', GIT_SMUDGE_FILTER],
  ['worktree_invalid_path', GIT_INVALID_PATH],
  ['worktree_branch_checked_out', BRANCH_IN_ANOTHER_WORKTREE],
  ['worktree_ref_lock', GIT_REF_LOCK],
  ['worktree_path_registered', /is a missing but already registered worktree/],
  ['worktree_path_locked', /is a missing but locked worktree/],
  ['worktree_branch_exists', /^fatal: a branch named '.*' already exists/m],
  ['worktree_path_exists', /^fatal: '.*' already exists/m],
  ['worktree_invalid_reference', /^fatal: invalid reference: /m],
  ['worktree_invalid_branch_name', /^fatal: '.*' is not a valid branch name/m],
  ['worktree_not_a_repository', GIT_NOT_A_REPOSITORY],
  ['worktree_xcode_license', GIT_XCODE_LICENSE],
  ['worktree_permission', GIT_PERMISSION_DENIED],
  ['worktree_no_space', GIT_NO_SPACE],
];

/** How far down a `cause` chain `causeChain` reads, so a cycle cannot loop. */
const MAX_CAUSE_DEPTH = 5;

/** An error and every error in its `cause` chain, outermost first. */
function causeChain(error: unknown): Error[] {
  const chain: Error[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current instanceof Error; depth += 1) {
    chain.push(current);
    current = current.cause;
  }
  return chain;
}

/** True when `error` or one in its `cause` chain is `ProjectFolderMissingError`: a move wraps it (`wrapWorktreeSetupError`). */
export function isProjectFolderMissing(error: unknown): boolean {
  return causeChain(error).some((link) => link instanceof ProjectFolderMissingError);
}

/**
 * What a worktree step failed on, as a fixed value. git writes branch names into
 * its errors, and a branch is named after a task, so its text never leaves main.
 * This reads git's own phrase there and sends only the class (Sentry DESKTOP-2S
 * said only `worktree`).
 */
export function worktreeFailureCause(error: unknown): WorktreeFailureCause {
  if (isProjectFolderMissing(error)) return 'project_folder_missing';
  if (error instanceof StaleWorktreeDirectoryError) return 'stale_directory';
  if (error instanceof WorktreeSetupScriptError) return 'worktree_setup_script';
  const messages = causeChain(error).map((link) => link.message);
  for (const [cause, phrase] of WORKTREE_REFUSALS) {
    if (messages.some((message) => phrase.test(message))) return cause;
  }
  return 'worktree_other';
}
