import { useConfigStore } from '../../stores/config-store';
import { useMonitorStore } from '../../stores/monitor-store';
import { usePopOutStore } from '../../stores/pop-out-store';
import { useWorkflowsPageStore } from '../../stores/workflows-page-store';
import { isAnyOverlayOpen } from '../../utils/overlay-gate';
import { workflowsWindowManager } from '../../window-manager';
import { showProjectBoard } from './show-project-board';
import type { WorkflowBackTarget } from './workflow-breadcrumb';

/**
 * Leaving the open workflow by one step, from a crumb or the mouse back button.
 *
 * The Agent Monitor comes back as it was left: closing it keeps its task
 * windows (`useMonitorDetailOwnership`), so reopening shows them again. When
 * the Monitor is in a window of its own, that window is raised and the page
 * stays.
 */
export function goToWorkflowBackTarget(target: WorkflowBackTarget): void {
  if (target.kind === 'list') {
    useWorkflowsPageStore.getState().showList();
    return;
  }
  if (target.kind === 'project') {
    showProjectBoard(target.projectId);
    return;
  }
  if (usePopOutStore.getState().isOpen('monitor', {})) {
    void window.electronAPI.popOut.focus('monitor', {});
    return;
  }
  useWorkflowsPageStore.getState().close();
  useMonitorStore.getState().open();
}

/**
 * Whether a back step from the page would act under something else: the
 * settings panel, a dialog (Rename, Delete), the search palette, or a task
 * window over the workflow, each of which owns the key or the click. Escape and
 * the mouse back button both ask here.
 */
export function workflowsPageBackBlocked(): boolean {
  if (useConfigStore.getState().settingsOpen) return true;
  if (Object.keys(workflowsWindowManager.store.getState().windows).length > 0) return true;
  return isAnyOverlayOpen();
}
