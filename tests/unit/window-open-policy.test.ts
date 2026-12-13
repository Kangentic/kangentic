/**
 * Unit tests for the two window-open policies in
 * src/main/window-open-policy.ts.
 *
 * `createExternalWindowOpenHandler` is installed on non-webview WebContents (the
 * main window, and any pop-out window) in src/main/index.ts's
 * `web-contents-created` handler. It is the widest trust boundary added by
 * the terminal-links-open change: a renderer window.open() must never spawn
 * a bare, chrome-less BrowserWindow, an allowed URL must still reach the OS
 * default browser, and a disallowed URL must never reach openExternal.
 *
 * `createWebviewWindowOpenHandler` + `hardenWebviewPopupWindow` are the opposite
 * decision for the embedded Browser pane: a popup is ALLOWED, because denying it
 * made every popup-based sign-in a dead button. What makes that safe is asserted
 * below - a chromed window whose title is ours and reads the live origin, the
 * guest's hardening restated in full, and the guest's own cookie jar.
 *
 * Tier: Unit (vitest, no browser, no real Electron - openExternal is injected
 * and the window/session objects are structural fakes).
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import * as ts from 'typescript';
import {
  createExternalWindowOpenHandler,
  createWebviewWindowOpenHandler,
  hardenWebviewPopupWindow,
  popupBoundsFromFeatures,
  popupWindowTitleForUrl,
  MAX_LIVE_POPUPS_PER_PANE,
  type WebviewPopupPolicy,
} from '../../src/main/window-open-policy';
import {
  BROWSER_GUEST_RENDERER_NAME,
  rendererNameForReporting,
  resetRendererClassificationForTests,
} from '../../src/main/analytics/renderer-classification';

// Flushes the setImmediate the handler defers openExternal into.
function flushImmediate(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

describe('createExternalWindowOpenHandler', () => {
  it.each([
    ['http', 'http://localhost:3000'],
    ['https', 'https://kangentic.com/docs'],
    ['mailto', 'mailto:someone@example.com'],
  ])('always returns deny for an allowed %s URL (never spawns the popup)', (_label, url) => {
    const openExternal = vi.fn(() => Promise.resolve());
    const handler = createExternalWindowOpenHandler(openExternal);

    const result = handler({ url });

    expect(result).toEqual({ action: 'deny' });
  });

  it.each([
    ['javascript', 'javascript:alert(1)'],
    ['file', 'file:///etc/passwd'],
    ['a windows protocol handler', 'ms-msdt:/id PCWDiagnostic'],
    ['empty string', ''],
    ['an unparseable string', 'not a url'],
  ])('returns deny for a disallowed %s URL', (_label, url) => {
    const openExternal = vi.fn(() => Promise.resolve());
    const handler = createExternalWindowOpenHandler(openExternal);

    const result = handler({ url });

    expect(result).toEqual({ action: 'deny' });
  });

  it.each([
    ['http', 'http://localhost:3000'],
    ['https', 'https://kangentic.com/docs'],
    ['mailto', 'mailto:someone@example.com'],
  ])('routes an allowed %s URL out to openExternal, deferred past the synchronous return', async (_label, url) => {
    const openExternal = vi.fn(() => Promise.resolve());
    const handler = createExternalWindowOpenHandler(openExternal);

    handler({ url });

    // Must not have been called synchronously - the callback has to return
    // its deny verdict before ShellExecute runs.
    expect(openExternal).not.toHaveBeenCalled();

    await flushImmediate();

    expect(openExternal).toHaveBeenCalledWith(url);
  });

  it.each([
    ['javascript', 'javascript:alert(1)'],
    ['file', 'file:///etc/passwd'],
    ['a windows protocol handler', 'ms-msdt:/id PCWDiagnostic'],
    ['empty string', ''],
    ['an unparseable string', 'not a url'],
  ])('never calls openExternal for a disallowed %s URL', async (_label, url) => {
    const openExternal = vi.fn(() => Promise.resolve());
    const handler = createExternalWindowOpenHandler(openExternal);

    handler({ url });
    await flushImmediate();

    expect(openExternal).not.toHaveBeenCalled();
  });

  it('warns with the [WINDOW_OPEN] prefix and does not throw when openExternal rejects', async () => {
    const rejection = new Error('no registered handler');
    const openExternal = vi.fn(() => Promise.reject(rejection));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const handler = createExternalWindowOpenHandler(openExternal);

    handler({ url: 'mailto:someone@example.com' });
    await flushImmediate();
    // Let the rejected promise's .catch handler run.
    await flushImmediate();

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('[WINDOW_OPEN] shell.openExternal failed for mailto:someone@example.com'),
      rejection,
    );

    warnSpy.mockRestore();
  });

  it('warns with the [WINDOW_OPEN] prefix for a denied URL', () => {
    const openExternal = vi.fn(() => Promise.resolve());
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const handler = createExternalWindowOpenHandler(openExternal);

    handler({ url: 'file:///etc/passwd' });

    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('[WINDOW_OPEN] Denied window.open for disallowed URL: file:///etc/passwd'),
    );

    warnSpy.mockRestore();
  });
});

// ---------------------------------------------------------------------------
// The embedded Browser pane's popup policy
// ---------------------------------------------------------------------------

const GUEST_SESSION = { id: 'guest-session' } as unknown as Electron.Session;

function fakeParentWindow(bounds = { x: 100, y: 50, width: 1400, height: 900 }) {
  return {
    isDestroyed: () => false,
    getBounds: () => bounds,
  } as unknown as Electron.BrowserWindow;
}

function popupPolicy(overrides: Partial<WebviewPopupPolicy> = {}): WebviewPopupPolicy {
  return {
    guestSession: GUEST_SESSION,
    resolveParentWindow: () => fakeParentWindow(),
    hasPopupBudget: () => true,
    isAgentDriving: () => false,
    onPopupGranted: vi.fn(),
    onPopupOpened: vi.fn(),
    showSignInRefusalPrompt: vi.fn(),
    ...overrides,
  };
}

function openDetails(overrides: Partial<Electron.HandlerDetails> = {}): Electron.HandlerDetails {
  return {
    url: 'https://accounts.google.com/o/oauth2/v2/auth',
    frameName: '',
    features: '',
    disposition: 'new-window',
    referrer: { url: '', policy: 'default' },
    postBody: undefined,
  } as Electron.HandlerDetails;
}

describe('createWebviewWindowOpenHandler - allow and deny', () => {
  it.each([
    ['https', 'https://accounts.google.com/o/oauth2/v2/auth'],
    ['http', 'http://localhost:5173/login'],
  ])('allows an %s popup', (_label, url) => {
    const result = createWebviewWindowOpenHandler(popupPolicy())({ ...openDetails(), url });
    expect(result.action).toBe('allow');
  });

  it.each([
    ['javascript', 'javascript:alert(1)'],
    ['file', 'file:///etc/passwd'],
    ['data', 'data:text/html,<h1>hi</h1>'],
    ['chrome', 'chrome://settings'],
    ['empty string', ''],
    ['an unparseable string', 'not a url'],
  ])('denies a %s popup', (_label, url) => {
    const result = createWebviewWindowOpenHandler(popupPolicy())({ ...openDetails(), url });
    expect(result).toEqual({ action: 'deny' });
  });

  it('denies mailto:, UNLIKE the app window\'s handler', () => {
    // The load-bearing divergence between the two policies in this module. Guest
    // pages are agent-navigable and shell.openExternal is ShellExecute on
    // Windows; the guest's own will-navigate already refuses non-http(s), so
    // this is parity with the pane rather than a new restriction.
    const external = createExternalWindowOpenHandler(vi.fn(() => Promise.resolve()));
    expect(external({ url: 'mailto:someone@example.com' })).toEqual({ action: 'deny' });

    const webview = createWebviewWindowOpenHandler(popupPolicy())({
      ...openDetails(),
      url: 'mailto:someone@example.com',
    });
    expect(webview).toEqual({ action: 'deny' });
    // And crucially: it did not route out to the OS either. The webview handler
    // has no openExternal path at all, which is the whole point.
  });

  it('warns with the [WINDOW_OPEN] prefix naming the denied URL', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    createWebviewWindowOpenHandler(popupPolicy())({ ...openDetails(), url: 'file:///etc/passwd' });
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('[WINDOW_OPEN] Denied webview popup for disallowed URL: file:///etc/passwd'),
    );
    warnSpy.mockRestore();
  });

  it.each(['default', 'foreground-tab', 'background-tab', 'new-window', 'other'] as const)(
    'allows an https popup for the %s disposition',
    (disposition) => {
      // target=_blank arrives as foreground-tab and window.open with features as
      // new-window. OAuth providers use both, so any branch on disposition would
      // break sign-in for whichever ones omit features. One behavior for all.
      const result = createWebviewWindowOpenHandler(popupPolicy())({ ...openDetails(), disposition });
      expect(result.action).toBe('allow');
    },
  );

  it('denies the background tab an agent\'s middle-click asks for, and counts no popup', () => {
    // A middle-click on a link is the one way a guest asks for a background tab.
    // During a drive that click is the agent's, and the window it would open is
    // a window on the user's screen they did not ask for.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const policy = popupPolicy({ isAgentDriving: () => true });
    const result = createWebviewWindowOpenHandler(policy)({ ...openDetails(), disposition: 'background-tab' });
    expect(result).toEqual({ action: 'deny' });
    expect(policy.onPopupGranted).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('[WINDOW_OPEN] Denied webview background tab during an agent drive'));
    warnSpy.mockRestore();
  });

  it('allows the background tab the user\'s own middle-click asks for when no agent drives', () => {
    const policy = popupPolicy({ isAgentDriving: () => false });
    const result = createWebviewWindowOpenHandler(policy)({ ...openDetails(), disposition: 'background-tab' });
    expect(result.action).toBe('allow');
    expect(policy.onPopupGranted).toHaveBeenCalledOnce();
  });

  it.each(['default', 'foreground-tab', 'new-window', 'other'] as const)(
    'still allows a %s popup while an agent drives',
    (disposition) => {
      // A sign-in popup the page opens during a drive is the page's, not a tab
      // the agent's click asked for, so only background-tab is refused.
      const result = createWebviewWindowOpenHandler(popupPolicy({ isAgentDriving: () => true }))({ ...openDetails(), disposition });
      expect(result.action).toBe('allow');
    },
  );

  it('denies and warns once the pane is out of popup budget', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const result = createWebviewWindowOpenHandler(popupPolicy({ hasPopupBudget: () => false }))(openDetails());
    expect(result).toEqual({ action: 'deny' });
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('live popup limit'));
    warnSpy.mockRestore();
  });

  it('caps live popups at a small number', () => {
    expect(MAX_LIVE_POPUPS_PER_PANE).toBeGreaterThan(0);
    expect(MAX_LIVE_POPUPS_PER_PANE).toBeLessThanOrEqual(8);
  });

  it('consumes the budget SYNCHRONOUSLY with the allow, not when the window appears', () => {
    // The cap is otherwise bypassable: `did-create-window` fires after this
    // handler has already answered, so a page calling window.open several times
    // in a row would see a zero count on every call and blow straight past it.
    const policy = popupPolicy();
    const handler = createWebviewWindowOpenHandler(policy);

    handler(openDetails());
    handler(openDetails());

    expect(policy.onPopupGranted).toHaveBeenCalledTimes(2);
    // And nothing has been created yet, which is exactly the window in which a
    // materialized-count check would still read zero.
    expect(policy.onPopupOpened).not.toHaveBeenCalled();
  });

  it('does not consume the budget for a denied popup', () => {
    const policy = popupPolicy();
    createWebviewWindowOpenHandler(policy)({ ...openDetails(), url: 'file:///etc/passwd' });
    expect(policy.onPopupGranted).not.toHaveBeenCalled();
  });
});

describe('createWebviewWindowOpenHandler - the popup\'s window options', () => {
  function optionsFor(overrides: Partial<Electron.HandlerDetails> = {}, policy = popupPolicy()) {
    const result = createWebviewWindowOpenHandler(policy)({ ...openDetails(), ...overrides });
    if (result.action !== 'allow') throw new Error('expected the popup to be allowed');
    return result.overrideBrowserWindowOptions ?? {};
  }

  it('gives the popup the guest Session OBJECT and never a partition string', () => {
    // Not only about cookies: a popup in a different partition is in a different
    // browsing context group, which severs window.opener, postMessage, and the
    // popup.closed poll nearly every OAuth flow hands its result back through.
    const webPreferences = optionsFor().webPreferences ?? {};
    expect(webPreferences.session).toBe(GUEST_SESSION);
    expect('partition' in webPreferences).toBe(false);
  });

  it('restates the guest hardening in full and adds webviewTag: false', () => {
    // A child window inherits NONE of its opener's webPreferences on Electron
    // 30+, so anything omitted silently reverts to the framework default.
    const webPreferences = optionsFor().webPreferences ?? {};
    expect(webPreferences).toMatchObject({
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true,
      webSecurity: true,
      webviewTag: false,
    });
  });

  // The guest preload silences a passkey autofill request in every frame, so a popup's iframes
  // need it as the pane's do (decision 51). It must also MATCH the opener's, which
  // will-attach-webview sets: a popup whose webPreferences differ loses its opener.
  it('runs the guest preload in the popup\'s iframes, as the guest does', () => {
    expect(optionsFor().webPreferences?.nodeIntegrationInSubFrames).toBe(true);
  });

  it('runs the popup in the isolated zoom mode, as the guest does', () => {
    // In the default mode a zoom is stored per origin in the shared Session, so
    // zooming one popup would carry into the next popup on that origin.
    expect(optionsFor().webPreferences?.zoomMode).toBe('isolated');
  });

  it('sets no preload at all, absent rather than undefined', () => {
    expect('preload' in (optionsFor().webPreferences ?? {})).toBe(false);
  });

  it('opens chromed and titled with the target origin', () => {
    // The OS title bar is the popup's only origin indicator, so it is framed
    // (unlike every other window this app creates) and labelled before the first
    // byte loads.
    const options = optionsFor();
    expect(options.frame).toBe(true);
    expect(options.title).toBe('accounts.google.com');
  });

  it('does not let the popup outlive its opener', () => {
    // Sibling of overrideBrowserWindowOptions on the response, not inside it.
    const result = createWebviewWindowOpenHandler(popupPolicy())(openDetails());
    expect(result).toMatchObject({ action: 'allow', outlivesOpener: false });
  });

  it('parents the popup to the host window, non-modal', () => {
    const options = optionsFor();
    expect(options.parent).toBeDefined();
    expect(options.modal).toBe(false);
  });

  it('omits parent and position when the host window cannot be resolved', () => {
    // A popped-out pane whose window has gone: this must not throw, and must not
    // pass `parent: undefined` (which Electron treats differently from absent).
    const options = optionsFor({}, popupPolicy({ resolveParentWindow: () => null }));
    expect('parent' in options).toBe(false);
    expect(options.x).toBeUndefined();
    expect(options.y).toBeUndefined();
    expect(options.width).toBeGreaterThan(0);
  });
});

describe('popupWindowTitleForUrl', () => {
  it('shows the bare host for https', () => {
    expect(popupWindowTitleForUrl('https://accounts.google.com/o/oauth2/v2/auth')).toBe('accounts.google.com');
  });

  it('keeps a non-default port in the host', () => {
    expect(popupWindowTitleForUrl('https://auth.example.com:8443/login')).toBe('auth.example.com:8443');
  });

  it('marks a non-loopback http origin as not secure, path-free', () => {
    // A sign-in form served over http is exactly the case a bare hostname would
    // flatter. Private LAN ranges are the phishing case the label is for, so
    // they keep it.
    expect(popupWindowTitleForUrl('http://192.168.1.5:3000/x')).toBe('Not secure - 192.168.1.5:3000');
    expect(popupWindowTitleForUrl('http://example.com/login')).toBe('Not secure - example.com');
  });

  it('never names a non-loopback path, which could read as a second host', () => {
    expect(popupWindowTitleForUrl('http://192.168.1.5:3000/accounts.google.com')).toBe('Not secure - 192.168.1.5:3000');
    expect(popupWindowTitleForUrl('https://phish.example/accounts.google.com')).toBe('phish.example');
  });

  it.each([
    ['localhost', 'http://localhost:5173/login', 'localhost:5173 - login'],
    ['127.0.0.1', 'http://127.0.0.1:8765/poster.png', '127.0.0.1:8765 - poster.png'],
    ['the rest of 127/8', 'http://127.0.0.2:3000/', '127.0.0.2:3000'],
    ['IPv6 loopback', 'http://[::1]:3000/', '[::1]:3000'],
    ['a *.localhost subdomain', 'http://app.localhost:5173/x', 'app.localhost:5173 - x'],
    ['https loopback', 'https://localhost:8443/a.png', 'localhost:8443 - a.png'],
    ['a numeric form the URL parser normalizes', 'http://2130706433:8000/', '127.0.0.1:8000'],
  ])('drops "Not secure" on %s and names the last path segment', (_label, url, expected) => {
    // Chrome treats loopback as potentially trustworthy (W3C Secure Contexts),
    // and the pane exists to view dev servers.
    expect(popupWindowTitleForUrl(url)).toBe(expected);
  });

  it.each([
    ['a host that only starts with localhost', 'http://localhost.evil.com/'],
    ['a host that only starts with 127.0.0.1', 'http://127.0.0.1.nip.io/'],
    ['0.0.0.0, which is not potentially trustworthy', 'http://0.0.0.0:3000/'],
  ])('still marks %s as not secure', (_label, url) => {
    expect(popupWindowTitleForUrl(url)).toMatch(/^Not secure - /);
  });

  it('ignores a trailing slash, the query and the hash', () => {
    expect(popupWindowTitleForUrl('http://localhost:5173/images/')).toBe('localhost:5173 - images');
    expect(popupWindowTitleForUrl('http://localhost:5173/a.png?size=large#top')).toBe('localhost:5173 - a.png');
  });

  it('decodes the segment, and keeps the raw one when the escape is malformed', () => {
    expect(popupWindowTitleForUrl('http://localhost:5173/img/my%20poster.png')).toBe('localhost:5173 - my poster.png');
    expect(popupWindowTitleForUrl('http://localhost:5173/bad%E0%A4%A')).toBe('localhost:5173 - bad%E0%A4%A');
  });

  it('strips control, bidi and line separator characters and tidies whitespace in the segment', () => {
    // U+202E would otherwise reorder how the title reads.
    expect(popupWindowTitleForUrl('http://localhost:5173/abc%E2%80%AEgnp.exe')).toBe('localhost:5173 - abcgnp.exe');
    expect(popupWindowTitleForUrl('http://localhost:5173/%00%09')).toBe('localhost:5173');
    // U+2028 is a line separator and is stripped.
    expect(popupWindowTitleForUrl('http://localhost:5173/a%E2%80%A8b.png')).toBe('localhost:5173 - ab.png');
    // A run of spaces collapses to one.
    expect(popupWindowTitleForUrl('http://localhost:5173/my%20%20%20poster.png')).toBe('localhost:5173 - my poster.png');
    // A whitespace-only segment trims to nothing, so there is no suffix.
    expect(popupWindowTitleForUrl('http://localhost:5173/%20')).toBe('localhost:5173');
  });

  it('caps a long segment and keeps the origin first', () => {
    const title = popupWindowTitleForUrl(`http://localhost:5173/${'a'.repeat(200)}`);
    expect(title.startsWith('localhost:5173 - ')).toBe(true);
    expect(title.length).toBeLessThan(120);
    expect(title.endsWith('...')).toBe(true);
  });

  it('never splits an emoji when it caps the segment', () => {
    // 79 ASCII characters put the 80-character cut in the middle of a
    // surrogate pair if it counts UTF-16 units.
    const title = popupWindowTitleForUrl(`http://localhost:5173/${'a'.repeat(79)}${encodeURIComponent('🎉🎉')}`);
    expect(title).toBe(`localhost:5173 - ${'a'.repeat(79)}🎉...`);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(title)).toBe(false);
  });

  it.each([
    ['an unparseable string', 'not a url'],
    ['an empty string', ''],
    ['a non-web scheme', 'file:///etc/passwd'],
    ['a non-web scheme on a loopback host', 'ftp://localhost/x'],
  ])('falls back to a neutral label for %s', (_label, url) => {
    expect(popupWindowTitleForUrl(url)).toBe('Unknown site');
  });
});

describe('popupBoundsFromFeatures', () => {
  const parent = { x: 100, y: 50, width: 1400, height: 900 };

  it('honors width and height from the features string', () => {
    expect(popupBoundsFromFeatures('width=600,height=700', parent)).toMatchObject({ width: 600, height: 700 });
  });

  it('falls back to a default OAuth popup size when features carry none', () => {
    const bounds = popupBoundsFromFeatures('', parent);
    expect(bounds.width).toBeGreaterThan(0);
    expect(bounds.height).toBeGreaterThan(0);
  });

  it('clamps an absurd requested size into range', () => {
    const huge = popupBoundsFromFeatures('width=99999,height=99999', parent);
    expect(huge.width).toBeLessThanOrEqual(1400);
    expect(huge.height).toBeLessThanOrEqual(1000);

    const tiny = popupBoundsFromFeatures('width=1,height=1', parent);
    expect(tiny.width).toBeGreaterThanOrEqual(360);
    expect(tiny.height).toBeGreaterThanOrEqual(400);
  });

  it('centers on the host window', () => {
    const bounds = popupBoundsFromFeatures('width=600,height=700', parent);
    expect(bounds.x).toBe(100 + Math.round((1400 - 600) / 2));
    expect(bounds.y).toBe(50 + Math.round((900 - 700) / 2));
  });

  it('never positions above or left of the host window', () => {
    // A popup larger than its parent would otherwise land partly offscreen,
    // where the title bar - the origin indicator - can be the clipped part.
    const bounds = popupBoundsFromFeatures('width=1400,height=1000', { x: 100, y: 50, width: 500, height: 400 });
    expect(bounds.x).toBeGreaterThanOrEqual(100);
    expect(bounds.y).toBeGreaterThanOrEqual(50);
  });

  it('IGNORES a page-supplied left and top', () => {
    // A page choosing its own screen position is a phishing affordance.
    const bounds = popupBoundsFromFeatures('width=600,height=700,left=0,top=0', parent);
    expect(bounds.x).not.toBe(0);
    expect(bounds.y).not.toBe(0);
  });

  it('omits position entirely with no parent bounds', () => {
    const bounds = popupBoundsFromFeatures('width=600,height=700', null);
    expect(bounds.x).toBeUndefined();
    expect(bounds.y).toBeUndefined();
  });
});

/**
 * A structural stand-in for a popup BrowserWindow that records its listeners.
 *
 * Listeners are stored as ARRAYS per event, not one handler per event. The source
 * legitimately registers two separate `did-navigate` listeners (the origin-title
 * re-assert and the sign-in-refusal check), so a last-write-wins fake silently
 * drops one of them and the test for it passes or fails on registration order
 * rather than on behavior.
 *
 * Each fake gets its OWN webContents id from one file-wide counter. Hardening a
 * popup marks its id in renderer-classification.ts, a module-level Set that is
 * never pruned, and most tests here harden a popup without clearing it, so a
 * reused id would leak one test's mark into the next.
 */
