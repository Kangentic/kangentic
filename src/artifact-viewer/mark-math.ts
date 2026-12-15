/**
 * The geometry of marking a board (#1370 [17]): when a press is a click and
 * when a drag, how a stroke is thinned, how much of an element shows, and where the
 * canvas moves to show a mark. Pure, so the unit tier runs it.
 */

import { VIEWER_MAX_STROKE_POINTS, type ViewerInsets, type ViewerPoint, type ViewerRect } from '../shared/artifacts/artifact-viewer-protocol';
import { MIN_ZOOM, clampZoom } from '../shared/artifacts/view-zoom';
import type { ViewState } from './view-math';

export { CLICK_SLOP_PX, badgeBoxes, boxAround, markBox, movedPastSlop, strokesBox } from '../shared/artifacts/artifact-marks';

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

/** A badge's width and height, as `.mark-badge` in viewer.css draws it. */
export const BADGE_SIZE = 20;

function onBoard(point: ViewerPoint, boardWidth: number, boardHeight: number): boolean {
  return point.x >= 0 && point.y >= 0 && point.x <= boardWidth && point.y <= boardHeight;
}

/** The part of the segment from `start` to `end` inside the board, or null when it never crosses it (Liang-Barsky). */
function segmentOnBoard(start: ViewerPoint, end: ViewerPoint, boardWidth: number, boardHeight: number): [ViewerPoint, ViewerPoint] | null {
  const deltaX = end.x - start.x;
  const deltaY = end.y - start.y;
  let enter = 0;
  let leave = 1;
  const edges: [number, number][] = [[-deltaX, start.x], [deltaX, boardWidth - start.x], [-deltaY, start.y], [deltaY, boardHeight - start.y]];
  for (const [direction, room] of edges) {
    if (direction === 0) {
      if (room < 0) return null;
      continue;
    }
    const crossing = room / direction;
    if (direction < 0) enter = Math.max(enter, crossing);
    else leave = Math.min(leave, crossing);
    if (enter > leave) return null;
  }
  const at = (fraction: number): ViewerPoint => ({ x: start.x + fraction * deltaX, y: start.y + fraction * deltaY });
  return [at(enter), at(leave)];
}

/** Steps along each segment when looking for a line's point nearest the board, so a sparse line is not read by its ends alone. */
const NEAREST_STEPS = 8;

/** The point of `stroke` nearest the board, where an arrow drawn short of it points. */
function pointNearestBoard(stroke: readonly ViewerPoint[], boardWidth: number, boardHeight: number): ViewerPoint {
  const board = { x: 0, y: 0, width: boardWidth, height: boardHeight };
  let nearest = stroke[0];
  let nearestDistance = distanceToRect(nearest, board);
  for (let index = 1; index < stroke.length; index += 1) {
    const from = stroke[index - 1];
    const to = stroke[index];
    for (let step = 1; step <= NEAREST_STEPS; step += 1) {
      const fraction = step / NEAREST_STEPS;
      const point = { x: from.x + (to.x - from.x) * fraction, y: from.y + (to.y - from.y) * fraction };
      const distance = distanceToRect(point, board);
      if (distance < nearestDistance) {
        nearest = point;
        nearestDistance = distance;
      }
    }
  }
  return nearest;
}

/**
 * The part of each stroke its board shows, cut where the line crosses the
 * board's edge. A stroke that never reaches the board is its point nearest the
 * board, so its number sits on the edge beside what it points at.
 */
export function strokesOnBoard(strokes: readonly (readonly ViewerPoint[])[], boardWidth: number, boardHeight: number): ViewerPoint[][] {
  return strokes.map((stroke) => {
    const shown = stroke.length === 1 ? stroke.filter((point) => onBoard(point, boardWidth, boardHeight)) : [];
    for (let index = 1; index < stroke.length; index += 1) {
      const part = segmentOnBoard(stroke[index - 1], stroke[index], boardWidth, boardHeight);
      if (part) shown.push(...part);
    }
    if (shown.length > 0 || stroke.length === 0) return shown;
    return [pointNearestBoard(stroke, boardWidth, boardHeight)];
  });
}

/**
 * Where a mark's badges sit: the top left corner of each part (`badgeBoxes`),
 * kept on the board. A line drawn in from past the board's edge is numbered
 * where it meets the board, next to what it points at. A badge that would
 * cover one already placed for the same mark is left out.
 */
