/**
 * The `git:checkPendingChanges` handler hands the renderer's PR head shas to
 * the local-only count after filtering them (`pendingChangesHeadShas`). The
 * count runs one `rev-parse` per sha, so a non-array, a non-string or a string
 * that is no sha must never reach it, and a task's two stored heads are all it
 * may carry.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockGit = {
  status: vi.fn<() => Promise<{ files: unknown[] }>>(),
  raw: vi.fn<(args: string[]) => Promise<string>>(),
};
vi.mock('../../src/main/git/git-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/git-client')>()),
  gitAt: vi.fn(() => mockGit),
}));

const mockReadWorktreeHead = vi.fn<(path: string) => Promise<{ branch: string | null; sha: string | null }>>();
vi.mock('../../src/main/git/worktree-head', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/worktree-head')>()),
  readWorktreeHead: (path: string) => mockReadWorktreeHead(path),
}));
vi.mock('../../src/main/git/fetch-throttle', () => ({ fetchAllRemotesIfStale: vi.fn(async () => undefined) }));

const mockCountLocalOnlyCommits = vi.fn<(checkPath: string, pr?: { prHeadShas?: readonly string[] | null }) => Promise<number>>();
vi.mock('../../src/main/git/local-only-commits', () => ({
  countLocalOnlyCommits: (checkPath: string, pr?: { prHeadShas?: readonly string[] | null }) => mockCountLocalOnlyCommits(checkPath, pr),
}));

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), on: vi.fn() } }));
vi.mock('../../src/main/git/diff-service', () => ({ DiffService: class {} }));
vi.mock('../../src/main/git/diff-watcher', () => ({ DiffWatcher: class {} }));

import { ipcMain } from 'electron';
import { registerGitDiffHandlers } from '../../src/main/ipc/handlers/git-diff';
import { IPC } from '../../src/shared/ipc-channels';
import type { IpcContext } from '../../src/main/ipc/ipc-context';

type PendingHandler = (event: unknown, input: Record<string, unknown>) => Promise<unknown>;

const FULL_SHA = 'a'.repeat(40);
const OTHER_FULL_SHA = 'b'.repeat(40);
const THIRD_SHA = 'c'.repeat(40);

let handler: PendingHandler;

async function headShasReachingTheCount(prHeadShas: unknown): Promise<readonly string[] | null | undefined> {
  mockCountLocalOnlyCommits.mockClear();
  await handler({}, { checkPath: '/mock/worktree', autoCleanup: true, prNumber: 7, prState: 'open', prHeadShas });
  expect(mockCountLocalOnlyCommits).toHaveBeenCalledTimes(1);
  return mockCountLocalOnlyCommits.mock.calls[0][1]?.prHeadShas;
}

beforeEach(() => {
  vi.mocked(ipcMain.handle).mockClear();
  mockGit.status.mockResolvedValue({ files: [] });
  mockGit.raw.mockResolvedValue('origin\n');
  mockReadWorktreeHead.mockResolvedValue({ branch: 'feature', sha: FULL_SHA });
  mockCountLocalOnlyCommits.mockResolvedValue(0);
  registerGitDiffHandlers({ diffWatcher: { subscribe: vi.fn() }, mainWindow: null } as unknown as IpcContext);
  const registration = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === IPC.GIT_CHECK_PENDING_CHANGES);
  handler = registration?.[1] as unknown as PendingHandler;
});

describe('git:checkPendingChanges prHeadShas', () => {
  it('passes shas that a host could name, in order', async () => {
    expect(await headShasReachingTheCount([FULL_SHA, OTHER_FULL_SHA])).toEqual([FULL_SHA, OTHER_FULL_SHA]);
  });

  it('accepts an abbreviated sha of seven characters or more', async () => {
    expect(await headShasReachingTheCount(['abc1234'])).toEqual(['abc1234']);
  });

  it.each([
    ['undefined', undefined],
    ['null', null],
    ['a string', FULL_SHA],
    ['an object', { 0: FULL_SHA, length: 1 }],
    ['a number', 7],
  ])('hands the count null for %s', async (_label, value) => {
    expect(await headShasReachingTheCount(value)).toBeNull();
  });

  it('drops entries that are not strings', async () => {
    expect(await headShasReachingTheCount([42, null, undefined, { sha: FULL_SHA }, FULL_SHA])).toEqual([FULL_SHA]);
  });

  it.each([
    ['too short', 'abc123'],
    ['not hex', 'g'.repeat(40)],
    ['an option-shaped string', '--all'],
    ['padded', ` ${FULL_SHA}`],
    ['empty', ''],
    ['past 64 characters', 'a'.repeat(65)],
  ])('drops a string that is %s', async (_label, entry) => {
    expect(await headShasReachingTheCount([entry, OTHER_FULL_SHA])).toEqual([OTHER_FULL_SHA]);
  });

  it('keeps at most two shas, the first two that pass the filter', async () => {
    expect(await headShasReachingTheCount(['nope', FULL_SHA, OTHER_FULL_SHA, THIRD_SHA])).toEqual([FULL_SHA, OTHER_FULL_SHA]);
  });
});
