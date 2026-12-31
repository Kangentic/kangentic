import { useRef } from 'react';
import type { MouseEvent as ReactMouseEvent } from 'react';

/** A point in the window's own coordinates, as a pointer event reports it. */
interface ViewportPoint {
  x: number;
  y: number;
}

/**
 * The ids of the toasts whose card is drawn at a point.
 *
 * Read from the cards' rects, because most cards are click-through
 * (`pointer-events: none`), so no event on the page ever names them.
 */
export function toastIdsAtPoint(point: ViewportPoint, root: ParentNode = document): string[] {
  const ids: string[] = [];
  for (const card of root.querySelectorAll<HTMLElement>('[data-toast-id]')) {
    const box = card.getBoundingClientRect();
    if (point.x >= box.left && point.x <= box.right && point.y >= box.top && point.y <= box.bottom) {
      ids.push(card.dataset.toastId ?? '');
    }
  }
  return ids;
}

/**
 * Whether a mouse or pointer event landed on a toast. The card lets the press
 * through so that a dialog's Save or Cancel under it still works, so over empty
 * space the event's target is whatever is behind the toast. A window or card that
 * closes on a click outside asks this first, or a near miss on a toast's X closes
 * it. A menu does not ask: it closes on any press outside it, a toast included.
 */
export function isPressOnToast(event: { clientX: number; clientY: number }): boolean {
  return toastIdsAtPoint({ x: event.clientX, y: event.clientY }).length > 0;
}

/**
 * The mouse handlers of an overlay's backdrop: `onPress` runs for a click that
 * went down and came up on the backdrop itself, so a text selection dragged out
 * of the dialog closes nothing. A press on a toast is not one, and it leaves
 * focus in the field the user is typing in.
 */
export function useBackdropPress(onPress: () => void): {
  onMouseDown: (event: ReactMouseEvent<HTMLElement>) => void;
  onMouseUp: (event: ReactMouseEvent<HTMLElement>) => void;
} {
  const armedRef = useRef(false);
  return {
    onMouseDown: (event) => {
      const onBackdrop = event.target === event.currentTarget;
      const onToast = onBackdrop && isPressOnToast(event);
      if (onToast) event.preventDefault();
      armedRef.current = onBackdrop && !onToast;
    },
    onMouseUp: (event) => {
      const armed = armedRef.current;
      armedRef.current = false;
      if (armed && event.target === event.currentTarget) onPress();
    },
  };
}
