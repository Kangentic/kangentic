/**
 * The Command Terminal PANEL: one window over the board that holds the rail
 * and every running terminal. It moves by its header, resizes from its outer
 * edges, and maximizes to the whole area between the title bar and the status
 * bar; the terminals inside never float on their own (the window layer tiles
 * them into the panel's terminal area, `hostArranged`).
 *
 * Its place is GLOBAL, like the terminals' layout, and kept per grid shape (one
 * terminal, two, three or four: `AppConfig.commandTerminalPanelByShape`,
 * `renderer/utils/command-terminal-panel.ts`): fractions of the area it sits in, so it
 * rescales with the window. A terminal started or stopped moves the panel to
 * its new shape's place; a shape with no place grows around the nearest saved
 * shape's center. A move or a resize follows the pointer live and is saved
 * once, on release, for the shape on screen. A resize holds the manager-resize
 * gate for the whole gesture, so the terminals inside keep their grid while the
 * panel changes size and refit once, after.
 */

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { MutableRefObject, ReactNode } from 'react';
import { Maximize, Minimize, SquareArrowUpRightExit, SquareTerminal, X } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { Tooltip } from '../Tooltip';
import { tipLabel } from '../../utils/tooltip';
import { useConfigStore } from '../../stores/config-store';
import { useKeybinding } from '../../hooks/useKeybinding';
import { beginManagerResize, type ManagerResizeGesture } from '../../window-manager/terminal/manager-resize-gate';
import { runTerminalLayoutChange } from '../../utils/terminal-layout-transition';
import type { ContainerSize as PanelSize, PixelRect } from '../../window-manager/store/geometry';
import type { CommandTerminalPanelGeometry, CommandTerminalPanelPlaces, CommandTerminalPanelShape } from '../../../shared/types';
import { commandTerminalPanelShape, readPanelPlaces, resolvePanelPlace } from '../../utils/command-terminal-panel';
import type { PanelWidthChange } from './panel-edge-push';

/** The panel header's height, which the terminals' area excludes. */
export const COMMAND_PANEL_HEADER_HEIGHT_PX = 40;

/**
 * The share of the area a Command Terminal opened at before the panel: a
 * floating window centered at 58% by 70%, the window manager's first-window
 * default. Copied rather than imported so a change to board windows' default
 * does not move this panel.
 */
const RELEASED_TERMINAL_SHARE = { width: 0.58, height: 0.7 };

/**
 * The header's window controls are drawn the way a task window draws its own
 * (`MaximizeToggleButton`, `TaskDetailWindow`'s close): 16px, in the dim
 * `fg-faint` tone that brightens on hover. They were 15px in the brighter
 * `fg-muted`, which read as smaller and louder beside the task windows.
 */
const PANEL_CONTROL_ICON_PX = 16;
const PANEL_CONTROL_CLASS = 'p-1.5 text-fg-faint hover:text-fg-tertiary hover:bg-surface-hover rounded transition-colors flex-shrink-0';

/**
 * Where the panel opens before it was ever moved or resized: centered, and
 * sized so a lone terminal is as large as one opened before the panel existed,
 * with the rail and the panel header (`chrome`) added around it. Every user
 * meets this the first time they open the panel after updating, since the
 * panel's place is a new setting. Fractions of the area, as a saved place is.
 */
function defaultPanelGeometry(area: PanelSize, chrome: PanelSize): CommandTerminalPanelGeometry {
  if (area.width <= 0 || area.height <= 0) return { x: 0, y: 0, w: 1, h: 1, maximized: false };
  const widthShare = Math.min(1, (RELEASED_TERMINAL_SHARE.width * area.width + chrome.width) / area.width);
  const heightShare = Math.min(1, (RELEASED_TERMINAL_SHARE.height * area.height + chrome.height) / area.height);
  return { x: (1 - widthShare) / 2, y: (1 - heightShare) / 2, w: widthShare, h: heightShare, maximized: false };
}

