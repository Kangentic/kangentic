/**
 * The canvas viewer page (#1370). The Artifacts view loads it from the loopback
 * artifact server (`/viewer/index.html?a=<token>`) inside a `<webview>`, and it
 * lays out one artifact as boards stacked top to bottom in one transformed layer
 * the user pans and zooms. A page is one board at the view's width, and only a
 * PDF leaves the canvas, for Chromium's own viewer.
 *
 * Every board is a frame with `sandbox="allow-scripts"` and no
 * `allow-same-origin`, so its scripts run in an opaque origin and cannot reach
 * this page. It posts its height and the color that fills it (the reporter the
 * server adds to every HTML file), and a report is taken only from that board's
 * own frame.
 *
 * The renderer drives the page through `webview.executeJavaScript`, calling
 * `window.__kngViewer.<command>()`, and reads what happened here through the
 * long poll `__kngViewer.next()`. A guest's `postMessage` never reaches the
 * embedder, and the webview has no preload, so that poll is the only way out.
 * Text the page draws is handed in by the renderer (`labels`), translated there.
 */

import { CANVAS_MANIFEST_FILE, MIN_BOARD_WIDTH, PAGE_ENTRY_FILE, isRecord, parseCanvasManifest, pickedOption, type CanvasBoard } from '../shared/artifacts/canvas-manifest';
import { ORIGINAL_FOLDER, VERSION_DIGEST_ROUTE, parseVersionDigest, versionUrlSegment, type VersionDigest } from '../shared/artifacts/local-artifacts';
import { boardsToKeep } from './board-reuse';
import {
  MOUSE_BACK_BUTTON,
  VIEWER_GLOBAL,
  VIEWER_MAX_STROKES,
  VIEWER_MAX_STROKE_POINTS,
  VIEWER_PRESSED_TOOLS,
  VIEWER_ZOOM_KEYS,
  isViewerFit,
  isViewerPdfFile,
  isViewerTool,
  type ViewerCommands,
  type ViewerPressedTool,
  type ViewerToolKeys,
  type ViewerEvent,
  type ViewerInsets,
  type ViewerLabels,
  type ViewerMark,
  type ViewerMarkPlace,
  type ViewerMarkPlaces,
  type ViewerPoint,
  type ViewerFit,
  type ViewerZoomKey,
  type ViewerRect,
  type ViewerShowFailure,
  type ViewerShowResult,
  type ViewerTheme,
  type ViewerTool,
  type ViewerVersionRef,
  type ViewerViewKey,
} from '../shared/artifacts/artifact-viewer-protocol';
import { appendStrokePoint, badgeBoxes, badgeSpots, boxAround, boxBoard, clipToBoard, easeOutCubic, markBox, movedPastSlop, nearestBoard, strokeBoard, strokesOnBoard, viewCenteredOn, viewShowing } from './mark-math';
import {
  BOARD_GAP,
  BOARD_HEADER_HEIGHT,
  CANVAS_PADDING,
  HEADER_TOP_ROOM,
  KEYBOARD_ZOOM_STEP,
  NO_INSETS,
  acceptBoardHeight,
  HEADER_PART_GAP,
  boardTabSide,
  boardToHold,
  boardTops,
  centeredTop,
  clampPan,
  clampZoom,
  columnWidth,
  fitBoard,
  fitView,
  fitWidth,
  headerScale,
  headerStep,
  heldBoard,
  heldHeader,
  heldSideTab,
  insetsAtZoom,
  initialView,
  leastBesideTitle,
  openFit,
  sanitizeView,
  startingBoardHeight,
  topUnderControls,
  viewBetween,
  wheelPan,
  wheelZoom,
  yHeldOnBoard,
  zoomAt,
  zoomFloor,
  type BoardFrame,
  type BoardSizing,
  type BoardTabSide,
  type HeaderParts,
  type HeaderStep,
  type ViewState,
} from './view-math';
import { GLIDE_MS } from '../shared/artifacts/view-zoom';
import { DESIGNER_FADE_OUT_MS, anchorDesignerBreath } from '../shared/artifacts/designer-sign';
import { keyStateMatchesCombo } from '../shared/keybindings/keyboard-combo-match';

/**
 * What a board's header and tab measure, each part once: a board is drawn with one set of labels, so
 * none of them changes. Measured, never read off the tab as it is: a tab showing its icons alone
 * says nothing about the room its words need, and the step chosen from it would go back and forth.
 */
interface ChromeSizes {
  row: Pick<HeaderParts, 'title' | 'chip' | 'chipMark' | 'fidelity'> | null;
  top: { words: number; icons: number } | null;
  side: { width: number; height: number } | null;
}

interface MountedBoard {
  board: CanvasBoard;
  element: HTMLElement;
  frame: HTMLIFrameElement;
  frameBox: HTMLElement;
  /** The board's marks: over every board, never cut at their own board's edge, taking no pointer. */
  marks: HTMLElement;
  /** Zooms to this board, and lit while the view is fitted to it (#1538). */
  fitButton: HTMLButtonElement;
  /** Makes the board live, and lit while it is. */
  playButton: HTMLButtonElement;
  title: HTMLElement | null;
  /** The Open or Resolved chip, on a decision's board. */
  status: HTMLElement | null;
  fidelity: HTMLElement | null;
  sizes: ChromeSizes;
  /** What gave way in the header, as last written on it (#1538 G1). */
  step: HeaderStep;
  /** The board's title row, held across a board wider than the view (#1505 B7). */
  header: HTMLElement;
  /**
   * The `translate` and `width` last written on the header. A pan compares with these, not with
   * what the style reads back, since the browser rounds a written width when it reads it back.
   */
  headerStyle: { translate: string; width: string; paddingRight: string };
  /** Fit, Copy and Play: the tab at the header's right, or turned on its side in `sideTab` (#1508 B7). */
  actions: HTMLElement;
  /** Where a board taller than it is wide holds them: right of its frame, following the view down. */
  sideTab: HTMLElement;
  /** Which of the two holds `actions` now. */
  tabSide: BoardTabSide;
  /** The `translate` and visibility last written on the side tab, compared on each pan as `headerStyle` is. */
  sideTabStyle: { translate: string; hidden: boolean };
  sizing: BoardSizing;
  /**
   * Where `layoutBoards` put the board on the layer. Kept apart from the element's own style: a
   * board kept across a version change stays drawn where it was until the new version is (#1527).
   */
  origin: { left: number; top: number };
  /**
   * Its page has loaded and said its height. A frame fires `load` for a page the server could not
   * give too, and only a board's own page says a height, so the next version keeps no blank frame.
   */
  readonly loaded: boolean;
  /** Made live since its page loaded, so the page may hold what the user did in it. */
  played: boolean;
}

const NEXT_POLL_MS = 20000;
/** How long a loaded board may take to say its height before its picture is taken without it. */
const STILL_HEIGHT_WAIT_MS = 700;

const canvas = document.getElementById('canvas') as HTMLDivElement;
const layer = document.getElementById('layer') as HTMLDivElement;
const designerDots = document.getElementById('designer-dots') as HTMLDivElement;
const documentFrame = document.getElementById('document') as HTMLIFrameElement;

// A narrower view (Split, a smaller window) moves the right edge a held header ends at.
new ResizeObserver(() => {
  // A picture's page is widened to its board's own width for a copy.
  if (stillMode) {
    placeStill();
    return;
  }
  reclampView();
  holdHeaderInView();
  announceView();
}).observe(canvas);

/** A PDF fills the view in Chromium's own viewer, so the canvas keys and view commands do nothing. */
function pageShowing(): boolean {
  return !documentFrame.hidden;
}

/** The widest a page's board is laid out, on a very wide view. */
const MAX_PAGE_BOARD_WIDTH = 1920;
/** A page's width when the view has no size yet. */
const FALLBACK_PAGE_BOARD_WIDTH = 1280;

/**
 * A page is one board on the canvas, never a frame that scrolls (#1370): it is
 * laid out at the view's width, as a browser lays a page out to its window, and
 * grows to its full height like any board, so it pans and zooms with the rest.
 */
function pageBoard(): CanvasBoard {
  const room = canvas.clientWidth - 2 * CANVAS_PADDING;
  const width = room > 0 ? Math.min(MAX_PAGE_BOARD_WIDTH, Math.max(MIN_BOARD_WIDTH, room)) : FALLBACK_PAGE_BOARD_WIDTH;
  return { file: PAGE_ENTRY_FILE, title: '', width };
}

const initialQuery = new URLSearchParams(location.search);
const token = initialQuery.get('a');
// Beside this page, never from the origin: the loopback server serves `/viewer/` and `/a/` side by
// side, and the web demo serves both under its own base path.
const baseUrl = token && /^[a-f0-9]{48}$/.test(token) ? new URL(`../a/${token}/`, location.href).href : null;

let labels: ViewerLabels = {
  play: 'Play',
  fit: 'Fit',
  original: 'Original',
  copy: 'Copy',
  wireframe: 'Wireframe',
  open: 'Open',
  resolved: 'Resolved',
  playTip: 'Click and type in this board',
  leaveTip: 'Leave this board',
  fitTip: 'Zoom to this board',
};
/** Room the Artifacts view's floating controls take. None in the default browser. */
let insets: ViewerInsets = NO_INSETS;
/** A card's picture: one board alone, filling the page, with no view of its own. */
let stillMode = false;
/** Which board a picture is of: the first, unless `b` names another for a copy. */
let stillBoard = 0;
/** Whether only that board is mounted. A Publish reads every board out of the same page, so it names none. */
let stillAlone = false;
/** Whether the pictured board's page has loaded, so its next height report means it can be taken. */
let stillLoaded = false;

/** The Original, faded, to the right of the boards while v1 draws itself (#1370 [33]). */
interface BesideBoard {
  element: HTMLElement;
  frame: HTMLIFrameElement;
  frameBox: HTMLElement;
  width: number;
  sizing: BoardSizing;
}
let beside: BesideBoard | null = null;
/** A pan, zoom or glide has begun and not yet rested. */
let moving = false;
let view: ViewState = { x: 0, y: 0, zoom: 1 };
/** The next frame of a glide, while one runs. Any other move ends it where it is. */
let glideFrame: number | null = null;
/** Where that glide ends. */
let glideTarget: ViewState | null = null;
/** Motion is off. The app says so; opened on its own, the browser's own preference does. */
let reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
/** The fit that is on. A drag or a zoom turns it off. */
let fit: ViewerFit | null = null;
/** Boards that fit hold still where a fit centered them, so turning it off moves nothing. A reset ends it. */
let centered = false;

/** Where the view was when a board's Fit was pressed, for a second press to go back to. */
interface PlaceBeforeFit {
  view: ViewState;
  centered: boolean;
  restBoard: string | null;
  /** The board it holds on, so it is still that place after a version that moved the boards. */
  anchor: BoardAnchor | null;
}

/** The board whose own Fit is on, by its file (#1538). `before` is null when the canvas reopened fitted. */
interface BoardFit {
  file: string;
  before: PlaceBeforeFit | null;
}

/** On until a drag, a zoom or another fit, as `fit` is. The two are never on together. */
let boardFit: BoardFit | null = null;
/** The board whose Fit button is drawn lit. */
let litFit: string | null = null;
/**
 * The board last fitted, by its file. A fit can put a board past the edge the canvas's boards set, so
 * the pan limit reaches out to where it put this one, and ending the fit moves nothing. The renderer
 * keeps it with the view, so a canvas reopened after the fit ended is not pulled back either.
 */
let restBoard: string | null = null;
/** Nobody has moved the view yet, so a version opens where `openView` puts it. */
let opens = true;
/** The pages shown last are still loading, so their heights, and where they open, may change. */
let opening = false;
/** A canvas's first boards are out of sight until their pages are drawn, and what they do meanwhile is not told. */
let waiting = false;
/** The view the dots were last still at. They pan from there, so opening a canvas does not move them. */
let dotsFrom = { x: 0, y: 0 };
let mounted: MountedBoard[] = [];
let liveBoard: number | null = null;
let showGeneration = 0;
/** The marks the renderer last handed over. */
let marks: ViewerMark[] = [];

// ---------------------------------------------------------------------------
// Events out, through the long poll
// ---------------------------------------------------------------------------

const queue: ViewerEvent[] = [];
let waiter: ((events: ViewerEvent[]) => void) | null = null;
let waiterTimer: number | null = null;
let viewRestTimer: number | null = null;
/** How long a pan or zoom rests before its view is sent. */
const VIEW_REST_MS = 250;

function settleWaiter(events: ViewerEvent[]): void {
  const resolve = waiter;
  waiter = null;
  if (waiterTimer !== null) window.clearTimeout(waiterTimer);
  waiterTimer = null;
  resolve?.(events);
}

function emit(event: ViewerEvent): void {
  // Only the newest view matters to a reader that was away.
  if (event.type === 'view') {
    const previous = queue.findIndex((queued) => queued.type === 'view');
    if (previous !== -1) queue.splice(previous, 1);
  }
  queue.push(event);
  // A view changes on every frame of a pan or a zoom. It is sent once the
  // motion rests a moment, so a drag is one reply, not one per frame, and the
  // renderer still learns where the user stopped before a window closes.
  if (event.type !== 'view') {
    if (viewRestTimer !== null) window.clearTimeout(viewRestTimer);
    viewRestTimer = null;
    moving = false;
    if (waiter) settleWaiter(queue.splice(0));
    return;
  }
  if (viewRestTimer !== null) window.clearTimeout(viewRestTimer);
  viewRestTimer = window.setTimeout(sendRestedView, VIEW_REST_MS);
}

/** The view has come to rest: send what is waiting. */
function sendRestedView(): void {
  if (viewRestTimer !== null) window.clearTimeout(viewRestTimer);
  viewRestTimer = null;
  moving = false;
  if (waiter && queue.length > 0) settleWaiter(queue.splice(0));
}

function next(): Promise<ViewerEvent[]> {
  if (viewRestTimer === null && queue.length > 0) return Promise.resolve(queue.splice(0));
  // A view in motion waits for its rest, and what else happened does not.
  const ready = queue.filter((event) => event.type !== 'view');
  if (ready.length > 0) {
    queue.splice(0, queue.length, ...queue.filter((event) => event.type === 'view'));
    return Promise.resolve(ready);
  }
  // A second poll replaces the first, which answers empty.
  if (waiter) settleWaiter([]);
  return new Promise((resolve) => {
    waiter = resolve;
    waiterTimer = window.setTimeout(() => settleWaiter([]), NEXT_POLL_MS);
  });
}

// ---------------------------------------------------------------------------
// The view
// ---------------------------------------------------------------------------

/** The boards and their padding at 100%, as `layoutBoards` last sized the layer. */
let contentSize = { width: 0, height: 0 };
/**
 * A view the renderer restored. It is set before the boards report their
 * heights, so the pan limit is taken again from it as they grow, until the
 * user moves the view.
 */
let restoreTarget: ViewState | null = null;
/** A board by its file, where its top was, and the y the view had then. */
interface BoardAnchor {
  file: string;
  top: number;
  y: number;
  /** Every board's file then, in order, and the ones settled then, to tell which moved since. */
  files: string[];
  settled: string[];
}

/**
 * The board a place kept across a show holds on, by its file: where its top was and the y the view
 * had then. The boards above it can be added, removed or resized in the next version, so the view
 * follows that board, and keeps its x and y when the board is gone. Cleared whenever
 * `restoreTarget` is (`endRestore`).
 */
let restoreAnchor: BoardAnchor | null = null;

/** Where the canvas was before `showMarks` moved it: a kept place, plus what a put-back restores with it. */
interface PlaceBeforeMarks extends KeptPlace {
  opens: boolean;
  restoreTarget: ViewState | null;
}

/**
 * Where the canvas was before `showMarks` moved it for a picture, until `returnFromMarks` puts it
 * back. A move of the user's own or another show drops it, so a put-back never undoes the user.
 */
let beforeMarks: PlaceBeforeMarks | null = null;

/** Nothing is kept for the boards to grow into any more. */
function endRestore(): void {
  restoreTarget = null;
  restoreAnchor = null;
}

