/**
 * dnd-kit's screen-reader text resolves when it is read, not when the module loads.
 *
 * `DND_ACCESSIBILITY` and `SORTABLE_ATTRIBUTES` are module constants (so dnd-kit's
 * memoization on object identity holds), and the session's catalog loads after the
 * module does. Text resolved at import would stay English in every language for
 * good, which a screen-reader user hears and no English test sees. The module is
 * imported first, under English, and the pseudo language (`helpers/pseudo-locale.ts`)
 * is activated after: every read below must carry the marker.
 *
 * Red-green: resolve any of these into a constant at module scope (or make
 * `roleDescription` a plain string) and its case below reads unmarked English.
 */
import { afterEach, describe, expect, it } from 'vitest';
import type { Over } from '@dnd-kit/core';
import { DND_ACCESSIBILITY, SORTABLE_ATTRIBUTES } from '../../src/renderer/utils/dnd-accessibility';
import { PSEUDO_MARKER, activatePseudoLocale, restoreEnglishLocale } from './helpers/pseudo-locale';

afterEach(() => {
  restoreEnglishLocale();
});

function overItem(index: number, total: number): Over {
  return {
    id: 'item',
    rect: { width: 0, height: 0, top: 0, left: 0, bottom: 0, right: 0 },
    disabled: false,
    data: { current: { sortable: { index, items: new Array<string>(total).fill('x') } } },
  };
}

describe('dnd-kit announcements and attributes', () => {
  it('read English while the session is English', () => {
    expect(DND_ACCESSIBILITY.announcements.onDragStart()).toBe('Picked up draggable item.');
    expect(SORTABLE_ATTRIBUTES.roleDescription).toBe('sortable');
  });

  it('are in the UI language once the catalog loads after the import', async () => {
    await activatePseudoLocale();

    const { announcements } = DND_ACCESSIBILITY;
    expect(announcements.onDragStart()).toBe(`${PSEUDO_MARKER}Picked up draggable item.`);
    expect(announcements.onDragCancel()).toBe(`${PSEUDO_MARKER}Dragging was cancelled. Draggable item was dropped.`);
    expect(announcements.onDragOver({ over: null })).toBe(`${PSEUDO_MARKER}Draggable item is no longer over a drop area.`);
    expect(announcements.onDragOver({ over: overItem(1, 4) })).toBe(`${PSEUDO_MARKER}Draggable item was moved to position 2 of 4.`);
    expect(announcements.onDragEnd({ over: overItem(2, 4) })).toBe(`${PSEUDO_MARKER}Draggable item was dropped at position 3 of 4.`);
    expect(announcements.onDragEnd({ over: null })).toBe(`${PSEUDO_MARKER}Draggable item was dropped.`);
    expect(DND_ACCESSIBILITY.screenReaderInstructions.draggable.startsWith(`${PSEUDO_MARKER}To pick up a draggable item`)).toBe(true);
    expect(SORTABLE_ATTRIBUTES.roleDescription).toBe(`${PSEUDO_MARKER}sortable`);
  });
});
