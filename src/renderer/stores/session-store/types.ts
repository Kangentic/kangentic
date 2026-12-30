import type {
  Session,
  SessionUsage,
  ActivityState,
  ActivityReason,
  AssistantMessageTrailEntry,
  SessionEvent,
  SpawnSessionInput,
} from '../../../shared/types';
import type { TaskChangesPanelSlice } from './task-changes-panel-slice';
import type { TransientSessionSlice } from './transient-session-slice';
import type { ShellPaneSlice } from './shell-pane-slice';
import type { RateLimitSnapshot } from '../../utils/rate-limit-window';
import type { ConversationTabRequest, QueueSnapshot } from '../../../shared/types';

/** A one-shot capture of a task's terminal scrollback viewport at the moment
 *  its conversation viewer was opened. See `pendingTuiAnchor` below. */
export interface PendingTuiAnchor {
  sessionId: string;
  visibleLines: string[];
  /** Do NOT gate the anchor's scroll position on this; see the anti-gate note
   *  on `TerminalScrollbackCapture.atBottom` (Claude's alt-screen TUI never
   *  moves real xterm scroll, so this is unreliable as a "user is at the tail"
   *  signal). */
  atBottom: boolean;
}

/**
 * The "core" session store state: every key that lives on the main
 * session-store.ts file (sessions, usage/activity/events, CRUD
 * methods, sync, UI hints, derived getters).
 *
 * The three extracted slices (transient-session, task-changes-panel,
 * usage-period) are composed on top via intersection in SessionStore
 * below. This split is imperfect: transient-session-slice reaches
 * into core's per-session dictionaries to scrub them on session kill.
 * The core shape must stay in sync with what transient-session-slice
 * references.
 */
