import { useEffect, useLayoutEffect, useRef } from 'react';
import { useSessionStore } from '../../../stores/session-store';
import { findSessionForTask } from '../../../stores/session-store/session-index';
import { useTaskProgress, isActiveKind, hasSessionLifecycle, laneHoldsSession, sessionLifecyclePhase } from '../../../utils/task-progress';
import { isActive, requiresUserInteraction } from '../../../../shared/activity-engine/activity-state';
import { isLiveSessionStatus } from '../../../../shared/sessions/session-liveness';
import { isSessionToggleLive, sessionToggleOffer } from '../../../../shared/sessions/session-resume-eligibility';
import type { Task, Session, SwimlaneRole } from '../../../../shared/types';
import { agentWaitKind } from '../../board/agent-wait';
import { useTaskDetailHost } from './task-detail-host';

interface TaskSessionState {
  session: Session | null;
  displayState: ReturnType<typeof useTaskProgress>;
  canToggle: boolean;
  isSessionActive: boolean;
  isQueued: boolean;
  isSuspended: boolean;
  /** Running and the task's own agent is working (`ActivityState` `'thinking'`). */
  isThinking: boolean;
  /** Running and the task's own agent needs the user (`ActivityState` `'idle'`/`'permission'`). */
  isIdle: boolean;
  /** `isIdle` because its turn ended, not because it asks something. */
  turnEnded: boolean;
  /**
   * Whether the task has a non-terminal session state (running/queued/
   * initializing/preparing/suspended). Does NOT factor in a pending
   * suspend/resume transition - callers should OR this with `toggling`
   * to keep the dialog in large mode during the transition.
   */
  hasSessionContext: boolean;
  isInDone: boolean;
  canShowChanges: boolean;
}

/**
 * Derives the task-detail window's session-related view state and wires
 * the side effects around session lifecycle:
 *
 *   - Claims this session in `dialogSessionIds` so the bottom panel drops
 *     its TerminalTab before this window's terminal effects fire (one xterm
 *     per PTY). Uses useLayoutEffect so the swap is synchronous.
 *   - Emits a `terminal-panel-resize` event when the session status
 *     flips to `running` so the embedded xterm instance refits.
 *   - Emits a `terminal-panel-resize` event when `isEditing` toggles
 *     (the edit form changes the dialog's layout).
 *
 * Note: this hook intentionally does NOT compute `hasSessionContext`,
 * `canShowChanges`, etc. against `isEditing` - those decisions stay in
 * the dialog so edit mode can short-circuit layout choices.
 */
