import React, { useMemo, useState } from 'react';
import { useSortable } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { SORTABLE_ATTRIBUTES } from '../../utils/dnd-accessibility';
import { useLingui } from '@lingui/react/macro';
import { TaskChangesDialog } from '../dialogs/TaskChangesDialog';
import { SendToBacklogDialog } from './SendToBacklogDialog';
import { sendToBacklogAsksFirst } from '../../utils/send-to-backlog-confirm';
import { useBoardStore } from '../../stores/board-store';
import { useSessionStore } from '../../stores/session-store';
import { useProjectStore } from '../../stores/project-store';
import { useBacklogStore } from '../../stores/backlog-store';
import { useConfigStore } from '../../stores/config-store';
import { useToastStore } from '../../stores/toast-store';
import { opensOnEditForm } from '../../utils/task-progress';
import type { Task } from '../../../shared/types';
import { TaskContextMenu } from './TaskContextMenu';
import { ArchivedTaskContextMenu } from './ArchivedTaskContextMenu';
import { openCompletedTask } from '../dialogs/task-detail/open-completed-task';
import { TaskCardBody, TaskCardCompactBody, taskCardFrameClass, useTaskCardViewModel } from './task-card-view';
import { WorkflowTaskCardBody } from './WorkflowTaskCardBody';
import { DeleteTaskDialog } from './DeleteTaskDialog';
import { RESTING_TRANSFORM } from './resting-transform';
import { OpenWorkflowMenuItem } from './workflow-menu-items';
import { useWorkflowStore } from '../../stores/workflow-store';
import { useWorkflowsPageStore } from '../../stores/workflows-page-store';
import { currentWorkflowOrigin } from '../workflows/workflow-origin';
import { sendAwayRefusal, type BoardWorkflow } from '../../utils/board-workflow';
import { boardWorkflowNow, refusedBoardMove, taskStoppedNow } from '../../utils/workflow-refusal';
import { offersAutomationsSwitch, toggleTaskAutomations } from '../../utils/task-automations';
import { runSessionToggle, sessionToggleRowFor, type SessionToggleDirection } from '../../utils/session-toggle';
import { resyncBoardAfterMonitorWrite } from '../monitor/resync-board-after-monitor-write';
import { openTaskFromNotification } from '../../utils/open-task-from-notification';
import { moveBoardsOf, movedToBoardMessage } from '../../utils/move-targets';
import { columnsOnSameBoard } from '../../../shared/board/columns-on-board';

interface TaskCardProps {
  task: Task;
  isDragOverlay?: boolean;
  compact?: boolean;
  /** An archived card's menu Delete; the host confirms first. */
  onDelete?: (taskId: string) => void;
}

/**
 * The board's card: a sortable root with the card menu and its dialogs around
 * the shared card content (`task-card-view.tsx`), which the Workflows canvas
 * draws too.
 */
