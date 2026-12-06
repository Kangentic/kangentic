/**
 * showProjectBoard (the Workflows list's project chips and the canvas's Open on
 * board): leave the page for the board, opening the project first when another
 * one is current, and handing a task's window the way the project opens.
 * The stores are the seams: each is a plain state object with spies.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const stores = vi.hoisted(() => ({
  closePage: vi.fn(),
  setActiveView: vi.fn(),
  setDetailTaskId: vi.fn(),
  setPendingOpenTaskId: vi.fn(),
  openProject: vi.fn(),
  currentProject: null as { id: string } | null,
}));

vi.mock('../../src/renderer/stores/workflows-page-store', () => ({
  useWorkflowsPageStore: { getState: () => ({ close: stores.closePage }) },
}));
vi.mock('../../src/renderer/stores/board-store', () => ({
  useBoardStore: { getState: () => ({ setActiveView: stores.setActiveView }) },
}));
vi.mock('../../src/renderer/stores/session-store', () => ({
  useSessionStore: {
    getState: () => ({ setDetailTaskId: stores.setDetailTaskId, setPendingOpenTaskId: stores.setPendingOpenTaskId }),
  },
}));
vi.mock('../../src/renderer/stores/project-store', () => ({
  useProjectStore: { getState: () => ({ currentProject: stores.currentProject, openProject: stores.openProject }) },
}));

const { showProjectBoard } = await import('../../src/renderer/components/workflows/show-project-board');

describe('showProjectBoard', () => {
  beforeEach(() => {
    for (const spy of [stores.closePage, stores.setActiveView, stores.setDetailTaskId, stores.setPendingOpenTaskId, stores.openProject]) {
      spy.mockReset();
    }
    stores.currentProject = { id: 'home' };
  });

  it('leaves the page for the board without switching when the project is already current', () => {
    showProjectBoard('home', 'task-1');

    expect(stores.closePage).toHaveBeenCalledTimes(1);
    expect(stores.setActiveView).toHaveBeenCalledWith('board');
    expect(stores.openProject).not.toHaveBeenCalled();
    expect(stores.setDetailTaskId).toHaveBeenCalledWith('task-1');
    expect(stores.setPendingOpenTaskId).not.toHaveBeenCalled();
  });

  it('opens no task window for a current project when no task is named', () => {
    showProjectBoard('home');

    expect(stores.setActiveView).toHaveBeenCalledWith('board');
    expect(stores.openProject).not.toHaveBeenCalled();
    expect(stores.setDetailTaskId).not.toHaveBeenCalled();
  });

  it('opens the other project and leaves the task pending for it once it opens', async () => {
    stores.openProject.mockResolvedValue('opened');

    showProjectBoard('mobile', 'task-2');
    await Promise.resolve();
    await Promise.resolve();

    expect(stores.openProject).toHaveBeenCalledWith('mobile');
    expect(stores.setPendingOpenTaskId).toHaveBeenCalledTimes(1);
    expect(stores.setPendingOpenTaskId).toHaveBeenCalledWith('task-2');
    expect(stores.setDetailTaskId).not.toHaveBeenCalled();
  });

  it('drops the pending task when the project will not open', async () => {
    stores.openProject.mockResolvedValue('failed');

    showProjectBoard('mobile', 'task-2');
    await Promise.resolve();
    await Promise.resolve();

    expect(stores.setPendingOpenTaskId).toHaveBeenNthCalledWith(1, 'task-2');
    expect(stores.setPendingOpenTaskId).toHaveBeenLastCalledWith(null);
  });

  it('sets no pending task for a project switch that names none', async () => {
    stores.openProject.mockResolvedValue('failed');

    showProjectBoard('mobile');
    await Promise.resolve();
    await Promise.resolve();

    expect(stores.openProject).toHaveBeenCalledWith('mobile');
    expect(stores.setPendingOpenTaskId).not.toHaveBeenCalled();
  });
});
