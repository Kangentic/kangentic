import { detectPR, pullRequestBelongsToRepo } from './pr-registry';
import { withTaskLock } from '../ipc/task-lifecycle-lock';
import type { TaskRepository } from '../db/repositories/task-repository';
import type { Task } from '../../shared/types';

/**
 * The PR fields a promoted backlog item carries when its external link is a
 * pull request: a Bitbucket source imports one item per open PR, and a GitHub
 * Projects item can be a PR too. Whichever connector's `extract` claims the
 * link decides it, so nothing here names a provider. Null for any other link
 * (an issue, a work item, a card) and for no link at all.
 */
export function promotedPullRequestFields(externalUrl: string | null | undefined): { pr_url: string; pr_number: number } | null {
  const link = externalUrl?.trim();
  if (!link) return null;
  const detected = detectPR(link);
  if (!detected) return null;
  return { pr_url: detected.url, pr_number: detected.number };
}

/**
 * Write a promoted item's PR link onto the task it became, when that PR lives
 * in the project's own repository. A PR from another repository is left
 * unlinked: the linker resolves a stored number against the project's remote,
 * so the link would turn into the project's PR of the same number. Written in
 * the update-after-create shape the MCP create uses (`TaskRepository.create`
 * always writes the PR columns null), under the task lock, and never over a
 * link the task gained meanwhile. Returns the updated row, or null when nothing
 * was written; the caller announces it and starts its link-time resolve.
 */
export async function linkPromotedPullRequest(
  tasks: TaskRepository,
  taskId: string,
  externalUrl: string | null | undefined,
  projectPath: string | null,
): Promise<Task | null> {
  const fields = promotedPullRequestFields(externalUrl);
  if (!fields || !projectPath) return null;
  if (!(await pullRequestBelongsToRepo(projectPath, fields.pr_url))) return null;
  return withTaskLock(taskId, async () => {
    const task = tasks.getById(taskId);
    if (!task || task.pr_url != null || task.pr_number != null) return null;
    return tasks.update({ id: taskId, ...fields });
  });
}
