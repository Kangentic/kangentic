/**
 * The canvas viewer's arithmetic (#1370): where boards sit, how a zoom keeps
 * the point under the pointer still, and which height reports a board is
 * allowed to take. Pure, so the unit tier runs it without a page
 * (tests/unit/artifact-viewer-math.test.ts).
 */

import type { ViewerFit, ViewerInsets, ViewerViewState } from '../shared/artifacts/artifact-viewer-protocol';
import { MIN_FIT_VIEW_ZOOM, MIN_ZOOM, clampZoom, zoomAt } from '../shared/artifacts/view-zoom';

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

/**
 * A finite view with its zoom in range, or null. The range goes down to the
 * least any Fit view takes, since only the viewer knows its own canvas's floor.
 */
export function sanitizeView(value: unknown): ViewState | null {
  if (typeof value !== 'object' || value === null) return null;
  const { x, y, zoom } = value as Record<string, unknown>;
  if (typeof x !== 'number' || typeof y !== 'number' || typeof zoom !== 'number') return null;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(zoom)) return null;
  return { x, y, zoom: clampZoom(zoom, MIN_FIT_VIEW_ZOOM) };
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

/** How far a board header at rest reaches above its frame's top, in board pixels: its margin and its row drawn up by the scale. */
export function headerRestReach(zoom: number): number {
  return HEADER_MARGIN + HEADER_ROW_HEIGHT * headerScale(zoom);
}
/**
 * The least screen room between the insets and the first board's header. The insets plus this are
 * the top of the keep-out band (#1489 C1), where a tall board's header sticks (#1505 B7).
 */
export const HEADER_TOP_ROOM = 24;

/** The insets with the room the first board's header needs at `zoom`: zoomed out it grows up while the padding over it shrinks. */
export function insetsAtZoom(insets: ViewerInsets, zoom: number): ViewerInsets {
  const headerTop = (CANVAS_PADDING + BOARD_HEADER_HEIGHT - HEADER_MARGIN) * zoom - HEADER_ROW_HEIGHT * headerScale(zoom) * zoom;
  return { ...insets, top: insets.top + Math.max(0, Math.ceil(HEADER_TOP_ROOM - headerTop)) };
}

/** Screen room both fits keep between the boards and the view's left and right edges: the room between two boards. */
const FIT_SIDE_ROOM = BOARD_GAP;
/** Screen room Fit view keeps over the controls at the bottom. */
const FIT_BOTTOM_ROOM = 8;
/** A whole canvas smaller than this is too small to read, so a canvas opens in Fit width instead. */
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
  const width = (viewportWidth - FIT_SIDE_ROOM * 2) / (contentWidth - CANVAS_PADDING * 2);
  // Zoomed out, the first board's header row keeps its size on screen (`headerScale`).
  const shrunk = (rows.height - HEADER_ROW_HEIGHT) / (framesHeight + HEADER_MARGIN);
  // Zoomed in, the header grows with the boards.
  if (shrunk > 1) return { width, height: rows.height / (framesHeight + BOARD_HEADER_HEIGHT) };
  if (shrunk * MAX_HEADER_SCALE >= 1) return { width, height: shrunk };
  // Further out than the header grows against the zoom, it shrinks with the rest.
  return { width, height: rows.height / (framesHeight + HEADER_MARGIN + HEADER_ROW_HEIGHT * MAX_HEADER_SCALE) };
}

/**
 * Fit view: every board at once, centered between the floating controls, past
 * 100% when there is room and as far under MIN_ZOOM as the canvas needs. Null
 * while nothing has a size.
 */
export function fitView(contentWidth: number, contentHeight: number, viewportWidth: number, viewportHeight: number, insets: ViewerInsets = NO_INSETS): ViewState | null {
  if (contentWidth <= 0 || contentHeight <= 0 || viewportWidth <= 0 || viewportHeight <= 0) return null;
  const { width, height } = fitZooms(contentWidth, contentHeight, viewportWidth, viewportHeight, insets);
  const zoom = clampZoom(Math.min(width, height), MIN_FIT_VIEW_ZOOM);
  return { x: Math.round((viewportWidth - contentWidth * zoom) / 2), y: centeredTop(contentHeight, viewportHeight, zoom, insets), zoom };
}

/**
 * Fit width: the boards as wide as the view, never past 100%, at `view`'s place
 * down the canvas. `hold` is the part of the view that stays put: its middle, or
 * its top when the view itself changed size, so a page read from its top still
 * shows it. Boards that fit top to bottom too are centered, as in Fit view. Null
 * while nothing has a size.
 */
