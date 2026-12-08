import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createSerialLock } from '../../shared/relocation-utils';
import { cliHomeDir, type CliPlace } from '../../shared/cli-target';

/**
 * The lock every Kangentic read-modify-write of `~/.claude.json` runs under.
 *
 * Two layers, because two kinds of writer race on that file:
 *
 * 1. Kangentic's own writers (worktree trust, MCP server trust, the diff-panel
 *    key, project relocation) are serialized in-process by a promise chain, so
 *    two spawns in the same tick cannot interleave their reads and writes.
 * 2. Claude Code itself writes the same file from every running session, under
 *    `~/.claude.json.lock` (proper-lockfile semantics: a directory made with
 *    `mkdir`, stale after 10 s). One of those writes is the withdrawal of the
 *    fullscreen boot canary (`fullscreenBootPending[pid]`) on a graceful exit.
 *    A Kangentic write that read the file before that withdrawal and wrote
 *    after it resurrects the record, and a resurrected record for a pid that
 *    is gone at the next launch is a strike against the fullscreen renderer.
 *    So the in-process chain takes Claude's lock too, and every writer reads
 *    inside it.
 *
 * `proper-lockfile` itself is not a runtime dependency (it reaches
 * node_modules only through electron-builder), so the protocol is
 * reimplemented here: `mkdirSync` acquires; on `EEXIST` a lock older than
 * `CLAUDE_JSON_LOCK_STALE_MS` is removed as abandoned and retried at once,
 * otherwise the caller waits a short ladder and retries until the budget is
 * spent, which is sized so any abandoned lock ages past stale before it runs
 * out. On the budget the writer gets an `ELOCKED` error and skips its write,
 * which is Claude's own policy on a final `ELOCKED`: one trust prompt or one
 * open diff panel in that session costs less than the lost update.
 *
 * On Windows a `mkdir` of a lock directory another holder just removed fails
 * with `EPERM` (sometimes `EACCES`) while the removal is still pending.
 * proper-lockfile retries every acquire error, so Claude rides that out, and so
 * does this: those two codes wait on the same ladder as a held lock, skip the
 * stale check (a stat of a delete-pending entry can fail too), and end as
 * `ELOCKED` on the budget. Thrown as final, it left a task paused after a
 * restart (Sentry DESKTOP-73). Any other code, and these codes elsewhere, throw.
 * The code alone cannot tell a pending delete from a real permission denial,
 * so a denial on Windows also waits the budget out. Its `ELOCKED` then names
 * the refused code in the message and carries the mkdir error as `cause`.
 */

export const CLAUDE_JSON_LOCK_STALE_MS = 10_000;
export const CLAUDE_JSON_LOCK_BUDGET_MS = 12_000;
const RETRY_LADDER_MS = [50, 100, 200, 400, 800];
const RETRY_CAP_MS = 1000;

export class ClaudeJsonLockError extends Error {
  readonly code = 'ELOCKED';
  readonly lockPath: string;

  /** `refusal` is the last attempt's mkdir error when Windows refused it rather than a holder keeping the lock. */
  constructor(lockPath: string, refusal: NodeJS.ErrnoException | null = null) {
    super(
      refusal
        ? `Lock file could not be taken (mkdir refused: ${refusal.code}): ${lockPath}`
        : `Lock file is already being held: ${lockPath}`,
      refusal ? { cause: refusal } : undefined,
    );
    this.name = 'ClaudeJsonLockError';
    this.lockPath = lockPath;
  }
}

export function isClaudeJsonLockError(error: unknown): error is ClaudeJsonLockError {
  return error instanceof ClaudeJsonLockError;
}

/** `~/.claude`: the home Claude uses when no `CLAUDE_CONFIG_DIR` is set. */
export function builtinClaudeHomeDir(): string {
  return path.join(os.homedir(), '.claude');
}

/**
 * Claude's own home on this machine: the folder an inherited `CLAUDE_CONFIG_DIR` names, else
 * `~/.claude`. A user who runs Claude with that variable keeps everything there, so Kangentic
 * reads and writes there too. Read per call, so a test or a user that changes it is not shadowed.
 * One that names this instance's own accounts folder (Kangentic started from an account
 * session's terminal) is dropped from the environment at boot (`inherited-home-env.ts`), so it
 * never reaches here (Sentry DESKTOP-4R). One that names another instance's accounts folder, a
 * `/preview` with its own data folder, is kept.
 */
export function claudeHomeDir(): string {
  const inherited = process.env.CLAUDE_CONFIG_DIR?.trim();
  return inherited ? path.resolve(inherited) : builtinClaudeHomeDir();
}

/**
 * True when `home` is `~/.claude` itself. Windows paths compare without case, so a config dir
 * spelled with another drive-letter or folder case is still the default home.
 */
export function isDefaultClaudeHome(home: string): boolean {
  const resolved = path.resolve(home);
  const defaultHome = path.join(os.homedir(), '.claude');
  return process.platform === 'win32' ? resolved.toLowerCase() === defaultHome.toLowerCase() : resolved === defaultHome;
}

