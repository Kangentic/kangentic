/**
 * The agent's bar (#1370 [46], [50]): the agent the view's notes go to, and its
 * terminal one press away. A handle under the message field shows the board's
 * activity mark, names it, and says what it runs on in pills. A click slides
 * the drawer up, the handle on its top edge and the terminal under it, to read
 * the output and answer the agent.
 *
 * It shows only while that agent runs, and a Design agent's only once there is
 * something to see in it: a message was sent to it, or it waits on a person
 * ([74]). The height is one global
 * value (`config.artifacts.drawerHeight`), set by dragging the drawer's top
 * edge, so every task's drawer opens to the size last chosen. The slide is a
 * keyframe on a composited transform, which the Animations setting zeroes
 * (`.no-motion`), and a timer ends a close whose `animationend` never fires.
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { useLingui } from '@lingui/react/macro';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { isActive, requiresUserInteraction } from '../../../../shared/activity-engine/activity-state';
import { isLiveSessionStatus } from '../../../../shared/sessions/session-liveness';
import { DEFAULT_PERMISSIONS, getPermissionLabel, type Session } from '../../../../shared/types';
import { designAgentChoice } from '../../../../shared/artifacts/design-agent-choice';
import { useSessionStore } from '../../../stores/session-store';
import { useConfigStore } from '../../../stores/config-store';
import { localArtifactsKey, useLocalArtifactsStore, type ArtifactBuilding } from '../../../stores/local-artifacts-store';
import { useModelDisplayNames } from '../../../hooks/useKnownModels';
import { useTerminal, resolveTerminalBackground } from '../../../hooks/useTerminal';
import { useTerminalRefit } from '../../../hooks/useTerminalRefit';
import { useDeferredTerminalInit } from '../../../hooks/useDeferredTerminalInit';
import { useTerminalFileDrop } from '../../../hooks/useTerminalFileDrop';
import { startPanelDrag } from '../../../hooks/panel-drag';
import { isArrivalClaimed, mayTakeArrivalFocus, type ArrivalFocusSite } from '../../../utils/terminal-arrival-focus';
import { reportRendererFailure } from '../../../utils/renderer-failure';
import { FileDropOverlay } from '../../terminal/FileDropOverlay';
import { TerminalFindBar } from '../../terminal/TerminalFindBar';
import { agentShortName } from '../../../utils/agent-display-name';
import { modelRowLabel } from '../../../utils/format-tokens';
import { findSessionForTask } from '../../../stores/session-store/session-index';
import { ActivityMark } from '../../ActivityMark';
import { agentActivityMark, agentWaitKind } from '../../board/agent-wait';
import { pill } from '../../terminal/context-bar-pill';
import { Tooltip } from '../../Tooltip';

/** The drawer's height when none was ever set: about fifteen terminal rows. */
export const AGENT_DRAWER_DEFAULT_HEIGHT = 280;
export const AGENT_DRAWER_MIN_HEIGHT = 120;
/** The canvas and its bar keep at least this much of the view above an open drawer. */
const VIEW_KEEPS_PX = 200;
/** A close whose `animationend` never arrives ends after this. Longer than the slide. */
const CLOSE_FALLBACK_MS = 400;
/** How long a message the agent was handed counts as work before the agent reports any. */
const TAKING_UP_MS = 5_000;

/** The stored height, or the default for one that is unset or not a number. */
export function agentDrawerHeight(stored: number | null | undefined): number {
  if (typeof stored !== 'number' || !Number.isFinite(stored)) return AGENT_DRAWER_DEFAULT_HEIGHT;
  return Math.max(AGENT_DRAWER_MIN_HEIGHT, Math.round(stored));
}

/** The task's running Design agent, or null. */
export function selectDesignAgentSession(sessions: readonly Session[], projectId: string, taskId: string): Session | null {
  return sessions.find((session) => (
    session.designAgentFor === taskId && session.projectId === projectId && isLiveSessionStatus(session.status)
  )) ?? null;
}

/**
 * The running agent the view's messages go to: the Design agent when Settings names one, else
 * the task's own. A Design agent still running after the setting was cleared keeps its bar.
 */
export function selectArtifactAgentSession(
  sessions: readonly Session[], projectId: string, taskId: string, designAgent: string | null,
): Session | null {
  const designSession = selectDesignAgentSession(sessions, projectId, taskId);
  if (designSession || designAgent !== null) return designSession;
  const own = findSessionForTask(sessions, taskId);
  return own && own.status === 'running' && own.projectId === projectId ? own : null;
}

type DrawerPhase = 'closed' | 'open' | 'closing';

