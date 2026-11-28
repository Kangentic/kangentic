/**
 * Pins the `shouldContinue()` checks `TranscriptArchive` makes after an await
 * (Sentry DESKTOP-61: a project closed for deletion shuts the worker's
 * better-sqlite3 handle during an await, and the next statement threw
 * `TypeError: The database connection is not open`). Each test closes a real
 * database at the await in question and flips `shouldContinue` false, then
 * asserts the call resolves with the result it had so far.
 *
 * Red-green, one reverted line per test, in `src/main/retrieval/archive/transcript-archive.ts`:
 * - sweep, after the purge: `if (!shouldContinue()) return result;` after `await this.purgeOrphans(...)`.
 * - sweep, in the stat loop: `if (!shouldContinue()) return result;` after the `fs.promises.stat` await.
 * - purgeOrphans, after `deleteRows`: `if (!shouldContinue()) return purged;`. The
 *   flag-only variant reads the state row, so it fails when the state delete runs.
 * - deleteRows, between batches: `if (!shouldContinue()) return;` after `awaitWriteTurn`.
 *
 * The write turn is replaced by a hook, so a test decides what happens during it.
 *
 * Tier: Unit.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type DatabaseType from 'better-sqlite3';

const turnHook = vi.hoisted(() => ({ onTurn: null as null | (() => void) }));

vi.mock('../../src/main/retrieval/write-budget', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/retrieval/write-budget')>();
  return {
    ...original,
    awaitWriteTurn: async () => {
      turnHook.onTurn?.();
    },
  };
});

import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import {
  TranscriptArchive,
  resetArchiveReadCacheForTests,
  type ArchiveAdapter,
} from '../../src/main/retrieval/archive/transcript-archive';
import { openTestDatabase } from './helpers/test-database';

const temporaryDirectories: string[] = [];
const openDatabases: DatabaseType.Database[] = [];

beforeEach(() => {
  resetArchiveReadCacheForTests();
  turnHook.onTurn = null;
});

afterEach(() => {
  turnHook.onTurn = null;
  for (const database of openDatabases.splice(0)) database.close();
  for (const directory of temporaryDirectories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function temporaryDirectory(): string {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-archive-closed-'));
  temporaryDirectories.push(directory);
  return directory;
}

function projectDatabase(): DatabaseType.Database {
  const database = openTestDatabase(':memory:');
  openDatabases.push(database);
  runProjectMigrations(database);
  database.exec('PRAGMA foreign_keys = OFF');
  return database;
}

function insertSession(database: DatabaseType.Database, agentSessionId: string): void {
  database.prepare(
    `INSERT INTO sessions (id, task_id, session_type, agent_session_id, command, cwd, status, started_at)
     VALUES ('session-1', 'task-1', 'claude_agent', ?, 'claude', '/work', 'suspended', '2026-09-30T12:00:00.000Z')`,
  ).run(agentSessionId);
}

/** An archive of `agentSessionId` that no session record names, with `rowCount` stored rows. */
function insertOrphanArchive(database: DatabaseType.Database, agentSessionId: string, rowCount: number): void {
  database.prepare(
    `INSERT INTO transcript_archive_state (agent_session_id, revision, updated_at) VALUES (?, 1, '2026-09-30T12:00:00.000Z')`,
  ).run(agentSessionId);
  const insertRow = database.prepare(
    `INSERT INTO transcript_archive_rows (agent_session_id, row_start, piece, piece_count, source_end, entry_count, payload)
     VALUES (?, ?, 0, 1, ?, 1, x'00')`,
  );
  for (let rowStart = 0; rowStart < rowCount; rowStart += 1) insertRow.run(agentSessionId, rowStart, rowStart + 1);
}

function archiveOver(database: DatabaseType.Database, adapter?: ArchiveAdapter): TranscriptArchive {
  return new TranscriptArchive({
    getDb: () => database,
    getAdapter: () => adapter,
    windowBytes: 2000,
    mayReadPlace: async () => true,
  });
}

function countOf(database: DatabaseType.Database, sql: string, ...parameters: string[]): number {
  return (database.prepare(sql).get(...parameters) as { count: number }).count;
}

describe('TranscriptArchive when the project closes during an await', () => {
  it('sweep stops after a purge whose last write turn closed the database', async () => {
    const database = projectDatabase();
    insertOrphanArchive(database, 'orphan-1', 1);
    let open = true;
    turnHook.onTurn = () => {
      open = false;
      database.close();
    };

    const result = await archiveOver(database).sweep('project-1', () => open);

    expect(result).toEqual({ archived: 0, purged: 1 });
  });

  it('sweep stops after the stat await when the locate step closed the database', async () => {
    const database = projectDatabase();
    insertSession(database, 'agent-1');
    const transcriptPath = path.join(temporaryDirectory(), 'agent-1.jsonl');
    fs.writeFileSync(transcriptPath, '{}\n');
    let open = true;
    const adapter: ArchiveAdapter = {
      locateSessionHistoryFile: async () => {
        open = false;
        database.close();
        return transcriptPath;
      },
      parseTranscriptWindow: async () => {
        throw new Error('the sweep must stop before any walk');
      },
    };

    const result = await archiveOver(database, adapter).sweep('project-1', () => open);

    expect(result).toEqual({ archived: 0, purged: 0 });
  });

  it('purgeOrphans and deleteRows stop when the first batch\'s write turn closed the database', async () => {
    const database = projectDatabase();
    // More than one 64-row batch, so deleteRows takes a write turn between batches.
    insertOrphanArchive(database, 'orphan-1', 70);
    let open = true;
    turnHook.onTurn = () => {
      open = false;
      database.close();
    };

    const purged = await archiveOver(database).purgeOrphans(database, () => open);

    expect(purged).toBe(0);
  });

  it('purgeOrphans leaves the conversation\'s state row when the flag falls during the batch turn', async () => {
    const database = projectDatabase();
    insertOrphanArchive(database, 'orphan-1', 70);
    let open = true;
    turnHook.onTurn = () => {
      open = false;
    };

    const purged = await archiveOver(database).purgeOrphans(database, () => open);

    expect(purged).toBe(0);
    expect(countOf(database, 'SELECT COUNT(*) AS count FROM transcript_archive_state WHERE agent_session_id = ?', 'orphan-1')).toBe(1);
    // The first batch of 64 went; the stop kept the other 6.
    expect(countOf(database, 'SELECT COUNT(*) AS count FROM transcript_archive_rows WHERE agent_session_id = ?', 'orphan-1')).toBe(6);
  });
});
