import type { PermissionMode, PlanApproval, TaskRunMode, Workflow, WorkflowAgentFailure } from '../../../shared/types';
import { resolveEffortSelector, resolveSpacedModelName } from '../../../shared/agent/model-id';
import { PERMISSION_MODES, RUN_MODES, isPermissionMode, isRunMode } from '../../../shared/workflows/workflow-run-settings';
import { isPlanApproval, taskPlanApprovalSentence } from '../../../shared/workflows/plan-approval';
import { WORKFLOW_REFUSALS } from '../../../shared/workflows/workflow-refusals';
import { workflowShownState } from '../../../shared/workflows/workflow-shown-state';
import { summarizeWorkflow } from '../../workflows/workflow-view-service';
import { WorkflowRepository } from '../../db/repositories/workflow-repository';
import { getExistingProjectDb } from '../../db/database';
import { TaskRepository } from '../../db/repositories/task-repository';
import { requireWorkflowRuntimeContext } from '../../workflows/workflow-runtime';
import { requestWorkflowAgentProjectAccess } from '../../workflows/workflow-agent';
import { describeAutomationAgentForReply } from '../../workflows/workflow-automation-agent-reply';
import { agentPathsOf } from '../../remote/host-paths';
import {
  projectTaskLabel,
  describePlanApprovalForReply,
  describeRoutesForReply,
  describeState,
  describeWaitsForReply,
  formatWorkflow,
  listOf,
} from '../../workflows/workflow-format';
import { mcpCommandReporter } from '../mcp-http/tool-reporting';
import {
  WorkflowRequestError,
  addWorkflowTask,
  checkPlannedModel,
  checkPlannedModels,
  createWorkflowWithPlan,
  deleteNeverStartedTasks,
  deleteWorkflow,
  linkTasks,
  pauseWorkflow,
  readWorkflow,
  removeFromWorkflow,
  renameWorkflow,
  planStart,
  resolveProjectId,
  resolveSendBack,
  resolveWorkflow,
  resumeWorkflow,
  savePlan,
  sendWorkflowTaskToTodo,
  setTaskRoute,
  startWorkflow,
  unlinkTasks,
  workflowTitleKey,
  type LinkEndSelector,
  type NeverStartedDeletion,
  type PlannedTaskInput,
  type ReleasedWorkflowTask,
  type WorkflowRemoval,
  type WorkflowTaskView,
} from '../../workflows/workflow-service';
import { approveRunningWork, needsRunningWorkCheck, refuseUnapprovedReset } from './running-work-guard';
import { requireBoard } from './board-resolver';
import type { CommandContext, CommandHandler, CommandResponse } from './types';
import { LABELS_NOT_A_LIST, priorityScaleError, priorityScaleOf, splitLabelEntries } from './label-and-priority';
import { HEX_LABEL_COLOR } from '../../../shared/board/label-palette';

/**
 * The MCP workflow commands: thin shells over `workflow-service.ts`, which
 * owns every rule. Each validates its own parameters, since a command handler
 * can be reached without a zod schema in front of it, and answers a refusal
 * as an error the agent can act on.
 *
 * The home project is the request's project (`context.projectId`); a planned
 * task names another project by name to go on that board.
 */

/**
 * Answer a failed workflow command. A `WorkflowRequestError` is a refusal the
 * agent acts on. Anything else is a defect, and it is reported here: a handler
 * that answers `{ success: false }` never throws, so the command wrap
 * (`runHandler`), which reports only a throw, would not see it. The reporter
 * skips the refusals and the expected classes itself.
 */
function reportWorkflowCommandFailure(command: string, error: unknown): CommandResponse {
  if (error instanceof WorkflowRequestError) return { success: false, error: error.message };
  mcpCommandReporter.report(error, { tags: { command } });
  const message = error instanceof Error ? error.message : String(error);
  return { success: false, error: `The workflow could not be changed: ${message}` };
}

/**
 * The columns an agent listed in a task's wait that always wait anyway (Board
 * Waits), matched by `key` as the save names them, or by task id.
 */
function listedBoardWaits(views: readonly WorkflowTaskView[], listed: ReadonlyArray<{ key: string; wait: readonly string[] }>): string[] {
  return listed.flatMap((entry) => {
    const view = views.find((candidate) => candidate.key === entry.key || candidate.taskId === entry.key);
    if (!view) return [];
    const wanted = new Set(entry.wait.map((name) => name.trim().toLowerCase()));
    return view.boardWait.filter((column) => wanted.has(column.trim().toLowerCase()));
  });
}

/**
 * A reply clause read after the write it describes has landed. A failed read
 * drops the clause and is reported, rather than turn a committed write into a
 * failed reply that an agent would retry into a second workflow or task.
 */
async function clauseAfterWrite(command: string, build: () => string | Promise<string>): Promise<string> {
  try {
    return await build();
  } catch (error) {
    mcpCommandReporter.report(error, { tags: { command, stage: 'reply_clause' } });
    return '';
  }
}

