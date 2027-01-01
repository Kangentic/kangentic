/**
 * Which Linux version a launch starts, and what happens when it does not open:
 * the code frozen in the installed package (src/main/linux-home-install/launch-handoff.ts)
 * over real folders. A mistake here strands a user on a version that will not start.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const spawnMock = vi.hoisted(() => vi.fn());
vi.mock('node:child_process', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:child_process')>()),
  spawn: spawnMock,
}));

import { prepareHandoff, runHandoff, type Handoff } from '../../src/main/linux-home-install/launch-handoff';
import {
  DISCARD_NOTE_NAME,
  homeVersionOf,
  loadHomeInstallRecord,
  readHomeInstallRecord,
  recordConfirmed,
  recordStart,
  versionsToPrune,
  withoutVersions,
  writeHomeInstallRecord,
  type HomeInstallRecord,
  type HomeVersionState,
} from '../../src/main/linux-home-install/home-install-record';
import { readBaseInstall } from '../../src/main/linux-home-install/base-install';

class FakeChild extends EventEmitter {
  unref = vi.fn();
}

let sandbox: string;
let root: string;
let executable: string;

/** The installed package, as electron-builder and build/afterPack.js leave it. */
function installPackage(version: string, options: { revision?: number; packageType?: string } = {}): void {
  const resources = path.join(sandbox, 'opt', 'Kangentic', 'resources');
  fs.mkdirSync(resources, { recursive: true });
  fs.writeFileSync(path.join(resources, 'package-type'), options.packageType ?? 'deb');
  fs.writeFileSync(path.join(resources, 'linux-base.json'), JSON.stringify({ version, revision: options.revision ?? 1 }));
  fs.writeFileSync(executable, version);
}

function saveRecord(versions: Record<string, HomeVersionState>, extra: Partial<HomeInstallRecord> = {}): void {
  const base = readBaseInstall(executable);
  if (!base) throw new Error('install the package first');
  for (const version of Object.keys(versions)) fs.mkdirSync(path.join(root, version), { recursive: true });
  writeHomeInstallRecord(root, { base, versions, ...extra });
}

const prepare = (): Handoff | null => prepareHandoff({ executable, root });
const stateOf = (version: string): HomeVersionState | undefined => readHomeInstallRecord(root).versions[version];

beforeEach(() => {
  sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-handoff-'));
  root = path.join(sandbox, 'versions');
  executable = path.join(sandbox, 'opt', 'Kangentic', 'kangentic');
  vi.spyOn(console, 'error').mockImplementation(() => {});
  installPackage('1.0.0');
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  spawnMock.mockReset();
  fs.rmSync(sandbox, { recursive: true, force: true });
});

