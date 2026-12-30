import type { AnswerStreamEvent } from './shared/cli-answer';
import type { ArtifactPublishing } from './shared/artifact-publishing';
import type { CliPlace, CliTarget, SshCliPlace } from './shared/cli-target';
import type { RemoteFileDeclaration } from './shared/remote-files';
import type { BackgroundCommandSupport } from '../../shared/agent/background-command-spec';
import type { AgentAccountSupport } from '../accounts/account-support';
import type { ResolvedAccount } from '../accounts/account-service';
import type {
  AgentCallUsage,
  ConversationGoneAnswer,
  ResumeTranscriptFacts,
  SessionRecord,
  AgentPermissionEntry,
  PermissionMode,
  AdapterRuntimeStrategy,
  SessionContext,
  SessionAttachment,
  SessionUsagePatch,
  AgentLiveTelemetryUnsupported,
  SubmissionContextType,
  SubmissionVerifier,
  AgentCapabilities,
  TranscriptEntry,
  TranscriptTurnUsage,
  TranscriptUsage,
  TranscriptToolCounts,
  AgentRemoteExecutionInfo,
  AgentExecutionServer,
  ResolvedExecutionTarget,
  RemoteServerStatus,
  AgentLaunchOptionInfo,
  AnswerCapabilities,
  ExitSequenceStep,
  TranscriptHistoryPage,
  TranscriptPageDirection,
  TranscriptPageUnavailableReason,
  StoredCliTarget,
  SessionIdCreation,
  AgentStartupScreen,
  StartupScreenFacts,
  RendererChoiceSource,
  SpawnFolderTrust,
  SpawnPluginMajor,
  SpawnHookTrust,
} from '../../shared/types';
import type { UserSetupMatch } from '../../shared/error-reporting/user-configuration-error';

/**
 * Result of `AgentAdapter.parseTranscript`. `entries` is the parsed
 * conversation (empty when no history was found or it could not be parsed);
 * `sourcePath` is the located native file or database, or null, for the
 * response header.
 */
export interface ParsedTranscript {
  entries: TranscriptEntry[];
  sourcePath: string | null;
  /** The whole conversation's size in the unit of `TranscriptEntry.origin.position`,
   *  for an adapter whose unit is not the source file's bytes. Omitted, the
   *  file's size is used. */
  totalPosition?: number;
}

/**
 * Result of `AgentAdapter.parseTranscriptWindow`: one bounded slice of a
 * transcript, plus where the next slice starts.
 *
 * `nextByteOffset` is opaque to the caller and must be passed back verbatim -
 * it is not simply `startByte + text.length`, because a window ends on a record
 * boundary rather than wherever the byte budget happened to land. The walk is
 * finished when `nextByteOffset >= totalBytes` (or stops advancing).
 */
export interface ParsedTranscriptWindow {
  entries: TranscriptEntry[];
  sourcePath: string | null;
  nextByteOffset: number;
  totalBytes: number;
  /** The byte the window's first whole line starts at (0, or a byte just after a newline). */
  firstByteOffset: number;
  /** One past the window's last whole line. Equals `firstByteOffset` when it held none. */
  endByte: number;
}

/**
 * A request for one page of a conversation's history (`readTranscriptPage`).
 * `maxBytes` bounds the page's span in the adapter's position unit; the
 * worker passes `HISTORY_PAGE_BYTES` for a page and less for a timeline probe.
 */
export interface TranscriptPageReadRequest {
  direction: TranscriptPageDirection;
  cursor?: string;
  position?: number;
  untilPosition?: number;
  maxBytes: number;
  sourceToken?: string;
  /** A timeline probe, which reads only its entries' `ts` and `origin.position`
   *  and the page's `sourceToken` and positions. An adapter may skip work only
   *  uuids need (a JSONL line count), so a probe's uuids and cursors' line
   *  counts may not match the tail's. */
  probe?: boolean;
}

export type TranscriptPageReadResult =
  | { status: 'ok'; page: Omit<TranscriptHistoryPage, 'conversationId'> }
  /** The source was rewritten or shrank since the caller's cursors were made. */
  | { status: 'reset' }
  | { status: 'unavailable'; reason: TranscriptPageUnavailableReason };

/**
 * One subagent turn's token usage, already folded to exactly one entry per API
 * message by the adapter. Agent-agnostic: the indexer writes these to the
 * turn-usage ledger without knowing where they came from or how the agent
 * spells a subagent.
 */
export interface SubagentUsageTurn {
  /** Stable, collision-free ledger key. Must be reproducible across re-walks of
   *  an appended transcript and disjoint from main-thread turn uuids. */
  turnUuid: string;
  /** Identifies the subagent within its session. Non-null by construction: this
   *  is the discriminator that marks the ledger row as not-main-thread. */
  subagentId: string;
  /** The subagent's declared type, or null when the agent recorded none. */
  agentType: string | null;
  spawnDepth: number | null;
  /** Tool-use id of the call that spawned this subagent. Resolves to the emitting
   *  turn through `turn_spawn_links` (see `SubagentSpawnLink`): a main-thread turn
   *  at depth 1, another subagent's turn deeper. Null when the agent recorded none. */
  parentToolUseId: string | null;
  /** Epoch ms, or null when the agent reported no timestamp. */
  ts: number | null;
  model: string | null;
  usage: TranscriptTurnUsage;
}

/**
 * One subagent-spawning tool call, mapping that call's id to the turn that
 * emitted it. This is the other half of `SubagentUsageTurn.parentToolUseId`,
 * which on its own names a tool-use id no row is keyed by.
 *
 * Collected INDEPENDENTLY of the usage fold, deliberately. Both parsers drop
 * turns before they reach the ledger (the main path skips an entry with no
 * `usage`, the subagent path skips a message group whose counts are all zero),
 * and a link lost to either filter is lost for good: a re-walk reproduces the
 * same drop, so that subtree is permanently unattributable. A link is therefore
 * emitted whether or not its turn produced a ledger row.
 */
export interface SubagentSpawnLink {
  /** The spawning call's tool-use id, as it appears in a child's
   *  `parentToolUseId`. Unique per call; the ledger's PK dedups a re-walk. */
  toolUseId: string;
  /** The turn that emitted the call, in the same key space as
   *  `conversation_turn_usage.turn_uuid`. */
  turnUuid: string;
}

/**
 * Cheap staleness signature for a session's subagent transcripts, computed
 * without parsing them. A subagent's bytes go to its own file, so the MAIN
 * transcript's mtime and size do not move while a subagent runs: the subagent
 * side needs its own signature or a fan-out's turns are never seen as stale.
 *
 * Shaped around a per-SESSION directory. Claude has one, and so does Gemini
 * CLI (0.66.0 nests a subagent's chat under its parent's id,
 * `chats/<parent id>/<subagent id>.jsonl`). Codex does not: it writes each
 * thread's rollout into a date directory shared with every other session.
 * Signing that folder would invalidate on any unrelated session's change, so
 * Codex's adapter signs only the rollouts whose first line names the session
 * (`codex/subagent-usage.ts`), and the three fields hold for it unchanged.
 */
export interface SubagentTranscriptSignature {
  fileCount: number;
  totalSize: number;
  maxMtimeMs: number;
}

/** `AgentAdapter.hungTurn`: when a busy turn has hung, and the keys that end it. */
export interface HungTurnSpec {
  /** Longer than the agent was measured to go without a write in a healthy turn. */
  quietLimitMs: number;
  /** The CLI's own interrupt of a busy turn. */
  interruptKeys: string;
}

/**
 * Result of `AgentAdapter.parseSubagentUsage`.
 *
 * `directoryPresent: false` means the agent has no subagent transcripts for this
 * session (pruned, or it never fanned out) and is recorded as a coverage gap, so
 * a missing history is never mistaken for a quiet period. `complete: false`
 * means at least one transcript could not be read through to the end; the turns
 * returned are still valid and idempotent, but the caller must not mark the
 * session indexed or it will never retry.
 */
export interface ParsedSubagentUsage {
  directoryPresent: boolean;
  complete: boolean;
  sourcePath: string;
  turns: SubagentUsageTurn[];
  /** Spawning calls made BY these subagents, which is what lets a nested subagent
   *  resolve to the subagent that spawned it rather than only to a depth number.
   *  Empty when the agent has no nesting or recorded no spawn calls. */
  spawnLinks: SubagentSpawnLink[];
}

/**
 * Description of a column-level settings change (model and/or effort)
 * passed to `AgentAdapter.getInjectionSequence` so the adapter can produce
 * the correct CLI-specific writes to apply the change to a live session.
 *
 * `*Changed` fields exist separately from the values because some adapters
 * may want to clear-then-set vs. only-set vs. ignore unchanged fields.
 * `null` values mean the destination column does not override that setting
 * (i.e. inherit / keep current).
 */
export interface SettingsChangeSpec {
  model: string | null;
  modelChanged: boolean;
  effort: string | null;
  effortChanged: boolean;
}


/** CLI detection result returned by all agent detectors. */
export interface AgentInfo {
  found: boolean;
  path: string | null;
  version: string | null;
  /** Set when `path` runs the CLI inside a WSL distro (see `cli-target.ts`). */
  cliTarget?: StoredCliTarget;
  /** The error a configured path's version probe hit, word for word. */
  detectionError?: string;
  /** The configured path is a WSL path and this agent does not run from WSL. */
  unsupportedTarget?: boolean;
  /**
   * Set when at least one version probe was answered from what the file said on
   * an earlier launch (`DetectOptions.allowRemembered`). Such a result is for
   * display only: it never fills the cache a spawn or a command builder reads.
   */
  remembered?: true;
}

/** How a detection may be answered. */
export interface DetectOptions {
  /**
   * Let a version probe be answered from what the same, unchanged file said the
   * last time it was asked (`agent-probe-store.ts`), with no process started.
   * Only for showing the agent list and the account cards. A caller that starts
   * the CLI, or builds a command for it, never passes this: a version manager's
   * shim keeps its identity across an upgrade, so a remembered version can be
   * the old one.
   */
  allowRemembered?: boolean;
}