type ResizeEdge = 'n' | 's' | 'e' | 'w' | 'ne' | 'nw' | 'se' | 'sw';

const RESIZE_EDGES: Array<{ edge: ResizeEdge; className: string }> = [
  { edge: 'n', className: 'top-0 left-2 right-2 h-1.5 cursor-ns-resize' },
  { edge: 's', className: 'bottom-0 left-2 right-2 h-1.5 cursor-ns-resize' },
  { edge: 'e', className: 'right-0 top-2 bottom-2 w-1.5 cursor-ew-resize' },
  { edge: 'w', className: 'left-0 top-2 bottom-2 w-1.5 cursor-ew-resize' },
  { edge: 'ne', className: 'right-0 top-0 h-2.5 w-2.5 cursor-nesw-resize' },
  { edge: 'nw', className: 'left-0 top-0 h-2.5 w-2.5 cursor-nwse-resize' },
  { edge: 'se', className: 'right-0 bottom-0 h-2.5 w-2.5 cursor-nwse-resize' },
  { edge: 'sw', className: 'left-0 bottom-0 h-2.5 w-2.5 cursor-nesw-resize' },
];

/**
 * `rect` on whole pixels, still inside the area. The terminals are tiled from
 * the terminal area's whole-pixel `clientWidth` and `clientHeight`, so a panel
 * on a fractional box (fractions of the area land anywhere) left each tile up
 * to a pixel bigger than the area it sits in, and the panel's clip cut the
 * tile's bottom border, the edge that turns accent when the terminal has focus.
 */
function toWholePixels(rect: PixelRect, size: PanelSize): PixelRect {
  const left = Math.round(rect.left);
  const top = Math.round(rect.top);
  return {
    left,
    top,
    width: Math.min(Math.round(rect.width), Math.floor(size.width) - left),
    height: Math.min(Math.round(rect.height), Math.floor(size.height) - top),
  };
}

/** The panel's pixel rect in an area of `size`, kept inside it and above the
 *  floor (which itself gives way to an area smaller than it). */
function toPixels(geometry: CommandTerminalPanelGeometry, size: PanelSize, minSize: PanelSize): PixelRect {
  if (geometry.maximized) return toWholePixels({ left: 0, top: 0, width: size.width, height: size.height }, size);
  const width = Math.min(size.width, Math.max(minSize.width, geometry.w * size.width));
  const height = Math.min(size.height, Math.max(minSize.height, geometry.h * size.height));
  const left = Math.min(Math.max(0, geometry.x * size.width), Math.max(0, size.width - width));
  const top = Math.min(Math.max(0, geometry.y * size.height), Math.max(0, size.height - height));
  return toWholePixels({ left, top, width, height }, size);
}

function toGeometry(rect: PixelRect, size: PanelSize): CommandTerminalPanelGeometry {
  const width = size.width || 1;
  const height = size.height || 1;
  return { x: rect.left / width, y: rect.top / height, w: rect.width / width, h: rect.height / height, maximized: false };
}

/** A rect resized by dragging `edge` by `deltaX`/`deltaY`, held above the floor and inside the area. */
function resizeRect(start: PixelRect, edge: ResizeEdge, deltaX: number, deltaY: number, size: PanelSize, minSize: PanelSize): PixelRect {
  const minWidth = Math.min(minSize.width, size.width);
  const minHeight = Math.min(minSize.height, size.height);
  let { left, top, width, height } = start;
  if (edge.includes('e')) width = Math.min(size.width - left, Math.max(minWidth, start.width + deltaX));
  if (edge.includes('s')) height = Math.min(size.height - top, Math.max(minHeight, start.height + deltaY));
  if (edge.includes('w')) {
    const nextLeft = Math.min(start.left + start.width - minWidth, Math.max(0, start.left + deltaX));
    width = start.width + (start.left - nextLeft);
    left = nextLeft;
  }
  if (edge.includes('n')) {
    const nextTop = Math.min(start.top + start.height - minHeight, Math.max(0, start.top + deltaY));
    height = start.height + (start.top - nextTop);
    top = nextTop;
  }
  return toWholePixels({ left, top, width, height }, size);
}

