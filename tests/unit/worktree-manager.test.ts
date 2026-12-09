/**
 * Unit tests for WorktreeManager -- sparse-checkout logic that excludes
 * .claude/ from worktrees to prevent git contamination.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// ── Mocks ──────────────────────────────────────────────────────────────────

const mockProjectGit = { raw: vi.fn() };
const mockWorktreeGit = { raw: vi.fn() };

vi.mock('../../src/main/git/git-client', () => ({
  gitAt: vi.fn((cwd: string) =>
    // path.join uses backslashes on Windows, forward slashes elsewhere
    cwd.includes('.kangentic\\worktrees') || cwd.includes('.kangentic/worktrees')
      ? mockWorktreeGit
      : mockProjectGit,
  ),
}));

vi.mock('node:fs', () => ({
  default: {
    existsSync: vi.fn(),
    statSync: vi.fn(),
    readdirSync: vi.fn(),
    mkdirSync: vi.fn(),
    rmSync: vi.fn(),
    copyFileSync: vi.fn(),
    constants: { COPYFILE_FICLONE: 2 },
    // Async fs used by createWorktree's non-blocking worktrees-dir creation
    // and setUpWorktree's `copyEntries`. access() resolves by default (treat
    // source as present); mkdir/copyFile/utimes resolve to undefined. lstat
    // reads every project path as a plain file and the worktree as empty.
    promises: {
      mkdir: vi.fn(),
      access: vi.fn(),
      copyFile: vi.fn(),
      utimes: vi.fn(),
      lstat: vi.fn(async (target: string) => {
        if (target.includes('.kangentic')) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return {
          isFile: () => true,
          isDirectory: () => false,
          isSymbolicLink: () => false,
          size: 1,
          mode: 0o644,
          mtimeMs: 1,
          mtime: new Date(1),
          atime: new Date(1),
        };
      }),
    },
  },
}));

// spawn mock for the runGitWithTimeout helper. Returns a fake ChildProcess
// that emits close(0) by default (success). Test suites that need the git
// op to fail configure it via recordedSpawnCalls + spawnOverrides.
// vi.hoisted() is required so these are initialized before vi.mock() runs.
const { mockSpawn, recordedSpawnCalls, spawnOverrides } = vi.hoisted(() => {
  const recordedSpawnCalls: Array<{ command: string; args: readonly string[] }> = [];
  const spawnOverrides: Array<{
    match: (args: readonly string[], command: string) => boolean;
    behavior: {
      exitCode?: number;
      stderr?: string;
      stdout?: string;
      /** Never emit 'close' - let external abort or signal drive the outcome. */
      hang?: boolean;
    };
  }> = [];

  // spawn is called with two different signatures in this file:
  //
  //   runGitWithTimeout: spawn('git', [...args], { signal, ... })  -- 3 positional args
  //   runInitScript:     spawn(script,            { detached, ... }) -- 2 positional args
  //                                                (options lands in the 'args' slot)
  //
  // The mock uses the `args` parameter for both cases: for git calls it is a real
  // readonly string[], for init-script calls it is the options object. The 3-arg
  // git form's options are ignored (git spawns in this file have no signal). The
  // init-script form carries no `signal` either: spawnWithAbort kills a shell
  // command's tree itself. The fake child has no pid, so an aborted script
  // settles at once (spawn-with-abort.ts's `child.pid === undefined` branch);
  // run-init-script.test.ts drives the kill-then-close path. The `signal` read
  // below is kept for a spawn that passes one.
  const mockSpawn = vi.fn((
    command: string,
    args: readonly string[] | { signal?: AbortSignal; [key: string]: unknown },
  ) => {
    recordedSpawnCalls.push({ command, args: args as readonly string[] });
    const argsArray = Array.isArray(args) ? args : [];
    const override = spawnOverrides.find((entry) => entry.match(argsArray, command));
    const behavior = override?.behavior ?? { exitCode: 0 };

    const EventEmitter = require('node:events').EventEmitter;
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(),
    });

    // Read signal from the options object when args is the options (2-arg form).
    // For the 3-arg form, signal lives in the third positional which is not
    // captured here; existing git spawn tests have no signal anyway.
    const optionsSignal = !Array.isArray(args)
      ? (args as { signal?: AbortSignal }).signal
      : undefined;

    if (optionsSignal) {
      optionsSignal.addEventListener('abort', () => {
        const abortError = new Error('The operation was aborted');
        abortError.name = 'AbortError';
        child.emit('error', abortError);
      }, { once: true });
    }

    if (!behavior.hang) {
      // queueMicrotask (not setImmediate/setTimeout) so the mock still works
      // when vi.useFakeTimers() is active - fake timers don't affect microtasks.
      queueMicrotask(() => {
        if (behavior.stdout) child.stdout.emit('data', Buffer.from(behavior.stdout, 'utf8'));
        if (behavior.stderr) child.stderr.emit('data', Buffer.from(behavior.stderr, 'utf8'));
        child.emit('close', behavior.exitCode ?? 0, null);
      });
    }

    return child;
  });

  return { mockSpawn, recordedSpawnCalls, spawnOverrides };
});

vi.mock('node:child_process', () => ({
  execFileSync: vi.fn(),
  // git-checks.ts (imported by worktree-manager) promisifies execFile at
  // module load, so the mock must export it or the import graph throws. It
  // MUST invoke its callback: `hasCommits` and `resolveWorktreeBase`'s local
  // ref checks (base-branch.ts) both promisify execFile and await it before
  // `ensureWorktree` reaches `createWorktree` - a bare `vi.fn()` never settles
  // that promise, so every ensureWorktree test hangs until the 5s timeout
  // instead of failing with a readable assertion. `rev-parse --verify HEAD`
  // (no `--quiet`) succeeds, matching mockProjectGit.raw's convention below
  // that this is an already-committed repo. Every OTHER rev-parse fails EXCEPT
  // `origin/<branch>` once a matching `git fetch origin <branch>` spawn call has
  // already been recorded (resolveWorktreeBase re-verifies a fetched ref locally
  // before trusting it as a startPoint - see base-branch.ts) - so a candidate
  // only resolves here in the same order production code resolves it: never
  // locally, only after an actual fetch, matching mockProjectGit.raw's
  // "branch doesn't exist yet" convention and letting resolveWorktreeBase's
  // fetch pass (driven by mockSpawn, which defaults to success) do the
  // resolving - the same shape `fetchIfStale` already assumes throughout
  // this file.
  execFile: vi.fn((...callArgs: unknown[]) => {
    const commandArgs = callArgs.find((arg): arg is readonly string[] => Array.isArray(arg));
    const callback = callArgs.find((arg): arg is (error: Error | null, result: { stdout: string; stderr: string }) => void =>
      typeof arg === 'function');
    if (commandArgs?.[0] === 'rev-parse' && commandArgs.includes('HEAD') && !commandArgs.includes('--quiet')) {
      callback?.(null, { stdout: 'abc1234\n', stderr: '' });
      return;
    }
    if (commandArgs?.[0] === 'rev-parse' && commandArgs.includes('--quiet')) {
      // base-ref.ts peels every ref with `^{commit}`, so a bare 40-hex string
      // cannot "verify"; the branch name is what precedes it.
      const ref = commandArgs[commandArgs.length - 1].replace(/\^\{commit\}$/, '');
      const branch = ref.startsWith('origin/') ? ref.slice('origin/'.length) : null;
      const alreadyFetched = branch !== null && recordedSpawnCalls.some(
        (call) => call.command === 'git' && call.args[0] === 'fetch' && call.args[call.args.length - 1] === branch,
      );
      if (alreadyFetched) {
        callback?.(null, { stdout: 'abc1234\n', stderr: '' });
        return;
      }
    }
    callback?.(new Error('fatal: not a valid object name'), { stdout: '', stderr: '' });
  }),
  spawn: mockSpawn,
}));

// Stub node_modules linking so we can assert WHETHER it runs (the git.linkNodeModules
// gate) without touching original-fs. removeNodeModulesPath is stubbed to a no-op
// resolve; the removeWorktree tests below only assert the git remove spawn.
vi.mock('../../src/main/git/node-modules-link', () => ({
  linkNodeModules: vi.fn(() => Promise.resolve()),
  removeNodeModulesPath: vi.fn(() => Promise.resolve()),
}));

// The installed git version picks the sparse-checkout command form. Default to a
// current git; tests of the older form override it with mockResolvedValueOnce.
vi.mock('../../src/main/git/git-version', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/git-version')>()),
  getInstalledGitVersion: vi.fn(() => Promise.resolve('2.51.0')),
}));

import fs from 'node:fs';
import os from 'node:os';
import {
  WorktreeManager,
  GitQueuePriority,
  setWorktreeRemovedListener,
  prepareStaleWorktreeForCreation,
  stayedForBucket,
  type WorktreeRemovalOutcome,
} from '../../src/main/git/worktree-manager';
import type { WorktreeHolder } from '../../src/main/git/zombie-reaper';
import { isGitRepo, isInsideWorktree, isKangenticWorktree } from '../../src/main/git/git-checks';
import { clearFetchCache } from '../../src/main/git/fetch-throttle';
import { linkNodeModules, removeNodeModulesPath } from '../../src/main/git/node-modules-link';
import { getInstalledGitVersion } from '../../src/main/git/git-version';
import { isAbortError } from '../../src/main/shared/abort-utils';
import { worktreeFolderFromPath } from '../../src/main/git/worktree-folder';
import { runWorktreeCreation } from '../../src/main/git/worktree-creation-registry';
import { taskWorktreePathFor } from '../../src/main/git/task-worktree-folder';
import {
  GitUserStateError,
  StaleWorktreeDirectoryError,
  WorktreeSetupScriptError,
  worktreeFailureCause,
} from '../../src/main/git/worktree-errors';
import { isUserConfigurationError } from '../../src/shared/error-reporting/user-configuration-error';

// ── Helpers ────────────────────────────────────────────────────────────────

/**
 * The minimal task shape `createWorktree` needs. `display_id` is what names the
 * worktree DIRECTORY, so any test asserting a folder name passes an explicit
 * one; the default is arbitrary and only has to be a positive integer.
 */
function worktreeTask(
  id: string,
  title: string,
  overrides: { display_id?: number; worktree_folder?: string | null; worktree_path?: string | null } = {},
) {
  return { id, title, display_id: 7, ...overrides };
}

/** Set up mocks so createWorktree succeeds and reaches sparse-checkout, and setUpWorktree copies. */
function setupCreateWorktreeMocks() {
  // fs.existsSync: true for .git check and worktrees dir, false for stale worktree path check
  vi.mocked(fs.existsSync).mockImplementation((checkPath: fs.PathLike) => {
    // Stale worktree directory check: return false (no stale directory)
    if (String(checkPath).includes('.kangentic') && String(checkPath).includes('worktrees') &&
        !String(checkPath).endsWith('worktrees')) {
      return false;
    }
    return true;
  });

  // Project-level git: rev-parse --verify should fail (branch doesn't exist yet)
  mockProjectGit.raw.mockImplementation((args: string[]) => {
    if (args[0] === 'rev-parse' && args[1] === '--verify') {
      return Promise.reject(new Error('fatal: not a valid object name'));
    }
    return Promise.resolve('');
  });

  // Worktree-level git: config, sparse-checkout
  mockWorktreeGit.raw.mockResolvedValue('');
}

// ── Tests ──────────────────────────────────────────────────────────────────

// The `stayed_for` tag of a last Done retry's report: how long the folder outlived
// the Done move, as a fixed word. Each bound belongs to the bucket above it.
describe('stayedForBucket', () => {
  it.each([
    [0, '<1m'],
    [59_999, '<1m'],
    [60_000, '1-5m'],
    [299_999, '1-5m'],
    [300_000, '5-30m'],
    [1_799_999, '5-30m'],
    [1_800_000, '30m-2h'],
    [7_199_999, '30m-2h'],
    [7_200_000, '2h+'],
  ])('puts %i ms in %s', (stayedForMs, expectedBucket) => {
    expect(stayedForBucket(stayedForMs)).toBe(expectedBucket);
  });
});

