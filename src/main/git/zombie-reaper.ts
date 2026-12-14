/**
 * Orphaned-process reaper. Two entry points share one scan/skip/kill core
 * (the E2E leak janitor in tests/e2e/electron-janitor.ts is a third consumer
 * of the core primitives - scanProcesses, buildSelfSkipSet, killProcess,
 * normalizePath - with its own leak predicate):
 *
 *   1. `reapWorktreeElectronZombies` - DEV-ONLY boot-time sweep. Scans for
 *      orphaned Electron processes whose CommandLine references this checkout's
 *      worktree node_modules or main checkout node_modules. Triggered before
 *      pruneStaleWorktreeProjects so any zombie holding a worktree directory's
 *      file handles (or a stale OpenSSH ControlMaster socket that blocks `git
 *      fetch`) gets cleared before the next instance reuses those resources.
 *      Wired only inside `if (__KANGENTIC_DEV__)` blocks and dropped from
 *      production builds via esbuild dead-code elimination. Production NSIS
 *      installs run from %LOCALAPPDATA%\Kangentic and never match the
 *      worktree/checkout path patterns it looks for, so it would be a no-op.
 *
 *   2. `reapProcessesForWorktree` - PRODUCTION per-worktree reap, called LAZILY
 *      on the failure path of a worktree removal (`WorktreeManager.removeWorktree`):
 *      only a delete that a held handle actually blocked runs this scan, so a
 *      clean Done-move never pays for it. Scans for orphaned processes pinning the
 *      SPECIFIC worktree path being deleted, kills them, and lets the caller retry
 *      the removal. Unlike the boot sweep this ships in all builds: a user's agent
 *      can leave a zombie Electron/node behind (E2E `_electron.launch()`,
 *      `/preview`) just as a developer's can, and the worktree-path needle is
 *      precise enough that production processes (which never run from a
 *      `.kangentic/worktrees/` path) can never match.
 *
 * Safety contract for the TWO ENTRY POINTS IN THIS MODULE (the E2E leak janitor
 * in tests/e2e/electron-janitor.ts defines its OWN contract: same self-skip and
 * a pass-1 orphan gate, but its closure pass deliberately kills LIVE children of
 * already-condemned parents to match Windows `taskkill /T` on POSIX - see that
 * file's header):
 *   - Self-skip: own PID and walked parent PIDs are never killed.
 *   - Identity (Windows): a candidate is a pid from a scan that can be seconds
 *     old (the cache below), and Windows hands a freed pid to new processes.
 *     So once the pty host's Stop is registered (`setIdentityTreeStop`, from
 *     `register-all.ts`, which runs before the dev boot sweep too), each
 *     candidate is stopped there, tree and all, only while its pid still names
 *     the process created at the `CreationDate` the scan read
 *     (`stopProcessTree`). The stops are posted together, so a hung host holds
 *     the caller one Stop budget, not one each. A row with no creation time is
 *     skipped. Off Windows,
 *     and in the E2E janitor, which calls it directly, a kill is by bare pid
 *     (`killProcess`).
 *   - Stale parent pids: a parent pid Windows reused can only make a process
 *     look supervised (`hasLiveParent`) or add a pid to the self-skip walk, so
 *     it spares and never selects. `taskkill /T` does not follow one either
 *     (`src/main/shared/child-tree-stop.ts`).
 *   - Orphan gate: a process whose parent is still alive is never killed by
 *     EITHER entry point (it is actively supervised - a live Playwright worker,
 *     the dogfooding `npm start` window, a `/preview` window, a terminal the
 *     user left in the directory). See `hasLiveParent`.
 *     `reapWorktreeElectronZombies` resolves liveness against the COMPLETE
 *     `scanLivePids` set (bug #258); `findWorktreePathProcesses` gets the same
 *     completeness for free because it is fed `scanAllProcesses`, which is what
 *     turned that gate from an accident of the filtered scan into a real
 *     guarantee. Supervised holders are not ignored, only spared: they are named
 *     by `findWorktreePathHolders` so the failure reads "Held by node.exe
 *     (pid N)" instead of a silent retry.
 *   - Path needle: only processes referencing the matched path are candidates.
 *     The boot sweep matches CommandLine; the per-worktree reap also matches
 *     ExecutablePath. A process referencing the worktree ONLY through its cwd is
 *     invisible to both, because `Win32_Process` has no working-directory
 *     property at all; that is what the session-end reap exists to cover. The
 *     per-worktree needle carries a trailing separator so `worktrees/foo` never
 *     matches `worktrees/foo-bar`, plus a boundary check so a command line
 *     naming the worktree ROOT still matches (`commandLineReferencesPath`).
 *   - Defensive: any scan/walk failure aborts the reaper with an empty return
 *     (including an empty complete-liveness scan, which would otherwise read
 *     every process as orphaned), so a broken `Get-CimInstance` can never
 *     escalate into a wrong-process kill.
 *   - Time-capped: `scanTimeoutMs` bounds the OS-level enumeration (boot sweep
 *     1500ms; per-worktree 5000ms, since a cold PowerShell `Get-CimInstance`
 *     start often exceeds 1500ms - the too-tight cap is why a prior incident's
 *     app restart failed to clear the zombies).
 */

import { isProcessAlive } from '../shared/process-liveness';
import { execFileAsync, execRunFailureOf } from '../utility-process/off-main-exec';
import type { StopProcessOutcome } from '../pty/process-tag/tagged-reap';

/**
 * Where a reap reports a failure of its own. Handed in by the caller, never imported
 * here: the E2E janitor loads this module in the Playwright process, where the reporter's
 * Sentry graph cannot load. `gitWorktreeReporter` (`git-worktree-report.ts`) fits it.
 */
export interface ReapFailureReporter {
  report(error: unknown, options?: { tags?: Record<string, string> }): boolean;
}

export interface ZombieScanOptions {
  /** Filesystem root to match orphan paths against (worktrees + node_modules). */
  projectPath: string;
  /** Time cap on the OS-level enumeration. Default 1500ms. */
  scanTimeoutMs?: number;
  /** Reports a self-walk that threw. With none, the abort is only logged. */
  failureReporter?: ReapFailureReporter;
}

