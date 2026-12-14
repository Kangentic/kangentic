import type { Page } from '@playwright/test';

/**
 * Open a task's detail window in VIEW mode, with no `initialEdit`. A To Do task
 * opens on its edit form however it is opened, so the task first moves to
 * Planning, through the raw move: no agent starts in the mock, and no
 * optimistic spawn label changes which body branch renders. The board reloads
 * so the window reads the new column as it mounts.
 */
export async function moveToPlanningAndOpenInViewMode(page: Page, taskId: string): Promise<void> {
  await page.evaluate(async (id) => {
    const stores = (window as unknown as {
      __zustandStores?: {
        session?: { getState: () => { setDetailTaskId: (taskId: string | null) => void } };
        board?: { getState: () => { loadBoard: () => Promise<void> } };
      };
    }).__zustandStores;
    if (!stores?.session || !stores.board) throw new Error('session or board store not exposed on __zustandStores');
    const lanes = await window.electronAPI.swimlanes.list();
    const planning = lanes.find((lane: { name: string }) => lane.name === 'Planning');
    if (!planning) throw new Error('no Planning column');
    await window.electronAPI.tasks.move({ taskId: id, targetSwimlaneId: planning.id, targetPosition: 0 });
    await stores.board.getState().loadBoard();
    stores.session.getState().setDetailTaskId(id);
  }, taskId);
}
