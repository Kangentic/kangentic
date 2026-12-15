/**
 * Holds the App Nap opt-out (`app-nap-activity.ts`) while an agent works.
 *
 * The activity is held while any session's activity state passes `isActive`,
 * and ends one tail after the last such session goes idle, exits or is
 * removed. The tail exists because work still runs at a turn's end: the
 * column's turn-end automations and the transcript index start at idle, and a
 * clamp that lands on them is the stall this opt-out is for. A session that goes
 * active again inside the tail cancels the end.
 *
 * An exit and a removal count as idle. A crash, or a suspend in the middle of a
 * turn, can leave no idle `activity` edge behind, and without them the activity
 * would be held for the rest of the run.
 *
 * Two processes run one each. Main feeds its holder from the session manager's
 * events (`attachToSessionManager`). The pty host feeds its own from the
 * `setActivity` command main already posts for every change, and from its own
 * session removals and PTY exits (`pty-host-core.ts`), so the host needs no new
 * message to know when an agent works. An agent on an SSH host counts in both,
 * because the pty host carries its terminal (`remote/host-router.ts`). Pure: no
 * `electron`, no analytics, safe to bundle into the host.
 *
 * Nothing here runs on the quit path: the activity ends with the process.
 */

import type { EventEmitter } from 'node:events';
import { isActive } from '../../shared/activity-engine/activity-state';
import type { ActivityState } from '../../shared/types';
import type { AppNapActivity, AppNapFailureReporter } from './app-nap-activity';

/** How long the activity outlives the last working session. */
export const APP_NAP_TAIL_MS = 2 * 60_000;

export interface AppNapHolderOptions {
  activity: Pick<AppNapActivity, 'begin' | 'end'>;
  reporter: AppNapFailureReporter;
  tailMs?: number;
}

export class AppNapHolder {
  private readonly activeSessionIds = new Set<string>();
  private readonly tailMs: number;
  private readonly holderReporter: AppNapFailureReporter;
  private held = false;
  private tailTimer: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;

  constructor(private readonly options: AppNapHolderOptions) {
    this.tailMs = options.tailMs ?? APP_NAP_TAIL_MS;
    this.holderReporter = options.reporter;
  }

  /** A session's activity changed. Never throws. */
  noteActivity(sessionId: string, activity: ActivityState): void {
    try {
      if (isActive(activity)) this.activeSessionIds.add(sessionId);
      else this.activeSessionIds.delete(sessionId);
      this.reconcile();
    } catch (error) {
      this.holderReporter.report(error, { tags: { stage: 'holder' } });
    }
  }

  /** A session exited or was removed, which counts as idle. Never throws. */
  noteSessionGone(sessionId: string): void {
    try {
      this.activeSessionIds.delete(sessionId);
      this.reconcile();
    } catch (error) {
      this.holderReporter.report(error, { tags: { stage: 'holder' } });
    }
  }

  private reconcile(): void {
    if (this.disposed) return;
    if (this.activeSessionIds.size > 0) {
      this.clearTail();
      if (!this.held) {
        this.held = true;
        this.options.activity.begin();
      }
      return;
    }
    if (!this.held || this.tailTimer !== null) return;
    this.tailTimer = setTimeout(() => {
      this.tailTimer = null;
      if (this.activeSessionIds.size > 0 || !this.held) return;
      this.held = false;
      try {
        this.options.activity.end();
      } catch (error) {
        this.holderReporter.report(error, { tags: { stage: 'holder' } });
      }
    }, this.tailMs);
    this.tailTimer.unref?.();
  }

  private clearTail(): void {
    if (this.tailTimer === null) return;
    clearTimeout(this.tailTimer);
    this.tailTimer = null;
  }

  /** Stop acting and drop a pending tail. Leaves a held activity to the process's exit. */
  dispose(): void {
    this.disposed = true;
    this.clearTail();
  }
}

/**
 * Feed `holder` from main's session manager: `activity`, and `exit` and
 * `session-removed` as idle. Returns the detach.
 */
export function attachToSessionManager(holder: AppNapHolder, sessionManager: Pick<EventEmitter, 'on' | 'off'>): () => void {
  const onActivity = (sessionId: string, activity: ActivityState): void => holder.noteActivity(sessionId, activity);
  const onSessionGone = (sessionId: string): void => holder.noteSessionGone(sessionId);
  sessionManager.on('activity', onActivity);
  sessionManager.on('exit', onSessionGone);
  sessionManager.on('session-removed', onSessionGone);
  return () => {
    sessionManager.off('activity', onActivity);
    sessionManager.off('exit', onSessionGone);
    sessionManager.off('session-removed', onSessionGone);
  };
}
