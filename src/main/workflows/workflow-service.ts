import type Database from 'better-sqlite3';
import type {
  BoardProfile,
  PermissionMode,
  PlanApproval,
  Swimlane,
  Task,
  TaskCreateInput,
  TaskLink,
  TaskPlanApproval,
  TaskRunMode,
  TaskWorkflowMembership,
  Workflow,
  WorkflowAgentFailure,
  WorkflowDraft,
  WorkflowDraftLink,
  WorkflowDraftTask,
  WorkflowFinishedTakeIn,
  WorkflowPauseReport,
  WorkflowReopenedTask,
  WorkflowResumeReport,
  WorkflowStartedWaiter,
  WorkflowStepPlan,
  WorkflowTaskRunSettings,
} from '../../shared/types';
import { resumeBlockReasonForTask, taskSessionStatesOf } from '../../shared/sessions/session-resume-eligibility';
import { columnsOnSameBoard } from '../../shared/board/columns-on-board';
import { routeCandidates, routeColumns, taskPlace, todoColumn, doneColumn, type RouteFields } from '../../shared/workflows/workflow-route';
import { WORKFLOW_REFUSALS, workflowTaskLabel } from '../../shared/workflows/workflow-refusals';
import { DEFAULT_RUN_SETTINGS, PERMISSION_MODES, RUN_MODES, hasRunSettings, isPermissionMode, isRunMode } from '../../shared/workflows/workflow-run-settings';
import { isValidGitBranchName } from '../../shared/git/git-utils';
import { trackFeatureUsed } from '../analytics/usage';
import { getExistingProjectDb, getProjectDb } from '../db/database';
import { AutomationRunRepository } from '../db/repositories/automation-run-repository';
import { writeTransaction } from '../db/transaction';
import { TaskRepository, applyProfileExclusivity } from '../db/repositories/task-repository';
import { BoardRepository } from '../db/repositories/board-repository';
import { SwimlaneRepository } from '../db/repositories/swimlane-repository';
import { SUPERSEDED_MOVE_REASON_PREFIX, WorkflowRepository } from '../db/repositories/workflow-repository';
import { TaskLinkRepository } from '../db/repositories/task-link-repository';
import { TaskMoveRepository } from '../db/repositories/task-move-repository';
import { SessionRepository } from '../db/repositories/session-repository';
import { resolveTask } from '../agent/commands/task-resolver';
import { findProfile } from '../agent/commands/profile-commands';
import { agentRegistry } from '../agent/agent-registry';
import { validateSpawnOverrides } from '../agent/mcp-http/spawn-override-validation';
import { handleTaskMove } from '../ipc/handlers/task-move';
import { pauseTaskSession } from '../ipc/handlers/session-pause';
import { markOwnCallSession, waitForOwnAgentTurn } from '../ipc/handlers/own-call-turn-wait';
import { resumeTaskSession } from '../ipc/handlers/session-resume';
import { reconcileTaskSessionRef } from '../ipc/handlers/session-reconcile';
import { autoSpawnForTask } from '../ipc/helpers/agent-spawn';
import { notifySpawnBlocked } from '../ipc/helpers/task-git';
import { loadTaskProfile } from '../ipc/helpers/task-profile';
import { applyProfileToLane } from '../transition-engine/column-strategy';
import { isHeldPause, isHeldPauseSource } from '../transition-engine/held-pause';
import { withTaskLock } from '../ipc/task-lifecycle-lock';
import type { IpcContext } from '../ipc/ipc-context';
import { supersedeTurnEndWork } from '../automations/turn-end/turn-end-passes';
import { wouldCreateCycle } from './engine/workflow-engine-core';
import { MAX_WORKFLOW_TASKS } from './workflow-limits';
import { wakeWorkflowEngine } from './workflow-wake';
import { requestWorkflowCatchUp } from './workflow-catch-up';
import { notifyWorkflowChanged } from './workflow-changed';
import { workflowEngineReporter } from './workflow-report';
import { cancelWorkflowRecovery, forgetWorkflowRecovery } from './workflow-recovery-state';
import { announceBoardChange } from './workflow-board-announce';
import { endWorkflowAgent } from './workflow-agent';
import { hiddenBoardsOf, linkEndState, readWorkflowTasks, workflowTasks } from './workflow-tasks';
import { isInWorkflow } from './workflow-home';
import { boardNameReader, lanesOfPlanned, lanesOfTask, safeLanes } from './workflow-lanes';
import { plannedOnItsBoard } from './workflow-board-remap';
import { isNeverStarted } from './workflow-never-started';
import { pausedWorkflowTasks } from './workflow-paused-tasks';
import { isShownPausedByTasks } from '../../shared/workflows/workflow-shown-state';
import { deleteTaskWithCleanup } from '../ipc/helpers/task-delete';
import { resolveProjectContext } from '../ipc/helpers/project-repos';
import { announceTaskBoardChange } from '../ipc/helpers/task-write-announce';
import { WorkflowRequestError, requireStarted, requireWorkflow } from './workflow-requests';
import { setTaskPlanApproval } from './workflow-task-plan-approval';
import {
  askedWaits,
  boardWaitReader,
  type BoardWaitReader,
  columnPurpose,
  refuseWaitIds,
  resolveWaitNames,
  splitPlanStepWaits,
  waitsOnRoute,
} from './workflow-wait';
import {
  adoptLegacyPlanApproval,
  readPlannedPlanStepIds,
  readPlannedTaskPlan,
  readPlannedTaskPlanApproval,
  readTaskPlan,
  readTaskPlanApproval,
  readTaskPlanStepIds,
  type PlannedPlanSource,
} from '../plan-approval/workflow-plan-approval';
import { normalizeTaskPlanApproval, planStepWaitsForPerson } from '../../shared/workflows/plan-approval';

/**
 * The operations on a workflow: everything an agent (over MCP) or the
 * Workflows view does to one. Each validates everything first and writes in
 * one transaction per database, so a refused call leaves nothing half done,
 * and each answers with a sentence an agent can act on (a refusal names what
 * to fix).
 *
 * A workflow lives in its HOME project's database with its links; its tasks
 * live on their own boards. Every operation takes the home project id and
 * resolves the rest.
 */

// Re-exported where callers and tests already import them from here: the
// request checks and a board's columns moved to their own modules so the MCP
// server's task-commands.ts can use them without loading the session handlers.
export { MAX_WORKFLOW_TASKS, WorkflowRequestError, requireWorkflow, safeLanes, setTaskPlanApproval };

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

/** A column only a person moves a card out of, on a defaulted route, with what its board says it is for. */
export interface DefaultRouteGate {
  column: string;
  purpose: string;
}

export interface WorkflowTaskView {
  key: string;
  taskId: string | null;
  displayId: number | null;
  projectId: string;
  /**
   * Its project's name when that is not the workflow's own project, else null.
   * Task numbers count per project, so two projects can each have a #7.
   */
  otherProject: string | null;
  /** The board it is on, by name, when its project has several (#1075). */
  boardName?: string | null;
  title: string;
  /**
   * Where it is: a column name, or for a planned task "To Do (created at Start)",
   * or "Code Review (#921, taken in at Start)" when it takes in a board task (the
   * column that task is in now), or "an unknown column (taken in at Start)" when
   * that task's row is gone or its board cannot be read.
   */
  column: string;
  place: 'planned' | 'todo' | 'working' | 'done';
  /** The columns it visits, in order. */
  route: string[];
  /** Its Asked Waits on its route, by column name: where the user or the project asked it to wait. */
  wait: string[];
  /** Its route's Board Waits, by column name: columns whose own rows make the card always wait there. */
  boardWait: string[];
  /** Its route's plan steps where the card waits for a person to approve the plan (#1352), by column name. */
  planWait: string[];
  /**
   * For a route left at its default (no start column, nothing skipped): the
   * Board Waits on it that the task has not reached and whose board wrote a
   * purpose, with that purpose. What the save, start and add replies quote, so
   * a caller that never read the columns sees what each stop is for (#1375).
   * Empty for a route someone chose. Optional: only `readWorkflow` fills it.
   */
  defaultRouteGates?: DefaultRouteGate[];
  /** Keys of the tasks it waits for. */
  waitsFor: string[];
  /** How it runs: the planned task's settings before Start, the task row's after. */
  runSettings: WorkflowTaskRunSettings;
  /** The name of its Board Profile on its board, when it rides one that still exists. */
  profileName: string | null;
  /** Why its running workflow stalled on it, while that holds; null otherwise. */
  stalled: string | null;
  /** Its plan approval and where it comes from; null when its route has no plan column. */
  planApproval: TaskPlanApproval | null;
  /**
   * What it carries (a legacy whole-workflow value until that is adopted),
   * even on a route with no plan column, which `planApproval` cannot show. A
   * plan read and saved back sends it, so a save does not drop it.
   */
  ownPlanApproval: PlanApproval | null;
}

/**
 * Why a running workflow is stalled on each of its tasks, read from each
 * board's run log once (`listStalledTasks`), so the mark survives a restart
 * and an automatic pause. A paused or finished workflow shows no stall: its
 * state says what it is doing.
 */
export function stallReader(workflow: Workflow): (projectId: string, task: Pick<Task, 'id'>) => string | null {
  const byProject = new Map<string, Map<string, string>>();
  return (projectId, task) => {
    if (workflow.state !== 'running') return null;
    let stalls = byProject.get(projectId);
    if (!stalls) {
      try {
        const db = getExistingProjectDb(projectId);
        stalls = db ? new AutomationRunRepository(db).listStalledTasks() : new Map<string, string>();
      } catch (error) {
        // A board whose run log cannot be read shows no stall: a stalled task loses its
        // mark in the Workflows view, the picker and an agent's read of the workflow.
        workflowEngineReporter.report(error, { tags: { stage: 'stalls_read' } });
        stalls = new Map<string, string>();
      }
      byProject.set(projectId, stalls);
    }
    return stalls.get(task.id) ?? null;
  };
}

export interface WorkflowView {
  workflow: Workflow;
  homeProjectId: string;
  tasks: WorkflowTaskView[];
  /** Projects holding its tasks that are hidden because their SSH host was removed. Those tasks are not in `tasks`. */
  hiddenBoards: string[];
}

/**
 * A project's database, tasks and every board's columns. The id can come from a plan, which
 * outlives a board that is deleted later, so the read never creates the
 * database again; Start refuses such a board by name before it gets here.
 */
function projectRepos(projectId: string): { db: Database.Database; tasks: TaskRepository; lanes: Swimlane[] } {
  const db = getExistingProjectDb(projectId);
  if (!db) throw new WorkflowRequestError('That board is no longer in Kangentic.');
  return { db, tasks: new TaskRepository(db), lanes: new SwimlaneRepository(db).listAll() };
}

export { workflowTasks };

/**
 * Why a board task cannot join a workflow, or null when it can. Any task not
 * yet in Done can join, in To Do or already started: a link or a plan's
 * existingTask takes it in where it is, and from then on the workflow drives
 * it as it drives every task it holds. One in Done or the archive has nothing
 * left to run, and one already in a workflow belongs to that one.
 */
export function joinRefusal(task: Task, lanes: Swimlane[], projectId: string): string | null {
  const label = `#${task.display_id}`;
  if (isDoneOrArchived(task, lanes)) return WORKFLOW_REFUSALS.cannotJoinDone(label);
  if (isInWorkflow(task, projectId)) return WORKFLOW_REFUSALS.inAnotherWorkflow(label);
  const boardLanes = columnsOnSameBoard(lanes, task.swimlane_id);
  if (!todoColumn(boardLanes) || !doneColumn(boardLanes)) return `${label} is on a board with no To Do or no Done column, which a workflow needs.`;
  return null;
}

/**
 * Whether a task a plan takes in finished before Start: it is in Done or the
 * archive and belongs to no other workflow. Start alone asks this. Save, a
 * link and Add blocker refuse a Done task through `joinRefusal`, since there a
 * person is choosing one. At Start the plan already chose it, and it did the
 * work on its own route, so it joins as finished instead of failing the plan.
 * One that finished in another workflow stays that workflow's.
 */
function finishedTakeIn(task: Task, lanes: Swimlane[], projectId: string): boolean {
  return isDoneOrArchived(task, lanes) && !isInWorkflow(task, projectId);
}

/** Whether a task is in its board's Done column or the archive, which the engine reads as finished. */
function isDoneOrArchived(task: Task, lanes: Swimlane[]): boolean {
  const lane = lanes.find((candidate) => candidate.id === task.swimlane_id);
  return Boolean(task.archived_at) || lane?.role === 'done';
}

/**
 * Why a started task a plan takes in cannot have this route, or null when it
 * can: the column it is in must be on it. A route that ends before that
 * column, starts after it, or skips it would leave the step check to move the
 * task on from a column its route never visits.
 */
function startedRouteRefusal(
  task: Task,
  lanes: Swimlane[],
  route: Pick<Task, 'route_start_swimlane_id' | 'route_last_swimlane_id' | 'skipped_swimlane_ids'>,
): string | null {
  const lane = lanes.find((candidate) => candidate.id === task.swimlane_id);
  if (!lane || lane.role === 'todo' || lane.role === 'done') return null;
  if (routeColumns(columnsOnSameBoard(lanes, lane.id), route).some((column) => column.id === lane.id)) return null;
  return `#${task.display_id} is in ${lane.name}, so its route must include ${lane.name}.`;
}

/**
 * Why a person cannot draw a link that makes a planned task wait, or null when
 * they can, as for a task Start creates and one that is gone. Only a task in To
 * Do waits, and the view resets none. A plan an agent saves may link one that
 * has started, which Start resets (`startedWaiters`).
 */
export function plannedWaitRefusal(planned: WorkflowDraftTask, homeProjectId: string): string | null {
  if (!planned.existing_task_id) return null;
  const projectId = planned.project_id ?? homeProjectId;
  const task = boardTask(projectId, planned.existing_task_id);
  const lane = task && safeLanes(projectId).find((candidate) => candidate.id === task.swimlane_id);
  return !task || lane?.role === 'todo' ? null : WORKFLOW_REFUSALS.cannotWait(`#${task.display_id}`);
}

/**
 * The started tasks a plan takes in that wait for a task not yet finished.
 * Only a task in To Do can wait, so Start resets each of these there, once its
 * caller has confirmed it (#1431).
 */
export function startedWaiters(homeProjectId: string, draft: WorkflowDraft): WorkflowStartedWaiter[] {
  // Every view refresh reads this, so each board's columns are read once.
  const lanesByProject = new Map<string, Swimlane[]>();
  const lanesOf = (projectId: string): Swimlane[] => {
    const lanes = lanesByProject.get(projectId) ?? safeLanes(projectId);
    lanesByProject.set(projectId, lanes);
    return lanes;
  };
  const takenIn = new Map(draft.tasks.map((planned) => {
    const projectId = planned.project_id ?? homeProjectId;
    const task = planned.existing_task_id ? boardTask(projectId, planned.existing_task_id) : null;
    return [planned.key, task && { projectId, task, place: placeOf({ projectId, task, lanes: lanesOf(projectId) }) }];
  }));
  return draft.tasks.flatMap((planned): WorkflowStartedWaiter[] => {
    const waiter = takenIn.get(planned.key);
    if (waiter?.place !== 'working') return [];
    if (!draft.links.some((link) => link.blocked === planned.key && takenIn.get(link.blocker)?.place !== 'done')) return [];
    return [{ projectId: waiter.projectId, taskId: waiter.task.id, displayId: waiter.task.display_id }];
  });
}

