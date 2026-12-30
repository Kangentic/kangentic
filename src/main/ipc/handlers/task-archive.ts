import { ipcMain } from 'electron';
import { IPC } from '../../../shared/ipc-channels';
import { SessionRepository } from '../../db/repositories/session-repository';
import { getProjectDb } from '../../db/database';
import {
  getProjectRepos,
  ensureTaskWorktree,
  ensureTaskBranchCheckout,
  notifySpawnBlocked,
  createTransitionEngine,
  spawnAgent,
  cleanupTaskSession,
} from '../helpers';
import { resolveProjectContext } from '../helpers/project-repos';
import { announceTaskWrite } from '../helpers/task-write-announce';
import { handlerStepReporter } from '../helpers/handler-step-report';
import { applyProfileToLane } from '../../transition-engine/column-strategy';
import { endKeptFreshStart } from '../../transition-engine/session-lifecycle';
import { loadTaskProfile } from '../helpers/task-profile';
import { withTaskLock } from '../task-lifecycle-lock';
import { createProgressCallback, clearSpawnProgress } from '../../transition-engine/spawn-progress';
import { clearHeldMessages } from '../../held-messages/held-messages';
import type { TaskRepository } from '../../db/repositories/task-repository';
import type { Swimlane, SwimlaneRole, Task, TaskUnarchiveInput } from '../../../shared/types';
import { columnsOnSameBoard } from '../../../shared/board/columns-on-board';
import { restoredLaneOrder } from '../../../shared/board/restore-lane-order';
import type { IpcContext } from '../ipc-context';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { checkWorkflowMove, isReopenMove } from '../../workflows/workflow-lock-check';
import { remapRouteToBoard } from '../../workflows/workflow-board-remap';
import type { ReopenRecord } from '../../workflows/workflow-reopen';

/**
 * Restoring an archived task into a To Do lane is a full reset, exactly as
 * TASK_MOVE treats every other route into To Do (`task-move.ts` priority 1).
 *
 * Without this the task keeps the session the move into Done deliberately
 * SUSPENDED rather than destroyed. That suspended entry stays in the PTY
 * registry (`SessionManager.suspend` mutates `status` and never deletes), and
 * `listSessions()` has no status filter, so `SESSION_LIST` keeps handing it to
 * the renderer - `syncSessions()` reinstates the orphan instead of healing it.
 * `TaskCard` resolves its session through `_sessionByTaskId`, not
 * `task.session_id`, so nulling the task pointer does not hide it either: the
 * restored card renders "Paused" for the rest of the app session.
 *
 * Startup recovery already refuses to give a non-auto-spawn task a suspended
 * placeholder (`session-startup/resume-suspended.ts`), which is why a restart
 * shows the card correctly today. This only makes the live app agree.
 *
 * Scoped to `role === 'todo'`, not to `!auto_spawn`: moving into a custom
 * non-auto-spawn column deliberately suspends and offers Resume, and a restore
 * into that same column should behave identically.
 *
 * Deliberately the SESSION-only half of TASK_MOVE's cleanup, not the full
 * `cleanupTaskResources`. The full helper force-deletes the branch
 * (`git branch -D`) whenever it removes a worktree and `git.autoCleanup` is on,
 * which defaults to true. That is safe on a move into To Do, where the user is
 * warned first, but not here: `deleteTaskWorktree` nulls `worktree_path`
 * only when the Done-time removal SUCCEEDED and always preserves `branch_name`,
 * so an archived task whose worktree was pinned at Done time (routine on
 * Windows - AV, an open editor, `node_modules` handles) still carries both
 * fields. Restoring it would then re-attempt the removal, now usually succeed
 * because the agent PTY is long dead, and force-delete the branch holding the
 * task's committed work with no confirmation anywhere in the flow.
 *
 * `cleanupTaskSession` kills the PTY and wipes the session records while leaving
 * the worktree and branch alone, which is exactly the reset this route wants.
 */
