import { isShownPausedByTasks, type ShownStateSummary } from '../../../shared/workflows/workflow-shown-state';

/**
 * When a workflow shown Paused because its tasks paused stopped: the latest of
 * its tasks' pauses, the moment the last working agent stopped. Null when it is
 * not shown that way, or one of its pause times is unknown, so it keeps counting.
 */
export function shownPauseAt(summary: ShownStateSummary): string | null {
  if (!isShownPausedByTasks(summary)) return null;
  let latest: string | null = null;
  for (const pausedTask of summary.pausedTasks) {
    if (!pausedTask.pausedAt) return null;
    if (!latest || pausedTask.pausedAt > latest) latest = pausedTask.pausedAt;
  }
  return latest;
}

/**
 * Wall-clock time since Start: to Finish, to the Pause that holds it (its own,
 * or the latest of its tasks' when they all paused), or to now. A draft has
 * none.
 */
export function runSpanMs(summary: ShownStateSummary, now: number): number | null {
  const { started_at: startedAt, finished_at: finishedAt, paused_at: pausedAt } = summary.workflow;
  if (!startedAt) return null;
  const stoppedAt = finishedAt ?? pausedAt ?? shownPauseAt(summary);
  const end = stoppedAt ? Date.parse(stoppedAt) : now;
  return Math.max(0, end - Date.parse(startedAt));
}

/** Whether a row's Duration still counts: a running workflow not held by its tasks' pauses. */
export function isRunSpanCounting(summary: ShownStateSummary): boolean {
  return summary.workflow.state === 'running' && !shownPauseAt(summary);
}

/** The clock a row needs: only one still counting moves, so the others skip the tick. */
export function rowClock(summary: ShownStateSummary, now: number): number {
  return isRunSpanCounting(summary) ? now : 0;
}
