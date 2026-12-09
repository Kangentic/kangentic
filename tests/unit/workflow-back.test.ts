/**
 * The open workflow's back step (`goToWorkflowBackTarget`), the guard Escape and
 * the mouse back button share (`workflowsPageBackBlocked`), and the origin a
 * refused move's toast hands to the page (`openWorkflowFromToast`).
 *
 * What a user loses if these go: a Monitor crumb that closes the page and opens
 * a second Monitor over the one already in its own window, a back step that acts
 * under a Settings panel, a dialog or a task window, and a breadcrumb that does
 * not name the board a workflow was opened from.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const popOutFocus = vi.fn<(kind: string, params: Record<string, unknown>) => Promise<void>>().mockResolvedValue(undefined);

(globalThis as Record<string, unknown>).window = {
  electronAPI: { popOut: { focus: popOutFocus } },
};

import { goToWorkflowBackTarget, workflowsPageBackBlocked } from '../../src/renderer/components/workflows/workflow-back';
import { openWorkflowFromToast } from '../../src/renderer/utils/workflow-refusal';
import { useWorkflowsPageStore } from '../../src/renderer/stores/workflows-page-store';
import { useWorkflowStore } from '../../src/renderer/stores/workflow-store';
import { usePopOutStore } from '../../src/renderer/stores/pop-out-store';
import { useMonitorStore } from '../../src/renderer/stores/monitor-store';
import { useProjectStore } from '../../src/renderer/stores/project-store';
import { useConfigStore } from '../../src/renderer/stores/config-store';
import { workflowsWindowManager } from '../../src/renderer/window-manager/store/window-store';
import { createOverlayEntry } from '../../src/renderer/utils/overlay-gate';
import { popOutInstanceKey } from '../../src/shared/pop-out/pop-out';

beforeEach(() => {
  vi.clearAllMocks();
  useWorkflowStore.setState({ selectWorkflow: vi.fn() });
  usePopOutStore.setState({ openInstanceKeys: {} });
  workflowsWindowManager.store.setState({ windows: {}, order: [], focusedWindowId: null });
  useWorkflowsPageStore.setState({ pageOpen: true, view: { kind: 'workflow', homeProjectId: 'home', workflowId: 'wf-1' }, origin: null });
  useMonitorStore.setState({ monitorOpen: false });
  useConfigStore.setState({ settingsOpen: false });
});

describe('goToWorkflowBackTarget, the Agent Monitor target', () => {
  it('raises the Monitor window and leaves the page and the in-app Monitor alone while the Monitor is popped out', () => {
    usePopOutStore.getState().setOpen([popOutInstanceKey('monitor', {})]);

    goToWorkflowBackTarget({ kind: 'monitor' });

    expect(popOutFocus).toHaveBeenCalledWith('monitor', {});
    expect(useWorkflowsPageStore.getState().pageOpen).toBe(true);
    expect(useMonitorStore.getState().monitorOpen).toBe(false);
  });

  it('closes the page and opens the in-app Monitor when the Monitor is not popped out', () => {
    goToWorkflowBackTarget({ kind: 'monitor' });

    expect(popOutFocus).not.toHaveBeenCalled();
    expect(useWorkflowsPageStore.getState().pageOpen).toBe(false);
    expect(useMonitorStore.getState().monitorOpen).toBe(true);
  });
});

describe('workflowsPageBackBlocked', () => {
  it('is false with nothing over the page', () => {
    expect(workflowsPageBackBlocked()).toBe(false);
  });

  it('is true while the settings panel is open', () => {
    useConfigStore.setState({ settingsOpen: true });
    expect(workflowsPageBackBlocked()).toBe(true);
  });

  it('is true while a task window is open over the page', () => {
    workflowsWindowManager.store.getState().openWindow({ kind: 'task-detail', anchor: 'task-1', sessionId: null, title: 'Task 1' });
    expect(workflowsPageBackBlocked()).toBe(true);
  });

  it('is true while a dialog is registered open, and false again once it closes', () => {
    const dialog = createOverlayEntry();
    dialog.open();
    expect(workflowsPageBackBlocked()).toBe(true);
    dialog.close();
    expect(workflowsPageBackBlocked()).toBe(false);
  });
});

describe('openWorkflowFromToast', () => {
  it('opens the workflow with the open board as its origin', () => {
    useProjectStore.setState({ currentProject: { id: 'board-b', name: 'Board B' } as never });
    useWorkflowsPageStore.setState({ pageOpen: false, view: { kind: 'list' }, origin: null });

    openWorkflowFromToast('home', 'wf-1', 'task-9');

    const page = useWorkflowsPageStore.getState();
    expect(page.pageOpen).toBe(true);
    expect(page.view).toEqual({ kind: 'workflow', homeProjectId: 'home', workflowId: 'wf-1' });
    expect(page.origin).toEqual({ kind: 'board', projectId: 'board-b' });
  });

  it('records the Agent Monitor as the origin when its in-app page shows', () => {
    useProjectStore.setState({ currentProject: { id: 'board-b', name: 'Board B' } as never });
    useWorkflowsPageStore.setState({ pageOpen: false, view: { kind: 'list' }, origin: null });
    useMonitorStore.setState({ monitorOpen: true });

    openWorkflowFromToast('home', 'wf-1', undefined);

    expect(useWorkflowsPageStore.getState().origin).toEqual({ kind: 'monitor' });
  });
});