describe('the version a launch starts', () => {
  it('is the newest unpacked one, with its start saved first', () => {
    saveRecord({ '1.1.0': { confirmed: true }, '1.10.0': {}, '1.9.0': {} });
    expect(prepare()).toMatchObject({ version: '1.10.0', executable: path.join(root, '1.10.0', 'kangentic') });
    expect(stateOf('1.10.0')).toEqual({ unconfirmedStarts: 1 });
  });

  it('is the package itself with no copies, an unlisted folder, or a listed version whose folder is gone', () => {
    expect(prepare()).toBeNull();
    saveRecord({ '1.1.0': {} });
    fs.rmSync(path.join(root, '1.1.0'), { recursive: true });
    fs.mkdirSync(path.join(root, '1.2.0'));
    fs.mkdirSync(path.join(root, '.staging-1.3.0'));
    expect(prepare()).toBeNull();
  });

  it('skips a broken version for the one before it, not for the package', () => {
    saveRecord({ '1.1.0': { confirmed: true }, '1.2.0': { failed: true }, '1.3.0': { needsPackage: true } });
    expect(prepare()?.version).toBe('1.1.0');
  });

  it('gives up on a version after three starts that never said how they ended', () => {
    saveRecord({ '1.1.0': { confirmed: true } });
    expect([prepare()?.version, prepare()?.version, prepare()?.version]).toEqual(['1.1.0', '1.1.0', '1.1.0']);
    expect(prepare()).toBeNull();
  });

  it('with Automatic updates off, is only one that has run or that Restart to update chose', () => {
    saveRecord({ '1.1.0': { confirmed: true }, '1.2.0': {} }, { autoUpdate: false });
    expect(prepare()?.version).toBe('1.1.0');
    saveRecord({ '1.1.0': { confirmed: true }, '1.2.0': {} }, { autoUpdate: false, selectedVersion: '1.2.0' });
    expect(prepare()?.version).toBe('1.2.0');
  });

  it('is the package after it was replaced, even by an older one, and the copies are forgotten', () => {
    saveRecord({ '1.1.0': { confirmed: true } }, { autoUpdate: false });
    installPackage('0.9.0');
    expect(prepare()).toBeNull();
    expect(readHomeInstallRecord(root)).toMatchObject({ autoUpdate: false, base: { version: '0.9.0' }, versions: {} });
  });

  it('is the package after a rollback note, which is used up', () => {
    saveRecord({ '1.1.0': { confirmed: true } });
    fs.writeFileSync(path.join(root, DISCARD_NOTE_NAME), '');
    expect(prepare()).toBeNull();
    expect(fs.existsSync(path.join(root, DISCARD_NOTE_NAME))).toBe(false);
    expect(prepare()).toBeNull();
  });

  it('is itself for a home copy, and for a package that cannot start copies', () => {
    saveRecord({ '1.1.0': {} });
    expect(prepareHandoff({ executable: path.join(root, '1.1.0', 'kangentic'), root })).toBeNull();
    fs.rmSync(path.join(sandbox, 'opt', 'Kangentic', 'resources', 'linux-base.json'));
    expect(prepare()).toBeNull();
  });

  it('is the package when the start cannot be saved, so a broken version is never tried without limit', () => {
    saveRecord({ '1.1.0': {} });
    vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); });
    expect(prepare()).toBeNull();
  });

  it('starts a torn record over', () => {
    fs.mkdirSync(path.join(root, '1.1.0'), { recursive: true });
    fs.writeFileSync(path.join(root, 'state.json'), '{"versions": {"1.1');
    expect(prepare()).toBeNull();
    expect(JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf-8'))).toMatchObject({ base: { version: '1.0.0' }, versions: {} });
  });

  // A record that cannot be read is not an empty one: saving over it would drop every version.
  it('opens the package and writes nothing when the record cannot be read', () => {
    saveRecord({ '1.1.0': { confirmed: true } });
    const stateFile = path.join(root, 'state.json');
    const saved = fs.readFileSync(stateFile, 'utf-8');
    const realRead = fs.readFileSync;
    vi.spyOn(fs, 'readFileSync').mockImplementation(((...readArguments: Parameters<typeof fs.readFileSync>) => {
      if (readArguments[0] === stateFile) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return realRead(...readArguments);
    }) as typeof fs.readFileSync);
    const write = vi.spyOn(fs, 'writeFileSync');
    expect(prepare()).toBeNull();
    expect(write).not.toHaveBeenCalled();
    vi.restoreAllMocks();
    expect(fs.readFileSync(stateFile, 'utf-8')).toBe(saved);
  });

  // The other half of the case above: the package may be far behind this copy's databases.
  it('is still a copy that has run here when its start cannot be saved', () => {
    saveRecord({ '1.1.0': { confirmed: true } });
    vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); });
    expect(prepare()?.version).toBe('1.1.0');
  });

  it.runIf(process.platform !== 'win32')('names the package\'s sandbox helper only when it is root\'s and setuid', () => {
    saveRecord({ '1.1.0': {} });
    const helper = path.join(sandbox, 'opt', 'Kangentic', 'chrome-sandbox');
    fs.writeFileSync(helper, '');
    expect(prepare()?.environment.CHROME_DEVEL_SANDBOX).toBeUndefined();
    const realStat = fs.statSync;
    vi.spyOn(fs, 'statSync').mockImplementation(((target: string) => (
      target === helper ? { uid: 0, mode: 0o104755 } : realStat(target)
    )) as typeof fs.statSync);
    expect(prepare()?.environment.CHROME_DEVEL_SANDBOX).toBe(helper);
  });
});

