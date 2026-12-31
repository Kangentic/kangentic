import { msg } from '@lingui/core/runtime-macro';
import { v4 as uuidv4 } from 'uuid';
import { BoardRepository } from '../../db/repositories/board-repository';
import { SwimlaneRepository } from '../../db/repositories/swimlane-repository';
import { getProjectDb } from '../../db/database';
import type { BoardColumnConfig, BoardConfig, ProjectBoard, Swimlane } from '../../../shared/types';
import { FIRST_BOARD_NAME, isSameBoardName } from '../../../shared/board/project-boards';
import { allFileColumns, carriesColumns, fileNamesBoards, otherBoardSections, readObjectList } from './config-helpers';

/**
 * Which board of this project each part of `kangentic.json` is (#1075).
 *
 * The file's top-level `columns` are the home board, as they always were, and
 * `boards` holds the others. A file with no `boards` key says nothing about
 * them: an older branch may be checked out, so nothing is removed for it and
 * nothing is added to it.
 */

export type TopLevelBoard =
  | { kind: 'board'; board: ProjectBoard }
  /** The file names a home board this project has never had. */
  | { kind: 'new' }
  /** The columns are a board this project no longer has, and the file does not say which. */
  | { kind: 'unknown' };

function sameBoardName(left: unknown, right: string | null): boolean {
  return typeof left === 'string' && right !== null && isSameBoardName(left, right);
}

/**
 * The board a file's top-level columns belong to. By the file's own board id
 * first. Then by the board that already has the most of its columns, because
 * each computer makes its own id for the home board while the column ids came
 * from the file. Then by name. A board the file lists under `boards` is not it.
 *
 * `config` is the team's file alone. A column that only `kangentic.local.json`
 * has would make the file look like whatever board it is on.
 *
 * A project that never had a second board takes any file, as before. Past
 * that, a file that matches nothing here is an older branch from before a
 * board was deleted: applying it to whatever board is home now would replace
 * that board's columns, so it is `unknown` and the caller leaves both alone.
 */
export function resolveTopLevelBoard(
  boards: readonly ProjectBoard[],
  lanes: readonly Swimlane[],
  config: BoardConfig,
): TopLevelBoard {
  const fileBoard = config.board;
  const byId = fileBoard?.id ? boards.find((board) => board.id === fileBoard.id) : undefined;
  if (byId) return { kind: 'board', board: byId };
  const listedElsewhere = new Set(otherBoardSections(config).map((section) => section.id));
  const candidates = boards.filter((board) => !listedElsewhere.has(board.id));

  const columns: BoardColumnConfig[] = Array.isArray(config.columns) ? config.columns : [];
  const boardIdByLane = new Map(lanes.map((lane) => [lane.id, lane.board_id]));
  const sharedColumns = new Map<string, number>();
  for (const column of columns) {
    const boardId = column.id ? boardIdByLane.get(column.id) : undefined;
    if (boardId) sharedColumns.set(boardId, (sharedColumns.get(boardId) ?? 0) + 1);
  }
  const [mostShared] = [...sharedColumns].sort((left, right) => right[1] - left[1]);
  const byColumns = mostShared && candidates.find((board) => board.id === mostShared[0]);
  if (byColumns) return { kind: 'board', board: byColumns };

  const byName = candidates.find((board) => sameBoardName(fileBoard?.name, board.name));
  if (byName) return { kind: 'board', board: byName };

  const home = candidates.find((board) => board.is_home);
  const neverHadASecondBoard = boards.length === 1 && home?.name === null;
  if (home && (neverHadASecondBoard || !columns.some((column) => column.id))) return { kind: 'board', board: home };
  return fileNamesBoards(config) ? { kind: 'new' } : { kind: 'unknown' };
}

/** What the board says when the file's columns are a board this project no longer has. */
export const UNKNOWN_BOARD_REASON = msg`kangentic.json holds columns of a deleted board, so it was not applied and edits are not saved to it.`;

