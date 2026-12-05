import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/runtime-macro';
import type { Swimlane, SwimlaneRole, Task } from '../../shared/types';
import { isStoppedOnBoard } from '../../shared/workflow-lock';
import { useProjectStore } from '../stores/project-store';
import { useSessionStore } from '../stores/session-store';
import { useToastStore } from '../stores/toast-store';
import { useWorkflowStore } from '../stores/workflow-store';
import { boardMoveRefusal, boardWorkflowOf, type BoardWorkflow } from './board-workflow';

/**
 * A board move a workflow's lock refuses, caught before the card moves: the
 * drop and the card menu ask here first, with the same predicate main asks,
 * so a refused card never slides into a column and back. Main still refuses
 * on its own, for every other path.
 */

/** The workflow a board card is in, read at the moment of a click or a drop. */
export function boardWorkflowNow(task: Pick<Task, 'id' | 'workflow_id' | 'workflow_project_id'>): BoardWorkflow | null {
  if (!task.workflow_id) return null;
  const { summaries, homeSummaries } = useWorkflowStore.getState();
  return boardWorkflowOf(summaries, homeSummaries, task, useProjectStore.getState().currentProject?.id ?? null);
}

/**
 * Has this card stopped, read at the moment of a drag or a click rather than
 * subscribed. The column's role is the caller's, since a Workflows view card
 * can be on another board.
 */
export function taskStoppedNow(task: Pick<Task, 'id'>, columnRole: SwimlaneRole | null | undefined): boolean {
  const { _sessionByTaskId, sessionActivity, spawnProgress } = useSessionStore.getState();
  const session = _sessionByTaskId.get(task.id);
  return isStoppedOnBoard({
    columnRole,
    sessionStatus: session?.status ?? null,
    activity: session ? sessionActivity[session.id] : undefined,
    starting: task.id in spawnProgress,
  });
}

/** Why the lock refuses this move; null allows it (or the task is in no workflow). */
export function refusedBoardMove(
  task: Pick<Task, 'id' | 'display_id' | 'swimlane_id' | 'workflow_id' | 'workflow_project_id'>,
  targetSwimlaneId: string,
  swimlanes: readonly Pick<Swimlane, 'id' | 'role'>[],
): string | null {
  if (!task.workflow_id || task.swimlane_id === targetSwimlaneId) return null;
  const fromRole = swimlanes.find((lane) => lane.id === task.swimlane_id)?.role;
  const stopped = taskStoppedNow(task, fromRole);
  return boardMoveRefusal(boardWorkflowNow(task), task, swimlanes.find((lane) => lane.id === targetSwimlaneId), stopped, fromRole);
}

/**
 * A restore of a Done card (a drop or a menu Restore), asked before it
 * moves: a restore is a move out of Done. The card's own lane is not on the
 * board, so the role is Done by definition.
 */
export function refusedRestore(
  task: Pick<Task, 'id' | 'display_id' | 'swimlane_id' | 'workflow_id' | 'workflow_project_id'>,
  target: Pick<Swimlane, 'id' | 'role'> | null | undefined,
): string | null {
  if (!task.workflow_id) return null;
  return boardMoveRefusal(boardWorkflowNow(task), task, target, false, 'done');
}

/** The toast's card opens the workflow on its Workflows tab, on this task when one is named. */
export function openWorkflowFromToast(
  homeProjectId: string,
  workflowId: string,
  taskId: string | undefined,
  openWorkflowsView: () => void,
): void {
  openWorkflowsView();
  useWorkflowStore.getState().openWorkflow(homeProjectId, workflowId, taskId);
}

/**
 * Say why, and show it: the refusal as a toast whose card opens the workflow
 * on this task, and the links overlay on the card, so what it waits on or
 * holds up is on screen without leaving the board. `openWorkflowsView` is the
 * caller's (the board store owns the view switch). A person's move is only
 * ever refused while the workflow runs, so the title says it runs.
 */
export function showWorkflowRefusal(
  task: Pick<Task, 'id' | 'workflow_id' | 'workflow_project_id'>,
  refusal: string,
  openWorkflowsView: () => void,
): void {
  const workflow = boardWorkflowNow(task);
  useToastStore.getState().addToast({
    title: i18n._(msg`Workflow running`),
    message: refusal,
    variant: 'info',
    onOpen: workflow
      ? () => openWorkflowFromToast(workflow.homeProjectId, workflow.workflowId, task.id, openWorkflowsView)
      : undefined,
  });
  if (workflow) void useWorkflowStore.getState().showLinks(task.id, workflow.homeProjectId, workflow.workflowId);
}

/**
 * Ask the lock about a restore and, when it refuses, show why. True when it
 * refused, so the caller stops before anything moves.
 */
export function refuseRestoreIfLocked(
  task: Parameters<typeof refusedRestore>[0],
  target: Parameters<typeof refusedRestore>[1],
  openWorkflowsView: () => void,
): boolean {
  const refusal = refusedRestore(task, target);
  if (!refusal) return false;
  showWorkflowRefusal(task, refusal, openWorkflowsView);
  return true;
}
