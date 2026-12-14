/**
 * How a canvas zooms (#1370): shared by the viewer page, which zooms an open
 * artifact, and the renderer, which zooms the Artifacts overview the same way.
 */

import type { ViewerViewState } from './artifact-viewer-protocol';

export const MIN_ZOOM = 0.1;
export const MAX_ZOOM = 4;
/** What one Ctrl+Plus or Ctrl+Minus multiplies the zoom by. */
export const KEYBOARD_ZOOM_STEP = 1.2;

/** A wheel's line, in pixels, for a mouse that reports lines. */
const WHEEL_LINE_PX = 16;

export function clampZoom(zoom: number): number {
  if (!Number.isFinite(zoom)) return 1;
  return Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, zoom));
}

/** Zoom to `nextZoom` keeping the canvas point under (`pointerX`, `pointerY`) where it is on screen. */
export function zoomAt(view: ViewerViewState, nextZoom: number, pointerX: number, pointerY: number): ViewerViewState {
  const zoom = clampZoom(nextZoom);
  const ratio = zoom / view.zoom;
  return {
    x: pointerX - (pointerX - view.x) * ratio,
    y: pointerY - (pointerY - view.y) * ratio,
    zoom,
  };
}

/** How long Fit view, a reset and a glide to a mark take. */
export const GLIDE_MS = 300;

type WheelMove = Pick<WheelEvent, 'deltaMode' | 'deltaX' | 'deltaY' | 'shiftKey'>;
type WheelTurn = Pick<WheelEvent, 'deltaMode' | 'deltaY'>;

/** A wheel's unit in pixels: one pixel, one line, or one page of `pageHeight`. */
function wheelUnit(event: WheelTurn, pageHeight: number): number {
  return event.deltaMode === 1 ? WHEEL_LINE_PX : event.deltaMode === 2 ? pageHeight : 1;
}

/** What one wheel event multiplies the zoom by; a pinch arrives as a wheel with Ctrl. */
export function wheelZoom(event: WheelTurn, pageHeight: number): number {
  return Math.exp(-event.deltaY * wheelUnit(event, pageHeight) * 0.0015);
}

/** How far a wheel event scrolls, in pixels. Shift turns a wheel that only goes up and down sideways. */
export function wheelPan(event: WheelMove, pageHeight: number): { x: number; y: number } {
  const unit = wheelUnit(event, pageHeight);
  const x = event.deltaX * unit;
  const y = event.deltaY * unit;
  return event.shiftKey && x === 0 ? { x: y, y: 0 } : { x, y };
}
