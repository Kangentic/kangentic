/**
 * Restore the persisted window layout for the just-loaded project. Reads this
 * project's entry from `AppConfig.workspaceByProject` and rebuilds the windows via the
 * window-store, re-resolving each window's live session from its durable anchor
 * (kind-aware: a taskId for task-detail, a session id for conversation) and
 * dropping task-detail windows whose task is no longer on the board (conversation
 * windows always restore; a gone session shows the viewer's own empty state). A
 * no-op when no layout was persisted for the project.
 *
 * Called from useProjectSwitchEffect (warm + cold paths) AFTER the incoming
 * project's board, config, and sessions have resolved, so session re-binding and
 * the task-existence check see live data. Cheap by design: it reads three stores
 * and performs one setState; the cost of mounting the restored terminals is the
 * same as the user opening those windows by hand, and is React-scheduled rather
 * than run inline, so it does not block the project switch.
 *
 * Deliberately NOT wired into App.tsx's `vite:afterUpdate`: the window-store
 * instance is HMR-preserved (pinned via `import.meta.hot.data`, Pattern E), so a
 * Fast Refresh keeps the live windows; re-applying from config would reset them.
 */

import { useConfigStore } from '../../stores/config-store';
import { useBoardStore } from '../../stores/board-store';
import { useSessionStore } from '../../stores/session-store';
import { isWindowDormant } from '../store/types';
import { useWindowStore } from '../store/window-store';

// hmr-safe: holds only the one-shot listener a cycle keypress registers while it
// waits for a switch to land. A reset drops that one landing, which then ends on
// its own timeout, and the next press starts a fresh one.
const restoredListeners = new Set<(projectId: string) => void>();

/**
 * Hear when a project's workspace has been restored, the last step of a project
 * switch on both the warm and the cold path. Fires for a project with no saved
 * layout too. The all-projects cycle key waits on it to land on a terminal in
 * the project it just switched to. Returns the unsubscribe.
 */
export function onWorkspaceRestored(listener: (projectId: string) => void): () => void {
  restoredListeners.add(listener);
  return () => { restoredListeners.delete(listener); };
}

function notifyWorkspaceRestored(projectId: string): void {
  for (const listener of [...restoredListeners]) listener(projectId);
}

export function restoreWorkspaceForProject(projectId: string): void {
  restoreWorkspace(projectId);
  notifyWorkspaceRestored(projectId);
}

/**
 * Ask main to resume the tasks whose windows a project switch just brought back.
 * A window left open in a backgrounded project still counts as open, so the idle
 * timeout does not pause its agent while the owner is away. A pause can still
 * stand under such a window: one carried across a restart, which the launch
 * restore does not lift. Switching back is the user opening them again. Main
 * decides which resume, as it does for any open. The caller skips this at
 * launch: a restart lifts no pause.
 */
export function resumeRestoredTasks(projectId: string): void {
  // A switch to a project with no saved layout leaves the outgoing project's
  // windows in the store for a moment, so the board says whose a window is.
  const boardTaskIds = new Set(useBoardStore.getState().tasks.map((task) => task.id));
  for (const managedWindow of Object.values(useWindowStore.getState().windows)) {
    if (managedWindow.kind !== 'task-detail' || isWindowDormant(managedWindow)) continue;
    if (!boardTaskIds.has(managedWindow.anchor)) continue;
    useSessionStore.getState().resumeOnOpen(managedWindow.anchor, projectId);
  }
}

function restoreWorkspace(projectId: string): void {
  const workspace = useConfigStore.getState().config.workspaceByProject?.[projectId];
  // Order matters: adopt what the blob names FIRST (adoption is what clears
  // retention for a window the blob knows about), then release whatever is
  // still retained for this project. What that reaches is a PARKED window,
  // which is never in the blob, so adoption cannot release it - and without
  // this it would keep rendering from its frozen snapshot and stay out of the
  // ownership report after the user un-parks it. It also reaches a retained
  // window whose task left the board while backgrounded (the blob dropped it):
  // releasing it lets useWindowAutoCloseOnDone drop it now, rather than leaving
  // it hidden until the next time this project is backgrounded. Runs even with
  // no blob, since a parked window needs the release either way.
  const release = (): void => useWindowStore.getState().releaseRetainedWindows(projectId);
  if (!workspace) {
    release();
    return;
  }
  useWindowStore.getState().applyWorkspace(
    workspace,
    // The window's live session, re-resolved from its durable anchor. A
    // conversation window's anchor IS its session id (matching the live-open
    // path in useConversationWindowBridge); a task-detail window's anchor is a
    // taskId, re-resolved the same way useTaskDetailWindowBridge does.
    (anchor, kind) => kind === 'conversation'
      ? anchor
      : useSessionStore.getState()._sessionByTaskId.get(anchor)?.id ?? null,
    // Task-detail: only restore windows whose task is still on the live board; a
    // task archived or deleted since the layout was saved is dropped (no
    // restore-then-autoclose). Conversation: a session-id anchor is never a
    // board task, so it is always "known" here - a session that no longer
    // exists still restores the window, which then shows its own empty /
    // unavailable state (ConversationWindow resolves its transcript from the
    // anchor directly) rather than silently vanishing.
    (anchor, kind) => kind === 'conversation'
      ? true
      : useBoardStore.getState().tasks.some((task) => task.id === anchor),
  );
  release();
}