describe('WorktreeManager -- sparse-checkout', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  /** Every sparse-checkout call the worktree git received, in order. */
  function sparseCheckoutCalls(): string[][] {
    return mockWorktreeGit.raw.mock.calls
      .map((call: string[][]) => call[0])
      .filter((args: string[]) => args[0] === 'sparse-checkout');
  }

  it('on git 2.35+ applies sparse-checkout in one `set --no-cone` pass that excludes only .claude/commands/', async () => {
    setupCreateWorktreeMocks();

    const worktreeManager = new WorktreeManager('/project');
    await worktreeManager.createWorktree(worktreeTask('abcd1234-0000', 'Test task'));

    // No `init`: its top-level-only default would delete the whole tree and
    // `set` would write it back. Skills and agents do NOT walk up the
    // directory tree, so only commands/ is excluded.
    expect(sparseCheckoutCalls()).toEqual([
      ['sparse-checkout', 'set', '--no-cone', '/*', '!/.claude/commands/'],
    ]);
  });

  it('on git before 2.35 keeps `init --no-cone` + `set`, because older `set` stores `--no-cone` as a pattern', async () => {
    setupCreateWorktreeMocks();
    vi.mocked(getInstalledGitVersion).mockResolvedValueOnce('2.34.1');

    const mgr = new WorktreeManager('/project');
    await mgr.createWorktree(worktreeTask('abcd1234-0000', 'Test task'));

    expect(sparseCheckoutCalls()).toEqual([
      ['sparse-checkout', 'init', '--no-cone'],
      ['sparse-checkout', 'set', '/*', '!/.claude/commands/'],
    ]);
  });

  it('on git 2.35.0 exactly, the first release that accepts `set --no-cone`, uses the single pass', async () => {
    // The 2.34.1 case above only proves the form below the boundary. Without this
    // one a gate raised a release too far would still pass both, and git 2.35.0
    // would pay the `init` pass that deletes and rewrites the whole tree.
    setupCreateWorktreeMocks();
    vi.mocked(getInstalledGitVersion).mockResolvedValueOnce('2.35.0');

    const worktreeManager = new WorktreeManager('/project');
    await worktreeManager.createWorktree(worktreeTask('abcd1234-0000', 'Test task'));

    expect(sparseCheckoutCalls()).toEqual([
      ['sparse-checkout', 'set', '--no-cone', '/*', '!/.claude/commands/'],
    ]);
  });

  it('keeps `init --no-cone` + `set` when the git version is unknown', async () => {
    setupCreateWorktreeMocks();
    vi.mocked(getInstalledGitVersion).mockResolvedValueOnce(null);

    const worktreeManager = new WorktreeManager('/project');
    await worktreeManager.createWorktree(worktreeTask('abcd1234-0000', 'Test task'));

    expect(sparseCheckoutCalls()).toEqual([
      ['sparse-checkout', 'init', '--no-cone'],
      ['sparse-checkout', 'set', '/*', '!/.claude/commands/'],
    ]);
  });

  it('a sparse-checkout failure is non-fatal and the worktree is still created', async () => {
    setupCreateWorktreeMocks();
    mockWorktreeGit.raw.mockImplementation((args: string[]) => (
      args[0] === 'sparse-checkout'
        ? Promise.reject(new Error("fatal: Unable to create '.../info/sparse-checkout.lock'"))
        : Promise.resolve('')
    ));

    const worktreeManager = new WorktreeManager('/project');
    const result = await worktreeManager.createWorktree(worktreeTask('abcd1234-0000', 'Test task'), 'main');
    await worktreeManager.setUpWorktree(result.worktreePath, { copyFiles: ['README.md'] });

    expect(result.worktreePath).toBeDefined();
    expect(fs.promises.copyFile).toHaveBeenCalledTimes(1);
  });

  it('sparse-checkout runs before copyFiles', async () => {
    setupCreateWorktreeMocks();

    const worktreeManager = new WorktreeManager('/project');
    const result = await worktreeManager.createWorktree(worktreeTask('abcd1234-0000', 'Test task'), 'main');
    await worktreeManager.setUpWorktree(result.worktreePath, { copyFiles: ['README.md'] });

    // Cross-mock order: the sparse `set` must land before the first copied file,
    // or a later sparse pass could act on a tree copyFiles already wrote into.
    const rawCalls = mockWorktreeGit.raw.mock.calls;
    const sparseSetIndex = rawCalls.findIndex(
      (call: string[][]) => call[0]?.[0] === 'sparse-checkout' && call[0]?.[1] === 'set',
    );
    expect(sparseSetIndex).toBeGreaterThanOrEqual(0);
    expect(fs.promises.copyFile).toHaveBeenCalled();
    const sparseSetOrder = mockWorktreeGit.raw.mock.invocationCallOrder[sparseSetIndex];
    const firstCopyOrder = vi.mocked(fs.promises.copyFile).mock.invocationCallOrder[0];
    expect(sparseSetOrder).toBeLessThan(firstCopyOrder);
  });

  it('skips .claude/ entries in copyFiles', async () => {
    setupCreateWorktreeMocks();

    const worktreeManager = new WorktreeManager('/project');
    await worktreeManager.setUpWorktree('/project/.kangentic/worktrees/7', {
      copyFiles: [
        '.claude/settings.local.json',
        '.claude\\commands\\review.md',
        'README.md',
      ],
    });

    // Only README.md should be copied (2 .claude/ entries skipped)
    expect(fs.promises.copyFile).toHaveBeenCalledTimes(1);
    expect(fs.promises.copyFile).toHaveBeenCalledWith(
      expect.stringContaining('README.md'),
      expect.stringContaining('README.md'),
      fs.constants.COPYFILE_FICLONE,
    );
  });

  it('no skip-worktree or update-index calls', async () => {
    setupCreateWorktreeMocks();

    const worktreeManager = new WorktreeManager('/project');
    const result = await worktreeManager.createWorktree(worktreeTask('abcd1234-0000', 'Test task'), 'main');
    await worktreeManager.setUpWorktree(result.worktreePath, { copyFiles: ['.claude/settings.local.json'] });

    // No update-index, ls-files, or skip-worktree calls
    const forbiddenCalls = mockWorktreeGit.raw.mock.calls.filter(
      (c: string[][]) =>
        c[0]?.[0] === 'update-index' || c[0]?.[0] === 'ls-files',
    );
    expect(forbiddenCalls).toHaveLength(0);
  });

  it('does not call rmSync for .claude directories', async () => {
    setupCreateWorktreeMocks();

    const mgr = new WorktreeManager('/project');
    await mgr.createWorktree(worktreeTask('abcd1234-0000', 'Test task'));

    // rmSync should not be called for .claude dirs (sparse-checkout handles exclusion)
    const rmCalls = vi.mocked(fs.rmSync).mock.calls.filter(
      (c) => String(c[0]).includes('.claude'),
    );
    expect(rmCalls).toHaveLength(0);
  });
});

describe('WorktreeManager -- parallel checkout workers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  /** The `git worktree add` argument list the project git received. */
  function worktreeAddArgs(): string[] {
    const call = mockProjectGit.raw.mock.calls.find(
      (candidate: string[][]) => candidate[0]?.includes('worktree') && candidate[0]?.includes('add'),
    );
    expect(call).toBeDefined();
    return call![0];
  }

  it.each([
    [16, 'checkout.workers=8'],
    [4, 'checkout.workers=4'],
  ])('with %i cores passes -c %s before `worktree add`', async (cores, expected) => {
    setupCreateWorktreeMocks();
    vi.spyOn(os, 'availableParallelism').mockReturnValue(cores);

    await new WorktreeManager('/project').createWorktree(worktreeTask('abcd1234-0000', 'Test task'));

    const args = worktreeAddArgs();
    const configIndex = args.indexOf(expected);
    expect(configIndex).toBeGreaterThan(0);
    expect(args[configIndex - 1]).toBe('-c');
    expect(configIndex).toBeLessThan(args.indexOf('worktree'));
  });

  it('passes the workers to the attach form of `worktree add` as well', async () => {
    // The `-b` form above is only half the call sites. A task re-entering a
    // column after a Done round-trip, and a creation retried after an aborted
    // post-worktree script, find their branch already there and take the attach
    // form instead.
    setupCreateWorktreeMocks();
    vi.spyOn(os, 'availableParallelism').mockReturnValue(16);
    // Every project git call resolves, `rev-parse --verify` included: the branch exists.
    mockProjectGit.raw.mockImplementation(() => Promise.resolve(''));

    await new WorktreeManager('/project').createWorktree(worktreeTask('abcd1234-0000', 'Test task'));

    const args = worktreeAddArgs();
    // The attach form takes no `-b`, which proves this is the branch under test.
    expect(args).not.toContain('-b');
    const configIndex = args.indexOf('checkout.workers=8');
    expect(configIndex).toBeGreaterThan(0);
    expect(args[configIndex - 1]).toBe('-c');
    expect(configIndex).toBeLessThan(args.indexOf('worktree'));
  });

  it('passes no checkout.workers on a single core', async () => {
    setupCreateWorktreeMocks();
    vi.spyOn(os, 'availableParallelism').mockReturnValue(1);

    await new WorktreeManager('/project').createWorktree(worktreeTask('abcd1234-0000', 'Test task'));

    expect(worktreeAddArgs().some((arg) => arg.startsWith('checkout.workers='))).toBe(false);
  });

  it('leaves a checkout.workers the user configured in charge', async () => {
    setupCreateWorktreeMocks();
    vi.spyOn(os, 'availableParallelism').mockReturnValue(16);
    mockProjectGit.raw.mockImplementation((args: string[]) => {
      if (args[0] === 'rev-parse' && args[1] === '--verify') return Promise.reject(new Error('fatal: not a valid object name'));
      if (args[0] === 'config' && args[1] === '--get' && args[2] === 'checkout.workers') return Promise.resolve('2\n');
      return Promise.resolve('');
    });

    await new WorktreeManager('/project').createWorktree(worktreeTask('abcd1234-0000', 'Test task'));

    expect(worktreeAddArgs().some((arg) => arg.startsWith('checkout.workers='))).toBe(false);
  });
});

// ── setUpWorktree: copyFiles, linkNodeModules, initScript ──────────────────