export function fitWidth(view: ViewState, contentWidth: number, contentHeight: number, viewportWidth: number, viewportHeight: number, insets: ViewerInsets = NO_INSETS, hold: 'middle' | 'top' = 'middle'): ViewState | null {
  if (contentWidth <= 0 || contentHeight <= 0 || viewportWidth <= 0 || viewportHeight <= 0) return null;
  const { width } = fitZooms(contentWidth, contentHeight, viewportWidth, viewportHeight, insets);
  const zoom = clampZoom(Math.min(1, width));
  const kept = zoomAt(view, zoom, viewportWidth / 2, viewportHeight / 2);
  const fitInsets = insetsAtZoom(insets, zoom);
  // The top inset changes with the zoom, so the place is measured from it at each zoom.
  const y = hold === 'top' ? fitInsets.top + (view.y - insetsAtZoom(insets, view.zoom).top) * (zoom / view.zoom) : kept.y;
  const restTop = centeredTop(contentHeight, viewportHeight, zoom, insets);
  return clampPan({ ...kept, y: Math.round(y) }, contentWidth, contentHeight, viewportWidth, viewportHeight, fitInsets, restTop);
}

/**
 * Which fit a canvas opens in: Fit view, unless its height makes the whole of
 * it too small to read. One whose width is the tighter side opens in Fit view
 * at any zoom, since Fit width would show it no larger.
 */
export function openFit(contentWidth: number, contentHeight: number, viewportWidth: number, viewportHeight: number, insets: ViewerInsets = NO_INSETS): ViewerFit {
  const { width, height } = fitZooms(contentWidth, contentHeight, viewportWidth, viewportHeight, insets);
  return Math.min(width, height) >= MIN_FIT_ZOOM || width <= height ? 'view' : 'width';
}

/** The least this canvas zooms to: MIN_ZOOM, or its Fit view when that is smaller. */
export function zoomFloor(contentWidth: number, contentHeight: number, viewportWidth: number, viewportHeight: number, insets: ViewerInsets = NO_INSETS): number {
  const whole = fitView(contentWidth, contentHeight, viewportWidth, viewportHeight, insets);
  return whole ? Math.min(MIN_ZOOM, whole.zoom) : MIN_ZOOM;
}

/** The width of the column of boards: the widest one's. */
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

/**
 * The board a kept place holds on: the one the view's top edge is on, or the first one under it when
 * the edge is in the padding or a gap. The last board when the edge is past them all, and -1 with
 * none. `tops` and `frameHeights` are in canvas pixels, as `boardTops` lays them out.
 */
export function boardAtViewTop(view: ViewState, tops: readonly number[], frameHeights: readonly number[]): number {
  const edge = -view.y / view.zoom;
  for (let index = 0; index < tops.length; index += 1) {
    if (tops[index] + BOARD_HEADER_HEIGHT + (frameHeights[index] ?? 0) > edge) return index;
  }
  return tops.length - 1;
}

/** The view's y that keeps a board where it was on screen once its top moved from `keptTop` to `top`, at `zoom`. */
export function yHeldOnBoard(y: number, zoom: number, keptTop: number, top: number): number {
  return top === keptTop ? y : y - (top - keptTop) * zoom;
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
 *
 * `ownChange` is a change made while the frame kept its height, so nothing followed the frame: a web
 * font that loads after the board shrank to its first measure shrinks it again.
 */
export function acceptBoardHeight(current: BoardSizing, reported: unknown, ownChange = false): BoardSizing | null {
  if (typeof reported !== 'number' || !Number.isFinite(reported)) return null;
  if (current.changes >= MAX_BOARD_HEIGHT_CHANGES) return null;
  const height = Math.min(MAX_BOARD_HEIGHT, Math.max(MIN_BOARD_HEIGHT, Math.ceil(reported)));
  const change = height - current.height;
  if (change === 0) return null;
  if (Math.abs(change) <= 1) {
    // The first report is taken whole, since one pixel too tall is a white row under a dark board.
    // It counts as no growth or shrink, so it never stops a real one after it.
    return current.changes === 0 ? { height, changes: 1, lastChange: 0 } : null;
  }
  const repeatsGrowth = change > 0 && current.lastChange > 0 && Math.abs(change - current.lastChange) <= 2;
  const shrinksAgain = change < 0 && current.lastChange < 0;
  if (!ownChange && (repeatsGrowth || shrinksAgain)) return { ...current, changes: MAX_BOARD_HEIGHT_CHANGES };
  return { height, changes: current.changes + 1, lastChange: change };
}
