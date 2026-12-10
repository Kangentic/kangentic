import fs from 'node:fs';
import path from 'node:path';
import { quoteArg, isUnixLikeShell, toForwardSlash } from '../../../shared/paths';
import { interpolateTemplate } from '../../shared/template-utils';
import {
  AGY_WSL_HOOK_COPY_NAME,
  antigravityHooksPath,
  buildHooks,
  deployWorkspaceBridgeCopy,
  spaceFreeAgentsToken,
  wslAgentsHookCommand,
  type AntigravityHooksFile,
} from './hook-manager';
import { ensureLocalGitExcludes } from '../../shared/git-exclude';
import { cliPathForTarget, type CliPlace, type CliTarget } from '../../shared/cli-target';
import { kangenticMcpRelay, kangenticMcpRelayEnv, mcpRelayState, type KangenticMcpRelay } from '../../shared/kangentic-mcp-server';
import { copyWslHookScriptInto, prepareWslHookTransport, wslStatusLineCommand, type WslHookPaths } from '../../shared/wsl-hook-transport';
import { resolveBridgeScript } from '../../shared/bridge-utils';
import { EVENTS_PATH_FROM_ENVIRONMENT, quoteBridgePath, type HookShell } from '../../shared/hook-utils';
import { antigravityHelpFeatures } from './capability-discovery';
import { antigravitySettingsPath } from './data-paths';
import { readSettings } from './trust-manager';
import type { PermissionMode } from '../../../../shared/types';

/**
 * How agy runs a status line command on Windows: `cmd /c` (statusline doc,
 * https://antigravity.google/docs/cli/statusline). Whether agy hands cmd the
 * command verbatim or escaped is not documented, and an escaped command line
 * turns every `"` into `\"`, so every token stays bare. A path with a space
 * then gets no status line rather than a broken one.
 */
const AGY_STATUS_LINE_SHELL: HookShell = 'bare-tokens';

/** The per-session settings file passed with `--settings`, beside the session's status file. */
export const AGY_SESSION_SETTINGS_FILE = 'antigravity-settings.json';

/**
 * The saved permission rule (https://antigravity.google/docs/cli/reference)
 * that lets agy call Kangentic's tools without asking. agy names a plugin's
 * server `<plugin>_<server>`, and both are `kangentic` (measured on 1.5.28).
 */
const KANGENTIC_TOOLS_ALLOW_RULE = 'mcp(kangentic_kangentic/*)';

/** CLI paths already logged as spawned before discovery read their `--help`, so each is logged once. */
const undiscoveredCliPathsLogged = new Set<string>();

/**
 * Single gate for the Kangentic MCP plugin, shared by "should we write" and
 * the block that writes it, so the two cannot drift (same shape as
 * `geminiMcpWiringEnabled` / `codexMcpWiringEnabled`). Default-on: only an
 * explicit `false` suppresses it.
 */
export function antigravityMcpWiringEnabled(
  options: AntigravityCommandOptions,
): options is AntigravityCommandOptions & { mcpServerUrl: string; mcpServerToken: string } {
  return (
    options.mcpServerEnabled !== false
    && Boolean(options.mcpServerUrl)
    && Boolean(options.mcpServerToken)
  );
}

export interface AntigravityCommandOptions {
  agyPath: string;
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
  effort?: string;
  /**
   * An agy installed in a WSL distro (`CommandOptions.cliTarget`): named by the
   * path the distro sees, its hooks and its MCP plugin run the folder's copy
   * of the WSL hook transport's script.
   */
  cliTarget?: CliTarget | null;
}

