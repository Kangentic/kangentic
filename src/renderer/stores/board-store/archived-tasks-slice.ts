import { type StateCreator } from 'zustand';
import { i18n } from '@lingui/core';
import { msg, plural } from '@lingui/core/runtime-macro';
import type { BoardArchivedPreview, Task, TaskUnarchiveInput, TaskBulkDeleteProgress } from '../../../shared/types';
import { restoredLaneOrder } from '../../../shared/board/restore-lane-order';
import { useSessionStore } from '../session-store';
import { withoutSessionsForTasks } from '../session-store/session-index';
import { useToastStore } from '../toast-store';
import { useProjectStore } from '../project-store';
import { describeIpcError, ipcFailureToastFields } from '../../lib/ipc-error';
import { isWorkflowLockMessage } from '../../utils/board-workflow';
import { boardWorkflowNow, refuseRestoreIfLocked, showWorkflowRefusal } from '../../utils/workflow-refusal';
import { reportRendererFailure } from '../../utils/renderer-failure';
import { openTaskFromNotification } from '../../utils/open-task-from-notification';
import { applyStructuralSharing, keepIfSameJson } from './structural-sharing';
import { applyTaskListPayload } from './lane-pins';
import type { MoveTaskResult } from './task-slice';
import type { BoardStore } from './types';
import { sharedModuleState } from '../hmr-store-pin';

// agent-focus-ok: the only task this file opens is through a restore toast's
// card click, which is the user asking for that task. The one push it takes,
// bulk-delete progress, opens nothing.

/**
 * How many of the newest archived tasks the board hydrates for the Done
 * column's inline preview. Also the render cap in `DoneSwimlane`. The full
 * archive loads lazily only when a consumer (the Completed dialog, or a
 * detail window anchored to a deep archived task) is mounted.
 */
export const ARCHIVED_PREVIEW_LIMIT = 15;

/**
 * Collapses concurrent full-archive fetches into one round-trip. Several
 * consumers can request the full list at once (the Completed dialog mounting,
 * a deep-anchor detail window, loadBoard's out-of-band refresh, and React's
 * StrictMode double-invoking the mount effect in dev). Without this each would
 * fire its own ~1.2MB `listArchived`. This is an in-flight de-dupe, NOT a cache:
 * once the fetch resolves the flag clears, so the next call fetches fresh. It is
 * tagged with the project the fetch was started for so a different-project caller
 * never joins it and a result that resolves after a project switch is dropped
 * rather than applied to (and latched onto) the wrong project.
 */
const archivedTasksModuleState = sharedModuleState<{
  archivedFullLoad: { projectId: string | null; promise: Promise<void> } | null;
}>(
  // @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
  import.meta.hot?.data,
  'archivedTasksModuleState',
  () => ({ archivedFullLoad: null }),
);

/**
 * Fetch the archived data appropriate to the current load state. When the full
 * archive is already loaded (a viewer is open), refetch the full list so the
 * open dialog reconciles against agent-driven archives; otherwise fetch only
 * the cheap newest-N preview. Reads the flag again once the preview answers. A
 * viewer can load the full archive while it is in flight, and applying the
 * preview then would leave that viewer showing the newest few cards. Exported
 * for reconcile call sites in `task-slice.ts`. Deliberately NOT named
 * `load*`/`sync*` so the HMR re-sync method scan (`hmr-resync.test.ts`) never
 * treats it as a store load method.
 */
export async function fetchArchivedReconcile(
  isFullyLoaded: () => boolean,
): Promise<BoardArchivedPreview> {
  if (!isFullyLoaded()) {
    const preview = await window.electronAPI.tasks.listArchivedPreview(ARCHIVED_PREVIEW_LIMIT);
    if (!isFullyLoaded()) return preview;
  }
  const tasks = await window.electronAPI.tasks.listArchived();
  return { tasks, totalCount: tasks.length, olderLabelCounts: [], olderCountByBoard: {} };
}

/** The store fields that describe the Done cards the board holds. They are one fact, so they are written together. */
type HeldArchive = Pick<ArchivedTasksSlice, 'archivedTasks' | 'archivedTotalCount' | 'olderLabelCounts' | 'olderCountByBoard' | 'archivedFullyLoaded'>;

