/**
 * The Agent Monitor's implementation of `TaskDetailHostValue`.
 *
 * The board's host reads the live board / config / project stores, because its
 * task always belongs to the open project. A monitor row can belong to ANY
 * project, so this host resolves the same values from the per-project bundle
 * (`monitor.getTaskDetail`) instead, and its mutations go straight to the
 * project-stamped IPC.
 *
 * Deliberately NOT reusing the board store's actions: those apply an optimistic
 * local update to the OPEN project's task list, which for a background project's
 * task would either do nothing or corrupt the wrong board. The IPC underneath is
 * the same in both hosts (`tasks.update` / `move` / `delete` / `unarchive` and
 * `backlog.demote`, all of which take an explicit projectId per
 * .claude/rules/project-scoped-ipc.md); only the local echo differs. Here the
 * echo is a bundle refetch plus `resyncBoardAfterMonitorWrite`, because the
 * board under the monitor never sees these writes: it reloads for the open
 * project, and another project's warm snapshot is dropped.
 *
 * One bundle per open task, keyed by (projectId, taskId), refetched on the
 * monitor's own change push so a rename or column move made elsewhere lands here
 * too.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useLingui } from '@lingui/react/macro';
import { useBoardStore } from '../../stores/board-store';
import { useConfigStore } from '../../stores/config-store';
import { useMonitorStore } from '../../stores/monitor-store';
import { useToastStore } from '../../stores/toast-store';
import { ipcFailureToastFields } from '../../lib/ipc-error';
import { reportRendererFailure } from '../../utils/renderer-failure';
import { TaskDetailHostProvider } from '../dialogs/task-detail';
import type { TaskDetailHostValue } from '../dialogs/task-detail';
import type { Task, TaskDetailBundle } from '../../../shared/types';
import { resyncBoardAfterMonitorWrite } from './resync-board-after-monitor-write';

/** A hook in name and call order only: the monitor keeps no board to read a title from. */
function useNoLiveTaskTitle(): string | undefined {
  return undefined;
}

interface MonitorTaskDetailHostProps {
  projectId: string;
  taskId: string;
  /** Rendered once the bundle resolves; receives the task to hand the window. */
  children: (task: Task) => ReactNode;
  /** The task or its project is gone - the layer closes the window. */
  onUnavailable: () => void;
}

export function MonitorTaskDetailHost({
  projectId,
  taskId,
  children,
  onUnavailable,
}: MonitorTaskDetailHostProps) {
  const [bundle, setBundle] = useState<TaskDetailBundle | null>(null);
  // Any SNAPSHOT change can also mean this task changed (retitled, moved
  // column), so the bundle refetches on the snapshot generation rather than
  // polling. Deliberately NOT the `rows` identity: an activity tick on ANY
  // tracked session (in any project) replaces the rows array, so keying on it
  // fired a `getTaskDetail` round trip per cross-project activity tick for as
  // long as a detail was open. The generation only moves when the DB-resident
  // half of some row actually changed.
  const snapshotGeneration = useMonitorStore((state) => state.snapshotGeneration);
  // Surfaces over this overlay that take the keyboard: Settings, and the
  // Board Manager, which a paused task's edit form opens from its profile
  // pencil and which saves on Mod+S. The pop-out monitor loads no current
  // project, so its pencil stays disabled and this flag stays false there.
  // The Command Terminal panel is not one: it is never up with the Monitor
  // (`command-terminal.md`, pages that span projects).
  const settingsOpen = useConfigStore((state) => state.settingsOpen);
  const boardManagerOpen = useBoardStore((state) => state.boardManagerOpen);

  /** Bumped per fetch so a slow response cannot overwrite a newer one: a
   *  snapshot push can re-fire the effect below while an earlier fetch is
   *  still in flight, and the older reply must not win over the newer one. */
  const requestGenerationRef = useRef(0);

  /**
   * One fetch, claimed against the generation counter. Resolves to the bundle,
   * `null` when the task or its project is gone, or `undefined` when the reply
   * is stale (a newer fetch was issued) or the API is absent, in which case the
   * caller changes nothing. Touches no state itself, so the mount effect can
   * call it directly and apply the result in its own continuation.
   */
  const fetchBundle = useCallback(async (): Promise<TaskDetailBundle | null | undefined> => {
    const api = window.electronAPI?.monitor;
    if (!api?.getTaskDetail) return undefined;
    const generation = ++requestGenerationRef.current;
    const next = await api.getTaskDetail(projectId, taskId);
    return generation === requestGenerationRef.current ? next : undefined;
  }, [projectId, taskId]);

  const applyBundle = useCallback((next: TaskDetailBundle | null | undefined) => {
    if (next === undefined) return;
    if (next === null) {
      onUnavailable();
      return;
    }
    setBundle(next);
  }, [onUnavailable]);

  const refresh = useCallback(async () => {
    try {
      applyBundle(await fetchBundle());
    } catch (error) {
      console.error('[monitor] Failed to load task detail bundle:', error);
      reportRendererFailure('monitor', 'task_detail_bundle', error);
    }
  }, [fetchBundle, applyBundle]);

  useEffect(() => {
    fetchBundle()
      .then(applyBundle)
      .catch((error) => {
        console.error('[monitor] Failed to load task detail bundle:', error);
        reportRendererFailure('monitor', 'task_detail_bundle', error);
      });
    // Invalidate this fetch on unmount / re-fire, so a reply that lands after the
    // host has moved to another task cannot call setBundle or onUnavailable.
    return () => { requestGenerationRef.current += 1; };
  }, [fetchBundle, applyBundle, snapshotGeneration]);

  /**
   * What the surface calls after any write, its own seams and the writes it
   * makes around the host (switch branch, update from base, resolve PR): the
   * bundle refetch, and the one board resync per write.
   */
  const refreshAfterWrite = useCallback(async () => {
    resyncBoardAfterMonitorWrite(projectId);
    await refresh();
  }, [projectId, refresh]);

  if (!bundle) return null;
  return (
    <MonitorTaskDetailHostValue bundle={bundle} refresh={refreshAfterWrite} shortcutsSuppressed={boardManagerOpen || settingsOpen}>
      {children}
    </MonitorTaskDetailHostValue>
  );
}