function stringParam(params: Record<string, unknown>, key: string, required: true): string;
function stringParam(params: Record<string, unknown>, key: string, required?: false): string | null;
function stringParam(params: Record<string, unknown>, key: string, required = false): string | null {
  const value = params[key];
  if (value === undefined || value === null || value === '') {
    if (required) throw new WorkflowRequestError(`${key} is required.`);
    return null;
  }
  if (typeof value !== 'string') throw new WorkflowRequestError(`${key} must be text.`);
  return value;
}

function stringListParam(params: Record<string, unknown>, key: string): string[] | null {
  const value = params[key];
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== 'string')) {
    throw new WorkflowRequestError(`${key} must be a list of names.`);
  }
  return value as string[];
}

/**
 * waitsFor: each entry a number or id, or { task, project } for a number on
 * another board. Checked here, since the phone path reaches the handler
 * without zod.
 */
function waitsForParam(params: Record<string, unknown>): LinkEndSelector[] | null {
  const value = params.waitsFor;
  if (value === undefined || value === null) return null;
  const refusal = 'waitsFor must be a list of task numbers or ids, or { task, project } entries.';
  if (!Array.isArray(value)) throw new WorkflowRequestError(refusal);
  return value.map((entry: unknown): LinkEndSelector => {
    if (typeof entry === 'string') return entry;
    if (!entry || typeof entry !== 'object') throw new WorkflowRequestError(refusal);
    const { task, project } = entry as { task?: unknown; project?: unknown };
    if (typeof task !== 'string' || (project !== undefined && project !== null && typeof project !== 'string')) {
      throw new WorkflowRequestError(refusal);
    }
    return { task, project: project ?? null };
  });
}

function workflowParam(params: Record<string, unknown>, context: CommandContext): Workflow {
  return resolveWorkflow(context.projectId, stringParam(params, 'workflow', true));
}

function agentCount(count: number): string {
  return `${count} ${count === 1 ? 'agent' : 'agents'}`;
}

export const handleListWorkflows: CommandHandler = (params, context) => {
  try {
    const includeFinished = params.includeFinished === true;
    const repository = new WorkflowRepository(context.getProjectDb());
    const workflows = includeFinished ? repository.listAll() : repository.listOpen();
    if (workflows.length === 0) {
      return { success: true, message: includeFinished ? 'This project has no workflows.' : 'This project has no unfinished workflows.', data: [] };
    }
    const runtime = requireWorkflowRuntimeContext();
    const listed = workflows.map((workflow) => {
      const view = readWorkflow(runtime, context.projectId, workflow.id);
      const shownState = workflowShownState(summarizeWorkflow(runtime, context.projectId, workflow));
      const done = view.tasks.filter((task) => task.place === 'done').length;
      const progress = workflow.state === 'draft' ? `${view.tasks.length} planned tasks` : `${done} of ${view.tasks.length} done`;
      return {
        line: `- "${workflow.title}" (id ${workflow.id}): ${describeState(workflow, shownState)}, ${progress}, revision ${workflow.revision}.`,
        data: { id: workflow.id, title: workflow.title, state: workflow.state, shownState },
      };
    });
    return { success: true, message: listed.map((entry) => entry.line).join('\n'), data: listed.map((entry) => entry.data) };
  } catch (error) {
    return reportWorkflowCommandFailure('list_workflows', error);
  }
};

export const handleGetWorkflow: CommandHandler = (params, context) => {
  try {
    const workflow = workflowParam(params, context);
    const runtime = requireWorkflowRuntimeContext();
    const view = readWorkflow(runtime, context.projectId, workflow.id);
    const shownState = workflowShownState(summarizeWorkflow(runtime, context.projectId, workflow));
    return { success: true, message: formatWorkflow(view, shownState), data: { ...view, shownState } };
  } catch (error) {
    return reportWorkflowCommandFailure('get_workflow', error);
  }
};

/** An enum-valued run setting: absent is null, anything outside the set is refused with the set. */
function enumSetting<T extends string>(
  raw: string | null,
  isMember: (value: unknown) => value is T,
  valid: readonly T[],
  field: string,
  label: string,
): T | null {
  if (raw === null) return null;
  if (!isMember(raw)) throw new WorkflowRequestError(`${label}: ${field} "${raw}" is not valid. Valid values: ${valid.join(', ')}.`);
  return raw;
}

type RunSettingsParams = Pick<
  PlannedTaskInput,
  'baseBranch' | 'useWorktree' | 'runMode' | 'profile' | 'agentOverride' | 'modelOverride' | 'effortOverride' | 'permissionMode'
>;

/**
 * One task's run settings, as kangentic_save_workflow and
 * kangentic_add_workflow_task both take them. Refused on a wrong type rather
 * than dropped: a dropped one would make a task that runs differently from
 * what was asked. Each refusal starts with `label`.
 */
