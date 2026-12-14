import path from 'node:path';
import { quoteArg, isUnixLikeShell } from '../../../shared/paths';
import { interpolateTemplate } from '../../shared/template-utils';
import { copyBridgeInto } from '../../shared/workspace-bridge-copy';
import { ensureLocalGitExcludes } from '../../shared/git-exclude';
import { cliPathForTarget, type CliPlace, type CliTarget } from '../../shared/cli-target';
import { copyWslHookScriptInto, prepareWslHookTransport, wslReachesLoopback } from '../../shared/wsl-hook-transport';
import { kangenticMcpServer, type KangenticMcpServer } from '../../shared/kangentic-mcp-server';
import { KANGENTIC_MCP_TOKEN_ENV } from '../../shared/mcp-relay-env';
import { buildHooks, buildCodexHookOverrides, CODEX_EVENT_BRIDGE_COPY_NAME, CODEX_WSL_HOOK_COPY_NAME, type CodexHookSet } from './hook-manager';
import type { CodexHelpFeatures } from './help-features';
import { APPROVE_FOR_ME_FLAG } from './permissions';
import { TASK_PROCESS_TAG_ENV, isValidTaskTagValue } from '../../../pty/process-tag/task-process-tag';
import type { PermissionMode } from '../../../../shared/types';

export interface CodexCommandOptions {
  codexPath: string;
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
  /**
   * Whether to attach Kangentic's in-process MCP HTTP server. Default-on
   * (matching Claude and Qwen): only an explicit `false` suppresses it.
   */
  mcpServerEnabled?: boolean;
  /** Streamable-HTTP endpoint, `http://127.0.0.1:<port>/mcp/<projectId>/<callerSessionId>`. */
  mcpServerUrl?: string;
  /** Per-launch MCP token. Delivered via `buildEnv`, NEVER via argv. */
  mcpServerToken?: string;
  model?: string;
  effort?: string;
  /** Fully-defaulted launch-option values (`AgentLaunchOptionInfo.id` -> enabled). */
  launchOptions?: Record<string, boolean>;
  /** The task's `KANGENTIC_TASK_ID`; see `CommandOptions.taskProcessTag`. */
  taskProcessTag?: string;
  /**
   * The `hooks.state` override Codex itself confirmed for this binary
   * (`CodexHookTrustCheck`), or null/absent when it did not: the session then
   * runs without Kangentic's hooks, on the PTY tracker.
   */
  codexHookStateOverride?: string | null;
  /**
   * The hooks that override trusts (`CodexHookTrustCheck.hookSetFor`), which
   * are the ones the session registers: a hook registered without its trust
   * entry opens Codex's blocking "Hooks need review" dialog. Absent is the
   * base set, which every confirmed override covers.
   */
  codexHookSet?: CodexHookSet;
  /**
   * What this Codex's own `--help` lists (`CodexHelpFeaturesCache`), or
   * null/absent when nothing has read it: the session then launches on the
   * flags every Codex takes.
   */
  codexHelpFeatures?: CodexHelpFeatures | null;
  /**
   * A Codex installed in a WSL distro (`CommandOptions.cliTarget`): named by
   * the path the distro sees, its working directory too, and its hooks run the
   * WSL hook transport's script instead of the node bridge.
   */
  cliTarget?: CliTarget | null;
}

/**
 * THE `-c` KEYS. Codex 0.176 takes only a fixed list of keys through `-c` and
 * stops on any other ("unknown configuration field ... for -c/--config",
 * `legacy_keys` in `codex-rs/utils/cli/src/config_override.rs`); 0.174.0 and
 * older ignore an unknown key with a warning. Every key this builder passes
 * (the MCP server in both forms, the hooks and their trust state, the task
 * tag, the update check, the reasoning effort, the exec resume sandbox and the
 * approvals reviewer) loaded on 0.171.0, 0.174.0 and 0.176.0-alpha.30.
 * `scripts/probe-codex-config-overrides.mjs` asks a binary that question with
 * the overrides this builder emits. Run it against a new Codex before adding a
 * key here, and when a release note mentions the list.
 */

