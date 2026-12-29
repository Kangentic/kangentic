import fs from 'node:fs';
import path from 'node:path';
import { execFileAsync } from '../utility-process/off-main-exec';
import { childProcessEnv } from '../shared/child-env';
import { GitCommandError } from './git-command-error';
import { gitBinaryOnPath } from './git-detector';
import { UserConfigurationError } from '../../shared/error-reporting/user-configuration-error';
import { isKangenticWorktree } from './kangentic-worktree-path';
import { remoteGitRunnerFor, type RemoteGitRunner } from './remote-git';
import { unquoteGitStatPath } from './git-quoted-path';

/**
 * `gitAt(directory)`: the git client for the task lifecycle's git calls, with
 * the method names, arguments and results of the simple-git calls it
 * replaced, run through `execFileAsync` so the child starts in the pty host.
 *
 * simple-git spawns every command on the calling thread and has no hook for
 * another spawn: its `spawnOptions` passes only uid and gid through, and a
 * custom binary is still spawned here. On Windows that spawn is CreateProcess,
 * 15 to 30 ms on main each. A 20-task workflow stalled main 19 times over
 * 75 ms (worst 152 ms) on those spawns, which overlap when lifecycles do
 * (`tests/unit/git-lifecycle-off-main.test.ts` counts them).
 *
 * Behavior kept from simple-git, because callers read it:
 * - A non-zero exit fails only when git wrote to stderr. A non-zero exit with
 *   an empty stderr resolves with stdout (an unset `config --get`, a
 *   `rev-parse --verify --quiet` miss, a `merge-base` with no common commit).
 * - A failure's message is stdout followed by stderr, untrimmed: "Worktree
 *   setup failed: <first line>" and the path-length hint read it. The error is
 *   a `GitCommandError`, which also names what git refused on as a fixed word
 *   for a report, since that message never leaves main.
 * - `raw` is untrimmed and `revparse` is trimmed.
 * - The directory is checked when the client is made, and a missing one
 *   throws then, with simple-git's message.
 * - No cap on output (simple-git has none; execFile's default is 1 MiB).
 *
 * With no pty host registered (unit tests, startup) `execFileAsync` runs the
 * child here instead, as simple-git did.
 */

/** Larger than any output these calls produce; simple-git has no cap at all. */
export const GIT_OUTPUT_MAX_BUFFER = 512 * 1024 * 1024;

/** One file in `status()`, as simple-git's `FileStatusResult` names it. */
export interface GitFileStatus {
  path: string;
  index: string;
  working_dir: string;
  /** The source path of a rename. */
  from?: string;
}

/** The parts of simple-git's `StatusResult` the lifecycle reads. */
export interface GitStatusSummary {
  files: GitFileStatus[];
  not_added: string[];
}

export interface GitDiffTextFile {
  file: string;
  changes: number;
  insertions: number;
  deletions: number;
  binary: false;
}

export interface GitDiffBinaryFile {
  file: string;
  before: number;
  after: number;
  binary: true;
}

/** simple-git's `DiffResult` for the default `--stat` format. */
export interface GitDiffSummary {
  changed: number;
  insertions: number;
  deletions: number;
  files: Array<GitDiffTextFile | GitDiffBinaryFile>;
}

export interface GitClient {
  raw(commands: string[]): Promise<string>;
  revparse(options: string[]): Promise<string>;
  status(): Promise<GitStatusSummary>;
  diff(options: string[]): Promise<string>;
  /** `git diff --stat=4096 <options>`, parsed. The default format only. */
  diffSummary(options: string[]): Promise<GitDiffSummary>;
  show(options: string[]): Promise<string>;
  checkout(ref: string): Promise<string>;
  merge(options: string[]): Promise<string>;
}

/** What `execFileAsync` rejects with: promisify's Error, or the host's copy of it. */
type ExecFailure = Error & {
  code?: number | string | null;
  killed?: boolean;
  signal?: string | null;
  stdout?: string;
  stderr?: string;
};