let nextFakeWebContentsId = 1000;

function fakePopupWindow() {
  const contentsId = nextFakeWebContentsId++;
  const windowListeners: Record<string, ((...args: never[]) => void)[]> = {};
  const contentsListeners: Record<string, ((...args: never[]) => void)[]> = {};
  const record = (
    store: Record<string, ((...args: never[]) => void)[]>,
    event: string,
    handler: (...args: never[]) => void,
  ) => {
    (store[event] ??= []).push(handler);
  };
  let currentUrl = '';
  let zoomFactor = 1.0;
  const setTitle = vi.fn();
  const setWindowOpenHandler = vi.fn();
  const reload = vi.fn();
  return {
    contentsId,
    setTitle,
    setWindowOpenHandler,
    reload,
    zoomFactor: () => zoomFactor,
    navigateTo(url: string) { currentUrl = url; },
    /** Fire EVERY listener registered for the event, as Electron would. */
    emitWindow(event: string, ...args: unknown[]) {
      for (const handler of windowListeners[event] ?? []) handler(...(args as never[]));
    },
    emitContents(event: string, ...args: unknown[]) {
      for (const handler of contentsListeners[event] ?? []) handler(...(args as never[]));
    },
    contentsListenerCount(event: string) {
      return (contentsListeners[event] ?? []).length;
    },
    asWindow: {
      isDestroyed: () => false,
      setTitle,
      on: (event: string, handler: (...args: never[]) => void) => record(windowListeners, event, handler),
      webContents: {
        id: contentsId,
        getURL: () => currentUrl,
        getZoomFactor: () => zoomFactor,
        setZoomFactor: (factor: number) => { zoomFactor = factor; },
        reload,
        setWindowOpenHandler,
        on: (event: string, handler: (...args: never[]) => void) => record(contentsListeners, event, handler),
      },
    } as unknown as Electron.BrowserWindow,
  };
}

