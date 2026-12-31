/**
 * The running app's side of Linux updates in the home folder: which package it
 * was started from, putting a new version in place, and saying that this one
 * works. The launch side is launch-handoff.ts.
 *
 * Without a base that can start home copies there is no home install. Every
 * question then answers no, every save does nothing, `installAtHome` throws, and
 * the updater keeps to the package manager.
 */
import path from 'node:path';
import { compareVersions } from '../../shared/release/version-compare';
import { createChokepointReporter } from '../analytics/handled-report';
import { patchUpdateInstallRecord, updateTriggerFor } from '../update-install-record';
// The copies hold an app.asar, which Electron's patched fs would open and walk into.
import fs from '../git/original-fs';
import { readBaseInstall } from './base-install';
import {
  cannotRunFromHome,
  homeVersionOf,
  isSameBase,
  loadHomeInstallRecord,
  readHomeInstallRecord,
  recordConfirmed,
  unpackedVersions,
  versionFolder,
  versionsRoot,
  versionsToPrune,
  withoutVersions,
  withVersionState,
  writeHomeInstallRecord,
  type BaseInstall,
  type HomeInstallRecord,
} from './home-install-record';
import { CURRENT_LINK_NAME, setLinkedFolder } from './stable-install-path';
import { unpackHomeVersion, type UnpackResult } from './unpack-package';

const homeInstallReporter = createChokepointReporter('updater_home_install');

/** Deleting an old version waits until the app has settled. */
const PRUNE_DELAY_MS = 60_000;

export interface HomeInstall {
  root: string;
  base: BaseInstall;
  /** The copy this process runs from, or null when it is the package itself. */
  runningVersion: string | null;
}

let homeInstall: HomeInstall | null = null;
/** Versions this run left to the package manager. Kept here too, since saving that can fail with the folder that failed the update. */
const leftToPackageManager = new Set<string>();
let pruneTimer: ReturnType<typeof setTimeout> | null = null;
/** The last work on the version folders. An unpack and a prune take turns, or the prune could delete a folder not listed yet. */
let folderWork: Promise<void> = Promise.resolve();

function inTurn<Result>(work: () => Promise<Result>): Promise<Result> {
  const result = folderWork.then(work);
  folderWork = result.then(() => undefined, () => undefined); // report-ok: `result` carries the failure to whoever asked for the work
  return result;
}

/** The home install this run belongs to, or null where updates go through the package manager. */
export function getHomeInstall(): HomeInstall | null {
  return homeInstall;
}

/**
 * Read where this app runs from. Called once at startup, before anything writes a
 * path of ours to disk, on a packaged Linux app. It also points the `current`
 * link at the folder this app runs from.
 */
export function initHomeInstall(executable: string = process.execPath): void {
  homeInstall = null;
  leftToPackageManager.clear();
  setLinkedFolder(null);
  const root = versionsRoot();
  const runningVersion = homeVersionOf(executable, root);
  const baseExecutable = runningVersion === null ? executable : readHomeInstallRecord(root).base?.executable;
  const base = baseExecutable === undefined ? null : readBaseInstall(baseExecutable);
  // A copy whose package was removed keeps its paths right, and has nothing to update through.
  if (runningVersion !== null) linkCurrent(root, versionFolder(root, runningVersion), true);
  else if (fs.existsSync(root)) linkCurrent(root, path.dirname(executable), false);
  if (!base) return;
  homeInstall = { root, base, runningVersion };
  if (runningVersion !== null) noteFirstLaunch(root, runningVersion);
}

/** Point `current` at `folder`, in one rename so a reader never finds it missing. */
function linkCurrent(root: string, folder: string, isHomeCopy: boolean): void {
  const link = path.join(root, CURRENT_LINK_NAME);
  try {
    if (readLinkOrNull(link) !== folder) {
      const temporary = `${link}.tmp.${process.pid}`;
      // sync-write-ok: a hook file written before the link moved would name a folder that gets deleted; the catch keeps the full path
      fs.rmSync(temporary, { force: true });
      // sync-write-ok: as above
      fs.symlinkSync(folder, temporary);
      // sync-write-ok: as above
      fs.renameSync(temporary, link);
    }
    if (isHomeCopy) setLinkedFolder(folder);
  } catch (error) {
    // report-warning: scripts then get this version's own path, which works until it is deleted
    homeInstallReporter.report(error, { level: 'warning', tags: { stage: 'link_current' } });
  }
}

