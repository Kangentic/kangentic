/**
 * Whether a task's window was left open in a project the owner is not looking at.
 *
 * A window in a backgrounded project is off screen, so `DetailOwnerRegistry` no
 * longer holds it: ownership decides which surface hosts a task's terminal, and a
 * backgrounded window hosts none, which is what lets the Agent Monitor open that
 * task meanwhile. The owner still left it open, though, and the idle sweep must not
 * pause its agent. Closing the window is how the owner lets an agent sleep.
 *
 * The answer comes from the layout the renderer saved for that project
 * (`AppConfig.workspaceByProject`, written by `saveWorkspaceForProject` as the owner
 * switches away). Main holds the last map the renderer sent in `ConfigManager`'s
 * cache, and reads it from disk at boot, so the answer exists before the first
 * sweep after a restart. The renderer is the map's only writer: nothing here
 * changes it.
 *
 * The project in front is never answered from its layout. Its windows are live in
 * `DetailOwnerRegistry`, and its saved layout lags a close by the save's debounce.
 * A Browser pane window kept across a switch is in its project's layout, saved
 * before the window was retained. A window the owner closed while its pane was live
 * (parked) is not, which is right: the owner closed it.
 */

import { WORKSPACE_SCHEMA_VERSION } from '../../shared/types';
import type { SerializedWorkspace } from '../../shared/types';

export function isTaskLeftOpenInBackground(
  workspaceByProject: Record<string, SerializedWorkspace> | undefined,
  frontProjectId: string | null,
  projectId: string,
  taskId: string,
): boolean {
  if (projectId === frontProjectId) return false;
  const workspace = workspaceByProject?.[projectId];
  // The renderer would not restore a layout at another version, so it holds no window.
  if (!workspace || workspace.version !== WORKSPACE_SCHEMA_VERSION || !Array.isArray(workspace.windows)) return false;
  // The board's restore reads a window with no kind, or a kind it does not know, as a
  // task window, and so does this. A conversation window's anchor is a session id
  // and a Command Terminal's is a slot id, never a task's. The layout is read from
  // disk, so an entry that is not an object is skipped: a throw here would stop the
  // idle sweep for every session.
  return workspace.windows.some((savedWindow: unknown) => {
    if (typeof savedWindow !== 'object' || savedWindow === null) return false;
    const { taskId: savedTaskId, kind } = savedWindow as Partial<SerializedWorkspace['windows'][number]>;
    return savedTaskId === taskId && kind !== 'conversation' && kind !== 'command-terminal';
  });
}
