/**
 * The retrieval worker entry's database context after `project.close`.
 *
 * Main closes a project in the worker to delete or prune it, then unlinks the
 * database files. A request still queued for that project (a checkpoint tick,
 * an embed drain step) used to reopen its database in the gap, and Windows then
 * refused the unlink and left the file behind. The worker now remembers each
 * project it was told to close, and `getDb` throws for it instead of reopening.
 *
 * The context is module-private in `retrieval-worker.ts`, so this drives the
 * entry the way main does: it stands in for `process.parentPort`, imports the
 * module so it registers its message listener, and sends real request messages.
 * `db/database` is mocked, so what is observed is which project ids the worker
 * asks it to open. Most ids get a fake database; the cases of a job closed
 * under it get a real in-memory one, which the mocked close shuts.
 *
 * Tier: Unit.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import type DatabaseType from 'better-sqlite3';
import type { FromWorkerMessage, ReplyMessage } from '../../src/main/retrieval/worker/protocol';
import { indexHandlers, type IndexSweepResult, type IndexSweepSteps } from '../../src/main/retrieval/worker/index-methods';
import { retrievalHandlers, type WorkerContext } from '../../src/main/retrieval/worker/methods';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { openTestDatabase } from './helpers/test-database';

const { getProjectDbMock, closeProjectDbMock, projectDbPathMock } = vi.hoisted(() => ({
  getProjectDbMock: vi.fn(),
  closeProjectDbMock: vi.fn(),
  projectDbPathMock: vi.fn(),
}));

vi.mock('../../src/main/db/database', () => ({
  configureProjectDbAccess: vi.fn(),
  closeProjectDb: closeProjectDbMock,
  getProjectDb: getProjectDbMock,
  projectDbPath: projectDbPathMock,
  setProjectDbInitializer: vi.fn(),
  setWalAutoCheckpoint: vi.fn(),
}));

type PortListener = (event: { data: unknown }) => void;

/** What a PASSIVE checkpoint of a healthy database reports. */
const CHECKPOINT_ROW = { busy: 0, log: 3, checkpointed: 3 };
const fakeDatabase = { pragma: vi.fn(() => [CHECKPOINT_ROW]) };

/**
 * Real databases, by project id, for the cases that need a handle a close can
 * shut: the mocked `closeProjectDb` closes them, so a statement a job runs on
 * one after the close throws better-sqlite3's own TypeError. Every other id
 * gets `fakeDatabase`.
 */
const realDatabases = new Map<string, DatabaseType.Database>();
let messageListener: PortListener | null = null;
let nextRequestId = 1;
const pendingReplies = new Map<number, (reply: ReplyMessage) => void>();
/** What the worker's console relayed to main (its `warn` and `log` lines), in order. */
const workerLogs: string[] = [];

// The worker entry replaces these four at import to relay them to main.
const originalConsole = { log: console.log, info: console.info, warn: console.warn, error: console.error };

beforeAll(async () => {
  getProjectDbMock.mockImplementation((projectId: string) => realDatabases.get(projectId) ?? fakeDatabase);
  closeProjectDbMock.mockImplementation((projectId: string) => {
    const database = realDatabases.get(projectId);
    if (database?.open) database.close();
  });
  Object.defineProperty(process, 'parentPort', {
    configurable: true,
    value: {
      on: (eventName: string, listener: PortListener) => {
        if (eventName === 'message') messageListener = listener;
      },
      postMessage: (message: FromWorkerMessage) => {
        if (message.type === 'reply') pendingReplies.get(message.id)?.(message);
        if (message.type === 'log') workerLogs.push(message.text);
      },
    },
  });
  await import('../../src/main/retrieval/worker/retrieval-worker');
});

afterAll(() => {
  Object.assign(console, originalConsole);
  Reflect.deleteProperty(process, 'parentPort');
});

/** Send one request the way main's client does, and resolve with the reply. */
function callWorker(method: string, params: unknown): Promise<ReplyMessage> {
  if (!messageListener) throw new Error('the worker entry did not register a message listener');
  const id = nextRequestId++;
  const reply = new Promise<ReplyMessage>((resolve) => pendingReplies.set(id, resolve));
  messageListener({ data: { type: 'request', id, method, params } });
  return reply;
}

