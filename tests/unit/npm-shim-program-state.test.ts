/**
 * What `isWindowsCliProgramWhole` and `shimProgramStateOf` read off the disk about the
 * program an npm shim starts (src/main/agent/shared/npm-shim-target.ts). They judge a
 * program an update is replacing: an `.exe` must start with MZ.
 *
 * Runs on real files under os.tmpdir(). An fs error (an unreadable file, a failed lstat)
 * is doubled with a spy that fails for one path only, so no real permission is needed and
 * the file runs the same on Linux CI.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isWindowsCliProgramWhole, shimProgramStateOf } from '../../src/main/agent/shared/npm-shim-target';

const WHOLE_PROGRAM = Buffer.concat([Buffer.from('MZ'), Buffer.alloc(100, 1)]);

let root: string;
let shimPath: string;
let programPath: string;

function writeShim(programRelativePath: string): void {
  fs.writeFileSync(shimPath, `@ECHO off\r\n"%dp0%\\${programRelativePath}"   %*\r\n`);
}

function writeFileAt(filePath: string, contents: Buffer | string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents);
}

/** Make one fs call throw an error with `code` for `failingPath` only, and run for real for any other. */
function failFsCallFor(method: 'openSync' | 'lstatSync', failingPath: string, code: string): void {
  const original = fs[method] as (...args: unknown[]) => unknown;
  vi.spyOn(fs, method).mockImplementation(((...args: unknown[]) => {
    if (args[0] === failingPath) {
      throw Object.assign(new Error(`${code}: mocked`), { code });
    }
    return original(...args);
  }) as never);
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-shim-program-state-'));
  shimPath = path.join(root, 'testcli.cmd');
  programPath = path.join(root, 'node_modules', 'testcli', 'bin', 'testcli.exe');
  writeShim('node_modules\\testcli\\bin\\testcli.exe');
  writeFileAt(programPath, WHOLE_PROGRAM);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('a program that is there and cannot be opened', () => {
  it('counts as whole for a shim, and shimProgramStateOf names it unreadable', () => {
    failFsCallFor('openSync', programPath, 'EACCES');

    expect(isWindowsCliProgramWhole(shimPath)).toBe(true);
    expect(shimProgramStateOf(shimPath)).toBe('unreadable');
  });

  it('counts as whole for a program path with no shim', () => {
    failFsCallFor('openSync', programPath, 'EBUSY');

    expect(isWindowsCliProgramWhole(programPath)).toBe(true);
  });

  it('reads the same program as whole once it can be opened', () => {
    expect(isWindowsCliProgramWhole(shimPath)).toBe(true);
    expect(shimProgramStateOf(shimPath)).toBe('whole');
  });
});

describe('an lstat failure that does not say the path is missing', () => {
  it('EIO reads as there: a whole program stays whole, and is not named missing', () => {
    failFsCallFor('lstatSync', programPath, 'EIO');

    expect(isWindowsCliProgramWhole(programPath)).toBe(true);
    expect(isWindowsCliProgramWhole(shimPath)).toBe(true);
    expect(shimProgramStateOf(shimPath)).toBe('whole');
  });

  it('EIO on the shim itself does not read as missing', () => {
    failFsCallFor('lstatSync', shimPath, 'EIO');

    expect(isWindowsCliProgramWhole(shimPath)).toBe(true);
  });

  it('ENOENT and ENOTDIR do read as missing', () => {
    failFsCallFor('lstatSync', programPath, 'ENOENT');
    expect(isWindowsCliProgramWhole(programPath)).toBe(false);
    vi.restoreAllMocks();

    failFsCallFor('lstatSync', programPath, 'ENOTDIR');
    expect(isWindowsCliProgramWhole(programPath)).toBe(false);
  });
});

describe('a program the check cannot judge by its first bytes', () => {
  it('counts a shim target that is not an .exe as whole when it is there', () => {
    writeShim('node_modules\\testcli\\bin\\testcli.js');
    writeFileAt(path.join(root, 'node_modules', 'testcli', 'bin', 'testcli.js'), '#!/usr/bin/env node\n');

    expect(isWindowsCliProgramWhole(shimPath)).toBe(true);
    expect(shimProgramStateOf(shimPath)).toBe('whole');
  });

  it('counts a shim whose program cannot be worked out as whole, and names its state unknown', () => {
    fs.writeFileSync(shimPath, 'echo 1.2.3\r\n');

    expect(isWindowsCliProgramWhole(shimPath)).toBe(true);
    expect(shimProgramStateOf(shimPath)).toBe('unknown');
  });

  it('still counts a shim that is gone as not whole', () => {
    fs.rmSync(shimPath, { force: true });

    expect(isWindowsCliProgramWhole(shimPath)).toBe(false);
  });
});

describe('the copy an updater set aside', () => {
  beforeEach(() => {
    fs.rmSync(programPath, { force: true });
  });

  it('is told from a program that is just gone', () => {
    expect(shimProgramStateOf(shimPath)).toBe('missing');
  });

  it.each([
    ['lower case', 'testcli.exe.old.1700000000'],
    ['upper case', 'TESTCLI.EXE.OLD.1700000000'],
    ['mixed case', 'TestCli.Exe.Old.1700000000'],
  ])('is found by its name in %s', (_label, setAsideName) => {
    writeFileAt(path.join(path.dirname(programPath), setAsideName), WHOLE_PROGRAM);

    expect(shimProgramStateOf(shimPath)).toBe('set_aside');
  });

  it('is not matched by another file in the folder', () => {
    writeFileAt(path.join(path.dirname(programPath), 'other.exe.old.1'), WHOLE_PROGRAM);

    expect(shimProgramStateOf(shimPath)).toBe('missing');
  });
});
