/**
 * How big the hidden page is made before a board's picture is taken of it (`artifact-still.ts`).
 */

/** Wide enough that a page lays out as it does on a desktop. */
export const PAGE_WIDTH = 1280;
export const PAGE_HEIGHT = 700;
/** The most of a tall board a picture holds, so one long page does not cost a huge one. */
const MAX_PAGE_HEIGHT = 4000;
/**
 * A copied image's bounds. It is drawn at its board's own width, so its text reads as it
 * does on the canvas at 100%, and may be taller than a card's. Chromium refuses a capture past
 * 16384 pixels on a side.
 */
const MAX_COPY_WIDTH = 3840;
const MAX_COPY_HEIGHT = 12_000;

/** A card's picture, the Timeline's board, or a copy for the clipboard. */
export type StillPurpose = 'card' | 'board' | 'copy';

/**
 * Whole rows only: a row the board fills in part, or not at all, shows the page's white under a
 * dark board. The small part added back is what scaling down to the page and up again loses.
 */
function wholeRows(height: number): number {
  return Math.floor(height + 0.01);
}

/**
 * The page's size for the whole board. A card's and the Timeline's picture keep the page's
 * width. A copy takes its canvas board's own width, which scales the board's height with it.
 * `drawnHeight` is the board's height at the page's width, with its fraction; null when the
 * page reported none.
 */
export function pictureSize(purpose: StillPurpose, drawnHeight: number | null, boardWidth: number | null): { width: number; height: number } {
  const height = drawnHeight ?? PAGE_HEIGHT;
  if (purpose !== 'copy') return { width: PAGE_WIDTH, height: Math.min(MAX_PAGE_HEIGHT, Math.max(PAGE_HEIGHT, wholeRows(height))) };
  const width = boardWidth === null ? PAGE_WIDTH : Math.min(MAX_COPY_WIDTH, Math.round(boardWidth));
  return { width, height: Math.min(MAX_COPY_HEIGHT, Math.max(1, wholeRows(height * width / PAGE_WIDTH))) };
}