/** A fetched archive payload as a store patch, reusing the held rows and counts that did not change. */
export function applyArchivePayload(state: HeldArchive, payload: BoardArchivedPreview): Omit<HeldArchive, 'archivedFullyLoaded'> {
  return {
    archivedTasks: applyStructuralSharing(state.archivedTasks, payload.tasks),
    archivedTotalCount: payload.totalCount,
    olderLabelCounts: keepIfSameJson(state.olderLabelCounts, payload.olderLabelCounts),
    olderCountByBoard: keepIfSameJson(state.olderCountByBoard, payload.olderCountByBoard),
  };
}

/** The held archive before an optimistic change, for `restoreArchive` to put back. */
export function snapshotArchive(state: HeldArchive): HeldArchive {
  const { archivedTasks, archivedTotalCount, olderLabelCounts, olderCountByBoard, archivedFullyLoaded } = state;
  return { archivedTasks, archivedTotalCount, olderLabelCounts, olderCountByBoard, archivedFullyLoaded };
}

/**
 * Undo an optimistic change after its IPC failed. A full archive that loaded
 * while the IPC ran is kept. It came from main and still holds the rows, and
 * putting the preview back would leave an open Completed dialog, which loads
 * the archive only on mount, showing the newest few cards.
 */
export function restoreArchive(state: HeldArchive, snapshot: HeldArchive): Partial<HeldArchive> {
  return state.archivedFullyLoaded && !snapshot.archivedFullyLoaded ? {} : snapshot;
}

/** The restore toast's body: `"Fix login" is back in Planning.` */
function restoredTaskMessage(taskTitle: string, columnName: string | undefined): string {
  return columnName
    ? i18n._(msg`"${{ taskTitle }}" is back in ${{ columnName }}.`)
    : i18n._(msg`"${{ taskTitle }}" is back on the board.`);
}