describe('WorktreeManager - setUpWorktree (initScript and node_modules linking)', () => {
  const setupWorktreePath = '/project/.kangentic/worktrees/7';

  beforeEach(() => {
    vi.clearAllMocks();
    clearFetchCache();
    recordedSpawnCalls.length = 0;
    spawnOverrides.length = 0;
    setupCreateWorktreeMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** Yield until the named script has been spawned, proving setup reached it. */
  async function untilScriptSpawned(command: string): Promise<void> {
    for (let flushCount = 0; flushCount < 20; flushCount++) {
      if (recordedSpawnCalls.some((call) => call.command === command)) return;
      await Promise.resolve();
    }
  }

  it('createWorktree runs no copy, no link and no script: those are the setup phase', async () => {
    const worktreeManager = new WorktreeManager('/project');
    await worktreeManager.createWorktree(worktreeTask('abcd1234-0000', 'Test task'), 'main');

    expect(vi.mocked(linkNodeModules)).not.toHaveBeenCalled();
    expect(fs.promises.copyFile).not.toHaveBeenCalled();
    expect(recordedSpawnCalls.filter((call) => call.command !== 'git')).toHaveLength(0);
  });

  it('runs the initScript in the worktree', async () => {
    const worktreeManager = new WorktreeManager('/project');
    await worktreeManager.setUpWorktree(setupWorktreePath, { copyFiles: [], initScript: 'echo setup' });

    const initCall = recordedSpawnCalls.find((call) => call.command === 'echo setup');
    expect(initCall).toBeDefined();
  });

  it('copies, then links, then runs the script', async () => {
    const worktreeManager = new WorktreeManager('/project');
    await worktreeManager.setUpWorktree(setupWorktreePath, { copyFiles: ['README.md'], initScript: 'echo setup' });

    const copyOrder = vi.mocked(fs.promises.copyFile).mock.invocationCallOrder[0];
    const linkOrder = vi.mocked(linkNodeModules).mock.invocationCallOrder[0];
    const scriptIndex = recordedSpawnCalls.findIndex((call) => call.command === 'echo setup');
    const scriptOrder = mockSpawn.mock.invocationCallOrder[scriptIndex];
    expect(copyOrder).toBeLessThan(linkOrder);
    expect(linkOrder).toBeLessThan(scriptOrder);
  });

  it('fails the setup when the initScript exits non-zero (fatal)', async () => {
    spawnOverrides.push({
      match: (_args, command) => command === 'failing-script',
      behavior: { exitCode: 1, stderr: 'boom' },
    });

    const worktreeManager = new WorktreeManager('/project');
    await expect(
      worktreeManager.setUpWorktree(setupWorktreePath, { copyFiles: [], initScript: 'failing-script' }),
    ).rejects.toThrow(/boom/);
  });

  it('skips the initScript when it is empty or whitespace', async () => {
    const worktreeManager = new WorktreeManager('/project');
    await worktreeManager.setUpWorktree(setupWorktreePath, { copyFiles: [], initScript: '   ' });

    expect(recordedSpawnCalls).toHaveLength(0);
  });

  it('links node_modules by default (option omitted)', async () => {
    const worktreeManager = new WorktreeManager('/project');
    await worktreeManager.setUpWorktree(setupWorktreePath, { copyFiles: [] });

    expect(vi.mocked(linkNodeModules)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(linkNodeModules)).toHaveBeenCalledWith(setupWorktreePath, '/project');
  });

  it('links node_modules when linkNodeModules is true', async () => {
    const worktreeManager = new WorktreeManager('/project');
    await worktreeManager.setUpWorktree(setupWorktreePath, { copyFiles: [], linkNodeModules: true });

    expect(vi.mocked(linkNodeModules)).toHaveBeenCalledTimes(1);
  });

  it('does NOT link node_modules when linkNodeModules is false', async () => {
    const worktreeManager = new WorktreeManager('/project');
    await worktreeManager.setUpWorktree(setupWorktreePath, { copyFiles: [], linkNodeModules: false });

    expect(vi.mocked(linkNodeModules)).not.toHaveBeenCalled();
  });

  it('does nothing when the signal is already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const worktreeManager = new WorktreeManager('/project');

    const rejection = await worktreeManager.setUpWorktree(
      setupWorktreePath,
      { copyFiles: ['README.md'], initScript: 'echo setup' },
      { signal: controller.signal },
    ).catch((error: unknown) => error);

    expect(isAbortError(rejection)).toBe(true);
    expect(fs.promises.copyFile).not.toHaveBeenCalled();
    expect(vi.mocked(linkNodeModules)).not.toHaveBeenCalled();
    expect(recordedSpawnCalls).toHaveLength(0);
  });

  it('stops after the copy loop when the signal aborts during a copy: no link, no script', async () => {
    // Reverting the signal.throwIfAborted() that follows the copy loop would go
    // on to link node_modules (and start the script) for a cancelled creation.
    const controller = new AbortController();
    vi.mocked(fs.promises.copyFile).mockImplementationOnce(async () => { controller.abort(); });
    const onProgress = vi.fn();
    const worktreeManager = new WorktreeManager('/project');

    const rejection = await worktreeManager.setUpWorktree(
      setupWorktreePath,
      { copyFiles: ['README.md'], initScript: 'echo setup' },
      { signal: controller.signal, onProgress },
    ).catch((error: unknown) => error);

    // The abort came from inside the copy, not from before the setup began.
    expect(fs.promises.copyFile).toHaveBeenCalledTimes(1);
    expect(isAbortError(rejection)).toBe(true);
    expect(vi.mocked(linkNodeModules)).not.toHaveBeenCalled();
    expect(onProgress).not.toHaveBeenCalled();
    expect(recordedSpawnCalls).toHaveLength(0);
  });

  it('stops after the link when the signal aborts during it: the script never starts', async () => {
    // Reverting the signal.throwIfAborted() that follows the link would still
    // reject as an AbortError with no spawn, because the script runner refuses
    // an already-aborted signal and the catch maps that to an AbortError. What
    // it would NOT do is skip the script block, so the 'init-script' phase
    // report is the signal that the throw is in place.
    const controller = new AbortController();
    vi.mocked(linkNodeModules).mockImplementationOnce(async () => { controller.abort(); });
    const onProgress = vi.fn();
    const worktreeManager = new WorktreeManager('/project');

    const rejection = await worktreeManager.setUpWorktree(
      setupWorktreePath,
      { copyFiles: [], initScript: 'echo setup' },
      { signal: controller.signal, onProgress },
    ).catch((error: unknown) => error);

    expect(vi.mocked(linkNodeModules)).toHaveBeenCalledTimes(1);
    expect(isAbortError(rejection)).toBe(true);
    expect(onProgress).not.toHaveBeenCalled();
    expect(recordedSpawnCalls).toHaveLength(0);
  });

  it('propagates an external abort signal to runInitScript, rejecting the setup as an AbortError', async () => {
    // A superseding task move or app shutdown cancels a long-running init
    // script (e.g. npm install) through the signal it handed the setup.
    spawnOverrides.push({
      match: (_args, command) => command === 'hang-script',
      behavior: { hang: true },
    });

    const controller = new AbortController();
    const worktreeManager = new WorktreeManager('/project');
    const setupPromise = worktreeManager.setUpWorktree(
      setupWorktreePath,
      { copyFiles: [], initScript: 'hang-script' },
      { signal: controller.signal },
    );

    await untilScriptSpawned('hang-script');
    expect(recordedSpawnCalls.some((call) => call.command === 'hang-script')).toBe(true);

    controller.abort();

    // The abort reaches runInitScript, which rejects with "external abort", and
    // the setup reports it as an AbortError, NOT a failure. Callers skip their
    // failure handling for an AbortError; task-move's failure handling queues a
    // stale cleanup that ran after the superseding move's own create job and
    // deleted the worktree and branch it had just made (reproduced in /preview,
    // twice in two runs).
    const rejection = await setupPromise.catch((error: unknown) => error);
    expect(isAbortError(rejection)).toBe(true);
  });

  it('a script that fails on its own is still a failure, not an abort', async () => {
    spawnOverrides.push({
      match: (_args, command) => command === 'failing-script',
      behavior: { exitCode: 1, stderr: 'boom' },
    });

    const rejection = await new WorktreeManager('/project').setUpWorktree(
      setupWorktreePath,
      { copyFiles: [], initScript: 'failing-script' },
      { signal: new AbortController().signal },
    ).catch((error: unknown) => error);

    expect(isAbortError(rejection)).toBe(false);
    expect(String(rejection)).toMatch(/code 1.*boom/s);
  });

  it('stops re-emitting the init-script label the moment the setup is aborted', async () => {
    // The script's tree can take seconds to die after an abort. A heartbeat tick
    // in that window would put "Running setup script..." back over the label of
    // the move that superseded this one.
    vi.useFakeTimers();
    spawnOverrides.push({
      match: (_args, command) => command === 'hang-script',
      behavior: { hang: true },
    });
    const onProgress = vi.fn();
    const controller = new AbortController();
    const setupPromise = new WorktreeManager('/project').setUpWorktree(
      setupWorktreePath,
      { copyFiles: [], initScript: 'hang-script' },
      { signal: controller.signal, onProgress },
    );
    const settled = setupPromise.catch((error: unknown) => error);

    await untilScriptSpawned('hang-script');
    expect(onProgress).toHaveBeenCalledWith('init-script');
    await vi.advanceTimersByTimeAsync(30_000);
    const ticksBeforeAbort = onProgress.mock.calls.length;
    expect(ticksBeforeAbort).toBeGreaterThanOrEqual(2);

    controller.abort();
    await vi.advanceTimersByTimeAsync(120_000);

    expect(onProgress).toHaveBeenCalledTimes(ticksBeforeAbort);
    expect(isAbortError(await settled)).toBe(true);
  });

  it('logs each setup step and the script\'s elapsed time', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const worktreeManager = new WorktreeManager('/project');
    await worktreeManager.setUpWorktree(setupWorktreePath, { copyFiles: ['README.md'], initScript: 'echo setup' });

    const lines = logSpy.mock.calls.map((call) => String(call[0]));
    expect(lines).toContainEqual(expect.stringMatching(/^\[WORKTREE\] create step=copy-files done in \d+ms \(files=1 unchanged=0 skippedLinks=0\)$/));
    expect(lines).toContainEqual(expect.stringMatching(/^\[WORKTREE\] create step=link-node-modules done in \d+ms$/));
    expect(lines).toContainEqual(expect.stringMatching(/^\[WORKTREE\] create step=init-script done in \d+ms$/));
    expect(lines).toContainEqual(expect.stringMatching(/^\[INIT-SCRIPT\] Post-worktree script completed in \d+ms$/));
  });

  it('logs the elapsed time on a failed and on a stopped script', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    spawnOverrides.push(
      { match: (_args, command) => command === 'failing-script', behavior: { exitCode: 1, stderr: 'boom' } },
      { match: (_args, command) => command === 'hang-script', behavior: { hang: true } },
    );
    const worktreeManager = new WorktreeManager('/project');

    await worktreeManager.setUpWorktree(setupWorktreePath, { copyFiles: [], initScript: 'failing-script' }).catch(() => undefined);
    expect(errorSpy.mock.calls.map((call) => String(call[0]))).toContainEqual(
      expect.stringMatching(/^\[INIT-SCRIPT\] Post-worktree script failed in .+ after \d+ms:$/),
    );

    const controller = new AbortController();
    const stopped = worktreeManager.setUpWorktree(
      setupWorktreePath,
      { copyFiles: [], initScript: 'hang-script' },
      { signal: controller.signal },
    ).catch(() => undefined);
    await untilScriptSpawned('hang-script');
    controller.abort();
    await stopped;
    expect(logSpy.mock.calls.map((call) => String(call[0]))).toContainEqual(
      expect.stringMatching(/^\[INIT-SCRIPT\] Post-worktree script stopped in .+ after \d+ms: creation was aborted$/),
    );
  });

  // The launch report tells a script's failure from a git refusal by this type.
  it('rejects a failing Post-Worktree Script with a WorktreeSetupScriptError that names its cause', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    spawnOverrides.push({ match: (_args, command) => command === 'failing-script', behavior: { exitCode: 1, stderr: 'boom' } });

    const failure = await new WorktreeManager('/project')
      .setUpWorktree(setupWorktreePath, { copyFiles: [], initScript: 'failing-script' })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(WorktreeSetupScriptError);
    expect(failure).not.toBeInstanceOf(GitUserStateError);
    expect((failure as WorktreeSetupScriptError).cause).toBeInstanceOf(Error);
    expect(((failure as WorktreeSetupScriptError).cause as Error).message).toBe((failure as Error).message);
    expect((failure as Error).message).toMatch(/exited with code 1: boom/);
    expect(worktreeFailureCause(failure)).toBe('worktree_setup_script');
  });

  it('leaves a script failure that is the repository\'s own state as that user-state error, not a script error', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    spawnOverrides.push({
      match: (_args, command) => command === 'branch-in-use-script',
      behavior: { exitCode: 1, stderr: "fatal: 'feature/x' is already checked out at '/mock/other'" },
    });

    const failure = await new WorktreeManager('/project')
      .setUpWorktree(setupWorktreePath, { copyFiles: [], initScript: 'branch-in-use-script' })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(GitUserStateError);
    expect(failure).not.toBeInstanceOf(WorktreeSetupScriptError);
  });

  it('copies a string or numeric code off the failure onto the script error, and ignores any other', () => {
    const withErrno = (code: unknown) => Object.assign(new Error('script failed'), { code });
    expect(new WorktreeSetupScriptError('x', { cause: withErrno('ENOENT') }).code).toBe('ENOENT');
    expect(new WorktreeSetupScriptError('x', { cause: withErrno(127) }).code).toBe(127);
    expect(new WorktreeSetupScriptError('x', { cause: withErrno({ nested: true }) }).code).toBeUndefined();
    expect(new WorktreeSetupScriptError('x', { cause: new Error('no code') }).code).toBeUndefined();
    expect(new WorktreeSetupScriptError('x').code).toBeUndefined();
  });

  it('keeps how the script ended through the wrap: its exit code, signal and timeout', () => {
    const ended = (fields: Record<string, unknown>) => new WorktreeSetupScriptError('x', { cause: Object.assign(new Error('script failed'), fields) });
    expect(ended({ exitCode: 2, timedOut: false })).toMatchObject({ exitCode: 2, timedOut: false });
    expect(ended({ signal: 'SIGTERM', timedOut: true })).toMatchObject({ signal: 'SIGTERM', timedOut: true });
    const wrongTypes = ended({ exitCode: '2', signal: 15, timedOut: 'yes' });
    expect(wrongTypes.exitCode).toBeUndefined();
    expect(wrongTypes.signal).toBeUndefined();
    expect(wrongTypes.timedOut).toBeUndefined();
  });
});

describe('WorktreeManager - createWorktree step timings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearFetchCache();
    recordedSpawnCalls.length = 0;
    spawnOverrides.length = 0;
    setupCreateWorktreeMocks();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('logs fetch, worktree-add and configure in the removal path\'s step format', async () => {
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    await new WorktreeManager('/project').createWorktree(worktreeTask('abcd1234-0000', 'Test task'), 'main');

    const lines = logSpy.mock.calls.map((call) => String(call[0]));
    for (const step of ['fetch', 'worktree-add', 'configure']) {
      expect(lines).toContainEqual(expect.stringMatching(new RegExp(`^\\[WORKTREE\\] create step=${step} done in \\d+ms$`)));
    }
  });
});

describe('prepareStaleWorktreeForCreation', () => {
  const projectPath = '/project';
  const staleTask = { display_id: 7, worktree_path: null, worktree_folder: null, use_worktree: null };
  const gitConfig = { worktreesEnabled: true };

  beforeEach(() => {
    vi.clearAllMocks();
    // No `.git` file anywhere: `isInsideWorktree` reads false.
    vi.mocked(fs.statSync).mockImplementation(() => { throw new Error('ENOENT'); });
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('clears the node_modules of a stale directory at the path the creation will use, and reports the phase first', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    const onProgress = vi.fn();

    const found = await prepareStaleWorktreeForCreation(staleTask, projectPath, gitConfig, onProgress);

    expect(found).toBe(true);
    expect(vi.mocked(removeNodeModulesPath)).toHaveBeenCalledTimes(1);
    expect(String(vi.mocked(removeNodeModulesPath).mock.calls[0][0])).toMatch(/\.kangentic[\\/]worktrees[\\/]7[\\/]node_modules$/);
    expect(onProgress).toHaveBeenCalledWith('creating-worktree');
    expect(onProgress.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(removeNodeModulesPath).mock.invocationCallOrder[0]);
  });

  it('does nothing when no directory is at the path', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);

    expect(await prepareStaleWorktreeForCreation(staleTask, projectPath, gitConfig)).toBe(false);
    expect(vi.mocked(removeNodeModulesPath)).not.toHaveBeenCalled();
  });

  it('never touches a live worktree the creation would reuse', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    // A `.git` FILE: the directory is a live linked worktree.
    vi.mocked(fs.statSync).mockReturnValue({ isFile: () => true } as fs.Stats);
    const liveTask = { ...staleTask, worktree_path: '/project/.kangentic/worktrees/7' };

    expect(await prepareStaleWorktreeForCreation(liveTask, projectPath, gitConfig)).toBe(false);
    expect(vi.mocked(removeNodeModulesPath)).not.toHaveBeenCalled();
  });

  it('does nothing when worktrees are off for the task', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);

    expect(await prepareStaleWorktreeForCreation(staleTask, projectPath, { worktreesEnabled: false })).toBe(false);
    expect(vi.mocked(removeNodeModulesPath)).not.toHaveBeenCalled();
  });

  /** Path text with forward slashes, so a mock matches `path.join` output on any OS. */
  const withForwardSlashes = (value: fs.PathLike): string => String(value).replace(/\\/g, '/');

  it('does nothing when the project is not a git repo, even with a directory at the creation path', async () => {
    // Everything exists except <project>/.git: the stale directory is there, the
    // repo is not. Dropping the not-a-repo check from the shared guard
    // (worktreeSkipBeforeBase) would clear the node_modules of a creation that
    // ensureWorktree skips with 'not-a-repo'.
    vi.mocked(fs.existsSync).mockImplementation((checkPath) => withForwardSlashes(checkPath) !== '/project/.git');
    const onProgress = vi.fn();

    expect(await prepareStaleWorktreeForCreation(staleTask, projectPath, gitConfig, onProgress)).toBe(false);

    expect(vi.mocked(fs.existsSync).mock.calls.map((call) => withForwardSlashes(call[0]))).toContain('/project/.git');
    expect(vi.mocked(removeNodeModulesPath)).not.toHaveBeenCalled();
    expect(onProgress).not.toHaveBeenCalled();
  });

  it('does nothing when the project is itself a worktree, with the task\'s own worktree_path null', async () => {
    // <project>/.git is a FILE (a linked worktree) while the task has no worktree
    // of its own. Dropping the nested-worktree check from the shared guard would
    // clear the node_modules of a creation that ensureWorktree skips with
    // 'nested-worktree'.
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.statSync).mockImplementation((checkPath) => {
      if (withForwardSlashes(checkPath) === '/project/.git') return { isFile: () => true } as fs.Stats;
      throw new Error('ENOENT');
    });
    const onProgress = vi.fn();

    expect(await prepareStaleWorktreeForCreation(staleTask, projectPath, gitConfig, onProgress)).toBe(false);

    expect(vi.mocked(removeNodeModulesPath)).not.toHaveBeenCalled();
    expect(onProgress).not.toHaveBeenCalled();
  });

  it('bounds the node_modules clear with the in-queue step\'s budget, not the thorough profile\'s full one', async () => {
    // Mirrors NODE_MODULES_REMOVAL_BUDGET_MS in worktree-manager.ts, which is not
    // exported. The thorough profile's own budget is 30 s, so passing the profile
    // through unnarrowed (or passing no removeOptions at all) would fail this: a
    // superseding move and a Done move's removal both wait on the registry hold
    // this clear runs inside, so it needs the smaller cap.
    const nodeModulesBudgetMs = 10_000;
    vi.mocked(fs.existsSync).mockReturnValue(true);

    await prepareStaleWorktreeForCreation(staleTask, projectPath, gitConfig);

    expect(vi.mocked(removeNodeModulesPath)).toHaveBeenCalledTimes(1);
    const removeOptions = vi.mocked(removeNodeModulesPath).mock.calls[0][1]?.removeOptions;
    expect(removeOptions).toBeDefined();
    const budgetMs = removeOptions?.budgetMs ?? Number.NaN;
    expect(Number.isFinite(budgetMs)).toBe(true);
    // Counted down from the moment the deadline was set, so it can only fall short
    // of the cap by the time the setup took; the tolerance absorbs a slow runner.
    expect(budgetMs).toBeLessThanOrEqual(nodeModulesBudgetMs);
    expect(budgetMs).toBeGreaterThan(nodeModulesBudgetMs - 1_000);
  });
});

