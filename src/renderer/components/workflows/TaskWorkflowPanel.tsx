import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { Workflow as WorkflowIcon, X } from 'lucide-react';
import type { Task } from '../../../shared/types';
import { useWorkflowStore } from '../../stores/workflow-store';
import { useWorkflowsPageStore } from '../../stores/workflows-page-store';
import { useBoardStore } from '../../stores/board-store';
import { useProjectStore } from '../../stores/project-store';
import { useSessionStore } from '../../stores/session-store';
import { useToastStore } from '../../stores/toast-store';
import { useMonitorStore } from '../../stores/monitor-store';
import { useKnowledgeGraphStore } from '../../stores/knowledge-graph-store';
import { useUsageDashboardStore } from '../../stores/usage-dashboard-store';
import { isPopOutWindow } from '../../pop-out/read-descriptor';
import { currentWorkflowOrigin } from './workflow-origin';
import { WorkflowInspector } from './WorkflowInspector';
import { RemoveTaskDialog } from './WorkflowDialogs';
import { DONE_COLOR_FALLBACK, findTask } from './workflow-graph';
import { Tooltip } from '../Tooltip';

/**
 * Task detail's workflow panel (#732 board 9): the Workflows inspector itself,
 * for this task, so its route switches, link X, Add blocker and Remove carry
 * the same guards in both places. It acts on the task's OWN workflow, by its
 * home project and id, whatever the Workflows view has selected.
 *
 * Free of the canvas library: task detail loads it with the window.
 */

export const TASK_WORKFLOW_PANEL_WIDTH = 400;

interface TaskWorkflowPanelProps {
  task: Task;
  /** The project whose board the task is on (the window's host project). */
  taskProjectId: string | null;
  onClose: () => void;
}