export function readWorkflow(context: IpcContext, homeProjectId: string, workflowId: string): WorkflowView {
  const workflow = adoptLegacyPlanApproval(context, homeProjectId, requireWorkflow(homeProjectId, workflowId));
  // Asked once per task and once per link, of a few projects: each one's name
  // is read from the projects table once.
  const projectNames = new Map<string, string>();
  const otherProjectOf = (projectId: string): string | null => {
    if (projectId === homeProjectId) return null;
    let name = projectNames.get(projectId);
    if (name === undefined) {
      name = projectNameOrId(context, projectId);
      projectNames.set(projectId, name);
    }
    return name;
  };
  // Each column's turn-end rows are read once for every task on its board.
  const readBoard = boardWaitReader();
  const boardNameOn = boardNameReader();
  if (workflow.state === 'draft') {
    const draft = workflow.draft ?? { tasks: [], links: [] };
    const tasks = draft.tasks.map((stored): WorkflowTaskView => {
      const projectId = stored.project_id ?? homeProjectId;
      const lanes = lanesOfPlanned(projectId, stored);
      const { planned } = plannedOnItsBoard(projectId, stored, lanes);
      // A task taken in at Start is named, so the read shows the take-in held.
      const takenIn = planned.existing_task_id ? boardTask(projectId, planned.existing_task_id) : null;
      const takenInLane = takenIn ? lanes.find((lane) => lane.id === takenIn.swimlane_id) ?? null : null;
      let column = 'To Do (created at Start)';
      if (takenIn) {
        column = `${takenInLane?.name ?? 'its column'} (#${takenIn.display_id}, taken in at Start)`;
      } else if (planned.existing_task_id) column = 'an unknown column (taken in at Start)';
      const { planApproval, planSteps } = readPlannedTaskPlan(context, homeProjectId, planned, workflow.plan_approval, lanes);
      const route = routeOfDraft(planned);
      const routeLanes = routeColumns(lanes, route);
      const waits = waitNamesOf(readBoard, projectId, lanes, route, planned.wait_swimlane_ids, planSteps, planApproval);
      return {
        key: planned.key,
        taskId: planned.existing_task_id,
        displayId: takenIn?.display_id ?? null,
        projectId,
        otherProject: otherProjectOf(projectId),
        boardName: boardNameOn(projectId, lanes),
        title: planned.title,
        column,
        place: 'planned',
        route: routeLanes.map((lane) => lane.name),
        ...waits,
        // A take-in counts from the column it is in now; a new task has reached none.
        defaultRouteGates: defaultRouteGatesOf(route, routeLanes, waits.boardWait, takenInLane),
        waitsFor: draft.links.filter((link) => link.blocked === planned.key).map((link) => link.blocker),
        runSettings: runSettingsOf(planned),
        profileName: profileNameOn(context, projectId, planned.profile_id),
        stalled: null,
        planApproval,
        ownPlanApproval: planned.plan_approval ?? workflow.plan_approval,
      };
    });
    return { workflow, homeProjectId, tasks, hiddenBoards: [] };
  }

  const { tasks: created, unreadProjectIds, hiddenTasks } = readWorkflowTasks(context, homeProjectId, workflowId);
  const present = new Set(created.map(({ task }) => task.id));
  const links = new TaskLinkRepository(getProjectDb(homeProjectId)).listForWorkflow(workflowId);
  // A blocker on another board is named with its board, since its number alone
  // can match a task on this one. One the read could not find is named by its
  // board when it still holds (its project would not open), and left out when
  // it is provably gone, since the engine drops that link.
  const blockerKeys = (link: TaskLink): string[] => {
    const entry = created.find((candidate) => candidate.task.id === link.blocker_task_id);
    if (entry) {
      const otherProject = otherProjectOf(entry.projectId);
      return [otherProject === null ? `#${entry.task.display_id}` : `#${entry.task.display_id} on "${otherProject}"`];
    }
    const blocker = { projectId: link.blocker_project_id, taskId: link.blocker_task_id };
    if (linkEndState(context, blocker, workflowId, present, unreadProjectIds) === 'gone') return [];
    const hiddenProject = hiddenTasks.find((candidate) => candidate.projectId === link.blocker_project_id)?.projectName;
    return [`a task on "${otherProjectOf(link.blocker_project_id) ?? hiddenProject ?? 'this board'}" that could not be read`];
  };
  const stallOf = stallReader(workflow);
  const tasks = created.map(({ projectId, task }): WorkflowTaskView => {
    const lanes = lanesOfTask(projectId, task);
    const lane = lanes.find((candidate) => candidate.id === task.swimlane_id);
    const place = task.archived_at || lane?.role === 'done' ? 'done' : lane?.role === 'todo' ? 'todo' : 'working';
    const { planApproval, planSteps } = readTaskPlan(context, projectId, task, workflow.plan_approval, lanes);
    const waits = waitNamesOf(readBoard, projectId, lanes, task, task.wait_swimlane_ids, planSteps, planApproval);
    const routeLanes = routeColumns(lanes, task);
    return {
      key: `#${task.display_id}`,
      taskId: task.id,
      displayId: task.display_id,
      projectId,
      otherProject: otherProjectOf(projectId),
      boardName: boardNameOn(projectId, lanes),
      title: task.title,
      column: lane?.name ?? 'an unknown column',
      place,
      route: routeLanes.map((candidate) => candidate.name),
      ...waits,
      // An archived task can sit in any column, so Done is read from its place, not its lane.
      defaultRouteGates: place === 'done' ? [] : defaultRouteGatesOf(task, routeLanes, waits.boardWait, lane ?? null),
      waitsFor: links.filter((link) => link.blocked_task_id === task.id).flatMap(blockerKeys),
      runSettings: runSettingsOf(task),
      profileName: profileNameOn(context, projectId, task.profile_id),
      stalled: place === 'done' ? null : stallOf(projectId, task),
      planApproval,
      ownPlanApproval: task.plan_approval ?? workflow.plan_approval,
    };
  });
  return { workflow, homeProjectId, tasks, hiddenBoards: hiddenBoardsOf(hiddenTasks) };
}

/** How a task in another project names that project: by name, or by id when the project is gone. */
function projectNameOrId(context: IpcContext, projectId: string): string {
  return context.projectRepo.getById(projectId)?.name ?? projectId;
}

/** A task on a board, or null when the board or the task is gone. The read never creates a database. */
function boardTask(projectId: string, taskId: string): Task | null {
  try {
    const db = getExistingProjectDb(projectId);
    return db ? new TaskRepository(db).getById(taskId) ?? null : null;
  } catch (error) {
    // The plan read then names a task taken in at Start without its number, so an agent
    // or a person cannot tell which board task the plan holds.
    workflowEngineReporter.report(error, { tags: { stage: 'take_in_read' } });
    return null;
  }
}

/** The run settings of a planned task or a task row, and nothing else of it. */
export function runSettingsOf(source: WorkflowTaskRunSettings): WorkflowTaskRunSettings {
  return {
    base_branch: source.base_branch,
    use_worktree: source.use_worktree,
    run_mode: source.run_mode,
    profile_id: source.profile_id,
    agent_override: source.agent_override,
    model_override: source.model_override,
    effort_override: source.effort_override,
    permission_mode: source.permission_mode,
  };
}

/** A board's Board Profiles, or none when its project or config cannot be read. */
function boardProfilesOf(context: IpcContext, projectId: string): BoardProfile[] {
  try {
    const projectPath = context.projectRepo.getById(projectId)?.path;
    return projectPath ? context.boardConfigManager.getBoardProfiles(projectPath) : [];
  } catch {
    // report-ok: a project or board config that cannot be read lists no profiles, so no
    // profile is named and a set is refused where the user sees it.
    return [];
  }
}

function profileNameOn(context: IpcContext, projectId: string, profileId: string | null): string | null {
  if (!profileId) return null;
  return boardProfilesOf(context, projectId).find((profile) => profile.id === profileId)?.name ?? null;
}

/**
 * A task's Asked Waits, its route's Board Waits, and its plan steps that wait
 * for a person to approve the plan, as column names in route order. A plan
 * step's Wait is its plan approval (#1352), so it is never an Asked Wait.
 */
function waitNamesOf(
  readBoard: BoardWaitReader,
  projectId: string,
  lanes: Swimlane[],
  route: RouteFields,
  waitIds: readonly string[],
  planSteps: ReadonlyMap<string, WorkflowStepPlan>,
  planApproval: TaskPlanApproval | null,
): { wait: string[]; boardWait: string[]; planWait: string[] } {
  const onRoute = routeColumns(lanes, route);
  const asked = new Set(waitsOnRoute(lanes, route, waitIds));
  const board = readBoard(projectId, lanes, route);
  // A route with a plan step always has a plan approval; the inspector reads a missing one as Manual too.
  const value = planApproval?.value ?? 'manual';
  const planWaits = (laneId: string): boolean => {
    const plan = planSteps.get(laneId);
    return plan !== undefined && planStepWaitsForPerson(plan, value);
  };
  return {
    wait: onRoute.filter((lane) => asked.has(lane.id) && !board.has(lane.id) && !planSteps.has(lane.id)).map((lane) => lane.name),
    boardWait: onRoute.filter((lane) => board.has(lane.id)).map((lane) => lane.name),
    planWait: onRoute.filter((lane) => !board.has(lane.id) && planWaits(lane.id)).map((lane) => lane.name),
  };
}

/**
 * A defaulted route's Board Waits the task has not reached, each with its
 * board's purpose (`WorkflowTaskView.defaultRouteGates`). A route is defaulted
 * when nobody set its start column or skipped a column: those are what keep a
 * column off it. A gate with no purpose is left out, since the Waits clause
 * already names it and there is nothing to judge the task against.
 * `currentLane` is the column the task is in, or null for one not on a board
 * yet. A gate is ahead when it comes after that column on the board, as
 * `nextOnRoute` reads it: from To Do every gate is ahead, from Done none is,
 * and a column off the route (past its last) has passed the ones before it.
 */
function defaultRouteGatesOf(
  route: RouteFields,
  routeLanes: readonly Swimlane[],
  boardWait: readonly string[],
  currentLane: Pick<Swimlane, 'position' | 'role'> | null,
): DefaultRouteGate[] {
  if (route.route_start_swimlane_id !== null || route.skipped_swimlane_ids.length > 0) return [];
  if (currentLane?.role === 'done') return [];
  const isAhead = (lane: Swimlane): boolean =>
    currentLane === null || currentLane.role === 'todo' || lane.position > currentLane.position;
  return routeLanes.flatMap((lane) => {
    if (!isAhead(lane) || !boardWait.includes(lane.name)) return [];
    const purpose = columnPurpose(lane);
    return purpose ? [{ column: lane.name, purpose }] : [];
  });
}

function routeOfDraft(planned: WorkflowDraftTask): Pick<Task, 'route_start_swimlane_id' | 'route_last_swimlane_id' | 'skipped_swimlane_ids'> {
  return {
    route_start_swimlane_id: planned.route_start_swimlane_id,
    route_last_swimlane_id: planned.route_last_swimlane_id,
    skipped_swimlane_ids: planned.skipped_swimlane_ids,
  };
}

// ---------------------------------------------------------------------------
// Creating and planning
// ---------------------------------------------------------------------------

export function createWorkflow(
  homeProjectId: string,
  input: { title?: string | null; brief?: string | null; sourceTaskId?: string | null },
): Workflow {
  const created = new WorkflowRepository(getProjectDb(homeProjectId)).create(input);
  notifyWorkflowChanged(homeProjectId, created.id);
  return created;
}

/** One planned task as a caller writes it: columns and projects by NAME. */
export interface PlannedTaskInput {
  key: string;
  title: string;
  description?: string | null;
  /** A registered project's name or id; omitted is the workflow's home project. */
  project?: string | null;
  /**
   * The id of the board of that project it goes on, already chosen; omitted is
   * the project's home board. With `existingTask` it has to be the board that task is on.
   */
  boardId?: string | null;
  /** A board task to take in at Start (its number or id), instead of creating one. */
  existingTask?: string | null;
  /** The first column of its route (a name); omitted is the first after To Do. */
  routeStart?: string | null;
  /** The last column of its route (a name); omitted is the one before Done. */
  routeLast?: string | null;
  /** Columns inside the route to skip, by name. */
  skip?: string[] | null;
  /** Its Asked Waits, by column name (#1333). A column that always waits may be listed; it is not stored. */
  wait?: string[] | null;
  labels?: string[] | null;
  priority?: number | null;
  /** The branch its worktree is cut from; omitted is the board's base branch. */
  baseBranch?: string | null;
  /** Worktree (true) or the project folder (false); omitted is the project's setting. */
  useWorktree?: boolean | null;
  /** Column Settings (the default) or Agent Override. A pin below implies Agent Override. */
  runMode?: TaskRunMode | null;
  /** A Board Profile on its board, by name or id; Column Settings only. */
  profile?: string | null;
  agentOverride?: string | null;
  modelOverride?: string | null;
  effortOverride?: string | null;
  permissionMode?: PermissionMode | null;
  /**
   * Its own plan approval; null or omitted follows its plan columns. The
   * columns' own value is stored as nothing (`normalizeTaskPlanApproval`).
   */
  planApproval?: PlanApproval | null;
}

export interface PlanInput {
  title?: string | null;
  tasks: PlannedTaskInput[];
  /** "blocked waits for blocker", by key. */
  links: Array<{ blocker: string; blocked: string }>;
  /** The revision the caller read; a save over a newer one is refused. */
  revision?: number | null;
}

export function resolveProjectId(context: IpcContext, homeProjectId: string, selector: string | null | undefined): string {
  if (!selector || !selector.trim()) return homeProjectId;
  const wanted = selector.trim().toLowerCase();
  const project = context.projectRepo.list().find(
    (candidate) => candidate.id === selector.trim() || candidate.name.trim().toLowerCase() === wanted,
  );
  if (!project) {
    const names = context.projectRepo.list().map((candidate) => candidate.name).join(', ');
    throw new WorkflowRequestError(`No project named "${selector}". Projects: ${names}.`);
  }
  return project.id;
}

function routeColumnId(lanes: Swimlane[], name: string | null | undefined, field: string, taskLabel: string): string | null {
  if (!name || !name.trim()) return null;
  const candidates = routeCandidates(lanes);
  const wanted = name.trim().toLowerCase();
  const lane = candidates.find((candidate) => candidate.name.trim().toLowerCase() === wanted);
  if (!lane) {
    throw new WorkflowRequestError(
      `${taskLabel}: ${field} "${name}" is not a column a route can use. Use one of: ${candidates.map((candidate) => candidate.name).join(', ')}.`,
    );
  }
  return lane.id;
}

