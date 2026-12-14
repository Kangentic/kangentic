import { SessionRepository } from '../../db/repositories/session-repository';
import { resolveOwnSessionRecord } from '../../db/repositories/session-own-record';
import { UsageHistoryRepository } from '../../db/repositories/usage-history-repository';
import { getProjectDb } from '../../db/database';
import { getProjectRepos, createTransitionEngine, resolveSpawnOverrides } from '../helpers';
import { resolveInjectionVerifier } from '../helpers/agent-spawn';
import { deliverAgentMessageInBackground } from '../../automations/turn-end/agent-message-delivery';
import { captureSessionMetrics, refineTranscriptTokens, refineTranscriptToolCounts } from './session-metrics';
import { captureGitChurn, resolveDefaultBaseBranch } from './git-stats-capture';
import { markRecordSuspended, settleQueuedRecord } from '../../transition-engine/session-lifecycle';
import { applyProfileToLane } from '../../transition-engine/column-strategy';
import { textLeftToType } from '../../transition-engine/resume-prompt-delivery';
import { clearSpawnProgress, emitSpawnProgress, type SpawnPhase } from '../../transition-engine/spawn-progress';
import { loadTaskProfile } from '../helpers/task-profile';
import { handlerStepReporter } from '../helpers/handler-step-report';
import { decideSuspendDbAction, isLiveSession } from '../../pty/session-registry';
import { isAbortError } from '../../shared/abort-utils';
import type { Session, SuspendedBy, Task } from '../../../shared/types';
import type { IpcContext } from '../ipc-context';
import { RefusalError } from '../../../shared/error-reporting/refusal';

/**
 * Persist the DB side of a session suspend: capture metrics, mark the latest
 * session record `suspended` (or `exited` for a never-started queued record),
 * and clear `task.session_id`. Idempotent - early-exits when there is no
 * session_id to clear.
 *
 * Caller MUST hold `withTaskLock(taskId)` because this writes to per-task
 * state. Synchronous on purpose: better-sqlite3 is sync, and centralizing the
 * writes here lets the idle-timeout path mirror SESSION_SUSPEND without
 * duplicating the branching.
 */
export function applySuspendDbWrites(
  context: IpcContext,
  projectId: string,
  taskId: string,
  source: SuspendedBy,
): void {
  const { tasks } = getProjectRepos(context, projectId);
  const task = tasks.getById(taskId);
  if (!task?.session_id) return;

  const db = getProjectDb(projectId);
  const sessionRepo = new SessionRepository(db);
  const usageHistoryRepo = new UsageHistoryRepository(db);
  const record = resolveOwnSessionRecord(sessionRepo, task.session_id, taskId);
  const action = decideSuspendDbAction(record);
  if (record && action === 'suspend') {
    captureSessionMetrics(
      context.sessionManager,
      sessionRepo,
      usageHistoryRepo,
      task.session_id,
      record.id,
      record.started_at,
      record.session_type,
    );
    // Refine the snapshot tokens with the transcript-derived cumulative
    // (fire-and-forget; does not block this synchronous, lock-held path).
    refineTranscriptTokens(context.sessionManager, sessionRepo, task.session_id, record.id);
    refineTranscriptToolCounts(context.sessionManager, sessionRepo, task.session_id, record.id);
    // This is the highest-value churn capture point: it fires on every
    // suspend (user pause, idle-timeout, project-relocate, settings restart)
    // while the worktree still exists and the branch still diverges from
    // base - unlike the move-to-Done capture, which in the PR flow runs after
    // the branch is already merged.
    const projectPath = context.projectRepo.getById(projectId)?.path ?? null;
    captureGitChurn(task, sessionRepo, usageHistoryRepo, record.id, projectPath, resolveDefaultBaseBranch(context, projectPath));
    markRecordSuspended(sessionRepo, record.id, source);
  } else if (record && action === 'exit-queued') {
    // A pause, not an ending (a user's Pause, a refused start, a settings
    // restart, a relocate, auto-spawn turned off): the task stays in its column
    // and is still owed its agent, so a fresh start that never ran keeps its
    // prompt for Resume.
    settleQueuedRecord(sessionRepo, record, source, 'keep');
  }
  tasks.update({ id: taskId, session_id: null });
}