/** The view is going somewhere new on purpose: no fit, nothing kept to grow into, no put-back. */
function leaveKeptPlace(): void {
  opens = false;
  fit = null;
  setBoardFit(null);
  beforeMarks = null;
  endRestore();
}

/** Turn a board's own Fit on or off, and draw the buttons so. Every pan calls it, so it writes only a change. */
function setBoardFit(next: BoardFit | null): void {
  boardFit = next;
  const file = next?.file ?? null;
  if (file === litFit) return;
  litFit = file;
  for (const entry of mounted) renderFit(entry);
}

/** The files of the mounted boards that are settled. */
function settledFiles(): string[] {
  return mounted.filter((entry) => pickedOption(entry.board) !== null).map((entry) => entry.board.file);
}

/** The mounted board `index` as an anchor, for a view whose y is `y`. */
function anchorOn(index: number, y: number): BoardAnchor | null {
  const entry = mounted[index];
  if (!entry) return null;
  return {
    file: entry.board.file,
    top: boardTops(mounted.map((candidate) => candidate.sizing.height))[index],
    y,
    files: mounted.map((candidate) => candidate.board.file),
    settled: settledFiles(),
  };
}

/** The board filling most of the view and where it is, to hold the place on it across a show (#1538 K1). */
function anchorAt(place: ViewState): BoardAnchor | null {
  const tops = boardTops(mounted.map((entry) => entry.sizing.height));
  const frames = mounted.map((entry, index) => ({ left: CANVAS_PADDING, top: tops[index] + BOARD_HEADER_HEIGHT, width: entry.board.width, height: entry.sizing.height }));
  return anchorOn(heldBoard(place, frames, canvas.clientWidth, canvas.clientHeight, insets), place.y);
}

/** The mounted board an anchor holds on now: its own, or the one that took its spot. */
function boardHeldBy(anchor: BoardAnchor): { index: number; same: boolean } | null {
  const settled = settledFiles().filter((file) => !anchor.settled.includes(file));
  return boardToHold(anchor.files, mounted.map((entry) => entry.board.file), anchor.file, settled);
}

/**
 * `target` with its y moved so the anchored board stays where it was on screen. A board that was
 * settled, or is gone, leaves its spot to the next one, which starts where that one did, or under the
 * top controls when that was scrolled past. It comes back unchanged while the version before still
 * shows, and when no board is left to hold on.
 */
function heldOnAnchor(target: ViewState, anchor: BoardAnchor | null): ViewState {
  if (!anchor || leaving.length > 0) return target;
  const held = boardHeldBy(anchor);
  if (!held) return target;
  const top = boardTops(mounted.map((entry) => entry.sizing.height))[held.index];
  const y = yHeldOnBoard(anchor.y, target.zoom, anchor.top, top);
  return { x: target.x, y: held.same ? y : Math.max(y, topUnderControls(top, target.zoom, insets)), zoom: target.zoom };
}

/** The place kept across the last show, held on its board. */
function anchoredTarget(target: ViewState): ViewState {
  return heldOnAnchor(target, restoreAnchor);
}

/** Where a board's frame is on screen now, in canvas pixels, or null when no board shown has this file. */
function shownFrame(file: string): (BoardFrame & { tabWidth: number }) | null {
  const boards = leaving.length > 0 ? leavingVersion?.boards ?? [] : mounted;
  const entry = boards.find((candidate) => candidate.board.file === file);
  if (!entry) return null;
  // Its own place on the layer: a board kept from the version before is still where that one drew it.
  return {
    left: parseFloat(entry.element.style.left) || 0,
    top: (parseFloat(entry.element.style.top) || 0) + BOARD_HEADER_HEIGHT,
    width: entry.board.width,
    height: entry.sizing.height,
    tabWidth: entry.sizes.side?.width ?? 0,
  };
}

/** Where a board's own Fit puts the view, or null when the board is not shown. */
function boardFitView(file: string): ViewState | null {
  const shown = shownFrame(file);
  if (!shown) return null;
  const { tabWidth, ...frame } = shown;
  return fitBoard({ frame, viewportWidth: canvas.clientWidth, viewportHeight: canvas.clientHeight, insets, tabWidth });
}

/** The least this canvas zooms to, which Fit view on a tall one sets. */
function leastZoom(): number {
  return zoomFloor(contentSize.width, contentSize.height, canvas.clientWidth, canvas.clientHeight, insets);
}

/** `nextView` held to where the boards reach. */
function heldView(nextView: ViewState): ViewState {
  const zoom = clampZoom(nextView.zoom, leastZoom());
  const restTop = centered ? centeredTop(contentSize.height, canvas.clientHeight, zoom, insets) : null;
  return clampPan({ x: nextView.x, y: nextView.y, zoom }, contentSize.width, contentSize.height, canvas.clientWidth, canvas.clientHeight, insetsAtZoom(insets, zoom), restTop, restBoard === null ? null : boardFitView(restBoard));
}

function sameView(first: ViewState, second: ViewState): boolean {
  return first.x === second.x && first.y === second.y && first.zoom === second.zoom;
}

/** The view as the renderer keeps it. */
function shownView(): ViewState {
  return { x: view.x, y: view.y, zoom: view.zoom, ...(fit ? { fit } : {}), ...(boardFit ? { fitBoard: boardFit.file } : restBoard !== null ? { restBoard } : {}) };
}

function emitView(): void {
  if (waiting) return;
  emit({ type: 'view', ...shownView() });
}

function applyView(nextView: ViewState, origin: 'user' | 'restore' | 'placed' = 'user'): void {
  stopGlide();
  if (stillMode) {
    placeStill();
    return;
  }
  // A placed view is already inside the canvas's edge, and is not a move the user made.
  const placed = origin === 'placed';
  if (!placed) {
    opens = false;
    fit = null;
    setBoardFit(null);
    beforeMarks = null;
    if (origin === 'restore') restoreTarget = { x: nextView.x, y: nextView.y, zoom: nextView.zoom };
    else endRestore();
  }
  if (!moving && !waiting) {
    emit({ type: 'moving' });
    moving = true;
  }
  // A canvas has an edge: the view stops where the boards end.
  const before = view;
  view = placed ? { x: nextView.x, y: nextView.y, zoom: nextView.zoom } : heldView(nextView);
  // A tip is placed where its button was, so a move leaves it behind.
  if (!sameView(before, view)) hideTip();
  // The dots are the canvas's own, so they pan with it.
  if (waiting) dotsFrom = { x: view.x, y: view.y };
  canvas.style.backgroundPosition = `${view.x - dotsFrom.x}px ${view.y - dotsFrom.y}px`;
  layer.style.transform = `translate(${view.x}px, ${view.y}px) scale(${view.zoom})`;
  layer.style.setProperty('--header-scale', String(headerScale(view.zoom)));
  holdHeaderInView();
  emitView();
}

function stopGlide(): void {
  if (glideFrame !== null) window.cancelAnimationFrame(glideFrame);
  glideFrame = null;
  glideTarget = null;
}

/** Move the view to `target` over GLIDE_MS, or at once with motion off. `whenThere` runs only if nothing ends it first. */
function glideView(target: ViewState, whenThere?: () => void): void {
  stopGlide();
  if (reduceMotion || sameView(target, view)) {
    applyView(target, 'placed');
    whenThere?.();
    return;
  }
  const from = { ...view };
  const startedAt = performance.now();
  const step = (now: number) => {
    const progress = easeOutCubic((now - startedAt) / GLIDE_MS);
    applyView(progress < 1 ? viewBetween(from, target, progress) : target, 'placed');
    if (progress < 1) nextStep();
    else whenThere?.();
  };
  // Drawing a step ends the glide as any move does, so each step says again that it goes on.
  const nextStep = () => {
    glideFrame = window.requestAnimationFrame(step);
    glideTarget = target;
  };
  nextStep();
}

/**
 * Where `mode` puts the view. Fit width keeps the place down the canvas, or the one a view being
 * restored asks for: what is at the middle of the view stays there, or at its top with `hold` 'top'.
 */
function viewFor(mode: ViewerFit, from: ViewState = restoreTarget ?? view, hold: 'middle' | 'top' = 'middle'): ViewState | null {
  const { width, height } = shownSize();
  return mode === 'view'
    ? fitView(width, height, canvas.clientWidth, canvas.clientHeight, insets)
    : fitWidth(from, width, height, canvas.clientWidth, canvas.clientHeight, insets, hold);
}

/** The size of the boards on screen, which a fit fits: the version before's, until the next one is drawn. */
function shownSize(): { width: number; height: number } {
  return leaving.length > 0 ? leavingSize : contentSize;
}

/**
 * Fit again after the boards or the view changed size. A board's own Fit fits that board. Otherwise
 * what is at the top of the view stays there.
 */
function refit(): void {
  const next = boardFit ? boardFitView(boardFit.file) : fit ? viewFor(fit, undefined, 'top') : null;
  if (next && !sameView(next, view)) applyView(next, 'placed');
}

/** What a show keeps of the canvas: where it is, the fit that is on, and the board it holds on. */
interface KeptPlace {
  view: ViewState;
  fit: ViewerFit | null;
  boardFit: BoardFit | null;
  centered: boolean;
  anchor: BoardAnchor | null;
}

/**
 * Hold the canvas where the user left it across a show. The place waits for the new boards to grow
 * into it, as a restored one does, and a fit that is on fits again from it, holding its top.
 */
function keepPlace(kept: KeptPlace): void {
  centered = kept.centered;
  restoreAnchor = kept.anchor;
  applyView(anchoredTarget(kept.view), 'restore');
  if (stillMode || pageShowing()) return;
  // A board that was settled or is gone takes its own Fit with it. The zoom stays (#1538 K1).
  const fitted = kept.boardFit;
  // A Fit pressed while a version was still loading has no anchor to say whether its board moved.
  const staysFitted = fitted !== null && (kept.anchor?.file === fitted.file
    ? boardHeldBy(kept.anchor)?.same === true
    : mounted.some((entry) => entry.board.file === fitted.file));
  turnKeptFitOn(kept.fit, staysFitted ? fitted : null);
}

/** Turn on the fit a kept or restored place had, if it had one, and fit the boards as they are now. */
function turnKeptFitOn(keptFit: ViewerFit | null, keptBoardFit: BoardFit | null): void {
  if (!keptFit && !keptBoardFit) return;
  fit = keptBoardFit ? null : keptFit;
  setBoardFit(keptBoardFit);
  if (keptBoardFit) restBoard = keptBoardFit.file;
  refit();
  // Fit view and one board's Fit show the same wherever the place was: nothing is left for the
  // boards to grow into, and a Fit width chosen later starts from what is on screen.
  if (fit !== 'width') endRestore();
  emitView();
}

/** Where a canvas opens: in Fit view, or in Fit width from the top when the whole of it would be too small to read. */
function openView(): void {
  const home = homeView();
  const { width, height } = shownSize();
  const mode = openFit(width, height, canvas.clientWidth, canvas.clientHeight, insets);
  // Beside the Original, home already shows both.
  const opened = beside ? null : viewFor(mode, home);
  fit = opened ? mode : null;
  setBoardFit(null);
  restBoard = null;
  centered = opened !== null;
  applyView(opened ?? heldView(home), 'placed');
}

/** Turn a fit on and glide there. The view it ends at. */
function glideToFit(mode: ViewerFit): ViewState {
  const target = stillMode || pageShowing() ? null : viewFor(mode);
  if (!target) return shownView();
  opens = false;
  beforeMarks = null;
  // A place still waiting for the boards to grow is taken at the fit's zoom, so a later refit, which
  // holds the top of it, lands where this glide does and not where the place was at the zoom before.
  // Fit view never reads the place, so it ends it, and a Fit width after it starts from the screen.
  if (mode === 'view') endRestore();
  else if (restoreTarget && restoreTarget.zoom !== target.zoom) {
    restoreTarget = zoomAt(restoreTarget, target.zoom, canvas.clientWidth / 2, canvas.clientHeight / 2, leastZoom());
    restoreAnchor = null;
  }
  fit = mode;
  setBoardFit(null);
  restBoard = null;
  centered = true;
  glideView(target);
  return { ...target, fit };
}

/**
 * A press on a board's Fit (#1538): glide to that board, and fit it again whenever it or the view
 * changes size. Pressed again while it is lit, back to the zoom and place before the first press,
 * with no fit on. A canvas that reopened fitted has no place before, so it goes to 100% where it is.
 */
function toggleBoardFit(file: string): void {
  if (stillMode || pageShowing()) return;
  const lit = boardFit?.file === file ? boardFit : null;
  const target = lit ? null : boardFitView(file);
  if (!lit && !target) return;
  const alreadyHeld = restoreAnchor;
  opens = false;
  fit = null;
  beforeMarks = null;
  endRestore();
  if (target) {
    // Pressed while the view still glides, the place before is where that glide was going.
    const place = { ...(glideTarget ?? view) };
    // While the version before still shows, the next one's boards say nothing about this place. The
    // anchor a show kept is where the shown ones are.
    const anchor = leaving.length > 0 ? alreadyHeld && { ...alreadyHeld, y: place.y } : anchorAt(place);
    const before: PlaceBeforeFit = { view: place, centered, restBoard, anchor };
    centered = false;
    restBoard = file;
    setBoardFit({ file, before });
    startFitGlide(target);
    return;
  }
  const before = lit?.before ?? null;
  setBoardFit(null);
  if (before) {
    centered = before.centered;
    restBoard = before.restBoard;
  }
  const back = before
    ? heldOnAnchor(before.view, before.anchor)
    : zoomAt(view, 1, canvas.clientWidth / 2, canvas.clientHeight / 2, leastZoom());
  startFitGlide(heldView(back));
}

/** Glide there, and say so at once, so the zoom control changes with the press and not after the glide. */
function startFitGlide(target: ViewState): void {
  if (!waiting) {
    emit({ type: 'view', ...shownView(), x: target.x, y: target.y, zoom: target.zoom });
    sendRestedView();
  }
  glideView(target);
}

/** Glide back to 100%, at the top. The view it ends at. */
function resetView(): ViewState {
  if (stillMode || pageShowing()) return shownView();
  centered = false;
  restBoard = null;
  leaveKeptPlace();
  const target = heldView(homeView());
  glideView(target);
  return target;
}

/** Move the view by a scroll. One that moves nothing leaves a fit on. */
function scrollView(nextView: ViewState): void {
  if ((fit || boardFit) && sameView(heldView(nextView), view)) return;
  applyView(nextView);
}

/** Put the view where the renderer kept it. False when it is not a view. */
function restoreView(value: unknown): boolean {
  const nextView = sanitizeView(value);
  if (!nextView) return false;
  const keptFit = isRecord(value) && isViewerFit(value.fit) ? value.fit : null;
  centered = keptFit !== null;
  // The renderer's place is in pixels: it names no board to hold on.
  restoreAnchor = null;
  const mountedFile = (file: unknown): string | null => mounted.find((entry) => entry.board.file === file)?.board.file ?? null;
  const fittedFile = isRecord(value) ? mountedFile(value.fitBoard) : null;
  // Before the view is held to the pan limit, which reaches out to this board.
  restBoard = fittedFile ?? (isRecord(value) ? mountedFile(value.restBoard) : null);
  applyView(nextView, 'restore');
  turnKeptFitOn(keptFit, fittedFile !== null ? { file: fittedFile, before: null } : null);
  return true;
}

/** Say where the view is after its boards or its size changed without moving it, so the renderer's note field follows its mark. */
function announceView(): void {
  if (mounted.length === 0 || stillMode || pageShowing()) return;
  emitView();
}

/** Where a board's page sits on the layer, under its header, as `layoutBoards` placed the board. */
function pageOrigin(entry: MountedBoard): { left: number; top: number } {
  return { left: entry.origin.left, top: entry.origin.top + BOARD_HEADER_HEIGHT };
}

/** The first board's page, its top left at the corner, scaled to the page's width. */
function placeStill(): void {
  const entry = mounted[0];
  if (!entry) return;
  const zoom = canvas.clientWidth / entry.board.width;
  const { left, top } = pageOrigin(entry);
  entry.element.dataset.stillBoard = '';
  layer.style.transform = `translate(${-left * zoom}px, ${-top * zoom}px) scale(${zoom})`;
}

