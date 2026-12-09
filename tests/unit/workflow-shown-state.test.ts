/**
 * The state a workflow is shown in (#1358): a running workflow whose every
 * working task has an agent a person or the idle timeout paused reads Paused,
 * and the header's Resume tip names what is paused.
 *
 * What a user loses if this goes: a workflow whose only working task paused
 * keeps reading Running on the list and in the header while nothing in it
 * works, with no Resume to wake it.
 */
import { describe, expect, it } from 'vitest';
import type { WorkflowPausedTask, WorkflowState, WorkflowSummary } from '../../src/shared/types';
import { resumeTipSubject, workflowShownState, workingTaskCount } from '../../src/shared/workflows/workflow-shown-state';

type ShownInput = Pick<WorkflowSummary, 'workflow' | 'inProgressCount' | 'pausedTasks'>;

function summaryOf(state: WorkflowState, inProgressCount: number, pausedTasks: WorkflowPausedTask[]): ShownInput {
  return { workflow: { state } as WorkflowSummary['workflow'], inProgressCount, pausedTasks };
}

const idle16: WorkflowPausedTask = { taskId: 't16', displayId: 16, columnName: 'Design', suspendedBy: 'auto', pausedAt: null };
const user209: WorkflowPausedTask = { taskId: 't209', displayId: 209, columnName: 'Executing', suspendedBy: 'user', pausedAt: null };

describe('workflowShownState', () => {
  it('reads Paused once every working task is paused', () => {
    expect(workflowShownState(summaryOf('running', 1, [idle16]))).toBe('paused');
    expect(workflowShownState(summaryOf('running', 2, [idle16, user209]))).toBe('paused');
  });

  it('stays Running while one working task works, a task with no session included', () => {
    // Two working tasks, one paused: the other is working, session or not.
    expect(workflowShownState(summaryOf('running', 2, [idle16]))).toBe('running');
    // Nothing paused and nothing working (every task queued) is not a pause.
    expect(workflowShownState(summaryOf('running', 0, []))).toBe('running');
  });

  it('passes a draft, a stored pause and a finished workflow through', () => {
    expect(workflowShownState(summaryOf('draft', 0, []))).toBe('draft');
    expect(workflowShownState(summaryOf('paused', 1, []))).toBe('paused');
    expect(workflowShownState(summaryOf('done', 0, []))).toBe('done');
  });

  it('counts only the working tasks whose agent is not paused', () => {
    expect(workingTaskCount(summaryOf('running', 3, [idle16]))).toBe(2);
    expect(workingTaskCount(summaryOf('running', 1, [idle16]))).toBe(0);
  });
});

describe('resumeTipSubject', () => {
  it('names the one task the idle timeout paused, and its column', () => {
    expect(resumeTipSubject(summaryOf('running', 1, [idle16]))).toEqual({ kind: 'idle', displayId: 16, columnName: 'Design' });
  });

  it('names the one task a person paused', () => {
    expect(resumeTipSubject(summaryOf('running', 1, [user209]))).toEqual({ kind: 'user', displayId: 209 });
  });

  it('counts several paused tasks', () => {
    expect(resumeTipSubject(summaryOf('running', 2, [idle16, user209]))).toEqual({ kind: 'several', count: 2 });
  });

  it('gives no tip to a workflow not shown Paused, or to a stored pause', () => {
    expect(resumeTipSubject(summaryOf('running', 2, [idle16]))).toBeNull();
    expect(resumeTipSubject(summaryOf('paused', 1, [idle16]))).toBeNull();
  });
});
