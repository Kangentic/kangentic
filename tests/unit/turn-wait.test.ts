/**
 * `kangentic_wait_for_turn` (#1497): waiting for another agent's turn to end.
 *
 * The wait answers about a TURN, not a state, and each case here is a way a
 * state alone would answer wrong: an agent idle because it has not started on
 * the message, a Design agent still starting, a send still held for idle, a
 * turn that ended just before the wait began. The engine is a stub that keeps
 * a cache and a transition ring the way SessionManager does, and emits on it.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import type { ActivityState } from '../../src/shared/types';
import {
  TURN_WAIT_DEFAULT_TIMEOUT_MS,
  TURN_WAIT_MAX_TIMEOUT_MS,
  clampTurnWaitTimeout,
  waitForTurnEnd,
  type TurnWaitTarget,
} from '../../src/main/agent/mcp-http/turn-wait';

interface Transition { ts: number; from: ActivityState; to: ActivityState }

class StubEngine extends EventEmitter {
  states: Record<string, ActivityState> = {};
  transitions: Record<string, Transition[]> = {};

  getActivityCache(): Record<string, ActivityState> {
    return { ...this.states };
  }

  getActivityStatsSnapshot(sessionId: string): { recentTransitions: Transition[] } | null {
    return { recentTransitions: this.transitions[sessionId] ?? [] };
  }

  /** Commit a transition as the engine would: ring, cache, then the emit. */
  move(sessionId: string, to: ActivityState): void {
    const from = this.states[sessionId] ?? 'idle';
    (this.transitions[sessionId] ??= []).push({ ts: Date.now(), from, to });
    this.states[sessionId] = to;
    this.emit('activity', sessionId, to);
  }

  listenerTotal(): number {
    return this.listenerCount('activity') + this.listenerCount('exit') + this.listenerCount('session-removed');
  }
}

function target(overrides: Partial<{ session: string | null; arriving: boolean; pending: number; enteredAt: number | null }> = {}) {
  const state = { session: 'agent-1' as string | null, arriving: false, pending: 0, enteredAt: null as number | null, ...overrides };
  const handle: TurnWaitTarget = {
    currentSession: () => state.session,
    arriving: () => state.arriving,
    pendingSends: () => state.pending,
    lastEnteredAt: () => state.enteredAt,
  };
  return { handle, state };
}

const START = Date.parse('2026-12-17T12:00:00.000Z');