/** Is this file `unknown` to the project (see `resolveTopLevelBoard`)? The apply and the write-back both leave it alone. */
export function isUnknownBoardFile(projectId: string, config: BoardConfig | null): boolean {
  if (!config || !carriesColumns(config)) return false;
  const db = getProjectDb(projectId);
  return resolveTopLevelBoard(new BoardRepository(db).list(), new SwimlaneRepository(db).listAll(), config).kind === 'unknown';
}

/**
 * The merged file, with each column only `kangentic.local.json` has on the
 * board it was made on. The local file's top-level columns name no board, and
 * the merge gives them to whichever board `kangentic.json` has at its top, which
 * another branch or a teammate's delete can change. One whose board the file
 * does not have is left out of the apply.
 */
export function withLocalColumnsOnTheirBoard(projectId: string, team: BoardConfig, effective: BoardConfig): BoardConfig {
  const db = getProjectDb(projectId);
  const boards = new BoardRepository(db).list();
  const lanes = new SwimlaneRepository(db).listAll();
  const top = resolveTopLevelBoard(boards, lanes, team);
  const topId = top.kind === 'board' ? top.board.id : undefined;
  const teamColumnIds = columnIdsInFile(team);
  const boardIdByLane = new Map(lanes.map((lane) => [lane.id, lane.board_id]));

  const topColumns: BoardColumnConfig[] = [];
  const movedByBoard = new Map<string, BoardColumnConfig[]>();
  for (const column of readObjectList<BoardColumnConfig>(effective.columns)) {
    const boardId = column.id && !teamColumnIds.has(column.id) ? boardIdByLane.get(column.id) : undefined;
    if (boardId === undefined || boardId === topId) topColumns.push(column);
    else movedByBoard.set(boardId, [...(movedByBoard.get(boardId) ?? []), column]);
  }
  if (movedByBoard.size === 0) return effective;

  const sections = otherBoardSections(effective).map((section) => {
    const board = boards.find((candidate) => candidate.id === section.id)
      ?? boards.find((candidate) => candidate.id !== topId && sameBoardName(section.name, candidate.name));
    const moved = (board && movedByBoard.get(board.id)) ?? [];
    if (moved.length === 0) return section;
    const doneIndex = section.columns.findIndex((column) => column.role === 'done');
    const insertIndex = doneIndex >= 0 ? doneIndex : section.columns.length;
    return { ...section, columns: section.columns.toSpliced(insertIndex, 0, ...moved) };
  });
  return { ...effective, columns: topColumns, ...(fileNamesBoards(effective) ? { boards: sections } : {}) };
}

/** One board's columns in the file, and the board of this project they are. */
export interface BoardSection {
  boardId: string;
  columns: BoardColumnConfig[];
}

/**
 * Match every board in the file to one of this project's, creating the ones it
 * does not have, and take the file's ids, names and order. The top-level board
 * comes first. Runs inside the apply's transaction, on a file that is not
 * `unknown`. `team` is `config` before the local file was merged into it.
 */
export function claimBoardSections(
  boards: BoardRepository,
  lanes: readonly Swimlane[],
  config: BoardConfig,
  team: BoardConfig,
): BoardSection[] {
  const top = resolveTopLevelBoard(boards.list(), lanes, team);
  if (!fileNamesBoards(config)) {
    return [{ boardId: top.kind === 'board' ? top.board.id : boards.home().id, columns: config.columns }];
  }

  const topName = config.board?.name?.trim() || FIRST_BOARD_NAME;
  const topBoard = top.kind === 'board' ? top.board : boards.create({ id: config.board?.id, name: topName });
  const topId = config.board?.id ?? topBoard.id;
  boards.takeFileIdentity(topBoard.id, { id: topId, name: topName });
  boards.setHome(topId);

  const sections: BoardSection[] = [{ boardId: topId, columns: config.columns }];
  const fileSections = otherBoardSections(config);
  const idsInFile = new Set(fileSections.map((section) => section.id));
  const claimed = new Set([topId]);
  for (const fileSection of fileSections) {
    const name = fileSection.name?.trim() || FIRST_BOARD_NAME;
    const current = boards.list();
    const match = current.find((board) => board.id === fileSection.id)
      ?? current.find((board) => !claimed.has(board.id) && !idsInFile.has(board.id) && sameBoardName(name, board.name))
      ?? boards.create({ id: fileSection.id ?? uuidv4(), name });
    const boardId = fileSection.id ?? match.id;
    boards.takeFileIdentity(match.id, { id: boardId, name });
    claimed.add(boardId);
    sections.push({ boardId, columns: fileSection.columns });
  }

  const order = sections.slice(1).map((section) => section.boardId);
  order.splice(Math.min(Math.max(config.board?.position ?? 0, 0), order.length), 0, topId);
  const absent = boards.list().map((board) => board.id).filter((id) => !claimed.has(id));
  boards.reorder([...order, ...absent]);
  return sections;
}

