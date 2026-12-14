/**
 * When a Kangentic window last gave up the OS focus, for the `background_for`
 * run-state tag (`run-state-tags.ts`).
 *
 * Sentry DESKTOP-63 and DESKTOP-43 fired while the app was in the background
 * on macOS, and `app_focused: no` was all either event could say. A window
 * behind other apps still reads `visible`, so nothing said whether the app had
 * been in the background for a second or for an hour, which is what decides
 * whether the OS was throttling it.
 *
 * `src/main/index.ts` stamps it from `browser-window-blur`. The tag reads the
 * live focus first, so a blur from one Kangentic window to another reads
 * `focused`. No electron import, so a unit test can load it as is, as
 * `browser/wake-clock.ts` does.
 *
 * It also keeps when the app last took the focus, for the `focused_for` tag
 * (`browser-window-focus`). Sentry DESKTOP-4C: a Codex hook and a Claude start
 * both landed within 3 s of the window coming back after 2.5 minutes away, and
 * `background_for=focused` could not say the window had only just come back.
 */

export type BackgroundForBucket = 'focused' | '<1m' | '1-5m' | '5-30m' | '30m+' | 'never' | 'unknown';
export type FocusedForBucket = 'background' | '<1m' | '1-5m' | '5-30m' | '30m+' | 'unknown';

/**
 * A focus this soon after a blur is the focus moving between two Kangentic
 * windows, not the app coming back: Electron blurs the one window before it
 * focuses the next, as measured on Windows. On a platform that delivers the
 * focus first, a hand-off restarts the count, and the docs say so.
 */
const WINDOW_HANDOFF_MS = 1_000;

let lastBlurAt: number | null = null;
let lastFocusAt: number | null = null;

/** Record a Kangentic window losing the OS focus. */
export function noteAppBlur(now: number = Date.now()): void {
  lastBlurAt = now;
}

/**
 * Record a Kangentic window taking the OS focus. A hand-off from another
 * Kangentic window keeps the earlier stamp, so `focused_for` counts from when
 * the app as a whole took the focus.
 */
export function noteAppFocus(now: number = Date.now()): void {
  const handOff = lastFocusAt !== null && lastBlurAt !== null && lastBlurAt >= lastFocusAt && now - lastBlurAt < WINDOW_HANDOFF_MS;
  if (!handOff) lastFocusAt = now;
}

/** When a Kangentic window last gave up the OS focus this run (epoch ms), or null if none has. */
export function lastAppBlurAt(): number | null {
  return lastBlurAt;
}

/** The bucket for a time since, on the same edges as `background_for`. */
function elapsedBucket(elapsedMs: number): '<1m' | '1-5m' | '5-30m' | '30m+' {
  if (elapsedMs < 60_000) return '<1m';
  if (elapsedMs < 5 * 60_000) return '1-5m';
  if (elapsedMs < 30 * 60_000) return '5-30m';
  return '30m+';
}

/**
 * How long the app has held the focus, bucketed. `focusedNow` is the live
 * read: false is `background`, null (no read available) is `unknown`, and so
 * is a focused app with no focus stamp this run.
 */
export function focusedForBucket(now: number, focusedNow: boolean | null): FocusedForBucket {
  if (focusedNow === null) return 'unknown';
  if (!focusedNow) return 'background';
  if (lastFocusAt === null) return 'unknown';
  return elapsedBucket(now - lastFocusAt);
}

/**
 * How long the app has been in the background, bucketed. `focusedNow` is the
 * live read: true is `focused`, null (no read available) is `unknown`. With
 * no blur this run and no focus, the app never held the focus (`never`), as a
 * launch at login behind other apps does.
 */
export function backgroundForBucket(now: number, focusedNow: boolean | null): BackgroundForBucket {
  if (focusedNow === null) return 'unknown';
  if (focusedNow) return 'focused';
  if (lastBlurAt === null) return 'never';
  return elapsedBucket(now - lastBlurAt);
}

/** Test-only: forget the last blur and focus. */
export function resetFocusClockForTests(): void {
  lastBlurAt = null;
  lastFocusAt = null;
}