describe('waitForTurnEnd', () => {
  let engine: StubEngine;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    engine = new StubEngine();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('an agent idle since before the reference time waits, then times out with no turn started', async () => {
    engine.states['agent-1'] = 'idle';
    engine.transitions['agent-1'] = [{ ts: START - 60_000, from: 'thinking', to: 'idle' }];
    const { handle } = target();

    const wait = waitForTurnEnd(engine, handle, { since: START, timeoutMs: 5_000 });
    await vi.advanceTimersByTimeAsync(5_000);
    const result = await wait;

    expect(result.outcome).toBe('timeout');
    expect(result.state).toBe('idle');
    expect(result.turnStarted).toBe(false);
    expect(result.turnEndedAt).toBeNull();
  });

  it('a turn that ends during the wait answers idle within the activity emit, with its end time', async () => {
    engine.states['agent-1'] = 'thinking';
    engine.transitions['agent-1'] = [{ ts: START - 1_000, from: 'idle', to: 'thinking' }];
    const { handle } = target();

    const wait = waitForTurnEnd(engine, handle, { since: START - 2_000, timeoutMs: 30_000 });
    await vi.advanceTimersByTimeAsync(7_000);
    engine.move('agent-1', 'idle');
    const result = await wait;

    expect(result.outcome).toBe('idle');
    expect(result.turnEndedAt).toBe(START + 7_000);
    expect(result.turnStarted).toBe(true);
    expect(result.waitedMs).toBe(7_000);
  });

  it('a turn that ended after the message landed but before the wait began answers at once', async () => {
    engine.states['agent-1'] = 'idle';
    engine.transitions['agent-1'] = [
      { ts: START - 9_000, from: 'idle', to: 'thinking' },
      { ts: START - 3_000, from: 'thinking', to: 'idle' },
    ];
    const { handle } = target();

    const result = await waitForTurnEnd(engine, handle, { since: START - 10_000, timeoutMs: 30_000 });

    expect(result.outcome).toBe('idle');
    expect(result.turnEndedAt).toBe(START - 3_000);
    expect(result.waitedMs).toBe(0);
  });

  it('a permission prompt answers at once, however long ago it opened', async () => {
    engine.states['agent-1'] = 'permission';
    engine.transitions['agent-1'] = [{ ts: START - 600_000, from: 'thinking', to: 'permission' }];
    const { handle } = target();

    const result = await waitForTurnEnd(engine, handle, { since: START, timeoutMs: 30_000 });

    expect(result.outcome).toBe('permission');
    expect(result.state).toBe('permission');
  });

  it('the agent exiting mid-wait answers exited, naming the session it saw', async () => {
    engine.states['agent-1'] = 'thinking';
    const { handle, state } = target();

    const wait = waitForTurnEnd(engine, handle, { since: START, timeoutMs: 30_000 });
    await vi.advanceTimersByTimeAsync(2_000);
    state.session = null;
    engine.emit('exit', 'agent-1', 0);
    const result = await wait;

    expect(result.outcome).toBe('exited');
    expect(result.sessionId).toBe('agent-1');
  });

  it('no agent and nothing on its way answers not_running at once', async () => {
    const { handle } = target({ session: null });

    const result = await waitForTurnEnd(engine, handle, { since: START, timeoutMs: 30_000 });

    expect(result.outcome).toBe('not_running');
    expect(result.sessionId).toBeNull();
  });

  it('a Design agent still starting is waited for, and its first turn\'s end answers idle', async () => {
    const { handle, state } = target({ session: null, arriving: true });

    const wait = waitForTurnEnd(engine, handle, { since: START, timeoutMs: 30_000 });
    await vi.advanceTimersByTimeAsync(3_000);
    // Up, with the message pasted: the start is done and its turn runs.
    state.session = 'agent-1';
    state.arriving = false;
    engine.move('agent-1', 'thinking');
    await vi.advanceTimersByTimeAsync(4_000);
    engine.move('agent-1', 'idle');
    const result = await wait;

    expect(result.outcome).toBe('idle');
    expect(result.turnEndedAt).toBe(START + 7_000);
  });

  it('a send still on its way (held for idle) keeps an ended turn from answering until it lands and runs', async () => {
    engine.states['agent-1'] = 'thinking';
    const { handle, state } = target({ pending: 1 });

    const wait = waitForTurnEnd(engine, handle, { since: START, timeoutMs: 30_000 });
    await vi.advanceTimersByTimeAsync(1_000);
    engine.move('agent-1', 'idle');
    // The held send goes in at this idle; the turn it starts is the one to wait for.
    await vi.advanceTimersByTimeAsync(500);
    state.pending = 0;
    state.enteredAt = Date.now();
    engine.move('agent-1', 'thinking');
    await vi.advanceTimersByTimeAsync(5_000);
    engine.move('agent-1', 'idle');
    const result = await wait;

    expect(result.outcome).toBe('idle');
    expect(result.turnEndedAt).toBe(START + 6_500);
    expect(result.pendingSends).toBe(0);
  });

  it('between a paste\'s Enter and the agent showing as working, the previous turn\'s end does not answer', async () => {
    engine.states['agent-1'] = 'thinking';
    const { handle, state } = target({ pending: 1 });
    let settled = false;

    const wait = waitForTurnEnd(engine, handle, { since: START, timeoutMs: 30_000 });
    void wait.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(1_000);
    engine.move('agent-1', 'idle');
    // The held message is pasted: nothing pending, the agent still idle, its last turn's end after `since`.
    await vi.advanceTimersByTimeAsync(500);
    state.pending = 0;
    state.enteredAt = Date.now();
    // A poll tick and another session's transition both re-check in this gap.
    await vi.advanceTimersByTimeAsync(1_000);
    engine.move('another-agent', 'thinking');
    expect(settled).toBe(false);

    engine.move('agent-1', 'thinking');
    await vi.advanceTimersByTimeAsync(3_000);
    engine.move('agent-1', 'idle');
    const result = await wait;

    expect(result.outcome).toBe('idle');
    expect(result.turnEndedAt).toBe(START + 5_500);
    expect(result.turnStarted).toBe(true);
  });

  it('a turn end with nothing pending still waits while a start or send is arriving, and answers on the next poll once it lands', async () => {
    engine.states['agent-1'] = 'idle';
    engine.transitions['agent-1'] = [{ ts: START - 1_000, from: 'thinking', to: 'idle' }];
    const { handle, state } = target({ arriving: true });
    let settled = false;

    const wait = waitForTurnEnd(engine, handle, { since: START - 2_000, timeoutMs: 30_000, pollMs: 1_000 });
    void wait.then(() => { settled = true; });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(settled).toBe(false);

    state.arriving = false;
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await wait;

    expect(result.outcome).toBe('idle');
    expect(result.turnEndedAt).toBe(START - 1_000);
  });

  it('an already-aborted signal answers a cancelled timeout at once and starts no listener or timer', async () => {
    engine.states['agent-1'] = 'thinking';
    const controller = new AbortController();
    controller.abort();

    const result = await waitForTurnEnd(engine, target().handle, { since: START, timeoutMs: 30_000, signal: controller.signal });

    expect(result.outcome).toBe('timeout');
    expect(result.aborted).toBe(true);
    expect(engine.listenerTotal()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('a session-removed event after the session was seen answers exited, naming that session', async () => {
    engine.states['agent-1'] = 'thinking';
    const { handle, state } = target();

    const wait = waitForTurnEnd(engine, handle, { since: START, timeoutMs: 30_000 });
    state.session = null;
    // No time advances, so only the event can answer, not a poll tick.
    engine.emit('session-removed', 'agent-1');
    const result = await wait;

    expect(result.outcome).toBe('exited');
    expect(result.sessionId).toBe('agent-1');
  });

  it('a timeout while the agent is working reports that a turn is in progress', async () => {
    engine.states['agent-1'] = 'thinking';

    const wait = waitForTurnEnd(engine, target().handle, { since: START, timeoutMs: 3_000 });
    await vi.advanceTimersByTimeAsync(3_000);
    const result = await wait;

    expect(result.outcome).toBe('timeout');
    expect(result.state).toBe('thinking');
    expect(result.turnStarted).toBe(true);
    expect(result.aborted).toBe(false);
  });

  it('another session\'s event runs no check, and the target\'s own unseen session event checks at once', async () => {
    engine.states['agent-1'] = 'thinking';
    const cacheReads = vi.spyOn(engine, 'getActivityCache');
    const { handle, state } = target();

    const wait = waitForTurnEnd(engine, handle, { since: START, timeoutMs: 30_000, pollMs: 1_000 });
    const readsAfterFirstCheck = cacheReads.mock.calls.length;

    // The target's turn ends without an event of its own, then a stranger emits.
    engine.states['agent-1'] = 'idle';
    engine.transitions['agent-1'] = [{ ts: START, from: 'thinking', to: 'idle' }];
    engine.emit('activity', 'another-agent', 'thinking');
    expect(cacheReads.mock.calls.length).toBe(readsAfterFirstCheck);

    // The next poll tick, not the stranger's event, is what notices.
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await wait).outcome).toBe('idle');

    // A Design agent that just started: no session seen yet, then its own event names it.
    const starting = target({ session: null, arriving: true });
    engine.states['design-1'] = 'idle';
    engine.transitions['design-1'] = [{ ts: START + 1_000, from: 'thinking', to: 'idle' }];
    const designWait = waitForTurnEnd(engine, starting.handle, { since: START, timeoutMs: 30_000, pollMs: 60_000 });
    starting.state.session = 'design-1';
    starting.state.arriving = false;
    engine.emit('activity', 'design-1', 'idle');
    const designResult = await designWait;

    expect(designResult.outcome).toBe('idle');
    expect(designResult.sessionId).toBe('design-1');
    expect(state.session).toBe('agent-1');
  });

  it('leaves no listener or timer behind after an answer, a timeout, or the caller\'s abort', async () => {
    engine.states['agent-1'] = 'thinking';

    const answered = waitForTurnEnd(engine, target().handle, { since: START, timeoutMs: 30_000 });
    engine.move('agent-1', 'idle');
    await answered;
    expect(engine.listenerTotal()).toBe(0);

    engine.states['agent-1'] = 'thinking';
    const timedOut = waitForTurnEnd(engine, target().handle, { since: Date.now(), timeoutMs: 2_000 });
    await vi.advanceTimersByTimeAsync(2_000);
    expect((await timedOut).outcome).toBe('timeout');
    expect(engine.listenerTotal()).toBe(0);

    const controller = new AbortController();
    const aborted = waitForTurnEnd(engine, target().handle, { since: Date.now(), timeoutMs: 30_000, signal: controller.signal });
    controller.abort();
    const abortedResult = await aborted;
    expect(abortedResult.aborted).toBe(true);
    expect(engine.listenerTotal()).toBe(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('clampTurnWaitTimeout', () => {
  it('defaults when unset or nonsense, and never passes the MCP client\'s ceiling', () => {
    expect(clampTurnWaitTimeout(undefined)).toBe(TURN_WAIT_DEFAULT_TIMEOUT_MS);
    expect(clampTurnWaitTimeout(0)).toBe(TURN_WAIT_DEFAULT_TIMEOUT_MS);
    expect(clampTurnWaitTimeout(Number.NaN)).toBe(TURN_WAIT_DEFAULT_TIMEOUT_MS);
    expect(clampTurnWaitTimeout(120_000)).toBe(TURN_WAIT_MAX_TIMEOUT_MS);
    expect(clampTurnWaitTimeout(10_000)).toBe(10_000);
    expect(TURN_WAIT_MAX_TIMEOUT_MS).toBeLessThanOrEqual(45_000);
  });
});
