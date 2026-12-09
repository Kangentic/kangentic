import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ipcMain } from 'electron';
import { IPC } from '../../../shared/ipc-channels';
import { SessionRepository } from '../../db/repositories/session-repository';
import { getProjectDb } from '../../db/database';
import {
  getProjectRepos,
  ensureTaskWorktree,
} from '../helpers';
import { resolveProjectContext } from '../helpers/project-repos';
import { announceTaskWrite } from '../helpers/task-write-announce';
import { handlerStepReporter } from '../helpers/handler-step-report';
// Directly from the submodule for the same reason as resolveProjectContext:
// it is a pure context reader, and handler tests that vi.mock the helpers
// barrel should keep exercising the real resolution.
import { resolveEffectiveBaseBranch, findLiveSessionInDirectory } from '../helpers/task-git';
import { withTaskLock } from '../task-lifecycle-lock';
import { WorktreeManager, writeWorktreeBaseBranch } from '../../git/worktree-manager';
import { WORKTREE_EXCLUDED_DIRECTORY } from '../../git/sparse-exclusion';
import { fetchIfStale, type FetchFailureReason } from '../../git/fetch-throttle';
import { refResolvesLocally } from '../../git/base-branch';
import { classifyBaseRef, isFixedBase } from '../../git/base-ref';
import { gitAt } from '../../git/git-client';
import type { IpcContext } from '../ipc-context';
import type { Task, TaskSwitchBranchInput, TaskUpdateFromBaseInput, TaskUpdateFromBaseResult } from '../../../shared/types';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { WORKTREE_REFUSALS, isWorktreeRefusalReason } from '../../../shared/git/worktree-refusals';

export interface CarryResult {
  carriedTracked: boolean;
  carriedUntracked: string[];
  failedUntracked: string[];
  applyFailed: boolean;
}

/**
 * Carry uncommitted changes (tracked + untracked) from a project directory
 * to a newly-created worktree. Best-effort: never throws.
 */
export async function carryUncommittedChanges(
  projectPath: string,
  worktreePath: string,
  taskIdSlug: string,
): Promise<CarryResult> {
  const result: CarryResult = {
    carriedTracked: false,
    carriedUntracked: [],
    failedUntracked: [],
    applyFailed: false,
  };

  try {
    // Through `gitAt` (`execFileAsync`), whose env never carries Crashpad's
    // pipe name (child-env.ts): `apply --3way` and the reads around it run the
    // repository's filters and merge drivers.
    const mainGit = gitAt(projectPath);
    const status = await mainGit.status();

    if (status.files.length === 0 && status.not_added.length === 0) {
      return result;
    }

    // Carry tracked changes (staged + unstaged) via diff/apply, except under the
    // directory the worktree's sparse-checkout leaves out. `git apply --3way`
    // applies there cleanly, which put the excluded command file back on disk
    // and staged it in the worktree (measured), bringing back the duplicate
    // commands the exclusion exists to prevent. Those changes stay in the main
    // checkout, which is where the worktree's agent reads commands from anyway.
    const diff = await mainGit.diff(['HEAD', '--', '.', `:(exclude)${WORKTREE_EXCLUDED_DIRECTORY}`]);
    if (diff) {
      const worktreeGit = gitAt(worktreePath);
      const patchFile = path.join(os.tmpdir(), `kangentic-patch-${taskIdSlug}.patch`);
      try {
        fs.writeFileSync(patchFile, diff);
        await worktreeGit.raw(['apply', '--3way', patchFile]);
        result.carriedTracked = true;
      } catch {
        // report-ok: git could not apply the patch cleanly to the new worktree. The changes
        // stay in the main checkout, and the caller logs that they were not carried.
        result.applyFailed = true;
      } finally {
        try { fs.unlinkSync(patchFile); } catch {
          // report-ok: a patch file that cannot be removed is a leftover in the OS temp folder.
        }
      }
    }

    // Carry untracked files (git diff HEAD ignores these), with the same
    // exclusion as the diff above.
    const untrackedFiles = status.not_added.filter((filePath) => !filePath.startsWith(WORKTREE_EXCLUDED_DIRECTORY));
    for (const filePath of untrackedFiles) {
      const source = path.join(projectPath, filePath);
      const destination = path.join(worktreePath, filePath);
      // Guard against path traversal (e.g. ../../../etc/passwd)
      const resolvedDestination = path.resolve(destination);
      if (!resolvedDestination.startsWith(path.resolve(worktreePath))) {
        result.failedUntracked.push(filePath);
        continue;
      }
      try {
        fs.mkdirSync(path.dirname(resolvedDestination), { recursive: true });
        fs.copyFileSync(source, resolvedDestination);
        result.carriedUntracked.push(filePath);
      } catch {
        // report-ok: a file that cannot be copied stays in the main checkout, and the caller
        // logs how many were left there.
        result.failedUntracked.push(filePath);
      }
    }
  } catch (error) {
    // Nothing is carried to the new worktree: the uncommitted changes stay in the main
    // checkout and the handler says nothing about it.
    handlerStepReporter.report(error, { tags: { area: 'task_branch', step: 'carry_changes' } });
    console.error('[carryUncommittedChanges] Unexpected error:', error);
  }

  return result;
}

