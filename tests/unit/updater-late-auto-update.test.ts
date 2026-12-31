/**
 * Turning Automatic updates on after an update downloaded (task #1565).
 *
 * electron-updater reads `autoInstallOnAppQuit` once, as a download finishes:
 * NsisUpdater then adds its install-on-quit handler, and MacUpdater then hands
 * the zip to Squirrel. So a flag that only turned on later armed neither, and on
 * macOS Restart to update waited forever for a handoff the flag said was done.
 *
 * The real updater classes run here, because the bug is in when THEY read the
 * flag. Only Electron, the feed and the installer's own start are stood in for.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import Module, { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';

const RUNNING_VERSION = '1.0.0';
const NEW_VERSION = '1.1.0';
const CACHE_DIR_NAME = 'late-auto-update-test';
/** electron-updater reads files and hashes for real, so a loaded machine needs more than the 1 s default. */
const REAL_IO_WAIT = { timeout: 15_000 };

/** Squirrel.Mac as MacUpdater uses it: read the feed, fetch the zip, say so. */
class FakeSquirrel extends EventEmitter {
  handoffs = 0;
  installs = 0;
  private feed: { url: string; headers: Record<string, string> } | null = null;

  setFeedURL(feed: { url: string; headers: Record<string, string> }): void {
    this.feed = feed;
  }

  checkForUpdates(): void {
    this.handoffs += 1;
    void this.fetchUpdate();
  }

  quitAndInstall(): void {
    this.installs += 1;
  }

  private async fetchUpdate(): Promise<void> {
    if (!this.feed) throw new Error('checkForUpdates before setFeedURL');
    const answer = await fetch(`${this.feed.url}/`, { headers: this.feed.headers });
    const { url } = (await answer.json()) as { url: string };
    await (await fetch(url)).arrayBuffer();
    this.emit('update-downloaded');
  }
}

const mocks = vi.hoisted(() => ({
  ipcHandlers: new Map<string, (...args: unknown[]) => unknown>(),
  electron: {} as Record<string, unknown>,
  autoUpdater: null as unknown,
}));

vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => '1.0.0', on: vi.fn() },
  BrowserWindow: class {},
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => mocks.ipcHandlers.set(channel, handler) },
  net: { fetch: vi.fn() },
  get autoUpdater() {
    return mocks.electron.autoUpdater;
  },
}));
vi.mock('electron-updater', () => ({
  get autoUpdater() {
    return mocks.autoUpdater;
  },
}));
vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: vi.fn(),
  sanitizeErrorMessage: (input: string) => input,
}));

import { followAutoUpdateSetting, getUpdateStatus, initUpdater, resetUpdaterStateForTests } from '../../src/main/updater';
import { IPC } from '../../src/shared/ipc-channels';

/** The parts of a real updater the test drives or looks at. */
interface RealUpdater extends EventEmitter {
  setFeedURL(options: unknown): void;
  updateConfigPath: string;
  closeServerIfExists?(): void;
  doInstall?(options: unknown): boolean;
}
type UpdaterConstructor = new (options: null, appAdapter: unknown) => RealUpdater;
type ModuleLoad = (request: string, ...rest: unknown[]) => unknown;

const moduleInternals = Module as unknown as { _load: ModuleLoad };
const realLoad = moduleInternals._load;
const requireFromTest = createRequire(import.meta.url);

