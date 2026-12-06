import type { WorkflowSummary } from '../../../shared/types';
import { workflowShownState } from '../../../shared/workflow-shown-state';

/** What a list row's Duration reads: the stored workflow and its paused tasks. */
export type RunSpanSummary = Pick<WorkflowSummary, 'workflow' | 'inProgressCount' | 'pausedTasks'>;

/**
 * When a workflow shown Paused because its tasks paused stopped: the latest of
 * its tasks' pauses, the moment the last working agent stopped. Null when it is
 * not shown that way, or one of its pause times is unknown, so it keeps counting.
 */
export function shownPauseAt(summary: RunSpanSummary): string | null {
  if (summary.workflow.state !== 'running' || workflowShownState(summary) !== 'paused') return null;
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
export function runSpanMs(summary: RunSpanSummary, now: number): number | null {
  const { started_at: startedAt, finished_at: finishedAt, paused_at: pausedAt } = summary.workflow;
  if (!startedAt) return null;
  const stoppedAt = finishedAt ?? pausedAt ?? shownPauseAt(summary);
  const end = stoppedAt ? Date.parse(stoppedAt) : now;
  return Math.max(0, end - Date.parse(startedAt));
}

/** The clock a row needs: only one still counting moves, so the others skip the tick. */
export function rowClock(summary: RunSpanSummary, now: number): number {
  return summary.workflow.state === 'running' && !shownPauseAt(summary) ? now : 0;
}
