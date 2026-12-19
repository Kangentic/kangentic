import { gitAt, type GitClient } from './git-client';
import { unquoteGitPath } from './git-quoted-path';
import fs from 'node:fs';
import path from 'node:path';
import type { GitDiffFilesInput, GitDiffFilesResult, GitDiffFileEntry, GitDiffRange, GitDiffScope, GitDiffStatus, GitFileContentInput, GitFileContentResult, GitFileImageInput, GitImageContentResult, GitImageSide } from '../../shared/types';
import { IMAGE_PREVIEW_MAX_BYTES, isGitLfsPointer } from '../../shared/git/image-preview';
import { countLinesInFiles, firstOfEachFailure, isMissingPathError, LINE_COUNT_CONCURRENCY } from './line-count/count-lines';
import { readGitObject } from './git-object-reader';
import { gitWorktreeReporter } from './git-worktree-report';
import { lineCountClient } from './line-count/line-count-client';
import { remoteGitRunnerFor, RemoteGitUnavailableError, type RemoteGitRunner } from './remote-git';
import { mapWithConcurrency } from '../shared/map-with-concurrency';

/** The most of a working-tree file read from a host as text. Past it the side reads empty, as an unreadable file does. */
const REMOTE_TEXT_MAX_BYTES = 64 * 1024 * 1024;

/** Above this combined untracked-file byte size, counting is delegated to the
 *  line-count utilityProcess worker instead of running inline, so a large or
 *  numerous untracked tree (an untracked `resources/`, a generated bundle)
 *  never runs its byte-scan on the main event loop (which owns
 *  better-sqlite3, the PTYs, and IPC). Below it, counting inline is cheap
 *  enough that the worker's IPC round-trip would only add latency. */
const UNTRACKED_OFFLOAD_THRESHOLD_BYTES = 2 * 1024 * 1024;

const EXTENSION_LANGUAGE_MAP: Record<string, string> = {
  '.ts': 'typescript', '.tsx': 'typescript', '.mts': 'typescript', '.cts': 'typescript',
  '.js': 'javascript', '.jsx': 'javascript', '.mjs': 'javascript', '.cjs': 'javascript',
  '.json': 'json', '.jsonc': 'json',
  '.css': 'css', '.scss': 'scss', '.less': 'less',
  '.html': 'html', '.htm': 'html',
  '.xml': 'xml', '.svg': 'xml',
  '.md': 'markdown', '.mdx': 'markdown', '.markdown': 'markdown',
  '.yml': 'yaml', '.yaml': 'yaml',
  '.py': 'python',
  '.rs': 'rust',
  '.go': 'go',
  '.java': 'java',
  '.rb': 'ruby',
  '.sh': 'shell', '.bash': 'shell', '.zsh': 'shell',
  '.ps1': 'powershell',
  '.sql': 'sql',
  '.graphql': 'graphql', '.gql': 'graphql',
  '.dockerfile': 'dockerfile',
  '.c': 'c', '.h': 'c',
  '.cpp': 'cpp', '.hpp': 'cpp', '.cc': 'cpp',
  '.cs': 'csharp',
  '.swift': 'swift',
  '.kt': 'kotlin', '.kts': 'kotlin',
  '.php': 'php',
  '.lua': 'lua',
  '.r': 'r',
  '.toml': 'toml',
  '.ini': 'ini',
};

function inferLanguage(filePath: string): string {
  const extension = path.extname(filePath).toLowerCase();
  if (EXTENSION_LANGUAGE_MAP[extension]) return EXTENSION_LANGUAGE_MAP[extension];

  // Handle special filenames without extensions
  const basename = path.basename(filePath).toLowerCase();
  if (basename === 'dockerfile') return 'dockerfile';
  if (basename === 'makefile') return 'makefile';

  return 'plaintext';
}

/**
 * Parse `git diff --name-status` output into a map of path -> status.
 * Format: `STATUS\tpath` or `R100\told-path\tnew-path` for renames.
 */
