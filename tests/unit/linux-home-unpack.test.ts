/**
 * Unpacking a downloaded deb into the home folder, and what the running app
 * keeps there. dpkg-deb and tar are stood in for, since neither is on every
 * system the suite runs on. The deb is a real `ar` archive, because splitting it
 * is our own code. The real tools run in the release workflow's Linux legs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const mocks = vi.hoisted(() => ({
  hasDpkg: true,
  hasRunnableHome: true,
  release: { version: '1.1.0', revision: 1 } as { version: string; revision: number } | null,
  dataArchive: null as string | null,
  trigger: 'unknown',
  patched: [] as unknown[],
}));

vi.mock('../../src/main/utility-process/off-main-exec', () => ({
  execFileAsync: async (file: string, commandArguments: string[]) => {
    const { default: nodeFs } = await import('node:fs');
    const { default: nodePath } = await import('node:path');
    const unpackTo = (target: string): void => {
      const app = nodePath.join(target, 'opt', 'Kangentic');
      nodeFs.mkdirSync(nodePath.join(app, 'resources'), { recursive: true });
      for (const name of ['kangentic', 'chrome-sandbox', 'chrome_crashpad_handler']) {
        nodeFs.writeFileSync(nodePath.join(app, name), name, { mode: 0o755 });
      }
      if (mocks.release) nodeFs.writeFileSync(nodePath.join(app, 'resources', 'linux-base.json'), JSON.stringify(mocks.release));
    };
    if (file === 'dpkg-deb') {
      if (!mocks.hasDpkg) throw Object.assign(new Error('spawn dpkg-deb ENOENT'), { code: 'ENOENT' });
      unpackTo(commandArguments[2]);
    } else if (file === 'tar') {
      mocks.dataArchive = nodeFs.readFileSync(commandArguments[1], 'utf-8');
      unpackTo(commandArguments[3]);
    } else if (!mocks.hasRunnableHome) {
      throw Object.assign(new Error('spawn EACCES'), { code: 'EACCES' });
    }
    return { stdout: '', stderr: '' };
  },
}));
vi.mock('../../src/main/update-install-record', () => ({
  updateTriggerFor: () => mocks.trigger,
  patchUpdateInstallRecord: (patch: unknown) => { mocks.patched.push(patch); return true; },
}));
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError: vi.fn() }));

import {
  canInstallAtHome,
  confirmRunningVersion,
  getHomeInstall,
  hasVersionForPackageManager,
  initHomeInstall,
  installAtHome,
  installPlace,
  isInstalledAtHome,
  leaveToPackageManager,
  noteAutoUpdateChoice,
  relaunchOptions,
  resetHomeInstallForTests,
} from '../../src/main/linux-home-install/home-install';
import { stableInstallPath } from '../../src/main/linux-home-install/stable-install-path';
import { prepareHandoff } from '../../src/main/linux-home-install/launch-handoff';
import { readHomeInstallRecord, versionsRoot, withVersionState, writeHomeInstallRecord } from '../../src/main/linux-home-install/home-install-record';

let sandbox: string;
let root: string;
let executable: string;
let debFile: string;
const originalDataHome = process.env.XDG_DATA_HOME;

/** An `ar` archive, whose members start on even offsets. */
function writeDeb(members: Array<[string, string]>): void {
  const parts = members.map(([name, contents]) => {
    const size = Buffer.byteLength(contents);
    const header = `${name.padEnd(16)}${'0'.padEnd(12)}${'0'.padEnd(6)}${'0'.padEnd(6)}${'100644'.padEnd(8)}${String(size).padEnd(10)}\`\n`;
    return header + contents + (size % 2 === 1 ? '\n' : '');
  });
  fs.writeFileSync(debFile, `!<arch>\n${parts.join('')}`);
}

