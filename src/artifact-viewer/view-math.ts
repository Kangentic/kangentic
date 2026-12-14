/**
 * The canvas viewer's arithmetic (#1370): where boards sit, how a zoom keeps
 * the point under the pointer still, and which height reports a board is
 * allowed to take. Pure, so the unit tier runs it without a page
 * (tests/unit/artifact-viewer-math.test.ts).
 */

import type { ViewerInsets, ViewerViewState } from '../shared/artifacts/artifact-viewer-protocol';
import { clampZoom, zoomAt } from '../shared/artifacts/view-zoom';

export { KEYBOARD_ZOOM_STEP, MAX_ZOOM, MIN_ZOOM, clampZoom, wheelPan, wheelZoom, zoomAt } from '../shared/artifacts/view-zoom';

/** The view the protocol's `getView` and `setView` carry, one type on both sides. */
export type ViewState = ViewerViewState;

/** No floating controls over the page, as in the default browser. */
export const NO_INSETS: ViewerInsets = { top: 0, bottom: 0 };

/** Space around the column of boards, and between two boards, in canvas pixels. */
export const CANVAS_PADDING = 48;
export const BOARD_GAP = 64;
/** The board's title row and the space under it. */
export const BOARD_HEADER_HEIGHT = 36;

export const MIN_BOARD_HEIGHT = 40;
export const MAX_BOARD_HEIGHT = 30000;
/**
 * A board changes height at most this many times. Content sized in viewport
 * units changes with its frame, so every report would ask for another height.
 */
export const MAX_BOARD_HEIGHT_CHANGES = 8;

/** A finite view with its zoom in range, or null. */
export function sanitizeView(value: unknown): ViewState | null {
  if (typeof value !== 'object' || value === null) return null;
  const { x, y, zoom } = value as Record<string, unknown>;
  if (typeof x !== 'number' || typeof y !== 'number' || typeof zoom !== 'number') return null;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(zoom)) return null;
  return { x, y, zoom: clampZoom(zoom) };
}

/**
 * One axis of the pan limit, in screen pixels. Content larger than the view
 * stops with its edge at the view's edge, so empty space never opens past it.
 * Content whose boards fit does not move: it sits at `fitted` when its padding
 * fits too, and centered when only the boards do, so a pan never moves the
 * view just to show padding.
 */
function clampAxis(offset: number, contentSize: number, viewportSize: number, padding: number, fitted: number): number {
  if (contentSize <= viewportSize) return fitted;
  if (contentSize - padding * 2 <= viewportSize) return Math.round((viewportSize - contentSize) / 2);
  return Math.min(0, Math.max(viewportSize - contentSize, offset));
}

/**
 * The view moved no further than the boards reach. `contentWidth` and
 * `contentHeight` are the boards and their padding at 100%. Along an axis the
 * boards fit, they hold still where the canvas opens them: centered across, at
 * the top. `insets` is the room the view's floating controls take, which the
 * boards open and stop clear of. A view or content with no size yet is left
 * where it is. `restTop`, when it is given, is where boards that fit top to
 * bottom hold still instead of at the top.
 */
export function clampPan(view: ViewState, contentWidth: number, contentHeight: number, viewportWidth: number, viewportHeight: number, insets: ViewerInsets = NO_INSETS, restTop: number | null = null): ViewState {
  if (contentWidth <= 0 || contentHeight <= 0 || viewportWidth <= 0 || viewportHeight <= 0) return view;
  const scaledWidth = contentWidth * view.zoom;
  const scaledHeight = contentHeight * view.zoom;
  const padding = CANVAS_PADDING * view.zoom;
  const room = viewportHeight - insets.top - insets.bottom;
  const boardsFit = scaledHeight - padding * 2 <= room;
  return {
    x: clampAxis(view.x, scaledWidth, viewportWidth, padding, Math.round((viewportWidth - scaledWidth) / 2)),
    y: restTop !== null && boardsFit ? restTop : insets.top + clampAxis(view.y - insets.top, scaledHeight, room, padding, 0),
    zoom: view.zoom,
  };
}