function runSettingsParams(record: Record<string, unknown>, label: string): RunSettingsParams {
  const setting = (field: string): string | null => {
    const raw = record[field];
    if (raw === undefined || raw === null) return null;
    if (typeof raw !== 'string') throw new WorkflowRequestError(`${label}: ${field} must be text.`);
    return raw;
  };
  const useWorktree = record.useWorktree;
  if (useWorktree !== undefined && useWorktree !== null && typeof useWorktree !== 'boolean') {
    throw new WorkflowRequestError(`${label}: useWorktree must be true (its own worktree) or false (the project folder).`);
  }
  // A friendly versioned name ("Opus 4.8") converts to the CLI id, as kangentic_create_task's does.
  const modelOverride = setting('modelOverride');
  const effortOverride = setting('effortOverride');
  return {
    baseBranch: setting('baseBranch'),
    useWorktree: typeof useWorktree === 'boolean' ? useWorktree : null,
    runMode: enumSetting<TaskRunMode>(setting('runMode'), isRunMode, RUN_MODES, 'runMode', label),
    profile: setting('profile'),
    agentOverride: setting('agentOverride'),
    modelOverride: modelOverride ? resolveSpacedModelName(modelOverride) : null,
    effortOverride: effortOverride ? resolveEffortSelector(effortOverride) : null,
    permissionMode: enumSetting<PermissionMode>(setting('permissionMode'), isPermissionMode, PERMISSION_MODES, 'permissionMode', label),
  };
}

/**
 * A planned task's field, refused on a wrong type rather than dropped, as the
 * run settings are: `project: 5` dropped would put the task on the home board,
 * and `skip: "Planning"` dropped would route it through Planning.
 */
function plannedText(record: Record<string, unknown>, field: string, label: string): string | null {
  const raw = record[field];
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== 'string') throw new WorkflowRequestError(`${label}: ${field} must be text.`);
  return raw;
}

/**
 * A task's own plan approval: absent or null follows its plan columns, anything
 * outside the two values is refused. Narrowed here as well as in the zod schema:
 * the mobile bridge reaches handlers with no schema in front of them.
 */
function planApprovalParam(record: Record<string, unknown>, label: string): PlanApproval | null {
  const raw = record.planApproval;
  if (raw === undefined || raw === null) return null;
  if (!isPlanApproval(raw)) throw new WorkflowRequestError(`${label}: ${WORKFLOW_REFUSALS.planApprovalValue}`);
  return raw;
}

function plannedTextList(record: Record<string, unknown>, field: string, label: string): string[] | null {
  const raw = record[field];
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw) || raw.some((entry) => typeof entry !== 'string')) {
    throw new WorkflowRequestError(`${label}: ${field} must be a list of names.`);
  }
  return raw as string[];
}

/**
 * A planned task's labels: plain names or `{ name, color }`, as the task tools
 * take them. Anything else is refused, never dropped: a dropped label would save
 * a plan that silently lost it. The names ride the plan; the colors go back to
 * the caller, which saves them once the plan is.
 */
function plannedLabels(record: Record<string, unknown>, label: string): { names: string[]; colors: Record<string, string> } | null {
  const raw = record.labels;
  if (raw === undefined || raw === null) return null;
  const refusal = `${label}: ${LABELS_NOT_A_LIST}`;
  if (!Array.isArray(raw)) throw new WorkflowRequestError(refusal);
  for (const entry of raw) {
    if (typeof entry === 'string') continue;
    if (typeof entry !== 'object' || entry === null || !('name' in entry) || typeof entry.name !== 'string' || !entry.name) {
      throw new WorkflowRequestError(refusal);
    }
    const color = 'color' in entry ? entry.color : undefined;
    if (color !== undefined && (typeof color !== 'string' || !HEX_LABEL_COLOR.test(color))) {
      throw new WorkflowRequestError(refusal);
    }
  }
  return splitLabelEntries(raw);
}

type WorkflowRuntime = ReturnType<typeof requireWorkflowRuntimeContext>;

/**
 * Whether a planned task lands on the home board. A blank project is the home
 * board, as `resolveProjectId` reads it, and so is the home project named
 * outright. A project that does not exist throws the same refusal the plan's
 * own validation would.
 */
function plannedOnHomeBoard(runtime: WorkflowRuntime, homeProjectId: string, project: string | null): boolean {
  if (project === null || !project.trim()) return true;
  return resolveProjectId(runtime, homeProjectId, project) === homeProjectId;
}

/**
 * The board a task goes on, by id, from the `board` its caller named (#1075).
 * Refused when its project has several and none was named, except for a task
 * taken in, which is on the board it is on.
 */
function plannedBoardParam(
  record: Record<string, unknown>,
  context: CommandContext,
  runtime: WorkflowRuntime,
  task: { project: string | null; existingTask: string | null; label: string },
): string | null {
  const requested = plannedText(record, 'board', task.label);
  if (task.existingTask && !requested?.trim()) return null;
  const db = getExistingProjectDb(resolveProjectId(runtime, context.projectId, task.project));
  // The plan's own checks say the project is gone.
  if (!db) return null;
  const onBoard = requireBoard(db, task.project ? { ...context, ownBoardTaskId: null } : context, requested, 'Nothing was saved.');
  if ('error' in onBoard) throw new WorkflowRequestError(`${task.label}: ${onBoard.error}`);
  return onBoard.board.id;
}

