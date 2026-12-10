/**
 * Where a mark's note field goes (#1370). What a user loses if this goes: a
 * field over the very thing it is about, off the edge of the view, or under
 * the message field.
 */
import { describe, expect, it } from 'vitest';
import { placeNoteField, type PlaceBox } from '../../src/renderer/components/artifacts/view/mark-note-place';

const VIEW = { width: 900, height: 600 };
const FIELD = { width: 280, height: 60 };
const CLEAR = { top: 56, bottom: 72 };

function overlaps(spot: { x: number; y: number }, box: PlaceBox): boolean {
  return spot.x < box.x + box.width && box.x < spot.x + FIELD.width && spot.y < box.y + box.height && box.y < spot.y + FIELD.height;
}

describe('placeNoteField', () => {
  it('goes right of the mark, and left of one at the right edge', () => {
    const left = { x: 100, y: 200, width: 80, height: 30 };
    expect(placeNoteField(left, FIELD, VIEW, CLEAR).x).toBeGreaterThanOrEqual(180);
    const right = { x: 780, y: 200, width: 80, height: 30 };
    expect(placeNoteField(right, FIELD, VIEW, CLEAR).x + FIELD.width).toBeLessThanOrEqual(780);
  });

  it('goes under a mark as wide as the view, and over one too low for that', () => {
    const wide = { x: 0, y: 100, width: 900, height: 40 };
    expect(placeNoteField(wide, FIELD, VIEW, CLEAR).y).toBeGreaterThanOrEqual(140);
    const low = { x: 0, y: 460, width: 900, height: 60 };
    expect(placeNoteField(low, FIELD, VIEW, CLEAR).y + FIELD.height).toBeLessThanOrEqual(460);
  });

  it('keeps off another mark when a side is free', () => {
    const mark = { x: 400, y: 200, width: 60, height: 30 };
    const other = { x: 500, y: 190, width: 100, height: 60 };
    expect(overlaps(placeNoteField(mark, FIELD, VIEW, CLEAR, [other]), other)).toBe(false);
  });

  it('stays in the view and clear of the floating controls, wherever the mark is', () => {
    for (const mark of [
      { x: 0, y: 0, width: 900, height: 600 },
      { x: -200, y: -100, width: 50, height: 50 },
      { x: 1200, y: 900, width: 50, height: 50 },
    ]) {
      const spot = placeNoteField(mark, FIELD, VIEW, CLEAR);
      expect(spot.x).toBeGreaterThanOrEqual(0);
      expect(spot.x + FIELD.width).toBeLessThanOrEqual(VIEW.width);
      expect(spot.y).toBeGreaterThanOrEqual(CLEAR.top);
      expect(spot.y + FIELD.height).toBeLessThanOrEqual(VIEW.height - CLEAR.bottom);
    }
  });
});
