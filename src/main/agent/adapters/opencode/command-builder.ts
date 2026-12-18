import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { quoteArg, isUnixLikeShell } from '../../../shared/paths';
import { interpolateTemplate } from '../../shared/template-utils';
import { cliPathForTarget, pulledProjectRoot, type CliPlace, type CliTarget } from '../../shared/cli-target';
import { kangenticMcpServer, type KangenticMcpServer } from '../../shared/kangentic-mcp-server';
import { buildHooks, packagedPluginScript, removeLeftoverPlugin } from './hook-manager';
import {
  isOpenCodeV2,
  OPENCODE_REMOTE_NEEDS_SERVER_FLAG,
  OPENCODE_REMOTE_SESSION_NOT_CREATED,
  openCodeHasServerFlag,
  openCodeMajorVersion,
  openCodeSpawnWiresV2,
  openCodeSupportsAutoApprove,
} from './version';
import type { PermissionMode, ResolvedExecutionTarget } from '../../../../shared/types';

export interface OpenCodeCommandOptions {
  opencodePath: string;
  taskId: string;
  prompt?: string;
  cwd: string;
  permissionMode: PermissionMode;
  projectRoot?: string;
  sessionId?: string;
  resume?: boolean;
  nonInteractive?: boolean;
  statusOutputPath?: string;
  eventsOutputPath?: string;
  shell?: string;
  mcpServerEnabled?: boolean;
  mcpServerUrl?: string;
  mcpServerToken?: string;
  model?: string;
  /**
   * The model's reasoning variant (OpenCode 2 only, fresh spawn with a model):
   * named in config with the model (`openCodeV2ModelSelection`). OpenCode 1's
   * TUI takes none.
   */
  effort?: string;
  /**
   * The detected `opencode --version`, or null when detection has not run.
   * Picks the OpenCode 1 or OpenCode 2 command line (`version.ts`). One that
   * cannot be read gets OpenCode 2's, except in remote mode (`openCodeSpawnWiresV2`).
   */
  cliVersion?: string | null;
  /** Present only when this project's OpenCode execution mode is 'remote'. */
  executionTarget?: ResolvedExecutionTarget;
  /**
   * An OpenCode installed in a WSL distro (`CommandOptions.cliTarget`): started
   * by the path the distro sees, and on NAT networking given Kangentic's server
   * as the WSL hook transport's bridge. The activity plugin is a file on this
   * machine, which the distro reads at its `/mnt` path (OpenCode 1 is given its
   * URL in that form, OpenCode 2 finds its copy in the project), and the spawn
   * hands it `KANGENTIC_EVENTS_PATH` in the distro's form.
   */
  cliTarget?: CliTarget | null;
}

/**
 * Kangentic's server as OpenCode's `mcp` config names it: `remote` with the
 * token header for the loopback URL, or `local` for the WSL hook transport's
 * bridge, whose `command` is the program and its arguments in one array and
 * whose `environment` carries the token (OpenCode's MCP docs).
 */
export function openCodeKangenticMcpEntry(server: KangenticMcpServer): Record<string, unknown> {
  return server.kind === 'stdio'
    ? { type: 'local', command: [server.command, ...server.args], environment: { [server.tokenEnv]: server.token }, enabled: true }
    : { type: 'remote', url: server.url, enabled: true, headers: { 'X-Kangentic-Token': server.token } };
}

/** What decides how a spawn gets the activity plugin, if it gets one. */
type ActivityPluginOptions = Pick<OpenCodeCommandOptions, 'eventsOutputPath' | 'executionTarget' | 'cliTarget' | 'cliVersion'>;

/** Whether a spawn runs the activity plugin at all: any but a remote server's, with an events pipeline. */
export function runsActivityPlugin(options: Pick<ActivityPluginOptions, 'eventsOutputPath' | 'executionTarget'>): boolean {
  return Boolean(options.eventsOutputPath) && !options.executionTarget;
}

