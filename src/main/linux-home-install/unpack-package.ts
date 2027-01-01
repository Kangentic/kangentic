/**
 * Unpack a downloaded `.deb` into the home folder, with no root and no package
 * manager. Deb and rpm systems both take the deb: `dpkg-deb` reads it on the
 * first, and `tar` with `xz` on the second, where `rpm2cpio` has no `cpio` to
 * feed (measured on Debian 12, Ubuntu 24.04, Fedora and openSUSE).
 *
 * The version's folder gets its final name in one rename, after the app in it
 * was checked, so a folder with that name is always whole.
 */
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
// The copies hold an app.asar, which Electron's patched fs would open and walk into.
import fs from '../git/original-fs';
import { execFileAsync } from '../utility-process/off-main-exec';
import { childProcessEnv } from '../shared/child-env';
import { isGlibcTooOld, systemGlibcVersion } from '../platform/system-glibc';
import { LINUX_BASE_MANIFEST_NAME, readLinuxBaseManifest } from './base-install';
import { versionFolder, type BaseInstall } from './home-install-record';

const STAGING_PREFIX = '.staging-';

/** An unpack takes about 8 s on a CI runner. Past this it is stuck. */
const UNPACK_LIMIT_MS = 5 * 60_000;
const RUN_CHECK_LIMIT_MS = 15_000;

/**
 * Free space an unpack asks for, in sizes of the deb. The app is about 3.5 times
 * its deb, and the tar route also holds a copy of the deb's data. Asked first,
 * because a full disk is tried again at every check, and each try would fill it.
 */
const FREE_SPACE_FACTOR = 5;

/** Where in the package the app sits (electron-builder's own layout). */
const APP_FOLDER_IN_PACKAGE = path.join('opt', 'Kangentic');

/**
 * `ready`: the version can start from the home folder. `needs_base`: it asks for
 * a newer base than this computer's. `unsupported_system`: this Linux is too old
 * to run it at all, from the home folder or the package. Every other failure throws.
 */
export type UnpackResult = 'ready' | 'needs_base' | 'unsupported_system';

const AR_MAGIC = '!<arch>\n';
const AR_HEADER_BYTES = 60;
const DATA_MEMBER = 'data.tar.xz';

/** Copy `data.tar.xz` out of the deb, which is a plain `ar` archive. */
async function extractDataMember(debFile: string, target: string): Promise<void> {
  const handle = await fs.promises.open(debFile, 'r');
  let start = -1;
  let size = 0;
  try {
    const magic = Buffer.alloc(AR_MAGIC.length);
    await handle.read(magic, 0, magic.length, 0);
    if (magic.toString('latin1') !== AR_MAGIC) throw new Error('The update package is not an ar archive');
    let position = AR_MAGIC.length;
    const header = Buffer.alloc(AR_HEADER_BYTES);
    while ((await handle.read(header, 0, AR_HEADER_BYTES, position)).bytesRead === AR_HEADER_BYTES) {
      const name = header.toString('latin1', 0, 16).trim().replace(/\/$/, '');
      const memberSize = Number.parseInt(header.toString('latin1', 48, 58), 10);
      if (!Number.isFinite(memberSize)) throw new Error('The update package has a damaged ar header');
      if (name === DATA_MEMBER) {
        start = position + AR_HEADER_BYTES;
        size = memberSize;
        break;
      }
      // Members start on even offsets.
      position += AR_HEADER_BYTES + memberSize + (memberSize % 2);
    }
  } finally {
    await handle.close();
  }
  if (start < 0 || size === 0) throw new Error(`The update package holds no ${DATA_MEMBER}`);
  await pipeline(fs.createReadStream(debFile, { start, end: start + size - 1 }), fs.createWriteStream(target));
}

/** True when the failure is only that `program` is not installed. */
function isMissingProgram(error: unknown): boolean {
  return (error as NodeJS.ErrnoException | null)?.code === 'ENOENT';
}

