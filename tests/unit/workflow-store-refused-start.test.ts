/**
 * What the workflow store does when main refuses a Start (#1431), driven through the real store with
 * a hand-held bridge.
 *
 * What a user loses if this goes: a Start refused because a task started again since the detail was
 * read shows the same stale list of tasks to reset. The next confirm names the old ones, main
 * refuses again, and the owner cannot start the workflow from the dialog.
 *
 * Tier: Unit.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const harness = vi.hoisted(() => ({ addToast: vi.fn() }));
vi.mock('../../src/renderer/stores/project-store', () => ({
  useProjectStore: { getState: () => ({ currentProject: { id: 'p' } }) },
}));
vi.mock('../../src/renderer/stores/toast-store', () => ({
  useToastStore: { getState: () => ({ addToast: harness.addToast }) },
}));
vi.mock('../../src/renderer/stores/session-store', () => ({
  useSessionStore: { getState: () => ({ upsertSession: vi.fn() }) },
}));

const { useWorkflowStore } = await import('../../src/renderer/stores/workflow-store');

function installBridge(start: ReturnType<typeof vi.fn>): { start: ReturnType<typeof vi.fn>; get: ReturnType<typeof vi.fn> } {
  const get = vi.fn().mockResolvedValue({ tasks: [], links: [], startedWaiters: [] });
  const workflows = { start, get };
  (globalThis as unknown as { window: { electronAPI: { workflows: typeof workflows } } }).window = {
    electronAPI: { workflows },
  };
  return workflows;
}

beforeEach(() => {
  harness.addToast.mockClear();
  useWorkflowStore.setState({ projectId: 'p', viewProjectId: 'p', selectedWorkflowId: 'w', detail: null });
});

describe('startWorkflow refused by main', () => {
  it('returns false and reads the workflow again, so the next confirm names what is running now', async () => {
    const bridge = installBridge(vi.fn().mockRejectedValue(new Error('Starting "CSV import" resets #7. Start it again to confirm.')));

    expect(await useWorkflowStore.getState().startWorkflow([])).toBe(false);

    await vi.waitFor(() => expect(bridge.get).toHaveBeenCalledWith('p', 'w'));
    expect(bridge.start).toHaveBeenCalledWith('p', 'w', []);
  });

  it('reads nothing again after a Start that worked', async () => {
    const bridge = installBridge(vi.fn().mockResolvedValue({ countedFinished: [] }));

    expect(await useWorkflowStore.getState().startWorkflow(['t-212'])).toBe(true);

    expect(bridge.get).not.toHaveBeenCalled();
  });
});
