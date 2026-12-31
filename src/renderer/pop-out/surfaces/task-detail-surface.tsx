import { handleArtifactsChanged } from '../../components/artifacts/artifacts-first-save';
import { showDesignGuideToast } from '../../components/artifacts/design-guide-toast';
import { enqueueEvent, enqueueSessionUpdate, enqueueUsage } from '../../lib/session-update-coalescer';
import { useConfigStore } from '../../stores/config-store';
import { useLocalArtifactsStore } from '../../stores/local-artifacts-store';
import { useMonitorStore } from '../../stores/monitor-store';
import { useProjectStore } from '../../stores/project-store';
import { useSessionStore } from '../../stores/session-store';
import { useWorkflowStore } from '../../stores/workflow-store';
import { applyAgentPaneOpen } from '../../utils/agent-pane-open';
import { closeThisWindow } from '../../utils/window-closing';
import { monitorWindowManager } from '../../window-manager';
import { requestWindowClose } from '../../window-manager/store/window-close-registry';
import { PopOutTaskDetailRoot } from '../roots/PopOutTaskDetailRoot';
import type { SurfaceDescriptor } from '../surface-registry';

/** Through the task window's own guard, so unsaved edits still ask. */
function closeTask(): void {
  const [taskWindow] = Object.values(monitorWindowManager.store.getState().windows);
  if (taskWindow) requestWindowClose(taskWindow.id);
  else closeThisWindow();
}

/**
 * A task's whole detail in a window of its own (#1457). This renderer runs no App.tsx, so it
 * follows main's pushes itself (each one declared in the kind's `channels`), and maps the session
 * ones as App.tsx does (session-replica-contract.md).
 */
export const taskDetailSurface: SurfaceDescriptor<'task-detail'> = {
  kind: 'task-detail',
  Root: PopOutTaskDetailRoot,
  ownsTitleBar: true,
  requestClose: closeTask,

  bootstrap: ({ projectId, taskId }, { signal }) => {
    // Subscribes this window to the task rows main pushes while a window asks for them, and reads
    // the first one. The task's own row refetches on each (MonitorTaskDetailHost).
    useMonitorStore.getState().open();
    // What this window reads at boot is what it reads again after a Fast Refresh.
    taskDetailSurface.hmrResync();

    const { agents, browser, localArtifacts, monitor, sessions, tasks, workflows } = window.electronAPI;
    const unsubscribers = [
      agents.onListChanged(() => void useConfigStore.getState().loadAgentList()),
      monitor.onChanged((snapshot) => useMonitorStore.getState().applySnapshot(snapshot)),
      // The workflow pane follows the task, whoever moves it. Only for a workflow a pane shows:
      // the store reads every project's workflows on a push, and nothing else here draws one.
      workflows.onChanged((changed) => {
        const workflowStore = useWorkflowStore.getState();
        if (workflowStore.watchedDetails[changed.workflowId]) workflowStore.handleChanged(changed);
      }),
      localArtifacts.onChanged((changed) => {
        if (changed.taskId === taskId) handleArtifactsChanged(changed);
      }),
      localArtifacts.onPublishEnded((ended) => useLocalArtifactsStore.getState().applyPublishEnded(ended)),
      localArtifacts.onBuildEnded((ended) => useLocalArtifactsStore.getState().applyBuildEnded(ended)),
      // The owner stays on the canvas, so the window it is in says what this task's agent changed (#1510).
      localArtifacts.onDesignGuideChanged((changed) => {
        if (changed.taskId === taskId) showDesignGuideToast(changed);
      }),
      sessions.onStatus((_sessionId, session) => {
        enqueueSessionUpdate(() => useSessionStore.getState().upsertSession(session));
      }),
      sessions.onRemoved((sessionId) => {
        enqueueSessionUpdate(() => useSessionStore.getState().removeSession(sessionId));
      }),
      sessions.onExit((sessionId, exitCode, _projectId, intentional) => {
        const current = useSessionStore.getState().sessions.find((session) => session.id === sessionId);
        if (intentional || current?.status === 'suspended') return;
        useSessionStore.getState().updateSessionStatus(sessionId, { status: 'exited', exitCode });
      }),
      sessions.onFirstOutput((sessionId) => {
        enqueueSessionUpdate(() => useSessionStore.getState().markFirstOutput(sessionId));
      }),
      sessions.onActivity((sessionId, state, reason) => {
        enqueueSessionUpdate(() => useSessionStore.getState().updateActivity(sessionId, state, reason));
      }),
      sessions.onUsage((sessionId, usage) => enqueueUsage(sessionId, usage)),
      sessions.onEvent((sessionId, event) => enqueueEvent(sessionId, event)),
      sessions.onMessageTrail?.((sessionId, entries) => {
        enqueueSessionUpdate(() => useSessionStore.getState().updateMessageTrail(sessionId, entries));
      }),
      sessions.onQueueChanged((snapshot) => useSessionStore.getState().setQueueSnapshot(snapshot)),
      tasks.onSpawnProgress((progressTaskId, label) => {
        enqueueSessionUpdate(() => useSessionStore.getState().setSpawnProgress(progressTaskId, label));
      }),
      browser.onOffscreenSurfaces?.((surfaces) => useSessionStore.getState().setBrowserOffscreenTasks(surfaces)),
      browser.onCrashedSurfaces?.((surfaces) => useSessionStore.getState().setBrowserCrashedTasks(surfaces)),
      // The agent's own Browser pane. The main window leaves this task's requests to this one
      // (useBrowserPaneRequestBridge), and the pane needs no host made for it: the task is here.
      browser.onPaneOpenRequest?.((openProjectId, openTaskId, purpose) => {
        if (openProjectId !== projectId || openTaskId !== taskId) return;
        applyAgentPaneOpen(taskId, purpose);
        useSessionStore.getState().refreshBrowserUrl(taskId);
      }),
      browser.onPaneCloseRequest?.((closeProjectId, taskIds) => {
        if (closeProjectId === projectId && taskIds.includes(taskId)) useSessionStore.getState().setBrowserOpen(taskId, false, { projectId });
      }),
    ];
    for (const unsubscribe of unsubscribers) {
      if (unsubscribe) signal.addEventListener('abort', unsubscribe);
    }
  },

  hmrResync: () => {
    void useProjectStore.getState().loadProjects();
    void useConfigStore.getState().loadConfig();
    void useConfigStore.getState().loadAgentList();
    void useMonitorStore.getState().loadSnapshot();
    void useSessionStore.getState().syncSessions();
    void useSessionStore.getState().syncQueueSnapshot();
    void useSessionStore.getState().loadBrowserOffscreenTasks();
    void useSessionStore.getState().loadBrowserCrashedTasks();
    // A save pushed while an update applied would otherwise stay missing until the next one.
    void useLocalArtifactsStore.getState().loadKnownTasks();
    // An open workflow pane reads its workflow's state from the list, and the task's steps from its own read.
    if (Object.keys(useWorkflowStore.getState().watchedDetails).length > 0) void useWorkflowStore.getState().loadAllWorkflows();
    void useWorkflowStore.getState().loadWatchedDetails();
  },

  inAppSurface: 'task-detail-window',
};
