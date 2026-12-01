/**
 * The account service asks this module whether the pty host went unscheduled
 * during a usage or sign-in read (Sentry DESKTOP-4E). If the transport's source
 * were never set, every timed-out read would read `unknown` and report as
 * before, with nothing failing. These pin the delegation and that default.
 */
import { afterEach, describe, expect, it } from 'vitest';
import { hostSchedulingGap, setHostSchedulingGapSource, type HostSchedulingGapMark } from '../../src/main/pty/host/host-scheduling-gap';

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
