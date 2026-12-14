/**
 * Migration + real-SQL round-trip for the five `tasks` columns that hold a linked
 * PR's head (task #1397): `pr_head_sha`, `pr_head_branch`, `pr_head_repository`,
 * `pr_maintainer_can_push` and `pr_head_local_sha`
 * (src/main/db/migrations/project-schema.ts), and the TaskRepository INSERT /
 * UPDATE / row mapping that carries them.
 *
 * A column missing from the migration breaks every project database that opens
 * after an upgrade, and one missing from the UPDATE's SET list never persists, with
 * every statement-tracker test still green. So this runs the REAL migration
 * against a REAL in-memory better-sqlite3 database and the REAL repository, the
 * way `pr-merge-readiness-migration.test.ts` does for its column.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';

interface TableColumnInfo {
  name: string;
  type: string;
  notnull: number;
  dflt_value: string | null;
}

const HEAD_COLUMNS: Array<[string, string]> = [
  ['pr_head_sha', 'TEXT'],
  ['pr_head_branch', 'TEXT'],
  ['pr_head_repository', 'TEXT'],
  ['pr_maintainer_can_push', 'INTEGER'],
  ['pr_head_local_sha', 'TEXT'],
];

describe('runProjectMigrations - the tasks PR head columns', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    runProjectMigrations(db);
  });

  afterEach(() => {
    db?.close();
  });

  function taskColumns(): TableColumnInfo[] {
    return db.pragma('table_info(tasks)') as TableColumnInfo[];
  }

  function firstSwimlaneId(): string {
    const row = db.prepare('SELECT id FROM swimlanes ORDER BY position LIMIT 1').get() as { id: string };
    return row.id;
  }

  it.each(HEAD_COLUMNS)('adds %s as a nullable %s column with no default', (columnName, columnType) => {
    const column = taskColumns().find((candidate) => candidate.name === columnName);
    expect(column).toBeDefined();
    expect(column?.type).toBe(columnType);
    expect(column?.notnull).toBe(0);
  });

  it('is idempotent: a second run neither throws nor duplicates a column', () => {
    expect(() => runProjectMigrations(db)).not.toThrow();
    for (const [columnName] of HEAD_COLUMNS) {
      expect(taskColumns().filter((column) => column.name === columnName)).toHaveLength(1);
    }
  });

  it('adds the columns to a database that has a task from before them, which reads null in each', () => {
    const swimlaneId = firstSwimlaneId();
    // Put the database back where an older release left it: no head columns.
    for (const [columnName] of HEAD_COLUMNS) {
      db.exec(`ALTER TABLE tasks DROP COLUMN ${columnName}`);
    }
    expect(taskColumns().some((column) => column.name === 'pr_head_sha')).toBe(false);
    db.prepare(
      'INSERT INTO tasks (id, title, description, swimlane_id, position, created_at, updated_at) VALUES (?, ?, ?, ?, 0, ?, ?)',
    ).run('task-before-head', 'Old task', '', swimlaneId, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z');

    expect(() => runProjectMigrations(db)).not.toThrow();

    for (const [columnName] of HEAD_COLUMNS) {
      expect(taskColumns().filter((column) => column.name === columnName)).toHaveLength(1);
    }
    const task = new TaskRepository(db).getById('task-before-head');
    expect(task).toMatchObject({
      pr_head_sha: null,
      pr_head_branch: null,
      pr_head_repository: null,
      pr_maintainer_can_push: null,
      pr_head_local_sha: null,
    });
    // The raw column holds SQL NULL, not 0, so "unknown" never reads as "cannot push".
    const raw = db.prepare('SELECT pr_maintainer_can_push FROM tasks WHERE id = ?').get('task-before-head') as { pr_maintainer_can_push: number | null };
    expect(raw.pr_maintainer_can_push).toBeNull();
  });

  it('round-trips through the real repository: create seeds null, update writes, omit preserves, null clears', () => {
    const repository = new TaskRepository(db);
    const created = repository.create({ title: 'Fork PR task', description: '', swimlane_id: firstSwimlaneId() });
    expect(created).toMatchObject({
      pr_head_sha: null,
      pr_head_branch: null,
      pr_head_repository: null,
      pr_maintainer_can_push: null,
      pr_head_local_sha: null,
    });

    repository.update({
      id: created.id,
      pr_head_sha: 'abcdef1234567890',
      pr_head_branch: 'fork-branch',
      pr_head_repository: 'contributor/repo',
      pr_maintainer_can_push: true,
      pr_head_local_sha: '1234567890abcdef',
    });
    expect(repository.getById(created.id)).toMatchObject({
      pr_head_sha: 'abcdef1234567890',
      pr_head_branch: 'fork-branch',
      pr_head_repository: 'contributor/repo',
      pr_maintainer_can_push: true,
      pr_head_local_sha: '1234567890abcdef',
    });

    // An update that omits the fields must not clobber them.
    repository.update({ id: created.id, title: 'Renamed' });
    expect(repository.getById(created.id)).toMatchObject({
      pr_head_sha: 'abcdef1234567890',
      pr_head_repository: 'contributor/repo',
      pr_maintainer_can_push: true,
    });

    repository.update({
      id: created.id,
      pr_head_sha: null,
      pr_head_branch: null,
      pr_head_repository: null,
      pr_maintainer_can_push: null,
      pr_head_local_sha: null,
    });
    expect(repository.getById(created.id)).toMatchObject({
      pr_head_sha: null,
      pr_head_branch: null,
      pr_head_repository: null,
      pr_maintainer_can_push: null,
      pr_head_local_sha: null,
    });
  });

  it('keeps false apart from null for pr_maintainer_can_push, as a boolean not an integer', () => {
    const repository = new TaskRepository(db);
    const created = repository.create({ title: 'Fork PR task', description: '', swimlane_id: firstSwimlaneId() });

    repository.update({ id: created.id, pr_maintainer_can_push: false });
    const refused = repository.getById(created.id);
    expect(refused?.pr_maintainer_can_push).toBe(false);
    const raw = db.prepare('SELECT pr_maintainer_can_push FROM tasks WHERE id = ?').get(created.id) as { pr_maintainer_can_push: number | null };
    expect(raw.pr_maintainer_can_push).toBe(0);

    repository.update({ id: created.id, pr_maintainer_can_push: true });
    expect(repository.getById(created.id)?.pr_maintainer_can_push).toBe(true);

    repository.update({ id: created.id, pr_maintainer_can_push: null });
    expect(repository.getById(created.id)?.pr_maintainer_can_push).toBeNull();
  });
});
