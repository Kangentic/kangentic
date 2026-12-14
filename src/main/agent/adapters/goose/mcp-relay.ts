import fs from 'node:fs';
import { isUnixLikeShell } from '../../../shared/paths';
import type { CliPlace } from '../../shared/cli-target';
import { kangenticMcpRelay, mcpRelayState } from '../../shared/kangentic-mcp-server';
import type { SpawnCommandOptions } from '../../agent-adapter';
import { GOOSE_WSL_HOOK_COPY_NAME } from './hook-manager';
import { gooseConfigPath, gooseSessionsDatabasePath, readGooseSavedExtensions, type GooseSavedExtension } from './session-store';

/**
 * Kangentic's MCP tools in Goose: a stdio relay Goose starts as an extension.
 *
 * Goose's `--with-streamable-http-extension` takes a URL and no headers, and
 * Kangentic's server needs its token in one. A stdio extension inherits Goose's
 * own environment (`crates/oi-kit-agent/src/mcp/stdio.rs` clears nothing), so
 * the relay reads the URL and token from there. `--with-extension` can carry
 * variables too (`ENV=val command`), and the token must never go there: it
 * would be in argv, and Goose saves what the flag holds with the session.
 *
 * RESUME. Goose saves a session's extensions (`sessions.extension_data`) and a
 * resume loads them before it adds the flag's. A name that is already there
 * ends the launch ("extension name 'kangentic' is already in use"), and an
 * unnamed one is renamed and saved again at every resume. So the relay is named
 * on a fresh start, and a resume passes the flag only when the saved list has
 * no relay that can run. A saved relay also comes back once the user turns the
 * MCP server off: the environment then holds no URL, and it lists no tools.
 *
 * The same error ends a fresh start when the user's own `config.yaml` already
 * has an extension called `kangentic`, so the names there count as taken.
 */

/** The extension's name, the first half of every tool's: `kangentic__kangentic_create_task`. */
const GOOSE_RELAY_NAME = 'kangentic';

/** What names the relay's script in a saved extension's arguments, wherever the app was installed then. */
const RELAY_SCRIPT = /(?:^|[\\/])mcp-relay-bridge\.js$/;

/** Whether this session gets Kangentic's MCP tools. Default-on: only an explicit `false` suppresses it. */
export function gooseMcpWiringEnabled(
  options: SpawnCommandOptions,
): options is SpawnCommandOptions & { mcpServerUrl: string; mcpServerToken: string } {
  if (options.mcpServerEnabled === false || !options.mcpServerUrl || !options.mcpServerToken) return false;
  // A distro's or a host's relay publishes into the session's own folder, which
  // only a session with an events file has.
  return !options.cliTarget || Boolean(options.eventsOutputPath);
}

/**
 * One word of the flag's command line, for Goose's own splitter
 * (`split_command_args`), or null for one it cannot be given. The splitter
 * reads a backslash as itself, a double quote anywhere, and a single quote only
 * at the start of a word. `quoteArg` writes a `"` as `'` for PowerShell and
 * cmd, so a word that holds a space is single-quoted, and one that holds a
 * space and an apostrophe can be given only through a shell that keeps the `"`.
 */
function gooseWord(word: string, shell: string | undefined): string | null {
  if (word.includes('"')) return null;
  if (!/\s/.test(word)) return word;
  if (!word.includes("'")) return `'${word}'`;
  const keepsDoubleQuotes = shell ? isUnixLikeShell(shell) : process.platform !== 'win32';
  return keepsDoubleQuotes ? `"${word}"` : null;
}

/** A name as Goose compares it (`name_to_key`): two names with one key are the same name to it. */
function extensionKey(name: string): string {
  return name.replace(/\s/g, '').replace(/[^A-Za-z0-9_-]/gu, '_').toLowerCase();
}

/** The relay's name, or the next one nothing in `taken` has. */
function freeRelayName(taken: string[]): string {
  const takenKeys = new Set(taken.map(extensionKey));
  let name = GOOSE_RELAY_NAME;
  for (let next = 2; takenKeys.has(name); next += 1) name = `${GOOSE_RELAY_NAME}_${next}`;
  return name;
}

/** An indented line of Goose's config that is only a mapping's key or only a `name:`, the two ways it names an extension. */
const CONFIG_NAME_LINE = /^[ \t]+(?:name:[ \t]*)?(["']?)([^"'\s:#][^"':#\r\n]*)\1[ \t]*:?[ \t]*(?:#.*)?\r?$/gm;

/**
 * What the user's Goose config could name an extension. Read as text, with no
 * YAML parser: a name too many only gives the relay its second name. Empty when
 * there is no config.
 */
function configuredNames(): string[] {
  try {
    return [...fs.readFileSync(gooseConfigPath(), 'utf-8').matchAll(CONFIG_NAME_LINE)].map((match) => match[2]);
  } catch {
    // report-ok: a Goose set up through environment variables has no config file, and so no name in it.
    return [];
  }
}

/** The name a resumed session's relay is added under, or null when it needs none (see "RESUME" above). */
export function resumedRelayName(
  saved: GooseSavedExtension[] | null,
  exists: (filePath: string) => boolean = fs.existsSync,
  configured: string[] = [],
): string | null {
  // Not readable: a name that is taken would end the launch, so none is added.
  if (saved === null) return null;
  const canRun = saved.some((extension) => extension.args.some((argument) => RELAY_SCRIPT.test(argument) && exists(argument)));
  if (canRun) return null;
  // No relay yet (the session started without one), or one whose script the app
  // has since moved away from. Goose warns about that one and goes on. A session
  // that saved no list resumes with the config's extensions, so those count too.
  return freeRelayName([...saved.map((extension) => extension.name), ...configured]);
}

/**
 * What this launch calls the relay, or null for a resume that adds none. A
 * distro's or a host's Goose keeps its database and config there, unread.
 */
function relayName(options: SpawnCommandOptions, place: CliPlace | null): string | null {
  if (!options.resume || !options.sessionId) return place ? GOOSE_RELAY_NAME : freeRelayName(configuredNames());
  if (place) return null;
  return resumedRelayName(readGooseSavedExtensions(gooseSessionsDatabasePath(), options.sessionId), fs.existsSync, configuredNames());
}

/** The `--with-extension` value for a launch, unquoted, or null when it takes none. */
export function gooseRelayExtension(options: SpawnCommandOptions): string | null {
  if (!gooseMcpWiringEnabled(options)) return null;
  const place = options.cliTarget ?? null;
  // Goose has no other way to the server, so an answer that is not in yet is tried.
  if (mcpRelayState(place) === 'no') return null;
  const name = relayName(options, place);
  if (name === null) return null;
  const relay = kangenticMcpRelay({ place, directory: options.cwd, copyName: GOOSE_WSL_HOOK_COPY_NAME });
  const words = [relay.command, ...relay.args].map((word) => gooseWord(word, options.shell));
  return words.includes(null) ? null : `${name}:${words.join(' ')}`;
}
