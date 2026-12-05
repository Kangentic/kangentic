import { useEffect, useRef, type RefObject } from 'react';

/**
 * Closes a portaled menu on a press outside it and on Escape, while it is open.
 *
 * The outside press checks BOTH refs: the menu is portaled out of the trigger's
 * subtree (`.claude/rules/popover-escapes-clipping.md`), so a press inside it
 * would otherwise read as outside. Escape is a capture-phase listener that stops
 * the key, so the page or dialog under the menu stays open, and focus goes back
 * to the trigger (the open-menu shape in `.claude/rules/keybindings-registry.md`).
 */
export function usePortaledMenuDismiss(
  open: boolean,
  onClose: () => void,
  triggerRef: RefObject<HTMLElement | null>,
  menuRef: RefObject<HTMLElement | null>,
): void {
  // The latest close, so a caller need not keep it stable to keep the listeners.
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  useEffect(() => {
    if (!open) return;
    const closeOnOutsidePress = (event: MouseEvent) => {
      const target = event.target as Node;
      if (triggerRef.current?.contains(target) || menuRef.current?.contains(target)) return;
      onCloseRef.current();
    };
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      event.stopPropagation();
      onCloseRef.current();
      triggerRef.current?.focus();
    };
    document.addEventListener('mousedown', closeOnOutsidePress, true);
    document.addEventListener('keydown', closeOnEscape, true);
    return () => {
      document.removeEventListener('mousedown', closeOnOutsidePress, true);
      document.removeEventListener('keydown', closeOnEscape, true);
    };
  }, [open, triggerRef, menuRef]);
}
