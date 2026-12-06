/**
 * `writeLockHeldElsewhere` (src/main/db/write-lock-probe.ts): whether another
 * connection holds a database's write lock right now. The retrieval client keeps
 * a slow worker running in a background app only when it does not, since a held
 * lock makes every write on main wait out its busy timeout (Sentry DESKTOP-5V).
 * If the probe read a held lock as free, a stuck worker would be left holding
 * it; if it waited, it would hold main for the busy timeout it exists to avoid.
 *
 * Real better-sqlite3 connections to one WAL file, so the lock is SQLite's own.
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type DatabaseType from 'better-sqlite3';
import { writeLockHeldElsewhere } from '../../src/main/db/write-lock-probe';
import { openTestDatabase } from './helpers/test-database';

describe('writeLockHeldElsewhere', () => {
  const directories: string[] = [];
  const open: DatabaseType.Database[] = [];

  afterEach(() => {
    for (const database of open.splice(0)) database.close();
    for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  });

  /** A WAL database, the connection main would hold (busy timeout 5 s), and another one. */
  function twoConnections(): { main: DatabaseType.Database; other: DatabaseType.Database } {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-write-lock-probe-'));
    directories.push(directory);
    const file = path.join(directory, 'project.db');
    const other = openTestDatabase(file);
    open.push(other);
    other.exec('PRAGMA journal_mode = WAL');
    other.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
    const main = openTestDatabase(file, { databaseOptions: { timeout: 5_000 } });
    open.push(main);
    return { main, other };
  }

  it('reads held at once while another connection is inside a write transaction', () => {
    const { main, other } = twoConnections();
    other.exec("BEGIN IMMEDIATE; INSERT INTO items (name) VALUES ('held')");

    const startedAt = performance.now();
    expect(writeLockHeldElsewhere(main)).toBe(true);
    // No busy wait: main's 5 s timeout would otherwise be spent here.
    expect(performance.now() - startedAt).toBeLessThan(1_000);
    expect(main.inTransaction).toBe(false);
  });

  it('reads free when no other connection writes, and leaves no transaction or row behind', () => {
    const { main, other } = twoConnections();

    expect(writeLockHeldElsewhere(main)).toBe(false);
    expect(main.inTransaction).toBe(false);
    // The lock was given back: the other connection can write at once.
    other.exec("INSERT INTO items (name) VALUES ('after')");
    expect(main.prepare('SELECT COUNT(*) AS count FROM items').get()).toEqual({ count: 1 });
  });

  it('reads free once the other connection commits', () => {
    const { main, other } = twoConnections();
    other.exec("BEGIN IMMEDIATE; INSERT INTO items (name) VALUES ('held')");
    expect(writeLockHeldElsewhere(main)).toBe(true);

    other.exec('COMMIT');
    expect(writeLockHeldElsewhere(main)).toBe(false);
  });

  it('gives the connection its busy timeout back, held or free', () => {
    const { main, other } = twoConnections();
    writeLockHeldElsewhere(main);
    expect(main.pragma('busy_timeout', { simple: true })).toBe(5_000);

    other.exec('BEGIN IMMEDIATE');
    writeLockHeldElsewhere(main);
    expect(main.pragma('busy_timeout', { simple: true })).toBe(5_000);
  });

  it('reads free on a connection already inside its own transaction, and leaves it open', () => {
    const { main } = twoConnections();
    main.exec('BEGIN IMMEDIATE');

    expect(writeLockHeldElsewhere(main)).toBe(false);
    expect(main.inTransaction).toBe(true);
    main.exec('ROLLBACK');
  });

  /** An error carrying a SQLite code, as better-sqlite3 throws one. */
  function sqliteError(code: string): Error {
    return Object.assign(new Error(`simulated ${code}`), { code });
  }

  // Red-green: reading every failure as held would swallow this one and keep a worker running
  // on a database main cannot even probe; skipping the finally would leave busy_timeout at 0.
  it('rethrows a failure that is not SQLITE_BUSY, and gives the busy timeout back', () => {
    const { main } = twoConnections();
    const failure = sqliteError('SQLITE_ERROR');
    const realExec = main.exec.bind(main);
    vi.spyOn(main, 'exec').mockImplementation((sql: string) => {
      if (sql === 'BEGIN IMMEDIATE') throw failure;
      return realExec(sql);
    });

    expect(() => writeLockHeldElsewhere(main)).toThrow(failure);
    expect(main.pragma('busy_timeout', { simple: true })).toBe(5_000);
    expect(main.inTransaction).toBe(false);
  });

  // Red-green: without the quiet rollback, main would keep the write lock it just took and every
  // later probe would read free from the inTransaction return.
  it('leaves the connection out of its transaction when the ROLLBACK itself fails', () => {
    const { main, other } = twoConnections();
    const failure = sqliteError('SQLITE_IOERR');
    const realExec = main.exec.bind(main);
    let rollbackCalls = 0;
    vi.spyOn(main, 'exec').mockImplementation((sql: string) => {
      if (sql === 'ROLLBACK') {
        rollbackCalls += 1;
        if (rollbackCalls === 1) throw failure;
      }
      return realExec(sql);
    });

    expect(() => writeLockHeldElsewhere(main)).toThrow(failure);
    expect(main.inTransaction).toBe(false);
    expect(main.pragma('busy_timeout', { simple: true })).toBe(5_000);
    // The lock was given back: another connection can take it at once.
    other.exec('BEGIN IMMEDIATE');
    other.exec('ROLLBACK');
  });
});
