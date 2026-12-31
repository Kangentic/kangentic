import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import path from 'node:path';

const mocks = vi.hoisted(() => ({
  electronMock: {
    app: { isPackaged: true, getVersion: () => '0.42.0', on: vi.fn() },
    BrowserWindow: class {},
    ipcMain: { handle: vi.fn() },
    // The release history's GitHub fetch.
    net: { fetch: vi.fn() },
    // Electron's own updater (Squirrel.Mac), whose update-downloaded ends a
    // block for disk space on macOS.
    autoUpdater: { on: vi.fn() },
  },
  historyReport: vi.fn(),
  autoUpdaterMock: {
    on: vi.fn(),
    checkForUpdates: vi.fn(),
    downloadUpdate: vi.fn(),
    quitAndInstall: vi.fn(),
    autoDownload: true,
    autoInstallOnAppQuit: false,
    disableDifferentialDownload: false,
  },
  trackEventMock: vi.fn(),
  existsSyncMock: vi.fn(),
  // The pacman database as a test wants it, or null for a host with none.
  // A null value is an entry whose files list cannot be read.
  pacmanDatabase: null as Record<string, string | null> | null,
}));

vi.mock('electron', () => mocks.electronMock);
vi.mock('electron-updater', () => ({ autoUpdater: mocks.autoUpdaterMock }));
vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: mocks.trackEventMock,
  sanitizeErrorMessage: (input: string) => input,
}));
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  const pacmanRoot = '/var/lib/pacman/local';
  const missingDatabase = (): Error =>
    Object.assign(new Error(`ENOENT: ${pacmanRoot}`), { code: 'ENOENT' });
  return {
    ...actual,
    existsSync: mocks.existsSyncMock,
    readdirSync: (target: string, ...rest: unknown[]) => {
      if (target !== pacmanRoot) {
        return (actual.readdirSync as (...args: unknown[]) => unknown)(target, ...rest);
      }
      if (mocks.pacmanDatabase === null) throw missingDatabase();
      return Object.keys(mocks.pacmanDatabase);
    },
    readFileSync: (target: string, ...rest: unknown[]) => {
      if (!String(target).startsWith(`${pacmanRoot}/`)) {
        return (actual.readFileSync as (...args: unknown[]) => unknown)(target, ...rest);
      }
      const entryName = String(target).slice(pacmanRoot.length + 1).replace(/\/files$/, '');
      const filesList = mocks.pacmanDatabase?.[entryName];
      if (filesList === undefined || filesList === null) throw missingDatabase();
      return filesList;
    },
  };
});
// Only the release history's reporter is swapped, so a test can see what it is
// handed. Every other chokepoint keeps the real one.
vi.mock('../../src/main/analytics/handled-report', async () => {
  const actual = await vi.importActual<typeof import('../../src/main/analytics/handled-report')>(
    '../../src/main/analytics/handled-report',
  );
  return {
    ...actual,
    createChokepointReporter: (source: string, options?: Parameters<typeof actual.createChokepointReporter>[1]) =>
      source === 'updater_history'
        ? ({ report: mocks.historyReport } as unknown as ReturnType<typeof actual.createChokepointReporter>)
        : actual.createChokepointReporter(source, options),
  };
});

import * as fs from 'fs';
import {
  initUpdater,
  isKangenticPackageEntry,
  isOwnedByPacman,
  pacmanFilesListDirectory,
  updaterLogger,
} from '../../src/main/updater';
import { RESTART_SETTLE_MS } from '../../src/main/updater-restart-waiter';
import { patchUpdateInstallRecord, readUpdateInstallRecord } from '../../src/main/update-install-record';
import { IPC } from '../../src/shared/ipc-channels';
import { filterBreadcrumb } from '../../src/shared/error-reporting/sentry-breadcrumbs';

// Only populated on the full-wiring path (packaged + manifest present), where
// initUpdater assigns this window as `updaterWindow` and later sends the
// normalized update-downloaded payload through it.
const fakeWindowSend = vi.fn();
const fakeWindow = {
  isDestroyed: () => false,
  webContents: { send: fakeWindowSend },
} as unknown as Electron.BrowserWindow;

/**
 * A build that cannot update itself still answers every invoke the Updates page
 * makes, or each would reject with `No handler registered`. The status answers
 * `supported: false`; a check and a Cancel do nothing, and Restart to update
 * says it is unavailable.
 */
function expectNoOpHandlers(): void {
  const handlerCalls = mocks.electronMock.ipcMain.handle.mock.calls;
  const handlers = new Map(handlerCalls.map((call) => [call[0], call[1] as () => unknown]));
  expect([...handlers.keys()].sort()).toEqual([
    IPC.UPDATE_CANCEL_INSTALL,
    IPC.UPDATE_CHECK,
    IPC.UPDATE_GET_STATUS,
    IPC.UPDATE_INSTALL,
    IPC.UPDATE_RELEASE_HISTORY,
  ].sort());
  for (const channel of [IPC.UPDATE_CHECK, IPC.UPDATE_CANCEL_INSTALL]) {
    expect(handlers.get(channel)?.()).toBeUndefined();
  }
  expect(handlers.get(IPC.UPDATE_INSTALL)?.()).toBe('unavailable');
  expect(handlers.get(IPC.UPDATE_GET_STATUS)?.()).toMatchObject({ supported: false });
}

/** The status payloads pushed to the main window, in order. */
function statusPushes(): Array<Record<string, unknown>> {
  return fakeWindowSend.mock.calls
    .filter((call) => call[0] === IPC.UPDATE_STATUS)
    .map((call) => call[1] as Record<string, unknown>);
}