/**
 * Refuse a route that starts after it ends. An empty route sends a task
 * straight to Done when its blockers clear, with no agent having worked it,
 * so every writer of a route checks this, not only the plan.
 */
function refuseReversedRoute(lanes: Swimlane[], routeStart: string | null, routeLast: string | null, taskLabel: string): void {
  if (!routeStart || !routeLast) return;
  const candidates = routeCandidates(lanes);
  if (candidates.findIndex((lane) => lane.id === routeStart) > candidates.findIndex((lane) => lane.id === routeLast)) {
    throw new WorkflowRequestError(`${taskLabel}: routeStart comes after routeLast on this board.`);
  }
}

/** The text labels of an agent's input, dropping anything that is not text. */
function textLabels(labels: unknown): string[] {
  return Array.isArray(labels) ? labels.filter((label): label is string => typeof label === 'string') : [];
}

// ---------------------------------------------------------------------------
// A planned task's run settings
// ---------------------------------------------------------------------------

/**
 * Lay requested run settings over current ones by the task row's own rule
 * (`applyProfileExclusivity`): a profile clears the four pins and means Column
 * Settings, a pin or Agent Override clears the profile, and Column Settings
 * clears the pins. `requested` holds only what the caller set.
 */
export function mergeRunSettings(current: WorkflowTaskRunSettings, requested: Partial<WorkflowTaskRunSettings>): WorkflowTaskRunSettings {
  const next: WorkflowTaskRunSettings = { ...current, ...requested };
  return { ...next, ...applyProfileExclusivity(next, requested) };
}

/** Run settings as `TaskRepository.create` takes them, so a created task carries exactly what was planned. */
export function runSettingsCreateInput(
  settings: WorkflowTaskRunSettings,
): Pick<TaskCreateInput, 'baseBranch' | 'useWorktree' | 'run_mode' | 'profile_id' | 'agent_override' | 'model_override' | 'effort_override' | 'permission_mode'> {
  return {
    // Absent, not empty: no base branch is the board's, which the task row stores as null.
    ...(settings.base_branch ? { baseBranch: settings.base_branch } : {}),
    useWorktree: settings.use_worktree === null ? null : settings.use_worktree === 1,
    run_mode: settings.run_mode,
    profile_id: settings.profile_id,
    agent_override: settings.agent_override,
    model_override: settings.model_override,
    effort_override: settings.effort_override,
    permission_mode: settings.permission_mode,
  };
}

/** A text setting as stored: trimmed, and blank is unset. */
function settingText(value: string | null | undefined): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function requireRegisteredAgent(agent: string | null, prefix: string): void {
  if (agent && !agentRegistry.has(agent)) {
    throw new WorkflowRequestError(`${prefix}agentOverride "${agent}" is not a registered agent. Valid values: ${agentRegistry.list().join(', ')}.`);
  }
}

function requireBranchName(branch: string | null, prefix: string): void {
  if (branch && !isValidGitBranchName(branch)) {
    throw new WorkflowRequestError(`${prefix}baseBranch "${branch}" is not a valid git branch name.`);
  }
}

/** A Board Profile on the task's own board, by name or id, else a refusal that names that board's profiles. */
function resolvePlannedProfile(context: IpcContext, projectId: string, selector: string, prefix: string): string {
  const profiles = boardProfilesOf(context, projectId);
  const match = findProfile(profiles, selector);
  if (match) return match.id;
  const names = profiles.map((profile) => profile.name).join(', ') || '(none defined)';
  throw new WorkflowRequestError(
    `${prefix}no Board Profile matches "${selector}" on that task's board. Its profiles: ${names}. Omit profile to use Default (every column uses its own settings).`,
  );
}

/**
 * A planned task's run settings from an agent's save: checked, its profile
 * found on the task's own board, and laid over the defaults, so what was left
 * out is Column Settings on the board's base branch. Model and effort are
 * checked against the agent's CLI by the command handler, which can wait for it.
 */
function resolvePlannedRunSettings(context: IpcContext, projectId: string, entry: PlannedTaskInput, prefix: string): WorkflowTaskRunSettings {
  const agentOverride = settingText(entry.agentOverride);
  const modelOverride = settingText(entry.modelOverride);
  const effortOverride = settingText(entry.effortOverride);
  const permissionMode = entry.permissionMode ?? null;
  const profileSelector = settingText(entry.profile);
  const runMode = entry.runMode ?? null;
  if (runMode !== null && !isRunMode(runMode)) {
    throw new WorkflowRequestError(`${prefix}runMode "${String(runMode)}" is not valid. Valid values: ${RUN_MODES.join(', ')}.`);
  }
  if (permissionMode !== null && !isPermissionMode(permissionMode)) {
    throw new WorkflowRequestError(`${prefix}permissionMode "${String(permissionMode)}" is not valid. Valid values: ${PERMISSION_MODES.join(', ')}.`);
  }
  const pinned = agentOverride !== null || modelOverride !== null || effortOverride !== null || permissionMode !== null;
  // Refused rather than resolved, as kangentic_create_task refuses them: the
  // exclusivity rule would quietly keep one half of what was asked for.
  if (profileSelector && (pinned || runMode === 'agent_override')) {
    throw new WorkflowRequestError(
      `${prefix}pass either profile (Column Settings, which change per column as the task moves) or the agentOverride, modelOverride, effortOverride and permissionMode pins (Agent Override, one set for the whole task), not both.`,
    );
  }
  if (runMode === 'column_settings' && pinned) {
    throw new WorkflowRequestError(
      `${prefix}the agentOverride, modelOverride, effortOverride and permissionMode pins mean runMode "agent_override". Drop runMode "column_settings", or drop the pins.`,
    );
  }
  requireRegisteredAgent(agentOverride, prefix);
  const baseBranch = settingText(entry.baseBranch);
  requireBranchName(baseBranch, prefix);
  const requested: Partial<WorkflowTaskRunSettings> = {
    base_branch: baseBranch,
    use_worktree: entry.useWorktree === true ? 1 : entry.useWorktree === false ? 0 : null,
    profile_id: profileSelector ? resolvePlannedProfile(context, projectId, profileSelector, prefix) : null,
    agent_override: agentOverride,
    model_override: modelOverride,
    effort_override: effortOverride,
    permission_mode: permissionMode,
  };
  if (runMode !== null) requested.run_mode = runMode;
  return mergeRunSettings(DEFAULT_RUN_SETTINGS, requested);
}

type RunSettingsTextField = 'base_branch' | 'profile_id' | 'agent_override' | 'model_override' | 'effort_override';
const RUN_SETTINGS_TEXT_FIELDS: readonly RunSettingsTextField[] = ['base_branch', 'profile_id', 'agent_override', 'model_override', 'effort_override'];

/**
 * The run settings a Workflows view edit sets (`WorkflowTaskInput`), checked,
 * since a type is not a guarantee over IPC. Only the fields present come back,
 * so an edit that leaves one out leaves it as it is.
 */
export function parseRunSettingsInput(input: Readonly<Partial<Record<keyof WorkflowTaskRunSettings, unknown>>>): Partial<WorkflowTaskRunSettings> {
  const parsed: Partial<WorkflowTaskRunSettings> = {};
  for (const field of RUN_SETTINGS_TEXT_FIELDS) {
    const value = input[field];
    if (value === undefined) continue;
    if (value !== null && typeof value !== 'string') throw new WorkflowRequestError(`${field} must be text.`);
    parsed[field] = settingText(value);
  }
  const useWorktree = input.use_worktree;
  if (useWorktree !== undefined) {
    if (useWorktree !== null && useWorktree !== 0 && useWorktree !== 1) throw new WorkflowRequestError('use_worktree must be 1, 0 or null.');
    parsed.use_worktree = useWorktree === 1 ? 1 : useWorktree === 0 ? 0 : null;
  }
  if (input.run_mode !== undefined) {
    if (!isRunMode(input.run_mode)) throw new WorkflowRequestError(`run_mode must be one of: ${RUN_MODES.join(', ')}.`);
    parsed.run_mode = input.run_mode;
  }
  if (input.permission_mode !== undefined) {
    if (input.permission_mode !== null && !isPermissionMode(input.permission_mode)) {
      throw new WorkflowRequestError(`permission_mode must be one of: ${PERMISSION_MODES.join(', ')}.`);
    }
    parsed.permission_mode = isPermissionMode(input.permission_mode) ? input.permission_mode : null;
  }
  requireRegisteredAgent(parsed.agent_override ?? null, '');
  requireBranchName(parsed.base_branch ?? null, '');
  return parsed;
}

/**
 * Check each planned task's model and effort against what its agent's CLI
 * offers, as `kangentic_create_task` does, so a typo is refused at the save
 * rather than failing when the task first runs. The agent is the task's
 * override, else its To Do column's, else its project's default. An agent that
 * lists nothing, or a probe that does not answer in time, accepts the value.
 */
export async function checkPlannedModels(context: IpcContext, homeProjectId: string, tasks: readonly PlannedTaskInput[]): Promise<void> {
  for (const [index, entry] of tasks.entries()) {
    await checkPlannedModel(context, homeProjectId, entry, `Task ${index + 1}${entry.key ? ` ("${entry.key}")` : ''}`);
  }
}

/**
 * The board a planned task is stored on: null in a project with one board, so
 * its plans stay what they were. Refuses a board the project does not have.
 */
export function plannedBoardId(projectId: string, boardId: string | null | undefined, label: string): string | null {
  const boards = new BoardRepository(projectRepos(projectId).db).list();
  if (boardId && !boards.some((board) => board.id === boardId)) {
    throw new WorkflowRequestError(`${label}That board is no longer in the project.`);
  }
  return boards.length === 1 ? null : boardId ?? boards.find((board) => board.is_home)?.id ?? null;
}

/** One task's model and effort, checked as `checkPlannedModels` checks each; a refusal starts with `label`. */
export async function checkPlannedModel(context: IpcContext, homeProjectId: string, entry: PlannedTaskInput, label: string): Promise<void> {
  const modelOverride = settingText(entry.modelOverride);
  const effortOverride = settingText(entry.effortOverride);
  if (!modelOverride && !effortOverride) return;
  const projectId = resolveProjectId(context, homeProjectId, entry.project);
  let cliPathOverrides: Record<string, string | null | undefined> = {};
  let discoveredModelsByAgent: Record<string, string[]> = {};
  try {
    const config = context.configManager.load();
    cliPathOverrides = config.agent?.cliPaths ?? {};
    discoveredModelsByAgent = config.discoveredModelsByAgent ?? {};
  } catch {
    // report-ok: an unreadable config checks against the default CLI paths, and a typo that
    // passes then fails when its task first runs.
  }
  const rejection = await validateSpawnOverrides({
    agentOverride: settingText(entry.agentOverride),
    modelOverride,
    effortOverride,
    laneAgentOverride: todoColumn(lanesOfPlanned(projectId, { board_id: entry.boardId ?? null }))?.agent_override ?? null,
    projectDefaultAgent: context.projectRepo.getById(projectId)?.default_agent ?? null,
    cliPathOverrides,
    discoveredModelsByAgent,
  });
  if (rejection) throw new WorkflowRequestError(`${label}: ${rejection}`);
}

/** A profile the view set must be on the task's own board: one from another board would silently run Default. */
export function requireProfileOnBoard(context: IpcContext, projectId: string, profileId: string | null | undefined): void {
  if (!profileId) return;
  if (boardProfilesOf(context, projectId).some((profile) => profile.id === profileId)) return;
  const name = context.projectRepo.getById(projectId)?.name ?? 'that';
  throw new WorkflowRequestError(`That profile is not on the ${name} board. Choose one of its profiles, or Default.`);
}

/**
 * Validate and store a not-started workflow's plan, replacing what it held.
 * Every problem is found before anything is written.
 */
export function savePlan(context: IpcContext, homeProjectId: string, workflowId: string, input: PlanInput): Workflow {
  // A legacy whole-workflow value lands on the planned tasks first, so a save
  // built on a read that printed it per task keeps it. It moves no revision.
  const workflow = adoptLegacyPlanApproval(context, homeProjectId, requireWorkflow(homeProjectId, workflowId));
  if (workflow.state !== 'draft') {
    throw new WorkflowRequestError(
      `"${workflow.title}" has started, so its plan is its tasks now. Change it with kangentic_add_workflow_task, kangentic_link_workflow_tasks, kangentic_set_task_route or kangentic_remove_from_workflow.`,
    );
  }
  if (input.revision != null && input.revision !== workflow.revision) {
    throw new WorkflowRequestError(
      `"${workflow.title}" changed since you read it (revision ${workflow.revision}, you sent ${input.revision}). Read it again with kangentic_get_workflow and apply your change to what is there now.`,
    );
  }
  const draft = validatePlan(context, homeProjectId, workflow.draft, input);
  const db = getProjectDb(homeProjectId);
  const repository = new WorkflowRepository(db);
  const saved = repository.saveDraft(workflowId, draft, {
    title: input.title ?? null,
    expectedRevision: input.revision ?? null,
  });
  notifyWorkflowChanged(homeProjectId, workflowId);
  return saved;
}

/**
 * A new workflow and its first plan, for `kangentic_save_workflow` without a
 * `workflow`. The plan is checked before the workflow exists, and the two are
 * written in one transaction, so a refused save leaves no empty workflow
 * behind for the user to find in the picker.
 */
export function createWorkflowWithPlan(
  context: IpcContext,
  homeProjectId: string,
  workflowInput: { brief?: string | null },
  input: PlanInput,
): Workflow {
  const draft = validatePlan(context, homeProjectId, null, input);
  const db = getProjectDb(homeProjectId);
  const repository = new WorkflowRepository(db);
  const saved = writeTransaction(db, () => {
    const created = repository.create({ title: input.title ?? null, brief: workflowInput.brief ?? null });
    return repository.saveDraft(created.id, draft, { title: input.title ?? null });
  })();
  notifyWorkflowChanged(homeProjectId, saved.id);
  return saved;
}

/**
 * A plan as a draft, checked: the planned tasks with their boards, routes and
 * run settings resolved, and the links. Writes nothing. `previous` is the
 * draft it replaces, whose hand-placed card positions carry over.
 */