/**
 * Who answers an approval request: the user. Codex's "Ask for approval" and
 * "Read Only" entries set this reviewer (`tui/src/chatwidget/permissions_menu.rs`
 * at 0.176.0-alpha.30), and from 0.176 a session that leaves it unset on
 * OpenAI's provider, in the workspace-write sandbox with on-request approval,
 * goes to Codex's automatic reviewer instead (openai/codex#65236). That is
 * Kangentic's Default mode exactly, so a column that says the user is asked
 * would stop asking. With the key, 0.174.0 and 0.176.0-alpha.30 both showed
 * the prompt and fired PermissionRequest (`scripts/capture-codex-pty.js`
 * against its stand-in model).
 *
 * A `-c` key and not a flag, because Codex has no flag for it: the flags reach
 * the automatic reviewer (`--approve-for-me`) and no approval at all, never
 * "ask the user". It applies to this process only and writes nothing, as
 * `sandbox_mode` does for `codex exec resume` below. Same QUOTING CONTRACT as
 * the other overrides: a bare value, no quotes.
 */
const USER_REVIEWER_OVERRIDE = 'approvals_reviewer=user';

/**
 * Map Kangentic's PermissionMode to Codex CLI sandbox + approval flags.
 *
 * Codex no longer ships `--full-auto`; everything is now expressed via the
 * pair `--sandbox <mode>` and `--ask-for-approval <policy>`. Mappings:
 *   plan        → Read-only, model asks the user to escalate
 *   dontAsk     → Read-only non-interactive (CI; failures returned to model)
 *   default     → Workspace-write, model decides when to ask the user
 *   acceptEdits → Workspace-write, never ask (replaces old --full-auto)
 *   auto        → Workspace-write, Codex's automatic reviewer answers
 *   bypass      → Dangerous full access (no sandbox, no approval)
 *
 * Codex 0.154.0 accepts only `on-request` and `never` for
 * `--ask-for-approval` and exits 2 on `untrusted` ("invalid value
 * 'untrusted'"), which `default` used to pass, so no Default-mode Codex task
 * started at all.
 *
 * Two of these depend on what this Codex's `--help` lists (`features`,
 * `help-features.ts`). With `--approve-for-me` listed, the two modes that ask
 * name the user as the reviewer (USER_REVIEWER_OVERRIDE), and `auto` is the
 * flag alone: it sets the sandbox and the approval policy itself and conflicts
 * with `--sandbox` and, in the TUI, `--ask-for-approval`. Without it (an older
 * Codex, or a help nothing has read), `auto` launches as `default` does and
 * no reviewer is named: that Codex has only the user to ask.
 */
function mapPermissionMode(mode: PermissionMode, features: CodexHelpFeatures | null | undefined, shell: string | undefined): string[] {
  const hasReviewer = Boolean(features?.approveForMe);
  const userReviews = hasReviewer ? ['-c', quoteArg(USER_REVIEWER_OVERRIDE, shell)] : [];
  switch (mode) {
    case 'plan':
      return ['--sandbox', 'read-only', '--ask-for-approval', 'on-request', ...userReviews];
    case 'dontAsk':
      return ['--sandbox', 'read-only', '--ask-for-approval', 'never'];
    case 'default':
      return ['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request', ...userReviews];
    case 'acceptEdits':
      return ['--sandbox', 'workspace-write', '--ask-for-approval', 'never'];
    case 'auto':
      return hasReviewer
        ? [APPROVE_FOR_ME_FLAG]
        : ['--sandbox', 'workspace-write', '--ask-for-approval', 'on-request'];
    case 'bypassPermissions':
      return ['--dangerously-bypass-approvals-and-sandbox'];
  }
}

