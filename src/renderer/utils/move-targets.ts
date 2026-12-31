import { i18n } from '@lingui/core';
import { msg, plural } from '@lingui/core/runtime-macro';
import type { ProjectBoard, Swimlane } from '../../shared/types';
import { boardNameOf } from '../../shared/board/project-boards';

/** A board as a move list names it. */
export type MoveBoard = Pick<ProjectBoard, 'id' | 'name'>;

/**
 * A column a task can be moved to by a list or a hotkey: not Done, not hidden,
 * not a ghost. Every write path stores Done as archived, but nothing in the
 * schema holds the two together, so the role is checked too.
 */
export function isMoveDestination(lane: Pick<Swimlane, 'role' | 'is_archived' | 'is_ghost'>): boolean {
  return lane.role !== 'done' && !lane.is_archived && !lane.is_ghost;
}

const NO_BOARDS: readonly MoveBoard[] = [];

/** A project's boards out of the project store, as one stable empty list until they load. */
export function moveBoardsOf(
  boardsByProject: Readonly<Record<string, { boards: readonly MoveBoard[] } | undefined>>,
  projectId: string | null | undefined,
): readonly MoveBoard[] {
  return (projectId ? boardsByProject[projectId]?.boards : undefined) ?? NO_BOARDS;
}

/** Where a Move to list can send a card (#1075): its own board's columns, then each other board's. */
export interface MoveTargets {
  own: Swimlane[];
  others: { boardId: string; boardName: string; lanes: Swimlane[] }[];
}

/**
 * Split a project's columns into the board being moved from and the others.
 *
 * `lanes` is every column of the project. `boardId` null means the board is not
 * known, so the list is flat, as it is with one board. The others come in the
 * order `boards` has them, and a board with no column left to offer is not listed.
 */
export function moveTargetsOf({ lanes, boards, boardId, accepts }: {
  lanes: readonly Swimlane[];
  boards: readonly MoveBoard[];
  boardId: string | null;
  accepts: (lane: Swimlane) => boolean;
}): MoveTargets {
  const own: Swimlane[] = [];
  const others: MoveTargets['others'] = [];
  for (const lane of lanes) {
    if (!accepts(lane)) continue;
    if (boardId === null || lane.board_id === boardId) {
      own.push(lane);
      continue;
    }
    const listed = others.find((other) => other.boardId === lane.board_id);
    if (listed) {
      listed.lanes.push(lane);
      continue;
    }
    const board = boards.find((candidate) => candidate.id === lane.board_id);
    others.push({ boardId: lane.board_id, boardName: boardNameOf(board ?? { name: null }), lanes: [lane] });
  }
  const positionOf = (listedBoardId: string): number => {
    const index = boards.findIndex((board) => board.id === listedBoardId);
    return index === -1 ? boards.length : index;
  };
  others.sort((left, right) => positionOf(left.boardId) - positionOf(right.boardId));
  return { own, others };
}

/** Is there anywhere to go? */
export function hasMoveTargets(targets: MoveTargets): boolean {
  return targets.own.length > 0 || targets.others.length > 0;
}

/** The board a column is on, or null when the column is not in the list. */
export function boardIdOfLane(lanes: readonly Swimlane[], laneId: string): string | null {
  return lanes.find((lane) => lane.id === laneId)?.board_id ?? null;
}

/**
 * The toast line for a card that went to another board, which names that board
 * too: its column's name alone may match one on the board in view. Null for a
 * move inside one board, whose hosts have a line of their own.
 */
export function movedToBoardMessage({ taskTitle, fromLaneId, toLaneId, lanes, boards }: {
  taskTitle: string;
  fromLaneId: string;
  toLaneId: string;
  lanes: readonly Swimlane[];
  boards: readonly MoveBoard[];
}): string | null {
  return arrivedOnBoardMessage({ taskTitles: [taskTitle], fromBoardId: boardIdOfLane(lanes, fromLaneId), toLaneId, lanes, boards });
}

/** The same line for tasks that came from the backlog while `fromBoardId` was the board in view. */
export function arrivedOnBoardMessage({ taskTitles, fromBoardId, toLaneId, lanes, boards }: {
  taskTitles: readonly string[];
  fromBoardId: string | null;
  toLaneId: string;
  lanes: readonly Swimlane[];
  boards: readonly MoveBoard[];
}): string | null {
  const target = lanes.find((lane) => lane.id === toLaneId);
  if (!target || taskTitles.length === 0 || fromBoardId === null || target.board_id === fromBoardId) return null;
  const columnName = target.name;
  const boardName = boardNameOf(boards.find((board) => board.id === target.board_id) ?? { name: null });
  if (taskTitles.length === 1) {
    const taskTitle = taskTitles[0];
    return i18n._(msg`"${{ taskTitle }}" is now in ${{ columnName }} on ${{ boardName }}.`);
  }
  const taskCount = taskTitles.length;
  return i18n._(msg`${plural({ taskCount }, {
    one: msg`# task is now in ${{ columnName }} on ${{ boardName }}.`,
    other: msg`# tasks are now in ${{ columnName }} on ${{ boardName }}.`,
  })}`);
}
