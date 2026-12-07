/**
 * The project sidebar's paused-card push (#1366). What a user loses if the handler breaks: a
 * count that never refreshes, a count that is wiped by one failed read, or a burst of session
 * events that rebuilds and re-sends the whole map many times a second.
 *
 * The real handler and the real tracker run here. Only the database read is injected (through the
 * tracker's own `readRows` seam), and electron, the step reporter and the window are fakes.
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PausedTasksByProject, Session } from '../../src/shared/types';
import { IPC } from '../../src/shared/ipc-channels';
import type { ProjectBoardReader, ProjectBoardRows } from '../../src/main/projects/project-paused-tasks';

const { handlers, mockReport, readRowsHolder } = vi.hoisted(() => ({
  handlers: new Map<string, () => unknown>(),
  mockReport: vi.fn(),
  readRowsHolder: { current: null as unknown as ProjectBoardReader },
}));

vi.mock('electron', () => ({
  ipcMain: {
    handle: (channel: string, callback: () => unknown) => { handlers.set(channel, callback); },
    on: vi.fn(),
  },
}));
vi.mock('../../src/main/ipc/helpers/handler-step-report', () => ({
  handlerStepReporter: { report: mockReport },
}));
vi.mock('../../src/main/db/database', () => ({ getExistingProjectDb: vi.fn() }));
vi.mock('../../src/main/db/repositories/task-repository', () => ({ TaskRepository: class {} }));
vi.mock('../../src/main/db/repositories/swimlane-repository', () => ({ SwimlaneRepository: class {} }));
// The real tracker, with the database read swapped for the test's reader.
vi.mock('../../src/main/projects/project-paused-tasks', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/projects/project-paused-tasks')>();
  return {
    ...original,
    createPausedTasksTracker: (deps: Parameters<typeof original.createPausedTasksTracker>[0]) =>
      original.createPausedTasksTracker({
        ...deps,
        readRows: (projectId, taskIds) => readRowsHolder.current(projectId, taskIds),
      }),
  };
});

import {
  PAUSED_TASKS_PUSH_DEBOUNCE_MS,
  registerProjectPausedTasksHandlers,
} from '../../src/main/ipc/handlers/project-paused-tasks';

function makeSession(id: string, taskId: string, projectId: string, overrides: Partial<Session> = {}): Session {
  return {
    id, taskId, projectId,
    status: 'suspended',
    suspendedBy: 'user',
    startedAt: '2026-12-01T10:00:00.000Z',
    cwd: '/mock/project',
    pid: null,
    ...overrides,
  } as Session;
}

const LANES = [{ id: 'lane-1', name: 'Planning', position: 0 }];

function rowsFor(title: string, taskId = 't1'): ProjectBoardRows {
  return { tasks: [{ id: taskId, display_id: 1, title, swimlane_id: 'lane-1', position: 0, archived_at: null }], lanes: LANES };
}

describe('registerProjectPausedTasksHandlers', () => {
  let sessions: Session[];
  let listSessions: ReturnType<typeof vi.fn>;
  let sessionManager: EventEmitter & { listSessions: ReturnType<typeof vi.fn> };
  let boardListener: (() => void) | null;
  let isDestroyed: boolean;
  let send: ReturnType<typeof vi.fn>;
  let readRows: ReturnType<typeof vi.fn>;
  let title: string;

  function invoke(): PausedTasksByProject {
    return handlers.get(IPC.PROJECT_PAUSED_TASKS)!() as PausedTasksByProject;
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    handlers.clear();
    mockReport.mockClear();
    sessions = [makeSession('s1', 't1', 'p1')];
    title = 'First title';
    readRows = vi.fn((projectId: string) => (projectId === 'p1' ? rowsFor(title) : null));
    readRowsHolder.current = readRows as unknown as ProjectBoardReader;
    listSessions = vi.fn(() => sessions);
    sessionManager = Object.assign(new EventEmitter(), { listSessions });
    boardListener = null;
    isDestroyed = false;
    send = vi.fn();
    registerProjectPausedTasksHandlers({
      sessionManager,
      boardEvents: { onBoardChanged: (listener: () => void) => { boardListener = listener; return () => {}; } },
      mainWindow: { isDestroyed: () => isDestroyed, webContents: { send } },
    } as never);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('sends once, after the debounce, for a burst of session events', () => {
    sessionManager.emit('session-changed');
    sessionManager.emit('session-changed');
    sessionManager.emit('session-removed');
    sessionManager.emit('exit');
    vi.advanceTimersByTime(PAUSED_TASKS_PUSH_DEBOUNCE_MS - 1);
    expect(send).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][0]).toBe(IPC.PROJECT_PAUSED_TASKS_CHANGED);
    expect(send.mock.calls[0][1].p1).toHaveLength(1);
    expect(readRows).toHaveBeenCalledTimes(1);
  });

  it('sends nothing when the rebuilt map equals the last one sent, including the one the invoke answered', () => {
    invoke();
    sessionManager.emit('session-changed');
    vi.advanceTimersByTime(PAUSED_TASKS_PUSH_DEBOUNCE_MS);
    expect(send).not.toHaveBeenCalled();

    // After a real push, an event that changes nothing sends nothing more.
    sessions = [...sessions, makeSession('s2', 't2', 'p1')];
    readRows.mockImplementation(() => ({ tasks: [rowsFor(title).tasks[0], rowsFor('Second', 't2').tasks[0]], lanes: LANES }));
    sessionManager.emit('session-changed');
    vi.advanceTimersByTime(PAUSED_TASKS_PUSH_DEBOUNCE_MS);
    expect(send).toHaveBeenCalledTimes(1);
    sessionManager.emit('session-changed');
    vi.advanceTimersByTime(PAUSED_TASKS_PUSH_DEBOUNCE_MS);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('re-reads the rows on a board event and sends a changed title though the paused set did not move', () => {
    invoke();
    expect(readRows).toHaveBeenCalledTimes(1);

    // An activity flip alone reads nothing and sends nothing.
    sessionManager.emit('session-changed');
    vi.advanceTimersByTime(PAUSED_TASKS_PUSH_DEBOUNCE_MS);
    expect(readRows).toHaveBeenCalledTimes(1);
    expect(send).not.toHaveBeenCalled();

    title = 'Renamed title';
    boardListener!();
    vi.advanceTimersByTime(PAUSED_TASKS_PUSH_DEBOUNCE_MS);
    expect(readRows).toHaveBeenCalledTimes(2);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1].p1[0].title).toBe('Renamed title');
  });

  it('sends nothing to a destroyed window', () => {
    isDestroyed = true;
    sessionManager.emit('session-changed');
    vi.advanceTimersByTime(PAUSED_TASKS_PUSH_DEBOUNCE_MS);
    expect(send).not.toHaveBeenCalled();
  });

  it('rejects the invoke when the build throws, never answering an empty map', () => {
    listSessions.mockImplementation(() => { throw new Error('registry unavailable'); });
    expect(() => invoke()).toThrow('registry unavailable');
  });

  it('reports a push whose build throws, sends nothing, and pushes on a later event', () => {
    listSessions.mockImplementationOnce(() => { throw new Error('registry unavailable'); });
    sessionManager.emit('session-changed');
    vi.advanceTimersByTime(PAUSED_TASKS_PUSH_DEBOUNCE_MS);
    expect(mockReport).toHaveBeenCalledTimes(1);
    expect(mockReport.mock.calls[0][1]).toEqual({ tags: { area: 'projects', step: 'paused_tasks_push' } });
    expect(send).not.toHaveBeenCalled();

    sessionManager.emit('session-changed');
    vi.advanceTimersByTime(PAUSED_TASKS_PUSH_DEBOUNCE_MS);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0][1].p1).toHaveLength(1);
  });

  it('reports one project\'s failed read and still sends the other project\'s cards', () => {
    sessions = [makeSession('s1', 't1', 'p1'), makeSession('s2', 't2', 'p2')];
    readRows.mockImplementation((projectId: string) => {
      if (projectId === 'p1') throw new Error('database is locked');
      return rowsFor('Other project card', 't2');
    });
    sessionManager.emit('session-changed');
    vi.advanceTimersByTime(PAUSED_TASKS_PUSH_DEBOUNCE_MS);
    expect(mockReport).toHaveBeenCalledTimes(1);
    expect(mockReport.mock.calls[0][1]).toEqual({ tags: { area: 'projects', step: 'paused_tasks_read' } });
    expect(send).toHaveBeenCalledTimes(1);
    const sent = send.mock.calls[0][1] as PausedTasksByProject;
    expect(Object.keys(sent)).toEqual(['p2']);
    expect(sent.p2[0].title).toBe('Other project card');
  });
});