export interface ReapedProcess {
  pid: number;
  commandLine: string;
  reason: 'worktree-orphan' | 'main-checkout-orphan' | 'worktree-path-orphan';
  /** The creation time its scan row carried (Windows), which the kill is checked against. */
  startedAtMs?: number;
}

export interface ProcessRow {
  pid: number;
  ppid: number;
  commandLine: string;
  /**
   * Creation time in epoch ms, from `Win32_Process.CreationDate` (Windows
   * scans only). Measured to land on the same millisecond the pty host's
   * reader reads off the process (483 of 483 processes), so it names the
   * process a kill may end.
   */
  startedAtMs?: number;
  /**
   * Absolute path of the process image, when the scan collected it. Only the
   * UNFILTERED scan (`scanAllProcesses`) populates this; the image-filtered
   * `scanProcesses` leaves it undefined, so a consumer must treat absence as
   * "unknown", never as "not under the needle".
   *
   * It matters because a process launched by a bare name (`func.exe start
   * --port 5003`) carries no path in its command line at all, and a binary
   * living inside the worktree (`node_modules/.bin`, a `.venv`) is pinning the
   * directory just as hard as one named in argv.
   */
  executablePath?: string;
}

/** Options for the per-worktree production reap. */
export interface WorktreeReapOptions {
  /** Absolute path of the worktree being removed. */
  worktreePath: string;
  /**
   * Time cap on the OS-level enumeration. Default 5000ms - higher than the boot
   * sweep's 1500ms because a cold PowerShell `Get-CimInstance` start can exceed
   * that and silently return no rows.
   */
  scanTimeoutMs?: number;
  /** Reports a self-walk that threw. With none, the abort is only logged. */
  failureReporter?: ReapFailureReporter;
}

const DEFAULT_SCAN_TIMEOUT_MS = 1500;
const DEFAULT_WORKTREE_SCAN_TIMEOUT_MS = 5000;

/**
 * Stops a process and its tree in the pty host, only while `pid` still names
 * the process created at `startedAtMs` (`SessionManager.stopProcessByCreationTime`).
 */
export type IdentityTreeStop = (target: { pid: number; startedAtMs: number }) => Promise<StopProcessOutcome>;

let identityTreeStop: IdentityTreeStop | null = null;

/** Registered once the pty host is up (`register-all.ts`); null clears it. */
export function setIdentityTreeStop(next: IdentityTreeStop | null): void {
  identityTreeStop = next;
}

/**
 * `CreationDate` as the scans' JSON carries it, in epoch ms: Windows
 * PowerShell writes `/Date(<ms>)/`, PowerShell 7 an ISO string with an
 * offset. Undefined for anything else.
 */
export function parseCimCreationDate(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const legacy = /^\/Date\((-?\d+)\)\/$/.exec(value);
  if (legacy) return Number(legacy[1]);
  // Date.parse reads three fraction digits; CIM carries up to seven.
  const parsed = Date.parse(value.replace(/(\.\d{3})\d+/, '$1'));
  return Number.isFinite(parsed) ? parsed : undefined;
}

/**
 * Short-lived cache of the last successful process scan. The startup retry pass
 * reaps once per Done-task in a loop (each a separate `removeWorktree` ->
 * `reapProcessesForWorktree` scan), so a 5s TTL collapses that burst to a single
 * PowerShell invocation. Empty/failed scans are never cached: a cold-start
 * timeout must not poison the next 5s.
 */
let cachedScan: { rows: ProcessRow[]; capturedAt: number } | null = null;
const SCAN_CACHE_TTL_MS = 5_000;

/**
 * Same TTL cache for the UNFILTERED scan, kept separate from `cachedScan`
 * because the two carry different row sets and different fields. Sharing one
 * slot would let a filtered scan satisfy a request that needs every image, which
 * is precisely the miss this module shipped with.
 */
let cachedAllScan: { rows: ProcessRow[]; capturedAt: number } | null = null;

/**
 * Bumped each time a reap ends a process and drops both caches. A scan stores
 * its rows only when the generation it started in still holds, so a scan that
 * began before the kill and returns after it cannot put the dead process back.
 */
let scanCacheGeneration = 0;

/** Drop both scan caches, and any scan already in flight, after a process ended. */
function dropScanCaches(): void {
  cachedScan = null;
  cachedAllScan = null;
  scanCacheGeneration += 1;
}

/**
 * Normalize a path for case-insensitive substring comparison on Windows
 * and forward-slash matching on every platform. Returns lowercase on
 * Windows, original case elsewhere.
 *
 * Case and separator only. It does not canonicalize, so a Windows path reported
 * under an 8.3 short name (`C:/progra~1/...`) or carrying the `\\?\` long-path
 * prefix will not match a needle spelled the long way, and such a holder is
 * neither killed nor named. Both forms are rare in `Win32_Process` output; this
 * is a known limit of matching by string rather than by resolved identity.
 */
export function normalizePath(value: string): string {
  const slashed = value.replace(/\\/g, '/');
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
}

/**
 * True when `row`'s parent is still alive in this scan. The orphan gate of every
 * pass-1 matcher (here and in the E2E janitor): a live parent means the process
 * is actively supervised and must not be killed. `ppid <= 4` covers init/system
 * on every platform (1 on Unix, 0/4 on Windows for System/csrss), so such a
 * parent is treated as "not a real supervisor" rather than alive.
 */
export function hasLiveParent(row: ProcessRow, livePids: Set<number>): boolean {
  return row.ppid > 4 && livePids.has(row.ppid);
}

/**
 * Scan running processes via the platform-native enumerator. Returns an
 * empty array on any failure so the reaper degrades to a no-op rather
 * than throwing during boot.
 *
 * Exposed for unit-test replacement via the `_internals` export below.
 */
export async function scanProcesses(scanTimeoutMs: number): Promise<ProcessRow[]> {
  if (process.platform === 'win32') {
    return scanProcessesWindows(scanTimeoutMs);
  }
  return scanProcessesUnix(scanTimeoutMs);
}

