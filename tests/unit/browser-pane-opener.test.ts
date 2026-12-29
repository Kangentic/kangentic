/**
 * Unit tests for the Browser pane opener in
 * src/main/browser/browser-pane-opener.ts - the orchestration behind
 * `kangentic_browser_open_pane` and `kangentic_browser_close_pane`.
 *
 * What matters here:
 * - Every refusal is decided in MAIN, before anything is pushed. That is what
 *   lets the push stay fire-and-forget instead of needing an acknowledgement
 *   channel, so a precondition that stops checking would silently degrade every
 *   error into a 10s timeout.
 * - Open seeds the URL BEFORE pushing (a pane with no URL registers no guest),
 *   and never re-seeds a live pane (its <webview> src is locked at mount).
 * - Close reports what it ACTUALLY closed, and its scope, so "close all
 *   browsers" cannot be reported as complete when it was partial.
 *
 * The registry, the driver, and the URL sidecar are mocked, so this is pure Node
 * with no Electron, no filesystem, and no database.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

vi.mock('../../src/main/browser/browser-pane-registry', () => ({
  browserPaneRegistry: {
    list: vi.fn(() => []),
    listForProject: vi.fn(() => ({ panes: [], otherProjectPaneCount: 0, unknownProjectPaneCount: 0 })),
    getByTaskId: vi.fn(() => []),
    resolveTarget: vi.fn(),
    resolveLiveGuest: vi.fn(() => ({ ok: true })),
    waitForLivePane: vi.fn(async () => null),
    waitForPanesGone: vi.fn(async () => []),
    markDeliberateClose: vi.fn(),
    getByWebContentsId: vi.fn(),
    unregisterByWebContentsId: vi.fn(),
    unregister: vi.fn(),
    touch: vi.fn(),
  },
}));
vi.mock('../../src/main/browser/browser-pane-driver', () => ({
  withGuest: vi.fn(async () => ({ ok: true, data: null })),
  capabilityGate: vi.fn(() => null),
  validateNavigationUrl: vi.fn((url: string) => ({ ok: true, url })),
  // The opener loads through the driver's BOUNDED navigate helper rather than
  // a bare loadURL, so that an unbounded load cannot hold the guest's drive
  // lock against every other caller.
  navigateGuest: vi.fn(async (webContents: { loadURL: (url: string) => Promise<void> }, url: string) => {
    await webContents.loadURL(url);
  }),
}));
vi.mock('../../src/main/browser/browser-url-store', () => ({
  browserUrlStore: { get: vi.fn(() => null), set: vi.fn() },
}));

// The lane manager owns real Electron windows and has its own suite
// (browser-lane-manager.test.ts). Here it is a seam, so these tests can assert
// the opener's ROUTING - which branch runs, and what it does or does not touch.
let laneExistsForTask = false;
vi.mock('../../src/main/browser/browser-lane-manager', () => ({
  openLane: vi.fn(async () => ({ ok: true, laneId: 'lane_abc12345', webContents: {} })),
  destroyLane: vi.fn(() => true),
  hasLaneForTask: () => laneExistsForTask,
}));
vi.mock('../../src/main/browser/passkey-guard', () => ({
  markAgentControl: vi.fn(),
  forgetAgentControl: vi.fn(),
}));
// A Design agent's page has its own suite (design-browser.test.ts). Here it is
// a seam: what the opener asks it to close, forget and recall.
vi.mock('../../src/main/browser/design-browser', async () => {
  const actual = await vi.importActual<typeof import('../../src/main/browser/design-browser')>(
    '../../src/main/browser/design-browser',
  );
  return {
    closeDesignBrowser: vi.fn(() => 1),
    forgetDesignBrowser: vi.fn(() => 1),
    rememberedDesignUrl: vi.fn(() => null),
    // The real comparison: which address counts as a screen of the served build is the behavior under test.
    isOnServer: actual.isOnServer,
    isWebUrl: actual.isWebUrl,
  };
});

import { browserPaneRegistry } from '../../src/main/browser/browser-pane-registry';
import { withGuest, capabilityGate, validateNavigationUrl } from '../../src/main/browser/browser-pane-driver';
import { browserUrlStore } from '../../src/main/browser/browser-url-store';
import { openLane, destroyLane } from '../../src/main/browser/browser-lane-manager';
import { forgetAgentControl, markAgentControl } from '../../src/main/browser/passkey-guard';
import { closeDesignBrowser, forgetDesignBrowser, rememberedDesignUrl } from '../../src/main/browser/design-browser';
import {
  openPaneForCallerTask,
  closePanes,
  closeBrowserAfterPageClosed,
  closeIdleBrowser,
  retirePageThatClosedItself,
  setBrowserPaneOpenerHost,
  DESIGN_PAGE_REOPENED_NOTE,
  DESIGN_BUILD_STARTING_DETAIL,
  type BrowserPaneOpenerHost,
} from '../../src/main/browser/browser-pane-opener';
import { IPC } from '../../src/shared/ipc-channels';
import { commandTerminalBrowserOwner, designAgentBrowserOwner } from '../../src/shared/browser/browser-owner';
import type { BrowserPaneOpenPurpose } from '../../src/shared/types';
import {
  getBrowserPaneReason,
  setBrowserPaneReason,
  clearAllBrowserPaneReasons,
  clearBrowserPaneReasonsForSession,
} from '../../src/main/browser/browser-pane-reason';

const PROJECT = 'proj-1';
const CALLER_TASK = 'task-1';
const CALLER_SESSION = 'sess-a';

const CONFIG = {
  enabled: true,
  allowInteraction: true,
  allowNavigation: true,
  allowEval: false,
  restrictNavigationToLocalhost: false,
};

function pane(overrides: Record<string, unknown> = {}) {
  return {
    sessionId: CALLER_SESSION,
    ownerSessionId: CALLER_SESSION,
    taskId: CALLER_TASK,
    projectId: PROJECT,
    webContentsId: 11,
    url: 'http://localhost:5173',
    registeredAt: 0,
    lastUsedAt: 0,
    kind: 'pane',
    alive: true,
    debuggerAttached: false,
    ...overrides,
  };
}

/** The OFFSCREEN form of the caller task's one surface. */
function offscreenSurface(overrides: Record<string, unknown> = {}) {
  return pane({
    sessionId: 'lane_standin1',
    webContentsId: 12,
    url: 'http://localhost:4200',
    kind: 'lane',
    ...overrides,
  });
}

let sent: { channel: string; args: unknown[] }[] = [];
/** Stands in for the guest webContents withGuest hands the body. */
let loadedUrls: string[] = [];
const fakeGuest = { loadURL: async (url: string) => { loadedUrls.push(url); } };

/** Run the withGuest body against the fake guest, as the real driver would. */
function runWithGuestBody(): void {
  vi.mocked(withGuest).mockImplementation(async (_options, fn) => ({
    ok: true,
    data: await fn(fakeGuest as never),
  }));
}

/** A host with every precondition satisfied; individual tests break one. */
function installHost(overrides: Partial<BrowserPaneOpenerHost> = {}): void {
  setBrowserPaneOpenerHost(() => ({
    currentProjectId: PROJECT,
    currentProjectPath: '/projects/app',
    taskExists: () => true,
    browserOverrides: () => ({ defaultUrl: 'http://localhost:3000' }),
    send: (channel, ...args) => {
      sent.push({ channel, args });
      return true;
    },
    detailIsOpen: () => false,
    hasUnregisteredGuest: () => false,
    designServedUrl: () => null,
    designServeIsStarting: () => false,
    hasDetachedWindow: () => false,
    closeDetachedWindow: () => false,
    forgetSavedUrl: () => {},
    saveUrl: () => {},
    savedUrl: () => null,
    ...overrides,
  }));
}

const openInput = (url?: string, purpose: BrowserPaneOpenPurpose = 'for-user') => ({
  projectId: PROJECT,
  callerSessionId: CALLER_SESSION,
  callerTaskId: CALLER_TASK,
  url,
  purpose,
  reason: 'checking the app',
  capability: 'navigate' as const,
  config: CONFIG,
});

