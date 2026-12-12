/**
 * Where a mark's note field sits on the canvas (#1370): beside the mark, never
 * over it, clear of the view's floating controls. Pure, so the unit tier runs it.
 */

export interface PlaceBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Between a mark and its field. */
const GAP = 14;
/** The least room to the view's side edges. */
const EDGE = 8;

function overlaps(left: PlaceBox, right: PlaceBox): boolean {
  return left.x < right.x + right.width && right.x < left.x + left.width
    && left.y < right.y + right.height && right.y < left.y + left.height;
}

/**
 * Right of the mark, else left, below, or above: the first that fits and
 * covers no other mark, then the first that fits. A mark that fills the view
 * leaves no side, so the field goes inside its right edge.
 */
export function placeNoteField(
  mark: PlaceBox,
  field: { width: number; height: number },
  view: { width: number; height: number },
  clear: { top: number; bottom: number },
  otherMarks: readonly PlaceBox[] = [],
): { x: number; y: number } {
  const maxX = Math.max(EDGE, view.width - field.width - EDGE);
  const maxY = Math.max(clear.top, view.height - clear.bottom - field.height);
  const clampX = (x: number) => Math.min(Math.max(x, EDGE), maxX);
  const clampY = (y: number) => Math.min(Math.max(y, clear.top), maxY);
  const spots = [
    { x: mark.x + mark.width + GAP, y: clampY(mark.y) },
    { x: mark.x - field.width - GAP, y: clampY(mark.y) },
    { x: clampX(mark.x), y: mark.y + mark.height + GAP },
    { x: clampX(mark.x), y: mark.y - field.height - GAP },
  ];
  const fitting = spots.filter((spot) => spot.x >= EDGE && spot.x <= maxX && spot.y >= clear.top && spot.y <= maxY
    && !overlaps({ ...spot, ...field }, mark));
  const free = fitting.find((spot) => !otherMarks.some((other) => overlaps({ ...spot, ...field }, other)));
  return free ?? fitting[0] ?? { x: clampX(mark.x + mark.width - field.width - GAP), y: clampY(mark.y + GAP) };
}
