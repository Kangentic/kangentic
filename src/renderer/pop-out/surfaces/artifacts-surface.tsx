import { enqueueSessionUpdate } from '../../lib/session-update-coalescer';
import { useConfigStore } from '../../stores/config-store';
import { useLocalArtifactsStore } from '../../stores/local-artifacts-store';
import { useProjectStore } from '../../stores/project-store';
import { useSessionStore } from '../../stores/session-store';
import { PopOutArtifactsRoot } from '../roots/PopOutArtifactsRoot';
import type { SurfaceDescriptor } from '../surface-registry';

/**
 * A task's Artifacts view in a window of its own (#1370). This renderer runs no
 * App.tsx, so it follows the artifacts push itself (declared in the kind's
 * `channels`) and reads the task by its params, never from the board. Its
 * agent's bar reads the session list, kept from the session pushes as App.tsx
 * maps them (session-replica-contract.md).
 */
export const artifactsSurface: SurfaceDescriptor<'artifacts'> = {
  kind: 'artifacts',
  Root: PopOutArtifactsRoot,

  bootstrap: (_params, { signal }) => {
    // The agent's bar names a task with no agent of its own after its project's default.
    void useProjectStore.getState().loadProjects();
    void useConfigStore.getState().loadConfig();
    void useConfigStore.getState().loadAgentList();
    const sessions = window.electronAPI.sessions;
    const unsubscribers = [
      window.electronAPI.localArtifacts.onChanged((changed) => {
        useLocalArtifactsStore.getState().applyChanged(changed);
      }),
      window.electronAPI.localArtifacts.onPublishEnded((ended) => {
        useLocalArtifactsStore.getState().applyPublishEnded(ended);
      }),
      window.electronAPI.agents.onListChanged(() => {
        void useConfigStore.getState().loadAgentList();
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
    ];
    for (const unsubscribe of unsubscribers) signal.addEventListener('abort', unsubscribe);
    void useSessionStore.getState().syncSessions();
  },

  hmrResync: () => {
    void useProjectStore.getState().loadProjects();
    void useConfigStore.getState().loadConfig();
    void useConfigStore.getState().loadAgentList();
    void useSessionStore.getState().syncSessions();
    // A save pushed while the update applied would otherwise stay missing until the next one.
    void useLocalArtifactsStore.getState().loadKnownTasks();
  },

  inAppSurface: 'artifacts-view',
};
