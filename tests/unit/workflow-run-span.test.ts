/**
 * A Workflows list row's Duration (#1358): it stops at a workflow's own Pause,
 * and at the latest of its tasks' pauses once every working task is paused,
 * since nothing in the workflow works from then on.
 *
 * What a user loses if this goes: a workflow whose agents all paused overnight
 * reads as having run all night.
 */
import { describe, expect, it } from 'vitest';
import type { WorkflowPausedTask, WorkflowState } from '../../src/shared/types';
import type { ShownStateSummary } from '../../src/shared/workflows/workflow-shown-state';
import { isRunSpanCounting, rowClock, runSpanMs, shownPauseAt } from '../../src/renderer/components/workflows/workflow-run-span';

const HOUR_MS = 60 * 60 * 1000;
const STARTED = '2026-12-06T00:00:00.000Z';
const NOW = Date.parse(STARTED) + 5 * HOUR_MS;
const hoursIn = (hours: number): string => new Date(Date.parse(STARTED) + hours * HOUR_MS).toISOString();

function pausedTask(taskId: string, pausedAt: string | null): WorkflowPausedTask {
  return { taskId, displayId: 1, columnName: 'Executing', suspendedBy: 'auto', pausedAt };
}

function summaryOf(state: WorkflowState, inProgressCount: number, pausedTasks: WorkflowPausedTask[], pausedAt: string | null = null): ShownStateSummary {
  return {
    workflow: { state, started_at: STARTED, finished_at: null, paused_at: pausedAt } as ShownStateSummary['workflow'],
    inProgressCount,
    pausedTasks,
  };
}

describe('a list row\'s Duration', () => {
  it('stops at the latest task pause once every working task is paused, and the row clock stops', () => {
    const summary = summaryOf('running', 2, [pausedTask('a', hoursIn(1)), pausedTask('b', hoursIn(3))]);
    expect(shownPauseAt(summary)).toBe(hoursIn(3));
    expect(runSpanMs(summary, NOW)).toBe(3 * HOUR_MS);
    expect(rowClock(summary, NOW)).toBe(0);
    // The list's clock stops too when no row is still counting.
    expect(isRunSpanCounting(summary)).toBe(false);
  });

  it('keeps counting while one working task still works', () => {
    const summary = summaryOf('running', 2, [pausedTask('a', hoursIn(1))]);
    expect(shownPauseAt(summary)).toBeNull();
    expect(runSpanMs(summary, NOW)).toBe(5 * HOUR_MS);
    expect(rowClock(summary, NOW)).toBe(NOW);
    expect(isRunSpanCounting(summary)).toBe(true);
  });

  it('keeps counting when a paused task\'s pause time is unknown, rather than stop at the wrong one', () => {
    const summary = summaryOf('running', 2, [pausedTask('a', hoursIn(1)), pausedTask('b', null)]);
    expect(runSpanMs(summary, NOW)).toBe(5 * HOUR_MS);
  });

  it('a workflow paused by its own Pause stops there', () => {
    const summary = summaryOf('paused', 1, [], hoursIn(2));
    expect(runSpanMs(summary, NOW)).toBe(2 * HOUR_MS);
    expect(rowClock(summary, NOW)).toBe(0);
  });
});
