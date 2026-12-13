import { EventType, IdleReason, type SessionStartReport } from '../../../../shared/types';
import { buildBridgeCommand, type HookShell } from '../../shared/hook-utils';
import {
  emitOnlyWhenDetailMatches, extractDetail, extractSubagentId, extractTool, setDetail, setTypeWhen,
  setTypeWhenDetailMatches, setWaitKind, setWaitKindWhen,
} from '../../shared/directive-builders';
import { BROWSER_POLICY_DENY_TEXT, browserPolicySpec, type BrowserPolicyHookSpec } from '../../shared/browser-policy-hook';
import { designEditSpec, type DesignEditHookSpec } from '../../shared/design-edit-hook';
import type { CliPlace } from '../../shared/cli-target';

/**
 * Droid's hooks: the tool calls, the waits on the user (#452), and the session
 * lifecycle.
 *
 * Droid takes a per-process settings file (`droid --settings <path>`, "merged
 * for this process only", `--help`). Hooks concatenate per event: a
 * SessionStart in the file and one in the project's `.factory/settings.json`
 * both ran, the file's first (0.218.0), so a user's own hooks keep running
 * beside Kangentic's.
 *
 * Measured in Droid 1.30.0's TUI on Windows (2026-12-10): every hook carries
 * `session_id`, `transcript_path`, `cwd`, `permission_mode` and
 * `hook_event_name`. UserPromptSubmit fires, and adds `prompt`. Notification
 * adds `message` and `notification_type` (`permission_prompt`, `idle_prompt`,
 * `elicitation_dialog`). SessionStart adds `source` (`startup`, `clear`;
 * Factory's hooks reference also lists `resume` and `compact`), and
 * `calling_session_id` when it is a subagent's. SessionEnd adds `reason`. No
 * payload carries a tool call's id. PreCompact was not run: the reference says
 * it adds `trigger`.
 *
 * What is wired:
 * - Notification: `elicitation_dialog` (the AskUser tool's question) and
 *   `permission_prompt` (a tool to allow) become the permission wait, of that
 *   kind. Every other notification is dropped. It carries no question text.
 * - PreToolUse and PostToolUse: the tool start a wait follows and the tool end
 *   that answers it (the engine's depth-0 clear).
 * - UserPromptSubmit: the user's next message, which also clears a wait whose
 *   tool never ended (a rejected prompt).
 * - SessionStart: the session's own id (`parseDroidSessionIdFromHook`), so a
 *   second Droid in the same folder cannot hand this session its id, and the
 *   new id of a `/clear` or `/new` (`parseDroidSessionStart`).
 * - SessionEnd: the session's own end (`DROID_OWN_SESSION_END`). The other
 *   ones end a subagent.
 * - Stop: the turn's end. Droid fires it for the main agent alone, after a text
 *   turn and a tool turn alike. It also fires for a permission prompt the user
 *   rejected, where the task goes from the wait straight to idle, and the
 *   engine reports a turn end only from working to idle. An Esc anywhere else
 *   fires nothing (`idle-prompt.ts` covers that).
 * - Subagents: a subagent is a session of its own, whose SessionStart names its
 *   caller (`calling_session_id`) and whose SubagentStop names itself. The two
 *   take and release one of the engine's subagent slots, under that id. Task
 *   runs in the background, so its tool call ends at once and the main agent's
 *   Stop fires while the subagent still works. The slot holds the turn open
 *   through that Stop, and the one Droid fires after the subagent's result
 *   wakes the main agent ends it.
 * - PreCompact: a log event, and the compaction count.
 */

/** The Notification types that are a wait on the user, and the kind each one is. */
const DROID_QUESTION_NOTIFICATION = 'elicitation_dialog';
const DROID_APPROVAL_NOTIFICATION = 'permission_prompt';

/**
 * How Droid runs a hook command on Windows: through cmd. Measured on 1.30.0,
 * where a hook given `%OS%` and `$HOME` had the first filled and the second
 * left as written.
 */
export const DROID_HOOK_SHELL: HookShell = 'cmd';

/** The folder copy of the WSL hook transport's script that a distro's or a host's MCP relay runs. */
export const DROID_WSL_HOOK_COPY_NAME = 'droid-wsl-hook.sh';

