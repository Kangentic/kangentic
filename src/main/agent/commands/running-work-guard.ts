import type { Swimlane, Task } from '../../../shared/types';
import type { ApprovalTask, OwnerApproval } from '../../running-work-approval/owner-approval';
import type { CommandContext, TaskRunningWork } from './types';

/**
 * Keeps an agent from ending another task's running work.
 *
 * An agent folded four filed tasks into its own commit, then deleted them. One
 * had a live agent and its own branch, and both went. The handlers asked nothing
 * but whether the task existed.
 *
 * No parameter overrides it, because an agent could set one on its own. A delete
 * and a move to Done are refused outright, and the user's own delete or drag is
 * the confirmation: those reach `deleteTaskWithCleanup` and `handleTaskMove`
 * directly and never come through here.
 *
 * A move to To Do may go ahead once the owner says yes in the conversation the
 * call came from, which Kangentic reads there itself
 * (`approveRunningWork`, `src/main/running-work-approval/`, #1431). A caller
 * that may not ask gets the refusal.
 *
 * This stops a confused agent's tool call. An agent with a shell can still run
 * git.
 */

/** What a call would do to the task. */
export type RunningWorkTeardown =
  | { kind: 'delete' }
  | { kind: 'todo'; columnName: string }
  | { kind: 'done'; columnName: string };

/**
 * The teardown a move into this column runs, or null for a column that keeps
 * the task's work. By role, as `handleTaskMove` decides it, so a renamed To Do
 * counts. Done keeps the branch and the conversation but ends the agent and
 * deletes the worktree. One board's To Do to another's resets nothing
 * (`moveEndsAgent`), so it is no teardown.
 */
export function teardownOfColumn(
  column: Swimlane,
  fromColumn: Pick<Swimlane, 'role'> | null | undefined,
): RunningWorkTeardown | null {
  if (column.role === 'todo' && fromColumn?.role === 'todo') return null;
  if (column.role === 'todo') return { kind: 'todo', columnName: column.name };
  if (column.role === 'done') return { kind: 'done', columnName: column.name };
  return null;
}

/**
 * Whether this call needs the guard's read: an agent acting on a task that is
 * not its own. Synchronous, so a call that does not need it stays synchronous.
 */
export function needsRunningWorkCheck(context: CommandContext, task: Task): boolean {
  return context.callerKind === 'agent' && context.callerTaskId !== task.id;
}

export function counted(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

export function listOf(items: string[]): string {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** What the teardown would take away, for the refusal to name. Empty when nothing. */
function workAtRisk(work: TaskRunningWork, teardown: RunningWorkTeardown): string[] {
  const items: string[] = [];
  if (work.liveAgent) items.push('a live agent');
  if (!work.worktree) return items;
  if (!work.worktree.readable) {
    // Fails closed: what cannot be read might be anything, and a delete is final.
    items.push('a worktree that could not be read');
    return items;
  }
  const { branch, baseBranch, commitsNotOnBase, uncommittedFiles } = work.worktree;
  // Done keeps the branch, so its commits survive the move, counted or not.
  if (teardown.kind !== 'done') {
    if (commitsNotOnBase === null) {
      items.push('a worktree that could not be read');
    } else if (commitsNotOnBase > 0) {
      items.push(`${counted(commitsNotOnBase, 'commit')} ${branch ? `on ${branch}` : 'in its worktree'} not on ${baseBranch}`);
    }
  }
  if (uncommittedFiles > 0) items.push(counted(uncommittedFiles, 'uncommitted file'));
  return items;
}

/** The refusal an agent reads, for the items the teardown would take or that could not be read. */
function refusalFor(task: Task, items: string[], teardown: RunningWorkTeardown): string {
  const act = teardown.kind === 'delete'
    ? { doing: 'Deleting it', action: 'delete it' }
    : { doing: `Moving it to ${teardown.columnName}`, action: `move it to ${teardown.columnName}` };
  return `Refused: #${task.display_id} "${task.title}" has running work: ${listOf(items)}. `
    + `${act.doing} would end that work, so nothing was changed. `
    + `Ask the user what to do. Only they can ${act.action}, from the board. Do not retry this or work around it.`;
}

/** The refusal an agent reads, or null when the task holds nothing the teardown would take. */
export function runningWorkRefusal(task: Task, work: TaskRunningWork, teardown: RunningWorkTeardown): string | null {
  const items = workAtRisk(work, teardown);
  return items.length === 0 ? null : refusalFor(task, items, teardown);
}

/** The refusal for this call, or null to go ahead. */
export async function refuseRunningWork(
  context: CommandContext,
  task: Task,
  teardown: RunningWorkTeardown,
  // The task's board, when it is not the call's own.
  projectId: string = context.projectId,
): Promise<string | null> {
  let work: TaskRunningWork;
  try {
    // A context built without the read fails here too, so a missing callback
    // refuses rather than turning the guard off unnoticed.
    if (!context.readTaskRunningWork) throw new Error('This context cannot read a task\'s running work.');
    work = await context.readTaskRunningWork(task, projectId);
  } catch (error) {
    console.warn(`[RUNNING-WORK] Could not read task ${task.id.slice(0, 8)}, so it counts as running:`, error);
    // Names the failed read itself: this task may hold no worktree at all.
    return refusalFor(task, ['its running work, which could not be read'], teardown);
  }
  return runningWorkRefusal(task, work, teardown);
}

/**
 * `refuseRunningWork` for a call whose reset to To Do the owner can approve.
 * Any other teardown keeps the refusal.
 */
export async function approveRunningWork(
  context: CommandContext,
  task: Task,
  teardown: RunningWorkTeardown,
  projectId: string = context.projectId,
): Promise<string | null> {
  const refusal = await refuseRunningWork(context, task, teardown, projectId);
  if (refusal === null || teardown.kind !== 'todo') return refusal;
  return refuseUnapprovedReset(context, [{ taskId: task.id, displayId: task.display_id, projectId }], refusal);
}

/**
 * What an agent's call that resets these tasks to To Do gets instead of going
 * ahead, or null once the owner has said yes: what to ask them, or `refusal`
 * for a caller that may not ask.
 */
export async function refuseUnapprovedReset(
  context: CommandContext,
  tasks: readonly ApprovalTask[],
  refusal: string,
): Promise<string | null> {
  const { callerSessionId, resolveOwnerApproval } = context;
  const approval: OwnerApproval = callerSessionId && resolveOwnerApproval
    ? await resolveOwnerApproval(callerSessionId, tasks)
    : { kind: 'refused' };
  if (approval.kind === 'approved') return null;
  return approval.kind === 'unapproved' ? approval.reply : refusal;
}
