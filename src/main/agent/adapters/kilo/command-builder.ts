import { quoteArg } from '../../../../shared/paths';
import { UserConfigurationError } from '../../../../shared/user-configuration-error';
import { activityPluginUrl, openCodeKangenticMcpEntry, quotePrompt } from '../opencode/command-builder';
import { packagedPluginScript } from '../opencode/hook-manager';
import { kiloSupportsAutoApprove } from './version';
import type { SpawnCommandOptions } from '../../agent-adapter';
import type { AgentExecutionServerAuth, PermissionMode, ResolvedExecutionTarget } from '../../../../shared/types';

/**
 * The Basic auth username `kilo serve` expects when its own
 * `KILO_SERVER_USERNAME` is unset. Measured on 7.8.40: health answered 200 as
 * `kilo` and 401 as `opencode`, OpenCode's name.
 */
export const KILO_DEFAULT_SERVER_USERNAME = 'kilo';

/** The message a fresh remote spawn gives when the server made no session and said nothing more. */
export const KILO_REMOTE_SESSION_NOT_CREATED =
  'The Kilo CLI server made no session for this task. Check its URL and password with Test connection.';

/** The username a request sends: the configured one, or Kilo's default when none is set. */
export function kiloServerUsername(auth: Extract<AgentExecutionServerAuth, { kind: 'basic' }>): string {
  return auth.username.trim() || KILO_DEFAULT_SERVER_USERNAME;
}

/**
 * Map Kangentic's `PermissionMode` to the Kilo primary agent passed with
 * `--agent` on a fresh spawn (and sent with the first prompt in remote mode).
 *
 *   plan              -> "plan" (read-only)
 *   default           -> null   (no flag: the user's own `default_agent`, else Code)
 *   acceptEdits       -> "code" (Kilo's full-access agent; it remaps OpenCode's `build` to it)
 *   bypassPermissions -> "code" (plus `--auto` where the CLI has it)
 *   dontAsk / auto    -> "code" (Claude-shaped modes a shared column can carry; both edit)
 *
 * Every mode but plan and default names an agent, because a resume that names
 * none restores the agent the session last ran (measured on 7.8.40), so a Plan
 * session moved into an `auto` column would come back in Plan and the next
 * move would restart it again. Measured on 7.8.40: `--agent plan` and
 * `--agent code` each open in that agent (the TUI footer and the session row's
 * `agent` column agree).
 */
export function kiloAgentFor(mode: PermissionMode): 'plan' | 'code' | null {
  switch (mode) {
    case 'plan':
      return 'plan';
    case 'default':
      return null;
    default:
      return 'code';
  }
}

/**
 * The TUI command on this computer, or the `attach` command for a remote-mode
 * spawn (`executionTarget`).
 *
 *   kilo [--auto] [--agent plan|code] [--model <provider/model>] [--prompt <text>]
 *   kilo [--auto] --session <id> [--agent plan|code] [--model <m>]   (resume, the message typed after)
 *   kilo attach <url> [--dir <path>] [-u <user>] --session <id>
 *
 * The TUI's positional argument is a folder, so the prompt always rides
 * `--prompt`. A resume states the column's agent and model, which Kilo applies
 * to the session's next turn (measured on 7.8.40: Plan to Code, Code to Plan,
 * and a model change, each read back from kilo.db). A resume in the column the
 * session was paused in (`keepSessionPermissionMode`) names no agent, so the
 * session keeps the agent its last message went to, which is the one the user
 * picked with Tab once they sent a message in it. `--auto` is a flag on
 * the TUI process, so a resume of a Code (Auto-approve) column passes it too.
 *
 * `remoteFailure` is why the server made no session for a fresh remote spawn,
 * as `createSessionId` found it. Such a spawn is refused here with that reason,
 * since `attach` with no session would open the server's own folder.
 */
