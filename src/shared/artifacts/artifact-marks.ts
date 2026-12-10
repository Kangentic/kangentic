/**
 * The box a mark on an artifact board covers (#1370 [17]), shared by the
 * viewer page, which places badges by it, and the renderer, which sends it to
 * the agent with the note. Also when a press is a click: the Artifacts view's
 * boards and the Browser pane's Mark mode split a press at the same place.
 */

import type { ViewerMark, ViewerPoint, ViewerRect } from './artifact-viewer-protocol';

/** A press that moves less than this many screen pixels is a click: it picks an element. */
export const CLICK_SLOP_PX = 4;

export function movedPastSlop(startX: number, startY: number, x: number, y: number): boolean {
  return Math.hypot(x - startX, y - startY) >= CLICK_SLOP_PX;
}

/** The box around every point of the strokes, or null for none. */
export function strokesBox(strokes: readonly (readonly ViewerPoint[])[]): ViewerRect | null {
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const stroke of strokes) {
    for (const point of stroke) {
      left = Math.min(left, point.x);
      top = Math.min(top, point.y);
      right = Math.max(right, point.x);
      bottom = Math.max(bottom, point.y);
    }
  }
  if (!Number.isFinite(left)) return null;
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** The box around every box, or null for none. */
export function boxAround(rects: readonly ViewerRect[]): ViewerRect | null {
  if (rects.length === 0) return null;
  const left = Math.min(...rects.map((rect) => rect.x));
  const top = Math.min(...rects.map((rect) => rect.y));
  const right = Math.max(...rects.map((rect) => rect.x + rect.width));
  const bottom = Math.max(...rects.map((rect) => rect.y + rect.height));
  return { x: left, y: top, width: right - left, height: bottom - top };
}

/** The box a mark covers: around its elements and its drawing. */
export function markBox(mark: Pick<ViewerMark, 'rects' | 'strokes'>): ViewerRect | null {
  const drawing = mark.strokes ? strokesBox(mark.strokes) : null;
  return boxAround([...(mark.rects ?? []), ...(drawing ? [drawing] : [])]);
}
