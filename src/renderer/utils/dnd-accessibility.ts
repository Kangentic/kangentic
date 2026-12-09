/**
 * What a screen reader hears from dnd-kit, in the session's language.
 *
 * dnd-kit's own defaults are English, and they name a dragged item by its sortable id, which here
 * is a database id. These keep its wording and say the item's place in the list instead.
 *
 * Both are module constants, as `dnd-sensor-options.ts` says why. Their text resolves when dnd-kit
 * reads it, which is after the session's catalog has loaded.
 *
 * `tests/unit/dnd-sensor-options.test.ts` fails a `<DndContext>` or a `useSortable` without them.
 */
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import type { Over } from '@dnd-kit/core';

/** The place in its list of the item under the drag, or null where the target is not in a list. */
function listPlace(over: Over): { position: number; total: number } | null {
  const sortable: unknown = over.data.current?.sortable;
  if (typeof sortable !== 'object' || sortable === null) return null;
  const { index, items } = sortable as { index?: unknown; items?: unknown };
  if (typeof index !== 'number' || index < 0 || !Array.isArray(items)) return null;
  return { position: index + 1, total: items.length };
}

function movedText(over: Over | null): string {
  if (!over) return i18n._(msg`Draggable item is no longer over a drop area.`);
  const place = listPlace(over);
  if (!place) return i18n._(msg`Draggable item was moved over a drop area.`);
  const { position, total } = place;
  return i18n._(msg`Draggable item was moved to position ${{ position }} of ${{ total }}.`);
}

function droppedText(over: Over | null): string {
  const place = over ? listPlace(over) : null;
  if (!place) return i18n._(msg`Draggable item was dropped.`);
  const { position, total } = place;
  return i18n._(msg`Draggable item was dropped at position ${{ position }} of ${{ total }}.`);
}

/** A `<DndContext>`'s `accessibility`. */
export const DND_ACCESSIBILITY = {
  announcements: {
    onDragStart: () => i18n._(msg`Picked up draggable item.`),
    onDragOver: ({ over }: { over: Over | null }) => movedText(over),
    onDragEnd: ({ over }: { over: Over | null }) => droppedText(over),
    onDragCancel: () => i18n._(msg`Dragging was cancelled. Draggable item was dropped.`),
  },
  get screenReaderInstructions() {
    return {
      draggable: i18n._(
        msg`To pick up a draggable item, press the space bar. While dragging, use the arrow keys to move the item. Press space again to drop the item in its new position, or press escape to cancel.`,
      ),
    };
  },
};

/** A `useSortable`'s `attributes`: what a screen reader calls the thing it landed on. */
export const SORTABLE_ATTRIBUTES = {
  get roleDescription() {
    return i18n._(msg({ message: 'sortable', context: 'screen reader: an item that can be dragged into a new order' }));
  },
};
