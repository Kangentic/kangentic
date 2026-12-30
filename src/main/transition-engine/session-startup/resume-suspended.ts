import fs from 'node:fs';
import { getProjectDb } from '../../db/database';
import { SessionRepository } from '../../db/repositories/session-repository';
import { recordedPtyGrid } from '../../db/recorded-pty-grid';
import { TaskRepository } from '../../db/repositories/task-repository';
import { SwimlaneRepository } from '../../db/repositories/swimlane-repository';
import { SessionManager } from '../../pty/session-manager';
import { releaseCommandHold } from '../../pty/lifecycle/adapter-lifecycle';
import { reportPreflightFailure } from '../../pty/agent-launch-report';
import { serializeCliTarget } from '../../agent/shared/cli-target';
import { ConfigManager } from '../../config/config-manager';
import type { BoardProfile, ConversationExpiredNotice, SessionRecord, StartBlockedReason, SuspendedBy, Task } from '../../../shared/types';
import { createExpiredRecapSources } from '../expired-recap-sources';
import { markRecapSession } from '../../automations/turn-end/recap-turns';
import { carryInterruptedTurn } from '../../automations/turn-end/carried-owner-turn';
import { NEVER_AUTO_SPAWN_ROLES } from '../../../shared/types';
import { RESUME_HIDDEN_ROLES } from '../../../shared/sessions/session-resume-eligibility';
import { isHeldPause } from '../held-pause';
import { canTaskRunAutomations } from '../../../shared/automations/automation-manifest';
import { isAbortError } from '../../shared/abort-utils';
import { isResumeEligible } from '../spawn-intent';
import { applyProfileToLane, findTaskProfile } from '../column-strategy';
import { resolveIsolatedSwimlaneId } from '../session-isolation';
import { retireRecord, markRecordSuspended } from '../session-lifecycle';
import { owedQueuedPromptOf } from '../owed-queued-prompt';
import { owedMessagesOf, type OwedMessage } from '../owed-messages';
import { recordKangenticTypedInProject } from '../../automations/turn-end/typed-message-ledger';
import { isShuttingDown } from '../../shutdown-state';
import { withTaskLock } from '../../ipc/task-lifecycle-lock';
import { orderByColumnLine } from '../column-capacity';
import { prepareAgentSpawn, type PreparedSpawn, type PrepareResult, type StartupResume } from './prepare-spawn';
import { canRecreateWorktree, demoteMissingWorktree, isWorktreeMissing, isWorktreeTaken } from './missing-worktree';
import { startStartupTimer } from './timing';
import { sweepIntervalsOncePerLaunch } from '../../activity-engine/activity-interval-store';
import { workflowOfTask } from '../../workflows/workflow-home';
import { createRecordAdopter, rejoinRunningRemoteSessions, type RejoinDeps } from '../../remote/rejoin-sessions';

/**
 * A low-memory pause an earlier version made on a task in a running workflow.
 * That version brought such a task back by itself, so here it joins recovery
 * like a quit's suspend instead of stalling its workflow until someone looks.
 * Every other `low_memory` row stays held, and a workflow that cannot be read
 * leaves this one held too.
 */
function isRunningWorkflowMemoryPause(record: SessionRecord, task: Task, projectId: string): boolean {
  if (record.suspended_by !== 'low_memory' || !canTaskRunAutomations(task).ok) return false;
  try {
    return workflowOfTask(task, projectId)?.state === 'running';
  } catch (error) {
    console.warn(`[RESUME_SUSPENDED] Could not read the workflow of task ${task.id.slice(0, 8)}:`, error);
    return false;
  }
}

/** A record's parallel session within its task: the main track, or an isolated column's. */
function trackKeyOf(record: SessionRecord): string {
  return `${record.task_id}::${record.isolated_swimlane_id ?? 'main'}`;
}

/** The optional parts of a recovery pass (`resumeSuspendedSessions`). */
export interface ResumeSuspendedOptions {
  /**
   * Recover these session records and nothing else: the pty host's crash
   * path, mid-run, where the gather below would also find sessions the host
   * never held (an agent that exited non-zero on its own, one suspended
   * earlier this run) and wake them. Startup omits it.
   */
  onlySessionIds?: ReadonlySet<string>;
  /**
   * Told once a recovered session has started fresh because the agent deleted
   * its conversation, so the user hears about a task that started over with
   * nobody watching.
   */
  onConversationExpired?: (notice: ConversationExpiredNotice) => void;
  /**
   * The project's team-shared default base branch (`kangentic.json`), for an
   * expired conversation's recap. Read for this project's path, never the
   * active project's: recovery also runs for projects not on screen.
   */
  boardDefaultBaseBranch?: string | null;
  /**
   * How to ask a host which agents it kept running (#913). A quit leaves a remote agent running, so a
   * record that is still `running` at launch is not a crash's leftover: its agent may be on the host. With
   * this, each such record is taken back, left alone while its host cannot be asked, or (only when the
   * host says it is gone) orphaned and resumed. Without it, such a record is orphaned like any other,
   * which is only right where no host exists to ask.
   */
  rejoinRemote?: { snapshot: RejoinDeps['snapshot'] };
  /**
   * Resume the `onlySessionIds` records even with "resume sessions on restart" off and in a column whose
   * `auto_spawn` is off. Only for agents Kangentic itself stopped to bring straight back: an update of an
   * SSH host's program (`remote/program-update.ts`) suspends running agents, and leaving one paused would
   * stop work nobody asked to stop. To Do and Done still get no agent. Ignored without `onlySessionIds`.
   */
  resumeRegardless?: boolean;
  /**
   * Told, inside the task lock and right after the spawn, when a resume opens on
   * the column message a queued resume still owed (`owedQueuedPromptOf`). That
   * prompt holds the text of any messages held for the task that rode the
   * queued command, whose rows are still `held`: the caller settles them against
   * it (`rideHeldCarriedByReplay`), so they are not pasted a second time.
   */
  onOwedPromptReplayed?: (replay: { projectId: string; taskId: string; sessionId: string; prompt: string }) => void;
  /**
   * Told, inside the task lock and right after the spawn, when a recovered
   * session's record still owed column messages it was to type at its agent
   * (`owedMessagesOf`): the caller types them at the new session.
   */
  onMessagesOwed?: (owed: { projectId: string; taskId: string; sessionId: string; messages: OwedMessage[] }) => void;
}

