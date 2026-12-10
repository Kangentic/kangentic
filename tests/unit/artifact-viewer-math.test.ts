/**
 * The canvas viewer's arithmetic (#1370): a zoom keeps the point under the
 * pointer still, a canvas opens at 100% with its column centered, and a board
 * grows from its height reports without running away on viewport-sized content.
 */
import { describe, expect, it } from 'vitest';
import {
  BOARD_GAP,
  BOARD_HEADER_HEIGHT,
  CANVAS_PADDING,
  MAX_BOARD_GROWTHS,
  MAX_BOARD_HEIGHT,
  MAX_ZOOM,
  MIN_ZOOM,
  acceptBoardHeight,
  boardTops,
  clampPan,
  headerScale,
  insetsAtZoom,
  initialView,
  sanitizeView,
  zoomAt,
  type BoardGrowth,
} from '../../src/artifact-viewer/view-math';

describe('zoomAt', () => {
  it('keeps the canvas point under the pointer where it was on screen', () => {
    const view = { x: 100, y: 50, zoom: 1 };
    const zoomed = zoomAt(view, 2, 300, 250);
    // The canvas point under (300, 250) before: ((300-100)/1, (250-50)/1) = (200, 200).
    expect((300 - zoomed.x) / zoomed.zoom).toBeCloseTo(200);
    expect((250 - zoomed.y) / zoomed.zoom).toBeCloseTo(200);
    expect(zoomed.zoom).toBe(2);
  });

  it('holds the zoom inside its range', () => {
    expect(zoomAt({ x: 0, y: 0, zoom: 1 }, 100, 0, 0).zoom).toBe(MAX_ZOOM);
    expect(zoomAt({ x: 0, y: 0, zoom: 1 }, 0.0001, 0, 0).zoom).toBe(MIN_ZOOM);
  });
});

describe('initialView and boardTops', () => {
  it('opens at 100% with the column centered when it fits, and at the left edge when it does not', () => {
    const fits = initialView([800, 1200], 2000);
    expect(fits.zoom).toBe(1);
    expect(fits.x).toBe((2000 - (1200 + CANVAS_PADDING * 2)) / 2);
    expect(initialView([3000], 1200)).toEqual({ x: 0, y: 0, zoom: 1 });
  });

  it('stacks boards top to bottom under their title rows', () => {
    expect(boardTops([500, 300, 100])).toEqual([
      CANVAS_PADDING,
      CANVAS_PADDING + BOARD_HEADER_HEIGHT + 500 + BOARD_GAP,
      CANVAS_PADDING + (BOARD_HEADER_HEIGHT + BOARD_GAP) * 2 + 800,
    ]);
  });
});

describe('clampPan', () => {
  it('stops content taller than the view with its edge at the view edge, never past it', () => {
    // 1000 tall at 100% in a 400 tall view: y runs from -600 to 0.
    expect(clampPan({ x: 0, y: -5000, zoom: 1 }, 500, 1000, 800, 400).y).toBe(-600);
    expect(clampPan({ x: 0, y: 300, zoom: 1 }, 500, 1000, 800, 400).y).toBe(0);
    expect(clampPan({ x: 0, y: -250, zoom: 1 }, 500, 1000, 800, 400).y).toBe(-250);
  });

  it('holds content that fits still: centered across, at the top', () => {
    // 500 by 300 in an 800 by 400 view fits both ways, so no pan moves it.
    for (const asked of [{ x: -40, y: -30 }, { x: 900, y: 90 }, { x: 150, y: 0 }]) {
      expect(clampPan({ ...asked, zoom: 1 }, 500, 300, 800, 400)).toEqual({ x: 150, y: 0, zoom: 1 });
    }
  });

  it('holds still, centered, when the boards fit but their padding does not', () => {
    // 420 tall with 48 of padding each side in a 400 view: the boards (324) fit, so no pan
    // moves it, and the 20 pixels of padding that do not fit split top and bottom.
    for (const y of [-100, -20, 0, 50]) {
      expect(clampPan({ x: 150, y, zoom: 1 }, 500, 420, 800, 400).y).toBe(-10);
    }
    // One pixel more than the padding can hide, and the view pans again.
    expect(clampPan({ x: 150, y: -1000, zoom: 1 }, 500, 400 + CANVAS_PADDING * 2 + 1, 800, 400).y).toBe(-(CANVAS_PADDING * 2 + 1));
  });

  it('holds still only the axis that fits', () => {
    // 500 wide fits 800; 1000 tall does not fit 400.
    expect(clampPan({ x: -40, y: -250, zoom: 1 }, 500, 1000, 800, 400)).toEqual({ x: 150, y: -250, zoom: 1 });
  });

  it('measures the content at the view zoom', () => {
    // 500 by 300 at 4x is 2000 by 1200 in an 800 by 400 view.
    expect(clampPan({ x: -5000, y: -5000, zoom: 4 }, 500, 300, 800, 400)).toEqual({ x: -1200, y: -800, zoom: 4 });
  });

  it('leaves the view alone while the content or the view has no size', () => {
    const view = { x: -900, y: 900, zoom: 1 };
    expect(clampPan(view, 0, 0, 800, 400)).toEqual(view);
    expect(clampPan(view, 500, 300, 0, 0)).toEqual(view);
  });

  it('keeps the boards clear of the view\'s floating controls', () => {
    const insets = { top: 30, bottom: 50 };
    // Boards that fit hold still under the top controls.
    expect(clampPan({ x: 0, y: -200, zoom: 1 }, 500, 300, 800, 400, insets).y).toBe(30);
    // Taller ones stop below the top controls and above the bottom ones.
    expect(clampPan({ x: 0, y: 999, zoom: 1 }, 500, 1000, 800, 400, insets).y).toBe(30);
    expect(clampPan({ x: 0, y: -5000, zoom: 1 }, 500, 1000, 800, 400, insets).y).toBe(400 - 50 - 1000);
    expect(initialView([500], 800, 30).y).toBe(30);
  });
});