/**
 * Enumerate the pids of EVERY live process (not just electron/node) into the set
 * the orphan gate consults as its source of truth. The matching scan
 * (`scanProcesses`) is image-filtered for speed because only electron/node argv
 * carries our path needles, but the LIVENESS check must see every image: a live
 * process whose parent is a non-enumerated image (a `pwsh.exe`/`cmd.exe`
 * supervisor of another worktree's Playwright run) otherwise reads as an orphan
 * and is wrongly killed. On POSIX `ps -ax` already lists every process, so this
 * brings Windows to parity rather than adding new behavior there.
 *
 * Returns an empty Set on any failure (timeout, non-zero exit, parse error,
 * empty stdout). Callers MUST treat an empty Set as "scan failed" and refuse to
 * kill, because an empty live set makes every process read as orphaned.
 *
 * Exposed for unit-test replacement via the `_internals` export below.
 */
export async function scanLivePids(scanTimeoutMs: number): Promise<Set<number>> {
  if (process.platform === 'win32') {
    return scanLivePidsWindows(scanTimeoutMs);
  }
  return scanLivePidsUnix(scanTimeoutMs);
}

async function scanLivePidsWindows(scanTimeoutMs: number): Promise<Set<number>> {
  // Unfiltered, single-column projection: every live pid, no CommandLine. Far
  // cheaper to serialize than the matching scan, so far less likely to truncate
  // under load. Keep it a single `ConvertTo-Json -Compress` document: a
  // truncated stream then fails JSON.parse and degrades to an empty Set (caller
  // fails closed) rather than yielding a partial-but-valid set that silently
  // drops a parent. Do NOT switch to streaming / per-object output.
  const psCommand =
    'Get-CimInstance Win32_Process ' +
    '| Select-Object ProcessId ' +
    '| ConvertTo-Json -Compress';
  let stdout: string;
  try {
    stdout = await runCommandWithTimeout(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', psCommand],
      { timeoutMs: scanTimeoutMs, windowsHide: true },
    );
  } catch {
    // report-ok: a scan that fails or times out answers an empty set, which the sweep reads
    // as a failed scan and refuses to kill on.
    return new Set();
  }
  return parseLivePidsFromJson(stdout);
}

async function scanLivePidsUnix(scanTimeoutMs: number): Promise<Set<number>> {
  let stdout: string;
  try {
    stdout = await runCommandWithTimeout('ps', ['-ax', '-o', 'pid='], { timeoutMs: scanTimeoutMs });
  } catch {
    // report-ok: a scan that fails or times out answers an empty set, which the sweep reads
    // as a failed scan and refuses to kill on.
    return new Set();
  }
  return parseLivePidsFromPs(stdout);
}

/**
 * Parse the stdout of the POSIX live-pid scan (`ps -ax -o pid=`) into a set of
 * pids. Pure and extracted so the line-parse logic is unit-testable on any
 * platform without spawning `ps`. Mirrors `parseLivePidsFromJson` for the win32
 * path. Each line is a whitespace-trimmed integer; empty lines, whitespace-only
 * lines, and non-numeric lines are skipped. Returns an empty Set on empty input;
 * never throws.
 */
export function parseLivePidsFromPs(stdout: string): Set<number> {
  const result = new Set<number>();
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const pid = Number.parseInt(trimmed, 10);
    if (Number.isFinite(pid)) result.add(pid);
  }
  return result;
}

/**
 * Parse the stdout of the Windows live-pid scan into a set of pids. Pure and
 * extracted so the win32 JSON shapes are unit-testable on Linux CI without
 * spawning PowerShell. The `Select-Object ProcessId` pipeline emits a single
 * `{ ProcessId }` object for one row or an array of them for many; the parser
 * also accepts a bare integer or an array of bare integers defensively. Returns
 * an empty Set on empty or malformed input; never throws.
 */
export function parseLivePidsFromJson(stdout: string): Set<number> {
  const result = new Set<number>();
  if (!stdout) return result;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    // report-ok: a truncated scan does not parse, and the empty set it answers makes the
    // sweep refuse to kill.
    return result;
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  for (const item of items) {
    if (typeof item === 'number') {
      if (Number.isFinite(item)) result.add(item);
      continue;
    }
    if (item && typeof item === 'object') {
      const candidate = (item as { ProcessId?: unknown }).ProcessId;
      if (typeof candidate === 'number' && Number.isFinite(candidate)) {
        result.add(candidate);
      }
    }
  }
  return result;
}

/**
 * `scanProcesses` with a 5s TTL cache. Returns the cached rows when fresh,
 * otherwise scans and stores the result. A scan that returns no rows (failure
 * or genuinely empty) is not cached, so a transient failure does not suppress
 * the next 5s of reaps.
 */
export async function scanProcessesCached(scanTimeoutMs: number): Promise<ProcessRow[]> {
  if (cachedScan && Date.now() - cachedScan.capturedAt < SCAN_CACHE_TTL_MS) {
    return cachedScan.rows;
  }
  const generation = scanCacheGeneration;
  const rows = await _internals.scanProcesses(scanTimeoutMs);
  if (rows.length > 0 && generation === scanCacheGeneration) {
    cachedScan = { rows, capturedAt: Date.now() };
  }
  return rows;
}

/**
 * Enumerate EVERY process image, with `ExecutablePath` alongside `CommandLine`.
 *
 * The filtered `scanProcesses` above lists only electron.exe and node.exe, which
 * is why a leaked `func.exe` / `dotnet` / `python` dev server pinning a worktree
 * was invisible to the reaper. This scan sees them.
 *
 * It is NOT a drop-in replacement for `scanProcesses`, and deliberately does not
 * replace it: `findZombies` and the E2E leak janitor both depend on the filtered
 * table (see `findWorktreePathProcesses`'s note on narrow liveness), and
 * repointing them would silently change which processes they kill.
 *
 * Cost, measured on a 505-process Windows host: ~300ms of query and 171KB of
 * JSON, on top of ~600ms of PowerShell startup. That is why only the removal
 * FAILURE path uses it, where the removal has already failed and nothing the
 * user is waiting on gets slower.
 *
 * Returns an empty array on any failure, like its filtered sibling.
 */
export async function scanAllProcesses(scanTimeoutMs: number): Promise<ProcessRow[]> {
  if (process.platform === 'win32') {
    return scanAllProcessesWindows(scanTimeoutMs);
  }
  // `ps -ax -o pid=,ppid=,command=` already lists every process on POSIX, so
  // the filtered scan and this one are the same query there. `command=` is the
  // full argv, which subsumes the executable path.
  return scanProcessesUnix(scanTimeoutMs);
}

