import fs from 'node:fs';
import path from 'node:path';
import { gitDirPointerIn } from '../../shared/git-file-pointer';
import { execFileAsync, execRunFailureOf } from '../../utility-process/off-main-exec';

/**
 * Hide Kangentic-written agent runtime files from git.
 *
 * Several agent CLIs have no per-spawn settings flag, so their event hooks
 * and MCP wiring (sometimes carrying the per-launch `X-Kangentic-Token`)
 * must live in the WORKSPACE (`.agents/`, `.gemini/`, `.qwen/`, `.factory/`,
 * `.grok/`, ...). During a live session those files show up as untracked in
 * `git status` - polluting the Changes pane and, far worse, riding along
 * with any `git add -A` an agent runs, which would land the token in git
 * history.
 *
 * `.git/info/exclude` is the local, never-committed ignore file, and for a
 * worktree it resolves to the repository's COMMON git dir, so one seeding
 * covers every worktree of the repo. Ignore rules only affect UNTRACKED
 * files, which gives exactly the wanted semantics: files Kangentic created
 * vanish from status and `add -A`, while a user's own TRACKED files keep
 * their normal git visibility. The created-by-us carve-out for shared-name
 * files (a settings file the user may own and commit) is caller-side
 * policy: an adapter excludes such a file only when Kangentic is about to
 * create it, checked with `fs.existsSync` BEFORE its write.
 *
 * `settingsBaseDirectory` is the worktree side of that carve-out: it reads
 * git's answer on whether a settings file is the branch's own or one Kangentic
 * wrote.
 */

const EXCLUDE_MARKER = '# kangentic: agent runtime files (local ignore, safe to remove)';

// Any prior Kangentic marker line (including the legacy adapter-branded
// "# kangentic: antigravity adapter runtime files ..." one) counts as
// "marker already present", so re-seeding never stacks a second marker.
const EXCLUDE_MARKER_PREFIX = '# kangentic:';

/**
 * This checkout's own git directory: `.git` itself, or in a worktree the
 * private folder its `.git` FILE names (`gitdir: <path>`). Returns null when
 * `directory` is not a git checkout.
 */
export function resolveGitDir(directory: string): string | null {
  const dotGit = path.join(directory, '.git');
  try {
    const stats = fs.statSync(dotGit);
    if (stats.isDirectory()) return dotGit;
    const gitDirectory = gitDirPointerIn(fs.readFileSync(dotGit, 'utf-8'));
    return gitDirectory === null ? null : path.resolve(directory, gitDirectory);
  } catch {
    // report-ok: ENOENT when the folder has no .git entry. An unreadable one reads as no
    // checkout too, which skips the exclude seeding; `readFileTracking` never trusts it alone.
    return null;
  }
}

/**
 * Resolve the directory whose `info/exclude` this checkout reads, following
 * the worktree indirection: a worktree's gitdir has a `commondir` file that
 * points at the repository's shared `.git`. Returns null when `directory` is
 * not a git checkout (spawns outside a repo simply skip the exclude seeding).
 */
export function resolveGitCommonDir(directory: string): string | null {
  const gitDir = resolveGitDir(directory);
  if (!gitDir) return null;

  try {
    const commonDirPointer = path.join(gitDir, 'commondir');
    if (fs.existsSync(commonDirPointer)) {
      const pointer = fs.readFileSync(commonDirPointer, 'utf-8').trim();
      return path.resolve(gitDir, pointer);
    }
  } catch {
    // report-ok: an unreadable commondir pointer falls back to the gitdir itself.
  }
  return gitDir;
}

/**
 * How long the tracked check waits on git before it gives up. The git process
 * starts in the pty host, behind whatever else is starting there, so the bound
 * covers a busy launch and still ends a git that hangs.
 */
const TRACKED_CHECK_TIMEOUT_MS = 5000;

/** The exit status of `git ls-files --error-unmatch` for a path the index does not hold. */
const UNTRACKED_EXIT_STATUS = 1;

/** Git's exit status for a fatal error: no repository, or a repository it refused. */
const GIT_FATAL_EXIT_STATUS = 128;

/**
 * Whether no `.git` entry exists in `directory` or any folder above it, the walk
 * git itself makes. Any answer other than a missing entry (a `.git` that is
 * there, or one that cannot be read) reads as false.
 */
function hasNoGitEntryAbove(directory: string): boolean {
  let current = path.resolve(directory);
  for (;;) {
    try {
      fs.lstatSync(path.join(current, '.git'));
      return false;
    } catch (error) {
      // report-ok: ENOENT and ENOTDIR are the answer being read; anything else is a `.git` this cannot rule out.
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return false;
    }
    const parent = path.dirname(current);
    if (parent === current) return true;
    current = parent;
  }
}

