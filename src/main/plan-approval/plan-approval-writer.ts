import fs from 'node:fs';
import path from 'node:path';
import type { Session } from '../../shared/types';
import { isLiveSessionStatus } from '../../shared/sessions/session-liveness';
import { agentRegistry } from '../agent/agent-registry';
import { planApprovalDecisionPath, type PlanApprovalDecision } from '../agent/shared/plan-approval-hook';
import type { IpcContext } from '../ipc/ipc-context';
import { openReadBlockingRename } from '../open-reads';
import { safeWriteJson } from '../safe-write';
import { newDecisionReadCache, readPlanApprovalDecision, type DecisionReadCache } from './read-decision';
import { notifyWorkflowsReadingBoard } from './workflow-plan-approval';
import { forgetPlanApprovalSpawn, setPlanApprovalModeResolver, spawnedSessionFor } from './plan-approval-spawns';

/**
 * Keeps every live task session's plan approval decision file current.
 *
 * The file is what the agent's plan approval hook reads when the plan prompt
 * appears (`plan-approval-bridge.js`), so it must be right whenever that
 * happens, not only at spawn:
 *
 * - written when a session first appears, so a task spawned into an Automatic
 *   column is approved with no later board event;
 * - rewritten for every live session, coalesced, on any board change (task
 *   moves, column edits, workflow start, pause, resume and route changes all
 *   reach `BoardEventBus`), and on a Board Profile or settings change, which
 *   the bus does not carry (`refreshPlanApprovals`). Every project's sessions,
 *   because a workflow's derived value spans boards. The workflows reading a
 *   changed board reload after that pass, so a burst of column edits reloads
 *   them once.
 *
 * A task whose automations are disabled gets a decision that approves nothing
 * (`readPlanApprovalDecision`). Its card menu and `kangentic_update_task` both
 * announce the switch as a task update on the bus, so the same pass rewrites
 * the file each way, with no respawn.
 *
 * The file goes in the directory the spawn itself created, as the spawn
 * recorded it (`plan-approval-spawns.ts`), which is the directory the hook
 * command names. A session whose agent cannot approve plans still gets a file,
 * with `approve: false`. A failed write is reported through the shared write
 * latch (`safeWriteJson`); the hook then reads the previous answer or none,
 * and with none the user approves, as before. A previous answer that approved
 * is removed when the new one does not, so a column switched to Manual does
 * not keep approving because its rewrite failed.
 *
 * The session's folder belongs to the spawn, so a missing one is never created
 * here, or a write would rebuild `.kangentic/sessions/<id>` inside a project
 * that was removed. It is no failed save either (Sentry DESKTOP-2F): nothing the
 * user changed is lost, and the hook leaves the plan to them. So it sends no
 * report and no toast, logs one local line per outage, and the session stays
 * tracked for a later pass to write once the folder is back.
 *
 * `TrackedSession.decision` mirrors the file on disk: the gate (`approves`)
 * must hold an idle exactly when the hook will answer it.
 */

/** Coalesce a burst of board events (a drag fires several) into one pass. */
const REFRESH_DEBOUNCE_MS = 100;

/**
 * A failed write (on Windows, a scanner can hold the file through the rename)
 * is retried this long after, at most `WRITE_RETRY_LIMIT` times in a row, so
 * a quiet board does not keep the previous answer until its next event. Every
 * new change (a board event, a refresh, a session noted) gets the whole budget.
 */
const WRITE_RETRY_MS = 1_000;
const WRITE_RETRY_LIMIT = 3;

interface TrackedSession {
  projectId: string;
  taskId: string;
  decisionPath: string;
  /** Where `decisionPath` came from: the spawn's record, or the project row. */
  folderSource: 'record' | 'derived';
  /** Whether the current outage of the session's folder has had its log line. */
  folderMissingLogged: boolean;
  agentCanApprove: boolean;
  bypassAvailable: boolean;
  decision: PlanApprovalDecision | null;
}

const NO_APPROVAL: PlanApprovalDecision = { approve: false, mode: 'default', detail: null };

export class PlanApprovalWriter {
  private readonly sessions = new Map<string, TrackedSession>();
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retriesLeft = WRITE_RETRY_LIMIT;
  /** Boards whose workflows reload when the pending pass runs. */
  private readonly boardsToNotify = new Set<string>();
  private readonly detachers: Array<() => void> = [];

  constructor(private readonly context: IpcContext) {}

