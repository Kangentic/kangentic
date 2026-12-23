/**
 * The pane opener host that `registerBrowserHandlers` installs in
 * src/main/ipc/handlers/browser.ts: detached windows, saved URLs, served builds
 * and the unregistered-guest check.
 *
 * `closePanes` (and through it `kangentic_browser_close_pane`) reaches a task's
 * detached Browser window only through two host callbacks, and
 * browser-pane-opener.test.ts stubs both, so nothing else proves the real ones
 * ask the right window manager question. Three properties matter:
 *   - both address the BROWSER pop-out of the explicit (projectId, taskId) they
 *     are handed, never another surface kind and never the ambient project;
 *   - `closeDetachedWindow` reports false, without closing, when no window is
 *     open, so `closePanes` does not list a window it never closed;
 *   - it reports true only after it actually asked for the close.
 *
 * Strategy mirrors browser-offscreen-close-handler.test.ts: mock electron and the
 * collaborators, register the handlers against a fake context, and read the host
 * back out through the opener's `setBrowserPaneOpenerHost` seam.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { BrowserPaneOpenerHost } from '../../src/main/browser/browser-pane-opener';

const { openerHost, popOutHas, popOutClose, forgetDesignBrowserMock, servedBuildForMock, hasUnregisteredGuestMock } = vi.hoisted(() => ({
  openerHost: { read: null as (() => BrowserPaneOpenerHost | null) | null },
  popOutHas: vi.fn(),
  popOutClose: vi.fn(),
  forgetDesignBrowserMock: vi.fn(),
  servedBuildForMock: vi.fn(),
  hasUnregisteredGuestMock: vi.fn(),
}));
vi.mock('../../src/main/browser/unregistered-guest', () => ({ hasUnregisteredGuest: hasUnregisteredGuestMock }));

vi.mock('../../src/main/browser/design-browser', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/browser/design-browser')>()),
  forgetDesignBrowser: forgetDesignBrowserMock,
}));
vi.mock('../../src/main/design-serve/design-serve', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/design-serve/design-serve')>()),
  servedBuildFor: servedBuildForMock,
}));

vi.mock('electron', () => ({
  app: {
    getVersion: vi.fn(() => '0.0.0'),
    getPath: vi.fn(() => '/mock/userData'),
  },
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  session: { fromPartition: vi.fn() },
  webContents: { fromId: vi.fn() },
  Notification: { isSupported: vi.fn(() => false) },
  dialog: { showOpenDialog: vi.fn() },
  shell: { openPath: vi.fn(), openExternal: vi.fn() },
}));

// The opener is the seam: capture the reader the handlers install instead of
// running the opener, which has its own suite.
vi.mock('../../src/main/browser/browser-pane-opener', () => ({
  setBrowserPaneOpenerHost: (reader: () => BrowserPaneOpenerHost | null) => {
    openerHost.read = reader;
  },
  offscreenSurfaceUrl: vi.fn(() => null),
}));

vi.mock('../../src/main/pop-out/pop-out-window-manager', () => ({
  popOutWindowManager: {
    has: (...args: unknown[]) => popOutHas(...args),
    close: (...args: unknown[]) => popOutClose(...args),
  },
}));

vi.mock('../../src/main/pop-out/window-broadcast', () => ({ broadcast: vi.fn() }));
vi.mock('../../src/main/browser/browser-url-store', () => ({
  browserUrlStore: { get: vi.fn(() => null), set: vi.fn(), clear: vi.fn() },
}));
vi.mock('../../src/main/browser/browser-pane-registry', () => ({
  browserPaneRegistry: {
    // The crashed-surfaces push re-reads the map on every membership change.
    onMembershipChange: vi.fn(),
    register: vi.fn(),
    unregisterByWebContentsId: vi.fn(),
    setVisibility: vi.fn(),
    getByTaskId: vi.fn(() => []),
  },
}));
vi.mock('../../src/main/browser/browser-lane-handoff', () => ({ installLaneHandoff: vi.fn() }));
vi.mock('../../src/main/browser/browser-lane-manager', () => ({
  destroyLane: vi.fn(),
  offscreenSurfaces: vi.fn(() => []),
  setLaneChangeListener: vi.fn(),
  setLaneClosedItselfListener: vi.fn(),
}));

import { registerBrowserHandlers } from '../../src/main/ipc/handlers/browser';
import { setLaneClosedItselfListener } from '../../src/main/browser/browser-lane-manager';
import { browserUrlStore } from '../../src/main/browser/browser-url-store';

/** An open project that is deliberately NOT the one the host is asked about. */
const AMBIENT_PROJECT_ID = 'proj-ambient';
const PROJECT_ID = 'proj-other';
const TASK_ID = 'task-9';

const AMBIENT_PROJECT_PATH = '/mock/browser-host-wiring';