async function resetSessionForTodoRestore(
  context: IpcContext,
  task: Task,
  tasks: TaskRepository,
  laneRole: SwimlaneRole | null | undefined,
  projectId: string | null,
  projectPath: string | null,
): Promise<void> {
  if (laneRole !== 'todo') return;
  // A restore into To Do is a To Do move, which clears held messages. Done
  // holds none, so this only matters for rows from before that rule.
  if (projectId) clearHeldMessages(projectId, task.id);
  try {
    await cleanupTaskSession(context, task, tasks, projectId, projectPath);
  } catch (cleanupError) {
    // The task is already unarchived and visible. A failed teardown leaves the
    // stale card state (a paused session on a To Do card), not a broken board.
    handlerStepReporter.report(cleanupError, { tags: { area: 'archive', step: 'session_reset' } });
    console.error(`[TASK_UNARCHIVE] Session reset failed for task ${task.id.slice(0, 8)}:`, cleanupError);
  }
}

/**
 * A restore into a lane that starts no agent ends a fresh start that a pause or
 * a quit kept, as a move into such a lane does (task-move.ts, Priority 2.5).
 * Its Resume would open here on the prompt of the column it queued in. To Do is
 * left out: its restore resets the whole session.
 */
function endKeptFreshStartForRestore(
  taskId: string,
  laneRole: SwimlaneRole | null | undefined,
  projectId: string,
): void {
  if (laneRole === 'todo') return;
  const sessionRepo = new SessionRepository(getProjectDb(projectId));
  const latestRecord = sessionRepo.getLatestForTask(taskId);
  if (latestRecord) endKeptFreshStart(sessionRepo, latestRecord);
}

/**
 * The Done column a restore leaves. An archived task is in Done whichever column
 * its row names, so a row that names another falls back to the Done of the board
 * it is restored to.
 */
function doneLaneOf(columns: Swimlane[], archivedTask: Task | undefined, targetSwimlaneId: string): Swimlane | undefined {
  const archivedIn = columns.find((column) => column.id === archivedTask?.swimlane_id);
  if (archivedIn?.role === 'done') return archivedIn;
  return columnsOnSameBoard(columns, targetSwimlaneId).find((column) => column.role === 'done');
}

