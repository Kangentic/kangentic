/**
 * What `runGitCommand` throws when git could not start (`gitSpawnFailure` in
 * `src/main/git/git-client.ts`). A folder that is gone keeps its own ENOENT and never
 * asks PATH (a churn read racing a worktree removal skips it). With the folder there,
 * PATH decides: no git is the user's setup (`GitNotOnPathError`, never reported),
 * otherwise the error carries `gitBinary`, which a report sends as `git_binary`.
 *
 * The exec layer and `which` are mocked; the folder checks run against the real
 * filesystem, or a stat that fails with the errno under test.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeAll, afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { whichMock, execFileAsyncMock } = vi.hoisted(() => ({
  whichMock: vi.fn(),
  execFileAsyncMock: vi.fn(),
}));

vi.mock('which', () => ({ default: whichMock }));
vi.mock('../../src/main/utility-process/off-main-exec', () => ({ execFileAsync: execFileAsyncMock }));

import { runGitCommand, GitNotOnPathError } from '../../src/main/git/git-client';
import { UserConfigurationError } from '../../src/shared/error-reporting/user-configuration-error';

function spawnEnoent(): NodeJS.ErrnoException {
  const error = new Error('spawn git ENOENT') as NodeJS.ErrnoException;
  error.code = 'ENOENT';
  error.syscall = 'spawn git';
  return error;
}

let existingFolder: string;
let goneFolder: string;

beforeAll(() => {
  existingFolder = fs.mkdtempSync(path.join(os.tmpdir(), 'git-spawn-failure-'));
  goneFolder = path.join(existingFolder, 'removed-worktree');
});

afterAll(() => {
  fs.rmSync(existingFolder, { recursive: true, force: true });
});

beforeEach(() => {
  whichMock.mockReset();
  execFileAsyncMock.mockReset();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('runGitCommand when git could not start', () => {
  it('returns the original ENOENT for a folder that is gone, and never asks PATH', async () => {
    const spawnError = spawnEnoent();
    execFileAsyncMock.mockRejectedValue(spawnError);

    const thrown = await runGitCommand(goneFolder, ['status']).catch((error: unknown) => error);

    expect(thrown).toBe(spawnError);
    expect(thrown).not.toBeInstanceOf(GitNotOnPathError);
    expect((thrown as { gitBinary?: string }).gitBinary).toBeUndefined();
    expect(whichMock).not.toHaveBeenCalled();
  });

  it('treats a path under a file (ENOTDIR) as gone too', async () => {
    const spawnError = spawnEnoent();
    execFileAsyncMock.mockRejectedValue(spawnError);
    const filePath = path.join(existingFolder, 'plain-file');
    fs.writeFileSync(filePath, 'x');

    const thrown = await runGitCommand(path.join(filePath, 'inside'), ['status']).catch((error: unknown) => error);

    expect(thrown).toBe(spawnError);
    expect(whichMock).not.toHaveBeenCalled();
  });

  describe('a folder whose stat fails with EACCES (not gone)', () => {
    beforeEach(() => {
      const denied = new Error('EACCES: permission denied') as NodeJS.ErrnoException;
      denied.code = 'EACCES';
      vi.spyOn(fs.promises, 'stat').mockRejectedValue(denied);
    });

    it('still asks PATH, and throws GitNotOnPathError when PATH has no git', async () => {
      execFileAsyncMock.mockRejectedValue(spawnEnoent());
      whichMock.mockResolvedValue(null);

      const thrown = await runGitCommand(existingFolder, ['status']).catch((error: unknown) => error);

      expect(whichMock).toHaveBeenCalledTimes(1);
      expect(thrown).toBeInstanceOf(GitNotOnPathError);
    });

    it('still asks PATH, and carries gitBinary when PATH has a git', async () => {
      const spawnError = spawnEnoent();
      execFileAsyncMock.mockRejectedValue(spawnError);
      whichMock.mockResolvedValue('C:\\Users\\dev\\scoop\\shims\\git.cmd');

      const thrown = await runGitCommand(existingFolder, ['status']).catch((error: unknown) => error);

      expect(whichMock).toHaveBeenCalledTimes(1);
      expect(thrown).toBe(spawnError);
      expect((thrown as { gitBinary?: string }).gitBinary).toBe('script_shim');
    });
  });

  it.each([
    ['an .exe', 'C:\\Program Files\\Git\\cmd\\git.exe', 'exe'],
    ['a .ps1', 'C:\\Users\\dev\\tools\\git.ps1', 'other'],
  ])('carries the kind of what PATH answers: %s', async (_label, answeredPath, kind) => {
    const spawnError = spawnEnoent();
    execFileAsyncMock.mockRejectedValue(spawnError);
    whichMock.mockResolvedValue(answeredPath);

    const thrown = await runGitCommand(existingFolder, ['status']).catch((error: unknown) => error);

    expect(thrown).toBe(spawnError);
    expect(thrown).not.toBeInstanceOf(GitNotOnPathError);
    expect((thrown as { gitBinary?: string }).gitBinary).toBe(kind);
    expect(JSON.stringify(Object.keys(thrown as object))).not.toContain('path');
  });

  it('leaves a spawn failure that is not ENOENT alone, with no PATH lookup', async () => {
    const accessDenied = new Error('spawn git EACCES') as NodeJS.ErrnoException;
    accessDenied.code = 'EACCES';
    execFileAsyncMock.mockRejectedValue(accessDenied);

    const thrown = await runGitCommand(existingFolder, ['status']).catch((error: unknown) => error);

    expect(thrown).toBe(accessDenied);
    expect(whichMock).not.toHaveBeenCalled();
  });
});

describe('GitNotOnPathError', () => {
  it('keeps the spawn error message, ENOENT code and cause, and is a user configuration error', async () => {
    const spawnError = spawnEnoent();
    execFileAsyncMock.mockRejectedValue(spawnError);
    whichMock.mockResolvedValue(null);

    const thrown = await runGitCommand(existingFolder, ['status']).catch((error: unknown) => error);

    expect(thrown).toBeInstanceOf(GitNotOnPathError);
    expect(thrown).toBeInstanceOf(UserConfigurationError);
    const notOnPath = thrown as GitNotOnPathError;
    expect(notOnPath.message).toBe(spawnError.message);
    expect(notOnPath.code).toBe('ENOENT');
    expect(notOnPath.cause).toBe(spawnError);
    expect(notOnPath.name).toBe('GitNotOnPathError');
  });
});