/** Options for building a CLI command to spawn an agent. */
export interface CommandOptions {
  cliPath: string;
  taskId: string;
  prompt?: string;
  cwd: string;
  permissionMode: PermissionMode;
  projectRoot?: string; // main repo root (for worktree settings resolution)
  sessionId?: string;
  resume?: boolean; // true = --resume (existing session), false = --session-id (new session)
  nonInteractive?: boolean;
  statusOutputPath?: string; // path where the status bridge writes JSON
  eventsOutputPath?: string; // path where the event bridge appends JSONL
  /**
   * Carry the submitted prompt's text in the Prompt event's `detail`. Set only
   * by a Command Terminal start, whose namer (`command-terminal-namer.ts`)
   * names the terminal from its first prompt. A task spawn never sets it, so
   * task sessions' events keep no prompt text. An adapter whose prompt hook
   * payload carries no text ignores it.
   */
  capturePromptText?: boolean;
  /**
   * Target shell name. Controls quoting style (single vs double quotes). The
   * spawn chokepoints also use it to swap a `.cmd` / `.bat` head for the
   * sibling shim that shell can run before the builder sees `agentPath`
   * (src/main/agent/shared/shim-launch.ts); builders never inspect the
   * extension.
   */
  shell?: string;
  mcpServerEnabled?: boolean; // whether to enable Kangentic MCP server (delivery is adapter-specific: --mcp-config flag, settings file, or env var)
  /** In-process MCP HTTP server URL for this project. Required when mcpServerEnabled is true. */
  mcpServerUrl?: string;
  /** Per-launch MCP server token. Sent as the X-Kangentic-Token header. */
  mcpServerToken?: string;
  /**
   * The Agent Browser switch (`AppConfig.browserAutomation.enabled`, resolved)
   * when the command is built. While on, the Agent Browser is the only browser
   * an agent drives: an adapter that takes system prompt text gets the browser
   * policy (`BROWSER_POLICY_PROMPT`). Every file that calls `buildCommand`
   * sets it (`spawn-entry-point-parity.test.ts`).
   */
  browserAutomationEnabled?: boolean;
  /** Adapter-specific model identifier (e.g. Claude `--model opus`). Empty/undefined leaves the agent default in place. */
  model?: string;
  /** Adapter-specific effort/reasoning level (e.g. Claude `--effort xhigh`). Empty/undefined leaves the agent default in place. */
  effort?: string;
  /**
   * Fully-defaulted launch-option values for THIS agent, keyed by
   * `AgentLaunchOptionInfo.id`. Populated by the spawn chokepoints via
   * `resolveLaunchOptions`. Undefined for adapters that declare no launch options.
   */
  launchOptions?: Record<string, boolean>;
  /**
   * The session's `KANGENTIC_TASK_ID` value (src/main/pty/process-tag/). Every
   * session's PTY already carries it in its env, and every process the agent
   * starts inherits it, which is how a terminal transition (or a Command
   * Terminal's end) finds what the agent left running. Set by the two task
   * spawn chokepoints and by `startCommandTerminal`, with the terminal's own
   * made-up task id. An adapter whose CLI can strip inherited variables from the
   * shells it starts (Codex's `shell_environment_policy`) re-injects it here.
   */
  taskProcessTag?: string;
  /**
   * Kangentic's id for the session this command is built for: the `id` the
   * caller then hands to `sessionManager.spawn`. Not the agent's own session id
   * (`sessionId`). An adapter that writes a file every session in a folder
   * shares holds it under this id (`SharedFolderHolds`), and the session layer
   * releases it with `removeHooks(directory, ptySessionId)`. Set by all four
   * build sites; without it the build takes no hold, which is why there is no
   * taskId fallback (a task's sessions overlap, see `SharedFolderHolds`).
   */
  ptySessionId?: string;
  /**
   * Launch with the bypass permission mode available but not on, so a plan
   * Kangentic approves can continue in it. Set only for a plan-mode spawn whose
   * approved plan continues in bypassPermissions (`planApprovalModeForSpawn`):
   * an approval's mode switch cannot reach bypass otherwise. Adapters without
   * such a launch option ignore it.
   */
  bypassAvailable?: boolean;
  /**
   * Resume without stating a permission mode, so the CLI starts the session in
   * the mode its conversation was last in (the user may have switched it). Set
   * only on a resume, and only for an adapter that declares
   * `restoresPermissionModeOnResume` (`keepsSessionPermissionMode`). Any other
   * adapter ignores it and states `permissionMode` as usual.
   */
  keepSessionPermissionMode?: boolean;
  /**
   * Launch with no tool that edits a file or runs a shell command, and with
   * Kangentic's MCP server as the only one. Set only for a workflow's own agent,
   * and only on an adapter that declares `supportsReadOnlyLaunch`.
   */
  readOnly?: boolean;
  /**
   * More directories the agent may read, beyond its `cwd`: other projects'
   * checkouts, for a workflow agent planning tasks on their boards. Set only on
   * an adapter that declares `supportsReadableDirectories`.
   */
  readableDirectories?: readonly string[];
  /**
   * Text added to the CLI's system prompt, joined with the browser policy into its one flag
   * (`appendedSystemPrompt`). Set only for a Design agent, and only on an adapter that declares
   * `takesSystemPrompt`; any other is told in its first message (`design-agent-prompt.ts`).
   */
  systemPrompt?: string;
  /**
   * The only folders the agent's file tools may write in, the machine's temp folder aside
   * (`design-edit-hook.ts`), the one it draws in first. Set only for a Design agent. Claude and
   * Droid hold it with a hook; any other adapter ignores it.
   */
  editFolders?: readonly string[];
  /**
   * Start with no warning screen for a bypass permission mode the agent was given. Set only for
   * a Design agent, whose permission Kangentic picks for it (`DESIGN_AGENT_DEFAULT_PERMISSION`),
   * and only while that mode is bypass. A start stopped at that screen runs no hook and never
   * reaches the input box (Sentry DESKTOP-2J). Claude writes it into its session settings; any
   * other adapter ignores it.
   */
  skipBypassWarning?: boolean;
  /**
   * Present only when this project's execution mode for this agent is
   * 'remote' (resolved by the spawn chokepoint from `agent.executionServers`
   * + `agent.execution`). Adapters that declare `remoteExecution` read this
   * instead of spawning the CLI locally; `cwd` still holds a locally-valid
   * path for node-pty; the actual working directory the agent runs in is
   * `executionTarget.workingDirectory`, which lives on the remote server.
   */
  executionTarget?: ResolvedExecutionTarget;
  /**
   * Where the CLI runs when it is not this machine: a WSL distro, with that
   * distro's facts. Resolved once per spawn from the detected CLI path
   * (`resolveCliTarget`), only for an adapter that declares `supportsWslCli`.
   * The builder then names the CLI by its Linux path, converts every path it
   * passes to the distro's form, and keeps the CLI's own files in the distro's
   * home (the `cli-target.ts` helpers). Null or absent: this machine, and the
   * command is exactly what it was before.
   */
  cliTarget?: CliTarget | null;
  /**
   * The agent account this session runs on (task #1057), resolved once per spawn by
   * `resolveSpawnAccount`. Its env (the CLI's home variable, or a key file's keys) reaches the PTY
   * through `buildSessionEnv`. Null or absent: the agent's own login, as before accounts.
   */
  account?: ResolvedAccount | null;
  /**
   * Text the agent is told as its session starts, with no turn of its own (task #1248): the
   * account a moved session now runs on. Only an adapter that says `deliversSessionStartContext`
   * reads it; any other leaves it unread, and its caller falls back to the prompt.
   */
  sessionStartContext?: string;
}

/** Agent-agnostic spawn options - renames `cliPath` to `agentPath`. */
export type SpawnCommandOptions = Omit<CommandOptions, 'cliPath'> & { agentPath: string };

/** What `reportsLaunchSessionId` is told about a fresh launch. */
export interface FreshLaunch {
  permissionMode: PermissionMode;
  nonInteractive?: boolean;
  /**
   * The prompt the launch's command carries, the same value `buildCommand`
   * gets: undefined with none, or with one typed in after launch. A required
   * key, so a caller cannot leave it out.
   */
  prompt: string | undefined;
}

/**
 * What an answering agent may reach beyond its prompt, and how to watch it work.
 *
 * `retrieval` hands the agent ONE tool - the conversation search Kangentic's MCP
 * server already exposes to every spawned agent - so a question the board facts
 * cannot answer is settled by the agent searching the transcripts itself, with
 * whatever query it judges right, and searching again if the first miss. The
 * alternative, retrieving passages for it before it sees the question, gave it
 * no way to recover from a bad retrieval. Absent means no tool: the agent
 * answers from the prompt alone.
 *
 * `onEvent` is how the renderer shows progress while a multi-turn answer runs.
 * Text arrives as it is written; a tool call is announced as it starts. The
 * final answer is still returned whole, so nothing structural is parsed off a
 * partial stream.
 */
export interface AnswerFromContextOptions {
  retrieval?: {
    /** The MCP server's project-scoped URL, from `mcpServerHandle.urlForProject`. */
    url: string;
    /** The per-launch token the server requires as `X-Kangentic-Token`. */
    token: string;
  };
  onEvent?: (event: AnswerStreamEvent) => void;
  /** Adapter-specific effort level, passed as the CLI's own effort flag. Only
   *  sent to an adapter declaring `answerCapabilities.effort`; absent leaves the
   *  CLI's default in place. */
  effort?: string | null;
  /**
   * A fresh directory this run owns, removed when it ends: where it writes
   * anything it passes by path (a prompt file, an MCP config with the live
   * token). The run's `cwd` is the shared answer home, so nothing per-run
   * belongs there (see `answer-run-directory.ts`). Absent for a caller that
   * has none; the adapter then makes its own.
   */
  runDirectory?: string;
  /**
   * Called with what the CLI reported the call cost: the model that answered,
   * its tokens and its cost. An adapter whose CLI reports none never calls it,
   * and the caller records null rather than an estimate. A failed call that
   * still reported usage calls it before throwing, since it was still paid for.
   */
  onUsage?: (usage: AgentCallUsage) => void;
  /**
   * The variables that put the run on one of the agent's accounts (its home variable), from
   * `resolveSpawnAccount` (task #1278). Merged over the adapter's own env by an adapter that
   * declares `accounts`; absent, the run uses the agent's own login. Never a key or token.
   */
  accountEnv?: Record<string, string>;
}

/**
 * How a one-shot title run is made. Every field is optional, so a caller with
 * none gets the CLI's own defaults.
 */
export interface SummarizeOptions {
  /** Adapter-specific model id, or absent for the CLI's default. Each adapter
   *  owns the flag, exactly as for `answerFromContext`. */
  model?: string | null;
  /** Adapter-specific effort level, already checked against what the CLI
   *  reports. Read only by an adapter whose answer run takes an effort. */
  effort?: string | null;
  /** A directory this run owns, as for `AnswerFromContextOptions.runDirectory`. */
  runDirectory?: string;
  /** As for `AnswerFromContextOptions.onUsage`. */
  onUsage?: (usage: AgentCallUsage) => void;
  /** As for `AnswerFromContextOptions.accountEnv`. */
  accountEnv?: Record<string, string>;
}

/** What an answer session is started with. It is fixed for the session's life:
 *  a different model, effort or search URL is a different session. */
export interface AnswerSessionInput {
  cliPath: string;
  /** The shared answer home the process starts in (see `answer-run-directory.ts`). */
  cwd: string;
  /** A directory the session owns for its life, for the files it passes by path. */
  runDirectory: string;
  model?: string | null;
  effort?: string | null;
  retrieval?: AnswerFromContextOptions['retrieval'];
  /** As for `AnswerFromContextOptions.accountEnv`. Part of the session key: another account is another session. */
  accountEnv?: Record<string, string>;
}

/**
 * A warm answering process: started before the question, asked turn by turn.
 *
 * Measured on a 143k-character answer prompt at Sonnet: first text 2.2 s from a
 * fresh spawn, 1.3 s from a process that was already up, and 0.8 s for a
 * follow-up in that same process, which also skips resending the task table.
 * An idle process makes no model call, so starting one early costs nothing but
 * the process.
 */
export interface AnswerSession {
  /** Resolves once the process is up; rejects if it could not start. */
  readonly ready: Promise<void>;
  /** Resolves once the process is gone (or never started). A live process
   *  holds its working directory on Windows, so that is removed after this. */
  readonly exited: Promise<void>;
  /** False once the process has exited or been disposed. */
  readonly alive: boolean;
  /** True while a turn is in flight. A session takes one turn at a time. */
  readonly busy: boolean;
  /**
   * One user turn. Resolves with the turn's answer, streaming its events to
   * `onEvent` as they arrive. Rejects on an agent error, a timeout, or the
   * process exiting mid-turn; `AnswerSessionError.beforeText` says whether any
   * text had streamed, which is when a caller may retry elsewhere unseen.
   */
  ask(prompt: string, onEvent?: (event: AnswerStreamEvent) => void): Promise<string>;
  /** Ends the process. Synchronous, so the quit path can call it. Idempotent. */
  dispose(): void;
}

/** Interface that every agent adapter must implement. */
export interface AgentAdapter {
  /** Unique identifier for this agent type (e.g. 'claude', 'codex', 'aider'). */
  readonly name: string;

  /** Human-readable product name (e.g. 'Claude Code', 'Codex CLI', 'Aider'). */
  readonly displayName: string;

  /** The session_type value stored in the sessions DB table. */
  readonly sessionType: SessionRecord['session_type'];

  /**
   * Optional: the names `labelProcess` (`src/main/pty/process-tag/process-label.ts`)
   * gives this agent's own CLI process. That is the executable's name for a
   * native install (`claude` for `claude.exe`), and the npm package's name for
   * one that runs under node behind a shim (`node (@anthropic-ai/claude-code)`
   * reads as `@anthropic-ai/claude-code`). The low-memory census counts the
   * processes an earlier session left beside a live one whose label is one of
   * these (Sentry DESKTOP-62), so an earlier agent copy is told apart from a
   * dev server it started. Only that count leaves the computer.
   *
   * Declare only a name a real install's label was seen to carry. Leave it
   * out when the program is also something else (Ollama's `ollama serve`,
   * Warp's terminal app), or when no label names the agent (Cursor's bundled
   * `node (index.js)`).
   *
   * Default (if not implemented): no names, so nothing counts as this agent.
   */
  readonly processNames?: readonly string[];

  /**
   * Whether the agent CLI accepts a caller-specified session ID on creation
   * (e.g. Claude's `--session-id <uuid>`). When true, the stored agent_session_id
   * matches the CLI's actual session ID, enabling `--resume <id>`. When false,
   * the CLI generates its own ID internally and resume is not possible via the
   * stored ID.
   */
  readonly supportsCallerSessionId: boolean;

  /**
   * How a message reaches this agent when it RESUMES a conversation: the
   * column's message, a plan continuation, a handoff pointer, held messages.
   *
   * - `'command-line'`: the resume command carries a prompt, so the message
   *   rides it (`claude --resume <id> "..."`) and nothing is typed. The builder
   *   must pass `options.prompt` on a resume.
   * - `'typed'`: the CLI takes no prompt with a resume, or does not say it does.
   *   The engine keeps the message off the command line and reports it unsent
   *   (`SpawnOutcome.unsentPrompt`), and the caller types it in once the agent
   *   is ready.
   * - `'no-resume'`: the adapter never resumes. Every start is fresh, with the
   *   message as its prompt or typed after it.
   *
   * Required, so a new adapter decides. A builder once dropped the prompt on a
   * resume while the spawn reported it sent, and the column's message was lost
   * for five agents. `tests/unit/resume-prompt-delivery-parity.test.ts` builds
   * each adapter's real resume command and holds this value to what it does.
   */
  readonly resumePromptDelivery: 'command-line' | 'typed' | 'no-resume';

