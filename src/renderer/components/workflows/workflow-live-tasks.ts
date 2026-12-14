import type { ActivityReason, ActivityState, Session } from '../../../shared/types';
import { activityLine, isLiveLine, type ActivityLine } from '../board/activity-line';
import type { ProgressCounts } from './workflow-progress';

/**
 * A started workflow's tasks as their live sessions show them, for the list
 * row's Progress pill and Activity cell. Each task's state comes from its own
 * session, read from the session store, never from the column it sits in: a
 * task in Executing whose agent is paused draws no working dot.
 */

/** One not-done task of a workflow and what its session says right now. */
export interface WorkflowTaskSession {
  taskId: string;
  displayId: number;
  session: Session | null;
  activity: ActivityState | null;
  reason: ActivityReason | null;
  /** When its specific reason was first seen (`peekReasonStart`), and whether that has settled. */
  reasonStartedAt: number | null;
  reasonSettled: boolean;
}

/** A task whose agent is running, with the line the Activity cell draws for it. */
export interface WorkflowLiveTask {
  taskId: string;
  displayId: number;
  line: ActivityLine;
}

export interface WorkflowLiveState {
  counts: ProgressCounts;
  /** The running tasks, most urgent first: waits (oldest first), then working. */
  live: WorkflowLiveTask[];
}

/** The line for one task's session, or null when no agent is running on it. */
function liveLine(task: WorkflowTaskSession, now: number): ActivityLine | null {
  const session = task.session;
  if (!session || session.status !== 'running') return null;
  const line = activityLine({
    status: session.status,
    activity: task.activity,
    reason: task.reason,
    suspendedBy: session.suspendedBy ?? null,
    exitedAt: null,
    isCommandTerminal: false,
    reasonStartedAt: task.reasonStartedAt,
    reasonSettled: task.reasonSettled,
  }, now);
  return isLiveLine(line) ? line : null;
}

/**
 * The pill's counts and the Activity cell's tasks for a workflow with
 * `totals.total` tasks, `totals.done` of them done, whose other tasks are `tasks`.
 */
export function workflowLiveState(
  totals: { total: number; done: number },
  tasks: readonly WorkflowTaskSession[],
  now: number,
): WorkflowLiveState {
  const live: WorkflowLiveTask[] = [];
  for (const task of tasks) {
    const line = liveLine(task, now);
    if (line) live.push({ taskId: task.taskId, displayId: task.displayId, line });
  }
  live.sort((left, right) => {
    const leftWaits = left.line.state === 'needs-you' ? 0 : 1;
    const rightWaits = right.line.state === 'needs-you' ? 0 : 1;
    if (leftWaits !== rightWaits) return leftWaits - rightWaits;
    return (left.line.waitSince ?? 0) - (right.line.waitSince ?? 0);
  });
  const needsYou = live.filter((task) => task.line.state === 'needs-you').length;
  return {
    counts: { total: totals.total, done: totals.done, working: live.length - needsYou, needsYou },
    live,
  };
}
