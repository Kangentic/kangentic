/**
 * The Workflows page's store: which workflow the page shows, and the task windows
 * that live only while that workflow stays open. Every entry point that opens a
 * workflow comes through `openWorkflow`, and while the page is detached into its
 * own window that call raises the window instead of opening a second page here.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const popOutFocus = vi.fn<(kind: string, params: Record<string, unknown>) => Promise<void>>().mockResolvedValue(undefined);

(globalThis as Record<string, unknown>).window = {
  electronAPI: { popOut: { focus: popOutFocus } },
};

import { useWorkflowsPageStore } from '../../src/renderer/stores/workflows-page-store';
import { useWorkflowStore } from '../../src/renderer/stores/workflow-store';
import { usePopOutStore } from '../../src/renderer/stores/pop-out-store';
import { workflowsWindowManager } from '../../src/renderer/window-manager/store/window-store';
import { popOutInstanceKey } from '../../src/shared/pop-out/pop-out';
import { useMonitorStore } from '../../src/renderer/stores/monitor-store';
import { useProjectStore } from '../../src/renderer/stores/project-store';
import { currentWorkflowOrigin } from '../../src/renderer/components/workflows/workflow-origin';

const selectWorkflow = vi.fn();

function openTaskWindow(anchor: string): void {
  workflowsWindowManager.store.getState().openWindow({ kind: 'task-detail', anchor, sessionId: null, title: anchor });
}

const windowCount = (): number => Object.keys(workflowsWindowManager.store.getState().windows).length;

beforeEach(() => {
  vi.clearAllMocks();
  selectWorkflow.mockReset();
  useWorkflowStore.setState({ selectWorkflow });
  usePopOutStore.setState({ openInstanceKeys: {} });
  workflowsWindowManager.store.setState({ windows: {}, order: [], focusedWindowId: null });
  useWorkflowsPageStore.setState({ pageOpen: false, view: { kind: 'list' }, origin: null });
});

describe('origin (where the breadcrumb goes back to)', () => {
  it('openWorkflow keeps the origin it is given', () => {
    useWorkflowsPageStore.getState().openWorkflow('home', 'wf-1', 'task-7', { kind: 'board', projectId: 'proj-a' });

    expect(useWorkflowsPageStore.getState().origin).toEqual({ kind: 'board', projectId: 'proj-a' });
  });

  it('an open with no origin forgets the last one', () => {
    useWorkflowsPageStore.getState().openWorkflow('home', 'wf-1', null, { kind: 'monitor' });

    useWorkflowsPageStore.getState().openWorkflow('home', 'wf-2');

    expect(useWorkflowsPageStore.getState().origin).toBeNull();
  });

  it('showList forgets it, so a later rail restore shows a project crumb', () => {
    useWorkflowsPageStore.getState().openWorkflow('home', 'wf-1', null, { kind: 'board', projectId: 'proj-a' });

    useWorkflowsPageStore.getState().showList();

    expect(useWorkflowsPageStore.getState().origin).toBeNull();
  });

  it('close forgets it too, and open after close does not bring it back', () => {
    useWorkflowsPageStore.getState().openWorkflow('home', 'wf-1', null, { kind: 'monitor' });

    useWorkflowsPageStore.getState().close();
    useWorkflowsPageStore.getState().open();

    const state = useWorkflowsPageStore.getState();
    expect(state.origin).toBeNull();
    expect(state.view).toEqual({ kind: 'workflow', homeProjectId: 'home', workflowId: 'wf-1' });
  });
});

describe('currentWorkflowOrigin', () => {
  beforeEach(() => {
    useMonitorStore.setState({ monitorOpen: false });
    useProjectStore.setState({ currentProject: null });
  });

  const project = { id: 'proj-a', name: 'kangentic', path: '/mock/kangentic' } as unknown as NonNullable<ReturnType<typeof useProjectStore.getState>['currentProject']>;

  it('is the open project\'s board when no page covers it', () => {
    useProjectStore.setState({ currentProject: project });

    expect(currentWorkflowOrigin()).toEqual({ kind: 'board', projectId: 'proj-a' });
  });

  it('is the Agent Monitor while its in-app page shows', () => {
    useProjectStore.setState({ currentProject: project });
    useMonitorStore.setState({ monitorOpen: true });

    expect(currentWorkflowOrigin()).toEqual({ kind: 'monitor' });
  });

  it('is the board when the Monitor is in a window of its own', () => {
    useProjectStore.setState({ currentProject: project });
    useMonitorStore.setState({ monitorOpen: true });
    usePopOutStore.getState().setOpen([popOutInstanceKey('monitor', {})]);

    expect(currentWorkflowOrigin()).toEqual({ kind: 'board', projectId: 'proj-a' });
  });

  it('is null from the Workflows page itself', () => {
    useProjectStore.setState({ currentProject: project });
    useWorkflowsPageStore.setState({ pageOpen: true });

    expect(currentWorkflowOrigin()).toBeNull();
  });

  it('is null with no project open', () => {
    expect(currentWorkflowOrigin()).toBeNull();
  });
});

describe('openWorkflow', () => {
  it('opens the page on the workflow and selects it with the task key', () => {
    useWorkflowsPageStore.getState().openWorkflow('home', 'wf-1', 'task-7');

    const state = useWorkflowsPageStore.getState();
    expect(state.pageOpen).toBe(true);
    expect(state.view).toEqual({ kind: 'workflow', homeProjectId: 'home', workflowId: 'wf-1' });
    expect(selectWorkflow).toHaveBeenCalledWith('home', 'wf-1', 'task-7');
  });

  it('selects with no task key when none is given', () => {
    useWorkflowsPageStore.getState().openWorkflow('home', 'wf-1');

    expect(selectWorkflow).toHaveBeenCalledWith('home', 'wf-1', null);
  });

  it('drops the task windows when it opens a different workflow', () => {
    useWorkflowsPageStore.getState().openWorkflow('home', 'wf-1');
    openTaskWindow('home:task-a');
    expect(windowCount()).toBe(1);

    useWorkflowsPageStore.getState().openWorkflow('home', 'wf-2');

    expect(windowCount()).toBe(0);
  });

  it('drops them when the same workflow id is on another home project', () => {
    useWorkflowsPageStore.getState().openWorkflow('home', 'wf-1');
    openTaskWindow('home:task-a');

    useWorkflowsPageStore.getState().openWorkflow('other', 'wf-1');

    expect(windowCount()).toBe(0);
  });

  it('keeps the task windows when it opens the workflow already open', () => {
    useWorkflowsPageStore.getState().openWorkflow('home', 'wf-1');
    openTaskWindow('home:task-a');

    useWorkflowsPageStore.getState().openWorkflow('home', 'wf-1', 'task-a');

    expect(windowCount()).toBe(1);
  });

  it('raises the detached Workflows window and changes nothing here', () => {
    usePopOutStore.getState().setOpen([popOutInstanceKey('workflows', {})]);
    useWorkflowsPageStore.setState({ pageOpen: false, view: { kind: 'list' } });
    openTaskWindow('home:task-a');

    useWorkflowsPageStore.getState().openWorkflow('home', 'wf-1', 'task-a');

    expect(popOutFocus).toHaveBeenCalledTimes(1);
    expect(popOutFocus).toHaveBeenCalledWith('workflows', {});
    const state = useWorkflowsPageStore.getState();
    expect(state.pageOpen).toBe(false);
    expect(state.view).toEqual({ kind: 'list' });
    expect(selectWorkflow).not.toHaveBeenCalled();
    expect(windowCount()).toBe(1);
  });
});

describe('close, open and showList', () => {
  it('close drops the windows and keeps the view', () => {
    useWorkflowsPageStore.getState().openWorkflow('home', 'wf-1');
    openTaskWindow('home:task-a');

    useWorkflowsPageStore.getState().close();

    const state = useWorkflowsPageStore.getState();
    expect(state.pageOpen).toBe(false);
    expect(state.view).toEqual({ kind: 'workflow', homeProjectId: 'home', workflowId: 'wf-1' });
    expect(windowCount()).toBe(0);
  });

  it('open after close selects the workflow that was kept', () => {
    useWorkflowsPageStore.getState().openWorkflow('home', 'wf-1');
    useWorkflowsPageStore.getState().close();
    selectWorkflow.mockClear();

    useWorkflowsPageStore.getState().open();

    expect(useWorkflowsPageStore.getState().pageOpen).toBe(true);
    expect(selectWorkflow).toHaveBeenCalledWith('home', 'wf-1');
  });

  it('open on the list selects nothing', () => {
    useWorkflowsPageStore.getState().open();

    expect(useWorkflowsPageStore.getState().pageOpen).toBe(true);
    expect(selectWorkflow).not.toHaveBeenCalled();
  });

  it('showList drops the windows, shows the list and clears the selection', () => {
    useWorkflowsPageStore.getState().openWorkflow('home', 'wf-1');
    openTaskWindow('home:task-a');
    selectWorkflow.mockClear();

    useWorkflowsPageStore.getState().showList();

    const state = useWorkflowsPageStore.getState();
    expect(state.view).toEqual({ kind: 'list' });
    expect(state.pageOpen).toBe(true);
    expect(windowCount()).toBe(0);
    expect(selectWorkflow).toHaveBeenCalledWith(null, null);
  });
});

describe('toggleFromRail', () => {
  it('opens the page when it is closed', () => {
    useWorkflowsPageStore.getState().toggleFromRail();

    expect(useWorkflowsPageStore.getState().pageOpen).toBe(true);
  });

  it('goes to the list when a workflow is open', () => {
    useWorkflowsPageStore.getState().openWorkflow('home', 'wf-1');

    useWorkflowsPageStore.getState().toggleFromRail();

    const state = useWorkflowsPageStore.getState();
    expect(state.pageOpen).toBe(true);
    expect(state.view).toEqual({ kind: 'list' });
  });

  it('does nothing on the list', () => {
    useWorkflowsPageStore.setState({ pageOpen: true, view: { kind: 'list' } });
    openTaskWindow('home:task-a');

    useWorkflowsPageStore.getState().toggleFromRail();

    expect(useWorkflowsPageStore.getState().pageOpen).toBe(true);
    expect(useWorkflowsPageStore.getState().view).toEqual({ kind: 'list' });
    expect(selectWorkflow).not.toHaveBeenCalled();
    expect(windowCount()).toBe(1);
  });
});
