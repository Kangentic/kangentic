/**
 * The Linux versions unpacked in the user's home folder, and what this computer
 * knows about each (docs/releases/deployment.md, "Linux auto-update").
 *
 * The deb or rpm in `/opt` stays as the base. Later versions unpack beside each
 * other under `versions/`, and the base starts the newest one that works. Both
 * sides read `state.json`, and the base may be many releases older than the copy,
 * so its fields only ever gain members (.claude/rules/linux-home-install.md). A
 * member this code does not know came from a later release, and is saved back as
 * it was read.
 *
 * The launch entry bundles this and runs it before anything else of the app, so
 * it imports only `node:` built-ins and the version compare.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { compareVersions } from '../../shared/release/version-compare';

/** The package types a base can have, as electron-builder writes them to `package-type`. */
export type BasePackageType = 'deb' | 'rpm';

/** The installed package every home copy is started by. */
export interface BaseInstall {
  /** `/opt/Kangentic/kangentic`, resolved. */
  executable: string;
  version: string;
  /** The executable's own mtime, which changes when the package is replaced. */
  modifiedMs: number;
  packageType: BasePackageType;
  /** What the base can start (`resources/linux-base.json`). */
  revision: number;
}

/** What is known about one version. A folder with no entry here is never started, and is deleted. */
export interface HomeVersionState {
  /** Starts in a row that never reported a window. */
  unconfirmedStarts?: number;
  /** It has opened a window at least once. */
  confirmed?: boolean;
  /** It would not start, so it is never started again. */
  failed?: boolean;
  /** It cannot run from the home folder, so its update goes through the package manager. */
  needsPackage?: boolean;
  /**
   * It has run here before, and its last start crashed. The rest of that launch
   * skips it, and the next launch tries it again (`withoutCrashedStarts`).
   */
  crashedLastStart?: boolean;
}

export interface HomeInstallRecord {
  base?: BaseInstall;
  /** The Automatic updates switch, mirrored here so the base reads no config. */
  autoUpdate?: boolean;
  /** The version Restart to update chose. */
  selectedVersion?: string;
  versions: Record<string, HomeVersionState>;
}

/** This many starts in a row without a window, and a version counts as broken. */
export const UNCONFIRMED_START_LIMIT = 3;

/** An empty file the npx launcher leaves to drop every copy (a rollback). */
export const DISCARD_NOTE_NAME = 'discard';

const STATE_FILE_NAME = 'state.json';
const VERSION_FOLDER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * Where the versions live. Absolute `XDG_DATA_HOME` only, as its specification
 * asks. Resolved, because a running copy knows itself by its resolved path: with
 * a link anywhere above it, such as `/home`, it would not recognize its own
 * folder and take itself for the installed package.
 */
export function versionsRoot(environment: NodeJS.ProcessEnv = process.env): string {
  const dataHome = environment.XDG_DATA_HOME;
  const base = dataHome && path.isAbsolute(dataHome) ? dataHome : path.join(os.homedir(), '.local', 'share');
  const root = path.join(base, 'kangentic', 'versions');
  try {
    return fs.realpathSync(root);
  } catch {
    // report-ok: no folder before the first update, and nothing runs from it yet
    return root;
  }
}

export function versionFolder(root: string, version: string): string {
  return path.join(root, version);
}

/** The version whose home copy `executable` runs from, or null for the package or anything else. */
export function homeVersionOf(executable: string, root: string): string | null {
  const relative = path.relative(root, executable);
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  const [folder] = relative.split(path.sep);
  return VERSION_FOLDER_PATTERN.test(folder) ? folder : null;
}

/** Every version folder on disk. A folder takes its final name only once it is whole. */
export function unpackedVersions(root: string): string[] {
  try {
    return fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && VERSION_FOLDER_PATTERN.test(entry.name))
      .map((entry) => entry.name);
  } catch {
    // report-ok: no folder before the first update, and an unreadable one starts nothing
    return [];
  }
}

function readBase(value: unknown): BaseInstall | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { executable, version, modifiedMs, packageType, revision, ...laterFields } = value as Record<string, unknown>;
  if (typeof executable !== 'string' || typeof version !== 'string' || typeof modifiedMs !== 'number') return undefined;
  if ((packageType !== 'deb' && packageType !== 'rpm') || typeof revision !== 'number') return undefined;
  return { ...laterFields, executable, version, modifiedMs, packageType, revision };
}

