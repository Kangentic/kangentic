import { v4 as uuidv4 } from 'uuid';
import type Database from 'better-sqlite3';
import type { BoardColumnConfig, BoardSectionConfig, ProjectBoard } from '../../../shared/types';
import { RefusalError } from '../../../shared/error-reporting/refusal';
import { writeTransaction } from '../transaction';

interface BoardRow {
  id: string;
  name: string | null;
  position: number;
  is_home: number;
  /** 1 while a change to the board has not reached `kangentic.json` (`planBoardExport`). */
  needs_write: number;
  /** See `setUnwrittenTeamColumns`. JSON, or null. */
  unwritten_team_columns: string | null;
  created_at: string;
}

function toBoard(row: BoardRow): ProjectBoard {
  return { id: row.id, name: row.name, position: row.position, is_home: Boolean(row.is_home), created_at: row.created_at };
}

/**
 * Note that a column of another board than the home board was edited, so the
 * next write-back lists the boards even in a file that does not yet. The home
 * board's columns are in every file, so an edit there needs no note.
 */
export function noteColumnEdited(db: Database.Database, columnId: string): void {
  db.prepare('UPDATE boards SET needs_write = 1 WHERE is_home = 0 AND id = (SELECT board_id FROM swimlanes WHERE id = ?)').run(columnId);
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
    this.db.prepare('INSERT INTO boards (id, name, position, is_home, needs_write, created_at) VALUES (?, ?, ?, 0, 1, ?)')
      .run(board.id, board.name, board.position, board.created_at);
    return board;
  }

  rename(id: string, name: string): ProjectBoard {
    this.db.prepare('UPDATE boards SET name = ?, needs_write = 1 WHERE id = ?').run(name, id);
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
    if ([...known].every((id, index) => id === ids[index])) return;
    writeTransaction(this.db, () => {
      const update = this.db.prepare('UPDATE boards SET position = ? WHERE id = ?');
      ids.forEach((id, index) => update.run(index, id));
      this.db.prepare('UPDATE boards SET needs_write = 1 WHERE is_home = 1').run();
    })();
  }

  /** Make a board the home board, in place of the one that is. */
  setHome(id: string): void {
    writeTransaction(this.db, () => {
      this.db.prepare('UPDATE boards SET is_home = 0 WHERE is_home = 1 AND id <> ?').run(id);
      this.db.prepare('UPDATE boards SET is_home = 1 WHERE id = ?').run(id);
    })();
  }

  /** Give a board the id and name `kangentic.json` has for it. Its columns and this project's saved workflow plans follow the id. */
  takeFileIdentity(currentId: string, identity: { id: string; name: string }): void {
    writeTransaction(this.db, () => {
      this.db.prepare('UPDATE boards SET id = ?, name = ? WHERE id = ?').run(identity.id, identity.name, currentId);
      if (identity.id !== currentId) {
        this.db.prepare('UPDATE swimlanes SET board_id = ? WHERE board_id = ?').run(identity.id, currentId);
        this.moveSavedPlans(currentId, identity.id);
      }
    })();
  }

  /** A plan not started yet names its tasks' boards by id, and one that is gone refuses the start. */
  private moveSavedPlans(fromId: string, toId: string): void {
    this.db.prepare(`
      UPDATE workflows SET draft_json = (
        SELECT json_set(workflows.draft_json, '$.tasks', json_group_array(
          json(CASE WHEN json_extract(task.value, '$.board_id') = @fromId THEN json_set(task.value, '$.board_id', @toId) ELSE task.value END)
        ))
        FROM json_each(workflows.draft_json, '$.tasks') AS task
      )
      WHERE CASE WHEN json_valid(draft_json) THEN EXISTS (
        SELECT 1 FROM json_each(workflows.draft_json, '$.tasks') AS task WHERE json_extract(task.value, '$.board_id') = @fromId
      ) ELSE 0 END
    `).run({ fromId, toId });
  }

  /** The boards with a change that never reached `kangentic.json`. */
  idsNeedingWrite(): string[] {
    return (this.db.prepare('SELECT id FROM boards WHERE needs_write = 1').all() as Array<{ id: string }>).map((row) => row.id);
  }

  /** Exactly these boards have a change still to write. */
  setNeedingWrite(ids: readonly string[]): void {
    const pending = new Set(ids);
    writeTransaction(this.db, () => {
      const update = this.db.prepare('UPDATE boards SET needs_write = ? WHERE id = ?');
      for (const board of this.list()) update.run(pending.has(board.id) ? 1 : 0, board.id);
    })();
  }

  /**
   * Keep a copied board's columns as its team should have them until a
   * `kangentic.json` lists the board. Until then nothing else says which of its
   * settings are only this computer's: a column with a local entry and no team
   * one reads as a column only this computer has.
   */
  setUnwrittenTeamColumns(id: string, columns: readonly BoardColumnConfig[]): void {
    this.db.prepare('UPDATE boards SET unwritten_team_columns = ? WHERE id = ?').run(JSON.stringify(columns), id);
  }

  unwrittenTeamSections(): BoardSectionConfig[] {
    const rows = this.db.prepare('SELECT * FROM boards WHERE unwritten_team_columns IS NOT NULL').all() as BoardRow[];
    return rows.map((row) => ({
      id: row.id,
      ...(row.name === null ? {} : { name: row.name }),
      columns: JSON.parse(row.unwritten_team_columns ?? '[]') as BoardColumnConfig[],
    }));
  }

  /** The boards `noteWritten` has something to clear for. */
  idsNotWritten(): string[] {
    const rows = this.db.prepare('SELECT id FROM boards WHERE needs_write = 1 OR unwritten_team_columns IS NOT NULL').all();
    return (rows as Array<{ id: string }>).map((row) => row.id);
  }

  /** These boards' changes reached the file. */
  noteWritten(ids: readonly string[] = this.idsNotWritten()): void {
    writeTransaction(this.db, () => {
      const update = this.db.prepare('UPDATE boards SET needs_write = 0, unwritten_team_columns = NULL WHERE id = ?');
      for (const id of ids) update.run(id);
    })();
  }

  /**
   * Remove a board that has no columns left. One that still has any stays,
   * because a column whose board is gone would join the home board.
   */
  deleteIfEmpty(id: string): boolean {
    return this.db.prepare('DELETE FROM boards WHERE id = ? AND is_home = 0 AND NOT EXISTS (SELECT 1 FROM swimlanes WHERE board_id = ?)')
      .run(id, id).changes > 0;
  }
}
