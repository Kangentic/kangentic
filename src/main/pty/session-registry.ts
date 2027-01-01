import { v4 as uuidv4 } from 'uuid';
import type { PtyDisposable, PtyHandle } from './host/pty-host-client';
import type {
  AgentParser,
  ExitSequenceStep,
  PermissionMode,
  Session,
  SessionAttachment,
  SessionRecord,
  SessionStatus,
  StoredCliTarget,
  ProgramStatusFacts,
  StreamOutputParser,
} from '../../shared/types';
import { isLiveSessionStatus } from '../../shared/sessions/session-liveness';
import { EventType, IdleReason, PromptReason } from '../../shared/types';
import type { LaunchStartPath, OpeningPromptDelivery, RendererChoiceSource, ResumeEvidenceSummary, SessionEvent, SessionIdCreationOutcome, ShellPaneOwner, SpawnFolderTrust, SpawnHookTrust, SpawnPluginMajor, StartBlockedReason, SuspendedBy } from '../../shared/types';
import type { LaunchOutputClass } from './launch-output-class';
import type { HookNodeState } from '../agent/shared/hook-node';
import type { AgentAccountKind } from '../../shared/agent/agent-accounts';
import type { AgentProcessPresence } from './host/agent-process-presence';
import type { TypedLaunchRoute } from './spawn/typed-launch';
import { takesNoAgentSlot } from '../../shared/sessions/session-owner';

/** Whether a launch's launcher file exists: `none` when the launch typed its command with no file. */
export type LauncherPresence = 'present' | 'missing' | 'none';

/** The first sign that an agent ran (`ManagedSession.agentRanBy`). */
export type AgentRanSignal = 'alt_screen' | 'hook' | 'synthetic_event' | 'session_id';

/** The idle reasons only Kangentic writes: the PTY tracker's prompt match and silence, and the stale-thinking watchdog. */
const SYNTHETIC_IDLE_REASONS: ReadonlySet<string> = new Set<string>([IdleReason.Prompt, IdleReason.Silence, IdleReason.Timeout]);

/**
 * Whether Kangentic made this event with no hook behind it: the PTY tracker's
 * stand-in Prompt (`PromptReason.PtyActivity`) or one of its idles. A hook's own
 * Prompt carries no detail.
 */
export function isSyntheticSessionEvent(event: Pick<SessionEvent, 'type' | 'detail'>): boolean {
  if (event.type === EventType.Prompt) return event.detail === PromptReason.PtyActivity;
  if (event.type === EventType.Idle) return typeof event.detail === 'string' && SYNTHETIC_IDLE_REASONS.has(event.detail);
  return false;
}

/** A suspended row for a task with no live session, so its Resume stays reachable. */
export interface SuspendedPlaceholderInput {
  taskId: string;
  projectId: string;
  cwd: string;
  /** Why the task is not running, when that is more than a plain pause. */
  startBlockedReason?: StartBlockedReason | null;
  /** Who paused the record this placeholder stands for (`Session.suspendedBy`). */
  suspendedBy?: SuspendedBy | null;
}

/**
 * Internal per-session state owned by the main process. The subset
 * needed outside this module (id, pid, status, cwd, ...) is exposed
 * via `toSession()` which projects a ManagedSession into the Session
 * DTO sent over IPC.
 *
 * Fields are mutated in place by spawn/suspend/kill flows; new fields
 * added here must be initialized wherever a ManagedSession is
 * constructed (spawn failure path, placeholder registration,
 * queued placeholder, normal spawn).
 */