  /**
   * How a FRESH session's first prompt reaches this agent.
   *
   * - `'command-line'` (the default when omitted): the launch command carries
   *   it, so the builder must pass `options.prompt` on a fresh spawn.
   * - `'typed'`: the CLI's interactive session takes no starting prompt (Kimi
   *   Code 2.x rejects a positional argument, and its `-p` runs one prompt and
   *   exits). The engine keeps the prompt off the command line and hands it
   *   back (`SpawnOutcome.typedOpening`), and the caller types it in once the
   *   agent is ready, ahead of anything else it sends, as for an agent adopted
   *   from a worktree's setup script. Startup recovery types nothing, so it
   *   opens such an agent with no recap, and a workflow's agent cannot be one
   *   (`canBeWorkflowAgent`).
   *
   * `tests/unit/resume-prompt-delivery-parity.test.ts` builds each adapter's
   * real fresh command with a marked prompt and holds this value to it.
   */
  readonly freshPromptDelivery?: 'command-line' | 'typed';

  /**
   * Whether a FRESH launch with no prompt opens the agent's interactive input,
   * where a prompt typed in (keystrokes, or a bracketed paste) is the same first
   * message the command line would have carried. True lets a task's agent start
   * while its new worktree's setup script runs, its first prompt typed in once
   * the script exits (`TransitionEngine.launchEarlyAgent`). Absent or false, the
   * agent starts only after the script, as before.
   *
   * Declare it only for a CLI whose promptless launch is that same interactive
   * session. A CLI that runs a one-shot job, or switches to another mode, when
   * no prompt is given (a `run`/`-p` print mode, a REPL with other semantics)
   * must leave it off: a prompt typed into it is not the task's first message.
   * Its input box must also be drawn in the alternate screen, and any screen
   * it shows before it (an update offer, a sign-in, an MCP server approval)
   * outside it: the spawn adopts the early agent only once its TUI has
   * entered the alternate screen (`SessionManager.awaitAltScreen`), and
   * relaunches it as before otherwise, so the user answers that screen.
   *
   * Asked per launch, with the options the command is built from, so a launch
   * that will not draw in the alternate screen at all (Claude on its classic
   * renderer) answers false and is not started early: it could never be
   * adopted, and would only cost a launch and the adoption's wait.
   */
  firstPromptMayBeTyped?(options: SpawnCommandOptions): boolean;

  /**
   * Optional: where this launch's choice of terminal renderer came from, for a
   * CLI with more than one. Asked with the options the command is built from.
   * A start that stalled sends it as its `renderer_from` tag, since a renderer
   * `firstPromptMayBeTyped` judged wrong stalls every start (Sentry DESKTOP-93).
   * Leave it out for a CLI with one renderer.
   */
  rendererChoiceSource?(options: SpawnCommandOptions): RendererChoiceSource;

  /** Supported permission modes with agent-specific labels. */
  readonly permissions: AgentPermissionEntry[];

  /** Recommended default permission mode for this agent. */
  readonly defaultPermission: PermissionMode;

  /**
   * Detect whether the agent CLI is installed and return path + version. With
   * no `options` every probe runs, which is what a spawn needs. See
   * `DetectOptions` for the one answer that may come from an earlier launch.
   */
  detect(overridePath?: string | null, options?: DetectOptions): Promise<AgentInfo>;

  /**
   * True when this adapter runs a CLI installed inside a WSL distro, configured
   * by its `\\wsl.localhost\<distro>\...` path: its command builder, trust,
   * hooks, readers and headless runs all take the `CliTarget`
   * (`shared/cli-target.ts`). Declare it only once that integration is in: a
   * WSL path on an adapter without it is reported unsupported rather than
   * half-working. Its detector config carries the same flag.
   */
  readonly supportsWslCli?: boolean;

  /**
   * The CLI's executable name on a remote host over SSH (#913), such as `claude`, which the host's
   * login shell resolves from its own PATH. Present only on an adapter whose builder, trust, hooks and
   * readers take an `ssh` place (`shared/cli-target.ts`); declare it once that integration is in, as
   * for `supportsWslCli`. A remote project that runs an agent without it fails the spawn with a
   * sentence instead of half working. The local CLI is never detected for a remote project.
   */
  readonly remoteCliName?: string;

  /**
   * The files this adapter's trust, hook and MCP code reads and edits outside the session folder, so
   * the same code works for a CLI on an SSH host (#913). Before `ensureTrust` the spawn pulls each from
   * the host into the folder that code edits, and after `buildCommand` it pushes what changed back;
   * the strip at the end of the session is pushed too. Declare every file the adapter writes or
   * merges into, home-relative or project-relative (`agent/shared/remote-files.ts`). Absent for an
   * adapter with `remoteCliName` that edits no such file. The adapter's code does not change.
   */
  remoteFiles?(): RemoteFileDeclaration;

  /** Invalidate any cached detection result (e.g. after user changes CLI path). */
  invalidateDetectionCache(): void;

  /**
   * Discover adapter-specific capabilities at runtime by probing the live CLI
   * (e.g. parsing `--help` for valid effort levels and the presence of a
   * `--model` flag). Returns nothing for adapters that do not expose any
   * discoverable knobs. The result is attached to `AgentDetectionInfo` and
   * read by the renderer to gate optional UI controls. Implementations must
   * never throw - return an empty object on parse failure so the rest of
   * detection still succeeds.
   *
   * `forceRefresh` (set when a model dropdown opens) bypasses any
   * adapter-internal capability caches - notably Claude's 12h model-list cache
   * (the `initialize` handshake, or the /model picker probe when it fails) - so a
   * newly shipped model appears without a Kangentic restart.
   * Adapters with no cache to bypass may ignore it.
   */
  discoverCapabilities?(cliPath: string, forceRefresh?: boolean): Promise<AgentCapabilities>;

  /**
   * Register who to tell when a `discoverCapabilities` answer stopped waiting
   * for a read that has since landed, so an inventory built without that read
   * is dropped and every window reloads its list. Claude's cold wait and
   * OpenCode 2's first `opencode models` read are the ones that exist. An
   * adapter holds one listener, and a later call replaces it.
   */
  onCapabilitiesChanged?(listener: () => void): void;

  /**
   * Pre-approve a working directory so the agent does not prompt for trust, and apply any other
   * pre-spawn global-config state the adapter needs for a clean start (Claude also keeps its
   * fullscreen diff panel closed here). Every spawn path calls this before `buildCommand`,
   * including the Command Terminal. Pinned by `tests/unit/spawn-entry-point-parity.test.ts`
   * (line order, every path) and `tests/unit/transient-session-spawn-ensure-trust.test.ts`
   * (the Command Terminal's runtime ordering, which a static scan cannot see).
   *
   * `place` is the spawn's CLI target when its CLI runs in a WSL distro (`CommandOptions.cliTarget`):
   * that CLI keeps its trust in the distro's home, keyed by the directory as the distro sees it.
   * Null or absent: this machine, as before. Only an adapter that declares `supportsWslCli` is ever
   * given one.
   */
  ensureTrust(workingDirectory: string, place?: CliPlace | null): Promise<void>;

  /**
   * Probe whether the agent is authenticated/logged in. Returns null
   * for agents that have no auth requirement or no cheap probe. Only
   * called by IPC after detect() returns found:true. Must never throw.
   *
   * `cliPath` is the path that detect() found for the project asking, which
   * may be the project's own CLI path rather than the one on PATH. An adapter
   * whose CLI runs in a WSL distro probes it there (`resolveCliTarget`).
   */
  probeAuth?(cliPath: string): Promise<boolean | null>;

  /**
   * Declared by adapters whose CLI can attach to an already-running server
   * the user operates, instead of always spawning a local process (e.g.
   * OpenCode's `opencode attach <url> --dir <serverPath>`). Absent for every
   * other adapter - the Agent settings tab renders no remote-mode rows
   * for an agent that omits this, per `agent-adapters-boundary.md` (no
   * agent-name branching outside this folder; the renderer gates on the
   * presence of this capability instead).
   *
   * `probeServer` replaces `probeAuth` as the reachability/auth check when a
   * project's execution mode for this agent is 'remote': it must hit the
   * server directly (e.g. a health endpoint) rather than reading local
   * on-disk credentials, and must never throw.
   */
  readonly remoteExecution?: {
    readonly info: AgentRemoteExecutionInfo;
    probeServer(server: AgentExecutionServer): Promise<RemoteServerStatus>;
    /**
     * The remote servers this adapter's spawns ran against, by the cwd each
     * spawn passed, for an adapter whose transcript reads branch on them.
     * Main's copy of the adapter learns them at spawn; the retrieval worker
     * holds its own copy of every adapter, which is handed them with each
     * index job (`adoptTargets`) so it reads a remote session's transcript
     * from the same server.
     */
    knownTargets?(): Array<[cwd: string, target: ResolvedExecutionTarget]>;
    /** Take the targets another copy of this adapter learned (`knownTargets`). */
    adoptTargets?(targets: ReadonlyArray<[cwd: string, target: ResolvedExecutionTarget]>): void;
  };

  /**
   * Optional boolean startup toggles this agent CLI exposes (e.g. Codex's "Disable ChatGPT
   * Apps", which maps to `--disable apps`). Absent for every other adapter - the Agent settings
   * tab renders no launch-option rows for an agent that omits this, per
   * `agent-adapters-boundary.md`. Values are resolved by `resolveLaunchOptions`
   * (`src/main/agent/shared/launch-options.ts`) and threaded through as
   * `CommandOptions.launchOptions`; only this adapter's command builder interprets `id` into a
   * concrete CLI flag.
   */
  readonly launchOptions?: readonly AgentLaunchOptionInfo[];

  /**
   * True when `buildCommand` honours `CommandOptions.readOnly`: the agent reads
   * files and calls Kangentic's MCP tools, and has no tool that edits a file or
   * runs a shell command. A workflow's own agent gets it where it is declared; an
   * agent without it still can be one, launched in its own default mode and asked
   * by the workflow prompt to leave files alone. Declared only once the CLI's flags
   * were measured to hold, since a CLI can let a user's own approval settings
   * outrank them.
   */
  readonly supportsReadOnlyLaunch?: boolean;

  /**
   * True when every command this adapter builds registers Kangentic's plan
   * approval hook (`plan-approval-bridge.js`, through `buildPlanApprovalCommand`
   * in `shared/plan-approval-hook.ts`) on the CLI's plan approval prompt. The
   * hook reads the session's decision file, so a plan column set to Automatic
   * approves its plans; a question the agent asks the user always waits. The
   * adapter may also register it on prompts for tools the project allows (see
   * `mayApprovePlanTool`), never on any other prompt. Absent: the Column Manager
   * disables Automatic for this agent and its plans always wait for the user.
   *
   * Declare it only when the CLI's hook can answer the plan prompt alone, with
   * the plan exit's own completion (`AgentTool.ExitPlanMode` on a ToolEnd)
   * reported only for an approved plan, measured against the real CLI.
   */
  readonly supportsPlanAutoApproval?: boolean;

  /**
   * How the CLI's own tool publishes a local artifact (#1370) as the Design agent: the tool,
   * whose link the adapter's hooks report as `SessionEvent.urls` (`extractToolUrls`), the calls
   * that upload the files Kangentic wrote, and the host's canvas format when it has one. Absent:
   * the Artifacts view shows no Publish for this agent.
   */
  readonly artifactPublishing?: ArtifactPublishing;

  /**
   * True when the CLI, resumed with no permission-mode flag, starts in the mode
   * the conversation was last in. A resume in the column the session was paused
   * in then leaves the flag off (`keepsSessionPermissionMode`), so a mode the
   * user switched to survives a pause. Absent: every resume states the column's
   * mode, as before.
   *
   * Declare it only from the CLI's own documentation or a probe of the real CLI.
   */
  readonly restoresPermissionModeOnResume?: boolean;

  /**
   * True when a resume that states a permission mode starts in that mode,
   * whatever mode the conversation was last in, in and out of plan mode alike.
   * A move whose destination is on the other side of the plan boundary from the
   * mode the session reports (`SessionEvent.planMode`) then restarts it with
   * the destination's mode (`resolveRestartReason`, reason `'plan-mode'`).
   * Absent: such a move keeps the live session, as before, since a resume that
   * restored the old mode would cut the turn and change nothing.
   *
   * Declare it only from the CLI's own documentation and a probe of the real
   * CLI's interactive resume.
   */
  readonly statedPermissionModeWinsOnResume?: boolean;

  /**
   * True when a resumed session runs the model and effort it last ran on,
   * whatever the resume asks for. A model or effort change then restarts
   * nothing (`resolveRestartReason`): the restart would cut the turn and change
   * neither, so the change waits for the task's next fresh session. Absent: a
   * change to a concrete model or effort restarts the session with it, as
   * before.
   *
   * Declare it only from a probe of the real CLI's interactive resume. It may
   * be a getter, when the answer depends on the detected CLI version.
   */
  readonly resumeKeepsSessionModel?: boolean;

