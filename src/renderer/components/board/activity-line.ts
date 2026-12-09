import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { requiresUserInteraction } from '../../../shared/activity-engine/activity-state';
import type { ActivityReason, ActivityState, SessionStatus, SuspendedBy } from '../../../shared/types';
import { formatTimeAgo } from '../../lib/datetime';
import { formatCoarseDuration } from '../../utils/format-session';
import type { ActivityMarkName } from '../ActivityMark';
import { formatActivityReasonText } from './activity-reason-text';
import { agentActivityMark, agentWaitKind, isStoppedReason } from './agent-wait';

/**
 * The one line the Activity column draws for a session, in the Agent Monitor's
 * table and list and in a Workflows row: a mark, a tone, short calm text, the
 * full text for the tip, and when a wait started (the amber chip's clock).
 *
 * Calm, on purpose. A working agent reads "Thinking" until a specific tool,
 * subagent run or background shell has lasted `REASON_SETTLE_MS`, so a burst of
 * short calls never flickers. No time here counts seconds, and a working line
 * carries no time at all: only a wait does, in the chip.
 */

/** Which of the column's five states a session is in, most urgent first. */
export type ActivityLineState = 'needs-you' | 'working' | 'paused' | 'queued' | 'finished';

/** The order the Activity column sorts by. */
export const ACTIVITY_LINE_RANK: Record<ActivityLineState, number> = {
  'needs-you': 0,
  working: 1,
  paused: 2,
  queued: 3,
  finished: 4,
};

/** The tone a line wears: amber waiting on you, green mark while working, faint otherwise. */
export type ActivityLineTone = 'attention' | 'working' | 'faint';

export interface ActivityLineInput {
  status: SessionStatus;
  activity: ActivityState | null | undefined;
  reason: ActivityReason | null | undefined;
  suspendedBy: SuspendedBy | null | undefined;
  exitedAt: string | null | undefined;
  isCommandTerminal: boolean;
  /** When the current specific working reason was first seen (`useReasonStart`). */
  reasonStartedAt: number | null;
  /** That reason has lasted the settle time, so the line may name it. */
  reasonSettled: boolean;
}

export interface ActivityLine {
  state: ActivityLineState;
  tone: ActivityLineTone;
  /** The mark to draw, or `'finished'` for the check a finished session wears. */
  mark: ActivityMarkName | 'finished';
  /** The cell's text: "Thinking", "Running Bash", "Asking you a question". */
  text: string;
  /** The full line for the tip: "Running Bash for 2m", "Asking you a question for 8h". */
  tipText: string;
  /** Epoch ms a wait on you started, for the chip. Null on every other line. */
  waitSince: number | null;
}

function lineState(input: ActivityLineInput): ActivityLineState {
  if (input.status === 'exited') return 'finished';
  if (input.status === 'suspended') return 'paused';
  if (input.status === 'queued') return 'queued';
  if (!requiresUserInteraction(input.activity ?? undefined)) return 'working';
  // An agent ending its own call (a move or a pause it made) is about to end
  // its session: nobody is being waited on, so it does not read amber.
  // activity-state-ok: reads the reason's own kind to take its inOwnCall field.
  if (input.reason?.kind === 'idle' && input.reason.inOwnCall) return 'working';
  return 'needs-you';
}

function thinking(): string {
  return i18n._(msg({ message: 'Thinking', context: 'Agent status' }));
}

/** The wait's words and its tip, by what the agent is waiting for. */
function waitText(input: ActivityLineInput, duration: string | null): { text: string; tipText: string } {
  if (isStoppedReason(input.reason)) {
    const stopped = i18n._(msg({ message: 'Stopped', context: 'Agent status' }));
    return { text: stopped, tipText: stopped };
  }
  const waitKind = input.isCommandTerminal ? null : agentWaitKind(input.activity, input.reason);
  if (waitKind === 'question') {
    return {
      text: i18n._(msg`Asking you a question`),
      tipText: duration ? i18n._(msg`Asking you a question for ${{ duration }}`) : i18n._(msg`Asking you a question`),
    };
  }
  if (waitKind === 'approval') {
    return {
      text: i18n._(msg`Waiting for your approval`),
      tipText: duration ? i18n._(msg`Waiting for your approval for ${{ duration }}`) : i18n._(msg`Waiting for your approval`),
    };
  }
  if (waitKind === 'unknown') {
    return {
      text: i18n._(msg`Waiting on you`),
      tipText: duration ? i18n._(msg`Waiting on you for ${{ duration }}`) : i18n._(msg`Waiting on you`),
    };
  }
  const idle = i18n._(msg({ message: 'Idle', context: 'Agent status' }));
  return { text: idle, tipText: duration ? i18n._(msg`Idle for ${{ duration }}`) : idle };
}

