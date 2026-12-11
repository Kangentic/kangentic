import { describe, it, expect } from 'vitest';
import { agentActivityMark, agentWaitKind, isStallFlagged, titleRowMark, waitMarkForReason } from '../../src/renderer/components/board/agent-wait';
import { formatActivityReasonText } from '../../src/renderer/components/board/activity-reason-text';
import type { ActivityReason, ActivityState, SessionDisplayState } from '../../src/shared/types';

// One function decides which mark an agent session wears, for every surface that
// draws one (board card, Workflows inspector and agent pane, Agent Monitor). A
// question, an approval and a finished turn are told apart by shape (#452).

const question: ActivityReason = { kind: 'permission', since: 0, waitKind: 'question' };
const approval: ActivityReason = { kind: 'permission', since: 0, waitKind: 'approval' };
const unknownWait: ActivityReason = { kind: 'permission', since: 0 };
const finishedTurn: ActivityReason = { kind: 'idle', since: 0 };
const stoppedTurn: ActivityReason = { kind: 'idle', since: 0, stopped: true };

describe('agentActivityMark', () => {
  it('draws the working ring for a working agent, whatever the reason', () => {
    expect(agentActivityMark('thinking', { kind: 'turn-active' })).toBe('agent-working');
    expect(agentActivityMark('thinking', undefined)).toBe('agent-working');
  });

  it('draws the envelope for a finished turn', () => {
    expect(agentActivityMark('idle', finishedTurn)).toBe('agent-idle');
    expect(agentActivityMark('idle', undefined)).toBe('agent-idle');
  });

  it('draws the speech bubble for a question', () => {
    expect(agentActivityMark('permission', question)).toBe('agent-question');
  });

  it('draws the quartered shield for an approval', () => {
    expect(agentActivityMark('permission', approval)).toBe('agent-approval');
  });

  it('draws the pennant for a finished turn the board has stopped on', () => {
    expect(agentActivityMark('idle', stoppedTurn)).toBe('agent-stopped');
  });

  it('never lets a stop outrank what the agent is doing now', () => {
    // A person answered and the agent works, or a new prompt opened: the stop returns at the next idle.
    expect(agentActivityMark('thinking', stoppedTurn)).toBe('agent-working');
    expect(agentActivityMark('permission', stoppedTurn)).toBe('agent-question');
  });

  it('draws the bubble for a wait whose kind the agent did not report', () => {
    expect(agentActivityMark('permission', unknownWait)).toBe('agent-question');
  });

  it('lets the state decide a wait is open, so a lagging reason still draws a wait', () => {
    // The web demo seeds states with no reason, and a resync can land one before the other.
    expect(agentActivityMark('permission', undefined)).toBe('agent-question');
    expect(agentActivityMark('permission', finishedTurn)).toBe('agent-question');
    // ...and a stale permission reason on an idle session draws the envelope.
    expect(agentActivityMark('idle', approval)).toBe('agent-idle');
  });

  it('covers every ActivityState, so a new variant fails here', () => {
    const states: ActivityState[] = ['thinking', 'idle', 'permission'];
    expect(states.map((state) => agentActivityMark(state, approval))).toEqual(['agent-working', 'agent-idle', 'agent-approval']);
  });
});