export interface CoreSessionSlice {
  sessions: Session[];
  /** Derived O(1) lookup: taskId -> Session. Rebuilt whenever `sessions` changes. */
  _sessionByTaskId: Map<string, Session>;
  activeSessionId: string | null;
  detailTaskId: string | null;
  /** Whether the next task-detail window opened from `detailTaskId` should start
   *  in edit mode. Set alongside `detailTaskId` by `setDetailTaskId`; read once
   *  by the window-manager bridge when it opens the window. */
  detailTaskInitialEdit: boolean;
  /** The latest request to show a task's edit form, for a window that is already
   *  mounted. `detailTaskInitialEdit` and the Monitor's own flag reach only a
   *  window the request creates, and a task whose window is open, or parked
   *  behind a live Browser pane, never gets a new one. An event, not a value:
   *  every request writes a new object, and TaskDetailWindow subscribes and
   *  acts on the change, so a second Edit on the same task still arrives. */
  taskEditRequest: { taskId: string } | null;
  /** The open a card's Artifacts chip asked for, the one way besides the window's own button
   *  that shows a To Do task's Artifacts view. A new object on every chip open, null after any
   *  other open, so a later open never inherits it. A window this open creates reads it at mount
   *  and takes it; one already mounted, or parked, hears the change. */
  artifactsViewRequest: { taskId: string } | null;
  /** Clear `artifactsViewRequest` once the window it names has read it. */
  takeArtifactsViewRequest: (taskId: string) => void;
  /** The task whose board a user's open asked to see. A project switch that puts `detailTaskId`
   *  back raises none, so it leaves the board the user last had open. */
  taskBoardRequest: { taskId: string } | null;
  /** Take the request if it names this task. True once per open. */
  takeTaskBoardRequest: (taskId: string) => boolean;
  /** Sessions currently owned by an open task-detail window. Each window claims
   *  its own session; the bottom panel renders no terminal while this is
   *  non-empty (the panel and the windows are mutually exclusive terminal
   *  owners). Was a single scalar (`dialogSessionId`) when only one modal could
   *  be open; an array now that windows are modeless and stack. */
  dialogSessionIds: string[];
  /** Task ids whose detail is open in ANOTHER renderer (the detached Agent Monitor,
   *  or the main window as seen from a pop-out). Pushed by main, which is the only
   *  side that can see across renderers; already filtered to exclude our own.
   *
   *  `dialogSessionIds` answers "does a window in THIS renderer own the terminal",
   *  which is the right question for the focused set (we are the ones who would
   *  render the bytes). This answers the different question the bottom panel asks:
   *  "does a terminal exist for this session anywhere at all". Conflating them
   *  either let the panel mount a second xterm on a live PTY, or made main stream
   *  bytes to a renderer with nothing to paint them into. */
  remoteDetailTaskIds: string[];
  /** Sessions a paired phone holds a terminal-WANTING stream subscription for
   *  (not the list-only feed it keeps for every live session). Pushed by main's
   *  mobile bridge. The bottom panel renders a placeholder instead of an xterm
   *  for these: the resting park owns their grid (a phone mirrors it 1:1 and
   *  cannot escape a strip fit), so a panel xterm fitting them to its strip
   *  produced both the phone's sliver view and the panel's own mis-wrapped
   *  frames. A task-detail window still mounts a real terminal for them - the
   *  detail is the primary surface and its grid wins while it is open. */
  mobileTerminalStreamedSessionIds: string[];
  /** Destination project id captured at the FIRST frame of a project switch when that
   *  project has persisted detail windows (read synchronously from
   *  `config.workspaceByProject` before the deferred cold-path workspace restore runs). The
   *  bottom terminal panel ORs this into its `forceCollapsed` so it renders collapsed from
   *  frame one instead of flashing expanded-then-collapsed while the destination's detail
   *  windows are still mid-restore. Cleared once that restore completes. Project-scoped so a
   *  stale arm for a project we have already left is ignored, and a missed clear self-heals on
   *  the next switch. See `src/renderer/utils/terminal-force-collapse.ts`. */
  pendingDetailWindowsProjectId: string | null;
  /** True once a `syncSessions` has applied main's session list in this renderer. Until
   *  then `sessions` is the empty starting state, not a fact about any project, so the
   *  bottom panel's height snaps (no transition) when the first list lands instead of
   *  sliding open from its strip. */
  sessionsHydrated: boolean;
  /** When set, the Activity Log scrolls to the event with this `${sessionId}-${ts}` key
   *  on next mount/render, then the field is cleared. Set by the global session
   *  search palette when a hit is selected. */
  scrollToEventKey: string | null;
  /** The Kangentic session id whose conversation viewer should be open. Set by the
   *  search palette (conversation hit), the task-detail header's Conversation
   *  pill, and the task-detail kebab. The conversation window bridge opens/focuses
   *  a window for it, and mirrors the window's close back to null. Mirrors
   *  `detailTaskId` for the task-detail bridge. */
  conversationSessionId: string | null;
  /** One-shot: the tab the latest open asked for (a column, or All). The bridge
   *  hands it to the window and clears it here. Null leaves an open window's
   *  tab as it is. */
  conversationTab: ConversationTabRequest | null;
  /** Bumped by every non-null `setConversationSessionId`, so asking again for a
   *  conversation that is already open still reaches the bridge, which then
   *  focuses the window and switches its tab. */
  conversationRequestId: number;
  /** One-shot: the `TranscriptEntry.uuid` the conversation viewer should scroll to
   *  on next load, then clear (consumed via `onConsumedScroll`). Set alongside
   *  `conversationSessionId` by a conversation search hit. Transient nav signal. */
  scrollToTurnUuid: string | null;
  /** Cross-project handoff: a conversation the search palette wants opened AFTER a
   *  project switch. `useProjectSwitchEffect` consumes it once the destination
   *  project has loaded and forwards it to `setConversationSessionId`. Mirrors
   *  `_pendingOpenTaskId`. */
  _pendingOpenConversation: string | null;
  /** Cross-project handoff companion to `_pendingOpenConversation`: the turn to
   *  scroll to once the destination project has loaded. Kept separate because the
   *  project switch resets `scrollToTurnUuid`, which would otherwise drop it. */
  _pendingScrollToTurnUuid: string | null;
  /** One-shot: captured at `openTaskConversation` (`open-task-conversation.ts`) click time
   *  from the task's terminal (if any) - the visible scrollback lines and
   *  whether it was at the live tail. `ConversationWindow` matches this to a
   *  transcript turn (`tui-anchor.ts`) so the viewer opens centered there
   *  instead of always at the bottom, when the user had scrolled up in the
   *  TUI. Consumed only by the window whose anchor matches
   *  `conversationSessionId`; cleared on project switch; loses to an explicit
   *  `scrollToTurnUuid` navigation. */
  pendingTuiAnchor: PendingTuiAnchor | null;
  sessionUsage: Record<string, SessionUsage>;
  /**
   * Shared account-wide rate-limit snapshot. Rate limits are an account-wide
   * value, but each session only sees its own status.json updates, and a
   * session whose CLI has not refreshed its rate-limit info reports a stale
   * cached value. So the renderer keeps ONE snapshot that every ContextBar
   * reads, merged per window by `mergeRateLimitSnapshot`. A genuine rollover
   * (resetsAt advanced) is taken wholesale and an older window is ignored.
   * Within one fixed window (same `resetsAt`), the reset `generation` main
   * stamps is compared before the values: a free usage reset arrives as a
   * higher generation and replaces the held value, and a stale sibling's
   * pre-reset number carries a lower one and is ignored. Within one generation
   * `usedPercentage` only rises, so a lower report is stale and is rejected
   * instead of flip-flopping every bar. A window whose `resetsAt` has passed
   * is dropped, because Claude Code stops reporting a window once it resets
   * and a sibling's last report of it would otherwise linger. Provenance
   * (`capturedAt` / `sourceSessionId`) reflects the last report that actually
   * changed the merged result, so the tooltip's "Updated ..." time can lag an
   * identical repeat report - the deliberate price of preserving the snapshot's
   * object reference so a no-op report does not re-render every ContextBar.
   * Null until the first usage payload with `rateLimits` arrives.
   */
  latestRateLimits: RateLimitSnapshot | null;
  /** Sessions whose agent is on screen: its first text after the shell ran the
   *  spawn command, its first alt-screen entry, or its SessionStart hook (main's
   *  `markAgentReady`). The only signal that lifts a terminal's launch overlay. */
  sessionFirstOutput: Record<string, boolean>;
  sessionActivity: Record<string, ActivityState>;
  /**
   * Latest `ActivityReason` per session - kind + counts + currentTool.
   * Updated alongside `sessionActivity` from the `onActivity` push event.
   * Consumed by the TaskCard hover tooltip and the debug overlay.
   */
  sessionActivityReason: Record<string, ActivityReason>;
  /**
   * The agent's newest messages per session, oldest first, as main pushes
   * them on `session:messageTrail` (one line per message, already collapsed
   * and capped). The board card prints the newest few in its description
   * slot. Main is the keyset authority: it retains a trail after the session
   * exits and prunes it when the session leaves the registry.
   */
  sessionMessageTrails: Record<string, AssistantMessageTrailEntry[]>;
  sessionEvents: Record<string, SessionEvent[]>;
  /** Who is waiting for an agent slot and why, as main last reported it. */
  queueSnapshot: QueueSnapshot;
  /** Command label to show in the terminal overlay (e.g. "/code-review") keyed by task ID. */
  pendingCommandLabel: Record<string, string>;
  /** Spawn progress label from main process (e.g. "Fetching latest...") keyed by task ID. */
  spawnProgress: Record<string, string>;
  _pendingOpenTaskId: string | null;
  /** One-shot flag set by notification click for transient (Command Terminal) sessions. */
  _pendingOpenCommandTerminal: boolean;
  setPendingOpenCommandTerminal: (value: boolean) => void;

