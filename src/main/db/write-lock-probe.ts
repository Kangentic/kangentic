/**
 * Whether another connection holds a project database's write lock right now.
 *
 * The retrieval client asks this before it leaves a slow worker running in a
 * background app (`retrieval-client.ts`). A held write lock is why a stuck
 * worker is killed: main's own writes would wait out their 5 s busy timeout and
 * fail with `SQLITE_BUSY` (Sentry DESKTOP-5V). The answer has to hold for a
 * worker the OS stopped in the middle of a transaction, which cannot say so
 * itself, so this asks SQLite: an immediate transaction with no busy wait fails
 * with `SQLITE_BUSY` at once when another connection has the lock.
 *
 * Only the connections main has open are asked. A lock on a database main has
 * not opened blocks none of main's writes. The pty host's transcript writer
 * holds the lock for a flush too, and reads as held, which keeps the kill: the
 * safe direction.
 */

import type Database from 'better-sqlite3';
import { getOpenProjectDb, openProjectDbIds } from './database';
import { errorCodeOf } from '../../shared/error-reporting/handled-error-copy';

function rollbackQuietly(db: Database.Database): void {
  try {
    db.exec('ROLLBACK');
  } catch {
    // report-ok: the error that brought us here is rethrown and reported by the caller (`writeLockProbeReporter`).
  }
}

/** Whether another connection holds `db`'s write lock. Throws what SQLite throws for anything but `SQLITE_BUSY`. */
export function writeLockHeldElsewhere(db: Database.Database): boolean {
  // Main never awaits inside a transaction, so an open one on a timer's turn is
  // its own, and only another connection could be waiting on it.
  if (db.inTransaction) return false;
  const busyTimeoutMs = Number(db.pragma('busy_timeout', { simple: true }));
  db.pragma('busy_timeout = 0');
  try {
    db.exec('BEGIN IMMEDIATE');
    db.exec('ROLLBACK');
    return false;
  } catch (error) {
    if (errorCodeOf(error) === 'SQLITE_BUSY') return true;
    // A ROLLBACK that failed would leave main holding the lock, and every later
    // probe would read free from the `inTransaction` return above.
    if (db.inTransaction) rollbackQuietly(db);
    throw error;
  } finally {
    db.pragma(`busy_timeout = ${busyTimeoutMs}`);
  }
}

/** Whether another connection holds the write lock of any project database main has open. */
export function anotherConnectionHoldsWriteLock(): boolean {
  for (const projectId of openProjectDbIds()) {
    const db = getOpenProjectDb(projectId);
    if (db && writeLockHeldElsewhere(db)) return true;
  }
  return false;
}
