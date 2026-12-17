/**
 * Which agent session throttled each Browser surface.
 *
 * Split out from `throttle.ts` for the reason `viewport-override-store.ts` is
 * split from its mechanisms: the pane registry must forget a dead guest's
 * owner, and `throttle.ts` reaches the CDP driver, so a registry that imported
 * it would close a runtime import cycle. This module imports nothing.
 *
 * The throttle itself lives on the CDP session (`cdp.ts`), which ends with the
 * debugger. Only its owner is kept here, so a session that ends can lift what
 * it set on a pane the user keeps.
 *
 * The owner is captured when the throttle is set and never re-read from the
 * registry: `register()` updates a pane's `ownerSessionId` IN PLACE when a
 * `/clear` rotates the session, so a registry read would let the departing
 * session lift the incoming one's throttle.
 *
 * Keyed by guest `webContentsId`, because the throttle belongs to the guest.
 */

const ownersByWebContentsId = new Map<number, string | null>();

export function rememberThrottleOwner(webContentsId: number, sessionId: string | null): void {
  ownersByWebContentsId.set(webContentsId, sessionId);
}

/** Forget a surface's owner without touching the guest. */
export function forgetThrottleOwner(webContentsId: number): boolean {
  return ownersByWebContentsId.delete(webContentsId);
}

/** Surfaces this agent session throttled. */
export function webContentsIdsWithThrottleForSession(sessionId: string): number[] {
  const ids: number[] = [];
  for (const [webContentsId, owner] of ownersByWebContentsId) {
    if (owner === sessionId) ids.push(webContentsId);
  }
  return ids;
}

/** Test seam: drop every owner without touching any guest. */
export function resetThrottleStore(): void {
  ownersByWebContentsId.clear();
}