/**
 * What a SessionEnd that ends this session gives as its detail: its `reason`.
 * Droid also fires one for each subagent that ends, and a late second one for
 * the conversation a `/clear` or `/new` left, after the new one has started.
 * Those carry a `message_id` (`DROID_MESSAGE_ID`), which the session's own end
 * never does, so the hook reads `message_id` first. Read as the session's own,
 * one would end a Command Terminal whose agent is still running. The reasons
 * are Factory's whole list.
 */
const DROID_OWN_SESSION_END = '^(clear|logout|prompt_input_exit|other)$';

/** A `message_id`, as the source of a pattern. */
const DROID_MESSAGE_ID = '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$';

/** One hook entry in Droid's settings shape (Claude's: matcher groups of command hooks). */
export interface DroidHookEntry {
  matcher?: string;
  hooks: Array<{ type: 'command'; command: string; timeout: number }>;
}

const DROID_HOOK_TIMEOUT_SECONDS = 10;

export interface DroidHookOptions {
  /**
   * Copy UserPromptSubmit's `prompt` into the Prompt event's `detail`. Only a
   * Command Terminal asks for it, to name itself from its first prompt.
   */
  capturePromptText?: boolean;
  /** The browser policy hook, registered on PreToolUse with its own matcher. */
  browserPolicy?: { matcher: string; command: string } | null;
  /** The design edit hook, registered on PreToolUse for `DROID_FILE_CHANGE_TOOLS`. Only a Design agent's. */
  designEdit?: { matcher: string; command: string } | null;
  /**
   * Builds each event hook's command in place of `node <event-bridge>`: for a
   * Droid installed in a WSL distro, the WSL hook transport's
   * `wslHookEventCommand`, with the same event types and directives.
   */
  eventCommand?: (eventType: string, ...directives: string[]) => string;
}

/** A session id as Droid writes one: a standard 8-4-4-4-12 UUID. */
const DROID_SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The session id in a SessionStart hook's payload (`runtime.sessionId.fromHook`).
 * Every Droid hook carries `session_id` (the hooks reference; the 0.218.0
 * fixture `droid-0.218.0-session-start.json`). The event bridge caps the
 * stored payload at 2048 characters, and `transcript_path` alone can run to
 * hundreds, so a payload cut short is read with a pattern for the id field,
 * which comes first. Null when neither finds a UUID, and for a subagent's start,
 * which names the session that called it in `calling_session_id`.
 */
export function parseDroidSessionIdFromHook(hookContext: string): string | null {
  if (hookContext.includes('"calling_session_id"')) return null;
  let candidate: unknown = null;
  try {
    const parsed: unknown = JSON.parse(hookContext);
    if (parsed && typeof parsed === 'object') candidate = (parsed as { session_id?: unknown }).session_id;
  } catch {
    candidate = /"session_id"\s*:\s*"([^"]+)"/.exec(hookContext)?.[1] ?? null;
  }
  return typeof candidate === 'string' && DROID_SESSION_ID_PATTERN.test(candidate) ? candidate : null;
}

/** The SessionStart sources that can move the terminal to another conversation. `startup` is a launch. */
const MOVING_SOURCES: ReadonlySet<string> = new Set(['resume', 'clear', 'compact']);

/**
 * What a SessionStart hook says about the terminal's conversation
 * (`statusFile.parseSessionStart`). `/clear` and `/new` both start a new id
 * with the source `clear` (1.30.0), so a later resume reopens the conversation
 * the user is in. Null for what `parseDroidSessionIdFromHook` reads no id from.
 */
export function parseDroidSessionStart(hookContext: string): SessionStartReport | null {
  const agentSessionId = parseDroidSessionIdFromHook(hookContext);
  if (agentSessionId === null) return null;
  const source = /"source"\s*:\s*"([^"]+)"/.exec(hookContext)?.[1];
  return { agentSessionId, movesConversation: source !== undefined && MOVING_SOURCES.has(source), inBackgroundSession: false };
}

/**
 * The browser policy's spec for Droid. Droid reads the same PreToolUse reply
 * Claude does (`hookSpecificOutput.permissionDecision: "deny"` with a reason,
 * Factory's hooks reference). It names an MCP tool `<server>___<tool>`
 * (1.30.0), where Factory's docs say `mcp__<server>__<tool>`.
 */
export function droidBrowserPolicySpec(servers: string[], configPath: string): BrowserPolicyHookSpec {
  return browserPolicySpec({
    toolField: 'tool_name',
    toolPrefix: '',
    serverSeparator: '___',
    servers,
    configPath,
    reply: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: BROWSER_POLICY_DENY_TEXT,
      },
    },
  });
}