/**
 * The host value, built from a resolved bundle. A separate component so the
 * fetch state above stays out of the memo: `refresh` reaches the generation
 * ref, and React's compiler rules treat an object holding a ref-reading
 * function as a ref read wherever render inspects it. Here `refresh` is a
 * prop, the bundle is never null, and render inspects nothing.
 */
function MonitorTaskDetailHostValue({
  bundle,
  refresh,
  shortcutsSuppressed,
  children,
}: {
  bundle: TaskDetailBundle;
  refresh: () => Promise<void>;
  shortcutsSuppressed: boolean;
  children: (task: Task) => ReactNode;
}) {
  const { t } = useLingui();
  const value = useMemo<TaskDetailHostValue>(() => {
    return {
      projectId: bundle.projectId,
      projectPath: bundle.projectPath,
      defaultAgent: bundle.defaultAgent,
      swimlanes: bundle.swimlanes,
      boards: bundle.boards,
      shortcuts: bundle.shortcuts,
      // `agentExecution` is defaulted here the way the board host defaults it
      // from its config store: `useBranchConfig` indexes it without a guard, so
      // a bundle that arrives without it throws through the whole detail tree.
      config: { ...bundle.config, agentExecution: bundle.config.agentExecution ?? {} },
      // `refresh` is the host's refresh-after-write: the bundle refetch plus the
      // board resync (see MonitorTaskDetailHost).
      updateTask: async (input) => {
        const updated = await window.electronAPI.tasks.update(input, bundle.projectId);
        await refresh();
        return updated;
      },
      // No bundle is left to refetch for a deleted or demoted task, so these two
      // resync the board directly.
      deleteTask: async (id) => {
        try {
          await window.electronAPI.tasks.delete(id, bundle.projectId);
        } catch (error) {
          // Toasted here and thrown on, as the board store's delete does.
          useToastStore.getState().addToast({
            title: t`Couldn't delete task`,
            ...ipcFailureToastFields(error),
            variant: 'error',
          });
          throw error;
        } finally {
          resyncBoardAfterMonitorWrite(bundle.projectId);
        }
      },
      sendToBacklog: async (taskId) => {
        try {
          await window.electronAPI.backlog.demote({ taskId }, bundle.projectId);
        } finally {
          resyncBoardAfterMonitorWrite(bundle.projectId);
        }
      },
      // Refreshed whichever way the move or restore settles: either can commit and
      // then fail, and the board must still learn the committed half.
      moveTask: async (input) => {
        try {
          await window.electronAPI.tasks.move(input, bundle.projectId);
        } finally {
          await refresh();
        }
        return { ok: true };
      },
      unarchiveTask: async (input) => {
        try {
          await window.electronAPI.tasks.unarchive(input, bundle.projectId);
        } finally {
          await refresh();
        }
        return { ok: true };
      },
      // No optimistic archive echo: there is no local list to remove it from.
      archiveTask: () => {},
      updateAttachmentCount: () => {},
      refresh,
      // Only the board owns a move-confirmation dialog.
      isMoveConfirmPending: () => false,
      // Settings or the Board Manager over the monitor takes the keyboard.
      shortcutsSuppressed,
      // The conversation viewer opens on the board layer, under this overlay.
      canOpenConversation: false,
      // The Column Manager mounts on that same board layer.
      openColumnManager: null,
      // The bundle holds this one task, so no row has a live title to prefer.
      useLiveTaskTitle: useNoLiveTaskTitle,
    };
  }, [bundle, refresh, shortcutsSuppressed, t]);

  return <TaskDetailHostProvider value={value}>{children(bundle.task)}</TaskDetailHostProvider>;
}