function plannedTasksParam(
  params: Record<string, unknown>,
  context: CommandContext,
  runtime: WorkflowRuntime,
): { tasks: PlannedTaskInput[]; labelColors: Record<string, string> } {
  const value = params.tasks;
  if (!Array.isArray(value)) throw new WorkflowRequestError('tasks must be a list.');
  const scale = priorityScaleOf(context);
  const labelColors: Record<string, string> = {};
  const tasks = value.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null) throw new WorkflowRequestError(`Task ${index + 1} must be an object.`);
    const record = entry as Record<string, unknown>;
    const label = `Task ${index + 1}${typeof record.key === 'string' ? ` ("${record.key}")` : ''}`;
    const priority = record.priority;
    if (priority !== undefined && priority !== null && (typeof priority !== 'number' || !Number.isInteger(priority) || priority < 0)) {
      throw new WorkflowRequestError(`${label}: priority must be a whole number from 0.`);
    }
    const project = plannedText(record, 'project', label);
    // Another project's board has its own scale, which this call does not read,
    // so only a task on this board is held to this one.
    if (typeof priority === 'number' && plannedOnHomeBoard(runtime, context.projectId, project)) {
      const refusal = priorityScaleError(priority, scale);
      if (refusal !== null) throw new WorkflowRequestError(`${label}: ${refusal}`);
    }
    const existingTask = plannedText(record, 'existingTask', label);
    const labels = plannedLabels(record, label);
    if (labels) Object.assign(labelColors, labels.colors);
    return {
      // A missing or wrong-typed key or title reads as missing, which the plan's
      // own validation refuses with what to send instead.
      key: typeof record.key === 'string' ? record.key : '',
      title: typeof record.title === 'string' ? record.title : '',
      description: plannedText(record, 'description', label),
      project,
      boardId: plannedBoardParam(record, context, runtime, { project, existingTask, label }),
      existingTask,
      routeStart: plannedText(record, 'routeStart', label),
      routeLast: plannedText(record, 'routeLast', label),
      skip: plannedTextList(record, 'skip', label),
      wait: plannedTextList(record, 'wait', label),
      labels: labels?.names ?? null,
      priority: typeof priority === 'number' ? priority : null,
      ...runSettingsParams(record, label),
      planApproval: planApprovalParam(record, label),
    };
  });
  return { tasks, labelColors };
}

function linksParam(params: Record<string, unknown>): Array<{ blocker: string; blocked: string }> {
  const value = params.links ?? [];
  if (!Array.isArray(value)) throw new WorkflowRequestError('links must be a list.');
  return value.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null) throw new WorkflowRequestError(`Link ${index + 1} must be an object with blocker and blocked.`);
    const record = entry as Record<string, unknown>;
    // A missing or wrong-typed end reads as an unknown key, which the plan's
    // validation refuses by name.
    return {
      blocker: typeof record.blocker === 'string' ? record.blocker : '',
      blocked: typeof record.blocked === 'string' ? record.blocked : '',
    };
  });
}

export const handleSaveWorkflow: CommandHandler = async (params, context) => {
  try {
    const runtime = requireWorkflowRuntimeContext();
    const selector = stringParam(params, 'workflow');
    const revisionValue = params.revision;
    if (revisionValue !== undefined && revisionValue !== null && (typeof revisionValue !== 'number' || !Number.isInteger(revisionValue))) {
      throw new WorkflowRequestError('revision must be the whole number kangentic_get_workflow reported.');
    }
    const { tasks, labelColors } = plannedTasksParam(params, context, runtime);
    const links = linksParam(params);
    const title = stringParam(params, 'title');
    const brief = stringParam(params, 'brief');
    // The workflow-level planApproval is gone: plan approval is set per task.
    // A null is accepted and ignored, since older kangentic_get_workflow output
    // told agents to send `planApproval null` back.
    if (params.planApproval !== undefined && params.planApproval !== null) {
      throw new WorkflowRequestError(WORKFLOW_REFUSALS.planApprovalPerTask);
    }
    // Models and efforts are checked against each agent's CLI first, which can
    // take a moment; everything else is checked before anything is written. A
    // new workflow is created only with a plan that passed, in the same write,
    // so a refused save leaves no empty workflow behind.
    await checkPlannedModels(runtime, context.projectId, tasks);
    const saved = selector
      ? savePlan(runtime, context.projectId, resolveWorkflow(context.projectId, selector).id, {
        title,
        tasks,
        links,
        revision: (revisionValue as number | null | undefined) ?? null,
      })
      : createWorkflowWithPlan(runtime, context.projectId, { brief }, { title, tasks, links, revision: null });
    // Saved after the plan is: a refused save colors nothing.
    if (Object.keys(labelColors).length > 0) context.onLabelColorsChanged(labelColors);
    const taskCount = saved.draft?.tasks.length ?? 0;
    const linkCount = saved.draft?.links.length ?? 0;
    // Which tasks will stop for a person after planning, said here because the
    // agent that saves usually reports to the user who starts.
    // Then every Wait and where it came from, and a column the agent listed that always waits anyway.
    const clauses = await clauseAfterWrite('save_workflow', () => {
      const savedView = readWorkflow(runtime, context.projectId, saved.id);
      const listed = listedBoardWaits(savedView.tasks, tasks.map((task) => ({ key: task.key.trim(), wait: task.wait ?? [] })));
      // A route left out stops at every gate on it, so the route clause says what each is for (#1375).
      return [describePlanApprovalForReply(savedView), describeRoutesForReply(savedView.tasks, true, listed)].filter(Boolean).join(' ');
    });
    const automationAgent = await clauseAfterWrite('save_workflow', () =>
      describeAutomationAgentForReply(runtime, (saved.draft?.tasks ?? []).map((task) => task.project_id ?? context.projectId)));
    return {
      success: true,
      message: `Saved: ${taskCount} ${taskCount === 1 ? 'task' : 'tasks'}, ${linkCount} ${linkCount === 1 ? 'link' : 'links'}. "${saved.title}" (id ${saved.id}) is at revision ${saved.revision}.${clauses ? ` ${clauses}` : ''}${automationAgent ? ` ${automationAgent}` : ''} The user starts the workflow when they are ready.`,
      data: { id: saved.id, revision: saved.revision },
    };
  } catch (error) {
    return reportWorkflowCommandFailure('save_workflow', error);
  }
};