interface ArtifactAgentDrawerProps {
  projectId: string;
  taskId: string;
  /** The Design agent setting's agent. */
  designAgent: string | null;
  /** The task's own agent. */
  taskAgent: string | null;
  /** In a window of its own: the main window holds the same terminal until told otherwise. */
  detached: boolean;
}

/**
 * Popped out, an open drawer holds its session's terminal, and the main window
 * lets go of it: one PTY takes one xterm. Answers the session once main knows.
 */
function useHeldTerminal(sessionId: string | null): string | null {
  const [held, setHeld] = useState<string | null>(null);
  useEffect(() => {
    if (sessionId === null) return;
    let cancelled = false;
    const report = (sessionIds: string[]) => window.electronAPI.localArtifacts.holdTerminals(sessionIds).catch(() => {
      // report-ok: main's IPC wrap reports a handler's rejection; the terminal shows either way
    });
    void report([sessionId]).then(() => {
      if (!cancelled) setHeld(sessionId);
    });
    return () => {
      cancelled = true;
      setHeld(null);
      void report([]);
    };
  }, [sessionId]);
  return held;
}

/**
 * A message from the view is on its way to this agent: it is still starting, or it has the
 * message and has not reported the turn yet. It sits at its input box the whole time, which
 * on its own reads as a wait on the person who just sent it something.
 */
function useMessageOnItsWay(projectId: string, taskId: string, sessionId: string | null): boolean {
  const taskKey = localArtifactsKey(projectId, taskId);
  const sending = useLocalArtifactsStore((state) => Object.keys(state.sends).some((key) => key.startsWith(`${taskKey}:`)));
  const delivered = useLocalArtifactsStore((state) => state.building[taskKey] ?? null);
  const [settled, setSettled] = useState<ArtifactBuilding | null>(null);
  useEffect(() => {
    if (!delivered) return;
    const timer = window.setTimeout(() => setSettled(delivered), Math.max(0, delivered.startedAt + TAKING_UP_MS - Date.now()));
    return () => window.clearTimeout(timer);
  }, [delivered]);
  if (sessionId === null) return false;
  return sending || (delivered !== null && delivered !== settled && delivered.sessionId === sessionId);
}

/**
 * What the agent runs on, such as Claude, Haiku, low and Bypass: its own report once there is one,
 * else what it was started with. A model with no effort levels reports none, so none is named.
 */
function useRunsOn(session: Session | null, agentName: string | null): string[] {
  const usage = useSessionStore((state) => (session ? state.sessionUsage[session.id] : undefined));
  const choice = designAgentChoice(useConfigStore((state) => state.config.artifacts));
  const modelDisplayNames = useModelDisplayNames(agentName);
  const permissions = useConfigStore((state) => state.agentList.find((agent) => agent.name === agentName)?.permissions);
  const chosen = session?.designAgentFor ? choice : null;
  const model = usage?.model.displayName || (chosen?.model ? modelRowLabel(chosen.model, modelDisplayNames) : null);
  const effort = usage?.model.effort || (usage?.model.reportedByAgent ? null : chosen?.effort);
  // "Bypass (Unsafe)" loses its parenthetical, as a completed task's run does.
  const permission = session?.permissionMode
    ? getPermissionLabel(permissions ?? DEFAULT_PERMISSIONS, session.permissionMode).replace(/\s*\(.*\)\s*$/, '')
    : null;
  return [agentShortName(agentName), model, effort, permission].filter((value): value is string => Boolean(value));
}