function readLinkOrNull(link: string): string | null {
  try {
    return fs.readlinkSync(link);
  } catch {
    // report-ok: no link yet
    return null;
  }
}

/** The first start of a version is its install. Restart to update has already named itself. */
function noteFirstLaunch(root: string, version: string): void {
  if (readHomeInstallRecord(root).versions[version]?.confirmed) return;
  if (updateTriggerFor(version) !== 'unknown') return;
  patchUpdateInstallRecord({ trigger: { word: 'launch', version, startedAt: Date.now() } });
}

/** Change the record on disk. A failed save, or a record that cannot be read, is reported and leaves the old one. */
function updateRecord(stage: string, change: (record: HomeInstallRecord) => HomeInstallRecord): boolean {
  if (!homeInstall) return false;
  try {
    writeHomeInstallRecord(homeInstall.root, change(readRecordForBase(homeInstall, loadHomeInstallRecord)));
    return true;
  } catch (error) {
    // report-warning: this run is unaffected. What the next launch loses is this one change, which the stage names
    homeInstallReporter.report(error, { level: 'warning', tags: { stage } });
    return false;
  }
}

/** The saved record, without copies that belong to a package replaced since. */
function readRecordForBase(install: HomeInstall, read: (root: string) => HomeInstallRecord = readHomeInstallRecord): HomeInstallRecord {
  const record = read(install.root);
  if (install.runningVersion !== null || isSameBase(record.base, install.base)) return record;
  return withoutVersions(record, install.base);
}

/** Save the Automatic updates switch where the launch reads it. On is what a missing value means. */
export function noteAutoUpdateChoice(isEnabled: boolean): void {
  if (!homeInstall || (readHomeInstallRecord(homeInstall.root).autoUpdate ?? true) === isEnabled) return;
  updateRecord('save_auto_update', (record) => ({ ...record, autoUpdate: isEnabled }));
}

/**
 * This version's window is ready: the launch that started it can end, and it may
 * be started again. Old versions go a minute later.
 */
export function confirmRunningVersion(): void {
  if (!homeInstall) return;
  const { root, runningVersion } = homeInstall;
  if (runningVersion !== null) updateRecord('confirm', (record) => recordConfirmed(record, runningVersion));
  else if (!fs.existsSync(root)) return;
  schedulePrune();
}

/** Delete the versions nothing needs in a minute, counted from the last ask. */
function schedulePrune(): void {
  if (pruneTimer) clearTimeout(pruneTimer);
  pruneTimer = setTimeout(() => {
    pruneTimer = null;
    pruneVersions().catch((error: unknown) => {
      // report-warning: an old version stays on disk until the next launch tries again
      homeInstallReporter.report(error, { level: 'warning', tags: { stage: 'prune' } });
    });
  }, PRUNE_DELAY_MS);
  pruneTimer.unref?.();
}

/** The folders a live process of this user was started from. */
async function foldersInUse(root: string): Promise<Set<string>> {
  const versions = new Set<string>();
  const processes = (await fs.promises.readdir('/proc')).filter((entry) => /^\d+$/.test(entry));
  await Promise.all(processes.map(async (processId) => {
    try {
      const version = homeVersionOf(await fs.promises.readlink(path.join('/proc', processId, 'exe')), root);
      if (version !== null) versions.add(version);
    } catch {
      // report-ok: another user's process, one that has ended, or a sandboxed child of ours. That
      // child's main process is readable, and names the same folder
    }
  }));
  return versions;
}

/** Delete the versions nothing needs. The record forgets each one first, so a cut-off delete is never started. */
export function pruneVersions(): Promise<void> {
  return inTurn(pruneVersionsNow);
}