/**
 * Whether a spawn names the packaged plugin by its file URL in
 * `OPENCODE_CONFIG_CONTENT` and installs nothing: OpenCode 1, on this machine or
 * in a WSL distro. OpenCode 1 walks up from its cwd for `.opencode` and stops at
 * `git rev-parse --show-toplevel`, so a task in a linked worktree never read a
 * copy in the project root (Sentry DESKTOP-3A). A copy in the worktree would be
 * read, but OpenCode 1 runs an npm install in every `.opencode` it finds and
 * waits for it: measured on 1.18.31, 3,672 files and 66 s, against 1.1 s named.
 * A version that cannot be read is not OpenCode 1 here (`openCodeSpawnWiresV2`).
 */
export function namesActivityPlugin(options: ActivityPluginOptions): boolean {
  return runsActivityPlugin(options) && !openCodeSpawnWiresV2(options.cliVersion) && options.cliTarget?.kind !== 'ssh';
}

/**
 * Whether a spawn installs the activity plugin into a folder's
 * `.opencode/plugins/`: OpenCode 2, a version that cannot be read, and either major on a host over SSH, whose
 * copy goes in its working folder (its events ride the hook folder, see the
 * plugin script). OpenCode 2 reads every `.opencode` from its working folder up
 * to the filesystem root, so a worktree session loads the project root's copy:
 * measured with `opencode debug config` and real `--standalone --prompt` runs on
 * 2.0.23, 2.2.5 and 2.4.1, on Windows, in a WSL distro and on macOS (Sentry DESKTOP-3A's
 * recurrence). The builder installs it and the adapter reads this one answer
 * too. Which plugin is the builder's to pick: OpenCode 2 does not run OpenCode 1
 * plugins, so it gets its own (`buildHooks`).
 */
export function installsActivityPlugin(options: ActivityPluginOptions): boolean {
  return runsActivityPlugin(options) && !namesActivityPlugin(options);
}

/**
 * The packaged plugin as OpenCode 1 names it in config: a file URL, in the
 * distro's form for an OpenCode there. Null for a path the distro has no path
 * for, since OpenCode reports a plugin it cannot load.
 */
export function activityPluginUrl(scriptPath: string, place: CliPlace | null): string | null {
  if (!place) return pathToFileURL(scriptPath).href;
  const distroPath = cliPathForTarget(scriptPath, place);
  // A UNC share other than the distro's own comes back as `//server/...`, which is no path in there.
  if (!distroPath.startsWith('/') || distroPath.startsWith('//')) return null;
  // `windows: false`: on Windows the default would read `/mnt/c` as a path on the current drive.
  return pathToFileURL(distroPath, { windows: false }).href;
}

/** The folder whose `.opencode/plugins/` gets the activity plugin. */
export function activityPluginRoot(options: Pick<OpenCodeCommandOptions, 'projectRoot' | 'cwd' | 'cliTarget'>): string {
  return pulledProjectRoot(options);
}