/** Throws `ENOSPC` when the disk cannot hold the unpacked app. */
async function requireFreeSpace(debFile: string, folder: string): Promise<void> {
  let freeBytes: number;
  try {
    const { bavail, bsize } = await fs.promises.statfs(folder);
    freeBytes = bavail * bsize;
  } catch {
    // report-ok: a file system that cannot say how full it is gets the unpack, which finds out itself
    return;
  }
  const { size } = await fs.promises.stat(debFile);
  if (freeBytes < size * FREE_SPACE_FACTOR) {
    throw Object.assign(new Error('Not enough free disk space to unpack the update'), { code: 'ENOSPC' });
  }
}

async function extractPackage(debFile: string, target: string): Promise<void> {
  // English messages, so a full disk is recognized in what tar prints (isNoSpaceError).
  const options = { env: childProcessEnv({ LC_ALL: 'C' }), timeout: UNPACK_LIMIT_MS };
  try {
    await execFileAsync('dpkg-deb', ['-x', debFile, target], options);
    return;
  } catch (error) {
    if (!isMissingProgram(error)) throw error;
  }
  const dataArchive = path.join(target, DATA_MEMBER);
  await extractDataMember(debFile, dataArchive);
  await execFileAsync('tar', ['-xJf', dataArchive, '-C', target], options);
}

/**
 * Run a program of the copy, so a home folder mounted `noexec` fails here and
 * not at the next launch. Not the app itself, which would open.
 */
async function checkPrograms(appFolder: string): Promise<void> {
  await fs.promises.access(path.join(appFolder, 'kangentic'), fs.constants.X_OK);
  await execFileAsync(path.join(appFolder, 'chrome_crashpad_handler'), ['--version'], { timeout: RUN_CHECK_LIMIT_MS });
}

/**
 * Whether the release says it needs a newer glibc than this system has. Read here
 * and not by base-install.ts, which is frozen in the installed package. A release
 * that names none is let through.
 */
function isSystemTooOld(resourcesFolder: string): boolean {
  let minimum: unknown;
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(resourcesFolder, LINUX_BASE_MANIFEST_NAME), 'utf-8')) as { glibc?: unknown } | null;
    minimum = parsed?.glibc;
  } catch {
    // report-ok: a release with no readable manifest goes to the package manager, which checks the same minimum
    return false;
  }
  return typeof minimum === 'string' && isGlibcTooOld(systemGlibcVersion(), minimum);
}

/** Unpack `debFile` as `version`, for `base` to start. The staging folder never outlives a call. */
export async function unpackHomeVersion(options: { root: string; version: string; debFile: string; base: BaseInstall }): Promise<UnpackResult> {
  const { root, version, debFile, base } = options;
  const staging = path.join(root, `${STAGING_PREFIX}${version}`);
  await fs.promises.mkdir(root, { recursive: true });
  // One unpack runs at a time, so every staging folder here is one that was cut short.
  for (const entry of await fs.promises.readdir(root)) {
    if (entry.startsWith(STAGING_PREFIX)) await fs.promises.rm(path.join(root, entry), { recursive: true, force: true });
  }
  await requireFreeSpace(debFile, root);
  await fs.promises.mkdir(staging);
  try {
    await extractPackage(debFile, staging);
    const appFolder = path.join(staging, APP_FOLDER_IN_PACKAGE);
    const resourcesFolder = path.join(appFolder, 'resources');
    if (isSystemTooOld(resourcesFolder)) return 'unsupported_system';
    const manifest = readLinuxBaseManifest(resourcesFolder);
    if (!manifest || manifest.revision > base.revision) return 'needs_base';
    if (manifest.version !== version) throw new Error('The update package holds another version than its feed names');
    // A helper that is not root's and setuid stops Chromium outright when it cannot
    // use a user namespace. Without the file it uses the namespace, or the base's
    // helper (launch-handoff.ts).
    await fs.promises.rm(path.join(appFolder, 'chrome-sandbox'), { force: true });
    await checkPrograms(appFolder);
    const target = versionFolder(root, version);
    await fs.promises.rm(target, { recursive: true, force: true });
    await fs.promises.rename(appFolder, target);
    return 'ready';
  } finally {
    await fs.promises.rm(staging, { recursive: true, force: true });
  }
}