/**
 * What git said about a file. `unknown` is every answer that is not about the
 * file: git refused the checkout, timed out or would not start.
 */
export type FileTracking = 'tracked' | 'untracked' | 'unknown';

/** What git said about a folder's `<settingsFolder>/settings.json`. */
export type SettingsFileTracking = FileTracking;

/**
 * Ask git whether it tracks `relativePath` (forward-slashed) under `cwd`.
 *
 * `untracked` only when nothing tracks the file: exit 1, git's own answer, or
 * exit 128 where no `.git` exists in `cwd` or any folder above it. Exit 128
 * from a checkout, a project in a repository's subfolder included, is git
 * refusing it (dubious ownership, a corrupt index), not an answer about the
 * file, and a timeout or a git that will not start has no exit status at all,
 * so those read `unknown`. A caller that would delete the file on `untracked`
 * keeps it on `unknown`. Never rejects.
 *
 * Asynchronous, through `execFileAsync`, so the git process starts in the pty
 * host, and bounded by `TRACKED_CHECK_TIMEOUT_MS`.
 */
export async function readFileTracking(cwd: string, relativePath: string): Promise<FileTracking> {
  try {
    await execFileAsync('git', ['ls-files', '--error-unmatch', '--', relativePath], {
      cwd,
      timeout: TRACKED_CHECK_TIMEOUT_MS,
      windowsHide: true,
    });
    return 'tracked';
  } catch (error) {
    // report-ok: git's exit status is the answer being read, and every other failure reads `unknown`.
    const failure = execRunFailureOf(error);
    if (failure.kind !== 'exit_code') return 'unknown';
    if (failure.exitCode === UNTRACKED_EXIT_STATUS) return 'untracked';
    return failure.exitCode === GIT_FATAL_EXIT_STATUS && hasNoGitEntryAbove(cwd) ? 'untracked' : 'unknown';
  }
}

/**
 * Ask git whether it tracks `cwd`'s `<settingsFolder>/settings.json`
 * (`readFileTracking`). This used to be an `execFileSync` inside the command
 * build, which held main for the whole git run on every worktree spawn of an
 * agent with no settings flag.
 */
export function readSettingsFileTracking(cwd: string, settingsFolder: string): Promise<SettingsFileTracking> {
  // A git pathspec is forward-slashed on every platform.
  return readFileTracking(cwd, `${settingsFolder}/settings.json`);
}

/**
 * The folder whose `<settingsFolder>/settings.json` a session's merged settings
 * start from, for an agent with no per-spawn settings flag, which writes the
 * merge over the file in `cwd`.
 *
 * In a worktree the merge writes the worktree's copy, so a copy git tracks is
 * the branch's own and starts the merge. Starting from the project root instead
 * replaces it with the root's, and `removeHooks` strips only Kangentic's
 * entries, so the root's content stays in the branch's working tree where
 * `git add -A` can commit it. A copy git does not track is what an earlier
 * spawn wrote, so the merge starts from the root, which keeps a root edit
 * reaching the worktree. Existence cannot separate the two: after a first spawn
 * the file is always there.
 *
 * `tracking` is git's answer for `cwd`, read ahead of the command build
 * (`SettingsTrackingLedger`), because a command build is synchronous and the
 * answer takes a git process. The root is chosen only on `untracked`. Anything
 * else, a missing answer included, keeps the worktree's copy, because the root
 * there is the overwrite this exists to stop. Keeping the copy costs only a
 * root edit that reaches the worktree later.
 */
export function settingsBaseDirectory(
  cwd: string,
  projectRoot: string,
  settingsFolder: string,
  tracking: SettingsFileTracking | undefined,
): string {
  if (cwd === projectRoot || !fs.existsSync(path.join(cwd, settingsFolder, 'settings.json'))) return projectRoot;
  return tracking === 'untracked' ? projectRoot : cwd;
}

/**
 * Git's answer about a settings file, per working folder, between the step
 * that can wait for it and the command build that reads it.
 *
 * Every path that builds an agent command awaits the adapter's `ensureTrust`
 * for the same folder first (.claude/rules/spawn-entry-point-parity.md), so
 * the adapter refreshes there and its builder reads here.
 */
export class SettingsTrackingLedger {
  private readonly answers = new Map<string, SettingsFileTracking>();

  constructor(private readonly settingsFolder: string) {}

  /**
   * Ask git about `cwd`'s settings file and keep the answer for the command
   * build that follows. A folder with no settings file needs no answer, since
   * the project root starts its merge either way. Never rejects.
   */
  async refresh(cwd: string): Promise<void> {
    if (!fs.existsSync(path.join(cwd, this.settingsFolder, 'settings.json'))) {
      this.answers.delete(cwd);
      return;
    }
    this.answers.set(cwd, await readSettingsFileTracking(cwd, this.settingsFolder));
  }

