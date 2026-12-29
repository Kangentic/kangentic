/**
 * What a user loses if these reports go quiet: a held message that is never
 * delivered, an idle agent that never pauses, a crash-resilience snapshot that
 * stops saving, artifact links that stop appearing, and a session that stalls at
 * its usage limit would each fail with nothing on screen and nothing in Sentry.
 * So would a session record that fails to keep its transcript path: the restart
 * then resumes into "No conversation found".
 *
 * Each case runs the real module, makes one dependency throw a code defect (a
 * TypeError), and reads the call that reached `reportHandledError`: its source
 * and its stage tag. Replaces the source-text pins in
 * error-reporting-feature-gaps.test.ts for the first five sites. The transcript
 * path site also pins that the path never reaches the report, and that a failed
 * status line write is not remembered as written.
 *
 * Modules are re-imported per test (`vi.resetModules`) because each reporter is
 * module-private and latches a key once per run.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import Database from 'better-sqlite3';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { reportedText as sharedReportedText } from './helpers/reported-failures';

const reportHandledError = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError }));

/** What `getProjectDb` does: hand out the test database, or throw a defect. */
const databaseControl = vi.hoisted(() => ({
  mode: 'ok' as 'ok' | 'throw',
  database: null as unknown,
}));
vi.mock('../../src/main/db/database', () => ({
  getProjectDb: () => {
    if (databaseControl.mode === 'throw') throw new TypeError('database handle is undefined');
    return databaseControl.database;
  },
  getOpenProjectDb: () => {
    if (databaseControl.mode === 'throw') throw new TypeError('database handle is undefined');
    return databaseControl.database;
  },
}));

const pauseControl = vi.hoisted(() => ({ error: new TypeError('pause defect') }));
vi.mock('../../src/main/ipc/handlers/session-pause', () => ({
  pauseTaskSession: vi.fn(async () => { throw pauseControl.error; }),
}));

const capturedSessionEventHandlers = new Map<string, (...handlerArguments: unknown[]) => unknown>();
vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), on: vi.fn() },
  MessageChannelMain: class {},
  webContents: { fromId: vi.fn() },
}));

const artifactControl = vi.hoisted(() => ({ linkArtifacts: vi.fn() }));
vi.mock('../../src/main/artifacts/artifact-linking', () => ({
  linkArtifacts: artifactControl.linkArtifacts,
}));

beforeEach(() => {
  vi.resetModules();
  reportHandledError.mockReset();
  artifactControl.linkArtifacts.mockReset();
  capturedSessionEventHandlers.clear();
  databaseControl.mode = 'ok';
  databaseControl.database = null;
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

/** The tags of the one report that was sent. */
function onlyReportTags(): Record<string, string> {
  expect(reportHandledError).toHaveBeenCalledTimes(1);
  return reportHandledError.mock.calls[0][1] as Record<string, string>;
}

describe('held messages', () => {
  const PROJECT_ID = 'project-held';
  const TASK_ID = 'task-held';

  async function seedHeldMessage(): Promise<void> {
    const database = new Database(':memory:');
    database.pragma('foreign_keys = ON');
    runProjectMigrations(database);
    const lane = database.prepare('SELECT id FROM swimlanes WHERE name = ?').get('Executing') as { id: string };
    const now = new Date().toISOString();
    database.prepare(`
      INSERT INTO tasks (id, display_id, title, swimlane_id, position, created_at, updated_at, archived_at)
      VALUES (?, 1, 'A task', ?, 0, ?, ?, NULL)
    `).run(TASK_ID, lane.id, now, now);
    const { SentSessionMessageRepository } = await import('../../src/main/db/repositories/sent-session-message-repository');
    new SentSessionMessageRepository(database).insertHeld({
      taskId: TASK_ID,
      message: 'Lower the cap.',
      caller_session_id: null,
      caller_task_id: null,
      caller_project_id: null,
    });
    databaseControl.database = database;
  }

  it('reports a read that fails, under source held_messages and stage read, and delivers nothing', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    databaseControl.mode = 'throw';
    const { claimHeldMessages } = await import('../../src/main/held-messages/held-messages');

    expect(claimHeldMessages({} as never, PROJECT_ID, TASK_ID)).toBeNull();

    expect(onlyReportTags()).toMatchObject({ source: 'held_messages', stage: 'read', error_name: 'TypeError' });
  });

  it('reports a write that fails when a claim settles, under stage write', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'log').mockImplementation(() => {});
    await seedHeldMessage();
    const { claimHeldMessages } = await import('../../src/main/held-messages/held-messages');
    const claim = claimHeldMessages({} as never, PROJECT_ID, TASK_ID);
    expect(claim).not.toBeNull();
    expect(reportHandledError).not.toHaveBeenCalled();

    databaseControl.mode = 'throw';
    claim?.commit('session-next');

    expect(onlyReportTags()).toMatchObject({ source: 'held_messages', stage: 'write' });
  });
});

