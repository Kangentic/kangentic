import type { TaskRepository } from '../../db/repositories/task-repository';
import { sortByRunOrder, sortsByRunOrder, type RunGroupOf } from '../../../shared/sessions/column-run-order';
import type { Swimlane, Task } from '../../../shared/types';
import type { CommandContext } from './types';

type OrderedColumn = Pick<Swimlane, 'id' | 'max_agents'>;

/** The run groups of a column that sorts by them, or null for one in position order. */
export function runGroupsForColumn(context: CommandContext, swimlane: OrderedColumn): RunGroupOf | null {
  return sortsByRunOrder(swimlane) ? context.readRunGroups?.() ?? null : null;
}

/** A column's tasks top to bottom, as the board draws them. */
export function columnTasksInOrder(
  context: CommandContext,
  taskRepo: Pick<TaskRepository, 'list'>,
  swimlane: OrderedColumn,
): Task[] {
  const tasks = taskRepo.list(swimlane.id);
  const runGroupOf = runGroupsForColumn(context, swimlane);
  return runGroupOf ? sortByRunOrder(tasks, runGroupOf) : tasks;
}
