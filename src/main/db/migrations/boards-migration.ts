import type Database from 'better-sqlite3';
import { v4 as uuidv4 } from 'uuid';
import { writeTransaction } from '../transaction';

/**
 * A project's boards (#1075), and which one each column is on.
 *
 * Every project has exactly one home board: the board an older build knows
 * about, and the one a column with no `board_id` is on. It is marked by
 * `is_home` and not by position, so reordering the boards never moves a column.
 *
 * `swimlanes.board_id` declares no foreign key, because a teammate's board
 * takes the id `kangentic.json` gives it, and that rewrites `boards.id`.
 *
 * Runs on every open and not once behind a flag: an older build inserts columns
 * with no `board_id`, and those join the home board the next time this one opens
 * the database. Must run after the default columns are seeded.
 */
export function migrateBoards(db: Database.Database): void {
  writeTransaction(db, () => {
    // `name` is null until the project has a second board, which is the first
    // time the home board's name shows anywhere.
    db.exec(`
      CREATE TABLE IF NOT EXISTS boards (
        id TEXT PRIMARY KEY,
        name TEXT,
        position INTEGER NOT NULL,
        is_home INTEGER NOT NULL DEFAULT 0,
        needs_write INTEGER NOT NULL DEFAULT 0,
        unwritten_team_columns TEXT,
        created_at TEXT NOT NULL
      )
    `);
    db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_boards_home ON boards(is_home) WHERE is_home = 1');

    const swimlaneColumns = (db.pragma('table_info(swimlanes)') as Array<{ name: string }>).map((column) => column.name);
    if (!swimlaneColumns.includes('board_id')) {
      db.exec('ALTER TABLE swimlanes ADD COLUMN board_id TEXT DEFAULT NULL');
    }

    let home = db.prepare('SELECT id FROM boards WHERE is_home = 1').get() as { id: string } | undefined;
    if (!home) {
      home = { id: uuidv4() };
      db.prepare('INSERT INTO boards (id, name, position, is_home, created_at) VALUES (?, NULL, 0, 1, ?)')
        .run(home.id, new Date().toISOString());
    }
    db.prepare('UPDATE swimlanes SET board_id = ? WHERE board_id IS NULL OR board_id NOT IN (SELECT id FROM boards)')
      .run(home.id);
  })();
}
