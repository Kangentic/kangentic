import { useCallback, useMemo } from 'react';
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { useSessionStore } from '../stores/session-store';
import { shownActivitySessionId } from '../stores/session-store/design-agent-session';
import { useBoardStore } from '../stores/board-store';
import type { Session, SessionUsage, ActivityState, SessionDisplayState, SwimlaneRole } from '../../shared/types';
import type { SessionLifecyclePhase } from '../../shared/sessions/session-resume-eligibility';

// ---------------------------------------------------------------------------
// Unified task progress derivation
//
// Single system that answers "what is this task doing right now?" for both
// the board card and the terminal overlay. Replaces the previously scattered
// logic across session-display-state.ts, TaskCard.tsx (deriveInitializingLabel),
// and TerminalTab.tsx (deriveOverlayLabel).
//
// Display lifecycle:
//   preparing → running → exited
//                       → suspended
//
// - preparing:    Pre-session phase (worktree creation, branch checkout)
// - running:      Agent CLI active (usage data optional)
// - queued:       Waiting for a concurrency slot
// - suspended:    Session paused
// - exited:       PTY process terminated
// - none:         No session, no progress
// ---------------------------------------------------------------------------

/**
 * Derive the terminal overlay label. Extends the initializing label with
 * swimlane auto_command support (shows the command text instead of generic).
 * Priority chain (highest first):
 *   1. Pending command label (explicit invocation text)
 *   2. Resuming session ("Resuming agent...")
 *   3. Swimlane auto_command (shows the command itself)
 *   4. Default ("Starting agent...")
 */
function deriveOverlayLabel(
  pendingCommandLabel: string | null | undefined,
  isResuming: boolean,
  autoCommand: string | null | undefined,
): string {
  if (pendingCommandLabel) return pendingCommandLabel;
  if (isResuming) return i18n._(msg`Resuming agent...`);
  if (autoCommand) return autoCommand;
  return i18n._(msg`Starting agent...`);
}

/**
 * Pure derivation of display state from raw task/session data.
 * Centralizes all progress state logic into one priority chain.
 *
 * Priority (highest to lowest):
 *   1. Spawn progress label (main process push during worktree/git I/O)
 *   2. Session-based display state (queued, initializing, running, etc.)
 *   3. None (no session, no progress)
 */
// ---------------------------------------------------------------------------
// Display-kind classification (compile-enforced)
//
// Consumers used to ask "which kind is this?" with chains of string-literal
// comparisons, e.g. the task-detail body's terminal gate:
//
//   sessionId && kind !== 'queued' && kind !== 'suspended'
//
// A denylist like that silently ADOPTS every kind added later, which is exactly
// how a restore came to paint the outgoing session's dead terminal: the moment
// an in-flight spawn label started resolving to 'preparing', a gate that had
// never heard of it matched. The failure is invisible - no type error, no test,
// just the wrong face.
//
// Both tables below are `satisfies Record<SessionDisplayState['kind'], ...>`, so
// adding a kind to the union fails `npm run typecheck` until every consumer has
// been told what to do with it. Same mechanism as ACTIVITY_DISPOSITION in
// shared/activity-engine/activity-state.ts (see .claude/rules/activity-state-classification.md).
// ---------------------------------------------------------------------------

/** Which face the task-detail body paints. */
export type TaskDetailSurface =
  /** The xterm for the task's session, live or finished (its scrollback). */
  | 'terminal'
  /** Spinner + spawn phase label: work is happening, no session to show yet. */
  | 'launch-overlay'
  /** Waiting for a concurrency slot. */
  | 'queued-placeholder'
  /** Offer to restart a session that is genuinely parked. */
  | 'resume-prompt'
  /** Nothing session-shaped to show; the body falls through to its other faces. */
  | 'inert';

const TASK_DETAIL_SURFACE = {
  // A session exists and is producing output (its boot noise included).
  running: 'terminal',
  initializing: 'terminal',
  // An agent that has finished keeps its terminal. The scrollback is the only
  // record of WHY it exited, and this window is the only surface that shows it:
  // the bottom panel's tab set is `status === 'running'` (panel-sessions.ts), so
  // an exited session has no tab either. 'inert' here sends the user to "No
  // active session" with the output still on disk but nowhere to read it.
  exited: 'terminal',
  // Pre-session work. NOTE: during a restore the outgoing session's id is still
  // on the row, so this must not fall through to 'terminal' or the user watches
  // a dead shell while the agent is being restored.
  preparing: 'launch-overlay',
  queued: 'queued-placeholder',
  suspended: 'resume-prompt',
  none: 'inert',
} satisfies Record<SessionDisplayState['kind'], TaskDetailSurface>;

