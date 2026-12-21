/**
 * Unit tests for probePendingChanges -- the Done-move probe that reports
 * uncommitted files, at-risk local-only commits (gated on the repo having a
 * remote AND on the move force-deleting the branch), and the worktree's live
 * HEAD branch. The merge/remote-aware commit count itself lives in
 * countLocalOnlyCommits (covered by local-only-commits.test.ts) and is mocked
 * here so the probe's policy is tested in isolation.
 */
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// The probe builds a gitAt client and calls status() / raw(['remote']).
const mockGit = {
  status: vi.fn<() => Promise<{ files: unknown[] }>>(),
  raw: vi.fn<(args: string[]) => Promise<string>>(),
};

vi.mock('../../src/main/git/git-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/git-client')>()),
  gitAt: vi.fn(() => mockGit),
}));

// currentBranch comes from readWorktreeHead; mock it directly so the probe
// tests don't need a real repo for HEAD resolution.
const mockReadWorktreeHead = vi.fn<(path: string) => Promise<{ branch: string | null; sha: string | null }>>();
vi.mock('../../src/main/git/worktree-head', () => ({
  readWorktreeHead: (path: string) => mockReadWorktreeHead(path),
}));

// The probe refreshes remote-tracking refs before counting. Mock it so the unit
// tests don't spawn a real fetch (the helper is covered in fetch-throttle.test.ts).
const mockFetchAllRemotesIfStale = vi.fn<(checkPath: string, options?: { nonInteractive?: boolean }) => Promise<void>>();
vi.mock('../../src/main/git/fetch-throttle', () => ({
  fetchAllRemotesIfStale: (checkPath: string, options?: { nonInteractive?: boolean }) => mockFetchAllRemotesIfStale(checkPath, options),
}));

// The merge/remote-aware count is mocked so the probe's autoCleanup policy is
// tested in isolation (the count's own logic is in local-only-commits.test.ts).
const mockCountLocalOnlyCommits = vi.fn<(checkPath: string, pr?: PrMergeContext, branch?: LocalBranch) => Promise<number>>();
vi.mock('../../src/main/git/local-only-commits', () => ({
  countLocalOnlyCommits: (...args: Parameters<typeof mockCountLocalOnlyCommits>) => mockCountLocalOnlyCommits(...args),
}));

// git-diff.ts imports these at module scope; stub them so the import resolves
// without Electron or real git wiring. One case reads a registered handler off
// the ipcMain stub.
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), on: vi.fn() } }));
vi.mock('../../src/main/git/diff-service', () => ({ DiffService: class {} }));
vi.mock('../../src/main/git/diff-watcher', () => ({ DiffWatcher: class {} }));

import { ipcMain } from 'electron';
import { probeKeptBranch, probePendingChanges, registerGitDiffHandlers } from '../../src/main/ipc/handlers/git-diff';
import { IPC } from '../../src/shared/ipc-channels';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { GitPendingChangesInput } from '../../src/shared/types';
import type { LocalBranch, PrMergeContext } from '../../src/main/git/local-only-commits';
import { setRemoteWorktreeResolver } from '../../src/main/git/remote-worktree';
import type { RemoteWorktreeBackend } from '../../src/main/git/remote-worktree';
import { setRemoteGitResolver, type RemoteGitRunner } from '../../src/main/git/remote-git';

describe('probePendingChanges for a worktree on an SSH host', () => {
  const projectPath = process.platform === 'win32' ? 'C:\\Users\\dev\\remote-project' : '/home/dev/remote-project';
  const hostWorktree = path.join(projectPath, '.kangentic', 'worktrees', '7');
  const pendingChanges = vi.fn<RemoteWorktreeBackend['pendingChanges']>();

  beforeEach(() => {
    vi.clearAllMocks();
    setRemoteWorktreeResolver((requestedPath) => (requestedPath === projectPath
      ? ({ pendingChanges } as unknown as RemoteWorktreeBackend)
      : null));
  });

  afterEach(() => {
    setRemoteWorktreeResolver(null);
  });

  it('reports the host git count and branch, and runs no local git', async () => {
    pendingChanges.mockResolvedValue({ uncommittedFileCount: 3, currentBranch: 'feat/on-host' });

    const result = await probePendingChanges(hostWorktree, { owner: { id: 'task-1', branch: 'feat/on-host' } });

    expect(pendingChanges).toHaveBeenCalledWith(hostWorktree, { id: 'task-1', branch: 'feat/on-host' });
    expect(result).toEqual({ hasPendingChanges: true, uncommittedFileCount: 3, unpushedCommitCount: 0, currentBranch: 'feat/on-host' });
    expect(mockGit.status).not.toHaveBeenCalled();
    expect(mockReadWorktreeHead).not.toHaveBeenCalled();
  });

  it('reports no pending changes when the host counts zero', async () => {
    pendingChanges.mockResolvedValue({ uncommittedFileCount: 0, currentBranch: 'feat/on-host' });

    const result = await probePendingChanges(hostWorktree);

    expect(result.hasPendingChanges).toBe(false);
    expect(result.uncommittedFileCount).toBe(0);
  });

  it('assumes there are changes when the host cannot answer, so a Done move never force-removes it', async () => {
    pendingChanges.mockRejectedValue(new Error('host unreachable'));

    const result = await probePendingChanges(hostWorktree);

    expect(result).toEqual({ hasPendingChanges: true, uncommittedFileCount: 0, unpushedCommitCount: 0, currentBranch: null });
    expect(mockGit.status).not.toHaveBeenCalled();
  });
});