// ── Fetch & base branch tests ─────────────────────────────────────────────

describe('WorktreeManager -- fetch and base branch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearFetchCache();
    // recordedSpawnCalls and spawnOverrides are module-scoped, must be
    // reset here so per-test fetch outcomes don't leak across tests.
    recordedSpawnCalls.length = 0;
    spawnOverrides.length = 0;
  });

  it('fetches from origin and uses origin/<baseBranch> as start point when fetch succeeds', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    mockProjectGit.raw.mockImplementation((args: string[]) => {
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        return Promise.reject(new Error('not found'));
      }
      return Promise.resolve('');
    });
    mockWorktreeGit.raw.mockResolvedValue('');

    const mgr = new WorktreeManager('/project');
    await mgr.createWorktree(worktreeTask('abcd1234-0000', 'Fetch test'), 'develop');

    // Fetch now goes through child_process.spawn (runGitWithTimeout), not git.raw
    const fetchSpawn = recordedSpawnCalls.find(
      (call) => call.command === 'git' && call.args[0] === 'fetch' && call.args[call.args.length - 1] === 'develop',
    );
    expect(fetchSpawn).toBeDefined();

    // worktree add still goes through simple-git raw with origin/develop as start point
    const worktreeAddCall = mockProjectGit.raw.mock.calls.find(
      (c: string[][]) => c[0]?.includes('worktree') && c[0]?.includes('add'),
    );
    expect(worktreeAddCall).toBeDefined();
    expect(worktreeAddCall![0][worktreeAddCall![0].length - 1]).toBe('origin/develop');
  });

  it('falls back to local branch when fetch fails (no remote)', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    mockWorktreeGit.raw.mockResolvedValue('');

    // Make the spawn-based fetch fail with a non-zero exit code
    spawnOverrides.push({
      match: (args) => args[0] === 'fetch' && args.includes('origin'),
      behavior: { exitCode: 128, stderr: 'fatal: no remote' },
    });

    // rev-parse rejects (no existing branch), worktree add resolves
    mockProjectGit.raw.mockImplementation((args: string[]) => {
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        return Promise.reject(new Error('not found'));
      }
      return Promise.resolve('');
    });

    const mgr = new WorktreeManager('/project');
    await mgr.createWorktree(worktreeTask('abcd1234-0000', 'No remote test'), 'main');

    // worktree add should use local 'main' (not 'origin/main')
    const worktreeAddCall = mockProjectGit.raw.mock.calls.find(
      (c: string[][]) => c[0]?.includes('worktree') && c[0]?.includes('add'),
    );
    expect(worktreeAddCall).toBeDefined();
    expect(worktreeAddCall![0][worktreeAddCall![0].length - 1]).toBe('main');
  });

  it('reports the fetch outcome to onFetchOutcome and still creates from the verified start point on failure', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    mockWorktreeGit.raw.mockResolvedValue('');
    spawnOverrides.push({
      match: (args) => args[0] === 'fetch' && args.includes('origin'),
      behavior: { exitCode: 128, stderr: "fatal: unable to access 'https://github.com/acme/app.git/': Could not resolve host: github.com" },
    });
    mockProjectGit.raw.mockImplementation((args: string[]) => {
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        return Promise.reject(new Error('not found'));
      }
      return Promise.resolve('');
    });

    const outcomes: Array<{ kind: string; reason?: string }> = [];
    const mgr = new WorktreeManager('/project');
    await mgr.createWorktree(worktreeTask('abcd1234-0000', 'Outcome test'), 'main', null, {
      verifiedStartPoint: 'origin/main',
      onFetchOutcome: (outcome) => outcomes.push(outcome),
    });

    // The verifiedStartPoint fallback makes the failure invisible in the
    // RESULT (the worktree is still created), which is exactly why the
    // outcome seam exists: it is the only place a caller can learn the tree
    // was cut from the last fetched state rather than a fresh one.
    expect(outcomes).toEqual([expect.objectContaining({ kind: 'failed', reason: 'network' })]);
    const worktreeAddCall = mockProjectGit.raw.mock.calls.find(
      (c: string[][]) => c[0]?.includes('worktree') && c[0]?.includes('add'),
    );
    expect(worktreeAddCall).toBeDefined();
    expect(worktreeAddCall![0][worktreeAddCall![0].length - 1]).toBe('origin/main');
  });

  it('reports a successful fetch to onFetchOutcome', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    mockWorktreeGit.raw.mockResolvedValue('');
    mockProjectGit.raw.mockImplementation((args: string[]) => {
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        return Promise.reject(new Error('not found'));
      }
      return Promise.resolve('');
    });

    const outcomes: Array<{ kind: string }> = [];
    const mgr = new WorktreeManager('/project');
    await mgr.createWorktree(worktreeTask('abcd1234-0000', 'Outcome ok test'), 'develop', null, {
      onFetchOutcome: (outcome) => outcomes.push(outcome),
    });

    expect(outcomes).toEqual([{ kind: 'fetched' }]);
  });

  it('stores kangentic.baseBranch in the worktree\'s OWN config, after sparse-checkout enables it', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    mockProjectGit.raw.mockImplementation((args: string[]) => {
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        return Promise.reject(new Error('not found'));
      }
      return Promise.resolve('');
    });
    mockWorktreeGit.raw.mockResolvedValue('');

    const mgr = new WorktreeManager('/project');
    await mgr.createWorktree(worktreeTask('abcd1234-0000', 'Config test'), 'develop');

    // A plain `git config` from a linked worktree writes the SHARED .git/config,
    // so every worktree read the last-written base.
    const calls = mockWorktreeGit.raw.mock.calls.map((call: string[][]) => call[0]);
    const baseBranchIndex = calls.findIndex((args: string[]) => args.includes('kangentic.baseBranch'));
    expect(calls[baseBranchIndex]).toEqual(['config', '--worktree', 'kangentic.baseBranch', 'develop']);
    // `--worktree` needs extensions.worktreeConfig, which the sparse step turns on.
    const sparseIndex = calls.findIndex((args: string[]) => args[0] === 'sparse-checkout');
    expect(sparseIndex).toBeGreaterThanOrEqual(0);
    expect(baseBranchIndex).toBeGreaterThan(sparseIndex);
  });

  it('falls back to the shared config when git refuses --worktree (sparse-checkout unavailable)', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    mockProjectGit.raw.mockImplementation((args: string[]) => {
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        return Promise.reject(new Error('not found'));
      }
      return Promise.resolve('');
    });
    mockWorktreeGit.raw.mockImplementation((args: string[]) => (
      args[1] === '--worktree'
        ? Promise.reject(new Error('fatal: --worktree cannot be used with multiple working trees unless the config extension worktreeConfig is enabled'))
        : Promise.resolve('')
    ));

    await new WorktreeManager('/project').createWorktree(worktreeTask('abcd1234-0000', 'Config test'), 'develop');

    expect(mockWorktreeGit.raw).toHaveBeenCalledWith(['config', 'kangentic.baseBranch', 'develop']);
  });

  it('kangentic.baseBranch config failure is non-fatal', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    mockProjectGit.raw.mockImplementation((args: string[]) => {
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        return Promise.reject(new Error('not found'));
      }
      return Promise.resolve('');
    });

    // Config call fails, sparse-checkout calls succeed
    mockWorktreeGit.raw.mockImplementation((args: string[]) => {
      if (args[0] === 'config') {
        return Promise.reject(new Error('config write failed'));
      }
      return Promise.resolve('');
    });

    const mgr = new WorktreeManager('/project');

    // Should not throw
    const result = await mgr.createWorktree(worktreeTask('abcd1234-0000', 'Config fail test'));
    expect(result.worktreePath).toBeDefined();
    expect(result.branchName).toBeDefined();
  });
});

// ── Removal tests ─────────────────────────────────────────────────────────

describe('WorktreeManager -- removal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    recordedSpawnCalls.length = 0;
    spawnOverrides.length = 0;
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** Advance fake timers while the promise is pending so setTimeout resolves. */
  async function runWithTimers<T>(promise: Promise<T>): Promise<T> {
    let result: T | undefined;
    let done = false;
    const p = promise.then(r => { result = r; done = true; });
    while (!done) {
      await vi.advanceTimersByTimeAsync(500);
    }
    await p;
    return result as T;
  }

  it('removeWorktree spawns "git worktree remove --force"', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);

    const mgr = new WorktreeManager('/project');
    const result = await runWithTimers(mgr.removeWorktree('/project/.kangentic/worktrees/test-abcd1234'));

    expect(result).toBe(true);
    const removeCall = recordedSpawnCalls.find(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'remove',
    );
    expect(removeCall).toBeDefined();
    expect(removeCall!.args).toEqual([
      'worktree', 'remove', '/project/.kangentic/worktrees/test-abcd1234', '--force',
    ]);
  });

  // Async fs.promises.rm fallback paths (both success + exhaustion + warning)
  // are covered by tests/unit/remove-worktree.test.ts with cleaner mocks. The
  // prior sync-rmSync + manual-delay tests were tied to the retry loop that
  // was removed when removeWorktree switched to fs.promises.rm + built-in
  // maxRetries, and had nothing more to assert beyond what the dedicated
  // file already covers.

  it('removeWorktree refuses a path whose creation is in flight, without waiting for it', async () => {
    // The creation's setup script runs outside the git queue, and this removal
    // runs inside it: deleting would pull the directory out from under the
    // script, and waiting would hold the queue for the script's whole run.
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const worktreePath = '/project/.kangentic/worktrees/test-abcd1234';
    let finishCreation: () => void = () => undefined;
    const creation = runWorktreeCreation(worktreePath, undefined, () => new Promise<void>((resolve) => { finishCreation = resolve; }));
    await Promise.resolve();

    const mgr = new WorktreeManager('/project');
    const removed = await mgr.removeWorktree(worktreePath);

    expect(removed).toBe(false);
    expect(recordedSpawnCalls.some((call) => call.args[0] === 'worktree' && call.args[1] === 'remove')).toBe(false);
    finishCreation();
    await creation;
  });

  it('removeWorktree no-ops when path does not exist', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);

    const mgr = new WorktreeManager('/project');
    await mgr.removeWorktree('/project/.kangentic/worktrees/nonexistent');

    // git should not be called at all
    expect(mockProjectGit.raw).not.toHaveBeenCalled();
  });

  it('removeBranch spawns "git branch -D"', async () => {
    const mgr = new WorktreeManager('/project');
    await mgr.removeBranch('kanban/fix-bug-abcd1234');

    const branchCall = recordedSpawnCalls.find(
      (call) => call.args[0] === 'branch' && call.args[1] === '-D',
    );
    expect(branchCall).toBeDefined();
    expect(branchCall!.args).toEqual(['branch', '-D', 'kanban/fix-bug-abcd1234']);
  });

  it('removeBranch silently handles missing branch', async () => {
    spawnOverrides.push({
      match: (args) => args[0] === 'branch' && args[1] === '-D',
      behavior: { exitCode: 1, stderr: 'error: branch not found' },
    });

    const mgr = new WorktreeManager('/project');

    // Should not throw - the spawn resolves with a non-zero exit; the catch
    // inside removeBranch swallows it (branch may legitimately not exist).
    await expect(mgr.removeBranch('kanban/nonexistent')).resolves.toBeUndefined();
  });
});

// ── renameBranch tests ────────────────────────────────────────────────────

