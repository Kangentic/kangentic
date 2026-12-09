/**
 * The webviews that show a link's board live in the Artifacts view (#1370 [41]).
 *
 * Such a page runs in the task's own browser jar, so a sign-in there reaches
 * the project's identity jar, but it is not the task's Browser pane: it is
 * never registered with the pane registry, so no `kangentic_browser_*` tool can
 * find it. Main keeps its guest ids here for one reason: a key the person types
 * into the page never reaches the renderer, so main sends an Escape back to the
 * host window, which takes the board out of live.
 */

const liveLinkGuests = new Set<number>();

export function markLiveLinkGuest(webContentsId: number): void {
  liveLinkGuests.add(webContentsId);
}

export function isLiveLinkGuest(webContentsId: number): boolean {
  return liveLinkGuests.has(webContentsId);
}

/** Called from the guest's own `destroyed`, so the set never outlives the page. */
export function forgetLiveLinkGuest(webContentsId: number): void {
  liveLinkGuests.delete(webContentsId);
}
