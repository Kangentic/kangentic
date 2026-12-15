/**
 * React context that hands one window-manager INSTANCE (its bound store hook +
 * layer options + snap-preview controller) to a layer's subtree. The engine is
 * mounted three times - the board task-detail layer, the command-terminal layer,
 * and the Agent Monitor's detail layer - and every shared component / DnD hook
 * reads its instance from here instead of importing a module singleton, so the
 * layers never cross-talk (separate windows, tiling trees, focus, snap preview,
 * and id space).
 */

import { createContext, useContext, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { WindowManager } from './store/window-store';
import type { ManagedWindow } from './store/types';
import { createSnapPreviewController } from './dnd/snap-preview-controller';
import type { SnapPreviewController } from './dnd/snap-preview-controller';

/** Per-layer presentation options (not part of the store's state). */
export interface WindowManagerLayerOptions {
  /** Pixel floor for a MANUALLY resized window in this layer. */
  minSize: { width: number; height: number };
  /**
   * Whether a USER close of this window must PARK it (hide it in place, guest
   * and all) rather than remove it. Consulted by `WindowFrame` once the close
   * animation has played, so every close gesture (the X, Escape, light
   * dismiss, middle-click) reaches one decision. Omitted by layers that always
   * drop; the board supplies one so a Browser pane an agent is driving survives
   * the window closing. A property of the layer, not of the window, for the
   * same reason `renderTaskDetail` is: the answer depends on stores the generic
   * engine must not import.
   */
  shouldParkOnClose?: (managedWindow: ManagedWindow) => boolean;
  /**
   * How this layer turns a task-detail window into rendered content.
   *
   * Omitted by the board layer, which resolves its task from the board store
   * because its windows always belong to the open project. The Agent Monitor's
   * layer supplies one, because ITS windows can belong to any project and must
   * resolve through a per-project bundle plus its own host context instead.
   *
   * A hook on the layer rather than a `kind` branch inside `WindowContent`: the
   * difference is whose data a window reads, which is a property of the layer,
   * not of the window.
   */
  renderTaskDetail?: (input: TaskDetailRenderInput) => ReactNode;
  /**
   * How this layer reveals a task's detail, for content that offers a jump to one
   * (`ConversationWindow`'s "Open task"). Omitted means this layer CANNOT reveal a
   * task detail, and such affordances must hide themselves rather than call a
   * route that goes nowhere.
   *
   * Supplied rather than branched for the same reason `renderTaskDetail` is: what
   * differs is where a layer's host can put a task detail, which is a property of
   * the layer. The board supplies `setDetailTaskId`, whose bridge mounts the
   * window on the board layer. The Knowledge Graph's layer supplies it only
   * in-app, where its host closes the graph first and then reveals the task on
   * the board (mounting it there with the graph still open would put the detail
   * at z-40, UNDERNEATH the graph's own z-42 overlay). The detached graph omits
   * it: there is no board layer in a pop-out, so the button would be inert.
   * Hiding a control that cannot work beats shipping one that silently does
   * nothing.
   */
  revealTaskDetail?: (taskId: string, projectId?: string) => void;
  /**
   * The layer's HOST lays its windows out, not the user: the Command Terminal
   * panel tiles its terminals to fill its own area (`arrangeTiles`), and moves
   * and resizes as a whole. Its windows therefore draw no resize handles and no
   * footprint resizers, sit square and flat inside the host, and show the focus
   * line only while another window is beside them. Omitted by every layer whose
   * windows float.
   */
  hostArranged?: boolean;
  /**
   * The layer holds one window that fills an OS window of its own: the popped-out
   * task (`PopOutTaskDetailRoot`). Its title bar is the OS window's, so it drags,
   * maximizes and closes that window, and it neither snaps nor floats.
   */
  ownsOsWindow?: boolean;
}

/** What a layer's `renderTaskDetail` receives. Mirrors WindowContent's props. */
export interface TaskDetailRenderInput {
  /** The window's durable anchor. Board: a taskId. Monitor: `projectId:taskId`. */
  anchor: string;
  windowId: string;
  title: string;
  isFocused: boolean;
  isMaximized: boolean;
  initialEdit?: boolean;
  titleBarPointerDown: (event: React.PointerEvent) => void;
  requestClose: () => void;
}

export interface WindowManagerContextValue {
  /** The layer's window-manager instance: `store` (bound hook + api) + `options`. */
  manager: WindowManager;
  /** Per-layer presentation options. */
  layer: WindowManagerLayerOptions;
  /** The layer's isolated snap-preview controller. */
  snap: SnapPreviewController;
}

const WindowManagerContext = createContext<WindowManagerContextValue | null>(null);

interface WindowManagerProviderProps {
  manager: WindowManager;
  layer: WindowManagerLayerOptions;
  /** Optional pre-built controller (a layer creates one stable instance and passes
   *  it so the same controller drives both `SnapPreview` and the DnD hooks). */
  snap: SnapPreviewController;
  children: ReactNode;
}

export function WindowManagerProvider({ manager, layer, snap, children }: WindowManagerProviderProps) {
  const value = useMemo<WindowManagerContextValue>(() => ({ manager, layer, snap }), [manager, layer, snap]);
  return <WindowManagerContext.Provider value={value}>{children}</WindowManagerContext.Provider>;
}

export function useWindowManager(): WindowManagerContextValue {
  const value = useContext(WindowManagerContext);
  if (!value) {
    throw new Error('useWindowManager must be used within a WindowManagerProvider');
  }
  return value;
}

/** The bound Zustand store hook for the current layer. Call it with a selector
 *  (`useLayerStore()((state) => state.windows)`) or use `.getState()` imperatively.
 *
 *  NAME THE RESULT `layerStore`, NEVER `useStore` (or anything else starting with
 *  `use`). This reads like a style nit and is not: react-refresh's Babel transform
 *  treats a call to any `use`-prefixed identifier as a custom hook and tries to put
 *  it in the component's refresh signature. A LOCAL binding cannot go in that
 *  signature, so the transform falls back to `forceReset: true` - which makes React
 *  REMOUNT the component on every Fast Refresh of its module, rather than
 *  preserving its state.
 *
 *  For the window manager that meant every task-detail window was rebuilt whenever
 *  any module in its chain refreshed, and an Electron `<webview>` guest dies with
 *  its DOM node, so a save destroyed the browser an agent was driving. There was no
 *  page reload and no Fast Refresh bailout to point at; the pane simply came back
 *  as a new element. Measured with `scripts/hmr-guest-probe.mjs`, and guarded by
 *  `tests/unit/hook-shaped-locals.test.ts`. */
export function useLayerStore(): WindowManager['store'] {
  return useWindowManager().manager.store;
}

/** A stable snap-preview controller for one layer mount. Built once via a lazy
 *  `useState` initializer (NOT `useMemo`, which React is permitted to discard
 *  and rebuild) so the imperatively-registered preview element is never
 *  silently dropped mid-mount. State, not a ref, because the value is read
 *  during render and React's compiler rules forbid reading a ref there. */
export function useSnapPreviewController(): SnapPreviewController {
  const [controller] = useState(() => createSnapPreviewController());
  return controller;
}
