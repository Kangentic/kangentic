import { beforeEach, describe, expect, it } from 'vitest';
import { activityLine, activityLineSortValue, type ActivityLineInput } from '../../src/renderer/components/board/activity-line';
import {
  noteReasonStart,
  peekReasonStart,
  REASON_SETTLE_MS,
  reasonSignature,
  resetReasonStarts,
} from '../../src/renderer/utils/activity-reason-start';
import { formatCoarseDuration } from '../../src/renderer/utils/format-session';

/**
 * The Activity column's words for every state a session can be in, shared by the
 * Agent Monitor and the Workflows list (#1407). The settle gate and the coarse
 * durations are the calm-wording decision: a user who loses these gets a line
 * that flickers through tool names and counts seconds.
 */

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);

function input(overrides: Partial<ActivityLineInput> = {}): ActivityLineInput {
  return {
    status: 'running',
    activity: 'thinking',
    reason: null,
    suspendedBy: null,
    exitedAt: null,
    isCommandTerminal: false,
    reasonStartedAt: null,
    reasonSettled: false,
    ...overrides,
  };
}

describe('activityLine', () => {
  it('reads Thinking for a working agent until a tool has settled', () => {
    const tool = { kind: 'tool' as const, pendingCount: 1, currentTool: 'Bash' };
    const early = activityLine(input({ reason: tool, reasonStartedAt: NOW - 9_000, reasonSettled: false }), NOW);
    expect(early.text).toBe('Thinking');
    expect(early.tone).toBe('working');
    expect(early.mark).toBe('agent-working');
    expect(early.waitSince).toBeNull();

    const settled = activityLine(input({ reason: tool, reasonStartedAt: NOW - 10_000, reasonSettled: true }), NOW);
    expect(settled.text).toBe('Running Bash');
    expect(settled.tipText).toBe('Running Bash');
  });

  it('puts a long tool run\'s time in the tip, never in the cell', () => {
    const tool = { kind: 'tool' as const, pendingCount: 1, currentTool: 'Bash' };
    const line = activityLine(input({ reason: tool, reasonStartedAt: NOW - 2 * 60_000, reasonSettled: true }), NOW);
    expect(line.text).toBe('Running Bash');
    expect(line.tipText).toBe('Running Bash for 2m');
  });

  it('names each wait, keeps the time out of the text, and starts the chip at the wait', () => {
    const since = NOW - 8 * 3_600_000;
    const question = activityLine(input({ activity: 'permission', reason: { kind: 'permission', since, waitKind: 'question' } }), NOW);
    expect(question).toMatchObject({ state: 'needs-you', tone: 'attention', mark: 'agent-question', text: 'Asking you a question', waitSince: since });
    expect(question.tipText).toBe('Asking you a question for 8h');
    expect(activityLine(input({ activity: 'permission', reason: { kind: 'permission', since, waitKind: 'approval' } }), NOW).text).toBe('Waiting for your approval');
    expect(activityLine(input({ activity: 'permission', reason: { kind: 'permission', since } }), NOW).text).toBe('Waiting on you');
    expect(activityLine(input({ activity: 'idle', reason: { kind: 'idle', since } }), NOW)).toMatchObject({ text: 'Idle', mark: 'agent-idle' });
  });

  it('gives a stopped card its own word, mark and chip', () => {
    const since = NOW - 2 * 3_600_000;
    const line = activityLine(input({ activity: 'idle', reason: { kind: 'idle', since, stopped: true } }), NOW);
    expect(line).toMatchObject({ text: 'Stopped', mark: 'agent-stopped', tone: 'attention', waitSince: since });
  });

  it('reads an agent ending its own call as working, not as a wait', () => {
    const line = activityLine(input({ activity: 'idle', reason: { kind: 'idle', since: NOW - 5_000, inOwnCall: true } }), NOW);
    expect(line).toMatchObject({ state: 'working', tone: 'working', text: 'Thinking', waitSince: null });
  });

  it('words paused, paused while idle and queued, and never falls back to a stale reason', () => {
    const staleTool = { kind: 'tool' as const, pendingCount: 1, currentTool: 'Bash' };
    expect(activityLine(input({ status: 'suspended', suspendedBy: 'user', reason: staleTool, reasonSettled: true }), NOW))
      .toMatchObject({ state: 'paused', text: 'Paused', tone: 'faint', mark: 'agent-paused' });
    expect(activityLine(input({ status: 'suspended', suspendedBy: 'auto' }), NOW).text).toBe('Paused while idle');
    expect(activityLine(input({ status: 'queued', reason: staleTool }), NOW)).toMatchObject({ state: 'queued', text: 'Queued' });
  });

  it('says when a finished session ended, in whole units', () => {
    const line = activityLine(input({ status: 'exited', exitedAt: new Date(NOW - 2 * 3_600_000).toISOString() }), NOW);
    expect(line).toMatchObject({ state: 'finished', tone: 'faint', mark: 'finished', text: 'Finished 2 hours ago' });
  });

  it('keeps the terminal marks for a Command Terminal', () => {
    expect(activityLine(input({ isCommandTerminal: true }), NOW).mark).toBe('terminal-working');
    expect(activityLine(input({ isCommandTerminal: true, activity: 'idle', reason: { kind: 'idle', since: NOW } }), NOW).mark).toBe('terminal-idle');
  });
});