export interface ManagedSession {
  id: string;
  taskId: string;
  projectId: string;
  /** The session's PTY, which lives in the pty host (see `host/`). */
  pty: PtyHandle | null;
  status: SessionStatus;
  shell: string;
  /** The directory the PTY started in (see `resolveSpawnCwd`). */
  cwd: string;
  /**
   * The cwd the agent's command was built for (`SpawnSessionInput.cwd`). Differs
   * from `cwd` when the spawn fell back to the home directory (a missing folder,
   * or a UNC path under cmd, which `pushd`es into it afterwards). Whatever the
   * adapter wrote for the session lives here, so its release
   * (`removeAdapterHooks`) names this folder, never `cwd`.
   */
  commandCwd: string;
  startedAt: string;
  exitCode: number | null;
  resuming: boolean;
  transient: boolean;
  /**
   * Set on a workflow's own agent, a transient session that is no Command
   * Terminal (src/shared/sessions/session-owner.ts). Its `taskId` is the workflow's id.
   */
  workflowId?: string | null;
  /**
   * Set on a shell pane (#1302), a transient session that runs no agent and is
   * no Command Terminal (src/shared/sessions/session-owner.ts). Its `taskId` is its own.
   */
  shellFor?: ShellPaneOwner | null;
  /**
   * Set on a Design agent (#1370): the task whose Artifacts view it designs for. Transient,
   * never shown, no Command Terminal (src/shared/sessions/session-owner.ts). Its `taskId` is its own.
   */
  designAgentFor?: string | null;
  /**
   * For a transient (Command Terminal) session, its durable SLOT id (`slot-1`,
   * `slot-2`, ...) within its project. Undefined for task agents.
   *
   * Main allocates it (`startCommandTerminal`, transient-sessions.ts), honoring a
   * slot the desktop's window layer asks for when it is free, because a phone can
   * start a terminal with that layer closed and the two must never share a slot.
   * The Agent Monitor, the window title bar and the phone all NAME a terminal by
   * it. Deriving an ordinal instead (say, by startedAt) produces a number that
   * disagrees with the window as soon as a terminal is closed and its slot
   * reused. See src/shared/command-terminal/command-terminal-name.ts.
   */
  commandTerminalSlot?: string | null;
  /**
   * For a transient session, the branch it was spawned on (the RESOLVED branch
   * after any checkout fallback, not what the caller asked for). Undefined for
   * task agents.
   *
   * Resolved once, at spawn. Switching THIS terminal's branch kills and respawns
   * its PTY, so that path stays accurate - but Command Terminals all share the
   * project's one working tree, so a SIBLING terminal spawning on another branch
   * (or anyone running `git checkout` in the project root) moves this session's
   * HEAD without updating this value. Treat it as "where this terminal started",
   * not a live read of HEAD.
   */
  commandTerminalBranch?: string | null;
  /**
   * For a transient session, its name: the user's (`renameCommandTerminal`),
   * else the one auto-derived from its first prompt. Undefined for task agents
   * and until either exists.
   *
   * Derived here in main (`CommandTerminalNamer`), so a terminal a phone
   * started, or one in a project the desktop does not have open, is named too.
   * The derived name is first write wins; a user's rename replaces anything.
   * The window title, the Agent Monitor row, a phone's snapshot, and the push
   * notification all read it from here.
   */
  commandTerminalLabel?: string | null;
  /** The user renamed or cleared this terminal's name, so the namer stands down. */
  commandTerminalNamedByUser?: boolean;
  /** This terminal is ending to start again in its slot (`Session.commandTerminalRespawn`). */
  commandTerminalRespawn?: boolean;
  /** Why this row's start never reached an agent (`Session.startBlockedReason`). */
  startBlockedReason?: StartBlockedReason | null;
  /** Who paused this row (`Session.suspendedBy`). Set by `suspend()` and a placeholder. */
  suspendedBy?: SuspendedBy | null;
  /**
   * Someone typed, pasted or sent something into this session (see
   * `Session.hasUserInput`). Set once by `SessionManager.markUserInput`, or at
   * spawn for a resumed Command Terminal.
   */
  hasUserInput?: boolean;
  /** Set by `SessionManager.setStartStalled` (see `Session.startStalled`). */
  startStalled?: boolean;
  /** Set by `SessionManager.setStartSlow` (see `Session.startSlow`). */
  startSlow?: boolean;
  /**
   * The shell's output showed it stopped short of the typed line (`shellLineStateOf`), so the
   * launch is judged at `AGENT_START_CEILING_MS`, not at `UNRUN_LINE_CEILING_MS`. Never unset:
   * the launch may already be judged on it. Set by `SessionManager.armUnrunLineLook`.
   */
  lineWaitOver?: boolean;
  /** The sweep judged this launch at `UNRUN_LINE_CEILING_MS`, its line never run. Such a launch gets no retry. */
  unrunLineCeilingPassed?: boolean;
  /**
   * A Design agent was sent a message in this run, so its activity is a turn and not its boot. For
   * one read by its hooks, a key is enough. `hasUserInput` cannot say it, since a resumed one starts
   * with that set. Set by `SessionManager.markUserInput` and `noteDesignAgentMessage`.
   */
  designAgentMessaged?: boolean;
  /** Set by `SessionManager.timeDesignAgentTurn` (see `Session.designAgentTurnStartedAt`). */
  designAgentTurnStartedAt?: string | null;
  /** Set by `SessionManager.timeDesignAgentTurn`, or at spawn for a resumed Design agent. */
  designAgentLastTurnMs?: number | null;
  /**
   * Kangentic typed a command into this session as keystrokes
   * (`TerminalSubmit.submitKeystrokes`: an auto_command, an opening or a recap), which
   * writes with the `system` origin and never sets `hasUserInput`. Text `shouldPaste` picks (more
   * than one line or over 1,000 characters, and no slash command) goes through `submitContent`
   * instead, which sets `hasUserInput` and not this, so unset does not mean nothing was submitted
   * (DESKTOP-6Z). Set once by
   * `SessionManager.markSystemSubmit`. Main-only: the session-id capture report reads it beside
   * `hasUserInput` to tell a board session nothing was submitted to (DESKTOP-36).
   */
  hasSystemSubmit?: boolean;
  /**
   * For a transient session, epoch ms of the agent's own SessionEnd hook (a
   * `/exit`), cleared by a later SessionStart (a `/clear` ends and starts in
   * one go). While it is set the agent-absence sweep may judge the session
   * inside its spawn grace and is asked to look soon, so a terminal whose agent
   * exited ends within seconds instead of a minute or more. Where the sweep can
   * read the process tree it stays the judge: a set stamp never ends a terminal
   * whose agent still runs. Where it cannot (a WSL shell, or the watcher off),
   * a stamp that outlives the end settle with no SessionStart ends the
   * terminal on its own (`COMMAND_TERMINAL_AGENT_END_SETTLE_MS`).
   */
  agentEndSignaledAt?: number | null;
  /**
   * Epoch ms of the agent's first SessionStart hook, on every session. Set once
   * and never cleared (a `/clear` starts again on a running agent). With
   * `altScreenEnteredAt`, it is the evidence that the agent started: the
   * agent-absence sweep waits for it before it judges a Command Terminal, so a
   * shell slow to reach the agent command is not ended as agentless, and a
   * session retired without it reports a launch that never started.
   */
  agentStartObservedAt?: number | null;
  /** The agent reports its own start (`AgentParser.reportsAgentStart`, read at spawn). */
  reportsAgentStart?: boolean;
  /** The agent's hooks start a bare `node` (`AgentParser.hooksRunNode`, read at spawn). */
  hooksRunNode?: boolean;
  /**
   * Whether this session's command passed hooks its agent confirmed it trusts, and why not
   * (`AgentParser.takeSpawnHookTrust`, taken at spawn). Null for an agent that does not say.
   */
  hookTrust?: SpawnHookTrust | null;
  /**
   * What came of recording trust for this session's folder before the spawn
   * (`AgentParser.takeSpawnFolderTrust`, taken at spawn). Null for an agent that does not say.
   */
  folderTrust?: SpawnFolderTrust | null;
  /**
   * Which major's activity plugin this session's command wired (`AgentParser.takeSpawnPluginMajor`,
   * taken at spawn). Null for an agent that does not say.
   */
  pluginMajor?: SpawnPluginMajor | null;
  /** Where the launch's renderer choice came from (`SpawnSessionInput.rendererFrom`). Null when nobody said. */
  rendererFrom?: RendererChoiceSource | null;
  /**
   * Where a bare `node` came from for this session's hooks, stamped at spawn from the
   * hook-node lookup (`hookNodeStateNow`) so the quit's synchronous record has it.
   * `unknown` for a session whose hooks run in a WSL distro or on a host.
   */
  nodeOnPathAtSpawn?: HookNodeState;
  /** This session's launch failure was reported, whatever its stage. A session reports once. */
  launchFailureNoted?: boolean;
  /**
   * The shell exited on its own before its typed line ran, having printed
   * nothing, so the agent never ran whatever its adapter reports. Set by
   * `SessionManager.noteLaunchEnded`; the exit listener then parks the row and
   * gives the launch its one retry (Sentry DESKTOP-3X: PowerShell refused to
   * start, STATUS_DLL_INIT_FAILED, and the task was left with an exited row).
   */
  shellDiedBeforeLaunch?: boolean;
  /** What the launch report read in the output, for the retry to wait on. */
  launchOutputRead?: Promise<LaunchOutputClass>;
  /**
   * Whether the shell had an agent under it when Kangentic decided to end a
   * launch that never showed it ran. Read at the decision, before the kill or
   * the exit sequence ends the agent, and sent on the `abandoned` report the
   * exit makes. Never rejects. Unset when no such read was posted.
   */
  agentProcessAtEnd?: Promise<AgentProcessPresence>;
  /**
   * The read of this launch's output, posted beside `agentProcessAtEnd` at the
   * same decision, for the `abandoned` report. Read at the exit instead, the
   * row may already be gone (a kill, then a remove, then the exit), and the
   * report read nothing (Sentry DESKTOP-2N). May reject; a handler is attached
   * when it is posted. Unset when the launch had printed nothing, and again
   * once the exit has taken it, so a paused row keeps no copy of the ring.
   */
  launchOutputAtEnd?: Promise<string>;
  /**
   * The class the start bound's read last found in this launch's output
   * (`checkPendingLaunchOutput`), kept for a quit, whose record cannot read the
   * host's ring. `detailTags` are the tags that class adds from the same read
   * (`launchOutputDetailTags`): `other_from`, `clear_shape` and, for an `unknown`
   * `other_from`, `other_unknown_by` for `other`, `startup_screen` for a screen.
   */
  launchOutputSeen?: { outputClass: LaunchOutputClass; detailTags: Readonly<Record<string, string>> };
  /** Bytes the spawn typed into the shell, its Enter included; null with no command. */
  typedLineBytes?: number | null;
  /**
   * The line the spawn typed into a local shell, without its Enter; null with no
   * command or when the line sources a launcher file instead of carrying the
   * command. It holds the task's prompt, so it is main-side only, like
   * `launcherPath`: a launch report compares a term the shell could not run with
   * it (`unrecognized_term`) and sends only that word, never the line. Null on an SSH
   * host too. A program a POSIX shell could not find (`missing_program`) is then compared
   * with `agentCliPath` instead.
   */
  typedLine?: string | null;
  /**
   * The line the spawn typed, for every launch, a launcher's and an SSH host's included;
   * null with no command. Only compared with what the terminal echoes, to tell a shell that
   * still holds the line from one that dropped it (`shellLineStateOf`). Main-side only like
   * `typedLine`, and never sent: it can hold the task's prompt.
   */
  typedLineEcho?: string | null;
  /**
   * The runs of text Kangentic sent this session that could be a session id
   * (`quotedIdTokens`): its command's, then each message's typed while its id is
   * unknown. An id among them is never taken from its output, which echoes them.
   */
  quotedSessionIds?: string[];
  /** Those of `quotedSessionIds` the host has not been told of. The next write carries them. */
  unpostedQuotedSessionIds?: string[];
  /** The typed line sourced a launcher file instead of carrying the command. */
  launcherUsed?: boolean;
  /**
   * How the typed line reached the program (`TypedLaunch.route`), sent as `typed_route`:
   * `shim_direct` is a `.cmd` head stepped around (Sentry DESKTOP-4Z), so a report can say
   * whether the launch went through cmd at all.
   */
  typedRoute?: TypedLaunchRoute | null;
  /**
   * The launcher file that typed line sources. Main-side only: a report sends
   * whether it still exists, never the path, and the file holds the task's prompt.
   */
  launcherPath?: string | null;
  /**
   * Whether `launcherPath` was there when Kangentic decided to end the launch
   * (`noteAgentProcessBeforeEnd`), read for the `abandoned` report the exit makes. By
   * then the session's folder may be gone, and every such report read `missing`
   * (Sentry DESKTOP-2J). Unset when no end was decided.
   */
  launcherAtEnd?: LauncherPresence;
  /** What started this session (`SpawnSessionInput.startPath`). */
  startPath?: LaunchStartPath;
  /** How the opening prompt reached the agent (`SpawnSessionInput.openingPrompt`), where the spawn knew. */
  openingPrompt?: OpeningPromptDelivery;
  /** How the launch got the agent's conversation id before it ran (`SpawnSessionInput.sessionIdCreation`), where the spawn knew. */
  sessionIdCreation?: SessionIdCreationOutcome;
  /** This fresh launch minted its `agentSessionId` before it ran (`SpawnSessionInput.mintedAgentSessionId`). */
  mintedAgentSessionId?: boolean;
  /** The agent CLI's version as detection read it; `cliVersionTag` vets it. */
  agentCliVersion?: string | null;
  /**
   * The CLI path the command builder was handed, the typed command's head.
   * Main-side only, like `launcherPath`: a report sends whether it exists, never the path.
   */
  agentCliPath?: string | null;
  /**
   * The adapter's own variables for this spawn (`SpawnSessionInput.env`). Main-side only,
   * like `agentCliPath`, and never sent: a launch report reads the head's `.cmd` shim
   * again against main's environment with these on top, the one its launch read
   * (`batchShimEnvironmentOf`), so a `%NAME%` only the adapter sets is not misread as unknown.
   */
  adapterEnv?: Readonly<Record<string, string>> | null;
  /**
   * The events file the spawn handed the agent's hooks (`KANGENTIC_EVENTS_PATH`).
   * Main-side only: the session-id report asks the adapter whether its hook layer
   * loaded beside it (`sessionId.hookLoadEvidence`), never sends the path.
   */
  eventsOutputPath?: string | null;
  /**
   * What the resume check read before this resume (`SpawnSessionInput.resumeEvidence`).
   * Fixed values only, so a launch report sends it as tags.
   */
  resumeEvidence?: ResumeEvidenceSummary | null;
  /**
   * Epoch ms the output of a launch that has not shown its agent ran was found
   * to name its cause (`isIdentifiedFailureClass`), read by
   * `SessionManager.checkPendingLaunchOutput`. On an SSH host it is also stamped
   * when an unclassified read shows the shell's prompt back after the typed line
   * (`isHostPromptBack`), the agent's exit at start. Until then, or until
   * its start bound (`launchStartBoundMs`), the agent-absence sweep does not judge such a
   * launch: a shell still starting it looks the same as one whose agent left.
   */
  launchFailureIdentifiedAt?: number | null;
  /**
   * How `launchFailureIdentifiedAt` was stamped: the output named a cause, or a
   * host launch's shell showed its bare prompt back (`prompt_back`), which its
   * never-started report carries as `judge`.
   */
  launchFailureIdentifiedBy?: 'named_cause' | 'prompt_back';
  /** Epoch ms of the first output of any kind, the shell's own included. */
  firstOutputAt?: number | null;
  /**
   * Epoch ms of the latest output of any kind, within the host's coalescing
   * window. When an agent under a shell exits, the shell prints its prompt, so
   * for a session the agent-absence sweep retired this is about when the agent
   * ended, which the sweep's own kill can trail by minutes.
   */
  lastOutputAt?: number | null;
  /**
   * Epoch ms of the pty host's `agentOutput`: text after the spawn's clear ran,
   * so the shell ran the typed line. Not evidence the AGENT ran, because the
   * shell's own "command not found" lands here too.
   */
  agentOutputAt?: number | null;
  /**
   * Epoch ms of the first event of any kind on the session's event stream,
   * SessionEnd aside (a kill synthesizes one). Stand-ins count: the PTY
   * tracker's first-frame Prompt and silence idle, and the engine's watchdog
   * idles. That is right for `hasAgentRunEvidence`, which must never miss an
   * agent that may have run. It is wrong for asking whether a hook fired
   * (`agentHookLineAt`) and for proof the agent ran (`agentOwnEventAt`), since a
   * shell's own output makes both of the tracker's.
   */
  agentHookObservedAt?: number | null;
  /**
   * Epoch ms of the first event on the session's event stream that Kangentic did
   * not make (`isSyntheticSessionEvent` false), SessionEnd aside. A hook's line and
   * a status line's event both count, which `agentHookLineAt` misses for the
   * second. Read by `hasAgentOwnRunEvidence`, which the agent-absence sweep
   * judges by: a stand-in for shell output that never ran the typed line is no
   * sign the agent ran (Sentry DESKTOP-36 on 0.69.0, DESKTOP-4Z on 0.75.0).
   */
  agentOwnEventAt?: number | null;
  /**
   * Epoch ms of the first line the agent's own hooks wrote to the session's
   * events file (`onEventsParsed`). No stand-in reaches it. The session-id
   * report's `hook_seen` (Sentry DESKTOP-4J's `yes` came from a stand-in).
   */
  agentHookLineAt?: number | null;
  /**
   * Epoch ms the agent's own SessionEnd hook said it is ending, on every session,
   * cleared by a later SessionStart (a `/clear` sends both). Only a hook's line sets
   * it, never the SessionEnd a kill makes. `agentEndSignaledAt` is a Command
   * Terminal's and drives its sweep. This one only says the agent left in order.
   */
  agentAnnouncedEndAt?: number | null;
  /**
   * Epoch ms of the agent's first Prompt event: someone sent the agent a prompt.
   * Never PTY output standing in for one (`PromptReason.PtyActivity`), which a
   * boot frame produces. Read by the session-id report.
   */
  promptObservedAt?: number | null;
  /**
   * Epoch ms of the first session id the agent itself gave, from a hook, its
   * status line, its output or a file it wrote. Never the id a caller assigned
   * at spawn, which proves nothing about the agent.
   */
  agentIdReportedAt?: number | null;
  /** Epoch ms the launch overlay gave up waiting for the agent (`AGENT_READY_CEILING_MS`). */
  readyCeilingAt?: number | null;
  /**
   * Epoch ms of the first sign the agent ran (`SessionManager.noteAgentRan`), so
   * its trail line and a recovery come once. With `exitedAt` it is how long the
   * agent ran, which the session-id report sends for a session that never gave an id.
   */
  agentRanAt?: number | null;
  /**
   * Which sign set `agentRanAt`, sent as `agent_ran_by`. `synthetic_event` is an
   * event Kangentic made with no hook behind it: the PTY tracker's stand-in for
   * any shell output, or a history parser's hint. A cmd line that printed one
   * error and ran nothing reads that way (Sentry DESKTOP-4Z), where `alt_screen`,
   * `hook` and `session_id` each come from the agent itself.
   */
  agentRanBy?: AgentRanSignal | null;
  /**
   * What the agent's own status records said so far, for an agent that writes them (the pty host's
   * `programStatus`). Unset for any other agent and on an older SSH helper. Read by the launch and
   * session-id reports, which tell an agent that never ran a turn from a missed id (Sentry DESKTOP-36).
   */
  programStatus?: ProgramStatusFacts;
  /** Epoch ms this session's PTY exited, however it ended. Unset while it runs, and for a row that never had one. */
  exitedAt?: number | null;
  /** A retry that worked has been reported, once. */
  retryRecoveryNoted?: boolean;
  /** Swimlane this session is isolated to (null = main session). Drives the Main/Isolated badge. */
  isolatedSwimlaneId?: string | null;
  /** Agent-reported session ID (the value passed to `--resume`). Known at
   *  spawn for caller-owned-ID adapters (Claude, Qwen); set later by the
   *  capture pipeline for adapters that emit it over the PTY or via hooks
   *  (OpenCode, Codex, Gemini, Droid). Null until captured. */
  agentSessionId?: string | null;
  /**
   * The transcript path the agent's SessionStart hook named, with the
   * conversation it named it for (`SessionStartReport.transcriptPath`). The
   * status line reports the same path, but only once it runs, which a session
   * that never takes a turn may not live to see. Read through
   * `SessionManager.getAgentReportedTranscriptPath`, and only while
   * `agentSessionId` is still that conversation.
   */
  sessionStartTranscript?: { agentSessionId: string; transcriptPath: string } | null;
  /** Steps to write to the PTY to ask the agent to exit before force-killing. */
  exitSequence: ExitSequenceStep[];
  /** Closing the console is the agent's graceful exit on this platform
   *  (`AgentParser.consoleCloseIsGraceful`, read at spawn): end it by closing,
   *  never by typing. */
  consoleCloseIsGraceful?: boolean;
  /** The agent cannot resume (`AgentParser.resumePromptDelivery`, read at spawn), so
   *  a pause ends its conversation for good and the idle sweep leaves it alone. */
  idlePauseLosesConversation?: boolean;
  /** The agent reports its background commands (`AgentParser.backgroundCommands`,
   *  read at spawn), so its session is offered `kangentic_mark_background_service`. */
  reportsBackgroundCommands?: boolean;
  /** Agent adapter for adapter-specific behavior (readiness detection, parsing,
   *  runtime strategy, exit sequence, etc.). Typed as AgentParser for historical
   *  reasons but the actual value is always the full AgentAdapter instance. */
  agentParser?: AgentParser;
  /** Human-readable adapter name captured at spawn time (e.g. "claude",
   *  "gemini"). Used for diagnostic logs - survives minification unlike
   *  `agentParser.constructor.name`. */
  agentName?: string;
  /**
   * The agent account the session runs as (task #1057), from `SpawnSessionInput.accountId`. A
   * `/login` in its home can change the login it runs as, and this follows it (task #1113):
   * usage, the continuation and its record read it.
   */
  accountId?: string | null;
  /**
   * The account whose home the session was spawned in, which never changes: the CLI's home
   * variable it runs under. What reaches the CLI by its home (a background session's stop) reads
   * this, never `accountId`.
   */
  homeAccountId?: string | null;
  /** The kind of the account the session was spawned on (`SpawnSessionInput.accountKind`), for the
   *  launch report's `account_kind` tag. */
  accountKind?: AgentAccountKind | null;
  /** Where the agent's CLI runs when it is not this machine (a WSL distro),
   *  from `SpawnSessionInput.cliTarget`. Main-side only: its readers and its
   *  reap look here, and the renderer reads the shell. */
  cliTarget?: StoredCliTarget | null;
  /** The remote host this session's PTY runs on (#913), from `SpawnSessionInput.remote`, or
   *  null/absent for a PTY on this machine. The quit hands such a row to the link, and no local
   *  process operation may be aimed at it (its handle has no pid). */
  hostId?: string | null;
  /** The resolved permission mode the session spawned under (see
   *  `SpawnSessionInput.permissionMode`). Null for a Command Terminal and any
   *  spawn that does not pass one. */
  permissionMode?: PermissionMode | null;
  /** Per-session telemetry parser for adapters that emit machine-readable
   *  output over the PTY (e.g. Cursor's stream-json). Built on first PTY
   *  data via `agentParser.runtime.streamOutput.createParser()`. */
  streamParser?: StreamOutputParser;
  /** Handle returned from the adapter's optional `attachSession` hook.
   *  Disposed on session end so fire-and-forget adapter work can be
   *  cancelled cleanly. Adapters drive all their own per-session
   *  orchestration through this; SessionManager never inspects the
   *  attachment. */
  adapterAttachment?: SessionAttachment;
  /** Disposables for the PTY's exit listener. Disposed by killAllSessions
   *  (the synchronous shutdown path) so a late exit cannot run the exit
   *  handling against an already-deleted session dir. Only set on the
   *  normal-spawn path; left undefined for placeholder/queued sessions. */
  ptyDisposables?: PtyDisposable[];
  /** The PTY is still alive on its SSH host, so the host's session is removed when its exit lands, not now. Set
   *  by a refused start's sibling drain and by `remove()`, so an older host program keeps guarding the task
   *  while the PTY runs (Sentry DESKTOP-6M). Read by the PTY onExit handler. */
  removeFromHostAtExit?: boolean;
  /** Set by kill(sessionId, true) before a deliberate force-kill that does NOT
   *  go through suspend() (move-to-To-Do reset, task delete, backlog demote).
   *  Read by the PTY onExit handler to tag the 'exit' event intentional so the
   *  renderer suppresses the false "Session crashed" notification. Orthogonal to
   *  status: a hard reset stays 'exited', not 'suspended'. */
  intentionalExit?: boolean;
  /**
   * True when a resize was APPLIED to the live PTY while the session's
   * stream was NOT in the alternate screen buffer. ConPTY only delivers a
   * resize to a connected client, so a resize landing in the spawn window
   * (the fit lands ~140ms after pty.spawn, while the shell/interop chain is
   * still booting the agent) can be lost: the child then composes rows at
   * the spawn width for the whole turn while every pty-vs-grid invariant
   * reads healthy. The criterion is alt-screen entry rather than the
   * first-output latch because a shell preamble (pwsh 7.6 emits the
   * cursor-hide escape adapters match) can trip first-output seconds before
   * the agent exists. `reassertGeometryForBootingChild` consumes this from
   * two triggers (first-output and alt-screen entry) and re-delivers the
   * geometry, which a running child cannot miss. Lazily set; dies with the
   * registry entry.
   *
   * Note the criterion is the CURRENT alt-screen state, not a once-ever
   * latch: a booted TUI that drops to the normal buffer (`\x1b[?1049l`, or
   * an RIS `\x1bc`) and is resized during that excursion re-arms, and the
   * next re-entry jiggles a child that was never booting. That costs one
   * redundant repaint of geometry the child already has, so it is tolerated
   * rather than tracked - but it is why this reads "was not in the alt
   * buffer" rather than "had never entered" it.
   */
  resizeAppliedBeforeTuiReady?: boolean;
  /**
   * Exit code to report INSTEAD of the one the OS gives, when Kangentic ends a
   * session on the agent's behalf. Named "override" rather than "reported"
   * because it genuinely MASKS the real code: after it is applied,
   * `exitCode` reads 0 for a process that was force-killed.
   *
   * Set only by `retireAgentlessSession` (the agent-absence sweep), always to
   * 0. The agent's own exit was normal - Kangentic is only noticing late - and
   * a force-kill's abnormal code would make `getInterruptedExited` resurrect
   * the conversation on the next launch. Orthogonal to `intentionalExit`,
   * which suppresses the crash toast but does not affect the code.
   */
  overrideExitCode?: number;
  /**
   * Epoch ms of the stream's FIRST alt-screen entry (the TUI's first composed
   * frame), set once by the buffer manager's `onAltScreenEnter` and never
   * updated. `kill()` reads it to decide whether the agent is still inside
   * Claude Code's fullscreen boot-canary window (first frame plus 10 s), in
   * which case the force-kill waits for the exit sequence to land instead of
   * cutting the withdrawal short. See `lifecycle/deferred-kill.ts`. Lazily
   * set; dies with the registry entry.
   */
  altScreenEnteredAt?: number;
  /**
   * The adapter's first-output detector has matched this spawn's stream (the
   * pty host's `firstOutput`). It times the boot geometry re-assert, once per
   * spawn. It is NOT the launch overlay's signal, which a shell's startup
   * frame can trip for an agent session; that is `SessionManager.markAgentReady`.
   * Lazily set; dies with the registry entry.
   */
  firstOutputDetected?: boolean;
  /**
   * The grid this session's PTY last had: its spawn grid, then every resize
   * actually applied to it except a phone's (a mobile-origin hold is the size
   * guard's to give back, and an exit disarms the guard without restoring).
   * Kept after `pty` is nulled (a suspend or kill)
   * because a respawn spawns its successor under a NEW id, and the spawn flow
   * starts that successor at this grid (SpawnFlowContext.inheritedGrid)
   * instead of the 120x30 default. Dies with the registry entry.
   */
  lastPtyGrid?: { cols: number; rows: number };
}

