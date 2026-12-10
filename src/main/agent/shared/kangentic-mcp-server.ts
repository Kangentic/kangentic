import path from 'node:path';
import { WslHookInbox } from '../../pty/readers/wsl-hook-inbox';
import { toForwardSlash } from '../../shared/paths';
import { resolveBridgeScript } from './bridge-utils';
import { cliPathForTarget, type CliPlace } from './cli-target';
import { LOGIN_SHELL_TIMEOUT_MS, awaitHookNode, hookNodeStateNow, type HookNodeState } from './hook-node';
import { KANGENTIC_MCP_TOKEN_ENV, KANGENTIC_MCP_URL_ENV } from './mcp-relay-env';
import {
  WSL_MCP_REQUEST_HEAD,
  WSL_MCP_TOKEN_ENV,
  copyWslHookScriptInto,
  prepareWslHookTransport,
  wslHookPaths,
  wslMcpServerLaunch,
  wslReachesLoopback,
} from './wsl-hook-transport';

/**
 * The variable a static config entry names the bridge's script by, for a CLI
 * whose Kangentic entry lives in a file every session in a folder shares and
 * which fills `${...}` references from its environment (Cursor, Gemini): the
 * entry stays the same bytes, and each session's environment points it at the
 * script in its own directory.
 */
export const KANGENTIC_MCP_BRIDGE_SCRIPT_ENV = 'KANGENTIC_MCP_BRIDGE_SCRIPT';

/** `KANGENTIC_MCP_BRIDGE_SCRIPT_ENV` for a session or run whose bridge lives in `directory`, in the distro's form. */
export function mcpBridgeScriptEnv(directory: string, place: CliPlace): Record<string, string> {
  return { [KANGENTIC_MCP_BRIDGE_SCRIPT_ENV]: cliPathForTarget(wslHookPaths(directory).script, place) };
}

/**
 * Kangentic's MCP server as one CLI must be given it. Each adapter maps this to
 * its own config format; none decides the shape itself.
 *
 * - `http`: the loopback URL and its token. A CLI on this machine, or in a WSL
 *   distro on mirrored networking, whose loopback is this machine's.
 * - `stdio`: the WSL hook transport's bridge, for a distro on NAT networking,
 *   which cannot reach this machine's loopback. The CLI starts `command` with
 *   `args` and passes the token in the server's environment as `tokenEnv`
 *   (Claude through the server's `env`, Codex through `env_vars`), never argv.
 *
 * A CLI that cannot be given a URL and a token header per session takes the
 * relay instead (`kangenticMcpRelay`).
 */
export type KangenticMcpServer =
  | { kind: 'http'; url: string; token: string }
  | { kind: 'stdio'; command: string; args: string[]; tokenEnv: string; token: string };

/**
 * The server for a CLI that runs in `place`. For the bridge, prepares the
 * transport in `directory`, so a CLI with no hooks still gets the folders and
 * the signal file a relay watches: a session's own directory, whose relay
 * `performSpawn` attaches with the session, or a headless run's, whose relay
 * the run starts (`startRunMcpRelay`). Throws when the transport cannot be
 * written, as the builder's other config writes do.
 */
export function kangenticMcpServer(input: { url: string; token: string; place: CliPlace | null; directory: string }): KangenticMcpServer {
  if (!input.place || wslReachesLoopback(input.place)) return { kind: 'http', url: input.url, token: input.token };
  const launch = wslMcpServerLaunch(prepareWslHookTransport(input.directory), input.place, input.url);
  return { kind: 'stdio', ...launch, tokenEnv: WSL_MCP_TOKEN_ENV, token: input.token };
}

/** A stdio MCP server a CLI starts, the same for every session in a folder. */
export interface KangenticMcpRelay {
  command: string;
  args: string[];
}

