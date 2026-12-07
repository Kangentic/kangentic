import { promises as fsPromises } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { toForwardSlash } from '../../../../shared/paths';
import { cliPathForTarget, type CliPlace } from '../../shared/cli-target';
import { folderExists, goneKangenticMadeFolders, isKangenticMadeFolder, previewProjectRoot, stillGone } from '../../shared/kangentic-made-folder';
import { claudeJsonPath, isClaudeJsonLockError, withClaudeJsonLock } from './claude-json-lock';
import { applyDiffPanelClosed } from './diff-panel';
import { physicalPath } from './physical-path';
import { claudeRepositoryRoot } from './repository-root';

// Every ~/.claude.json read-modify-write in this adapter runs under one lock:
// an in-process chain against our own writers, plus Claude's own
// `~/.claude.json.lock` against the CLI's writes. Lives in claude-json-lock.ts;
// re-exported so the other writers (diff-panel, project-relocation) keep their
// import.
export { withClaudeJsonLock };

const LOG_TAG = '[CLAUDE_TRUST]';

/**
 * The key ~/.claude.json files a directory under: the path as the CLI sees its
 * working directory. The physical path with forward slashes on this machine,
 * because Claude keys trust by its real cwd and ignores an entry under a symlink
 * (measured with a symlinked cwd on Linux Claude 2.1.311: the trust dialog
 * shows). The distro's view (`/mnt/c/...`) for a Claude installed in a WSL
 * distro. Read before the lock is taken, so no I/O runs under it.
 */
async function trustKey(directory: string, place: CliPlace | null): Promise<string> {
  const resolved = path.resolve(directory);
  return place ? cliPathForTarget(resolved, place) : toForwardSlash(await physicalPath(resolved));
}

/**
 * Mark a folder trusted in a parsed ~/.claude.json: a spawn's working
 * directory, or the repository root Claude 2.1.337 keys trust by. A folder
 * under `.kangentic/worktrees/` also gets its parent project's MCP server
 * approvals; Claude 2.1.337 reads a worktree's project settings off its
 * repository root's entry, so there the copy changes nothing, and it is kept
 * for the CLIs before it. Every field already in the entry is kept. True when
 * it changed anything.
 */
function applyFolderTrust(data: Record<string, unknown>, resolvedPath: string): boolean {
  if (!data.projects || typeof data.projects !== 'object') {
    data.projects = {};
  }
  const projects = data.projects as Record<string, Record<string, unknown>>;

  // Already trusted - nothing to do
  if (projects[resolvedPath]?.hasTrustDialogAccepted === true) {
    return false;
  }

  // Copy MCP server approvals from the parent project entry if it exists.
  // The parent project is the repo root (worktree paths live under .kangentic/worktrees/).
  let parentMcpServers: string[] = [];
  const markerIdx = resolvedPath.indexOf('/.kangentic/worktrees/');
  if (markerIdx !== -1) {
    const parentPath = resolvedPath.substring(0, markerIdx);
    const parentEntry = projects[parentPath];
    if (parentEntry && Array.isArray(parentEntry.enabledMcpjsonServers)) {
      parentMcpServers = parentEntry.enabledMcpjsonServers as string[];
    }
  }

  projects[resolvedPath] = {
    allowedTools: [],
    enabledMcpjsonServers: parentMcpServers,
    disabledMcpjsonServers: [],
    ...(projects[resolvedPath] || {}),
    hasTrustDialogAccepted: true,
  };
  return true;
}

/** List the "kangentic" MCP server as enabled for a project in a parsed
 *  ~/.claude.json. True when it changed anything. */
function applyMcpServerTrust(data: Record<string, unknown>, resolvedPath: string): boolean {
  if (!data.projects || typeof data.projects !== 'object') {
    data.projects = {};
  }
  const projects = data.projects as Record<string, Record<string, unknown>>;
  if (!projects[resolvedPath]) {
    projects[resolvedPath] = {};
  }
  const entry = projects[resolvedPath];
  const enabledServers = Array.isArray(entry.enabledMcpjsonServers)
    ? entry.enabledMcpjsonServers as string[]
    : [];
  if (enabledServers.includes('kangentic')) {
    return false; // Already trusted
  }
  entry.enabledMcpjsonServers = [...enabledServers, 'kangentic'];
  return true;
}

