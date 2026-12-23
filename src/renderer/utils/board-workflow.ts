import type { Swimlane, SwimlaneRole, Task, Workflow, WorkflowBoardTask, WorkflowState, WorkflowSummary } from '../../shared/types';
import { workflowMoveRefusalMessage } from '../../shared/workflows/workflow-lock';
import { WORKFLOW_REFUSAL_MESSAGES, WORKFLOW_REFUSALS } from '../../shared/workflows/workflow-refusals';
import { translateText } from '../i18n/translate';
import { waitingLabel } from '../../shared/workflows/workflow-waiting';

/**
 * A workflow task as its board card reads it: the workflow's name, color and
 * state for the strip, what the footer says it waits for, and the lock. Read
 * from the workflow summaries (this board's project, and each other project a
 * card's workflow lives in), never from the workflow's full detail, so a board
 * pays nothing per card beyond a lookup.
 *
 * Pure and free of the canvas library: the board imports it eagerly.
 */
export interface BoardWorkflow {
  workflowId: string;
  homeProjectId: string;
  title: string;
  colorSlot: number;
  state: WorkflowState;
  /** The tasks it waits for that are not done ("#413"). */
  waitingFor: readonly string[];
  /** It has a link, either way, so its strip can show the links. */
  hasLinks: boolean;
  /** Why its running workflow stalled on it, while that holds, for the card's flag. */
  stallReason: string | null;
}

const NOTHING: readonly string[] = [];

/** Where a card's workflow facts live: its summary, its own row in it, and the workflow's home. */
export interface BoardWorkflowSource {
  workflow: Workflow;
  facts: WorkflowBoardTask | null;
  homeProjectId: string;
}

export function boardWorkflowSource(
  summaries: readonly WorkflowSummary[],
  homeSummaries: Readonly<Record<string, WorkflowSummary[]>>,
  task: Pick<Task, 'id' | 'workflow_id' | 'workflow_project_id'>,
  boardProjectId: string | null,
): BoardWorkflowSource | null {
  if (!task.workflow_id) return null;
  const homeProjectId = task.workflow_project_id ?? boardProjectId;
  if (!homeProjectId) return null;
  const list = homeProjectId !== boardProjectId ? homeSummaries[homeProjectId] ?? [] : summaries;
  const summary = list.find((candidate) => candidate.workflow.id === task.workflow_id);
  // Not loaded yet, or finished (a finished workflow leaves every list): no strip.
  if (!summary) return null;
  return { workflow: summary.workflow, facts: summary.boardTasks[task.id] ?? null, homeProjectId };
}

export function toBoardWorkflow(source: BoardWorkflowSource): BoardWorkflow {
  return {
    workflowId: source.workflow.id,
    homeProjectId: source.homeProjectId,
    title: source.workflow.title,
    colorSlot: source.workflow.color_slot,
    state: source.workflow.state,
    waitingFor: source.facts?.waitingFor ?? NOTHING,
    hasLinks: source.facts?.hasLinks ?? false,
    stallReason: source.facts?.stallReason ?? null,
  };
}

/** A card's workflow, read at the moment of a click or a drop rather than subscribed. */
export function boardWorkflowOf(
  summaries: readonly WorkflowSummary[],
  homeSummaries: Readonly<Record<string, WorkflowSummary[]>>,
  task: Pick<Task, 'id' | 'workflow_id' | 'workflow_project_id'>,
  boardProjectId: string | null,
): BoardWorkflow | null {
  const source = boardWorkflowSource(summaries, homeSummaries, task, boardProjectId);
  return source ? toBoardWorkflow(source) : null;
}

/**
 * Only its workflow moves this card: the workflow runs, and the card
 * is in motion. A stopped card is the person's (`stopped`, read by
 * `taskStoppedNow`), and so is a card in Done, which a person may reopen (the
 * workflow pauses around it). A drag of a locked card stays in its own column,
 * to reorder it there (`useBoardDragDrop`), and reaches no other.
 */
