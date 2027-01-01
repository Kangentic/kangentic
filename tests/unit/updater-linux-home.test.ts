/**
 * Linux updates that go into the home folder: when the updater offers a restart
 * with no password, and when it falls back to the package manager.
 * The real home-install module runs over a temp folder. Only the unpack itself,
 * Electron and electron-updater's classes are stood in for.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  created: [] as Array<{ kind: string }>,
  native: { once: vi.fn(), on: vi.fn() },
  relaunch: vi.fn(),
  quit: vi.fn(),
  unpack: vi.fn(),
  report: vi.fn(),
  track: vi.fn(),
  isShuttingDown: false,
}));

vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => '1.0.0', on: vi.fn(), relaunch: mocks.relaunch, quit: mocks.quit },
  BrowserWindow: class {},
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => mocks.handlers.set(channel, handler) },
  net: { fetch: vi.fn() },
  autoUpdater: mocks.native,
}));
vi.mock('electron-updater', async () => {
  const { EventEmitter: Emitter } = await import('node:events');
  class FakeUpdater extends Emitter {
    autoInstallOnAppQuit = true;
    autoDownload = true;
    downloadUpdate = vi.fn(async () => []);
    checkForUpdates = vi.fn(async () => null);
    quitAndInstall = vi.fn();
    constructor(readonly kind: string) {
      super();
      mocks.created.push(this);
    }
  }
  return {
    get autoUpdater() { throw new Error('a home install never asks electron-updater to pick'); },
    DebUpdater: class extends FakeUpdater { constructor() { super('deb'); } },
    RpmUpdater: class extends FakeUpdater { constructor() { super('rpm'); } },
  };
});
vi.mock('../../src/main/analytics/analytics', () => ({ trackEvent: mocks.track, sanitizeErrorMessage: (input: string) => input }));
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError: mocks.report }));
vi.mock('../../src/main/update-install-record', () => ({ patchUpdateInstallRecord: vi.fn(() => true), updateTriggerFor: () => 'unknown' }));
vi.mock('../../src/main/shutdown-state', () => ({ isShuttingDown: () => mocks.isShuttingDown, setShuttingDown: vi.fn() }));
vi.mock('../../src/main/linux-home-install/unpack-package', () => ({ unpackHomeVersion: mocks.unpack }));

import { followAutoUpdateSetting, getUpdateStatus, initUpdater, resetUpdaterStateForTests } from '../../src/main/updater';
import { RESTART_RECOUNT_MS, RESTART_SETTLE_MS } from '../../src/main/updater-restart-waiter';
import { initHomeInstall, leaveToPackageManager, resetHomeInstallForTests } from '../../src/main/linux-home-install/home-install';
import { readBaseInstall } from '../../src/main/linux-home-install/base-install';
import { readHomeInstallRecord, writeHomeInstallRecord } from '../../src/main/linux-home-install/home-install-record';
import { IPC } from '../../src/shared/ipc-channels';

interface FakeUpdater extends EventEmitter {
  kind: string;
  downloadUpdate: ReturnType<typeof vi.fn>;
  quitAndInstall: ReturnType<typeof vi.fn>;
}

const originalPlatform = process.platform;
const originalResourcesPath = process.resourcesPath;
const originalDataHome = process.env.XDG_DATA_HOME;
let sandbox: string;
let root: string;
let executable: string;

function installPackage(packageType: 'deb' | 'rpm'): void {
  const resources = path.join(path.dirname(executable), 'resources');
  fs.mkdirSync(resources, { recursive: true });
  fs.writeFileSync(path.join(resources, 'package-type'), packageType);
  fs.writeFileSync(path.join(resources, 'linux-base.json'), '{"version":"1.0.0","revision":1}');
  fs.writeFileSync(path.join(resources, 'app-update.yml'), '');
  fs.writeFileSync(executable, '');
  Object.defineProperty(process, 'resourcesPath', { value: resources, configurable: true });
}

function startUpdater(deps?: Parameters<typeof initUpdater>[1]): FakeUpdater {
  initUpdater({ isDestroyed: () => true } as unknown as Electron.BrowserWindow, deps);
  return mocks.created.at(-1) as FakeUpdater;
}

const release = (version: string): Record<string, unknown> => ({ version, releaseNotes: '', releaseDate: '' });
const download = (updater: FakeUpdater, version: string): boolean => updater.emit('update-downloaded', { ...release(version), downloadedFile: '/cache/update.deb' });
const clickRestart = (): unknown => mocks.handlers.get(IPC.UPDATE_INSTALL)?.();
/** Long enough for a settled unpack to reach the status. */
const settle = (): Promise<unknown> => new Promise((resolve) => setImmediate(resolve));
/** What the unpack reporter sent, as its stage and level. */
const unpackReports = (): unknown[] => mocks.report.mock.calls
  .filter((call) => (call[1] as Record<string, string>).source === 'updater_home_unpack')
  .map((call) => [(call[1] as Record<string, string>).stage, call[4]]);

