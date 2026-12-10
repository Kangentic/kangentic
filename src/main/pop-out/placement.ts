/**
 * Where an "Open in new window" button puts its window: on the display the
 * user is not on, when there is one. Pure module (no Electron imports), so the
 * choice is unit-testable; PopOutWindowManager supplies the displays, the
 * bounds of the window that was clicked, and the kind's saved bounds.
 *
 * Displays are matched by geometry, never by a stored display id: an id names a
 * display only until the next unplug, sleep or driver update.
 */

export interface PlacementRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface PlacementSize {
  width: number;
  height: number;
}

/** The two rectangles of a display that placement reads: all of it, and the part no taskbar or dock covers. */
export interface PlacementDisplay {
  bounds: PlacementRect;
  workArea: PlacementRect;
}

export interface PopOutPlacementInput {
  displays: readonly PlacementDisplay[];
  /** The window whose button was clicked. Its display is the one the user is on. */
  openerBounds: PlacementRect;
  /** The kind's saved bounds, or null when none are saved or restoring is off. */
  savedBounds: PlacementRect | null;
  defaultSize: PlacementSize;
  minSize: PlacementSize;
}

export interface PopOutPlacement {
  /** The bounds the window returns to when it is un-maximized. */
  normalBounds: PlacementRect;
  /** The target display's work area, for cascading a second window of the kind. */
  workArea: PlacementRect;
}

function overlapArea(first: PlacementRect, second: PlacementRect): number {
  const width = Math.min(first.x + first.width, second.x + second.width) - Math.max(first.x, second.x);
  const height = Math.min(first.y + first.height, second.y + second.height) - Math.max(first.y, second.y);
  return width > 0 && height > 0 ? width * height : 0;
}

function centerDistance(first: PlacementRect, second: PlacementRect): number {
  const horizontal = (first.x + first.width / 2) - (second.x + second.width / 2);
  const vertical = (first.y + first.height / 2) - (second.y + second.height / 2);
  return Math.hypot(horizontal, vertical);
}

/** The display holding the most of `rect`, or null when it is on none. */
function displayHolding(rect: PlacementRect, displays: readonly PlacementDisplay[]): PlacementDisplay | null {
  let best: PlacementDisplay | null = null;
  let bestArea = 0;
  for (const display of displays) {
    const area = overlapArea(rect, display.bounds);
    if (area > bestArea) {
      best = display;
      bestArea = area;
    }
  }
  return best;
}

function nearestDisplay(rect: PlacementRect, displays: readonly PlacementDisplay[]): PlacementDisplay {
  let nearest = displays[0];
  for (const display of displays) {
    if (centerDistance(rect, display.bounds) < centerDistance(rect, nearest.bounds)) nearest = display;
  }
  return nearest;
}

function fitsInside(rect: PlacementRect, area: PlacementRect): boolean {
  return rect.x >= area.x && rect.y >= area.y
    && rect.x + rect.width <= area.x + area.width
    && rect.y + rect.height <= area.y + area.height;
}

/** A length no larger than the work area, and no smaller than the minimum where the work area allows it. */
function clampLength(wanted: number, minimum: number, available: number): number {
  return Math.min(Math.max(wanted, minimum), available);
}

/**
 * The display a button's window opens on, and the bounds it has there when not
 * maximized. Null only when there is no display to place on.
 *
 * One display: that one. Two: the one the opener is not on. Three or more: the
 * display the saved bounds are on, when that is not the opener's, and otherwise
 * the other display nearest the opener's.
 *
 * The saved rectangle is kept when it sits on the chosen display and fits its
 * work area. Otherwise its size (or the kind's default) is centered there.
 */
export function choosePopOutPlacement(input: PopOutPlacementInput): PopOutPlacement | null {
  const { displays, openerBounds, savedBounds, defaultSize, minSize } = input;
  if (displays.length === 0) return null;

  const openerDisplay = displayHolding(openerBounds, displays) ?? nearestDisplay(openerBounds, displays);
  const otherDisplays = displays.filter((display) => display !== openerDisplay);
  const savedDisplay = savedBounds ? displayHolding(savedBounds, displays) : null;

  let target: PlacementDisplay;
  if (otherDisplays.length === 0) target = openerDisplay;
  else if (savedDisplay && savedDisplay !== openerDisplay) target = savedDisplay;
  else target = nearestDisplay(openerDisplay.bounds, otherDisplays);

  const workArea = target.workArea;
  if (savedBounds && savedDisplay === target && fitsInside(savedBounds, workArea)) {
    return { normalBounds: { ...savedBounds }, workArea };
  }

  const width = clampLength(savedBounds?.width ?? defaultSize.width, minSize.width, workArea.width);
  const height = clampLength(savedBounds?.height ?? defaultSize.height, minSize.height, workArea.height);
  return {
    normalBounds: {
      x: workArea.x + Math.round((workArea.width - width) / 2),
      y: workArea.y + Math.round((workArea.height - height) / 2),
      width,
      height,
    },
    workArea,
  };
}
