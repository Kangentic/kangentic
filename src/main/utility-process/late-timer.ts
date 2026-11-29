/**
 * How late one of main's own timers fired, for a timer that watches a utility
 * process: the pty host's heartbeat and the retrieval worker's ready timer.
 *
 * A timer on a free loop fires within milliseconds, so a timer this late says
 * main's own loop did not run (or the whole app was not scheduled) for most of
 * the window it was meant to measure. The process it watched may have been
 * fine. It is the utility-process watchdog's threshold too
 * (`WATCHDOG_CHECK_INTERVAL_MS` times `WATCHDOG_HELD_CHECKS`). Main must not
 * import the watchdog's thread module, so `utility-pty-host-transport.test.ts`
 * pins the two equal.
 *
 * Its own module, free of imports, so the retrieval client reads it without
 * pulling in the pty host transport's graph.
 */

export const MAIN_TIMER_LATE_MS = 5_000;

/** How late a timer fired, as a fixed word for a report. The 5 s edge is
 *  `MAIN_TIMER_LATE_MS`, so a report shows whether the late-timer guard
 *  applied. */
export type LateTimerBucket = 'on_time' | '1-5s' | '5-30s' | '30s+';

export function lateTimerBucket(lateMs: number): LateTimerBucket {
  if (lateMs < 1_000) return 'on_time';
  if (lateMs <= MAIN_TIMER_LATE_MS) return '1-5s';
  if (lateMs < 30_000) return '5-30s';
  return '30s+';
}
