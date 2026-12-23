import { useConfigStore } from '../../stores/config-store';
import { useProjectStore } from '../../stores/project-store';
import { useSessionStore } from '../../stores/session-store';
import { useWorkflowStore } from '../../stores/workflow-store';
import { useWorkflowsPageStore } from '../../stores/workflows-page-store';
import { PopOutWorkflowsRoot } from '../roots/PopOutWorkflowsRoot';
import type { SurfaceDescriptor } from '../surface-registry';

export const workflowsSurface: SurfaceDescriptor<'workflows'> = {
  kind: 'workflows',
  Root: PopOutWorkflowsRoot,

  bootstrap: (params, { signal }) => {
    // This window has its own store instances and runs no App.tsx, so it reads
    // what the page needs itself: the projects (names, chips, the pickers),
    // every workflow, and the sessions its agent pane and task windows show.
    void useProjectStore.getState().loadProjects();
    void useWorkflowStore.getState().loadAllWorkflows();
    void useSessionStore.getState().syncSessions();
    void useSessionStore.getState().syncQueueSnapshot();
    void useSessionStore.getState().loadBrowserOffscreenTasks();
    void useSessionStore.getState().loadBrowserCrashedTasks();
    void useConfigStore.getState().loadAgentList();

    // The workflow the main window had open, when it detached from one.
    const page = useWorkflowsPageStore.getState();
    if (params.homeProjectId && params.workflowId) page.openWorkflow(params.homeProjectId, params.workflowId);
    else page.open();

    const unsubscribers: Array<(() => void) | undefined> = [
      window.electronAPI.workflows.onChanged((changed) => useWorkflowStore.getState().handleChanged(changed)),
      window.electronAPI.agents.onListChanged(() => { void useConfigStore.getState().loadAgentList(); }),
      // A status push means a session spawned, changed or ended: re-list, as
      // the Agent Monitor's window does on its snapshot push.
      window.electronAPI.sessions.onStatus?.(() => { void useSessionStore.getState().syncSessions(); }),
      window.electronAPI.sessions.onRemoved?.((sessionId) => useSessionStore.getState().removeSession(sessionId)),
      window.electronAPI.sessions.onActivity((sessionId, state, reason) => {
        useSessionStore.getState().updateActivity(sessionId, state, reason ?? undefined);
      }),
      window.electronAPI.sessions.onFirstOutput((sessionId) => useSessionStore.getState().markFirstOutput(sessionId)),
      window.electronAPI.sessions.onQueueChanged((snapshot) => useSessionStore.getState().setQueueSnapshot(snapshot)),
      window.electronAPI.sessions.onMessageTrail?.((sessionId, entries) => {
        useSessionStore.getState().updateMessageTrail(sessionId, entries);
      }),
      window.electronAPI.browser?.onOffscreenSurfaces?.((surfaces) => useSessionStore.getState().setBrowserOffscreenTasks(surfaces)),
      window.electronAPI.browser?.onCrashedSurfaces?.((surfaces) => useSessionStore.getState().setBrowserCrashedTasks(surfaces)),
    ];
    for (const unsubscribe of unsubscribers) {
      if (unsubscribe) signal.addEventListener('abort', unsubscribe);
    }
  },

  // Pattern B for this window: every list here is main-process truth.
  hmrResync: () => {
    void useProjectStore.getState().loadProjects();
    void useWorkflowStore.getState().loadAllWorkflows();
    void useWorkflowStore.getState().loadDetail();
    void useWorkflowStore.getState().loadWatchedDetails();
    void useSessionStore.getState().syncSessions();
    void useSessionStore.getState().syncQueueSnapshot();
    void useSessionStore.getState().loadBrowserOffscreenTasks();
    void useSessionStore.getState().loadBrowserCrashedTasks();
    void useConfigStore.getState().loadAgentList();
  },

  inAppSurface: 'workflows-overlay',
};