/**
 * The permission mode for a `codex exec` run, which never asks the user.
 *
 * `codex exec --help` (codex-cli 0.163.0) lists `-s/--sandbox` and
 * `--dangerously-bypass-approvals-and-sandbox` but no `-a/--ask-for-approval`,
 * which it rejects. `codex exec resume --help` lists neither `-s` nor `-C`, so a
 * resume carries the sandbox as `-c sandbox_mode=<mode>`, the config key
 * `--sandbox` sets (https://learn.chatgpt.com/docs/config-file/config-reference).
 * The same QUOTING CONTRACT as the other overrides: a bare value, no quotes.
 *
 * `auto` is `--approve-for-me` where `codex exec --help` lists it. It goes
 * before the subcommand (`rootFlags`), where a resume takes it too: `codex
 * exec --approve-for-me resume <id>` parses on 0.171.0, 0.174.0 and
 * 0.176.0-alpha.30, and `codex exec resume --approve-for-me` is refused on all
 * three ("unexpected argument"). It conflicts with `--sandbox`, so nothing
 * else names the sandbox then.
 */
function mapExecPermissionMode(
  mode: PermissionMode,
  resume: boolean,
  features: CodexHelpFeatures | null | undefined,
  shell: string | undefined,
): { rootFlags: string[]; flags: string[] } {
  if (mode === 'bypassPermissions') return { rootFlags: [], flags: ['--dangerously-bypass-approvals-and-sandbox'] };
  if (mode === 'auto' && features?.execApproveForMe) return { rootFlags: [APPROVE_FOR_ME_FLAG], flags: [] };
  const sandbox = mode === 'plan' || mode === 'dontAsk' ? 'read-only' : 'workspace-write';
  return { rootFlags: [], flags: resume ? ['-c', quoteArg(`sandbox_mode=${sandbox}`, shell)] : ['--sandbox', sandbox] };
}

/** A reasoning effort value the QUOTING CONTRACT can carry bare. */
const EFFORT_TOKEN = /^[A-Za-z0-9_-]+$/;

/**
 * The column's reasoning effort as `-c model_reasoning_effort=<level>`.
 *
 * Codex has no effort flag; `model_reasoning_effort` is the config key
 * ("Reasoning effort advertised by the selected model, such as low, medium,
 * high, xhigh, max, or ultra", https://learn.chatgpt.com/docs/config-file/config-reference),
 * and `-c` sets it for this process only on `codex`, `codex resume` and
 * `codex exec` (each one's `--help`, codex-cli 0.163.0). The schema takes any
 * non-empty string (`core/config.schema.json`, `ReasoningEffort`), so the CLI
 * is the one that judges the level against the model. A level that is not one
 * bare token is dropped rather than quoted, keeping the QUOTING CONTRACT.
 *
 * Returns the unquoted `-c` value, or null for no effort: the session command
 * quotes it for its shell, and a headless `exec` run passes it as an argv item.
 */
function codexEffortOverride(effort: string | null | undefined): string | null {
  const level = effort?.trim();
  if (!level || !EFFORT_TOKEN.test(level)) return null;
  return `model_reasoning_effort=${level}`;
}

/** `codexEffortOverride` as argv items for a headless `codex exec` run (no shell). */
export function codexEffortExecArgs(effort: string | null | undefined): string[] {
  const override = codexEffortOverride(effort);
  return override ? ['-c', override] : [];
}

/**
 * HTTP header the Kangentic MCP server authenticates with, and the name of
 * the environment variable that carries its value into the Codex process.
 *
 * Codex's `env_http_headers` maps a header name to the NAME of an environment
 * variable; Codex reads the value out of its own process env when it opens the
 * MCP connection. The token therefore never appears in argv. That matters
 * because the spawn command is echoed into terminal scrollback the user can
 * read, and on Windows PowerShell also persists typed lines to
 * `ConsoleHost_history.txt`, so an argv token would outlive the session in
 * plaintext on disk. No Kangentic adapter puts the MCP token in argv today.
 */
export const KANGENTIC_MCP_TOKEN_HEADER = 'X-Kangentic-Token';
export { KANGENTIC_MCP_TOKEN_ENV };

