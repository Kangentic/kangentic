import { useEffect, useRef, useState, type Ref } from 'react';
import { useLingui } from '@lingui/react/macro';
import { CenteredSpinner } from '../../CenteredSpinner';
import { Tooltip } from '../../Tooltip';
import { DesignerEdge } from './DesignerSign';
import { ALLOW_POPUPS_ATTRIBUTE, type WebviewElement } from '../../browser/webview-types';
import { browserPartitionForOwner } from '../../../../shared/browser/browser-partition';
import { registerBrowserNavigationTarget } from '../../../utils/browser-navigation-registry';
import { escapeOwnedElsewhere } from '../../../utils/escape-ownership';
import { reportRendererFailure } from '../../../utils/renderer-failure';

/** How long the jar sync may hold the page back, as the Browser pane caps it. */
const JAR_SYNC_CAP_MS = 3000;
/** How long the page may stay covered while it loads. */
const LOAD_COVER_CAP_MS = 3000;
const ESCAPE_KEY_LABEL = 'Esc'; // i18n-ok: the key's name, as printed on the key

interface LiveLinkPageProps {
  projectId: string;
  taskId: string;
  url: string;
  /** What the Live chip's tip says it does. */
  leaveTip: string;
  /** Asked once, as the page first loads. Absent after Play, which was the person's own click a moment ago. */
  mayTakeFocus?: () => boolean;
  /**
   * Leave live: Esc, the Live chip, a click outside the page, or back from its first page. `moved` is whether the page, or a
   * frame inside it, went anywhere after it first loaded, as a sign-in makes it do. A page that was only looked at has not.
   */
  onLeave: (moved: boolean) => void;
  /** The page went away, however it went. */
  onClosed: () => void;
  /** This page covers the canvas and the sign on it, so it draws the edge itself. */
  designerWorking: boolean;
}

/**
 * A link's board made live (#1370 [41]), or a link that can't be opened (#1470):
 * the real site, over the canvas, at 100%. It runs in the task's own browser jar, so a sign-in here is the
 * project's sign-in, and a popup opens its own window through the same policy
 * a Browser pane's does. It is not the task's Browser pane: it is never
 * registered with the pane registry, so no `kangentic_browser_*` tool can find
 * or drive it.
 *
 * Leaving live (Esc, the chip, a click outside, back from its first page) closes it, and its host
 * decides whether to copy the link again, since the person may have signed in or moved the page.
 */
