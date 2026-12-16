/**
 * Asking a board's own frame, in the hidden page that shows it. A frame can go away, or run a
 * script that never answers, so every ask has a time limit.
 *
 * Only types load Electron here, so a browser test runs its callers.
 */

import type { WebContents, WebFrameMain } from 'electron';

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
