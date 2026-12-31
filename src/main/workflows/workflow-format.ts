import type { TaskPlanApproval, Workflow, WorkflowState } from '../../shared/types';
import { taskPlanApprovalSentence } from '../../shared/workflows/plan-approval';
import type { WorkflowTaskView, WorkflowView } from './workflow-service';

/**
 * The text an agent reads for a workflow: what `kangentic_get_workflow`
 * answers, and the saved plan a workflow agent's new conversation starts from
 * (`buildWorkflowAgentContinueMessage`). Kept apart from the MCP command shells
 * so the workflow agent can use it without importing them, which import it.
 */

/**
 * A workflow's state as an agent reads it. `shownState` is what the app shows
 * (`workflowShownState`): a running workflow whose every working task is paused
 * says so, so an agent knows Resume applies.
 */
export function describeState(workflow: Workflow, shownState?: WorkflowState): string {
  if (workflow.state === 'running' && shownState === 'paused') {
    return 'running, every working task paused (kangentic_resume_workflow wakes them)';
  }
  return workflow.state === 'draft' ? 'not started' : workflow.state === 'done' ? 'complete' : workflow.state;
}

/** The reopened tasks a reopen's pause waits on, as "#15", in number order. */
function reopenedLabels(view: WorkflowView): string[] {
  const waiting = new Set((view.workflow.reopened_tasks ?? []).map((entry) => entry.taskId));
  if (waiting.size === 0) return [];
  return view.tasks
    .filter((task) => task.taskId !== null && waiting.has(task.taskId) && task.displayId !== null)
    .map((task) => task.displayId!)
    .sort((left, right) => left - right)
    .map((displayId) => `#${displayId}`);
}

/** The text an agent reads back for a workflow. */
export function formatWorkflow(view: WorkflowView, shownState?: WorkflowState): string {
  const { workflow } = view;
  const lines = [
    `Workflow "${workflow.title}" (id ${workflow.id}), ${describeState(workflow, shownState)}, revision ${workflow.revision}.`,
  ];
  if (workflow.brief) lines.push(`Brief: ${workflow.brief}`);
  const reopened = reopenedLabels(view);
  if (reopened.length > 0) {
    lines.push(`Paused until ${listOf(reopened)} ${reopened.length === 1 ? 'is' : 'are'} back in Done: a person reopened ${reopened.length === 1 ? 'it' : 'them'}, and the workflow resumes by itself then.`);
  }
  if (view.hiddenBoards.length > 0) {
    lines.push(`Held: it has tasks on ${view.hiddenBoards.join(', ')}, whose SSH host was removed. Only adding the host again brings them back, and it cannot resume or complete until then. The tasks below are the ones that can be read.`);
  }
  lines.push(describePlanApproval(view));
  if (view.tasks.length === 0) {
    lines.push('No tasks yet.');
  } else {
    const doneCount = view.tasks.filter((task) => task.place === 'done').length;
    if (workflow.state !== 'draft') lines.push(`${doneCount} of ${view.tasks.length} done.`);
    lines.push('Tasks:');
    for (const task of view.tasks) {
      const label = workflow.state === 'draft' ? `[${task.key}]` : task.key;
      const waits = task.waitsFor.length > 0 ? ` Waits for ${task.waitsFor.join(', ')}.` : '';
      const route = task.route.length > 0 ? task.route.join(' > ') : '(no columns: straight to Done)';
      const settings = workflow.state === 'draft' ? describeRunSettings(task) : '';
      // A planned task's board is in its settings, as save_workflow's `project` and `board`.
      const board = workflow.state !== 'draft' ? onBoard(task.otherProject, task.boardName, ' on board') : '';
      const stalled = task.stalled ? ` Stalled: ${task.stalled}` : '';
      // What happens and where it comes from, so an agent never reads a board's columns to learn it.
      const planApproval = ` ${taskPlanApprovalSentence(task.planApproval)}`;
      lines.push(`- ${label} ${task.title}. In ${task.column}${board}. Route: ${route}.${waits}${describeUserWaits(task)}${settings}${planApproval}${stalled}`);
    }
  }
  return lines.join('\n');
}

/**
 * Where a task's column is, after its name. `project` is another project's
 * name, which is all that is said while that project has one board.
 */
function onBoard(project: string | null, boardName: string | null | undefined, projectWords: string): string {
  if (!boardName) return project === null ? '' : `${projectWords} "${project}"`;
  return ` on the "${boardName}" board${project === null ? '' : ` of "${project}"`}`;
}

/** Where the card stops for the user once a column's agent is done (#1333), and why. */
const ASKED_WAIT = 'asked';
const BOARD_WAIT = 'only a person moves a card out of it';
const PLAN_WAIT = 'plan approval';

/** " Waits for the user in: X (asked), Y (only a person moves a card out of it)." or nothing. */
function describeUserWaits(task: WorkflowTaskView): string {
  const entries = userWaitEntries(task);
  return entries.length > 0 ? ` Waits for the user in: ${entries.join(', ')}.` : '';
}