export class AntigravityCommandBuilder {
  buildAntigravityCommand(options: AntigravityCommandOptions): string {
    const { shell } = options;
    // An agy in a WSL distro is started by the path the distro sees; the PTY's
    // cwd reaches it as its `/mnt` path.
    const place = options.cliTarget ?? null;
    const parts = [quoteArg(place ? place.linuxCliPath : options.agyPath, shell)];

    // Side effects first: hooks.json (event bridge) and the MCP plugin dir.
    // Seed .git/info/exclude BEFORE the writes so the hooks.json
    // pre-existence check reflects the user's file, not ours: the runtime
    // files otherwise sit untracked in the worktree for the whole session,
    // polluting git status and riding along with any `git add -A` an agent
    // runs - which for the MCP plugin would commit the per-launch token.
    this.seedGitExcludes(options);
    // An agy in a WSL distro publishes its hooks and status line through the
    // session's WSL hook transport, prepared once for both. A failed write
    // throws to the spawn's caller, as the other files do.
    const statusLineOutputPath = this.sessionSettingsEnabled(options) ? options.statusOutputPath : undefined;
    const sessionFilePath = options.eventsOutputPath ?? statusLineOutputPath;
    const wslHooks = place && sessionFilePath ? prepareWslHookTransport(path.dirname(sessionFilePath)) : null;
    if (options.eventsOutputPath) {
      this.writeMergedHooks(options.cwd, options.eventsOutputPath, wslHooks);
    }
    const mcpEntry = antigravityMcpWiringEnabled(options) ? this.kangenticMcpEntry(options, place) : null;
    if (mcpEntry) this.writeMcpPlugin(options.cwd, mcpEntry);

    // Permission mode mapping onto agy's native modes
    // (https://antigravity.google/docs/cli/modes): `--mode plan`,
    // `--mode accept-edits`, `--mode auto`, and `--dangerously-skip-permissions`.
    // No flag leaves agy in its own saved mode, which is `auto` where the
    // terminal sandbox and the account allow it and `default` (review before
    // each write and command) otherwise.
    switch (options.permissionMode) {
      // dontAsk: agy has no deny-unless-allowed mode. Plan mode investigates
      // with read-only tools, which keeps dontAsk's promise that nothing
      // unapproved runs (Gemini, Qwen and Copilot map it the same way).
      case 'plan':
      case 'dontAsk':
        parts.push('--mode', 'plan');
        break;
      case 'auto':
        // `--mode auto` exists from agy 1.3.5 (macOS, Linux) and 1.4.4
        // (Windows). Where the sandbox or the account rules it out agy starts
        // in `default` (modes doc). Passed only when this CLI's `--help`
        // lists it; an older CLI keeps the accept-edits mapping.
        parts.push('--mode', antigravityHelpFeatures(options.agyPath)?.modes.includes('auto') ? 'auto' : 'accept-edits');
        break;
      case 'acceptEdits':
        parts.push('--mode', 'accept-edits');
        break;
      case 'bypassPermissions':
        parts.push('--dangerously-skip-permissions');
        break;
      case 'default':
      default:
        break;
    }

    // Live telemetry: a per-session status line through `--settings`.
    const settingsPath = statusLineOutputPath
      ? this.writeSessionSettings(statusLineOutputPath, place, wslHooks, mcpEntry !== null)
      : null;
    if (settingsPath) {
      parts.push('--settings', quoteArg(place ? cliPathForTarget(settingsPath, place) : settingsPath, shell));
    }

    // Resume a specific prior conversation. Works cross-directory (verified),
    // so a relocated worktree still reaches its conversation. New sessions
    // pass nothing - agy allocates the conversation id lazily at first turn.
    if (options.resume && options.sessionId) {
      parts.push('--conversation', quoteArg(options.sessionId, shell));
    }

    if (options.model && options.model.trim().length > 0) {
      parts.push('--model', quoteArg(options.model.trim(), shell));
    }

    if (options.effort && options.effort.trim().length > 0) {
      parts.push('--effort', quoteArg(options.effort.trim(), shell));
    }

    // Prompt delivery: `-p` runs once and exits (print mode); `-i` runs the
    // prompt and keeps the TUI session (the interactive spawn path). agy has
    // no bare positional prompt form.
    if (options.prompt) {
      const safePrompt = sanitizePrompt(options.prompt, shell);
      parts.push(options.nonInteractive ? '-p' : '-i');
      parts.push(quoteArg(safePrompt, shell, { multiline: true }));
    }

    return parts.join(' ');
  }