export function ArtifactAgentDrawer({ projectId, taskId, designAgent, taskAgent, detached }: ArtifactAgentDrawerProps) {
  const { t } = useLingui();
  const session = useSessionStore((state) => selectArtifactAgentSession(state.sessions, projectId, taskId, designAgent));
  const agentName = session?.designAgentFor ? session.designAgentName ?? designAgent : taskAgent;
  const activity = useSessionStore((state) => (session ? state.sessionActivity[session.id] : undefined));
  const activityReason = useSessionStore((state) => (session ? state.sessionActivityReason[session.id] : undefined));
  // A Design agent whose setting was cleared keeps its bar, but the next message is the task agent's.
  const takesMessages = session !== null && Boolean(session.designAgentFor) === (designAgent !== null);
  const messageOnItsWay = useMessageOnItsWay(projectId, taskId, takesMessages ? session.id : null);
  const runsOn = useRunsOn(session, agentName);
  const storedHeight = useConfigStore((state) => state.config.artifacts?.drawerHeight);
  const updateConfig = useConfigStore((state) => state.updateConfig);
  // Closed, unless the view opened by itself over the terminal the owner has the keyboard in.
  const [phase, setPhase] = useState<DrawerPhase>(() => (session && isArrivalClaimed(session.id) ? 'open' : 'closed'));
  // One that mounts open is there at once: a terminal still sliding in is out of sight, so it
  // would not be given the keyboard.
  const [slides, setSlides] = useState(phase === 'closed');
  // The height a finished drag set, held until the setting it saved comes back.
  const [dragHeight, setDragHeight] = useState<number | null>(null);
  const [resizing, setResizing] = useState(false);
  const heightSaveSerialRef = useRef(0);
  const bodyRef = useRef<HTMLDivElement>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const height = agentDrawerHeight(dragHeight ?? storedHeight);

  // A close ends on the slide's `animationend`, or on this timer when Chromium drops it.
  useEffect(() => {
    if (phase !== 'closing') return;
    const timer = window.setTimeout(() => setPhase('closed'), CLOSE_FALLBACK_MS);
    return () => window.clearTimeout(timer);
  }, [phase]);

  // The agent ending takes the drawer with it; the next one starts closed.
  // Adjusted while rendering, when the session changes, rather than in an effect.
  const sessionId = session?.id ?? null;
  const [previousSessionId, setPreviousSessionId] = useState(sessionId);
  if (previousSessionId !== sessionId) {
    setPreviousSessionId(sessionId);
    setPhase('closed');
  }

  const heldSessionId = useHeldTerminal(detached && phase !== 'closed' ? sessionId : null);

  const toggle = useCallback(() => {
    setSlides(true);
    setPhase((current) => (current === 'open' ? 'closing' : 'open'));
  }, []);

  const startResize = useCallback((event: ReactMouseEvent<HTMLDivElement>) => {
    const body = bodyRef.current;
    if (!body) return;
    const startY = event.clientY;
    const startHeight = agentDrawerHeight(dragHeight ?? storedHeight);
    // The view above keeps room for its bar and some canvas.
    const viewHeight = rootRef.current?.parentElement?.getBoundingClientRect().height ?? Number.POSITIVE_INFINITY;
    const tallest = Math.max(AGENT_DRAWER_MIN_HEIGHT, viewHeight - VIEW_KEEPS_PX);
    const handle = event.currentTarget;
    let latest = startHeight;
    setResizing(true);
    startPanelDrag(event, {
      cursor: 'row-resize',
      // Written to the element until release, so a drag is not a render per move.
      onMove: (moveEvent) => {
        latest = Math.max(AGENT_DRAWER_MIN_HEIGHT, Math.min(tallest, Math.round(startHeight + startY - moveEvent.clientY)));
        body.style.height = `${latest}px`;
        handle.setAttribute('aria-valuenow', String(latest));
      },
      onRelease: () => {
        setResizing(false);
        if (latest === startHeight) return;
        setDragHeight(latest);
        heightSaveSerialRef.current += 1;
        const saveSerial = heightSaveSerialRef.current;
        void updateConfig({ artifacts: { drawerHeight: latest } })
          .catch((error: unknown) => reportRendererFailure('artifacts', 'drawer_height', error))
          .finally(() => {
            if (heightSaveSerialRef.current === saveSerial) setDragHeight(null);
          });
      },
    });
  }, [dragHeight, storedHeight, updateConfig]);

  if (!session) return null;
  // An agent asking something still says so: the message waits behind its question.
  const asking = agentWaitKind(activity, activityReason) !== null;
  if (session.designAgentFor && !session.hasUserInput && !session.startStalled && !messageOnItsWay && !asking) return null;

  const shownActivity = messageOnItsWay && !asking ? 'thinking' : activity;
  const working = isActive(shownActivity);
  const needsYou = requiresUserInteraction(shownActivity);
  const markLabel = working ? t`Working` : needsYou ? t`Needs you` : t`Idle`;
  const open = phase === 'open';

  const slideClass = !slides ? '' : phase === 'open' ? 'agent-drawer-in' : phase === 'closing' ? 'agent-drawer-out' : '';

  // The handle rides the drawer's top edge. Opening, the whole drawer slides up from where
  // the closed handle sat (the travel is the terminal's height); closing, it slides back down
  // and the terminal unmounts once it lands.
  return (
    <div ref={rootRef} className="relative flex-shrink-0 overflow-hidden border-t border-edge bg-surface" data-testid="artifact-agent-drawer" data-phase={phase}>
      {open && (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label={t`Resize the agent drawer`}
          aria-valuenow={height}
          aria-valuemin={AGENT_DRAWER_MIN_HEIGHT}
          onMouseDown={startResize}
          className="absolute inset-x-0 top-0 z-10 h-1.5 cursor-row-resize select-none hover:bg-accent/30"
          data-no-dismiss
          data-testid="artifact-agent-drawer-resize"
        />
      )}
      {/* The canvas above is a `<webview>`, a page of its own that takes the mouse the moment the
          pointer reaches it, so a drag upward would lose its moves and its release. This takes them
          instead. On the body, so the drawer's overflow clip cannot cut it down. */}
      {resizing && createPortal(
        <div className="fixed inset-0 z-50 cursor-row-resize" data-testid="artifact-agent-drawer-resize-shield" />,
        document.body,
      )}
      <div
        className={`flex flex-col ${slideClass}`}
        style={{ '--agent-drawer-travel': `${height}px` } as CSSProperties}
        onAnimationEnd={(event) => {
          if (event.target === event.currentTarget && phase === 'closing') setPhase('closed');
        }}
      >
        <button
          type="button"
          onClick={toggle}
          aria-expanded={open}
          className="flex h-8 flex-shrink-0 items-center gap-2 px-3 text-xs text-fg-secondary transition-colors hover:bg-surface-hover/50 hover:text-fg-tertiary"
          data-testid="artifact-agent-drawer-handle"
        >
          <Tooltip label={markLabel}>
            <span role="img" aria-label={markLabel} className="flex">
              <ActivityMark
                mark={agentActivityMark(shownActivity, activityReason)}
                size={16}
                className={working ? 'text-active' : needsYou ? 'text-attention' : 'text-fg-muted'}
                data-testid="artifact-agent-drawer-mark"
              />
            </span>
          </Tooltip>
          <span className="whitespace-nowrap text-fg-muted">{session.designAgentFor ? t`Design agent` : t`Task's agent`}</span>
          <span className="mx-1 h-4 w-px flex-shrink-0 bg-edge" aria-hidden="true" />
          <span className="flex min-w-0 items-center gap-1.5 overflow-hidden" data-testid="artifact-agent-drawer-runs-on">
            {runsOn.map((value, index) => <span key={index} className={`${pill} text-fg-muted`}>{value}</span>)}
          </span>
          <span className="flex-1" />
          {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronUp size={14} aria-hidden="true" />}
        </button>
        {phase !== 'closed' && (
          <div ref={bodyRef} className="relative overflow-hidden" style={{ height }} data-testid="artifact-agent-drawer-body">
            {(!detached || heldSessionId === session.id) && (
              <ArtifactAgentTerminal key={session.id} sessionId={session.id} shell={session.shell} agentName={agentName} />
            )}
          </div>
        )}
      </div>
    </div>
  );
}