export const handleStartWorkflow: CommandHandler = async (params, context) => {
  try {
    const workflow = workflowParam(params, context);
    const runtime = requireWorkflowRuntimeContext();
    // Every other refusal comes first, so the owner is asked only about a Start that can go ahead.
    // `startWorkflow` plans again, since their answer can take a while.
    const { resets } = planStart(runtime, context.projectId, workflow.id);
    if (resets.length > 0) {
      const labels = listOf(resets.map((reset) => `#${reset.displayId}`));
      const refusal = await refuseUnapprovedReset(
        context,
        resets,
        `Refused: starting "${workflow.title}" resets running work: ${labels}. Nothing was changed. `
          + 'Ask the user what to do. Only they can start it, from the Workflows page. Do not retry this or work around it.',
      );
      if (refusal) return { success: false, error: refusal };
    }
    const result = await startWorkflow(runtime, context.projectId, workflow.id, { resetTaskIds: resets.map((reset) => reset.taskId) });
    const view = readWorkflow(runtime, context.projectId, workflow.id);
    const total = view.tasks.length;
    const superseded = result.supersededSource ? ` #${result.supersededSource} moved to Done.` : '';
    // A take-in that reached Done before Start joined as finished, so its card
    // arrives in Done: the reply says which, or the agent reads it as a fault.
    const finishedLabels = result.countedFinished.map((takeIn) =>
      projectTaskLabel(view.tasks.find((task) => task.taskId === takeIn.taskId)?.otherProject ?? null, takeIn.displayId));
    const finishedClause = finishedLabels.length > 0 ? ` Already in Done, counted as finished: ${listOf(finishedLabels)}.` : '';
    // Start is where a Manual plan column becomes a card that stops for a
    // person, so the reply names those tasks rather than leave it to a read.
    const planApproval = await clauseAfterWrite('start_workflow', () => [describePlanApprovalForReply(view), describeRoutesForReply(view.tasks, false)].filter(Boolean).join(' '));
    // A take-in counted as finished has no step left to judge.
    const automationAgent = await clauseAfterWrite('start_workflow', () =>
      describeAutomationAgentForReply(runtime, view.tasks.filter((task) => task.place !== 'done').map((task) => task.projectId)));
    return {
      success: true,
      message: `Started "${result.workflow.title}": ${total} ${total === 1 ? 'task' : 'tasks'}, ${result.linkCount} ${result.linkCount === 1 ? 'link' : 'links'}. Tasks with nothing to wait for start as agent slots allow.${finishedClause}${superseded}${planApproval ? ` ${planApproval}` : ''}${automationAgent ? ` ${automationAgent}` : ''}`,
      data: { id: result.workflow.id },
    };
  } catch (error) {
    return reportWorkflowCommandFailure('start_workflow', error);
  }
};

/** Who paused or resumed, for the workflow's log line: the phone, the agent of a task, or an MCP client. */
function controlSource(context: CommandContext): string {
  if (context.via === 'phone') return 'the phone';
  if (context.callerTaskId) {
    try {
      const caller = new TaskRepository(context.getProjectDb()).getById(context.callerTaskId);
      if (caller) return `the agent of #${caller.display_id}`;
    } catch {
      // report-ok: the caller's board may be another project's, whose row this
      // database does not hold; the log line falls back to the id, which still names it.
    }
    return `the agent of task ${context.callerTaskId.slice(0, 8)}`;
  }
  return 'an MCP client';
}

/** " #917 and #918 could not be paused." for the reply, or nothing. */
function failedClause(failed: WorkflowAgentFailure[], verb: string): string {
  if (failed.length === 0) return '';
  return ` ${listOf(failed.map((failure) => `#${failure.displayId}`))} could not be ${verb}.`;
}

export const handlePauseWorkflow: CommandHandler = async (params, context) => {
  try {
    const workflow = workflowParam(params, context);
    // The caller's own session, when it is a member's, pauses once this turn
    // ends, so the call and this reply stay in its conversation.
    const { workflow: paused, callerPausesAfterTurn, ...report } = await pauseWorkflow(
      requireWorkflowRuntimeContext(), context.projectId, workflow.id, controlSource(context),
      { callerSessionId: context.callerSessionId ?? null },
    );
    const ownSession = callerPausesAfterTurn ? ' Your own session pauses when this turn ends.' : '';
    return {
      success: true,
      message: `Paused "${paused.title}" (${agentCount(report.paused)} paused).${failedClause(report.failed, 'paused')} The workflow starts and moves nothing until it is resumed.${ownSession}`,
      data: report,
    };
  } catch (error) {
    return reportWorkflowCommandFailure('pause_workflow', error);
  }
};