/**
 * Narrow read-only projection of a registry entry, for main-process consumers
 * that need a field the `Session` IPC DTO does not carry (today: `agentName`,
 * for the cross-project Agent Monitor). Deliberately excludes every runtime
 * handle so this cannot become a back door to the pty.
 */
export interface ManagedSessionSummary {
  id: string;
  taskId: string;
  projectId: string;
  status: SessionStatus;
  startedAt: string;
  exitCode: number | null;
  startBlockedReason: StartBlockedReason | null;
  suspendedBy: SuspendedBy | null;
  /** See `Session.startSlow`, for the monitor card's footer. */
  startSlow?: boolean;
  agentName: string | null;
  isolatedSwimlaneId: string | null;
  transient: boolean;
  /** Set for a workflow's own agent, which the monitor leaves out. */
  workflowId: string | null;
  /** Set for a shell pane, which the monitor leaves out too. */
  shellFor: ShellPaneOwner | null;
  /** Set for a Design agent, which the monitor leaves out too. */
  designAgentFor: string | null;
  /** Command Terminal window slot (`slot-N`), so the monitor names a terminal the
   *  same way its window does. Null for task agents and for a transient spawned
   *  without one. */
  commandTerminalSlot: string | null;
  /** Branch a Command Terminal is running on, for the monitor card's eyebrow.
   *  Null for task agents. */
  commandTerminalBranch: string | null;
  /** A Command Terminal's derived name, so the monitor row shows what the
   *  window title shows. Null for task agents and until one is derived. */
  commandTerminalLabel: string | null;
}

