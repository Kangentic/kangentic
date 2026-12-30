import React, { useEffect, useState } from 'react';
import { Trans, useLingui } from '@lingui/react/macro';
import { ExternalLink } from 'lucide-react';
import type { Task, TaskDetailBundle, WorkflowViewTask } from '../../../shared/types';
import { useBoardStore } from '../../stores/board-store';
import { useProjectStore } from '../../stores/project-store';
import { useSessionStore } from '../../stores/session-store';
import { useToastStore } from '../../stores/toast-store';
import { useWorkflowStore } from '../../stores/workflow-store';
import { requestWorkflowsDetail } from './useWorkflowsDetailOwnership';
import { describeIpcError, asSentence, ipcErrorWasReported } from '../../lib/ipc-error';
import { boardMoveRefusal, boardWorkflowOf, sendAwayRefusal } from '../../utils/board-workflow';
import { taskStoppedNow } from '../../utils/workflow-refusal';
import { findBoardTask } from '../../utils/board-task-index';
import { useTaskDisplayKind } from '../../utils/task-progress';
import { runSessionToggle, sessionToggleRowFor } from '../../utils/session-toggle';
import { offersAutomationsSwitch, toggleTaskAutomations } from '../../utils/task-automations';
import { openTaskFromNotification } from '../../utils/open-task-from-notification';
import { moveBoardsOf, movedToBoardMessage } from '../../utils/move-targets';
import { TaskContextMenu } from '../board/TaskContextMenu';
import { resyncBoardAfterMonitorWrite } from '../monitor/resync-board-after-monitor-write';

/**
 * A canvas card's right-click menu (#732 board 1d): the board's own
 * `TaskContextMenu`, so a task has one menu wherever it is right-clicked, with
 * Open on board in its `navigationItem` slot (the Agent Monitor's item, icon and
 * words). Nothing for a card's links: the canvas draws every link.
 *
 * Rendered by the view, outside React Flow. A task on this board acts through
 * the board store, as its board card does. A task on another board reads that
 * board's columns and acts on that project by id, as the Agent Monitor's menu
 * does, so Move to lists the columns the task can actually go to.
 */

interface WorkflowCardMenuProps {
  viewTask: WorkflowViewTask & { task: Task };
  position: { x: number; y: number };
  onClose: () => void;
  /** Close the page and open the task on its board. Absent in a detached page, which has no board. */
  onOpenOnBoard?: (viewTask: WorkflowViewTask) => void;
  onDelete: (task: Task, projectId: string) => void;
}

