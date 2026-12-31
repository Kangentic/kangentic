/**
 * A phone's move to To Do or Done deletes the task's worktree. Without this
 * check it does so unasked, uncommitted files included: the desktop asks in its
 * window, which a phone's move never passes through.
 *
 * Runs the real `move-task` handler over a mocked probe and a mocked
 * `handleTaskMove`, so "refused" means the move never started.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CapabilityRequestMessage, CapabilityResponseMessage } from '@kangentic/protocol';
import type { GitPendingChangesResult } from '../../../src/shared/types';
import type { ProbeOptions } from '../../../src/main/ipc/handlers/git-diff';
import type { IpcContext } from '../../../src/main/ipc/ipc-context';

const mocks = vi.hoisted(() => ({
  handleTaskMove: vi.fn(),
  probePendingChanges: vi.fn(),
  probeKeptBranch: vi.fn(),
  checkWorkflowMove: vi.fn(),
  report: vi.fn(),
  getTask: vi.fn(),
}));

vi.mock('../../../src/main/ipc/handlers/task-move', () => ({ handleTaskMove: mocks.handleTaskMove }));
vi.mock('../../../src/main/ipc/handlers/git-diff', () => ({
  probePendingChanges: mocks.probePendingChanges,
  probeKeptBranch: mocks.probeKeptBranch,
}));
vi.mock('../../../src/main/ipc/helpers/default-base-branch', () => ({ resolveProjectDefaultBaseBranch: () => 'develop' }));
vi.mock('../../../src/main/workflows/workflow-lock-check', () => ({ checkWorkflowMove: mocks.checkWorkflowMove }));
vi.mock('../../../src/main/mobile-bridge/mobile-bridge-report', () => ({ mobileBridgeReporter: { report: mocks.report } }));

const LANES: Record<string, { id: string; name: string; role: string | null }> = {
  todo: { id: 'todo', name: 'To Do', role: 'todo' },
  review: { id: 'review', name: 'Code Review', role: null },
  done: { id: 'done', name: 'Done', role: 'done' },
};
vi.mock('../../../src/main/ipc/helpers/project-repos', () => ({
  getProjectRepos: () => ({
    tasks: { getById: mocks.getTask, list: () => [{}] },
    swimlanes: { getById: (id: string) => LANES[id], listForBoardOf: () => Object.values(LANES) },
    boards: { list: () => [{ id: undefined }] },
  }),
}));

import { handleMoveTask } from '../../../src/main/mobile-bridge/handlers/move-task';
import { UNSAVED_WORK_CHECK_TIMEOUT_MS } from '../../../src/main/mobile-bridge/handlers/move-unsaved-work';

const PROJECT_PATH = '/projects/proj-1';
const WORKTREE_PATH = '/worktrees/t-1';
const TASK = {
  id: 't-1',
  swimlane_id: 'review',
  worktree_path: WORKTREE_PATH as string | null,
  branch_name: 'feat/work' as string | null,
  base_branch: null as string | null,
  resolved_base_branch: null as string | null,
  pr_number: 7,
  pr_state: 'open',
  pr_url: 'https://example.com/pull/7',
  pr_head_sha: 'aaa',
  pr_head_local_sha: null,
};

const CLEAN: GitPendingChangesResult = { hasPendingChanges: false, uncommittedFileCount: 0, unpushedCommitCount: 0, currentBranch: 'b' };
const UNCOMMITTED: GitPendingChangesResult = { ...CLEAN, hasPendingChanges: true, uncommittedFileCount: 3 };
const UNPUSHED: GitPendingChangesResult = { ...CLEAN, hasPendingChanges: true, unpushedCommitCount: 1 };
const UNKNOWN: GitPendingChangesResult = { ...CLEAN, hasPendingChanges: true, currentBranch: null };

const COULD_NOT_CHECK = {
  ok: false,
  code: 'unsaved-work',
  error: 'Could not check this task for unsaved work. Finish the move on the desktop.',
  payload: { uncommittedFileCount: 0, unpushedCommitCount: 0 },
};

function move(targetSwimlaneId: string, extra: { confirmUnsavedWork?: boolean } = {}, autoCleanup = true): Promise<CapabilityResponseMessage> {
  const request: CapabilityRequestMessage = {
    type: 'capability-request',
    requestId: 'req-1',
    verb: 'move-task',
    payload: { taskId: 't-1', targetSwimlaneId, targetPosition: 0, projectId: 'proj-1', ...extra },
  };
  const context = {
    projectRepo: { getById: () => ({ id: 'proj-1', path: PROJECT_PATH }) },
    configManager: { getEffectiveConfig: () => ({ git: { autoCleanup } }) },
  } as unknown as IpcContext;
  return handleMoveTask(request, context);
}

function probeOptionsOfLastCall(): ProbeOptions {
  return mocks.probePendingChanges.mock.lastCall?.[1];
}

describe('a phone move that would delete the task\'s worktree', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.handleTaskMove.mockResolvedValue(undefined);
    mocks.checkWorkflowMove.mockReturnValue(null);
    mocks.probePendingChanges.mockResolvedValue(UNCOMMITTED);
    mocks.probeKeptBranch.mockResolvedValue(UNPUSHED);
    mocks.getTask.mockReturnValue(TASK);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  describe.each(['todo', 'done'])('to %s', (target) => {
    it('is refused over uncommitted files, with the counts, before anything moves', async () => {
      expect(await move(target)).toMatchObject({
        ok: false,
        requestId: 'req-1',
        code: 'unsaved-work',
        error: 'This task has 3 uncommitted files. Finish the move on the desktop.',
        payload: { uncommittedFileCount: 3, unpushedCommitCount: 0 },
      });
      expect(mocks.probePendingChanges).toHaveBeenCalledWith(WORKTREE_PATH, expect.anything());
      expect(mocks.handleTaskMove).not.toHaveBeenCalled();
    });

    it('is refused over unpushed commits', async () => {
      mocks.probePendingChanges.mockResolvedValue(UNPUSHED);

      expect(await move(target)).toMatchObject({
        ok: false,
        code: 'unsaved-work',
        error: 'This task has 1 unpushed commit. Finish the move on the desktop.',
        payload: { uncommittedFileCount: 0, unpushedCommitCount: 1 },
      });
      expect(mocks.handleTaskMove).not.toHaveBeenCalled();
    });

    it('is refused when the probe could not read the worktree', async () => {
      mocks.probePendingChanges.mockResolvedValue(UNKNOWN);

      expect(await move(target)).toMatchObject(COULD_NOT_CHECK);
      expect(mocks.handleTaskMove).not.toHaveBeenCalled();
    });

    it('is refused when the probe throws, and the throw is reported', async () => {
      const failure = new TypeError('broken');
      mocks.probePendingChanges.mockRejectedValue(failure);

      expect(await move(target)).toMatchObject(COULD_NOT_CHECK);
      expect(mocks.handleTaskMove).not.toHaveBeenCalled();
      expect(mocks.report).toHaveBeenCalledWith(failure, { tags: { stage: 'move_unsaved_work' } });
    });

    it('is refused when the probe outlasts its time, inside the phone\'s 10 seconds', async () => {
      vi.useFakeTimers();
      mocks.probePendingChanges.mockReturnValue(new Promise(() => {}));

      const answer = move(target);
      await vi.advanceTimersByTimeAsync(UNSAVED_WORK_CHECK_TIMEOUT_MS);

      expect(UNSAVED_WORK_CHECK_TIMEOUT_MS).toBeLessThan(10_000);
      expect(await answer).toMatchObject(COULD_NOT_CHECK);
      expect(mocks.handleTaskMove).not.toHaveBeenCalled();
    });

    it('goes ahead once the person confirmed it, without checking again', async () => {
      expect(await move(target, { confirmUnsavedWork: true })).toMatchObject({ ok: true });
      expect(mocks.probePendingChanges).not.toHaveBeenCalled();
      expect(mocks.handleTaskMove).toHaveBeenCalledTimes(1);
    });

    it('goes ahead with nothing to lose', async () => {
      mocks.probePendingChanges.mockResolvedValue(CLEAN);

      expect(await move(target)).toMatchObject({ ok: true });
      expect(mocks.handleTaskMove).toHaveBeenCalledTimes(1);
    });

    it('goes ahead for a task with no worktree and no branch, which has nothing to delete', async () => {
      mocks.getTask.mockReturnValue({ ...TASK, worktree_path: null, branch_name: null });

      expect(await move(target)).toMatchObject({ ok: true });
      expect(mocks.probePendingChanges).not.toHaveBeenCalled();
      expect(mocks.probeKeptBranch).not.toHaveBeenCalled();
    });

    it('goes ahead for a reorder inside the column', async () => {
      mocks.getTask.mockReturnValue({ ...TASK, swimlane_id: target });

      expect(await move(target)).toMatchObject({ ok: true });
      expect(mocks.probePendingChanges).not.toHaveBeenCalled();
    });

    it('leaves a locked workflow task to the move\'s own refusal, so no confirm is offered that cannot work', async () => {
      mocks.checkWorkflowMove.mockReturnValue('Its workflow moves this task.');
      mocks.handleTaskMove.mockRejectedValue(new Error('Its workflow moves this task.'));

      await expect(move(target)).rejects.toThrow('Its workflow moves this task.');
      expect(mocks.checkWorkflowMove).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ projectId: 'proj-1', toSwimlaneId: target, origin: 'mobile', moverIsTaskAgent: false }),
      );
      expect(mocks.probePendingChanges).not.toHaveBeenCalled();
    });
  });

  // A Done task keeps its branch and loses its worktree. Moved back to To Do from
  // the phone, its branch goes at the next launch, unpushed commits included.
  describe('for a task whose worktree is gone and whose branch is not', () => {
    beforeEach(() => {
      mocks.getTask.mockReturnValue({ ...TASK, swimlane_id: 'done', worktree_path: null });
    });

    it('is refused to To Do over commits only that branch has', async () => {
      expect(await move('todo')).toMatchObject({
        ok: false,
        code: 'unsaved-work',
        error: 'This task has 1 unpushed commit. Finish the move on the desktop.',
        payload: { uncommittedFileCount: 0, unpushedCommitCount: 1 },
      });
      expect(mocks.handleTaskMove).not.toHaveBeenCalled();
      expect(mocks.probePendingChanges).not.toHaveBeenCalled();
      expect(mocks.probeKeptBranch).toHaveBeenCalledWith(
        PROJECT_PATH,
        { name: 'feat/work', baseBranch: 'develop' },
        { nonInteractive: true, prNumber: 7, prState: 'open', prUrl: 'https://example.com/pull/7', prHeadShas: ['aaa'] },
      );
    });

    it('is refused to To Do when the branch could not be checked', async () => {
      mocks.probeKeptBranch.mockResolvedValue(UNKNOWN);

      expect(await move('todo')).toMatchObject(COULD_NOT_CHECK);
      expect(mocks.handleTaskMove).not.toHaveBeenCalled();
    });

    it('goes ahead to To Do when every commit is safe, or once confirmed', async () => {
      mocks.probeKeptBranch.mockResolvedValue(CLEAN);
      expect(await move('todo')).toMatchObject({ ok: true });

      mocks.probeKeptBranch.mockResolvedValue(UNPUSHED);
      expect(await move('todo', { confirmUnsavedWork: true })).toMatchObject({ ok: true });
    });

    it('goes ahead to Done, which keeps the branch', async () => {
      mocks.getTask.mockReturnValue({ ...TASK, worktree_path: null });

      expect(await move('done')).toMatchObject({ ok: true });
      expect(mocks.probeKeptBranch).not.toHaveBeenCalled();
    });

    it.each([
      [{ base_branch: 'release' }, 'release'],
      [{ base_branch: 'release', resolved_base_branch: 'main' }, 'main'],
    ])('counts against the base the task was cut from (%o)', async (bases, baseBranch) => {
      mocks.getTask.mockReturnValue({ ...TASK, ...bases, worktree_path: null });

      await move('todo');

      expect(mocks.probeKeptBranch).toHaveBeenCalledWith(PROJECT_PATH, { name: 'feat/work', baseBranch }, expect.anything());
    });
  });

  it('goes ahead between other columns', async () => {
    mocks.getTask.mockReturnValue({ ...TASK, swimlane_id: 'todo' });

    expect(await move('review')).toMatchObject({ ok: true });
    expect(mocks.probePendingChanges).not.toHaveBeenCalled();
  });

  it('asks the probe for To Do as the desktop does: every commit counts, whatever Auto-cleanup says', async () => {
    await move('todo', {}, false);

    expect(probeOptionsOfLastCall()).toEqual({ nonInteractive: true, owner: { id: 't-1', branch: 'feat/work' } });
  });

  it.each([true, false])('asks the probe for Done as the desktop does, with Auto-cleanup %s and the linked PR', async (autoCleanup) => {
    await move('done', {}, autoCleanup);

    expect(probeOptionsOfLastCall()).toEqual({
      nonInteractive: true,
      owner: { id: 't-1', branch: 'feat/work' },
      autoCleanup,
      prNumber: 7,
      prState: 'open',
      prUrl: 'https://example.com/pull/7',
      prHeadShas: ['aaa'],
    });
  });
});