describe('waiting for the version that was started', () => {
  /** Start 1.1.0 and hand back its process and the package's decision. */
  function start(state: HomeVersionState = {}): { child: FakeChild; outcome: Promise<string> } {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    saveRecord({ '1.1.0': state });
    const handoff = prepare();
    if (!handoff) throw new Error('nothing to start');
    const child = new FakeChild();
    spawnMock.mockReturnValue(child);
    return { child, outcome: runHandoff(handoff, ['--cwd=/work']) };
  }

  it('ends once the window is there, and passes the arguments on', async () => {
    const { outcome } = start();
    writeHomeInstallRecord(root, recordConfirmed(readHomeInstallRecord(root), '1.1.0'));
    vi.advanceTimersByTime(300);
    expect(await outcome).toBe('exit');
    expect(spawnMock.mock.calls[0].slice(0, 2)).toEqual([path.join(root, '1.1.0', 'kangentic'), ['--cwd=/work']]);
  });

  it('does not count a second launch, which hands over to the open window and exits 0', async () => {
    const { child, outcome } = start({ confirmed: true });
    child.emit('exit', 0, null);
    expect(await outcome).toBe('exit');
    expect(stateOf('1.1.0')).toEqual({ confirmed: true, unconfirmedStarts: 0 });
  });

  it('does not count a logout', async () => {
    const { child, outcome } = start();
    child.emit('exit', null, 'SIGTERM');
    expect(await outcome).toBe('exit');
    expect(prepare()?.version).toBe('1.1.0');
  });

  it('takes a start that throws at once for a crash', async () => {
    saveRecord({ '1.1.0': {} });
    const handoff = prepare();
    if (!handoff) throw new Error('nothing to start');
    spawnMock.mockImplementation(() => { throw Object.assign(new Error('spawn E2BIG'), { code: 'E2BIG' }); });
    expect(await runHandoff(handoff, [])).toBe('relaunch');
    expect(stateOf('1.1.0')).toMatchObject({ failed: true });
  });

  it('keeps waiting for the window when a second launch of the same version closes itself', async () => {
    const { outcome } = start();
    let isFirstSettled = false;
    void outcome.then(() => { isFirstSettled = true; });
    const second = prepare();
    if (!second) throw new Error('nothing to start');
    const secondChild = new FakeChild();
    spawnMock.mockReturnValue(secondChild);
    const secondOutcome = runHandoff(second, []);
    expect(stateOf('1.1.0')?.unconfirmedStarts).toBe(2);
    secondChild.emit('exit', 0, null);
    expect(await secondOutcome).toBe('exit');
    await vi.advanceTimersByTimeAsync(600);
    expect([isFirstSettled, stateOf('1.1.0')?.unconfirmedStarts]).toEqual([false, 1]);
    writeHomeInstallRecord(root, recordConfirmed(readHomeInstallRecord(root), '1.1.0'));
    vi.advanceTimersByTime(300);
    expect(await outcome).toBe('exit');
  });

  it.each([
    ['an error code', (child: FakeChild) => child.emit('exit', 1, null)],
    ['a crash', (child: FakeChild) => child.emit('exit', null, 'SIGTRAP')],
    ['a file it cannot run', (child: FakeChild) => child.emit('error', Object.assign(new Error('no'), { code: 'EACCES' }))],
  ])('starts over without a new version that ends with %s', async (_name, end) => {
    const { child, outcome } = start();
    end(child);
    expect(await outcome).toBe('relaunch');
    expect(prepare()).toBeNull();
  });

  // The machine may be what broke it, and the package may be far behind its databases.
  it('skips a version that has run here before for the rest of the launch only, up to the limit', async () => {
    const { child, outcome } = start({ confirmed: true });
    child.emit('exit', 1, null);
    expect(await outcome).toBe('relaunch');
    expect(stateOf('1.1.0')).toEqual({ confirmed: true, unconfirmedStarts: 1, crashedLastStart: true });
    // The relaunch opens the package, and the next launch tries the version again.
    expect([prepare(), prepare()?.version]).toEqual([null, '1.1.0']);
    expect(prepare()?.version).toBe('1.1.0');
    expect(prepare()).toBeNull();
  });

  // A copy that has run here starts even unsaved, so a relaunch on a full disk would never end.
  it('ends, and does not start over, when a crash cannot be saved', async () => {
    const { child, outcome } = start({ confirmed: true });
    vi.spyOn(fs, 'renameSync').mockImplementation(() => { throw Object.assign(new Error('full'), { code: 'ENOSPC' }); });
    child.emit('exit', 1, null);
    expect(await outcome).toBe('exit');
  });

  it('stops waiting for a version that neither opens nor ends', async () => {
    const { outcome } = start();
    vi.advanceTimersByTime(121_000);
    expect(await outcome).toBe('exit');
    expect(stateOf('1.1.0')).toEqual({ unconfirmedStarts: 1 });
  });
});

