/**
 * Restart to update waits for working agents (task #1264, decision 4A), and
 * Automatic updates restarts by itself only when nothing would be cut off
 * (decision 9A). A restart that fires early kills an agent mid-turn, which is
 * the failure this feature exists to prevent.
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_RESTART_IDLE_SECONDS,
  RESTART_RECOUNT_MS,
  RESTART_SETTLE_MS,
  RestartWaiter,
  countWorkingLocalAgents,
  shouldAutoRestart,
  subscribeToAgentActivity,
  type AgentActivitySource,
  type WorkingAgentReader,
} from '../../src/main/updater-restart-waiter';
import type { ActivityState } from '../../src/shared/types';

class FakeAgents implements AgentActivitySource {
  working = 0;
  private listeners = new Set<() => void>();
  countWorking(): number {
    return this.working;
  }
  subscribe(onChange: () => void): () => void {
    this.listeners.add(onChange);
    return () => this.listeners.delete(onChange);
  }
  emit(): void {
    for (const listener of this.listeners) listener();
  }
  get listenerCount(): number {
    return this.listeners.size;
  }
}

describe('RestartWaiter', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits while an agent works and restarts once all are idle through the settle', async () => {
    const agents = new FakeAgents();
    agents.working = 2;
    const counts: number[] = [];
    const onAllIdle = vi.fn();
    const waiter = new RestartWaiter({ agents, onWorkingCount: (count) => counts.push(count), onAllIdle });
    waiter.start();
    expect(counts).toEqual([2]);

    agents.working = 0;
    agents.emit();
    await vi.advanceTimersByTimeAsync(0);
    // Zero is never reported: the page would read "0 agents are still working"
    // through the settle.
    expect(counts).toEqual([2]);
    expect(onAllIdle).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(RESTART_SETTLE_MS);
    expect(onAllIdle).toHaveBeenCalledTimes(1);
    expect(waiter.isWaiting).toBe(false);
    expect(agents.listenerCount).toBe(0);
  });

  it('does not restart when a new turn starts inside the settle', async () => {
    const agents = new FakeAgents();
    const onAllIdle = vi.fn();
    const waiter = new RestartWaiter({ agents, onWorkingCount: () => {}, onAllIdle });
    waiter.start();
    await vi.advanceTimersByTimeAsync(RESTART_SETTLE_MS - 10);
    agents.working = 1;
    agents.emit();
    await vi.advanceTimersByTimeAsync(RESTART_SETTLE_MS * 2);
    expect(onAllIdle).not.toHaveBeenCalled();
    expect(waiter.isWaiting).toBe(true);
  });

  it('stops following agents and never restarts after Cancel', async () => {
    const agents = new FakeAgents();
    agents.working = 1;
    const onAllIdle = vi.fn();
    const waiter = new RestartWaiter({ agents, onWorkingCount: () => {}, onAllIdle });
    waiter.start();
    waiter.cancel();
    agents.working = 0;
    agents.emit();
    await vi.advanceTimersByTimeAsync(RESTART_SETTLE_MS * 2);
    expect(onAllIdle).not.toHaveBeenCalled();
    expect(agents.listenerCount).toBe(0);
  });

  it('coalesces a burst of session events into one recount', async () => {
    const agents = new FakeAgents();
    agents.working = 3;
    const countSpy = vi.spyOn(agents, 'countWorking');
    const waiter = new RestartWaiter({ agents, onWorkingCount: () => {}, onAllIdle: () => {} });
    waiter.start();
    countSpy.mockClear();
    for (let index = 0; index < 50; index += 1) agents.emit();
    await vi.advanceTimersByTimeAsync(0);
    expect(countSpy).toHaveBeenCalledTimes(1);
    waiter.cancel();
  });

  it('recounts on its own while an agent still counts, so a change no session event announces is seen', async () => {
    const agents = new FakeAgents();
    agents.working = 1;
    const onAllIdle = vi.fn();
    const waiter = new RestartWaiter({ agents, onWorkingCount: () => {}, onAllIdle });
    waiter.start();

    // An aborted start ends with no event: the count drops and nothing is emitted.
    agents.working = 0;
    await vi.advanceTimersByTimeAsync(RESTART_RECOUNT_MS);
    // The recount runs on the next turn of the event loop (setImmediate).
    await vi.advanceTimersByTimeAsync(1);
    expect(onAllIdle).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(RESTART_SETTLE_MS);
    expect(onAllIdle).toHaveBeenCalledTimes(1);
  });

  it('stops the periodic recount on Cancel', async () => {
    const agents = new FakeAgents();
    agents.working = 1;
    const countSpy = vi.spyOn(agents, 'countWorking');
    const waiter = new RestartWaiter({ agents, onWorkingCount: () => {}, onAllIdle: () => {} });
    waiter.start();
    waiter.cancel();
    countSpy.mockClear();
    await vi.advanceTimersByTimeAsync(RESTART_RECOUNT_MS * 3);
    expect(countSpy).not.toHaveBeenCalled();
  });

  it('subscribes once when started twice', () => {
    const agents = new FakeAgents();
    const waiter = new RestartWaiter({ agents, onWorkingCount: () => {}, onAllIdle: () => {} });
    waiter.start();
    waiter.start();
    expect(agents.listenerCount).toBe(1);
    waiter.cancel();
  });

  it('keeps waiting when the final recount at the end of the settle finds an agent working', async () => {
    const agents = new FakeAgents();
    const counts: number[] = [];
    const onAllIdle = vi.fn();
    const waiter = new RestartWaiter({ agents, onWorkingCount: (count) => counts.push(count), onAllIdle });
    waiter.start();
    // A turn starts inside the settle and no event announces it.
    agents.working = 1;
    await vi.advanceTimersByTimeAsync(RESTART_SETTLE_MS);
    expect(onAllIdle).not.toHaveBeenCalled();
    expect(waiter.isWaiting).toBe(true);
    expect(counts).toEqual([1]);
    waiter.cancel();
  });

  it('never reports a count of zero', async () => {
    const agents = new FakeAgents();
    agents.working = 2;
    const counts: number[] = [];
    const waiter = new RestartWaiter({ agents, onWorkingCount: (count) => counts.push(count), onAllIdle: () => {} });
    waiter.start();
    agents.working = 1;
    agents.emit();
    await vi.advanceTimersByTimeAsync(0);
    agents.working = 0;
    agents.emit();
    await vi.advanceTimersByTimeAsync(RESTART_SETTLE_MS);
    expect(counts).toEqual([2, 1]);
  });
});

describe('countWorkingLocalAgents', () => {
  function reader(states: Record<string, ActivityState>, overrides: Partial<WorkingAgentReader> = {}): WorkingAgentReader {
    return {
      localRunningSessionIds: () => Object.keys(states),
      automatedKeysBlocker: () => null,
      getOpenWork: () => ({ backgroundShells: [], backgroundSubagents: [] }),
      getActivityStatsSnapshot: () => null,
      getPendingDraft: () => '',
      getActivityCache: () => states,
      ...overrides,
    } as unknown as WorkingAgentReader;
  }

  it('counts a session mid-turn and leaves out one whose turn is over', () => {
    expect(countWorkingLocalAgents(reader({ first: 'thinking', second: 'idle', third: 'idle' }), 0)).toBe(1);
  });

  it('counts an idle session with a typed draft, since a restart would lose it', () => {
    expect(countWorkingLocalAgents(reader({ first: 'idle' }, { getPendingDraft: () => 'half a message' }), 0)).toBe(1);
  });

  it('adds every agent still starting', () => {
    expect(countWorkingLocalAgents(reader({ first: 'idle' }), 2)).toBe(2);
  });

  it('leaves out a running session the activity engine never reported on, so it cannot hold the restart forever', () => {
    const states: Record<string, ActivityState> = { first: 'idle' };
    expect(countWorkingLocalAgents(reader(states, { localRunningSessionIds: () => ['first', 'unreported'] }), 0)).toBe(0);
  });
});

describe('subscribeToAgentActivity', () => {
  it('follows every event that can change the count, and detaches from all of them', () => {
    const emitter = new EventEmitter();
    const onChange = vi.fn();
    const detach = subscribeToAgentActivity(emitter, onChange);
    for (const event of ['activity', 'turn-ended', 'session-changed', 'exit', 'session-removed']) emitter.emit(event);
    expect(onChange).toHaveBeenCalledTimes(5);
    detach();
    emitter.emit('activity');
    expect(onChange).toHaveBeenCalledTimes(5);
  });
});

describe('shouldAutoRestart', () => {
  const ready = {
    phase: 'ready' as const,
    autoUpdateEnabled: true,
    passwordRequired: false,
    systemIdleSeconds: AUTO_RESTART_IDLE_SECONDS,
    workingAgents: 0,
  };

  it('restarts once the computer has been idle for 15 minutes with no agent working', () => {
    expect(shouldAutoRestart(ready)).toBe(true);
  });

  it('holds for each condition that is not met', () => {
    expect(shouldAutoRestart({ ...ready, autoUpdateEnabled: false })).toBe(false);
    expect(shouldAutoRestart({ ...ready, passwordRequired: true })).toBe(false);
    expect(shouldAutoRestart({ ...ready, systemIdleSeconds: AUTO_RESTART_IDLE_SECONDS - 1 })).toBe(false);
    expect(shouldAutoRestart({ ...ready, workingAgents: 1 })).toBe(false);
    expect(shouldAutoRestart({ ...ready, phase: 'waiting' })).toBe(false);
    expect(shouldAutoRestart({ ...ready, phase: 'blocked' })).toBe(false);
  });
});
