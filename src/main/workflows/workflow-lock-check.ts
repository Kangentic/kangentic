import type { Swimlane, Task } from '../../shared/types';
import { getProjectDb } from '../db/database';
import { SwimlaneRepository } from '../db/repositories/swimlane-repository';
import { TaskRepository } from '../db/repositories/task-repository';
import { hasMoveFollowUp, hasPendingMessageDelivery, hasTurnEndGroup } from '../automations/turn-end/turn-end-passes';
import { isTurnSettled } from '../pty/turn-settled';
import { getInFlightSpawnProgress } from '../transition-engine/spawn-progress';
import type { IpcContext } from '../ipc/ipc-context';
import { workflowMoveRefusal, type WorkflowMoveOrigin } from '../../shared/workflows/workflow-lock';
import { isMoveByAPerson } from '../../shared/board/task-move-origin';
import { WORKFLOW_REFUSALS } from '../../shared/workflows/workflow-refusals';
import { boardMoveWaitRefusal } from './workflow-board-remap';
import { workflowOfTask } from './workflow-home';
import { workflowEngineReporter } from './workflow-report';

/** The role of the column a task is in, for the lock: an archived task is in Done, whichever lane its row still names. */
function roleOfTaskPlace(task: Pick<Task, 'archived_at'>, laneRole: Swimlane['role'] | undefined): Swimlane['role'] | null {
  return task.archived_at ? 'done' : laneRole ?? null;
}

/**
 * Gather what `workflowMoveRefusal` needs for one move, from the databases and
 * config, and ask it. Null allows the move; a string is the refusal to show.
 *
 * Cheap for an ordinary task (one field read), so every move path can call it
 * before it does anything else.
 */
export function checkWorkflowMove(
  context: IpcContext,
  args: {
    projectId: string;
    task: Task;
    toSwimlaneId: string;
    origin: WorkflowMoveOrigin;
    moverIsTaskAgent: boolean;
  },
): string | null {
  const { task } = args;
  // Falsy rather than `=== null`: a row assembled without the column carries
  // `undefined`, and that is an ordinary task too.
  if (!task.workflow_id) return null;
  let workflowTitle: string;
  let workflowState;
  try {
    const workflow = workflowOfTask(task, args.projectId);
    // A workflow that is gone, or whose home project is, leaves an ordinary task behind.
    if (!workflow) return null;
    workflowTitle = workflow.title;
    workflowState = workflow.state;
  } catch (error) {
    // Fails open on purpose. A home database that cannot be read cannot run
    // the workflow either, so nothing moves the task on, and refusing every
    // hand move would leave it stuck where it is. Logged, so the allow is
    // never silent. Reported, since the lock then protects none of the workflow's tasks:
    // any hand or agent move goes through.
    workflowEngineReporter.report(error, { tags: { stage: 'lock_read' } });
    console.warn(`[WORKFLOW-LOCK] Could not read workflow ${task.workflow_id} for task ${task.id.slice(0, 8)}, so the move is allowed:`, error);
    return null;
  }
  const swimlanes = new SwimlaneRepository(getProjectDb(args.projectId)).listAll();
  const toLane = swimlanes.find((lane) => lane.id === args.toSwimlaneId) ?? null;
  const fromLane = swimlanes.find((lane) => lane.id === task.swimlane_id) ?? null;
  const byHand = isMoveByAPerson(args.origin);
  const taskStopped = byHand && workflowState === 'running' && fromLane !== null
    && isWorkflowTaskStopped(context, task, fromLane);
  return workflowMoveRefusal({
    displayId: task.display_id,
    workflowTitle,
    workflowState,
    origin: args.origin,
    fromSwimlaneId: task.swimlane_id,
    fromRole: roleOfTaskPlace(task, fromLane?.role),
    toSwimlaneId: args.toSwimlaneId,
    toRole: toLane?.role ?? null,
    moverIsTaskAgent: args.moverIsTaskAgent,
    taskStopped,
    // A finished workflow holds its cards for nobody, so its waits refuse nothing.
  }) ?? (workflowState === 'done' ? null : boardMoveWaitRefusal(task, swimlanes, args.toSwimlaneId));
}

/**
 * Is this a person reopening a done workflow task: a hand move out of Done into
 * a working column? Its workflow pauses around it first (`pauseForReopen`). A
 * move into To Do is no reopen: a running workflow refuses it, and a paused one
 * lets it through as a send-back. False when the board cannot be read.
 */
export function isReopenMove(projectId: string, task: Task, toSwimlaneId: string, origin: WorkflowMoveOrigin): boolean {
  if (!task.workflow_id || !isMoveByAPerson(origin)) return false;
  try {
    const lanes = new SwimlaneRepository(getProjectDb(projectId));
    const inDone = roleOfTaskPlace(task, lanes.getById(task.swimlane_id)?.role) === 'done';
    const toRole = lanes.getById(toSwimlaneId)?.role;
    return inDone && toRole !== undefined && toRole !== 'done' && toRole !== 'todo';
  } catch {
    // report-ok: the move reads the board again under its lock and reports there. No pause
    // here leaves the workflow running, which the lock already allowed for this move.
    return false;
  }
}

/**
 * The lock for an agent's move (`kangentic_move_task`), asked by its handler
 * before it fires the move. Only a person takes a stopped card, so this needs
 * no IPC context: only the task, its workflow and the destination.
 */
