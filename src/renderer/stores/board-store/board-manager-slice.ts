import { type StateCreator } from 'zustand';
import type { BoardStore } from './types';

export interface BoardManagerSlice {
  boardManagerOpen: boolean;
  /** Lane id to preselect as the active tab. Null opens on All columns (the toolbar's Column Manager button). */
  boardManagerInitialId: string | null;

  openBoardManager: (initialId?: string | null) => void;
  closeBoardManager: () => void;
}

export const createBoardManagerSlice: StateCreator<BoardStore, [], [], BoardManagerSlice> = (set) => ({
  boardManagerOpen: false,
  boardManagerInitialId: null,

  openBoardManager: (initialId = null) => set({
    boardManagerOpen: true,
    boardManagerInitialId: initialId,
  }),

  closeBoardManager: () => set({
    boardManagerOpen: false,
    boardManagerInitialId: null,
  }),
});
