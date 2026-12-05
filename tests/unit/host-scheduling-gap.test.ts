/**
 * The account service asks this module whether the pty host went unscheduled
 * during a usage or sign-in read (Sentry DESKTOP-4E). If the transport's source
 * were never set, every timed-out read would read `unknown` and report as
 * before, with nothing failing. These pin the delegation and that default.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { hostSchedulingGap, setHostSchedulingGapSource, settledHostGapSince, type HostSchedulingGap, type HostSchedulingGapMark } from '../../src/main/pty/host/host-scheduling-gap';
import { HOST_STDERR_SETTLE_MS } from '../../src/main/pty/host/pty-host-request-errors';

describe('hostSchedulingGap', () => {
  afterEach(() => {
    setHostSchedulingGapSource(null);
  });

  it('reads unknown with no source set', () => {
    expect(hostSchedulingGap.since(hostSchedulingGap.mark())).toBe('unknown');
  });

  it('asks the source that is set when the read is made, with the mark it gave', () => {
    const tail = {};
    const marks: HostSchedulingGapMark[] = [];
    setHostSchedulingGapSource({
      mark: () => ({ tail, seen: 2 }),
      since: (mark) => {
        marks.push(mark);
        return 'yes';
      },
    });

    const mark = hostSchedulingGap.mark();

    expect(hostSchedulingGap.since(mark)).toBe('yes');
    expect(marks).toEqual([{ tail, seen: 2 }]);
  });

  it('reads unknown for a mark taken before any source was set', () => {
    const mark = hostSchedulingGap.mark();
    setHostSchedulingGapSource({ mark: () => ({ tail: {}, seen: 0 }), since: () => 'yes' });

    expect(hostSchedulingGap.since(mark)).toBe('unknown');
  });
});

describe('settledHostGapSince', () => {
  const tail = {};

  afterEach(() => {
    setHostSchedulingGapSource(null);
    vi.useRealTimers();
  });

  it('answers yes at once, with no timer set', async () => {
    vi.useFakeTimers();
    setHostSchedulingGapSource({ mark: () => ({ tail, seen: 0 }), since: () => 'yes' });

    const answer = settledHostGapSince(hostSchedulingGap.mark());

    expect(vi.getTimerCount()).toBe(0);
    expect(await answer).toBe('yes');
  });

  it('asks again after the settle when the first answer is no, and takes the later answer', async () => {
    vi.useFakeTimers();
    let current: HostSchedulingGap = 'no';
    setHostSchedulingGapSource({ mark: () => ({ tail, seen: 0 }), since: () => current });
    let answered: HostSchedulingGap | null = null;

    const pending = settledHostGapSince(hostSchedulingGap.mark()).then((answer) => { answered = answer; });
    expect(vi.getTimerCount()).toBe(1);

    // The host writes its line once it runs again, just after the work ended.
    current = 'yes';
    await vi.advanceTimersByTimeAsync(HOST_STDERR_SETTLE_MS - 1);
    expect(answered).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    await pending;

    expect(answered).toBe('yes');
  });

  it('stays no when no line arrives within the settle', async () => {
    vi.useFakeTimers();
    setHostSchedulingGapSource({ mark: () => ({ tail, seen: 0 }), since: () => 'no' });

    const pending = settledHostGapSince(hostSchedulingGap.mark());
    await vi.advanceTimersByTimeAsync(HOST_STDERR_SETTLE_MS);

    expect(await pending).toBe('no');
  });

  it('answers unknown at once, with no timer, for no mark and for a mark taken with no host stderr', async () => {
    vi.useFakeTimers();
    setHostSchedulingGapSource({ mark: () => ({ tail, seen: 0 }), since: () => 'yes' });

    const noMark = settledHostGapSince(null);
    const noTail = settledHostGapSince({ tail: null, seen: 0 });

    expect(vi.getTimerCount()).toBe(0);
    expect(await noMark).toBe('unknown');
    expect(await noTail).toBe('unknown');
  });
});
