import { compareVersions } from '../../../../shared/release/version-compare';

/**
 * Whether a Claude Code takes `--safe-mode`, which every background run of Kangentic's passes (the
 * idle usage read, the plan check, the model list handshake and the `/model` picker) so the user's
 * hooks, plugins and MCP servers never load for a run they did not start.
 *
 * 2.1.169 is the first release that knows it. Run in a Linux container (task #1531): 2.1.138 and
 * 2.1.168 print `error: unknown option '--safe-mode'` and exit 1, and 2.1.169 answers. Sentry
 * DESKTOP-4E was a 2.1.138 whose every usage read failed that way.
 *
 * On an older CLI those runs are skipped, not made without the flag, which would start the user's
 * hooks and MCP servers in the background. They fail there either way.
 */
export const SAFE_MODE_SINCE = '2.1.169';

export const SAFE_MODE_FLAG = '--safe-mode';

/** The version each CLI path answered in this launch. Written by the adapter's own detection. */
const versionByCliPath = new Map<string, string>();

/** Keeps the version a live detection read at `cliPath`, or forgets it when it read none. */
export function noteClaudeCliVersion(cliPath: string, version: string | null): void {
  if (version === null) versionByCliPath.delete(cliPath);
  else versionByCliPath.set(cliPath, version);
}

/**
 * False only for a CLI known to be older than `SAFE_MODE_SINCE`. A path nothing detected, and a
 * version that is not `major.minor.patch` (which `compareVersions` would read as 0), count as new
 * enough: the run then fails and is reported as before, and is never skipped on a guess.
 */
export function claudeTakesSafeMode(cliPath: string): boolean {
  const version = versionByCliPath.get(cliPath);
  if (version === undefined || !/^\d+\.\d+\.\d+$/.test(version)) return true;
  return compareVersions(version, SAFE_MODE_SINCE) >= 0;
}
