import fs from 'node:fs';
import path from 'node:path';
import {
  EventType,
  type SessionIdHookLoadEvidence,
  type SessionIdHookLoadPhase,
  type StoredCliTarget,
} from '../../../../shared/types';
import { isKangenticHookCommand, safelyUpdateSettingsFile, EVENTS_PATH_FROM_ENVIRONMENT } from '../../shared/hook-utils';
import { appendPermissionWaitForTool, captureHookContextFields, extractSubagentId, extractTool, extractToolId, extractDetail, setDetail, setWaitKind } from '../../shared/directive-builders';

/**
 * The workspace copy of the event bridge Codex's hooks run, relative to the
 * session's working directory, which is the hook's (measured on 0.163.0). A
 * relative path is the one that is a bare token on every platform, so the hook
 * command needs no quotes. It has to: the command sits inside a TOML literal
 * string, which cannot hold `'`, and the whole value reaches Codex through the
 * user's shell, where `quoteArg` turns a content `"` into `'` on Windows.
 */
export const CODEX_EVENT_BRIDGE_COPY_NAME = 'codex-event-bridge.cjs';
const CODEX_EVENT_BRIDGE_RELATIVE = `.kangentic/${CODEX_EVENT_BRIDGE_COPY_NAME}`;

/**
 * For a Codex installed in a WSL distro, the workspace copy of the WSL hook
 * transport's script (`copyWslHookScriptInto`) in place of the node bridge,
 * which the distro may have no node for. The same bare-token rule applies: the
 * copy finds its session's folder through `KANGENTIC_WSL_HOOK_DIR`, so the
 * command is the same for every session and one trust read still covers them.
 */
export const CODEX_WSL_HOOK_COPY_NAME = 'codex-wsl-hook.sh';
const CODEX_WSL_HOOK_RELATIVE = `.kangentic/${CODEX_WSL_HOOK_COPY_NAME}`;

/** Seconds each hook may run. Written out because Codex hashes a hook with its timeout, and fills 600 when absent. */
const CODEX_HOOK_TIMEOUT_SECONDS = 10;

/**
 * SessionEnd's own limit. Codex clamps that hook's timeout to 3 s and warns,
 * and any warning in the trust read turns every hook off, so it is written as 3.
 */
const CODEX_SESSION_END_TIMEOUT_SECONDS = 3;

/** Characters a token of a Codex hook command may hold: a bare word on sh, PowerShell and cmd, and no TOML quote. */
const CODEX_HOOK_TOKEN = /^[A-Za-z0-9_./:+=-]+$/;

/** Where the hooks run: Codex on this machine (the node bridge) or in a WSL distro (the transport script). */
export type CodexHookRunner = 'node' | 'wsl';

/**
 * Which hooks a session registers. `extended` adds SubagentStart, SubagentStop
 * and SessionEnd, which codex-cli 0.171.0 lists and an older Codex may not; the
 * trust read is all-or-nothing, so `hook-trust.ts` asks for `extended` first
 * and falls back to `base` rather than leaving that Codex with no hooks.
 */
export type CodexHookSet = 'extended' | 'base';

/** One hook: its Codex event, its command, and its timeout when not the default. */
type CodexHookCommand = readonly [event: string, command: string, timeoutSeconds?: number];

function codexHookCommand(runner: CodexHookRunner, eventType: string, ...directives: string[]): string {
  const head = runner === 'wsl'
    ? ['sh', CODEX_WSL_HOOK_RELATIVE, 'event']
    : ['node', CODEX_EVENT_BRIDGE_RELATIVE, EVENTS_PATH_FROM_ENVIRONMENT];
  const tokens = [...head, eventType, ...directives];
  for (const token of tokens) {
    if (!CODEX_HOOK_TOKEN.test(token)) throw new Error(`A Codex hook command cannot carry this token: ${token}`);
  }
  return tokens.join(' ');
}

/**
 * Codex's pick-an-option question tool (Plan mode only by default). Codex
 * raises no PermissionRequest for it: the question shows once the tool starts
 * and is answered when it ends.
 */
export const CODEX_QUESTION_TOOL = 'request_user_input';

