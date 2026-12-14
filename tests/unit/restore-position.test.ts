/**
 * Where a card dragged out of Done lands in a column (`restorePosition`, called
 * by the restore branch of `useBoardDragDrop`).
 *
 * What a user loses without it: in a column with an agent limit the card is
 * drawn in run order, which is not position order, so the slot they dropped on
 * and the place the card is stored at differ. The card then comes back a few
 * places away from where the gap was.
 */
import { describe, it, expect } from 'vitest';
import type { Task } from '../../src/shared/types';
import { restorePosition } from '../../src/renderer/utils/board-drop-preview';

function laneOf(...ids: string[]): Task[] {
  // Raw positions have gaps (archiving leaves them), so no card sits at its index.
  return ids.map((id, index) => ({ id, position: index * 4 }) as unknown as Task);
}

describe('restorePosition', () => {
  it('uses the drop slot as the index in a column with no limit', () => {
    const lane = laneOf('first', 'second', 'third');
    expect(restorePosition(lane, 'restored', { slot: 0, anchor: null })).toBe(0);
    expect(restorePosition(lane, 'restored', { slot: 2, anchor: null })).toBe(2);
    expect(restorePosition(lane, 'restored', { slot: 3, anchor: null })).toBe(3);
  });

  // The lane is stored a, b, c but drawn c (holding a slot), a, b. Slot 0 is the
  // top of the drawn column; the anchor says the card was dropped before b.
  describe('in a limited column, follows the anchor and not the drawn slot', () => {
    const lane = laneOf('a', 'b', 'c');

    it('before a card', () => {
      expect(restorePosition(lane, 'restored', { slot: 0, anchor: { kind: 'before', taskId: 'b' } })).toBe(1);
    });

    it('after a card', () => {
      expect(restorePosition(lane, 'restored', { slot: 0, anchor: { kind: 'after', taskId: 'a' } })).toBe(1);
    });

    it('at the end of the column', () => {
      expect(restorePosition(lane, 'restored', { slot: 0, anchor: { kind: 'end' } })).toBe(3);
    });

    it('at the end when the anchor card has left the column', () => {
      expect(restorePosition(lane, 'restored', { slot: 0, anchor: { kind: 'before', taskId: 'gone' } })).toBe(3);
    });
  });
});