export function badgeSpots(parts: readonly ViewerRect[], boardWidth: number, boardHeight: number): ViewerPoint[] {
  const spots: ViewerPoint[] = [];
  for (const part of parts) {
    const shown = clipToBoard(part, boardWidth, boardHeight);
    const covers = spots.some((spot) => Math.abs(spot.x - shown.x) < BADGE_SIZE && Math.abs(spot.y - shown.y) < BADGE_SIZE);
    if (!covers) spots.push({ x: shown.x, y: shown.y });
  }
  return spots;
}

/** Screen room kept around the marks when the view moves to show them, which a badge's half overhangs. */
const SHOW_MARGIN = 24;

/**
 * The view that shows `box` (in layer pixels) whole between the insets, or null
 * when `view` already does. It zooms out only as far as it must, never in, and
 * centers the box. The picture sent with notes is taken after it, so the agent
 * sees every mark, the parts drawn past a board's edge included.
 */
export function viewShowing(view: ViewState, box: ViewerRect, viewportWidth: number, viewportHeight: number, insets: ViewerInsets): ViewState | null {
  const left = SHOW_MARGIN;
  const right = viewportWidth - SHOW_MARGIN;
  const top = insets.top + SHOW_MARGIN;
  const bottom = viewportHeight - insets.bottom - SHOW_MARGIN;
  if (right <= left || bottom <= top) return null;
  const shownLeft = view.x + box.x * view.zoom;
  const shownTop = view.y + box.y * view.zoom;
  // A pixel of slack: the view this returns is rounded to whole pixels, so a box it fitted
  // exactly can sit a fraction past an edge, and the next ask would move it again for nothing.
  const shown = shownLeft >= left - 1 && shownTop >= top - 1
    && shownLeft + box.width * view.zoom <= right + 1 && shownTop + box.height * view.zoom <= bottom + 1;
  if (shown) return null;
  // A view already under MIN_ZOOM (a tall canvas in Fit view) stays there, since this never zooms in.
  const zoom = clampZoom(Math.min(view.zoom, (right - left) / Math.max(box.width, 1), (bottom - top) / Math.max(box.height, 1)), Math.min(MIN_ZOOM, view.zoom));
  return {
    x: Math.round((left + right) / 2 - (box.x + box.width / 2) * zoom),
    y: Math.round((top + bottom) / 2 - (box.y + box.height / 2) * zoom),
    zoom,
  };
}

/** The view that puts `point` (in layer pixels) at the middle of the canvas, at the current zoom. */
export function viewCenteredOn(view: ViewState, point: ViewerPoint, canvasWidth: number, canvasHeight: number): ViewState {
  return { x: canvasWidth / 2 - point.x * view.zoom, y: canvasHeight / 2 - point.y * view.zoom, zoom: view.zoom };
}

/** How far `point` is from `rect`: zero inside it. */
function distanceToRect(point: ViewerPoint, rect: ViewerRect): number {
  const deltaX = Math.max(rect.x - point.x, 0, point.x - (rect.x + rect.width));
  const deltaY = Math.max(rect.y - point.y, 0, point.y - (rect.y + rect.height));
  return Math.hypot(deltaX, deltaY);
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

/**
 * The board a Box drag belongs to (#1370 [79]): like Draw, a box starts anywhere, so one that
 * starts off every board belongs to the board it covers most, else the board nearest its start.
 * The box and boards are in one space (the screen). -1 when there are no boards.
 */
export function boxBoard(start: ViewerPoint, box: ViewerRect, boards: readonly ViewerRect[]): number {
  const under = boards.findIndex((rect) => distanceToRect(start, rect) === 0);
  if (under !== -1) return under;
  let most = -1;
  let mostArea = 0;
  boards.forEach((rect, index) => {
    const width = Math.min(rect.x + rect.width, box.x + box.width) - Math.max(rect.x, box.x);
    const height = Math.min(rect.y + rect.height, box.y + box.height) - Math.max(rect.y, box.y);
    const area = width > 0 && height > 0 ? width * height : 0;
    if (area > mostArea) {
      most = index;
      mostArea = area;
    }
  });
  return most !== -1 ? most : nearestBoard(start, boards);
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
