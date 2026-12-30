/**
 * A column's built-in "Send first message" row (#965) on a real migrated
 * database. The migration adds `first_message_enabled` (NOT NULL DEFAULT 1) and
 * `first_message` (NULL) so every existing column keeps sending the default
 * opening, and SwimlaneRepository stores a message only when it was reworded.
 * A wrong INSERT or UPDATE bind order would put a value in the wrong column,
 * which the raw SELECTs below catch.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { DEFAULT_FIRST_MESSAGE } from '../../src/shared/automations/first-message';
import { openTestDatabase } from './helpers/test-database';

interface RawFirstMessageRow {
  first_message_enabled: number;
  first_message: string | null;
}

function columnNames(database: Database.Database): string[] {
  return (database.pragma('table_info(swimlanes)') as Array<{ name: string }>).map((column) => column.name);
}

function readRaw(database: Database.Database, id: string): RawFirstMessageRow {
  return database
    .prepare('SELECT first_message_enabled, first_message FROM swimlanes WHERE id = ?')
    .get(id) as RawFirstMessageRow;
}

describe('swimlanes first message', () => {
  let database: Database.Database;
  let swimlanes: SwimlaneRepository;

  beforeEach(() => {
    database = openTestDatabase();
    runProjectMigrations(database);
    swimlanes = new SwimlaneRepository(database);
  });

  afterEach(() => {
    database.close();
  });

  describe('migration', () => {
    it('adds both columns to a table without them, backfills the old rows as on with the default, and is idempotent', () => {
      // Simulate a pre-migration database: take the two columns back off.
      database.exec('ALTER TABLE swimlanes DROP COLUMN first_message_enabled');
      database.exec('ALTER TABLE swimlanes DROP COLUMN first_message');
      expect(columnNames(database)).not.toContain('first_message_enabled');
      expect(columnNames(database)).not.toContain('first_message');
      const existingLaneCount = (database.prepare('SELECT COUNT(*) AS total FROM swimlanes').get() as { total: number }).total;
      expect(existingLaneCount).toBeGreaterThan(0);

      runProjectMigrations(database);

      const columns = database.pragma('table_info(swimlanes)') as Array<{ name: string; type: string; notnull: number; dflt_value: string | null }>;
      const enabledColumn = columns.find((column) => column.name === 'first_message_enabled');
      const messageColumn = columns.find((column) => column.name === 'first_message');
      expect(enabledColumn).toMatchObject({ type: 'INTEGER', notnull: 1, dflt_value: '1' });
      expect(messageColumn).toMatchObject({ type: 'TEXT', notnull: 0 });
      const rows = database
        .prepare('SELECT first_message_enabled, first_message FROM swimlanes')
        .all() as RawFirstMessageRow[];
      expect(rows).toHaveLength(existingLaneCount);
      for (const row of rows) {
        expect(row.first_message_enabled).toBe(1);
        expect(row.first_message).toBeNull();
      }

      const columnsAfterFirstRun = columnNames(database);
      expect(() => runProjectMigrations(database)).not.toThrow();
      expect(columnNames(database)).toEqual(columnsAfterFirstRun);
    });
  });

  describe('SwimlaneRepository', () => {
    it('round trips a reworded, disabled first message and puts each value in its own column', () => {
      const created = swimlanes.create({
        name: 'Apply',
        first_message_enabled: false,
        first_message: '/opsx-apply {{title}}',
      });

      expect(created.first_message_enabled).toBe(false);
      expect(created.first_message).toBe('/opsx-apply {{title}}');
      const read = swimlanes.getById(created.id)!;
      expect(read.first_message_enabled).toBe(false);
      expect(read.first_message).toBe('/opsx-apply {{title}}');
      expect(readRaw(database, created.id)).toEqual({ first_message_enabled: 0, first_message: '/opsx-apply {{title}}' });
    });

    it('defaults a new column to on with the default message (null)', () => {
      const created = swimlanes.create({ name: 'Plain' });

      const read = swimlanes.getById(created.id)!;
      expect(read.first_message_enabled).toBe(true);
      expect(read.first_message).toBeNull();
      expect(readRaw(database, created.id)).toEqual({ first_message_enabled: 1, first_message: null });
    });

    it('stores null for a blank message and for the default spelled out, on create and update', () => {
      const created = swimlanes.create({ name: 'Reword', first_message: 'custom {{title}}' });
      expect(readRaw(database, created.id).first_message).toBe('custom {{title}}');

      swimlanes.update({ id: created.id, first_message: '   ' });
      expect(readRaw(database, created.id).first_message).toBeNull();

      swimlanes.update({ id: created.id, first_message: 'custom again' });
      expect(readRaw(database, created.id).first_message).toBe('custom again');

      swimlanes.update({ id: created.id, first_message: DEFAULT_FIRST_MESSAGE });
      expect(readRaw(database, created.id).first_message).toBeNull();
      expect(swimlanes.getById(created.id)!.first_message).toBeNull();

      const createdWithDefault = swimlanes.create({ name: 'Spelled out', first_message: DEFAULT_FIRST_MESSAGE });
      expect(readRaw(database, createdWithDefault.id).first_message).toBeNull();
    });

    it('updates each first-message field on its own column and leaves them alone when another field changes', () => {
      const created = swimlanes.create({ name: 'Before' });

      swimlanes.update({ id: created.id, first_message_enabled: false });
      expect(readRaw(database, created.id)).toEqual({ first_message_enabled: 0, first_message: null });

      swimlanes.update({ id: created.id, first_message: 'say {{title}}' });
      expect(readRaw(database, created.id)).toEqual({ first_message_enabled: 0, first_message: 'say {{title}}' });

      swimlanes.update({ id: created.id, name: 'After' });
      expect(swimlanes.getById(created.id)!.name).toBe('After');
      expect(readRaw(database, created.id)).toEqual({ first_message_enabled: 0, first_message: 'say {{title}}' });

      swimlanes.update({ id: created.id, first_message_enabled: true });
      expect(readRaw(database, created.id)).toEqual({ first_message_enabled: 1, first_message: 'say {{title}}' });
    });
  });

  // #1303: the row's Condition, its Task lines and its Evaluation.
  describe('the Condition', () => {
    const NOT_BUG = { priorities: { with: [4], without: [] }, labels: { with: [], without: ['bug'] } };
    const readCondition = (id: string) => database
      .prepare('SELECT first_message_filter, first_message_condition FROM swimlanes WHERE id = ?')
      .get(id) as { first_message_filter: string | null; first_message_condition: string | null };

    it('adds both columns as nullable TEXT, leaves every column with none, and is idempotent', () => {
      database.exec('ALTER TABLE swimlanes DROP COLUMN first_message_filter');
      database.exec('ALTER TABLE swimlanes DROP COLUMN first_message_condition');

      runProjectMigrations(database);
      runProjectMigrations(database);

      const columns = database.pragma('table_info(swimlanes)') as Array<{ name: string; type: string; notnull: number }>;
      expect(columns.find((column) => column.name === 'first_message_filter')).toMatchObject({ type: 'TEXT', notnull: 0 });
      expect(columns.find((column) => column.name === 'first_message_condition')).toMatchObject({ type: 'TEXT', notnull: 0 });
      for (const lane of swimlanes.listAll()) {
        expect(lane.first_message_filter).toBeNull();
        expect(lane.first_message_condition).toBeNull();
      }
    });

    it('stores the Task lines as two-list JSON and the Evaluation trimmed, each in its own column', () => {
      const created = swimlanes.create({ name: 'Apply', first_message_filter: NOT_BUG, first_message_condition: '  The task is small  ' });

      expect(readCondition(created.id)).toEqual({ first_message_filter: JSON.stringify(NOT_BUG), first_message_condition: 'The task is small' });
      expect(swimlanes.getById(created.id)).toMatchObject({ first_message_filter: NOT_BUG, first_message_condition: 'The task is small' });

      swimlanes.update({ id: created.id, name: 'Renamed' });
      expect(readCondition(created.id).first_message_condition).toBe('The task is small');

      swimlanes.update({ id: created.id, first_message_filter: null, first_message_condition: '   ' });
      expect(readCondition(created.id)).toEqual({ first_message_filter: null, first_message_condition: null });
    });

    it('remaps the Task lines when priority levels are deleted or reordered', () => {
      const created = swimlanes.create({ name: 'Apply', first_message_filter: NOT_BUG });
      const untouched = swimlanes.create({ name: 'Plain' });

      swimlanes.remapFirstMessageFilterPriorities({ 4: 3 });

      expect(swimlanes.getById(created.id)!.first_message_filter).toEqual({ ...NOT_BUG, priorities: { with: [3], without: [] } });
      expect(swimlanes.getById(untouched.id)!.first_message_filter).toBeNull();
    });

    it('rewrites a row filter stored as bare lists to the two-list form once, so it matches the same tasks', () => {
      const lane = swimlanes.create({ name: 'Rows' });
      const insert = database.prepare(`INSERT INTO column_automations (id, swimlane_id, name, type, trigger, position, enabled, config_json, filter_json, created_at, updated_at)
        VALUES (?, ?, ?, 'notify', 'enter', ?, 1, '{}', ?, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`);
      insert.run('bare', lane.id, 'Bare', 0, '{"priorities":[3,4],"labels":["bug"]}');
      insert.run('broken', lane.id, 'Broken', 1, 'not json');
      insert.run('empty', lane.id, 'Empty', 2, '{"priorities":[],"labels":[]}');
      database.prepare('DELETE FROM schema_meta WHERE key = ?').run('task_filters_two_lists_at');

      runProjectMigrations(database);

      const stored = (id: string) => (database.prepare('SELECT filter_json FROM column_automations WHERE id = ?').get(id) as { filter_json: string | null }).filter_json;
      expect(JSON.parse(stored('bare')!)).toEqual({ priorities: { with: [3, 4], without: [] }, labels: { with: ['bug'], without: [] } });
      expect(stored('broken')).toBe('not json');
      expect(stored('empty')).toBeNull();

      // The flag stops a second pass: a bare list written after it stays as written.
      database.prepare('UPDATE column_automations SET filter_json = ? WHERE id = ?').run('{"labels":["ui"]}', 'bare');
      runProjectMigrations(database);
      expect(stored('bare')).toBe('{"labels":["ui"]}');
    });
  });
});