// The board card's title row and the bottom panel's session tab both ask this
// with the card's own display state, so the tab can never show a state the
// card does not (#1135).
describe('titleRowMark', () => {
  const running = (activity: ActivityState): SessionDisplayState => ({ kind: 'running', activity, usage: null });

  it('draws the green ring while the agent works', () => {
    expect(titleRowMark(running('thinking'), { kind: 'turn-active' })).toEqual({
      mark: 'agent-working', isThinking: true, isIdle: false, toneClass: 'text-active',
    });
  });

  it('draws each wait in the amber of a wait', () => {
    expect(titleRowMark(running('permission'), question)).toEqual({
      mark: 'agent-question', isThinking: false, isIdle: true, toneClass: 'text-attention',
    });
    expect(titleRowMark(running('permission'), approval).mark).toBe('agent-approval');
    expect(titleRowMark(running('idle'), finishedTurn).mark).toBe('agent-idle');
    expect(titleRowMark(running('idle'), stoppedTurn).mark).toBe('agent-stopped');
  });

  it('is neither working nor waiting for a session that is not running', () => {
    const notRunning: SessionDisplayState[] = [
      { kind: 'none' },
      { kind: 'preparing', label: 'Creating worktree...' },
      { kind: 'queued' },
      { kind: 'suspended' },
      { kind: 'exited', exitCode: 0 },
    ];
    for (const displayState of notRunning) {
      const result = titleRowMark(displayState, question);
      expect(result.isThinking || result.isIdle, displayState.kind).toBe(false);
    }
  });
});

// A stalled workflow task's card wears the pennant for as long as no agent runs (#1432).
describe('isStallFlagged', () => {
  const byKind: Record<SessionDisplayState['kind'], { state: SessionDisplayState; flagged: boolean }> = {
    none: { state: { kind: 'none' }, flagged: true },
    preparing: { state: { kind: 'preparing', label: 'Creating worktree...' }, flagged: true },
    initializing: { state: { kind: 'initializing', label: 'Starting agent...' }, flagged: true },
    queued: { state: { kind: 'queued' }, flagged: true },
    suspended: { state: { kind: 'suspended', suspendedBy: 'auto' }, flagged: true },
    exited: { state: { kind: 'exited', exitCode: 0 }, flagged: true },
    // A running agent's own reason says whether the board stopped it, so its tab and card agree.
    running: { state: { kind: 'running', activity: 'idle', usage: null }, flagged: false },
  };

  it('flags a stalled task unless its agent is running', () => {
    for (const [kind, { state, flagged }] of Object.entries(byKind)) {
      expect(isStallFlagged(state, true), kind).toBe(flagged);
    }
  });

  it('never flags a task that is not stalled', () => {
    for (const [kind, { state }] of Object.entries(byKind)) {
      expect(isStallFlagged(state, false), kind).toBe(false);
    }
  });
});

describe('agentWaitKind', () => {
  it('names the wait only while one is open', () => {
    expect(agentWaitKind('permission', question)).toBe('question');
    expect(agentWaitKind('permission', approval)).toBe('approval');
    expect(agentWaitKind('permission', unknownWait)).toBe('unknown');
    expect(agentWaitKind('idle', question)).toBeNull();
    expect(agentWaitKind('thinking', question)).toBeNull();
    expect(agentWaitKind(undefined, question)).toBeNull();
  });
});

describe('waitMarkForReason', () => {
  it('leads a wait reason\'s tooltip with its own mark', () => {
    expect(waitMarkForReason({ kind: 'permission', since: 0, waitKind: 'question' })).toBe('agent-question');
    expect(waitMarkForReason({ kind: 'permission', since: 0, waitKind: 'approval' })).toBe('agent-approval');
    expect(waitMarkForReason({ kind: 'permission', since: 0 })).toBe('agent-question');
  });
});

describe('formatActivityReasonText for a wait', () => {
  const twoMinutesIn = 2 * 60_000;

  it('says what the wait is for, with how long it has lasted', () => {
    expect(formatActivityReasonText(question, twoMinutesIn)).toBe('Asking you a question for 2m 0s');
    expect(formatActivityReasonText(approval, twoMinutesIn)).toBe('Waiting for your approval for 2m 0s');
    expect(formatActivityReasonText(unknownWait, twoMinutesIn)).toBe('Waiting on you for 2m 0s');
  });

  it('keeps a finished turn as it was', () => {
    expect(formatActivityReasonText(finishedTurn, 3 * 60_000)).toBe('Idle for 3m 0s');
  });
});
