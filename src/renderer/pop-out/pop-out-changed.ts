import { parsePopOutInstanceKey, parseProjectPopOutInstanceKey, shellPaneOwnerFromPopOutParams } from '../../shared/pop-out/pop-out';
import { shellPaneEntityId } from '../stores/session-store/shell-pane-slice';
import { usePopOutStore } from '../stores/pop-out-store';
import { useProjectStore } from '../stores/project-store';
import { useSessionStore } from '../stores/session-store';
import { reportRendererFailure } from '../utils/renderer-failure';
import { selectLiveCommandTerminalSlots } from '../stores/session-store/transient-session-slice';

/**
 * Handler for the main process's `popOut:changed` push: mirror the new open set
 * into the pop-out store, then apply the side effects a window OPENING or
 * CLOSING implies.
 *
 * Why this is not `pop-out-store.setOpen()` itself: `setOpen` is also the target
 * of `loadOpen()`, which App.tsx calls at mount and again on every HMR
 * `vite:afterUpdate` re-sync. Those are re-syncs, not lifetime events, and
 * hanging a cross-store write (plus its debounced DB save) off them would mean a
 * Fast Refresh could silently close a user's panel. The push is the only signal
 * that means "a window's lifetime ended", so the effects live here and `setOpen`
 * stays a plain setter.
 *
 * Why App level rather than an effect inside the task-detail body: nothing closes
 * a task's pop-outs when its task-detail window closes, so a `changes` pop-out
 * outlives the component that spawned it. A component-local effect would miss
 * exactly that case, and the panel would be back on the task's next open.
 *
 * The push carries the whole open-key set and no per-key close event, so the
 * appearance and disappearance are derived by diffing against the previous set.
 */
export function receivePopOutOpenSet(openInstanceKeys: string[]): void {
  const previousKeys = usePopOutStore.getState().openInstanceKeys;
  usePopOutStore.getState().setOpen(openInstanceKeys);

  for (const key of openInstanceKeys) {
    if (previousKeys[key]) continue;
    const opened = parseProjectPopOutInstanceKey(key);
    // The in-app panel never shows beside its own window. Its open flag is what
    // asks main for the terminals' output, and this window draws none of them.
    if (opened?.kind === 'command-terminal' && opened.projectId === currentProjectId()) {
      useSessionStore.getState().setCommandBarVisible(false);
    }
  }

  const stillOpen = new Set(openInstanceKeys);
  for (const key of Object.keys(previousKeys)) {
    if (stillOpen.has(key)) continue;
    const closedProjectSurface = parseProjectPopOutInstanceKey(key);
    if (closedProjectSurface?.kind === 'command-terminal') {
      bringCommandTerminalBack(closedProjectSurface.projectId);
      continue;
    }
    const closed = parsePopOutInstanceKey(key);
    // Only the task-detail Changes view reclaims its in-app split on close, and
    // leaving it open there is the unwanted extra step this clears. The two
    // deliberate omissions:
    //   - 'changes-file' is an ADDITIVE per-file read opened FROM the inline
    //     panel, so closing one must leave that panel exactly as it was.
    //   - 'browser' masks its pane identically (browserOpenTasks) but is
    //     deliberately left alone; reclaiming is still its behavior.
    // A 'shell' window closing hides the pane as Changes does. The shell keeps
    // running, and the next Show puts it back in the split (#1302).
    if (closed?.kind === 'shell') {
      const owner = shellPaneOwnerFromPopOutParams({ projectId: closed.projectId, taskId: closed.taskId });
      useSessionStore.getState().setShellOpen(shellPaneEntityId(closed.projectId, owner), false);
      continue;
    }
    if (closed?.kind === 'task-detail') {
      void readBackTaskView(closed.projectId, closed.taskId);
      continue;
    }
    if (closed?.kind !== 'changes') continue;
    // Clear against the key's OWN project, never the ambient one: the window can
    // outlive a board switch, and the panel state is persisted per task.
    useSessionStore.getState().setChangesOpen(closed.taskId, false, closed.projectId);
  }
}

/**
 * A popped-out task's window closed. It saved its own view (the open artifact, its notes, the
 * panels), so this window drops its older copy and reads the task's again: the next open on the
 * board is where that window left it.
 */
async function readBackTaskView(projectId: string, taskId: string): Promise<void> {
  try {
    const bundle = await window.electronAPI.monitor.getTaskDetail(projectId, taskId);
    useSessionStore.getState().reloadDetailViewState(taskId, bundle?.task ?? null);
  } catch (error) {
    reportRendererFailure('pop_out', 'read_back_task_view', error);
  }
}

function currentProjectId(): string | null {
  return useProjectStore.getState().currentProject?.id ?? null;
}

/**
 * A detached Command Terminal window closed: show its panel in the app again,
 * when that project is on screen and still has a terminal running. The terminal
 * that closed the window by stopping last leaves nothing to show, and an empty
 * panel over the board is not what closing a window asks for. The open goes through
 * the pending-open flag, so `useCommandBar` reconciles the windows first, as for
 * any other open.
 */
function bringCommandTerminalBack(projectId: string): void {
  if (projectId !== currentProjectId()) return;
  const sessionState = useSessionStore.getState();
  if (selectLiveCommandTerminalSlots(sessionState.sessions, projectId).size === 0) return;
  sessionState.setPendingOpenCommandTerminal(true);
}