export function TaskWorkflowPanel({ task, taskProjectId, onClose }: TaskWorkflowPanelProps) {
  const { t } = useLingui();
  const workflowId = task.workflow_id;
  const homeProjectId = task.workflow_project_id ?? taskProjectId;
  const watched = useWorkflowStore((state) => (workflowId ? state.watchedDetails[workflowId] : undefined));
  const detail = watched?.detail ?? null;
  const boardProjectId = useProjectStore((state) => state.currentProject?.id ?? null);
  // The workflow's home board's Done color, which the inspector's rail ends
  // in: live from the board store when that project is open, else as the
  // workflow read it. A task on yet another board wears its own board's.
  const homeBoardId = detail?.homeBoardId ?? null;
  const openBoardDoneColor = useBoardStore((state) => (homeProjectId === boardProjectId && homeBoardId !== null
    ? state.swimlanes.find((lane) => lane.role === 'done' && lane.board_id === homeBoardId)?.color
    : undefined));
  const doneColumnColor = openBoardDoneColor
    ?? (homeBoardId !== null ? detail?.boardEnds[homeBoardId]?.done?.color : null)
    ?? DONE_COLOR_FALLBACK;
  const [removing, setRemoving] = useState(false);
  const inPopOut = isPopOutWindow();

  useEffect(() => {
    if (!workflowId || !homeProjectId) return undefined;
    const stopWatching = useWorkflowStore.getState().watchDetail(homeProjectId, workflowId);
    // The state chip reads the workflow's row in the list. The main window keeps the list
    // current, and an Agent Monitor or task window reads it only while a panel is open.
    if (inPopOut) void useWorkflowStore.getState().loadAllWorkflows();
    return stopWatching;
  }, [workflowId, homeProjectId, inPopOut]);

  const viewTask = useMemo(() => findTask(detail, task.id), [detail, task.id]);

  /** A linked task opens in its own window, on its own board. */
  const openLinked = useCallback((key: string | null) => {
    if (!key || key === task.id || !detail) return;
    const linked = findTask(detail, key);
    if (!linked?.task) return;
    if (linked.projectId === useProjectStore.getState().currentProject?.id) {
      useSessionStore.getState().setDetailTaskId(linked.task.id);
      return;
    }
    useSessionStore.getState().setPendingOpenTaskId(linked.task.id);
    void useProjectStore.getState().openProject(linked.projectId);
  }, [detail, task.id]);

  let body: React.ReactNode;
  if (!workflowId || !homeProjectId) {
    body = <div className="p-4 text-sm text-fg-faint"><Trans>This task is not in a workflow.</Trans></div>;
  } else if (watched?.readFailure === 'gone') {
    body = <div className="p-4 text-sm text-fg-faint" data-testid="workflow-panel-gone"><Trans>The workflow this task was in no longer exists.</Trans></div>;
  } else if (!detail && watched?.readFailure === 'unreadable') {
    // A read that failed for another reason keeps the last detail it had; only
    // a panel with none says so, and the next change push reads again.
    body = <div className="p-4 text-sm text-fg-faint" data-testid="workflow-panel-unreadable"><Trans>The workflow this task is in could not be loaded.</Trans></div>;
  } else if (!detail) {
    body = <div className="p-4 text-sm text-fg-faint" data-testid="workflow-panel-loading"><Trans>Loading...</Trans></div>;
  } else if (!viewTask) {
    const workflowTitle = detail.workflow.title;
    body = <div className="p-4 text-sm text-fg-faint"><Trans>This task is no longer in {workflowTitle}.</Trans></div>;
  } else {
    body = (
      <WorkflowInspector
        detail={detail}
        selectedTaskKey={viewTask.key}
        planHeld={false}
        doneColumnColor={doneColumnColor}
        visibleKeys={null}
        variant="taskDetail"
        onSelectTask={openLinked}
        onOpenTask={openLinked}
        onRequestRemove={() => setRemoving(true)}
        onSetRoute={(key, columns) => { void useWorkflowStore.getState().setRouteIn(homeProjectId, workflowId, key, columns); }}
        onSetWait={(key, columns) => { void useWorkflowStore.getState().setWaitIn(homeProjectId, workflowId, key, columns); }}
        onSetLink={(blockerKey, blockedKey, linked) => { void useWorkflowStore.getState().setLinkIn(homeProjectId, workflowId, blockerKey, blockedKey, linked); }}
        onSetTaskPlanApproval={(key, planApproval) => { void useWorkflowStore.getState().setTaskPlanApprovalIn(homeProjectId, workflowId, key, planApproval); }}
        onRefuse={(message) => useToastStore.getState().addToast({ title: t`Route step refused`, message, variant: 'warning' })}
        // A popped-out window (the Agent Monitor's) has no Workflows view of its own.
        onOpenWorkflow={inPopOut ? undefined : () => {
          // Read before anything closes: the breadcrumb's first crumb names
          // the page or board this window was over, and goes back to it.
          const origin = currentWorkflowOrigin();
          // Task detail is also hosted over the Agent Monitor, the Knowledge
          // Graph and the Workflows page; the Workflows page replaces the others.
          if (useMonitorStore.getState().monitorOpen) useMonitorStore.getState().close();
          if (useKnowledgeGraphStore.getState().graphOpen) useKnowledgeGraphStore.getState().close();
          if (useUsageDashboardStore.getState().statsOpen) useUsageDashboardStore.getState().close();
          useWorkflowsPageStore.getState().openWorkflow(homeProjectId, workflowId, task.id, origin);
        }}
      />
    );
  }

  return (
    <div
      className="shrink-0 min-h-0 flex flex-col border-l border-edge bg-surface-raised overflow-hidden"
      style={{ width: TASK_WORKFLOW_PANEL_WIDTH }}
      data-testid="task-workflow-panel"
    >
      <div
        className="flex items-center gap-2 h-10 shrink-0 px-4 border-b border-edge text-[13px] font-semibold text-fg-secondary"
        data-testid="task-workflow-panel-header"
      >
        <WorkflowIcon size={15} className="text-fg-muted" />
        <Trans>Workflow</Trans>
        <Tooltip label={t`Close workflow panel`}>
          <button
            type="button"
            onClick={onClose}
            aria-label={t`Close workflow panel`}
            className="ml-auto p-1 rounded text-fg-faint hover:text-fg-secondary hover:bg-surface-hover transition-colors"
            data-testid="task-workflow-panel-close"
          >
            <X size={14} />
          </button>
        </Tooltip>
      </div>
      <div className="flex-1 min-h-0 flex flex-col">{body}</div>
      {removing && detail && viewTask && homeProjectId && workflowId && (
        <RemoveTaskDialog
          workflow={detail.workflow}
          task={viewTask}
          onConfirm={() => {
            setRemoving(false);
            void useWorkflowStore.getState().removeTaskIn(homeProjectId, workflowId, viewTask.key);
          }}
          onCancel={() => setRemoving(false)}
        />
      )}
    </div>
  );
}
