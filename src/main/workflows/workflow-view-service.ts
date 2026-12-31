import type {
  PlanApproval,
  Swimlane,
  Task,
  Workflow,
  WorkflowBoardEnds,
  WorkflowBoardTask,
  WorkflowCanvasPosition,
  WorkflowDetail,
  WorkflowDraft,
  WorkflowDraftTask,
  WorkflowJoinCandidate,
  WorkflowListEntry,
  WorkflowRouteStep,
  WorkflowStepPlan,
  WorkflowSummary,
  WorkflowSupersession,
  WorkflowTaskInput,
  WorkflowTaskPlace,
  WorkflowViewLink,
  WorkflowViewTask,
} from '../../shared/types';
import { boardNameReader, lanesOfPlanned, lanesOfTask } from './workflow-lanes';
import { boardEnds, plannedRouteSteps, routeFromColumns, routeSteps, taskPlace } from '../../shared/workflows/workflow-route';
import { WORKFLOW_REFUSALS } from '../../shared/workflows/workflow-refusals';
import { DEFAULT_RUN_SETTINGS, hasRunSettings } from '../../shared/workflows/workflow-run-settings';
import { UNNAMED_BLOCKER_LABEL } from '../../shared/workflows/workflow-waiting';
import { getExistingProjectDb, getProjectDb } from '../db/database';
import { TaskRepository } from '../db/repositories/task-repository';
import { TaskMoveRepository } from '../db/repositories/task-move-repository';
import { TaskLinkRepository } from '../db/repositories/task-link-repository';
import { WorkflowRepository } from '../db/repositories/workflow-repository';
import type { IpcContext } from '../ipc/ipc-context';
import { wouldCreateCycle } from './engine/workflow-engine-core';
import { notifyWorkflowChanged } from './workflow-changed';
import { workflowEngineReporter } from './workflow-report';
import { isInWorkflow } from './workflow-home';
import { workflowAgentSummary } from './workflow-agent';
import { hiddenBoardsOf, linkEndState, readWorkflowTasks } from './workflow-tasks';
import { isNeverStarted } from './workflow-never-started';
import { pausedWorkflowTasks } from './workflow-paused-tasks';
import {
  adoptLegacyPlanApproval,
  readPlannedPlanStepIds,
  readPlannedTaskPlan,
  readTaskPlan,
} from '../plan-approval/workflow-plan-approval';
import {
  MAX_WORKFLOW_TASKS,
  WorkflowRequestError,
  addWorkflowTask,
  createWorkflow,
  joinRefusal,
  linkTasks,
  mergeRunSettings,
  parseRunSettingsInput,
  plannedBoardId,
  plannedPlanApproval,
  plannedWaitRefusal,
  startedWaiters,
  removeFromWorkflow,
  requireProfileOnBoard,
  requireWorkflow,
  resolveProjectId,
  runSettingsOf,
  safeLanes,
  setTaskRouteByIds,
  setTaskWaitsByIds,
  stallReader,
  unlinkTasks,
  workflowTasks,
} from './workflow-service';
import { plannedOnItsBoard } from './workflow-board-remap';
import { setTaskPlanApproval } from './workflow-task-plan-approval';
import { askedWaits, boardWaitReader, type BoardWaitReader, refuseWaitIds, splitPlanStepWaits, waitsOnRoute } from './workflow-wait';

/**
 * The Workflows view's side of the workflow operations: a read model shaped
 * for the canvas and the inspector, and edits addressed by the view's own keys
 * and column ids rather than the names an agent types.
 *
 * Every rule a started workflow has is enforced once, in `workflow-service.ts`
 * (the same calls the MCP tools make), so the view and an agent can never be
 * held to different rules. What is here is the planned-workflow editing (the
 * view edits one task or link at a time where an agent replaces the whole
 * plan) and the read model.
 */

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

function plannedSteps(readBoard: BoardWaitReader, projectId: string, lanes: Swimlane[], planned: WorkflowDraftTask): WorkflowRouteStep[] {
  return plannedRouteSteps(lanes, planned, { asked: planned.wait_swimlane_ids, board: readBoard(projectId, lanes, planned) });
}

/**
 * Mark each plan-mode step (#1352). A plan step's Wait is the task's plan
 * approval, so an Asked Wait never shows there; a Board Wait still does.
 */
function withPlanSteps(steps: WorkflowRouteStep[], planSteps: ReadonlyMap<string, WorkflowStepPlan>): WorkflowRouteStep[] {
  return steps.map((step) => {
    const plan = planSteps.get(step.swimlaneId) ?? null;
    return { ...step, plan, wait: plan && step.wait === 'asked' ? null : step.wait };
  });
}

