import { useEffect, useRef, useState, type Ref } from 'react';
import { useLingui } from '@lingui/react/macro';
import { Tooltip } from '../../Tooltip';
import { ALLOW_POPUPS_ATTRIBUTE, type WebviewElement } from '../../browser/webview-types';
import { browserPartitionForOwner } from '../../../../shared/browser/browser-partition';
import { escapeOwnedElsewhere } from '../../../utils/escape-ownership';
import { reportRendererFailure } from '../../../utils/renderer-failure';

/** How long the jar sync may hold the page back, as the Browser pane caps it. */
const JAR_SYNC_CAP_MS = 3000;
const ESCAPE_KEY_LABEL = 'Esc'; // i18n-ok: the key's name, as printed on the key

interface LiveLinkPageProps {
  projectId: string;
  taskId: string;
  url: string;
  /** What the Live chip's tip says it does. */
  leaveTip: string;
  /** Asked once, as the page first loads. Absent after Play, which was the person's own click a moment ago. */
  mayTakeFocus?: () => boolean;
  /** Leave live: Esc, the Live chip, or a click outside the page. */
  onLeave: () => void;
  /** The page went away, however it went. */
  onClosed: () => void;
}

/**
 * A link's board made live (#1370 [41]), or a link that can't be opened (#1470):
 * the real site, over the canvas, at 100%. It runs in the task's own browser jar, so a sign-in here is the
 * project's sign-in, and a popup opens its own window through the same policy
 * a Browser pane's does. It is not the task's Browser pane: it is never
 * registered with the pane registry, so no `kangentic_browser_*` tool can find
 * or drive it.
 *
 * Leaving live (Esc, the chip, a click outside) closes it, and its host copies the
 * link again, since the person may have signed in or moved the page.
 */
export function LiveLinkPage({ projectId, taskId, url, leaveTip, mayTakeFocus, onLeave, onClosed }: LiveLinkPageProps) {
  const { t } = useLingui();
  const containerRef = useRef<HTMLDivElement | null>(null);
  const webviewRef = useRef<WebviewElement | null>(null);
  const guestIdRef = useRef<number | null>(null);
  const [partition] = useState(() => browserPartitionForOwner(projectId, taskId));
  const [jarSynced, setJarSynced] = useState(false);
  const onLeaveRef = useRef(onLeave);
  useEffect(() => { onLeaveRef.current = onLeave; }, [onLeave]);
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

  // However the page goes, the copy is taken again once. Deferred one tick and
  // cancelled by the effect running again, so StrictMode's rehearsal unmount in
  // development copies nothing.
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
    webview.addEventListener('dom-ready', onReady);
    return () => webview.removeEventListener('dom-ready', onReady);
  }, [jarSynced]);

  // An Escape typed into the page, which main sends back.
  useEffect(() => window.electronAPI.localArtifacts.onLiveLinkEscape((webContentsId) => {
    if (webContentsId === guestIdRef.current) onLeaveRef.current();
  }), []);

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
      </div>
    </div>
  );
}