function validatePlan(context: IpcContext, homeProjectId: string, previous: WorkflowDraft | null, input: PlanInput): WorkflowDraft {
  if (!Array.isArray(input.tasks)) throw new WorkflowRequestError('tasks must be a list.');
  if (input.tasks.length > MAX_WORKFLOW_TASKS) {
    throw new WorkflowRequestError(`A workflow plans at most ${MAX_WORKFLOW_TASKS} tasks; this one has ${input.tasks.length}.`);
  }

  const keys = new Set<string>();
  const takenExisting = new Set<string>();
  // The tasks that wait for another. A started one is reset to To Do at Start,
  // so its route need not hold the column it is in now.
  const waitingKeys = new Set((Array.isArray(input.links) ? input.links : []).map((link) => link?.blocked));
  const readBoard = boardWaitReader();
  const planned: WorkflowDraftTask[] = input.tasks.map((entry, index) => {
    const label = `Task ${index + 1}${typeof entry?.key === 'string' ? ` ("${entry.key}")` : ''}`;
    if (!entry || typeof entry.key !== 'string' || !entry.key.trim()) throw new WorkflowRequestError(`${label} needs a key.`);
    const key = entry.key.trim();
    if (keys.has(key)) throw new WorkflowRequestError(`Two tasks share the key "${key}". Keys must be unique.`);
    keys.add(key);
    if (typeof entry.title !== 'string' || !entry.title.trim()) throw new WorkflowRequestError(`${label} needs a title.`);

    const projectId = resolveProjectId(context, homeProjectId, entry.project);
    const { tasks } = projectRepos(projectId);

    const existing = entry.existingTask ? resolveTask(tasks, String(entry.existingTask)) : undefined;
    if (entry.existingTask && !existing) throw new WorkflowRequestError(`${label}: no task "${entry.existingTask}" on that board.`);
    const boardId = existing ? null : plannedBoardId(projectId, entry.boardId, `${label}: `);
    const lanes = lanesOfPlanned(projectId, { board_id: boardId, existing_task_id: existing?.id });
    if (existing) {
      if (entry.boardId && lanes[0]?.board_id !== entry.boardId) {
        throw new WorkflowRequestError(`${label}: #${existing.display_id} is on another board, and a task taken in stays where it is. Leave \`board\` out.`);
      }
      const refusal = joinRefusal(existing, lanes, projectId);
      if (refusal) throw new WorkflowRequestError(`${label}: ${refusal}`);
      if (takenExisting.has(existing.id)) throw new WorkflowRequestError(`${label}: #${existing.display_id} is in the plan twice.`);
      takenExisting.add(existing.id);
    }
    const existingTaskId = existing?.id ?? null;

    const routeStart = routeColumnId(lanes, entry.routeStart, 'routeStart', label);
    const routeLast = routeColumnId(lanes, entry.routeLast, 'routeLast', label);
    const skipped = (entry.skip ?? []).map((name) => routeColumnId(lanes, name, 'skip', label)!).filter(Boolean);
    refuseReversedRoute(lanes, routeStart, routeLast, label);
    if (existing && !waitingKeys.has(key)) {
      const routeRefusal = startedRouteRefusal(existing, lanes, { route_start_swimlane_id: routeStart, route_last_swimlane_id: routeLast, skipped_swimlane_ids: skipped });
      if (routeRefusal) throw new WorkflowRequestError(`${label}: ${routeRefusal}`);
    }

    const plannedRoute = { route_start_swimlane_id: routeStart, route_last_swimlane_id: routeLast, skipped_swimlane_ids: skipped };
    const namedWaits = resolveWaitNames(lanes, plannedRoute, entry.wait ?? [], `"${key}"`, `${label}: `);

    const runSettings = resolvePlannedRunSettings(context, projectId, entry, `${label}: `);
    // A task taken in keeps the settings it has on its board; Start only adds it to the workflow.
    if (existingTaskId && hasRunSettings(runSettings)) {
      throw new WorkflowRequestError(
        `${label}: a task taken in with existingTask keeps its own base branch, worktree and agent settings. Drop baseBranch, useWorktree, runMode, profile and the overrides from it.`,
      );
    }

    const source: PlannedPlanSource = {
      key,
      project_id: projectId === homeProjectId ? null : projectId,
      board_id: boardId,
      route_start_swimlane_id: routeStart,
      route_last_swimlane_id: routeLast,
      skipped_swimlane_ids: [...new Set(skipped)],
      profile_id: runSettings.profile_id,
      agent_override: runSettings.agent_override,
    };
    // A plan step named in wait is manual plan approval, not an Asked Wait (#1352).
    const split = splitPlanStepWaits(lanes, namedWaits, readPlannedPlanStepIds(context, homeProjectId, source, lanes), entry.planApproval ?? null, `${label}: `);
    const waits = askedWaits(projectId, lanes, plannedRoute, split.waits, readBoard);
    return {
      ...source,
      board_id: boardId,
      title: entry.title.trim(),
      description: typeof entry.description === 'string' ? entry.description : '',
      existing_task_id: existingTaskId,
      wait_swimlane_ids: waits,
      labels: textLabels(entry.labels),
      priority: typeof entry.priority === 'number' ? entry.priority : 0,
      canvas_x: null,
      canvas_y: null,
      // The columns' own value is stored as nothing, so the task keeps following
      // them. A route with no plan column keeps the value as given: it decides
      // nothing until the route gains one.
      plan_approval: plannedPlanApproval(context, homeProjectId, source, split.planApproval, lanes),
      ...runSettings,
    };
  });

  // Keep where a hand placed each card when the agent saves again.
  const previousByKey = new Map((previous?.tasks ?? []).map((task) => [task.key, task]));
  for (const task of planned) {
    const before = previousByKey.get(task.key);
    if (before) {
      task.canvas_x = before.canvas_x;
      task.canvas_y = before.canvas_y;
    }
  }

  if (!Array.isArray(input.links)) throw new WorkflowRequestError('links must be a list (an empty one for none).');
  const links: WorkflowDraftLink[] = [];
  for (const link of input.links) {
    if (!link || typeof link.blocker !== 'string' || typeof link.blocked !== 'string') {
      throw new WorkflowRequestError('Each link needs a blocker key and a blocked key.');
    }
    if (!keys.has(link.blocker)) throw new WorkflowRequestError(`A link names "${link.blocker}", which is not a task key in this plan.`);
    if (!keys.has(link.blocked)) throw new WorkflowRequestError(`A link names "${link.blocked}", which is not a task key in this plan.`);
    if (links.some((existing) => existing.blocker === link.blocker && existing.blocked === link.blocked)) continue;
    const asCore = links.map((existing) => ({ blockerTaskId: existing.blocker, blockedTaskId: existing.blocked }));
    if (wouldCreateCycle(asCore, link.blocker, link.blocked)) {
      throw new WorkflowRequestError(`Linking "${link.blocked}" to wait for "${link.blocker}" closes a loop. A workflow's links cannot go in a circle.`);
    }
    links.push({ blocker: link.blocker, blocked: link.blocked });
  }

  return { tasks: planned, links };
}

// ---------------------------------------------------------------------------
// Starting
// ---------------------------------------------------------------------------

export interface StartResult {
  workflow: Workflow;
  createdCount: number;
  /** The links Start wrote: a planned link whose waiting end had already finished is dropped. */
  linkCount: number;
  supersededSource: number | null;
  /** Taken-in tasks already in Done or archived, which joined as finished. */
  countedFinished: WorkflowFinishedTakeIn[];
}

/** A plan Start can go ahead with. */
interface StartPlan {
  workflow: Workflow;
  draft: WorkflowDraft;
  /** Its tasks, by board. */
  byProject: Map<string, WorkflowDraftTask[]>;
  /** Taken-in tasks already finished, by key, which join as finished. */
  finishedKeys: Set<string>;
  countedFinished: WorkflowFinishedTakeIn[];
  /** The started tasks it has to reset to To Do first. */
  resets: WorkflowStartedWaiter[];
}

/**
 * Check a plan against its boards as they are now, and say what Start would
 * do. Throws a refusal naming what to fix. It writes nothing but the move of an
 * older plan's approval onto its tasks (`adoptLegacyPlanApproval`).
 */
export function planStart(context: IpcContext, homeProjectId: string, workflowId: string): StartPlan {
  // A legacy whole-workflow value lands on the planned tasks first, so the
  // tasks Start creates carry it.
  const workflow = adoptLegacyPlanApproval(context, homeProjectId, requireWorkflow(homeProjectId, workflowId));
  if (workflow.state !== 'draft') throw new WorkflowRequestError(`"${workflow.title}" has already started.`);
  const draft = workflow.draft ?? { tasks: [], links: [] };
  if (draft.tasks.length === 0) throw new WorkflowRequestError(`"${workflow.title}" has no tasks yet. Save a plan with kangentic_save_workflow first.`);

  // Re-check everything the plan assumed, now: a board task it takes in may
  // have moved since the plan was saved.
  const byProject = new Map<string, WorkflowDraftTask[]>();
  const resets = startedWaiters(homeProjectId, draft);
  // A taken-in task that reached Done since the plan was saved joins as finished.
  const finishedKeys = new Set<string>();
  const countedFinished: WorkflowFinishedTakeIn[] = [];
  for (const stored of draft.tasks) {
    const projectId = stored.project_id ?? homeProjectId;
    // A plan outlives a board deleted after it was saved. Checked against the
    // registry, not the file, so a file a failed delete left behind gets no tasks.
    if (!context.projectRepo.getById(projectId)) {
      throw new WorkflowRequestError(`"${stored.title}" goes on a board that is no longer in Kangentic. Save the plan again without it.`);
    }
    const { tasks } = projectRepos(projectId);
    const lanes = lanesOfPlanned(projectId, stored);
    const { planned, lostWaits } = plannedOnItsBoard(projectId, stored, lanes);
    if (planned.board_id && !new BoardRepository(getProjectDb(projectId)).getById(planned.board_id)) {
      throw new WorkflowRequestError(`"${planned.title}" goes on a board its project no longer has. Save the plan again with one it has.`);
    }
    if (!todoColumn(lanes) || !doneColumn(lanes)) {
      throw new WorkflowRequestError(`"${planned.title}" goes on a board with no To Do or no Done column, which a workflow needs.`);
    }
    if (planned.existing_task_id) {
      const existing = tasks.getById(planned.existing_task_id);
      if (!existing) {
        throw new WorkflowRequestError(`"${planned.title}" takes in a board task that is gone. Save the plan again without it.`);
      }
      if (finishedTakeIn(existing, lanes, projectId)) {
        // It did the plan's work on its own route. It joins in Done, which the
        // engine reads as finished, so no route or wait check applies to it.
        finishedKeys.add(planned.key);
        countedFinished.push({ projectId, taskId: existing.id, displayId: existing.display_id });
        const group = byProject.get(projectId) ?? [];
        group.push(planned);
        byProject.set(projectId, group);
        continue;
      }
      // Done or archived here means it finished in another workflow. It is refused for
      // that, not for being done: `joinRefusal` names Done first, which reads as the case Start allows.
      const refusal = isDoneOrArchived(existing, lanes)
        ? WORKFLOW_REFUSALS.inAnotherWorkflow(`#${existing.display_id}`)
        : joinRefusal(existing, lanes, projectId);
      if (refusal) throw new WorkflowRequestError(`"${planned.title}" takes in a board task that can no longer join: ${refusal} Save the plan again without it.`);
      // It may have moved on since the plan was saved. One Start resets begins its route over.
      const routeRefusal = resets.some((reset) => reset.taskId === existing.id)
        ? null
        : startedRouteRefusal(existing, lanes, routeOfDraft(planned));
      if (routeRefusal) throw new WorkflowRequestError(`"${planned.title}": ${routeRefusal} Save the plan again with a route that does.`);
      // Its card moved to another board since the plan was saved.
      if (lostWaits.length > 0) {
        throw new WorkflowRequestError(WORKFLOW_REFUSALS.waitNotOnBoard(workflowTaskLabel(existing.display_id, existing.title), lostWaits[0].name));
      }
    }
    const group = byProject.get(projectId) ?? [];
    group.push(planned);
    byProject.set(projectId, group);
  }
  if (finishedKeys.size === draft.tasks.length) {
    throw new WorkflowRequestError(`"${workflow.title}" has nothing left to run: every task it takes in is already done. Save a plan with a task that still has work to do.`);
  }
  return { workflow, draft, byProject, finishedKeys, countedFinished, resets };
}

/**
 * Start a planned workflow: create its tasks in To Do on their boards (or take
 * in the board tasks it named), write its links, and let the engine start what
 * has nothing to wait for. The task it was made from moves to Done.
 *
 * `resetTaskIds` names the started tasks the caller confirmed resetting
 * (`startedWaiters`). One it left out refuses the Start, before any is reset.
 */
export async function startWorkflow(
  context: IpcContext,
  homeProjectId: string,
  workflowId: string,
  options: { resetTaskIds?: readonly string[] } = {},
): Promise<StartResult> {
  const { workflow, draft, byProject, finishedKeys, countedFinished, resets } = planStart(context, homeProjectId, workflowId);
  if (resets.length > 0) {
    if (resets.some((reset) => !options.resetTaskIds?.includes(reset.taskId))) {
      const labels = resets.map((reset) => `#${reset.displayId}`).join(', ');
      throw new WorkflowRequestError(`Starting "${workflow.title}" resets ${labels}. Start it again to confirm.`);
    }
    return resetThenStart(context, homeProjectId, workflow, resets);
  }

  // Create, one transaction per board. Start is not one transaction: a board's
  // tasks and the home database's links and state are separate files, which no
  // single transaction spans. A write that fails after an earlier board
  // committed (a later board, or the home write) undoes what those boards
  // hold, so the workflow stays a draft that a retry of Start can start: a
  // taken-in task still a member would fail the re-check above, and a created
  // one would be created twice. Every write is local SQLite and the re-checks
  // have run, so getting here needs a disk failure.
  const idByKey = new Map<string, { projectId: string; taskId: string }>();
  const committed: StartBoardWrite[] = [];
  let linkCount = 0;
  try {
    for (const [projectId, plannedTasks] of byProject) {
      const { db, tasks } = projectRepos(projectId);
      const written: StartBoardWrite = { projectId, createdTaskIds: [], takenInTaskIds: [] };
      writeTransaction(db, () => {
        for (const planned of plannedTasks) {
          const membership = {
            workflow_id: workflow.id,
            workflow_project_id: homeProjectId,
            route_start_swimlane_id: planned.route_start_swimlane_id,
            route_last_swimlane_id: planned.route_last_swimlane_id,
            skipped_swimlane_ids: planned.skipped_swimlane_ids,
            wait_swimlane_ids: planned.wait_swimlane_ids,
            canvas_x: planned.canvas_x,
            canvas_y: planned.canvas_y,
            plan_approval: planned.plan_approval,
          };
          if (planned.existing_task_id) {
            tasks.setWorkflowMembership(planned.existing_task_id, membership);
            idByKey.set(planned.key, { projectId, taskId: planned.existing_task_id });
            written.takenInTaskIds.push(planned.existing_task_id);
          } else {
            const created = tasks.create({
              title: planned.title,
              description: planned.description,
              // Checked above: every board a plan names has a To Do.
              swimlane_id: todoColumn(lanesOfPlanned(projectId, planned))!.id,
              labels: planned.labels,
              priority: planned.priority,
              // Base branch, Worktree or Project, and Column Settings or Agent Override, as planned.
              ...runSettingsCreateInput(planned),
              workflow: membership,
            });
            idByKey.set(planned.key, { projectId, taskId: created.id });
            written.createdTaskIds.push(created.id);
          }
        }
      })();
      // Only once the board's transaction has committed: one that threw rolled itself back.
      committed.push(written);
    }

    // Links and the state, in the home database.
    const homeDb = getProjectDb(homeProjectId);
    const linkRepository = new TaskLinkRepository(homeDb);
    writeTransaction(homeDb, () => {
      for (const link of draft.links) {
        // A task that finished without waiting has nothing to wait for now.
        // Where it is the blocker the link stays, and holds nothing.
        if (finishedKeys.has(link.blocked)) continue;
        const blocker = idByKey.get(link.blocker);
        const blocked = idByKey.get(link.blocked);
        if (!blocker || !blocked) continue;
        linkRepository.insert({
          workflow_id: workflow.id,
          blocker_project_id: blocker.projectId,
          blocker_task_id: blocker.taskId,
          blocked_project_id: blocked.projectId,
          blocked_task_id: blocked.taskId,
        });
        linkCount += 1;
      }
      new WorkflowRepository(homeDb).markStarted(workflow.id);
    })();
  } catch (error) {
    undoStartWrites(committed);
    throw error;
  }

  for (const projectId of byProject.keys()) announceBoardChange(context, projectId);

  // The task it was made from is superseded, unless the plan took it in. The
  // workflow has started by now, so a failed supersede leaves the source in To
  // Do and never fails Start: the engine still has to wake for the new tasks.
  let supersededSource: number | null = null;
  const takenIn = new Set(draft.tasks.map((task) => task.existing_task_id).filter(Boolean));
  if (workflow.source_task_id && !takenIn.has(workflow.source_task_id)) {
    try {
      supersededSource = await supersedeSourceTask(context, homeProjectId, workflow);
    } catch (error) {
      // The task the workflow replaced stays in To Do beside the tasks made from it, with
      // no "Superseded by" line, so the same work can be started twice.
      workflowEngineReporter.report(error, { tags: { stage: 'start_done_move' } });
      console.error(`[WORKFLOW] Started ${workflowId.slice(0, 8)}, but could not move its source task to Done:`, error);
    }
  }

  // The page and an agent's kangentic_start_workflow both start here.
  trackFeatureUsed('workflow');
  wakeWorkflowEngine();
  notifyWorkflowChanged(homeProjectId, workflowId);
  return {
    workflow: requireWorkflow(homeProjectId, workflowId),
    createdCount: draft.tasks.filter((task) => !task.existing_task_id).length,
    linkCount,
    supersededSource,
    countedFinished,
  };
}

