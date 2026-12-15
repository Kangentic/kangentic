import * as fs from 'node:fs';
import * as path from 'node:path';
import type { SpawnFolderTrust } from '../../../../shared/types';
import { atomicWriteFileWithBackup } from '../../shared/relocation-utils';
import { cliPathForTarget, type CliPlace } from '../../shared/cli-target';
import { folderExists, goneKangenticMadeFolders, isKangenticMadeFolder, stillGone } from '../../shared/kangentic-made-folder';
import {
  withCodexConfigLock,
  configTomlPath,
  readTrustLevel,
  parseHeaderLine,
  normalizeForCompare,
  stripLongPathPrefix,
} from './config-toml';

/** What one trust write came to. `unknown` is the adapter's word for a folder it kept no outcome for. */
export type FolderTrustOutcome = Exclude<SpawnFolderTrust, 'unknown'>;

/**
 * Pre-approve Codex's per-directory trust for a spawn directory, so a
 * Kangentic-launched session does not stop on
 * "Do you trust the contents of this directory?".
 *
 * Codex records the decision in `~/.codex/config.toml`:
 *
 *   [projects.'C:\Users\dev\proj']
 *   trust_level = "trusted"
 *
 * Why the pre-approval has to exist rather than relying on the user:
 *
 * - The screen holds the prompt Kangentic passes, so a task would sit there
 *   until someone answers it.
 * - On codex-cli 0.141.0 an answer did not carry forward. Accepting recorded
 *   only that one worktree, and the next task asked again. On 0.177.4 the
 *   answer is saved under the main checkout, by its real path, and covers the
 *   project's other worktrees (measured on Linux, 2026-12-15). The first task
 *   in a project would still stop, and an older Codex stops on each.
 * - The per-invocation `-c` override does not work here: trust is resolved
 *   before config overrides are applied (verified with a project-local
 *   `.codex/config.toml` marker, which stayed unloaded under
 *   `-c projects.'<path>'.trust_level=trusted`). A file write is the only
 *   mechanism Codex offers.
 *
 * This mirrors what Kangentic already does for Claude
 * (`hasTrustDialogAccepted` in `~/.claude.json`), Gemini, and Qwen
 * (`trustedFolders.json`). The trust boundary is Kangentic itself: the user
 * opened this project, and the directory being approved is a worktree
 * Kangentic created from it.
 *
 * The one thing it will not do is overrule the user. An explicit
 * `trust_level` already recorded for the directory is left alone (so a
 * deliberate `"untrusted"` stays), and a project root explicitly marked
 * `"untrusted"` suppresses approval for the worktrees under it.
 *
 * The table names the folder as it was opened, link included. Codex 0.177.4
 * looks that spelling up as well as the real path, so a project under a linked
 * folder is not asked about (measured on Linux with the link at the top level,
 * one level down, and as `/home` itself).
 *
 * Answers what the write came to, for the launch report's `folder_trust`.
 */
export async function ensureWorktreeTrust(workingDirectory: string, place: CliPlace | null = null): Promise<FolderTrustOutcome> {
  return withCodexConfigLock(() => ensureWorktreeTrustSync(workingDirectory, place));
}

/**
 * Recover the owning project root from a Kangentic worktree path, which
 * always lives at `<projectRoot>/.kangentic/worktrees/<slug>`. Returns null
 * for a spawn directly in the project root. Same marker Claude's
 * trust-manager uses to find the parent entry.
 */
function projectRootForWorktree(resolvedPath: string): string | null {
  const marker = `${path.sep}.kangentic${path.sep}worktrees${path.sep}`;
  const markerIndex = resolvedPath.indexOf(marker);
  return markerIndex === -1 ? null : resolvedPath.substring(0, markerIndex);
}

/**
 * Drop the trust table for a worktree Kangentic has just deleted.
 *
 * Kangentic writes one table per worktree, so without this a project
 * accumulates one dead `[projects.'...']` table per task, forever.
 * (One developer machine had 473 such entries before this existed.)
 *
 * Only the table `ensureWorktreeTrust` writes is removed, a sole
 * `trust_level = "trusted"`, in either TOML quote, since a tool that rewrites the
 * file may swap them. A deliberate `"untrusted"` stays, and so does anything else
 * in there: the user or a future Codex put it there, and it is left alone even
 * though the directory is gone.
 *
 * For a Codex in a WSL distro (`place`), the table is the one
 * `ensureWorktreeTrust` wrote in the distro's config.toml, keyed by the
 * directory as the distro saw it.
 */
export async function removeWorktreeTrust(worktreePath: string, place: CliPlace | null = null): Promise<void> {
  await withCodexConfigLock(() => removeTrustTablesSync([worktreePath], place));
}

/**
 * Drop the trust tables of every Kangentic-made folder that is gone
 * (`isKangenticMadeFolder`): worktrees removed before `removeWorktreeTrust`
 * existed or while the app was not running, and a dev preview's project roots,
 * which no removal ever named. A folder whose owner is gone too keeps its
 * table, since that is also what a drive that is not mounted looks like
 * (`goneKangenticMadeFolders`). The tables go in one rewrite, under the rules
 * `removeWorktreeTrust` follows, so only a sole `trust_level = "trusted"` table
 * is dropped. Answers how many it dropped.
 */