describe('hardenWebviewPopupWindow', () => {
  const OPENED_URL = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=abc';

  it('does NOT overwrite the constructor title before the first navigation', () => {
    // getURL() is '' at hardening time, so a synchronous re-assert here would
    // replace the good constructor title with 'Unknown site' until the first
    // navigation commits.
    const popup = fakePopupWindow();
    hardenWebviewPopupWindow(popup.asWindow, OPENED_URL, popupPolicy());
    expect(popup.setTitle).not.toHaveBeenCalled();
  });

  it('stops the page setting the OS window title and re-asserts the origin', () => {
    const popup = fakePopupWindow();
    hardenWebviewPopupWindow(popup.asWindow, OPENED_URL, popupPolicy());
    popup.navigateTo('https://accounts.google.com/signin/v2/identifier');

    const preventDefault = vi.fn();
    popup.emitWindow('page-title-updated', { preventDefault });

    expect(preventDefault).toHaveBeenCalled();
    expect(popup.setTitle).toHaveBeenCalledWith('accounts.google.com');
  });

  it.each(['did-navigate', 'did-navigate-in-page'])('re-asserts the origin title on %s', (event) => {
    const popup = fakePopupWindow();
    hardenWebviewPopupWindow(popup.asWindow, OPENED_URL, popupPolicy());
    popup.navigateTo('https://login.microsoftonline.com/common/oauth2/authorize');

    popup.emitContents(event);

    expect(popup.setTitle).toHaveBeenCalledWith('login.microsoftonline.com');
  });

  it('keeps the origin title and the refusal check as SEPARATE did-navigate listeners', () => {
    // Both are registered on the same event. Pinned because a fake (or a future
    // refactor) that collapses them to one silently drops whichever came first,
    // and the symptom is a popup titled 'Unknown site' or a prompt that never
    // fires - neither of which any other assertion here would catch.
    const popup = fakePopupWindow();
    hardenWebviewPopupWindow(popup.asWindow, OPENED_URL, popupPolicy());
    expect(popup.contentsListenerCount('did-navigate')).toBe(2);
  });

  it('blocks a popup navigation to a non-http(s) scheme and warns', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const popup = fakePopupWindow();
    hardenWebviewPopupWindow(popup.asWindow, OPENED_URL, popupPolicy());

    // Shaped as Electron 44 emits it: the URL rides on the event's details, and the
    // positional argument (deprecated) is still passed alongside.
    const preventDefault = vi.fn();
    const blockedUrl = 'file:///etc/passwd';
    popup.emitContents('will-navigate', { preventDefault, url: blockedUrl }, blockedUrl);

    expect(preventDefault).toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('Blocked popup navigation'));
    warnSpy.mockRestore();
  });

  it('lets an https popup navigation through untouched', () => {
    const popup = fakePopupWindow();
    hardenWebviewPopupWindow(popup.asWindow, OPENED_URL, popupPolicy());

    const preventDefault = vi.fn();
    const signInUrl = 'https://accounts.google.com/signin';
    popup.emitContents('will-navigate', { preventDefault, url: signInUrl }, signInUrl);

    expect(preventDefault).not.toHaveBeenCalled();
  });

  it('reads the URL from the event details, not the deprecated positional argument', () => {
    const popup = fakePopupWindow();
    hardenWebviewPopupWindow(popup.asWindow, OPENED_URL, popupPolicy());

    const preventDefault = vi.fn();
    popup.emitContents('will-navigate', { preventDefault, url: 'file:///etc/passwd' }, 'https://example.com/');

    expect(preventDefault).toHaveBeenCalled();
  });

  it('replaces the app-window open handler with the webview allow handler', () => {
    // web-contents-created has already given the popup the external policy by
    // the time this runs; setWindowOpenHandler is a setter, so this wins. Without
    // it a chained identity-provider hop is ejected to the system browser, where
    // the cookies are different, and the flow silently breaks.
    const popup = fakePopupWindow();
    hardenWebviewPopupWindow(popup.asWindow, OPENED_URL, popupPolicy());

    expect(popup.setWindowOpenHandler).toHaveBeenCalledTimes(1);
    const installed = popup.setWindowOpenHandler.mock.calls[0][0] as (details: Electron.HandlerDetails) => Electron.WindowOpenHandlerResponse;
    expect(installed(openDetails()).action).toBe('allow');
  });

  it('hardens a NESTED popup with the same policy', () => {
    const policy = popupPolicy();
    const parentPopup = fakePopupWindow();
    hardenWebviewPopupWindow(parentPopup.asWindow, OPENED_URL, policy);

    const childPopup = fakePopupWindow();
    parentPopup.emitContents('did-create-window', childPopup.asWindow, { url: 'https://idp.example.com/authorize' });

    expect(childPopup.setWindowOpenHandler).toHaveBeenCalledTimes(1);
    expect(policy.onPopupOpened).toHaveBeenCalledTimes(2);
  });

  it('reports every popup it hardens to onPopupOpened exactly once', () => {
    const policy = popupPolicy();
    const popup = fakePopupWindow();
    hardenWebviewPopupWindow(popup.asWindow, OPENED_URL, policy);
    expect(policy.onPopupOpened).toHaveBeenCalledTimes(1);
    expect(policy.onPopupOpened).toHaveBeenCalledWith(popup.asWindow);
  });

  it('does nothing to a destroyed window', () => {
    const policy = popupPolicy();
    const destroyed = { isDestroyed: () => true } as unknown as Electron.BrowserWindow;
    expect(() => hardenWebviewPopupWindow(destroyed, OPENED_URL, policy)).not.toThrow();
    expect(policy.onPopupOpened).not.toHaveBeenCalled();
  });

  it('prompts ONCE when the popup lands on a provider refusal page', () => {
    const policy = popupPolicy();
    const popup = fakePopupWindow();
    hardenWebviewPopupWindow(popup.asWindow, OPENED_URL, policy);

    popup.navigateTo('https://accounts.google.com/signin/oauth/error/v2?authError=xyz');
    popup.emitContents('did-navigate');
    popup.emitContents('did-navigate');

    expect(policy.showSignInRefusalPrompt).toHaveBeenCalledTimes(1);
    expect(policy.showSignInRefusalPrompt).toHaveBeenCalledWith(
      popup.asWindow,
      { provider: 'Google', signInUrl: OPENED_URL },
    );
  });

  it('does not prompt on an ordinary navigation', () => {
    const policy = popupPolicy();
    const popup = fakePopupWindow();
    hardenWebviewPopupWindow(popup.asWindow, OPENED_URL, policy);

    popup.navigateTo('https://accounts.google.com/signin/v2/identifier');
    popup.emitContents('did-navigate');

    expect(policy.showSignInRefusalPrompt).not.toHaveBeenCalled();
  });
});

