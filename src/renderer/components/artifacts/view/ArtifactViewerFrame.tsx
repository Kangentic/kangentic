import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import { DesignerEdge } from './DesignerSign';
import { LiveLinkPage } from './LiveLinkPage';
import { useLingui } from '@lingui/react/macro';
import { CircleAlert } from 'lucide-react';
import { PLUGINS_ATTRIBUTE, type WebviewElement } from '../../browser/webview-types';
import { captureGuestFrame } from '../../browser/guest-capture';
import { motionReduced } from '../../../utils/motion-reduced';
import { useConfigStore } from '../../../stores/config-store';
import { describeIpcError } from '../../../lib/ipc-error';
import { reportRendererFailure } from '../../../utils/renderer-failure';
import {
  ARTIFACT_VIEWER_PARTITION,
  VIEWER_GLOBAL,
  type ArtifactPickedElement,
  type ViewerEvent,
  type ViewerInsets,
  type ViewerMark,
  type ViewerMarkPlaces,
  type ViewerPoint,
  type ViewerShowFailure,
  type ViewerShowRequest,
  type ViewerShowResult,
  type ViewerTheme,
  type ViewerThemeColors,
  type ViewerVersionRef,
  type ViewerPressedTool,
  type ViewerTool,
  type ViewerToolKeys,
  type ViewerZoomKey,
  type ViewerViewKey,
  type ViewerViewState,
} from '../../../../shared/artifacts/artifact-viewer-protocol';
import type { ArtifactBoardSize } from '../../../../shared/types';

interface ArtifactViewerFrameProps {
  projectId: string;
  taskId: string;
  artifactId: string;
  version: ViewerVersionRef;
  /** The shown version's revision: a new one (its build saved again) loads it again in place. */
  revision?: string | null;
  /** The file of the PDF on screen, shown by Chromium's PDF viewer. */
  pdf?: string | null;
  theme: ViewerTheme;
  /** The app theme's name: the canvas takes that theme's own colors. */
  themeName: string;
  /** Show the Original, faded, beside the version: v1 is being drawn from it (#1370 [33]). */
  besideOriginal?: boolean;
  /** The Designer works, so the canvas's dots say it (#1526). */
  designerWorking: boolean;
  /** Room the view's floating controls take over the canvas. */
  insets: ViewerInsets;
  /** Where the canvas opens: the place the user left it, restored flat. Read once per load. */
  initialView?: ViewerViewState | null;
  /** The canvas was panned or zoomed and has come to rest. */
  onView?: (view: ViewerViewState) => void;
  /** A link's Original: its board made live opens this site over the canvas (#1370 [41]). */
  liveLinkUrl?: string | null;
  /** When the Original was last copied, so a new copy redraws the board. */
  originalSavedAt?: string | null;
  /** The live site closed; the Original is copied again from what it shows now. */
  onLiveLinkClosed?: () => void;
  /** The numbered marks to draw on the shown version (#1370 [17]). */
  marks?: ViewerMark[];
  /** Whether a press on a board marks it. Off when no agent could take the note. */
  marking?: boolean;
  /** While marking: Draw, Select, or neither (a drag moves the canvas). */
  tool?: ViewerTool;
  /** The Timeline is open: a drag moves the canvas, nothing marks it, and the canvas keeps its zoom and place from version to version. */
  viewOnly?: boolean;
  /** A saved picture of the version the Timeline is sliding past, over the one that is loaded. */
  picture?: string | null;
  /** While view only: the canvas was clicked. */
  onViewClick?: () => void;
  /** While view only: a key the Timeline answers to was pressed with the canvas focused. */
  onViewKey?: (key: ViewerViewKey) => void;
  /** A drag drew this stroke, in the pixels of a board of this size. */
  onStroke?: (board: number, boardTitle: string, points: ViewerPoint[], boardSize: ArtifactBoardSize) => void;
  /** A click on a still board picked this element. */
  onPick?: (board: number, boardTitle: string, element: ArtifactPickedElement) => void;
  /** In Select, a click picked nothing: off every board, or on a board's empty page. */
  onPickMissed?: () => void;
  /** The click that picked this element became a double click: take the pick back. */
  onPickWithdrawn?: (board: number, selector: string) => void;
  /** A note's mark was clicked. */
  onMark?: (number: number) => void;
  /** The canvas began to move; `onPlaces` follows once it rests. */
  onMoving?: () => void;
  /** Where the marks are on the canvas now. */
  onPlaces?: (places: ViewerMarkPlaces) => void;
  /** The mouse's back button was pressed over the canvas. */
  onBack?: () => void;
  /** Ctrl+Enter was pressed with the canvas focused. */
  onSend?: () => void;
  /** A note's mark was right-clicked at this point of the window, for its menu. */
  onBoardMenu?: (board: number, mark: number, x: number, y: number) => void;
  /** Copy, beside Play on a board's tab, was pressed. */
  onCopyBoard?: (board: number) => void;
  /** A Select drag on a still board: the element main found for it, or the box itself when it held none. */
  onBox?: (board: number, boardTitle: string, element: ArtifactPickedElement) => void;
  /** A tool's hotkey was pressed with the canvas focused. */
  onToolKey?: (tool: ViewerPressedTool) => void;
  /** Escape was pressed with the canvas focused, with a tool lit or nothing on the canvas to undo. `fromBoard` when a live board sent it. */
  onEscape?: (fromBoard: boolean) => void;
  /** A zoom hotkey was pressed with the canvas focused. */
  onZoomKey?: (zoom: ViewerZoomKey) => void;
  /** The tools' and the zoom control's hotkeys, which the canvas passes on when it has the keyboard. */
  toolKeys?: ViewerToolKeys;
  /** A board was made live (Play, or a double click), or none is. */
  onLiveChange?: (board: number | null) => void;
  /** The view's own toggle was pressed with the canvas focused. */
  onToggleView?: () => void;
  /** A press or a key in the canvas, which closes that menu. */
  onBoardMenuDismiss?: () => void;
  /** What the view asks of the canvas: glide to a mark, capture what shows. */
  handleRef?: Ref<ArtifactViewerHandle>;
}

