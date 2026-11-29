/**
 * The App Nap holder (`src/main/platform/app-nap-holder.ts`) decides when a Mac
 * holds the activity that keeps Kangentic out of App Nap (Sentry DESKTOP-63,
 * DESKTOP-43). Held too little, a backgrounded agent's terminals slow to a
 * crawl; held too long, an idle app never naps. Each case drives the real
 * holder over a session-manager emitter and counts the begins and ends.
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { APP_NAP_TAIL_MS, AppNapHolder, attachToSessionManager } from '../../src/main/platform/app-nap-holder';

interface Fixture {
  sessionManager: EventEmitter;
  activity: { begin: ReturnType<typeof vi.fn>; end: ReturnType<typeof vi.fn> };
  holder: AppNapHolder;
  detach: () => void;
  reporter: { report: ReturnType<typeof vi.fn> };
}

/** Main's shape: the holder fed from a session manager's events. The pty host
 *  calls the same two methods from its commands (`pty-host-core-app-nap.test.ts`). */
function makeFixture(): Fixture {
  const sessionManager = new EventEmitter();
  const activity = { begin: vi.fn(), end: vi.fn() };
  const reporter = { report: vi.fn(() => true) };
  const holder = new AppNapHolder({ activity, reporter });
  const detach = attachToSessionManager(holder, sessionManager);
  return { sessionManager, activity, holder, detach, reporter };
}

let fixture: Fixture;

beforeEach(() => {
  vi.useFakeTimers();
  fixture = makeFixture();
});

afterEach(() => {
  fixture.detach();
  fixture.holder.dispose();
  vi.useRealTimers();
});