describe('openPaneForCallerTask', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    sent = [];
    loadedUrls = [];
    laneExistsForTask = false;
    installHost();
    vi.mocked(browserPaneRegistry.list).mockReturnValue([]);
    vi.mocked(browserPaneRegistry.getByTaskId).mockReturnValue([]);
    vi.mocked(browserPaneRegistry.resolveLiveGuest).mockReturnValue({ ok: true } as never);
    vi.mocked(validateNavigationUrl).mockImplementation((url: string) => ({ ok: true, url }) as never);
    vi.mocked(capabilityGate).mockReturnValue(null);
    vi.mocked(browserUrlStore.get).mockReturnValue(null);
    clearAllBrowserPaneReasons();
  });

  /** A cold open that succeeds: the pane registers and the driver proves it driveable. */
  function arrangeSuccessfulColdOpen(): void {
    vi.mocked(browserPaneRegistry.waitForLivePane).mockResolvedValue({ sessionId: CALLER_SESSION } as never);
    vi.mocked(browserPaneRegistry.list).mockReturnValue([pane()] as never);
    runWithGuestBody();
  }

  describe('the reason the agent gave', () => {
    it('is kept for the owner, one line, replaced by the next call and cleared when its session ends', async () => {
      // The pane shows it only while the agent drives, as "Agent is <reason>",
      // so it is stored whichever path the surface takes.
      arrangeSuccessfulColdOpen();
      await openPaneForCallerTask({ ...openInput('http://localhost:5173', 'own-work'), reason: '  measuring\n canvas   heights ' });
      expect(getBrowserPaneReason(CALLER_TASK)).toEqual({
        purpose: 'own-work',
        reason: 'measuring canvas heights',
        sessionId: CALLER_SESSION,
      });

      await openPaneForCallerTask({ ...openInput('http://localhost:5173'), reason: 'showing you the login page' });
      expect(getBrowserPaneReason(CALLER_TASK)).toMatchObject({ purpose: 'for-user', reason: 'showing you the login page' });

      clearBrowserPaneReasonsForSession('some-other-session');
      expect(getBrowserPaneReason(CALLER_TASK)).not.toBeNull();
      clearBrowserPaneReasonsForSession(CALLER_SESSION);
      expect(getBrowserPaneReason(CALLER_TASK)).toBeNull();
    });

    it('is cleared when the agent closes the pane', async () => {
      arrangeSuccessfulColdOpen();
      await openPaneForCallerTask(openInput('http://localhost:5173', 'own-work'));
      expect(getBrowserPaneReason(CALLER_TASK)).not.toBeNull();

      vi.mocked(browserPaneRegistry.resolveTarget).mockReturnValue({ ok: true, entry: pane() } as never);
      vi.mocked(browserPaneRegistry.list).mockReturnValue([pane()] as never);
      await closePanes({ projectId: PROJECT, callerSessionId: CALLER_SESSION, callerTaskId: CALLER_TASK, config: CONFIG });
      expect(getBrowserPaneReason(CALLER_TASK)).toBeNull();
    });
  });

  describe('a refused open leaves the reason as it was', () => {
    function refuseNavigation(): void {
      vi.mocked(validateNavigationUrl).mockReturnValue({
        ok: false,
        error: { kind: 'navigation-host-blocked', detail: 'blocked' },
      } as never);
    }

    it('puts the previous reason and purpose back when a later call for the same owner is refused', async () => {
      arrangeSuccessfulColdOpen();
      await openPaneForCallerTask({ ...openInput('http://localhost:5173', 'own-work'), reason: 'measuring heights' });
      const first = getBrowserPaneReason(CALLER_TASK);
      expect(first).toMatchObject({ purpose: 'own-work', reason: 'measuring heights' });

      refuseNavigation();
      const result = await openPaneForCallerTask({ ...openInput('http://example.com', 'for-user'), reason: 'showing you the login' });

      expect(result).toMatchObject({ ok: false, error: { kind: 'navigation-host-blocked' } });
      expect(getBrowserPaneReason(CALLER_TASK)).toEqual(first);
    });

    it('leaves no reason for an owner that never opened a surface', async () => {
      refuseNavigation();
      const result = await openPaneForCallerTask({ ...openInput('http://example.com'), reason: 'never shown' });

      expect(result).toMatchObject({ ok: false });
      expect(getBrowserPaneReason(CALLER_TASK)).toBeNull();
    });
  });

  it('an empty or whitespace reason clears a stale one instead of keeping it', async () => {
    arrangeSuccessfulColdOpen();
    await openPaneForCallerTask({ ...openInput('http://localhost:5173'), reason: 'old words' });
    expect(getBrowserPaneReason(CALLER_TASK)).not.toBeNull();

    const result = await openPaneForCallerTask({ ...openInput('http://localhost:5173'), reason: '   ' });

    expect(result.ok).toBe(true);
    expect(getBrowserPaneReason(CALLER_TASK)).toBeNull();
  });

  describe('refusals decided in main, before any push', () => {
    it('refuses with no-caller-task when the connection is not bound to a task', async () => {
      const result = await openPaneForCallerTask({ ...openInput('http://localhost:5173'), callerTaskId: undefined });
      expect(result).toMatchObject({ ok: false, error: { kind: 'no-caller-task' } });
      expect(sent).toEqual([]);
    });

    it('opens the surface OFFSCREEN when the caller project is backgrounded, instead of refusing', async () => {
      // The board window layer renders only the OPEN project's tasks, so no
      // window could be mounted for this task even if the push landed. That
      // used to be a flat `project-not-open`, which composed with the
      // `no-pane-open` hint into a loop: every drive said "call open_pane",
      // and open_pane said "switch project". The surface comes up offscreen
      // instead - driveable, reported as such, and reclaimed into a real pane
      // as soon as one can mount.
      installHost({ currentProjectId: 'other-project', currentProjectPath: null });
      // openLane registers the surface for real; the mock stands in for that.
      vi.mocked(browserPaneRegistry.list).mockReturnValue([
        offscreenSurface({ sessionId: 'lane_abc12345' }),
      ] as never);

      const result = await openPaneForCallerTask(openInput('http://localhost:4200'));

      expect(result).toMatchObject({ ok: true, data: { offscreen: true, laneId: 'lane_abc12345' } });
      // No renderer involvement at all: no window push, no URL sidecar write.
      expect(sent).toEqual([]);
      expect(browserUrlStore.set).not.toHaveBeenCalled();
    });

    it('refuses with browser-pane-disabled when the project turned the pane off', async () => {
      // Not policy purity: TaskDetailBody renders the pane on its open flag
      // alone, so a pane opened here would show with no Browser pill - and the
      // pill is the user's only way to close it.
      installHost({ browserOverrides: () => ({ enabled: false }) });
      const result = await openPaneForCallerTask(openInput('http://localhost:5173'));
      expect(result).toMatchObject({ ok: false, error: { kind: 'browser-pane-disabled' } });
      expect(sent).toEqual([]);
    });

    it('refuses with task-not-found when the task is not on the board', async () => {
      installHost({ taskExists: () => false });
      const result = await openPaneForCallerTask(openInput('http://localhost:5173'));
      expect(result).toMatchObject({ ok: false, error: { kind: 'task-not-found' } });
      expect(sent).toEqual([]);
    });

    it('refuses with no-url when no url is passed and no fallback exists', async () => {
      // A pane with no URL renders the empty state and registers no guest, so
      // opening one would strand the agent in a state no tool can act on.
      installHost({ browserOverrides: () => null });
      const result = await openPaneForCallerTask(openInput(undefined));
      expect(result).toMatchObject({ ok: false, error: { kind: 'no-url' } });
      expect(result.ok === false && result.error.detail).toContain('url');
      expect(sent).toEqual([]);
      expect(browserUrlStore.set).not.toHaveBeenCalled();
    });

    it('refuses a gated-off capability BEFORE opening anything', async () => {
      // The gate has to run ahead of the side effects, not inside the closing
      // withGuest call: this tool seeds a URL and opens a window before any
      // guest exists, so gating at the end would let "Allow navigation: off"
      // still put a pane on the user's screen and only then refuse.
      vi.mocked(capabilityGate).mockReturnValue({
        kind: 'navigation-disabled',
        detail: 'Navigation is turned off.',
      } as never);
      const result = await openPaneForCallerTask(openInput('http://localhost:5173'));
      expect(result).toMatchObject({ ok: false, error: { kind: 'navigation-disabled' } });
      expect(browserUrlStore.set).not.toHaveBeenCalled();
      expect(sent).toEqual([]);
      expect(withGuest).not.toHaveBeenCalled();
    });

    it('gates the already-open no-op path too, which never reaches withGuest', async () => {
      vi.mocked(browserPaneRegistry.getByTaskId).mockReturnValue([
        pane({ url: null }),
      ] as never);
      vi.mocked(browserPaneRegistry.list).mockReturnValue([pane()] as never);
      vi.mocked(capabilityGate).mockReturnValue({
        kind: 'navigation-disabled',
        detail: 'Navigation is turned off.',
      } as never);
      const result = await openPaneForCallerTask(openInput(undefined));
      expect(result).toMatchObject({ ok: false, error: { kind: 'navigation-disabled' } });
    });

    it('surfaces a navigation-policy refusal verbatim', async () => {
      vi.mocked(validateNavigationUrl).mockReturnValue({
        ok: false,
        error: { kind: 'navigation-host-blocked', detail: 'blocked' },
      } as never);
      const result = await openPaneForCallerTask(openInput('http://example.com'));
      expect(result).toMatchObject({ ok: false, error: { kind: 'navigation-host-blocked' } });
      expect(sent).toEqual([]);
    });

    it('refuses with app-not-ready when the app has no host installed yet', async () => {
      // Reachable during startup: the MCP server can field a call before
      // registerBrowserHandlers has wired setBrowserPaneOpenerHost.
      setBrowserPaneOpenerHost(() => null);
      const result = await openPaneForCallerTask(openInput('http://localhost:5173'));
      expect(result).toMatchObject({ ok: false, error: { kind: 'app-not-ready' } });
      expect(sent).toEqual([]);
    });
  });

  describe('URL resolution', () => {
    it("prefers the explicit url over the task's saved override", async () => {
      vi.mocked(browserUrlStore.get).mockReturnValue('http://localhost:9999');
      vi.mocked(browserPaneRegistry.waitForLivePane).mockResolvedValue(null as never);
      await openPaneForCallerTask(openInput('http://localhost:5173'));
      expect(browserUrlStore.set).toHaveBeenCalledWith('/projects/app', CALLER_TASK, 'http://localhost:5173');
    });

    it('falls back to the task override, then the project default', async () => {
      vi.mocked(browserPaneRegistry.waitForLivePane).mockResolvedValue(null as never);
      vi.mocked(browserUrlStore.get).mockReturnValue('http://localhost:9999');
      await openPaneForCallerTask(openInput(undefined));
      expect(browserUrlStore.set).toHaveBeenLastCalledWith('/projects/app', CALLER_TASK, 'http://localhost:9999');

      vi.mocked(browserUrlStore.get).mockReturnValue(null);
      await openPaneForCallerTask(openInput(undefined));
      expect(browserUrlStore.set).toHaveBeenLastCalledWith('/projects/app', CALLER_TASK, 'http://localhost:3000');
    });

    it('seeds the URL BEFORE pushing, so the pane mounts active', async () => {
      // Ordering is load-bearing: the pane resolves its URL on mount, so a seed
      // that landed after the push would race the mount and leave the pane on
      // its empty state, registering nothing.
      const order: string[] = [];
      vi.mocked(browserUrlStore.set).mockImplementation(() => { order.push('seed'); });
      installHost({
        send: (channel, ...args) => { order.push('push'); sent.push({ channel, args }); return true; },
      });
      vi.mocked(browserPaneRegistry.waitForLivePane).mockResolvedValue(null as never);
      await openPaneForCallerTask(openInput('http://localhost:5173'));
      expect(order).toEqual(['seed', 'push']);
      expect(sent[0]).toMatchObject({ channel: IPC.BROWSER_PANE_OPEN_REQUEST, args: [PROJECT, CALLER_TASK, 'for-user'] });
    });

    it('marks the task under agent control BEFORE pushing, so the guest it mounts is armed before it loads', async () => {
      // Decision 47: a sign-in page asks for a passkey as it loads, and the
      // `withGuest` at the end of open_pane runs only after `dom-ready`. The
      // mark is what lets `web-contents-created` arm the new guest in time.
      const order: string[] = [];
      vi.mocked(markAgentControl).mockImplementation(() => { order.push('mark'); });
      installHost({
        send: (channel, ...args) => { order.push('push'); sent.push({ channel, args }); return true; },
      });
      vi.mocked(browserPaneRegistry.waitForLivePane).mockResolvedValue(null as never);
      await openPaneForCallerTask(openInput('http://localhost:5173'));
      expect(vi.mocked(markAgentControl)).toHaveBeenCalledWith(PROJECT, CALLER_TASK);
      expect(order).toEqual(['mark', 'push']);
    });

    it('carries an own-work purpose on the cold push, so the renderer mounts the pane held', async () => {
      vi.mocked(browserPaneRegistry.waitForLivePane).mockResolvedValue(null as never);
      await openPaneForCallerTask(openInput('http://localhost:5173', 'own-work'));
      expect(sent[0]).toMatchObject({ channel: IPC.BROWSER_PANE_OPEN_REQUEST, args: [PROJECT, CALLER_TASK, 'own-work'] });
    });

    it('refuses with url-seed-failed when the sidecar write throws, and never pushes', async () => {
      // mockImplementationOnce so the throw does not leak into later tests -
      // clearAllMocks() in beforeEach resets calls, not implementations.
      vi.mocked(browserUrlStore.set).mockImplementationOnce(() => {
        throw new Error('disk full');
      });
      const result = await openPaneForCallerTask(openInput('http://localhost:5173'));
      expect(result).toMatchObject({ ok: false, error: { kind: 'url-seed-failed' } });
      expect(result.ok === false && result.error.detail).toContain('disk full');
      expect(sent).toEqual([]);
    });
  });

  describe('cold open', () => {
    it('returns the pane once it registers, and only after withGuest proves it driveable', async () => {
      vi.mocked(browserPaneRegistry.waitForLivePane).mockResolvedValue({ sessionId: CALLER_SESSION } as never);
      vi.mocked(browserPaneRegistry.list).mockReturnValue([pane()] as never);
      runWithGuestBody();

      const result = await openPaneForCallerTask(openInput('http://localhost:5173'));
      expect(result).toMatchObject({ ok: true, data: { opened: true, navigated: true } });
      expect(result.ok === true && result.data.pane.sessionId).toBe(CALLER_SESSION);
      expect(withGuest).toHaveBeenCalled();
    });

    it('scopes its withGuest selector to the caller project', async () => {
      vi.mocked(browserPaneRegistry.waitForLivePane).mockResolvedValue({ sessionId: CALLER_SESSION } as never);
      vi.mocked(browserPaneRegistry.list).mockReturnValue([pane()] as never);
      runWithGuestBody();

      await openPaneForCallerTask(openInput('http://localhost:5173'));
      const selector = vi.mocked(withGuest).mock.calls[0][0].selector;
      expect(selector.projectId).toBe(PROJECT);
      expect(vi.mocked(withGuest).mock.calls[0][0].capability).toBe('navigate');
    });

    it('fails with a bounded pane-open-timeout when nothing registers', async () => {
      vi.mocked(browserPaneRegistry.waitForLivePane).mockResolvedValue(null as never);
      const result = await openPaneForCallerTask(openInput('http://localhost:5173'));
      expect(result).toMatchObject({ ok: false, error: { kind: 'pane-open-timeout' } });
    });

    // The timeout once blamed the page in every case, so an agent whose pane never
    // mounted looked for a fault in the address.
    it('says the pane probably did not mount when the timeout finds no guest', async () => {
      const hasUnregisteredGuest = vi.fn(() => false);
      installHost({ hasUnregisteredGuest });
      vi.mocked(browserPaneRegistry.waitForLivePane).mockResolvedValue(null as never);

      const result = await openPaneForCallerTask(openInput('http://localhost:5173'));

      expect(hasUnregisteredGuest).toHaveBeenCalledWith(PROJECT, CALLER_TASK);
      if (result.ok) throw new Error('expected the open to time out');
      expect(result.error.detail).toContain('No loading page was found');
      expect(result.error.detail).toContain('probably did not mount');
      expect(result.error.detail).not.toContain('slow');
      expect(forgetAgentControl).toHaveBeenCalledWith(PROJECT, CALLER_TASK);
    });

    it('says the page is still loading when the timeout finds its guest', async () => {
      installHost({ hasUnregisteredGuest: () => true });
      vi.mocked(browserPaneRegistry.waitForLivePane).mockResolvedValue(null as never);

      const result = await openPaneForCallerTask(openInput('http://localhost:5173'));

      if (result.ok) throw new Error('expected the open to time out');
      expect(result.error.kind).toBe('pane-open-timeout');
      expect(result.error.detail).toContain('still loading');
      expect(result.error.detail).not.toContain('did not mount');
      // Its page is on the way, and it is the agent's.
      expect(forgetAgentControl).not.toHaveBeenCalled();
    });

    it('leaves the pane open when its first drive fails, so a retry finds it', async () => {
      vi.mocked(browserPaneRegistry.waitForLivePane).mockResolvedValue({ sessionId: CALLER_SESSION } as never);
      vi.mocked(withGuest).mockResolvedValue({
        ok: false,
        error: { kind: 'driver-error', detail: 'no answer' },
      } as never);
      const result = await openPaneForCallerTask(openInput('http://localhost:5173'));
      expect(result).toMatchObject({ ok: false, error: { kind: 'driver-error' } });
      // No rollback push: the pane stays open on purpose.
      expect(sent.filter((entry) => entry.channel === IPC.BROWSER_PANE_CLOSE_REQUEST)).toEqual([]);
    });

    it('refuses with app-not-ready when the Kangentic window is unavailable to push to', async () => {
      // Distinct from the "no host installed" refusal above: the host exists
      // (every earlier precondition passes, and the URL is already seeded),
      // but send() itself reports no live window - the same signal a closed
      // or destroyed BrowserWindow would produce.
      installHost({ send: () => false });
      const result = await openPaneForCallerTask(openInput('http://localhost:5173'));
      expect(result).toMatchObject({ ok: false, error: { kind: 'app-not-ready' } });
      // The seed still happened - only the push failed.
      expect(browserUrlStore.set).toHaveBeenCalledWith('/projects/app', CALLER_TASK, 'http://localhost:5173');
      expect(forgetAgentControl).toHaveBeenCalledWith(PROJECT, CALLER_TASK);
    });

    // With an offscreen page still up, a failed open is a reclaim that did not happen: the page
    // is the agent's, and the pane that reclaims it later has to be armed.
    it.each([
      ['the push fails', () => false],
      ['the pane never mounts', () => true],
    ])('keeps the control of an offscreen page when %s', async (_label, send) => {
      installHost({ send, hasUnregisteredGuest: () => false });
      laneExistsForTask = true;
      vi.mocked(browserPaneRegistry.waitForLivePane).mockResolvedValue(null as never);

      const result = await openPaneForCallerTask(openInput('http://localhost:5173'));

      expect(result.ok).toBe(false);
      expect(forgetAgentControl).not.toHaveBeenCalled();
    });
  });

  describe('already-open pane (idempotence)', () => {
    beforeEach(() => {
      vi.mocked(browserPaneRegistry.getByTaskId).mockReturnValue([
        pane({ url: null }),
      ] as never);
      vi.mocked(browserPaneRegistry.list).mockReturnValue([pane()] as never);
    });

    it('reclaims a hand-off lane into a detail the user has open', async () => {
      // The one reason to reload the page: the user is looking at the window. The
      // visible pane's registration is what stands the lane down.
      installHost({ detailIsOpen: () => true });
      vi.mocked(browserPaneRegistry.getByTaskId).mockReturnValue([offscreenSurface()] as never);
      vi.mocked(browserPaneRegistry.list).mockReturnValue([offscreenSurface()] as never);
      // Pinned here: `clearAllMocks` keeps implementations, so an earlier test's
      // resolved value would otherwise decide how the cold path ends.
      vi.mocked(browserPaneRegistry.waitForLivePane).mockResolvedValue(null as never);
      const result = await openPaneForCallerTask(openInput('http://localhost:5173'));
      expect(result).toMatchObject({ ok: false, error: { kind: 'pane-open-timeout' } });
      expect(browserUrlStore.set).toHaveBeenCalledWith('/projects/app', CALLER_TASK, 'http://localhost:5173');
      expect(sent[0]).toMatchObject({ channel: IPC.BROWSER_PANE_OPEN_REQUEST, args: [PROJECT, CALLER_TASK, 'for-user'] });
      expect(browserPaneRegistry.waitForLivePane).toHaveBeenCalledWith({ taskId: CALLER_TASK, projectId: PROJECT }, expect.any(Number));
      expect(withGuest).not.toHaveBeenCalled();
    });

    it('leaves a live lane alone with no detail open: a hidden pane would only reload the page', async () => {
      // Red before: this mounted a parked pane that reclaimed the lane, so the
      // agent lost its handle and `sessionStorage` and nothing appeared on screen.
      vi.mocked(browserPaneRegistry.getByTaskId).mockReturnValue([offscreenSurface()] as never);
      vi.mocked(browserPaneRegistry.list).mockReturnValue([offscreenSurface()] as never);

      const result = await openPaneForCallerTask(openInput(undefined));

      expect(result).toMatchObject({ ok: true, data: { opened: false, offscreen: true, laneId: 'lane_standin1' } });
      expect(sent).toEqual([]);
      expect(browserUrlStore.set).not.toHaveBeenCalled();
    });

    it('always reclaims a live offscreen surface for a Command Terminal, with no detail open', async () => {
      // A Command Terminal has no detail for main to read, and its panel may be
      // open. Staying offscreen would strand that panel with no pane, so the cold
      // path pushes the open request where a task caller would stay put.
      const ownerKey = commandTerminalBrowserOwner(PROJECT, 'slot-1');
      installHost({ detailIsOpen: () => false, commandTerminalLive: () => true });
      vi.mocked(browserPaneRegistry.getByTaskId).mockReturnValue([offscreenSurface({ taskId: ownerKey })] as never);
      vi.mocked(browserPaneRegistry.list).mockReturnValue([offscreenSurface({ taskId: ownerKey })] as never);
      vi.mocked(browserPaneRegistry.waitForLivePane).mockResolvedValue(null as never);

      const result = await openPaneForCallerTask({ ...openInput('http://localhost:5173'), callerTaskId: ownerKey });

      expect(result).toMatchObject({ ok: false, error: { kind: 'pane-open-timeout' } });
      expect(sent[0]).toMatchObject({ channel: IPC.BROWSER_PANE_OPEN_REQUEST, args: [PROJECT, ownerKey, 'for-user'] });
    });

    describe("a Design agent's hidden page (#1517)", () => {
      const DESIGNER = designAgentBrowserOwner(CALLER_TASK);
      const DESIGN_SESSION = 'sess-design';
      const designInput = (url?: string, purpose: BrowserPaneOpenPurpose = 'own-work') => ({
        ...openInput(url, purpose),
        callerSessionId: DESIGN_SESSION,
        callerTaskId: DESIGNER,
      });
      const designerPage = (overrides: Record<string, unknown> = {}) =>
        offscreenSurface({ sessionId: 'lane_abc12345', taskId: DESIGNER, ownerSessionId: DESIGN_SESSION, ...overrides });

      /** The task's own pane is live and shown, and the Designer has no page yet. */
      function arrangeTaskPaneLive(): void {
        vi.mocked(browserPaneRegistry.getByTaskId).mockImplementation(
          ((taskId: string) => (taskId === CALLER_TASK ? [pane()] : [])) as never,
        );
        vi.mocked(browserPaneRegistry.list).mockReturnValue([pane(), designerPage()] as never);
      }

      beforeEach(() => {
        vi.mocked(rememberedDesignUrl).mockReturnValue(null);
      });

      it("opens under the Designer's own key and never touches the task's pane, saved URL, mark or screen", async () => {
        // Red before: the Designer resolved to the task, so this drove the task's
        // live pane (a withGuest on the pane's handle) and rewrote its saved URL.
        const taskExists = vi.fn(() => true);
        installHost({ taskExists, detailIsOpen: () => true });
        arrangeTaskPaneLive();

        const result = await openPaneForCallerTask(designInput('http://localhost:5173'));

        expect(result).toMatchObject({ ok: true, data: { opened: true, offscreen: true, laneId: 'lane_abc12345' } });
        expect(openLane).toHaveBeenCalledWith(
          expect.objectContaining({ taskId: DESIGNER, ownerSessionId: DESIGN_SESSION, url: 'http://localhost:5173' }),
        );
        expect(sent).toEqual([]);
        expect(browserUrlStore.set).not.toHaveBeenCalled();
        expect(browserUrlStore.get).not.toHaveBeenCalled();
        expect(markAgentControl).not.toHaveBeenCalled();
        expect(taskExists).not.toHaveBeenCalled();
        expect(withGuest).not.toHaveBeenCalled();
        expect(browserPaneRegistry.waitForLivePane).not.toHaveBeenCalled();
      });

      it('shows nothing for a for-user purpose either: the answer says offscreen', async () => {
        arrangeTaskPaneLive();

        const result = await openPaneForCallerTask(designInput('http://localhost:5173', 'for-user'));

        expect(result).toMatchObject({ ok: true, data: { offscreen: true } });
        expect(sent).toEqual([]);
      });

      it("never opens a Designer at a saved Browser URL, which is the task pane's (#1518)", async () => {
        const savedUrl = vi.fn(() => 'http://localhost:4321/orders');
        installHost({ currentProjectId: 'other-project', currentProjectPath: null, savedUrl });
        arrangeTaskPaneLive();

        const result = await openPaneForCallerTask(designInput(undefined));

        expect(result).toMatchObject({ ok: false, error: { kind: 'no-url' } });
        expect(savedUrl).not.toHaveBeenCalled();
        expect(openLane).not.toHaveBeenCalled();
      });

      it('with no url, opens where its last turn ended and says the page is a fresh load', async () => {
        installHost({ designServedUrl: () => 'http://127.0.0.1:7123/' });
        vi.mocked(rememberedDesignUrl).mockReturnValue('http://127.0.0.1:7123/settings');
        arrangeTaskPaneLive();

        const result = await openPaneForCallerTask(designInput(undefined));

        expect(openLane).toHaveBeenCalledWith(expect.objectContaining({ url: 'http://127.0.0.1:7123/settings' }));
        expect(result).toMatchObject({ ok: true, data: { note: DESIGN_PAGE_REOPENED_NOTE } });
      });

      describe('opened by a kit or Original capture', () => {
        const captureInput = () => ({ ...designInput(undefined), forCapture: true });

        it('opens the served build, not an address the last turn left on another site', async () => {
          // The guide tells the Designer a capture opens the served page. Red before: it opened
          // the other site, and the kit was built from that.
          installHost({ designServedUrl: () => 'http://127.0.0.1:7123/demo/' });
          vi.mocked(rememberedDesignUrl).mockReturnValue('https://example.com/pricing');
          arrangeTaskPaneLive();

          const result = await openPaneForCallerTask(captureInput());

          expect(openLane).toHaveBeenCalledWith(expect.objectContaining({ url: 'http://127.0.0.1:7123/demo/' }));
          expect(result.ok === true && result.data.note).toBeUndefined();
        });

        it('goes back to the last screen of the served build, with the fresh-load note', async () => {
          installHost({ designServedUrl: () => 'http://127.0.0.1:7123/demo/' });
          vi.mocked(rememberedDesignUrl).mockReturnValue('http://localhost:7123/settings');
          arrangeTaskPaneLive();

          const result = await openPaneForCallerTask(captureInput());

          expect(openLane).toHaveBeenCalledWith(expect.objectContaining({ url: 'http://localhost:7123/settings' }));
          expect(result).toMatchObject({ ok: true, data: { note: DESIGN_PAGE_REOPENED_NOTE } });
        });

        it('with no served build, opens the address the last turn left', async () => {
          vi.mocked(rememberedDesignUrl).mockReturnValue('https://example.com/pricing');
          arrangeTaskPaneLive();

          await openPaneForCallerTask(captureInput());

          expect(openLane).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://example.com/pricing' }));
        });

        it('opens nothing while the served build is still starting, and says to call again', async () => {
          // Found live: the build was 4 s into starting, and the capture opened the other site
          // the last turn left and filed it as the kit.
          installHost({ designServeIsStarting: () => true });
          vi.mocked(rememberedDesignUrl).mockReturnValue('https://example.com/pricing');
          arrangeTaskPaneLive();

          const result = await openPaneForCallerTask(captureInput());

          expect(result).toMatchObject({ ok: false, error: { kind: 'served-build-starting', detail: DESIGN_BUILD_STARTING_DETAIL } });
          expect(openLane).not.toHaveBeenCalled();
        });

        it("the Designer's own open is not held by a build that is still starting", async () => {
          installHost({ designServeIsStarting: () => true });
          vi.mocked(rememberedDesignUrl).mockReturnValue('https://example.com/pricing');
          arrangeTaskPaneLive();

          const result = await openPaneForCallerTask(designInput(undefined));

          expect(result.ok).toBe(true);
          expect(openLane).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://example.com/pricing' }));
        });

        it("the Designer's own open with no url still goes back to the other site", async () => {
          installHost({ designServedUrl: () => 'http://127.0.0.1:7123/demo/' });
          vi.mocked(rememberedDesignUrl).mockReturnValue('https://example.com/pricing');
          arrangeTaskPaneLive();

          await openPaneForCallerTask(designInput(undefined));

          expect(openLane).toHaveBeenCalledWith(expect.objectContaining({ url: 'https://example.com/pricing' }));
        });
      });

      it("with nothing remembered, opens the task's served build, with no note", async () => {
        const designServedUrl = vi.fn(() => 'http://127.0.0.1:7123/');
        installHost({ designServedUrl });
        arrangeTaskPaneLive();

        const result = await openPaneForCallerTask(designInput(undefined));

        expect(designServedUrl).toHaveBeenCalledWith(CALLER_TASK);
        expect(openLane).toHaveBeenCalledWith(expect.objectContaining({ url: 'http://127.0.0.1:7123/' }));
        expect(result.ok === true && result.data.note).toBeUndefined();
      });

      it('with no served build either, opens the project default', async () => {
        arrangeTaskPaneLive();

        await openPaneForCallerTask(designInput(undefined));

        expect(openLane).toHaveBeenCalledWith(expect.objectContaining({ url: 'http://localhost:3000' }));
      });

      it('with no address at all, says to pass one and opens nothing', async () => {
        installHost({ browserOverrides: () => ({}) });
        arrangeTaskPaneLive();

        const result = await openPaneForCallerTask(designInput(undefined));

        expect(result).toMatchObject({ ok: false, error: { kind: 'no-url' } });
        expect(result.ok === false && result.error.detail).toContain('kangentic_browser_open_pane');
        expect(openLane).not.toHaveBeenCalled();
      });

      it('forgets a remembered address that no longer loads, so the next open is the served build', async () => {
        vi.mocked(rememberedDesignUrl).mockReturnValue('http://127.0.0.1:7123/gone');
        vi.mocked(openLane).mockResolvedValueOnce({ ok: false, kind: 'lane-load-failed', detail: 'refused' } as never);
        arrangeTaskPaneLive();

        const result = await openPaneForCallerTask(designInput(undefined));

        expect(result).toMatchObject({ ok: false, error: { kind: 'lane-load-failed' } });
        expect(forgetDesignBrowser).toHaveBeenCalledWith(CALLER_TASK);
      });

      it.each(['lane-swept', 'pane-destroyed', 'surface-opening', 'surface-exists'])(
        'keeps the remembered address when the open was interrupted (%s)',
        async (kind) => {
          vi.mocked(rememberedDesignUrl).mockReturnValue('http://127.0.0.1:7123/settings');
          vi.mocked(openLane).mockResolvedValueOnce({ ok: false, kind, detail: 'cut short' } as never);
          arrangeTaskPaneLive();

          const result = await openPaneForCallerTask(designInput(undefined));

          expect(result).toMatchObject({ ok: false, error: { kind, detail: 'cut short' } });
          expect(forgetDesignBrowser).not.toHaveBeenCalled();
        },
      );

      it.each([
        ['its own open', false],
        ['a capture, with the served build still starting', true],
      ])('says to retry while its page is still opening, on %s', async (_label, forCapture) => {
        // The capture case: without the early answer it was told to wait for the build instead.
        installHost({ designServeIsStarting: () => true });
        laneExistsForTask = true;
        vi.mocked(rememberedDesignUrl).mockReturnValue('http://127.0.0.1:7123/settings');
        arrangeTaskPaneLive();

        const result = await openPaneForCallerTask({ ...designInput(undefined), forCapture });

        expect(result).toMatchObject({ ok: false, error: { kind: 'surface-opening' } });
        expect(openLane).not.toHaveBeenCalled();
        expect(forgetDesignBrowser).not.toHaveBeenCalled();
      });

      it.each([
        ['remembered', 'http://127.0.0.1:7123/settings'],
        ['served', null],
      ])('with another project open, reads no setting of it and opens the %s address', async (_label, remembered) => {
        // The open project's Browser switch and default URL are not this project's.
        const browserOverrides = vi.fn(() => ({ enabled: false, defaultUrl: 'http://localhost:3000' }));
        installHost({
          currentProjectId: 'other-project',
          currentProjectPath: '/projects/other',
          browserOverrides,
          designServedUrl: () => 'http://127.0.0.1:7123/',
        });
        vi.mocked(rememberedDesignUrl).mockReturnValue(remembered);
        arrangeTaskPaneLive();

        const result = await openPaneForCallerTask(designInput(undefined));

        expect(browserOverrides).not.toHaveBeenCalled();
        expect(result).toMatchObject({ ok: true, data: { offscreen: true } });
        expect(openLane).toHaveBeenCalledWith(
          expect.objectContaining({ url: remembered ?? 'http://127.0.0.1:7123/' }),
        );
      });

      it('answers with the page it already has, and opens no second one', async () => {
        vi.mocked(browserPaneRegistry.getByTaskId).mockImplementation(
          ((taskId: string) => (taskId === DESIGNER ? [designerPage()] : [pane()])) as never,
        );
        vi.mocked(browserPaneRegistry.list).mockReturnValue([pane(), designerPage()] as never);

        const result = await openPaneForCallerTask(designInput(undefined));

        expect(result).toMatchObject({ ok: true, data: { opened: false, navigated: false, laneId: 'lane_abc12345', offscreen: true } });
        expect(openLane).not.toHaveBeenCalled();
        expect(withGuest).not.toHaveBeenCalled();
      });

      it("refuses when the open project turned the Browser off, as the task's own open does", async () => {
        installHost({ browserOverrides: () => ({ enabled: false, defaultUrl: 'http://localhost:3000' }) });
        arrangeTaskPaneLive();

        const result = await openPaneForCallerTask(designInput('http://localhost:5173'));

        expect(result).toMatchObject({ ok: false, error: { kind: 'browser-pane-disabled' } });
        expect(openLane).not.toHaveBeenCalled();
      });

      it("leaves the task's own agent driving the task's pane, under the task's key", async () => {
        // The converse: a "fix" that sent every caller offscreen would pass the cases above.
        arrangeTaskPaneLive();
        runWithGuestBody();

        const result = await openPaneForCallerTask(openInput('http://localhost:4000'));

        expect(result).toMatchObject({ ok: true, data: { opened: false, navigated: true } });
        expect(openLane).not.toHaveBeenCalled();
        expect(withGuest).toHaveBeenCalledWith(
          expect.objectContaining({ selector: expect.objectContaining({ sessionId: CALLER_SESSION, callerTaskId: CALLER_TASK }) }),
          expect.any(Function),
        );
        expect(loadedUrls).toEqual(['http://localhost:4000']);
      });
    });

    it('returns the EXISTING offscreen surface rather than opening a second one', async () => {
      // One surface per task. A backgrounded agent calling open_pane again must
      // get the surface it already has, reported honestly as not newly opened,
      // not a second offscreen window nothing on screen can distinguish.
      installHost({ currentProjectId: 'other-project', currentProjectPath: null });
      vi.mocked(browserPaneRegistry.getByTaskId).mockReturnValue([offscreenSurface()] as never);
      vi.mocked(browserPaneRegistry.list).mockReturnValue([offscreenSurface()] as never);

      const result = await openPaneForCallerTask(openInput(undefined));

      expect(result).toMatchObject({
        ok: true,
        data: { opened: false, navigated: false, url: 'http://localhost:4200', laneId: 'lane_standin1', offscreen: true },
      });
      expect(sent).toEqual([]);
      // Asking for the page is a use of it, or the idle sweep closes it under this agent (#1518).
      expect(browserPaneRegistry.touch).toHaveBeenCalledWith('lane_standin1');
    });

    describe('with no url and no live page, in a project that is not open (#1518)', () => {
      const SAVED = 'http://localhost:4321/orders';

      /** The other project is on screen, and the caller has no surface until one opens. */
      function arrangeBackgrounded(savedUrl: BrowserPaneOpenerHost['savedUrl']): void {
        installHost({ currentProjectId: 'other-project', currentProjectPath: null, savedUrl });
        vi.mocked(browserPaneRegistry.getByTaskId).mockReturnValue([]);
        vi.mocked(browserPaneRegistry.list).mockReturnValue([offscreenSurface({ sessionId: 'lane_abc12345' })] as never);
      }

      it("opens offscreen at the address saved for the caller's own project and task", async () => {
        const savedUrl = vi.fn(() => SAVED);
        arrangeBackgrounded(savedUrl);

        const result = await openPaneForCallerTask(openInput(undefined));

        expect(result).toMatchObject({ ok: true, data: { opened: true, offscreen: true, url: SAVED } });
        expect(savedUrl).toHaveBeenCalledWith(PROJECT, CALLER_TASK);
        expect(openLane).toHaveBeenCalledWith(expect.objectContaining({ url: SAVED }));
      });

      it('lets an explicit url win over the saved one', async () => {
        arrangeBackgrounded(() => SAVED);

        await openPaneForCallerTask(openInput('http://localhost:5173'));

        expect(openLane).toHaveBeenCalledWith(expect.objectContaining({ url: 'http://localhost:5173' }));
      });

      it('refuses a saved address the navigation policy refuses, and opens nothing', async () => {
        arrangeBackgrounded(() => SAVED);
        vi.mocked(validateNavigationUrl).mockReturnValue({
          ok: false,
          error: { kind: 'navigation-host-blocked', detail: 'blocked' },
        } as never);

        const result = await openPaneForCallerTask(openInput(undefined));

        expect(result).toMatchObject({ ok: false, error: { kind: 'navigation-host-blocked' } });
        expect(validateNavigationUrl).toHaveBeenCalledWith(SAVED, CONFIG);
        expect(openLane).not.toHaveBeenCalled();
      });
    });

    it('tells a backgrounded caller to pass a url rather than failing vaguely', async () => {
      // With no saved URL, only the project default is left, and that lives
      // behind the open project's path - so say that, and say the browser itself
      // still works, instead of refusing with project-not-open.
      installHost({ currentProjectId: 'other-project', currentProjectPath: null });
      vi.mocked(browserPaneRegistry.getByTaskId).mockReturnValue([]);

      const result = await openPaneForCallerTask(openInput(undefined));

      expect(result).toMatchObject({ ok: false, error: { kind: 'no-url' } });
      if (result.ok) throw new Error('expected a refusal');
      expect(result.error.detail).toContain('The browser itself will open fine');
    });

    it('prefers the VISIBLE pane over the offscreen surface when the project is open', async () => {
      // The reclaim direction. A task holding both (the window between a pane
      // registering and the offscreen one being destroyed) must resolve to the
      // pane: it is the surface the user can see and the one every supervision
      // guard lives on.
      vi.mocked(browserPaneRegistry.getByTaskId).mockReturnValue([pane(), offscreenSurface()] as never);
      vi.mocked(browserPaneRegistry.list).mockReturnValue([pane(), offscreenSurface()] as never);

      const result = await openPaneForCallerTask(openInput(undefined));

      expect(result).toMatchObject({ ok: true, data: { opened: false, navigated: false } });
      if (!result.ok) throw new Error('expected the visible pane');
      expect(result.data.pane.sessionId).toBe(CALLER_SESSION);
      expect(result.data.offscreen).toBeUndefined();
    });

    it('navigates a RETAINED live pane whose project is backgrounded', async () => {
      // Task #542 Finding B. Retention deliberately keeps a backgrounded
      // project's pane alive so its agent can keep driving it, but the
      // project-not-open guard used to run BEFORE the live-pane lookup, so the
      // one pane retention exists to preserve was the one open_pane refused.
      //
      // Worse, the two composed: `no-pane-open` tells the agent to call
      // open_pane, which returned project-not-open, so an agent with a live,
      // driveable pane had no way back to it and worked blind.
      installHost({ currentProjectId: 'other-project', currentProjectPath: null });
      runWithGuestBody();

      const result = await openPaneForCallerTask(openInput('http://localhost:7777'));

      expect(result).toMatchObject({ ok: true, data: { opened: false, navigated: true } });
      expect(loadedUrls).toEqual(['http://localhost:7777']);
      // Nothing project-scoped may run on this path: `taskExists` resolves a
      // project DB by id, and getProjectDb CREATES the file for an unrecognized
      // id, so reaching it with a backgrounded project would leave a stray db.
      // The push is not project-scoped (the renderer's bridge only ends a hold on
      // a window it already has), so it still goes out.
      expect(sent).toEqual([{ channel: IPC.BROWSER_PANE_OPEN_REQUEST, args: [PROJECT, CALLER_TASK, 'for-user'] }]);
      expect(browserUrlStore.set).not.toHaveBeenCalled();
    });

    it('reports a retained pane"s status while its project is backgrounded', async () => {
      installHost({ currentProjectId: 'other-project', currentProjectPath: null });
      vi.mocked(browserPaneRegistry.list).mockReturnValue([pane({ url: 'http://localhost:4200' })] as never);

      const result = await openPaneForCallerTask(openInput(undefined));

      expect(result).toMatchObject({
        ok: true,
        data: { opened: false, navigated: false, url: 'http://localhost:4200' },
      });
    });

    it('navigates a live pane instead of re-seeding its locked src', async () => {
      // BrowserPane locks its <webview> src at first mount, so a seeded URL
      // would be silently ignored and the agent told it navigated when it did not.
      runWithGuestBody();
      const result = await openPaneForCallerTask(openInput('http://localhost:7777'));
      expect(result).toMatchObject({ ok: true, data: { opened: false, navigated: true } });
      expect(loadedUrls).toEqual(['http://localhost:7777']);
      expect(browserUrlStore.set).not.toHaveBeenCalled();
    });

    it("passes on the driver's note from the navigation of a live pane", async () => {
      vi.mocked(withGuest).mockImplementation(async (_options, fn) => ({
        ok: true,
        data: await fn(fakeGuest as never),
        note: 'The page was reset.',
      }));

      const result = await openPaneForCallerTask(openInput('http://localhost:7777'));

      expect(result).toMatchObject({ ok: true, data: { navigated: true }, note: 'The page was reset.' });
    });

    it('returns the existing pane untouched when no url is passed', async () => {
      const result = await openPaneForCallerTask(openInput(undefined));
      expect(result).toMatchObject({ ok: true, data: { opened: false, navigated: false } });
      expect(withGuest).not.toHaveBeenCalled();
      // This path never reaches withGuest, so it marks the use itself (#1518).
      expect(browserPaneRegistry.touch).toHaveBeenCalledWith(CALLER_SESSION);
    });

    it('pushes nothing on either warm path for own work, so no pane is shown or hidden', async () => {
      // Decision 46: an agent using the pane for itself must not slide in a pane
      // the user hid, and must not hide one the user is looking at. Both warm
      // paths therefore leave the renderer alone.
      runWithGuestBody();
      const navigated = await openPaneForCallerTask(openInput('http://localhost:7777', 'own-work'));
      expect(navigated).toMatchObject({ ok: true, data: { opened: false, navigated: true } });
      expect(loadedUrls).toEqual(['http://localhost:7777']);
      const statusOnly = await openPaneForCallerTask(openInput(undefined, 'own-work'));
      expect(statusOnly).toMatchObject({ ok: true, data: { opened: false, navigated: false } });
      expect(sent).toEqual([]);
    });

    it('asks the renderer to end a hold on both warm paths for the user, whatever main last heard', async () => {
      // A live pane can be held behind the terminal (the user hid it with the
      // pill). The agent asked for its pane to be open, so the same push the cold
      // path sends goes out, and the renderer ends the hold. A parked pane stays
      // parked: nothing on that push can show a window. Sent whatever visibility
      // main holds, since a hide the renderer has not reported yet reads as
      // `showing` here. No URL is seeded - the guest is live and a seed would be
      // ignored by its locked src anyway.
      runWithGuestBody();
      await openPaneForCallerTask(openInput('http://localhost:7777'));
      expect(sent).toEqual([{ channel: IPC.BROWSER_PANE_OPEN_REQUEST, args: [PROJECT, CALLER_TASK, 'for-user'] }]);
      expect(browserUrlStore.set).not.toHaveBeenCalled();

      sent.length = 0;
      await openPaneForCallerTask(openInput(undefined));
      expect(sent).toEqual([{ channel: IPC.BROWSER_PANE_OPEN_REQUEST, args: [PROJECT, CALLER_TASK, 'for-user'] }]);
    });

    it('does not push when the navigation of a live pane was refused', async () => {
      // Nothing was shown or changed for the agent, so nothing should move on
      // the user's screen either.
      vi.mocked(withGuest).mockResolvedValue({
        ok: false,
        error: { kind: 'pane-destroyed', detail: 'gone' },
      } as never);
      const result = await openPaneForCallerTask(openInput('http://localhost:7777'));
      expect(result).toMatchObject({ ok: false, error: { kind: 'pane-destroyed' } });
      expect(sent).toEqual([]);
    });

    it('does not apply the navigation POLICY to a call that navigates nothing', async () => {
      // The policy gates navigations. Running it on a no-op would refuse a pure
      // status call because the user tightened restrict-to-localhost AFTER the
      // page loaded - which cannot unload the page, so refusing helps nobody.
      vi.mocked(validateNavigationUrl).mockReturnValue({
        ok: false,
        error: { kind: 'navigation-host-blocked', detail: 'blocked' },
      } as never);
      const result = await openPaneForCallerTask(openInput(undefined));
      expect(result).toMatchObject({ ok: true, data: { opened: false, navigated: false } });
    });

    it('still applies the navigation policy when a url IS passed', async () => {
      vi.mocked(validateNavigationUrl).mockReturnValue({
        ok: false,
        error: { kind: 'navigation-host-blocked', detail: 'blocked' },
      } as never);
      const result = await openPaneForCallerTask(openInput('http://example.com'));
      expect(result).toMatchObject({ ok: false, error: { kind: 'navigation-host-blocked' } });
      expect(loadedUrls).toEqual([]);
    });

    it('reports pane-destroyed when the pane vanishes between the live check and the status read', async () => {
      vi.mocked(browserPaneRegistry.list).mockReturnValue([] as never);
      const result = await openPaneForCallerTask(openInput(undefined));
      expect(result).toMatchObject({ ok: false, error: { kind: 'pane-destroyed' } });
    });
  });

  describe('the offscreen fallback', () => {
    // Reached only when no pane can mount. The surface's cookie jar is keyed by
    // task identity (browser-lane-manager.ts's browserPartitionForTask), so
    // openLane carries taskId + projectId and no cwd.
    beforeEach(() => {
      installHost({ currentProjectId: 'other-project', currentProjectPath: null });
      vi.mocked(browserPaneRegistry.getByTaskId).mockReturnValue([]);
      vi.mocked(browserPaneRegistry.list).mockReturnValue([
        offscreenSurface({ sessionId: 'lane_abc12345' }),
      ] as never);
    });

    it('opens the surface carrying the caller task + project, with no cwd', async () => {
      const args = openInput('http://localhost:4200');
      const result = await openPaneForCallerTask(args);
      expect(result.ok).toBe(true);
      const laneArgs = vi.mocked(openLane).mock.calls[0][0] as Record<string, unknown>;
      expect(laneArgs.taskId).toBe(args.callerTaskId);
      expect(laneArgs.projectId).toBe(args.projectId);
      expect(laneArgs).not.toHaveProperty('cwd');
    });

    it('says RETRY for a surface that exists but has not finished loading', async () => {
      // `openLane` enters its map before the load and registers only after, so
      // for up to the load deadline a surface is neither driveable nor absent -
      // most often because the hand-off just stood one up for a window the user
      // closed. Falling through would reach `surface-exists`, whose advice
      // (pass that handle as sessionId) answers `no-pane-open` for as long as
      // the load takes, which is the opposite of actionable.
      laneExistsForTask = true;
      vi.mocked(browserPaneRegistry.getByTaskId).mockReturnValue([]);

      const result = await openPaneForCallerTask(openInput('http://localhost:4200'));

      expect(result).toMatchObject({ ok: false, error: { kind: 'surface-opening' } });
      if (result.ok) throw new Error('expected a refusal');
      expect(result.error.detail).toContain('Retry');
      expect(openLane, 'and it must not race a second one into existence').not.toHaveBeenCalled();
    });

    it('reclaims onto the page the OFFSCREEN surface is on, not the saved one', async () => {
      // Only with a detail open: without one the lane stays as it is.
      // The reclaim's URL, and the one thing about it that is not obvious.
      // `browserUrlStore` is written by the PANE on its own `did-navigate`, and
      // an offscreen surface has no renderer to write it (main's guest-side
      // did-navigate bridge is gated on `getType() === 'webview'`, so it never
      // fires for one either). Left to the sidecar, the pane about to replace
      // the offscreen surface mounts on whatever page the task last had a
      // VISIBLE pane on - which can be many navigations behind the agent.
      installHost({ detailIsOpen: () => true });
      vi.mocked(browserUrlStore.get).mockReturnValue('http://localhost:5173/stale');
      vi.mocked(browserPaneRegistry.getByTaskId).mockReturnValue([
        offscreenSurface({ url: 'http://localhost:4200/checkout/step-3' }),
      ] as never);
      vi.mocked(browserPaneRegistry.list).mockReturnValue([
        offscreenSurface({ url: 'http://localhost:4200/checkout/step-3' }),
      ] as never);
      vi.mocked(browserPaneRegistry.waitForLivePane).mockResolvedValue(null as never);

      await openPaneForCallerTask(openInput(undefined));

      expect(browserUrlStore.set).toHaveBeenCalledWith(
        '/projects/app',
        CALLER_TASK,
        'http://localhost:4200/checkout/step-3',
      );
    });

    it('is never started while the project IS open: that path mounts a real pane', async () => {
      // The whole point of removing `isolated`. An agent has no way to ask for
      // an offscreen surface, so a task whose window can be mounted always gets a
      // pane, and a user opening the task finds it there.
      installHost();
      vi.mocked(browserPaneRegistry.waitForLivePane).mockResolvedValue(null as never);

      await openPaneForCallerTask(openInput('http://localhost:4200'));

      expect(openLane).not.toHaveBeenCalled();
      expect(sent[0]).toMatchObject({ channel: IPC.BROWSER_PANE_OPEN_REQUEST });
    });
  });
});