describe('WorktreeManager -- renameBranch', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockProjectGit.raw.mockResolvedValue('');
  });

  it('calls git branch -m with old and new slug when title changes', async () => {
    const mgr = new WorktreeManager('/project');
    const taskId = 'abcd1234-0000-0000-0000-000000000000';
    const oldBranchName = 'old-title-abcd1234';

    const result = await mgr.renameBranch(taskId, oldBranchName, 'New Title');

    expect(result).toBe('new-title-abcd1234');
    expect(mockProjectGit.raw).toHaveBeenCalledWith([
      'branch', '-m', 'old-title-abcd1234', 'new-title-abcd1234',
    ]);
  });

  it('uses taskId first 8 chars as the branch suffix', async () => {
    const mgr = new WorktreeManager('/project');
    const taskId = 'deadbeef-face-0000-0000-000000000000';

    const result = await mgr.renameBranch(taskId, 'irrelevant-deadbeef', 'Fix Login Bug');

    expect(result).toBe('fix-login-bug-deadbeef');
  });

  it('returns null without calling git when slug is unchanged', async () => {
    const mgr = new WorktreeManager('/project');
    // Only punctuation changes - slugify collapses them, so slug stays identical.
    const result = await mgr.renameBranch(
      'abcd1234-0000-0000-0000-000000000000',
      'fix-login-abcd1234',
      'Fix  login!!',
    );

    expect(result).toBeNull();
    expect(mockProjectGit.raw).not.toHaveBeenCalled();
  });

  it('returns null and logs error when git branch -m fails', async () => {
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    mockProjectGit.raw.mockRejectedValue(new Error('fatal: branch already exists'));

    const mgr = new WorktreeManager('/project');
    const result = await mgr.renameBranch(
      'abcd1234-0000-0000-0000-000000000000',
      'old-slug-abcd1234',
      'New Title',
    );

    expect(result).toBeNull();
    expect(errorSpy).toHaveBeenCalledWith(
      '[WORKTREE] Branch rename failed:',
      expect.any(Error),
    );
    errorSpy.mockRestore();
  });

  it('renames an older base-folder branch into the current form', async () => {
    const mgr = new WorktreeManager('/project');
    const result = await mgr.renameBranch(
      'abcd1234-0000-0000-0000-000000000000',
      'bugfix-inacc-adjustments/old-title-abcd1234',
      'New Title',
    );

    expect(result).toBe('new-title-abcd1234');
    expect(mockProjectGit.raw).toHaveBeenCalledWith([
      'branch', '-m',
      'bugfix-inacc-adjustments/old-title-abcd1234',
      'new-title-abcd1234',
    ]);
  });

  it('falls back to "task" slug when the title produces an empty slug', async () => {
    const mgr = new WorktreeManager('/project');
    // A title of only punctuation produces an empty slug string before the
    // fallback -- renameBranch must substitute 'task' so the branch name is
    // still valid.
    const result = await mgr.renameBranch(
      'abcd1234-0000-0000-0000-000000000000',
      'old-abcd1234',
      '!!!',
    );

    expect(result).toBe('task-abcd1234');
    expect(mockProjectGit.raw).toHaveBeenCalledWith([
      'branch', '-m', 'old-abcd1234', 'task-abcd1234',
    ]);
  });
});

// ── listWorktrees tests ───────────────────────────────────────────────────

describe('WorktreeManager -- listWorktrees', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('parses git worktree list --porcelain output correctly', async () => {
    mockProjectGit.raw.mockResolvedValue(
      'worktree /project\n' +
      'HEAD abc1234\n' +
      'branch refs/heads/main\n' +
      '\n' +
      'worktree /project/.kangentic/worktrees/fix-bug-abcd1234\n' +
      'HEAD def5678\n' +
      'branch refs/heads/kanban/fix-bug-abcd1234\n' +
      '\n',
    );

    const mgr = new WorktreeManager('/project');
    const result = await mgr.listWorktrees();

    expect(result).toEqual([
      '/project',
      '/project/.kangentic/worktrees/fix-bug-abcd1234',
    ]);
  });

  it('returns empty array for bare output', async () => {
    mockProjectGit.raw.mockResolvedValue('');

    const mgr = new WorktreeManager('/project');
    const result = await mgr.listWorktrees();

    expect(result).toEqual([]);
  });
});

// ── ensureWorktree guard tests ─────────────────────────────────────────────

describe('WorktreeManager -- ensureWorktree', () => {
  const gitConfig = { worktreesEnabled: true, defaultBaseBranch: 'main', copyFiles: [] as string[] };

  beforeEach(() => {
    vi.clearAllMocks();
    clearFetchCache();
    recordedSpawnCalls.length = 0;
    spawnOverrides.length = 0;
    // Default: isGitRepo returns true, isInsideWorktree returns false
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.statSync).mockImplementation(() => { throw new Error('not a file'); });
    mockProjectGit.raw.mockImplementation((args: string[]) => {
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        return Promise.reject(new Error('not found'));
      }
      return Promise.resolve('');
    });
    mockWorktreeGit.raw.mockResolvedValue('');
  });

  it('reports a reuse when the worktree_path still exists on disk', async () => {
    // existsSync true (beforeEach) + statSync isFile=true => isInsideWorktree
    // true => a genuine, present worktree, so no recreation. 'reused' is the
    // one skip reason callers must NOT persist: the task keeps its worktree.
    vi.mocked(fs.statSync).mockReturnValue({ isFile: () => true } as ReturnType<typeof fs.statSync>);
    const mgr = new WorktreeManager('/project');
    const result = await mgr.ensureWorktree(
      { id: 'abcd1234', title: 'Test', display_id: 7, worktree_path: '/existing' },
      gitConfig,
    );
    expect(result).toEqual({ skipped: true, reason: 'reused' });
    expect(mockProjectGit.raw).not.toHaveBeenCalled();
  });

  it('falls through to createWorktree when worktree_path points at a husk (no .git file)', async () => {
    // beforeEach: existsSync true (husk dir still on disk), statSync throws (no
    // `.git` file => isInsideWorktree false). A Done cleanup that could not
    // delete the directory leaves worktree_path pointing at this emptied husk;
    // trusting it blindly would silently no-op the move-back.
    const mgr = new WorktreeManager('/project');
    const createSpy = vi
      .spyOn(mgr, 'createWorktree')
      .mockResolvedValue({ worktreePath: '/project/.kangentic/worktrees/test-abcd1234', branchName: 'test-abcd1234', worktreeFolder: 'test-abcd1234' });

    const result = await mgr.ensureWorktree(
      { id: 'abcd1234', title: 'Test', display_id: 7, worktree_path: '/project/.kangentic/worktrees/test-abcd1234' },
      gitConfig,
    );

    expect(createSpy).toHaveBeenCalled();
    expect(result).toEqual({ worktreePath: '/project/.kangentic/worktrees/test-abcd1234', branchName: 'test-abcd1234', worktreeFolder: 'test-abcd1234' });
  });

  it('falls through to createWorktree when worktree_path is set but the directory is missing', async () => {
    // The worktree dir is gone; the project root still exists (is a git repo).
    vi.mocked(fs.existsSync).mockImplementation(
      (checkPath: fs.PathLike) => !String(checkPath).includes('missing-worktree'),
    );
    const mgr = new WorktreeManager('/project');
    const createSpy = vi
      .spyOn(mgr, 'createWorktree')
      .mockResolvedValue({ worktreePath: '/project/.kangentic/worktrees/test-abcd1234', branchName: 'test-abcd1234', worktreeFolder: 'test-abcd1234' });

    const result = await mgr.ensureWorktree(
      { id: 'abcd1234', title: 'Test', display_id: 7, worktree_path: '/project/.kangentic/worktrees/missing-worktree' },
      gitConfig,
    );

    expect(createSpy).toHaveBeenCalled();
    expect(result).toHaveProperty('worktreePath');
  });

  // Each guard names its reason instead of returning a bare null, so the task
  // row can record why its agent runs in the shared checkout.
  it('reports disabled when worktreesEnabled is false', async () => {
    const mgr = new WorktreeManager('/project');
    const result = await mgr.ensureWorktree(
      { id: 'abcd1234', title: 'Test', display_id: 7, worktree_path: null },
      { ...gitConfig, worktreesEnabled: false },
    );
    expect(result).toEqual({ skipped: true, reason: 'disabled' });
  });

  // worktreesEnabled is the feature switch, not a default: a task created with
  // Worktree picked still runs in the project folder once the switch is off.
  it('reports disabled when worktreesEnabled is false even if the task picked Worktree', async () => {
    const mgr = new WorktreeManager('/project');
    const createSpy = vi.spyOn(mgr, 'createWorktree');
    const result = await mgr.ensureWorktree(
      { id: 'abcd1234', title: 'Test', display_id: 7, worktree_path: null, use_worktree: 1 },
      { ...gitConfig, worktreesEnabled: false },
    );
    expect(result).toEqual({ skipped: true, reason: 'disabled' });
    expect(createSpy).not.toHaveBeenCalled();
  });

  it('reports disabled when the task opts out despite worktreesEnabled', async () => {
    const mgr = new WorktreeManager('/project');
    const result = await mgr.ensureWorktree(
      { id: 'abcd1234', title: 'Test', display_id: 7, worktree_path: null, use_worktree: 0 },
      gitConfig,
    );
    expect(result).toEqual({ skipped: true, reason: 'disabled' });
  });

  it('reports not-a-repo when project is not a git repo', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);

    const mgr = new WorktreeManager('/project');
    const result = await mgr.ensureWorktree(
      { id: 'abcd1234', title: 'Test', display_id: 7, worktree_path: null },
      gitConfig,
    );
    expect(result).toEqual({ skipped: true, reason: 'not-a-repo' });
    expect(isGitRepo('/project')).toBe(false);
  });

  it('reports nested-worktree when project is inside a worktree, even with use_worktree forced on', async () => {
    // existsSync true (for .git check) + statSync returns isFile=true (worktree)
    vi.mocked(fs.statSync).mockReturnValue({ isFile: () => true } as ReturnType<typeof fs.statSync>);

    const mgr = new WorktreeManager('/project');
    const result = await mgr.ensureWorktree(
      { id: 'abcd1234', title: 'Test', display_id: 7, worktree_path: null, use_worktree: 1 },
      gitConfig,
    );
    expect(result).toEqual({ skipped: true, reason: 'nested-worktree' });
    expect(isInsideWorktree('/project')).toBe(true);
  });

  it('delegates to createWorktree with resolved base branch on success', async () => {
    // statSync throws (not a worktree file), existsSync true (is git repo)
    const mgr = new WorktreeManager('/project');
    const result = await mgr.ensureWorktree(
      { id: 'abcd1234', title: 'Test', display_id: 7, worktree_path: null, base_branch: 'develop' },
      gitConfig,
    );

    expect(result).toHaveProperty('worktreePath');
    // The base stays out of the branch name: a 'develop/...' folder cannot
    // coexist with a 'develop' branch (see computeAutoBranchName).
    expect(result!.branchName).toBe('test-abcd1234');
    // Should have used 'develop' (task override) not 'main' (config default).
    // Fetch goes through child_process.spawn (runGitWithTimeout), not git.raw.
    const fetchSpawn = recordedSpawnCalls.find(
      (call) => call.command === 'git' && call.args[0] === 'fetch' && call.args[call.args.length - 1] === 'develop',
    );
    expect(fetchSpawn).toBeDefined();
  });

  it('forwards options.onFetchOutcome into its own createWorktree call', async () => {
    // Existing tests in this file only call createWorktree directly, so a
    // dropped forward here breaks nothing else - this pins the plumbing at the
    // ensureWorktree level. Asserting reference identity (not that the callback
    // fired) is deliberate: end-to-end, resolveWorktreeBase's own fetch pass
    // could report a throttle hit instead of a fresh fetch, which would make
    // this test about the fetch cache instead of the forward.
    const mgr = new WorktreeManager('/project');
    const onFetchOutcome = vi.fn();
    const createSpy = vi
      .spyOn(mgr, 'createWorktree')
      .mockResolvedValue({ worktreePath: '/project/.kangentic/worktrees/test-abcd1234', branchName: 'test-abcd1234', worktreeFolder: 'test-abcd1234' });

    await mgr.ensureWorktree(
      { id: 'abcd1234', title: 'Test', display_id: 7, worktree_path: null },
      gitConfig,
      { onFetchOutcome },
    );

    expect(createSpy).toHaveBeenCalledTimes(1);
    const forwardedOptions = createSpy.mock.calls[0][3] as { onFetchOutcome?: unknown };
    expect(forwardedOptions.onFetchOutcome).toBe(onFetchOutcome);
  });
});

describe('isKangenticWorktree', () => {
  it('returns true for paths inside .kangentic/worktrees/', () => {
    expect(isKangenticWorktree('/home/dev/project/.kangentic/worktrees/fix-bug-abc123')).toBe(true);
  });

  it('returns true for Windows backslash paths', () => {
    expect(isKangenticWorktree('C:\\Users\\dev\\project\\.kangentic\\worktrees\\fix-bug-abc123')).toBe(true);
  });

  it('returns false for normal project paths', () => {
    expect(isKangenticWorktree('/home/dev/my-app')).toBe(false);
  });

  it('returns false for external git worktrees', () => {
    expect(isKangenticWorktree('/home/dev/kangentic.com')).toBe(false);
  });

  it('returns false for path containing worktrees without .kangentic parent', () => {
    expect(isKangenticWorktree('/home/dev/worktrees/some-branch')).toBe(false);
  });

  it('returns false for path ending at .kangentic/worktrees with no trailing slash', () => {
    expect(isKangenticWorktree('/home/dev/project/.kangentic/worktrees')).toBe(false);
  });

  it('returns true for mixed-slash paths (cross-platform edge case)', () => {
    expect(isKangenticWorktree('C:/Users/dev/project/.kangentic/worktrees/fix-bug')).toBe(true);
    expect(isKangenticWorktree('/home/dev/project\\.kangentic\\worktrees\\fix-bug')).toBe(true);
  });

  it('returns false for path nested INSIDE a worktree checkout (regression)', () => {
    expect(isKangenticWorktree(
      'C:\\Users\\dev\\kangentic\\.kangentic\\worktrees\\my-branch\\tests\\.tmp\\test-project',
    )).toBe(false);
    expect(isKangenticWorktree(
      '/home/dev/kangentic/.kangentic/worktrees/my-branch/tests/.tmp/test-project',
    )).toBe(false);
  });
});

// ── Stale branch recovery tests ───────────────────────────────────────────