export async function sweepRemovedFolderTrust(exists: (folderPath: string) => Promise<boolean> = folderExists): Promise<number> {
  let content: string;
  try {
    content = await fs.promises.readFile(configTomlPath(null), 'utf-8');
  } catch {
    // report-ok: no config.toml, or one that cannot be read, holds nothing to sweep.
    return 0;
  }
  const folders = new Set<string>();
  for (const line of content.split('\n')) {
    const header = parseHeaderLine(line);
    if (header && isKangenticMadeFolder(header.innerPath)) folders.add(stripLongPathPrefix(header.innerPath));
  }
  const goneFolders = await goneKangenticMadeFolders(folders, exists);
  if (goneFolders.length === 0) return 0;
  // Checked once more under the lock a spawn's trust write takes, so a worktree
  // recreated at a gone folder's path meanwhile keeps its table (`stillGone`).
  return withCodexConfigLock(async () => removeTrustTablesSync(await stillGone(goneFolders, exists), null));
}

/** Drop the trust table of each folder, in one rewrite. Answers how many tables it dropped. */
function removeTrustTablesSync(folderPaths: readonly string[], place: CliPlace | null): number {
  const tomlPath = configTomlPath(place);
  const targets = new Set(folderPaths.map((folderPath) => {
    const windowsPath = path.resolve(folderPath);
    return normalizeForCompare(place ? cliPathForTarget(windowsPath, place) : windowsPath, place?.kind === 'ssh');
  }));

  let content: string;
  try {
    content = fs.readFileSync(tomlPath, 'utf-8');
  } catch {
    return 0;
  }

  const lines = content.split('\n');
  const kept: string[] = [];
  let removedCount = 0;
  let index = 0;

  while (index < lines.length) {
    const header = parseHeaderLine(lines[index]);
    if (!header || !targets.has(normalizeForCompare(header.innerPath, place?.kind === 'ssh'))) {
      kept.push(lines[index]);
      index += 1;
      continue;
    }

    // Collect the table body: everything up to the next table header.
    const body: string[] = [];
    let cursor = index + 1;
    while (cursor < lines.length && !/^\s*\[/.test(lines[cursor])) {
      body.push(lines[cursor]);
      cursor += 1;
    }

    const meaningful = body.filter((line) => line.trim().length > 0);
    const ourTable = meaningful.length === 1 && /^\s*trust_level\s*=\s*(?:"trusted"|'trusted')\s*(#.*)?$/.test(meaningful[0]);
    if (!ourTable) {
      kept.push(lines[index], ...body);
    } else {
      removedCount += 1;
      // The table's own body (including any blank lines trailing it) is
      // already dropped with it. `ensureWorktreeTrustSync` also writes a blank
      // separator line ahead of each table it appends, so drop that one line
      // too. Scoped to the single line before this header: a global blank-run
      // collapse would reflow spacing the user chose elsewhere in the file.
      if (kept.length > 0 && kept[kept.length - 1].trim() === '') kept.pop();
    }
    index = cursor;
  }

  if (removedCount === 0) return 0;

  // Full-file rewrite of a config the user owns, so it goes through the same
  // backup + temp-file + rename helper `project-relocation.ts` uses on this
  // exact file. A plain writeFileSync interrupted by a crash or a force-kill
  // would truncate every project's trust, not just the worktree being dropped.
  atomicWriteFileWithBackup(tomlPath, kept.join('\n'), { logTag: '[CODEX_TRUST]' });
  return removedCount;
}

function ensureWorktreeTrustSync(workingDirectory: string, place: CliPlace | null): FolderTrustOutcome {
  // A Codex installed in a WSL distro reads the distro's config.toml, keyed by
  // the directory exactly as the distro sees it (`/mnt/c/...`, in the case
  // Windows reports). Kangentic's own lookup of its entries ignores case
  // (`normalizeForCompare`), as it does on this machine.
  const tomlPath = configTomlPath(place);
  const windowsPath = path.resolve(workingDirectory);
  const windowsProjectRoot = projectRootForWorktree(windowsPath);
  const resolvedPath = place ? cliPathForTarget(windowsPath, place) : windowsPath;
  const projectRoot = windowsProjectRoot && place ? cliPathForTarget(windowsProjectRoot, place) : windowsProjectRoot;

  let content: string;
  try {
    content = fs.readFileSync(tomlPath, 'utf-8');
  } catch {
    content = '';
  }
  const lines = content.split('\n');

  // Never overwrite a decision Codex or the user already recorded, in
  // either direction. Any level but `trusted` answers `already_untrusted`.
  const hostPaths = place?.kind === 'ssh';
  const recordedLevel = readTrustLevel(lines, resolvedPath, hostPaths);
  if (recordedLevel !== null) return recordedLevel === 'trusted' ? 'already_trusted' : 'already_untrusted';

  // Respect a project-level deny: if the user marked the repo this worktree
  // came from as untrusted, do not quietly trust its worktrees.
  if (projectRoot && readTrustLevel(lines, projectRoot, hostPaths) === 'untrusted') return 'untrusted_root';

  // Single-quoted TOML literal: paths never contain a single quote on
  // Windows or macOS, and a literal string needs no backslash escaping.
  // A path that does contain one cannot be represented this way, and
  // reserializing the user's file to fix that is not worth the risk.
  if (resolvedPath.includes("'")) return 'quote_in_path';

  const table = `[projects.'${resolvedPath}']\ntrust_level = "trusted"\n`;
  const separator = content.length === 0 || content.endsWith('\n') ? '' : '\n';

  try {
    fs.mkdirSync(path.dirname(tomlPath), { recursive: true });
    fs.appendFileSync(tomlPath, `${separator}\n${table}`, 'utf-8');
    return 'written';
  } catch (error) {
    // Best-effort: a failure here only means the user sees Codex's trust
    // prompt, which is recoverable. It must never block the spawn.
    console.error('[codex] Failed to pre-approve directory trust', error);
    return 'write_failed';
  }
}
