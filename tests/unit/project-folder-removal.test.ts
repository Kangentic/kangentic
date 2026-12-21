/**
 * `removeProjectFolder` (src/main/ipc/helpers/project-folder-removal.ts): the two
 * facts a project delete's last step carries that no other test reads.
 *
 * - Each worktree's links get ONE attempt (`delays: [0]`, `innerMaxRetries: 0`):
 *   the folder removal below owns the retries under one 30 s clock, so a second
 *   ladder inside every link removal would stack minutes of waiting on top of it.
 * - A failure report says whether the delete's reap left a process of the project
 *   running (`reap_left_running`), which is what tells a held folder that an
 *   editor holds from one a leftover agent holds.
 *
 * The collaborators are replaced: the folder walk and the link removal have
 * their own tests (remove-folder-within-budget.test.ts, worktree-links tests).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import path from 'node:path';

const { state } = vi.hoisted(() => ({
  state: { existing: new Set<string>() },
}));

const report = vi.hoisted(() => vi.fn());
const removeFolderWithinBudgetMock = vi.hoisted(() => vi.fn<(folder: string, signal?: AbortSignal) => Promise<void>>(async () => {}));
const clearWorktreeLinksMock = vi.hoisted(() => vi.fn(async () => true));

vi.mock('../../src/main/git/original-fs', () => ({
  default: { existsSync: (target: string) => state.existing.has(target) },
}));
vi.mock('../../src/main/git/remove-folder-within-budget', () => ({
  removeFolderWithinBudget: removeFolderWithinBudgetMock,
}));
vi.mock('../../src/main/git/removed-worktrees', () => ({
  deleteRemovedWorktreesNow: vi.fn(async () => false),
}));
vi.mock('../../src/main/git/worktree-links', () => ({
  clearWorktreeLinks: clearWorktreeLinksMock,
}));
vi.mock('../../src/main/git/worktree-manager', () => ({
  holderTreeOf: () => 'none',
}));
vi.mock('../../src/main/git/zombie-reaper', () => ({
  describeWorktreeHolders: vi.fn(async () => []),
}));
vi.mock('../../src/main/shutdown-state', () => ({
  isShuttingDown: () => false,
}));
vi.mock('../../src/main/ipc/helpers/handler-step-report', () => ({
  handlerStepReporter: { report },
}));

import { removeProjectFolder } from '../../src/main/ipc/helpers/project-folder-removal';

const PROJECT_PATH = path.resolve(path.join('/', 'mock', 'project-folder-removal'));
const KANGENTIC_DIR = path.join(PROJECT_PATH, '.kangentic');
const FIRST_WORKTREE = path.join(KANGENTIC_DIR, 'worktrees', 'task-one');
const SECOND_WORKTREE = path.join(KANGENTIC_DIR, 'worktrees', 'task-two');

beforeEach(() => {
  vi.clearAllMocks();
  state.existing = new Set([KANGENTIC_DIR]);
  removeFolderWithinBudgetMock.mockReset();
  removeFolderWithinBudgetMock.mockImplementation(async () => {});
  clearWorktreeLinksMock.mockReset();
  clearWorktreeLinksMock.mockImplementation(async () => true);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

describe('removeProjectFolder', () => {
  it('gives each worktree one attempt at its links, with no backoff and no per-file retry', async () => {
    await removeProjectFolder({
      projectPath: PROJECT_PATH,
      worktreePaths: [FIRST_WORKTREE, SECOND_WORKTREE],
      worktreePathsListed: true,
      reapLeftRunning: false,
    });

    const oneAttempt = { removeOptions: { delays: [0], innerMaxRetries: 0 } };
    expect(clearWorktreeLinksMock).toHaveBeenCalledTimes(2);
    expect(clearWorktreeLinksMock).toHaveBeenNthCalledWith(1, FIRST_WORKTREE, oneAttempt);
    expect(clearWorktreeLinksMock).toHaveBeenNthCalledWith(2, SECOND_WORKTREE, oneAttempt);
  });

  it.each([
    { reapLeftRunning: false, expected: 'no' },
    { reapLeftRunning: true, expected: 'yes' },
  ])('a failed removal reports reap_left_running $expected when reapLeftRunning is $reapLeftRunning', async ({ reapLeftRunning, expected }) => {
    const failure = Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    removeFolderWithinBudgetMock.mockRejectedValueOnce(failure);

    const answer = await removeProjectFolder({
      projectPath: PROJECT_PATH,
      worktreePaths: [],
      worktreePathsListed: true,
      reapLeftRunning,
    });

    expect(answer).toMatchObject({ path: KANGENTIC_DIR });
    expect(report).toHaveBeenCalledTimes(1);
    expect(report.mock.calls[0][0]).toBe(failure);
    expect(report.mock.calls[0][1]).toMatchObject({
      tags: { area: 'projects', step: 'delete_kangentic_folder' },
      detailTags: { reap_left_running: expected },
    });
  });
});
