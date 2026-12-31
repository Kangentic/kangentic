import type Database from 'better-sqlite3';
import type { BoardPromptChange, BoardPromptChangeResult, BoardPromptFiles } from '../../../shared/board/board-prompts';
import type { AutomationRunAgainResult, BoardProfile, DesignGuideChange, GitTaskChangesResult, SessionSummary, Task, TaskMoveInput, TaskReport, Swimlane, SwimlaneRole } from '../../../shared/types';
import type { RunGroupOf } from '../../../shared/sessions/column-run-order';
import type { ApprovalTask, OwnerApproval } from '../../running-work-approval/owner-approval';
import type { PRResolveOptions } from '../../pr/shared/pr-connector';
import type { TaskKnowledge } from '../../retrieval/task-knowledge';
import type { TaskReportReadOptions } from '../../ipc/helpers/task-report';
import type { AgentPaths } from '../../remote/host-paths';
import type { HostAccess } from '../../remote/host-transfer';
import type { OriginalInput } from '../../artifacts/local/artifact-originals';
import type { PageKit } from '../../artifacts/local/page-serializer';
import type { DesignRole } from '../../artifacts/design-roles';
import type { DesignGuideSource } from '../../artifacts/design-guide-source';
import type { ArtifactNotesRelayInput, ArtifactNotesRelayOutcome } from '../../artifacts/local/artifact-notes-relay';
import type { DeliveredCapture } from '../mcp-http/browser-capture-file';
import type { PreparedAttachments } from './attachment-input';
import type { TaskAgentState } from './task-edit-note';
import type { BoardElsewhere } from './board-resolver';

/** What `CommandContext.readAgentSlots` reports: this computer's agent slots, all projects. */
export interface AgentSlotsReading {
  running: number;
  queued: number;
  /** The Max concurrent sessions cap, or null for no limit (the Agent queue switch is off). */
  cap: number | null;
}