// A page that calls window.close() is a closed tab, wherever its pane lives
// (decision 49, a mail compose window after Send). Main runs this from the
// guest's own `close`, the one signal every host shares.
describe('closeBrowserAfterPageClosed', () => {
  it('forgets the saved URL, then clears the open flag, then closes a detached window', () => {
    const order: string[] = [];
    installHost({
      forgetSavedUrl: (projectId, ownerKey) => order.push(`forget:${projectId}:${ownerKey}`),
      send: (channel, ...args) => {
        order.push(`push:${channel}`);
        sent.push({ channel, args });
        return true;
      },
      hasDetachedWindow: () => true,
      closeDetachedWindow: (_projectId, taskId) => {
        order.push(`close-window:${taskId}`);
        return true;
      },
    });

    closeBrowserAfterPageClosed(PROJECT, CALLER_TASK);

    // The URL goes before anything can reopen the pane on it, and the flag is
    // cleared before the window closes, or the close would dock the pane back.
    expect(order).toEqual([
      `forget:${PROJECT}:${CALLER_TASK}`,
      `push:${IPC.BROWSER_PANE_CLOSE_REQUEST}`,
      `close-window:${CALLER_TASK}`,
    ]);
    expect(sent.at(-1)).toMatchObject({ channel: IPC.BROWSER_PANE_CLOSE_REQUEST, args: [PROJECT, [CALLER_TASK]] });
  });

  it('closes no window when the pane is not detached', () => {
    const closeDetachedWindow = vi.fn(() => true);
    installHost({ hasDetachedWindow: () => false, closeDetachedWindow });
    closeBrowserAfterPageClosed(PROJECT, CALLER_TASK);
    expect(closeDetachedWindow).not.toHaveBeenCalled();
    expect(sent.at(-1)).toMatchObject({ channel: IPC.BROWSER_PANE_CLOSE_REQUEST });
  });

  it('does nothing, and does not throw, when no host is installed', () => {
    // Before the app finishes starting there is no host to push through.
    sent = [];
    setBrowserPaneOpenerHost(() => null);
    expect(() => closeBrowserAfterPageClosed(PROJECT, CALLER_TASK)).not.toThrow();
    expect(sent).toEqual([]);
  });
});

