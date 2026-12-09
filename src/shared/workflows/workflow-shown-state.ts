import type { WorkflowPausedTask, WorkflowState, WorkflowSummary } from '../types';

/** What the shown state reads: the stored workflow, its working count and its paused tasks. */
export type ShownStateSummary = Pick<WorkflowSummary, 'workflow' | 'inProgressCount' | 'pausedTasks'>;

/**
 * The state a workflow is shown in. A running workflow whose every working
 * task (one started and not done, past To Do) has an agent a person or the
 * idle timeout paused reads Paused: nothing in it works, and Resume wakes
 * those agents. A working task with no session at all still counts as
 * working, so a workflow reads Paused only once something was paused.
 *
 * What a person sees and what an agent reads about a workflow come from this:
 * the list, the open workflow's header, the inspector chip, the app rail's
 * mark, the list's Duration, and the MCP workflow reads. `resumeWorkflow`
 * decides through it too. The stored `workflow.state` stays `running`, so
 * card locks, the engine's gates and the phone keep reading it unchanged.
 */
export function workflowShownState(summary: ShownStateSummary): WorkflowState {
  const stored = summary.workflow.state;
  if (stored !== 'running') return stored;
  const pausedCount = summary.pausedTasks.length;
  return pausedCount > 0 && pausedCount >= summary.inProgressCount ? 'paused' : stored;
}

/** A running workflow shown Paused because its tasks paused, not one a Pause stopped. */
export function isShownPausedByTasks(summary: ShownStateSummary): boolean {
  return summary.workflow.state === 'running' && workflowShownState(summary) === 'paused';
}

/** Working tasks whose agent is not paused, for the progress pill's "N working". */
export function workingTaskCount(summary: Pick<WorkflowSummary, 'inProgressCount' | 'pausedTasks'>): number {
  return Math.max(0, summary.inProgressCount - summary.pausedTasks.length);
}

/**
 * What the header's Resume tip names for a workflow shown Paused: the one
 * task and who paused it, or how many tasks are paused. Null for any other
 * workflow, whose Resume (a stored pause) needs no tip.
 */
export type ResumeTipSubject =
  | { kind: 'idle'; displayId: number; columnName: string }
  | { kind: 'user'; displayId: number }
  | { kind: 'several'; count: number };

export function resumeTipSubject(summary: ShownStateSummary): ResumeTipSubject | null {
  if (!isShownPausedByTasks(summary)) return null;
  const paused: WorkflowPausedTask[] = summary.pausedTasks;
  if (paused.length > 1) return { kind: 'several', count: paused.length };
  const [task] = paused;
  return task.suspendedBy === 'auto'
    ? { kind: 'idle', displayId: task.displayId, columnName: task.columnName }
    : { kind: 'user', displayId: task.displayId };
}