/**
 * Suspend a live session and re-spawn it in place to apply a settings change
 * (a model or effort change) as CLI flags, WITHOUT re-running the destination
 * column's auto_command or transition actions and WITHOUT sending a
 * continuation prompt. The session resumes idle (the in-progress turn is
 * interrupted; the full conversation is preserved via `--resume`).
 *
 * This is the "settings change in place" restart shared by the user-driven
 * ContextBar model/effort pick (`task:setRuntimeOverride`) and the column or
 * Board Profile edit (`propagateStrategyToLiveSessions`). It is NOT the
 * column-MOVE restart: a move respawns through
 * `spawnAgent` so it can deliver the column auto_command / plan-exit continuation.
 *
 * Recovery contract: `suspend` (not `kill`) keeps `--resume <id>` valid, so on a
 * respawn failure the record stays `suspended` and the existing "Resume" UI can
 * retry. Persisting of the new model/effort override is the caller's job and must
 * happen BEFORE this runs.
 *
 * Caller MUST hold `withTaskLock(taskId)` (this mutates per-task session state)
 * and pass a resolved `projectId` / `projectPath`. Returns `{ ok: false }` rather
 * than throwing so callers can surface a reason without unwinding a batch.
 *
 * `phase` is required, not optional, for the same reason it is on
 * `suspendLiveSessionForRespawn` (task-move.ts): a respawn that promises a
 * successor must name what the user is about to see instead of the suspended
 * session's stale "Paused", and a caller must not be able to opt out by
 * omission. The label is emitted BEFORE the suspend because the mobile bridge
 * attaches whatever label is in flight to the suspend's `session-ended`
 * (read-stream.ts); without one the phone reads an in-place restart as a
 * genuine park and shows "Session ended" for the gap. It is cleared once the
 * resume has returned (or failed), the same ordering task-move's Phase 3 uses:
 * nothing downstream of this helper clears, and a leftover label would ride
 * the next real park's `session-ended` until the 120s TTL swept it.
 */