/**
 * The env for git run at the root of a Kangentic worktree
 * (`<project>/.kangentic/worktrees/<slug>`, which `isKangenticWorktree`
 * reads), or undefined for any other folder, which keeps main's env as before.
 *
 * A worktree sits inside the project's own checkout. With its `.git` file
 * gone, partway through a removal or after one that failed halfway, git walks
 * up and answers for the main checkout: a churn read wrote the project's
 * churn as the task's, and a HEAD read named the main checkout's branch.
 * `GIT_CEILING_DIRECTORIES` at the worktrees folder stops that walk, so git
 * reads the worktree's own `.git` or fails `not a git repository`. Measured
 * on a real half-removed worktree (`tests/unit/git-client.test.ts`).
 */
function worktreeGitEnvironment(directory: string): Record<string, string> | undefined {
  const resolved = path.resolve(directory);
  if (!isKangenticWorktree(resolved)) return undefined;
  return childProcessEnv({ GIT_CEILING_DIRECTORIES: path.dirname(resolved) });
}

/**
 * Run `git <args>` in `directory` with simple-git's success rule: a non-zero
 * exit is a failure only when stderr is not empty, and its message is stdout
 * then stderr. A child that could not start rejects with its own error.
 */
export async function runGitCommand(directory: string, args: readonly string[]): Promise<string> {
  // A remote project's folder here is an empty stand-in, so its git runs on the host, under the same rule.
  const remote = remoteGitRunnerFor(directory);
  if (remote) return runRemoteGitCommand(remote, args);
  const env = worktreeGitEnvironment(directory);
  try {
    const { stdout } = await execFileAsync('git', args, {
      cwd: directory,
      windowsHide: true,
      maxBuffer: GIT_OUTPUT_MAX_BUFFER,
      ...(env ? { env } : {}),
    });
    return stdout;
  } catch (error) {
    const failure = error as ExecFailure;
    const stdout = failure.stdout ?? '';
    const stderr = failure.stderr ?? '';
    if (typeof failure.code === 'number') {
      if (stderr.length === 0) return stdout;
      throw new GitCommandError({ stdout, stderr, exitCode: failure.code, args }, { cause: error });
    }
    // Killed by a signal: no exit code, which simple-git never counted as a failure.
    if (failure.code == null && typeof failure.signal === 'string') return stdout;
    if (failure.code === 'ENOENT') throw await gitSpawnFailure(failure, directory);
    if (couldNotStart(failure)) throw Object.assign(failure, { gitCouldNotStart: true });
    throw error;
  }
}

/**
 * Whether the OS refused to start git for a reason other than ENOENT, such as EACCES or EPERM.
 * `gitCouldNotStart` marks it for `gitFailureText`, which shows it. No report reads the mark.
 */
function couldNotStart(failure: ExecFailure): boolean {
  return typeof failure.code === 'string'
    && failure.code !== 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'
    && failure.killed !== true
    && typeof failure.signal !== 'string';
}

/**
 * What a git run that could not start (ENOENT, no exit code) throws. A folder that
 * is gone stays as it was, its own ENOENT: a churn read racing a removal skips it
 * (`churnFolderGone`). With the folder there, git itself did not start, and PATH
 * says why. No git on PATH is the user's setup (`GitNotOnPathError`, never
 * reported). Otherwise the error goes on with `gitBinary`, which a report sends
 * as `git_binary` (Sentry DESKTOP-5S could not tell a missing git from a shim).
 */
async function gitSpawnFailure(failure: ExecFailure, directory: string): Promise<Error> {
  if (await folderIsGone(directory)) return failure;
  const gitBinary = await gitBinaryOnPath();
  if (gitBinary === 'missing') return new GitNotOnPathError(failure);
  return Object.assign(failure, { gitBinary });
}

/**
 * Whether the run's folder is gone, read off the main thread. Only ENOENT and
 * ENOTDIR say gone: a folder this user cannot stat (EACCES) or a mount that
 * dropped (EIO) is still asked about PATH, so its failure is not filed as a race.
 */
async function folderIsGone(directory: string): Promise<boolean> {
  try {
    await fs.promises.stat(directory);
    return false;
  } catch (error) {
    // report-ok: a stat that fails is the answer read here; the spawn failure goes on either way.
    const code = (error as NodeJS.ErrnoException).code;
    return code === 'ENOENT' || code === 'ENOTDIR';
  }
}