/**
 * Say how big the pictured board is drawn, again whenever it grows, and that it can be taken once
 * its page has loaded. Main then waits for what the page itself is still drawing (`artifact-still.ts`).
 */
function reportStill(heightKnown: boolean): void {
  const entry = mounted[0];
  if (!entry) return;
  const root = document.documentElement;
  // Never rounded: main scales it to the picture's width, and a height rounded up here becomes a
  // white row there.
  root.dataset.stillHeight = String(entry.sizing.height * canvas.clientWidth / entry.board.width);
  // A canvas board's own width, so a copy is drawn at its real size. A page is laid
  // out to the view's width, so it has none of its own.
  if (entry.board.file !== PAGE_ENTRY_FILE) root.dataset.stillWidth = String(entry.board.width);
  if (stillLoaded && heightKnown) root.dataset.still = 'ready';
}

/** Take the pan limit again after the boards or the view changed size. */
function reclampView(): void {
  if (pageShowing()) return;
  if (opens && opening) {
    openView();
    return;
  }
  // A kept place follows its board as the boards above it change size.
  if (restoreTarget) restoreTarget = anchoredTarget(restoreTarget);
  if (fit || boardFit) {
    refit();
    return;
  }
  if (restoreTarget) {
    applyView(restoreTarget, 'restore');
    return;
  }
  const clamped = heldView(view);
  if (!sameView(clamped, view)) applyView(clamped, 'placed');
}

/** A button whose tab just moved, and lost its focus to the move, until `holdHeaderInView` settles it. */
let movedFocus: HTMLElement | null = null;

/**
 * Put each board's Fit, Copy and Play where its shape calls for, and measure what was not yet. A
 * board whose shape changed takes its tab across before anything reads the tab's size or a fit makes
 * room for it. Moving a node drops its focus, so a keyboard user's button is focused again once the
 * tab's visibility is settled (`holdHeaderInView`).
 */
function placeTabs(): void {
  for (const entry of mounted) {
    const tabSide = boardTabSide(entry.board.width, entry.sizing.height);
    if (tabSide === entry.tabSide) continue;
    entry.tabSide = tabSide;
    if (document.activeElement instanceof HTMLElement && entry.actions.contains(document.activeElement)) movedFocus = document.activeElement;
    (tabSide === 'side' ? entry.sideTab : entry.header).append(entry.actions);
    entry.element.dataset.tab = tabSide;
  }
  measureChrome();
}

/** Measure the headers and tabs not measured yet, all of them in two layouts: with their words, and without. */
function measureChrome(): void {
  const due = mounted.filter((entry) => {
    const tab = entry.tabSide === 'side' ? entry.sizes.side : entry.sizes.top;
    return (!entry.sizes.row || !tab) && !showsVersionBefore(entry);
  });
  if (due.length === 0) return;
  for (const entry of due) {
    entry.element.dataset.measure = '';
    applyStep(entry, { icons: false, chipMark: false });
  }
  const words = due.map((entry) => ({
    // One pixel more than it reads, since a width reads back rounded and a title cut by less than one ends in dots.
    title: entry.title ? entry.title.offsetWidth + 1 : 0,
    chip: entry.status?.offsetWidth ?? 0,
    fidelity: entry.fidelity?.offsetWidth ?? 0,
    tab: { width: entry.actions.offsetWidth, height: entry.actions.offsetHeight },
  }));
  for (const entry of due) applyStep(entry, { icons: true, chipMark: true });
  const icons = due.map((entry) => ({ chipMark: entry.status?.offsetWidth ?? 0, tab: entry.actions.offsetWidth }));
  due.forEach((entry, index) => {
    delete entry.element.dataset.measure;
    applyStep(entry, { icons: false, chipMark: false });
    // A page that is not laid out has no sizes: measured again at the next layout.
    if (words[index].tab.width === 0) return;
    const { title, chip, fidelity, tab } = words[index];
    entry.sizes.row = { title, chip, chipMark: icons[index].chipMark, fidelity };
    if (entry.tabSide === 'side') entry.sizes.side = tab;
    else entry.sizes.top = { words: tab.width, icons: icons[index].tab };
  });
}

/** Write what gives way in a header. A tab on the side always has room for its words. */
function applyStep(entry: MountedBoard, step: HeaderStep): void {
  if (entry.step.icons !== step.icons) entry.actions.toggleAttribute('data-icons', step.icons);
  if (entry.step.chipMark !== step.chipMark) entry.status?.toggleAttribute('data-icon-only', step.chipMark);
  entry.step = step;
}

/**
 * Hold each board's header and tab in view (#1508 B7). A board taller than it is wide carries Fit,
 * Copy and Play in a tab turned on its side at its frame's right, held under the keep-out band
 * (#1489 C1) as the view pans down the page, so Play is never a pan back to the top away, and hidden
 * when the view does not reach the canvas beside the board. Any other board keeps the tab on its
 * header's right. A board wider than the view opens at 100% with its right edge past the canvas (a
 * link's page is 1280 wide), so its header spans only the part on screen: the title at the view's
 * left, the tab at its right (#1505 B7). In a header too narrow for all of it, the buttons' words go
 * first, then the title shortens, then the chip keeps its mark alone (#1538 G1). A header never moves
 * down: on a board taller than the view it scrolls away with the board's top, and nothing hangs
 * over the page. The geometry is `heldHeader`, `headerStep` and `heldSideTab` in view-math.ts.
 */
function holdHeaderInView(): void {
  placeTabs();
  const viewportWidth = canvas.clientWidth;
  const bandTop = insets.top + HEADER_TOP_ROOM;
  const scale = headerScale(view.zoom);
  for (const entry of mounted) {
    // A kept board is drawn where the version before has it, and that version's headers stay put (#1527).
    if (showsVersionBefore(entry)) continue;
    const onSide = entry.tabSide === 'side';
    const origin = pageOrigin(entry);
    const { row, top, side } = entry.sizes;
    const parts: HeaderParts = {
      ...(row ?? { title: 0, chip: 0, chipMark: 0, fidelity: 0 }),
      tabWords: onSide ? 0 : top?.words ?? 0,
      tabIcons: onSide ? 0 : top?.icons ?? 0,
    };
    const held = heldHeader({ view, viewportWidth, origin, boardWidth: entry.board.width, besideTitleWidth: leastBesideTitle(parts) });
    const step = headerStep(held.headerWidth ?? entry.board.width / scale, parts);
    applyStep(entry, step);
    const tabWidth = step.icons ? parts.tabIcons : parts.tabWords;
    const translate = held.shiftX > 0 ? `${held.shiftX}px 0px` : '';
    const width = held.headerWidth === null ? '' : `${held.headerWidth}px`;
    // The tab hangs over the header's right end, so the title stops short of it.
    const paddingRight = tabWidth > 0 ? `${tabWidth + HEADER_PART_GAP}px` : '';
    // A pan runs this every frame, so a header already where it belongs is left alone.
    const { header, headerStyle } = entry;
    if (headerStyle.translate !== translate) {
      header.style.translate = translate;
      headerStyle.translate = translate;
    }
    if (headerStyle.width !== width) {
      header.style.width = width;
      headerStyle.width = width;
    }
    if (headerStyle.paddingRight !== paddingRight) {
      header.style.paddingRight = paddingRight;
      headerStyle.paddingRight = paddingRight;
    }
    const heldSide = onSide && side
      ? heldSideTab({
        view,
        viewportWidth,
        bandTop,
        origin,
        boardWidth: entry.board.width,
        boardHeight: entry.sizing.height,
        tabWidth: side.width,
        tabHeight: side.height,
      })
      : null;
    const sideTranslate = heldSide && heldSide.shiftY > 0 ? `0px ${heldSide.shiftY}px` : '';
    const sideHidden = heldSide === null || !heldSide.shown;
    const { sideTab, sideTabStyle } = entry;
    if (sideTabStyle.translate !== sideTranslate) {
      sideTab.style.translate = sideTranslate;
      sideTabStyle.translate = sideTranslate;
    }
    if (sideTabStyle.hidden !== sideHidden) {
      sideTab.dataset.hidden = String(sideHidden);
      sideTabStyle.hidden = sideHidden;
      if (sideHidden && sideTab.contains(document.activeElement)) canvas.focus({ preventScroll: true });
    }
  }
  const refocus = movedFocus;
  movedFocus = null;
  if (refocus) {
    // A tab that moved to the side but is hidden takes no focus, so the canvas does, as on a hide.
    refocus.focus({ preventScroll: true });
    if (document.activeElement !== refocus) canvas.focus({ preventScroll: true });
  }
}

function homeView(): ViewState {
  if (beside) {
    // Both show at once, since watching v1 take the Original's shape is the point.
    const zoom = clampZoom(Math.min(1, canvas.clientWidth / contentSize.width), leastZoom());
    return { x: Math.round((canvas.clientWidth - contentSize.width * zoom) / 2), y: insetsAtZoom(insets, zoom).top, zoom };
  }
  return initialView(mounted.map((entry) => entry.board.width), canvas.clientWidth, insets.top);
}

function zoomAroundCenter(factor: number): void {
  applyView(zoomAt(view, view.zoom * factor, canvas.clientWidth / 2, canvas.clientHeight / 2, leastZoom()));
}

function layoutBoards(): void {
  const tops = boardTops(mounted.map((entry) => entry.sizing.height));
  const width = columnWidth(mounted.map((entry) => entry.board.width));
  mounted.forEach((entry, index) => {
    // One left edge, so a narrow board lines up with the options over and under it.
    entry.origin = { left: CANVAS_PADDING, top: tops[index] };
    // A kept board is still the version before on screen, so it moves when that version goes.
    if (!showsVersionBefore(entry)) {
      entry.element.style.top = `${entry.origin.top}px`;
      entry.element.style.left = `${entry.origin.left}px`;
    }
    entry.frame.style.height = `${entry.sizing.height}px`;
  });
  const lastIndex = mounted.length - 1;
  const bottom = lastIndex >= 0 ? tops[lastIndex] + BOARD_HEADER_HEIGHT + mounted[lastIndex].sizing.height : 0;
  let contentWidth = width + CANVAS_PADDING * 2;
  let contentBottom = bottom;
  if (beside) {
    beside.element.style.top = `${CANVAS_PADDING}px`;
    beside.element.style.left = `${CANVAS_PADDING + width + BOARD_GAP}px`;
    beside.frame.style.height = `${beside.sizing.height}px`;
    contentWidth += BOARD_GAP + beside.width;
    contentBottom = Math.max(contentBottom, CANVAS_PADDING + BOARD_HEADER_HEIGHT + beside.sizing.height);
  }
  contentSize = { width: contentWidth, height: contentBottom + CANVAS_PADDING };
  // A page reports its height once it loads. Until then the version before it holds the pan limit, so the view stays put.
  if (leaving.length > 0) contentSize.height = Math.max(contentSize.height, leavingSize.height);
  layer.style.width = `${contentSize.width}px`;
  layer.style.height = `${contentSize.height}px`;
  // Before the view is held: a fit leaves room for a side tab, so the tab has to be where it goes.
  placeTabs();
  // The version before is what shows, so the view moves for the new boards once, when they do.
  if (leaving.length === 0) reclampView();
  holdHeaderInView();
  // A board that grew moves the boards below it, and shows more of an element it cut.
  renderAllMarks();
}

function setLive(index: number | null): void {
  const target = index !== null && index >= 0 && index < mounted.length ? index : null;
  if (target === liveBoard) return;
  liveBoard = target;
  forgetLivePresses();
  // Play's tip says what a press does, which just changed.
  hideTip();
  mounted.forEach((entry, entryIndex) => {
    const live = entryIndex === target;
    if (live) entry.played = true;
    entry.element.dataset.live = String(live);
    renderPlay(entry, live);
  });
  if (target === null) canvas.focus({ preventScroll: true });
  emit({ type: 'live', board: target });
}

// ---------------------------------------------------------------------------
// Boards
// ---------------------------------------------------------------------------

const SVG_NAMESPACE = 'http://www.w3.org/2000/svg';

function playIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NAMESPACE, 'svg');
  svg.setAttribute('viewBox', '0 0 12 12');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NAMESPACE, 'path');
  path.setAttribute('d', 'M3 1.5v9l7.5-4.5z');
  svg.append(path);
  return svg;
}

/** Lucide's Maximize2, the arrows the zoom control's Fit view shows, drawn here for the reason Copy's is. */
function fitIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NAMESPACE, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'board-action-stroke');
  for (const data of ['M15 3h6v6', 'm21 3-7 7', 'm3 21 7-7', 'M9 21H3v-6']) {
    const path = document.createElementNS(SVG_NAMESPACE, 'path');
    path.setAttribute('d', data);
    svg.append(path);
  }
  return svg;
}

/** Lucide's Copy, drawn here since the viewer is a page of its own with no icon library. */
function copyIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NAMESPACE, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  svg.setAttribute('class', 'board-action-stroke');
  const back = document.createElementNS(SVG_NAMESPACE, 'path');
  back.setAttribute('d', 'M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2');
  const front = document.createElementNS(SVG_NAMESPACE, 'rect');
  for (const [name, value] of [['x', '8'], ['y', '8'], ['width', '14'], ['height', '14'], ['rx', '2']]) front.setAttribute(name, value);
  svg.append(back, front);
  return svg;
}

/** Lucide's Check, for a settled board's Resolved chip. */
function checkIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NAMESPACE, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS(SVG_NAMESPACE, 'path');
  path.setAttribute('d', 'M20 6 9 17l-5-5');
  svg.append(path);
  return svg;
}

/**
 * Whether the board's decision is open or settled (#1495), beside its title. Only a board with
 * options is a decision; one of them marked `picked` settles it. Resolved and Open differ in their
 * mark as well as their color: a check, or a hollow dot.
 */
function boardStatus(board: CanvasBoard): HTMLElement | null {
  if (!board.options || board.options.length === 0) return null;
  const resolved = pickedOption(board) !== null;
  const status = document.createElement('span');
  status.className = 'board-status';
  status.dataset.state = resolved ? 'resolved' : 'open';
  if (resolved) status.append(checkIcon());
  const word = document.createElement('span');
  word.className = 'board-word';
  word.textContent = resolved ? labels.resolved : labels.open;
  status.append(word);
  return status;
}

/** Play always says Play, and is lit on the live board (#1538 A1). */
function renderPlay(entry: MountedBoard, live: boolean): void {
  entry.playButton.setAttribute('aria-pressed', String(live));
  entry.playButton.setAttribute('aria-description', live ? labels.leaveTip : labels.playTip);
}

/** Fit is lit while the view is fitted to its board (#1538 E1). */
function renderFit(entry: MountedBoard): void {
  entry.fitButton.setAttribute('aria-pressed', String(entry.board.file === litFit));
}

// ---------------------------------------------------------------------------
// The tips of a board's tab
// ---------------------------------------------------------------------------

/**
 * The page cannot use the app's Tooltip, so it draws the tab's tips itself, in the same shape:
 * inverted, above the button or under it when there is no room, kept inside the view and clear of the
 * floating controls. One opens after a hover's dwell or at once on keyboard focus.
 */
const TIP_DWELL_MS = 400;
const TIP_OFFSET = 8;
const TIP_EDGE = 8;

interface TipText {
  text: string;
  /** The key that does the same, drawn as a chip. */
  key?: string;
}

let tip: HTMLElement | null = null;
/** The button the tip is for, shown or waiting out its dwell. */
let tipFor: HTMLButtonElement | null = null;
/** What the shown tip says, read again when the tool changes under it. */
let tipContent: (() => TipText | null) | null = null;
let tipTimer: number | null = null;

function hideTip(): void {
  if (tipTimer !== null) window.clearTimeout(tipTimer);
  tipTimer = null;
  tip?.remove();
  tip = null;
  tipFor = null;
  tipContent = null;
}