/** A task's Waits in route order, each with where it comes from; `withPlanWaits` adds its plan steps that wait for the user. */
function userWaitEntries(task: WorkflowTaskView, withPlanWaits = true): string[] {
  return task.route.flatMap((column) => {
    if (task.boardWait.includes(column)) return [`${column} (${BOARD_WAIT})`];
    // A plan step waits for the user to approve the plan (#1352).
    if (task.planWait.includes(column)) return withPlanWaits ? [`${column} (${PLAN_WAIT})`] : [];
    return task.wait.includes(column) ? [`${column} (${ASKED_WAIT})`] : [];
  });
}

/**
 * The Wait clause the save, start and add replies end with: every Wait and
 * where it came from, and nothing else about Wait, so it gives the agent
 * nothing to turn into a question. `listedBoardWaits` are the columns an agent
 * put in a task's wait list that always wait anyway. A task already in Done
 * waits nowhere. Empty when nothing waits.
 */
export function describeWaitsForReply(tasks: readonly WorkflowTaskView[], isDraft: boolean, listedBoardWaits: readonly string[] = []): string {
  const sentences = tasks.filter((task) => task.place !== 'done').flatMap((task) => {
    const name = replyTaskName(task, isDraft);
    // The plan approval clause already names the tasks whose plans wait.
    return userWaitEntries(task, false).map((entry) => `${name} in ${entry}.`);
  });
  const notes = [...new Set(listedBoardWaits)].map((column) => `${column} always waits: ${BOARD_WAIT}.`);
  if (sentences.length === 0 && notes.length === 0) return '';
  return [sentences.length > 0 ? `Waits: ${sentences.join(' ')}` : '', ...notes].filter(Boolean).join(' ');
}

/**
 * The clause the save, start and add replies end with for routes left at their
 * default (#1375): each column only a person moves a card out of that such a
 * route still reaches, the tasks it stops, and what the column's board says it
 * is for, then how to take it off a route. A caller that never read the columns
 * sees what each stop is for and decides; nothing here judges a task against
 * a purpose. Empty when no defaulted route reaches a gate with a purpose.
 */
function describeDefaultRouteGatesForReply(tasks: readonly WorkflowTaskView[], isDraft: boolean): string {
  const groups = new Map<string, { column: string; otherProject: string | null; boardName?: string | null; purpose: string; names: string[] }>();
  for (const task of tasks) {
    const name = replyTaskName(task, isDraft);
    for (const gate of task.defaultRouteGates ?? []) {
      // Grouped per board: two boards can each have a column of that name, with different purposes.
      const groupKey = JSON.stringify([task.otherProject, task.boardName ?? null, gate.column, gate.purpose]);
      const group = groups.get(groupKey) ?? { column: gate.column, otherProject: task.otherProject, boardName: task.boardName, purpose: gate.purpose, names: [] };
      group.names.push(name);
      groups.set(groupKey, group);
    }
  }
  if (groups.size === 0) return '';
  const stops = [...groups.values()].map((group) => {
    const where = `${group.column}${onBoard(group.otherProject, group.boardName, ' on')}`;
    // Unquoted, as `{{columns}}` prints it: a purpose often quotes words and ends its own sentence.
    const purpose = /[.!?]$/.test(group.purpose) ? group.purpose : `${group.purpose}.`;
    return `${listOf(group.names)} in ${where}. Its purpose: ${purpose}`;
  });
  const reroute = isDraft
    ? 'If a task is not that work, put the column in its skip and save again before Start.'
    : 'If a task is not that work, skip the column with kangentic_set_task_route, which changes any column the task has not reached.';
  return `Routes left at their default stop for the user in a column only a person moves a card out of: ${stops.join(' ')} ${reroute}`;
}

/**
 * What the save, start and add replies say about each task's route after
 * their plan approval clause: the Waits clause, then the default-route gates
 * clause (#1375). One order for all three replies. Empty when neither has
 * anything to say.
 */
export function describeRoutesForReply(tasks: readonly WorkflowTaskView[], isDraft: boolean, listedBoardWaits: readonly string[] = []): string {
  return [describeWaitsForReply(tasks, isDraft, listedBoardWaits), describeDefaultRouteGatesForReply(tasks, isDraft)].filter(Boolean).join(' ');
}

/** How a reply names a task: by key while it is only planned (it has no number yet), by number once started. */
function replyTaskName(task: WorkflowTaskView, isDraft: boolean): string {
  return isDraft || task.displayId === null ? `[${task.key}]` : projectTaskLabel(task.otherProject, task.displayId);
}

/** "a", "a and b", or "a, b and c"; empty for no items. */
export function listOf(labels: string[]): string {
  if (labels.length <= 1) return labels.join('');
  return `${labels.slice(0, -1).join(', ')} and ${labels[labels.length - 1]}`;
}

/** A started task's number: "#12" in the workflow's own project, `"kangentic-mobile" #3` in another. */
export function projectTaskLabel(otherProject: string | null, displayId: number): string {
  return otherProject === null ? `#${displayId}` : `"${otherProject}" #${displayId}`;
}

