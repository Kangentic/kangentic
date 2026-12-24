/**
 * The canvas viewer's arithmetic (#1370): where boards sit, how a zoom keeps
 * the point under the pointer still, and which height reports a board is
 * allowed to take. Pure, so the unit tier runs it without a page
 * (tests/unit/artifact-viewer-math.test.ts).
 */

import type { ViewerFit, ViewerInsets, ViewerViewState } from '../shared/artifacts/artifact-viewer-protocol';
import { MAX_ZOOM, MIN_FIT_VIEW_ZOOM, MIN_ZOOM, clampZoom, zoomAt } from '../shared/artifacts/view-zoom';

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
 * bottom hold still instead of at the top. `rest`, when it is given, is where a
 * fit put one board, which can be past the edge the other boards set: the limit
 * reaches out to it, so the end of that fit moves nothing (#1538).
 */
export function clampPan(view: ViewState, contentWidth: number, contentHeight: number, viewportWidth: number, viewportHeight: number, insets: ViewerInsets = NO_INSETS, restTop: number | null = null, rest: ViewState | null = null): ViewState {
  if (contentWidth <= 0 || contentHeight <= 0 || viewportWidth <= 0 || viewportHeight <= 0) return view;
  const scaledWidth = contentWidth * view.zoom;
  const scaledHeight = contentHeight * view.zoom;
  const padding = CANVAS_PADDING * view.zoom;
  const room = viewportHeight - insets.top - insets.bottom;
  const boardsFit = scaledHeight - padding * 2 <= room;
  const held = {
    x: clampAxis(view.x, scaledWidth, viewportWidth, padding, Math.round((viewportWidth - scaledWidth) / 2)),
    y: restTop !== null && boardsFit ? restTop : insets.top + clampAxis(view.y - insets.top, scaledHeight, room, padding, 0),
    zoom: view.zoom,
  };
  if (!rest) return held;
  // Zoomed since, the place moves with the middle of the view, as a zoom there would move it.
  const place = rest.zoom === view.zoom ? rest : zoomAt(rest, view.zoom, viewportWidth / 2, viewportHeight / 2, view.zoom);
  return { x: reachTo(view.x, held.x, place.x), y: reachTo(view.y, held.y, place.y), zoom: view.zoom };
}

/** `held` let out toward `offset` as far as `place`, when that is the way the limit pulled it back. */
function reachTo(offset: number, held: number, place: number): number {
  if (offset > held) return Math.max(held, Math.min(offset, place));
  return Math.min(held, Math.max(offset, place));
}

/** The most a board's header grows against the zoom, where it fills the gap above its board. */
const MAX_HEADER_SCALE = 3;

/** How much a board's header is drawn up by, so its name and Play keep their size on screen when the canvas is zoomed out. */
export function headerScale(zoom: number): number {
  return Math.min(MAX_HEADER_SCALE, Math.max(1, 1 / clampZoom(zoom)));
}

/**
 * A board header's row and the space under it, whose sum is BOARD_HEADER_HEIGHT. viewer.css draws
 * the same numbers (`.board-header` height and margin, the title's and tab's -8px, the side tab's
 * 36px top, and HEADER_PART_GAP as the header's gap), so a change here changes there too.
 */
const HEADER_ROW_HEIGHT = 28;
const HEADER_MARGIN = BOARD_HEADER_HEIGHT - HEADER_ROW_HEIGHT;

/**
 * The least screen room between the insets and the first board's header. The insets plus this are
 * the top of the keep-out band (#1489 C1), under which a tall board's side tab is held (#1508 B7).
 */
export const HEADER_TOP_ROOM = 24;
/** Screen room between a held header's left end and the view's left edge (#1505 B7). */
export const HEADER_LEFT_ROOM = 24;
/** Screen room between a held header's right end, where Play sits, and the view's right edge. */
export const HEADER_RIGHT_ROOM = 12;
/** The least of a cut-short title a held header keeps beside the tab, in header pixels. */
export const HEADER_TITLE_ROOM = 96;
/** Half a board pixel: a header this close to its board's full width is drawn at full width. */
const HEADER_CLIP_SLOP = 0.5;
/** Screen room between the keep-out band and a side tab held under it (#1508 B7). */
export const SIDE_TAB_TOP_ROOM = 4;
/** Half a screen pixel, so a side tab that just fits beside its board is not hidden on a rounding. */
const SIDE_TAB_FIT_SLOP = 0.5;

/** `value` kept from `least` to `most`. An empty range, `most` under `least`, gives `least`. */
function clampToRange(value: number, least: number, most: number): number {
  return Math.min(Math.max(value, least), Math.max(least, most));
}

/**
 * Where a board's tab of buttons sits (#1508 B7): on the frame's top edge, or turned on its side
 * at the frame's right. A board taller than it is wide takes the side, where the tab can follow the
 * view down the page over the canvas beside it; a wide or square one keeps the top.
 */
export type BoardTabSide = 'top' | 'side';

export function boardTabSide(boardWidth: number, boardHeight: number): BoardTabSide {
  return boardHeight > boardWidth ? 'side' : 'top';
}

/** Where a board's header is held so it stays in view across a board wider than the view (#1505 B7). */
export interface HeldHeader {
  /** How far the header moves right from where it rests, in board pixels. */
  shiftX: number;
  /** The header's width in its own (scaled) pixels when only part of the board is on screen, or null for its full width. */
  headerWidth: number | null;
}

/**
 * Hold a board's header across the view (#1505 B7). On a board wider than the view the header
 * spans only the part on screen, its title HEADER_LEFT_ROOM in from the view's left and its right
 * end HEADER_RIGHT_ROOM in from the view's right, and it never gets narrower than what it keeps
 * beside its title plus HEADER_TITLE_ROOM of title. It never moves down: on a board taller than the
 * view the header scrolls away with the board's top (#1508 B7), and a board taller than it is wide
 * keeps its buttons in reach in its side tab (`heldSideTab`). `origin` is the frame's top left on
 * the canvas, and `besideTitleWidth` the width of what the header keeps beside its title, in header
 * pixels (`leastBesideTitle`), 0 when that is nothing.
 */
export function heldHeader(input: {
  view: ViewState;
  viewportWidth: number;
  origin: { left: number; top: number };
  boardWidth: number;
  besideTitleWidth: number;
}): HeldHeader {
  const { view, viewportWidth, origin, boardWidth, besideTitleWidth } = input;
  const scale = headerScale(view.zoom);
  const visibleLeft = (HEADER_LEFT_ROOM - view.x) / view.zoom;
  const visibleRight = (viewportWidth - HEADER_RIGHT_ROOM - view.x) / view.zoom;
  const leastHeaderWidth = Math.min(boardWidth, (besideTitleWidth + HEADER_TITLE_ROOM) * scale);
  const shiftX = clampToRange(visibleLeft - origin.left, 0, boardWidth - leastHeaderWidth);
  const heldWidth = clampToRange(visibleRight - (origin.left + shiftX), leastHeaderWidth, boardWidth - shiftX);
  const clipped = shiftX > 0 || heldWidth < boardWidth - HEADER_CLIP_SLOP;
  return { shiftX, headerWidth: clipped ? heldWidth / scale : null };
}

/** Where a board's side tab is held (#1508 B7). */
export interface HeldSideTab {
  /** How far the tab moves down from the frame's top, in board pixels. */
  shiftY: number;
  /** Whether the canvas right of the board has room for it in the view. Zoomed in past that, it hides. */
  shown: boolean;
}

/**
 * Hold a tall board's side tab in view (#1508 B7). At rest it sits level with the frame's top, at
 * the frame's right. Panned down, it stays SIDE_TAB_TOP_ROOM under the keep-out band, over the
 * canvas beside the board and never over its page, and it stops with its bottom on the frame's
 * bottom. Zoomed out it keeps its size on screen, as the header does (`headerScale`). When the
 * view does not reach far enough right of the board to hold the whole tab, it is hidden, and it
 * comes back with the room. `bandTop` is the band's top on screen, and `tabWidth` and
 * `tabHeight` the tab's size in its own pixels.
 */
export function heldSideTab(input: {
  view: ViewState;
  viewportWidth: number;
  bandTop: number;
  origin: { left: number; top: number };
  boardWidth: number;
  boardHeight: number;
  tabWidth: number;
  tabHeight: number;
}): HeldSideTab {
  const { view, viewportWidth, bandTop, origin, boardWidth, boardHeight, tabWidth, tabHeight } = input;
  const scale = headerScale(view.zoom);
  const heldTop = (bandTop + SIDE_TAB_TOP_ROOM - view.y) / view.zoom;
  const shiftY = clampToRange(heldTop - origin.top, 0, boardHeight - tabHeight * scale);
  const tabRight = view.x + (origin.left + boardWidth + tabWidth * scale) * view.zoom;
  return { shiftY, shown: tabRight <= viewportWidth + SIDE_TAB_FIT_SLOP };
}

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

/** A board on the canvas: its frame, under its header, in canvas pixels. */
export interface BoardFrame {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * The zoom that fits a board and its side tab across the view, with FIT_SIDE_ROOM at the left. The
 * tab keeps its size on screen while the header grows against the zoom (`headerScale`), so the
 * room it takes is solved in the same three steps as the header in `fitZooms`.
 */
function sideTabWidthZoom(boardWidth: number, viewportWidth: number, tabWidth: number): number {
  const room = viewportWidth - FIT_SIDE_ROOM;
  const enlarged = room / (boardWidth + tabWidth);
  if (enlarged > 1) return enlarged;
  const kept = (room - tabWidth) / boardWidth;
  if (kept * MAX_HEADER_SCALE >= 1) return kept;
  return room / (boardWidth + tabWidth * MAX_HEADER_SCALE);
}

/**
 * Fit one board (#1538): all of it, its header included, centered between the floating controls and
 * as large as MAX_ZOOM. A board taller than it is wide that would come out under MIN_FIT_ZOOM is as
 * wide as the view from its top instead, never past 100%. Such a board carries its tab at its
 * right, so the room there is the tab's own and the tab always shows beside it. `tabWidth` is
 * that tab's width in its own pixels. Null while nothing has a size.
 */
export function fitBoard(input: {
  frame: BoardFrame;
  viewportWidth: number;
  viewportHeight: number;
  insets: ViewerInsets;
  tabWidth: number;
}): ViewState | null {
  const { frame, viewportWidth, viewportHeight, insets, tabWidth } = input;
  if (frame.width <= 0 || frame.height <= 0 || viewportWidth <= 0 || viewportHeight <= 0) return null;
  // The board as a canvas of its own, which the canvas's fits already know how to fit.
  const contentWidth = frame.width + CANVAS_PADDING * 2;
  const contentHeight = frame.height + CANVAS_PADDING * 2 + BOARD_HEADER_HEIGHT;
  const zooms = fitZooms(contentWidth, contentHeight, viewportWidth, viewportHeight, insets);
  const onSide = boardTabSide(frame.width, frame.height) === 'side';
  const widthZoom = onSide ? sideTabWidthZoom(frame.width, viewportWidth, tabWidth) : zooms.width;
  const fromTop = onSide && zooms.height < widthZoom && zooms.height < MIN_FIT_ZOOM;
  const zoom = clampZoom(fromTop ? Math.min(1, widthZoom) : Math.min(widthZoom, zooms.height, MAX_ZOOM), MIN_FIT_VIEW_ZOOM);
  const centeredLeft = (viewportWidth - frame.width * zoom) / 2;
  const tabRoom = onSide ? tabWidth * headerScale(zoom) * zoom : 0;
  const left = Math.min(centeredLeft, viewportWidth - tabRoom - frame.width * zoom);
  // Rounded down beside a tab, so half a pixel never hides it.
  const x = onSide ? Math.floor(left - frame.left * zoom) : Math.round(left - frame.left * zoom);
  const y = fromTop
    ? topUnderControls(frame.top - BOARD_HEADER_HEIGHT, zoom, insets)
    // Its own canvas starts CANVAS_PADDING over its header.
    : centeredTop(contentHeight, viewportHeight, zoom, insets) - (frame.top - BOARD_HEADER_HEIGHT - CANVAS_PADDING) * zoom;
  return { x, y: Math.round(y), zoom };
}

/** The view's y that puts a board's header right under the floating controls. `top` is the board's own, as `boardTops` gives it. */
export function topUnderControls(top: number, zoom: number, insets: ViewerInsets): number {
  const headerTop = (top + HEADER_ROW_HEIGHT - HEADER_ROW_HEIGHT * headerScale(zoom)) * zoom;
  return Math.round(insets.top + HEADER_TOP_ROOM - headerTop);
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
 * The board the view's top edge is on, or the first one under it when the edge is in the padding or
 * a gap. The last board when the edge is past them all, and -1 with none. `tops` and
 * `frameHeights` are in canvas pixels, as `boardTops` lays them out.
 */
export function boardAtViewTop(view: ViewState, tops: readonly number[], frameHeights: readonly number[]): number {
  const edge = -view.y / view.zoom;
  for (let index = 0; index < tops.length; index += 1) {
    if (tops[index] + BOARD_HEADER_HEIGHT + (frameHeights[index] ?? 0) > edge) return index;
  }
  return tops.length - 1;
}

/**
 * The board a kept place holds on (#1538 K1): the one filling most of the view between the floating
 * controls. With none in it, the one `boardAtViewTop` names. -1 with no boards.
 */
export function heldBoard(view: ViewState, frames: readonly BoardFrame[], viewportWidth: number, viewportHeight: number, insets: ViewerInsets): number {
  let held = -1;
  let mostArea = 0;
  frames.forEach((frame, index) => {
    const left = Math.max(0, view.x + frame.left * view.zoom);
    const right = Math.min(viewportWidth, view.x + (frame.left + frame.width) * view.zoom);
    const top = Math.max(insets.top, view.y + frame.top * view.zoom);
    const bottom = Math.min(viewportHeight - insets.bottom, view.y + (frame.top + frame.height) * view.zoom);
    const area = Math.max(0, right - left) * Math.max(0, bottom - top);
    if (area <= mostArea) return;
    mostArea = area;
    held = index;
  });
  if (held !== -1) return held;
  return boardAtViewTop(view, frames.map((frame) => frame.top - BOARD_HEADER_HEIGHT), frames.map((frame) => frame.height));
}

/** The board to hold on to in the next version. */
export interface BoardToHold {
  /** Its place in the next version. */
  index: number;
  /** Whether it is the board held before. When not, it takes that board's spot. */
  same: boolean;
}

/**
 * Which board of `after` the view holds on to once `file` was held in `before` (#1538 K1). Both
 * list the boards' files in order, and `settled` names the ones picked since. The same board, unless
 * it is gone or has moved: a settled board goes to the end, past the open ones that used to follow
 * it. Then the next board that kept its place takes the spot, else the nearest one before. Null
 * when none of them is left.
 *
 * A board coming forward past another looks the same from between the two. A settled one is known to
 * be the one that moved. Of the rest, it is the one in order with fewer of the others.
 */
export function boardToHold(before: readonly string[], after: readonly string[], file: string, settled: readonly string[] = []): BoardToHold | null {
  const heldBefore = before.indexOf(file);
  if (heldBefore === -1) return null;
  const shared = after.filter((name) => before.includes(name)).map((name) => before.indexOf(name));
  const passed = (index: number): boolean => shared.slice(0, shared.indexOf(index)).some((earlier) => earlier > index);
  const kept = shared.filter((index) => !(settled.includes(before[index]) && passed(index)));
  const inOrderWith = orderedRuns(kept);
  const moved = (index: number): boolean => {
    const place = kept.indexOf(index);
    return kept.slice(0, place).some((earlier, earlierPlace) => earlier > index && inOrderWith[earlierPlace] >= inOrderWith[place]);
  };
  const stayed = (index: number): boolean => kept.includes(index) && !moved(index);
  const asHeld = (index: number, same: boolean): BoardToHold => ({ index: after.indexOf(before[index]), same });
  if (stayed(heldBefore)) return asHeld(heldBefore, true);
  for (let index = heldBefore + 1; index < before.length; index += 1) if (stayed(index)) return asHeld(index, false);
  for (let index = heldBefore - 1; index >= 0; index -= 1) if (stayed(index)) return asHeld(index, false);
  return null;
}

/** For each value, how many values the longest rising run through it has. */
function orderedRuns(values: readonly number[]): number[] {
  const upTo: number[] = [];
  values.forEach((value, place) => {
    upTo[place] = 1 + Math.max(0, ...upTo.slice(0, place).filter((_, earlier) => values[earlier] < value));
  });
  const from: number[] = [];
  for (let place = values.length - 1; place >= 0; place -= 1) {
    from[place] = 1 + Math.max(0, ...values.map((value, later) => (later > place && value > values[place] ? from[later] : 0)));
  }
  return values.map((_, place) => upTo[place] + from[place] - 1);
}

/** What a board's header holds, each part's width in header pixels. A part it does not have is 0. */
export interface HeaderParts {
  title: number;
  /** The Open or Resolved chip, with its word and with its mark alone. */
  chip: number;
  chipMark: number;
  /** The Wireframe chip, which keeps its word. */
  fidelity: number;
  /** The top tab with its words and with its icons alone, 0 when the tab is on the side. */
  tabWords: number;
  tabIcons: number;
}

/** What gave way in a header (#1538 G1). */
export interface HeaderStep {
  /** The tab shows its icons alone. */
  icons: boolean;
  /** The Open or Resolved chip shows its mark alone. */
  chipMark: boolean;
}

/** Space between two parts of a header, as viewer.css draws it. */
export const HEADER_PART_GAP = 8;

/** The width of the parts a header holds in a row, with the gaps between them. */
function partsWidth(...widths: number[]): number {
  const shown = widths.filter((width) => width > 0);
  return shown.reduce((total, width) => total + width, 0) + HEADER_PART_GAP * Math.max(0, shown.length - 1);
}

/**
 * What gives way in a header `width` wide (#1538 G1): the words of the tab's buttons go first, all
 * together, then the title shortens to HEADER_TITLE_ROOM, then the chip keeps only its mark. A tab on
 * the side is not in the header, so its words stay.
 */
export function headerStep(width: number, parts: HeaderParts): HeaderStep {
  if (partsWidth(parts.title, parts.chip, parts.fidelity, parts.tabWords) <= width) return { icons: false, chipMark: false };
  const shortTitle = Math.min(parts.title, HEADER_TITLE_ROOM);
  return { icons: parts.tabWords > 0, chipMark: partsWidth(shortTitle, parts.chip, parts.fidelity, parts.tabIcons) > width };
}

/** The width of what a header never gives up beside its title: the chips at their least, and the tab's icons. */
export function leastBesideTitle(parts: HeaderParts): number {
  const beside = partsWidth(parts.chipMark, parts.fidelity, parts.tabIcons);
  return beside === 0 ? 0 : beside + HEADER_PART_GAP;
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