describe('probePendingChanges for a folder on an SSH host that is no host worktree', () => {
  afterEach(() => {
    setRemoteGitResolver(null);
  });

  it('assumes there are changes and asks no git, on this computer or on the host', async () => {
    // The folder here is an empty stand-in. A status read from it, or a clean answer
    // taken from the mock below, would tell a Done move there is nothing to lose.
    vi.clearAllMocks();
    const runOnHost = vi.fn<RemoteGitRunner['run']>();
    setRemoteGitResolver(() => ({ run: runOnHost } as unknown as RemoteGitRunner));
    mockGit.status.mockResolvedValue({ files: [] });
    mockGit.raw.mockResolvedValue('');

    const result = await probePendingChanges('/mock/remote-project');

    expect(result).toEqual({ hasPendingChanges: true, uncommittedFileCount: 0, unpushedCommitCount: 0, currentBranch: null });
    expect(mockGit.status).not.toHaveBeenCalled();
    expect(runOnHost).not.toHaveBeenCalled();
  });
});

describe('probeKeptBranch', () => {
  const branch: LocalBranch = { name: 'feat/work', baseBranch: 'develop' };
  const CLEAN = { hasPendingChanges: false, uncommittedFileCount: 0, unpushedCommitCount: 0, currentBranch: null };
  let refs = '';
  let remotes = '';

  beforeEach(() => {
    vi.clearAllMocks();
    refs = 'refs/heads/feat/work\n';
    remotes = 'origin\n';
    mockGit.raw.mockImplementation(async (args) => (args[0] === 'for-each-ref' ? refs : remotes));
    mockFetchAllRemotesIfStale.mockResolvedValue(undefined);
    mockCountLocalOnlyCommits.mockResolvedValue(2);
  });

  afterEach(() => {
    setRemoteGitResolver(null);
  });

  it('counts the branch from the project folder, after a fetch that asks nobody to sign in', async () => {
    const result = await probeKeptBranch('/mock/project', branch, { nonInteractive: true, prNumber: 7 });

    expect(result).toEqual({ ...CLEAN, hasPendingChanges: true, unpushedCommitCount: 2 });
    expect(mockCountLocalOnlyCommits).toHaveBeenCalledWith('/mock/project', expect.objectContaining({ prNumber: 7 }), branch);
    expect(mockFetchAllRemotesIfStale).toHaveBeenCalledWith('/mock/project', { nonInteractive: true });
    // The project folder's own files are no part of the task.
    expect(mockGit.status).not.toHaveBeenCalled();
  });

  it('finds nothing to lose when every commit is safe', async () => {
    mockCountLocalOnlyCommits.mockResolvedValue(0);

    expect(await probeKeptBranch('/mock/project', branch)).toEqual(CLEAN);
  });

  it('finds nothing to lose when the branch is gone, even with one under its name', async () => {
    refs = 'refs/heads/feat/work/nested\n';

    expect(await probeKeptBranch('/mock/project', branch)).toEqual(CLEAN);
    expect(mockCountLocalOnlyCommits).not.toHaveBeenCalled();
  });

  it('skips the count in a repository with no remote, as the worktree probe does', async () => {
    remotes = '';

    expect(await probeKeptBranch('/mock/project', branch)).toEqual(CLEAN);
    expect(mockCountLocalOnlyCommits).not.toHaveBeenCalled();
  });

  it.each(['the folder', 'the count'])('assumes there are commits when git cannot read %s', async (failing) => {
    if (failing === 'the folder') mockGit.raw.mockRejectedValue(new Error('not a repository'));
    else mockCountLocalOnlyCommits.mockRejectedValue(new Error('bad revision'));

    expect(await probeKeptBranch('/mock/project', branch)).toEqual({ ...CLEAN, hasPendingChanges: true });
  });

  it('asks nothing of a project on an SSH host, whose branches no launch deletes', async () => {
    setRemoteGitResolver(() => ({ run: vi.fn() } as unknown as RemoteGitRunner));

    expect(await probeKeptBranch('/mock/remote-project', branch)).toEqual(CLEAN);
    expect(mockGit.raw).not.toHaveBeenCalled();
  });
});