export async function restartSessionForSettingsChange(
  context: IpcContext,
  projectId: string,
  projectPath: string,
  taskId: string,
  options: {
    /** What the card and the phone show for the suspend-to-resume gap. */
    phase: SpawnPhase;
    /**
     * Text to hand the CLI as its prompt argument on resume.
     *
     * This is rung 3 of the auto_command delivery ladder: when keystroke
     * injection cannot be confirmed, the command is delivered as an argv
     * prompt instead, where arrival is guaranteed by the spawn rather than by
     * TUI timing. Omitted for the ordinary settings-change restart, which
     * resumes idle by contract.
     */
    resumePrompt?: string;
    /**
     * The agent account the session comes back on (task #1057): the continuation at a usage
     * limit names the next account with room. Omitted, the list picks as for any spawn.
     */
    accountId?: string;
    /**
     * What the agent is told as it starts, with no turn of its own (task #1248): a move to
     * another account names the account here.
     */
    sessionStartContext?: string;
  },
): Promise<{ ok: true } | { ok: false; reason: string }> {
  try {
    const { tasks, swimlanes, automations, automationRuns, attachments } = getProjectRepos(context, projectId);
    const task = tasks.getById(taskId);
    // Nothing live to restart. The persisted override is picked up on the next
    // spawn/resume via prepare-spawn, so this is a benign no-op, not a failure.
    if (!task?.session_id) return { ok: true };
    const sessionId = task.session_id;

    emitSpawnProgress(context.mainWindow, taskId, options.phase);
    // The suspend frees the column's slot for an instant. This task keeps it, or
    // the next in line would take the column from an agent only changing flags.
    const releaseColumnSlot = context.sessionManager.holdColumnSlot(projectId, taskId);
    try {
      try {
        applySuspendDbWrites(context, projectId, taskId, 'system');
        await context.sessionManager.suspend(sessionId);
      } catch (suspendError) {
        // The session keeps running on its old settings, and the caller only logs the reason.
        handlerStepReporter.report(suspendError, { tags: { area: 'session_reconcile', step: 'settings_suspend' } });
        const message = suspendError instanceof Error ? suspendError.message : String(suspendError);
        return { ok: false, reason: `suspend failed: ${message}` };
      }

      // Re-read after applySuspendDbWrites cleared session_id: executeSpawnAgent
      // walks back to getLatestForTask to decide resume-vs-fresh, and a stale
      // session_id would make it deduplicate against the just-suspended PTY. Re-read
      // the lane too in case the task moved during the unlocked suspend.
      const updatedTask = tasks.getById(taskId);
      if (!updatedTask) return { ok: false, reason: 'task disappeared during restart' };
      // Fold the task's Board Profile over the re-read lane. Without this, a
      // profile edit correctly DETECTS the delta (propagateStrategyToLiveSessions
      // compares profile-folded values) and then respawns the session on the
      // column's BASE rung - actively demoting the task off the ladder the edit
      // was meant to retune. Re-resolving the profile here (rather than reusing a
      // value from before the unlocked suspend) is also correct for a task that
      // moved columns during the gap.
      const updatedLane = applyProfileToLane(
        swimlanes.getById(updatedTask.swimlane_id),
        loadTaskProfile(context, updatedTask, projectPath),
      );
      const project = context.projectRepo.getById(projectId);

      const sessionRepo = new SessionRepository(getProjectDb(projectId));
      const engine = createTransitionEngine(
        context, automations, automationRuns, tasks, sessionRepo, attachments, projectId, projectPath,
      );

      try {
        const outcome = await engine.resumeSuspendedSession(
          updatedTask,
          updatedLane?.permission_mode,
          true, // skipPromptTemplate - resume idle, do not re-send the original prompt
          options.resumePrompt, // set only by the auto_command escalation path
          undefined, // signal
          undefined, // targetAgent - the overrides below carry the agent their model was resolved for
          undefined, // handoffPromptPrefix
          // An in-place restart keeps its conversation. An 'always_spawn_new'
          // column's forceFresh is for a task entering it, not for this.
          {
            ...resolveSpawnOverrides(updatedTask, updatedLane, project),
            forceFresh: false,
            // The session restarts where it is. It keeps the permission mode its
            // conversation was last in unless the column's own mode changed.
            keepSessionMode: true,
            ...(options.accountId ? { accountId: options.accountId } : {}),
            ...(options.sessionStartContext ? { sessionStartContext: options.sessionStartContext } : {}),
          },
        );
        // This restart resumes IDLE by contract (no prompt, no auto_command), but
        // `--resume` still runs the CLI's resume-picker context reload: a turn
        // that fires NO hooks while growing `total_output_tokens`. The status
        // heartbeat force-thinks exactly that shape unless the idle is
        // authoritative, which painted a fixed 30s spurious `thinking` on a
        // parked agent after a ContextBar model switch. Assert what the contract
        // above already guarantees. Not sticky: any real turn hook clears it.
        //
        // Skipped when a resumePrompt was supplied: that resume starts a REAL
        // turn, so asserting idle would paint a working agent as parked.
        const resumedSessionId = tasks.getById(taskId)?.session_id;
        if (resumedSessionId && !options.resumePrompt) {
          context.sessionManager.markIdleAuthoritative(resumedSessionId);
        }
        // A prompt the resume could not carry on its command line (a launch
        // that would flatten it, one over the cap) is typed in instead. The
        // engine already asserted idle for it. Escalation never brings a
        // command here for an adapter whose resume takes no prompt at all.
        const unsentPrompt = textLeftToType(outcome);
        if (resumedSessionId && unsentPrompt) {
          deliverAgentMessageInBackground(context, {
            taskId,
            sessionId: resumedSessionId,
            message: unsentPrompt,
            mode: 'immediate',
            verifier: resolveInjectionVerifier(tasks.getById(taskId)?.agent ?? null, sessionRepo, taskId),
            freshlySpawned: true,
            onOutcome: (report) => {
              if (report.outcome !== 'confirmed' && report.outcome !== 'unconfirmed') {
                console.warn(`[restart] The resume prompt for task ${taskId.slice(0, 8)} was not typed in: ${report.reason ?? report.outcome}`);
              }
            },
          });
        }
        return { ok: true };
      } catch (respawnError) {
        if (isAbortError(respawnError)) return { ok: false, reason: 'respawn aborted' };
        // The session was suspended for the change and did not come back, so the task
        // sits paused until someone resumes it.
        handlerStepReporter.report(respawnError, { tags: { area: 'session_reconcile', step: 'settings_respawn' } });
        const message = respawnError instanceof Error ? respawnError.message : String(respawnError);
        return { ok: false, reason: `respawn failed: ${message}` };
      }
    } finally {
      releaseColumnSlot();
      clearSpawnProgress(context.mainWindow, taskId);
    }
  } catch (unexpectedError) {
    // Honor the documented no-throw contract: a DB error from the repo reads or
    // applySuspendDbWrites must surface as { ok: false } so the fire-and-forget
    // SWIMLANE_UPDATE caller (void withTaskLock) cannot raise an unhandled
    // rejection. The override is already persisted, so the Resume UI can retry.
    // The restart did not happen, and its caller only logs the reason.
    handlerStepReporter.report(unexpectedError, { tags: { area: 'session_reconcile', step: 'reconcile_read' } });
    const message = unexpectedError instanceof Error ? unexpectedError.message : String(unexpectedError);
    return { ok: false, reason: `restart failed: ${message}` };
  }
}

