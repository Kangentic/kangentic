/**
 * What the workflow store tells the user after a Start that counted taken-in tasks as finished,
 * driven through the real store with a hand-held bridge. Their cards arrive in Done on the
 * canvas and nothing there says why, so one info toast names them. One task opens on a click.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { WorkflowStartReport } from '../../src/shared/types';

const harness = vi.hoisted(() => ({ addToast: vi.fn(), openTask: vi.fn() }));
vi.mock('../../src/renderer/stores/project-store', () => ({
  useProjectStore: { getState: () => ({ currentProject: { id: 'p' } }) },
}));
vi.mock('../../src/renderer/stores/toast-store', () => ({
  useToastStore: { getState: () => ({ addToast: harness.addToast }) },
}));
vi.mock('../../src/renderer/stores/session-store', () => ({
  useSessionStore: { getState: () => ({ upsertSession: vi.fn() }) },
}));
vi.mock('../../src/renderer/utils/open-task-from-notification', () => ({
  openTaskFromNotification: harness.openTask,
}));

const { useWorkflowStore } = await import('../../src/renderer/stores/workflow-store');

function installBridge(report: WorkflowStartReport): { start: ReturnType<typeof vi.fn> } {
  const workflows = { start: vi.fn().mockResolvedValue(report) };
  (globalThis as unknown as { window: { electronAPI: { workflows: typeof workflows } } }).window = {
    electronAPI: { workflows },
  };
  return workflows;
}

const finished = (displayId: number) => ({ projectId: 'proj-2', taskId: `task-${displayId}`, displayId });

beforeEach(() => {
  harness.addToast.mockClear();
  harness.openTask.mockClear();
  useWorkflowStore.setState({ projectId: 'p', viewProjectId: 'p', selectedWorkflowId: 'w' });
});

describe('startWorkflow', () => {
  it('raises no toast when nothing was counted as finished', async () => {
    const bridge = installBridge({ countedFinished: [] });

    expect(await useWorkflowStore.getState().startWorkflow(['t-212'])).toBe(true);

    expect(bridge.start).toHaveBeenCalledWith('p', 'w', ['t-212']);
    expect(harness.addToast).not.toHaveBeenCalled();
  });

  it('names one counted task in the singular and opens that task from the toast', async () => {
    installBridge({ countedFinished: [finished(7)] });

    await useWorkflowStore.getState().startWorkflow([]);

    expect(harness.addToast).toHaveBeenCalledTimes(1);
    const toast = harness.addToast.mock.calls[0][0];
    expect(toast).toMatchObject({ title: 'Counted 1 task as finished', message: 'Already in Done: #7.', variant: 'info' });
    expect(harness.openTask).not.toHaveBeenCalled();
    toast.onOpen();
    expect(harness.openTask).toHaveBeenCalledWith('proj-2', 'task-7');
  });

  it('names several counted tasks in one toast with no task to open', async () => {
    installBridge({ countedFinished: [finished(7), finished(9)] });

    await useWorkflowStore.getState().startWorkflow([]);

    expect(harness.addToast).toHaveBeenCalledTimes(1);
    const toast = harness.addToast.mock.calls[0][0];
    expect(toast).toMatchObject({ title: 'Counted 2 tasks as finished', message: 'Already in Done: #7, #9.', variant: 'info' });
    expect(toast.onOpen).toBeUndefined();
  });
});
