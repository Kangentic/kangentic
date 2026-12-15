/**
 * Holds a task agent's "I'm idle" notice while the task's Design agent works (#1457).
 *
 * A Design column's agent hands its brief to the Design agent and ends its turn, so the
 * task is not waiting on the owner yet. When the Design agent stops (its turn ended, it
 * asked something, it exited), the held notice goes out once, if the task's agent still
 * waits. A permission prompt is never held: it blocks the task's agent whoever else works.
 *
 * Each notifier owns one, keyed by the waiting session. `AppBadge` needs none, because it
 * recounts on every event, and reads `tasksWithWorkingDesignAgent` alone.
 */
import { isWorkingDesignAgent, waitsAfterItsTurn } from '../../shared/sessions/session-owner';
import type { ActivityState, Session } from '../../shared/types';
import type { SessionManager } from '../pty/session-manager';

/**
 * The events a Design agent's work can end on. A removed session and one the pty host lost
 * each end with an `exit` of their own. Listened to only while something is held.
 */
const RELEASE_EVENTS = ['activity', 'exit'] as const;

/** The tasks whose Design agent is working now. */
export function tasksWithWorkingDesignAgent(
  sessions: readonly Session[],
  activity: Readonly<Record<string, ActivityState>>,
): ReadonlySet<string> {
  const taskIds = new Set<string>();
  for (const session of sessions) {
    if (session.designAgentFor && isWorkingDesignAgent(session, activity[session.id])) taskIds.add(session.designAgentFor);
  }
  return taskIds;
}

export type DesignAgentHoldSessions = Pick<SessionManager, 'on' | 'off' | 'getSession' | 'listSessions' | 'getActivityCache'>;

export type HoldForDesignAgent = (sessionId: string, sendNotice: () => void, replaces?: boolean) => boolean;

export class DesignAgentHold {
  private readonly sessionManager: DesignAgentHoldSessions;
  /** The notice each waiting session has held, by session id. */
  private readonly held = new Map<string, () => void>();
  private scheduled: NodeJS.Immediate | null = null;
  private disposed = false;

  constructor(sessionManager: DesignAgentHoldSessions) {
    this.sessionManager = sessionManager;
  }

  /**
   * Keeps `sendNotice` for later and answers true while the session's task has a working Design
   * agent. A session holds one notice. The first stays, unless `replaces`: a workflow task's own
   * notice says what it waits for, and the plain idle one that follows it would say nothing.
   */
  readonly hold: HoldForDesignAgent = (sessionId, sendNotice, replaces = false) => {
    if (this.disposed) return false;
    const session = this.sessionManager.getSession(sessionId);
    if (!session || session.transient || !this.workingTasks().has(session.taskId)) return false;
    if (this.held.size === 0) {
      for (const event of RELEASE_EVENTS) this.sessionManager.on(event, this.scheduleRelease);
    }
    if (replaces || !this.held.has(sessionId)) this.held.set(sessionId, sendNotice);
    return true;
  };

  private workingTasks(): ReadonlySet<string> {
    return tasksWithWorkingDesignAgent(this.sessionManager.listSessions(), this.sessionManager.getActivityCache());
  }

  /** Off the emit stack, so a throw cannot reach the emitter and the writes that follow this listener. */
  private readonly scheduleRelease = (): void => {
    if (this.disposed || this.scheduled) return;
    this.scheduled = setImmediate(() => {
      this.scheduled = null;
      this.release();
    });
  };

  /** One notice that throws costs only itself: the others still go out, and the listeners still come off. */
  private send(sendNotice: () => void): void {
    try {
      sendNotice();
    } catch (error) {
      // report-ok: a missed notification, as in DesktopNotifier's own handlers.
      console.error('[NOTIFICATION] held idle notice failed', error);
    }
  }

  private release(): void {
    const working = this.workingTasks();
    const activity = this.sessionManager.getActivityCache();
    for (const [sessionId, sendNotice] of [...this.held]) {
      const session = this.sessionManager.getSession(sessionId);
      // Back at work, paused or gone: nobody is being waited on. A prompt since then sent its own notice.
      const waits = waitsAfterItsTurn(session, activity[sessionId]);
      if (waits && session && working.has(session.taskId)) continue;
      this.held.delete(sessionId);
      if (waits) this.send(sendNotice);
    }
    if (this.held.size === 0) this.stopListening();
  }

  private stopListening(): void {
    for (const event of RELEASE_EVENTS) this.sessionManager.off(event, this.scheduleRelease);
  }

  /** Synchronous, per synchronous-shutdown.md. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.scheduled) clearImmediate(this.scheduled);
    this.scheduled = null;
    this.held.clear();
    this.stopListening();
  }
}
