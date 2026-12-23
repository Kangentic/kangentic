/**
 * Unit tests for DiffWatcher - file system watcher with debounce for live diff updates.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── Mocks ──────────────────────────────────────────────────────────────────

/** Per-path close spies so tests can assert exactly which watchers were closed. */
const mockCloseFns = new Map<string, ReturnType<typeof vi.fn>>();
let watchCallback: ((eventType: string, filename: string | null) => void) | null = null;

/**
 * Per-path watch callbacks: captured by the watchGitMetadata tests so each
 * fs.watch handle (working-tree, gitDir, logsDir) can be triggered independently.
 */
const watchCallbacksByPath = new Map<string, (eventType: string, filename: string | null) => void>();

/** Controls whether fs.existsSync reports the logs/ directory as present. */
let mockExistsSyncResult = true;

/** Count of fs.watch() handles created, per watched path, to assert a repeat subscribe reuses one handle. */
const watchHandleCountByPath = new Map<string, number>();

/**
 * The latest handle per watched path. Each is an EventEmitter, as Node's
 * FSWatcher is, so a test can emit 'error' on it the way libuv's callback does.
 */
const watchHandlesByPath = new Map<string, import('node:events').EventEmitter & { close: ReturnType<typeof vi.fn> }>();

/**
 * Paths whose next fs.watch() throws, with the errno it throws: a re-arm that
 * cannot open, or a first arm the OS or the file system refused.
 */
const failingWatchPaths = new Map<string, string>();

const accessSyncMock = vi.hoisted(() => vi.fn());

vi.mock('node:fs', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    default: {
      watch: vi.fn((watchPath: string, _options: unknown, callback: (eventType: string, filename: string | null) => void) => {
        const failingCode = failingWatchPaths.get(watchPath);
        if (failingCode) {
          throw Object.assign(new Error(`${failingCode}: watch failed, watch`), { code: failingCode, syscall: 'watch' });
        }
        watchCallback = callback;
        watchCallbacksByPath.set(watchPath, callback);
        watchHandleCountByPath.set(watchPath, (watchHandleCountByPath.get(watchPath) ?? 0) + 1);
        const closeFn = vi.fn();
        mockCloseFns.set(watchPath, closeFn);
        const handle = Object.assign(new EventEmitter(), { close: closeFn });
        watchHandlesByPath.set(watchPath, handle);
        return handle;
      }),
      existsSync: vi.fn(() => mockExistsSyncResult),
      accessSync: accessSyncMock,
      constants: { R_OK: 4 },
    },
  };
});

// Capture the watch-error reports instead of sending them.
const reportMock = vi.hoisted(() => vi.fn((_error: unknown, _options?: { tags?: Record<string, string> }) => true));
vi.mock('../../src/main/analytics/handled-report', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/analytics/handled-report')>();
  return { ...actual, createChokepointReporter: () => ({ report: reportMock, reset: vi.fn() }) };
});

// Mock gitAt so the git-metadata tests can control rev-parse output.
// Tests that don't call subscribe() with a mocked git dir are unaffected because
// the real tests never awaited the async watchGitMetadata promise.
const mockGitRaw = vi.fn<(args: string[]) => Promise<string>>();
const mockGitInstance = { raw: mockGitRaw };

vi.mock('../../src/main/git/git-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/git-client')>()),
  gitAt: vi.fn(() => mockGitInstance),
}));

// Extend the real path module: pin sep to '/' for cross-platform consistency
// (DiffWatcher splits filenames by path.sep; on CI Linux sep is already '/'),
// but keep the real `relative`, `isAbsolute`, and `join` so that
// `replacePathPrefix` (imported by releaseUnder) works correctly.
vi.mock('node:path', async () => {
  const actual = await vi.importActual<typeof import('node:path')>('node:path');
  return {
    default: {
      ...actual,
      sep: '/',
    },
  };
});

import { EventEmitter } from 'node:events';
import path from 'node:path';
import { DiffWatcher, REARM_DELAYS_MS, REARM_BUDGET_RESET_MS, FALLBACK_POLL_MS } from '../../src/main/git/diff-watcher';

// ── Tests ──────────────────────────────────────────────────────────────────