// The guest's own `close` event, from src/main/index.ts. The surface must retire
// with `page-closed` before anything else can reopen it, and the pane must close
// in every host, but only when main knows which project the surface belonged to.
describe('retirePageThatClosedItself', () => {
  const CLOSED_GUEST_ID = 41;
  const forgetSavedUrl = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    clearAllBrowserPaneReasons();
    sent = [];
    installHost({ forgetSavedUrl });
  });

  it('clears the reason, retires the surface as page-closed, forgets the URL and asks every host to close', () => {
    vi.mocked(browserPaneRegistry.getByWebContentsId).mockReturnValue(
      pane({ webContentsId: CLOSED_GUEST_ID }) as never,
    );
    setBrowserPaneReason(CALLER_TASK, { purpose: 'for-user', reason: 'showing the form', sessionId: CALLER_SESSION });

    retirePageThatClosedItself(CLOSED_GUEST_ID);

    expect(getBrowserPaneReason(CALLER_TASK)).toBeNull();
    expect(browserPaneRegistry.unregisterByWebContentsId).toHaveBeenCalledWith(CLOSED_GUEST_ID, 'page-closed');
    expect(forgetAgentControl).toHaveBeenCalledWith(PROJECT, CALLER_TASK);
    expect(forgetSavedUrl).toHaveBeenCalledWith(PROJECT, CALLER_TASK);
    expect(sent).toEqual([{ channel: IPC.BROWSER_PANE_CLOSE_REQUEST, args: [PROJECT, [CALLER_TASK]] }]);
  });

  it('still retires the surface for an entry with no project, but pushes nothing and forgets no URL', () => {
    vi.mocked(browserPaneRegistry.getByWebContentsId).mockReturnValue(
      pane({ webContentsId: CLOSED_GUEST_ID, projectId: null }) as never,
    );
    setBrowserPaneReason(CALLER_TASK, { purpose: 'for-user', reason: 'showing the form', sessionId: CALLER_SESSION });

    retirePageThatClosedItself(CLOSED_GUEST_ID);

    expect(browserPaneRegistry.unregisterByWebContentsId).toHaveBeenCalledWith(CLOSED_GUEST_ID, 'page-closed');
    expect(getBrowserPaneReason(CALLER_TASK)).toBeNull();
    expect(forgetSavedUrl).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });

  it('does nothing for a guest the registry does not know', () => {
    vi.mocked(browserPaneRegistry.getByWebContentsId).mockReturnValue(undefined as never);
    setBrowserPaneReason(CALLER_TASK, { purpose: 'for-user', reason: 'showing the form', sessionId: CALLER_SESSION });

    retirePageThatClosedItself(999);

    expect(browserPaneRegistry.unregisterByWebContentsId).not.toHaveBeenCalled();
    expect(forgetSavedUrl).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
    // Another surface's reason is not this guest's to clear.
    expect(getBrowserPaneReason(CALLER_TASK)).not.toBeNull();
  });
});