export interface CommandContext {
  /**
   * The project this call is scoped to. Bound to the REQUEST's project, not the
   * active one, exactly like `getProjectPath` - a cross-project tool call must
   * record against the board it targets.
   */
  projectId: string;
  getProjectDb: () => Database.Database;
  getProjectPath: () => string;
  /**
   * How this project's paths read to its agent (`remote/host-paths.ts`). For a remote project
   * `getProjectPath`, `worktree_path` and `sessions.cwd` are an empty stand-in on this computer, so
   * anything a tool answers with goes through this. Read it with `agentPathsOf`, which gives a context
   * without one the identity.
   */
  agentPaths?: () => AgentPaths;
  /** What a tool may ask of this project's host, or null for a project on this computer or a host with no service. */
  hostAccess?: () => HostAccess | null;
  /**
   * The machine-wide dev-server port range. Global rather than per-project
   * because ports are a machine resource: two projects competing for one is the
   * collision the range exists to avoid.
   */
  getDevServerPortRange: () => { rangeStart?: number; rangeEnd?: number };
  /**
   * This project's priority scale (bottom entry first) and label colors, from
   * its effective config. The priority tools validate against and name levels
   * from this scale, which a person can rename, reorder and extend, rather than
   * the five Kangentic seeds. Optional so a test context can omit it; absent,
   * or an empty `priorities`, reads as the seeded scale (`priorityScaleOf`).
   */
  getBacklogDisplayConfig?: () => { priorities: Array<{ label: string; color: string }>; labelColors: Record<string, string> };
  /**
   * This project's configured default base branch, for the PR linker's
   * base-relative guards. Without it `linkPRForTask` falls back to the hardcoded
   * 'main', so on a project based on `develop` the commits-ahead-of-base guard
   * measured against the wrong branch and the remote-branch tier could not tell
   * a base tip from a task's own work. Optional so a test context can omit it.
   */
  getDefaultBaseBranch?: () => string | undefined;
  /**
   * This project's per-resolve PR settings (`git.prBypassCountsAsReady`), for
   * the two `linkPRForTask` calls this module makes itself. Bound to the
   * request's project like `getDefaultBaseBranch`. Optional so a test context
   * can omit it; the linker treats absent as every option off.
   */
  getPrResolveOptions?: () => PRResolveOptions;
  /**
   * Whether this project's background PR refresh is on, which is what lets
   * the linker re-poll a PR whose checks are in flight
   * (`PRLinkDeps.repollInFlightVerdict`). Bound to the request's project like
   * `getPrResolveOptions`. Optional so a test context can omit it; absent reads
   * as off.
   */
  getPrRepollInFlight?: () => boolean;
  /**
   * Take a closed project's `kangentic.json` into its database, before a command
   * that writes the file back. Nothing for the open project. Optional because
   * test suites hand-build a context.
   */
  catchUpWithFiles?: () => Promise<void>;
  /**
   * This project's Board Profiles, read from `kangentic.json`. Profiles are
   * config-only (no DB table), so `getProjectDb` cannot reach them.
   *
   * Bound to the request's project rather than the active one: a cross-project
   * `create_task` must resolve `profile: "Heavy"` against the board it is
   * filing into, not the board on screen. Returns `[]` when the project has
   * none, which is the normal state.
   */
  getBoardProfiles: () => BoardProfile[];
  /**
   * Persist this project's Board Profiles, replacing the whole list, and tell
   * an open renderer to re-read them.
   *
   * Whole-list rather than per-profile because that is the shape
   * `kangentic.json` stores and the Column Manager already writes; the profile
   * handlers do the add/edit/remove against a copy and hand back the result.
   */
  setBoardProfiles: (profiles: BoardProfile[]) => void;
  /**
   * This project's saved prompts as its two board files hold them (Team in
   * `kangentic.json`, Personal in `kangentic.local.json`). Bound to the
   * request's project like the profiles. Optional because test suites
   * hand-build a context; the prompt tools refuse with a plain message without it.
   */
  getBoardPromptFiles?: () => BoardPromptFiles;
  /**
   * Apply one prompt edit by the rules Settings uses, save the files it changed
   * and tell every open window. Throws when a board file cannot be written.
   */
  applyBoardPromptChange?: (change: BoardPromptChange) => BoardPromptChangeResult;
  onTaskCreated: (task: Task, columnName: string, swimlaneId: string) => void;
  onTaskUpdated: (task: Task) => void;
  /**
   * The quiet twin of `onTaskUpdated`, for a PR link/state the APP reconciled
   * rather than the agent: the forced re-resolve that follows a link write.
   * It invalidates the board without claiming an agent updated the task, so it
   * raises no toast (see `IPC.TASK_PR_LINK_CHANGED`).
   *
   * Optional because ~23 test suites hand-build a context; the only production
   * builder is `buildCommandContextForProject`, which the mobile bridge reuses.
   * A builder that omits it loses the board reload AND the board event for
   * these writes, not just the toast - so implement it, do not rely on the
   * caller's `?.`.
   */
  onTaskPrLinkChanged?: (task: Task) => void;
  /**
   * A write changed what model or effort the task should run at (a model or
   * effort pin, a profile, or the run mode). The host applies it to the task's
   * live session the way the ContextBar pick does, restarting it when it runs
   * at something else; without this an agent or phone write only took effect
   * at the next spawn. Called after `onTaskUpdated`, with the written row and
   * which targets the stored values moved, and only when one did: a write that
   * re-sends a value the task already holds must not restart a session the
   * user tuned by hand.
   *
   * Optional for the same reason as `onTaskPrLinkChanged`: test suites
   * hand-build a context. The production builder implements it.
   */
  onTaskSettingsChanged?: (task: Task, changed: { model: boolean; effort: boolean }) => void;
  /**
   * Whether the task has an agent, read from the live registry first and its
   * session records after (`task-edit-note-delivery.ts`). The task reads print
   * it beside the column. `role` is the role of the task's column, which the
   * reads already hold, so a list reads no column per task. Optional because
   * test suites hand-build a context; absent prints nothing.
   */
  readTaskAgentState?: (task: Task, role: SwimlaneRole | null) => TaskAgentState;
  /**
   * Another session changed this task's description or attachments (#1501):
   * tell the task's agent. A running agent gets `note` once its turn ends, one
   * that ran before gets it held for its next start, and a task whose agent
   * never started gets nothing. Returns the state it routed by, for the
   * update's answer. Optional for the same reason as `onTaskSettingsChanged`.
   */
  notifyTaskAgentOfEdit?: (task: Task, note: string) => TaskAgentState;
  /**
   * Relay the owner's words about one saved version to the task's Design agent
   * (#1495, `kangentic_artifact_notes`), through the Artifacts view's Send path
   * (`artifact-notes-relay.ts`). Rejects with a `RefusalError` naming why it
   * cannot go. Optional because test suites hand-build a context.
   */
  relayArtifactNotes?: (task: Task, relay: ArtifactNotesRelayInput) => Promise<ArtifactNotesRelayOutcome>;
  /**
   * The design guide's owner changes (#1510, `kangentic_design_guide`), kept in the app's settings
   * for every project. Optional because test suites hand-build a context.
   */
  designGuide?: {
    changes: () => DesignGuideChange[];
    /**
     * Save what `change` makes of the changes as they are now, and show the owner `summary`, in the
     * window of the task `taskId` too. False when the settings file could not be written.
     */
    save: (summary: string, change: (current: DesignGuideChange[]) => DesignGuideChange[], taskId?: string) => boolean;
    /** Whether the calling session is a Command Terminal, and whether its owner typed in this turn. */
    sourceOf: (sessionId: string) => Promise<DesignGuideSource>;
  };
  /**
   * Tear down a task whose rows are gone or going. `sessionIds` are its session
   * records', read before they were deleted: nothing else names its session
   * folders once they are (`removeSessionFolders`).
   */
  onTaskDeleted: (task: Task, sessionIds: readonly string[]) => void;
  /**
   * Move a task across columns through the one move path. `message`, when
   * given, reaches the agent where the task lands once its turn ends, after the
   * destination column's own On task enter rows (`deliverMessageAfterMove`):
   * the move and its hand-off are one call, because a separate send cannot
   * reach a session that is being suspended or spawned by the move itself.
   * `moverSessionId` names the task's own agent session that asked for the
   * move: a move that ends it lets its turn finish first.
   * `callerSessionId` names the session that made the call, whatever task it
   * runs, and decides whether the move counts as the owner's for a row's
   * Frequency. A Command Terminal's move does, and so does a call with no
   * caller session (a client outside Kangentic). Any other session's move does
   * when its current turn holds a message the owner typed (`turnStartedByOwner`).
   */
  onTaskMove: (
    input: TaskMoveInput,
    options?: { message?: string | null; moverIsTaskAgent?: boolean; moverSessionId?: string; callerSessionId?: string },
  ) => Promise<void>;
  /**
   * The task whose agent made this call (from the MCP request's caller
   * segment), or undefined for a caller with no task: an outside MCP client, a
   * Command Terminal, the phone. A running workflow lets a task's OWN agent
   * move it. Never taken from tool parameters, which the phone's board-tool
   * path passes straight through.
   */
  callerTaskId?: string | null;
  /**
   * The session that made this call (the MCP request's caller segment), on the
   * same terms as `callerTaskId`. Unset for the phone.
   */
  callerSessionId?: string | null;
  /**
   * The calling agent's task, set only when the call named no project. A create
   * or a column change that names no board then means the board this task is on
   * (`requireBoard`). Apart from `callerTaskId`, which only some tools pass and
   * which says who may skip a guard: a call that names a project, its own
   * included, gets no such default. An id with no task row means no default.
   */
  ownBoardTaskId?: string | null;
  /**
   * Boards of this name in other projects, for the refusal that says which
   * project to pass. Optional because test suites hand-build a context.
   */
  findBoardsNamed?: (name: string) => BoardElsewhere[];
  /**
   * `'agent'` on a call an agent made through an MCP tool, set by the tool's
   * registration and never from its parameters. Unset for a person's call (the
   * phone's board tools), which the running-work guard leaves alone. A null
   * `callerTaskId` cannot stand in for this: a Command Terminal or an outside
   * MCP client has no task and is still an agent.
   */
  callerKind?: 'agent';
  /**
   * Who draws a design for this caller (`artifacts/design-roles.ts`), set by the
   * artifact tools' registration from the calling session. A `task_agent`'s
   * answers end on the line that sends a design to the task's Design agent, and
   * an `outside` caller's on the line that sends it to the task's own agent.
   * Unset for the phone, which gets no such line.
   */
  designRole?: DesignRole;
  /**
   * What ending this task's work would take away, read fresh. The guard asks it
   * before an agent's call ends another task's work (`running-work-guard.ts`).
   * `ownerProjectId` is the task's board, when it is not this context's.
   * Optional because test suites hand-build a context. An agent's call on a
   * context without it is refused, so a missing callback cannot switch the guard
   * off.
   */
  readTaskRunningWork?: (task: Task, ownerProjectId?: string) => Promise<TaskRunningWork>;
  /**
   * Whether the task has a session that runs or is on its way, which its row
   * names only once it has started. Optional because test suites hand-build a
   * context.
   */
  hasLiveOrStartingSession?: (taskId: string) => boolean;
  /**
   * Whether the owner has said yes, in the calling session's conversation, to
   * resetting these tasks (`src/main/running-work-approval/`). Optional because
   * test suites hand-build a context; without it the reset is refused.
   */
  resolveOwnerApproval?: (callerSessionId: string, tasks: readonly ApprovalTask[]) => Promise<OwnerApproval>;
  /**
   * When a session's current turn began as work, never moved by a plan
   * approval (`SessionManager.workTurnStartedAt`), or null when unknown. A
   * task's own agent asking for "next" is refused when the task left the column
   * that turn began in. Optional because test suites hand-build a context;
   * absent reads as unknown, which refuses nothing.
   */
  getSessionTurnStartedAt?: (sessionId: string) => number | null;
  /**
   * Set to `'phone'` by the phone's board-tool path, which calls these
   * handlers directly, and unset for every MCP call. Only for naming the caller
   * in a log line; never a permission.
   */
  via?: 'phone';
  /**
   * Files a phone uploaded, already resolved against the phone's own device and
   * this project by the bridge's board-tool handler, which is the only place
   * that sets this. `create_task`, `update_task` and the two backlog handlers
   * store them beside any `attachments`. `buildCommandContextForProject` never
   * sets it, so an MCP caller cannot name another device's upload: the binding
   * is enforced in the bridge because `via` is no permission.
   */
  stagedAttachments?: PreparedAttachments['ready'];
  /**
   * The page open in the caller's own browser, read by the
   * `kangentic_artifact_original` registration before its handler runs. It is
   * never a parameter: an agent cannot name what its own browser shows.
   */
  capturedOriginal?: OriginalInput;
  /**
   * The page open in the caller's own browser, read into a design kit by the
   * `kangentic_artifact_kit` registration before its handler runs, or why it
   * could not be read. Like `capturedOriginal`, never a parameter.
   */
  capturedKit?: { ok: true; url: string; kit: PageKit } | { ok: false; detail: string };
  /**
   * Where `kangentic_artifact_picture` writes its PNG: the caller's capture folder inside its
   * working directory, copied to the host for a remote project. Set by that registration only.
   */
  savePicture?: (png: Buffer) => Promise<DeliveredCapture>;
  /**
   * Tasks were re-sequenced WITHIN one column. Distinct from `onTaskMove`
   * because a reorder changes no task's column, session or worktree. It must
   * not go through `handleTaskMove`, which aborts any in-flight move for the
   * task before it takes the lock and would therefore kill a user's concurrent
   * cross-column drag of the same card. In a column with an agent limit the
   * order is its line, so the implementation re-checks the queue.
   *
   * Takes the column and the ids in their new order, so the push can name the
   * column rather than an arbitrary card.
   */
  onTasksReordered: (swimlane: Swimlane, orderedTaskIds: string[]) => void;
  /**
   * Which tasks hold a slot in their column and which wait for one, read fresh.
   * A tool that reports or takes a place in a column with an agent limit uses
   * it to speak of the order the board draws. Optional because test suites
   * hand-build a context; without it every column reads in position order.
   */
  readRunGroups?: () => RunGroupOf;
  /**
   * Also used for a newly CREATED column: both mean "this board's columns changed".
   *
   * `previous` is the pre-edit row, and the implementation needs it to work out
   * what actually changed for each task in the column (a model/effort delta to
   * inject, an `auto_spawn` flip to reconcile). Omitted or null for a create,
   * which has no tasks to reconcile.
   *
   * Returns why `kangentic.json` was not written, or null. The change is in the
   * database either way; a handler appends the reason with `boardFileNote` so
   * the agent does not report a save that never reached the team's file.
   */
  onSwimlaneUpdated: (swimlane: Swimlane, previous?: Swimlane | null) => string | null;
  /**
   * A column was deleted. Separate from `onSwimlaneUpdated` only because the
   * caller passes a pre-delete snapshot of a row that no longer exists.
   *
   * Like the update callback, the implementation MUST write back to
   * `kangentic.json`: the file re-seeds the DB on project open, so a delete that
   * skips the write-back is silently undone the next time the project is opened.
   * Returns why it was not written, or null, as `onSwimlaneUpdated` does.
   */
  onSwimlaneDeleted: (swimlane: Swimlane) => string | null;
  onBacklogChanged: () => void;
  onLabelColorsChanged: (colors: Record<string, string>) => void;
  /**
   * Re-run ONE automation against a task's CURRENT state.
   *
   * A callback rather than something the handler does itself, for the same
   * reason `onTaskMove` is one: it takes the task lock, builds a transition
   * engine, and can type at a live agent, none of which a DB-only command
   * handler has access to. The production builder points it at the same
   * `runAutomationAgain` the failure toast's Run again action uses, so the two
   * cannot diverge about what a re-run means.
   *
   * Optional because ~23 test suites hand-build a context; the tool refuses
   * with a plain message when it is absent rather than throwing.
   */
  onRunAutomation?: (automationId: string, taskId: string) => Promise<AutomationRunAgainResult>;
  /**
   * What the Knowledge Graph knows about some tasks (the summary, the commits
   * linked to each, the files its sessions changed), for the task reads, or
   * `indexOn: false` while the index is switched off. Read in the retrieval
   * worker, so it answers asynchronously. Optional because test suites
   * hand-build a context; without it the reads print no knowledge.
   */
  readTaskKnowledge?: (taskIds: string[]) => Promise<TaskKnowledgeRead> | TaskKnowledgeRead;
  /**
   * Every task's lifetime session summary, keyed by task id, read in the
   * retrieval worker (it aggregates every session row). Optional because test
   * suites hand-build a context; without it the handlers read it themselves.
   */
  listSessionSummaries?: () => Promise<Record<string, SessionSummary>>;
  /**
   * The app-wide agent slots on this computer, across every project: agents running or
   * starting, agents queued, and the cap the queue holds them to (null when the Agent queue
   * switch is off and there is no limit). `kangentic_board_summary` prints it so an agent reads
   * the live cap instead of guessing it from the docs' default (#1409). Optional because test
   * suites hand-build a context; absent, the line is left out.
   */
  readAgentSlots?: () => AgentSlotsReading;
  /**
   * The completed task view's report for one task (`readTaskReport`), for
   * `get_task_report`. Takes the task's UUID, never a display id. Optional
   * because test suites hand-build a context; without it the tool refuses
   * with a plain message.
   */
  readTaskReport?: (taskId: string, options: TaskReportReadOptions) => Promise<TaskReport>;
  /**
   * What the task changed, read from git (`readTaskChanges`, the view's
   * Changes tab and Files card), for `get_task_report`. Takes the task's
   * UUID. Throws when git cannot be read. Optional for the same reason as
   * `readTaskReport`.
   */
  readTaskChanges?: (taskId: string) => Promise<GitTaskChangesResult>;
}