/**
 * Build the shell command string that spawns OpenCode in interactive
 * TUI mode. CLI surface, OpenCode 1 (verified against /anomalyco/opencode docs):
 *
 *   opencode [--session <id>] [--prompt <text>] [--model <provider/model>]
 *
 * OpenCode 2 (`commands.ts` at v2.2.5) has neither `--agent` nor `--model`
 * on its TUI command, and by default joins or starts ONE background service
 * per user account that reads `OPENCODE_CONFIG_CONTENT` only when it starts.
 * So a V2 spawn is
 *
 *   opencode --standalone [--session <id>] [--prompt <text>]
 *
 * where a resume names its session and no prompt, and a fresh spawn on 2.2.5
 * or later names the session id the adapter minted for it beside its prompt.
 *
 * `--standalone` gives the TUI a private `opencode serve --stdio` child that
 * inherits this spawn's env and ends when the TUI's stdin pipe to it closes,
 * which the OS does when the TUI dies. The agent and model ride in the
 * inline config instead (`buildOpenCodeEnv`).
 *
 * Important shape constraints:
 *
 * - The TUI's positional argument is a PROJECT DIRECTORY, not a prompt.
 *   Initial prompts must go through `--prompt <text>`, otherwise
 *   OpenCode tries to chdir into the prompt text. The PTY layer already
 *   sets the shell cwd, so we never emit a positional/`--dir` value.
 *
 * - Resume uses `--session <id>` (alias `-s`). The flag is part of the
 *   TUI command (the docs list it under "TUI - Terminal User
 *   Interface"), not the `run` subcommand. A resume carries no
 *   `--prompt`: nothing documents the prompt running on a session the TUI
 *   continues, so the adapter types a resume's message in instead
 *   (`resumePromptDelivery: 'typed'`).
 *
 * - The TUI's auto-approve flag, `--auto` (1.17.12 and later, and OpenCode
 *   2), is passed only for a Build (Auto-approve) column (`passesAutoApprove`), on a fresh
 *   spawn and a resume alike. OpenCode's autonomy model is "agents" (Build, Plan, custom) cycled
 *   at runtime via Tab. We map Kangentic's permission-mode dropdown to
 *   the `--agent <name>` flag for the initial spawn only - resume
 *   preserves the user's runtime Tab selection rather than overriding
 *   it. See `mapPermissionModeToAgent` below for the mode-to-agent
 *   table.
 *
 * - There is no merged settings file and no `--mcp-config` CLI flag.
 *   OpenCode reads MCP and provider config from `opencode.json` (project)
 *   or `~/.config/opencode/opencode.json` (global), plus the
 *   `OPENCODE_CONFIG_CONTENT` env var for inline overrides. The Kangentic
 *   MCP server and OpenCode 1's activity plugin are wired via
 *   `buildOpenCodeEnv()` below, which emits
 *   `OPENCODE_CONFIG_CONTENT` per PTY spawn so we never have to touch
 *   the user's checked-in `opencode.json`. Configs are deep-merged across
 *   sources, so user-defined `mcp.*` entries are preserved.
 */