function installPackage(version: string): void {
  const resources = path.join(path.dirname(executable), 'resources');
  fs.mkdirSync(resources, { recursive: true });
  fs.writeFileSync(path.join(resources, 'package-type'), 'deb\n');
  fs.writeFileSync(path.join(resources, 'linux-base.json'), JSON.stringify({ version, revision: 1 }));
  fs.writeFileSync(executable, version);
}

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-home-install-'));
  process.env.XDG_DATA_HOME = path.join(sandbox, 'data');
  root = path.join(sandbox, 'data', 'kangentic', 'versions');
  executable = path.join(sandbox, 'opt', 'Kangentic', 'kangentic');
  debFile = path.join(sandbox, 'update.deb');
  Object.assign(mocks, { hasDpkg: true, hasRunnableHome: true, release: { version: '1.1.0', revision: 1 }, dataArchive: null, trigger: 'unknown', patched: [] });
  installPackage('1.0.0');
  writeDeb([['debian-binary', '2.0\n'], ['control.tar.xz', 'odd'], ['data.tar.xz', 'the app']]);
  initHomeInstall(executable);
});

afterEach(() => {
  resetHomeInstallForTests();
  if (originalDataHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = originalDataHome;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

describe('installAtHome', () => {
  it('puts the version in place for the next launch, without the sandbox helper that stops Chromium', async () => {
    fs.mkdirSync(path.join(root, '.staging-1.0.5'), { recursive: true });
    expect(await installAtHome('1.1.0', debFile)).toBe('ready');
    expect(fs.readdirSync(path.join(root, '1.1.0')).sort()).toEqual(['chrome_crashpad_handler', 'kangentic', 'resources']);
    expect(fs.readdirSync(root).filter((entry) => entry.startsWith('.staging'))).toEqual([]);
    expect(isInstalledAtHome('1.1.0')).toBe(true);
    expect(prepareHandoff({ executable, root })?.version).toBe('1.1.0');
  });

  it('splits the deb itself where dpkg-deb is missing', async () => {
    mocks.hasDpkg = false;
    expect(await installAtHome('1.1.0', debFile)).toBe('ready');
    expect(mocks.dataArchive).toBe('the app');
  });

  it.each([
    ['is not a deb', () => fs.writeFileSync(debFile, 'not an archive')],
    ['has no data', () => writeDeb([['debian-binary', '2.0\n']])],
  ])('refuses a file that %s', async (_name, damage) => {
    mocks.hasDpkg = false;
    damage();
    await expect(installAtHome('1.1.0', debFile)).rejects.toThrow('update package');
    expect(isInstalledAtHome('1.1.0')).toBe(false);
  });

  it('leaves a release that needs a newer package, or a home folder that runs no programs, uninstalled', async () => {
    mocks.release = { version: '1.1.0', revision: 2 };
    expect(await installAtHome('1.1.0', debFile)).toBe('needs_base');
    mocks.release = null;
    expect(await installAtHome('1.1.0', debFile)).toBe('needs_base');
    mocks.release = { version: '1.1.0', revision: 1 };
    mocks.hasRunnableHome = false;
    await expect(installAtHome('1.1.0', debFile)).rejects.toThrow('EACCES');
    expect(fs.readdirSync(root)).toEqual([]);
  });

  it('refuses a package holding another version than the feed names', async () => {
    mocks.release = { version: '1.0.9', revision: 1 };
    await expect(installAtHome('1.1.0', debFile)).rejects.toThrow('another version');
  });
});

describe('a version running from the home folder', () => {
  const copyExecutable = (): string => path.join(root, '1.1.0', 'kangentic');

  async function runCopy(): Promise<void> {
    await installAtHome('1.1.0', debFile);
    initHomeInstall(copyExecutable());
  }

  it('comes back through the package, and says where it runs from', async () => {
    expect([relaunchOptions(), installPlace()]).toEqual([undefined, 'package']);
    await runCopy();
    expect(relaunchOptions()).toEqual({ execPath: executable, args: process.argv.slice(1) });
    expect(installPlace()).toBe('home');
  });

  it('counts its first start as the install, unless Restart to update already did', async () => {
    await runCopy();
    expect(mocks.patched).toMatchObject([{ trigger: { word: 'launch', version: '1.1.0' } }]);
    confirmRunningVersion();
    expect(readHomeInstallRecord(root).versions['1.1.0']).toMatchObject({ confirmed: true, unconfirmedStarts: 0 });
    initHomeInstall(copyExecutable());
    expect(mocks.patched).toHaveLength(1);
  });

  it('has no updates to offer once the package is gone', async () => {
    await installAtHome('1.1.0', debFile);
    fs.rmSync(path.dirname(executable), { recursive: true });
    initHomeInstall(copyExecutable());
    expect([getHomeInstall(), installPlace(), canInstallAtHome('1.2.0')]).toEqual([null, null, false]);
  });

  // process.execPath is always the resolved path. A copy that did not recognize its
  // own folder would take itself for the package and forget every version.
  it.runIf(process.platform !== 'win32')('knows itself where the data folder is reached through a link', async () => {
    fs.symlinkSync(path.join(sandbox, 'data'), path.join(sandbox, 'linked'));
    process.env.XDG_DATA_HOME = path.join(sandbox, 'linked');
    await runCopy();
    const resolvedCopy = fs.realpathSync(copyExecutable());
    initHomeInstall(resolvedCopy);
    expect(getHomeInstall()?.runningVersion).toBe('1.1.0');
    const before = readHomeInstallRecord(root);
    expect(prepareHandoff({ executable: resolvedCopy, root: versionsRoot() })).toBeNull();
    expect(readHomeInstallRecord(root)).toEqual(before);
    expect(before.versions['1.1.0']).toBeDefined();
  });

  // A symlink needs a privilege on Windows, where none of this runs.
  it.runIf(process.platform !== 'win32')('gives agents script paths that outlive it', async () => {
    const script = (folder: string): string => path.join(folder, 'resources', 'app.asar.unpacked', '.vite', 'build', 'event-bridge.js');
    expect(stableInstallPath(script(path.dirname(executable)))).toBe(script(path.dirname(executable)));
    await runCopy();
    expect(stableInstallPath(script(path.join(root, '1.1.0')))).toBe(script(path.join(root, 'current')));
    expect(fs.realpathSync(path.join(root, 'current'))).toBe(fs.realpathSync(path.join(root, '1.1.0')));
    // Back on the package: a hook file that still names the link finds the package's scripts.
    initHomeInstall(executable);
    expect(fs.realpathSync(path.join(root, 'current'))).toBe(fs.realpathSync(path.dirname(executable)));
  });
});

describe('what the app saves for the launch', () => {
  it('mirrors the Automatic updates switch only when it changes', () => {
    noteAutoUpdateChoice(true);
    expect(fs.existsSync(root)).toBe(false);
    noteAutoUpdateChoice(false);
    expect(readHomeInstallRecord(root).autoUpdate).toBe(false);
  });

  it('remembers a version this computer cannot run from the home folder', async () => {
    await installAtHome('1.1.0', debFile);
    expect(hasVersionForPackageManager()).toBe(false);
    leaveToPackageManager('1.1.0');
    expect([canInstallAtHome('1.1.0'), canInstallAtHome('1.2.0'), hasVersionForPackageManager()]).toEqual([false, true, true]);
    writeHomeInstallRecord(root, withVersionState(readHomeInstallRecord(root), '1.2.0', { failed: true }));
    expect(canInstallAtHome('1.2.0')).toBe(false);
  });

  it('forgets everything about a package that was replaced while the app was closed', async () => {
    await installAtHome('1.1.0', debFile);
    leaveToPackageManager('1.1.0');
    installPackage('1.2.0');
    initHomeInstall(executable);
    expect(hasVersionForPackageManager()).toBe(false);
  });
});