  /**
   * How `buildCommand` (or `buildEnv`, or a config file it writes before spawn)
   * connects the agent to Kangentic's MCP server when `mcpServerEnabled` is on.
   * Absent: it does not, because the CLI has no MCP client or nothing wires it yet.
   *
   * - `'per-session'`: each session gets its own server URL (a flag, an env var,
   *   or a file in the session's own directory), so two sessions in one folder
   *   never see each other's URL.
   * - `'shared-folder'`: the URL is written literally into a config file in the
   *   working directory, which every session in that folder shares, so the last
   *   one to start decides the URL the others read. A session whose URL carries a
   *   caller scope (a workflow's own agent) cannot rely on it.
   *
   * May be a getter, when the answer depends on this machine (Kimi's relay needs
   * node), so read it when it is needed and keep no copy.
   *
   * Pinned against the real builders by `tests/unit/kangentic-mcp-delivery.test.ts`.
   */
  readonly kangenticMcp?: 'per-session' | 'shared-folder';

  /**
   * True when the CLI starts a session's first turn before it offers the model
   * Kangentic's tools, so a first message cannot rely on them (measured on agy
   * 1.5.28). Such an agent cannot run a workflow (`canBeWorkflowAgent`), whose
   * first turn saves its plan through them, and a handoff's opening prompt does
   * not point it at one.
   */
  readonly kangenticMcpMissesFirstTurn?: boolean;

  /**
   * True when an interactive session's own id is captured after launch, from the
   * session's own hook or terminal output, or from a folder scan
   * (`runtime.sessionId`), for an agent that does not take an id Kangentic chose
   * (`supportsCallerSessionId` false). With either one a workflow can resume its
   * agent's conversation; with neither it cannot be a workflow's agent. Declared,
   * not inferred from `runtime.sessionId`: an agent whose only capture path is a
   * headless one (Cursor's stream-json) captures nothing in a terminal.
   */
  readonly capturesInteractiveSessionId?: boolean;

  /**
   * Ask the CLI for a new conversation's id before launch, for a CLI that takes
   * no id of Kangentic's on its command line and prints none in a terminal, but
   * can create an empty conversation and name it (Cursor's `create-chat`). The
   * launch then opens that conversation, so Kangentic knows its id from the
   * start, as with a caller-chosen one. When the CLI could not create one, the
   * id is null and `outcome` says why (`failed`, `timeout`, `no_id`), which the
   * session-id report sends as a fixed tag; never throws. A workflow's agent
   * calls it on every fresh start. A task, startup recovery, and a Command
   * Terminal call it when `reportsLaunchSessionId` is not true. `not_asked` is
   * a CLI whose installed version takes no id of Kangentic's at all.
   *
   * `executionTarget` is the agent server a remote-mode spawn runs on
   * (`SpawnCommandOptions.executionTarget`), passed only for one: the
   * conversation is created there, in the server's working directory.
   *
   * `launch` is that remote spawn's mode and first prompt, passed only with
   * `executionTarget`, for a CLI whose attach command takes no prompt or agent
   * (the Kilo CLI's `attach`): the adapter starts the first turn on the server
   * itself, and the attached TUI then shows it running.
   */
  createSessionId?(
    cliPath: string,
    workingDirectory: string,
    place?: CliPlace | null,
    executionTarget?: ResolvedExecutionTarget,
    launch?: FreshLaunch,
  ): Promise<SessionIdCreation>;

  /**
   * Drop a conversation `createSessionId` made on an agent server for a spawn
   * that then stopped before its terminal started (a move aborted it, or a
   * launch step threw). For an adapter whose `createSessionId` starts the first
   * turn on the server, that turn would otherwise run on with nothing attached.
   * Fire and forget: it never throws and nothing waits on it.
   */
  abandonFreshSession?(sessionId: string, executionTarget: ResolvedExecutionTarget): void;

  /**
   * True when this launch reports its own conversation id, so a fresh start
   * must not create one first. Cursor's print path does (`stream-json` init).
   * Its session screen does not. Omitted, a fresh start that has
   * `createSessionId` creates one. The prompt is part of the question, since a
   * CLI may run a different way with none.
   */
  reportsLaunchSessionId?(launch: FreshLaunch): boolean;

  /**
   * Why a session started in `workingDirectory` would not reach Kangentic's MCP
   * server although the adapter wires it, in the agent's own words, or null when
   * it would. For a CLI that loads the wiring only under a condition Kangentic
   * does not decide for the user (Grok reads a project's MCP servers only in a
   * folder the user trusted in Grok). A workflow's agent refuses to start with
   * this reason rather than start without the tools it saves its plan with.
   * `place` is where the CLI runs when it is a WSL distro, whose own config
   * decides it.
   */
  kangenticMcpBlockedReason?(workingDirectory: string, place?: CliPlace | null): string | null;

  /**
   * True when `buildCommand` honours `CommandOptions.readableDirectories`, so a
   * read-only agent can read other projects' code without a permission prompt.
   * A workflow agent without it reads only its own project.
   */
  readonly supportsReadableDirectories?: boolean;

  /** True when `buildCommand` honours `CommandOptions.systemPrompt`. */
  readonly takesSystemPrompt?: boolean;

  /**
   * True when the agent tells Kangentic its conversation compacted: a hook, plugin or wire event
   * that becomes an `EventType.Compact` session event. Text Kangentic sent once, such as the
   * design guide (`design-guide-delivery.ts`), is sent again only after that event, so an agent
   * without it gets such text again in each new session instead.
   */
  readonly reportsCompaction?: boolean;

  /**
   * True when the agent runs the tool calls of one response in the order it sent them, each after
   * the one before it. A message to it may then ask for an edit, the save and the check in one
   * response, where an agent without this would save files still being written.
   */
  readonly runsCallsInOrder?: boolean;

  /**
   * The model a Design agent runs when Settings names none: a floating alias the CLI
   * resolves, so it follows each release. Absent, the CLI's own default runs.
   */
  readonly designModel?: string;

  /**
   * The effort a Design agent runs at when Settings names none: a level every model of the
   * CLI takes, since it is passed whatever model is chosen. Absent, the CLI's own level runs.
   */
  readonly designEffort?: string;

  /** Build the shell command string to spawn the agent. */
  buildCommand(options: SpawnCommandOptions): string;

  /**
   * Build adapter-specific environment variables to inject into the PTY
   * spawn. Returns `null` (or omits the method entirely) when the adapter
   * needs no env injection. Used by adapters whose CLI has no flag-based
   * MCP wiring and must deliver the Kangentic MCP server config via env
   * (e.g. OpenCode's `OPENCODE_CONFIG_CONTENT`), or whose native
   * permission/autonomy control is an env var rather than a flag (e.g.
   * Goose's `GOOSE_MODE`), or whose renderer or startup prompt is set by one
   * (Claude's `CLAUDE_CODE_NO_FLICKER` and
   * `CLAUDE_CODE_DISABLE_ACCOUNT_DIALOG`). Adapters that wire MCP via a CLI flag (Claude
   * `--mcp-config`) or settings file (Codex hooks), and whose permission
   * modes map to CLI flags, need it for nothing else.
   */
  buildEnv?(options: SpawnCommandOptions): Record<string, string> | null;

  /** Interpolate {{key}} placeholders in a template string. */
  interpolateTemplate(template: string, variables: Record<string, string>): string;

  /**
   * Remove any monitoring hooks injected by this adapter (cleanup).
   *
   * `directory` is the cwd the session's command was built for, not the PTY's
   * start dir (a missing folder or a UNC path under cmd starts it in home).
   * `sessionId` is the session releasing its hold, the `ptySessionId` its
   * command was built with. An adapter that writes a file every session in a
   * folder shares (Gemini, Qwen, Cursor, Droid, Antigravity, Grok, OpenCode,
   * Codex) strips it only when the folder's last holder releases
   * (`SharedFolderHolds`), and strips the folder the hold was taken in. A
   * second release of the same session is idempotent. No `sessionId` (project
   * delete's sweep) strips the folder whoever holds it. Adapters with nothing
   * shared ignore the parameter.
   */
  removeHooks(directory: string, sessionId?: string): void;

  /**
   * Optional: whether the command `buildCommand` built for this session
   * (`SpawnCommandOptions.ptySessionId`) passed hooks the agent confirmed it
   * trusts, and why not when it did not. For an agent that asks its own CLI
   * before passing hooks (Codex's `hooks/list` read, `hook-trust.ts`), so a
   * launch report can say whether a startup screen about hooks was ours.
   * `performSpawn` takes it once onto the session row, and the adapter forgets
   * it there or at `removeHooks`.
   *
   * Default (if not implemented): no value, and no report tag.
   */
  takeSpawnHookTrust?(sessionId: string): SpawnHookTrust | null;

  /**
   * Optional: what came of the folder trust `ensureTrust` recorded for the
   * command `buildCommand` built for this session
   * (`SpawnCommandOptions.ptySessionId`). For an agent whose CLI stops at a
   * question about a folder it has no answer for (Codex), so a launch report
   * that names that screen can say whether the entry was written.
   * `performSpawn` takes it once onto the session row, and the adapter forgets
   * it there or at `removeHooks`.
   *
   * Default (if not implemented): no value, and no report tag.
   */
  takeSpawnFolderTrust?(sessionId: string): SpawnFolderTrust | null;

  /**
   * Optional: which major's activity plugin the command `buildCommand` built for this session
   * (`SpawnCommandOptions.ptySessionId`) wired, for an agent whose majors take different plugins
   * (OpenCode), so a late or missing id can say whether one major ran another's plugin (Sentry
   * DESKTOP-3A). `performSpawn` takes it once onto the session row, and the adapter forgets it
   * there or at `removeHooks`.
   *
   * Default (if not implemented): no value, and no report tag.
   */
  takeSpawnPluginMajor?(sessionId: string): SpawnPluginMajor | null;

  /**
   * Detect whether the agent has produced its first meaningful output.
   * Called on each PTY data flush. A match times the boot geometry re-assert
   * (`SessionManager.reassertGeometryForBootingChild`). It does not lift the
   * launch overlay: a shell's startup frame can carry the very escape a
   * detector matches (pwsh and Windows PowerShell both emit `\x1b[?25l`), so
   * the overlay waits for the agent's own output after the shell ran the
   * spawn command (`AgentOutputTracker`), its alt-screen entry, or its
   * SessionStart hook.
   */
  detectFirstOutput(data: string): boolean;

  /**
   * Optional: extract the configured model from a spawned command so the
   * board card can show a friendly model name IMMEDIATELY, before the agent
   * reports its own via status.json / stream telemetry. Returns the model id
   * and a human display name (e.g. `claude-opus-4-8` -> "Opus 4.8"), or null
   * when the command encodes no explicit model (the agent will use its own
   * default, which only its live telemetry can reveal).
   *
   * The seeded value is a placeholder: once the agent reports real usage it
   * overrides this, so a later in-session `/model` change is reflected
   * accurately. Each adapter owns its own command syntax and model-naming
   * scheme, so this stays out of the shared spawn/renderer code.
   */
  configuredModelFromCommand?(command: string): { id: string; displayName: string } | null;

  /**
   * Optional: the label for a model id this adapter's own discovery did not
   * list, one the app learned from live telemetry
   * (`config.discoveredModelsByAgent`). The pickers show those ids too, and
   * without a label they render raw. `nameLearnedModels` (agent-list.ts) adds
   * these labels to `capabilities.modelDisplayNames`; a name discovery already
   * gave wins. Null leaves the raw id.
   */
  modelDisplayName?(modelId: string): string | null;

  /**
   * Return the steps to write to the PTY to ask the agent to exit: keys, and
   * `{ delayMs }` pauses between keys the TUI must read apart. Copied onto the
   * session at spawn and written before a young `kill()`, by `suspend()`, by
   * the quit path, and by the pty host to an agent whose shell exited on its
   * own (`dead-root-orphans.ts`). Ctrl+C (\x03) interrupts in-progress work;
   * the exit command triggers a clean shutdown that flushes conversation
   * state (e.g. JSONL transcript).
   *
   * Default (if not implemented): ['\x03'] (Ctrl+C only).
   */
  getExitSequence?(): ExitSequenceStep[];

  /**
   * Optional: whether closing the agent's console on `platform` (ConPTY's close
   * on Windows, node-pty's SIGHUP hangup on POSIX) is itself a graceful exit for
   * it, as measured with the real CLI. When true, a kill, a suspend and a quit
   * close the console at once and type nothing. The exit sequence then serves
   * only a Windows agent whose shell died, whose console cannot be closed.
   * Keys typed into a TUI mean something different in each state: a busy turn
   * takes Ctrl+C as an interrupt and puts the prompt back, a permission prompt
   * takes Enter as yes. The agent runs its own exit after the close, and
   * `suspend()`, `awaitExit()` and a task reap wait for it through the pty
   * host (`exited-root-wait.ts`). A WSL shell is never asked: its close is
   * not measured, so it is typed into.
   *
   * Default (if not implemented): false.
   */
  consoleCloseIsGraceful?(platform: NodeJS.Platform): boolean;

