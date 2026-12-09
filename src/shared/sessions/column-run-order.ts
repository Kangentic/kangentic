/**
 * The order of a column with an agent limit (`max_agents`): the agents holding
 * its slots, then the tasks waiting for one, then everything else. Within each
 * group the order is `tasks.position`, which is also the order main starts the
 * waiting tasks in, so the column reads top to bottom as it will run.
 *
 * Main (the phone's board and the MCP tools) and the renderer (the board) both
 * sort by it. Each works out a task's group from what it knows of the task's
 * session. No pause, resume or start writes `position`, which is how a paused
 * task comes back to its place.
 */

export type RunGroup = 'holding' | 'inLine' | 'parked';

const GROUP_RANK = { holding: 0, inLine: 1, parked: 2 } satisfies Record<RunGroup, number>;

export interface RunOrderTask {
  id: string;
  position: number;
}

export type RunGroupOf = (taskId: string) => RunGroup;

/** Whether a column sorts its tasks by run order: only one with an agent limit does. */
export function sortsByRunOrder(column: { max_agents: number | null }): boolean {
  return (column.max_agents ?? 0) >= 1;
}

/** The column's tasks in run order. */
export function sortByRunOrder<T extends RunOrderTask>(tasks: readonly T[], groupOf: RunGroupOf): T[] {
  return [...tasks].sort((left, right) => (
    GROUP_RANK[groupOf(left.id)] - GROUP_RANK[groupOf(right.id)] || left.position - right.position
  ));
}

/** Where a task goes among the column's other tasks, by position. */
export type RunOrderAnchor =
  | { kind: 'before'; taskId: string }
  | { kind: 'after'; taskId: string }
  | { kind: 'end' };

export interface RunDrop {
  /** The slot it lands in, counted in the drawn order without the moved task. */
  slot: number;
  anchor: RunOrderAnchor;
}

/**
 * Where a task dropped at `slot` lands. A task stays inside its own group: one
 * that waits never lands above an agent holding a slot, and below the last one
 * waiting it joins the end of the line.
 *
 * The end of the line is the end of the column's positions, past the paused
 * tasks too, as a move that names no place is. A paused task keeps a position
 * ahead of those that arrived after it.
 *
 * `others` is the column in run order without the moved task.
 */
export function runDropAt(
  others: readonly RunOrderTask[],
  groupOf: RunGroupOf,
  slot: number,
  movedGroup: RunGroup,
): RunDrop {
  const holding = others.filter((task) => groupOf(task.id) === 'holding').length;
  const lineEnd = holding + others.filter((task) => groupOf(task.id) === 'inLine').length;
  const bounds = {
    holding: { first: 0, last: holding },
    inLine: { first: holding, last: lineEnd },
    parked: { first: lineEnd, last: others.length },
  }[movedGroup];
  const landed = Math.min(Math.max(slot, bounds.first), bounds.last);
  if (landed < bounds.last) return { slot: landed, anchor: { kind: 'before', taskId: others[landed].id } };
  // The end of the running agents is not the end of the column: an agent put
  // there would come back last in line after a pause.
  if (movedGroup === 'holding' && holding > 0) {
    return { slot: landed, anchor: { kind: 'after', taskId: others[holding - 1].id } };
  }
  return { slot: landed, anchor: { kind: 'end' } };
}

/**
 * The raw `position` that puts a task at `anchor`, for `TaskRepository.move`,
 * which takes the moved task out before it makes room. Undefined at the end,
 * which a move with no position already means.
 *
 * `movedFrom` is the task's own position when it is already in the column.
 */
export function anchorToRawPosition(
  others: readonly RunOrderTask[],
  anchor: RunOrderAnchor,
  movedFrom: number | null,
): number | undefined {
  const named = anchor.kind === 'end' ? undefined : others.find((task) => task.id === anchor.taskId);
  if (!named) return undefined;
  const namedPosition = movedFrom !== null && named.position > movedFrom ? named.position - 1 : named.position;
  return anchor.kind === 'before' ? namedPosition : namedPosition + 1;
}

/** `ids`, in position order, with `taskId` placed at `anchor`. */
export function idsWithTaskAtAnchor(ids: readonly string[], taskId: string, anchor: RunOrderAnchor): string[] {
  const others = ids.filter((id) => id !== taskId);
  const named = anchor.kind === 'end' ? -1 : others.indexOf(anchor.taskId);
  const index = named === -1 ? others.length : anchor.kind === 'after' ? named + 1 : named;
  return [...others.slice(0, index), taskId, ...others.slice(index)];
}
