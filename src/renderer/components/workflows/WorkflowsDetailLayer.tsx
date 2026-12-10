/**
 * The Workflows page's task-detail window layer: the same `TaskDetailWindow` the
 * board hosts, mounted over an open workflow's canvas for a task on any board.
 *
 * A fifth window-engine instance, independent of the board's: a task opened here
 * is a window of this page, and the board's layer never shows it. It renders
 * through the Monitor's per-project bundle host, because a workflow's tasks span
 * projects just as the Monitor's rows do.
 *
 * Its windows live only while their workflow stays open (`closeAllWorkflowWindows`),
 * so it has no workspace persistence and no restore. Ownership lives in
 * `useWorkflowsDetailOwnership`, mounted at renderer lifetime.
 */

import { useEffect } from 'react';
import { WindowManagerLayer, workflowsWindowManager } from '../../window-manager';
import type { WindowManagerLayerOptions } from '../../window-manager';
import { DEFAULT_MIN_WIDTH_PX, DEFAULT_MIN_HEIGHT_PX } from '../../window-manager/dnd/useWindowResize';
import { MonitorDetailContent } from '../monitor/MonitorDetailLayer';
import { useSessionStore } from '../../stores/session-store';
import { findSessionForTask } from '../../stores/session-store/session-index';
import { useClickOutsideToClose } from '../../window-manager/bridge/useClickOutsideToClose';
import { parseMonitorAnchor } from '../../window-manager/store/monitor-anchor';
import { readPopOutDescriptor } from '../../pop-out/read-descriptor';

/** Above the page (z-42) and below the Command Terminal layer (z-45), as the
 *  Monitor's layer sits. The left and bottom edges come from the host. */
const WORKFLOWS_DETAIL_OVERLAY_BASE_CLASS = 'fixed right-0 top-10 z-[43] pointer-events-none';

const WORKFLOWS_LAYER_OPTIONS: WindowManagerLayerOptions = {
  minSize: { width: DEFAULT_MIN_WIDTH_PX, height: DEFAULT_MIN_HEIGHT_PX },
  renderTaskDetail: (input) => <MonitorDetailContent key={input.windowId} {...input} />,
};

function WorkflowsDetailBridge(): null {
  // Light dismiss on the page's own `data-dismiss-layer="workflows"` subtree.
  useClickOutsideToClose('workflows');

  // Publish the layer's sessions only in a detached window, for the reason the
  // Monitor's bridge gives: in the main window `useFocusedSessionsSync` is the one
  // publisher, and two publishers in one renderer silence each other.
  const windows = workflowsWindowManager.store((state) => state.windows);
  const sessions = useSessionStore((state) => state.sessions);
  const terminalsElsewhere = useSessionStore((state) => state.terminalsElsewhere);
  const isDetachedWindow = readPopOutDescriptor() !== null;
  useEffect(() => {
    if (!isDetachedWindow) return;
    const focusedIds: string[] = [];
    for (const managedWindow of Object.values(windows)) {
      const parsed = parseMonitorAnchor(managedWindow.anchor);
      if (!parsed) continue;
      const session = findSessionForTask(sessions, parsed.taskId);
      if (!session || terminalsElsewhere.includes(session.id)) continue;
      if (!focusedIds.includes(session.id)) focusedIds.push(session.id);
    }
    void window.electronAPI?.sessions?.setFocused(focusedIds);
  }, [windows, sessions, terminalsElsewhere, isDetachedWindow]);

  return null;
}

interface WorkflowsDetailLayerProps {
  /** The layer's left and bottom edges: beside the rail and above the status bar in
   *  the app, the frame's own edges in a detached window. */
  insetClass: string;
}

export function WorkflowsDetailLayer({ insetClass }: WorkflowsDetailLayerProps) {
  return (
    <WindowManagerLayer
      manager={workflowsWindowManager}
      layer={WORKFLOWS_LAYER_OPTIONS}
      portalHostId="workflows-detail-layer-root"
      overlayTestId="workflows-detail-overlay"
      overlayClassName={`${WORKFLOWS_DETAIL_OVERLAY_BASE_CLASS} ${insetClass}`}
      bridges={<WorkflowsDetailBridge />}
    />
  );
}
