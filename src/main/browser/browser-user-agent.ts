import type { App } from 'electron';

/**
 * The Browser pane's user agent: Chromium's own string with the
 * `Electron/<version>` token removed, and `Kangentic/<version>` kept.
 *
 * WHY. Some web application firewalls reject any user agent carrying
 * `Electron/` as a bot. Such a host answers with an HTML block page in place of
 * the CSS or JavaScript asked for, and Chromium's Opaque Response Blocking then
 * discards it, so a page loading its assets from that host renders unstyled in
 * the pane while Chrome shows it correctly. Measured with curl, varying only the
 * user agent: the token was the one trigger, and `Kangentic/0.43.0` without it
 * got the CSS. Client hints carry no Electron brand, so the string is the only
 * thing to change.
 *
 * Decision 41 of `docs/architecture/embedded-browser/decision-log.md` records
 * why, what it costs, and why it is set for the whole app.
 */

/** Idempotent, and a no-op on a string that carries no Electron token. */
export function stripElectronToken(userAgent: string): string {
  return userAgent.replace(/ Electron\/\S+/, '');
}

/**
 * Drop the Electron token from the one string every session, page and worker
 * starts from. Call it once, at module load in `src/main/index.ts`, before the
 * app is ready.
 *
 * Never set a user agent on a Session or a WebContents instead. That override
 * reaches the page, its dedicated workers and every request, but a shared
 * worker and a service worker still read the app's own string, so one site saw
 * two user agents from one browser. Cloudflare Turnstile then refused a person's
 * click with error 600010, and accepted it with the same string set here.
 */
export function dropElectronTokenAppWide(electronApp: Pick<App, 'userAgentFallback'>): void {
  electronApp.userAgentFallback = stripElectronToken(electronApp.userAgentFallback);
}