export class OpenCodeCommandBuilder {
  buildOpenCodeCommand(options: OpenCodeCommandOptions): string {
    const { shell } = options;

    // Remote mode: attach to the user-run server instead of spawning a local
    // session. The server owns providers/models/MCP/tools (per the task's
    // acceptance criteria), so - unlike the local branch below - this never
    // emits --model or installs the activity plugin (there is no local
    // project directory to write it into; the server's filesystem is not
    // ours to touch). It goes by the version as read: the adapter refuses a
    // remote-mode spawn whose version cannot be read before it gets here.
    if (options.executionTarget) {
      if (!isOpenCodeV2(options.cliVersion)) return buildOpenCodeAttachCommand(options, options.executionTarget, shell);
      // OpenCode 2 has no `attach`: its TUI drives a server session with
      // `--server`, from 2.2.5. Thrown, so the spawn is blocked with the
      // reason rather than started with flags an older OpenCode 2 rejects.
      if (!openCodeHasServerFlag(options.cliVersion)) throw new Error(OPENCODE_REMOTE_NEEDS_SERVER_FLAG);
      return buildOpenCodeServerCommand(options, options.executionTarget, shell);
    }

    // OpenCode 2's command line and plugin, for a version that cannot be read too.
    const openCode2 = openCodeSpawnWiresV2(options.cliVersion);

    if (namesActivityPlugin(options)) {
      // OpenCode 1 is given the packaged plugin by URL (`buildOpenCodeEnv`). It
      // dedupes local plugins on the exact URL, so a copy an earlier build or a
      // crash left in the project root would load beside it wherever the root is
      // read, and write every event twice.
      removeLeftoverPlugin(activityPluginRoot(options));
    } else if (installsActivityPlugin(options)) {
      // Installed before the CLI launches: OpenCode discovers plugins from
      // `.opencode/plugins/` at TUI startup. Mirrors the `buildHooks` side
      // effect in CodexCommandBuilder.buildCodexCommand.
      buildHooks(activityPluginRoot(options), openCode2);
    }

    const parts: string[] = [quoteArg(options.cliTarget ? options.cliTarget.linuxCliPath : options.opencodePath, shell)];

    // `--auto` is a flag on the TUI process, not a choice the session keeps,
    // so a resume passes it too.
    const autoApprove = passesAutoApprove(options);

    // OpenCode 2's TUI takes no `--agent` or `--model`: a fresh spawn names
    // them in config (`buildOpenCodeEnv`).
    if (openCode2) {
      parts.push('--standalone');
      if (autoApprove) parts.push('--auto');
      // A fresh spawn carries an id only when the adapter minted one
      // (`createSessionId`, 2.2.5 and later): the TUI opens a new session
      // under it, with the prompt or without (measured on 2.4.5).
      if (options.sessionId) parts.push('--session', quoteArg(options.sessionId, shell));
      if (!(options.resume && options.sessionId) && options.prompt) parts.push('--prompt', quotePrompt(options.prompt, shell));
      return parts.join(' ');
    }

    if (autoApprove) parts.push('--auto');

    if (options.resume && options.sessionId) {
      parts.push('--session', quoteArg(options.sessionId, shell));
      // Resume attaches to the existing OpenCode session with no prompt:
      // the engine types a resume's message in once the TUI is ready
      // (`resumePromptDelivery: 'typed'`). We also
      // do not pass --agent on resume: the saved session already has
      // an active agent and the user may have Tab-switched mid-session.
      // Forcing it here would shadow that runtime choice.
      return parts.join(' ');
    }

    // Map Kangentic's permission-mode dropdown to OpenCode's --agent
    // flag for fresh spawns. Once the TUI is running the user controls
    // autonomy via Tab, so this only sets the initial state.
    const agentName = mapPermissionModeToAgent(options.permissionMode);
    if (agentName) {
      parts.push('--agent', quoteArg(agentName, shell));
    }

    // Per-column model override (format: provider/model, e.g., anthropic/claude-sonnet)
    if (options.model && options.model.trim().length > 0) {
      parts.push('--model', quoteArg(options.model.trim(), shell));
    }

    if (options.prompt) {
      parts.push('--prompt', quotePrompt(options.prompt, shell));
    }

    return parts.join(' ');
  }