export function buildKiloCommand(options: SpawnCommandOptions, cliVersion: string | null, remoteFailure?: string | null): string {
  const { shell } = options;
  if (options.executionTarget) return buildKiloAttachCommand(options, options.executionTarget, remoteFailure ?? null);

  const parts: string[] = [quoteArg(options.agentPath, shell)];
  const readOnly = options.readOnly === true;
  if (!readOnly && options.permissionMode === 'bypassPermissions' && kiloSupportsAutoApprove(cliVersion)) parts.push('--auto');

  const resuming = Boolean(options.resume && options.sessionId);
  if (resuming && options.sessionId) parts.push('--session', quoteArg(options.sessionId, shell));
  // A read-only launch is Kilo's own Ask agent on every start, resumes included,
  // locked by `buildKiloEnv` (KILO_READ_ONLY_ASK_PERMISSION).
  const agentName = readOnly
    ? KILO_READ_ONLY_AGENT
    : resuming && options.keepSessionPermissionMode ? null : kiloAgentFor(options.permissionMode);
  if (agentName) parts.push('--agent', quoteArg(agentName, shell));
  const model = options.model?.trim();
  if (model) parts.push('--model', quoteArg(model, shell));
  if (!resuming && options.prompt) parts.push('--prompt', quotePrompt(options.prompt, shell));
  return parts.join(' ');
}

/**
 * `kilo attach` drives a session on a running `kilo serve`. It takes no prompt,
 * agent, model or `--auto`, so the session is made on the server first, with
 * the first prompt and agent (`createSessionId`), and attach opens it by id.
 * The password rides `KILO_SERVER_PASSWORD` (`buildKiloEnv`), never the command
 * line, so it stays out of the scrollback and the process list. A username other
 * than Kilo's default goes with `-u`: it is no secret.
 */
function buildKiloAttachCommand(options: SpawnCommandOptions, target: ResolvedExecutionTarget, remoteFailure: string | null): string {
  if (!options.sessionId) throw new UserConfigurationError(remoteFailure ?? KILO_REMOTE_SESSION_NOT_CREATED);
  const { shell } = options;
  const parts: string[] = [quoteArg(options.agentPath, shell), 'attach', quoteArg(target.url, shell)];
  if (target.workingDirectory) parts.push('--dir', quoteArg(target.workingDirectory, shell));
  if (target.auth.kind === 'basic') {
    const username = kiloServerUsername(target.auth);
    if (username !== KILO_DEFAULT_SERVER_USERNAME) parts.push('-u', quoteArg(username, shell));
  }
  parts.push('--session', quoteArg(options.sessionId, shell));
  return parts.join(' ');
}

/**
 * The environment a Kilo spawn adds.
 *
 * On this computer:
 * - `KILO_NO_DAEMON=1`. With a `kilo daemon` running, a plain `kilo` joins it,
 *   and the daemon was started with its own config, so this spawn's plugin and
 *   MCP server never load (measured on 7.8.40: zero events). The variable keeps
 *   the TUI on a server of its own that reads this spawn's env.
 * - `KILO_CONFIG_CONTENT`, which Kilo merges over the user's config for this
 *   process only, so no file is written: the packaged activity plugin by file
 *   URL (Kilo loads it as an OpenCode 1 plugin), and Kangentic's MCP server.
 *
 * Kilo gives every MCP server's tools an `ask` rule in its Plan and Ask agents
 * (`kilocode/agent/index.ts` at v7.8.40), so a Plan column would stop at every
 * `kangentic_*` call. A top-level `permission` allow does not lift it: those
 * agents apply the MCP rule after the user's. A rule on the agent itself
 * (`agent.<name>.permission`) merges last and does, so the spawn allows only
 * Kangentic's own tools there. Code mode never asks. Kilo names a server's tools
 * `<server>_<tool>`, so ours are `kangentic_kangentic_*`.
 *
 * In remote mode the process is `kilo attach`, a client of a server whose
 * config was fixed when it started, so only the password is passed.
 */
