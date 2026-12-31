import fs from 'node:fs';
import path from 'node:path';
import { execFileAsync } from '../utility-process/off-main-exec';
import { SessionRepository } from '../db/repositories/session-repository';
import { TaskRepository } from '../db/repositories/task-repository';
import { SwimlaneRepository } from '../db/repositories/swimlane-repository';
import type { TaskMoveRepository } from '../db/repositories/task-move-repository';
import { SessionManager } from '../pty/session-manager';
import { worktreeFolderFromPath } from '../git/worktree-folder';
import { candidateWorktreePathsFor, legacyAutoBranchNameFor } from '../git/task-worktree-folder';
import { isMarkedForAnotherTask } from '../git/worktree-task-mark';
import { isWorktreeCreationInFlight } from '../git/worktree-creation-registry';
import { clearWorktreeLinks } from '../git/worktree-links';
import { removeWithRetry } from '../git/rm-with-retry';
import { WorktreeManager, GitQueuePriority } from '../git/worktree-manager';
import { worktreeOwnerOf } from '../git/remote-worktree';
import { scheduleRemovedWorktreeDeletion } from '../git/removed-worktrees';
import { isSpareWorktreeFolder } from '../git/spare-worktree';
import { readLocalBranchSha } from '../git/worktree-head';
import { holdsPRIdentity } from '../pr/pr-identity';
import { withTaskLock } from '../ipc/task-lifecycle-lock';
import { NOTHING_LEFT_RUNNING, reapVerdictOf, type ReapVerdict } from '../ipc/helpers/reap-verdict';
import { removeSessionFolders } from '../ipc/helpers/session-folders';
import { waitForChurnRead } from '../ipc/handlers/git-stats-capture';
import { workflowKeepsRuns, type AutomationRunRepository } from '../db/repositories/automation-run-repository';
import { WorkflowRepository } from '../db/repositories/workflow-repository';
import { getExistingProjectDb } from '../db/database';
import type { Task } from '../../shared/types';
import type { LeftoverProcessEntry } from '../pty/process-tag/tagged-reap';
import type { VerifiedOwnership } from '../project-ownership/project-ownership';
import { moveIntoSetAside, purgeExpiredSetAside, type SetAsideKind } from '../project-ownership/set-aside';
import { reportHandledError } from '../analytics/error-reporting';
import { sweepExpiredUploads } from '../mobile-bridge/uploads/upload-sweep';
import { createOrphanWorktreeFacts, type OrphanWorktreeFacts } from './orphan-worktree-facts';


/**
 * When this main process started, as the boundary for the automation-run sweep.
 *
 * Module scope because it must be the PROCESS's start, not the sweep's: a run
 * started after boot belongs to this process and is live, whatever project the
 * user has since switched to. Read once so a later switch cannot advance it and
 * start sweeping this process's own live runs.
 */
const PROCESS_STARTED_AT = new Date().toISOString();

// ---------------------------------------------------------------------------
// Public entry point
// ---------------------------------------------------------------------------

/**
 * Clean up all stale resources under `.kangentic/` on project open.
 *
 * Runs two passes in order:
 *  1. Clean worktree dirs, branches, and sessions for backlog tasks
 *  2. Remove orphaned worktree, session, and task directories
 *
 * A task whose worktree folder is gone is not stale. It keeps its card and its
 * branch, and session recovery shows it as not running.
 *
 * This is the single source of truth for resource cleanup - session-startup/
 * only handles session lifecycle (resume, auto-spawn).
 *
 * Startup calls {@link cleanupStaleResourcesAsync} directly and does not await
 * it. This wrapper is retained for tests and any callers that want the sequence
 * with its defaults.
 */
export async function cleanupStaleResources(
  ownership: VerifiedOwnership,
  taskRepo: TaskRepository,
  taskMoveRepo: Pick<TaskMoveRepository, 'currentVisit' | 'listForTask'>,
  swimlaneRepo: SwimlaneRepository,
  sessionRepo: SessionRepository,
  sessionManager: SessionManager,
  automationRunRepo: AutomationRunRepository,
  onRunsInterrupted: (count: number) => void = () => {},
  // Off unless a caller passes the user's setting: a default that kills would
  // ignore it. The production path calls cleanupStaleResourcesAsync instead.
  leftovers: LeftoverSweepOptions = { stoppingEnabled: () => false, onReport: () => {} },
): Promise<void> {
  await cleanupStaleResourcesAsync(
    ownership, taskRepo, taskMoveRepo, swimlaneRepo, sessionRepo, sessionManager, automationRunRepo, onRunsInterrupted, leftovers,
  );
}

/**
 * Resource cleanup: backlog cleanup + orphan directory removal. Safe to
 * fire-and-forget during startup because it only touches tasks the rest of the
 * startup sequence does not (backlog tasks are excluded from session recovery,
 * and orphan directories are by definition not referenced by any task).
 *
 * Takes the proof rather than a path: a database that does not own this folder
 * holds no evidence that anything in it is stale, so only an owner runs this.
 */
