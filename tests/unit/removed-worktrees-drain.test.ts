/**
 * The Done move's background deleter (`removed-worktrees.ts`): the edges a
 * review pass found no test standing on.
 *
 * The drain: a stop while it is parked on a running init script, a schedule
 * that lands while a stop is ending, a quit mid-tree, one copy that cannot be
 * deleted, a rerun that must not walk that copy again, and the one notice about
 * a copy access is still refused to 30 seconds later. The walker: a denied entry
 * stays alone and is never entered while everything beside it goes, a failed
 * batch settles its siblings first, the Windows-only branches (faked here on
 * any OS by stubbing `process.platform`), a read-only parent on macOS and
 * Linux, and the name check for a child whose name starts with two dots.
 *
 * Four modules are replaced, each a pass-through unless a test says
 * otherwise:
 * - `original-fs` records every call the walker makes and lets a test answer
 *   one for a path (fail it, hold it, count it). `readdir` is sorted so the
 *   order copies are visited in does not depend on the filesystem.
 * - `shutdown-state` reads a flag the test flips.
 * - `spawn-with-abort` returns a promise the test holds, so an init script is
 *   "running" for exactly as long as the test wants, with no child process to
 *   clean up. `runInitScript` itself, and so `isAnyInitScriptRunning`, is real.
 * - `off-main-exec` records each program the deleter runs and answers it from the
 *   test, so the macOS access rules can be tested on any OS. What the real `find`
 *   and `chmod` do is in `removed-worktrees-macos-acl.test.ts`.
 *
 * Nothing waits on real time: every wait polls a condition with a bound, rides a
 * deferred the test controls, or moves a fake clock (the 30 second notice).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type nodeFs from 'node:fs';

type FsOperation = 'lstat' | 'readdir' | 'readlink' | 'unlink' | 'rmdir' | 'chmod';

/** Returns a promise to answer the call, or undefined to let the real one run. */
type FsInterceptor = (targetPath: string, extraArguments: unknown[]) => Promise<unknown> | undefined;

interface RecordedFsCall {
  operation: FsOperation;
  target: string;
  extraArguments: unknown[];
}

const { fsControl, shutdownControl, initScriptControl, execControl } = vi.hoisted(() => ({
  fsControl: {
    actual: null as typeof nodeFs | null,
    calls: [] as RecordedFsCall[],
    interceptors: {} as Partial<Record<FsOperation, FsInterceptor>>,
  },
  shutdownControl: { shuttingDown: false },
  initScriptControl: { releases: [] as Array<() => void> },
  execControl: {
    calls: [] as Array<{ file: string; args: readonly string[]; options: unknown }>,
    answer: (() => undefined) as () => void,
  },
}));

vi.mock('../../src/main/git/original-fs', async () => {
  const actual = await vi.importActual<typeof nodeFs>('node:fs');
  fsControl.actual = actual;
  const actualPromises = actual.promises as unknown as Record<FsOperation, (...args: unknown[]) => Promise<unknown>>;
  const wrap = (operation: FsOperation) => async (targetPath: string, ...extraArguments: unknown[]): Promise<unknown> => {
    fsControl.calls.push({ operation, target: path.resolve(targetPath), extraArguments });
    const intercepted = fsControl.interceptors[operation]?.(targetPath, extraArguments);
    if (intercepted !== undefined) return intercepted;
    const result = await actualPromises[operation](targetPath, ...extraArguments);
    return operation === 'readdir' && Array.isArray(result) ? [...result].sort() : result;
  };
  const promises = {
    ...actual.promises,
    lstat: wrap('lstat'),
    readdir: wrap('readdir'),
    readlink: wrap('readlink'),
    unlink: wrap('unlink'),
    rmdir: wrap('rmdir'),
    chmod: wrap('chmod'),
  };
  return { default: { ...actual, promises } };
});

vi.mock('../../src/main/utility-process/off-main-exec', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/utility-process/off-main-exec')>()),
  execFileAsync: async (file: string, args: readonly string[] = [], options?: unknown) => {
    execControl.calls.push({ file, args, options });
    execControl.answer();
    return { stdout: '', stderr: '' };
  },
}));

vi.mock('../../src/main/shutdown-state', () => ({
  isShuttingDown: () => shutdownControl.shuttingDown,
  setShuttingDown: () => { shutdownControl.shuttingDown = true; },
}));

vi.mock('../../src/main/git/spawn-with-abort', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/git/spawn-with-abort')>();
  return {
    ...original,
    spawnWithAbort: () => new Promise<{ stdout: string; stderr: string }>((resolve) => {
      initScriptControl.releases.push(() => resolve({ stdout: '', stderr: '' }));
    }),
  };
});

import { gitWorktreeReporter } from '../../src/main/git/git-worktree-report';
import { isAnyInitScriptRunning, runInitScript } from '../../src/main/git/run-init-script';
import {
  assertRemovedWorktreeEntry,
  deleteRemovedWorktreesNow,
  deleteTreeWithoutFollowingLinks,
  REFUSAL_CONFIRM_MS,
  removedWorktreesRootFor,
  scheduleRemovedWorktreeDeletion,
  setRemovedWorktreeLeftListener,
  stopRemovedWorktreeDeletion,
  _removedWorktreeDeletionStateForTests,
  _resetRemovedWorktreeDeletionForTests,
  _setRemovedWorktreeBatchHookForTests,
  _whenRemovedWorktreeDeletionIdleForTests,
} from '../../src/main/git/removed-worktrees';

// Real files, and a few polls: give the file room under a loaded run.
vi.setConfig({ testTimeout: 30_000 });

/** The confirm wait plus the slack its timer adds. */
const PAST_CONFIRM_MS = REFUSAL_CONFIRM_MS + 2_000;

const realPlatform = process.platform;
const realPlatformDescriptor = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;

let scratch = '';
let currentProject = '';
const pendingReleases: Array<() => void> = [];
const startedInitScripts: Array<Promise<unknown>> = [];
const readOnlyDirectories: string[] = [];

const noStop = { beforeBatch: async () => true, onRemoved: () => undefined };

