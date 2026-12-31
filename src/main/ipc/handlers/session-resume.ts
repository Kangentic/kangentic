/**
 * Resume a task's paused session in place: the desktop Resume button's whole
 * path, shared by its IPC handler (`SESSION_RESUME` in `sessions.ts`) and the
 * phone's `start-session` verb for a paused task (`startTaskSession` in
 * `session-start.ts`). One function, so the two cannot drift: the same lock,
 * reconcile, eligibility gate, worktree ensure, label, and engine call.
 *
 * What it deliberately does NOT do is run the column's enter automations or
 * deliver its message for a task that has not changed column since its pause:
 * `engine.resumeSuspendedSession` resumes the conversation idle, with the
 * column's model, effort and permission. A Resume on a paused task in Code
 * Review therefore does not send `/code-review` again, on the desktop or from
 * a phone.
 *
 * A task that ENTERED its column after its agent was paused is the exception.
 * A move starts no paused agent, so that entry ran only its rows that need no
 * agent (`agentPaused` on the move). The one exception is the owner's move of
 * an idle-paused task (`liftsIdlePause`), which starts the agent itself. The Resume then goes through
 * `spawnAgent` with `resumesEntry` and does the rest of what the entry would
 * have done: the column's own session strategy (a fresh conversation in Code
 * Review, the main conversation resumed in Executing) and its rows that need
 * the agent, such as the `/code-review` message. An entry out of Done (a drag
 * back or an unarchive) is a recovery move: it ran none of the rows, and the
 * Resume sends the agent nothing (`suppressAutoCommand`), so they stay unrun.
 *
 * Messages held for the task while it was paused (src/main/held-messages) do
 * go out: in the resume's opening message, after any prompt the Resume
 * carries.
 *
 * `resumeTaskOnOpen` (`session-resume-on-open.ts`) comes through here too, with
 * `plainResume`, when the user opens a task the idle timeout paused. That one
 * sends nothing: it starts only by resuming the conversation as it stands.
 *
 * An agent's `kangentic_resume_task`, made at the owner's request, comes
 * through here as well (`resumeTaskForAgent`, `session-resume-for-agent.ts`).
 * It holds its message first, so the message rides this opening with any other
 * held message, once.
 */
import type Database from 'better-sqlite3';
import { withTaskLock } from '../task-lifecycle-lock';
import { SessionRepository } from '../../db/repositories/session-repository';
import { getProjectDb } from '../../db/database';
import { getProjectRepos, ensureTaskWorktree, createTransitionEngine, resolveSpawnOverrides, spawnAgent } from '../helpers';
import { resolveInjectionVerifier } from '../helpers/agent-spawn';
import { deliverOwedMessages, oweMessagesWhileQueued } from '../helpers/owed-message-delivery';
import { claimHeldMessages, composeOpeningMessage, deferHeldUntilTurnEnd, deliverOpeningRemainder, type OpeningMessage } from '../../held-messages/held-messages';
import type { SpawnOverrides } from '../../transition-engine/transition-engine';
import { TaskMoveRepository } from '../../db/repositories/task-move-repository';
import { columnsOnSameBoard } from '../../../shared/board/columns-on-board';
import { doneColumn } from '../../../shared/workflows/workflow-route';
import { firstMessageTemplateFor } from '../../../shared/automations/first-message';
import { createFirstMessageGate } from '../../automations/first-message-gate';
import { resolveProjectContext } from '../helpers/project-repos';
import { wrapWorktreeSetupError } from '../helpers/worktree-setup-error';
import { handlerStepReporter } from '../helpers/handler-step-report';
import { applyProfileToLane } from '../../transition-engine/column-strategy';
import { owedPromptOf, resolveResumeLineage } from '../../transition-engine/resume-conversation-guard';
import { owedQueuedPromptOf } from '../../transition-engine/owed-queued-prompt';
import { owedMessagesOf } from '../../transition-engine/owed-messages';
import { textLeftToType } from '../../transition-engine/resume-prompt-delivery';
import { forgetRecapSession } from '../../automations/turn-end/recap-turns';
import { loadTaskProfile } from '../helpers/task-profile';
import { reconcileTaskSessionRef } from './session-reconcile';
import { abortInFlightResume, registerResumeController, releaseResumeController } from './session-resume-controllers';
import { claimSpawnProgress } from '../../transition-engine/spawn-progress';
import { isAbortError } from '../../shared/abort-utils';
import { resumeBlockMessage, resumeBlockReasonForTask } from '../../../shared/sessions/session-resume-eligibility';
import type { LaunchStartPath, Session, Task } from '../../../shared/types';
import type { SpawnFailureStep } from '../helpers/task-git';
import type { IpcContext } from '../ipc-context';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { reportPreflightFailure } from '../../pty/agent-launch-report';
import { worktreeFailureCause } from '../../git/worktree-errors';