describe('AppNapHolder', () => {
  it('begins on the first active session', () => {
    expect(fixture.activity.begin).not.toHaveBeenCalled();
    fixture.sessionManager.emit('activity', 'session-a', 'thinking');
    expect(fixture.activity.begin).toHaveBeenCalledTimes(1);
  });

  it('never begins twice while held', () => {
    fixture.sessionManager.emit('activity', 'session-a', 'thinking');
    fixture.sessionManager.emit('activity', 'session-a', 'thinking');
    fixture.sessionManager.emit('activity', 'session-b', 'thinking');
    fixture.sessionManager.emit('activity', 'session-a', 'idle');
    expect(fixture.activity.begin).toHaveBeenCalledTimes(1);
    expect(fixture.activity.end).not.toHaveBeenCalled();
  });

  it('ends one tail after the last session goes idle, and not before', () => {
    fixture.sessionManager.emit('activity', 'session-a', 'thinking');
    fixture.sessionManager.emit('activity', 'session-b', 'thinking');
    fixture.sessionManager.emit('activity', 'session-a', 'idle');
    vi.advanceTimersByTime(APP_NAP_TAIL_MS * 2);
    expect(fixture.activity.end).not.toHaveBeenCalled();

    fixture.sessionManager.emit('activity', 'session-b', 'idle');
    vi.advanceTimersByTime(APP_NAP_TAIL_MS - 1);
    expect(fixture.activity.end).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(fixture.activity.end).toHaveBeenCalledTimes(1);
  });

  it('cancels the end when a session goes active during the tail', () => {
    fixture.sessionManager.emit('activity', 'session-a', 'thinking');
    fixture.sessionManager.emit('activity', 'session-a', 'idle');
    vi.advanceTimersByTime(APP_NAP_TAIL_MS / 2);
    fixture.sessionManager.emit('activity', 'session-b', 'thinking');
    vi.advanceTimersByTime(APP_NAP_TAIL_MS * 2);
    expect(fixture.activity.end).not.toHaveBeenCalled();
    expect(fixture.activity.begin).toHaveBeenCalledTimes(1);

    // The next idle starts a fresh tail, measured from that idle.
    fixture.sessionManager.emit('activity', 'session-b', 'idle');
    vi.advanceTimersByTime(APP_NAP_TAIL_MS);
    expect(fixture.activity.end).toHaveBeenCalledTimes(1);
  });

  it('measures the tail from the last idle, not from an earlier one the activity cancelled', () => {
    fixture.sessionManager.emit('activity', 'session-a', 'thinking');
    fixture.sessionManager.emit('activity', 'session-a', 'idle');
    vi.advanceTimersByTime(APP_NAP_TAIL_MS / 2);
    fixture.sessionManager.emit('activity', 'session-a', 'thinking');
    vi.advanceTimersByTime(APP_NAP_TAIL_MS / 4);
    fixture.sessionManager.emit('activity', 'session-a', 'idle');
    // Past the first idle's tail, inside the second's.
    vi.advanceTimersByTime(APP_NAP_TAIL_MS / 2);
    expect(fixture.activity.end).not.toHaveBeenCalled();
    vi.advanceTimersByTime(APP_NAP_TAIL_MS / 2);
    expect(fixture.activity.end).toHaveBeenCalledTimes(1);
  });

  it('treats a removed session as idle', () => {
    fixture.sessionManager.emit('activity', 'session-a', 'thinking');
    fixture.sessionManager.emit('session-removed', 'session-a', { id: 'session-a' });
    vi.advanceTimersByTime(APP_NAP_TAIL_MS);
    expect(fixture.activity.end).toHaveBeenCalledTimes(1);
  });

  it('treats an exited session as idle, since a crash or a suspend mid-turn sends no idle edge', () => {
    fixture.sessionManager.emit('activity', 'session-a', 'thinking');
    fixture.sessionManager.emit('exit', 'session-a', -1);
    vi.advanceTimersByTime(APP_NAP_TAIL_MS);
    expect(fixture.activity.end).toHaveBeenCalledTimes(1);
  });

  it('counts a permission prompt as idle, as the shared classifier does', () => {
    fixture.sessionManager.emit('activity', 'session-a', 'thinking');
    fixture.sessionManager.emit('activity', 'session-a', 'permission');
    vi.advanceTimersByTime(APP_NAP_TAIL_MS);
    expect(fixture.activity.end).toHaveBeenCalledTimes(1);
  });

  it('never begins for idle sessions alone, and never ends what it did not begin', () => {
    fixture.sessionManager.emit('activity', 'session-a', 'idle');
    fixture.sessionManager.emit('session-removed', 'session-a', { id: 'session-a' });
    vi.advanceTimersByTime(APP_NAP_TAIL_MS * 2);
    expect(fixture.activity.begin).not.toHaveBeenCalled();
    expect(fixture.activity.end).not.toHaveBeenCalled();
  });

  it('begins again after an end', () => {
    fixture.sessionManager.emit('activity', 'session-a', 'thinking');
    fixture.sessionManager.emit('activity', 'session-a', 'idle');
    vi.advanceTimersByTime(APP_NAP_TAIL_MS);
    fixture.sessionManager.emit('activity', 'session-a', 'thinking');
    expect(fixture.activity.begin).toHaveBeenCalledTimes(2);
    expect(fixture.activity.end).toHaveBeenCalledTimes(1);
  });

  it('reports a throwing activity call instead of unwinding the emitter', () => {
    const failure = new TypeError('native call failed');
    fixture.activity.begin.mockImplementation(() => { throw failure; });
    expect(() => fixture.sessionManager.emit('activity', 'session-a', 'thinking')).not.toThrow();
    expect(fixture.reporter.report).toHaveBeenCalledWith(failure, { tags: { stage: 'holder' } });
  });

  it('reports a throwing end inside the tail timer as stage holder, and the timer callback does not throw', () => {
    const failure = new TypeError('native end failed');
    fixture.activity.end.mockImplementation(() => { throw failure; });
    fixture.sessionManager.emit('activity', 'session-a', 'thinking');
    fixture.sessionManager.emit('activity', 'session-a', 'idle');
    expect(() => vi.advanceTimersByTime(APP_NAP_TAIL_MS)).not.toThrow();
    expect(fixture.activity.end).toHaveBeenCalledTimes(1);
    expect(fixture.reporter.report).toHaveBeenCalledTimes(1);
    expect(fixture.reporter.report).toHaveBeenCalledWith(failure, { tags: { stage: 'holder' } });
  });

  it('drops the pending tail on dispose, and acts on nothing after it', () => {
    fixture.sessionManager.emit('activity', 'session-a', 'thinking');
    fixture.sessionManager.emit('activity', 'session-a', 'idle');
    fixture.holder.dispose();
    vi.advanceTimersByTime(APP_NAP_TAIL_MS * 2);
    fixture.sessionManager.emit('activity', 'session-b', 'thinking');
    expect(fixture.activity.end).not.toHaveBeenCalled();
    expect(fixture.activity.begin).toHaveBeenCalledTimes(1);
  });

  it('detaches every session-manager listener it added', () => {
    fixture.detach();
    for (const event of ['activity', 'exit', 'session-removed']) {
      expect(fixture.sessionManager.listenerCount(event)).toBe(0);
    }
  });
});