/**
 * Read a task and reconcile its `session_id` against the live SessionRegistry.
 *
 * Four outcomes:
 *
 *   - `liveSession` set (primary path): `task.session_id` points at a
 *     running/queued registry entry. Returned as-is, no DB writes.
 *   - `liveSession` set (heal-by-taskId): `task.session_id` was null or
 *     pointed at a now-suspended/exited entry, but the registry still
 *     holds a live PTY for the same taskId. Re-link `task.session_id` to
 *     the live session and return it. The renderer's `reconcileSession`
 *     action evicts the stale row by taskId and upserts the live one.
 *   - `liveSession` null + `task.session_id` was non-null: the DB
 *     reference was stale AND no live registry entry exists for the
 *     task. Clears `task.session_id` so resume/spawn paths start clean.
 *   - `liveSession` null + `task.session_id` was already null: clean
 *     state, nothing to reconcile.
 *
 * Why this exists: every internal suspend path SHOULD pair `session.status =
 * 'suspended'` with `tasks.update({ session_id: null })`, but `requestSuspend`
 * (idle-timeout) historically didn't, and the auto-spawn placeholder safety
 * net at startup also doesn't. The heal-by-taskId fallback additionally
 * covers the project-switch round-trip race where `task.session_id` gets
 * cleared while the registry still holds a live PTY: without it the task
 * detail dialog paints "Resume session" even though the agent is alive.
 * Reconciling here means a single recovery point defends every present and
 * future drift between the DB pointer and the live registry.
 *
 * Callers: `SESSION_RESUME` and `SESSION_RECONCILE` (the original two),
 * `pauseTaskSession` (the `SESSION_SUSPEND` body, which the phone's
 * `pause-session` also runs), `task:setRuntimeOverride`, and `handleTaskMove`'s
 * Phase 1 ahead of its Priority ladder. Those three were added together (#682):
 * a natural CLI exit marks the record `exited` but leaves `task.session_id`,
 * and each of them keyed a decision on the raw pointer, so a task whose agent
 * had ended by itself was "kept alive" on a move, "suspended" on a pause, and
 * restarted or typed into on a model or effort pick. `startTaskSession` (the
 * phone's `start-session`) and `reconcileAutoSpawnChange`'s auto_spawn-off
 * suspend joined later for the same reason.
 */
export function reconcileTaskSessionRef(
  context: IpcContext,
  projectId: string,
  taskId: string,
): { task: Task; liveSession: Session | null } {
  const { tasks } = getProjectRepos(context, projectId);
  const task = tasks.getById(taskId);
  if (!task) throw new RefusalError(`Task ${taskId} not found`);

  // Read the registry entry pointed at by task.session_id once, up front.
  // Reused by both the primary path (live check) and the stale-clear log
  // line below, so we avoid a second registry lookup.
  const existing = task.session_id
    ? context.sessionManager.getSession(task.session_id)
    : undefined;

  // Primary path: DB pointer matches a live registry entry.
  if (existing && isLiveSession(existing)) {
    return { task, liveSession: existing };
  }

  // Fallback: registry may still hold a live PTY for this task even when
  // task.session_id is null or points at a now-suspended/exited entry.
  // Re-link so subsequent reads (including the renderer's session view)
  // are consistent. Grep `[SESSION_RECONCILE] Re-linked` to find hits.
  const liveByTaskId = context.sessionManager.findLiveSessionByTaskId(taskId);
  if (liveByTaskId) {
    if (task.session_id === liveByTaskId.id) {
      // Defensive: pointer already matches; nothing to write. Shouldn't
      // be reachable because the primary path would have returned this,
      // but handle it idempotently rather than rely on that invariant.
      return { task, liveSession: liveByTaskId };
    }
    const previous = task.session_id ? task.session_id.slice(0, 8) : 'null';
    console.log(
      `[SESSION_RECONCILE] Re-linked task.session_id for task ${taskId.slice(0, 8)}`
      + ` -> live session ${liveByTaskId.id.slice(0, 8)} (was: ${previous})`,
    );
    tasks.update({ id: taskId, session_id: liveByTaskId.id });
    const refreshed = tasks.getById(taskId);
    // Read back right after the update above, so a miss is a defect, never a refusal.
    if (!refreshed) throw new Error(`Task ${taskId} not found`);
    return { task: refreshed, liveSession: liveByTaskId };
  }

  // No live session anywhere. Clear a stale DB pointer if one is still set.
  if (!task.session_id) return { task, liveSession: null };

  // This log firing means a suspend path mutated the registry without
  // clearing task.session_id (idle-timeout, auto-spawn placeholder safety
  // net, or future regression). Grep this prefix to find divergence sources.
  console.log(
    `[SESSION_RECONCILE] Cleared stale task.session_id for task ${taskId.slice(0, 8)}`
    + ` (registry status: ${existing?.status ?? 'missing'})`,
  );
  tasks.update({ id: taskId, session_id: null });
  // Re-read so the returned task reference matches what subsequent
  // tasks.getById(taskId) calls will return - keeps reference identity
  // consistent for downstream code that mutates the task in place
  // (e.g. ensureTaskWorktree's Object.assign).
  const refreshed = tasks.getById(taskId);
  if (!refreshed) throw new Error(`Task ${taskId} not found`);
  return { task: refreshed, liveSession: null };
}