describe('what the record says about a folder', () => {
  it('reads the version only from a folder directly under the root', () => {
    expect(homeVersionOf(path.join(root, '1.1.0', 'kangentic'), root)).toBe('1.1.0');
    expect(homeVersionOf(path.join(root, '.staging-1.1.0', 'opt', 'kangentic'), root)).toBeNull();
    expect(homeVersionOf(executable, root)).toBeNull();
    expect(homeVersionOf(path.join(sandbox, 'versions-old', '1.1.0', 'kangentic'), root)).toBeNull();
  });

  // state.json is a contract with later releases, which may add fields anywhere in it.
  it('saves back the fields it does not know, and drops a known field of the wrong type', () => {
    const base = { ...readBaseInstall(executable), laterBase: 'kept' };
    const saved = {
      laterTop: { nested: 1 },
      autoUpdate: 'no',
      selectedVersion: 7,
      base,
      versions: { '1.1.0': { laterVersion: true, confirmed: 'yes', unconfirmedStarts: '2', failed: 1 } },
    };
    fs.mkdirSync(root, { recursive: true });
    fs.writeFileSync(path.join(root, 'state.json'), JSON.stringify(saved));
    writeHomeInstallRecord(root, recordStart(loadHomeInstallRecord(root), '1.1.0'));
    expect(JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf-8'))).toEqual({
      laterTop: { nested: 1 },
      base,
      versions: { '1.1.0': { laterVersion: true, unconfirmedStarts: 1 } },
    });
  });

  it('keeps unknown fields and the Automatic updates switch when the versions are dropped', () => {
    const base = readBaseInstall(executable);
    if (!base) throw new Error('no package');
    const record = { laterTop: 'kept', autoUpdate: false, selectedVersion: '1.1.0', versions: { '1.1.0': {} } };
    writeHomeInstallRecord(root, withoutVersions(record, base));
    expect(JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf-8'))).toEqual({ laterTop: 'kept', autoUpdate: false, base, versions: {} });
  });

  it('lets every crashed version start again once any version opens', () => {
    const record: HomeInstallRecord = {
      versions: { '1.1.0': { confirmed: true, crashedLastStart: true }, '1.2.0': { confirmed: true, crashedLastStart: true }, '1.3.0': {} },
    };
    const { versions } = recordConfirmed(record, '1.3.0');
    expect(Object.values(versions).map((state) => state.crashedLastStart)).toEqual([undefined, undefined, undefined]);
  });

  it('keeps the running version, the last one that worked and a newer one waiting', () => {
    const record: HomeInstallRecord = {
      versions: { '1.0.1': { confirmed: true }, '1.1.0': { confirmed: true }, '1.2.0': {}, '1.3.0': { confirmed: true }, '1.4.0': {}, '1.5.0': { failed: true } },
    };
    const unpacked = [...Object.keys(record.versions), '1.6.0'];
    // 1.2.0 never ran, 1.5.0 is broken and 1.6.0 is not listed.
    expect(versionsToPrune(record, unpacked, '1.3.0')).toEqual(['1.0.1', '1.2.0', '1.5.0', '1.6.0']);
    // From the package, 1.2.0 is a release that 1.3.0 and 1.4.0 replaced before it ran.
    expect(versionsToPrune(record, unpacked, null)).toEqual(['1.2.0', '1.5.0', '1.6.0']);
    expect(versionsToPrune({ ...record, selectedVersion: '1.2.0' }, unpacked, null)).toEqual(['1.5.0', '1.6.0']);
  });
});