function showTip(action: HTMLButtonElement, readContent: () => TipText | null): void {
  hideTip();
  const content = readContent();
  if (stillMode || !content || !action.isConnected) return;
  const shown = document.createElement('div');
  shown.className = 'viewer-tip';
  shown.setAttribute('role', 'tooltip');
  shown.textContent = content.text;
  if (content.key) {
    const key = document.createElement('kbd');
    key.textContent = content.key;
    shown.append(key);
  }
  document.body.append(shown);
  const anchor = action.getBoundingClientRect();
  const width = shown.offsetWidth;
  const height = shown.offsetHeight;
  const viewWidth = canvas.clientWidth;
  const viewHeight = canvas.clientHeight;
  const left = Math.max(TIP_EDGE, Math.min(anchor.left + anchor.width / 2 - width / 2, viewWidth - width - TIP_EDGE));
  const highest = Math.max(TIP_EDGE, insets.top);
  const above = anchor.top - TIP_OFFSET - height;
  const lowest = viewHeight - Math.max(TIP_EDGE, insets.bottom) - height;
  const top = above >= highest ? above : Math.max(highest, Math.min(anchor.bottom + TIP_OFFSET, lowest));
  shown.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
  tip = shown;
  tipFor = action;
  tipContent = readContent;
}

/** A tool turned on or off changes what Esc does, and so what a tip that is showing says. */
function refreshTip(): void {
  if (tip !== null && tipFor !== null && tipContent !== null) showTip(tipFor, tipContent);
}

/** Give a button a tip. `content` is read as it opens, and null opens none. */
function watchTip(action: HTMLButtonElement, content: () => TipText | null): void {
  action.addEventListener('pointerenter', () => {
    hideTip();
    tipFor = action;
    tipTimer = window.setTimeout(() => showTip(action, content), TIP_DWELL_MS);
  });
  action.addEventListener('pointerleave', () => { if (tipFor === action) hideTip(); });
  action.addEventListener('pointerdown', hideTip);
  // Only a keyboard focus: a click focuses the button too.
  action.addEventListener('focus', () => { if (action.matches(':focus-visible')) showTip(action, content); });
  action.addEventListener('blur', () => { if (tipFor === action) hideTip(); });
  // One press undoes one thing: an open tip closes, and the key goes no further. When Escape leaves
  // the live board it goes on to do that, which is what the tip says Esc does.
  action.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || tip === null) return;
    hideTip();
    if (escapeLeavesLive()) return;
    event.preventDefault();
    event.stopPropagation();
  });
}

/** One button of a board's tab: its icon and its word. */
function tabButton(className: string, icon: SVGSVGElement, label: string, press: () => void): HTMLButtonElement {
  const button = document.createElement('button');
  button.type = 'button';
  button.className = `board-action ${className}`;
  const word = document.createElement('span');
  word.className = 'board-word';
  word.textContent = label;
  // Drawn bold and unseen under the word, so lighting the button never changes its width.
  word.dataset.word = label;
  button.append(icon, word);
  button.addEventListener('click', (event) => {
    event.stopPropagation();
    press();
  });
  return button;
}

/** A board's page: sandboxed with no origin of its own. */
function boardFrame(width: number, title: string, url: string): HTMLIFrameElement {
  const frame = document.createElement('iframe');
  frame.setAttribute('sandbox', 'allow-scripts');
  frame.setAttribute('referrerpolicy', 'no-referrer');
  // The canvas pans and zooms; a board never scrolls, nor shows a scrollbar while
  // its height catches up with its page or once the page passes the height cap.
  frame.setAttribute('scrolling', 'no');
  frame.title = title;
  frame.width = String(width);
  frame.style.width = `${width}px`;
  // Before it joins the page: a frame with no height is 150px tall, and a board that measured
  // itself there first came out at another height than one that did not.
  frame.style.height = `${startingBoardHeight(width)}px`;
  frame.src = url;
  return frame;
}

/**
 * The Original beside the version being drawn: a still to compare with, never marked or made live.
 * Its header is not held in view and has no side tab (`holdHeaderInView` runs over `mounted` only): it has no Play to
 * keep in reach, and it shows only while the version beside it is drawn.
 */
function mountBeside(folderUrl: string): BesideBoard {
  const { width } = pageBoard();
  const element = document.createElement('section');
  element.className = 'board board-beside';
  element.style.width = `${width}px`;
  const header = document.createElement('div');
  header.className = 'board-header';
  const title = document.createElement('h2');
  title.className = 'board-title';
  title.textContent = labels.original;
  header.append(title);
  const frameBox = document.createElement('div');
  frameBox.className = 'board-frame';
  const frame = boardFrame(width, labels.original, `${folderUrl}${PAGE_ENTRY_FILE}`);
  // Over its page, so a press pans the canvas. No mark or double click finds it: it is not in `mounted`.
  const shield = document.createElement('div');
  shield.className = 'board-beside-shield';
  frameBox.append(frame, shield);
  element.append(header, frameBox);
  layer.append(element);
  return { element, frame, frameBox, width, sizing: { height: startingBoardHeight(width), changes: 0, lastChange: 0 } };
}

function mountBoard(board: CanvasBoard, folderUrl: string, onCanvas: boolean): MountedBoard {
  const element = document.createElement('section');
  element.className = 'board';
  element.dataset.live = 'false';
  element.style.width = `${board.width}px`;

  const header = document.createElement('div');
  header.className = 'board-header';
  let title: HTMLElement | null = null;
  let status: HTMLElement | null = null;
  let fidelity: HTMLElement | null = null;
  // Every canvas board, one board too, is named over it by its title, which says
  // what the decision is. Its letter is not drawn: the board's own column headings
  // carry it, in each option's code (A1, A2). A page is no decision, so it has no title.
  if (onCanvas) {
    title = document.createElement('h2');
    title.className = 'board-title';
    title.textContent = board.title;
    header.append(title);
    status = boardStatus(board);
    if (status) header.append(status);
    // A wireframe board says so in the view's own chrome, never in the drawing (#1488), so
    // the owner reads its gray boxes as a shape decision and not as the app.
    if (board.fidelity === 'wireframe') {
      fidelity = document.createElement('span');
      fidelity.className = 'board-fidelity';
      fidelity.textContent = labels.wireframe;
      header.append(fidelity);
    }
  }
  // The options are not repeated here: the board heads each column with its code
  // (A1, A2) and badge, and chips beside Play read as buttons.
  // The board's place is read at each press: a board kept across a version change may have moved (#1527).
  const pressed = (press: (index: number) => void) => () => {
    const index = mounted.indexOf(entry);
    if (index !== -1) press(index);
  };
  const fitButton = tabButton('board-fit', fitIcon(), labels.fit, pressed(() => toggleBoardFit(board.file)));
  fitButton.setAttribute('aria-description', labels.fitTip);
  watchTip(fitButton, () => ({ text: labels.fitTip }));
  // Copy copies the whole board as an image, drawn at its own width with no marks (#1370 [80]).
  const copy = tabButton('board-copy', copyIcon(), labels.copy, pressed((index) => emit({ type: 'copyBoard', board: index })));
  // Its word says it all, so it has a tip only once the word is gone.
  watchTip(copy, () => (entry.step.icons ? { text: labels.copy } : null));
  const playButton = tabButton('board-play', playIcon(), labels.play, pressed((index) => setLive(liveBoard === index ? null : index)));
  watchTip(playButton, () => {
    if (liveBoard === null || mounted[liveBoard] !== entry) return { text: labels.playTip };
    // With a tool lit, Esc turns the tool off and the board plays on, so the tip names no key (#1539 B1).
    return escapeLeavesLive() ? { text: labels.leaveTip, key: 'Esc' } : { text: labels.leaveTip };
  });
  const actions = document.createElement('div');
  actions.className = 'board-actions';
  actions.append(fitButton, copy, playButton);
  header.append(actions);

  const frameBox = document.createElement('div');
  frameBox.className = 'board-frame';
  const frame = boardFrame(board.width, board.title, `${folderUrl}${board.file.split('/').map(encodeURIComponent).join('/')}`);
  // Covers a still board so the pointer pans the canvas instead of reaching
  // the page. A double click makes the board live (the canvas listener below:
  // a pan's pointer capture sends the click to the canvas, not here).
  const shield = document.createElement('div');
  shield.className = 'board-shield';
  const marksLayer = document.createElement('div');
  marksLayer.className = 'board-marks';
  frameBox.append(frame, shield);

  // The tab's other place, for a board taller than it is wide (#1508 B7). Empty and hidden
  // until `holdHeaderInView` moves the tab in.
  const sideTab = document.createElement('div');
  sideTab.className = 'board-side-tab';
  sideTab.dataset.hidden = 'true';
  element.dataset.tab = 'top';

  element.append(header, frameBox, sideTab, marksLayer);
  layer.append(element);
  const entry: MountedBoard = {
    board,
    element,
    frame,
    frameBox,
    marks: marksLayer,
    fitButton,
    playButton,
    title,
    status,
    fidelity,
    sizes: { row: null, top: null, side: null },
    step: { icons: false, chipMark: false },
    header,
    headerStyle: { translate: '', width: '', paddingRight: '' },
    actions,
    sideTab,
    tabSide: 'top',
    sideTabStyle: { translate: '', hidden: true },
    sizing: { height: startingBoardHeight(board.width), changes: 0, lastChange: 0 },
    origin: { left: 0, top: 0 },
    get loaded() { return frameLoaded && heardFrames.has(frame); },
    played: false,
  };
  let frameLoaded = false;
  frame.addEventListener('load', () => { frameLoaded = true; }, { once: true });
  renderPlay(entry, false);
  renderFit(entry);
  return entry;
}

/** The version before, drawn until the next one's pages have loaded, so a version change never flashes. */
let leaving: HTMLElement[] = [];
let leavingSize = { width: 0, height: 0 };
let leavingTimer: number | null = null;
/** A version's digest as it is read. `value` is null until the read lands, and after one that failed. */
interface DigestRead {
  value: VersionDigest | null;
  landed: Promise<void>;
}
/** A version that was mounted, as the next one reads it to keep the boards it does not change (#1527). */
interface ShownVersion {
  boards: readonly MountedBoard[];
  onCanvas: boolean;
  /** The labels its boards were drawn with. A board draws its own once, so new ones load it again. */
  labels: string;
  /** Null when no digest was asked for. One that lands late still belongs to its own version. */
  digest: DigestRead | null;
}
let mountedVersion: ShownVersion | null = null;
/** The version whose elements are in `leaving`. */
let leavingVersion: ShownVersion | null = null;

/**
 * Whether a mounted board is one kept from the version before, which is still what the screen
 * shows: it stays where that version drew it, with that version's marks, until the next is drawn.
 */
function showsVersionBefore(entry: MountedBoard): boolean {
  return leaving.includes(entry.element);
}
/** Counts the shows that mounted boards, so a page that loads late ends only its own. */
let mountGeneration = 0;
/** A page that never says it loaded holds the last version no longer than this. */
const LEAVING_MAX_MS = 1500;
/**
 * A page with no reporter never says it has drawn (a PDF, or a page past the size the server adds
 * the reporter to). Once every page has loaded, the boards in view wait no longer than this.
 */
const LEAVING_PAINT_MAX_MS = 300;
/**
 * From a board saying it drew to its frame being on screen. The board says so two frames after its
 * load, once it has committed a frame, which is before that frame is drawn: a reveal right then
 * still showed the frame before it on 4 of 8 opens, and 60 ms later on 2 of 12. With this, none of
 * 16 did, those whose board said so within a few milliseconds of loading among them.
 */
const BOARDS_SETTLE_MS = 120;
/**
 * The boards' opacity while they wait to be seen: too faint to see, and not 0. A board's frame
 * under an ancestor at opacity 0 is not drawn while it waits, so the first frame after the reveal
 * showed it pale or white however long it had waited (#1507, recorded frame by frame: 4 of 4
 * opens revealed 300 ms after load). At this opacity, none of 24 opens did.
 */
const HIDDEN_BOARDS_OPACITY = '0.004';
/** The frames whose page has said it drew what it loaded (`kngBoardPainted`, board-height-reporter.ts). */
const paintedFrames = new WeakSet<HTMLIFrameElement>();
/**
 * Looks again once a frame says it has drawn, while a mount waits on its frames. One left from a
 * mount a later show replaced does nothing, since it checks its own mount's generation first.
 */
let onFramePainted: (() => void) | null = null;

/** Let go of the version before. A board the mounted version kept stays, as that version's own. */
function dropLeaving(): void {
  const kept = new Set(mounted.map((entry) => entry.element));
  for (const element of leaving) {
    if (kept.has(element)) delete element.dataset.leaving;
    else element.remove();
  }
  leaving = [];
  leavingVersion = null;
  putBoardsInOrder();
}

/**
 * Put the boards' elements in the boards' order, which is the order Tab walks their buttons in. A
 * kept board is older in the page than the boards loaded around it. `moveBefore` moves a frame
 * without loading it again, where `insertBefore` would; without it the order is left as it is.
 */
function putBoardsInOrder(): void {
  if (!('moveBefore' in layer) || typeof layer.moveBefore !== 'function') return;
  if (mounted.every((entry, index) => index === 0 || mounted[index - 1].element.nextElementSibling === entry.element)) return;
  let before: Element | null = layer.firstElementChild;
  for (const entry of mounted) {
    if (before === entry.element) before = entry.element.nextElementSibling;
    else layer.moveBefore(entry.element, before);
  }
}

/**
 * Keep what is on screen over the version about to load. Nothing here moves in the page: a frame
 * put elsewhere by `insertBefore` loads again. `putBoardsInOrder` reorders with `moveBefore` later.
 */
function keepShownBoards(): void {
  mountGeneration += 1;
  if (leavingTimer !== null) window.clearTimeout(leavingTimer);
  leavingTimer = null;
  // Passed before its pages loaded, so what is on screen is still the version before it.
  if (leaving.length > 0) return;
  leaving = [...mounted.map((entry) => entry.element), ...(beside ? [beside.element] : [])];
  leavingSize = { ...contentSize };
  leavingVersion = mountedVersion;
  for (const element of leaving) element.dataset.leaving = '';
}

/**
 * What a host waits on before it looks, on the root as `data-viewer-state`: `loading`, then
 * `laid-out` once every page has loaded and reported its height at least once, or `timed-out` when
 * the wait for the pages ran out. The web demo's scenes read it, since they cannot see inside a
 * board's frame (demo/webview-shim.js).
 */
const heardFrames = new WeakSet<HTMLIFrameElement>();
let framesLoaded = false;
function markLaidOut(): void {
  if (!framesLoaded) return;
  const frames = [...mounted.map((entry) => entry.frame), ...(beside ? [beside.frame] : [])];
  if (frames.every((frame) => heardFrames.has(frame))) document.documentElement.dataset.viewerState = 'laid-out';
}

/** Let go of the version before, and of the picture over it, once what was just mounted is drawn. */
function dropLeavingOnceDrawn(): void {
  const generation = mountGeneration;
  const drawn = (): void => {
    if (generation !== mountGeneration) return;
    onFramePainted = null;
    if (pictureGeneration < generation) showPicture(null);
    if (leaving.length > 0) {
      dropLeaving();
      layoutBoards();
      // A kept board moves only now, and with nothing loading no height report says so.
      announceView();
    }
    opening = false;
    // The canvas has opened: a later version keeps its place and never picks a fit of its own.
    opens = false;
    revealBoards();
    // The wait ran out with a page still loading: said, so a host never takes that as drawn.
    if (loading > 0) document.documentElement.dataset.viewerState = 'timed-out';
    else {
      framesLoaded = true;
      markLaidOut();
    }
  };
  const frames = [...mounted.map((entry) => entry.frame), ...(beside ? [beside.frame] : [])];
  // A kept board's page loaded with the version before, so it fires no load to wait on (#1527).
  const loadingFrames = [...mounted.filter((entry) => !showsVersionBefore(entry)).map((entry) => entry.frame), ...(beside ? [beside.frame] : [])];
  let loading = loadingFrames.length;
  // Drawn once every page has loaded and each one in view has said it drew, and its frame has had
  // time to reach the screen. A time after `load` was a guess, and a board seen before its loaded
  // frame showed the one before, pale or white (#1507). A board out of view draws nothing until it
  // comes into view, so it is never waited on.
  // `leavingTimer` holds one wait at a time, each replacing the one before: the 1500 ms cap while a
  // page loads, then the wait once every page has loaded, then the settle once the boards in view
  // said they drew.
  const settleOncePainted = (): void => {
    if (loading > 0 || generation !== mountGeneration) return;
    if (!frames.every((frame) => paintedFrames.has(frame) || !frameInView(frame))) return;
    if (leavingTimer !== null) window.clearTimeout(leavingTimer);
    onFramePainted = null;
    leavingTimer = window.setTimeout(drawn, BOARDS_SETTLE_MS);
  };
  const onceAllLoaded = (): void => {
    if (leavingTimer !== null) window.clearTimeout(leavingTimer);
    leavingTimer = window.setTimeout(drawn, LEAVING_PAINT_MAX_MS);
    onFramePainted = settleOncePainted;
    settleOncePainted();
  };
  for (const frame of loadingFrames) {
    frame.addEventListener('load', () => {
      loading -= 1;
      if (loading > 0 || generation !== mountGeneration) return;
      onceAllLoaded();
    }, { once: true });
  }
  // Every board kept: nothing loads, so the wait starts where it does once every page has loaded.
  // The settle still gives the renderer's marks for this version time to come.
  if (loading === 0) onceAllLoaded();
  else leavingTimer = window.setTimeout(drawn, LEAVING_MAX_MS);
}

