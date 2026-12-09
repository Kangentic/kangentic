import { useEffect, useMemo, useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import { Trans } from '@lingui/react/macro';
import { useConfigStore } from '../../stores/config-store';
import { useSessionStore } from '../../stores/session-store';
import { selectShellPaneSession } from '../../stores/session-store/shell-pane-slice';
import { reportRendererFailure } from '../../utils/renderer-failure';
import { syncFocusedTerminals } from '../../utils/focused-terminals';
import { ShellPane } from '../../components/shell-pane/ShellPane';
import { shellPaneOwnerFromPopOutParams, type PopOutTaskParams } from '../../../shared/pop-out/pop-out';

type LoadState = 'loading' | 'ready' | 'failed';

/**
 * Pop-out root for the 'shell' surface (#1302): the owner's shell filling the
 * window. It starts no shell. The window opens from a pane that has one, and
 * once the shell exits the window says so; Show in the app starts the next.
 */
export function PopOutShellRoot({ params }: { params: PopOutTaskParams }) {
  const owner = useMemo(() => shellPaneOwnerFromPopOutParams(params), [params]);
  const [loadState, setLoadState] = useState<LoadState>('loading');
  const session = useSessionStore((state) => selectShellPaneSession(state.sessions, params.projectId, owner));
  const sessionId = session?.id ?? null;

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const [, sessionsSynced] = await Promise.all([
        useConfigStore.getState().loadConfig(),
        useSessionStore.getState().syncSessions(),
      ]);
      // A sync answers false when a newer one superseded it; asking once more settles it.
      const sessionsLoaded = sessionsSynced || await useSessionStore.getState().syncSessions();
      if (!cancelled) setLoadState(sessionsLoaded ? 'ready' : 'failed');
    })().catch((error: unknown) => {
      reportRendererFailure('pop_out', 'shell_boot', error);
      if (!cancelled) setLoadState('failed');
    });
    return () => {
      cancelled = true;
    };
  }, []);

  // Main streams a session's bytes only to the renderers that named it, and this
  // window has no coordinator of its own, so it names the one shell it shows.
  useEffect(() => {
    const focusedIds = sessionId ? [sessionId] : [];
    syncFocusedTerminals(new Set(focusedIds));
    void window.electronAPI.sessions.setFocused(focusedIds);
  }, [sessionId]);

  if (loadState === 'loading') {
    return (
      <div className="flex items-center justify-center h-full">
        <LoaderCircle size={20} className="animate-spin text-fg-muted" />
      </div>
    );
  }
  if (loadState === 'failed' || !sessionId) {
    return (
      <div className="flex items-center justify-center h-full text-sm text-fg-disabled" data-testid="popout-shell-ended">
        {loadState === 'failed' ? <Trans>The shell could not be read</Trans> : <Trans>The shell has ended</Trans>}
      </div>
    );
  }
  return <ShellPane sessionId={sessionId} />;
}