export const handleResumeWorkflow: CommandHandler = async (params, context) => {
  try {
    const workflow = workflowParam(params, context);
    const { workflow: resumed, ...report } = await resumeWorkflow(requireWorkflowRuntimeContext(), context.projectId, workflow.id, controlSource(context));
    return {
      success: true,
      message: `Resumed "${resumed.title}" (${agentCount(report.resumed)} resumed, ${report.started} started, ${report.alreadyRunning} already running).${failedClause(report.failed, 'brought back')}`,
      data: report,
    };
  } catch (error) {
    return reportWorkflowCommandFailure('resume_workflow', error);
  }
};

/**
 * Rename a workflow in any state, as the Workflows view's Rename does:
 * `renameWorkflow` tells the view and every board holding its tasks. A name
 * another workflow here has is refused, since a title selector would then
 * match both and every workflow tool would refuse it.
 */
export const handleRenameWorkflow: CommandHandler = async (params, context) => {
  try {
    const workflow = workflowParam(params, context);
    const title = stringParam(params, 'title', true).trim();
    if (!title) throw new WorkflowRequestError('A workflow needs a name.');
    const wanted = workflowTitleKey(title);
    const namesake = new WorkflowRepository(context.getProjectDb()).listAll()
      .find((other) => other.id !== workflow.id && workflowTitleKey(other.title) === wanted);
    if (namesake) {
      throw new WorkflowRequestError(`Another workflow here is already named "${namesake.title}". Pick another name, or rename that one first.`);
    }
    const renamed = renameWorkflow(requireWorkflowRuntimeContext(), context.projectId, workflow.id, title);
    // A rename bumps the revision, and a plan save checks it.
    const revision = renamed.state === 'draft'
      ? ` Its revision is now ${renamed.revision}; pass that to kangentic_save_workflow.`
      : '';
    return {
      success: true,
      message: `Renamed "${workflow.title}" to "${renamed.title}".${revision}`,
      data: { id: renamed.id, title: renamed.title, previousTitle: workflow.title },
    };
  } catch (error) {
    return reportWorkflowCommandFailure('rename_workflow', error);
  }
};

export const handleAddWorkflowTask: CommandHandler = async (params, context) => {
  try {
    const workflow = workflowParam(params, context);
    const runtime = requireWorkflowRuntimeContext();
    const title = stringParam(params, 'title', true);
    // The run settings kangentic_save_workflow takes, through the same checks
    // and refusals, labelled as addWorkflowTask labels its own.
    const label = `"${title.trim()}"`;
    const taskProject = stringParam(params, 'taskProject');
    const input: PlannedTaskInput & { waitsFor: LinkEndSelector[] | null } = {
      key: '',
      title,
      description: stringParam(params, 'description'),
      project: taskProject,
      boardId: plannedBoardParam(params, context, runtime, { project: taskProject, existingTask: null, label }),
      routeStart: stringParam(params, 'routeStart'),
      routeLast: stringParam(params, 'routeLast'),
      skip: stringListParam(params, 'skip'),
      wait: stringListParam(params, 'wait'),
      waitsFor: waitsForParam(params),
      ...runSettingsParams(params, label),
      planApproval: planApprovalParam(params, label),
    };
    // Its model and effort against its agent's CLI, which can take a moment;
    // everything else is checked by addWorkflowTask, before it writes.
    await checkPlannedModel(runtime, context.projectId, input, label);
    const created = addWorkflowTask(runtime, context.projectId, workflow.id, input);
    // An added task starts on its own, so a Manual plan column on its route
    // stops it as it would a task the plan started with: say so here. The
    // whole read resolves the task's board and the workflow's legacy value the
    // way kangentic_get_workflow does, so the two never disagree.
    const planApproval = await clauseAfterWrite('add_workflow_task', () => {
      const addedTask = readWorkflow(runtime, context.projectId, workflow.id).tasks.find((task) => task.taskId === created.id);
      if (!addedTask) return '';
      const listed = listedBoardWaits([addedTask], [{ key: addedTask.key, wait: input.wait ?? [] }]);
      const routes = describeRoutesForReply([addedTask], false, listed);
      return `${addedTask.planApproval ? ` ${taskPlanApprovalSentence(addedTask.planApproval)}` : ''}${routes ? ` ${routes}` : ''}`;
    });
    return {
      success: true,
      message: `Added #${created.display_id} "${created.title}" to "${workflow.title}" in To Do. It starts when nothing it waits for is left and an agent slot is free.${planApproval}`,
      data: { id: created.id, displayId: created.display_id },
    };
  } catch (error) {
    return reportWorkflowCommandFailure('add_workflow_task', error);
  }
};