describe('idle pause', () => {
  function makeSessionHandlersContext() {
    return {
      currentProjectId: 'proj-1',
      currentProjectPath: '/mock/project',
      mainWindow: { isDestroyed: vi.fn(() => false), webContents: { send: vi.fn() } },
      sessionManager: new Proxy({
        getSession: vi.fn(() => ({ id: 'sess-idle', taskId: 'task-idle', status: 'running' })),
        getSessionProjectId: vi.fn(() => 'proj-1'),
        getActivityCache: vi.fn(() => ({ 'sess-idle': 'idle' })),
        getPendingDraft: vi.fn(() => null),
        getOpenWork: vi.fn(() => ({ backgroundShells: [], toolCalls: [] })),
        isTaskOpen: vi.fn(() => false),
        on: vi.fn((event: string, handler: (...handlerArguments: unknown[]) => unknown) => {
          capturedSessionEventHandlers.set(event, handler);
        }),
        off: vi.fn(),
      }, {
        // Anything registration reads that this test does not care about.
        get(target, property) {
          if (property in target) return (target as Record<string | symbol, unknown>)[property];
          return vi.fn(() => ({}));
        },
      }),
      configManager: { getEffectiveConfig: vi.fn(() => ({ git: { defaultBaseBranch: 'main' } })) },
      boardConfigManager: { getDefaultBaseBranch: vi.fn(() => null) },
      terminalSubmitScheduler: { scheduleKeystrokes: vi.fn(), cancel: vi.fn() },
      projectRepo: { getById: vi.fn(() => ({ default_agent: 'claude', path: '/mock/project' })) },
    };
  }

  it('reports a pause that rejects, under source session_handlers and stage idle_pause', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const { registerSessionHandlers } = await import('../../src/main/ipc/handlers/sessions');
    registerSessionHandlers(makeSessionHandlersContext() as never);
    const idleTimeoutHandler = capturedSessionEventHandlers.get('idle-timeout');
    if (!idleTimeoutHandler) throw new Error('idle-timeout handler was not registered');

    idleTimeoutHandler('sess-idle', 'task-idle', 5);

    await vi.waitFor(() => expect(reportHandledError).toHaveBeenCalledTimes(1));
    expect(onlyReportTags()).toMatchObject({ source: 'session_handlers', stage: 'idle_pause', error_name: 'TypeError' });
    // The session handlers pull in most of main, and this is the first import of them in the
    // file. On a loaded machine that import alone passed the default 5 s once.
  }, 30_000);
});

