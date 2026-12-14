/**
 * The Artifacts overview's arithmetic (#1370 [67]): Fit view shows every card
 * at the largest size that fits and stops while names are readable, and a pan
 * stops at the cards' edges.
 *
 * What a user loses if this goes: a last row cut off at the bottom, cards too
 * small to read, or cards that can be dragged out of sight.
 */
import { describe, expect, it } from 'vitest';
import {
  CARD_GAP,
  CARD_WIDTH,
  MIN_OVERVIEW_FIT_ZOOM,
  OVERVIEW_EDGE,
  ZOOM_CONTROL_ROOM,
  fitLayout,
  fullSizeLayout,
  heldOverview,
  roomUnder,
  shiftIntoView,
} from '../../src/renderer/components/artifacts/view/overview-layout';
import { wheelPan, wheelZoom } from '../../src/shared/artifacts/view-zoom';

const CARD_HEIGHT = 170;
const shownHeight = (count: number, columns: number, zoom: number) => {
  const rows = Math.ceil(count / columns);
  return (rows * CARD_HEIGHT + (rows - 1) * CARD_GAP) * zoom;
};

describe('fitLayout', () => {
  it('keeps a few cards at 100%, stretched to fill the width', () => {
    const view = { width: 1448, height: 780 };
    expect(fitLayout(view, 3, CARD_HEIGHT)).toEqual(fullSizeLayout(view.width));
    expect(fullSizeLayout(view.width)).toEqual({ columns: 5, width: 1448 - OVERVIEW_EDGE * 2, zoom: 1 });
  });

  it('adds columns until every card shows, 22 of them at six across and 95%', () => {
    const fitted = fitLayout({ width: 1448, height: 780 }, 22, CARD_HEIGHT);
    expect(fitted.columns).toBe(6);
    expect(Math.round(fitted.zoom * 100)).toBe(95);
    // The cards fill the width, with the edge's 12px on each side.
    expect(fitted.width * fitted.zoom).toBeCloseTo(1448 - OVERVIEW_EDGE * 2);
  });

  it('shows every card whenever it stays over its floor, and stops there', () => {
    for (let count = 1; count <= 80; count += 1) {
      for (const view of [{ width: 700, height: 500 }, { width: 1448, height: 780 }, { width: 2400, height: 1200 }]) {
        const fitted = fitLayout(view, count, CARD_HEIGHT);
        expect(fitted.zoom).toBeGreaterThanOrEqual(MIN_OVERVIEW_FIT_ZOOM);
        const fits = shownHeight(count, fitted.columns, fitted.zoom) <= view.height - OVERVIEW_EDGE - roomUnder(count, fitted.columns);
        const oneMore = fitted.columns + 1;
        const nextZoom = (view.width - OVERVIEW_EDGE * 2) / (oneMore * CARD_WIDTH + (oneMore - 1) * CARD_GAP);
        // What does not fit is only what one more column would have shrunk past the floor.
        expect(fits || nextZoom < MIN_OVERVIEW_FIT_ZOOM).toBe(true);
      }
    }
  });

  it('holds one column in a view narrower than a card', () => {
    expect(fitLayout({ width: 200, height: 400 }, 1, CARD_HEIGHT)).toEqual({ columns: 1, width: 176, zoom: 1 });
  });

  it('clears the zoom control only when a card stands in its corner', () => {
    expect(roomUnder(12, 6)).toBe(ZOOM_CONTROL_ROOM);
    expect(roomUnder(11, 6)).toBe(OVERVIEW_EDGE);
  });
});

describe('heldOverview', () => {
  const view = { width: 1000, height: 600 };

  it('holds cards that fit still, at the top and centered across', () => {
    expect(heldOverview({ x: -400, y: 300, zoom: 0.5 }, { width: 976, height: 500 }, view, OVERVIEW_EDGE))
      .toEqual({ x: 256, y: OVERVIEW_EDGE, zoom: 0.5 });
  });

  it('stops larger ones at their own edges', () => {
    const cards = { width: 976, height: 900 };
    const place = (x: number, y: number) => heldOverview({ x, y, zoom: 2 }, cards, view, ZOOM_CONTROL_ROOM);
    expect(place(500, 500)).toEqual({ x: OVERVIEW_EDGE, y: OVERVIEW_EDGE, zoom: 2 });
    expect(place(-9000, -9000)).toEqual({ x: 1000 - OVERVIEW_EDGE - 1952, y: 600 - ZOOM_CONTROL_ROOM - 1800, zoom: 2 });
    expect(place(-100, -50)).toEqual({ x: -100, y: -50, zoom: 2 });
  });
});

describe('shiftIntoView', () => {
  it('moves only as far as it must, and shows the start of what is too big', () => {
    expect(shiftIntoView(20, 100, 12, 500)).toBe(0);
    expect(shiftIntoView(-30, 50, 12, 500)).toBe(42);
    expect(shiftIntoView(450, 530, 12, 500)).toBe(-30);
    expect(shiftIntoView(100, 900, 12, 500)).toBe(-88);
  });
});

describe('the wheel', () => {
  it('pans sideways with Shift, counts a line as 16 pixels, and zooms in on a turn away', () => {
    expect(wheelPan({ deltaMode: 0, deltaX: 0, deltaY: 100, shiftKey: true }, 600)).toEqual({ x: 100, y: 0 });
    expect(wheelPan({ deltaMode: 1, deltaX: 0, deltaY: 3, shiftKey: false }, 600)).toEqual({ x: 0, y: 48 });
    expect(wheelPan({ deltaMode: 2, deltaX: 0, deltaY: 1, shiftKey: false }, 600)).toEqual({ x: 0, y: 600 });
    expect(wheelZoom({ deltaMode: 0, deltaY: -100 }, 600)).toBeGreaterThan(1);
    expect(wheelZoom({ deltaMode: 0, deltaY: 100 }, 600)).toBeLessThan(1);
  });
});
