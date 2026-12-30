/**
 * Unit tests for removeNodeModulesPath in src/main/git/node-modules-link.ts.
 *
 * Covers all four removal branches (Windows junction, POSIX symlink, real
 * directory, regular file) plus the missing-path (ENOENT) no-op and the
 * warning path for other errors. The junction check must come before the
 * isDirectory() branch; if it didn't, a recursive rm on a Windows junction
 * would traverse into the target and delete the main repo's node_modules.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const { mockLstat, mockReadlink, mockRmdir, mockRm, mockPromisesRm } = vi.hoisted(() => ({
  mockLstat: vi.fn(),
  mockReadlink: vi.fn(),
  mockRmdir: vi.fn(),
  mockRm: vi.fn(),
  // Real-directory Case 3 uses async fs.promises.rm so the event loop stays
  // responsive during bulk-delete batches over worktrees with real (not
  // junction) node_modules.
  mockPromisesRm: vi.fn(async () => {}),
}));

vi.mock('node:fs', () => ({
  default: {
    lstatSync: mockLstat,
    readlinkSync: mockReadlink,
    rmdirSync: mockRmdir,
    rmSync: mockRm,
    promises: {
      rm: mockPromisesRm,
    },
  },
}));

import { gitWorktreeReporter } from '../../src/main/git/git-worktree-report';
import { removeNodeModulesPath } from '../../src/main/git/node-modules-link';

function makeStat(overrides: {
  isSymbolicLink?: boolean;
  isDirectory?: boolean;
  isFile?: boolean;
}): { isSymbolicLink: () => boolean; isDirectory: () => boolean; isFile: () => boolean } {
  return {
    isSymbolicLink: () => overrides.isSymbolicLink ?? false,
    isDirectory: () => overrides.isDirectory ?? false,
    isFile: () => overrides.isFile ?? false,
  };
}

function makeErrnoException(code: string, message: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform, configurable: true });
}

describe('removeNodeModulesPath', () => {
  const originalPlatform = process.platform;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    warnSpy.mockRestore();
  });

  it('Windows junction: removes via rmdirSync without following the reparse point', () => {
    setPlatform('win32');
    mockLstat.mockReturnValue(makeStat({ isDirectory: true }));
    mockReadlink.mockReturnValue('C:\\Users\\dev\\project\\node_modules');

    removeNodeModulesPath('C:\\Users\\dev\\project\\.kangentic\\worktrees\\task-abc\\node_modules');

    expect(mockRmdir).toHaveBeenCalledWith(
      'C:\\Users\\dev\\project\\.kangentic\\worktrees\\task-abc\\node_modules',
    );
    expect(mockRm).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('Windows real directory (npm install ran in worktree): removes recursively via fs.promises.rm', async () => {
    setPlatform('win32');
    // Real directory on Windows: lstatSync says isDirectory, but readlinkSync
    // throws EINVAL because there's no reparse point to read.
    mockLstat.mockReturnValue(makeStat({ isDirectory: true }));
    mockReadlink.mockImplementation(() => {
      throw makeErrnoException('EINVAL', 'EINVAL: invalid argument, readlink');
    });

    await removeNodeModulesPath('C:\\Users\\dev\\project\\.kangentic\\worktrees\\task-abc\\node_modules');

    // Real-directory Case 3 uses async fs.promises.rm (not sync rmSync) so
    // the event loop stays free during bulk cleanup on worktrees that have
    // a real populated node_modules rather than a junction.
    expect(mockPromisesRm).toHaveBeenCalledWith(
      'C:\\Users\\dev\\project\\.kangentic\\worktrees\\task-abc\\node_modules',
      expect.objectContaining({ recursive: true, force: true }),
    );
    expect(mockRm).not.toHaveBeenCalled();
    expect(mockRmdir).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('Windows entry that cannot be read: left alone, and answers that a link may be left', async () => {
    // A denied folder answers EPERM, and so may a junction. A recursive delete of
    // the second would empty the main checkout's node_modules.
    setPlatform('win32');
    mockLstat.mockReturnValue(makeStat({ isDirectory: true }));
    mockReadlink.mockImplementation(() => {
      throw makeErrnoException('EPERM', 'EPERM: operation not permitted, readlink');
    });

    const report = vi.spyOn(gitWorktreeReporter, 'report').mockImplementation(() => undefined);

    const linkLeft = await removeNodeModulesPath('C:\\Users\\dev\\project\\.kangentic\\worktrees\\task-abc\\node_modules');

    expect(linkLeft).toBe(true);
    expect(mockPromisesRm).not.toHaveBeenCalled();
    expect(mockRm).not.toHaveBeenCalled();
    expect(mockRmdir).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(report.mock.calls).toEqual([
      [expect.objectContaining({ code: 'EPERM' }), { tags: { stage: 'link_remove' } }],
    ]);
    report.mockRestore();
  });

  it('Windows volume that does not support the query (EISDIR): taken as a real directory, removed recursively', async () => {
    setPlatform('win32');
    mockLstat.mockReturnValue(makeStat({ isDirectory: true }));
    mockReadlink.mockImplementation(() => {
      throw makeErrnoException('EISDIR', 'EISDIR: illegal operation on a directory, readlink');
    });

    const linkLeft = await removeNodeModulesPath('C:\\Users\\dev\\project\\.kangentic\\worktrees\\task-abc\\node_modules');

    expect(linkLeft).toBe(false);
    expect(mockPromisesRm).toHaveBeenCalledWith(
      'C:\\Users\\dev\\project\\.kangentic\\worktrees\\task-abc\\node_modules',
      expect.objectContaining({ recursive: true, force: true }),
    );
    expect(mockRmdir).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('Windows entry gone by the time it is probed: nothing left, no warning', async () => {
    setPlatform('win32');
    mockLstat.mockReturnValue(makeStat({ isDirectory: true }));
    mockReadlink.mockImplementation(() => {
      throw makeErrnoException('ENOENT', 'ENOENT: no such file or directory, readlink');
    });

    const linkLeft = await removeNodeModulesPath('C:\\Users\\dev\\project\\.kangentic\\worktrees\\task-abc\\node_modules');

    expect(linkLeft).toBe(false);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('Windows real directory that will not delete: answers that no link is left, and reports nothing', async () => {
    // True here would refuse the whole worktree removal over a node_modules a program only holds.
    setPlatform('win32');
    mockLstat.mockReturnValue(makeStat({ isDirectory: true }));
    mockReadlink.mockImplementation(() => {
      throw makeErrnoException('EINVAL', 'EINVAL: invalid argument, readlink');
    });
    mockPromisesRm.mockRejectedValueOnce(makeErrnoException('EBUSY', 'EBUSY: resource busy or locked, rmdir'));
    const report = vi.spyOn(gitWorktreeReporter, 'report').mockReturnValue(false);

    const linkLeft = await removeNodeModulesPath('C:\\Users\\dev\\project\\.kangentic\\worktrees\\task-abc\\node_modules', {
      removeOptions: { delays: [0] },
    });

    expect(linkLeft).toBe(false);
    expect(report).not.toHaveBeenCalled();
    expect(warnSpy).toHaveBeenCalledTimes(1);
    report.mockRestore();
  });

  it('POSIX symlink: removes via non-recursive rmSync (file-like)', () => {
    setPlatform('linux');
    mockLstat.mockReturnValue(makeStat({ isSymbolicLink: true }));

    removeNodeModulesPath('/home/dev/project/.kangentic/worktrees/task-abc/node_modules');

    expect(mockRm).toHaveBeenCalledWith(
      '/home/dev/project/.kangentic/worktrees/task-abc/node_modules',
      { force: true },
    );
    expect(mockRmdir).not.toHaveBeenCalled();
    // isJunction check is Windows-only, so readlinkSync must not be probed here.
    expect(mockReadlink).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('macOS symlink: treated the same as POSIX symlink', () => {
    setPlatform('darwin');
    mockLstat.mockReturnValue(makeStat({ isSymbolicLink: true }));

    removeNodeModulesPath('/Users/dev/project/.kangentic/worktrees/task-abc/node_modules');

    expect(mockRm).toHaveBeenCalledWith(
      '/Users/dev/project/.kangentic/worktrees/task-abc/node_modules',
      { force: true },
    );
    expect(mockRmdir).not.toHaveBeenCalled();
    expect(mockReadlink).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('POSIX real directory (npm install ran in worktree): removes recursively via fs.promises.rm', async () => {
    setPlatform('linux');
    mockLstat.mockReturnValue(makeStat({ isDirectory: true }));

    await removeNodeModulesPath('/home/dev/project/.kangentic/worktrees/task-abc/node_modules');

    expect(mockPromisesRm).toHaveBeenCalledWith(
      '/home/dev/project/.kangentic/worktrees/task-abc/node_modules',
      expect.objectContaining({ recursive: true, force: true }),
    );
    expect(mockRm).not.toHaveBeenCalled();
    expect(mockRmdir).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('Missing path (ENOENT): no-op, no warning', () => {
    setPlatform('linux');
    mockLstat.mockImplementation(() => {
      throw makeErrnoException('ENOENT', 'ENOENT: no such file or directory, lstat');
    });

    removeNodeModulesPath('/missing/node_modules');

    expect(mockRm).not.toHaveBeenCalled();
    expect(mockRmdir).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('Regular file (defensive branch): removes via non-recursive rmSync', () => {
    setPlatform('linux');
    mockLstat.mockReturnValue(makeStat({ isFile: true }));

    removeNodeModulesPath('/some/path/node_modules');

    expect(mockRm).toHaveBeenCalledWith('/some/path/node_modules', { force: true });
    expect(mockRmdir).not.toHaveBeenCalled();
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('Non-ENOENT rm errors are logged as warnings', async () => {
    vi.useFakeTimers();
    setPlatform('linux');
    mockLstat.mockReturnValue(makeStat({ isDirectory: true }));
    // Real-directory case now goes through `removeWithRetry`, which retries
    // `fs.promises.rm` on every failure across a [0, 200, 500, 1000, 2000] ms
    // schedule. `mockRejectedValue` (persistent) makes every attempt fail
    // so the outer catch in `removeNodeModulesPath` logs its warning once
    // the retries are exhausted.
    mockPromisesRm.mockRejectedValue(
      makeErrnoException('EPERM', 'EPERM: operation not permitted, rm'),
    );

    const resultPromise = removeNodeModulesPath('/protected/node_modules');
    // Drive the full 0 + 200 + 500 + 1000 + 2000 = 3700 ms retry window.
    await vi.advanceTimersByTimeAsync(3700);
    await resultPromise;

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining('[WORKTREE] Failed to remove /protected/node_modules'),
    );
    vi.useRealTimers();
  });

  it('Regression guard: Windows junction must NOT hit the recursive-rm branch', () => {
    // If isDirectory() were checked before isJunction, a recursive rm on a
    // Windows junction would traverse into the target and delete the main
    // repo's node_modules. This test locks in the ordering.
    setPlatform('win32');
    mockLstat.mockReturnValue(makeStat({ isDirectory: true, isSymbolicLink: true }));
    mockReadlink.mockReturnValue('C:\\Users\\dev\\project\\node_modules');

    removeNodeModulesPath('C:\\Users\\dev\\project\\.kangentic\\worktrees\\task-abc\\node_modules');

    expect(mockRmdir).toHaveBeenCalledTimes(1);
    expect(mockRm).not.toHaveBeenCalled();
  });

  it('Real directory: removeOptions are forwarded to the recursive rm budget', async () => {
    // A user-facing (Done-move) caller passes a collapsed budget so a pinned
    // node_modules fails in seconds. The budget reaches Node's fs.rm via
    // removeWithRetry's maxRetries.
    setPlatform('linux');
    mockLstat.mockReturnValue(makeStat({ isDirectory: true }));

    await removeNodeModulesPath('/home/dev/project/.kangentic/worktrees/task-abc/node_modules', {
      removeOptions: { delays: [0], innerMaxRetries: 2 },
    });

    expect(mockPromisesRm).toHaveBeenCalledWith(
      '/home/dev/project/.kangentic/worktrees/task-abc/node_modules',
      expect.objectContaining({ recursive: true, force: true, maxRetries: 2 }),
    );
  });

  it('Junction-guard regression: options never divert a junction into recursive rm', () => {
    // Even with removeOptions passed, the Windows junction branch must still use
    // rmdirSync (reparse-point-only) and never removeWithRetry / fs.promises.rm,
    // which would traverse into the main repo's node_modules.
    setPlatform('win32');
    mockLstat.mockReturnValue(makeStat({ isDirectory: true }));
    mockReadlink.mockReturnValue('C:\\Users\\dev\\project\\node_modules');

    removeNodeModulesPath('C:\\Users\\dev\\project\\.kangentic\\worktrees\\task-abc\\node_modules', {
      removeOptions: { delays: [0, 500], innerMaxRetries: 2 },
    });

    expect(mockRmdir).toHaveBeenCalledTimes(1);
    expect(mockPromisesRm).not.toHaveBeenCalled();
    expect(mockRm).not.toHaveBeenCalled();
  });
});
