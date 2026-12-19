/**
 * The canvas viewer's arithmetic (#1370): a zoom keeps the point under the
 * pointer still, a canvas opens at 100% with its column centered, and a board
 * fits its height reports, taller or shorter, without running away on
 * viewport-sized content.
 */
import { describe, expect, it } from 'vitest';
import {
  BOARD_GAP,
  BOARD_HEADER_HEIGHT,
  CANVAS_PADDING,
  HEADER_LEFT_ROOM,
  HEADER_RIGHT_ROOM,
  HEADER_TITLE_ROOM,
  MAX_BOARD_HEIGHT_CHANGES,
  MAX_BOARD_HEIGHT,
  MIN_BOARD_HEIGHT,
  MAX_ZOOM,
  MIN_ZOOM,
  acceptBoardHeight,
  boardAtViewTop,
  boardTops,
  clampPan,
  fitView,
  fitWidth,
  headerRestReach,
  headerScale,
  heldHeader,
  insetsAtZoom,
  initialView,
  openFit,
  sanitizeView,
  yHeldOnBoard,
  zoomAt,
  zoomFloor,
  type BoardSizing,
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

describe('holding a kept place on a board', () => {
  const heights = [500, 300, 100];
  const tops = boardTops(heights);

  it('names the board the view\'s top edge is on, the next one from the padding or a gap, and the last one past them all', () => {
    // At the top, the edge is in the padding over the first board.
    expect(boardAtViewTop({ x: 0, y: 0, zoom: 1 }, tops, heights)).toBe(0);
    // At half zoom the edge is at canvas y 900, inside the second board (648 to 984).
    expect(boardAtViewTop({ x: 0, y: -450, zoom: 0.5 }, tops, heights)).toBe(1);
    // In the gap under the first board.
    const gap = tops[0] + BOARD_HEADER_HEIGHT + heights[0] + BOARD_GAP / 2;
    expect(boardAtViewTop({ x: 0, y: -gap, zoom: 1 }, tops, heights)).toBe(1);
    expect(boardAtViewTop({ x: 0, y: -100_000, zoom: 1 }, tops, heights)).toBe(2);
    expect(boardAtViewTop({ x: 0, y: 0, zoom: 1 }, [], [])).toBe(-1);
  });

  it('moves the view by as far as its board moved on screen, and not at all when it stayed', () => {
    // The board moved 200 canvas pixels down, at zoom 0.96.
    expect(yHeldOnBoard(-1600, 0.96, 700, 900)).toBeCloseTo(-1792);
    expect(yHeldOnBoard(-1600, 0.96, 700, 500)).toBeCloseTo(-1408);
    // Exactly the same y, with no rounding drift.
    expect(yHeldOnBoard(-1600.37, 0.96, 700, 700)).toBe(-1600.37);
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

describe('fitting the boards', () => {
  // The Artifacts view's own insets (VIEWER_INSETS), the keep-out band less fit's own room (#1489 C1).
  const insets = { top: 38, bottom: 52 };
  const home = { x: 0, y: 38, zoom: 1 };
  /** Where the boards sit on screen: the first one's header down to the last one's frame. */
  const onScreen = (view: { x: number; y: number; zoom: number }, contentWidth: number, contentHeight: number) => {
    const frameTop = view.y + (CANVAS_PADDING + BOARD_HEADER_HEIGHT) * view.zoom;
    return {
      left: view.x + CANVAS_PADDING * view.zoom,
      right: view.x + (contentWidth - CANVAS_PADDING) * view.zoom,
      // The header's row and the 8 under it.
      top: frameTop - 8 * view.zoom - 28 * headerScale(view.zoom) * view.zoom,
      bottom: view.y + (contentHeight - CANVAS_PADDING) * view.zoom,
    };
  };

  it('Fit view shows every board between the controls, centered both ways, smaller or larger than 100%', () => {
    for (const [contentWidth, contentHeight] of [[1700, 1100], [1300, 900], [600, 400]]) {
      const fitted = fitView(contentWidth, contentHeight, 1200, 700, insets);
      if (!fitted) throw new Error('nothing to fit');
      const box = onScreen(fitted, contentWidth, contentHeight);
      // The keep-out band (#1489 C1): nothing of a fitted board, its title included, within 62
      // of the top or 60 of the bottom, where the floating controls sit.
      expect(box.top).toBeGreaterThanOrEqual(62 - 1);
      expect(box.bottom).toBeLessThanOrEqual(700 - 60 + 1);
      expect(box.left).toBeGreaterThanOrEqual(63);
      expect(Math.abs(box.left - (1200 - box.right))).toBeLessThanOrEqual(2);
      expect(Math.abs((box.top - 62) - (700 - 60 - box.bottom))).toBeLessThanOrEqual(2);
      // Whichever way is tighter is filled.
      expect(Math.min(box.left - 64, box.top - 62)).toBeLessThanOrEqual(1);
    }
    expect(fitView(600, 400, 1200, 700, insets)?.zoom).toBeGreaterThan(1);
  });

  it('Fit view goes under 10% for a canvas that needs it, with its last board over the message field', () => {
    const fitted = fitView(1300, 9000, 1200, 700, insets);
    if (!fitted) throw new Error('nothing to fit');
    expect(fitted.zoom).toBeLessThan(MIN_ZOOM);
    const box = onScreen(fitted, 1300, 9000);
    expect(box.top).toBeGreaterThanOrEqual(62 - 1);
    expect(box.bottom).toBeLessThanOrEqual(700 - 60 + 1);
    expect(box.bottom).toBeGreaterThan(700 - 64);
    // That is as far out as this canvas zooms, and a step in from it does not jump to 10%.
    const floor = zoomFloor(1300, 9000, 1200, 700, insets);
    expect(floor).toBe(fitted.zoom);
    expect(zoomAt(fitted, fitted.zoom / 2, 0, 0, floor).zoom).toBe(fitted.zoom);
    expect(zoomAt(fitted, fitted.zoom * 1.1, 0, 0, floor).zoom).toBeCloseTo(fitted.zoom * 1.1);
    expect(zoomFloor(1300, 900, 1200, 700, insets)).toBe(MIN_ZOOM);
  });

  it('Fit width makes the boards as wide as the view, 64px a side, and keeps the place', () => {
    const middle = { x: 0, y: -2650, zoom: 1 };
    const fitted = fitWidth(middle, 1300, 6000, 1200, 700, insets);
    if (!fitted) throw new Error('nothing to fit');
    expect(fitted.zoom).toBeCloseTo((1200 - 128) / (1300 - CANVAS_PADDING * 2));
    const atMiddle = (view: { y: number; zoom: number }) => (350 - view.y) / view.zoom;
    expect(Math.abs(atMiddle(fitted) - atMiddle(middle))).toBeLessThan(2);
    // Fitting it again moves nothing.
    expect(fitWidth(fitted, 1300, 6000, 1200, 700, insets)).toEqual(fitted);
  });

  it('Fit width holds the top of the view when the view changes size, there and back', () => {
    const fitted = (view: typeof home, width: number, height: number) => {
      const next = fitWidth(view, 1300, 6000, width, height, insets, 'top');
      if (!next) throw new Error('nothing to fit');
      return next;
    };
    const atTop = fitted(home, 700, 500);
    const wider = fitted(atTop, 1200, 700);
    expect(wider.zoom).toBeGreaterThan(atTop.zoom);
    // The first board's top is where a canvas opens it, not scrolled off.
    expect(wider.y).toBe(insetsAtZoom(insets, wider.zoom).top);
    expect(fitted(wider, 700, 500)).toEqual(atTop);
    // Part way down, the same line of the page stays at the top.
    const scrolled = { ...atTop, y: -900 };
    const lineAtTop = (view: typeof home) => (insetsAtZoom(insets, view.zoom).top - view.y) / view.zoom;
    expect(Math.abs(lineAtTop(fitted(scrolled, 1200, 700)) - lineAtTop(scrolled))).toBeLessThan(2);
  });

  it('Fit width never draws a narrow canvas past 100%, and centers one that fits whole', () => {
    // A phone's page: its width alone would fit at about 350%.
    expect(fitWidth(home, 390, 3000, 1200, 700, insets)).toMatchObject({ x: Math.round((1200 - 390) / 2), zoom: 1 });
    const whole = fitWidth(home, 600, 400, 1200, 700, insets);
    if (!whole) throw new Error('nothing to fit');
    const box = onScreen(whole, 600, 400);
    expect(Math.abs((box.top - 62) - (700 - 60 - box.bottom))).toBeLessThanOrEqual(2);
  });

  it('a canvas opens in Fit view, and in Fit width when its height makes the whole too small to read', () => {
    expect(openFit(1700, 1100, 1200, 700, insets)).toBe('view');
    expect(openFit(1300, 6000, 1200, 700, insets)).toBe('width');
    // A wide canvas is under 50% either way, and Fit view is as large as its width allows.
    expect(openFit(4000, 1100, 1200, 700, insets)).toBe('view');
  });

  it('has nothing to fit while the content or the view has no size', () => {
    expect(fitView(0, 0, 1200, 700)).toBeNull();
    expect(fitView(600, 400, 0, 0)).toBeNull();
    expect(fitWidth(home, 0, 0, 1200, 700)).toBeNull();
    expect(zoomFloor(0, 0, 1200, 700)).toBe(MIN_ZOOM);
  });

  it('holds boards that fit where it centered them, until they no longer fit', () => {
    // 500 by 300 fits an 800 by 400 view, so it rests where it was put, not at the top.
    expect(clampPan({ x: 0, y: 0, zoom: 1 }, 500, 300, 800, 400, { top: 0, bottom: 0 }, 37).y).toBe(37);
    // 1000 tall does not, and pans as usual.
    expect(clampPan({ x: 0, y: -250, zoom: 1 }, 500, 1000, 800, 400, { top: 0, bottom: 0 }, 37).y).toBe(-250);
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
    // A tall canvas's Fit view goes under MIN_ZOOM, and reopens there.
    expect(sanitizeView({ x: 1, y: 2, zoom: 0.07 })).toEqual({ x: 1, y: 2, zoom: 0.07 });
    expect(sanitizeView({ x: Number.NaN, y: 2, zoom: 1 })).toBeNull();
    expect(sanitizeView({ x: 1, y: 2 })).toBeNull();
    expect(sanitizeView('view')).toBeNull();
  });
});

describe('acceptBoardHeight', () => {
  const start: BoardSizing = { height: 500, changes: 0, lastChange: 0 };

  it('takes a taller report and ignores one that is the same height or not a number', () => {
    expect(acceptBoardHeight(start, 1400)).toEqual({ height: 1400, changes: 1, lastChange: 900 });
    expect(acceptBoardHeight(start, 500)).toBeNull();
    expect(acceptBoardHeight(start, '900')).toBeNull();
    expect(acceptBoardHeight(start, Number.POSITIVE_INFINITY)).toBeNull();
    expect(acceptBoardHeight(start, 10 ** 9)?.height).toBe(MAX_BOARD_HEIGHT);
  });

  it('takes a first report one pixel off, ignores a later one, and still follows a real change after it', () => {
    const first = acceptBoardHeight(start, 499);
    expect(first).toEqual({ height: 499, changes: 1, lastChange: 0 });
    expect(first ? acceptBoardHeight(first, 498) : 'unreached').toBeNull();
    expect(first ? acceptBoardHeight(first, 300) : null).toEqual({ height: 300, changes: 2, lastChange: -199 });
  });

  it('shrinks to a short drawing, so a card on a wide board leaves no empty frame under it', () => {
    // A 1280 board starts 800 tall; the card drawn on it ends at 180.
    const card = acceptBoardHeight({ height: 800, changes: 0, lastChange: 0 }, 180);
    expect(card).toEqual({ height: 180, changes: 1, lastChange: -620 });
    // An image that loads later still grows it.
    expect(card ? acceptBoardHeight(card, 420) : null).toEqual({ height: 420, changes: 2, lastChange: 240 });
    expect(acceptBoardHeight(start, 10)?.height).toBe(MIN_BOARD_HEIGHT);
  });

  it('stops for good when a growth repeats the last one: content that follows the frame', () => {
    // A 100vh hero above 400px of content: every growth asks for 400 more.
    const first = acceptBoardHeight(start, 900);
    expect(first).toEqual({ height: 900, changes: 1, lastChange: 400 });
    const second = first ? acceptBoardHeight(first, 1300) : null;
    expect(second).toEqual({ height: 900, changes: MAX_BOARD_HEIGHT_CHANGES, lastChange: 400 });
    expect(second ? acceptBoardHeight(second, 5000) : 'unreached').toBeNull();
  });

  it('stops for good on a shrink after a shrink: content sized as a share of the frame', () => {
    // A 50vh block: an 800 frame reports 400, then the 400 frame reports 200, and so on down.
    const first = acceptBoardHeight({ height: 800, changes: 0, lastChange: 0 }, 400);
    expect(first).toEqual({ height: 400, changes: 1, lastChange: -400 });
    const second = first ? acceptBoardHeight(first, 200) : null;
    expect(second).toEqual({ height: 400, changes: MAX_BOARD_HEIGHT_CHANGES, lastChange: -400 });
    expect(second ? acceptBoardHeight(second, 900) : 'unreached').toBeNull();
  });

  it('takes a second shrink the content made by itself, such as a web font that loads late', () => {
    const first = acceptBoardHeight({ height: 800, changes: 0, lastChange: 0 }, 400);
    expect(first ? acceptBoardHeight(first, 360, true) : null).toEqual({ height: 360, changes: 2, lastChange: -40 });
  });

  it('stops after the cap on changes', () => {
    let sizing: BoardSizing = start;
    for (let step = 1; step <= MAX_BOARD_HEIGHT_CHANGES; step += 1) {
      const next = acceptBoardHeight(sizing, sizing.height + 100 * step);
      expect(next).not.toBeNull();
      if (next) sizing = next;
    }
    expect(acceptBoardHeight(sizing, sizing.height + 5000)).toBeNull();
  });
});

describe('holding a board header in view', () => {
  const tabWidth = 120;
  const origin = { left: 48, top: 98 };

  it('reaches 36 above the frame at 100% and does not shrink when zoomed in', () => {
    expect(headerRestReach(1)).toBe(36);
    expect(headerRestReach(2)).toBe(36);
  });

  it('draws the header up with the zoom, and stops at three times', () => {
    expect(headerRestReach(0.5)).toBe(8 + 28 * 2);
    expect(headerRestReach(0.25)).toBe(8 + 28 * 3);
  });

  it('never shifts left of the board, and ends 12px in from the right of the view', () => {
    const held = heldHeader({
      view: { x: 0, y: 0, zoom: 1 }, viewportWidth: 800, bandTop: 62,
      origin: { left: 48, top: 84 }, boardWidth: 1280, boardHeight: 400, tabWidth,
    });
    expect(held.shiftX).toBe(0);
    expect(held.headerWidth).toBe(800 - HEADER_RIGHT_ROOM - 48);
    expect(held.headerWidth).toBe(740);
  });

  it('starts the title 24px in from the left of the view when the board is panned off screen', () => {
    const view = { x: -500, y: 0, zoom: 1 };
    const held = heldHeader({ view, viewportWidth: 800, bandTop: 62, origin, boardWidth: 1280, boardHeight: 400, tabWidth });
    expect(held.shiftX).toBe((HEADER_LEFT_ROOM - view.x) / view.zoom - origin.left);
  });

  it('keeps the tab and 96 of title however far the board is panned', () => {
    const far = heldHeader({
      view: { x: -1200, y: 0, zoom: 1 }, viewportWidth: 800, bandTop: 62,
      origin, boardWidth: 1280, boardHeight: 400, tabWidth,
    });
    expect(far.shiftX).toBe(1280 - (tabWidth + HEADER_TITLE_ROOM));
    expect(far.headerWidth).toBe(tabWidth + HEADER_TITLE_ROOM);
    // Zoomed out the header is drawn up by 2, so the floor and the cap scale with it.
    const farOut = heldHeader({
      view: { x: -2000, y: 0, zoom: 0.5 }, viewportWidth: 800, bandTop: 62,
      origin, boardWidth: 1280, boardHeight: 400, tabWidth,
    });
    expect(farOut.shiftX).toBe(1280 - (tabWidth + HEADER_TITLE_ROOM) * 2);
    expect(farOut.headerWidth).toBe(tabWidth + HEADER_TITLE_ROOM);
  });

  it('draws the full width, with no clip, on a board that fits in the view', () => {
    const held = heldHeader({
      view: { x: 0, y: 0, zoom: 1 }, viewportWidth: 800, bandTop: 62,
      origin: { left: 48, top: 84 }, boardWidth: 600, boardHeight: 400, tabWidth,
    });
    expect(held.headerWidth).toBeNull();
    expect(held.shiftX).toBe(0);
  });

  it('sticks only once the resting header is more than half a screen pixel past the band, at 100%', () => {
    const base = { view: { x: 0, y: 0, zoom: 1 }, viewportWidth: 800, origin, boardWidth: 600, boardHeight: 2000, tabWidth };
    // Rest top = 98 - 36 = 62, exactly the band.
    const atBand = heldHeader({ ...base, bandTop: 62 });
    expect(atBand.stuck).toBe(false);
    expect(atBand.shiftY).toBe(0);
    const withinSlop = heldHeader({ ...base, bandTop: 62.4 });
    expect(withinSlop.stuck).toBe(false);
    expect(withinSlop.shiftY).toBe(0);
    const past = heldHeader({ ...base, bandTop: 63 });
    expect(past.stuck).toBe(true);
    expect(past.shiftY).toBeGreaterThan(0);
    expect(origin.top - 36 + past.shiftY).toBe(63);
  });

  it('sticks the same way zoomed out, where the rest reach (64) differs from the stuck height (72)', () => {
    const zoomedOrigin = { left: 48, top: 188 };
    const base = { view: { x: 0, y: 0, zoom: 0.5 }, viewportWidth: 800, origin: zoomedOrigin, boardWidth: 600, boardHeight: 2000, tabWidth };
    // bandTop 62 on screen is 124 on the canvas, and the rest top is 188 - 64 = 124.
    const atBand = heldHeader({ ...base, bandTop: 62 });
    expect(atBand.stuck).toBe(false);
    expect(atBand.shiftY).toBe(0);
    expect(heldHeader({ ...base, bandTop: 62.4 }).stuck).toBe(false);
    const past = heldHeader({ ...base, bandTop: 63 });
    expect(past.stuck).toBe(true);
    expect(past.shiftY).toBeGreaterThan(0);
    // The strip is 36 * 2 tall, so its top on screen is on the band.
    expect((zoomedOrigin.top - 36 * 2 + past.shiftY) * 0.5).toBe(63);
  });

  it('stops with the strip bottom on the frame bottom, not a header above it', () => {
    const boardHeight = 500;
    const held = heldHeader({
      view: { x: 0, y: -5000, zoom: 1 }, viewportWidth: 800, bandTop: 62,
      origin, boardWidth: 600, boardHeight, tabWidth,
    });
    expect(held.shiftY).toBe(boardHeight);
    expect(origin.top + held.shiftY).toBe(origin.top + boardHeight);
  });

  it('never sticks above its rest on a board shorter than a header', () => {
    const held = heldHeader({
      view: { x: 0, y: -5000, zoom: 1 }, viewportWidth: 800, bandTop: 62,
      origin, boardWidth: 600, boardHeight: 20, tabWidth,
    });
    expect(held.shiftY).toBeGreaterThanOrEqual(0);
    expect(held.shiftY).toBeLessThanOrEqual(20);
  });
});