/**
 * The move that put the task in its current column, when it came after the
 * task's agent was paused: the conversation a plain Resume would reopen is
 * from before that entry. Null when the task has not changed column since the
 * pause (a reorder within it records no move), or when the pause or the entry
 * has no recorded time.
 */
export function columnEnteredWhilePaused(
  db: Database.Database,
  sessionRepo: SessionRepository,
  task: Task,
): { fromSwimlaneId: string | null } | null {
  const paused = sessionRepo.getLatestForTask(task.id);
  if (paused?.status !== 'suspended' || !paused.suspended_at) return null;
  const entry = new TaskMoveRepository(db).currentVisit(task.id, task.swimlane_id);
  if (!entry || entry.at <= paused.suspended_at) return null;
  return { fromSwimlaneId: entry.from_swimlane_id };
}

/**
 * The refusal a Resume (or a phone Start of a paused task) gets for a task in
 * To Do, in Done, or archived, read before the caller queues on the task lock.
 * A move to Done holds that lock through its suspend, reap and worktree
 * removal, which took 17 s on a project with a large `node_modules`, so a
 * refusal that waited for the lock reached the user only after all of it.
 *
 * An early exit only: the locked checks still decide, and still catch a move
 * that commits after this read. Plain reads, never `reconcileTaskSessionRef`,
 * which writes. Null when the task has a live session, because the locked
 * self-heal hands that back even on an archived task, and null when the task is
 * gone or a read throws, so the locked path reports those as it always has.
 */
export function resumeRefusalBeforeLock(context: IpcContext, projectId: string, taskId: string): string | null {
  try {
    const { tasks, swimlanes } = getProjectRepos(context, projectId);
    const task = tasks.getById(taskId);
    if (!task) return null;
    if (context.sessionManager.findLiveSessionByTaskId(taskId)) return null;
    const lane = swimlanes.getById(task.swimlane_id);
    const blocked = resumeBlockReasonForTask({ task, laneRole: lane?.role });
    return blocked ? resumeBlockMessage(blocked) : null;
  } catch {
    // report-ok: an early exit only. The locked path makes the same reads, and one that
    // throws there rejects the Resume to its caller.
    return null;
  }
}

/** The two steps an accepted resume can fail at. */
export type ResumeFailureStep = Extract<SpawnFailureStep, 'worktree' | 'agent'>;

/** What Phase 1 decided, reported through `onAccepted`. */
export type ResumeAcceptance =
  /** A live session already exists for the task; it is returned and nothing spawns. */
  | 'live'
  /** The resume will run: the worktree ensure, then the engine's resume. */
  | 'resuming';

/** Why a resume that resolved started no agent, reported through `onNothingStarted`. */
export type ResumeWithoutStart =
  /** The session it resolves with was already running, from another start. */
  | 'live'
  /** The column's start after an entry while paused failed. `spawnAgent` raised its notice. */
  | 'start_failed';