/** `startSlow` as it leaves main: only a running session has a start to be slow. */
function startSlowOf(session: ManagedSession): true | undefined {
  return (session.status === 'running' && session.startSlow === true) || undefined;
}

/**
 * Project a live ManagedSession into the Session DTO shape sent over
 * IPC. Omits runtime-only fields (pty handle, agentParser, stream
 * parser, adapter attachment) and resolves the pid from the current
 * pty reference.
 */
export function toSession(session: ManagedSession): Session {
  return {
    id: session.id,
    taskId: session.taskId,
    projectId: session.projectId,
    pid: session.pty?.pid ?? null,
    status: session.status,
    shell: session.shell,
    cwd: session.cwd,
    startedAt: session.startedAt,
    exitCode: session.exitCode,
    resuming: session.resuming,
    transient: session.transient || undefined,
    workflowId: session.workflowId ?? null,
    shellFor: session.shellFor ?? null,
    designAgentFor: session.designAgentFor ?? null,
    // The renderer pairs a Command Terminal window to its PTY by (project, slot)
    // in renderer-only memory, which a full page reload destroys. These two are
    // main's authoritative copy of that pairing, so `syncSessions` can re-pair a
    // survivor exactly instead of guessing. Dropping them here is what used to
    // orphan a live terminal on every reload.
    commandTerminalSlot: session.commandTerminalSlot ?? null,
    commandTerminalBranch: session.commandTerminalBranch ?? null,
    commandTerminalLabel: session.commandTerminalLabel ?? null,
    commandTerminalNamedByUser: session.commandTerminalNamedByUser || undefined,
    commandTerminalRespawn: session.commandTerminalRespawn || undefined,
    hasUserInput: session.hasUserInput || undefined,
    startStalled: session.startStalled || undefined,
    startSlow: startSlowOf(session),
    designAgentName: session.designAgentFor ? session.agentName ?? null : undefined,
    designAgentTurnStartedAt: session.designAgentTurnStartedAt ?? undefined,
    designAgentLastTurnMs: session.designAgentLastTurnMs ?? undefined,
    permissionMode: session.permissionMode ?? undefined,
    startBlockedReason: session.startBlockedReason ?? undefined,
    suspendedBy: session.suspendedBy ?? undefined,
    isolatedSwimlaneId: session.isolatedSwimlaneId,
    agentSessionId: session.agentSessionId ?? null,
    // The account it runs on (task #1057), so its context bar draws that account's limits.
    accountId: session.accountId ?? undefined,
  };
}

