/**
 * Whether the focus move happening right now came from Tab or Shift+Tab.
 *
 * A Tooltip opens on focus only for this move: the user stepping to the next control. Chromium's
 * `:focus-visible` is not the same test. It also matches a script's focus after ANY key, so a
 * confirm dialog that a key opened, which moves focus to its close button on mount, popped that
 * button's tip, and the next Escape closed the tip instead of the dialog. Arrowing through a menu,
 * a listbox or a radio group matches it as well, and in those widgets Escape belongs to the widget,
 * so a tip on every option would take the key each time.
 *
 * The flag is set by a capture-phase keydown on `window`, which runs before the key's default
 * action moves focus, and cleared one task later, so it covers the focus that Tab moves and the
 * one a focus trap moves for it while handling the same key, and nothing after.
 */

import { sharedModuleState } from '../stores/hmr-store-pin';

// Shared by every evaluation of this module (HMR Pattern A). Each new one puts its own listeners in
// place of the last, and they all set the one flag.
// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
const hotData: Record<string, unknown> | undefined = import.meta.hot?.data;
const tabFocusState = sharedModuleState(hotData, 'tabFocus', () => ({
  tabKeyDownPending: false,
  /** Takes the installed listeners off, or null while none are on. */
  removeListeners: null as (() => void) | null,
}));

function handleKeyDown(event: KeyboardEvent): void {
  if (event.key !== 'Tab') {
    tabFocusState.tabKeyDownPending = false;
    return;
  }
  tabFocusState.tabKeyDownPending = true;
  window.setTimeout(() => {
    tabFocusState.tabKeyDownPending = false;
  }, 0);
}

function handlePointerDown(): void {
  tabFocusState.tabKeyDownPending = false;
}

/** Start watching for Tab. Idempotent; the first Tooltip to mount calls it. */
export function installTabFocusTracker(): void {
  if (tabFocusState.removeListeners !== null || typeof window === 'undefined') return;
  window.addEventListener('keydown', handleKeyDown, true);
  window.addEventListener('pointerdown', handlePointerDown, true);
  tabFocusState.removeListeners = () => {
    window.removeEventListener('keydown', handleKeyDown, true);
    window.removeEventListener('pointerdown', handlePointerDown, true);
  };
}

/** True while handling the focus that a Tab or Shift+Tab press moved. */
export function focusCameFromTab(): boolean {
  return tabFocusState.tabKeyDownPending;
}

// Listeners an earlier evaluation left on make way for this one, so an edit to them takes effect.
if (tabFocusState.removeListeners !== null) {
  tabFocusState.removeListeners();
  tabFocusState.removeListeners = null;
  installTabFocusTracker();
}