/** Whether any part of a board's frame is inside the page's view, where the canvas has put it. */
function frameInView(frame: HTMLIFrameElement): boolean {
  const box = frame.getBoundingClientRect();
  return box.width > 0 && box.height > 0 && box.right > 0 && box.bottom > 0
    && box.left < window.innerWidth && box.top < window.innerHeight;
}

/** Keep a canvas's first boards out of sight until they are drawn, so it is seen once, where it opens, and never blank or in another place first. */
function hideBoardsUntilDrawn(): void {
  waiting = true;
  layer.style.opacity = HIDDEN_BOARDS_OPACITY;
}

function revealBoards(): void {
  if (!waiting) return;
  waiting = false;
  layer.style.opacity = '';
  // At once, so the zoom control changes with the canvas.
  emitView();
  sendRestedView();
}

let picture: HTMLDivElement | null = null;
/** The newest picture asked for, so one that decodes late does not replace it. */
let pictureRequest = 0;
/** What was mounted when the picture was asked for: only a version mounted after it takes it away. */
let pictureGeneration = 0;

/** Draw a saved picture where the first board is, so it keeps the canvas's zoom and place. */
function showPicture(value: unknown): void {
  const request = ++pictureRequest;
  const entry = mounted[0];
  if (typeof value !== 'string' || !/^data:image\/(png|jpeg);base64,/.test(value) || !entry) {
    picture?.remove();
    picture = null;
    return;
  }
  pictureGeneration = mountGeneration;
  const image = new Image();
  image.src = value;
  const place = (): void => {
    if (request !== pictureRequest) return;
    picture ??= document.createElement('div');
    picture.className = 'board-picture';
    // On the page inside the board's one-pixel border.
    const origin = pageOrigin(entry);
    picture.style.left = `${origin.left + 1}px`;
    picture.style.top = `${origin.top + 1}px`;
    // The page is as wide as its board, so the border cuts two pixels off its right edge.
    picture.style.width = `${entry.board.width - 2}px`;
    image.style.width = `${entry.board.width}px`;
    picture.style.height = `${entry.sizing.height}px`;
    // Swapped once it can be painted, so no step shows an empty board.
    picture.replaceChildren(image);
    layer.append(picture);
  };
  // report-ok: a page in a guest cannot report; a picture that does not decode leaves the page showing
  image.decode().then(place, () => undefined);
}

function clearArtifact(): void {
  stopGlide();
  hideTip();
  forgetLivePresses();
  for (const child of [...layer.children]) {
    if (child !== picture && !leaving.some((element) => element === child)) child.remove();
  }
  mounted = [];
  mountedVersion = null;
  beside = null;
  liveBoard = null;
  contentSize = { width: 0, height: 0 };
  endRestore();
  beforeMarks = null;
  // The renderer sends the marks for what loads next once it hears `loaded`.
  marks = [];
  markGesture = null;
  cancelPendingPick();
  documentFrame.hidden = true;
  documentFrame.removeAttribute('src');
  canvas.hidden = false;
}

/** A live board's middle-drag pans and its Ctrl+wheel zooms at the pointer. */
function applyBoardGesture(entry: MountedBoard, gesture: Record<string, unknown>): void {
  const finite = (value: unknown): value is number => typeof value === 'number' && Number.isFinite(value);
  if (gesture.kind === 'pan' && finite(gesture.dx) && finite(gesture.dy)) {
    applyView({ x: view.x + gesture.dx, y: view.y + gesture.dy, zoom: view.zoom });
  } else if (gesture.kind === 'zoom' && finite(gesture.deltaY) && finite(gesture.x) && finite(gesture.y)) {
    // The board's own coordinates are unscaled; its frame is drawn at the canvas zoom.
    const frameBounds = entry.frameBox.getBoundingClientRect();
    const canvasBounds = canvas.getBoundingClientRect();
    const pointerX = frameBounds.left + gesture.x * view.zoom - canvasBounds.left;
    const pointerY = frameBounds.top + gesture.y * view.zoom - canvasBounds.top;
    applyView(zoomAt(view, view.zoom * wheelZoom({ deltaMode: WheelEvent.DOM_DELTA_PIXEL, deltaY: gesture.deltaY }, canvas.clientHeight), pointerX, pointerY, leastZoom()));
  } else if (gesture.kind === 'escape') {
    // A key typed into the live board never reaches this document, so the board sends its Escape.
    pressEscape(true);
  } else if (gesture.kind === 'back') {
    emit({ type: 'back' });
  }
}

// The mouse's back button over the canvas or a still board goes back to the
// overview. A live board and a page are frames of their own and send theirs.
window.addEventListener('mouseup', (event) => {
  if (event.button !== MOUSE_BACK_BUTTON) return;
  event.preventDefault();
  emit({ type: 'back' });
});

/** Room around a mark's outline, in board pixels, that a right-click on it still finds. */
const MARK_HIT_SLOP = 6;

/** The number of the note whose mark is under (x, y) on the board, the last drawn first, or null. */
function markAt(index: number, point: ViewerPoint): number | null {
  const entry = mounted[index];
  if (!entry) return null;
  const inside = (rect: ViewerRect) => point.x >= rect.x - MARK_HIT_SLOP && point.x <= rect.x + rect.width + MARK_HIT_SLOP
    && point.y >= rect.y - MARK_HIT_SLOP && point.y <= rect.y + rect.height + MARK_HIT_SLOP;
  for (let markIndex = marks.length - 1; markIndex >= 0; markIndex -= 1) {
    const mark = marks[markIndex];
    if (mark.board !== index) continue;
    if (badgeBoxes(shownMark(entry, mark)).some(inside)) return mark.number;
  }
  return null;
}

// A right-click on a note's mark asks the view for its menu (Copy image), which
// copies that selection. Anywhere else on the canvas there is no menu. A live
// board's page is a frame of its own and keeps its own right-click.
let boardMenuOpen = false;
canvas.addEventListener('contextmenu', (event) => {
  if (stillMode || pageShowing()) return;
  event.preventDefault();
  const target = event.target instanceof Element ? event.target : null;
  const board = target ? mounted.findIndex((entry) => entry.element.contains(target)) : -1;
  const entry = mounted[board];
  const mark = entry ? markAt(board, boardPoint(entry, event.clientX, event.clientY)) : null;
  if (mark === null) return;
  boardMenuOpen = true;
  emit({ type: 'boardMenu', board, mark, x: event.clientX, y: event.clientY });
});

// The menu is the view's, and a press or a key in here never reaches the view,
// since this page keeps the focus. So the next one closes it. Escape does only
// that, so one press undoes one thing.
const closeBoardMenu = (event: Event) => {
  if (!boardMenuOpen) return;
  boardMenuOpen = false;
  emit({ type: 'boardMenuDismiss' });
  if (event instanceof KeyboardEvent && event.key === 'Escape') {
    event.preventDefault();
    event.stopImmediatePropagation();
  }
};
window.addEventListener('pointerdown', closeBoardMenu, true);
window.addEventListener('keydown', closeBoardMenu, true);

/**
 * Give the box behind a board the color that fills its page. A board is drawn by a process of its
 * own, which paints little more than the part in view, so a fast scroll shows this box until the
 * page catches up (#1467). White behind a dark board was a flash. Null is a page with no fill.
 */
function colorFrameBox(frameBox: HTMLElement, color: unknown): void {
  if (color !== null && !isColor(color)) return;
  // A card's picture is never shorter than a card, so its board's own color fills what a short board leaves.
  if (stillMode && mounted[0]?.frameBox === frameBox) canvas.style.backgroundColor = color ?? '';
  frameBox.style.backgroundColor = color ?? '';
}

/** The board of the version before only, whose own frame sent a message, if any did. A later show may keep it. */
function leavingBoardForSource(source: MessageEventSource | null): MountedBoard | undefined {
  return leavingVersion?.boards.find((candidate) => candidate.frame.contentWindow === source && !mounted.includes(candidate));
}

/** The board, the Original beside it and the version before's included, whose own frame sent a message, if any did. */
function boardForSource(source: MessageEventSource | null): MountedBoard | BesideBoard | undefined {
  return [...mounted, ...(beside ? [beside] : [])].find((candidate) => candidate.frame.contentWindow === source) ?? leavingBoardForSource(source);
}

window.addEventListener('message', (event) => {
  // A page saying it drew is a message of its own, taken only from a board's own frame.
  if (isRecord(event.data) && event.data.kngBoardPainted === true) {
    const painter = boardForSource(event.source);
    if (painter) {
      paintedFrames.add(painter.frame);
      onFramePainted?.();
    }
    return;
  }
  // A color is a message of its own, and says nothing about the layout.
  if (isRecord(event.data) && 'kngBoardColor' in event.data) {
    const colored = boardForSource(event.source);
    if (colored) {
      colorFrameBox(colored.frameBox, event.data.kngBoardColor);
      return;
    }
  }
  if (beside && beside.frame.contentWindow === event.source) {
    if (isRecord(event.data) && typeof event.data.kngBoardHeight === 'number') heardFrames.add(beside.frame);
    const resized = isRecord(event.data) ? acceptBoardHeight(beside.sizing, event.data.kngBoardHeight, event.data.kngOwnChange === true) : null;
    if (resized) {
      beside.sizing = resized;
      layoutBoards();
    }
    markLaidOut();
    return;
  }
  // A page says its height when it changes, not again: one kept later needs what it said here. It is
  // not laid out, since it goes with the version before.
  const leavingBoard = leavingBoardForSource(event.source);
  if (leavingBoard && isRecord(event.data) && typeof event.data.kngBoardHeight === 'number') {
    heardFrames.add(leavingBoard.frame);
    leavingBoard.sizing = acceptBoardHeight(leavingBoard.sizing, event.data.kngBoardHeight, event.data.kngOwnChange === true) ?? leavingBoard.sizing;
    return;
  }
  const entry = mounted.find((candidate) => candidate.frame.contentWindow === event.source);
  if (!entry || !isRecord(event.data)) return;
  if (isRecord(event.data.kngGesture)) {
    // Only the live board's gestures move the canvas; a still board has the shield over it.
    if (mounted.indexOf(entry) === liveBoard) applyBoardGesture(entry, event.data.kngGesture);
    return;
  }
  if (isRecord(event.data.kngPressed)) {
    hearLivePress(entry, event.data.kngPressed);
    return;
  }
  if (typeof event.data.kngBoardHeight === 'number') heardFrames.add(entry.frame);
  const resized = acceptBoardHeight(entry.sizing, event.data.kngBoardHeight, event.data.kngOwnChange === true);
  if (resized) {
    entry.sizing = resized;
    layoutBoards();
    announceView();
  }
  if (stillMode && entry === mounted[0]) reportStill(heardFrames.has(entry.frame));
  markLaidOut();
});

// ---------------------------------------------------------------------------
// Clicks on a live page while a tool is on (#1538 J1)
// ---------------------------------------------------------------------------

/**
 * How long a board has to take a click handed to it, and then to say what it was. A board answers at
 * once unless its page is busy, and a busy page takes a real click late too, so the wait is long. Only
 * a page that never answers makes a pick wait it out.
 */
const LIVE_PRESS_MS = 1000;
const LIVE_PRESS_ANSWER_MS = 250;

/** The clicks handed to a live board that it has not answered. `miss` runs when nothing there took one. */
const livePresses = new Map<number, { entry: MountedBoard; timer: number; miss: () => void; focusAndPress: (() => number) | null }>();
let livePressSequence = 0;

function forgetLivePresses(): void {
  for (const press of livePresses.values()) window.clearTimeout(press.timer);
  livePresses.clear();
}

/** Let the clicks still waiting work the page, and mark nothing when they find nothing there. */
function dropLiveMisses(): void {
  for (const press of livePresses.values()) press.miss = () => {};
}

/**
 * Hand a click to the live board's page, which its shield covers while a tool is on. The board
 * presses the button, link or field there itself and answers what it found
 * (board-height-reporter.ts). The board gives up on a click it reads after `until`, so one that was
 * already counted as a miss is never pressed late.
 */
function pressLivePage(entry: MountedBoard, point: ViewerPoint, count: number, miss: () => void): void {
  livePressSequence += 1;
  const id = livePressSequence;
  // Each ask has its own time: a slow board that found a field still gets the press that focuses it.
  const ask = (focused: boolean): number => {
    // A sandboxed board has no origin to name. The message holds a place on its own page.
    entry.frame.contentWindow?.postMessage({ kngPress: { id, x: point.x, y: point.y, count, until: Date.now() + LIVE_PRESS_MS, focused } }, '*');
    return window.setTimeout(() => {
      const unanswered = livePresses.get(id);
      livePresses.delete(id);
      unanswered?.miss();
    }, LIVE_PRESS_MS + LIVE_PRESS_ANSWER_MS);
  };
  const focusAndPress = (): number => {
    entry.frame.focus({ preventScroll: true });
    return ask(true);
  };
  livePresses.set(id, { entry, timer: ask(false), miss, focusAndPress });
}

/** A board's answer, taken only for a click it was handed. */
function hearLivePress(entry: MountedBoard, answer: Record<string, unknown>): void {
  const { id } = answer;
  if (typeof id !== 'number') return;
  const press = livePresses.get(id);
  if (!press || press.entry !== entry) return;
  window.clearTimeout(press.timer);
  // A field takes the keyboard, so its frame is focused first and the board is asked once more.
  if (answer.field === true && press.focusAndPress) {
    const { focusAndPress } = press;
    press.focusAndPress = null;
    press.timer = focusAndPress();
    return;
  }
  livePresses.delete(id);
  if (answer.found !== true) press.miss();
}

// ---------------------------------------------------------------------------
// Marks (#1370 [17]): in Draw a drag draws; in Select a click picks and a drag boxes
// ---------------------------------------------------------------------------

function strokePathData(points: readonly ViewerPoint[]): string {
  if (points.length === 0) return '';
  let data = `M${points[0].x} ${points[0].y}`;
  for (let index = 1; index < points.length; index++) data += ` L${points[index].x} ${points[index].y}`;
  // A single point still draws a dot.
  if (points.length === 1) data += ` L${points[0].x + 0.1} ${points[0].y}`;
  return data;
}

function strokePath(points: readonly ViewerPoint[], className: string): SVGPathElement {
  const path = document.createElementNS(SVG_NAMESPACE, 'path');
  path.setAttribute('class', className);
  path.setAttribute('d', strokePathData(points));
  return path;
}

function inkLayer(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NAMESPACE, 'svg');
  svg.setAttribute('class', 'mark-ink');
  svg.setAttribute('aria-hidden', 'true');
  return svg;
}

/** The mark as its board shows it: an element's box stops where the board cuts the element. */
function shownMark(entry: MountedBoard, mark: ViewerMark): ViewerMark {
  if (!mark.rects) return mark;
  return { ...mark, rects: mark.rects.map((rect) => clipToBoard(rect, entry.board.width, entry.sizing.height)) };
}