  /** The folder a session's merged settings start from (`settingsBaseDirectory`). */
  baseDirectory(cwd: string, projectRoot: string): string {
    return settingsBaseDirectory(cwd, projectRoot, this.settingsFolder, this.answers.get(cwd));
  }
}

/** A checkout's `info/exclude` file and its current text ('' when it has none yet). */
interface ExcludeFile {
  excludePath: string;
  content: string;
}

/**
 * Read the exclude file `directory` uses, or null when it is not a git checkout.
 * Throws on any read failure but a missing file, so a file that is there and
 * cannot be read is never taken for an empty one and appended to again.
 */
function readExcludeFile(directory: string): ExcludeFile | null {
  const commonDir = resolveGitCommonDir(directory);
  if (!commonDir) return null;
  const excludePath = path.join(commonDir, 'info', 'exclude');
  let content = '';
  try {
    content = fs.readFileSync(excludePath, 'utf-8');
  } catch (error) {
    // report-ok: ENOENT when the repository has no exclude file yet, which the append creates; anything else is rethrown.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  return { excludePath, content };
}

/** Append `lines` to the exclude file on lines of their own. */
function appendExcludeLines(file: ExcludeFile, lines: string[]): void {
  fs.mkdirSync(path.dirname(file.excludePath), { recursive: true });
  const needsNewline = file.content.length > 0 && !file.content.endsWith('\n');
  fs.appendFileSync(file.excludePath, `${needsNewline ? '\n' : ''}${lines.join('\n')}\n`);
}

/**
 * Append `patterns` to the checkout's `.git/info/exclude` under a marker
 * comment, skipping ones already present. Best-effort and never throws: a
 * failure only means the runtime files stay visible in git status, exactly
 * the pre-seeding behavior.
 */
export function ensureLocalGitExcludes(directory: string, patterns: string[]): void {
  try {
    const file = readExcludeFile(directory);
    if (!file) return;

    const existingLines = new Set(file.content.split('\n').map((line) => line.trim()));
    const missing = patterns.filter((pattern) => !existingLines.has(pattern));
    if (missing.length === 0) return;

    const hasMarker = [...existingLines].some((line) => line.startsWith(EXCLUDE_MARKER_PREFIX));
    appendExcludeLines(file, (hasMarker ? [] : [EXCLUDE_MARKER]).concat(missing));
  } catch (error) {
    // report-ok: a read-only .git only leaves the runtime files visible in git status.
    console.error('[git-exclude] Failed to seed .git/info/exclude', error);
  }
}

/**
 * Append `marker` and `patterns` to the checkout's `.git/info/exclude` once.
 *
 * The marker line is the record that the block was written: while a line equal
 * to it is in the file, nothing is added, so a pattern the user deleted stays
 * deleted. Deleting the marker as well asks for the block again. The match is
 * the whole line, never the `# kangentic:` prefix `ensureLocalGitExcludes`
 * reads, because that one is written by agent spawns too.
 *
 * A marker that starts `# kangentic:` also counts as one for
 * `ensureLocalGitExcludes`, so an agent spawn after this block appends its
 * runtime patterns below it without a marker of its own. Git reads them the
 * same, and `removeLocalGitExcludeBlock` stops at the first line that is not
 * one of `patterns`, so they stay.
 *
 * Throws on a read or write failure; the caller decides what a miss costs.
 */
export function seedLocalGitExcludesOnce(directory: string, marker: string, patterns: string[]): void {
  const file = readExcludeFile(directory);
  if (!file) return;
  if (file.content.split('\n').some((line) => line.trim() === marker)) return;
  appendExcludeLines(file, [marker, ...patterns]);
}

/**
 * Remove the block `seedLocalGitExcludesOnce` wrote from the checkout's
 * `.git/info/exclude`: each `marker` line and the lines right after it that
 * equal one of `patterns`. A pattern line anywhere else is the user's or an
 * agent spawn's, and stays, as does the rest of the file. Throws on a read or
 * write failure.
 */
export function removeLocalGitExcludeBlock(directory: string, marker: string, patterns: string[]): void {
  const file = readExcludeFile(directory);
  if (!file || file.content.length === 0) return;
  const blockPatterns = new Set(patterns);
  const kept: string[] = [];
  let inBlock = false;
  for (const line of file.content.split('\n')) {
    const trimmed = line.trim();
    if (trimmed === marker) {
      inBlock = true;
      continue;
    }
    if (inBlock && blockPatterns.has(trimmed)) continue;
    inBlock = false;
    kept.push(line);
  }
  const next = kept.join('\n');
  if (next !== file.content) fs.writeFileSync(file.excludePath, next);
}