/** A bulk restore toast's body: `3 tasks are back in Planning.` */
function restoredTasksMessage(taskCount: number, columnName: string | undefined): string {
  return columnName
    ? i18n._(msg`${plural({ taskCount }, { one: msg`# task is back in ${{ columnName }}.`, other: msg`# tasks are back in ${{ columnName }}.` })}`)
    : i18n._(msg`${plural({ taskCount }, { one: '# task is back on the board.', other: '# tasks are back on the board.' })}`);
}

/** The body of the toast a started or resumed agent raises: `"Fix login" is running.` */
function agentRunningMessage(taskTitle: string): string {
  return i18n._(msg`"${{ taskTitle }}" is running.`);
}

export interface ArchivedTasksSlice {
  /** "What we have": the newest-N preview, or the full archive once loaded. */
  archivedTasks: Task[];
  /** Authoritative total archived count, source of truth for every header/badge. */
  archivedTotalCount: number;
  /**
   * How many Done cards missing from `archivedTasks` carry each label. Empty
   * once the full archive is loaded. Written in the same `set()` as every
   * archive payload and every rollback, or a card's labels count twice or not
   * at all. An optimistic edit touches held rows only, so it leaves this alone.
   */
  olderLabelCounts: BoardArchivedPreview['olderLabelCounts'];
  /** How many Done cards missing from `archivedTasks` each board has. Written with `olderLabelCounts`, for the same reason. */
  olderCountByBoard: BoardArchivedPreview['olderCountByBoard'];
  /** True while `archivedTasks` holds the full archive rather than the preview. */
  archivedFullyLoaded: boolean;
  /**
   * Refcount of mounted consumers that need the FULL archive (the Completed
   * dialog, deep-anchor detail windows). While > 0, board hydration keeps the
   * full list; when it drops to 0 the next hydration downgrades to the preview.
   * Refcounted purely by mount/unmount and never reset by a project switch.
   */
  archiveViewers: number;
  /** Non-null while a bulk delete is in flight; rendered as a progress indicator. */
  bulkDeleteProgress: TaskBulkDeleteProgress | null;
  loadArchivedTasks: () => Promise<void>;
  acquireArchiveView: () => void;
  releaseArchiveView: () => void;
  archiveTask: (id: string) => void;
  /** `ok: false` when the restore was refused or did not finish. The store has already said why. */
  unarchiveTask: (input: TaskUnarchiveInput) => Promise<MoveTaskResult>;
  deleteArchivedTask: (id: string) => Promise<void>;
  bulkDeleteArchivedTasks: (ids: string[]) => Promise<void>;
  bulkUnarchiveTasks: (ids: string[], targetSwimlaneId: string) => Promise<void>;
}

export const createArchivedTasksSlice: StateCreator<BoardStore, [], [], ArchivedTasksSlice> = (set, get) => ({
  archivedTasks: [],
  archivedTotalCount: 0,
  olderLabelCounts: [],
  olderCountByBoard: {},
  archivedFullyLoaded: false,
  archiveViewers: 0,
  bulkDeleteProgress: null,

  loadArchivedTasks: async () => {
    const projectId = useProjectStore.getState().currentProject?.id ?? null;
    // Join an in-flight fetch for the SAME project instead of starting a
    // redundant one (see archivedFullLoad).
    const inFlightLoad = archivedTasksModuleState.archivedFullLoad;
    if (inFlightLoad && inFlightLoad.projectId === projectId) return inFlightLoad.promise;
    const promise = window.electronAPI.tasks.listArchived()
      .then((fullList) => {
        // Drop a result that resolved after a project switch: applying project
        // A's archive to project B (and latching archivedFullyLoaded) would show
        // the wrong data and suppress B's own correctly-scoped load.
        if ((useProjectStore.getState().currentProject?.id ?? null) !== projectId) return;
        // Structural sharing keeps the preview objects' identity when the full
        // list lands, so their already-mounted TaskCards don't churn.
        set((state) => ({
          ...applyArchivePayload(state, { tasks: fullList, totalCount: fullList.length, olderLabelCounts: [], olderCountByBoard: {} }),
          archivedFullyLoaded: true,
        }));
      })
      .finally(() => {
        // Clear the marker only if it is still ours (a project switch mid-flight
        // may have replaced it).
        if (archivedTasksModuleState.archivedFullLoad?.promise === promise) archivedTasksModuleState.archivedFullLoad = null;
      });
    archivedTasksModuleState.archivedFullLoad = { projectId, promise };
    return promise;
  },

  acquireArchiveView: () => {
    set((state) => ({ archiveViewers: state.archiveViewers + 1 }));
  },

  releaseArchiveView: () => {
    set((state) => ({ archiveViewers: Math.max(0, state.archiveViewers - 1) }));
  },

  archiveTask: (id) => {
    // Optimistic: move from tasks to archivedTasks
    set((s) => {
      const task = s.tasks.find((t) => t.id === id);
      if (!task) return s;
      const archived = { ...task, archived_at: new Date().toISOString() };
      // Prepend keeps the newly-archived card at the front of the preview (it is
      // the newest by archived_at). DoneSwimlane slices to ARCHIVED_PREVIEW_LIMIT,
      // so a transient 16th preview entry is harmless.
      return {
        tasks: s.tasks.filter((t) => t.id !== id),
        archivedTasks: [archived, ...s.archivedTasks],
        archivedTotalCount: s.archivedTotalCount + 1,
      };
    });
  },

  unarchiveTask: async (input) => {
    const previousTasks = get().tasks;
    const previousArchive = snapshotArchive(get());
    const archivedRecord = previousArchive.archivedTasks.find((t) => t.id === input.id);
    if (!archivedRecord) {
      // Restored or deleted somewhere else while the control that asked was still on screen.
      useToastStore.getState().addToast({
        title: i18n._(msg`Couldn't restore task`),
        message: i18n._(msg`This task is no longer available.`),
        variant: 'error',
      });
      return { ok: false };
    }

    const targetLane = get().swimlanes.find((lane) => lane.id === input.targetSwimlaneId);
    // A restore is a move out of Done: a running workflow's card reopens
    // anywhere but To Do. Every restore path (drop, menu, Completed dialog,
    // task detail) asks here, before anything moves.
    if (refuseRestoreIfLocked(archivedRecord, targetLane)) return { ok: false };
    const targetLaneTasks = previousTasks
      .filter((task) => task.swimlane_id === input.targetSwimlaneId)
      .sort((firstTask, secondTask) => firstTask.position - secondTask.position);
    // Main places the card at an index inside the lane, or last, and writes the
    // lane's order back as dense positions (TASK_UNARCHIVE). The optimistic
    // placement takes the same order from the same rule, so a lane whose
    // positions have gaps (0, 5, 9) shows the card where main will put it.
    const restoredOrder = restoredLaneOrder(
      targetLaneTasks.map((task) => task.id),
      input.id,
      input.position,
    );
    const restoredPositions = new Map(restoredOrder.map((taskId, index) => [taskId, index]));
    const optimisticTask: Task = {
      ...archivedRecord,
      archived_at: null,
      swimlane_id: input.targetSwimlaneId,
      position: restoredPositions.get(input.id) ?? targetLaneTasks.length,
    };

    // Symmetric optimistic update: insert into tasks[] and remove from
    // archivedTasks[] in one set() so the card is continuously present in
    // some list. Without this, dnd-kit's DragOverlay has no handoff target
    // during the IPC window and animates back to Done. The lane's cards are
    // renumbered in the same set(), so the restored card sorts into its slot
    // rather than tying with the card already there.
    set((state) => ({
      tasks: [
        ...state.tasks.map((task) => {
          const restoredPosition = restoredPositions.get(task.id);
          return restoredPosition === undefined || restoredPosition === task.position
            ? task
            : { ...task, position: restoredPosition };
        }),
        optimisticTask,
      ],
      archivedTasks: state.archivedTasks.filter((t) => t.id !== input.id),
      archivedTotalCount: Math.max(0, state.archivedTotalCount - 1),
    }));

    // Backend always attempts resume first on unarchive from Done; if no
    // suspended session record exists it falls back to fresh spawn. Either
    // way the badge should appear immediately to match moveTask's UX.
    if (targetLane?.auto_spawn) {
      useSessionStore.getState().setSpawnProgress(input.id, i18n._(msg`Resuming agent...`));
    }

    // Restoring into To Do is a full reset (the backend tears the session down
    // in TASK_UNARCHIVE), so drop the record here too - same optimistic eviction
    // moveTask does for a todo-role target. Without it the card renders the
    // suspended session from the move into Done as "Paused" until the backend
    // push lands, and `withoutSessionsForTasks` is what keeps `_sessionByTaskId`
    // from being left pointing a live task at a dead session.
    if (targetLane?.role === 'todo') {
      useSessionStore.setState((state) => withoutSessionsForTasks(state.sessions, input.id));
    }

    // Read once, at interaction time: the restore and a click on its toasts
    // both name the project the user restored the task in.
    const restoreProjectId = useProjectStore.getState().currentProject?.id ?? null;
    const openRestoredTask = restoreProjectId !== null
      ? () => openTaskFromNotification(restoreProjectId, input.id)
      : undefined;
    try {
      await window.electronAPI.tasks.unarchive(input, restoreProjectId);

      const [nextTasks, archivedReconcile] = await Promise.all([
        window.electronAPI.tasks.list(),
        fetchArchivedReconcile(() => get().archivedFullyLoaded),
      ]);
      set((state) => ({
        ...applyTaskListPayload(state, nextTasks),
        ...applyArchivePayload(state, archivedReconcile),
      }));

      useToastStore.getState().addToast({
        title: i18n._(msg`Task restored`),
        message: restoredTaskMessage(archivedRecord.title, targetLane?.name),
        variant: 'success',
        onOpen: openRestoredTask,
      });

      // Detect if the unarchived task got a session (transition engine fired).
      // Unarchiving from Done always attempts to resume the suspended session,
      // preserving Claude's conversation history via --resume.
      const restoredTask = nextTasks.find((t) => t.id === input.id);
      if (restoredTask?.session_id) {
        useSessionStore.setState({ activeSessionId: restoredTask.session_id });
        useToastStore.getState().addToast({
          title: i18n._(msg`Agent resumed`),
          message: agentRunningMessage(restoredTask.title),
          variant: 'success',
          onOpen: openRestoredTask,
        });
      }
      return { ok: true };
    } catch (err) {
      // Reports a throw from this function's own work after the restore landed
      // (the list apply, the toasts); a rejection main saw is dropped there.
      reportRendererFailure('board', 'unarchive', err);
      // Snapshot restore for immediate visual revert, then loadBoard() to
      // reconcile against concurrent ops that may have mutated either array
      // during the await window. Matches the pattern in bulkUnarchiveTasks.
      set((state) => ({ tasks: previousTasks, ...restoreArchive(state, previousArchive) }));
      await get().loadBoard();
      // The session record was evicted optimistically BEFORE the IPC, but the
      // IPC never landed, so the backend still holds it. loadBoard() refetches
      // tasks and swimlanes only, and nothing re-adds a suspended session on its
      // own (the exit push maps over `sessions` and cannot re-insert), so
      // without this the card stays session-less until an unrelated resync.
      // Re-derived rather than snapshot-restored, so a session push that landed
      // during the await window is not clobbered.
      if (targetLane?.role === 'todo') await useSessionStore.getState().syncSessions();
      // Main's lock refused a restore the board's copy of the workflow allowed.
      const message = describeIpcError(err);
      if (isWorkflowLockMessage(message, archivedRecord, boardWorkflowNow(archivedRecord))) {
        showWorkflowRefusal(archivedRecord, message);
        return { ok: false };
      }
      useToastStore.getState().addToast({
        title: i18n._(msg`Couldn't restore task`),
        ...ipcFailureToastFields(err),
        variant: 'error',
      });
      return { ok: false };
    } finally {
      // Backend unarchive handler awaits the full spawn flow before returning,
      // so by the time we're here the session is either attached or isn't -
      // no reason to leave an optimistic "Resuming agent..." badge stuck.
      useSessionStore.getState().setSpawnProgress(input.id, null);
    }
  },

  deleteArchivedTask: async (id) => {
    // Snapshot for rollback
    const previousArchive = snapshotArchive(get());
    // Optimistic: remove from archivedTasks (decrement only when we actually
    // held the row, so a preview miss doesn't skew the count).
    set((s) => {
      const held = s.archivedTasks.some((t) => t.id === id);
      return {
        archivedTasks: s.archivedTasks.filter((t) => t.id !== id),
        archivedTotalCount: held ? Math.max(0, s.archivedTotalCount - 1) : s.archivedTotalCount,
      };
    });
    try {
      await window.electronAPI.tasks.delete(id, useProjectStore.getState().currentProject?.id ?? null);
      // Also clean up sessions in session store
      useSessionStore.setState((s) => withoutSessionsForTasks(s.sessions, id));
    } catch (err) {
      // Reports a throw from the session scrub after main deleted the task, which
      // the revert below would otherwise hide; a rejection main saw is dropped there.
      reportRendererFailure('board', 'archived_delete', err);
      // Revert optimistic removal so stale tasks don't reappear on next load
      set((state) => restoreArchive(state, previousArchive));
      useToastStore.getState().addToast({
        title: i18n._(msg`Couldn't delete task`),
        ...ipcFailureToastFields(err),
        variant: 'error',
      });
    }
  },

  bulkDeleteArchivedTasks: async (ids) => {
    const previousArchive = snapshotArchive(get());
    const idSet = new Set(ids);
    // Optimistic removal. Decrement by the number of rows we actually held, so
    // ids not present in a preview don't skew the count.
    set((state) => {
      const removedCount = state.archivedTasks.filter((task) => idSet.has(task.id)).length;
      return {
        archivedTasks: state.archivedTasks.filter((task) => !idSet.has(task.id)),
        archivedTotalCount: Math.max(0, state.archivedTotalCount - removedCount),
        bulkDeleteProgress: { completed: 0, total: ids.length, failures: [] },
      };
    });

    // Subscribe to per-task progress events so the UI can show a running
    // counter during long deletes (hundreds of tasks with worktree cleanup).
    const unsubscribe = window.electronAPI.tasks.onBulkDeleteProgress((progress) => {
      set({ bulkDeleteProgress: progress });
    });

    try {
      const result = await window.electronAPI.tasks.bulkDelete(ids, useProjectStore.getState().currentProject?.id ?? null);

      // Always clear sessions for fully-deleted tasks. Partial-failure tasks
      // still had their DB row deleted (cleanup just left worktree files
      // behind), so dropping the session is correct either way.
      useSessionStore.setState((state) => withoutSessionsForTasks(state.sessions, idSet));

      if (result.failures.length > 0) {
        // Partial success: keep the successfully deleted tasks removed from
        // the dialog, surface the failure count.
        // Every attempted task's row is gone (a failed cleanup still deletes
        // it), so the count to measure the failures against is the batch.
        const failedCount = result.failures.length;
        const worktreeCount = ids.length;
        useToastStore.getState().addToast({
          title: i18n._(msg`Some worktrees remain`),
          message: i18n._(msg`${plural({ worktreeCount }, {
            one: msg`${{ failedCount }} of # worktree could not be cleaned up.`,
            other: msg`${{ failedCount }} of # worktrees could not be cleaned up.`,
          })}`),
          variant: 'error',
        });
      }
    } catch (error) {
      // Reports a throw from this function's own work after main deleted the
      // batch (the session scrub, the partial-failure toast); a rejection main
      // saw is dropped there.
      reportRendererFailure('board', 'archived_bulk_delete', error);
      // Hard failure (IPC threw - e.g. no project open). Revert optimistic
      // removal since we can't trust any partial state.
      set((state) => restoreArchive(state, previousArchive));
      useToastStore.getState().addToast({
        title: i18n._(msg`Couldn't delete tasks`),
        ...ipcFailureToastFields(error),
        variant: 'error',
      });
    } finally {
      unsubscribe();
      set({ bulkDeleteProgress: null });
    }
  },

  bulkUnarchiveTasks: async (ids, targetSwimlaneId) => {
    // The batch restores whole or not at all, so one refused card refuses it.
    const refusalTargetLane = get().swimlanes.find((lane) => lane.id === targetSwimlaneId);
    for (const record of get().archivedTasks) {
      if (!ids.includes(record.id)) continue;
      if (refuseRestoreIfLocked(record, refusalTargetLane)) return;
    }
    const previousArchive = snapshotArchive(get());
    const idSet = new Set(ids);
    // Optimistic removal from archived. Decrement by rows actually held.
    set((state) => {
      const removedCount = state.archivedTasks.filter((task) => idSet.has(task.id)).length;
      return {
        archivedTasks: state.archivedTasks.filter((task) => !idSet.has(task.id)),
        archivedTotalCount: Math.max(0, state.archivedTotalCount - removedCount),
      };
    });
    // Same full reset as the singular path: restoring into To Do tears the
    // suspended sessions down on the backend, so drop them here too rather than
    // leaving every restored card showing "Paused" until a syncSessions() lands.
    const bulkTargetLane = get().swimlanes.find((lane) => lane.id === targetSwimlaneId);
    if (bulkTargetLane?.role === 'todo') {
      useSessionStore.setState((state) => withoutSessionsForTasks(state.sessions, idSet));
    }
    try {
      await window.electronAPI.tasks.bulkUnarchive(ids, targetSwimlaneId, useProjectStore.getState().currentProject?.id ?? null);
      // Reload tasks (sessions arrive via push-based session-changed events).
      // Through applyTaskListPayload: this used to be a bare `set({ tasks })`,
      // which skipped structural sharing (re-rendering every card) AND left an
      // in-flight move's lane pin unreconciled.
      const nextTasks = await window.electronAPI.tasks.list();
      set((state) => applyTaskListPayload(state, nextTasks));

      const targetLane = get().swimlanes.find((lane) => lane.id === targetSwimlaneId);
      useToastStore.getState().addToast({
        title: i18n._(msg`Tasks restored`),
        message: restoredTasksMessage(ids.length, targetLane?.name),
        variant: 'success',
      });
    } catch (error) {
      // Reports a throw from the list apply or the toast after the restore
      // landed; a rejection main saw is dropped there.
      reportRendererFailure('board', 'bulk_unarchive', error);
      set((state) => restoreArchive(state, previousArchive));
      await get().loadBoard();
      // Same rollback gap as the singular path: the eviction ran before the IPC
      // that never landed, and loadBoard() does not refetch sessions.
      if (bulkTargetLane?.role === 'todo') await useSessionStore.getState().syncSessions();
      useToastStore.getState().addToast({
        title: i18n._(msg`Couldn't restore tasks`),
        ...ipcFailureToastFields(error),
        variant: 'error',
      });
    }
  },
});
