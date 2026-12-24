/**
 * The agent's bar (#1370 [46], [50]): the agent the view's notes go to, and its
 * terminal one press away. A handle under the message field names it and says
 * what it runs on in pills, and a Designer's then says how long its turn took
 * (#1516). A click slides the drawer up, the handle on its top edge and the
 * terminal under it, to read the output and answer the agent. A Designer's mark
 * leads its name (#1526): the working ring, or why it waits. The task's agent
 * has none here: the session control and the view's Agent button show its state.
 *
 * It shows only while that agent runs, and a Design agent's only once there is
 * something to see in it: a message was sent to it, or it waits on a person
 * ([74]). The height is one global value (`config.artifacts.drawerHeight`), set
 * by dragging the drawer's top edge, so every task's drawer opens to the size
 * last chosen. The slide is a keyframe on a composited transform, which the
 * Animations setting zeroes (`.no-motion`), and a timer ends a close whose
 * `animationend` never fires.
 */
import { useCallback, useEffect, useRef, useState, type CSSProperties, type MouseEvent as ReactMouseEvent } from 'react';
import { createPortal } from 'react-dom';
import { useLingui } from '@lingui/react/macro';
import { ChevronDown, ChevronUp, Timer } from 'lucide-react';
import { DEFAULT_PERMISSIONS, getPermissionLabel, type Session } from '../../../../shared/types';
import { designAgentChoice } from '../../../../shared/artifacts/design-agent-choice';
import { useSessionStore } from '../../../stores/session-store';
import { useConfigStore } from '../../../stores/config-store';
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
import { formatDuration } from '../../../utils/format-session';
import { modelRowLabel } from '../../../utils/format-tokens';
import { findSessionForTask } from '../../../stores/session-store/session-index';
import { pill } from '../../terminal/context-bar-pill';
import { ElapsedTime } from '../../terminal/ElapsedTime';
import { ActivityMark } from '../../ActivityMark';
import { IconSlot } from '../../IconSlot';
import { Tooltip } from '../../Tooltip';
import { useActivityReasonTip } from '../../board/useActivityReasonTip';
import { designerMark, designerStateOf, selectArtifactAgentSession, useArtifactAgentSession, type DesignerState } from '../artifact-agent-state';

/** The drawer's height when none was ever set: about fifteen terminal rows. */
export const AGENT_DRAWER_DEFAULT_HEIGHT = 280;
export const AGENT_DRAWER_MIN_HEIGHT = 120;
/** The canvas and its bar keep at least this much of the view above an open drawer. */
const VIEW_KEEPS_PX = 200;
/** A close whose `animationend` never arrives ends after this. Longer than the slide. */
const CLOSE_FALLBACK_MS = 400;

/** The stored height, or the default for one that is unset or not a number. */
export function agentDrawerHeight(stored: number | null | undefined): number {
  if (typeof stored !== 'number' || !Number.isFinite(stored)) return AGENT_DRAWER_DEFAULT_HEIGHT;
  return Math.max(AGENT_DRAWER_MIN_HEIGHT, Math.round(stored));
}

/**
 * Whether this drawer can hold the TASK's own terminal: no Designer is set and none runs. Then the
 * window's own terminal comes down under the view, since one session has one xterm. Otherwise the
 * window keeps its terminal mounted under the view, so it is there the moment the view goes (#1489 F1).
 */
export function useDrawerMayHoldTaskSession(projectId: string | null, taskId: string): boolean {
  const designAgent = useConfigStore((state) => designAgentChoice(state.config.artifacts).agent);
  return useSessionStore((state) => {
    if (projectId === null) return false;
    const own = findSessionForTask(state.sessions, taskId);
    return own !== null && own !== undefined && selectArtifactAgentSession(state.sessions, projectId, taskId, designAgent)?.id === own.id;
  });
}

type DrawerPhase = 'closed' | 'open' | 'closing';