function renderBoardMarks(entry: MountedBoard, index: number): void {
  const ink = inkLayer();
  const nodes: Node[] = [ink];
  const { left: boardLeft, top: boardTop } = pageOrigin(entry);
  for (const drawn of marks) {
    if (drawn.board !== index) continue;
    const mark = shownMark(entry, drawn);
    const pending = mark.pending === true;
    for (const stroke of mark.strokes ?? []) ink.append(strokePath(stroke, 'mark-stroke'));
    for (const rect of mark.rects ?? []) {
      // Lifted a little off the element, so the outline never covers its edge.
      const outline = document.createElement('div');
      outline.className = 'mark-outline';
      outline.style.left = `${rect.x - 3}px`;
      outline.style.top = `${rect.y - 3}px`;
      outline.style.width = `${rect.width + 6}px`;
      outline.style.height = `${rect.height + 6}px`;
      nodes.push(outline);
    }
    const box = markBox(mark);
    if (!box) continue;
    // One badge on each picked element and one on each drawn shape, at its top
    // left corner. A shape that reaches past the board is numbered where it is on it.
    const boardWidth = entry.board.width;
    const boardHeight = entry.sizing.height;
    const parts = badgeBoxes({ ...mark, ...(mark.strokes ? { strokes: strokesOnBoard(mark.strokes, boardWidth, boardHeight) } : {}) });
    for (const spot of badgeSpots(parts, boardWidth, boardHeight)) {
      const badge = document.createElement('div');
      badge.className = 'mark-badge';
      badge.textContent = String(mark.number);
      badge.style.left = `${spot.x}px`;
      badge.style.top = `${spot.y}px`;
      badge.dataset.number = String(mark.number);
      if (pending) badge.dataset.pending = 'true';
      // Where the canvas centers to show the whole mark, in layer pixels.
      badge.dataset.centerX = String(boardLeft + box.x + box.width / 2);
      badge.dataset.centerY = String(boardTop + box.y + box.height / 2);
      nodes.push(badge);
    }
  }
  entry.marks.replaceChildren(...nodes);
}

function renderAllMarks(): void {
  mounted.forEach((entry, index) => {
    // A kept board wears the version before's marks while that version is what shows (#1527).
    if (!showsVersionBefore(entry)) renderBoardMarks(entry, index);
  });
}

/** Where each drawn mark is on the page now. */
function markPlaces(): ViewerMarkPlaces {
  const places: ViewerMarkPlace[] = [];
  for (const mark of marks) {
    const entry = mounted[mark.board];
    const box = entry ? markBox(shownMark(entry, mark)) : null;
    if (!entry || !box) continue;
    const bounds = entry.frame.getBoundingClientRect();
    places.push({
      number: mark.number,
      pending: mark.pending === true,
      x: bounds.left + box.x * view.zoom,
      y: bounds.top + box.y * view.zoom,
      width: box.width * view.zoom,
      height: box.height * view.zoom,
    });
  }
  return { width: canvas.clientWidth, height: canvas.clientHeight, marks: places };
}

/** The most boxes one mark draws. */
const MAX_MARK_RECTS = 20;

function takeRect(value: unknown): ViewerMark['rects'] {
  if (!isRecord(value) || ![value.x, value.y, value.width, value.height].every((part) => Number.isFinite(part))) return [];
  return [{ x: value.x as number, y: value.y as number, width: value.width as number, height: value.height as number }];
}

const finitePoint = (value: unknown): value is ViewerPoint => isRecord(value) && Number.isFinite(value.x) && Number.isFinite(value.y);

/** The renderer's marks, checked: the page draws only what it can read. */
function takeMarks(value: unknown): ViewerMark[] {
  if (!Array.isArray(value)) return [];
  const taken: ViewerMark[] = [];
  for (const entry of value.slice(0, 200)) {
    if (!isRecord(entry) || !Number.isInteger(entry.number) || !Number.isInteger(entry.board)) continue;
    const mark: ViewerMark = { number: entry.number as number, board: entry.board as number };
    if (Array.isArray(entry.rects)) mark.rects = entry.rects.slice(0, MAX_MARK_RECTS).flatMap((rect) => takeRect(rect) ?? []);
    if (Array.isArray(entry.strokes)) {
      mark.strokes = entry.strokes.slice(0, VIEWER_MAX_STROKES)
        .filter((stroke): stroke is unknown[] => Array.isArray(stroke))
        .map((stroke) => stroke.slice(0, VIEWER_MAX_STROKE_POINTS).filter(finitePoint).map((point) => ({ x: point.x, y: point.y })));
    }
    if (entry.pending === true) mark.pending = true;
    taken.push(mark);
  }
  return taken;
}

/** A pointer position in a board's own CSS pixels. */
function boardPoint(entry: MountedBoard, clientX: number, clientY: number): ViewerPoint {
  const bounds = entry.frame.getBoundingClientRect();
  return { x: (clientX - bounds.left) / view.zoom, y: (clientY - bounds.top) / view.zoom };
}

interface MarkGesture {
  pointerId: number;
  /** The board it draws on while it is drawn: the one under the press, or the nearest. */
  board: number;
  /** Whether the press was on that board, and not beside it. */
  pressedOnBoard: boolean;
  startX: number;
  startY: number;
  /** In that board's CSS pixels. */
  points: ViewerPoint[];
  /** The same points on the screen, to find the board the finished line passes over. */
  screenPoints: ViewerPoint[];
  drawing: boolean;
  path: SVGPathElement | null;
}

let markGesture: MarkGesture | null = null;
/** Off while no agent can take a note: a press on a board then drags the canvas. */
let marking = true;
/** On while the Timeline is open: versions are looked at, so nothing on the canvas is marked. */
let viewOnly = false;
/** The toolbar's choice. Draw until the renderer says otherwise. */
let tool: ViewerTool = 'draw';

/** What a left press does now, or null when nothing on the canvas is marked (a drag moves it). */
function activeTool(): ViewerTool | null {
  return marking && !viewOnly ? tool : null;
}

/** Whether Escape puts the live board back to a still. The Timeline and a lit tool take the press first. */
function escapeLeavesLive(): boolean {
  const active = activeTool();
  return liveBoard !== null && !viewOnly && active !== 'draw' && active !== 'select';
}

/** Every board's page on the screen, in `mounted` order. */
function boardRects(): ViewerRect[] {
  return mounted.map((entry) => {
    const bounds = entry.frame.getBoundingClientRect();
    return { x: bounds.left, y: bounds.top, width: bounds.width, height: bounds.height };
  });
}

/** The board whose still page is under `target`, or -1. */
function boardUnder(target: Element): number {
  const shield = target.closest('.board-shield');
  return shield ? mounted.findIndex((entry) => entry.frameBox.contains(shield)) : -1;
}
/** A view-only click waits out the double-click window: a double click makes the board live instead. */
let pendingPick: number | null = null;
const PICK_DELAY_MS = 300;

function cancelPendingPick(): void {
  if (pendingPick !== null) window.clearTimeout(pendingPick);
  pendingPick = null;
}

function updateMarking(): void {
  const active = activeTool();
  if (active === null) {
    canvas.dataset.marking = 'off';
    delete canvas.dataset.tool;
  } else {
    delete canvas.dataset.marking;
    canvas.dataset.tool = active;
  }
  cancelPendingPick();
  dropLiveMisses();
  refreshTip();
}

function startMarkGesture(event: PointerEvent, index: number, pressedOnBoard: boolean): void {
  const entry = mounted[index];
  cancelPendingPick();
  markGesture = {
    pointerId: event.pointerId,
    board: index,
    pressedOnBoard,
    startX: event.clientX,
    startY: event.clientY,
    points: [boardPoint(entry, event.clientX, event.clientY)],
    screenPoints: [{ x: event.clientX, y: event.clientY }],
    drawing: false,
    path: null,
  };
}

let pickSequence = 0;
/** A click on a board, held from its pointerup to its click event. In Select it picks; in Draw only a live board's page can take it. */
let boardClick: { board: number; clientX: number; clientY: number; picks: boolean } | null = null;
/** The pick a single click sent. If that click turns into a double click, the pick is taken back. */
let lastPickId: number | null = null;

/**
 * A click on a still board picks the element under it at once. Waiting out
 * the double-click window made every pick feel slow; a double click takes the
 * pick back instead (`pickWithdrawn`), as it makes the board live. `point` is in the board's CSS
 * pixels, read at the click: a live board answers later, when the view may have moved.
 */
function sendPick(index: number, point: ViewerPoint): void {
  const entry = mounted[index];
  if (!entry) return;
  cancelPendingPick();
  pickSequence += 1;
  lastPickId = pickSequence;
  emit({ type: 'pick', pickId: pickSequence, board: index, boardTitle: entry.board.title, x: point.x, y: point.y, frameUrl: entry.frame.src });
}

/** A Select drag, which boxes what it holds, from its press to its release. Like Draw, it starts anywhere but the live board. */
interface BoxGesture {
  pointerId: number;
  /** The board the box belongs to. It can change while a box that started off every board grows. */
  board: number;
  /** Whether the press was on a still board, so a click there picks as Select does. */
  pressedOnBoard: boolean;
  startX: number;
  startY: number;
  rect: ViewerRect | null;
  element: HTMLDivElement | null;
}

let boxGesture: BoxGesture | null = null;

function startBoxGesture(event: PointerEvent, index: number, pressedOnBoard: boolean): void {
  cancelPendingPick();
  boxGesture = {
    pointerId: event.pointerId,
    board: index,
    pressedOnBoard,
    startX: event.clientX,
    startY: event.clientY,
    rect: null,
    element: null,
  };
}

function moveBoxGesture(event: PointerEvent): void {
  const gesture = boxGesture;
  if (!gesture || event.pointerId !== gesture.pointerId) return;
  if (!gesture.element) {
    if (!movedPastSlop(gesture.startX, gesture.startY, event.clientX, event.clientY)) return;
    gesture.element = document.createElement('div');
    gesture.element.className = 'mark-box-drag';
  }
  const screenBox = {
    x: Math.min(gesture.startX, event.clientX),
    y: Math.min(gesture.startY, event.clientY),
    width: Math.abs(event.clientX - gesture.startX),
    height: Math.abs(event.clientY - gesture.startY),
  };
  const owner = boxBoard({ x: gesture.startX, y: gesture.startY }, screenBox, boardRects());
  if (owner !== -1) gesture.board = owner;
  const entry = mounted[gesture.board];
  if (!entry) return;
  if (gesture.element.parentElement !== entry.marks) entry.marks.append(gesture.element);
  // The box shows where it is dragged, past the board's edge too. What it picks is the part on
  // the board, since only the board has elements.
  const start = boardPoint(entry, gesture.startX, gesture.startY);
  const point = boardPoint(entry, event.clientX, event.clientY);
  const dragged = {
    x: Math.min(start.x, point.x),
    y: Math.min(start.y, point.y),
    width: Math.abs(point.x - start.x),
    height: Math.abs(point.y - start.y),
  };
  gesture.rect = clipToBoard(dragged, entry.board.width, entry.sizing.height);
  gesture.element.style.left = `${dragged.x}px`;
  gesture.element.style.top = `${dragged.y}px`;
  gesture.element.style.width = `${dragged.width}px`;
  gesture.element.style.height = `${dragged.height}px`;
}

/** Drop the box being dragged. Its release then lands nothing. */
function dropBoxGesture(): boolean {
  if (!boxGesture) return false;
  boxGesture.element?.remove();
  boxGesture = null;
  return true;
}

/**
 * A Select drag picks what its box holds. A click with no drag picks the element under it, and a
 * click off every board is a miss.
 */
function endBoxGesture(event: PointerEvent, cancelled: boolean): boolean {
  const gesture = boxGesture;
  if (!gesture || event.pointerId !== gesture.pointerId) return false;
  dropBoxGesture();
  const entry = mounted[gesture.board];
  if (!entry || cancelled) return true;
  if (!gesture.element) {
    if (!gesture.pressedOnBoard) {
      cancelPendingPick();
      emit({ type: 'pickMissed' });
      return true;
    }
    // The click event that follows says whether this is a double click's second click.
    boardClick = { board: gesture.board, clientX: event.clientX, clientY: event.clientY, picks: true };
    return true;
  }
  const rect = gesture.rect;
  if (!rect || rect.width < 1 || rect.height < 1) return true;
  const rounded = { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) };
  emit({ type: 'box', board: gesture.board, boardTitle: entry.board.title, rect: rounded, frameUrl: entry.frame.src });
  return true;
}

function moveMarkGesture(event: PointerEvent): void {
  const gesture = markGesture;
  if (!gesture || event.pointerId !== gesture.pointerId) return;
  const entry = mounted[gesture.board];
  if (!entry) return;
  if (!gesture.drawing) {
    if (!movedPastSlop(gesture.startX, gesture.startY, event.clientX, event.clientY)) return;
    gesture.drawing = true;
    const ink = inkLayer();
    gesture.path = strokePath(gesture.points, 'mark-stroke');
    ink.append(gesture.path);
    entry.marks.append(ink);
  }
  const before = gesture.points;
  gesture.points = appendStrokePoint(gesture.points, boardPoint(entry, event.clientX, event.clientY));
  if (gesture.points !== before) gesture.screenPoints.push({ x: event.clientX, y: event.clientY });
  gesture.path?.setAttribute('d', strokePathData(gesture.points));
}

/** `points` on board `from`, as board `to` measures them. Every board is drawn at one zoom. */
function pointsOnBoard(points: readonly ViewerPoint[], from: MountedBoard, to: MountedBoard): ViewerPoint[] {
  const fromBounds = from.frame.getBoundingClientRect();
  const toBounds = to.frame.getBoundingClientRect();
  const shiftX = (fromBounds.left - toBounds.left) / view.zoom;
  const shiftY = (fromBounds.top - toBounds.top) / view.zoom;
  return points.map((point) => ({ x: Math.round((point.x + shiftX) * 10) / 10, y: Math.round((point.y + shiftY) * 10) / 10 }));
}

/** Drop the stroke being drawn. Its release then lands nothing. */
function dropMarkGesture(): boolean {
  if (!markGesture) return false;
  markGesture.path?.remove();
  markGesture = null;
  return true;
}

/** A drag in Draw is a stroke. A click draws nothing: Select is the tool that picks, and a live page can take it. */
function endMarkGesture(event: PointerEvent, cancelled: boolean): boolean {
  const gesture = markGesture;
  if (!gesture || event.pointerId !== gesture.pointerId) return false;
  const entry = mounted[gesture.board];
  if (!entry || cancelled || !gesture.drawing) {
    dropMarkGesture();
    if (entry && !cancelled && gesture.pressedOnBoard) boardClick = { board: gesture.board, clientX: event.clientX, clientY: event.clientY, picks: false };
    return true;
  }
  markGesture = null;
  const touched = strokeBoard(gesture.screenPoints, boardRects());
  const board = touched === -1 ? gesture.board : touched;
  const owner = mounted[board] ?? entry;
  const points = owner === entry ? gesture.points : pointsOnBoard(gesture.points, entry, owner);
  if (owner !== entry && gesture.path) {
    // The line moves to the board it belongs to, where its note's mark will be drawn.
    gesture.path.setAttribute('d', strokePathData(points));
    const ink = gesture.path.parentElement;
    if (ink) owner.marks.append(ink);
  }
  // The stroke stays drawn until the renderer's marks replace it.
  emit({ type: 'stroke', board, boardTitle: owner.board.title, points, boardWidth: owner.board.width, boardHeight: owner.sizing.height });
  return true;
}

function popBadge(badge: HTMLElement): void {
  const className = reduceMotion ? 'mark-flash' : 'mark-pop';
  badge.classList.remove('mark-pop', 'mark-flash');
  // Read layout so a second pop on the same badge starts its animation over.
  void badge.offsetWidth;
  badge.classList.add(className);
}

/** The box around every drawn mark, in layer pixels, or null when none is drawn. */
function marksBox(): ViewerRect | null {
  const boxes: ViewerRect[] = [];
  for (const mark of marks) {
    const entry = mounted[mark.board];
    const box = entry ? markBox(shownMark(entry, mark)) : null;
    if (!entry || !box) continue;
    const { left: boardLeft, top: boardTop } = pageOrigin(entry);
    boxes.push({ x: boardLeft + box.x, y: boardTop + box.y, width: box.width, height: box.height });
  }
  return boxAround(boxes);
}