describe('retrieval worker: a project closed for deletion', () => {
  // Red-green: make `context.getDb` call `getProjectDb` unconditionally (the
  // code before the fix) and the checkpoint after the close finds a database
  // for the closed project, so its entry is a result object and not null, and
  // `getProjectDb` is asked for it again. Both assertions in the first test go
  // red. In the second test the request still fails (the fake database has no
  // `prepare`), but with a TypeError instead of the closed-for-deletion message,
  // and `getProjectDb` is called, so the message match and the not-called check
  // go red. The `ok` check alone would not.

  it('reports no checkpoint for a project after it was closed, and never asks to reopen it', async () => {
    const before = await callWorker('db.checkpoint', { projectIds: ['project-open'] });
    // Control: a project not yet closed checkpoints through the same path.
    expect(before).toEqual({
      type: 'reply',
      id: expect.any(Number),
      ok: true,
      result: [{ projectId: 'project-open', walFrames: 3, checkpointed: 3, busy: false }],
    });

    const closed = await callWorker('project.close', { projectId: 'project-open' });
    expect(closed.ok).toBe(true);
    expect(closeProjectDbMock).toHaveBeenCalledWith('project-open');

    getProjectDbMock.mockClear();
    const after = await callWorker('db.checkpoint', { projectIds: ['project-open', 'project-other'] });

    expect(after.ok).toBe(true);
    // The closed project is skipped (null), the other one is still served.
    expect(after.ok && after.result).toEqual([
      null,
      { projectId: 'project-other', walFrames: 3, checkpointed: 3, busy: false },
    ]);
    expect(getProjectDbMock.mock.calls).toEqual([['project-other']]);
  });

  it('fails any other request for a closed project with a closed-for-deletion error', async () => {
    await callWorker('project.close', { projectId: 'project-deleted' });
    getProjectDbMock.mockClear();

    const reply = await callWorker('usage.read', { projectId: 'project-deleted', read: 'getEarliestTurnMs', args: [] });

    expect(reply.ok).toBe(false);
    expect(!reply.ok && reply.error).toMatch(/project-deleted was closed for deletion/);
    expect(getProjectDbMock).not.toHaveBeenCalled();
  });

  it('leaves a project that was never closed openable', async () => {
    const reply = await callWorker('db.checkpoint', { projectIds: ['project-never-closed'] });

    expect(reply.ok && reply.result).toEqual([
      { projectId: 'project-never-closed', walFrames: 3, checkpointed: 3, busy: false },
    ]);
    expect(getProjectDbMock).toHaveBeenCalledWith('project-never-closed');
  });
});