/** A move or a resize in flight, with the geometry it started from and the call that stops listening for it. */
interface PanelGesture {
  pointerId: number;
  startX: number;
  startY: number;
  edge: ResizeEdge | null;
  startRect: PixelRect;
  area: PanelSize;
  floor: PanelSize;
  /** The grid shape on screen at the press, whose place the gesture saves. */
  shape: CommandTerminalPanelShape;
  /** The resize's hold on the manager-resize gate, opened by its first move; null for a move or before one. */
  resizeGesture: ManagerResizeGesture | null;
  /** The last pointer position the gesture followed, which an abandoned resize commits. */
  lastX: number;
  lastY: number;
  stopListening: () => void;
}

/** No floor, for a width change the terminals beside it already bound. */
const NO_FLOOR: PanelSize = { width: 0, height: 0 };

function applyBox(panel: HTMLElement | null, box: PixelRect): void {
  if (!panel) return;
  panel.style.left = `${box.left}px`;
  panel.style.top = `${box.top}px`;
  panel.style.width = `${box.width}px`;
  panel.style.height = `${box.height}px`;
}

/** Stop following a gesture and put the panel back where it started. A save that follows re-renders it. */
function releaseGesture(gesture: PanelGesture, panel: HTMLElement | null): void {
  gesture.stopListening();
  if (panel) panel.style.transform = '';
  if (gesture.edge !== null) applyBox(panel, gesture.startRect);
  gesture.resizeGesture?.end();
}

interface CommandTerminalPanelProps {
  /** Hide the whole layer (keeps every terminal running). */
  onHide: () => void;
  /** The rail, drawn down the panel's left side. */
  rail: ReactNode;
  /** The terminal area's element, once mounted: the window layer renders into it. */
  onTerminalAreaReady: (element: HTMLElement | null) => void;
  /** The smallest the panel may be: the terminals' grid at the pane floor beside the rail. */
  minSize: PanelSize;
  /** How many terminals the panel tiles, an expanded one included: it picks the place's shape. */
  terminalCount: number;
  /** The smallest panel for that count's whole grid, expanded or not: a shape with no place grows to it. */
  placeMinSize: PanelSize;
  /** The terminal area's minimum width (`commandTerminalAreaMinWidth`), a CSS length. */
  terminalAreaMinWidth: string;
  /** Runs as an edge resize or a maximize begins: the terminals adopt the layout on screen. */
  onResizeStart?: () => void;
  /** Filled with the panel's width change (`panel-edge-push.ts`) while it is mounted, for the rail. */
  widthChangeRef?: MutableRefObject<PanelWidthChange | null>;
  /** What the panel adds around its terminals: the rail and the header, with the border. */
  chrome: PanelSize;
  /** Move the panel into a window of its own. */
  onOpenInNewWindow: () => void;
  /** Why Open in new window is off right now, or null when it is on. */
  openInNewWindowDisabledReason: string | null;
}