/**
 * Single gate shared by the `-c` flag builder and `CodexAdapter.buildEnv`.
 *
 * These MUST fire together. Flags without the env var leave Codex resolving an
 * unset variable and connecting with no auth header, which the server answers
 * with a 401 that surfaces only as an MCP server that silently does not work.
 * The env var without the flags is a harmless but pointless leak. Keeping the
 * predicate in one place makes that drift impossible.
 *
 * Default-on (`!== false`) matches Claude (`claude/command-builder.ts`) and
 * Qwen. Every spawn chokepoint passes an explicit boolean derived from
 * `config.mcpServer?.enabled ?? true`, so this is production-equivalent to
 * Copilot's explicit-true gate.
 */
export function codexMcpWiringEnabled(
  options: CodexCommandOptions,
): options is CodexCommandOptions & { mcpServerUrl: string; mcpServerToken: string } {
  return (
    options.mcpServerEnabled !== false
    && Boolean(options.mcpServerUrl)
    && Boolean(options.mcpServerToken)
  );
}

/**
 * Build the per-invocation `codex -c <key=value>` overrides that attach
 * Kangentic's streamable-HTTP MCP server.
 *
 * `-c` is Codex's own documented config mechanism and applies to this process
 * only: it never writes `~/.codex/config.toml` and never mutates global state,
 * so it satisfies `cli-features-over-custom-layers.md` rather than shadowing a
 * native control. There is no in-TUI way to attach a session-scoped server
 * whose URL carries a per-session caller id and whose token rotates on every
 * Kangentic launch; the alternatives (`codex mcp add`, editing `config.toml`,
 * redirecting `CODEX_HOME`, which also holds `auth.json`) are all the stateful
 * global mutation that rule exists to prevent.
 *
 * QUOTING CONTRACT. Do not "tidy" these into quoted TOML values. Both payloads
 * are deliberately free of quotes, braces, and whitespace, so `quoteArg` wraps
 * each in one flat pair of quotes that every shell parses identically. Codex
 * accepts them because `-c` falls back to a literal string when the value does
 * not parse as TOML (documented in `codex --help`), and because TOML bare keys
 * permit `-`, which lets the header name be a dotted key segment instead of an
 * inline table.
 *
 * A quoted value such as `url="http://..."` cannot arrive as written on
 * Windows, because quoteArg writes a content `"` as `'` there
 * (escapeForDoubleQuotedShell). The form below was verified against codex-cli
 * 0.141.0 on PowerShell, cmd, and Git Bash via `codex mcp list --json`, and end
 * to end against a live Kangentic MCP server.
 */
function buildMcpConfigArgs(options: CodexCommandOptions): string[] {
  if (!codexMcpWiringEnabled(options)) return [];
  const { shell } = options;
  const place = options.cliTarget ?? null;
  if (place && !wslReachesLoopback(place)) return buildWslMcpBridgeArgs(options, place);
  return [
    '-c',
    quoteArg(`mcp_servers.kangentic.url=${options.mcpServerUrl}`, shell),
    '-c',
    quoteArg(
      `mcp_servers.kangentic.env_http_headers.${KANGENTIC_MCP_TOKEN_HEADER}=${KANGENTIC_MCP_TOKEN_ENV}`,
      shell,
    ),
  ];
}

