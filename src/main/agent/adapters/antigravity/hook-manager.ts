import fs from 'node:fs';
import path from 'node:path';
import { EventType, type SessionIdHookLoadEvidence, type SessionIdHookLoadPhase, type StoredCliTarget } from '../../../../shared/types';
import { toForwardSlash } from '../../../shared/paths';
import { EVENTS_PATH_FROM_ENVIRONMENT, isKangenticHookCommand, safelyUpdateSettingsFile } from '../../shared/hook-utils';
import { mcpRelayState } from '../../shared/kangentic-mcp-server';
import { copyEventBridgeInto } from '../../shared/workspace-bridge-copy';
import {
  appendBackgroundHold,
  appendPermissionWaitForTool,
  captureHookContextFields,
  dropWhenFieldsDiffer,
  extractDetailPath,
  extractToolId,
  extractToolPath,
  replyJson,
} from '../../shared/directive-builders';

/** A single hook handler in Antigravity's hooks.json. */
export interface AntigravityHookHandler {
  type: string;
  command: string;
  timeout?: number;
}

/** Grouped entry (PreToolUse / PostToolUse): a matcher wrapping handlers. */
export interface AntigravityHookGroup {
  matcher: string;
  hooks: AntigravityHookHandler[];
}

/**
 * One NAMED hook in Antigravity's hooks.json. The file's top level maps hook
 * names to this shape; tool events are grouped (matcher + hooks), the
 * session/invocation/stop events are flat handler lists. The six events are
 * the hooks reference's (https://antigravity.google/docs/hooks).
 */
export interface AntigravityNamedHook {
  enabled?: boolean;
  SessionStart?: AntigravityHookHandler[];
  PreToolUse?: AntigravityHookGroup[];
  PostToolUse?: AntigravityHookGroup[];
  PreInvocation?: AntigravityHookHandler[];
  PostInvocation?: AntigravityHookHandler[];
  Stop?: AntigravityHookHandler[];
}

export type AntigravityHooksFile = Record<string, AntigravityNamedHook>;

/** The single named hook Kangentic owns in a workspace's hooks.json. */
export const KANGENTIC_HOOK_NAME = 'kangentic-events';

/**
 * agy's question tool, the one whose start is also a wait (#452). Its dialog
 * always waits on the user, unlike a tool whose approval agy's own policy may
 * skip, so its start is the wait. Measured on agy 1.3.4 with a probe hook that
 * answered `allow`: the PreToolUse carried `toolCall.name: "ask_question"` and
 * the question in `toolCall.args.questions`, the dialog still showed, and the
 * answer fired the tool's PostToolUse and then a PreInvocation.
 */
export const AGY_QUESTION_TOOL = 'ask_question';

/**
 * Filename of the event-bridge copy the command builder drops into the
 * workspace's `.kangentic/` dir. `.cjs` is load-bearing: the copy lives under
 * the USER'S project tree, so a `"type": "module"` in their package.json
 * would otherwise make `node <copy>.js` parse the CommonJS bridge as ESM.
 */
export const AGY_BRIDGE_COPY_NAME = 'agy-event-bridge.cjs';

/**
 * The workspace copy of the WSL hook transport's script that an agy in a WSL
 * distro or on a host runs its hooks and Kangentic's MCP server with. One per
 * folder, so neither file names a session.
 */
export const AGY_WSL_HOOK_COPY_NAME = 'agy-wsl-hook.sh';

/**
 * How long a background command can hold its task after the turn that left it
 * running. agy reports nothing when the user kills one from `/tasks`, and a
 * server it did not mark as a daemon never ends.
 */
const AGY_BACKGROUND_HOLD_LIMIT_MS = 30 * 60_000;

