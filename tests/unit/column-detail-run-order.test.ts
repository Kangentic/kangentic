/**
 * `kangentic_get_column` lists a limited column's tasks in run order, with
 * ordinal slots, so a read-before-reorder call matches what the board draws.
 * Runs the real `handleGetColumnDetail` over a real in-memory database.
 *
 * What a user loses without it: an agent reads "Task order" in stored position
 * order, sees the paused card on top, and reorders the column against a list
 * the board does not show. A raw gapped position would also be offered as a
 * slot that does not exist.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type DatabaseType from 'better-sqlite3';
import { openTestDatabase } from './helpers/test-database';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { handleGetColumnDetail } from '../../src/main/agent/commands/analytics-commands';
import type { CommandContext } from '../../src/main/agent/commands/types';
import type { RunGroup } from '../../src/shared/sessions/column-run-order';

describe('handleGetColumnDetail: task order in a limited column', () => {
  let database: DatabaseType.Database;
  let columnId: string;

  beforeEach(() => {
    database = openTestDatabase();
    database.exec('PRAGMA foreign_keys = ON');
    runProjectMigrations(database);
    const lane = new SwimlaneRepository(database).listAll().find((candidate) => candidate.name === 'Executing');
    if (!lane) throw new Error('The seeded board has no Executing column');
    columnId = lane.id;
    const now = new Date().toISOString();
    // Stored order with gaps: paused, waiting, running. Drawn: running, waiting, paused.
    [['paused', 1, 0], ['waiting', 2, 6], ['running', 3, 11]].forEach(([title, displayId, position]) => {
      database.prepare(`
        INSERT INTO tasks (id, display_id, title, swimlane_id, position, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(`id-${title}`, displayId, title, columnId, position, now, now);
    });
  });

  afterEach(() => {
    database.close();
  });

  function orderLines(maxAgents: number | null): string[] {
    database.prepare('UPDATE swimlanes SET max_agents = ? WHERE id = ?').run(maxAgents, columnId);
    const groups: Record<string, RunGroup> = { 'id-running': 'holding', 'id-waiting': 'inLine', 'id-paused': 'parked' };
    const context = { getProjectDb: () => database, readRunGroups: () => (taskId: string) => groups[taskId] } as unknown as CommandContext;
    const response = handleGetColumnDetail({ column: 'Executing' }, context);
    expect(response.success).toBe(true);
    return (response.message ?? '').split('\n').filter((line) => /^\s+\d+\. #\d+ /.test(line)).map((line) => line.trim());
  }

  it('lists a limited column in run order with ordinal positions, not stored ones', () => {
    expect(orderLines(1)).toEqual(['0. #3 running', '1. #2 waiting', '2. #1 paused']);
  });

  it('lists a column with no limit in stored order, still by ordinal', () => {
    expect(orderLines(null)).toEqual(['0. #1 paused', '1. #2 waiting', '2. #3 running']);
  });
});