/** `~/.claude.json` sits beside `~/.claude`; under a config dir, it sits inside it. */
export function claudeStatePathForHome(home: string): string {
  return isDefaultClaudeHome(home)
    ? path.join(os.homedir(), '.claude.json')
    : path.join(home, '.claude.json');
}

/**
 * The `.claude.json` a Claude CLI reads: this machine's (`~/.claude.json`, or the one inside an
 * inherited `CLAUDE_CONFIG_DIR`), or for a Claude installed in a WSL distro, the distro's,
 * through its share. Claude in the distro locks it with `mkdir` the same way, and a `mkdir`
 * through the share is one in the distro, so the lock below holds across the two.
 *
 * It used to be `~/.claude.json` whatever the variable said, so for a user with their own
 * config dir Kangentic's trust and diff-panel writes landed in a file their Claude never read.
 */
export function claudeJsonPath(place: CliPlace | null = null): string {
  // For a host this is this computer's mirror of it, never the host's own file: the host's is edited
  // through its helper (`ensureRemoteClaudeSpawnConfig`), so no writer here may treat this path as it.
  return place ? path.join(cliHomeDir(place), '.claude.json') : claudeStatePathForHome(claudeHomeDir());
}

export function claudeJsonLockPath(place: CliPlace | null = null): string {
  return `${claudeJsonPath(place)}.lock`;
}

export interface ClaudeJsonFileLockOptions {
  staleMs?: number;
  budgetMs?: number;
}

function retryDelayMs(attempt: number): number {
  return attempt < RETRY_LADDER_MS.length ? RETRY_LADDER_MS[attempt] : RETRY_CAP_MS;
}

function delay(durationMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, durationMs));
}

function isStaleLock(lockPath: string, staleMs: number): boolean {
  try {
    return Date.now() - fs.statSync(lockPath).mtimeMs > staleMs;
  } catch {
    // Released between the failed mkdir and the stat: not stale, just gone.
    return false;
  }
}

/** A Windows `mkdir` refused because the directory is still pending deletion. */
function isWindowsPendingDelete(code: string | undefined): boolean {
  return process.platform === 'win32' && (code === 'EPERM' || code === 'EACCES');
}

/**
 * Take `~/.claude.json.lock`. Resolves holding it; rejects with
 * `ClaudeJsonLockError` when the budget runs out while a live holder keeps it,
 * or while Windows keeps refusing the `mkdir` with `EPERM` or `EACCES`.
 */
export async function acquireClaudeJsonFileLock(
  lockPath: string,
  options: ClaudeJsonFileLockOptions = {},
): Promise<void> {
  const staleMs = options.staleMs ?? CLAUDE_JSON_LOCK_STALE_MS;
  const budgetMs = options.budgetMs ?? CLAUDE_JSON_LOCK_BUDGET_MS;
  const startedAt = Date.now();
  let attempt = 0;
  for (;;) {
    let refusal: NodeJS.ErrnoException | null;
    try {
      fs.mkdirSync(lockPath);
      return;
    } catch (error) {
      const mkdirError = error as NodeJS.ErrnoException;
      refusal = isWindowsPendingDelete(mkdirError.code) ? mkdirError : null;
      if (mkdirError.code !== 'EEXIST' && !refusal) throw error;
    }
    if (!refusal && isStaleLock(lockPath, staleMs)) {
      try {
        fs.rmSync(lockPath, { recursive: true, force: true });
        continue;
      } catch {
        // Could not break it (Windows: held open elsewhere). Wait like a live lock.
      }
    }
    if (Date.now() - startedAt >= budgetMs) throw new ClaudeJsonLockError(lockPath, refusal);
    await delay(retryDelayMs(attempt));
    attempt += 1;
  }
}

export function releaseClaudeJsonFileLock(lockPath: string): void {
  try {
    fs.rmSync(lockPath, { recursive: true, force: true });
  } catch (error) {
    console.warn(`[CLAUDE_JSON_LOCK] Could not release ${lockPath}:`, error);
  }
}

const inProcessLock = createSerialLock();

/**
 * Run one read-modify-write of `~/.claude.json` under both layers. The
 * operation must do its read INSIDE, never before. `place` names a WSL
 * distro's file instead of this machine's (`claudeJsonPath`); one in-process
 * chain serializes both.
 */
export function withClaudeJsonLock<T>(operation: () => T | Promise<T>, place: CliPlace | null = null): Promise<T> {
  return withClaudeJsonFileLock(claudeJsonPath(place), operation);
}

/**
 * The same two layers for a `.claude.json` at any path. An account folder (task #1057) is a
 * `CLAUDE_CONFIG_DIR`, and Claude keeps that account's state file inside it and locks it at
 * `<file>.lock`, exactly as it locks `~/.claude.json`. One in-process chain serializes every file.
 */
export function withClaudeJsonFileLock<T>(jsonPath: string, operation: () => T | Promise<T>): Promise<T> {
  return inProcessLock(async () => {
    const lockPath = `${jsonPath}.lock`;
    await acquireClaudeJsonFileLock(lockPath);
    try {
      return await operation();
    } finally {
      releaseClaudeJsonFileLock(lockPath);
    }
  });
}