  /**
   * Build env vars that inject the Kangentic MCP server into OpenCode, and on
   * OpenCode 1 name the activity plugin (`namesActivityPlugin`).
   *
   * OpenCode loads config from multiple sources and deep-merges them by
   * key. The `OPENCODE_CONFIG_CONTENT` env var is one of those sources,
   * with higher precedence than the project's `opencode.json`, so the
   * launch-fresh URL + token always win. Because the merge is per-key,
   * any user-defined `mcp.*` entries (filesystem, github, etc.) are
   * preserved alongside our `mcp.kangentic` entry. OpenCode 1 collects `plugin`
   * across every source and drops only exact repeats (`mergePluginOrigins` in
   * its `config/config.ts`, read at 1.18.31), so ours is added to the user's.
   *
   * Schema verified against /anomalyco/opencode docs: remote MCP servers
   * use `type: "remote"` (not Claude's `"http"`), `url`, and optional
   * `headers`. We pass the per-launch token via the `X-Kangentic-Token`
   * header that the in-process MCP HTTP server expects.
   *
   * This only applies to a LOCAL spawn (`opencode [project]`), where
   * the process we spawn is the server itself and legitimately reads its
   * own `OPENCODE_CONFIG_CONTENT` at startup. Returns `null` when there is
   * nothing to say: MCP wiring is disabled or missing its URL or token, the
   * spawn names no plugin, and (OpenCode 2 only) it names no agent or model.
   */
  buildOpenCodeEnv(options: OpenCodeCommandOptions): Record<string, string> | null {
    // Remote mode (`options.executionTarget` set): the process Kangentic
    // spawns is `opencode attach <url>`, a stateless HTTP client to a
    // server that was started - and had its config, including any `mcp.*`
    // entries, fixed - independently and earlier. `attach`'s CLI surface
    // has no config-push flags (`--dir`, `--continue`, `--session`,
    // `--fork`, `--username`, `--password` only; verified against
    // `opencode attach --help`), so env vars set on the attach process,
    // including OPENCODE_CONFIG_CONTENT, are never read by the already-
    // running server and cannot wire MCP into it - this holds whether the
    // target host is loopback or genuinely remote. There is currently no
    // way for Kangentic to deliver its MCP tools to a remote OpenCode
    // session; see the `remoteModeCaveat` on the adapter.
    //
    // OpenCode 2's TUI started with `--server` is that same kind of client. It
    // reads the server's password from `OPENCODE_PASSWORD` and sends it with the
    // user `opencode` (measured on 2.4.5), which is all it is given.
    if (options.executionTarget) {
      if (!isOpenCodeV2(options.cliVersion)) return null;
      const { auth } = options.executionTarget;
      return auth.kind === 'basic' && auth.password ? { OPENCODE_PASSWORD: auth.password } : null;
    }

    const inlineConfig: Record<string, unknown> = {};
    // OpenCode 2's TUI has no `--agent` or `--model`, so a fresh V2 spawn
    // names them here: `default_agent` and `model` keep their V1 names in V2
    // config, and the standalone server the TUI starts inherits this env.
    // Measured on 2.2.5: `default_agent: "plan"` opens the TUI in Plan. A
    // resume names neither, as the V1 command does, so the session keeps the
    // agent the user last picked with Tab. A version that cannot be read is
    // wired as OpenCode 2, so it names them here too.
    if (openCodeSpawnWiresV2(options.cliVersion) && !(options.resume && options.sessionId)) {
      const agentName = mapPermissionModeToAgent(options.permissionMode);
      if (agentName) inlineConfig.default_agent = agentName;
      const model = options.model?.trim();
      if (model) inlineConfig.model = openCodeV2ModelSelection(model, options.effort);
    }

    if (namesActivityPlugin(options)) {
      const script = packagedPluginScript(false);
      const pluginUrl = script ? activityPluginUrl(script, options.cliTarget ?? null) : null;
      if (pluginUrl) inlineConfig.plugin = [pluginUrl];
    }

    if (options.mcpServerEnabled && options.mcpServerUrl && options.mcpServerToken) {
      // A distro OpenCode on NAT networking cannot reach this machine's loopback:
      // its server is the bridge, prepared in the session's directory, whose
      // relay the spawn attaches with the session.
      const place = options.cliTarget ?? null;
      const server: KangenticMcpServer = place && options.eventsOutputPath
        ? kangenticMcpServer({ url: options.mcpServerUrl, token: options.mcpServerToken, place, directory: path.dirname(options.eventsOutputPath) })
        : { kind: 'http', url: options.mcpServerUrl, token: options.mcpServerToken };
      // OpenCode 2 reads this V1 shape (a `type` on `mcp.<name>`) and
      // normalizes it to `mcp.servers.<name>` in memory (measured on 2.2.5).
      inlineConfig.mcp = { kangentic: openCodeKangenticMcpEntry(server) };
    }

    if (Object.keys(inlineConfig).length === 0) return null;
    return { OPENCODE_CONFIG_CONTENT: JSON.stringify(inlineConfig) };
  }

  interpolateTemplate(template: string, variables: Record<string, string>): string {
    return interpolateTemplate(template, variables);
  }
}

