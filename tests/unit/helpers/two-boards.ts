import Database from 'better-sqlite3';
import type { ProjectBoard, Swimlane } from '../../../src/shared/types';
import { runProjectMigrations } from '../../../src/main/db/migrations/project-schema';
import { BoardRepository } from '../../../src/main/db/repositories/board-repository';
import { SwimlaneRepository } from '../../../src/main/db/repositories/swimlane-repository';

export interface TwoBoards {
  db: Database.Database;
  boards: BoardRepository;
  swimlanes: SwimlaneRepository;
  home: ProjectBoard;
  other: ProjectBoard;
  /** A column of one board by name. Both boards use the same names, so a name alone is never enough. */
  column: (board: 'home' | 'other', name: string) => Swimlane;
}

/**
 * A project with two boards whose columns have identical names in the same
 * order: the case where any lookup by name, by role or by "the next column"
 * that forgets the board finds the other board's column.
 */
export function openTwoBoards(): TwoBoards {
  const db = new Database(':memory:');
  runProjectMigrations(db);
  const boards = new BoardRepository(db);
  const swimlanes = new SwimlaneRepository(db);
  const home = boards.home();
  const other = boards.create({ name: 'Bugfix' });
  for (const column of swimlanes.listHome()) {
    swimlanes.create({
      board_id: other.id,
      name: column.name,
      role: column.role ?? undefined,
      position: column.position,
      is_archived: column.is_archived,
      auto_spawn: column.auto_spawn,
    });
  }
  return {
    db, boards, swimlanes, home, other,
    column: (board, name) => {
      const boardId = board === 'home' ? home.id : other.id;
      const found = swimlanes.listForBoard(boardId).find((candidate) => candidate.name === name);
      if (!found) throw new Error(`The ${board} board has no ${name} column.`);
      return found;
    },
  };
}