export function useTaskSessionState(input: {
  task: Task;
  isEditing: boolean;
  isArchived: boolean;
  isInTodo: boolean;
  currentSwimlaneRole: SwimlaneRole | null | undefined;
  /** The window is hidden-but-mounted (parked or retained) and hosts no xterm,
   *  so it must not claim the session: the bottom panel is free to show it. */
  dormant?: boolean;
}): TaskSessionState {
  // A lane that holds no session (To Do) resolves a STALE row to null: main
  // tears the session down on every move into it, so a row still keyed to such
  // a task is stale (#661). Resolving it here, at the one place the window
  // learns its session, is what makes every consumer agree at once - no
  // terminal claim, no reconcile probe, and Cancel / Save / Delete in
  // useTaskActions see the task as sessionless.
  //
  // A LIVE row is never suppressed, because the lane can be behind. The board's
  // `tasks` only move on a `loadBoard()`, so a move made without the board
  // store's optimistic write (an agent-driven or MCP move, a raw `tasks.move`)
  // leaves this window reading the OLD lane while main has already moved the
  // task and spawned its agent. Nulling then blanks a live terminal for that
  // whole window. Same hazard that rules out a lane-based reconciler in the
  // store; see .claude/rules/session-replica-contract.md.
  const holdsSession = laneHoldsSession(input.currentSwimlaneRole);
  // Live-preferring, never first-wins: main lists a stale suspended row ahead
  // of the live PTY when one has leaked, and taking the first match painted
  // the Resume overlay over a running agent while the board card, which
  // resolves through the index, showed it running.
  const session = useSessionStore((state) => {
    const resolved = findSessionForTask(state.sessions, input.task.id) ?? null;
    if (!resolved) return null;
    if (!holdsSession && !isLiveSessionStatus(resolved.status)) return null;
    return resolved;
  });
  const reconcileSession = useSessionStore((state) => state.reconcileSession);
  // The hosted task's own project, which for a monitor-hosted detail is not the
  // open board's (project-scoped-ipc.md).
  const { projectId: hostProjectId } = useTaskDetailHost();

  const displayState = useTaskProgress(input.task.id, session?.id);

  // Classified through the compile-enforced tables in task-progress.ts rather
  // than literal chains, so a new display kind cannot silently inherit either
  // answer (see the note above TASK_DETAIL_SURFACE).
  const isSessionActive = isActiveKind(displayState.kind);

  // The one Pause / Resume rule, shared with the card menu and the phone
  // (`sessionToggleOffer`). The header hides a Resume main would refuse (To
  // Do, Done, archived: a completed task in Done otherwise offers a Play button
  // that recreates the worktree Done deleted and spawns a live agent on a card
  // the board no longer shows), and keeps Pause, the only in-window stop for a
  // live session. A view that drifted to 'suspended' while main holds a live
  // PTY self-heals through the reconcile probe below, which flips
  // isSessionActive back to true and restores Pause.
  const canToggle = isSessionToggleLive(sessionToggleOffer({
    phase: sessionLifecyclePhase(displayState.kind),
    laneRole: input.currentSwimlaneRole,
    task: input.task,
  }));
  const isQueued = displayState.kind === 'queued';
  const isSuspended = displayState.kind === 'suspended';
  // Activity-while-running, of the task's own agent alone: the session control
  // pauses that agent, so it never shows the Designer's work as its own (#1526).
  // `displayState` mixes the two for the board card. With no activity reported
  // yet it is idle, as `getTaskProgress` reads it. Gated on the running kind so
  // initializing/preparing/queued/suspended fall through to the lifecycle icons
  // in the header.
  const ownActivity = useSessionStore((state) => (session ? state.sessionActivity[session.id] : undefined)) ?? 'idle';
  const isThinking = displayState.kind === 'running' && isActive(ownActivity);
  const isIdle = displayState.kind === 'running' && requiresUserInteraction(ownActivity);
  const turnEnded = isIdle && agentWaitKind(ownActivity, undefined) === null;
  const isInDone = input.currentSwimlaneRole === 'done';

  // Base session-context flag - excludes the "during-toggle transition"
  // compensation, which callers add in to keep the dialog large while
  // pendingAction is non-null.
  const hasSessionContext = !input.isArchived && hasSessionLifecycle(displayState.kind);

  // Show Changes button when the task isn't in a terminal column.
  // Works with or without a branch/worktree - tasks on main show uncommitted working tree changes.
  const canShowChanges = !input.isArchived && !input.isInTodo && !isInDone;

  // Claim this session for this detail window so the bottom panel drops its
  // TerminalTab BEFORE any terminal effects fire (one xterm per PTY).
  // useLayoutEffect runs synchronously after DOM mutations but before paint.
  // Each open window claims its own session; the claim is released on close.
  //
  // A dormant window releases the claim in the same synchronous commit that
  // drops its terminal (park), and re-claims in the commit that remounts it
  // (un-park), so the bottom panel and the window never both hold an xterm for
  // one PTY.
  const dormant = input.dormant === true;
  useLayoutEffect(() => {
    const sessionId = session?.id;
    if (!sessionId || dormant) return;
    useSessionStore.getState().claimDialogSession(sessionId);
    return () => useSessionStore.getState().releaseDialogSession(sessionId);
  }, [session?.id, dormant]);

  // Refit terminal when session resumes
  useEffect(() => {
    if (session?.status === 'running') {
      const id = setTimeout(() => {
        window.dispatchEvent(new Event('terminal-panel-resize'));
      }, 300);
      return () => clearTimeout(id);
    }
  }, [session?.status]);

  // Refit terminal when edit mode toggles
  useEffect(() => {
    if (!session) return;
    const id = setTimeout(() => {
      window.dispatchEvent(new Event('terminal-panel-resize'));
    }, 100);
    return () => clearTimeout(id);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on session.id intentionally; the full session object would refit on every unrelated session update
  }, [input.isEditing, session?.id]);

  // Proactively reconcile a 'suspended' view against main's registry on dialog
  // mount. The renderer cache can drift from the live PTY (HMR listener gap,
  // optimistic suspend in suspendSession, multi-session-per-task races). If
  // main reports the session is actually running, the store update swaps in
  // the live session and the dialog re-renders the active terminal. If main
  // confirms suspended (or no session at all), this is a no-op for the UI.
  //
  // Guarded by a ref keyed on (taskId, sessionId) so we probe at most once
  // per session per dialog mount. Re-probing on every status flap would be
  // a loop hazard since the probe itself updates session.status.
  const probedKeyRef = useRef<string | null>(null);
  useEffect(() => {
    if (!session) return;
    if (session.status !== 'suspended') return;
    const key = `${input.task.id}:${session.id}`;
    if (probedKeyRef.current === key) return;
    probedKeyRef.current = key;
    reconcileSession(input.task.id, hostProjectId).catch((error) => {
      // report-ok: main's IPC wrap reports a handler's rejection, and the window keeps the
      // paused view it already shows.
      console.warn('[useTaskSessionState] reconcile probe failed', error);
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on session.id/status only; the full session object would re-probe on every flap (loop hazard, see comment above)
  }, [session?.id, session?.status, input.task.id, reconcileSession, hostProjectId]);

  return {
    session,
    displayState,
    canToggle,
    isSessionActive,
    isQueued,
    isSuspended,
    isThinking,
    isIdle,
    turnEnded,
    hasSessionContext,
    isInDone,
    canShowChanges,
  };
}
