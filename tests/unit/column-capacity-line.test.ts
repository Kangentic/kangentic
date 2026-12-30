/**
 * A column's line, read from the real schema: a task's place is its card's
 * position. Also the two helpers that plan around a limit.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type DatabaseType from 'better-sqlite3';
import { openTestDatabase } from './helpers/test-database';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { TaskMoveRepository, type CappedColumnTask } from '../../src/main/db/repositories/task-move-repository';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { columnRoom, orderByColumnLine } from '../../src/main/transition-engine/column-capacity';
import type { Swimlane } from '../../src/shared/types';

describe('listCappedColumnTasks', () => {
  let database: DatabaseType.Database;
  let tasks: TaskRepository;
  let moves: TaskMoveRepository;
  let limited: Swimlane;
  let other: Swimlane;

  beforeEach(() => {
    database = openTestDatabase();
    runProjectMigrations(database);
    tasks = new TaskRepository(database);
    moves = new TaskMoveRepository(database);
    const swimlanes = new SwimlaneRepository(database);
    [limited, other] = swimlanes.listAll().filter((lane) => lane.role === null);
    swimlanes.update({ id: limited.id, max_agents: 1 });
  });

  afterEach(() => database.close());

  const taskIn = (lane: Swimlane, title: string): string => tasks.create({ title, description: '', swimlane_id: lane.id }).id;

  /** The line, first to start first. */
  const line = (): string[] => moves.listCappedColumnTasks()
    .sort((left, right) => left.position - right.position)
    .map((task) => tasks.getById(task.taskId)?.title ?? '');

  it('lists only tasks in a column with a limit, with that limit', () => {
    const taskId = taskIn(limited, 'in-limited');
    taskIn(other, 'elsewhere');

    expect(moves.listCappedColumnTasks()).toEqual([expect.objectContaining({
      taskId, swimlaneId: limited.id, swimlaneName: limited.name, maxAgents: 1,
    })]);
  });

  it('changes a task\'s place when its card is dragged within the column', () => {
    taskIn(limited, 'first');
    taskIn(limited, 'second');
    const dragged = taskIn(limited, 'dragged');

    tasks.move({ taskId: dragged, targetSwimlaneId: limited.id, targetPosition: 0 }, { origin: 'renderer' });

    expect(line()).toEqual(['dragged', 'first', 'second']);
  });

  it('puts a task whose move names no place at the end, past a gap in the positions', () => {
    const archived = taskIn(limited, 'archived');
    taskIn(limited, 'first');
    taskIn(limited, 'second');
    tasks.archive(archived);
    const incoming = taskIn(other, 'incoming');

    tasks.move({ taskId: incoming, targetSwimlaneId: limited.id }, { origin: 'workflow' });

    expect(line()).toEqual(['first', 'second', 'incoming']);
  });

  it('moves a task already in the column to its end', () => {
    const first = taskIn(limited, 'first');
    taskIn(limited, 'second');

    tasks.move({ taskId: first, targetSwimlaneId: limited.id }, { origin: 'renderer' });

    expect(line()).toEqual(['second', 'first']);
  });

  it('leaves out an archived task', () => {
    tasks.archive(taskIn(limited, 'archived'));

    expect(moves.listCappedColumnTasks()).toEqual([]);
  });
});

const capped = (taskId: string, position: number, swimlaneId = 'merge'): CappedColumnTask =>
  ({ taskId, swimlaneId, swimlaneName: swimlaneId, maxAgents: 1, position });

describe('orderByColumnLine', () => {
  const input = (id: string) => ({ task: { id } });

  it('puts the top card of a limited column first', () => {
    const ordered = orderByColumnLine([input('lower'), input('upper')], [capped('lower', 2), capped('upper', 1)]);
    expect(ordered.map((entry) => entry.task.id)).toEqual(['upper', 'lower']);
  });

  it('puts an agent that was running ahead of a waiting one dragged above it', () => {
    const ordered = orderByColumnLine(
      [input('waiting'), input('was-running')],
      [capped('waiting', 0), capped('was-running', 1)],
      (entry) => entry.task.id === 'waiting',
    );
    expect(ordered.map((entry) => entry.task.id)).toEqual(['was-running', 'waiting']);
  });

  it('keeps tasks in no limited column in their order', () => {
    const ordered = orderByColumnLine([input('b'), input('a')], [], (entry) => entry.task.id === 'b');
    expect(ordered.map((entry) => entry.task.id)).toEqual(['b', 'a']);
  });
});

describe('columnRoom', () => {
  it('is unlimited with no limit', () => {
    expect(columnRoom({ id: 'merge', max_agents: null }, [], new Set())).toBe(Number.POSITIVE_INFINITY);
  });

  it('is the limit less the tasks claiming the column', () => {
    expect(columnRoom({ id: 'merge', max_agents: 1 }, [capped('running', 0)], new Set())).toBe(1);
    expect(columnRoom({ id: 'merge', max_agents: 1 }, [capped('running', 0)], new Set(['running']))).toBe(0);
  });

  it('counts only this column, and never goes below none', () => {
    expect(columnRoom({ id: 'merge', max_agents: 1 }, [capped('elsewhere', 0, 'testing')], new Set(['elsewhere']))).toBe(1);
    expect(columnRoom({ id: 'merge', max_agents: 1 }, [capped('one', 0), capped('two', 1)], new Set(['one', 'two']))).toBe(0);
  });
});