/** Run as the 1.1.0 copy the package started. */
function runFromCopy(): void {
  fs.mkdirSync(path.join(root, '1.1.0'), { recursive: true });
  writeHomeInstallRecord(root, { base: readBaseInstall(executable) ?? undefined, versions: { '1.1.0': { confirmed: true } } });
  initHomeInstall(path.join(root, '1.1.0', 'kangentic'));
}

beforeEach(() => {
  // Resolved, since macOS keeps its temp folder behind a link and the app knows itself by resolved paths.
  sandbox = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-updater-home-')));
  process.env.XDG_DATA_HOME = path.join(sandbox, 'data');
  root = path.join(sandbox, 'data', 'kangentic', 'versions');
  executable = path.join(sandbox, 'opt', 'Kangentic', 'kangentic');
  Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
  for (const method of ['log', 'warn', 'error'] as const) vi.spyOn(console, method).mockImplementation(() => {});
  mocks.unpack.mockImplementation(async ({ version }: { version: string }) => {
    fs.mkdirSync(path.join(root, version), { recursive: true });
    return 'ready';
  });
  installPackage('deb');
  initHomeInstall(executable);
});

afterEach(() => {
  resetUpdaterStateForTests();
  resetHomeInstallForTests();
  mocks.created.length = 0;
  mocks.handlers.clear();
  for (const mock of [mocks.relaunch, mocks.quit, mocks.unpack, mocks.report, mocks.track, mocks.native.once]) mock.mockReset();
  mocks.isShuttingDown = false;
  vi.restoreAllMocks();
  Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
  Object.defineProperty(process, 'resourcesPath', { value: originalResourcesPath, configurable: true });
  if (originalDataHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = originalDataHome;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

describe('an update into the home folder', () => {
  it('is ready only once unpacked, asks for no password, and restarts through the package', async () => {
    let finishUnpack = (): void => {};
    mocks.unpack.mockImplementation(({ version }: { version: string }) => new Promise((resolve) => {
      finishUnpack = () => {
        fs.mkdirSync(path.join(root, version), { recursive: true });
        resolve('ready');
      };
    }));
    const updater = startUpdater();
    updater.emit('update-available', release('1.1.0'));
    download(updater, '1.1.0');
    // A check during the unpack finds the same release, and must not download it again.
    updater.emit('update-available', release('1.1.0'));
    await vi.waitFor(() => expect(mocks.unpack).toHaveBeenCalledTimes(1));
    expect(getUpdateStatus()).toMatchObject({ phase: 'downloading', version: '1.1.0' });
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(1);

    finishUnpack();
    await vi.waitFor(() => expect(getUpdateStatus()).toMatchObject({ phase: 'ready', version: '1.1.0', passwordRequired: false }));
    expect(updater.kind).toBe('deb');

    clickRestart();
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
    expect(readHomeInstallRecord(root).selectedVersion).toBe('1.1.0');
    expect([mocks.relaunch.mock.calls.length, mocks.quit.mock.calls.length]).toEqual([1, 1]);
  });

  it('that an earlier run unpacked is offered again without a download', async () => {
    const first = startUpdater();
    download(first, '1.1.0');
    await vi.waitFor(() => expect(getUpdateStatus().phase).toBe('ready'));
    resetUpdaterStateForTests();

    const second = startUpdater();
    expect(getUpdateStatus().phase).toBe('idle');
    second.emit('update-available', release('1.1.0'));
    expect(getUpdateStatus()).toMatchObject({ phase: 'ready', version: '1.1.0', passwordRequired: false });
    expect(second.downloadUpdate).not.toHaveBeenCalled();
  });

  it('that finds the disk full says so, and the next check tries again', async () => {
    mocks.unpack.mockRejectedValueOnce(new Error('Command failed: tar\ntar: write error: No space left on device'));
    const updater = startUpdater();
    updater.emit('update-available', release('1.1.0'));
    download(updater, '1.1.0');
    await vi.waitFor(() => expect(getUpdateStatus()).toMatchObject({ phase: 'blocked', version: '1.1.0' }));
    expect(mocks.report).not.toHaveBeenCalled();

    updater.emit('update-available', release('1.1.0'));
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(2);
    download(updater, '1.1.0');
    await vi.waitFor(() => expect(getUpdateStatus()).toMatchObject({ phase: 'ready', blocked: undefined }));
  });

  it('restarts through the package from a copy too', async () => {
    runFromCopy();
    const updater = startUpdater();
    download(updater, '1.2.0');
    await vi.waitFor(() => expect(getUpdateStatus()).toMatchObject({ phase: 'ready', version: '1.2.0' }));
    clickRestart();
    expect(mocks.relaunch.mock.calls).toEqual([[{ execPath: executable, args: process.argv.slice(1) }]]);
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
  });

  // electron-updater empties its cache for a new download, which could delete the deb in use.
  it('downloads nothing else while it unpacks, and takes a newer release once ready', async () => {
    let finishUnpack = (): void => {};
    mocks.unpack.mockImplementationOnce(({ version }: { version: string }) => new Promise((resolve) => {
      finishUnpack = () => {
        fs.mkdirSync(path.join(root, version), { recursive: true });
        resolve('ready');
      };
    }));
    const updater = startUpdater();
    updater.emit('update-available', release('1.1.0'));
    download(updater, '1.1.0');
    await vi.waitFor(() => expect(mocks.unpack).toHaveBeenCalledTimes(1));
    updater.emit('update-available', release('1.2.0'));
    // Soft, so a failure still releases the unpack that later tests wait their turn behind.
    expect.soft(updater.downloadUpdate).toHaveBeenCalledTimes(1);

    finishUnpack();
    await vi.waitFor(() => expect(getUpdateStatus()).toMatchObject({ phase: 'ready', version: '1.1.0' }));
    updater.emit('update-available', release('1.2.0'));
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(2);
    expect(getUpdateStatus()).toMatchObject({ phase: 'ready', version: '1.1.0' });
    download(updater, '1.2.0');
    await vi.waitFor(() => expect(getUpdateStatus()).toMatchObject({ phase: 'ready', version: '1.2.0', passwordRequired: false }));
  });

  it('counts one full disk once, however many checks meet it', async () => {
    mocks.unpack.mockRejectedValue(new Error('tar: write error: No space left on device'));
    const updater = startUpdater();
    for (const attempt of [1, 2]) {
      updater.emit('update-available', release('1.1.0'));
      download(updater, '1.1.0');
      await vi.waitFor(() => expect(mocks.unpack).toHaveBeenCalledTimes(attempt));
      await settle();
    }
    expect(getUpdateStatus().phase).toBe('blocked');
    expect(mocks.track.mock.calls.filter(([, properties]) => (properties as { message: string }).message === 'unpack_no_space')).toHaveLength(1);
  });

  // Each error is written on its own line, so the reporter's latch keys them apart.
  it.each([
    ['a timeout', Object.assign(new Error('timed out'), { killed: true, signal: 'SIGTERM' })],
    ['a killed program', Object.assign(new Error('killed'), { killed: false, signal: 'SIGKILL' })],
    ['too many open files', Object.assign(new Error('open'), { code: 'EMFILE' })],
  ])('tries again after %s, and leaves it to the package manager the third time', async (_name, failure) => {
    mocks.unpack.mockRejectedValue(failure);
    const updater = startUpdater();
    const check = async (attempt: number): Promise<void> => {
      updater.emit('update-available', release('1.1.0'));
      download(updater, '1.1.0');
      await vi.waitFor(() => expect(mocks.unpack).toHaveBeenCalledTimes(attempt));
      await settle();
    };
    for (const attempt of [1, 2]) {
      await check(attempt);
      expect(getUpdateStatus()).toMatchObject({ phase: 'idle', version: undefined });
      expect(unpackReports()).toEqual([]);
      expect(readHomeInstallRecord(root).versions['1.1.0']).toBeUndefined();
    }
    await check(3);
    expect(getUpdateStatus()).toMatchObject({ phase: 'ready', passwordRequired: true });
    expect(unpackReports()).toEqual([['unpack', 'warning']]);
    expect(readHomeInstallRecord(root).versions['1.1.0']).toMatchObject({ needsPackage: true });
  });

  it('marks and reports nothing for an unpack the quit cut short', async () => {
    mocks.unpack.mockRejectedValueOnce(new Error('unpack stopped'));
    const updater = startUpdater();
    mocks.isShuttingDown = true;
    download(updater, '1.1.0');
    await vi.waitFor(() => expect(mocks.unpack).toHaveBeenCalledTimes(1));
    await settle();
    expect(unpackReports()).toEqual([]);
    expect(readHomeInstallRecord(root).versions['1.1.0']).toBeUndefined();
    expect(getUpdateStatus().phase).toBe('idle');
  });

  it('mirrors the Automatic updates switch for the launch', () => {
    startUpdater();
    followAutoUpdateSetting(false);
    expect(readHomeInstallRecord(root).autoUpdate).toBe(false);
  });
});

describe('an update this Linux system is too old to run', () => {
  it.each(['deb', 'rpm'] as const)('leaves a %s install on its version, offers nothing and unpacks once a run', async (packageType) => {
    installPackage(packageType);
    initHomeInstall(executable);
    mocks.unpack.mockResolvedValue('unsupported_system');
    const updater = startUpdater();
    for (let check = 0; check < 2; check += 1) {
      updater.emit('update-available', release('1.1.0'));
      download(updater, '1.1.0');
      await vi.waitFor(() => expect(mocks.unpack).toHaveBeenCalledTimes(1));
      await settle();
      expect(getUpdateStatus()).toMatchObject({ phase: 'idle', version: undefined });
    }
    expect(updater.downloadUpdate).toHaveBeenCalledTimes(1);
    clickRestart();
    expect([updater.quitAndInstall.mock.calls.length, mocks.relaunch.mock.calls.length, mocks.quit.mock.calls.length]).toEqual([0, 0, 0]);
    // Not the package manager's either, at the next launch.
    expect(readHomeInstallRecord(root).versions['1.1.0']).toBeUndefined();
    expect(mocks.report).not.toHaveBeenCalled();
  });

  it('does not stand in the way of a later release it can run', async () => {
    mocks.unpack.mockResolvedValueOnce('unsupported_system');
    const updater = startUpdater();
    download(updater, '1.1.0');
    await vi.waitFor(() => expect(mocks.unpack).toHaveBeenCalledTimes(1));
    await settle();
    updater.emit('update-available', release('1.2.0'));
    download(updater, '1.2.0');
    await vi.waitFor(() => expect(getUpdateStatus()).toMatchObject({ phase: 'ready', version: '1.2.0' }));
  });

  // The download took the offered package's place, so a restart would ask for a password to install the refused one.
  it('takes back an offered update that only its replaced package could install', async () => {
    mocks.unpack.mockResolvedValueOnce('needs_base').mockResolvedValueOnce('unsupported_system');
    const updater = startUpdater();
    download(updater, '1.1.0');
    await vi.waitFor(() => expect(getUpdateStatus()).toMatchObject({ phase: 'ready', version: '1.1.0', passwordRequired: true }));
    updater.emit('update-available', release('1.2.0'));
    download(updater, '1.2.0');
    await vi.waitFor(() => expect(getUpdateStatus()).toMatchObject({ phase: 'idle', version: undefined }));
    expect(clickRestart()).toBe('unavailable');
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
  });

  it('ends a Restart to update that was waiting on agents for the replaced package', async () => {
    mocks.unpack.mockResolvedValueOnce('needs_base').mockResolvedValueOnce('unsupported_system');
    let working = 0;
    const agents = { countWorking: () => working, subscribe: () => () => {} };
    const updater = startUpdater({ isAutoUpdateEnabled: () => true, agents });
    download(updater, '1.1.0');
    await vi.waitFor(() => expect(getUpdateStatus()).toMatchObject({ phase: 'ready', version: '1.1.0' }));

    // Only the waiter's timers. The unpack and `settle` stay on the real event loop.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      working = 1;
      expect(clickRestart()).toBe('waiting');
      updater.emit('update-available', release('1.2.0'));
      download(updater, '1.2.0');
      await vi.waitFor(() => expect(getUpdateStatus()).toMatchObject({ phase: 'idle', version: undefined, waitingAgentCount: undefined }));

      // A waiter still running would find no agent working and install the refused package.
      working = 0;
      await vi.advanceTimersByTimeAsync(RESTART_RECOUNT_MS + RESTART_SETTLE_MS);
      expect([updater.quitAndInstall.mock.calls.length, mocks.relaunch.mock.calls.length, mocks.quit.mock.calls.length]).toEqual([0, 0, 0]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an offered update that is already in the home folder', async () => {
    const updater = startUpdater();
    download(updater, '1.1.0');
    await vi.waitFor(() => expect(getUpdateStatus()).toMatchObject({ phase: 'ready', version: '1.1.0' }));
    mocks.unpack.mockResolvedValueOnce('unsupported_system');
    updater.emit('update-available', release('1.2.0'));
    download(updater, '1.2.0');
    await vi.waitFor(() => expect(mocks.unpack).toHaveBeenCalledTimes(2));
    await settle();
    expect(getUpdateStatus()).toMatchObject({ phase: 'ready', version: '1.1.0', passwordRequired: false });
    clickRestart();
    expect(readHomeInstallRecord(root).selectedVersion).toBe('1.1.0');
    expect(updater.quitAndInstall).not.toHaveBeenCalled();
  });
});

describe('an update only the package manager can install', () => {
  it.each([
    ['needs a newer package', () => mocks.unpack.mockResolvedValueOnce('needs_base'), 0],
    ['cannot be unpacked', () => mocks.unpack.mockRejectedValueOnce(new Error('spawn EACCES /home/dev')), 1],
  ])('asks for the password when it %s, with the deb already here', async (_name, arrange, reports) => {
    arrange();
    const updater = startUpdater();
    download(updater, '1.1.0');
    await vi.waitFor(() => expect(getUpdateStatus()).toMatchObject({ phase: 'ready', passwordRequired: true }));
    clickRestart();
    expect(updater.quitAndInstall).toHaveBeenCalledWith(true, true);
    expect(mocks.relaunch).not.toHaveBeenCalled();
    expect(mocks.report).toHaveBeenCalledTimes(reports);
    expect(JSON.stringify(mocks.report.mock.calls)).not.toContain('/home/dev');
  });

  it('that would not start here is never unpacked again', async () => {
    leaveToPackageManager('1.1.0');
    const updater = startUpdater();
    download(updater, '1.1.0');
    expect(getUpdateStatus()).toMatchObject({ phase: 'ready', passwordRequired: true });
    expect(mocks.unpack).not.toHaveBeenCalled();
  });

  it('reopens the package, not the old copy, when it is installed from a copy', async () => {
    const running = startUpdater();
    download(running, '1.1.0');
    await vi.waitFor(() => expect(getUpdateStatus().phase).toBe('ready'));
    initHomeInstall(path.join(root, '1.1.0', 'kangentic'));
    leaveToPackageManager('1.2.0');
    resetUpdaterStateForTests();

    const updater = startUpdater();
    download(updater, '1.2.0');
    clickRestart();
    expect(updater.quitAndInstall).toHaveBeenCalledWith(true, false);
    expect(mocks.relaunch).not.toHaveBeenCalled();
    const [event, relaunch] = mocks.native.once.mock.calls[0] as [string, () => void];
    expect(event).toBe('before-quit-for-update');
    relaunch();
    expect(mocks.relaunch).toHaveBeenCalledWith(expect.objectContaining({ execPath: executable }));
  });

  it('is not unpacked again when the record cannot be saved either', async () => {
    mocks.unpack.mockRejectedValue(new Error('spawn EACCES'));
    const realRename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('state.json')) throw Object.assign(new Error('read only'), { code: 'EROFS' });
      realRename(from, to);
    });
    const updater = startUpdater();
    download(updater, '1.1.0');
    await vi.waitFor(() => expect(getUpdateStatus()).toMatchObject({ phase: 'ready', passwordRequired: true }));
    download(updater, '1.1.0');
    await settle();
    expect(mocks.unpack).toHaveBeenCalledTimes(1);
  });

  it('asks once for the relaunch, however often a declined password is retried', () => {
    runFromCopy();
    leaveToPackageManager('1.2.0');
    const updater = startUpdater();
    download(updater, '1.2.0');
    clickRestart();
    updater.emit('error', new Error('Command pkexec exited with code 126'));
    clickRestart();
    expect(updater.quitAndInstall).toHaveBeenCalledTimes(2);
    expect(mocks.native.once).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['needs a newer package', () => mocks.unpack.mockResolvedValue('needs_base')],
    ['cannot be unpacked', () => mocks.unpack.mockRejectedValue(new Error('spawn EPERM'))],
  ])('is not downloaded again in this run on an rpm system when it %s', async (_name, arrange) => {
    installPackage('rpm');
    initHomeInstall(executable);
    arrange();
    const updater = startUpdater();
    updater.emit('update-available', release('1.1.0'));
    download(updater, '1.1.0');
    await vi.waitFor(() => expect(getUpdateStatus()).toMatchObject({ phase: 'idle', version: undefined }));
    updater.emit('update-available', release('1.1.0'));
    download(updater, '1.1.0');
    await settle();
    expect([updater.downloadUpdate.mock.calls.length, mocks.unpack.mock.calls.length]).toEqual([1, 1]);
    expect(getUpdateStatus()).toMatchObject({ phase: 'idle', version: undefined });
  });

  it('downloads the rpm at the next start on an rpm system, which cannot install the deb', async () => {
    installPackage('rpm');
    initHomeInstall(executable);
    mocks.unpack.mockResolvedValueOnce('needs_base');
    const updater = startUpdater();
    expect(updater.kind).toBe('deb');
    updater.emit('update-available', release('1.1.0'));
    download(updater, '1.1.0');
    await vi.waitFor(() => expect(getUpdateStatus()).toMatchObject({ phase: 'idle', version: undefined }));
    resetUpdaterStateForTests();

    const next = startUpdater();
    expect(next.kind).toBe('rpm');
    download(next, '1.1.0');
    expect(getUpdateStatus()).toMatchObject({ phase: 'ready', passwordRequired: true });
  });
});