/**
 * Turn an absolute path into a token agy's hook runner can consume, or null
 * when none exists. Hooks run with cwd = the directory containing hooks.json
 * (`<cwd>/.agents`), verified against agy 1.1.13. That cwd anchor is what
 * makes RELATIVE paths work here, and relative paths are REQUIRED, not a
 * nicety: agy tokenizes the hook command on whitespace with quote characters
 * kept LITERAL (a quoted path reached node as `"C:\...\x.js"` including both
 * quotes, resolved relative to `.agents`, and failed module lookup - observed
 * in the E1 rig). So no token may contain a space and no token may be quoted.
 * Since 1.5.8 agy on Windows hands the command to `cmd.exe` as written
 * (CHANGELOG 1.5.8), and these unquoted relative tokens still resolve there:
 * every hook below ran on 1.5.13 (2026-11-20). Older versions still split on
 * whitespace, so the rule stands.
 * Every path we emit is relative to `.agents/` and traverses only
 * Kangentic-owned, space-free segments (`.kangentic`, session UUIDs, the
 * bridge copy name); the user's absolute project path, which CAN contain
 * spaces, never appears in the relative form. A cross-drive target on
 * Windows cannot relativize at all; a space-free ABSOLUTE path still
 * tokenizes correctly, so it is the fallback before giving up.
 */
export function spaceFreeAgentsToken(cwd: string, absoluteTarget: string): string | null {
  const agentsDir = path.join(cwd, '.agents');
  const relative = path.relative(agentsDir, absoluteTarget);
  if (!path.isAbsolute(relative) && !relative.includes(' ')) {
    return toForwardSlash(relative);
  }
  const absolute = toForwardSlash(absoluteTarget);
  return absolute.includes(' ') ? null : absolute;
}

/**
 * The event hook command for an agy installed in a WSL distro, which may have
 * no node: `sh <script> event <type> <directives>`, naming the folder's copy
 * of the WSL hook transport's script by the same `.agents`-relative,
 * space-free token the bridge gets, since agy splits a command on whitespace
 * and keeps quotes literal. The script finds the session's own folder through
 * `KANGENTIC_WSL_HOOK_DIR`, which every spawn sets.
 * agy passes the payload on stdin, which the script's `event` mode reads.
 * Directives are single tokens already (`directive-builders.ts`).
 */
export function wslAgentsHookCommand(scriptToken: string, eventType: string, ...directives: string[]): string {
  return ['sh', scriptToken, 'event', eventType, ...directives].join(' ');
}

/**
 * Copy the deployed event-bridge script into `<cwd>/.kangentic/` so the hook
 * command can reference it space-free relative to `.agents/`. Checked on every
 * spawn and re-copied when it differs, so an app upgrade can never leave a
 * stale bridge behind (the external-scripts-parity lesson). Returns the
 * `.agents`-relative token, or
 * null when the copy or relativization failed.
 */
export function deployWorkspaceBridgeCopy(cwd: string): string | null {
  try {
    return spaceFreeAgentsToken(cwd, copyEventBridgeInto(cwd, AGY_BRIDGE_COPY_NAME));
  } catch (error) {
    console.error('[antigravity] Failed to deploy workspace event-bridge copy', error);
    return null;
  }
}

/**
 * Drop the individual handlers whose command carries the Kangentic
 * fingerprint, preserving the entry's other handlers. PER-HANDLER
 * granularity is load-bearing: a user's named hook that happens to mix
 * their own handler with a stale/renamed Kangentic command (e.g. a copied
 * bridge invocation) must lose only the Kangentic handler, never the whole
 * entry - entry-level filtering silently destroyed the user's own handlers
 * alongside it. Returns null when nothing user-owned survives (the entry
 * was 100% ours, however it was named).
 */