describe('probePendingChanges', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockGit.status.mockResolvedValue({ files: [] });
    mockGit.raw.mockResolvedValue('');
    mockReadWorktreeHead.mockResolvedValue({ branch: 'feat/work', sha: 'abc123' });
    mockFetchAllRemotesIfStale.mockResolvedValue(undefined);
    mockCountLocalOnlyCommits.mockResolvedValue(0);
  });

  it('counts uncommitted files from git status', async () => {
    mockGit.status.mockResolvedValue({ files: [{}, {}, {}] });

    const result = await probePendingChanges('/mock/worktree');

    expect(result.uncommittedFileCount).toBe(3);
    expect(result.hasPendingChanges).toBe(true);
  });

  it('reports the live HEAD branch', async () => {
    mockReadWorktreeHead.mockResolvedValue({ branch: 'feat/renamed', sha: 'deadbeef' });

    const result = await probePendingChanges('/mock/worktree');

    expect(result.currentBranch).toBe('feat/renamed');
  });

  it('returns null currentBranch on a detached HEAD', async () => {
    mockReadWorktreeHead.mockResolvedValue({ branch: null, sha: 'detached00' });

    const result = await probePendingChanges('/mock/worktree');

    expect(result.currentBranch).toBeNull();
  });

  it('skips the commit count entirely when the repo has no remotes', async () => {
    mockGit.raw.mockResolvedValue('');

    const result = await probePendingChanges('/mock/worktree');

    // The count must never run with no remotes (rev-list would count all history).
    expect(mockCountLocalOnlyCommits).not.toHaveBeenCalled();
    // With no remote there is nothing to refresh, so no fetch is attempted.
    expect(mockFetchAllRemotesIfStale).not.toHaveBeenCalled();
    expect(result.unpushedCommitCount).toBe(0);
  });

  it('counts local-only commits when a remote exists and autoCleanup is on', async () => {
    mockGit.raw.mockResolvedValue('origin\n');
    mockCountLocalOnlyCommits.mockResolvedValue(4);

    const result = await probePendingChanges('/mock/worktree', { autoCleanup: true });

    expect(result.unpushedCommitCount).toBe(4);
    expect(result.hasPendingChanges).toBe(true);
  });

  it('counts local-only commits when autoCleanup is omitted', async () => {
    mockGit.raw.mockResolvedValue('origin\n');
    mockCountLocalOnlyCommits.mockResolvedValue(2);

    const result = await probePendingChanges('/mock/worktree');

    expect(result.unpushedCommitCount).toBe(2);
    expect(result.hasPendingChanges).toBe(true);
  });

  it('does not warn about local-only commits with autoCleanup off', async () => {
    mockGit.raw.mockResolvedValue('origin\n');
    mockCountLocalOnlyCommits.mockResolvedValue(5);

    const result = await probePendingChanges('/mock/worktree', { autoCleanup: false });

    expect(result.unpushedCommitCount).toBe(0);
    expect(result.hasPendingChanges).toBe(false);
  });

  it('still warns about uncommitted files with autoCleanup off', async () => {
    mockGit.status.mockResolvedValue({ files: [{}] });
    mockGit.raw.mockResolvedValue('origin\n');
    mockCountLocalOnlyCommits.mockResolvedValue(3);

    const result = await probePendingChanges('/mock/worktree', { autoCleanup: false });

    expect(result.uncommittedFileCount).toBe(1);
    expect(result.unpushedCommitCount).toBe(0);
    expect(result.hasPendingChanges).toBe(true);
  });

  it('forwards autoCleanup / prNumber / prState into the count', async () => {
    mockGit.raw.mockResolvedValue('origin\n');

    await probePendingChanges('/mock/worktree', { autoCleanup: true, prNumber: 7, prState: 'open' });

    expect(mockCountLocalOnlyCommits).toHaveBeenCalledWith('/mock/worktree', { prNumber: 7, prState: 'open' });
  });

  // #1369: without the URL, a PR in another repository has its number looked up
  // here, and an unrelated merged PR would hide commits that exist only here.
  it('the pending-changes handler hands the PR URL through to the count', async () => {
    mockGit.raw.mockResolvedValue('origin\n');
    registerGitDiffHandlers({ diffWatcher: { subscribe: vi.fn() }, mainWindow: null } as unknown as IpcContext);
    const registration = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === IPC.GIT_CHECK_PENDING_CHANGES);
    const handler = registration?.[1] as (event: unknown, input: GitPendingChangesInput) => Promise<unknown>;
    const prUrl = 'https://github.com/other-org/other-repo/pull/7';

    await handler({}, { checkPath: '/mock/worktree', autoCleanup: true, prNumber: 7, prState: 'open', prUrl });

    expect(mockCountLocalOnlyCommits).toHaveBeenCalledWith('/mock/worktree', { prNumber: 7, prState: 'open', prUrl, prHeadShas: null });
  });

  it('refreshes remote-tracking refs before counting', async () => {
    mockGit.raw.mockResolvedValue('origin\n');

    await probePendingChanges('/mock/worktree', { autoCleanup: true });

    expect(mockFetchAllRemotesIfStale).toHaveBeenCalledWith('/mock/worktree', undefined);
    // The fetch must complete before the count, otherwise it still reads stale
    // refs. invocationCallOrder is monotonic across all mocks.
    const fetchOrder = mockFetchAllRemotesIfStale.mock.invocationCallOrder[0];
    const countOrder = mockCountLocalOnlyCommits.mock.invocationCallOrder[0];
    expect(fetchOrder).toBeLessThan(countOrder);
  });

  it('counts zero unpushed commits when the count fails', async () => {
    mockGit.raw.mockResolvedValue('origin\n');
    mockCountLocalOnlyCommits.mockRejectedValue(new Error('unknown revision HEAD'));

    const result = await probePendingChanges('/mock/worktree', { autoCleanup: true });

    expect(result.unpushedCommitCount).toBe(0);
  });

  it('reports no pending changes for a clean worktree with no remotes', async () => {
    mockGit.status.mockResolvedValue({ files: [] });
    mockGit.raw.mockResolvedValue('');

    const result = await probePendingChanges('/mock/worktree');

    expect(result.hasPendingChanges).toBe(false);
    expect(result.uncommittedFileCount).toBe(0);
    expect(result.unpushedCommitCount).toBe(0);
  });

  it('returns a safe default when git status throws', async () => {
    mockGit.status.mockRejectedValue(new Error('not a git repository'));

    const result = await probePendingChanges('/mock/worktree');

    expect(result).toEqual({
      hasPendingChanges: true,
      uncommittedFileCount: 0,
      unpushedCommitCount: 0,
      currentBranch: null,
    });
  });

  // -------------------------------------------------------------------------
  // Outer-catch branches: failures that happen AFTER status() succeeds.
  //
  // The outer try/catch in probePendingChanges is structured so that any
  // exception thrown after `git.status()` (e.g. from readWorktreeHead or
  // git.getRemotes) still lands in the same catch block and returns the safe
  // default. These tests confirm that the fallback fires for post-status
  // failures, not just for the status() call itself.
  // -------------------------------------------------------------------------

  it('returns a safe default when the remote listing rejects after status() succeeds', async () => {
    mockGit.status.mockResolvedValue({ files: [{}] });
    mockGit.raw.mockRejectedValue(new Error('could not read git config'));

    const result = await probePendingChanges('/mock/worktree');

    expect(result).toEqual({
      hasPendingChanges: true,
      uncommittedFileCount: 0,
      unpushedCommitCount: 0,
      currentBranch: null,
    });
  });

  it('fetches without prompts only when asked to, so the desktop can still sign in', async () => {
    mockGit.raw.mockResolvedValue('origin\n');

    await probePendingChanges('/mock/worktree', { nonInteractive: true });
    expect(mockFetchAllRemotesIfStale).toHaveBeenLastCalledWith('/mock/worktree', { nonInteractive: true });

    await probePendingChanges('/mock/worktree', { autoCleanup: true });
    expect(mockFetchAllRemotesIfStale).toHaveBeenLastCalledWith('/mock/worktree', undefined);
  });

  it('returns the safe default if the freshness fetch rejects unexpectedly', async () => {
    // fetchAllRemotesIfStale is contracted to never reject, but the call site
    // sits outside the inner count try so that if it ever did, the outer catch
    // (safe default) fires rather than a false 0 count. This locks that
    // placement against future refactors.
    mockGit.raw.mockResolvedValue('origin\n');
    mockFetchAllRemotesIfStale.mockRejectedValue(new Error('unexpected fetch failure'));

    const result = await probePendingChanges('/mock/worktree', { autoCleanup: true });

    expect(result).toEqual({
      hasPendingChanges: true,
      uncommittedFileCount: 0,
      unpushedCommitCount: 0,
      currentBranch: null,
    });
  });

  it('returns a safe default when readWorktreeHead rejects after status() succeeds', async () => {
    mockGit.status.mockResolvedValue({ files: [] });
    mockReadWorktreeHead.mockRejectedValue(new Error('unexpected read failure'));

    const result = await probePendingChanges('/mock/worktree');

    expect(result).toEqual({
      hasPendingChanges: true,
      uncommittedFileCount: 0,
      unpushedCommitCount: 0,
      currentBranch: null,
    });
  });
});
