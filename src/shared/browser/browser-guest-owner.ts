/**
 * How a Browser pane tells main whose page it is, before the page loads.
 *
 * Main decides at a guest's construction whether to attach the debugger to it
 * (`src/main/browser/passkey-guard.ts`), and the only fact it could read then
 * was the guest's cookie jar. A project's Command Terminals share one jar, so an
 * agent in one terminal had a person's pane in another attached too (decision
 * 58). The pane therefore passes its project and owner key
 * (`browser-owner.ts`) as an entry of the `<webview>`'s `webpreferences`, which
 * `will-attach-webview` reads and removes.
 *
 * `webpreferences` is a comma-separated list of `name=value`, so the value is
 * percent-encoded: a Command Terminal's key holds colons today, and nothing in
 * it may ever be read as another preference.
 */

/** The `webpreferences` entry the owner rides in. Never a real web preference. */
export const GUEST_OWNER_PREFERENCE = 'kangenticOwner';

export interface BrowserGuestOwner {
  projectId: string;
  /** A task id, or a Command Terminal's owner key. */
  ownerKey: string;
}

/** The `<webview webpreferences>` value for this owner, or undefined when there is no project. */
export function guestOwnerPreference(projectId: string | null, ownerKey: string): string | undefined {
  if (!projectId) return undefined;
  return `${GUEST_OWNER_PREFERENCE}=${encodeURIComponent(JSON.stringify([projectId, ownerKey]))}`;
}

/**
 * Read the owner off a new guest's web preferences and remove the entry, so
 * Electron never sees it. Null for a `<webview>` that is not a Browser pane (the
 * Artifacts viewer, a live link) and for a value this module did not write.
 */
export function takeGuestOwner(webPreferences: Record<string, unknown>): BrowserGuestOwner | null {
  const value = webPreferences[GUEST_OWNER_PREFERENCE];
  delete webPreferences[GUEST_OWNER_PREFERENCE];
  if (typeof value !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(decodeURIComponent(value));
    if (!Array.isArray(parsed) || parsed.length !== 2) return null;
    const [projectId, ownerKey]: unknown[] = parsed;
    if (typeof projectId !== 'string' || typeof ownerKey !== 'string' || !projectId || !ownerKey) return null;
    return { projectId, ownerKey };
  } catch {
    // report-ok: a value this module did not write names no owner, and the guest starts as a person's page
    return null;
  }
}