describe('retrieval worker: a record sweep queued behind a project close', () => {
  // Red-green: `index.sweep` and `index.session` hand each record sweep
  // `{ getDb: context.getDb }`. Drop that argument from one sweep (the code
  // before the fix) and that sweep falls back to its module default, which is
  // `getProjectDb` itself: it reopens the closed project's database, so
  // `getProjectDb` is called with the closed id and the worker's log carries no
  // closed-for-deletion line. Both assertions below go red for that sweep alone,
  // which is why each sweep has its own case. Every project id is fresh because
  // the worker remembers each id it was told to close.
  //
  // Through the real entry a sweep queued after the close now skips every step
  // (its `shouldContinue` reads the close), so the per-sweep cases run the
  // handler directly, on a context whose `getDb` refuses the project the way
  // the entry's does and that has no `isClosed`: the step runs, and only its
  // own `getDb` argument keeps it off the module default.
  const refusingContext: WorkerContext = {
    getDb: (projectId) => {
      throw new Error(`Project ${projectId} was closed for deletion`);
    },
    closeDb: () => undefined,
    vecLoadError: () => null,
    emit: () => undefined,
  };
  const noneIndexed = { indexed: 0, removed: 0 };
  const sweeps: Array<{ step: string; steps: IndexSweepSteps; slot: keyof IndexSweepResult; result: unknown }> = [
    { step: 'tasks', steps: { tasks: true }, slot: 'tasks', result: noneIndexed },
    { step: 'changes', steps: { changes: { projectPath: null } }, slot: 'changes', result: { indexed: 0 } },
    {
      step: 'commits',
      steps: { commits: { projectPath: '/mock/repo', baseBranch: 'main', allowFullRead: true } },
      slot: 'commits',
      result: { ...noneIndexed, relinked: 0, deferred: false },
    },
    {
      step: 'code',
      steps: { code: { plan: 'index', projectPath: '/mock/repo', baseBranch: 'main', allowFullRead: true } },
      slot: 'code',
      result: { ...noneIndexed, deferred: false },
    },
  ];
  const allSweepSteps: IndexSweepSteps = Object.assign({}, ...sweeps.map((sweep) => sweep.steps));

  it('index.sweep commandTerminals: never reopens the closed database', async () => {
    const projectId = 'project-closed-before-command-terminal-sweep';
    await callWorker('project.close', { projectId });
    getProjectDbMock.mockClear();

    const reply = await callWorker('index.sweep', { projectId, remoteTargets: [], commandTerminals: true });

    expect(reply.ok).toBe(true);
    expect(getProjectDbMock).not.toHaveBeenCalled();
  });

  it('index.sweep through the entry: a sweep queued after the close runs no step and opens nothing', async () => {
    const projectId = 'project-closed-before-a-full-sweep';
    await callWorker('project.close', { projectId });
    getProjectDbMock.mockClear();

    const reply = await callWorker('index.sweep', { projectId, remoteTargets: [], ...allSweepSteps });

    expect(reply).toEqual({
      type: 'reply',
      id: expect.any(Number),
      ok: true,
      result: { purged: 0, tasks: null, changes: null, commits: null, code: null },
    });
    expect(getProjectDbMock).not.toHaveBeenCalled();
  });

  it.each(sweeps)('index.sweep $step: reports nothing indexed and never reopens the closed database', async ({ step, steps, slot, result }) => {
    const projectId = `project-closed-before-${step}-sweep`;
    getProjectDbMock.mockClear();
    workerLogs.length = 0;

    const swept = await indexHandlers['index.sweep']({ projectId, remoteTargets: [], ...steps }, refusingContext);

    // The step ran (its slot is a result, not null) and found nothing to index.
    expect(swept[slot]).toEqual(result);
    expect(getProjectDbMock).not.toHaveBeenCalled();
    // And it stopped at the context's guard, not at some other failure.
    expect(workerLogs.some((line) => line.includes(`Project ${projectId} was closed for deletion`))).toBe(true);
  });

  it('index.session: the change sweep after the close does not reopen the closed database either', async () => {
    const projectId = 'project-closed-before-session-index';
    await callWorker('project.close', { projectId });
    getProjectDbMock.mockClear();
    workerLogs.length = 0;

    const reply = await callWorker('index.session', {
      projectId,
      sessionId: 'session-1',
      subagents: false,
      changes: { projectPath: null },
      remoteTargets: [],
    });

    expect(reply.ok).toBe(true);
    // The conversation read already refused (outcome 'error'); the change sweep after it must too.
    expect(reply.ok && reply.result).toEqual({ outcome: 'error', changesIndexed: 0 });
    expect(getProjectDbMock).not.toHaveBeenCalled();
    expect(workerLogs.some((line) => line.includes(`Project ${projectId} was closed for deletion`))).toBe(true);
  });

  it('still opens the database of a project that was never closed, through the same sweeps', async () => {
    // Control for the not-called assertions above: they would hold vacuously if
    // a sweep never asked for a database at all.
    getProjectDbMock.mockClear();

    const reply = await callWorker('index.sweep', {
      projectId: 'project-swept-open',
      remoteTargets: [],
      tasks: true,
      changes: { projectPath: null },
    });

    expect(reply.ok).toBe(true);
    expect(getProjectDbMock).toHaveBeenCalledWith('project-swept-open');
    expect(getProjectDbMock.mock.calls.every(([requestedId]) => requestedId === 'project-swept-open')).toBe(true);
  });
});