/**
 * A popup's webContents is a plain 'window', so none of the guest's zoom or
 * reload handling in src/main/index.ts reaches it, and it has no BrowserPane
 * renderer for keys. Electron only REQUESTS a zoom on Ctrl+wheel; these pin that
 * the popup applies it, and that its own keys work.
 */
describe('hardenWebviewPopupWindow - zoom and reload', () => {
  const OPENED_URL = 'http://127.0.0.1:8765/poster.png';

  function keyDown(key: string, modifiers: Partial<Electron.Input> = {}): Electron.Input {
    return {
      type: 'keyDown',
      key,
      code: '',
      isAutoRepeat: false,
      isComposing: false,
      shift: false,
      control: false,
      alt: false,
      meta: false,
      location: 0,
      modifiers: [],
      ...modifiers,
    } as Electron.Input;
  }

  function hardenedPopup() {
    const popup = fakePopupWindow();
    hardenWebviewPopupWindow(popup.asWindow, OPENED_URL, popupPolicy());
    return popup;
  }

  it('applies a Ctrl+wheel zoom request, one wheel step at a time', () => {
    const popup = hardenedPopup();
    popup.emitContents('zoom-changed', {}, 'in');
    expect(popup.zoomFactor()).toBeCloseTo(1.1);
    popup.emitContents('zoom-changed', {}, 'out');
    expect(popup.zoomFactor()).toBeCloseTo(1.0);
  });

  it.each([
    ['Ctrl+=', keyDown('=', { control: true }), 1.1],
    ['Ctrl+Shift+= (+)', keyDown('+', { control: true, shift: true }), 1.1],
    ['Cmd+=', keyDown('=', { meta: true }), 1.1],
    ['Ctrl+-', keyDown('-', { control: true }), 0.9],
  ])('steps the zoom on %s and keeps the key from the page', (_label, input, expected) => {
    const popup = hardenedPopup();
    const preventDefault = vi.fn();
    popup.emitContents('before-input-event', { preventDefault }, input);
    expect(popup.zoomFactor()).toBe(expected);
    expect(preventDefault).toHaveBeenCalled();
  });

  it('resets the zoom to 100% on Ctrl+0', () => {
    const popup = hardenedPopup();
    popup.emitContents('zoom-changed', {}, 'in');
    popup.emitContents('zoom-changed', {}, 'in');
    popup.emitContents('before-input-event', { preventDefault: vi.fn() }, keyDown('0', { control: true }));
    expect(popup.zoomFactor()).toBe(1.0);
  });

  it.each([
    ['F5', keyDown('F5')],
    ['Ctrl+R', keyDown('r', { control: true })],
    ['Ctrl+Shift+R', keyDown('R', { control: true, shift: true })],
    ['Cmd+R', keyDown('r', { meta: true })],
  ])('reloads on %s', (_label, input) => {
    const popup = hardenedPopup();
    const preventDefault = vi.fn();
    popup.emitContents('before-input-event', { preventDefault }, input);
    expect(popup.reload).toHaveBeenCalledTimes(1);
    expect(preventDefault).toHaveBeenCalled();
  });

  it.each([
    ['a plain =', keyDown('=')],
    ['a keyUp of Ctrl+=', { ...keyDown('=', { control: true }), type: 'keyUp' } as Electron.Input],
    ['Ctrl+Alt+0 (AltGr)', keyDown('0', { control: true, alt: true })],
    ['Ctrl+= mid-composition', keyDown('=', { control: true, isComposing: true })],
  ])('leaves %s to the page', (_label, input) => {
    const popup = hardenedPopup();
    const preventDefault = vi.fn();
    popup.emitContents('before-input-event', { preventDefault }, input);
    expect(popup.zoomFactor()).toBe(1.0);
    expect(popup.reload).not.toHaveBeenCalled();
    expect(preventDefault).not.toHaveBeenCalled();
  });

  it('gives a NESTED popup the same zoom and keys', () => {
    const parentPopup = hardenedPopup();
    const childPopup = fakePopupWindow();
    parentPopup.emitContents('did-create-window', childPopup.asWindow, { url: 'http://127.0.0.1:8765/large.png' });

    childPopup.emitContents('zoom-changed', {}, 'in');
    childPopup.emitContents('before-input-event', { preventDefault: vi.fn() }, keyDown('=', { control: true }));

    expect(childPopup.zoomFactor()).toBe(1.25);
    expect(parentPopup.zoomFactor()).toBe(1.0);
  });
});