export async function cleanupStaleResourcesAsync(
  ownership: VerifiedOwnership,
  taskRepo: TaskRepository,
  /**
   * How each To Do task arrived, so the To Do sweep leaves alone the checkout
   * of one restored from Done. Required for the reason `automationRunRepo` is:
   * a caller that dropped it would quietly delete those branches again.
   */
  taskMoveRepo: Pick<TaskMoveRepository, 'currentVisit' | 'listForTask'>,
  swimlaneRepo: SwimlaneRepository,
  sessionRepo: SessionRepository,
  sessionManager: SessionManager,
  automationRunRepo: AutomationRunRepository,
  /**
   * Told how many runs the sweep found mid-flight, so one notice can be raised
   * for the whole project open. Required rather than optional, for the same
   * reason `automationRunRepo` is: `tsc` then names every call site instead of
   * letting one silently drop the report.
   */
  onRunsInterrupted: (count: number) => void,
  /** The setting and the toast for the startup sweep. Required, like the two above. */
  leftovers: LeftoverSweepOptions,
  keepSessionIds: ReadonlySet<string> = new Set(),
): Promise<void> {
  const { projectPath } = ownership;
  // First: a leftover process holding a worktree as its cwd is what makes the
  // removals in the next two passes fail on Windows. What it left running in a
  // worktree is what the Done retry below would fail on, and the user was told.
  const leftRunning = await sweepTerminalTaskLeftovers(projectPath, taskRepo, swimlaneRepo, sessionManager, leftovers);
  await cleanBacklogTaskResources(projectPath, taskRepo, taskMoveRepo, swimlaneRepo, sessionRepo, sessionManager);
  await retryFailedDoneCleanups(projectPath, taskRepo, swimlaneRepo, leftRunning);
  // Worktrees a Done move set aside and a quit left undeleted, plus any the
  // retry above just moved. In the background: it waits while init scripts run.
  scheduleRemovedWorktreeDeletion(projectPath);
  await pruneOrphanedDirectories(ownership, taskRepo, sessionRepo, sessionManager, keepSessionIds);
  await purgeExpiredSetAside(ownership);
  await sweepExpiredUploads(ownership);
  const interrupted = sweepAutomationRuns(automationRunRepo);
  if (interrupted > 0) onRunsInterrupted(interrupted);
}

/**
 * Projects whose terminal tasks were swept this app launch, with what each
 * sweep left running. The sweep runs from `cleanupStaleResourcesAsync`, which
 * also runs on every plain project switch, and a scan reads every same-user
 * process's environment: once per launch is what the sweep is for. A later
 * open gets the first sweep's verdict, so its Done retry counts the same held
 * folder instead of reporting it. The entry is the sweep's promise, so an open
 * that arrives while the first sweep still reaps waits for its verdict.
 */
const sweptProjectVerdicts = new Map<string, Promise<ReapVerdict>>();

/**
 * Kill anything still running for a task that already reached a terminal state
 * (archived after Done, or sitting in To Do). The transition itself reaps
 * (`reapTaskLeftovers`), so this catches only what that reap missed: the app
 * crashed or quit between the move and the reap, or the reap failed outright.
 * A task parked mid-board at quit is not terminal, so its processes keep
 * running until its own terminal transition, which finds them by their tag
 * after the restart.
 *
 * Only ids this project's database shows as terminal are ever passed. A tag
 * whose task is unknown here belongs to another Kangentic instance (a
 * `/preview` build, a second install) and is never swept.
 *
 * It takes no task lock, unlike a transition's reap. A task dragged out of To
 * Do or unarchived while the sweep runs gets a new session, and the host reap
 * cannot reach it: the pty host protects every PTY it holds and everything
 * under it. The in-distro WSL reap leaves out any task with a live or starting
 * session, checked again just before its script runs, so only a session that
 * starts during the script's own run (about a second) can lose its WSL agent.
 * Holding the lock of every archived and To Do task instead would block every
 * drag of them for as long as the reap took, which a slow host and a wedged
 * `wsl.exe` can stretch to 35 s, plus up to 3 s for a PTY still parked on its
 * exit grace.
 *
 * Resolves with its verdict (`reapVerdictOf`): the tasks it left a process
 * working inside the worktree of. The Done retry right after it passes that on
 * as `reapLeftRunning`, as every terminal transition does (Sentry DESKTOP-3P).
 * A sweep that did not scan (stopping off) or failed names no task: nothing is
 * known, so a failed retry still reports.
 */
export function sweepTerminalTaskLeftovers(
  projectPath: string,
  taskRepo: TaskRepository,
  swimlaneRepo: SwimlaneRepository,
  sessionManager: Pick<SessionManager, 'reapTaskProcesses'>,
  leftovers: LeftoverSweepOptions,
): Promise<ReapVerdict> {
  const sweptVerdict = sweptProjectVerdicts.get(projectPath);
  if (sweptVerdict) return sweptVerdict;
  // With stopping off the sweep would kill nothing and report nothing (below),
  // so it skips the scan, which reads every same-user process's environment.
  // Not latched: a later open this launch sweeps if the user turns it on.
  if (!leftovers.stoppingEnabled()) return Promise.resolve(NOTHING_LEFT_RUNNING);
  // The release runs in a `.then`, after the `set` below, so a sweep that
  // throws before its first await cannot leave its failure latched.
  const sweep = runTerminalTaskSweep(projectPath, taskRepo, swimlaneRepo, sessionManager, leftovers).then((verdict) => {
    if (verdict) return verdict;
    // Let a later open this launch try again.
    sweptProjectVerdicts.delete(projectPath);
    return NOTHING_LEFT_RUNNING;
  });
  sweptProjectVerdicts.set(projectPath, sweep);
  return sweep;
}