/**
 * Reset the started tasks that wait for another to To Do, then start. Before
 * they join, since a workflow's lock would hold them. The Start after checks
 * everything again, because the resets take a while, and refuses a task that
 * started again meanwhile.
 */
async function resetThenStart(
  context: IpcContext,
  homeProjectId: string,
  workflow: Workflow,
  resets: readonly WorkflowStartedWaiter[],
): Promise<StartResult> {
  const done: string[] = [];
  try {
    for (const { projectId, taskId, displayId } of resets) {
      const { tasks, lanes } = projectRepos(projectId);
      const todo = todoColumn(columnsOnSameBoard(lanes, tasks.getById(taskId)?.swimlane_id));
      if (!todo) throw new WorkflowRequestError(`#${displayId}'s board has no To Do column.`);
      const { projectPath } = resolveProjectContext(context, projectId);
      await handleTaskMove(context, { taskId, targetSwimlaneId: todo.id }, 'workflow', projectId, projectPath, {
        moveReason: `Reset to wait in ${workflow.title}`,
      });
      done.push(`#${displayId}`);
    }
    return await startWorkflow(context, homeProjectId, workflow.id);
  } catch (error) {
    if (done.length === 0) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`${reason} Already reset to To Do: ${done.join(', ')}.`, { cause: error });
  }
}

/** What Start wrote to one board, committed. */
interface StartBoardWrite {
  projectId: string;
  createdTaskIds: string[];
  takenInTaskIds: string[];
}

/**
 * Take back what a Start that failed part way had committed to its boards:
 * the tasks it created are deleted, and the board tasks it took in leave the
 * workflow. Best effort, and it never throws: the failure that got here may be
 * the disk under one of these boards too, and that error is the one to report.
 */
function undoStartWrites(committed: ReadonlyArray<StartBoardWrite>): void {
  for (const { projectId, createdTaskIds, takenInTaskIds } of committed) {
    try {
      const { db, tasks } = projectRepos(projectId);
      writeTransaction(db, () => {
        for (const taskId of takenInTaskIds) tasks.setWorkflowMembership(taskId, null);
      })();
      for (const taskId of createdTaskIds) tasks.delete(taskId);
    } catch (undoError) {
      // The board keeps tasks of a workflow that never started: created ones nobody
      // planned to keep, and taken-in ones that a retry of Start then refuses.
      workflowEngineReporter.report(undoError, { tags: { stage: 'start_undo' } });
      console.error(`[WORKFLOW] Could not undo a failed Start on project ${projectId.slice(0, 8)}:`, undoError);
    }
  }
}

async function supersedeSourceTask(context: IpcContext, homeProjectId: string, workflow: Workflow): Promise<number | null> {
  const { tasks, lanes } = projectRepos(homeProjectId);
  const source = workflow.source_task_id ? tasks.getById(workflow.source_task_id) : undefined;
  if (!source || source.archived_at) return null;
  // Only a source still in To Do: one that started meanwhile is real work.
  if (lanes.find((lane) => lane.id === source.swimlane_id)?.role !== 'todo') return null;
  const done = doneColumn(columnsOnSameBoard(lanes, source.swimlane_id));
  if (!done) return null;
  const projectPath = context.projectRepo.getById(homeProjectId)?.path ?? null;
  await handleTaskMove(
    context,
    { taskId: source.id, targetSwimlaneId: done.id },
    'workflow',
    homeProjectId,
    projectPath,
    // The Done row's "Superseded by" line finds this move by its prefix
    // (`WorkflowRepository.listSupersessions`).
    { moveReason: `${SUPERSEDED_MOVE_REASON_PREFIX}${workflow.title}` },
  );
  return source.display_id;
}

/**
 * Every board holding a task of the workflow hears that its cards changed,
 * for a change that writes no task row: a pause, a resume, a rename. Each card
 * carries its workflow's state and name (its lock, its strip), and a paired
 * phone redraws them only on a board event.
 */
function announceWorkflowBoards(context: IpcContext, homeProjectId: string, workflowId: string): void {
  const projects = new Set(workflowTasks(context, homeProjectId, workflowId).map(({ projectId }) => projectId));
  for (const projectId of projects) announceBoardChange(context, projectId);
}

// ---------------------------------------------------------------------------
// Running
// ---------------------------------------------------------------------------

/**
 * Pause every task's agent at once, a held task's included: the workflow is
 * set down, and its agents stop holding memory. The workflow then starts,
 * judges and nudges nothing until Resume. A person may still resume one card's
 * agent or move a card by hand, and that card runs its column's automations as
 * any card does (docs/user-guide/workflows.md, "Pausing").
 *
 * `source` names who asked, for the log line: a pause that worked used to
 * leave no trace at all.
 *
 * `callerSessionId` is the session of an agent that asked for the pause. When
 * it is a member's live session, that one member pauses only once the caller's
 * turn ends (`pauseOwnSessionAfterTurn`), after this returns, so the call and
 * its reply reach the agent's own conversation. Paused at once, Claude exits
 * without writing them, and after a Resume the agent pauses its workflow again.
 * `callerPausesAfterTurn` says it happened, for the reply.
 */
export async function pauseWorkflow(
  context: IpcContext,
  homeProjectId: string,
  workflowId: string,
  source: string,
  options: { callerSessionId?: string | null; reopenedTasks?: WorkflowReopenedTask[] } = {},
): Promise<{ workflow: Workflow; callerPausesAfterTurn: boolean } & WorkflowPauseReport> {
  const workflow = requireWorkflow(homeProjectId, workflowId);
  if (workflow.state !== 'running') throw new WorkflowRequestError(`"${workflow.title}" is ${describeState(workflow)}, so there is nothing to pause.`);
  // A reopen's pause stores its tasks in the same write as the state, so two
  // reopens racing each other cannot both pause, and the wait is never missing
  // from a paused row (`pauseForReopen`).
  const reopenedTasks = options.reopenedTasks ?? [];
  new WorkflowRepository(getProjectDb(homeProjectId)).setState(workflowId, 'paused', reopenedTasks);
  // The reopened tasks are the person's: their agents come back with the move
  // out of Done, so the pause leaves them alone.
  const exceptTaskIds = new Set(reopenedTasks.map((entry) => entry.taskId));
  // Before the sessions suspend: a pending nudge must not land on a paused workflow.
  cancelWorkflowRecovery(workflowId);
  // The header flips to Resume at once; the sessions suspend after.
  notifyWorkflowChanged(homeProjectId, workflowId);
  announceWorkflowBoards(context, homeProjectId, workflowId);
  const members = workflowTasks(context, homeProjectId, workflowId).filter(({ task }) => !exceptTaskIds.has(task.id));
  // A turn that ended just before the Pause may still be running its column's
  // rows (a Condition check, a Move to column) or a step check: stop them, so
  // no row moves a card on and starts the next column's agent.
  for (const { task } of members) supersedeTurnEndWork(task.id);
  // The member whose live session asked for this pause, if any.
  const callerSessionId = options.callerSessionId ?? null;
  const callerMember = callerSessionId
    ? members.find(({ task }) => task.session_id === callerSessionId)
    : undefined;
  // Every other task, with or without a session pointer: the pause's own
  // reconcile re-links a live agent whose pointer was lost, and answers
  // `not-live` cheaply for the rest. It also cancels a start or a resume still
  // in flight.
  const outcomes = await Promise.allSettled(
    // The caller counts as paused here: its pause is queued for its turn end.
    members.map(({ projectId, task }) => (callerMember?.task.id === task.id
      ? Promise.resolve('paused' as const)
      : pauseTaskSession(context, task.id, { projectId }))),
  );
  if (callerMember && callerSessionId) {
    pauseOwnSessionAfterTurn(context, homeProjectId, workflowId, callerMember, callerSessionId);
  }
  const report: WorkflowPauseReport = { paused: 0, notLive: 0, failed: [] };
  outcomes.forEach((outcome, index) => {
    const { projectId, task } = members[index];
    if (outcome.status === 'rejected') {
      console.warn(`[WORKFLOW] Could not pause #${task.display_id}:`, outcome.reason);
      report.failed.push({ projectId, taskId: task.id, displayId: task.display_id });
    } else if (outcome.value === 'paused') {
      report.paused += 1;
    } else {
      report.notLive += 1;
    }
  });
  console.log(
    `[WORKFLOW] Paused "${workflow.title}" from ${source}: ${report.paused} ${plural(report.paused, 'agent')} paused,`
    + ` ${report.notLive} ${plural(report.notLive, 'task')} had no live agent, ${failureSummary(report.failed)}`,
  );
  return { workflow: requireWorkflow(homeProjectId, workflowId), callerPausesAfterTurn: callerMember !== undefined, ...report };
}

/**
 * Pause the session that paused its own workflow, once the turn that made the
 * call ends. Marked until then (`markOwnCallSession`), so that turn's end runs
 * none of the column's rows, arms no recovery and raises no idle notice: the
 * workflow is paused, and a Move to column row would send the card on. Nothing
 * waits on it. A Resume that lands first leaves the agent working.
 */
function pauseOwnSessionAfterTurn(
  context: IpcContext,
  homeProjectId: string,
  workflowId: string,
  member: { projectId: string; task: Task },
  sessionId: string,
): void {
  const release = markOwnCallSession(sessionId);
  void (async () => {
    try {
      await waitForOwnAgentTurn(context.sessionManager, sessionId, 'paused its own workflow');
      if (new WorkflowRepository(getProjectDb(homeProjectId)).getById(workflowId)?.state !== 'paused') return;
      // Only the session that made the call: the task may have a newer one by now.
      const outcome = await pauseTaskSession(context, member.task.id, {
        projectId: member.projectId,
        stillEligible: (liveSession) => liveSession.id === sessionId,
      });
      if (outcome === 'declined') {
        console.log(`[WORKFLOW] #${member.task.display_id} runs a newer session than the one that paused its workflow; left it running.`);
      }
    } catch (error) {
      // The workflow reads Paused while the agent that paused it keeps running, and
      // nothing waits on this pause to say so.
      workflowEngineReporter.report(error, { tags: { stage: 'pause_member' } });
      console.warn(`[WORKFLOW] Could not pause #${member.task.display_id} after its own pause call:`, error);
    } finally {
      release();
    }
  })();
}

type ResumeOutcome = 'resumed' | 'started' | 'alreadyRunning' | 'skipped';

/**
 * Whether a running workflow is shown Paused because its tasks paused
 * (`isShownPausedByTasks`): at least one working task, and every one of them
 * has an agent a person or the idle timeout paused. The counts are read the
 * way the list's summary reads them, and the rule is the list's own.
 */
function isShownPausedByItsTasks(context: IpcContext, homeProjectId: string, workflow: Workflow): boolean {
  const members = workflowTasks(context, homeProjectId, workflow.id);
  const lanesByProject = new Map<string, Swimlane[]>();
  const lanesOf = (projectId: string): Swimlane[] => {
    let lanes = lanesByProject.get(projectId);
    if (!lanes) {
      lanes = safeLanes(projectId);
      lanesByProject.set(projectId, lanes);
    }
    return lanes;
  };
  const inProgressCount = members.filter(({ projectId, task }) => taskPlace(lanesOf(projectId), task) === 'working').length;
  return isShownPausedByTasks({ workflow, inProgressCount, pausedTasks: pausedWorkflowTasks(context, members, lanesOf) });
}

/**
 * Bring back every agent its Pause stopped, each in the column it is in now,
 * and start one for a task in an agent column that has none: the workflow
 * reads the board as it is, so a card a person moved on or finished while it
 * was paused is picked up from there. A card waiting in a column that starts no
 * agent keeps waiting, unless a pause stopped its agent. A held task's paused
 * agent comes back too, still held; a held task with no agent gets none, since
 * the workflow starts nothing for a task it does not drive.
 */
