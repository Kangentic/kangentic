/**
 * Migration + real-SQL round-trip tests for the `session_activity_intervals`
 * table (src/main/db/migrations/project-schema.ts) and the
 * ActivityIntervalStore that reads/writes it
 * (src/main/activity-engine/activity-interval-store.ts).
 *
 * tests/unit/activity-interval-store.test.ts and
 * tests/unit/activity-interval-commands.test.ts both drive the store against
 * a hand-rolled FAKE Database that dispatches on SQL substring and
 * reimplements the arithmetic (duration_ms = endedMs - startedMs) in
 * JavaScript. Neither ever executes the real CREATE TABLE or the real
 * `duration_ms = ? - started_ms` SQL expression, so a column-name typo in the
 * migration, a mismatch between the migration's columns and the store's
 * INSERT/SELECT column lists, or deleting the CREATE TABLE block entirely
 * would leave every existing test green.
 *
 * This file closes that gap: it runs the REAL migration against a REAL
 * in-memory better-sqlite3 database and round-trips through the REAL store.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { ActivityIntervalStore, type OpenIntervalInput } from '../../src/main/activity-engine/activity-interval-store';

interface TableColumnInfo {
  name: string;
  notnull: number;
}

interface IndexNameRow {
  name: string;
}

const EXPECTED_COLUMNS: Array<{ name: string; notnull: number }> = [
  { name: 'id', notnull: 0 },
  { name: 'session_id', notnull: 1 },
  { name: 'task_id', notnull: 0 },
  { name: 'disposition', notnull: 1 },
  { name: 'state', notnull: 1 },
  { name: 'previous_state', notnull: 1 },
  { name: 'enter_trigger', notnull: 1 },
  { name: 'started_ms', notnull: 1 },
  { name: 'started_at', notnull: 1 },
  { name: 'ended_ms', notnull: 0 },
  { name: 'ended_at', notnull: 0 },
  { name: 'duration_ms', notnull: 0 },
  { name: 'exit_trigger', notnull: 0 },
  { name: 'recorded_at', notnull: 1 },
  { name: 'reason_kind', notnull: 0 },
  { name: 'agent', notnull: 1 },
];

const EXPECTED_INDEXES = [
  'idx_activity_intervals_task',
  'idx_activity_intervals_session',
  'idx_activity_intervals_started',
  'idx_activity_intervals_open',
].sort();

function indexNamesForTable(db: Database.Database, tableName: string): string[] {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ?")
    .all(tableName) as IndexNameRow[];
  return rows.map((row) => row.name).sort();
}

function idleInput(overrides: Partial<OpenIntervalInput> = {}): OpenIntervalInput {
  return {
    sessionId: 'session-1',
    taskId: 'task-1',
    disposition: 'idle',
    state: 'idle',
    previousState: 'thinking',
    enterTrigger: 'event:idle',
    startedMs: 1_000,
    reasonKind: 'idle',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Migration + real-store tests against a real in-memory SQLite DB.
// ---------------------------------------------------------------------------

describe('runProjectMigrations - session_activity_intervals', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    runProjectMigrations(db);
  });

  afterEach(() => {
    db?.close();
  });

  it('creates session_activity_intervals with exactly the expected columns and notnull flags', () => {
    const columns = (db.pragma('table_info(session_activity_intervals)') as TableColumnInfo[]).map((column) => ({
      name: column.name,
      notnull: column.notnull,
    }));

    expect(columns).toEqual(EXPECTED_COLUMNS);
  });

  it('creates all four documented indexes', () => {
    const indexNames = indexNamesForTable(db, 'session_activity_intervals');
    expect(indexNames).toEqual(EXPECTED_INDEXES);
  });

  it('running the migration a second time does not throw and leaves the schema unchanged', () => {
    const columnsBeforeSecondRun = db.pragma('table_info(session_activity_intervals)') as TableColumnInfo[];
    const indexesBeforeSecondRun = indexNamesForTable(db, 'session_activity_intervals');

    expect(() => runProjectMigrations(db)).not.toThrow();

    const columnsAfterSecondRun = db.pragma('table_info(session_activity_intervals)') as TableColumnInfo[];
    const indexesAfterSecondRun = indexNamesForTable(db, 'session_activity_intervals');

    expect(columnsAfterSecondRun).toEqual(columnsBeforeSecondRun);
    expect(indexesAfterSecondRun).toEqual(indexesBeforeSecondRun);
  });

  it('round-trips openInterval + closeOpenInterval through the real store, computing duration_ms via real SQL', () => {
    const store = new ActivityIntervalStore(db);
    const startedMs = 10_000;
    const endedMs = 14_500;

    store.openInterval(idleInput({ startedMs }), '2026-07-22T00:00:00.000Z');
    const openRow = db
      .prepare('SELECT * FROM session_activity_intervals WHERE session_id = ?')
      .get('session-1') as Record<string, unknown>;
    expect(openRow.ended_ms).toBeNull();
    expect(openRow.duration_ms).toBeNull();
    expect(openRow.started_at).toBe(new Date(startedMs).toISOString());

    store.closeOpenInterval('session-1', endedMs, 'event:prompt');

    const closedRows = store.getForSession('session-1');
    expect(closedRows).toHaveLength(1);
    const closedInterval = closedRows[0];
    // The real SQL expression `duration_ms = ? - started_ms` computed this,
    // not JavaScript arithmetic in the test - this is exactly the drift class
    // (migration column name vs store SQL column name) this file exists to catch.
    expect(closedInterval.durationMs).toBe(endedMs - startedMs);
    expect(closedInterval.endedMs).toBe(endedMs);
    expect(closedInterval.endedAt).toBe(new Date(endedMs).toISOString());
    expect(closedInterval.startedAt).toBe(new Date(startedMs).toISOString());
    expect(closedInterval.exitTrigger).toBe('event:prompt');
    expect(closedInterval.reasonKind).toBe('idle');
  });

  it('keeps what held a session: reason_kind round-trips, and hasOpenInterval reads the open row', () => {
    const store = new ActivityIntervalStore(db);
    expect(store.hasOpenInterval('session-1')).toBe(false);

    store.openInterval(
      idleInput({ disposition: 'active', state: 'thinking', previousState: 'thinking', enterTrigger: 'reason:background-shell', reasonKind: 'background-shell' }),
      '2026-11-02T10:52:52.000Z',
    );
    expect(store.hasOpenInterval('session-1')).toBe(true);
    expect(store.getForSession('session-1')[0].reasonKind).toBe('background-shell');

    store.closeOpenInterval('session-1', 5_000, 'app-quit');
    expect(store.hasOpenInterval('session-1')).toBe(false);
  });

  it('adds reason_kind to a table created before it, leaving old rows NULL', () => {
    const legacy = new Database(':memory:');
    try {
      runProjectMigrations(legacy);
      legacy.exec('ALTER TABLE session_activity_intervals DROP COLUMN reason_kind');
      legacy.prepare(
        `INSERT INTO session_activity_intervals (session_id, task_id, disposition, state, previous_state, enter_trigger, started_ms, started_at, recorded_at)
         VALUES ('old', 'task-1', 'active', 'thinking', 'idle', 'event:prompt', 1, '1970-01-01T00:00:00.001Z', '2026-11-01T00:00:00.000Z')`,
      ).run();

      runProjectMigrations(legacy);

      expect(new ActivityIntervalStore(legacy).getForSession('old')[0].reasonKind).toBeNull();
    } finally {
      legacy.close();
    }
  });

  it('closeOpenInterval is a genuine no-op against real SQL when no interval is open', () => {
    const store = new ActivityIntervalStore(db);

    const countBefore = (
      db.prepare('SELECT COUNT(*) as count FROM session_activity_intervals').get() as { count: number }
    ).count;
    expect(countBefore).toBe(0);

    expect(() => store.closeOpenInterval('session-1', 5_000, 'event:prompt')).not.toThrow();

    const countAfter = (
      db.prepare('SELECT COUNT(*) as count FROM session_activity_intervals').get() as { count: number }
    ).count;
    expect(countAfter).toBe(0);
  });

  it('getForTask and getForSession return real ORDER BY started_ms ASC (oldest first)', () => {
    const store = new ActivityIntervalStore(db);

    // Insert out of chronological order to prove the ordering comes from the
    // real SQL ORDER BY, not incidental insertion order.
    store.openInterval(idleInput({ sessionId: 'session-1', taskId: 'task-1', startedMs: 5_000 }), '2026-07-22T00:00:00.000Z');
    store.closeOpenInterval('session-1', 6_000, 'event:prompt');
    store.openInterval(idleInput({ sessionId: 'session-2', taskId: 'task-1', startedMs: 1_000 }), '2026-07-22T00:00:00.000Z');
    store.closeOpenInterval('session-2', 2_000, 'event:prompt');
    store.openInterval(idleInput({ sessionId: 'session-1', taskId: 'task-1', startedMs: 3_000 }), '2026-07-22T00:00:00.000Z');

    const taskIntervals = store.getForTask('task-1');
    expect(taskIntervals.map((interval) => interval.startedMs)).toEqual([1_000, 3_000, 5_000]);

    const sessionOneIntervals = store.getForSession('session-1');
    expect(sessionOneIntervals.map((interval) => interval.startedMs)).toEqual([3_000, 5_000]);
  });

  // #1497: a Design agent's rows sit under the real task id, told apart by `agent`.
  it('keeps a task\'s Design agent rows apart: getForTask reads one agent, and the Usage totals read only the task\'s own', () => {
    const store = new ActivityIntervalStore(db);
    store.openInterval(idleInput({ sessionId: 'task-session', disposition: 'active', state: 'thinking', startedMs: 1_000 }), '2026-12-17T00:00:00.000Z');
    store.closeOpenInterval('task-session', 4_000, 'event:idle');
    store.openInterval(idleInput({ sessionId: 'design-session', agent: 'design', disposition: 'active', state: 'thinking', startedMs: 2_000 }), '2026-12-17T00:00:00.000Z');
    store.closeOpenInterval('design-session', 12_000, 'event:idle');

    expect(store.getForTask('task-1').map((interval) => interval.sessionId)).toEqual(['task-session']);
    expect(store.getForTask('task-1', 'design').map((interval) => [interval.sessionId, interval.agent])).toEqual([['design-session', 'design']]);
    expect(store.getForSession('design-session')[0].agent).toBe('design');

    const totals = store.getActivityTotals(0, 100_000);
    expect(totals.activeMs).toBe(3_000);
    expect(totals.sessionsCovered).toBe(1);
  });

  it('adds agent to a table created before it, reading old rows as the task\'s own agent', () => {
    const legacy = new Database(':memory:');
    try {
      runProjectMigrations(legacy);
      legacy.exec('ALTER TABLE session_activity_intervals DROP COLUMN agent');
      legacy.prepare(
        `INSERT INTO session_activity_intervals (session_id, task_id, disposition, state, previous_state, enter_trigger, started_ms, started_at, recorded_at)
         VALUES ('old', 'task-1', 'active', 'thinking', 'idle', 'event:prompt', 1, '1970-01-01T00:00:00.001Z', '2026-11-01T00:00:00.000Z')`,
      ).run();

      runProjectMigrations(legacy);

      const store = new ActivityIntervalStore(legacy);
      expect(store.getForSession('old')[0].agent).toBe('task');
      expect(store.getForTask('task-1')).toHaveLength(1);
    } finally {
      legacy.close();
    }
  });
});
