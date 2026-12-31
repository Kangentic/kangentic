/**
 * Windows: install an update that already downloaded, before the app opens
 * (task #1565). With no window, session or database yet there is nothing to
 * interrupt, and the installer opens the new version when it is done.
 *
 * `index.ts` calls this once per launch, before anything else starts. It must
 * never keep the app from opening: each version is tried once, that try is saved
 * before the installer starts, and the feed check has a time limit. A launch with
 * nothing to install costs one small file read. Nothing is ever downloaded here.
 */
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { app } from 'electron';
import { autoUpdater } from 'electron-updater';
import { compareVersions } from '../shared/release/version-compare';
import { createChokepointReporter } from './analytics/handled-report';
import { childProcessEnv } from './shared/child-env';
import { patchUpdateInstallRecord, readUpdateInstallRecord, type UpdateTrigger } from './update-install-record';
import { manifestExists, manifestPath, updaterLogger } from './updater';

/** The feed check and the package's checksum together. Past it, the app opens. */
export const LAUNCH_CHECK_LIMIT_MS = 4000;

/**
 * How long after an install started a launch still allows for its installer. A
 * hung installer must not keep the app from opening, so past this it opens.
 */
export const INSTALLER_RUN_LIMIT_MS = 2 * 60_000;

/**
 * An empty file beside the installer that asks it to open the new version when
 * it is done. A quit's installer opens nothing by itself, and closes any copy of
 * the app it finds. build/installer.nsh reads this name.
 */
export const REOPEN_NOTE_NAME = 'reopen-after-update';

/** `exit`: an installer has the app's files, so this process must end now. */
export type LaunchInstallResult = 'open' | 'exit';

const launchInstallReporter = createChokepointReporter('updater_launch_install');

/** The package a download left, as electron-updater's `update-info.json` describes it. */
interface PendingPackage {
  file: string;
  sha512: string;
}

/** `<updater cache>\pending`, where electron-updater keeps a finished download. */
function pendingFolder(): string | null {
  const manifest = fs.readFileSync(manifestPath(), 'utf-8');
  const cacheName = /^updaterCacheDirName:\s*['"]?([^'"\r\n]+?)['"]?\s*$/m.exec(manifest)?.[1];
  if (!cacheName) return null;
  const cacheRoot = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(cacheRoot, cacheName, 'pending');
}

/** The installer waiting on disk, or null when there is none this step may run. */
function readPendingPackage(): PendingPackage | null {
  try {
    const folder = pendingFolder();
    if (!folder) return null;
    const info: unknown = JSON.parse(fs.readFileSync(path.join(folder, 'update-info.json'), 'utf-8'));
    if (typeof info !== 'object' || info === null) return null;
    const { fileName, sha512, isAdminRightsRequired } = info as Record<string, unknown>;
    if (typeof fileName !== 'string' || typeof sha512 !== 'string') return null;
    if (path.basename(fileName) !== fileName || path.extname(fileName).toLowerCase() !== '.exe') return null;
    // Asking for an administrator needs electron-updater's own elevation, so a quit or Restart to update does it.
    if (isAdminRightsRequired === true) return null;
    const file = path.join(folder, fileName);
    return fs.existsSync(file) ? { file, sha512 } : null;
  } catch {
    // report-ok: no pending package is the usual answer, and an unreadable one is downloaded again by the normal check
    return null;
  }
}

async function sha512Of(file: string): Promise<string> {
  const hash = createHash('sha512');
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest('base64');
}

/** The feed still offers exactly this package as `version`, and the file is whole. */
async function isPackageCurrent(pending: PendingPackage, version: string): Promise<boolean> {
  autoUpdater.logger = updaterLogger;
  autoUpdater.autoDownload = false;
  const [check, fileHash] = await Promise.all([autoUpdater.checkForUpdates(), sha512Of(pending.file)]);
  return check?.isUpdateAvailable === true
    && check.updateInfo.version === version
    && fileHash === pending.sha512
    && check.updateInfo.files.some((file) => file.sha512 === fileHash);
}