// ---------------------------------------------------------------------------
// Lane classification (compile-enforced)
//
// Whether a column's tasks can hold a session at all. A To Do task never does:
// main clears `session_id` and tears the session down on every move into a
// todo-role column (task-move.ts), and both spawn chokepoints refuse the role
// (agent-spawn.ts), so a session row the renderer still holds for such a task
// is stale by definition. The task moved to To Do in #661 kept an `exited` row
// whose usage entry filled a context bar under a black terminal, and every
// consumer that asked "is there anything session-shaped here?" said yes.
//
// `satisfies Record<SwimlaneRole, boolean>` makes a new role fail typecheck
// until it is classified, like the display-kind tables below. A custom column
// (`role: null`) holds sessions, and so does an unknown lane (`undefined`, a
// monitor-hosted detail whose lane list has not loaded): the conservative
// answer, since a wrong "no" hides a live terminal.
// ---------------------------------------------------------------------------

const LANE_HOLDS_SESSION = {
  todo: false,
  done: true,
} satisfies Record<SwimlaneRole, boolean>;

/**
 * Whether a task in a lane with this role can hold a session.
 *
 * Not the same question as `laneMaySpawn` in `src/main/ipc/helpers/agent-spawn.ts`,
 * which gates whether a lane may START an agent and so refuses BOTH roles in
 * `NEVER_AUTO_SPAWN_ROLES`. The two deliberately disagree about `done`: a Done
 * column never spawns a new agent, but a Done task keeps its finished row so its
 * scrollback and summary stay readable. Do not unify them.
 */
export function laneHoldsSession(laneRole: SwimlaneRole | null | undefined): boolean {
  // The `?? true` is for a role the type system never sees (a row read before
  // `narrowSwimlaneRole` ran): unknown means "holds", never "hide".
  return laneRole == null ? true : (LANE_HOLDS_SESSION[laneRole] ?? true);
}

/**
 * Whether a display kind is backed by a LIVE session row, as opposed to a
 * stale row or a label.
 *
 * This is what bounds the lane override below. The renderer's board `tasks`
 * can lag main: a move made through `tasks.move` without the board store's
 * optimistic write (an agent-driven move, an MCP move, a raw IPC call) leaves
 * the card on its old lane until the next `loadBoard()`, while main has
 * already moved the task AND spawned its agent. Suppressing on the lane alone
 * therefore blanked a live terminal for that whole window, which is the same
 * "the board list lags main" hazard that rules out a lane-based reconciler in
 * the store (see .claude/rules/session-replica-contract.md).
 *
 * A live row is main's own truth, arriving by push, so it outranks a lane read
 * from a list that may be behind. Everything else defers to the lane: an
 * `exited` or `suspended` row, or a `preparing` label with no live session, is
 * exactly what a todo-role task holds when it is stale.
 */
const KIND_IS_LIVE_SESSION = {
  running: true,
  queued: true,
  initializing: true,
  // A spawn-progress LABEL, not a session row. Main clears it on a move into a
  // todo lane; a lingering one must not paint a launch overlay there.
  preparing: false,
  suspended: false,
  exited: false,
  none: false,
} satisfies Record<SessionDisplayState['kind'], boolean>;

/**
 * The task-detail face for a display kind in a lane. Total by construction.
 *
 * A lane that holds no session paints nothing session-shaped, UNLESS the kind
 * is backed by a live session row (see `KIND_IS_LIVE_SESSION`). The lane is a
 * required parameter so a call site cannot forget it and fall back to the kind
 * alone, which is how a To Do card came to open a dead terminal (#661).
 */
export function taskDetailSurfaceFor(
  kind: SessionDisplayState['kind'],
  laneRole: SwimlaneRole | null | undefined,
): TaskDetailSurface {
  if (!laneHoldsSession(laneRole) && !KIND_IS_LIVE_SESSION[kind]) return 'inert';
  return TASK_DETAIL_SURFACE[kind];
}