describe('metrics snapshot timer', () => {
  it('reports a project batch that throws, under source metrics_snapshot and stage batch', async () => {
    vi.useFakeTimers();
    databaseControl.mode = 'throw';
    const { startMetricsSnapshotTimer, stopMetricsSnapshotTimer } = await import('../../src/main/ipc/handlers/metrics-snapshot-timer');
    const sessionManager = {
      listSessions: vi.fn(() => [{ id: 'session-1', taskId: 'task-1', projectId: 'project-1', status: 'running' }]),
    };

    startMetricsSnapshotTimer(sessionManager as never);
    vi.advanceTimersByTime(45_000);
    stopMetricsSnapshotTimer();

    expect(onlyReportTags()).toMatchObject({ source: 'metrics_snapshot', stage: 'batch', error_name: 'TypeError' });
    // A defect fails every tick, so it is no background blip: it stays an error.
    expect(reportHandledError.mock.calls[0][4]).toBe('error');
  });

  /** One snapshot tick whose project batch throws `error` as it takes the write lock. */
  async function runBatchThatThrows(error: Error): Promise<void> {
    vi.useFakeTimers();
    const throwingImmediate = () => { throw error; };
    databaseControl.database = { transaction: () => Object.assign(throwingImmediate, { immediate: throwingImmediate }) };
    const { startMetricsSnapshotTimer, stopMetricsSnapshotTimer } = await import('../../src/main/ipc/handlers/metrics-snapshot-timer');
    const sessionManager = {
      listSessions: vi.fn(() => [{ id: 'session-1', taskId: 'task-1', projectId: 'project-1', status: 'running' }]),
    };

    startMetricsSnapshotTimer(sessionManager as never);
    vi.advanceTimersByTime(45_000);
    stopMetricsSnapshotTimer();
  }

  // Sentry DESKTOP-5V on 0.73.1: the snapshot's BEGIN IMMEDIATE waited out main's busy
  // timeout. Nobody saw it and the next tick writes the same figures, so it is a warning,
  // and its own issue rather than the shared SQLITE_BUSY error one.
  it('reports a batch that found the database busy at warning, in its own issue', async () => {
    await runBatchThatThrows(new Database.SqliteError('database is locked', 'SQLITE_BUSY'));

    expect(onlyReportTags()).toMatchObject({ source: 'metrics_snapshot', stage: 'batch', error_name: 'SqliteError', errno: 'SQLITE_BUSY' });
    const [, , , fingerprint, level] = reportHandledError.mock.calls[0];
    expect(fingerprint).toEqual(['handled-env', 'SqliteError', 'SQLITE_BUSY', 'warning']);
    expect(level).toBe('warning');
  });

  // A wrong statement is ours to fix, though it carries a SQLite code as the lock above does.
  it('reports a batch whose statement is wrong as an error', async () => {
    await runBatchThatThrows(new Database.SqliteError('no such column: cost', 'SQLITE_ERROR'));

    expect(onlyReportTags()).toMatchObject({ stage: 'batch', errno: 'SQLITE_ERROR' });
    expect(reportHandledError.mock.calls[0][4]).toBe('error');
  });
});

describe('diff watch', () => {
  // Sentry DESKTOP-58: a Changes panel watch that failed after arming. Node
  // builds that error with the watched path in its message and `path`.
  it('reports a failed watch under source diff_watch_lost, grouped as an environment failure, with no path', async () => {
    const fs = (await import('node:fs')).default;
    const os = await import('node:os');
    const path = await import('node:path');
    const watchedDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'diff-watch-report-'));
    vi.doMock('../../src/main/git/git-client', () => ({
      gitAt: () => ({ raw: () => Promise.reject(new Error('not a git repository')) }),
    }));
    const watchSpy = vi.spyOn(fs, 'watch');
    vi.useFakeTimers();
    const { DiffWatcher, REARM_DELAYS_MS } = await import('../../src/main/git/diff-watcher');
    const diffWatcher = new DiffWatcher();
    try {
      diffWatcher.subscribe(watchedDirectory, vi.fn());
      const treeWatcher = watchSpy.mock.results[0].value as EventEmitter;
      const watchError = Object.assign(new Error(`UNKNOWN: unknown error, watch '${watchedDirectory}'`), {
        code: 'UNKNOWN',
        errno: -4094,
        syscall: 'watch',
        path: watchedDirectory,
      });

      treeWatcher.emit('error', watchError);
      vi.advanceTimersByTime(REARM_DELAYS_MS[0]);

      expect(onlyReportTags()).toMatchObject({
        source: 'diff_watch_lost',
        watch: 'tree',
        rearm: 'held',
        errno: 'UNKNOWN',
        syscall: 'watch',
        error_name: 'Error',
      });
      const [reportedError, tags, contexts, fingerprint] = reportHandledError.mock.calls[0] as [Error, unknown, unknown, unknown];
      expect(reportedError.message).toBe('Handled diff_watch_lost failure: Error');
      expect(fingerprint).toEqual(['handled-env', 'Error', 'UNKNOWN']);
      const reportedText = JSON.stringify({ message: reportedError.message, tags, contexts, fingerprint });
      expect(reportedText).not.toContain(path.basename(watchedDirectory));
    } finally {
      diffWatcher.closeAll();
      vi.doUnmock('../../src/main/git/git-client');
      fs.rmSync(watchedDirectory, { recursive: true, force: true });
    }
  });
});