/**
 * Codex hook events Kangentic wires (task #859), measured on 0.163.0 in the
 * TUI and in `exec`. Each payload is snake_case. A yielded `exec_command` fires
 * PreToolUse and no PostToolUse; `write_stdin` fires none; an Esc interrupt
 * and a failed model request fire no Stop (the rollout reports both, see
 * session-history-parser.ts). PermissionRequest carries no `tool_use_id`, and
 * the engine awaits the pending tool PreToolUse opened.
 *
 * The end (extended set): SessionEnd fires as Codex exits (measured on 0.171.0
 * after a Ctrl+C on an empty composer, twice per exit), so a Command Terminal
 * whose Codex left ends within a few of the sweep's 2 s looks
 * (`requestAgentAbsenceCheck`) rather than at its 60 s one. Its
 * timeout is 3 s, the most Codex allows it without a warning. PostCompact is not
 * wired: PreCompact already marks a compaction, and Kangentic has no event for
 * its end.
 *
 * The waits (#452): every PermissionRequest is an approval. A question comes
 * from `request_user_input`'s own PreToolUse, whose single entry writes the
 * tool start and then the question wait. Codex runs one event's hook entries
 * concurrently, so a second entry for the wait could land before the start,
 * which clears it; the tool's PostToolUse (the answer) ends the wait.
 *
 * The id: SessionStart is the one hook whose whole payload rides the event, so
 * a SessionStart lost to its timeout left a session with hooks and a prompt
 * seen and no id (Sentry DESKTOP-36 on 0.171.0). UserPromptSubmit and Stop name
 * the session too, so each keeps its `session_id`, and nothing else: the
 * prompt's text stays out of the event.
 *
 * The subagents (extended set): a `spawn_agent` child fires SubagentStart and
 * SubagentStop in its parent's hooks, each naming it by `agent_id` and its role
 * by `agent_type`, the fields Claude's carry (measured on 0.171.0, fixtures in
 * tests/fixtures/codex-hooks/). The tool hooks of the spawn and of the parent's
 * `wait_agent` fire around them as for any tool.
 */
function codexHookCommands(runner: CodexHookRunner, hookSet: CodexHookSet): ReadonlyArray<CodexHookCommand> {
  const command = (eventType: string, ...directives: string[]): string => codexHookCommand(runner, eventType, ...directives);
  const sessionIdOnly = captureHookContextFields(['session_id']);
  const extendedHooks: ReadonlyArray<CodexHookCommand> = hookSet === 'extended'
    ? [
      ['SubagentStart', command(EventType.SubagentStart, extractDetail(['agent_type']), extractSubagentId(['agent_id']))],
      ['SubagentStop', command(EventType.SubagentStop, extractDetail(['agent_type']), extractSubagentId(['agent_id']))],
      ['SessionEnd', command(EventType.SessionEnd), CODEX_SESSION_END_TIMEOUT_SECONDS],
    ]
    : [];
  return [
    ['SessionStart', command(EventType.SessionStart)],
    ['UserPromptSubmit', command(EventType.Prompt, sessionIdOnly)],
    ['PreToolUse', command(EventType.ToolStart,
      extractTool('tool_name'),
      extractToolId(['tool_use_id']),
      extractDetail(['command'], { nested: 'tool_input' }),
      appendPermissionWaitForTool({ toolPath: ['tool_name'], tool: CODEX_QUESTION_TOOL, waitKind: 'question' }))],
    ['PostToolUse', command(EventType.ToolEnd,
      extractTool('tool_name'),
      extractToolId(['tool_use_id']))],
    ['PermissionRequest', command(EventType.Idle,
      setDetail('permission'),
      extractTool('tool_name'),
      setWaitKind('approval'))],
    ['Stop', command(EventType.Idle, sessionIdOnly)],
    ['PreCompact', command(EventType.Compact)],
    ...extendedHooks,
  ];
}

/** One Kangentic hook: what Codex should list for it, and the `-c` value that registers it. */
export interface CodexHookDefinition {
  command: string;
  timeoutSeconds: number;
  override: string;
}

