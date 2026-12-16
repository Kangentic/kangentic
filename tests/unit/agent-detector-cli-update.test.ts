/**
 * A start during a Claude Code update on Windows (Sentry DESKTOP-76, 3Q and 2J). The
 * update moves `claude.exe` aside, then npm removes the package folder and the shims and
 * puts a 1 KB placeholder in the program's place until its install script runs. Measured
 * on 2.1.347 to 2.1.349: 4.1 s in which the cached path answers a start, and the shell
 * refuses the program. `detect` waits for a whole program instead.
 *
 * Runs on real files in each measured state. Only `which` and the version probe are doubled.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('which', () => ({
  default: vi.fn(),
}));

vi.mock('../../src/main/agent/shared/exec-version', () => ({
  execVersion: vi.fn(),
}));

import which from 'which';
import { AgentDetector } from '../../src/main/agent/shared/agent-detector';
import { execVersion } from '../../src/main/agent/shared/exec-version';
import { resetDetectedCliIdentities } from '../../src/main/agent/shared/cli-identity';

const WHOLE_PROGRAM = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(8000, 1)]);
/** The first line of the placeholder the npm package ships as `bin/claude.exe`. */
const PLACEHOLDER = 'echo "Error: claude native binary not installed." >&2\nexit 126\n';

let root: string;
let shimPath: string;
let packageFolder: string;
let programPath: string;

function makeDetector(programWaitMs = 5000, platform: NodeJS.Platform = 'win32'): AgentDetector {
  return new AgentDetector(
    { binaryName: 'testcli', parseVersion: (raw) => raw.trim() || null },
    { platform, programWaitMs, programPollMs: 5 },
  );
}

function writeShim(): void {
  fs.writeFileSync(shimPath, '@ECHO off\r\n"%dp0%\\node_modules\\testcli\\bin\\testcli.exe"   %*\r\n');
}

function writeProgram(contents: Buffer | string): void {
  fs.mkdirSync(path.dirname(programPath), { recursive: true });
  fs.writeFileSync(programPath, contents);
}