describe('initUpdater manifest guard', () => {
  const originalResourcesPath = process.resourcesPath;
  const originalPlatform = process.platform;

  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(process, 'resourcesPath', {
      value: '/fake/resources',
      configurable: true,
    });
    // Pin the platform so CI (ubuntu) and a Windows dev host exercise the
    // same wiring path. Linux is no longer short-circuited (see the Linux
    // describe block below), but it does take a different autoInstallOnAppQuit
    // branch, so the shared cases must not depend on the host OS.
    Object.defineProperty(process, 'platform', {
      value: 'win32',
      configurable: true,
    });
    mocks.electronMock.app.isPackaged = true;
    mocks.electronMock.ipcMain.handle.mockReset();
    mocks.autoUpdaterMock.on.mockReset();
    mocks.electronMock.autoUpdater.on.mockReset();
    mocks.autoUpdaterMock.checkForUpdates.mockReset();
    mocks.autoUpdaterMock.autoDownload = true;
    mocks.autoUpdaterMock.autoInstallOnAppQuit = false;
    mocks.autoUpdaterMock.disableDifferentialDownload = false;
    mocks.trackEventMock.mockReset();
    mocks.existsSyncMock.mockReset();
    fakeWindowSend.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(process, 'resourcesPath', {
      value: originalResourcesPath,
      configurable: true,
    });
    Object.defineProperty(process, 'platform', {
      value: originalPlatform,
      configurable: true,
    });
  });

  it('registers no-op IPC handlers and skips wiring when manifest is missing', () => {
    mocks.existsSyncMock.mockReturnValue(false);

    initUpdater(fakeWindow);

    expectNoOpHandlers();

    expect(mocks.autoUpdaterMock.on).not.toHaveBeenCalled();
    expect(mocks.autoUpdaterMock.autoDownload).toBe(true);

    vi.advanceTimersByTime(60_000);
    expect(mocks.autoUpdaterMock.checkForUpdates).not.toHaveBeenCalled();

    expect(mocks.trackEventMock).toHaveBeenCalledTimes(1);
    expect(mocks.trackEventMock).toHaveBeenCalledWith('app_error', {
      source: 'updater',
      message: 'missing_manifest',
    });
  });

  it('runs full wiring when manifest is present', () => {
    mocks.existsSyncMock.mockReturnValue(true);

    initUpdater(fakeWindow);

    const onEvents = mocks.autoUpdaterMock.on.mock.calls.map((call) => call[0]).sort();
    expect(onEvents).toEqual(['checking-for-update', 'error', 'update-available', 'update-downloaded', 'update-not-available']);

    expect(mocks.autoUpdaterMock.autoDownload).toBe(false);
    expect(mocks.autoUpdaterMock.autoInstallOnAppQuit).toBe(true);
    // The tagged logger, so the Sentry breadcrumb policy keeps the library's
    // own lines (it drops untagged console output).
    expect((mocks.autoUpdaterMock as { logger?: unknown }).logger).toBe(updaterLogger);

    expect(mocks.trackEventMock).not.toHaveBeenCalled();
  });

  it('normalizes array-form release notes before pushing the ready status to the renderer', () => {
    mocks.existsSyncMock.mockReturnValue(true);

    initUpdater(fakeWindow);

    const updateDownloadedCall = mocks.autoUpdaterMock.on.mock.calls.find(
      (call) => call[0] === 'update-downloaded',
    );
    if (!updateDownloadedCall) throw new Error('update-downloaded handler was not registered');
    const updateDownloadedHandler = updateDownloadedCall[1] as (info: {
      version: string;
      releaseNotes: unknown;
    }) => void;

    // Array form (builder-util-runtime's ReleaseNoteInfo[]) proves
    // normalizeReleaseNotes actually runs rather than a raw passthrough -
    // a passthrough would forward the array itself, not the joined string.
    updateDownloadedHandler({
      version: '9.9.9',
      releaseNotes: [{ version: '9.9.9', note: 'x' }],
    });

    expect(statusPushes().at(-1)).toMatchObject({
      phase: 'ready',
      version: '9.9.9',
      releaseNotes: 'x',
    });
  });

  it('keeps the update version in the breadcrumb, because it is inside the template string', () => {
    // The Sentry breadcrumb policy (filterBreadcrumb) keeps only the first
    // string argument of a console line and drops every later string
    // argument. A two-argument console.log('[UPDATER] Update downloaded:',
    // info.version) would silently lose the version from the breadcrumb, so
    // the version has to live inside the tagged template string itself.
    mocks.existsSyncMock.mockReturnValue(true);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});

    try {
      initUpdater(fakeWindow);

      const updateDownloadedCall = mocks.autoUpdaterMock.on.mock.calls.find(
        (call) => call[0] === 'update-downloaded',
      );
      if (!updateDownloadedCall) throw new Error('update-downloaded handler was not registered');
      const updateDownloadedHandler = updateDownloadedCall[1] as (info: {
        version: string;
        releaseNotes: unknown;
      }) => void;

      updateDownloadedHandler({
        version: '9.9.9',
        releaseNotes: [{ version: '9.9.9', note: 'x' }],
      });

      const updateDownloadedLogCall = logSpy.mock.calls.find(
        (call) => typeof call[0] === 'string' && call[0].startsWith('[UPDATER] Update downloaded'),
      );
      if (!updateDownloadedLogCall) throw new Error('update-downloaded log line was not printed');

      // Rebuild the console breadcrumb the SDK would record from that spied
      // call, exactly as filterBreadcrumb receives it in production.
      const breadcrumb = filterBreadcrumb({
        category: 'console',
        level: 'log',
        message: updateDownloadedLogCall.map(String).join(' '),
        data: { arguments: updateDownloadedLogCall, logger: 'console' },
      });

      expect(breadcrumb?.message).toContain('9.9.9');
    } finally {
      logSpy.mockRestore();
    }
  });

  it('registers no-op IPC handlers and skips wiring on unpackaged builds', () => {
    mocks.electronMock.app.isPackaged = false;

    initUpdater(fakeWindow);

    expectNoOpHandlers();

    expect(mocks.existsSyncMock).not.toHaveBeenCalled();
    expect(mocks.autoUpdaterMock.on).not.toHaveBeenCalled();
    expect(mocks.trackEventMock).not.toHaveBeenCalled();
  });
});

/**
 * electron-updater logs through `autoUpdater.logger`, which defaults to the bare
 * console. The Sentry breadcrumb policy (src/shared/error-reporting/sentry-breadcrumbs.ts)
 * keeps `[electron-updater]` lines and always drops debug, so the tag and the
 * debug routing are what decide whether a line reaches the breadcrumb trail.
 */
describe('updaterLogger', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('tags every level and sends debug to console.debug', () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const debugSpy = vi.spyOn(console, 'debug').mockImplementation(() => {});

    updaterLogger.info('Checking for update');
    updaterLogger.warn('Cannot find blockmap');
    updaterLogger.error(new Error('Squirrel failed'));
    updaterLogger.debug?.('File has 12 changed blocks');

    expect(logSpy).toHaveBeenCalledWith('[electron-updater] Checking for update');
    expect(warnSpy).toHaveBeenCalledWith('[electron-updater] Cannot find blockmap');
    expect(errorSpy).toHaveBeenCalledWith('[electron-updater] Error: Squirrel failed');
    expect(debugSpy).toHaveBeenCalledWith('[electron-updater] File has 12 changed blocks');
  });

  /**
   * DESKTOP-24's second route. AppUpdater's constructor logs `error.stack`
   * through this logger before the app's own 'error' listener runs, whatever
   * that listener then decides, so a signed URL stays in the breadcrumb ring and
   * rides the next event even when the failure itself is suppressed. The policy
   * keeps URLs in a console line, so this assertion goes through it.
   */
  it('keeps a signed download URL out of the line and out of the breadcrumb it becomes', () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

    updaterLogger.error(
      'Error: Error: Cannot download "https://assets.example.test/app.zip?sig=fake&jwt=fake", status 618: Status text',
    );

    const line = errorSpy.mock.calls[0][0] as string;
    expect(line).toContain('https://assets.example.test/app.zip"');
    expect(line).not.toContain('sig=');
    expect(line).not.toContain('jwt=');

    const crumb = filterBreadcrumb({ category: 'console', level: 'error', data: { arguments: [line] } });
    expect(crumb?.message).toContain('status 618');
    expect(crumb?.message).not.toContain('sig=');
  });
});

/**
 * Linux used to be short-circuited alongside dev builds, on the belief that
 * deb/rpm had no in-place update path. It does: electron-updater ships
 * DebUpdater/RpmUpdater, its `autoUpdater` export selects one via the
 * `package-type` marker, and electron-builder writes that marker plus an
 * app-update.yml for every fpm target in its supportsAutoUpdate list
 * (["deb", "rpm", "pacman"]). These tests pin that Linux now wires up like
 * any other platform, and the one deliberate difference.
 */
describe('initUpdater on Linux', () => {
  const originalResourcesPath = process.resourcesPath;
  const originalPlatform = process.platform;

  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(process, 'resourcesPath', {
      value: '/fake/resources',
      configurable: true,
    });
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    mocks.electronMock.app.isPackaged = true;
    mocks.electronMock.ipcMain.handle.mockReset();
    mocks.autoUpdaterMock.on.mockReset();
    mocks.electronMock.autoUpdater.on.mockReset();
    mocks.autoUpdaterMock.checkForUpdates.mockReset();
    mocks.autoUpdaterMock.autoDownload = true;
    mocks.autoUpdaterMock.autoInstallOnAppQuit = false;
    mocks.autoUpdaterMock.disableDifferentialDownload = false;
    mocks.trackEventMock.mockReset();
    mocks.existsSyncMock.mockReset();
    fakeWindowSend.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(process, 'resourcesPath', {
      value: originalResourcesPath,
      configurable: true,
    });
    Object.defineProperty(process, 'platform', {
      value: originalPlatform,
      configurable: true,
    });
  });

  it('runs full wiring on a packaged Linux build', () => {
    mocks.existsSyncMock.mockReturnValue(true);

    initUpdater(fakeWindow);

    const onEvents = mocks.autoUpdaterMock.on.mock.calls.map((call) => call[0]).sort();
    expect(onEvents).toEqual(['checking-for-update', 'error', 'update-available', 'update-downloaded', 'update-not-available']);
    expect(mocks.autoUpdaterMock.autoDownload).toBe(false);
    expect(mocks.trackEventMock).not.toHaveBeenCalled();
  });

  it('schedules the periodic check on Linux', () => {
    mocks.existsSyncMock.mockReturnValue(true);

    initUpdater(fakeWindow);
    vi.advanceTimersByTime(5_000);

    expect(mocks.autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(1);
  });

  it('does NOT install on quit, unlike the other platforms', () => {
    // DebUpdater/RpmUpdater shell out to the package manager, which always
    // elevates. On the quit path that means a password prompt as the window
    // disappears, racing session teardown. The update stays staged for the
    // Updates page's explicit "Restart to update" instead.
    mocks.existsSyncMock.mockReturnValue(true);

    initUpdater(fakeWindow);

    expect(mocks.autoUpdaterMock.autoInstallOnAppQuit).toBe(false);
  });

  it('still honors the missing-manifest guard on Linux', () => {
    mocks.existsSyncMock.mockReturnValue(false);

    initUpdater(fakeWindow);

    expectNoOpHandlers();
    expect(mocks.autoUpdaterMock.on).not.toHaveBeenCalled();
    expect(mocks.trackEventMock).toHaveBeenCalledWith('app_error', {
      source: 'updater',
      message: 'missing_manifest',
    });
  });
});

