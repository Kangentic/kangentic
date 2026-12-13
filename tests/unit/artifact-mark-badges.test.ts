import { describe, expect, it } from 'vitest';
import { badgeBoxes, shapeBoxes } from '../../src/shared/artifacts/artifact-marks';
import { badgeSpots, strokesOnBoard, viewShowing } from '../../src/artifact-viewer/mark-math';

// Each part of a note carries its number (#1370): an element it picked, or a
// shape it drew. A user who circles two things needs a badge on each, and one
// who draws an arrow in two strokes needs one.
describe('badge boxes', () => {
  it('an arrow drawn as a line and a head is one shape', () => {
    const line = [{ x: 0, y: 50 }, { x: 100, y: 50 }];
    const head = [{ x: 90, y: 40 }, { x: 100, y: 50 }, { x: 90, y: 60 }];
    expect(shapeBoxes([line, head])).toEqual([{ x: 0, y: 40, width: 100, height: 20 }]);
  });

  it('two circles apart are two shapes, each with its own corner', () => {
    const first = [{ x: 0, y: 0 }, { x: 40, y: 0 }, { x: 40, y: 30 }, { x: 0, y: 30 }];
    const second = [{ x: 0, y: 200 }, { x: 40, y: 200 }, { x: 40, y: 230 }, { x: 0, y: 230 }];
    expect(shapeBoxes([first, second]).map((box) => ({ x: box.x, y: box.y }))).toEqual([{ x: 0, y: 0 }, { x: 0, y: 200 }]);
  });

  it('a later stroke that bridges two shapes joins them into one', () => {
    const top = [{ x: 0, y: 0 }, { x: 20, y: 0 }];
    const bottom = [{ x: 0, y: 100 }, { x: 20, y: 100 }];
    const bridge = [{ x: 10, y: 0 }, { x: 10, y: 100 }];
    expect(shapeBoxes([top, bottom, bridge])).toEqual([{ x: 0, y: 0, width: 20, height: 100 }]);
  });

  it('a join that grows a shape into a third one joins that one too', () => {
    const first = [{ x: 0, y: 0 }, { x: 10, y: 10 }];
    // Near the first shape across, too far below it, and too far left of the last stroke.
    const below = [{ x: -10, y: 35 }, { x: -5, y: 40 }];
    // Reaches only the first shape. The box they make together reaches the one below.
    const last = [{ x: 20, y: 20 }, { x: 30, y: 30 }];
    expect(shapeBoxes([first, below])).toHaveLength(2);
    expect(shapeBoxes([first, below, last])).toEqual([{ x: -10, y: 0, width: 40, height: 40 }]);
  });

  it('a line drawn in from past the board is numbered where it meets the board, not where it started', () => {
    // From the canvas left of a 500 px board, across to an element at x 25.
    const line = [{ x: -200, y: 90 }, { x: -100, y: 80 }, { x: 0, y: 70 }, { x: 25, y: 65 }];
    const parts = badgeBoxes({ strokes: strokesOnBoard([line], 500, 300) });
    expect(badgeSpots(parts, 500, 300)).toEqual([{ x: 0, y: 65 }]);
  });

  it('a line with few points is cut where it crosses the edge, not at its first point on the board', () => {
    const sparse = [{ x: -60, y: 60 }, { x: 40, y: 60 }];
    expect(badgeSpots(badgeBoxes({ strokes: strokesOnBoard([sparse], 500, 300) }), 500, 300)).toEqual([{ x: 0, y: 60 }]);
  });

  it('a shape with no point on its board keeps a badge, on the board edge nearest it', () => {
    const outside = [{ x: -120, y: 40 }, { x: -60, y: 50 }];
    expect(badgeSpots(badgeBoxes({ strokes: strokesOnBoard([outside], 500, 300) }), 500, 300)).toEqual([{ x: 0, y: 50 }]);
  });

  it('an arrow drawn short of the board is numbered on the edge above its head, not above its tail', () => {
    // Below a 500 by 300 board: a long line up and right, and a head at x 160 that stops at y 340.
    const line = [{ x: 0, y: 540 }, { x: 160, y: 340 }];
    const head = [{ x: 110, y: 370 }, { x: 160, y: 340 }, { x: 205, y: 370 }];
    expect(badgeSpots(badgeBoxes({ strokes: strokesOnBoard([line, head], 500, 300) }), 500, 300)).toEqual([{ x: 160, y: 300 }]);
  });

  it('a badge that would cover another of the same note is left out', () => {
    const parts = [{ x: 10, y: 10, width: 80, height: 20 }, { x: 14, y: 6, width: 40, height: 40 }, { x: 10, y: 60, width: 80, height: 20 }];
    expect(badgeSpots(parts, 500, 300)).toEqual([{ x: 10, y: 10 }, { x: 10, y: 60 }]);
  });

  it('every picked element gets a badge, then every shape', () => {
    const boxes = badgeBoxes({
      rects: [{ x: 10, y: 10, width: 80, height: 20 }, { x: 10, y: 110, width: 80, height: 20 }],
      strokes: [[{ x: 150, y: 60 }, { x: 190, y: 80 }], [{ x: 150, y: 300 }, { x: 190, y: 320 }]],
    });
    expect(boxes.map((box) => ({ x: box.x, y: box.y }))).toEqual([{ x: 10, y: 10 }, { x: 10, y: 110 }, { x: 150, y: 60 }, { x: 150, y: 300 }]);
  });
});

// The picture sent with notes is taken after the canvas shows every mark whole,
// so the agent sees a line drawn past a board even when the owner scrolled away.
describe('the view that shows every mark', () => {
  const insets = { top: 50, bottom: 60 };

  it('does not move when every mark already shows', () => {
    expect(viewShowing({ x: 0, y: 0, zoom: 1 }, { x: 100, y: 200, width: 300, height: 100 }, 1200, 800, insets)).toBeNull();
  });

  it('pans to a mark off screen and keeps the zoom when it fits', () => {
    const view = viewShowing({ x: 0, y: 0, zoom: 1 }, { x: 100, y: 1500, width: 300, height: 100 }, 1200, 800, insets);
    expect(view?.zoom).toBe(1);
    // The mark's center lands in the middle of the rows between the insets.
    expect((view?.y ?? 0) + 1550).toBeCloseTo((50 + 24 + 800 - 60 - 24) / 2, 0);
  });

  it('zooms out only as far as the marks need, and never in', () => {
    const wide = viewShowing({ x: 0, y: 0, zoom: 1 }, { x: -300, y: 100, width: 2300, height: 200 }, 1200, 800, insets);
    expect(wide?.zoom).toBeCloseTo((1200 - 48) / 2300, 3);
    expect(viewShowing({ x: 0, y: 0, zoom: 0.5 }, { x: 5000, y: 0, width: 10, height: 10 }, 1200, 800, insets)?.zoom).toBe(0.5);
  });

  it('a view it fitted shows the box, so asking again moves nothing', () => {
    // Fitted to the height, the rounded view leaves the box a fraction past an edge.
    for (const box of [{ x: -310.4, y: 777.7, width: 1903.3, height: 1513.9 }, { x: 12.5, y: 40.25, width: 3001.6, height: 99.3 }]) {
      const fitted = viewShowing({ x: 0, y: -5000, zoom: 2.5 }, box, 2494, 1259, insets);
      expect(fitted).not.toBeNull();
      if (fitted) expect(viewShowing(fitted, box, 2494, 1259, insets)).toBeNull();
    }
  });
});
