import { useCallback, useEffect, useRef, useState, type Ref } from 'react';
import { LiveLinkPage } from './LiveLinkPage';
import { useLingui } from '@lingui/react/macro';
import { CircleAlert } from 'lucide-react';
import { PLUGINS_ATTRIBUTE, type WebviewElement } from '../../browser/webview-types';
import { describeIpcError } from '../../../lib/ipc-error';
import {
  ARTIFACT_VIEWER_PARTITION,
  VIEWER_GLOBAL,
  type ViewerEvent,
  type ViewerShowFailure,
  type ViewerShowRequest,
  type ViewerShowResult,
  type ViewerTheme,
  type ViewerVersionRef,
  type ViewerViewState,
} from '../../../../shared/artifact-viewer-protocol';

interface ArtifactViewerFrameProps {
  projectId: string;
  taskId: string;
  artifactId: string;
  version: ViewerVersionRef;
  /** A PDF Original's file, shown by Chromium's PDF viewer while the Original is open. */
  pdf?: string | null;
  theme: ViewerTheme;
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
}

/**
 * One local artifact in the canvas viewer page (`src/artifact-viewer/`), served
 * by the loopback server and hosted in a `<webview>`. The renderer drives it
 * through `window.__kngViewer` with `executeJavaScript`, and reads its events
 * from the viewer's long poll, `next()` (`src/shared/artifact-viewer-protocol.ts`).
 * A guest cannot post to its embedder, so the poll is the only way back.
 */
