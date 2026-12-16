/**
 * Asking a board's own frame, in the hidden page that shows it. A frame can go away, or run a
 * script that never answers, so every ask has a time limit.
 *
 * Only types load Electron here, so a browser test runs its callers.
 */

import type { WebContents, WebFrameMain } from 'electron';

/**
 * Run in a board's own frame: every animation that ends jumps to its end, so a board that slides or
 * fades in is read and pictured at rest, however long it takes to arrive. The `resize` has the board
 * say its height again (`board-height-reporter.ts`). Only for a hidden page: on screen, it plays.
 * One a script holds still at a playback rate of 0 cannot be ended, and stays where it is.
 */
export const END_ENTRANCES_SCRIPT = `(() => {
  for (const animation of document.getAnimations()) {
    if (animation.playState === 'running' && animation.timeline === document.timeline && Number.isFinite(animation.effect?.getComputedTiming().endTime)) try { animation.finish(); } catch {}
  }
  dispatchEvent(new Event('resize'));
})()`;

/** The frame loaded from `address`, or undefined when the page has none. */
export function frameAt(guest: WebContents, address: unknown): WebFrameMain | undefined {
  return guest.mainFrame.framesInSubtree.find((candidate) => candidate !== guest.mainFrame && candidate.url === address);
}

/**
 * What `ask` resolves to, or null once `longestMs` has passed or it failed. Started here, since
 * Electron throws at once, with no promise, for a frame that is already gone.
 */
export async function within(longestMs: number, ask: () => unknown): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const longest = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), longestMs); });
  const asked = (async () => ask())();
  const answer = await Promise.race([longest, asked.catch(() => null)]); // report-ok: a board that cannot be asked gives no answer, and each caller has a way on without one
  clearTimeout(timer);
  return answer;
}