describe('artifact detection', () => {
  it('reports a link write that throws, under source artifact_detection and stage detect', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    artifactControl.linkArtifacts.mockImplementation(() => { throw new TypeError('link defect'); });
    const { registerArtifactDetection } = await import('../../src/main/artifacts/artifact-detection');
    const sessionManager = new EventEmitter();
    registerArtifactDetection({ sessionManager } as never, new EventEmitter() as never);

    expect(() => sessionManager.emit('artifact-links', 'session-1', {
      urls: ['https://www.figma.com/design/AbC123xyz/My-File'],
      title: null,
      source: 'agent',
    })).not.toThrow();

    expect(onlyReportTags()).toMatchObject({ source: 'artifact_detection', stage: 'detect', error_name: 'TypeError' });
  });
});

describe('session transcript path', () => {
  const PROJECT_ID = 'project-path';
  const TASK_ID = 'task-path';
  const SESSION_ID = 'session-path';
  const TRANSCRIPT_PATH = '/home/dev/.claude/projects/-home-dev-secret-app/conversation.jsonl';
  const context = {
    sessionManager: {
      getSession: () => ({ id: SESSION_ID, transient: false }),
      getSessionProjectId: () => PROJECT_ID,
    },
  };

  /** A project database holding one session row with no transcript path. */
  function seedSessionRow(): Database.Database {
    const database = new Database(':memory:');
    database.pragma('foreign_keys = ON');
    runProjectMigrations(database);
    const lane = database.prepare('SELECT id FROM swimlanes WHERE name = ?').get('Executing') as { id: string };
    const now = new Date().toISOString();
    database.prepare(`
      INSERT INTO tasks (id, display_id, title, swimlane_id, position, created_at, updated_at, archived_at)
      VALUES (?, 1, 'A task', ?, 0, ?, ?, NULL)
    `).run(TASK_ID, lane.id, now, now);
    database.prepare(`
      INSERT INTO sessions (id, task_id, session_type, command, cwd, status, started_at)
      VALUES (?, ?, 'claude_agent', 'claude', '/mock/project', 'running', ?)
    `).run(SESSION_ID, TASK_ID, now);
    databaseControl.database = database;
    return database;
  }

  function storedPath(database: Database.Database): string | null {
    return (database.prepare('SELECT transcript_path FROM sessions WHERE id = ?').get(SESSION_ID) as { transcript_path: string | null }).transcript_path;
  }

  /** Everything one report carried, as text, so a leaked path cannot hide in any field. */
  const reportedText = (): string => sharedReportedText(reportHandledError);

  it('reports a status line write that fails, under source session_transcript_path and stage status_line, with no path in it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    databaseControl.mode = 'throw';
    const { persistTranscriptPath } = await import('../../src/main/ipc/handlers/session-transcript-path');

    persistTranscriptPath(context as never, SESSION_ID, { transcriptPath: TRANSCRIPT_PATH });

    expect(onlyReportTags()).toMatchObject({ source: 'session_transcript_path', stage: 'status_line', error_name: 'TypeError' });
    expect(reportedText()).not.toContain('secret-app');
    expect(reportedText()).not.toContain(TRANSCRIPT_PATH);
  });

  it('reports a SessionStart hook write that fails under stage session_start_hook, with no path in it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    databaseControl.mode = 'throw';
    const { persistHookTranscriptPath } = await import('../../src/main/ipc/handlers/session-transcript-path');

    persistHookTranscriptPath(context as never, SESSION_ID, TRANSCRIPT_PATH);

    expect(onlyReportTags()).toMatchObject({ source: 'session_transcript_path', stage: 'session_start_hook', error_name: 'TypeError' });
    expect(reportedText()).not.toContain('secret-app');
    expect(reportedText()).not.toContain(TRANSCRIPT_PATH);
  });

  it('does not remember a status line write that threw, so the same path is written on the next tick', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const database = seedSessionRow();
    const { persistTranscriptPath } = await import('../../src/main/ipc/handlers/session-transcript-path');
    databaseControl.mode = 'throw';
    persistTranscriptPath(context as never, SESSION_ID, { transcriptPath: TRANSCRIPT_PATH });
    expect(storedPath(database)).toBeNull();

    databaseControl.mode = 'ok';
    persistTranscriptPath(context as never, SESSION_ID, { transcriptPath: TRANSCRIPT_PATH });

    expect(storedPath(database)).toBe(TRANSCRIPT_PATH);
  });
});

