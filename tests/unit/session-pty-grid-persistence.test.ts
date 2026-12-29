/**
 * The PTY grid a session last had, persisted on its record (`last_pty_cols` /
 * `last_pty_rows`) so a resume after a desktop restart or a pty host crash
 * spawns at it instead of the 120x30 default. In memory a respawn already
 * starts at its predecessor's grid; this is the copy that outlives the registry.
 *
 * Covers the write path (the repository UPDATE and the `pty-resize` listener's
 * persistPtyGrid) and the read path (recordedPtyGrid and the spawn intent).
 *
 * The repository runs over a capturing mock DB, as in
 * session-repository-applied-settings.test.ts, so the tests pin the statements
 * issued rather than a database's contents. One busy-retry case runs on a real
 * database file, since the connection's busy wait is the driver's own.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';
import { openTestDatabase } from './helpers/test-database';

const hoisted = vi.hoisted(() => ({
  openDb: null as unknown,
  shuttingDown: false,
}));

vi.mock('../../src/main/db/database', () => ({
  getOpenProjectDb: vi.fn(() => hoisted.openDb),
}));

vi.mock('../../src/main/shutdown-state', () => ({
  isShuttingDown: () => hoisted.shuttingDown,
}));

const reportHandledError = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError }));

import { getOpenProjectDb } from '../../src/main/db/database';
import { SessionRepository } from '../../src/main/db/repositories/session-repository';
import { recordedPtyGrid } from '../../src/main/db/recorded-pty-grid';
import { PTY_GRID_BUSY_RETRY_MS, PTY_GRID_RETRY_BUSY_TIMEOUT_MS, persistPtyGrid } from '../../src/main/ipc/handlers/session-grid-persistence';
import { handlerStepReporter } from '../../src/main/ipc/helpers/handler-step-report';
import { resolveSpawnIntent } from '../../src/main/transition-engine/spawn-intent';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { SessionRecord } from '../../src/shared/types';

function createCapturingMockDb(): { db: Database.Database; prepared: string[]; runParams: unknown[][] } {
  const prepared: string[] = [];
  const runParams: unknown[][] = [];
  const db = {
    prepare: vi.fn((sql: string) => {
      prepared.push(sql);
      return {
        run: vi.fn((...params: unknown[]) => {
          runParams.push(params);
          return { changes: 1 };
        }),
        get: vi.fn(),
        all: vi.fn(() => []),
      };
    }),
  } as unknown as Database.Database;
  return { db, prepared, runParams };
}

function contextFor(projectId: string | undefined): Pick<IpcContext, 'sessionManager'> {
  return {
    sessionManager: { getSessionProjectId: () => projectId },
  } as unknown as Pick<IpcContext, 'sessionManager'>;
}

const nextMacrotask = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

describe('a Command Terminal grid', () => {
  beforeEach(() => {
    hoisted.openDb = createCapturingMockDb().db;
    hoisted.shuttingDown = false;
  });

  function terminalContext(session: Record<string, unknown>) {
    const recordGrid = vi.fn();
    const context = {
      sessionManager: { getSessionProjectId: () => 'project-1', getSession: () => session },
      commandTerminalHistory: { recordGrid },
    } as unknown as Pick<IpcContext, 'sessionManager' | 'commandTerminalHistory'>;
    return { context, recordGrid };
  }

  it('goes to its history row, since it has no session record', () => {
    const { db, prepared } = createCapturingMockDb();
    hoisted.openDb = db;
    const { context, recordGrid } = terminalContext({ transient: true, workflowId: null });
    persistPtyGrid(context, 'terminal-1', { cols: 180, rows: 44 }, 'desktop');
    expect(recordGrid).toHaveBeenCalledWith('terminal-1', { cols: 180, rows: 44 });
    expect(prepared).toEqual([]);
  });

  it("skips a phone's grid, as a task's is", () => {
    const { context, recordGrid } = terminalContext({ transient: true, workflowId: null });
    persistPtyGrid(context, 'terminal-1', { cols: 40, rows: 20 }, 'mobile');
    expect(recordGrid).not.toHaveBeenCalled();
  });

  it("leaves a workflow agent's grid on its workflow", () => {
    const { context, recordGrid } = terminalContext({ transient: true, workflowId: 'workflow-1' });
    persistPtyGrid(context, 'agent-1', { cols: 180, rows: 44 }, 'desktop');
    expect(recordGrid).not.toHaveBeenCalled();
  });
});

describe('SessionRepository grid columns', () => {
  it('updatePtyGrid writes both columns for the record', () => {
    const { db, prepared, runParams } = createCapturingMockDb();

    new SessionRepository(db).updatePtyGrid('session-1', { cols: 210, rows: 48 });

    expect(prepared[0]).toContain('last_pty_cols = ?');
    expect(prepared[0]).toContain('last_pty_rows = ?');
    expect(runParams[0]).toEqual([210, 48, 'session-1']);
  });

  it('insert returns the grid as null (recorded later from grid events)', () => {
    const { db } = createCapturingMockDb();

    const record = new SessionRepository(db).insert({
      id: 'session-1',
      task_id: 'task-1',
      session_type: 'claude_agent',
      isolated_swimlane_id: null,
      agent_session_id: 'agent-1',
      command: 'claude',
      cwd: '/project',
      permission_mode: null,
      prompt: null,
      status: 'running',
      exit_code: null,
      started_at: '2026-10-03T00:00:00Z',
      suspended_at: null,
      exited_at: null,
      suspended_by: null,
    });

    expect(record.last_pty_cols).toBeNull();
    expect(record.last_pty_rows).toBeNull();
  });
});

describe('recordedPtyGrid', () => {
  it('reads a grid only when both columns are set', () => {
    expect(recordedPtyGrid({ last_pty_cols: 210, last_pty_rows: 48 })).toEqual({ cols: 210, rows: 48 });
    expect(recordedPtyGrid({ last_pty_cols: 210, last_pty_rows: null })).toBeUndefined();
    expect(recordedPtyGrid({ last_pty_cols: null, last_pty_rows: null })).toBeUndefined();
    expect(recordedPtyGrid(null)).toBeUndefined();
    // A row object from before the columns existed carries neither key.
    expect(recordedPtyGrid({} as Pick<SessionRecord, 'last_pty_cols' | 'last_pty_rows'>)).toBeUndefined();
  });
});

describe('persistPtyGrid (the pty-resize listener)', () => {
  let capture: ReturnType<typeof createCapturingMockDb>;

  beforeEach(() => {
    capture = createCapturingMockDb();
    hoisted.openDb = capture.db;
    hoisted.shuttingDown = false;
  });

  it('writes a desktop or park grid at once', () => {
    persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 190, rows: 50 }, 'desktop');
    persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 210, rows: 48 }, 'park');

    expect(capture.runParams).toEqual([[190, 50, 'session-1'], [210, 48, 'session-1']]);
  });

  /**
   * The spawn announces its grid inside sessionManager.spawn(), before the
   * caller inserts the record, so an immediate UPDATE would match no row.
   */
  it('defers the spawn announcement past the record insert', async () => {
    persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 210, rows: 48 }, 'spawn');

    expect(capture.runParams).toEqual([]);
    await nextMacrotask();
    expect(capture.runParams).toEqual([[210, 48, 'session-1']]);
  });

  /**
   * Every spawn caller inserts the record synchronously once spawn() resolves,
   * and that continuation is a microtask. A microtask-deferred write would run
   * right behind it or ahead of it depending on queue order, so the write has
   * to wait for a macrotask, which no microtask continuation can outrun.
   */
  it('defers the spawn write to a macrotask, not a microtask', async () => {
    persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 210, rows: 48 }, 'spawn');

    await Promise.resolve();
    await Promise.resolve();
    expect(capture.runParams).toEqual([]);

    await nextMacrotask();
    expect(capture.runParams).toEqual([[210, 48, 'session-1']]);
  });

  /**
   * The spawn announcement is the oldest grid a session has. A desktop or park
   * write that lands before the deferred one runs is newer, and the deferred
   * write would overwrite it with the spawn grid.
   */
  it('cancels a pending spawn write when a later desktop write arrives', async () => {
    persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 120, rows: 30 }, 'spawn');
    persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 190, rows: 50 }, 'desktop');
    await nextMacrotask();

    expect(capture.runParams).toEqual([[190, 50, 'session-1']]);
  });

  it('cancels a pending spawn write when a later park write arrives', async () => {
    persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 120, rows: 30 }, 'spawn');
    persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 210, rows: 48 }, 'park');
    await nextMacrotask();

    expect(capture.runParams).toEqual([[210, 48, 'session-1']]);
  });

  it('cancels only the same session\'s pending spawn write', async () => {
    persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 120, rows: 30 }, 'spawn');
    persistPtyGrid(contextFor('project-1'), 'session-2', { cols: 190, rows: 50 }, 'desktop');
    await nextMacrotask();

    expect(capture.runParams).toEqual([[190, 50, 'session-2'], [120, 30, 'session-1']]);
  });

  /**
   * A phone's grid is never recorded, so it must not count as a newer write
   * either: cancelling the spawn write on its account would leave the record
   * with no grid at all.
   */
  it('a phone write does not cancel a pending spawn write', async () => {
    persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 120, rows: 30 }, 'spawn');
    persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 80, rows: 40 }, 'mobile');
    await nextMacrotask();

    expect(capture.runParams).toEqual([[120, 30, 'session-1']]);
  });

  it('never records a phone-held grid', async () => {
    persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 80, rows: 40 }, 'mobile');
    await nextMacrotask();

    expect(capture.runParams).toEqual([]);
  });

  it('writes nothing during shutdown, including a deferred spawn write', async () => {
    hoisted.shuttingDown = true;
    persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 190, rows: 50 }, 'desktop');
    expect(capture.runParams).toEqual([]);

    hoisted.shuttingDown = false;
    persistPtyGrid(contextFor('project-1'), 'session-2', { cols: 210, rows: 48 }, 'spawn');
    hoisted.shuttingDown = true;
    await nextMacrotask();
    expect(capture.runParams).toEqual([]);
  });

  it('never opens a project database that is not already open', () => {
    hoisted.openDb = null;

    persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 190, rows: 50 }, 'desktop');

    expect(capture.runParams).toEqual([]);
  });

  it('skips a session with no project (gone from the registry)', () => {
    persistPtyGrid(contextFor(undefined), 'session-1', { cols: 190, rows: 50 }, 'desktop');

    expect(capture.runParams).toEqual([]);
  });

  /**
   * The record lives in the database of the project that owns the session. A
   * write aimed at any other project's database matches no row and loses the
   * grid without a sound, so the id handed to the lookup is the thing to pin.
   */
  it('writes to the database of the project that owns the session', () => {
    vi.mocked(getOpenProjectDb).mockClear();

    persistPtyGrid(contextFor('project-2'), 'session-1', { cols: 190, rows: 50 }, 'desktop');

    expect(getOpenProjectDb).toHaveBeenCalledTimes(1);
    expect(getOpenProjectDb).toHaveBeenCalledWith('project-2');
  });

  describe('a workflow agent\'s grid', () => {
    // The agent is a transient session carrying `workflowId`, with no `sessions`
    // row, so its grid is kept on its workflow row instead.
    function contextWithSession(session: { workflowId?: string } | undefined) {
      const getSession = vi.fn(() => session);
      const context = {
        sessionManager: { getSessionProjectId: () => 'project-1', getSession },
      } as unknown as Pick<IpcContext, 'sessionManager'>;
      return { context, getSession };
    }

    it('goes to its workflow\'s row and not to sessions', () => {
      const { context, getSession } = contextWithSession({ workflowId: 'workflow-1' });

      persistPtyGrid(context, 'pty-workflow-agent', { cols: 190, rows: 50 }, 'desktop');

      expect(getSession).toHaveBeenCalledWith('pty-workflow-agent');
      expect(capture.prepared).toHaveLength(1);
      expect(capture.prepared[0]).toContain('UPDATE workflows');
      expect(capture.prepared[0]).toContain('agent_pty_cols = ?');
      expect(capture.prepared[0]).toContain('agent_pty_rows = ?');
      expect(capture.prepared.some((sql) => sql.includes('UPDATE sessions'))).toBe(false);
      expect(capture.runParams).toEqual([[190, 50, 'workflow-1']]);
    });

    it('goes to its workflow\'s row for a spawn too, once the spawn\'s macrotask has passed', async () => {
      const { context } = contextWithSession({ workflowId: 'workflow-1' });

      persistPtyGrid(context, 'pty-workflow-agent', { cols: 120, rows: 30 }, 'spawn');
      expect(capture.runParams).toEqual([]);
      await nextMacrotask();

      expect(capture.prepared[0]).toContain('UPDATE workflows');
      expect(capture.runParams).toEqual([[120, 30, 'workflow-1']]);
    });

    it('is not recorded for a phone, like a task session\'s', async () => {
      const { context } = contextWithSession({ workflowId: 'workflow-1' });

      persistPtyGrid(context, 'pty-workflow-agent', { cols: 80, rows: 40 }, 'mobile');
      await nextMacrotask();

      expect(capture.runParams).toEqual([]);
    });

    it('leaves a task session\'s grid on its session record', () => {
      const { context } = contextWithSession({});

      persistPtyGrid(context, 'session-1', { cols: 190, rows: 50 }, 'desktop');

      expect(capture.prepared[0]).toContain('last_pty_cols = ?');
      expect(capture.prepared.some((sql) => sql.includes('UPDATE workflows'))).toBe(false);
      expect(capture.runParams).toEqual([[190, 50, 'session-1']]);
    });

    it('writes the task path for a session the manager no longer has', () => {
      const { context } = contextWithSession(undefined);

      persistPtyGrid(context, 'session-1', { cols: 190, rows: 50 }, 'desktop');

      expect(capture.prepared[0]).toContain('last_pty_cols = ?');
      expect(capture.runParams).toEqual([[190, 50, 'session-1']]);
    });

    it('writes the task path from a session manager that has no getSession', () => {
      persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 190, rows: 50 }, 'desktop');

      expect(capture.prepared[0]).toContain('last_pty_cols = ?');
      expect(capture.runParams).toEqual([[190, 50, 'session-1']]);
    });
  });

  describe('when the write fails', () => {
    // The listener runs synchronously inside EventEmitter.emit, from
    // SessionManager.resize and from performSpawn, and a spawn's write runs
    // inside a setImmediate. A throw from a database a close just released, or
    // from a locked one, must stay inside the write: out of the emit it would
    // fail the resize or the spawn that announced the grid, and out of the
    // immediate it would be an uncaught exception in the main process. The
    // cost of swallowing it is a resume that spawns at the default grid.
    let failingPrepare: ReturnType<typeof vi.fn>;

    beforeEach(() => {
      failingPrepare = vi.fn(() => {
        throw new Error('SQLITE_BUSY: database is locked');
      });
      hoisted.openDb = { prepare: failingPrepare };
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('does not throw out of a desktop or park write', () => {
      expect(() => persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 190, rows: 50 }, 'desktop')).not.toThrow();
      expect(() => persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 210, rows: 48 }, 'park')).not.toThrow();

      // The write was attempted: the throw above was reached and contained.
      expect(failingPrepare).toHaveBeenCalledTimes(2);
    });

    it('does not throw out of the deferred spawn write', () => {
      // Fake timers rethrow what a timer callback throws from the call that
      // runs it, which is how an uncaught exception in main shows up here.
      vi.useFakeTimers({ toFake: ['setImmediate', 'clearImmediate'] });
      persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 210, rows: 48 }, 'spawn');
      expect(failingPrepare).not.toHaveBeenCalled();

      expect(() => vi.runAllTimers()).not.toThrow();

      expect(failingPrepare).toHaveBeenCalledTimes(1);
    });
  });

  // Sentry DESKTOP-5V: a resize that met a locked database was reported as an error nobody saw.
  describe('when the database is busy', () => {
    /** The connection's busy wait, and what it was at each statement. */
    let busyTimeoutMs: number;
    let busyTimeoutAtStatement: number[];

    /** A database whose first `failures` statements find it locked. */
    function busyDatabase(failures: number, code = 'SQLITE_BUSY'): typeof capture.db {
      let remaining = failures;
      const { prepare } = capture.db;
      return {
        pragma: (source: string) => {
          const assigned = /^busy_timeout = (\d+)$/.exec(source);
          if (assigned) busyTimeoutMs = Number(assigned[1]);
          return busyTimeoutMs;
        },
        prepare: (sql: string) => {
          busyTimeoutAtStatement.push(busyTimeoutMs);
          if (remaining > 0) {
            remaining -= 1;
            throw Object.assign(new Error('database is locked'), { name: 'SqliteError', code });
          }
          return prepare(sql);
        },
      } as unknown as typeof capture.db;
    }

    /** The level each sent report went out at. */
    const reportedLevels = (): unknown[] => reportHandledError.mock.calls.map((call) => call[4]);

    beforeEach(() => {
      vi.useFakeTimers();
      reportHandledError.mockReset();
      handlerStepReporter.reset();
      busyTimeoutMs = 5000;
      busyTimeoutAtStatement = [];
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('writes the size on one later retry and reports nothing', () => {
      hoisted.openDb = busyDatabase(1);
      persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 190, rows: 50 }, 'desktop');
      // Never at once: the write runs on main, which has just waited out the busy timeout.
      expect(capture.runParams).toEqual([]);

      vi.advanceTimersByTime(PTY_GRID_BUSY_RETRY_MS);

      expect(capture.runParams).toEqual([[190, 50, 'session-1']]);
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    // The retry runs on main, so it must not wait the full timeout again, and the
    // connection every other write shares must get its own wait back.
    it.each([
      { failures: 1, outcome: 'writes' },
      { failures: 2, outcome: 'is busy again' },
    ])('waits briefly for the lock on a retry that $outcome, then restores the wait', ({ failures }) => {
      hoisted.openDb = busyDatabase(failures);
      persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 190, rows: 50 }, 'desktop');

      vi.runAllTimers();

      expect(busyTimeoutAtStatement).toEqual([5000, PTY_GRID_RETRY_BUSY_TIMEOUT_MS]);
      expect(busyTimeoutMs).toBe(5000);
    });

    // The fake above answers `pragma` with a number however it is asked. The real driver
    // answers rows unless asked for the simple value, and a wait restored from rows does not
    // take, so the connection every write of main's shares would keep the retry's short wait.
    it('gets past a real lock on the retry and hands the real connection its own wait back', () => {
      const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-pty-grid-'));
      const database = openTestDatabase(path.join(folder, 'project.db'));
      const otherWriter = openTestDatabase(path.join(folder, 'project.db'));
      try {
        database.pragma('journal_mode = WAL');
        database.exec('CREATE TABLE sessions (id TEXT PRIMARY KEY, last_pty_cols INTEGER, last_pty_rows INTEGER)');
        database.prepare('INSERT INTO sessions (id) VALUES (?)').run('session-1');
        // Short so the first attempt gives up fast, and unlike the retry's own wait.
        database.pragma('busy_timeout = 40');
        hoisted.openDb = database;
        const recordedRow = () => database.prepare('SELECT last_pty_cols, last_pty_rows FROM sessions').get();

        otherWriter.exec('BEGIN IMMEDIATE');
        persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 190, rows: 50 }, 'desktop');
        expect(recordedRow()).toEqual({ last_pty_cols: null, last_pty_rows: null });
        otherWriter.exec('ROLLBACK');

        vi.advanceTimersByTime(PTY_GRID_BUSY_RETRY_MS);

        expect(recordedRow()).toEqual({ last_pty_cols: 190, last_pty_rows: 50 });
        expect(database.pragma('busy_timeout', { simple: true })).toBe(40);
        expect(reportHandledError).not.toHaveBeenCalled();
      } finally {
        otherWriter.close();
        database.close();
        fs.rmSync(folder, { recursive: true, force: true });
      }
    });

    it('retries a spawn\'s deferred write too', () => {
      hoisted.openDb = busyDatabase(1);
      persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 120, rows: 30 }, 'spawn');

      vi.runAllTimers();

      expect(capture.runParams).toEqual([[120, 30, 'session-1']]);
      expect(reportHandledError).not.toHaveBeenCalled();
    });

    it('reports one warning, in an issue of its own, when the retry is busy too, and stops there', () => {
      hoisted.openDb = busyDatabase(2);
      persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 190, rows: 50 }, 'desktop');

      vi.runAllTimers();

      expect(reportedLevels()).toEqual(['warning']);
      const [, tags, , fingerprint] = reportHandledError.mock.calls[0];
      expect(tags).toMatchObject({ area: 'session_metrics', step: 'pty_grid_write', errno: 'SQLITE_BUSY' });
      expect(fingerprint).toEqual(['handled-env', 'SqliteError', 'SQLITE_BUSY', 'warning']);
      expect(capture.runParams).toEqual([]);
    });

    it.each(['desktop', 'park'] as const)('drops the retry when a newer %s size arrives', (origin) => {
      hoisted.openDb = busyDatabase(1);
      persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 190, rows: 50 }, 'desktop');
      persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 210, rows: 48 }, origin);

      vi.runAllTimers();

      expect(capture.runParams).toEqual([[210, 48, 'session-1']]);
    });

    it('drops the retry of a spawn\'s deferred write when a newer size arrives', () => {
      hoisted.openDb = busyDatabase(1);
      persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 120, rows: 30 }, 'spawn');
      // Runs the deferred write alone, which finds the database busy and arms the retry.
      vi.advanceTimersToNextTimer();
      expect(busyTimeoutAtStatement).toHaveLength(1);

      persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 190, rows: 50 }, 'desktop');
      vi.runAllTimers();

      expect(capture.runParams).toEqual([[190, 50, 'session-1']]);
    });

    it('keeps the retry when a phone\'s size arrives, which is never recorded', () => {
      hoisted.openDb = busyDatabase(1);
      persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 190, rows: 50 }, 'desktop');
      persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 80, rows: 40 }, 'mobile');

      vi.runAllTimers();

      expect(capture.runParams).toEqual([[190, 50, 'session-1']]);
    });

    it('writes nothing on a retry that comes due during shutdown', () => {
      hoisted.openDb = busyDatabase(1);
      persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 190, rows: 50 }, 'desktop');
      hoisted.shuttingDown = true;

      vi.runAllTimers();

      expect(capture.runParams).toEqual([]);
    });

    it('sends any other failure of the machine as a warning at once, with no retry', () => {
      hoisted.openDb = busyDatabase(1, 'SQLITE_IOERR');
      persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 190, rows: 50 }, 'desktop');

      expect(reportedLevels()).toEqual(['warning']);
      expect(vi.getTimerCount()).toBe(0);
    });

    it.each([
      { label: 'a TypeError', failure: new TypeError('grid is undefined') },
      { label: 'a wrong statement', failure: Object.assign(new Error('no such column'), { name: 'SqliteError', code: 'SQLITE_ERROR' }) },
    ])('sends a code defect as an error at once, with no retry: $label', ({ failure }) => {
      hoisted.openDb = { prepare: () => { throw failure; } };
      persistPtyGrid(contextFor('project-1'), 'session-1', { cols: 190, rows: 50 }, 'desktop');

      expect(reportedLevels()).toEqual(['error']);
      expect(vi.getTimerCount()).toBe(0);
    });
  });
});

