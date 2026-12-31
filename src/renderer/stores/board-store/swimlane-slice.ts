import { type StateCreator } from 'zustand';
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import type { BoardProfile, Swimlane, SwimlaneCreateInput, SwimlaneUpdateInput } from '../../../shared/types';
import { invalidateProject } from '../project-cache';
import { useToastStore } from '../toast-store';
import { ipcFailureToastFields } from '../../lib/ipc-error';
import { currentProjectId } from './current-project-id';
import { keepIfSameJson } from './structural-sharing';
import type { BoardStore } from './types';

/**
 * Whether a column write that just landed may update the store. The store holds
 * the open board's columns only, so a write for a board the user has left since
 * drops that board's cached copy instead.
 */
function mayPublishColumns(projectId: string | null): boolean {
  if (currentProjectId() === projectId) return true;
  if (projectId) invalidateProject(projectId);
  return false;
}

export interface SwimlaneSlice {
  swimlanes: Swimlane[];
  /**
   * The board's named Board Profiles (see `BoardProfile`). Empty is the normal
   * state and means every task runs the columns' own settings - the synthetic
   * "Default" profile, which is deliberately not stored.
   */
  boardProfiles: BoardProfile[];
  /**
   * Whether `boardProfiles` was read for the open board. False from a project
   * switch until its read lands, and after a read that failed. The Column
   * Manager saves the whole list, so it takes no profile edit while this is false.
   */
  boardProfilesLoaded: boolean;
  /** `projectId` on the four column writes is the board the edit was made on.
   *  Main refuses the write once another board is open. Omitted, the open project. */
  createSwimlane: (input: SwimlaneCreateInput, projectId?: string | null) => Promise<Swimlane>;
  updateSwimlane: (input: SwimlaneUpdateInput, projectId?: string | null) => Promise<Swimlane>;
  deleteSwimlane: (id: string, projectId?: string | null) => Promise<void>;
  reorderSwimlanes: (ids: string[], projectId?: string | null) => Promise<void>;
  loadBoardProfiles: () => Promise<void>;
  /** Resolves `false` when the write failed (it has already reloaded and toasted).
   *  The caller decides what a failure means for its own flow; the Column Manager
   *  folds it into the same error path as a failed column save.
   *
   *  `projectId` is the project the list was edited for, captured when the edit
   *  began. Omitted, the open project. */
  saveBoardProfiles: (profiles: BoardProfile[], projectId?: string | null) => Promise<boolean>;
}