/**
 * A popup is a plain 'window' to Electron, so crash reporting cannot tell it from
 * Kangentic's own UI by type. `hardenWebviewPopupWindow` marks its webContents id
 * in renderer-classification.ts, so a popup's crash is reduced like the pane page
 * that opened it (no URL, stack or minidump).
 *
 * The mark must outlive the popup. The Sentry SDK names a crashed renderer LATE,
 * after its minidump loader has polled up to 5 s for the dump to settle. A popup
 * the user closes inside that window is a destroyed WebContents whose `getType()`
 * throws and which no live registry holds, so only a mark that is never removed
 * still names it.
 */
describe('hardenWebviewPopupWindow - crash classification', () => {
  const OPENED_URL = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=abc';

  afterEach(() => {
    resetRendererClassificationForTests();
  });

  type FakePopup = ReturnType<typeof fakePopupWindow>;

  /** What the SDK hands getRendererName for a live popup: a plain 'window'. */
  function liveContentsOf(popup: FakePopup) {
    return { id: popup.contentsId, getType: (): string => 'window' };
  }

  /** The same popup once closed: Electron throws on getType() for a destroyed WebContents. */
  function destroyedContentsOf(popup: FakePopup) {
    return {
      id: popup.contentsId,
      getType: (): string => {
        throw new Error('Object has been destroyed');
      },
    };
  }

  it('names a popup a Browser pane page once it is hardened, and not before', () => {
    const popup = fakePopupWindow();
    expect(
      rendererNameForReporting(liveContentsOf(popup)),
      'a popup that was never hardened is a plain window and must not be named',
    ).toBeUndefined();

    hardenWebviewPopupWindow(popup.asWindow, OPENED_URL, popupPolicy());

    expect(
      rendererNameForReporting(liveContentsOf(popup)),
      "a hardened popup holds the user's page, so its crash must be reduced like the pane that opened it",
    ).toBe(BROWSER_GUEST_RENDERER_NAME);
  });

  it('keeps naming it after its contents are destroyed, when getType() throws', () => {
    const popup = fakePopupWindow();
    hardenWebviewPopupWindow(popup.asWindow, OPENED_URL, popupPolicy());

    popup.emitContents('destroyed');

    expect(
      rendererNameForReporting(liveContentsOf(popup)),
      "nothing may release the mark on 'destroyed': the SDK asks up to 5 s after the crash, and a popup closed in that window would ship its page",
    ).toBe(BROWSER_GUEST_RENDERER_NAME);
    expect(
      rendererNameForReporting(destroyedContentsOf(popup)),
      'a destroyed popup throws on getType(), and must still be named by its mark rather than read as Kangentic\'s own UI',
    ).toBe(BROWSER_GUEST_RENDERER_NAME);
  });

  it("names a CHAINED popup too, through the popup's own did-create-window", () => {
    const parentPopup = fakePopupWindow();
    hardenWebviewPopupWindow(parentPopup.asWindow, OPENED_URL, popupPolicy());

    const childPopup = fakePopupWindow();
    expect(
      rendererNameForReporting(liveContentsOf(childPopup)),
      'a chained popup is not marked before it is created',
    ).toBeUndefined();

    parentPopup.emitContents('did-create-window', childPopup.asWindow, { url: 'https://idp.example.com/authorize' });

    expect(
      rendererNameForReporting(liveContentsOf(childPopup)),
      'a popup opened by a popup holds a page too, and must be named like its parent',
    ).toBe(BROWSER_GUEST_RENDERER_NAME);
    expect(rendererNameForReporting(destroyedContentsOf(childPopup))).toBe(BROWSER_GUEST_RENDERER_NAME);
    expect(rendererNameForReporting(liveContentsOf(parentPopup))).toBe(BROWSER_GUEST_RENDERER_NAME);
  });

  it('marks only the popups it hardens, not an unrelated window', () => {
    // A second fake that is never hardened, rather than a magic number, so the id
    // cannot collide with one a neighbouring test marked.
    const hardened = fakePopupWindow();
    const unrelated = fakePopupWindow();
    hardenWebviewPopupWindow(hardened.asWindow, OPENED_URL, popupPolicy());

    expect(rendererNameForReporting(liveContentsOf(hardened))).toBe(BROWSER_GUEST_RENDERER_NAME);
    expect(rendererNameForReporting(liveContentsOf(unrelated))).toBeUndefined();
    expect(rendererNameForReporting(destroyedContentsOf(unrelated))).toBeUndefined();
  });
});