export function checkWorkflowMoveForAgent(
  projectId: string,
  task: Task,
  toSwimlaneId: string,
  moverIsTaskAgent: boolean,
): string | null {
  if (!task.workflow_id) return null;
  try {
    const workflow = workflowOfTask(task, projectId);
    if (!workflow) return null;
    const lanes = new SwimlaneRepository(getProjectDb(projectId));
    const toLane = lanes.getById(toSwimlaneId);
    return workflowMoveRefusal({
      displayId: task.display_id,
      workflowTitle: workflow.title,
      workflowState: workflow.state,
      origin: 'agent',
      fromSwimlaneId: task.swimlane_id,
      fromRole: roleOfTaskPlace(task, lanes.getById(task.swimlane_id)?.role),
      toSwimlaneId,
      toRole: toLane?.role ?? null,
      moverIsTaskAgent,
      taskStopped: false,
    }) ?? (workflow.state === 'done' ? null : boardMoveWaitRefusal(task, lanes.listAll(), toSwimlaneId));
  } catch {
    // report-ok: fails open on purpose. The move path asks again inside the task lock
    // (checkWorkflowMove), with the same rule, and refuses there or reports its own
    // failed read. The cost is that an agent hears "Moving" for a move that is then
    // refused, and the refusal is only logged; that needs the databases to fail between
    // the two reads.
    return null;
  }
}

/** The title of the workflow a task is in, for a refusal that names it; "its workflow" if unreadable. */
export function workflowTitleOf(task: Pick<Task, 'workflow_id' | 'workflow_project_id'>, projectId: string): string {
  if (!task.workflow_id) return 'its workflow';
  try {
    return workflowOfTask(task, projectId)?.title ?? 'its workflow';
  } catch (error) {
    // The refusal then names "its workflow" in place of the title, so the user cannot
    // tell which workflow to remove the task from.
    workflowEngineReporter.report(error, { tags: { stage: 'lock_title_read' } });
    return 'its workflow';
  }
}

/**
 * Why this task's automations may not be paused, or null when they may. A
 * running or paused workflow's task cannot pause them (owner's decision,
 * 2026-11-05): one switch on one card could quietly stop a workflow that was
 * built to be left alone, with its tab still reading Running. To stop work,
 * pause the workflow. Resuming is never refused, so a card left held has a way
 * back. A workflow that has finished or is gone leaves an ordinary task.
 *
 * Fails closed, unlike the lock: refusing costs one switch, and a wrong yes
 * stops a running workflow with nothing on screen to say why.
 */
export function taskHoldRefusal(task: Pick<Task, 'display_id' | 'workflow_id' | 'workflow_project_id'>, projectId: string): string | null {
  if (!task.workflow_id) return null;
  const label = `#${task.display_id}`;
  try {
    const workflow = workflowOfTask(task, projectId);
    if (workflow?.state !== 'running' && workflow?.state !== 'paused') return null;
    return WORKFLOW_REFUSALS.noTaskHold(label, workflow.title);
  } catch (error) {
    // Fails closed: a task whose workflow finished or is gone is then refused the switch
    // too, with a refusal that names no workflow.
    workflowEngineReporter.report(error, { tags: { stage: 'hold_refusal_read' } });
    return WORKFLOW_REFUSALS.noTaskHold(label, 'its workflow');
  }
}

/**
 * The task row for the lock's pre-check, the one `handleTaskMove` asks before
 * it aborts anything. Null on any read failure: the pre-check only spares
 * in-flight work from a move that will be refused, and the check inside the
 * task lock is the one that enforces.
 */
export function readTaskForWorkflowPrecheck(projectId: string, taskId: string): Task | null {
  try {
    return new TaskRepository(getProjectDb(projectId)).getById(taskId) ?? null;
  } catch {
    // report-ok: the pre-check only spares in-flight work from a move that will be refused,
    // and handleTaskMove reads the task and asks again inside the task lock.
    return null;
  }
}

/**
 * Has this running workflow task stopped, so a person may move it? Main's whole
 * answer, asked again under the task lock on every hand move, and read by the
 * phone. In motion, locked; stopped, the owner's (owner's decision, 2026-11-05).
 *
 * In motion: the agent is working, a turn background work holds included; it sits
 * at a permission prompt, a question or a plan approval; a turn-end pass is
 * acting on its reply; a message is on its way to it; or it is starting or
 * queued for a slot. Anything else is stopped, a task with no agent included,
 * and so is an agent that ended on `Needs owner:`, which ends its turn.
 *
 * To Do is not stopped: no agent runs there, but only the engine starts a card
 * from it, once its blockers are done. Nor is Done: a card leaves Done by the
 * lock's reopen rule, which pauses the workflow first (`pauseForReopen`).
 */
export function isWorkflowTaskStopped(context: IpcContext, task: Task, column: Swimlane): boolean {
  if (column.role === 'todo' || column.role === 'done') return false;
  const { sessionManager } = context;
  if (hasTurnEndGroup(task.id) || hasMoveFollowUp(task.id) || hasPendingMessageDelivery(task.id)) return false;
  if (context.terminalSubmitScheduler.hasPending(task.id)) return false;
  if (task.id in getInFlightSpawnProgress()) return false;
  const session = sessionManager.findLiveSessionByTaskId(task.id);
  // No live session of its own, though one may be starting.
  if (!session) return !sessionManager.hasLiveOrStartingSession(task.id);
  if (session.status === 'queued') return false;
  return isTurnSettled(sessionManager, session.id) && sessionManager.automatedKeysBlocker(session.id) === null;
}