export function CommandTerminalPanel({
  onHide,
  rail,
  onTerminalAreaReady,
  minSize,
  terminalCount,
  placeMinSize,
  terminalAreaMinWidth,
  onResizeStart,
  widthChangeRef,
  chrome,
  onOpenInNewWindow,
  openInNewWindowDisabledReason,
}: CommandTerminalPanelProps) {
  const { t } = useLingui();
  const areaRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [areaSize, setAreaSize] = useState({ width: 0, height: 0 });
  const savedPlaces = useConfigStore((state) => state.globalConfig.commandTerminalPanelByShape);
  const legacyGeometry = useConfigStore((state) => state.globalConfig.commandTerminalPanel);
  const savePlaces = useConfigStore((state) => state.saveCommandTerminalPanelPlaces);
  const shape = commandTerminalPanelShape(terminalCount);
  const places = useMemo(() => readPanelPlaces(savedPlaces), [savedPlaces]);
  const resolved = useMemo(() => resolvePanelPlace({
    places,
    legacy: legacyGeometry,
    shape,
    area: areaSize,
    minSize: placeMinSize,
    defaultGeometry: defaultPanelGeometry(areaSize, chrome),
  }), [places, legacyGeometry, shape, areaSize, placeMinSize, chrome]);
  const geometry = resolved.geometry;
  const rect = toPixels(geometry, areaSize, minSize);
  /** Save the place of the shape on screen. */
  const saveGeometry = useCallback((next: CommandTerminalPanelGeometry) => savePlaces({ [shape]: next }), [savePlaces, shape]);

  // The gesture in flight. A move translates the panel; a resize writes its box
  // straight to the element, and React takes it back over on the save.
  const gestureRef = useRef<PanelGesture | null>(null);

  // A panel its terminals outgrew (the grid restored from an expanded terminal,
  // or a saved place the window has grown too small for) already shows at the
  // larger size, since `toPixels` holds it above the floor. Saving that size
  // keeps it, so the next Expand does not shrink the panel back; the box on
  // screen does not move. Only a shape's own place is kept this way: one with
  // no place of its own is grown around its center and saved below. A floor
  // the area cannot hold (a small window) is not a size to keep.
  const ownPlace = places[shape];
  const previousMinSizeRef = useRef(minSize);
  useLayoutEffect(() => {
    const previous = previousMinSizeRef.current;
    previousMinSizeRef.current = minSize;
    if (minSize.width <= previous.width && minSize.height <= previous.height) return;
    if (gestureRef.current) return;
    if (!ownPlace || ownPlace.maximized || areaSize.width === 0 || areaSize.height === 0) return;
    if (minSize.width > areaSize.width || minSize.height > areaSize.height) return;
    if (ownPlace.w * areaSize.width >= minSize.width && ownPlace.h * areaSize.height >= minSize.height) return;
    saveGeometry(toGeometry(rect, areaSize));
  });

  // A shape with no place of its own takes the one it shows. It is saved when it
  // came from a saved place (another shape's, or the place from before shapes),
  // or when a terminal started or stopped while the panel was open; then the
  // shape the panel left is saved too, if it had no place, so stopping back
  // returns to it. A panel nobody placed, showing the shape it opened on, saves
  // nothing. Nothing is saved before the panel has its terminals and its area,
  // during a gesture, or when the area cannot hold the shape's grid.
  const shownRef = useRef<{ shape: CommandTerminalPanelShape; geometry: CommandTerminalPanelGeometry } | null>(null);
  useLayoutEffect(() => {
    if (terminalCount === 0 || areaSize.width === 0 || areaSize.height === 0) return;
    const shown = shownRef.current;
    shownRef.current = { shape, geometry };
    if (gestureRef.current) return;
    if (placeMinSize.width > areaSize.width || placeMinSize.height > areaSize.height) return;
    const shapeChanged = shown !== null && shown.shape !== shape;
    // A place grown from a saved one, or the default shown after a start or stop.
    const placeIsDerived = resolved.source === 'nearest' || resolved.source === 'legacy' || (resolved.source === 'default' && shapeChanged);
    const entries: CommandTerminalPanelPlaces = {};
    if (placeIsDerived) entries[shape] = geometry;
    if (shown && shapeChanged && !places[shown.shape]) entries[shown.shape] = shown.geometry;
    if (Object.keys(entries).length > 0) savePlaces(entries);
  });

  useLayoutEffect(() => {
    const area = areaRef.current;
    if (!area) return;
    const measure = () => {
      const width = area.clientWidth;
      const height = area.clientHeight;
      // A hidden or collapsing window can report a zero box for a frame; keeping
      // the last real size stops the panel, and every terminal in it, unmounting.
      if (width === 0 || height === 0) return;
      setAreaSize((previous) => (previous.width === width && previous.height === height ? previous : { width, height }));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(area);
    return () => observer.disconnect();
  }, []);

  // Every terminal in the panel resizes: the new layout shows at once, and each
  // terminal holds its frame until its agent has repainted.
  const toggleMaximized = useCallback(() => {
    onResizeStart?.();
    runTerminalLayoutChange(areaRef.current, () => saveGeometry({ ...geometry, maximized: !geometry.maximized }));
  }, [geometry, saveGeometry, onResizeStart]);

  useKeybinding('panel.maximize', toggleMaximized, { capture: true });

  // The rail's width changes the panel's (`panel-edge-push.ts`), from the box the
  // change found, its left edge held. The values are read through a ref, so the
  // change stays one object for the panel's life. It saves the place of the
  // shape on screen when it began.
  const widthStateRef = useRef({ rect, areaSize, maximized: geometry.maximized === true, shape });
  useLayoutEffect(() => {
    widthStateRef.current = { rect, areaSize, maximized: geometry.maximized === true, shape };
  });
  const widthChange = useMemo<PanelWidthChange>(() => ({
    begin(options = {}) {
      const { rect: startRect, areaSize: area, maximized, shape: startShape } = widthStateRef.current;
      if (maximized || gestureRef.current) return null;
      let box = startRect;
      let open = true;
      return {
        resize(delta) {
          if (!open) return 0;
          // No floor: the terminals keep their width, so the panel never goes
          // under what the rail beside them needs.
          let next = resizeRect(startRect, 'e', delta, 0, area, NO_FLOOR);
          const short = delta - (next.width - startRect.width);
          if (options.spillLeft && short > 0) next = resizeRect(next, 'w', -short, 0, area, NO_FLOOR);
          box = next;
          applyBox(panelRef.current, box);
          return box.width - startRect.width;
        },
        commit() {
          if (!open) return;
          open = false;
          if (box !== startRect) savePlaces({ [startShape]: toGeometry(box, area) });
        },
        cancel() {
          if (!open) return;
          open = false;
          applyBox(panelRef.current, startRect);
        },
      };
    },
  }), [savePlaces]);
  useLayoutEffect(() => {
    if (!widthChangeRef) return;
    widthChangeRef.current = widthChange;
    return () => {
      widthChangeRef.current = null;
    };
  }, [widthChangeRef, widthChange]);

  /** Where a move by `deltaX`/`deltaY` puts the panel, kept inside the area. */
  const movedBy = (gesture: { startRect: PixelRect; area: PanelSize }, deltaX: number, deltaY: number): { x: number; y: number } => ({
    x: Math.min(Math.max(deltaX, -gesture.startRect.left), gesture.area.width - gesture.startRect.left - gesture.startRect.width),
    y: Math.min(Math.max(deltaY, -gesture.startRect.top), gesture.area.height - gesture.startRect.top - gesture.startRect.height),
  });

  /** End the gesture in flight, committing it on a release and dropping it on a cancel. */
  const endGesture = (commit: boolean, clientX: number, clientY: number): void => {
    const gesture = gestureRef.current;
    if (!gesture) return;
    gestureRef.current = null;
    const deltaX = clientX - gesture.startX;
    const deltaY = clientY - gesture.startY;
    if (!commit || (deltaX === 0 && deltaY === 0)) {
      releaseGesture(gesture, panelRef.current);
      return;
    }
    if (gesture.edge === null) {
      releaseGesture(gesture, panelRef.current);
      const offset = movedBy(gesture, deltaX, deltaY);
      savePlaces({ [gesture.shape]: toGeometry({ ...gesture.startRect, left: gesture.startRect.left + offset.x, top: gesture.startRect.top + offset.y }, gesture.area) });
      return;
    }
    // The panel already has its final box, so the save changes nothing the
    // terminals can see: closing the gate is what sends their one refit. Both
    // run as one layout change, so the terminals hold their frames until they repaint.
    const box = resizeRect(gesture.startRect, gesture.edge, deltaX, deltaY, gesture.area, gesture.floor);
    gesture.stopListening();
    runTerminalLayoutChange(areaRef.current, () => {
      applyBox(panelRef.current, box);
      savePlaces({ [gesture.shape]: toGeometry(box, gesture.area) });
      gesture.resizeGesture?.end();
    });
  };

  /**
   * Follow a press to its release on the window, as the window engine's own
   * drag does: a pointer capture taken on the press would swallow the header's
   * double-click, and the release can land anywhere.
   */
  const beginGesture = (event: React.PointerEvent, edge: ResizeEdge | null): void => {
    const pointerId = event.pointerId;
    const onMove = (moveEvent: PointerEvent): void => {
      const gesture = gestureRef.current;
      if (!gesture || moveEvent.pointerId !== pointerId) return;
      gesture.lastX = moveEvent.clientX;
      gesture.lastY = moveEvent.clientY;
      const deltaX = moveEvent.clientX - gesture.startX;
      const deltaY = moveEvent.clientY - gesture.startY;
      if (gesture.edge === null) {
        const offset = movedBy(gesture, deltaX, deltaY);
        if (panelRef.current) panelRef.current.style.transform = `translate3d(${offset.x}px, ${offset.y}px, 0)`;
        return;
      }
      if (!gesture.resizeGesture) {
        // Closed when the gesture ends, or by the gate if the release never reaches this window's listeners.
        gesture.resizeGesture = beginManagerResize('command-terminal-panel', pointerId, () => {
          if (gestureRef.current === gesture) endGesture(true, gesture.lastX, gesture.lastY);
        });
      }
      applyBox(panelRef.current, resizeRect(gesture.startRect, gesture.edge, deltaX, deltaY, gesture.area, gesture.floor));
    };
    const onUp = (upEvent: PointerEvent): void => {
      if (upEvent.pointerId === pointerId) endGesture(true, upEvent.clientX, upEvent.clientY);
    };
    const onCancel = (cancelEvent: PointerEvent): void => {
      if (cancelEvent.pointerId === pointerId) endGesture(false, cancelEvent.clientX, cancelEvent.clientY);
    };
    const onBlur = (): void => endGesture(false, 0, 0);
    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    window.addEventListener('pointercancel', onCancel);
    window.addEventListener('blur', onBlur);
    gestureRef.current = {
      pointerId,
      startX: event.clientX,
      startY: event.clientY,
      edge,
      startRect: rect,
      area: areaSize,
      floor: minSize,
      shape,
      resizeGesture: null,
      lastX: event.clientX,
      lastY: event.clientY,
      stopListening: () => {
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        window.removeEventListener('blur', onBlur);
      },
    };
  };

  const handleHeaderPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || geometry.maximized || gestureRef.current) return;
    if ((event.target as HTMLElement).closest('button')) return;
    beginGesture(event, null);
  };

  const handleResizePointerDown = (edge: ResizeEdge) => (event: React.PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || gestureRef.current) return;
    event.stopPropagation();
    event.preventDefault();
    onResizeStart?.();
    beginGesture(event, edge);
  };

  // Escape cancels a gesture in flight, before anything under it sees the key.
  // An unmount mid-gesture stops listening for it and closes the gate it held,
  // which would otherwise hold every terminal's refit in the app.
  useEffect(() => {
    const panel = panelRef;
    const cancelOnEscape = (event: KeyboardEvent) => {
      const gesture = gestureRef.current;
      if (event.key !== 'Escape' || !gesture) return;
      event.stopImmediatePropagation();
      gestureRef.current = null;
      releaseGesture(gesture, panel.current);
    };
    document.addEventListener('keydown', cancelOnEscape, true);
    return () => {
      document.removeEventListener('keydown', cancelOnEscape, true);
      const gesture = gestureRef.current;
      gestureRef.current = null;
      if (gesture) releaseGesture(gesture, panel.current);
    };
  }, []);

  return (
    <div
      ref={areaRef}
      className="absolute inset-0 pointer-events-none"
      data-testid="command-terminal-panel-area"
      // The panel's layout changes land here, so every terminal in it holds its frame.
      data-terminal-layout-scope=""
    >
      {areaSize.width > 0 && (
        <div
          ref={panelRef}
          className={`absolute flex flex-col overflow-hidden bg-surface-raised border border-edge pointer-events-auto ${
            geometry.maximized ? 'rounded-none' : 'rounded-lg shadow-2xl'
          }`}
          style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height }}
          data-testid="command-terminal-panel"
          data-maximized={geometry.maximized ? 'true' : 'false'}
        >
          <div
            className={`flex items-center gap-2.5 pl-3.5 pr-2 border-b border-edge flex-shrink-0 select-none ${
              geometry.maximized ? '' : 'cursor-grab active:cursor-grabbing'
            }`}
            style={{ height: COMMAND_PANEL_HEADER_HEIGHT_PX }}
            onPointerDown={handleHeaderPointerDown}
            // A press on the header (a move, Maximize) leaves keyboard focus in
            // the terminal the user was typing in, as a title bar does.
            onMouseDown={(event) => event.preventDefault()}
            onDoubleClick={(event) => {
              if ((event.target as HTMLElement).closest('button')) return;
              toggleMaximized();
            }}
            data-testid="command-terminal-panel-header"
          >
            <SquareTerminal size={14} className="text-fg-muted flex-shrink-0" />
            <span className="flex-1 min-w-0 truncate text-[13px] font-semibold text-fg"><Trans>Command Terminal</Trans></span>
            <Tooltip
              label={tipLabel({
                disabled: openInNewWindowDisabledReason !== null,
                disabledReason: openInNewWindowDisabledReason,
                tip: t`Move to its own window`,
              })}
            >
              <button
                type="button"
                onClick={onOpenInNewWindow}
                disabled={openInNewWindowDisabledReason !== null}
                className={`${PANEL_CONTROL_CLASS} disabled:cursor-not-allowed disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-fg-faint`}
                aria-label={t`Open in new window`}
                data-testid="command-terminal-panel-pop-out"
              >
                <SquareArrowUpRightExit size={PANEL_CONTROL_ICON_PX} />
              </button>
            </Tooltip>
            <Tooltip label={geometry.maximized ? t`Restore panel` : t`Maximize panel`} keys="panel.maximize">
              <button
                type="button"
                onClick={toggleMaximized}
                className={PANEL_CONTROL_CLASS}
                aria-label={geometry.maximized ? t`Restore panel` : t`Maximize panel`}
                data-testid="command-terminal-panel-maximize"
              >
                {geometry.maximized ? <Minimize size={PANEL_CONTROL_ICON_PX} /> : <Maximize size={PANEL_CONTROL_ICON_PX} />}
              </button>
            </Tooltip>
            <Tooltip label={t`Hide panel`} keys="panel.close">
              <button
                type="button"
                onClick={onHide}
                className={PANEL_CONTROL_CLASS}
                aria-label={t`Hide Command Terminal`}
                data-testid="command-terminal-panel-hide"
              >
                <X size={PANEL_CONTROL_ICON_PX} />
              </button>
            </Tooltip>
          </div>
          <div className="flex flex-1 min-h-0">
            {rail}
            <div
              ref={onTerminalAreaReady}
              className="relative flex-1"
              style={{ minWidth: terminalAreaMinWidth }}
              data-testid="command-terminal-area"
            />
          </div>
          {!geometry.maximized && RESIZE_EDGES.map(({ edge, className }) => (
            <div
              key={edge}
              className={`absolute z-30 ${className}`}
              onPointerDown={handleResizePointerDown(edge)}
              data-testid={`command-terminal-panel-resize-${edge}`}
              aria-hidden
            />
          ))}
        </div>
      )}
    </div>
  );
}