/** When the task last left each column, from its recorded moves. */
function leftAtByColumn(projectId: string, taskId: string): Map<string, string> {
  const left = new Map<string, string>();
  try {
    for (const move of new TaskMoveRepository(getProjectDb(projectId)).listForTask(taskId)) {
      if (move.from_swimlane_id) left.set(move.from_swimlane_id, move.at);
    }
  } catch (error) {
    // No history readable: the rail shows the task's steps without the time it left
    // each column.
    workflowEngineReporter.report(error, { tags: { stage: 'view_read' } });
  }
  return left;
}

function projectNameOf(context: IpcContext, projectId: string): string {
  return context.projectRepo.getById(projectId)?.name ?? 'Another project';
}


export function readWorkflowDetail(context: IpcContext, homeProjectId: string, workflowId: string): WorkflowDetail {
  const workflow = adoptLegacyPlanApproval(context, homeProjectId, requireWorkflow(homeProjectId, workflowId));
  const projectNames: Record<string, string> = { [homeProjectId]: projectNameOf(context, homeProjectId) };
  // Each board's To Do and Done columns: the ends of its cards' tracks, and a Done card's color.
  const ends: Record<string, WorkflowBoardEnds> = {};
  const boardNames: Record<string, string> = {};
  const boardNameOn = boardNameReader();
  const noteBoard = (projectId: string, lanes: readonly Swimlane[]): string | null => {
    const boardId = lanes[0]?.board_id ?? null;
    if (boardId !== null && !(boardId in ends)) {
      ends[boardId] = boardEnds(lanes);
      const name = boardNameOn(projectId, lanes);
      if (name !== null) boardNames[boardId] = name;
    }
    return boardId;
  };
  const homeBoardId = noteBoard(homeProjectId, lanesOfPlanned(homeProjectId, {}));
  const noteProject = (projectId: string): void => {
    projectNames[projectId] ??= projectNameOf(context, projectId);
  };
  // Each column's turn-end rows are read once for every card on its board.
  const readBoard = boardWaitReader();

  if (workflow.state === 'draft') {
    const draft = workflow.draft ?? { tasks: [], links: [] };
    const tasks = draft.tasks.map((stored): WorkflowViewTask => {
      const projectId = stored.project_id ?? homeProjectId;
      noteProject(projectId);
      const lanes = lanesOfPlanned(projectId, stored);
      const { planned } = plannedOnItsBoard(projectId, stored, lanes);
      const { planApproval, planSteps } = readPlannedTaskPlan(context, homeProjectId, planned, workflow.plan_approval, lanes);
      return {
        key: planned.key,
        projectId,
        boardId: noteBoard(projectId, lanes),
        task: null,
        planned,
        title: planned.title,
        displayId: null,
        place: 'planned',
        swimlaneId: null,
        steps: withPlanSteps(plannedSteps(readBoard, projectId, lanes, planned), planSteps),
        canvasX: planned.canvas_x,
        canvasY: planned.canvas_y,
        unnamedBlockerCount: 0,
        stallReason: null,
        planApproval,
      };
    });
    const links = draft.links.map((link): WorkflowViewLink => ({ blockerKey: link.blocker, blockedKey: link.blocked }));
    return { workflow, homeProjectId, tasks, links, projectNames, boardNames, homeBoardId, boardEnds: ends, startedWaiters: startedWaiters(homeProjectId, draft) };
  }

  const { tasks: created, unreadProjectIds } = readWorkflowTasks(context, homeProjectId, workflowId);
  const present = new Set(created.map(({ task }) => task.id));
  const linkRows = new TaskLinkRepository(getProjectDb(homeProjectId)).listForWorkflow(workflowId);
  // A blocker the read could not name, because its project would not open,
  // still holds its task, and the card says so. One that is provably gone is
  // skipped: the engine drops its link.
  const unnamedBlockers = new Map<string, number>();
  for (const link of linkRows) {
    if (present.has(link.blocker_task_id) || !present.has(link.blocked_task_id)) continue;
    const blocker = { projectId: link.blocker_project_id, taskId: link.blocker_task_id };
    if (linkEndState(context, blocker, workflowId, present, unreadProjectIds) !== 'held') continue;
    unnamedBlockers.set(link.blocked_task_id, (unnamedBlockers.get(link.blocked_task_id) ?? 0) + 1);
  }
  const stallOf = stallReader(workflow);
  const tasks = created.map(({ projectId, task }): WorkflowViewTask => {
    noteProject(projectId);
    const lanes = lanesOfTask(projectId, task);
    const place = taskPlace(lanes, task);
    const { planApproval, planSteps } = readTaskPlan(context, projectId, task, workflow.plan_approval, lanes);
    return {
      key: task.id,
      projectId,
      boardId: noteBoard(projectId, lanes),
      task,
      planned: null,
      title: task.title,
      displayId: task.display_id,
      place,
      swimlaneId: task.swimlane_id,
      steps: withPlanSteps(routeSteps(lanes, task, place === 'todo' ? new Map() : leftAtByColumn(projectId, task.id), {
        asked: task.wait_swimlane_ids,
        board: readBoard(projectId, lanes, task),
      }), planSteps),
      canvasX: task.canvas_x,
      canvasY: task.canvas_y,
      unnamedBlockerCount: unnamedBlockers.get(task.id) ?? 0,
      stallReason: place === 'done' ? null : stallOf(projectId, task),
      planApproval,
    };
  });
  // A link with an end the detail does not have has nothing to draw: it is
  // counted above when it still holds, and dropped by the engine when it is gone.
  const links = linkRows
    .filter((link) => present.has(link.blocker_task_id) && present.has(link.blocked_task_id))
    .map((link): WorkflowViewLink => ({ blockerKey: link.blocker_task_id, blockedKey: link.blocked_task_id }));
  return { workflow, homeProjectId, tasks, links, projectNames, boardNames, homeBoardId, boardEnds: ends, startedWaiters: [] };
}

