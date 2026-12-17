import type Database from 'better-sqlite3';

/**
 * True once the named table exists in this database. The retrieval worker opens
 * a project's database with migrations off, so a project main has not opened
 * since a table arrived has none yet, and a read of it must come back empty
 * rather than throw. The answer is read each time, not kept: main may migrate
 * the file while the worker's connection stays open.
 */
export function tableExists(db: Database.Database, tableName: string): boolean {
  return db
    .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?")
    .get(tableName) !== undefined;
}
