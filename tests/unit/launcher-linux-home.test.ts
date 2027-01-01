/**
 * `npx kangentic` on a Linux computer whose app updates itself in the home
 * folder: it must not ask for a password for a release the app installs alone,
 * must not undo those updates from npx's cache, and must still roll back.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { compareVersions } from '../../src/shared/release/version-compare';
import linuxMinimum from '../../src/shared/release/linux-minimum.json';
import { readBaseInstall } from '../../src/main/linux-home-install/base-install';
import { prepareHandoff } from '../../src/main/linux-home-install/launch-handoff';
import { DISCARD_NOTE_NAME, UNCONFIRMED_START_LIMIT, versionsRoot, writeHomeInstallRecord, type BaseInstall } from '../../src/main/linux-home-install/home-install-record';

type PackageIdentity = Pick<BaseInstall, 'executable' | 'version' | 'modifiedMs'>;
interface Launcher {
  compareVersions(left: string, right: string): number;
  getHomeVersionsRoot(): string;
  leaveDiscardNote(): boolean;
  planLinuxLaunch(versions: { launcherVersion: string; baseVersion: string; newestVersion: string; isStuck: boolean; lastLauncherVersion: string | null }): string;
  readLinuxBase(installPath: string): PackageIdentity | null;
  readLinuxVersions(base: PackageIdentity): { newestVersion: string; isStuck: boolean };
}
const launcher = createRequire(import.meta.url)('../../packages/launcher/bin/kangentic.js') as Launcher;

const base: BaseInstall = { executable: '/opt/Kangentic/kangentic', version: '1.0.0', modifiedMs: 1, packageType: 'deb', revision: 1 };
const originalDataHome = process.env.XDG_DATA_HOME;
let sandbox: string;

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-launcher-home-'));
  process.env.XDG_DATA_HOME = sandbox;
});

afterEach(() => {
  vi.restoreAllMocks();
  if (originalDataHome === undefined) delete process.env.XDG_DATA_HOME;
  else process.env.XDG_DATA_HOME = originalDataHome;
  fs.rmSync(sandbox, { recursive: true, force: true });
});

describe('planLinuxLaunch', () => {
  it.each([
    ['the version that is there', '1.0.0', '1.0.0', '1.0.0', null, 'open'],
    ['a newer release, which the app installs itself', '1.2.0', '1.0.0', '1.1.0', '1.0.0', 'open'],
    ['an old launcher from npx\'s cache, after the app updated itself', '1.0.0', '1.0.0', '1.2.0', '1.0.0', 'open'],
    ['a rollback to the version of the package', '1.0.0', '1.0.0', '1.2.0', '1.2.0', 'drop-updates'],
    ['a rollback to before the package', '0.9.0', '1.0.0', '1.2.0', '1.2.0', 'install'],
    ['a rollback to a version between the two', '1.1.0', '1.0.0', '1.2.0', '1.2.0', 'install'],
  ])('%s', (_name, launcherVersion, baseVersion, newestVersion, lastLauncherVersion, plan) => {
    expect(launcher.planLinuxLaunch({ launcherVersion, baseVersion, newestVersion, lastLauncherVersion, isStuck: false })).toBe(plan);
  });

  // The way out the docs give when an update cannot be installed: it must install, not only open the app.
  it.each([
    ['the release the app gave up on', '1.2.0', null, 'install'],
    ['that release again, after this launcher only opened the app', '1.2.0', '1.2.0', 'install'],
    ['a later release', '1.3.0', '1.2.0', 'install'],
    ['the version that still runs', '1.1.0', '1.1.0', 'open'],
  ])('with an update that cannot run from the home folder: %s', (_name, launcherVersion, lastLauncherVersion, plan) => {
    expect(launcher.planLinuxLaunch({ launcherVersion, baseVersion: '1.0.0', newestVersion: '1.1.0', isStuck: true, lastLauncherVersion })).toBe(plan);
  });
});

describe('what the launcher shares with the app', () => {
  it('finds the newest version the app would start, in the record the app writes', () => {
    expect(launcher.getHomeVersionsRoot()).toBe(versionsRoot());
    expect(launcher.readLinuxVersions(base)).toEqual({ newestVersion: '1.0.0', isStuck: false });
    const versions = { '1.9.0': {}, '1.10.0': { confirmed: true }, '1.11.0': { failed: true }, '1.12.0': { needsPackage: true }, '1.13.0': {} };
    writeHomeInstallRecord(versionsRoot(), { base, versions });
    for (const version of Object.keys(versions).slice(0, 4)) fs.mkdirSync(path.join(versionsRoot(), version));
    expect(launcher.readLinuxVersions(base)).toEqual({ newestVersion: '1.10.0', isStuck: true });
    // A folder that is gone is no version to start, and one the app gave up on is.
    writeHomeInstallRecord(versionsRoot(), { base, versions: { '1.10.0': {}, '1.13.0': {} } });
    expect(launcher.readLinuxVersions(base)).toEqual({ newestVersion: '1.10.0', isStuck: false });
    writeHomeInstallRecord(versionsRoot(), { base, versions: { '1.10.0': { unconfirmedStarts: UNCONFIRMED_START_LIMIT } } });
    expect(launcher.readLinuxVersions(base)).toEqual({ newestVersion: '1.0.0', isStuck: true });
  });

  it('leaves the note the app looks for, and nothing where there are no versions', () => {
    launcher.leaveDiscardNote();
    expect(fs.existsSync(versionsRoot())).toBe(false);
    fs.mkdirSync(versionsRoot(), { recursive: true });
    launcher.leaveDiscardNote();
    expect(fs.existsSync(path.join(versionsRoot(), DISCARD_NOTE_NAME))).toBe(true);
  });

  /** A package on disk, with or without the file that says it can start home versions. */
  function installPackage(manifest: unknown): string {
    const folder = path.join(sandbox, 'opt', 'Kangentic');
    fs.mkdirSync(path.join(folder, 'resources'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'resources', 'package-type'), 'deb');
    if (manifest !== null) fs.writeFileSync(path.join(folder, 'resources', 'linux-base.json'), JSON.stringify(manifest));
    fs.writeFileSync(path.join(folder, 'kangentic'), '');
    return path.join(folder, 'kangentic');
  }

  it('reads the installed package as the app does', () => {
    const executable = installPackage({ version: '1.0.0', revision: 1 });
    const read = readBaseInstall(fs.realpathSync(executable));
    expect(launcher.readLinuxBase(executable)).toEqual({ executable: read?.executable, version: '1.0.0', modifiedMs: read?.modifiedMs });
  });

  it.each([
    ['is from before home folder updates', null],
    ['has no version in its file', { revision: 1 }],
  ])('finds no home folder package where the one installed %s', (_name, manifest) => {
    expect(launcher.readLinuxBase(installPackage(manifest))).toBeNull();
  });

  // The launcher and the package must pick the same version, or npx undoes or repeats an update.
  it.each([
    ['Automatic updates off, the newer one never chosen', { autoUpdate: false }, '1.1.0'],
    ['Automatic updates off, the newer one chosen', { autoUpdate: false, selectedVersion: '1.2.0' }, '1.2.0'],
    ['a start fewer than the limit', { newer: { unconfirmedStarts: UNCONFIRMED_START_LIMIT - 1 } }, '1.2.0'],
    ['the limit of starts', { newer: { unconfirmedStarts: UNCONFIRMED_START_LIMIT } }, '1.1.0'],
    ['another executable path', { saved: { executable: '/elsewhere/kangentic' } }, '1.0.0'],
    ['another package version', { saved: { version: '0.9.0' } }, '1.0.0'],
    ['a package file changed since', { saved: { modifiedMs: 1 } }, '1.0.0'],
    ['a rollback note waiting', { note: true }, '1.0.0'],
  ])('agrees with the app on the version to start with %s', (_name, options: {
    autoUpdate?: boolean;
    selectedVersion?: string;
    newer?: { unconfirmedStarts: number };
    saved?: Partial<BaseInstall>;
    note?: boolean;
  }, version) => {
    const executable = fs.realpathSync(installPackage({ version: '1.0.0', revision: 1 }));
    const installed = readBaseInstall(executable);
    if (!installed) throw new Error('no package');
    writeHomeInstallRecord(versionsRoot(), {
      base: { ...installed, ...options.saved },
      autoUpdate: options.autoUpdate,
      selectedVersion: options.selectedVersion,
      versions: { '1.1.0': { confirmed: true }, '1.2.0': { ...options.newer } },
    });
    for (const folder of ['1.1.0', '1.2.0']) fs.mkdirSync(path.join(versionsRoot(), folder));
    if (options.note) fs.writeFileSync(path.join(versionsRoot(), DISCARD_NOTE_NAME), '');
    expect(launcher.readLinuxVersions(installed).newestVersion).toBe(version);
    // Asked after the launcher, since the app saves what it decides.
    expect(prepareHandoff({ executable, root: versionsRoot() })?.version ?? installed.version).toBe(version);
  });

  it('says so, and does not throw, where the note cannot be written', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    fs.mkdirSync(path.join(versionsRoot(), DISCARD_NOTE_NAME), { recursive: true });
    expect(launcher.leaveDiscardNote()).toBe(false);
  });

  /**
   * The launcher's own main(), as node runs it on Linux. It is not exported, so the
   * file is evaluated with its modules stood in for: nothing is downloaded,
   * installed or started, and every file it writes is under the sandbox.
   */
  async function runLauncher(
    argumentList: string[],
    setup: { packageVersion?: string; arrange?: (installed: BaseInstall) => void; glibcVersion?: string } = {},
  ): Promise<{ commands: string[]; downloads: number; launched: number; exitCode?: number; errors?: string[] }> {
    const executable = installPackage({ version: setup.packageVersion ?? '1.0.0', revision: 1 });
    // After the install, since the record names the package file's own time.
    const installed = readBaseInstall(fs.realpathSync(executable));
    if (!installed) throw new Error('no package');
    setup.arrange?.(installed);
    const inSandbox = (target: string): string => (target === '/usr/bin/kangentic' ? executable : target);
    const commands: string[] = [];
    let downloads = 0;
    const launch = vi.fn(() => ({ unref: vi.fn() }));
    const get = (_url: string, respond: (response: PassThrough) => void): { on: () => void } => {
      downloads += 1;
      const response = Object.assign(new PassThrough(), { statusCode: 200, headers: {} });
      response.end('the package');
      setImmediate(() => respond(response));
      return { on: () => {} };
    };
    const modules: Record<string, unknown> = {
      https: { get },
      http: { get },
      path,
      fs: {
        ...fs,
        existsSync: (target: string) => fs.existsSync(inSandbox(target)),
        realpathSync: (target: string) => fs.realpathSync(inSandbox(target)),
      },
      os: { ...os, homedir: () => sandbox },
      child_process: {
        spawn: launch,
        execFileSync: (command: string, commandArguments: string[]) => {
          if (command === 'sudo') commands.push(commandArguments.slice(0, 2).join(' '));
          // apt is there, rpm is not, and no Kangentic is running.
          if (command === 'pgrep' || commandArguments[0] === 'rpm') throw new Error('not found');
        },
      },
      '../package.json': { version: '1.2.0' },
    };
    const launcherModule = { exports: {} };
    const load = Object.assign((name: string) => modules[name], { main: launcherModule });
    const errors: string[] = [];
    let exitCode: number | undefined;
    const fakeProcess = {
      platform: 'linux',
      arch: 'x64',
      argv: ['node', 'kangentic.js', ...argumentList],
      env: { XDG_DATA_HOME: sandbox, XDG_CONFIG_HOME: path.join(sandbox, 'config') },
      stdout: { write: () => true },
      // With a glibc version the case expects a refusal. The first exit throws to stop main(),
      // and main().catch exits again, which must not throw or it goes unhandled.
      exit: (code: number) => {
        if (setup.glibcVersion !== undefined && exitCode !== undefined) return;
        exitCode = code;
        throw new Error(`the launcher exited with ${code}`);
      },
      report: setup.glibcVersion === undefined ? undefined : { getReport: () => ({ header: { glibcVersionRuntime: setup.glibcVersion } }) },
    };
    const source = fs.readFileSync(new URL('../../packages/launcher/bin/kangentic.js', import.meta.url), 'utf-8');
    new Function('require', 'module', 'process', 'console', source.replace(/^#!.*/, ''))(
      load, launcherModule, fakeProcess, { log: () => {}, warn: () => {}, error: (message: string) => { errors.push(message); } });
    if (setup.glibcVersion === undefined) {
      await vi.waitFor(() => expect(launch).toHaveBeenCalled());
      return { commands, downloads, launched: launch.mock.calls.length };
    }
    // A launch also ends the wait, so a launcher that does not refuse fails on the outcome.
    await vi.waitFor(() => expect(exitCode !== undefined || launch.mock.calls.length > 0).toBe(true));
    return { commands, downloads, launched: launch.mock.calls.length, exitCode, errors };
  }

  it('opens the app, and installs nothing, for a release the app installs itself', async () => {
    expect(await runLauncher([])).toEqual({ commands: [], downloads: 0, launched: 1 });
  });

  it('leaves the rollback note after installing', async () => {
    fs.mkdirSync(versionsRoot(), { recursive: true });
    expect(await runLauncher(['--force'])).toEqual({ commands: ['apt install'], downloads: 1, launched: 1 });
    expect(fs.existsSync(path.join(versionsRoot(), DISCARD_NOTE_NAME))).toBe(true);
  });

  it('rolls back to the version of the package with the note alone', async () => {
    const outcome = await runLauncher([], {
      packageVersion: '1.2.0',
      arrange: (installed) => {
        writeHomeInstallRecord(versionsRoot(), { base: installed, versions: { '1.3.0': { confirmed: true } } });
        fs.mkdirSync(path.join(versionsRoot(), '1.3.0'));
      },
    });
    expect(outcome).toEqual({ commands: [], downloads: 0, launched: 1 });
    expect(fs.existsSync(path.join(versionsRoot(), DISCARD_NOTE_NAME))).toBe(true);
  });

  // The way out of a stuck update, after an earlier run of this launcher only opened the app.
  it('installs the release the app gave up on, though this launcher ran before', async () => {
    const outcome = await runLauncher([], {
      arrange: (installed) => {
        writeHomeInstallRecord(versionsRoot(), { base: installed, versions: { '1.2.0': { failed: true } } });
        const marker = path.join(sandbox, 'config', 'kangentic', 'launcher', 'installed-version');
        fs.mkdirSync(path.dirname(marker), { recursive: true });
        fs.writeFileSync(marker, '1.2.0\n');
      },
    });
    expect(outcome).toEqual({ commands: ['apt install'], downloads: 1, launched: 1 });
  });

  it.each([
    ['a plain run', []],
    ['--force', ['--force']],
  ])('refuses a system too old for the app before it downloads, installs or opens anything: %s', async (_name, argumentList) => {
    const outcome = await runLauncher(argumentList, { glibcVersion: '2.31' });
    expect(outcome).toMatchObject({ exitCode: 1, commands: [], downloads: 0, launched: 0 });
    expect(outcome.errors).toContainEqual(expect.stringContaining(`glibc ${linuxMinimum.glibc} or later. This system has 2.31.`));
  });

  it('orders versions as the app does', () => {
    const versions = ['0.9.9', '1.0.0-beta.2', '1.0.0-beta.10', '1.0.0', '1.2.0', '1.10.0'];
    for (const left of versions) {
      for (const right of versions) {
        expect(Math.sign(launcher.compareVersions(left, right)), `${left} against ${right}`).toBe(Math.sign(compareVersions(left, right)));
      }
    }
  });
});