/**
 * The resume's owed column message, as a field only when one is owed, so a
 * resume that owes nothing is the same object it was before the field existed.
 */
function owedPromptFieldOf(owedPrompt: string | null): { owedPrompt?: string } {
  return owedPrompt ? { owedPrompt } : {};
}

/** The recovery log's cause for each reason a preparation refuses. */
const PREPARATION_REFUSAL_CAUSE: Record<Extract<PrepareResult, { ok: false }>['reason'], string> = {
  'unknown-agent': 'Unknown agent',
  'cli-not-found': 'CLI not found',
  'owed-prompt-typed': 'Owed column message cannot ride the resume command',
};

/**
 * Recover suspended and orphaned agent sessions on project open.
 *
 * Agent-agnostic: resolves the correct adapter per-task via agentRegistry,
 * so a project with mixed Claude/Gemini/Codex tasks recovers each with
 * the right CLI and command builder.
 *
 * Steps:
 *  1. Mark any leftover 'running' DB records as 'orphaned' (crash recovery).
 *  2. Collect all suspended + orphaned records, plus OS-killed "interrupted"
 *     records: status='exited' with an abnormal code (hard shutdown beat the
 *     clean-quit suspend; see getInterruptedExited). All three feed the same
 *     dedup/resume pipeline so autoSpawnTasks stays the pure-fresh fallback.
 *  3. Deduplicate: keep only the LATEST record per (task_id, isolated_swimlane_id).
 *  4. For each candidate, verify the task exists and that its column (profile
 *     folded) wants an agent. When it does not, the record is still made
 *     RECOVERABLE rather than dropped: an OS-killed 'exited' one is preserved as
 *     suspended, an orphaned one is retired, and a suspended one gets a renderer
 *     placeholder so Resume stays reachable in a custom column. Note this step
 *     keys off `auto_spawn`, not the column's role, so it is not the
 *     "Backlog/Done" check it was once described as.
 *  5. Detect the agent CLI, build the command, and spawn a new PTY.
 *  6. Mark old records as exited; insert fresh records for the new PTYs.
 */
