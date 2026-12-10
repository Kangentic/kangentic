/**
 * The geometry of marking a board (#1370 [17]): when a press is a click and
 * when a drag, how a stroke is thinned, where a badge sits, and where the
 * canvas moves to show a mark. Pure, so the unit tier runs it.
 */

import { VIEWER_MAX_STROKE_POINTS, type ViewerPoint, type ViewerRect } from '../shared/artifacts/artifact-viewer-protocol';
import type { ViewState } from './view-math';

export { CLICK_SLOP_PX, markBox, movedPastSlop, strokesBox } from '../shared/artifacts/artifact-marks';

/** Board pixels between two kept points of a stroke. */
const STROKE_MIN_STEP = 2;

/** Half a badge, in board pixels: the badge is 18 wide. */
export const BADGE_RADIUS = 9;

/** The stroke with `point` added, unless it is too close to the last point or the stroke is full. */
export function appendStrokePoint(points: ViewerPoint[], point: ViewerPoint): ViewerPoint[] {
  if (points.length >= VIEWER_MAX_STROKE_POINTS) return points;
  const last = points[points.length - 1];
  if (last && Math.hypot(point.x - last.x, point.y - last.y) < STROKE_MIN_STEP) return points;
  return [...points, { x: Math.round(point.x * 10) / 10, y: Math.round(point.y * 10) / 10 }];
}

/**
 * Where a mark's badge is centered: on its box's top left corner, kept a
 * badge's half inside the board so the board's edge never cuts it.
 */
export function badgeCenter(box: ViewerRect, boardWidth: number, boardHeight: number): ViewerPoint {
  const clamp = (value: number, max: number) => Math.min(Math.max(value, BADGE_RADIUS), Math.max(BADGE_RADIUS, max - BADGE_RADIUS));
  return { x: clamp(box.x, boardWidth), y: clamp(box.y, boardHeight) };
}

/** The view that puts `point` (in layer pixels) at the middle of the canvas, at the current zoom. */
export function viewCenteredOn(view: ViewState, point: ViewerPoint, canvasWidth: number, canvasHeight: number): ViewState {
  return { x: canvasWidth / 2 - point.x * view.zoom, y: canvasHeight / 2 - point.y * view.zoom, zoom: view.zoom };
}

/** Ease out, for the glide to a mark. */
export function easeOutCubic(progress: number): number {
  const clamped = Math.min(Math.max(progress, 0), 1);
  return 1 - (1 - clamped) ** 3;
}
