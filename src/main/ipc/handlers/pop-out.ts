import { BrowserWindow, ipcMain, screen } from 'electron';
import type { WebContents } from 'electron';
import { IPC } from '../../../shared/ipc-channels';
import { popOutWindowManager } from '../../pop-out/pop-out-window-manager';
import type { PopOutKind, PopOutParams, PopOutProjectParams } from '../../../shared/pop-out/pop-out';
import { isCommandTerminalSession } from '../../../shared/sessions/session-owner';
import { isLiveSessionStatus } from '../../../shared/sessions/session-liveness';
import type { IpcContext } from '../ipc-context';

/** Renderers whose teardown already clears their prewarm asks, by webContents id. */
const prewarmWatched = new Set<number>();

/**
 * Clear a renderer's prewarm asks when its page goes away. The page withdraws
 * an ask in an effect cleanup, and a reload or a crash runs none, so without
 * this a reloaded window would hold a warm window for as long as it lived.
 *
 * On `did-navigate`, when the new document has taken the frame, and not on
 * `did-start-navigation`: the old page is still alive between the two and an
 * ask it sent then would outlive it. Same-document navigations (a hash change)
 * fire neither.
 *
 * The id stays watched until the webContents is destroyed, so a renderer that
 * crashes and reloads gets no second set of listeners.
 */
function watchPrewarmSender(sender: WebContents): void {
  const senderId = sender.id;
  if (prewarmWatched.has(senderId)) return;
  prewarmWatched.add(senderId);
  const clearDemand = (): void => {
    popOutWindowManager.clearPrewarmDemand(senderId);
  };
  sender.on('did-navigate', clearDemand);
  sender.on('render-process-gone', clearDemand);
  sender.once('destroyed', () => {
    prewarmWatched.delete(senderId);
    clearDemand();
  });
}

export function registerPopOutHandlers(context: IpcContext): void {
  ipcMain.handle(IPC.POPOUT_OPEN, (event, kind: PopOutKind, params: PopOutParams, seed?: unknown) => {
    // This channel is an "Open in new window" button, so the open names the
    // window that was clicked: the new one goes on the display that window is
    // not on. The sender may be a pop-out itself (a detached Agent Monitor
    // opening a task's Changes), which is why it is not always the main window.
    const openerWindow = BrowserWindow.fromWebContents(event.sender) ?? context.mainWindow;
    const openerBounds = openerWindow && !openerWindow.isDestroyed()
      ? openerWindow.getBounds()
      : screen.getPrimaryDisplay().bounds;
    // Boolean, never the BrowserWindow (not serializable): false = the kind's
    // maxInstances cap refused the open, so the caller can tell the user.
    // The seed is relayed unread to the window the open adopts.
    return popOutWindowManager.open(kind, params, { seed, opener: { bounds: openerBounds } }) !== null;
  });
  ipcMain.handle(IPC.POPOUT_CLOSE, (_event, kind: PopOutKind, params: PopOutParams) => {
    popOutWindowManager.close(kind, params);
  });
  ipcMain.handle(IPC.POPOUT_FOCUS, (event, kind: PopOutKind, params: PopOutParams) => {
    if (kind !== 'command-terminal') return popOutWindowManager.focus(kind, params);
    const { projectId, focusSessionId } = params as PopOutProjectParams;
    if (!focusSessionId) return popOutWindowManager.focus(kind, params);
    if (context.mainWindow?.webContents !== event.sender || context.currentProjectId !== projectId) return false;
    const session = context.sessionManager.getSession(focusSessionId);
    if (!session || session.projectId !== projectId || !session.commandTerminalSlot
        || !isCommandTerminalSession(session) || !isLiveSessionStatus(session.status)) return false;
    return popOutWindowManager.focus(kind, params, session);
  });
  ipcMain.handle(IPC.POPOUT_IS_OPEN, (_event, kind: PopOutKind, params: PopOutParams) => {
    return popOutWindowManager.has(kind, params);
  });
  ipcMain.handle(IPC.POPOUT_LIST_OPEN, () => {
    return popOutWindowManager.listOpenKeys();
  });
  // Stays pending for a warm window until an open adopts it. The handler wrap
  // sets no timeout, so a long wait is an ordinary one.
  ipcMain.handle(IPC.POPOUT_ADOPT, (event) => {
    return popOutWindowManager.awaitAdoption(event.sender.id);
  });
  ipcMain.handle(IPC.POPOUT_PREWARM, (event, kind: PopOutKind, wanted: boolean) => {
    watchPrewarmSender(event.sender);
    popOutWindowManager.setPrewarmDemand(event.sender.id, kind, wanted === true);
  });
}