export interface ArtifactViewerHandle {
  /** Move to the mark with this number and make it pop. */
  glideTo: (number: number, reduceMotion: boolean) => void;
  /** What the canvas shows now, as a PNG in base64, or null when the capture failed. */
  capture: () => Promise<string | null>;
  /** Glide back to 100%. */
  reset: () => void;
  /** Glide to the boards as wide as the view, or to every board at once, and keep them fitted until a drag or a zoom. */
  fitWidth: () => void;
  fitView: () => void;
  /** Put the live board back to a still. Answers whether one was live. */
  leaveLive: () => boolean;
  /** Hand the canvas the keyboard, so its zoom keys work once a note is written. */
  focus: () => void;
}

/** The app theme's own colors, read where they are drawn. */
function themeColors(): ViewerThemeColors {
  const style = getComputedStyle(document.documentElement);
  const edge = style.getPropertyValue('--color-edge').trim();
  return {
    background: style.getPropertyValue('--color-surface').trim(),
    dot: edge,
    muted: style.getPropertyValue('--color-fg-muted').trim(),
    border: edge,
    accent: style.getPropertyValue('--color-accent').trim(),
  };
}

const PNG_DATA_URL_PREFIX = 'data:image/png;base64,';

/**
 * The operation each failure the viewer page shows is reported under, or null for one that is no
 * defect: a version whose files are gone was deleted or replaced under the open view.
 */
const VIEWER_FAILURE_OPERATIONS = {
  bad_manifest: 'viewer_bad_manifest',
  load_failed: 'viewer_load_failed',
  no_token: 'viewer_no_token',
  not_found: null,
} as const satisfies Record<ViewerShowFailure, `viewer_${ViewerShowFailure}` | null>;

/**
 * Report a failure the viewer page showed. The page cannot report, so this does, with the reason
 * alone: its detail can quote the artifact.
 */
function reportViewerFailure(reason: ViewerShowFailure): void {
  const operation = VIEWER_FAILURE_OPERATIONS[reason];
  if (operation) reportRendererFailure('artifacts', operation, new Error('The artifact viewer showed a failure'));
}

/** What the page in the webview turned out to be. */
type ViewerPresence = 'present' | 'missing' | 'other_page';

/**
 * Whether the page in the webview has its viewer, asked once the page is done loading, or null
 * when nothing answers because the page is going away. `other_page` is the browser's own error
 * page, which `did-fail-load` reports.
 */
