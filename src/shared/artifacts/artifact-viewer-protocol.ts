/**
 * What the Artifacts view and the canvas viewer page say to each other (#1370).
 * The renderer calls `window.__kngViewer.<command>()` in the viewer's webview
 * through `executeJavaScript` and reads `ViewerEvent`s from its long poll,
 * `__kngViewer.next()`. Types only: the viewer page (src/artifact-viewer/) and
 * the renderer both import it.
 *
 * `getView`, `setView` and `zoomBy` have no control in the view yet;
 * tests/ui/artifact-viewer-page.spec.ts runs them.
 */
import type { LocalArtifactKind } from '../types';

export type ViewerVersionRef = number | 'original';
export type ViewerArtifactKind = LocalArtifactKind;
export type ViewerTheme = 'dark' | 'light';

/** A fit that is on: the boards as wide as the view, or every board at once. */
export type ViewerFit = 'width' | 'view';

export function isViewerFit(value: unknown): value is ViewerFit {
  return value === 'width' || value === 'view';
}

export interface ViewerViewState {
  /** The layer's offset from the viewport's top left, in screen pixels. */
  x: number;
  y: number;
  zoom: number;
  /** This fit is on: the boards are fitted again whenever they or the view change size. */
  fit?: ViewerFit;
  /** The file of the board whose own Fit is on (#1538), which is fitted again the same way. Never beside `fit`. */
  fitBoard?: string;
  /** The file of the board last fitted, once that Fit is off: the pan limit still reaches where it was put. Never beside `fitBoard`. */
  restBoard?: string;
}

/** Text the viewer draws, translated by the renderer. */
export interface ViewerLabels {
  play: string;
  /** The button on a board's tab that zooms to that board (#1538). */
  fit: string;
  /** The title over the Original while v1 draws itself beside it. */
  original: string;
  /** The button beside Play that copies the board as an image. */
  copy: string;
  /** The chip beside a board's title when the board is drawn as a wireframe (#1488). */
  wireframe: string;
  /** The chip beside a board's title while its decision has no pick (#1495). */
  open: string;
  /** The chip beside a board's title once one of its options is picked (#1495). */
  resolved: string;
  /** Play's tip, which says what Play does: the board takes clicks and keys. */
  playTip: string;
  /** Its tip on the live board. The Esc chip follows only when Escape would leave the board. */
  leaveTip: string;
  /** Fit's tip. */
  fitTip: string;
}

/** Room the view's own floating controls take, so a board opens and stops clear of them. */
export interface ViewerInsets {
  top: number;
  bottom: number;
}

/** The app theme's colors the page cannot read for itself. */
export interface ViewerThemeColors {
  background: string;
  dot: string;
  /** A board tab's text (#1489 B1). */
  muted?: string;
  /** A board tab's edge. */
  border?: string;
  /** The dots while the Designer works (#1526). */
  accent?: string;
}

export interface ViewerShowRequest {
  version: ViewerVersionRef;
  /** Omitted: a canvas when the version has a `canvas.json`, else a page. */
  kind?: ViewerArtifactKind;
  /** Where to put the canvas, when the view remembers one. */
  view?: ViewerViewState;
  labels?: Partial<ViewerLabels>;
  /** The PDF the version is, by its file in the version's folder, shown by Chromium's PDF viewer instead of the page. */
  pdf?: string;
  /** The version's revision (`versionRevision`), so a version its build replaced loads fresh. */
  revision?: string;
  /** Draw the Original, faded and unmarked, to the right of the boards (#1370 [33]). */
  beside?: 'original';
  insets?: ViewerInsets;
  /** Motion is off in the app, so the page's own zoom keys jump too. */
  reduceMotion?: boolean;
}

/** A PDF file name the viewer may frame without a sandbox: one file in its folder, ending in `.pdf`. */
export function isViewerPdfFile(value: unknown): value is string {
  return typeof value === 'string'
    && /\.pdf$/i.test(value)
    && !/[\\/]/.test(value)
    && value !== '..'
    && value.length <= 200;
}

/** Why the viewer could not show a version. A list, so main can check the word a still page gives against it. */
export const VIEWER_SHOW_FAILURES = ['no_token', 'not_found', 'bad_manifest', 'load_failed'] as const;

export type ViewerShowFailure = (typeof VIEWER_SHOW_FAILURES)[number];

export type ViewerShowResult =
  | { ok: true; kind: ViewerArtifactKind; boards: number }
  | { ok: false; reason: ViewerShowFailure; detail: string | null };

/** A point on a board, in the board's own CSS pixels. */
export interface ViewerPoint {
  x: number;
  y: number;
}

/** A box on a board, in the board's own CSS pixels. */
export interface ViewerRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/**
 * One numbered mark the viewer draws on a board (#1370 [17]): the elements
 * clicks picked (their boxes), what drags drew (their strokes), or both. The
 * renderer owns the marks and hands them over whole on every change.
 */
