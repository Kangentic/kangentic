import path from 'node:path';
import type { Session } from 'electron';
import { isEmbeddedBrowserPermissionAllowed } from '../permission-policy';
import { installWebviewDownloadPolicy } from './webview-download-policy';

/** The guest preload's registration id, one per Session. */
export const GUEST_PRELOAD_ID = 'kangentic-guest-passkey';

/**
 * The bundled guest preload (`src/preload/guest-preload.ts`). It sits next to
 * the main bundle in `.vite/build/`, built by both `scripts/build.js` and
 * `scripts/dev.js`.
 */
export function guestPreloadPath(): string {
  return path.join(__dirname, 'guest-preload.js');
}

/** Sessions the guest preload is registered on, so a second guest on one jar does not register it again. */
const sessionsWithGuestPreload = new WeakSet<Session>();

/**
 * The policy every Session that holds a user's page needs, wherever that page is
 * rendered: the visible Browser pane's `<webview>` guest, and the offscreen lane
 * that stands in for it when no pane can mount.
 *
 * - Permission requests AND checks go through one predicate
 *   (`isEmbeddedBrowserPermissionAllowed`), so an agent-navigated page cannot get
 *   camera, microphone, geolocation or notifications. With no handler installed,
 *   Electron GRANTS every request, which is why this cannot be left to whichever
 *   surface happens to touch the partition first.
 * - Downloads save to the OS Downloads folder instead of opening Chromium's
 *   native save dialog, which would block an agent-driven page.
 * - The guest preload runs in every page's frame, which keeps a passkey
 *   AUTOFILL request from opening Windows' "Choose a passkey" dialog on load
 *   (decision 51). It is a Session preload, not a `webPreferences.preload`, so
 *   `will-attach-webview` still strips anything the renderer sets.
 *
 * All three install on the Session, so popups that share it inherit them. Calling
 * this again for the same Session is harmless: the permission handlers are setters,
 * the download policy guards itself per Session, and so does the preload.
 *
 * It lived inline in the `<webview>` branch of `web-contents-created` until a
 * lane turned out to bypass it: a lane is a BrowserWindow, never a `<webview>`,
 * so a lane opened before any pane had used its task's partition in this run
 * ran with Electron's grant-everything default.
 */
export function installEmbeddedBrowserSessionPolicy(guestSession: Session): void {
  guestSession.setPermissionRequestHandler((_requestingContents, permission, callback) =>
    callback(isEmbeddedBrowserPermissionAllowed(permission)));
  guestSession.setPermissionCheckHandler((_requestingContents, permission) =>
    isEmbeddedBrowserPermissionAllowed(permission));
  installWebviewDownloadPolicy(guestSession);
  registerGuestPreload(guestSession);
}

/**
 * Register the guest preload on a Session once. A second `registerPreloadScript`
 * with the same id throws, and the WeakSet is cleared with the Session, so
 * this module holds no Session alive. The Session is marked only after the
 * registration returns, so one that threw is tried again by the next guest.
 */
function registerGuestPreload(guestSession: Session): void {
  if (sessionsWithGuestPreload.has(guestSession)) return;
  guestSession.registerPreloadScript({ type: 'frame', id: GUEST_PRELOAD_ID, filePath: guestPreloadPath() });
  sessionsWithGuestPreload.add(guestSession);
}