/** The sweep itself. Resolves with its verdict, or null when it failed. */
async function runTerminalTaskSweep(
  projectPath: string,
  taskRepo: TaskRepository,
  swimlaneRepo: SwimlaneRepository,
  sessionManager: Pick<SessionManager, 'reapTaskProcesses'>,
  leftovers: LeftoverSweepOptions,
): Promise<ReapVerdict | null> {
  try {
    const terminalTasks = new Map<string, { worktreePath: string | null; title: string }>();
    for (const task of taskRepo.listArchived()) terminalTasks.set(task.id, { worktreePath: task.worktree_path, title: task.title });
    for (const lane of swimlaneRepo.listAll()) {
      if (lane.role !== 'todo') continue;
      for (const task of taskRepo.list(lane.id)) terminalTasks.set(task.id, { worktreePath: task.worktree_path, title: task.title });
    }
    if (terminalTasks.size === 0) return NOTHING_LEFT_RUNNING;
    // Only what this sweep did. A process it left running (a window, a tmux
    // server) was reported when its task ended and is still there at every
    // launch; naming it again would put the same toast up on every start. It goes
    // to `onKept` instead, which shows nothing.
    const reportActedAndHandOnKept = (entries: LeftoverProcessEntry[]): void => {
      const acted = entries.filter((entry) => entry.outcome !== 'kept');
      if (acted.length > 0) {
        leftovers.onReport(acted, new Map([...terminalTasks].map(([id, task]) => [id, task.title])), true);
      }
      const kept = entries.filter((entry) => entry.outcome === 'kept');
      if (kept.length > 0) leftovers.onKept?.(kept);
    };
    const entries = await sessionManager.reapTaskProcesses(
      projectPath,
      [...terminalTasks].map(([id, task]) => ({ id, worktreePath: task.worktreePath })),
      // A reap the host finishes after main stopped waiting is handled the same way then.
      { stop: true, onLateEntries: reportActedAndHandOnKept, wslDistros: leftovers.wslDistrosOf?.([...terminalTasks.keys()]) ?? [], caller: 'startup_sweep' },
    );
    reportActedAndHandOnKept(entries);
    return reapVerdictOf(entries);
  } catch (error) {
    console.warn('[TASK-REAP] Startup sweep failed (non-fatal):', error);
    return null;
  }
}

/** How the startup sweep reads the setting and hands its result to the toast. */
export interface LeftoverSweepOptions {
  /** The user's "Stop leftover processes" setting, read when the sweep runs. */
  stoppingEnabled: () => boolean;
  onReport: (entries: LeftoverProcessEntry[], taskTitles: ReadonlyMap<string, string>, stoppingEnabled: boolean) => void;
  /** What the sweep left running on purpose, which is never shown: a Done removal's retry asks whether it still runs. */
  onKept?: (entries: LeftoverProcessEntry[]) => void;
  /** The WSL distros the tasks' sessions ran a CLI in, so the sweep reaps there too. */
  wslDistrosOf?: (taskIds: readonly string[]) => string[];
}

/** Forget which projects were swept. Tests only. */
export function _resetTerminalTaskSweepForTests(): void {
  sweptProjectVerdicts.clear();
}

/**
 * Close out the automation runs a shutdown left open, and bound the table.
 *
 * Required, not optional, so `tsc` names every project-open site rather than
 * letting one silently skip it.
 *
 * The first half is about honesty. `synchronous-shutdown.md` forbids awaiting a
 * drain on quit, so an in-flight run cannot be finished at shutdown and a row
 * still `running` at boot is a KNOWN orphan. Without this sweep, "these
 * automations always run" is false on every restart and the row sits saying
 * `running` forever. There is deliberately NO automatic retry: a fired webhook
 * and a half-run script are not safe to repeat blind, so the user gets the
 * honest `interrupted` state instead.
 *
 * The second half is about size. Nothing else bounds the table, and a run row
 * is written per automation per move.
 *
 * Returns how many rows were marked interrupted, so a caller can say so once
 * rather than once per row.
 */
export function sweepAutomationRuns(automationRunRepo: AutomationRunRepository): number {
  try {
    const interrupted = automationRunRepo.markStaleRunsInterrupted(PROCESS_STARTED_AT);
    // A workflow's tasks keep every run until it has been done a day (task #952).
    // With that unreadable, nothing is pruned this open: a prune cannot be undone.
    let keepWorkflowIds: string[] | null = null;
    try {
      keepWorkflowIds = automationRunRepo.workflowIdsKeepingRuns(Date.now(), workflowHomedElsewhereKeepsRuns);
    } catch (keepError) {
      console.warn('[automations] Could not read which workflows keep their runs, so none were pruned:', keepError);
    }
    if (keepWorkflowIds !== null) automationRunRepo.pruneTo(undefined, keepWorkflowIds);
    if (interrupted > 0) {
      console.log(`[automations] Marked ${interrupted} interrupted run(s) from a previous session`);
    }
    return interrupted;
  } catch (sweepError) {
    // A project that cannot sweep is still a usable project.
    console.warn('[automations] Run sweep failed:', sweepError);
    return 0;
  }
}

/**
 * Whether a workflow homed in another project still keeps its tasks' runs,
 * read from that project's own database. Never creates one: a home that is gone
 * took its workflow with it, so nothing is kept for it.
 */
function workflowHomedElsewhereKeepsRuns(homeProjectId: string, workflowId: string): boolean {
  try {
    const homeDb = getExistingProjectDb(homeProjectId);
    const workflow = homeDb ? new WorkflowRepository(homeDb).getById(workflowId) : undefined;
    return workflow !== undefined && workflowKeepsRuns(workflow.state, workflow.finished_at, Date.now());
  } catch {
    // Unreadable: keep, since a prune cannot be taken back.
    return true;
  }
}

// ---------------------------------------------------------------------------
// Pass 1: Clean backlog task resources
// ---------------------------------------------------------------------------

/**
 * Whether the task is in To Do because it was restored from Done. Moves between
 * boards' To Do columns are no reset, so they are looked through to the move
 * that first brought the task into a To Do. So is a move out of a column that is
 * gone: a deleted board's To Do cannot be told from its other columns, and a
 * wrong no here deletes the branch.
 */
function wasRestoredIntoTodo(
  taskMoveRepo: Pick<TaskMoveRepository, 'currentVisit' | 'listForTask'>,
  task: Task,
  todoLaneIds: ReadonlySet<string>,
  laneIds: ReadonlySet<string>,
): boolean {
  const mayBeFromTodo = (laneId: string | null | undefined): boolean => (
    typeof laneId === 'string' && (todoLaneIds.has(laneId) || !laneIds.has(laneId))
  );
  const visit = taskMoveRepo.currentVisit(task.id, task.swimlane_id);
  if (visit?.origin === 'unarchive') return true;
  if (!mayBeFromTodo(visit?.from_swimlane_id)) return false;
  for (const move of taskMoveRepo.listForTask(task.id).reverse()) {
    if (move.origin === 'unarchive') return true;
    if (!mayBeFromTodo(move.from_swimlane_id)) return false;
  }
  return false;
}