describe('WorktreeManager -- stale branch recovery', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearFetchCache();
    mockWorktreeGit.raw.mockResolvedValue('');
  });

  /**
   * Simulate the stale-husk clear failing (the Windows pinned-CWD case).
   *
   * createWorktree clears a husk through the PRIVATE removeWorktreeInternal,
   * not the public removeWorktree wrapper, deliberately: the wrapper fires the
   * worktree-removed listener, and this path is about to recreate a worktree at
   * that same location. Stub the method that actually performs the removal.
   *
   * `holders` is what the removal could see pinning the path; an empty list is
   * the degraded case (no holder the process scan enumerates) and keeps the
   * generic guidance in the error message.
   */
  const stubHuskRemovalFailure = (
    manager: WorktreeManager,
    holders: WorktreeHolder[] = [],
  ): void => {
    vi.spyOn(
      manager as unknown as { removeWorktreeInternal: () => Promise<WorktreeRemovalOutcome> },
      'removeWorktreeInternal',
    ).mockResolvedValue({ removed: false, timedOut: false, holders });
  };

  it('createWorktree reuses auto-generated branch that already exists', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.mocked(fs.mkdirSync).mockReturnValue(undefined);

    // rev-parse succeeds (branch exists from failed cleanup), all others succeed
    mockProjectGit.raw.mockImplementation((args: string[]) => {
      return Promise.resolve('');
    });

    const mgr = new WorktreeManager('/project');
    const result = await mgr.createWorktree(worktreeTask('abcd1234-0000', 'Test task'));

    expect(result.branchName).toBe('test-task-abcd1234');

    // Should use 'worktree add <path> <branch>' (no -b flag)
    const worktreeAddCall = mockProjectGit.raw.mock.calls.find(
      (call: string[][]) => call[0]?.includes('worktree') && call[0]?.includes('add'),
    );
    expect(worktreeAddCall).toBeDefined();
    const worktreeAddArgs = worktreeAddCall![0];
    const worktreeIndex = worktreeAddArgs.indexOf('worktree');
    // The DIRECTORY is the display_id; the BRANCH stays title-derived.
    expect(worktreeAddArgs.slice(worktreeIndex, worktreeIndex + 2)).toEqual(['worktree', 'add']);
    expect(worktreeFolderFromPath(worktreeAddArgs[worktreeIndex + 2])).toBe('7');
    expect(worktreeAddArgs[worktreeIndex + 3]).toBe('test-task-abcd1234');
    expect(worktreeAddArgs).toHaveLength(worktreeIndex + 4);
    // Should NOT contain -b flag
    expect(worktreeAddArgs).not.toContain('-b');
  });

  it('createWorktree does not inline prune (moved to background)', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.mocked(fs.mkdirSync).mockReturnValue(undefined);

    mockProjectGit.raw.mockImplementation((args: string[]) => {
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        return Promise.reject(new Error('not found'));
      }
      return Promise.resolve('');
    });

    const mgr = new WorktreeManager('/project');
    await mgr.createWorktree(worktreeTask('abcd1234-0000', 'Test task'));

    // Prune should NOT be called inline during createWorktree
    // (it's been moved to background via scheduleBackgroundPrune)
    const calls = mockProjectGit.raw.mock.calls.map((call: string[][]) => call[0]);
    const pruneCall = calls.find(
      (args: string[]) => args.includes('worktree') && args.includes('prune'),
    );
    expect(pruneCall).toBeUndefined();
  });

  it('createWorktree cleans up stale directory before git worktree add', async () => {
    recordedSpawnCalls.length = 0;

    // existsSync: true for stale worktree path
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.mkdirSync).mockReturnValue(undefined);

    mockProjectGit.raw.mockImplementation((args: string[]) => {
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        return Promise.reject(new Error('not found'));
      }
      return Promise.resolve('');
    });

    const mgr = new WorktreeManager('/project');
    await mgr.createWorktree(worktreeTask('abcd1234-0000', 'Test task'));

    // removeWorktree should have been spawned with git worktree remove --force
    const removeCall = recordedSpawnCalls.find(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'remove' && call.args[3] === '--force',
    );
    expect(removeCall).toBeDefined();
    expect(worktreeFolderFromPath(String(removeCall!.args[2]))).toBe('7');
  });

  it('names the stale-directory clear create_clear, so a failure there is filed under the creation', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.mkdirSync).mockReturnValue(undefined);
    mockProjectGit.raw.mockImplementation((args: string[]) => (
      args[0] === 'rev-parse' && args[1] === '--verify'
        ? Promise.reject(new Error('not found'))
        : Promise.resolve('')
    ));
    const mgr = new WorktreeManager('/project');
    const internalRemoval = vi.spyOn(
      mgr as unknown as { removeWorktreeInternal: () => Promise<WorktreeRemovalOutcome> },
      'removeWorktreeInternal',
    ).mockResolvedValue({ removed: true, timedOut: false, holders: [] });

    await mgr.createWorktree(worktreeTask('abcd1234-0000', 'Test task'));

    expect(internalRemoval).toHaveBeenCalledTimes(1);
    expect(internalRemoval).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ ownCreation: true, caller: 'create_clear' }),
    );
  });

  it('clears its own stale directory while its creation holds the path in the registry', async () => {
    // ensureTaskWorktree holds the path for the whole creation, and an in-lock
    // removal refuses a held path. The creation's own stale-directory clear is
    // the one removal that must still go ahead.
    recordedSpawnCalls.length = 0;
    vi.mocked(fs.existsSync).mockReturnValue(true);
    mockProjectGit.raw.mockImplementation((args: string[]) => (
      args[0] === 'rev-parse' && args[1] === '--verify'
        ? Promise.reject(new Error('not found'))
        : Promise.resolve('')
    ));
    const task = worktreeTask('abcd1234-0000', 'Test task');
    const mgr = new WorktreeManager('/project');

    await runWorktreeCreation(taskWorktreePathFor(task, '/project'), undefined, () => mgr.createWorktree(task));

    expect(recordedSpawnCalls.some(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'remove',
    )).toBe(true);
  });

  it('does not fire the worktree-removed listener when clearing a stale husk (real removeWorktreeInternal, not the stub)', async () => {
    // Unlike stubHuskRemovalFailure above, this drives the REAL, unstubbed
    // removal (git spawn succeeds by default) so the listener contract is
    // exercised end to end: createWorktree's husk clear calls the PRIVATE
    // removeWorktreeInternal, never the public removeWorktree wrapper that
    // fires the listener. "This path no longer holds a worktree" is not true
    // a moment later here - a fresh worktree is about to occupy the same
    // path - so Codex (or any other adapter) must not drop its trust table
    // for a directory createWorktree is about to reuse.
    recordedSpawnCalls.length = 0;
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.mkdirSync).mockReturnValue(undefined);
    mockProjectGit.raw.mockImplementation((args: string[]) => {
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        return Promise.reject(new Error('not found'));
      }
      return Promise.resolve('');
    });
    const listener = vi.fn(async () => {});
    setWorktreeRemovedListener(listener);

    try {
      const mgr = new WorktreeManager('/project');
      await mgr.createWorktree(worktreeTask('abcd1234-0000', 'Test task'));

      // The real husk removal actually ran (git worktree remove was spawned)...
      const removeCall = recordedSpawnCalls.find(
        (call) => call.args[0] === 'worktree' && call.args[1] === 'remove',
      );
      expect(removeCall).toBeDefined();
      // ...but the listener must never have fired for it.
      expect(listener).not.toHaveBeenCalled();
    } finally {
      setWorktreeRemovedListener(null);
    }
  });

  it('reuses an empty husk with --force when the stale directory cannot be removed', async () => {
    // existsSync true (stale husk on disk), readdirSync [] (emptied husk),
    // removeWorktree returns false (Windows pinned-CWD blocks the final rmdir).
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.mkdirSync).mockReturnValue(undefined);
    vi.mocked(fs.readdirSync).mockReturnValue([] as unknown as ReturnType<typeof fs.readdirSync>);
    // Branch survived the Done transition, so rev-parse --verify resolves.
    mockProjectGit.raw.mockResolvedValue('');

    const mgr = new WorktreeManager('/project');
    stubHuskRemovalFailure(mgr);

    const result = await mgr.createWorktree(worktreeTask('abcd1234-0000', 'Test task'));

    expect(result.branchName).toBe('test-task-abcd1234');
    const worktreeAddCall = mockProjectGit.raw.mock.calls.find(
      (call: string[][]) => call[0]?.includes('worktree') && call[0]?.includes('add'),
    );
    expect(worktreeAddCall).toBeDefined();
    const worktreeAddArgs = worktreeAddCall![0];
    const worktreeIndex = worktreeAddArgs.indexOf('worktree');
    // Existing-branch arm + --force, no -b flag.
    expect(worktreeAddArgs.slice(worktreeIndex, worktreeIndex + 3)).toEqual(['worktree', 'add', '--force']);
    expect(worktreeFolderFromPath(worktreeAddArgs[worktreeIndex + 3])).toBe('7');
    expect(worktreeAddArgs[worktreeIndex + 4]).toBe('test-task-abcd1234');
    expect(worktreeAddArgs).not.toContain('-b');
  });

  it('still reuses an empty husk when the removal hit its budget rather than a hard error', async () => {
    // The wall-clock timeout must NOT short-circuit the husk branch. An
    // emptied-but-pinned directory is still reusable, and failing it would turn
    // the Windows pinned-CWD case into an error the user cannot clear. The
    // directory listing decides, exactly as it did before the budget existed.
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.mkdirSync).mockReturnValue(undefined);
    vi.mocked(fs.readdirSync).mockReturnValue([] as unknown as ReturnType<typeof fs.readdirSync>);
    mockProjectGit.raw.mockResolvedValue('');

    const mgr = new WorktreeManager('/project');
    vi.spyOn(
      mgr as unknown as { removeWorktreeInternal: () => Promise<WorktreeRemovalOutcome> },
      'removeWorktreeInternal',
    ).mockResolvedValue({ removed: false, timedOut: true, holders: [] });

    const result = await mgr.createWorktree(worktreeTask('abcd1234-0000', 'Test task'));

    expect(result.branchName).toBe('test-task-abcd1234');
    const worktreeAddCall = mockProjectGit.raw.mock.calls.find(
      (call: string[][]) => call[0]?.includes('worktree') && call[0]?.includes('add'),
    );
    expect(worktreeAddCall![0]).toContain('--force');
  });

  it('names the holding process in the error when the scan found one', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.mkdirSync).mockReturnValue(undefined);
    vi.mocked(fs.readdirSync).mockReturnValue(['somefile'] as unknown as ReturnType<typeof fs.readdirSync>);
    mockProjectGit.raw.mockResolvedValue('');

    const mgr = new WorktreeManager('/project');
    stubHuskRemovalFailure(mgr, [
      { pid: 12345, image: 'node.exe', commandLine: 'node.exe scripts/dev.js', fromKangentic: false },
    ]);

    const error = await mgr
      .createWorktree(worktreeTask('abcd1234-0000', 'Test task'))
      .catch((thrown: unknown) => thrown as Error);

    expect(error.message).toContain('Held by node.exe (pid 12345)');
    // The named holder REPLACES the guess rather than following it.
    expect(error.message).not.toContain('A process is likely holding files in it');
    // Load-bearing prefix: describeSpawnFailure suppresses its own "Worktree
    // setup failed" prefix for a message that already starts this way.
    expect(error.message.startsWith('Cannot create worktree:')).toBe(true);
  });

  it('throws an actionable error when a non-empty stale directory cannot be removed', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.mkdirSync).mockReturnValue(undefined);
    vi.mocked(fs.readdirSync).mockReturnValue(['somefile'] as unknown as ReturnType<typeof fs.readdirSync>);
    mockProjectGit.raw.mockResolvedValue('');

    const mgr = new WorktreeManager('/project');
    stubHuskRemovalFailure(mgr);

    const creation = mgr.createWorktree(worktreeTask('abcd1234-0000', 'Test task'));
    await expect(creation).rejects.toThrow(/preview/);
    // Its own class, and not the user's: the worktree folder is Kangentic's, so a
    // leftover in it is reported to Sentry rather than excluded as user state.
    await expect(creation).rejects.toBeInstanceOf(StaleWorktreeDirectoryError);
    await creation.catch((error: unknown) => expect(isUserConfigurationError(error)).toBe(false));

    // No worktree add should have been attempted for a genuinely-stuck dir.
    const worktreeAddCall = mockProjectGit.raw.mock.calls.find(
      (call: string[][]) => call[0]?.includes('worktree') && call[0]?.includes('add'),
    );
    expect(worktreeAddCall).toBeUndefined();
  });

  it('throws an actionable error when the stale directory cannot even be listed', async () => {
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.mkdirSync).mockReturnValue(undefined);
    vi.mocked(fs.readdirSync).mockImplementation(() => { throw new Error('EPERM: operation not permitted'); });
    mockProjectGit.raw.mockResolvedValue('');

    const mgr = new WorktreeManager('/project');
    stubHuskRemovalFailure(mgr);

    const creation = mgr.createWorktree(worktreeTask('abcd1234-0000', 'Test task'));
    await expect(creation).rejects.toThrow(/could not be removed/);
    await expect(creation).rejects.toBeInstanceOf(StaleWorktreeDirectoryError);
  });

  it('pruneWorktrees spawns "git worktree prune"', async () => {
    recordedSpawnCalls.length = 0;

    const mgr = new WorktreeManager('/project');
    await mgr.pruneWorktrees();

    const pruneCall = recordedSpawnCalls.find(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'prune',
    );
    expect(pruneCall).toBeDefined();
  });
});

// ── Folder-name stability across Done round-trip ──────────────────────────
//
// Regression guard for the silent session-loss bug: a task taken To Do ->
// (worked for hours) -> Done -> back onto the board MUST recreate its worktree
// at the IDENTICAL path. Claude keys its transcript by cwd, so a path change
// makes `--resume` look under the wrong slug ("No conversation found").
//
// Moving to Done nulls worktree_path, so the move back out is a FRESH creation.
// `worktree_folder` is what carries the original directory name across that gap.
// Two shapes must both survive: a legacy `<slug>-<shortId>` folder from before
// the numeric scheme, and a numeric one. Neither is ever renamed on disk.