// The idle sweep's close (#1518). It must read as a closed Browser that opens
// again on the same page, never as a page that closed itself.
describe('closeIdleBrowser', () => {
  const forgetSavedUrl = vi.fn();
  const saveUrl = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    clearAllBrowserPaneReasons();
    sent = [];
    installHost({ forgetSavedUrl, saveUrl });
    vi.mocked(destroyLane).mockReturnValue(true);
    vi.mocked(browserPaneRegistry.getByTaskId).mockReturnValue([]);
    vi.mocked(browserPaneRegistry.list).mockReturnValue([]);
  });

  it("closes a pane in the page's own project, keeps its address, and stands no lane up", () => {
    setBrowserPaneReason(CALLER_TASK, { purpose: 'own-work', reason: 'checking', sessionId: CALLER_SESSION });

    expect(closeIdleBrowser(pane({ projectId: 'proj-other', visibility: 'hidden' }) as never)).toBe(true);

    expect(sent).toEqual([{ channel: IPC.BROWSER_PANE_CLOSE_REQUEST, args: ['proj-other', [CALLER_TASK]] }]);
    expect(browserPaneRegistry.unregister).toHaveBeenCalledWith(CALLER_SESSION, 'idle-closed');
    // The page's own project, not the open one.
    expect(forgetAgentControl).toHaveBeenCalledWith('proj-other', CALLER_TASK);
    expect(getBrowserPaneReason(CALLER_TASK)).toBeNull();
    expect(forgetSavedUrl).not.toHaveBeenCalled();
    expect(openLane).not.toHaveBeenCalled();
  });

  it('leaves a pane registered when no window is there to close it', () => {
    installHost({ send: () => false });
    setBrowserPaneReason(CALLER_TASK, { purpose: 'own-work', reason: 'checking', sessionId: CALLER_SESSION });

    expect(closeIdleBrowser(pane({ visibility: 'hidden' }) as never)).toBe(false);

    expect(browserPaneRegistry.unregister).not.toHaveBeenCalled();
    expect(getBrowserPaneReason(CALLER_TASK)).not.toBeNull();
    expect(forgetAgentControl).not.toHaveBeenCalled();
  });

  it("keeps the agent's control of an offscreen page that was not destroyed", () => {
    vi.mocked(destroyLane).mockReturnValue(false);

    expect(closeIdleBrowser(offscreenSurface() as never)).toBe(false);
    expect(forgetAgentControl).not.toHaveBeenCalled();
  });

  it('saves the live address of an offscreen page before it goes, and closes no pane', () => {
    const lane = offscreenSurface({ url: 'http://localhost:4200/stale' });
    vi.mocked(browserPaneRegistry.getByTaskId).mockReturnValue([lane] as never);
    vi.mocked(browserPaneRegistry.list).mockReturnValue([
      offscreenSurface({ url: 'http://localhost:4200/checkout' }),
    ] as never);

    expect(closeIdleBrowser(lane as never)).toBe(true);

    expect(saveUrl).toHaveBeenCalledWith(PROJECT, CALLER_TASK, 'http://localhost:4200/checkout');
    expect(destroyLane).toHaveBeenCalledWith('lane_standin1', 'idle-closed');
    expect(forgetAgentControl).toHaveBeenCalledWith(PROJECT, CALLER_TASK);
    expect(saveUrl.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(destroyLane).mock.invocationCallOrder[0]);
    expect(sent).toEqual([]);
  });

  it('saves no address for an offscreen page that is not on the web', () => {
    const lane = offscreenSurface({ url: 'about:blank' });
    vi.mocked(browserPaneRegistry.getByTaskId).mockReturnValue([lane] as never);
    vi.mocked(browserPaneRegistry.list).mockReturnValue([lane] as never);

    expect(closeIdleBrowser(lane as never)).toBe(true);
    expect(saveUrl).not.toHaveBeenCalled();
  });

  it("closes a Design agent's page through its own path, and never saves its address for the task", () => {
    const designerPage = offscreenSurface({ taskId: designAgentBrowserOwner(CALLER_TASK) });

    expect(closeIdleBrowser(designerPage as never)).toBe(true);

    // The reason is what an agent still holding the page's handle is told.
    expect(closeDesignBrowser).toHaveBeenCalledWith(CALLER_TASK, 'idle-closed');
    expect(saveUrl).not.toHaveBeenCalled();
    expect(destroyLane).not.toHaveBeenCalled();
    expect(sent).toEqual([]);
  });
});