/**
 * Kangentic's MCP server as a stdio server that reads its URL and token from
 * the session's environment (`kangenticMcpRelayEnv`), for a CLI that takes no
 * header on an HTTP server, or that reads its servers from a file every session
 * in a folder shares. The entry names no session, so it can be saved, shared or
 * approved once.
 *
 * - On this machine: the app's own unpacked `mcp-relay-bridge.js`, run by the
 *   user's node (`mcpRelayState` says whether there is one). Never a copy in
 *   the folder: a saved entry outlives the folder's files.
 * - In a distro, on mirrored networking too, or on an SSH host: the folder's
 *   copy of the WSL hook transport's script, which needs no node. It finds the
 *   session's own folder through `KANGENTIC_WSL_HOOK_DIR`, so the session needs
 *   its transport prepared there (`prepareWslHookTransport`), and an adapter
 *   that runs on hosts declares the copy in `remoteFiles()`. Throws when the
 *   copy cannot be written.
 */
export function kangenticMcpRelay(input: { place: CliPlace | null; directory: string; copyName: string }): KangenticMcpRelay {
  if (!input.place) return { command: 'node', args: [toForwardSlash(resolveBridgeScript('mcp-relay-bridge'))] };
  const script = copyWslHookScriptInto(input.directory, input.copyName);
  return { command: 'sh', args: [cliPathForTarget(script, input.place), WSL_MCP_REQUEST_HEAD] };
}

/** What a session's environment carries for its relay. A session given neither lists no tools. */
export function kangenticMcpRelayEnv(input: { url: string; token: string }): Record<string, string> {
  return { [KANGENTIC_MCP_URL_ENV]: input.url, [KANGENTIC_MCP_TOKEN_ENV]: input.token };
}

/**
 * How long a spawn waits for the node lookup before it decides: longer than the
 * lookup may run. A spawn that went on without the answer would wire its session
 * one way, and everything that asks later would read the other.
 */
const RELAY_NODE_WAIT_MS = LOGIN_SHELL_TIMEOUT_MS + 2_000;

/** Whether `kangenticMcpRelay` can run: `unknown` until the boot's node lookup has answered. */
export type McpRelayState = 'yes' | 'no' | 'unknown';

/** A node the lookup found in the login shell's PATH is on the session's PATH too, so it counts. */
function relayStateOf(node: HookNodeState): McpRelayState {
  return node === 'login_shell' ? 'yes' : node;
}

/**
 * Whether the relay can run for a CLI in `place`. In a distro or on a host it
 * is the `sh` script, which needs nothing. On this machine it needs the user's
 * node, which Kangentic looks up once at boot (`hook-node.ts`).
 *
 * `performSpawn` waits for that lookup too late for this: the adapter has built
 * its command and written its config by then. So an adapter that asks here
 * awaits `awaitMcpRelayState` in `ensureTrust`, which every spawn path runs
 * before `buildCommand`. What `unknown` means is the adapter's own call: one
 * that can also reach the server over HTTP falls back to that.
 */
export function mcpRelayState(place: CliPlace | null): McpRelayState {
  return place ? 'yes' : relayStateOf(hookNodeStateNow());
}

/** `mcpRelayState`, once the node lookup has answered, or `unknown` when it outlasts its own limit. */
export async function awaitMcpRelayState(place: CliPlace | null): Promise<McpRelayState> {
  return place ? 'yes' : relayStateOf(await awaitHookNode(RELAY_NODE_WAIT_MS));
}

/**
 * The relay a headless run's bridge needs, for the run's lifetime: a run has no
 * session, so nothing else watches its directory, and without a relay every
 * tool call waits out the CLI's own timeout. Returns the stop; nothing to stop
 * for a server the CLI dials itself.
 */
export function startRunMcpRelay(directory: string, server: KangenticMcpServer | null): () => void {
  if (server?.kind !== 'stdio') return () => undefined;
  const inbox = new WslHookInbox({ sessionDirectory: directory, eventsOutputPath: path.join(directory, 'events.jsonl'), onAppended: () => undefined });
  inbox.start();
  return () => inbox.close();
}