function nextPaint(): Promise<void> {
  return new Promise((resolve) => window.requestAnimationFrame(() => window.requestAnimationFrame(() => resolve())));
}

/** Before the picture sent with notes: every mark on screen, so the agent sees all of each. */
async function showMarks(): Promise<boolean> {
  if (stillMode || pageShowing()) return false;
  const box = marksBox();
  const target = box ? viewShowing(view, box, canvas.clientWidth, canvas.clientHeight, insets) : null;
  if (!target) return false;
  const saved: PlaceBeforeMarks = { view: { ...view }, fit, boardFit, centered, anchor: restoreAnchor, opens, restoreTarget };
  opens = false;
  fit = null;
  // Set aside and still drawn lit: the view comes straight back to it.
  boardFit = null;
  endRestore();
  applyView(target, 'placed');
  beforeMarks = saved;
  await nextPaint();
  return true;
}

/** Once the picture is taken: the canvas goes back to where the user left it, its fit and its kept place included. */
function returnFromMarks(): ViewState | null {
  const saved = beforeMarks;
  beforeMarks = null;
  if (!saved || stillMode || pageShowing()) return null;
  opens = saved.opens;
  fit = saved.fit;
  setBoardFit(saved.boardFit);
  centered = saved.centered;
  restoreTarget = saved.restoreTarget;
  restoreAnchor = saved.anchor;
  applyView(saved.view, 'placed');
  // The boards may have changed size while the picture was taken.
  reclampView();
  return shownView();
}

function glideTo(number: unknown): boolean {
  if (typeof number !== 'number' || pageShowing()) return false;
  const badge = layer.querySelector<HTMLElement>(`.mark-badge[data-number="${number}"]:not([data-pending])`);
  if (!badge) return false;
  const centerX = Number(badge.dataset.centerX);
  const centerY = Number(badge.dataset.centerY);
  if (!Number.isFinite(centerX) || !Number.isFinite(centerY)) return false;
  const target = heldView(viewCenteredOn(view, { x: centerX, y: centerY }, canvas.clientWidth, canvas.clientHeight));
  // One that moves nothing leaves a fit on.
  if (!sameView(target, view)) leaveKeptPlace();
  glideView(target, () => popBadge(badge));
  return true;
}

// ---------------------------------------------------------------------------
// Showing a version
// ---------------------------------------------------------------------------

function isVersionRef(value: unknown): value is ViewerVersionRef {
  return value === 'original' || (typeof value === 'number' && Number.isInteger(value) && value >= 1);
}

function takeLabels(value: unknown): void {
  if (!isRecord(value)) return;
  const nextLabels = { ...labels };
  for (const key of ['play', 'fit', 'original', 'copy', 'wireframe', 'open', 'resolved', 'playTip', 'leaveTip', 'fitTip'] as const) {
    const label = value[key];
    if (typeof label === 'string' && label.trim() !== '' && label.length <= 60) nextLabels[key] = label;
  }
  labels = nextLabels;
}

const MAX_INSET = 400;

function takeInsets(value: unknown): ViewerInsets {
  if (!isRecord(value)) return NO_INSETS;
  const side = (size: unknown): number => (typeof size === 'number' && Number.isFinite(size) ? Math.min(MAX_INSET, Math.max(0, size)) : 0);
  return { top: side(value.top), bottom: side(value.bottom) };
}

function setInsets(value: unknown): void {
  insets = takeInsets(value);
  if (pageShowing()) placePdf();
  else reclampView();
}

/** A PDF fills the room between the floating controls. */
function placePdf(): void {
  documentFrame.style.top = `${insets.top}px`;
  documentFrame.style.height = `calc(100% - ${insets.top + insets.bottom}px)`;
}

async function readManifest(folderUrl: string): Promise<{ boards: CanvasBoard[] } | { missing: true } | { failure: ViewerShowFailure; detail: string | null }> {
  let response: Response;
  try {
    response = await fetch(`${folderUrl}${CANVAS_MANIFEST_FILE}`, { cache: 'no-cache' });
  } catch { // report-ok: a page in a guest cannot report; the renderer hears 'failed', shows it and reports it
    return { failure: 'load_failed', detail: null };
  }
  if (response.status === 404) return { missing: true };
  if (!response.ok) return { failure: 'load_failed', detail: null };
  let text: string;
  try {
    text = await response.text();
  } catch { // report-ok: a body that stopped mid-read is a failed load, which the renderer hears as 'failed' and reports
    return { failure: 'load_failed', detail: null };
  }
  const parsed = parseCanvasManifest(text);
  if ('error' in parsed) return { failure: 'bad_manifest', detail: parsed.error };
  return { boards: parsed.manifest.boards };
}

/**
 * A version's digest, or null when there is none to ask for or the ask failed: every board then
 * loads, as each version change did before (#1527). Asked only where the address says the server
 * answers it (`keep=1`), so the web demo's static files are never asked.
 */
async function readDigest(version: number, revision: string | null): Promise<VersionDigest | null> {
  if (!token || initialQuery.get('keep') !== '1') return null;
  try {
    const response = await fetch(new URL(`../${VERSION_DIGEST_ROUTE}/${token}/${versionUrlSegment(version, revision)}`, location.href).href, { cache: 'no-store' });
    if (!response.ok) return null;
    return parseVersionDigest(await response.json());
  } catch { // report-ok: a page in a guest cannot report, and with no digest every board loads as it did before
    return null;
  }
}

/** Start reading a version's digest, for this show to compare and for the next one. */
function startDigest(version: number, revision: string | null): DigestRead {
  const read: DigestRead = { value: null, landed: Promise.resolve() };
  read.landed = readDigest(version, revision).then((value) => { read.value = value; });
  return read;
}

/**
 * The longest a show waits for digests. Loading every board of a large canvas takes about a second
 * (docs/integrations/mcp-server/artifact-tools.md), so a wait past half of that saves little.
 */
const DIGEST_WAIT_MAX_MS = 500;

/** The version on screen when it may hold a board the next one can keep, else null. */
function versionToKeepFrom(onCanvas: boolean): ShownVersion | null {
  const shown = leaving.length > 0 ? leavingVersion : mountedVersion;
  if (stillMode || !shown?.digest || shown.onCanvas !== onCanvas || shown.labels !== JSON.stringify(labels)) return null;
  return shown.boards.some((entry) => entry.loaded && !entry.played) ? shown : null;
}

/** Wait for the digests that decide which boards stay, or not at all when no board could. */
async function digestsToCompare(digest: DigestRead | null, onCanvas: boolean): Promise<void> {
  const shown = versionToKeepFrom(onCanvas);
  if (!digest || !shown?.digest) return;
  let timer = 0;
  const longest = new Promise<void>((resolve) => { timer = window.setTimeout(resolve, DIGEST_WAIT_MAX_MS); });
  await Promise.race([Promise.all([digest.landed, shown.digest.landed]), longest]);
  window.clearTimeout(timer);
}

/**
 * The board the place `keptView` holds on in the next version, read before the boards go. A board
 * with its own Fit on is that board. A place already held on one stays on it, or on the board that
 * took its spot: that one may have been settled since, and its order is what the next version moves.
 */
function anchorToKeep(keptView: ViewState, already: BoardAnchor | null, waitingToGrow: boolean, fitted: BoardFit | null): BoardAnchor | null {
  if (leaving.length > 0) return already;
  if (fitted) return anchorOn(mounted.findIndex((entry) => entry.board.file === fitted.file), keptView.y);
  if (!waitingToGrow) return anchorAt(keptView);
  if (opening) return already;
  // A place the renderer sent in pixels has no board yet. Its boards are drawn now, so it takes one.
  if (!already) return anchorAt(keptView);
  // With none of its boards here, it goes on waiting for a version that has one.
  const held = boardHeldBy(already);
  return held ? anchorOn(held.index, keptView.y) : already;
}

async function show(request: unknown): Promise<ViewerShowResult> {
  const generation = ++showGeneration;
  const fail = (version: ViewerVersionRef | null, reason: ViewerShowFailure, detail: string | null): ViewerShowResult => {
    if (generation === showGeneration) {
      showPicture(null);
      emit({ type: 'failed', version, reason, detail });
    }
    return { ok: false, reason, detail };
  };
  if (!isRecord(request) || !isVersionRef(request.version)) return fail(null, 'not_found', null);
  const version = request.version;
  takeLabels(request.labels);
  insets = takeInsets(request.insets);
  if (!baseUrl) return fail(version, 'no_token', null);
  // A revision names this save of the version, so a version its build replaced loads fresh.
  const revision = typeof request.revision === 'string' && /^[0-9a-z]{1,12}$/.test(request.revision) ? request.revision : null;
  const folderUrl = `${baseUrl}${version === 'original' ? ORIGINAL_FOLDER : versionUrlSegment(version, revision)}/`;

  // Asked for beside the manifest. A picture loads one board once, the Original can change in place,
  // and a PDF is drawn in no board.
  const digest = version === 'original' || stillMode || isViewerPdfFile(request.pdf) ? null : startDigest(version, revision);
  let boards: CanvasBoard[] | null = null;
  if (request.kind !== 'page') {
    const manifest = await readManifest(folderUrl);
    if (generation !== showGeneration) return { ok: false, reason: 'load_failed', detail: null };
    if ('failure' in manifest) return fail(version, manifest.failure, manifest.detail);
    if ('boards' in manifest) boards = manifest.boards;
    else if (request.kind === 'canvas') return fail(version, 'not_found', null);
  }
  await digestsToCompare(digest, boards !== null);
  if (generation !== showGeneration) return { ok: false, reason: 'load_failed', detail: null };

  hearMotion(request.reduceMotion);
  // Where the canvas is, read before the boards go. While a send's picture has it moved, that is
  // where it was before the marks moved it. A place still waiting for the boards to grow is kept as
  // asked for, on the board it already holds on: boards that have not grown yet, or the version
  // before's still on screen, would put the anchor somewhere the user never was.
  const marked = beforeMarks;
  if (marked) opens = marked.opens;
  const from = marked ?? { view, fit, boardFit, centered, anchor: restoreAnchor, restoreTarget };
  const keptView = from.restoreTarget ?? from.view;
  const kept: KeptPlace = {
    view: { x: keptView.x, y: keptView.y, zoom: keptView.zoom },
    fit: from.fit,
    boardFit: from.boardFit,
    centered: from.centered,
    anchor: anchorToKeep(keptView, from.anchor, from.restoreTarget !== null, from.boardFit),
  };
  keepShownBoards();
  clearArtifact();
  if (!boards && isViewerPdfFile(request.pdf)) {
    dropLeaving();
    showPicture(null);
    // Chromium's PDF viewer is a plugin, which a sandboxed board frame cannot run.
    canvas.hidden = true;
    documentFrame.hidden = false;
    placePdf();
    documentFrame.src = `${folderUrl}${encodeURIComponent(request.pdf)}`;
    emit({ type: 'loaded', version, kind: 'page', boards: 0 });
    return { ok: true, kind: 'page', boards: 0 };
  }
  const kind = boards ? 'canvas' : 'page';
  if (!boards) boards = [pageBoard()];
  // One board's picture loads that board alone: the rest of a long canvas only made it wait.
  if (stillAlone) {
    boards = boards.slice(stillBoard, stillBoard + 1);
    if (boards.length === 0) return fail(version, 'not_found', null);
  }
  document.documentElement.dataset.viewerState = 'loading';
  framesLoaded = false;
  // A board whose page and linked files did not change keeps its frame, so only a changed board
  // loads (#1527). What is on screen is the version before, which a show still waiting left there.
  const onCanvas = kind === 'canvas';
  const shown = versionToKeepFrom(onCanvas);
  const keep = shown ? boardsToKeep({ boards: shown.boards, digest: shown.digest?.value ?? null }, { boards, digest: digest?.value ?? null }) : [];
  mounted = boards.map((board, index) => {
    const keptBoard = shown?.boards[keep[index] ?? -1];
    return keptBoard ?? mountBoard(board, folderUrl, onCanvas);
  });
  mountedVersion = { boards: mounted, onCanvas, labels: JSON.stringify(labels), digest };
  if (request.beside === 'original' && version !== 'original') beside = mountBeside(`${baseUrl}${ORIGINAL_FOLDER}/`);
  dropLeavingOnceDrawn();
  if (leaving.length === 0 && !stillMode) hideBoardsUntilDrawn();
  opening = true;
  layoutBoards();
  // Once a canvas has opened, only the user moves it: every later show keeps its place.
  if (!restoreView(request.view)) {
    if (opens) openView();
    else keepPlace(kept);
  }
  canvas.focus({ preventScroll: true });
  emit({ type: 'loaded', version, kind, boards: boards.length });
  return { ok: true, kind, boards: boards.length };
}

// ---------------------------------------------------------------------------
// Pointer and keyboard
// ---------------------------------------------------------------------------

let spaceHeld = false;
/** Whether each of the last two presses began on a board's tab, for the double click they may make. */
let tabPresses = [false, false];
let pan: {
  pointerId: number;
  startX: number;
  startY: number;
  viewX: number;
  viewY: number;
  /** Released without a drag, it is a click the Timeline hears. */
  clicks: boolean;
  /** In Select, the still board pressed: released without a drag, the click picks on it. */
  pick: number | null;
  /** In Select, a press on no still board: released without a drag, the click misses. */
  missed: boolean;
} | null = null;

const VIEW_KEYS: ReadonlyMap<string, ViewerViewKey> = new Map([['ArrowLeft', 'left'], ['ArrowRight', 'right'], ['Enter', 'enter']]);

/** The hotkeys the canvas answers to, as the renderer last sent them: the tools', the zoom
 *  control's, and the view's own toggle. None until it does. */
let toolKeys: ViewerToolKeys = { combos: {}, isMac: false };

/** Whether a value the renderer sent could be a combo. */
function isCombo(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 40;
}

/** The combos sent for these names, dropping any that could not be one. */
function takeCombos<Name extends string>(names: readonly Name[], value: unknown): Partial<Record<Name, string>> {
  const combos: Partial<Record<Name, string>> = {};
  if (!isRecord(value)) return combos;
  for (const name of names) {
    const combo = value[name];
    if (isCombo(combo)) combos[name] = combo;
  }
  return combos;
}

function takeToolKeys(value: unknown): void {
  if (!isRecord(value) || !isRecord(value.combos)) return;
  const combos = takeCombos(VIEWER_PRESSED_TOOLS, value.combos);
  const zoom = takeCombos(VIEWER_ZOOM_KEYS, value.zoom);
  const toggleView = isCombo(value.toggleView) ? value.toggleView : undefined;
  toolKeys = { combos, zoom, toggleView, isMac: value.isMac === true };
}

/** Which of these names this press is the hotkey of, or null. */
function matchingKey<Name extends string>(names: readonly Name[], combos: Partial<Record<Name, string>>, event: KeyboardEvent): Name | null {
  return names.find((name) => {
    const combo = combos[name];
    return combo !== undefined && keyStateMatchesCombo(event, combo, toolKeys.isMac);
  }) ?? null;
}

/** Whether this press is the view's own toggle, which the canvas passes on whether or not it takes marks. */
function isToggleViewKey(event: KeyboardEvent): boolean {
  return toolKeys.toggleView !== undefined && keyStateMatchesCombo(event, toolKeys.toggleView, toolKeys.isMac);
}

/** The tool whose hotkey this press is, while the canvas takes marks, or null. */
function activeToolKey(event: KeyboardEvent): ViewerPressedTool | null {
  if (!marking || viewOnly || pageShowing()) return null;
  return matchingKey(VIEWER_PRESSED_TOOLS, toolKeys.combos, event);
}

/** The part of the zoom control this press works, or null. It works whether or not the canvas takes marks. */
function activeZoomKey(event: KeyboardEvent): ViewerZoomKey | null {
  if (pageShowing()) return null;
  return matchingKey(VIEWER_ZOOM_KEYS, toolKeys.zoom ?? {}, event);
}

function updatePanCursor(): void {
  canvas.dataset.panning = pan ? 'active' : spaceHeld ? 'ready' : '';
}