/**
 * Kangentic's hooks for one Codex process, in Codex's session-flags layer:
 * nothing is written to `~/.codex` or the repo, and the user's own hooks in
 * their config load beside these. Identical for every session (the events path
 * comes from `KANGENTIC_EVENTS_PATH`, or the hook folder from
 * `KANGENTIC_WSL_HOOK_DIR`), which is what lets one trust check per Codex
 * binary cover every spawn.
 *
 * The default is the whole extended list. A session registers the set its
 * trust read confirmed (`CodexCommandOptions.codexHookSet`), whose absence
 * means base, since a hook registered without trust opens Codex's dialog.
 */
export function codexHookDefinitions(runner: CodexHookRunner = 'node', hookSet: CodexHookSet = 'extended'): CodexHookDefinition[] {
  return codexHookCommands(runner, hookSet).map(([event, command, timeoutSeconds = CODEX_HOOK_TIMEOUT_SECONDS]) => ({
    command,
    timeoutSeconds,
    override: `hooks.${event}=[{hooks=[{type='command',command='${command}',timeout=${timeoutSeconds}}]}]`,
  }));
}

/** The hook event whose entry reports an approval wait. */
const APPROVAL_HOOK_OVERRIDE_HEAD = 'hooks.PermissionRequest=';

/**
 * The `-c` values that register Kangentic's hooks (`codexHookDefinitions`).
 *
 * `approvalWait: false` leaves PermissionRequest out, for a session started
 * with `--approve-for-me`. Codex runs that hook before its reviewer decides
 * (`request_approval_with_user_prompt` in `core/src/tools/approvals.rs`), with
 * the payload an ask-the-user session sends, so the hook cannot tell a prompt
 * from a review. Measured on 0.174.0 and 0.176.0-alpha.30 with
 * `scripts/capture-codex-pty.js`: the hook fired, no prompt showed, and Codex
 * wrote no `blocked` status record. Left in, every review would put the card
 * on an approval wait nobody can answer. The trust state still names the hook,
 * which changes nothing at startup (same measurement).
 */
export function buildCodexHookOverrides(
  runner: CodexHookRunner = 'node',
  hookSet: CodexHookSet = 'extended',
  options: { approvalWait?: boolean } = {},
): string[] {
  const overrides = codexHookDefinitions(runner, hookSet).map((definition) => definition.override);
  return options.approvalWait === false
    ? overrides.filter((override) => !override.startsWith(APPROVAL_HOOK_OVERRIDE_HEAD))
    : overrides;
}

/** One hook's trust entry, as Codex's `hooks/list` reported it. */
export interface CodexHookTrustEntry {
  key: string;
  hash: string;
}

/**
 * A key Codex reported (`C:\<session-flags>\config.toml:stop:0:0` on Windows)
 * that the quoting contract can carry: no TOML quote, and none of the
 * characters a shell reads inside the value's quotes (`"`, `%`, `` ` ``, `$`).
 */
