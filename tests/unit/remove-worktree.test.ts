/**
 * Unit tests for WorktreeManager.removeWorktree.
 *
 * Covers the four internal branches:
 *   1. Non-existent path: short-circuit, returns true immediately
 *   2. git worktree remove success: returns true
 *   3. git worktree remove fails, fs.promises.rm fallback success: returns true
 *   4. Both git and fs.rm fail: returns false (best-effort prune still attempted)
 *
 * Also verifies that node_modules junction cleanup happens before any recursive
 * operation (prevents accidental deletion of main repo node_modules on Windows).
 */

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ---------------------------------------------------------------------------
// Hoisted mocks
// ---------------------------------------------------------------------------

const {
  mockExistsSync,
  mockFsRm,
  mockRemoveNodeModulesPath,
  mockRemoveWithRetry,
  mockReapProcessesForWorktree,
  mockDescribeWorktreeHolders,
  mockSpawn,
  recordedSpawnCalls,
  spawnOverrides,
} = vi.hoisted(() => {
  // Controllable spawn mock for the new runGitWithTimeout helper. Per-test
  // tweaks live in spawnOverrides - a list of predicates + behaviors that
  // decide how each call resolves. Default: close(code=0).
  type SpawnBehavior = {
    exitCode?: number;
    signal?: NodeJS.Signals | null;
    stderr?: string;
    stdout?: string;
    error?: Error;
  };
  const recordedSpawnCalls: Array<{ command: string; args: readonly string[]; cwd: string }> = [];
  const spawnOverrides: Array<{
    match: (args: readonly string[]) => boolean;
    behavior: SpawnBehavior;
  }> = [];

  return {
    mockExistsSync: vi.fn((): boolean => false),
    mockFsRm: vi.fn(async () => {}),
    mockRemoveNodeModulesPath: vi.fn(),
    mockRemoveWithRetry: vi.fn(async (_target: string, _opts?: unknown): Promise<void> => {}),
    mockReapProcessesForWorktree: vi.fn(async (): Promise<Array<{ pid: number }>> => []),
    // Gated with the reap on NODE_ENV !== 'test', so only the lazy-reap
    // describe (which forces a production env) actually reaches it.
    mockDescribeWorktreeHolders: vi.fn(
      async (): Promise<Array<{ pid: number; image: string; commandLine: string }>> => [],
    ),
    mockSpawn: vi.fn((command: string, args: readonly string[], options: { cwd: string }) => {
      recordedSpawnCalls.push({ command, args, cwd: options.cwd });
      const override = spawnOverrides.find((entry) => entry.match(args));
      const behavior = override?.behavior ?? { exitCode: 0 };

      // Minimal ChildProcess surface: EventEmitter for stdout/stderr/close/error
      const EventEmitter = require('node:events').EventEmitter;
      const child: {
        stdout: typeof EventEmitter.prototype;
        stderr: typeof EventEmitter.prototype;
        on: (event: string, handler: (...args: unknown[]) => void) => void;
        emit: (event: string, ...args: unknown[]) => boolean;
        kill: (signal?: string) => void;
      } = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: vi.fn(),
      });

      // queueMicrotask (not setImmediate) so the mock still works when
      // vi.useFakeTimers() is active anywhere up the stack - fake timers
      // don't affect microtasks. Also settles async so runGitWithTimeout
      // can attach its listeners first.
      queueMicrotask(() => {
        if (behavior.error) {
          child.emit('error', behavior.error);
          return;
        }
        if (behavior.stdout) child.stdout.emit('data', Buffer.from(behavior.stdout, 'utf8'));
        if (behavior.stderr) child.stderr.emit('data', Buffer.from(behavior.stderr, 'utf8'));
        child.emit('close', behavior.exitCode ?? 0, behavior.signal ?? null);
      });

      return child;
    }),
    recordedSpawnCalls,
    spawnOverrides,
  };
});