describe('insetsAtZoom', () => {
  it('leaves 100% and closer alone', () => {
    expect(insetsAtZoom({ top: 28, bottom: 20 }, 1)).toEqual({ top: 28, bottom: 20 });
    expect(insetsAtZoom({ top: 28, bottom: 20 }, 2)).toEqual({ top: 28, bottom: 20 });
  });

  it('keeps the first header on screen and under the controls at every zoom out', () => {
    for (const zoom of [0.75, 0.5, 0.3, MIN_ZOOM]) {
      const frameTop = insetsAtZoom({ top: 28, bottom: 20 }, zoom).top + (CANVAS_PADDING + BOARD_HEADER_HEIGHT) * zoom;
      const headerTop = frameTop - BOARD_HEADER_HEIGHT * headerScale(zoom) * zoom;
      // The name pill ends 48px down.
      expect(headerTop).toBeGreaterThanOrEqual(44);
      expect(frameTop).toBeLessThan(200);
    }
  });
});

describe('sanitizeView', () => {
  it('takes a finite view and clamps its zoom, and refuses anything else', () => {
    expect(sanitizeView({ x: 1, y: 2, zoom: 9 })).toEqual({ x: 1, y: 2, zoom: MAX_ZOOM });
    expect(sanitizeView({ x: Number.NaN, y: 2, zoom: 1 })).toBeNull();
    expect(sanitizeView({ x: 1, y: 2 })).toBeNull();
    expect(sanitizeView('view')).toBeNull();
  });
});

describe('acceptBoardHeight', () => {
  const start: BoardGrowth = { height: 500, growths: 0, lastGrowth: 0 };

  it('grows to a taller report and ignores one that is not taller or not a number', () => {
    expect(acceptBoardHeight(start, 1400)).toEqual({ height: 1400, growths: 1, lastGrowth: 900 });
    expect(acceptBoardHeight(start, 500)).toBeNull();
    expect(acceptBoardHeight(start, 300)).toBeNull();
    expect(acceptBoardHeight(start, '900')).toBeNull();
    expect(acceptBoardHeight(start, Number.POSITIVE_INFINITY)).toBeNull();
    expect(acceptBoardHeight(start, 10 ** 9)?.height).toBe(MAX_BOARD_HEIGHT);
  });

  it('stops for good when a growth repeats the last one: content that follows the frame', () => {
    // A 100vh hero above 400px of content: every growth asks for 400 more.
    const first = acceptBoardHeight(start, 900);
    expect(first).toEqual({ height: 900, growths: 1, lastGrowth: 400 });
    const second = first ? acceptBoardHeight(first, 1300) : null;
    expect(second).toEqual({ height: 900, growths: MAX_BOARD_GROWTHS, lastGrowth: 400 });
    expect(second ? acceptBoardHeight(second, 5000) : 'unreached').toBeNull();
  });

  it('stops after the growth cap', () => {
    let growth: BoardGrowth = start;
    for (let step = 1; step <= MAX_BOARD_GROWTHS; step += 1) {
      const next = acceptBoardHeight(growth, growth.height + 100 * step);
      expect(next).not.toBeNull();
      if (next) growth = next;
    }
    expect(acceptBoardHeight(growth, growth.height + 5000)).toBeNull();
  });
});