/** The working line: "Thinking" until a specific reason has settled. */
function workingText(input: ActivityLineInput, now: number): { text: string; tipText: string } {
  const reason = input.reason;
  // activity-state-ok: reads the reason's own kind to tell a named activity from a turn.
  if (!reason || !input.reasonSettled || reason.kind === 'idle' || reason.kind === 'permission' || reason.kind === 'turn-active') {
    const text = thinking();
    return { text, tipText: text };
  }
  const text = formatActivityReasonText(reason, now);
  if (reason.kind === 'tool' && reason.currentTool && input.reasonStartedAt !== null) {
    const duration = formatCoarseDuration(now - input.reasonStartedAt);
    const toolName = reason.currentTool;
    if (duration) return { text, tipText: i18n._(msg`Running ${{ toolName }} for ${{ duration }}`) };
  }
  return { text, tipText: text };
}

function needsYouMark(input: ActivityLineInput): ActivityMarkName {
  if (input.isCommandTerminal) return 'terminal-idle';
  const mark = agentActivityMark(input.activity, input.reason);
  // A wait whose activity read as working (a reason that lags its state) keeps a wait mark.
  return mark === 'agent-working' ? 'agent-idle' : mark;
}

/** When a wait on you started, from the reason's own clock. */
function waitStart(input: ActivityLineInput): number | null {
  const reason = input.reason;
  return reason && 'since' in reason ? reason.since : null;
}

/** Above any epoch millisecond, so one number carries the state rank and the wait start. */
const RANK_STRIDE = 1e13;

/**
 * The Activity column's sort value, with no text built: by state (waiting on
 * you, working, paused, queued, finished), and within a wait the oldest first.
 */
export function activityLineSortValue(input: ActivityLineInput): number {
  const state = lineState(input);
  const waitSince = state === 'needs-you' ? waitStart(input) : null;
  return ACTIVITY_LINE_RANK[state] * RANK_STRIDE + (waitSince ?? 0);
}

/** The Activity column's line for one session at `now`. */
export function activityLine(input: ActivityLineInput, now: number): ActivityLine {
  const state = lineState(input);
  switch (state) {
    case 'finished': {
      const when = input.exitedAt ? formatTimeAgo(input.exitedAt, now) : '';
      const text = when
        ? i18n._(msg`Finished ${{ when }}`)
        : i18n._(msg({ message: 'Finished', context: 'Agent status' }));
      return { state, tone: 'faint', mark: 'finished', text, tipText: text, waitSince: null };
    }
    case 'paused': {
      const text = input.suspendedBy === 'auto'
        ? i18n._(msg({ message: 'Paused while idle', context: 'Agent status' }))
        : i18n._(msg({ message: 'Paused', context: 'Agent status' }));
      return { state, tone: 'faint', mark: 'agent-paused', text, tipText: text, waitSince: null };
    }
    case 'queued': {
      const text = i18n._(msg({ message: 'Queued', context: 'Agent status' }));
      return { state, tone: 'faint', mark: 'agent-paused', text, tipText: text, waitSince: null };
    }
    case 'working': {
      const { text, tipText } = workingText(input, now);
      const mark: ActivityMarkName = input.isCommandTerminal ? 'terminal-working' : 'agent-working';
      return { state, tone: 'working', mark, text, tipText, waitSince: null };
    }
    case 'needs-you': {
      const waitSince = waitStart(input);
      const duration = waitSince === null ? null : formatCoarseDuration(now - waitSince);
      const { text, tipText } = waitText(input, duration);
      return { state, tone: 'attention', mark: needsYouMark(input), text, tipText, waitSince };
    }
  }
}

/** The tone's text class for the cell's words. */
export function activityLineTextClass(tone: ActivityLineTone): string {
  if (tone === 'attention') return 'text-attention';
  if (tone === 'working') return 'text-fg-tertiary';
  return 'text-fg-faint';
}

/** The tone's class for the mark. */
export function activityLineMarkClass(tone: ActivityLineTone): string {
  if (tone === 'attention') return 'text-attention';
  if (tone === 'working') return 'text-active';
  return 'text-fg-faint';
}

/** Is the agent running right now (working or waiting on you)? */
export function isLiveLine(line: ActivityLine): boolean {
  return line.state === 'needs-you' || line.state === 'working';
}
