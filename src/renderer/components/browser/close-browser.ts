import { useSessionStore } from '../../stores/session-store';

/**
 * The user's Close: discard a task's Browser pane and free its guest.
 *
 * Distinct from Hide (the Browser pill), which keeps the guest mounted behind
 * the terminal for the agent. Close is the only user path that ends the guest
 * while the agent session is live, so the two things that keep a guest alive
 * are both told:
 *
 *  1. Main retires the guest's surface handle with reason `user-closed` BEFORE
 *     the pane unmounts. The hand-off (`browser-lane-handoff.ts`) does not act
 *     on that reason, so no offscreen lane is stood up at the same URL - a lane
 *     is another renderer process, and the point of closing is to get the
 *     memory back. The agent's next call answers `surface-gone: the user
 *     closed the browser`, with the `open_pane` hint; reopening is allowed.
 *  2. The open flag is cleared WITHOUT a hold, so the pane unmounts and the
 *     guest dies with its node. The task's saved URL is untouched: the next
 *     Show opens the same page as a fresh document.
 *
 * Both the pane's own toolbar control and the task kebab's "Close browser"
 * call this, so a pane the user cannot see (hidden or parked) closes the same
 * way as one they can. A pane on its empty state has no guest and no entry in
 * `browserGuestTasks`; closing it is then just the hide without the hold.
 *
 * A task's surface may be OFFSCREEN instead of a pane at all (main's fallback
 * when no pane can mount). That has no guest id to retire and no node to
 * unmount, so both steps above are no-ops for it and main has to destroy the
 * window directly. Skipping that left a control that says Close and does
 * nothing, on the one surface the user has no other way to reach.
 */
export async function closeBrowserForTask(taskId: string, projectId?: string | null): Promise<void> {
  const webContentsId = useSessionStore.getState().browserGuestTasks.get(taskId);
  if (webContentsId !== undefined) {
    try {
      await window.electronAPI.browser.closePaneByUser(webContentsId);
    } catch {
      // report-ok: main's IPC wrap reports a handler's rejection. Main will still
      // unregister on the unmount below; the only loss is the reason word, and a
      // lane it might stand up ends with the session.
    }
  }
  if (useSessionStore.getState().browserOffscreenTasks.has(taskId)) {
    try {
      await window.electronAPI.browser.closeOffscreenSurface(taskId, projectId);
    } catch {
      // report-ok: main's IPC wrap reports a handler's rejection. Nothing else
      // here can reach the surface, so it is left to session end, the same
      // guarantee every offscreen surface already has.
    }
  }
  useSessionStore.getState().setBrowserOpen(taskId, false);
}

/**
 * A pane's guest is gone while the pane is still mounted, most often because
 * its page closed itself (`window.close()`, as a mail compose window does
 * after Send). The pane closes like a tab.
 *
 * Measured on Electron 45.4.1, the guest emits `close` and `destroyed` in one
 * tick, and the `<webview>` element is dead from then on. It keeps answering
 * `getWebContentsId()` with the dead id, every other method throws `Invalid
 * guestInstanceId`, and setting `src` again makes no new guest. Leaving the
 * pane up showed the last frame of a page that no longer existed and kept the
 * pane "open" with no guest behind it, so an agent's `open_pane` waited on a
 * pane that would never register.
 *
 * For a guest main had bound, main has already retired the surface, and for a
 * page that closed itself it also pushed the close to every host
 * (`retirePageThatClosedItself`). This is the pane's own half, which does not
 * wait for that push and does not need the guest to have registered. An
 * unmount never lands here: removing the element or reloading its host
 * destroys the guest with no event on a live listener. A window that is
 * closing destroys its guests with the pane still mounted, and the pane does
 * not call this then (`window-closing.ts`): unmounting it would throw.
 */
export function closeBrowserForDeadGuest(taskId: string): void {
  useSessionStore.getState().setBrowserOpen(taskId, false);
}

/**
 * Forget the URL of a page that closed itself, from the pane's side. Main
 * does this for a guest it has bound. A page that closes itself while loading
 * never registers (it fires no `dom-ready`), and one closing just after can
 * beat the registration, so the pane clears it too. Clearing twice is
 * harmless.
 */
export async function forgetUrlOfClosedPage(taskId: string, projectId: string | null): Promise<void> {
  try {
    await window.electronAPI.browser.clearTaskUrl(taskId, projectId);
  } catch {
    // report-ok: main's IPC wrap reports a handler's rejection. The pane still
    // closes; the only loss is that the next open loads that URL again.
  }
}
