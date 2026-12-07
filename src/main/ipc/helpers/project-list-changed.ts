import { IPC } from '../../../shared/ipc-channels';
import type { IpcContext } from '../ipc-context';

/**
 * Tell the window the set of projects changed, so the sidebar shows the ones that are visible now.
 * The renderer reloads its list and its current project on it (`App.tsx`), and keeps the board it is on.
 * For a change the renderer did not start: a host removed or added back, an agent's
 * `kangentic_register_project`.
 */
export function notifyProjectListChanged(context: Pick<IpcContext, 'mainWindow'>): void {
  if (!context.mainWindow.isDestroyed()) context.mainWindow.webContents.send(IPC.PROJECT_LIST_CHANGED);
}