/**
 * The tools that change a file, and the argument naming it (`DroidAdapter.fileChangeTools`).
 * ApplyPatch's input has no `file_path` (Factory's hooks docs: it is not aliased to Edit for that
 * reason), so the design edit hook refuses it in any folder and a Design agent draws with Create
 * and Edit. Keep it listed: an unlisted tool is one the hook lets run anywhere.
 */
export const DROID_FILE_CHANGE_TOOLS = [
  { tool: 'Create', pathField: 'file_path' },
  { tool: 'Edit', pathField: 'file_path' },
  { tool: 'ApplyPatch', pathField: 'file_path' },
];

/** The design edit spec for Droid, refused with the same deny as the browser policy. */
export function droidDesignEditSpec(editFolders: readonly string[], place: CliPlace | null): DesignEditHookSpec {
  return designEditSpec({
    editFolders,
    place,
    fileChangeTools: DROID_FILE_CHANGE_TOOLS,
    reply: (reason) => ({
      hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason },
    }),
  });
}

/**
 * The settings file Kangentic passes with `--settings`: the hooks above and
 * nothing else, so the user's own settings (models, autonomy) stay theirs.
 */
export function buildDroidHookSettings(
  eventBridge: string,
  eventsPath: string,
  options: DroidHookOptions = {},
): { hooks: Record<string, DroidHookEntry[]> } {
  const command = options.eventCommand
    ?? ((eventType: string, ...directives: string[]): string =>
      buildBridgeCommand(DROID_HOOK_SHELL, eventBridge, eventsPath, eventType, ...directives));
  const entry = (hookCommand: string, matcher?: string): DroidHookEntry => ({
    ...(matcher !== undefined ? { matcher } : {}),
    hooks: [{ type: 'command', command: hookCommand, timeout: DROID_HOOK_TIMEOUT_SECONDS }],
  });
  return {
    hooks: {
      PreToolUse: [
        entry(command(EventType.ToolStart,
          extractTool('tool_name'),
          extractDetail(['command', 'file_path', 'path', 'pattern'], { nested: 'tool_input' })), '*'),
        ...(options.browserPolicy ? [entry(options.browserPolicy.command, options.browserPolicy.matcher)] : []),
        ...(options.designEdit ? [entry(options.designEdit.command, options.designEdit.matcher)] : []),
      ],
      PostToolUse: [entry(command(EventType.ToolEnd, extractTool('tool_name')), '*')],
      UserPromptSubmit: [entry(options.capturePromptText
        ? command(EventType.Prompt, extractDetail(['prompt']))
        : command(EventType.Prompt))],
      Notification: [entry(command(EventType.Idle,
        extractDetail(['notification_type']),
        emitOnlyWhenDetailMatches(`^(${DROID_QUESTION_NOTIFICATION}|${DROID_APPROVAL_NOTIFICATION})$`),
        setDetail(IdleReason.Permission),
        setWaitKind('approval'),
        setWaitKindWhen({ path: ['notification_type'], equals: DROID_QUESTION_NOTIFICATION, to: 'question' })))],
      Stop: [entry(command(EventType.Idle))],
      // A subagent's start. One with the source `resume` is Droid reading a
      // finished subagent back, which no SubagentStop follows.
      SessionStart: [entry(command(EventType.SessionStart,
        extractSubagentId(['session_id']),
        extractDetail(['calling_session_id']),
        setTypeWhenDetailMatches('.', EventType.SubagentStart),
        setTypeWhen({ field: 'source', equals: 'resume', to: EventType.SessionStart })))],
      SubagentStop: [entry(command(EventType.SubagentStop, extractSubagentId(['session_id'])))],
      // A subagent the user killed fires no SubagentStop, only this. The engine
      // ignores the stop of one that already stopped. The stop of an id that
      // never started, the conversation a `/clear` left, releases a slot if one
      // is held. None is, unless a background subagent runs on past the `/clear`.
      SessionEnd: [entry(command(EventType.SessionEnd,
        extractSubagentId(['session_id']),
        extractDetail(['message_id', 'reason']),
        emitOnlyWhenDetailMatches(`${DROID_OWN_SESSION_END}|${DROID_MESSAGE_ID}`),
        setTypeWhenDetailMatches(DROID_MESSAGE_ID, EventType.SubagentStop)))],
      PreCompact: [entry(command(EventType.Compact))],
    },
  };
}
