import { describe, it, expect } from 'vitest';
import { lateTimerBucket, MAIN_TIMER_LATE_MS } from '../../src/main/utility-process/late-timer';

// The bucket word on a ready-timeout report says whether the late-timer guard applied.
// The retrieval client re-arms only above MAIN_TIMER_LATE_MS, so a report that read a
// re-armed timer as '1-5s' (or a counted one as '5-30s') would mislead triage.
describe('lateTimerBucket', () => {
  const cases: Array<[number, string]> = [
    [0, 'on_time'],
    [999, 'on_time'],
    [1_000, '1-5s'],
    [5_000, '1-5s'],
    [5_001, '5-30s'],
    [29_999, '5-30s'],
    [30_000, '30s+'],
    [24 * 3_600_000, '30s+'],
  ];

  for (const [lateMs, expected] of cases) {
    it(`reads ${lateMs} ms late as ${expected}`, () => {
      expect(lateTimerBucket(lateMs)).toBe(expected);
    });
  }

  it('puts the 1-5s edge on the re-arm guard: the guard value is the last 1-5s and the next ms is 5-30s', () => {
    expect(lateTimerBucket(MAIN_TIMER_LATE_MS)).toBe('1-5s');
    expect(lateTimerBucket(MAIN_TIMER_LATE_MS + 1)).toBe('5-30s');
  });
});