async function viewerPresence(webview: WebviewElement): Promise<ViewerPresence | null> {
  const question = `new Promise((resolve) => {
    const answer = () => resolve(window.${VIEWER_GLOBAL} ? 'present' : location.protocol === 'http:' ? 'missing' : 'other_page');
    if (document.readyState === 'complete') answer();
    else window.addEventListener('load', answer, { once: true });
  })`;
  try {
    return await webview.executeJavaScript<ViewerPresence>(question);
  } catch {
    // report-ok: the page went away under the question, which is what null says.
    return null;
  }
}

/** Chromium's code for a load something newer replaced. */
const ERR_ABORTED = -3;

/** What a webview's `did-fail-load` carries. Its URL holds the artifact's token, so it is never read. */
type ViewerLoadFailedEvent = Event & { errorCode?: number; isMainFrame?: boolean };

/** How many event polls in a row may fail while the viewer is there, before its events count as lost. */
const MAX_FAILED_POLLS = 3;

/**
 * One local artifact in the canvas viewer page (`src/artifact-viewer/`), served
 * by the loopback server and hosted in a `<webview>`. The renderer drives it
 * through `window.__kngViewer` with `executeJavaScript`, and reads its events
 * from the viewer's long poll, `next()` (`src/shared/artifacts/artifact-viewer-protocol.ts`).
 * A guest cannot post to its embedder, so the poll is the only way back.
 */
