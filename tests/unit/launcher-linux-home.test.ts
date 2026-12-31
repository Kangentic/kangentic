/**
 * `npx kangentic` on a Linux computer whose app updates itself in the home
 * folder: it must not ask for a password for a release the app installs alone,
 * must not undo those updates from npx's cache, and must still roll back.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { compareVersions } from '../../src/shared/release/version-compare';
import { DISCARD_NOTE_NAME, UNCONFIRMED_START_LIMIT, versionsRoot, writeHomeInstallRecord } from '../../src/main/linux-home-install/home-install-record';

interface Launcher {
  compareVersions(left: string, right: string): number;
  getHomeVersionsRoot(): string;
  leaveDiscardNote(): void;
  planLinuxLaunch(versions: { launcherVersion: string; baseVersion: string; newestVersion: string; isStuck: boolean; lastLauncherVersion: string | null }): string;
  readLinuxVersions(baseVersion: string): { newestVersion: string; isStuck: boolean };
}
const launcher = createRequire(import.meta.url)('../../packages/launcher/bin/kangentic.js') as Launcher;

const originalDataHome = process.env.XDG_DATA_HOME;
let sandbox: string;

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-launcher-home-'));
  process.env.XDG_DATA_HOME = sandbox;
});

afterEach(() => {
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
    expect(launcher.readLinuxVersions('1.0.0')).toEqual({ newestVersion: '1.0.0', isStuck: false });
    const versions = { '1.9.0': {}, '1.10.0': { confirmed: true }, '1.11.0': { failed: true }, '1.12.0': { needsPackage: true }, '1.13.0': {} };
    writeHomeInstallRecord(versionsRoot(), { versions });
    for (const version of Object.keys(versions).slice(0, 4)) fs.mkdirSync(path.join(versionsRoot(), version));
    expect(launcher.readLinuxVersions('1.0.0')).toEqual({ newestVersion: '1.10.0', isStuck: true });
    // A folder that is gone is no version to start, and one the app gave up on is.
    writeHomeInstallRecord(versionsRoot(), { versions: { '1.10.0': {}, '1.13.0': {} } });
    expect(launcher.readLinuxVersions('1.0.0')).toEqual({ newestVersion: '1.10.0', isStuck: false });
    writeHomeInstallRecord(versionsRoot(), { versions: { '1.10.0': { unconfirmedStarts: UNCONFIRMED_START_LIMIT } } });
    expect(launcher.readLinuxVersions('1.0.0')).toEqual({ newestVersion: '1.0.0', isStuck: true });
  });

  it('leaves the note the app looks for, and nothing where there are no versions', () => {
    launcher.leaveDiscardNote();
    expect(fs.existsSync(versionsRoot())).toBe(false);
    fs.mkdirSync(versionsRoot(), { recursive: true });
    launcher.leaveDiscardNote();
    expect(fs.existsSync(path.join(versionsRoot(), DISCARD_NOTE_NAME))).toBe(true);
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
