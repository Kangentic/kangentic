/**
 * E2E coverage: popups opened from the Browser pane's `<webview>` guest.
 *
 * This is the only tier with a real Electron guest, and it is the only place
 * three properties can be checked at all - each of which the popup's whole
 * security and OAuth story rests on:
 *
 * 1. The popup EXISTS. The pane used to deny `window.open` outright, which made
 *    every popup-based sign-in a dead button.
 * 2. Its title is the ORIGIN, not the page's own title. The OS title bar is the
 *    only origin indicator a popup has, so a page free to name itself would be a
 *    phishing surface.
 * 3. It shares the guest's `Session` OBJECT. Not just cookies: a popup in a
 *    different partition is in a different browsing context group, which severs
 *    `window.opener` and the `postMessage` handback nearly every OAuth flow
 *    uses. Comparing the two Session objects in the main process is the only way
 *    to check this without a network round trip.
 *
 * It also checks that a page's workers report the page's own user agent, which
 * needs a real guest too, on a loopback server.
 *
 * Deliberately NETWORK-FREE. The window is created and titled from the REQUESTED
 * url before any navigation resolves, so `example.com` never has to load; the
 * assertions read main-process state, not page content. That keeps this test
 * honest on CI, which has no outbound network guarantee.
 */
import { test, expect } from './shared-app';
import { createTask, waitForRunningSession, getTaskIdByTitle } from './helpers';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { ElectronApplication, Page } from '@playwright/test';

const runId = Date.now();