function installedHost(contextOverrides: Record<string, unknown> = {}): BrowserPaneOpenerHost {
  const context = {
    currentProjectId: AMBIENT_PROJECT_ID,
    currentProjectPath: AMBIENT_PROJECT_PATH,
    projectRepo: { getById: vi.fn(() => null) },
    ...contextOverrides,
    configManager: { loadProjectOverrides: vi.fn(() => null) },
    sessionManager: { hasLiveSessionForTask: vi.fn(() => false), on: vi.fn() },
    mainWindow: { isDestroyed: () => false, webContents: { send: vi.fn() } },
  };
  registerBrowserHandlers(context as unknown as Parameters<typeof registerBrowserHandlers>[0]);
  const host = openerHost.read?.();
  if (!host) throw new Error('registerBrowserHandlers did not install an opener host');
  return host;
}

describe('opener host detached-window wiring', () => {
  beforeEach(() => {
    openerHost.read = null;
    popOutHas.mockReset();
    popOutClose.mockReset();
  });

  describe('hasDetachedWindow', () => {
    it("asks the window manager about the task's browser window and relays the answer", () => {
      const host = installedHost();

      popOutHas.mockReturnValue(true);
      expect(host.hasDetachedWindow(PROJECT_ID, TASK_ID)).toBe(true);
      popOutHas.mockReturnValue(false);
      expect(host.hasDetachedWindow(PROJECT_ID, TASK_ID)).toBe(false);

      // The explicit ids, not the ambient project, and the browser surface kind.
      expect(popOutHas).toHaveBeenCalledWith('browser', { projectId: PROJECT_ID, taskId: TASK_ID });
      expect(popOutHas).not.toHaveBeenCalledWith('browser', { projectId: AMBIENT_PROJECT_ID, taskId: TASK_ID });
      expect(popOutClose).not.toHaveBeenCalled();
    });
  });

  describe('closeDetachedWindow', () => {
    it('closes the task browser window and reports true when one is open', () => {
      popOutHas.mockReturnValue(true);
      const host = installedHost();

      expect(host.closeDetachedWindow(PROJECT_ID, TASK_ID)).toBe(true);

      expect(popOutHas).toHaveBeenCalledWith('browser', { projectId: PROJECT_ID, taskId: TASK_ID });
      expect(popOutClose).toHaveBeenCalledTimes(1);
      expect(popOutClose).toHaveBeenCalledWith('browser', { projectId: PROJECT_ID, taskId: TASK_ID });
    });

    it('reports false and closes nothing when no window is open', () => {
      // closePanes lists a window as closed only when this returns true, so a
      // blind close here would report a window the call never touched.
      popOutHas.mockReturnValue(false);
      const host = installedHost();

      expect(host.closeDetachedWindow(PROJECT_ID, TASK_ID)).toBe(false);

      expect(popOutHas).toHaveBeenCalledWith('browser', { projectId: PROJECT_ID, taskId: TASK_ID });
      expect(popOutClose).not.toHaveBeenCalled();
    });
  });

  // The real check reads Electron's guests; the host only has to hand it the right owner.
  describe('hasUnregisteredGuest', () => {
    beforeEach(() => {
      hasUnregisteredGuestMock.mockReset();
    });

    it.each([true, false])('asks with the project then the owner key and relays %s', (answer) => {
      hasUnregisteredGuestMock.mockReturnValue(answer);
      const host = installedHost();

      expect(host.hasUnregisteredGuest(PROJECT_ID, TASK_ID)).toBe(answer);

      expect(hasUnregisteredGuestMock).toHaveBeenCalledTimes(1);
      expect(hasUnregisteredGuestMock).toHaveBeenCalledWith(PROJECT_ID, TASK_ID);
    });
  });

  // A page that closed itself forgets its saved URL (decision 49). The host
  // must clear exactly that owner's entry, under the path of the project the
  // surface belongs to, which is not necessarily the open one.
  describe('forgetSavedUrl', () => {
    beforeEach(() => {
      vi.mocked(browserUrlStore.clear).mockClear();
    });

    it("clears that owner's saved URL under the open project's path", () => {
      const host = installedHost({ currentProjectId: PROJECT_ID });

      host.forgetSavedUrl(PROJECT_ID, TASK_ID);

      expect(browserUrlStore.clear).toHaveBeenCalledTimes(1);
      expect(browserUrlStore.clear).toHaveBeenCalledWith(AMBIENT_PROJECT_PATH, TASK_ID);
    });

    it("clears under another project's path when the surface is not the open project's", () => {
      const getById = vi.fn(() => ({ path: '/mock/other-project' }));
      const host = installedHost({ projectRepo: { getById } });

      host.forgetSavedUrl(PROJECT_ID, TASK_ID);

      expect(getById).toHaveBeenCalledWith(PROJECT_ID);
      expect(browserUrlStore.clear).toHaveBeenCalledTimes(1);
      expect(browserUrlStore.clear).toHaveBeenCalledWith('/mock/other-project', TASK_ID);
      expect(browserUrlStore.clear).not.toHaveBeenCalledWith(AMBIENT_PROJECT_PATH, TASK_ID);
    });

    it('clears nothing when the project does not resolve', () => {
      // The repo knows no such project, and the id is not the open one.
      const host = installedHost({ projectRepo: { getById: vi.fn(() => null) } });

      host.forgetSavedUrl(PROJECT_ID, TASK_ID);

      expect(browserUrlStore.clear).not.toHaveBeenCalled();
    });
  });

  // An offscreen page closed for being idle leaves its address where the next open reads it (#1518).
  describe('saveUrl', () => {
    let otherProjectPath: string;

    beforeEach(() => {
      vi.mocked(browserUrlStore.set).mockClear();
      otherProjectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'browser-opener-host-'));
    });

    afterEach(() => {
      fs.rmSync(otherProjectPath, { recursive: true, force: true });
    });

    it("saves under the page's own project, not the open one", () => {
      const host = installedHost({ projectRepo: { getById: vi.fn(() => ({ path: otherProjectPath })) } });
      host.saveUrl(PROJECT_ID, TASK_ID, 'http://localhost:4200/');
      expect(browserUrlStore.set).toHaveBeenCalledTimes(1);
      expect(browserUrlStore.set).toHaveBeenCalledWith(otherProjectPath, TASK_ID, 'http://localhost:4200/');
    });

    // The store makes the folders it writes into, so a save would bring a deleted project's folder back.
    it('saves nothing for a project whose folder is gone', () => {
      const missing = path.join(otherProjectPath, 'moved-away');
      const host = installedHost({ projectRepo: { getById: vi.fn(() => ({ path: missing })) } });
      host.saveUrl(PROJECT_ID, TASK_ID, 'http://localhost:4200/');
      expect(browserUrlStore.set).not.toHaveBeenCalled();
    });

    it('saves nothing when the project does not resolve', () => {
      const host = installedHost({ projectRepo: { getById: vi.fn(() => null) } });
      host.saveUrl(PROJECT_ID, TASK_ID, 'http://localhost:4200/');
      expect(browserUrlStore.set).not.toHaveBeenCalled();
    });
  });

  describe('savedUrl', () => {
    it("reads the named project's store, not the open one's", () => {
      vi.mocked(browserUrlStore.get).mockReturnValueOnce('http://localhost:4200/');
      const host = installedHost({ projectRepo: { getById: vi.fn(() => ({ path: '/mock/other-project' })) } });
      expect(host.savedUrl(PROJECT_ID, TASK_ID)).toBe('http://localhost:4200/');
      expect(browserUrlStore.get).toHaveBeenLastCalledWith('/mock/other-project', TASK_ID);
    });
  });

  // A Designer's page that closed itself must not be opened at that address again.
  describe('the closed-itself lane listener', () => {
    function installedListener(): (ownerKey: string) => void {
      vi.mocked(setLaneClosedItselfListener).mockClear();
      forgetDesignBrowserMock.mockReset();
      installedHost();
      const listener = vi.mocked(setLaneClosedItselfListener).mock.calls.at(-1)?.[0];
      if (!listener) throw new Error('registerBrowserHandlers set no closed-itself listener');
      return listener;
    }

    it("forgets the Design agent's browser for its owner key, by task id", () => {
      installedListener()(`design-agent::${TASK_ID}`);

      expect(forgetDesignBrowserMock).toHaveBeenCalledTimes(1);
      expect(forgetDesignBrowserMock).toHaveBeenCalledWith(TASK_ID);
    });

    it("does nothing for a task's own surface", () => {
      installedListener()(TASK_ID);

      expect(forgetDesignBrowserMock).not.toHaveBeenCalled();
    });
  });

  // A Designer is sent to the served build only once it answers.
  describe('served build lookups', () => {
    const SERVED_URL = 'http://localhost:4321/';

    beforeEach(() => {
      servedBuildForMock.mockReset();
    });

    it.each([
      { state: 'ready', url: SERVED_URL, starting: false },
      { state: 'starting', url: null, starting: true },
      { state: 'failed', url: null, starting: false },
      { state: null, url: null, starting: false },
    ])('a build that is $state gives url $url and starting $starting', ({ state, url, starting }) => {
      servedBuildForMock.mockReturnValue(state === null ? null : { taskId: TASK_ID, url: SERVED_URL, state });
      const host = installedHost();

      expect(host.designServedUrl(TASK_ID)).toBe(url);
      expect(host.designServeIsStarting(TASK_ID)).toBe(starting);
      expect(servedBuildForMock).toHaveBeenCalledWith(TASK_ID);
    });
  });
});