/** `scanAllProcesses` behind the same 5s TTL contract as `scanProcessesCached`. */
export async function scanAllProcessesCached(scanTimeoutMs: number): Promise<ProcessRow[]> {
  if (cachedAllScan && Date.now() - cachedAllScan.capturedAt < SCAN_CACHE_TTL_MS) {
    return cachedAllScan.rows;
  }
  const generation = scanCacheGeneration;
  const rows = await _internals.scanAllProcesses(scanTimeoutMs);
  if (rows.length > 0 && generation === scanCacheGeneration) {
    cachedAllScan = { rows, capturedAt: Date.now() };
  }
  return rows;
}

async function scanAllProcessesWindows(scanTimeoutMs: number): Promise<ProcessRow[]> {
  const psCommand =
    'Get-CimInstance Win32_Process '
    + '| Select-Object ProcessId,ParentProcessId,CommandLine,ExecutablePath,CreationDate '
    + '| ConvertTo-Json -Compress';
  const stdout = await runCommandWithTimeout(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-Command', psCommand],
    { timeoutMs: scanTimeoutMs, windowsHide: true },
  );
  return parseProcessRowsFromJson(stdout);
}

/**
 * Parse either Windows scan's JSON into rows. A single-row result arrives as one
 * object rather than an array, which is why this normalizes before iterating.
 * Rows missing `ProcessId` are dropped; every other field degrades to a default
 * so one malformed entry cannot lose the whole scan.
 *
 * Exported for fixture testing on Linux CI, where PowerShell cannot run.
 * Pure; never throws.
 */
export function parseProcessRowsFromJson(stdout: string): ProcessRow[] {
  if (!stdout) return [];
  let parsed: unknown;
  try {
    parsed = parseScanJson(stdout);
  } catch {
    // report-ok: scan output that does not parse even after the retry reads as no rows, and
    // every caller treats an empty scan as nothing to stop or name.
    return [];
  }
  const rows = Array.isArray(parsed) ? parsed : [parsed];
  const result: ProcessRow[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const typedRow = row as {
      ProcessId?: number;
      ParentProcessId?: number;
      CommandLine?: string | null;
      ExecutablePath?: string | null;
      CreationDate?: unknown;
    };
    if (typeof typedRow.ProcessId !== 'number') continue;
    result.push({
      pid: typedRow.ProcessId,
      ppid: typeof typedRow.ParentProcessId === 'number' ? typedRow.ParentProcessId : 0,
      commandLine: typeof typedRow.CommandLine === 'string' ? typedRow.CommandLine : '',
      executablePath: typeof typedRow.ExecutablePath === 'string' ? typedRow.ExecutablePath : undefined,
      startedAtMs: parseCimCreationDate(typedRow.CreationDate),
    });
  }
  return result;
}

/**
 * A scan's JSON, read even when Windows PowerShell wrote a control character
 * into a string raw. `ConvertTo-Json` on 5.1 leaves U+001A unescaped (measured),
 * JSON forbids it, and one process whose command line held one made the whole
 * scan parse to nothing, so a removal reap found no holder at all. Both scans
 * are `-Compress`: one line, with no control character outside a string once
 * the trailing newline is trimmed. So each one left is inside a string, and is
 * written as its escape, which keeps the command line as the process has it.
 */