export async function resumeWorkflow(
  context: IpcContext,
  homeProjectId: string,
  workflowId: string,
  source: string,
): Promise<{ workflow: Workflow } & WorkflowResumeReport> {
  const workflow = requireWorkflow(homeProjectId, workflowId);
  // A running workflow whose every working task a person or the idle timeout
  // paused is shown Paused, and its Resume wakes those agents.
  const shownPaused = workflow.state === 'running' && isShownPausedByItsTasks(context, homeProjectId, workflow);
  if (workflow.state !== 'paused' && !shownPaused) throw new WorkflowRequestError(`"${workflow.title}" is ${describeState(workflow)}, not paused.`);
  // Its tasks there cannot run, and running without them could finish it with them undone.
  const hiddenBoards = hiddenBoardsOf(readWorkflowTasks(context, homeProjectId, workflowId).hiddenTasks);
  if (hiddenBoards.length > 0) throw new WorkflowRequestError(WORKFLOW_REFUSALS.hiddenBoard(workflow.title, hiddenBoards.join(', ')));
  if (!shownPaused) new WorkflowRepository(getProjectDb(homeProjectId)).setState(workflowId, 'running');
  notifyWorkflowChanged(homeProjectId, workflowId);
  announceWorkflowBoards(context, homeProjectId, workflowId);
  const members = workflowTasks(context, homeProjectId, workflowId);
  const outcomes = await Promise.allSettled(
    members.map(({ projectId, task }) => bringBackTaskAgent(context, projectId, task)),
  );
  const report: WorkflowResumeReport = { resumed: 0, started: 0, alreadyRunning: 0, failed: [] };
  outcomes.forEach((outcome, index) => {
    const { projectId, task } = members[index];
    if (outcome.status === 'rejected') {
      console.warn(`[WORKFLOW] Could not resume #${task.display_id}:`, outcome.reason);
      report.failed.push({ projectId, taskId: task.id, displayId: task.display_id });
    } else if (outcome.value !== 'skipped') {
      report[outcome.value] += 1;
    }
  });
  console.log(
    `[WORKFLOW] Resumed "${workflow.title}" from ${source}: ${report.resumed} resumed, ${report.started} started,`
    + ` ${report.alreadyRunning} already running, ${failureSummary(report.failed)}`,
  );
  // Resume is also the user's way to retry a start that keeps failing.
  wakeWorkflowEngine(workflowId);
  return { workflow: requireWorkflow(homeProjectId, workflowId), ...report };
}

/**
 * One task's part of Resume. Decided under the task lock, because the
 * reconcile writes: it clears a pointer at an exited row, so the start below is
 * not refused by a stale one. The lock is released before the resume or start,
 * since each takes its own (`withTaskLock` is not reentrant) and re-checks.
 */
async function bringBackTaskAgent(context: IpcContext, projectId: string, task: Task): Promise<ResumeOutcome> {
  // To Do waits for the engine, and Done is finished. Asked of the list's task
  // row first, so the many tasks there cost no lock, then of the task row the
  // reconcile reads under it. Both ask this one read of the columns.
  const lanes = safeLanes(projectId);
  const workingColumn = (swimlaneId: string): Swimlane | null => {
    const lane = lanes.find((candidate) => candidate.id === swimlaneId);
    return lane && lane.role !== 'todo' && lane.role !== 'done' ? lane : null;
  };
  if (task.archived_at || !workingColumn(task.swimlane_id)) return 'skipped';
  const decision = await withTaskLock(task.id, async () => {
    const { task: current, liveSession } = reconcileTaskSessionRef(context, projectId, task.id);
    if (liveSession) return { kind: 'live' as const, liveSession };
    const lane = workingColumn(current.swimlane_id);
    if (current.archived_at || !lane) return { kind: 'skip' as const };
    const latest = new SessionRepository(getProjectDb(projectId)).getLatestForTask(task.id);
    const taskSessions = context.sessionManager.listSessions().filter((session) => session.taskId === task.id);
    const pausedSessionId = taskSessionStatesOf(taskSessions).pausedSessionIdByTaskId.get(task.id);
    // The column's own auto_spawn, through the task's Board Profile, as the
    // start below reads it. A column that starts an agent resumes a suspended
    // session or starts one. One that does not brings back only what a pause stopped.
    const projectPath = context.projectRepo.getById(projectId)?.path ?? null;
    if (applyProfileToLane(lane, loadTaskProfile(context, current, projectPath))?.auto_spawn) {
      return pausedSessionId !== undefined || latest?.status === 'suspended'
        ? { kind: 'resume' as const }
        : { kind: 'start' as const, laneId: lane.id };
    }
    // A column that starts no agent, such as a human gate. The move into it suspends
    // the card's session too (#1345), so only one a pause stopped comes back. A
    // suspended record says which.
    if (latest?.status === 'suspended') return { kind: isHeldPause(latest) ? 'resume' as const : 'skip' as const };
    // Otherwise the registry row says, as after a Pause that came before the agent's
    // session id was captured. There is no conversation to go back to then, so a
    // session from before the card came here stays down: its Resume would open a
    // fresh agent. The move also leaves the row of a kept start it ended (`endKeptFreshStart`).
    const pausedBy = taskSessions.find((session) => session.id === pausedSessionId)?.suspendedBy;
    const enteredAt = new TaskMoveRepository(getProjectDb(projectId)).visitStartedAt(task.id, lane.id);
    const startedBeforeEntry = Boolean(latest && enteredAt && latest.started_at < enteredAt);
    return { kind: isHeldPauseSource(pausedBy) && !startedBeforeEntry ? 'resume' as const : 'skip' as const };
  });
  switch (decision.kind) {
    case 'live':
      // Left running, never restarted. A person may have worked it to the end
      // of its column while the workflow was paused: judge the reply it left,
      // so the card moves on from where it is.
      requestWorkflowCatchUp(context, decision.liveSession);
      return 'alreadyRunning';
    case 'skip':
      return 'skipped';
    case 'resume': {
      // An auto_spawn=false column included, for an agent a pause stopped: one a
      // person resumed in a human gate comes back there.
      // The phone's failure hook, since nobody awaits this resume's rejection
      // in a toast: a failed one shows the desktop's spawn-blocked notice.
      try {
        const session = await resumeTaskSession(context, task.id, {
          projectId,
          onFailed: (step, error, failedTask) => notifySpawnBlocked(context, failedTask, step, error, projectId, 'workflow'),
        });
        // Null: a newer resume, a pause or a reset took the task over.
        return session ? 'resumed' : 'skipped';
      } catch (error) {
        // A refusal is a person's answer, not a failure: the card left for To
        // Do or Done, or was archived or deleted, after the decision above.
        // The resume shows no notice for one, and neither does the report.
        if (resumeNowRefused(projectId, task.id)) return 'skipped';
        throw error;
      }
    }
    case 'start':
      // Not an explicit start: the column's own (profile-folded) auto_spawn
      // decides again under its lock, and a held pause stays held. It runs the
      // column's enter list, so the new agent gets the column message, and it
      // reports its own failure with the spawn-blocked notice. Not awaited: that
      // list can run a script for minutes, and the phone's Resume answers in
      // 10 s. It is counted as accepted, as the phone's own Start is.
      autoSpawnForTask(context, projectId, { id: task.id, title: task.title }, decision.laneId, { startPath: 'workflow' }).catch((error: unknown) => {
        // report-ok: autoSpawnForTask reports its own failure through reportPreflightFailure.
        console.warn(`[WORKFLOW] Could not start #${task.display_id}'s agent on Resume:`, error);
      });
      return 'started';
  }
}

/** Whether Resume now refuses the task: it is gone, archived, or in To Do or Done. False when unreadable. */
function resumeNowRefused(projectId: string, taskId: string): boolean {
  try {
    const { tasks, lanes } = projectRepos(projectId);
    const current = tasks.getById(taskId);
    if (!current) return true;
    const lane = lanes.find((candidate) => candidate.id === current.swimlane_id);
    return resumeBlockReasonForTask({ task: current, laneRole: lane?.role }) !== null;
  } catch {
    // report-ok: a board that cannot be read answers "not refused", so the caller rethrows
    // the resume failure it was judging and Resume counts the task as failed.
    return false;
  }
}

function plural(count: number, noun: string): string {
  return count === 1 ? noun : `${noun}s`;
}

/** The log's failure clause: "0 failed", or "2 failed (#917, #918)". */
function failureSummary(failed: WorkflowAgentFailure[]): string {
  if (failed.length === 0) return '0 failed';
  return `${failed.length} failed (${failed.map((failure) => `#${failure.displayId}`).join(', ')})`;
}

function describeState(workflow: Workflow): string {
  switch (workflow.state) {
    case 'draft': return 'not started';
    case 'running': return 'running';
    case 'paused': return 'paused';
    case 'done': return 'complete';
  }
}

// ---------------------------------------------------------------------------
// Changing a started workflow
// ---------------------------------------------------------------------------

interface ResolvedWorkflowTask {
  projectId: string;
  task: Task;
  lanes: Swimlane[];
}

function resolveWorkflowTask(context: IpcContext, homeProjectId: string, workflow: Workflow, selector: string, project?: string | null): ResolvedWorkflowTask {
  const projectId = resolveProjectId(context, homeProjectId, project);
  const { tasks, lanes } = projectRepos(projectId);
  const task = resolveTask(tasks, selector);
  if (!task) throw new WorkflowRequestError(`No task "${selector}" on that board.`);
  if (task.workflow_id !== workflow.id) throw new WorkflowRequestError(`#${task.display_id} is not in "${workflow.title}".`);
  return { projectId, task, lanes: columnsOnSameBoard(lanes, task.swimlane_id) };
}

/** One end of a link: a task of the workflow, or a board task the link takes in (`joins`). */
interface LinkEnd extends ResolvedWorkflowTask {
  joins: boolean;
}

/** How a caller names one end of a link: a number or id, on a project or not. */
export type LinkEndSelector = string | { task: string; project?: string | null };

/**
 * One end of a link, by number or id. A task of the workflow comes first, by
 * its id on any of its boards. Anything else is a board task the link takes
 * into the workflow, refused when it cannot join (`joinRefusal`). With no
 * project, a number names a task of the home project and an id names one in any
 * project; a number alone cannot name a task of another project, since numbers
 * count per project.
 */
function resolveLinkEnd(context: IpcContext, homeProjectId: string, workflow: Workflow, selector: string, project?: string | null): LinkEnd {
  if (!project) {
    const member = workflowTasks(context, homeProjectId, workflow.id).find((entry) => entry.task.id === selector);
    if (member) return { projectId: member.projectId, task: member.task, lanes: columnsOnSameBoard(projectRepos(member.projectId).lanes, member.task.swimlane_id), joins: false };
  }
  const found = findBoardTask(context, homeProjectId, selector, project);
  if (!found) throw new WorkflowRequestError(`No task "${selector}" on that board.`);
  if (found.task.workflow_id === workflow.id) return { ...found, joins: false };
  const refusal = joinRefusal(found.task, found.lanes, found.projectId);
  if (refusal) throw new WorkflowRequestError(refusal);
  return { ...found, joins: true };
}

/** A board task by number or id on `project` (the home board when omitted), else by id on any board. */
function findBoardTask(context: IpcContext, homeProjectId: string, selector: string, project?: string | null): ResolvedWorkflowTask | null {
  const projectId = resolveProjectId(context, homeProjectId, project);
  const { tasks, lanes } = projectRepos(projectId);
  const task = resolveTask(tasks, selector);
  if (task) return { projectId, task, lanes: columnsOnSameBoard(lanes, task.swimlane_id) };
  if (project) return null;
  for (const candidate of context.projectRepo.list()) {
    if (candidate.id === homeProjectId) continue;
    const onBoard = boardTask(candidate.id, selector.trim());
    if (onBoard) return { projectId: candidate.id, task: onBoard, lanes: lanesOfTask(candidate.id, onBoard) };
  }
  return null;
}

/**
 * Take a board task into a started workflow, where it is: in To Do, or already
 * started. It follows its board's route and keeps its own run settings, as a
 * task a plan takes in does. Joining lifts its automations pause
 * (`setWorkflowMembership`). Its links are the caller's to write, after this.
 */
function takeIntoWorkflow(context: IpcContext, homeProjectId: string, workflowId: string, end: ResolvedWorkflowTask): void {
  const membership = workflowMembership(context, homeProjectId, workflowId, {
    key: `#${end.task.display_id}`,
    projectId: end.projectId,
    route: { route_start_swimlane_id: null, route_last_swimlane_id: null, skipped_swimlane_ids: [] },
    runSettings: end.task,
    planApproval: end.task.plan_approval ?? null,
    lanes: end.lanes,
  });
  new TaskRepository(getProjectDb(end.projectId)).setWorkflowMembership(end.task.id, membership);
  announceBoardChange(context, end.projectId);
}

/**
 * The membership a task gets when it joins a started workflow, created or
 * taken in: its route, no hand-placed spot, and its plan approval read as a
 * planned task with the same board, route and agent settings would read it.
 */
function workflowMembership(
  context: IpcContext,
  homeProjectId: string,
  workflowId: string,
  member: {
    key: string;
    projectId: string;
    route: Pick<TaskWorkflowMembership, 'route_start_swimlane_id' | 'route_last_swimlane_id' | 'skipped_swimlane_ids'>;
    /** Its Asked Waits, already checked; none when omitted. */
    waits?: string[];
    runSettings: Pick<PlannedPlanSource, 'profile_id' | 'agent_override'>;
    planApproval: Parameters<typeof plannedPlanApproval>[3];
    lanes: Swimlane[];
  },
): TaskWorkflowMembership {
  return {
    workflow_id: workflowId,
    workflow_project_id: homeProjectId,
    ...member.route,
    wait_swimlane_ids: member.waits ?? [],
    canvas_x: null,
    canvas_y: null,
    plan_approval: plannedPlanApproval(context, homeProjectId, {
      key: member.key,
      project_id: member.projectId === homeProjectId ? null : member.projectId,
      ...member.route,
      profile_id: member.runSettings.profile_id,
      agent_override: member.runSettings.agent_override,
    }, member.planApproval, member.lanes),
  };
}

function placeOf(resolved: ResolvedWorkflowTask): 'todo' | 'working' | 'done' {
  const lane = resolved.lanes.find((candidate) => candidate.id === resolved.task.swimlane_id);
  if (resolved.task.archived_at || lane?.role === 'done') return 'done';
  return lane?.role === 'todo' ? 'todo' : 'working';
}

/**
 * Make `blocked` wait for `blocker`. Only a task in To Do can wait, and not on
 * one already done. An end outside the workflow joins it (`resolveLinkEnd`).
 */
export function linkTasks(
  context: IpcContext,
  homeProjectId: string,
  workflowId: string,
  input: { blocker: string; blockerProject?: string | null; blocked: string; blockedProject?: string | null },
): { link: TaskLink; joined: Task[] } {
  const workflow = requireWorkflow(homeProjectId, workflowId);
  requireStarted(workflow, 'linking tasks');
  const blocker = resolveLinkEnd(context, homeProjectId, workflow, input.blocker, input.blockerProject);
  const blocked = resolveLinkEnd(context, homeProjectId, workflow, input.blocked, input.blockedProject);
  if (blocker.task.id === blocked.task.id) throw new WorkflowRequestError(WORKFLOW_REFUSALS.selfLink);
  if (placeOf(blocked) !== 'todo') {
    throw new WorkflowRequestError(WORKFLOW_REFUSALS.cannotWait(`#${blocked.task.display_id}`));
  }
  if (placeOf(blocker) === 'done') {
    throw new WorkflowRequestError(WORKFLOW_REFUSALS.blockerDone(`#${blocker.task.display_id}`));
  }
  const repository = new TaskLinkRepository(getProjectDb(homeProjectId));
  const existing = repository.listForWorkflow(workflowId).map((link) => ({ blockerTaskId: link.blocker_task_id, blockedTaskId: link.blocked_task_id }));
  if (wouldCreateCycle(existing, blocker.task.id, blocked.task.id)) {
    throw new WorkflowRequestError(WORKFLOW_REFUSALS.loop);
  }
  // Two databases, so two writes: the take-in first. A failure after it leaves
  // a member with no link, which the user can remove; the other order would
  // leave a link to a task outside the workflow, which reads as gone.
  const joined = [blocker, blocked].filter((end) => end.joins);
  for (const end of joined) takeIntoWorkflow(context, homeProjectId, workflowId, end);
  const link = repository.insert({
    workflow_id: workflowId,
    blocker_project_id: blocker.projectId,
    blocker_task_id: blocker.task.id,
    blocked_project_id: blocked.projectId,
    blocked_task_id: blocked.task.id,
  });
  new WorkflowRepository(getProjectDb(homeProjectId)).bumpRevision(workflowId);
  announceBoardChange(context, blocked.projectId);
  // A task that joined started is the workflow's to drive now.
  if (joined.length > 0) wakeWorkflowEngine();
  notifyWorkflowChanged(homeProjectId, workflowId);
  return { link, joined: joined.map((end) => end.task) };
}

