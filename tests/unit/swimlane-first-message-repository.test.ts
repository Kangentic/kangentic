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
import { DEFAULT_FIRST_MESSAGE } from '../../src/shared/first-message';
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
});
