import { useState, useEffect, useCallback } from 'react';
import { useKeybinding } from './useKeybinding';
import { useConfigStore } from '../stores/config-store';
import { sharedModuleState } from '../stores/hmr-store-pin';

/** Whether the palette is open, for a remount to read: a hot update that
 *  remounts the caller would otherwise close it. Shared across HMR (Pattern A). */
// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
const hotData: Record<string, unknown> | undefined = import.meta.hot?.data;
const searchPaletteState = sharedModuleState(hotData, 'searchPalette', () => ({ isOpen: false }));

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

interface UseSearchPaletteOptions {
  /**
   * Handler for plain Ctrl/Cmd+F (no Shift) fired outside an editable element.
   * Return true if it was handled (e.g. the board view focusing its inline
   * search) so the global palette stays closed; return false to fall back to
   * toggling the palette. Ctrl/Cmd+Shift+F always toggles the palette.
   */
  onPlainFindKey?: () => boolean;
}

/**
 * Registers Ctrl+Shift+F / Cmd+Shift+F to toggle the global (cross-project)
 * search palette. Plain Ctrl+F / Cmd+F (when not typing in an editable element)
 * is offered to `onPlainFindKey` first: on the board view that focuses the
 * inline board search; if unclaimed it falls back to toggling the palette.
 */
export function useSearchPalette(options: UseSearchPaletteOptions = {}) {
  const { onPlainFindKey } = options;
  // Only a hot update's remount reopens it. A production remount (Try again on the root error
  // boundary) starts closed.
  const [isOpen, setIsOpen] = useState(hotData ? searchPaletteState.isOpen : false);

  useEffect(() => {
    searchPaletteState.isOpen = isOpen;
  }, [isOpen]);

  const open = useCallback(() => {
    setIsOpen(true);
    // Adoption signal; main dedups to once per day (fire-and-forget).
    window.electronAPI?.analytics?.trackFeatureUsed('quick_find');
  }, []);
  const close = useCallback(() => setIsOpen(false), []);

  // Ctrl/Cmd+Shift+F always toggles the palette. With Settings open it closes
  // Settings first, as the rail's Find item does (`openFromChrome`).
  useKeybinding('search.togglePalette', () => {
    if (useConfigStore.getState().leaveSettings() && isOpen) return;
    if (isOpen) close();
    else open();
  });

  // Plain Ctrl/Cmd+F: only when not in an editable region, so in-input "find
  // selection" muscle memory and a focused board search stay intact. The host
  // claims it first (board view focuses its inline search); if unclaimed, fall
  // back to toggling the global palette.
  useKeybinding(
    'search.plainFind',
    () => {
      if (onPlainFindKey?.()) return;
      if (isOpen) close();
      else open();
    },
    { when: (event) => !isEditableTarget(event.target) },
  );

  return { isOpen, open, close };
}