beforeEach(() => {
  // The deleter logs each copy it finishes or fails; keep the run's output clean.
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(async () => {
  // Order matters: every one of these is process-wide state that would hang or
  // skew the next test if a failed assertion left it set.
  for (const release of pendingReleases.splice(0)) release();
  shutdownControl.shuttingDown = false;
  for (const release of initScriptControl.releases.splice(0)) release();
  await Promise.allSettled(startedInitScripts.splice(0));
  fsControl.interceptors = {};
  fsControl.calls.length = 0;
  execControl.calls.length = 0;
  execControl.answer = () => undefined;
  _setRemovedWorktreeBatchHookForTests(null);
  if (currentProject) await _whenRemovedWorktreeDeletionIdleForTests(currentProject);
  _resetRemovedWorktreeDeletionForTests();
  vi.useRealTimers();
  Object.defineProperty(process, 'platform', realPlatformDescriptor);
  for (const directory of readOnlyDirectories.splice(0)) {
    try { fs.chmodSync(directory, 0o700); } catch { /* already gone */ }
  }
  if (scratch) await fs.promises.rm(scratch, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  scratch = '';
  currentProject = '';
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function makeScratch(): string {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-removed-drain-'));
  return scratch;
}

/** A project folder with an empty removed-worktrees folder, under a fresh scratch. */
function makeProject(): string {
  currentProject = path.join(makeScratch(), 'project');
  fs.mkdirSync(removedWorktreesRootFor(currentProject), { recursive: true });
  return currentProject;
}

/** A copy of `fileCount` files in the project's removed-worktrees folder. */
function makeCopy(projectPath: string, name: string, fileCount: number): string {
  const copy = path.join(removedWorktreesRootFor(projectPath), name);
  fs.mkdirSync(copy);
  for (let fileIndex = 0; fileIndex < fileCount; fileIndex += 1) {
    fs.writeFileSync(path.join(copy, `file-${String(fileIndex).padStart(2, '0')}.txt`), '\n');
  }
  return copy;
}

function deleterState(projectPath: string): ReturnType<typeof _removedWorktreeDeletionStateForTests> {
  return _removedWorktreeDeletionStateForTests(projectPath);
}

/** Poll a condition with a bound. For waits only, never as the assertion. */
async function until(condition: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

/** A few turns of the event loop, for anything that could still run to run. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** Track a promise's settlement without awaiting it. */
function track<T>(promise: Promise<T>): { promise: Promise<T>; settled: () => boolean } {
  let isSettled = false;
  const tracked = promise.finally(() => { isSettled = true; });
  tracked.catch(() => undefined);
  return { promise: tracked, settled: () => isSettled };
}

/** A deferred the test releases; also released in afterEach so a failed test cannot leave it held. */
function createHold(): { released: Promise<void>; release: () => void } {
  let release: () => void = () => undefined;
  const released = new Promise<void>((resolve) => { release = resolve; });
  pendingReleases.push(release);
  return { released, release };
}

/** Hold the deleter just before its `batchNumber`th batch (counted across the whole drain). */
function holdDeleterAtBatch(batchNumber: number): { reached: Promise<void>; release: () => void } {
  let batchesSeen = 0;
  let markReached: () => void = () => undefined;
  const reached = new Promise<void>((resolve) => { markReached = resolve; });
  const hold = createHold();
  _setRemovedWorktreeBatchHookForTests(async () => {
    batchesSeen += 1;
    if (batchesSeen === batchNumber) {
      markReached();
      await hold.released;
    }
  });
  return { reached, release: hold.release };
}

function simulatedError(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(`${code}: simulated`), { code });
}

function actualFs(): typeof nodeFs {
  if (!fsControl.actual) throw new Error('the original-fs mock has not loaded');
  return fsControl.actual;
}

/** The recorded calls of `operation` on `target` itself, or anything below it. */
function callsWithin(operation: FsOperation, target: string): RecordedFsCall[] {
  const resolved = path.resolve(target);
  return fsControl.calls.filter((call) => call.operation === operation
    && (call.target === resolved || call.target.startsWith(resolved + path.sep)));
}

/** The recorded calls of `operation` on exactly `target`. */
function callsOn(operation: FsOperation, target: string): RecordedFsCall[] {
  const resolved = path.resolve(target);
  return fsControl.calls.filter((call) => call.operation === operation && call.target === resolved);
}

function isWithin(directory: string, target: string): boolean {
  return path.resolve(target).startsWith(path.resolve(directory) + path.sep);
}

function pretendPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { value: platform });
}

/** Start an init script that runs until the test releases it. */
function startBlockingInitScript(workingDirectory: string): Promise<unknown> {
  const running = runInitScript('install dependencies', workingDirectory, { timeoutMs: 60_000 }).catch(() => undefined);
  startedInitScripts.push(running);
  return running;
}

// ---------------------------------------------------------------------------
// The per-project drain
// ---------------------------------------------------------------------------

describe('the removed-worktrees drain', () => {
  it('a stop resolves while the deleter is parked on a running init script, and leaves the copy on disk', async () => {
    const projectPath = makeProject();
    const copy = makeCopy(projectPath, 'parked-copy', 3);
    const script = startBlockingInitScript(scratch);
    expect(isAnyInitScriptRunning()).toBe(true);

    scheduleRemovedWorktreeDeletion(projectPath);
    // A deleter that ignored the script would finish instead, and fail the next line at once.
    await until(
      () => deleterState(projectPath).phase === 'waiting-for-init-script' || deleterState(projectPath).phase === 'idle',
      'the deleter to wait for the script or finish',
    );
    expect(deleterState(projectPath).phase).toBe('waiting-for-init-script');

    const stopping = track(stopRemovedWorktreeDeletion(projectPath));
    // The script is still running: the stop must not depend on it ending.
    await until(() => stopping.settled(), 'the stop to resolve while the script still runs');
    expect(isAnyInitScriptRunning()).toBe(true);
    expect(deleterState(projectPath).phase).toBe('idle');
    expect(fs.readdirSync(copy)).toHaveLength(3);

    for (const release of initScriptControl.releases.splice(0)) release();
    await script;
    expect(isAnyInitScriptRunning()).toBe(false);
  });

  it('a schedule that lands while a stop is ending starts no drain, and one after the stop has finished is honored', async () => {
    const projectPath = makeProject();
    const copy = makeCopy(projectPath, 'stop-then-schedule', 20);
    const hold = holdDeleterAtBatch(1);
    scheduleRemovedWorktreeDeletion(projectPath);
    await hold.reached;

    const stopping = track(stopRemovedWorktreeDeletion(projectPath));
    // The drain is still inside its held batch, so it is ending, not ended.
    scheduleRemovedWorktreeDeletion(projectPath);
    hold.release();
    await stopping.promise;

    // A drain started by that schedule would own the map entry by now.
    expect(deleterState(projectPath).phase).toBe('idle');
    const idle = track(_whenRemovedWorktreeDeletionIdleForTests(projectPath));
    await settle();
    expect(idle.settled()).toBe(true);
    expect(fs.readdirSync(copy)).toHaveLength(20);

    // The next schedule, after the stop finished, is an ordinary one.
    _setRemovedWorktreeBatchHookForTests(null);
    scheduleRemovedWorktreeDeletion(projectPath);
    await _whenRemovedWorktreeDeletionIdleForTests(projectPath);
    expect(fs.existsSync(copy)).toBe(false);
  });

  it('ends when the app is quitting, between batches and without a stop, and leaves the rest of the copy', async () => {
    const projectPath = makeProject();
    const copy = makeCopy(projectPath, 'quit-mid-tree', 20);
    let batchesSeen = 0;
    _setRemovedWorktreeBatchHookForTests(async () => {
      batchesSeen += 1;
      // The quit lands as the second batch is about to run: the first one's 8 files are gone.
      if (batchesSeen === 2) shutdownControl.shuttingDown = true;
    });

    scheduleRemovedWorktreeDeletion(projectPath);
    await _whenRemovedWorktreeDeletionIdleForTests(projectPath);

    expect(deleterState(projectPath).phase).toBe('idle');
    expect(batchesSeen).toBe(2);
    expect(fs.readdirSync(copy)).toHaveLength(12);
  });

  it('a copy that cannot be deleted does not stop the others, and a rerun in the same drain does not walk it again', async () => {
    const projectPath = makeProject();
    // Sorted listing, so the failing copy is visited first: a failure that
    // escaped its entry would leave the good copy unvisited.
    const badCopy = makeCopy(projectPath, 'a-undeletable', 1);
    const goodCopy = makeCopy(projectPath, 'b-deletable', 3);
    fsControl.interceptors.unlink = (targetPath) =>
      (isWithin(badCopy, targetPath) ? Promise.reject(simulatedError('EIO')) : undefined);
    const hold = holdDeleterAtBatch(1);

    scheduleRemovedWorktreeDeletion(projectPath);
    await hold.reached;
    // A second Done move lands while the drain runs: it lists the folder once more.
    scheduleRemovedWorktreeDeletion(projectPath);
    hold.release();
    await _whenRemovedWorktreeDeletionIdleForTests(projectPath);

    expect(deleterState(projectPath).phase).toBe('idle');
    expect(fs.existsSync(goodCopy)).toBe(false);
    expect(fs.existsSync(path.join(badCopy, 'file-00.txt'))).toBe(true);
    // The rerun did happen, so the skip below is a real one.
    expect(callsOn('readdir', removedWorktreesRootFor(projectPath))).toHaveLength(2);
    // The failed copy was tried once, in the first listing, and not in the second.
    expect(callsWithin('unlink', badCopy)).toHaveLength(1);
  });
});

describe('telling the user about a copy access is refused to', () => {
  /** One set-aside copy with one entry whose `readlink` answers `code` until `allow` is called. */
  function makeRefusedCopy(code: string, asideAt = Date.now()): {
    projectPath: string; copy: string; blockedPath: string; allow: () => void; told: unknown[]; reported: ReturnType<typeof vi.spyOn>;
  } {
    pretendPlatform('win32');
    const projectPath = makeProject();
    const copy = makeCopy(projectPath, `42-${asideAt.toString(36)}-0a1b2c`, 3);
    const blockedPath = path.join(copy, 'out', 'locked');
    fs.mkdirSync(blockedPath, { recursive: true });
    fsControl.interceptors.readlink = (targetPath) => (path.resolve(targetPath) === blockedPath
      ? Promise.reject(Object.assign(simulatedError(code), { syscall: 'readlink' }))
      : undefined);
    const told: unknown[] = [];
    setRemovedWorktreeLeftListener((folderLeft) => { told.push(folderLeft); });
    const reported = vi.spyOn(gitWorktreeReporter, 'report').mockImplementation(() => undefined);
    // The clock still runs, so a retry's short delay passes by itself.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
    return { projectPath, copy, blockedPath, allow: () => { fsControl.interceptors.readlink = undefined; }, told, reported };
  }

  async function openProject(projectPath: string): Promise<void> {
    scheduleRemovedWorktreeDeletion(projectPath);
    await _whenRemovedWorktreeDeletionIdleForTests(projectPath);
  }

  async function passConfirmWait(projectPath: string): Promise<void> {
    await vi.advanceTimersByTimeAsync(PAST_CONFIRM_MS);
    await _whenRemovedWorktreeDeletionIdleForTests(projectPath);
  }

  it('says it once, when the same entry is still refused on the second look', async () => {
    const { projectPath, copy, blockedPath, told, reported } = makeRefusedCopy('EPERM');

    await openProject(projectPath);
    expect(told).toEqual([]);
    await passConfirmWait(projectPath);

    expect(told).toEqual([{ path: copy, blockedPath, reported: false }]);
    expect(reported).toHaveBeenCalledTimes(1);
    expect(reported.mock.calls[0][1]).toEqual({ tags: { stage: 'removed_drain' }, detailTags: { blocked_by: 'no_access' } });

    // Later opens try again and say nothing.
    await openProject(projectPath);
    await passConfirmWait(projectPath);
    expect(told).toHaveLength(1);
    expect(reported).toHaveBeenCalledTimes(1);
  });

  it('says nothing when the refusal ends before the second look, which deletes the copy', async () => {
    const { projectPath, copy, allow, told, reported } = makeRefusedCopy('EPERM');

    await openProject(projectPath);
    allow();
    await passConfirmWait(projectPath);

    expect(fs.existsSync(copy)).toBe(false);
    expect(told).toEqual([]);
    expect(reported).not.toHaveBeenCalled();
  });

  it.each([
    ['another program holds', 'EBUSY', 0],
    ['fails with an error that is no refusal', 'EIO', 0],
    ['was set aside in an earlier run', 'EPERM', 24 * 60 * 60 * 1000],
  ])('says nothing about a copy that %s', async (_label, code, ageMs) => {
    const { projectPath, copy, told, reported } = makeRefusedCopy(code, Date.now() - ageMs);

    await openProject(projectPath);
    await passConfirmWait(projectPath);
    await openProject(projectPath);

    expect(fs.existsSync(copy)).toBe(true);
    expect(told).toEqual([]);
    expect(reported).not.toHaveBeenCalled();
  });

  it('looks again at a copy a drain still running has already failed on', async () => {
    const { projectPath, told } = makeRefusedCopy('EPERM');
    makeCopy(projectPath, 'z-slow', 3);
    // Batch 1 is the refused copy's files, batch 2 its `out` folder, batch 3 the slow copy.
    const hold = holdDeleterAtBatch(3);

    scheduleRemovedWorktreeDeletion(projectPath);
    await hold.reached;
    await vi.advanceTimersByTimeAsync(PAST_CONFIRM_MS);
    expect(told).toEqual([]);
    hold.release();
    await _whenRemovedWorktreeDeletionIdleForTests(projectPath);

    expect(told).toHaveLength(1);
  });

  it('a stop cancels the second look, with no drain left running', async () => {
    const { projectPath, copy, told } = makeRefusedCopy('EPERM');
    await openProject(projectPath);

    await stopRemovedWorktreeDeletion(projectPath);
    fsControl.calls.length = 0;
    await passConfirmWait(projectPath);

    expect(fsControl.calls).toEqual([]);
    expect(told).toEqual([]);
    expect(fs.existsSync(copy)).toBe(true);
  });

  it('tells of the refused entry when a held entry failed before it', async () => {
    const { projectPath, copy, blockedPath, told } = makeRefusedCopy('EPERM');
    const heldFile = path.join(copy, 'file-00.txt');
    // The copy's own files go before anything under `out`, so this failure comes first.
    fsControl.interceptors.unlink = (targetPath) => (path.resolve(targetPath) === heldFile
      ? Promise.reject(Object.assign(simulatedError('EBUSY'), { syscall: 'unlink' }))
      : undefined);

    await openProject(projectPath);
    await passConfirmWait(projectPath);

    expect(told).toEqual([{ path: copy, blockedPath, reported: false }]);
  });

  it('says nothing on a second refusal inside the wait, and keeps the second look where it was', async () => {
    const { projectPath, told, reported } = makeRefusedCopy('EPERM');
    await openProject(projectPath);

    await vi.advanceTimersByTimeAsync(20_000);
    await openProject(projectPath);
    expect(told).toEqual([]);
    expect(reported).not.toHaveBeenCalled();

    // Past the first look's timer, and well short of one planned by the second refusal.
    await vi.advanceTimersByTimeAsync(PAST_CONFIRM_MS - 20_000);
    await _whenRemovedWorktreeDeletionIdleForTests(projectPath);
    expect(told).toHaveLength(1);

    // Only one look was pending.
    fsControl.calls.length = 0;
    await passConfirmWait(projectPath);
    expect(fsControl.calls).toEqual([]);
  });

  it('still tells of a second copy refused while the first one waits', async () => {
    const { projectPath, copy, blockedPath, told } = makeRefusedCopy('EPERM');
    await openProject(projectPath);
    await vi.advanceTimersByTimeAsync(20_000);

    const laterCopy = makeCopy(projectPath, `43-${Date.now().toString(36)}-0a1b2c`, 1);
    const laterBlockedPath = path.join(laterCopy, 'locked');
    fs.mkdirSync(laterBlockedPath);
    fsControl.interceptors.readlink = (targetPath) => ([blockedPath, laterBlockedPath].includes(path.resolve(targetPath))
      ? Promise.reject(Object.assign(simulatedError('EPERM'), { syscall: 'readlink' }))
      : undefined);
    await openProject(projectPath);

    // The first copy's second look comes while the later one is still inside its own wait.
    await vi.advanceTimersByTimeAsync(12_000);
    await _whenRemovedWorktreeDeletionIdleForTests(projectPath);
    expect(told).toEqual([{ path: copy, blockedPath, reported: false }]);

    await passConfirmWait(projectPath);
    expect(told).toEqual([
      { path: copy, blockedPath, reported: false },
      { path: laterCopy, blockedPath: laterBlockedPath, reported: false },
    ]);
  });

  it('plans no second look when a stop lands while the failing walk is in flight', async () => {
    const { projectPath, blockedPath, told } = makeRefusedCopy('EPERM');
    const refusal = (): NodeJS.ErrnoException => Object.assign(simulatedError('EPERM'), { syscall: 'readlink' });
    const hold = createHold();
    let probes = 0;
    // The refused entry is alone in the walk's last batch, so no later batch can see the stop.
    fsControl.interceptors.readlink = (targetPath) => {
      if (path.resolve(targetPath) !== blockedPath) return undefined;
      probes += 1;
      return probes === 1 ? hold.released.then(() => Promise.reject(refusal())) : Promise.reject(refusal());
    };
    scheduleRemovedWorktreeDeletion(projectPath);
    await until(() => probes === 1, 'the walk to reach the refused entry');

    const stopping = track(stopRemovedWorktreeDeletion(projectPath));
    hold.release();
    await stopping.promise;
    fsControl.calls.length = 0;
    await passConfirmWait(projectPath);

    expect(fsControl.calls).toEqual([]);
    expect(told).toEqual([]);
  });

  it('starts the wait over when the second look is refused on a different entry', async () => {
    const { projectPath, copy, blockedPath, told } = makeRefusedCopy('EPERM');
    // Sorts after `out`, and is refused from the start too, so the first walk cannot delete it.
    const otherPath = path.join(copy, 'zzz', 'locked');
    fs.mkdirSync(otherPath, { recursive: true });
    const refuse = (...paths: string[]): void => {
      fsControl.interceptors.readlink = (targetPath) => (paths.includes(path.resolve(targetPath))
        ? Promise.reject(Object.assign(simulatedError('EPERM'), { syscall: 'readlink' }))
        : undefined);
    };
    refuse(blockedPath, otherPath);
    await openProject(projectPath);

    refuse(otherPath);
    await passConfirmWait(projectPath);
    expect(told).toEqual([]);

    await passConfirmWait(projectPath);
    expect(told).toEqual([{ path: copy, blockedPath: otherPath, reported: false }]);
  });

  it('tells of a file that can be read and not deleted', async () => {
    const { projectPath, copy, allow, told, reported } = makeRefusedCopy('EPERM');
    allow();
    const keptFile = path.join(copy, 'file-01.txt');
    fsControl.interceptors.unlink = (targetPath) => (path.resolve(targetPath) === keptFile
      ? Promise.reject(Object.assign(simulatedError('EPERM'), { syscall: 'unlink' }))
      : undefined);

    await openProject(projectPath);
    await passConfirmWait(projectPath);

    expect(told).toEqual([{ path: copy, blockedPath: keptFile, reported: false }]);
    expect(reported.mock.calls[0][1]).toEqual({ tags: { stage: 'removed_drain' }, detailTags: { blocked_by: 'no_delete' } });
  });

  it.each([
    ['a TypeError', () => new TypeError('a defect, not the filesystem')],
    ['one of Node\'s own ERR_ codes', () => simulatedError('ERR_INVALID_ARG_TYPE')],
  ])('reports %s once, tells nobody, and still deletes the next copy', async (_label, makeDefect) => {
    const { projectPath, copy, allow, told, reported } = makeRefusedCopy('EPERM');
    allow();
    const nextCopy = makeCopy(projectPath, 'z-next', 3);
    const defect = makeDefect();
    fsControl.interceptors.unlink = (targetPath) => (isWithin(copy, targetPath) ? Promise.reject(defect) : undefined);

    await openProject(projectPath);
    await passConfirmWait(projectPath);

    expect(fs.existsSync(nextCopy)).toBe(false);
    expect(reported.mock.calls).toEqual([[defect, { tags: { stage: 'removed_entry' }, level: 'warning' }]]);
    expect(told).toEqual([]);
  });
});

describe('a copy macOS access rules protect (the platform is stubbed, so it runs on any OS)', () => {
  /** A copy whose 'node_modules/locked' folder refuses rmdir until 'allow' is called, beside a link out of the copy. */
  function makeProtectedCopy(platform: NodeJS.Platform, code = 'EACCES'): {
    projectPath: string; copy: string; lockedPath: string; link: string; linkTarget: string; allow: () => void; told: unknown[]; reported: ReturnType<typeof vi.spyOn>;
  } {
    const projectPath = makeProject();
    const copy = makeCopy(projectPath, `42-${Date.now().toString(36)}-0a1b2c`, 3);
    const lockedPath = path.join(copy, 'node_modules', 'locked');
    fs.mkdirSync(lockedPath, { recursive: true });
    const linkTarget = path.join(scratch, 'outside');
    fs.mkdirSync(linkTarget);
    fs.writeFileSync(path.join(linkTarget, 'keep.txt'), 'keep\n');
    const link = path.join(copy, 'node_modules', 'link');
    fs.symlinkSync(linkTarget, link, realPlatform === 'win32' ? 'junction' : 'dir');
    let allowed = false;
    fsControl.interceptors.rmdir = (targetPath) => (!allowed && path.resolve(targetPath) === lockedPath
      ? Promise.reject(Object.assign(simulatedError(code), { syscall: 'rmdir', path: lockedPath }))
      : undefined);
    const told: unknown[] = [];
    setRemovedWorktreeLeftListener((folderLeft) => { told.push(folderLeft); });
    const reported = vi.spyOn(gitWorktreeReporter, 'report').mockImplementation(() => undefined);
    pretendPlatform(platform);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'], shouldAdvanceTime: true });
    return { projectPath, copy, lockedPath, link, linkTarget, allow: () => { allowed = true; }, told, reported };
  }

  /** Move the fake clock until the work is done, so no retry waits in real time. */
  async function settleOnFakeClock<T>(work: Promise<T>): Promise<T> {
    const tracked = track(work);
    while (!tracked.settled()) {
      await new Promise((resolve) => setImmediate(resolve));
      await vi.advanceTimersByTimeAsync(50);
    }
    return tracked.promise;
  }

  async function runDrain(projectPath: string): Promise<void> {
    scheduleRemovedWorktreeDeletion(projectPath);
    await settleOnFakeClock(_whenRemovedWorktreeDeletionIdleForTests(projectPath));
  }

  async function passConfirmWait(projectPath: string): Promise<void> {
    await vi.advanceTimersByTimeAsync(PAST_CONFIRM_MS);
    await settleOnFakeClock(_whenRemovedWorktreeDeletionIdleForTests(projectPath));
  }

  it('clears the rules on what is left of the copy once, and the copy goes', async () => {
    const { projectPath, copy, link, linkTarget, allow, told, reported } = makeProtectedCopy('darwin');
    let leftWhenCleared: string[] = [];
    execControl.answer = () => {
      leftWhenCleared = fs.readdirSync(copy, { recursive: true }).map(String).sort();
      allow();
    };

    await runDrain(projectPath);
    await passConfirmWait(projectPath);

    expect(fs.existsSync(copy)).toBe(false);
    expect(execControl.calls).toEqual([{
      file: '/usr/bin/find',
      args: ['-x', copy, '(', '-type', 'd', '-o', '-type', 'f', '-links', '1', ')', '-exec', '/bin/chmod', '-h', '-N', '{}', '+'],
      options: { timeout: expect.any(Number) },
    }]);
    // The link and the files went first, so the command met only the refused folder and its parent.
    expect(leftWhenCleared).toEqual(['node_modules', path.join('node_modules', 'locked')]);
    expect(callsWithin('readdir', link)).toEqual([]);
    expect(fs.readFileSync(path.join(linkTarget, 'keep.txt'), 'utf8')).toBe('keep\n');
    expect(told).toEqual([]);
    expect(reported).not.toHaveBeenCalled();
  });

  it('clears them when an earlier entry refused with EPERM, which the walk rejects with', async () => {
    const { projectPath, copy, allow } = makeProtectedCopy('darwin');
    execControl.answer = allow;
    // The copy's own files go before anything under node_modules, so this refusal comes first.
    const keptFile = path.join(copy, 'file-00.txt');
    fsControl.interceptors.unlink = (targetPath) => (path.resolve(targetPath) === keptFile
      ? Promise.reject(Object.assign(simulatedError('EPERM'), { syscall: 'unlink', path: keptFile }))
      : undefined);

    await runDrain(projectPath);

    expect(execControl.calls).toHaveLength(1);
    expect(fs.readdirSync(copy)).toEqual(['file-00.txt']);
  });

  it('clears them when only the copy\'s own folder refuses, which is in no entry the walk went on past', async () => {
    const { projectPath, copy, told } = makeProtectedCopy('darwin');
    let allowed = false;
    // Everything inside goes. Only the last rmdir, of the copy itself, is refused.
    fsControl.interceptors.rmdir = (targetPath) => (!allowed && path.resolve(targetPath) === copy
      ? Promise.reject(Object.assign(simulatedError('EACCES'), { syscall: 'rmdir', path: copy }))
      : undefined);
    execControl.answer = () => { allowed = true; };

    await runDrain(projectPath);

    expect(execControl.calls).toHaveLength(1);
    expect(fs.existsSync(copy)).toBe(false);
    expect(told).toEqual([]);
  });

  it('runs nothing when a code defect ends the walk after an EACCES', async () => {
    const { projectPath, copy, lockedPath, told, reported } = makeProtectedCopy('darwin');
    // Sorts after node_modules, so the walk meets it once the EACCES is recorded.
    const defectFile = path.join(copy, 'z-later', 'defect.txt');
    fs.mkdirSync(path.dirname(defectFile));
    fs.writeFileSync(defectFile, '\n');
    const defect = new TypeError('a defect, not the filesystem');
    fsControl.interceptors.unlink = (targetPath) =>
      (path.resolve(targetPath) === defectFile ? Promise.reject(defect) : undefined);

    await runDrain(projectPath);

    expect(callsOn('rmdir', lockedPath).length).toBeGreaterThan(0);
    expect(execControl.calls).toEqual([]);
    expect(reported.mock.calls).toEqual([[defect, { tags: { stage: 'removed_entry' }, level: 'warning' }]]);
    expect(told).toEqual([]);
  });

  it('a project delete clears them too', async () => {
    const { projectPath, copy, allow, reported } = makeProtectedCopy('darwin');
    execControl.answer = allow;

    await expect(settleOnFakeClock(deleteRemovedWorktreesNow(projectPath))).resolves.toBe(false);

    expect(fs.existsSync(copy)).toBe(false);
    expect(execControl.calls).toHaveLength(1);
    expect(reported).not.toHaveBeenCalled();
  });

  it.each([
    ['the rules were cleared', 'no_delete_cleared', () => undefined],
    ['clearing them failed', 'no_delete', () => { throw Object.assign(new Error('Command failed'), { code: 1 }); }],
  ])('tells the user once when the folder still will not go after %s, with one clear a pass', async (_label, blockedBy, answer) => {
    const { projectPath, copy, lockedPath, told, reported } = makeProtectedCopy('darwin');
    execControl.answer = answer;

    await runDrain(projectPath);
    expect(execControl.calls).toHaveLength(1);
    // The walk and the one after the clear.
    expect(callsOn('readdir', copy)).toHaveLength(2);
    await passConfirmWait(projectPath);

    expect(execControl.calls).toHaveLength(2);
    expect(told).toEqual([{ path: copy, blockedPath: lockedPath, reported: false }]);
    expect(reported).toHaveBeenCalledTimes(1);
    expect(reported.mock.calls[0][0]).toMatchObject({ code: 'EACCES', syscall: 'rmdir', path: lockedPath });
    expect(reported.mock.calls[0][1]).toEqual({ tags: { stage: 'removed_drain' }, detailTags: { blocked_by: blockedBy } });
  });

  it('runs nothing when a stop comes before the clear', async () => {
    const { projectPath, copy, told } = makeProtectedCopy('darwin');
    let batchesSeen = 0;
    _setRemovedWorktreeBatchHookForTests(async () => {
      batchesSeen += 1;
      // Two batches empty the copy and node_modules. The third ask is the one before the clear.
      if (batchesSeen === 3) shutdownControl.shuttingDown = true;
    });

    await runDrain(projectPath);

    expect(batchesSeen).toBe(3);
    expect(execControl.calls).toEqual([]);
    expect(fs.existsSync(copy)).toBe(true);
    expect(told).toEqual([]);
  });

  it.each([
    ['win32', 'EACCES'],
    ['linux', 'EACCES'],
    // Not an access rule: an immutable flag answers EPERM, and no clear ends it.
    ['darwin', 'EPERM'],
  ] as const)('runs nothing on %s for %s', async (platform, code) => {
    const { projectPath, copy } = makeProtectedCopy(platform, code);

    await runDrain(projectPath);

    expect(fs.existsSync(copy)).toBe(true);
    expect(execControl.calls).toEqual([]);
  });

  it('the walker alone never clears them: its other callers delete folders Kangentic did not set aside', async () => {
    const { copy } = makeProtectedCopy('darwin');

    await expect(settleOnFakeClock(deleteTreeWithoutFollowingLinks(copy, noStop))).rejects.toMatchObject({ code: 'EACCES' });

    expect(execControl.calls).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The tree walker
// ---------------------------------------------------------------------------

describe('the link-safe tree walker', () => {
  it('a failed batch ends the delete only after its siblings have settled', async () => {
    const tree = path.join(makeScratch(), 'tree');
    fs.mkdirSync(tree);
    const fileNames = ['file-0.txt', 'file-1.txt', 'file-2.txt', 'file-3.txt'];
    for (const fileName of fileNames) fs.writeFileSync(path.join(tree, fileName), '\n');
    const events: string[] = [];
    const siblingsMayFinish = createHold();
    fsControl.interceptors.unlink = (targetPath) => {
      const fileName = path.basename(targetPath);
      if (fileName === 'file-0.txt') return Promise.reject(simulatedError('EIO'));
      return (async () => {
        await siblingsMayFinish.released;
        await actualFs().promises.unlink(targetPath);
        events.push(`unlinked ${fileName}`);
      })();
    };

    const deletion = deleteTreeWithoutFollowingLinks(tree, noStop).then(
      () => 'resolved',
      (error: NodeJS.ErrnoException) => {
        events.push('delete rejected');
        return error.code;
      },
    );
    const tracked = track(deletion);
    // The failing unlink has rejected and the other three are pending.
    await until(() => callsWithin('unlink', tree).length === fileNames.length, 'all four unlinks to start');
    await settle();
    expect(tracked.settled()).toBe(false);
    expect(events).toEqual([]);

    siblingsMayFinish.release();
    expect(await deletion).toBe('EIO');
    expect(events.slice(0, 3).sort()).toEqual(['unlinked file-1.txt', 'unlinked file-2.txt', 'unlinked file-3.txt']);
    expect(events[3]).toBe('delete rejected');
    expect(fs.readdirSync(tree)).toEqual(['file-0.txt']);
  });

  /**
   * One entry that cannot be read, in the first batch, among more siblings than two
   * batches hold, a later folder and a link. Named so `readdir` visits it first.
   */
  function makeTreeWithDeniedEntry(): { tree: string; denied: string; link: string; linkTarget: string } {
    const base = makeScratch();
    const linkTarget = path.join(base, 'outside');
    fs.mkdirSync(linkTarget);
    fs.writeFileSync(path.join(linkTarget, 'keep.txt'), 'keep\n');
    const parent = path.join(base, 'tree', 'nested');
    const denied = path.join(parent, 'a-denied');
    fs.mkdirSync(denied, { recursive: true });
    fs.writeFileSync(path.join(denied, 'inner.txt'), '\n');
    const link = path.join(parent, 'b-link');
    fs.symlinkSync(linkTarget, link, realPlatform === 'win32' ? 'junction' : 'dir');
    writeNumberedFiles(parent, 20);
    fs.mkdirSync(path.join(parent, 'z-later', 'deeper'), { recursive: true });
    fs.writeFileSync(path.join(parent, 'z-later', 'deeper', 'last.txt'), '\n');
    fs.writeFileSync(path.join(base, 'tree', 'z-after.txt'), '\n');
    return { tree: path.join(base, 'tree'), denied, link, linkTarget };
  }

  function writeNumberedFiles(directory: string, fileCount: number): void {
    for (let fileIndex = 0; fileIndex < fileCount; fileIndex += 1) {
      fs.writeFileSync(path.join(directory, `file-${String(fileIndex).padStart(2, '0')}.txt`), '\n');
    }
  }

  it('a denied entry stays alone: every sibling, later batch and link goes, and the rejection names it', async () => {
    const { tree, denied, link, linkTarget } = makeTreeWithDeniedEntry();
    fsControl.interceptors.readlink = (targetPath) =>
      (path.resolve(targetPath) === path.resolve(denied) ? Promise.reject(simulatedError('EPERM')) : undefined);
    pretendPlatform('win32');
    let removedEntries = 0;

    await expect(deleteTreeWithoutFollowingLinks(tree, {
      beforeBatch: async () => true,
      onRemoved: () => { removedEntries += 1; },
    })).rejects.toMatchObject({ code: 'EPERM', path: denied });

    const parent = path.dirname(denied);
    expect(fs.readdirSync(tree)).toEqual(['nested']);
    expect(fs.readdirSync(parent)).toEqual(['a-denied']);
    expect(fs.existsSync(path.join(denied, 'inner.txt'))).toBe(true);
    // Never entered and never deleted: it may be a link into live code.
    expect(callsWithin('readdir', denied)).toEqual([]);
    expect(callsWithin('unlink', denied)).toEqual([]);
    expect(callsWithin('rmdir', denied)).toEqual([]);
    // Its parents cannot go, so nothing spends retries on them.
    expect(callsOn('rmdir', parent)).toEqual([]);
    expect(callsOn('rmdir', tree)).toEqual([]);
    // The link went as a link.
    expect(callsWithin('readdir', link)).toEqual([]);
    expect(fs.readFileSync(path.join(linkTarget, 'keep.txt'), 'utf8')).toBe('keep\n');
    // The link, 20 files, last.txt, deeper, z-later and z-after.txt.
    expect(removedEntries).toBe(25);
  });

  it('a folder whose rmdir is refused stays, and the folders after it still go', async () => {
    const tree = path.join(makeScratch(), 'tree');
    const refused = path.join(tree, 'a-refused');
    fs.mkdirSync(refused, { recursive: true });
    fs.writeFileSync(path.join(refused, 'inner.txt'), '\n');
    // More folders than one batch holds, so some are only listed after the refusal.
    for (let folderIndex = 0; folderIndex < 10; folderIndex += 1) {
      const later = path.join(tree, `b-later-${String(folderIndex).padStart(2, '0')}`);
      fs.mkdirSync(later);
      fs.writeFileSync(path.join(later, 'inner.txt'), '\n');
    }
    fsControl.interceptors.rmdir = (targetPath) =>
      (path.resolve(targetPath) === path.resolve(refused)
        ? Promise.reject(Object.assign(simulatedError('EPERM'), { syscall: 'rmdir', path: refused }))
        : undefined);
    pretendPlatform('win32');

    await expect(deleteTreeWithoutFollowingLinks(tree, noStop)).rejects.toMatchObject({ code: 'EPERM', path: refused });

    expect(fs.readdirSync(tree)).toEqual(['a-refused']);
  });

  it('a stop after a failed entry still stops, and answers stopped', async () => {
    const tree = path.join(makeScratch(), 'tree');
    fs.mkdirSync(tree);
    writeNumberedFiles(tree, 20);
    fsControl.interceptors.unlink = (targetPath) =>
      (path.basename(targetPath) === 'file-00.txt' ? Promise.reject(simulatedError('EIO')) : undefined);
    let batchesSeen = 0;

    await expect(deleteTreeWithoutFollowingLinks(tree, {
      beforeBatch: async () => { batchesSeen += 1; return batchesSeen < 2; },
      onRemoved: () => undefined,
    })).resolves.toBe('stopped');

    // The first batch's other 7 files went, and nothing after the stop.
    expect(fs.readdirSync(tree)).toHaveLength(13);
  });

  it('an error that is not the filesystem\'s ends the walk at once', async () => {
    const tree = path.join(makeScratch(), 'tree');
    fs.mkdirSync(tree);
    writeNumberedFiles(tree, 20);
    const defect = new TypeError('a defect, not the filesystem');
    fsControl.interceptors.unlink = (targetPath) =>
      (path.basename(targetPath) === 'file-00.txt' ? Promise.reject(defect) : undefined);

    await expect(deleteTreeWithoutFollowingLinks(tree, noStop)).rejects.toBe(defect);

    expect(fs.readdirSync(tree)).toHaveLength(13);
  });

  it('tries a held entry once when three before it have used up their retries', async () => {
    const tree = path.join(makeScratch(), 'tree');
    // One entry per folder, so they fail one after another and not in one batch.
    const heldFiles = ['a', 'b', 'c', 'd', 'e'].map((name) => path.join(tree, name, 'held.txt'));
    for (const heldFile of heldFiles) {
      fs.mkdirSync(path.dirname(heldFile), { recursive: true });
      fs.writeFileSync(heldFile, '\n');
    }
    fsControl.interceptors.unlink = () => Promise.reject(simulatedError('EBUSY'));

    await expect(deleteTreeWithoutFollowingLinks(tree, noStop)).rejects.toMatchObject({ code: 'EBUSY' });

    // The first try and three retries, then a single try each.
    expect(heldFiles.map((heldFile) => callsOn('unlink', heldFile).length)).toEqual([4, 4, 4, 1, 1]);
  });

  it.skipIf(process.platform !== 'win32')('a folder Windows really denies stays alone, with its rights untouched', async () => {
    const { tree, denied } = makeTreeWithDeniedEntry();
    // No inherited rights and none of its own: the shape Sentry DESKTOP-86 met.
    execFileSync('icacls', [denied, '/inheritance:r'], { stdio: 'pipe', windowsHide: true });
    try {
      await expect(deleteTreeWithoutFollowingLinks(tree, noStop))
        .rejects.toMatchObject({ code: 'EPERM', syscall: 'readlink', path: denied });
      expect(fs.readdirSync(tree)).toEqual(['nested']);
      expect(fs.readdirSync(path.dirname(denied))).toEqual(['a-denied']);
      expect(() => fs.readdirSync(denied)).toThrow(/EPERM/);
    } finally {
      execFileSync('icacls', [denied, '/reset'], { stdio: 'pipe', windowsHide: true });
    }
    expect(fs.readdirSync(denied)).toEqual(['inner.txt']);
  });

  describe('on Windows (the platform is stubbed, so it runs on any OS)', () => {
    // Each test builds its tree first and only then stubs the platform, so
    // nothing but the walker sees it.
    it('a read-only file whose unlink says EPERM gets chmod 0o666 and is unlinked again', async () => {
      const tree = path.join(makeScratch(), 'tree');
      fs.mkdirSync(tree);
      const lockedFile = path.join(tree, 'locked.txt');
      fs.writeFileSync(lockedFile, '\n');
      let attempts = 0;
      fsControl.interceptors.unlink = (targetPath) => {
        if (path.resolve(targetPath) !== path.resolve(lockedFile)) return undefined;
        attempts += 1;
        return attempts === 1 ? Promise.reject(simulatedError('EPERM')) : undefined;
      };
      pretendPlatform('win32');

      await expect(deleteTreeWithoutFollowingLinks(tree, noStop)).resolves.toBe('deleted');

      expect(fs.existsSync(tree)).toBe(false);
      const chmods = callsOn('chmod', lockedFile);
      expect(chmods).toHaveLength(1);
      expect(chmods[0].extraArguments).toEqual([0o666]);
      // The attribute is cleared before the second unlink, not after it.
      const unlinkIndexes = fsControl.calls
        .map((call, index) => (call.operation === 'unlink' && call.target === path.resolve(lockedFile) ? index : -1))
        .filter((index) => index >= 0);
      expect(unlinkIndexes).toHaveLength(2);
      expect(fsControl.calls.indexOf(chmods[0])).toBeGreaterThan(unlinkIndexes[0]);
      expect(fsControl.calls.indexOf(chmods[0])).toBeLessThan(unlinkIndexes[1]);
    });

    it('a directory link whose unlink says EPERM is removed with rmdir, and what it points at survives', async () => {
      const base = makeScratch();
      const target = path.join(base, 'outside');
      fs.mkdirSync(target);
      fs.writeFileSync(path.join(target, 'keep.txt'), 'keep\n');
      const tree = path.join(base, 'tree');
      fs.mkdirSync(tree);
      const link = path.join(tree, 'linked');
      fs.symlinkSync(target, link, realPlatform === 'win32' ? 'junction' : 'dir');
      // Every time, as on a Node that refuses to unlink a directory link.
      fsControl.interceptors.unlink = (targetPath) =>
        (path.resolve(targetPath) === path.resolve(link) ? Promise.reject(simulatedError('EPERM')) : undefined);
      // A real rmdir on a POSIX symlink says ENOTDIR, so there the link goes by unlink.
      fsControl.interceptors.rmdir = (targetPath) =>
        (realPlatform !== 'win32' && path.resolve(targetPath) === path.resolve(link)
          ? actualFs().promises.unlink(targetPath)
          : undefined);
      pretendPlatform('win32');

      await expect(deleteTreeWithoutFollowingLinks(tree, noStop)).resolves.toBe('deleted');

      expect(callsOn('rmdir', link)).toHaveLength(1);
      expect(fs.existsSync(tree)).toBe(false);
      expect(fs.readFileSync(path.join(target, 'keep.txt'), 'utf8')).toBe('keep\n');
      expect(callsWithin('readdir', link)).toEqual([]);
    });

    it('an entry lstat calls a directory is not entered when readlink cannot say whether it is a link', async () => {
      const tree = path.join(makeScratch(), 'tree');
      const ambiguous = path.join(tree, 'ambiguous');
      fs.mkdirSync(ambiguous, { recursive: true });
      fs.writeFileSync(path.join(ambiguous, 'inner.txt'), '\n');
      // Only the probed entry: every other directory answers EINVAL natively.
      fsControl.interceptors.readlink = (targetPath) =>
        (path.resolve(targetPath) === path.resolve(ambiguous) ? Promise.reject(simulatedError('EACCES')) : undefined);
      pretendPlatform('win32');

      await expect(deleteTreeWithoutFollowingLinks(tree, noStop)).rejects.toMatchObject({ code: 'EACCES' });

      expect(callsWithin('readdir', ambiguous)).toEqual([]);
      expect(callsWithin('unlink', ambiguous)).toEqual([]);
      expect(fs.existsSync(path.join(ambiguous, 'inner.txt'))).toBe(true);
    });

    it('an entry lstat calls a directory is entered as a real directory when readlink says EINVAL', async () => {
      const tree = path.join(makeScratch(), 'tree');
      const ordinary = path.join(tree, 'ordinary');
      fs.mkdirSync(ordinary, { recursive: true });
      fs.writeFileSync(path.join(ordinary, 'inner.txt'), '\n');
      fsControl.interceptors.readlink = (targetPath) =>
        (path.resolve(targetPath) === path.resolve(ordinary) ? Promise.reject(simulatedError('EINVAL')) : undefined);
      pretendPlatform('win32');

      await expect(deleteTreeWithoutFollowingLinks(tree, noStop)).resolves.toBe('deleted');

      expect(callsWithin('readdir', ordinary).length).toBeGreaterThan(0);
      expect(fs.existsSync(tree)).toBe(false);
    });
  });

  describe('on macOS and Linux', () => {
    const cannotShowReadOnlyParent = process.platform === 'win32' || process.getuid?.() === 0;

    // Windows has no read-only bit on a directory, and root ignores it: both
    // would pass without the walker doing anything.
    it.skipIf(cannotShowReadOnlyParent)('a read-only directory inside a copy is made writable once, and the whole copy goes', async () => {
      const projectPath = makeProject();
      const copy = path.join(removedWorktreesRootFor(projectPath), 'read-only-parent-copy');
      // Go's module cache is the real case: a 0o555 directory holding files and folders.
      const readOnlyDirectory = path.join(copy, 'module-cache');
      fs.mkdirSync(path.join(readOnlyDirectory, 'empty-subdirectory'), { recursive: true });
      fs.writeFileSync(path.join(readOnlyDirectory, 'file.txt'), '\n');
      fs.chmodSync(readOnlyDirectory, 0o555);
      readOnlyDirectories.push(readOnlyDirectory);

      await expect(deleteTreeWithoutFollowingLinks(copy, noStop)).resolves.toBe('deleted');

      expect(fs.existsSync(copy)).toBe(false);
    });

    it.skipIf(cannotShowReadOnlyParent)('a folder that cannot be listed stays alone, and its mode is not changed', async () => {
      const tree = path.join(makeScratch(), 'tree');
      const denied = path.join(tree, 'a-denied');
      fs.mkdirSync(denied, { recursive: true });
      fs.writeFileSync(path.join(denied, 'inner.txt'), '\n');
      writeNumberedFiles(tree, 20);
      fs.chmodSync(denied, 0o000);
      readOnlyDirectories.push(denied);

      await expect(deleteTreeWithoutFollowingLinks(tree, noStop)).rejects.toMatchObject({ code: 'EACCES', path: denied });

      expect(fs.readdirSync(tree)).toEqual(['a-denied']);
      expect(fs.statSync(denied).mode & 0o777).toBe(0);
    });
  });

  describe('the root of a delete on Linux (the platform is stubbed, so it runs on any OS)', () => {
    // The root's parent is outside the tree: a project delete's is the user's own
    // project folder, whose mode is not the walker's to change. The real read-only
    // parent is in remove-folder-within-budget.test.ts, which only POSIX can run.
    it('an EACCES on the root rmdir is thrown, and no chmod runs on the root or its parent', async () => {
      const parent = path.join(makeScratch(), 'project');
      const tree = path.join(parent, '.kangentic');
      fs.mkdirSync(tree, { recursive: true });
      fs.writeFileSync(path.join(tree, 'config.json'), '{}\n');
      fsControl.interceptors.rmdir = (targetPath) =>
        (path.resolve(targetPath) === path.resolve(tree) ? Promise.reject(simulatedError('EACCES')) : undefined);
      pretendPlatform('linux');

      await expect(deleteTreeWithoutFollowingLinks(tree, noStop)).rejects.toMatchObject({ code: 'EACCES' });

      expect(callsOn('chmod', parent)).toEqual([]);
      expect(callsOn('chmod', tree)).toEqual([]);
      expect(callsOn('rmdir', tree).length).toBeGreaterThan(0);
    });
  });
});

// ---------------------------------------------------------------------------
// The name check
// ---------------------------------------------------------------------------

describe('assertRemovedWorktreeEntry', () => {
  it('accepts a direct child whose name starts with two dots, and still refuses .., the root and a nested path', () => {
    // Path arithmetic only: nothing here touches the disk.
    const projectPath = path.join(os.tmpdir(), 'kangentic-removed-entry-check', 'project');
    const root = removedWorktreesRootFor(projectPath);

    expect(() => assertRemovedWorktreeEntry(projectPath, path.join(root, '..foo'))).not.toThrow();
    expect(() => assertRemovedWorktreeEntry(projectPath, path.join(root, '...hidden'))).not.toThrow();

    expect(() => assertRemovedWorktreeEntry(projectPath, path.join(root, '..'))).toThrow(/not a direct child/);
    expect(() => assertRemovedWorktreeEntry(projectPath, root)).toThrow(/not a direct child/);
    expect(() => assertRemovedWorktreeEntry(projectPath, path.join(root, '..foo', 'inner'))).toThrow(/not a direct child/);
    expect(() => assertRemovedWorktreeEntry(projectPath, path.join(root, '..', 'sibling'))).toThrow(/not a direct child/);
  });
});