function linkInput(params: Record<string, unknown>) {
  return {
    blocker: stringParam(params, 'blocker', true),
    blockerProject: stringParam(params, 'blockerProject'),
    blocked: stringParam(params, 'blocked', true),
    blockedProject: stringParam(params, 'blockedProject'),
  };
}

export const handleLinkWorkflowTasks: CommandHandler = (params, context) => {
  try {
    const workflow = workflowParam(params, context);
    const input = linkInput(params);
    const { joined } = linkTasks(requireWorkflowRuntimeContext(), context.projectId, workflow.id, input);
    const joinedSentence = joined.length > 0
      ? ` ${joined.map((task) => `#${task.display_id}`).join(' and ')} joined "${workflow.title}" where ${joined.length === 1 ? 'it is' : 'they are'}.`
      : '';
    return { success: true, message: `Linked: ${input.blocked} now waits for ${input.blocker} to reach Done.${joinedSentence}` };
  } catch (error) {
    return reportWorkflowCommandFailure('link_workflow_tasks', error);
  }
};

export const handleUnlinkWorkflowTasks: CommandHandler = (params, context) => {
  try {
    const workflow = workflowParam(params, context);
    const input = linkInput(params);
    const removed = unlinkTasks(requireWorkflowRuntimeContext(), context.projectId, workflow.id, input);
    return {
      success: true,
      message: removed
        ? `Unlinked: ${input.blocked} no longer waits for ${input.blocker}. If nothing else holds it, it starts as soon as an agent slot is free.`
        : `${input.blocked} was not waiting for ${input.blocker}. Nothing changed.`,
    };
  } catch (error) {
    return reportWorkflowCommandFailure('unlink_workflow_tasks', error);
  }
};

export const handleSetTaskRoute: CommandHandler = (params, context) => {
  try {
    const workflow = workflowParam(params, context);
    const has = (key: string): boolean => Object.prototype.hasOwnProperty.call(params, key);
    const updated = setTaskRoute(requireWorkflowRuntimeContext(), context.projectId, workflow.id, {
      task: stringParam(params, 'task', true),
      project: stringParam(params, 'taskProject'),
      routeStart: has('routeStart') ? stringParam(params, 'routeStart') : undefined,
      routeLast: has('routeLast') ? stringParam(params, 'routeLast') : undefined,
      skip: has('skip') ? stringListParam(params, 'skip') ?? [] : undefined,
      wait: has('wait') ? stringListParam(params, 'wait') ?? [] : undefined,
    });
    const view = readWorkflow(requireWorkflowRuntimeContext(), context.projectId, workflow.id);
    const task = view.tasks.find((candidate) => candidate.taskId === updated.id);
    const route = task?.route ?? [];
    const listedWait = has('wait') ? stringListParam(params, 'wait') ?? [] : [];
    const waits = task ? describeWaitsForReply([task], false, listedBoardWaits([task], [{ key: task.key, wait: listedWait }])) : '';
    // A plan step in `wait` sets the task's plan approval (#1352), so a reply to a
    // wait list says where it stands, as kangentic_add_workflow_task's does.
    const planApproval = has('wait') && task?.planApproval ? ` ${taskPlanApprovalSentence(task.planApproval)}` : '';
    return {
      success: true,
      message: `#${updated.display_id}'s route is now ${route.length > 0 ? route.join(' > ') : 'straight to Done'}.${waits ? ` ${waits}` : ''}${planApproval}`,
    };
  } catch (error) {
    return reportWorkflowCommandFailure('set_task_route', error);
  }
};

function displayList(displayIds: number[]): string {
  return listOf(displayIds.map((displayId) => `#${displayId}`));
}

/** " #17 and #18 no longer wait on anything and start when the workflow runs. #21 still waits for #19." or nothing. */
function removalDependentsClause(removal: WorkflowRemoval): string {
  let clause = '';
  if (removal.freed.length > 0) {
    const freed = removal.freed.map((dependent) => dependent.displayId);
    clause += ` ${displayList(freed)} no longer ${freed.length === 1 ? 'waits' : 'wait'} on anything and ${freed.length === 1 ? 'starts' : 'start'} when the workflow runs.`;
  }
  for (const dependent of removal.stillWaiting) {
    clause += ` #${dependent.displayId} still waits for ${displayList(dependent.stillWaitsFor)}.`;
  }
  return clause;
}

export const handleRemoveFromWorkflow: CommandHandler = (params, context) => {
  try {
    const workflow = workflowParam(params, context);
    const removal = removeFromWorkflow(requireWorkflowRuntimeContext(), context.projectId, workflow.id, {
      task: stringParam(params, 'task', true),
      project: stringParam(params, 'taskProject'),
    });
    return {
      success: true,
      message: `Removed #${removal.task.display_id} from "${workflow.title}". It stays where it is, as an ordinary task.${removalDependentsClause(removal)}`,
    };
  } catch (error) {
    return reportWorkflowCommandFailure('remove_from_workflow', error);
  }
};