/**
 * The picker's rows: every workflow of the project that has not finished,
 * newest first. A board asks for the homes its tasks name, and a home that is
 * gone lists none rather than having its database created again.
 */
export function listWorkflowSummaries(context: IpcContext, homeProjectId: string): WorkflowSummary[] {
  const homeDb = getExistingProjectDb(homeProjectId);
  if (!homeDb) return [];
  const workflows = new WorkflowRepository(homeDb).listOpen();
  return workflows.map((workflow) => summarize(context, homeProjectId, workflow).summary);
}

/**
 * The Workflows page's rows: every workflow on every project, finished ones
 * included, each with its home and the projects its tasks are on. A home whose
 * database will not open lists none, and a workflow that cannot be summarized
 * is left out. Each is reported, and the rest still list.
 */
export function listAllWorkflowSummaries(context: IpcContext): WorkflowListEntry[] {
  const entries: WorkflowListEntry[] = [];
  for (const project of context.projectRepo.list()) {
    let workflows: Workflow[];
    try {
      const homeDb = getExistingProjectDb(project.id);
      if (!homeDb) continue;
      workflows = new WorkflowRepository(homeDb).listAll();
    } catch (error) {
      workflowEngineReporter.report(error, { tags: { stage: 'view_list_all' } });
      continue;
    }
    for (const workflow of workflows) {
      // One workflow that cannot be summarized costs its own row, not the page.
      try {
        const { summary, projectIds } = summarize(context, project.id, workflow);
        entries.push({ homeProjectId: project.id, projectIds, summary });
      } catch (error) {
        workflowEngineReporter.report(error, { tags: { stage: 'view_list_all_summary' } });
      }
    }
  }
  return entries;
}

/** One workflow's list summary. The MCP workflow reads use it for the shown state. */
export function summarizeWorkflow(context: IpcContext, homeProjectId: string, workflow: Workflow): WorkflowSummary {
  return summarize(context, homeProjectId, workflow).summary;
}

/** The home first, then each other project a task is on, in the order first seen. */
function spannedProjects(homeProjectId: string, taskProjectIds: Iterable<string>): string[] {
  const projectIds = [homeProjectId];
  for (const projectId of taskProjectIds) {
    if (!projectIds.includes(projectId)) projectIds.push(projectId);
  }
  return projectIds;
}

/**
 * The tasks of the project a workflow replaced at Start, for the line under
 * their Done rows. Unlike the summaries, a finished workflow stays: that is
 * when most superseded tasks sit in Done. None for a project whose database
 * file is gone, as for the summaries.
 */
export function listWorkflowSupersessions(homeProjectId: string): WorkflowSupersession[] {
  const homeDb = getExistingProjectDb(homeProjectId);
  return homeDb ? new WorkflowRepository(homeDb).listSupersessions() : [];
}

