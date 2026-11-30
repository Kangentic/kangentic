/**
 * A window-manager LAYER: a body-level portal overlay that floats a content-
 * agnostic set of managed windows. The engine is mounted three times - the board
 * task-detail layer (modeless, gaps fall through to the live board), the
 * command-terminal layer (modal-ish, a slight backdrop blur over the board), and
 * the Agent Monitor's detail layer (which can be hosted in the main window or in
 * the monitor's own pop-out renderer) - each with its own instance via
 * `WindowManagerProvider`.
 *
 * The generic `WindowManagerLayer` renders the provider + the overlay surface
 * (frames, tile seams, footprint resizers, snap preview) and mounts the layer's
 * bridges. `WindowLayer` is the board wrapper kept for back-compat (its import
 * path and behavior are unchanged); the command layer composes its own wrapper.
 *
 * The portal host is a `document.body` sibling of `#root` (not a child) so the
 * overlay escapes the layout column's `overflow-hidden` wrappers. It is looked
 * up or created once per host id and never removed, so StrictMode double-invoke
 * and HMR remounts reuse the same node.
 */

import { useEffect, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { useBoardStore } from '../../stores/board-store';
import { BoardTaskDetailHost } from '../../components/dialogs/task-detail';
import { BESIDE_RAIL_CLASS } from '../../components/layout/app-chrome';
import { boardWindowManager } from '../store/window-store';
import type { WindowManager } from '../store/window-store';
import { WindowManagerProvider, useWindowManager, useSnapPreviewController } from '../context';
import { markLayerMounted } from '../store/layer-mount-registry';
import type { WindowManagerLayerOptions } from '../context';
import { DEFAULT_MIN_WIDTH_PX, DEFAULT_MIN_HEIGHT_PX } from '../dnd/useWindowResize';
import { useTaskDetailWindowBridge } from '../bridge/useTaskDetailWindowBridge';
import { useConversationWindowBridge } from '../bridge/useConversationWindowBridge';
import { useWindowSessionClaims } from '../bridge/useWindowSessionClaims';
import { useDetailOwnershipSync } from '../bridge/useDetailOwnershipSync';
import { useBrowserPaneRequestBridge } from '../bridge/useBrowserPaneRequestBridge';
import { useBrowserDownloadToast } from '../bridge/useBrowserDownloadToast';
import { useProjectStore } from '../../stores/project-store';
import { useSessionStore } from '../../stores/session-store';
import { useWindowAutoCloseOnDone } from '../bridge/useWindowAutoCloseOnDone';
import { useWindowFocusReconcile } from '../bridge/useWindowFocusReconcile';
import { useWorkspacePersistence } from '../bridge/useWorkspacePersistence';
import { useClickOutsideToClose } from '../bridge/useClickOutsideToClose';
import { shouldParkTaskDetailWindowOnClose, useParkedWindowReaper } from '../bridge/window-parking';
import type { ContainerSize } from '../store/geometry';
import { resolveTileLayout, TILE_GAP_PX } from '../tiling/resolve-layout';
import { WindowFrame } from './WindowFrame';
import { TileSplitter } from './TileSplitter';
import { FootprintResizer } from './FootprintResizer';
import type { FootprintEdge } from './FootprintResizer';
import { SnapPreview } from './SnapPreview';

/** The draggable seam is an invisible OVERLAY of this width, centered on the
 *  boundary between flush panes (`TILE_GAP_PX`), that only paints a thin accent
 *  line on hover/drag. */
const TILE_SEAM_PX = 10;

/** Every footprint edge gets an outer resizer, so a tiled group can be resized
 *  from any side - including shrunk INWARD from an edge that is flush against the
 *  overlay boundary (a full-screen group, e.g. the Columns/Grid preset, must still
 *  be height/width-resizable). The resizer's own min-footprint clamp prevents
 *  dragging a flush edge OUTWARD past the boundary, so a flush edge is simply
 *  shrink-only; `FootprintResizer` keeps each strip inside the overlay so the
 *  screen-edge ones stay grabbable. */
const ALL_FOOTPRINT_EDGES: FootprintEdge[] = ['left', 'right', 'top', 'bottom'];

export function getPortalHost(hostId: string): HTMLElement {
  const existing = document.getElementById(hostId);
  // Stamped on BOTH paths, not just creation: the host is created once and reused
  // forever (StrictMode double-invoke, HMR remounts), so marking only the creation
  // path would leave a pre-existing host unmarked after a Fast Refresh and silently
  // turn every window frame back into light-dismiss dead space.
  if (existing) {
    existing.setAttribute('data-window-layer-root', '');
    return existing;
  }
  const host = document.createElement('div');
  host.id = hostId;
  // Layer-agnostic marker: light dismiss must never treat ANY layer's window frame
  // as dead space, and matching a marker rather than a list of host ids means a new
  // layer is covered the moment it mounts.
  host.setAttribute('data-window-layer-root', '');
  document.body.appendChild(host);
  return host;
}

interface WindowManagerLayerProps {
  manager: WindowManager;
  layer: WindowManagerLayerOptions;
  /** The body-level portal host id (distinct per layer). */
  portalHostId: string;
  /** An element the layer's HOST owns, to render the overlay into instead of the
   *  body-level host: the Command Terminal panel's terminal area. That element
   *  sits inside a host stamped `data-window-layer-root`, so light dismiss still
   *  treats every frame as a window. */
  portalHost?: HTMLElement;
  /** Stable `data-testid` for the overlay root (board: `window-overlay`). */
  overlayTestId: string;
  /** Full overlay className (positioning, z-index, `pointer-events-none`). */
  overlayClassName: string;
  /** The layer's whole surface is out of view, so nothing in it takes the pointer
   *  or focus. Pairs with `opacity-0` on the class, never `invisible`: a Browser
   *  pane's guest must keep compositing for an agent's screenshot. */
  overlayInert?: boolean;
  /** Layer-specific bridges (open/close, session, persistence), mounted inside
   *  the provider so their context reads target this instance. */
  bridges?: ReactNode;
  /** Optional backdrop element rendered BEHIND the frames (command layer). */
  backdrop?: ReactNode;
}

/** Generic overlay surface: measures the overlay, projects fractional geometry to
 *  pixels, and renders the frames + tile seams + footprint resizers + snap preview.
 *  Reads the layer's store from context. Mounted inside `WindowManagerProvider`. */
function WindowManagerSurface({
  portalHostId,
  portalHost: hostElement,
  overlayTestId,
  overlayClassName,
  overlayInert,
  bridges,
  backdrop,
}: Pick<WindowManagerLayerProps, 'portalHostId' | 'portalHost' | 'overlayTestId' | 'overlayClassName' | 'overlayInert' | 'bridges' | 'backdrop'>) {
  const overlayRef = useRef<HTMLDivElement>(null);
  // The portal host, resolved once per mount by a lazy initializer. State, not
  // a lazily filled ref: render reads it (for `createPortal`), which React's
  // compiler rules forbid for a ref.
  const [portalHost] = useState(() => hostElement ?? getPortalHost(portalHostId));

  const { manager, layer } = useWindowManager();
  const layerStore = manager.store;

  // Publish this layer's mount state. Renderer-global state derived from windows
  // (`dialogSessionIds`) must not count a layer whose surface is gone: the store
  // outlives the subtree by design, but the xterms do not. The monitor's layer is
  // the one that actually unmounts (it lives inside MonitorPage).
  useEffect(() => markLayerMounted(manager), [manager]);
  const [containerSize, setContainerSize] = useState<ContainerSize>({ width: 0, height: 0 });
  const windows = layerStore((state) => state.windows);
  const tileTree = layerStore((state) => state.tileTree);
  const tileTreeRect = layerStore((state) => state.tileTreeRect);
  // An expanded window covers the tiles, so their seams are not there to drag.
  const tilesShown = layerStore((state) => state.expandedWindowId === null);

  // The tile tree lives inside this pixel sub-region of the overlay (the whole
  // overlay for edge-snap pairs; a half-snapped window's footprint for a group
  // seeded by docking onto it). Size + origin both derive from `tileTreeRect`.
  const treeBounds = useMemo(
    () => ({
      size: { width: tileTreeRect.w * containerSize.width, height: tileTreeRect.h * containerSize.height },
      origin: { left: tileTreeRect.x * containerSize.width, top: tileTreeRect.y * containerSize.height },
    }),
    [tileTreeRect, containerSize],
  );

  // Flatten the logical tile tree into absolute pixel rects (one per tiled
  // window) + seam regions, WITHIN the tree's footprint. Windows stay flat
  // overlay children; only their position/size change, so a tiled terminal never
  // reparents.
  // A host-arranged layer holds each pane at its floor while the host has room
  // for the grid, whatever a dragged seam asks for.
  const tileLayout = useMemo(
    () =>
      tileTree && containerSize.width > 0
        ? resolveTileLayout(
          tileTree, treeBounds.size, TILE_GAP_PX, TILE_SEAM_PX, treeBounds.origin,
          layer.hostArranged ? layer.minSize : undefined,
        )
        : null,
    [tileTree, containerSize, treeBounds, layer.hostArranged, layer.minSize],
  );

  // Measure the overlay so fractional geometry projects to pixels, and reproject
  // on viewport/overlay resize (the geometry value itself is unchanged).
  useEffect(() => {
    const overlay = overlayRef.current;
    if (!overlay) return;
    const measure = () => {
      const width = overlay.clientWidth;
      const height = overlay.clientHeight;
      // Skip a no-delta resize callback: ResizeObserver can fire with identical
      // dimensions, and a fresh {width,height} object would invalidate the
      // treeBounds / tileLayout memos (ref-compared deps) and re-run the full
      // tile-layout resolve for nothing.
      setContainerSize((previous) =>
        previous.width === width && previous.height === height ? previous : { width, height },
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(overlay);
    return () => observer.disconnect();
  }, []);

  // Render in a STABLE dom order (object insertion order) and stack purely via
  // each window's `zIndex`. The old z-order DOM mapping moved a window's node to
  // the front on focus, and moving a node mid-click cancels the click in
  // Chromium - so a button on a BACKGROUND window only focused it (a second
  // click was needed to actually act). Stable DOM + zIndex stacking lets one
  // click both raise the window AND trigger the button under the cursor.
  const renderedWindows = Object.values(windows);

  return createPortal(
    <>
      {bridges}
      {/* A layout change in this layer lands in the overlay, whose terminals
          hold their frames until they repaint (`terminal-layout-transition.ts`). A
          host-arranged layer (the Command Terminal) lands in its host instead. */}
      <div
        ref={overlayRef}
        data-testid={overlayTestId}
        className={overlayClassName}
        inert={overlayInert || undefined}
        data-terminal-layout-scope={layer.hostArranged ? undefined : ''}
      >
        {backdrop}
        {renderedWindows.map((managedWindow) => (
          <WindowFrame
            key={managedWindow.id}
            managedWindow={managedWindow}
            containerSize={containerSize}
            overlayRef={overlayRef}
            tiledRect={tileLayout?.rects.get(managedWindow.id) ?? null}
          />
        ))}
        {tileTree && tilesShown && tileLayout?.seams.map((seam) => (
          <TileSplitter
            key={`${seam.splitId}:${seam.index}`}
            seam={seam}
            tileTree={tileTree}
            treeSize={treeBounds.size}
            treeOrigin={treeBounds.origin}
            gapPx={TILE_GAP_PX}
            seamPx={TILE_SEAM_PX}
            overlayRef={overlayRef}
          />
        ))}
        {/* Outer-edge resizers: one per footprint edge that borders empty board, so
            a docked group can be widened/heightened while staying docked. */}
        {tileTree && containerSize.width > 0 && !layer.hostArranged && ALL_FOOTPRINT_EDGES.map((edge) => (
          <FootprintResizer
            key={`footprint-${edge}`}
            edge={edge}
            tileTree={tileTree}
            tileTreeRect={tileTreeRect}
            containerSize={containerSize}
            gapPx={TILE_GAP_PX}
            seamPx={TILE_SEAM_PX}
            overlayRef={overlayRef}
          />
        ))}
        <SnapPreview />
      </div>
    </>,
    portalHost,
  );
}

/** The generic, instantiable window-manager layer. */
export function WindowManagerLayer(props: WindowManagerLayerProps) {
  const snap = useSnapPreviewController();
  return (
    <WindowManagerProvider manager={props.manager} layer={props.layer} snap={snap}>
      <WindowManagerSurface
        portalHostId={props.portalHostId}
        portalHost={props.portalHost}
        overlayTestId={props.overlayTestId}
        overlayClassName={props.overlayClassName}
        overlayInert={props.overlayInert}
        bridges={props.bridges}
        backdrop={props.backdrop}
      />
    </WindowManagerProvider>
  );
}

/** The board layer's bridges (open/close, session claims, auto-close, focus
 *  reconcile, per-project persistence, light-dismiss). Operate on the board
 *  instance (the exported singleton), so they are independent of the provider. */
function BoardBridges(): null {
  useTaskDetailWindowBridge();
  useBrowserPaneRequestBridge();
  useBrowserDownloadToast();
  useConversationWindowBridge();
  useWindowSessionClaims();
  useBoardDetailOwnership();
  useWindowAutoCloseOnDone();
  useWindowFocusReconcile();
  useWorkspacePersistence();
  useClickOutsideToClose('board');
  // Renderer-lifetime on purpose: the windows it reaps are the ones nobody can
  // see, so it must outlive any per-window subtree.
  useParkedWindowReaper();
  return null;
}

/**
 * Report the board layer's task-detail ownership to main, derived from its windows.
 *
 * The board's anchor is a bare taskId, so the project comes from the open project -
 * which is sound because this layer only ever hosts the open project's tasks
 * (`openWindowFor` parks and switches rather than mounting a foreign task). Two
 * guards make that safe rather than merely usually-right:
 *
 * - **Abstain when there is no project.** Reporting an empty set would tell main to
 *   drop every board claim; sending nothing leaves main's last-known state, which the
 *   next report corrects.
 * - **Only report anchors the board store actually holds.** During a project switch
 *   `currentProject` flips before the new tasks land, so an unfiltered report could
 *   pair project B with a window for a task in A. Triggering on the BOARD store (not
 *   the project store) means both have already moved together, and the filter drops
 *   anything left over.
 */
function useBoardDetailOwnership(): void {
  useDetailOwnershipSync({
    manager: boardWindowManager,
    host: 'board',
    ready: () => useProjectStore.getState().currentProject?.id != null,
    anchorToDetail: (anchor) => {
      const projectId = useProjectStore.getState().currentProject?.id;
      if (!projectId) return null;
      const board = useBoardStore.getState();
      const known = board.tasks.some((task) => task.id === anchor)
        || board.archivedTasks.some((task) => task.id === anchor);
      return known ? { projectId, taskId: anchor } : null;
    },
    extraTriggers: [useBoardStore],
  });
}

const BOARD_LAYER_OPTIONS: WindowManagerLayerOptions = {
  minSize: { width: DEFAULT_MIN_WIDTH_PX, height: DEFAULT_MIN_HEIGHT_PX },
  // This layer CAN reveal a task detail: `useTaskDetailWindowBridge` (mounted in
  // BoardBridges above) turns the signal into a window on this very layer.
  revealTaskDetail: (taskId) => useSessionStore.getState().setDetailTaskId(taskId),
  // Only the board parks: a task-detail window whose Browser pane an agent is
  // driving is hidden in place on close rather than removed, so reopening the
  // task re-attaches the same guest. See `bridge/window-parking.ts`.
  shouldParkOnClose: shouldParkTaskDetailWindowOnClose,
};

// Starts at the app rail's edge, so a task window can cover the board and the
// project panel but never the rail (`app-chrome.ts`). Geometry is fractions of
// this overlay, so a saved layout reprojects into it.
const BOARD_OVERLAY_BASE_CLASS = `fixed ${BESIDE_RAIL_CLASS} right-0 top-10 bottom-9 z-40 pointer-events-none`;

/**
 * The board task-detail window layer. Modeless: `pointer-events:none` so clicks
 * in the gaps fall through to the live board; each `WindowFrame` is
 * `pointer-events:auto`. Sits between the app chrome (title bar h-10, status bar
 * h-9) at `z-40`, BELOW true modal dialogs (`BaseDialog` is `z-50`). Mounted once
 * in `AppLayout`.
 *
 * Stays mounted even when the Backlog view is active (so live agent sessions and
 * the board bridges never tear down) but the overlay goes `opacity-0` and inert on
 * the backlog, so windows don't bleed over it. Not `display:none`, which would
 * lose the overlay's measured size and each frame's layout, so returning to the
 * board needs no re-fit and replays no entrance animation. Not `invisible` either:
 * it stops a Browser pane's guest compositing, and an agent's screenshot then
 * fails. Inert stands in for what `visibility: hidden` also did, taking the
 * windows out of the pointer and the focus order. The Workflows view shows them:
 * its cards are the board's tasks, and opening one opens its window there.
 */
export function WindowLayer() {
  const activeView = useBoardStore((state) => state.activeView);
  const hiddenByView = activeView === 'backlog';
  const overlayClassName = hiddenByView ? `${BOARD_OVERLAY_BASE_CLASS} opacity-0` : BOARD_OVERLAY_BASE_CLASS;
  return (
    // The task-detail surface reads every project-scoped value from this host
    // rather than from ambient `currentProject` / board state, so a second layer
    // can host the same surface for a task in a DIFFERENT project. Wrapping out
    // here (not inside the generic layer) is what keeps that per-layer: React
    // context propagates through `createPortal`, so the portaled frames below
    // still see it.
    <BoardTaskDetailHost>
      <WindowManagerLayer
        manager={boardWindowManager}
        layer={BOARD_LAYER_OPTIONS}
        portalHostId="window-layer-root"
        overlayTestId="window-overlay"
        overlayClassName={overlayClassName}
        overlayInert={hiddenByView}
        bridges={<BoardBridges />}
      />
    </BoardTaskDetailHost>
  );
}