describe('DiffWatcher', () => {
  let watcher: DiffWatcher;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.clearAllMocks();
    mockCloseFns.clear();
    watchCallbacksByPath.clear();
    watchHandleCountByPath.clear();
    watchHandlesByPath.clear();
    failingWatchPaths.clear();
    watchCallback = null;
    mockExistsSyncResult = true;
    // Default: git is not a real repo, so rev-parse rejects and watchGitMetadata no-ops.
    // Tests that need a real gitDir override this.
    mockGitRaw.mockRejectedValue(new Error('not a git repository'));
    watcher = new DiffWatcher();
  });

  afterEach(() => {
    watcher.closeAll();
    vi.useRealTimers();
  });

  // On Linux Node walks a recursive watch synchronously, one inotify watch per
  // entry; `ignore` keeps node_modules, .git and .kangentic out of that walk
  // (measured 16,447 watches and a 123-161 ms arm before, 482 and 9-12 ms after).
  it('passes fs.watch an ignore that skips node_modules, .git and .kangentic and keeps source paths', async () => {
    const fs = (await import('node:fs')).default;
    watcher.subscribe('/project', vi.fn());
    const treeWatchCall = vi.mocked(fs.watch).mock.calls.find(([watchPath]) => watchPath === '/project');
    const options = treeWatchCall?.[1] as { recursive?: boolean; ignore?: (filename: string) => boolean } | undefined;
    expect(options?.recursive).toBe(true);
    expect(options?.ignore?.('node_modules/react/index.js')).toBe(true);
    expect(options?.ignore?.('.git/objects/ab/cdef')).toBe(true);
    expect(options?.ignore?.('.kangentic/worktrees/12/src/a.ts')).toBe(true);
    expect(options?.ignore?.('packages/app/node_modules/x.js')).toBe(true);
    expect(options?.ignore?.('src/main/index.ts')).toBe(false);
  });

  it('subscribes and creates a file watcher', () => {
    const callback = vi.fn();
    watcher.subscribe('/project', callback);

    expect(watchCallback).not.toBeNull();
  });

  it('multiplexes multiple callbacks onto a single fs.watch for the same path', () => {
    const callback = vi.fn();
    const secondCallback = vi.fn();

    watcher.subscribe('/project', callback);
    watcher.subscribe('/project', secondCallback);

    // The second subscribe reuses the existing watch (no new fs.watch handle)...
    expect(watchHandleCountByPath.get('/project')).toBe(1);

    // ...but BOTH callbacks fire on a change (the pre-fix bug dropped the second).
    watchCallback!('change', 'src/file.ts');
    vi.advanceTimersByTime(500);

    expect(callback).toHaveBeenCalledTimes(1);
    expect(secondCallback).toHaveBeenCalledTimes(1);
  });

  it('subscribe returns a teardown that removes only its own callback; the watch closes when the last leaves', () => {
    const callbackA = vi.fn();
    const callbackB = vi.fn();

    const unsubscribeA = watcher.subscribe('/project', callbackA);
    watcher.subscribe('/project', callbackB);

    // Tearing down A leaves B's watch alive.
    unsubscribeA();
    expect(mockCloseFns.get('/project')).not.toHaveBeenCalled();

    watchCallback!('change', 'src/file.ts');
    vi.advanceTimersByTime(500);
    expect(callbackA).not.toHaveBeenCalled();
    expect(callbackB).toHaveBeenCalledTimes(1);

    // Tearing down the last subscriber closes the underlying fs.watch.
    watcher.unsubscribe('/project');
    expect(mockCloseFns.get('/project')).toHaveBeenCalledTimes(1);
  });

  it('fires callback after debounce period', () => {
    const callback = vi.fn();
    watcher.subscribe('/project', callback);

    // Simulate a file change
    watchCallback!('change', 'src/index.ts');

    // Not fired yet (within debounce)
    expect(callback).not.toHaveBeenCalled();

    // Advance past debounce (2000ms)
    vi.advanceTimersByTime(500);

    expect(callback).toHaveBeenCalledTimes(1);
  });

  it('debounces rapid changes into a single callback', () => {
    const callback = vi.fn();
    watcher.subscribe('/project', callback);

    // Rapid file changes within the debounce window
    watchCallback!('change', 'src/a.ts');
    vi.advanceTimersByTime(200);
    watchCallback!('change', 'src/b.ts');
    vi.advanceTimersByTime(200);
    watchCallback!('change', 'src/c.ts');

    // Not fired yet
    expect(callback).not.toHaveBeenCalled();

    // Advance past debounce from last change
    vi.advanceTimersByTime(500);

    expect(callback).toHaveBeenCalledTimes(1);
  });

  it('ignores changes in .git directories', () => {
    const callback = vi.fn();
    watcher.subscribe('/project', callback);

    watchCallback!('change', '.git/refs/heads/main');
    vi.advanceTimersByTime(500);

    expect(callback).not.toHaveBeenCalled();
  });

  it('ignores changes in node_modules', () => {
    const callback = vi.fn();
    watcher.subscribe('/project', callback);

    watchCallback!('change', 'node_modules/some-package/index.js');
    vi.advanceTimersByTime(500);

    expect(callback).not.toHaveBeenCalled();
  });

  it('ignores changes in .kangentic directory', () => {
    const callback = vi.fn();
    watcher.subscribe('/project', callback);

    watchCallback!('change', '.kangentic/worktrees/task/file.ts');
    vi.advanceTimersByTime(500);

    expect(callback).not.toHaveBeenCalled();
  });

  it('ignores null filename events', () => {
    const callback = vi.fn();
    watcher.subscribe('/project', callback);

    watchCallback!('change', null);
    vi.advanceTimersByTime(500);

    expect(callback).not.toHaveBeenCalled();
  });

  it('unsubscribes and closes the watcher', () => {
    const callback = vi.fn();
    watcher.subscribe('/project', callback);

    watcher.unsubscribe('/project');

    expect(mockCloseFns.get('/project')).toHaveBeenCalledTimes(1);
  });

  it('clears pending debounce timer on unsubscribe', () => {
    const callback = vi.fn();
    watcher.subscribe('/project', callback);

    // Trigger a change (starts debounce timer)
    watchCallback!('change', 'src/file.ts');

    // Unsubscribe before debounce fires
    watcher.unsubscribe('/project');

    // Advance past debounce
    vi.advanceTimersByTime(500);

    // Callback should NOT have fired
    expect(callback).not.toHaveBeenCalled();
  });

  it('unsubscribe is a no-op for unknown paths', () => {
    // Should not throw
    watcher.unsubscribe('/nonexistent');
  });

  it('closeAll cleans up all watchers', () => {
    const callbackA = vi.fn();
    const callbackB = vi.fn();

    watcher.subscribe('/project-a', callbackA);
    watcher.subscribe('/project-b', callbackB);

    watcher.closeAll();

    expect(mockCloseFns.get('/project-a')).toHaveBeenCalledTimes(1);
    expect(mockCloseFns.get('/project-b')).toHaveBeenCalledTimes(1);
  });

  // ── releaseUnder ──────────────────────────────────────────────────────────
  //
  // releaseUnder uses replacePathPrefix (path.relative-based) to match the
  // prefix exactly, so tests use platform-resolved paths to ensure correct
  // path.relative behaviour on both Windows and Linux CI.

  describe('releaseUnder', () => {
    it('closes a watcher whose path IS exactly the prefix', () => {
      // Use an absolute path so path.relative gives '' (exact match).
      const prefix = '/projects/app';
      watcher.subscribe(prefix, vi.fn());

      watcher.releaseUnder(prefix);

      expect(mockCloseFns.get(prefix)).toHaveBeenCalledTimes(1);
    });

    it('closes a watcher nested under the prefix', () => {
      const prefix = '/projects/app';
      const nestedPath = '/projects/app/.kangentic/worktrees/feat-x';
      watcher.subscribe(nestedPath, vi.fn());

      watcher.releaseUnder(prefix);

      expect(mockCloseFns.get(nestedPath)).toHaveBeenCalledTimes(1);
    });

    it('does NOT close a sibling that shares a string prefix but is a different directory', () => {
      // '/projects/app2' starts with the string '/projects/app' but is a sibling,
      // not a child. replacePathPrefix uses path.relative which returns '..'
      // for siblings, so the match must be null.
      const prefix = '/projects/app';
      const siblingPath = '/projects/app2';
      watcher.subscribe(siblingPath, vi.fn());

      watcher.releaseUnder(prefix);

      expect(mockCloseFns.get(siblingPath)).not.toHaveBeenCalled();
    });

    it('does NOT close an unrelated path', () => {
      const prefix = '/projects/app';
      const unrelatedPath = '/somewhere/else';
      watcher.subscribe(unrelatedPath, vi.fn());

      watcher.releaseUnder(prefix);

      expect(mockCloseFns.get(unrelatedPath)).not.toHaveBeenCalled();
    });

    it('closes inside-prefix watchers and leaves outside-prefix ones alive', () => {
      const prefix = '/projects/app';
      const insidePath = '/projects/app/.kangentic/worktrees/feat-a';
      const outsidePath = '/other/project';
      const siblingPath = '/projects/app-fork';

      watcher.subscribe(insidePath, vi.fn());
      watcher.subscribe(outsidePath, vi.fn());
      watcher.subscribe(siblingPath, vi.fn());

      watcher.releaseUnder(prefix);

      expect(mockCloseFns.get(insidePath)).toHaveBeenCalledTimes(1);
      expect(mockCloseFns.get(outsidePath)).not.toHaveBeenCalled();
      expect(mockCloseFns.get(siblingPath)).not.toHaveBeenCalled();
    });
  });

  // ── watchGitMetadata ─────────────────────────────────────────────────────
  //
  // These tests cover the new async git-metadata watch path added on this branch.
  // The production code calls gitAt(worktreePath).raw(['rev-parse',
  // '--absolute-git-dir']) to find the git directory, then watches:
  //   - <gitDir>  (non-recursive) for GIT_META_FILES entries (index, HEAD, ...)
  //   - <gitDir>/logs  (non-recursive) for HEAD changes
  //
  // Both watchers are pushed to entry.watchers[]; unsubscribe() must close all
  // of them, not just the first.

  describe('watchGitMetadata', () => {
    const worktreePath = '/mock/project';
    const fakeGitDir = '/mock/project/.git';
    // Use path.join to match whatever separator the production code uses when
    // computing logsDir = path.join(gitDir, 'logs') -- on Windows this is a
    // backslash path, on POSIX a forward-slash path.
    const fakeLogsDir = path.join(fakeGitDir, 'logs');

    /**
     * Subscribe and flush the Promise microtask queue so the async
     * watchGitMetadata path (which awaits git.raw) runs to completion.
     */
    async function subscribeAndFlush(callback: () => void): Promise<void> {
      watcher.subscribe(worktreePath, callback);
      // Allow the git.raw promise and its .then() to complete.
      await Promise.resolve();
      await Promise.resolve();
    }

    it('fires the debounced callback when a GIT_META_FILES entry in gitDir changes', async () => {
      mockGitRaw.mockResolvedValueOnce(`${fakeGitDir}\n`);
      const callback = vi.fn();

      await subscribeAndFlush(callback);

      // Simulate the gitDir watcher firing for 'index' (a GIT_META_FILES member).
      const gitDirCallback = watchCallbacksByPath.get(fakeGitDir);
      expect(gitDirCallback).toBeDefined();
      gitDirCallback!('change', 'index');
      vi.advanceTimersByTime(500);

      expect(callback).toHaveBeenCalledTimes(1);
    });

    it('fires the debounced callback when logs/HEAD changes', async () => {
      mockGitRaw.mockResolvedValueOnce(`${fakeGitDir}\n`);
      const callback = vi.fn();

      await subscribeAndFlush(callback);

      // Simulate the logsDir watcher firing for 'HEAD'.
      const logsDirCallback = watchCallbacksByPath.get(fakeLogsDir);
      expect(logsDirCallback).toBeDefined();
      logsDirCallback!('change', 'HEAD');
      vi.advanceTimersByTime(500);

      expect(callback).toHaveBeenCalledTimes(1);
    });

    it('does NOT fire callback when gitDir watcher sees a non-GIT_META_FILES filename', async () => {
      mockGitRaw.mockResolvedValueOnce(`${fakeGitDir}\n`);
      const callback = vi.fn();

      await subscribeAndFlush(callback);

      // 'objects' is not in GIT_META_FILES, so its change must be ignored.
      const gitDirCallback = watchCallbacksByPath.get(fakeGitDir);
      gitDirCallback!('change', 'objects');
      vi.advanceTimersByTime(500);

      expect(callback).not.toHaveBeenCalled();
    });

    it('does NOT fire callback for logs/HEAD watcher when filename is not HEAD', async () => {
      mockGitRaw.mockResolvedValueOnce(`${fakeGitDir}\n`);
      const callback = vi.fn();

      await subscribeAndFlush(callback);

      const logsDirCallback = watchCallbacksByPath.get(fakeLogsDir);
      logsDirCallback!('change', 'refs');  // not 'HEAD'
      vi.advanceTimersByTime(500);

      expect(callback).not.toHaveBeenCalled();
    });

    it('skips the logsDir watch when logs/ directory does not exist', async () => {
      mockGitRaw.mockResolvedValueOnce(`${fakeGitDir}\n`);
      mockExistsSyncResult = false;  // logs/ is absent
      const callback = vi.fn();

      await subscribeAndFlush(callback);

      // Only the gitDir watch was registered, not logsDir.
      expect(watchCallbacksByPath.has(fakeLogsDir)).toBe(false);
    });

    it('still works if rev-parse rejects (best-effort: working-tree watch remains)', async () => {
      // Default beforeEach already sets mockGitRaw to reject.
      const callback = vi.fn();

      await subscribeAndFlush(callback);

      // The working-tree watcher (registered synchronously before the async git call)
      // must still be present and functional.
      const workingTreeCallback = watchCallbacksByPath.get(worktreePath);
      expect(workingTreeCallback).toBeDefined();
      workingTreeCallback!('change', 'src/file.ts');
      vi.advanceTimersByTime(500);

      expect(callback).toHaveBeenCalledTimes(1);
    });

    // ── unsubscribe closes ALL watchers (working-tree + gitDir + logsDir) ──

    it('unsubscribe closes ALL watchers in entry.watchers[] including metadata watchers', async () => {
      mockGitRaw.mockResolvedValueOnce(`${fakeGitDir}\n`);
      const callback = vi.fn();

      await subscribeAndFlush(callback);

      // Three watch handles should exist: working-tree, gitDir, logsDir.
      expect(mockCloseFns.has(worktreePath)).toBe(true);
      expect(mockCloseFns.has(fakeGitDir)).toBe(true);
      expect(mockCloseFns.has(fakeLogsDir)).toBe(true);

      watcher.unsubscribe(worktreePath);

      // ALL three close() fns must have been called once.
      expect(mockCloseFns.get(worktreePath)).toHaveBeenCalledTimes(1);
      expect(mockCloseFns.get(fakeGitDir)).toHaveBeenCalledTimes(1);
      expect(mockCloseFns.get(fakeLogsDir)).toHaveBeenCalledTimes(1);
    });

    it('unsubscribe with only working-tree watch (no gitDir) closes just that watcher', async () => {
      // Default: mockGitRaw rejects, so only the working-tree watcher was registered.
      const callback = vi.fn();

      await subscribeAndFlush(callback);

      expect(mockCloseFns.has(worktreePath)).toBe(true);
      expect(mockCloseFns.has(fakeGitDir)).toBe(false);

      watcher.unsubscribe(worktreePath);

      expect(mockCloseFns.get(worktreePath)).toHaveBeenCalledTimes(1);
    });

    it('rev-parse is called with the correct worktreePath', async () => {
      mockGitRaw.mockResolvedValueOnce(`${fakeGitDir}\n`);
      const { gitAt } = await import('../../src/main/git/git-client');

      await subscribeAndFlush(vi.fn());

      expect(gitAt).toHaveBeenCalledWith(worktreePath);
      expect(mockGitRaw).toHaveBeenCalledWith(['rev-parse', '--absolute-git-dir']);
    });
  });

  // ── Debounce max wait ────────────────────────────────────────────────────
  //
  // The debounce is trailing with no natural ceiling, so a stream arriving
  // faster than DEBOUNCE_MS re-arms it forever and subscribers hear nothing.
  // A dev server or test run inside the worktree clears that bar easily.

  describe('debounce max wait', () => {
    it('still fires under a continuous stream faster than the debounce', () => {
      const callback = vi.fn();
      watcher.subscribe('/project', callback);

      // An event every 400ms never lets the 500ms trailing timer expire.
      // Without the 2000ms cap this loop produces ZERO callbacks.
      for (let tick = 0; tick < 6; tick++) {
        watchCallback!('change', 'src/file.ts');
        vi.advanceTimersByTime(400);
      }

      expect(callback).toHaveBeenCalledTimes(1);
    });

    it('does not fire early: a normal burst still coalesces on the trailing edge', () => {
      const callback = vi.fn();
      watcher.subscribe('/project', callback);

      watchCallback!('change', 'src/file.ts');
      vi.advanceTimersByTime(100);
      watchCallback!('change', 'src/other.ts');

      // Still inside the debounce window, and nowhere near the cap.
      vi.advanceTimersByTime(400);
      expect(callback).not.toHaveBeenCalled();

      vi.advanceTimersByTime(100);
      expect(callback).toHaveBeenCalledTimes(1);
    });

    it('opens a fresh run after a capped dispatch', () => {
      const callback = vi.fn();
      watcher.subscribe('/project', callback);

      for (let tick = 0; tick < 6; tick++) {
        watchCallback!('change', 'src/file.ts');
        vi.advanceTimersByTime(400);
      }
      expect(callback).toHaveBeenCalledTimes(1);

      // A later quiet change is debounced normally, not dispatched instantly.
      watchCallback!('change', 'src/file.ts');
      expect(callback).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(500);
      expect(callback).toHaveBeenCalledTimes(2);
    });
  });

  // ── watch error ──────────────────────────────────────────────────────────
  //
  // Sentry DESKTOP-58: Node's FSWatcher closes its own handle on a libuv error
  // status, then emits 'error'. With no listener the emit throws in main, and
  // the dead handle stayed in the entry, so every later subscriber joined a
  // watch that never fired again and the Changes panel stopped updating.

  describe('watch error', () => {
    const worktreePath = '/mock/project';
    const fakeGitDir = '/mock/project/.git';
    const fakeLogsDir = path.join(fakeGitDir, 'logs');

    const WATCH_KINDS = [
      { kind: 'tree', watchPath: worktreePath, filename: 'src/file.ts' },
      { kind: 'git_meta', watchPath: fakeGitDir, filename: 'index' },
      { kind: 'git_logs', watchPath: fakeLogsDir, filename: 'HEAD' },
    ];

    /** The error Node's FSWatcher emits for a ReadDirectoryChangesW failure libuv cannot map. */
    function unknownWatchError(): Error {
      return Object.assign(new Error('UNKNOWN: unknown error, watch'), { code: 'UNKNOWN', errno: -4094, syscall: 'watch' });
    }

    async function subscribeWithGitDir(callback: () => void): Promise<void> {
      mockGitRaw.mockResolvedValue(`${fakeGitDir}\n`);
      watcher.subscribe(worktreePath, callback);
      await Promise.resolve();
      await Promise.resolve();
    }

    it.each(WATCH_KINDS)('a $kind watch error does not throw, closes that watch, and the re-armed watch dispatches', async ({ kind, watchPath, filename }) => {
      const callback = vi.fn();
      await subscribeWithGitDir(callback);
      const failedHandle = watchHandlesByPath.get(watchPath)!;
      const watchError = unknownWatchError();

      expect(() => failedHandle.emit('error', watchError)).not.toThrow();
      expect(failedHandle.close).toHaveBeenCalledTimes(1);
      expect(watchHandleCountByPath.get(watchPath)).toBe(1);

      vi.advanceTimersByTime(REARM_DELAYS_MS[0]);
      expect(watchHandleCountByPath.get(watchPath)).toBe(2);
      expect(reportMock).toHaveBeenCalledTimes(1);
      expect(reportMock).toHaveBeenCalledWith(watchError, { tags: { watch: kind, rearm: 'held' } });

      // One catch-up dispatch, so subscribers re-read what changed while the watch was down.
      vi.advanceTimersByTime(500);
      expect(callback).toHaveBeenCalledTimes(1);

      // A later change on the re-armed handle still dispatches.
      watchCallbacksByPath.get(watchPath)!('change', filename);
      vi.advanceTimersByTime(500);
      expect(callback).toHaveBeenCalledTimes(2);

      // The dead handle left the entry: teardown closes the live one, not the dead one again.
      watcher.unsubscribe(worktreePath);
      expect(failedHandle.close).toHaveBeenCalledTimes(1);
      expect(watchHandlesByPath.get(watchPath)!.close).toHaveBeenCalledTimes(1);
    });

    it('does not re-arm a path released while its re-arm is pending', async () => {
      const callback = vi.fn();
      await subscribeWithGitDir(callback);

      watchHandlesByPath.get(worktreePath)!.emit('error', unknownWatchError());
      // The worktree-removing listener releases the path before the delete.
      watcher.releaseUnder(worktreePath);
      vi.advanceTimersByTime(REARM_DELAYS_MS.reduce((total, delay) => total + delay, 0) + FALLBACK_POLL_MS * 3);

      expect(watchHandleCountByPath.get(worktreePath)).toBe(1);
      expect(callback).not.toHaveBeenCalled();
      expect(reportMock).not.toHaveBeenCalled();
    });

    it('falls back to a poll when the re-arm keeps failing, and stops it once the watch arms', () => {
      const callback = vi.fn();
      watcher.subscribe('/project', callback);
      const watchError = unknownWatchError();

      watchHandlesByPath.get('/project')!.emit('error', watchError);
      failingWatchPaths.set('/project', 'EMFILE');
      for (const delay of REARM_DELAYS_MS) vi.advanceTimersByTime(delay);

      expect(reportMock).toHaveBeenCalledTimes(1);
      expect(reportMock).toHaveBeenCalledWith(watchError, { tags: { watch: 'tree', rearm: 'polling' } });
      expect(callback).not.toHaveBeenCalled();

      // A poll tick dispatches even though the watch still cannot arm.
      vi.advanceTimersByTime(FALLBACK_POLL_MS + 500);
      expect(callback).toHaveBeenCalledTimes(1);

      // The next tick arms the watch again, and the poll stops.
      failingWatchPaths.delete('/project');
      vi.advanceTimersByTime(FALLBACK_POLL_MS + 500);
      expect(callback).toHaveBeenCalledTimes(2);
      expect(watchHandleCountByPath.get('/project')).toBe(2);

      vi.advanceTimersByTime(FALLBACK_POLL_MS * 3);
      expect(callback).toHaveBeenCalledTimes(2);

      // The watch the poll armed dispatches on its own.
      watchCallbacksByPath.get('/project')!('change', 'src/file.ts');
      vi.advanceTimersByTime(500);
      expect(callback).toHaveBeenCalledTimes(3);
    });

    it('moves a watch that keeps failing after each re-arm to the poll instead of re-arming it forever', () => {
      const callback = vi.fn();
      watcher.subscribe('/project', callback);

      for (const delay of REARM_DELAYS_MS) {
        watchHandlesByPath.get('/project')!.emit('error', unknownWatchError());
        vi.advanceTimersByTime(delay);
      }
      expect(watchHandleCountByPath.get('/project')).toBe(REARM_DELAYS_MS.length + 1);

      // Out of re-arms: the next error is left to the poll, which tries once per tick.
      watchHandlesByPath.get('/project')!.emit('error', unknownWatchError());
      vi.advanceTimersByTime(FALLBACK_POLL_MS - 1);
      expect(watchHandleCountByPath.get('/project')).toBe(REARM_DELAYS_MS.length + 1);
      expect(reportMock).toHaveBeenLastCalledWith(expect.anything(), { tags: { watch: 'tree', rearm: 'polling' } });

      vi.advanceTimersByTime(1);
      expect(watchHandleCountByPath.get('/project')).toBe(REARM_DELAYS_MS.length + 2);
    });

    it('stops the poll when the last subscriber leaves', () => {
      const callback = vi.fn();
      const unsubscribe = watcher.subscribe('/project', callback);

      watchHandlesByPath.get('/project')!.emit('error', unknownWatchError());
      failingWatchPaths.set('/project', 'EMFILE');
      for (const delay of REARM_DELAYS_MS) vi.advanceTimersByTime(delay);

      unsubscribe();
      failingWatchPaths.delete('/project');
      vi.advanceTimersByTime(FALLBACK_POLL_MS * 3);

      expect(callback).not.toHaveBeenCalled();
      expect(watchHandleCountByPath.get('/project')).toBe(1);
    });

    it('ignores an error from a handle whose path was released and subscribed again, even with its re-arm budget spent', async () => {
      const oldCallback = vi.fn();
      await subscribeWithGitDir(oldCallback);

      // Spend the tree's whole budget on the first entry, so an error that slipped past the
      // release guard would report 'polling' and start a poll instead of quietly re-arming.
      for (const delay of REARM_DELAYS_MS) {
        watchHandlesByPath.get(worktreePath)!.emit('error', unknownWatchError());
        vi.advanceTimersByTime(delay);
      }
      const oldTreeHandle = watchHandlesByPath.get(worktreePath)!;
      reportMock.mockClear();
      oldCallback.mockClear();

      watcher.unsubscribe(worktreePath);
      const newCallback = vi.fn();
      // The git dir is cached, so this arms all three watches synchronously on a new entry.
      watcher.subscribe(worktreePath, newCallback);
      const treeHandleCountAfterResubscribe = watchHandleCountByPath.get(worktreePath);
      const newTreeHandle = watchHandlesByPath.get(worktreePath)!;
      expect(newTreeHandle).not.toBe(oldTreeHandle);

      expect(() => oldTreeHandle.emit('error', unknownWatchError())).not.toThrow();
      vi.advanceTimersByTime(REARM_DELAYS_MS.reduce((total, delay) => total + delay, 0) + FALLBACK_POLL_MS * 3);

      expect(watchHandleCountByPath.get(worktreePath)).toBe(treeHandleCountAfterResubscribe);
      expect(reportMock).not.toHaveBeenCalled();
      expect(newCallback).not.toHaveBeenCalled();
      expect(oldCallback).not.toHaveBeenCalled();
      // The new entry's own watch was never touched and still dispatches.
      expect(newTreeHandle.close).not.toHaveBeenCalled();
      watchCallbacksByPath.get(worktreePath)!('change', 'src/file.ts');
      vi.advanceTimersByTime(500);
      expect(newCallback).toHaveBeenCalledTimes(1);
    });

    it('keeps the poll running while one of two failed kinds is still down, and stops it once both arm', async () => {
      const callback = vi.fn();
      await subscribeWithGitDir(callback);

      watchHandlesByPath.get(worktreePath)!.emit('error', unknownWatchError());
      watchHandlesByPath.get(fakeGitDir)!.emit('error', unknownWatchError());
      failingWatchPaths.set(worktreePath, 'EMFILE');
      failingWatchPaths.set(fakeGitDir, 'EMFILE');
      for (const delay of REARM_DELAYS_MS) vi.advanceTimersByTime(delay);
      expect(reportMock).toHaveBeenCalledTimes(2);
      expect(reportMock).toHaveBeenCalledWith(expect.anything(), { tags: { watch: 'tree', rearm: 'polling' } });
      expect(reportMock).toHaveBeenCalledWith(expect.anything(), { tags: { watch: 'git_meta', rearm: 'polling' } });
      expect(callback).not.toHaveBeenCalled();

      // Tree arms on this tick; git_meta is still down, so the poll must keep going.
      failingWatchPaths.delete(worktreePath);
      vi.advanceTimersByTime(FALLBACK_POLL_MS + 500);
      expect(watchHandleCountByPath.get(worktreePath)).toBe(2);
      expect(watchHandleCountByPath.get(fakeGitDir)).toBe(1);
      expect(callback).toHaveBeenCalledTimes(1);

      // Next tick still fires subscribers and retries git_meta, which still cannot open.
      vi.advanceTimersByTime(FALLBACK_POLL_MS);
      expect(callback).toHaveBeenCalledTimes(2);
      expect(watchHandleCountByPath.get(fakeGitDir)).toBe(1);

      // git_meta opens on the next tick, which is the last one.
      failingWatchPaths.delete(fakeGitDir);
      vi.advanceTimersByTime(FALLBACK_POLL_MS);
      expect(callback).toHaveBeenCalledTimes(3);
      expect(watchHandleCountByPath.get(fakeGitDir)).toBe(2);

      vi.advanceTimersByTime(FALLBACK_POLL_MS * 4);
      expect(callback).toHaveBeenCalledTimes(3);
    });

    it('spends the re-arm budget per watch kind, not across kinds', async () => {
      const callback = vi.fn();
      await subscribeWithGitDir(callback);

      // Tree spends two of its three delays.
      watchHandlesByPath.get(worktreePath)!.emit('error', unknownWatchError());
      vi.advanceTimersByTime(REARM_DELAYS_MS[0]);
      watchHandlesByPath.get(worktreePath)!.emit('error', unknownWatchError());
      vi.advanceTimersByTime(REARM_DELAYS_MS[1]);
      expect(watchHandleCountByPath.get(worktreePath)).toBe(3);

      // git_meta still has its whole budget, so its first failure waits the first delay.
      watchHandlesByPath.get(fakeGitDir)!.emit('error', unknownWatchError());
      vi.advanceTimersByTime(REARM_DELAYS_MS[0] - 1);
      expect(watchHandleCountByPath.get(fakeGitDir)).toBe(1);
      vi.advanceTimersByTime(1);
      expect(watchHandleCountByPath.get(fakeGitDir)).toBe(2);

      // Tree's third failure waits the third delay.
      watchHandlesByPath.get(worktreePath)!.emit('error', unknownWatchError());
      vi.advanceTimersByTime(REARM_DELAYS_MS[2] - 1);
      expect(watchHandleCountByPath.get(worktreePath)).toBe(3);
      vi.advanceTimersByTime(1);
      expect(watchHandleCountByPath.get(worktreePath)).toBe(4);
    });

    describe('budget reset', () => {
      /** Fails the tree through its whole budget, then once more, and lets the poll arm it. */
      function spendBudgetAndArmThroughPoll(): void {
        watcher.subscribe('/project', vi.fn());
        for (const delay of REARM_DELAYS_MS) {
          watchHandlesByPath.get('/project')!.emit('error', unknownWatchError());
          vi.advanceTimersByTime(delay);
        }
        watchHandlesByPath.get('/project')!.emit('error', unknownWatchError());
        vi.advanceTimersByTime(FALLBACK_POLL_MS);
        expect(watchHandleCountByPath.get('/project')).toBe(REARM_DELAYS_MS.length + 2);
        reportMock.mockClear();
      }

      it('re-arms again after a watch stayed up for REARM_BUDGET_RESET_MS, instead of leaving it to the poll', () => {
        spendBudgetAndArmThroughPoll();
        const handleCount = watchHandleCountByPath.get('/project')!;

        vi.advanceTimersByTime(REARM_BUDGET_RESET_MS);
        watchHandlesByPath.get('/project')!.emit('error', unknownWatchError());

        vi.advanceTimersByTime(REARM_DELAYS_MS[0] - 1);
        expect(watchHandleCountByPath.get('/project')).toBe(handleCount);
        vi.advanceTimersByTime(1);
        expect(watchHandleCountByPath.get('/project')).toBe(handleCount + 1);
        expect(reportMock).toHaveBeenCalledWith(expect.anything(), { tags: { watch: 'tree', rearm: 'held' } });
      });

      it('leaves a watch that fails again inside REARM_BUDGET_RESET_MS to the poll', () => {
        spendBudgetAndArmThroughPoll();
        const handleCount = watchHandleCountByPath.get('/project')!;

        vi.advanceTimersByTime(REARM_BUDGET_RESET_MS - 1);
        watchHandlesByPath.get('/project')!.emit('error', unknownWatchError());

        // Past every re-arm delay, short of the poll's first tick.
        vi.advanceTimersByTime(FALLBACK_POLL_MS - 1);
        expect(watchHandleCountByPath.get('/project')).toBe(handleCount);
        expect(reportMock).toHaveBeenCalledWith(expect.anything(), { tags: { watch: 'tree', rearm: 'polling' } });

        vi.advanceTimersByTime(1);
        expect(watchHandleCountByPath.get('/project')).toBe(handleCount + 1);
      });
    });
  });

  // ── first arm failure ────────────────────────────────────────────────────
  //
  // Sentry DESKTOP-68: the tree watch threw EISDIR on its first arm, which is
  // libuv's mapping of ERROR_INVALID_FUNCTION, ReadDirectoryChangesW's answer for
  // a file system that has no change notifications (a WSL distro or a network
  // share). It was reported and nothing else happened, so the Changes panel
  // never updated on its own for that checkout.

  describe('first arm failure', () => {
    const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;

    function setPlatform(platform: NodeJS.Platform): void {
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
    }

    afterEach(() => {
      Object.defineProperty(process, 'platform', originalPlatform);
    });

    async function treeWatchAttempts(watchPath: string): Promise<number> {
      const fs = (await import('node:fs')).default;
      return vi.mocked(fs.watch).mock.calls.filter(([calledPath]) => calledPath === watchPath).length;
    }

    it('polls a tree Windows cannot watch (EISDIR), reports nothing, and stops once the watch arms', () => {
      setPlatform('win32');
      failingWatchPaths.set('/project', 'EISDIR');
      const callback = vi.fn();
      watcher.subscribe('/project', callback);

      expect(reportMock).not.toHaveBeenCalled();
      expect(callback).not.toHaveBeenCalled();

      // The poll keeps the panel live while the watch still cannot arm.
      vi.advanceTimersByTime(FALLBACK_POLL_MS + 500);
      expect(callback).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(FALLBACK_POLL_MS);
      expect(callback).toHaveBeenCalledTimes(2);
      expect(reportMock).not.toHaveBeenCalled();

      // A tick that finds the watch can arm hands the panel back to it, and the poll stops.
      failingWatchPaths.delete('/project');
      vi.advanceTimersByTime(FALLBACK_POLL_MS + 500);
      expect(watchHandleCountByPath.get('/project')).toBe(1);
      const firesWhenArmed = callback.mock.calls.length;
      vi.advanceTimersByTime(FALLBACK_POLL_MS * 3);
      expect(callback).toHaveBeenCalledTimes(firesWhenArmed);
      watchCallbacksByPath.get('/project')!('change', 'src/file.ts');
      vi.advanceTimersByTime(500);
      expect(callback).toHaveBeenCalledTimes(firesWhenArmed + 1);
    });

    it('leaves a folder that is not there alone (ENOENT): no report and no poll', async () => {
      failingWatchPaths.set('/project', 'ENOENT');
      const callback = vi.fn();
      watcher.subscribe('/project', callback);

      vi.advanceTimersByTime(FALLBACK_POLL_MS * 3 + 500);

      expect(callback).not.toHaveBeenCalled();
      expect(reportMock).not.toHaveBeenCalled();
      expect(await treeWatchAttempts('/project')).toBe(1);
    });

    it('polls a tree the OS has no watches left for (ENOSPC) without reporting it', () => {
      setPlatform('linux');
      failingWatchPaths.set('/project', 'ENOSPC');
      const callback = vi.fn();
      watcher.subscribe('/project', callback);

      vi.advanceTimersByTime(FALLBACK_POLL_MS + 500);

      expect(callback).toHaveBeenCalledTimes(1);
      expect(reportMock).not.toHaveBeenCalled();
    });

    it('reports an EISDIR watch off Windows, where it is unknown, and still polls', () => {
      setPlatform('linux');
      failingWatchPaths.set('/project', 'EISDIR');
      const callback = vi.fn();
      watcher.subscribe('/project', callback);

      expect(reportMock).toHaveBeenCalledTimes(1);
      expect(reportMock).toHaveBeenCalledWith(expect.objectContaining({ code: 'EISDIR' }), { tags: { stage: 'diff_watch' }, level: 'warning' });

      vi.advanceTimersByTime(FALLBACK_POLL_MS + 500);
      expect(callback).toHaveBeenCalledTimes(1);
    });

    it('polls a tree whose own root may not be read, and reports it as a warning', () => {
      setPlatform('linux');
      failingWatchPaths.set('/project', 'EACCES');
      const callback = vi.fn();
      watcher.subscribe('/project', callback);

      expect(reportMock).toHaveBeenCalledTimes(1);
      expect(reportMock).toHaveBeenCalledWith(expect.objectContaining({ code: 'EACCES' }), { tags: { stage: 'diff_watch' }, level: 'warning' });
      vi.advanceTimersByTime(FALLBACK_POLL_MS + 500);
      expect(callback).toHaveBeenCalledTimes(1);
    });

    // Asking about every entry made Linux's first walk 78% longer, and the other two platforms
    // open no folder of their own, so the check costs a healthy tree nothing.
    it.each<[NodeJS.Platform, number]>([['linux', 1], ['win32', 0], ['darwin', 0]])(
      'on %s asks whether an entry may be read only once the watch is up',
      async (platform, asksWhenUp) => {
        setPlatform(platform);
        const fs = (await import('node:fs')).default;
        vi.mocked(fs.watch).mockImplementationOnce(((_path: string, options: { ignore: (filename: string) => boolean }) => {
          options.ignore('src/file.ts');
          expect(accessSyncMock).not.toHaveBeenCalled();
          return Object.assign(new EventEmitter(), { close: vi.fn() });
        }) as unknown as typeof fs.watch);
        watcher.subscribe('/project', vi.fn());

        const options = vi.mocked(fs.watch).mock.calls[0][1] as unknown as { ignore: (filename: string) => boolean };
        expect(options.ignore('src/late')).toBe(false);
        expect(accessSyncMock).toHaveBeenCalledTimes(asksWhenUp);
      },
    );

    it('polls a git metadata watch Windows cannot arm, so a commit still refreshes the panel', async () => {
      setPlatform('win32');
      const gitDir = '/mock/share/.git';
      failingWatchPaths.set(gitDir, 'EISDIR');
      mockGitRaw.mockResolvedValue(`${gitDir}\n`);
      const callback = vi.fn();
      watcher.subscribe('/mock/share', callback);
      await Promise.resolve();
      await Promise.resolve();

      expect(await treeWatchAttempts(gitDir)).toBe(1);
      expect(reportMock).not.toHaveBeenCalled();

      vi.advanceTimersByTime(FALLBACK_POLL_MS + 500);
      expect(callback).toHaveBeenCalledTimes(1);
    });

    it('polls a git logs watch Windows cannot arm, so a commit still refreshes the panel', async () => {
      setPlatform('win32');
      const gitDir = '/mock/share/.git';
      const logsDir = path.join(gitDir, 'logs');
      failingWatchPaths.set(logsDir, 'EISDIR');
      mockGitRaw.mockResolvedValue(`${gitDir}\n`);
      const callback = vi.fn();
      watcher.subscribe('/mock/share', callback);
      await Promise.resolve();
      await Promise.resolve();

      expect(await treeWatchAttempts(logsDir)).toBe(1);
      expect(watchHandleCountByPath.get(gitDir)).toBe(1);
      expect(reportMock).not.toHaveBeenCalled();
      expect(callback).not.toHaveBeenCalled();

      vi.advanceTimersByTime(FALLBACK_POLL_MS + 500);
      expect(callback).toHaveBeenCalledTimes(1);
    });

    it('runs one poll for a tree and a git metadata watch that both fail, until both arm', async () => {
      setPlatform('win32');
      const gitDir = '/mock/share/.git';
      failingWatchPaths.set('/mock/share', 'EISDIR');
      failingWatchPaths.set(gitDir, 'EISDIR');
      mockGitRaw.mockResolvedValue(`${gitDir}\n`);
      const callback = vi.fn();
      watcher.subscribe('/mock/share', callback);
      await Promise.resolve();
      await Promise.resolve();
      expect(reportMock).not.toHaveBeenCalled();

      // One cadence: a second poll for the second watch would fire twice a tick.
      vi.advanceTimersByTime(FALLBACK_POLL_MS + 500);
      expect(callback).toHaveBeenCalledTimes(1);
      vi.advanceTimersByTime(FALLBACK_POLL_MS);
      expect(callback).toHaveBeenCalledTimes(2);

      // The tree arms, the metadata watch still cannot: the poll keeps going.
      failingWatchPaths.delete('/mock/share');
      vi.advanceTimersByTime(FALLBACK_POLL_MS);
      expect(watchHandleCountByPath.get('/mock/share')).toBe(1);
      expect(callback).toHaveBeenCalledTimes(3);
      vi.advanceTimersByTime(FALLBACK_POLL_MS);
      expect(callback).toHaveBeenCalledTimes(4);

      // The metadata watch arms too: the poll stops after that tick.
      failingWatchPaths.delete(gitDir);
      vi.advanceTimersByTime(FALLBACK_POLL_MS);
      expect(watchHandleCountByPath.get(gitDir)).toBe(1);
      expect(callback).toHaveBeenCalledTimes(5);
      vi.advanceTimersByTime(FALLBACK_POLL_MS * 3);
      expect(callback).toHaveBeenCalledTimes(5);
    });

    it('leaves a git folder that is not there alone (ENOENT): no report and no poll', async () => {
      const gitDir = '/mock/share/.git';
      failingWatchPaths.set(gitDir, 'ENOENT');
      mockGitRaw.mockResolvedValue(`${gitDir}\n`);
      const callback = vi.fn();
      watcher.subscribe('/mock/share', callback);
      await Promise.resolve();
      await Promise.resolve();

      vi.advanceTimersByTime(FALLBACK_POLL_MS * 3 + 500);

      expect(await treeWatchAttempts(gitDir)).toBe(1);
      expect(callback).not.toHaveBeenCalled();
      expect(reportMock).not.toHaveBeenCalled();
    });
  });

  // ── git dir cache ────────────────────────────────────────────────────────

  describe('git dir cache', () => {
    const worktreePath = '/mock/cached';
    const fakeGitDir = '/mock/cached/.git';

    async function subscribeAndFlush(): Promise<() => void> {
      const unsubscribe = watcher.subscribe(worktreePath, vi.fn());
      await Promise.resolve();
      await Promise.resolve();
      return unsubscribe;
    }

    it('resolves the git dir once across subscribe/unsubscribe cycles', async () => {
      mockGitRaw.mockResolvedValue(`${fakeGitDir}\n`);

      const unsubscribe = await subscribeAndFlush();
      expect(mockGitRaw).toHaveBeenCalledTimes(1);

      // Clicking away from a task and back tears the subscription down and
      // rebuilds it. That must not spawn a second git process.
      unsubscribe();
      await subscribeAndFlush();

      expect(mockGitRaw).toHaveBeenCalledTimes(1);
      // The metadata watches are still armed off the cached value.
      expect(watchCallbacksByPath.has(fakeGitDir)).toBe(true);
    });

    it('drops the cached git dir when the path is released', async () => {
      mockGitRaw.mockResolvedValue(`${fakeGitDir}\n`);

      await subscribeAndFlush();
      expect(mockGitRaw).toHaveBeenCalledTimes(1);

      // releaseUnder means the worktree is being deleted or moved, so the
      // resolved git dir is no longer trustworthy.
      watcher.releaseUnder(worktreePath);

      await subscribeAndFlush();
      expect(mockGitRaw).toHaveBeenCalledTimes(2);
    });
  });
});
