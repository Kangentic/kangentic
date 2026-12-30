/**
 * The last step of a project delete: `<project>/.kangentic/`, or a remote
 * project's local shell folder.
 *
 * On Windows another program can hold a file in there for a few seconds, or for
 * good (Sentry DESKTOP-86). A blocking `fs.rmSync` gave up after two seconds,
 * held main for all of them, and left the folder with only a report. The removal
 * here keeps trying for 30 seconds without blocking main, and answers with the
 * folder it had to leave, so the user is told where it is.
 *
 * That wait outlives the project's row, so the same folder can be added again
 * while it runs. `settleProjectDeletion` ends the retries first, or they would
 * delete the new project's files.
 */

import fs from '../../git/original-fs';
import path from 'node:path';
import { blockedPathInside, removalBlockOf } from '../../git/removal-block';
import { removeFolderWithinBudget } from '../../git/remove-folder-within-budget';
import { deleteRemovedWorktreesNow } from '../../git/removed-worktrees';
import { clearWorktreeLinks } from '../../git/worktree-links';
import { holderTreeOf } from '../../git/worktree-manager';
import { describeWorktreeHolders } from '../../git/zombie-reaper';
import { ranForBucket, wasSentToErrorReporting } from '../../analytics/handled-report';
import { isSamePath } from '../../shared/paths';
import { isShuttingDown } from '../../shutdown-state';
import type { ProjectFolderLeft } from '../../../shared/types';
import { handlerStepReporter } from './handler-step-report';

/** Removes a deleted project's folder. Answers with it when it stayed, or null. */
export type RemoveProjectFolder = (signal?: AbortSignal) => Promise<ProjectFolderLeft | null>;

interface ProjectFolderRemoval {
  projectPath: string;
  /** Every folder under `.kangentic/worktrees`, whose links come out first. */
  worktreePaths: readonly string[];
  /** False when those folders could not be listed, so a link may be left that nothing named. */
  worktreePathsListed: boolean;
  /** Whether the delete's reap left one of the project's processes running in its worktree. */
  reapLeftRunning: boolean;
}

/** Remove a deleted project's `.kangentic/`. Never rejects for a folder that stays. */
export async function removeProjectFolder(removal: ProjectFolderRemoval, signal?: AbortSignal): Promise<ProjectFolderLeft | null> {
  const kangenticDir = path.join(removal.projectPath, '.kangentic');
  // Worktrees a Done move set aside go first, through their own deleter and without
  // waiting for init scripts.
  const removedCopyHoldsLink = await deleteRemovedWorktreesNow(removal.projectPath);
  // The delete detached the worktrees a task on the board named. An archived task's or an
  // unrecorded one still holds its links. One that will not come out no longer keeps the
  // folder: the removal below takes a link out as a link and never enters an entry it cannot
  // identify, so live code in the main checkout stays out of its reach.
  let linksCleared = removal.worktreePathsListed && !removedCopyHoldsLink;
  for (const worktreePath of removal.worktreePaths) {
    // One attempt at a real node_modules, which the retries below cover under one clock.
    if (!(await clearWorktreeLinks(worktreePath, { removeOptions: { delays: [0], innerMaxRetries: 0 } }))) linksCleared = false;
  }
  if (!fs.existsSync(kangenticDir)) return null;
  if (!linksCleared) {
    console.warn(`[PROJECT_DELETE] A linked folder in ${kangenticDir} would not come out; removing the rest`);
  }

  const startedAt = Date.now();
  try {
    await removeFolderWithinBudget(kangenticDir, signal);
    return null;
  } catch (error) {
    const ranFor = ranForBucket(Date.now() - startedAt);
    // Named by command line only, so `none` means no holder was seen, not that there is none.
    const holders = process.env.NODE_ENV === 'test' ? [] : await describeWorktreeHolders(kangenticDir);
    const blockedBy = await removalBlockOf(error);
    if (signal?.aborted || isShuttingDown()) return null;
    // The project is gone from the list while part of its `.kangentic` folder
    // stays on disk with nothing left to sweep it.
    handlerStepReporter.report(error, {
      tags: { area: 'projects', step: 'delete_kangentic_folder' },
      detailTags: {
        ran_for: ranFor,
        holder_tree: holderTreeOf(holders),
        reap_left_running: removal.reapLeftRunning ? 'yes' : 'no',
        blocked_by: blockedBy,
        links_cleared: linksCleared ? 'yes' : 'no',
      },
    });
    console.error(`[PROJECT_DELETE] Failed to remove ${kangenticDir}:`, error);
    const blockedPath = blockedPathInside(kangenticDir, error);
    return { path: kangenticDir, reported: wasSentToErrorReporting(error), ...(blockedPath ? { blockedPath } : {}) };
  }
}

interface ProjectDeletion {
  projectPath: string;
  controller: AbortController;
  done: Promise<void>;
}

const deletionsInProgress = new Set<ProjectDeletion>();

/** Run a project's whole delete, known to `settleProjectDeletion` until it ends. */
export async function trackProjectDeletion<Result>(
  projectPath: string,
  run: (signal: AbortSignal) => Promise<Result>,
): Promise<Result> {
  const controller = new AbortController();
  let markDone: () => void = () => undefined;
  const deletion: ProjectDeletion = {
    projectPath,
    controller,
    done: new Promise<void>((resolve) => { markDone = resolve; }),
  };
  deletionsInProgress.add(deletion);
  try {
    return await run(controller.signal);
  } finally {
    deletionsInProgress.delete(deletion);
    markDone();
  }
}

/**
 * Wait for a delete of the project at `projectPath` to end, without the rest of its
 * folder retries. Every path that puts a project in a folder calls it first.
 */
export async function settleProjectDeletion(projectPath: string): Promise<void> {
  await Promise.all([...deletionsInProgress]
    .filter((deletion) => isSamePath(deletion.projectPath, projectPath))
    .map((deletion) => {
      deletion.controller.abort();
      return deletion.done;
    }));
}