export function isLockedOnBoard(workflow: BoardWorkflow, stopped: boolean, columnRole: SwimlaneRole | null | undefined): boolean {
  return workflow.state === 'running' && !stopped && columnRole !== 'done';
}

/** Why a person may not move this card to that column, in main's own words; null allows it. */
export function boardMoveRefusal(
  workflow: BoardWorkflow | null,
  task: Pick<Task, 'display_id' | 'swimlane_id'>,
  target: Pick<Swimlane, 'id' | 'role'> | null | undefined,
  stopped: boolean,
  fromRole: SwimlaneRole | null | undefined,
): string | null {
  if (!workflow || !target) return null;
  const refusal = workflowMoveRefusalMessage({
    displayId: task.display_id,
    workflowTitle: workflow.title,
    workflowState: workflow.state,
    origin: 'renderer',
    fromSwimlaneId: task.swimlane_id,
    fromRole: fromRole ?? null,
    toSwimlaneId: target.id,
    toRole: target.role ?? null,
    moverIsTaskAgent: false,
    taskStopped: stopped,
  });
  return refusal === null ? null : translateText(refusal);
}

/**
 * Is this error text one of the lock's refusals for this task (rather than some
 * other failure)? Main writes the error, in English, so this compares against
 * `WORKFLOW_REFUSALS`, never the translated set.
 */
export function isWorkflowLockMessage(message: string, task: Pick<Task, 'display_id'>, workflow: BoardWorkflow | null): boolean {
  if (!workflow) return false;
  const label = `#${task.display_id}`;
  return message === WORKFLOW_REFUSALS.pauseToMove
    || message === WORKFLOW_REFUSALS.locked(label, workflow.title)
    || message === WORKFLOW_REFUSALS.toDoNeedsRemove(label, workflow.title)
    || message === WORKFLOW_REFUSALS.pausedForAgents(label, workflow.title);
}

/** Stands in for a title while a refusal's own words are read. No title holds it. */
const TITLE_SLOT = '\u0000';

/**
 * A refusal main threw at a person's own move or Send to Backlog, in the
 * session's language, or null for any other error text. It reads the workflow's
 * title out of the sentence, so a window that holds no board can show it too.
 */
export function translatedWorkflowRefusal(message: string, displayId: number): string | null {
  if (message === WORKFLOW_REFUSALS.pauseToMove) return translateText(WORKFLOW_REFUSAL_MESSAGES.pauseToMove);
  const label = `#${displayId}`;
  const [beforeTitle, afterTitle] = WORKFLOW_REFUSALS.removeFirst(label, TITLE_SLOT).split(TITLE_SLOT);
  if (!message.startsWith(beforeTitle) || !message.endsWith(afterTitle)) return null;
  const workflowTitle = message.slice(beforeTitle.length, message.length - afterTitle.length);
  return translateText(WORKFLOW_REFUSAL_MESSAGES.removeFirst(label, workflowTitle));
}

/**
 * Why Backlog and Archive are not offered: each takes the task out of its
 * workflow, which only Remove does. While the workflow runs a card in motion is
 * locked outright; otherwise it says how.
 */
export function sendAwayRefusal(workflow: BoardWorkflow | null, task: Pick<Task, 'display_id'>, stopped: boolean): string | null {
  if (!workflow) return null;
  const label = `#${task.display_id}`;
  return workflow.state === 'running' && !stopped
    ? translateText(WORKFLOW_REFUSAL_MESSAGES.locked(label, workflow.title))
    : translateText(WORKFLOW_REFUSAL_MESSAGES.removeFirst(label, workflow.title));
}

/**
 * What a workflow task's footer says while it sits in To Do with no session.
 */
export function boardWaiting(workflow: BoardWorkflow | null): { label: string; paused: boolean } | null {
  if (!workflow || workflow.state === 'draft' || workflow.state === 'done') return null;
  const waiting = waitingLabel(workflow.waitingFor, workflow.state === 'paused');
  return { label: translateText(waiting.label), paused: waiting.paused };
}
