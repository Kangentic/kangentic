/**
 * What a failed git command throws, and the one fixed word a report may send
 * about it.
 *
 * git writes paths, branch names and revisions into its errors, and a branch is
 * named after a task, so its text never leaves main. A handled report used to
 * carry only `Error` for any of these: Sentry DESKTOP-4A was `git:diffFiles`
 * failing with nothing to say why. The cause is read here from git's own
 * `fatal:` line and sent as the `git_cause` tag (`sendHandledFailure`, which
 * reads `gitCause` by shape and imports nothing from here).
 */

/**
 * git's words for a failure the environment causes. The worktree causes
 * (`worktree-errors.ts`) match the same lines, so each phrase is written once.
 *
 * Outside a repository most commands say `fatal: not a git repository`, but
 * `git diff` does not: it falls back to comparing two paths (`--no-index`) and
 * prints that mode's usage, after a warning, or after `error: unknown option`
 * for an option only a repository diff takes (`--cached`), and exits 129
 * (Sentry DESKTOP-6V). Kangentic never runs `git diff --no-index`, so that
 * usage line means the folder is not a repository.
 */
export const GIT_NOT_A_REPOSITORY = /^(?:fatal: not a git repository\b|warning: Not a git repository\. Use --no-index\b|usage: git diff --no-index\b)/m;
export const GIT_REF_LOCK = /^fatal: cannot lock ref\b/m;
/**
 * git's own line for a path it could not write: `fatal:` or `error:`, what it
 * was doing, then the OS's words at the end. Anchored to that shape because the
 * phrase alone names two other things: ssh prints "Permission denied
 * (publickey)" for a login the remote refused, and a `warning:` line says it
 * about a config file git only skipped.
 */
export const GIT_PERMISSION_DENIED = /^(?:fatal|error): .*: Permission denied$/m;
export const GIT_NO_SPACE = /No space left on device/;
/**
 * A required filter driver (Git LFS, a secrets filter) failed on a file git was writing. The
 * line names the file and the filter, both from the repository, so nothing here captures them.
 */
export const GIT_SMUDGE_FILTER = /^fatal: .*: smudge filter .* failed$/m;
/** A file name in the commit that git refuses to write on this computer, such as `aux.txt` on Windows. */
export const GIT_INVALID_PATH = /^(?:error|fatal): invalid path '/m;
/**
 * macOS's `/usr/bin/git` is a stand-in that starts Xcode's git, and it refuses every command until
 * the Xcode license is accepted. Apple's two wordings, for an admin and for anyone else.
 */
export const GIT_XCODE_LICENSE = /^(?:You have not agreed to the Xcode license\b|Agreeing to the Xcode\/iOS license requires admin privileges\b)/m;

