import { sortByRunOrder, sortsByRunOrder, type RunGroupOf, type RunOrderTask } from '../../../shared/sessions/column-run-order';
import type { Swimlane } from '../../../shared/types';
import type { SessionManager } from '../../pty/session-manager';
import { getInFlightSpawnProgress } from '../../transition-engine/spawn-progress';

/**
 * Which of a project's tasks hold a slot in their column, and which wait for
 * one: the board's two groups above the paused tasks, from what main knows. A
 * task with a spawn label is on its way to one or the other.
 */
export function readRunGroups(
  sessionManager: Pick<SessionManager, 'listColumnHolders' | 'listColumnClaims'>,
  projectId: string,
): RunGroupOf {
  const holding = new Set<string>();
  for (const holder of sessionManager.listColumnHolders()) {
    if (holder.projectId === projectId) holding.add(holder.taskId);
  }
  const inLine = sessionManager.listColumnClaims(projectId);
  const starting = getInFlightSpawnProgress();
  return (taskId) => {
    if (holding.has(taskId)) return 'holding';
    return inLine.has(taskId) || taskId in starting ? 'inLine' : 'parked';
  };
}

/**
 * A board's tasks, where each one in a column with an agent limit has its place
 * in run order for its `position`. Every other task is unchanged.
 */
export function positionsInRunOrder<T extends RunOrderTask & { swimlane_id: string }>(
  tasks: T[],
  swimlanes: ReadonlyArray<Pick<Swimlane, 'id' | 'max_agents'>>,
  readGroups: () => RunGroupOf,
): T[] {
  const limited = new Set(swimlanes.filter(sortsByRunOrder).map((lane) => lane.id));
  if (limited.size === 0) return tasks;
  const groupOf = readGroups();
  const places = new Map<string, number>();
  for (const laneId of limited) {
    sortByRunOrder(tasks.filter((task) => task.swimlane_id === laneId), groupOf)
      .forEach((task, index) => places.set(task.id, index));
  }
  return tasks.map((task) => {
    const place = places.get(task.id);
    return place === undefined ? task : { ...task, position: place };
  });
}