/**
 * Whether a task's window opens on its edit form: it has nothing session-shaped to show and is
 * not archived. A To Do task always does. The board card's click and the window's own mount both
 * ask this, so a task opens on the same face however it is opened.
 */
export function opensOnEditForm(
  kind: SessionDisplayState['kind'],
  laneRole: SwimlaneRole | null | undefined,
  archived: boolean,
): boolean {
  return taskDetailSurfaceFor(kind, laneRole) === 'inert' && !archived;
}

// Where a display kind sits in the session lifecycle. The phase type lives in
// src/shared so the one Pause / Resume rule (`sessionToggleOffer`) can take it.
const SESSION_LIFECYCLE_PHASE = {
  running: 'active',
  queued: 'active',
  initializing: 'active',
  preparing: 'active',
  suspended: 'paused',
  exited: 'ended',
  none: 'ended',
} satisfies Record<SessionDisplayState['kind'], SessionLifecyclePhase>;

/** The lifecycle phase of a display kind, the input `sessionToggleOffer` takes. */
export function sessionLifecyclePhase(kind: SessionDisplayState['kind']): SessionLifecyclePhase {
  return SESSION_LIFECYCLE_PHASE[kind];
}

/** True while the agent is working or starting: the Pause direction of a toggle. */
export function isActiveKind(kind: SessionDisplayState['kind']): boolean {
  return SESSION_LIFECYCLE_PHASE[kind] === 'active';
}

/**
 * True when the task has a session lifecycle to talk about (active or paused).
 * The complement of "never started / already finished".
 */
export function hasSessionLifecycle(kind: SessionDisplayState['kind']): boolean {
  return SESSION_LIFECYCLE_PHASE[kind] !== 'ended';
}

export function getTaskProgress(inputs: {
  session?: Session;
  usage?: SessionUsage;
  activity?: ActivityState;
  spawnProgressLabel?: string | null;
}): SessionDisplayState {
  const { session, usage, activity, spawnProgressLabel } = inputs;

  // Pre-session: spawn progress from main process (worktree creation, etc.).
  //
  // A SUSPENDED session does not suppress this. Main only emits a spawn label
  // while it is actively spawning or resuming right now, which is strictly
  // newer information than a record that was suspended earlier. Restoring a
  // task from Done is the case that made this obvious: the suspended record is
  // deliberately preserved for the resume, so the old `!session` test discarded
  // the label for the entire worktree-recreate and CLI-boot window and left the
  // card reading "Paused" with a manual "Resume session" button, while the
  // engine was already restoring the conversation behind it. The same stale
  // window hit any suspended task moved into an auto-spawn column.
  //
  // Only 'suspended' is overridden. A running/queued session owns its own
  // display, and a stale label must never mask a live agent.
  if (spawnProgressLabel && (!session || session.status === 'suspended')) {
    return { kind: 'preparing', label: spawnProgressLabel };
  }

  if (!session) return { kind: 'none' };

  switch (session.status) {
    case 'exited':
      return { kind: 'exited', exitCode: session.exitCode ?? 0, startBlockedReason: session.startBlockedReason ?? undefined };
    case 'suspended':
      return {
        kind: 'suspended',
        startBlockedReason: session.startBlockedReason ?? undefined,
        suspendedBy: session.suspendedBy ?? undefined,
      };
    case 'queued':
      return { kind: 'queued' };
    case 'running': {
      // Session is running - show as running regardless of usage data.
      // Usage enriches the display (model, cost, context %) but its
      // absence doesn't mean the agent isn't running.
      //
      // A running session is in one of three states: 'thinking', 'idle',
      // or 'permission' (waiting on user approval). When the renderer
      // has no cached value (brief startup window, HMR recovery gap
      // where syncSessions's snapshot didn't contain the session,
      // listener reattach race, orphaned DB row with no live engine
      // entry), we default to 'idle'. Defaulting to 'thinking' would
      // stick the spinner permanently for any of those cases; 'idle'
      // is the safer default because a real thinking session emits
      // events quickly and corrects itself.
      return {
        kind: 'running',
        activity: activity ?? 'idle',
        usage: usage ?? null,
      };
    }
  }
}

/**
 * React hook for TaskCard progress state. Subscribes to minimal store slices.
 * Replaces useSessionDisplayState + manual subscriptions.
 *
 * A running session whose turn ended reads as working while the task's Design agent works
 * (`shownActivitySessionId`). Only `activity` follows it, never `kind`: a menu acts on the
 * task's own session.
 */