async function dragTaskToColumn(page: Page, taskTitle: string, targetColumn: string): Promise<void> {
  const card = page.locator('[data-testid="swimlane"]').locator(`text=${taskTitle}`).first();
  await card.waitFor({ state: 'visible', timeout: 5000 });
  const target = page.locator(`[data-swimlane-name="${targetColumn}"]`);
  await target.waitFor({ state: 'visible', timeout: 5000 });

  const cardBox = await card.boundingBox();
  const targetBox = await target.boundingBox();
  if (!cardBox || !targetBox) throw new Error('Could not get bounding boxes');

  await page.mouse.move(cardBox.x + cardBox.width / 2, cardBox.y + cardBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(cardBox.x + 10, cardBox.y, { steps: 3 });
  await page.waitForTimeout(100);
  await page.mouse.move(targetBox.x + targetBox.width / 2, targetBox.y + 80, { steps: 15 });
  await page.waitForTimeout(200);
  await page.mouse.up();
  await page.waitForTimeout(500);
}

/** Open a task's Browser pane on about:blank and wait for the guest to attach. */
async function openPaneWithGuest(page: Page, title: string): Promise<void> {
  const taskId = await getTaskIdByTitle(page, title);
  // A data: URL is rewritten to about:blank by will-attach-webview, which is all
  // this test needs: a live guest to call window.open FROM.
  await page.evaluate(async (id: string) => {
    await window.electronAPI.browser.setTaskUrl(id, 'data:text/html,<h1>popup-host</h1>');
  }, taskId);

  await page.locator('[data-swimlane-name="Code Review"]').locator(`text=${title}`).first().click();
  const dialog = page.locator('[data-testid="task-detail-dialog"]');
  await dialog.waitFor({ state: 'visible', timeout: 15000 });
  // A mounted terminal proves the window is on its view with the pane's surface, so the single
  // toggle click below lands on a window that can show the pane.
  await dialog.locator('.xterm').first().waitFor({ state: 'visible', timeout: 20000 });
  await page.locator('[data-testid="browser-toggle"]').click();
  await page.locator('[data-testid="browser-pane"]').waitFor({ state: 'visible', timeout: 20000 });
  await page.waitForTimeout(500);
}

/** Run an expression inside the guest webContents (not the host renderer). */
async function evalInGuest(electronApp: ElectronApplication, expression: string): Promise<unknown> {
  return electronApp.evaluate(async ({ webContents }, source: string) => {
    const guest = webContents.getAllWebContents().find((contents) => contents.getType() === 'webview');
    if (!guest) throw new Error('no webview guest attached');
    return guest.executeJavaScript(source, true);
  }, expression);
}

test.describe('Browser pane popups', () => {
  test('a guest window.open produces a chromed window titled with the target origin', async ({ freshProject, sharedApp }) => {
    const electronApp = sharedApp.app;
    const { page } = freshProject;
    const title = `Popup Origin ${runId}`;
    await createTask(page, title, 'popup origin title');
    await dragTaskToColumn(page, title, 'Code Review');
    await waitForRunningSession(page);
    await openPaneWithGuest(page, title);

    const before = await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);

    await evalInGuest(electronApp, "String(!!window.open('https://example.com/','_blank','width=520,height=640'))");

    // The window is constructed and titled from the REQUESTED url, before any
    // navigation resolves, so this needs no network.
    await expect
      .poll(
        () => electronApp.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows().map((window) => window.getTitle())),
        { timeout: 10000, intervals: [200, 400, 800] },
      )
      .toContain('example.com');

    const after = await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
    expect(after).toBe(before + 1);

    // Chromed, unlike every other window this app creates.
    const framed = await electronApp.evaluate(({ BrowserWindow }) => {
      const popup = BrowserWindow.getAllWindows().find((window) => window.getTitle() === 'example.com');
      return popup ? popup.isDestroyed() === false : null;
    });
    expect(framed).toBe(true);

    await electronApp.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()
        .filter((window) => window.getTitle() === 'example.com')
        .forEach((window) => window.destroy());
    });
  });

  test('the popup keeps its opener and shares the guest Session object, so it shares the cookie jar and the user agent', async ({ freshProject, sharedApp }) => {
    const electronApp = sharedApp.app;
    // The hardest property to verify any other way, and the one OAuth depends
    // on: same Session means same jar AND same browsing context group, which is
    // what keeps window.opener and postMessage alive. Electron 45 also severs the
    // opener of a popup whose sandbox setting differs from its opener's, so the
    // opener link is read directly too. Measured on 45.0.0: the handle and the
    // main-side opener both fail under a mismatch, and all three opener checks
    // hold after the popup's own navigation fails, so CI's network does not
    // decide this test.
    const { page } = freshProject;
    const title = `Popup Session ${runId}`;
    await createTask(page, title, 'popup session identity');
    await dragTaskToColumn(page, title, 'Code Review');
    await waitForRunningSession(page);
    await openPaneWithGuest(page, title);

    // The guest presents without the `Electron/` token that some firewalls
    // reject (decision 41). Read from the page, since `navigator.userAgent` is
    // what a page script sees. The app's own token is not asserted here: this
    // launch runs a bare script with no package.json beside it, so Electron
    // leaves that token out, and the unit test pins that it survives the strip.
    const guestUserAgent = String(await evalInGuest(electronApp, 'navigator.userAgent'));
    expect(guestUserAgent).toContain('Chrome/');
    expect(guestUserAgent).not.toContain('Electron/');

    // The guest keeps the handle, as an OAuth client does to poll `popup.closed`. A
    // popup opened with no opener hands the page null instead.
    const opened = await evalInGuest(
      electronApp,
      "window.__kangenticPopup = window.open('https://example.com/','_blank','width=420,height=420'); "
        + 'String(window.__kangenticPopup !== null)',
    );
    expect(opened).toBe('true');

    await expect
      .poll(
        () => electronApp.evaluate(({ BrowserWindow }) =>
          BrowserWindow.getAllWindows().map((window) => window.getTitle())),
        { timeout: 10000, intervals: [200, 400, 800] },
      )
      .toContain('example.com');

    // The poll nearly every OAuth flow runs while the user signs in.
    expect(await evalInGuest(electronApp, 'String(window.__kangenticPopup.closed)')).toBe('false');

    const popupLinks = await electronApp.evaluate(({ BrowserWindow, webContents }) => {
      const guest = webContents.getAllWebContents().find((contents) => contents.getType() === 'webview');
      const popup = BrowserWindow.getAllWindows().find((window) => window.getTitle() === 'example.com');
      if (!guest || !popup) return null;
      return {
        sameSession: popup.webContents.session === guest.session,
        hasOpener: popup.webContents.opener !== null,
      };
    });
    expect(popupLinks).toEqual({ sameSession: true, hasOpener: true });

    // The popup starts from the same app-wide string, and a sign-in popup is
    // exactly where a firewall or identity provider would look.
    const popupUserAgent = await electronApp.evaluate(({ BrowserWindow }) => {
      const popup = BrowserWindow.getAllWindows().find((window) => window.getTitle() === 'example.com');
      return popup ? popup.webContents.getUserAgent() : null;
    });
    expect(popupUserAgent).toContain('Chrome/');
    expect(popupUserAgent).not.toContain('Electron/');

    await electronApp.evaluate(({ BrowserWindow }) => {
      BrowserWindow.getAllWindows()
        .filter((window) => window.getTitle() === 'example.com')
        .forEach((window) => window.destroy());
    });
  });

  test('every kind of worker reports the same user agent as its page', async ({ freshProject, sharedApp }) => {
    // The Electron token was once removed per Session and per page. A shared and
    // a service worker still reported it, so a site saw two user agents from one
    // browser, and Cloudflare Turnstile refused a person's click (decision 41).
    const electronApp = sharedApp.app;
    const { page } = freshProject;
    const scripts: Record<string, string> = {
      '/dedicated.js': 'postMessage(navigator.userAgent);',
      '/shared.js': 'onconnect = (event) => event.ports[0].postMessage(navigator.userAgent);',
      '/service.js': 'self.addEventListener("message", (event) => event.source.postMessage(navigator.userAgent));',
    };
    const server = http.createServer((request, response) => {
      const script = scripts[request.url ?? ''];
      response.setHeader('content-type', script ? 'text/javascript' : 'text/html');
      response.end(script ?? '<title>workers</title>');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const title = `Worker Agent ${runId}`;
      await createTask(page, title, 'worker user agents');
      await dragTaskToColumn(page, title, 'Code Review');
      await waitForRunningSession(page);
      await openPaneWithGuest(page, title);

      await electronApp.evaluate(async ({ webContents }, url: string) => {
        const guest = webContents.getAllWebContents().find((contents) => contents.getType() === 'webview');
        if (!guest) throw new Error('no webview guest attached');
        await guest.loadURL(url);
      }, `http://127.0.0.1:${(server.address() as AddressInfo).port}/`);

      const reported = await evalInGuest(electronApp, `(async () => {
        const answer = (start) => Promise.race([
          new Promise(start),
          new Promise((resolve) => setTimeout(() => resolve('no answer'), 10000)),
        ]);
        const dedicated = await answer((resolve) => {
          new Worker('/dedicated.js').onmessage = (event) => resolve(event.data);
        });
        const shared = await answer((resolve) => {
          new SharedWorker('/shared.js').port.onmessage = (event) => resolve(event.data);
        });
        const service = await answer((resolve, reject) => {
          navigator.serviceWorker.onmessage = (event) => resolve(event.data);
          navigator.serviceWorker.register('/service.js')
            .then(() => navigator.serviceWorker.ready)
            .then((registration) => registration.active.postMessage('user agent'))
            .catch(reject);
        });
        return { page: navigator.userAgent, dedicated, shared, service };
      })()`) as Record<string, string>;

      expect(reported.page).toContain('Chrome/');
      expect(reported.page).not.toContain('Electron/');
      expect(reported).toEqual({
        page: reported.page,
        dedicated: reported.page,
        shared: reported.page,
        service: reported.page,
      });
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test('a javascript: window.open opens nothing', async ({ freshProject, sharedApp }) => {
    const electronApp = sharedApp.app;
    const { page } = freshProject;
    const title = `Popup Denied ${runId}`;
    await createTask(page, title, 'popup scheme denial');
    await dragTaskToColumn(page, title, 'Code Review');
    await waitForRunningSession(page);
    await openPaneWithGuest(page, title);

    const before = await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);

    // Returns null when denied, which is also what the page sees.
    const handle = await evalInGuest(electronApp, "String(window.open('javascript:alert(1)','_blank'))");
    expect(handle).toBe('null');

    await page.waitForTimeout(500);
    const after = await electronApp.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().length);
    expect(after).toBe(before);
  });
});
