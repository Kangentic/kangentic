import type { ColumnAutomation, PlanApproval, Swimlane, Task } from '../../shared/types';
import { doneColumn, routeCandidates, routeColumns, todoColumn, type RouteFields } from '../../shared/workflows/workflow-route';
import { WORKFLOW_REFUSALS } from '../../shared/workflows/workflow-refusals';
import { getExistingProjectDb } from '../db/database';
import { AutomationRepository } from '../db/repositories/automation-repository';
import { WorkflowRequestError } from './workflow-requests';
import { workflowEngineReporter } from './workflow-report';
import { columnExitRows, isSendBackOnly, type StepExitRow } from './workflow-step-condition';

/**
 * Where a workflow task's card waits for the user once a column's agent is
 * done (#1333). Two kinds, kept apart everywhere:
 *
 * - A Board Wait: the column's own turn-end rows make it a person's gate
 *   (`isSendBackOnly`). Read live from the rows, the same for every task and
 *   teammate, and never stored on a task.
 * - An Asked Wait: the user, or the project's own instructions, asked for it.
 *   Stored on the task (`Task.wait_swimlane_ids`).
 *
 * Nothing here reads a column's name or position to decide either one.
 */

/** How `{{columns}}` and `kangentic_list_columns` mark a person's gate (a Board Wait). */
export const PERSON_GATE_LINE = 'Only a person moves a card out of it.';

/**
 * A column's purpose as an agent reads it, on one line (the description field
 * is a textarea), or null when the board wrote none. What `{{columns}}` and the
 * save, start and add replies quote.
 */
export function columnPurpose(lane: Pick<Swimlane, 'description'>): string | null {
  const purpose = lane.description?.replace(/\s+/g, ' ').trim();
  return purpose || null;
}

/**
 * Whether the card waits at this column: one predicate for the step check's
 * wording and its verdict (`workflow-step.ts`), so the wording can never say
 * "gate" while the verdict moves the card on. The verdict asks it again after
 * the check, on the rows and the task as they are then.
 */
export function waitsAt(
  task: Pick<Task, 'wait_swimlane_ids'>,
  column: Pick<Swimlane, 'id' | 'position'>,
  exitRows: readonly StepExitRow[],
): boolean {
  return task.wait_swimlane_ids.includes(column.id) || isSendBackOnly(column, exitRows);
}

/**
 * The Board Waits among the columns a route can use, as the step reads them.
 * `route` is the task's route, or null for the board's own order (a plan with
 * no task yet). `turnEndRowsOf` returns a column's enabled turn-end rows.
 */
export function boardWaitColumnIds(
  lanes: readonly Swimlane[],
  turnEndRowsOf: (laneId: string) => ColumnAutomation[],
  route: RouteFields | null,
): Set<string> {
  const ids = new Set<string>();
  for (const lane of routeCandidates(lanes)) {
    if (isSendBackOnly(lane, columnExitRows(turnEndRowsOf(lane.id), lanes, lane, route))) ids.add(lane.id);
  }
  return ids;
}

/** `boardWaitColumnIds` read from a board's own database; see `boardWaitReader`. */
export type BoardWaitReader = (projectId: string, lanes: readonly Swimlane[], route: RouteFields | null) => Set<string>;

/**
 * A `BoardWaitReader` that reads each column's turn-end rows once, for one
 * read of many tasks (a view build, a plan save): the rows depend on the
 * column alone, and only where they send a task depends on its route. A board
 * that cannot be read reports and shows no Board Wait: the engine reads the
 * rows again at each step, so only what the view and the agent are shown is
 * missing.
 */
export function boardWaitReader(): BoardWaitReader {
  const repositories = new Map<string, AutomationRepository | null>();
  const turnEndRows = new Map<string, ColumnAutomation[]>();
  return (projectId, lanes, route) => {
    try {
      if (!repositories.has(projectId)) {
        const db = getExistingProjectDb(projectId);
        repositories.set(projectId, db ? new AutomationRepository(db) : null);
      }
      const automations = repositories.get(projectId);
      if (!automations) return new Set();
      return boardWaitColumnIds(lanes, (laneId) => {
        let rows = turnEndRows.get(laneId);
        if (rows === undefined) {
          rows = automations.getForTrigger(laneId, 'turn_end');
          turnEndRows.set(laneId, rows);
        }
        return rows;
      }, route);
    } catch (error) {
      workflowEngineReporter.report(error, { tags: { stage: 'board_waits_read' } });
      return new Set();
    }
  };
}

/** One task's Board Waits, read fresh (`boardWaitReader` for many). */
export function readBoardWaits(projectId: string, lanes: readonly Swimlane[], route: RouteFields | null): Set<string> {
  return boardWaitReader()(projectId, lanes, route);
}

