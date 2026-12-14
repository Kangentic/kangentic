/**
 * Where an "Open in new window" button puts its window
 * (src/main/pop-out/placement.ts). What a user loses if this goes wrong: the
 * window opens over the one they are working in, on a display that is no
 * longer plugged in, or larger than the screen it landed on.
 */
import { describe, it, expect } from 'vitest';
import { choosePopOutPlacement } from '../../src/main/pop-out/placement';
import type { PlacementDisplay, PlacementRect } from '../../src/main/pop-out/placement';

const LEFT: PlacementDisplay = {
  bounds: { x: 0, y: 0, width: 1920, height: 1080 },
  workArea: { x: 0, y: 0, width: 1920, height: 1040 },
};
const MIDDLE: PlacementDisplay = {
  bounds: { x: 1920, y: 0, width: 2560, height: 1440 },
  workArea: { x: 1920, y: 0, width: 2560, height: 1400 },
};
const RIGHT: PlacementDisplay = {
  bounds: { x: 4480, y: 0, width: 1920, height: 1080 },
  workArea: { x: 4480, y: 0, width: 1920, height: 1040 },
};
/** A laptop panel smaller than the kinds' default sizes. */
const SMALL: PlacementDisplay = {
  bounds: { x: 1920, y: 0, width: 1024, height: 600 },
  workArea: { x: 1920, y: 0, width: 1024, height: 560 },
};

const ON_LEFT: PlacementRect = { x: 100, y: 100, width: 1400, height: 900 };
const ON_MIDDLE: PlacementRect = { x: 2200, y: 200, width: 1100, height: 800 };
const DEFAULT_SIZE = { width: 1100, height: 800 };
const MIN_SIZE = { width: 640, height: 480 };

function place(overrides: Partial<Parameters<typeof choosePopOutPlacement>[0]>) {
  const placement = choosePopOutPlacement({
    displays: [LEFT, MIDDLE],
    openerBounds: ON_LEFT,
    savedBounds: null,
    defaultSize: DEFAULT_SIZE,
    minSize: MIN_SIZE,
    ...overrides,
  });
  if (!placement) throw new Error('No placement was chosen');
  return placement;
}

function isInside(rect: PlacementRect, area: PlacementRect): boolean {
  return rect.x >= area.x && rect.y >= area.y
    && rect.x + rect.width <= area.x + area.width
    && rect.y + rect.height <= area.y + area.height;
}

describe('choosePopOutPlacement', () => {
  it('uses the only display when there is one', () => {
    const placement = place({ displays: [LEFT] });

    expect(placement.workArea).toEqual(LEFT.workArea);
    expect(isInside(placement.normalBounds, LEFT.workArea)).toBe(true);
    expect(placement.normalBounds).toMatchObject(DEFAULT_SIZE);
  });

  it('with two displays picks the one the opener is not on, from either side', () => {
    expect(place({ openerBounds: ON_LEFT }).workArea).toEqual(MIDDLE.workArea);
    // The click came from a detached window on the second display.
    expect(place({ openerBounds: ON_MIDDLE }).workArea).toEqual(LEFT.workArea);
  });

  it('counts an opener that straddles two displays as on the one holding most of it', () => {
    const mostlyOnMiddle: PlacementRect = { x: 1700, y: 100, width: 1400, height: 900 };

    expect(place({ openerBounds: mostlyOnMiddle }).workArea).toEqual(LEFT.workArea);
  });

  it('with three displays goes back to the display the kind was last left on, when that is not the opener\'s', () => {
    const savedOnRight: PlacementRect = { x: 4600, y: 100, width: 1000, height: 700 };

    const placement = place({ displays: [LEFT, MIDDLE, RIGHT], savedBounds: savedOnRight });

    expect(placement.workArea).toEqual(RIGHT.workArea);
    expect(placement.normalBounds).toEqual(savedOnRight);
  });

  it('with three displays picks the nearest other one when the kind was last left on the opener\'s, or nowhere', () => {
    const savedOnLeft: PlacementRect = { x: 300, y: 100, width: 1000, height: 700 };

    expect(place({ displays: [LEFT, RIGHT, MIDDLE], savedBounds: savedOnLeft }).workArea).toEqual(MIDDLE.workArea);
    expect(place({ displays: [LEFT, RIGHT, MIDDLE] }).workArea).toEqual(MIDDLE.workArea);
    // From the far right, the middle display is still the nearest other.
    const onRight: PlacementRect = { x: 4600, y: 100, width: 1000, height: 700 };
    expect(place({ displays: [LEFT, MIDDLE, RIGHT], openerBounds: onRight }).workArea).toEqual(MIDDLE.workArea);
  });

  it('keeps the saved size and centers it when the saved bounds are on the opener\'s display', () => {
    const savedOnLeft: PlacementRect = { x: 300, y: 100, width: 1000, height: 700 };

    const placement = place({ savedBounds: savedOnLeft });

    expect(placement.workArea).toEqual(MIDDLE.workArea);
    expect(placement.normalBounds).toEqual({ x: 1920 + (2560 - 1000) / 2, y: (1400 - 700) / 2, width: 1000, height: 700 });
  });

  it('places by size alone when the saved bounds are on a display that is gone', () => {
    const savedOnUnplugged: PlacementRect = { x: 9000, y: 100, width: 1000, height: 700 };

    const placement = place({ savedBounds: savedOnUnplugged });

    expect(placement.workArea).toEqual(MIDDLE.workArea);
    expect(isInside(placement.normalBounds, MIDDLE.workArea)).toBe(true);
    expect(placement.normalBounds).toMatchObject({ width: 1000, height: 700 });
  });

  it('shrinks a window to the work area of a smaller target display', () => {
    const placement = place({ displays: [LEFT, SMALL], defaultSize: { width: 1280, height: 820 } });

    expect(placement.normalBounds).toEqual({ ...SMALL.workArea });
  });

  it('moves saved bounds that hang off the target display back inside it', () => {
    const hangingOffMiddle: PlacementRect = { x: 4000, y: 900, width: 1000, height: 700 };

    const placement = place({ savedBounds: hangingOffMiddle });

    expect(placement.workArea).toEqual(MIDDLE.workArea);
    expect(isInside(placement.normalBounds, MIDDLE.workArea)).toBe(true);
    expect(placement.normalBounds).toMatchObject({ width: 1000, height: 700 });
  });

  it('never opens smaller than the kind\'s minimum where the display has the room', () => {
    const savedTiny: PlacementRect = { x: 300, y: 100, width: 330, height: 250 };

    expect(place({ savedBounds: savedTiny }).normalBounds).toMatchObject(MIN_SIZE);
  });

  it('opens on the nearest display when the opener is on none of them', () => {
    const offEveryDisplay: PlacementRect = { x: -5000, y: 100, width: 1000, height: 700 };

    // Nearest to the opener is LEFT, so the window goes to the other one.
    expect(place({ openerBounds: offEveryDisplay }).workArea).toEqual(MIDDLE.workArea);
  });

  it('has no placement to give when there is no display', () => {
    expect(choosePopOutPlacement({
      displays: [],
      openerBounds: ON_LEFT,
      savedBounds: null,
      defaultSize: DEFAULT_SIZE,
      minSize: MIN_SIZE,
    })).toBeNull();
  });
});