function summarize(context: IpcContext, homeProjectId: string, workflow: Workflow): { summary: WorkflowSummary; projectIds: string[] } {
  if (workflow.state === 'draft') {
    const draftTasks = workflow.draft?.tasks ?? [];
    const projectIds = spannedProjects(homeProjectId, draftTasks.map((planned) => planned.project_id ?? homeProjectId));
    const summary: WorkflowSummary = {
      workflow,
      taskCount: draftTasks.length,
      doneCount: 0,
      inProgressCount: 0,
      queuedCount: 0,
      blockedCount: 0,
      neverStartedCount: 0,
      boardTasks: {},
      agent: workflowAgentSummary(context, workflow.id),
      stalledTasks: [],
      hiddenBoards: [],
      pausedTasks: [],
    };
    return { projectIds, summary };
  }
  const { tasks: created, unreadProjectIds, hiddenTasks } = readWorkflowTasks(context, homeProjectId, workflow.id);
  const projectIds = spannedProjects(homeProjectId, created.map(({ projectId }) => projectId));
  // Each board's columns, read once: every task on it asks for them, twice for one in To Do.
  const lanesByProject = new Map<string, Swimlane[]>();
  const lanesOf = (projectId: string): Swimlane[] => {
    let lanes = lanesByProject.get(projectId);
    if (!lanes) {
      lanes = safeLanes(projectId);
      lanesByProject.set(projectId, lanes);
    }
    return lanes;
  };
  const places = new Map<string, Exclude<WorkflowTaskPlace, 'planned'>>();
  const displayIds = new Map<string, number>();
  for (const { projectId, task } of created) {
    places.set(task.id, taskPlace(lanesOf(projectId), task));
    displayIds.set(task.id, task.display_id);
  }
  const present = new Set(displayIds.keys());
  const links = new TaskLinkRepository(getProjectDb(homeProjectId)).listForWorkflow(workflow.id);
  const linked = new Set(links.flatMap((link) => [link.blocker_task_id, link.blocked_task_id]));
  let doneCount = 0;
  let inProgressCount = 0;
  let queuedCount = 0;
  let blockedCount = 0;
  let neverStartedCount = 0;
  const boardTasks: Record<string, WorkflowBoardTask> = {};
  const stallOf = stallReader(workflow);
  const stalledTasks: WorkflowSummary['stalledTasks'] = [];
  for (const { projectId, task } of created) {
    const place = places.get(task.id)!;
    let waitingFor: string[] = [];
    if (place === 'done') doneCount += 1;
    else if (place === 'working') inProgressCount += 1;
    else {
      // A blocker the read could not name, because its project would not open,
      // holds the task as the engine reads it. One that is provably gone does
      // not: the engine drops its link.
      waitingFor = links
        .filter((link) => link.blocked_task_id === task.id && places.get(link.blocker_task_id) !== 'done')
        .flatMap((link) => {
          const displayId = displayIds.get(link.blocker_task_id);
          if (displayId) return [`#${displayId}`];
          const blocker = { projectId: link.blocker_project_id, taskId: link.blocker_task_id };
          return linkEndState(context, blocker, workflow.id, present, unreadProjectIds) === 'held' ? [UNNAMED_BLOCKER_LABEL] : [];
        });
      if (waitingFor.length > 0) blockedCount += 1;
      else queuedCount += 1;
      if (isNeverStarted(projectId, task, lanesOf(projectId))) neverStartedCount += 1;
    }
    if (place !== 'done') {
      const stallReason = stallOf(projectId, task);
      if (stallReason !== null) stalledTasks.push({ taskId: task.id, displayId: task.display_id, reason: stallReason });
      boardTasks[task.id] = { displayId: task.display_id, waitingFor, hasLinks: linked.has(task.id), stallReason };
    }
  }
  const summary: WorkflowSummary = {
    workflow,
    taskCount: places.size,
    doneCount,
    inProgressCount,
    queuedCount,
    blockedCount,
    neverStartedCount,
    boardTasks,
    agent: workflowAgentSummary(context, workflow.id),
    stalledTasks,
    hiddenBoards: hiddenBoardsOf(hiddenTasks),
    pausedTasks: pausedWorkflowTasks(context, created, lanesOf),
  };
  return { projectIds, summary };
}

// ---------------------------------------------------------------------------
// Changing
// ---------------------------------------------------------------------------

/**
 * The one gate every view edit passes. Today it refuses a finished workflow;
 * the workflow agent's turn adds the hold on everything that would change its
 * plan (#732 board 2c), here and nowhere else.
 */
function requireViewMayChange(workflow: Workflow): void {
  if (workflow.state === 'done') throw new WorkflowRequestError(`"${workflow.title}" is complete.`);
}

/** A planned workflow's edit: change a copy of its plan and store it (a plan change bumps the revision). */
function editDraft(homeProjectId: string, workflowId: string, edit: (draft: WorkflowDraft, workflow: Workflow) => void): void {
  const workflow = requireWorkflow(homeProjectId, workflowId);
  requireViewMayChange(workflow);
  if (workflow.state !== 'draft') throw new WorkflowRequestError(`"${workflow.title}" has started.`);
  const draft: WorkflowDraft = structuredClone(workflow.draft ?? { tasks: [], links: [] });
  edit(draft, workflow);
  new WorkflowRepository(getProjectDb(homeProjectId)).saveDraft(workflowId, draft);
  notifyWorkflowChanged(homeProjectId, workflowId);
}

function requirePlanned(draft: WorkflowDraft, key: string): WorkflowDraftTask {
  const planned = draft.tasks.find((task) => task.key === key);
  if (!planned) throw new WorkflowRequestError('That task is no longer in the plan.');
  return planned;
}

/** A started workflow's task by its view key (the task id), with the board it is on. */
function requireCreated(context: IpcContext, homeProjectId: string, workflowId: string, key: string): { projectId: string; task: Task } {
  const found = workflowTasks(context, homeProjectId, workflowId).find(({ task }) => task.id === key);
  if (!found) throw new WorkflowRequestError('That task is no longer in this workflow.');
  return found;
}

