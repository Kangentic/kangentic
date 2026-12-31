/**
 * What the installed Linux package says about itself: its type, and the
 * `linux-base.json` build/afterPack.js writes into every Linux build.
 *
 * Bundled into the launch entry, so it imports only `node:` built-ins.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { BaseInstall, BasePackageType } from './home-install-record';

/** `resources/linux-base.json`: this build's version, and the base a build like it needs. */
export interface LinuxBaseManifest {
  version: string;
  /**
   * Raised when a release needs something only the package manager can put in
   * place: a new system library, install script or launch entry. A copy whose
   * revision is above its base's never runs from the home folder.
   */
  revision: number;
}

export const LINUX_BASE_MANIFEST_NAME = 'linux-base.json';

/** Null for a build made before home installs, or one that is not a Linux package. */
export function readLinuxBaseManifest(resourcesFolder: string): LinuxBaseManifest | null {
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(path.join(resourcesFolder, LINUX_BASE_MANIFEST_NAME), 'utf-8'));
    if (typeof parsed !== 'object' || parsed === null) return null;
    const { version, revision } = parsed as Record<string, unknown>;
    return typeof version === 'string' && typeof revision === 'number' ? { version, revision } : null;
  } catch {
    // report-ok: the file is absent from every release before home installs, which then update through the package manager
    return null;
  }
}

function readPackageType(resourcesFolder: string): BasePackageType | null {
  try {
    const packageType = fs.readFileSync(path.join(resourcesFolder, 'package-type'), 'utf-8').trim();
    return packageType === 'deb' || packageType === 'rpm' ? packageType : null;
  } catch {
    // report-ok: an unpacked build carries no marker, and has no package manager to be a base for
    return null;
  }
}

/** The package `executable` belongs to, or null when it cannot start home copies. */
export function readBaseInstall(executable: string): BaseInstall | null {
  const resourcesFolder = path.join(path.dirname(executable), 'resources');
  const manifest = readLinuxBaseManifest(resourcesFolder);
  const packageType = readPackageType(resourcesFolder);
  if (!manifest || !packageType) return null;
  try {
    return { executable, version: manifest.version, modifiedMs: fs.statSync(executable).mtimeMs, packageType, revision: manifest.revision };
  } catch {
    // report-ok: a package removed while its copy runs is no base any more
    return null;
  }
}