describe('retrieval worker: a job that holds its handle when the project is closed under it', () => {
  // Sentry DESKTOP-61. A project deleted a second after it opened: the storage
  // upkeep's `index.buildWhenQuiet` was asleep in its quiet gate holding the
  // database, `project.close` shut the connection, and the gate's next read on
  // the old handle threw better-sqlite3's TypeError, reported as a defect.
  //
  // Each case sends the job and `project.close` in the same tick. A handler runs
  // synchronously up to its first await, so the close lands in that gap, as it
  // did in the event. The databases are real, so a statement run on a closed one
  // throws the real TypeError.
  //
  // Red-green (each by reverting one line, restored after). The reply turns
  // `ok: false`, failed by the statement on the closed handle:
  //  - the check after the sleep in `waitForQuietDatabase`, or `runJob`'s close
  //    check: the build case (with the reply backstop reverted too, its error is
  //    the event's own `TypeError: The database connection is not open`).
  //  - `|| !mayGoOn()` after the piece loop in `transcripts.convertLegacy`: the
  //    one-piece case.
  //  - the target check in `mayGoOn`: the misfiled case, with the raw TypeError,
  //    since the backstop keys on the request's own project. That check also
  //    covers the source, so the two-piece case goes red only with `runJob`'s
  //    close check reverted as well.
  //  - `return shouldContinue()` at the end of `writeInSlices`, or `runJob`'s
  //    close check: the task sweep case.

  afterEach(() => {
    vi.useRealTimers();
    for (const database of realDatabases.values()) if (database.open) database.close();
    realDatabases.clear();
  });

  /** A migrated project database with one task and the given sessions, served for `projectId`. */
  function realProject(projectId: string, sessionIds: string[] = []): DatabaseType.Database {
    const database = openTestDatabase();
    runProjectMigrations(database);
    database.exec(`INSERT INTO swimlanes (id, name, position, created_at) VALUES ('lane-1', 'To Do', 0, '2026-09-30T00:00:00.000Z')`);
    database.exec(`INSERT INTO tasks (id, display_id, title, description, swimlane_id, position, created_at, updated_at)
      VALUES ('task-1', 1, 'Fix the login form', '', 'lane-1', 0, '2026-09-30T00:00:00.000Z', '2026-09-30T00:00:00.000Z')`);
    for (const sessionId of sessionIds) {
      database.prepare(`INSERT INTO sessions (id, task_id, session_type, command, cwd, status, started_at)
        VALUES (?, 'task-1', 'claude_agent', 'claude', '/mock', 'exited', '2026-09-30T00:00:00.000Z')`).run(sessionId);
    }
    realDatabases.set(projectId, database);
    return database;
  }

  function insertLegacy(database: DatabaseType.Database, sessionId: string, transcript: string): void {
    database.prepare(`INSERT INTO session_transcripts (session_id, transcript, size_bytes, created_at, updated_at)
      VALUES (?, ?, ?, '2026-09-01T00:00:00.000Z', '2026-09-02T00:00:00.000Z')`).run(sessionId, transcript, transcript.length);
  }

  const legacyCount = (database: DatabaseType.Database): number =>
    (database.prepare('SELECT COUNT(*) AS count FROM session_transcripts').get() as { count: number }).count;

  /** One conversion piece is 64K UTF-16 units, so this is two pieces. */
  const TWO_PIECES = 'A'.repeat(64 * 1024) + 'B'.repeat(10);

  it('index.buildWhenQuiet: stops in its quiet gate and resolves with nothing built', async () => {
    // Only the gate's poll sleep is faked; the close's own path awaits nothing timed.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const projectId = 'project-deleted-during-index-build';
    realProject(projectId);

    const build = callWorker('index.buildWhenQuiet', { projectId, jobId: 'upkeep-1' });
    const close = callWorker('project.close', { projectId });
    expect((await close).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(250);

    expect(await build).toEqual({ type: 'reply', id: expect.any(Number), ok: true, result: { built: [] } });
  });

  it.each([
    { name: 'a one-piece transcript, closed during its only write turn', transcript: 'one piece' },
    { name: 'a two-piece transcript, closed between its pieces', transcript: TWO_PIECES },
  ])('transcripts.convertLegacy: $name resolves with nothing converted', async ({ transcript }) => {
    const projectId = `project-deleted-during-conversion-${transcript.length}`;
    const source = realProject(projectId, ['session-a']);
    insertLegacy(source, 'session-a', transcript);

    const conversion = callWorker('transcripts.convertLegacy', { projectId, otherProjectIds: [], jobId: 'upkeep-2' });
    await callWorker('project.close', { projectId });

    expect(await conversion).toEqual({ type: 'reply', id: expect.any(Number), ok: true, result: { converted: 0, moved: 0, bytes: 0 } });
  });

  it('transcripts.convertLegacy: a misfiled transcript whose own project is deleted mid-move stays in the source', async () => {
    const sourceId = 'project-converting-a-misfiled-transcript';
    const targetId = 'project-deleted-while-receiving-a-transcript';
    const source = realProject(sourceId);
    realProject(targetId, ['session-b']);
    insertLegacy(source, 'session-b', TWO_PIECES);

    const conversion = callWorker('transcripts.convertLegacy', { projectId: sourceId, otherProjectIds: [targetId], jobId: 'upkeep-3' });
    // The target, not the converting project, goes.
    await callWorker('project.close', { projectId: targetId });

    expect(await conversion).toEqual({ type: 'reply', id: expect.any(Number), ok: true, result: { converted: 0, moved: 0, bytes: 0 } });
    // The next open of the source converts it in place.
    expect(legacyCount(source)).toBe(1);
  });

  it('index.sweep tasks: stops after the write turn its last slice ends on', async () => {
    const projectId = 'project-deleted-during-task-sweep';
    realProject(projectId);

    const sweep = callWorker('index.sweep', { projectId, remoteTargets: [], tasks: true, jobId: 'open-1' });
    await callWorker('project.close', { projectId });

    const reply = await sweep;
    expect(reply.ok).toBe(true);
    // The one task's record was written before the close; the removal pass never ran.
    expect(reply.ok && (reply.result as IndexSweepResult).tasks).toEqual({ indexed: 1, removed: 0 });
  });

  it('a request still holding the shut handle replies with the plain closed error, not the TypeError', async () => {
    // The backstop for a statement no job check stops: the entry's reply, not
    // the handler, turns the shut-handle failure into the closed error main
    // skips. A stand-in handler holds the handle across a gate the test opens
    // after the close, so the failure is better-sqlite3's own.
    // Red-green: make `dispatch` reply with `caught` instead of
    // `closedProjectFailure(...)` and the reply carries `The database
    // connection is not open` with `errorName: 'TypeError'`.
    const projectId = 'project-deleted-under-a-held-request';
    realProject(projectId);
    let openGate: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      openGate = resolve;
    });
    const heldRequest = vi.spyOn(retrievalHandlers, 'usage.read').mockImplementation(async ({ projectId: requestedId }, handlerContext) => {
      const database = handlerContext.getDb(requestedId);
      await gate;
      return database.prepare('SELECT 1 AS value').get();
    });
    try {
      const request = callWorker('usage.read', { projectId, read: 'getEarliestTurnMs', args: [] });
      expect((await callWorker('project.close', { projectId })).ok).toBe(true);
      openGate();

      const reply = await request;

      expect(reply.ok).toBe(false);
      expect(!reply.ok && reply.error).toBe(`Project ${projectId} was closed for deletion`);
      // Main reports a failed reply by its error name, and skips a plain Error.
      expect(!reply.ok && reply.errorName).toBe('Error');
    } finally {
      heldRequest.mockRestore();
    }
  });
});