/** A task the view adds to a plan: the board's whole route, and no hand-placed spot yet. */
function plannedTask(
  fields: Omit<WorkflowDraftTask, 'route_start_swimlane_id' | 'route_last_swimlane_id' | 'skipped_swimlane_ids' | 'wait_swimlane_ids' | 'canvas_x' | 'canvas_y'>,
): WorkflowDraftTask {
  return {
    ...fields,
    route_start_swimlane_id: null,
    route_last_swimlane_id: null,
    skipped_swimlane_ids: [],
    wait_swimlane_ids: [],
    canvas_x: null,
    canvas_y: null,
  };
}

function nextPlannedKey(draft: WorkflowDraft): string {
  const used = new Set(draft.tasks.map((task) => task.key));
  let index = draft.tasks.length + 1;
  while (used.has(`task-${index}`)) index += 1;
  return `task-${index}`;
}

/** New workflow, from a To Do task (its title and description are the brief) or from nothing. */
export function createWorkflowForView(context: IpcContext, homeProjectId: string, sourceTaskId: string | null): Workflow {
  if (!sourceTaskId) return createWorkflow(homeProjectId, {});
  const db = getProjectDb(homeProjectId);
  const source = new TaskRepository(db).getById(sourceTaskId);
  if (!source || source.archived_at) throw new WorkflowRequestError('That task is no longer on the board.');
  if (isInWorkflow(source, homeProjectId)) throw new WorkflowRequestError(`#${source.display_id} is already in a workflow.`);
  const lane = safeLanes(homeProjectId).find((candidate) => candidate.id === source.swimlane_id);
  if (lane?.role !== 'todo') throw new WorkflowRequestError(`#${source.display_id} has started. Only a task in To Do can become a workflow.`);
  const brief = [source.title.trim(), source.description.trim()].filter(Boolean).join('\n\n');
  return createWorkflow(homeProjectId, { brief, sourceTaskId: source.id });
}

/** Add task: a planned task before Start; a task in To Do after, which starts when nothing it waits for is left. */
export function addViewTask(context: IpcContext, homeProjectId: string, workflowId: string, input: WorkflowTaskInput): string {
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  if (!title) throw new WorkflowRequestError('The task needs a title.');
  const projectId = resolveProjectId(context, homeProjectId, input.projectId ?? null);
  const workflow = requireWorkflow(homeProjectId, workflowId);
  requireViewMayChange(workflow);
  // What the form left out is the default: Column Settings on the board's base branch.
  const requestedSettings = parseRunSettingsInput(input);
  requireProfileOnBoard(context, projectId, requestedSettings.profile_id);
  const runSettings = mergeRunSettings(DEFAULT_RUN_SETTINGS, requestedSettings);

  if (workflow.state !== 'draft') {
    // A real task in To Do, on its own board, with the settings the form chose.
    const created = addWorkflowTask(context, homeProjectId, workflowId, {
      key: '',
      title,
      description: input.description ?? '',
      labels: input.labels ?? [],
      priority: input.priority ?? 0,
      project: projectId,
      boardId: input.boardId ?? null,
      runSettings,
    });
    return created.id;
  }

  const boardId = plannedBoardId(projectId, input.boardId, '');
  let key = '';
  editDraft(homeProjectId, workflowId, (draft) => {
    if (draft.tasks.length >= MAX_WORKFLOW_TASKS) {
      throw new WorkflowRequestError(`A workflow plans at most ${MAX_WORKFLOW_TASKS} tasks.`);
    }
    key = nextPlannedKey(draft);
    draft.tasks.push(plannedTask({
      key,
      title,
      description: input.description ?? '',
      project_id: projectId === homeProjectId ? null : projectId,
      board_id: boardId,
      existing_task_id: null,
      labels: input.labels ?? [],
      priority: input.priority ?? 0,
      plan_approval: null,
      ...runSettings,
    }));
  });
  return key;
}

/**
 * Edit a planned task (the Edit Task window before Start). A changed project
 * or board resets its route to every column there. A changed project also resets
 * its base branch and profile, which name the old one's, unless the same edit
 * sets them.
 */