function stripKangenticHandlers(entry: AntigravityNamedHook): AntigravityNamedHook | null {
  const keepHandler = (handler: AntigravityHookHandler): boolean =>
    !isKangenticHookCommand(handler.command);
  const filterGroups = (groups: AntigravityHookGroup[] | undefined): AntigravityHookGroup[] | undefined => {
    if (!groups) return undefined;
    return groups
      .map((group) => ({ ...group, hooks: (group.hooks ?? []).filter(keepHandler) }))
      .filter((group) => group.hooks.length > 0);
  };
  const filterHandlers = (handlers: AntigravityHookHandler[] | undefined): AntigravityHookHandler[] | undefined =>
    handlers ? handlers.filter(keepHandler) : undefined;

  const survivor: AntigravityNamedHook = {
    ...entry,
    SessionStart: filterHandlers(entry.SessionStart),
    PreToolUse: filterGroups(entry.PreToolUse),
    PostToolUse: filterGroups(entry.PostToolUse),
    PreInvocation: filterHandlers(entry.PreInvocation),
    PostInvocation: filterHandlers(entry.PostInvocation),
    Stop: filterHandlers(entry.Stop),
  };

  const survivingHandlerCount =
    (survivor.SessionStart ?? []).length
    + (survivor.PreToolUse ?? []).reduce((count, group) => count + group.hooks.length, 0)
    + (survivor.PostToolUse ?? []).reduce((count, group) => count + group.hooks.length, 0)
    + (survivor.PreInvocation ?? []).length
    + (survivor.PostInvocation ?? []).length
    + (survivor.Stop ?? []).length;
  const originalHandlerCount =
    (entry.SessionStart ?? []).length
    + (entry.PreToolUse ?? []).reduce((count, group) => count + (group.hooks ?? []).length, 0)
    + (entry.PostToolUse ?? []).reduce((count, group) => count + (group.hooks ?? []).length, 0)
    + (entry.PreInvocation ?? []).length
    + (entry.PostInvocation ?? []).length
    + (entry.Stop ?? []).length;

  // A handler-less entry (nothing to fingerprint) is the user's to keep,
  // untouched; an entry whose every handler was ours is dropped whole.
  if (originalHandlerCount === 0) return entry;
  return survivingHandlerCount > 0 ? survivor : null;
}

/**
 * Drop Kangentic-owned hooks, keeping user-defined ones. An entry named with
 * the reserved `kangentic-` prefix is dropped whole; everywhere else the
 * shared command fingerprint (`isKangenticHookCommand`) sweeps
 * renamed-but-ours handlers PER HANDLER, so a mixed user entry keeps its own
 * handlers (see stripKangenticHandlers).
 */
export function filterOurHooks(root: AntigravityHooksFile): AntigravityHooksFile {
  const kept: AntigravityHooksFile = {};
  for (const [name, entry] of Object.entries(root)) {
    if (name.startsWith('kangentic-')) continue;
    const survivor = stripKangenticHandlers(entry);
    if (survivor) kept[name] = survivor;
  }
  return kept;
}

/**
 * The primary-argument keys a tool event's detail is read from, under
 * `toolCall.args`. `Path` is `read_file`'s file on 1.5.13 (measured: its
 * PreToolUse carried `{"Path": ..., "StartLine": 1}`), and without it a read
 * showed no file. `ToolName` and `ServerName` are `call_mcp_tool`'s, the one
 * tool agy calls every MCP tool through (measured on 1.5.28).
 */
const TOOL_DETAIL_ARGS = ['TargetFile', 'CommandLine', 'DirectoryPath', 'AbsolutePath', 'Path', 'Query', 'ToolName', 'ServerName'];

