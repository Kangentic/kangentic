import os from 'node:os';
import { promises as fsPromises } from 'node:fs';

/**
 * The OS name and version `app_launch` carries. Aptabase recorded these on
 * every event itself, and the Aptabase history import put them on `app_launch`;
 * Umami reads only an OS family from the User-Agent, so the version and the
 * Linux distro travel as event properties instead. The values match what
 * @aptabase/electron 0.3.1 reported, so the imported history and the live
 * events group as one: `Windows` with the kernel release, `macOS` with the
 * product version, and on Linux the distro's os-release `NAME` and
 * `VERSION_ID` (`Linux` and an empty version when there is no os-release).
 */
export interface OperatingSystemProps {
  osName: string;
  osVersion: string;
}

export interface LinuxRelease {
  name: string | null;
  versionId: string | null;
}

/** `NAME` and `VERSION_ID` from an `/etc/os-release` file's text, unquoted. */
export function parseOsRelease(osReleaseText: string): LinuxRelease {
  const readOsReleaseValue = (key: 'NAME' | 'VERSION_ID'): string | null => {
    const match = new RegExp(`^${key}=(.*)$`, 'm').exec(osReleaseText);
    if (!match) return null;
    const value = match[1].trim().replace(/^(["'])(.*)\1$/, '$2').trim();
    return value.length > 0 ? value : null;
  };
  return { name: readOsReleaseValue('NAME'), versionId: readOsReleaseValue('VERSION_ID') };
}

/**
 * macOS's product version from Electron's `process.getSystemVersion()`, in the
 * form `sw_vers -productVersion` prints, which is what Aptabase sent: Electron
 * pads it to three parts (`15.1.0`), `sw_vers` does not (`15.1`).
 */
export function macProductVersion(systemVersion: string): string {
  return /^\d+\.\d+\.0$/.test(systemVersion) ? systemVersion.slice(0, -2) : systemVersion;
}

/** The props for one platform, from what that platform reports. */
export function buildOperatingSystemProps(
  platform: NodeJS.Platform,
  kernelRelease: string,
  systemVersion: string,
  linuxRelease: LinuxRelease,
): OperatingSystemProps {
  if (platform === 'win32') return { osName: 'Windows', osVersion: kernelRelease };
  if (platform === 'darwin') return { osName: 'macOS', osVersion: macProductVersion(systemVersion) };
  return { osName: linuxRelease.name ?? 'Linux', osVersion: linuxRelease.versionId ?? '' };
}

/** This machine's props. Never rejects: a missing os-release reads as plain Linux. */
export async function readOperatingSystemProps(): Promise<OperatingSystemProps> {
  let linuxRelease: LinuxRelease = { name: null, versionId: null };
  if (process.platform === 'linux') {
    try {
      linuxRelease = parseOsRelease(await fsPromises.readFile('/etc/os-release', 'utf8'));
    } catch { // report-ok: a distro without /etc/os-release reads as plain Linux, as Aptabase reported it
      // linuxRelease keeps its empty default.
    }
  }
  // getSystemVersion is Electron's and only macOS uses it, so plain Node (a unit test) can run this.
  const systemVersion = process.platform === 'darwin' ? process.getSystemVersion() : '';
  return buildOperatingSystemProps(process.platform, os.release(), systemVersion, linuxRelease);
}