interface ArtifactAgentDrawerProps {
  projectId: string;
  taskId: string;
  /** The Design agent setting's agent. */
  designAgent: string | null;
  /** The task's own agent. */
  taskAgent: string | null;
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

/**
 * How long the Designer's turn has run, then how long it took until the next one starts (#1516).
 * It never shrinks: in a narrow bar the pills before it give way.
 */
function TurnTime({ startedAt, lastTurnMs }: { startedAt: string | undefined; lastTurnMs: number | undefined }) {
  const { t } = useLingui();
  if (!startedAt && lastTurnMs === undefined) return null;
  return (
    <Tooltip label={startedAt ? t`This turn` : t`Last turn`}>
      {/* `-ml-0.5` takes the bar's gap down to the pills' own. */}
      <span className={`${pill} -ml-0.5 flex flex-shrink-0 items-center gap-1 text-fg-muted tabular-nums`} data-testid="artifact-agent-drawer-turn-time">
        <Timer size={11} className="text-fg-faint" aria-hidden="true" />
        {startedAt ? <ElapsedTime key={startedAt} startedAt={startedAt} /> : <span>{formatDuration(lastTurnMs ?? 0)}</span>}
      </span>
    </Tooltip>
  );
}

/** What the Designer is doing: a mark with no words beside it, so its name and its tip say it. */
function DesignerBarMark({ state, sessionId }: { state: DesignerState; sessionId: string }) {
  const { t } = useLingui();
  const activity = useSessionStore((store) => store.sessionActivity[sessionId]);
  const activityReason = useSessionStore((store) => store.sessionActivityReason[sessionId]);
  const { mark, toneClass, reason } = designerMark(state, activity, activityReason);
  const working = state === 'working';
  const { tipText, accessibleName } = useActivityReasonTip({ activityReason: reason, isIdle: !working, isThinking: working });
  const stateNames: Record<DesignerState, string> = { working: t`Working`, asking: t`Needs you`, waiting: t`Idle` };
  return (
    <Tooltip label={reason ? tipText : stateNames[state]} describe={false}>
      <IconSlot size={14} className="flex-shrink-0" data-testid="artifact-agent-drawer-mark">
        <ActivityMark mark={mark} size={14} className={toneClass} aria-label={reason ? accessibleName : stateNames[state]} />
      </IconSlot>
    </Tooltip>
  );
}

export function ArtifactAgentDrawer({ projectId, taskId, designAgent, taskAgent }: ArtifactAgentDrawerProps) {
  const { t } = useLingui();
  const agentSession = useArtifactAgentSession(projectId, taskId, designAgent);
  const { session, messageOnItsWay, waitsOnPerson } = agentSession;
  const designerState = designerStateOf(agentSession);
  const agentName = session?.designAgentFor ? session.designAgentName ?? designAgent : taskAgent;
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
  // Until a message reaches it there is nothing here to see, unless it waits on a person.
  if (session.designAgentFor && !session.hasUserInput && !messageOnItsWay && !waitsOnPerson) return null;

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
          {designerState && <DesignerBarMark state={designerState} sessionId={session.id} />}
          <span className="whitespace-nowrap text-fg-muted">{session.designAgentFor ? t`Designer` : t`Task's agent`}</span>
          <span className="mx-1 h-4 w-px flex-shrink-0 bg-edge" aria-hidden="true" />
          <span className="flex min-w-0 items-center gap-1.5 overflow-hidden" data-testid="artifact-agent-drawer-runs-on">
            {runsOn.map((value, index) => <span key={index} className={`${pill} text-fg-muted`}>{value}</span>)}
          </span>
          {session.designAgentFor && <TurnTime startedAt={session.designAgentTurnStartedAt} lastTurnMs={session.designAgentLastTurnMs} />}
          <span className="flex-1" />
          {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronUp size={14} aria-hidden="true" />}
        </button>
        {phase !== 'closed' && (
          <div ref={bodyRef} className="relative overflow-hidden" style={{ height }} data-testid="artifact-agent-drawer-body">
            <ArtifactAgentTerminal key={session.id} sessionId={session.id} shell={session.shell} agentName={agentName} />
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