export interface ResumeTaskSessionOptions {
  /** The interaction-time project; falls back to the current one (project-scoped-ipc.md). */
  projectId?: string | null;
  /** Prompt the resumed CLI receives. The desktop passes it through; the phone never sends one. */
  resumePrompt?: string;
  /**
   * Called once, when Phase 1 has decided, before any git work. Not called
   * when Phase 1 throws (no project, a refused column, a missing task), or when
   * a cancel lands before Phase 1 runs, which resolves null. Lets a
   * caller with a short answer budget, the phone's `start-session`, reply on
   * acceptance and leave the slow part running, the way `move-task` replies on
   * `handleTaskMove`'s `onCommitted`.
   */
  onAccepted?: (acceptance: ResumeAcceptance) => void;
  /**
   * Called once, just before the rejection, when an accepted resume fails:
   * `'worktree'` with the git error itself (not the "Worktree setup failed"
   * wrapper the rejection carries), `'agent'` when anything in Phase 3 after
   * its refusal check fails: the profile fold, the engine setup, the engine
   * resume, or the session check after it. Not called for a refusal, in either phase,
   * or for an abort. For a caller that answered before the work ran and has
   * no rejection to show, the phone's `start-session`. The desktop Resume
   * passes none: the renderer toasts the rejection itself.
   */
  onFailed?: (step: ResumeFailureStep, error: unknown, task: Task) => void;
  /**
   * Called once, just before this resolves, when it started no agent for a
   * reason its result does not tell: see `ResumeWithoutStart`. Not called for an
   * abort, which resolves null.
   */
  onNothingStarted?: (reason: ResumeWithoutStart) => void;
  /** What started this, when it is not the Resume button: a phone, the automatic retry, or an open. */
  startPath?: LaunchStartPath;
  /**
   * A resume Kangentic makes on the user's behalf (`resumeTaskOnOpen`), which
   * must not send the agent anything: nobody typed a message, and a message is
   * a paid turn. `stillEligible` is re-checked under the task lock in both
   * locked phases, since the user may have paused, moved or resumed the task
   * while this waited, and false resolves null with nothing started. It claims
   * no held messages (they wait for the next turn end, `deferHeldUntilTurnEnd`)
   * and starts only by resuming the conversation (`SpawnOverrides.resumeOnly`).
   * `onDeclined` runs when the engine refuses that start, which it can only
   * decide after the git phase.
   */
  plainResume?: { stillEligible: (task: Task) => boolean; onDeclined: () => void };
}

/**
 * Resolves with the resumed session, the live one Phase 1 found, or null when
 * a newer resume, a suspend, a reset, or a project relocation aborted this one.
 * Rejects with the desktop's own Resume copy for a To Do, Done, or archived
 * task, and with "Worktree setup failed: ..." when the git phase fails. A
 * refusal the task's row already shows rejects at once
 * (`resumeRefusalBeforeLock`), without waiting on the task lock.
 *
 * Cancels any resume already in flight for the task first, for every caller
 * but a refused one. A second Resume click replaces the first, and a phone
 * Resume does exactly what a desktop one does (decided for the phone
 * deliberately: it mirrors the desktop, rather than registering alongside the
 * way the phone's plain Start does in `autoSpawnForTask`).
 */
