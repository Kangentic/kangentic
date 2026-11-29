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
 * `src/main/index.ts` stamps it from `browser-window-blur`. Focus needs no
 * stamp. The tag reads the live focus first, so a blur from one Kangentic
 * window to another reads `focused`. No electron import, so a unit test can
 * load it as is, as `browser/wake-clock.ts` does.
 */

export type BackgroundForBucket = 'focused' | '<1m' | '1-5m' | '5-30m' | '30m+' | 'never' | 'unknown';

let lastBlurAt: number | null = null;

/** Record a Kangentic window losing the OS focus. */
export function noteAppBlur(now: number = Date.now()): void {
  lastBlurAt = now;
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
  const elapsedMs = now - lastBlurAt;
  if (elapsedMs < 60_000) return '<1m';
  if (elapsedMs < 5 * 60_000) return '1-5m';
  if (elapsedMs < 30 * 60_000) return '5-30m';
  return '30m+';
}

/** Test-only: forget the last blur. */
export function resetFocusClockForTests(): void {
  lastBlurAt = null;
}