export interface ViewerMark {
  /** The note's number, drawn on its badge. */
  number: number;
  board: number;
  rects?: ViewerRect[];
  strokes?: ViewerPoint[][];
  /** The mark made since the last note, waiting for the note that takes it. */
  pending?: boolean;
}

/** Where a drawn mark is in the page now, so the renderer can put its note field beside it. */
export interface ViewerMarkPlace {
  number: number;
  pending: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Every drawn mark's place, in the page's CSS pixels, and the page's size in them. */
export interface ViewerMarkPlaces {
  width: number;
  height: number;
  marks: ViewerMarkPlace[];
}

/** The most strokes and points one mark keeps: a scribble is never a megabyte of JSON. */
export const VIEWER_MAX_STROKES = 40;
export const VIEWER_MAX_STROKE_POINTS = 600;

/** `MouseEvent.button` of a mouse's back (fourth) button. */
export const MOUSE_BACK_BUTTON = 3;
/** `MouseEvent.button` of a mouse's forward (fifth) button. */
export const MOUSE_FORWARD_BUTTON = 4;

export type ViewerEvent =
  | { type: 'loaded'; version: ViewerVersionRef; kind: ViewerArtifactKind; boards: number }
  /** The mouse's back button was pressed over the canvas or a live board. */
  | { type: 'back' }
  /** Enter, or Ctrl+Enter (Cmd on a Mac), was pressed with the canvas focused: send every note. */
  | { type: 'send' }
  | { type: 'failed'; version: ViewerVersionRef | null; reason: ViewerShowFailure; detail: string | null }
  | { type: 'view'; x: number; y: number; zoom: number; fit?: ViewerFit; fitBoard?: string; restBoard?: string }
  /** A pan, a zoom or a glide began. A `view` follows once it rests. */
  | { type: 'moving' }
  /** A note's mark was clicked. */
  | { type: 'mark'; number: number }
  /** A board was made live (its page takes the pointer), or `null` when none is. */
  | { type: 'live'; board: number | null }
  /**
   * A drag drew this stroke, in the pixels of the board it belongs to. A stroke can
   * reach past that board's edges; `boardWidth` and `boardHeight` say where they are.
   */
  | { type: 'stroke'; board: number; boardTitle: string; points: ViewerPoint[]; boardWidth: number; boardHeight: number }
  /**
   * A click on a still board, to pick the element under it. `frameUrl` is the
   * board frame's address, which main uses to find the frame to ask. It is
   * sent on the click itself; `pickId` names it for a `pickWithdrawn`.
   */
  | { type: 'pick'; pickId: number; board: number; boardTitle: string; x: number; y: number; frameUrl: string }
  /** The click that sent this pick became a double click, which makes the board live: undo the pick. */
  | { type: 'pickWithdrawn'; pickId: number }
  /**
   * A Box drag on a still board, in that board's pixels, to pick the outermost elements it holds
   * whole. `frameUrl` names the board's frame, as a `pick` does.
   */
  | { type: 'box'; board: number; boardTitle: string; rect: ViewerRect; frameUrl: string }
  /** A tool's hotkey was pressed with the canvas focused: the toolbar does what a press on it does. */
  | { type: 'tool'; tool: ViewerPressedTool }
  /**
   * Escape was pressed on the canvas or in a live board, with a tool lit or nothing on the canvas to
   * undo. The view decides what it does. A drag, the Timeline and a live board with no tool lit take it first.
   * `fromBoard` marks one a live board sent, which its page can forge.
   */
  | { type: 'escape'; fromBoard?: true }
  /** A zoom hotkey was pressed with the canvas focused: the zoom control does what a press on it does. */
  | { type: 'zoomKey'; zoom: ViewerZoomKey }
  /** The view's own toggle (`taskDetail.toggleArtifacts`) was pressed with the canvas focused: put the view away. */
  | { type: 'toggleView' }
  /** Copy, beside Play on a board's tab, was pressed. */
  | { type: 'copyBoard'; board: number }
  /** In Select: a click on the canvas off every board, or on the Original beside one. */
  | { type: 'pickMissed' }
  /** While view only: a click that dragged nothing. */
  | { type: 'viewClick' }
  /** While view only: a key the Timeline answers to, pressed with the canvas focused. */
  | { type: 'viewKey'; key: ViewerViewKey }
  /** A note's mark on a board was right-clicked at this point of the page, for its menu (Copy image). */
  | { type: 'boardMenu'; board: number; mark: number; x: number; y: number }
  /** A press or a key in the page while that menu was open, which closes it. */
  | { type: 'boardMenuDismiss' };

export type ViewerViewKey = 'left' | 'right' | 'enter' | 'escape';

/**
 * The canvas toolbar's choice (#1370 [79], [80], [83]). Draw: a drag draws from anywhere and a
 * click does nothing. Select: a click picks one element, and a drag boxes the outermost elements
 * it holds whole, as one mark. None: a drag moves the canvas and a click does nothing.
 */
export type ViewerTool = 'draw' | 'select' | 'none';

/** A tool a toolbar button or a hotkey turns on. */
export type ViewerPressedTool = Exclude<ViewerTool, 'none'>;

export const VIEWER_TOOLS: readonly ViewerTool[] = ['draw', 'select', 'none'];

/** The toolbar's buttons, in order. Their hotkeys are numbered the same way. */
export const VIEWER_PRESSED_TOOLS: readonly ViewerPressedTool[] = ['draw', 'select'];

export function isViewerTool(value: unknown): value is ViewerTool {
  return typeof value === 'string' && (VIEWER_TOOLS as readonly string[]).includes(value);
}

/** A part of the zoom control a hotkey presses (#1523 F1): the percentage, or one of the fits. */
export type ViewerZoomKey = 'reset' | ViewerFit;

export const VIEWER_ZOOM_KEYS: readonly ViewerZoomKey[] = ['reset', 'width', 'view'];

/**
 * Each tool's hotkey as the person bound it (a canonical combo), and whether Mod is Cmd. `zoom`
 * holds the zoom control's, which work while nothing can be marked too. `toggleView`
 * is the view's own toggle, which the canvas passes on whenever it is sent, tools or not.
 */
export interface ViewerToolKeys {
  combos: Partial<Record<ViewerPressedTool, string>>;
  zoom?: Partial<Record<ViewerZoomKey, string>>;
  toggleView?: string;
  isMac: boolean;
}

/** `window.__kngViewer` in the viewer page. */
export interface ViewerCommands {
  show(request: ViewerShowRequest): Promise<ViewerShowResult>;
  /** Resolves with the events since the last call, or empty after about 20 seconds. */
  next(): Promise<ViewerEvent[]>;
  getView(): ViewerViewState;
  setView(view: ViewerViewState): boolean;
  /** Glide back to 100%, the column centered. Answers with the view it ends at. */
  reset(reduceMotion: boolean): ViewerViewState;
  /**
   * Fit view: glide to every board at once, and fit again whenever they or the view change size,
   * until a drag or a zoom. Answers with the view it ends at.
   */
  fitView(reduceMotion: boolean): ViewerViewState;
  /** Fit width: the same, with the boards as wide as the view, at the same place down the canvas. */
  fitWidth(reduceMotion: boolean): ViewerViewState;
  /** The floating controls took more or less room. */
  setInsets(insets: ViewerInsets): void;
  zoomBy(factor: number): void;
  setLive(board: number | null): void;
  setTheme(theme: ViewerTheme, colors?: ViewerThemeColors): void;
  /** Draw these marks, replacing the last set. */
  setMarks(marks: ViewerMark[]): void;
  /** Whether a press on a board draws or picks. Off, it drags the canvas. */
  setMarking(on: boolean): void;
  /** What a left press does while marking: Draw, Select, or none (it drags the canvas). */
  setTool(tool: ViewerTool): void;
  /** The tools' hotkeys, which a key pressed on the canvas is matched against. */
  setToolKeys(keys: ViewerToolKeys): void;
  /** While the Timeline is open: a drag moves the canvas and nothing marks it. */
  setViewOnly(on: boolean): void;
  /** Whether the Designer works, which the canvas's dots say (#1526). The first after a load shows at once; later ones fade. */
  setDesignerWorking(on: boolean, reduceMotion: boolean): void;
  /** A saved picture over the first board until the next version is drawn, or null to take it away. */
  showPicture(dataUrl: string | null): void;
  markPlaces(): ViewerMarkPlaces;
  /** Move the canvas to the mark with this number and make it pop. False when no such mark is drawn. */
  glideTo(number: number, reduceMotion: boolean): boolean;
  /**
   * Move the canvas at once so every mark shows whole, parts past a board's edge
   * included, zooming out only as far as that needs. Resolves once the moved view
   * has painted, true when it moved.
   */
  showMarks(): Promise<boolean>;
  /**
   * Put the view back where it was before `showMarks` moved it, fit included, once the picture is
   * taken. Answers with that view, or null when nothing is to go back: the marks were already on
   * screen, or the user moved the view or another version showed in between.
   */
  returnFromMarks(): ViewerViewState | null;
}

/** What main found under a click on a board (`ARTIFACTS_PICK_ELEMENT`). */
export interface ArtifactPickedElement {
  selector: string;
  /** The start of the element's text, or its accessible name. */
  text: string;
  /** The element's box, in the board's CSS pixels. */
  rect: ViewerRect;
}

/**
 * The viewer webview's own in-memory partition. Never a task's browser jar:
 * the viewer is Kangentic's page on the loopback server and keeps nothing
 * between runs. No `persist:` prefix, so nothing is left on disk for the jar
 * sweep. Main reads it to keep the Browser pane's key and zoom handling off
 * the viewer's guest.
 */
export const ARTIFACT_VIEWER_PARTITION = 'kng-artifacts';

/** The global the viewer page defines. */
export const VIEWER_GLOBAL = '__kngViewer';
