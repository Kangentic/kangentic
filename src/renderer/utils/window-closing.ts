/**
 * Whether this renderer's window is closing (Sentry DESKTOP-74).
 *
 * A `<webview>` removed from the DOM detaches its guest through a synchronous
 * call to main, and while the embedder window is being destroyed that call
 * answers `null` and Electron's own `disconnectedCallback` throws. Closing a
 * window destroys its guests, and a pane that reacted by unmounting (the
 * guest's `destroyed` event, main's close push) ran into exactly that. So a
 * closing window keeps every pane where it is and lets the window take them,
 * and saves nothing about them either. The pane is closing because its window
 * is, not because the user closed it.
 *
 * The main window sets it on `beforeunload` (`App`), which a close fires before
 * it destroys the guests. A pop-out sets it on each close path it has: its Close button and
 * Escape (`PopOutWindowFrame`), Hide and Stop on the last terminal in the
 * detached Command Terminal window, and `beforeunload` for a close from outside
 * (the OS, or main).
 *
 * Never cleared, since nothing cancels either window's unload. Our own
 * `beforeunload` listeners only flush, and a page in a pane whose `beforeunload`
 * refuses to leave does not hold the window open (measured on Electron 45,
 * Windows). A reload, or a window reopened on macOS, starts with a fresh module.
 */

// hmr-safe: set only in the frames before the window is gone, so an edit landing then is not a real case; a reload starts open.
const windowClosingState = { closing: false };

export function isWindowClosing(): boolean {
  return windowClosingState.closing;
}

export function markWindowClosing(): void {
  windowClosingState.closing = true;
}

/** Close this window, marking it first so nothing in it reacts to the close. */
export function closeThisWindow(): void {
  markWindowClosing();
  window.electronAPI.window.close();
}