/**
 * Remove stale worktree directories, branches, and session records for tasks
 * in every board's To Do column. To Do is the "reset everything" column - tasks
 * there should have zero resources. The exception is a task restored from
 * Done, which keeps its checkout (see the loop).
 *
 * Checks BOTH DB fields and disk state: the core failure mode is that DB
 * fields were cleared (by the revert to backlog) but stale directories or
 * branches remain on disk, blocking future worktree creation.
 *
 * This is error recovery, not normal workflow - it does NOT respect the
 * `autoCleanup` config setting.
 */
async function cleanBacklogTaskResources(
  projectPath: string,
  taskRepo: TaskRepository,
  taskMoveRepo: Pick<TaskMoveRepository, 'currentVisit' | 'listForTask'>,
  swimlaneRepo: SwimlaneRepository,
  sessionRepo: SessionRepository,
  sessionManager: SessionManager,
): Promise<number> {
  const lanes = swimlaneRepo.listAll();
  const laneIds = new Set(lanes.map((lane) => lane.id));
  const todoLaneIds = new Set(lanes.filter((lane) => lane.role === 'todo').map((lane) => lane.id));
  const backlogTasks = [...todoLaneIds].flatMap((laneId) => taskRepo.list(laneId));
  let cleaned = 0;

  // Collect branches to delete after a single `git worktree prune`
  const branchesToDelete: string[] = [];

  // Resolves once the process has exited: an agent still in its own exit holds
  // its worktree and can write its session folder back. The wait is made between
  // the kill and the remove, since one made for a row that is gone resolves at
  // once. Waited for one task at a time, because each wait comes before that
  // task's own worktree removal. No To Do task normally has a live session here.
  const endSession = async (sessionId: string): Promise<void> => {
    try {
      sessionManager.kill(sessionId);
      const sessionExited = sessionManager.awaitExit(sessionId);
      sessionManager.remove(sessionId);
      await sessionExited;
      console.log(`[RESOURCE_CLEANUP] Removed PTY session ${sessionId}`);
    } catch { /* may already be dead */ }
  };

  for (const listedTask of backlogTasks) {
    // Each task is cleaned under its lifecycle lock, from the row as it is
    // now, as `retryFailedDoneCleanups` does. The list was read before this
    // loop's awaits, and this pass runs unawaited at project open, so the user
    // can drag a listed task out to a spawning column while it runs. Cleaning
    // from the old row would then remove the new worktree, delete the new
    // session's records and null its `session_id`. Under the lock, a move of
    // the same task has either finished, and the task is no longer in To Do,
    // or waits until this task is done.
    let endedSessionIds: string[] = [];
    const cleanTask = async (): Promise<'cleaned' | 'skipped'> => {
      const task = taskRepo.getById(listedTask.id);
      if (!task || !todoLaneIds.has(task.swimlane_id)) return 'skipped';
      const shortId = task.id.slice(0, 8);

      // A task restored into To Do from Done keeps its worktree and branch on
      // purpose. The restore resets only the session (`resetSessionForTodoRestore`
      // in task-archive.ts) so it never force-deletes committed work without the
      // warning a To Do drag shows, and the next run continues that branch. This
      // sweep used to delete both on the next launch anyway. `task_moves` says how
      // the task arrived: an `unarchive` row opened this visit. A task moved out
      // and back in arrives by a move, which is a reset, and is cleaned below.
      // Only the session half of a restore cut short is finished here.
      if (wasRestoredIntoTodo(taskMoveRepo, task, todoLaneIds, laneIds)) {
        if (!task.session_id) return 'skipped';
        await endSession(task.session_id);
        endedSessionIds = sessionRepo.listIdsForTask(task.id);
        sessionRepo.deleteByTaskId(task.id);
        taskRepo.update({ id: task.id, session_id: null });
        console.log(`[RESOURCE_CLEANUP] Cleared the session of task "${task.title}" (${shortId}), restored to To Do with its worktree and branch kept`);
        return 'cleaned';
      }
      // A Backlog reset may already have cleared worktree_path, so probe every
      // directory this task could own - the legacy title-derived name, its pinned
      // folder, and the numeric name a fresh creation would choose. A folder marked
      // as another installation's task's is not one of them.
      const candidateWorktreePaths: string[] = [];
      for (const candidate of candidateWorktreePathsFor(task, projectPath)) {
        if (!await isMarkedForAnotherTask(candidate, task.id)) candidateWorktreePaths.push(candidate);
      }
      // Branches stay title-derived even though folders are numeric. Deriving this
      // from the folder name (as it used to) would silently stop cleaning stale
      // branches, inside a best-effort try/catch where nothing would report it.
      const expectedBranch = legacyAutoBranchNameFor(task);

      const hasStaleDbFields = task.worktree_path || task.branch_name || task.session_id;
      const hasStaleDirectory = candidateWorktreePaths.some((candidate) => fs.existsSync(candidate));
      const hasStaleBranch = task.branch_name || await branchExists(expectedBranch, projectPath);

      if (!hasStaleDbFields && !hasStaleDirectory && !hasStaleBranch) return 'skipped';

      // A creation still holds one of this task's paths. Its setup script runs
      // outside the git queue, and the worktree, branch and row it is about to
      // record are its own, so leave the whole task alone, as the move-failure
      // stale cleanup does. A later project open cleans what is still stale.
      const isHeldByCreation = (): boolean => {
        const heldPath = candidateWorktreePaths.find(isWorktreeCreationInFlight);
        if (!heldPath) return false;
        console.log(`[RESOURCE_CLEANUP] Skipped task "${task.title}" (${shortId}): a creation is still setting up ${heldPath}`);
        return true;
      };
      if (isHeldByCreation()) return 'skipped';

      console.log(`[RESOURCE_CLEANUP] Cleaning stale resources for task "${task.title}" (${shortId})`);

      // Kill PTY session if alive. A creation that takes no task lock (a branch
      // switch) can start during the wait for its exit, so it is asked again.
      if (task.session_id) {
        await endSession(task.session_id);
        if (isHeldByCreation()) return 'skipped';
      }

      // Delete session DB records. Their folders go once the lock is released.
      endedSessionIds = sessionRepo.listIdsForTask(task.id);
      sessionRepo.deleteByTaskId(task.id);

      // Remove worktree directories. Never one a creation holds: this pass takes
      // neither the registry nor the git queue. Checked again after the slow
      // node_modules step, since a creation that takes no task lock (a branch
      // switch) can start during it; that stops the rest of the task's cleanup
      // too, branches and row included, as the check above does.
      for (const worktreePath of candidateWorktreePaths) {
        if (!fs.existsSync(worktreePath)) continue;
        // The exit of a session ended above fired a churn capture into this worktree.
        // Let it finish before the folder goes, as every other removal does; with no
        // read in flight this returns at once.
        await waitForChurnRead(worktreePath);
        const linksCleared = await clearWorktreeLinks(worktreePath);
        if (isWorktreeCreationInFlight(worktreePath)) {
          console.log(`[RESOURCE_CLEANUP] Stopped cleaning task "${task.title}" (${shortId}): a creation started setting up ${worktreePath}`);
          return 'skipped';
        }
        // A link left in place would take the removal into what it points at.
        if (linksCleared) await removeWorktreeDirectory(worktreePath, projectPath);
        else console.warn(`[RESOURCE_CLEANUP] Left ${worktreePath}: a linked folder would not come out`);
      }

      // Collect branches to delete. They go after the loop, outside the lock.
      // A run that recreates the task's worktree first holds its branch checked
      // out, and git refuses to delete a branch a worktree has checked out.
      if (task.branch_name) branchesToDelete.push(task.branch_name);
      if (expectedBranch !== task.branch_name) branchesToDelete.push(expectedBranch);

      // Clear DB fields. The directory is already gone, so the tip is captured
      // from the local branch ref (still present: branches are deleted after this
      // loop) into `head_sha`, the anchor that outlives the checkout. The PR
      // columns and `pushed_branch` are left as they are.
      //
      // The tip is captured only for a row that still holds a PR identity: one of
      // the `PR_IDENTITY_COLUMNS` that `forgetPRLinkOnTodoReset` nulls when a To
      // Do move commits.
      // A row with none of them is a task whose PR the move forgot (or one that
      // never had one), and its leftover branch is the old work's: from a
      // `head_sha` read here, Tier 3 links the old PR on the first resolve with
      // no worktree, such as a move to a column that does not spawn. The gate
      // only decides whether to capture, so a wrong guess costs an anchor and
      // never clears a link. A task restored from Done never gets this far.
      if (hasStaleDbFields) {
        const capturedSha = task.branch_name && holdsPRIdentity(task)
          ? await readLocalBranchSha(projectPath, task.branch_name)
          : null;
        taskRepo.update({
          id: task.id,
          worktree_path: null,
          branch_name: null,
          resolved_base_branch: null,
          session_id: null,
          ...(capturedSha ? { head_sha: capturedSha } : {}),
        });
      }
      return 'cleaned';
    };
    try {
      if (await withTaskLock(listedTask.id, cleanTask) === 'cleaned') cleaned++;
    } finally {
      // Whatever the outcome, a throw included. A task left partway after its
      // rows went leaves folders no row names, and the sweep after this pass
      // refuses to clear many of them (Sentry DESKTOP-50). Outside the lock, so
      // a move of the task does not wait on the disk.
      await removeSessionFolders({ projectPath, sessionIds: endedSessionIds, sessionManager });
    }
  }

  // Single `git worktree prune` after all directories are removed,
  // then delete all stale branches in one pass
  if (branchesToDelete.length > 0) {
    try {
      await execFileAsync('git', ['worktree', 'prune'], { cwd: projectPath });
    } catch { /* best effort */ }

    for (const branchName of branchesToDelete) {
      try {
        await execFileAsync('git', ['branch', '-D', branchName], { cwd: projectPath });
        console.log(`[RESOURCE_CLEANUP] Deleted branch: ${branchName}`);
      } catch { /* branch may not exist */ }
    }
  }

  if (cleaned > 0) {
    console.log(`[RESOURCE_CLEANUP] Cleaned ${cleaned} backlog task(s) with stale resources`);
  }

  return cleaned;
}