export function buildKiloEnv(options: SpawnCommandOptions): Record<string, string> | null {
  if (options.executionTarget) {
    const { auth } = options.executionTarget;
    return auth.kind === 'basic' && auth.password ? { KILO_SERVER_PASSWORD: auth.password } : null;
  }

  const inlineConfig: Record<string, unknown> = {};
  if (options.eventsOutputPath) {
    const script = packagedPluginScript(false);
    const pluginUrl = script ? activityPluginUrl(script, null) : null;
    if (pluginUrl) inlineConfig.plugin = [pluginUrl];
  }
  if (options.mcpServerEnabled && options.mcpServerUrl && options.mcpServerToken) {
    inlineConfig.mcp = { kangentic: openCodeKangenticMcpEntry({ kind: 'http', url: options.mcpServerUrl, token: options.mcpServerToken }) };
    inlineConfig.agent = KILO_KANGENTIC_TOOL_ALLOW;
  }
  if (options.readOnly === true) {
    inlineConfig.agent = { ...KILO_KANGENTIC_TOOL_ALLOW, [KILO_READ_ONLY_AGENT]: { permission: KILO_READ_ONLY_ASK_PERMISSION } };
  }

  const env: Record<string, string> = { KILO_NO_DAEMON: '1' };
  if (Object.keys(inlineConfig).length > 0) env.KILO_CONFIG_CONTENT = JSON.stringify(inlineConfig);
  return env;
}

/** The agents whose MCP `ask` rule Kangentic's tools are let past (`buildKiloEnv`). */
export const KILO_KANGENTIC_TOOL_ALLOW = {
  plan: { permission: { 'kangentic_*': 'allow' } },
  ask: { permission: { 'kangentic_*': 'allow' } },
} as const;

/** The agent a read-only launch (`CommandOptions.readOnly`) runs: Kilo's own Ask. */
export const KILO_READ_ONLY_AGENT = 'ask';

/**
 * Ask's permissions on a read-only launch. Kilo's Ask is read-only by itself (a
 * catch-all deny, a read-only shell, `edit` denied, and `write`, `task` and the
 * rest of its `guarded` tools sealed against config, `kilocode/agent/index.ts`
 * at v7.8.40), but its docs let `agent.ask.permission` reopen them, and that
 * key merges after the guard. Measured on 7.8.40 with a project `kilo.json`:
 * `agent.ask.permission` allowing `bash`, `edit` and `write` gave Ask a working
 * `write`, and with a trailing `"*": "allow"` it beat in-place denies of those
 * three too.
 *
 * So this set names the catch-all and every tool Kilo seals. `KILO_CONFIG_CONTENT`
 * merges over the user's object: a key the user also set takes this value in
 * the user's position, and a new one lands after the user's keys. A user's
 * `"*"` therefore becomes a deny, and the read tools and Kangentic's own come
 * after it. Measured against the config above: Ask was offered only `glob`,
 * `grep`, `question`, `read` and `webfetch`, a forced `write` failed with
 * nothing written, and a `kangentic_*` tool ran with no prompt. With a second
 * MCP server beside Kangentic's, Ask was offered only Kangentic's tool, so the
 * catch-all also does what Claude's `--strict-mcp-config` does. What still
 * reopens it is a tool the user names after their own `"*"` that this set
 * does not, which is an allow the user wrote into Kilo's read-only agent by
 * name. The MCP server's workflow scope stays the guarantee for Kangentic's own
 * tools.
 */
export const KILO_READ_ONLY_ASK_PERMISSION = {
  '*': 'deny',
  bash: 'deny',
  edit: 'deny',
  write: 'deny',
  task: 'deny',
  notebook_edit: 'deny',
  notebook_execute: 'deny',
  agent_manager: 'deny',
  repo_clone: 'deny',
  read: 'allow',
  grep: 'allow',
  glob: 'allow',
  list: 'allow',
  question: 'allow',
  webfetch: 'allow',
  websearch: 'allow',
  'kangentic_*': 'allow',
} as const;

/** The model a command names with `--model`, unquoted, or null. Kilo's TUI takes the flag as OpenCode 1's does. */
export { openCodeModelFromCommand as kiloModelFromCommand } from '../opencode/command-builder';
