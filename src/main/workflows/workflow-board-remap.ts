import type { Swimlane, Task } from '../../shared/types';
import { WORKFLOW_REFUSALS, workflowTaskLabel } from '../../shared/workflows/workflow-refusals';
import { columnNameKey } from '../automations/move-target';
import type { TaskRepository } from '../db/repositories/task-repository';

/**
 * A workflow task's route, skipped columns and Asked Waits name columns by id,
 * and a column belongs to one board. So a move to another board points each one
 * at the column of the same name there.
 */

type RemappedTask = Pick<
  Task,
  | 'id' | 'display_id' | 'title' | 'workflow_id' | 'swimlane_id'
  | 'route_start_swimlane_id' | 'route_last_swimlane_id' | 'skipped_swimlane_ids' | 'wait_swimlane_ids'
>;

interface BoardRemap {
  routeStartId: string | null;
  routeLastId: string | null;
  skippedIds: string[];
  waitIds: string[];
  /** Names of the columns this task waits in that the new board does not have. */
  lostWaitNames: string[];
}

/** Null when nothing has to change: no workflow, or the move stays on its board. */
function remapFor(task: RemappedTask, columns: readonly Swimlane[], toSwimlaneId: string): BoardRemap | null {
  if (!task.workflow_id) return null;
  const byId = new Map(columns.map((column) => [column.id, column]));
  const from = byId.get(task.swimlane_id);
  const to = byId.get(toSwimlaneId);
  if (!from || !to || from.board_id === to.board_id) return null;

  const destination = columns.filter((column) => column.board_id === to.board_id && !column.is_ghost);
  const match = (columnId: string): Swimlane | undefined => {
    const column = byId.get(columnId);
    if (!column) return undefined;
    // Already there: the same answer when this runs again after the write.
    if (column.board_id === to.board_id) return column;
    if (column.role) return destination.find((candidate) => candidate.role === column.role);
    return destination.find((candidate) => columnNameKey(candidate.name) === columnNameKey(column.name));
  };

  const start = task.route_start_swimlane_id ? match(task.route_start_swimlane_id) : undefined;
  const last = task.route_last_swimlane_id ? match(task.route_last_swimlane_id) : undefined;
  // A board can hold the two columns in the other order. An open end is a route
  // that still runs; a last column before the first is one that never does.
  const inOrder = !start || !last || start.position <= last.position;
  const waits = (task.wait_swimlane_ids ?? []).map((columnId) => ({ columnId, column: match(columnId) }));
  return {
    routeStartId: start?.id ?? null,
    routeLastId: inOrder ? (last?.id ?? null) : null,
    skippedIds: (task.skipped_swimlane_ids ?? []).flatMap((columnId) => match(columnId)?.id ?? []),
    waitIds: waits.flatMap((wait) => wait.column?.id ?? []),
    // A wait whose own column is gone from the project held nothing before either.
    lostWaitNames: waits.flatMap((wait) => (wait.column ? [] : byId.get(wait.columnId)?.name ?? [])),
  };
}

/**
 * Why this task cannot move to another board, or null. A wait is a person's
 * gate, so it is never dropped in silence: the move is refused and names it.
 */
export function boardMoveWaitRefusal(task: RemappedTask, columns: readonly Swimlane[], toSwimlaneId: string): string | null {
  const lost = remapFor(task, columns, toSwimlaneId)?.lostWaitNames[0];
  return lost === undefined ? null : WORKFLOW_REFUSALS.waitNotOnBoard(workflowTaskLabel(task.display_id, task.title), lost);
}

/**
 * Point the task's route and waits at the board it moved to. `task` is the row
 * from before the move. Synchronous, so it lands in the same tick as the move
 * and no reader sees a task on one board with a route on another.
 */
export function remapRouteToBoard(
  tasks: Pick<TaskRepository, 'setRoute' | 'setWaits'>,
  task: RemappedTask,
  columns: readonly Swimlane[],
  toSwimlaneId: string,
): void {
  const remap = remapFor(task, columns, toSwimlaneId);
  if (!remap) return;
  tasks.setRoute(task.id, {
    route_start_swimlane_id: remap.routeStartId,
    route_last_swimlane_id: remap.routeLastId,
    skipped_swimlane_ids: remap.skippedIds,
  });
  tasks.setWaits(task.id, remap.waitIds);
}