  /**
   * Optional: the keys that move this agent's prompt cursor to the end of the
   * input, for dictation's live preview. Dictation types into a prompt the user
   * can also touch and erases with a run of DELs, which eat whatever sits before
   * the cursor: an arrow key or a click during a hold left the live text's tail
   * behind the refined text in the send. Main sends these keys ahead of every
   * write, the first partial included, so the words always land after a draft.
   *
   * Declare it only from a measurement of the real CLI's prompt, in one write
   * with the DELs: the keys differ per CLI, and one that clears the line
   * destroys a draft typed before the press. Keys that stop at the end of a
   * visual row leave a wrapped input's last row behind.
   *
   * Default (if not implemented): nothing is sent and the erase trusts the cursor.
   */
  readonly promptEndKeys?: string;

  /**
   * Optional: this agent reports that it started, at launch and before any
   * prompt, by a SessionStart hook or its first alt-screen entry. A session the
   * agent-absence sweep retires with neither then reports a launch that never
   * started (`src/main/pty/agent-launch-report.ts`). Leave it unset for an agent
   * that may run without showing either: its silence proves nothing.
   *
   * Default (if not implemented): false.
   */
  readonly reportsAgentStart?: boolean;

  /**
   * Optional: this agent's hooks (or a notification command it runs in their
   * place) start Kangentic's event bridge as a bare `node`
   * (`buildBridgeCommand`), so they run only where `node` resolves on the PATH the
   * session inherits. A spawn waits, bounded, for the hook-node lookup that puts a
   * login shell's node on main's PATH (`src/main/agent/shared/hook-node.ts`), and the
   * launch report adds `node_on_path`.
   *
   * Default (if not implemented): false, for an agent whose hooks need no node.
   */
  readonly hooksRunNode?: boolean;

  /**
   * Optional: how to tell that this agent's turn hung, and how to end it, for
   * the workflow hang check (`src/main/workflows/workflow-hang-check.ts`). A
   * running workflow task whose turn shows working, with no write to its
   * session history (`locateSessionHistoryFile`) or a subagent's
   * (`statSubagentTranscripts`) for `quietLimitMs`, is hung: the check writes
   * `interruptKeys`, and recovery takes the idle turn from there. Declare it
   * only from a measurement of the real CLI's longest healthy quiet, with the
   * CLI's own interrupt, which must end a busy turn and nothing else.
   *
   * Default (if not implemented): no hang check for this agent.
   */
  readonly hungTurn?: HungTurnSpec;

  /**
   * Optional: whether this adapter's plan tool approval hook may answer a
   * permission prompt for `toolName` (task #870). An adapter declares it when
   * its CLI's plan mode asks about tools the project allows, and its builder
   * registers the plan approval bridge with a `PlanToolApprovalHookSpec` that
   * answers them while the plan is approved automatically. The activity gate
   * holds such a prompt's permission idle briefly for the hook's marker, so an
   * approved call never reads as "needs you". Every other prompt, a question
   * the agent asks included, passes at once. Only the hook decides; this only
   * names the candidates, so it may be broader than any one session's rules.
   *
   * Default (if not implemented): false.
   */
  mayApprovePlanTool?(toolName: string): boolean;

  /**
   * Optional: this agent reports the background commands it starts (task #859).
   * A launch then emits a named `background_shell_start` that holds the session
   * `thinking` until the command exits or the agent marks it a service, and the
   * session is offered `kangentic_mark_background_service`. The generic layer
   * reads only the declaration (`SessionManager.reportsBackgroundCommands`); the
   * adapter's own hooks or parser emit the events.
   *
   * Declare it only when all of these were measured with the real CLI:
   * activity is hook-driven (the PTY tracker is off once hooks flow, so PTY
   * silence cannot clear a hold), `kangenticMcp` is `'per-session'` (a
   * folder-shared URL can route a mark to another session), the payloads are
   * pinned as fixtures, and the hold stayed while the process ran and released
   * when it exited (a process outside the PTY root's tree is invisible to the
   * watcher). `background-commands-declaration.test.ts` enforces the first two.
   * Per-agent decisions: docs/integrations/agents/background-commands.md, "Background commands".
   *
   * Default (if not implemented): the agent's background commands are not
   * tracked, it never holds a session, and the MCP tool is not offered.
   */
  readonly backgroundCommands?: BackgroundCommandSupport;

  /**
   * Locate the agent's native session history file on disk for a given
   * session ID and working directory. Returns an absolute path to the
   * file (e.g. Claude's JSONL, Codex's rollout JSONL, Gemini's chat JSON),
   * or null if the agent has no session history files (Ollama) or the file
   * cannot be found.
   *
   * `place`, here and on every transcript method below, is where the session's
   * CLI ran when it was not this machine (a WSL distro, from the session's
   * target or its record's `cli_target`, `placeOfRecord`): its files are under
   * that distro's home, and `cwd` is the Windows path of the folder it ran in.
   * Null or absent: this machine. An adapter without `supportsWslCli` is never
   * given one and may ignore it.
   *
   * `reportedPath`, here and on every transcript method below, is a transcript
   * path the AGENT reported for this conversation (a session row's
   * `transcript_path`, a live session's usage `transcriptPath`), never one
   * Kangentic derived. An agent can keep writing a conversation outside the
   * folder the current cwd maps to (Claude appends a resumed conversation to the
   * file it started in), and its own report is how a reader follows it. It may
   * be stale (a project relocation does not rewrite it) or name another id, so
   * an adapter that reads it checks both. Adapters whose files are found by id
   * ignore it.
   */
  locateSessionHistoryFile(
    agentSessionId: string,
    cwd: string,
    place?: CliPlace | null,
    reportedPath?: string | null,
  ): Promise<string | null>;

  /**
   * Optional: where the agent CLI's own resume from `cwd` reads the
   * conversation's history, for an adapter whose `locateSessionHistoryFile`
   * finds files the CLI's resume does not reach. `migrateResumeCwdIfRenamed`
   * asks it whether a renamed worktree's history must move before `--resume`.
   * Absent: `locateSessionHistoryFile` answers both questions.
   */
  locateResumeHistoryFile?(agentSessionId: string, cwd: string, place?: CliPlace | null): Promise<string | null>;

  /**
   * Optional: whether the home the agent CLI runs in holds the conversation, or
   * could not be searched for it, for an adapter whose
   * `locateSessionHistoryFile` looks in a default home the CLI's environment can
   * move. Asked after both locators missed, before a launch whose agent was
   * never seen is marked as having made no conversation. Absent: their miss
   * stands.
   */
  runningHomeMayHoldConversation?(agentSessionId: string, place?: CliPlace | null): Promise<boolean>;

  /**
   * Optional: stop the agent CLI's own background session that holds the
   * conversation `agentSessionId`, when one is running. An agent CLI can move a
   * terminal's conversation into a background session of its own (Claude
   * Code's `/bg`), run by a process outside the task's PTY. Ending the PTY
   * ends only the terminal's client, and a `--resume` would then run a second
   * process on the conversation beside it.
   *
   * Called before a resume of the conversation (`reconcileResumeAgentSessionId`)
   * and on a terminal transition before the leftover reap (`reapTaskLeftovers`),
   * so the agent ends through the CLI's own stop rather than the reap's kill.
   * Both call it only when the session record's own SessionStart hooks show the
   * conversation started there (`statusFile.parseSessionStart`'s
   * `inBackgroundSession`, `backgroundSessionHoldingConversation`), so an
   * ordinary resume runs no CLI. A Command Terminal has no session record and
   * its events file goes with it, so its end (before its leftover reap) and an
   * Earlier resume call it on `backgroundSessionOf` instead
   * (`command-terminal-background-session.ts`). `cliPath` is the agent's CLI
   * as the caller resolved it, which also names its place (a WSL distro): the
   * spawn's own on a resume, the project's configured one on a terminal
   * transition. Resolves true once the CLI's stop ran for a session holding the
   * conversation, false when none did. Every caller goes on either way. Never
   * throws. `env` is the agent account's env the session ran under (task #1057):
   * a CLI lists only the background sessions of the home it is pointed at, so a
   * caller reaches the stop through `stopBackgroundSessionOnAccount`, which
   * supplies it.
   */
  stopBackgroundSession?(options: { agentSessionId: string; cliPath: string; env?: Record<string, string> }): Promise<boolean>;

  /**
   * Optional: answer no, ahead of time, to the CLI's question about loading instruction files a
   * parent folder imports from outside the project (Claude Code's "Allow external CLAUDE.md file
   * imports?"). Called only for the dev preview's throwaway projects, which sit inside a checkout
   * whose own instructions import files above them, so no preview session opens on that prompt.
   * Never called for a user's project: that answer is theirs.
   */
  declineExternalInstructionImports?(projectRoot: string): Promise<void>;

  /**
   * Optional: the id of the agent CLI's own background session (Claude Code's
   * `/bg`) the conversation `agentSessionId` moved into, by the CLI's own files
   * alone, or null. Either the conversation is that session, or its own record
   * says it moved on to it. Runs no CLI, so it is the gate in front of
   * `stopBackgroundSession` where no session record holds SessionStart hooks
   * to read: a Command Terminal's end and an Earlier resume. Claude: the
   * `continued-in` record `/bg` ends the old transcript with. That record
   * outlives the session, so an id means the conversation may still be running
   * there; the stop finds out whether it is. Never throws; any doubt is null.
   */
  backgroundSessionOf?(options: { agentSessionId: string; cwd: string; place?: CliPlace | null }): Promise<string | null>;

  /**
   * Optional: the id a `--resume` should name to reach the conversation
   * `agentSessionId`. Claude Code moves a conversation into a background session
   * under a new id whose transcript holds no conversation until that session's
   * first turn, so until then `--resume <new id>` answers "No conversation
   * found" while the conversation it continued from still resumes. Returns
   * `agentSessionId` itself whenever it resumes as it is or nothing better is
   * proven. Never throws.
   */
  resolveResumableSessionId?(options: { agentSessionId: string; cwd: string; place?: CliPlace | null }): Promise<string>;

  /**
   * Optional: prove that a conversation's history file no longer exists, so a
   * resume of it would fail ("No conversation found") and the spawn can start
   * fresh instead (`assessResumeConversationWithEvidence`, resume-conversation-guard.ts).
   *
   * `reportedPaths` are transcript paths the AGENT reported for this
   * conversation's sessions (its status line, its SessionStart hook), newest
   * first; they are never paths Kangentic derived. Return true only on proof:
   * the adapter knows its own layout, and anything it cannot rule out (a
   * permission error, a path from another filesystem, a file under some other
   * project folder) returns false, which resumes exactly as before. A wrong
   * true costs a new conversation in place of the resume, never data: the old
   * record and anything left on disk are kept.
   *
   * Omitted, the check never reports a conversation gone, and the agent
   * resumes as it always did.
   *
   * For a lineage with turns, the guard asks only when the agent reported a
   * path, unless `provesConversationGoneWithoutReportedPath` is set.
   *
   * An adapter whose proof has several steps can answer with the one that
   * refused (`ConversationGoneAnswer`), which a failed resume's report carries.
   */
  proveConversationGone?(params: {
    agentSessionId: string;
    reportedPaths: ReadonlyArray<string>;
    cwd: string;
    place?: CliPlace | null;
  }): Promise<boolean | ConversationGoneAnswer>;

  /**
   * Optional: true when `proveConversationGone` needs no reported path, because
   * the agent keeps every conversation in one store the adapter finds itself
   * (the Kilo CLI's `kilo.db`) and reports no per-conversation file. The guard
   * then asks for proof on a lineage with turns even when no path was reported.
   * Leave it unset for an agent whose history is one file per conversation:
   * without a reported path, its proof would judge by a default location.
   */
  readonly provesConversationGoneWithoutReportedPath?: boolean;

  /**
   * Optional: `proveConversationGone` for a conversation on an SSH host, asked of
   * the host itself through `place.files` (only the host proves a path absent,
   * `.claude/rules/ssh-remote.md`). Its own method, not a branch of the one above,
   * because an adapter that implements that one against this computer would read
   * the mirror's missing copy as gone.
   *
   * `reportedHostPaths` are the transcript paths the agent reported, as the host
   * wrote them (newest first). The guard never asks with none, so no adapter judges
   * by a default location. Return true only on the host's own
   * answer that the conversation's file is nowhere it could be, through existing
   * helper calls only (a relay rejoins an older helper daemon with no version
   * check). Anything else, a dropped link or a timeout included, is false.
   */
  proveConversationGoneOnHost?(params: {
    agentSessionId: string;
    reportedHostPaths: ReadonlyArray<string>;
    place: SshCliPlace;
  }): Promise<boolean>;