/**
 * Build the merged hooks.json content: user hooks preserved, one fresh
 * Kangentic named hook injected. `bridgeToken` is the `.agents`-relative
 * space-free token the command builder produced, and `eventsToken` is
 * `env:KANGENTIC_EVENTS_PATH` on this computer, so the entry is the same for
 * every session in the folder: agy re-reads the file on every event (measured
 * on 1.5.19), and an entry naming one session's file took over the hooks of
 * any other agy running there.
 *
 * Event mapping (agy's six hook events, https://antigravity.google/docs/hooks).
 * Measured on 1.5.13 from a board start with a 2.4k-character opening prompt
 * (2026-11-20, payloads in `tests/fixtures/antigravity-hooks/agy-1.5.13-*`):
 * all six fire, and every payload carries `conversationId` as its second key,
 * after `artifactDirectoryPath`, and `lastUserInput`, the whole latest prompt,
 * after it. So the bridge's 2048-character cut lands in the prompt and the id
 * survives it, read by `fromHook`'s fallback scan.
 * - SessionStart -> `session_start`. Fired within a second of the spawn, before
 *   the first PreInvocation. The bridge captures a session_start payload as
 *   `hookContext` on its own, and the id was on the row from it. A
 *   `--conversation` resume fires none (measured on 1.5.13: a suspended task
 *   moved back started with no SessionStart, and its first hook was the next
 *   turn's PreInvocation), which is why PreInvocation keeps its capture.
 * - PreInvocation -> `prompt`. The turn-initiating signal (ModelStart is NOT
 *   in TURN_INITIATING_EVENTS), fired before every model call. Also carries
 *   `captureHookContextFields(['conversationId'])` so `runtime.sessionId.fromHook`
 *   can read the id from a resumed conversation's payload. The id alone: every
 *   payload carries the whole latest prompt as `lastUserInput` (CHANGELOG
 *   1.4.7), and the full capture wrote about 2 KB of it to the events file per
 *   turn, cut mid-JSON at the bridge's 2048-character cap.
 * - PreToolUse -> `tool_start` for every tool (matcher `*`), with the same
 *   name and detail directives as PostToolUse. The hooks reference makes
 *   `decision` REQUIRED and agy treats a response without one as a DENY
 *   (observed on 1.1.13: `{}` put the model in a tool-denied retry loop), so
 *   the entry carries `replyJson({ decision: 'allow' })`, which the bridge
 *   writes to stdout before anything else. `allow` "proceed[s], deferring to
 *   the next hook or default policy" (hooks reference), and on 1.3.4 the
 *   question and command dialogs still showed under it. The cost: a handler
 *   that fails before it answers now denies whatever tool it fired for. With
 *   no `node` on PATH every handler fails that way and the agent cannot run a
 *   tool, so the entry is left out there (`mcpRelayState`). Such a session runs
 *   with no tool starts and no question waits. For `ask_question` alone the
 *   same entry appends a question wait (`appendPermissionWaitForTool`), since
 *   that dialog always waits on the user (#452). Approvals are not read here.
 *   agy's policy decides whether a tool asks, so a PreToolUse cannot tell an
 *   approval from a tool that just runs; the status line's
 *   `tool_confirmation_pending` reports them
 *   (`AntigravityStatusParser.parseStatusEvents`), and attributes the wait to
 *   the newest tool these entries started. Each tool call now starts the
 *   bridge, which agy waits on for the reply before the tool runs. Not wired
 *   for a WSL agy, whose hook transport carries no reply.
 * - PostToolUse -> `tool_end`, with the tool name at `toolCall.name` and the
 *   primary argument under `toolCall.args` (path-addressed directives). It and
 *   PreToolUse carry the call's own id at `toolCall.id`, the same on both and
 *   unique in the session (1.5.28), so an end closes its own start.
 * - Stop -> `idle`. Fires when the execution loop terminates (payload carries
 *   `fullyIdle` and `terminationReason`), the authoritative turn-end. A turn
 *   the user interrupted with Esc during a tool fired none on 1.5.13.
 *   `fullyIdle: false` means a command is still running in the background, so
 *   the task stays working (`appendBackgroundHold`). Measured on 1.5.28: when
 *   the command ends agy wakes itself, answers, and fires a Stop that reads
 *   true. A dev server does not hold: the model starts one as a daemon
 *   (`IsDaemon: true`), and Stop reads true at once. Nothing fires when the
 *   user kills a command from `/tasks`, so the hold also has a time limit.
 * - SessionStart, PreInvocation and Stop fire for a subagent's own loop too
 *   (measured on 1.5.28), with a `conversationId` other than the
 *   `rootConversationId`, so those three drop it (`dropWhenFieldsDiffer`). Its
 *   Stop would end the task's turn while the main agent waits for it. The two
 *   ids are the same on a resume and after `/fork`, which starts a root of its own.
 * - PostInvocation is skipped as pure noise (fires with PreInvocation's
 *   cadence, carries nothing Stop/Prompt do not).
 *
 * `eventCommand`, for an agy installed in a WSL distro, builds each command in
 * place of `node <bridge> <events>` with the same event types and directives
 * (`wslAgentsHookCommand`).
 */