describe('retrieval worker: a database that would not open', () => {
  // Sentry DESKTOP-8K: a failed `index.session` said SQLITE_CANTOPEN and nothing about the file,
  // so a database that was gone and one that was there and would not open looked the same.
  let folder: string;

  beforeAll(() => {
    folder = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-cantopen-'));
    projectDbPathMock.mockImplementation((projectId: string) => path.join(folder, `${projectId}.db`));
    // A directory in the file's place: it is there, and SQLite cannot open it.
    fs.mkdirSync(path.join(folder, 'project-unopenable.db'));
  });

  afterAll(() => {
    fs.rmSync(folder, { recursive: true, force: true });
  });

  it.each([
    { name: 'a missing file', projectId: 'project-without-a-file', dbFileExists: false },
    { name: 'a file that is there', projectId: 'project-unopenable', dbFileExists: true },
  ])('says whether the file was there: $name', async ({ projectId, dbFileExists }) => {
    // The real driver, opened as the worker opens it, so the code is better-sqlite3's own.
    getProjectDbMock.mockImplementationOnce(() =>
      openTestDatabase(path.join(folder, `${projectId}.db`), { databaseOptions: { fileMustExist: true } }));

    const reply = await callWorker('usage.read', { projectId, read: 'getEarliestTurnMs', args: [] });

    // A directory adds a suffix to the code on Windows (`SQLITE_CANTOPEN_ISDIR`), so match its start.
    expect(reply).toMatchObject({ ok: false, errorCode: expect.stringMatching(/^SQLITE_CANTOPEN/), dbFileExists });
  });

  // Only Windows gives the suffixed code for real, and CI is Linux.
  it('says whether the file was there for a suffixed cannot-open code', async () => {
    getProjectDbMock.mockImplementationOnce(() => {
      throw Object.assign(new Error('unable to open database file'), { code: 'SQLITE_CANTOPEN_ISDIR' });
    });

    const reply = await callWorker('usage.read', { projectId: 'project-unopenable', read: 'getEarliestTurnMs', args: [] });

    expect(reply).toMatchObject({ ok: false, errorCode: 'SQLITE_CANTOPEN_ISDIR', dbFileExists: true });
  });

  it('says nothing about the file for any other failure', async () => {
    getProjectDbMock.mockImplementationOnce(() => {
      throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' });
    });

    const reply = await callWorker('usage.read', { projectId: 'project-without-a-file', read: 'getEarliestTurnMs', args: [] });

    expect(reply).toMatchObject({ ok: false, errorCode: 'SQLITE_BUSY' });
    expect(reply).not.toHaveProperty('dbFileExists');
  });
});