  /**
   * Optional: two facts about a transcript the agent reported, for the launch
   * report of a resume that fails with that file on disk (Sentry DESKTOP-7D):
   * whether it is in the folder the CLI's own resume from `cwd` reads, and
   * whether it holds any message. Anything not certain is `unknown`.
   *
   * For the report only. Neither may decide whether to resume: the folder is
   * one Kangentic computes, and a computed path that discarded real
   * conversations is what got the `canResumeSession` guard reverted (#255).
   * `transcriptPath` is the path as this computer opens it. Never asked for a
   * conversation on an SSH host.
   */
  describeResumeTranscript?(params: {
    transcriptPath: string;
    cwd: string;
    place: CliPlace | null;
  }): Promise<ResumeTranscriptFacts>;

  /**
   * Optional: parse the agent's native session history into agent-agnostic
   * `TranscriptEntry[]` for the MCP `get_transcript` structured format. The
   * adapter owns ALL format and location knowledge (which JSONL/JSON/SQLite
   * file or database, how its blocks map onto user/assistant/tool_result/
   * system entries), so `handleGetTranscript` never branches on agent name.
   *
   * Must NOT throw on a missing, partial, or corrupt history: return
   * `{ entries: [], sourcePath }` so the caller can report "no structured
   * transcript yet" cleanly. `sourcePath` is informational (the located file
   * or database, or null when nothing was found) and feeds the response
   * header.
   *
   * A single parse method (rather than a locate+parse pair) is used because
   * some agents (OpenCode) read from a shared SQLite database keyed by
   * session id, not a per-session file. Adapters whose native history cannot
   * be parsed into a conversation (agents whose history location is unknown)
   * omit this; `get_transcript` then reports that
   * the structured format is unsupported and points at `format: "raw"`.
   */
  parseTranscript?(
    agentSessionId: string,
    cwd: string,
    place?: CliPlace | null,
    reportedPath?: string | null,
  ): Promise<ParsedTranscript>;

  /**
   * Optional: parse ONE bounded byte window of the native transcript, retaining
   * nothing between calls.
   *
   * `parseTranscript` returns only the most recent `MAX_PARSE_SOURCE_BYTES` of
   * a large transcript, because reading a whole one is what OOM'd the main
   * process (a measured 137.9MB file becomes a 275.9MB UTF-16 string). That
   * bound is right for a reader - the viewer cannot usefully render more - but
   * wrong for the conversation INDEX, which would silently stop covering the
   * older ~83% of exactly the longest sessions, and search would just quietly
   * stop finding things.
   *
   * So indexers walk with this instead: window by window from offset 0, chunk
   * each window, drop its entries, ask for the next. The whole file gets
   * indexed while only one window is ever resident.
   *
   * Implementations MUST NOT cache or retain per-file state here. A sweep
   * touches every session on the machine, so retaining would evict the live
   * viewer's hot parse state in favour of one-shot indexing churn - which is
   * precisely how the incremental-state cache came to be packed with the
   * largest transcripts on the machine. `attributedMessageIds` does not bend
   * that rule: the state is the CALLER's, threaded in and bounded, and the
   * implementation keeps no reference to it between calls.
   *
   * `attributedMessageIds` exists because an agent that reports one API
   * message's token usage on several transcript lines must attribute it once,
   * and a per-window dedupe attributes it again on the far side of a seam. That
   * is invisible to search chunking and wrong for the turn-usage ledger, which
   * keys a row per line. The walker creates ONE set and passes it to every
   * window; an implementation seeds its dedupe from it, adds the ids it
   * attributes, and prunes it to a small bound before returning, so a window
   * that attributes nothing passes the carry through. This is shaped on the
   * generic capability rather than inside one adapter because the hazard is
   * generic: any agent whose usage is per-message and whose parse is windowed
   * has it. (`agent-adapters-boundary.md` bars branching on an agent NAME, not
   * shaping a capability, so it does not apply.) Adapters whose usage is
   * already one-per-line can ignore the argument.
   */
  parseTranscriptWindow?(
    agentSessionId: string,
    cwd: string,
    startByte: number,
    maxBytes: number,
    attributedMessageIds?: Set<string>,
    place?: CliPlace | null,
    reportedPath?: string | null,
  ): Promise<ParsedTranscriptWindow>;

  /**
   * Optional: the messages a person typed while the agent was mid-turn, from
   * `startByte` to the end of the transcript, for a Text match on the user's
   * message (#1078). Some agents record such input apart from their user turns
   * (Claude: a `queued_command` attachment that the transcript parse leaves
   * out, so the conversation viewer and `{{agentReply}}` do not change). An
   * agent that writes queued input as an ordinary user turn implements this
   * as an empty list. An agent without it reports no user messages
   * (`canReadTurnUserMessages`), so the Your message tab is off for it: an
   * unread mid-turn message could be the one that overrules the turn's first.
   *
   * `ts` orders them among the turn's user entries. Null when the read failed,
   * which the caller treats as unreadable (fail closed). Must not throw.
   */
  readQueuedUserMessages?(
    agentSessionId: string,
    cwd: string,
    startByte: number,
    place?: CliPlace | null,
    reportedPath?: string | null,
  ): Promise<Array<{ text: string; ts: number }> | null>;

  /**
   * Optional: read ONE page of the conversation's history for the
   * Conversation viewer, before a cursor, after it, or around a position,
   * retaining nothing between calls.
   *
   * `parseTranscript` reads only the newest `MAX_PARSE_SOURCE_BYTES`, and its
   * `truncated` notice carries `earlierHistory`, a cursor into the part it left
   * out. The viewer pages backward from that cursor as the reader scrolls up,
   * and forward again after a jump, holding at most `HISTORY_WINDOW_MAX_PAGES`
   * pages, so a transcript of any size scrolls end to end at a bounded cost.
   *
   * The contract every implementation keeps:
   * - The cursor is the adapter's own encoding and is opaque to the caller,
   *   which passes it back verbatim. `position` is a number in one unit that
   *   rises through the conversation (bytes for a JSONL file), shared with
   *   every entry's `origin.position` and the notice's `earlierHistory.position`.
   * - Consecutive pages tile the source: a `before` page ends exactly at its
   *   cursor and an `after` page starts exactly at it, so no record is read
   *   twice or skipped, and each record gets the uuid the tail parse gives it.
   * - A forward read stops at `untilPosition`, the tail's start.
   * - `sourceToken` identifies the source the cursors belong to; a request
   *   carrying a different one answers `reset`, as does a cursor past the end.
   * - It must not throw: a failed read answers `unavailable`.
   * - A `probe` request (the timeline's) is read only for its entries' times
   *   and positions, so its uuids need not match the tail's.
   */
  readTranscriptPage?(
    agentSessionId: string,
    cwd: string,
    request: TranscriptPageReadRequest,
    place?: CliPlace | null,
    reportedPath?: string | null,
  ): Promise<TranscriptPageReadResult>;

  /**
   * False for an agent whose transcript records no timestamps (its parser
   * stamps parse time), so the viewer orders that conversation by position and
   * shows no date while the scrollbar is dragged over it. Omitted means true.
   */
  readonly transcriptHasTimestamps?: boolean;

  /**
   * Optional: the cheap staleness signature of this session's subagent
   * transcripts, or null when the agent keeps none for it.
   *
   * Separate from the main transcript's signature on purpose. A subagent writes
   * to its own file, so the main transcript's mtime and size are unchanged while
   * a fan-out runs: an indexer that only watched the main signature would never
   * see the subagent turns at all.
   */
  statSubagentTranscripts?(
    agentSessionId: string,
    cwd: string,
    place?: CliPlace | null,
    reportedPath?: string | null,
  ): SubagentTranscriptSignature | null;

  /**
   * Optional: parse this session's subagent (sub-conversation) token usage into
   * agent-agnostic turns for the durable turn-usage ledger.
   *
   * The adapter owns ALL format and location knowledge, including how one API
   * message's repeated records fold into a single turn. That fold is not
   * shareable with the main-transcript parser: Claude's subagent files re-emit a
   * message mid-stream, so the main path's first-record-wins rule undercounts
   * subagent output by 30% while remaining exactly right for the main thread.
   *
   * Must NOT throw on a missing, partial, or corrupt history: report it through
   * `directoryPresent` / `complete` so the caller can record a coverage gap or
   * retry later. Adapters with no subagent concept omit this; the ledger then
   * simply carries main-thread rows for that agent, as it always has.
   */
  parseSubagentUsage?(
    agentSessionId: string,
    cwd: string,
    place?: CliPlace | null,
    reportedPath?: string | null,
  ): Promise<ParsedSubagentUsage>;

  /**
   * Optional: the name of the tool this agent spawns a subagent with, as it
   * appears in a transcript's `tool_use` blocks (Claude: `Task`).
   *
   * Declared here rather than matched inside the retrieval layer because the tool
   * name is agent knowledge, and `agent-adapters-boundary.md` puts that in the
   * adapter. A generic reader that hardcoded `Task` would need surgery to admit
   * the next agent; this one only needs the string.
   *
   * Filtering by it is what keeps `turn_spawn_links` small: a session emits
   * thousands of tool-use ids and only the spawning ones are ever referenced. An
   * adapter that omits it records no links, which costs nothing and is the right
   * answer for an agent with no subagent concept.
   *
   * A list when the agent's versions name the tool differently (OpenCode 1's
   * `task`, OpenCode 2's `subagent`). Declare every name rather than pick one by
   * the detected version: the conversation indexer reads this in the retrieval
   * worker, whose adapters never detect a CLI.
   */
  readonly subagentSpawnToolName?: string | readonly string[];

  /**
   * The agent's file-changing tools, and the input field that names the file:
   * what the memory index's `change` corpus reads to list the files a session
   * changed (Claude: `Edit`, `Write`, `MultiEdit` by `file_path`, `NotebookEdit`
   * by `notebook_path`).
   *
   * Read from the conversation chunks' text, where the chunker writes each tool
   * call as `Tool: <name> <json input, cut at 200 characters>`. That text
   * survives the agent pruning its transcript, which is the state of most
   * indexed conversations, so the changes of an old session are still found.
   * Measured on 998 real conversations: 90.7% of 47,318 edit calls kept their
   * whole path inside the cut. An adapter that omits this indexes no changes.
   */
  readonly fileChangeTools?: ReadonlyArray<{ tool: string; pathField: string }>;

  /**
   * Optional: parse CUMULATIVE lifetime token usage for a session from the
   * agent's own transcript. This is the authoritative source for the per-task
   * lifetime-stats rollup, because the live statusLine token counts are a
   * current-context snapshot, not a cumulative total (Claude Code 2.1.132+).
   *
   * The adapter owns all location + format knowledge: prefer the explicit
   * `transcriptPath` the CLI reported (Claude's status.json `transcript_path`),
   * else locate the file from `agentSessionId` + `cwd`. Must NOT throw on a
   * missing/partial transcript: return null so the caller falls back to the
   * live snapshot. Implemented only by adapters whose CLI writes a parseable,
   * append-across-resume transcript (Claude, Grok and Aider today).
   */
  transcriptUsage?(input: {
    transcriptPath?: string | null;
    agentSessionId?: string | null;
    cwd?: string | null;
    place?: CliPlace | null;
  }): Promise<TranscriptUsage | null>;

  /**
   * Optional: cumulative tool-call count + per-tool breakdown parsed from the
   * agent's own transcript. Backfills the live UsageAccumulator count for
   * sessions whose ToolStart/ToolEnd hook events never reached it (a
   * parked/suspended session reports 0 despite real cost/tokens).
   *
   * Same location/format contract as `transcriptUsage`: prefer the explicit
   * `transcriptPath`, else locate from `agentSessionId` + `cwd`. Must NOT
   * throw on a missing/tool-less transcript: return null so the caller keeps
   * the live count. Counts DISTINCT `tool_use` ids (parallel tool calls in one
   * message count separately; a streamed re-emission of the same message does
   * not double-count). The returned breakdown carries no timing
   * (`totalDurationMs`/`interruptedCount` are 0 - the transcript has no
   * ToolStart/ToolEnd pairing to derive them from), and may carry
   * `resultTokens`. `sinceMs`, when given, counts only calls made at or after
   * it: a transcript can span several runs (Claude appends across `--resume`),
   * while a session record covers one. `untilMs`, when given, counts only calls
   * made before it, so a run read after a later one began stays its own. An
   * adapter that cannot scope by time ignores both. Implemented only by
   * adapters whose CLI writes a parseable transcript; other adapters are a
   * no-op.
   */
  transcriptToolCounts?(input: {
    transcriptPath?: string | null;
    agentSessionId?: string | null;
    cwd?: string | null;
    sinceMs?: number | null;
    untilMs?: number | null;
    place?: CliPlace | null;
  }): Promise<TranscriptToolCounts | null>;

