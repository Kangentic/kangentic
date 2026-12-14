import fs from 'node:fs';
import path from 'node:path';
import { msg } from '@lingui/core/runtime-macro';
import { translateText } from '../../../i18n/main-i18n';
import { ensureLocalGitExcludes } from '../../shared/git-exclude';
import { kangenticMcpRelay, mcpRelayState } from '../../shared/kangentic-mcp-server';
import { KANGENTIC_MCP_TOKEN_ENV } from '../../shared/mcp-relay-env';
import { prepareWslHookTransport } from '../../shared/wsl-hook-transport';
import type { CliPlace } from '../../shared/cli-target';

/**
 * Kangentic's MCP server in a Kimi Code session's working folder.
 *
 * Kimi Code CLI has no MCP flag or env var for one session. It reads
 * `~/.kimi-code/mcp.json` and `<cwd>/.kimi-code/mcp.json`, loads a project
 * file's servers once the folder is trusted (`en/customization/mcp.md`), and
 * reads the file again when it changes under a running session (2.9.1). The docs
 * name no `${VAR}` expansion, so a URL in it is literal and every session in
 * the folder shares it. With two 2.9.1 sessions, the first one's calls moved to
 * the second one's URL as soon as the second started.
 *
 * So the entry is the stdio relay (`kangenticMcpRelay`), which names no session.
 * A stdio server inherits the CLI's environment (`mergeStdioEnv` in
 * `packages/agent-core-v2/src/mcpCore/client-stdio.ts`), where the relay finds
 * this session's URL and token (`buildEnv`). The same two sessions each kept
 * their own URL.
 *
 * With no node on this machine the relay cannot start, so the entry is the HTTP
 * one. `bearerTokenEnvVar` keeps the token off disk, but the URL is the folder's
 * again, and `kangenticMcp` answers `'shared-folder'` (`kimiRelayRuns`).
 *
 * A Windows session and a WSL session in one folder need different entries, so
 * both read the later one's. A file Kangentic creates is kept out of
 * `git status`.
 *
 * A file Kangentic cannot read as JSON with an object `mcpServers` is never
 * rewritten, since a rewrite would drop every server the user keeps there.
 */
const KIMI_PROJECT_MCP_FILE = path.join('.kimi-code', 'mcp.json');

/** The folder's copy of the hook transport's script, which is the relay in a distro or on a host. */
export const KIMI_WSL_HOOK_COPY_NAME = 'kimi-wsl-hook.sh';

type JsonObject = Record<string, unknown>;

type ProjectMcpConfig =
  | { kind: 'absent' }
  | { kind: 'usable'; config: JsonObject; servers: JsonObject }
  | { kind: 'unusable' };