export const handleSendWorkflowTaskToTodo: CommandHandler = async (params, context) => {
  try {
    const workflow = workflowParam(params, context);
    const runtime = requireWorkflowRuntimeContext();
    const selector = { task: stringParam(params, 'task', true), project: stringParam(params, 'taskProject') };
    const sendBack = resolveSendBack(runtime, context.projectId, workflow.id, selector);
    if (needsRunningWorkCheck(context, sendBack.task)) {
      const refusal = await approveRunningWork(context, sendBack.task, { kind: 'todo', columnName: sendBack.todo.name }, sendBack.projectId);
      if (refusal) return { success: false, error: refusal };
    }
    const { task, waitsFor } = await sendWorkflowTaskToTodo(runtime, context.projectId, workflow.id, selector);
    const waits = waitsFor.length > 0
      ? `It keeps its links and starts once ${displayList(waitsFor)} ${waitsFor.length === 1 ? 'is' : 'are'} in Done and the workflow runs.`
      : 'It keeps its links and starts when the workflow runs.';
    return { success: true, message: `Sent #${task.display_id} back to To Do in "${workflow.title}". ${waits}` };
  } catch (error) {
    return reportWorkflowCommandFailure('send_workflow_task_to_todo', error);
  }
};

export const handleRequestProjectAccess: CommandHandler = (params, context) => {
  try {
    const workflow = workflowParam(params, context);
    const runtime = requireWorkflowRuntimeContext();
    const projectId = resolveProjectId(runtime, context.projectId, stringParam(params, 'readProject', true));
    const access = requestWorkflowAgentProjectAccess(runtime, context.projectId, workflow.id, projectId);
    const messages: Record<typeof access.when, string> = {
      home: `${access.name} is this workflow's own project, which you read already.`,
      already: `${access.name} is readable already, at ${access.path}.`,
      'next-turn': `Granted: ${access.name}, at ${access.path}. End your turn now; Kangentic restarts you on this conversation with it readable and tells you when it is ready.`,
      now: `Granted: ${access.name}, at ${access.path}. Kangentic is restarting you on this conversation with it readable.`,
      'next-start': `Granted: ${access.name}, at ${access.path}. The workflow's agent reads it from its next start.`,
      unsupported: `Granted: ${access.name}, but this agent cannot read another project's checkout, so the grant takes effect only for an agent that can.`,
      elsewhere: `${access.name} is on another machine than this workflow's agent, so its checkout cannot be read from here. Nothing was granted.`,
    };
    return { success: true, message: messages[access.when], data: { projectId, path: access.path, location: agentPathsOf(context).location } };
  } catch (error) {
    return reportWorkflowCommandFailure('request_project_access', error);
  }
};

/**
 * "#12", or ""kangentic-mobile" #12" for a task on another board, whose number
 * can repeat on this one. The board comes first so that, in a list, it names
 * that one task and not the numbers before it.
 */
function releasedLabel(task: ReleasedWorkflowTask): string {
  return projectTaskLabel(task.otherProject, task.displayId);
}

function releasedRef(task: ReleasedWorkflowTask): { taskId: string; displayId: number; projectId: string; otherProject: string | null } {
  return { taskId: task.taskId, displayId: task.displayId, projectId: task.projectId, otherProject: task.otherProject };
}

export const handleDeleteWorkflow: CommandHandler = async (params, context) => {
  try {
    // Checked before anything is deleted: a bad value must not delete the workflow without its option.
    const deleteNeverStarted = params.deleteNeverStarted;
    if (deleteNeverStarted !== undefined && deleteNeverStarted !== null && typeof deleteNeverStarted !== 'boolean') {
      throw new WorkflowRequestError('deleteNeverStarted must be true or false.');
    }
    const workflow = workflowParam(params, context);
    const runtime = requireWorkflowRuntimeContext();
    const result = deleteWorkflow(runtime, context.projectId, workflow.id);
    if (result.workflow.state === 'draft') {
      return { success: true, message: `Deleted "${result.workflow.title}" and its planned tasks. Nothing else changed.` };
    }
    const deletion: NeverStartedDeletion = deleteNeverStarted === true
      ? await deleteNeverStartedTasks(runtime, result.released)
      : { deleted: [], kept: result.released, failed: [] };
    const sentences = [`Deleted "${result.workflow.title}".`];
    const { kept, deleted, failed } = deletion;
    if (kept.length > 0) {
      const stays = kept.length === 1 ? 'stays where it is, as an ordinary task' : 'stay where they are, as ordinary tasks';
      sentences.push(`${listOf(kept.map(releasedLabel))} ${stays}.`);
    }
    if (deleted.length > 0) sentences.push(`Deleted ${listOf(deleted.map(releasedLabel))}, which never started.`);
    for (const failure of failed) {
      sentences.push(`Could not delete ${releasedLabel(failure)} (${failure.reason}). It stays in To Do as an ordinary task.`);
    }
    if (kept.length + deleted.length + failed.length === 0) sentences.push('Its tasks in Done stay in Done.');
    return {
      success: true,
      message: sentences.join(' '),
      data: {
        kept: kept.map(releasedRef),
        deleted: deleted.map(releasedRef),
        failed: failed.map((failure) => ({ ...releasedRef(failure), reason: failure.reason })),
      },
    };
  } catch (error) {
    return reportWorkflowCommandFailure('delete_workflow', error);
  }
};