/**
 * git is not on PATH: the user's setup, such as a repository cloned with a GUI
 * client that bundles its own git. Nothing Kangentic ships fixes it, so it is a
 * `UserConfigurationError`, which no chokepoint and no launch report sends. Its
 * message is the failed spawn's own, word for word, because callers show its
 * first line ("Worktree setup failed: ..."); `code` stays ENOENT.
 */
export class GitNotOnPathError extends UserConfigurationError {
  readonly code = 'ENOENT';

  constructor(spawnError: Error) {
    super(spawnError.message);
    this.name = 'GitNotOnPathError';
    this.cause = spawnError;
  }
}

/** The same success rule as a local run: a non-zero exit fails only when git wrote to stderr. */
export async function runRemoteGitCommand(remote: RemoteGitRunner, args: readonly string[]): Promise<string> {
  const result = await remote.run(args);
  const stdout = result.stdout.toString('utf8');
  if (result.code === 0 || result.stderr.length === 0) return stdout;
  throw new GitCommandError({ stdout, stderr: result.stderr, exitCode: result.code, args });
}

/**
 * What `gitAt` throws for a directory that is not there, with simple-git's
 * message, which callers read. The stat failure rides as `cause`, so a report
 * says ENOENT or EACCES. A caller that can expect the folder to go (a churn
 * read racing a worktree removal) matches it by name.
 */
export class GitDirectoryMissingError extends Error {
  constructor(options?: ErrorOptions) {
    super('Cannot use simple-git on a directory that does not exist', options);
    this.name = 'GitDirectoryMissingError';
  }
}

/** Null when `directory` is a directory; otherwise the error `gitAt` throws for it. */
function missingDirectoryError(directory: string): GitDirectoryMissingError | null {
  try {
    if (fs.statSync(directory).isDirectory()) return null;
    return new GitDirectoryMissingError();
  } catch (statError) {
    // report-ok: the stat failure (ENOENT for a directory that is gone) is handed on as the
    // cause of the error gitAt throws to its caller.
    return new GitDirectoryMissingError({ cause: statError });
  }
}

/** simple-git's `logFormatRegex`: a flag that picks a diff output format. */
const DIFF_FORMAT_FLAG = /^--(stat|numstat|name-only|name-status)(=|$)/;

/**
 * Non-ASCII bytes in a path stay as themselves. Git's default quotes them as
 * octal escapes, and both diff readers below treat that text as the path.
 */
const DIFF_QUOTEPATH_ARGS = ['-c', 'core.quotepath=false'] as const;

function asNumber(source: string | undefined): number {
  if (source == null) return 0;
  const parsed = Number.parseInt(source, 10);
  return Number.isNaN(parsed) ? 0 : parsed;
}

const STAT_TEXT_LINE = /^(.+)\s+\|\s+(\d+)(\s+[+-]+)?$/;
const STAT_BINARY_LINE = /^(.+) \|\s+Bin ([0-9.]+) -> ([0-9.]+) ([a-z]+)/;
const STAT_TOTALS_LINE = /(\d+) files? changed\s*((?:, \d+ [^,]+){0,2})/;

/**
 * Parse `git diff --stat` output as simple-git's stat parser does: every
 * non-empty line, untrimmed, against the text, binary and totals patterns in
 * that order, the first that matches wins. Insertions and deletions per file
 * are the `+` and `-` counts of the graph, as there.
 */
export function parseDiffStatSummary(output: string): GitDiffSummary {
  const summary: GitDiffSummary = { changed: 0, insertions: 0, deletions: 0, files: [] };
  // `\r?\n`, as diff-service and git-remotes split: git writes `\n`, but a
  // wrapper on PATH can hand back CRLF, which would fail every pattern.
  for (const line of output.split(/\r?\n/)) {
    if (!line) continue;
    const textMatch = STAT_TEXT_LINE.exec(line);
    if (textMatch) {
      const alterations = textMatch[3] ?? '';
      summary.files.push({
        file: unquoteGitStatPath(textMatch[1].trim()),
        changes: asNumber(textMatch[2]),
        insertions: alterations.replace(/[^+]/g, '').length,
        deletions: alterations.replace(/[^-]/g, '').length,
        binary: false,
      });
      continue;
    }
    const binaryMatch = STAT_BINARY_LINE.exec(line);
    if (binaryMatch) {
      summary.files.push({
        file: unquoteGitStatPath(binaryMatch[1].trim()),
        before: asNumber(binaryMatch[2]),
        after: asNumber(binaryMatch[3]),
        binary: true,
      });
      continue;
    }
    const totalsMatch = STAT_TOTALS_LINE.exec(line);
    if (totalsMatch) {
      const totals = totalsMatch[2] ?? '';
      summary.changed = asNumber(totalsMatch[1]);
      summary.insertions = asNumber(/(\d+) i/.exec(totals)?.[1]);
      summary.deletions = asNumber(/(\d+) d/.exec(totals)?.[1]);
    }
  }
  return summary;
}

