/**
 * The Windows launch install (task #1565). It runs before the app has a window,
 * so every path here must end in the app open or an installer that opens it:
 * a wrong `exit` is a click that opens nothing, and a try that is not saved
 * first would run a failing installer on every launch.
 */
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  autoUpdater: { autoDownload: true, logger: null as unknown, checkForUpdates: vi.fn(), downloadUpdate: vi.fn() },
  spawn: vi.fn(),
  report: vi.fn(),
  manifest: { exists: true, path: '' },
}));

vi.mock('electron', () => ({ app: { getVersion: () => '1.0.0' } }));
vi.mock('electron-updater', () => ({ autoUpdater: mocks.autoUpdater }));
vi.mock('node:child_process', () => ({ spawn: mocks.spawn }));
vi.mock('../../src/main/updater', () => ({
  manifestExists: () => mocks.manifest.exists,
  manifestPath: () => mocks.manifest.path,
  updaterLogger: {},
}));
vi.mock('../../src/main/analytics/handled-report', () => ({
  createChokepointReporter: () => ({ report: mocks.report }),
}));

import { PATHS } from '../../src/main/config/paths';
import { patchUpdateInstallRecord, readUpdateInstallRecord } from '../../src/main/update-install-record';
import { INSTALLER_RUN_LIMIT_MS, LAUNCH_CHECK_LIMIT_MS, REOPEN_NOTE_NAME, installUpdateAtLaunch } from '../../src/main/updater-launch-install';

const PACKAGE_BYTES = 'the installer';
const PACKAGE_HASH = createHash('sha512').update(PACKAGE_BYTES).digest('base64');
const INSTALLER_PID = 4242;

let localAppData: string;
let pendingFolder: string;

function writePending(overrides: Record<string, unknown> = {}): void {
  const info = { fileName: 'app-1.1.0.exe', sha512: PACKAGE_HASH, isAdminRightsRequired: false, ...overrides };
  fs.writeFileSync(path.join(pendingFolder, 'update-info.json'), JSON.stringify(info));
}

function feedOffers(version: string, sha512 = PACKAGE_HASH): void {
  mocks.autoUpdater.checkForUpdates.mockResolvedValue({
    isUpdateAvailable: true,
    updateInfo: { version, files: [{ url: `app-${version}.exe`, sha512 }] },
  });
}

/** An installer that starts, or one Windows refuses to run. */
function installerAnswers(answer: 'spawn' | Error): void {
  mocks.spawn.mockImplementation(() => {
    const child = Object.assign(new EventEmitter(), { pid: INSTALLER_PID, unref: vi.fn() });
    setImmediate(() => (answer === 'spawn' ? child.emit('spawn') : child.emit('error', answer)));
    return child;
  });
}

beforeEach(() => {
  localAppData = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-install-'));
  pendingFolder = path.join(localAppData, 'app-updater', 'pending');
  fs.mkdirSync(pendingFolder, { recursive: true });
  fs.writeFileSync(path.join(pendingFolder, 'app-1.1.0.exe'), PACKAGE_BYTES);
  writePending();
  mocks.manifest.exists = true;
  mocks.manifest.path = path.join(localAppData, 'app-update.yml');
  fs.writeFileSync(mocks.manifest.path, 'provider: github\nupdaterCacheDirName: app-updater\n');
  vi.stubEnv('LOCALAPPDATA', localAppData);
  vi.spyOn(console, 'log').mockImplementation(() => {});
  fs.mkdirSync(PATHS.configDir, { recursive: true });
  fs.rmSync(path.join(PATHS.configDir, 'update-install.json'), { force: true });
  patchUpdateInstallRecord({ downloadedVersion: '1.1.0' });
  mocks.autoUpdater.checkForUpdates.mockReset();
  mocks.autoUpdater.downloadUpdate.mockReset();
  mocks.spawn.mockReset();
  mocks.report.mockReset();
  feedOffers('1.1.0');
  installerAnswers('spawn');
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  fs.rmSync(localAppData, { recursive: true, force: true });
});