export function registerTaskArchiveHandlers(context: IpcContext): void {
  ipcMain.handle(IPC.TASK_LIST_ARCHIVED, () => {
    const { tasks } = getProjectRepos(context);
    return tasks.listArchived();
  });

  ipcMain.handle(IPC.TASK_LIST_ARCHIVED_PREVIEW, (_, limit: number) => {
    const { tasks } = getProjectRepos(context);
    return tasks.listArchivedPreview(limit);
  });

  ipcMain.handle(IPC.TASK_UNARCHIVE, async (event, input: TaskUnarchiveInput, projectId?: string | null) => {
    const { projectId: resolvedProjectId, projectPath: resolvedProjectPath } = resolveProjectContext(context, projectId);
    if (!resolvedProjectId) throw new RefusalError('No project is currently open');

    const { tasks, swimlanes, automations, automationRuns, attachments: attachmentRepo } = getProjectRepos(context, resolvedProjectId);

    // A restore is a person's move out of Done: the workflow lock asks first,
    // and a reopen pauses the workflow before the card leaves Done (#1334).
    const reopenRecords = await guardRestore(context, resolvedProjectId, [input.id], input.targetSwimlaneId);

    // Serialize the unarchive + spawn flow against any other in-flight
    // lifecycle op for this task. Unarchive writes the DB row synchronously,
    // but the worktree/checkout/spawn awaits below must not race with
    // TASK_DELETE / TASK_MOVE / etc.
    const restoration = withTaskLock(input.id, async () => {
      refuseLockedRestore(context, resolvedProjectId, tasks.getById(input.id), input.targetSwimlaneId);
      // Determine position at end of target lane
      const laneTasks = tasks.list(input.targetSwimlaneId);
      const position = laneTasks.length;

      const columns = swimlanes.listAll();
      const archivedTask = tasks.getById(input.id);
      const doneLane = doneLaneOf(columns, archivedTask, input.targetSwimlaneId);
      const task = tasks.unarchive(input.id, input.targetSwimlaneId, position);
      if (archivedTask) remapRouteToBoard(tasks, archivedTask, columns, input.targetSwimlaneId);

      // A card dragged out of Done lands where the lane's cards parted for it
      // (`position`, an index into the lane's order). Any other restore, or an
      // index that is not inside the lane, goes last. The lane's order is
      // written back densely either way, so "last" holds on a gapped lane too.
      tasks.reorderWithinSwimlane(
        input.targetSwimlaneId,
        restoredLaneOrder(laneTasks.map((laneTask) => laneTask.id), input.id, input.position),
      );

      // Folded through the unarchived task's Board Profile, so it comes back
      // on the same rung it was archived from.
      const toLane = applyProfileToLane(
        swimlanes.getById(input.targetSwimlaneId),
        loadTaskProfile(context, task, resolvedProjectPath),
      );

      // Guard: don't resume if target doesn't auto-spawn (backlog, done, or custom with auto_spawn=false)
      if (!toLane?.auto_spawn) {
        await resetSessionForTodoRestore(context, task, tasks, toLane?.role, resolvedProjectId, resolvedProjectPath);
        endKeptFreshStartForRestore(task.id, toLane?.role, resolvedProjectId);
        return tasks.getById(input.id);
      }

      // Report progress exactly as task-move does. Restoring from Done deletes
      // no time: the worktree has to be recreated from the preserved branch and
      // the CLI booted, and the task's suspended record survives that whole
      // window. Without a label the card sits on "Paused" behind a manual
      // "Resume session" button while the engine is already restoring the
      // conversation; with one, getTaskProgress reports 'preparing' and the
      // restore reads as continuous.
      const onProgress = createProgressCallback(context.mainWindow, task.id);
      // Emitted immediately, before any git work: the several seconds spent
      // resolving the lane and queueing the worktree op are exactly when the
      // card would otherwise still read "Paused".
      onProgress('resuming');

      // ONE `finally` for the whole labelled region, rather than a clear in each
      // exit branch. Every branch below retires the label unconditionally, so
      // per-branch calls were pure duplication - and they covered only the
      // branches someone remembered: the engine construction below (getProjectDb
      // / new SessionRepository / createTransitionEngine) sat outside every
      // `try`, so a throw there (a project DB closed by a concurrent switch)
      // stranded the card on "Resuming session..." until the 120s TTL swept it.
      try {
        // Create worktree if needed (any non-backlog column gets an agent)
        try {
          await ensureTaskWorktree(context, task, tasks, resolvedProjectPath, { onProgress, projectId: resolvedProjectId });
        } catch (worktreeError) {
          console.error('[TASK_UNARCHIVE] Worktree creation failed:', worktreeError);
          notifySpawnBlocked(context, task, 'worktree', worktreeError, resolvedProjectId);
          return tasks.getById(input.id);
        }

        // Checkout the task's branch in the main repo (non-worktree tasks only).
        // If checkout fails, the task is still unarchived but no agent is spawned.
        try {
          await ensureTaskBranchCheckout(context, task, resolvedProjectPath, { onProgress, projectId: resolvedProjectId });
        } catch (checkoutError) {
          console.error('[TASK_UNARCHIVE] Branch checkout failed:', checkoutError);
          notifySpawnBlocked(context, task, 'checkout', checkoutError, resolvedProjectId);
          return tasks.getById(input.id);
        }

        // Execute transition actions (from Done -> target) for ALL non-kill columns,
        // via the shared spawn chokepoint (spawn preamble, transition actions,
        // fallback spawn). Recovery move: unarchive is always the FIRST move out
        // of Done, so suppressAutoCommand keeps the destination column's
        // auto_command out of the resumed session - it comes up idle, ready for
        // the user to inspect, matching startup recovery (resume-suspended.ts).
        // The next normal move injects per column config. skipPromptTemplate for
        // the same reason: an unarchived task is never a fresh "do this task" run.
        if (resolvedProjectPath) {
          if (doneLane) {
            const db = getProjectDb(resolvedProjectId);
            const sessionRepo = new SessionRepository(db);
            const engine = createTransitionEngine(context, automations, automationRuns, tasks, sessionRepo, attachmentRepo, resolvedProjectId, resolvedProjectPath);

            try {
              await spawnAgent({
                context, engine, tasks, sessionRepo, task,
                fromSwimlaneId: doneLane.id,
                toLane,
                skipPromptTemplate: true,
                suppressAutoCommand: true,
                projectId: resolvedProjectId,
                projectPath: resolvedProjectPath,
                attachments: attachmentRepo,
              });
            } catch (err) {
              // The restored task sits in its column with no agent. spawnAgent reports an
              // agent that failed to start itself, and the reporter skips that error here.
              handlerStepReporter.report(err, { tags: { area: 'archive', step: 'unarchive_spawn' } });
              console.error('[TASK_UNARCHIVE] Failed to start session:', err);
            }
          }
        }

        return tasks.getById(input.id);
      } finally {
        // Mirrors task-move's Phase 3: the label goes once the restore has
        // resolved, whichever way, so a task that never reaches a live session
        // does not sit on "preparing" until the 120s TTL sweeps it.
        clearSpawnProgress(context.mainWindow, task.id);
      }
    });
    // Announced however the restore settles: the row is unarchived first, so a
    // throw in the spawn steps has still put the card back on the board.
    try {
      return await restoration;
    } catch (error) {
      await undoRestoreReopen(context, resolvedProjectId, reopenRecords);
      throw error;
    } finally {
      announceTaskWrite(context, event, resolvedProjectId, { change: 'task-updated', ids: [input.id] });
      // A drop can put the card ahead of tasks waiting for the column.
      context.sessionManager.drainQueue();
    }
  });

  ipcMain.handle(IPC.TASK_BULK_UNARCHIVE, async (event, ids: string[], targetSwimlaneId: string, projectId?: string | null) => {
    const { projectId: resolvedProjectId, projectPath: resolvedProjectPath } = resolveProjectContext(context, projectId);
    if (!resolvedProjectId) throw new RefusalError('No project is currently open');

    const { tasks, swimlanes, automations, automationRuns, attachments: attachmentRepo } = getProjectRepos(context, resolvedProjectId);
    const toLane = swimlanes.getById(targetSwimlaneId);

    // The batch restores whole or not at all as far as the lock goes: one
    // refused card refuses it before any card moves. One pause covers every
    // reopened card of a workflow.
    const reopenRecords = await guardRestore(context, resolvedProjectId, ids, targetSwimlaneId);

    // Announced however the batch settles: each task is unarchived as the loop
    // reaches it, so a throw partway has still put the earlier ones back.
    try {
      for (const id of ids) {
        // Per-task lock so each unarchive+spawn serializes against any
        // in-flight session op for that task, while different tasks remain
        // independent. Early exits inside the callback (equivalent to the
        // previous `continue`) just complete the lock for that task and move
        // the outer loop to the next id.
        await withTaskLock(id, async () => {
          refuseLockedRestore(context, resolvedProjectId, tasks.getById(id), targetSwimlaneId);
          const laneTasks = tasks.list(targetSwimlaneId);
          const position = laneTasks.length;
          const columns = swimlanes.listAll();
          const archivedTask = tasks.getById(id);
          const doneLane = doneLaneOf(columns, archivedTask, targetSwimlaneId);
          const task = tasks.unarchive(id, targetSwimlaneId, position);
          if (archivedTask) remapRouteToBoard(tasks, archivedTask, columns, targetSwimlaneId);
          // Last in the lane, written back densely so a gapped lane puts it last too.
          tasks.reorderWithinSwimlane(
            targetSwimlaneId,
            restoredLaneOrder(laneTasks.map((laneTask) => laneTask.id), id, undefined),
          );

          // Per-task fold: a bulk unarchive can carry tasks on different profiles
          // into the same column, so the auto-spawn gate is resolved per task
          // rather than once for the shared lane.
          const taskLane = applyProfileToLane(toLane, loadTaskProfile(context, task, resolvedProjectPath));
          if (!taskLane?.auto_spawn) {
            await resetSessionForTodoRestore(context, task, tasks, taskLane?.role, resolvedProjectId, resolvedProjectPath);
            endKeptFreshStartForRestore(task.id, taskLane?.role, resolvedProjectId);
            return;
          }

          // Per task, same as the single-unarchive handler above: a restore is
          // slow enough (worktree recreate + CLI boot) that the card must show
          // it is working rather than a stale "Paused".
          const onProgress = createProgressCallback(context.mainWindow, task.id);
          onProgress('resuming');

          // One `finally` for the whole labelled region, as in the single-unarchive
          // handler above. `task.id` here comes from this iteration's own
          // `tasks.unarchive(...)` inside the per-task `withTaskLock`, so the clear
          // can only ever retire this task's label, never a sibling's.
          try {
            try {
              await ensureTaskWorktree(context, task, tasks, resolvedProjectPath, { onProgress, projectId: resolvedProjectId });
            } catch (worktreeError) {
              console.error(`[TASK_BULK_UNARCHIVE] Worktree creation failed for task ${id.slice(0, 8)}:`, worktreeError);
              notifySpawnBlocked(context, task, 'worktree', worktreeError, resolvedProjectId);
              return;
            }

            // Checkout the task's branch in the main repo (non-worktree tasks only).
            // Catch per-task so one failure doesn't block the entire batch.
            try {
              await ensureTaskBranchCheckout(context, task, resolvedProjectPath, { onProgress, projectId: resolvedProjectId });
            } catch (checkoutError) {
              console.error(`[TASK_BULK_UNARCHIVE] Branch checkout failed for task ${id.slice(0, 8)}:`, checkoutError);
              notifySpawnBlocked(context, task, 'checkout', checkoutError, resolvedProjectId);
              return;
            }

            if (resolvedProjectPath) {
              if (doneLane) {
                const db = getProjectDb(resolvedProjectId);
                const sessionRepo = new SessionRepository(db);
                const engine = createTransitionEngine(context, automations, automationRuns, tasks, sessionRepo, attachmentRepo, resolvedProjectId, resolvedProjectPath);

                // Same shared-chokepoint recovery-move contract as the single
                // TASK_UNARCHIVE handler above: suppressAutoCommand +
                // skipPromptTemplate, session resumes idle.
                try {
                  await spawnAgent({
                    context, engine, tasks, sessionRepo, task,
                    fromSwimlaneId: doneLane.id,
                    // The per-task folded lane, so a bulk unarchive spawns each task
                    // on its own profile's rung rather than the column's base.
                    toLane: taskLane,
                    skipPromptTemplate: true,
                    suppressAutoCommand: true,
                    projectId: resolvedProjectId,
                    projectPath: resolvedProjectPath,
                    attachments: attachmentRepo,
                  });
                } catch (error) {
                  // As for the single restore above: the task has no agent.
                  handlerStepReporter.report(error, { tags: { area: 'archive', step: 'unarchive_spawn' } });
                  console.error('[TASK_BULK_UNARCHIVE] Failed to start session:', error);
                }
              }
            }
          } finally {
            clearSpawnProgress(context.mainWindow, task.id);
          }
        });
      }
    } catch (error) {
      await undoRestoreReopen(context, resolvedProjectId, reopenRecords);
      throw error;
    } finally {
      announceTaskWrite(context, event, resolvedProjectId, { change: 'task-updated', ids });
    }
  });
}