/**
 * Whether a session represents a still-live spawn that would collide with a
 * new spawn / resume attempt for the same task.
 *
 * `running` and `queued` are live (occupy a slot, must not be duplicated).
 * `suspended`, `exited`, and missing entries are stale references that the
 * caller can safely clear before proceeding. SESSION_RESUME relies on this
 * to recover when the DB still points at a session the registry has already
 * marked suspended (e.g. internal idle-timeout suspend or an auto-spawn
 * placeholder safety-net path that didn't clear `task.session_id`).
 *
 * Note: not named `isActiveSession` because `SessionManager.activeCount`
 * already uses "active" to mean strictly running (excludes queued); broadening
 * the meaning here would clash with that established term.
 */
export function isLiveSession(session: Session | undefined): boolean {
  return !!session && isLiveSessionStatus(session.status);
}

/**
 * Decide what DB action to take when persisting a session suspend.
 * Centralizes the record-status branching used by SESSION_SUSPEND, the
 * idle-timeout listener, and any future suspend path so the rules live in
 * one place and can be unit-tested without spinning up the full IPC handler.
 *
 * - `suspend`: record has an `agent_session_id` and was running/exited - mark
 *    suspended so the next resume can use `--resume`.
 * - `exit-queued`: record was queued, so no CLI ran under it in this launch.
 *    `settleQueuedRecord` reads the row and decides what it becomes: a queued
 *    resume and a queued fresh start are kept suspended, a record with no id
 *    exits. The name predates that and is kept for its callers.
 * - `noop`: record is missing, already suspended/exited, or has no agent
 *    session id (nothing to mirror).
 */