canvas.addEventListener('wheel', (event) => {
  event.preventDefault();
  if (event.ctrlKey || event.metaKey) {
    const bounds = canvas.getBoundingClientRect();
    applyView(zoomAt(view, view.zoom * wheelZoom(event, canvas.clientHeight), event.clientX - bounds.left, event.clientY - bounds.top, leastZoom()));
    return;
  }
  const scrolled = wheelPan(event, canvas.clientHeight);
  scrollView({ x: view.x - scrolled.x, y: view.y - scrolled.y, zoom: view.zoom });
}, { passive: false });

canvas.addEventListener('pointerdown', (event) => {
  const target = event.target as Element;
  // On the live page itself. With a tool lit the page wears its shield again (#1489), so a press
  // on the shield is a press on the canvas: Draw and Select reach a board that is playing.
  const onLiveBoard = liveBoard !== null
    && (mounted[liveBoard]?.frameBox.contains(target) ?? false)
    && target.closest('.board-shield') === null;
  // Anywhere on the live board's frame, shield included: a press there leaves it playing.
  const onLiveFrame = liveBoard !== null && (mounted[liveBoard]?.frameBox.contains(target) ?? false);
  // The tab takes a press that starts on it, its edges and hairlines included.
  const onTab = target.closest('.board-actions') !== null;
  if (event.button === 0) tabPresses = [tabPresses[1], onTab];
  if (event.button === 0 && onTab) return;
  // A press beside a field clicked in a live page takes the keyboard back from that page.
  if (document.activeElement instanceof HTMLIFrameElement && !onLiveBoard) canvas.focus({ preventScroll: true });
  // A note's own mark opens that note. A press on it starts no new one.
  const badge = event.button === 0 && !spaceHeld && !viewOnly ? target.closest<HTMLElement>('.mark-badge:not([data-pending])') : null;
  if (badge) {
    event.preventDefault();
    emit({ type: 'mark', number: Number(badge.dataset.number) });
    return;
  }
  if (viewOnly) cancelPendingPick();
  const clicks = viewOnly && event.button === 0 && !spaceHeld && liveBoard === null;
  // A click outside the live board puts it back to a still.
  if (event.button === 0 && liveBoard !== null && !onLiveFrame) setLive(null);
  // In Draw a left drag draws. In Select a click picks the element under it and a left drag
  // boxes what it holds. Both work from anywhere but the live board and the Original beside a
  // version. Space held and the middle button still pan.
  const active = event.button === 0 && !spaceHeld ? activeTool() : null;
  const onBeside = target.closest('.board-beside') !== null;
  if ((active === 'draw' || active === 'select') && !onLiveBoard && !onBeside) {
    const under = boardUnder(target);
    const board = under !== -1 ? under : nearestBoard({ x: event.clientX, y: event.clientY }, boardRects());
    if (board !== -1) {
      event.preventDefault();
      canvas.setPointerCapture(event.pointerId);
      if (active === 'draw') startMarkGesture(event, board, under !== -1);
      else startBoxGesture(event, board, under !== -1);
      return;
    }
  }
  const panButton = event.button === 1 || (event.button === 0 && (spaceHeld || !onLiveBoard));
  if (!panButton) return;
  event.preventDefault();
  canvas.setPointerCapture(event.pointerId);
  const selecting = active === 'select';
  const pick = selecting && !onBeside ? boardUnder(target) : -1;
  pan = {
    pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, viewX: view.x, viewY: view.y, clicks,
    pick: pick === -1 ? null : pick,
    missed: selecting && pick === -1,
  };
  updatePanCursor();
});

canvas.addEventListener('pointermove', (event) => {
  if (markGesture) {
    moveMarkGesture(event);
    return;
  }
  if (boxGesture) {
    moveBoxGesture(event);
    return;
  }
  if (!pan || event.pointerId !== pan.pointerId) return;
  // A drag that catches a glide goes on from where it caught it.
  if (glideFrame !== null) pan = { ...pan, startX: event.clientX, startY: event.clientY, viewX: view.x, viewY: view.y };
  applyView({ x: pan.viewX + event.clientX - pan.startX, y: pan.viewY + event.clientY - pan.startY, zoom: view.zoom });
});

canvas.addEventListener('dblclick', (event) => {
  cancelPendingPick();
  // The double click's first click picked an element. The second takes it back.
  if (lastPickId !== null) emit({ type: 'pickWithdrawn', pickId: lastPickId });
  lastPickId = null;
  // A live board that has not answered the first click yet would pick after this.
  dropLiveMisses();
  if ((event.target as Element).closest('.mark-badge')) return;
  // Fit moves the boards under a still pointer, so a fast second press can land on a page.
  if (tabPresses.includes(true)) return;
  const index = mounted.findIndex((entry) => {
    const bounds = entry.frameBox.getBoundingClientRect();
    return event.clientX >= bounds.left && event.clientX <= bounds.right && event.clientY >= bounds.top && event.clientY <= bounds.bottom;
  });
  if (index !== -1) setLive(index);
});

function endPan(event: PointerEvent): void {
  if (!pan || event.pointerId !== pan.pointerId) return;
  pan = null;
  updatePanCursor();
}
canvas.addEventListener('pointerup', (event) => {
  if (endMarkGesture(event, false)) return;
  if (endBoxGesture(event, false)) return;
  const clicked = pan !== null && event.pointerId === pan.pointerId && !movedPastSlop(pan.startX, pan.startY, event.clientX, event.clientY);
  if (clicked && pan?.clicks) {
    // It waits out the double-click window too: a double click makes the board live.
    cancelPendingPick();
    pendingPick = window.setTimeout(() => {
      pendingPick = null;
      emit({ type: 'viewClick' });
    }, PICK_DELAY_MS);
  } else if (clicked && pan?.pick != null) {
    // The click event that follows says whether this is a double click's second click.
    boardClick = { board: pan.pick, clientX: event.clientX, clientY: event.clientY, picks: true };
  } else if (clicked && pan?.missed) {
    cancelPendingPick();
    emit({ type: 'pickMissed' });
  }
  endPan(event);
});
// A pointer event's `detail` is always 0 in Chromium, so the click count is read here.
canvas.addEventListener('click', (event) => {
  const clicked = boardClick;
  boardClick = null;
  const first = event.detail < 2;
  // Only this click's pick can be taken back by a double click.
  if (first) lastPickId = null;
  const entry = clicked ? mounted[clicked.board] : undefined;
  if (!clicked || !entry) return;
  const point = boardPoint(entry, clicked.clientX, clicked.clientY);
  const pick = (): void => { if (clicked.picks && first) sendPick(clicked.board, point); };
  // Every click of a fast run reaches a live page, so a stepper counts each one.
  if (clicked.board === liveBoard) pressLivePage(entry, point, Math.max(1, event.detail), pick);
  else pick();
});
canvas.addEventListener('pointercancel', (event) => {
  if (endMarkGesture(event, true)) return;
  if (endBoxGesture(event, true)) return;
  endPan(event);
});

/**
 * Escape undoes one thing, the first of these that applies (#1539): the drag in progress, whose tool
 * stays lit, then the Timeline, then the live board. With a tool lit, or nothing here to undo, the
 * view decides. Only it knows whether a note is typed at the waiting mark. A press a board sent says so,
 * since its page can forge one.
 */
function pressEscape(fromBoard = false): void {
  // A click the live board has not answered yet would otherwise pick after this.
  dropLiveMisses();
  if (dropMarkGesture() || dropBoxGesture()) return;
  if (viewOnly) emit({ type: 'viewKey', key: 'escape' });
  else if (escapeLeavesLive()) setLive(null);
  else emit(fromBoard ? { type: 'escape', fromBoard } : { type: 'escape' });
}

window.addEventListener('keydown', (event) => {
  if (event.key === ' ' && !event.repeat && !(event.target instanceof HTMLButtonElement)) {
    spaceHeld = true;
    updatePanCursor();
    event.preventDefault();
    return;
  }
  if (event.key === 'Escape') {
    event.preventDefault();
    // Held down, it is one press. It never runs on to the next thing.
    if (!event.repeat) pressEscape();
    return;
  }
  // The view's own toggle never reaches the app from in here either, so it is passed on (#1489 E1).
  if (isToggleViewKey(event)) {
    event.preventDefault();
    if (!event.repeat) emit({ type: 'toggleView' });
    return;
  }
  const viewKey = viewOnly && !event.ctrlKey && !event.metaKey && !event.altKey && !event.shiftKey ? VIEW_KEYS.get(event.key) : undefined;
  if (viewKey && !(viewKey === 'enter' && event.target instanceof HTMLButtonElement)) {
    event.preventDefault();
    if (!event.repeat || viewKey === 'left' || viewKey === 'right') emit({ type: 'viewKey', key: viewKey });
    return;
  }
  // A tool's hotkey, which never reaches the app from in here, is passed on as the toolbar's.
  const pressedTool = activeToolKey(event);
  if (pressedTool) {
    event.preventDefault();
    if (!event.repeat) emit({ type: 'tool', tool: pressedTool });
    return;
  }
  // The zoom control's hotkeys are passed on too: a lit fit turns off, which the app knows.
  const zoomKey = activeZoomKey(event);
  if (zoomKey) {
    event.preventDefault();
    if (!event.repeat) emit({ type: 'zoomKey', zoom: zoomKey });
    return;
  }
  // A key pressed here never reaches the app, so Enter is passed on to send the list. A held
  // one is not: the press that added a note at its mark lands here once the field has closed.
  if (event.key === 'Enter' && !event.shiftKey && !event.altKey && !(event.target instanceof HTMLButtonElement)) {
    event.preventDefault();
    if (!event.repeat) emit({ type: 'send' });
    return;
  }
  if (!(event.ctrlKey || event.metaKey) || pageShowing()) return;
  if (event.key === '0') {
    resetView();
  } else if (event.key === '=' || event.key === '+') {
    zoomAroundCenter(KEYBOARD_ZOOM_STEP);
  } else if (event.key === '-') {
    zoomAroundCenter(1 / KEYBOARD_ZOOM_STEP);
  } else {
    return;
  }
  event.preventDefault();
});

window.addEventListener('keyup', (event) => {
  if (event.key !== ' ') return;
  spaceHeld = false;
  updatePanCursor();
});

window.addEventListener('blur', () => {
  spaceHeld = false;
  updatePanCursor();
});

// ---------------------------------------------------------------------------
// The command object the renderer calls
// ---------------------------------------------------------------------------

/** A CSS color from outside this page, short enough to be one. */
function isColor(value: unknown): value is string {
  return typeof value === 'string' && value.length <= 80 && CSS.supports('color', value);
}

function setTheme(theme: unknown, colors?: unknown): void {
  const value: ViewerTheme = theme === 'light' ? 'light' : 'dark';
  const root = document.documentElement;
  root.dataset.theme = value;
  if (!isRecord(colors)) return;
  // The app's own theme colors, so the canvas is the window's, whichever theme is picked.
  const pairs = [
    ['--viewer-background', colors.background],
    ['--viewer-dot', colors.dot],
    ['--viewer-muted', colors.muted],
    ['--viewer-border', colors.border],
    ['--viewer-working', colors.accent],
  ] as const;
  for (const [property, color] of pairs) {
    if (isColor(color)) root.style.setProperty(property, color);
  }
}

function hearMotion(motionOff: unknown): void {
  if (typeof motionOff === 'boolean') reduceMotion = motionOff;
}

// In the URL, so the page's first paint is already the window's colors.
setTheme(initialQuery.get('theme'), {
  background: initialQuery.get('background'),
  dot: initialQuery.get('dot'),
  muted: initialQuery.get('muted'),
  border: initialQuery.get('border'),
  accent: initialQuery.get('accent'),
});

/** Whether the app has said yet, since this page loaded, whether the Designer works. */
let heardDesigner = false;
let designerFadeTimer: number | null = null;

/**
 * Draw the dots in the accent while the Designer works (#1526). The first word after a load shows at
 * once, since a page reloaded by a project switch is no news. They breathe until they have faded out.
 */
function setDesignerWorking(value: unknown, motionOff: unknown): void {
  hearMotion(motionOff);
  const working = value === true;
  if (designerFadeTimer !== null) window.clearTimeout(designerFadeTimer);
  designerFadeTimer = null;
  designerDots.toggleAttribute('data-at-once', reduceMotion || !heardDesigner);
  const fadesOut = heardDesigner && !working && designerDots.hasAttribute('data-breathes');
  heardDesigner = true;
  designerDots.toggleAttribute('data-working', working);
  designerDots.toggleAttribute('data-breathes', !reduceMotion && (working || fadesOut));
  // Read here, so the style lands before a later call can ask for a fade.
  anchorDesignerBreath(designerDots);
  if (fadesOut) {
    designerFadeTimer = window.setTimeout(() => designerDots.removeAttribute('data-breathes'), DESIGNER_FADE_OUT_MS);
  }
}

const viewerApi: ViewerCommands = Object.freeze({
  show,
  next,
  getView: shownView,
  setView: (value: unknown): boolean => !pageShowing() && restoreView(value),
  reset: (motionOff: unknown): ViewState => {
    hearMotion(motionOff);
    return resetView();
  },
  fitView: (motionOff: unknown): ViewState => {
    hearMotion(motionOff);
    return glideToFit('view');
  },
  fitWidth: (motionOff: unknown): ViewState => {
    hearMotion(motionOff);
    return glideToFit('width');
  },
  setInsets,
  zoomBy: (factor: unknown): void => {
    if (typeof factor !== 'number' || !Number.isFinite(factor) || factor <= 0 || pageShowing()) return;
    zoomAroundCenter(factor);
  },
  setLive: (index: unknown): void => {
    setLive(typeof index === 'number' && Number.isInteger(index) ? index : null);
  },
  setTheme,
  setMarking: (value: unknown): void => {
    marking = value !== false;
    updateMarking();
  },
  setTool: (value: unknown): void => {
    if (!isViewerTool(value)) return;
    tool = value;
    updateMarking();
  },
  setToolKeys: takeToolKeys,
  setViewOnly: (value: unknown): void => {
    viewOnly = value === true;
    updateMarking();
  },
  setDesignerWorking,
  showPicture,
  setMarks: (value: unknown): void => {
    marks = takeMarks(value);
    renderAllMarks();
  },
  markPlaces,
  glideTo: (number: unknown, motionOff: unknown): boolean => {
    hearMotion(motionOff);
    return glideTo(number);
  },
  showMarks,
  returnFromMarks,
});

Object.defineProperty(window, VIEWER_GLOBAL, { value: viewerApi, writable: false, configurable: false });
updateMarking();

// Opened on its own in the default browser (a Ctrl+click in the Artifacts
// view), no renderer drives the page, so it shows the version its `v` query
// names. Inside the view the renderer leaves `v` off and calls `show` itself.
const standaloneVersion = initialQuery.get('v');
if (standaloneVersion !== null) {
  const version: unknown = standaloneVersion === 'original' ? 'original' : Number(standaloneVersion);
  const pdf = initialQuery.get('pdf');
  const revision = initialQuery.get('r');
  // A card's picture (`still=1`): main opens this page out of sight, waits for
  // `data-still="ready"`, and takes it.
  stillMode = initialQuery.get('still') === '1';
  const boardParam = initialQuery.get('b');
  stillAlone = stillMode && boardParam !== null && /^\d{1,4}$/.test(boardParam);
  stillBoard = stillAlone ? Number(boardParam) : 0;
  if (stillMode) document.documentElement.dataset.still = 'pending';
  const shown = show({ version, ...(pdf !== null ? { pdf } : {}), ...(revision !== null ? { revision } : {}) });
  if (stillMode) {
    void shown.then((result) => {
      const entry = mounted[0];
      if (!result.ok || !entry) {
        document.documentElement.dataset.stillReason = result.ok ? 'no_board' : result.reason;
        document.documentElement.dataset.still = 'failed';
        return;
      }
      placeStill();
      entry.frame.addEventListener('load', () => {
        stillLoaded = true;
        reportStill(heardFrames.has(entry.frame));
        window.setTimeout(() => reportStill(true), STILL_HEIGHT_WAIT_MS);
      }, { once: true });
    });
  }
}
