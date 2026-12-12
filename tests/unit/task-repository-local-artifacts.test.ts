/**
 * TaskRepository's local artifact index (#1370): the column's default, what
 * setLocalArtifacts reports, and that it never touches `updated_at`.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runProjectMigrations } from '../../src/main/db/migrations';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import type { LocalArtifactSummary } from '../../src/shared/types';

const TASK_ID = 'e6c16486-2e84-4348-85f6-a36480245a20';
const CREATED_AT = '2026-01-01T00:00:00.000Z';

let database: Database.Database;
let repository: TaskRepository;

function summary(name: string, latestVersion = 1): LocalArtifactSummary {
  return { id: 'aaaaaaaaaaaa', name, kind: 'page', latestVersion, originalKind: null, originalUrl: null, published: null, createdAt: CREATED_AT, updatedAt: CREATED_AT };
}

function updatedAt(): string {
  return (database.prepare('SELECT updated_at FROM tasks WHERE id = ?').get(TASK_ID) as { updated_at: string }).updated_at;
}

beforeEach(() => {
  database = new Database(':memory:');
  runProjectMigrations(database);
  database.prepare(`INSERT INTO swimlanes (id, name, position, created_at) VALUES ('lane-1', 'Executing', 0, ?)`).run(CREATED_AT);
  database.prepare(`INSERT INTO tasks (id, display_id, title, description, swimlane_id, position, created_at, updated_at) VALUES (?, 1, 'Task', '', 'lane-1', 0, ?, ?)`).run(TASK_ID, CREATED_AT, CREATED_AT);
  repository = new TaskRepository(database);
});

afterEach(() => {
  database.close();
});

describe('local_artifacts on tasks', () => {
  it('defaults to an empty list in the column and on a task read back', () => {
    const row = database.prepare('SELECT local_artifacts FROM tasks WHERE id = ?').get(TASK_ID) as { local_artifacts: string };
    expect(row.local_artifacts).toBe('[]');
    expect(repository.getById(TASK_ID)?.local_artifacts).toEqual([]);
  });

  it('returns true on a change, false when unchanged, and a task read back carries the parsed list', () => {
    const summaries = [summary('Pricing', 2)];
    expect(repository.setLocalArtifacts(TASK_ID, summaries)).toBe(true);
    expect(repository.setLocalArtifacts(TASK_ID, summaries)).toBe(false);
    expect(repository.getById(TASK_ID)?.local_artifacts).toEqual(summaries);
    expect(repository.setLocalArtifacts(TASK_ID, [summary('Pricing', 3)])).toBe(true);
    expect(repository.setLocalArtifacts(TASK_ID, [])).toBe(true);
    expect(repository.getById(TASK_ID)?.local_artifacts).toEqual([]);
  });

  it('returns false for a task that is not there', () => {
    expect(repository.setLocalArtifacts('99999999-2e84-4348-85f6-a36480245a20', [summary('Pricing')])).toBe(false);
  });

  it('reads a column holding damaged JSON, or JSON that is not a list, as no artifacts', () => {
    for (const damaged of ['{ not json', '', 'null', '"text"', '{"id":"x"}']) {
      database.prepare('UPDATE tasks SET local_artifacts = ? WHERE id = ?').run(damaged, TASK_ID);
      expect(repository.getById(TASK_ID)?.local_artifacts, JSON.stringify(damaged)).toEqual([]);
      expect(repository.list().find((task) => task.id === TASK_ID)?.local_artifacts, JSON.stringify(damaged)).toEqual([]);
    }
    // Control: a good value in the same column is read, so [] above is the damage's doing.
    database.prepare('UPDATE tasks SET local_artifacts = ? WHERE id = ?').run(JSON.stringify([summary('Pricing')]), TASK_ID);
    expect(repository.getById(TASK_ID)?.local_artifacts).toEqual([summary('Pricing')]);
  });

  it('does not bump updated_at', () => {
    repository.setLocalArtifacts(TASK_ID, [summary('Pricing')]);
    expect(updatedAt()).toBe(CREATED_AT);
  });
});