export function ArtifactViewerFrame({
  projectId, taskId, artifactId, version, revision, pdf, theme, themeName, besideOriginal = false, designerWorking, insets, initialView, onView, liveLinkUrl, originalSavedAt, onLiveLinkClosed,
  marks, marking = true, tool = 'draw', viewOnly = false, picture = null, onViewClick, onViewKey, onStroke, onPick, onPickMissed, onPickWithdrawn, onMark, onMoving, onPlaces, onBack, onSend, onBoardMenu, onBoardMenuDismiss, onCopyBoard, onBox, onToolKey, onEscape, onZoomKey, toolKeys, onLiveChange, onToggleView, handleRef,
}: ArtifactViewerFrameProps) {
  const { t } = useLingui();
  const webviewRef = useRef<WebviewElement | null>(null);
  // The saved place goes with the first show and with a show after a reload of the page. Every other
  // show (a new version, a revision, the end of a build) sends none: the page keeps the place the
  // canvas is at, which only the user moves. The place sent here is the last one the canvas came to
  // rest at, so sending it then would put back a pan still in motion.
  const pendingViewRef = useRef<ViewerViewState | null>(initialView ?? null);
  // The newest handlers, read when the viewer's events arrive: the poll outlives a render.
  const handlers = {
    onView, onLiveLinkClosed, onStroke, onPick, onPickMissed, onPickWithdrawn, onBack, onSend, onBoardMenu, onBoardMenuDismiss,
    onCopyBoard, onBox, onToolKey, onEscape, onZoomKey, onViewClick, onViewKey, onMark, onMoving, onPlaces, onLiveChange, onToggleView,
  };
  const handlersRef = useRef(handlers);
  useEffect(() => { handlersRef.current = handlers; });
  // The newest place the canvas came to rest at, so a reload of the page restores it.
  const lastViewRef = useRef<ViewerViewState | null>(initialView ?? null);
  const [viewerUrl, setViewerUrl] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ reason: string; detail: string | null } | null>(null);
  // Bumped on every dom-ready, so a reload of the viewer shows the version again
  // and starts a fresh poll.
  const [readyGeneration, setReadyGeneration] = useState(0);
  // The same count, moved at the event itself: an answer that lands before the render that a new
  // page's dom-ready asks for is told apart by it.
  const pageLoadsRef = useRef(0);
  // The theme the page loads with. A later change is a command, not a reload.
  const themeRef = useRef(theme);
  useEffect(() => { themeRef.current = theme; }, [theme]);
  // The board the viewer made live, as its events say.
  const [liveBoard, setLiveBoard] = useState<number | null>(null);
  // The same, for a press that arrives before the render its event asked for.
  const liveBoardRef = useRef<number | null>(null);
  const keepLiveBoard = useCallback((board: number | null) => {
    liveBoardRef.current = board;
    setLiveBoard(board);
  }, []);
  const leaveLive = useCallback((): boolean => {
    if (liveBoardRef.current === null) return false;
    keepLiveBoard(null);
    webviewRef.current?.executeJavaScript(`window.${VIEWER_GLOBAL}.setLive(null)`).catch(() => {
      // report-ok: the viewer reloaded or detached; a new page starts with no board live
    });
    return true;
  }, [keepLiveBoard]);
  const liveLinkShowing = Boolean(liveLinkUrl) && version === 'original' && liveBoard !== null;
  const refreshPlaces = useCallback(() => {
    webviewRef.current?.executeJavaScript<ViewerMarkPlaces>(`window.${VIEWER_GLOBAL}.markPlaces()`).then((places) => {
      handlersRef.current.onPlaces?.(places);
    }).catch(() => {
      // report-ok: the viewer reloaded or detached; its next `loaded` asks again
    });
  }, []);
  // Bumped on every `loaded`: a show clears the page's marks, so they go again.
  const [loadedGeneration, setLoadedGeneration] = useState(0);

  const keepView = useCallback((view: ViewerViewState) => {
    lastViewRef.current = view;
    handlersRef.current.onView?.(view);
  }, []);
  // The canvas says where it is once it rests. A command's own answer is heard at once, so its
  // control does not change a moment after the click.
  const command = useCallback((name: 'reset' | 'fitWidth' | 'fitView') => {
    webviewRef.current?.executeJavaScript<ViewerViewState | undefined>(`window.${VIEWER_GLOBAL}.${name}(${motionReduced()})`).then((view) => {
      if (view) keepView(view);
    }).catch(() => {
      // report-ok: the viewer reloaded or detached; a new page starts at its own view
    });
  }, [keepView]);

  useImperativeHandle(handleRef, () => ({
    focus: () => webviewRef.current?.focus(),
    leaveLive,
    reset: () => command('reset'),
    fitWidth: () => command('fitWidth'),
    fitView: () => command('fitView'),
    glideTo: (number, reduceMotion) => {
      webviewRef.current?.executeJavaScript(`window.${VIEWER_GLOBAL}.glideTo(${JSON.stringify(number)}, ${reduceMotion ? 'true' : 'false'})`).catch(() => {
        // report-ok: the viewer reloaded or detached; a glide is a convenience with nothing to redo
      });
    },
    capture: async () => {
      const webview = webviewRef.current;
      if (!webview) return null;
      // Every mark on screen first, so the picture holds all of each, a line past a board's edge included.
      let moved = false;
      try {
        moved = await webview.executeJavaScript<boolean>(`window.${VIEWER_GLOBAL}.showMarks()`) === true;
      } catch {
        // report-ok: the viewer reloaded or detached; the picture is taken as the canvas shows it
      }
      try {
        const frame = await captureGuestFrame(webview);
        return frame?.dataUrl.startsWith(PNG_DATA_URL_PREFIX) ? frame.dataUrl.slice(PNG_DATA_URL_PREFIX.length) : null;
      } catch (error) {
        // The notes still go without the picture; the agent reads the marks from the text.
        reportRendererFailure('artifacts', 'capture', error);
        return null;
      } finally {
        // The picture is taken: the canvas goes back to where the user left it.
        if (moved) {
          webview.executeJavaScript<ViewerViewState | null>(`window.${VIEWER_GLOBAL}.returnFromMarks()`).then((view) => {
            if (view) keepView(view);
          }).catch(() => {
            // report-ok: the viewer reloaded or detached, and the put-back went with the page; a new page opens at the last place the renderer kept
          });
        }
      }
    },
  }), [command, keepView, leaveLive]);
  // The copy of the Original the canvas draws. A new copy that lands while a
  // board is live waits for the person to leave: drawing it remounts the boards,
  // which would end the live board they just opened. Adjusted while rendering.
  const [drawnOriginalSavedAt, setDrawnOriginalSavedAt] = useState(originalSavedAt);
  if (liveBoard === null && drawnOriginalSavedAt !== originalSavedAt) setDrawnOriginalSavedAt(originalSavedAt);

  const onLiveLinkPageClosed = useCallback(() => handlersRef.current.onLiveLinkClosed?.(), []);

  const failureText = (reason: ViewerShowFailure): string => {
    switch (reason) {
      case 'not_found': return t`This version's files are gone.`;
      case 'bad_manifest': return t`This canvas has a canvas.json the view cannot read.`;
      case 'no_token': return t`The view lost its link to this artifact.`;
      case 'load_failed': return t`Couldn't load this artifact.`;
    }
  };

  useEffect(() => {
    // The frame is keyed by artifact where it mounts, so this runs once per
    // artifact and starts from the initial state.
    let cancelled = false;
    window.electronAPI.localArtifacts.urls(taskId, artifactId, projectId).then((urls) => {
      if (cancelled) return;
      const url = new URL(urls.viewerUrl);
      url.searchParams.set('theme', themeRef.current);
      for (const [name, color] of Object.entries(themeColors())) url.searchParams.set(name, color);
      setViewerUrl(url.toString());
    }).catch((error: unknown) => {
      // report-ok: main's IPC wrap reports a handler's rejection, and the view shows its reason.
      if (!cancelled) setFailure({ reason: t`Couldn't open this artifact.`, detail: describeIpcError(error) });
    });
    return () => { cancelled = true; };
  }, [projectId, taskId, artifactId, t]);

  useEffect(() => {
    const webview = webviewRef.current;
    if (!webview || !viewerUrl) return;
    const onReady = () => {
      // A reload of the page (a crash, a dev reload) opens where the user was.
      pendingViewRef.current = lastViewRef.current;
      pageLoadsRef.current += 1;
      setReadyGeneration((generation) => generation + 1);
    };
    // The page itself did not load: the loopback server is down, or refused it.
    const onLoadFailed = (event: Event) => {
      const { errorCode, isMainFrame } = event as ViewerLoadFailedEvent;
      if (isMainFrame !== true || errorCode === ERR_ABORTED) return;
      setFailure({ reason: t`Couldn't load this artifact.`, detail: null });
      reportRendererFailure('artifacts', 'viewer_page_load', new Error('The artifact viewer page did not load'), { viewer_page: { error_code: errorCode ?? 0 } });
    };
    webview.addEventListener('dom-ready', onReady);
    webview.addEventListener('did-fail-load', onLoadFailed);
    return () => {
      webview.removeEventListener('dom-ready', onReady);
      webview.removeEventListener('did-fail-load', onLoadFailed);
    };
  }, [viewerUrl, t]);

  // Each show starts with the insets of the moment; a change while it shows is a command, not a reload.
  const insetsRef = useRef(insets);
  useEffect(() => {
    if (insetsRef.current === insets) return;
    insetsRef.current = insets;
    webviewRef.current?.executeJavaScript(`window.${VIEWER_GLOBAL}.setInsets(${JSON.stringify(insets)})`).catch(() => {
      // report-ok: the viewer reloaded or detached; the next show carries the insets
    });
  }, [insets]);

  // Show the version, each time it changes and after each load of the page.
  useEffect(() => {
    const webview = webviewRef.current;
    if (!webview || readyGeneration === 0) return;
    let cancelled = false;
    const pageLoad = pageLoadsRef.current;
    const view = pendingViewRef.current;
    pendingViewRef.current = null;
    const request: ViewerShowRequest = {
      version,
      ...(revision ? { revision } : {}),
      labels: {
        play: t`Play`,
        fit: t({ message: 'Fit', context: 'button that zooms to one board' }),
        original: t`Original`,
        copy: t`Copy`,
        wireframe: t`Wireframe`,
        open: t({ message: 'Open', context: 'design decision not yet settled' }),
        resolved: t({ message: 'Resolved', context: 'design decision settled' }),
        playTip: t`Click and type in this board`,
        leaveTip: t`Leave this board`,
        fitTip: t`Zoom to this board`,
      },
      insets: insetsRef.current,
      reduceMotion: motionReduced(),
      ...(besideOriginal ? { beside: 'original' as const } : {}),
      ...(view ? { view } : {}),
      ...(pdf ? { pdf } : {}),
    };
    webview.executeJavaScript<ViewerShowResult>(`window.${VIEWER_GLOBAL}.show(${JSON.stringify(request)})`).then((result) => {
      // Overtaken by a newer show or a newer load of the page, or closed: whatever it found is not
      // what the view shows. A new load cancels this show only once React renders it, so an answer
      // can land first.
      if (cancelled || pageLoadsRef.current !== pageLoad) return;
      setFailure(result.ok ? null : { reason: failureText(result.reason), detail: result.detail });
      if (!result.ok) reportViewerFailure(result.reason);
    }).catch(async (error: unknown) => {
      if (cancelled) return;
      setFailure({ reason: t`Couldn't load this artifact.`, detail: describeIpcError(error) });
      // Three things reject the call. The page went away under it (a reload, whose dom-ready shows
      // the version again), the viewer's script never loaded, or the viewer threw. Only the page knows.
      const presence = await viewerPresence(webview);
      if (cancelled || pageLoadsRef.current !== pageLoad) return;
      if (presence === 'missing') reportRendererFailure('artifacts', 'viewer_script_missing', error);
      else if (presence === 'present') reportRendererFailure('artifacts', 'viewer_show', error);
    });
    return () => { cancelled = true; };
    // failureText reads only `t`, which is listed. `drawnOriginalSavedAt` is not
    // read: a new copy of the Original is a reason to draw it again.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- failureText is rebuilt each render from t
  }, [readyGeneration, version, revision, pdf, t, drawnOriginalSavedAt, besideOriginal]);

  useEffect(() => {
    const webview = webviewRef.current;
    if (!webview || readyGeneration === 0) return;
    // A frame later: the theme's class lands on the document after this effect runs.
    const frame = requestAnimationFrame(() => {
      webview.executeJavaScript(`window.${VIEWER_GLOBAL}.setTheme(${JSON.stringify(theme)}, ${JSON.stringify(themeColors())})`).catch(() => {
        // report-ok: the webview detached; the next load reads the theme from its query.
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [readyGeneration, theme, themeName]);

  // The marks, after each load of a version and on every change.
  useEffect(() => {
    const webview = webviewRef.current;
    if (!webview || readyGeneration === 0) return;
    webview.executeJavaScript(`window.${VIEWER_GLOBAL}.setMarks(${JSON.stringify(marks ?? [])})`).then(refreshPlaces).catch(() => {
      // report-ok: the webview detached; the next load's `loaded` sends the marks again.
    });
  }, [readyGeneration, loadedGeneration, marks, refreshPlaces]);

  useEffect(() => {
    const webview = webviewRef.current;
    if (!webview || readyGeneration === 0) return;
    webview.executeJavaScript(`window.${VIEWER_GLOBAL}.setMarking(${marking})`).catch(() => {
      // report-ok: the webview detached; the next load sends it again.
    });
  }, [readyGeneration, marking]);

  useEffect(() => {
    const webview = webviewRef.current;
    if (!webview || readyGeneration === 0) return;
    webview.executeJavaScript(`window.${VIEWER_GLOBAL}.setTool(${JSON.stringify(tool)})`).catch(() => {
      // report-ok: the webview detached; the next load sends it again.
    });
  }, [readyGeneration, tool]);

  // Compared by value: the view builds a new object each render.
  const toolKeysJson = JSON.stringify(toolKeys ?? { combos: {}, isMac: false });
  useEffect(() => {
    const webview = webviewRef.current;
    if (!webview || readyGeneration === 0) return;
    webview.executeJavaScript(`window.${VIEWER_GLOBAL}.setToolKeys(${toolKeysJson})`).catch(() => {
      // report-ok: the webview detached; the next load sends them again.
    });
  }, [readyGeneration, toolKeysJson]);

  useEffect(() => {
    const webview = webviewRef.current;
    if (!webview || readyGeneration === 0) return;
    webview.executeJavaScript(`window.${VIEWER_GLOBAL}.setViewOnly(${viewOnly})`).catch(() => {
      // report-ok: the webview detached; the next load sends it again.
    });
  }, [readyGeneration, viewOnly]);

  // Again when Animations is switched, which the page cannot see for itself.
  const animationsEnabled = useConfigStore((state) => state.config.animationsEnabled);
  useEffect(() => {
    const webview = webviewRef.current;
    if (!webview || readyGeneration === 0) return;
    webview.executeJavaScript(`window.${VIEWER_GLOBAL}.setDesignerWorking(${designerWorking}, ${motionReduced()})`).catch(() => {
      // report-ok: the webview detached; the next load sends it again.
    });
  }, [readyGeneration, designerWorking, animationsEnabled]);

  // The version that was loaded when a picture went over it. The next one takes the picture away
  // itself once it is drawn, so only going back to this one does.
  const picturedVersionRef = useRef<ViewerVersionRef | null>(null);
  useEffect(() => {
    const webview = webviewRef.current;
    if (!webview || readyGeneration === 0) return;
    const backUnderPicture = picture === null && picturedVersionRef.current === version;
    picturedVersionRef.current = picture === null ? null : version;
    if (picture === null && !backUnderPicture) return;
    webview.executeJavaScript(`window.${VIEWER_GLOBAL}.showPicture(${JSON.stringify(picture)})`).catch(() => {
      // report-ok: the webview detached; the next load draws the version itself
    });
  }, [readyGeneration, picture, version]);

  // The viewer's events. One loop per load of the page; it ends when the page
  // goes or this frame unmounts. `next()` answers within about 20 seconds.
  useEffect(() => {
    const webview = webviewRef.current;
    if (!webview || readyGeneration === 0) return;
    let stopped = false;
    const pageLoad = pageLoadsRef.current;
    /** The newest pick, and the element main found for it once it answers. */
    let lastPick: { pickId: number; board: number; selector: string | null } | null = null;
    let withdrawnPickId: number | null = null;
    const handle = (event: ViewerEvent) => {
      if (event.type === 'failed') {
        setFailure({ reason: failureText(event.reason), detail: event.detail });
        reportViewerFailure(event.reason);
      } else if (event.type === 'loaded') {
        setFailure(null);
        keepLiveBoard(null);
        setLoadedGeneration((generation) => generation + 1);
      } else if (event.type === 'live') {
        keepLiveBoard(event.board);
        handlersRef.current.onLiveChange?.(event.board);
      } else if (event.type === 'toggleView') handlersRef.current.onToggleView?.();
      else if (event.type === 'back') handlersRef.current.onBack?.();
      else if (event.type === 'send') handlersRef.current.onSend?.();
      else if (event.type === 'viewClick') handlersRef.current.onViewClick?.();
      else if (event.type === 'viewKey') handlersRef.current.onViewKey?.(event.key);
      else if (event.type === 'boardMenu') {
        // The page's own point, moved by where the page sits in the window.
        const frameBox = webview.getBoundingClientRect();
        handlersRef.current.onBoardMenu?.(event.board, event.mark, frameBox.left + event.x, frameBox.top + event.y);
      } else if (event.type === 'boardMenuDismiss') handlersRef.current.onBoardMenuDismiss?.();
      else if (event.type === 'copyBoard') handlersRef.current.onCopyBoard?.(event.board);
      else if (event.type === 'tool') handlersRef.current.onToolKey?.(event.tool);
      else if (event.type === 'escape') handlersRef.current.onEscape?.(event.fromBoard === true);
      else if (event.type === 'zoomKey') handlersRef.current.onZoomKey?.(event.zoom);
      else if (event.type === 'box') {
        const { board, boardTitle, rect } = event;
        window.electronAPI.localArtifacts.pickElement(webview.getWebContentsId(), event.frameUrl, rect.x, rect.y, rect.width, rect.height).then((picked) => {
          if (stopped) return;
          // A box that held no element whole is its own mark.
          handlersRef.current.onBox?.(board, boardTitle, picked ?? { selector: '', text: '', rect });
        }).catch(() => {
          // report-ok: main's IPC wrap reports a handler's rejection; the box marks nothing
        });
      }
      else if (event.type === 'moving') handlersRef.current.onMoving?.();
      else if (event.type === 'mark') handlersRef.current.onMark?.(event.number);
      else if (event.type === 'stroke') handlersRef.current.onStroke?.(event.board, event.boardTitle, event.points, { width: event.boardWidth, height: event.boardHeight });
      else if (event.type === 'pickMissed') handlersRef.current.onPickMissed?.();
      else if (event.type === 'pickWithdrawn') {
        const withdrawn = lastPick;
        lastPick = null;
        if (withdrawn?.pickId !== event.pickId) return;
        // Asked and not answered yet: the answer is dropped when it comes.
        if (withdrawn.selector === null) withdrawnPickId = event.pickId;
        else handlersRef.current.onPickWithdrawn?.(withdrawn.board, withdrawn.selector);
      }
      else if (event.type === 'pick') {
        const { board, boardTitle, pickId } = event;
        lastPick = { pickId, board, selector: null };
        window.electronAPI.localArtifacts.pickElement(webview.getWebContentsId(), event.frameUrl, event.x, event.y).then((picked) => {
          if (stopped) return;
          if (withdrawnPickId === pickId) {
            withdrawnPickId = null;
            return;
          }
          // A board's empty page names no element: a miss, like a click off every board.
          if (!picked) {
            handlersRef.current.onPickMissed?.();
            return;
          }
          if (lastPick?.pickId === pickId) lastPick = { pickId, board, selector: picked.selector };
          handlersRef.current.onPick?.(board, boardTitle, picked);
        }).catch(() => {
          // report-ok: main's IPC wrap reports a handler's rejection; the click marks nothing
        });
      }
      else if (event.type === 'view') {
        keepView({ x: event.x, y: event.y, zoom: event.zoom, ...(event.fit ? { fit: event.fit } : {}), ...(event.fitBoard ? { fitBoard: event.fitBoard } : {}), ...(event.restBoard ? { restBoard: event.restBoard } : {}) });
        refreshPlaces();
      }
    };
    const poll = async () => {
      let failedPolls = 0;
      while (!stopped) {
        let events: ViewerEvent[];
        try {
          events = await webview.executeJavaScript<ViewerEvent[]>(`window.${VIEWER_GLOBAL}.next()`);
        } catch (error) {
          // A page that reloaded or went away ends the loop, and a new dom-ready starts another. One
          // that never got its viewer is the show's to report. With the viewer there, a loop that
          // ended would leave the canvas on screen and deaf, so it asks again.
          const presence = stopped ? null : await viewerPresence(webview);
          if (stopped || presence !== 'present' || pageLoadsRef.current !== pageLoad) return;
          failedPolls += 1;
          if (failedPolls < MAX_FAILED_POLLS) continue;
          reportRendererFailure('artifacts', 'viewer_events_lost', error);
          return;
        }
        // Events from a page that has loaded again since are not this canvas's. The loop stops only
        // once React renders the new load, so they can arrive first.
        if (stopped || pageLoadsRef.current !== pageLoad) return;
        failedPolls = 0;
        for (const event of events) {
          try {
            handle(event);
          } catch (error) {
            // One event that failed must not cost the ones after it.
            reportRendererFailure('artifacts', 'viewer_event', error);
          }
        }
      }
    };
    void poll();
    return () => { stopped = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- failureText is rebuilt each render from t; the loop lives for one load
  }, [readyGeneration, keepView, keepLiveBoard, refreshPlaces]);

  return (
    <div className="relative flex-1 min-h-0" data-testid="artifact-viewer-frame">
      {viewerUrl && (
        <webview
          ref={webviewRef as unknown as Ref<HTMLElement>}
          src={viewerUrl}
          partition={ARTIFACT_VIEWER_PARTITION}
          // Chromium's PDF viewer is a plugin: a PDF shows only with this on.
          {...PLUGINS_ATTRIBUTE}
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}
          data-testid="artifact-viewer-webview"
        />
      )}
      {liveLinkShowing && liveLinkUrl && (
        <LiveLinkPage
          projectId={projectId}
          taskId={taskId}
          url={liveLinkUrl}
          leaveTip={t`Back to the saved copy`}
          onLeave={leaveLive}
          onClosed={onLiveLinkPageClosed}
          designerEdge={<DesignerEdge working={designerWorking} />}
        />
      )}
      {failure && (
        <div
          className="absolute inset-x-3 top-14 flex items-start gap-2 rounded-lg border border-edge bg-surface-raised px-4 py-2 text-xs shadow-lg"
          role="alert"
          data-testid="artifact-viewer-failure"
        >
          <CircleAlert size={14} className="mt-px flex-shrink-0 text-danger" aria-hidden="true" />
          <span className="min-w-0">
            <span className="text-fg">{failure.reason}</span>
            {failure.detail && <span className="ml-2 select-text text-fg-muted">{failure.detail}</span>}
          </span>
        </div>
      )}
    </div>
  );
}
