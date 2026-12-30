/**
 * The project sidebar's paused cards (#1366), built in main from the session
 * registry and each project's rows. What a user loses if these break: a paused
 * card that disappears from (or a running one that appears in) the count on a
 * project they are not looking at, which is the whole point of the count.
 */
import fs from 'node:fs';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  buildPausedTasksByProject,
  createPausedTasksTracker,
  pausedSessionsOf,
  type ProjectBoardRows,
} from '../../src/main/projects/project-paused-tasks';
import { PATHS } from '../../src/main/config/paths';
import { closeAll, closeProjectDb, getProjectDb } from '../../src/main/db/database';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import type { Session } from '../../src/shared/types';

function makeSession(overrides: Partial<Session> & Pick<Session, 'id' | 'taskId' | 'projectId'>): Session {
  return {
    status: 'suspended',
    startedAt: '2026-12-01T10:00:00.000Z',
    cwd: '/mock/project',
    pid: null,
    ...overrides,
  } as Session;
}

const LANES = [
  { id: 'lane-todo', name: 'To Do', position: 0, board_id: 'board-1' },
  { id: 'lane-planning', name: 'Planning', position: 1, board_id: 'board-1' },
  { id: 'lane-executing', name: 'Executing', position: 2, board_id: 'board-1' },
];

function makeTask(id: string, displayId: number, swimlaneId: string, position: number, archivedAt: string | null = null) {
  return { id, display_id: displayId, title: `Task ${displayId}`, swimlane_id: swimlaneId, position, archived_at: archivedAt };
}

describe('pausedSessionsOf', () => {
  it('counts every kind of pause the card footer reads as Paused', () => {
    const sources = pausedSessionsOf([
      makeSession({ id: 's1', taskId: 't1', projectId: 'p1', suspendedBy: 'user' }),
      makeSession({ id: 's2', taskId: 't2', projectId: 'p1', suspendedBy: 'auto' }),
      makeSession({ id: 's3', taskId: 't3', projectId: 'p1', suspendedBy: 'system' }),
      makeSession({ id: 's4', taskId: 't4', projectId: 'p1', suspendedBy: 'low_memory' }),
    ]);
    expect(sources.map((source) => [source.taskId, source.suspendedBy])).toEqual([
      ['t1', 'user'], ['t2', 'auto'], ['t3', 'system'], ['t4', 'low_memory'],
    ]);
  });

  it('skips a start that never reached an agent, a transient session and a running one', () => {
    const sources = pausedSessionsOf([
      makeSession({ id: 's1', taskId: 't1', projectId: 'p1', startBlockedReason: 'worktree-missing' }),
      makeSession({ id: 's2', taskId: 't2', projectId: 'p1', transient: true }),
      makeSession({ id: 's3', taskId: 't3', projectId: 'p1', status: 'running' }),
    ]);
    expect(sources).toEqual([]);
  });

  it('picks the row the card shows: a live sibling wins over a paused one', () => {
    const sources = pausedSessionsOf([
      makeSession({ id: 'old', taskId: 't1', projectId: 'p1', startedAt: '2026-12-01T12:00:00.000Z' }),
      makeSession({ id: 'live', taskId: 't1', projectId: 'p1', status: 'running', startedAt: '2026-12-01T09:00:00.000Z' }),
    ]);
    expect(sources).toEqual([]);
  });

  it('does not count an older pause when a newer row exited, as the card does not', () => {
    const sources = pausedSessionsOf([
      makeSession({ id: 'old', taskId: 't1', projectId: 'p1', startedAt: '2026-12-01T09:00:00.000Z' }),
      makeSession({ id: 'new', taskId: 't1', projectId: 'p1', status: 'exited', startedAt: '2026-12-01T12:00:00.000Z' }),
    ]);
    expect(sources).toEqual([]);
  });
});

