/**
 * The geometry of marking a board (#1370 [17]): when a press is a click and
 * when a drag, how a stroke is thinned, how much of an element shows, and where the
 * canvas moves to show a mark. Pure, so the unit tier runs it.
 */

import { VIEWER_MAX_STROKE_POINTS, type ViewerPoint, type ViewerRect } from '../shared/artifacts/artifact-viewer-protocol';
import type { ViewState } from './view-math';

export { CLICK_SLOP_PX, badgeBoxes, markBox, movedPastSlop, strokesBox } from '../shared/artifacts/artifact-marks';

/** Board pixels between two kept points of a stroke. */
const STROKE_MIN_STEP = 2;

/** The stroke with `point` added, unless it is too close to the last point or the stroke is full. */
export function appendStrokePoint(points: ViewerPoint[], point: ViewerPoint): ViewerPoint[] {
  if (points.length >= VIEWER_MAX_STROKE_POINTS) return points;
  const last = points[points.length - 1];
  if (last && Math.hypot(point.x - last.x, point.y - last.y) < STROKE_MIN_STEP) return points;
  return [...points, { x: Math.round(point.x * 10) / 10, y: Math.round(point.y * 10) / 10 }];
}

/** The part of an element's box that its board shows. */
export function clipToBoard(rect: ViewerRect, boardWidth: number, boardHeight: number): ViewerRect {
  const clamp = (value: number, max: number) => Math.min(Math.max(value, 0), max);
  const x = clamp(rect.x, boardWidth);
  const y = clamp(rect.y, boardHeight);
  return { x, y, width: clamp(rect.x + rect.width, boardWidth) - x, height: clamp(rect.y + rect.height, boardHeight) - y };
}

/** The view that puts `point` (in layer pixels) at the middle of the canvas, at the current zoom. */
export function viewCenteredOn(view: ViewState, point: ViewerPoint, canvasWidth: number, canvasHeight: number): ViewState {
  return { x: canvasWidth / 2 - point.x * view.zoom, y: canvasHeight / 2 - point.y * view.zoom, zoom: view.zoom };
}

/** How far `point` is from `rect`: zero inside it. */
function distanceToRect(point: ViewerPoint, rect: ViewerRect): number {
  const dx = Math.max(rect.x - point.x, 0, point.x - (rect.x + rect.width));
  const dy = Math.max(rect.y - point.y, 0, point.y - (rect.y + rect.height));
  return Math.hypot(dx, dy);
}

/**
 * The board a stroke belongs to (#1370 [79]): a drag draws from anywhere, so a stroke that starts
 * off every board belongs to the first board its line passes over, else the board nearest where
 * it started. Points and boards are in one space (the screen). -1 when there are no boards.
 */
export function strokeBoard(points: readonly ViewerPoint[], boards: readonly ViewerRect[]): number {
  if (boards.length === 0 || points.length === 0) return -1;
  for (const point of points) {
    const touched = boards.findIndex((rect) => distanceToRect(point, rect) === 0);
    if (touched !== -1) return touched;
  }
  return nearestBoard(points[0], boards);
}

/** The board nearest `point`, or -1 when there are none. */
export function nearestBoard(point: ViewerPoint, boards: readonly ViewerRect[]): number {
  let nearest = -1;
  let nearestDistance = Infinity;
  boards.forEach((rect, index) => {
    const distance = distanceToRect(point, rect);
    if (distance < nearestDistance) {
      nearest = index;
      nearestDistance = distance;
    }
  });
  return nearest;
}

/** Ease out, for the glide to a mark. */
export function easeOutCubic(progress: number): number {
  const clamped = Math.min(Math.max(progress, 0), 1);
  return 1 - (1 - clamped) ** 3;
}
