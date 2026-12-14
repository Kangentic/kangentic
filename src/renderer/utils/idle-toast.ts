import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import type { ActivityReason, ActivityState } from '../../shared/types';
import { requiresUserInteraction } from '../../shared/activity-engine/activity-state';
import { agentWaitKind } from '../components/board/agent-wait';
import type { ToastVariant } from '../stores/toast-store';

export interface IdleToastInput {
  state: ActivityState;
  /** What this session's state was before the push, so a reason-only refresh can be
   *  told from a real transition. `session:activity` carries both: main emits it on
   *  a state change AND when only the reason's kind moves mid-turn, roughly 180 of
   *  the latter against 3 of the former across a long turn. Undefined for a session
   *  the store has not seen yet, which is a first sighting, not a no-op. */
  previousState: ActivityState | undefined;
  /** `config.notifications.toasts.onAgentIdle`. */
  enabled: boolean;
  /** The session belongs to the project whose board is open. A toast about a
   *  background project would name a task the user cannot see. */
  isCurrentProject: boolean;
  /** A Command Terminal. Its shell returning to a prompt is not an agent waiting
   *  on anyone, and it has no task to open. */
  transient: boolean;
  /** `derivePanelSessions().owned.has(sessionId)` - a task-detail window, the
   *  in-app or detached Agent Monitor, or a streaming phone is already rendering
   *  this terminal, so the user can see the agent stop without being told. */
  ownedByDetailSurface: boolean;
  /** Undefined when the board store has no row for the session's task yet. */
  taskTitle: string | undefined;
  /** Fallback label when there is no task row. */
  sessionIdShort: string;
  /** `endsOwnCallTurn(reason)`: the idle ends the turn that moved its own task or paused its own workflow. */
  endsOwnCall: boolean;
  /** The push's reason, which names what a permission wait is for. */
  reason: ActivityReason | null | undefined;
  /** The task is in a running workflow, whose step check judges every turn end. */
  inRunningWorkflow: boolean;
}

/**
 * Whether an idle ends the turn in which the session moved its own task or
 * paused its own workflow, as main flags it while that call takes effect. That
 * turn belongs to the call, which usually ends the session moments later, so
 * the idle raises no toast and takes no focus.
 */
export function endsOwnCallTurn(reason: ActivityReason | null | undefined): boolean {
  return reason != null && 'inOwnCall' in reason && reason.inOwnCall === true;
}

export interface IdleToastResult {
  title: string;
  message: string;
  variant: ToastVariant;
  /** False when the label came from `sessionIdShort`: there is no board row to
   *  open, so the caller gives the card nothing to open. */
  hasTask: boolean;
}

/**
 * Given a session activity change, decide whether an in-app toast should say the
 * agent has stopped and is waiting on the user.
 *
 * This is the toast half of one event. The desktop half lives in main
 * (`src/main/notifications/desktop-notifier.ts`) and fires on the opposite
 * condition: it notifies only when the window is unfocused or a different project
 * is active, because it exists for when the user is away. The toast covers the
 * case the desktop notification deliberately skips - the user is here, on this
 * project, but is not looking at this particular agent.
 */
export function resolveIdleToast(input: IdleToastInput): IdleToastResult | null {
  const {
    state,
    previousState,
    enabled,
    isCurrentProject,
    transient,
    ownedByDetailSurface,
    taskTitle,
    sessionIdShort,
    endsOwnCall,
    reason,
    inRunningWorkflow,
  } = input;

  if (!enabled) return null;
  if (endsOwnCall) return null;
  // The step check says itself when the agent waits on the user or the task
  // stalls, so a plain "Agent finished" would only be noise, as on the desktop
  // half (`isWorkflowStepTask` in desktop-notifier.ts).
  // activity-state-ok: granular, only the idle half is the step check's, and a prompt still toasts.
  if (state === 'idle' && inRunningWorkflow) return null;

  // The edge into "waiting on the human", taken through the shared classifier
  // rather than a state literal (.claude/rules/activity-state-classification.md).
  // Using the bucket also gets 'permission' -> 'idle' right: the agent asked for
  // approval and then ended its turn, but the user was already interacting with
  // it, so that is not a new call for attention.
  //
  // This is the whole defence against the reason-only refreshes that ride the
  // same channel. A level check here would toast roughly 180 times per turn.
  if (!requiresUserInteraction(state)) return null;
  if (requiresUserInteraction(previousState)) return null;

  if (!isCurrentProject) return null;
  if (transient) return null;
  if (ownedByDetailSurface) return null;

  // A missing task row is NOT a reason to stay silent. The board's `tasks` only
  // reload on `loadBoard()`, so a task an agent or the MCP server created can
  // spawn, run, and go idle before this renderer has ever seen it. Fall back to a
  // short session id the way the crash toast does, and let the caller leave the
  // card with nothing to open, since there is no row to open.
  // Quotes go around a real title only, matching the crash toast: a bare session
  // id fragment in quotes reads like a name the user should recognize. Each
  // shape is its own message, so the quotes sit inside the sentence a
  // translator sees.

  const hasTask = taskTitle !== undefined;
  // A permission wait says what it waits for, in the desktop notification's
  // words: a question, an approval (a tool or a plan), or, when the agent did
  // not report the kind, only that it needs the user.
  const waitKind = agentWaitKind(state, reason);
  if (waitKind === 'question') {
    const message = taskTitle !== undefined
      ? i18n._(msg`"${{ taskTitle }}" is asking you a question.`)
      : i18n._(msg`${{ sessionIdShort }} is asking you a question.`);
    return { title: i18n._(msg`Agent has a question`), message, variant: 'warning', hasTask };
  }
  if (waitKind === 'approval') {
    const message = taskTitle !== undefined
      ? i18n._(msg`"${{ taskTitle }}" is waiting for your approval.`)
      : i18n._(msg`${{ sessionIdShort }} is waiting for your approval.`);
    return { title: i18n._(msg`Agent needs your approval`), message, variant: 'warning', hasTask };
  }
  // A wait of unknown kind and a finished turn share the body; the title tells them apart.
  const message = taskTitle !== undefined
    ? i18n._(msg`"${{ taskTitle }}" is waiting on you.`)
    : i18n._(msg`${{ sessionIdShort }} is waiting on you.`);
  if (waitKind === 'unknown') {
    return { title: i18n._(msg`Agent needs your input`), message, variant: 'warning', hasTask };
  }
  return { title: i18n._(msg`Agent finished`), message, variant: 'info', hasTask };
}