export const createSwimlaneSlice: StateCreator<BoardStore, [], [], SwimlaneSlice> = (set, get) => ({
  swimlanes: [],
  boardProfiles: [],
  boardProfilesLoaded: false,

  loadBoardProfiles: async () => {
    // Asked for by id. Main's open project changes before the renderer's does, so
    // an unnamed read during a switch can answer for the board being opened.
    const projectId = currentProjectId();
    try {
      const boardProfiles = await window.electronAPI.boardConfig.getBoardProfiles(projectId);
      if (currentProjectId() !== projectId) return;
      // Reloaded with every board load: an unchanged list keeps its identity.
      set((state) => ({
        boardProfiles: keepIfSameJson(state.boardProfiles, boardProfiles),
        boardProfilesLoaded: true,
      }));
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection, and the last known list stays.
      // A project with no kangentic.json resolves to an empty list on the main
      // side rather than throwing, so reaching here means a genuine IPC failure.
      // Keep the last known list instead of clearing it: `loadBoard()` fires
      // this fire-and-forget as well, so a transient failure racing that call
      // would otherwise blank the ContextBar's profile pill (ProfilePicker
      // hides itself on an empty list) until the slower call resolved.
      console.warn('[boardProfiles] load failed; keeping the last known list', error);
    }
  },

  saveBoardProfiles: async (profiles, projectId = currentProjectId()) => {
    // The store holds the open board's list only. A save for a board the user
    // has left writes to that board and drops its cached copy instead.
    const isOpenProject = () => currentProjectId() === projectId;
    const dropCachedCopy = () => {
      if (projectId && !isOpenProject()) invalidateProject(projectId);
    };
    // Optimistic: the picker and Column Manager both read from the store, and a
    // failed write surfaces as a toast rather than a silently reverted edit.
    if (isOpenProject()) set({ boardProfiles: profiles });
    try {
      await window.electronAPI.boardConfig.setBoardProfiles(profiles, projectId);
      dropCachedCopy();
      return true;
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection, and the toast shows the reason.
      if (isOpenProject()) await get().loadBoardProfiles();
      dropCachedCopy();
      useToastStore.getState().addToast({
        title: i18n._(msg`Couldn't save profiles`),
        ...ipcFailureToastFields(error),
        variant: 'error',
      });
      // Reported rather than rethrown: the toast and the reload are this
      // action's job, and every caller still needs to know the write did not
      // land. Swallowing it silently let the Column Manager print "saved
      // profiles" and close on top of this very toast.
      return false;
    }
  },

  createSwimlane: async (input, projectId = currentProjectId()) => {
    const swimlane = await window.electronAPI.swimlanes.create(input, projectId);
    if (mayPublishColumns(projectId)) set((s) => ({ swimlanes: [...s.swimlanes, swimlane] }));
    return swimlane;
  },

  updateSwimlane: async (input, projectId = currentProjectId()) => {
    const swimlane = await window.electronAPI.swimlanes.update(input, projectId);
    if (mayPublishColumns(projectId)) set((s) => ({ swimlanes: s.swimlanes.map((l) => (l.id === swimlane.id ? swimlane : l)) }));
    return swimlane;
  },

  deleteSwimlane: async (id, projectId = currentProjectId()) => {
    await window.electronAPI.swimlanes.delete(id, projectId);
    if (!mayPublishColumns(projectId)) return;
    set((s) => ({ swimlanes: s.swimlanes.filter((l) => l.id !== id) }));
    // The main-process delete also PRUNES this column out of the on-disk Board
    // Profiles, so our cached copy is stale the moment the IPC resolves. Re-read
    // it: the Column Manager edits a copy of `boardProfiles` and writes the
    // whole array back on save, so a stale copy would restore the dangling
    // entry the delete just removed. The agent-driven path self-heals via
    // loadBoard(); this direct path had nothing refreshing it.
    await get().loadBoardProfiles();
  },

  reorderSwimlanes: async (ids, projectId = currentProjectId()) => {
    // Optimistic update: reorder in store immediately so dnd-kit's
    // transform release sees the correct DOM order (no snap-back). Not for a
    // board the user has left, whose ids the store does not hold.
    if (currentProjectId() === projectId) {
      set((state) => {
        // The ids are one board's. The other boards' columns stay where they are in the list.
        const lanesById = new Map(state.swimlanes.map((lane) => [lane.id, lane]));
        const reordered = ids.flatMap((id, index) => {
          const lane = lanesById.get(id);
          return lane ? [{ ...lane, position: index }] : [];
        });
        const reorderedIds = new Set(reordered.map((lane) => lane.id));
        let nextIndex = 0;
        return { swimlanes: state.swimlanes.map((lane) => (reorderedIds.has(lane.id) ? reordered[nextIndex++] : lane)) };
      });
    }
    try {
      await window.electronAPI.swimlanes.reorder(ids, projectId);
      mayPublishColumns(projectId);
    } catch (err) {
      // report-ok: main's IPC wrap reports a handler's rejection, and the toast shows the reason.
      if (mayPublishColumns(projectId)) await get().loadBoard();
      useToastStore.getState().addToast({
        title: i18n._(msg`Couldn't reorder columns`),
        ...ipcFailureToastFields(err),
        variant: 'error',
      });
    }
  },
});