/** What `readTaskRunningWork` found in a task's worktree. */
export type TaskWorktreeRead =
  | { readable: false }
  | { readable: true; branch: string | null; baseBranch: string; commitsNotOnBase: number | null; uncommittedFiles: number };

/** A task's running work: an agent, and what its worktree holds. */
export interface TaskRunningWork {
  /** A running or queued session, or a spawn still in flight. */
  liveAgent: boolean;
  /** Null for a task with no worktree on disk. */
  worktree: TaskWorktreeRead | null;
}

/** The index's knowledge of some tasks, as `readTaskKnowledge` returns it. */
export type TaskKnowledgeRead =
  | { indexOn: false }
  | { indexOn: true; summariesOn: boolean; byTask: Map<string, TaskKnowledge> };

export interface CommandResponse {
  success: boolean;
  data?: unknown;
  error?: string;
  message?: string;
  /** A picture the agent sees in the answer itself, beside `message` (`callHandler`). */
  picture?: { base64: string; mimeType: 'image/png' | 'image/jpeg' };
}

/**
 * Handlers may be sync or async. Most are sync (DB-only operations via the
 * synchronous better-sqlite3 driver), but some need to await I/O - e.g.
 * `get_transcript`'s structured branch reads Claude Code's native session
 * JSONL from disk, and `create_task` probes git for a branch conflict before
 * writing its row.
 *
 * Every consumer awaits: `runHandler` (mcp-http/handler-helpers.ts), the mobile
 * bridge's board-tool handler, and the devtools command proxy. The file-based
 * CommandBridge that once required sync handlers to dispatch inline is gone.
 *
 * Do not narrow this back to `CommandResponse` without first migrating
 * every async handler.
 */
export type CommandHandler = (
  params: Record<string, unknown>,
  context: CommandContext,
) => CommandResponse | Promise<CommandResponse>;