// ---------------------------------------------------------------------------
// Pass 1b: Retry Done-task worktree cleanups that failed during the move
// ---------------------------------------------------------------------------

/**
 * Retry worktree removal for every Done task whose `worktree_path` is still
 * populated. `deleteTaskWorktree` (called on TASK_MOVE -> Done) clears that
 * field on success; a non-null value here therefore means the original
 * cleanup failed - typically because orphaned subprocesses spawned by the
 * killed Claude CLI were still holding file handles on the worktree.
 *
 * By the time the user relaunches Kangentic, those orphaned processes are
 * gone, so this pass usually succeeds on the first try. The retry moves the
 * worktree aside as the Done move does (`WorktreeManager.moveWorktreeAside`,
 * with `scheduleRemovedWorktreeDeletion` right after this pass deleting the
 * files), and falls back to the full `WorktreeManager.removeWorktree` flow
 * (node_modules cleanup -> git worktree remove --force -> removeWithRetry
 * fallback) so it handles every removal mode the original move attempted. A
 * quit before the move even started leaves exactly this row, so this pass is
 * also what finishes a Done move across a restart. On success we clear
 * `worktree_path`, which also unsticks the task for resume if the user later
 * drags it out of Done (`ensureWorktree` skips only when `worktree_path` still
 * points at a live worktree on disk; a cleared or husk path recreates it).
 *
 * Runs on every project open and on app-startup activate-all, piggybacking
 * on `cleanupStaleResourcesAsync`. The branch is preserved - only the
 * worktree directory goes away.
 *
 * Wraps each task's cleanup in `withTaskLock` so a concurrent TASK_MOVE on
 * the same task (user drags it out of Done right as we start retrying)
 * cannot race with the removal + DB clear.
 *
 * `leftRunning` is the startup sweep's verdict, required so `tsc` names every
 * caller. A process the sweep left working in a task's worktree holds the
 * folder on Windows and keeps holding it at every launch; the user was told
 * when the task ended. So that removal's failure is counted and not reported,
 * as at every terminal transition (Sentry DESKTOP-3P).
 */