describe('resolveSpawnIntent carries the retired record grid', () => {
  function repoReturning(record: Partial<SessionRecord> | null): SessionRepository {
    return {
      getLatestForTaskByTypeAndIsolation: vi.fn(() => record),
    } as unknown as SessionRepository;
  }

  const baseRecord: Partial<SessionRecord> = {
    id: 'record-1',
    session_type: 'claude_agent',
    agent_session_id: 'agent-1',
    status: 'suspended',
    cwd: '/project',
    last_pty_cols: 210,
    last_pty_rows: 48,
  };

  function resolve(record: Partial<SessionRecord> | null, forceFresh = false) {
    return resolveSpawnIntent({
      taskId: 'task-1',
      sessionType: 'claude_agent',
      sessionRepo: repoReturning(record),
      promptTemplate: undefined,
      templateVars: {},
      resumePrompt: undefined,
      forceFresh,
    });
  }

  it('on a resume', () => {
    const intent = resolve(baseRecord);
    expect(intent.mode).toBe('resume');
    expect(intent.restoredGrid).toEqual({ cols: 210, rows: 48 });
  });

  it('on a forced-fresh entry, which still retires that record', () => {
    const intent = resolve(baseRecord, true);
    expect(intent.mode).toBe('fresh');
    expect(intent.retireRecordId).toBe('record-1');
    expect(intent.restoredGrid).toEqual({ cols: 210, rows: 48 });
  });

  it('not when nothing is retired, or the record has no grid', () => {
    expect(resolve({ ...baseRecord, agent_session_id: null }).restoredGrid).toBeUndefined();
    expect(resolve({ ...baseRecord, last_pty_cols: null, last_pty_rows: null }).restoredGrid).toBeUndefined();
    expect(resolve(null).restoredGrid).toBeUndefined();
  });
});
