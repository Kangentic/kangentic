import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock WorktreeManager: the helper constructs `new WorktreeManager(projectPath)`
// and calls `withLock(fn)` + `moveWorktreeAside(path)` (deleteTaskWorktree) or
// `removeWorktree(path)` (its fallback, and cleanupTaskResources). We capture
// the last-created instance so each test can configure its behavior and assert
// against it.
const {
  worktreeManagerInstances,
  mockRemoveWorktree,
  mockMoveWorktreeAside,
  mockPrepareWorktreeForRemoval,
  mockPruneWorktrees,
  mockRemoveBranch,
  mockScheduleRemovedWorktreeDeletion,
  callOrder,
  withLockOptions,
} = vi.hoisted(() => ({
  worktreeManagerInstances: [] as Array<{ removeWorktree: ReturnType<typeof vi.fn>; withLock: ReturnType<typeof vi.fn> }>,
  mockRemoveWorktree: vi.fn<(path: string, options?: unknown) => Promise<boolean>>(),
  mockMoveWorktreeAside: vi.fn<(path: string) => Promise<boolean>>(),
  mockPrepareWorktreeForRemoval: vi.fn<(path: string, profile: string) => Promise<void>>(),
  mockPruneWorktrees: vi.fn<() => Promise<void>>(),
  mockRemoveBranch: vi.fn<(branch: string) => Promise<void>>(),
  mockScheduleRemovedWorktreeDeletion: vi.fn<(projectPath: string) => void>(),
  callOrder: [] as string[],
  withLockOptions: [] as Array<{ label?: string; priority?: number } | undefined>,
}));

vi.mock('../../src/main/git/worktree-manager', () => ({
  GitQueuePriority: { USER: 0, BACKGROUND: 10 },
  prepareWorktreeForRemoval: (...args: [string, string]) => {
    callOrder.push('prepare');
    return mockPrepareWorktreeForRemoval(...args);
  },
  WorktreeManager: class {
    removeWorktree = mockRemoveWorktree;
    moveWorktreeAside = (worktreePath: string) => {
      callOrder.push('moveAside');
      return mockMoveWorktreeAside(worktreePath);
    };
    pruneWorktrees = mockPruneWorktrees;
    removeBranch = mockRemoveBranch;
    withLock = vi.fn(async (operation: () => Promise<unknown>, options?: { label?: string; priority?: number }) => {
      callOrder.push('withLock');
      withLockOptions.push(options);
      return operation();
    });
    constructor() {
      worktreeManagerInstances.push({ removeWorktree: this.removeWorktree, withLock: this.withLock });
    }
  },
}));

// Mock the live-HEAD reader so each test controls the branch/sha the helper
// captures before removal, without a real git repo.
const { mockReadWorktreeHead } = vi.hoisted(() => ({
  mockReadWorktreeHead: vi.fn<(path: string) => Promise<{ branch: string | null; sha: string | null }>>(),
}));

vi.mock('../../src/main/git/worktree-head', () => ({
  readWorktreeHead: mockReadWorktreeHead,
}));

// The waits a removal makes before it touches the worktree, recorded in call
// order: the churn read fired into the worktree just before (by the Done move,
// or by the agent's exit ahead of a cleanup), then, for a Done removal, a
// creation still setting the path up. The real wait on a pending read is
// `cleanup-waits-for-churn-read.test.ts`.
vi.mock('../../src/main/ipc/handlers/git-stats-capture', () => ({
  waitForChurnRead: async () => { callOrder.push('churn-wait'); },
}));
vi.mock('../../src/main/git/worktree-creation-registry', () => ({
  waitForWorktreeCreation: async () => { callOrder.push('creation-wait'); return false; },
}));
vi.mock('../../src/main/git/removed-worktrees', () => ({
  scheduleRemovedWorktreeDeletion: (projectPath: string) => {
    callOrder.push('schedule');
    mockScheduleRemovedWorktreeDeletion(projectPath);
  },
}));

