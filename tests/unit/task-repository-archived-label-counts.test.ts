/**
 * The label counts `listArchivedPreview` sends for the Done cards it leaves out,
 * on a real SQLite database (#1521). The board holds only the newest Done cards,
 * so without these a label that lives on an older one is listed nowhere, and the
 * delete confirm says it is on no item.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openTestDatabase } from './helpers/test-database';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import { BoardRepository } from '../../src/main/db/repositories/board-repository';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { tallyLabelUsage } from '../../src/shared/board/label-usage';

/** better-sqlite3 13's `explain`, which @types/better-sqlite3 7.6.13 does not declare yet. */
type ExplainingDatabase = ReturnType<typeof openTestDatabase> & { explain(source: string): Array<{ detail: string }> };

describe('TaskRepository.listArchivedPreview older label counts', () => {
  let database: ReturnType<typeof openTestDatabase>;
  let tasks: TaskRepository;
  let laneId: string;
  let prepared: string[];

  beforeEach(() => {
    prepared = [];
    database = openTestDatabase(':memory:', { prepared });
    runProjectMigrations(database);
    tasks = new TaskRepository(database);
    laneId = new SwimlaneRepository(database).listAll().filter((lane) => lane.role === null)[0].id;
  });

  afterEach(() => {
    database.close();
  });

  function addDoneCard(labels: string[], archivedAt: string): string {
    const task = tasks.create({ title: 'Done card', description: '', swimlane_id: laneId, labels });
    database.prepare('UPDATE tasks SET archived_at = ? WHERE id = ?').run(archivedAt, task.id);
    return task.id;
  }

  function olderCounts(limit: number): Record<string, number> {
    return Object.fromEntries(tasks.listArchivedPreview(limit).olderLabelCounts);
  }

  it('counts the labels of the Done cards outside the preview, and of no other card', () => {
    tasks.create({ title: 'Open card', description: '', swimlane_id: laneId, labels: ['open'] });
    addDoneCard(['newest', 'shared'], '2026-03-03T00:00:00.000Z');
    addDoneCard(['shared', 'older'], '2026-03-02T00:00:00.000Z');
    addDoneCard(['shared'], '2026-03-01T00:00:00.000Z');

    expect(olderCounts(1)).toEqual({ shared: 2, older: 1 });
    expect(olderCounts(3)).toEqual({});
  });

  it('sends the newest cards of each board, and counts the rest per board', () => {
    const board = new BoardRepository(database).create({ name: 'Bugfix' });
    const homeBoardId = new SwimlaneRepository(database).listAll()[0].board_id;
    const otherLaneId = new SwimlaneRepository(database).create({ name: 'Fix', board_id: board.id }).id;
    const newest = addDoneCard([], '2026-03-05T00:00:00.000Z');
    addDoneCard([], '2026-03-04T00:00:00.000Z');
    addDoneCard([], '2026-03-03T00:00:00.000Z');
    const homeLaneId = laneId;
    laneId = otherLaneId;
    const newestOnOther = addDoneCard([], '2026-03-01T00:00:00.000Z');
    laneId = homeLaneId;

    const preview = tasks.listArchivedPreview(1);
    expect(preview.tasks.map((task) => task.id)).toEqual([newest, newestOnOther]);
    expect(preview.totalCount).toBe(4);
    expect(preview.olderCountByBoard).toEqual({ [homeBoardId]: 2 });

    // Every board load runs these, so neither may read a Done card's row, whose description can be long.
    const perBoardReads = prepared.filter((sql) => sql.includes('swimlane_id IN'));
    expect(perBoardReads.length).toBeGreaterThan(0);
    for (const sql of perBoardReads) {
      const plan = (database as ExplainingDatabase).explain(`QUERY PLAN ${sql}`).map((row) => row.detail).join(' | ');
      expect(plan).toContain('USING COVERING INDEX idx_tasks_archived_by_column');
    }
  });

  it('counts each card once when many share one archive time', () => {
    const archivedAt = '2026-03-01T00:00:00.000Z';
    for (let index = 0; index < 9; index += 1) addDoneCard(['tied', `card-${index}`], archivedAt);

    const preview = tasks.listArchivedPreview(4);
    const { counts } = tallyLabelUsage(preview.tasks.map((task) => task.labels));
    for (const [label, count] of preview.olderLabelCounts) counts.set(label, (counts.get(label) ?? 0) + count);

    expect(counts.get('tied')).toBe(9);
    for (let index = 0; index < 9; index += 1) expect(counts.get(`card-${index}`)).toBe(1);
  });

  it('follows a rename and a delete on a card outside the preview', () => {
    addDoneCard([], '2026-03-02T00:00:00.000Z');
    addDoneCard(['before', 'kept'], '2026-03-01T00:00:00.000Z');

    tasks.renameLabel('before', 'after');
    expect(olderCounts(1)).toEqual({ after: 1, kept: 1 });

    tasks.deleteLabel('after');
    expect(olderCounts(1)).toEqual({ kept: 1 });
  });

  it.each([
    { stored: 'an object', raw: '{}' },
    { stored: 'a number', raw: '5' },
    { stored: 'a string', raw: '"bug"' },
    { stored: 'not JSON', raw: 'bug, urgent' },
  ])('reads no labels from an older card whose stored list is $stored', ({ raw }) => {
    addDoneCard([], '2026-03-03T00:00:00.000Z');
    const unreadableId = addDoneCard(['replaced'], '2026-03-02T00:00:00.000Z');
    database.prepare('UPDATE tasks SET labels = ? WHERE id = ?').run(raw, unreadableId);
    addDoneCard(['kept'], '2026-03-01T00:00:00.000Z');

    expect(olderCounts(1)).toEqual({ kept: 1 });
  });

  it('keeps a label named like an object member', () => {
    addDoneCard([], '2026-03-02T00:00:00.000Z');
    addDoneCard(['constructor'], '2026-03-01T00:00:00.000Z');
    expect(tasks.listArchivedPreview(1).olderLabelCounts).toEqual([['constructor', 1]]);
  });

  // Every board load makes these reads, and without the index each one scanned
  // every task, descriptions included.
  it('reads the Done cards from their index, and their labels from the index alone', () => {
    prepared.length = 0;
    tasks.listArchivedPreview(1);
    const reads = prepared.filter((sql) => sql.includes('archived_at IS NOT NULL'));
    // The total, the newest cards and every Done card's labels.
    expect(reads).toHaveLength(3);

    const plans = reads.map((sql) => (database as ExplainingDatabase)
      .explain(`QUERY PLAN ${sql}`)
      .map((row) => row.detail)
      .join(' | '));
    for (const plan of plans) expect(plan).toContain('idx_tasks_archived');

    const labelRead = plans[reads.findIndex((sql) => sql.startsWith('SELECT id, labels'))];
    expect(labelRead).toContain('USING COVERING INDEX idx_tasks_archived');
    // SEARCH, not SCAN: the index is led by the archive time, so the newest cards come first from it.
    const previewRead = plans[reads.findIndex((sql) => sql.includes('LIMIT ?'))];
    expect(previewRead).toContain('SEARCH t USING INDEX idx_tasks_archived');
  });
});