const TRUST_KEY = /^[^'"%`$\r\n]+$/;
const TRUST_HASH = /^sha256:[0-9a-f]{64}$/;

/**
 * The `-c hooks.state=...` value that marks these hooks trusted for this
 * process only, so the TUI runs them without its "Hooks need review" dialog.
 * Codex merges it with the user's own `[hooks.state]` (measured: their trusted
 * hooks stay trusted). Returns null for an entry that cannot be written safely.
 */
export function codexHookStateOverride(entries: readonly CodexHookTrustEntry[]): string | null {
  if (entries.length === 0) return null;
  for (const entry of entries) {
    if (!TRUST_KEY.test(entry.key) || !TRUST_HASH.test(entry.hash)) return null;
  }
  return `hooks.state={${entries.map((entry) => `'${entry.key}'={trusted_hash='${entry.hash}'}`).join(',')}}`;
}

/** What `readCodexHookLoadEvidence` is asked about. */
export interface CodexHookLoadQuestion {
  /** The folder the command was built for, which holds the workspace copy the hooks run. */
  cwd: string;
  eventsOutputPath: string | null;
  cliTargetKind: StoredCliTarget['kind'] | null;
  phase: SessionIdHookLoadPhase;
}

/**
 * What a Codex session's hooks left to read (`hook_load`), for a session whose id the
 * capture window did not see (Sentry DESKTOP-4C on 0.73.1: hooks confirmed as trusted, and no
 * line from them by the window). The hooks themselves are `-c` arguments and leave no file.
 *
 * - `events`: the session's events file holds a line, so a hook ran and wrote it.
 * - `setup`: no line, and the bridge copy the hooks run is in the folder.
 * - `none`: no line, and the bridge copy is not there.
 * - `unknown`: a host's files, no events file, a session folder that is gone, a failed read, a
 *   WSL session with no line (its hooks run another script, through a folder of their own), or
 *   the outcome's read with no line: by then a teardown may have removed the files, and the
 *   window's answer stands.
 */
export async function readCodexHookLoadEvidence(question: CodexHookLoadQuestion): Promise<SessionIdHookLoadEvidence> {
  if (question.cliTargetKind === 'ssh' || !question.eventsOutputPath) return 'unknown';
  try {
    const eventsText = await fs.promises.readFile(question.eventsOutputPath, 'utf-8');
    if (eventsText.trim().length > 0) return 'events';
  } catch (error) {
    // report-ok: a missing events file is the fixed answer that no line came; any other read failure is `unknown`.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'unknown';
  }
  if (question.cliTargetKind === 'wsl' || question.phase === 'outcome') return 'unknown';
  if (await pathPresence(path.dirname(question.eventsOutputPath)) !== 'present') return 'unknown';
  const bridgeCopy = await pathPresence(path.join(question.cwd, '.kangentic', CODEX_EVENT_BRIDGE_COPY_NAME));
  if (bridgeCopy === 'unreadable') return 'unknown';
  return bridgeCopy === 'present' ? 'setup' : 'none';
}

async function pathPresence(target: string): Promise<'present' | 'absent' | 'unreadable'> {
  try {
    await fs.promises.stat(target);
    return 'present';
  } catch (error) {
    // report-ok: a missing path is an answer, and one that cannot be read is said to be unreadable.
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'unreadable';
  }
}

/**
 * Shape of an entry in the legacy project-local `.codex/hooks.json` array.
 * Retained only for cleanup of files written by older Kangentic builds.
 */
interface CodexLegacyHookEntry {
  event: string;
  command: string;
  timeout_secs?: number;
}

/** Path to .codex/hooks.json for a given project directory. */
function codexHooksPath(directory: string): string {
  return path.join(directory, '.codex', 'hooks.json');
}

/**
 * Codex 0.128 redesigned the hook system. User hooks now live in
 * `~/.codex/config.toml` under `[[hooks]]` tables (TOML, snake_case event
 * names like `pre_tool_use`, camelCase fields `eventName`/`timeoutSec`), or
 * inside a Codex plugin folder referenced from a `plugin.json` manifest.
 *
 * The legacy project-local `.codex/hooks.json` (top-level JSON array) is no
 * longer recognized. Codex 0.128 surfaces a yellow `failed to parse hooks
 * config ... trailing characters` warning at startup whenever it finds one.
 *
 * Older Kangentic builds wrote that file as forward-compat for a hook pipeline
 * that 0.118 also ignored in practice, so removing the writer reverts to
 * the same effective behavior we already had on 0.118 with no functional loss.
 *
 * `buildHooks` is invoked from the spawn path; we use it to clean up any stale
 * Kangentic-owned entries left over from a pre-upgrade Kangentic install. We
 * never write the file ourselves any more. The live hooks are `-c` overrides
 * (`codexHookDefinitions`, `buildCodexHookOverrides`), wired once Codex
 * confirmed their trust (`hook-trust.ts`).
 */
export function buildHooks(projectRoot: string): void {
  cleanupLegacyHooks(projectRoot);
}

/**
 * Strip ALL Kangentic hook entries from a legacy `.codex/hooks.json` at the
 * given directory. Preserves any user-defined hooks; deletes the file if
 * only Kangentic-owned entries remained.
 */
export function removeHooks(directory: string): void {
  cleanupLegacyHooks(directory);
}

function cleanupLegacyHooks(directory: string): void {
  safelyUpdateSettingsFile(codexHooksPath(directory), (parsed) => {
    if (!Array.isArray(parsed)) return null;
    const hooks = parsed as CodexLegacyHookEntry[];
    const filtered = hooks.filter(entry => !isKangenticHookCommand(entry.command));
    return filtered.length === hooks.length ? null : filtered;
  }, 'cleanupLegacyHooks');
}