function configPathOf(directory: string): string {
  return path.join(directory, KIMI_PROJECT_MCP_FILE);
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** A file where the `.kimi-code` folder would go, which a write could not get past. */
function folderIsAFile(configPath: string): boolean {
  try {
    return fs.statSync(path.dirname(configPath)).isFile();
  } catch {
    return false;
  }
}

function readConfig(configPath: string): ProjectMcpConfig {
  let text: string;
  try {
    text = fs.readFileSync(configPath, 'utf-8');
  } catch (error) {
    // POSIX reads that file as ENOTDIR and Windows as ENOENT, so it is asked directly.
    const absent = (error as NodeJS.ErrnoException).code === 'ENOENT' && !folderIsAFile(configPath);
    return absent ? { kind: 'absent' } : { kind: 'unusable' };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { kind: 'unusable' };
  }
  if (!isJsonObject(parsed)) return { kind: 'unusable' };
  const servers = parsed.mcpServers ?? {};
  if (!isJsonObject(servers)) return { kind: 'unusable' };
  return { kind: 'usable', config: parsed, servers };
}

/**
 * Whether a session's entry is the relay, so its URL is its own. A node lookup
 * that has not answered counts as no, because HTTP works without node.
 */
export function kimiRelayRuns(place: CliPlace | null): boolean {
  return mcpRelayState(place) === 'yes';
}

/**
 * Kangentic's entry for a session in `workingDirectory`. In a distro or on a
 * host the relay is the folder's copy of the hook transport's script, which
 * publishes through the session's own directory, so that is prepared too.
 */
export function kimiKangenticMcpEntry(input: {
  url: string;
  place: CliPlace | null;
  workingDirectory: string;
  sessionDirectory: string;
}): JsonObject {
  const { place, workingDirectory } = input;
  if (!kimiRelayRuns(place)) return { url: input.url, bearerTokenEnvVar: KANGENTIC_MCP_TOKEN_ENV };
  if (place) {
    prepareWslHookTransport(input.sessionDirectory);
    ensureLocalGitExcludes(workingDirectory, ['.kangentic/']);
  }
  const relay = kangenticMcpRelay({ place, directory: workingDirectory, copyName: KIMI_WSL_HOOK_COPY_NAME });
  return { command: relay.command, args: relay.args };
}

/**
 * Add Kangentic's entry to `<directory>/.kimi-code/mcp.json`, keeping the
 * user's servers, and report whether it is there. Throws when the write
 * fails: the builder's caller reports a failed spawn, as for any adapter whose
 * MCP config the CLI reads at start.
 */
export function writeKimiProjectMcpConfig(directory: string, entry: JsonObject): boolean {
  const configPath = configPathOf(directory);
  const current = readConfig(configPath);
  if (current.kind === 'unusable') {
    console.warn(`[kimi] Left ${configPath} as it is: it is not JSON Kangentic can merge its server into.`);
    return false;
  }
  if (current.kind === 'usable' && JSON.stringify(current.servers.kangentic) === JSON.stringify(entry)) return true;
  // Excluded before the write, so the check sees the user's file, not ours.
  if (current.kind === 'absent') ensureLocalGitExcludes(directory, ['.kimi-code/mcp.json']);
  const existing = current.kind === 'usable' ? current : { config: {}, servers: {} };
  const merged = { ...existing.config, mcpServers: { ...existing.servers, kangentic: entry } };
  // sync-write-ok: the CLI reads this file at start and nothing else carries
  // Kangentic's server to it; a throw reaches the spawn preamble, which
  // reports and notifies (notifySpawnBlocked).
  fs.mkdirSync(path.dirname(configPath), { recursive: true });
  // sync-write-ok: see the mkdir above.
  fs.writeFileSync(configPath, JSON.stringify(merged, null, 2));
  return true;
}

/**
 * Why `writeKimiProjectMcpConfig` would leave `<directory>` without
 * Kangentic's entry, or null when it would not.
 */
export function kimiProjectMcpConfigProblem(directory: string): string | null {
  const configPath = configPathOf(directory);
  return readConfig(configPath).kind === 'unusable'
    ? translateText(msg`${{ configPath }} is not JSON Kangentic can add its server to`)
    : null;
}

/**
 * Remove Kangentic's entry from `<directory>/.kimi-code/mcp.json`, leaving the
 * user's servers, and the file itself only when nothing else is in it.
 */
export function removeKimiProjectMcpConfig(directory: string): void {
  const configPath = configPathOf(directory);
  const current = readConfig(configPath);
  if (current.kind !== 'usable' || !('kangentic' in current.servers)) return;
  const userServers: JsonObject = { ...current.servers };
  delete userServers.kangentic;
  const remaining: JsonObject = { ...current.config };
  if (Object.keys(userServers).length > 0) remaining.mcpServers = userServers;
  else delete remaining.mcpServers;
  try {
    if (Object.keys(remaining).length === 0) {
      fs.rmSync(configPath, { force: true });
      return;
    }
    fs.writeFileSync(configPath, JSON.stringify(remaining, null, 2));
  } catch (error) {
    console.error(`[kimi] Failed to clean up MCP config: ${configPath}`, error);
  }
}