describe('installUpdateAtLaunch', () => {
  it('starts the downloaded installer with its window showing, and records the try, the trigger and the installer', async () => {
    let recordAtStart: unknown;
    installerAnswers('spawn');
    const start = mocks.spawn.getMockImplementation();
    mocks.spawn.mockImplementation((...args: unknown[]) => {
      recordAtStart = readUpdateInstallRecord();
      return start?.(...args);
    });

    expect(await installUpdateAtLaunch(true)).toBe('exit');
    // No /S, which would hide the window; --force-run opens the new version.
    expect(mocks.spawn).toHaveBeenCalledWith(
      path.join(pendingFolder, 'app-1.1.0.exe'),
      ['--updated', '--force-run'],
      expect.objectContaining({ detached: true, stdio: 'ignore' }),
    );
    // On disk before the installer ran, so a failing one cannot run on every launch.
    expect(recordAtStart).toMatchObject({ triedAtLaunch: '1.1.0', trigger: { word: 'launch', version: '1.1.0' } });
    expect(readUpdateInstallRecord().trigger?.installerPid).toBe(INSTALLER_PID);
    expect(mocks.autoUpdater.downloadUpdate).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    ['nothing has downloaded', () => patchUpdateInstallRecord({ downloadedVersion: undefined })],
    ['the download is the running version', () => patchUpdateInstallRecord({ downloadedVersion: '1.0.0' })],
    ['this version was tried at a launch before', () => patchUpdateInstallRecord({ triedAtLaunch: '1.1.0' })],
    ['the build has no update manifest', () => { mocks.manifest.exists = false; }],
    ['the package is gone', () => fs.rmSync(path.join(pendingFolder, 'app-1.1.0.exe'))],
    ['installing needs an administrator', () => writePending({ isAdminRightsRequired: true })],
    ['the pending file name points outside its folder', () => {
      // A whole installer is there, so only the name check can refuse it.
      fs.writeFileSync(path.join(pendingFolder, '..', 'app-1.1.0.exe'), PACKAGE_BYTES);
      writePending({ fileName: '../app-1.1.0.exe' });
    }],
    ['the pending file is not an installer', () => {
      fs.writeFileSync(path.join(pendingFolder, 'app-1.1.0.zip'), PACKAGE_BYTES);
      writePending({ fileName: 'app-1.1.0.zip' });
    }],
  ])('opens the app with no feed check when %s', async (_label, arrange) => {
    arrange();
    expect(await installUpdateAtLaunch(true)).toBe('open');
    expect(mocks.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('opens the app with no feed check when Automatic updates is off', async () => {
    expect(await installUpdateAtLaunch(false)).toBe('open');
    expect(mocks.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    ['the feed has moved on to a newer version', () => feedOffers('1.2.0', 'another hash')],
    ['the feed lists another file for this version', () => feedOffers('1.1.0', 'another hash')],
    ['the file on disk is damaged', () => fs.writeFileSync(path.join(pendingFolder, 'app-1.1.0.exe'), 'cut sho')],
    ['the feed offers no update', () => mocks.autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: false })],
    ['the computer is offline', () => mocks.autoUpdater.checkForUpdates.mockRejectedValue(new Error('net::ERR_INTERNET_DISCONNECTED'))],
  ])('opens the app and keeps the one try when %s', async (_label, arrange) => {
    arrange();
    expect(await installUpdateAtLaunch(true)).toBe('open');
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(readUpdateInstallRecord().triedAtLaunch).toBeUndefined();
  });

  it('opens the app at the time limit when the feed never answers', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    mocks.autoUpdater.checkForUpdates.mockReturnValue(new Promise(() => {}));
    let answer: string | undefined;
    const result = installUpdateAtLaunch(true).then((value) => { answer = value; });
    await vi.advanceTimersByTimeAsync(LAUNCH_CHECK_LIMIT_MS - 1);
    expect(answer).toBeUndefined();
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(answer).toBe('open');
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('opens the app and reports it when the installer cannot start, and never tries that version again', async () => {
    installerAnswers(Object.assign(new Error('spawn EACCES'), { code: 'EACCES' }));
    expect(await installUpdateAtLaunch(true)).toBe('open');
    expect(mocks.report).toHaveBeenCalledTimes(1);

    mocks.spawn.mockClear();
    expect(await installUpdateAtLaunch(true)).toBe('open');
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('does not install when the try cannot be saved, since nothing would stop the next launch from trying again', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(fs, 'writeFileSync').mockImplementation(() => {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    });
    expect(await installUpdateAtLaunch(true)).toBe('open');
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
});

describe('opening the app again around an install', () => {
  function installerIs(state: 'running' | 'gone'): void {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      if (state === 'gone') throw Object.assign(new Error('kill ESRCH'), { code: 'ESRCH' });
      return true;
    });
  }

  function saveTrigger(word: 'quit' | 'restart' | 'launch', version: string, ageMs: number): void {
    patchUpdateInstallRecord({
      trigger: { word, version, startedAt: Date.now() - ageMs, ...(word === 'launch' ? { installerPid: INSTALLER_PID } : {}) },
    });
  }

  it('ends quietly while a launch install is still running', async () => {
    saveTrigger('launch', '1.1.0', 5_000);
    patchUpdateInstallRecord({ triedAtLaunch: '1.1.0' });
    installerIs('running');
    expect(await installUpdateAtLaunch(true)).toBe('exit');
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    ['its installer failed and is gone', () => { saveTrigger('launch', '1.1.0', 5_000); installerIs('gone'); }],
    ['its installer has hung past the limit', () => { saveTrigger('launch', '1.1.0', INSTALLER_RUN_LIMIT_MS + 1); installerIs('running'); }],
    // The installer opens the new version itself and is still alive for a moment.
    ['this is the updated app', () => { saveTrigger('launch', '1.0.0', 5_000); installerIs('running'); }],
  ])('opens after a launch install when %s', async (_label, arrange) => {
    patchUpdateInstallRecord({ triedAtLaunch: '1.1.0' });
    arrange();
    expect(await installUpdateAtLaunch(true)).toBe('open');
  });

  /** Windows refuses to open a running program's file for writing. */
  function silentInstallerIsRunning(): void {
    vi.spyOn(fs.promises, 'open').mockRejectedValue(Object.assign(new Error('EBUSY'), { code: 'EBUSY' }));
  }
  const noteExists = (): boolean => fs.existsSync(path.join(pendingFolder, REOPEN_NOTE_NAME));

  // The installer would close this copy of the app, and a quit's installer opens nothing afterwards.
  it('ends while a quit install is running, and asks its installer to open the new version', async () => {
    saveTrigger('quit', '1.1.0', 3_000);
    silentInstallerIsRunning();
    expect(await installUpdateAtLaunch(true)).toBe('exit');
    expect(noteExists()).toBe(true);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('ends while a restart install is running, whose installer opens the new version itself', async () => {
    saveTrigger('restart', '1.1.0', 3_000);
    silentInstallerIsRunning();
    expect(await installUpdateAtLaunch(true)).toBe('exit');
    expect(noteExists()).toBe(false);
  });

  it('opens when the running installer cannot be asked to open the new version', async () => {
    silentInstallerIsRunning();
    vi.spyOn(fs.promises, 'writeFile').mockRejectedValue(Object.assign(new Error('EACCES'), { code: 'EACCES' }));
    saveTrigger('quit', '1.1.0', 3_000);
    expect(await installUpdateAtLaunch(true)).toBe('open');
  });

  // Only one installer may run, so a hung one leaves nothing to start and nothing to ask.
  it.each<['quit' | 'restart']>([['quit'], ['restart']])('opens beside a %s installer still running past the limit, and keeps the try and the note', async (word) => {
    saveTrigger(word, '1.1.0', INSTALLER_RUN_LIMIT_MS + 1);
    silentInstallerIsRunning();
    fs.writeFileSync(path.join(pendingFolder, REOPEN_NOTE_NAME), '');
    expect(await installUpdateAtLaunch(true)).toBe('open');
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(readUpdateInstallRecord().triedAtLaunch).toBeUndefined();
    expect(noteExists()).toBe(true);
  });

  // Turning the switch off does not stop an installer that already runs.
  it.each<['quit' | 'restart', boolean]>([['quit', true], ['restart', false]])('ends while a %s install is running with Automatic updates off', async (word, asksToReopen) => {
    saveTrigger(word, '1.1.0', 3_000);
    silentInstallerIsRunning();
    expect(await installUpdateAtLaunch(false)).toBe('exit');
    expect(noteExists()).toBe(asksToReopen);
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('drops a note whose installer failed, so a later quit does not open the app again', async () => {
    saveTrigger('quit', '1.1.0', 3_000);
    fs.writeFileSync(path.join(pendingFolder, REOPEN_NOTE_NAME), '');
    expect(await installUpdateAtLaunch(true)).toBe('open');
    expect(noteExists()).toBe(false);
  });

  // The installer allows one copy of itself: a second would end at once and open nothing.
  it.each<['quit' | 'restart']>([['quit'], ['restart']])('starts no second installer just after a %s started one, and keeps the try', async (word) => {
    saveTrigger(word, '1.1.0', 1_000);
    expect(await installUpdateAtLaunch(true)).toBe('open');
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(readUpdateInstallRecord().triedAtLaunch).toBeUndefined();
  });

  it('installs at a later launch when the quit install did not take', async () => {
    saveTrigger('quit', '1.1.0', INSTALLER_RUN_LIMIT_MS + 1);
    expect(await installUpdateAtLaunch(true)).toBe('exit');
    expect(readUpdateInstallRecord().trigger?.word).toBe('launch');
  });
});

/**
 * The launch install reads electron-updater's cache by its own copy of the
 * layout, and finding nothing there is silent. So here electron-updater's own
 * code writes it: a bump that moves the folder or renames a field fails here
 * instead of ending the launch install with no error.
 */
describe('the package electron-updater leaves on disk', () => {
  const requireFromTest = createRequire(import.meta.url);

  /** electron-updater's own download bookkeeping, used to write what a finished download leaves. */
  interface DownloadHelper {
    cacheDirForPendingUpdate: string;
    setDownloadedFile(
      downloadedFile: string,
      packageFile: null,
      versionInfo: { version: string },
      fileInfo: { info: { sha512: string; isAdminRightsRequired?: boolean } },
      updateFileName: string,
      isSaveCache: boolean,
    ): Promise<void>;
  }

  /** Finish a download the way electron-updater does, and return the installer it left. */
  async function finishDownload(isAdminRightsRequired: boolean): Promise<string> {
    // Nothing written by hand stays, so only the library's files can answer.
    fs.rmSync(path.join(localAppData, 'app-updater'), { recursive: true, force: true });
    const { DownloadedUpdateHelper } = requireFromTest('electron-updater/out/DownloadedUpdateHelper.js') as {
      DownloadedUpdateHelper: new (cacheDir: string) => DownloadHelper;
    };
    const { getAppCacheDir } = requireFromTest('electron-updater/out/AppAdapter.js') as { getAppCacheDir: () => string };
    const platform = process.platform;
    let cacheRoot: string;
    // It picks the folder by platform, and the launch install is Windows only.
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      cacheRoot = getAppCacheDir();
    } finally {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    }
    const helper = new DownloadedUpdateHelper(path.join(cacheRoot, 'app-updater'));
    const file = path.join(helper.cacheDirForPendingUpdate, 'app-1.1.0.exe');
    fs.mkdirSync(helper.cacheDirForPendingUpdate, { recursive: true });
    fs.writeFileSync(file, PACKAGE_BYTES);
    await helper.setDownloadedFile(
      file,
      null,
      { version: '1.1.0' },
      { info: { sha512: PACKAGE_HASH, isAdminRightsRequired } },
      'app-1.1.0.exe',
      true,
    );
    return file;
  }

  it('is found where the library wrote it, and installed', async () => {
    const file = await finishDownload(false);
    expect(await installUpdateAtLaunch(true)).toBe('exit');
    expect(mocks.spawn).toHaveBeenCalledWith(file, expect.any(Array), expect.any(Object));
  });

  it('is left alone when the library marks it as needing an administrator', async () => {
    await finishDownload(true);
    expect(await installUpdateAtLaunch(true)).toBe('open');
    expect(mocks.autoUpdater.checkForUpdates).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
});

/** The package is read while the feed answers, so neither may outlast the other. */
describe('reading the package while the feed answers', () => {
  /** A read that never ends by itself, and stops only when its signal aborts. */
  function endlessRead(): { stream: Readable; signal: () => AbortSignal | undefined } {
    let signal: AbortSignal | undefined;
    const stream = new Readable({ read() {} });
    vi.spyOn(fs, 'createReadStream').mockImplementation(((_file: unknown, options: { signal: AbortSignal }) => {
      signal = options.signal;
      signal.addEventListener('abort', () => stream.destroy(new Error('aborted')));
      return stream;
    }) as unknown as typeof fs.createReadStream);
    return { stream, signal: () => signal };
  }

  /** Real event loop turns, which the fake timers leave alone. */
  async function settle(): Promise<void> {
    for (let turn = 0; turn < 5; turn += 1) await new Promise((resolve) => setImmediate(resolve));
  }

  const unhandled: unknown[] = [];
  const noteUnhandled = (reason: unknown): void => { unhandled.push(reason); };

  beforeEach(() => {
    unhandled.length = 0;
    process.on('unhandledRejection', noteUnhandled);
    // Never advanced unless a test says so, so the time limit cannot answer for the code.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
  });

  afterEach(() => {
    process.off('unhandledRejection', noteUnhandled);
  });

  it('tells electron-updater not to download before it asks the feed', async () => {
    mocks.autoUpdater.autoDownload = true;
    let downloadsWhenAsked: boolean | undefined;
    mocks.autoUpdater.checkForUpdates.mockImplementation(async () => {
      downloadsWhenAsked = mocks.autoUpdater.autoDownload;
      return { isUpdateAvailable: false };
    });
    await installUpdateAtLaunch(true);
    expect(downloadsWhenAsked).toBe(false);
  });

  it('stops the read once the check runs out of time', async () => {
    const read = endlessRead();
    mocks.autoUpdater.checkForUpdates.mockReturnValue(new Promise(() => {}));
    const result = installUpdateAtLaunch(true);
    expect(read.signal()?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(LAUNCH_CHECK_LIMIT_MS);
    expect(await result).toBe('open');
    expect(read.signal()?.aborted).toBe(true);
    await settle();
    expect(unhandled).toEqual([]);
  });

  it('stops the read when the feed rejects', async () => {
    const read = endlessRead();
    mocks.autoUpdater.checkForUpdates.mockRejectedValue(new Error('net::ERR_INTERNET_DISCONNECTED'));
    expect(await installUpdateAtLaunch(true)).toBe('open');
    expect(read.signal()?.aborted).toBe(true);
    await settle();
    expect(unhandled).toEqual([]);
  });

  it('handles a read that fails while the feed is still answering', async () => {
    const read = endlessRead();
    let answerFeed: (value: unknown) => void = () => {};
    mocks.autoUpdater.checkForUpdates.mockReturnValue(new Promise((resolve) => { answerFeed = resolve; }));
    const result = installUpdateAtLaunch(true);
    read.stream.destroy(Object.assign(new Error('EIO'), { code: 'EIO' }));
    await settle();
    expect(unhandled).toEqual([]);
    answerFeed({ isUpdateAvailable: true, updateInfo: { version: '1.1.0', files: [{ sha512: PACKAGE_HASH }] } });
    expect(await result).toBe('open');
    expect(mocks.spawn).not.toHaveBeenCalled();
  });

  it('opens on a feed answer that rules the package out, without waiting for the read', async () => {
    endlessRead();
    mocks.autoUpdater.checkForUpdates.mockResolvedValue({ isUpdateAvailable: false });
    let answer: string | undefined;
    void installUpdateAtLaunch(true).then((value) => { answer = value; });
    await settle();
    expect(answer).toBe('open');
  });
});
