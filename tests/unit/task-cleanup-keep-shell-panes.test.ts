/**
 * `cleanupTaskSession` (src/main/ipc/helpers/task-cleanup.ts) forwards its `keepShellPanes` option
 * to `removeByTaskId`. A To Do move of a task with no worktree passes true so the task's shell
 * pane (#1302) survives; every other caller ends it. The false case is pinned beside the
 * worktree-removal ordering in delete-task-worktree.test.ts.
 *
 * What a user loses if it breaks: moving a task with no worktree back to To Do closes the shell
 * they had open for it, or a Done or delete leaves a shell holding the folder being removed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('../../src/main/git/worktree-manager', () => ({
  GitQueuePriority: { USER: 0, BACKGROUND: 10 },
  prepareWorktreeForRemoval: vi.fn(async () => undefined),
  WorktreeManager: class {
    removeWorktree = vi.fn(async () => true);
    moveWorktreeAside = vi.fn(async () => true);
    pruneWorktrees = vi.fn(async () => undefined);
    removeBranch = vi.fn(async () => undefined);
    withLock = vi.fn(async (operation: () => Promise<unknown>) => operation());
  },
}));
vi.mock('../../src/main/git/worktree-head', () => ({
  readWorktreeHead: vi.fn(async () => ({ branch: null, sha: null })),
}));
vi.mock('../../src/main/ipc/handlers/git-stats-capture', () => ({ waitForChurnRead: async () => undefined }));
vi.mock('../../src/main/git/worktree-creation-registry', () => ({ waitForWorktreeCreation: async () => false }));
vi.mock('../../src/main/git/removed-worktrees', () => ({ scheduleRemovedWorktreeDeletion: vi.fn() }));
vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn() }));
vi.mock('../../src/main/db/repositories/task-repository', () => ({ TaskRepository: class {} }));
vi.mock('../../src/main/db/repositories/session-repository', () => ({ SessionRepository: class {} }));

import { cleanupTaskSession } from '../../src/main/ipc/helpers/task-cleanup';

function makeContext() {
  return {
    currentProjectPath: '/mock/project',
    sessionManager: { removeByTaskId: vi.fn(async () => undefined) },
    configManager: { getEffectiveConfig: vi.fn(() => ({ git: { autoCleanup: false } })) },
  };
}

const task = { id: 'task-1', session_id: null, worktree_path: null, branch_name: null };
const tasks = { update: vi.fn(), getById: vi.fn(() => ({ id: 'task-1' })), setWorktreeSkipReason: vi.fn() };

describe('cleanupTaskSession and the task\'s shell pane', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('keeps the shell pane when asked to, so a To Do move of a task with no worktree leaves it running', async () => {
    const context = makeContext();

    await cleanupTaskSession(context as never, task, tasks as never, undefined, context.currentProjectPath, { keepShellPanes: true });

    expect(context.sessionManager.removeByTaskId).toHaveBeenCalledWith('task-1', { keepShellPanes: true });
  });

  it('ends the shell pane when not asked to keep it', async () => {
    const context = makeContext();

    await cleanupTaskSession(context as never, task, tasks as never, undefined, context.currentProjectPath);

    expect(context.sessionManager.removeByTaskId).toHaveBeenCalledWith('task-1', { keepShellPanes: false });
  });
});
