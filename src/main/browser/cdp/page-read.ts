/**
 * The limit on what a screenshot reads from the page before it captures.
 *
 * A page busy in its own code answers no CDP read until that code ends, and a
 * read has no timeout of its own. Measured on a page that blocked its main
 * thread for 15 s: the screenshot sat in its first read for 13.0 s, so the
 * capture's own bound never started (decision 44 in the embedded-browser
 * decision log).
 *
 * Imports nothing from `cdp.ts`, which many tests replace whole.
 */

/** How long the page gets to answer one round of reads before the call gives up. */
export const PAGE_READ_TIMEOUT_MS = 5000;

/** The agent's next step when the page itself is why there is no image. */
export const WAIT_THEN_RETRY = 'Use kangentic_browser_wait for an element the finished page shows, then take the screenshot again.';

/**
 * The page did not answer a read in time, so the call returns no image.
 * `withGuest` turns it into the `page-not-answering` error kind.
 */
export class PageNotAnsweringError extends Error {
  constructor() {
    super(
      `The page did not answer within ${PAGE_READ_TIMEOUT_MS / 1000}s, so its own code is probably still running and no screenshot was taken. ${WAIT_THEN_RETRY}`,
    );
    this.name = 'PageNotAnsweringError';
  }
}

/** The moment a round of reads that starts now must have answered by. */
export function pageReadDeadline(): number {
  return Date.now() + PAGE_READ_TIMEOUT_MS;
}

/** What a read came to: its answer, or nothing by the deadline. */
type ReadOutcome<Value> = { answered: true; value: Value } | { answered: false };

/**
 * Races `read` against `deadline`. The read is abandoned, not cancelled: CDP has
 * no cancel, so its late answer is dropped.
 */
async function raceDeadline<Value>(deadline: number, read: Promise<Value>): Promise<ReadOutcome<Value>> {
  let timer: NodeJS.Timeout | undefined;
  const expired = new Promise<ReadOutcome<Value>>((resolve) => {
    timer = setTimeout(() => resolve({ answered: false }), Math.max(1, deadline - Date.now()));
  });
  const answer = read.then((value): ReadOutcome<Value> => ({ answered: true, value }));
  try {
    return await Promise.race([answer, expired]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** The answer to `read`, or `PageNotAnsweringError` at the deadline. */
export async function answeredBefore<Value>(deadline: number, read: Promise<Value>): Promise<Value> {
  const outcome = await raceDeadline(deadline, read);
  if (!outcome.answered) throw new PageNotAnsweringError();
  return outcome.value;
}

/** The answer to `read`, or null at the deadline, for a caller that will ask again. */
export async function answerOrNullBefore<Value>(deadline: number, read: Promise<Value>): Promise<Value | null> {
  const outcome = await raceDeadline(deadline, read);
  return outcome.answered ? outcome.value : null;
}
