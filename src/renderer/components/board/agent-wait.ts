import type { ActivityReason, ActivityState, PermissionWaitKind, SessionDisplayState } from '../../../shared/types';
import { isActive, requiresUserInteraction } from '../../../shared/activity-engine/activity-state';
import type { ActivityMarkName } from '../ActivityMark';

/**
 * What an agent waiting on the user is waiting for, as every surface that
 * draws an agent's activity mark tells it: the kind the agent reported, or
 * `'unknown'` when its wait carries none (an agent that does not report it, or
 * a reason that has not arrived yet).
 */
export type AgentWaitKind = PermissionWaitKind | 'unknown';

/** The five marks an agent session wears: working, or one of the four waits. */
export type AgentActivityMarkName = Extract<ActivityMarkName, `agent-${string}`>;

/**
 * The mark each wait draws. An unknown kind takes the question's bubble, the
 * general "waiting on your answer", the same way its desktop notification
 * falls back to "Agent needs your input". A lookup rather than comparisons, so
 * the kind names never read as activity bucketing.
 */
const WAIT_MARKS: Record<AgentWaitKind, AgentActivityMarkName> = {
  question: 'agent-question',
  approval: 'agent-approval',
  unknown: 'agent-question',
};

/**
 * The kind of the permission wait `activity` and `reason` describe, or null
 * when the session is not in one (working, a finished turn, nothing reported).
 *
 * The state decides that a wait is open, the reason only what it is for, since
 * the reason can lag the state (the web demo seeds states with no reason, and a
 * resync can deliver one before the other).
 */
export function agentWaitKind(
  activity: ActivityState | null | undefined,
  reason: ActivityReason | null | undefined,
): AgentWaitKind | null {
  // activity-state-ok: granular, a permission wait draws its own mark; the
  // idle-vs-active bucket is still requiresUserInteraction's.
  if (activity !== 'permission') return null;
  // activity-state-ok: reads the reason's own kind to take its waitKind field.
  if (reason?.kind === 'permission' && reason.waitKind) return reason.waitKind;
  return 'unknown';
}

/**
 * Has the board stopped this session's card: the agent finished, and nothing
 * will move it until a person acts? Main sets the flag, and only on an idle
 * reason, so a working or prompting agent never reads as stopped.
 */
export function isStoppedReason(reason: ActivityReason | null | undefined): boolean {
  // activity-state-ok: reads the reason's own kind to take its stopped field.
  return reason?.kind === 'idle' && reason.stopped === true;
}

/**
 * The mark an agent session wears for `activity`: the working ring, or for a
 * session that needs the user the envelope (a finished turn), the pennant (a
 * finished turn the board has stopped on, or a stalled workflow task with no
 * running agent, `isStallFlagged`), the speech bubble (a question, or a wait of
 * unknown kind) or the quartered shield (a tool or plan to approve).
 * Every surface that draws an agent's mark asks this one
 * function, so the board card, the Workflows views and the Agent Monitor
 * cannot draw the same wait two ways.
 *
 * The sidebar count and the Monitor's Idle tile do not ask it: they keep one
 * envelope for all four waits.
 */
export function agentActivityMark(
  activity: ActivityState | null | undefined,
  reason: ActivityReason | null | undefined,
): AgentActivityMarkName {
  if (isActive(activity ?? undefined)) return 'agent-working';
  const waitKind = agentWaitKind(activity, reason);
  if (waitKind) return WAIT_MARKS[waitKind];
  return isStoppedReason(reason) ? 'agent-stopped' : 'agent-idle';
}

/** What a task's title-row mark shows for its session's display state. */
export interface TitleRowMark {
  /** The mark to draw while `isIdle` or `isThinking`. */
  mark: AgentActivityMarkName;
  /** A running session whose agent is working, or a task whose Design agent works with no session of its own running. */
  isThinking: boolean;
  /** A running session waiting on the user (idle or permission). */
  isIdle: boolean;
  /** The tone class the mark takes: working green, or the amber of a wait. */
  toneClass: 'text-active' | 'text-attention';
}

/**
 * The mark a task's board card draws in its title row, from the card's own
 * display state (`getTaskProgress`). The bottom panel's session tab asks this
 * same function with the same state, so a tab can never show a state its card
 * does not. A running session is always working or waiting: `getTaskProgress`
 * reads a session with no activity yet as idle. With no session running, a card
 * still shows its Design agent at work (`designAgentWorks`).
 */
export function titleRowMark(
  displayState: SessionDisplayState,
  reason: ActivityReason | null | undefined,
  designAgentWorks = false,
): TitleRowMark {
  const running = displayState.kind === 'running';
  if (!running && designAgentWorks) {
    return { mark: 'agent-working', isThinking: true, isIdle: false, toneClass: 'text-active' };
  }
  const isThinking = running && isActive(displayState.activity);
  const isIdle = running && requiresUserInteraction(displayState.activity);
  return {
    mark: agentActivityMark(running ? displayState.activity : undefined, reason),
    isThinking,
    isIdle,
    toneClass: isThinking ? 'text-active' : 'text-attention',
  };
}

/**
 * Does a stalled task in this state wear the pennant? Every state is listed, so
 * a new one fails typecheck until someone decides. A running agent's mark
 * already says, through its own reason (`isStoppedReason`), whether the board
 * has stopped it, and a person who just answered a stalled task sees it working.
 */
const STALL_FLAGGED_IN: Record<SessionDisplayState['kind'], boolean> = {
  none: true,
  preparing: true,
  initializing: true,
  queued: true,
  suspended: true,
  exited: true,
  running: false,
};

/**
 * Does a workflow task's card wear the pennant because its running workflow
 * stalled on it? Only with no agent running, whatever became of it: paused
 * while idle, exited, or never started.
 */
export function isStallFlagged(displayState: SessionDisplayState, stalled: boolean): boolean {
  return stalled && STALL_FLAGGED_IN[displayState.kind];
}

/** The reason a stall-flagged card's mark is described by: a stop, so it is named "Stopped" and has no tip. */
const STALLED_REASON: ActivityReason = { kind: 'idle', since: 0, stopped: true };

/** What a card's title row draws: the mark, the reason it is described by, and whether it draws one at all. */
export interface CardTitleMark {
  shown: boolean;
  mark: AgentActivityMarkName;
  reason: ActivityReason | undefined;
}

/**
 * The mark a card's title row draws once its task's stall is counted: the
 * pennant while `isStallFlagged`, else `sessionMark`, the one its session gives
 * it (`titleRowMark`). A session tab has no stall to count, so it asks
 * `titleRowMark` alone.
 */
export function cardTitleMark(
  displayState: SessionDisplayState,
  stalled: boolean,
  sessionMark: CardTitleMark,
): CardTitleMark {
  // With no session running, a mark is the Design agent's, and it is at work.
  if (sessionMark.shown || !isStallFlagged(displayState, stalled)) return sessionMark;
  return { shown: true, mark: 'agent-stopped', reason: STALLED_REASON };
}

/** The mark a permission reason's own tooltip leads with. */
export function waitMarkForReason(reason: Extract<ActivityReason, { kind: 'permission' }>): AgentActivityMarkName {
  return WAIT_MARKS[reason.waitKind ?? 'unknown'];
}
