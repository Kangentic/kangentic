/**
 * Which window-manager layers are currently MOUNTED in this renderer.
 *
 * A layer's store is a module singleton that deliberately outlives its React
 * subtree (Pattern E, so a Fast Refresh never loses your window layout). Most
 * layers are mounted for the app's whole life - the board's is in `AppLayout` -
 * but the Agent Monitor's lives inside `MonitorPage`, which unmounts whenever the
 * monitor is closed or detached into its own window.
 *
 * That gap matters for renderer-GLOBAL state derived from windows, specifically
 * `session-store.dialogSessionIds`. Its meaning is "an xterm currently owns this
 * PTY, so the bottom panel must not mount a second one" - and an unmounted layer
 * has no xterm, whatever its store still remembers. Deriving the claim from the
 * store alone let a monitor window that was no longer on screen keep claiming its
 * session, which silently starved the bottom panel of a terminal it should have
 * taken back.
 *
 * Deliberately NOT "close the windows on unmount": closing the monitor is a cheap
 * toggle, and the windows should still be there when it reopens. Only the claim
 * is transient, because only the xterm is.
 */

import { sharedModuleState } from '../../stores/hmr-store-pin';
import type { WindowManager } from './window-store';

// Shared across HMR (Pattern A). A layer marks itself in an effect whose deps keep
// their identity, and React does not re-run that effect on a Fast Refresh. A set of
// its own would leave a re-evaluated copy of this module reading "no layer mounted",
// which drops the claims of every open window.
// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
const hotData: Record<string, unknown> | undefined = import.meta.hot?.data;
const { mountedManagers, listeners } = sharedModuleState(hotData, 'layerMounts', () => ({
  mountedManagers: new Set<WindowManager>(),
  listeners: new Set<() => void>(),
}));

/** Mark a layer mounted for as long as its surface is on screen. Returns the
 *  matching unmark, so callers use it straight as an effect cleanup. */
export function markLayerMounted(manager: WindowManager): () => void {
  mountedManagers.add(manager);
  for (const listener of listeners) listener();
  return () => {
    mountedManagers.delete(manager);
    for (const listener of listeners) listener();
  };
}

/** True while this layer's surface is rendered. */
export function isLayerMounted(manager: WindowManager): boolean {
  return mountedManagers.has(manager);
}

/** Observe mount/unmount, so a derived set can be reconciled when a layer comes
 *  or goes rather than only when its windows change. */
export function subscribeLayerMounts(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