describe('activityLine edge cases', () => {
  it('reads a Command Terminal question as plain Idle on the terminal mark', () => {
    const since = NOW - 5 * 60_000;
    const line = activityLine(input({ isCommandTerminal: true, activity: 'permission', reason: { kind: 'permission', since, waitKind: 'question' } }), NOW);
    expect(line).toMatchObject({ state: 'needs-you', text: 'Idle', mark: 'terminal-idle' });
    expect(line.text).not.toBe('Asking you a question');
  });

  it('puts no duration in the tip of a wait with no clock or under a minute old', () => {
    const noClock = activityLine(input({ activity: 'permission', reason: { kind: 'permission', waitKind: 'question' } as ActivityLineInput['reason'] }), NOW);
    expect(noClock.tipText).toBe(noClock.text);
    expect(noClock.waitSince).toBeNull();
    const fresh = activityLine(input({ activity: 'idle', reason: { kind: 'idle', since: NOW - 30_000 } }), NOW);
    expect(fresh.tipText).toBe('Idle');
    expect(fresh.tipText).toBe(fresh.text);
  });

  it('reads Finished with no time when the exit time is unknown', () => {
    expect(activityLine(input({ status: 'exited', exitedAt: null }), NOW).text).toBe('Finished');
  });
});

describe('activityLineSortValue', () => {
  const sortValue = (overrides: Partial<ActivityLineInput>): number => activityLineSortValue(input(overrides));

  it('orders waits (oldest first), then working, paused, queued, finished', () => {
    const oldWait = sortValue({ activity: 'idle', reason: { kind: 'idle', since: NOW - 3_600_000 } });
    const newWait = sortValue({ activity: 'idle', reason: { kind: 'idle', since: NOW - 60_000 } });
    const working = sortValue({});
    const paused = sortValue({ status: 'suspended' });
    const queued = sortValue({ status: 'queued' });
    const finished = sortValue({ status: 'exited' });
    expect(oldWait).toBeLessThan(newWait);
    expect(newWait).toBeLessThan(working);
    expect(working).toBeLessThan(paused);
    expect(paused).toBeLessThan(queued);
    expect(queued).toBeLessThan(finished);
  });

  it('sorts an idle agent inside its own call with the working sessions', () => {
    const inOwnCall = sortValue({ activity: 'idle', reason: { kind: 'idle', since: NOW - 5_000, inOwnCall: true } });
    expect(inOwnCall).toBe(sortValue({}));
  });
});

describe('formatCoarseDuration', () => {
  it('drops seconds and steps from minutes to hours to days', () => {
    expect(formatCoarseDuration(59_999)).toBeNull();
    expect(formatCoarseDuration(60_000)).toBe('1m');
    expect(formatCoarseDuration(36 * 60_000 + 59_000)).toBe('36m');
    expect(formatCoarseDuration(3_600_000)).toBe('1h');
    expect(formatCoarseDuration(8 * 3_600_000 + 59 * 60_000)).toBe('8h');
    expect(formatCoarseDuration(2 * 86_400_000 + 3_600_000)).toBe('2d');
  });
});

describe('noteReasonStart', () => {
  beforeEach(() => resetReasonStarts());

  it('keeps a reason\'s start while only its count changes, and restarts on a new tool', () => {
    const first = noteReasonStart('session', { kind: 'tool', pendingCount: 1, currentTool: 'Bash' }, 1_000);
    expect(first).toBe(1_000);
    expect(noteReasonStart('session', { kind: 'tool', pendingCount: 3, currentTool: 'Bash' }, 5_000)).toBe(1_000);
    expect(noteReasonStart('session', { kind: 'tool', pendingCount: 1, currentTool: 'Read' }, 6_000)).toBe(6_000);
    expect(noteReasonStart('session', { kind: 'subagent', depth: 1 }, 7_000)).toBe(7_000);
    expect(noteReasonStart('session', { kind: 'subagent', depth: 2 }, 8_000)).toBe(7_000);
  });

  it('forgets a session once its reason names nothing specific', () => {
    noteReasonStart('session', { kind: 'tool', pendingCount: 1, currentTool: 'Bash' }, 1_000);
    expect(noteReasonStart('session', { kind: 'turn-active' }, 2_000)).toBeNull();
    expect(noteReasonStart('session', { kind: 'tool', pendingCount: 1, currentTool: 'Bash' }, 3_000)).toBe(3_000);
    expect(reasonSignature({ kind: 'idle', since: 1 })).toBeNull();
    expect(REASON_SETTLE_MS).toBe(10_000);
  });

  it('lets a cell read the start only for the reason it was noted for', () => {
    noteReasonStart('session', { kind: 'tool', pendingCount: 1, currentTool: 'Bash' }, 1_000);
    expect(peekReasonStart('session', { kind: 'tool', pendingCount: 2, currentTool: 'Bash' })).toBe(1_000);
    expect(peekReasonStart('session', { kind: 'tool', pendingCount: 1, currentTool: 'Read' })).toBeNull();
    expect(peekReasonStart('other', { kind: 'tool', pendingCount: 1, currentTool: 'Bash' })).toBeNull();
  });
});