function parseScanJson(stdout: string): unknown {
  try {
    return JSON.parse(stdout);
  } catch { // report-ok: a raw control character in the scan's JSON, which the retry below reads
    return JSON.parse(stdout.trim().replace(
      /[\u0000-\u001f]/g,
      (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, '0')}`,
    ));
  }
}

/** Test-only: clear the scan caches between cases. */
export function __resetScanCacheForTest(): void {
  cachedScan = null;
  cachedAllScan = null;
}

async function scanProcessesWindows(scanTimeoutMs: number): Promise<ProcessRow[]> {
  // Filter to electron.exe + node.exe only. CommandLine includes the full
  // arg vector with paths, which is what we substring-match against.
  // ConvertTo-Json -Compress to keep stdout small.
  const psCommand =
    "Get-CimInstance Win32_Process -Filter \"Name='electron.exe' OR Name='node.exe'\" " +
    "| Select-Object ProcessId,ParentProcessId,CommandLine,CreationDate " +
    "| ConvertTo-Json -Compress";
  const stdout = await runCommandWithTimeout(
    'powershell',
    ['-NoProfile', '-NonInteractive', '-Command', psCommand],
    { timeoutMs: scanTimeoutMs, windowsHide: true },
  );
  // It selects no ExecutablePath, so every row's is undefined.
  return parseProcessRowsFromJson(stdout);
}

async function scanProcessesUnix(scanTimeoutMs: number): Promise<ProcessRow[]> {
  // `ps -ax` lists every process; `-o pid=,ppid=,command=` strips headers and
  // separates fields with whitespace. command= is last so it can contain spaces.
  const stdout = await runCommandWithTimeout(
    'ps',
    ['-ax', '-o', 'pid=,ppid=,command='],
    { timeoutMs: scanTimeoutMs },
  );
  if (!stdout) return [];
  const rows: ProcessRow[] = [];
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const match = trimmed.match(/^(\d+)\s+(\d+)\s+(.+)$/);
    if (!match) continue;
    const [, pidStr, ppidStr, command] = match;
    rows.push({
      pid: Number.parseInt(pidStr, 10),
      ppid: Number.parseInt(ppidStr, 10),
      commandLine: command,
    });
  }
  return rows;
}

/**
 * Build the set of PIDs that must NEVER be killed: own PID + walked
 * parent chain. The walk follows ppid pointers up to a depth ceiling to
 * avoid infinite loops on corrupt data.
 */
export function buildSelfSkipSet(rows: ProcessRow[], ownPid: number): Set<number> {
  const byPid = new Map<number, ProcessRow>();
  for (const row of rows) byPid.set(row.pid, row);

  const skip = new Set<number>([ownPid]);
  let cursor = byPid.get(ownPid);
  let depth = 0;
  while (cursor && depth < 32) {
    if (skip.has(cursor.ppid)) break;
    if (cursor.ppid <= 1) break;
    skip.add(cursor.ppid);
    cursor = byPid.get(cursor.ppid);
    depth += 1;
  }
  return skip;
}

/**
 * Filter the process list to actual zombie candidates. A process matches
 * when its CommandLine substring contains EITHER the worktree pattern
 * (preview / Playwright orphans) OR the main-checkout pattern (normal
 * `npm run dev` shutdown leaks) AND the process is genuinely orphaned
 * (parent is dead or init).
 *
 * The orphan check is critical for cross-process safety: without it the
 * reaper would kill SIBLING electron instances (concurrent Playwright
 * runs, the dogfooding `npm start` window, /preview windows). Only
 * processes whose parent has terminated are true zombies that warrant
 * cleanup.
 *
 * `livePids` MUST be the COMPLETE set of live pids (from `scanLivePids`), not
 * the electron/node-only matching scan: a live process whose supervising parent
 * is a non-enumerated image otherwise reads as an orphan and is wrongly killed.
 */
export function findZombies(
  rows: ProcessRow[],
  projectPath: string,
  skipPids: Set<number>,
  livePids: Set<number>,
): ReapedProcess[] {
  const normalizedRoot = normalizePath(projectPath);
  const worktreeNeedle = `${normalizedRoot}/.kangentic/worktrees/`;
  const mainCheckoutNeedle = `${normalizedRoot}/node_modules/electron/`;

  const reaped: ReapedProcess[] = [];
  for (const row of rows) {
    if (skipPids.has(row.pid)) continue;
    const haystack = normalizePath(row.commandLine);
    if (!haystack) continue;

    // Orphan gate: skip processes whose parent is still alive. A live parent
    // means the process is actively supervised (Playwright worker, dogfooding
    // npm start, /preview window) and must not be touched.
    if (hasLiveParent(row, livePids)) continue;

    if (haystack.includes(worktreeNeedle) && haystack.includes('/node_modules/electron/')) {
      reaped.push({
        pid: row.pid,
        commandLine: row.commandLine,
        reason: 'worktree-orphan',
        startedAtMs: row.startedAtMs,
      });
      continue;
    }
    if (haystack.includes(mainCheckoutNeedle)) {
      reaped.push({
        pid: row.pid,
        commandLine: row.commandLine,
        reason: 'main-checkout-orphan',
        startedAtMs: row.startedAtMs,
      });
    }
  }
  return reaped;
}

/**
 * Filter the process list to ORPHANED processes pinning a SPECIFIC worktree
 * directory, by command line or executable path. A process referencing the
 * worktree only through its CWD is invisible here on every platform, which is
 * what the session-end reap covers instead. The needle carries a forced trailing
 * separator so a prefix-sibling like `worktrees/foo-bar` never matches
 * `worktrees/foo`, plus a boundary check so a command line naming the worktree
 * ROOT still matches (see `commandLineReferencesPath`).
 *
 * ## The orphan gate, and why it now means what it says
 *
 * A live parent means the process is actively supervised, and killing it would
 * be wrong: on this path the pinner can be something Kangentic never spawned -
 * a terminal the user left `cd`'d into the worktree, an editor, a dev server
 * they started by hand.
 *
 * The gate used to be load-bearing in an invisible way. It was fed the
 * IMAGE-FILTERED scan, so `livePids` held electron/node rows only and a
 * shell-parented pinner read as an orphan and got killed anyway - the gate said
 * "spare the supervised" while the incomplete input quietly made it kill them.
 * Feeding it `scanAllProcesses` makes the liveness set complete, so the gate now
 * does exactly what it claims.
 *
 * That is safe to rely on ONLY because the task reap
 * (`src/main/pty/process-tag/tagged-reap.ts`) already kills what a task's
 * agents started, without a gate, by the `KANGENTIC_TASK_ID` tag they carry.
 * This path is the backstop for
 * processes we did NOT spawn, so it can afford to be careful. If that reap is
 * ever removed, revisit this gate rather than assuming it still covers the case.
 *
 * A supervised holder is not simply ignored: `findWorktreePathHolders` names it
 * so the failure surfaces as "Held by node.exe (pid N)" instead of a silent
 * retry.
 *
 */
/**
 * The normalized worktree path with a forced trailing separator, the form both
 * the killing path and the reporting path match against.
 */
function worktreeNeedleFor(worktreePath: string): string {
  const needle = normalizePath(worktreePath);
  return needle.endsWith('/') ? needle : `${needle}/`;
}

/**
 * Does this row reference the worktree at `needleWithSlash`?
 *
 * The two references a scan can actually see. A third - the process's cwd - is
 * what the motivating incident had, and no scan can see it on Windows:
 * `Win32_Process` exposes CommandLine, ExecutablePath and ParentProcessId and
 * nothing resembling a working directory. That gap is exactly why the
 * task reap in `src/main/pty/process-tag/tagged-reap.ts` is the primary
 * mechanism and the removal-failure scan is only the backstop.
 *
 * Shared by `findWorktreePathProcesses` (which kills) and
 * `findWorktreePathHolders` (which names), so reporting can never see LESS than
 * the reap would kill. A holder we would kill but could not name surfaces as an
 * unexplained failure, and keeping the two matchers structurally identical is
 * what rules that out - the invariant used to be restated in a comment on each
 * function and maintained by hand.
 */
function rowReferencesWorktree(row: ProcessRow, needleWithSlash: string): boolean {
  const commandLine = normalizePath(row.commandLine);
  const executablePath = row.executablePath ? normalizePath(row.executablePath) : '';
  return (commandLine !== '' && commandLineReferencesPath(commandLine, needleWithSlash))
    || (executablePath !== '' && executablePath.startsWith(needleWithSlash));
}

export function findWorktreePathProcesses(
  rows: ProcessRow[],
  worktreePath: string,
  skipPids: Set<number>,
): ReapedProcess[] {
  const needle = worktreeNeedleFor(worktreePath);
  // Complete, because `reapProcessesForWorktree` feeds this the UNFILTERED scan.
  // See the header: that completeness is what turns the gate below from an
  // accident into a real guarantee.
  const livePids = new Set(rows.map((row) => row.pid));

  const reaped: ReapedProcess[] = [];
  for (const row of rows) {
    if (skipPids.has(row.pid)) continue;

    // Supervised: someone owns this process. Name it, do not kill it.
    if (hasLiveParent(row, livePids)) continue;

    if (!rowReferencesWorktree(row, needle)) continue;

    reaped.push({
      pid: row.pid,
      commandLine: row.commandLine,
      reason: 'worktree-path-orphan',
      startedAtMs: row.startedAtMs,
    });
  }
  return reaped;
}


/**
 * Does a normalized command line reference the worktree at `needleWithSlash`
 * (a normalized worktree path carrying a forced trailing separator)?
 *
 * Testing the trailing-separator form ALONE misses a command line that names the
 * worktree ROOT exactly - `node <worktree>`, `code <worktree>`, `--cwd
 * <worktree>` - which is exactly the supervised-holder shape the holder scan
 * exists to name. Measured in a preview: a live `node.exe` holding worktree 3
 * was reported as `holders=none` purely because its path argument had no
 * trailing slash.
 *
 * The separator still does its original job of rejecting a prefix sibling
 * (`worktrees/foo` must never match `worktrees/foo-bar`), so the bare-root form
 * is accepted only where a real boundary follows: end of string, whitespace, or
 * a closing quote.
 */
export function commandLineReferencesPath(haystack: string, needleWithSlash: string): boolean {
  if (haystack.includes(needleWithSlash)) return true;
  const root = needleWithSlash.slice(0, -1);
  for (let from = 0; ; from += 1) {
    const at = haystack.indexOf(root, from);
    if (at === -1) return false;
    const next = haystack[at + root.length];
    if (next === undefined || next === ' ' || next === '\t' || next === '"' || next === "'") {
      return true;
    }
    from = at;
  }
}

/**
 * A process pinning a worktree path. Reported, never killed: this is the
 * diagnostic half of the reaper.
 */
export interface WorktreeHolder {
  pid: number;
  /** Best-effort image name derived from the command line's first token. */
  image: string;
  commandLine: string;
  /**
   * Whether the holder descends from Kangentic's main process (a pty host
   * child, another task's agent, a `/preview`). The self-skip set leaves out
   * main's ancestors only, so its descendants can be named.
   */
  fromKangentic: boolean;
}

/**
 * Whether `pid` descends from `ancestorPid` in this scan. A link from a child
 * to its recorded parent is taken only when the child was created after that
 * parent: Windows keeps a dead parent's pid on its children and hands the pid
 * on, so an older child names a parent that is not its own. A row with no
 * creation time (every POSIX row) cannot be checked, and its link is taken.
 * Bounded like `buildSelfSkipSet`, against corrupt or cyclic data.
 */
export function descendsFrom(rows: readonly ProcessRow[], pid: number, ancestorPid: number): boolean {
  return descendsFromIndexed(indexRowsByPid(rows), pid, ancestorPid);
}

function indexRowsByPid(rows: readonly ProcessRow[]): Map<number, ProcessRow> {
  const byPid = new Map<number, ProcessRow>();
  for (const row of rows) byPid.set(row.pid, row);
  return byPid;
}

function descendsFromIndexed(byPid: ReadonlyMap<number, ProcessRow>, pid: number, ancestorPid: number): boolean {
  let cursor = byPid.get(pid);
  let depth = 0;
  while (cursor && depth < 32) {
    if (cursor.ppid <= 0 || cursor.ppid === cursor.pid) return false;
    const parent = byPid.get(cursor.ppid);
    if (
      parent
      && cursor.startedAtMs !== undefined
      && parent.startedAtMs !== undefined
      && cursor.startedAtMs < parent.startedAtMs
    ) return false;
    if (cursor.ppid === ancestorPid) return true;
    cursor = parent;
    depth += 1;
  }
  return false;
}

/**
 * Best-effort image name from a command line: the basename of the first token,
 * quoted or not. Returns '' when the command line is empty, which happens for
 * processes the scan cannot read.
 */
export function processImageName(commandLine: string): string {
  const trimmed = commandLine.trim();
  if (!trimmed) return '';
  let executable: string;
  if (trimmed.startsWith('"')) {
    const closingQuote = trimmed.indexOf('"', 1);
    executable = closingQuote === -1 ? trimmed.slice(1) : trimmed.slice(1, closingQuote);
  } else {
    executable = trimmed.split(/\s+/)[0] ?? '';
  }
  const separator = Math.max(executable.lastIndexOf('/'), executable.lastIndexOf('\\'));
  return separator === -1 ? executable : executable.slice(separator + 1);
}

/** Short label for a user-facing message: `node.exe (pid 12345)`. */
export function describeHolder(holder: WorktreeHolder): string {
  return holder.image ? `${holder.image} (pid ${holder.pid})` : `pid ${holder.pid}`;
}

/**
 * Processes referencing `worktreePath`, for REPORTING only. Nothing here kills.
 *
 * It shares the needle and the self-skip set with `findWorktreePathProcesses`
 * but DELIBERATELY omits the `hasLiveParent` orphan gate, and that omission is
 * the entire reason this function exists. The gate is a kill-safety rule: a live
 * parent means the process is actively supervised, so ending it would be wrong.
 * Naming it is not wrong, and the holder we most want to name is precisely the
 * supervised one - in the incident this was written for, the directory was
 * pinned by a live dev server the user had started, so the orphan-gated finder
 * named nothing and the create hung with no explanation.
 *
 * One limit worth knowing before trusting an empty result: `Win32_Process`
 * exposes no working-directory property, so a holder that references the
 * worktree ONLY through its cwd cannot be seen. An empty list means "no holder
 * we can see", not "no holder". It is no longer limited by image, though: the
 * caller feeds it the unfiltered scan, so a `pwsh.exe` or an editor pinning the
 * directory is named like anything else.
 */
export function findWorktreePathHolders(
  rows: ProcessRow[],
  worktreePath: string,
  skipPids: Set<number>,
): WorktreeHolder[] {
  const needle = worktreeNeedleFor(worktreePath);

  const holders: WorktreeHolder[] = [];
  // Built on the first holder and shared by the rest, so a scan that names no
  // holder indexes nothing.
  let rowsByPid: Map<number, ProcessRow> | null = null;
  for (const row of rows) {
    if (skipPids.has(row.pid)) continue;
    // Deliberately the SAME matcher the killing path runs, not a copy of it.
    if (!rowReferencesWorktree(row, needle)) continue;
    rowsByPid ??= indexRowsByPid(rows);
    holders.push({
      pid: row.pid,
      image: processImageName(row.commandLine),
      commandLine: row.commandLine,
      fromKangentic: descendsFromIndexed(rowsByPid, row.pid, process.pid),
    });
  }
  return holders;
}

/**
 * Name the processes holding `worktreePath`. Reuses `scanAllProcessesCached`, so
 * when this runs right after a reap that ended nothing it costs nothing: the
 * 5s TTL still holds that scan. A reap that ended a process drops the cache
 * (`endCandidates`), so this scans afresh and never names a process the reap
 * already ended. Never throws; an empty list is the degraded answer.
 */
export async function describeWorktreeHolders(
  worktreePath: string,
  scanTimeoutMs?: number,
): Promise<WorktreeHolder[]> {
  const timeoutMs = scanTimeoutMs ?? DEFAULT_WORKTREE_SCAN_TIMEOUT_MS;
  try {
    const rows = await _internals.scanAllProcessesCached(timeoutMs);
    if (rows.length === 0) return [];
    const skipPids = _internals.buildSelfSkipSet(rows, process.pid);
    return _internals.findWorktreePathHolders(rows, worktreePath, skipPids);
  } catch (error) {
    // report-ok: a holder scan that fails or times out names no one, the same answer as a
    // scan that found nothing. removeWorktreeInternal reports or counts the failed removal
    // it was asked about through reportWorktreeRemovalFailure.
    console.warn('[REAPER] holder scan failed:', error);
    return [];
  }
}

/**
 * Kill a process and its children. Best-effort; failures are logged and
 * swallowed so one stuck PID doesn't abort the whole sweep. By bare pid: the
 * E2E janitor's kill, and the reaps' only where no identity stop is
 * registered or off Windows (see the header).
 */
export async function killProcess(pid: number): Promise<void> {
  if (process.platform === 'win32') {
    // /T walks the child tree, /F is force. Awaited, because we want to
    // know if it failed.
    try {
      await runCommandWithTimeout(
        'taskkill',
        ['/PID', String(pid), '/T', '/F'],
        { timeoutMs: 2000, windowsHide: true },
      );
    } catch (error) {
      // report-ok: a pid that exited between selection and kill is the EXPECTED case, not a
      // failure: `/T` on a parent already took the subtree, and taskkill then
      // exits 128 ("process not found") for each child we also targeted. Warning
      // on that filled the log with noise on every successful reap. Only warn on
      // a kill that failed against a process still standing (access denied, a
      // protected process). That holder keeps its worktree's removal failing, and
      // the removal reports through reportWorktreeRemovalFailure.
      if (isProcessAlive(pid)) {
        console.warn(`[REAPER] taskkill failed for pid=${pid}:`, error);
      }
    }
    return;
  }
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    // report-ok: the process may already be dead, which is the goal.
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 250));
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    // report-ok: the process exited during the SIGTERM grace window, which is the goal.
  }
}

/**
 * Top-level orchestration: scan, build skip set, find zombies, kill.
 * Always returns the (possibly empty) list of reaped processes; never
 * throws to the caller. Errors are logged and treated as no-op outcomes.
 */
export async function reapWorktreeElectronZombies(
  options: ZombieScanOptions,
): Promise<ReapedProcess[]> {
  const scanTimeoutMs = options.scanTimeoutMs ?? DEFAULT_SCAN_TIMEOUT_MS;
  let rows: ProcessRow[];
  let livePids: Set<number>;
  try {
    // Independent scans, run concurrently: the image-filtered matching scan
    // (needs CommandLine) and the complete liveness scan (the orphan gate's
    // source of truth).
    [rows, livePids] = await Promise.all([
      _internals.scanProcesses(scanTimeoutMs),
      _internals.scanLivePids(scanTimeoutMs),
    ]);
  } catch (error) {
    // report-ok: a scan that fails or times out makes this dev-build boot sweep a no-op, and
    // the next launch's sweep tries again.
    console.warn('[REAPER] scan failed:', error);
    return [];
  }
  if (rows.length === 0) {
    console.log('[REAPER] no processes returned by scan');
    return [];
  }
  if (livePids.size === 0) {
    // The complete liveness scan failed or returned nothing. An empty live set
    // makes every process read as orphaned, so refuse to kill and let the next
    // boot sweep retry. Fail closed.
    console.warn('[REAPER] complete liveness scan returned 0 pids; aborting sweep');
    return [];
  }

  let skipPids: Set<number>;
  try {
    skipPids = _internals.buildSelfSkipSet(rows, process.pid);
  } catch (error) {
    // Defensive: if the self-walk throws somehow, abort rather than risk
    // a wrong-process kill. The sweep then never clears a zombie again, so it
    // is reported where a reporter was handed in.
    options.failureReporter?.report(error, { tags: { stage: 'reap_walk' } });
    console.warn('[REAPER] self-walk failed, aborting:', error);
    return [];
  }

  const candidates = _internals.findZombies(rows, options.projectPath, skipPids, livePids);
  if (candidates.length === 0) {
    console.log('[REAPER] no zombies found');
    return [];
  }
  return endCandidates(candidates);
}

function candidateLabel(candidate: ReapedProcess): string {
  return `pid=${candidate.pid} reason=${candidate.reason} cmd=${candidate.commandLine.slice(0, 200)}`;
}

/**
 * End each candidate with what it started, and return those now gone. On
 * Windows with the pty host's Stop registered, by identity there (see the
 * header). Otherwise by pid (`killProcess`), one at a time.
 *
 * Once anything ended, both scan caches are dropped (`dropScanCaches`). They
 * hold rows taken before the kill, and a tree kill also takes children that are
 * not in the returned list, so the holder scan right after a failed removal
 * would name processes that are gone (Sentry DESKTOP-3P).
 */
async function endCandidates(candidates: readonly ReapedProcess[]): Promise<ReapedProcess[]> {
  const ended = await endCandidatesKeepingScanCaches(candidates);
  if (ended.length > 0) dropScanCaches();
  return ended;
}

async function endCandidatesKeepingScanCaches(candidates: readonly ReapedProcess[]): Promise<ReapedProcess[]> {
  const stopByIdentity = process.platform === 'win32' ? identityTreeStop : null;
  if (stopByIdentity) return stopCandidatesByIdentity(candidates, stopByIdentity);
  const killed: ReapedProcess[] = [];
  for (const candidate of candidates) {
    try {
      await _internals.killProcess(candidate.pid);
      console.log(`[REAPER] killed ${candidateLabel(candidate)}`);
      killed.push(candidate);
    } catch (error) {
      // report-ok: killProcess handles its own failures, so this only keeps one stuck pid
      // from ending the sweep. A holder left alive fails the removal, which reports.
      console.warn(`[REAPER] kill failed for pid=${candidate.pid}:`, error);
    }
  }
  return killed;
}

/**
 * Stop every candidate by identity in the pty host, all posted at once. The
 * host runs Stops one at a time, and each waiting Stop gets its budget back as
 * the one before it starts, so a free host finishes them all, and a Stop that
 * hangs times the rest out with it: the caller's git queue then waits one Stop
 * budget, not one per candidate. A row with no creation time is skipped, and
 * one whose pid changed hands since the scan is left alone.
 */
async function stopCandidatesByIdentity(candidates: readonly ReapedProcess[], stop: IdentityTreeStop): Promise<ReapedProcess[]> {
  const gone = await Promise.all(candidates.map(async (candidate): Promise<boolean> => {
    const label = candidateLabel(candidate);
    if (candidate.startedAtMs === undefined) {
      console.warn(`[REAPER] skipped ${label}: its scan row has no creation time to check the pid against`);
      return false;
    }
    try {
      const outcome = await stop({ pid: candidate.pid, startedAtMs: candidate.startedAtMs });
      if (outcome === 'failed') {
        console.warn(`[REAPER] could not stop ${label}`);
        return false;
      }
      console.log(`[REAPER] ${outcome === 'stopped' ? 'killed' : 'already gone'} ${label}`);
      return true;
    } catch (error) {
      // report-ok: a Stop the pty host could not carry out leaves the process running. A
      // worktree it holds then fails its removal, which reports through
      // reportWorktreeRemovalFailure.
      console.warn(`[REAPER] kill failed for pid=${candidate.pid}:`, error);
      return false;
    }
  }));
  return candidates.filter((candidate, index) => gone[index]);
}

/**
 * Per-worktree production reap: kill orphaned processes pinning `worktreePath`
 * before it is removed. Always returns the (possibly empty) list of reaped
 * processes; never throws (matching `reapWorktreeElectronZombies`), so a caller
 * on the removal path can `await` it without a guard and removal proceeds even
 * if the scan fails.
 */
export async function reapProcessesForWorktree(
  options: WorktreeReapOptions,
): Promise<ReapedProcess[]> {
  const scanTimeoutMs = options.scanTimeoutMs ?? DEFAULT_WORKTREE_SCAN_TIMEOUT_MS;
  let rows: ProcessRow[];
  try {
    // The UNFILTERED scan: a pinning dev server is rarely node or electron. This
    // path only runs after a removal has already failed, so its extra ~300ms is
    // not on anything a user is waiting for.
    rows = await _internals.scanAllProcessesCached(scanTimeoutMs);
  } catch (error) {
    // report-ok: a scan that fails or times out reaps nothing, and the removal this reap
    // was meant to unblock reports its own failure through reportWorktreeRemovalFailure.
    console.warn('[REAPER] worktree scan failed:', error);
    return [];
  }
  if (rows.length === 0) return [];

  let skipPids: Set<number>;
  try {
    skipPids = _internals.buildSelfSkipSet(rows, process.pid);
  } catch (error) {
    // No reap runs without the walk, so a worktree an orphaned process holds is never
    // freed and its removal fails at every retry.
    options.failureReporter?.report(error, { tags: { stage: 'reap_walk' } });
    console.warn('[REAPER] self-walk failed, aborting:', error);
    return [];
  }

  const candidates = _internals.findWorktreePathProcesses(
    rows,
    options.worktreePath,
    skipPids,
  );
  if (candidates.length === 0) return [];
  return endCandidates(candidates);
}

// ---------------------------------------------------------------------------
// Internals (exposed for unit-test replacement via vi.spyOn / vi.mock)
// ---------------------------------------------------------------------------

export const _internals = {
  scanProcesses,
  scanAllProcesses,
  scanLivePids,
  scanProcessesCached,
  scanAllProcessesCached,
  buildSelfSkipSet,
  findZombies,
  findWorktreePathProcesses,
  findWorktreePathHolders,
  killProcess,
};

// ---------------------------------------------------------------------------
// One command with a timeout, its stdout returned (purposefully not in
// git-spawn.ts because that module's runGitWithTimeout is hard-coded to
// spawn `git`)
// ---------------------------------------------------------------------------

interface RunCommandOptions {
  timeoutMs: number;
  windowsHide?: boolean;
}

/**
 * Past any process table these commands print. The full Windows listing with
 * command lines runs to a few megabytes, and execFile's own cap is 1 MiB.
 */
const COMMAND_OUTPUT_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * Runs through `execFileAsync`, so inside the app the process starts on the pty
 * host's spawn worker: on Windows CreateProcess holds the thread that calls it,
 * and the PowerShell scans measured 20 and 46 ms on main at boot. Loaded outside
 * the app (the E2E janitor), no host is registered and the child starts here.
 */
async function runCommandWithTimeout(
  command: string,
  args: readonly string[],
  options: RunCommandOptions,
): Promise<string> {
  try {
    const { stdout } = await execFileAsync(command, args, {
      timeout: options.timeoutMs,
      windowsHide: options.windowsHide ?? true,
      maxBuffer: COMMAND_OUTPUT_MAX_BUFFER,
    });
    return stdout;
  } catch (error) {
    const failure = execRunFailureOf(error);
    if (failure.kind === 'timeout') {
      throw new Error(`${command} timed out after ${options.timeoutMs}ms`, { cause: error });
    }
    if (failure.kind === 'exit_code') {
      const stderr = error instanceof Error && 'stderr' in error && typeof error.stderr === 'string' ? error.stderr : '';
      throw new Error(`${command} exited with code ${failure.exitCode}: ${stderr.trim()}`, { cause: error });
    }
    throw error;
  }
}
