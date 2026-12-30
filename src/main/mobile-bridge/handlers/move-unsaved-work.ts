import {
  UNSAVED_WORK_ERROR_CODE,
  type CapabilityRequestMessage,
  type CapabilityResponseMessage,
  type MoveTaskRequestPayload,
  type UnsavedWorkRefusalPayload,
} from '@kangentic/protocol';
import { counted } from '../../shared/counted';
import { listOf, teardownOfColumn, type RunningWorkTeardown } from '../../agent/commands/running-work-guard';
import { probeKeptBranch, probePendingChanges, type ProbeOptions } from '../../ipc/handlers/git-diff';
import { resolveProjectDefaultBaseBranch } from '../../ipc/helpers/default-base-branch';
import { getProjectRepos } from '../../ipc/helpers/project-repos';
import type { IpcContext } from '../../ipc/ipc-context';
import { worktreeOwnerOf } from '../../git/remote-worktree';
import { checkWorkflowMove } from '../../workflows/workflow-lock-check';
import type { GitPendingChangesResult, Task } from '../../../shared/types';
import { mobileBridgeReporter } from '../mobile-bridge-report';
import { refuseWithCode } from './session-refusals';
import { toWireJson } from './wire-mappers';

/**
 * How long the check may take. The probe's fetch and PR lookup can each take
 * 5 s, and the phone gives the whole verb 10 s, which the move needs some of.
 */
export const UNSAVED_WORK_CHECK_TIMEOUT_MS = 6_000;

/** Both counts zero: the check could not say, which the phone reads as "may have unsaved work". */
const COULD_NOT_CHECK: UnsavedWorkRefusalPayload = { uncommittedFileCount: 0, unpushedCommitCount: 0 };

/**
 * Refuses a phone's move over work the person has not agreed to, or null to go
 * ahead. A move to To Do removes the worktree and its branch, and a move to
 * Done removes the worktree. Done keeps the branch, so the unpushed commits it
 * asks about are not deleted. It asks because the desktop does.
 *
 * The desktop asks first in its window, through the same probe, so a phone's
 * move reaches `handleTaskMove` unasked. The probe is asked as the desktop asks
 * it for each column, except for a task with no worktree. The desktop's To Do
 * check then reads the project folder, whose changes no teardown touches. This
 * one counts the commits on the branch the task kept, such as a Done task's,
 * which the next launch deletes from To Do.
 */
export async function refuseMoveOverUnsavedWork(
  request: CapabilityRequestMessage,
  payload: MoveTaskRequestPayload,
  context: IpcContext,
  projectId: string,
  projectPath: string,
): Promise<CapabilityResponseMessage | null> {
  if (payload.confirmUnsavedWork) return null;

  const { tasks, swimlanes } = getProjectRepos(context, projectId);
  const task = tasks.getById(payload.taskId);
  // A task that is gone is handleTaskMove's to refuse, as before.
  if (!task || task.swimlane_id === payload.targetSwimlaneId) return null;
  const column = swimlanes.getById(payload.targetSwimlaneId);
  const teardown = column ? teardownOfColumn(column, swimlanes.getById(task.swimlane_id)) : null;
  if (!teardown) return null;

  // A locked workflow task is refused by the move itself. Asked first, so the
  // phone is never offered a confirm that could not work.
  if (checkWorkflowMove(context, { projectId, task, toSwimlaneId: payload.targetSwimlaneId, origin: 'mobile', moverIsTaskAgent: false })) return null;

  const unsavedWork = await unsavedWorkOf(task, teardown, context, projectPath);
  return unsavedWork && refuseWithCode(request, UNSAVED_WORK_ERROR_CODE, refusalText(unsavedWork), toWireJson(unsavedWork));
}

/** The work the move must ask about, or null when there is none. */
async function unsavedWorkOf(
  task: Task,
  teardown: RunningWorkTeardown,
  context: IpcContext,
  projectPath: string,
): Promise<UnsavedWorkRefusalPayload | null> {
  let pending: GitPendingChangesResult | null;
  try {
    const probe = startProbe(task, teardown, context, projectPath);
    if (!probe) return null;
    pending = await withinCheckTimeout(probe);
  } catch (error) {
    mobileBridgeReporter.report(error, { tags: { stage: 'move_unsaved_work' } });
    return COULD_NOT_CHECK;
  }
  if (!pending) {
    console.warn(`[mobile-bridge] move-task ${task.id.slice(0, 8)}: the unsaved-work check took over ${UNSAVED_WORK_CHECK_TIMEOUT_MS}ms, so the move is refused`);
    return COULD_NOT_CHECK;
  }
  if (!pending.hasPendingChanges) return null;
  return { uncommittedFileCount: pending.uncommittedFileCount, unpushedCommitCount: pending.unpushedCommitCount };
}

/** The probe for this teardown, or null when there is nothing to ask about. */
function startProbe(
  task: Task,
  teardown: RunningWorkTeardown,
  context: IpcContext,
  projectPath: string,
): Promise<GitPendingChangesResult> | null {
  if (task.worktree_path) return probePendingChanges(task.worktree_path, probeOptions(task, teardown, context, projectPath));
  // Done keeps the branch, so only To Do can lose one.
  if (teardown.kind !== 'todo' || !task.branch_name) return null;
  const baseBranch = task.resolved_base_branch || task.base_branch || resolveProjectDefaultBaseBranch(context, projectPath);
  return probeKeptBranch(projectPath, { name: task.branch_name, baseBranch }, { nonInteractive: true, ...linkedPullRequest(task) });
}

/** The probe's inputs as the desktop gives them for this column, for a fetch nobody is at the desk to sign in for. */
function probeOptions(task: Task, teardown: RunningWorkTeardown, context: IpcContext, projectPath: string): ProbeOptions {
  const owner = worktreeOwnerOf(task);
  if (teardown.kind !== 'done') return { nonInteractive: true, owner };
  return {
    nonInteractive: true,
    owner,
    autoCleanup: context.configManager.getEffectiveConfig(projectPath).git.autoCleanup,
    ...linkedPullRequest(task),
  };
}

/** The task's PR, whose merged or pushed commits are not at risk. */
function linkedPullRequest(task: Task): Pick<ProbeOptions, 'prNumber' | 'prState' | 'prUrl' | 'prHeadShas'> {
  return {
    prNumber: task.pr_number,
    prState: task.pr_state,
    prUrl: task.pr_url,
    prHeadShas: [task.pr_head_sha, task.pr_head_local_sha].filter((sha): sha is string => Boolean(sha)),
  };
}

/** The probe's answer, or null when it did not come in time. */
async function withinCheckTimeout(probe: Promise<GitPendingChangesResult>): Promise<GitPendingChangesResult | null> {
  let timer: NodeJS.Timeout | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), UNSAVED_WORK_CHECK_TIMEOUT_MS);
  });
  try {
    return await Promise.race([probe, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

/** All that a phone without the code shows, so it says where the move can be finished. */
function refusalText({ uncommittedFileCount, unpushedCommitCount }: UnsavedWorkRefusalPayload): string {
  const items: string[] = [];
  if (uncommittedFileCount > 0) items.push(counted(uncommittedFileCount, 'uncommitted file'));
  if (unpushedCommitCount > 0) items.push(counted(unpushedCommitCount, 'unpushed commit'));
  const reason = items.length > 0 ? `This task has ${listOf(items)}.` : 'Could not check this task for unsaved work.';
  return `${reason} Finish the move on the desktop.`;
}
