/**
 * The OS name and version app_launch carries (src/main/analytics/os-props.ts).
 *
 * parseOsRelease reads text from outside the TypeScript boundary, so it is
 * replayed against real /etc/os-release files. What is lost if these go: the
 * Linux distro and version on every app_launch group wrongly in Umami.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import os from 'node:os';

const fsMocks = vi.hoisted(() => ({ readFile: vi.fn() }));
vi.mock('node:fs', () => ({
  promises: { readFile: fsMocks.readFile },
  default: { promises: { readFile: fsMocks.readFile } },
}));

import { parseOsRelease, macProductVersion, readOperatingSystemProps } from '../../src/main/analytics/os-props';

// The published /etc/os-release of Ubuntu 24.04.1 LTS.
const UBUNTU_2404_OS_RELEASE = [
  'PRETTY_NAME="Ubuntu 24.04.1 LTS"',
  'NAME="Ubuntu"',
  'VERSION_ID="24.04"',
  'VERSION="24.04.1 LTS (Noble Numbat)"',
  'VERSION_CODENAME=noble',
  'ID=ubuntu',
  'ID_LIKE=debian',
  'HOME_URL="https://www.ubuntu.com/"',
  'SUPPORT_URL="https://help.ubuntu.com/"',
  'BUG_REPORT_URL="https://bugs.launchpad.net/ubuntu/"',
  'PRIVACY_POLICY_URL="https://www.ubuntu.com/legal/terms-and-policies/privacy-policy"',
  'UBUNTU_CODENAME=noble',
  'LOGO=ubuntu-logo',
  '',
].join('\n');

const ARCH_OS_RELEASE = [
  'NAME="Arch Linux"',
  'PRETTY_NAME="Arch Linux"',
  'ID=arch',
  'BUILD_ID=rolling',
  'ANSI_COLOR="38;2;23;147;209"',
  'HOME_URL="https://archlinux.org/"',
  'DOCUMENTATION_URL="https://wiki.archlinux.org/"',
  'SUPPORT_URL="https://bbs.archlinux.org/"',
  'BUG_REPORT_URL="https://gitlab.archlinux.org/groups/archlinux/-/issues"',
  'LOGO=archlinux-logo',
  '',
].join('\n');

describe('parseOsRelease', () => {
  it('reads NAME and VERSION_ID from a real Ubuntu 24.04 file', () => {
    expect(parseOsRelease(UBUNTU_2404_OS_RELEASE)).toEqual({ name: 'Ubuntu', versionId: '24.04' });
  });

  it('reads the same file with CRLF line endings', () => {
    expect(parseOsRelease(UBUNTU_2404_OS_RELEASE.replace(/\n/g, '\r\n'))).toEqual({ name: 'Ubuntu', versionId: '24.04' });
  });

  it('gives a null version for a rolling distro that has no VERSION_ID (Arch)', () => {
    expect(parseOsRelease(ARCH_OS_RELEASE)).toEqual({ name: 'Arch Linux', versionId: null });
  });

  it('reads an empty NAME as null', () => {
    expect(parseOsRelease('NAME=\nVERSION_ID="1"\n').name).toBeNull();
  });

  it('unquotes a single-quoted value', () => {
    expect(parseOsRelease("NAME='Alpine Linux'\n").name).toBe('Alpine Linux');
  });
});

describe('macProductVersion', () => {
  it('leaves a version that is not padded with .0 unchanged', () => {
    expect(macProductVersion('15.1')).toBe('15.1');
  });

  it('drops the padding Electron adds', () => {
    expect(macProductVersion('15.1.0')).toBe('15.1');
  });
});

describe('readOperatingSystemProps', () => {
  const realPlatform = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;
  function stubPlatform(platform: string): void {
    Object.defineProperty(process, 'platform', { value: platform, configurable: true });
  }

  afterEach(() => {
    Object.defineProperty(process, 'platform', realPlatform);
    fsMocks.readFile.mockReset();
  });

  it('reads the distro from /etc/os-release on Linux', async () => {
    stubPlatform('linux');
    fsMocks.readFile.mockResolvedValue(UBUNTU_2404_OS_RELEASE);

    await expect(readOperatingSystemProps()).resolves.toEqual({ osName: 'Ubuntu', osVersion: '24.04' });
    expect(fsMocks.readFile).toHaveBeenCalledWith('/etc/os-release', 'utf8');
  });

  it('reads as plain Linux when there is no /etc/os-release', async () => {
    stubPlatform('linux');
    fsMocks.readFile.mockRejectedValue(Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }));

    await expect(readOperatingSystemProps()).resolves.toEqual({ osName: 'Linux', osVersion: '' });
  });

  it('reports Windows with the kernel release and never reads os-release', async () => {
    stubPlatform('win32');

    await expect(readOperatingSystemProps()).resolves.toEqual({ osName: 'Windows', osVersion: os.release() });
    expect(fsMocks.readFile).not.toHaveBeenCalled();
  });
});
