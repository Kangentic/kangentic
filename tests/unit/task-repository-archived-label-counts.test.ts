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
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { tallyLabelUsage } from '../../src/shared/board/label-usage';

describe('TaskRepository.listArchivedPreview older label counts', () => {
  let database: ReturnType<typeof openTestDatabase>;
  let tasks: TaskRepository;
  let laneId: string;

  beforeEach(() => {
    database = openTestDatabase();
    runProjectMigrations(database);
    tasks = new TaskRepository(database);
    laneId = new SwimlaneRepository(database).list().filter((lane) => lane.role === null)[0].id;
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
});