/** The fixed cause a report sends for a failed git command. */
export type GitFailureCause =
  | 'smudge_filter'
  | 'invalid_path'
  /** A revision that names nothing: an unborn HEAD, a branch that is gone. */
  | 'unknown_revision'
  /** A full hash whose object the repository no longer holds. */
  | 'missing_object'
  /** An object the repository holds in name only: its file is damaged, empty or gone. */
  | 'unreadable_object'
  /** A three-dot diff of two branches that share no commit. */
  | 'no_merge_base'
  /**
   * A ref that names an object the repository does not hold, which fails a
   * read that parses every listed ref's object (Sentry DESKTOP-6B).
   */
  | 'broken_ref'
  /** A line in `packed-refs` git cannot parse, which fails every read of the refs. */
  | 'corrupt_packed_refs'
  /** A line in a git config file git cannot parse, which fails every command. */
  | 'bad_config'
  | 'not_a_repository'
  /**
   * A worktree's `.git` file that is empty, names no folder, or names a folder that holds no
   * repository: git cannot find the repository it points at. An older git says the last one as
   * `gitfile does not point to a valid repository` (CI's git, Sentry DESKTOP-5N); a newer one
   * says `not a git repository`, which is `not_a_repository`.
   */
  | 'broken_gitfile'
  /**
   * A repository a newer git wrote: a format version or a `extensions.*` key this
   * git does not know (Sentry DESKTOP-5N, where a churn read's `git status` died on
   * a line nothing named).
   */
  | 'newer_repository_format'
  /** The folder belongs to another user and is not in `safe.directory`. */
  | 'dubious_ownership'
  /**
   * A Mac still waiting for its Xcode license to be accepted, where git runs nothing and exits 69.
   * Read from Apple's words alone, never from the platform and the code: Sentry DESKTOP-67, 8Y,
   * 8Q, 91 and 92 all exited 69 on macOS, and their events could not say this was why.
   */
  | 'xcode_license'
  | 'ref_lock'
  | 'index_lock'
  | 'corrupt_index'
  | 'permission'
  | 'no_space'
  /**
   * Git for Windows' `cmd\git.exe` is a small launcher, and it could not start the real git
   * beside it. Kangentic reports it. It does not skip it as the user's setup, unlike
   * `GitNotOnPathError`. It fits both exit 1 events of Sentry DESKTOP-67 and 6B and is proven
   * for neither. An update of git under way may read the same. Skipping it would hide the event
   * that settles it.
   */
  | 'launcher_failed'
  | 'other';

/**
 * git's lines for each cause, most of them `fatal:`, in the order they are tried. Each was
 * read off real git (`tests/unit/git-failure-cause-real-git.test.ts` produces
 * it, and `worktree-failure-cause-real-git.test.ts` the filter's and the unstorable name's),
 * except three. `no_space` is the OS's ENOSPC text git passes on, since no test can fill a
 * disk. `launcher_failed` is the launcher's own line, captured from Git for Windows 2.51.0.
 * `xcode_license` is Apple's text as people quote it in public bug reports, one of them for
 * `git --version` with exit 69. No test can produce it, because that takes a Mac with the license
 * not accepted. A smudge filter writes to the same stderr as git, in words that can be any other
 * cause's, so git's line for it is tried first, and the unstorable name beside it. An empty object file
 * prints `error: object file ... is empty` and then `fatal: bad object`, so an unreadable object
 * comes before a missing one. A ref lock's line also says `Unable to create '...lock': File
 * exists`, so it comes before the index lock, and the two phrases the OS wrote come last.
 *
 * The phrases are git's English. A git that prints another language matches
 * none of them and reads `other`, so a report loses detail and never misnames
 * a cause. The tests pin `LC_ALL=C` for that reason.
 */