function parseNameStatus(output: string): Map<string, { status: GitDiffStatus; oldPath?: string }> {
  const result = new Map<string, { status: GitDiffStatus; oldPath?: string }>();
  // Split on `\r?\n` so a Windows CRLF terminator never leaves a trailing `\r`
  // on the parsed path (mirrors commit-graph.ts / blame.ts / file-history.ts).
  for (const line of output.split(/\r?\n/)) {
    if (!line.trim()) continue;
    // Each path field may still be C-quoted (a quote, a backslash or a control
    // character in the name), so every field is decoded once here.
    const parts = line.split('\t').map((field) => unquoteGitPath(field));
    if (parts.length < 2) continue;

    const statusCode = parts[0];
    if (statusCode.startsWith('R')) {
      // Rename: R100\told-path\tnew-path
      const oldPath = parts[1];
      const newPath = parts[2];
      if (newPath) {
        result.set(newPath, { status: 'R', oldPath });
      }
    } else if (statusCode.startsWith('C')) {
      // Copy: C100\told-path\tnew-path
      const newPath = parts[2];
      if (newPath) {
        result.set(newPath, { status: 'C' });
      }
    } else {
      const status = statusCode.charAt(0) as GitDiffStatus;
      if (['A', 'M', 'D'].includes(status)) {
        result.set(parts[1], { status });
      }
    }
  }
  return result;
}

/**
 * `git diff --stat` names a rename by both paths, `docs/{old.md => new.md}`
 * (or `old.md => new.md` when they share no prefix), where `--name-status`
 * and the file list use the new path alone. Without this a renamed file kept
 * the combined name, so its status, old path and contents were never found.
 * Only applied to a path `--name-status` did not list, so a name that merely
 * contains ` => ` is left alone. The new name ends at the first `}` after the
 * arrow, so a `}` later in the path stays in the path. A rename whose names
 * git quoted arrives already decoded as the bare `old => new` form
 * (`unquoteGitStatPath`), since git drops the braces when it quotes.
 */
