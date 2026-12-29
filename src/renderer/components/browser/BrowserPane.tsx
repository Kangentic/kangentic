import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, CircleStop, LoaderCircle, Monitor, Pin, RotateCcw, Send, ZoomIn, ZoomOut } from 'lucide-react';
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans } from '@lingui/react/macro';
import { closeBrowserForDeadGuest, closeBrowserForTask, forgetUrlOfClosedPage } from './close-browser';
import { isWindowClosing } from '../../utils/window-closing';
import { useDrawingOverlay } from './useDrawingOverlay';
import { compositeCapture } from './captureComposite';
import { withinTimeout } from './guest-capture';
import { BrowserEmptyState } from './BrowserEmptyState';
import { BrowserCrashedState } from './BrowserCrashedState';
import { browserCrashKind, type BrowserCrashKind } from '../../../shared/browser/browser-crash';
import { useBrowserUrl } from './useBrowserUrl';
import { MARK_HOVER_CLEAR_SCRIPT, hoverAtPointScript, pickAtPointScript } from './inspectScript';
import { createLatestOnlyRunner } from './latest-only-runner';
import type { DrawPoint } from './useDrawingOverlay';
import { useBrowserAnnotations } from './annotations/useBrowserAnnotations';
import { AnnotationComposer, ANNOTATION_NOTE_ATTRIBUTE, annotationRowsMaxHeight } from './annotations/AnnotationComposer';
import { AnnotationBar, readBarCorner, writeBarCorner, type AnnotationBarCorner } from './annotations/AnnotationBar';
import { MAX_ANNOTATIONS, canStartNext, canUndoLastMark } from './annotations/annotation-model';
import { useToastStore } from '../../stores/toast-store';
import { useSessionStore } from '../../stores/session-store';
import type { BrowserNavigateRequest } from '../../stores/session-store/task-changes-panel-slice';
import { useKeybinding } from '../../hooks/useKeybinding';
import { dictationPopupActions } from '../../hooks/useDictation';
import { useAgentInputFocusGuard } from '../../utils/agent-input-focus-guard';
import { ANCHOR_BOUNDS_ATTRIBUTE } from '../../utils/dictation-anchor';
import { registerBrowserNavigationTarget } from '../../utils/browser-navigation-registry';
import { KEEPS_PANE_FOCUS_ATTRIBUTE } from '../../utils/pane-focus';
import { useAgentDriveStore, useAgentDriveReason } from '../../stores/agent-drive-store';
import { useAgentDriveVeil } from '../../hooks/useAgentDriveVeil';
import { PopOutButton } from '../../pop-out/PopOutButton';
import { isPopOutWindow } from '../../pop-out/read-descriptor';
import { Tooltip } from '../Tooltip';
import { tipLabel } from '../../utils/tooltip';
import { browserPartitionForOwner } from '../../../shared/browser/browser-partition';
import { guestOwnerPreference } from '../../../shared/browser/browser-guest-owner';
import type { BrowserPaneVisibility, BrowserPickedElement, BrowserViewportOverride } from '../../../shared/types';
import type { AnnotationLayerState } from './annotations/annotationLayerScript';
import { ALLOW_POPUPS_ATTRIBUTE, type WebviewElement } from './webview-types';
import { MIN_ZOOM, MAX_ZOOM, stepZoom } from '../../../shared/browser/zoom-steps';
import { asSentence, ipcErrorWasReported, ipcFailureToastFields, rejectionMessage } from '../../lib/ipc-error';
import { reportRendererFailure } from '../../utils/renderer-failure';

// Side-pane in the task-detail window that hosts an Electron <webview> and the
// user's numbered annotations: elements selected on the page and drawings,
// each with a note, drawn into the page itself (`annotations/`). Send captures
// the page, then injects one prompt (with @-mentions to the saved PNGs) into
// the task's running PTY.

/**
 * How long the pane's measured widget size waits to settle before it is
 * reported to main. Only an agent asking for a viewport reads it, and only
 * once, so a value mid-drag is worth nothing while the IPC to deliver it is
 * real.
 */
const PANE_WIDGET_REPORT_DEBOUNCE_MS = 150;

interface BrowserPaneProps {
  sessionId: string;
  taskId: string;
  /**
   * Working directory of the agent's session - either task.worktree_path
   * or the project root. The capture handler writes PNGs under the
   * project's `.kangentic/sessions/<sessionId>/captures/` so they're
   * cleaned up by the existing session lifecycle. The agent sees a
   * relative path in the @-mention computed from this cwd.
   */
  cwd: string;
  /**
   * The project the HOSTED TASK belongs to, not the open board's. Passed in
   * rather than read from `useProjectStore` because this component mounts in
   * three places where ambient state is wrong: a pop-out window (a separate
   * renderer with its own store, which .claude/rules/pop-out-surface-registry.md
   * forbids trusting), an Agent Monitor host showing a cross-project task, and a
   * pane whose project is backgrounded. The pane registry scopes MCP access by
   * this value, so a wrong one is a cross-project reachability bug.
   */
  projectId: string | null;
  /**
   * Where this pane is on the user's screen, reported to main for the agent's
   * `list_panes` (`showing`, `hidden` behind the terminal, or `parked` in a
   * closed window). The host decides; the pane only relays. Defaults to
   * `showing` for hosts that never hide a pane (the pop-out window).
   */
  visibility?: BrowserPaneVisibility;
}

export function BrowserPane({ sessionId, taskId, cwd, projectId: hostProjectId, visibility = 'showing' }: BrowserPaneProps) {
  // The project this pane serves, pinned for as long as it is mounted. A pane
  // serves one task (or one Command Terminal slot), whose project never changes
  // while the pane is up. A project switch still handed a task window the open
  // board's project for one commit before the window was marked retained, and
  // the pane re-registered under it, re-ran its jar sync against a jar the task
  // never binds, and refetched its URL there (task #1252's logs, on every
  // switch). Only a null is replaced: a host that learns its project late.
  // State set during render, React's "information from previous renders"
  // pattern, so the first commit already carries the pinned value.
  const [pinnedProjectId, setPinnedProjectId] = useState(hostProjectId);
  if (pinnedProjectId === null && hostProjectId !== null) setPinnedProjectId(hostProjectId);
  const projectId = pinnedProjectId ?? hostProjectId;
  // Bumped by the browser-pane request bridge after `kangentic_browser_open_pane`
  // seeds this task's URL in main. Without it a pane already mounted on its empty
  // state would never see the seeded URL, since the fetch keys on taskId +
  // projectId and neither changed. A refetch, never a remount: a remount would
  // destroy the guest along with the agent's CDP session.
  const urlRefreshToken = useSessionStore((state) => state.browserUrlRefreshTokens[taskId] ?? 0);
  const {
    loading: urlLoading,
    effectiveUrl,
    projectDefault,
    saveForProject,
    recordNavigation,
  } = useBrowserUrl(taskId, projectId, urlRefreshToken);

  // A link the user clicked in this pane's terminal. With no page yet it takes
  // the empty state's own path, the URL saved for the task, so the pane mounts
  // on it; a showing page loads it through the webview (`BrowserPaneActive`).
  // Optional read: the session store is pinned across a Fast Refresh, so a running
  // dev app that predates this field holds a store without it until a reload.
  const navigateRequest = useSessionStore((state) => state.browserNavigateRequests?.[taskId] ?? null);
  useEffect(() => {
    if (urlLoading || effectiveUrl || navigateRequest === null) return;
    recordNavigation(navigateRequest.url);
    useSessionStore.getState().clearBrowserNavigate(taskId, navigateRequest.id);
  }, [urlLoading, effectiveUrl, navigateRequest, recordNavigation, taskId]);

  // Sync this task's cookie jar with the project identity jar BEFORE the guest
  // attaches, so the pane opens already signed into shared non-localhost (IdP)
  // sessions. A load boundary: it runs on each mount, so a reopened task picks up
  // a sign-in made in another session (see jar-seeder.ts). Capped at 3s so a
  // slow/failed sync never wedges the pane, and set true once and never reset,
  // so a live or retained pane is never blanked by a re-run.
  const [jarSynced, setJarSynced] = useState(false);
  useEffect(() => {
    let cancelled = false;
    const markSynced = () => { if (!cancelled) setJarSynced(true); };
    const ensureJar = window.electronAPI.browser.ensureJar;
    // Degrade gracefully against an older main build with no jar-sync endpoint
    // (e.g. an HMR'd renderer running against a preview that predates this):
    // proceed unsynced rather than throw.
    if (typeof ensureJar !== 'function') {
      markSynced();
      return () => { cancelled = true; };
    }
    const timeout = setTimeout(markSynced, 3000);
    void ensureJar(taskId, projectId).finally(() => {
      clearTimeout(timeout);
      markSynced();
    });
    return () => { cancelled = true; clearTimeout(timeout); };
  }, [taskId, projectId]);

  if (urlLoading) {
    return (
      <div className="flex items-center justify-center h-full bg-surface" data-testid="browser-pane-loading">
        <LoaderCircle size={20} className="animate-spin text-fg-muted" />
      </div>
    );
  }

  if (!effectiveUrl) {
    // Empty state submit goes through the same auto-save path as any other
    // navigation: webview loads -> did-navigate fires -> recordNavigation
    // auto-saves the TASK url. It no longer seeds the project default: doing
    // that made every sibling task inherit this one's URL, which points them at
    // this task's dev-server port. See recordNavigation in useBrowserUrl.ts.
    return (
      <BrowserEmptyState
        onSubmit={(url) => recordNavigation(url)}
      />
    );
  }

  // Hold the guest's first mount until the jar sync settles (or its 3s cap), so
  // the webview attaches with the shared login already present. Only gates the
  // FIRST mount: jarSynced never returns to false, so a live pane is never torn
  // down here (see retained-pane-never-remounts).
  if (!jarSynced) {
    return (
      <div className="flex items-center justify-center h-full bg-surface" data-testid="browser-pane-jar-syncing">
        <LoaderCircle size={20} className="animate-spin text-fg-muted" />
      </div>
    );
  }

  return (
    <BrowserPaneActive
      sessionId={sessionId}
      taskId={taskId}
      cwd={cwd}
      projectId={projectId}
      visibility={visibility}
      effectiveUrl={effectiveUrl}
      navigateRequest={navigateRequest}
      projectDefault={projectDefault}
      saveForProject={saveForProject}
      recordNavigation={recordNavigation}
    />
  );
}

