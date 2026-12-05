/**
 * The Workflows page's half of task-detail ownership: mount when main says so,
 * close when main asks for it back, and report what is mounted.
 *
 * Mounted for the lifetime of the renderer (`AppLayout`, `PopOutWorkflowsRoot`),
 * never inside `WorkflowsDetailLayer`, for the reason `useMonitorDetailOwnership`
 * gives: the layer unmounts on close and detach while `workflowsWindowManager`'s
 * store survives, and a reporter that does not outlive the store leaves a phantom
 * owner in main.
 *
 * Unlike the Monitor's, this layer's windows do not survive leaving the workflow
 * they were opened on: `closeAllWorkflowWindows` (`workflows-page-store`) drops
 * them all when the page
 * goes back to its list, opens another workflow, closes, or detaches.
 */

import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { useEffect } from 'react';
import { workflowsWindowManager } from '../../window-manager';
import { useDetailOwnershipSync } from '../../window-manager/bridge/useDetailOwnershipSync';
// The Monitor's anchor shape ("project/task"), shared as is: both layers key a
// window by the task's project and id, whichever board it is on.
import { monitorDetailAnchor, parseMonitorAnchor } from '../../window-manager/store/monitor-anchor';
import { useSessionStore } from '../../stores/session-store';
import { useWorkflowsPageStore } from '../../stores/workflows-page-store';

/**
 * Anchors whose next mount should open straight into edit mode. Consumed once,
 * as in the Monitor's ownership module.
 */
// hmr-safe: a pending one-shot edit flag; losing it across a Fast Refresh just opens
// the detail in view mode, which self-corrects on the next request.
const pendingInitialEdit = new Set<string>();

/**
 * Ask main to open a task detail over the open workflow. A task already open on
 * the board or in the Monitor MOVES here: main displaces that owner.
 */
export function requestWorkflowsDetail(
  projectId: string,
  taskId: string,
  options?: { initialEdit?: boolean },
): void {
  const anchor = monitorDetailAnchor(projectId, taskId);
  if (options?.initialEdit) {
    pendingInitialEdit.add(anchor);
    useSessionStore.getState().requestTaskEdit(taskId);
  } else {
    // The page's own open, which never passes `setDetailTaskId`. Only a person
    // reaches this function: an agent's open_pane opens no window at all.
    useSessionStore.getState().resumeOnOpen(taskId, projectId);
  }
  void window.electronAPI?.taskDetailOwnership
    ?.requestOpen(projectId, taskId, 'workflows')
    .then((destination) => {
      if (destination.kind === 'focused-existing') pendingInitialEdit.delete(anchor);
    })
    .catch((error) => {
      // report-ok: main's IPC wrap reports a handler's rejection. Nothing opens, so nothing
      // will take the flag either.
      pendingInitialEdit.delete(anchor);
      console.error('[workflows] Failed to open task detail:', error);
    });
}

export function useWorkflowsDetailOwnership(): void {
  useEffect(() => {
    const ownership = window.electronAPI?.taskDetailOwnership;
    if (!ownership?.onOpenHere) return;
    return ownership.onOpenHere((projectId, taskId, host) => {
      if (host !== 'workflows') return;
      // A late answer that lands after the page left its workflow (back to the
      // list, or closed) opens nothing: this layer's windows live only over an
      // open workflow. The ownership report then tells main nothing mounted.
      const page = useWorkflowsPageStore.getState();
      if (!page.pageOpen || page.view.kind !== 'workflow') return;
      const store = workflowsWindowManager.store.getState();
      const anchor = monitorDetailAnchor(projectId, taskId);
      // agent-focus-ok: this push is only ever a user's request from the Workflows
      // canvas (requestWorkflowsDetail). An agent's kangentic_browser_open_pane never
      // asks main to open a detail; its pane mounts through useBrowserPaneRequestBridge.
      const initialEdit = pendingInitialEdit.delete(anchor);
      const existing = Object.values(store.windows).find((candidate) => candidate.anchor === anchor);
      if (existing) {
        store.focusWindow(existing.id);
        return;
      }
      store.openWindow({
        kind: 'task-detail',
        anchor,
        sessionId: null,
        title: i18n._(msg`Task`),
        initialEdit,
        // Flat, like the Monitor's: the terminal mounts late off an async bundle
        // fetch, and a fit mid-entrance measures a shrunken box.
        skipEnterAnimation: true,
      });
    });
  }, []);

  useEffect(() => {
    const ownership = window.electronAPI?.taskDetailOwnership;
    if (!ownership?.onCloseHere) return;
    return ownership.onCloseHere((projectId, taskId, host) => {
      if (host !== 'workflows') return;
      const store = workflowsWindowManager.store.getState();
      const anchor = monitorDetailAnchor(projectId, taskId);
      const owned = Object.values(store.windows).find((candidate) => candidate.anchor === anchor);
      if (owned) store.closeWindow(owned.id);
    });
  }, []);

  useDetailOwnershipSync({
    manager: workflowsWindowManager,
    host: 'workflows',
    anchorToDetail: parseMonitorAnchor,
  });
}