  /**
   * Optional: estimated result tokens per tool name, for the calls made at or
   * after `sinceMs` (a run's start) and, when given, before `untilMs` (the next
   * run's start), read from the agent's own transcript. Feeds the tool-call
   * popover's Tokens column: open-ended for the live run, which refetches on
   * every tool call, and closed for an earlier run whose record has no
   * estimates yet. So an implementation must be cheap to call repeatedly
   * (Claude resumes a per-path cursor and reads only appended bytes). The
   * earlier-run fill relies on a closed window holding only that run's calls,
   * so it reads only from an adapter that also declares
   * `scopesTranscriptReadsByTime`. Same location contract as `transcriptUsage`;
   * must not throw; returns null when the transcript cannot be read, and an
   * object (possibly empty) when it was read. An adapter that cannot estimate
   * result tokens leaves this unimplemented, and its transcript is then never
   * read for them.
   */
  transcriptToolResultTokens?(input: {
    transcriptPath?: string | null;
    agentSessionId?: string | null;
    cwd?: string | null;
    sinceMs?: number | null;
    untilMs?: number | null;
    place?: CliPlace | null;
  }): Promise<Record<string, number> | null>;

  /**
   * Optional: the adapter hands `CommandOptions.sessionStartContext` to the model as the session
   * starts, a resumed one included, with no turn of its own (task #1248). A session moved to
   * another account is told the account this way; for an agent without it, the move puts the
   * notice, with no account named, in front of the prompt it sends anyway, and an idle move tells
   * it nothing.
   */
  readonly deliversSessionStartContext?: boolean;

  /**
   * Optional: whether the agent's transcript already holds the result of every tool call in the
   * message that made `toolUseId`, so a restart there loses none of them. A session moved to
   * another account mid-turn restarts only once this answers true (`account-session-move.ts`);
   * an agent without it moves at its turn end. Same location contract as `transcriptUsage`; must
   * not throw; null when the transcript cannot be read or does not hold the call. Read in the
   * retrieval worker (`transcript.toolResultsWritten`).
   */
  transcriptToolResultsWritten?(input: {
    transcriptPath?: string | null;
    agentSessionId?: string | null;
    cwd?: string | null;
    place?: CliPlace | null;
    toolUseId: string;
  }): Promise<boolean | null>;

  /**
   * Optional: return a callback that confirms a submission was processed.
   * The callback receives a `SubmissionContext` and resolves `Promise<boolean>`.
   *
   * For 'paste' context: confirms a pasted prompt was accepted by the agent.
   * The paste-engine RACES this callback against its own activity-event and
   * post-`\r` data fallbacks - a `false` resolution does NOT short-circuit
   * those, so a verifier may legitimately return false on a single scan.
   *
   * For 'command-injection' context: confirms an injected slash command was
   * parsed correctly (defending against Enter-key races that concatenate
   * commands). `TerminalSubmit.submitKeystrokes` polls this callback in a
   * tight loop and re-fires `\r` when it stays false past the retry
   * interval. Verifiers should bound their scan window using
   * `context.sentAt`.
   *
   * Return null for unsupported contexts; the caller uses fallback signals
   * (activity event + 50-byte data floor for paste, time-based settle for
   * command-injection).
   *
   * Example (Claude):
   *   - 'paste': returns null - the activity backstop covers Claude's hook
   *     transition; re-implementing event subscription inside a one-shot
   *     Promise would be redundant.
   *   - 'command-injection': returns a JSONL-polling verifier that exact-matches
   *     the slash command in the session transcript.
   *
   * Example (Codex, Copilot, OpenCode, Qwen, Aider):
   *   - 'paste': returns null, same reasoning as Claude.
   *   - 'command-injection': returns a verifier that exact-matches the
   *     SUBMITTED TEXT in that agent's own history, rather than Claude's
   *     structured slash-invocation record. Whether such a verifier may also
   *     ESCALATE is a separate declaration - see
   *     `canEscalateOnVerificationFailure`.
   *
   * Example (Gemini, Droid, Cursor, Warp, Ollama, Goose):
   *   - Both contexts: returns null. For the first three that is a MEASURED
   *     verdict - their history flushes at turn-end or too variably to bound a
   *     ~4s delivery budget (numbers in `docs/architecture/automations/command-injection-measurements.md`) - not an
   *     unexplored gap. Warp and Ollama expose no usable history at all, and
   *     Goose parses none.
   */
  getSubmissionVerifier?(contextType: SubmissionContextType): SubmissionVerifier | null;

  /**
   * Optional: read a STARTUP failure out of the CLI's own final output.
   *
   * Called by the PTY exit listener when a task session ends on its own
   * (never for a kill or a suspend), with the raw output the CLI wrote and its
   * exit code. Return a user-facing sentence when that output says the CLI
   * never became a working agent; `null` for a normal end, a crash the
   * adapter cannot name, or anything it is unsure about. A sentence surfaces
   * through the same "Agent didn't start" notice a failed worktree or
   * checkout raises, so the failure is seen instead of reading as an agent
   * that went quiet.
   *
   * The case this exists for is Claude's `--resume <id>` of a conversation it
   * can no longer find (its transcript cleaned up, or the project folder
   * moved): the CLI prints "No conversation found with session ID" and exits
   * about a second in, the card goes quiet, and nothing said why. Here the
   * evidence is the CLI's own verdict after it looked, and the response is a
   * notice, not a decision.
   *
   * Most of these never reach the CLI now: `proveConversationGone` decides
   * before the spawn and starts fresh with a recap. That check is not the
   * guard reverted in #255, which computed a path from the cwd and downgraded
   * on a miss, so a wrong path lost a live conversation. It uses only paths the
   * agent reported and needs proof of absence, and anything it cannot prove
   * resumes and lands here as before.
   *
   * An agent-specific string in an adapter, surfaced through this generic
   * shape, per `agent-adapters-boundary`.
   */
  describeStartupFailure?(finalOutput: string, exitCode: number): string | null;

  /**
   * Optional: read this CLI's final output for a failure that is the user's own
   * setup: `login_required` (no login, or an expired or invalid key) or
   * `bad_configuration` (the CLI refuses the user's own config).
   *
   * What this names stays out of Sentry and gets no retry, so it must be the
   * CLI's own wording, measured, and narrow enough that an agent's or a tool's
   * output cannot match it. Return null for anything else. An installed CLI's
   * unknown failure is reported, because it may be a Kangentic bug, and so is one
   * that rejects an option Kangentic passed. Leave this out with no measured
   * wording: unidentified is the safe side.
   *
   * An agent-specific string in an adapter, surfaced through this generic shape,
   * per `agent-adapters-boundary`.
   */
  identifyUserSetupFailure?(finalOutput: string): UserSetupMatch | null;

  /**
   * Optional: whether this CLI's final output says the conversation it was told
   * to resume, `agentSessionId`, does not exist. That makes the launch class
   * `conversation_missing`. With no turns anywhere in its lineage the record is
   * marked failed, so the next start is a fresh one that owes the lineage's
   * prompt (`src/main/ipc/helpers/resume-miss.ts`).
   *
   * Match the CLI's own measured sentence as a whole line, since a typed prompt
   * can quote it. That is not proof against a prompt: one padded to a shell's width
   * can wrap so a row holds the sentence alone. A moved project prints the same
   * words too. So this is only evidence, and the no-turns check decides. Leave this
   * out with no measured wording.
   *
   * An agent-specific string in an adapter, surfaced through this generic shape,
   * per `agent-adapters-boundary`.
   */
  namesMissingConversation?(finalOutput: string, agentSessionId: string): boolean;

  /**
   * Optional: the screen this CLI drew before it started and then waited on, read
   * from its final output. That makes the launch class `startup_screen`, with the
   * screen as its `startup_screen` tag. Such a screen holds the agent before its
   * hooks run, so the launch otherwise reads as `other` with no sign the agent ran
   * (Sentry DESKTOP-2J). A launch that showed one is not judged on it: a person
   * watching the terminal can answer it.
   *
   * Match the CLI's own measured words, and enough of the screen's frame that a
   * typed prompt quoting one sentence cannot match. Leave this out with no
   * measured wording.
   *
   * An agent-specific string in an adapter, surfaced through this generic shape,
   * per `agent-adapters-boundary`.
   */
  namesStartupScreen?(finalOutput: string): AgentStartupScreen | null;

  /**
   * Optional: true for a screen `namesStartupScreen` names that waits on the user
   * and that Kangentic does not try to stop. A session id captured late behind it
   * is the user's wait, not a missed capture, so its report is not sent (Sentry
   * DESKTOP-4C). A screen Kangentic writes config to prevent (a folder trust
   * prompt) answers false: seeing it means that write failed. `facts` says what the
   * spawn knew, such as whether the CLI confirmed it trusts Kangentic's own hooks,
   * which tells a screen Kangentic's write should have stopped from one it could not.
   */
  startupScreenWaitsOnUser?(screen: AgentStartupScreen, facts: StartupScreenFacts): boolean;

  /**
   * Optional: why Kangentic's own keys must wait, read from the screen the
   * terminal shows now, or null. For a prompt this CLI draws that no hook
   * reports and that takes an Enter as its answer. The automated keys guard asks
   * before it types and before each Enter (`automated-keys-guard.ts`).
   *
   * `screen` is the terminal's serialized grid, escapes included, so an answered
   * prompt is gone from it. Match a prompt only where it ends the screen
   * (`screenEndsWithPrompt`), or a conversation that quotes it holds the keys too.
   * Leave this out with no measured wording.
   */
  promptHoldingKeys?(screen: string): string | null;

  /**
   * Optional: whether a SLASH-prefixed `auto_command` can be verified in this
   * agent's session history. Omitted or `true` means yes.
   *
   * Declaring `false` makes `prepareInjectionPlan` tag that command
   * `verify: 'none'`, so the burst neither retries nor escalates on it and the
   * outcome stays `unconfirmed`. This exists because "the text is absent from
   * the history file" is AMBIGUOUS for agents that handle slash input entirely
   * in the TUI, and the two readings need opposite responses:
   *
   *   - the CLI REJECTED it (Codex prints "Unrecognized command") - nothing ran,
   *   - the CLI RAN it client-side (`/status`, `/compact`) - it worked, and
   *     simply never becomes a conversation turn.
   *
   * A verifier cannot tell those apart, and treating the second as a failure
   * escalates to a session restart that destroys live work. Declining is the
   * honest, non-destructive answer.
   *
   * This is a declared capability rather than an agent-name check on purpose,
   * per `agent-adapters-boundary`: the transition engine must never learn which
   * agent it is talking to.
   */
  canVerifySlashSubmission?(): boolean;

  /**
   * Optional: whether a verification FAILURE from this adapter's verifier may
   * escalate to a session restart. Omitted or `true` means yes.
   *
   * Declaring `false` marks the verifier CONFIRM-ONLY. It still confirms
   * deliveries and still drives retry-on-Enter, which is the rung that closes
   * the measured 92.9% -> 100% delivery gap; it simply never authorizes the
   * restart. The worst case for a confirm-only adapter is a `failed` outcome
   * and a notice, never a respawn.
   *
   * ESCALATION TAKES TWO PROOFS, AND MEASUREMENT IS ONLY THE FIRST.
   *
   *   1. Flush latency measured live inside the delivery budget
   *      (`scripts/measure-injection-flush.mjs`, numbers recorded in
   *      `docs/architecture/automations/command-injection-measurements.md`). This answers "does the CLI write the
   *      record fast enough?"
   *   2. This adapter's OWN verifier proven end to end in a running app: it
   *      confirmed a real submission, and a forced miss escalated. This answers
   *      "does THIS resolver find THAT record?" - a different question, and the
   *      one that catches a broken path derivation or a session id that never
   *      got captured. Both produce a permanent false negative, and a permanent
   *      false negative escalates every auto_command the adapter ever receives.
   *
   * The harness satisfies (1) only. It hunts a nonce with its own file reader,
   * so a green measurement says nothing about whether the adapter's resolver
   * points at that file or whether the CLI wrapped the stored text (Cursor
   * stores `<user_query>...</user_query>`, which would never trim-equal the
   * submitted text). `docs/architecture/automations/command-injection-support-matrix.md` has the mock-CLI recipe for
   * (2); it costs no agent quota.
   *
   * Do not remove this override on the strength of the parser tests passing.
   * The parser was never the risky part.
   */
  canEscalateOnVerificationFailure?(): boolean;

  /**
   * Optional: whether this adapter's `command-injection` verifier needs a
   * captured `agent_session_id` to locate its history. Omitted or `true` means
   * it does, which is the norm - almost every agent keys its transcript by
   * session id, and scanning without one would read the wrong file.
   *
   * Two adapters declare `false`, for different reasons:
   *
   *   - Aider has no session id of its own. A task session's history is the
   *     file its caller-owned id names, but a session with no id (a Command
   *     Terminal) writes Aider's shared `.aider.chat.history.md`, which `cwd`
   *     alone identifies.
   *   - Copilot HAS a session id, but its prompt history is a single GLOBAL
   *     `~/.copilot/command-history-state.json` covering every session and
   *     project, so neither the id nor `cwd` helps locate it.
   *
   * Without this opt-out the shared wrapper short-circuits on the missing id
   * and the verifier can never confirm - which is worse than having no
   * verifier, since the burst still retries and then reports `failed` instead
   * of staying silently `unconfirmed`.
   */
  requiresAgentSessionIdForVerification?(): boolean;

