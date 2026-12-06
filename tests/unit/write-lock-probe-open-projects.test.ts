/**
 * `anotherConnectionHoldsWriteLock` (src/main/db/write-lock-probe.ts): asks every project
 * database main has open, and `src/main/index.ts` hands it to the retrieval client. A held lock
 * on any of them keeps a stuck worker's kill (Sentry DESKTOP-5V), so one held lock among
 * several free ones must read held.
 *
 * Real better-sqlite3 connections to two WAL files; only the registry of open databases is mocked.
 */

import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type DatabaseType from 'better-sqlite3';
import { openTestDatabase } from './helpers/test-database';

const registry = vi.hoisted(() => ({
  openIds: [] as string[],
  byId: new Map<string, unknown>(),
}));

vi.mock('../../src/main/db/database', () => ({
  openProjectDbIds: () => [...registry.openIds],
  getOpenProjectDb: (projectId: string) => registry.byId.get(projectId) ?? null,
}));

import { anotherConnectionHoldsWriteLock } from '../../src/main/db/write-lock-probe';

describe('anotherConnectionHoldsWriteLock', () => {
  const directories: string[] = [];
  const open: DatabaseType.Database[] = [];

  beforeEach(() => {
    registry.openIds = [];
    registry.byId.clear();
  });

  afterEach(() => {
    for (const database of open.splice(0)) database.close();
    for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
  });

  /** A project database main holds (busy timeout 5 s), and another connection to the same file. */
  function project(projectId: string): { main: DatabaseType.Database; other: DatabaseType.Database } {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-write-lock-open-projects-'));
    directories.push(directory);
    const file = path.join(directory, `${projectId}.db`);
    const other = openTestDatabase(file);
    open.push(other);
    other.exec('PRAGMA journal_mode = WAL');
    other.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
    const main = openTestDatabase(file, { databaseOptions: { timeout: 5_000 } });
    open.push(main);
    registry.openIds.push(projectId);
    registry.byId.set(projectId, main);
    return { main, other };
  }

  it('reads free with no project database open', () => {
    expect(anotherConnectionHoldsWriteLock()).toBe(false);
  });

  it('reads free when every open project database is free', () => {
    project('project-1');
    project('project-2');

    expect(anotherConnectionHoldsWriteLock()).toBe(false);
  });

  // Red-green: stopping at the first database, or asking only it, reads this free.
  it('reads held when only the second project\'s database has its write lock held', () => {
    project('project-1');
    const second = project('project-2');
    second.other.exec('BEGIN IMMEDIATE');

    expect(anotherConnectionHoldsWriteLock()).toBe(true);

    second.other.exec('ROLLBACK');
    expect(anotherConnectionHoldsWriteLock()).toBe(false);
  });

  it('skips a project whose connection is no longer open', () => {
    registry.openIds.push('project-closed');
    project('project-2');

    expect(anotherConnectionHoldsWriteLock()).toBe(false);
  });
});

describe('src/main/index.ts wiring', () => {
  // index.ts boots Electron and cannot be imported, so its text is read, as the other
  // install pins do (ipc-handler-report.test.ts, passkey-guard-wiring.test.ts).
  const indexSource = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', 'index.ts'), 'utf8');

  it('imports the probe and hands it to the retrieval client', () => {
    expect(indexSource).toMatch(/import\s*\{\s*anotherConnectionHoldsWriteLock\s*\}\s*from\s*'\.\/db\/write-lock-probe'/);
    expect(indexSource).toMatch(/retrievalClient\.setWriteLockProbe\(\s*anotherConnectionHoldsWriteLock\s*\)/);
  });
});
