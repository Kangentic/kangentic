import { useState, useCallback, useRef, useEffect, useLayoutEffect } from 'react';
import type { AppConfig } from '../../shared/types';
import { startPanelDrag } from './panel-drag';
import { resolveFoldingEdgeDrag } from '../utils/folding-edge-drag';

const MIN_WIDTH = 200;
const MAX_WIDTH = 400;
const DEFAULT_WIDTH = MAX_WIDTH;
// Movement below this many px is treated as a click (a no-op); at/past it a resize drag
// begins. Matches the dnd-kit activationConstraint distance used across the app's sortables.
const DRAG_ACTIVATION_DISTANCE = 5;

export interface SidebarResizeState {
  open: boolean;
  width: number;
  isResizing: boolean;
  ready: boolean;
  toggle: () => void;
  onResizeStart: (event: React.MouseEvent) => void;
}

export function useSidebarResize(config: Pick<AppConfig, 'sidebarVisible' | 'sidebar'>): SidebarResizeState {
  const [open, setOpen] = useState(config.sidebarVisible !== false);
  const [width, setWidth] = useState(config.sidebar?.width ?? DEFAULT_WIDTH);
  const [isResizing, setIsResizing] = useState(false);
  const [ready, setReady] = useState(false);

  const latestWidthRef = useRef(width);
  const openRef = useRef(open);
  // Written on commit (a layout effect, ahead of the handlers that read it),
  // never during render, which the compiler rules forbid.
  useLayoutEffect(() => {
    openRef.current = open;
  });

  const collapsedByDragRef = useRef(false);

  // Adopt the saved width when IT changes. A render-time adjustment (React's
  // "adjusting state when a prop changes" pattern) rather than an effect, so the
  // sidebar never paints the old width for a frame. The initial state already
  // comes from the mount-time config.
  //
  // Keyed on the value, never on the config object, for the same reason as
  // `useTerminalResize`: the drag persists its width straight to main, so the
  // config store keeps the width it loaded, and an unrelated config write (opening
  // a task's detail saves the window layout) rebuilt the object around that stale
  // width and slid the sidebar back to it.
  const savedWidth = config.sidebar?.width;
  const [syncedSavedWidth, setSyncedSavedWidth] = useState(savedWidth);
  if (savedWidth !== syncedSavedWidth) {
    setSyncedSavedWidth(savedWidth);
    if (typeof savedWidth === 'number' && savedWidth >= MIN_WIDTH && savedWidth <= MAX_WIDTH) setWidth(savedWidth);
  }
  // The ref half of that sync, which render cannot do. Keyed on the saved width
  // and NOT mirrored from `width`: a drag keeps the ref itself, so the toggle
  // restores the last width the drag left open.
  useLayoutEffect(() => {
    if (typeof savedWidth === 'number' && savedWidth >= MIN_WIDTH && savedWidth <= MAX_WIDTH) latestWidthRef.current = savedWidth;
  }, [savedWidth]);

  // Enable transitions after the first frame, and again after a config change
  // (matching the previous mount-and-config effect), to avoid animating the
  // synced width.
  useEffect(() => {
    requestAnimationFrame(() => setReady(true));
  }, [config]);

  const toggle = useCallback(() => {
    setOpen((prev) => {
      if (!prev) {
        const w = collapsedByDragRef.current ? MAX_WIDTH : latestWidthRef.current;
        const restored = w >= MIN_WIDTH ? w : MAX_WIDTH;
        setWidth(restored);
        latestWidthRef.current = restored;
        collapsedByDragRef.current = false;
      }
      window.electronAPI.config.set({ sidebarVisible: !prev });
      return !prev;
    });
  }, []);

  const onResizeStart = useCallback((event: React.MouseEvent) => {
    const startX = event.clientX;
    const wasClosed = !openRef.current;
    const startWidth = wasClosed ? 0 : latestWidthRef.current;
    let isDragging = false;
    // Whether the drag shows the strip now. A fold lands while the drag runs,
    // so the release keeps what the screen shows.
    let folded = wasClosed;

    startPanelDrag(event, {
      // Cursor is set lazily below, only once the drag clears the activation
      // distance, so a pure click never changes the cursor.
      onMove: (moveEvent) => {
        const delta = Math.abs(moveEvent.clientX - startX);

        // Don't start dragging until past the activation distance
        if (!isDragging) {
          if (delta < DRAG_ACTIVATION_DISTANCE) return;
          isDragging = true;
          setIsResizing(true);
          document.body.style.cursor = 'col-resize';
        }

        // The Command Terminal rail's rule too (`resolveFoldingEdgeDrag`): held at
        // the minimum down to half of it, folded past that, open again on the way back.
        const step = resolveFoldingEdgeDrag({
          raw: startWidth + (moveEvent.clientX - startX),
          minWidth: MIN_WIDTH,
          maxWidth: MAX_WIDTH,
        });

        if (step.collapsed) {
          if (!folded) {
            folded = true;
            setOpen(false);
          }
        } else {
          setWidth(step.width);
          latestWidthRef.current = step.width;
          if (folded || !openRef.current) {
            folded = false;
            setOpen(true);
          }
        }
      },

      onRelease: () => {
        if (!isDragging) {
          // A click (or a sub-threshold "dead drag") on the divider is intentionally
          // inert. Collapsing happens only via the PROJECTS-panel chevron or by dragging
          // the divider past half the minimum width, never an accidental click here.
          return;
        }

        // End resize state first so CSS transition re-enables
        setIsResizing(false);

        if (folded) {
          // Already the strip on screen: the drag folded it.
          collapsedByDragRef.current = true;
          setOpen(false);
          window.electronAPI.config.set({ sidebarVisible: false });
        } else {
          setOpen(true);
          window.electronAPI.config.set({
            sidebar: { width: latestWidthRef.current },
            sidebarVisible: true,
          });
        }
        requestAnimationFrame(() => {
          window.dispatchEvent(new CustomEvent('terminal-panel-resize'));
        });
      },
    });
  }, []);

  return { open, width, isResizing, ready, toggle, onResizeStart };
}
