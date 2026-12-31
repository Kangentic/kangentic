import type { Swimlane, Task, WorkflowDraftTask } from '../../shared/types';
import { WORKFLOW_REFUSALS, workflowTaskLabel } from '../../shared/workflows/workflow-refusals';
import { columnNameKey } from '../automations/move-target';
import type { TaskRepository } from '../db/repositories/task-repository';
import { safeLanes } from './workflow-lanes';

/**
 * A workflow task's route, skipped columns and Asked Waits name columns by id,
 * and a column belongs to one board. So a move to another board points each one
 * at the column of the same name there.
 */

type RouteAndWaits = Pick<
  Task,
  'route_start_swimlane_id' | 'route_last_swimlane_id' | 'skipped_swimlane_ids' | 'wait_swimlane_ids'
>;

type RemappedTask = Pick<Task, 'id' | 'display_id' | 'title' | 'workflow_id' | 'swimlane_id'> & RouteAndWaits;

type RouteWriter = Pick<TaskRepository, 'setRoute' | 'setWaits'>;

/** The column of `boardId` that stands for `column` there: the one with its role, or its name. */
function counterpartOn(columns: readonly Swimlane[], boardId: string, column: Swimlane): Swimlane | undefined {
  // Already there: the same answer when a remap runs again after the write.
  if (column.board_id === boardId) return column;
  const onBoard = columns.filter((candidate) => candidate.board_id === boardId && !candidate.is_ghost);
  if (column.role) return onBoard.find((candidate) => candidate.role === column.role);
  return onBoard.find((candidate) => columnNameKey(candidate.name) === columnNameKey(column.name));
}

/**
 * A route and its waits, pointed at the columns of one board. `lostWaits` are
 * the wait columns that board has no counterpart for. A column gone from the
 * project is dropped and is no lost wait: it held nothing before either.
 */
export function routeOnBoard(
  source: RouteAndWaits,
  columns: readonly Swimlane[],
  boardId: string,
): { route: RouteAndWaits; lostWaits: Swimlane[] } {
  const byId = new Map(columns.map((column) => [column.id, column]));
  const match = (columnId: string): Swimlane | undefined => {
    const column = byId.get(columnId);
    return column && counterpartOn(columns, boardId, column);
  };
  const start = source.route_start_swimlane_id ? match(source.route_start_swimlane_id) : undefined;
  const last = source.route_last_swimlane_id ? match(source.route_last_swimlane_id) : undefined;
  // A board can hold the two columns in the other order. An open end is a route
  // that still runs; a last column before the first is one that never does.
  const inOrder = !start || !last || start.position <= last.position;
  const waits = source.wait_swimlane_ids ?? [];
  return {
    route: {
      route_start_swimlane_id: start?.id ?? null,
      route_last_swimlane_id: inOrder ? (last?.id ?? null) : null,
      skipped_swimlane_ids: (source.skipped_swimlane_ids ?? []).flatMap((columnId) => match(columnId)?.id ?? []),
      wait_swimlane_ids: waits.flatMap((columnId) => match(columnId)?.id ?? []),
    },
    lostWaits: waits.flatMap((columnId) => (match(columnId) ? [] : byId.get(columnId) ?? [])),
  };
}

/**
 * A planned task as its card stands now. A card a plan takes in may move to
 * another board before Start, while the plan still names the columns of the
 * board it left. `lanes` is the board it is on (`lanesOfPlanned`).
 */
export function plannedOnItsBoard(
  projectId: string,
  planned: WorkflowDraftTask,
  lanes: readonly Swimlane[],
): { planned: WorkflowDraftTask; lostWaits: Swimlane[] } {
  const boardId = lanes[0]?.board_id;
  if (!planned.existing_task_id || boardId === undefined) return { planned, lostWaits: [] };
  const columns = safeLanes(projectId);
  const named = [planned.route_start_swimlane_id, planned.route_last_swimlane_id, ...planned.skipped_swimlane_ids, ...planned.wait_swimlane_ids];
  if (!columns.some((column) => column.board_id !== boardId && named.includes(column.id))) return { planned, lostWaits: [] };
  const { route, lostWaits } = routeOnBoard(planned, columns, boardId);
  return { planned: { ...planned, ...route }, lostWaits };
}

/** The two columns of a workflow task's move to another board, or null for a move that changes no route. */
function boardChange(task: RemappedTask, columns: readonly Swimlane[], toSwimlaneId: string): { from: Swimlane; to: Swimlane } | null {
  if (!task.workflow_id) return null;
  const from = columns.find((column) => column.id === task.swimlane_id);
  const to = columns.find((column) => column.id === toSwimlaneId);
  return from && to && from.board_id !== to.board_id ? { from, to } : null;
}

/**
 * Why this task cannot move to another board, or null. A wait is a person's
 * gate, so one the task has yet to reach is never dropped in silence: the move
 * is refused and names it. A wait behind the task has done its work, unless the
 * move takes the task back before it. To Do starts the route over, and Done
 * ends it.
 */
export function boardMoveWaitRefusal(task: RemappedTask, columns: readonly Swimlane[], toSwimlaneId: string): string | null {
  const change = boardChange(task, columns, toSwimlaneId);
  if (!change || change.to.role === 'done') return null;
  const { from, to } = change;
  const landsAt = counterpartOn(columns, from.board_id, to)?.position ?? from.position;
  const reached = to.role === 'todo' ? -1 : Math.min(from.position, landsAt);
  const lost = routeOnBoard(task, columns, to.board_id).lostWaits.find((column) => column.position > reached);
  return lost === undefined ? null : WORKFLOW_REFUSALS.waitNotOnBoard(workflowTaskLabel(task.display_id, task.title), lost.name);
}

function writeRoute(tasks: RouteWriter, taskId: string, route: RouteAndWaits): void {
  tasks.setRoute(taskId, {
    route_start_swimlane_id: route.route_start_swimlane_id,
    route_last_swimlane_id: route.route_last_swimlane_id,
    skipped_swimlane_ids: route.skipped_swimlane_ids ?? [],
  });
  tasks.setWaits(taskId, route.wait_swimlane_ids ?? []);
}

/**
 * Point the task's route and waits at the board it moved to. `task` is the row
 * from before the move. Synchronous, so it lands in the same tick as the move
 * and no reader sees a task on one board with a route on another.
 */
export function remapRouteToBoard(tasks: RouteWriter, task: RemappedTask, columns: readonly Swimlane[], toSwimlaneId: string): void {
  const change = boardChange(task, columns, toSwimlaneId);
  if (change) writeRoute(tasks, task.id, routeOnBoard(task, columns, change.to.board_id).route);
}

/** Undo `remapRouteToBoard` for a move that failed and was taken back. `task` is the same row from before the move. */
export function restoreRouteAfterRollback(tasks: RouteWriter, task: RemappedTask, columns: readonly Swimlane[], toSwimlaneId: string): void {
  if (boardChange(task, columns, toSwimlaneId)) writeRoute(tasks, task.id, task);
}