const GIT_REFUSALS: ReadonlyArray<readonly [GitFailureCause, RegExp]> = [
  ['smudge_filter', GIT_SMUDGE_FILTER],
  ['invalid_path', GIT_INVALID_PATH],
  ['unknown_revision', /^fatal: (?:ambiguous argument '.*': unknown revision or path not in the working tree|invalid object name '|Not a valid (?:object|commit) name |Needed a single revision)/m],
  ['unreadable_object', /^(?:fatal: (?:loose object [0-9a-f]+ .*is corrupt|unable to read (?:tree \(?)?[0-9a-f]{40,64}\b)|error: (?:object file .* is empty|bad tree object ))/m],
  ['missing_object', /^fatal: bad object /m],
  ['no_merge_base', /^fatal: .*: no merge base$/m],
  // `for-each-ref --points-at` says the first; a peeled field such as
  // `%(*objectname)` says the second.
  ['broken_ref', /^fatal: (?:malformed object at '|missing object [0-9a-f]+ for )/m],
  ['corrupt_packed_refs', /^fatal: unexpected line in .*packed-refs: /m],
  ['bad_config', /^fatal: bad config line \d+ in /m],
  ['not_a_repository', GIT_NOT_A_REPOSITORY],
  ['broken_gitfile', /^fatal: (?:invalid gitfile format|no path in gitfile|gitfile does not point to a valid repository): /m],
  ['newer_repository_format', /^fatal: (?:unknown repository extensions? found:|Expected git repo version <= \d+, found \d+)/m],
  ['dubious_ownership', /^fatal: detected dubious ownership in repository\b/m],
  ['xcode_license', GIT_XCODE_LICENSE],
  ['ref_lock', GIT_REF_LOCK],
  ['index_lock', /^fatal: Unable to create '.*index\.lock': File exists/m],
  ['corrupt_index', /^fatal: .*index file (?:smaller than expected|corrupt)/m],
  ['permission', GIT_PERMISSION_DENIED],
  ['no_space', GIT_NO_SPACE],
  // The prefix only: Windows writes the reason after it, in its own language.
  ['launcher_failed', /^error launching git:/m],
];

/**
 * What git refused on, from what it wrote to stderr. Never stdout: a failed
 * `show` or `diff` can print file text first, and a file may say anything.
 */
export function gitFailureCause(stderr: string): GitFailureCause {
  for (const [cause, phrase] of GIT_REFUSALS) {
    if (phrase.test(stderr)) return cause;
  }
  return 'other';
}

/**
 * The OS's reason at the end of a git `error:` or `fatal:` line, as a fixed word.
 * git names what it was doing, then a path, then the C library's words for why
 * (`error: unable to create file <path>: Filename too long`). Only those last
 * words are read, against the fixed list below, so no path or branch can leave.
 */
export type GitOsReason =
  | 'filename_too_long'
  | 'no_such_file'
  | 'not_a_directory'
  | 'is_a_directory'
  | 'file_exists'
  | 'directory_not_empty'
  | 'invalid_argument'
  | 'read_only'
  | 'busy'
  | 'too_many_open_files'
  | 'io_error'
  | 'other';

/**
 * The C library's English for each reason. Git for Windows (MSYS) and glibc
 * word a few of them differently, so both spellings are listed. Permission and
 * a full disk are not here: `gitFailureCause` names those already.
 */
const OS_REASONS: ReadonlyArray<readonly [GitOsReason, RegExp]> = [
  ['filename_too_long', /^File ?name too long$/i],
  ['no_such_file', /^No such file or directory$/i],
  ['not_a_directory', /^Not a directory$/i],
  ['is_a_directory', /^Is a directory$/i],
  ['file_exists', /^File exists$/i],
  ['directory_not_empty', /^Directory not empty$/i],
  ['invalid_argument', /^Invalid argument$/i],
  ['read_only', /^Read-only file system$/i],
  ['busy', /^(?:Device or resource busy|Resource busy|Resource temporarily unavailable)$/i],
  ['too_many_open_files', /^Too many open files(?: in system)?$/i],
  ['io_error', /^(?:Input\/output error|I\/O error)$/i],
];

/** The words after a line's last `: `, which is where git puts the OS's reason. */
function tailOf(line: string): string {
  const separator = line.lastIndexOf(': ');
  return separator === -1 ? '' : line.slice(separator + 2).trim();
}

/**
 * Why the OS refused, from git's stderr only (stdout can hold file text). The
 * `error:` lines come first: git reports the refused file on one and then a
 * generic `fatal:` summary ("Could not reset index file to revision 'HEAD'.").
 * A git that prints another language reads `other`.
 */
export function gitOsReason(stderr: string): GitOsReason {
  const lines = stderr.split(/\r?\n/);
  for (const prefix of ['error: ', 'fatal: ']) {
    for (const line of lines) {
      if (!line.startsWith(prefix)) continue;
      const tail = tailOf(line.slice(prefix.length));
      for (const [reason, phrase] of OS_REASONS) {
        if (phrase.test(tail)) return reason;
      }
    }
  }
  return 'other';
}

/**
 * What kind of text git wrote to stderr, as a fixed word, for the `git_stderr` tag. A report whose
 * cause and OS reason both read `other` could not say whether there was anything to read (Sentry
 * DESKTOP-8P, 4N, 8Q). `fatal_line` and `error_line`: git's own line in English that no phrase here
 * names, so one is missing. `other_text`: neither, so a git in another language, or another program
 * speaking in git's place. `empty`: nothing but white space. No stderr at all is not a failure
 * (`runGitCommand`), so that never gets this far.
 */
export type GitStderrKind = 'empty' | 'fatal_line' | 'error_line' | 'other_text';

export function gitStderrKind(stderr: string): GitStderrKind {
  if (stderr.trim() === '') return 'empty';
  if (/^fatal: /m.test(stderr)) return 'fatal_line';
  if (/^error: /m.test(stderr)) return 'error_line';
  return 'other_text';
}

/**
 * What a failed `git worktree add` left at the worktree's path, read before any cleanup
 * (`worktree-add.ts`), for a report's `worktree_left` tag. `none`: no folder, or an empty
 * one. `partial`: a folder git does not list as a worktree, or still holds locked.
 * `modified`: a checkout git finished, with changed or new files or another HEAD than the one
 * asked for. `unknown`: it could not be read, or something was there before the add.
 */
export type WorktreeLeft = 'none' | 'partial' | 'modified' | 'unknown';

/** Global git options (before the subcommand) that take a separate value. */
export const GIT_GLOBAL_VALUE_OPTIONS: ReadonlySet<string> = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path']);

/**
 * The git commands Kangentic runs, by name. A report sends one of these words
 * (`git_subcommand`), never the arguments, which hold paths, branches and revisions.
 */
const GIT_SUBCOMMANDS = [
  'add', 'blame', 'branch', 'cat-file', 'check-ignore', 'checkout', 'cherry', 'commit', 'config', 'diff',
  'fetch', 'for-each-ref', 'log', 'ls-files', 'ls-remote', 'merge', 'merge-base', 'pull', 'push', 'rebase',
  'reflog', 'remote', 'reset', 'restore', 'rev-list', 'rev-parse', 'show', 'show-ref', 'stash', 'status',
  'switch', 'symbolic-ref', 'update-ref', 'worktree',
] as const;

/** The fixed word for which git command failed: one of `GIT_SUBCOMMANDS`, `other`, or `unknown` with no arguments. */
export type GitSubcommand = typeof GIT_SUBCOMMANDS[number] | 'other' | 'unknown';

const KNOWN_SUBCOMMANDS: ReadonlySet<string> = new Set(GIT_SUBCOMMANDS);

/**
 * The subcommand of `git <args>`: the first word after the global options, read
 * against the fixed list. Anything else, a revision included, is `other`.
 */
export function gitSubcommandOfArgs(args: readonly string[] | undefined): GitSubcommand {
  if (!args || args.length === 0) return 'unknown';
  let index = 0;
  while (index < args.length && args[index].startsWith('-')) {
    index += GIT_GLOBAL_VALUE_OPTIONS.has(args[index]) ? 2 : 1;
  }
  const word = args[index];
  if (word === undefined) return 'unknown';
  return KNOWN_SUBCOMMANDS.has(word) ? word as GitSubcommand : 'other';
}

/** How a git command ended, as `runGitCommand` read it. */
export interface GitCommandFailure {
  stdout: string;
  stderr: string;
  exitCode: number;
  /** What git was asked to run, read only for its subcommand (`gitSubcommandOfArgs`). */
  args?: readonly string[];
}

/**
 * A git command that exited non-zero and wrote to stderr. The message is
 * simple-git's, which callers read ("Worktree setup failed: <first line>", the
 * path-length hint, `worktreeFailureCause`): stdout then stderr, untrimmed. A
 * report sends the name and `gitCause`, never that text.
 */
export class GitCommandError extends Error {
  readonly gitCause: GitFailureCause;
  /** The OS's reason on git's own lines (`gitOsReason`), for the `git_os_reason` tag. */
  readonly osReason: GitOsReason;
  /** What kind of text stderr held (`gitStderrKind`), for the `git_stderr` tag. */
  readonly stderrKind: GitStderrKind;
  readonly exitCode: number;
  /** Which git command failed, as a fixed word, for the report's `git_subcommand` tag (Sentry DESKTOP-5N). */
  readonly gitSubcommand: GitSubcommand;
  /**
   * What git wrote to stderr, apart from stdout, which can hold file text. For
   * a local log line only, never a report: it names paths and branches.
   */
  readonly stderr: string;
  /** Set by `addWorktree` on a failed `worktree add` only. */
  worktreeLeft?: WorktreeLeft;

  constructor(failure: GitCommandFailure, options?: ErrorOptions) {
    super(`${failure.stdout}${failure.stderr}`, options);
    this.name = 'GitCommandError';
    this.gitCause = gitFailureCause(failure.stderr);
    this.osReason = gitOsReason(failure.stderr);
    this.stderrKind = gitStderrKind(failure.stderr);
    this.exitCode = failure.exitCode;
    this.gitSubcommand = gitSubcommandOfArgs(failure.args);
    this.stderr = failure.stderr;
    // The throw site on top, not this constructor: a chokepoint latches on the
    // first frame, and it would otherwise be the same for every runner.
    Error.captureStackTrace?.(this, GitCommandError);
  }
}

/** `error`, or the error it wraps (one level), when it is a failed git command. */
function gitCommandErrorIn(error: unknown): GitCommandError | null {
  const wrapped = (error as { cause?: unknown } | null | undefined)?.cause;
  for (const candidate of [error, wrapped]) {
    if (candidate instanceof GitCommandError) return candidate;
  }
  return null;
}

/**
 * What to show a user whose git failed: git's own stderr, whatever its cause, or its exit code when it
 * wrote only white space. It is read off a `GitCommandError` or one an error wraps (one level). A
 * git that never ran gives its own error, read off the error itself: why the OS did not start it
 * (`runGitCommand` marks those), or why the SSH host could not be asked. Stderr and never the
 * message, which starts with stdout. For the screen only, since it can name a folder or a branch:
 * whether a failure is reported is `isExpectedFailure`'s to say. Null for any other error, a git
 * whose folder is gone included.
 */
export function gitFailureText(error: unknown): string | null {
  const failed = gitCommandErrorIn(error);
  if (failed) return failed.stderr.trim() || `git exited with code ${failed.exitCode}`;
  if (!(error instanceof Error)) return null;
  const neverRan = error.name === 'GitNotOnPathError' || error.name === 'RemoteGitUnavailableError'
    || 'gitBinary' in error || 'gitCouldNotStart' in error;
  return neverRan ? error.message : null;
}

/** What `runGitWithTimeout` puts before git's stderr, for a run here and for one on an SSH host. */
const TIMED_RUN_PREFIX = /^git .* exited with code \d+: /;

/**
 * True when git ran nothing because the Xcode license is not accepted: a `GitCommandError`, bare or
 * wrapped (one level). `runGitWithTimeout` rejects with a plain error that has no `gitCause`, so
 * its message is read instead, past that prefix, and only on the error itself.
 */
export function isXcodeLicenseRefusal(error: unknown): boolean {
  if (gitCommandErrorIn(error)?.gitCause === 'xcode_license') return true;
  return error instanceof Error
    && TIMED_RUN_PREFIX.test(error.message)
    && gitFailureCause(error.message.replace(TIMED_RUN_PREFIX, '')) === 'xcode_license';
}

/** True when git refused because the folder it ran in is not a repository (`not_a_repository`). */
export function isNotARepositoryError(error: unknown): boolean {
  return error instanceof GitCommandError && error.gitCause === 'not_a_repository';
}