describe('closePanes', () => {
  const closeInput = (overrides: Record<string, unknown> = {}) => ({
    projectId: PROJECT,
    callerSessionId: CALLER_SESSION,
    callerTaskId: CALLER_TASK,
    config: CONFIG,
    ...overrides,
  });

  beforeEach(() => {
    vi.clearAllMocks();
    clearAllBrowserPaneReasons();
    sent = [];
    installHost();
    vi.mocked(browserPaneRegistry.waitForPanesGone).mockResolvedValue([] as never);
    vi.mocked(browserPaneRegistry.listForProject).mockReturnValue({
      panes: [pane()],
      otherProjectPaneCount: 2,
      unknownProjectPaneCount: 0,
    } as never);
    vi.mocked(browserPaneRegistry.list).mockReturnValue([pane()] as never);
  });

  it('refuses when browser automation is turned off', async () => {
    // It never reaches withGuest's capability gate, so it must check the master
    // switch itself.
    const result = await closePanes(closeInput({ config: { ...CONFIG, enabled: false } }));
    expect(result).toMatchObject({ ok: false, error: { kind: 'automation-disabled' } });
    expect(sent).toEqual([]);
  });

  it("resolves a bare call through resolveTarget WITH caller identity, so it finds the agent's own pane", async () => {
    // The most common call this tool will ever receive. Without caller identity
    // in the selector, resolveTarget falls through to the single-pane branch and
    // refuses `multiple-panes` whenever a sibling task also has a pane open.
    vi.mocked(browserPaneRegistry.resolveTarget).mockReturnValue({
      ok: true,
      entry: { sessionId: CALLER_SESSION },
    } as never);
    await closePanes(closeInput());
    expect(browserPaneRegistry.resolveTarget).toHaveBeenCalledWith(
      expect.objectContaining({
        projectId: PROJECT,
        callerSessionId: CALLER_SESSION,
        callerTaskId: CALLER_TASK,
      }),
    );
  });

  it('marks its pane targets as deliberate closes BEFORE pushing, so the hand-off leaves them alone', async () => {
    // The unregister the renderer sends back can land before the push call even
    // returns, so the mark has to precede the push or the hand-off would stand
    // a lane up for a pane the agent just asked to put away.
    let markedBeforePush = false;
    installHost({
      send: (channel, ...args) => {
        markedBeforePush = vi.mocked(browserPaneRegistry.markDeliberateClose).mock.calls.length > 0;
        sent.push({ channel, args });
        return true;
      },
    });
    vi.mocked(browserPaneRegistry.resolveTarget).mockReturnValue({
      ok: true,
      entry: { sessionId: CALLER_SESSION },
    } as never);
    await closePanes(closeInput());
    expect(browserPaneRegistry.markDeliberateClose).toHaveBeenCalledWith([CALLER_SESSION]);
    expect(markedBeforePush).toBe(true);
  });

  it('actually closes the pane a bare call resolved, rather than reporting an empty success', async () => {
    // The call-args assertion above proves the selector; this proves the
    // RESULT. Without it, `targets = pane ? [pane] : []` could always yield []
    // and the tool would answer ok with nothing closed and no error.
    vi.mocked(browserPaneRegistry.resolveTarget).mockReturnValue({
      ok: true,
      entry: { sessionId: CALLER_SESSION },
    } as never);
    const result = await closePanes(closeInput());
    expect(result.ok === true && result.data.closed.map((entry) => entry.sessionId)).toEqual([CALLER_SESSION]);
    expect(sent[0]).toMatchObject({ channel: IPC.BROWSER_PANE_CLOSE_REQUEST, args: [PROJECT, [CALLER_TASK]] });
  });

  it.each([
    { surface: 'a pane', entry: pane({ projectId: 'proj-2', taskId: 'task-2' }) },
    { surface: 'an offscreen page', entry: offscreenSurface({ projectId: 'proj-2', taskId: 'task-2' }) },
  ])("ends the agent's control of $surface it closes, under the surface's own project and task", async ({ entry }) => {
    vi.mocked(browserPaneRegistry.list).mockReturnValue([entry] as never);
    vi.mocked(browserPaneRegistry.resolveTarget).mockReturnValue({
      ok: true,
      entry: { sessionId: entry.sessionId },
    } as never);

    await closePanes(closeInput({ sessionId: entry.sessionId, includeOtherProjects: true }));

    expect(vi.mocked(forgetAgentControl).mock.calls).toEqual([['proj-2', 'task-2']]);
  });

  it('does NOT let includeOtherProjects widen a bare call into another project', async () => {
    // includeOtherProjects widens `all` and an explicitly named target. Widening
    // the IMPLICIT default too would let resolveTarget's single-pane fallback
    // close a pane in a project the caller never named, purely because the
    // caller's own project happened to have none open.
    vi.mocked(browserPaneRegistry.resolveTarget).mockReturnValue({
      ok: false,
      kind: 'no-pane-open',
      detail: 'none here',
    } as never);
    await closePanes(closeInput({ includeOtherProjects: true }));
    expect(browserPaneRegistry.resolveTarget).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: PROJECT }),
    );
  });

  it('still permits an EXPLICITLY named foreign target under includeOtherProjects', async () => {
    vi.mocked(browserPaneRegistry.resolveTarget).mockReturnValue({
      ok: true,
      entry: { sessionId: CALLER_SESSION },
    } as never);
    await closePanes(closeInput({ taskId: 'task-elsewhere', includeOtherProjects: true }));
    expect(browserPaneRegistry.resolveTarget).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: null }),
    );
  });

  it('keeps reporting untouched other-project panes when it did not sweep them', async () => {
    // Only a real all+includeOtherProjects sweep leaves nothing behind. A
    // single-target close that merely crossed projects must not report 0 and
    // read as comprehensive.
    vi.mocked(browserPaneRegistry.resolveTarget).mockReturnValue({
      ok: true,
      entry: { sessionId: CALLER_SESSION },
    } as never);
    const result = await closePanes(closeInput({ taskId: 'task-elsewhere', includeOtherProjects: true }));
    expect(result).toMatchObject({ ok: true, data: { otherProjectPaneCount: 2 } });
  });

  it('surfaces a foreign-project refusal for an explicit out-of-project target', async () => {
    vi.mocked(browserPaneRegistry.resolveTarget).mockReturnValue({
      ok: false,
      kind: 'foreign-project',
      detail: 'nope',
    } as never);
    const result = await closePanes(closeInput({ sessionId: 'someone-elses' }));
    expect(result).toMatchObject({ ok: false, error: { kind: 'foreign-project' } });
    expect(sent).toEqual([]);
  });

  it('closes only the caller project by default, and says what it left alone', async () => {
    const result = await closePanes(closeInput({ all: true }));
    expect(result).toMatchObject({
      ok: true,
      data: { scope: 'this-project', otherProjectPaneCount: 2 },
    });
    expect(browserPaneRegistry.list).not.toHaveBeenCalled();
    expect(sent[0]).toMatchObject({ channel: IPC.BROWSER_PANE_CLOSE_REQUEST, args: [PROJECT, [CALLER_TASK]] });
  });

  it('reaches every project only on the explicit opt-in', async () => {
    const foreign = pane({ sessionId: 'sess-c', taskId: 'task-3', projectId: 'proj-2' });
    vi.mocked(browserPaneRegistry.list).mockReturnValue([pane(), foreign] as never);
    const result = await closePanes(closeInput({ all: true, includeOtherProjects: true }));
    expect(result).toMatchObject({ ok: true, data: { scope: 'all-projects', otherProjectPaneCount: 0 } });
    expect(result.ok === true && result.data.closed.map((entry) => entry.sessionId)).toEqual([
      CALLER_SESSION,
      'sess-c',
    ]);
  });

  describe("a Design agent's hidden page (#1517)", () => {
    const DESIGNER = designAgentBrowserOwner(CALLER_TASK);
    const designerPage = offscreenSurface({ sessionId: 'lane_design01', taskId: DESIGNER });

    beforeEach(() => {
      vi.mocked(browserPaneRegistry.listForProject).mockReturnValue({
        panes: [pane(), designerPage],
        otherProjectPaneCount: 2,
        unknownProjectPaneCount: 0,
      } as never);
      vi.mocked(browserPaneRegistry.list).mockReturnValue([pane(), designerPage] as never);
    });

    it("a Designer's `all` closes its own page only, and names that scope", async () => {
      // Red before: `all` from the Designer closed the task's pane too.
      const result = await closePanes(closeInput({ callerTaskId: DESIGNER, all: true, includeOtherProjects: true }));

      // The other projects' panes were not swept, though `includeOtherProjects` asked.
      expect(result).toMatchObject({ ok: true, data: { scope: 'own-surface', otherProjectPaneCount: 2 } });
      expect(browserPaneRegistry.listForProject).toHaveBeenCalledWith(PROJECT, DESIGNER);
      expect(result.ok === true && result.data.closed.map((entry) => entry.sessionId)).toEqual(['lane_design01']);
      expect(closeDesignBrowser).toHaveBeenCalledWith(CALLER_TASK);
      expect(destroyLane).not.toHaveBeenCalled();
      expect(sent).toEqual([]);
      expect(browserPaneRegistry.markDeliberateClose).not.toHaveBeenCalled();
    });

    it("another caller's `all` leaves a Designer's page open under its turn", async () => {
      const result = await closePanes(closeInput({ all: true }));

      expect(result.ok === true && result.data.closed.map((entry) => entry.sessionId)).toEqual([CALLER_SESSION]);
      expect(result).toMatchObject({ ok: true, data: { otherProjectPaneCount: 2 } });
      expect(browserPaneRegistry.listForProject).toHaveBeenCalledWith(PROJECT, CALLER_TASK);
      expect(closeDesignBrowser).not.toHaveBeenCalled();
      expect(sent[0]).toMatchObject({ channel: IPC.BROWSER_PANE_CLOSE_REQUEST, args: [PROJECT, [CALLER_TASK]] });
    });

    it("another caller's `all` across every project leaves a Designer's page open too", async () => {
      // This sweep reads every registered surface, not the listing that already hides the page.
      const result = await closePanes(closeInput({ all: true, includeOtherProjects: true }));

      expect(browserPaneRegistry.list).toHaveBeenCalled();
      expect(result.ok === true && result.data.closed.map((entry) => entry.sessionId)).toEqual([CALLER_SESSION]);
      expect(closeDesignBrowser).not.toHaveBeenCalled();
      expect(destroyLane).not.toHaveBeenCalled();
    });
  });

  it('reports a pane that did not close as skipped rather than claiming success', async () => {
    // A renderer that never acted on the push leaves its pane registered, and
    // main cannot tell that from a close still landing.
    const other = pane({ sessionId: 'sess-b', taskId: 'task-2' });
    vi.mocked(browserPaneRegistry.listForProject).mockReturnValue({
      panes: [pane(), other],
      otherProjectPaneCount: 0,
      unknownProjectPaneCount: 0,
    } as never);
    vi.mocked(browserPaneRegistry.waitForPanesGone).mockResolvedValue(['sess-b'] as never);

    const result = await closePanes(closeInput({ all: true }));
    expect(result.ok === true && result.data.closed.map((entry) => entry.sessionId)).toEqual([CALLER_SESSION]);
    expect(result.ok === true && result.data.skipped.map((entry) => entry.sessionId)).toEqual(['sess-b']);
  });

  it('succeeds with an empty result when there is nothing open', async () => {
    vi.mocked(browserPaneRegistry.listForProject).mockReturnValue({
      panes: [],
      otherProjectPaneCount: 0,
      unknownProjectPaneCount: 0,
    } as never);
    const result = await closePanes(closeInput({ all: true }));
    expect(result).toMatchObject({ ok: true, data: { closed: [], skipped: [] } });
    expect(sent).toEqual([]);
  });

  it('refuses with app-not-ready when the app has no host installed yet, once there is something to close', async () => {
    // The empty-result path above returns ok before ever reading the host, so
    // it cannot exercise this refusal - it needs a non-empty target list first.
    setBrowserPaneOpenerHost(() => null);
    const result = await closePanes(closeInput({ all: true }));
    expect(result).toMatchObject({ ok: false, error: { kind: 'app-not-ready' } });
  });

  it('refuses with app-not-ready when the close push has no live window to send to', async () => {
    installHost({ send: () => false });
    const result = await closePanes(closeInput({ all: true }));
    expect(result).toMatchObject({ ok: false, error: { kind: 'app-not-ready' } });
  });

  describe('detached windows', () => {
    /** Records the order of the close push and the window closes. */
    let order: string[] = [];
    const closedWindowCalls: { projectId: string; taskId: string }[] = [];

    /**
     * `closableTaskIds` is the subset whose window is still there when the close
     * lands. A window the user closed between the check and the close reports
     * false, as the real host does.
     */
    function installDetachedHost(detachedTaskIds: string[], closableTaskIds: string[] = detachedTaskIds): void {
      installHost({
        send: (channel, ...args) => {
          order.push('close-request');
          sent.push({ channel, args });
          return true;
        },
        hasDetachedWindow: (_projectId, taskId) => detachedTaskIds.includes(taskId),
        closeDetachedWindow: (projectId, taskId) => {
          order.push(`close-window:${taskId}`);
          closedWindowCalls.push({ projectId, taskId });
          return closableTaskIds.includes(taskId);
        },
      });
    }

    beforeEach(() => {
      order = [];
      closedWindowCalls.length = 0;
    });

    it("closes the caller's own detached window on a bare call even when nothing registered in it", async () => {
      // The shape a detach that never mounted its pane left behind: an OS
      // window on screen and no surface for it in the registry, so the target
      // lookup finds nothing. Refusing `no-pane-open` there left the user's
      // window open with no tool able to reach it.
      installDetachedHost([CALLER_TASK]);
      vi.mocked(browserPaneRegistry.resolveTarget).mockReturnValue({
        ok: false,
        kind: 'no-pane-open',
        detail: 'none',
      } as never);

      const result = await closePanes(closeInput());

      expect(result).toMatchObject({
        ok: true,
        data: { closed: [], closedWindows: [{ projectId: PROJECT, taskId: CALLER_TASK }], skipped: [] },
      });
      expect(sent[0]).toMatchObject({ channel: IPC.BROWSER_PANE_CLOSE_REQUEST, args: [PROJECT, [CALLER_TASK]] });
      expect(vi.mocked(forgetAgentControl).mock.calls).toEqual([[PROJECT, CALLER_TASK]]);
    });

    it('clears the reason of a detached window that has no pane entry', async () => {
      setBrowserPaneReason(CALLER_TASK, { purpose: 'for-user', reason: 'showing the app', sessionId: CALLER_SESSION });
      installDetachedHost([CALLER_TASK]);
      vi.mocked(browserPaneRegistry.resolveTarget).mockReturnValue({
        ok: false,
        kind: 'no-pane-open',
        detail: 'none',
      } as never);

      const result = await closePanes(closeInput());

      expect(result).toMatchObject({ ok: true, data: { closed: [], closedWindows: [{ taskId: CALLER_TASK }] } });
      expect(getBrowserPaneReason(CALLER_TASK)).toBeNull();
    });

    it('clears the open flag BEFORE closing the window, so the close does not turn into a dock', async () => {
      // Closing a detached window is a dock: with the task's open flag still
      // set, the in-app pane mounts again and the browser comes back instead of
      // going away.
      installDetachedHost([CALLER_TASK]);
      vi.mocked(browserPaneRegistry.resolveTarget).mockReturnValue({
        ok: false,
        kind: 'no-pane-open',
        detail: 'none',
      } as never);

      await closePanes(closeInput());

      expect(order).toEqual(['close-request', `close-window:${CALLER_TASK}`]);
    });

    it('closes the window as well as the lane a bare call resolved', async () => {
      // close_pane used to report the hand-off lane closed while the detached
      // window stayed open.
      installDetachedHost([CALLER_TASK]);
      vi.mocked(browserPaneRegistry.list).mockReturnValue([offscreenSurface()] as never);
      vi.mocked(browserPaneRegistry.resolveTarget).mockReturnValue({
        ok: true,
        entry: { sessionId: 'lane_standin1' },
      } as never);

      const result = await closePanes(closeInput());

      expect(result.ok === true && result.data.closed.map((entry) => entry.sessionId)).toEqual(['lane_standin1']);
      expect(result.ok === true && result.data.closedWindows).toEqual([{ projectId: PROJECT, taskId: CALLER_TASK }]);
      expect(order).toEqual(['close-request', `close-window:${CALLER_TASK}`]);
    });

    it('closes a pane that lives in a detached window by closing the window, not by skipping it', async () => {
      const detachedPane = pane({ sessionId: 'pane_detached', taskId: 'task-2' });
      vi.mocked(browserPaneRegistry.listForProject).mockReturnValue({
        panes: [pane(), detachedPane],
        otherProjectPaneCount: 0,
        unknownProjectPaneCount: 0,
      } as never);
      installDetachedHost(['task-2']);

      const result = await closePanes(closeInput({ all: true }));

      expect(closedWindowCalls).toEqual([{ projectId: PROJECT, taskId: 'task-2' }]);
      expect(result.ok === true && result.data.closed.map((entry) => entry.sessionId)).toEqual([
        CALLER_SESSION,
        'pane_detached',
      ]);
      expect(result.ok === true && result.data.skipped).toEqual([]);
      expect(browserPaneRegistry.markDeliberateClose).toHaveBeenCalledWith([CALLER_SESSION, 'pane_detached']);
    });

    it('does not report a window whose close found nothing to close', async () => {
      // The window was there when the call looked and gone when it closed (the
      // user closed it first). The close was still requested, but reporting the
      // window as closed by this call would claim an action that never happened.
      installDetachedHost([CALLER_TASK], []);
      vi.mocked(browserPaneRegistry.resolveTarget).mockReturnValue({
        ok: false,
        kind: 'no-pane-open',
        detail: 'none',
      } as never);

      const result = await closePanes(closeInput());

      expect(result).toMatchObject({ ok: true, data: { closed: [], closedWindows: [], skipped: [] } });
      // The push and the close attempt both still went out.
      expect(sent[0]).toMatchObject({ channel: IPC.BROWSER_PANE_CLOSE_REQUEST, args: [PROJECT, [CALLER_TASK]] });
      expect(order).toEqual(['close-request', `close-window:${CALLER_TASK}`]);
    });

    it('reports only the windows that actually closed when one of two is already gone', async () => {
      // Two panes in two detached windows; only task-2's window is still there to
      // close. The filter has to keep the one that closed, not drop or keep both.
      const detachedPane = pane({ sessionId: 'pane_detached', taskId: 'task-2' });
      vi.mocked(browserPaneRegistry.listForProject).mockReturnValue({
        panes: [pane(), detachedPane],
        otherProjectPaneCount: 0,
        unknownProjectPaneCount: 0,
      } as never);
      installDetachedHost([CALLER_TASK, 'task-2'], ['task-2']);

      const result = await closePanes(closeInput({ all: true }));

      expect(closedWindowCalls).toEqual([
        { projectId: PROJECT, taskId: CALLER_TASK },
        { projectId: PROJECT, taskId: 'task-2' },
      ]);
      expect(result.ok === true && result.data.closedWindows).toEqual([{ projectId: PROJECT, taskId: 'task-2' }]);
    });

    it('touches no window when none is open', async () => {
      installDetachedHost([]);
      vi.mocked(browserPaneRegistry.resolveTarget).mockReturnValue({
        ok: true,
        entry: { sessionId: CALLER_SESSION },
      } as never);

      const result = await closePanes(closeInput());

      expect(closedWindowCalls).toEqual([]);
      expect(result.ok === true && result.data.closedWindows).toEqual([]);
    });

    it('still refuses a bare call with no surface and no window', async () => {
      installDetachedHost([]);
      vi.mocked(browserPaneRegistry.resolveTarget).mockReturnValue({
        ok: false,
        kind: 'no-pane-open',
        detail: 'none',
      } as never);

      const result = await closePanes(closeInput());

      expect(result).toMatchObject({ ok: false, error: { kind: 'no-pane-open' } });
      expect(sent).toEqual([]);
    });

    it("does not reach the caller's window when the call named another target", async () => {
      // Only the implicit default means "my own browser". A call that named a
      // sibling's handle closes that, and nothing of the caller's.
      installDetachedHost([CALLER_TASK]);
      vi.mocked(browserPaneRegistry.resolveTarget).mockReturnValue({
        ok: false,
        kind: 'no-pane-open',
        detail: 'none',
      } as never);

      const result = await closePanes(closeInput({ sessionId: 'pane_sibling' }));

      expect(result).toMatchObject({ ok: false, error: { kind: 'no-pane-open' } });
      expect(closedWindowCalls).toEqual([]);
    });
  });
});