// createExternalWindowOpenHandler is fully covered above in isolation, but
// nothing asserted it is actually WIRED into the main window's
// web-contents-created handler in src/main/index.ts. Without this scan,
// deleting the setWindowOpenHandler(createExternalWindowOpenHandler(...))
// call silently restores Electron's default: a renderer window.open() spawns
// a bare, chrome-less BrowserWindow with no policy at all. This mirrors the
// same-PR precedent in tests/unit/terminal-link-handler.test.ts (which scans
// useTerminal.ts for its linkHandler wiring) applied to the other wiring site
// this change touches, and the existing src/main/index.ts static-scan
// precedent in tests/unit/pop-out-surface-registry.test.ts.
describe('createExternalWindowOpenHandler is wired into src/main/index.ts', () => {
  it('calls setWindowOpenHandler(createExternalWindowOpenHandler(...)) for non-webview contents', () => {
    const REPO_ROOT = path.resolve(__dirname, '../..');
    const indexPath = path.join(REPO_ROOT, 'src/main/index.ts');
    const source = fs.readFileSync(indexPath, 'utf-8');

    expect(
      source,
      "src/main/index.ts must call contents.setWindowOpenHandler(createExternalWindowOpenHandler(...)) for non-webview contents, otherwise a renderer window.open() falls through to Electron's default: a bare, chrome-less BrowserWindow with no policy at all",
    ).toMatch(/setWindowOpenHandler\(\s*createExternalWindowOpenHandler\(/);
  });
});

/**
 * The webview popup policy is likewise only useful if it is WIRED. Each scan
 * below covers a piece whose deletion is silent: the popup would still open, but
 * unchromed, unlabelled, in the wrong cookie jar, or with permissions the pane
 * denies. Positive scans only - a "the old blanket deny is gone" regex passes
 * vacuously on any reformat and asserts nothing these do not.
 */
describe('the webview popup policy is wired into src/main/index.ts', () => {
  const REPO_ROOT = path.resolve(__dirname, '../..');
  const source = fs.readFileSync(path.join(REPO_ROOT, 'src/main/index.ts'), 'utf-8');

  it('installs createWebviewWindowOpenHandler on webview contents', () => {
    expect(
      source,
      'src/main/index.ts must call contents.setWindowOpenHandler(createWebviewWindowOpenHandler(...)) for webview contents, or every popup-based sign-in is a dead button again',
    ).toMatch(/setWindowOpenHandler\(\s*createWebviewWindowOpenHandler\(/);
  });

  it('hardens every popup the guest opens, via did-create-window', () => {
    expect(
      source,
      "src/main/index.ts must call hardenWebviewPopupWindow from the guest's did-create-window handler; without it the popup keeps the app-window policy, its title is page-controlled, and its origin is unverifiable",
    ).toMatch(/'did-create-window'[\s\S]{0,400}hardenWebviewPopupWindow\(/);
  });

  // Both pins below read the web-contents-created handler's statement order, so they find the
  // handler and its `if (contents.getType() !== 'webview')` early return the same way.
  function findWebContentsCreatedHandler(sourceFile: ts.SourceFile): (ts.ArrowFunction & { body: ts.Block }) | undefined {
    let handler: (ts.ArrowFunction & { body: ts.Block }) | undefined;
    function visit(node: ts.Node): void {
      if (ts.isCallExpression(node)) {
        const calleeExpression = node.expression;
        if (
          ts.isPropertyAccessExpression(calleeExpression) &&
          calleeExpression.expression.getText(sourceFile) === 'app' &&
          calleeExpression.name.text === 'on' &&
          node.arguments.length === 2
        ) {
          const [eventNameArgument, handlerArgument] = node.arguments;
          if (
            ts.isStringLiteral(eventNameArgument) &&
            eventNameArgument.text === 'web-contents-created' &&
            ts.isArrowFunction(handlerArgument) &&
            ts.isBlock(handlerArgument.body)
          ) {
            handler = handlerArgument as ts.ArrowFunction & { body: ts.Block };
          }
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(sourceFile);
    return handler;
  }

  function findWebviewGuardStatementIndex(statements: readonly ts.Statement[], sourceFile: ts.SourceFile): number {
    return statements.findIndex(
      (statement) =>
        ts.isIfStatement(statement) &&
        statement.expression.getText(sourceFile).includes('getType()') &&
        statement.expression.getText(sourceFile).includes('webview'),
    );
  }

  // Crash reporting names a guest a Browser pane page from a mark made at creation
  // (renderer-classification.ts), because the SDK asks up to 5 s after the crash and a guest closed
  // by then throws on getType(). The call is a plain statement of the web-contents-created handler,
  // which cannot run without Electron, so its placement is pinned on the AST. Dropping it still
  // typechecks and nothing behavioral above would notice, and putting it in the wrong place fails
  // silently in one of two opposite directions. Parsed rather than line-matched so a reformat or a
  // renamed parameter cannot hide a regression or fake one.
  it('marks every <webview> guest, and only a guest, as a Browser pane page for crash reporting', () => {
    const sourceFile = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);

    const handler = findWebContentsCreatedHandler(sourceFile);
    expect(
      handler,
      "could not find app.on('web-contents-created', (event, contents) => { ... }) with a block body in src/main/index.ts",
    ).toBeDefined();
    const directStatements = handler!.body.statements;

    const contentsParameter = handler!.parameters[1];
    expect(
      contentsParameter,
      'the web-contents-created handler must take (event, contents); this pin reads the second parameter as the WebContents',
    ).toBeDefined();
    const contentsName = contentsParameter.name.getText(sourceFile);

    const webviewGuardStatementIndex = findWebviewGuardStatementIndex(directStatements, sourceFile);
    expect(
      webviewGuardStatementIndex,
      "could not find the if (contents.getType() !== 'webview') early return as a direct statement of the web-contents-created handler body",
    ).toBeGreaterThanOrEqual(0);

    function isMarkCall(node: ts.Node): node is ts.CallExpression {
      return (
        ts.isCallExpression(node) &&
        node.expression.getText(sourceFile) === 'markBrowserGuestWebContents' &&
        node.arguments.length === 1 &&
        node.arguments[0].getText(sourceFile) === `${contentsName}.id`
      );
    }

    const directMarkStatementIndices = directStatements
      .map((statement, index) => (ts.isExpressionStatement(statement) && isMarkCall(statement.expression) ? index : -1))
      .filter((index) => index >= 0);
    expect(
      directMarkStatementIndices.length,
      `markBrowserGuestWebContents(${contentsName}.id) must be exactly one DIRECT statement of the web-contents-created handler body, not nested inside a ${contentsName}.on(...) listener and not missing. Without it a guest that closes before the Sentry SDK names its crash throws on getType() and is read as Kangentic's own UI, so its page URL, stack and minidump ship in the crash event.`,
    ).toBe(1);

    // Any mark call at all, nested or not, that begins before the early return ends would run for
    // the main window and every pop-out as well.
    const guardEnd = directStatements[webviewGuardStatementIndex].getEnd();
    const markCallStarts: number[] = [];
    function collectMarkCalls(node: ts.Node): void {
      if (isMarkCall(node)) markCallStarts.push(node.getStart(sourceFile));
      ts.forEachChild(node, collectMarkCalls);
    }
    collectMarkCalls(handler!.body);
    expect(
      markCallStarts.every((start) => start >= guardEnd),
      `markBrowserGuestWebContents(${contentsName}.id) must run AFTER the if (${contentsName}.getType() !== 'webview') early return. Above it, the main window and every pop-out is marked too, and a crash of Kangentic's own UI would be reduced as if it were a user's page, losing its URL, stack and minidump.`,
    ).toBe(true);

    expect(
      directMarkStatementIndices[0],
      `markBrowserGuestWebContents(${contentsName}.id) must be the FIRST statement after the early return, ahead of the rest of the guest setup (applyBrowserUserAgent, the listeners). A throw in that setup would otherwise skip the mark, and the guest's crash would ship its page URL, stack and minidump.`,
    ).toBe(webviewGuardStatementIndex + 1);
  });

  // The permission and download policy is shared with the offscreen lane, so it lives in
  // guest-session-policy.ts and index.ts calls it for the guest session. Both halves are pinned:
  // the call here, and what the shared function installs.
  const sessionPolicySource = fs.readFileSync(path.join(REPO_ROOT, 'src/main/browser/guest-session-policy.ts'), 'utf-8');

  // Electron's default zoom mode keys zoom by ORIGIN within a partition, so one pane's zoom (or an
  // agent's viewport fit) leaked into every pane, pop-out and lane on the same dev server, and a
  // cross-origin navigation dropped the zoom the toolbar still showed. Measured on 44.5.1:
  // 'isolated' keeps each guest's zoom its own and Ctrl+wheel still steps once.
  it('runs every guest in the isolated zoom mode, set in will-attach-webview', () => {
    const attachBlock = source.slice(source.indexOf("'will-attach-webview'"), source.indexOf('let allowed: boolean;'));
    expect(attachBlock.length, 'could not find the will-attach-webview block in src/main/index.ts').toBeGreaterThan(0);
    expect(attachBlock).toMatch(/webPreferences\.zoomMode\s*=\s*'isolated'/);
  });

  it('installs the shared embedded-browser session policy on the guest session', () => {
    expect(
      source,
      "src/main/index.ts must call installEmbeddedBrowserSessionPolicy(contents.session) for webview contents; without it the guest runs with Electron's grant-everything permission default and Chromium's modal save dialog",
    ).toMatch(/installEmbeddedBrowserSessionPolicy\(\s*contents\.session\s*\)/);
  });

  // Electron 44 deprecates the positional `url` argument of `will-navigate`; the URL rides on the
  // event's details. The popup's handler is covered behaviorally above. The guest's own handler is
  // inline in the web-contents-created handler and cannot run without Electron, so it is pinned on
  // the AST. A revert to `(event, url)` still typechecks (the deprecated overload is still
  // declared) and no other test here would notice. Parsed rather than line-matched so a reformat,
  // a renamed parameter, or a multi-line call cannot hide a regression or fake one.
  it("reads the guest's will-navigate URL from the event details, not the deprecated positional argument", () => {
    const sourceFile = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);

    const willNavigateListeners: Array<ts.ArrowFunction | ts.FunctionExpression> = [];
    function collectListeners(node: ts.Node): void {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'on' &&
        node.arguments.length >= 2 &&
        ts.isStringLiteralLike(node.arguments[0]) &&
        node.arguments[0].text === 'will-navigate'
      ) {
        const listener = node.arguments[1];
        if (ts.isArrowFunction(listener) || ts.isFunctionExpression(listener)) {
          willNavigateListeners.push(listener);
        }
      }
      ts.forEachChild(node, collectListeners);
    }
    collectListeners(sourceFile);

    expect(
      willNavigateListeners.length,
      "could not find a contents.on('will-navigate', <function>) listener in src/main/index.ts; if the guest's navigation guard moved, move this pin with it",
    ).toBeGreaterThanOrEqual(1);

    for (const listener of willNavigateListeners) {
      expect(
        listener.parameters.length,
        "a will-navigate listener in src/main/index.ts takes a second positional parameter. That is Electron's deprecated `(event, url)` form; read the URL from the event's details (`navigationEvent.url`) instead",
      ).toBeLessThanOrEqual(1);
    }

    // At least one listener must build its URL from the first parameter's `.url`. Reading the
    // parameter's own name from the AST keeps this tolerant of a rename.
    function readsUrlFromFirstParameter(listener: ts.ArrowFunction | ts.FunctionExpression): boolean {
      const [firstParameter] = listener.parameters;
      if (!firstParameter || !ts.isIdentifier(firstParameter.name)) return false;
      const eventName = firstParameter.name.text;
      let found = false;
      function scan(node: ts.Node): void {
        if (
          ts.isNewExpression(node) &&
          node.expression.getText(sourceFile) === 'URL' &&
          node.arguments?.length === 1
        ) {
          const urlArgument = node.arguments[0];
          if (
            ts.isPropertyAccessExpression(urlArgument) &&
            urlArgument.name.text === 'url' &&
            urlArgument.expression.getText(sourceFile) === eventName
          ) {
            found = true;
          }
        }
        ts.forEachChild(node, scan);
      }
      scan(listener.body);
      return found;
    }

    expect(
      willNavigateListeners.some(readsUrlFromFirstParameter),
      "the guest's will-navigate listener in src/main/index.ts must parse `new URL(<event>.url)` from its first parameter, the event's details. Without it a navigation to a non-http(s) scheme is judged on a URL the listener no longer receives, and the guard stops guarding",
    ).toBe(true);
  });

  it('sets a permission CHECK handler alongside the request handler on the guest session', () => {
    expect(
      sessionPolicySource,
      'guest-session-policy.ts must set BOTH setPermissionRequestHandler and setPermissionCheckHandler; with only the request handler, synchronous permission checks fall through to Electron\'s default instead of the pane\'s policy',
    ).toMatch(/setPermissionRequestHandler[\s\S]*setPermissionCheckHandler/);
  });

  it('reads one predicate for both permission handlers', () => {
    const matches = sessionPolicySource.match(/isEmbeddedBrowserPermissionAllowed\(/g) ?? [];
    expect(matches.length, 'both the request and check handlers must read isEmbeddedBrowserPermissionAllowed, so the two cannot drift').toBeGreaterThanOrEqual(2);
  });

  it('installs the download policy on the guest session', () => {
    expect(
      sessionPolicySource,
      'guest-session-policy.ts must call installWebviewDownloadPolicy for the session, or a download falls through to Chromium\'s native save dialog, which is modal and can block an agent-driven pane',
    ).toMatch(/installWebviewDownloadPolicy\(\s*guestSession\s*\)/);
  });

  it('drops the Electron token from the guest user agent', () => {
    expect(
      source,
      'src/main/index.ts must call applyBrowserUserAgent for webview contents, or the pane sends `Electron/` again and a firewall that rejects it serves a block page in place of CSS and JS',
    ).toMatch(/applyBrowserUserAgent\(\s*contents\s*\)/);

    // The regex above only proves the call exists somewhere in the file. It
    // still passes if applyBrowserUserAgent(contents) is moved into a nested
    // contents.on(...) listener callback, or moved above the
    // `contents.getType() !== 'webview'` guard. Parse the real AST and check
    // the call's lexical placement and its ordering relative to the guard, so
    // neither relocation can slip past a check that only asks "does this text
    // appear anywhere".
    const sourceFile = ts.createSourceFile('index.ts', source, ts.ScriptTarget.Latest, true);

    const webContentsCreatedHandler = findWebContentsCreatedHandler(sourceFile);
    expect(
      webContentsCreatedHandler,
      "could not find app.on('web-contents-created', (event, contents) => { ... }) with a block body in src/main/index.ts",
    ).toBeDefined();
    const directStatements = webContentsCreatedHandler!.body.statements;

    const webviewGuardStatementIndex = findWebviewGuardStatementIndex(directStatements, sourceFile);
    expect(
      webviewGuardStatementIndex,
      "could not find the if (contents.getType() !== 'webview') early return as a direct statement of the web-contents-created handler body",
    ).toBeGreaterThanOrEqual(0);

    const applyUserAgentStatementIndex = directStatements.findIndex((statement) => {
      if (!ts.isExpressionStatement(statement)) return false;
      const callExpression = statement.expression;
      if (!ts.isCallExpression(callExpression)) return false;
      if (callExpression.expression.getText(sourceFile) !== 'applyBrowserUserAgent') return false;
      return (
        callExpression.arguments.length === 1 &&
        callExpression.arguments[0].getText(sourceFile) === 'contents'
      );
    });
    expect(
      applyUserAgentStatementIndex,
      "applyBrowserUserAgent(contents) must be a DIRECT statement of the web-contents-created handler body, not nested inside a contents.on(...) listener callback. Nested there, it only runs on that listener's own later event instead of at guest construction, so the guest's first HTTP request still carries the Electron/ token a firewall may reject.",
    ).toBeGreaterThanOrEqual(0);

    expect(
      applyUserAgentStatementIndex,
      "applyBrowserUserAgent(contents) must run AFTER the if (contents.getType() !== 'webview') early return, or the app's own main window also gets its Electron/ token stripped.",
    ).toBeGreaterThan(webviewGuardStatementIndex);
  });
});

/**
 * `allowpopups` is the other half of the popup story and lives in the renderer.
 * Without it Electron disables `window.open` inside the guest before the main
 * process ever sees the request, so every policy asserted above is unreachable
 * and nothing else in this suite would notice.
 */
describe('the Browser pane webview carries allowpopups', () => {
  it('spreads ALLOW_POPUPS_ATTRIBUTE onto the <webview>', () => {
    const REPO_ROOT = path.resolve(__dirname, '../..');
    const source = fs.readFileSync(
      path.join(REPO_ROOT, 'src/renderer/components/browser/BrowserPane.tsx'),
      'utf-8',
    );
    expect(
      source,
      'BrowserPane.tsx must spread ALLOW_POPUPS_ATTRIBUTE onto the <webview>: without the attribute Electron disables window.open in the guest outright, and the main-process popup policy never runs',
    ).toMatch(/\{\.\.\.ALLOW_POPUPS_ATTRIBUTE\}/);
  });

  it('passes it as a STRING, never a boolean', () => {
    const REPO_ROOT = path.resolve(__dirname, '../..');
    const source = fs.readFileSync(
      path.join(REPO_ROOT, 'src/renderer/components/browser/webview-types.ts'),
      'utf-8',
    );
    // React treats `webview` as an unknown element and `allowpopups` is not in
    // react-dom's attribute table, so a boolean is dropped with a console warning
    // and the attribute never reaches the DOM - silent, and behind a passing
    // typecheck.
    expect(source).toMatch(/allowpopups:\s*''/);
  });
});
