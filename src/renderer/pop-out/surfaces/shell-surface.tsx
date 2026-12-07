import { enqueueSessionUpdate } from '../../lib/session-update-coalescer';
import { useSessionStore } from '../../stores/session-store';
import { PopOutShellRoot } from '../roots/PopOutShellRoot';
import type { SurfaceDescriptor } from '../surface-registry';

/**
 * The shell pane in a window of its own (#1302). This renderer runs no App.tsx,
 * so it keeps its replica of the shell's row from the session pushes, mapped as
 * App.tsx maps them: a status push only upserts and a removal push only removes
 * (session-replica-contract.md). The removal is what tells it the shell exited.
 */
export const shellSurface: SurfaceDescriptor<'shell'> = {
  kind: 'shell',
  Root: PopOutShellRoot,

  bootstrap: (_params, { signal }) => {
    const sessions = window.electronAPI.sessions;
    const unsubscribers = [
      sessions.onStatus((_sessionId, session) => {
        enqueueSessionUpdate(() => useSessionStore.getState().upsertSession(session));
      }),
      sessions.onRemoved((sessionId) => {
        enqueueSessionUpdate(() => useSessionStore.getState().removeSession(sessionId));
      }),
      sessions.onExit((sessionId, exitCode, _projectId, intentional) => {
        if (intentional) return;
        useSessionStore.getState().updateSessionStatus(sessionId, { status: 'exited', exitCode });
      }),
    ];
    for (const unsubscribe of unsubscribers) signal.addEventListener('abort', unsubscribe);
  },

  hmrResync: () => {
    void useSessionStore.getState().syncSessions();
  },

  inAppSurface: 'shell-pane',
};