async function pruneVersionsNow(): Promise<void> {
  if (!homeInstall) return;
  const { root, base, runningVersion } = homeInstall;
  const inUse = await foldersInUse(root);
  const unpacked = unpackedVersions(root);
  const oldFolders = versionsToPrune(readRecordForBase(homeInstall, loadHomeInstallRecord), unpacked, runningVersion)
    .filter((version) => !inUse.has(version));
  const isKept = (record: HomeInstallRecord, version: string): boolean => {
    if (unpacked.includes(version) && !oldFolders.includes(version)) return true;
    // A newer version that cannot run here keeps its entry, or its update would be tried again.
    return cannotRunFromHome(record, version) && compareVersions(version, runningVersion ?? base.version) > 0;
  };
  const isForgotten = updateRecord('prune', (record) => ({
    ...record,
    versions: Object.fromEntries(Object.entries(record.versions).filter(([version]) => isKept(record, version))),
  }));
  if (!isForgotten) return;
  for (const version of oldFolders) {
    await fs.promises.rm(versionFolder(root, version), { recursive: true, force: true });
  }
}

/** Whether `version` can be put in the home folder, or only the package manager can install it. */
export function canInstallAtHome(version: string): boolean {
  return homeInstall !== null && !leftToPackageManager.has(version) && !cannotRunFromHome(readRecordForBase(homeInstall), version);
}

/** A newer version this computer could not run from the home folder. */
export function hasVersionForPackageManager(): boolean {
  if (!homeInstall) return false;
  const record = readRecordForBase(homeInstall);
  const running = homeInstall.runningVersion ?? homeInstall.base.version;
  return [...leftToPackageManager, ...Object.keys(record.versions).filter((version) => cannotRunFromHome(record, version))]
    .some((version) => compareVersions(version, running) > 0);
}

/** True when `version` is unpacked and the next launch may start it. */
export function isInstalledAtHome(version: string): boolean {
  return homeInstall !== null
    && canInstallAtHome(version)
    && readRecordForBase(homeInstall).versions[version] !== undefined
    && unpackedVersions(homeInstall.root).includes(version);
}

/** Unpack a downloaded deb and list it for the next launch. Throws when it cannot. */
export async function installAtHome(version: string, debFile: string): Promise<UnpackResult> {
  if (!homeInstall) throw new Error('This install has no home folder to update');
  const install = homeInstall;
  const { root, base } = install;
  return inTurn(async () => {
    const result = await unpackHomeVersion({ root, version, debFile, base });
    if (result === 'ready') {
      // Listing it is part of the install: an unlisted folder is never started.
      writeHomeInstallRecord(root, withVersionState(readRecordForBase(install, loadHomeInstallRecord), version, {}));
      // The release this one replaces may never have run, and nothing else would delete it.
      schedulePrune();
    }
    return result;
  });
}

/** Leave `version` to the package manager from now on. */
export function leaveToPackageManager(version: string): void {
  leftToPackageManager.add(version);
  updateRecord('needs_package', (record) => withVersionState(record, version, { ...record.versions[version], needsPackage: true }));
}

/** Restart to update chose `version`, which starts it with Automatic updates off too. */
export function selectVersion(version: string): void {
  updateRecord('select', (record) => ({ ...record, selectedVersion: version }));
}

/**
 * What `app.relaunch` needs to come back through the package, which picks the
 * version. A copy that relaunched itself would skip that, and lose its sandbox.
 */
export function relaunchOptions(): Electron.RelaunchOptions | undefined {
  if (!homeInstall || homeInstall.runningVersion === null) return undefined;
  return { execPath: homeInstall.base.executable, args: process.argv.slice(1) };
}

/** Where this app runs from, for `app_launch`. Null off Linux packages. */
export function installPlace(): 'package' | 'home' | null {
  if (!homeInstall) return null;
  return homeInstall.runningVersion === null ? 'package' : 'home';
}

/** @internal Test-only. */
export function resetHomeInstallForTests(): void {
  homeInstall = null;
  leftToPackageManager.clear();
  if (pruneTimer) clearTimeout(pruneTimer);
  pruneTimer = null;
  folderWork = Promise.resolve();
  setLinkedFolder(null);
}
