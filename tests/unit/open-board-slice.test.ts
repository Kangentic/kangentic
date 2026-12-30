/**
 * What the board surfaces show in a project with several boards (#1075). The
 * store holds every board, so a selector that let another board's card through
 * would draw it in no column and count it twice, and one that made a new array
 * on each read would re-render the board on every store write.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  openBoardIdOf, selectOpenBoardArchivedCount, selectOpenBoardArchivedTasks, selectOpenBoardLanes,
  selectOpenBoardTasks, selectOtherBoardTaskIds,
} from '../../src/renderer/stores/board-store/open-board-slice';
import { createBoardStore } from '../../src/renderer/stores/board-store';
import type { Swimlane, Task } from '../../src/shared/types';

function lane(id: string, boardId: string, position: number): Swimlane {
  return { id, name: id, board_id: boardId, position, role: null } as Swimlane;
}

function task(id: string, laneId: string): Task {
  return { id, title: id, swimlane_id: laneId } as Task;
}

const LANES = [lane('home-todo', 'home', 0), lane('home-done', 'home', 1), lane('bugs-todo', 'bugs', 0), lane('bugs-done', 'bugs', 1)];

function state(overrides: Partial<ReturnType<ReturnType<typeof createBoardStore>['getState']>> = {}) {
  return {
    swimlanes: LANES,
    openBoardId: 'bugs' as string | null,
    tasks: [task('home-card', 'home-todo'), task('bugs-card', 'bugs-todo')],
    lanePins: new Map(),
    archivedTasks: [task('home-old', 'home-done'), task('bugs-old', 'bugs-done')],
    archivedTotalCount: 12,
    olderCountByBoard: { home: 7, bugs: 3 },
    ...overrides,
  };
}

const idsOf = (rows: Array<{ id: string }>): string[] => rows.map((row) => row.id);

describe('the open board', () => {
  it('shows only its own columns, tasks and Done cards', () => {
    const current = state();
    expect(idsOf(selectOpenBoardLanes(current))).toEqual(['bugs-todo', 'bugs-done']);
    expect(idsOf(selectOpenBoardTasks(current))).toEqual(['bugs-card']);
    expect(idsOf(selectOpenBoardArchivedTasks(current))).toEqual(['bugs-old']);
    expect(selectOpenBoardArchivedCount(current)).toBe(4);
    expect([...selectOtherBoardTaskIds(current)]).toEqual(['home-card']);
  });

  it('is the first board when none was picked, or when the picked one was deleted', () => {
    expect(openBoardIdOf(state({ openBoardId: null }))).toBe('home');
    expect(openBoardIdOf(state({ openBoardId: 'deleted' }))).toBe('home');
    expect(openBoardIdOf(state({ swimlanes: [] }))).toBeNull();
  });

  it('counts a moving card for the board it was dropped on', () => {
    const lanePins = new Map([['home-card', { laneId: 'bugs-todo' }]]) as unknown as ReturnType<typeof state>['lanePins'];
    expect(idsOf(selectOpenBoardTasks(state({ lanePins })))).toEqual(['home-card', 'bugs-card']);
  });

  it('hands back the store\'s own arrays in a project with one board', () => {
    const current = state({ swimlanes: LANES.slice(0, 2), openBoardId: null, tasks: [task('home-card', 'home-todo')], archivedTasks: [task('home-old', 'home-done')] });
    expect(selectOpenBoardLanes(current)).toBe(current.swimlanes);
    expect(selectOpenBoardTasks(current)).toBe(current.tasks);
    expect(selectOpenBoardArchivedTasks(current)).toBe(current.archivedTasks);
    expect(selectOpenBoardArchivedCount(current)).toBe(12);
  });

  it('returns the same result until its inputs change', () => {
    const current = state();
    expect(selectOpenBoardTasks({ ...current })).toBe(selectOpenBoardTasks({ ...current }));
    const otherIds = selectOtherBoardTaskIds(current);
    // A task list with the same members, as every reload hands over.
    expect(selectOtherBoardTaskIds({ ...current, tasks: [...current.tasks] })).toBe(otherIds);
  });
});

describe('reordering one board\'s columns', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('leaves the other boards\' columns in the store', async () => {
    const reorder = vi.fn(async () => undefined);
    vi.stubGlobal('window', { electronAPI: { swimlanes: { reorder } } });
    const store = createBoardStore();
    store.setState({ swimlanes: LANES });
    await store.getState().reorderSwimlanes(['bugs-done', 'bugs-todo']);
    expect(idsOf(store.getState().swimlanes)).toEqual(['home-todo', 'home-done', 'bugs-done', 'bugs-todo']);
    expect(store.getState().swimlanes.map((entry) => entry.position)).toEqual([0, 1, 0, 1]);
  });
});