export function WorkflowCardMenu({ viewTask, position, onClose, onOpenOnBoard, onDelete }: WorkflowCardMenuProps) {
  const { t } = useLingui();
  const currentProjectId = useProjectStore((state) => state.currentProject?.id ?? null);
  const onThisBoard = viewTask.projectId === currentProjectId;
  const taskId = viewTask.task.id;
  const liveTask = useBoardStore((state) => (onThisBoard ? findBoardTask(state.tasks, taskId) : undefined));
  const boardSwimlanes = useBoardStore((state) => state.swimlanes);
  const openProjectBoards = useProjectStore((state) => moveBoardsOf(state.boardsByProject, state.currentProject?.id));
  // Subscribed, not read once: a push while the menu is open (the workflow
  // pausing) changes which rows are locked, and the menu must say so.
  const entries = useWorkflowStore((state) => state.entries);
  const [elsewhere, setElsewhere] = useState<Pick<TaskDetailBundle, 'task' | 'swimlanes' | 'boards'> | null>(null);
  const displayKind = useTaskDisplayKind(taskId);

  useEffect(() => {
    if (onThisBoard) return undefined;
    let cancelled = false;
    void window.electronAPI.monitor.getTaskDetail(viewTask.projectId, taskId)
      .then((bundle) => { if (!cancelled && bundle) setElsewhere({ task: bundle.task, swimlanes: bundle.swimlanes, boards: bundle.boards }); })
      .catch(() => {
        // report-ok: main's IPC wrap reports a handler's rejection. The menu does not open,
        // and Open on board still works from the inspector.
      });
    return () => { cancelled = true; };
  }, [onThisBoard, viewTask.projectId, taskId]);

  const task = onThisBoard ? liveTask ?? viewTask.task : elsewhere?.task ?? null;
  const swimlanes = onThisBoard ? boardSwimlanes : elsewhere?.swimlanes ?? null;
  const boards = onThisBoard ? openProjectBoards : elsewhere?.boards ?? [];
  if (!task || !swimlanes) return null;

  // The page lists every project's workflows, so the task's workflow is read
  // from that list by its home, whichever board is open.
  const homeOfTask = task.workflow_project_id ?? viewTask.projectId;
  const homeList = entries.filter((entry) => entry.homeProjectId === homeOfTask).map((entry) => entry.summary);
  const workflow = boardWorkflowOf(homeList, {}, task, homeOfTask);
  // A click on a toast about the task opens it, on the task's own board.
  const openTask = () => openTaskFromNotification(viewTask.projectId, taskId);
  const taskTitle = task.title;
  const reportMoved = (targetName: string, otherBoardMessage: string | null) => {
    useToastStore.getState().addToast({
      title: t`Task moved`,
      message: otherBoardMessage ?? t`"${taskTitle}" is now in ${targetName}.`,
      variant: 'success',
      onOpen: openTask,
    });
  };
  const reportMoveFailure = (error: unknown) => {
    const reason = asSentence(describeIpcError(error));
    useToastStore.getState().addToast({
      title: t`Couldn't move task`,
      message: t`"${taskTitle}": ${reason}`,
      reported: ipcErrorWasReported(error),
      variant: 'warning',
      onOpen: openTask,
    });
  };

  const moveTo = (targetSwimlaneId: string) => {
    // A column's own name is data; the stand-in is for a column that has left the list.
    const targetName = swimlanes.find((lane) => lane.id === targetSwimlaneId)?.name ?? t({ message: 'column', context: 'stand-in for a column name' });
    const otherBoardMessage = movedToBoardMessage({ taskTitle, fromLaneId: task.swimlane_id, toLaneId: targetSwimlaneId, lanes: swimlanes, boards });
    if (onThisBoard) {
      void useBoardStore.getState().moveTask({ taskId, targetSwimlaneId }, false, currentProjectId).then((result) => {
        if (result.ok && !useBoardStore.getState().pendingMoveConfirm) reportMoved(targetName, otherBoardMessage);
      });
      return;
    }
    void window.electronAPI.tasks.move({ taskId, targetSwimlaneId }, viewTask.projectId)
      .then(() => reportMoved(targetName, otherBoardMessage))
      // report-ok: main's IPC wrap reports a handler's rejection, and the toast shows
      // main's reason.
      .catch(reportMoveFailure)
      // Main sends no push for a move from this window, and a warm switch reads
      // that project's snapshot, so bring its board up to date as the Agent
      // Monitor's menu does. It runs however the move settles, because a move
      // can commit and then fail.
      .finally(() => resyncBoardAfterMonitorWrite(viewTask.projectId));
  };

  // The task's window opens over the canvas, in the page's own layer.
  const openHere = (initialEdit: boolean) => {
    requestWorkflowsDetail(viewTask.projectId, taskId, { initialEdit });
  };

  // A workflow task gets the row too, as its task detail does. "Pause session"
  // stays the whole label, so it never reads as pausing the workflow.
  const laneRole = swimlanes.find((lane) => lane.id === task.swimlane_id)?.role ?? null;
  const sessionToggleRow = sessionToggleRowFor(displayKind, laneRole, task);
  const stopped = taskStoppedNow(task, laneRole);
  const displayId = task.display_id;

  return (
    <TaskContextMenu
      testId="workflow-card-menu"
      position={position}
      task={task}
      swimlanes={swimlanes}
      boards={boards}
      navigationItem={onOpenOnBoard && (
        <button
          type="button"
          onClick={() => { onOpenOnBoard(viewTask); onClose(); }}
          className="w-full px-3 py-1.5 text-sm text-fg-secondary text-left hover:bg-surface-hover/40 flex items-center gap-2 cursor-pointer"
          data-testid="workflow-card-menu-open-on-board"
        >
          <ExternalLink size={14} className="text-fg-faint" />
          <Trans>Open on board</Trans>
        </button>
      )}
      sessionToggle={sessionToggleRow ? {
        ...sessionToggleRow,
        onToggle: () => {
          // Main rewrites the task's session pointer, so bring the task's own
          // board up to date, as the Agent Monitor's menu does. It runs however
          // the toggle settles, because a pause clears the pointer before it
          // stops the agent, and the stop can still fail. Decided when the call
          // lands, not at the click: the user may have switched boards
          // meanwhile, and then the board to reload is the open one and the
          // snapshot to drop is the task's.
          void runSessionToggle({
            taskId,
            direction: sessionToggleRow.direction,
            projectId: viewTask.projectId,
          }).finally(() => resyncBoardAfterMonitorWrite(viewTask.projectId));
        },
      } : undefined}
      onToggleAutomations={offersAutomationsSwitch(task, workflow !== null) ? () => { void toggleTaskAutomations(task, viewTask.projectId); } : undefined}
      moveRefusal={(laneId) => boardMoveRefusal(workflow, task, swimlanes.find((lane) => lane.id === laneId), stopped, laneRole)}
      // Every card here is in a started workflow, so Backlog and Archive are refused.
      sendAwayRefusal={sendAwayRefusal(workflow, task, stopped) ?? t`Remove #${displayId} from its workflow first.`}
      onEdit={() => openHere(true)}
      onShowChanges={() => {
        // Keyed by task id, so safe for a task on any board.
        useSessionStore.getState().toggleChangesOpen(taskId);
        openHere(false);
      }}
      onMoveTo={moveTo}
      onSendToBacklog={() => undefined}
      onArchive={() => undefined}
      onDelete={() => onDelete(task, viewTask.projectId)}
      onClose={onClose}
    />
  );
}