// DB-layer mocks aren't exercised by deleteTaskWorktree (it doesn't touch the
// session repo or DB), but the module imports them at the top level.
vi.mock('../../src/main/db/database', () => ({
  getProjectDb: vi.fn(),
}));
vi.mock('../../src/main/db/repositories/task-repository', () => ({
  TaskRepository: class {},
}));
vi.mock('../../src/main/db/repositories/session-repository', () => ({
  SessionRepository: class {},
}));

import { deleteTaskWorktree, cleanupTaskResources } from '../../src/main/ipc/helpers/task-cleanup';
import { setRemoteWorktreeResolver, type RemoteWorktreeBackend, type RemoteWorktreeOwnership } from '../../src/main/git/remote-worktree';

type MockTaskRepo = { update: ReturnType<typeof vi.fn>; getById: ReturnType<typeof vi.fn>; setWorktreeSkipReason: ReturnType<typeof vi.fn> };
type MockContext = {
  currentProjectPath: string | null;
  sessionManager: Record<string, unknown>;
  configManager: Record<string, unknown>;
};

function createMockTaskRepo(): MockTaskRepo {
  // getById defaults to truthy so the branch write-back's concurrent-delete
  // guard passes; tests that exercise the guard override it.
  return { update: vi.fn(), getById: vi.fn(() => ({ id: 'task' })), setWorktreeSkipReason: vi.fn() };
}

function createMockContext(overrides: Partial<MockContext> = {}): MockContext {
  return {
    currentProjectPath: '/mock/project',
    sessionManager: {},
    configManager: {},
    ...overrides,
  };
}

