import { v4 as uuidv4 } from 'uuid';
import type Database from 'better-sqlite3';
import type { ProjectBoard } from '../../../shared/types';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { writeTransaction } from '../transaction';

interface BoardRow {
  id: string;
  name: string | null;
  position: number;
  is_home: number;
  created_at: string;
}

function toBoard(row: BoardRow): ProjectBoard {
  return { ...row, is_home: Boolean(row.is_home) };
}

/** A project's boards. Rows only: `src/main/project-boards/` owns what creating or deleting one does. */
export class BoardRepository {
  constructor(private db: Database.Database) {}

  list(): ProjectBoard[] {
    return (this.db.prepare('SELECT * FROM boards ORDER BY position ASC, rowid ASC').all() as BoardRow[]).map(toBoard);
  }

  getById(id: string): ProjectBoard | undefined {
    const row = this.db.prepare('SELECT * FROM boards WHERE id = ?').get(id) as BoardRow | undefined;
    return row ? toBoard(row) : undefined;
  }

  /** The board a column with no board of its own is on. The migration makes it, so every project has one. */
  home(): ProjectBoard {
    const row = this.db.prepare('SELECT * FROM boards WHERE is_home = 1').get() as BoardRow | undefined;
    if (!row) throw new Error('This project has no home board.');
    return toBoard(row);
  }

  /** Add a board after the others. */
  create(input: { name: string; id?: string }): ProjectBoard {
    const { next } = this.db.prepare('SELECT COALESCE(MAX(position), -1) + 1 AS next FROM boards').get() as { next: number };
    const board: ProjectBoard = {
      id: input.id ?? uuidv4(),
      name: input.name,
      position: next,
      is_home: false,
      created_at: new Date().toISOString(),
    };
    this.db.prepare('INSERT INTO boards (id, name, position, is_home, created_at) VALUES (?, ?, ?, 0, ?)')
      .run(board.id, board.name, board.position, board.created_at);
    return board;
  }

  rename(id: string, name: string): ProjectBoard {
    this.db.prepare('UPDATE boards SET name = ? WHERE id = ?').run(name, id);
    const board = this.getById(id);
    if (!board) throw new RefusalError(`Board ${id} not found`);
    return board;
  }

  /** `ids` is the new order, and names every board once. */
  reorder(ids: string[]): void {
    const known = new Set(this.list().map((board) => board.id));
    if (ids.length !== known.size || new Set(ids).size !== ids.length || ids.some((id) => !known.has(id))) {
      throw new RefusalError('The new order must list every board of the project once.');
    }
    writeTransaction(this.db, () => {
      const update = this.db.prepare('UPDATE boards SET position = ? WHERE id = ?');
      ids.forEach((id, index) => update.run(index, id));
    })();
  }
}