export function buildHooks(
  bridgeToken: string,
  eventsToken: string,
  existingRoot: AntigravityHooksFile,
  eventCommand?: (eventType: string, ...directives: string[]) => string,
): AntigravityHooksFile {
  const bridge = (eventType: string, ...directives: string[]): string => (eventCommand
    ? eventCommand(eventType, ...directives)
    : ['node', bridgeToken, eventsToken, eventType, ...directives].join(' '));

  // A PreToolUse handler must answer `allow` on stdout, or agy denies the
  // tool. The WSL hook transport carries no reply, and a machine with no node
  // cannot run the bridge, so neither gets the entry. Those sessions record no
  // tool starts and raise no question wait. A lookup that has not answered
  // counts as no node: left out wrongly, the entry costs one session its tool
  // starts, and put in wrongly it denies every tool.
  const nodeMissing = !eventCommand && mcpRelayState(null) !== 'yes';
  if (nodeMissing) {
    console.warn('[antigravity] No node found; skipping the PreToolUse hook, which would deny every tool');
  }
  const ownConversationOnly = dropWhenFieldsDiffer('conversationId', 'rootConversationId');
  const toolIdentity = [
    extractToolPath(['toolCall', 'name']),
    extractDetailPath(['toolCall', 'args'], TOOL_DETAIL_ARGS),
    extractToolId(['id'], { nested: 'toolCall' }),
  ];
  const toolStart: AntigravityHookGroup[] | undefined = eventCommand || nodeMissing
    ? undefined
    : [
      {
        matcher: '*',
        hooks: [
          {
            type: 'command',
            command: bridge(
              EventType.ToolStart,
              ...toolIdentity,
              appendPermissionWaitForTool({ toolPath: ['toolCall', 'name'], tool: AGY_QUESTION_TOOL, waitKind: 'question' }),
              replyJson({ decision: 'allow' }),
            ),
            timeout: 10,
          },
        ],
      },
    ];

  return {
    ...filterOurHooks(existingRoot),
    [KANGENTIC_HOOK_NAME]: {
      SessionStart: [
        {
          type: 'command',
          command: bridge(EventType.SessionStart, ownConversationOnly),
          timeout: 10,
        },
      ],
      ...(toolStart ? { PreToolUse: toolStart } : {}),
      PreInvocation: [
        {
          type: 'command',
          command: bridge(EventType.Prompt, captureHookContextFields(['conversationId']), ownConversationOnly),
          timeout: 10,
        },
      ],
      PostToolUse: [
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              command: bridge(EventType.ToolEnd, ...toolIdentity),
              timeout: 10,
            },
          ],
        },
      ],
      Stop: [
        {
          type: 'command',
          command: bridge(
            EventType.Idle,
            ownConversationOnly,
            appendBackgroundHold({ path: ['fullyIdle'], expiresAfterMs: AGY_BACKGROUND_HOLD_LIMIT_MS }),
          ),
          timeout: 10,
        },
      ],
    },
  };
}

/** Path to a workspace's Antigravity hooks file. */
export function antigravityHooksPath(directory: string): string {
  return path.join(directory, '.agents', 'hooks.json');
}

/** What `readAgyHookLoadEvidence` is asked about. */
export interface AgyHookLoadQuestion {
  cwd: string;
  eventsOutputPath: string | null;
  /** `wsl` names the WSL hook script in place of the events file; `ssh` keeps its files on the host. */
  cliTargetKind: StoredCliTarget['kind'] | null;
  /** `outcome` once the session may have ended: its teardown, or a later spawn in the folder, can rewrite the file by then. */
  phase: SessionIdHookLoadPhase;
}

/**
 * Whether Kangentic's hooks reached agy in this session (`hook_load`), for a session whose id the
 * capture window did not see (Sentry DESKTOP-4J: agy 1.5.19 sent no hook line for a whole run, with
 * node on PATH, so the report could not tell a hook agy never ran from one Kangentic never wrote).
 *
 * - `events`: the session's events file holds a line.
 * - `setup`: `<cwd>/.agents/hooks.json` holds a Kangentic entry that reaches this session's events
 *   file, through `env:KANGENTIC_EVENTS_PATH` or by its own path, and no line came. agy had what it
 *   needed and ran nothing, or ran it and nothing reached the bridge.
 * - `none`: the folder holds no Kangentic entry at the window, so no wiring was written (a bridge
 *   copy with no space-free token skips it).
 * - `replaced`: the Kangentic entry names another session's events file by path. An earlier build
 *   wrote the folder's one entry per spawn that way, so a later agy in the same folder took the hooks
 *   of an earlier one, and agy re-reads the file on every event (measured on 1.5.19).
 * - `unknown`: a host's files, a WSL session (its entry names a script, not an events file), a session
 *   folder that is gone, a file that does not parse, or the outcome's read: by then teardown
 *   (`removeHooks`) or a sibling may have rewritten the file, so only a line in the events file counts,
 *   and the window's answer stands.
 */
