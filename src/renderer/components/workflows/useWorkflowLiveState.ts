import { useMemo } from 'react';
import { useShallow } from 'zustand/react/shallow';
import type { WorkflowSummary } from '../../../shared/types';
import { useSessionStore } from '../../stores/session-store';
import { useMinuteNow } from '../../utils/minute-clock';
import { peekReasonStart, useSettledReasonStarts } from '../../utils/activity-reason-start';
import { workflowLiveState, type WorkflowLiveState, type WorkflowTaskSession } from './workflow-live-tasks';

/**
 * A workflow's live state from the session store: the pill's counts and the
 * Activity cell's running tasks. The store's sessions and activity are not
 * scoped to the open project, so a workflow spanning several boards, and the
 * detached Workflows window, read every task's own session.
 *
 * Each selector returns one array of the store's own references, in task
 * order, so a row re-renders only when one of its own tasks changes, never for
 * another workflow's agent.
 */
export function useWorkflowLiveState(summary: WorkflowSummary): WorkflowLiveState {
  const taskIds = useMemo(() => Object.keys(summary.boardTasks), [summary.boardTasks]);
  const sessions = useSessionStore(useShallow((state) => taskIds.map((taskId) => state._sessionByTaskId.get(taskId) ?? null)));
  const activities = useSessionStore(useShallow((state) => sessions.map((session) => (
    session ? state.sessionActivity[session.id] ?? null : null
  ))));
  const reasons = useSessionStore(useShallow((state) => sessions.map((session) => (
    session ? state.sessionActivityReason[session.id] ?? null : null
  ))));
  const tasks = useMemo(() => taskIds.map((taskId, index) => {
    const session = sessions[index];
    const reason = reasons[index];
    return {
      taskId,
      displayId: summary.boardTasks[taskId].displayId,
      session,
      activity: activities[index],
      reason,
      reasonStartedAt: session ? peekReasonStart(session.id, reason) : null,
    };
  }), [taskIds, sessions, activities, reasons, summary.boardTasks]);
  const startTimes = useMemo(
    () => tasks.flatMap((task) => (task.reasonStartedAt === null ? [] : [task.reasonStartedAt])),
    [tasks],
  );
  const settled = useSettledReasonStarts(startTimes);
  const now = useMinuteNow();
  return useMemo(() => {
    const withSettle: WorkflowTaskSession[] = tasks.map((task) => ({
      ...task,
      reasonSettled: task.reasonStartedAt !== null && settled.has(task.reasonStartedAt),
    }));
    return workflowLiveState({ total: summary.taskCount, done: summary.doneCount }, withSettle, now);
  }, [tasks, settled, summary.taskCount, summary.doneCount, now]);
}
