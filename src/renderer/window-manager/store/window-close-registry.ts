/**
 * A tiny imperative registry mapping a window id to its guarded close function
 * (`closeWithGuard` from `TaskDetailWindow`). It lets a central, store-driven
 * dismiss (the click-outside hook in `useClickOutsideToClose`) route a close
 * back through the per-window unsaved-edits guard, which lives in component-local
 * state the window store cannot see.
 *
 * The map is module scope so the hook can dispatch without subscribing to it (a
 * close fn in reactive store state would re-render on every register). It is
 * shared across HMR (Pattern A), so the copy of this module the dismiss hook calls
 * always has the closers the open windows registered.
 */
import { sharedModuleState } from '../../stores/hmr-store-pin';

// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
const hotData: Record<string, unknown> | undefined = import.meta.hot?.data;
const { windowClosers } = sharedModuleState(hotData, 'windowClosers', () => ({
  windowClosers: new Map<string, () => void>(),
}));

export function registerWindowCloser(windowId: string, closeWithGuard: () => void): void {
  windowClosers.set(windowId, closeWithGuard);
}

export function unregisterWindowCloser(windowId: string): void {
  windowClosers.delete(windowId);
}

/** Invoke a window's registered guarded close, if one is registered. */
export function requestWindowClose(windowId: string): void {
  windowClosers.get(windowId)?.();
}