describe('openPaneForCallerTask for a Command Terminal caller', () => {
  // A Command Terminal's surface is keyed by its slot's owner key, which names
  // no task row. The opener must check the slot's live terminal instead of the
  // task table (where the key would answer task-not-found), and push the key so
  // the Command Terminal bridge, not the task-detail one, opens it.
  const OWNER = commandTerminalBrowserOwner(PROJECT, 'slot-1');
  const terminalInput = (url?: string) => ({ ...openInput(url), callerTaskId: OWNER });

  beforeEach(() => {
    vi.clearAllMocks();
    clearAllBrowserPaneReasons();
    sent = [];
    laneExistsForTask = false;
    vi.mocked(browserPaneRegistry.getByTaskId).mockReturnValue([]);
    vi.mocked(validateNavigationUrl).mockImplementation((url: string) => ({ ok: true, url }) as never);
    vi.mocked(capabilityGate).mockReturnValue(null);
    vi.mocked(browserUrlStore.get).mockReturnValue(null);
  });

  it('opens on the live terminal, never asking the task table, and pushes the owner key', async () => {
    const taskExists = vi.fn(() => false);
    const commandTerminalLive = vi.fn(() => true);
    installHost({ taskExists, commandTerminalLive });
    vi.mocked(browserPaneRegistry.waitForLivePane).mockResolvedValue(pane({ taskId: OWNER }) as never);

    await openPaneForCallerTask(terminalInput('http://localhost:5173'));

    expect(taskExists).not.toHaveBeenCalled();
    expect(commandTerminalLive).toHaveBeenCalledWith(PROJECT, 'slot-1');
    expect(browserUrlStore.set).toHaveBeenCalledWith('/projects/app', OWNER, 'http://localhost:5173');
    expect(sent).toEqual([{ channel: IPC.BROWSER_PANE_OPEN_REQUEST, args: [PROJECT, OWNER, 'for-user'] }]);
  });

  it('refuses before any push when the slot runs no terminal', async () => {
    installHost({ taskExists: () => true, commandTerminalLive: () => false });

    const result = await openPaneForCallerTask(terminalInput('http://localhost:5173'));

    expect(result).toMatchObject({ ok: false, error: { kind: 'command-terminal-not-running' } });
    expect(sent).toEqual([]);
    expect(browserUrlStore.set).not.toHaveBeenCalled();
  });

  it('tells a connection with no caller what to say, and names no other browser', async () => {
    installHost();
    const result = await openPaneForCallerTask({ ...openInput('http://localhost:5173'), callerTaskId: undefined });
    expect(result.ok).toBe(false);
    const detail = result.ok ? '' : result.error.detail;
    // The old text sent an agent with no task to the user's Chrome extension.
    expect(detail).toContain('Do not use another browser');
    expect(detail).not.toMatch(/task's Browser pane/);
  });
});
