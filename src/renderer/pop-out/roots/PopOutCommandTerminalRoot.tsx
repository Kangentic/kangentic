import { useEffect, useState, type ReactNode } from 'react';
import { useShallow } from 'zustand/react/shallow';
import { Trans } from '@lingui/react/macro';
import { CenteredSpinner } from '../../components/CenteredSpinner';
import { CommandTerminalLayer, useCloseCommandWindowOnRemoval } from '../../components/command-bar/CommandTerminalLayer';
import { CommandTerminalBrowserBridge, CommandTerminalBrowserHost } from '../../components/command-bar/CommandTerminalBrowserHost';
import { commandWindowManager } from '../../window-manager';
import { useConfigStore } from '../../stores/config-store';
import { useProjectStore } from '../../stores/project-store';
import { useSessionStore } from '../../stores/session-store';
import { reportRendererFailure } from '../../utils/renderer-failure';
import { transientKey } from '../../stores/session-store/transient-session-slice';
import { selectMountedShellPaneKey, shellPaneSessionIdsFromKey } from '../../stores/session-store/shell-pane-slice';
import { syncFocusedTerminals } from '../../utils/focused-terminals';
import { closeThisWindow } from '../../utils/window-closing';
import type { PopOutProjectParams } from '../../../shared/pop-out/pop-out';

type LoadState = 'loading' | 'ready' | 'missing' | 'failed';

/**
 * Seed this window with its project and the state its terminals need, then
 * report `ready`. The terminals must not mount before then:
 *
 * - the project, because every Command Terminal call reads it, and this window
 *   shows one project for its whole life. It is set on this window's own store
 *   and never asked of main: `projects.open` would switch the main window's
 *   board to it.
 * - the restore, because a terminal a restart is bringing back has no row yet.
 * - the config, because the layer restores the saved layout once, on mount.
 * - the session list, because a window that mounts before it cannot find the
 *   terminal already running in its slot and starts a second one.
 * - the agent list, for the context bar's pickers.
 *
 * A read that fails reports `failed`, never `ready`: mounting without the
 * session list would start a second terminal in a slot that has one.
 */
function useSeedCommandTerminalWindow(projectId: string): LoadState {
  const [loadState, setLoadState] = useState<LoadState>('loading');
  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const projects = await window.electronAPI.projects.list();
      const project = projects.find((candidate) => candidate.id === projectId) ?? null;
      if (cancelled) return;
      if (!project) {
        setLoadState('missing');
        return;
      }
      useProjectStore.setState({ currentProject: project });
      // Ahead of the session list: a window that mounts while main is still
      // restoring would start fresh in a slot the restore is about to take.
      await window.electronAPI.sessions.waitForCommandTerminalRestore(projectId);
      if (cancelled) return;
      const [, sessionsSynced] = await Promise.all([
        useConfigStore.getState().loadConfig(),
        useSessionStore.getState().syncSessions(),
        useConfigStore.getState().loadAgentList(),
      ]);
      // A sync answers false when the list could not be read, and when a newer
      // sync (a dev-mode update's) superseded it; asking once more settles which.
      const sessionsLoaded = sessionsSynced || await useSessionStore.getState().syncSessions();
      if (!cancelled) setLoadState(sessionsLoaded ? 'ready' : 'failed');
    })().catch((error: unknown) => {
      console.error('[PopOutCommandTerminalRoot] could not load the window', error);
      reportRendererFailure('pop_out', 'command_terminal_boot', error);
      if (!cancelled) setLoadState('failed');
    });
    return () => {
      cancelled = true;
    };
  }, [projectId]);
  return loadState;
}

/**
 * Tell main which terminals this window shows, which is what makes their
 * output reach it: main streams a session's bytes only to the renderers that
 * named it. This window has none of the main window's coordinator
 * (`useFocusedSessionsSync`), so it publishes its own set: every terminal it
 * holds a window for, all of them on screen, and every shell pane (#1302) a
 * terminal shows beside it.
 */
function usePublishCommandTerminalFocus(projectId: string): void {
  const windowSlots = commandWindowManager.store(useShallow((state) =>
    Object.values(state.windows).map((managedWindow) => managedWindow.anchor)));
  const focusedKey = useSessionStore((state) => windowSlots
    .map((slot) => state.transientSessions[transientKey(projectId, slot)]?.sessionId ?? '')
    .filter((sessionId) => sessionId !== '')
    .join(','));
  const shellKey = useSessionStore((state) => selectMountedShellPaneKey(state.mountedShellPanes));
  useEffect(() => {
    const terminalIds = focusedKey === '' ? [] : focusedKey.split(',');
    const focusedIds = [...terminalIds, ...shellPaneSessionIdsFromKey(shellKey)];
    // The catch-up edge first, then the publish, as the main window's coordinator orders them.
    syncFocusedTerminals(new Set(focusedIds));
    void window.electronAPI.sessions.setFocused(focusedIds);
    // No cleanup: the window's `ErrorBoundary` releases the focus when its
    // tree is gone (see useFocusedSessionsSync for why not an unmount effect).
  }, [focusedKey, shellKey]);
}

/** Pop-out root for the 'command-terminal' surface: the rail and the
 *  terminals filling the window. Hide, and stopping the last terminal, close
 *  the window; the terminals keep running and the main window shows them again. */
export function PopOutCommandTerminalRoot({ params }: { params: PopOutProjectParams }) {
  const loadState = useSeedCommandTerminalWindow(params.projectId);
  // A terminal main ends (an agent that exits, a phone's Stop) closes its window here too.
  useCloseCommandWindowOnRemoval();
  usePublishCommandTerminalFocus(params.projectId);

  let content: ReactNode;
  if (loadState === 'missing') {
    content = (
      <div className="flex-1 flex items-center justify-center text-sm text-fg-muted" data-testid="command-terminal-window-missing">
        <Trans>This project is no longer in Kangentic.</Trans>
      </div>
    );
  } else if (loadState === 'failed') {
    content = (
      <div className="flex-1 flex items-center justify-center text-sm text-fg-muted" data-testid="command-terminal-window-failed">
        <Trans>Couldn't load the terminals for this window.</Trans>
      </div>
    );
  } else if (loadState === 'loading') {
    content = <CenteredSpinner className="flex-1" testId="command-terminal-window-loading" />;
  } else {
    content = (
      <>
        {/* Hide and Stop on the last terminal mark the window closing first: main's
            close of that terminal's Browser pane may land after it (`window-closing.ts`). */}
        <CommandTerminalLayer onHide={closeThisWindow} host="window" />
        <CommandTerminalBrowserHost scopeProjectId={params.projectId} />
      </>
    );
  }
  return (
    <>
      {/* This window hosts its terminals' Browser panes: an agent's open_pane
          and close_pane reach it through the bridge from the first render, and
          the panes live in the host, which outlives a re-mount of the layer. */}
      <CommandTerminalBrowserBridge scopeProjectId={params.projectId} />
      {content}
    </>
  );
}