describe('account continuation', () => {
  it('reports a continuation that throws, under source accounts and stage continuation', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { AccountContinuation } = await import('../../src/main/accounts/account-continuation');
    const session = { sessionId: 'session-1', taskId: 'task-1', projectId: 'project-1', agent: 'test-agent', accountId: 'one' };
    const accounts = ['one', 'two'].map((id, index) => ({ id, agent: 'test-agent', position: index + 1 }));
    const continuation = new AccountContinuation({
      readConfig: () => ({ orderMode: 'manual', autoSwitchAtLimit: true }),
      findTaskSession: () => session,
      canContinue: () => true,
      openingPrompt: () => null,
      isUsageLimitFailure: () => true,
      ordered: () => accounts as never,
      readUsageNow: async () => { throw new TypeError('usage read defect'); },
      continueOn: async () => true,
      notifySwitched: vi.fn(),
      notifyAllFull: vi.fn(),
    });

    expect(await continuation.onTurnFailure('session-1', 'rate_limit')).toBe('ignored');

    expect(onlyReportTags()).toMatchObject({ source: 'accounts', stage: 'continuation', error_name: 'TypeError' });
  });

  it.each(['onSessionStarted', 'onTurnFailure'] as const)('reports a session lookup that throws in %s instead of rejecting', async (entryPoint) => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { AccountContinuation } = await import('../../src/main/accounts/account-continuation');
    const continuation = new AccountContinuation({
      readConfig: () => ({ orderMode: 'manual', autoSwitchAtLimit: true }),
      findTaskSession: () => { throw new TypeError('session lookup defect'); },
      canContinue: () => true,
      openingPrompt: () => null,
      isUsageLimitFailure: () => true,
      ordered: () => [],
      readUsageNow: async () => {},
      continueOn: async () => true,
      notifySwitched: vi.fn(),
      notifyAllFull: vi.fn(),
    });

    const outcome = entryPoint === 'onSessionStarted'
      ? await continuation.onSessionStarted('session-1')
      : await continuation.onTurnFailure('session-1', 'rate_limit');

    expect(outcome).toBe('ignored');
    expect(onlyReportTags()).toMatchObject({ source: 'accounts', stage: 'continuation', error_name: 'TypeError' });
  });
});