/** Whether a promise is still waiting after a few polls. */
async function stillWaiting(promise: Promise<unknown>): Promise<boolean> {
  const waited = Symbol('waited');
  const first = await Promise.race([promise, new Promise((resolve) => { setTimeout(() => resolve(waited), 60); })]);
  return first === waited;
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-detector-update-'));
  shimPath = path.join(root, 'testcli.cmd');
  packageFolder = path.join(root, 'node_modules', 'testcli');
  programPath = path.join(packageFolder, 'bin', 'testcli.exe');
  writeShim();
  writeProgram(WHOLE_PROGRAM);
  resetDetectedCliIdentities();
  vi.mocked(which).mockReset();
  vi.mocked(which).mockResolvedValue([shimPath] as unknown as string);
  vi.mocked(execVersion).mockReset();
  vi.mocked(execVersion).mockResolvedValue({ stdout: '1.2.3', stderr: '' });
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  vi.restoreAllMocks();
  // Windows can hold a program file a scanner is still reading.
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('AgentDetector waits out an update of the CLI it found', () => {
  it.each([
    ['the program is moved aside, its shim and folder still there', () => fs.rmSync(programPath, { force: true })],
    ['the package folder and the shim are gone', () => {
      fs.rmSync(packageFolder, { recursive: true, force: true });
      fs.rmSync(shimPath, { force: true });
    }],
    ['the program is the placeholder the package ships', () => writeProgram(PLACEHOLDER)],
    ['the program is an empty file', () => writeProgram('')],
  ])('waits while %s, and answers once the program is whole', async (_state, breakInstall) => {
    const detector = makeDetector();
    await detector.detect();
    breakInstall();

    const start = detector.detect();

    expect(await stillWaiting(start)).toBe(true);
    writeProgram(WHOLE_PROGRAM);
    writeShim();
    expect(await start).toMatchObject({ found: true, path: shimPath });
  });

  it('waits for a native install whose own file is moved aside', async () => {
    const nativePath = path.join(root, 'native.exe');
    fs.writeFileSync(nativePath, WHOLE_PROGRAM);
    const detector = makeDetector();
    await detector.detect(nativePath);
    fs.renameSync(nativePath, `${nativePath}.old.1`);

    const start = detector.detect(nativePath);

    expect(await stillWaiting(start)).toBe(true);
    fs.writeFileSync(nativePath, WHOLE_PROGRAM);
    expect(await start).toMatchObject({ found: true, path: nativePath });
  });

  it('says NOT FOUND for an update that was cut short, and finds the program once it is back', async () => {
    const detector = makeDetector(40);
    await detector.detect();
    fs.rmSync(programPath, { force: true });

    // A second try before the install is repaired must not settle the answer either.
    expect((await detector.detect()).found).toBe(false);
    expect((await detector.detect()).found).toBe(false);

    writeProgram(WHOLE_PROGRAM);
    expect(await detector.detect()).toMatchObject({ found: true, path: shimPath });
  });

  it('shares one wait between starts, and keeps no NOT FOUND from the middle of it', async () => {
    const detector = makeDetector();
    await detector.detect();
    fs.rmSync(packageFolder, { recursive: true, force: true });
    fs.rmSync(shimPath, { force: true });
    vi.mocked(which).mockResolvedValue(null as unknown as string);

    const first = detector.detect();
    expect(await stillWaiting(first)).toBe(true);
    const second = detector.detect();
    expect(await stillWaiting(second)).toBe(true);
    writeProgram(WHOLE_PROGRAM);
    writeShim();
    vi.mocked(which).mockResolvedValue([shimPath] as unknown as string);

    expect(await first).toMatchObject({ found: true, path: shimPath });
    expect(await second).toMatchObject({ found: true, path: shimPath });
  });

  it('uses the CLI at once where PATH puts it now, when the path it found is gone', async () => {
    const movedPath = path.join(root, 'moved.exe');
    fs.writeFileSync(movedPath, WHOLE_PROGRAM);
    // A wait here would outlast the test, so an answer at all means there was none.
    const detector = makeDetector(60_000);
    await detector.detect();
    fs.rmSync(shimPath, { force: true });
    vi.mocked(which).mockResolvedValue([movedPath] as unknown as string);

    expect(await detector.detect()).toMatchObject({ found: true, path: movedPath });
  });

  it('answers a list from the cache without waiting', async () => {
    const detector = makeDetector();
    await detector.detect();
    fs.rmSync(programPath, { force: true });

    expect(await detector.detect(null, { allowRemembered: true })).toMatchObject({ found: true, path: shimPath });
  });

  it('runs the other install on PATH when the wait runs out on a placeholder', async () => {
    const otherPath = path.join(root, 'other-install', 'testcli.exe');
    fs.mkdirSync(path.dirname(otherPath), { recursive: true });
    fs.writeFileSync(otherPath, WHOLE_PROGRAM);
    const detector = makeDetector(40);
    await detector.detect();
    writeProgram(PLACEHOLDER);
    vi.mocked(which).mockResolvedValue([otherPath] as unknown as string);

    expect(await detector.detect()).toMatchObject({ found: true, path: otherPath });
  });

  it('finishes a wait whose cache was invalidated, and drops the NOT FOUND read in the gap', async () => {
    const detector = makeDetector(60_000);
    await detector.detect();
    fs.rmSync(packageFolder, { recursive: true, force: true });
    fs.rmSync(shimPath, { force: true });

    const start = detector.detect();
    expect(await stillWaiting(start)).toBe(true);
    detector.invalidateCache();
    vi.mocked(which).mockResolvedValue(null as unknown as string);
    expect((await detector.detect()).found).toBe(false);

    writeProgram(WHOLE_PROGRAM);
    writeShim();
    vi.mocked(which).mockResolvedValue([shimPath] as unknown as string);

    expect(await start).toMatchObject({ found: true, path: shimPath });
    expect(await detector.detect()).toMatchObject({ found: true, path: shimPath });
  });

  it('shows a list the answer from before the update at once, and the waiting start still finishes', async () => {
    const detector = makeDetector(60_000);
    const before = await detector.detect();
    writeProgram(PLACEHOLDER);

    const start = detector.detect();
    expect(await stillWaiting(start)).toBe(true);
    const listed = await detector.detect(null, { allowRemembered: true });

    expect(listed).toBe(before);
    expect(listed).toMatchObject({ found: true, version: '1.2.3', path: shimPath });
    expect(await stillWaiting(start)).toBe(true);
    writeProgram(WHOLE_PROGRAM);
    expect(await start).toMatchObject({ found: true, path: shimPath });
  });

  it('shows a list the answer from before the update when the shim itself is gone', async () => {
    const detector = makeDetector(60_000);
    const before = await detector.detect();
    fs.rmSync(packageFolder, { recursive: true, force: true });
    fs.rmSync(shimPath, { force: true });
    vi.mocked(which).mockResolvedValue(null as unknown as string);

    const start = detector.detect();
    expect(await stillWaiting(start)).toBe(true);
    const listed = await detector.detect(null, { allowRemembered: true });

    expect(listed).toBe(before);
    writeProgram(WHOLE_PROGRAM);
    writeShim();
    vi.mocked(which).mockResolvedValue([shimPath] as unknown as string);
    expect(await start).toMatchObject({ found: true, path: shimPath });
  });

  it('answers a whole program from the cache, with no second probe', async () => {
    const detector = makeDetector();
    await detector.detect();
    await detector.detect();

    expect(execVersion).toHaveBeenCalledTimes(1);
  });

  it('waits for nothing off Windows, where an update swaps a link', async () => {
    const detector = makeDetector(5000, 'linux');
    await detector.detect();
    writeProgram(PLACEHOLDER);

    expect(await detector.detect()).toMatchObject({ found: true, path: shimPath });
  });
});
