/**
 * Unit tests for the board-manager-slice Zustand slice.
 *
 * What a user loses if this goes: the Column Manager opening on the wrong tab.
 * A column header's Edit column passes its lane id, and the toolbar's Column
 * Manager button passes none, which the dialog reads as All columns.
 */
import { describe, it, expect } from 'vitest';
import { createBoardManagerSlice } from '../../src/renderer/stores/board-store/board-manager-slice';
import type { BoardManagerSlice } from '../../src/renderer/stores/board-store/board-manager-slice';

/**
 * Build a standalone slice instance by calling the StateCreator directly with a
 * simple `set` function backed by a plain object.
 */
function buildSlice(): { getState: () => BoardManagerSlice } {
  let state: BoardManagerSlice = {} as BoardManagerSlice;

  const set = (updater: Partial<BoardManagerSlice> | ((previous: BoardManagerSlice) => Partial<BoardManagerSlice>)) => {
    const patch = typeof updater === 'function' ? updater(state) : updater;
    state = { ...state, ...patch };
  };

  // The slice creator receives (set, get, store). Only `set` is exercised here.
  const slice = createBoardManagerSlice(set as Parameters<typeof createBoardManagerSlice>[0], () => state as never, {} as never);
  state = { ...slice };

  return { getState: () => state };
}

describe('board-manager-slice', () => {
  it('starts closed with no column', () => {
    const { getState } = buildSlice();
    expect(getState().boardManagerOpen).toBe(false);
    expect(getState().boardManagerInitialId).toBeNull();
  });

  it('opens on the column it is given', () => {
    const { getState } = buildSlice();
    getState().openBoardManager('lane-abc');
    expect(getState().boardManagerOpen).toBe(true);
    expect(getState().boardManagerInitialId).toBe('lane-abc');
  });

  it('opens with no column (All columns) when given none', () => {
    const { getState } = buildSlice();
    getState().openBoardManager('lane-abc');
    getState().closeBoardManager();
    getState().openBoardManager();
    expect(getState().boardManagerOpen).toBe(true);
    expect(getState().boardManagerInitialId).toBeNull();
  });

  it('closing clears the column', () => {
    const { getState } = buildSlice();
    getState().openBoardManager('lane-xyz');
    getState().closeBoardManager();
    expect(getState().boardManagerOpen).toBe(false);
    expect(getState().boardManagerInitialId).toBeNull();
  });
});
