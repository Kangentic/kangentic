import fs from 'node:fs';
import path from 'node:path';
import { collectRelocationPairs, renameOrMergeDirectory, atomicWriteFileWithBackup } from '../../shared/relocation-utils';
import { grokHomeDir, cwdToSessionsDirName } from './session-paths';
import { cursorProjectSlug } from '../cursor/session-paths';
import { normalizeForCompare } from './trust-manager';

/**
 * Migrate Grok Build's per-project data when a Kangentic project (or a
 * single task worktree) is relocated.
 *
 * Three path-keyed stores live OUTSIDE the project folder:
 *
 * 1. `~/.grok/sessions/<encodeURIComponent(cwd)>/` - the Grok 1.x per-cwd
 *    session store. Renaming the encoded directory keeps `--resume`, the
 *    telemetry tail, and the transcript parser pointed at the moved data (the
 *    Droid slug-rename precedent).
 * 2. `~/.grok/agent-host/projects/<slug>/` - the Grok 2.x per-cwd folder that
 *    holds `agent-transcripts/`, the file every transcript reader opens. The
 *    slug is many-to-one (`/a/b-c` and `/a/b/c` share one), so the folder is
 *    merged into the new slug, never overwriting what is already there.
 * 3. `~/.grok/trusted_folders.toml` - folder-trust entries keyed by the
 *    absolute path. Header paths under the old location are rewritten so
 *    the relocated project keeps its trust decision (the Codex
 *    `[projects.'...']` precedent).
 *
 * Best-effort and non-destructive throughout: directories are renamed or
 * merged (never deleted), the TOML rewrite goes through backup + rename,
 * and every pair is guarded so a partial failure never blocks relocation.
 */
export async function migrateGrokProjectData(oldProjectPath: string, newProjectPath: string): Promise<void> {
  const sessionsRoot = path.join(grokHomeDir(), 'sessions');
  const agentHostProjectsRoot = path.join(grokHomeDir(), 'agent-host', 'projects');
  const pairs = collectRelocationPairs(oldProjectPath, newProjectPath);

  for (const pair of pairs) {
    try {
      renameOrMergeDirectory(
        findSessionsDirForCwd(sessionsRoot, pair.oldAbsolute),
        path.join(sessionsRoot, cwdToSessionsDirName(pair.newAbsolute)),
      );
    } catch (error) {
      console.warn(`[GROK_RELOCATE] Failed to migrate sessions for ${pair.oldAbsolute}:`, error);
    }
    try {
      const oldSlugDir = path.join(agentHostProjectsRoot, cursorProjectSlug(pair.oldAbsolute));
      const newSlugDir = path.join(agentHostProjectsRoot, cursorProjectSlug(pair.newAbsolute));
      // The merge is one level deep, so a new slug folder that already holds
      // `agent-transcripts/` would keep the old one whole under the old slug.
      // Merge the transcripts folder itself first; session ids are unique, so
      // only a same-id folder stays behind.
      if (fs.existsSync(newSlugDir)) {
        renameOrMergeDirectory(path.join(oldSlugDir, 'agent-transcripts'), path.join(newSlugDir, 'agent-transcripts'));
      }
      renameOrMergeDirectory(oldSlugDir, newSlugDir);
    } catch (error) { // report-ok: the merge deletes nothing, so a failed move leaves every transcript under the old slug to move again
      console.warn(`[GROK_RELOCATE] Failed to migrate agent-host transcripts for ${pair.oldAbsolute}:`, error);
    }
  }

  try {
    rewriteTrustedFolderPaths(pairs);
  } catch (error) {
    console.warn('[GROK_RELOCATE] Failed to rewrite trusted_folders.toml:', error);
  }
}

/**
 * Resolve the on-disk sessions directory for a cwd, tolerating an encoding
 * mismatch between the key we compute and the key grok actually wrote (e.g.
 * a drive-letter casing difference on Windows) - the same hazard
 * session-paths.ts's `findSessionDirAcrossCwds` defends the attach path
 * against. The exact-encoded path wins when present; otherwise a one-level
 * scan of the sessions root looks for a key that DECODES to the same path
 * under `normalizeForCompare`. Falls back to the exact-encoded path (a
 * no-op rename source) when nothing matches.
 */
function findSessionsDirForCwd(sessionsRoot: string, cwd: string): string {
  const exact = path.join(sessionsRoot, cwdToSessionsDirName(cwd));
  if (fs.existsSync(exact)) return exact;

  let cwdKeys: string[];
  try {
    cwdKeys = fs.readdirSync(sessionsRoot);
  } catch {
    return exact;
  }
  for (const cwdKey of cwdKeys) {
    try {
      if (pathsEqual(decodeURIComponent(cwdKey), cwd)) {
        return path.join(sessionsRoot, cwdKey);
      }
    } catch {
      // Malformed percent-encoding in a foreign directory name - skip.
    }
  }
  return exact;
}

function rewriteTrustedFolderPaths(
  pairs: Array<{ oldAbsolute: string; newAbsolute: string }>,
): void {
  const storePath = path.join(grokHomeDir(), 'trusted_folders.toml');
  let content: string;
  try {
    content = fs.readFileSync(storePath, 'utf-8');
  } catch {
    return;
  }

  let changed = false;
  const rewritten = content.split('\n').map((line) => {
    // Accept BOTH TOML key quote styles, matching trust-manager.ts's
    // parseHeaderLine - grok itself writes single-quoted literals, but a
    // double-quoted entry is legal TOML and must not be silently left
    // pointing at the old path.
    const match = line.match(/^(\s*\[folders\.)(?:'([^']+)'|"([^"]+)")(\]\s*)$/);
    if (!match) return line;
    const headerPath = match[2] ?? match[3];
    for (const pair of pairs) {
      if (pathsEqual(headerPath, pair.oldAbsolute)) {
        // A path containing a single quote cannot be a TOML literal key.
        if (pair.newAbsolute.includes("'")) return line;
        changed = true;
        // Always rewrite as a single-quoted literal: the new path is
        // emitted raw, and a basic (double-quoted) string would need
        // backslash escaping on Windows paths.
        return `${match[1]}'${path.resolve(pair.newAbsolute)}'${match[4]}`;
      }
    }
    return line;
  });

  if (!changed) return;
  atomicWriteFileWithBackup(storePath, rewritten.join('\n'), { logTag: '[GROK_RELOCATE]' });
}

function pathsEqual(a: string, b: string): boolean {
  return normalizeForCompare(a) === normalizeForCompare(b);
}