describe('deleteTaskWorktree', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    worktreeManagerInstances.length = 0;
    callOrder.length = 0;
    withLockOptions.length = 0;
    mockRemoveWorktree.mockReset();
    // Default: the move aside succeeds, as it does whenever nothing holds the
    // directory. The fallback tests below make it fail.
    mockMoveWorktreeAside.mockReset();
    mockMoveWorktreeAside.mockResolvedValue(true);
    mockScheduleRemovedWorktreeDeletion.mockReset();
    mockPrepareWorktreeForRemoval.mockReset();
    mockPrepareWorktreeForRemoval.mockResolvedValue(undefined);
    mockPruneWorktrees.mockReset();
    mockPruneWorktrees.mockImplementation(async () => { callOrder.push('pruneWorktrees'); });
    mockRemoveBranch.mockReset();
    mockRemoveBranch.mockImplementation(async () => { callOrder.push('removeBranch'); });
    // Default: detached / unreadable HEAD (matches a worktree git can't probe).
    mockReadWorktreeHead.mockReset();
    mockReadWorktreeHead.mockResolvedValue({ branch: null, sha: null });
  });

  it('moves the worktree aside, nulls worktree_path, then hands the copy to the deleter, preserving branch_name', async () => {
    const tasks = createMockTaskRepo();
    const context = createMockContext();
    const task = {
      id: 'task-1',
      worktree_path: '/mock/project/.kangentic/worktrees/task-1-abcd',
      branch_name: 'feature-x-abcd',
    };

    const result = await deleteTaskWorktree(context as never, task, tasks as never, context.currentProjectPath);

    expect(result).toBe(true);
    expect(mockMoveWorktreeAside).toHaveBeenCalledWith(task.worktree_path);
    // Nothing is deleted in place: no node_modules clear, no in-queue removal.
    expect(mockPrepareWorktreeForRemoval).not.toHaveBeenCalled();
    expect(mockRemoveWorktree).not.toHaveBeenCalled();
    // The churn read and a creation at the path are waited out before the
    // move, which then runs inside the git queue.
    expect(callOrder).toEqual(['churn-wait', 'creation-wait', 'withLock', 'moveAside', 'schedule']);
    // BACKGROUND priority on the per-project git queue, so a batch of
    // Done-move removals never parks a fresh spawn waiting at USER.
    expect(withLockOptions[0]).toEqual({ label: 'remove-worktree:task-1', priority: 10 });
    expect(tasks.update).toHaveBeenCalledTimes(1);
    expect(tasks.update).toHaveBeenCalledWith({ id: 'task-1', worktree_path: null });
    // The deleter is started for this project only once the row no longer
    // names the path.
    expect(mockScheduleRemovedWorktreeDeletion).toHaveBeenCalledWith('/mock/project');
    expect(tasks.update.mock.invocationCallOrder[0]).toBeLessThan(mockScheduleRemovedWorktreeDeletion.mock.invocationCallOrder[0]);
    // Critical: branch_name is NOT cleared. Moving out of Done re-creates the
    // worktree from the preserved branch.
    const updateArgs = tasks.update.mock.calls[0][0] as Record<string, unknown>;
    expect(updateArgs).not.toHaveProperty('branch_name');
    expect(updateArgs).not.toHaveProperty('session_id');
  });

  it('removes in place, as before, when the move aside fails', async () => {
    const tasks = createMockTaskRepo();
    const context = createMockContext();
    const task = {
      id: 'task-1b',
      worktree_path: '/mock/project/.kangentic/worktrees/task-1b-abcd',
      branch_name: 'feature-y-abcd',
    };

    mockMoveWorktreeAside.mockResolvedValue(false);
    mockRemoveWorktree.mockResolvedValue(true);

    const result = await deleteTaskWorktree(context as never, task, tasks as never, context.currentProjectPath);

    expect(result).toBe(true);
    expect(mockRemoveWorktree).toHaveBeenCalledWith(task.worktree_path, { owner: { id: task.id, branch: task.branch_name }, removalProfile: 'moderate', caller: 'done_fallback', reapLeftRunning: false });
    // The orphan reap + node_modules clear runs BEFORE the git lock is taken,
    // so the slow fs work does not hold the per-project queue.
    expect(mockPrepareWorktreeForRemoval).toHaveBeenCalledWith(task.worktree_path, 'moderate');
    expect(callOrder).toEqual(['churn-wait', 'creation-wait', 'withLock', 'moveAside', 'prepare', 'withLock']);
    expect(withLockOptions[1]).toEqual({ label: 'remove-worktree:task-1b', priority: 10 });
    expect(tasks.update).toHaveBeenCalledWith({ id: 'task-1b', worktree_path: null });
    // Nothing went to removed-worktrees, so there is nothing to delete later.
    expect(mockScheduleRemovedWorktreeDeletion).not.toHaveBeenCalled();
  });

  it('returns false and is a no-op when task has no worktree_path', async () => {
    const tasks = createMockTaskRepo();
    const context = createMockContext();
    const task = { id: 'task-2', worktree_path: null, branch_name: 'something-else' };

    const result = await deleteTaskWorktree(context as never, task, tasks as never, context.currentProjectPath);

    expect(result).toBe(false);
    expect(mockRemoveWorktree).not.toHaveBeenCalled();
    expect(tasks.update).not.toHaveBeenCalled();
  });

  it('returns false and is a no-op when no project path is available', async () => {
    const tasks = createMockTaskRepo();
    const context = createMockContext({ currentProjectPath: null });
    const task = {
      id: 'task-3',
      worktree_path: '/some/path',
      branch_name: 'branch-3',
    };

    const result = await deleteTaskWorktree(context as never, task, tasks as never, null);

    expect(result).toBe(false);
    expect(mockRemoveWorktree).not.toHaveBeenCalled();
    expect(tasks.update).not.toHaveBeenCalled();
  });

  it('returns false and does not null worktree_path when the directory could not be removed', async () => {
    const tasks = createMockTaskRepo();
    const context = createMockContext();
    const task = {
      id: 'task-4',
      worktree_path: '/mock/project/.kangentic/worktrees/task-4-abcd',
      branch_name: 'branch-4',
    };

    mockMoveWorktreeAside.mockResolvedValue(false);
    mockRemoveWorktree.mockResolvedValue(false);

    const result = await deleteTaskWorktree(context as never, task, tasks as never, context.currentProjectPath);

    expect(result).toBe(false);
    expect(mockRemoveWorktree).toHaveBeenCalled();
    // worktree_path preserved so the next attempt retries the removal
    expect(tasks.update).not.toHaveBeenCalled();
    expect(mockScheduleRemovedWorktreeDeletion).not.toHaveBeenCalled();
  });

  it('swallows worktree manager errors, returns false, and leaves DB unchanged', async () => {
    const tasks = createMockTaskRepo();
    const context = createMockContext();
    const task = {
      id: 'task-5',
      worktree_path: '/mock/project/.kangentic/worktrees/task-5-abcd',
      branch_name: 'branch-5',
    };

    mockMoveWorktreeAside.mockRejectedValue(new Error('locked file'));

    const result = await deleteTaskWorktree(context as never, task, tasks as never, context.currentProjectPath);

    expect(result).toBe(false);
    expect(tasks.update).not.toHaveBeenCalled();
    expect(mockScheduleRemovedWorktreeDeletion).not.toHaveBeenCalled();
  });

  it('writes the renamed live branch back to branch_name before removal', async () => {
    const tasks = createMockTaskRepo();
    const context = createMockContext();
    const task = {
      id: 'task-6',
      worktree_path: '/mock/project/.kangentic/worktrees/task-6-abcd',
      branch_name: 'kangentic/task-6-abcd',
    };

    // Agent renamed the branch inside the worktree to a team convention.
    mockReadWorktreeHead.mockResolvedValue({ branch: 'feat/real-work', sha: 'deadbeef' });

    const result = await deleteTaskWorktree(context as never, task, tasks as never, context.currentProjectPath);

    expect(result).toBe(true);
    // First update is the branch write-back, ahead of removal.
    expect(tasks.update).toHaveBeenNthCalledWith(1, { id: 'task-6', branch_name: 'feat/real-work' });
    // Second update nulls worktree_path and persists the captured SHA.
    expect(tasks.update).toHaveBeenNthCalledWith(2, { id: 'task-6', worktree_path: null, head_sha: 'deadbeef' });
  });

  it('persists the branch write-back even when the removal fails', async () => {
    const tasks = createMockTaskRepo();
    const context = createMockContext();
    const task = {
      id: 'task-7',
      worktree_path: '/mock/project/.kangentic/worktrees/task-7-abcd',
      branch_name: 'kangentic/task-7-abcd',
    };

    mockReadWorktreeHead.mockResolvedValue({ branch: 'feat/kept', sha: 'cafe1234' });
    mockMoveWorktreeAside.mockResolvedValue(false);
    mockRemoveWorktree.mockResolvedValue(false);

    const result = await deleteTaskWorktree(context as never, task, tasks as never, context.currentProjectPath);

    expect(result).toBe(false);
    // The corrected name is persisted so the startup retry pass deletes the dir
    // with accurate DB state; worktree_path stays set for that retry.
    expect(tasks.update).toHaveBeenCalledTimes(1);
    expect(tasks.update).toHaveBeenCalledWith({ id: 'task-7', branch_name: 'feat/kept' });
  });

  it('does not write branch_name back when the live branch matches the stored slug', async () => {
    const tasks = createMockTaskRepo();
    const context = createMockContext();
    const task = {
      id: 'task-8',
      worktree_path: '/mock/project/.kangentic/worktrees/task-8-abcd',
      branch_name: 'feat/unchanged',
    };

    mockReadWorktreeHead.mockResolvedValue({ branch: 'feat/unchanged', sha: 'beef5678' });

    await deleteTaskWorktree(context as never, task, tasks as never, context.currentProjectPath);

    // Only the removal update, no redundant branch write-back.
    expect(tasks.update).toHaveBeenCalledTimes(1);
    expect(tasks.update).toHaveBeenCalledWith({ id: 'task-8', worktree_path: null, head_sha: 'beef5678' });
  });

  it('skips the branch write-back when the task row is already gone (concurrent delete)', async () => {
    const tasks = createMockTaskRepo();
    tasks.getById.mockReturnValue(undefined);
    const context = createMockContext();
    const task = {
      id: 'task-9',
      worktree_path: '/mock/project/.kangentic/worktrees/task-9-abcd',
      branch_name: 'kangentic/task-9-abcd',
    };

    mockReadWorktreeHead.mockResolvedValue({ branch: 'feat/renamed', sha: 'face9999' });

    await deleteTaskWorktree(context as never, task, tasks as never, context.currentProjectPath);

    // No branch write-back; only the removal-path update (which getById does not gate).
    expect(tasks.update).toHaveBeenCalledTimes(1);
    expect(tasks.update).toHaveBeenCalledWith({ id: 'task-9', worktree_path: null, head_sha: 'face9999' });
  });
});