/**
 * OpenCode 2's config `model` for a spawn: the `provider/model` string, or with
 * an effort the structured selection `{ providerID, model, variant }`
 * (`Config.ModelSelection`, `packages/schema/src/config/model.ts` at v2.4.5).
 *
 * The string form cannot carry the variant to the TUI. Measured on 2.4.5 against
 * a stub provider: `"provider/model#high"` sent no reasoning effort, because the
 * TUI reads a string `model` with its variant dropped (`configuredModel` in
 * `packages/tui/src/context/local.tsx`), and the server takes a config model only
 * as its fallback, with no variant. The structured form sent `high`, opening a
 * new session under `--session <id>` as a spawn does. A variant the user picked
 * for that model in OpenCode itself (ctrl+t, kept in its `model.json`) still wins:
 * with one saved as `low`, the same spawn sent `low`.
 *
 * The provider is the id up to its first `/`, as `opencode models` prints
 * `<providerID>/<modelID>` and a model id may hold a `/` itself.
 */
export function openCodeV2ModelSelection(model: string, effort: string | undefined): string | { providerID: string; model: string; variant: string } {
  const separator = model.indexOf('/');
  const variant = effort?.trim();
  if (!variant || separator <= 0 || separator === model.length - 1) return model;
  return { providerID: model.slice(0, separator), model: model.slice(separator + 1), variant };
}

/**
 * Build `opencode attach <url> [--dir <serverPath>] [--username u] [--password p]
 * [--session <id>] [--prompt <text>]`.
 *
 * Verified against /anomalyco/opencode docs: `attach` accepts `--dir`,
 * `--continue`/`-c`, `--session`/`-s`, `--fork`, `--username`/`-u`,
 * `--password`/`-p`. UNVERIFIED (no live server available while building
 * this): whether `attach` also accepts `--prompt` and `--agent`, which are
 * documented only for the local TUI command above. `attach` is described as
 * "connects a terminal to an already running backend server" - the same TUI,
 * so both are passed on a fresh (non-resume) spawn on the reasoning that an
 * unrecognized flag would surface as an immediate, visible spawn error rather
 * than a silent behavior change. If real usage shows otherwise, drop them
 * here rather than adjusting the local branch.
 *
 * No `--model` is ever emitted here: per the task's acceptance criteria the
 * remote server is the authority for providers and models.
 */
function buildOpenCodeAttachCommand(
  options: OpenCodeCommandOptions,
  target: ResolvedExecutionTarget,
  shell?: string,
): string {
  const parts: string[] = [quoteArg(options.cliTarget ? options.cliTarget.linuxCliPath : options.opencodePath, shell), 'attach', quoteArg(target.url, shell)];

  if (target.workingDirectory) {
    parts.push('--dir', quoteArg(target.workingDirectory, shell));
  }
  if (target.auth.kind === 'basic') {
    parts.push('--username', quoteArg(target.auth.username, shell));
    parts.push('--password', quoteArg(target.auth.password, shell));
  }

  if (options.resume && options.sessionId) {
    parts.push('--session', quoteArg(options.sessionId, shell));
    // No prompt on resume, mirroring the local --session resume convention.
    return parts.join(' ');
  }

  const agentName = mapPermissionModeToAgent(options.permissionMode);
  if (agentName) {
    parts.push('--agent', quoteArg(agentName, shell));
  }

  if (options.prompt) {
    parts.push('--prompt', quotePrompt(options.prompt, shell));
  }

  return parts.join(' ');
}

/**
 * Build `opencode --server <url> [--auto] --session <id> [--prompt <text>]`,
 * OpenCode 2's remote mode (2.2.5 and later).
 *
 * The TUI given `--server` makes a session it creates itself in this
 * computer's working directory, which on the server is no directory at all. So
 * the adapter creates the session on the server first, in the configured
 * working directory (`createSessionId`), and the TUI opens it by id: a fresh
 * spawn with no id is refused here rather than started in the wrong place. The
 * server's own config names the agent and the model, so neither is passed, and
 * the password rides `OPENCODE_PASSWORD` (`buildOpenCodeEnv`), never the
 * command line. Never `--standalone`, which would start a local server instead.
 */