export function ArtifactViewerFrame({
  projectId, taskId, artifactId, version, pdf, theme, initialView, onView, liveLinkUrl, originalSavedAt, onLiveLinkClosed,
}: ArtifactViewerFrameProps) {
  const { t } = useLingui();
  const webviewRef = useRef<WebviewElement | null>(null);
  // The saved place applies to the first show only; a later version opens where
  // the canvas already is, since the page keeps its view across shows of one artifact.
  const pendingViewRef = useRef<ViewerViewState | null>(initialView ?? null);
  const onViewRef = useRef(onView);
  useEffect(() => { onViewRef.current = onView; }, [onView]);
  // The newest place the canvas came to rest at, so a reload of the page restores it.
  const lastViewRef = useRef<ViewerViewState | null>(initialView ?? null);
  const [viewerUrl, setViewerUrl] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ reason: string; detail: string | null } | null>(null);
  // Bumped on every dom-ready, so a reload of the viewer shows the version again
  // and starts a fresh poll.
  const [readyGeneration, setReadyGeneration] = useState(0);
  // The theme the page loads with. A later change is a command, not a reload.
  const themeRef = useRef(theme);
  useEffect(() => { themeRef.current = theme; }, [theme]);
  // The board the viewer made live, as its events say.
  const [liveBoard, setLiveBoard] = useState<number | null>(null);
  const onLiveLinkClosedRef = useRef(onLiveLinkClosed);
  useEffect(() => { onLiveLinkClosedRef.current = onLiveLinkClosed; }, [onLiveLinkClosed]);
  const liveLinkShowing = Boolean(liveLinkUrl) && version === 'original' && liveBoard !== null;
  // The copy of the Original the canvas draws. A new copy that lands while a
  // board is live waits for the person to leave: drawing it remounts the boards,
  // which would end the live board they just opened. Adjusted while rendering.
  const [drawnOriginalSavedAt, setDrawnOriginalSavedAt] = useState(originalSavedAt);
  if (liveBoard === null && drawnOriginalSavedAt !== originalSavedAt) setDrawnOriginalSavedAt(originalSavedAt);

  const leaveLive = useCallback(() => {
    setLiveBoard(null);
    webviewRef.current?.executeJavaScript(`window.${VIEWER_GLOBAL}.setLive(null)`).catch(() => {
      // report-ok: the viewer reloaded or detached; a new page starts with no board live
    });
  }, []);
  const onLiveLinkPageClosed = useCallback(() => onLiveLinkClosedRef.current?.(), []);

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
      setReadyGeneration((generation) => generation + 1);
    };
    webview.addEventListener('dom-ready', onReady);
    return () => webview.removeEventListener('dom-ready', onReady);
  }, [viewerUrl]);

  // Show the version, each time it changes and after each load of the page.
  useEffect(() => {
    const webview = webviewRef.current;
    if (!webview || readyGeneration === 0) return;
    let cancelled = false;
    const view = pendingViewRef.current;
    pendingViewRef.current = null;
    const request: ViewerShowRequest = {
      version,
      labels: { play: t`Play`, live: t`Live`, recommended: t`Recommended` },
      ...(view ? { view } : {}),
      ...(version === 'original' && pdf ? { pdf } : {}),
    };
    webview.executeJavaScript<ViewerShowResult>(`window.${VIEWER_GLOBAL}.show(${JSON.stringify(request)})`).then((result) => {
      if (cancelled) return;
      setFailure(result.ok ? null : { reason: failureText(result.reason), detail: result.detail });
    }).catch((error: unknown) => {
      // report-ok: the webview detached or reloaded under the call; the next dom-ready shows it again.
      if (!cancelled) setFailure({ reason: t`Couldn't load this artifact.`, detail: describeIpcError(error) });
    });
    return () => { cancelled = true; };
    // failureText reads only `t`, which is listed. `drawnOriginalSavedAt` is not
    // read: a new copy of the Original is a reason to draw it again.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- failureText is rebuilt each render from t
  }, [readyGeneration, version, pdf, t, drawnOriginalSavedAt]);

  useEffect(() => {
    const webview = webviewRef.current;
    if (!webview || readyGeneration === 0) return;
    webview.executeJavaScript(`window.${VIEWER_GLOBAL}.setTheme(${JSON.stringify(theme)})`).catch(() => {
      // report-ok: the webview detached; the next load reads the theme from its query.
    });
  }, [readyGeneration, theme]);

  // The viewer's events. One loop per load of the page; it ends when the page
  // goes or this frame unmounts. `next()` answers within about 20 seconds.
  useEffect(() => {
    const webview = webviewRef.current;
    if (!webview || readyGeneration === 0) return;
    let stopped = false;
    const handle = (event: ViewerEvent) => {
      if (event.type === 'failed') setFailure({ reason: failureText(event.reason), detail: event.detail });
      else if (event.type === 'loaded') {
        setFailure(null);
        setLiveBoard(null);
      } else if (event.type === 'live') setLiveBoard(event.board);
      else if (event.type === 'view') {
        const view = { x: event.x, y: event.y, zoom: event.zoom };
        lastViewRef.current = view;
        onViewRef.current?.(view);
      }
    };
    const poll = async () => {
      while (!stopped) {
        let events: ViewerEvent[];
        try {
          events = await webview.executeJavaScript<ViewerEvent[]>(`window.${VIEWER_GLOBAL}.next()`);
        } catch {
          // report-ok: the page reloaded or the webview detached; a new dom-ready starts another loop.
          return;
        }
        if (stopped) return;
        for (const event of events) handle(event);
      }
    };
    void poll();
    return () => { stopped = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- failureText is rebuilt each render from t; the loop lives for one load
  }, [readyGeneration]);

  return (
    <div className="relative flex-1 min-h-0" data-testid="artifact-viewer-frame">
      {viewerUrl && (
        <webview
          ref={webviewRef as unknown as Ref<HTMLElement>}
          src={viewerUrl}
          partition={ARTIFACT_VIEWER_PARTITION}
          // Chromium's PDF viewer is a plugin: a PDF Original shows only with this on.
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
          onLeave={leaveLive}
          onClosed={onLiveLinkPageClosed}
        />
      )}
      {failure && (
        <div
          className="absolute inset-x-0 top-0 flex items-start gap-2 border-b border-edge bg-surface-raised px-4 py-2 text-xs"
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