/**
 * The agent's xterm, a terminal like the shell pane's: it registers its
 * session so main streams the bytes here, and keys by session at the mount
 * site, since `useTerminal` tears down only on unmount.
 */
function ArtifactAgentTerminal({ sessionId, shell, agentName }: { sessionId: string; shell: string; agentName: string | null }) {
  const config = useConfigStore((state) => state.config);
  const pasteImageCapability = useConfigStore((state) => state.agentList.find((agent) => agent.name === agentName));

  // Main streams a session's bytes only to the renderers that name it; a mounted
  // standalone terminal is named through the same count the shell pane uses.
  useEffect(() => {
    useSessionStore.getState().registerShellPaneMount(sessionId);
    return () => useSessionStore.getState().releaseShellPaneMount(sessionId);
  }, [sessionId]);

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
    shellName: shell || undefined,
    pasteImageCapability,
    mayTakeArrivalFocus: mayFocusOnArrival,
  });

  const fileDrop = useTerminalFileDrop(sessionId, focus, paste, shell || undefined, pasteImageCapability);

  const { initializedRef } = useDeferredTerminalInit({
    terminalRef,
    initTerminal,
    onInit: () => {
      fit();
      if (mayFocusOnArrival('deferred-init', terminalRef.current)) focus();
    },
  });

  useTerminalRefit({
    terminalRef,
    initializedRef,
    fit,
    flushResize,
    immediatePanelResize: true,
  });

  return (
    // `data-terminal-host`: the pane the arrival-focus visibility check measures against.
    <div
      className="relative h-full px-1 pt-1"
      data-testid="artifact-agent-terminal-pane"
      data-terminal-host
      data-session-id={sessionId}
      style={{ backgroundColor: resolveTerminalBackground(config.terminal.colors) }}
    >
      <FileDropOverlay {...fileDrop} />
      <div ref={terminalRef} className="h-full" data-testid="artifact-agent-terminal" />
      <TerminalFindBar find={find} sessionId={sessionId} terminalRef={terminalRef} />
    </div>
  );
}
