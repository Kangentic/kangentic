import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const mocks = vi.hoisted(() => ({
  electronMock: {
    app: { isPackaged: true },
    BrowserWindow: class {},
    ipcMain: { handle: vi.fn() },
  },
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
}));

vi.mock('electron', () => mocks.electronMock);
vi.mock('electron-updater', () => ({ autoUpdater: mocks.autoUpdaterMock }));
vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: mocks.trackEventMock,
  sanitizeErrorMessage: (input: string) => input,
}));
vi.mock('fs', async () => {
  const actual = await vi.importActual<typeof import('fs')>('fs');
  return { ...actual, existsSync: mocks.existsSyncMock };
});

import { initUpdater, updaterLogger } from '../../src/main/updater';
import { IPC } from '../../src/shared/ipc-channels';
import { filterBreadcrumb } from '../../src/shared/sentry-breadcrumbs';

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
 * `supported: false`; the three actions are no-ops.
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
  for (const channel of [IPC.UPDATE_CHECK, IPC.UPDATE_INSTALL, IPC.UPDATE_CANCEL_INSTALL]) {
    expect(handlers.get(channel)?.()).toBeUndefined();
  }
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
 * console. The Sentry breadcrumb policy (src/shared/sentry-breadcrumbs.ts)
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
    // modal's explicit "Restart to update" instead.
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

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    Object.defineProperty(process, 'resourcesPath', { value: '/fake/resources', configurable: true });
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    mocks.electronMock.app.isPackaged = true;
    mocks.electronMock.ipcMain.handle.mockReset();
    mocks.autoUpdaterMock.on.mockReset();
    mocks.autoUpdaterMock.checkForUpdates.mockReset();
    mocks.autoUpdaterMock.checkForUpdates.mockResolvedValue(undefined);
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
    ipcHandler(IPC.UPDATE_INSTALL)();
    expect(mocks.autoUpdaterMock.quitAndInstall).toHaveBeenCalledWith(true, true);
    updater.stopUpdaterTimers();
  });

  it('waits while agents work, Cancel goes back to ready, and it restarts once they stop', async () => {
    const updater = await import('../../src/main/updater');
    const agents = new FakeAgents();
    agents.working = 2;
    updater.initUpdater(fakeWindow, { isAutoUpdateEnabled: () => false, agents });
    fireDownloaded();

    ipcHandler(IPC.UPDATE_INSTALL)();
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
});

/**
 * quitAndInstallIfUpdatePending(): the restart route a Graphics acceleration
 * toggle takes when a downloaded update is already waiting. A plain
 * app.relaunch() with autoInstallOnAppQuit on would let the installer run
 * silently on quit WITHOUT relaunching, and it then closes the instance the
 * relaunch just started, leaving the user with no app at all. This installs
 * and force-relaunches in one step instead - the same call the release-notes
 * modal's "Restart to update" button makes.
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
    // after the install, matching the release-notes modal's own call.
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
