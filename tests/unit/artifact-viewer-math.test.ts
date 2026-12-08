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