export function useTaskProgress(taskId: string, sessionId: string | undefined): SessionDisplayState {
  const taskSession = useSessionStore(
    useCallback(
      (s: ReturnType<typeof useSessionStore.getState>) => {
        if (!sessionId) return undefined;
        // Every board card runs this selector on every session-store write, so the
        // linear scan below was O(cards x sessions) per activity push. The task
        // index answers the same question in one lookup for the normal case (the
        // caller's session IS the task's current session, which is how TaskCard
        // resolves it); the scan stays as the fallback for a caller asking about
        // some other session.
        const indexed = s._sessionByTaskId.get(taskId);
        if (indexed && indexed.id === sessionId) return indexed;
        return s.sessions.find((session) => session.id === sessionId);
      },
      [sessionId, taskId],
    ),
  );
  const usage = useSessionStore(
    useCallback(
      (s: ReturnType<typeof useSessionStore.getState>) =>
        sessionId ? s.sessionUsage[sessionId] : undefined,
      [sessionId],
    ),
  );
  const activity = useSessionStore(
    useCallback(
      (s: ReturnType<typeof useSessionStore.getState>) => {
        const shownSessionId = shownActivitySessionId(s, taskId, sessionId);
        return shownSessionId ? s.sessionActivity[shownSessionId] : undefined;
      },
      [sessionId, taskId],
    ),
  );
  const spawnProgressLabel = useSessionStore(
    useCallback(
      (s: ReturnType<typeof useSessionStore.getState>) =>
        s.spawnProgress[taskId] ?? null,
      [taskId],
    ),
  );
  return useMemo(
    () => getTaskProgress({
      session: taskSession,
      usage,
      activity,
      spawnProgressLabel,
    }),
    [taskSession, usage, activity, spawnProgressLabel],
  );
}

/**
 * The display kind of a task's current session, resolved the way the board
 * card resolves it (the task index, then `useTaskProgress`). For a surface that
 * holds a task id but no card view model: the Agent Monitor's row menu and the
 * Workflows canvas card menu.
 */
export function useTaskDisplayKind(taskId: string): SessionDisplayState['kind'] {
  const sessionId = useSessionStore(
    useCallback(
      (s: ReturnType<typeof useSessionStore.getState>) => s._sessionByTaskId.get(taskId)?.id,
      [taskId],
    ),
  );
  return useTaskProgress(taskId, sessionId).kind;
}

// ---------------------------------------------------------------------------
// Terminal overlay progress
// ---------------------------------------------------------------------------

export interface TerminalOverlayState {
  /** Label for the shimmer overlay (contextual text shown while CLI boots). */
  overlayLabel: string;
}

/**
 * React hook for TerminalTab overlay label. Consolidates the overlay label
 * derivation that was previously in TerminalTab.tsx (deriveOverlayLabel).
 *
 * Does NOT manage terminalReady state - that's a component-level lifecycle
 * concern (xterm init, firstOutput/usage gating) that stays local.
 */
export function useTerminalOverlay(taskId: string, sessionId: string): TerminalOverlayState {
  const isResuming = useSessionStore(
    useCallback(
      (s: ReturnType<typeof useSessionStore.getState>) =>
        s.sessions.find((session) => session.id === sessionId)?.resuming ?? false,
      [sessionId],
    ),
  );
  const pendingCommandLabel = useSessionStore(
    useCallback(
      (s: ReturnType<typeof useSessionStore.getState>) =>
        s.pendingCommandLabel[taskId] ?? null,
      [taskId],
    ),
  );
  const autoCommand = useBoardStore(
    useCallback(
      (s: ReturnType<typeof useBoardStore.getState>) => {
        const task = s.tasks.find((t) => t.session_id === sessionId);
        if (!task) return null;
        const swimlane = s.swimlanes.find((lane) => lane.id === task.swimlane_id);
        return swimlane?.auto_command ?? null;
      },
      [sessionId],
    ),
  );

  const overlayLabel = useMemo(
    () => deriveOverlayLabel(pendingCommandLabel, isResuming, autoCommand),
    [pendingCommandLabel, isResuming, autoCommand],
  );

  return { overlayLabel };
}