  start(): void {
    const { sessionManager, boardEvents } = this.context;
    const onChanged = (sessionId: string, session: Session): void => this.noteSession(sessionId, session);
    const onGone = (sessionId: string): void => {
      this.sessions.delete(sessionId);
      forgetPlanApprovalSpawn(sessionId);
    };
    sessionManager.on('session-changed', onChanged);
    sessionManager.on('session-removed', onGone);
    sessionManager.on('exit', onGone);
    this.detachers.push(
      () => sessionManager.off('session-changed', onChanged),
      () => sessionManager.off('session-removed', onGone),
      () => sessionManager.off('exit', onGone),
      // A column's mode, agent or Plan approval feeds a workflow's derived value.
      boardEvents.onBoardChanged((event) => this.scheduleRefresh(event.change === 'swimlane-updated' ? event.projectId : null)),
      () => setPlanApprovalModeResolver(null),
    );
    sessionManager.setPlanApprovalLookup((sessionId) => this.approves(sessionId));
    // Asked by a plan-mode spawn before it launches. The session does not exist
    // yet, so its agent is taken as able and bypass as reachable: the answer is
    // what the spawn should make possible. Disabled automations are ignored for
    // the same reason. The user can enable them while the session lives, and a
    // task spawned while held must then continue in the column's bypass mode.
    setPlanApprovalModeResolver((projectId, taskId) => {
      const decision = readPlanApprovalDecision(this.context, {
        projectId,
        taskId,
        agentCanApprove: true,
        bypassAvailable: true,
        ignoreDisabledAutomations: true,
      });
      return decision?.approve ? decision.mode : null;
    });
    for (const session of sessionManager.listSessions()) this.noteSession(session.id, session);
  }

  /** Whether the session's current decision approves its next plan. */
  approves(sessionId: string): boolean {
    return this.sessions.get(sessionId)?.decision?.approve === true;
  }

  /**
   * Re-read every live session's decision, coalesced. With a board, the
   * workflows reading it reload after the pass (`notifyWorkflowsReadingBoard`).
   */
  scheduleRefresh(boardProjectId?: string | null): void {
    this.retriesLeft = WRITE_RETRY_LIMIT;
    if (boardProjectId) this.boardsToNotify.add(boardProjectId);
    this.queueRefresh();
  }