describe('buildPausedTasksByProject', () => {
  it('drops archived and missing cards, groups by project and orders like the board', () => {
    const rowsByProject: Record<string, ProjectBoardRows> = {
      p1: {
        tasks: [
          makeTask('t1', 1, 'lane-executing', 0),
          makeTask('t2', 2, 'lane-planning', 1),
          makeTask('t3', 3, 'lane-planning', 0),
          makeTask('t4', 4, 'lane-executing', 1, '2026-12-02T00:00:00.000Z'),
        ],
        lanes: LANES,
      },
      p2: { tasks: [makeTask('t9', 9, 'lane-todo', 0)], lanes: LANES },
    };
    const result = buildPausedTasksByProject(
      [
        { projectId: 'p1', taskId: 't1', sessionId: 's1', suspendedBy: 'user' },
        { projectId: 'p1', taskId: 't2', sessionId: 's2', suspendedBy: 'auto' },
        { projectId: 'p1', taskId: 't3', sessionId: 's3', suspendedBy: 'user' },
        { projectId: 'p1', taskId: 't4', sessionId: 's4', suspendedBy: 'user' },
        { projectId: 'p1', taskId: 'gone', sessionId: 's5', suspendedBy: 'user' },
        { projectId: 'p2', taskId: 't9', sessionId: 's9', suspendedBy: 'system' },
      ],
      (projectId) => rowsByProject[projectId] ?? null,
    );
    expect(result.p1.map((entry) => entry.displayId)).toEqual([3, 2, 1]);
    expect(result.p1[1]).toEqual({ taskId: 't2', displayId: 2, title: 'Task 2', columnName: 'Planning', boardId: 'board-1', suspendedBy: 'auto' });
    expect(result.p2).toEqual([{ taskId: 't9', displayId: 9, title: 'Task 9', columnName: 'To Do', boardId: 'board-1', suspendedBy: 'system' }]);
  });

  it('gives a card whose lane is unknown an empty column name and sorts it after every real lane', () => {
    const result = buildPausedTasksByProject(
      [
        { projectId: 'p1', taskId: 'orphan', sessionId: 's1', suspendedBy: 'user' },
        { projectId: 'p1', taskId: 'real', sessionId: 's2', suspendedBy: 'user' },
      ],
      () => ({
        tasks: [makeTask('orphan', 1, 'lane-deleted', 0), makeTask('real', 2, 'lane-executing', 5)],
        lanes: LANES,
      }),
    );
    expect(result.p1.map((entry) => entry.taskId)).toEqual(['real', 'orphan']);
    expect(result.p1[1].columnName).toBe('');
  });

  it('leaves out a project whose database is gone or whose paused cards are all archived', () => {
    const result = buildPausedTasksByProject(
      [
        { projectId: 'deleted', taskId: 't1', sessionId: 's1', suspendedBy: 'user' },
        { projectId: 'p1', taskId: 't2', sessionId: 's2', suspendedBy: 'user' },
      ],
      (projectId) => projectId === 'deleted'
        ? null
        : { tasks: [makeTask('t2', 2, 'lane-todo', 0, '2026-12-02T00:00:00.000Z')], lanes: LANES },
    );
    expect(result).toEqual({});
  });
});