function buildOpenCodeServerCommand(
  options: OpenCodeCommandOptions,
  target: ResolvedExecutionTarget,
  shell?: string,
): string {
  if (!options.sessionId) throw new Error(OPENCODE_REMOTE_SESSION_NOT_CREATED);
  const parts: string[] = [
    quoteArg(options.cliTarget ? options.cliTarget.linuxCliPath : options.opencodePath, shell),
    '--server', quoteArg(target.url, shell),
  ];
  if (passesAutoApprove(options)) parts.push('--auto');
  parts.push('--session', quoteArg(options.sessionId, shell));
  if (!options.resume && options.prompt) parts.push('--prompt', quotePrompt(options.prompt, shell));
  return parts.join(' ');
}

/**
 * The model a command names with `--model`, unquoted, or null. The builder
 * puts `--prompt` last, so only the command before it is read, and prompt
 * text that mentions `--model` is never taken for the flag.
 */
export function openCodeModelFromCommand(command: string): string | null {
  const flags = command.split(/\s--prompt(?:\s|$)/)[0];
  const match = /(?:^|\s)--model\s+(?:'([^']*)'|"([^"]*)"|([^\s'"]+))/.exec(flags);
  const model = (match?.[1] ?? match?.[2] ?? match?.[3] ?? '').trim();
  return model.length > 0 ? model : null;
}

/**
 * Whether a local TUI spawn passes `--auto`: the column's mode is Build (Auto-approve) and
 * the detected CLI has the flag (`openCodeSupportsAutoApprove`). `--auto` is
 * OpenCode's own "auto-approve permissions that are not explicitly denied"
 * (opencode.ai/docs/permissions, `opencode --help` on 1.18.31), so a rule the
 * user wrote as `deny` still holds. `attach` is never given it: nothing
 * documents the flag there.
 *
 * A version that cannot be read is wired as OpenCode 2, every release of which
 * is passed the flag, so it is passed too. Without it such a column's agent
 * would stop at each permission prompt.
 */
function passesAutoApprove(options: OpenCodeCommandOptions): boolean {
  if (options.permissionMode !== 'bypassPermissions') return false;
  return openCodeMajorVersion(options.cliVersion) === null || openCodeSupportsAutoApprove(options.cliVersion);
}

/**
 * A prompt as one `--prompt` argument. A non-Unix shell (cmd.exe, PowerShell)
 * gets its double quotes swapped for single quotes first. Exported for the Kilo
 * CLI's builder, whose TUI takes `--prompt` the same way.
 */
export function quotePrompt(prompt: string, shell?: string): string {
  const needsDoubleQuoteReplacement = shell ? !isUnixLikeShell(shell) : process.platform === 'win32';
  const safePrompt = needsDoubleQuoteReplacement ? prompt.replace(/"/g, "'") : prompt;
  return quoteArg(safePrompt, shell, { multiline: true });
}

/**
 * Map Kangentic's `PermissionMode` to the OpenCode primary-agent name
 * passed via `--agent <name>` on fresh spawn.
 *
 *   plan              -> "plan"  (built-in: read-only, no edits/bash)
 *   default           -> null    (omit flag - defer to user's `default_agent` config, falls back to "build")
 *   acceptEdits       -> "build" (built-in: full tool access)
 *   bypassPermissions -> "build" (plus `--auto` where the CLI has it, see `passesAutoApprove`)
 *   dontAsk / auto    -> null    (Claude/Gemini-shaped modes that can leak through; safe to defer)
 *
 * OpenCode's primary agents define their own per-tool permissions, so
 * we do not need to (and should not) inject a global `permission` block.
 * The Tab keybind cycles agents at runtime; this only sets the initial
 * pick. See `runtime.activity.kind = 'hooks_and_pty'` in the adapter
 * for the broader OpenCode integration model.
 */
function mapPermissionModeToAgent(mode: PermissionMode): string | null {
  switch (mode) {
    case 'plan':
      return 'plan';
    case 'acceptEdits':
    case 'bypassPermissions':
      return 'build';
    case 'default':
    case 'dontAsk':
    case 'auto':
    default:
      return null;
  }
}