// ---------------------------------------------------------------------------
// cleanupTaskResources: the worktree-removal block's ordering + lock options.
//
// cleanupTaskResources first calls cleanupTaskSession (session/DB cleanup;
// forced to a clean no-op below via session_id: null and no currentProjectId,
// so resolvedProjectId is falsy and the DB-touching branch never runs), then
// runs the worktree-removal block under test:
//   prepareWorktreeForRemoval (BEFORE the lock) -> withLock(removeWorktree,
//   then conditionally pruneWorktrees + removeBranch) with
//   { label: 'cleanup-worktree:<id8>', priority: GitQueuePriority.BACKGROUND }.
// ---------------------------------------------------------------------------

describe('cleanupTaskResources', () => {
  type CleanupMockContext = MockContext & {
    sessionManager: { removeByTaskId: ReturnType<typeof vi.fn> };
    configManager: { getEffectiveConfig: ReturnType<typeof vi.fn> };
  };

  function createCleanupContext(autoCleanup: boolean): CleanupMockContext {
    return {
      currentProjectPath: '/mock/project',
      sessionManager: { removeByTaskId: vi.fn() },
      configManager: { getEffectiveConfig: vi.fn(() => ({ git: { autoCleanup } })) },
    };
  }

  beforeEach(() => {
    vi.clearAllMocks();
    worktreeManagerInstances.length = 0;
    callOrder.length = 0;
    withLockOptions.length = 0;
    mockRemoveWorktree.mockReset();
    mockPrepareWorktreeForRemoval.mockReset();
    mockPrepareWorktreeForRemoval.mockResolvedValue(undefined);
    mockPruneWorktrees.mockReset();
    mockPruneWorktrees.mockImplementation(async () => { callOrder.push('pruneWorktrees'); });
    mockRemoveBranch.mockReset();
    mockRemoveBranch.mockImplementation(async () => { callOrder.push('removeBranch'); });
    // Default: unreadable HEAD, so the patch carries no head_sha key.
    mockReadWorktreeHead.mockReset();
    mockReadWorktreeHead.mockResolvedValue({ branch: null, sha: null });
  });

  it('prepares before the git lock and removes at cleanup-worktree:<id8> BACKGROUND priority; session cleanup no-ops', async () => {
    const tasks = createMockTaskRepo();
    const context = createCleanupContext(false);
    const task = {
      id: 'task-10',
      session_id: null,
      worktree_path: '/mock/project/.kangentic/worktrees/task-10-abcd',
      branch_name: 'feature-10',
    };

    mockRemoveWorktree.mockResolvedValue(true);

    await cleanupTaskResources(context as never, task, tasks as never, undefined, context.currentProjectPath);

    // Same ordering contract as deleteTaskWorktree: the churn read the agent's
    // exit fired is waited out first, then the orphan reap runs BEFORE the git
    // lock is taken.
    expect(callOrder).toEqual(['churn-wait', 'prepare', 'withLock']);
    expect(mockPrepareWorktreeForRemoval).toHaveBeenCalledWith(task.worktree_path, 'moderate');
    // Distinct label from deleteTaskWorktree's remove-worktree:<id8>, and
    // BACKGROUND priority so a batch of cleanups never parks a fresh spawn
    // waiting at USER on the project's git queue.
    expect(withLockOptions[0]).toEqual({ label: 'cleanup-worktree:task-10', priority: 10 });
    expect(mockRemoveWorktree).toHaveBeenCalledWith(task.worktree_path, { owner: { id: task.id, branch: task.branch_name }, removalProfile: 'moderate', caller: 'cleanup', reapLeftRunning: false });
    // `pushed_branch` is absent from the patch on purpose: a remote fact and a
    // PR anchor, it outlives the checkout (see pushed-branch-cleanup-parity).
    expect(tasks.update).toHaveBeenCalledWith({ id: 'task-10', worktree_path: null, branch_name: null, resolved_base_branch: null });

    // autoCleanup is false: prune/removeBranch must NOT run even though the
    // task has a branch_name and the removal succeeded.
    expect(mockPruneWorktrees).not.toHaveBeenCalled();
    expect(mockRemoveBranch).not.toHaveBeenCalled();

    // cleanupTaskSession's no-op path was actually exercised (task.session_id
    // is null, so the kill/awaitExit/remove branch is skipped), not silently
    // short-circuited before reaching the worktree-removal block: the
    // unconditional safety-net call still fires.
    expect(context.sessionManager.removeByTaskId).toHaveBeenCalledWith('task-10', { keepShellPanes: false });
  });

  it('with autoCleanup enabled, prunes and removes the branch INSIDE the lock, after removeWorktree succeeds', async () => {
    const tasks = createMockTaskRepo();
    const context = createCleanupContext(true);
    const task = {
      id: 'task-11',
      session_id: null,
      worktree_path: '/mock/project/.kangentic/worktrees/task-11-abcd',
      branch_name: 'feature-11',
    };

    mockRemoveWorktree.mockResolvedValue(true);

    await cleanupTaskResources(context as never, task, tasks as never, undefined, context.currentProjectPath);

    // pruneWorktrees/removeBranch both fire, and only AFTER withLock has been
    // entered (i.e. as part of the locked operation, following removeWorktree
    // - they are gated on `removed` inside that same callback).
    expect(callOrder).toEqual(['churn-wait', 'prepare', 'withLock', 'pruneWorktrees', 'removeBranch']);
    expect(mockRemoveBranch).toHaveBeenCalledWith('feature-11');
    expect(tasks.update).toHaveBeenCalledWith({ id: 'task-11', worktree_path: null, branch_name: null, resolved_base_branch: null });
  });

  it('captures the worktree HEAD sha into head_sha BEFORE removal, so the commit anchor survives the reset', async () => {
    // The shape that stranded tasks: a reset (or delete) ran while the PR was
    // not linked yet, and every anchor went with the checkout. The tip commit
    // is read before the directory is touched, and rides in the same patch.
    const tasks = createMockTaskRepo();
    const context = createCleanupContext(false);
    const task = {
      id: 'task-13',
      session_id: null,
      worktree_path: '/mock/project/.kangentic/worktrees/task-13-abcd',
      branch_name: 'feature-13',
    };
    mockReadWorktreeHead.mockResolvedValue({ branch: 'feature-13', sha: 'abc123def456' });
    mockRemoveWorktree.mockResolvedValue(true);

    await cleanupTaskResources(context as never, task, tasks as never, undefined, context.currentProjectPath);

    expect(mockReadWorktreeHead).toHaveBeenCalledWith(task.worktree_path);
    expect(mockReadWorktreeHead.mock.invocationCallOrder[0]).toBeLessThan(mockPrepareWorktreeForRemoval.mock.invocationCallOrder[0]);
    expect(tasks.update).toHaveBeenCalledWith({
      id: 'task-13',
      worktree_path: null,
      branch_name: null,
      resolved_base_branch: null,
      head_sha: 'abc123def456',
    });
  });

  it('does not prune or remove the branch when removeWorktree fails, even with autoCleanup enabled', async () => {
    const tasks = createMockTaskRepo();
    const context = createCleanupContext(true);
    const task = {
      id: 'task-12',
      session_id: null,
      worktree_path: '/mock/project/.kangentic/worktrees/task-12-abcd',
      branch_name: 'feature-12',
    };

    mockRemoveWorktree.mockResolvedValue(false);

    await cleanupTaskResources(context as never, task, tasks as never, undefined, context.currentProjectPath);

    expect(mockPruneWorktrees).not.toHaveBeenCalled();
    expect(mockRemoveBranch).not.toHaveBeenCalled();
    // worktree_path/branch_name preserved so a retry pass can pick it back up.
    expect(tasks.update).not.toHaveBeenCalled();
  });

  // A full reset (TASK_DELETE, or a move-to-To-Do reset) ends the spawn
  // decision `worktree_skip_reason` describes; the task's next spawn
  // re-decides. This must clear unconditionally on the WORKTREE-LESS branch
  // too - it sits outside the `if (task.worktree_path && ...)` block on
  // purpose, since the task carrying a reason is exactly the one WITHOUT a
  // worktree. A task with no worktree_path isolates the guard: it skips the
  // whole removal block below, so `tasks.getById` is called exactly once
  // here (the guard itself), with no second call from the removal block's
  // own getById re-check to conflate with.
  it('clears the worktree skip reason to null when the task row still exists (no worktree to remove)', async () => {
    const tasks = createMockTaskRepo();
    const context = createCleanupContext(false);
    const task = {
      id: 'task-13',
      session_id: null,
      worktree_path: null,
      branch_name: null,
    };

    await cleanupTaskResources(context as never, task, tasks as never, undefined, context.currentProjectPath);

    expect(tasks.setWorktreeSkipReason).toHaveBeenCalledWith('task-13', null);
    expect(mockRemoveWorktree).not.toHaveBeenCalled();
  });

  it('does not clear the skip reason when the task row is already gone (concurrent delete)', async () => {
    const tasks = createMockTaskRepo();
    tasks.getById.mockReturnValue(undefined);
    const context = createCleanupContext(false);
    const task = {
      id: 'task-14',
      session_id: null,
      worktree_path: null,
      branch_name: null,
    };

    await cleanupTaskResources(context as never, task, tasks as never, undefined, context.currentProjectPath);

    expect(tasks.setWorktreeSkipReason).not.toHaveBeenCalled();
  });
});