describe('createPausedTasksTracker', () => {
  it('reads no database for an activity flip, and reads again after a pause or a board write', () => {
    let sessions: Session[] = [
      makeSession({ id: 's1', taskId: 't1', projectId: 'p1' }),
      makeSession({ id: 'busy', taskId: 't2', projectId: 'p2', status: 'running' }),
    ];
    const readRows = vi.fn((projectId: string): ProjectBoardRows | null => (projectId === 'p1'
      ? { tasks: [makeTask('t1', 1, 'lane-planning', 0), makeTask('t3', 3, 'lane-planning', 1)], lanes: LANES }
      : null));
    const tracker = createPausedTasksTracker({ listSessions: () => sessions, readRows });

    const first = tracker.current();
    expect(first.p1).toHaveLength(1);
    // Only the project that has a paused session is read: p2's agent is running.
    expect(readRows.mock.calls.map(([projectId]) => projectId)).toEqual(['p1']);

    // A running agent's activity changing fires session-changed in main; the set is unchanged.
    sessions = sessions.map((session) => ({ ...session }));
    expect(tracker.current()).toBe(first);
    expect(readRows).toHaveBeenCalledTimes(1);

    // A retitle or a move reaches the board bus.
    tracker.markBoardChanged();
    tracker.current();
    expect(readRows).toHaveBeenCalledTimes(2);

    // A second card pauses.
    sessions = [...sessions, makeSession({ id: 's3', taskId: 't3', projectId: 'p1', suspendedBy: 'auto' })];
    expect(tracker.current().p1.map((entry) => entry.displayId)).toEqual([1, 3]);
    expect(readRows).toHaveBeenCalledTimes(3);
  });

  it('tries the read again after one that threw', () => {
    const readRows = vi.fn()
      .mockImplementationOnce(() => { throw new Error('database is locked'); })
      .mockImplementation((): ProjectBoardRows => ({ tasks: [makeTask('t1', 1, 'lane-todo', 0)], lanes: LANES }));
    const tracker = createPausedTasksTracker({
      listSessions: () => [makeSession({ id: 's1', taskId: 't1', projectId: 'p1' })],
      readRows,
    });
    expect(() => tracker.current()).toThrow('database is locked');
    expect(tracker.current().p1).toHaveLength(1);
  });

  it('reads again when the same session flips from an idle pause to a user pause', () => {
    let suspendedBy: 'auto' | 'user' = 'auto';
    const readRows = vi.fn((): ProjectBoardRows => ({ tasks: [makeTask('t1', 1, 'lane-todo', 0)], lanes: LANES }));
    const tracker = createPausedTasksTracker({
      listSessions: () => [makeSession({ id: 's1', taskId: 't1', projectId: 'p1', suspendedBy })],
      readRows,
    });
    expect(tracker.current().p1[0].suspendedBy).toBe('auto');
    expect(readRows).toHaveBeenCalledTimes(1);
    suspendedBy = 'user';
    expect(tracker.current().p1[0].suspendedBy).toBe('user');
    expect(readRows).toHaveBeenCalledTimes(2);
  });

  it('keeps a failed project\'s previous entries, builds the others, and does not re-read an unchanged set', () => {
    let sessions: Session[] = [
      makeSession({ id: 's1', taskId: 't1', projectId: 'p1' }),
      makeSession({ id: 's2', taskId: 't2', projectId: 'p2' }),
    ];
    let p1Fails = false;
    const readRows = vi.fn((projectId: string): ProjectBoardRows => {
      if (projectId === 'p1' && p1Fails) throw new Error('database is locked');
      return projectId === 'p1'
        ? { tasks: [makeTask('t1', 1, 'lane-todo', 0)], lanes: LANES }
        : { tasks: [makeTask('t2', 2, 'lane-todo', 0)], lanes: LANES };
    });
    const onReadFailure = vi.fn();
    const tracker = createPausedTasksTracker({ listSessions: () => sessions, readRows, onReadFailure });
    const first = tracker.current();
    expect(first.p1).toHaveLength(1);

    // p1 now fails while a new card pauses in p2: p1 keeps its old entries, p2 is rebuilt.
    p1Fails = true;
    sessions = [...sessions, makeSession({ id: 's3', taskId: 't3', projectId: 'p2' })];
    readRows.mockImplementation((projectId: string): ProjectBoardRows => {
      if (projectId === 'p1') throw new Error('database is locked');
      return { tasks: [makeTask('t2', 2, 'lane-todo', 0), makeTask('t3', 3, 'lane-todo', 1)], lanes: LANES };
    });
    const second = tracker.current();
    expect(second.p1).toBe(first.p1);
    expect(second.p2.map((paused) => paused.displayId)).toEqual([2, 3]);
    expect(onReadFailure).toHaveBeenCalledTimes(1);
    expect((onReadFailure.mock.calls[0][0] as Error).message).toBe('database is locked');

    // The state advanced: an unchanged call reads nothing and reports nothing more.
    readRows.mockClear();
    expect(tracker.current()).toBe(second);
    expect(readRows).not.toHaveBeenCalled();
    expect(onReadFailure).toHaveBeenCalledTimes(1);
  });
});

// The rows come from the real repositories here, with no injected reader. Each test above passes
// its own, so nothing else runs the read the app ships. The data directory is a throwaway one
// per test file (tests/unit/helpers/isolate-data-dir.ts).
describe('the read the app ships, against a real project database', () => {
  afterAll(() => {
    closeAll();
  });

  function pausedSessionFor(projectId: string, taskId: string): Session {
    return makeSession({ id: `session-${taskId}`, taskId, projectId, suspendedBy: 'user' });
  }

  it('takes number, title and column from the database and leaves out a card in Done or gone', () => {
    const database = getProjectDb('paused-real');
    const [firstLane, secondLane] = new SwimlaneRepository(database).listAll();
    const tasks = new TaskRepository(database);
    const later = tasks.create({ title: 'In the second column', description: '', swimlane_id: secondLane.id });
    const earlier = tasks.create({ title: 'In the first column', description: '', swimlane_id: firstLane.id });
    const archived = tasks.create({ title: 'Moved to Done', description: '', swimlane_id: secondLane.id });
    tasks.archive(archived.id);
    // A project not opened yet this launch is read too.
    closeProjectDb('paused-real');

    const tracker = createPausedTasksTracker({
      listSessions: () => [later.id, earlier.id, archived.id, 'deleted-task']
        .map((taskId) => pausedSessionFor('paused-real', taskId)),
    });

    expect(tracker.current()).toEqual({
      'paused-real': [
        { taskId: earlier.id, displayId: earlier.display_id, title: 'In the first column', columnName: firstLane.name, boardId: firstLane.board_id, suspendedBy: 'user' },
        { taskId: later.id, displayId: later.display_id, title: 'In the second column', columnName: secondLane.name, boardId: secondLane.board_id, suspendedBy: 'user' },
      ],
    });
  });

  it('does not create a database for a deleted project whose session is still listed', () => {
    const tracker = createPausedTasksTracker({
      listSessions: () => [pausedSessionFor('paused-deleted', 'task-1')],
    });

    expect(tracker.current()).toEqual({});
    expect(fs.existsSync(PATHS.projectDb('paused-deleted'))).toBe(false);
  });
});