/**
 * How the reply clause names a task whose plan waits: by key while it is only
 * planned (it has no number yet, and the plan read names it so), by number
 * once started. Then where it waits: the plan column that holds it to Manual,
 * or, for an Automatic task, the agent whose plans Kangentic cannot approve
 * (the type does not say which of its plan columns that agent runs in).
 */
function waitingTaskLabel(task: WorkflowTaskView, isDraft: boolean, planApproval: TaskPlanApproval): string {
  const name = replyTaskName(task, isDraft);
  const where = planApproval.value === 'manual' ? planApproval.column.name : `${planApproval.waitingAgentName}'s plans`;
  return `${name} (${where})`;
}

/**
 * The plan approval clause the Save and Start replies end with: the counts,
 * then the tasks whose plans wait for a person, by name. A task counted
 * Automatic still waits when a plan column on its route runs an agent
 * Kangentic cannot approve plans for, so it is named too. Empty when no
 * task's route has a plan column. Start is where a Manual plan column turns
 * into a card that stops, so the reply says so without a separate read. A task
 * already in Done is counted and never named, since it makes no plan.
 */
export function describePlanApprovalForReply(view: WorkflowView): string {
  if (!view.tasks.some((task) => task.planApproval)) return '';
  const isDraft = view.workflow.state === 'draft';
  const waitingTasks = view.tasks.flatMap((task) => {
    const planApproval = task.planApproval;
    if (!planApproval || task.place === 'done') return [];
    const waits = planApproval.value === 'manual' || planApproval.waitingAgentName !== null;
    return waits ? [waitingTaskLabel(task, isDraft, planApproval)] : [];
  });
  // The reply has no task lines, so the count ends the sentence and the
  // pointer to the why is kangentic_get_workflow, not "each task's line".
  const summary = `${planApprovalCounts(view)}.`;
  if (waitingTasks.length === 0) return summary;
  const waitsPhrase = waitingTasks.length === 1 ? 'Waits for you after its plan' : 'Wait for you after their plans';
  return `${summary} ${waitsPhrase}: ${listOf(waitingTasks)}. kangentic_get_workflow says why.`;
}

/**
 * "Plan approval: set per task. 1 task Manual, 4 Automatic", over the tasks
 * whose route has a plan column. Its callers return their own line first when
 * no task has one, so it never prints "0 tasks Manual, 0 Automatic".
 */
function planApprovalCounts(view: WorkflowView): string {
  const resolved = view.tasks.flatMap((task) => (task.planApproval ? [task.planApproval] : []));
  const manual = resolved.filter((planApproval) => planApproval.value === 'manual').length;
  const automatic = resolved.length - manual;
  return `Plan approval: set per task. ${manual} ${manual === 1 ? 'task' : 'tasks'} Manual, ${automatic} Automatic`;
}

/** The workflow's plan approval line: set per task, with how many tasks each way. */
function describePlanApproval(view: WorkflowView): string {
  if (!view.tasks.some((task) => task.planApproval)) return 'Plan approval: set per task (planApproval on each task). No task\'s route has a plan column.';
  return `${planApprovalCounts(view)}; each task's line says why.`;
}

/**
 * A planned task's run settings in kangentic_save_workflow's own parameter
 * names, so a plan read and sent back keeps them (a save replaces the whole
 * plan). Empty for the defaults: Column Settings on the board's base branch.
 */
function describeRunSettings(task: WorkflowTaskView): string {
  const settings = task.runSettings;
  const parts: string[] = [];
  if (task.otherProject !== null) parts.push(`project "${task.otherProject}"`);
  // A task taken in is on the board it is on.
  if (task.boardName && !task.taskId) parts.push(`board "${task.boardName}"`);
  // A task the plan takes in at Start, by its id (an id names it on any board).
  // Without it a read and save back would plan a new task in its place.
  if (task.taskId) parts.push(`existingTask "${task.taskId}"`);
  // Its Asked Waits, so a read and save back keeps them.
  if (task.wait.length > 0) parts.push(`wait [${task.wait.map((column) => `"${column}"`).join(', ')}]`);
  if (settings.base_branch) parts.push(`baseBranch "${settings.base_branch}"`);
  if (settings.use_worktree !== null) parts.push(`useWorktree ${settings.use_worktree === 1}`);
  if (task.profileName) parts.push(`profile "${task.profileName}"`);
  if (settings.run_mode === 'agent_override') parts.push('runMode "agent_override"');
  if (settings.agent_override) parts.push(`agentOverride "${settings.agent_override}"`);
  if (settings.model_override) parts.push(`modelOverride "${settings.model_override}"`);
  if (settings.effort_override) parts.push(`effortOverride "${settings.effort_override}"`);
  if (settings.permission_mode) parts.push(`permissionMode "${settings.permission_mode}"`);
  // What the task carries, even with no plan column on its route: a save sends it back.
  if (task.ownPlanApproval) parts.push(`planApproval "${task.ownPlanApproval}"`);
  return parts.length > 0 ? ` Settings: ${parts.join(', ')}.` : '';
}