export async function resumeSuspendedSessions(
  projectId: string,
  projectPath: string,
  sessionManager: SessionManager,
  configManager: ConfigManager,
  projectDefaultAgent?: string | null,
  mcpServerHandle?: import('../../agent/mcp-http-server').McpHttpServerHandle | null,
  projectDefaultModel?: string | null,
  projectDefaultEffort?: string | null,
  /** Board Board Profiles, so a profiled task resumes on the same rung it spawned under. */
  boardProfiles?: ReadonlyArray<BoardProfile>,
  options: ResumeSuspendedOptions = {},
): Promise<void> {
  const { onlySessionIds, onConversationExpired, boardDefaultBaseBranch, rejoinRemote, onOwedPromptReplayed, onMessagesOwed } = options;
  const resumeRegardless = options.resumeRegardless === true && onlySessionIds !== undefined;
  if (isShuttingDown()) return;

  const done = startStartupTimer('resumeSuspendedSessions', projectId, 'resumed');
  const db = getProjectDb(projectId);
  const sessionRepo = new SessionRepository(db);
  const taskRepo = new TaskRepository(db);

  // 0. An agent a quit left running on a host is taken back before anything is orphaned or resumed. A
  //    `running` record that names a host is not a crash's leftover: resumed, it would run a second agent
  //    in the same worktree beside the first. A record whose host could not be asked stays `running` and
  //    untouched (the host's first connect asks again). Only the host's own answer that the agent is gone
  //    lets it fall through to the orphan step. A scoped recovery (a pty host loss) is mid-launch and
  //    leaves this to the launch.
  //
  //    A kept record holds its whole task: no other record of it is resumed in this pass (Sentry
  //    DESKTOP-6S). While the record waits for its host, the agent may be there. And a project's cold open
  //    and its host's first connect run a pass each, so while this pass reads the record pending, the other
  //    may be taking the agent back, which registers no session until the host answers and so is invisible
  //    to every live-session check below. A resume then would run a second agent beside the first.
  const keepRunning = new Set<string>();
  const heldTaskIds = new Set<string>();
  /** When each taken-back agent's record started, by its task's track (`trackKeyOf`). */
  const takenBackTrackStarts = new Map<string, string>();
  if (!onlySessionIds && rejoinRemote) {
    const remoteRunning = sessionRepo.getRunningRemote();
    if (remoteRunning.length > 0) {
      const adoptRecord = createRecordAdopter({ sessionManager, projectId, projectPath });
      const lanesById = new Map(new SwimlaneRepository(db).listAll().map((lane) => [lane.id, lane]));
      const outcomes = await rejoinRunningRemoteSessions(remoteRunning, {
        snapshot: rejoinRemote.snapshot,
        // A task that was deleted, archived, or moved to To Do or Done while its host was out of reach no longer
        // wants its agent: it is not taken back, and the sweep after recovery ends it on the host.
        adopt: async (record) => {
          const task = taskRepo.getById(record.task_id);
          const role = task ? lanesById.get(task.swimlane_id)?.role : null;
          if (!task || task.archived_at || (role != null && NEVER_AUTO_SPAWN_ROLES.has(role))) return null;
          return adoptRecord(record);
        },
        log: (line) => console.log(line),
      });
      for (const record of remoteRunning) {
        const outcome = outcomes.get(record.id);
        if (outcome === undefined || outcome === 'gone') continue;
        keepRunning.add(record.id);
        heldTaskIds.add(record.task_id);
        if (outcome === 'rejoined') takenBackTrackStarts.set(trackKeyOf(record), record.started_at || '');
      }
      if (keepRunning.size > 0) {
        const pending = [...outcomes.values()].filter((outcome) => outcome === 'pending').length;
        console.log(`[SESSION_RECOVERY] ${keepRunning.size - pending} agent(s) taken back from a host, ${pending} waiting for their host`);
      }
    }
  }

  // 1. Mark leftover 'running' records as orphaned (crash case).
  //    SKIP records whose task already has a live PTY session -- this prevents
  //    re-entrant calls (Vite hot-reload, duplicate PROJECT_OPEN) from
  //    orphaning sessions that were JUST created and are actively running.
  //    A scoped recovery skips it: its sessions' exits were already recorded,
  //    and every other 'running' record belongs to a live session.
  //    Read after step 0, so an agent taken back from a host counts as live.
  const liveSessions = sessionManager.listSessions()
    .filter((session) => session.status === 'running' || session.status === 'queued');
  const liveTaskIds = new Set(liveSessions.map((session) => session.taskId));

  // Task #952: the activity intervals the last quit or crash left open. A
  // scoped recovery (a pty host loss) is mid-launch, so it sweeps nothing.
  if (!onlySessionIds) sweepIntervalsOncePerLaunch(projectId, db, new Set(liveSessions.map((session) => session.id)));
  if (onlySessionIds) {
    // Nothing to orphan.
  } else if (liveTaskIds.size > 0 || keepRunning.size > 0) {
    sessionRepo.markRunningAsOrphanedExcluding(liveTaskIds, keepRunning);
  } else {
    sessionRepo.markAllRunningAsOrphaned();
  }

  // 2. Gather ALL recoverable session records. Interrupted-exited records are
  //    OS-killed sessions the clean-quit path never marked 'suspended'; they
  //    flow through the same pipeline below so they resume instead of being
  //    abandoned for a fresh empty session.
  const suspended = sessionRepo.getResumable();
  const orphaned = sessionRepo.getOrphaned();
  const interruptedExited = sessionRepo.getInterruptedExited();
  const gathered = [...suspended, ...orphaned, ...interruptedExited];
  const inScope = onlySessionIds
    ? gathered.filter((record) => onlySessionIds.has(record.id))
    : gathered;
  // A task step 0 held is not resumed, suspended or shown as paused. The next pass reads it again, once the
  // host has answered. One thing is settled now: a record on the track of an agent taken back here, older than
  // that agent's own record, is a duplicate the dedup below would retire, and it would otherwise be gathered
  // again at every launch. A record waiting for its host is left whole: the host may yet say its agent is gone.
  const allRecords = inScope.filter((record) => !heldTaskIds.has(record.task_id));
  let retiredBehindTakeBack = 0;
  for (const record of inScope) {
    if (!heldTaskIds.has(record.task_id)) continue;
    const takenBackStart = takenBackTrackStarts.get(trackKeyOf(record));
    const isOlderOnTakenBackTrack = takenBackStart !== undefined && (record.started_at || '') < takenBackStart;
    if (!isOlderOnTakenBackTrack) continue;
    if (retireRecord(sessionRepo, record.id)) retiredBehindTakeBack++;
  }
  if (allRecords.length < inScope.length) {
    console.log(
      `[SESSION_RECOVERY] Left ${inScope.length - allRecords.length} record(s) of tasks whose agent is still running on a host, ${retiredBehindTakeBack} of them retired behind a taken-back agent`,
    );
  }
  if (allRecords.length === 0) {
    done(0);
    return;
  }

  // Resolve tasks and lanes once: needed for isolation targeting (3b) and the
  // auto_spawn / deleted / paused filters below.
  const swimlaneRepo = new SwimlaneRepository(db);
  const allLanes = swimlaneRepo.listAll();
  const laneMap = new Map(allLanes.map((lane) => [lane.id, lane]));
  const allTasks = taskRepo.list();
  const taskMap = new Map(allTasks.map((task) => [task.id, task]));

  /**
   * The task's own lane: its column with its Board Profile folded over it.
   *
   * Every strategy read on this path has to go through here, because both of the
   * flags it feeds are profile-scoped. `auto_spawn` decides whether a suspended
   * session is resumed or retired at startup, and `session_target` decides which
   * isolated track a record belongs to - reading either off the raw column would
   * retire a profiled task's session, or match it against the wrong track.
   */
  const laneForTask = (task: Task) => {
    const lane = laneMap.get(task.swimlane_id);
    return applyProfileToLane(
      lane,
      findTaskProfile({ profiles: boardProfiles, profileId: task.profile_id, taskId: task.id }),
      allLanes,
    ) ?? lane;
  };

  /** What a placeholder says: why the record's start failed, else that its folder is gone. */
  const placeholderReason = (record: SessionRecord, task: Task): StartBlockedReason | undefined => (
    record.start_blocked_reason ?? (isWorktreeMissing(task) ? 'worktree-missing' : undefined)
  );

  /**
   * Who paused the record, for the card's words. An orphaned or exited record
   * `keepResumable` marks suspended is the system's, whatever its stale field says.
   */
  const placeholderSuspendedBy = (record: SessionRecord): SuspendedBy => (
    record.status === 'suspended' && record.suspended_by ? record.suspended_by : 'system'
  );

  /**
   * Keep a record this pass will not resume resumable: 'suspended' (system),
   * shown as a paused card with Resume, and gathered again by the next launch.
   * Never retired, so no fresh agent takes its task over: the auto-spawn pass
   * skips a task with a session row, and the placeholder is one. Clears
   * `task.session_id` too, which SESSION_RESUME needs clear to spawn rather than
   * hand back a stale ref. False when the CAS lost (the record moved on).
   * `reason` is what this pass itself found, and wins over the record's own.
   */
  const keepResumable = (record: SessionRecord, task: Task, reason?: StartBlockedReason): boolean => {
    if ((record.status === 'orphaned' || record.status === 'exited')
        && !markRecordSuspended(sessionRepo, record.id, 'system')) {
      return false;
    }
    sessionManager.registerSuspendedPlaceholder({
      taskId: record.task_id,
      projectId,
      cwd: record.cwd,
      startBlockedReason: reason ?? placeholderReason(record, task),
      suspendedBy: placeholderSuspendedBy(record),
    });
    if (task.session_id) taskRepo.update({ id: task.id, session_id: null });
    return true;
  };

  /**
   * `keepResumable` for a record whose preparation awaited the shell and agent
   * detection, so a move, a Resume or a reset may own the task by now. Run under
   * the task's lock, against the task and record as they are now: nothing is
   * kept when the record's status or the task's `session_id` moved on, or a
   * live session holds the task. A Resume retires the record, and the CAS
   * would otherwise take it from exited back to suspended under a live agent.
   * A task moved meanwhile is kept only in a column that starts no agent and
   * shows Resume; a column that starts agents is the move's own to spawn into.
   */
  const keepResumableIfUnchanged = (record: SessionRecord, task: Task, reason?: StartBlockedReason): boolean => {
    const current = taskRepo.getById(task.id);
    const recordNow = sessionRepo.findByAnyId(record.id);
    if (
      !current
      || !recordNow
      || recordNow.id !== record.id
      || recordNow.status !== record.status
      || current.session_id !== task.session_id
      || sessionManager.findLiveSessionByTaskId(task.id)
    ) {
      return false;
    }
    if (current.swimlane_id !== task.swimlane_id) {
      const lane = laneForTask(current);
      const hidesResume = lane?.role != null && RESUME_HIDDEN_ROLES.has(lane.role);
      if (!lane || lane.auto_spawn || hidesResume) return false;
    }
    return keepResumable(recordNow, current, reason);
  };

  // 3a. Deduplicate PER (task_id, isolated_swimlane_id): keep only the most recent
  //     record for each parallel session. Retire strictly-older SAME-session
  //     duplicates only. A task may hold multiple sessions (e.g. its main session
  //     plus an isolated column's session), and we must not destroy a dormant one.
  //     `trackKeyOf` folds null (main) into the key string.
  const latestByTaskSession = new Map<string, SessionRecord>();
  let duplicatesRetired = 0;
  for (const record of allRecords) {
    const key = trackKeyOf(record);
    const existing = latestByTaskSession.get(key);
    if (!existing) {
      latestByTaskSession.set(key, record);
    } else if ((record.started_at || '') > (existing.started_at || '')) {
      retireRecord(sessionRepo, existing.id);
      latestByTaskSession.set(key, record);
      duplicatesRetired++;
    } else {
      retireRecord(sessionRepo, record.id);
      duplicatesRetired++;
    }
  }
  if (duplicatesRetired > 0) {
    console.log(`[SESSION_RECOVERY] Retired ${duplicatesRetired} duplicate record(s)`);
  }

  // 3b. Per task, recover ONLY the session matching the task's CURRENT column
  //     strategy. Non-target sessions are PRESERVED (never retired) so re-entering
  //     their column later continues their own conversation; an orphaned (live at
  //     crash) or interrupted-exited (OS-killed) non-target session is
  //     CAS-upgraded to 'suspended' so it is not reprocessed on the next startup
  //     but stays resumable. One PTY per task means at most one session was live
  //     at crash, and the task cannot move while the app is down, so that session
  //     IS the current column's target.
  const toRecover: SessionRecord[] = [];
  let preservedSessions = 0;
  for (const record of latestByTaskSession.values()) {
    const task = taskMap.get(record.task_id);
    if (!task) {
      // Task deleted: retire every session of it.
      retireRecord(sessionRepo, record.id);
      continue;
    }
    const targetIsolatedSwimlaneId = resolveIsolatedSwimlaneId(laneForTask(task));
    if (record.isolated_swimlane_id === targetIsolatedSwimlaneId) {
      toRecover.push(record);
    } else {
      if (record.status === 'orphaned' || record.status === 'exited') {
        markRecordSuspended(sessionRepo, record.id, 'system');
      }
      preservedSessions++;
    }
  }
  if (preservedSessions > 0) {
    console.log(`[SESSION_RECOVERY] Preserved ${preservedSessions} non-target session(s) for later resume`);
  }

  // 4. Whether a task's column should have an active agent is decided PER TASK
  //    (see laneForTask): auto_spawn is profile-scoped, so a lane-keyed
  //    exclusion set would retire the session of a task whose profile turns
  //    auto_spawn on - or resume one whose profile turns it off.
  const autoResumeSessionsOnRestart = configManager.load().agent.autoResumeSessionsOnRestart;

  const toProcess: Array<{ record: SessionRecord; task: Task }> = [];
  let skipped = 0;

  for (const record of toRecover) {
    if (liveTaskIds.has(record.task_id)) {
      skipped++;
      continue;
    }

    const task = taskMap.get(record.task_id);
    if (!task) {
      retireRecord(sessionRepo, record.id);
      skipped++;
      continue;
    }

    // `resolvedLane &&` preserves the pre-profile semantics exactly: the old
    // lane-keyed set could only contain lanes that EXIST, so a task whose column
    // is missing was never excluded. Dropping the guard would silently start
    // retiring those records.
    const resolvedLane = laneForTask(task);
    // To Do and Done never get an agent, however a profile wrote auto_spawn -
    // same invariant auto-spawn.ts and auto-spawn-reconcile.ts enforce. Without
    // this a resolved (profile-folded) lane whose base role is todo/done but
    // whose profile flips auto_spawn on would fall through to `toProcess` below
    // and reach the spawn preamble as if it were a real column.
    const neverSpawnRole = resolvedLane != null && resolvedLane.role !== null
      && NEVER_AUTO_SPAWN_ROLES.has(resolvedLane.role);
    if (resolvedLane && ((!resolvedLane.auto_spawn && !resumeRegardless) || neverSpawnRole)) {
      if (record.status === 'exited') {
        // OS-killed session whose task sits in a non-auto-spawn column (To Do /
        // Done): preserve it as 'suspended' for future resume, mirroring the
        // move-to-Done path, rather than leaving an abnormal 'exited' row that
        // gets re-gathered every startup.
        if (!markRecordSuspended(sessionRepo, record.id, 'system')) {
          skipped++;
          continue;
        }
      } else if (record.status !== 'suspended') {
        // orphaned (crashed) records keep the pre-existing retire behavior here;
        // only the OS-killed exited carve-out above is preserved for resume.
        retireRecord(sessionRepo, record.id);
        skipped++;
        continue;
      }

      // The record is resumable (already 'suspended', or just upgraded from an
      // OS-killed 'exited') but this branch returns before either placeholder
      // branch below can run. Without a placeholder the renderer has NO session
      // for the task at all, so the card opens the edit form and offers no
      // Resume - the task is stranded, since `SESSION_RESUME` itself is happy to
      // resume here (it refuses only the roles in RESUME_HIDDEN_ROLES, plus
      // archived tasks). Register one so Resume stays reachable whatever the
      // column's auto_spawn setting is.
      //
      // CUSTOM columns only. To Do and Done are `auto_spawn = 0` by default, and
      // both deliberately hide Resume: a To Do card also relies on having no
      // session to open straight into the edit form (TaskCard's `initialEdit`),
      // so a placeholder there is a pure regression.
      const hidesResume = resolvedLane.role !== null && RESUME_HIDDEN_ROLES.has(resolvedLane.role);
      if (!hidesResume) {
        sessionManager.registerSuspendedPlaceholder({
          taskId: record.task_id,
          projectId,
          cwd: record.cwd,
          startBlockedReason: placeholderReason(record, task),
          suspendedBy: placeholderSuspendedBy(record),
        });
        // Same precondition the two branches below satisfy: SESSION_RESUME needs
        // task.session_id clear to spawn rather than hand back a stale ref.
        if (task.session_id) {
          taskRepo.update({ id: task.id, session_id: null });
        }
      }
      skipped++;
      continue;
    }

    // When auto-resume-on-restart is OFF, don't spawn. Register a suspended
    // placeholder so the renderer shows a Resume button. The record stays
    // marked 'system' (not 'user') so dragging the task through columns
    // still resumes normally - the 'user' marker is reserved for explicit
    // pauses via the Pause button (see spawnAgent's user-pause guard).
    //
    // For crashed (orphaned) or OS-killed (interrupted-exited) records we
    // atomically transition to 'suspended' so we don't re-process them on next
    // startup. If the CAS fails (concurrent retire), skip quietly.
    if (!autoResumeSessionsOnRestart && !resumeRegardless) {
      keepResumable(record, task);
      skipped++;
      continue;
    }

    // A held pause: the user clicked Pause, or Kangentic paused an agent that
    // was waiting on the user (the idle timeout, or an earlier version's
    // low-memory pause). Even when auto-resume-on-restart is enabled, respect
    // it. Register a placeholder so the renderer shows "Paused" state. Clear
    // task.session_id defensively -
    // it should already be null from the pause, but crash-recovery paths may
    // have left it set.
    if (isHeldPause(record) && !isRunningWorkflowMemoryPause(record, task, projectId)) {
      sessionManager.registerSuspendedPlaceholder({
        taskId: record.task_id,
        projectId,
        cwd: record.cwd,
        startBlockedReason: placeholderReason(record, task),
        suspendedBy: placeholderSuspendedBy(record),
      });
      if (task.session_id) {
        taskRepo.update({ id: task.id, session_id: null });
      }
      skipped++;
      continue;
    }

    toProcess.push({ record, task });
  }

  if (toProcess.length === 0) {
    if (skipped > 0) {
      console.log(
        `[SESSION_RECOVERY] Skipped ${skipped} of ${toRecover.length} task(s) -- non-auto-spawn columns, deleted, held paused, or auto-resume disabled`,
      );
    }
    done(0);
    return;
  }

  const config = configManager.getEffectiveConfig(projectPath);
  const resolvedShell = await sessionManager.getShell();
  // Read only when a recovered conversation turns out to be deleted.
  const recapSources = createExpiredRecapSources(projectId);

  // --- Preparation pass: build spawn inputs per-task ---
  const spawnInputs: Array<PreparedSpawn & { record: SessionRecord; task: Task }> = [];

  for (const { record, task } of toProcess) {
    // Whether the record has a conversation to resume. Read first in the try
    // below, ahead of everything that can throw, so a preparation that fails
    // never retires a record that names a conversation. False only if the
    // lookup itself throws.
    let canResume = false;
    // A resume that cannot be prepared keeps its conversation: the card shows
    // Resume and the next launch tries again, rather than a fresh agent
    // replacing it (`keepResumableIfUnchanged`). A record with none (no agent
    // session id yet) is retired as before, and the auto-spawn pass starts the
    // task fresh, which is all a resume of it could have done.
    const giveUpPreparation = async (): Promise<void> => {
      if (!canResume) {
        retireRecord(sessionRepo, record.id);
        return;
      }
      const kept = await withTaskLock(task.id, async () => keepResumableIfUnchanged(record, task));
      if (!kept) {
        console.log(`[SESSION_RECOVERY] Left session ${record.id} (task ${task.id}) as it is: it changed while its resume was prepared`);
      }
    };
    const giveUpOutcome = (): string => (canResume ? 'keeping its session resumable' : 'retiring its record');
    try {
      // Decide whether to resume or start fresh. The lookup matches type AND
      // isolation, so a main-vs-isolated mismatch cannot happen. The adapter
      // isn't known yet, so it uses the record's session_type (captured at
      // spawn) and its isolation. A record of another agent than the column
      // runs is matched to that agent's own conversation in prepareAgentSpawn
      // (resumeForAgent). The lookup passes over a newest row that never ran
      // and names no conversation.
      const typeMatch = sessionRepo.getLatestForTaskByTypeAndIsolation(record.task_id, record.session_type, record.isolated_swimlane_id);
      canResume = isResumeEligible(typeMatch);

      if (!fs.existsSync(record.cwd)) {
        if (isWorktreeMissing(task)) {
          // The branch is intact, so the task stays as it is, not running, and
          // Resume recreates the folder. Demoting it would drop the branch name,
          // and the auto-spawn pass would then start a fresh agent in the shared
          // checkout. Under the lock for the reason `giveUpPreparation` is: this
          // record is a pass old by now.
          if (canRecreateWorktree(task, laneForTask(task), projectDefaultAgent, projectPath, config)) {
            const kept = await withTaskLock(task.id, async () => keepResumableIfUnchanged(record, task));
            console.log(`[SESSION_RECOVERY] Worktree ${task.worktree_path} missing -- ${kept ? 'left not running for Resume to recreate' : 'left as it is: it changed meanwhile'}`);
            skipped++;
            continue;
          }
          await demoteMissingWorktree(taskRepo, task, projectPath);
        }
        console.log(`[SESSION_RECOVERY] CWD ${record.cwd} missing -- marking exited`);
        retireRecord(sessionRepo, record.id);
        skipped++;
        continue;
      }

      // The folder on the host is not provably this task's, so an agent started here could work in another
      // installation's task's files. Kept whether or not it names a conversation: retired, the auto-spawn pass
      // would only meet the same folder.
      if (await isWorktreeTaken(record.cwd, task)) {
        const kept = await withTaskLock(task.id, async () => keepResumableIfUnchanged(record, task, 'worktree-taken'));
        console.warn(`[SESSION_RECOVERY] Worktree ${record.cwd} on its host is not task ${task.id}'s. The task is ${kept ? 'left not running' : 'left as it is, since it changed meanwhile'}`);
        skipped++;
        continue;
      }

      const swimlane = laneMap.get(task.swimlane_id) ?? null;

      // recordId enables prepareAgentSpawn's resume-time id reconcile against
      // the matched record's own status.json (a /clear fork right before the
      // shutdown suspend can leave agent_session_id one id behind); recordCwd
      // keeps the reconcile's transcript probe on that same record's cwd in
      // case it diverges from the gathered record's.
      const resume: StartupResume | null = canResume
        ? {
            agentSessionId: typeMatch!.agent_session_id!,
            recordId: typeMatch!.id,
            recordCwd: typeMatch!.cwd,
            recordPermissionMode: typeMatch!.permission_mode,
            // The agent comes from the task and its column, so the preparation
            // resumes that agent's own conversation when this one is another's.
            sessionType: typeMatch!.session_type,
            isolatedSwimlaneId: typeMatch!.isolated_swimlane_id,
            // A queued resume that a quit, a crash or a pause ended before its
            // command ran still owes the column's message that command carried.
            ...owedPromptFieldOf(owedQueuedPromptOf(typeMatch, task)),
          }
        : null;

      const prep = await prepareAgentSpawn({
        task,
        swimlane,
        cwd: record.cwd,
        projectId,
        projectPath,
        effectiveConfig: config,
        projectDefaultAgent: projectDefaultAgent ?? null,
        projectDefaultModel: projectDefaultModel ?? null,
        projectDefaultEffort: projectDefaultEffort ?? null,
        resolvedShell,
        mcpServerHandle,
        resume,
        sessionRepo,
        recapSources,
        boardDefaultBaseBranch,
        // A session record is literally in hand on this path, so the lock's
        // hasSessionRecord clause alone already no-ops it. Its OTHER clause -
        // the task departing a todo-role lane - cannot fire here either: the
        // neverSpawnRole guard above diverts any todo/done-resolved task into
        // the skip/placeholder branch before it ever reaches `toProcess`, so
        // `resolvedLane` below is never a todo/done role.
        hasSessionRecord: true,
        tasks: taskRepo,
        boardProfiles,
      });

      if (!prep.ok) {
        const cause = PREPARATION_REFUSAL_CAUSE[prep.reason];
        console.warn(`[SESSION_RECOVERY] ${cause} for task ${task.id.slice(0, 8)}; ${giveUpOutcome()}`);
        if (prep.reason === 'unknown-agent') {
          reportPreflightFailure({ cause: 'unknown_agent', error: null, startPath: 'startup_recovery' });
        }
        await giveUpPreparation();
        skipped++;
        continue;
      }

      spawnInputs.push({ record, task, ...prep.data });
    } catch (error) {
      console.error(
        `[SESSION_RECOVERY] Preparation failed for session ${record.id} (task ${record.task_id}); ${giveUpOutcome()}:`,
        error,
      );
      reportPreflightFailure({ cause: 'recovery_prepare', error, startPath: 'startup_recovery' });
      try {
        await giveUpPreparation();
      } catch (updateErr) {
        console.error(`[SESSION_RECOVERY] Failed to settle session ${record.id} after its preparation failed:`, updateErr);
      }
      skipped++;
    }
  }

  // --- Spawn pass (parallel): fire all spawns concurrently ---
  // Re-check shutdown flag after the preparation pass (which may have awaited
  // adapter.detect and shell resolution). Avoids firing N spawns that
  // would each individually throw and log errors against a closing DB.
  if (isShuttingDown()) {
    // Every prepared command took a hold that no spawn will now release (see
    // auto-spawn.ts).
    for (const input of spawnInputs) releaseCommandHold(input.adapter, input.cwd, input.sessionRecordId);
    done(0);
    return;
  }

  // Each resume and its DB writes run under the task's lifecycle lock, after a
  // re-check: the preparation above awaited the shell and every agent's
  // detection, and a move, a Resume or a reset in that time owns the task now.
  // The check is for a LIVE session, not any row: the pty host's crash path
  // leaves the lost row registered, exited, for exactly the task it resumes.
  // A reset deletes no record (it marks the latest exited, which an exited or
  // suspended one already is); what it changes is the task's `session_id`,
  // which it clears. A user's Resume retires the record, so a Resume then a
  // Pause, which leaves no live session, still shows as the record's status.
  // A skipped task keeps its session directory and releases its command's
  // hold (see auto-spawn.ts).
  //
  // In line order, so a limited column's slot goes to its first task, behind
  // the agent that was running when the app quit. A quit suspends a running
  // record and a queued one alike. What tells them apart is the mark a queued
  // start carries until its promotion, or a CLI that never ran.
  const wasWaiting = (input: typeof spawnInputs[number]): boolean =>
    Boolean(input.record.queued_at) || Boolean(input.record.agent_never_ran_at);
  const spawnResults = await Promise.allSettled(
    orderByColumnLine(spawnInputs, taskRepo.listCappedColumnTasks(), wasWaiting).map((input) => withTaskLock(input.task.id, async () => {
      // Until spawn() takes the command, this pass owns its hold. spawn()
      // releases a spawn that never runs, and a session that ran owns its own.
      let handedToSpawn = false;
      try {
        const current = taskRepo.getById(input.task.id);
        const recordNow = sessionRepo.findByAnyId(input.record.id);
        const recordUnchanged = recordNow?.id === input.record.id && recordNow.status === input.record.status;
        if (
          !current
          || current.swimlane_id !== input.task.swimlane_id
          || current.session_id !== input.task.session_id
          || !recordUnchanged
          || sessionManager.findLiveSessionByTaskId(input.task.id)
        ) {
          // Moved, in the preparation, into a column that starts no agent. That
          // move had no session to suspend, so without a placeholder the card
          // would offer no Resume until the next launch. Kept resumable as the
          // gather keeps a record found in such a column; a column that starts
          // agents is the move's own to spawn into. Any other change keeps nothing.
          keepResumableIfUnchanged(input.record, input.task);
          // Logged and counted, so a task this pass left alone leaves a trace.
          console.log(
            `[SESSION_RECOVERY] Skipped session ${input.record.id} (task ${input.task.id}): it changed while its resume was prepared`,
          );
          skipped++;
          return null;
        }
        // Stamped inside the lock, as the auto-spawn's is, so a record another
        // holder wrote while this one waited never sorts after the one written here.
        const now = new Date().toISOString();
        // The grid the session being replaced last had. After a desktop restart
        // no registry row remembers it, so without this every resume came up at
        // 120x30 and a phone opening the task paid a park mid-boot.
        const restoredGrid = recordedPtyGrid(input.record);

        handedToSpawn = true;
        const newSession = await sessionManager.spawn({
          id: input.sessionRecordId,
          taskId: input.task.id,
          projectId,
          command: input.command,
          cwd: input.cwd,
          startPath: 'startup_recovery',
          // The recap, when there is one, was built into the command.
          openingPrompt: input.prompt ? 'command_line' : 'none',
          sessionIdCreation: input.sessionIdCreation,
          mintedAgentSessionId: input.mintedAgentSessionId,
          agentCliVersion: input.agentCliVersion,
          agentCliPath: input.agentCliPath,
          resumeEvidence: input.resumeEvidence,
          env: input.extraEnv ?? undefined,
          statusOutputPath: input.statusOutputPath,
          eventsOutputPath: input.eventsOutputPath,
          agentParser: input.adapter,
          agentName: input.adapter.name,
          accountId: input.accountId ?? null,
          accountKind: input.accountKind ?? null,
          agentSessionId: input.agentSessionId,
          isolatedSwimlaneId: input.record.isolated_swimlane_id,
          permissionMode: input.permissionMode,
          // Whether the command resumes a conversation, as the preparation
          // decided it. Never a stand-in for the activity seed: a queued
          // record's settle, the launch-failure mark, the "No conversation
          // found" check and the usage reader all read this flag as the fact
          // it names. A replay of an owed column message is a resume that
          // carries a prompt, and registered as a fresh start it lost its
          // conversation at the next quit.
          resuming: input.resumed,
          // The seed, asked for by its own name. A resume seeds idle through
          // `resuming`, as the board's prompted resume does. A fresh start with
          // no prompt (a launch that never ran and owed none) waits at a blank
          // prompt, so it seeds idle too. A fresh start that opens on a prompt
          // (a recap, a never-run launch's own prompt) works on it at once and
          // seeds thinking.
          seedIdle: !input.prompt,
          // Kangentic brought this agent back after a quit, a crash or a pty
          // host loss: its background commands died with the old process,
          // which workflow recovery reads off the resume (`resumedBy`).
          resumedBy: 'recovery',
          exitSequence: input.adapter.getExitSequence?.() ?? ['\x03'],
          inputInAlternateScreen: input.inputInAlternateScreen,
          ...(restoredGrid ? { restoredGrid } : {}),
          shell: input.shell,
          cliTarget: input.cliTarget,
          ...(input.remote ? { remote: input.remote } : {}),
        });

        retireRecord(sessionRepo, input.record.id);
        // The agent's own conversation the preparation resumed in place of a
        // record of another agent's (`resumeForAgent`) is replaced too.
        if (input.rematchedRecordId) retireRecord(sessionRepo, input.rematchedRecordId);

        sessionRepo.insert({
          id: newSession.id,
          task_id: input.task.id,
          // The agent that runs, which is the record's own unless the column's
          // agent differs from it (#821).
          session_type: input.adapter.sessionType,
          isolated_swimlane_id: input.record.isolated_swimlane_id,
          agent_session_id: input.agentSessionId,
          command: input.command,
          cwd: input.cwd,
          permission_mode: input.permissionMode,
          prompt: input.prompt ?? null,
          // A recovery that waits for a slot is queued, as the board path writes
          // it, so a quit settles it as a queued record and its promotion finds it.
          status: newSession.status === 'queued' ? 'queued' : 'running',
          exit_code: null,
          started_at: now,
          suspended_at: null,
          exited_at: null,
          suspended_by: null,
          cli_target: serializeCliTarget(input.cliTarget),
          // The same pass, recovered: it began where the record it replaces did.
          start_head_sha: input.record.start_head_sha ?? null,
          account_id: input.accountId ?? null,
        });
        // A fresh start whose CLI has not run yet (queued, or its terminal
        // failed to start) names no conversation (Sentry DESKTOP-2M).
        if (input.mintedAgentSessionId && newSession.status !== 'running') sessionRepo.markAgentNeverRan(newSession.id);
        // Every prompt this path carries (a recap, a never-run launch's prompt,
        // an owed column message) is Kangentic's own text, as the engine records
        // it (`commitSessionRecord`, #1078). Read back as the owner's, it would
        // make the first turn's move count as one the owner asked for.
        if (input.prompt) recordKangenticTypedInProject(projectId, newSession.id, input.prompt);
        // Queued again behind the column's limit: its command carries the
        // message, and a second quit before its promotion must not lose it.
        if (input.owedPromptReplayed && newSession.status === 'queued') sessionRepo.markPromptOwed(newSession.id, input.task.swimlane_id);
        // The messages the old record still had to type, owed the same way. An
        // expired conversation's recap withholds them, as it does a column's.
        const owedMessages = input.startOver === 'expired' ? [] : owedMessagesOf(recordNow, current);
        if (owedMessages.length > 0 && newSession.status === 'queued') sessionRepo.markMessagesOwed(newSession.id, current.swimlane_id, owedMessages);
        // A turn the restart cut off before its Stop still has the owner's
        // message in it: the new record's first turn end reads from where it
        // began (`carried-owner-turn.ts`). Never moves anything here.
        carryInterruptedTurn(sessionRepo, input.record.id, newSession.id);
        // A fresh start's seeded first turn was announced before this row
        // existed (#173). After the carry, which reads the OLD row only.
        sessionManager.reannounceOpenTurn?.(newSession.id);
        // Record what this resume applied (the `--model` / `--effort` flags land
        // on every resume) so a later column move diffs against the true value.
        sessionRepo.updateAppliedSettings(newSession.id, {
          model: input.appliedModel,
          effort: input.appliedEffort,
        });

        taskRepo.update({ id: input.task.id, session_id: newSession.id });
        // After the task names its new session: settling the held messages the
        // owed prompt carries touches the database, and a throw here must not
        // leave a running agent its task does not point at.
        if (input.owedPromptReplayed && input.prompt) {
          onOwedPromptReplayed?.({ projectId, taskId: input.task.id, sessionId: newSession.id, prompt: input.prompt });
        }
        if (owedMessages.length > 0) {
          onMessagesOwed?.({ projectId, taskId: input.task.id, sessionId: newSession.id, messages: owedMessages });
        }
        if (input.startOver === 'expired') {
          // The recap is this session's whole prompt, main or isolated, so its
          // first turn is a summary for the user and runs no turn-end rows.
          markRecapSession(newSession.id);
          onConversationExpired?.({
            projectId,
            taskId: input.task.id,
            taskTitle: input.task.title,
            lastActiveAt: input.expiredLastActiveAt,
          });
        }
        return newSession;
      } finally {
        if (!handedToSpawn) releaseCommandHold(input.adapter, input.cwd, input.sessionRecordId);
      }
    })),
  );

  let recovered = 0;
  for (let resultIndex = 0; resultIndex < spawnResults.length; resultIndex++) {
    const result = spawnResults[resultIndex];
    if (result.status === 'fulfilled') {
      if (result.value) recovered++;
    } else {
      const input = spawnInputs[resultIndex];
      if (isAbortError(result.reason)) {
        // A teardown (a move, a reset, a project close) ended the session while
        // it spawned: the canceller took the task over, not a failure. The record
        // is retired all the same; a later resume finds it by its agent session
        // id, which retiring keeps.
        console.log(
          `[SESSION_RECOVERY] Spawn cancelled for session ${input.record.id} (task ${input.record.task_id}): the session was ended while it spawned`,
        );
      } else {
        console.error(
          `[SESSION_RECOVERY] Spawn failed for session ${input.record.id} (task ${input.record.task_id}):`,
          result.reason,
        );
        reportPreflightFailure({
          cause: 'recovery_spawn',
          error: result.reason,
          agent: input.adapter.name,
          agentCliVersion: input.agentCliVersion,
          startPath: 'startup_recovery',
        });
      }
      try {
        const keepsSomethingToComeBackTo = input.resumed || input.owedPromptReplayed || Boolean(input.remote);
        if (keepsSomethingToComeBackTo && !isAbortError(result.reason)) {
          // A resume that failed to start is a fault of this launch (a refused command, a shell that
          // would not start), not of the conversation. Retired, its record is gathered by no later
          // launch, and the auto-spawn pass starts a fresh agent over it. Kept, the card shows Resume
          // with the reason a refused start left on it, and the next launch tries again. A replay of
          // an owed column message is kept for the same reason: its record is the only place that
          // message lives. So is a spawn onto a host that threw: the conversation lives on the host,
          // and a retry after the link is back resumes it. (A PTY spawn that reaches the host and
          // fails resolves as an exited session instead and does not come through here.)
          await withTaskLock(input.task.id, async () => keepResumableIfUnchanged(input.record, input.task));
        } else {
          // A fresh start had no conversation to keep, and an abort means a move, a reset or a
          // close took the task over: that path finds the id on the retired row.
          retireRecord(sessionRepo, input.record.id);
        }
      } catch (updateErr) {
        console.error(`[SESSION_RECOVERY] Failed to settle session ${input.record.id} after its spawn failed:`, updateErr);
      }
    }
  }

  if (recovered > 0 || skipped > 0) {
    console.log(
      `[SESSION_RECOVERY] Resumed ${recovered}, skipped ${skipped} (of ${toRecover.length} unique tasks, ${allRecords.length} total records)`,
    );
  }
  done(recovered);
}