/**
 * The Updates page flow (task #1264): a release is found within 15 minutes, a
 * wake does not stack a second check on the first, Restart to update waits for
 * working agents and Cancel stops it, and the Automatic updates switch decides
 * whether a quit installs. Fresh module per test, as the block below explains.
 */
describe('the Updates page flow', () => {
  const originalResourcesPath = process.resourcesPath;
  const originalPlatform = process.platform;

  class FakeAgents {
    working = 0;
    listeners = new Set<() => void>();
    countWorking = (): number => this.working;
    subscribe = (onChange: () => void): (() => void) => {
      this.listeners.add(onChange);
      return () => this.listeners.delete(onChange);
    };
    emit(): void {
      for (const listener of this.listeners) listener();
    }
  }

  function ipcHandler(channel: string): () => unknown {
    const call = mocks.electronMock.ipcMain.handle.mock.calls.find((entry) => entry[0] === channel);
    if (!call) throw new Error(`No handler for ${channel}`);
    return call[1] as () => unknown;
  }

  function fireDownloaded(version = '9.9.9'): void {
    const call = mocks.autoUpdaterMock.on.mock.calls.find((entry) => entry[0] === 'update-downloaded');
    if (!call) throw new Error('update-downloaded handler was not registered');
    (call[1] as (info: { version: string; releaseNotes: unknown }) => void)({ version, releaseNotes: '## Fixes\n- a' });
  }

  /** Invoke a registered IPC handler the way Electron does: an event first, then the renderer's arguments. */
  function ipcInvoke(channel: string, ...args: unknown[]): unknown {
    const call = mocks.electronMock.ipcMain.handle.mock.calls.find((entry) => entry[0] === channel);
    if (!call) throw new Error(`No handler for ${channel}`);
    return (call[1] as (...handlerArgs: unknown[]) => unknown)({}, ...args);
  }

  function listenerFor(event: string): (...args: unknown[]) => void {
    const call = mocks.autoUpdaterMock.on.mock.calls.find((entry) => entry[0] === event);
    if (!call) throw new Error(`${event} handler was not registered`);
    return call[1] as (...args: unknown[]) => void;
  }

  const READ_ONLY_ERROR_TEXT = 'Cannot update while running on a read-only volume.';

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    Object.defineProperty(process, 'resourcesPath', { value: '/fake/resources', configurable: true });
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    mocks.electronMock.app.isPackaged = true;
    mocks.electronMock.ipcMain.handle.mockReset();
    mocks.electronMock.net.fetch.mockReset();
    mocks.electronMock.app.on.mockReset();
    patchUpdateInstallRecord({ downloadedVersion: undefined, trigger: undefined });
    mocks.historyReport.mockReset();
    mocks.autoUpdaterMock.on.mockReset();
    mocks.electronMock.autoUpdater.on.mockReset();
    mocks.autoUpdaterMock.checkForUpdates.mockReset();
    mocks.autoUpdaterMock.checkForUpdates.mockResolvedValue(undefined);
    mocks.autoUpdaterMock.downloadUpdate.mockReset();
    mocks.autoUpdaterMock.quitAndInstall.mockReset();
    mocks.autoUpdaterMock.autoInstallOnAppQuit = false;
    mocks.existsSyncMock.mockReset();
    mocks.existsSyncMock.mockReturnValue(true);
    fakeWindowSend.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    Object.defineProperty(process, 'resourcesPath', { value: originalResourcesPath, configurable: true });
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  });

  it('checks shortly after launch and then every 15 minutes', async () => {
    const updater = await import('../../src/main/updater');
    updater.initUpdater(fakeWindow);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(updater.CHECK_INTERVAL_MS);
    expect(mocks.autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(2);
    expect(updater.CHECK_INTERVAL_MS).toBe(15 * 60 * 1000);
    updater.stopUpdaterTimers();
  });

  it('skips a wake check right after a check, but never one the user asked for', async () => {
    const updater = await import('../../src/main/updater');
    updater.initUpdater(fakeWindow);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(1);

    await updater.requestUpdateCheck('wake');
    expect(mocks.autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(1);

    await (ipcHandler(IPC.UPDATE_CHECK)() as Promise<void>);
    expect(mocks.autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(updater.CHECK_DEDUPE_MS);
    await updater.requestUpdateCheck('network');
    expect(mocks.autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(3);
    updater.stopUpdaterTimers();
  });

  it('restarts at once when no agent works', async () => {
    const updater = await import('../../src/main/updater');
    const agents = new FakeAgents();
    updater.initUpdater(fakeWindow, { isAutoUpdateEnabled: () => true, agents });
    fireDownloaded();
    expect(ipcHandler(IPC.UPDATE_INSTALL)()).toBe('restarting');
    expect(mocks.autoUpdaterMock.quitAndInstall).toHaveBeenCalledWith(true, true);
    updater.stopUpdaterTimers();
  });

  it('waits while agents work, Cancel goes back to ready, and it restarts once they stop', async () => {
    const updater = await import('../../src/main/updater');
    const agents = new FakeAgents();
    agents.working = 2;
    updater.initUpdater(fakeWindow, { isAutoUpdateEnabled: () => false, agents });
    fireDownloaded();

    // The toast reads this answer to open the page on the wait.
    expect(ipcHandler(IPC.UPDATE_INSTALL)()).toBe('waiting');
    expect(mocks.autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled();
    expect(updater.getUpdateStatus()).toMatchObject({ phase: 'waiting', waitingAgentCount: 2 });

    ipcHandler(IPC.UPDATE_CANCEL_INSTALL)();
    expect(updater.getUpdateStatus()).toMatchObject({ phase: 'ready' });
    agents.working = 0;
    agents.emit();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled();

    agents.working = 1;
    ipcHandler(IPC.UPDATE_INSTALL)();
    agents.working = 0;
    agents.emit();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(mocks.autoUpdaterMock.quitAndInstall).toHaveBeenCalledTimes(1);
    updater.stopUpdaterTimers();
  });

  it('installs on quit only while Automatic updates is on', async () => {
    const updater = await import('../../src/main/updater');
    const setting = await import('../../src/main/updater-setting');
    updater.initUpdater(fakeWindow, { isAutoUpdateEnabled: () => false, agents: new FakeAgents() });
    expect(mocks.autoUpdaterMock.autoInstallOnAppQuit).toBe(false);
    setting.applyAutoUpdateSetting(true);
    expect(mocks.autoUpdaterMock.autoInstallOnAppQuit).toBe(true);
    setting.applyAutoUpdateSetting(false);
    expect(mocks.autoUpdaterMock.autoInstallOnAppQuit).toBe(false);
    updater.stopUpdaterTimers();
  });

  // The app always hands initUpdater its deps, so the setting is followed on
  // Linux too. Installing on quit there raises a password prompt as the window
  // closes, whatever Automatic updates says.
  it('never installs on quit on Linux, with Automatic updates on or turned on later', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const updater = await import('../../src/main/updater');
    const setting = await import('../../src/main/updater-setting');
    updater.initUpdater(fakeWindow, { isAutoUpdateEnabled: () => true, agents: new FakeAgents() });
    expect(mocks.autoUpdaterMock.autoInstallOnAppQuit).toBe(false);
    setting.applyAutoUpdateSetting(true);
    expect(mocks.autoUpdaterMock.autoInstallOnAppQuit).toBe(false);
    updater.stopUpdaterTimers();
  });

  // Turned on after a download made with the switch off, the cached package is announced again
  // (the real updaters are driven in updater-late-auto-update.test.ts). Just after a download,
  // electron-updater answers with that download and announces nothing, so it is asked once more.
  describe('arming a download made with Automatic updates off', () => {
    async function downloadWithSwitchOff() {
      vi.spyOn(console, 'log').mockImplementation(() => {});
      vi.spyOn(console, 'error').mockImplementation(() => {});
      const updater = await import('../../src/main/updater');
      updater.initUpdater(fakeWindow, { isAutoUpdateEnabled: () => false, agents: new FakeAgents() });
      updater.stopUpdaterTimers();
      fireDownloaded();
      mocks.autoUpdaterMock.downloadUpdate.mockResolvedValue(undefined);
      return updater;
    }

    const blockInstall = (): void => listenerFor('error')(new Error(READ_ONLY_ERROR_TEXT));

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it('asks once more, and only once, when the first ask announces nothing', async () => {
      const updater = await downloadWithSwitchOff();
      updater.followAutoUpdateSetting(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.autoUpdaterMock.downloadUpdate).toHaveBeenCalledTimes(2);
    });

    it('does not ask again when the install was blocked in between', async () => {
      const updater = await downloadWithSwitchOff();
      mocks.autoUpdaterMock.downloadUpdate.mockImplementationOnce(async () => blockInstall());
      updater.followAutoUpdateSetting(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(updater.getUpdateStatus().phase).toBe('blocked');
      expect(mocks.autoUpdaterMock.downloadUpdate).toHaveBeenCalledTimes(1);
    });

    it('asks for nothing while the install is blocked', async () => {
      const updater = await downloadWithSwitchOff();
      blockInstall();
      updater.followAutoUpdateSetting(true);
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.autoUpdaterMock.downloadUpdate).not.toHaveBeenCalled();
    });
  });

  it('joins a check already in flight instead of starting a second one', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const updater = await import('../../src/main/updater');
      updater.initUpdater(fakeWindow);
      // The scheduled checks are not part of this test.
      updater.stopUpdaterTimers();
      let finishCheck: () => void = () => {};
      mocks.autoUpdaterMock.checkForUpdates.mockReturnValue(new Promise<void>((resolve) => { finishCheck = resolve; }));

      const first = updater.requestUpdateCheck('schedule');
      let secondSettled = false;
      const second = updater.requestUpdateCheck('manual').then(() => { secondSettled = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(mocks.autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(1);
      // A click that joins is still checking until the check itself ends.
      expect(secondSettled).toBe(false);

      finishCheck();
      await first;
      await second;
      expect(secondSettled).toBe(true);
    } finally {
      logSpy.mockRestore();
    }
  });

  // main/index.ts asks on every wake and unlock, a build that cannot update included.
  it('asks nothing of electron-updater on a build that cannot update itself', async () => {
    mocks.existsSyncMock.mockReturnValue(false);
    const updater = await import('../../src/main/updater');
    updater.initUpdater(fakeWindow);

    await updater.requestUpdateCheck('wake');
    await updater.requestUpdateCheck('manual');

    expect(mocks.autoUpdaterMock.checkForUpdates).not.toHaveBeenCalled();
  });

  it('a check that finds the downloaded version again neither downloads it again nor clears a block', async () => {
    const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const updater = await import('../../src/main/updater');
      updater.initUpdater(fakeWindow);
      const handlerFor = (event: string) => {
        const call = mocks.autoUpdaterMock.on.mock.calls.find((entry) => entry[0] === event);
        if (!call) throw new Error(`${event} handler was not registered`);
        return call[1] as (...args: unknown[]) => void;
      };
      fireDownloaded('9.9.9');
      handlerFor('error')(new Error('Cannot update while running on a read-only volume.'));
      expect(updater.getUpdateStatus().phase).toBe('blocked');

      mocks.autoUpdaterMock.downloadUpdate.mockReset();
      mocks.autoUpdaterMock.downloadUpdate.mockResolvedValue(undefined);
      handlerFor('update-available')({ version: '9.9.9' });
      expect(mocks.autoUpdaterMock.downloadUpdate).not.toHaveBeenCalled();
      // A cache hit still dispatches update-downloaded; the block stays.
      fireDownloaded('9.9.9');
      expect(updater.getUpdateStatus().phase).toBe('blocked');

      // A newer release downloads as usual.
      handlerFor('update-available')({ version: '9.9.10' });
      expect(mocks.autoUpdaterMock.downloadUpdate).toHaveBeenCalledTimes(1);
      updater.stopUpdaterTimers();
    } finally {
      consoleLogSpy.mockRestore();
      consoleErrorSpy.mockRestore();
    }
  });

  // DESKTOP-6P: a full disk can clear, unlike every other block, so the scheduled
  // check hands the update to Squirrel again and the install goes ahead once it fits.
  describe('a block for disk space', () => {
    const DITTO_OUT_OF_SPACE = 'ditto: /Users/dev/Library/Caches/com.kangentic.app.ShipIt/update.4kPqZ2/Kangentic.app/Contents/Info.plist:'
      + ' No space left on device\nditto: Couldn’t read pkzip signature.';

    function nativeListenerFor(event: string): () => void {
      const call = mocks.electronMock.autoUpdater.on.mock.calls.find((entry) => entry[0] === event);
      if (!call) throw new Error(`native ${event} handler was not registered`);
      return call[1] as () => void;
    }

    /** Init on `platform` with the console quiet and no timers; `restore` puts the console back. */
    async function initQuietly(platform: NodeJS.Platform, autoUpdateEnabled: boolean) {
      const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      const updater = await import('../../src/main/updater');
      updater.initUpdater(fakeWindow, { isAutoUpdateEnabled: () => autoUpdateEnabled, agents: new FakeAgents() });
      updater.stopUpdaterTimers();
      mocks.autoUpdaterMock.downloadUpdate.mockReset();
      mocks.autoUpdaterMock.downloadUpdate.mockResolvedValue(undefined);
      return {
        updater,
        restore: () => {
          consoleLogSpy.mockRestore();
          consoleErrorSpy.mockRestore();
        },
      };
    }

    /** Init, download 9.9.9, then fail its unpack for disk space. */
    async function initBlockedForDiskSpace(platform: NodeJS.Platform, autoUpdateEnabled: boolean) {
      const setup = await initQuietly(platform, autoUpdateEnabled);
      fireDownloaded('9.9.9');
      listenerFor('error')(new Error(DITTO_OUT_OF_SPACE));
      expect(setup.updater.getUpdateStatus()).toMatchObject({
        phase: 'blocked',
        blocked: { message: 'Free up disk space to install this update.' },
      });
      return setup;
    }

    it('on a Mac that unpacks on download, retries on the next check and installs once Squirrel unpacked it', async () => {
      const { updater, restore } = await initBlockedForDiskSpace('darwin', true);
      try {
        // Restart to update cannot work yet.
        ipcHandler(IPC.UPDATE_INSTALL)();
        expect(mocks.autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled();

        // The scheduled check finds the same version and hands it to Squirrel again.
        listenerFor('update-available')({ version: '9.9.9' });
        expect(mocks.autoUpdaterMock.downloadUpdate).toHaveBeenCalledTimes(1);
        // electron-updater re-dispatches before Squirrel unpacks: still blocked.
        fireDownloaded('9.9.9');
        expect(updater.getUpdateStatus().phase).toBe('blocked');

        // Squirrel unpacked it.
        nativeListenerFor('update-downloaded')();
        expect(updater.getUpdateStatus()).toMatchObject({ phase: 'ready', blocked: undefined });
        ipcHandler(IPC.UPDATE_INSTALL)();
        expect(mocks.autoUpdaterMock.quitAndInstall).toHaveBeenCalledWith(true, true);
      } finally {
        restore();
      }
    });

    it.each<[string, NodeJS.Platform, boolean]>([
      ['a Mac that unpacks on the Restart click', 'darwin', false],
      ['Windows, after a cached download', 'win32', true],
    ])('on %s, a re-dispatched download ends the block and Restart installs', async (_label, platform, autoUpdateEnabled) => {
      const { updater, restore } = await initBlockedForDiskSpace(platform, autoUpdateEnabled);
      try {
        listenerFor('update-available')({ version: '9.9.9' });
        expect(mocks.autoUpdaterMock.downloadUpdate).toHaveBeenCalledTimes(1);
        fireDownloaded('9.9.9');
        expect(updater.getUpdateStatus()).toMatchObject({ phase: 'ready', blocked: undefined });

        ipcHandler(IPC.UPDATE_INSTALL)();
        expect(mocks.autoUpdaterMock.quitAndInstall).toHaveBeenCalledWith(true, true);
      } finally {
        restore();
      }
    });

    it('on Windows, where the download write itself fails, stays blocked through the next check and installs once one finishes', async () => {
      const { updater, restore } = await initQuietly('win32', true);
      try {
        mocks.trackEventMock.mockClear();
        const writeFailed = Object.assign(new Error('ENOSPC: no space left on device, write'), { code: 'ENOSPC' });

        listenerFor('update-available')({ version: '9.9.9' });
        listenerFor('error')(writeFailed);
        expect(updater.getUpdateStatus()).toMatchObject({
          phase: 'blocked',
          blocked: { message: 'Free up disk space to install this update.' },
        });

        // Nothing downloaded, so the next check takes the normal download path,
        // which leaves a blocked status as it is, and the disk is still full.
        listenerFor('checking-for-update')();
        listenerFor('update-available')({ version: '9.9.9' });
        listenerFor('error')(writeFailed);
        await Promise.resolve();
        expect(updater.getUpdateStatus()).toMatchObject({
          phase: 'blocked',
          blocked: { message: 'Free up disk space to install this update.' },
        });
        expect(mocks.trackEventMock).toHaveBeenCalledTimes(1);

        fireDownloaded('9.9.9');
        expect(updater.getUpdateStatus()).toMatchObject({ phase: 'ready', blocked: undefined });
        ipcHandler(IPC.UPDATE_INSTALL)();
        expect(mocks.autoUpdaterMock.quitAndInstall).toHaveBeenCalledWith(true, true);
      } finally {
        restore();
      }
    });

    it('stays blocked, counted once, while the retry still finds the disk full', async () => {
      const { updater, restore } = await initBlockedForDiskSpace('darwin', true);
      try {
        mocks.trackEventMock.mockClear();
        listenerFor('update-available')({ version: '9.9.9' });
        fireDownloaded('9.9.9');
        listenerFor('error')(new Error(DITTO_OUT_OF_SPACE));

        expect(updater.getUpdateStatus().phase).toBe('blocked');
        expect(mocks.trackEventMock).not.toHaveBeenCalled();
      } finally {
        restore();
      }
    });

    it('on a Mac, a Squirrel unpack does not clear a block that is not for disk space', async () => {
      const { updater, restore } = await initQuietly('darwin', true);
      try {
        fireDownloaded('9.9.9');
        listenerFor('error')(new Error(READ_ONLY_ERROR_TEXT));
        const blockedStatus = updater.getUpdateStatus();
        expect(blockedStatus.phase).toBe('blocked');
        expect(blockedStatus.blocked?.message).not.toBe('Free up disk space to install this update.');

        nativeListenerFor('update-downloaded')();
        expect(updater.getUpdateStatus()).toMatchObject({
          phase: 'blocked',
          blocked: { message: blockedStatus.blocked?.message },
        });
      } finally {
        restore();
      }
    });

    it.each<NodeJS.Platform>(['win32', 'linux'])('on %s, never listens for Squirrel unpacking the update', async (platform) => {
      const { restore } = await initQuietly(platform, true);
      try {
        const nativeEvents = mocks.electronMock.autoUpdater.on.mock.calls.map((entry) => entry[0]);
        expect(nativeEvents).not.toContain('update-downloaded');
      } finally {
        restore();
      }
    });

    it('downloads a newer version found while blocked for disk space, and counts a full disk again once it lands', async () => {
      const { updater, restore } = await initBlockedForDiskSpace('win32', true);
      try {
        listenerFor('update-available')({ version: '9.9.10' });
        expect(mocks.autoUpdaterMock.downloadUpdate).toHaveBeenCalledTimes(1);
        expect(updater.getUpdateStatus()).toMatchObject({ phase: 'blocked', version: '9.9.9' });

        fireDownloaded('9.9.10');
        expect(updater.getUpdateStatus()).toMatchObject({ phase: 'ready', version: '9.9.10', blocked: undefined });

        // The block ended, so a full disk is a new episode and is counted.
        mocks.trackEventMock.mockClear();
        listenerFor('error')(new Error(DITTO_OUT_OF_SPACE));
        expect(mocks.trackEventMock).toHaveBeenCalledTimes(1);
      } finally {
        restore();
      }
    });

    it('swallows the rejection of the retry, since the error handler already classified it', async () => {
      const { updater, restore } = await initBlockedForDiskSpace('darwin', true);
      try {
        // A mock that returns a real rejected promise cannot show this: vitest attaches
        // its own handler to every returned promise, so the rejection is never unhandled.
        // This stand-in has no `then`, so only the updater's own `.catch` can handle it.
        const catchHandlerRegistered = vi.fn();
        mocks.autoUpdaterMock.downloadUpdate.mockReturnValue({ catch: catchHandlerRegistered });

        listenerFor('update-available')({ version: '9.9.9' });
        expect(mocks.autoUpdaterMock.downloadUpdate).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(0);

        expect(catchHandlerRegistered).toHaveBeenCalledTimes(1);
        expect(catchHandlerRegistered).toHaveBeenCalledWith(expect.any(Function));
        expect(updater.getUpdateStatus().phase).toBe('blocked');
      } finally {
        restore();
      }
    });
  });

  it('shows a check, then up to date, without drawing over an update that is ready', async () => {
    const updater = await import('../../src/main/updater');
    updater.initUpdater(fakeWindow);
    const handlerFor = (event: string) => {
      const call = mocks.autoUpdaterMock.on.mock.calls.find((entry) => entry[0] === event);
      if (!call) throw new Error(`${event} handler was not registered`);
      return call[1] as (...args: unknown[]) => void;
    };
    handlerFor('checking-for-update')();
    expect(updater.getUpdateStatus().phase).toBe('checking');
    handlerFor('update-not-available')();
    expect(updater.getUpdateStatus().phase).toBe('up-to-date');

    fireDownloaded();
    handlerFor('checking-for-update')();
    expect(updater.getUpdateStatus().phase).toBe('ready');
    updater.stopUpdaterTimers();
  });

  it('never restarts by itself, however long an update waits with no agent working', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const updater = await import('../../src/main/updater');
    updater.initUpdater(fakeWindow, { isAutoUpdateEnabled: () => true, agents: new FakeAgents() });
    fireDownloaded();
    await vi.advanceTimersByTimeAsync(24 * 60 * 60 * 1000);
    expect(mocks.autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled();
    updater.stopUpdaterTimers();
    logSpy.mockRestore();
  });

  /** What starts an install is on disk before the app exits, for `update_outcome` on the next launch. */
  describe('the saved install trigger', () => {
    async function initWith(platform: NodeJS.Platform, autoUpdateEnabled: boolean) {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      vi.spyOn(console, 'log').mockImplementation(() => {});
      const updater = await import('../../src/main/updater');
      updater.initUpdater(fakeWindow, { isAutoUpdateEnabled: () => autoUpdateEnabled, agents: new FakeAgents() });
      updater.stopUpdaterTimers();
      return updater;
    }

    function quitWith(exitCode: number): void {
      const call = mocks.electronMock.app.on.mock.calls.find((entry) => entry[0] === 'quit');
      if (!call) throw new Error('no quit listener was registered');
      (call[1] as (event: unknown, exitCode: number) => void)({}, exitCode);
    }

    afterEach(() => {
      vi.restoreAllMocks();
    });

    it.each<NodeJS.Platform>(['win32', 'darwin'])('is quit when a normal quit installs, on %s', async (platform) => {
      await initWith(platform, true);
      fireDownloaded();
      expect(readUpdateInstallRecord()).toEqual({ downloadedVersion: '9.9.9' });
      quitWith(0);
      expect(readUpdateInstallRecord().trigger).toMatchObject({ word: 'quit', version: '9.9.9' });
    });

    it('is restart after Restart to update, and its own quit does not rename it', async () => {
      await initWith('win32', true);
      fireDownloaded();
      ipcHandler(IPC.UPDATE_INSTALL)();
      quitWith(0);
      expect(readUpdateInstallRecord().trigger).toMatchObject({ word: 'restart', version: '9.9.9' });
    });

    // A restart whose install fails leaves the app open, so the next quit that installs is a plain one.
    it('is quit after a Restart to update that failed, then a plain quit', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await initWith('win32', true);
      fireDownloaded();
      ipcHandler(IPC.UPDATE_INSTALL)();
      expect(readUpdateInstallRecord().trigger?.word).toBe('restart');
      listenerFor('error')(new Error('net::ERR_CONNECTION_RESET'));
      quitWith(0);
      expect(readUpdateInstallRecord().trigger).toMatchObject({ word: 'quit', version: '9.9.9' });
    });

    // A check can still fail while the restart's own quit is running.
    it('stays restart when the error arrives after the quit began', async () => {
      vi.spyOn(console, 'error').mockImplementation(() => {});
      await initWith('win32', true);
      // Imported after the reset above, so it is the instance the updater reads.
      const shutdownState = await import('../../src/main/shutdown-state');
      fireDownloaded();
      ipcHandler(IPC.UPDATE_INSTALL)();
      shutdownState.setShuttingDown();
      listenerFor('error')(new Error('net::ERR_CONNECTION_RESET'));
      quitWith(0);
      expect(readUpdateInstallRecord().trigger?.word).toBe('restart');
    });

    it.each<[string, NodeJS.Platform, boolean, boolean, number]>([
      ['nothing downloaded', 'win32', true, false, 0],
      ['the app quit with an error code', 'win32', true, true, 1],
      ['Automatic updates is off', 'win32', false, true, 0],
      // macOS does not read the switch as it quits, so only what the download armed counts.
      ['a Mac downloaded it with Automatic updates off', 'darwin', false, true, 0],
      ['Linux never installs on quit', 'linux', true, true, 0],
    ])('is not saved when %s', async (_label, platform, autoUpdateEnabled, downloaded, exitCode) => {
      await initWith(platform, autoUpdateEnabled);
      if (downloaded) fireDownloaded();
      quitWith(exitCode);
      expect(readUpdateInstallRecord().trigger).toBeUndefined();
    });

    // Turned off after the download: Windows installs nothing, but Squirrel already holds the update.
    it.each<[NodeJS.Platform, string | undefined]>([['win32', undefined], ['darwin', 'quit']])(
      'follows what a quit installs once the switch goes off, on %s',
      async (platform, word) => {
        const updater = await initWith(platform, true);
        fireDownloaded();
        updater.followAutoUpdateSetting(false);
        quitWith(0);
        expect(readUpdateInstallRecord().trigger?.word).toBe(word);
      },
    );
  });

  describe('a blocked install', () => {
    async function startWaiting() {
      const consoleLogSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const updater = await import('../../src/main/updater');
      const agents = new FakeAgents();
      agents.working = 1;
      updater.initUpdater(fakeWindow, { isAutoUpdateEnabled: () => false, agents });
      fireDownloaded();
      ipcHandler(IPC.UPDATE_INSTALL)();
      expect(updater.getUpdateStatus().phase).toBe('waiting');
      return {
        updater,
        agents,
        restore: () => {
          consoleLogSpy.mockRestore();
          consoleErrorSpy.mockRestore();
        },
      };
    }

    it('cancels a restart that was waiting, so the agents going idle installs nothing', async () => {
      const { updater, agents, restore } = await startWaiting();
      try {
        listenerFor('error')(new Error(READ_ONLY_ERROR_TEXT));
        expect(updater.getUpdateStatus().phase).toBe('blocked');

        agents.working = 0;
        agents.emit();
        await vi.advanceTimersByTimeAsync(RESTART_SETTLE_MS + 1_000);
        expect(mocks.autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled();
      } finally {
        updater.stopUpdaterTimers();
        restore();
      }
    });

    it('makes Restart to update do nothing', async () => {
      const { updater, agents, restore } = await startWaiting();
      try {
        listenerFor('error')(new Error(READ_ONLY_ERROR_TEXT));
        // No agent works now, so only the block can stop the install.
        agents.working = 0;
        mocks.autoUpdaterMock.quitAndInstall.mockClear();

        expect(ipcHandler(IPC.UPDATE_INSTALL)()).toBe('unavailable');
        expect(mocks.autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled();
        expect(updater.getUpdateStatus().phase).toBe('blocked');
      } finally {
        updater.stopUpdaterTimers();
        restore();
      }
    });
  });

  it('keeps waiting, on the newer version, when a newer download lands during the wait', async () => {
    const updater = await import('../../src/main/updater');
    const agents = new FakeAgents();
    agents.working = 2;
    updater.initUpdater(fakeWindow, { isAutoUpdateEnabled: () => false, agents });
    fireDownloaded('9.9.9');
    ipcHandler(IPC.UPDATE_INSTALL)();
    expect(updater.getUpdateStatus()).toMatchObject({ phase: 'waiting', version: '9.9.9' });

    fireDownloaded('9.9.10');
    expect(updater.getUpdateStatus()).toMatchObject({ phase: 'waiting', version: '9.9.10', waitingAgentCount: 2 });
    updater.stopUpdaterTimers();
  });

  it('goes back to ready when the wait ends in an install, for a host that declines it and keeps running', async () => {
    const updater = await import('../../src/main/updater');
    const agents = new FakeAgents();
    agents.working = 1;
    updater.initUpdater(fakeWindow, { isAutoUpdateEnabled: () => false, agents });
    fireDownloaded();
    ipcHandler(IPC.UPDATE_INSTALL)();
    expect(updater.getUpdateStatus().phase).toBe('waiting');

    agents.working = 0;
    agents.emit();
    await vi.advanceTimersByTimeAsync(RESTART_SETTLE_MS + 1_000);
    expect(mocks.autoUpdaterMock.quitAndInstall).toHaveBeenCalledTimes(1);
    expect(updater.getUpdateStatus().phase).toBe('ready');
    expect(updater.getUpdateStatus().waitingAgentCount).toBeUndefined();
    updater.stopUpdaterTimers();
  });

  it('puts a check that failed both tries back from Checking and stamps when it ended', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const updater = await import('../../src/main/updater');
      updater.initUpdater(fakeWindow);
      // The initial scheduled check would join the one under test.
      updater.stopUpdaterTimers();
      // electron-updater announces the check, then it fails.
      mocks.autoUpdaterMock.checkForUpdates.mockImplementation(async () => {
        listenerFor('checking-for-update')();
        throw new Error('offline');
      });

      const settled = updater.requestUpdateCheck('manual');
      await vi.advanceTimersByTimeAsync(0);
      expect(updater.getUpdateStatus().phase).toBe('checking');
      await vi.advanceTimersByTimeAsync(30_000);
      await settled;

      expect(mocks.autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(2);
      expect(updater.getUpdateStatus().phase).toBe('idle');
      expect(updater.getUpdateStatus().lastCheckedAt).toEqual(expect.any(String));
    } finally {
      logSpy.mockRestore();
      errorSpy.mockRestore();
    }
  });

  it('leaves a ready update ready when a check finds a newer release', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const updater = await import('../../src/main/updater');
      updater.initUpdater(fakeWindow);
      fireDownloaded('9.9.9');
      mocks.autoUpdaterMock.downloadUpdate.mockResolvedValue(undefined);

      listenerFor('update-available')({ version: '9.9.10' });
      await vi.advanceTimersByTimeAsync(0);

      expect(updater.getUpdateStatus()).toMatchObject({ phase: 'ready', version: '9.9.9' });
      updater.stopUpdaterTimers();
    } finally {
      logSpy.mockRestore();
    }
  });

  describe('a download', () => {
    it('that fails both tries leaves Downloading, back to the phase before and with no version', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      try {
        const updater = await import('../../src/main/updater');
        updater.initUpdater(fakeWindow);
        updater.stopUpdaterTimers();
        mocks.autoUpdaterMock.downloadUpdate.mockRejectedValue(new Error('offline'));

        listenerFor('checking-for-update')();
        listenerFor('update-available')({ version: '9.9.10', releaseDate: '2026-01-01T00:00:00Z' });
        expect(updater.getUpdateStatus()).toMatchObject({ phase: 'downloading', version: '9.9.10' });

        await vi.advanceTimersByTimeAsync(30_000);

        expect(mocks.autoUpdaterMock.downloadUpdate).toHaveBeenCalledTimes(2);
        expect(updater.getUpdateStatus().phase).toBe('idle');
        expect(updater.getUpdateStatus().version).toBeUndefined();
        expect(updater.getUpdateStatus().releaseDate).toBeUndefined();
      } finally {
        logSpy.mockRestore();
        errorSpy.mockRestore();
      }
    });

    it('that completes is Ready, not reset', async () => {
      const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
      try {
        const updater = await import('../../src/main/updater');
        updater.initUpdater(fakeWindow);
        updater.stopUpdaterTimers();
        mocks.autoUpdaterMock.downloadUpdate.mockImplementation(async () => {
          fireDownloaded('9.9.10');
        });

        listenerFor('checking-for-update')();
        listenerFor('update-available')({ version: '9.9.10' });
        await vi.advanceTimersByTimeAsync(0);

        expect(updater.getUpdateStatus()).toMatchObject({ phase: 'ready', version: '9.9.10' });
      } finally {
        logSpy.mockRestore();
      }
    });
  });

  it('reads the check IPC reason: only a "network" one is deduped, a click or no reason always checks', async () => {
    const updater = await import('../../src/main/updater');
    updater.initUpdater(fakeWindow);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(mocks.autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(1);

    await (ipcInvoke(IPC.UPDATE_CHECK, 'network') as Promise<void>);
    expect(mocks.autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(1);

    await (ipcInvoke(IPC.UPDATE_CHECK, 'manual') as Promise<void>);
    expect(mocks.autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(2);

    await (ipcInvoke(IPC.UPDATE_CHECK) as Promise<void>);
    expect(mocks.autoUpdaterMock.checkForUpdates).toHaveBeenCalledTimes(3);
    updater.stopUpdaterTimers();
  });

  describe('whether installing asks for a password', () => {
    it.each<[NodeJS.Platform, boolean]>([
      ['darwin', true],
      ['win32', false],
      ['linux', true],
    ])('on %s the pushed status says %s', async (platform, expected) => {
      const originalExecPath = process.execPath;
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      Object.defineProperty(process, 'execPath', {
        value: '/Applications/Kangentic.app/Contents/MacOS/Kangentic',
        configurable: true,
      });
      // The app's folder is not writable by this user.
      const accessSpy = vi.spyOn(fs.promises, 'access').mockRejectedValue(new Error('EACCES'));
      try {
        const updater = await import('../../src/main/updater');
        updater.initUpdater(fakeWindow);
        await vi.advanceTimersByTimeAsync(0);

        expect(updater.getUpdateStatus().passwordRequired).toBe(expected);
        // The renderer is told whenever the answer differs from the status it started with.
        if (platform === 'darwin') expect(statusPushes().at(-1)).toMatchObject({ passwordRequired: true });
        // Only macOS asks the folder; Windows never needs a password and Linux always does.
        expect(accessSpy).toHaveBeenCalledTimes(platform === 'darwin' ? 1 : 0);
        updater.stopUpdaterTimers();
      } finally {
        accessSpy.mockRestore();
        Object.defineProperty(process, 'execPath', { value: originalExecPath, configurable: true });
      }
    });
  });

  describe('the release history', () => {
    const releasesJson = [{ tag_name: 'v0.10.0', published_at: '2026-01-01T00:00:00Z', body: 'notes' }];

    it.each([
      [429, false],
      [403, false],
      [500, true],
    ])('answers %s as a failure and reports it: %s', async (httpStatus, reported) => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        mocks.electronMock.net.fetch.mockResolvedValue({ ok: false, status: httpStatus, json: async () => ({}) });
        const updater = await import('../../src/main/updater');
        updater.initUpdater(fakeWindow);

        await expect(ipcInvoke(IPC.UPDATE_RELEASE_HISTORY)).resolves.toEqual({ ok: false });

        // GitHub's rate limit is expected, not a defect: the page says so, Sentry hears nothing.
        expect(mocks.historyReport).toHaveBeenCalledTimes(reported ? 1 : 0);
        updater.stopUpdaterTimers();
      } finally {
        warnSpy.mockRestore();
      }
    });

    it('fetches again when the pending update is newer than the newest cached release', async () => {
      mocks.electronMock.net.fetch.mockResolvedValue({ ok: true, status: 200, json: async () => releasesJson });
      const updater = await import('../../src/main/updater');
      updater.initUpdater(fakeWindow);

      await ipcInvoke(IPC.UPDATE_RELEASE_HISTORY);
      await ipcInvoke(IPC.UPDATE_RELEASE_HISTORY);
      expect(mocks.electronMock.net.fetch).toHaveBeenCalledTimes(1);

      fireDownloaded('9.9.9');
      await ipcInvoke(IPC.UPDATE_RELEASE_HISTORY);
      expect(mocks.electronMock.net.fetch).toHaveBeenCalledTimes(2);
      updater.stopUpdaterTimers();
    });
  });
});

/**
 * quitAndInstallIfUpdatePending(): the restart route a Graphics acceleration
 * toggle takes when a downloaded update is already waiting. A plain
 * app.relaunch() with autoInstallOnAppQuit on would let the installer run
 * silently on quit WITHOUT relaunching, and it then closes the instance the
 * relaunch just started, leaving the user with no app at all. This installs
 * and force-relaunches in one step instead - the same call the Updates
 * page's "Restart to update" button makes.
 *
 * `updateDownloaded` is module-scope state, set only inside the real
 * update-downloaded handler initUpdater wires up. The describe blocks above
 * already fire that handler against the file's one static `initUpdater`
 * import (to test the payload it sends, not this flag), so a "nothing
 * downloaded yet" case here cannot share that import - it would inherit
 * `true` from an earlier test and pass for the wrong reason. Each test below
 * resets the module registry and re-imports updater.ts fresh; the vi.mock
 * factories registered at the top of this file still intercept the reload.
 */
describe('quitAndInstallIfUpdatePending', () => {
  const originalResourcesPath = process.resourcesPath;
  const originalPlatform = process.platform;

  beforeEach(() => {
    vi.resetModules();
    Object.defineProperty(process, 'resourcesPath', {
      value: '/fake/resources',
      configurable: true,
    });
    mocks.autoUpdaterMock.on.mockReset();
    mocks.autoUpdaterMock.quitAndInstall.mockReset();
    mocks.autoUpdaterMock.autoDownload = true;
    mocks.autoUpdaterMock.autoInstallOnAppQuit = false;
    mocks.autoUpdaterMock.disableDifferentialDownload = false;
    mocks.existsSyncMock.mockReset();
    mocks.existsSyncMock.mockReturnValue(true);
    mocks.trackEventMock.mockReset();
    fakeWindowSend.mockReset();
  });

  afterEach(() => {
    Object.defineProperty(process, 'resourcesPath', {
      value: originalResourcesPath,
      configurable: true,
    });
    Object.defineProperty(process, 'platform', {
      value: originalPlatform,
      configurable: true,
    });
  });

  it('returns false and never calls quitAndInstall when no update has downloaded', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const updater = await import('../../src/main/updater');
    updater.initUpdater(fakeWindow);
    // Full wiring on win32 turns autoInstallOnAppQuit on by itself (see
    // 'runs full wiring when manifest is present' above); the guard under
    // test must still refuse to fire, because no download has happened.
    expect(mocks.autoUpdaterMock.autoInstallOnAppQuit).toBe(true);

    expect(updater.quitAndInstallIfUpdatePending()).toBe(false);
    expect(mocks.autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled();
    // No install, no quit to explain: a later quit is the user's.
    const quitCause = await import('../../src/main/quit-cause');
    expect(quitCause.quitByNoted()).toBe('user');
  });

  it('returns false when an update is downloaded but autoInstallOnAppQuit is off (Linux)', async () => {
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const updater = await import('../../src/main/updater');
    updater.initUpdater(fakeWindow);
    expect(mocks.autoUpdaterMock.autoInstallOnAppQuit).toBe(false);

    const updateDownloadedCall = mocks.autoUpdaterMock.on.mock.calls.find(
      (call) => call[0] === 'update-downloaded',
    );
    if (!updateDownloadedCall) throw new Error('update-downloaded handler was not registered');
    const updateDownloadedHandler = updateDownloadedCall[1] as (info: {
      version: string;
      releaseNotes: unknown;
    }) => void;
    updateDownloadedHandler({ version: '9.9.9', releaseNotes: '' });

    expect(updater.quitAndInstallIfUpdatePending()).toBe(false);
    expect(mocks.autoUpdaterMock.quitAndInstall).not.toHaveBeenCalled();
  });

  it('installs and force-relaunches when an update is downloaded and autoInstallOnAppQuit is on', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const updater = await import('../../src/main/updater');
    updater.initUpdater(fakeWindow);
    expect(mocks.autoUpdaterMock.autoInstallOnAppQuit).toBe(true);

    const updateDownloadedCall = mocks.autoUpdaterMock.on.mock.calls.find(
      (call) => call[0] === 'update-downloaded',
    );
    if (!updateDownloadedCall) throw new Error('update-downloaded handler was not registered');
    const updateDownloadedHandler = updateDownloadedCall[1] as (info: {
      version: string;
      releaseNotes: unknown;
    }) => void;
    updateDownloadedHandler({ version: '9.9.9', releaseNotes: '' });

    expect(updater.quitAndInstallIfUpdatePending()).toBe(true);
    expect(mocks.autoUpdaterMock.quitAndInstall).toHaveBeenCalledTimes(1);
    // isSilent, isForceRunAfter: the second flag is what brings the app back
    // after the install, matching Restart to update's own call.
    expect(mocks.autoUpdaterMock.quitAndInstall).toHaveBeenCalledWith(true, true);
  });

  // Sentry DESKTOP-2N: the quit an install begins ended a launch that had shown
  // nothing, and the next start reported a person giving up. The install says
  // what began the quit before it quits, so the launch it ends can say so too.
  it('notes the quit as the update\'s before it installs', async () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    const quitCause = await import('../../src/main/quit-cause');
    const updater = await import('../../src/main/updater');
    updater.initUpdater(fakeWindow);
    const updateDownloadedCall = mocks.autoUpdaterMock.on.mock.calls.find(
      (call) => call[0] === 'update-downloaded',
    );
    if (!updateDownloadedCall) throw new Error('update-downloaded handler was not registered');
    (updateDownloadedCall[1] as (info: { version: string; releaseNotes: unknown }) => void)({ version: '9.9.9', releaseNotes: '' });
    expect(quitCause.quitByNoted()).toBe('user');

    let notedWhenInstalling: string | null = null;
    mocks.autoUpdaterMock.quitAndInstall.mockImplementation(() => {
      notedWhenInstalling = quitCause.quitByNoted();
    });
    expect(updater.quitAndInstallIfUpdatePending()).toBe(true);

    expect(notedWhenInstalling).toBe('update');
  });
});