/**
 * The workflow lock for a restore, and the reopen pause it makes. Each task is
 * read as it is now: an archived one is in Done. A refused one throws the
 * lock's sentence, which the board shows as its refusal toast.
 */
async function guardRestore(
  context: IpcContext,
  projectId: string,
  taskIds: readonly string[],
  targetSwimlaneId: string,
): Promise<ReopenRecord[]> {
  const { tasks } = getProjectRepos(context, projectId);
  const reopened: Task[] = [];
  for (const taskId of taskIds) {
    const task = tasks.getById(taskId);
    if (!task?.workflow_id) continue;
    refuseLockedRestore(context, projectId, task, targetSwimlaneId);
    if (isReopenMove(projectId, task, targetSwimlaneId, 'renderer')) reopened.push(task);
  }
  if (reopened.length === 0) return [];
  // Loaded on use: the workflow service imports the session handlers this file shares.
  const { pauseForReopen } = await import('../../workflows/workflow-reopen');
  return pauseForReopen(context, projectId, reopened);
}

/**
 * Throw the workflow lock's sentence when it refuses this restore. Asked once
 * before the pause and again under the task lock, against the row as it is
 * then, as a move's in-lock check does: a workflow can resume in between.
 */
function refuseLockedRestore(context: IpcContext, projectId: string, task: Task | undefined, targetSwimlaneId: string): void {
  if (!task?.workflow_id) return;
  const refusal = checkWorkflowMove(context, { projectId, task, toSwimlaneId: targetSwimlaneId, origin: 'renderer', moverIsTaskAgent: false });
  if (refusal) throw new RefusalError(refusal);
}

/** A restore that failed takes back the pause its reopen made, for each card still in Done. */
async function undoRestoreReopen(context: IpcContext, projectId: string, records: ReopenRecord[]): Promise<void> {
  if (records.length === 0) return;
  const { undoReopen } = await import('../../workflows/workflow-reopen');
  await undoReopen(context, projectId, records);
}