export async function readAgyHookLoadEvidence(question: AgyHookLoadQuestion): Promise<SessionIdHookLoadEvidence> {
  if (question.cliTargetKind === 'ssh' || !question.eventsOutputPath) return 'unknown';
  const eventsPath = question.eventsOutputPath;
  let eventsText: string | null;
  try {
    eventsText = await fs.promises.readFile(eventsPath, 'utf-8');
  } catch (error) {
    // report-ok: a missing events file is the fixed answer that no line came; any other read failure is `unknown`.
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return 'unknown';
    eventsText = null;
  }
  if (eventsText !== null && eventsText.trim().length > 0) return 'events';
  if (!(await folderExists(path.dirname(eventsPath)))) return 'unknown';
  if (question.cliTargetKind === 'wsl' || question.phase === 'outcome') return 'unknown';
  let hooksText: string;
  try {
    hooksText = await fs.promises.readFile(antigravityHooksPath(question.cwd), 'utf-8');
  } catch (error) {
    // report-ok: no hooks file at the window means Kangentic wrote none; any other read failure is `unknown`.
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'none' : 'unknown';
  }
  let root: unknown;
  try {
    root = JSON.parse(hooksText);
  } catch {
    // report-ok: a hooks file that does not parse says nothing about which session it serves.
    return 'unknown';
  }
  if (!root || typeof root !== 'object' || Array.isArray(root)) return 'unknown';
  const entry = (root as AntigravityHooksFile)[KANGENTIC_HOOK_NAME];
  if (!entry) return 'none';
  const commandTokens = kangenticHandlerCommands(entry).map((command) => command.split(/\s+/));
  // The entry every local spawn writes names the events file through the hook's environment,
  // so it is this session's wiring whichever session wrote it.
  if (commandTokens.some((tokens) => tokens.includes(EVENTS_PATH_FROM_ENVIRONMENT))) return 'setup';
  // An entry from a build that named the file by path: this session's, or another's.
  const eventsToken = spaceFreeAgentsToken(question.cwd, eventsPath);
  return eventsToken !== null && commandTokens.some((tokens) => tokens.includes(eventsToken)) ? 'setup' : 'replaced';
}

/** Every handler command in a named hook, grouped or flat. */
function kangenticHandlerCommands(entry: AntigravityNamedHook): string[] {
  const flat = [entry.SessionStart, entry.PreInvocation, entry.PostInvocation, entry.Stop]
    .flatMap((handlers) => handlers ?? []);
  const grouped = [entry.PreToolUse, entry.PostToolUse]
    .flatMap((groups) => groups ?? [])
    .flatMap((group) => group.hooks ?? []);
  return [...flat, ...grouped].map((handler) => handler.command).filter((command): command is string => typeof command === 'string');
}

async function folderExists(folder: string): Promise<boolean> {
  try {
    return (await fs.promises.stat(folder)).isDirectory();
  } catch {
    // report-ok: a folder that cannot be read is answered as gone, which the caller reads as `unknown`.
    return false;
  }
}

/**
 * Remove Kangentic's named hook from `<directory>/.agents/hooks.json`
 * (deleting the file, and the `.agents` dir when it becomes empty, via
 * safelyUpdateSettingsFile's empty-object contract), and delete the
 * Kangentic MCP plugin directory the command builder wrote. Preserves all
 * user hooks and plugins. The workspace bridge copy under `.kangentic/` is
 * left in place - it is inert without hooks.json referencing it, lives in a
 * gitignored runtime dir, and the next spawn refreshes it anyway.
 */
export function removeHooks(directory: string): void {
  safelyUpdateSettingsFile(antigravityHooksPath(directory), (parsed) => {
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const root = parsed as AntigravityHooksFile;
    const kept = filterOurHooks(root);
    if (Object.keys(kept).length === Object.keys(root).length) return null;
    return kept;
  }, 'antigravity-removeHooks');

  const pluginDir = path.join(directory, '.agents', 'plugins', 'kangentic');
  try {
    fs.rmSync(pluginDir, { recursive: true, force: true });
    // Best-effort: fold up now-empty parents so a clean exit leaves no husk.
    try { fs.rmdirSync(path.join(directory, '.agents', 'plugins')); } catch { /* not empty */ }
    try { fs.rmdirSync(path.join(directory, '.agents')); } catch { /* not empty */ }
  } catch (error) {
    console.error('[antigravity] Failed to remove MCP plugin dir', error);
  }
}