/**
 * An Arch package that repackages our `.deb` keeps its `package-type` marker, so
 * electron-updater runs DebUpdater on a host with no dpkg (DESKTOP-R): the update
 * downloads, and every "Restart to update" click fails. These pin that the app
 * stands down when pacman's database claims the running install, and only then.
 */
describe('a pacman-owned install', () => {
  const originalResourcesPath = process.resourcesPath;
  const originalPlatform = process.platform;
  const installedFiles = '%FILES%\nopt/\nopt/Kangentic/\nopt/Kangentic/resources/\nusr/\n';

  beforeEach(() => {
    vi.useFakeTimers();
    Object.defineProperty(process, 'resourcesPath', {
      value: '/opt/Kangentic/resources',
      configurable: true,
    });
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    mocks.electronMock.app.isPackaged = true;
    mocks.electronMock.ipcMain.handle.mockReset();
    mocks.autoUpdaterMock.on.mockReset();
    mocks.autoUpdaterMock.checkForUpdates.mockReset();
    mocks.autoUpdaterMock.autoDownload = true;
    mocks.trackEventMock.mockReset();
    mocks.existsSyncMock.mockReset();
    mocks.existsSyncMock.mockReturnValue(true);
    mocks.pacmanDatabase = null;
  });

  afterEach(() => {
    vi.useRealTimers();
    mocks.pacmanDatabase = null;
    Object.defineProperty(process, 'resourcesPath', {
      value: originalResourcesPath,
      configurable: true,
    });
    Object.defineProperty(process, 'platform', {
      value: originalPlatform,
      configurable: true,
    });
  });

  it('skips the updater without counting an error when pacman lists the running install', () => {
    mocks.pacmanDatabase = { 'glibc-2.42-1': 'usr/\n', 'kangentic-bin-0.55.0-1': installedFiles };

    initUpdater(fakeWindow);

    expectNoOpHandlers();
    expect(mocks.autoUpdaterMock.on).not.toHaveBeenCalled();
    expect(mocks.autoUpdaterMock.autoDownload).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(mocks.autoUpdaterMock.checkForUpdates).not.toHaveBeenCalled();
    expect(mocks.trackEventMock).not.toHaveBeenCalled();
  });

  it('does not claim the install when the running copy is not the one pacman installed', () => {
    mocks.pacmanDatabase = { 'kangentic-bin-0.55.0-1': installedFiles };
    Object.defineProperty(process, 'resourcesPath', {
      value: '/home/dev/unpacked/resources',
      configurable: true,
    });

    expect(isOwnedByPacman()).toBe(false);
  });

  it('does not claim the install when another package merely shares the prefix', () => {
    mocks.pacmanDatabase = { 'kangentic-tools-1.0-1': 'usr/\nusr/bin/\n' };

    expect(isOwnedByPacman()).toBe(false);
  });

  it('keeps the updater on a host with no pacman database', () => {
    mocks.pacmanDatabase = null;

    initUpdater(fakeWindow);

    expect(mocks.autoUpdaterMock.on).toHaveBeenCalled();
  });

  it('does not claim the install when an entry cannot be read, because a miss must stay harmless', () => {
    // The directory still lists the entry (ownKeys is intact), but every files read misses,
    // which the fs mock turns into ENOENT.
    mocks.pacmanDatabase = new Proxy({ 'kangentic-bin-0.55.0-1': '' }, {
      get: () => undefined,
    });

    expect(isOwnedByPacman()).toBe(false);
  });

  // One stale entry that sorts first must not hide the entry that owns the install.
  it('finds the owning entry even when an earlier Kangentic entry cannot be read', () => {
    mocks.pacmanDatabase = {
      'kangentic-aaa-1.0-1': null,
      'kangentic-bin-0.55.0-1': installedFiles,
    };

    expect(isOwnedByPacman()).toBe(true);
  });

  // The pacman check has to run before the manifest check. Otherwise a pacman install that
  // also lacks app-update.yml would count a missing_manifest error for a normal state.
  it('stands down for pacman before the manifest check, counting nothing', () => {
    mocks.existsSyncMock.mockReturnValue(false);
    mocks.pacmanDatabase = { 'kangentic-bin-0.55.0-1': installedFiles };

    initUpdater(fakeWindow);

    expectNoOpHandlers();
    expect(mocks.autoUpdaterMock.on).not.toHaveBeenCalled();
    expect(mocks.trackEventMock).not.toHaveBeenCalled();
  });

  // Written from pacman's documented local database format (%FILES% header, root-relative
  // paths, trailing slash on directories, a %BACKUP% section of path<TAB>md5). No Arch host
  // was available to capture a real one.
  describe('with a files list in the format libalpm writes', () => {
    const libalpmFilesList = fs.readFileSync(
      path.join(__dirname, '..', 'fixtures', 'pacman-local-files-kangentic-bin.txt'),
      'utf8',
    );

    it('names the resources directory and nothing that merely sits under or beside it', () => {
      expect(pacmanFilesListDirectory(libalpmFilesList, '/opt/Kangentic/resources')).toBe(true);
      expect(pacmanFilesListDirectory(libalpmFilesList, '/opt/Kangentic/resources/app.asar/x')).toBe(false);
      expect(pacmanFilesListDirectory(libalpmFilesList, '/opt/Other/resources')).toBe(false);
      // A file is listed without a trailing slash, so it is not a directory hit.
      expect(pacmanFilesListDirectory(libalpmFilesList, '/opt/Kangentic/resources/app.asar')).toBe(false);
    });

    it('is claimed as owned when it is the entry of the running install', () => {
      mocks.pacmanDatabase = { 'kangentic-bin-0.55.0-1': libalpmFilesList };

      expect(isOwnedByPacman()).toBe(true);
    });
  });

  it('never reads the database on another platform', () => {
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    mocks.pacmanDatabase = { 'kangentic-bin-0.55.0-1': installedFiles };

    expect(isOwnedByPacman()).toBe(false);
  });

  it.each([
    ['kangentic-bin-0.55.0-1', true],
    ['kangentic-0.55.0-1', true],
    ['kangentic-git-0.55.0.r12.gabc1234-1', true],
    ['kangentics-1.0-1', false],
    ['not-kangentic-1.0-1', false],
    ['kangentic', false],
  ])('filters the database entry %s to %s', (entryName, expected) => {
    expect(isKangenticPackageEntry(entryName)).toBe(expected);
  });

  it('matches whole lines in the file list, so a longer path is not a hit', () => {
    expect(pacmanFilesListDirectory(installedFiles, '/opt/Kangentic/resources')).toBe(true);
    expect(pacmanFilesListDirectory(installedFiles, '/opt/Kangentic/resources/')).toBe(true);
    expect(pacmanFilesListDirectory(installedFiles.replace(/\n/g, '\r\n'), '/opt/Kangentic/resources')).toBe(true);
    expect(pacmanFilesListDirectory(installedFiles, '/opt/Kangentic')).toBe(true);
    expect(pacmanFilesListDirectory('%FILES%\nopt/Kangentic/resources/app.asar\n', '/opt/Kangentic/resources')).toBe(false);
  });
});