export type SuspendDbAction = 'suspend' | 'exit-queued' | 'noop';

export function decideSuspendDbAction(record: SessionRecord | undefined): SuspendDbAction {
  if (!record) return 'noop';
  if (record.agent_session_id
      && (record.status === 'running' || record.status === 'exited')) {
    return 'suspend';
  }
  if (record.status === 'queued') return 'exit-queued';
  return 'noop';
}

/**
 * Filter a session-keyed record to only the sessions belonging to
 * `projectId`. Used by IPC handlers that need per-project usage,
 * activity, or events caches.
 */
export function filterCacheByProject<T>(
  cache: Record<string, T>,
  getProjectId: (sessionId: string) => string | undefined,
  projectId: string,
): Record<string, T> {
  const result: Record<string, T> = {};
  for (const [sessionId, value] of Object.entries(cache)) {
    if (getProjectId(sessionId) === projectId) {
      result[sessionId] = value;
    }
  }
  return result;
}

/**
 * In-memory session registry. Owns the primary `Map<id,
 * ManagedSession>` and exposes both raw access (for modules that
 * iterate or mutate directly, e.g. shutdown) and higher-level domain
 * lookups (findByTaskId, counts, DTO projection).
 *
 * Kept as a separate class so spawn-flow, pty-data-handler, and other
 * extracted modules can depend on a narrow interface instead of the
 * full SessionManager surface.
 */