interface BrowserPaneActiveProps {
  sessionId: string;
  taskId: string;
  cwd: string;
  projectId: string | null;
  visibility: BrowserPaneVisibility;
  effectiveUrl: string;
  /** A link the user clicked in this pane's terminal, waiting to load. */
  navigateRequest: BrowserNavigateRequest | null;
  projectDefault: string | null;
  saveForProject: (url: string) => Promise<void>;
  recordNavigation: (url: string) => void;
}

function BrowserPaneActive({
  sessionId,
  taskId,
  cwd,
  projectId,
  visibility,
  effectiveUrl,
  navigateRequest,
  projectDefault,
  saveForProject,
  recordNavigation,
}: BrowserPaneActiveProps) {
  // A link clicked while the pane was closed is its first page.
  const [firstUrl] = useState(() => navigateRequest?.url ?? effectiveUrl);
  const [urlInput, setUrlInput] = useState(firstUrl);
  const [currentUrl, setCurrentUrl] = useState(firstUrl);
  // Lock the initial `src` on first mount. Subsequent navigations go through
  // webview.loadURL() so the webview's internal history is preserved -
  // re-binding the `src` attribute on every render can collapse history to
  // a single step in some webview revisions.
  const [initialSrc] = useState(firstUrl);
  // The request the mount took as its first page, so the effect below does not load it again.
  const [mountRequestId] = useState(() => navigateRequest?.id ?? null);
  // Per-task persistent cookie jar, locked on mount (an Electron webview
  // partition cannot change after attach). Keyed by task identity so it follows
  // the task through any worktree path change; the identity jar shares the IdP
  // login across the project. See shared/browser/browser-partition.ts.
  const [partition] = useState(() => browserPartitionForOwner(projectId, taskId));
  // Whose page this is, for main to read before the page loads. Locked on mount like the partition.
  const [guestOwner] = useState(() => guestOwnerPreference(projectId, taskId));
  // Mark mode (#1370 [17]): on until Esc or the button again. A drag on the
  // page draws, a click picks the element under it, and either joins the
  // active annotation.
  const [markMode, setMarkMode] = useState(false);
  const [note, setNote] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [pinning, setPinning] = useState(false);
  const [canGoBack, setCanGoBack] = useState(false);
  const [canGoForward, setCanGoForward] = useState(false);
  const [barCorner, setBarCorner] = useState<AnnotationBarCorner>(() => readBarCorner(projectId));
  const [strokeActive, setStrokeActive] = useState(false);
  // The pane's height, so the annotation list gives way before the page does
  // (`annotationRowsMaxHeight`). Zero until measured.
  const [paneHeight, setPaneHeight] = useState(0);
  const barRef = useRef<HTMLDivElement | null>(null);
  // Gate a dark loading cover over the webview until its first paint. The
  // <webview> shows a white default surface before the page loads, which
  // flashed in as the pane slid open. We cover it with the app's surface color
  // (plus a spinner) and lift the cover on the first dom-ready / stop-loading.
  const [pageReady, setPageReady] = useState(false);
  // The viewport an agent imposed on this guest, or null. See the subscription
  // below for why this is local state rather than a store.
  const [viewportOverride, setViewportOverride] = useState<BrowserViewportOverride | null>(null);
  // Mirrors `registeredWebContentsIdRef` as STATE, purely so effects that need
  // to act once the guest exists can depend on it. The ref is what listeners
  // read (it must be current inside a callback registered before the guest
  // attached); this is what re-runs an effect when it changes.
  const [registeredGuestId, setRegisteredGuestId] = useState<number | null>(null);

  const webviewRef = useRef<WebviewElement | null>(null);
  const overlayContainerRef = useRef<HTMLDivElement | null>(null);
  const noteInputRef = useRef<HTMLInputElement | null>(null);
  const paneRef = useRef<HTMLDivElement | null>(null);
  // Zoom hotkeys (Ctrl+/-/0) are gated to "browser pane active": mouse over
  // the pane OR focus inside it. Same principle as task #139's Ctrl+Enter
  // fix - global document-level shortcuts shouldn't fire when the user is
  // working elsewhere in the dialog.
  const hoveredRef = useRef(false);
  const [zoomFactor, setZoomFactorState] = useState(1.0);

  // Drawing keeps focus on the note, so what the user types or dictates while they
  // annotate goes with the strokes. Keyboard focus says where dictation lands, and
  // a stroke gives no other sign of it. A hold that started before the drawing
  // moves to the note too.
  //
  // With annotations under way the note is the ACTIVE annotation's.
  const focusNote = useCallback(() => {
    const activeNote = paneRef.current?.querySelector<HTMLInputElement>(`[data-active="true"] [${ANNOTATION_NOTE_ATTRIBUTE}]`);
    const noteInput = activeNote ?? noteInputRef.current;
    if (!noteInput) return;
    // Already there: a Fast Refresh re-runs the Draw effect below, and a second
    // pane in Draw must not pull focus back to itself.
    if (document.activeElement !== noteInput) noteInput.focus({ preventScroll: true });
    dictationPopupActions.moveToInput(noteInput);
  }, []);

  // The SHAPED signal, not the router's. See `useAgentDriveVeil`: the raw one
  // is up for about half a second on a single click, which paints and vanishes
  // before it can be read. `stopped` distinguishes a run the user ENDED from
  // one that wound down, which is the whole of the difference between the two
  // exit speeds below.
  const {
    visible: agentDriving,
    blocking: driveBlocking,
    stopped: driveStopped,
  } = useAgentDriveVeil(sessionId);
  // What the agent said it is doing in this pane (decision 46), for the label.
  const driveReason = useAgentDriveReason(sessionId);

  // The annotation bar's box. The drive label sits on the bar's row, centred,
  // and keeps clear of a bar in either bottom corner (decision 46, option 4D).
  const [barBox, setBarBox] = useState({ width: 0, height: 0 });
  useEffect(() => {
    const bar = barRef.current;
    if (!bar) return;
    const measure = () => {
      const width = bar.offsetWidth;
      const height = bar.offsetHeight;
      setBarBox((previous) => (previous.width === width && previous.height === height ? previous : { width, height }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    return () => observer.disconnect();
  }, []);

  // The pane's height, which decides how tall the annotation list may grow.
  useEffect(() => {
    const pane = paneRef.current;
    if (!pane) return;
    const observer = new ResizeObserver((entries) => {
      const height = entries[0]?.contentRect.height ?? 0;
      if (height > 0) setPaneHeight(Math.round(height));
    });
    observer.observe(pane);
    return () => observer.disconnect();
  }, []);
  // The floating bar's rect in the pane's own px, which a drawing's badge keeps
  // clear of; the annotations hook maps it to page px. Stable: it reads refs at
  // call time.
  const getBarRect = useCallback((): AnnotationLayerState['barRect'] => {
    const bar = barRef.current;
    const container = overlayContainerRef.current;
    if (!bar || !container) return null;
    const barBounds = bar.getBoundingClientRect();
    const containerBounds = container.getBoundingClientRect();
    return {
      x: barBounds.left - containerBounds.left,
      y: barBounds.top - containerBounds.top,
      width: barBounds.width,
      height: barBounds.height,
    };
  }, []);

  const annotations = useBrowserAnnotations({
    taskId,
    projectId,
    webviewRef,
    currentUrl,
    zoomFactor,
    // The layer hides on the RAW block, the earliest signal there is: an
    // agent's screenshot or DOM lookup should not find the user's badges.
    hidden: driveBlocking,
    getBarRect,
  });
  const {
    addOverlayStroke: addAnnotationStroke,
    addElement: addElementToAnnotation,
    undo: undoAnnotationMark,
    clearSent: clearSentAnnotations,
    currentAnnotationIds,
    hasAnnotations,
    sendableCount: sendableAnnotationCount,
    refreshStatus: refreshAnnotationStatus,
    sendInputs: annotationSendInputs,
    viewportOf: annotationViewportOf,
  } = annotations;

  // The single row's text becomes annotation 1's note with the first mark, so
  // the row empties: it would otherwise come back holding it after a Clear.
  //
  // A push-to-talk hold writing into that row is taken off it first, so its
  // spoken words are not carried as typed text. They follow the hold into
  // annotation 1's note once it takes focus (`handOffHoldRef`), so nothing is
  // lost and nothing is written twice.
  const handOffHoldRef = useRef(false);
  const takeSingleRowNote = useCallback((): string => {
    const input = noteInputRef.current;
    if (!input) return '';
    if (dictationPopupActions.detachInput(input)) handOffHoldRef.current = true;
    return input.value;
  }, []);
  const addAnnotationElement = useCallback((element: BrowserPickedElement) => {
    addElementToAnnotation(element, takeSingleRowNote());
    setNote('');
  }, [addElementToAnnotation, takeSingleRowNote]);
  const addOverlayStroke = useCallback(async (stroke: { x: number; y: number }[]) => {
    await addAnnotationStroke(stroke, takeSingleRowNote);
    setNote('');
  }, [addAnnotationStroke, takeSingleRowNote]);
  // The active annotation's note took focus: a hold handed off above lands there.
  const onActiveNoteFocused = useCallback((input: HTMLInputElement) => {
    if (!handOffHoldRef.current) return;
    handOffHoldRef.current = false;
    dictationPopupActions.moveToInput(input);
  }, []);

  const onStrokeStart = useCallback(() => {
    setStrokeActive(true);
    focusNote();
  }, [focusNote]);
  const onStrokeEnd = useCallback(async (stroke: { x: number; y: number }[]) => {
    setStrokeActive(false);
    await addOverlayStroke(stroke);
  }, [addOverlayStroke]);
  // Page px for a point on the canvas: the canvas is in host px, the page's
  // `elementFromPoint` in CSS px after the pane's zoom.
  const zoomFactorRef = useRef(zoomFactor);
  useEffect(() => {
    zoomFactorRef.current = zoomFactor;
  }, [zoomFactor]);
  // Ctrl+wheel in Mark mode zooms the pane. Set once zoomIn and zoomOut exist, below.
  const zoomInRef = useRef<() => void>(() => undefined);
  const zoomOutRef = useRef<() => void>(() => undefined);
  const pagePoint = useCallback((point: DrawPoint): DrawPoint => {
    const scale = zoomFactorRef.current > 0 ? zoomFactorRef.current : 1;
    return { x: point.x / scale, y: point.y / scale };
  }, []);

  // A click picks the page element under it. Asked of the page through the
  // renderer's own guest call, never the agent driver.
  const pickAtPoint = useCallback(async (point: DrawPoint) => {
    const webview = webviewRef.current;
    if (!webview) return;
    const page = pagePoint(point);
    try {
      const picked = await webview.executeJavaScript<BrowserPickedElement | null>(pickAtPointScript(page.x, page.y));
      if (picked) addAnnotationElement(picked);
    } catch (caught) {
      // The pick script runs in the guest, so no IPC wrap sees it fail.
      reportRendererFailure('browser', 'inspect', caught);
      setError(caught instanceof Error ? rejectionMessage(caught) : i18n._(msg`Inspect failed`));
    }
  }, [addAnnotationElement, pagePoint]);

  // The outline on the element a click would pick, one question at a time.
  // The runner is made on first use, so it outlives every render.
  const hoverRunnerRef = useRef<((point: DrawPoint | null) => void) | null>(null);
  const pushHover = useCallback((point: DrawPoint | null) => {
    hoverRunnerRef.current ??= createLatestOnlyRunner<DrawPoint | null>(async (next) => {
      const webview = webviewRef.current;
      if (!webview) return;
      const scale = zoomFactorRef.current > 0 ? zoomFactorRef.current : 1;
      // report-ok: the outline is a hint; a guest that navigated or is gone has none to draw.
      await webview.executeJavaScript(next ? hoverAtPointScript(next.x / scale, next.y / scale) : MARK_HOVER_CLEAR_SCRIPT).catch(() => undefined);
    });
    hoverRunnerRef.current(point);
  }, []);

  // The canvas covers the page, so the wheel and a middle-button drag are
  // passed on as wheel input, which the page hit-tests and scrolls itself:
  // a nested scroll box under the pointer scrolls, not only the window.
  // Ctrl+wheel zooms the pane, as Ctrl+Plus and Ctrl+Minus do.
  const sendWheel = useCallback((point: DrawPoint, deltaX: number, deltaY: number, shift: boolean) => {
    const webview = webviewRef.current;
    if (!webview || typeof webview.sendInputEvent !== 'function') return;
    void webview.sendInputEvent({
      type: 'mouseWheel',
      x: Math.round(point.x),
      y: Math.round(point.y),
      deltaX,
      deltaY,
      canScroll: true,
      ...(shift ? { modifiers: ['shift' as const] } : {}),
    }).catch(() => undefined); // report-ok: a guest that navigated or is gone has nothing to scroll.
  }, []);
  const onMarkWheel = useCallback((event: React.WheelEvent<HTMLCanvasElement>, point: DrawPoint) => {
    if (event.ctrlKey || event.metaKey) {
      if (event.deltaY < 0) zoomInRef.current();
      else if (event.deltaY > 0) zoomOutRef.current();
      return;
    }
    // Electron's wheel delta counts the other way from the DOM's.
    sendWheel(point, -event.deltaX, -event.deltaY, event.shiftKey);
  }, [sendWheel]);
  const onMarkMiddleDrag = useCallback((deltaX: number, deltaY: number, point: DrawPoint) => {
    // The page follows the hand.
    sendWheel(point, deltaX, deltaY, false);
  }, [sendWheel]);

  const { canvasRef, strokes, handlers } = useDrawingOverlay({
    enabled: markMode,
    onStrokeStart,
    onStrokeEnd,
    onClick: (point) => void pickAtPoint(point),
    onHover: pushHover,
    onWheel: onMarkWheel,
    onMiddleDrag: onMarkMiddleDrag,
  });
  useEffect(() => {
    if (markMode) focusNote();
  }, [markMode, focusNote, hasAnnotations]);
  // Leaving Mark mode takes the hover outline off the page. A pane that never
  // had it on has no outline, so a mount sends the page nothing.
  const wasMarkingRef = useRef(false);
  useEffect(() => {
    if (!markMode && wasMarkingRef.current) pushHover(null);
    wasMarkingRef.current = markMode;
  }, [markMode, pushHover]);

  useEffect(() => {
    const webview = webviewRef.current;
    if (!webview) return;
    const onUrlChanged = () => {
      try {
        const current = webview.getURL();
        setUrlInput(current);
        setCurrentUrl(current);
        setCanGoBack(webview.canGoBack());
        setCanGoForward(webview.canGoForward());
        if (current && /^https?:/i.test(current)) {
          recordNavigation(current);
        }
      } catch {
        // report-ok: a webview method throws while its guest is not attached, and the next
        // navigation event reads the URL again.
      }
    };
    // A page load keeps the annotations: each one is redrawn where its
    // selector still finds its element, and reads Not on page otherwise.
    webview.addEventListener('did-navigate', onUrlChanged);
    webview.addEventListener('did-navigate-in-page', onUrlChanged);
    return () => {
      webview.removeEventListener('did-navigate', onUrlChanged);
      webview.removeEventListener('did-navigate-in-page', onUrlChanged);
    };
  }, [recordNavigation]);

  // Register this pane's guest webContents with the main process so the
  // kangentic_browser_* MCP tools can drive it. The renderer is the only place
  // that knows taskId + sessionId + the guest's webContentsId. Registers on
  // dom-ready (the id is valid once the guest attaches) and unregisters on
  // unmount; main also tracks the guest's own destroyed / did-navigate events.
  //
  // Two effects, deliberately. The registration is keyed on the GUEST's
  // lifetime, not on the identity props: main mints a surface handle per guest
  // and keeps it for as long as that guest lives, so a session rotation
  // (`/clear`) or a retained window's project settling must NOT unregister and
  // re-register - that would retire the handle an agent is holding for a tab
  // that never went anywhere. The second effect re-sends `registerPane` for the
  // same guest, which main treats as an in-place owner update.
  const registeredWebContentsIdRef = useRef<number | null>(null);
  const registrationIdentityRef = useRef({ sessionId, taskId, projectId, visibility });
  // Written on commit (a layout effect, ahead of every passive effect and
  // listener that reads it), never during render: React's compiler rules
  // forbid a render-time ref write, and a discarded render must not publish.
  useLayoutEffect(() => {
    registrationIdentityRef.current = { sessionId, taskId, projectId, visibility };
  });
  useEffect(() => {
    const webview = webviewRef.current;
    if (!webview) return;
    // Registration follows the GUEST, not the mount. A dom-ready for the guest
    // already registered is a no-op, and a different id means the old guest is
    // gone, so it is let go before the new one registers.
    let disposed = false;
    // Set once the guest under this element has died. Measured on Electron
    // 45.4.1: the element never gets another, and keeps answering
    // `getWebContentsId()` with the dead id, which used to bind handles no tool
    // could drive when it was re-sent.
    let guestDestroyed = false;
    const releaseGuest = (webContentsId: number) => {
      if (registeredWebContentsIdRef.current !== webContentsId) return;
      registeredWebContentsIdRef.current = null;
      setRegisteredGuestId(null);
      useSessionStore.getState().clearBrowserGuest(registrationIdentityRef.current.taskId, webContentsId);
    };
    const register = () => {
      if (disposed || guestDestroyed || typeof webview.getWebContentsId !== 'function') return;
      let webContentsId: number;
      try {
        webContentsId = webview.getWebContentsId();
      } catch {
        // report-ok: the guest is not attached yet, and dom-ready runs register again.
        return;
      }
      if (!Number.isInteger(webContentsId) || webContentsId <= 0) return;
      const previousWebContentsId = registeredWebContentsIdRef.current;
      if (previousWebContentsId === webContentsId) return;
      if (previousWebContentsId != null) {
        releaseGuest(previousWebContentsId);
        void window.electronAPI.browser.unregisterPane(previousWebContentsId);
      }
      registeredWebContentsIdRef.current = webContentsId;
      setRegisteredGuestId(webContentsId);
      let url: string | null = null;
      try {
        url = webview.getURL() || null;
      } catch {
        // report-ok: getURL throws while the guest is not attached. The pane registers with no
        // URL, and main follows the guest's own navigations from there.
      }
      void window.electronAPI.browser.registerPane({ ...registrationIdentityRef.current, webContentsId, url });
      // Sent here too, not only from the observer below: an agent's next call can
      // be a screenshot, and a hidden page takes up to a second to run that effect.
      const paneRect = overlayContainerRef.current?.getBoundingClientRect();
      if (paneRect && paneRect.width > 0 && paneRect.height > 0) {
        void window.electronAPI.browser.setPaneWidgetSize?.(webContentsId, paneRect.width, paneRect.height);
      }
      // The renderer-side "a browser is alive for this task" fact: the pill's
      // badge, the card's globe, and the kebab's Close read it, and Close
      // needs this id to retire the handle in main.
      useSessionStore.getState().setBrowserGuest(registrationIdentityRef.current.taskId, webContentsId);
    };
    // The guest is gone while this element is still mounted: its page closed
    // itself, or it died some other way. The element cannot get a guest back,
    // so the pane closes, whether or not that guest ever registered: a page
    // that closes itself while loading fires no `dom-ready` at all. An unmount
    // never lands here: removing the element destroys the guest after its
    // listeners are gone. A window that is closing does land here, as it
    // destroys its guests, and the pane is left alone: removing the element
    // then throws from Electron's detach (`window-closing.ts`).
    const onGuestDestroyed = () => {
      if (disposed || guestDestroyed || isWindowClosing()) return;
      guestDestroyed = true;
      const deadGuestId = registeredWebContentsIdRef.current;
      if (deadGuestId != null) releaseGuest(deadGuestId);
      closeBrowserForDeadGuest(registrationIdentityRef.current.taskId);
    };
    // The page called `window.close()` (`close` comes ahead of `destroyed`).
    // Main hears the same close and puts every host away, but only for a guest
    // it has bound, which a page closing during or just after its load can
    // beat. So the pane forgets the URL itself too.
    const onPageClosed = () => {
      if (disposed) return;
      const { taskId: ownerTaskId, projectId: ownerProjectId } = registrationIdentityRef.current;
      void forgetUrlOfClosedPage(ownerTaskId, ownerProjectId);
    };
    webview.addEventListener('dom-ready', register);
    webview.addEventListener('close', onPageClosed);
    webview.addEventListener('destroyed', onGuestDestroyed);
    register();
    return () => {
      disposed = true;
      webview.removeEventListener('dom-ready', register);
      webview.removeEventListener('close', onPageClosed);
      webview.removeEventListener('destroyed', onGuestDestroyed);
      // Unregister the guest THIS instance registered, by its id, so an
      // out-of-order unmount (this in-app pane unmounting after a pop-out
      // window's pane already registered a new guest for the same task) can
      // only ever remove its own registration. A mount that never registered
      // (StrictMode's throwaway first mount) has nothing to send.
      const registeredWebContentsId = registeredWebContentsIdRef.current;
      registeredWebContentsIdRef.current = null;
      setRegisteredGuestId(null);
      if (registeredWebContentsId != null) {
        void window.electronAPI.browser.unregisterPane(registeredWebContentsId);
        useSessionStore.getState().clearBrowserGuest(registrationIdentityRef.current.taskId, registeredWebContentsId);
      }
    };
  }, []);

  // Where the pane is (showing / hidden / parked) changed on a LIVE guest: tell
  // main, so the agent's list_panes says whether the user can see it. The
  // registration above carries the value current at that moment; this covers
  // every change after it.
  useEffect(() => {
    const registeredWebContentsId = registeredWebContentsIdRef.current;
    if (registeredWebContentsId == null) return;
    void window.electronAPI.browser.setPaneVisibility(registeredWebContentsId, visibility);
  }, [visibility]);

  // The page's renderer process is gone (out of memory, or a crash): cover the
  // page and say so (task #1226). The guest itself survives with the same id, so
  // its registration, handle and jar stay, and a reload runs the page in a new
  // process. The next successful `dom-ready` lifts the cover, whoever reloaded:
  // the cover's button, the toolbar, F5, or an agent's navigate. The red marks
  // outside the pane (decision 48) come from main's push, not from here, because
  // a page can stop where no pane of this window runs.
  const [crashKind, setCrashKind] = useState<BrowserCrashKind | null>(null);
  useEffect(() => {
    const webview = webviewRef.current;
    if (!webview) return;
    const onGone = (event: Event) => {
      // The `<webview>` event carries Electron's details object, not the
      // reason itself. Measured in /preview: `event.details` is
      // `{ reason, exitCode }` and `event.reason` is undefined.
      setCrashKind(browserCrashKind((event as Event & { details?: { reason?: string } }).details?.reason));
    };
    const onReady = () => setCrashKind(null);
    webview.addEventListener('render-process-gone', onGone);
    webview.addEventListener('dom-ready', onReady);
    return () => {
      webview.removeEventListener('render-process-gone', onGone);
      webview.removeEventListener('dom-ready', onReady);
    };
  }, []);
  const reloadPage = useCallback(() => webviewRef.current?.reload(), []);

  // The user's Close: discard this guest and free its memory. Distinct from
  // the Browser pill, which only hides. See close-browser.ts for the sequence.
  const handleCloseBrowser = useCallback(() => {
    void closeBrowserForTask(taskId, projectId);
  }, [taskId, projectId]);

  // Identity changed on a LIVE guest: re-register the same guest so main
  // updates its owner in place and keeps the handle. Never unregisters.
  useEffect(() => {
    const registeredWebContentsId = registeredWebContentsIdRef.current;
    if (registeredWebContentsId == null) return;
    let url: string | null = null;
    try {
      url = webviewRef.current?.getURL() || null;
    } catch {
      // report-ok: getURL throws while the guest is not attached. The owner update goes out
      // with no URL, and main follows the guest's own navigations.
    }
    void window.electronAPI.browser.registerPane({
      sessionId,
      taskId,
      projectId,
      webContentsId: registeredWebContentsId,
      url,
    });
  }, [sessionId, taskId, projectId]);

  // Lift the dark loading cover once the webview paints. One-shot: it stays
  // lifted across later navigations (the old page remains visible until the new
  // one paints, the normal browser behavior). A short fallback guarantees the
  // cover never sticks if a webview revision fires its ready event before this
  // listener attaches, or in tests where the stub never fires one.
  useEffect(() => {
    const webview = webviewRef.current;
    const reveal = () => setPageReady(true);
    const fallback = setTimeout(reveal, 2500);
    webview?.addEventListener('dom-ready', reveal);
    webview?.addEventListener('did-stop-loading', reveal);
    return () => {
      clearTimeout(fallback);
      webview?.removeEventListener('dom-ready', reveal);
      webview?.removeEventListener('did-stop-loading', reveal);
    };
  }, []);

  // F5 / Ctrl+R reload when focus is *outside* the embedded webview (e.g. in
  // the URL bar or any pane chrome). The matching main-process
  // before-input-event hook handles the webview-focused case. Combo from the
  // central keybinding registry; bubble phase, no stopPropagation (matches the
  // original document-level listener).
  useKeybinding('browser.reload', () => webviewRef.current?.reload(), {
    target: 'document',
    stopPropagation: false,
  });

  const applyZoom = useCallback((factor: number) => {
    const clamped = Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, factor));
    const webview = webviewRef.current;
    // Optional-chain BOTH the ref and the method: in UI-tier tests the
    // webview is a plain HTMLElement that doesn't expose setZoomFactor, and
    // a bare `webview?.setZoomFactor(x)` would throw "not a function".
    if (webview && typeof webview.setZoomFactor === 'function') {
      webview.setZoomFactor(clamped);
    }
    setZoomFactorState(clamped);
  }, []);

  const zoomIn = useCallback(() => applyZoom(stepZoom(zoomFactor, +1)), [applyZoom, zoomFactor]);
  const zoomOut = useCallback(() => applyZoom(stepZoom(zoomFactor, -1)), [applyZoom, zoomFactor]);
  const resetZoom = useCallback(() => applyZoom(1.0), [applyZoom]);
  useEffect(() => {
    zoomInRef.current = zoomIn;
    zoomOutRef.current = zoomOut;
  }, [zoomIn, zoomOut]);

  // Ctrl+wheel inside the webview: the main process catches the
  // `zoom-changed` request on the guest webContents, applies the zoom, and
  // broadcasts the resulting factor here. The webview <tag> itself does NOT
  // emit zoom-changed (it's a WebContents event, not a DOM event), so this
  // IPC path is the only way to keep the toolbar % synced with wheel zoom.
  useEffect(() => {
    const unsubscribe = window.electronAPI.browser.onZoomChanged((factor, webContentsId) => {
      // The broadcast reaches every pane in the host window, so take only this
      // pane's own guest. Accept when either id is unknown: the pane has not
      // registered yet (or a caller sent no id), and the pre-multi-pane
      // behaviour of applying it is better than dropping the readout.
      const own = registeredWebContentsIdRef.current;
      if (typeof webContentsId === 'number' && own !== null && webContentsId !== own) return;
      setZoomFactorState(factor);
    });
    return unsubscribe;
  }, []);

  const navigate = useCallback((target: string) => {
    const candidate = target.match(/^https?:\/\//i) ? target : `http://${target}`;
    let parsed: URL;
    try {
      parsed = new URL(candidate);
    } catch {
      // report-ok: the user typed a URL that does not parse, and the inline error says so.
      setError(i18n._(msg`Invalid URL: ${target}`));
      return;
    }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      setError(i18n._(msg`Only http:// and https:// URLs are allowed.`));
      return;
    }
    setError(null);
    const finalUrl = parsed.toString();
    // Drive navigation through the webview's own loadURL to keep its history
    // intact across multi-step Back/Forward.
    webviewRef.current?.loadURL(finalUrl).catch(() => {
      // report-ok: a page or network load failure, and the inline error names the URL.
      setError(i18n._(msg`Failed to load: ${finalUrl}`));
    });
  }, []);

  // A link clicked in this pane's terminal: load it once the page can take a
  // loadURL (from its first paint on), through the webview like the address bar,
  // so the webview keeps its history and the address bar follows the navigation.
  // The terminal only hands over an http(s) URL, so there is nothing to check
  // here. The request the mount took as its first page only needs clearing.
  useEffect(() => {
    if (navigateRequest === null) return;
    if (navigateRequest.id !== mountRequestId) {
      // Kept until the first paint, when the page can take it.
      if (!pageReady) return;
      const url = navigateRequest.url;
      webviewRef.current?.loadURL(url).catch(() => {
        // report-ok: a page or network load failure, and the inline error names the URL.
        setError(i18n._(msg`Failed to load: ${url}`));
      });
    }
    useSessionStore.getState().clearBrowserNavigate(taskId, navigateRequest.id);
  }, [navigateRequest, mountRequestId, pageReady, taskId]);

  const handleUrlSubmit = useCallback((event: React.FormEvent) => {
    event.preventDefault();
    navigate(urlInput);
  }, [navigate, urlInput]);

  const handleSaveAsProjectDefault = useCallback(async () => {
    const target = (() => {
      // report-ok: getURL throws while the guest is not attached, and the last known URL is used.
      try { return webviewRef.current?.getURL() || currentUrl; } catch { return currentUrl; }
    })();
    if (!target) return;
    setPinning(true);
    try {
      await saveForProject(target);
      useToastStore.getState().addToast({
        title: i18n._(msg`Default URL saved`),
        message: i18n._(msg`The Kangentic browser opens it for this project.`),
        variant: 'success',
      });
    } catch (caught) {
      // report-ok: main's IPC wrap reports a handler's rejection, and the toast shows the reason.
      useToastStore.getState().addToast({
        title: i18n._(msg`Couldn't save URL`),
        ...ipcFailureToastFields(caught),
        variant: 'error',
      });
    } finally {
      setPinning(false);
    }
  }, [currentUrl, saveForProject]);

  const matchesProjectDefault = !!projectDefault && currentUrl === projectDefault;

  const toggleMark = useCallback(() => {
    setMarkMode((previous) => !previous);
  }, []);

  // Esc ends Mark mode. Kept as a hand-written CAPTURE-phase listener (not a
  // registry binding) because it must run BEFORE the parent TaskDetailWindow's
  // bubble-phase Esc-closes-window handler and call stopImmediatePropagation so
  // the window does not also close on the same Esc. Escape is not rebindable.
  useEffect(() => {
    if (!markMode) return;
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.key !== 'Escape') return;
      const pane = paneRef.current;
      // Only this pane's mode: another pane, or a dialog, keeps its Escape.
      if (!pane || !(hoveredRef.current || pane.contains(document.activeElement))) return;
      event.preventDefault();
      event.stopPropagation();
      event.stopImmediatePropagation();
      setMarkMode(false);
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, [markMode]);

  const handleSend = useCallback(async () => {
    const webview = webviewRef.current;
    const overlay = canvasRef.current;
    if (!webview || !overlay) return;
    setSending(true);
    setError(null);
    try {
      const overlayRect = overlay.getBoundingClientRect();
      const pngBase64 = await compositeCapture({
        webview,
        strokes,
        overlayWidth: overlayRect.width,
        overlayHeight: overlayRect.height,
      });
      // Bounded: a guest that never answers sends no selection rather than holding Send.
      const selectedText = await withinTimeout(webview.executeJavaScript<string>(
        '(function () { const sel = window.getSelection(); return sel ? sel.toString() : ""; })()',
      ));
      const url = (() => {
        // report-ok: getURL throws while the guest is not attached, and the last known URL is sent.
        try { return webview.getURL(); } catch { return currentUrl; }
      })();

      // The layer was drawn into the page for the screenshot above; its answer
      // says which annotations that screenshot shows and which go with their
      // own capture.
      const status = await refreshAnnotationStatus();
      // What this Send carries. Marks made while it is on its way stay.
      const sentIds = currentAnnotationIds();
      await window.electronAPI.browser.captureAndSend({
        sessionId,
        taskId,
        projectId,
        cwd,
        url,
        pngBase64,
        annotations: annotationSendInputs(status),
        viewport: annotationViewportOf(status),
        selectedText: selectedText || '',
        note: hasAnnotations ? '' : note,
      });
      // Landed: back to the single row, unless marks were made meanwhile. A
      // failure above keeps every annotation, note and badge, so Send can
      // simply be pressed again.
      setNote('');
      clearSentAnnotations(sentIds);
      setMarkMode(false);
    } catch (caught) {
      // The capture, the guest's selection read and the annotation mapping all run in this
      // try beside the IPC call, and a failure in them leaves the agent without the message.
      reportRendererFailure('browser', 'send_to_agent', caught);
      const message = rejectionMessage(caught);
      setError(message);
      // Surface paste/submit failures via toast as well, since the inline
      // error is easy to miss next to the URL bar.
      useToastStore.getState().addToast({
        title: i18n._(msg`Couldn't send to agent`),
        message: asSentence(message),
        reported: ipcErrorWasReported(caught),
        variant: 'error',
        durationMs: 6000,
      });
    } finally {
      setSending(false);
    }
  }, [canvasRef, clearSentAnnotations, currentAnnotationIds, currentUrl, cwd, hasAnnotations, note, projectId, sessionId,
    strokes, taskId, refreshAnnotationStatus, annotationSendInputs, annotationViewportOf]);

  // Browser-pane shortcuts from the central keybinding registry. Document +
  // capture phase, preventDefault only (no stopPropagation), and skipped when a
  // form field is focused so typing `i`/`d` in the note input doesn't trigger
  // them.
  //
  // EVERY one of them requires the pane to be active (mouse over it OR focus
  // inside), not just zoom. These are document-level listeners and more than one
  // BrowserPane can now be mounted at once - a second task's pane in another
  // window, a pane retained for a backgrounded project - so a bare `notFormField`
  // gate fires the shortcut on all of them simultaneously, starting Inspect or
  // toggling draw mode on panes the user is not pointing at.
  const notFormField = (event: KeyboardEvent | PointerEvent): boolean => {
    const target = event.target as HTMLElement | null;
    return !(!!target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA'));
  };
  const paneActive = (event: KeyboardEvent | PointerEvent): boolean => {
    if (!notFormField(event)) return false;
    const pane = paneRef.current;
    const focusInside = !!pane && pane.contains(document.activeElement);
    return hoveredRef.current || focusInside;
  };
  const browserKeyOptions = { target: 'document', capture: true, stopPropagation: false } as const;
  // A note of this pane: the single row's, or any annotation's.
  const isPaneNote = (event: KeyboardEvent | PointerEvent): boolean => {
    const target = event.target as HTMLElement | null;
    if (!target || !paneRef.current?.contains(target)) return false;
    return target === noteInputRef.current || target.hasAttribute(ANNOTATION_NOTE_ATTRIBUTE);
  };
  // Mark answers in a note too: marking puts focus there, and the key that
  // turned the mode on has to turn it off. It carries modifiers, so it types
  // nothing.
  useKeybinding('browser.inspect', () => toggleMark(), {
    ...browserKeyOptions,
    when: (event) => isPaneNote(event) || paneActive(event),
  });
  // Undo takes the last mark only from an EMPTY note or from outside any field:
  // a note with text keeps its own text undo.
  useKeybinding('browser.undoMark', () => undoAnnotationMark(), {
    ...browserKeyOptions,
    enabled: hasAnnotations,
    when: (event) => {
      const target = event.target as HTMLInputElement | null;
      if (isPaneNote(event)) return !!target && target.value === '';
      return paneActive(event);
    },
  });
  useKeybinding('browser.sendAnnotations', () => void handleSend(), {
    ...browserKeyOptions,
    // As the Send button: nothing goes out while no annotation holds a note or a mark.
    enabled: sendableAnnotationCount > 0 && !sending,
    when: isPaneNote,
  });
  useKeybinding('browser.zoomIn', () => zoomIn(), { ...browserKeyOptions, when: paneActive });
  useKeybinding('browser.zoomOut', () => zoomOut(), { ...browserKeyOptions, when: paneActive });
  useKeybinding('browser.zoomReset', () => resetZoom(), { ...browserKeyOptions, when: paneActive });

  // Mark typed INTO the page. The guest keeps its keys, so the binding above
  // never sees it: main matches it at the guest, keeps it from the page, and
  // names the action for the pane hosting that guest.
  useEffect(() => {
    const browser = window.electronAPI?.browser;
    if (!browser?.onPaneShortcut) return;
    return browser.onPaneShortcut((webContentsId, actionId) => {
      if (webContentsId !== registeredWebContentsIdRef.current) return;
      if (actionId === 'browser.inspect') toggleMark();
    });
  }, [toggleMark]);

  // Publish this pane as the target for a mouse back/forward gesture. The
  // gesture itself is owned by `useBrowserMouseNavigation`, and by
  // `useDictation` for a button push-to-talk holds, since only it can tell a tap
  // from a hold; this just says "I am the pane it applies to, here is my history".
  //
  // Empty deps: every function reads a ref at call time, so the registration
  // never churns as the pane re-renders. `paneActive`'s own inputs (hover, focus
  // inside) are refs and live DOM for the same reason.
  useEffect(() => registerBrowserNavigationTarget({
    isActive: () => hoveredRef.current
      || (!!paneRef.current && paneRef.current.contains(document.activeElement)),
    webContentsId: () => registeredWebContentsIdRef.current,
    // report-ok: a guest that is not attached has no history, so the answer is no.
    canGoBack: () => { try { return webviewRef.current?.canGoBack() ?? false; } catch { return false; } },
    // report-ok: a guest that is not attached has no history, so the answer is no.
    canGoForward: () => { try { return webviewRef.current?.canGoForward() ?? false; } catch { return false; } },
    // report-ok: a guest that is not attached has no page to go back from.
    goBack: () => { try { webviewRef.current?.goBack(); } catch { /* not attached */ } },
    // report-ok: a guest that is not attached has no page to go forward from.
    goForward: () => { try { webviewRef.current?.goForward(); } catch { /* not attached */ } },
  }), []);

  // An agent driving this pane must never take the user's keyboard focus. Main
  // announces each drive; this puts focus back if Chromium moved it into the
  // guest. Inert while no agent is driving. See
  // `.claude/rules/agent-driven-focus.md`.
  useAgentInputFocusGuard({ paneRef, guestWebContentsIdRef: registeredWebContentsIdRef });

  // Publish the drive as VISIBLE state, keyed by session.
  //
  // Interacting with a page means clicking it, and a click gives the guest real
  // keyboard focus - so the focus move cannot be designed away. It is shown
  // instead: the terminal dims and this pane is highlighted, so the user can see
  // where their typing will land rather than finding out afterwards. This pane is
  // the only component that knows both the guest id the signal carries and the
  // sessionId the consumers are addressed by, so the translation lives here.
  useEffect(() => {
    const browser = window.electronAPI?.browser;
    if (!browser?.onAgentInput) return;
    const unsubscribe = browser.onAgentInput((webContentsId, active, reason) => {
      if (webContentsId !== registeredWebContentsIdRef.current) return;
      // The active edge carries the reason the agent gave in open_pane, for the
      // label below (decision 46).
      useAgentDriveStore.getState().setAgentDriving(sessionId, active, active ? reason : undefined);
    });
    return () => {
      unsubscribe();
      // A pane unmounting mid-drive would otherwise leave the terminal dimmed
      // with nothing left to un-dim it.
      useAgentDriveStore.getState().setAgentDriving(sessionId, false);
    };
  }, [sessionId]);

  // The viewport an agent imposed on THIS guest, as a chip in the toolbar.
  //
  // Local state, like `zoomFactor` and `agentDriving` beside it, rather than a
  // store: the pane never remounts (see
  // `.claude/rules/retained-pane-never-remounts.md`), so there is nothing to
  // rehydrate, and the value belongs to one guest rather than to the app.
  //
  // The seed read is not redundant with the push. A pane that mounts AFTER the
  // override was set never saw it - which is exactly the pop-out case, where
  // the agent sizes a window whose renderer then starts up fresh - so it asks
  // once on registration rather than showing nothing.
  useEffect(() => {
    const browser = window.electronAPI?.browser;
    if (!browser?.onViewportOverride) return;
    let cancelled = false;
    const unsubscribe = browser.onViewportOverride((webContentsId, override) => {
      if (webContentsId !== registeredWebContentsIdRef.current) return;
      setViewportOverride(override);
    });
    if (registeredGuestId != null && browser.getViewportOverride) {
      void browser.getViewportOverride(registeredGuestId).then((seeded) => {
        // Never clobber a push that landed while this was in flight: the push
        // is newer by definition.
        if (!cancelled && seeded) setViewportOverride((current) => current ?? seeded);
      });
    }
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [registeredGuestId]);

  // Tell main how big this pane actually is.
  //
  // Main cannot work it out: its only handle is the host BrowserWindow, which
  // is the whole app, while the pane is one side of a split inside a
  // task-detail window inside it. An agent asking to render at 1920 needs the
  // real number to pick a zoom that fits, and with main's number the fit came
  // out as "no zoom needed" and the page stayed cropped.
  //
  // The container is measured rather than the `<webview>` itself: the guest
  // fills it exactly (`inset: 0`), and the element's own box is not observable
  // in the same way. Reported on mount and on every resize, so dragging the
  // split or resizing the window keeps it true; the registry drops a report
  // that has not changed, so a drag does not churn.
  useEffect(() => {
    const container = overlayContainerRef.current;
    if (!container || registeredGuestId == null) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const report = () => {
      timer = null;
      const rect = container.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;
      void window.electronAPI?.browser?.setPaneWidgetSize?.(registeredGuestId, rect.width, rect.height);
    };
    const observer = new ResizeObserver(() => {
      // TRAILING debounce, not a frame coalesce. A splitter drag changes this
      // box on every pointer move, so per-frame coalescing still sends ~60 IPC
      // a second for the whole drag - and every one of them is stale the
      // instant it lands. Nothing reads this value continuously: it is
      // consumed once, when an agent asks for a viewport and the fit zoom has
      // to be computed, so the only report that matters is the one after the
      // drag settles. Mirrors the 200ms PTY resize debounce.
      if (timer) clearTimeout(timer);
      timer = setTimeout(report, PANE_WIDGET_REPORT_DEBOUNCE_MS);
    });
    observer.observe(container);
    report();
    return () => {
      if (timer) clearTimeout(timer);
      observer.disconnect();
    };
  }, [registeredGuestId]);

  const handleClearViewport = useCallback(() => {
    const guestId = registeredWebContentsIdRef.current;
    if (guestId == null) return;
    void window.electronAPI?.browser?.clearViewportOverride?.(guestId);
  }, []);

  const atMinZoom = zoomFactor <= MIN_ZOOM + 1e-6;
  const atMaxZoom = zoomFactor >= MAX_ZOOM - 1e-6;
  // Named for the messages that carry them. The pane's text resolves through
  // `i18n._` rather than `useLingui()`: a hook added here changes this
  // component's Fast Refresh signature, and a remount destroys the guest.
  const zoomPercent = Math.round(zoomFactor * 100);
  const viewportWidth = viewportOverride?.measured.width ?? 0;
  const viewportHeight = viewportOverride?.measured.height ?? 0;
  const ctrlScrollDetail = i18n._(msg`Or Ctrl+scroll wheel`);
  const reloadLabel = i18n._(msg({ message: 'Reload', context: 'Action' }));
  const projectDefaultLabel = i18n._(msg`This URL is the project default`);

  return (
    <div
      ref={paneRef}
      onMouseEnter={() => { hoveredRef.current = true; }}
      onMouseLeave={() => { hoveredRef.current = false; }}
      className="flex flex-col h-full min-h-0 bg-surface"
      data-testid="browser-pane"
      // Keeps the dictation chip anchored to the note input inside THIS pane,
      // rather than spilling over the terminal beside it. See
      // `utils/dictation-anchor.ts`.
      {...{ [ANCHOR_BOUNDS_ATTRIBUTE]: '' }}
    >
      {/* URL bar. This IS the browser pane's top bar (its identity is the URL it
          already shows), so unlike Changes/Stats it needs no separate surface
          header - the pop-out control just takes its predictable top-right slot at
          the end of this toolbar. Hidden inside a pop-out window (its descriptor is
          set), whose OS title bar already provides identity. */}
      <form
        onSubmit={handleUrlSubmit}
        className="flex items-center gap-1 px-2 py-1.5 border-b border-edge flex-shrink-0"
        data-testid="browser-url-form"
      >
        {/* Stop: LEADING, in the position the Command Terminal gives its Stop,
            behind its own divider. Placement was chosen by slip risk, measured
            on a live preview: the trailing end sits beside pop-out, a
            high-traffic control, so a slip there costs the page's state often;
            Back / Forward / Reload are low-traffic (the mouse back button takes
            over), so a slip here lands on something cheap.

            LABELLED and TINTED, unlike Stop terminal's icon-only control, and
            the difference is the neighbourhood rather than a change of mind.
            Stop terminal has no lookalikes beside it; this one sits in a row of
            three grey nav glyphs at a similar size, so icon-only was filed by
            the eye as a fourth nav button (tried on a live preview, at 14px and
            again at 18px). The destructive tint is the same visual language as
            the kebab's destructive items, so it reads as consequential before
            the word is read.

            The label NAMES THE OBJECT, and that is the part that took four
            tries. This pane has three plausible things to "stop" - the agent
            driving the page, the page load, and the browser itself - so a bare
            verb ("Stop", "Close") leaves the object to inference, and two of
            the three readings are wrong. "Close browser" cannot be read as
            either, it pairs with the Browser pill's Hide / Show, and it matches
            the kebab word for word. It also fails safe: a user who expects the
            pill's hide loses a page reload, whereas a user who expects to halt
            the agent would lose their tab AND their model of the app.

            The glyph deliberately does NOT change while the agent drives. It
            used to swap to the working activity ring, which made the control
            read as spinner-plus-Stop, i.e. "cancel this operation" - the exact
            wrong reading, at the moment it is most likely. The pane already
            says "Agent typing here" and takes the accent border; this button
            has one job and one appearance. 18px CircleStop, Stop terminal's
            size.

            Discards the guest and frees its memory; the Browser pill only
            hides.

            NOT offered inside a pop-out window (same guard the pop-out button
            uses). This component's close path is renderer-local: it clears
            `browserOpenTasks` in ITS OWN store, and a pop-out is a separate
            renderer whose store the board does not share - and which renders
            this pane unconditionally anyway. Clicking it there would retire the
            agent's handle in main (locking it out with `surface-gone`) while
            the guest stayed mounted and its memory stayed spent: the worst of
            both. The pop-out's OS close button already unmounts the pane, which
            unregisters the guest properly. */}
        {!isPopOutWindow() && (
        <Tooltip label={i18n._(msg`Close the browser and free its memory. Show reopens the page.`)}>
          <button
            type="button"
            onClick={handleCloseBrowser}
            className="flex items-center gap-1.5 px-2 py-1 rounded border border-red-400/30 bg-red-400/10 text-xs text-red-300 hover:bg-red-400/20 hover:text-red-200 transition-colors flex-shrink-0 whitespace-nowrap"
            aria-label={i18n._(msg`Close browser`)}
            data-testid="browser-close"
          >
            <CircleStop size={18} />
            <Trans>Close browser</Trans>
          </button>
        </Tooltip>
        )}
        {!isPopOutWindow() && (
          <div className="w-px h-5 bg-edge mx-1 flex-shrink-0" aria-hidden="true" />
        )}
        <Tooltip label={tipLabel({ disabled: !canGoBack, disabledReason: i18n._(msg`No earlier page`), tip: i18n._(msg`Back`) })}>
          <button
            type="button"
            onClick={() => webviewRef.current?.goBack()}
            disabled={!canGoBack}
            className="p-1.5 text-fg-muted hover:text-fg hover:bg-surface-hover rounded transition-colors disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-fg-muted disabled:cursor-default"
            aria-label={i18n._(msg`Back`)}
          >
            <ArrowLeft size={14} />
          </button>
        </Tooltip>
        <Tooltip label={tipLabel({ disabled: !canGoForward, disabledReason: i18n._(msg`No forward page`), tip: i18n._(msg`Forward`) })}>
          <button
            type="button"
            onClick={() => webviewRef.current?.goForward()}
            disabled={!canGoForward}
            className="p-1.5 text-fg-muted hover:text-fg hover:bg-surface-hover rounded transition-colors disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-fg-muted disabled:cursor-default"
            aria-label={i18n._(msg`Forward`)}
          >
            <ArrowRight size={14} />
          </button>
        </Tooltip>
        <Tooltip label={reloadLabel} keys="browser.reload">
          <button
            type="button"
            onClick={() => webviewRef.current?.reload()}
            className="p-1.5 text-fg-muted hover:text-fg hover:bg-surface-hover rounded transition-colors"
            aria-label={reloadLabel}
          >
            <RotateCcw size={14} />
          </button>
        </Tooltip>
        {/* The drive cue is NOT in this row. It lives over the page, in the
            overlay container below, for three reasons that were all reported
            from real use: an inline child here is ~110px the URL field pays
            for, it appears and disappears on the router's 400ms burst window
            so it shifts the row twice per pause, and it described the wrong
            pane. The terminal is the surface that still takes your keystrokes;
            the page is the one that cannot. */}
        <input
          type="text"
          value={urlInput}
          onChange={(event) => setUrlInput(event.target.value)}
          // i18n-ok: an example URL, which reads the same in every language.
          placeholder="https://example.com"
          className="flex-1 bg-surface-input text-fg text-xs px-2 py-1 rounded border border-edge-input focus:outline-none focus:border-accent min-w-0"
          spellCheck={false}
          data-testid="browser-url-input"
        />
        {/* Pressing Enter inside the URL input submits the form -- no Go button needed. */}
        <button type="submit" className="hidden" aria-hidden="true" tabIndex={-1} />
        <Tooltip
          label={matchesProjectDefault
            ? projectDefaultLabel
            : i18n._(msg`Save as project default for all tasks`)}
        >
          <button
            type="button"
            onClick={handleSaveAsProjectDefault}
            disabled={matchesProjectDefault || pinning}
            className={`flex items-center justify-center self-stretch aspect-square rounded border transition-colors flex-shrink-0 ${
              matchesProjectDefault
                ? 'bg-accent/15 border-accent/40 text-accent-fg cursor-default'
                : 'bg-surface-input border-edge-input text-fg-muted hover:text-fg hover:bg-surface-hover hover:border-accent/50'
            }`}
            aria-label={matchesProjectDefault
              ? projectDefaultLabel
              : i18n._(msg`Save as project default`)}
            data-testid="browser-pin-project"
          >
            {pinning
              ? <LoaderCircle size={14} className="animate-spin" />
              : <Pin size={14} strokeWidth={matchesProjectDefault ? 2 : 1.75} fill={matchesProjectDefault ? 'currentColor' : 'none'} />}
          </button>
        </Tooltip>
        {/* An agent set the viewport this page lays out against. Nothing else
            on screen can say so: the guest's own element never changes size, so
            without this the page simply renders at a width the user cannot
            account for - and on a docked pane it may be showing only part of
            that layout.

            It takes the ZOOM PILL'S SLOT and its shape: a grouped pill of a
            status segment and an action, sharing one rounded surface. Matching
            the control it stands in for keeps the row from reflowing as one
            swaps for the other, and keeps the height identical - a taller
            toolbar shrinks the <webview>'s flex height, which resizes the real
            guest and relayouts the page, a visible change caused by the
            indicator for the change.

            Shows the MEASURED viewport, never the request. They differ often
            enough to matter (a window loses its frame and this pane's own
            chrome to the viewport, a lane can be clamped), and a number here
            that the page never laid out against would be worse than none.

            Reset is LABELLED rather than an X, for the reason Close browser is:
            an 11px glyph in a 15px box is not a target anyone can hit, and the
            pane has already learned once that a bare icon in this row reads as
            something else. The word also names what it undoes, which an X does
            not - this resets the viewport, it does not close anything. */}
        {viewportOverride && (
          <>
            <div className="w-px h-5 bg-edge mx-1 flex-shrink-0" aria-hidden="true" />
            {/* `h-7` is load-bearing, and it is why the zoom pill carries it
                too: the chip REPLACES that pill, so the two must be the same
                height or the swap moves the row.

                This row is the guest's sibling in a flex column, so its height
                is pixels the `<webview>` does not get. Left to itself the chip
                is 26.5 (`py-1` around 11px text) against the pill's 28
                (`p-1.5` around a 14px icon), so the page GROWS 1.5px the
                moment an override lands. Reported from a live drive as
                `maxWindowViewport` coming back 1272 on the first set_viewport
                of a session and 1274 on every call after it, which reads as
                the tool contradicting itself.

                It only bites in a POP-OUT, which is what made it hard to see:
                docked, the row is pinned at 28 by Close browser and the
                pop-out button, and both of those are hidden inside a pop-out
                window (the pin is `self-stretch`, so it follows rather than
                drives). There the pill is the tallest thing in the row. */}
            <div
              className="flex items-stretch h-7 bg-surface-input border border-edge-input rounded overflow-hidden flex-shrink-0"
              data-testid="browser-viewport-chip"
            >
              <Tooltip label={i18n._(msg`An agent set this page to render at ${viewportWidth} x ${viewportHeight} CSS pixels. Reset to use the pane's own size again.`)}>
                <span className="flex items-center gap-1 px-2 text-[11px] text-accent whitespace-nowrap tabular-nums">
                  <Monitor size={11} />
                  <Trans>{viewportWidth} x {viewportHeight}</Trans>
                  {/* The scale, only when there is one. A fitted pane renders the
                      layout smaller than life, and that is the fact the zoom pill
                      would have carried; a real window resize is 1:1 and the
                      suffix would be noise. */}
                  {Math.abs(zoomFactor - 1) > 0.005 && (
                    <span className="text-accent/70"><Trans>at {zoomPercent}%</Trans></span>
                  )}
                </span>
              </Tooltip>
              <Tooltip label={i18n._(msg`Reset this page to the pane's own size`)}>
                <button
                  type="button"
                  onClick={handleClearViewport}
                  className="px-2 py-1 text-[11px] text-fg-muted hover:text-fg hover:bg-surface-hover transition-colors border-l border-edge-input"
                  aria-label={i18n._(msg`Reset viewport`)}
                  data-testid="browser-viewport-reset"
                >
                  <Trans context="Action">Reset</Trans>
                </button>
              </Tooltip>
            </div>
          </>
        )}
        {/* The zoom pill YIELDS to the viewport chip while an override is
            active, rather than sitting beside it.

            Not only for tidiness: the two govern the same thing. An override
            is applied pre-scaled by the zoom (the page lays out at override
            divided by zoom), so a user zooming while one is active silently
            changes the viewport out from under the number the chip is
            displaying. Two controls over one value, one of which quietly
            invalidates the other's readout, is the ambiguity worth removing.
            The chip carries the scale percentage instead, and its reset brings
            this control straight back. */}
        {!viewportOverride && (
        <>
        <div className="w-px h-5 bg-edge mx-1 flex-shrink-0" aria-hidden="true" />
        {/* Grouped zoom pill: ZoomOut | % | ZoomIn share one rounded surface,
            individual buttons drop their own rounding so the group reads as a
            single unit (Chrome-style zoom toolbar). */}
        <div
          className="flex items-stretch h-7 bg-surface-input border border-edge-input rounded overflow-hidden"
          data-testid="browser-zoom-pill"
        >
          <Tooltip
            label={tipLabel({ disabled: atMinZoom, disabledReason: i18n._(msg`Already at the smallest zoom`), tip: i18n._(msg`Zoom out`) })}
            keys={atMinZoom ? undefined : 'browser.zoomOut'}
            detail={atMinZoom ? undefined : ctrlScrollDetail}
          >
            <button
              type="button"
              onClick={zoomOut}
              disabled={atMinZoom}
              className="p-1.5 text-fg-muted hover:text-fg hover:bg-surface-hover transition-colors disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-fg-muted disabled:cursor-default"
              aria-label={i18n._(msg`Zoom out`)}
              data-testid="browser-zoom-out"
            >
              <ZoomOut size={14} />
            </button>
          </Tooltip>
          <Tooltip label={i18n._(msg`Reset zoom to 100%`)} keys="browser.zoomReset">
            <button
              type="button"
              onClick={resetZoom}
              className="px-1.5 py-1 text-xs text-fg-muted hover:text-fg hover:bg-surface-hover transition-colors tabular-nums min-w-[3.25rem]"
              aria-label={i18n._(msg`Reset zoom (current ${zoomPercent}%)`)}
              data-testid="browser-zoom-reset"
            >
              {zoomPercent}%
            </button>
          </Tooltip>
          <Tooltip
            label={tipLabel({ disabled: atMaxZoom, disabledReason: i18n._(msg`Already at the largest zoom`), tip: i18n._(msg`Zoom in`) })}
            keys={atMaxZoom ? undefined : 'browser.zoomIn'}
            detail={atMaxZoom ? undefined : ctrlScrollDetail}
          >
            <button
              type="button"
              onClick={zoomIn}
              disabled={atMaxZoom}
              className="p-1.5 text-fg-muted hover:text-fg hover:bg-surface-hover transition-colors disabled:opacity-30 disabled:hover:bg-transparent disabled:hover:text-fg-muted disabled:cursor-default"
              aria-label={i18n._(msg`Zoom in`)}
              data-testid="browser-zoom-in"
            >
              <ZoomIn size={14} />
            </button>
          </Tooltip>
        </div>
        </>
        )}
        {/* Pop-out in its predictable top-right slot. Hidden inside a pop-out
            window (descriptor set); shown only for the in-app embed. */}
        {!isPopOutWindow() && projectId && (
          <>
            <div className="w-px h-5 bg-edge mx-1 flex-shrink-0" aria-hidden="true" />
            <PopOutButton kind="browser" params={{ taskId, projectId }} label={i18n._(msg`Open in new window`)} />
          </>
        )}
      </form>

      {/* Webview + canvas overlay */}
      <div ref={overlayContainerRef} className="relative flex-1 min-h-0 bg-white" data-annotation-bar-bounds="">
        {/* `webview` is an Electron-only intrinsic; the typing in webview-types.ts adds it to JSX.
         *  pointer-events:none while drawing - Electron's <webview> is a guest process that
         *  doesn't always honor normal CSS stacking, so we explicitly turn off its event
         *  capture when the canvas overlay needs to receive draws. */}
        <webview
          ref={webviewRef as unknown as React.Ref<HTMLElement>}
          src={initialSrc}
          // Per-task persistent cookie jar, or the project's terminals jar for
          // a Command Terminal (browserPartitionForOwner, computed above). The jar follows the task through any worktree path change;
          // the project identity jar shares the IdP login across tasks. Settings
          // -> Browser -> Clear browser data wipes them.
          partition={partition}
          webpreferences={guestOwner}
          // Electron disables window.open inside the guest OUTRIGHT unless this
          // is present, so without it the main-process window-open policy never
          // even runs and every popup-based sign-in is a dead button.
          //
          // Unconditional on purpose. This attribute is NOT the trust boundary -
          // a renderer cannot be trusted to set it honestly, and the main-process
          // handler is what actually enforces policy (hardened webPreferences,
          // http(s) only, the guest's own cookie jar, a chromed window titled with
          // its real origin). Gating it behind a setting would only recreate the
          // dead-button symptom behind a switch nobody would find.
          // Spread, not inline: React types the attribute boolean but a boolean
          // is silently dropped. See ALLOW_POPUPS_ATTRIBUTE for the full reason.
          {...ALLOW_POPUPS_ATTRIBUTE}
          style={{
            position: 'absolute',
            inset: 0,
            width: '100%',
            height: '100%',
            // Inert while an agent drives, for the same mechanical reason as
            // Mark mode: a `<webview>` is a guest process that does not
            // reliably honour CSS stacking, so a scrim on top of it is not
            // enough on its own and the guest's own event capture has to go.
            // A stopped page is under its cover, and a guest's capture would
            // otherwise reach past it the same way.
            pointerEvents: markMode || driveBlocking || crashKind !== null ? 'none' : 'auto',
          }}
          data-testid="browser-webview"
        />
        <canvas
          ref={canvasRef}
          {...handlers}
          {...{ [KEEPS_PANE_FOCUS_ATTRIBUTE]: '' }}
          style={{
            position: 'absolute',
            inset: 0,
            width: '100%',
            height: '100%',
            pointerEvents: markMode ? 'auto' : 'none',
            cursor: markMode ? 'crosshair' : 'default',
          }}
          data-testid="browser-overlay"
        />
        {/* Mark and Undo, floating over the page. Always
            mounted, and AFTER the webview, which stays child 0: anything added
            before it would remount the guest. */}
        <AnnotationBar
          ref={barRef}
          corner={barCorner}
          onCornerChange={(corner) => {
            setBarCorner(corner);
            writeBarCorner(projectId, corner);
          }}
          markActive={markMode}
          canUndo={canUndoLastMark(annotations.session)}
          faded={strokeActive}
          onToggleMark={toggleMark}
          onUndo={undoAnnotationMark}
        />
        {!pageReady && (
          <div
            className="absolute inset-0 flex items-center justify-center bg-surface pointer-events-none"
            data-testid="browser-pane-page-loading"
          >
            <LoaderCircle size={20} className="animate-spin text-fg-muted" />
          </div>
        )}
        {/* The page stopped. After the webview, so no sibling index above the
            guest moves; it stacks over the annotation bar. */}
        {crashKind !== null && <BrowserCrashedState kind={crashKind} onReload={reloadPage} />}
        {/* An agent is driving this page, said on the page rather than in the
            toolbar.
         *
         *  ALWAYS MOUNTED, opacity-toggled. A conditional mount here would be
         *  safe for the guest (the webview is child 0 and this is last), but a
         *  transition needs both ends of the animation to exist, and mounting
         *  at opacity 0 is the same pattern the retained-pane path already
         *  relies on.
         *
         *  IT SWALLOWS THE POINTER, and that is the point rather than a side
         *  effect. Three reasons, and the third is the one that makes it a
         *  correctness fix rather than a cosmetic one:
         *
         *    1. The veil and the label already say the pane is untouchable.
         *       Leaving the mouse live made the picture a lie.
         *    2. A click mid-run races the agent: following a link changes the
         *       page under a verification that is still in progress.
         *    3. Clicking in USED TO STRAND THE USER'S TYPING. The click is a
         *       gesture away from the guarded element, so the renderer's focus
         *       guard disarms and `restoreTarget` goes null - while main is
         *       still unconditionally preventDefaulting every keyDown at the
         *       guest. Keystrokes then reached neither the page nor the
         *       terminal and were dropped in silence. With the pointer
         *       swallowed there is no way to reach that state.
         *
         *  The cost is real and is accepted: you cannot scroll the page to
         *  follow along while a run is open. The toolbar is outside this
         *  container and stays live throughout, so Close browser, the note
         *  input, Draw and Inspect all still work, and a run closes on its own
         *  timer - a stuck veil cannot lock the pane away permanently.
         *
         *  The veil is a NEUTRAL grey rather than black: a dark app under a
         *  black wash is nearly unchanged, and a dark app is most of what gets
         *  tested in here.
         *
         *  It is the SUPPORTING cue though, not the primary one. The breathing
         *  ring is. Reported from a live drive as "on a white background the
         *  dim isn't coming through" - and it WAS applied; a viewer simply
         *  cannot tell a veiled white page from a page that is grey, because
         *  they never see the two side by side. A tint needs a baseline and
         *  motion does not, which is why `.kng-drive-pulse` carries the state.
         *
         *  Timing is owned by `useAgentDriveVeil`, not by this element: the
         *  grace period is what stops a one-click drive painting at all. The
         *  fade out is longer than the fade in on purpose - by the time it
         *  runs the guest has been released, so the veil is reporting an
         *  ending rather than a state. */}
        {/* LAYER 1: the pointer block, and the edge that admits to it.
         *
         *  Runs on the RAW drive signal rather than the shaped one, and that
         *  split is the whole point. The two answer different questions. The
         *  veil below asks "is this a run worth announcing", which has to
         *  wait or it flashes on a one-off call. Blocking asks "is the agent
         *  driving RIGHT NOW", which cannot wait at all: while the two shared
         *  an envelope the FIRST call of every run went unguarded for a whole
         *  inter-call gap (median 1.6s, up to 4.4s), which is exactly the
         *  window where a user click races the agent for the page.
         *
         *  The ring rides with it so the pane is never silently dead - a
         *  blocked page with no visible reason is worse than an unblocked
         *  one. An EDGE rather than a wash, so a brief block during a one-off
         *  call reads as a pulse at the border instead of the whole page
         *  dimming and undimming. It only BREATHES once the run is real, so
         *  motion still means sustained control rather than a single touch. */}
        <div
          className={`absolute inset-0 cursor-default transition-opacity duration-150 ${
            driveBlocking ? 'opacity-100 pointer-events-auto' : 'opacity-0 pointer-events-none'
          }`}
          data-testid="browser-agent-blocking"
          data-blocking={driveBlocking ? 'true' : 'false'}
          aria-hidden={!driveBlocking}
        >
          {/* The pulse class is applied only WHILE driving, never left on the
              resting element. An infinite opacity animation keeps being
              ticked and composited even under `opacity: 0`, and this subtree
              is mounted for the life of every Browser pane in every open task
              window - so leaving it running would be a permanent background
              cost for a cue nobody is looking at. Restarting the keyframe from
              phase zero on each run is fine here; unlike the shared activity
              marks there is no sibling for it to stay in phase with. */}
          <div className={`absolute inset-0 ring-2 ring-inset ring-accent/70 ${agentDriving ? 'kng-drive-pulse' : ''}`} />
        </div>
        {/* LAYER 2: the announcement, which never takes the pointer - layer 1
         *  owns that. Separated so the heavy treatment can stay slow and
         *  deliberate while the guard underneath it is instant.
         *
         *  Two exit speeds, because the two ways a run ends feel nothing
         *  alike. A run that WOUND DOWN (the link window expired) gets the
         *  slow fade: it reads as an ending rather than as something abruptly
         *  gone. A run the user STOPPED gets a fast one - they pressed the
         *  key and are waiting to see that it landed. */}
        <div
          className={`absolute inset-0 pointer-events-none transition-opacity ${
            agentDriving
              ? 'opacity-100 duration-200'
              : `opacity-0 ${driveStopped ? 'duration-100' : 'duration-500'}`
          }`}
          data-testid="browser-agent-driving"
          data-driving={agentDriving ? 'true' : 'false'}
          aria-hidden={!agentDriving}
        >
          <div className="absolute inset-0 bg-[rgb(113_113_122/0.26)]" />
          {/* The label sits on the annotation bar's row, centred, held clear of
              a bar in either bottom corner by inline padding of the bar's width
              plus its 8px inset and a gap (decision 46, option 4D). It carries
              the reason the agent gave in open_pane as one sentence, "Agent is
              <reason>", and goes with the veil when the run ends (option 1A).
              A reason too long for the pane is cut with an ellipsis. It has no
              tip: this layer never takes the pointer, and the agent's own
              open_pane call shows the whole reason in its terminal. */}
          <div
            className="absolute inset-x-0 bottom-2 flex items-center justify-center"
            style={{ paddingInline: barBox.width + 14, height: barBox.height || undefined }}
            data-testid="browser-agent-driving-row"
          >
            <span
              className="flex min-w-0 items-center gap-1.5 rounded bg-[rgb(9_11_18/0.82)] px-2 py-1 text-[11px] text-fg"
              data-testid="browser-agent-driving-label"
            >
              <span className={`h-1.5 w-1.5 shrink-0 rounded-full bg-active ${agentDriving ? 'kng-drive-pulse' : ''}`} />
              <span className="truncate">
                {driveReason
                  ? <Trans comment="reason is the agent's own words, in English, written to follow 'Agent is'">Agent is {driveReason}</Trans>
                  : <Trans>Agent is driving</Trans>}
              </span>
            </span>
          </div>
        </div>
      </div>

      {/* Below the page: the annotations composer once something is marked,
          otherwise today's single note row. Both sit AFTER the page container,
          so neither can shift the webview's place in the tree. While Mark is
          on, a press on their chrome leaves focus in the note being written;
          clicks still land, only the focus move is stopped. */}
      <div
        className="flex flex-col flex-shrink-0"
        {...(markMode ? { [KEEPS_PANE_FOCUS_ATTRIBUTE]: '' } : {})}
        onMouseDown={(event) => {
          if (markMode && !(event.target instanceof HTMLInputElement)) event.preventDefault();
        }}
      >
        {hasAnnotations ? (
          <AnnotationComposer
            rows={annotations.rows}
            canStartNext={canStartNext(annotations.session)}
            atCap={annotations.session.annotations.length >= MAX_ANNOTATIONS}
            modeActive={markMode}
            rowsMaxHeight={annotationRowsMaxHeight(paneHeight)}
            sending={sending}
            sendableCount={annotations.sendableCount}
            onSelect={annotations.select}
            onNoteChange={annotations.changeNote}
            onNext={annotations.next}
            onRemove={annotations.remove}
            onRemoveItem={annotations.removeOne}
            onHoverAnnotation={annotations.setHoveredAnnotationId}
            onHoverItem={annotations.setHoveredItemId}
            onClear={annotations.clearAll}
            onSend={() => void handleSend()}
            onActiveNoteFocused={onActiveNoteFocused}
          />
        ) : (
          <div className="flex items-center gap-2 px-2 py-1.5 border-t border-edge">
            {/* A bare Enter sends, and the absent modifier check is deliberate:
                `submitTextTarget` commits a dictation target by dispatching a
                plain Enter on the field, so requiring Ctrl/Cmd here would leave
                push-to-talk unable to send a note at all. */}
            <input
              ref={noteInputRef}
              type="text"
              value={note}
              onChange={(event) => setNote(event.target.value)}
              onKeyDown={(event) => {
                if (event.key !== 'Enter' || event.shiftKey || sending) return;
                event.preventDefault();
                void handleSend();
              }}
              placeholder={i18n._(msg`What should the agent do with this?`)}
              className="flex-1 bg-surface-input text-fg text-xs px-2 py-1 rounded border border-edge-input focus:outline-none focus:border-accent min-w-0"
              spellCheck={true}
              data-testid="browser-note-input"
            />
            <Tooltip label={i18n._(msg`Send to agent`)} detail={i18n._(msg`Enter in the note also sends`)}>
              <button
                type="button"
                onClick={() => void handleSend()}
                disabled={sending}
                className="flex items-center gap-1 px-3 py-1 text-xs text-accent-on bg-accent-emphasis hover:bg-accent rounded transition-colors disabled:opacity-50"
                data-testid="browser-send"
              >
                {sending ? <LoaderCircle size={12} className="animate-spin" /> : <Send size={12} />}
                <Trans>Send</Trans>
              </button>
            </Tooltip>
          </div>
        )}
      </div>

      {error && (
        <div
          className="px-2 py-1 text-[11px] text-red-400 flex-shrink-0 border-t border-edge"
          data-testid="browser-send-error"
        >
          {error}
        </div>
      )}
    </div>
  );
}