export function updatePlannedTask(context: IpcContext, homeProjectId: string, workflowId: string, key: string, input: Partial<WorkflowTaskInput>): void {
  const requestedProjectId = input.projectId === undefined ? undefined : resolveProjectId(context, homeProjectId, input.projectId);
  const requestedSettings = parseRunSettingsInput(input);
  editDraft(homeProjectId, workflowId, (draft) => {
    const planned = requirePlanned(draft, key);
    if (input.title !== undefined) {
      const title = input.title.trim();
      if (!title) throw new WorkflowRequestError('The task needs a title.');
      planned.title = title;
    }
    if (input.description !== undefined) planned.description = input.description;
    if (input.labels !== undefined) planned.labels = input.labels.filter((label) => typeof label === 'string');
    if (input.priority !== undefined) planned.priority = input.priority;
    let current = runSettingsOf(planned);
    if (requestedProjectId !== undefined || input.boardId !== undefined) {
      const nextProjectId = requestedProjectId ?? planned.project_id ?? homeProjectId;
      const stored = nextProjectId === homeProjectId ? null : nextProjectId;
      const projectChanges = stored !== planned.project_id;
      const before = lanesOfPlanned(planned.project_id ?? homeProjectId, planned)[0]?.board_id;
      // No columns: the planned board was deleted, so the task goes to the home
      // board, as the form showed it.
      const keepsBoard = input.boardId === undefined && !projectChanges && before !== undefined;
      const boardId = keepsBoard ? planned.board_id : plannedBoardId(nextProjectId, input.boardId, '');
      if (projectChanges || lanesOfPlanned(nextProjectId, { board_id: boardId })[0]?.board_id !== before) {
        if (planned.existing_task_id) throw new WorkflowRequestError('A task already on a board stays on its board.');
        planned.project_id = stored;
        planned.board_id = boardId;
        planned.route_start_swimlane_id = null;
        planned.route_last_swimlane_id = null;
        planned.skipped_swimlane_ids = [];
        // Columns of the old board.
        planned.wait_swimlane_ids = [];
        // Set against the old board's plan columns: it follows the new board's.
        planned.plan_approval = null;
        if (projectChanges) current = { ...current, base_branch: null, profile_id: null };
      }
    }
    const next = mergeRunSettings(current, requestedSettings);
    if (planned.existing_task_id && hasRunSettings(next)) {
      throw new WorkflowRequestError('A task taken in from its board keeps its own base branch, worktree and agent settings.');
    }
    requireProfileOnBoard(context, planned.project_id ?? homeProjectId, requestedSettings.profile_id);
    Object.assign(planned, next);
  });
}

/** Remove: a planned task leaves the plan with its links; a created one stays on its board as an ordinary task. */
export function removeViewTask(context: IpcContext, homeProjectId: string, workflowId: string, key: string): void {
  const workflow = requireWorkflow(homeProjectId, workflowId);
  requireViewMayChange(workflow);
  if (workflow.state === 'draft') {
    editDraft(homeProjectId, workflowId, (draft) => {
      requirePlanned(draft, key);
      draft.tasks = draft.tasks.filter((task) => task.key !== key);
      draft.links = draft.links.filter((link) => link.blocker !== key && link.blocked !== key);
    });
    return;
  }
  const { projectId, task } = requireCreated(context, homeProjectId, workflowId, key);
  removeFromWorkflow(context, homeProjectId, workflowId, { task: task.id, project: projectId });
}

/** Link or unlink: `blocked` waits for `blocker` to reach Done. */
export function setViewLink(
  context: IpcContext,
  homeProjectId: string,
  workflowId: string,
  blockerKey: string,
  blockedKey: string,
  linked: boolean,
): void {
  if (blockerKey === blockedKey) throw new WorkflowRequestError(WORKFLOW_REFUSALS.selfLink);
  const workflow = requireWorkflow(homeProjectId, workflowId);
  requireViewMayChange(workflow);
  if (workflow.state === 'draft') {
    editDraft(homeProjectId, workflowId, (draft) => {
      requirePlanned(draft, blockerKey);
      const blocked = requirePlanned(draft, blockedKey);
      const exists = draft.links.some((link) => link.blocker === blockerKey && link.blocked === blockedKey);
      if (!linked) {
        draft.links = draft.links.filter((link) => !(link.blocker === blockerKey && link.blocked === blockedKey));
        return;
      }
      if (exists) return;
      const waitRefusal = plannedWaitRefusal(blocked, homeProjectId);
      if (waitRefusal) throw new WorkflowRequestError(waitRefusal);
      const asCore = draft.links.map((link) => ({ blockerTaskId: link.blocker, blockedTaskId: link.blocked }));
      if (wouldCreateCycle(asCore, blockerKey, blockedKey)) {
        throw new WorkflowRequestError(WORKFLOW_REFUSALS.loop);
      }
      draft.links.push({ blocker: blockerKey, blocked: blockedKey });
    });
    return;
  }
  const blocker = requireCreated(context, homeProjectId, workflowId, blockerKey);
  const blocked = requireCreated(context, homeProjectId, workflowId, blockedKey);
  const selectors = { blocker: blocker.task.id, blockerProject: blocker.projectId, blocked: blocked.task.id, blockedProject: blocked.projectId };
  if (linked) linkTasks(context, homeProjectId, workflowId, selectors);
  else unlinkTasks(context, homeProjectId, workflowId, selectors);
}

/**
 * Add blocker's cards from outside the workflow: a board's tasks that can
 * join it (`joinRefusal`), newest first. One board, read once.
 */
