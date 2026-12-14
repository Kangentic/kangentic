import { useSessionStore } from '../stores/session-store';
import { isAppPageShowing } from '../hooks/useCrossProjectPage';
import { boardWindowManager } from '../window-manager/store/window-store';
import { isWindowDormant, type ManagedWindow } from '../window-manager/store/types';
import { isAnyOverlayOpen } from './overlay-gate';
import { focusIsInTypingSurface, isArrivingTerminalVisible } from './terminal-arrival-focus';

/** The board window in front: the focused one, else the highest. Null with none open. */
function topBoardWindow(): ManagedWindow | null {
  const { windows, focusedWindowId } = boardWindowManager.store.getState();
  const shown = Object.values(windows).filter((managed) => !isWindowDormant(managed));
  const focused = shown.find((managed) => managed.id === focusedWindowId);
  if (focused) return focused;
  return shown.reduce<ManagedWindow | null>(
    (highest, managed) => (highest === null || managed.zIndex > highest.zIndex ? managed : highest),
    null,
  );
}

/**
 * Put the keyboard in the terminal the board shows once a page that covered it
 * is gone: the front task window's, or the bottom panel's with no window open.
 *
 * Nothing else asks. A terminal that arrived under the page was refused focus as
 * hidden, and an arrival asks once. One still on its way decides for itself, so
 * a missing terminal is left alone.
 *
 * A frame later, so the page and any window the same gesture opened have
 * rendered. The frame is not cancelled by the caller's effect re-running.
 */
export function focusTopBoardTerminal(): void {
  requestAnimationFrame(() => {
    if (focusIsInTypingSurface() || isAnyOverlayOpen() || isAppPageShowing()) return;
    if (useSessionStore.getState().commandBarVisible) return;
    const topWindow = topBoardWindow();
    const host = topWindow ? `[data-testid="window-frame-${topWindow.id}"]` : '[data-testid="terminal-panel-container"]';
    const textarea = document.querySelector<HTMLElement>(`${host} .xterm-helper-textarea`);
    const terminal = textarea?.closest<HTMLElement>('.xterm');
    if (!textarea || !terminal || !isArrivingTerminalVisible(terminal)) return;
    // arrival-focus-ok: the user closed the page to get back to this terminal. It is not arriving.
    textarea.focus();
  });
}