/** Remove a link. A task in To Do whose last blocker this was starts as soon as a slot is free. */
export function unlinkTasks(
  context: IpcContext,
  homeProjectId: string,
  workflowId: string,
  input: { blocker: string; blockerProject?: string | null; blocked: string; blockedProject?: string | null },
): boolean {
  const workflow = requireWorkflow(homeProjectId, workflowId);
  requireStarted(workflow, 'unlinking tasks');
  const blocker = resolveWorkflowTask(context, homeProjectId, workflow, input.blocker, input.blockerProject);
  const blocked = resolveWorkflowTask(context, homeProjectId, workflow, input.blocked, input.blockedProject);
  const removed = new TaskLinkRepository(getProjectDb(homeProjectId)).delete(blocker.task.id, blocked.task.id);
  if (removed) {
    new WorkflowRepository(getProjectDb(homeProjectId)).bumpRevision(workflowId);
    announceBoardChange(context, blocked.projectId);
    wakeWorkflowEngine();
    notifyWorkflowChanged(homeProjectId, workflowId);
  }
  return removed;
}

/**
 * Change a started task's route. A task still in To Do can take any route; a
 * started one can only change what is ahead of it: the column it is in, and
 * every one before it, stay as they are.
 */
export function setTaskRoute(
  context: IpcContext,
  homeProjectId: string,
  workflowId: string,
  input: {
    task: string;
    project?: string | null;
    routeStart?: string | null;
    routeLast?: string | null;
    skip?: string[] | null;
    /** The complete list of Asked Waits, by column name; omitted keeps them, empty clears them. */
    wait?: string[] | null;
  },
): Task {
  const workflow = requireWorkflow(homeProjectId, workflowId);
  requireStarted(workflow, 'setting a route');
  const resolved = resolveWorkflowTask(context, homeProjectId, workflow, input.task, input.project);
  const label = `#${resolved.task.display_id}`;
  const lanes = resolved.lanes;
  const next = {
    route_start_swimlane_id: input.routeStart === undefined ? resolved.task.route_start_swimlane_id : routeColumnId(lanes, input.routeStart, 'routeStart', label),
    route_last_swimlane_id: input.routeLast === undefined ? resolved.task.route_last_swimlane_id : routeColumnId(lanes, input.routeLast, 'routeLast', label),
    skipped_swimlane_ids: input.skip === undefined || input.skip === null
      ? resolved.task.skipped_swimlane_ids
      : [...new Set(input.skip.map((name) => routeColumnId(lanes, name, 'skip', label)!).filter(Boolean))],
  };
  const named = input.wait === undefined || input.wait === null ? undefined : resolveWaitNames(lanes, next, input.wait, label, '');
  if (named === undefined) return applyTaskRoute(context, homeProjectId, workflowId, resolved, next);
  return applyStartedWaits(context, homeProjectId, workflowId, workflow, resolved, next, named);
}

/**
 * A started task's route with its checked wait list, plan steps taken out
 * (`splitPlanStepWaits`): a plan step named there sets Manual plan approval
 * after the route is written, unless the task already has it. Refused before
 * anything is written when the plan approval can no longer change.
 */
function applyStartedWaits(
  context: IpcContext,
  homeProjectId: string,
  workflowId: string,
  workflow: Workflow,
  resolved: ResolvedWorkflowTask,
  route: Pick<Task, 'route_start_swimlane_id' | 'route_last_swimlane_id' | 'skipped_swimlane_ids'>,
  waitIds: string[],
): Task {
  const label = `#${resolved.task.display_id}`;
  const routed = { ...resolved.task, ...route };
  const split = splitPlanStepWaits(resolved.lanes, waitIds, readTaskPlanStepIds(context, resolved.projectId, routed, resolved.lanes), null, '');
  let setManual = false;
  if (split.namesPlanStep) {
    const view = readTaskPlanApproval(context, resolved.projectId, resolved.task, workflow.plan_approval, resolved.lanes);
    if (view?.value !== 'manual') {
      if (placeOf(resolved) === 'done') throw new WorkflowRequestError(WORKFLOW_REFUSALS.planDone(label));
      if (view?.passed) throw new WorkflowRequestError(WORKFLOW_REFUSALS.planPassed(label, view.column.name));
      setManual = true;
    }
  }
  const task = applyTaskRoute(context, homeProjectId, workflowId, resolved, route, split.waits);
  return setManual ? setTaskPlanApproval(context, homeProjectId, workflowId, { taskId: task.id, projectId: resolved.projectId }, 'manual') : task;
}

/** A started task's Asked Waits, by swimlane ids (the Workflows view). Same rules as `setTaskRoute`'s `wait`. */
export function setTaskWaitsByIds(
  context: IpcContext,
  homeProjectId: string,
  workflowId: string,
  input: { taskId: string; projectId: string; waits: string[] },
): Task {
  const workflow = requireWorkflow(homeProjectId, workflowId);
  requireStarted(workflow, 'setting where a task waits');
  const resolved = resolveWorkflowTask(context, homeProjectId, workflow, input.taskId, input.projectId);
  const waits = [...new Set(input.waits)];
  refuseWaitIds(resolved.lanes, resolved.task, waits, `#${resolved.task.display_id}`, '');
  return applyStartedWaits(context, homeProjectId, workflowId, workflow, resolved, resolved.task, waits);
}

/** A started task's route, by swimlane ids (the Workflows view). Same rules as `setTaskRoute`. */
export function setTaskRouteByIds(
  context: IpcContext,
  homeProjectId: string,
  workflowId: string,
  input: { taskId: string; projectId: string; route: Pick<Task, 'route_start_swimlane_id' | 'route_last_swimlane_id' | 'skipped_swimlane_ids'> },
): Task {
  const workflow = requireWorkflow(homeProjectId, workflowId);
  requireStarted(workflow, 'setting a route');
  const resolved = resolveWorkflowTask(context, homeProjectId, workflow, input.taskId, input.projectId);
  return applyTaskRoute(context, homeProjectId, workflowId, resolved, input.route);
}

function applyTaskRoute(
  context: IpcContext,
  homeProjectId: string,
  workflowId: string,
  resolved: ResolvedWorkflowTask,
  next: Pick<Task, 'route_start_swimlane_id' | 'route_last_swimlane_id' | 'skipped_swimlane_ids'>,
  /** The complete list of Asked Waits, checked; undefined keeps the task's. */
  nextWaits?: string[],
): Task {
  const label = `#${resolved.task.display_id}`;
  const place = placeOf(resolved);
  if (place === 'done') throw new WorkflowRequestError(WORKFLOW_REFUSALS.doneStays(label));
  const lanes = resolved.lanes;
  // Checked on the merged route: changing one end can reverse it against the other.
  refuseReversedRoute(lanes, next.route_start_swimlane_id, next.route_last_swimlane_id, label);
  // A Wait off the route goes with the column: turning Run off clears it.
  const readBoard = boardWaitReader();
  const waits = askedWaits(resolved.projectId, lanes, next, waitsOnRoute(lanes, next, nextWaits ?? resolved.task.wait_swimlane_ids), readBoard);

  if (place === 'working') {
    const current = lanes.find((lane) => lane.id === resolved.task.swimlane_id);
    const reached = (lane: Swimlane): boolean => Boolean(current && lane.position <= current.position);
    const before = routeColumns(lanes, resolved.task).filter(reached).map((lane) => lane.id);
    const after = routeColumns(lanes, next).filter(reached).map((lane) => lane.id);
    if (before.join() !== after.join()) {
      throw new WorkflowRequestError(WORKFLOW_REFUSALS.stepReached(label, current?.name ?? 'its column'));
    }
    // A Wait at or before the column the task is in stays as it is.
    const reachedWaits = (ids: readonly string[]): string => lanes.filter((lane) => reached(lane) && ids.includes(lane.id)).map((lane) => lane.id).join();
    const kept = askedWaits(resolved.projectId, lanes, resolved.task, resolved.task.wait_swimlane_ids, readBoard);
    if (reachedWaits(waits) !== reachedWaits(kept)) {
      throw new WorkflowRequestError(WORKFLOW_REFUSALS.stepReached(label, current?.name ?? 'its column'));
    }
    if (current && routeColumns(lanes, next).length > 0 && next.route_last_swimlane_id) {
      const last = lanes.find((lane) => lane.id === next.route_last_swimlane_id);
      if (last && last.position < current.position) {
        throw new WorkflowRequestError(`${label} is already past ${last.name}. Its route can only end at or after ${current.name}.`);
      }
    }
  }

  const db = getProjectDb(resolved.projectId);
  const tasks = new TaskRepository(db);
  writeTransaction(db, () => {
    tasks.setRoute(resolved.task.id, next);
    tasks.setWaits(resolved.task.id, waits);
  })();
  new WorkflowRepository(getProjectDb(homeProjectId)).bumpRevision(workflowId);
  announceBoardChange(context, resolved.projectId);
  wakeWorkflowEngine();
  notifyWorkflowChanged(homeProjectId, workflowId);
  return tasks.getById(resolved.task.id)!;
}

/**
 * Add a task to a started workflow. It lands in To Do, on its own board, and
 * starts when nothing it waits for is left. A `waitsFor` task outside the
 * workflow joins it where it is (`resolveLinkEnd`). `runSettings` is what the
 * Workflows view's Add task already checked; without it the settings are read
 * from the input's agent-facing fields.
 */
export function addWorkflowTask(
  context: IpcContext,
  homeProjectId: string,
  workflowId: string,
  input: PlannedTaskInput & { waitsFor?: LinkEndSelector[] | null; runSettings?: WorkflowTaskRunSettings },
): Task {
  const workflow = requireWorkflow(homeProjectId, workflowId);
  requireStarted(workflow, 'adding a task');
  if (typeof input.title !== 'string' || !input.title.trim()) throw new WorkflowRequestError('The task needs a title.');
  const projectId = resolveProjectId(context, homeProjectId, input.project);
  const { db, tasks } = projectRepos(projectId);
  const boardId = plannedBoardId(projectId, input.boardId, '');
  const lanes = lanesOfPlanned(projectId, { board_id: boardId });
  const todo = todoColumn(lanes);
  if (!todo) throw new WorkflowRequestError('That board has no To Do column.');
  const label = `"${input.title.trim()}"`;
  const route = {
    route_start_swimlane_id: routeColumnId(lanes, input.routeStart, 'routeStart', label),
    route_last_swimlane_id: routeColumnId(lanes, input.routeLast, 'routeLast', label),
    skipped_swimlane_ids: (input.skip ?? []).map((name) => routeColumnId(lanes, name, 'skip', label)!).filter(Boolean),
  };
  refuseReversedRoute(lanes, route.route_start_swimlane_id, route.route_last_swimlane_id, label);
  const namedWaits = resolveWaitNames(lanes, route, input.wait ?? [], label, `${label}: `);
  const runSettings = input.runSettings ?? resolvePlannedRunSettings(context, projectId, input, `${label}: `);
  // A plan step named in wait is manual plan approval, not an Asked Wait (#1352).
  const planSteps = readPlannedPlanStepIds(context, homeProjectId, {
    key: label,
    project_id: projectId === homeProjectId ? null : projectId,
    ...route,
    profile_id: runSettings.profile_id,
    agent_override: runSettings.agent_override,
  }, lanes);
  const split = splitPlanStepWaits(lanes, namedWaits, planSteps, input.planApproval ?? null, `${label}: `);
  const waits = askedWaits(projectId, lanes, route, split.waits);
  const membership = workflowMembership(context, homeProjectId, workflowId, {
    key: label,
    projectId,
    route,
    waits,
    runSettings,
    planApproval: split.planApproval,
    lanes,
  });
  // Resolve the blockers before anything is written. A board task outside the
  // workflow joins it, so it must be one that can (not in Done). A task named
  // twice, by number and by id, is one blocker.
  const blockersById = new Map<string, LinkEnd>();
  for (const selector of input.waitsFor ?? []) {
    const { task: taskSelector, project } = typeof selector === 'string' ? { task: selector, project: null } : selector;
    const blocker = resolveLinkEnd(context, homeProjectId, workflow, taskSelector, project);
    if (!blockersById.has(blocker.task.id)) blockersById.set(blocker.task.id, blocker);
  }
  const blockers = [...blockersById.values()];
  // Separate databases, so separate writes, and the take-ins go first, as in
  // linkTasks: a failure after them leaves members with nothing waiting on
  // them, which the user can remove, where the other order would leave a new
  // task with no link to hold it and it would start at once.
  for (const blocker of blockers) if (blocker.joins) takeIntoWorkflow(context, homeProjectId, workflowId, blocker);
  const created = writeTransaction(db, () => tasks.create({
    title: input.title.trim(),
    description: typeof input.description === 'string' ? input.description : '',
    swimlane_id: todo.id,
    labels: textLabels(input.labels),
    priority: typeof input.priority === 'number' ? input.priority : 0,
    ...runSettingsCreateInput(runSettings),
    workflow: membership,
  }))();
  const linkRepository = new TaskLinkRepository(getProjectDb(homeProjectId));
  for (const blocker of blockers) {
    // A task of the workflow already in Done is left out: waiting for it changes nothing.
    if (placeOf(blocker) === 'done') continue;
    linkRepository.insert({
      workflow_id: workflowId,
      blocker_project_id: blocker.projectId,
      blocker_task_id: blocker.task.id,
      blocked_project_id: projectId,
      blocked_task_id: created.id,
    });
  }
  new WorkflowRepository(getProjectDb(homeProjectId)).bumpRevision(workflowId);
  announceBoardChange(context, projectId);
  wakeWorkflowEngine();
  notifyWorkflowChanged(homeProjectId, workflowId);
  return created;
}

/** A To Do task a removal's links held: its display number, and what it still waits for. */
export interface RemovalDependent {
  displayId: number;
  /** The display numbers of its other blockers not yet in Done; empty when the removal freed it. */
  stillWaitsFor: number[];
}

