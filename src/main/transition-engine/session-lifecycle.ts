import type { SessionRepository } from '../db/repositories/session-repository';
import { resolveOwnSessionRecord } from '../db/repositories/session-own-record';
import type { SessionRecord, SuspendedBy } from '../../shared/types';
import { destroyLanesForSession } from '../browser/browser-lane-manager';
import { clearBrowserPaneReasonsForSession } from '../browser/browser-pane-reason';
import { releaseViewportOverridesForSession } from '../browser/viewport-override';
import { releaseThrottlesForSession } from '../browser/throttle';

// ---------------------------------------------------------------------------
// Session lifecycle: centralized state machine for session DB records
//
// All DB status transitions flow through these functions. They use atomic
// compare-and-set SQL (compareAndUpdateStatus) to prevent race conditions
// between concurrent writers (e.g. suspend() vs onExit handler).
//
// Valid transitions:
//   queued     → running    (slot opened)
//   queued     → exited     (a fresh start a move or a respawn took out of its
//                            wait, or a record with no id yet)
//   queued     → suspended  (a queued resume keeping its conversation through a
//                            quit, a pause or a move; it keeps the column it owes
//                            its prompt in, `prompt_owed_swimlane_id`, written
//                            when it queued and cleared only by its promotion,
//                            as a queued record's `owed_messages` and `queued_at` are.
//                            Also a queued fresh start a quit or a pause
//                            interrupted: it keeps its never-ran mark and its
//                            prompt, which the next start opens on)
//   running    → suspended  (user pause, move to Done, auto_spawn=false, or a
//                            PTY exit during app shutdown via onExit hardening)
//   running    → exited     (Claude exits naturally, crash, killed)
//   suspended  → exited     (replaced by new session on resume; also a kept
//                            fresh start whose task moved into a column that
//                            starts no agent, `endKeptFreshStart`)
//   orphaned   → exited     (recovery dedup, or failed recovery)
//   orphaned   → suspended  (pause-on-restart setting upgrades crashed sessions)
//   exited     → suspended  (preserve for future resume on move to Done; also
//                            startup recovery upgrading an OS-killed
//                            interrupted-exited record)
// ---------------------------------------------------------------------------

/**
 * Atomically mark a session record as exited. Only transitions from
 * 'running' or 'queued' - never overwrites 'suspended' status.
 * Called from the PTY onExit handler.
 */
export function markRecordExited(
  sessionRepo: SessionRepository,
  recordId: string,
  extra?: { exit_code?: number; exited_at?: string; agent_session_id?: null },
): boolean {
  const transitioned = sessionRepo.compareAndUpdateStatus(
    recordId,
    ['running', 'queued'],
    'exited',
    { ...extra, exited_at: extra?.exited_at ?? new Date().toISOString() },
  );

  // Destroy any offscreen browser lanes this session opened.
  //
  // This is the GUARANTEE that lanes cannot leak, and it lives here rather than
  // on a hook because only one of the ten supported agent CLIs emits a
  // SubagentStop signal. A session ending is a lifecycle every agent goes
  // through, whatever CLI it runs. The idle timeout and the synchronous
  // shutdown sweep are the backstops behind it.
  //
  // Guarded on the transition so a repeated onExit does not re-run it, and kept
  // best-effort: a lane that fails to close must never stop a session record
  // from being marked exited, or the board would keep counting a dead agent.
  if (transitioned) {
    try {
      destroyLanesForSession(recordId);
    } catch (error) {
      console.warn(`[browser-lane] Could not close lanes for session ${recordId.slice(0, 8)}:`, error);
    }
    // The reasons this session gave for its Browser pane end with it.
    clearBrowserPaneReasonsForSession(recordId);
    // Put back any viewport this session overrode on a pane it did NOT own.
    //
    // Lanes are covered by the line above, because a lane's viewport is its
    // window and the window is being destroyed. A pane is the user's and
    // survives the agent, so an override left behind is a pane rendering a
    // desktop layout at a fraction of its width, with the agent that asked for
    // it gone and no explanation on screen. The pane's own viewport chip is the
    // user's manual way out; this is the automatic one.
    //
    // Same guard and same best-effort posture as the lanes above: a viewport
    // that fails to reset must never stop a session record being marked exited.
    //
    // A throttle is the same story: a pane left on Slow 4G by an agent that is
    // gone is a slow pane with nothing on screen to say why.
    void Promise.all([
      releaseViewportOverridesForSession(recordId),
      releaseThrottlesForSession(recordId),
    ]).catch((error: unknown) => {
      console.warn(
        `[browser-viewport] Could not reset viewports or throttles for session ${recordId.slice(0, 8)}:`,
        error,
      );
    });
  }

  return transitioned;
}

