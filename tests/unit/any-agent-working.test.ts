/**
 * `anyAgentWorking` decides whether a pty host stall with no App Nap activity
 * held is macOS napping an idle app, which is counted, or a hold that should
 * have been on, which is reported (Sentry DESKTOP-43 on 0.72.0). Reading a
 * crashed session as working would report every idle stall for the rest of the run.
 *
 * Tier: Unit.
 */
import { describe, expect, it } from 'vitest';
import { anyAgentWorking } from '../../src/main/pty/agent-safe-point';
import type { ActivityState, Session, SessionStatus } from '../../src/shared/types';

function reader(sessions: Array<{ id: string; status: SessionStatus; activity?: ActivityState }>) {
  const activityCache: Record<string, ActivityState> = {};
  for (const session of sessions) {
    if (session.activity) activityCache[session.id] = session.activity;
  }
  return {
    listSessions: () => sessions.map(({ id, status }) => ({ id, status }) as Session),
    getActivityCache: () => activityCache,
  };
}

describe('anyAgentWorking', () => {
  it('is true while one running session is mid-turn, whatever the others do', () => {
    expect(anyAgentWorking(reader([
      { id: 'a', status: 'running', activity: 'idle' },
      { id: 'b', status: 'running', activity: 'thinking' },
    ]))).toBe(true);
  });

  it('is false with no session, and for sessions that are idle, waiting on a prompt or not yet heard from', () => {
    expect(anyAgentWorking(reader([]))).toBe(false);
    expect(anyAgentWorking(reader([
      { id: 'a', status: 'running', activity: 'idle' },
      { id: 'b', status: 'running', activity: 'permission' },
      { id: 'c', status: 'running' },
    ]))).toBe(false);
  });

  it('is false for a session that ended mid-turn, whose last activity still reads thinking', () => {
    expect(anyAgentWorking(reader([
      { id: 'a', status: 'exited', activity: 'thinking' },
      { id: 'b', status: 'suspended', activity: 'thinking' },
    ]))).toBe(false);
  });
});
