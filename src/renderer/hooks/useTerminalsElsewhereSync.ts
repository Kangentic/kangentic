/**
 * Mirrors which sessions' terminals a popped-out Artifacts window holds (#1370)
 * into the session store.
 *
 * Its drawer shows the task's own agent, and one PTY takes one xterm: two would
 * resize it against each other. So while that drawer is open, the task window
 * says where the terminal is and the bottom panel drops its tab. Main pushes
 * each window the terminals the OTHER windows hold, and the mount asks once for
 * a window that loads after a drawer opened.
 */
import { useEffect } from 'react';
import { useSessionStore } from '../stores/session-store';

function applyIfChanged(sessionIds: string[]): void {
  // A write re-publishes the focused set, so one that changes nothing is skipped.
  const current = useSessionStore.getState().terminalsElsewhere;
  const incoming = new Set(sessionIds);
  const same = current.length === sessionIds.length && current.every((sessionId) => incoming.has(sessionId));
  if (!same) useSessionStore.setState({ terminalsElsewhere: sessionIds });
}

export function useTerminalsElsewhereSync(): void {
  useEffect(() => {
    let cancelled = false;
    window.electronAPI.localArtifacts.terminalsElsewhere().then((sessionIds) => {
      if (!cancelled) applyIfChanged(sessionIds);
    }).catch(() => {
      // report-ok: main's IPC wrap reports a handler's rejection; the next push corrects it
    });
    const unsubscribe = window.electronAPI.localArtifacts.onTerminalsElsewhere(applyIfChanged);
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, []);
}