const TaskCardInner = function TaskCard({ task, isDragOverlay, compact, onDelete }: TaskCardProps) {
  const { t } = useLingui();
  const view = useTaskCardViewModel(task);
  const { displayState } = view;
  const setDetailTaskId = useSessionStore((s) => s.setDetailTaskId);

  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({
    attributes: SORTABLE_ATTRIBUTES,
    id: task.id,
    data: { type: 'task' },
  });

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform) ?? RESTING_TRANSFORM,
    transition: transition || undefined,
    opacity: isDragging ? 0.4 : 1,
    contain: 'layout style paint',
  };

  const [contextMenu, setContextMenu] = useState<{ x: number; y: number } | null>(null);
  const [confirmSendToBacklog, setConfirmSendToBacklog] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [showChanges, setShowChanges] = useState(false);

  const handleClick = (e: React.MouseEvent) => {
    if (isDragOverlay) return;
    e.stopPropagation();
    // A task with nothing session-shaped to show opens straight into edit mode
    // (the window then starts in the edit form). The window-manager bridge
    // reads this intent. Decided by the SAME classifier the detail body paints
    // from, lane included, so the card and the window cannot disagree: a To Do
    // task edits whatever stale row the store may still hold for it (#661),
    // and a task whose window would show a terminal opens in view mode. The
    // lane is read at click time, like the other handlers below, rather than
    // subscribed: it costs nothing across a hundred memoized cards.
    const laneRole = useBoardStore.getState().swimlanes
      .find((lane) => lane.id === task.swimlane_id)?.role ?? null;
    setDetailTaskId(task.id, {
      initialEdit: opensOnEditForm(displayState.kind, laneRole, !!task.archived_at),
    });
  };

  const handleContextMenu = (e: React.MouseEvent) => {
    if (isDragOverlay) return;
    // Compact cards normally have no menu, but archived compact cards
    // (DoneSwimlane preview list) get an archived-specific menu.
    if (compact && !task.archived_at) return;
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({ x: e.clientX, y: e.clientY });
  };

  const handleSendToBacklog = async () => {
    setContextMenu(null);
    setConfirmSendToBacklog(false);
    const taskTitle = task.title;
    await useBacklogStore.getState().demoteTask({ taskId: task.id });
    useToastStore.getState().addToast({
      title: t`Sent to backlog`,
      message: t`"${taskTitle}"`,
      variant: 'info',
    });
  };

  const handleMoveTo = async (targetSwimlaneId: string) => {
    const { swimlanes: currentSwimlanes, moveTask } = useBoardStore.getState();
    const targetName = currentSwimlanes.find((lane) => lane.id === targetSwimlaneId)?.name;
    // Read once, at the click: the move and a click on its toast both name the
    // project the card was on.
    const moveProjectId = useProjectStore.getState().currentProject?.id ?? null;
    const movedTaskId = task.id;
    const movedTaskTitle = task.title;
    const otherBoardMessage = movedToBoardMessage({
      taskTitle: movedTaskTitle,
      fromLaneId: task.swimlane_id,
      toLaneId: targetSwimlaneId,
      lanes: currentSwimlanes,
      boards: moveBoardsOf(useProjectStore.getState().boardsByProject, moveProjectId),
    });
    await moveTask({ taskId: movedTaskId, targetSwimlaneId }, false, moveProjectId);
    // If a confirmation dialog was triggered, moveTask returns early without
    // moving. Don't show a success toast in that case.
    if (useBoardStore.getState().pendingMoveConfirm) return;
    useToastStore.getState().addToast({
      title: t`Task moved`,
      // A lane that is gone by now reads "column" in its place, as one sentence.
      message: otherBoardMessage ?? (targetName === undefined
        ? t`"${movedTaskTitle}" is now in column.`
        : t`"${movedTaskTitle}" is now in ${targetName}.`),
      variant: 'success',
      onOpen: moveProjectId !== null ? () => openTaskFromNotification(moveProjectId, movedTaskId) : undefined,
    });
  };

  const handleArchive = async () => {
    const { swimlanes: currentSwimlanes, archiveTask } = useBoardStore.getState();
    const doneLane = columnsOnSameBoard(currentSwimlanes, task.swimlane_id).find((lane) => lane.role === 'done');
    if (!doneLane) return;
    const taskTitle = task.title;
    const taskId = task.id;
    archiveTask(taskId);
    await window.electronAPI.tasks.move({ taskId, targetSwimlaneId: doneLane.id }, useProjectStore.getState().currentProject?.id ?? null);
    useToastStore.getState().addToast({
      title: t`Task archived`,
      message: t`"${taskTitle}"`,
      variant: 'info',
    });
  };

  const handleContextDelete = async (dontAskAgain: boolean) => {
    if (dontAskAgain) useConfigStore.getState().updateConfig({ skipDeleteConfirm: true });
    const session = useSessionStore.getState()._sessionByTaskId.get(task.id);
    if (session) {
      await useSessionStore.getState().killSession(session.id);
    }
    await useBoardStore.getState().deleteTask(task.id);
    setConfirmDelete(false);
  };

  // The menu's workflow and lane facts, read when it opens rather than
  // subscribed: an ordinary card pays nothing, and an open menu is a moment, not
  // a view. The session row reads the display kind the card already holds.
  const menuWorkflow = contextMenu && task.workflow_id ? boardWorkflowNow(task) : null;
  const menuLaneRole = contextMenu
    ? useBoardStore.getState().swimlanes.find((lane) => lane.id === task.swimlane_id)?.role ?? null
    : null;
  const offersNewWorkflow = !!contextMenu && !task.workflow_id && !task.archived_at && menuLaneRole === 'todo';
  const menuSessionToggle = contextMenu ? sessionToggleRowFor(displayState.kind, menuLaneRole, task) : null;

  const openTaskWorkflow = (workflow: BoardWorkflow) => {
    useWorkflowsPageStore.getState().openWorkflow(workflow.homeProjectId, workflow.workflowId, task.id, currentWorkflowOrigin());
  };

  // The card's strip appears or clears as the update lands; a lost write says why.
  const handleToggleAutomations = () => {
    void toggleTaskAutomations(task, useProjectStore.getState().currentProject?.id ?? null);
  };

  // No window to close: the card's status bar shows the pause through the
  // store's optimistic write, and the resync picks up the task row main
  // rewrote (its session pointer). It runs however the toggle settles, because
  // a pause clears the pointer before it stops the agent, and the stop can
  // still fail. It targets the project the card was on at the click: a pause
  // can take seconds, and a user who switched boards meanwhile needs that
  // board's warm snapshot dropped, not the open board reloaded.
  const handleToggleSession = (direction: SessionToggleDirection) => {
    const projectId = useProjectStore.getState().currentProject?.id ?? null;
    void runSessionToggle({ taskId: task.id, direction, projectId }).finally(() => {
      if (projectId !== null) resyncBoardAfterMonitorWrite(projectId);
    });
  };

  const handleNewWorkflow = async () => {
    // The open board is the new workflow's home, read at the click.
    const projectId = useProjectStore.getState().currentProject?.id ?? null;
    if (!projectId) return;
    const origin = currentWorkflowOrigin();
    const created = await useWorkflowStore.getState().createWorkflow(projectId, task.id);
    if (created) useWorkflowsPageStore.getState().openWorkflow(projectId, created.id, null, origin);
  };

  const boardDensity = view.cardDensity;

  // The card's content as one element that changes only when its inputs do.
  // `React.memo` on this component cannot skip a drag: `useSortable` reads
  // dnd-kit's context, and a drag start changes it in several commits, each of
  // which re-renders every card on the board. Handing React the same element
  // lets it skip the content (title row, activity mark, labels, footer) in all
  // of them, so only this root re-renders.
  const cardContent = useMemo(() => {
    if (compact) return <TaskCardCompactBody task={task} view={view} />;
    return task.workflow_id
      // The drag overlay and the flying card are copies: their strip shows, and does nothing.
      ? <WorkflowTaskCardBody task={task} view={view} density={boardDensity} interactive={!isDragOverlay} />
      : <TaskCardBody task={task} view={view} density={boardDensity} />;
  }, [compact, task, view, boardDensity, isDragOverlay]);

  if (compact) {
    return (
      <>
        <div
          ref={setNodeRef}
          style={style}
          {...attributes}
          {...listeners}
          onClick={handleClick}
          onContextMenu={handleContextMenu}
          data-task-id={task.id}
          className={`bg-surface-raised/60 border border-edge/50 rounded-md px-2.5 py-1.5 cursor-grab active:cursor-grabbing select-none hover:border-edge-input transition-colors ${
            isDragOverlay ? 'shadow-xl' : ''
          }`}
        >
          {cardContent}
        </div>

        {contextMenu && task.archived_at && (
          <ArchivedTaskContextMenu
            position={contextMenu}
            task={task}
            swimlanes={columnsOnSameBoard(useBoardStore.getState().swimlanes, task.swimlane_id)}
            onOpen={() => setDetailTaskId(task.id)}
            onViewConversation={() => openCompletedTask(task.id, 'conversation')}
            onShowChanges={() => openCompletedTask(task.id, 'changes')}
            onRestoreTo={(targetSwimlaneId) => {
              useBoardStore.getState().unarchiveTask({ id: task.id, targetSwimlaneId });
            }}
            onDelete={() => {
              if (onDelete) onDelete(task.id);
            }}
            onClose={() => setContextMenu(null)}
          />
        )}
      </>
    );
  }

  return (
    <>
      <div
        ref={setNodeRef}
        style={style}
        {...attributes}
        {...listeners}
        onClick={handleClick}
        onContextMenu={handleContextMenu}
        data-task-id={task.id}
        className={`${taskCardFrameClass(view, boardDensity)} cursor-grab active:cursor-grabbing select-none transition-colors ${isDragOverlay ? 'shadow-xl' : ''}`}
      >
        {cardContent}
      </div>

      {contextMenu && (
        <TaskContextMenu
          position={contextMenu}
          task={task}
          swimlanes={useBoardStore.getState().swimlanes}
          boards={moveBoardsOf(useProjectStore.getState().boardsByProject, useProjectStore.getState().currentProject?.id)}
          navigationItem={menuWorkflow && (
            <OpenWorkflowMenuItem workflow={menuWorkflow} onOpen={() => openTaskWorkflow(menuWorkflow)} onClose={() => setContextMenu(null)} />
          )}
          onToggleAutomations={offersAutomationsSwitch(task, menuWorkflow !== null) ? handleToggleAutomations : undefined}
          sessionToggle={menuSessionToggle
            ? { ...menuSessionToggle, onToggle: () => handleToggleSession(menuSessionToggle.direction) }
            : undefined}
          moveRefusal={menuWorkflow ? (laneId) => refusedBoardMove(task, laneId, useBoardStore.getState().swimlanes) : undefined}
          sendAwayRefusal={sendAwayRefusal(menuWorkflow, task, taskStoppedNow(task, menuLaneRole))}
          onNewWorkflow={offersNewWorkflow ? handleNewWorkflow : undefined}
          onEdit={() => setDetailTaskId(task.id, { initialEdit: true })}
          onShowChanges={() => setShowChanges(true)}
          onMoveTo={handleMoveTo}
          onSendToBacklog={() => {
            setContextMenu(null);
            if (sendToBacklogAsksFirst(task, useConfigStore.getState().config.skipDeleteConfirm)) {
              setConfirmSendToBacklog(true);
            } else {
              handleSendToBacklog();
            }
          }}
          onArchive={handleArchive}
          onDelete={() => {
            setContextMenu(null);
            const skipConfirm = useConfigStore.getState().config.skipDeleteConfirm;
            if (skipConfirm) {
              handleContextDelete(false);
            } else {
              setConfirmDelete(true);
            }
          }}
          onClose={() => setContextMenu(null)}
        />
      )}

      {showChanges && (
        <TaskChangesDialog task={task} onClose={() => setShowChanges(false)} />
      )}

      {confirmSendToBacklog && (
        <SendToBacklogDialog
          title={task.title}
          onConfirm={(dontAskAgain) => {
            if (dontAskAgain) useConfigStore.getState().updateConfig({ skipDeleteConfirm: true });
            handleSendToBacklog();
          }}
          onCancel={() => setConfirmSendToBacklog(false)}
        />
      )}

      {confirmDelete && (
        <DeleteTaskDialog title={task.title} onConfirm={handleContextDelete} onCancel={() => setConfirmDelete(false)} />
      )}
    </>
  );
};

export const TaskCard = React.memo(TaskCardInner);
