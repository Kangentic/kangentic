/**
 * The popped-out task's half of task-detail ownership (#1457): mount when main says so, close when
 * main asks for the task back, and report what is mounted.
 *
 * The window goes through main like every other host, and mounts only on main's answer. That is
 * what makes the board, the Agent Monitor or the Workflows page let go of the task first, so its
 * terminal never has two xterms.
 */

import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import { useEffect } from 'react';
import { monitorWindowManager } from '../window-manager';
import { useDetailOwnershipSync } from '../window-manager/bridge/useDetailOwnershipSync';
import { monitorDetailAnchor, parseMonitorAnchor } from '../window-manager/store/monitor-anchor';
import { closeThisWindow } from '../utils/window-closing';

/** Mount the task, filling the window. Asked again, it is there already. */
function mountTask(projectId: string, taskId: string): void {
  const store = monitorWindowManager.store.getState();
  const anchor = monitorDetailAnchor(projectId, taskId);
  if (Object.values(store.windows).some((candidate) => candidate.anchor === anchor)) return;
  // agent-focus-ok: only the user's click on the Artifacts view's pop-out button opens this
  // window, and the task mounts inside it. An agent's browser pane reaches it through
  // task-detail-surface.tsx, which opens no window.
  const windowId = store.openWindow({
    kind: 'task-detail',
    anchor,
    sessionId: null,
    title: i18n._(msg`Task`),
    skipEnterAnimation: true,
  });
  store.maximizeWindow(windowId);
}

/** `ready` once the task's saved view is loaded, so the window mounts on it. */
export function useTaskPopOutOwnership(projectId: string, taskId: string, ready: boolean): void {
  useEffect(() => {
    const ownership = window.electronAPI.taskDetailOwnership;
    const stopOpens = ownership.onOpenHere((openProjectId, openTaskId, host) => {
      if (host === 'task-pop-out' && openProjectId === projectId && openTaskId === taskId) mountTask(projectId, taskId);
    });
    const stopCloses = ownership.onCloseHere((closeProjectId, closeTaskId, host) => {
      // The window is the task. With no task in it there is nothing to leave open.
      if (host === 'task-pop-out' && closeProjectId === projectId && closeTaskId === taskId) closeThisWindow();
    });
    return () => {
      stopOpens();
      stopCloses();
    };
  }, [projectId, taskId]);

  useEffect(() => {
    if (!ready) return;
    window.electronAPI.taskDetailOwnership.requestOpen(projectId, taskId, 'task-pop-out').catch((error: unknown) => {
      // report-ok: main's IPC wrap reports a handler's rejection. The ownership report below still
      // takes the task from any other window once this one mounts it.
      console.error('[pop-out] could not ask for the task:', error);
      mountTask(projectId, taskId);
    });
  }, [ready, projectId, taskId]);

  useDetailOwnershipSync({ manager: monitorWindowManager, host: 'task-pop-out', anchorToDetail: parseMonitorAnchor });
}