/** The most a board's header grows against the zoom, where it fills the gap above its board. */
const MAX_HEADER_SCALE = 3;

/** How much a board's header is drawn up by, so its name and Play keep their size on screen when the canvas is zoomed out. */
export function headerScale(zoom: number): number {
  return Math.min(MAX_HEADER_SCALE, Math.max(1, 1 / clampZoom(zoom)));
}

/** A board header's row and the space under it, whose sum is BOARD_HEADER_HEIGHT. */
const HEADER_ROW_HEIGHT = 28;
const HEADER_MARGIN = BOARD_HEADER_HEIGHT - HEADER_ROW_HEIGHT;
/** The least screen room between the insets and the first board's header. */
const HEADER_TOP_ROOM = 24;

/** The insets with the room the first board's header needs at `zoom`: zoomed out it grows up while the padding over it shrinks. */
export function insetsAtZoom(insets: ViewerInsets, zoom: number): ViewerInsets {
  const headerTop = (CANVAS_PADDING + BOARD_HEADER_HEIGHT - HEADER_MARGIN) * zoom - HEADER_ROW_HEIGHT * headerScale(zoom) * zoom;
  return { ...insets, top: insets.top + Math.max(0, Math.ceil(HEADER_TOP_ROOM - headerTop)) };
}

/** Screen room Fit view keeps between the boards and the view's left and right edges. */
const FIT_SIDE_ROOM = 24;
/** Screen room Fit view keeps over the controls at the bottom. */
const FIT_BOTTOM_ROOM = 8;
/** A whole canvas smaller than this is too small to read, so Fit view fits its width instead. */
export const MIN_FIT_ZOOM = 0.5;

/** The screen rows Fit view has, under the top controls and over the bottom ones. */
function fitRows(viewportHeight: number, insets: ViewerInsets): { top: number; height: number } {
  const top = insets.top + HEADER_TOP_ROOM;
  return { top, height: viewportHeight - top - insets.bottom - FIT_BOTTOM_ROOM };
}

/** The layer's top that centers its boards, the first one's header included, in the rows Fit view has. */
export function centeredTop(contentHeight: number, viewportHeight: number, zoom: number, insets: ViewerInsets): number {
  const rows = fitRows(viewportHeight, insets);
  const headerTop = (CANVAS_PADDING + BOARD_HEADER_HEIGHT - HEADER_MARGIN - HEADER_ROW_HEIGHT * headerScale(zoom)) * zoom;
  const bottom = (contentHeight - CANVAS_PADDING) * zoom;
  return Math.round(rows.top + (rows.height - (bottom - headerTop)) / 2 - headerTop);
}

/** The view `progress` of the way from one to another. Every point on the canvas moves in a straight line. */
export function viewBetween(from: ViewState, to: ViewState, progress: number): ViewState {
  const between = (start: number, end: number) => start + (end - start) * progress;
  return { x: between(from.x, to.x), y: between(from.y, to.y), zoom: between(from.zoom, to.zoom) };
}

/** The zooms that fit the boards' width, and their height. */
function fitZooms(contentWidth: number, contentHeight: number, viewportWidth: number, viewportHeight: number, insets: ViewerInsets): { width: number; height: number } {
  const framesHeight = contentHeight - CANVAS_PADDING * 2 - BOARD_HEADER_HEIGHT;
  const rows = fitRows(viewportHeight, insets);
  // Zoomed out, the first board's header row keeps its size on screen (`headerScale`).
  const shrunk = (rows.height - HEADER_ROW_HEIGHT) / (framesHeight + HEADER_MARGIN);
  return {
    width: (viewportWidth - FIT_SIDE_ROOM * 2) / (contentWidth - CANVAS_PADDING * 2),
    height: shrunk <= 1 ? shrunk : rows.height / (framesHeight + BOARD_HEADER_HEIGHT),
  };
}

/**
 * The view that shows every board at once, centered between the floating
 * controls, past 100% when there is room. Under MIN_FIT_ZOOM it fits the
 * boards' width instead, never past 100%, and keeps `view`'s place. Null while
 * nothing has a size.
 */