export async function retryFailedDoneCleanups(
  projectPath: string,
  taskRepo: TaskRepository,
  swimlaneRepo: SwimlaneRepository,
  leftRunning: ReapVerdict,
): Promise<number> {
  const doneLanes = swimlaneRepo.listAll().filter((lane) => lane.role === 'done');

  // Include archived tasks - Done-role tasks are archived synchronously on
  // move to Done (task-move.ts), so taskRepo.list() would filter them out
  // via its `archived_at IS NULL` clause and starve this retry of the very
  // tasks it exists to handle.
  const doneTasks = doneLanes
    .flatMap((lane) => taskRepo.listAllInSwimlane(lane.id))
    .filter((task) => Boolean(task.worktree_path));
  if (doneTasks.length === 0) return 0;

  const worktreeManager = new WorktreeManager(projectPath);
  let cleaned = 0;
  let failed = 0;

  for (const task of doneTasks) {
    const outcome = await withTaskLock(task.id, async (): Promise<'cleaned' | 'failed' | 'skipped'> => {
      // Re-read the task after acquiring the lock - a concurrent TASK_MOVE
      // may have already handled this task (cleared worktree_path, moved
      // it out of Done) while we were waiting.
      const current = taskRepo.getById(task.id);
      if (!current?.worktree_path) return 'skipped';

      // Background best-effort: low priority so a user-initiated spawn jumps
      // ahead, and fail-fast so one stuck removal can't hold the queue for 15s.
      // A false return is logged below and deferred to the next project open.
      //
      // Moved aside first, as the Done move does, so its files are deleted in
      // the background and never while an init script runs (a task this
      // project open starts may be running one). In place only when the move
      // fails.
      //
      // Both calls have TWO failure modes, not one: they return false when the
      // directory is held, and they THROW when the stored path is not a direct
      // child of this project's worktrees root (assertRemovableWorktreePath).
      // The throw must be caught per task. This loop is the only removal
      // caller with no per-iteration guard, so an unhandled throw here would
      // propagate out of withTaskLock and abandon every REMAINING Done task in
      // the pass, not just the one with the bad row.
      let removed: boolean;
      try {
        removed = await worktreeManager.withLock(
          async () => {
            const movedAside = await worktreeManager.moveWorktreeAside(current.worktree_path!, { owner: worktreeOwnerOf(current), timeoutMs: 3000 });
            if (movedAside) return true;
            return worktreeManager.removeWorktree(current.worktree_path!, {
              owner: worktreeOwnerOf(current),
              timeoutMs: 3000,
              removalProfile: 'fast',
              caller: 'startup_retry',
              reapLeftRunning: leftRunning.tasksLeftRunningInWorktree.has(task.id),
            });
          },
          { priority: GitQueuePriority.BACKGROUND, label: `retry-remove-worktree:${task.id.slice(0, 8)}` },
        );
      } catch (removalError) {
        console.warn(
          `[RESOURCE_CLEANUP] Retry pass refused to remove worktree for `
          + `"${task.title}" (${task.id.slice(0, 8)}) at ${current.worktree_path}:`,
          removalError,
        );
        return 'failed';
      }
      if (!removed) {
        console.warn(
          `[RESOURCE_CLEANUP] Retry pass could not remove worktree for `
          + `"${task.title}" (${task.id.slice(0, 8)}) at ${current.worktree_path} `
          + `- will retry on next project open`
        );
        return 'failed';
      }

      taskRepo.update({ id: task.id, worktree_path: null });
      console.log(`[RESOURCE_CLEANUP] Retry pass cleaned Done-task worktree: ${task.title} (${task.id.slice(0, 8)})`);
      return 'cleaned';
    });
    if (outcome === 'cleaned') cleaned++;
    else if (outcome === 'failed') failed++;
  }

  if (cleaned > 0 || failed > 0) {
    console.log(`[RESOURCE_CLEANUP] Retry pass: cleaned ${cleaned}, still-stuck ${failed}`);
  }
  return cleaned;
}

// ---------------------------------------------------------------------------
// Pass 2: Remove orphaned directories
// ---------------------------------------------------------------------------

/**
 * Clear directories under `.kangentic/` not referenced by any task:
 *  - `worktrees/<slug>/`  - matched against the folder in task.worktree_path; set aside
 *  - `sessions/<uuid>/`   - matched against task.session_id + active PTY sessions; deleted
 *  - `tasks/<uuid>/`      - matched against task.id; set aside
 *  - `artifacts/<uuid>/`  - matched against task.id; set aside
 *
 * "No row names it" is a guess, so what a person cannot rebuild goes to
 * `.kangentic/set-aside/` instead of being deleted, and a pass that would clear
 * most of a folder clears none of it.
 */