// A project on an SSH host shared by two installations: this task's row can name a folder that is another
// installation's task's there (#1194). What a user loses if it breaks: their row takes the other task's
// branch, which a restore attaches to and a delete removes.
describe('a task whose worktree is on an SSH host', () => {
  const worktreeOwnership = vi.fn<RemoteWorktreeBackend['worktreeOwnership']>();
  const task = { id: 'task-20', session_id: null, worktree_path: '/mock/project/.kangentic/worktrees/20', branch_name: 'mine-20' };

  function hostTaskRepo(rowAfterCleanup: { worktree_path: string | null }) {
    return { ...createMockTaskRepo(), getById: vi.fn(() => ({ id: 'task-20', ...rowAfterCleanup })), clearWorktreeFolder: vi.fn() };
  }
  const cleanupContext = () => ({
    currentProjectPath: '/mock/project',
    sessionManager: { removeByTaskId: vi.fn() },
    configManager: { getEffectiveConfig: vi.fn(() => ({ git: { autoCleanup: false } })) },
  });

  beforeEach(() => {
    vi.clearAllMocks();
    mockPrepareWorktreeForRemoval.mockResolvedValue(undefined);
    mockMoveWorktreeAside.mockResolvedValue(true);
    mockRemoveWorktree.mockResolvedValue(true);
    mockReadWorktreeHead.mockResolvedValue({ branch: 'their-branch', sha: 'their-sha' });
    setRemoteWorktreeResolver(() => ({ worktreeOwnership } as unknown as RemoteWorktreeBackend));
  });
  afterEach(() => setRemoteWorktreeResolver(null));

  it.each<[string, () => Promise<RemoteWorktreeOwnership>]>([
    ['another task has it', async () => 'not-ours'],
    ['the host cannot say', async () => { throw new Error('link is down'); }],
  ])('takes no branch and no commit from the folder when %s, on Done and on a reset', async (_label, ownership) => {
    worktreeOwnership.mockImplementation(ownership);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    const done = hostTaskRepo({ worktree_path: null });
    await deleteTaskWorktree(createMockContext() as never, task, done as never, '/mock/project');
    expect(done.update).toHaveBeenCalledTimes(1);
    expect(done.update).toHaveBeenCalledWith({ id: 'task-20', worktree_path: null });

    const reset = hostTaskRepo({ worktree_path: null });
    await cleanupTaskResources(cleanupContext() as never, task, reset as never, undefined, '/mock/project');
    expect(reset.update).toHaveBeenCalledWith({ id: 'task-20', worktree_path: null, branch_name: null, resolved_base_branch: null });

    expect(worktreeOwnership).toHaveBeenCalledWith(task.worktree_path, { id: 'task-20', branch: 'mine-20' });
    expect(mockReadWorktreeHead).not.toHaveBeenCalled();
  });

  it('still captures them from the task\'s own folder, and asks for the removal with the row\'s branch', async () => {
    worktreeOwnership.mockResolvedValue('ours');
    mockReadWorktreeHead.mockResolvedValue({ branch: 'renamed', sha: 'abc123' });
    mockMoveWorktreeAside.mockResolvedValue(false);
    const tasks = hostTaskRepo({ worktree_path: null });

    await deleteTaskWorktree(createMockContext() as never, task, tasks as never, '/mock/project');

    expect(tasks.update).toHaveBeenCalledWith({ id: 'task-20', branch_name: 'renamed' });
    expect(mockRemoveWorktree).toHaveBeenCalledWith(task.worktree_path, expect.objectContaining({ owner: { id: 'task-20', branch: 'mine-20' } }));
  });

  // The one way out for a task whose recorded folder is another task's: with the name kept, every later start is refused.
  it('forgets the folder\'s name on a reset once the row names no worktree, and only for a project on a host', async () => {
    worktreeOwnership.mockResolvedValue('not-ours');
    const settled = hostTaskRepo({ worktree_path: null });
    await cleanupTaskResources(cleanupContext() as never, task, settled as never, undefined, '/mock/project');
    expect(settled.clearWorktreeFolder).toHaveBeenCalledWith('task-20');

    mockRemoveWorktree.mockResolvedValue(false);
    const kept = hostTaskRepo({ worktree_path: task.worktree_path });
    await cleanupTaskResources(cleanupContext() as never, task, kept as never, undefined, '/mock/project');
    expect(kept.clearWorktreeFolder).not.toHaveBeenCalled();

    setRemoteWorktreeResolver(null);
    const local = hostTaskRepo({ worktree_path: null });
    await cleanupTaskResources(cleanupContext() as never, task, local as never, undefined, '/mock/project');
    expect(local.clearWorktreeFolder).not.toHaveBeenCalled();
  });
});
