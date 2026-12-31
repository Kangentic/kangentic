/**
 * The project sidebar's boards (GitHub #1075). What a user loses if this breaks:
 * a board missing from the sidebar, a delete confirmation with the wrong count,
 * or a board row whose agents sit under another board.
 */
import Database from 'better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProjectBoards } from '../../src/shared/types';

vi.mock('../../src/main/db/database', () => ({ getOpenProjectDb: vi.fn(), peekProjectDb: vi.fn() }));

import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import { createProjectBoardsTracker, readBoards } from '../../src/main/project-boards/project-boards-tracker';
import { openTestDatabase } from './helpers/test-database';
import { openTwoBoards } from './helpers/two-boards';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';

const opened: Database.Database[] = [];
afterEach(() => { for (const db of opened.splice(0)) db.close(); });

describe('readBoards', () => {
  it('counts Done tasks, and puts a column with no board on the home board', () => {
    const { db, boards, home, other, column } = openTwoBoards();
    opened.push(db);
    const tasks = new TaskRepository(db);
    const add = (board: 'home' | 'other', name: string) => tasks.create({ title: name, description: '', swimlane_id: column(board, name).id });
    const onHome = add('home', 'Planning');
    add('other', 'To Do');
    const finished = add('other', 'Done');
    tasks.archive(finished.id);
    // What an older build leaves behind when it adds a column.
    db.prepare('UPDATE swimlanes SET board_id = NULL WHERE id = ?').run(column('home', 'Planning').id);
    boards.reorder([other.id, home.id]);

    expect(readBoards(db, [onHome.id, finished.id, 'gone'])).toEqual({
      boards: [{ id: other.id, name: 'Bugfix', isHome: false, taskCount: 2 }, { id: home.id, name: null, isHome: true, taskCount: 1 }],
      boardIdByTaskId: { [onHome.id]: home.id, [finished.id]: other.id },
    });
  });

  it('names no task\'s board for a project with one, and answers nothing for a database from before boards', () => {
    const db = openTestDatabase();
    opened.push(db);
    runProjectMigrations(db);
    const answer = readBoards(db, ['task']);
    expect(answer?.boards).toHaveLength(1);
    expect(answer?.boardIdByTaskId).toEqual({});

    const old = new Database(':memory:');
    opened.push(old);
    old.exec('CREATE TABLE swimlanes (id TEXT); CREATE TABLE tasks (id TEXT)');
    expect(readBoards(old, [])).toBeNull();
  });
});

describe('createProjectBoardsTracker', () => {
  const answerWith = (...names: string[]): ProjectBoards => ({
    boards: names.map((name, index) => ({ id: name, name, isHome: index === 0, taskCount: 0 })),
    boardIdByTaskId: {},
  });

  function tracker(answers: Record<string, ProjectBoards | null | Error>) {
    const sessions: Array<{ taskId: string; projectId: string; transient?: boolean }> = [];
    const read = vi.fn((projectId: string): ProjectBoards | null => {
      const answer = answers[projectId];
      if (answer instanceof Error) throw answer;
      return answer;
    });
    const onReadFailure = vi.fn();
    const openIds = new Set<string>();
    const created = createProjectBoardsTracker({
      isOpen: (projectId) => openIds.has(projectId),
      listProjectIds: () => Object.keys(answers),
      listSessions: () => sessions,
      readBoards: read,
      onReadFailure,
    });
    return { created, read, sessions, onReadFailure, answers, openIds };
  }

  it('reads a project again only after a write there, or when the tasks with sessions change on several boards', async () => {
    const { created, read, sessions } = tracker({ one: answerWith('a'), two: answerWith('a', 'b') });
    await created.current();
    await created.current();
    expect(read).toHaveBeenCalledTimes(2);

    sessions.push({ taskId: 't1', projectId: 'one' }, { taskId: 't2', projectId: 'two' }, { taskId: 'terminal', projectId: 'two', transient: true });
    await created.current();
    expect(read.mock.calls.slice(2)).toEqual([['two', ['t2']]]);

    created.markChanged('one');
    await created.current();
    expect(read.mock.calls.slice(3)).toEqual([['one', ['t1']]]);
  });

  it('keeps a project\'s last boards when a read fails, reports it once, and leaves out one with none', async () => {
    const { created, answers, onReadFailure } = tracker({ one: answerWith('a'), old: null });
    expect(await created.current()).toEqual({ one: answerWith('a') });
    answers.one = new Error('database is locked');
    created.markChanged('one');
    expect(await created.current()).toEqual({ one: answerWith('a') });
    await created.current();
    expect(onReadFailure).toHaveBeenCalledTimes(1);
    answers.one = answerWith('a', 'b');
    created.markChanged('one');
    expect(await created.current()).toEqual({ one: answerWith('a', 'b') });
  });

  it('reads a database from before boards again once its project is open, and only once', async () => {
    const { created, read, answers, openIds } = tracker({ old: null });
    await created.current();
    await created.current();
    expect(read).toHaveBeenCalledTimes(1);

    openIds.add('old');
    answers.old = answerWith('a');
    expect(await created.current()).toEqual({ old: answerWith('a') });
    await created.current();
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('drops a project that was deleted', async () => {
    const { created, answers } = tracker({ one: answerWith('a'), two: answerWith('b') });
    await created.current();
    delete answers.one;
    expect(Object.keys(await created.current())).toEqual(['two']);
  });
});
