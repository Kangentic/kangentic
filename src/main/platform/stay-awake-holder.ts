/**
 * Holds Stay awake (task #1241) while any agent session is running.
 *
 * The rule: the computer stays awake while any session's status is `running`, a board task's, a Command Terminal's or a workflow's own
 * agent, local or on an SSH host, on battery or plugged in. A `queued`,
 * `suspended` (paused) or `exited` session does not hold. There is no tail and
 * no stale-state timer, because running is a fact about the process, not a guess
 * about activity. A task agent left idle at its prompt holds until the When idle
 * timer pauses it; a Command Terminal is never paused, so an open one holds until
 * it is closed. A shell pane (#1302) runs no agent and is never paused, so it
 * never holds: an idle one left open behind its task would keep the computer
 * awake for good.
 *
 * Pure: no `electron`, so the unit tests drive it with a fake blocker. Nothing
 * here runs on the quit path: the hold ends with the process.
 */

import type { EventEmitter } from 'node:events';
import type { Session, SessionStatus } from '../../shared/types';
import { isShellPaneSession } from '../../shared/sessions/session-owner';
import type { StayAwakeBlocker, StayAwakeFailureReporter } from './stay-awake-blocker';

/** The fixed lines the holder logs. `scripts/package-smoke.mjs` reads them. */
export const STAY_AWAKE_LOG_LINES = {
  started: '[STAY-AWAKE] hold started',
  released: '[STAY-AWAKE] hold released',
} as const;

export interface StayAwakeHolderOptions {
  blocker: StayAwakeBlocker;
  reporter: StayAwakeFailureReporter;
  enabled: boolean;
  log?: (line: string) => void;
}

export class StayAwakeHolder {
  private readonly runningSessionIds = new Set<string>();
  private readonly holderReporter: StayAwakeFailureReporter;
  private readonly log: (line: string) => void;
  private enabled: boolean;
  private held = false;

  constructor(private readonly options: StayAwakeHolderOptions) {
    this.holderReporter = options.reporter;
    this.enabled = options.enabled;
    this.log = options.log ?? ((line) => console.log(line));
  }

  /** A session's status changed. Never throws. */
  noteSession(sessionId: string, status: SessionStatus): void {
    try {
      if (status === 'running') this.runningSessionIds.add(sessionId);
      else this.runningSessionIds.delete(sessionId);
      this.reconcile();
    } catch (error) {
      this.holderReporter.report(error, { tags: { stage: 'holder' } });
    }
  }

  /** Replace what is known with the session manager's list. Never throws. */
  resync(sessions: readonly Pick<Session, 'id' | 'status'>[]): void {
    try {
      this.runningSessionIds.clear();
      for (const session of sessions) {
        if (session.status === 'running') this.runningSessionIds.add(session.id);
      }
      this.reconcile();
    } catch (error) {
      this.holderReporter.report(error, { tags: { stage: 'holder' } });
    }
  }

  /** The Stay awake switch. Never throws. */
  setEnabled(enabled: boolean): void {
    try {
      this.enabled = enabled;
      this.reconcile();
    } catch (error) {
      this.holderReporter.report(error, { tags: { stage: 'holder' } });
    }
  }

  isHeld(): boolean {
    return this.held;
  }

  private reconcile(): void {
    const shouldHold = this.enabled && this.runningSessionIds.size > 0;
    if (shouldHold === this.held) return;
    this.held = shouldHold;
    if (shouldHold) {
      // `held` stays true on a throw, so the release still runs later. The line
      // is logged only for a hold that was taken: the packaged smoke reads it.
      try {
        this.options.blocker.hold();
      } catch (error) {
        this.holderReporter.report(error, { tags: { stage: 'start' } });
        return;
      }
      this.log(STAY_AWAKE_LOG_LINES.started);
      return;
    }
    try {
      this.options.blocker.release();
    } catch (error) {
      this.holderReporter.report(error, { tags: { stage: 'stop' } });
    }
    this.log(STAY_AWAKE_LOG_LINES.released);
  }
}

/** The part of the session manager the holder listens to. */
export interface StayAwakeSessionSource extends Pick<EventEmitter, 'on' | 'off'> {
  listSessions(): Pick<Session, 'id' | 'status' | 'shellFor'>[];
}

/**
 * Feed `holder` from main's session manager: each `session-changed` status, and a
 * full resync from the list now, on every `exit` and `session-removed`, and
 * whenever the pty host is lost or restarted.
 *
 * An exit resyncs rather than dropping its id, because the event alone does not
 * say the session stopped running: a spawn emits `exit` before the
 * `session-changed` that marks the row exited, and a late exit from a PTY a
 * respawn superseded would otherwise drop the hold while an agent works. The list
 * is the session manager's own answer, and a removal leaves it. Returns the detach.
 */
export function attachStayAwakeToSessionManager(holder: StayAwakeHolder, sessionManager: StayAwakeSessionSource): () => void {
  const onChanged = (sessionId: string, session: Pick<Session, 'status' | 'shellFor'>): void => {
    if (isShellPaneSession(session)) return;
    holder.noteSession(sessionId, session.status);
  };
  const resync = (): void => holder.resync(sessionManager.listSessions().filter((session) => !isShellPaneSession(session)));
  sessionManager.on('session-changed', onChanged);
  sessionManager.on('exit', resync);
  sessionManager.on('session-removed', resync);
  sessionManager.on('pty-host-lost', resync);
  sessionManager.on('pty-host-restarted', resync);
  resync();
  return () => {
    sessionManager.off('session-changed', onChanged);
    sessionManager.off('exit', resync);
    sessionManager.off('session-removed', resync);
    sessionManager.off('pty-host-lost', resync);
    sessionManager.off('pty-host-restarted', resync);
  };
}
