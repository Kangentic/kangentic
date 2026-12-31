import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { StoredCliTarget } from '../../../../shared/types';
import { cliPathForTarget, hostPathForTarget, isSshPlace, placeFromStored, type CliPlace } from '../../shared/cli-target';

/**
 * Claude Code writes each backgrounded Bash's combined output to a temp file
 * at:
 *
 *   <os.tmpdir()>/claude/<folder>/<live-session-id>/tasks/<shellId>.output
 *
 * The bg-shell watcher stats this file each poll cycle; growth (size or mtime
 * advancing) is positive liveness evidence for a NAMED shell that never got an
 * OS PID, keeping a genuinely-running shell from being reclaimed at the 5-min
 * named-shell cap (Incident B). All path-layout knowledge lives here so the
 * generic watcher stays agent-agnostic (agent-adapters-boundary).
 *
 * `<folder>` was a munge of the cwd until 2026-11-02, when Claude Code changed it
 * to 16 hex characters. One cwd keeps one name, but no SHA or MD5 hash of the cwd
 * tried gives it, so do not derive it. From 2.1.334 on the CLI
 * reports the whole path with the command it starts, and that path is used. A
 * version with the hex folders but older than 2.1.334 reports no path, so its
 * shells stay on the cap. Never list `<tmp>/claude` to find one: it held over
 * 4,000 folders on one computer, and a failed lookup runs again on every poll.
 */

/** Shell ids are short word-char/dash slugs; bound the length defensively. */
const SHELL_ID_PATTERN = /^[\w-]{1,64}$/;

/**
 * Compute the tasks-directory cwd munge of a Claude Code from before the hex
 * folders: replace each of `\ / : .` with `-`, leaving every other character
 * (including `_` and `-`) intact.
 *
 * This is DELIBERATELY NOT `claudeProjectSlug` (transcript-parser.ts), which
 * replaces ALL non-alphanumerics. The `~/.claude/projects/` slug and the
 * temp `tasks/` dir use different munges; using the projects slug here would
 * mangle a cwd containing underscores. Verified against the real directory
 * name on 2026-06-11.
 */
export function claudeTasksCwdSlug(cwd: string): string {
  return cwd.replace(/[\\/:.]/g, '-');
}

/**
 * The path Claude reported, as this computer can open it, or null when it is not
 * this shell's output file. A Claude in a WSL distro reports a Linux path, read
 * through the distro's share. The file itself is not checked: the caller stats it.
 */
function reportedOutputFile(reportedPath: string, shellId: string, place: CliPlace | null): string | null {
  const isAbsolute = place ? reportedPath.startsWith('/') : path.isAbsolute(reportedPath);
  if (!isAbsolute) return null;
  const [folder, fileName] = reportedPath.split(/[\\/]/).slice(-2);
  if (folder !== 'tasks' || fileName !== `${shellId}.output`) return null;
  return hostPathForTarget(reportedPath, place);
}

/**
 * Resolve the output file for a named background shell, or null when it cannot
 * be located. The path Claude reported wins. Without one (a CLI before 2.1.334),
 * the file is looked for under the munged cwd: the live Claude session id
 * segment can differ from Kangentic's stored `claudeSessionId` (resume forks the
 * id), so every session dir there is probed for `tasks/<shellId>.output`, and the
 * newest-mtime match wins (shell ids are unique random slugs, so multiple hits
 * are theoretical).
 *
 * Always null for a session on an SSH host: its files are not on this computer,
 * and `/tmp` or a reported path would name some other file here.
 *
 * `baseTmpDir` is injectable for tests; production passes none and uses
 * `os.tmpdir()`, or for a Claude installed in a WSL distro (`cliTarget`) the
 * distro's `/tmp` through its share, keyed by the path the distro ran in. All
 * filesystem access is wrapped so any error yields null.
 */
export function resolveBackgroundTaskOutputFile(
  options: { cwd: string; shellId: string; cliTarget?: StoredCliTarget | null; reportedPath?: string | null },
  baseTmpDir?: string,
): string | null {
  const { cwd, shellId } = options;
  if (!SHELL_ID_PATTERN.test(shellId)) return null;

  const place = placeFromStored(options.cliTarget);
  // A stored target with no place to read (a distro whose homes were not kept) is
  // not this machine either.
  if (isSshPlace(place) || (options.cliTarget && !place)) return null;

  const reported = options.reportedPath ? reportedOutputFile(options.reportedPath, shellId, place) : null;
  if (reported) return reported;

  const temporaryRoot = baseTmpDir ?? (place ? hostPathForTarget('/tmp', place) : os.tmpdir());
  const projectDir = path.join(temporaryRoot, 'claude', claudeTasksCwdSlug(place ? cliPathForTarget(cwd, place) : cwd));
  let sessionDirs: string[];
  try {
    sessionDirs = fs.readdirSync(projectDir);
  } catch {
    return null;
  }

  let bestPath: string | null = null;
  let bestMtimeMs = -Infinity;
  for (const sessionDir of sessionDirs) {
    const candidate = path.join(projectDir, sessionDir, 'tasks', `${shellId}.output`);
    try {
      const stats = fs.statSync(candidate);
      if (stats.isFile() && stats.mtimeMs > bestMtimeMs) {
        bestMtimeMs = stats.mtimeMs;
        bestPath = candidate;
      }
    } catch {
      // No file for this shell under this session dir; try the next.
    }
  }
  return bestPath;
}