describe('turning Automatic updates on after an update downloaded', () => {
  const originalPlatform = process.platform;
  const originalResourcesPath = process.resourcesPath;
  let sandbox: string;
  let squirrel: FakeSquirrel;
  let updater: RealUpdater;
  let quitHandlers: Array<(exitCode: number) => void>;
  let installerStarts: number;

  beforeAll(() => {
    // electron-updater is not bundled, so its own `require('electron')` skips
    // vi.mock and would find the npm package's path string.
    moduleInternals._load = (request, ...rest) => (request === 'electron' ? mocks.electron : realLoad(request, ...rest));
  });

  afterAll(() => {
    moduleInternals._load = realLoad;
  });

  beforeEach(() => {
    sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-late-auto-update-'));
    squirrel = new FakeSquirrel();
    mocks.electron.autoUpdater = squirrel;
    quitHandlers = [];
    installerStarts = 0;
    fs.writeFileSync(path.join(sandbox, 'app-update.yml'), `provider: custom\nupdaterCacheDirName: ${CACHE_DIR_NAME}\n`);
    Object.defineProperty(process, 'resourcesPath', { value: sandbox, configurable: true });
  });

  afterEach(() => {
    updater.closeServerIfExists?.();
    resetUpdaterStateForTests();
    mocks.ipcHandlers.clear();
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    Object.defineProperty(process, 'resourcesPath', { value: originalResourcesPath, configurable: true });
    fs.rmSync(sandbox, { recursive: true, force: true });
  });

  /** Start the app on `platform` and download the new version with the switch as given. */
  async function downloadWithSwitch(platform: 'win32' | 'darwin', enabled: boolean): Promise<void> {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    const fileName = platform === 'darwin' ? 'update.zip' : 'Setup.exe';
    const contents = Buffer.from('a downloaded update');
    const sha512 = createHash('sha512').update(contents).digest('base64');
    // Already in the cache, so the download step finishes with no network.
    const pending = path.join(sandbox, CACHE_DIR_NAME, 'pending');
    fs.mkdirSync(pending, { recursive: true });
    fs.writeFileSync(path.join(pending, fileName), contents);
    fs.writeFileSync(
      path.join(pending, 'update-info.json'),
      JSON.stringify({ fileName, sha512, isAdminRightsRequired: false }),
    );

    const className = platform === 'darwin' ? 'MacUpdater' : 'NsisUpdater';
    const loaded = requireFromTest(`electron-updater/out/${className}.js`) as Record<string, UpdaterConstructor>;
    updater = new loaded[className](null, {
      version: RUNNING_VERSION,
      name: 'late-auto-update-test',
      isPackaged: true,
      appUpdateConfigPath: path.join(sandbox, 'app-update.yml'),
      userDataPath: sandbox,
      baseCachePath: sandbox,
      whenReady: () => Promise.resolve(),
      quit: () => {},
      relaunch: () => {},
      onQuit: (handler: (exitCode: number) => void) => quitHandlers.push(handler),
    });
    updater.doInstall = () => {
      installerStarts += 1;
      return true;
    };
    const file = { url: fileName, sha512, size: contents.length };
    updater.setFeedURL({
      provider: 'custom',
      updateProvider: class {
        isUseMultipleRangeRequest = false;
        fileExtraDownloadHeaders = null;
        getLatestVersion = async () => ({ version: NEW_VERSION, files: [file], releaseDate: '2026-01-01T00:00:00.000Z' });
        resolveFiles = () => [{ url: new URL(`https://updates.invalid/${fileName}`), info: file }];
        setRequestHeaders = () => {};
      },
    });
    mocks.autoUpdater = updater;

    const window = { isDestroyed: () => false, webContents: { send: () => {} } } as unknown as Electron.BrowserWindow;
    initUpdater(window, {
      isAutoUpdateEnabled: () => enabled,
      agents: { countWorking: () => 0, onActivity: () => () => {} } as never,
    });
    await mocks.ipcHandlers.get(IPC.UPDATE_CHECK)?.({});
    await vi.waitFor(() => expect(getUpdateStatus().phase).toBe('ready'), REAL_IO_WAIT);
  }

  function quitNormally(): void {
    for (const handler of quitHandlers) handler(0);
  }

  it('installs on the next quit on Windows', async () => {
    await downloadWithSwitch('win32', false);
    quitNormally();
    expect(installerStarts).toBe(0);

    followAutoUpdateSetting(true);

    await vi.waitFor(() => expect(quitHandlers).toHaveLength(1), REAL_IO_WAIT);
    quitNormally();
    expect(installerStarts).toBe(1);
  });

  it('hands the update to Squirrel on macOS, so Restart to update installs it', async () => {
    await downloadWithSwitch('darwin', false);
    expect(squirrel.handoffs).toBe(0);

    followAutoUpdateSetting(true);

    await vi.waitFor(() => expect(squirrel.handoffs).toBe(1), REAL_IO_WAIT);
    mocks.ipcHandlers.get(IPC.UPDATE_INSTALL)?.({});
    await vi.waitFor(() => expect(squirrel.installs).toBe(1), REAL_IO_WAIT);
  });

  it('still installs nothing on quit once it is turned off again', async () => {
    await downloadWithSwitch('win32', true);
    await vi.waitFor(() => expect(quitHandlers).toHaveLength(1), REAL_IO_WAIT);

    followAutoUpdateSetting(false);
    quitNormally();
    expect(installerStarts).toBe(0);

    // Off and on again: the download is armed already, and is not armed twice.
    followAutoUpdateSetting(true);
    quitNormally();
    expect(quitHandlers).toHaveLength(1);
    expect(installerStarts).toBe(1);
  });
});