/** What a write-back puts in the team file: the board at its top level, and the others when it lists them. */
export interface BoardExportPlan {
  top: ProjectBoard;
  /** The home board's place among all of them. */
  topPosition: number;
  /** Null when the file does not list boards, which leaves both board keys out of it. */
  others: ProjectBoard[] | null;
}

/**
 * Whether a write-back lists the project's boards. A file that already does
 * keeps doing so. A file that does not gains the list only when there is no
 * board in it to protect, or when a board has a change that never reached a
 * file, so opening an older branch never writes the boards into it.
 *
 * A board left with only ghost columns is one the file dropped, and is not
 * written back.
 */
export function planBoardExport(projectId: string, existingTeamConfig: BoardConfig | null): BoardExportPlan {
  const db = getProjectDb(projectId);
  const repository = new BoardRepository(db);
  const boards = repository.list();
  const lanes = new SwimlaneRepository(db).listAll();
  const home = boards.find((board) => board.is_home) ?? repository.home();
  const listed = boards.filter((board) => board.is_home || lanes.some((lane) => lane.board_id === board.id && !lane.is_ghost));
  const startsTheFile = existingTeamConfig === null || !carriesColumns(existingTeamConfig);
  const listsBoards = fileNamesBoards(existingTeamConfig)
    || repository.idsNeedingWrite().length > 0
    || (startsTheFile && listed.length > 1);
  if (listsBoards) {
    return { top: home, topPosition: listed.findIndex((board) => board.is_home), others: listed.filter((board) => !board.is_home) };
  }
  const resolved = existingTeamConfig ? resolveTopLevelBoard(boards, lanes, existingTeamConfig) : null;
  return { top: resolved?.kind === 'board' ? resolved.board : home, topPosition: 0, others: null };
}

/** The team file with each copied board it does not list yet, for the split (`setUnwrittenTeamColumns`). */
export function withUnwrittenTeamBoards(projectId: string, team: BoardConfig | null): BoardConfig | null {
  if (!team) return team;
  const inFile = otherBoardSections(team);
  const listed = new Set([team.board?.id, ...inFile.map((section) => section.id)]);
  const unwritten = new BoardRepository(getProjectDb(projectId)).unwrittenTeamSections().filter((section) => !listed.has(section.id));
  return unwritten.length === 0 ? team : { ...team, boards: [...inFile, ...unwritten] };
}

/** These boards' changes are in the file now. Every board's, with no `boardIds`. */
export function noteBoardsWritten(projectId: string, boardIds?: readonly string[]): void {
  new BoardRepository(getProjectDb(projectId)).noteWritten(boardIds);
}

/** The boards with something `noteBoardsWritten` would clear. */
export function boardsNotWritten(projectId: string): string[] {
  return new BoardRepository(getProjectDb(projectId)).idsNotWritten();
}

/** The file's current columns for a board, wherever it has them. A board just promoted to home is still under `boards`. */
export function fileColumnsOf(config: BoardConfig | null, board: ProjectBoard, isTop: boolean): BoardColumnConfig[] | undefined {
  const section = otherBoardSections(config).find(
    (candidate) => candidate.id === board.id || (!candidate.id && sameBoardName(candidate.name, board.name)),
  );
  if (section) return section.columns;
  const topId = config?.board?.id;
  return (topId === undefined ? isTop : topId === board.id) ? config?.columns : undefined;
}

/** Every column id the file names, on any board. */
export function columnIdsInFile(config: BoardConfig): Set<string> {
  return new Set(allFileColumns(config).map((column) => column.id).filter((id): id is string => typeof id === 'string'));
}
