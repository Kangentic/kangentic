import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useKeybinding } from '../../../hooks/useKeybinding';
import { escapeOwnedElsewhere } from '../../../utils/escape-ownership';
import { motionReduced } from '../../../utils/motion-reduced';
import { isAnyOverlayOpen } from '../../../utils/overlay-gate';
import { movedPastSlop } from '../../../../shared/artifacts/artifact-marks';
import type { ViewerViewState } from '../../../../shared/artifacts/artifact-viewer-protocol';
import { GLIDE_MS, KEYBOARD_ZOOM_STEP, wheelPan, wheelZoom, zoomAt } from '../../../../shared/artifacts/view-zoom';
import { CANVAS_DOTS } from './canvas-dots';
import { DesignerDots } from './DesignerSign';
import { OVERVIEW_EDGE, ZOOM_CONTROL_ROOM, fitLayout, fullSizeLayout, heldOverview, roomUnder, shiftIntoView, type OverviewLayout } from './overview-layout';
import { ARTIFACT_ZOOM_KEYS } from './artifact-tool-choice';
import { ZoomControl } from './ZoomControl';

/** Ease out, as the open canvas glides (`easeOutCubic`). */
const GLIDE_EASING = 'cubic-bezier(0.33, 1, 0.68, 1)';

interface OverviewCanvasProps {
  /** Takes the zoom keys: on screen, in the focused window. */
  ownsKeys: boolean;
  /** The Designer works, so the canvas's dots say it. */
  designerWorking: boolean;
  /** The cards, one element each. */
  children: ReactNode;
}

/**
 * The overview's cards on a canvas that moves as an open one does (#1370 [67]):
 * the wheel or a drag pans, Ctrl+wheel and the zoom keys zoom, and it opens in
 * Fit view. A card is still a button, so a press that does not drag opens it.
 *
 * Where the cards sit is written straight to the elements, so a pan renders
 * nothing; only the zoom control's number and light are state.
 */