export function LiveLinkPage({ projectId, taskId, url, leaveTip, mayTakeFocus, onLeave, onClosed, designerWorking }: LiveLinkPageProps) {
  const { t } = useLingui();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const webviewRef = useRef<WebviewElement | null>(null);
  const guestIdRef = useRef<number | null>(null);
  const [partition] = useState(() => browserPartitionForOwner(projectId, taskId));
  const [jarSynced, setJarSynced] = useState(false);
  // Until the page has loaded it is a blank white box, so the app's own surface covers it.
  const [loaded, setLoaded] = useState(false);
  const arrivedRef = useRef(false);
  // Set as the page is uncovered. Nobody can act on a page they cannot see.
  const uncoveredRef = useRef(false);
  const movedRef = useRef(false);
  const onLeaveRef = useRef(() => onLeave(movedRef.current));
  useEffect(() => { onLeaveRef.current = () => onLeave(movedRef.current); }, [onLeave]);
  const onClosedRef = useRef(onClosed);
  useEffect(() => { onClosedRef.current = onClosed; }, [onClosed]);
  const mayTakeFocusRef = useRef(mayTakeFocus);
  useEffect(() => { mayTakeFocusRef.current = mayTakeFocus; }, [mayTakeFocus]);

  // Seed the task's jar from the project's sign-ins before the page loads, and
  // install the write-back that carries a sign-in made here to the project.
  useEffect(() => {
    let cancelled = false;
    const markSynced = () => { if (!cancelled) setJarSynced(true); };
    const timeout = setTimeout(markSynced, JAR_SYNC_CAP_MS);
    void window.electronAPI.browser.ensureJar(taskId, projectId).finally(() => {
      clearTimeout(timeout);
      markSynced();
    });
    return () => { cancelled = true; clearTimeout(timeout); };
  }, [projectId, taskId]);

  // However the page goes, its host is told once. Deferred one tick and cancelled
  // by the effect running again, so StrictMode's rehearsal unmount in development
  // tells it nothing.
  const pendingCloseRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (pendingCloseRef.current !== null) {
      clearTimeout(pendingCloseRef.current);
      pendingCloseRef.current = null;
    }
    return () => {
      pendingCloseRef.current = setTimeout(() => onClosedRef.current(), 0);
    };
  }, []);

  useEffect(() => {
    const webview = webviewRef.current;
    if (!webview || !jarSynced) return;
    const onReady = () => {
      let guestId: number;
      try {
        guestId = webview.getWebContentsId();
      } catch {
        // report-ok: a webview not attached yet has no id; its next dom-ready asks again
        return;
      }
      if (guestIdRef.current === guestId) return;
      const firstLoad = guestIdRef.current === null;
      guestIdRef.current = guestId;
      window.electronAPI.localArtifacts.markLiveLinkGuest(guestId).catch((error: unknown) => {
        // Without it Esc typed into the page does nothing; the chip and a click outside still leave.
        reportRendererFailure('local-artifacts', 'mark-live-link-guest', error);
      });
      // The person asked for this page, so it takes the keyboard, unless they have moved on meanwhile.
      if (firstLoad && (mayTakeFocusRef.current?.() ?? true)) webview.focus();
    };
    // The first navigation is the link itself. A site that sends everyone on by script counts as
    // moved too, which only costs a copy.
    const onNavigate = () => {
      if (arrivedRef.current) movedRef.current = true;
      arrivedRef.current = true;
    };
    // A page that rewrites its own address as it loads has not moved, so these two count only once
    // the person can see it.
    const onNavigateInPage = (event: Event) => {
      if (uncoveredRef.current && (event as Event & { isMainFrame?: boolean }).isMainFrame !== false) movedRef.current = true;
    };
    // A sign-in form may sit in a frame of its own. A frame that loads late counts too, which only
    // costs a copy. One that only changes its hash does not.
    const onFrameNavigate = (event: Event) => {
      if (uncoveredRef.current && (event as Event & { isMainFrame?: boolean }).isMainFrame === false) movedRef.current = true;
    };
    const onLoaded = () => {
      uncoveredRef.current = true;
      setLoaded(true);
    };
    // A page that keeps loading is still shown: it may be usable long before its last request ends.
    const uncover = setTimeout(onLoaded, LOAD_COVER_CAP_MS);
    webview.addEventListener('dom-ready', onReady);
    webview.addEventListener('did-navigate', onNavigate);
    webview.addEventListener('did-navigate-in-page', onNavigateInPage);
    webview.addEventListener('did-frame-navigate', onFrameNavigate);
    webview.addEventListener('did-stop-loading', onLoaded);
    return () => {
      clearTimeout(uncover);
      webview.removeEventListener('dom-ready', onReady);
      webview.removeEventListener('did-navigate', onNavigate);
      webview.removeEventListener('did-navigate-in-page', onNavigateInPage);
      webview.removeEventListener('did-frame-navigate', onFrameNavigate);
      webview.removeEventListener('did-stop-loading', onLoaded);
    };
  }, [jarSynced]);

  // An Escape typed into the page, which main sends back.
  useEffect(() => window.electronAPI.localArtifacts.onLiveLinkEscape((webContentsId) => {
    if (webContentsId === guestIdRef.current) onLeaveRef.current();
  }), []);

  // The mouse's back and forward buttons pressed in the page, which main sends back: through the
  // page's own history first, and back from its first page leaves live. Never active, so a press
  // on the app's own UI is still the host's.
  useEffect(() => {
    const ask = (question: (webview: WebviewElement) => boolean): boolean => {
      try {
        return webviewRef.current ? question(webviewRef.current) : false;
      } catch {
        // report-ok: a webview not attached yet has no history
        return false;
      }
    };
    const pageCanGoBack = () => ask((webview) => webview.canGoBack());
    return registerBrowserNavigationTarget({
      isActive: () => false,
      webContentsId: () => guestIdRef.current,
      canGoBack: () => true,
      canGoForward: () => ask((webview) => webview.canGoForward()),
      goBack: () => {
        if (pageCanGoBack()) webviewRef.current?.goBack();
        else onLeaveRef.current();
      },
      goForward: () => { webviewRef.current?.goForward(); },
    });
  }, []);

  // An Escape with focus in the app (the chip, the message field) leaves live
  // before the task window would take it as its own close.
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || escapeOwnedElsewhere(event)) return;
      event.preventDefault();
      event.stopImmediatePropagation();
      onLeaveRef.current();
    };
    document.addEventListener('keydown', onKeyDown, true);
    return () => document.removeEventListener('keydown', onKeyDown, true);
  }, []);

  // A press anywhere outside the page and its chip. A press inside the page
  // never reaches this document, so only an outside one does.
  useEffect(() => {
    const onPointerDown = (event: PointerEvent) => {
      const container = containerRef.current;
      if (container && event.target instanceof Node && container.contains(event.target)) return;
      onLeaveRef.current();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, []);

  return (
    <div ref={containerRef} className="absolute inset-0 z-30 flex flex-col bg-surface" data-testid="artifact-live-link">
      {/* The chip sits above the page, never on it: a webview does not honour CSS stacking for the pointer. */}
      <div className="flex h-9 flex-shrink-0 items-center justify-end border-b border-edge px-2">
        <Tooltip label={leaveTip}>
          <button
            type="button"
            onClick={() => onLeaveRef.current()}
            className="flex items-center gap-2 rounded-full bg-accent/15 px-2.5 py-1 text-xs font-medium text-accent hover:bg-accent/25"
            data-testid="artifact-live-link-chip"
          >
            <span className="h-1.5 w-1.5 rounded-full bg-current" aria-hidden="true" />
            {t`Live`}
            <kbd className="rounded border border-current/40 px-1 font-sans text-[11px] leading-4 opacity-80">{ESCAPE_KEY_LABEL}</kbd>
          </button>
        </Tooltip>
      </div>
      <div className="relative min-h-0 flex-1 bg-white">
        {jarSynced && (
          <webview
            ref={webviewRef as unknown as Ref<HTMLElement>}
            src={url}
            // The task's own jar: the sign-in the person makes here is the one the
            // Original's next copy and the task's Browser pane both see.
            partition={partition}
            // A sign-in that opens its own window needs popups; main's window-open
            // policy decides what each one may be.
            {...ALLOW_POPUPS_ATTRIBUTE}
            style={{ position: 'absolute', inset: 0, width: '100%', height: '100%' }}
            data-testid="artifact-live-link-webview"
          />
        )}
        {!loaded && <CenteredSpinner testId="artifact-live-link-loading" className="absolute inset-0 bg-surface" />}
        <DesignerEdge working={designerWorking} />
      </div>
    </div>
  );
}
