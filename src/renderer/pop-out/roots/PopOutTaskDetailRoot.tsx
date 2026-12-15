import { useEffect, useState } from 'react';
import { Trans } from '@lingui/react/macro';
import { StickyNote } from 'lucide-react';
import { CenteredSpinner } from '../../components/CenteredSpinner';
import { MonitorDetailContent } from '../../components/monitor/MonitorDetailLayer';
import { translateText } from '../../i18n/translate';
import { useSessionStore } from '../../stores/session-store';
import { findSessionForTask } from '../../stores/session-store/session-index';
import { selectMountedShellPaneKey, shellPaneSessionIdsFromKey } from '../../stores/session-store/shell-pane-slice';
import { setDetailViewSaveProject, flushAllDetailViewSaves } from '../../stores/session-store/task-changes-panel-slice';
import { syncFocusedTerminals } from '../../utils/focused-terminals';
import { closeThisWindow } from '../../utils/window-closing';
import { monitorWindowManager, WindowManagerLayer } from '../../window-manager';
import type { WindowManagerLayerOptions } from '../../window-manager/context';
import { DEFAULT_MIN_HEIGHT_PX, DEFAULT_MIN_WIDTH_PX } from '../../window-manager/dnd/useWindowResize';
import { POP_OUT_SURFACES, resolveSurfaceTitle, type PopOutTaskDetailParams } from '../../../shared/pop-out/pop-out';
import type { Task } from '../../../shared/types';
import { PopOutTitleBar } from '../PopOutTitleBar';
import { usePopOutTaskRow } from '../use-pop-out-task-row';
import { useTaskPopOutOwnership } from '../useTaskPopOutOwnership';

const LAYER_OPTIONS: WindowManagerLayerOptions = {
  minSize: { width: DEFAULT_MIN_WIDTH_PX, height: DEFAULT_MIN_HEIGHT_PX },
  ownsOsWindow: true,
  // The Monitor's content reads a task by project and id, whichever board is open. Closing it
  // closes this window: there is nothing behind it, so no exit plays over an empty frame.
  renderTaskDetail: (input) => <MonitorDetailContent key={input.windowId} {...input} requestClose={closeThisWindow} />,
};

/** Load the task's saved view, then put what the button carried over it. */
function loadTaskView(task: Task, params: PopOutTaskDetailParams): void {
  const store = useSessionStore.getState();
  if (store.hydratedDetailViewTasks.has(task.id)) return;
  setDetailViewSaveProject(params.projectId);
  store.hydrateDetailViewStateForTasks([task]);
  if (params.artifactId) {
    store.setArtifactsSelected(task.id, params.artifactId);
    if (params.place) store.setArtifactsPlace(task.id, params.place);
    if (params.version !== undefined) {
      store.setArtifactsShowVersion(task.id, { artifactId: params.artifactId, version: params.version });
    }
  }
  if (!params.artifactsView) return;
  if (!useSessionStore.getState().artifactsOpenTasks.has(task.id)) store.toggleArtifactsOpen(task.id);
  // The user's own navigation, so a To Do task shows the view rather than its form.
  useSessionStore.setState({ artifactsViewRequest: { taskId: task.id } });
}

/**
 * A task in a window of its own (#1457), opened from its header and opening on the view that
 * window showed. It is the whole task detail, with every view the task's window has.
 *
 * It borrows the Agent Monitor's window store. This renderer mounts no Monitor, so the store holds
 * this one task, under the same project and task anchor. The task's own header is the title bar.
 */
export function PopOutTaskDetailRoot({ params }: { params: PopOutTaskDetailParams }) {
  const { projectId, taskId } = params;
  const { task, loading } = usePopOutTaskRow(projectId, taskId);
  const viewLoaded = useSessionStore((state) => state.hydratedDetailViewTasks.has(taskId));
  useEffect(() => {
    if (task) loadTaskView(task, params);
  }, [task, params]);
  useTaskPopOutOwnership(projectId, taskId, viewLoaded);
  const mounted = monitorWindowManager.store((state) => Object.keys(state.windows).length > 0);

  // A close that comes from outside (the OS, or the task reaching Done) reaches this page only as an unload.
  useEffect(() => {
    window.addEventListener('beforeunload', flushAllDetailViewSaves);
    return () => window.removeEventListener('beforeunload', flushAllDetailViewSaves);
  }, []);

  // Main streams a session's bytes only to the windows that name it, and nothing else here does:
  // the task's agent, and every standalone terminal (the Artifacts view's agent bar, the shell pane).
  const agentSessionId = useSessionStore((state) => findSessionForTask(state.sessions, taskId)?.id ?? null);
  const standaloneTerminals = useSessionStore((state) => selectMountedShellPaneKey(state.mountedShellPanes));
  useEffect(() => {
    const focusedIds = new Set(shellPaneSessionIdsFromKey(standaloneTerminals));
    if (agentSessionId) focusedIds.add(agentSessionId);
    syncFocusedTerminals(focusedIds);
    void window.electronAPI.sessions.setFocused([...focusedIds]);
  }, [agentSessionId, standaloneTerminals]);

  const [host, setHost] = useState<HTMLElement | null>(null);

  if (!mounted) {
    return (
      <>
        <PopOutTitleBar icon={StickyNote} title={translateText(resolveSurfaceTitle(POP_OUT_SURFACES['task-detail'], params))} />
        {loading || task ? <CenteredSpinner testId="popout-task-loading" /> : (
          <div className="flex flex-1 items-center justify-center text-sm text-fg-disabled" data-testid="popout-task-gone">
            <Trans>This task is no longer on the board</Trans>
          </div>
        )}
      </>
    );
  }
  return (
    <div ref={setHost} className="relative flex-1 min-h-0" data-testid="popout-task-detail">
      {host && (
        <WindowManagerLayer
          manager={monitorWindowManager}
          layer={LAYER_OPTIONS}
          portalHostId="task-pop-out-layer-root"
          portalHost={host}
          overlayTestId="task-pop-out-overlay"
          overlayClassName="absolute inset-0"
        />
      )}
    </div>
  );
}
