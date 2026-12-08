import { useEffect, useRef, useState, type Ref } from 'react';
import { useLingui } from '@lingui/react/macro';
import { CircleAlert } from 'lucide-react';
import type { WebviewElement } from '../../browser/webview-types';
import { describeIpcError } from '../../../lib/ipc-error';
import {
  VIEWER_GLOBAL,
  type ViewerEvent,
  type ViewerShowFailure,
  type ViewerShowRequest,
  type ViewerShowResult,
  type ViewerTheme,
  type ViewerVersionRef,
} from '../../../../shared/artifact-viewer-protocol';

/**
 * The viewer's own in-memory partition. Never a task's browser jar: the viewer
 * is Kangentic's page on the loopback server, it keeps nothing between runs,
 * and no `kangentic_browser_*` tool or Browser pane code reads this partition.
 * No `persist:` prefix, so nothing is left on disk for the jar sweep.
 */
const ARTIFACT_VIEWER_PARTITION = 'kng-artifacts';

interface ArtifactViewerFrameProps {
  projectId: string;
  taskId: string;
  artifactId: string;
  version: ViewerVersionRef;
  theme: ViewerTheme;
}

/**
 * One local artifact in the canvas viewer page (`src/artifact-viewer/`), served
 * by the loopback server and hosted in a `<webview>`. The renderer drives it
 * through `window.__kngViewer` with `executeJavaScript`, and reads its events
 * from the viewer's long poll, `next()` (`src/shared/artifact-viewer-protocol.ts`).
 * A guest cannot post to its embedder, so the poll is the only way back.
 */
export function ArtifactViewerFrame({ projectId, taskId, artifactId, version, theme }: ArtifactViewerFrameProps) {
  const { t } = useLingui();
  const webviewRef = useRef<WebviewElement | null>(null);
  const [viewerUrl, setViewerUrl] = useState<string | null>(null);
  const [failure, setFailure] = useState<{ reason: string; detail: string | null } | null>(null);
  // Bumped on every dom-ready, so a reload of the viewer shows the version again
  // and starts a fresh poll.
  const [readyGeneration, setReadyGeneration] = useState(0);
  // The theme the page loads with. A later change is a command, not a reload.
  const themeRef = useRef(theme);
  useEffect(() => { themeRef.current = theme; }, [theme]);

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
    const onReady = () => setReadyGeneration((generation) => generation + 1);
    webview.addEventListener('dom-ready', onReady);
    return () => webview.removeEventListener('dom-ready', onReady);
  }, [viewerUrl]);

  // Show the version, each time it changes and after each load of the page.
  useEffect(() => {
    const webview = webviewRef.current;
    if (!webview || readyGeneration === 0) return;
    let cancelled = false;
    const request: ViewerShowRequest = {
      version,
      labels: { play: t`Play`, live: t`Live`, recommended: t`Recommended` },
    };
    webview.executeJavaScript<ViewerShowResult>(`window.${VIEWER_GLOBAL}.show(${JSON.stringify(request)})`).then((result) => {
      if (cancelled) return;
      setFailure(result.ok ? null : { reason: failureText(result.reason), detail: result.detail });
    }).catch((error: unknown) => {
      // report-ok: the webview detached or reloaded under the call; the next dom-ready shows it again.
      if (!cancelled) setFailure({ reason: t`Couldn't load this artifact.`, detail: describeIpcError(error) });
    });
    return () => { cancelled = true; };
    // failureText reads only `t`, which is listed.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- failureText is rebuilt each render from t
  }, [readyGeneration, version, t]);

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
      else if (event.type === 'loaded') setFailure(null);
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
          style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}
          data-testid="artifact-viewer-webview"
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