export class SessionRegistry {
  private readonly sessions = new Map<string, ManagedSession>();

  /** Raw Map reference. Used by shutdown helpers that need typed iteration. */
  raw(): Map<string, ManagedSession> {
    return this.sessions;
  }

  set(id: string, session: ManagedSession): void {
    this.sessions.set(id, session);
  }

  get(id: string): ManagedSession | undefined {
    return this.sessions.get(id);
  }

  delete(id: string): boolean {
    return this.sessions.delete(id);
  }

  has(id: string): boolean {
    return this.sessions.has(id);
  }

  values(): IterableIterator<ManagedSession> {
    return this.sessions.values();
  }

  findByTaskId(taskId: string): ManagedSession | undefined {
    for (const session of this.sessions.values()) {
      if (session.taskId === taskId) return session;
    }
    return undefined;
  }

  /**
   * Every registry row for a task, in insertion order.
   *
   * The registry is meant to hold ONE row per task (the task's current
   * session; the DB keeps its other resumable records), and every writer
   * enforces that at insertion. This is the query those writers drain with:
   * a spawn that evicted only `findByTaskId`'s first match could never catch
   * up with a second stale row, and the survivor masked the live PTY in the
   * renderer.
   */
  listByTaskId(taskId: string): ManagedSession[] {
    const rows: ManagedSession[] = [];
    for (const session of this.sessions.values()) {
      if (session.taskId === taskId) rows.push(session);
    }
    return rows;
  }

  /**
   * Find the first live (running/queued) Session DTO for a task. Used by
   * reconcileTaskSessionRef to heal cases where the DB pointer
   * (`task.session_id`) is null or points at a now-suspended entry while
   * the registry still holds a live PTY for the same task. Returns a
   * Session DTO so callers don't depend on the internal ManagedSession
   * shape.
   *
   * Prefers a live entry over any non-live entry that shares the taskId,
   * so a stale suspended placeholder co-existing with a fresh running
   * spawn cannot mask the running one.
   */
  findLiveSessionByTaskId(taskId: string): Session | undefined {
    for (const session of this.sessions.values()) {
      if (session.taskId === taskId && isLiveSessionStatus(session.status)) {
        return toSession(session);
      }
    }
    return undefined;
  }

  hasSessionForTask(taskId: string): boolean {
    return this.findByTaskId(taskId) !== undefined;
  }

  /**
   * Whether the task has an agent worth preserving state for: a live
   * (running / queued) session that is NOT already being killed.
   *
   * `findLiveSessionByTaskId` answers "is there a running row", which is the
   * wrong question for anything deciding to keep a browser alive for the agent:
   * `kill()` stamps `intentionalExit` synchronously and the PTY exits later, so
   * for that gap the row still reads running while the agent is on its way
   * out. The `Session` DTO deliberately drops the flag, hence this query.
   */
  hasLiveSessionForTask(taskId: string): boolean {
    for (const session of this.sessions.values()) {
      if (session.taskId !== taskId) continue;
      if (!isLiveSessionStatus(session.status)) continue;
      if (session.intentionalExit === true) continue;
      return true;
    }
    return false;
  }

  /**
   * Whether this session's teardown - suspend()'s or kill()'s exit-sequence
   * write into the live PTY, possibly followed by a force-kill - is already
   * under way. `status` flips away from 'running' (suspend(), before
   * `gracefulPtyShutdown` writes the sequence) or `intentionalExit` is
   * stamped (kill(), before `writeExitSequence`) SYNCHRONOUSLY, strictly
   * before either writes a byte, so this is true from the moment teardown
   * begins - not only once the final 'exit' event fires later.
   *
   * A read-only consumer that streams raw PTY bytes to a live viewer (the
   * mobile bridge's terminal tap) uses this to stop forwarding once teardown
   * starts, rather than waiting for the exit event: the exit sequence itself
   * (Ctrl+C, `/exit`) and the fullscreen TUI's repaint as it leaves the
   * alternate screen are real PTY content, and a viewer that keeps receiving
   * it sees the agent's own teardown - a mostly-blank screen behind whatever
   * shell it was launched in - rather than a frozen last frame. The `Session`
   * DTO deliberately drops `intentionalExit` (see `hasLiveSessionForTask`
   * above), hence this query.
   *
   * The true branch is deliberately wider than "teardown in progress", since
   * every state in it is one a raw-byte forwarder must stop forwarding for:
   * `suspended` and `exited`, `intentionalExit` on a row still reading
   * `running`, a missing session (nothing left to receive bytes for), and
   * `queued` - which `hasLiveSessionForTask` counts as LIVE, but which has no
   * PTY yet and so produces no bytes to forward either way.
   */
  isSessionTeardownInFlight(sessionId: string): boolean {
    const session = this.sessions.get(sessionId);
    if (!session) return true;
    return session.status !== 'running' || session.intentionalExit === true;
  }