  /**
   * Optional: translate a model / effort change into the sequence of writes
   * the TerminalSubmitScheduler should push onto a live PTY to apply it.
   *
   * Only the Command Terminal (`SESSION_INJECT_SETTINGS`) uses this: a
   * transient session has nothing to `--resume`, so a live slash is its only
   * way to switch. A TASK session never types these; any concrete model or
   * effort change restarts it with the new launch flags instead (see
   * `prepareInjectionPlan`).
   *
   * Sibling of `getExitSequence` (which returns `ExitSequenceStep[]`, keys and
   * pauses): both return writes the PTY layer consumes, just for different
   * lifecycle events.
   *
   * - Claude returns `['/model X', '/effort Y']` for changed fields.
   * - Adapters whose CLI has no live-swap slash command should return an
   *   empty array; the Command Terminal then leaves the session as is.
   * - Adapters that don't override settings at all should not implement
   *   this method.
   *
   * Only fields with `*Changed = true` should produce a write. The
   * adapter owns ordering (e.g. /model before /effort if one depends on
   * the other) and any quoting/escaping.
   */
  getInjectionSequence?(spec: SettingsChangeSpec): string[];

  /**
   * How this agent exposes runtime state (activity detection + session ID capture).
   * One location per adapter for everything about how we interact with the agent
   * at runtime. See AdapterRuntimeStrategy for details.
   */
  readonly runtime: AdapterRuntimeStrategy;

  /**
   * Set by adapters whose CLI has no per-session telemetry channel (no
   * statusFile / sessionHistory / streamOutput integration is possible).
   * Carries the renderer-facing label and tooltip so all agent-specific
   * copy lives with the adapter. Omit for adapters that populate
   * SessionUsage normally via `runtime`.
   */
  readonly liveTelemetryUnsupported?: AgentLiveTelemetryUnsupported;

  /**
   * Set by adapters whose CLI streams ACCOUNT-WIDE rate-limit windows (e.g.
   * Claude). The ContextBar shows its rate-limit pill for any session of such an
   * agent using the shared global snapshot, so a freshly spawned terminal shows
   * the same limits as its siblings instead of a blank until it reports its own.
   * Omit (falsy) for adapters with no rate-limit telemetry, so they never show
   * another agent's account limits.
   */
  readonly reportsRateLimits?: boolean;

  /**
   * How this agent keeps several accounts apart (task #1057): a folder per account selected by
   * the CLI's own home variable, or an API key per session from a key file. The generic account
   * layer (`src/main/accounts/`) reads only this declaration. Omit for an agent whose login
   * cannot be split; it gets no Accounts card.
   */
  readonly accounts?: AgentAccountSupport;

  /**
   * Set by adapters whose transcript reads (`transcriptToolCounts`,
   * `transcriptToolResultTokens`) honor `sinceMs` and `untilMs`, so a read can
   * hold exactly one run's calls even though the CLI writes every resume of a
   * conversation to the same transcript (Claude). Two callers depend on it:
   * the run-end count backfill, which may only take a whole-transcript count
   * for the conversation's first run when the adapter cannot scope, or it adds
   * earlier runs' calls to this run's record; and the earlier-run Tokens fill,
   * which reads only from adapters that scope. Omit (falsy) when the reads
   * ignore both bounds.
   */
  readonly scopesTranscriptReadsByTime?: boolean;

  /**
   * Image file extensions (lowercase, no dot) the CLI attaches natively when
   * their path arrives as a bracketed paste. Kangentic saves a pasted-clipboard
   * or dropped image to a file (this capture is reliable even where the CLI's
   * own clipboard reader silently fails, e.g. Claude Code on Windows with
   * Snipping Tool images) and delivers the shell-quoted path through xterm's
   * `terminal.paste()`, the way a native terminal delivers a drop. A CLI that
   * scans a paste for image paths (Claude Code: `[Image #N]`) then attaches the
   * file inline in the user turn, with no `Read` tool call and no extra model
   * round trip. An extension outside this set falls back to
   * `pastedImageReferenceTemplate`. Omit when the CLI attaches nothing from a
   * pasted path.
   *
   * A plain string array on purpose: this value crosses IPC in
   * `AgentDetectionInfo`, and structured clone turns a RegExp into `{}`.
   */
  readonly pastedImageNativeExtensions?: readonly string[];

  /**
   * Fallback text for an image the CLI cannot attach from a bare path: an
   * extension outside `pastedImageNativeExtensions`, or every image when that
   * set is not declared (a typed path is plain text to most CLIs). The text is
   * still delivered through `terminal.paste()`, so the agent reads an explicit
   * instruction instead of an inert path.
   *
   * `{path}` is replaced with the shell-quoted absolute path to the saved
   * file. A template without `{path}` has the quoted path appended after a
   * space. Omit (falsy) to paste the bare quoted path.
   */
  readonly pastedImageReferenceTemplate?: string;

  /**
   * Optional session lifecycle hook called once per PTY spawn, after
   * the session is live. Adapters that need to do per-session work
   * outside the declarative `runtime` hooks (e.g. fire an out-of-band
   * CLI query to resolve the active model, subscribe to an external
   * event stream, set up a file watcher this adapter uniquely needs)
   * implement this method. The returned `SessionAttachment.dispose`
   * is called when the session ends so adapters can cancel pending
   * work cleanly.
   *
   * SessionManager passes a narrow `SessionContext` that exposes only
   * generic primitives (`applyUsage`, the session ID). It does not
   * know what the adapter does inside this method - all adapter
   * specifics stay in the adapter module.
   *
   * Adapters that do not need per-session work can omit this.
   *
   * `context.takingBack` is set when this process is taking back an agent it
   * did not start. A seed that asks this computer's CLI (`agent about`) must
   * not run then: it reports this account's default, not the live session.
   */
  attachSession?(context: SessionContext): SessionAttachment | void;

  /**
   * Optional: occupancy and live model from a chunk of the agent's own output.
   * A take-back of an agent a host kept running has a screen that is already
   * up, and the agent writes nothing until it next acts, so the card would
   * otherwise sit at 0% until then. Returns a usage patch (percentage-only is
   * fine) or null when this chunk names none. Events in the chunk are ignored:
   * they already happened.
   */
  usageFromOutput?(data: string): SessionUsagePatch | null;

  /**
   * Optional one-shot summarization. Spawns the agent CLI in its non-interactive
   * `--print` (or equivalent) mode to turn a free-form description into a short
   * task title. Used by the task title suggestion and the Command Terminal
   * namer, both of which run it on the Automation agent. Adapters that lack a
   * non-interactive print mode (Warp), or whose run has not been measured to
   * title cleanly (Aider), omit this; the renderer hides the "Name from prompt"
   * affordances unless the Automation agent has it.
   *
   * `cwd` is the shared answer home (`answer-run-directory.ts`), never the
   * project: a title needs nothing from the repository, and a project root
   * loads its agent instructions into every call.
   *
   * Implementations should:
   * - Take the same flags their `answerFromContext` runs with in the answer
   *   home: the model flag when `options.model` is set, the trust flag the CLI
   *   needs in a folder it has not seen, and its read-only mode.
   * - Apply a strict timeout (the helper `runCliPrintSummarize` defaults to 15s).
   * - Throw on failure rather than returning placeholder text. The IPC handler
   *   converts thrown errors to `{ ok: false, reason }`.
   */
  summarize?(prompt: string, cliPath: string, cwd: string, options?: SummarizeOptions): Promise<string>;

  /**
   * What this adapter's `answerFromContext` run can do beyond the base, declared
   * beside it. Read generically by the answer handler and the Knowledge Graph settings tab,
   * never by agent name. Every flag is a promise the run keeps: `streaming`
   * means `onEvent` sees text as it is written, `search` means `retrieval` is
   * honoured, `model` means the run takes the Knowledge Graph Model setting, which makes
   * that setting required, and `effort` means it passes `options.effort` as the
   * CLI's own effort flag.
   */
  readonly answerCapabilities?: AnswerCapabilities;

  /**
   * Optional one-shot question answering over supplied context.
   *
   * The same non-interactive spawn `summarize` uses, shaped for prose instead of
   * a title: the Knowledge Graph's Ask retrieves conversation passages, builds a
   * prompt around them, and hands the whole thing here. The adapter's job is the
   * CLI's flags and output format, nothing else - the prompt, the rules and the
   * retrieval budget all belong upstream, so an adapter can never quietly change
   * what the answer is allowed to draw on.
   *
   * Implementations should:
   * - Use the adapter's read-only / no-edit mode. The prompt is pure reading,
   *   and an agent given a repo and a question will otherwise start editing.
   * - Pass `model` through as the CLI's own model flag when present, and omit
   *   the flag entirely when it is not. The id is adapter-specific, so the
   *   caller never builds the argument.
   * - Call `runCliPrintAnswer`, which carries the answer budgets and cleanup.
   *   `runCliPrintSummarize` would flatten the answer to its first line.
   * - Throw on failure rather than returning placeholder text.
   *
   * - Keep the prompt OFF the command line. An answer prompt runs to about 50k
   *   characters, and Windows caps a command line at 32,767 (8,191 through
   *   cmd.exe), so a prompt passed as an argument cannot answer a real question
   *   there. Use stdin, or `promptVia: 'file'` for a CLI that reads a file.
   *
   * Absent means this agent cannot answer; the renderer gates on
   * `supportsAnswerFromContext` rather than on the agent's name. An adapter
   * that implements it also declares `answerCapabilities`.
   */
  answerFromContext?(
    prompt: string,
    cliPath: string,
    cwd: string,
    /** Adapter-specific model id, or undefined for the agent's own default.
     *  Each adapter owns the flag; nothing upstream knows the syntax. */
    model?: string | null,
    options?: AnswerFromContextOptions,
  ): Promise<string>;

  /**
   * Optional: a warm answering process the Knowledge Graph starts when it opens
   * and keeps for a chat, so a question skips the CLI's start-up and a
   * follow-up skips resending the task table. Present only for a CLI that
   * reads turns from a long-lived process and keeps the same read-only
   * guarantee as `answerFromContext`. Absent means every question is a fresh
   * `answerFromContext` run carrying the chat so far.
   */
  openAnswerSession?(input: AnswerSessionInput): AnswerSession;

  /**
   * Optional: notify the adapter that per-cwd data must move from `oldPath` to
   * `newPath`. Agents that keep per-cwd data OUTSIDE the working directory, keyed
   * by the absolute cwd path, must migrate it here so sessions stay resumable
   * after the path changes (Claude renames its `~/.claude/projects/<slug>/`
   * transcript directories and rewrites the matching `~/.claude.json` keys).
   *
   * Invoked for two relocations, both with the same (oldPath, newPath) contract:
   * 1. A whole-project move - called best-effort by `relocateProject` after the
   *    stored DB paths are rewritten and `git worktree repair` has run, while the
   *    project's sessions are suspended and before the renderer reopens it. Here
   *    the paths are project roots, and the implementation also migrates every
   *    worktree found under them.
   * 2. A single worktree-cwd rename - called best-effort on the first resume after
   *    a task's worktree directory was recreated at a new path (see
   *    `transition-engine/resume-cwd-migration.ts`). Here the paths are one
   *    task's old and new worktree directories, so only that cwd's data moves.
   *
   * Implementations must be internally fault-tolerant: a failure must never block
   * the caller, and must degrade to leaving data in place (never destructive).
   * Because `replacePathPrefix` confines every rewrite to keys under `oldPath`,
   * passing a single worktree path migrates only that worktree. Adapters whose
   * per-cwd data lives inside the working directory (so it moves with it) omit
   * this method.
   */
  onProjectRelocated?(oldPath: string, newPath: string): Promise<void>;

  /**
   * Drop any per-directory state this adapter recorded for a worktree that
   * Kangentic has just deleted.
   *
   * Kangentic creates a worktree per task and removes it when the task
   * finishes, so an adapter that writes a per-directory entry to a global
   * config file would otherwise accumulate one dead entry per task forever.
   * Codex is the case that forced this: its directory trust lives in
   * `~/.codex/config.toml` keyed by path, and `ensureTrust` writes one entry
   * per worktree.
   *
   * Best-effort and never fatal: the worktree is already gone by the time this
   * runs, and a failure only leaves a stale entry behind.
   *
   * Called once for this machine (`place` absent), and once more with the WSL
   * distro the project's CLI path names for this adapter, while that distro
   * runs, so the entry a distro CLI's trust step wrote in the distro's own
   * config goes too. Only an adapter that declares `supportsWslCli` is given a
   * place.
   */
  onWorktreeRemoved?(worktreePath: string, place?: CliPlace | null): Promise<void>;

  /**
   * Drop what this adapter recorded on this machine for folders Kangentic made
   * (task worktrees, dev preview projects) that are gone: the entries left from
   * before `onWorktreeRemoved` existed, and from removals that ran while the app
   * was not. Runs once, after startup. Never touches a folder Kangentic did not
   * make, nor one it cannot prove is gone. Answers how many entries it dropped.
   */
  sweepRemovedFolderTrust?(): Promise<number>;

}