/**
 * Read ~/.claude.json for a read-modify-write. A missing file reads as empty,
 * since there is nothing to wipe. Null means leave the file untouched: it
 * could not be read, or it does not parse as a JSON object. It holds the
 * user's auth and MCP state, and a torn read (the CLI mid-write) must never be
 * written back as `{}`. The session then shows a trust prompt instead.
 */
async function readClaudeJsonForWrite(filePath: string): Promise<Record<string, unknown> | null> {
  let raw: string;
  try {
    raw = await fsPromises.readFile(filePath, 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
    console.warn(`${LOG_TAG} Could not read ${filePath}; leaving it untouched:`, error);
    return null;
  }
  const parsed = parseObject(raw);
  if (!parsed) console.warn(`${LOG_TAG} ${filePath} is not a JSON object; leaving it untouched`);
  return parsed;
}

/**
 * Write ~/.claude.json through a temp file and a rename, so the CLI never
 * reads a torn file. Renamed onto the link's target, so a symlinked
 * ~/.claude.json stays a link, and written with the file's own mode, so a 0600
 * file holding the user's auth does not come back with the umask's default.
 * A failure throws: the spawn preamble reports it and notifies.
 */
async function writeClaudeJson(filePath: string, data: Record<string, unknown>): Promise<void> {
  const targetPath = await fsPromises.realpath(filePath).catch(() => filePath);
  // report-ok: no file yet on a first run. The new one holds auth, so it is written owner-only.
  const mode = await fsPromises.stat(targetPath).then((stats) => stats.mode & 0o777, () => 0o600);
  const temporaryPath = `${targetPath}.kangentic-${process.pid}.tmp`;
  const text = JSON.stringify(data, null, 2);
  let keepTemporary = false;
  try {
    await fsPromises.writeFile(temporaryPath, text, { encoding: 'utf-8', mode });
    if (!await renameRetryingWhileHeld(temporaryPath, targetPath)) {
      // Still held after the retries: written in place, as every write of
      // this file was before the temp-file rename. That risks a torn read;
      // throwing here would block the spawn outright.
      try {
        await fsPromises.writeFile(targetPath, text, 'utf-8');
      } catch (error) {
        // A write refused at open (the file held open, the usual Windows case)
        // left the file as it was, and a copy of the user's auth would only be
        // left behind for nothing. One that failed part way left it short: the
        // temp file is then the one complete copy, so it is kept and named.
        if (await isIntact(targetPath)) {
          throw new Error(`Could not write ${targetPath}`, { cause: error });
        }
        keepTemporary = true;
        sweptTargets.delete(targetPath);
        throw new Error(`Could not write ${targetPath}; its complete contents are in ${temporaryPath}`, { cause: error });
      }
    }
    // Written whole: a copy an earlier failed write kept, from this run or an
    // earlier one (another pid), holds nothing the file does not.
    if (!sweptTargets.has(targetPath)) {
      await removeKeptCopies(targetPath);
      sweptTargets.add(targetPath);
    }
  } finally {
    if (!keepTemporary) await fsPromises.rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

/** Files whose kept copies this run has already swept, so the directory is read
 *  on the first successful write of a run, and again only after a failed write
 *  kept a copy, not on every spawn. */
const sweptTargets = new Set<string>();

/** Whether ~/.claude.json still reads as whole: a JSON object, or no file at
 *  all, which a failed write cannot have made from one that existed. */
async function isIntact(targetPath: string): Promise<boolean> {
  try {
    return parseObject(await fsPromises.readFile(targetPath, 'utf-8')) !== null;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT';
  }
}

/**
 * Remove the temp copies failed writes kept beside ~/.claude.json
 * (`<name>.kangentic-<pid>.tmp`). Runs under the file's lock, which every
 * Kangentic writer of it holds, so none is another writer's file mid-write.
 */
async function removeKeptCopies(targetPath: string): Promise<void> {
  const directory = path.dirname(targetPath);
  const prefix = `${path.basename(targetPath)}.kangentic-`;
  const names = await fsPromises.readdir(directory).catch(() => [] as string[]);
  await Promise.all(names
    .filter((name) => name.startsWith(prefix) && name.endsWith('.tmp'))
    .map((name) => fsPromises.rm(path.join(directory, name), { force: true }).catch(() => undefined)));
}

/**
 * One locked read-modify-write of ~/.claude.json: `apply` mutates the parsed
 * file and says whether it changed anything, and only a change is written. A
 * lock that stays held past the budget skips the write (Claude's own policy
 * on a final ELOCKED): the session then shows one trust prompt, which costs
 * less than a write that could resurrect a withdrawn boot-canary record.
 * Exported for the demo capture rig (scripts/capture-agent-scrollback.js), whose release notes
 * write goes through it rather than through a second writer of the file.
 */
export async function updateClaudeJson(
  purpose: string,
  apply: (data: Record<string, unknown>) => boolean | Promise<boolean>,
  place: CliPlace | null = null,
): Promise<void> {
  try {
    await withClaudeJsonLock(async () => {
      const filePath = claudeJsonPath(place);
      const data = await readClaudeJsonForWrite(filePath);
      if (!data || !(await apply(data))) return;
      await writeClaudeJson(filePath, data);
    }, place);
  } catch (error) {
    if (!isClaudeJsonLockError(error)) throw error;
    console.warn(`${LOG_TAG} Skipping the ${purpose} write; ${error.message}`);
  }
}

/**
 * Pre-populate Claude Code's trust entry for a worktree path so the
 * "Is this a project you trust?" prompt is skipped when spawning an agent.
 *
 * Claude Code stores per-directory trust in ~/.claude.json under
 * `projects[<resolved-path>].hasTrustDialogAccepted`.
 *
 * A spawn goes through `ensureClaudeSpawnConfig` instead, which does this and
 * the other per-spawn changes in one pass. `place` names a WSL distro's Claude,
 * whose own ~/.claude.json holds its trust.
 */
export async function ensureWorktreeTrust(worktreePath: string, place: CliPlace | null = null): Promise<void> {
  const key = await trustKey(worktreePath, place);
  await updateClaudeJson('worktree trust', (data) => applyFolderTrust(data, key), place);
}

/** Record the external-imports question as answered no for a project. True when it changed anything. */
function applyExternalImportsDeclined(data: Record<string, unknown>, resolvedPath: string): boolean {
  if (!data.projects || typeof data.projects !== 'object') {
    data.projects = {};
  }
  const projects = data.projects as Record<string, Record<string, unknown>>;
  const entry = projects[resolvedPath] ?? {};
  if (entry.hasClaudeMdExternalIncludesWarningShown === true) return false;
  projects[resolvedPath] = {
    ...entry,
    hasClaudeMdExternalIncludesApproved: entry.hasClaudeMdExternalIncludesApproved === true,
    hasClaudeMdExternalIncludesWarningShown: true,
  };
  return true;
}

/**
 * Answer Claude Code's "Allow external CLAUDE.md file imports?" with no for a project root, so
 * no session there opens on the prompt. Claude asks it when a CLAUDE.md above the project imports
 * a file outside it, and keeps the answer on the project's root entry (measured on 2.1.319: the
 * flag on a worktree's own entry changed nothing, on its repository root's the prompt stayed
 * away). Only the dev preview calls this, for the throwaway projects it makes inside a checkout
 * whose own CLAUDE.md imports AGENTS.md: those instructions are not the sample project's, and a
 * prompt no automated session can answer stalled every preview task.
 *
 * A spawn in such a project answers it again (`ensureClaudeSpawnConfig`), because this one write
 * at the preview's boot does not last. A preview started from an account session's terminal
 * inherits that account's folder as its Claude home, and the app that owns the folder drops a
 * Kangentic-made folder its own home does not hold when it next refreshes the account
 * (`deriveClaudeAccountState`). The answer went with the entry, and a Command Terminal opened a
 * few minutes into a preview stopped on the prompt.
 */
export async function declineExternalClaudeMdImports(projectRoot: string): Promise<void> {
  const key = await trustKey(projectRoot, null);
  await updateClaudeJson('external imports answer', (data) => applyExternalImportsDeclined(data, key));
}

/**
 * Ensure the "kangentic" MCP server is listed in enabledMcpjsonServers
 * for a project path so Claude Code auto-enables it without prompting.
 */
export async function ensureMcpServerTrust(projectPath: string): Promise<void> {
  const key = await trustKey(projectPath, null);
  await updateClaudeJson('MCP server trust', (data) => applyMcpServerTrust(data, key));
}

/**
 * Everything a Claude spawn needs in ~/.claude.json, in ONE read-modify-write
 * under the lock: the working directory trusted, the "kangentic" MCP server
 * enabled for it, and the fullscreen diff panel closed (`diff-panel.ts`).
 *
 * It used to be three passes per spawn, each reading, parsing, stringifying
 * and rewriting the whole file (1.5 MB on a dogfooding machine, about 7 ms of
 * parse and stringify on main per pass). The read and the write are
 * asynchronous, and an unchanged file is not written.
 *
 * A file that exists but does not parse as a JSON object is left untouched,
 * as it is by the two single-purpose writers above.
 *
 * For a Claude installed in a WSL distro (`place`), the distro's own file,
 * keyed by the directory as the distro sees it.
 *
 * A spawn inside a dev preview's throwaway project also answers the external
 * imports question no, on that project's root entry, where Claude keeps it
 * (`declineExternalClaudeMdImports` says why the boot's answer is not enough).
 *
 * It also trusts the repository the directory belongs to. Since 2.1.337 Claude
 * keys folder trust by repository: a worktree's own entry no longer skips the
 * dialog ("This folder is part of the repository at ..."), and only the
 * repository root's entry counts (`claudeRepositoryRoot` says which root, and
 * which it never trusts, a repository holding the home folder among them). The
 * root is trusted even above the project folder, for a project that is a
 * monorepo's subfolder: a worktree is a checkout of that whole repository, and
 * answering Claude's dialog yes would trust the same root. The root is the
 * user's own entry, so it gets no `kangentic` MCP approval, and the removal and
 * sweep below never drop it, since Kangentic did not make it. An account folder
 * gets it from the home at its refresh, which runs after this write
 * (`deriveClaudeAccountState` drops only Kangentic-made folders). A dev
 * preview's project is a repository of its own, and the refresh does drop it,
 * so this write is also what trusts it again after the boot's.
 */
export async function ensureClaudeSpawnConfig(workingDirectory: string, place: CliPlace | null = null): Promise<void> {
  const key = await trustKey(workingDirectory, place);
  const previewRoot = place ? null : previewProjectRoot(path.resolve(workingDirectory));
  const previewKey = previewRoot === null ? null : await trustKey(previewRoot, null);
  const homesNeverTrusted = place?.kind === 'wsl' ? [os.homedir(), place.facts.homeUnc] : [os.homedir()];
  const repositoryRoot = await claudeRepositoryRoot(workingDirectory, homesNeverTrusted);
  const repositoryKey = repositoryRoot === null ? null : await trustKey(repositoryRoot, place);
  // A spawn at the root itself has one entry to trust, written by the first change below.
  const rootKey = repositoryKey === key ? null : repositoryKey;
  await updateClaudeJson('spawn config', (data) => {
    // Every change applied, then one write if any changed.
    const changes = [
      applyFolderTrust(data, key),
      applyMcpServerTrust(data, key),
      applyDiffPanelClosed(data),
      previewKey === null ? false : applyExternalImportsDeclined(data, previewKey),
      rootKey === null ? false : applyFolderTrust(data, rootKey),
    ];
    return changes.some(Boolean);
  }, place);
}

/**
 * A `projects` key as compared: Windows paths compare without case. A
 * case-insensitive macOS volume is not folded, so a key whose case differs there
 * is kept, never dropped by mistake.
 */
function comparableKey(key: string): string {
  return process.platform === 'win32' ? key.toLowerCase() : key;
}

/** Drop every `projects` entry filed under one of `keys`. Answers how many it dropped. */
function applyEntriesRemoved(data: Record<string, unknown>, keys: readonly string[]): number {
  if (!data.projects || typeof data.projects !== 'object') return 0;
  const projects = data.projects as Record<string, unknown>;
  const targets = new Set(keys.map(comparableKey));
  let dropped = 0;
  for (const existing of Object.keys(projects)) {
    if (!targets.has(comparableKey(existing))) continue;
    delete projects[existing];
    dropped += 1;
  }
  return dropped;
}

/**
 * Drop a removed worktree's entry from ~/.claude.json. Kangentic trusts every
 * folder it starts Claude in (`ensureClaudeSpawnConfig`), and nothing removed
 * the entry again: a dogfooding machine held 6,456 of them for folders long
 * gone, in a 2.6 MB file Claude rewrites whole under its lock. The entry is the
 * folder's (trust, allowed tools, MCP choices), so all of it goes. Only for a
 * folder Kangentic made (`isKangenticMadeFolder`).
 *
 * Only the home's file: an account's copy follows it at its next refresh
 * (`deriveClaudeAccountState`), and a running Claude keeps the removal, since
 * its own save re-reads the file under the lock and merges `projects` from what
 * it read (measured on 2.1.331, `scripts/probe-claude-json-removal.js`).
 */
export async function removeWorktreeEntry(worktreePath: string, place: CliPlace | null = null): Promise<void> {
  const key = await trustKey(worktreePath, place);
  if (!isKangenticMadeFolder(key)) return;
  await updateClaudeJson('removed worktree entry', (data) => applyEntriesRemoved(data, [key]) > 0, place);
}

/**
 * Drop the entries of every Kangentic-made folder that is gone: the ones from
 * before `removeWorktreeEntry` existed, and any whose removal ran while the app
 * was not (a preview stopped with its terminal closed, a crash). A folder whose
 * owner is gone too keeps its entry (`goneKangenticMadeFolders`). The folders
 * are checked outside the lock. Under it the file is read again and the gone
 * ones are checked once more (`stillGone`), so a worktree a spawn recreated and
 * trusted meanwhile keeps its entry. Answers how many entries it dropped.
 */
export async function sweepRemovedFolderEntries(exists: (folderPath: string) => Promise<boolean> = folderExists): Promise<number> {
  let snapshot: Record<string, unknown> | null;
  try {
    snapshot = parseObject(await fsPromises.readFile(claudeJsonPath(null), 'utf-8'));
  } catch {
    // report-ok: no ~/.claude.json, or one that cannot be read, holds nothing to sweep.
    return 0;
  }
  const projects = snapshot?.projects;
  if (!projects || typeof projects !== 'object') return 0;
  const gone = await goneKangenticMadeFolders(Object.keys(projects).filter(isKangenticMadeFolder), exists);
  if (gone.length === 0) return 0;
  let dropped = 0;
  await updateClaudeJson('removed folder sweep', async (data) => {
    dropped = applyEntriesRemoved(data, await stillGone(gone, exists));
    return dropped > 0;
  });
  return dropped;
}

/** How Windows refuses to replace a file another process holds open: a
 *  scanner or indexer, or a sibling Claude rewriting it. Usually for a moment. */
const RENAME_HELD_CODES = new Set(['EPERM', 'EACCES', 'EBUSY']);
const RENAME_ATTEMPTS = 5;
const RENAME_RETRY_STEP_MS = 50;

/** Rename `from` onto `to`, retrying while `to` is held open. False when it is
 *  still held after the last attempt; any other failure throws. */
async function renameRetryingWhileHeld(from: string, to: string): Promise<boolean> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fsPromises.rename(from, to);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === undefined || !RENAME_HELD_CODES.has(code)) throw error;
      if (attempt >= RENAME_ATTEMPTS) return false;
      await new Promise((resolve) => setTimeout(resolve, RENAME_RETRY_STEP_MS * attempt));
    }
  }
}

function parseObject(raw: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}