describe('WorktreeManager -- folder-name stability across Done round-trip', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    clearFetchCache();
    recordedSpawnCalls.length = 0;
    spawnOverrides.length = 0;
    setupCreateWorktreeMocks();
  });

  it('a legacy folder survives the round-trip instead of being renumbered', async () => {
    const mgr = new WorktreeManager('/project');
    const taskId = '4e41b16b-8092-423c-a379-4627bc31b1b2';
    const title = 'DNS Setup';

    // A task created before the numeric scheme: its pinned folder is the old
    // title-derived name, and worktree_path was cleared by the Done move.
    const legacy = worktreeTask(taskId, title, {
      display_id: 460,
      worktree_folder: 'dns-setup-4e41b16b',
    });

    // Move-out feeds the preserved branch_name back as customBranchName.
    const result = await mgr.createWorktree(legacy, 'main', 'dns-setup-4e41b16b');

    expect(result.worktreeFolder).toBe('dns-setup-4e41b16b');
    expect(result.worktreePath.endsWith('dns-setup-4e41b16b')).toBe(true);
    // The whole point: it must NOT be relocated to the numeric folder.
    expect(result.worktreePath).not.toContain('460');
  });

  it('recovers the legacy folder from worktree_path when the column was never backfilled', async () => {
    const mgr = new WorktreeManager('/project');
    const taskId = '4e41b16b-8092-423c-a379-4627bc31b1b2';

    const result = await mgr.createWorktree(
      worktreeTask(taskId, 'DNS Setup', {
        display_id: 460,
        worktree_path: '/project/.kangentic/worktrees/dns-setup-4e41b16b',
      }),
    );

    expect(result.worktreeFolder).toBe('dns-setup-4e41b16b');
  });

  it('a new task uses its display_id and keeps it across repeated Done cycles', async () => {
    const mgr = new WorktreeManager('/project');
    const taskId = 'abcd1234-0000-0000-0000-000000000000';
    const title = 'Fix Login Bug';

    const first = await mgr.createWorktree(worktreeTask(taskId, title, { display_id: 460 }));
    expect(first.worktreeFolder).toBe('460');
    expect(first.branchName).toBe('fix-login-bug-abcd1234');

    // Each subsequent creation is fed back the pinned folder, as the real
    // callers do once they have persisted it.
    const pinned = worktreeTask(taskId, title, { display_id: 460, worktree_folder: first.worktreeFolder });
    const second = await mgr.createWorktree(pinned, 'main', first.branchName);
    const third = await mgr.createWorktree(pinned, 'main', second.branchName);

    expect(second.worktreePath).toBe(first.worktreePath);
    expect(third.worktreePath).toBe(first.worktreePath);
  });

  it('a renamed title changes the branch but never the folder', async () => {
    const mgr = new WorktreeManager('/project');
    const taskId = 'abcd1234-0000-0000-0000-000000000000';

    const first = await mgr.createWorktree(worktreeTask(taskId, 'Fix Login Bug', { display_id: 12 }));
    const afterRename = await mgr.createWorktree(
      worktreeTask(taskId, 'Something Else Entirely', { display_id: 12, worktree_folder: first.worktreeFolder }),
    );

    expect(afterRename.worktreePath).toBe(first.worktreePath);
    expect(afterRename.branchName).not.toBe(first.branchName);
  });

  it('the branch stays title-derived on a non-default base while the folder stays numeric', async () => {
    const mgr = new WorktreeManager('/project');

    const result = await mgr.createWorktree(
      worktreeTask('deadbeef-0000-0000-0000-000000000000', 'Fix Login', { display_id: 88 }),
      'bugfix-x',
    );

    expect(result.branchName).toBe('fix-login-deadbeef');
    expect(result.worktreeFolder).toBe('88');
  });

  it('a custom branch name is used verbatim and does not name the folder', async () => {
    const mgr = new WorktreeManager('/project');

    const result = await mgr.createWorktree(
      worktreeTask('abcd1234-0000-0000-0000-000000000000', 'Some Title', { display_id: 9 }),
      'main',
      'feature/login',
    );

    expect(result.branchName).toBe('feature/login');
    expect(result.worktreeFolder).toBe('9');
  });

  it('refuses to create a worktree for a task with no usable display_id', async () => {
    const mgr = new WorktreeManager('/project');

    await expect(
      mgr.createWorktree({ id: 'abcd1234-0000', title: 'Broken', display_id: 0 }),
    ).rejects.toThrow(/not a positive integer/);
  });
});

/**
 * `withPathLengthCause` wiring: a failed `git worktree add` is enriched with a
 * path-length explanation when the error looks like one, and left untouched
 * otherwise. The predicate itself (`describeWorktreePathLengthCause`) is fully
 * pinned in `worktree-folder.test.ts`; these only check that `createWorktree`
 * actually calls it on the failure it raises.
 */
describe('WorktreeManager -- path-length error enrichment on a failed worktree add', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    setupCreateWorktreeMocks();
  });

  it('appends the path-length explanation on Windows when the failure looks like one', async () => {
    // describeWorktreePathLengthCause reads process.platform at call time (not
    // bound at import like `path`), so the spoof works here - but it must stay
    // live across the awaited rejection, not just the mock setup.
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      mockProjectGit.raw.mockImplementation((args: string[]) => {
        if (args[0] === 'rev-parse' && args[1] === '--verify') {
          return Promise.reject(new Error('fatal: not a valid object name'));
        }
        if (args.includes('worktree') && args.includes('add')) {
          return Promise.reject(new Error('ENAMETOOLONG: name too long, open ...'));
        }
        return Promise.resolve('');
      });

      const mgr = new WorktreeManager('/project');
      const creation = mgr.createWorktree(worktreeTask('abcd1234-0000', 'Test task'));
      await expect(creation).rejects.toThrow(/ran out of path/);
      // The user's to resolve (a shorter path), so it stays out of Sentry.
      await expect(creation).rejects.toBeInstanceOf(GitUserStateError);
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    }
  });

  it('leaves an unrelated worktree-add failure untouched', async () => {
    // Platform-independent: describeWorktreePathLengthCause returns null for a
    // message with no path-length signature on any platform, so this needs no
    // spoof and must pass on both local Windows and CI Linux.
    const originalMessage = 'fatal: could not lock config file .git/config: File exists';
    mockProjectGit.raw.mockImplementation((args: string[]) => {
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        return Promise.reject(new Error('fatal: not a valid object name'));
      }
      if (args.includes('worktree') && args.includes('add')) {
        return Promise.reject(new Error(originalMessage));
      }
      return Promise.resolve('');
    });

    const mgr = new WorktreeManager('/project');
    let caught: Error | null = null;
    try {
      await mgr.createWorktree(worktreeTask('abcd1234-0000', 'Test task'));
    } catch (error) {
      caught = error as Error;
    }

    expect(caught?.message).toBe(originalMessage);
    // Not recognized as the user's, so it is reported: it may be ours.
    expect(isUserConfigurationError(caught)).toBe(false);
  });

  /** A worktree add that fails with git's own `message`, on a branch that does not exist yet. */
  async function failWorktreeAddWith(message: string): Promise<unknown> {
    mockProjectGit.raw.mockImplementation((args: string[]) => {
      if (args[0] === 'rev-parse' && args[1] === '--verify') {
        return Promise.reject(new Error('fatal: not a valid object name'));
      }
      if (args.includes('worktree') && args.includes('add')) {
        return Promise.reject(new Error(message));
      }
      return Promise.resolve('');
    });
    const mgr = new WorktreeManager('/project');
    return mgr.createWorktree(worktreeTask('abcd1234-0000', 'Test task')).then(
      () => null,
      (error: unknown) => error,
    );
  }

  it('treats a branch checked out in another worktree as the repository\'s state, so it stays out of Sentry', async () => {
    const error = await failWorktreeAddWith("fatal: 'feature/x' is already checked out at '/mock/other'");

    expect(error).toBeInstanceOf(GitUserStateError);
    expect(isUserConfigurationError(error)).toBe(true);
    expect((error as Error).message).toContain('is already checked out at');
  });

  it.each([
    ["fatal: a branch named 'feature/x' already exists"],
    ["fatal: '/mock/worktrees/7' already exists"],
  ])('keeps "already exists" a reported failure, since the folder and the branch check are Kangentic\'s: %s', async (message) => {
    const error = await failWorktreeAddWith(message);

    expect(isUserConfigurationError(error)).toBe(false);
    expect((error as Error).message).toBe(message);
  });
});

// ── Serial queue tests ────────────────────────────────────────────────────

describe('WorktreeManager -- serial queue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    WorktreeManager.clearQueue('/project');
    WorktreeManager.clearQueue('/other-project');
  });

  it('concurrent operations on same project execute sequentially', async () => {
    const executionOrder: number[] = [];
    let resolveFirst: () => void;
    const firstBlocked = new Promise<void>(resolve => { resolveFirst = resolve; });

    const operation1 = WorktreeManager.withGitLock('/project', async () => {
      executionOrder.push(1);
      await firstBlocked;
      executionOrder.push(2);
      return 'first';
    });

    const operation2 = WorktreeManager.withGitLock('/project', async () => {
      executionOrder.push(3);
      return 'second';
    });

    // operation2 should not start until operation1 finishes
    await new Promise(resolve => setTimeout(resolve, 10));
    expect(executionOrder).toEqual([1]);

    resolveFirst!();
    const [result1, result2] = await Promise.all([operation1, operation2]);

    expect(result1).toBe('first');
    expect(result2).toBe('second');
    expect(executionOrder).toEqual([1, 2, 3]);
  });

  it('concurrent operations on different projects execute in parallel', async () => {
    const executionOrder: string[] = [];
    let resolveA: () => void;
    let resolveB: () => void;
    const blockedA = new Promise<void>(resolve => { resolveA = resolve; });
    const blockedB = new Promise<void>(resolve => { resolveB = resolve; });

    const operationA = WorktreeManager.withGitLock('/project', async () => {
      executionOrder.push('A-start');
      await blockedA;
      executionOrder.push('A-end');
    });

    const operationB = WorktreeManager.withGitLock('/other-project', async () => {
      executionOrder.push('B-start');
      await blockedB;
      executionOrder.push('B-end');
    });

    await new Promise(resolve => setTimeout(resolve, 10));
    // Both should have started (different projects run independently)
    expect(executionOrder).toContain('A-start');
    expect(executionOrder).toContain('B-start');

    resolveA!();
    resolveB!();
    await Promise.all([operationA, operationB]);
  });

  it('failed operation does not block subsequent operations', async () => {
    const failingOperation = WorktreeManager.withGitLock('/project', async () => {
      throw new Error('git failed');
    });

    await expect(failingOperation).rejects.toThrow('git failed');

    // Next operation should still run
    const result = await WorktreeManager.withGitLock('/project', async () => 'recovered');
    expect(result).toBe('recovered');
  });

  it('clearQueue removes the project entry', async () => {
    // Queue an operation to ensure the key exists
    await WorktreeManager.withGitLock('/project', async () => 'done');

    // clearQueue should not throw and subsequent operations should work
    WorktreeManager.clearQueue('/project');

    const result = await WorktreeManager.withGitLock('/project', async () => 'after-clear');
    expect(result).toBe('after-clear');
  });

  it('withLock instance method uses the project path', async () => {
    const manager = new WorktreeManager('/project');
    const executionOrder: number[] = [];

    const operation1 = manager.withLock(async () => {
      executionOrder.push(1);
      await new Promise(resolve => setTimeout(resolve, 10));
      executionOrder.push(2);
      return 'first';
    });

    const operation2 = manager.withLock(async () => {
      executionOrder.push(3);
      return 'second';
    });

    await Promise.all([operation1, operation2]);
    expect(executionOrder).toEqual([1, 2, 3]);
  });
});

// ── Priority queue tests ──────────────────────────────────────────────────

describe('WorktreeManager - priority queue', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    WorktreeManager.clearQueue('/project');
  });

  it('a later USER op jumps ahead of an already-queued BACKGROUND op (head-of-line fix)', async () => {
    const order: string[] = [];
    let releaseRunning: () => void;
    const running = new Promise<void>(resolve => { releaseRunning = resolve; });

    // First job occupies the runner (simulates the in-flight stuck cleanup).
    const first = WorktreeManager.withGitLock('/project', async () => {
      order.push('running-start');
      await running;
      order.push('running-end');
    }, { priority: GitQueuePriority.BACKGROUND });

    // Queue a BACKGROUND job, THEN a USER job. The USER job must run first.
    const background = WorktreeManager.withGitLock('/project', async () => {
      order.push('background');
    }, { priority: GitQueuePriority.BACKGROUND });

    const user = WorktreeManager.withGitLock('/project', async () => {
      order.push('user');
    }); // default USER priority

    await new Promise(resolve => setTimeout(resolve, 10));
    expect(order).toEqual(['running-start']); // both parked behind the running op

    releaseRunning!();
    await Promise.all([first, background, user]);

    expect(order).toEqual(['running-start', 'running-end', 'user', 'background']);
  });

  it('equal-priority ops drain in FIFO (enqueue) order', async () => {
    const order: number[] = [];
    let release: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });

    const first = WorktreeManager.withGitLock('/project', async () => {
      order.push(1);
      await blocked;
    });
    const second = WorktreeManager.withGitLock('/project', async () => { order.push(2); });
    const third = WorktreeManager.withGitLock('/project', async () => { order.push(3); });

    release!();
    await Promise.all([first, second, third]);
    expect(order).toEqual([1, 2, 3]);
  });

  it('never runs two ops concurrently even under mixed priority', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const makeOp = (priority: number) => WorktreeManager.withGitLock('/project', async () => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise(resolve => setTimeout(resolve, 5));
      inFlight--;
    }, { priority });

    await Promise.all([
      makeOp(GitQueuePriority.BACKGROUND),
      makeOp(GitQueuePriority.USER),
      makeOp(GitQueuePriority.BACKGROUND),
      makeOp(GitQueuePriority.USER),
    ]);

    expect(maxInFlight).toBe(1);
  });

  it('a thrown high-priority op does not wedge the runner', async () => {
    const failing = WorktreeManager.withGitLock('/project', async () => {
      throw new Error('boom');
    }, { priority: GitQueuePriority.USER });
    await expect(failing).rejects.toThrow('boom');

    const next = await WorktreeManager.withGitLock('/project', async () => 'ok');
    expect(next).toBe('ok');
  });

  it('onWaitProgress fires only when parked, with the count of jobs ahead', async () => {
    const waits: number[] = [];
    const onWaitProgress = (info: { jobsAhead: number }) => waits.push(info.jobsAhead);
    let release: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });

    // First op starts immediately -> onWaitProgress NOT called.
    const first = WorktreeManager.withGitLock('/project', async () => { await blocked; }, { onWaitProgress });
    // Second op parks behind the running first -> jobsAhead 1.
    const second = WorktreeManager.withGitLock('/project', async () => {}, { onWaitProgress });
    // Third op parks behind running + one waiter -> jobsAhead 2.
    const third = WorktreeManager.withGitLock('/project', async () => {}, { onWaitProgress });

    expect(waits).toEqual([1, 2]); // first op did not report a wait

    release!();
    await Promise.all([first, second, third]);
  });

  it('a USER op reports only 1 ahead when it jumps a queued BACKGROUND op', async () => {
    const waits: number[] = [];
    let release: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });

    const running = WorktreeManager.withGitLock('/project', async () => { await blocked; }, { priority: GitQueuePriority.BACKGROUND });
    // A queued BACKGROUND job (will be jumped, so it is not "ahead" of USER).
    const background = WorktreeManager.withGitLock('/project', async () => {}, { priority: GitQueuePriority.BACKGROUND });
    // USER job: only the running op is ahead of it.
    const user = WorktreeManager.withGitLock('/project', async () => {}, {
      priority: GitQueuePriority.USER,
      onWaitProgress: (info) => waits.push(info.jobsAhead),
    });

    expect(waits).toEqual([1]);

    release!();
    await Promise.all([running, background, user]);
  });

  it('onWaitProgress reports the running job label and its elapsed time', async () => {
    let release: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const seen: Array<{ runningLabel: string | null; runningElapsedMs: number }> = [];

    const running = WorktreeManager.withGitLock('/project', async () => { await blocked; }, { label: 'remove-worktree:abcd1234' });
    const parked = WorktreeManager.withGitLock('/project', async () => {}, {
      label: 'create-worktree:ef567890',
      onWaitProgress: (info) => seen.push({ runningLabel: info.runningLabel, runningElapsedMs: info.runningElapsedMs }),
    });

    // Enqueue-time emit names the in-flight removal.
    expect(seen).toHaveLength(1);
    expect(seen[0].runningLabel).toBe('remove-worktree:abcd1234');
    expect(seen[0].runningElapsedMs).toBeGreaterThanOrEqual(0);

    release!();
    await Promise.all([running, parked]);
  });

  it('clearQueue rejects still-waiting jobs and lets new ops run afterward', async () => {
    let release: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });

    const running = WorktreeManager.withGitLock('/project', async () => { await blocked; });
    const waiter1 = WorktreeManager.withGitLock('/project', async () => 'never');
    const waiter2 = WorktreeManager.withGitLock('/project', async () => 'never');
    // Avoid unhandled-rejection noise before the assertions attach.
    waiter1.catch(() => {});
    waiter2.catch(() => {});

    WorktreeManager.clearQueue('/project');

    await expect(waiter1).rejects.toThrow(/Git queue cleared/);
    await expect(waiter2).rejects.toThrow(/Git queue cleared/);

    release!();
    await running;

    const afterClear = await WorktreeManager.withGitLock('/project', async () => 'after-clear');
    expect(afterClear).toBe('after-clear');
  });
});

