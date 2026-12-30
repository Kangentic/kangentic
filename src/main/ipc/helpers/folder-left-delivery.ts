import type { ProjectFolderLeft } from '../../../shared/types';

/** The part of a `BrowserWindow` the delivery reads. */
interface DeliveryWindow {
  isDestroyed(): boolean;
}

export interface FolderLeftDelivery<WindowType extends DeliveryWindow> {
  /** Send a folder that stayed on disk to the main window, or hold it until one has loaded. */
  deliver: (folderLeft: ProjectFolderLeft) => void;
  /** The main window finished loading a page: send it what was held. */
  windowLoaded: (window: WindowType) => void;
}

/**
 * Tells the user about a set-aside worktree that stayed on disk
 * (`setRemovedWorktreeLeftListener`). The deleter says so once per folder in an
 * app run and never looks again, and on macOS the app runs on with no window. So
 * what cannot be shown yet is held for the next window that loads. A quit sends
 * nothing, and what it holds goes with it: a later run retries the folder in
 * silence.
 */
export function createFolderLeftDelivery<WindowType extends DeliveryWindow>(options: {
  isShuttingDown: () => boolean;
  send: (window: WindowType, folderLeft: ProjectFolderLeft) => void;
}): FolderLeftDelivery<WindowType> {
  const held: ProjectFolderLeft[] = [];
  let loadedWindow: WindowType | null = null;

  const sendHeld = (): void => {
    if (options.isShuttingDown() || !loadedWindow || loadedWindow.isDestroyed()) return;
    for (const folderLeft of held.splice(0)) options.send(loadedWindow, folderLeft);
  };

  return {
    deliver: (folderLeft) => {
      held.push(folderLeft);
      sendHeld();
    },
    windowLoaded: (window) => {
      if (window.isDestroyed()) return;
      loadedWindow = window;
      sendHeld();
    },
  };
}
