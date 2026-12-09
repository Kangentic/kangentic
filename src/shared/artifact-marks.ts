/**
 * The box a mark on an artifact board covers (#1370 [17]), shared by the
 * viewer page, which places badges by it, and the renderer, which sends it to
 * the agent with the note.
 */

import type { ViewerMark, ViewerPoint, ViewerRect } from './artifact-viewer-protocol';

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

/** The box a mark covers: its element's, or its drawing's. */
export function markBox(mark: Pick<ViewerMark, 'rect' | 'strokes'>): ViewerRect | null {
  if (mark.rect) return mark.rect;
  return mark.strokes ? strokesBox(mark.strokes) : null;
}
