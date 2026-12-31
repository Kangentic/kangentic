/**
 * What the left panel says after a board write (GitHub #1075). What a user loses
 * if this breaks: a rename or a new order their team never gets, with nothing on
 * screen, or a delete that stopped half way and does not say what is gone.
 */
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProjectBoardDeleteResult } from '../../src/shared/types';

const addToast = vi.fn();
vi.mock('../../src/renderer/stores/toast-store', () => ({ useToastStore: { getState: () => ({ addToast }) } }));
vi.mock('../../src/renderer/stores/config-store', () => ({ useConfigStore: { getState: () => ({ setOpenBoard: vi.fn() }) } }));
vi.mock('../../src/renderer/stores/board-store', () => ({ useBoardStore: { getState: () => ({ loadBoard: vi.fn(), showBoard: vi.fn() }) } }));
vi.mock('../../src/renderer/stores/session-lifecycle-hooks', () => ({ killTransientSessionForProject: vi.fn() }));
vi.mock('../../src/renderer/stores/project-cache', () => ({ dropProject: vi.fn() }));

const PROJECT_ID = 'project-a';
const board = (id: string, name: string) => ({ id, name, isHome: id === 'home', taskCount: 0 });
const listed = { [PROJECT_ID]: { boards: [board('home', 'Default'), board('bugs', 'Bugfix')], boardIdByTaskId: {} } };
const projectBoards = {
  list: vi.fn(async () => listed),
  rename: vi.fn(async () => ({ board: board('bugs', 'Fixes'), notSavedReason: null as string | null })),
  reorder: vi.fn(async () => ({ notSavedReason: null as string | null })),
  delete: vi.fn<() => Promise<ProjectBoardDeleteResult>>(),
};
(globalThis as Record<string, unknown>).window = { electronAPI: { projectBoards } };
afterAll(() => { delete (globalThis as Record<string, unknown>).window; });

import { useProjectStore } from '../../src/renderer/stores/project-store';
import { deleteBoard, renameBoard, reorderBoards } from '../../src/renderer/components/sidebar/project-sidebar/sidebar-board-actions';

beforeEach(() => {
  addToast.mockClear();
  projectBoards.rename.mockClear();
  useProjectStore.setState({ boardsByProject: listed, currentProject: null });
});

describe('a board write whose kangentic.json could not be written', () => {
  const NOT_SAVED = 'The file is read-only.';

  it('says so after a rename', async () => {
    projectBoards.rename.mockResolvedValueOnce({ board: board('bugs', 'Fixes'), notSavedReason: NOT_SAVED });
    await renameBoard(PROJECT_ID, 'bugs', 'Fixes');
    expect(addToast).toHaveBeenCalledWith({ title: "Couldn't update kangentic.json", message: NOT_SAVED, variant: 'warning' });
  });

  it('says so after a new order', async () => {
    projectBoards.reorder.mockResolvedValueOnce({ notSavedReason: NOT_SAVED });
    await reorderBoards(PROJECT_ID, ['bugs', 'home']);
    expect(addToast).toHaveBeenCalledWith({ title: "Couldn't update kangentic.json", message: NOT_SAVED, variant: 'warning' });
  });

  it('says nothing when it was written', async () => {
    await renameBoard(PROJECT_ID, 'bugs', 'Fixes');
    await reorderBoards(PROJECT_ID, ['bugs', 'home']);
    expect(addToast).not.toHaveBeenCalled();
  });
});

it('refuses a name another board has before it asks main, and lets a board change its own case', async () => {
  await renameBoard(PROJECT_ID, 'bugs', ' default ');
  expect(projectBoards.rename).not.toHaveBeenCalled();
  expect(addToast).toHaveBeenCalledWith({ title: "Couldn't rename board", message: 'A board named "default" already exists.', variant: 'error' });

  await renameBoard(PROJECT_ID, 'bugs', 'BUGFIX');
  expect(projectBoards.rename).toHaveBeenCalledTimes(1);
});

it.each([
  [0, 'A task was added to this board while it was being deleted.'],
  [1, 'A task was added to this board while it was being deleted. 1 task was already deleted.'],
  [3, 'A task was added to this board while it was being deleted. 3 tasks were already deleted.'],
])('says that %i tasks went when a delete stops', async (deletedTaskCount, message) => {
  projectBoards.delete.mockResolvedValueOnce({ deleted: false, block: { kind: 'tasks-added' }, deletedTaskCount });
  await deleteBoard(PROJECT_ID, 'bugs');
  expect(addToast).toHaveBeenCalledWith({ title: "Couldn't delete board", message, variant: 'error' });
});