vi.mock('node:child_process', () => ({
  spawn: mockSpawn,
  // base-branch.ts (imported transitively via worktree-manager.ts) promisifies
  // execFile at module load, so the mock must export it or the import graph
  // throws. This file never calls ensureWorktree (only removeWorktree), so a
  // bare stub is enough - nothing here ever invokes it.
  execFile: vi.fn(),
}));

vi.mock('node:fs', () => ({
  default: {
    existsSync: mockExistsSync,
    mkdirSync: vi.fn(),
    copyFileSync: vi.fn(),
    promises: {
      rm: mockFsRm,
    },
  },
}));

// Keep the real path module underneath, so `resolve` / `relative` / `parse`
// (used by the removal-root invariant) behave correctly, while still forcing
// join and dirname to forward slashes for these fixtures.
vi.mock('node:path', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:path')>();
  return {
    default: {
      ...actual.default,
      join: (...segments: string[]) => segments.join('/'),
      dirname: (p: string) => p.split('/').slice(0, -1).join('/'),
    },
  };
});

vi.mock('../../src/main/git/node-modules-link', () => ({
  linkNodeModules: vi.fn(),
  removeNodeModulesPath: (...args: unknown[]) => mockRemoveNodeModulesPath(...args),
}));

vi.mock('../../src/main/git/rm-with-retry', () => ({
  removeWithRetry: (target: string, opts?: unknown) => mockRemoveWithRetry(target, opts),
  // Mirrors the real guard's name-based branch, so a test can signal "budget
  // expired" by rejecting with an error carrying that name. Reimplemented
  // rather than imported because the real module pulls in `original-fs`.
  isRemovalTimeoutError: (error: unknown) =>
    error instanceof Error && error.name === 'WorktreeRemovalTimeoutError',
}));

vi.mock('../../src/main/git/zombie-reaper', () => ({
  reapProcessesForWorktree: (...args: unknown[]) => mockReapProcessesForWorktree(...args),
  describeWorktreeHolders: (...args: unknown[]) => mockDescribeWorktreeHolders(...args),
  describeHolder: (holder: { pid: number; image: string }) =>
    (holder.image ? `${holder.image} (pid ${holder.pid})` : `pid ${holder.pid}`),
}));

vi.mock('../../src/main/git/fetch-throttle', () => ({
  fetchIfStale: vi.fn(async () => 'main'),
}));

vi.mock('../../src/shared/utils/slugify', () => ({
  slugify: vi.fn((s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, 20)),
  computeAutoBranchName: vi.fn((slug: string, shortId: string) => `${slug}-${shortId}`),
}));

vi.mock('../../src/main/git/git-checks', () => ({
  isGitRepo: vi.fn(() => true),
  isInsideWorktree: vi.fn(() => false),
}));

// ---------------------------------------------------------------------------
// git client mock: captures the last git.raw() call per WorktreeManager instance
// ---------------------------------------------------------------------------

type GitRawFn = (args: string[]) => Promise<string>;

const mockGitRaw = vi.fn<GitRawFn>(async () => '');
const mockGitInstances: Array<{ raw: typeof mockGitRaw }> = [];

vi.mock('../../src/main/git/git-client', () => ({
  gitAt: vi.fn(() => {
    const instance = { raw: mockGitRaw };
    mockGitInstances.push(instance);
    return instance;
  }),
}));

// ---------------------------------------------------------------------------
// Import under test (after mocks)
// ---------------------------------------------------------------------------

import { WorktreeManager, setWorktreeRemovedListener, setWorktreeRemovingListener } from '../../src/main/git/worktree-manager';

const WORKTREE_PATH = '/mock/project/.kangentic/worktrees/my-task-abcd1234';
const PROJECT_PATH = '/mock/project';

// ---------------------------------------------------------------------------
// Test suite
// ---------------------------------------------------------------------------