/**
 * The Asked Waits a task stores: the wait list less the columns that always
 * wait (Board Waits), which the engine reads live from their rows.
 */
export function askedWaits(
  projectId: string,
  lanes: readonly Swimlane[],
  route: RouteFields,
  waitIds: readonly string[],
  readBoard: BoardWaitReader = readBoardWaits,
): string[] {
  if (waitIds.length === 0) return [];
  const boardWaits = readBoard(projectId, lanes, route);
  return waitIds.filter((id) => !boardWaits.has(id));
}

/**
 * Column names an agent listed in `wait`, as column ids, checked against the
 * task's route. Refuses a name not on the board, To Do or Done, a column in
 * skip, and one outside the route. `label` names the task in a refusal
 * ("#414", or a planned task's key in quotes), and `prefix` leads it.
 */
export function resolveWaitNames(
  lanes: readonly Swimlane[],
  route: RouteFields,
  names: readonly string[],
  label: string,
  prefix: string,
): string[] {
  const ids: string[] = [];
  for (const name of names) {
    if (typeof name !== 'string' || !name.trim()) continue;
    const wanted = name.trim().toLowerCase();
    const lane = lanes.find((candidate) => !candidate.is_ghost && candidate.name.trim().toLowerCase() === wanted);
    if (!lane) {
      const usable = routeCandidates(lanes).map((candidate) => candidate.name).join(', ');
      throw new WorkflowRequestError(`${prefix}wait "${name}" is not a column on that task's board. Use one of: ${usable}.`);
    }
    if (!ids.includes(lane.id)) ids.push(lane.id);
  }
  refuseWaitIds(lanes, route, ids, label, prefix);
  return ids;
}

/** The checks `resolveWaitNames` makes, on column ids: what the Workflows view sends. */
export function refuseWaitIds(lanes: readonly Swimlane[], route: RouteFields, ids: readonly string[], label: string, prefix: string): void {
  const candidates = routeCandidates(lanes);
  const onRoute = routeColumns(lanes, route);
  for (const id of ids) {
    const lane = lanes.find((candidate) => candidate.id === id);
    if (!lane || !candidates.some((candidate) => candidate.id === id)) {
      const first = todoColumn(lanes)?.name ?? 'To Do';
      const done = doneColumn(lanes)?.name ?? 'Done';
      throw new WorkflowRequestError(`${prefix}${WORKFLOW_REFUSALS.waitEnds(first, done)}`);
    }
    if (route.skipped_swimlane_ids.includes(id)) throw new WorkflowRequestError(`${prefix}${WORKFLOW_REFUSALS.waitInSkip(lane.name)}`);
    if (!onRoute.some((column) => column.id === id)) {
      const first = onRoute[0]?.name ?? candidates[0]?.name ?? '';
      const last = onRoute[onRoute.length - 1]?.name ?? first;
      throw new WorkflowRequestError(`${prefix}${WORKFLOW_REFUSALS.waitOffRoute(lane.name, label, first, last)}`);
    }
  }
}

/**
 * A wait list with its plan-mode columns taken out (#1352). A plan step's Wait
 * is the task's plan approval, never an Asked Wait, so naming one asks for
 * manual plan approval. `planApproval` is what the same call passes: naming a
 * plan step with "automatic" is refused, since the two say opposite things.
 * Returns the Asked Waits left and the plan approval to apply (`manual` when a
 * plan step was named, else `planApproval` as given).
 */
export function splitPlanStepWaits(
  lanes: readonly Swimlane[],
  waitIds: readonly string[],
  planStepIds: ReadonlySet<string>,
  planApproval: PlanApproval | null,
  prefix: string,
): { waits: string[]; planApproval: PlanApproval | null; namesPlanStep: boolean } {
  const planStepId = waitIds.find((id) => planStepIds.has(id));
  if (planStepId === undefined) return { waits: [...waitIds], planApproval, namesPlanStep: false };
  if (planApproval === 'automatic') {
    const name = lanes.find((lane) => lane.id === planStepId)?.name ?? planStepId;
    throw new WorkflowRequestError(`${prefix}${WORKFLOW_REFUSALS.waitPlanStepAutomatic(name)}`);
  }
  return { waits: waitIds.filter((id) => !planStepIds.has(id)), planApproval: 'manual', namesPlanStep: true };
}

/** A task's Asked Waits that are still on its route: what a route change keeps (Run off clears a Wait). */
export function waitsOnRoute(lanes: readonly Swimlane[], route: RouteFields, waitIds: readonly string[]): string[] {
  const onRoute = new Set(routeColumns(lanes, route).map((column) => column.id));
  return waitIds.filter((id) => onRoute.has(id));
}