/** `isPackageCurrent`, answering false when it fails or runs past the limit. */
async function isPackageCurrentInTime(pending: PendingPackage, version: string): Promise<boolean> {
  let limit: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<false>((resolve) => {
    limit = setTimeout(() => {
      console.log('[UPDATER] Launch install: the check ran out of time, so the app opens.');
      resolve(false);
    }, LAUNCH_CHECK_LIMIT_MS);
  });
  const current = isPackageCurrent(pending, version).catch((error: unknown) => {
    // report-ok: offline is the usual cause, and the normal check a few seconds later reports a feed that is broken
    console.log('[UPDATER] Launch install: the check failed, so the app opens:', error);
    return false;
  });
  try {
    return await Promise.race([current, timedOut]);
  } finally {
    clearTimeout(limit);
  }
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // report-ok: the errno is the answer. EPERM means the process is there and another user's.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Windows refuses to open a running program's file for writing. */
async function isInstallerRunning(file: string): Promise<boolean> {
  try {
    await (await fs.promises.open(file, 'r+')).close();
    return false;
  } catch (error) {
    // report-ok: the errno is the answer
    return (error as NodeJS.ErrnoException).code === 'EBUSY';
  }
}

/** Ask the installer in `file`'s folder to open the new version. False when it was not asked. */
async function leaveReopenNote(file: string): Promise<boolean> {
  try {
    await fs.promises.writeFile(path.join(path.dirname(file), REOPEN_NOTE_NAME), '');
    return true;
  } catch (error) {
    // report-ok: the app then opens as it would with no installer running
    console.log('[UPDATER] Could not ask the running installer to open the new version:', error);
    return false;
  }
}

/** A note its installer never read would make a later quit open the app again. */
async function clearReopenNote(file: string): Promise<void> {
  // report-ok: usually there is none, and one that stays only opens the app once after a quit
  await fs.promises.rm(path.join(path.dirname(file), REOPEN_NOTE_NAME), { force: true }).catch(() => {});
}

/** Start the installer with its window showing. It opens the new version when it is done. */
function startInstaller(file: string): Promise<number | undefined> {
  return new Promise((resolve, reject) => {
    // The flags electron-updater's own NSIS install passes, without /S, which hides the window.
    const installer = spawn(file, ['--updated', '--force-run'], {
      detached: true,
      stdio: 'ignore',
      env: childProcessEnv(),
    });
    installer.once('error', reject);
    installer.once('spawn', () => {
      installer.unref();
      resolve(installer.pid);
    });
  });
}

/**
 * Install the downloaded update now, when there is one. `exit` means the caller
 * must end this process without opening anything.
 */
export async function installUpdateAtLaunch(autoUpdateEnabled: boolean): Promise<LaunchInstallResult> {
  const record = readUpdateInstallRecord();
  const runningVersion = app.getVersion();
  const isNewer = (version: string): boolean => compareVersions(version, runningVersion) > 0;

  const { trigger } = record;
  if (trigger && isNewer(trigger.version)) {
    const isRecent = Date.now() - trigger.startedAt < INSTALLER_RUN_LIMIT_MS;
    // This is the old version, opened again while a launch install may still run.
    // Its window is on screen and it opens the new version, so leave it the files.
    if (isRecent && trigger.word === 'launch' && trigger.installerPid !== undefined && isProcessAlive(trigger.installerPid)) {
      console.log('[UPDATER] Launch install: its installer is still running, so this launch ends.');
      return 'exit';
    }
    // A quit or a restart started a silent installer. While it runs it closes any
    // copy of the app it finds, so this launch ends before it opens anything. A
    // restart's installer opens the new version itself, and a quit's has to be asked.
    if (trigger.word !== 'launch') {
      const installer = readPendingPackage()?.file;
      if (installer && isRecent && (await isInstallerRunning(installer))) {
        if (trigger.word === 'restart' || (await leaveReopenNote(installer))) {
          console.log('[UPDATER] Launch install: a silent installer is still running and opens the new version, so this launch ends.');
          return 'exit';
        }
      } else if (installer) {
        await clearReopenNote(installer);
      }
      // No second installer this soon: it would end itself at once if the first
      // is only starting, with no app left open and the one try spent.
      if (isRecent) return 'open';
    }
  }

  const version = record.downloadedVersion;
  if (!autoUpdateEnabled || !version || !isNewer(version) || record.triedAtLaunch === version) return 'open';
  if (!manifestExists()) return 'open';
  const pending = readPendingPackage();
  if (!pending || !(await isPackageCurrentInTime(pending, version))) return 'open';

  // Saved first: a try that is not on disk could run again on every launch.
  const launchTrigger: UpdateTrigger = { word: 'launch', version, startedAt: Date.now() };
  if (!patchUpdateInstallRecord({ triedAtLaunch: version, trigger: launchTrigger })) return 'open';
  // breadcrumb-ok: a release version from our own feed.
  console.log(`[UPDATER] Launch install: starting the installer for ${version}.`);
  try {
    const installerPid = await startInstaller(pending.file);
    patchUpdateInstallRecord({ trigger: { ...launchTrigger, installerPid } });
    return 'exit';
  } catch (error) {
    // report-warning: the user sees the app open as usual, and quit or Restart to update still installs it
    launchInstallReporter.report(error, { tags: { stage: 'start_installer' }, level: 'warning' });
    return 'open';
  }
}
