import { browserPaneRegistry, type PaneUnregisterReason } from './browser-pane-registry';
import { destroyLanesForTask } from './browser-lane-manager';
import { clearBrowserPaneReason } from './browser-pane-reason';
import { isLoopbackHost } from './loopback-host';
import { designAgentBrowserOwner } from '../../shared/browser/browser-owner';
import { createChokepointReporter } from '../analytics/handled-report';

/**
 * The life of a Design agent's hidden browser page (#1517).
 *
 * A task's Design agent draws in the background, so its browser is a page of
 * its own, keyed by `designAgentBrowserOwner` and always offscreen. It is never
 * the task's Browser pane: that stays free for the user and the task's own
 * agent while the Designer works. Browser decision 56 states why this one
 * surface nobody sees is allowed where decision 39 removed the others.
 *
 * The page exists only while it is needed. It opens on the Designer's first use
 * in a turn (`kangentic_browser_open_pane`, or a kit or Original capture with
 * no page open) and is closed from here at each end: the turn ending, the
 * Designer ending, the task leaving its column, the task's windows closing with
 * its work, its Stop script about to run, and the served build it shows
 * stopping. A page that closes itself (`window.close()`) is heard in
 * `ipc/handlers/browser.ts`, which drops its address here.
 *
 * Nothing on screen shows it, by the owner's decision: the task's Artifacts
 * button already says the Designer is working, and a page that closes with each turn
 * needs no close control.
 *
 * Closing loses what lived in the page: its in-memory state, `sessionStorage`
 * and viewport size. Cookies and `localStorage` stay, in the task's jar. The
 * address is remembered here, so the next turn's first use lands on the same
 * page and the Designer redoes only the clicks that led to its view.
 *
 * Every function here is synchronous and never throws: each is called from a
 * session event or a teardown path that has more to do after it.
 */

const designBrowserReporter = createChokepointReporter('design_browser');

/** The address each task's Designer page was on when it last closed. */
const lastUrls = new Map<string, string>();

/** Only a web address is worth going back to: a blank page or an error page is not. */
export function isWebUrl(url: string | null): url is string {
  if (!url || !URL.canParse(url)) return false;
  return /^https?:$/.test(new URL(url).protocol);
}

/** Where the task's Designer page is now, or null with none open. */
function liveDesignUrl(ownerKey: string): string | null {
  const open = browserPaneRegistry.list().find((surface) => surface.taskId === ownerKey && surface.alive);
  return open?.url ?? null;
}

/**
 * Close the task's Designer page, keeping its address for the next turn. A task
 * with no page open is left as it is. Returns how many pages it closed. `reason`
 * is what an agent still holding the page's handle is told.
 */
export function closeDesignBrowser(taskId: string, reason: PaneUnregisterReason = 'lane-destroyed'): number {
  const ownerKey = designAgentBrowserOwner(taskId);
  try {
    const url = liveDesignUrl(ownerKey);
    if (isWebUrl(url)) lastUrls.set(taskId, url);
    const closed = destroyLanesForTask(ownerKey, reason);
    clearBrowserPaneReason(ownerKey);
    if (closed > 0) console.log(`[design-browser] closed the Designer's page for task ${taskId.slice(0, 8)}`);
    return closed;
  } catch (error) {
    // report-warning: a hidden page that stayed open shows the user nothing, and the next end closes it.
    designBrowserReporter.report(error, { tags: { stage: 'close' }, level: 'warning' });
    return 0;
  }
}

/**
 * Close the task's Designer page and forget its address: the task left its
 * column, so the address may name a port that serves another build by the next
 * turn.
 */
export function forgetDesignBrowser(taskId: string): number {
  const closed = closeDesignBrowser(taskId);
  lastUrls.delete(taskId);
  return closed;
}

/** A URL's port, with the scheme's default filled in. */
function portOf(url: URL): string {
  if (url.port) return url.port;
  return url.protocol === 'https:' ? '443' : '80';
}

/**
 * Whether a page's address is on the server at `servedUrl`. `localhost` and
 * `127.0.0.1` name one server, so two loopback hosts match on the port alone.
 */
export function isOnServer(pageUrl: string | null, servedUrl: string): boolean {
  if (!isWebUrl(pageUrl) || !isWebUrl(servedUrl)) return false;
  const page = new URL(pageUrl);
  const served = new URL(servedUrl);
  if (page.origin === served.origin) return true;
  return isLoopbackHost(page.hostname) && isLoopbackHost(served.hostname) && portOf(page) === portOf(served);
}

/**
 * The task's served build stopped. A Designer page that showed it is dead, so
 * it closes, and an address on it is forgotten, since the next start may take
 * another port. A page on any other site is left alone: a serve command that
 * fails seconds into a turn must not take the page the Designer is reading.
 * Returns how many pages it closed.
 */
export function closeDesignBrowserOnServer(taskId: string, servedUrl: string): number {
  try {
    if (isOnServer(liveDesignUrl(designAgentBrowserOwner(taskId)), servedUrl)) return forgetDesignBrowser(taskId);
    if (isOnServer(rememberedDesignUrl(taskId), servedUrl)) lastUrls.delete(taskId);
    return 0;
  } catch (error) {
    // report-warning: a hidden page left on a stopped server shows the user nothing, and the turn's end closes it.
    designBrowserReporter.report(error, { tags: { stage: 'server_stopped' }, level: 'warning' });
    return 0;
  }
}

/** The address the task's Designer page was on when it last closed, or null. */
export function rememberedDesignUrl(taskId: string): string | null {
  return lastUrls.get(taskId) ?? null;
}

/** Test seam: forget every remembered address. */
export function resetDesignBrowserForTests(): void {
  lastUrls.clear();
}