export function resumeTaskSession(
  context: IpcContext,
  taskId: string,
  options: ResumeTaskSessionOptions = {},
): Promise<Session | null> {
  // Refuse a To Do, Done or archived task BEFORE cancelling anything or
  // queueing on the lock: a refused click must not cancel another resume (the
  // same order `handleTaskMove`'s workflow pre-check keeps), and a move to Done
  // holds the lock through its whole teardown. A rejected promise rather than a
  // throw, since callers chain on the result. The id the locked path
  // resolves, read without `resolveProjectContext`'s project lookup, which can
  // throw before there is a promise to reject.
  const precheckProjectId = options.projectId ?? context.currentProjectId;
  const refusal = precheckProjectId ? resumeRefusalBeforeLock(context, precheckProjectId, taskId) : null;
  if (refusal) {
    console.log(`[SESSION_RESUME] Refused resume for task ${taskId.slice(0, 8)} before the task lock: ${refusal}`);
    return Promise.reject(new RefusalError(refusal));
  }

  // Cancel any in-flight resume BEFORE queueing on the lock. Moving this
  // outside the lock is required because Phase 2 (worktree git I/O) runs
  // unlocked - a second resume must be able to cancel the first's in-flight
  // fetch. Aborting inside the lock would deadlock: we'd be waiting for a
  // holder stuck in the now-unlocked git op.
  abortInFlightResume(taskId);
  const resumeController = new AbortController();
  registerResumeController(taskId, resumeController);
  const { signal } = resumeController;

  // Reported here first, for every caller: the Resume button passes no
  // `onFailed`, so a worktree or engine failure from it reached Sentry nowhere.
  // The callers that do pass one (`notifySpawnBlocked`) then find the error
  // marked and send nothing more. A throwing hook must not replace the failure
  // it reports.
  const reportFailure = (step: ResumeFailureStep, error: unknown, task: Task): void => {
    reportPreflightFailure({
      cause: step === 'worktree' ? worktreeFailureCause(error) : 'resume',
      error,
      agent: task.agent_override ?? task.agent,
      startPath: options.startPath ?? 'board',
    });
    try {
      options.onFailed?.(step, error, task);
    } catch (hookError) {
      // The resume's own failure was reported above. The caller's hook is what tells the
      // user (the spawn-blocked notice, a phone's answer), and that is what is lost.
      handlerStepReporter.report(hookError, { tags: { area: 'session_resume', step: 'caller_hook' } });
      console.warn('[SESSION_RESUME] onFailed hook threw:', hookError);
    }
  };

  return (async (): Promise<Session | null> => {
    try {
      const { projectId: resolvedProjectId, projectPath: resolvedProjectPath } = resolveProjectContext(context, options.projectId);
      if (!resolvedProjectId) throw new RefusalError('No project is currently open');

      const { tasks, automations, automationRuns, swimlanes, attachments: attachmentRepo } = getProjectRepos(context, resolvedProjectId);

      try {
        // Phase 1 (locked, short): validate task + lane, build plan.
        // Self-heal contract: if main already has a live PTY for this task,
        // return it instead of throwing. The renderer's view can drift after
        // rapid project switches (sessions[] entries with status='suspended'
        // for tasks whose registry entry is actually 'running'). Rather than
        // surfacing an error the user can't recover from without a restart,
        // we treat resume as idempotent and return the existing handle. The
        // renderer's resumeSession action replaces the stale entry and sets
        // activeSessionId, restoring the terminal attachment. That branch stays
        // AHEAD of the eligibility check below: handing back a PTY that already
        // exists spawns nothing, and it is the only path that re-attaches a
        // drifted renderer, including one drifted onto an archived task.
        const phase1Result = await withTaskLock(taskId, async () => {
          // A Pause or a newer resume can cancel this one while it waits for
          // the lock. It then stops here, before it accepts or labels the task.
          signal.throwIfAborted();
          const { task, liveSession } = reconcileTaskSessionRef(context, resolvedProjectId, taskId);
          if (liveSession) {
            return { kind: 'live' as const, session: liveSession };
          }
          const lane = swimlanes.getById(task.swimlane_id);
          const blocked = resumeBlockReasonForTask({ task, laneRole: lane?.role });
          if (blocked) throw new RefusalError(resumeBlockMessage(blocked));
          if (options.plainResume && !options.plainResume.stillEligible(task)) return { kind: 'declined' as const };
          return { kind: 'spawn' as const, task };
        });

        if (phase1Result.kind === 'declined') return null;
        if (phase1Result.kind === 'live') {
          console.log(
            `[SESSION_RESUME] Self-heal: returning live session for task ${taskId.slice(0, 8)}`
            + ` (renderer view was stale)`,
          );
          options.onAccepted?.('live');
          options.onNothingStarted?.('live');
          return phase1Result.session;
        }
        const planTask = phase1Result.task;
        options.onAccepted?.('resuming');

        // Label the resume, as restoring from Done does (task-archive.ts), so
        // neither the desktop card nor a phone's reads "Paused" behind a Resume
        // button through a git phase that can take seconds. Only now: the
        // self-heal above spawns nothing. The `finally` below releases it on
        // every exit. A claim rather than a plain clear, because a phone Start
        // of the same task, or the newer resume that aborts this one, can label
        // the task before this one unwinds.
        const progress = claimSpawnProgress(context.mainWindow, taskId);
        progress.onProgress('resuming');
        // The git phase can report once more between an abort and its own
        // rejection (the post-worktree script's heartbeat). That push would
        // take the label back from the resume that aborted this one, and this
        // claim's release would then clear the newer resume's label.
        const onProgress = (phase: string): void => {
          if (!signal.aborted) progress.onProgress(phase);
        };
        try {
          // Phase 2 (unlocked, slow): git I/O. Serialized per-project by
          // WorktreeManager.projectQueues. AbortSignal cancels in-flight fetch
          // when SESSION_SUSPEND / a newer resume / SESSION_RESET fires.
          try {
            // The explicit projectId: if the user switches projects during this
            // slow git phase, a base-fetch failure's spawn warning must stamp
            // the resumed task's project, not whatever became ambient.
            await ensureTaskWorktree(context, planTask, tasks, resolvedProjectPath, { signal, onProgress, projectId: resolvedProjectId });
          } catch (worktreeError) {
            if (isAbortError(worktreeError)) throw worktreeError;
            reportFailure('worktree', worktreeError, planTask);
            throw wrapWorktreeSetupError(worktreeError);
          }

          // Phase 3 (locked, short): CAS-check invariants, then spawn the PTY
          // and write session_id. Re-read task because Phase 2 could have raced
          // with a concurrent handler that cleared session_id, moved the task
          // to To Do, or already spawned a session.
          return await withTaskLock(taskId, async () => {
            signal.throwIfAborted();
            // Reconcile against the registry: if a concurrent handler spawned a
            // live session during our Phase 2 gap, return it (don't duplicate).
            // If session_id is stale (registry-suspended/missing), reconcile
            // clears it so we proceed to spawn fresh.
            const { task: current, liveSession } = reconcileTaskSessionRef(context, resolvedProjectId, taskId);
            if (liveSession) {
              options.onNothingStarted?.('live');
              return liveSession;
            }
            // Re-read, not the Phase 1 snapshot: the task could have been moved or
            // archived (a move to Done archives in the same tick) during the
            // unlocked git I/O above. Read off the column's own row, since the
            // profile fold below passes `role` through untouched. A refusal is
            // the user's answer, not a failure, so it stays outside the try
            // that reports one.
            const currentRow = swimlanes.getById(current.swimlane_id);
            const currentBlocked = resumeBlockReasonForTask({ task: current, laneRole: currentRow?.role });
            if (currentBlocked) throw new RefusalError(resumeBlockMessage(currentBlocked));
            if (options.plainResume && !options.plainResume.stillEligible(current)) return null;

            // Every throw from here on is a resume that failed after a phone was
            // told `starting`: the profile fold and the engine setup as much as
            // the engine call, so all of them report through onFailed.
            try {
              // Folded through the task's Board Profile so an explicit Resume
              // restarts on the same rung the task was running, not the
              // column's base settings.
              const currentLane = applyProfileToLane(currentRow, loadTaskProfile(context, current, resolvedProjectPath));
              const db = getProjectDb(resolvedProjectId);
              const sessionRepo = new SessionRepository(db);
              const engine = createTransitionEngine(
                context, automations, automationRuns, tasks, sessionRepo, attachmentRepo,
                resolvedProjectId, resolvedProjectPath,
              );
              const project = context.projectRepo.getById(resolvedProjectId);
              const entryWhilePaused = currentRow && currentLane?.auto_spawn
                ? columnEnteredWhilePaused(db, sessionRepo, current)
                : null;
              if (currentRow && entryWhilePaused) {
                // The task entered this column after its agent was paused, and
                // that move did not start it. This Resume does what that
                // entry would have: the column's own session strategy (a fresh
                // conversation in a column that always starts new), then its
                // enter rows that need the agent. The other rows ran at the entry.
                // An entry out of Done (a drag back or an unarchive) is a
                // recovery move: it ran no rows and sends the agent nothing, so
                // this start sends it nothing either.
                const enteredFromDone = entryWhilePaused.fromSwimlaneId !== null
                  && doneColumn(columnsOnSameBoard(swimlanes.listAll(), entryWhilePaused.fromSwimlaneId))?.id === entryWhilePaused.fromSwimlaneId;
                await spawnAgent({
                  context, engine, tasks, sessionRepo, task: current,
                  fromSwimlaneId: entryWhilePaused.fromSwimlaneId ?? '*',
                  toLane: currentRow,
                  projectId: resolvedProjectId,
                  projectPath: resolvedProjectPath,
                  attachments: attachmentRepo,
                  signal,
                  skipPromptTemplate: true,
                  suppressAutoCommand: enteredFromDone,
                  continuationPrompt: options.resumePrompt,
                  resumesEntry: true,
                  startPath: options.startPath,
                });
                // `spawnAgent` reports a start that failed itself (the spawn-blocked
                // notice), as it does for a move, so a Resume that started nothing
                // resolves null rather than raising a second notice for it.
                const afterEntry = tasks.getById(taskId);
                if (!afterEntry?.session_id) {
                  console.log(`[SESSION_RESUME] Task ${taskId.slice(0, 8)}: the column's start after its entry while paused did not start an agent`);
                  // A start a newer action cancelled, or a task deleted meanwhile, did not fail.
                  if (afterEntry && !signal.aborted) options.onNothingStarted?.('start_failed');
                  return null;
                }
              } else {
                // A Resume brings back the conversation that was paused. An
                // 'always_spawn_new' column forces a fresh one on ENTRY only;
                // forwarding that here retired the paused conversation.
                const overrides = {
                  ...resolveSpawnOverrides(current, currentLane, project),
                  forceFresh: false,
                  // The task is still in the column its agent was paused in (an
                  // entry while paused took the branch above), so the agent keeps
                  // the permission mode its conversation was last in.
                  keepSessionMode: true,
                  startPath: options.startPath,
                  // Set only for a plain resume, so a Resume's overrides stay what
                  // they were (`split-lock-cas.test.ts` pins them).
                  ...(options.plainResume ? { resumeOnly: true } : {}),
                };
                // Messages held for the task go out with this resume, after the
                // prompt it carries (a command from the task's Commands menu),
                // or as the whole opening message of a plain Resume. A resume
                // nobody asked to send anything leaves them held.
                const held = options.plainResume ? null : claimHeldMessages(context, resolvedProjectId, taskId);
                // A launch that never ran still owes its prompt, whatever filled it
                // (the task, a column's message, messages held for it). The record
                // has it word for word, so no template is built and no row runs again.
                // A marked resume carries none of its own: the prompt is on the
                // fresh launch at the far end of its lineage.
                const failedLaunch = sessionRepo.getLatestForTask(taskId);
                // A queued resume a Pause, a quit or a crash ended before its
                // command ran owes the column message that command carried, while
                // the task is still in that column. A Resume opens on it.
                const owedColumnPrompt = owedQueuedPromptOf(failedLaunch, current);
                // The same for a message it was still to type at its agent: a
                // column's slash command behind the task's prompt. A command the
                // person chose for this Resume takes its place.
                const owedMessages = options.resumePrompt ? [] : owedMessagesOf(failedLaunch, current);
                // Opening a task sends nothing, and a quiet resume would retire
                // the record that holds the message. It keeps its Resume button.
                if ((owedColumnPrompt || owedMessages.length > 0) && options.plainResume) {
                  options.plainResume.onDeclined();
                  return null;
                }
                const owedPrompt = failedLaunch?.launch_failed_at
                  ? owedPromptOf(resolveResumeLineage({
                      taskRecords: sessionRepo.listForTaskNewestFirst(taskId),
                      retiringRecordId: failedLaunch.id,
                      resumedAgentSessionId: failedLaunch.agent_session_id ?? failedLaunch.id,
                    }).lineage)
                  : owedColumnPrompt;
                // A launch stopped before its agent ran put its messages back on hold,
                // and the prompt it owes still holds them, so they are not added again.
                // A message held since makes the texts differ, and both go out.
                const openingLedBy = (lead: string | undefined): OpeningMessage =>
                  composeOpeningMessage(lead, held && lead?.includes(held.text) ? undefined : held?.text);
                const opening = openingLedBy(options.resumePrompt ?? owedPrompt ?? undefined);
                // A conversation that never ran has no mark until a launch fails on
                // it. The engine's check can prove it from the session row alone,
                // before any launch, and then asks for the opening here with the
                // prompt its lineage owes: the same message a marked launch gets
                // above, a command the person chose still first. A lineage that
                // owes nothing opens on held messages alone, or with no prompt
                // when none are held, as a marked one does. It never gets the
                // task template: its first launch sent none. Filled once the
                // engine has asked, which it does only when it starts on it.
                const owedReplay: { opening: OpeningMessage | null } = { opening: null };
                const engineOverrides: SpawnOverrides = options.plainResume ? overrides : {
                  ...overrides,
                  owedPromptOpening: (owedByLineage) => {
                    const owedOpening = openingLedBy(options.resumePrompt ?? owedByLineage ?? undefined);
                    owedReplay.opening = owedOpening;
                    return owedOpening.prompt;
                  },
                };
                let heldHandedOff = false;
                try {
                  // A conversation that starts over opens on the column's first
                  // message, unless a failed launch or an owed prompt already
                  // decided what this one opens on, or the column's row is off or
                  // its Condition misses the task (#1303). No enter group runs on
                  // a Resume, so an Evaluation is asked on its own.
                  const decidedElsewhere = Boolean(failedLaunch?.launch_failed_at || owedColumnPrompt);
                  const firstMessage = currentLane
                    ? await createFirstMessageGate({
                      lane: currentLane,
                      task: current,
                      skip: decidedElsewhere,
                      checkAlone: (rows, limits) => engine.checkRowConditions(current, currentLane, 'enter', rows, { fromColumn: null, toColumn: currentLane }, limits),
                      signal,
                    }).resolve()
                    : firstMessageTemplateFor(currentLane);
                  // An Evaluation asked alone may have waited on a model call.
                  signal.throwIfAborted();
                  const skipFirstMessage = decidedElsewhere || firstMessage === undefined ? true : undefined;
                  const outcome = await engine.resumeSuspendedSession(current, currentLane?.permission_mode, skipFirstMessage, opening.prompt, signal, undefined, undefined, { ...engineOverrides, firstMessage });
                  if (outcome?.declined) {
                    options.plainResume?.onDeclined();
                    return null;
                  }
                  // What the agent opened on: the owed opening when the engine asked for it.
                  const sentOpening = owedReplay.opening ?? opening;
                  const resumedSessionId = tasks.getById(taskId)?.session_id;
                  if (resumedSessionId && options.plainResume) deferHeldUntilTurnEnd(resumedSessionId);
                  // A recap-only start withholds them, as it withholds a column's message.
                  if (resumedSessionId && !outcome?.recapOnly) {
                    const verifier = resolveInjectionVerifier(tasks.getById(taskId)?.agent ?? null, sessionRepo, taskId);
                    const unsentPrompt = textLeftToType(outcome);
                    const typesPromptFirst = Boolean(unsentPrompt?.trim()) && owedMessages.length > 0;
                    const sendOwedMessages = (): void => deliverOwedMessages(context, sessionRepo, {
                      projectId: resolvedProjectId, taskId, sessionId: resumedSessionId, messages: owedMessages, verifier,
                    });
                    // Queued again, the new record owes them in the old one's place.
                    oweMessagesWhileQueued(context, sessionRepo, {
                      sessionId: resumedSessionId, swimlaneId: current.swimlane_id, messages: owedMessages,
                    });
                    // What did not ride the resume's command line is typed in.
                    // This used to be dropped: the outcome was not read here.
                    deliverOpeningRemainder(context, {
                      taskId,
                      sessionId: resumedSessionId,
                      unsentPrompt,
                      held,
                      heldInPrompt: held !== null && !sentOpening.heldAfterTurn,
                      heldAfterTurn: sentOpening.heldAfterTurn,
                      verifier,
                      // Typed ahead of the owed messages, which go once it is in:
                      // scheduled together, they would replace it.
                      ...(typesPromptFirst ? {
                        onReport: (report) => {
                          if (report.outcome !== 'cancelled') sendOwedMessages();
                        },
                      } : {}),
                    });
                    if (!typesPromptFirst) sendOwedMessages();
                    heldHandedOff = true;
                  } else if (resumedSessionId && outcome?.typedOpening) {
                    // The recap is that start's whole opening, and a CLI with no
                    // starting prompt takes it typed. It goes alone: the held
                    // messages stay withheld. If it fails, no recap turn is coming.
                    deliverOpeningRemainder(context, {
                      taskId,
                      sessionId: resumedSessionId,
                      unsentPrompt: outcome.typedOpening,
                      held: null,
                      heldInPrompt: false,
                      heldAfterTurn: false,
                      verifier: resolveInjectionVerifier(tasks.getById(taskId)?.agent ?? null, sessionRepo, taskId),
                      onReport: (report) => {
                        if (report.outcome !== 'confirmed' && report.outcome !== 'unconfirmed') forgetRecapSession(resumedSessionId, true);
                      },
                    });
                  }
                } finally {
                  if (held && !heldHandedOff) held.release();
                }
              }

              const updated = tasks.getById(taskId);
              if (!updated?.session_id) throw new Error('Session resume failed - no session_id on task');
              const newSession = context.sessionManager.getSession(updated.session_id);
              if (!newSession) throw new Error('Session resume failed - session not in manager');
              return newSession;
            } catch (resumeError) {
              if (!isAbortError(resumeError)) reportFailure('agent', resumeError, current);
              throw resumeError;
            }
          });
        } finally {
          progress.release();
        }
      } catch (error) {
        if (isAbortError(error)) {
          // A suspend, reset, relocation or newer resume took the task over,
          // and each settles the task under its own lock. No cleanup here,
          // deliberately, as in autoSpawnForTask's abort path: every abort
          // lands before this resume registers a row or writes session_id.
          // The engine's last checkpoint precedes sessionManager.spawn, the
          // session_id write follows it with no further checkpoint, and a
          // spawn a teardown cancels registers nothing. Removing the task's
          // rows here would drop the PAUSED row the canceller still needs;
          // docs/architecture/sessions/spawn-flow.md records what that broke.
          console.log(`[SESSION_RESUME] Aborted stale resume for task ${taskId.slice(0, 8)}`);
          return null;
        }
        throw error;
      }
    } finally {
      releaseResumeController(taskId, resumeController);
    }
  })();
}