export function listJoinCandidates(context: IpcContext, homeProjectId: string, workflowId: string, boardProjectId: string): WorkflowJoinCandidate[] {
  const workflow = requireWorkflow(homeProjectId, workflowId);
  const projectId = resolveProjectId(context, homeProjectId, boardProjectId);
  const db = getExistingProjectDb(projectId);
  if (!db) return [];
  const lanes = safeLanes(projectId);
  // A draft takes a task in at Start, so a task its plan already names is not offered twice.
  const planned = new Set((workflow.draft?.tasks ?? []).map((task) => task.existing_task_id).filter(Boolean));
  const boardNameOn = boardNameReader();
  return new TaskRepository(db).list()
    .filter((task) => !planned.has(task.id) && joinRefusal(task, lanes, projectId) === null)
    .sort((first, second) => second.display_id - first.display_id)
    .map((task): WorkflowJoinCandidate => {
      const lane = lanes.find((candidate) => candidate.id === task.swimlane_id);
      return {
        projectId,
        taskId: task.id,
        displayId: task.display_id,
        title: task.title,
        place: lane?.role === 'todo' ? 'todo' : 'working',
        column: { name: lane?.name ?? '', color: lane?.color ?? null, icon: lane?.icon ?? null },
        boardName: boardNameOn(projectId, lane ? [lane] : []),
      };
    });
}

/**
 * Add blocker with a card from outside the workflow: `blockedKey` waits for
 * it, and it joins the workflow where it is. Before Start it joins the plan as
 * a task taken in at Start; after, `linkTasks` takes it in now.
 */
export function addCardBlocker(
  context: IpcContext,
  homeProjectId: string,
  workflowId: string,
  blockedKey: string,
  cardProjectId: string,
  cardTaskId: string,
): void {
  const workflow = requireWorkflow(homeProjectId, workflowId);
  requireViewMayChange(workflow);
  const projectId = resolveProjectId(context, homeProjectId, cardProjectId);
  const db = getExistingProjectDb(projectId);
  const card = db ? new TaskRepository(db).getById(cardTaskId) : undefined;
  if (!card) throw new WorkflowRequestError('That task is no longer on its board.');
  const refusal = joinRefusal(card, safeLanes(projectId), projectId);
  if (refusal) throw new WorkflowRequestError(refusal);

  if (workflow.state !== 'draft') {
    const blocked = requireCreated(context, homeProjectId, workflowId, blockedKey);
    linkTasks(context, homeProjectId, workflowId, {
      blocker: card.id,
      blockerProject: projectId,
      blocked: blocked.task.id,
      blockedProject: blocked.projectId,
    });
    return;
  }

  editDraft(homeProjectId, workflowId, (draft) => {
    const waitRefusal = plannedWaitRefusal(requirePlanned(draft, blockedKey), homeProjectId);
    if (waitRefusal) throw new WorkflowRequestError(waitRefusal);
    if (draft.tasks.some((task) => task.existing_task_id === card.id)) {
      throw new WorkflowRequestError(`#${card.display_id} is already in this plan.`);
    }
    if (draft.tasks.length >= MAX_WORKFLOW_TASKS) {
      throw new WorkflowRequestError(`A workflow plans at most ${MAX_WORKFLOW_TASKS} tasks.`);
    }
    const key = nextPlannedKey(draft);
    const boardProjectId = projectId === homeProjectId ? null : projectId;
    draft.tasks.push(plannedTask({
      key,
      title: card.title,
      description: '',
      project_id: boardProjectId,
      board_id: null,
      existing_task_id: card.id,
      labels: [],
      priority: 0,
      // Its own plan approval, read as linkTasks reads it for a card that joins after Start.
      plan_approval: plannedPlanApproval(context, homeProjectId, {
        key,
        project_id: boardProjectId,
        route_start_swimlane_id: null,
        route_last_swimlane_id: null,
        skipped_swimlane_ids: [],
        profile_id: card.profile_id,
        agent_override: card.agent_override,
      }, card.plan_approval ?? null, lanesOfTask(projectId, card)),
      ...DEFAULT_RUN_SETTINGS,
    }));
    draft.links.push({ blocker: key, blocked: blockedKey });
  });
}

/** The route switches: the task visits exactly these columns of its board. */
export function setViewRoute(context: IpcContext, homeProjectId: string, workflowId: string, key: string, swimlaneIds: string[]): void {
  const workflow = requireWorkflow(homeProjectId, workflowId);
  requireViewMayChange(workflow);
  if (workflow.state === 'draft') {
    editDraft(homeProjectId, workflowId, (draft) => {
      const planned = requirePlanned(draft, key);
      const projectId = planned.project_id ?? homeProjectId;
      const lanes = lanesOfPlanned(projectId, planned);
      const onItsBoard = plannedOnItsBoard(projectId, planned, lanes);
      const route = routeFromColumns(lanes, swimlaneIds);
      if (!route) throw new WorkflowRequestError(WORKFLOW_REFUSALS.routeEmpty);
      planned.route_start_swimlane_id = route.route_start_swimlane_id;
      planned.route_last_swimlane_id = route.route_last_swimlane_id;
      planned.skipped_swimlane_ids = route.skipped_swimlane_ids;
      // Run off clears that column's Wait.
      // One the card's new board has no column for is kept, so Start still names it.
      planned.wait_swimlane_ids = [
        ...waitsOnRoute(lanes, route, onItsBoard.planned.wait_swimlane_ids),
        ...onItsBoard.lostWaits.map((column) => column.id),
      ];
    });
    return;
  }
  const { projectId, task } = requireCreated(context, homeProjectId, workflowId, key);
  const route = routeFromColumns(lanesOfTask(projectId, task), swimlaneIds);
  if (!route) throw new WorkflowRequestError(WORKFLOW_REFUSALS.routeEmpty);
  setTaskRouteByIds(context, homeProjectId, workflowId, { taskId: task.id, projectId, route });
}

