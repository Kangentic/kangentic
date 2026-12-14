/**
 * The clock behind the centered loading spinner.
 *
 * A window that waits draws nothing for its first 200 ms, then one spinner. A
 * usual open is over before that, so it shows no spinner at all.
 *
 * The 200 ms counts from the start of an unbroken wait, not from one spinner's
 * own mount. A window can wait in steps, each drawn by a different element:
 * the Changes window waits for its chunk, the task row, the board and the
 * changes. A clock per element would start over at every step, so a window
 * that waited a second in four steps would never show it was waiting.
 *
 * Every function takes the time it is called at, so the module holds no timer
 * and a test drives it with plain numbers.
 */

/** How long a wait runs before its spinner shows. */
export const SPINNER_WAIT_MS = 200;

/**
 * How long after the last spinner left a new one still counts as the same
 * wait. One step usually replaces the last in a single commit, a gap of zero.
 * This covers a step that takes a commit of its own in between.
 */
export const SPINNER_STREAK_GAP_MS = 50;

interface SpinnerWaitState {
  /** Spinners mounted now. */
  activeCount: number;
  /** When the unbroken wait began. Null before the first one. */
  streakStartedAtMs: number | null;
  /** When the last spinner of the wait left. */
  lastEndedAtMs: number;
}

// hmr-safe: a re-evaluation only starts the 200 ms of a wait in flight over.
const waitState: SpinnerWaitState = { activeCount: 0, streakStartedAtMs: null, lastEndedAtMs: 0 };

/** When the wait a spinner mounting now would join began, or null for none. */
function joinableStreakStartMs(nowMs: number): number | null {
  if (waitState.streakStartedAtMs === null) return null;
  if (waitState.activeCount > 0) return waitState.streakStartedAtMs;
  return nowMs - waitState.lastEndedAtMs <= SPINNER_STREAK_GAP_MS ? waitState.streakStartedAtMs : null;
}

/** How long a spinner mounting now has left before it may show. Reads only. */
export function spinnerWaitRemainingMs(nowMs: number): number {
  const startedAtMs = joinableStreakStartMs(nowMs);
  if (startedAtMs === null) return SPINNER_WAIT_MS;
  return Math.max(0, SPINNER_WAIT_MS - (nowMs - startedAtMs));
}

/** A spinner mounted. Answers how long it has left before it may show. */
export function beginSpinnerWait(nowMs: number): number {
  if (joinableStreakStartMs(nowMs) === null) waitState.streakStartedAtMs = nowMs;
  waitState.activeCount += 1;
  return spinnerWaitRemainingMs(nowMs);
}

/** A spinner unmounted. */
export function endSpinnerWait(nowMs: number): void {
  waitState.activeCount = Math.max(0, waitState.activeCount - 1);
  if (waitState.activeCount === 0) waitState.lastEndedAtMs = nowMs;
}
