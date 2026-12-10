/**
 * What the Artifacts view and the canvas viewer page say to each other (#1370).
 * The renderer calls `window.__kngViewer.<command>()` in the viewer's webview
 * through `executeJavaScript` and reads `ViewerEvent`s from its long poll,
 * `__kngViewer.next()`. Types only: the viewer page (src/artifact-viewer/) and
 * the renderer both import it.
 *
 * The renderer calls `show` today. `getView`, `setView`, `reset`, `zoomBy` and
 * `setLive` are the view controls of signed-off design item 38 (the canvas
 * toolbar), kept with the page so that toolbar wires to a command set that
 * already works. tests/ui/artifact-viewer-page.spec.ts runs all but `setLive`.
 */
import type { LocalArtifactKind } from '../types';

export type ViewerVersionRef = number | 'original';
export type ViewerArtifactKind = LocalArtifactKind;
export type ViewerTheme = 'dark' | 'light';

export interface ViewerViewState {
  /** The layer's offset from the viewport's top left, in screen pixels. */
  x: number;
  y: number;
  zoom: number;
}

/** Text the viewer draws, translated by the renderer. */
export interface ViewerLabels {
  play: string;
  live: string;
  recommended: string;
}

export interface ViewerShowRequest {
  version: ViewerVersionRef;
  /** Omitted: a canvas when the version has a `canvas.json`, else a page. */
  kind?: ViewerArtifactKind;
  /** Where to put the canvas, when the view remembers one. */
  view?: ViewerViewState;
  labels?: Partial<ViewerLabels>;
  /** A PDF Original's file in `original/`, shown by Chromium's PDF viewer instead of the page. */
  pdf?: string;
  /** The version's revision (`versionRevision`), so a version its build replaced loads fresh. */
  revision?: string;
}

/** A PDF file name the viewer may frame without a sandbox: one file in its folder, ending in `.pdf`. */
export function isViewerPdfFile(value: unknown): value is string {
  return typeof value === 'string'
    && /\.pdf$/i.test(value)
    && !/[\\/]/.test(value)
    && value !== '..'
    && value.length <= 200;
}

export type ViewerShowFailure = 'no_token' | 'not_found' | 'bad_manifest' | 'load_failed';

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
 * One numbered mark the viewer draws on a board (#1370 [17]): an element a
 * click picked (its box), or what a drag drew (its strokes). The renderer owns
 * the marks and hands them over whole on every change.
 */
export interface ViewerMark {
  /** The note's number, drawn on its badge. */
  number: number;
  board: number;
  rect?: ViewerRect;
  strokes?: ViewerPoint[][];
  /** The mark made since the last note, waiting for the note that takes it. */
  pending?: boolean;
}

/** The most strokes and points one mark keeps: a scribble is never a megabyte of JSON. */
export const VIEWER_MAX_STROKES = 40;
export const VIEWER_MAX_STROKE_POINTS = 600;

/** `MouseEvent.button` of a mouse's back (fourth) button. */
export const MOUSE_BACK_BUTTON = 3;

export type ViewerEvent =
  | { type: 'loaded'; version: ViewerVersionRef; kind: ViewerArtifactKind; boards: number }
  /** The mouse's back button was pressed over the canvas or a live board. */
  | { type: 'back' }
  | { type: 'failed'; version: ViewerVersionRef | null; reason: ViewerShowFailure; detail: string | null }
  | { type: 'view'; x: number; y: number; zoom: number }
  /** A board was made live (its page takes the pointer), or `null` when none is. */
  | { type: 'live'; board: number | null }
  /** A drag on a still board drew this stroke. */
  | { type: 'stroke'; board: number; boardTitle: string; points: ViewerPoint[] }
  /**
   * A click on a still board, to pick the element under it. `frameUrl` is the
   * board frame's address, which main uses to find the frame to ask.
   */
  | { type: 'pick'; board: number; boardTitle: string; x: number; y: number; frameUrl: string };

/** `window.__kngViewer` in the viewer page. */
export interface ViewerCommands {
  show(request: ViewerShowRequest): Promise<ViewerShowResult>;
  /** Resolves with the events since the last call, or empty after about 20 seconds. */
  next(): Promise<ViewerEvent[]>;
  getView(): ViewerViewState;
  setView(view: ViewerViewState): boolean;
  /** Back to 100%, the column centered. */
  reset(): void;
  zoomBy(factor: number): void;
  setLive(board: number | null): void;
  setTheme(theme: ViewerTheme): void;
  /** Draw these marks, replacing the last set. */
  setMarks(marks: ViewerMark[]): void;
  /** Move the canvas to the mark with this number and make it pop. False when no such mark is drawn. */
  glideTo(number: number, reduceMotion: boolean): boolean;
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
