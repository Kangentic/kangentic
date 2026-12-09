/**
 * The shell pane (#1302): a plain shell beside a task's agent or a Command
 * Terminal's, in the right half where Changes and the Browser show.
 *
 * The shell is its own PTY, so this is its own xterm and the one-xterm-per-PTY
 * rule holds. It runs no agent, so the host here is thinner than `TerminalTab`:
 * no launch overlay waiting for an agent to reach the screen, no context bar,
 * and nothing keyed on a task's session. The pane's header holds the folder the
 * shell started in, Expand or Collapse, and Open in new window.
 */
import { useCallback, useEffect, type ReactNode } from 'react';
import { ChevronsLeftRight, ChevronsRightLeft, Folder } from 'lucide-react';
import { useLingui } from '@lingui/react/macro';
import { useTerminal } from '../../hooks/useTerminal';
import { resolveTerminalBackground } from '../../../shared/terminal/terminal-background';
import { useTerminalRefit } from '../../hooks/useTerminalRefit';
import { useDeferredTerminalInit } from '../../hooks/useDeferredTerminalInit';
import { useTerminalFileDrop } from '../../hooks/useTerminalFileDrop';
import { mayTakeArrivalFocus, type ArrivalFocusSite } from '../../utils/terminal-arrival-focus';
import { FileDropOverlay } from '../terminal/FileDropOverlay';
import { TerminalFindBar } from '../terminal/TerminalFindBar';
import { Tooltip } from '../Tooltip';
import { useConfigStore } from '../../stores/config-store';
import { useSessionStore } from '../../stores/session-store';
import { DetachableSurfaceHeader } from '../../pop-out/DetachableSurfaceHeader';
import type { PopOutTaskParams } from '../../../shared/pop-out/pop-out';
import type { ShellPaneViewMode } from '../../stores/session-store/shell-pane-slice';

const HEADER_BUTTON_CLASS = 'p-1.5 rounded text-fg-muted hover:text-fg hover:bg-surface-hover transition-colors';

interface ShellPaneProps {
  sessionId: string;
  /** Split or expanded beside the agent's terminal. Absent in a window of its own, which has no split. */
  panelMode?: ShellPaneViewMode;
  onExpand?: () => void;
  onCollapse?: () => void;
  /** The pop-out's params. Absent in the pop-out window itself, which must not offer to detach again. */
  popOutParams?: PopOutTaskParams;
}

export function ShellPane({ sessionId, panelMode, onExpand, onCollapse, popOutParams }: ShellPaneProps) {
  const { t } = useLingui();
  const cwd = useSessionStore((state) => state.sessions.find((session) => session.id === sessionId)?.cwd ?? '');

  const expandCollapseControl: ReactNode =
    panelMode === 'split' && onExpand ? (
      <Tooltip label={t`Expand shell`}>
        <button onClick={onExpand} aria-label={t`Expand shell`} className={HEADER_BUTTON_CLASS} data-testid="shell-expand">
          <ChevronsLeftRight size={16} />
        </button>
      </Tooltip>
    ) : panelMode === 'expanded' && onCollapse ? (
      <Tooltip label={t`Collapse to split view`}>
        <button onClick={onCollapse} aria-label={t`Collapse to split view`} className={HEADER_BUTTON_CLASS} data-testid="shell-collapse">
          <ChevronsRightLeft size={16} />
        </button>
      </Tooltip>
    ) : null;

  const identity = (
    <>
      <Folder size={14} className="text-fg-muted flex-shrink-0" aria-hidden />
      <Tooltip label={cwd}>
        <span className="text-xs font-medium text-fg-secondary truncate" data-testid="shell-cwd">
          {cwd}
        </span>
      </Tooltip>
    </>
  );

  return (
    <div className="flex flex-col h-full min-h-0" data-testid="shell-pane" data-session-id={sessionId}>
      {popOutParams ? (
        <DetachableSurfaceHeader kind="shell" params={popOutParams} actions={expandCollapseControl}>
          {identity}
        </DetachableSurfaceHeader>
      ) : (
        <div className="flex items-center gap-1.5 px-3 py-1.5 border-b border-edge flex-shrink-0 min-w-0">{identity}</div>
      )}
      <div className="flex-1 min-h-0">
        <ShellTerminal key={sessionId} sessionId={sessionId} />
      </div>
    </div>
  );
}

/**
 * The shell's xterm. Keyed by session at the mount site: `useTerminal` tears
 * down only on unmount, so a fresh shell after `exit` needs a fresh host.
 */
function ShellTerminal({ sessionId }: { sessionId: string }) {
  const config = useConfigStore((state) => state.config);
  const shellName = useSessionStore((state) => state.sessions.find((session) => session.id === sessionId)?.shell);

  // Main streams a session's bytes only to the renderers that name it, and this
  // terminal is what names the shell (useFocusedSessionsSync, rule 6).
  useEffect(() => {
    const store = useSessionStore.getState();
    store.registerShellPaneMount(sessionId);
    return () => useSessionStore.getState().releaseShellPaneMount(sessionId);
  }, [sessionId]);

  // Arrival focus is arbitrated like every terminal's: Show is the user's own
  // gesture, but a project switch or a reload remounts this pane too.
  const mayFocusOnArrival = useCallback(
    (site: ArrivalFocusSite, terminalElement: HTMLElement | null) => mayTakeArrivalFocus(sessionId, site, terminalElement),
    [sessionId],
  );

  const { terminalRef, initTerminal, fit, flushResize, focus, paste, find } = useTerminal({
    sessionId,
    fontFamily: config.terminal.fontFamily,
    fontSize: config.terminal.fontSize,
    lineHeight: config.terminal.lineHeight,
    cursorStyle: config.terminal.cursorStyle,
    colors: config.terminal.colors,
    shellName: shellName ?? undefined,
    mayTakeArrivalFocus: mayFocusOnArrival,
  });

  const fileDrop = useTerminalFileDrop(sessionId, focus, paste, shellName ?? undefined, undefined);

  const { initializedRef: initialized } = useDeferredTerminalInit({
    terminalRef,
    initTerminal,
    onInit: () => {
      fit();
      if (mayFocusOnArrival('deferred-init', terminalRef.current)) focus();
    },
  });

  useTerminalRefit({
    terminalRef,
    initializedRef: initialized,
    fit,
    flushResize,
    immediatePanelResize: true,
  });

  return (
    // `data-terminal-host`: the pane the arrival-focus visibility check measures against.
    <div
      className="relative h-full"
      data-testid="shell-terminal-pane"
      data-terminal-host
      data-session-id={sessionId}
      style={{ backgroundColor: resolveTerminalBackground(config.terminal.colors) }}
    >
      <FileDropOverlay {...fileDrop} />
      <div ref={terminalRef} className="h-full" data-testid="shell-terminal" />
      <TerminalFindBar find={find} sessionId={sessionId} terminalRef={terminalRef} />
    </div>
  );
}