/**
 * Atomically mark a session record as suspended. Accepts 'running', 'exited',
 * or 'orphaned' as the source status. 'running' covers user pause, move to Done,
 * and the onExit shutdown-race hardening; 'exited' covers preserving a stopped
 * or OS-killed (interrupted-exited) record for future resume; 'orphaned' covers
 * the pause-on-restart upgrade for crash-recovered records.
 */
export function markRecordSuspended(
  sessionRepo: SessionRepository,
  recordId: string,
  suspendedBy: SuspendedBy,
): boolean {
  return sessionRepo.compareAndUpdateStatus(
    recordId,
    ['running', 'exited', 'orphaned'],
    'suspended',
    { suspended_at: new Date().toISOString(), suspended_by: suspendedBy },
  );
}

/**
 * Mark a queued record suspended. `markRecordSuspended` refuses a queued record
 * on purpose, so that keeping one is always a decision made here
 * (`settleQueuedRecord`). A queued resume has a conversation, and retiring the
 * record it resumed happened when it queued, so it is the only record left that
 * says how to get back to it. A queued fresh start a quit or a pause interrupted
 * has the prompt its task is still owed.
 */
export function suspendQueuedRecord(
  sessionRepo: SessionRepository,
  recordId: string,
  suspendedBy: SuspendedBy,
): boolean {
  return sessionRepo.compareAndUpdateStatus(
    recordId,
    'queued',
    'suspended',
    { suspended_at: new Date().toISOString(), suspended_by: suspendedBy },
  );
}

/**
 * What a queued record is waiting to do, read off its row and nothing else:
 *
 * - `resume`: it names a conversation an earlier launch wrote.
 * - `fresh-start`: it names the id minted for it, under which no CLI has run.
 *   Every queued launch that mints its id is marked at its insert
 *   (`agent_never_ran_at`), and a resume never is: the mark needs an id no
 *   other row of the task holds.
 * - `unnamed`: it has no id yet, so nothing could be resumed or replayed by it.
 *
 * The row decides because the session's own `resuming` flag once did, and a
 * recovery that registered a prompted resume as a fresh start lost its
 * conversation at the next quit.
 */
export type QueuedRecordKind = 'resume' | 'fresh-start' | 'unnamed';

export function queuedRecordKind(
  record: Pick<SessionRecord, 'agent_session_id' | 'agent_never_ran_at'>,
): QueuedRecordKind {
  if (!record.agent_session_id) return 'unnamed';
  return record.agent_never_ran_at ? 'fresh-start' : 'resume';
}

/**
 * What a settle does with a queued fresh start:
 *
 * - `keep`: the wait was interrupted and the task is still owed its agent (a
 *   quit, a pause). The record stays, suspended, with its id, its never-ran
 *   mark and its prompt. The resume guard reads that mark as a conversation
 *   that never started and opens the next launch on the recorded prompt, the
 *   way a crash has always recovered one.
 * - `end`: the task left the wait (a move, a respawn). Whatever starts next
 *   builds its own opening, so the record exits and gives up the minted id.
 */
export type QueuedFreshStartFate = 'keep' | 'end';

/**
 * Settle a queued record whose session is ending before it started.
 *
 * A resume always keeps its conversation: the record it resumed was retired
 * when it queued, so this one is the only record left that knows the way back,
 * and only a suspended record is gathered by the next launch. A fresh start
 * follows `freshStartFate`. A record with no id exits: it names nothing to come
 * back to.
 */
export function settleQueuedRecord(
  sessionRepo: SessionRepository,
  record: Pick<SessionRecord, 'id' | 'agent_session_id' | 'agent_never_ran_at'>,
  suspendedBy: SuspendedBy,
  freshStartFate: QueuedFreshStartFate,
): boolean {
  const kind = queuedRecordKind(record);
  if (kind === 'resume' || (kind === 'fresh-start' && freshStartFate === 'keep')) {
    return suspendQueuedRecord(sessionRepo, record.id, suspendedBy);
  }
  return markRecordExited(sessionRepo, record.id, { agent_session_id: null });
}

/**
 * End a fresh start that a quit or a pause kept (`settleQueuedRecord` with
 * `'keep'`) when its task moves into a column that starts no agent. Its prompt
 * was built for the column it queued in, and a Resume in the new column would
 * open on it there. It exits and gives up its minted id, as a move ends a
 * queued one. A row that names a conversation, or a launch that failed
 * (`launch_failed_at`, which keeps its prompt wherever the task goes), is left
 * alone. True when the row was ended.
 */