function renamedSummaryPath(summaryPath: string): string {
  const braced = /^(.*)\{(.*) => (.*?)\}(.*)$/.exec(summaryPath);
  if (braced) return `${braced[1]}${braced[3]}${braced[4]}`.replace(/\/{2,}/g, '/').replace(/^\//, '');
  const bare = /^(.+) => (.+)$/.exec(summaryPath);
  return bare ? bare[2] : summaryPath;
}

/** The empty tree object every git repo has - used as the "parent" of a root commit. */
export const EMPTY_TREE_HASH = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

/**
 * The best common ancestor of two commits, or null when they share none or a
 * ref does not resolve. Also how ancestry is tested: A is an ancestor of B
 * exactly when their merge-base is A. That reads an oid rather than
 * `--is-ancestor`'s bare exit code, which a git wrapper can report as success.
 */
async function mergeBaseOf(git: GitClient, first: string, second: string): Promise<string | null> {
  try {
    const oid = (await git.raw(['merge-base', first, second])).trim();
    return oid || null;
  } catch {
    // report-ok: a ref that does not resolve here (never fetched, or a base under another
    // name) has no merge base, and getMergeBase falls back to the next candidate.
    return null;
  }
}

/**
 * The commit the current branch was created at, from the oldest entry of its
 * reflog, when that entry is still the creation (`branch: Created from ...`).
 * Null on a detached HEAD, with reflogs off, or once git has expired the entry
 * (entries for commits a rebase left unreachable expire after 30 days).
 */
async function branchCreationPoint(git: GitClient): Promise<string | null> {
  try {
    const branch = (await git.raw(['symbolic-ref', '-q', '--short', 'HEAD'])).trim();
    if (!branch) return null;
    const entries = (await git.raw(['reflog', 'show', '--format=%H %gs', `refs/heads/${branch}`])).trim().split(/\r?\n/);
    const oldest = entries[entries.length - 1] ?? '';
    const match = /^([0-9a-f]{40,64}) branch: Created from /.exec(oldest);
    return match ? match[1] : null;
  } catch {
    // report-ok: a detached HEAD or a branch with no reflog has no creation point, and the
    // merge-base stands in.
    return null;
  }
}

/**
 * True for a repository with no commits yet. `rev-parse --verify --quiet`
 * exits 1 and prints nothing for a HEAD that names no commit, which the git
 * client resolves as empty output. A git that could not start, or that refused
 * the folder, throws and reads as a HEAD that resolves, so the caller keeps
 * `'HEAD'`. A git ended mid-run with nothing printed resolves as empty output
 * too and reads as unborn. The caller caches nothing for an unborn HEAD, so
 * the next diff asks again.
 */
async function isHeadUnborn(git: GitClient): Promise<boolean> {
  try {
    return (await git.raw(['rev-parse', '--verify', '--quiet', 'HEAD'])).trim() === '';
  } catch {
    // report-ok: the diff this fork point feeds runs next against the same
    // repository, and its own failure is the one that is reported.
    return false;
  }
}

export class DiffService {
  private readonly gitDirectory: string;
  private mergeBaseCache: Map<string, string> = new Map();
  private parentRefCache: Map<string, string> = new Map();
  /** The last fork point resolved found a repository with no commits. While it holds, that is asked first. */
  private headWasUnborn = false;

  constructor(gitDirectory: string) {
    this.gitDirectory = gitDirectory;
  }

  /**
   * Resolve `<oid>^` (the commit's first parent) for a single-commit diff. A
   * root commit has no parent, so `<oid>^` fails to resolve - fall back to the
   * empty tree, which makes every file in the root commit appear as added.
   * Only a SUCCESSFUL resolution is cached (commit history is immutable); the
   * empty-tree fallback is deliberately not cached, so a transient rev-parse
   * failure (a momentary git error rather than a genuine root commit) is
   * retried on the next fetch instead of permanently poisoning this commit's
   * diff to "every file added against the empty tree".
   */
  private async resolveParentRef(git: GitClient, commitOid: string): Promise<string> {
    const cached = this.parentRefCache.get(commitOid);
    if (cached) return cached;
    try {
      const result = await git.raw(['rev-parse', '--verify', `${commitOid}^`]);
      const parentRef = result.trim();
      this.parentRefCache.set(commitOid, parentRef);
      return parentRef;
    } catch {
      // report-ok: a root commit has no parent, so the empty tree stands in. It is not
      // cached, so any other miss is asked again on the next fetch.
      return EMPTY_TREE_HASH;
    }
  }

  /**
   * Find the fork point: where the task branch diverged from the base.
   * Diffing against this (instead of the base branch tip) shows only changes
   * made on this branch, excluding changes merged into the base after forking.
   * Result is cached per base branch to avoid redundant git subprocess calls
   * (getDiffFiles and getFileContent both need the merge-base).
   *
   * The merge-base with `origin/<base>` (the local `<base>` when there is no
   * such remote ref), unless the commit git recorded when the branch was
   * created is NEWER - a descendant of it on HEAD's own history.
   *
   * That happens when the base's history is rewritten: the merge-base with the
   * new history falls back to the last commit the two still share, far behind
   * where the task started. Measured: three tasks branched an hour before a
   * rewrite recorded 369 to 388 files of churn against PRs of 11 to 57 files.
   * The creation point stays on the branch's own history, so it is still where
   * the task started. A rebase or a merge of the base moves the merge-base past
   * the creation point, and the merge-base is then kept, as before.
   */
  private async getMergeBase(git: GitClient, baseBranch: string): Promise<string> {
    const cached = this.mergeBaseCache.get(baseBranch);
    if (cached) return cached;

    // A repository that had no commits a moment ago most likely still has none,
    // and nothing is cached for it, so every diff there would run the four
    // reads below only to fail each one. One read answers it instead.
    if (this.headWasUnborn) {
      if (await isHeadUnborn(git)) return EMPTY_TREE_HASH;
      this.headWasUnborn = false;
    }

    // Started together: each is a git child, and the Changes panel waits on
    // this before its first paint.
    const [remoteBase, creationPoint] = await Promise.all([
      mergeBaseOf(git, `origin/${baseBranch}`, 'HEAD'),
      branchCreationPoint(git),
    ]);
    // Try origin ref first - local branch may be stale if repo hasn't pulled recently.
    // Fall back to local ref (works for repos without a remote, or non-standard remote names).
    const refBase = remoteBase ?? await mergeBaseOf(git, baseBranch, 'HEAD');

    // Neither ref exists (e.g. repo uses 'master' not 'main') - fall back to the
    // creation point, else HEAD, so the panel still shows uncommitted changes.
    let forkPoint = refBase ?? 'HEAD';
    // The common case is a branch never rebased, whose creation point IS the
    // merge-base and costs no further call. Otherwise the creation point wins
    // only when it is on HEAD's history AND past the merge-base.
    if (creationPoint && creationPoint !== refBase
      && await mergeBaseOf(git, creationPoint, 'HEAD') === creationPoint
      && (refBase === null || await mergeBaseOf(git, refBase, creationPoint) === refBase)) {
      forkPoint = creationPoint;
    }
    // A repository with no commits yet: HEAD names nothing, and `git diff HEAD`
    // exits 128 (Sentry DESKTOP-4A, the panel's default scope on every such
    // project). The empty tree stands in, so the panel shows the working tree.
    // Not cached, as `resolveParentRef` leaves its own fallback: the first
    // commit ends this state, and a service outlives it.
    if (forkPoint === 'HEAD' && await isHeadUnborn(git)) {
      this.headWasUnborn = true;
      return EMPTY_TREE_HASH;
    }
    this.mergeBaseCache.set(baseBranch, forkPoint);
    return forkPoint;
  }

  /**
   * Resolve the `git diff` arguments + untracked policy for a scope.
   * - `working`: working tree vs index (`git diff`); include untracked new files.
   * - `staged`: index vs HEAD (`git diff --cached`); exclude untracked (not staged).
   * - `branch`: working tree vs the merge-base of base..HEAD; include untracked.
   *   When on the base branch itself the merge-base resolves to HEAD, so this
   *   shows only uncommitted working-tree changes.
   */
  private async resolveScopeDiffArgs(
    git: GitClient,
    scope: GitDiffScope,
    baseBranch: string,
  ): Promise<{ summaryArgs: string[]; nameStatusArgs: string[]; includeUntracked: boolean }> {
    if (scope === 'working') {
      return { summaryArgs: [], nameStatusArgs: ['--name-status'], includeUntracked: true };
    }
    if (scope === 'staged') {
      return { summaryArgs: ['--cached'], nameStatusArgs: ['--cached', '--name-status'], includeUntracked: false };
    }
    const mergeBase = await this.getMergeBase(git, baseBranch);
    return { summaryArgs: [mergeBase], nameStatusArgs: ['--name-status', mergeBase], includeUntracked: true };
  }

  /**
   * Resolve the `git diff` arguments for a single-commit diff (`<oid>^..<oid>`),
   * the history browser's commit-detail selection. Commit history is immutable,
   * so there is no untracked-files concept here.
   */
  private async resolveCommitDiffArgs(
    git: GitClient,
    commitOid: string,
  ): Promise<{ summaryArgs: string[]; nameStatusArgs: string[]; includeUntracked: boolean }> {
    const parentRef = await this.resolveParentRef(git, commitOid);
    return {
      summaryArgs: [parentRef, commitOid],
      nameStatusArgs: ['--name-status', parentRef, commitOid],
      includeUntracked: false,
    };
  }

  async getDiffFiles(input: GitDiffFilesInput): Promise<GitDiffFilesResult> {
    // The commit and range arrive over IPC and become `git diff` arguments, so
    // anything that is not a hash is refused before git sees it (an
    // `--output=...` would otherwise be read as an option).
    if (!isSafeRevisionInput(input)) throw new Error('Refused a diff request whose commit or range is not a commit hash');
    const git = gitAt(this.gitDirectory);
    const { baseBranch, commitOid, range } = input;
    const scope = input.scope ?? 'branch';

    const { summaryArgs, nameStatusArgs, includeUntracked } = commitOid
      ? await this.resolveCommitDiffArgs(git, commitOid)
      : range
        ? resolveRangeDiffArgs(range)
        : await this.resolveScopeDiffArgs(git, scope, baseBranch);

    // Run git commands in parallel for faster initial load.
    // git.status() fetches untracked files that git diff ignores - only needed
    // for the working/branch scopes (staged excludes untracked by definition).
    const [summary, nameStatusOutput, gitStatus] = await Promise.all([
      git.diffSummary(summaryArgs),
      git.diff(nameStatusArgs),
      includeUntracked ? git.status() : Promise.resolve(null),
    ]);
    const statusMap = parseNameStatus(nameStatusOutput);

    const files: GitDiffFileEntry[] = summary.files.map((file) => {
      const filePath = statusMap.has(file.file) ? file.file : renamedSummaryPath(file.file);
      const statusInfo = statusMap.get(filePath);
      const isBinary = file.binary;

      // Determine status: prefer --name-status, fall back to heuristic
      let status: GitDiffStatus = 'M';
      let oldPath: string | undefined;
      if (statusInfo) {
        status = statusInfo.status;
        oldPath = statusInfo.oldPath;
      } else if (!isBinary) {
        if (file.insertions > 0 && file.deletions === 0) status = 'A';
        else if (file.insertions === 0 && file.deletions > 0) status = 'D';
      }

      return {
        path: filePath,
        status,
        insertions: isBinary ? 0 : file.insertions,
        deletions: isBinary ? 0 : file.deletions,
        oldPath,
        binary: isBinary,
      };
    });

    // Merge untracked (new) files from git status. git diff only covers
    // tracked files, so newly created files need to come from status.not_added.
    // Skipped for the staged scope (gitStatus is null there - untracked files
    // are not in the index).
    const trackedPaths = new Set(files.map((file) => file.path));
    const untrackedPaths = gitStatus
      ? gitStatus.not_added.filter((filePath) => !trackedPaths.has(filePath))
      : [];

    const untrackedEntries = await this.countUntrackedEntries(untrackedPaths);

    // One push per entry. Spread as call arguments, the list throws RangeError once it
    // passes the stack, at about 125,000 entries, and one folder missing from .gitignore
    // lists that many (Sentry DESKTOP-5A).
    let untrackedInsertions = 0;
    for (const entry of untrackedEntries) {
      files.push(entry);
      untrackedInsertions += entry.insertions;
    }

    return {
      files,
      totalInsertions: summary.insertions + untrackedInsertions,
      totalDeletions: summary.deletions,
    };
  }

  /**
   * Counts inserted lines (and detects binary content) for every untracked
   * path relative to `gitDirectory`. Small untracked sets are counted inline
   * (cheap enough that a worker round-trip would only add latency); once the
   * aggregate size crosses UNTRACKED_OFFLOAD_THRESHOLD_BYTES, the batch is
   * delegated to the line-count worker so the scan never runs on the main
   * event loop. Falls back to inline counting if the worker is unavailable.
   * Every pass over the paths holds at most LINE_COUNT_CONCURRENCY files at once.
   * The worker answers in the paths' order, with no path in its entries.
   */
  private async countUntrackedEntries(untrackedPaths: string[]): Promise<GitDiffFileEntry[]> {
    if (untrackedPaths.length === 0) return [];

    // A project on an SSH host (#913): the files are on the host, so the host counts them. An answer that
    // could not come rejects, so a down link never reads as "no new lines".
    const remote = remoteGitRunnerFor(this.gitDirectory);
    if (remote) {
      const counts = await remote.countUntracked(untrackedPaths);
      return untrackedPaths.map((filePath, index) => ({ path: filePath, status: 'U' as const, insertions: counts[index].insertions, deletions: 0, binary: counts[index].binary }));
    }

    const absolutePaths = untrackedPaths.map((filePath) => path.join(this.gitDirectory, filePath));
    // The sizes only choose between counting here and in the worker, so the pass stops
    // reading them once their total is past the threshold, however many paths are left.
    let aggregateBytes = 0;
    await mapWithConcurrency(absolutePaths, LINE_COUNT_CONCURRENCY, async (absolutePath) => {
      if (aggregateBytes > UNTRACKED_OFFLOAD_THRESHOLD_BYTES) return;
      try {
        const stats = await fs.promises.stat(absolutePath);
        aggregateBytes += stats.size;
      } catch {
        // report-ok: a size only steers the choice between inline and worker counting. The
        // count that follows meets the same file and reports what is not a missing path.
      }
    });

    if (aggregateBytes > UNTRACKED_OFFLOAD_THRESHOLD_BYTES) {
      const workerEntries = await lineCountClient.countFiles(absolutePaths);
      if (workerEntries) {
        return workerEntries.map((entry, index) => ({
          path: untrackedPaths[index],
          status: 'U' as const,
          insertions: entry.insertions,
          deletions: 0,
          binary: entry.binary,
        }));
      }
      // Worker unavailable (not spawned, crashed, timed out) - fall through
      // to inline counting so the diff still resolves.
    }

    const counts = await countLinesInFiles(absolutePaths, firstOfEachFailure(reportUncountedFile));
    return counts.map((count, index) => ({
      path: untrackedPaths[index],
      status: 'U' as const,
      insertions: count.insertions,
      deletions: 0,
      binary: count.binary,
    }));
  }

  /**
   * Branch churn vs base (merge-base), including uncommitted + untracked
   * changes - the same scope the Changes panel shows. Reuses getMergeBase +
   * getDiffFiles so churn capture (git-stats-capture.ts) and the diff panel
   * share one merge-base implementation instead of two diverging copies.
   */
  async getChurnSummary(baseBranch: string): Promise<ChurnSummary> {
    const result = await this.getDiffFiles({ baseBranch, scope: 'branch', projectPath: this.gitDirectory });
    return {
      linesAdded: result.totalInsertions,
      linesRemoved: result.totalDeletions,
      filesChanged: result.files.length,
    };
  }

  async getFileContent(input: GitFileContentInput): Promise<GitFileContentResult> {
    const language = inferLanguage(input.filePath);
    if (!isSafeContentInput(input)) return { original: '', modified: '', language };
    const git = gitAt(this.gitDirectory);
    const { needsOriginal, needsModified } = sidesForStatus(input.status);

    // Fetch original and modified in parallel - independent I/O whose overlap
    // cuts latency for modified files (the common case) by ~30-50%.
    const remote = remoteGitRunnerFor(this.gitDirectory);
    const [original, modified] = await Promise.all([
      needsOriginal ? readSideAsText(git, remote, () => this.resolveOriginalSource(git, input)) : '',
      needsModified ? readSideAsText(git, remote, () => resolveModifiedSource(input)) : '',
    ]);

    return { original, modified, language };
  }

  /**
   * Both sides of a changed image as bytes, for the Changes panel's image
   * view. Same per-scope revisions as {@link getFileContent}; only the readers
   * differ. A side the caller already holds is answered `unchanged` without
   * being read, and a side over IMAGE_PREVIEW_MAX_BYTES is never read into
   * memory or sent over IPC: a git object stops at its header (one
   * `cat-file --batch` process, see git-object-reader.ts), a working-tree file
   * at its `stat`.
   */
  async getImageContent(input: GitFileImageInput): Promise<GitImageContentResult> {
    const { needsOriginal, needsModified } = sidesForStatus(input.status);
    if (!isSafeContentInput(input)) {
      return { original: needsOriginal ? { kind: 'unreadable' } : null, modified: needsModified ? { kind: 'unreadable' } : null };
    }
    const git = gitAt(this.gitDirectory);
    const known = input.knownFingerprints;

    const remote = remoteGitRunnerFor(this.gitDirectory);
    const [original, modified] = await Promise.all([
      needsOriginal ? readSideAsImage(this.gitDirectory, remote, () => this.resolveOriginalSource(git, input), known?.original) : null,
      needsModified ? readSideAsImage(this.gitDirectory, remote, () => resolveModifiedSource(input), known?.modified) : null,
    ]);

    return { original, modified };
  }

  /**
   * Resolve the "original" (left) side per scope. The revision is joined with
   * `:path`: '' yields ":path" (the staged/index blob), 'HEAD' yields
   * "HEAD:path", and the merge-base yields "<base>:path". A commit selection
   * overrides scope entirely: original is that commit's parent tree. A rename
   * reads the left side from its old path.
   *   commit  -> <oid>^ (or the empty tree for a root commit)
   *   range   -> its base (vs its head)
   *   working -> index   (vs working tree on disk)
   *   staged  -> HEAD    (vs the index blob)
   *   branch  -> base    (vs working tree on disk)
   */
  private async resolveOriginalSource(git: GitClient, input: GitFileContentInput): Promise<FileSideSource> {
    const scope = input.scope ?? 'branch';
    const showPath = input.oldPath ?? input.filePath;
    let revision: string;
    if (input.commitOid) revision = await this.resolveParentRef(git, input.commitOid);
    else if (input.range) revision = input.range.base;
    else if (scope === 'working') revision = '';
    else if (scope === 'staged') revision = 'HEAD';
    else revision = await this.getMergeBase(git, input.baseBranch);
    return { kind: 'revision', spec: `${revision}:${showPath}` };
  }
}

/**
 * Where one side of a changed file lives: a git object (`<rev>:<path>`, or
 * `:<path>` for the index blob) or a file in the working tree.
 */
type FileSideSource =
  | { kind: 'revision'; spec: string }
  | { kind: 'disk'; absolutePath: string; relativePath: string };

/** Added and Untracked files have no original side; Deleted files have no modified side. */
function sidesForStatus(status: GitDiffStatus): { needsOriginal: boolean; needsModified: boolean } {
  return { needsOriginal: status !== 'A' && status !== 'U', needsModified: status !== 'D' };
}

/**
 * A path from the diff list: relative, with no `..` segment, so a read can
 * never leave the worktree. A drive-relative `C:name` is refused too: Windows
 * cannot hold such a name, so no diff lists one. A colon later in a name is
 * left alone, since it is a legal file name on POSIX.
 */
function isRepoRelativePath(filePath: string): boolean {
  if (filePath === '' || path.posix.isAbsolute(filePath) || path.win32.isAbsolute(filePath)) return false;
  if (/^[A-Za-z]:/.test(filePath)) return false;
  return !filePath.split(/[\\/]/).includes('..');
}

const COMMIT_OID_PATTERN = /^[0-9a-f]{4,64}$/i;

/** A range's ends are always full hashes (SHA-1 or SHA-256): the resolver hands them out whole. */
const FULL_OID_PATTERN = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/**
 * The `git diff` arguments for a fixed span of history (`base..head`). Both
 * ends are commits, so there is no working tree and no untracked file in it.
 */
function resolveRangeDiffArgs(range: GitDiffRange): { summaryArgs: string[]; nameStatusArgs: string[]; includeUntracked: boolean } {
  return {
    summaryArgs: [range.base, range.head],
    nameStatusArgs: ['--name-status', range.base, range.head],
    includeUntracked: false,
  };
}

/** A commit is a hash; a range is two full hashes. Either may be absent. */
function isSafeRevisionInput(input: { commitOid?: string; range?: GitDiffRange }): boolean {
  if (input.commitOid !== undefined && !COMMIT_OID_PATTERN.test(input.commitOid)) return false;
  if (input.range !== undefined && !(FULL_OID_PATTERN.test(input.range.base) && FULL_OID_PATTERN.test(input.range.head))) return false;
  return true;
}

/**
 * The content readers take their paths and commit from the caller, the
 * renderer over IPC or the phone through the mobile bridge, and join the
 * paths onto the worktree. Every legitimate input names a file the diff list
 * reported and a commit or range from the history, so anything else is
 * refused before any read.
 */
function isSafeContentInput(input: GitFileContentInput): boolean {
  if (!isRepoRelativePath(input.filePath)) return false;
  if (input.oldPath !== undefined && !isRepoRelativePath(input.oldPath)) return false;
  return isSafeRevisionInput(input);
}

/**
 * The "modified" (right) side reads from disk for working/branch, from the
 * staged index blob for the staged scope, and from the commit tree itself
 * (never disk) for a commit selection or a range - history is immutable.
 */
function resolveModifiedSource(input: GitFileContentInput): FileSideSource {
  if (input.commitOid) return { kind: 'revision', spec: `${input.commitOid}:${input.filePath}` };
  if (input.range) return { kind: 'revision', spec: `${input.range.head}:${input.filePath}` };
  if ((input.scope ?? 'branch') === 'staged') return { kind: 'revision', spec: `:${input.filePath}` };
  const workingDirectory = input.worktreePath ?? input.projectPath;
  return { kind: 'disk', absolutePath: path.join(workingDirectory, input.filePath), relativePath: input.filePath };
}

/**
 * Whether a path, or what a symlink there points at, is a regular file. git lists an
 * untracked symlink whatever it points at, and reading one to a FIFO holds a libuv thread
 * until something writes to it, so nothing else is opened. Rejects for a path that is gone.
 */
async function isRegularFile(absolutePath: string): Promise<boolean> {
  return (await fs.promises.stat(absolutePath)).isFile();
}

/** Where a side lives. The original side can need git to say (a merge base, a parent commit), so it may be async. */
type SideSourceResolver = () => FileSideSource | Promise<FileSideSource>;

/**
 * Any failure (missing object, missing file, unresolvable merge base) reads as empty text. The one exception is
 * a host that could not be asked (#913): that rejects, so the panel says so instead of showing an empty file.
 */
async function readSideAsText(git: GitClient, remote: RemoteGitRunner | null, resolveSource: SideSourceResolver): Promise<string> {
  try {
    const source = await resolveSource();
    if (source.kind === 'revision') return await git.show([source.spec]);
    if (remote) {
      const file = await remote.readWorkingFile(source.relativePath, REMOTE_TEXT_MAX_BYTES);
      return file.kind === 'bytes' ? file.bytes.toString('utf8') : '';
    }
    if (!await isRegularFile(source.absolutePath)) return '';
    return await fs.promises.readFile(source.absolutePath, 'utf-8');
  } catch (error) {
    if (error instanceof RemoteGitUnavailableError) throw error;
    return '';
  }
}

/**
 * A working-tree fingerprint taken this soon after the file's last write is
 * never trusted. Git's racy-entry rule: a second write inside the same
 * timestamp tick (a coarse filesystem, or an agent regenerating a screenshot
 * twice in one burst) keeps both size and modified time, so a fingerprint
 * recorded between the two writes would match the second one and keep showing
 * the first image for good. What counts is when the caller's copy was read,
 * not when it is compared, so a side read inside the window carries
 * RACY_FINGERPRINT_SUFFIX, which no fresh fingerprint ends in: the next
 * refresh reads it again, by then outside the window.
 */
export const RECENT_WRITE_WINDOW_MS = 2000;
export const RACY_FINGERPRINT_SUFFIX = ':racy';

/** A blob id names its exact bytes, so a match on it is always safe to trust. */
const BLOB_FINGERPRINT_PREFIX = 'blob:';

/**
 * One side of an image. A side that does not exist where the scope looks
 * (no such object, no such file) reads unreadable quietly; any other failure
 * also reads unreadable but is logged, since it means git or the disk failed.
 * A host that could not be asked (#913) rejects, as `readSideAsText` does, so the panel keeps what it showed.
 */
async function readSideAsImage(
  gitDirectory: string,
  remote: RemoteGitRunner | null,
  resolveSource: SideSourceResolver,
  knownFingerprint: string | undefined,
): Promise<GitImageSide> {
  try {
    const source = await resolveSource();
    if (source.kind === 'revision') return await readRevisionImage(gitDirectory, source.spec, knownFingerprint);
    return remote
      ? await readRemoteWorkingTreeImage(remote, source.relativePath, knownFingerprint)
      : await readWorkingTreeImage(source.absolutePath, knownFingerprint);
  } catch (error) {
    if (error instanceof RemoteGitUnavailableError) throw error;
    // readGitObject's rejections carry no `code`, so git failing to start is logged.
    if (!isMissingPathError(error)) console.warn('[DIFF] Could not read an image side:', error);
    return { kind: 'unreadable' };
  }
}

async function readRevisionImage(gitDirectory: string, spec: string, knownFingerprint: string | undefined): Promise<GitImageSide> {
  const knownObjectId = knownFingerprint?.startsWith(BLOB_FINGERPRINT_PREFIX)
    ? knownFingerprint.slice(BLOB_FINGERPRINT_PREFIX.length)
    : undefined;
  const read = await readGitObject(gitDirectory, spec, { knownObjectId, maxBytes: IMAGE_PREVIEW_MAX_BYTES });
  if (read.kind === 'missing') return { kind: 'unreadable' };
  const fingerprint = `${BLOB_FINGERPRINT_PREFIX}${read.objectId}`;
  if (read.kind === 'unchanged') return { kind: 'unchanged', fingerprint };
  if (read.kind === 'too-large') return { kind: 'too-large', size: read.size, fingerprint };
  return imageSideFromBytes(read.bytes, fingerprint);
}

async function readWorkingTreeImage(absolutePath: string, knownFingerprint: string | undefined): Promise<GitImageSide> {
  const stats = await fs.promises.stat(absolutePath);
  // A FIFO or a socket behind an image's name is never opened (`isRegularFile`).
  if (!stats.isFile()) return { kind: 'unreadable' };
  const settledFingerprint = `file:${stats.size}:${stats.mtimeMs}`;
  // The comparison checks the window too, which only matters if the clock
  // stepped back since the caller's copy was read.
  const writtenRecently = Date.now() - stats.mtimeMs < RECENT_WRITE_WINDOW_MS;
  if (settledFingerprint === knownFingerprint && !writtenRecently) return { kind: 'unchanged', fingerprint: settledFingerprint };
  const fingerprint = writtenRecently ? `${settledFingerprint}${RACY_FINGERPRINT_SUFFIX}` : settledFingerprint;
  if (stats.size > IMAGE_PREVIEW_MAX_BYTES) return { kind: 'too-large', size: stats.size, fingerprint };
  // No encoding: the bytes must arrive untouched. Electron delivers a Buffer
  // to the renderer as a Uint8Array.
  return imageSideFromBytes(await fs.promises.readFile(absolutePath), fingerprint);
}

/**
 * A working-tree image on an SSH host (#913), with the same fingerprint and racy-window rules as a local file.
 * The host reports a modified time in whole seconds, which is finer than the window that matters (two seconds).
 */
async function readRemoteWorkingTreeImage(remote: RemoteGitRunner, relativePath: string, knownFingerprint: string | undefined): Promise<GitImageSide> {
  const file = await remote.readWorkingFile(relativePath, IMAGE_PREVIEW_MAX_BYTES);
  if (file.kind === 'missing') return { kind: 'unreadable' };
  const size = file.kind === 'bytes' ? file.bytes.length : file.size;
  const settledFingerprint = `file:${size}:${file.mtimeMs}`;
  const writtenRecently = Date.now() - file.mtimeMs < RECENT_WRITE_WINDOW_MS;
  if (settledFingerprint === knownFingerprint && !writtenRecently) return { kind: 'unchanged', fingerprint: settledFingerprint };
  const fingerprint = writtenRecently ? `${settledFingerprint}${RACY_FINGERPRINT_SUFFIX}` : settledFingerprint;
  if (file.kind === 'too-large') return { kind: 'too-large', size: file.size, fingerprint };
  return imageSideFromBytes(file.bytes, fingerprint);
}

function imageSideFromBytes(bytes: Buffer, fingerprint: string): GitImageSide {
  if (isGitLfsPointer(bytes)) return { kind: 'lfs-pointer', size: bytes.length, fingerprint };
  return { kind: 'bytes', size: bytes.length, bytes, fingerprint };
}

/**
 * An untracked file main could not count for a reason other than being gone: a
 * full descriptor table, a file another program holds, a read the disk failed.
 * It still lists, with no lines. Unreported, it reads as an empty file and
 * nothing says the count failed.
 */
function reportUncountedFile(error: unknown): void {
  gitWorktreeReporter.report(error, {
    tags: { stage: 'untracked_count' },
    // report-warning: the file still lists in Changes; only its line count is missing.
    level: 'warning',
  });
}

/** Branch churn against its base, as `getChurnSummary` counts it. */
export interface ChurnSummary {
  linesAdded: number;
  linesRemoved: number;
  filesChanged: number;
}
