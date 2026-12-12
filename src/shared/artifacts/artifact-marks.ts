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

/** Strokes whose boxes come this close, in board pixels, are one shape. */
export const SHAPE_JOIN_PX = 12;

function boxesNear(first: ViewerRect, second: ViewerRect): boolean {
  return first.x - SHAPE_JOIN_PX <= second.x + second.width
    && second.x - SHAPE_JOIN_PX <= first.x + first.width
    && first.y - SHAPE_JOIN_PX <= second.y + second.height
    && second.y - SHAPE_JOIN_PX <= first.y + first.height;
}

/**
 * The separate shapes of a drawing, one box each. Strokes that touch are one
 * shape, so an arrow drawn as a line and a head is one, and two circles apart
 * are two.
 */
export function shapeBoxes(strokes: readonly (readonly ViewerPoint[])[]): ViewerRect[] {
  const shapes: ViewerRect[] = [];
  for (const stroke of strokes) {
    let box = strokesBox([stroke]);
    if (!box) continue;
    // Fold in every shape this stroke reaches, which can join two shapes into one.
    for (let index = shapes.length - 1; index >= 0; index -= 1) {
      if (!boxesNear(shapes[index], box)) continue;
      box = boxAround([shapes[index], box]) ?? box;
      shapes.splice(index, 1);
    }
    shapes.push(box);
  }
  // A joined box can now reach a shape it passed over, so join until nothing moves.
  for (let joined = true; joined;) {
    joined = false;
    for (let first = 0; first < shapes.length && !joined; first += 1) {
      for (let second = first + 1; second < shapes.length; second += 1) {
        if (!boxesNear(shapes[first], shapes[second])) continue;
        shapes[first] = boxAround([shapes[first], shapes[second]]) ?? shapes[first];
        shapes.splice(second, 1);
        joined = true;
        break;
      }
    }
  }
  return shapes;
}

/**
 * Where a mark's number shows: on each element it picked, and on each shape
 * it drew. Each box's top left corner holds one badge, so every part of a
 * note says which note it belongs to.
 */
export function badgeBoxes(mark: Pick<ViewerMark, 'rects' | 'strokes'>): ViewerRect[] {
  return [...(mark.rects ?? []), ...(mark.strokes ? shapeBoxes(mark.strokes) : [])];
}

/** The box a mark covers: around its elements and its drawing. */
export function markBox(mark: Pick<ViewerMark, 'rects' | 'strokes'>): ViewerRect | null {
  const drawing = mark.strokes ? strokesBox(mark.strokes) : null;
  return boxAround([...(mark.rects ?? []), ...(drawing ? [drawing] : [])]);
}