/** @internal Exported for testing. */
export async function pruneOrphanedDirectories(
  ownership: VerifiedOwnership,
  taskRepo: TaskRepository,
  sessionRepo: SessionRepository,
  sessionManager: SessionManager,
  keepSessionIds: ReadonlySet<string> = new Set(),
): Promise<void> {
  const { projectPath } = ownership;
  const kangenticDir = path.join(projectPath, '.kangentic');
  const allTasks = [...taskRepo.list(), ...taskRepo.listArchived()];
  const taskCount = allTasks.length;

  // Worktree directories: match by the folder name in `worktree_path`, so a row
  // that spells the project's path another way still names its folder. Not
  // `worktree_folder`: it outlives the worktree, and would keep every Done task's
  // leftover here for good. A worktree is recorded on its task only once its
  // setup (the Post-Worktree Script) ends, so one a creation still holds counts
  // as referenced too. A spare worktree is no task's until one adopts it, and its
  // own startup pass decides whether it stays (`SpareWorktreePool.sweep`), so this
  // sweep never takes one. Nor one marked with a task this database does not have:
  // two installations can share a folder on a host, and that one is the other's (#1194).
  // Nor a git checkout with a name Kangentic does not make, because an agent or a person made it (#1396).
  const referencedWorktrees = new Set(
    allTasks.map(task => worktreeFolderFromPath(task.worktree_path)).filter((folder): folder is string => folder !== null),
  );
  await pruneDirectory(
    path.join(kangenticDir, 'worktrees'),
    (dirPath, name) => referencedWorktrees.has(name) || isWorktreeCreationInFlight(dirPath) || isSpareWorktreeFolder(name),
    'worktree',
    { projectPath, taskCount, setAsideKind: 'worktrees', hasJunctions: true, worktreeFacts: createOrphanWorktreeFacts(projectPath, allTasks) },
  );

  // Session directories: match by directory name (UUID). A live session's own id
  // counts too: a Command Terminal's directory is named by it, no task row holds
  // it, and a terminal can run in a project before the desktop cold-opens it (a
  // phone started it). A workflow's agent names its directory by its task id,
  // which is the workflow's.
  const liveSessions = sessionManager.listSessions();
  const referencedSessionIds = new Set([
    ...allTasks.map(task => task.id),
    ...allTasks.map(task => task.session_id).filter((sessionId): sessionId is string => Boolean(sessionId)),
    ...liveSessions.map(session => session.id),
    ...liveSessions.map(session => session.taskId),
    ...sessionRepo.listAllSessionIds(),
    ...keepSessionIds,
  ]);
  await pruneDirectory(
    path.join(kangenticDir, 'sessions'),
    (_dirPath, name) => referencedSessionIds.has(name),
    'session',
    { projectPath, taskCount },
  );

  // Task directories: match by directory name (UUID)
  const referencedTaskIds = new Set(allTasks.map(task => task.id));
  await pruneDirectory(
    path.join(kangenticDir, 'tasks'),
    (_dirPath, name) => referencedTaskIds.has(name),
    'task',
    { projectPath, taskCount, setAsideKind: 'tasks' },
  );

  // Local artifact directories (#1370): one per task id, holding the pages and
  // canvases its agents saved. They have no other copy, so an orphan is set aside.
  await pruneDirectory(
    path.join(kangenticDir, 'artifacts'),
    (_dirPath, name) => referencedTaskIds.has(name),
    'artifact',
    { projectPath, taskCount, setAsideKind: 'artifacts' },
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Grace period for the orphan-directory sweep. Spawn paths (prepare-spawn
 * session dirs, worktree creation) write directories to disk BEFORE the owning
 * id becomes visible in the DB or PTY registry, so a freshly created directory
 * can look orphaned to a concurrent sweep at cold project open. The sweep runs
 * once per cold open and genuine orphans are typically days old, so a generous
 * window costs nothing: a too-young true orphan simply survives until the next
 * cold open.
 */
const ORPHAN_DIRECTORY_GRACE_PERIOD_MS = 10 * 60 * 1000;

/**
 * The smallest count of orphans that can trip the refusal below, so a small
 * folder with two stale entries of three still gets cleaned.
 */
const ORPHAN_REFUSAL_MINIMUM = 5;

/** Folder kinds whose refused sweep was reported this run. */
const reportedSweepRefusals = new Set<string>();

/** Forget the refused sweeps reported this run. Tests only. */
export function resetSweepRefusalReports(): void {
  reportedSweepRefusals.clear();
}

/**
 * A pass that would clear most of a folder is not cleaning it. Genuine orphans
 * are a few stragglers, and an owner's database naming almost nothing on disk is
 * the shape of a wrong database, which the ownership check missed if we are here.
 */
function wouldClearMostOf(orphanCount: number, directoryCount: number): boolean {
  return orphanCount >= ORPHAN_REFUSAL_MINIMUM && orphanCount * 2 > directoryCount;
}

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/**
 * How old a refused folder's newest orphan is, as a bucket. With the task count
 * it separates the two things a refusal can mean, which Sentry DESKTOP-50 could
 * not: a wrong database that passed the ownership check names few tasks beside
 * folders still in use, and leftovers of the right one are older than its work.
 */
function orphanAgeBucket(ageMs: number): string {
  if (ageMs < HOUR_MS) return '<1h';
  if (ageMs < DAY_MS) return '1-24h';
  if (ageMs < 7 * DAY_MS) return '1-7d';
  return ageMs < 30 * DAY_MS ? '7-30d' : '>30d';
}

/** How many tasks the database holds, archived ones included, as a bucket. */
function taskCountBucket(taskCount: number): string {
  if (taskCount === 0) return '0';
  if (taskCount < 5) return '1-4';
  if (taskCount < 20) return '5-19';
  return taskCount < 100 ? '20-99' : '>=100';
}

interface PruneDirectoryOptions {
  projectPath: string;
  /** How many tasks the database holds, for a refusal's report. */
  taskCount: number;
  /** Move entries aside rather than delete them, for what a person cannot rebuild. */
  setAsideKind?: SetAsideKind;
  hasJunctions?: boolean;
  /** For worktrees: whose a folder is, by its mark or by git, and the counts a refusal reports. */
  worktreeFacts?: OrphanWorktreeFacts;
}

/**
 * Clear unreferenced subdirectories, retrying on EPERM. Skips directories
 * modified within the grace period so the sweep never races a concurrent spawn
 * path that creates directories before registering their ids. Counts first, and
 * clears nothing when the count says most of the folder would go.
 */
async function pruneDirectory(
  parentDir: string,
  isReferenced: (dirPath: string, name: string) => boolean,
  label: string,
  options: PruneDirectoryOptions,
): Promise<void> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(parentDir, { withFileTypes: true });
  } catch {
    return; // Directory doesn't exist
  }

  const directories = entries.filter((entry) => entry.isDirectory());
  const orphans: fs.Dirent[] = [];
  let newestOrphanAgeMs = Infinity;
  for (const entry of directories) {
    const dirPath = path.join(parentDir, entry.name);
    if (isReferenced(dirPath, entry.name)) continue;

    let modifiedAtMs: number;
    try {
      modifiedAtMs = (await fs.promises.stat(dirPath)).mtimeMs;
    } catch (error) {
      const statError = error as NodeJS.ErrnoException;
      console.warn(
        `[RESOURCE_CLEANUP] Skipping orphaned ${label} directory (stat failed): ${entry.name} `
        + `(code=${statError.code ?? 'unknown'} errno=${statError.errno ?? '?'} syscall=${statError.syscall ?? '?'}): ${statError.message}`
      );
      continue;
    }
    const ageMs = Date.now() - modifiedAtMs;
    if (ageMs < ORPHAN_DIRECTORY_GRACE_PERIOD_MS) {
      console.log(`[RESOURCE_CLEANUP] Skipping recently modified ${label} directory (grace period): ${entry.name}`);
      continue;
    }
    if (await options.worktreeFacts?.keepsForMark(dirPath, entry.name)) continue;
    if (await options.worktreeFacts?.keepsForeignWorktree(dirPath, entry.name)) continue;
    newestOrphanAgeMs = Math.min(newestOrphanAgeMs, ageMs);
    orphans.push(entry);
  }

  // Folders kept as somebody else's are no part of the question, so they never hide that the rest would go.
  const ownDirectoryCount = directories.length - (options.worktreeFacts?.keptCount() ?? 0);
  if (wouldClearMostOf(orphans.length, ownDirectoryCount)) {
    console.warn(
      `[RESOURCE_CLEANUP] Refused to clear ${orphans.length} of ${ownDirectoryCount} ${label} directories: `
      + 'that is most of the folder, and this database may not be the one that made them',
    );
    // Once per folder kind per run: the sweep runs at every project open, and
    // a refusal repeats on every one until the folder changes.
    if (!reportedSweepRefusals.has(label)) {
      reportedSweepRefusals.add(label);
      reportHandledError(
        new Error(`Refused an orphan sweep of most of a ${label} folder`),
        { source: 'orphan_sweep_refused', folder: label },
        {
          orphan_sweep: {
            orphans: orphans.length,
            directories: directories.length,
            newest_orphan_age: orphanAgeBucket(newestOrphanAgeMs),
            tasks: taskCountBucket(options.taskCount),
            ...await options.worktreeFacts?.refusalCounts(orphans.map((orphan) => orphan.name)),
          },
        },
        ['orphan-sweep-refused', label],
        // report-warning: the sweep cleared nothing and showed nothing; the folders stay on disk.
        'warning',
      );
    }
    return;
  }

  for (const entry of orphans) {
    const dirPath = path.join(parentDir, entry.name);
    console.log(`[RESOURCE_CLEANUP] Removing orphaned ${label} directory: ${entry.name}`);

    if (options.hasJunctions) {
      // A folder set aside is deleted by a project delete's rmSync at the latest,
      // which follows a link, so one that keeps a link stays where it is.
      if (!(await clearWorktreeLinks(dirPath))) {
        console.warn(`[RESOURCE_CLEANUP] Kept ${label} directory ${entry.name}: a linked folder would not come out`);
        continue;
      }
    }
    // Asked again after the awaits above: a worktree creation can claim the
    // path while they run.
    if (isReferenced(dirPath, entry.name)) {
      console.log(`[RESOURCE_CLEANUP] Kept ${label} directory referenced since the sweep began: ${entry.name}`);
      continue;
    }

    if (options.setAsideKind) {
      // On a failed move the folder stays where it is: moveIntoSetAside warned,
      // and a held folder is one something is still using.
      await moveIntoSetAside(options.projectPath, options.setAsideKind, dirPath);
      continue;
    }

    try {
      await removeWithRetry(dirPath);
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      console.warn(
        `[RESOURCE_CLEANUP] Could not remove orphaned ${label} directory: ${entry.name} `
        + `(code=${err.code ?? 'unknown'} errno=${err.errno ?? '?'} syscall=${err.syscall ?? '?'}): ${err.message}`
      );
    }
  }
}

/** Check if a git branch exists locally. */
async function branchExists(branchName: string, cwd: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['rev-parse', '--verify', branchName], { cwd });
    return true;
  } catch {
    return false;
  }
}

/**
 * Remove a worktree directory. Tries `git worktree remove --force` first,
 * then falls back to `fs.promises.rm`.
 *
 * Callers must run `clearWorktreeLinks` before calling this: `git worktree
 * remove` deletes what a junction points at.
 */
async function removeWorktreeDirectory(worktreePath: string, projectPath: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['worktree', 'remove', '--force', worktreePath], { cwd: projectPath });
    console.log(`[RESOURCE_CLEANUP] Removed worktree directory: ${worktreePath}`);
    return true;
  } catch {
    console.log(`[RESOURCE_CLEANUP] git worktree remove failed, falling back to manual removal`);
  }

  try {
    await removeWithRetry(worktreePath);
    console.log(`[RESOURCE_CLEANUP] Removed worktree directory: ${worktreePath}`);
    return true;
  } catch (error) {
    console.warn(`[RESOURCE_CLEANUP] Could not remove worktree directory: ${(error as Error).message}`);
  }
  return false;
}