export function OverviewCanvas({ ownsKeys, designerWorking, children }: OverviewCanvasProps) {
  const frameRef = useRef<HTMLDivElement>(null);
  const surfaceRef = useRef<HTMLDivElement>(null);
  const layerRef = useRef<HTMLDivElement>(null);
  const placeRef = useRef<ViewerViewState>({ x: OVERVIEW_EDGE, y: OVERVIEW_EDGE, zoom: 1 });
  const columnsRef = useRef(1);
  const fittedRef = useRef(true);
  const glideRef = useRef<Animation[]>([]);
  const [shown, setShown] = useState({ zoom: 1, fitted: true });

  /** Where `place` comes to rest once the cards' edges hold it. Null while nothing has a size. */
  const held = useCallback((place: ViewerViewState): ViewerViewState | null => {
    const surface = surfaceRef.current;
    const layer = layerRef.current;
    if (!surface || !layer || surface.clientWidth === 0 || surface.clientHeight === 0) return null;
    return heldOverview(
      place,
      { width: layer.offsetWidth, height: layer.offsetHeight },
      { width: surface.clientWidth, height: surface.clientHeight },
      roomUnder(layer.childElementCount, columnsRef.current),
    );
  }, []);

  const moveTo = useCallback((place: ViewerViewState, fitted: boolean) => {
    const surface = surfaceRef.current;
    const layer = layerRef.current;
    const next = held(place);
    if (!surface || !layer || !next) return;
    placeRef.current = next;
    fittedRef.current = fitted;
    layer.style.transform = `translate(${next.x}px, ${next.y}px) scale(${next.zoom})`;
    // The dots are the canvas's own, so they pan with it.
    surface.style.backgroundPosition = `${next.x - OVERVIEW_EDGE}px ${next.y - OVERVIEW_EDGE}px`;
    surface.dataset.zoom = next.zoom.toFixed(3);
    surface.dataset.columns = String(columnsRef.current);
    setShown((previous) => (previous.zoom === next.zoom && previous.fitted === fitted ? previous : { zoom: next.zoom, fitted }));
  }, [held]);

  /** Put the cards in `layout`'s columns, at the top. */
  const arrange = useCallback((layout: OverviewLayout, fitted: boolean) => {
    const layer = layerRef.current;
    if (!layer) return;
    columnsRef.current = layout.columns;
    layer.style.width = `${layout.width}px`;
    layer.style.gridTemplateColumns = `repeat(${layout.columns}, minmax(0, 1fr))`;
    moveTo({ x: OVERVIEW_EDGE, y: OVERVIEW_EDGE, zoom: layout.zoom }, fitted);
  }, [moveTo]);

  const fit = useCallback(() => {
    const surface = surfaceRef.current;
    const layer = layerRef.current;
    const card = layer?.firstElementChild;
    if (!surface || !layer || !(card instanceof HTMLElement) || surface.clientWidth === 0 || surface.clientHeight === 0) return;
    // Every row is as tall as the tallest card (`auto-rows-fr`), so one card says how tall they are.
    arrange(fitLayout({ width: surface.clientWidth, height: surface.clientHeight }, layer.childElementCount, card.offsetHeight), true);
  }, [arrange]);

  const reset = useCallback(() => {
    const surface = surfaceRef.current;
    if (surface && surface.clientWidth > 0) arrange(fullSizeLayout(surface.clientWidth), false);
  }, [arrange]);

  /**
   * Make a move the user asked for a glide. The cards take their new places at
   * once and each is drawn on its way there, so a change of columns glides too,
   * and a pan or a zoom meanwhile moves what is drawn.
   */
  const glide = useCallback((move: () => void) => {
    const surface = surfaceRef.current;
    const layer = layerRef.current;
    if (!surface || !layer || motionReduced()) {
      move();
      return;
    }
    const cards = [...layer.children];
    const before = cards.map((card) => card.getBoundingClientRect());
    const dotsBefore = getComputedStyle(surface).backgroundPosition;
    for (const animation of glideRef.current) animation.cancel();
    move();
    const { zoom } = placeRef.current;
    const timing = { duration: GLIDE_MS, easing: GLIDE_EASING };
    glideRef.current = cards.flatMap((card, index) => {
      const from = before[index];
      const to = card.getBoundingClientRect();
      if (from.width === 0 || to.width === 0 || to.height === 0) return [];
      const x = (from.left + from.width / 2 - to.left - to.width / 2) / zoom;
      const y = (from.top + from.height / 2 - to.top - to.height / 2) / zoom;
      const start = `translate(${x}px, ${y}px) scale(${from.width / to.width}, ${from.height / to.height})`;
      return [card.animate([{ transform: start }, { transform: 'none' }], timing)];
    });
    glideRef.current.push(surface.animate([{ backgroundPosition: dotsBefore }, { backgroundPosition: surface.style.backgroundPosition }], timing));
  }, []);
  const glideToFit = useCallback(() => glide(fit), [glide, fit]);
  const glideToReset = useCallback(() => glide(reset), [glide, reset]);

  /** Take the place again after the cards or the view changed size. */
  const settle = useCallback(() => {
    if (fittedRef.current) fit();
    else moveTo(placeRef.current, false);
  }, [fit, moveTo]);

  /** A move that changes nothing leaves Fit view on. */
  const panBy = useCallback((deltaX: number, deltaY: number) => {
    const place = placeRef.current;
    const next = held({ x: place.x + deltaX, y: place.y + deltaY, zoom: place.zoom });
    if (next && (next.x !== place.x || next.y !== place.y)) moveTo(next, false);
  }, [held, moveTo]);

  const zoomBy = useCallback((factor: number, x: number, y: number) => {
    moveTo(zoomAt(placeRef.current, placeRef.current.zoom * factor, x, y), false);
  }, [moveTo]);

  // After every render, since one is how a card comes or goes. Before the paint, so no frame shows the cards out of place.
  useLayoutEffect(() => {
    settle();
  });

  useEffect(() => {
    const surface = surfaceRef.current;
    if (!surface) return;
    const observer = new ResizeObserver(settle);
    observer.observe(surface);
    return () => observer.disconnect();
  }, [settle]);

  useEffect(() => {
    const frame = frameRef.current;
    const surface = surfaceRef.current;
    const layer = layerRef.current;
    if (!frame || !surface || !layer) return;
    const controller = new AbortController();
    const { signal } = controller;
    let drag: { pointerId: number; startX: number; startY: number; x: number; y: number; moving: boolean } | null = null;
    let dragged = false;

    const canPan = () => {
      const { zoom } = placeRef.current;
      const first = held({ x: Infinity, y: Infinity, zoom });
      const last = held({ x: -Infinity, y: -Infinity, zoom });
      return first !== null && last !== null && (first.x !== last.x || first.y !== last.y);
    };
    const endDrag = () => {
      drag = null;
      delete surface.dataset.panning;
    };

    // React listens for the wheel passively, where nothing can keep the app from scrolling or zooming too.
    frame.addEventListener('wheel', (event) => {
      event.preventDefault();
      if (event.ctrlKey || event.metaKey) {
        const bounds = surface.getBoundingClientRect();
        zoomBy(wheelZoom(event, surface.clientHeight), event.clientX - bounds.left, event.clientY - bounds.top);
        return;
      }
      const pan = wheelPan(event, surface.clientHeight);
      panBy(-pan.x, -pan.y);
    }, { passive: false, signal });

    surface.addEventListener('pointerdown', (event) => {
      dragged = false;
      // With nowhere to go, a press that drifts is still a click.
      if ((event.button !== 0 && event.button !== 1) || !canPan()) return;
      if (event.button === 1) event.preventDefault();
      drag = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, x: event.clientX, y: event.clientY, moving: false };
    }, { signal });

    surface.addEventListener('pointermove', (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      if (event.buttons === 0) {
        endDrag();
        return;
      }
      if (!drag.moving) {
        if (!movedPastSlop(drag.startX, drag.startY, event.clientX, event.clientY)) return;
        drag.moving = true;
        dragged = true;
        // Only now: a captured press would send its click here, and the card under it would never open.
        surface.setPointerCapture(event.pointerId);
        surface.dataset.panning = 'true';
      }
      panBy(event.clientX - drag.x, event.clientY - drag.y);
      drag.x = event.clientX;
      drag.y = event.clientY;
    }, { signal });

    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture'] as const) surface.addEventListener(type, endDrag, { signal });

    // The click a drag ends in opens no card. One with no detail is the keyboard's.
    surface.addEventListener('click', (event) => {
      if (!dragged || event.detail === 0) return;
      dragged = false;
      event.preventDefault();
      event.stopPropagation();
    }, { capture: true, signal });

    // A card the keyboard moves to comes into view.
    layer.addEventListener('focusin', (event) => {
      if (!(event.target instanceof HTMLElement) || !event.target.matches(':focus-visible')) return;
      const bounds = surface.getBoundingClientRect();
      const card = event.target.getBoundingClientRect();
      panBy(
        shiftIntoView(card.left - bounds.left, card.right - bounds.left, OVERVIEW_EDGE, bounds.width - OVERVIEW_EDGE),
        shiftIntoView(card.top - bounds.top, card.bottom - bounds.top, OVERVIEW_EDGE, bounds.height - ZOOM_CONTROL_ROOM),
      );
    }, { signal });

    return () => controller.abort();
  }, [held, panBy, zoomBy]);

  const zoomAroundCenter = (factor: number) => {
    const surface = surfaceRef.current;
    if (surface) zoomBy(factor, surface.clientWidth / 2, surface.clientHeight / 2);
  };
  // The open canvas takes the same keys in its own page. A text field, a terminal, a menu or a dialog keeps them.
  const takesKey = (event: KeyboardEvent | PointerEvent): event is KeyboardEvent =>
    event instanceof KeyboardEvent && !escapeOwnedElsewhere(event) && !isAnyOverlayOpen();
  const keyOptions = { enabled: ownsKeys, when: takesKey };
  useKeybinding('browser.zoomIn', () => zoomAroundCenter(KEYBOARD_ZOOM_STEP), keyOptions);
  useKeybinding('browser.zoomOut', () => zoomAroundCenter(1 / KEYBOARD_ZOOM_STEP), keyOptions);
  useKeybinding('browser.zoomReset', glideToReset, keyOptions);
  // The zoom control's own keys. A held one acts once, or Fit view would turn on and off.
  const pressOptions = { enabled: ownsKeys, when: (event: KeyboardEvent | PointerEvent) => takesKey(event) && !event.repeat };
  useKeybinding(ARTIFACT_ZOOM_KEYS.reset, glideToReset, pressOptions);
  useKeybinding(ARTIFACT_ZOOM_KEYS.view, shown.fitted ? glideToReset : glideToFit, pressOptions);

  return (
    <div ref={frameRef} className="relative min-h-0 flex-1">
      {/* Clipped, not hidden: focus scrolls a hidden box, which would leave the cards out of place. */}
      <div
        ref={surfaceRef}
        className="absolute inset-0 isolate select-none overflow-clip bg-surface data-[panning]:cursor-grabbing"
        style={CANVAS_DOTS}
        data-testid="artifacts-overview-canvas"
        data-fitted={shown.fitted ? 'true' : 'false'}
        data-no-dismiss
      >
        <div ref={layerRef} className="absolute left-0 top-0 grid origin-top-left auto-rows-fr gap-3">
          {children}
        </div>
        <DesignerDots working={designerWorking} />
      </div>
      <div className="pointer-events-none absolute bottom-3 right-3 z-20">
        <ZoomControl zoom={shown.zoom} fit={shown.fitted ? 'view' : null} onReset={glideToReset} onFitView={glideToFit} />
      </div>
    </div>
  );
}