/** A value the hook overrides' QUOTING CONTRACT carries inside a TOML literal string. */
const TOML_LITERAL_SAFE = /^[^'"%`$\r\n]+$/;

/**
 * A Codex in a WSL distro on the default NAT network cannot reach this
 * machine's loopback, so its Kangentic server is the hook transport's stdio
 * bridge (`wslMcpServerLaunch`), and the token reaches the bridge by name
 * through `env_vars`, Codex's documented list of variables forwarded to a stdio
 * server: it stays out of argv, as it does for the HTTP form above. The same
 * QUOTING CONTRACT as buildHookArgs: TOML literal strings, and a value with a
 * quote or a shell-expanded character is not passed at all.
 */
function buildWslMcpBridgeArgs(options: CodexCommandOptions & { mcpServerUrl: string; mcpServerToken: string }, place: CliPlace): string[] {
  if (!options.eventsOutputPath) return [];
  let server: KangenticMcpServer;
  try {
    server = kangenticMcpServer({ url: options.mcpServerUrl, token: options.mcpServerToken, place, directory: path.dirname(options.eventsOutputPath) });
  } catch (error) {
    console.warn('[codex] Could not prepare the WSL MCP bridge; the session runs without Kangentic tools:', error);
    return [];
  }
  if (server.kind !== 'stdio') return [];
  if (![server.command, ...server.args].every((value) => TOML_LITERAL_SAFE.test(value))) {
    console.warn('[codex] The WSL MCP bridge path holds a character Codex cannot be passed safely; the session runs without Kangentic tools');
    return [];
  }
  const literalArray = (values: readonly string[]): string => `[${values.map((value) => `'${value}'`).join(',')}]`;
  return [
    `mcp_servers.kangentic.command='${server.command}'`,
    `mcp_servers.kangentic.args=${literalArray(server.args)}`,
    `mcp_servers.kangentic.env_vars=${literalArray([server.tokenEnv])}`,
  ].flatMap((value) => ['-c', quoteArg(value, options.shell)]);
}

/**
 * Keep the task's `KANGENTIC_TASK_ID` in the shells Codex starts.
 *
 * Every process an agent starts must carry the tag, or a terminal transition
 * cannot find what the task left running (src/main/pty/process-tag/). Codex
 * passes its own environment to tool shells through `shell_environment_policy`,
 * which by default inherits everything but a user can narrow
 * (`inherit = "core"`, `include_only`), and that strips the tag. A `set` entry
 * always wins over the inherit and filter steps. Measured on codex-cli 0.154.0
 * with `codex sandbox`: under `inherit=core` the variable is gone, with this
 * override it is back, and another `set` entry passed alongside survives, so the
 * dotted key adds to the user's `set` table rather than replacing it.
 *
 * Same QUOTING CONTRACT as buildMcpConfigArgs: a task id is a uuid, free of
 * quotes and whitespace, and Codex takes the non-TOML value as a literal string.
 */
function buildTaskProcessTagArgs(options: CodexCommandOptions): string[] {
  const tag = options.taskProcessTag;
  if (!tag || !isValidTaskTagValue(tag)) return [];
  return ['-c', quoteArg(`shell_environment_policy.set.${TASK_PROCESS_TAG_ENV}=${tag}`, options.shell)];
}

/**
 * Keep Codex's "Update available" prompt out of a Kangentic session (task
 * #859). It is a modal at TUI startup whose highlighted first option is
 * "Update now", so an `auto_command` typed into a session showing it, or an
 * Enter meant for the agent, updates and exits Codex instead (measured: a
 * probe's Enter updated 0.154.0 to 0.163.0 and the session ended). Codex
 * documents the key; this applies to the process only and writes nothing, so
 * the user's own terminal still offers updates. Same QUOTING CONTRACT as
 * buildMcpConfigArgs: a bare TOML boolean, no quotes.
 */
const NO_STARTUP_UPDATE_PROMPT_ARGS = ['-c', 'check_for_update_on_startup=false'];

function buildStartupUpdatePromptArgs(options: CodexCommandOptions): string[] {
  return NO_STARTUP_UPDATE_PROMPT_ARGS.map((part) => quoteArg(part, options.shell));
}

/**
 * Kangentic's hooks for this session, in Codex's session-flags layer (task
 * #859). Only with an events file and a trust state Codex confirmed for this
 * binary; without one the TUI would stop at its "Hooks need review" dialog.
 *
 * QUOTING CONTRACT, the same rule as buildMcpConfigArgs from another side: the
 * values hold no `"` at all. Every TOML string in them is a literal ('...'),
 * the hook command is bare tokens (`codexHookCommand`), and a trust key holds
 * no `'`, so `quoteArg` wraps each value in one pair of quotes every shell
 * reads the same way. The bridge runs from a workspace copy because its
 * relative path is the one that is always a bare token.
 */
function buildHookArgs(options: CodexCommandOptions): string[] {
  const stateOverride = options.codexHookStateOverride;
  if (!options.eventsOutputPath || !stateOverride) return [];
  const inDistro = Boolean(options.cliTarget);
  try {
    // Keep the copy out of `git status` and an agent's `git add -A` in a
    // worktree, whose `.kangentic/` has no ignore file of its own and whose
    // committed .gitignore may not list it.
    ensureLocalGitExcludes(options.cwd, ['.kangentic/']);
    if (inDistro) {
      // A Codex in a WSL distro publishes through the session's hook folder,
      // which its env names (KANGENTIC_WSL_HOOK_DIR), by the workspace copy
      // of the transport's script.
      prepareWslHookTransport(path.dirname(options.eventsOutputPath));
      copyWslHookScriptInto(options.cwd, CODEX_WSL_HOOK_COPY_NAME);
    } else {
      copyBridgeInto(options.cwd, 'event-bridge', CODEX_EVENT_BRIDGE_COPY_NAME);
    }
  } catch (error) {
    console.warn(
      inDistro
        ? '[codex] Could not prepare the WSL hook script; the session runs without hooks:'
        : '[codex] Could not copy the event bridge into the workspace; the session runs without hooks:',
      error,
    );
    return [];
  }
  const overrides = buildCodexHookOverrides(inDistro ? 'wsl' : 'node', options.codexHookSet ?? 'base', { approvalWait: !reviewerAnswersApprovals(options) });
  return [...overrides, stateOverride].flatMap((value) => ['-c', quoteArg(value, options.shell)]);
}

/**
 * Whether this launch passes `--approve-for-me`, so Codex's reviewer answers
 * its approval requests and the user is not asked (see buildCodexHookOverrides
 * for what that means for the PermissionRequest hook).
 */
function reviewerAnswersApprovals(options: CodexCommandOptions): boolean {
  if (options.permissionMode !== 'auto') return false;
  const features = options.codexHelpFeatures;
  return Boolean(options.nonInteractive ? features?.execApproveForMe : features?.approveForMe);
}

export class CodexCommandBuilder {
  /** The command alone, for a caller that does not need `hooksPassed` (the tests and the config probe). */
  buildCodexCommand(options: CodexCommandOptions): string {
    return this.buildCodexCommandWithHooks(options).command;
  }

  /**
   * The command, and whether it passes Kangentic's hooks: false without an events file or a
   * confirmed trust state, and when the hook script could not be put in the workspace.
   */
  buildCodexCommandWithHooks(options: CodexCommandOptions): { command: string; hooksPassed: boolean } {
    const { shell } = options;

    // Codex 0.128 redesigned the hook system; the legacy `.codex/hooks.json`
    // we used to write is no longer parsed and now produces a yellow warning
    // banner at session start. `buildHooks` is a cleanup-only call that
    // strips Kangentic-owned entries from any pre-upgrade legacy file; the
    // hooks themselves are `-c` overrides (buildHookArgs below). The
    // eventsOutputPath gate is preserved so non-hookable spawns (no events
    // pipeline requested) skip the disk sweep entirely.
    if (options.eventsOutputPath) {
      const projectRoot = options.projectRoot || options.cwd;
      buildHooks(projectRoot);
    }

    const parts: string[] = [];
    const isResume = Boolean(options.resume && options.sessionId);

    const place = options.cliTarget ?? null;
    parts.push(quoteArg(options.cliTarget ? options.cliTarget.linuxCliPath : options.codexPath, shell));

    // A non-interactive run is `codex exec` (`codex exec resume` for a resume):
    // "Run Codex non-interactively" (`codex --help`, codex-cli 0.163.0). The
    // `-q --json` this used to pass came from the retired TypeScript CLI, and
    // 0.163.0's `codex --help` lists neither.
    const execRun = Boolean(options.nonInteractive);
    const execPermission = execRun
      ? mapExecPermissionMode(options.permissionMode, isResume, options.codexHelpFeatures, shell)
      : null;
    if (execPermission) parts.push('exec', ...execPermission.rootFlags);

    if (isResume) {
      // Resume is a subcommand: codex [exec] resume <sessionId> ...
      parts.push('resume', quoteArg(options.sessionId!, shell));
    }

    // Every flag below is accepted by BOTH `codex` and `codex resume`
    // (verified against `codex resume --help` on 0.141.0), so the two branches
    // share one emission path. They did not always: the resume branch used to
    // return early after `-C`, silently dropping the permission mode, the
    // model override, and the MCP wiring from every resumed session.
    // `codex exec resume` is the exception: it takes no `-C` (its cwd is the
    // PTY's) and no `-s` (see mapExecPermissionMode).

    // Working directory, as the CLI sees it (forward slashes here, /mnt in a WSL distro)
    if (!(execRun && isResume)) {
      parts.push('-C', quoteArg(cliPathForTarget(options.cwd, place), shell));
    }

    // Approval mode
    parts.push(...(execPermission
      ? execPermission.flags
      : mapPermissionMode(options.permissionMode, options.codexHelpFeatures, shell)));

    // Skip the optional cloud ChatGPT Apps MCP connector, which can hang
    // startup at "Booting MCP server: codex_apps" (openai/codex#20167).
    if (options.launchOptions?.disableApps) {
      parts.push('--disable', 'apps');
    }

    // Per-column model override
    if (options.model && options.model.trim().length > 0) {
      parts.push('--model', quoteArg(options.model.trim(), shell));
    }

    // Per-column reasoning effort (`-c model_reasoning_effort=<level>`).
    const effortOverride = codexEffortOverride(options.effort);
    if (effortOverride) parts.push('-c', quoteArg(effortOverride, shell));

    // Kangentic's MCP server. Must precede the positional prompt, since
    // Codex's grammar is `codex [OPTIONS] [PROMPT]`.
    parts.push(...buildMcpConfigArgs(options));
    parts.push(...buildTaskProcessTagArgs(options));
    parts.push(...buildStartupUpdatePromptArgs(options));
    const hookArgs = buildHookArgs(options);
    parts.push(...hookArgs);

    // Prompt as positional argument, on a resume too: `codex resume <id>
    // [PROMPT]` takes one ("Optional user prompt to start the session",
    // `codex resume --help` on 0.141.0), and a resume's prompt is only ever the
    // message the spawn chose to carry (a column's message, held messages),
    // never the task prompt again (resolveSpawnIntent).
    if (options.prompt) {
      const needsDoubleQuoteReplacement = shell
        ? !isUnixLikeShell(shell)
        : process.platform === 'win32';
      const safePrompt = needsDoubleQuoteReplacement
        ? options.prompt.replace(/"/g, "'")
        : options.prompt;
      // Unconditionally multiline. A `.cmd` head would truncate this at the
      // first newline (#353), but by here `codexPath` has already been through
      // resolveShimLaunch at the spawn chokepoint, which either swapped in the
      // sibling shim that carries newlines or flattened the prompt itself. The
      // decision is shell and packaging knowledge, not Codex knowledge, so it
      // stays out of this builder and out of the other thirteen.
      parts.push(quoteArg(safePrompt, shell, { multiline: true }));
    }

    return { command: parts.join(' '), hooksPassed: hookArgs.length > 0 };
  }

  /**
   * Environment injected into the Codex PTY.
   *
   * Paired with the `env_http_headers` override emitted by
   * `buildCodexCommand`: that flag names this variable, Codex reads it from
   * its own process env at MCP-connect time, and the token stays out of argv.
   * Shares `codexMcpWiringEnabled` with the flag builder so the two can never
   * disagree. Returns null when MCP is off or incompletely configured, which
   * the spawn chokepoints coalesce to "no env override at all".
   */
  buildCodexEnv(options: CodexCommandOptions): Record<string, string> | null {
    if (!codexMcpWiringEnabled(options)) return null;
    return { [KANGENTIC_MCP_TOKEN_ENV]: options.mcpServerToken };
  }

  interpolateTemplate(template: string, variables: Record<string, string>): string {
    return interpolateTemplate(template, variables);
  }
}