function readVersionState(value: unknown): HomeVersionState {
  if (typeof value !== 'object' || value === null) return {};
  const { unconfirmedStarts, confirmed, failed, needsPackage, crashedLastStart, ...laterFields } = value as Record<string, unknown>;
  return {
    ...laterFields,
    ...(typeof unconfirmedStarts === 'number' ? { unconfirmedStarts } : {}),
    ...(confirmed === true ? { confirmed } : {}),
    ...(failed === true ? { failed } : {}),
    ...(needsPackage === true ? { needsPackage } : {}),
    ...(crashedLastStart === true ? { crashedLastStart } : {}),
  };
}

/**
 * The saved record, or an empty one before the first update. Throws when a file
 * is there and cannot be read, a `SyntaxError` for a torn one. Whoever saves or
 * deletes by the record reads it here, since "unreadable" is not "no versions".
 */
export function loadHomeInstallRecord(root: string): HomeInstallRecord {
  let contents: string;
  try {
    contents = fs.readFileSync(path.join(root, STATE_FILE_NAME), 'utf-8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { versions: {} };
    throw error;
  }
  const parsed: unknown = JSON.parse(contents);
  if (typeof parsed !== 'object' || parsed === null) throw new SyntaxError('The home install record is not an object');
  const { base, autoUpdate, selectedVersion, versions, ...laterFields } = parsed as Record<string, unknown>;
  const savedBase = readBase(base);
  const savedVersions = typeof versions === 'object' && versions !== null ? Object.entries(versions) : [];
  return {
    ...laterFields,
    ...(savedBase ? { base: savedBase } : {}),
    ...(typeof autoUpdate === 'boolean' ? { autoUpdate } : {}),
    ...(typeof selectedVersion === 'string' ? { selectedVersion } : {}),
    versions: Object.fromEntries(savedVersions.map(([version, state]) => [version, readVersionState(state)])),
  };
}

/** The saved record for a reader that only asks. An unreadable one reads as empty, which starts nothing. */
export function readHomeInstallRecord(root: string): HomeInstallRecord {
  try {
    return loadHomeInstallRecord(root);
  } catch {
    // report-ok: the answer only opens the package, and a caller that saves or deletes uses loadHomeInstallRecord
    return { versions: {} };
  }
}

/** Save the record whole. Throws, so each caller decides what an unsaved record means. */
export function writeHomeInstallRecord(root: string, record: HomeInstallRecord): void {
  const file = path.join(root, STATE_FILE_NAME);
  const temporary = `${file}.tmp.${process.pid}`;
  // sync-write-ok: a start that is not on disk could repeat a broken version forever; every caller catches the throw
  fs.mkdirSync(root, { recursive: true });
  // sync-write-ok: as above
  fs.writeFileSync(temporary, `${JSON.stringify(record, null, 2)}\n`);
  // sync-write-ok: as above
  fs.renameSync(temporary, file);
}

/** The record with every copy forgotten: the package changed, or the npx launcher rolled back. */
export function withoutVersions(record: HomeInstallRecord, base: BaseInstall): HomeInstallRecord {
  return { ...record, base, selectedVersion: undefined, versions: {} };
}

/** Change one version's state, leaving the rest of the record alone. */
export function withVersionState(record: HomeInstallRecord, version: string, state: HomeVersionState): HomeInstallRecord {
  return { ...record, versions: { ...record.versions, [version]: state } };
}

/** True when the saved base is the package `current` describes, untouched since. */
export function isSameBase(saved: BaseInstall | undefined, current: Pick<BaseInstall, 'executable' | 'version' | 'modifiedMs'>): boolean {
  return saved !== undefined
    && saved.executable === current.executable
    && saved.version === current.version
    && saved.modifiedMs === current.modifiedMs;
}

/**
 * The home copy to start, or null for the package itself.
 *
 * With Automatic updates on, the newest one that is not broken. With them off,
 * only a version that has already run here or that Restart to update chose. The
 * older copies come before the package, which may be many releases behind the
 * databases they wrote.
 */
export function chooseHomeVersion(record: HomeInstallRecord, unpacked: readonly string[], baseVersion: string): string | null {
  const startable = unpacked.filter((version) => {
    const state = record.versions[version];
    if (!state || state.crashedLastStart || cannotRunFromHome(record, version) || compareVersions(version, baseVersion) <= 0) return false;
    return record.autoUpdate !== false || state.confirmed === true || record.selectedVersion === version;
  });
  return startable.sort((first, second) => compareVersions(second, first))[0] ?? null;
}

/** The record as it must be on disk before `version` is started. */
export function recordStart(record: HomeInstallRecord, version: string): HomeInstallRecord {
  const state = record.versions[version] ?? {};
  return withVersionState(record, version, { ...state, unconfirmedStarts: (state.unconfirmedStarts ?? 0) + 1 });
}

/** The record with every crashed version allowed to start again, or `record` itself when none crashed. */
export function withoutCrashedStarts(record: HomeInstallRecord): HomeInstallRecord {
  const versions = Object.entries(record.versions);
  if (!versions.some(([, state]) => state.crashedLastStart)) return record;
  return { ...record, versions: Object.fromEntries(versions.map(([version, state]) => [version, { ...state, crashedLastStart: undefined }])) };
}

/** `version` opened a window. This launch is over, so the next one may try a version it skipped. */
export function recordConfirmed(record: HomeInstallRecord, version: string): HomeInstallRecord {
  return withVersionState(withoutCrashedStarts(record), version, {
    ...record.versions[version], unconfirmedStarts: 0, confirmed: true, failed: false, crashedLastStart: undefined,
  });
}

/**
 * `version` ended by itself without a window and without an error: a second
 * launch, or a dialog the user closed. It takes back its own start only. Another
 * launch may still be waiting for this version's window, and 0 would tell it
 * that the window is there.
 */
export function recordClosedOnPurpose(record: HomeInstallRecord, version: string): HomeInstallRecord {
  const state = record.versions[version] ?? {};
  return withVersionState(record, version, { ...state, unconfirmedStarts: Math.max(0, (state.unconfirmedStarts ?? 0) - 1) });
}

/**
 * `version` crashed before its window. One crash ends a version that never ran
 * here. One that has run before is only skipped for the rest of this launch,
 * since the machine may be what changed, and going back for good would open
 * older code on the databases it wrote. Its unconfirmed starts still end it.
 */
export function recordCrashed(record: HomeInstallRecord, version: string): HomeInstallRecord {
  const state = record.versions[version] ?? {};
  return withVersionState(record, version, { ...state, ...(state.confirmed ? { crashedLastStart: true } : { failed: true }) });
}

/** True when `version` is broken here, or used up its starts without a window, so only the package manager can install it. */
export function cannotRunFromHome(record: HomeInstallRecord, version: string): boolean {
  const state = record.versions[version] ?? {};
  return state.failed === true || state.needsPackage === true || (state.unconfirmedStarts ?? 0) >= UNCONFIRMED_START_LIMIT;
}

/**
 * The folders to delete once `running` works (null: the package itself). It keeps
 * the running version, the newest older one that has run, and the newer ones a
 * launch may start: the newest, any that has run, and the one Restart to update
 * chose. A release that a later one replaced before it ever ran goes.
 */
export function versionsToPrune(record: HomeInstallRecord, unpacked: readonly string[], running: string | null): string[] {
  const isOlder = (version: string): boolean => running !== null && compareVersions(version, running) < 0;
  const previous = unpacked
    .filter((version) => isOlder(version) && record.versions[version]?.confirmed === true && !cannotRunFromHome(record, version))
    .sort((first, second) => compareVersions(second, first))[0];
  const newest = unpacked
    .filter((version) => record.versions[version] && !cannotRunFromHome(record, version))
    .sort((first, second) => compareVersions(second, first))[0];
  return unpacked.filter((version) => {
    if (version === running || version === previous) return false;
    const state = record.versions[version];
    if (isOlder(version) || !state || cannotRunFromHome(record, version)) return true;
    return version !== newest && version !== record.selectedVersion && state.confirmed !== true;
  });
}