function toFileStatus(filePath: string, index: string, workingDirectory: string): GitFileStatus {
  if (index !== 'R' && workingDirectory !== 'R') return { path: filePath, index, working_dir: workingDirectory };
  // A rename's entry is `<to>\0<from>`.
  const renamed = /^(.+)\0(.+)$/.exec(filePath);
  return {
    path: renamed?.[1] ?? filePath,
    index,
    working_dir: workingDirectory,
    from: renamed?.[2] ?? filePath,
  };
}

/**
 * Parse `git status --porcelain -b -u --null` as simple-git's status parser
 * does, for the two fields read here: every file entry, and the untracked
 * paths. A rename takes the entry after it as its source path.
 */
export function parseStatusSummary(output: string): GitStatusSummary {
  const summary: GitStatusSummary = { files: [], not_added: [] };
  const entries = output.split('\0');
  for (let entryIndex = 0; entryIndex < entries.length;) {
    let line = entries[entryIndex++].trim();
    if (!line) continue;
    if (line.charAt(0) === 'R') line += `\0${entries[entryIndex++] ?? ''}`;
    const trimmed = line.trim();
    let index: string;
    let workingDirectory: string;
    let filePath: string;
    if (trimmed.charAt(2) === ' ') {
      index = trimmed.charAt(0);
      workingDirectory = trimmed.charAt(1);
      filePath = trimmed.slice(3);
    } else if (trimmed.charAt(1) === ' ') {
      index = ' ';
      workingDirectory = trimmed.charAt(0);
      filePath = trimmed.slice(2);
    } else {
      continue;
    }
    const code = `${index}${workingDirectory}`;
    if (code === '??') summary.not_added.push(filePath);
    if (code !== '##' && code !== '!!') summary.files.push(toFileStatus(filePath, index, workingDirectory));
  }
  return summary;
}

class OffMainGitClient implements GitClient {
  constructor(private readonly directory: string) {}

  raw(commands: string[]): Promise<string> {
    return runGitCommand(this.directory, commands);
  }

  async revparse(options: string[]): Promise<string> {
    return (await this.raw(['rev-parse', ...options])).trim();
  }

  async status(): Promise<GitStatusSummary> {
    return parseStatusSummary(await this.raw(['status', '--porcelain', '-b', '-u', '--null']));
  }

  diff(options: string[]): Promise<string> {
    return this.raw([...DIFF_QUOTEPATH_ARGS, 'diff', ...options]);
  }

  async diffSummary(options: string[]): Promise<GitDiffSummary> {
    if (options.some((option) => DIFF_FORMAT_FLAG.test(option))) {
      throw new Error('diffSummary parses the default --stat format only');
    }
    return parseDiffStatSummary(await this.raw([...DIFF_QUOTEPATH_ARGS, 'diff', '--stat=4096', ...options]));
  }

  show(options: string[]): Promise<string> {
    return this.raw(['show', ...options]);
  }

  checkout(ref: string): Promise<string> {
    return this.raw(['checkout', ref]);
  }

  merge(options: string[]): Promise<string> {
    return this.raw(['merge', ...options]);
  }
}

/**
 * A git client for `directory`. Throws at once when the directory does not
 * exist, as `simpleGit(directory)` did, so a caller that built one outside a
 * try still fails where it failed before.
 */
export function gitAt(directory: string): GitClient {
  const missing = missingDirectoryError(directory);
  if (missing) throw missing;
  return new OffMainGitClient(directory);
}