  /** What the session's environment carries for the relay in the MCP plugin, or null with no MCP wiring. */
  buildAntigravityEnv(options: AntigravityCommandOptions): Record<string, string> | null {
    if (!antigravityMcpWiringEnabled(options)) return null;
    return kangenticMcpRelayEnv({ url: options.mcpServerUrl, token: options.mcpServerToken });
  }

  interpolateTemplate(template: string, variables: Record<string, string>): string {
    return interpolateTemplate(template, variables);
  }

  /**
   * Merge the Kangentic named hook into `<cwd>/.agents/hooks.json`,
   * preserving user hooks and self-healing stale Kangentic entries from a
   * crashed session (filterOurHooks inside buildHooks).
   *
   * The bridge script is referenced by an `.agents`-relative, space-free
   * token because agy's hook runner tokenizes on whitespace with literal
   * quotes (see hook-manager.ts), and the events file by
   * `env:KANGENTIC_EVENTS_PATH`, which the bridge reads from the hook's own
   * environment, so every session's entry is the same. When the bridge token
   * cannot be made space-free, hook wiring is skipped: the session still
   * works, activity falls back to the PTY silence timer (`hooks_and_pty`),
   * and session-id capture falls back to the status line and the
   * shutdown-summary PTY scrape.
   *
   * `wslHooks` is the session's prepared WSL hook transport for an agy in a
   * WSL distro, else null.
   */
  private writeMergedHooks(cwd: string, eventsOutputPath: string, wslHooks: WslHookPaths | null): void {
    let bridgeToken: string | null;
    let eventsToken: string | null;
    let eventCommand: ((eventType: string, ...directives: string[]) => string) | undefined;
    if (wslHooks) {
      // An agy in a WSL distro may have no node: its hooks publish through the
      // WSL hook transport, the folder's copy of its script named by a space-free token.
      // The copy names no session, so the entry is the same for every session in the folder.
      // A host over SSH gets the same relative token: the shell folder mirrors the project's folder on
      // the host, and a relative token holds only segments both share, so it never names this computer.
      let scriptToken: string | null = null;
      try {
        scriptToken = spaceFreeAgentsToken(cwd, copyWslHookScriptInto(cwd, AGY_WSL_HOOK_COPY_NAME));
      } catch (error) {
        // report-ok: the project folder refused the write, and the session still starts: hook wiring is skipped below.
        console.error('[antigravity] Could not write the folder\'s hook script', error);
      }
      bridgeToken = scriptToken;
      eventsToken = scriptToken;
      if (scriptToken) eventCommand = (eventType, ...directives) => wslAgentsHookCommand(scriptToken, eventType, ...directives);
    } else {
      bridgeToken = deployWorkspaceBridgeCopy(cwd);
      // The events file is named through the session's own environment, never by path:
      // agy re-reads `.agents/hooks.json` on every event (measured on 1.5.19), and the folder
      // holds one Kangentic entry, so a path in it would send an earlier session's hooks to the
      // events file of whichever agy spawned there last. Every spawn sets the variable, and a
      // hook process inherits it (measured on 1.5.19: a probe hook saw its own session's path).
      eventsToken = EVENTS_PATH_FROM_ENVIRONMENT;
    }
    if (!bridgeToken || !eventsToken) {
      console.warn(
        '[antigravity] Skipping hook wiring (no hook script, or no space-free relative path to it); '
        + 'PTY fallback will drive activity',
      );
      return;
    }

    let existingRoot: AntigravityHooksFile = {};
    const hooksPath = antigravityHooksPath(cwd);
    try {
      const parsed = JSON.parse(fs.readFileSync(hooksPath, 'utf-8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        existingRoot = parsed as AntigravityHooksFile;
      }
    } catch {
      // No existing hooks file - start fresh.
    }

    const merged = buildHooks(bridgeToken, eventsToken, existingRoot, eventCommand);
    try {
      fs.mkdirSync(path.dirname(hooksPath), { recursive: true });
      fs.writeFileSync(hooksPath, JSON.stringify(merged, null, 2));
      console.log(`[antigravity] Wrote hooks to ${hooksPath} (events -> ${eventsToken})`);
    } catch (error) {
      console.error(`[antigravity] Failed to write hooks file: ${hooksPath}`, error);
    }
  }

  /**
   * Whether this spawn gets a per-session status line: it has a status file to
   * report to and this CLI's `--help` lists `--settings`. Discovery reads the
   * help when the agent list loads, so an agy spawned before that (a session
   * resumed at startup) is treated as an older CLI for its lifetime. That is
   * logged once per CLI path rather than left silent.
   */
  private sessionSettingsEnabled(options: AntigravityCommandOptions): boolean {
    if (!options.statusOutputPath) return false;
    const features = antigravityHelpFeatures(options.agyPath);
    if (!features && !undiscoveredCliPathsLogged.has(options.agyPath)) {
      undiscoveredCliPathsLogged.add(options.agyPath);
      console.warn(`[antigravity] Spawning ${options.agyPath} before its --help was read; no --settings status line or --mode auto for this session`);
    }
    return features?.sessionSettings === true;
  }

  /**
   * Write the session's `--settings` file and return its path, or null when
   * this spawn passes none.
   *
   * agy's custom status line (https://antigravity.google/docs/cli/statusline)
   * pipes a JSON state payload (model, context window, tokens, cost) to its
   * command on stdin whenever the agent state changes. Its documented home is
   * the user's global `settings.json`, which every agy session shares, so it
   * goes in `--settings` instead: "Settings for this session only, never
   * saved: a JSON object of settings.json keys, inline or as a file path"
   * (`agy --help`, 1.4.12; no changelog entry dates the flag, so it is passed
   * only when this CLI's help lists it). The command is `status-bridge.js`
   * with the session's status file, which it rewrites whole on every run. An
   * agy in a WSL distro runs the WSL hook transport's `status` mode instead,
   * since the distro may have no node.
   *
   * `stack_with_default: true` keeps agy's built-in status line, whose
   * `? for shortcuts` hint `detectIdle` reads; the bridge prints nothing below
   * it. Run on 1.5.28.
   *
   * The help does not say whether the file is merged over the saved
   * settings.json or replaces it for the session. Replaced, the session would
   * lose the saved trust (and stop at agy's folder trust prompt) and the
   * user's permission rules. So the file also carries the saved values of the
   * keys that keep a session unblocked and as guarded as the user set it
   * (`savedSessionGuards`), so the session sees them either way. Every spawn
   * path awaits `ensureTrust` before it builds the command, so the copied
   * trust list already names this folder. With `allowKangenticTools` its
   * permission rules also allow Kangentic's own tools
   * (`withKangenticToolsAllowed`).
   *
   * Never throws: a path a bare token cannot carry or a failed write leaves
   * the session without live telemetry, as an older agy is.
   */
  private writeSessionSettings(
    statusOutputPath: string,
    place: CliPlace | null,
    wslHooks: WslHookPaths | null,
    allowKangenticTools: boolean,
  ): string | null {
    const sessionDir = path.dirname(statusOutputPath);
    const settingsPath = path.join(sessionDir, AGY_SESSION_SETTINGS_FILE);
    try {
      let statusLineCommand: string;
      if (place) {
        if (!wslHooks) return null;
        statusLineCommand = wslStatusLineCommand(wslHooks, place, statusOutputPath);
      } else {
        const statusBridge = toForwardSlash(resolveBridgeScript('status-bridge'));
        statusLineCommand = `node ${quoteBridgePath(statusBridge, AGY_STATUS_LINE_SHELL)} ${quoteBridgePath(toForwardSlash(statusOutputPath), AGY_STATUS_LINE_SHELL)}`;
      }
      const guards = savedSessionGuards(place);
      const settings = {
        ...guards,
        ...(allowKangenticTools ? { permissions: withKangenticToolsAllowed(guards.permissions) } : {}),
        statusLine: {
          type: 'command',
          command: statusLineCommand,
          stack_with_default: true,
        },
      };
      fs.mkdirSync(sessionDir, { recursive: true });
      fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
      return settingsPath;
    } catch (error) {
      console.warn('[antigravity] No per-session status line for this spawn; live telemetry is off', error);
      return null;
    }
  }

  /**
   * Local-ignore the runtime files this builder is about to write, via
   * `.git/info/exclude` (never committed; ignore rules only hide UNTRACKED
   * files, so a user's own tracked `.agents` customizations keep normal git
   * visibility):
   * - `.agents/plugins/kangentic/` is wholly Kangentic-owned, and carries the
   *   per-launch MCP token on a machine with no node - always excluded.
   * - `.agents/hooks.json` is excluded only when it does not already exist
   *   (Kangentic is creating it); a user-authored file keeps its visibility.
   * - `.kangentic/` covers the workspace bridge copy, or a distro's or a
   *   host's hook script copy, in a worktree, whose
   *   `.kangentic/` has no ignore file of its own and whose committed
   *   .gitignore may not list it. The project open's exclude block, which
   *   also names it, is written once and a user may have deleted the line.
   */
  private seedGitExcludes(options: AntigravityCommandOptions): void {
    const patterns: string[] = [];
    if (options.eventsOutputPath) {
      patterns.push('.kangentic/');
      if (!fs.existsSync(antigravityHooksPath(options.cwd))) {
        patterns.push('.agents/hooks.json');
      }
    }
    if (antigravityMcpWiringEnabled(options)) {
      patterns.push('.agents/plugins/kangentic/');
    }
    if (patterns.length > 0) {
      ensureLocalGitExcludes(options.cwd, patterns);
    }
  }

  /**
   * Write the Kangentic MCP server as a WORKSPACE PLUGIN at
   * `<cwd>/.agents/plugins/kangentic/{plugin.json,mcp_config.json}`.
   *
   * Verified against agy 1.1.13: a bare workspace `mcp_config.json` never
   * loads (upstream #60), but a workspace plugin's does. The plugin dir is
   * wholly Kangentic-owned (namespaced `kangentic`), so it is written and
   * removed wholesale - user MCP servers live in their own plugins or the
   * global config and are never touched.
   *
   * Every session in the folder shares the file, so the entry names no
   * session: it starts the relay (`kangenticMcpRelay`), which agy runs with
   * the session's own environment and which reads the URL and the token from
   * it. Measured on 1.5.28 with two sessions in one folder: each reached its
   * own server. agy expands no `${...}` in the entry's `args`, so the entry
   * cannot name the variables itself.
   *
   * On a machine with no node the entry is the HTTP form instead
   * (`AntigravityMcpEntry`): agy dials `serverUrl` and forwards the `headers`
   * map (undocumented in the builtin MCP guide but honored on 1.1.13). It
   * holds the last session's URL and token, in plaintext; tokens rotate per
   * app launch, and `removeHooks()` deletes the plugin dir on session exit.
   */
  private writeMcpPlugin(cwd: string, entry: AntigravityMcpEntry): void {
    const pluginDir = path.join(cwd, '.agents', 'plugins', 'kangentic');
    try {
      fs.mkdirSync(pluginDir, { recursive: true });
      fs.writeFileSync(
        path.join(pluginDir, 'plugin.json'),
        JSON.stringify({ name: 'kangentic' }, null, 2),
      );
      fs.writeFileSync(
        path.join(pluginDir, 'mcp_config.json'),
        JSON.stringify({ mcpServers: { kangentic: entry } }, null, 2),
      );
      console.log(`[antigravity] Wrote MCP plugin to ${pluginDir}`);
    } catch (error) {
      console.error(`[antigravity] Failed to write MCP plugin: ${pluginDir}`, error);
    }
  }

  /**
   * Kangentic's server entry for this spawn: the relay, except on a machine
   * with no node to run it. Null for a distro or host build with no events
   * file, whose environment would name its relay no transport folder, or a
   * script that cannot be written: the session then runs without Kangentic's
   * tools.
   */
  private kangenticMcpEntry(
    options: AntigravityCommandOptions & { mcpServerUrl: string; mcpServerToken: string },
    place: CliPlace | null,
  ): AntigravityMcpEntry | null {
    if (mcpRelayState(place) !== 'yes') {
      return { serverUrl: options.mcpServerUrl, headers: { 'X-Kangentic-Token': options.mcpServerToken } };
    }
    if (place && !options.eventsOutputPath) return null;
    try {
      return kangenticMcpRelay({ place, directory: options.cwd, copyName: AGY_WSL_HOOK_COPY_NAME });
    } catch (error) {
      console.error('[antigravity] Could not write the folder\'s MCP relay script; the session runs without Kangentic tools', error);
      return null;
    }
  }
}

/**
 * Kangentic's server in the plugin's `mcp_config.json`: the relay, or the URL
 * and its token header where no node can run the relay.
 */
type AntigravityMcpEntry = KangenticMcpRelay | { serverUrl: string; headers: Record<string, string> };

/**
 * The user's saved permission rules with Kangentic's own tools allowed, for
 * the session's settings file. Every rule of theirs stays, and a deny rule of
 * theirs still wins (measured on 1.5.28). Saved rules of a shape Kangentic
 * does not know are left as they are.
 */
function withKangenticToolsAllowed(saved: unknown): unknown {
  if (saved === undefined) return { allow: [KANGENTIC_TOOLS_ALLOW_RULE] };
  if (saved === null || typeof saved !== 'object' || Array.isArray(saved)) return saved;
  const allow = 'allow' in saved ? saved.allow : undefined;
  if (allow === undefined) return { ...saved, allow: [KANGENTIC_TOOLS_ALLOW_RULE] };
  if (!Array.isArray(allow) || allow.includes(KANGENTIC_TOOLS_ALLOW_RULE)) return saved;
  return { ...saved, allow: [...allow, KANGENTIC_TOOLS_ALLOW_RULE] };
}

/**
 * The saved settings keys a `--settings` file repeats, so a session keeps them
 * even if agy replaces the saved settings with the file rather than merging
 * it: the folder trust that keeps a spawn from blocking, and the user's own
 * guards (permission rules, the tool permission level, the terminal sandbox)
 * and saved mode, which the Default permission entry leaves to agy. Key names
 * from https://antigravity.google/docs/cli/reference. Nothing else is copied:
 * the file sits in the project's `.kangentic/`, and settings.json can hold a
 * custom model provider's credentials.
 */
export const AGY_SESSION_GUARD_KEYS = ['trustedWorkspaces', 'permissions', 'toolPermission', 'enableTerminalSandbox', 'agentMode'] as const;

/** The saved values of `AGY_SESSION_GUARD_KEYS`, from the settings of the agy at `place` (the distro's for a WSL agy). */
function savedSessionGuards(place: CliPlace | null): Record<string, unknown> {
  const saved = readSettings(antigravitySettingsPath(place));
  const guards: Record<string, unknown> = {};
  for (const key of AGY_SESSION_GUARD_KEYS) {
    if (saved[key] !== undefined) guards[key] = saved[key];
  }
  return guards;
}

/**
 * Sanitize prompt text for shell quoting: for double-quoted shells
 * (PowerShell, cmd) replace double quotes with single quotes; single-quoted
 * shells (bash, zsh) need no replacement. Same policy as the Gemini/Ollama
 * builders.
 */
function sanitizePrompt(prompt: string, shell?: string): string {
  const needsDoubleQuoteReplacement = shell
    ? !isUnixLikeShell(shell)
    : process.platform === 'win32';
  return needsDoubleQuoteReplacement
    ? prompt.replace(/"/g, "'")
    : prompt;
}