  getSessionProjectId(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.projectId;
  }

  getSessionTaskId(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.taskId;
  }

  getSessionAgentName(sessionId: string): string | undefined {
    return this.sessions.get(sessionId)?.agentName;
  }

  getSessionPermissionMode(sessionId: string): PermissionMode | null {
    return this.sessions.get(sessionId)?.permissionMode ?? null;
  }

  getSession(sessionId: string): Session | undefined {
    const session = this.sessions.get(sessionId);
    return session ? toSession(session) : undefined;
  }

  listSessions(): Session[] {
    return Array.from(this.sessions.values(), toSession);
  }

  /**
   * Registry rows for the cross-project Agent Monitor. Distinct from
   * `listSessions()` because the monitor needs `agentName`, which is
   * deliberately NOT on the `Session` DTO (it is a diagnostic field, and
   * widening the DTO would ripple through every existing consumer). Returns a
   * narrow projection rather than `ManagedSession` so callers still cannot
   * reach the pty handle, parsers, or adapter attachment.
   *
   * `commandTerminalSlot` / `commandTerminalBranch` used to be in that same
   * monitor-only category and no longer are: `toSession` carries them too, because
   * the renderer needs the slot to re-pair a surviving Command Terminal PTY to its
   * window after a page reload. `agentName` remains the narrow-DTO example.
   */
  listManagedSummaries(): ManagedSessionSummary[] {
    return Array.from(this.sessions.values(), (session) => ({
      id: session.id,
      taskId: session.taskId,
      projectId: session.projectId,
      status: session.status,
      startedAt: session.startedAt,
      exitCode: session.exitCode,
      startBlockedReason: session.startBlockedReason ?? null,
      suspendedBy: session.suspendedBy ?? null,
      startSlow: startSlowOf(session),
      agentName: session.agentName ?? null,
      isolatedSwimlaneId: session.isolatedSwimlaneId ?? null,
      transient: session.transient,
      workflowId: session.workflowId ?? null,
      shellFor: session.shellFor ?? null,
      designAgentFor: session.designAgentFor ?? null,
      commandTerminalSlot: session.commandTerminalSlot ?? null,
      commandTerminalBranch: session.commandTerminalBranch ?? null,
      commandTerminalLabel: session.commandTerminalLabel ?? null,
    }));
  }

  /** Lightweight counts without allocating mapped Session objects. */
  getSessionCounts(): { active: number; suspended: number; total: number } {
    let active = 0;
    let suspended = 0;
    let total = 0;
    for (const session of this.sessions.values()) {
      total++;
      if (session.status === 'running') active++;
      else if (session.status === 'suspended') suspended++;
    }
    return { active, suspended, total };
  }

  /**
   * Count currently-running sessions (PTY alive). Excludes queued,
   * suspended, and exited. Used by the queue to decide whether to
   * promote the next waiting session. A shell pane and a Design agent take
   * no agent slot (`takesNoAgentSlot`).
   */
  countRunning(): number {
    let count = 0;
    for (const session of this.sessions.values()) {
      if (session.status === 'running' && !takesNoAgentSlot(session)) count++;
    }
    return count;
  }

  /**
   * Register a suspended placeholder for a task whose pause was held (the
   * user's or Kangentic's, `isHeldPause`) before app restart. The placeholder has no PTY but gives the
   * renderer a "Paused" state and exposes the "Resume session" button.
   *
   * Idempotent per task, returning null when it inserts nothing:
   *
   * - A `running`, `queued`, or `suspended` row blocks the insert. A live row
   *   must never be displaced by a placeholder, and a suspended row already
   *   offers Resume (it may also be mid-`suspend()`, which holds the row
   *   across its awaited graceful shutdown and emits on it afterwards).
   *   Recovery runs once per project per process, but not only once: an
   *   explicit open during startup activation runs it again, and every pass
   *   used to add a fresh placeholder. The spawn that eventually replaced them
   *   drained one, and the survivor masked the live session in the renderer.
   * - An `exited` row is evicted (map only; the manager clears its caches)
   *   and replaced. An exited row offers no Resume control, while the DB
   *   record the caller just upgraded to `suspended` says the task is
   *   resumable, so leaving it would strand the task.
   *
   * Callers should go through `SessionManager.registerSuspendedPlaceholder`
   * (not this method directly) so the `session-changed` event fires and
   * the renderer's onStatus listener evicts any stale prior session entry
   * for the same taskId immediately. Calling this registry method without
   * the manager wrapper leaves the renderer dependent on the next
   * `syncSessions()` to learn about the placeholder.
   */
  registerSuspendedPlaceholder(input: SuspendedPlaceholderInput): Session | null {
    const existingRows = this.listByTaskId(input.taskId);
    if (existingRows.some((row) => row.status !== 'exited')) return null;
    for (const exitedRow of existingRows) {
      this.sessions.delete(exitedRow.id);
    }
    const id = uuidv4();
    const session: ManagedSession = {
      id,
      taskId: input.taskId,
      projectId: input.projectId,
      pty: null,
      status: 'suspended',
      shell: '',
      cwd: input.cwd,
      // It built no command and has no adapter, so it holds nothing.
      commandCwd: input.cwd,
      startedAt: new Date().toISOString(),
      exitCode: null,
      resuming: false,
      transient: false,
      exitSequence: ['\x03'],
      // A placeholder spawned nothing, so it runs under no mode.
      permissionMode: null,
      startBlockedReason: input.startBlockedReason ?? null,
      suspendedBy: input.suspendedBy ?? null,
    };
    this.sessions.set(id, session);
    return toSession(session);
  }
}
