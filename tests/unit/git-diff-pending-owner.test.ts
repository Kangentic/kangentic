/**
 * Two installations can share a folder on an SSH host and number their tasks alike (#1194), so the
 * pending-changes probe of a host worktree names the task that owns it. The `git:checkPendingChanges`
 * handler builds that owner from the taskId it is given: a known task gives its id and branch, no taskId
 * or an unknown one gives null (every file there counts, which only asks the user), and a folder on this
 * computer never needs one.
 *
 * Red-green: have the handler pass `owner: null`, or read the branch from anywhere but the task's row,
 * and the host cases fail.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mockGit = {
  status: vi.fn<() => Promise<{ files: unknown[] }>>(),
  raw: vi.fn<(args: string[]) => Promise<string>>(),
};
vi.mock('../../src/main/git/git-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/git-client')>()),
  gitAt: vi.fn(() => mockGit),
}));
vi.mock('../../src/main/git/worktree-head', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/worktree-head')>()),
  readWorktreeHead: vi.fn(async () => ({ branch: 'feature', sha: 'a'.repeat(40) })),
}));
vi.mock('../../src/main/git/fetch-throttle', () => ({ fetchAllRemotesIfStale: vi.fn(async () => undefined) }));
vi.mock('../../src/main/git/local-only-commits', () => ({ countLocalOnlyCommits: vi.fn(async () => 0) }));
vi.mock('electron', () => ({ ipcMain: { handle: vi.fn(), on: vi.fn() } }));
vi.mock('../../src/main/git/diff-service', () => ({ DiffService: class {} }));
vi.mock('../../src/main/git/diff-watcher', () => ({ DiffWatcher: class {} }));

const mockGetById = vi.fn<(taskId: string) => { id: string; branch_name: string | null } | undefined>();
vi.mock('../../src/main/ipc/helpers/project-repos', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/ipc/helpers/project-repos')>()),
  getProjectRepos: vi.fn(() => ({ tasks: { getById: mockGetById } })),
}));

import { ipcMain } from 'electron';
import { registerGitDiffHandlers } from '../../src/main/ipc/handlers/git-diff';
import { setRemoteWorktreeResolver, type RemoteWorktreeBackend } from '../../src/main/git/remote-worktree';
import { IPC } from '../../src/shared/ipc-channels';
import type { IpcContext } from '../../src/main/ipc/ipc-context';

type PendingHandler = (event: unknown, input: Record<string, unknown>) => Promise<unknown>;

const HOST_WORKTREE = '/mock/project/.kangentic/worktrees/7';
const pendingChanges = vi.fn<RemoteWorktreeBackend['pendingChanges']>();

let handler: PendingHandler;

beforeEach(() => {
  vi.mocked(ipcMain.handle).mockClear();
  pendingChanges.mockReset();
  pendingChanges.mockResolvedValue({ uncommittedFileCount: 0, currentBranch: 'mine-7' });
  mockGetById.mockReset();
  mockGit.status.mockResolvedValue({ files: [] });
  mockGit.raw.mockResolvedValue('origin\n');
  setRemoteWorktreeResolver(() => ({ pendingChanges }) as unknown as RemoteWorktreeBackend);
  registerGitDiffHandlers({
    diffWatcher: { subscribe: vi.fn() },
    mainWindow: null,
    currentProjectId: 'proj-123',
  } as unknown as IpcContext);
  const registration = vi.mocked(ipcMain.handle).mock.calls.find(([channel]) => channel === IPC.GIT_CHECK_PENDING_CHANGES);
  handler = registration?.[1] as unknown as PendingHandler;
});

afterEach(() => setRemoteWorktreeResolver(null));

describe('git:checkPendingChanges owner of a host worktree', () => {
  it('names the task that was given: its id and the branch on its row', async () => {
    mockGetById.mockReturnValue({ id: 'task-7', branch_name: 'mine-7' });

    await handler({}, { checkPath: HOST_WORKTREE, taskId: 'task-7' });

    expect(mockGetById).toHaveBeenCalledWith('task-7');
    expect(pendingChanges).toHaveBeenCalledWith(HOST_WORKTREE, { id: 'task-7', branch: 'mine-7' });
  });

  it('names no owner when no taskId was given', async () => {
    await handler({}, { checkPath: HOST_WORKTREE });

    expect(pendingChanges).toHaveBeenCalledWith(HOST_WORKTREE, null);
  });

  it('names no owner for a taskId that has no row', async () => {
    mockGetById.mockReturnValue(undefined);

    await handler({}, { checkPath: HOST_WORKTREE, taskId: 'task-gone' });

    expect(pendingChanges).toHaveBeenCalledWith(HOST_WORKTREE, null);
  });

  it('needs no owner for a folder on this computer, and never asks the host', async () => {
    await handler({}, { checkPath: '/mock/local/checkout', taskId: 'task-7' });

    expect(mockGetById).not.toHaveBeenCalled();
    expect(pendingChanges).not.toHaveBeenCalled();
  });
});