/** What a removal did: the task, and the To Do tasks that waited on it. */
export interface WorkflowRemoval {
  task: Task;
  /** Waited only on the removed task: nothing holds them now. */
  freed: RemovalDependent[];
  /** Waited on the removed task and on others still out of Done. */
  stillWaiting: RemovalDependent[];
}

/**
 * The To Do tasks that wait on `taskId`, read before its links go, so the
 * reply can say which of them nothing holds any more. Display numbers only,
 * read off the workflow's own tasks: a dependent on an unread board is left out.
 */
function dependentsOfRemoval(context: IpcContext, homeProjectId: string, workflowId: string, taskId: string): Pick<WorkflowRemoval, 'freed' | 'stillWaiting'> {
  const links = new TaskLinkRepository(getProjectDb(homeProjectId)).listForWorkflow(workflowId);
  const members = new Map(workflowTasks(context, homeProjectId, workflowId).map((entry) => [entry.task.id, entry]));
  const freed: RemovalDependent[] = [];
  const stillWaiting: RemovalDependent[] = [];
  for (const link of links) {
    if (link.blocker_task_id !== taskId) continue;
    const dependent = members.get(link.blocked_task_id);
    if (!dependent || placeOfMember(dependent) !== 'todo') continue;
    const otherBlockerIds = links
      .filter((other) => other.blocked_task_id === dependent.task.id && other.blocker_task_id !== taskId)
      .map((other) => other.blocker_task_id);
    const others = blockersNotDone(members, otherBlockerIds);
    (others.length === 0 ? freed : stillWaiting).push({ displayId: dependent.task.display_id, stillWaitsFor: others });
  }
  const byNumber = (left: RemovalDependent, right: RemovalDependent): number => left.displayId - right.displayId;
  return { freed: freed.sort(byNumber), stillWaiting: stillWaiting.sort(byNumber) };
}

type WorkflowMember = ReturnType<typeof workflowTasks>[number];

function placeOfMember(member: WorkflowMember): 'todo' | 'working' | 'done' {
  return placeOf({ ...member, lanes: safeLanes(member.projectId) });
}

/**
 * The display numbers of these blockers not yet in Done, in number order. A
 * blocker missing from `members` (its board is not read) is left out.
 */
function blockersNotDone(members: ReadonlyMap<string, WorkflowMember>, blockerTaskIds: readonly string[]): number[] {
  return blockerTaskIds
    .map((blockerTaskId) => members.get(blockerTaskId))
    .filter((blocker): blocker is WorkflowMember => blocker !== undefined && placeOfMember(blocker) !== 'done')
    .map((blocker) => blocker.task.display_id)
    .sort((left, right) => left - right);
}

/**
 * Take a task out of its workflow: it stays where it is, as an ordinary task,
 * its links removed. Says which of the To Do tasks that waited on it are now
 * free, since the links go with it (#1334).
 */
export function removeFromWorkflow(
  context: IpcContext,
  homeProjectId: string,
  workflowId: string,
  input: { task: string; project?: string | null },
): WorkflowRemoval {
  const workflow = requireWorkflow(homeProjectId, workflowId);
  const resolved = resolveWorkflowTask(context, homeProjectId, workflow, input.task, input.project);
  if (placeOf(resolved) === 'done') {
    throw new WorkflowRequestError(WORKFLOW_REFUSALS.doneStays(`#${resolved.task.display_id}`));
  }
  const dependents = dependentsOfRemoval(context, homeProjectId, workflowId, resolved.task.id);
  const tasks = new TaskRepository(getProjectDb(resolved.projectId));
  // Two databases, so two writes: links first. A failure after it leaves a
  // member with no links, which the user can remove again; the other order
  // would leave links to a task outside the workflow, and a dependent waiting
  // on it would never start (a blocker the workflow cannot see is never done).
  new TaskLinkRepository(getProjectDb(homeProjectId)).deleteForTask(resolved.task.id);
  tasks.setWorkflowMembership(resolved.task.id, null);
  // An ordinary task now: nothing recovers it, and nothing nudges its agent.
  forgetWorkflowRecovery(resolved.task.id);
  new WorkflowRepository(getProjectDb(homeProjectId)).bumpRevision(workflowId);
  announceBoardChange(context, resolved.projectId);
  wakeWorkflowEngine();
  notifyWorkflowChanged(homeProjectId, workflowId);
  return { task: tasks.getById(resolved.task.id)!, ...dependents };
}

/** The task `sendWorkflowTaskToTodo` would send back, and its board's To Do. Throws a refusal when it cannot. */
export function resolveSendBack(
  context: IpcContext,
  homeProjectId: string,
  workflowId: string,
  input: { task: string; project?: string | null },
): ResolvedWorkflowTask & { workflow: Workflow; todo: Swimlane } {
  const workflow = requireWorkflow(homeProjectId, workflowId);
  const resolved = resolveWorkflowTask(context, homeProjectId, workflow, input.task, input.project);
  const label = `#${resolved.task.display_id}`;
  // Agent text only, so English and no catalog entry.
  if (workflow.state !== 'paused') {
    throw new WorkflowRequestError(`"${workflow.title}" is ${describeState(workflow)}. Pause it first (kangentic_pause_workflow), then send ${label} back to To Do.`);
  }
  const place = placeOf(resolved);
  if (place === 'todo') throw new WorkflowRequestError(`${label} is in To Do already. Nothing changed.`);
  // Its dependents may have started on it, and would run on with their blocker undone.
  if (place === 'done') throw new WorkflowRequestError(`${label} is done, and a done task stays done. Nothing changed.`);
  const todo = todoColumn(resolved.lanes);
  if (!todo) throw new WorkflowRequestError(`${label}'s board has no To Do column.`);
  return { ...resolved, workflow, todo };
}

/**
 * Send a started task of a paused workflow back to To Do, keeping its links
 * (#1334): its session ends and its worktree goes, as a To Do move does, and
 * it waits for its blockers again. Only while paused, so no engine start or
 * step races it; the move checks that again under its task lock. Returns the
 * task and its blockers not yet in Done.
 */
export async function sendWorkflowTaskToTodo(
  context: IpcContext,
  homeProjectId: string,
  workflowId: string,
  input: { task: string; project?: string | null },
): Promise<{ task: Task; waitsFor: number[] }> {
  const { workflow, todo, ...resolved } = resolveSendBack(context, homeProjectId, workflowId, input);
  const { projectPath } = resolveProjectContext(context, resolved.projectId);
  const tasks = new TaskRepository(getProjectDb(resolved.projectId));
  await handleTaskMove(
    context,
    { taskId: resolved.task.id, targetSwimlaneId: todo.id },
    'agent',
    resolved.projectId,
    projectPath,
    { moveReason: `Sent back to To Do in ${workflow.title}`, workflowSendBack: { workflowId } },
  );
  const members = new Map(workflowTasks(context, homeProjectId, workflowId).map((entry) => [entry.task.id, entry]));
  const waitsFor = blockersNotDone(
    members,
    new TaskLinkRepository(getProjectDb(homeProjectId)).listBlockersOf(resolved.task.id).map((link) => link.blocker_task_id),
  );
  wakeWorkflowEngine();
  notifyWorkflowChanged(homeProjectId, workflowId);
  return { task: tasks.getById(resolved.task.id)!, waitsFor };
}

/** An unfinished task a started workflow's delete made an ordinary task again. */
export interface ReleasedWorkflowTask {
  projectId: string;
  taskId: string;
  displayId: number;
  /** Its project's name when that is not the workflow's own project, else null. */
  otherProject: string | null;
  /** It never started (`isNeverStarted`), so `deleteNeverStartedTasks` may delete it. */
  neverStarted: boolean;
}

/**
 * Delete a workflow. Not started: its plan goes, and nothing else changes. Started:
 * its unfinished tasks stay where they are as ordinary tasks, and its tasks in
 * Done stay in Done. Synchronous, since a project delete calls it in a loop
 * that never waits; a caller asked to delete the tasks that never started
 * passes `released` to `deleteNeverStartedTasks` after.
 */
export function deleteWorkflow(context: IpcContext, homeProjectId: string, workflowId: string): { workflow: Workflow; released: ReleasedWorkflowTask[] } {
  const workflow = requireWorkflow(homeProjectId, workflowId);
  const released: ReleasedWorkflowTask[] = [];
  if (workflow.state !== 'draft') {
    const { tasks, hiddenTasks } = readWorkflowTasks(context, homeProjectId, workflowId);
    // A hidden board's tasks leave too, or they come back naming a workflow that is gone. They are not
    // `released`, which offers a task for deletion: nothing is deleted on a removed host's behalf.
    for (const { projectId, task } of hiddenTasks) {
      new TaskRepository(getProjectDb(projectId)).setWorkflowMembership(task.id, null);
    }
    for (const { projectId, task } of tasks) {
      const lanes = safeLanes(projectId);
      const lane = lanes.find((candidate) => candidate.id === task.swimlane_id);
      if (task.archived_at || lane?.role === 'done') continue;
      new TaskRepository(getProjectDb(projectId)).setWorkflowMembership(task.id, null);
      released.push({
        projectId,
        taskId: task.id,
        displayId: task.display_id,
        otherProject: projectId === homeProjectId ? null : projectNameOrId(context, projectId),
        neverStarted: isNeverStarted(projectId, task, lanes),
      });
      announceBoardChange(context, projectId);
    }
  }
  new WorkflowRepository(getProjectDb(homeProjectId)).delete(workflowId);
  cancelWorkflowRecovery(workflowId);
  // Its agent's conversation goes with it, and so does its session.
  endWorkflowAgent(context, workflowId).catch((error: unknown) => {
    // A deleted workflow's agent then keeps running, holding an agent slot and memory,
    // with no pane left to stop it from.
    workflowEngineReporter.report(error, { tags: { stage: 'delete_end_agent' } });
    console.error(`[WORKFLOW] Could not end the agent of ${workflowId.slice(0, 8)}:`, error);
  });
  notifyWorkflowChanged(homeProjectId, workflowId);
  return { workflow, released };
}

/** What `deleteNeverStartedTasks` did with each task its workflow's delete released. */
export interface NeverStartedDeletion {
  deleted: ReleasedWorkflowTask[];
  /** Tasks that stay: every one that started, and one that started after the delete was asked. */
  kept: ReleasedWorkflowTask[];
  /** Tasks whose delete threw. Each stays in To Do as an ordinary task. */
  failed: Array<ReleasedWorkflowTask & { reason: string }>;
}

/**
 * Delete the tasks a workflow's delete released that never started, one at a
 * time, through the board's own task delete (`deleteTaskWithCleanup`), so their
 * cleanup is what deleting each by hand does. Called after `deleteWorkflow`:
 * the tasks are ordinary by then, so no engine pass starts one in between. Each
 * is judged again inside its lock, since a drag or a spawn can start it after
 * the delete was asked, and a task that started then stays. One whose delete
 * fails stays in To Do as an ordinary task, as it would without the option.
 */
export async function deleteNeverStartedTasks(context: IpcContext, released: ReleasedWorkflowTask[]): Promise<NeverStartedDeletion> {
  const result: NeverStartedDeletion = { deleted: [], kept: [], failed: [] };
  // The ids each board's delete event names: every task whose delete ran, as
  // TASK_DELETE announces it, a failed one included. A task the check inside
  // its lock kept is left out, since nothing of it changed.
  const attemptedByBoard = new Map<string, string[]>();
  const noteAttempt = (entry: ReleasedWorkflowTask): void => {
    const ids = attemptedByBoard.get(entry.projectId);
    if (ids) ids.push(entry.taskId);
    else attemptedByBoard.set(entry.projectId, [entry.taskId]);
  };
  for (const entry of released) {
    if (!entry.neverStarted) {
      result.kept.push(entry);
      continue;
    }
    try {
      const { projectId, projectPath } = resolveProjectContext(context, entry.projectId);
      const deleted = await deleteTaskWithCleanup(
        context, projectId, projectPath, entry.taskId,
        // One another workflow took in meanwhile is that workflow's now.
        (task) => !task.workflow_id && isNeverStarted(entry.projectId, task),
      );
      (deleted ? result.deleted : result.kept).push(entry);
      if (deleted) noteAttempt(entry);
    } catch (error) {
      // report-ok: the failure goes back in the result's failed list with its message, which
      // the Delete toast and the MCP answer show.
      console.error(`[WORKFLOW] Could not delete task ${entry.taskId.slice(0, 8)}, which never started:`, error);
      result.failed.push({ ...entry, reason: error instanceof Error ? error.message : String(error) });
      // Its attachments may be gone even though the row stayed, as for a failed TASK_DELETE.
      noteAttempt(entry);
    }
  }
  for (const [projectId, ids] of attemptedByBoard) {
    // The event every other delete sends, so a paired phone drops the cards.
    announceTaskBoardChange(context, projectId, { change: 'task-deleted', ids });
    announceBoardChange(context, projectId);
  }
  return result;
}

export function renameWorkflow(context: IpcContext, homeProjectId: string, workflowId: string, title: string): Workflow {
  requireWorkflow(homeProjectId, workflowId);
  const renamed = new WorkflowRepository(getProjectDb(homeProjectId)).rename(workflowId, title);
  notifyWorkflowChanged(homeProjectId, workflowId);
  announceWorkflowBoards(context, homeProjectId, workflowId);
  return renamed;
}

/**
 * What to store for a planned or newly added task's own plan approval: the
 * columns' own value is stored as nothing. A save (`validatePlan`), Add task
 * and the Workflows view's control all store through it. `lanes` is the task's
 * board's columns when the caller already read them.
 */
export function plannedPlanApproval(
  context: IpcContext,
  homeProjectId: string,
  planned: PlannedPlanSource,
  planApproval: PlanApproval | null,
  lanes?: Swimlane[],
): PlanApproval | null {
  const view = planApproval === null ? null : readPlannedTaskPlanApproval(context, homeProjectId, planned, null, lanes);
  return view ? normalizeTaskPlanApproval(planApproval, view.columnValue) : planApproval;
}

/**
 * The form a title selector matches on: two titles with the same key select
 * the same workflow. A rename that would share a key with another workflow
 * leaves neither reachable by title, so it checks with this too.
 */
export function workflowTitleKey(title: string): string {
  return title.trim().toLowerCase();
}

/** Find a workflow by id or (case-insensitive) title in a home project. */
export function resolveWorkflow(homeProjectId: string, selector: string): Workflow {
  const repository = new WorkflowRepository(getProjectDb(homeProjectId));
  const byId = repository.getById(selector.trim());
  if (byId) return byId;
  const wanted = workflowTitleKey(selector);
  const matches = repository.listAll().filter((workflow) => workflowTitleKey(workflow.title) === wanted);
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw new WorkflowRequestError(`More than one workflow is named "${selector}". Use its id.`);
  throw new WorkflowRequestError(`${WORKFLOW_REFUSALS.notFound(selector)} List them with kangentic_list_workflows.`);
}