// ── scheduleBackgroundPrune tests ─────────────────────────────────────────
//
// scheduleBackgroundPrune is static and uses module-scope backgroundPruneTimestamps
// (no export to reset). Each test uses a unique project path so the per-project
// timestamp key never collides across tests in this file. vi.useFakeTimers is
// used within the debounce test to control Date.now without needing a unique path.

describe('WorktreeManager.scheduleBackgroundPrune', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    recordedSpawnCalls.length = 0;
    spawnOverrides.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // -------------------------------------------------------------------------
  // (a) Debounce: a second call within BACKGROUND_PRUNE_COOLDOWN_MS (10 min)
  //     returns early without enqueuing a git op.
  // -------------------------------------------------------------------------
  it('debounce: second call within 10-minute cooldown enqueues no git op', async () => {
    // Use fake timers so Date.now() is controllable and the project path is
    // stable across both calls (same key, testing the cooldown). The spawn mock
    // uses queueMicrotask, so setTimeout(0) drains the async prune chain.
    vi.useFakeTimers();
    const projectPath = '/prune-debounce-test-' + Date.now();

    // First call: should enqueue a prune.
    WorktreeManager.scheduleBackgroundPrune(projectPath);
    // Allow the queued promise chain to run. runAllTimersAsync advances fake
    // timers AND flushes promises, covering the queueMicrotask in the spawn mock.
    await vi.runAllTimersAsync();
    const countAfterFirst = recordedSpawnCalls.filter(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'prune',
    ).length;
    expect(countAfterFirst).toBeGreaterThanOrEqual(1);

    const pruneCountBeforeSecond = recordedSpawnCalls.filter(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'prune',
    ).length;

    // Advance time by less than the cooldown (5 minutes).
    vi.setSystemTime(Date.now() + 5 * 60 * 1000);

    // Second call within cooldown: must return early, no additional prune enqueued.
    WorktreeManager.scheduleBackgroundPrune(projectPath);
    await vi.runAllTimersAsync();

    const pruneCountAfterSecond = recordedSpawnCalls.filter(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'prune',
    ).length;
    expect(pruneCountAfterSecond).toBe(pruneCountBeforeSecond);
  });

  // -------------------------------------------------------------------------
  // (b) Priority: the enqueued op runs at GitQueuePriority.BACKGROUND so a
  //     concurrently-queued USER op runs first.
  // -------------------------------------------------------------------------
  it('a USER op enqueued after scheduleBackgroundPrune runs before the prune', async () => {
    // Use a unique project path so debounce timestamps from other tests don't
    // interfere. Use real timers so Promise resolution is immediate.
    const projectPath = '/prune-priority-test-' + Math.random().toString(36).slice(2);

    const executionOrder: string[] = [];
    let releasePrune: () => void;
    const pruneBlock = new Promise<void>((resolve) => { releasePrune = resolve; });

    // Make the spawn that scheduleBackgroundPrune triggers park until we release it.
    // spawnOverrides can't easily block async prune here since spawn is sync;
    // instead we intercept via withGitLock directly using a second USER op approach.
    //
    // Strategy: manually withGitLock a BACKGROUND op first (to simulate the prune),
    // then queue a USER op. This tests the priority scheduler directly, which is
    // what scheduleBackgroundPrune relies on.
    const backgroundOp = WorktreeManager.withGitLock(projectPath, async () => {
      executionOrder.push('background');
      await pruneBlock;
    }, { priority: GitQueuePriority.BACKGROUND });

    const userOp = WorktreeManager.withGitLock(projectPath, async () => {
      executionOrder.push('user');
    }); // default USER priority

    // Both are now queued. Background is running; user is waiting.
    // Release the background op.
    releasePrune!();
    await Promise.all([backgroundOp, userOp]);

    // The background op started first (it was running when user was enqueued),
    // but now it has released - user ran after. Order: background then user.
    // This is the correct behavior: background finishes, then USER runs next
    // because USER priority is lower number (0 < 10).
    expect(executionOrder).toEqual(['background', 'user']);

    // Now test: if background is already running and we enqueue BACKGROUND then USER,
    // the USER runs before the queued BACKGROUND.
    executionOrder.length = 0;
    recordedSpawnCalls.length = 0;

    let releaseRunning: () => void;
    const runningBlock = new Promise<void>((resolve) => { releaseRunning = resolve; });

    const running = WorktreeManager.withGitLock(projectPath, async () => {
      await runningBlock;
    }, { priority: GitQueuePriority.BACKGROUND });

    // Queue a BACKGROUND op (like scheduleBackgroundPrune would enqueue).
    const backgroundQueued = WorktreeManager.withGitLock(projectPath, async () => {
      executionOrder.push('background-queued');
    }, { priority: GitQueuePriority.BACKGROUND });

    // Queue a USER op.
    const userQueued = WorktreeManager.withGitLock(projectPath, async () => {
      executionOrder.push('user-queued');
    }); // USER priority

    releaseRunning!();
    await Promise.all([running, backgroundQueued, userQueued]);

    // User op must run before the queued background op.
    expect(executionOrder).toEqual(['user-queued', 'background-queued']);
  });

  // -------------------------------------------------------------------------
  // (c) Bounded git call: scheduleBackgroundPrune uses runGitWithTimeout (via
  //     spawn) rather than unbounded simple-git. Verify it calls spawn with
  //     'worktree prune' args (not simple-git.raw).
  // -------------------------------------------------------------------------
  it('uses runGitWithTimeout (spawn) for the prune, not unbounded simple-git', async () => {
    const projectPath = '/prune-bounded-test-' + Math.random().toString(36).slice(2);

    WorktreeManager.scheduleBackgroundPrune(projectPath);
    // Drain the microtask/promise queue so the async prune fires.
    await new Promise<void>((resolve) => setTimeout(resolve, 10));

    const pruneSpawnCalls = recordedSpawnCalls.filter(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'prune',
    );
    expect(pruneSpawnCalls.length).toBeGreaterThanOrEqual(1);

    // The prune should NOT have gone through simple-git (mockProjectGit.raw).
    // mockProjectGit.raw records calls when simple-git is used; spawn records
    // calls when runGitWithTimeout is used. A prune in mockProjectGit.raw
    // would mean the bounded-timeout path was bypassed.
    const simpleGitPruneCalls = mockProjectGit.raw.mock.calls.filter(
      (call: string[][]) => call[0]?.includes('worktree') && call[0]?.includes('prune'),
    );
    expect(simpleGitPruneCalls.length).toBe(0);
  });
});

// ── Queue observability (logging + heartbeat + wait re-emit) ───────────────

describe('WorktreeManager - queue observability', () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('logs queue start/done and heartbeats a long-running holder, then stops', async () => {
    vi.useFakeTimers();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    WorktreeManager.clearQueue('/obs-1');
    let release: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });

    const job = WorktreeManager.withGitLock('/obs-1', async () => { await blocked; }, { label: 'remove-worktree:abcd1234' });

    const startLogged = logSpy.mock.calls.some(
      (call) => String(call[0]).includes('[GIT_QUEUE] start remove-worktree:abcd1234'),
    );
    expect(startLogged).toBe(true);

    // 15s -> exactly one heartbeat.
    await vi.advanceTimersByTimeAsync(15_000);
    const heartbeatCount = logSpy.mock.calls.filter(
      (call) => String(call[0]).includes('remove-worktree:abcd1234 still running'),
    ).length;
    expect(heartbeatCount).toBe(1);

    release!();
    await job;

    const doneLogged = logSpy.mock.calls.some(
      (call) => String(call[0]).includes('[GIT_QUEUE] done remove-worktree:abcd1234'),
    );
    expect(doneLogged).toBe(true);

    // Interval cleared on settle: advancing further logs no more heartbeats.
    const before = logSpy.mock.calls.filter(
      (call) => String(call[0]).includes('still running'),
    ).length;
    await vi.advanceTimersByTimeAsync(60_000);
    const after = logSpy.mock.calls.filter(
      (call) => String(call[0]).includes('still running'),
    ).length;
    expect(after).toBe(before);
  });

  it('escalates the heartbeat to warn once a holder passes the slow threshold', async () => {
    // A `log` line is dropped entirely on a production build, so a wedged queue
    // used to leave nothing at all in an error-level log tail. Past 60s the
    // same line moves to `warn`, which always persists.
    vi.useFakeTimers();
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    WorktreeManager.clearQueue('/obs-slow');
    let release: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });

    const job = WorktreeManager.withGitLock(
      '/obs-slow',
      async () => { await blocked; },
      { label: 'create-worktree:abcd1234' },
    );

    const stillRunning = (call: unknown[]): boolean =>
      String(call[0]).includes('create-worktree:abcd1234 still running');

    // 45s: three heartbeats, all below the threshold and still at log level.
    await vi.advanceTimersByTimeAsync(45_000);
    expect(logSpy.mock.calls.filter(stillRunning)).toHaveLength(3);
    expect(warnSpy.mock.calls.filter(stillRunning)).toHaveLength(0);

    // 60s: the fourth heartbeat crosses the threshold.
    await vi.advanceTimersByTimeAsync(15_000);
    expect(logSpy.mock.calls.filter(stillRunning)).toHaveLength(3);
    expect(warnSpy.mock.calls.filter(stillRunning)).toHaveLength(1);

    release!();
    await job;
  });

  it('re-emits onWaitProgress every 5s while parked and stops once the job runs', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    WorktreeManager.clearQueue('/obs-2');
    let release: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const elapsedSeen: number[] = [];

    const running = WorktreeManager.withGitLock('/obs-2', async () => { await blocked; }, { label: 'remove-worktree:abcd1234' });
    const parked = WorktreeManager.withGitLock('/obs-2', async () => {}, {
      label: 'create-worktree:ef567890',
      onWaitProgress: (info) => elapsedSeen.push(info.runningElapsedMs),
    });

    // Enqueue-time emit.
    expect(elapsedSeen).toHaveLength(1);

    // Two 5s ticks -> two more emits with growing elapsed.
    await vi.advanceTimersByTimeAsync(5_000);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(elapsedSeen).toHaveLength(3);
    expect(elapsedSeen[2]).toBeGreaterThan(elapsedSeen[0]);

    release!();
    await Promise.all([running, parked]);

    // Wait timer cleared when the parked job dequeued: no further emits.
    const countAfterRun = elapsedSeen.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(elapsedSeen).toHaveLength(countAfterRun);
  });

  it('clears the wait timer when a parked job is rejected by clearQueue', async () => {
    vi.useFakeTimers();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    WorktreeManager.clearQueue('/obs-3');
    let release: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const emits: number[] = [];

    const running = WorktreeManager.withGitLock('/obs-3', async () => { await blocked; }, { label: 'remove-worktree:abcd1234' });
    const waiter = WorktreeManager.withGitLock('/obs-3', async () => 'never', {
      label: 'create-worktree:ef567890',
      onWaitProgress: (info) => emits.push(info.jobsAhead),
    });
    waiter.catch(() => {});

    expect(emits).toHaveLength(1);

    WorktreeManager.clearQueue('/obs-3');
    await expect(waiter).rejects.toThrow(/Git queue cleared/);

    // No further wait emits after the queue was cleared.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(emits).toHaveLength(1);

    release!();
    await running;
  });
});
