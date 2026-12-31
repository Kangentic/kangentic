import type Database from 'better-sqlite3';
import { BoardRepository } from '../../db/repositories/board-repository';
import { SwimlaneRepository } from '../../db/repositories/swimlane-repository';
import { TaskRepository } from '../../db/repositories/task-repository';
import { boardNameOf, boardWithName } from '../../../shared/board/project-boards';
import type { ProjectBoard, Swimlane, Task } from '../../../shared/types';
import type { CommandContext } from './types';

/**
 * Which board of a project a command is about (#1075), beside
 * `column-resolver.ts`, which finds a column on it. A board name means nothing
 * in a project with one board, so none of these refuses or labels anything
 * there, and every message stays what it was.
 *
 * Here and not in the MCP tools, because a paired phone calls the commands
 * directly.
 */

/** What both resolvers need of a context. */
type BoardContext = Pick<CommandContext, 'via' | 'ownBoardTaskId' | 'findBoardsNamed'>;

function quotedNames(boards: readonly ProjectBoard[]): string {
  return boards.map((board) => `"${boardNameOf(board)}"`).join(', ');
}

/** The board the caller asked for by name or id, null when it named none, or why there is no such board. */
function namedBoard(
  boards: readonly ProjectBoard[],
  context: BoardContext,
  requested: unknown,
): ProjectBoard | null | { error: string } {
  if (requested === undefined || requested === null) return null;
  // The phone and the devtools proxy pass parameters no schema has checked.
  if (typeof requested !== 'string') return { error: 'board must be the name or id of a board.' };
  const name = requested.trim();
  if (!name) return null;
  const board = boards.find((candidate) => candidate.id === name) ?? boardWithName(boards, name);
  if (board) return board;
  const elsewhere = context.findBoardsNamed?.(name) ?? [];
  if (elsewhere.length > 0) {
    return { error: `This project has no board named "${name}". ${boardsElsewhereHint(elsewhere)}` };
  }
  return {
    error: boards.length === 1
      ? `No board named "${name}". This project has one board, so leave \`board\` out.`
      : `No board named "${name}". This project's boards: ${quotedNames(boards)}.`,
  };
}

/** A board of the name a caller gave, in a project it did not. */
export interface BoardElsewhere {
  projectId: string;
  projectName: string;
  /** Another project has the same name, so only the id reaches this one. */
  isProjectNameShared: boolean;
  boardId: string;
  boardName: string;
}

/** The exact arguments that reach a board of another project. Ids once a name is not enough. */
export function boardsElsewhereHint(matches: readonly BoardElsewhere[]): string {
  if (matches.length === 1) {
    const [match] = matches;
    return `"${match.projectName}" has one: pass project: "${match.isProjectNameShared ? match.projectId : match.projectName}" and board: "${match.boardName}".`;
  }
  const choices = matches.map((match) => `project: "${match.projectId}" (${match.projectName}) with board: "${match.boardName}"`);
  return `Several projects have one: ${choices.join(', or ')}. Pass the one you mean, or ask the user.`;
}

/** The board an existing task is on, the home board for a task whose column is gone. */
export function boardIdOfTask(db: Database.Database, task: Pick<Task, 'swimlane_id'>): string {
  return new SwimlaneRepository(db).getById(task.swimlane_id)?.board_id ?? new BoardRepository(db).home().id;
}

/**
 * The one board to make or change something on. With several boards and none
 * named it is a refusal, never a guess: nothing tells which one the user has in
 * mind, and the board on screen may be another.
 *
 * Two callers have a board without naming one. A task's agent that names no
 * project means the board its task is on (`ownBoardTaskId`), and a phone shows
 * the home board.
 *
 * `consequence` is a sentence saying what did not happen.
 */
export function requireBoard(
  db: Database.Database,
  context: BoardContext,
  requested: unknown,
  consequence: string,
): { board: ProjectBoard; several: boolean } | { error: string } {
  const boards = new BoardRepository(db).list();
  const several = boards.length > 1;
  const named = namedBoard(boards, context, requested);
  if (named && 'error' in named) return { error: `${named.error} ${consequence}` };
  if (named) return { board: named, several };
  if (!several || context.via === 'phone') return { board: boards[0], several };
  const ownTask = context.ownBoardTaskId ? new TaskRepository(db).getById(context.ownBoardTaskId) : undefined;
  const ownBoard = ownTask && boards.find((board) => board.id === boardIdOfTask(db, ownTask));
  if (ownBoard) return { board: ownBoard, several };
  return {
    error: `This project has several boards: ${quotedNames(boards)}. Pass \`board\` with the one the user means, or ask them which. ${consequence}`,
  };
}

/** The boards a read covers: the one named, or every board of the project. */
export interface BoardsRead {
  boards: ProjectBoard[];
  /** Whether the project has more than one board, whatever this read covers. */
  several: boolean;
  /** The caller named one of several boards, so this read leaves the others out. */
  isOneOfSeveral: boolean;
  /** False only for a column of a board the caller left out. */
  covers: (columnId: string) => boolean;
  /** The board's name when the read covers several, for a line that would otherwise be ambiguous. */
  boardName: (columnId: string) => string | undefined;
  /** "Bugfix > Review" when the read covers several boards, else the column's name alone. */
  columnLabel: (columnId: string, columnName: string) => string;
}

export function boardsToRead(db: Database.Database, context: BoardContext, requested?: unknown): BoardsRead | { error: string } {
  const allBoards = new BoardRepository(db).list();
  const named = namedBoard(allBoards, context, requested);
  if (named && 'error' in named) return named;
  const boards = named ? [named] : allBoards;
  if (allBoards.length === 1) {
    return { boards, several: false, isOneOfSeveral: false, covers: () => true, boardName: () => undefined, columnLabel: (_columnId, columnName) => columnName };
  }
  const boardIdByColumn = new Map(new SwimlaneRepository(db).listAll().map((column) => [column.id, column.board_id]));
  const nameById = new Map(boards.map((board) => [board.id, boardNameOf(board)]));
  const nameOfColumn = (columnId: string): string | undefined => nameById.get(boardIdByColumn.get(columnId) ?? '');
  const boardName = (columnId: string): string | undefined => (boards.length > 1 ? nameOfColumn(columnId) : undefined);
  return {
    boards,
    several: true,
    isOneOfSeveral: named !== null && named !== undefined,
    covers: (columnId) => nameOfColumn(columnId) !== undefined,
    boardName,
    columnLabel: (columnId, columnName) => {
      const name = boardName(columnId);
      return name === undefined ? columnName : `${name} > ${columnName}`;
    },
  };
}

/** The columns of a read, each board's together, in the order the boards are in. */
export function columnsByBoard(read: BoardsRead, columns: readonly Swimlane[]): Array<{ board: ProjectBoard; columns: Swimlane[] }> {
  if (read.boards.length === 1) return [{ board: read.boards[0], columns: columns.filter((column) => read.covers(column.id)) }];
  return read.boards.map((board) => ({ board, columns: columns.filter((column) => column.board_id === board.id) }));
}

/** What a reply adds after a column's name when the project has several boards. */
export function onBoardNote(resolved: { board: ProjectBoard; several: boolean }): string {
  return resolved.several ? ` on the "${boardNameOf(resolved.board)}" board` : '';
}