  /** Synchronous, per synchronous-shutdown.md: detaches listeners, starts no I/O. */
  dispose(): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    for (const detach of this.detachers.splice(0)) detach();
    this.sessions.clear();
    this.boardsToNotify.clear();
  }

  private queueRefresh(): void {
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      const cache = newDecisionReadCache();
      for (const sessionId of this.sessions.keys()) this.write(sessionId, cache);
      const boards = [...this.boardsToNotify];
      this.boardsToNotify.clear();
      for (const boardProjectId of boards) notifyWorkflowsReadingBoard(this.context, boardProjectId);
    }, REFRESH_DEBOUNCE_MS);
  }

  private noteSession(sessionId: string, session: Session): void {
    if (session.transient) return;
    // A suspended or exited row plans nothing, and its directory may be
    // cleaned up under it, so the writer stops tracking it.
    if (!isLiveSessionStatus(session.status)) {
      this.sessions.delete(sessionId);
      return;
    }
    const tracked = this.sessions.get(sessionId);
    if (tracked) {
      // A queued session's row names no agent until its spawn runs
      // (`SessionManager.spawn`), so what the agent can do is read again.
      const agentCanApprove = this.agentCanApprove(sessionId);
      if (agentCanApprove === tracked.agentCanApprove) return;
      tracked.agentCanApprove = agentCanApprove;
      this.writeForChange(sessionId);
      return;
    }
    const spawned = spawnedSessionFor(sessionId);
    // A session from before this build has no record: its directory is the one
    // both spawn paths build from the project root.
    const projectPath = this.context.projectRepo.getById(session.projectId)?.path;
    const sessionDir = spawned?.sessionDir
      ?? (projectPath ? path.join(projectPath, '.kangentic', 'sessions', sessionId) : null);
    if (!sessionDir) return;
    this.sessions.set(sessionId, {
      projectId: session.projectId,
      taskId: session.taskId,
      decisionPath: planApprovalDecisionPath(sessionDir),
      folderSource: spawned ? 'record' : 'derived',
      folderMissingLogged: false,
      agentCanApprove: this.agentCanApprove(sessionId),
      bypassAvailable: spawned?.bypassAvailable === true,
      decision: null,
    });
    this.writeForChange(sessionId);
  }

  /** One session's write after a change to it, with the whole retry budget. */
  private writeForChange(sessionId: string): void {
    this.retriesLeft = WRITE_RETRY_LIMIT;
    this.write(sessionId, newDecisionReadCache());
  }

  private agentCanApprove(sessionId: string): boolean {
    const agentName = this.context.sessionManager.getSessionAgentName(sessionId);
    return agentName ? agentRegistry.get(agentName)?.supportsPlanAutoApproval === true : false;
  }

  /** `waitForRead` is false only for the try that follows a wait, so a read that never ends delays a write once. */
  private write(sessionId: string, cache: DecisionReadCache, waitForRead = true): void {
    const tracked = this.sessions.get(sessionId);
    if (!tracked) return;
    let decision: PlanApprovalDecision;
    try {
      decision = readPlanApprovalDecision(this.context, tracked, cache) ?? NO_APPROVAL;
    } catch (error) {
      // A board that will not read approves nothing: the user decides.
      console.warn(`[plan-approval] Could not read the decision for session ${sessionId.slice(0, 8)}:`, error);
      decision = NO_APPROVAL;
    }
    // A live session's folder can vanish, and the status reader rebuilds it empty.
    // The hook then finds no file, so an approval held only in memory is dropped.
    if (tracked.decision?.approve && !fs.existsSync(tracked.decisionPath)) tracked.decision = null;
    if (tracked.decision && sameDecision(tracked.decision, decision)) return;
    if (isFolderMissing(tracked.decisionPath)) {
      // No folder means no file, so the hook will answer nothing and the gate
      // must not hold an idle for it. Unset, the next pass differs and writes.
      tracked.decision = null;
      if (!tracked.folderMissingLogged) {
        tracked.folderMissingLogged = true;
        // The line names no path, because it rides on any later Sentry report.
        console.warn(`[plan-approval] Session ${sessionId.slice(0, 8)} has no session folder (path from ${tracked.folderSource}), so no decision was written`);
      }
      this.scheduleRetry();
      return;
    }
    // A WSL hook is reading the file (`wsl-hook-inbox.ts`), which on Windows blocks the
    // rename. The write after the wait decides again, and one whose read is still open after
    // `open-reads.ts` gave up on it fails and reports like any other.
    const openRead = waitForRead ? openReadBlockingRename(tracked.decisionPath) : null;
    if (openRead) {
      void openRead.then(() => this.write(sessionId, newDecisionReadCache(), false));
      return;
    }
    // A folder that goes after the check fails here as a normal, reported write.
    // `createFolder: false` keeps that write from rebuilding it.
    if (safeWriteJson(tracked.decisionPath, decision, 'plan_approval', { createFolder: false })) {
      tracked.decision = decision;
      tracked.folderMissingLogged = false;
      this.retriesLeft = WRITE_RETRY_LIMIT;
      return;
    }
    // The file still holds `tracked.decision`, so the next pass differs from
    // it and writes again. One that approves a plan the new decision does not
    // is removed: the hook then finds none and the user decides.
    if (!decision.approve && tracked.decision?.approve && removeDecisionFile(tracked.decisionPath)) {
      tracked.decision = null;
    }
    this.scheduleRetry();
  }

  private scheduleRetry(): void {
    if (this.retryTimer || this.retriesLeft === 0) return;
    this.retriesLeft -= 1;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.queueRefresh();
    }, WRITE_RETRY_MS);
  }
}

function sameDecision(left: PlanApprovalDecision, right: PlanApprovalDecision): boolean {
  return left.approve === right.approve && left.mode === right.mode && left.detail === right.detail;
}

/**
 * Whether the folder `filePath` goes in is not there. A file in place of one of
 * its parents counts, whether `statSync` answers no entry for it or throws
 * ENOTDIR. Any other throw is a real failure, such as EACCES, which `existsSync`
 * would hide. That one answers false, so `safeWriteJson` meets it and reports it.
 * A file where the folder itself should be also answers false, since `statSync`
 * succeeds on it, and that write fails and is reported too.
 */
function isFolderMissing(filePath: string): boolean {
  try {
    return fs.statSync(path.dirname(filePath), { throwIfNoEntry: false }) === undefined;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOTDIR';
  }
}

/** Whether the decision file is gone after trying to remove it. */
function removeDecisionFile(filePath: string): boolean {
  try {
    fs.rmSync(filePath, { force: true });
    return true;
  } catch {
    return false;
  }
}

let activeWriter: PlanApprovalWriter | null = null;

/** Start the writer once, at registration. */
export function startPlanApprovalWriter(context: IpcContext): PlanApprovalWriter {
  activeWriter?.dispose();
  activeWriter = new PlanApprovalWriter(context);
  activeWriter.start();
  return activeWriter;
}

/**
 * A change the board bus does not carry (a Board Profile edit, a settings
 * change, a teammate's kangentic.json) may change who approves a plan. With the
 * board it happened on, the workflows reading that board reload too. No-op
 * before the writer starts.
 */
export function refreshPlanApprovals(boardProjectId?: string | null): void {
  activeWriter?.scheduleRefresh(boardProjectId);
}