/**
 * The Wait checkboxes: the task's card stops for the user in exactly these
 * columns once their agent is done (its Asked Waits). A column that always
 * waits (a Board Wait) is not stored.
 */
export function setViewWait(context: IpcContext, homeProjectId: string, workflowId: string, key: string, swimlaneIds: string[]): void {
  if (!Array.isArray(swimlaneIds) || swimlaneIds.some((id) => typeof id !== 'string')) {
    throw new WorkflowRequestError('The columns to wait in must be a list of column ids.');
  }
  const workflow = requireWorkflow(homeProjectId, workflowId);
  requireViewMayChange(workflow);
  const waits = [...new Set(swimlaneIds)];
  if (workflow.state === 'draft') {
    editDraft(homeProjectId, workflowId, (draft) => {
      const planned = requirePlanned(draft, key);
      const projectId = planned.project_id ?? homeProjectId;
      const lanes = lanesOfPlanned(projectId, planned);
      Object.assign(planned, plannedOnItsBoard(projectId, planned, lanes).planned);
      refuseWaitIds(lanes, planned, waits, `"${planned.title}"`, '');
      // A plan step's Wait is the task's plan approval, never an Asked Wait (#1352).
      const split = splitPlanStepWaits(lanes, waits, readPlannedPlanStepIds(context, homeProjectId, planned, lanes), null, '');
      planned.wait_swimlane_ids = askedWaits(projectId, lanes, planned, split.waits);
      if (split.namesPlanStep) planned.plan_approval = plannedPlanApproval(context, homeProjectId, planned, 'manual', lanes);
    });
    return;
  }
  const { projectId, task } = requireCreated(context, homeProjectId, workflowId, key);
  setTaskWaitsByIds(context, homeProjectId, workflowId, { taskId: task.id, projectId, waits });
}

/** The task's Plan approval section: its own value, or null to follow its plan columns. */
export function setViewPlanApproval(
  context: IpcContext,
  homeProjectId: string,
  workflowId: string,
  key: string,
  planApproval: PlanApproval | null,
): void {
  const workflow = adoptLegacyPlanApproval(context, homeProjectId, requireWorkflow(homeProjectId, workflowId));
  requireViewMayChange(workflow);
  if (workflow.state === 'draft') {
    editDraft(homeProjectId, workflowId, (draft) => {
      const planned = requirePlanned(draft, key);
      planned.plan_approval = plannedPlanApproval(context, homeProjectId, planned, planApproval);
    });
    return;
  }
  const { projectId, task } = requireCreated(context, homeProjectId, workflowId, key);
  setTaskPlanApproval(context, homeProjectId, workflowId, { taskId: task.id, projectId }, planApproval);
}

/**
 * Where hands placed cards, or null to put every card back in the automatic
 * layout. Changes no plan: the revision stays (a save the workflow agent built
 * on its last read still goes through) and a task's `updated_at` stays (the
 * knowledge index does not re-read a task for a card drag).
 */
export function setViewPositions(
  context: IpcContext,
  homeProjectId: string,
  workflowId: string,
  positions: WorkflowCanvasPosition[] | null,
): void {
  const workflow = requireWorkflow(homeProjectId, workflowId);
  const byKey = new Map((positions ?? []).map((position) => [position.key, position]));
  const placeOf = (key: string): { x: number | null; y: number | null } | null => {
    if (positions === null) return { x: null, y: null };
    const position = byKey.get(key);
    if (!position || !Number.isFinite(position.x) || !Number.isFinite(position.y)) return null;
    return { x: Math.round(position.x), y: Math.round(position.y) };
  };

  if (workflow.state === 'draft') {
    const draft: WorkflowDraft = structuredClone(workflow.draft ?? { tasks: [], links: [] });
    for (const planned of draft.tasks) {
      const place = placeOf(planned.key);
      if (!place) continue;
      planned.canvas_x = place.x;
      planned.canvas_y = place.y;
    }
    new WorkflowRepository(getProjectDb(homeProjectId)).writeDraftLayout(workflowId, draft);
  } else {
    for (const { projectId, task } of workflowTasks(context, homeProjectId, workflowId)) {
      const place = placeOf(task.id);
      if (!place) continue;
      new TaskRepository(getProjectDb(projectId)).setCanvasPosition(task.id, place.x, place.y);
    }
  }
  notifyWorkflowChanged(homeProjectId, workflowId);
}