describe('WorktreeManager.removeWorktree', () => {
  let manager: WorktreeManager;

  beforeEach(() => {
    vi.clearAllMocks();
    mockGitInstances.length = 0;
    recordedSpawnCalls.length = 0;
    spawnOverrides.length = 0;
    mockReapProcessesForWorktree.mockResolvedValue([]);
    manager = new WorktreeManager(PROJECT_PATH);
  });

  // Branch 1: path does not exist - short-circuit
  it('returns true immediately when the worktree path does not exist', async () => {
    mockExistsSync.mockReturnValue(false);

    const result = await manager.removeWorktree(WORKTREE_PATH);

    expect(result).toBe(true);
    // No git commands or fs operations should be attempted
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(mockFsRm).not.toHaveBeenCalled();
    // node_modules junction cleanup is also skipped (path not present)
    expect(mockRemoveNodeModulesPath).not.toHaveBeenCalled();
  });

  // Branch 2: git worktree remove succeeds (spawn resolves with exit 0)
  it('returns true when git worktree remove succeeds', async () => {
    mockExistsSync.mockReturnValue(true);

    const result = await manager.removeWorktree(WORKTREE_PATH);

    expect(result).toBe(true);
    // node_modules junction must be removed BEFORE any recursive operation.
    // Default profile is 'thorough': full backoff under a wall clock.
    expect(mockRemoveNodeModulesPath).toHaveBeenCalledWith(
      `${WORKTREE_PATH}/node_modules`,
      { removeOptions: { budgetMs: expect.any(Number) } },
    );
    const worktreeRemoveCall = recordedSpawnCalls.find(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'remove',
    );
    expect(worktreeRemoveCall).toBeDefined();
    // removeWithRetry should NOT be called when git succeeded
    expect(mockRemoveWithRetry).not.toHaveBeenCalled();
  });

  // Branch 3: git worktree remove fails, robust fallback succeeds
  it('falls back to removeWithRetry when git worktree remove fails, returns true', async () => {
    mockExistsSync.mockReturnValue(true);
    spawnOverrides.push({
      match: (args) => args[0] === 'worktree' && args[1] === 'remove',
      behavior: { exitCode: 1, stderr: 'fatal: git worktree remove failed' },
    });
    mockRemoveWithRetry.mockResolvedValue(undefined);

    const result = await manager.removeWorktree(WORKTREE_PATH);

    expect(result).toBe(true);
    // Default profile is thorough: full backoff, under a wall clock.
    expect(mockRemoveWithRetry).toHaveBeenCalledWith(
      WORKTREE_PATH,
      { budgetMs: expect.any(Number) },
    );
    // worktree prune should also be called after the manual rm
    const pruneCall = recordedSpawnCalls.find(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'prune',
    );
    expect(pruneCall).toBeDefined();
  });

  // Sentry DESKTOP-8R: the prune after the manual removal shared its `try`, so a folder that
  // was gone counted as one that would not go.
  it('returns true when the folder came out and only the prune after it failed', async () => {
    mockExistsSync.mockReturnValue(true);
    spawnOverrides.push(
      {
        match: (args) => args[0] === 'worktree' && args[1] === 'remove',
        behavior: { exitCode: 1, stderr: 'fatal: git worktree remove failed' },
      },
      {
        match: (args) => args[0] === 'worktree' && args[1] === 'prune',
        behavior: { error: Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' }) },
      },
    );
    mockRemoveWithRetry.mockResolvedValue(undefined);

    const result = await manager.removeWorktree(WORKTREE_PATH);

    expect(result).toBe(true);
    // One attempt was enough: a second removal, or a scan for who holds the folder, would
    // mean the first had read as a failure.
    expect(mockRemoveWithRetry).toHaveBeenCalledTimes(1);
  });

  // Branch 4: both git and robust fallback fail - returns false.
  // The startup retry pass in resource-cleanup will try again later; this
  // unit doesn't enqueue, and task.worktree_path stays set so the retry
  // pass can find it.
  it('returns false when both git and robust fallback fail', async () => {
    mockExistsSync.mockReturnValue(true);
    spawnOverrides.push({
      match: (args) => args[0] === 'worktree' && args[1] === 'remove',
      behavior: { exitCode: 1, stderr: 'fatal: unable to remove worktree' },
    });
    mockRemoveWithRetry.mockRejectedValue(new Error('EPERM: operation not permitted'));

    const result = await manager.removeWorktree(WORKTREE_PATH);

    expect(result).toBe(false);
  });

  // Branch 5: EISDIR thrown by the robust fallback also returns false.
  it('returns false when removeWithRetry throws EISDIR after exhausting retries', async () => {
    mockExistsSync.mockReturnValue(true);
    spawnOverrides.push({
      match: (args) => args[0] === 'worktree' && args[1] === 'remove',
      behavior: { exitCode: 1, stderr: 'fatal: unable to remove worktree' },
    });
    const eisdir = Object.assign(new Error('EISDIR: illegal operation on a directory'), { code: 'EISDIR' });
    mockRemoveWithRetry.mockRejectedValue(eisdir);

    const result = await manager.removeWorktree(WORKTREE_PATH);

    expect(result).toBe(false);
  });

  // Fast profile (background retry cleanup): collapse the manual-removal backoff
  // to a single attempt so a stuck removal can't hold the git queue for ~15s
  // while a user spawn waits behind it.
  it('fast profile forwards single-attempt opts to removeWithRetry', async () => {
    mockExistsSync.mockReturnValue(true);
    spawnOverrides.push({
      match: (args) => args[0] === 'worktree' && args[1] === 'remove',
      behavior: { exitCode: 1, stderr: 'fatal: git worktree remove failed' },
    });
    mockRemoveWithRetry.mockResolvedValue(undefined);

    const result = await manager.removeWorktree(WORKTREE_PATH, { timeoutMs: 3000, removalProfile: 'fast' });

    expect(result).toBe(true);
    expect(mockRemoveWithRetry).toHaveBeenCalledWith(WORKTREE_PATH, { delays: [0], innerMaxRetries: 0 });
  });

  // Moderate profile (user-facing Done-move / cleanup): a bounded budget that
  // makes a still-pinned path fail in seconds. Forwarded to BOTH the
  // node_modules step and the manual-removal fallback.
  it('moderate profile forwards a bounded budget to both removal steps', async () => {
    mockExistsSync.mockReturnValue(true);
    spawnOverrides.push({
      match: (args) => args[0] === 'worktree' && args[1] === 'remove',
      behavior: { exitCode: 1, stderr: 'fatal: git worktree remove failed' },
    });
    mockRemoveWithRetry.mockResolvedValue(undefined);

    const result = await manager.removeWorktree(WORKTREE_PATH, { removalProfile: 'moderate' });

    expect(result).toBe(true);
    const moderateBudget = { delays: [0, 500], innerMaxRetries: 2 };
    expect(mockRemoveNodeModulesPath).toHaveBeenCalledWith(
      `${WORKTREE_PATH}/node_modules`,
      { removeOptions: moderateBudget },
    );
    expect(mockRemoveWithRetry).toHaveBeenCalledWith(WORKTREE_PATH, moderateBudget);
  });

  // Guard: node_modules junction cleaned up BEFORE git/fs recursive operations
  it('removes node_modules junction before attempting git worktree remove', async () => {
    mockExistsSync.mockReturnValue(true);
    const callOrder: string[] = [];

    mockRemoveNodeModulesPath.mockImplementation(() => {
      callOrder.push('removeNodeModulesPath');
    });
    // Record the first spawn call's order
    const originalSpawn = mockSpawn.getMockImplementation();
    mockSpawn.mockImplementation((command: string, args: readonly string[], options: { cwd: string }) => {
      if (args[0] === 'worktree' && args[1] === 'remove') {
        callOrder.push('gitWorktreeRemove');
      }
      return originalSpawn!(command, args, options);
    });

    await manager.removeWorktree(WORKTREE_PATH);

    expect(callOrder[0]).toBe('removeNodeModulesPath');
    expect(callOrder[1]).toBe('gitWorktreeRemove');
  });

  // The reap MUST NOT run on a clean removal - a Done-move that leaves no orphan
  // pays zero process-scan cost. (Holds even outside test env, asserted below.)
  it('does not scan for orphans when the removal succeeds (zero happy-path cost)', async () => {
    mockExistsSync.mockReturnValue(true);

    const result = await manager.removeWorktree(WORKTREE_PATH);

    expect(result).toBe(true);
    expect(mockReapProcessesForWorktree).not.toHaveBeenCalled();
  });

  // Wired-guard test: `assertRemovableWorktreePath` is `removeWorktree`'s FIRST
  // statement, before the retried, Windows-lock-aggressive recursive delete
  // ever starts. Every other test in this file always passes WORKTREE_PATH, a
  // valid direct child of the worktrees root, so none of them would notice if
  // the guard call were ever deleted from `removeWorktree`. This is the only
  // one that would.
  //
  // The bad path is a GRANDCHILD of the worktrees root (two segments below
  // it), which fails the direct-child check on both Windows and POSIX: after
  // the real (unmocked) `path.resolve`/`path.relative`, the relative route
  // between the root and this candidate contains a separator either way, so
  // this does not depend on which platform's `path` semantics are bound at
  // import time.
  it('rejects a path that is not a direct child of the worktrees root, before attempting any removal', async () => {
    const grandchildWorktreePath = `${PROJECT_PATH}/.kangentic/worktrees/460/src`;

    await expect(manager.removeWorktree(grandchildWorktreePath)).rejects.toThrow(/direct child/);

    // The dangerous machinery must never start - not even the existence check
    // that gates the happy-path short-circuit.
    expect(mockExistsSync).not.toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
    expect(mockFsRm).not.toHaveBeenCalled();
    expect(mockRemoveWithRetry).not.toHaveBeenCalled();
    expect(mockRemoveNodeModulesPath).not.toHaveBeenCalled();
  });
});

// The reap is gated on NODE_ENV !== 'test' (E2E owns its own janitor sweep), so
// these cases force a non-test env to exercise the lazy failure-path reap.
describe('WorktreeManager.removeWorktree - lazy orphan reap on pinned delete', () => {
  let manager: WorktreeManager;
  let originalNodeEnv: string | undefined;

  beforeEach(() => {
    vi.clearAllMocks();
    mockGitInstances.length = 0;
    recordedSpawnCalls.length = 0;
    spawnOverrides.length = 0;
    mockReapProcessesForWorktree.mockResolvedValue([]);
    originalNodeEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    manager = new WorktreeManager(PROJECT_PATH);
  });

  afterEach(() => {
    process.env.NODE_ENV = originalNodeEnv;
  });

  it('a clean removal still never scans, even outside test env', async () => {
    mockExistsSync.mockReturnValue(true);

    const result = await manager.removeWorktree(WORKTREE_PATH);

    expect(result).toBe(true);
    expect(mockReapProcessesForWorktree).not.toHaveBeenCalled();
  });

  it('reaps orphans and retries once when the first removal is pinned, then succeeds', async () => {
    mockExistsSync.mockReturnValue(true);
    // git worktree remove always fails, so each attempt falls to the manual rm.
    spawnOverrides.push({
      match: (args) => args[0] === 'worktree' && args[1] === 'remove',
      behavior: { exitCode: 1, stderr: 'fatal: unable to remove worktree' },
    });
    // Attempt 1's manual rm fails (pinned); after the reap, attempt 2 succeeds.
    mockRemoveWithRetry
      .mockRejectedValueOnce(new Error('EBUSY: resource busy or locked'))
      .mockResolvedValueOnce(undefined);
    mockReapProcessesForWorktree.mockResolvedValue([{ pid: 4242 }]);

    const result = await manager.removeWorktree(WORKTREE_PATH, { removalProfile: 'moderate' });

    expect(result).toBe(true);
    expect(mockReapProcessesForWorktree).toHaveBeenCalledTimes(1);
    expect(mockReapProcessesForWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ worktreePath: WORKTREE_PATH }),
    );
    expect(mockRemoveWithRetry).toHaveBeenCalledTimes(2);
  });

  it('gives the post-reap retry a shorter budget than the first attempt', async () => {
    // Once the holder is dead the removal should be immediate. A second full
    // budget would double the worst case for no benefit.
    mockExistsSync.mockReturnValue(true);
    spawnOverrides.push({
      match: (args) => args[0] === 'worktree' && args[1] === 'remove',
      behavior: { exitCode: 1, stderr: 'fatal: unable to remove worktree' },
    });
    mockRemoveWithRetry
      .mockRejectedValueOnce(new Error('EPERM: operation not permitted'))
      .mockResolvedValueOnce(undefined);
    mockReapProcessesForWorktree.mockResolvedValue([{ pid: 4242 }]);

    await manager.removeWorktree(WORKTREE_PATH);

    const budgets = mockRemoveWithRetry.mock.calls.map(
      (call) => (call[1] as { budgetMs: number }).budgetMs,
    );
    expect(budgets).toHaveLength(2);
    expect(budgets[1]).toBeLessThan(budgets[0]);
  });

  it('caps the node_modules step so it cannot spend the whole removal budget', async () => {
    // removeNodeModulesPath swallows its own errors, so a locked node_modules
    // grinds to its deadline and then returns NORMALLY. Uncapped it would leave
    // `git worktree remove` and the manual rm on the 1s floor, turning git's
    // real verdict into a timeout abort and giving the manual rm no real try.
    mockExistsSync.mockReturnValue(true);
    spawnOverrides.push({
      match: (args) => args[0] === 'worktree' && args[1] === 'remove',
      behavior: { exitCode: 1, stderr: "fatal: '...' is not a working tree" },
    });
    mockRemoveWithRetry.mockResolvedValue(undefined);

    await manager.removeWorktree(WORKTREE_PATH);

    const nodeModulesOptions = mockRemoveNodeModulesPath.mock.calls[0][1] as {
      removeOptions: { budgetMs: number };
    };
    const manualBudget = (mockRemoveWithRetry.mock.calls[0][1] as { budgetMs: number }).budgetMs;
    expect(nodeModulesOptions.removeOptions.budgetMs).toBeGreaterThan(0);
    // At most half the attempt's clock, so the later steps always keep half.
    expect(nodeModulesOptions.removeOptions.budgetMs * 2).toBeLessThanOrEqual(manualBudget);
  });

  it('logs the timeout and the holder-free verdict at warn when the budget expires', async () => {
    // Only warn and error survive shouldPersist on a production build, so these
    // two lines are the entire record of the incident in a shipped install.
    mockExistsSync.mockReturnValue(true);
    spawnOverrides.push({
      match: (args) => args[0] === 'worktree' && args[1] === 'remove',
      behavior: { exitCode: 1, stderr: "fatal: '...' is not a working tree" },
    });
    const expired = Object.assign(
      new Error('removeWithRetry gave up on the path after 30000ms (budget 30000ms)'),
      { name: 'WorktreeRemovalTimeoutError', budgetMs: 30_000 },
    );
    mockRemoveWithRetry.mockRejectedValue(expired);
    mockReapProcessesForWorktree.mockResolvedValue([]);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await manager.removeWorktree(WORKTREE_PATH);

    expect(result).toBe(false);
    const warnings = warnSpy.mock.calls.map((call) => String(call[0]));
    expect(warnings.some((line) => line.includes('remove step=manual-rm timed out'))).toBe(true);
    expect(warnings.some((line) => line.includes('removed=false timedOut=true'))).toBe(true);
    warnSpy.mockRestore();
  });

  it('returns false without retrying when there is no reapable orphan (husk left for retry pass)', async () => {
    mockExistsSync.mockReturnValue(true);
    spawnOverrides.push({
      match: (args) => args[0] === 'worktree' && args[1] === 'remove',
      behavior: { exitCode: 1, stderr: 'fatal: unable to remove worktree' },
    });
    mockRemoveWithRetry.mockRejectedValue(new Error('EPERM: operation not permitted'));
    mockReapProcessesForWorktree.mockResolvedValue([]); // nothing to kill

    const result = await manager.removeWorktree(WORKTREE_PATH, { removalProfile: 'moderate' });

    expect(result).toBe(false);
    expect(mockReapProcessesForWorktree).toHaveBeenCalledTimes(1);
    // Only the first attempt's manual rm ran; no retry after an empty reap.
    expect(mockRemoveWithRetry).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// Worktree-removed listener: the single chokepoint in `removeWorktree`
// ---------------------------------------------------------------------------
//
// `worktreeRemovedListener` is MODULE-LEVEL mutable state (see
// worktree-manager.ts), so every test that registers one MUST reset it to
// null afterward or it leaks into later tests in this file and the suite.

describe('WorktreeManager.removeWorktree -- worktree-removed listener', () => {
  let manager: WorktreeManager;

  beforeEach(() => {
    vi.clearAllMocks();
    mockGitInstances.length = 0;
    recordedSpawnCalls.length = 0;
    spawnOverrides.length = 0;
    mockReapProcessesForWorktree.mockResolvedValue([]);
    manager = new WorktreeManager(PROJECT_PATH);
  });

  afterEach(() => {
    setWorktreeRemovedListener(null);
  });

  it('notifies a registered listener exactly once when the removal succeeds', async () => {
    mockExistsSync.mockReturnValue(true);
    const listener = vi.fn(async () => {});
    setWorktreeRemovedListener(listener);

    const result = await manager.removeWorktree(WORKTREE_PATH);

    expect(result).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(WORKTREE_PATH);
  });

  it('notifies once for a short-circuit removal (path already gone) - "already gone" still counts as removed', async () => {
    mockExistsSync.mockReturnValue(false);
    const listener = vi.fn(async () => {});
    setWorktreeRemovedListener(listener);

    const result = await manager.removeWorktree(WORKTREE_PATH);

    expect(result).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('does not notify when the removal fails (both git and the manual fallback fail)', async () => {
    mockExistsSync.mockReturnValue(true);
    spawnOverrides.push({
      match: (args) => args[0] === 'worktree' && args[1] === 'remove',
      behavior: { exitCode: 1, stderr: 'fatal: unable to remove worktree' },
    });
    mockRemoveWithRetry.mockRejectedValue(new Error('EPERM: operation not permitted'));
    const listener = vi.fn(async () => {});
    setWorktreeRemovedListener(listener);

    const result = await manager.removeWorktree(WORKTREE_PATH);

    expect(result).toBe(false);
    expect(listener).not.toHaveBeenCalled();
  });

  it('a listener that throws does not fail the removal (best-effort)', async () => {
    mockExistsSync.mockReturnValue(true);
    const listener = vi.fn(async () => {
      throw new Error('adapter blew up dropping trust state');
    });
    setWorktreeRemovedListener(listener);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await manager.removeWorktree(WORKTREE_PATH);

    expect(result).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(warnSpy).toHaveBeenCalledWith(
      '[WORKTREE] worktree-removed listener failed (non-fatal):',
      expect.any(Error),
    );
    warnSpy.mockRestore();
  });

  it('is a no-op when no listener is registered', async () => {
    mockExistsSync.mockReturnValue(true);

    // No setWorktreeRemovedListener call - default state after the afterEach
    // reset above. Must not throw.
    await expect(manager.removeWorktree(WORKTREE_PATH)).resolves.toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Worktree-removing listener: release OS handles BEFORE the delete
// ---------------------------------------------------------------------------
//
// The contract is the mirror image of the removed-listener above: it fires
// before any removal attempt, whether or not the removal goes on to succeed,
// because its job is to drop handles we hold under the path. On Windows a
// directory `fs.watch` whose target is deleted spins a CPU core until close(),
// and an open handle in the tree is also what the retry / reap / husk machinery
// fights. Also module-level mutable state, so it must be reset in afterEach.

describe('WorktreeManager.removeWorktree - worktree-removing listener', () => {
  let manager: WorktreeManager;

  beforeEach(() => {
    vi.clearAllMocks();
    mockGitInstances.length = 0;
    recordedSpawnCalls.length = 0;
    spawnOverrides.length = 0;
    mockReapProcessesForWorktree.mockResolvedValue([]);
    manager = new WorktreeManager(PROJECT_PATH);
  });

  afterEach(() => {
    setWorktreeRemovingListener(null);
  });

  it('fires BEFORE any git command or filesystem removal runs', async () => {
    mockExistsSync.mockReturnValue(true);
    let spawnCallsWhenNotified = -1;
    let removeWithRetryCallsWhenNotified = -1;
    const listener = vi.fn(async () => {
      spawnCallsWhenNotified = recordedSpawnCalls.length;
      removeWithRetryCallsWhenNotified = mockRemoveWithRetry.mock.calls.length;
    });
    setWorktreeRemovingListener(listener);

    const result = await manager.removeWorktree(WORKTREE_PATH);

    expect(result).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith(WORKTREE_PATH);
    // The whole point: nothing had touched the directory yet.
    expect(spawnCallsWhenNotified).toBe(0);
    expect(removeWithRetryCallsWhenNotified).toBe(0);
  });

  it('fires even when the path is already gone - that is the spinning-watcher case', async () => {
    mockExistsSync.mockReturnValue(false);
    const listener = vi.fn(async () => {});
    setWorktreeRemovingListener(listener);

    const result = await manager.removeWorktree(WORKTREE_PATH);

    expect(result).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('fires even when the removal fails, unlike the removed-listener', async () => {
    mockExistsSync.mockReturnValue(true);
    spawnOverrides.push({
      match: (args) => args[0] === 'worktree' && args[1] === 'remove',
      behavior: { exitCode: 1, stderr: 'fatal: unable to remove worktree' },
    });
    mockRemoveWithRetry.mockRejectedValue(new Error('EPERM: operation not permitted'));
    const listener = vi.fn(async () => {});
    setWorktreeRemovingListener(listener);

    const result = await manager.removeWorktree(WORKTREE_PATH);

    expect(result).toBe(false);
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it('a listener that throws does not fail the removal (best-effort)', async () => {
    mockExistsSync.mockReturnValue(true);
    const listener = vi.fn(async () => {
      throw new Error('diff watcher release blew up');
    });
    setWorktreeRemovingListener(listener);
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const result = await manager.removeWorktree(WORKTREE_PATH);

    expect(result).toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(
      '[WORKTREE] worktree-removing listener failed (non-fatal):',
      expect.any(Error),
    );
    warnSpy.mockRestore();
  });

  it('a listener that hangs cannot stall the removal', async () => {
    // This await sits AHEAD of the `remove start:` log, so a listener that
    // never resolves produces no [WORKTREE] output at all: the same silent
    // hang the removal budget exists to end, one layer up.
    vi.useFakeTimers();
    mockExistsSync.mockReturnValue(true);
    setWorktreeRemovingListener(vi.fn(() => new Promise<void>(() => {})));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    const resultPromise = manager.removeWorktree(WORKTREE_PATH);
    await vi.advanceTimersByTimeAsync(5_000);

    await expect(resultPromise).resolves.toBe(true);
    expect(warnSpy).toHaveBeenCalledWith(
      '[WORKTREE] worktree-removing listener failed (non-fatal):',
      expect.objectContaining({ message: expect.stringContaining('timed out after 2000ms') }),
    );
    warnSpy.mockRestore();
    vi.useRealTimers();
  });

  it('is a no-op when no listener is registered', async () => {
    mockExistsSync.mockReturnValue(true);

    await expect(manager.removeWorktree(WORKTREE_PATH)).resolves.toBe(true);
  });
});