  syncSessions: () => Promise<boolean>;
  setPendingOpenTaskId: (id: string | null) => void;
  setDetailTaskId: (
    id: string | null,
    options?: { initialEdit?: boolean; artifactsView?: boolean },
  ) => void;
  /** Ask the window that already hosts this task, if any, to show its edit form. */
  requestTaskEdit: (taskId: string) => void;
  spawnSession: (input: Omit<SpawnSessionInput, 'startPath' | 'openingPrompt' | 'sessionIdCreation'>) => Promise<Session>;
  killSession: (id: string) => Promise<void>;
  // `projectId` on the four task-session mutations below is the task's own
  // project, captured where the user acted (project-scoped-ipc.md). A caller
  // hosting a task of another project (the Agent Monitor, the Workflows canvas)
  // must pass it; left out, it falls back to the open project.
  resetSession: (taskId: string, projectId?: string | null) => Promise<void>;
  suspendSession: (taskId: string, projectId?: string | null) => Promise<void>;
  resumeSession: (taskId: string, resumePrompt?: string, projectId?: string | null) => Promise<Session | null>;
  /**
   * The user opened this task, so main resumes it if the idle timeout paused it.
   * Nothing to wait on: a resume that starts arrives by push.
   */
  resumeOnOpen: (taskId: string, projectId?: string | null) => void;
  /**
   * Probe main's registry for the live session of `taskId` and reconcile
   * the renderer cache. If main returns a live Session (running/queued),
   * replace any stale row for the task with it. If main returns null
   * this is a no-op: legitimately suspended sessions also return null
   * because `reconcileTaskSessionRef` only counts running/queued as
   * live, and evicting on null would erase the Resume button for every
   * genuinely-paused dialog open. Returns the live session (or null).
   * Used by the task detail dialog on mount to self-heal a stale
   * 'suspended' view.
   */
  reconcileSession: (taskId: string, projectId?: string | null) => Promise<Session | null>;
  setActiveSession: (id: string | null) => void;
  /** User-gesture variant of setActiveSession. Updates state, persists the
   *  selection to AppConfig.lastActiveTaskByProject so it survives app restart
   *  and project switch, AND claims arrival focus for the chosen session (see
   *  utils/terminal-arrival-focus.ts) so the tab the user just clicked is the
   *  terminal that takes focus when it mounts. Used by tab-click handlers; the
   *  auto-select fallback in TerminalPanel uses setActiveSession directly so
   *  default picks neither overwrite the remembered value nor claim focus. */
  selectActiveSession: (id: string | null) => void;
  /** A task-detail window claims its session (one xterm per PTY: the panel drops
   *  it while a window owns it). Idempotent. */
  claimDialogSession: (sessionId: string) => void;
  /** A task-detail window releases its session on close/unmount. */
  releaseDialogSession: (sessionId: string) => void;
  /** Arm/disarm the "destination has detail windows pending restore" signal at a project
   *  switch. Pass the destination project id when it has persisted detail windows, or null to
   *  disarm. See `pendingDetailWindowsProjectId`. */
  setPendingDetailWindowsProjectId: (projectId: string | null) => void;
  setScrollToEventKey: (key: string | null) => void;
  setConversationSessionId: (id: string | null, tab?: ConversationTabRequest | null) => void;
  setScrollToTurnUuid: (uuid: string | null) => void;
  setPendingOpenConversation: (id: string | null) => void;
  setPendingScrollToTurnUuid: (uuid: string | null) => void;
  setPendingTuiAnchor: (anchor: PendingTuiAnchor | null) => void;
  upsertSession: (session: Session) => void;
  updateSessionStatus: (id: string, updates: Partial<Session>) => void;
  /**
   * Forget a session main has removed from its registry (the
   * `sessions.onRemoved` push): drop its row, the index entry, and every
   * per-session map entry keyed on its id. A no-op that returns the same state
   * reference when this renderer holds nothing for the id. This is the one
   * writer that can take a row OUT on a push; `upsertSession` can only put one
   * in, which is why a removal must never arrive on the status channel.
   */
  removeSession: (sessionId: string) => void;
  updateUsage: (sessionId: string, data: SessionUsage) => void;
  markFirstOutput: (sessionId: string) => void;
  updateActivity: (sessionId: string, state: ActivityState, reason?: ActivityReason) => void;
  updateMessageTrail: (sessionId: string, entries: AssistantMessageTrailEntry[]) => void;
  addEvent: (sessionId: string, event: SessionEvent) => void;
  batchUpdateUsage: (entries: Map<string, SessionUsage>) => void;
  batchAddEvents: (entries: Array<{ sessionId: string; event: SessionEvent }>) => void;
  clearEvents: (sessionId: string) => void;
  setPendingCommandLabel: (taskId: string, label: string) => void;
  clearPendingCommandLabel: (taskId: string) => void;
  setSpawnProgress: (taskId: string, label: string | null) => void;

  getRunningCount: () => number;
  getQueuedCount: () => number;
  setQueueSnapshot: (snapshot: QueueSnapshot) => void;
  /** Re-read the line from main: on boot and after a Fast Refresh. */
  syncQueueSnapshot: () => Promise<void>;
}

export type SessionStore = CoreSessionSlice & TaskChangesPanelSlice & TransientSessionSlice & ShellPaneSlice;