export function fitView(view: ViewState, contentWidth: number, contentHeight: number, viewportWidth: number, viewportHeight: number, insets: ViewerInsets = NO_INSETS): ViewState | null {
  if (contentWidth <= 0 || contentHeight <= 0 || viewportWidth <= 0 || viewportHeight <= 0) return null;
  const { width: widthZoom, height: heightZoom } = fitZooms(contentWidth, contentHeight, viewportWidth, viewportHeight, insets);
  const whole = clampZoom(Math.min(widthZoom, heightZoom));
  if (whole >= MIN_FIT_ZOOM || widthZoom <= heightZoom) {
    return { x: Math.round((viewportWidth - contentWidth * whole) / 2), y: centeredTop(contentHeight, viewportHeight, whole, insets), zoom: whole };
  }
  const zoom = clampZoom(Math.min(1, widthZoom));
  const kept = zoomAt(view, zoom, viewportWidth / 2, viewportHeight / 2);
  return clampPan({ ...kept, y: Math.round(kept.y) }, contentWidth, contentHeight, viewportWidth, viewportHeight, insetsAtZoom(insets, zoom));
}

/** The width of the column the boards are centered in. */
export function columnWidth(boardWidths: readonly number[]): number {
  return boardWidths.length === 0 ? 0 : Math.max(...boardWidths);
}

/**
 * The view Reset returns to: 100%, the column centered when it fits, its left edge just inside the viewport when it does not.
 */
export function initialView(boardWidths: readonly number[], viewportWidth: number, top = 0): ViewState {
  const width = columnWidth(boardWidths) + CANVAS_PADDING * 2;
  const x = width <= viewportWidth ? Math.round((viewportWidth - width) / 2) : 0;
  return { x, y: top, zoom: 1 };
}

/** Each board's top, in canvas pixels, from the heights its frames have. */
export function boardTops(frameHeights: readonly number[]): number[] {
  const tops: number[] = [];
  let top = CANVAS_PADDING;
  for (const height of frameHeights) {
    tops.push(top);
    top += BOARD_HEADER_HEIGHT + height + BOARD_GAP;
  }
  return tops;
}

/** The height a board's frame starts at, before it reports its own: 16 by 10. */
export function startingBoardHeight(width: number): number {
  return Math.round(width * 0.625);
}

export interface BoardSizing {
  height: number;
  /** Heights accepted so far, up to `MAX_BOARD_HEIGHT_CHANGES`. */
  changes: number;
  /** The last accepted change in pixels: more than 0 grew, less than 0 shrank. */
  lastChange: number;
}

/**
 * Apply one height report: the bottom of the board's content, which can be
 * less than its frame, so a board fits a short drawing as well as a tall one.
 * Content sized in viewport units follows the frame, and two shapes of it stop
 * the sizing for good. A growth that repeats the last one is a `100vh` block
 * above other content. A shrink after a shrink is a block sized as a share of
 * the frame (`50vh`), which would halve the board on every report. The cap
 * stops anything else. Returns null when the report changes nothing.
 */
export function acceptBoardHeight(current: BoardSizing, reported: unknown): BoardSizing | null {
  if (typeof reported !== 'number' || !Number.isFinite(reported)) return null;
  if (current.changes >= MAX_BOARD_HEIGHT_CHANGES) return null;
  const height = Math.min(MAX_BOARD_HEIGHT, Math.max(MIN_BOARD_HEIGHT, Math.ceil(reported)));
  const change = height - current.height;
  if (Math.abs(change) <= 1) return null;
  const repeatsGrowth = change > 0 && current.lastChange > 0 && Math.abs(change - current.lastChange) <= 2;
  const shrinksAgain = change < 0 && current.lastChange < 0;
  if (repeatsGrowth || shrinksAgain) return { ...current, changes: MAX_BOARD_HEIGHT_CHANGES };
  return { height, changes: current.changes + 1, lastChange: change };
}