/**
 * Refuse a branch mutation while the task's own recorded session is live. One
 * definition for both handlers below, so a future change to what counts as
 * "active" cannot land in only one of them. This is the row-keyed HALF of the
 * protection; TASK_UPDATE_FROM_BASE additionally runs a cwd-keyed occupancy
 * check right before its merge, because sessions no task row points at (a
 * run_script action's `<id>-script` session, a recovery spawn whose
 * `session_id` write has not landed yet) are invisible to this predicate.
 */
function assertNoActiveTaskSession(context: IpcContext, task: Task, action: string): void {
  if (!task.session_id) return;
  const activeSession = context.sessionManager.listSessions()
    .find(session => session.id === task.session_id && (session.status === 'running' || session.status === 'queued'));
  if (activeSession) {
    throw new RefusalError(`Cannot ${action} while a session is running. Suspend the session first.`);
  }
}

export function registerTaskBranchHandlers(context: IpcContext): void {
  ipcMain.handle(IPC.TASK_SWITCH_BRANCH, async (event, input: TaskSwitchBranchInput, projectId?: string | null) => {
    const { projectId: resolvedProjectId, projectPath: resolvedProjectPath } = resolveProjectContext(context, projectId);
    if (!resolvedProjectId) throw new RefusalError('No project is currently open');

    const { tasks } = getProjectRepos(context, resolvedProjectId);
    const task = tasks.getById(input.taskId);
    if (!task) throw new RefusalError(`Task ${input.taskId} not found`);

    // Guard: must not have a running PTY session
    assertNoActiveTaskSession(context, task, 'switch branch');

    const db = getProjectDb(resolvedProjectId);
    const sessionRepo = new SessionRepository(db);

    // Announced however the switch settles: Path B writes the base branch
    // before it creates the worktree, so a failed create has still changed
    // the task.
    try {
      if (input.enableWorktree && !task.worktree_path) {
        // --- Path B: Enable worktree ---
        if (!resolvedProjectPath) throw new RefusalError('No project path available');

        // What a refusal below puts back, read before the writes overwrite it.
        const previousBaseBranch = task.base_branch;
        const previousUseWorktree = task.use_worktree;
        const previousSkipReason = task.worktree_skip_reason ?? null;

        // Update base branch and use_worktree before creating the worktree
        tasks.update({
          id: task.id,
          base_branch: input.newBaseBranch || null,
          use_worktree: 1,
        });
        Object.assign(task, tasks.getById(task.id));
        // Start with no skip reason, so a reason after the call is one this call
        // recorded. The row usually holds one from an earlier start, and both
        // recordWorktreeSkip's same-reason shortcut and a skip path that records
        // nothing would otherwise leave that stale reason to be read as this one.
        tasks.setWorktreeSkipReason(task.id, null);
        task.worktree_skip_reason = null;

        // Create the worktree. The explicit projectId matters: a task-detail
        // window can belong to a background project, and without it a failed
        // base fetch's spawn warning would stamp the ambient (wrong) project.
        // A start that fails without recording a reason of its own puts back the
        // reason the row held, so the card still says why the task runs in the
        // project folder.
        const restoreSkipReasonUnlessRecorded = (): void => {
          if (task.worktree_skip_reason == null) tasks.setWorktreeSkipReason(task.id, previousSkipReason);
        };
        try {
          await ensureTaskWorktree(context, task, tasks, resolvedProjectPath, { projectId: resolvedProjectId });
        } catch (error) {
          restoreSkipReasonUnlessRecorded();
          throw error;
        }
        const updatedTask = tasks.getById(task.id);
        if (!updatedTask?.worktree_path) {
          // ensureTaskWorktree skips on purpose for a folder that cannot have a
          // worktree and records why on the task it was handed. That is the
          // user's setup, not a defect (Sentry DESKTOP-70): put the task's
          // worktree fields back and refuse in words the edit form's toast can show.
          const skipReason = task.worktree_skip_reason;
          if (isWorktreeRefusalReason(skipReason)) {
            tasks.update({ id: task.id, base_branch: previousBaseBranch, use_worktree: previousUseWorktree });
            tasks.setWorktreeSkipReason(task.id, previousSkipReason);
            throw new RefusalError(WORKTREE_REFUSALS[skipReason]);
          }
          restoreSkipReasonUnlessRecorded();
          throw new Error('Failed to create worktree');
        }

        // Best-effort: carry uncommitted changes from main repo to worktree
        try {
          const carryResult = await carryUncommittedChanges(
            resolvedProjectPath, updatedTask.worktree_path, task.id.slice(0, 8),
          );
          if (carryResult.carriedTracked || carryResult.carriedUntracked.length > 0) {
            console.log(`[TASK_SWITCH_BRANCH] Carried uncommitted changes to worktree (tracked: ${carryResult.carriedTracked}, untracked: ${carryResult.carriedUntracked.length})`);
          }
          if (carryResult.applyFailed) {
            console.warn(`[TASK_SWITCH_BRANCH] Could not apply tracked changes to worktree. They remain in the main repo.`);
          }
          if (carryResult.failedUntracked.length > 0) {
            console.warn(`[TASK_SWITCH_BRANCH] Could not copy ${carryResult.failedUntracked.length} untracked file(s) to worktree.`);
          }
        } catch {
          // report-ok: carryUncommittedChanges catches its own failures and never throws.
          // Whatever it could not carry stays in the main checkout.
        }

        // Update session record CWD for seamless resume
        const latestRecord = sessionRepo.getLatestForTask(task.id);
        if (latestRecord && latestRecord.status === 'suspended') {
          sessionRepo.updateCwd(latestRecord.id, updatedTask.worktree_path);
          console.log(`[TASK_SWITCH_BRANCH] Updated session ${latestRecord.id.slice(0, 8)} CWD to worktree`);
        }

        // Update git config in the new worktree (best-effort)
        if (input.newBaseBranch) {
          try {
            const worktreeGit = gitAt(updatedTask.worktree_path);
            await writeWorktreeBaseBranch(worktreeGit, input.newBaseBranch);
          } catch (error) {
            // The task row has the new base and the worktree's own git config does not, so
            // a read that goes by the recorded base (the local-only commit count) uses the old.
            handlerStepReporter.report(error, { tags: { area: 'task_branch', step: 'base_branch_write' } });
          }
        }

        return tasks.getById(task.id)!;
      }

      if (task.worktree_path) {
        // --- Path A: Switch base branch (worktree exists) ---
        if (!fs.existsSync(task.worktree_path)) {
          throw new RefusalError(`Worktree directory not found: ${task.worktree_path}`);
        }

        tasks.update({ id: task.id, base_branch: input.newBaseBranch || null });

        // Update git config in the worktree (best-effort). This worktree's own
        // config, so the switch cannot change any other task's base.
        try {
          const worktreeGit = gitAt(task.worktree_path);
          await writeWorktreeBaseBranch(worktreeGit, input.newBaseBranch);
        } catch (error) {
          // As above: the worktree's git config keeps the old base while the row has the new.
          handlerStepReporter.report(error, { tags: { area: 'task_branch', step: 'base_branch_write' } });
          console.warn(`[TASK_SWITCH_BRANCH] Could not update git config in worktree`);
        }

        return tasks.getById(task.id)!;
      }

      // --- Path C: No worktree, no enableWorktree ---
      tasks.update({ id: task.id, base_branch: input.newBaseBranch || null });
      return tasks.getById(task.id)!;
    } finally {
      announceTaskWrite(context, event, resolvedProjectId, { change: 'task-updated', ids: [input.taskId] });
    }
  });

  ipcMain.handle(IPC.TASK_UPDATE_FROM_BASE, async (event, input: TaskUpdateFromBaseInput, projectId?: string | null): Promise<TaskUpdateFromBaseResult> => {
    const { projectId: resolvedProjectId, projectPath: resolvedProjectPath } = resolveProjectContext(context, projectId);
    if (!resolvedProjectId || !resolvedProjectPath) throw new RefusalError('No project is currently open');
    const projectPath = resolvedProjectPath;

    // withTaskLock so a concurrent move cannot spawn an agent into the tree
    // mid-merge (spawn paths take the same task lock first, then the git
    // queue - the same ordering as here, so no inversion).
    const update = withTaskLock(input.taskId, async (): Promise<TaskUpdateFromBaseResult> => {
      const { tasks } = getProjectRepos(context, resolvedProjectId);
      const task = tasks.getById(input.taskId);
      if (!task) throw new RefusalError(`Task ${input.taskId} not found`);

      // A running or queued PTY session owns the tree, and fast-forwarding
      // files under a live agent is exactly the "silently move an agent's
      // tree" this action must not do.
      assertNoActiveTaskSession(context, task, 'update from base');

      // v1 scope: worktree tasks only. A non-worktree task gets its base
      // fast-forwarded at spawn time (ensureTaskBranchCheckout); updating the
      // SHARED checkout on demand would additionally need an "is the main
      // checkout currently on this task's branch" guard.
      if (!task.worktree_path || !fs.existsSync(task.worktree_path)) {
        throw new RefusalError('This task has no worktree to update.');
      }
      const worktreePath = task.worktree_path;

      const baseBranch = resolveEffectiveBaseBranch(context, task, projectPath);
      return WorktreeManager.withGitLock(projectPath, async (): Promise<TaskUpdateFromBaseResult> => {
        // A tag or a commit does not move. Fetching `origin/<sha>` could only
        // fail, and report a fetch error for a base that is exactly where the
        // user put it.
        const classifiedBase = await classifyBaseRef(projectPath, baseBranch);
        if (isFixedBase(classifiedBase)) return { status: 'fixed-base', baseBranch, baseKind: classifiedBase.kind };

        // A ref object rather than a plain let: closure assignments never
        // widen a let's control-flow narrowing, while property narrowing
        // resets at the await.
        const fetchFailure: { current: { reason: FetchFailureReason; message: string } | null } = { current: null };
        const fetched = await fetchIfStale(gitAt(projectPath), projectPath, baseBranch, {
          onOutcome: (outcome) => {
            if (outcome.kind === 'failed') fetchFailure.current = { reason: outcome.reason, message: outcome.message };
          },
        });
        if (fetchFailure.current?.reason === 'no-remote') {
          return { status: 'no-remote', baseBranch };
        }
        const baseRef = `origin/${baseBranch}`;
        // Same re-verify as createWorktree: fetchIfStale's return is not proof
        // the tracking ref landed (throttle hits skip the fetch entirely).
        const verified = fetched === baseRef && await refResolvesLocally(projectPath, baseRef);
        if (!verified) {
          return {
            status: 'fetch-failed',
            baseBranch,
            reason: fetchFailure.current?.message ?? `'${baseRef}' did not resolve after fetch`,
          };
        }

        // Through `gitAt`, so the merge's hooks never get Crashpad's pipe name
        // (child-env.ts).
        const worktreeGit = gitAt(worktreePath);
        // The merge below moves whatever ref the worktree has checked out.
        // Nothing stops a user (or an agent) from checking out another branch
        // or detaching HEAD inside the tree, and a success toast claiming the
        // task's branch advanced when some other ref did would be a lie -
        // verify identity first, like checkoutBranch's own postcondition.
        if (task.branch_name) {
          const headBranch = (await worktreeGit.revparse(['--abbrev-ref', 'HEAD'])).trim();
          if (headBranch !== task.branch_name) {
            throw new RefusalError(`The worktree is checked out to '${headBranch}', not the task's branch '${task.branch_name}'. Check the task's branch out first.`);
          }
        }
        const status = await worktreeGit.status();
        const trackedChanges = status.files.filter(
          (file) => file.index !== '?' && file.working_dir !== '?',
        );
        if (trackedChanges.length > 0) return { status: 'dirty-tree', baseBranch };

        const revListOutput = (await worktreeGit.raw(['rev-list', '--left-right', '--count', `${baseRef}...HEAD`])).trim();
        const [behindRaw, aheadRaw] = revListOutput.split(/\s+/);
        const behind = Number.parseInt(behindRaw, 10) || 0;
        const ahead = Number.parseInt(aheadRaw, 10) || 0;
        if (behind === 0) return { status: 'already-up-to-date', baseBranch };

        // Cwd-keyed occupancy check, immediately before the mutation (no
        // await between them): the session_id guard above misses sessions no
        // task row points at - a run_script action's `<id>-script` session in
        // this worktree, or a startup-recovery spawn that has a live PTY here
        // but has not written `task.session_id` yet.
        const occupant = findLiveSessionInDirectory(context, worktreePath);
        if (occupant) {
          throw new RefusalError('Cannot update from base while an agent is running in this worktree. Stop it first.');
        }

        try {
          await worktreeGit.raw(['merge', '--ff-only', baseRef]);
          return { status: 'updated', baseBranch, commitCount: behind };
        } catch (mergeError) {
          // report-ok: git refuses a merge that cannot fast-forward, and the status returned
          // names which case it was, for the renderer's toast.
          const mergeMessage = mergeError instanceof Error ? mergeError.message : String(mergeError);
          // An untracked file colliding with an incoming one refuses the merge
          // with "would be overwritten". The dirty-tree check above deliberately
          // ignores untracked files, so without this the failure reports as
          // cannot-ff with ahead 0 - "this branch has its own commits" when it
          // has none. It IS an uncommitted-changes problem, so report it as one.
          if (/would be overwritten/i.test(mergeMessage)) {
            return { status: 'dirty-tree', baseBranch };
          }
          return { status: 'cannot-ff', baseBranch, ahead, behind };
        }
      }, { label: `update-from-base:${input.taskId.slice(0, 8)}` });
    });
    // Announced however the update settles, like every other task write here.
    try {
      return await update;
    } finally {
      announceTaskWrite(context, event, resolvedProjectId, { change: 'task-updated', ids: [input.taskId] });
    }
  });
}
