import { type StateCreator } from 'zustand';
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import type { Session, ShellPaneOwner } from '../../../shared/types';
import { findLiveShellPaneSession } from '../../../shared/sessions/session-owner';
import { useToastStore } from '../toast-store';
import { ipcFailureToastFields } from '../../lib/ipc-error';
import type { SessionStore } from './types';

/**
 * The shell pane (#1302): a plain shell beside a task's agent or a Command
 * Terminal's, in the right half where Changes and the Browser show.
 *
 * The pane SHOWS while its owner wants it open AND the owner has a live shell in
 * the replica. So `exit` closes the pane with no code of its own: main removes
 * the shell's row and the removal push takes it out of the replica. The next
 * Show finds no live shell and starts a fresh one. Nothing here is persisted:
 * a restart has no shell to show.
 */

/** The key the open flag and view mode are kept under: the task id, or the Command Terminal's project and slot. */
export function shellPaneEntityId(projectId: string, owner: ShellPaneOwner): string {
  return owner.kind === 'task' ? owner.taskId : `shell::${projectId}::${owner.slot}`;
}

/** The owner's live shell in the replica, if it has one. */
export function selectShellPaneSession(
  sessions: readonly Session[],
  projectId: string | null | undefined,
  owner: ShellPaneOwner | null,
): Session | null {
  if (!projectId || !owner) return null;
  return findLiveShellPaneSession(sessions, projectId, owner) ?? null;
}

/**
 * Whether the owner's shell pane counts as open: wanted AND live. A shell that
 * exited leaves its owner's flag set, and this reads it as closed.
 */
export function selectShellPaneOpen(
  state: Pick<SessionStore, 'sessions' | 'shellOpenEntities'>,
  projectId: string | null | undefined,
  owner: ShellPaneOwner,
): boolean {
  if (!projectId) return false;
  return state.shellOpenEntities.has(shellPaneEntityId(projectId, owner))
    && selectShellPaneSession(state.sessions, projectId, owner) !== null;
}

export type ShellPaneViewMode = 'split' | 'expanded';

export interface ShellPaneSlice {
  /** Entity ids (`shellPaneEntityId`) whose owner wants the shell showing. */
  shellOpenEntities: Set<string>;
  /** Split or expanded, by entity id; absent is split. */
  shellViewMode: Record<string, ShellPaneViewMode>;
  /** Hide the pane, or mark it wanted without starting anything (the side panels' exclusivity). */
  setShellOpen: (entityId: string, open: boolean) => void;
  setShellViewMode: (entityId: string, mode: ShellPaneViewMode) => void;
  /**
   * Show the owner's shell, starting one when it has none. Resolves false when
   * main refused the start, after a toast that says why.
   */
  showShell: (projectId: string, owner: ShellPaneOwner) => Promise<boolean>;
  /**
   * Shell sessions whose terminal is mounted in this renderer, counted, so the
   * focused set names them and main streams their bytes here. A count rather
   * than a flag, because a pane can mount again before the old one unmounts.
   */
  mountedShellPanes: Record<string, number>;
  registerShellPaneMount: (sessionId: string) => void;
  releaseShellPaneMount: (sessionId: string) => void;
}

/** The mounted shell sessions, as the comma-joined sorted key a selector can compare. */
export function selectMountedShellPaneKey(mountedShellPanes: Record<string, number>): string {
  return Object.keys(mountedShellPanes).sort().join(',');
}

/** The session ids a `selectMountedShellPaneKey` key names. */
export function shellPaneSessionIdsFromKey(key: string): string[] {
  return key === '' ? [] : key.split(',');
}

/** What `session-store.ts`'s HMR dispose stash keeps of this slice. */
export type PreservedShellPaneState = Pick<ShellPaneSlice, 'shellOpenEntities' | 'shellViewMode' | 'mountedShellPanes'>;

/**
 * `claimArrivalFocus` is handed in by session-store rather than imported here:
 * the arbiter reaches session-store through the window store, so an import
 * would put this slice in that cycle, and a module that loaded the slice first
 * would build the store before `createShellPaneSlice` existed.
 */
export const createShellPaneSlice = (
  preserved: PreservedShellPaneState | undefined,
  claimArrivalFocus: (sessionId: string) => void,
): StateCreator<SessionStore, [], [], ShellPaneSlice> => (set, get) => ({
  shellOpenEntities: preserved?.shellOpenEntities ?? new Set<string>(),
  shellViewMode: preserved?.shellViewMode ?? {},
  mountedShellPanes: preserved?.mountedShellPanes ?? {},

  registerShellPaneMount: (sessionId) => {
    const current = get().mountedShellPanes;
    set({ mountedShellPanes: { ...current, [sessionId]: (current[sessionId] ?? 0) + 1 } });
  },

  releaseShellPaneMount: (sessionId) => {
    const current = get().mountedShellPanes;
    const count = current[sessionId];
    if (count === undefined) return;
    const next = { ...current };
    if (count <= 1) delete next[sessionId];
    else next[sessionId] = count - 1;
    set({ mountedShellPanes: next });
  },

  setShellOpen: (entityId, open) => {
    const current = get().shellOpenEntities;
    if (current.has(entityId) === open) return;
    const next = new Set(current);
    const viewMode = { ...get().shellViewMode };
    if (open) {
      next.add(entityId);
    } else {
      next.delete(entityId);
      // Each Show starts split, as Changes does.
      delete viewMode[entityId];
    }
    set({ shellOpenEntities: next, shellViewMode: viewMode });
  },

  setShellViewMode: (entityId, mode) => {
    if ((get().shellViewMode[entityId] ?? 'split') === mode) return;
    set({ shellViewMode: { ...get().shellViewMode, [entityId]: mode } });
  },

  showShell: async (projectId, owner) => {
    const entityId = shellPaneEntityId(projectId, owner);
    // Show is the user's gesture naming the shell's terminal before it mounts, so
    // it claims arrival focus; the window's own agent terminal would win tier 2.
    const existing = selectShellPaneSession(get().sessions, projectId, owner);
    if (existing) claimArrivalFocus(existing.id);
    get().setShellOpen(entityId, true);
    if (existing) return true;
    try {
      const session = await window.electronAPI.sessions.startShell(projectId, owner);
      // A Hide during the start wins: the shell runs, and the next Show shows it.
      if (get().shellOpenEntities.has(entityId)) claimArrivalFocus(session.id);
      // Main pushes the row too; taking the answer means the pane need not wait for the push.
      get().upsertSession(session);
      return true;
    } catch (error) {
      // report-ok: main's IPC wrap reports a handler's rejection, and the toast shows the reason.
      get().setShellOpen(entityId, false);
      useToastStore.getState().addToast({
        title: i18n._(msg`Couldn't start shell`),
        ...ipcFailureToastFields(error, ''),
        variant: 'error',
      });
      return false;
    }
  },
});