export function endKeptFreshStart(
  sessionRepo: SessionRepository,
  record: Pick<SessionRecord, 'id' | 'status' | 'agent_session_id' | 'agent_never_ran_at' | 'launch_failed_at'>,
): boolean {
  if (record.status !== 'suspended' || record.launch_failed_at || queuedRecordKind(record) !== 'fresh-start') return false;
  return sessionRepo.compareAndUpdateStatus(record.id, 'suspended', 'exited', {
    exited_at: new Date().toISOString(),
    agent_session_id: null,
  });
}

/**
 * Retire an old session record (mark as exited) when spawning a new
 * session to replace it. Accepts suspended, orphaned, or exited source status.
 *
 * `exited_at` is stamped only when this call is what ends the record. A record
 * that already exited keeps the time its own exit recorded: retiring it later
 * (the next spawn of the task, a startup dedup) used to rewrite `exited_at` to
 * whenever something next touched the row, so a CLI that ended at 14:36:24
 * read as ended at 14:36:40 once the replacement spawned. The return value is
 * unchanged: true whenever the row is exited afterwards.
 */
export function retireRecord(
  sessionRepo: SessionRepository,
  recordId: string,
): boolean {
  const endedNow = sessionRepo.compareAndUpdateStatus(
    recordId,
    ['suspended', 'orphaned'],
    'exited',
    { exited_at: new Date().toISOString() },
  );
  if (endedNow) return true;
  return sessionRepo.compareAndUpdateStatus(recordId, 'exited', 'exited');
}

/**
 * Atomically promote a queued session record to running. Its CLI is starting
 * now, so a queued fresh launch's never-ran mark comes off (`agent_never_ran_at`).
 * A launch that ends before that CLI runs is marked again at its end.
 */
export function promoteRecord(
  sessionRepo: SessionRepository,
  recordId: string,
): boolean {
  const promoted = sessionRepo.compareAndUpdateStatus(recordId, 'queued', 'running');
  if (promoted) {
    sessionRepo.clearAgentNeverRan(recordId);
    // Its command, which carries the column's message, runs now, and what it
    // still has to type is sent once its agent is up.
    sessionRepo.clearQueuedMarks(recordId);
  }
  return promoted;
}

/**
 * Handle agent session ID capture or stale recovery. Called when an agent
 * reports its real session ID (from status.json for Claude, from hooks for
 * Gemini/Codex). Updates the DB record so the ID can be used for --resume.
 *
 * Three scenarios:
 * 1. Fresh capture: agent_session_id was null (Codex/Gemini), now captured.
 * 2. Stale recovery: agent_session_id was pre-specified (Claude) but the
 *    agent created a different session (--resume failed silently).
 * 3. Mid-session fork: the agent moved the live conversation to a NEW id
 *    (Claude /clear forks to a fresh session id) and its status file
 *    re-reported it. Same branch as scenario 2, and repeatable: each fork
 *    lands another update against the same record. Note the metrics
 *    consequence: lifetime token rollups partition by
 *    COALESCE(agent_session_id, id), so this record's lineage key follows the
 *    fork and any pre-fork leg is accounted to the new lineage (accepted; the
 *    pre-fork context is what the user chose to discard).
 */
export function recoverStaleSessionId(
  sessionRepo: SessionRepository,
  sessionId: string,
  taskId: string,
  agentReportedId: string,
): boolean {
  // Target the EXACT live record, so the captured id never lands on the task's
  // other track (see resolveOwnSessionRecord; session-spawn-flow.ts's attach()
  // note covers the pre-insert fallback).
  const record = resolveOwnSessionRecord(sessionRepo, sessionId, taskId);
  if (!record) return false;

  // Fresh capture: agent_session_id was null, now we have the real ID
  if (!record.agent_session_id) {
    console.log(
      `[SESSION_LIFECYCLE] Captured agent session ID for task ${taskId.slice(0, 8)}: ${agentReportedId.slice(0, 8)}`,
    );
    sessionRepo.updateAgentSessionId(record.id, agentReportedId);
    return true;
  }

  // Stale recovery: ID was pre-specified but agent reports a different one
  if (record.agent_session_id !== agentReportedId) {
    console.log(
      `[SESSION_LIFECYCLE] Stale ID recovery: task ${taskId.slice(0, 8)} expected agent_session_id=${record.agent_session_id.slice(0, 8)} but agent reported ${agentReportedId.slice(0, 8)}. Updating DB.`,
    );
    sessionRepo.updateAgentSessionId(record.id, agentReportedId);
    return true;
  }

  return false;
}
