import { describe, expect, it } from 'vitest';
import { badgeBoxes, shapeBoxes } from '../../src/shared/artifacts/artifact-marks';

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

  it('every picked element gets a badge, then every shape', () => {
    const boxes = badgeBoxes({
      rects: [{ x: 10, y: 10, width: 80, height: 20 }, { x: 10, y: 110, width: 80, height: 20 }],
      strokes: [[{ x: 150, y: 60 }, { x: 190, y: 80 }], [{ x: 150, y: 300 }, { x: 190, y: 320 }]],
    });
    expect(boxes.map((box) => ({ x: box.x, y: box.y }))).toEqual([{ x: 10, y: 10 }, { x: 10, y: 110 }, { x: 150, y: 60 }, { x: 150, y: 300 }]);
  });
});
