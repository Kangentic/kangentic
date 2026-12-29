import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import path from 'node:path';

/**
 * RetrievalClient lifecycle: the init handshake, calls queued behind `ready`,
 * replies and worker errors, a timed-out call killing a stuck worker, an exit
 * failing every pending call, the respawn event, and a synchronous dispose.
 * 'electron' is mocked with a fork that returns a controllable child, as in
 * line-count-client.test.ts.
 */

const { mockFork, mockSendHandledFailure, mockReportHandledError, firstRunOfVersion } = vi.hoisted(() => ({
  mockFork: vi.fn(),
  mockSendHandledFailure: vi.fn(),
  mockReportHandledError: vi.fn(),
  // What main's usage flags say about this run, read into the sqlite_vec_load report.
  firstRunOfVersion: { value: 'unknown' as 'yes' | 'no' | 'unknown' },
}));

vi.mock('../../src/main/analytics/usage', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/analytics/usage')>()),
  firstRunAfterUpdate: () => firstRunOfVersion.value,
}));

vi.mock('electron', () => ({
  app: { isPackaged: false },
  utilityProcess: { fork: mockFork },
}));

// The relayed-code path calls the client's own import of `sendHandledFailure`,
// which this replaces. The failed-call reporter is built on the real
// `createChokepointReporter`, whose send ends in `reportHandledError`, so that
// one export of the SDK wrapper is the mock those cases read.
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError: mockReportHandledError }));
vi.mock('../../src/main/analytics/handled-report', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/analytics/handled-report')>()),
  sendHandledFailure: mockSendHandledFailure,
}));

import {
  RetrievalClient,
  RetrievalUnavailableError,
  requestRetrievalWorkerAppNapCheck,
  CHECKPOINT_HOLD_MAX_MS,
  INTERACTIVE_TIMEOUT_MS,
  READY_TIMEOUT_MS,
} from '../../src/main/retrieval/retrieval-client';
import { setRunStateSource } from '../../src/main/analytics/run-state-tags';
import { startWatchdogThreadModel } from './helpers/watchdog-thread-model';
import { errorShapeOf, type RetrievalMethod } from '../../src/main/retrieval/worker/protocol';
import { runStateTags, setAppNapActivitySource } from '../../src/main/analytics/run-state-tags';
import { longestRetrievalWriteHoldWithin, resetRetrievalWriteHolds, SQLITE_BUSY_LOOKBACK_MS } from '../../src/main/diagnostics/sqlite-busy-holders';
import { vecLoadCause } from '../../src/main/retrieval/vec-load-cause';
import { UtilityRestartPolicy } from '../../src/main/utility-process/restart-policy';
import { MAIN_TIMER_LATE_MS } from '../../src/main/utility-process/late-timer';
import {
  HEARTBEAT_INTERVAL_MS,
  WATCHDOG_CHECK_INTERVAL_MS,
  WATCHDOG_HELD_CHECKS,
} from '../../src/main/utility-process/event-loop-watchdog';

interface FakeChild extends EventEmitter {
  postMessage: ReturnType<typeof vi.fn>;
  kill: ReturnType<typeof vi.fn>;
  /** The worker's stderr pipe, which `captureWorkerStderr` drains into the client's tail. */
  stderr: EventEmitter;
}

const forkedChildren: FakeChild[] = [];

function lastChild(): FakeChild {
  return forkedChildren[forkedChildren.length - 1];
}

/** The messages a child was sent, by type. */
function sent(child: FakeChild, type: string): Array<Record<string, unknown>> {
  return child.postMessage.mock.calls.map((call) => call[0] as Record<string, unknown>).filter((message) => message.type === type);
}

async function flush(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
}

/** The turn a fired ready timer gives a queued `ready` (`setImmediate`) before it counts a
 *  crash. The fake clock runs an immediate scheduled during a tick 1 ms later. */
function runReadyTimerTurn(): void {
  vi.advanceTimersByTime(1);
}

/** Enough microtask turns for a chain of awaits to run to its end, with no timer advanced. */
async function settleMicrotasks(): Promise<void> {
  for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
}

describe('RetrievalClient', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    forkedChildren.length = 0;
    mockFork.mockImplementation(() => {
      const child = new EventEmitter() as FakeChild;
      child.postMessage = vi.fn();
      child.kill = vi.fn();
      child.stderr = new EventEmitter();
      forkedChildren.push(child);
      return child;
    });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('sends init with the projects directory, and holds a call until the worker is ready', async () => {
    const client = new RetrievalClient();
    const call = client.call('projects.summaries', { projectIds: ['project-1'] });
    const child = lastChild();

    expect(sent(child, 'init')).toEqual([expect.objectContaining({ projectsDir: expect.any(String) })]);
    await flush();
    expect(sent(child, 'request')).toEqual([]);

    child.emit('message', { type: 'ready' });
    await flush();
    const [request] = sent(child, 'request');
    expect(request).toMatchObject({ method: 'projects.summaries', params: { projectIds: ['project-1'] } });

    const rows = [{ projectId: 'project-1', conversations: 3, taskRecords: 1, lastIndexedAt: null }];
    child.emit('message', { type: 'reply', id: request.id, ok: true, result: rows });
    await expect(call).resolves.toEqual(rows);
    client.dispose();
  });

  // The checkpoint thread is its own bundle beside the worker; without the path in init the worker
  // cannot start it and every checkpoint falls back to the event loop (Sentry DESKTOP-4P).
  it('sends init with the path of the checkpoint thread bundle', () => {
    const client = new RetrievalClient();
    void client.call('projects.summaries', { projectIds: [] }).catch(() => undefined);

    const [init] = sent(lastChild(), 'init');
    expect(typeof init.checkpointThreadPath).toBe('string');
    expect(path.basename(init.checkpointThreadPath as string)).toBe('retrieval-checkpoint-thread.js');
    client.dispose();
  });

  it('rejects with the worker\'s own error when its handler threw', async () => {
    const client = new RetrievalClient();
    const call = client.call('projects.summaries', { projectIds: [] });
    const child = lastChild();
    child.emit('message', { type: 'ready' });
    await flush();
    const [request] = sent(child, 'request');
    child.emit('message', { type: 'reply', id: request.id, ok: false, error: 'no such table: memory_chunks' });
    await expect(call).rejects.toThrow('no such table: memory_chunks');
    client.dispose();
  });

  it('restores the worker error\'s name and code on a failed reply', async () => {
    const client = new RetrievalClient();
    const call = client.call('projects.summaries', { projectIds: [] });
    const child = lastChild();
    child.emit('message', { type: 'ready' });
    await flush();
    const [request] = sent(child, 'request');
    child.emit('message', { type: 'reply', id: request.id, ok: false, error: 'disk I/O error', errorName: 'SqliteError', errorCode: 'SQLITE_IOERR' });
    const rejection = await call.then(() => null, (error: unknown) => error);
    expect(rejection).toBeInstanceOf(Error);
    expect(rejection).toMatchObject({ message: 'disk I/O error', name: 'SqliteError', code: 'SQLITE_IOERR' });
    client.dispose();
  });

  // Every caller of `call()` catches the rejection and degrades, so a defect in
  // a worker handler used to reach nobody. The latch is module-level (once per
  // key per run), so each case uses a method, a name or a code of its own.
  describe('a call the worker answered with a failure', () => {
    async function failCall(method: 'project.close' | 'projects.summaries', reply: Record<string, unknown>): Promise<unknown> {
      const client = new RetrievalClient();
      const call = method === 'project.close'
        ? client.call('project.close', { projectId: 'project-1' })
        : client.call('projects.summaries', { projectIds: [] });
      const child = lastChild();
      child.emit('message', { type: 'ready' });
      await flush();
      const [request] = sent(child, 'request');
      child.emit('message', { type: 'reply', id: request.id, ok: false, ...reply });
      const rejection = await call.then(() => null, (error: unknown) => error);
      client.dispose();
      return rejection;
    }

    it('reports a runtime defect once per method, grouped by method, with nothing the handler wrote', async () => {
      const reply = { error: "Cannot read properties of undefined (reading 'Fix Acme billing')", errorName: 'TypeError' };
      const rejection = await failCall('project.close', reply);
      await failCall('project.close', reply);

      expect(rejection).toMatchObject({ name: 'TypeError' });
      expect(mockReportHandledError).toHaveBeenCalledTimes(1);
      const [sentError, tags, contexts, fingerprint] = mockReportHandledError.mock.calls[0] as [Error, Record<string, string>, unknown, string[]];
      expect(sentError.message).toBe('Handled retrieval_call failure: TypeError');
      expect(tags).toMatchObject({ source: 'retrieval_call', method: 'project.close', error_name: 'TypeError' });
      expect(contexts).toEqual({});
      // Rebuilt in main, every failed reply has the same frames, so it groups by method.
      expect(fingerprint).toEqual(['retrieval-call', 'project.close', 'TypeError', 'none']);
      expect(JSON.stringify([sentError.message, sentError.stack, tags, fingerprint])).not.toContain('Acme');
    });

    it('reports a SQLite failure with its code, as the environment it is', async () => {
      await failCall('projects.summaries', { error: 'database disk image is malformed', errorName: 'SqliteError', errorCode: 'SQLITE_CORRUPT' });

      expect(mockReportHandledError).toHaveBeenCalledTimes(1);
      const [, tags, , fingerprint] = mockReportHandledError.mock.calls[0] as [Error, Record<string, string>, unknown, string[]];
      expect(tags).toMatchObject({ method: 'projects.summaries', error_name: 'SqliteError', errno: 'SQLITE_CORRUPT' });
      expect(fingerprint).toEqual(['retrieval-call', 'projects.summaries', 'SqliteError', 'SQLITE_CORRUPT']);
    });

    it('reports nothing for an error a handler threw on purpose, a file that is gone, or a worker that is down', async () => {
      await failCall('projects.summaries', { error: 'The project is closed.' });
      await failCall('projects.summaries', { error: 'ENOENT: no such file', errorName: 'Error', errorCode: 'ENOENT' });

      const client = new RetrievalClient();
      const call = client.call('projects.summaries', { projectIds: [] });
      const child = lastChild();
      child.emit('message', { type: 'ready' });
      await flush();
      child.emit('exit', 1);
      await expect(call).rejects.toBeInstanceOf(RetrievalUnavailableError);
      client.dispose();

      expect(mockReportHandledError).not.toHaveBeenCalled();
    });

    // Sentry DESKTOP-8K: a background index pass that could not open the database reported as an
    // error nobody saw. Each case imports a fresh client, since the reporter is module-level and
    // stops after 25 keys.
    describe('the level of a failed call', () => {
      async function reportOf(method: RetrievalMethod, reply: Record<string, unknown>): Promise<{ tags: Record<string, string>; fingerprint: string[]; level: unknown }> {
        vi.resetModules();
        const freshClientModule = await import('../../src/main/retrieval/retrieval-client');
        const client = new freshClientModule.RetrievalClient();
        const outcome = client.call(method, { projectId: 'project-1' } as never).then(() => null, (error: unknown) => error);
        const child = lastChild();
        child.emit('message', { type: 'ready' });
        await flush();
        const [request] = sent(child, 'request');
        child.emit('message', { type: 'reply', id: request.id, ok: false, error: 'failed', ...reply });
        await outcome;
        client.dispose();
        expect(mockReportHandledError).toHaveBeenCalledTimes(1);
        const [, tags, , fingerprint, level] = mockReportHandledError.mock.calls[0] as [Error, Record<string, string>, unknown, string[], unknown];
        return { tags, fingerprint, level };
      }

      const cannotOpen = { errorName: 'SqliteError', errorCode: 'SQLITE_CANTOPEN' };

      it.each([
        'index.session', 'index.sweep', 'index.commandTerminalConversation', 'index.offTaskAgentTurns', 'index.buildWhenQuiet',
        'archive.session', 'archive.sweep', 'transcripts.convertLegacy', 'vec.migrateLayout',
        'embed.nextBatch', 'embed.write', 'summary.fingerprint', 'summary.candidates', 'summary.save', 'graph.requestRegionNames',
      ] as const)('sends a SQLite failure of the background %s as a warning in its own issue', async (method) => {
        const { fingerprint, level } = await reportOf(method, cannotOpen);
        expect(level).toBe('warning');
        expect(fingerprint).toEqual(['retrieval-call', method, 'SqliteError', 'SQLITE_CANTOPEN', 'warning']);
      });

      // A lock and a full disk are the machine's too, not only a file that would not open.
      it.each(['SQLITE_BUSY', 'SQLITE_FULL'])('sends a background %s as a warning', async (errorCode) => {
        const { fingerprint, level } = await reportOf('index.session', { errorName: 'SqliteError', errorCode });
        expect(level).toBe('warning');
        expect(fingerprint).toEqual(['retrieval-call', 'index.session', 'SqliteError', errorCode, 'warning']);
      });

      it.each([
        'search.conversations', 'search.commits', 'search.commandTerminalConversations', 'related.rank', 'answer.prepare',
        'graph.snapshot', 'graph.refresh', 'transcript.page', 'transcript.task', 'usage.read', 'task.knowledge', 'summary.forTask',
        'sessions.summaries', 'projects.summaries', 'status.indexAll', 'index.rebuild', 'index.rebuildPlan', 'project.close',
      ] as const)('sends a SQLite failure of %s, which someone waits on, as an error', async (method) => {
        const { fingerprint, level } = await reportOf(method, cannotOpen);
        expect(level).toBe('error');
        expect(fingerprint).toEqual(['retrieval-call', method, 'SqliteError', 'SQLITE_CANTOPEN']);
      });

      // Ours to fix whoever waits: a runtime defect, and SQL that is wrong.
      it.each([
        { errorName: 'TypeError' },
        { errorName: 'SqliteError', errorCode: 'SQLITE_ERROR' },
        { errorName: 'SqliteError', errorCode: 'SQLITE_CONSTRAINT_UNIQUE' },
        { errorName: 'SqliteError', errorCode: 'SQLITE_MISUSE' },
      ])('keeps a code defect of a background method an error: $errorName $errorCode', async (reply) => {
        const { fingerprint, level } = await reportOf('index.session', reply);
        expect(level).toBe('error');
        expect(fingerprint).not.toContain('warning');
      });

      it.each([
        { dbFileExists: true, expected: 'yes' },
        { dbFileExists: false, expected: 'no' },
      ])('says whether the database file was there: $expected', async ({ dbFileExists, expected }) => {
        const { tags, fingerprint } = await reportOf('index.session', { ...cannotOpen, dbFileExists });
        expect(tags.db_file_exists).toBe(expected);
        expect(fingerprint).toEqual(['retrieval-call', 'index.session', 'SqliteError', 'SQLITE_CANTOPEN', 'warning']);
      });

      it.each([
        { label: 'absent', reply: {} },
        { label: 'not a boolean', reply: { dbFileExists: 'C:\\Users\\dev\\project.db' } },
      ])('sends no word about the file when the reply\'s is $label', async ({ reply }) => {
        const { tags } = await reportOf('index.session', { ...cannotOpen, ...reply });
        expect(tags).not.toHaveProperty('db_file_exists');
        expect(JSON.stringify(mockReportHandledError.mock.calls)).not.toContain('Users');
      });
    });
  });

  // The latch is module-level (once per code per run), so each test uses codes of its own.
  describe('a handledError the worker relays', () => {
    it('is reported once per code, with the code as a tag and a fingerprint that prefers errorCode', async () => {
      const client = new RetrievalClient();
      void client.call('projects.summaries', { projectIds: [] }).catch(() => undefined);
      const child = lastChild();

      child.emit('message', { type: 'handledError', code: 'index_failed_a', errorName: 'SqliteError', errorCode: 'SQLITE_FULL' });
      child.emit('message', { type: 'handledError', code: 'index_failed_a', errorName: 'SqliteError', errorCode: 'SQLITE_FULL' });

      expect(mockSendHandledFailure).toHaveBeenCalledTimes(1);
      const [source, error, tags, contexts, fingerprint] = mockSendHandledFailure.mock.calls[0];
      expect(source).toBe('retrieval_worker');
      expect(error).toMatchObject({ name: 'SqliteError', code: 'SQLITE_FULL' });
      expect(tags).toEqual({ code: 'index_failed_a' });
      expect(contexts).toEqual({});
      expect(fingerprint).toEqual(['retrieval-worker', 'index_failed_a', 'SQLITE_FULL']);
      client.dispose();
    });

    it('falls back to the error name, then "none", in the fingerprint, and a new code reports again', async () => {
      const client = new RetrievalClient();
      void client.call('projects.summaries', { projectIds: [] }).catch(() => undefined);
      const child = lastChild();

      child.emit('message', { type: 'handledError', code: 'index_failed_b', errorName: 'RangeError' });
      child.emit('message', { type: 'handledError', code: 'index_failed_c' });

      expect(mockSendHandledFailure).toHaveBeenCalledTimes(2);
      expect(mockSendHandledFailure.mock.calls[0][4]).toEqual(['retrieval-worker', 'index_failed_b', 'RangeError']);
      expect(mockSendHandledFailure.mock.calls[1][4]).toEqual(['retrieval-worker', 'index_failed_c', 'none']);
      expect(mockSendHandledFailure.mock.calls[1][1]).toMatchObject({ name: 'Error' });
      client.dispose();
    });
  });

  // The worker's App Nap opt-out failed: main's `app_nap_activity` tag says so on every event.
  // Red-green: drop the `noteAppNapProcessFailure()` line in `reportRetrievalWorkerFailure` and
  // the first expectation reads `none`; move it after the once-per-code return and the second
  // (the same code, already latched) reads `none`.
  describe('an App Nap failure code the worker relays', () => {
    afterEach(() => {
      setAppNapActivitySource(null);
    });

    it('turns main\'s app_nap_activity tag to failed, and again for a code already reported', () => {
      const client = new RetrievalClient();
      void client.call('projects.summaries', { projectIds: [] }).catch(() => undefined);
      const child = lastChild();

      setAppNapActivitySource(() => 'none');
      expect(runStateTags().app_nap_activity).toBe('none');
      child.emit('message', { type: 'handledError', code: 'app_nap_begin', errorName: 'TypeError' });
      expect(runStateTags().app_nap_activity).toBe('failed');
      expect(mockSendHandledFailure).toHaveBeenCalledTimes(1);

      setAppNapActivitySource(null);
      setAppNapActivitySource(() => 'none');
      expect(runStateTags().app_nap_activity).toBe('none');
      child.emit('message', { type: 'handledError', code: 'app_nap_begin', errorName: 'TypeError' });
      // Deduped: not sent again, but still noted.
      expect(mockSendHandledFailure).toHaveBeenCalledTimes(1);
      expect(runStateTags().app_nap_activity).toBe('failed');
      client.dispose();
    });

    it('leaves the tag alone for a code that is not an App Nap failure', () => {
      const client = new RetrievalClient();
      void client.call('projects.summaries', { projectIds: [] }).catch(() => undefined);
      setAppNapActivitySource(() => 'none');
      lastChild().emit('message', { type: 'handledError', code: 'index_failed_app_nap_control' });
      expect(runStateTags().app_nap_activity).toBe('none');
      client.dispose();
    });
  });

  // The singleton `retrievalClient` is built at import, and forks its worker on first use, so
  // these calls reach the fake child through the same `mockFork`. Run in this order: the
  // last case leaves the singleton with an exited worker.
  describe('requestRetrievalWorkerAppNapCheck', () => {
    /** Starts a check, brings the worker up if this call forked it, and returns the child and its request. */
    let singletonChild: FakeChild | null = null;
    async function startCheck(): Promise<{ child: FakeChild; check: Promise<unknown>; request: Record<string, unknown> }> {
      const check = requestRetrievalWorkerAppNapCheck(5_000).then((value) => ({ value }), (error: unknown) => ({ error }));
      // The singleton forks once; `beforeEach` empties the list of children, so keep the first.
      const firstCall = singletonChild === null;
      const child = singletonChild ?? lastChild();
      singletonChild = child;
      if (firstCall) child.emit('message', { type: 'ready' });
      await flush();
      const requests = sent(child, 'request').filter((request) => request.method === 'appNap.selfCheck');
      return { child, check, request: requests[requests.length - 1] };
    }

    it('returns the worker\'s result', async () => {
      const { child, check, request } = await startCheck();
      expect(request).toMatchObject({ method: 'appNap.selfCheck' });
      child.emit('message', { type: 'reply', id: request.id, ok: true, result: { outcome: 'passed', errorName: null } });
      await expect(check).resolves.toEqual({ value: { outcome: 'passed', errorName: null } });
    });

    it('rethrows a failure that is not the worker being unavailable', async () => {
      const { child, check, request } = await startCheck();
      child.emit('message', { type: 'reply', id: request.id, ok: false, error: 'boom', errorName: 'TypeError' });
      const outcome = await check as { error?: unknown };
      expect(outcome.error).toBeInstanceOf(Error);
      expect(outcome.error).not.toBeInstanceOf(RetrievalUnavailableError);
      expect(outcome.error).toMatchObject({ name: 'TypeError' });
    });

    it('returns null when the worker goes away under the call', async () => {
      const { child, check } = await startCheck();
      child.emit('exit', 1);
      await expect(check).resolves.toEqual({ value: null });
    });
  });

  // Not a made-up code: the one message the worker really sends (retrieval-worker.ts posts
  // `{ type: 'handledError', code: 'sqlite_vec_load', ...errorShapeOf(error) }`), built through the
  // worker's own errorShapeOf. This is the only test that uses the code, so the module latch is clear.
  it('reports the sqlite_vec_load message the worker really sends, grouped by its errno, with the cause as tags', async () => {
    const client = new RetrievalClient();
    void client.call('projects.summaries', { projectIds: [] }).catch(() => undefined);
    const child = lastChild();
    const loadFailure = Object.assign(new Error('The specified module could not be found: C:\\Users\\dev\\vec0.dll'), { name: 'Error', code: 'ERR_DLOPEN_FAILED' });

    child.emit('message', {
      type: 'handledError',
      code: 'sqlite_vec_load',
      ...errorShapeOf(loadFailure),
      loadCause: vecLoadCause(loadFailure.message),
      fileExists: true,
    });

    expect(mockSendHandledFailure).toHaveBeenCalledTimes(1);
    const [source, error, tags, contexts, fingerprint] = mockSendHandledFailure.mock.calls[0];
    expect(source).toBe('retrieval_worker');
    expect(error).toMatchObject({ name: 'Error', code: 'ERR_DLOPEN_FAILED', message: 'The retrieval worker reported sqlite_vec_load' });
    // DESKTOP-4Q: the loader's reason and whether the file was there, as fixed words.
    expect(tags).toEqual({ code: 'sqlite_vec_load', load_cause: 'not_found', vec_file_exists: 'yes', first_run_after_update: 'unknown' });
    expect(contexts).toEqual({});
    expect(fingerprint).toEqual(['retrieval-worker', 'sqlite_vec_load', 'ERR_DLOPEN_FAILED']);
    // The worker's own message never crosses the wire, so none of its path or words reach the report.
    const sentReport = JSON.stringify(mockSendHandledFailure.mock.calls[0]);
    expect(sentReport).not.toContain('Users');
    expect(sentReport).not.toContain('could not be found');
    client.dispose();
  });

  // The latch is module-level, so each case imports a fresh copy of the client (the mocks above
  // are hoisted and survive the reset). Fixed words only: the cause and the file's presence are
  // all that crosses into the report, and neither carries the worker's text.
  describe('the sqlite_vec_load report tags', () => {
    async function reportedTags(extra: Record<string, unknown>): Promise<{ tags: unknown; sentReport: string }> {
      vi.resetModules();
      const freshClientModule = await import('../../src/main/retrieval/retrieval-client');
      const client = new freshClientModule.RetrievalClient();
      void client.call('projects.summaries', { projectIds: [] }).catch(() => undefined);
      lastChild().emit('message', { type: 'handledError', code: 'sqlite_vec_load', errorName: 'Error', errorCode: 'ERR_DLOPEN_FAILED', ...extra });
      client.dispose();
      expect(mockSendHandledFailure).toHaveBeenCalledTimes(1);
      return { tags: mockSendHandledFailure.mock.calls[0][2], sentReport: JSON.stringify(mockSendHandledFailure.mock.calls[0]) };
    }

    afterEach(() => {
      firstRunOfVersion.value = 'unknown';
    });

    it('says vec_file_exists no when the file was missing', async () => {
      const { tags } = await reportedTags({ loadCause: 'not_found', fileExists: false });
      expect(tags).toEqual({ code: 'sqlite_vec_load', load_cause: 'not_found', vec_file_exists: 'no', first_run_after_update: 'unknown' });
    });

    // DESKTOP-4Q on 0.69.0: `vec0.dll` missing with the loader saying not_found. Whether its
    // folder is gone too, and whether an installer just ran, say installer from removal.
    it.each([
      { label: 'a missing folder on the first run of a version', dirExists: false, firstRun: 'yes' as const, expected: { vec_dir_exists: 'no', first_run_after_update: 'yes' } },
      { label: 'a lone missing file on a later run', dirExists: true, firstRun: 'no' as const, expected: { vec_dir_exists: 'yes', first_run_after_update: 'no' } },
    ])('says whether the folder was there and whether this run is the first of its version, for $label', async ({ dirExists, firstRun, expected }) => {
      firstRunOfVersion.value = firstRun;
      const { tags } = await reportedTags({ loadCause: 'not_found', fileExists: false, dirExists });
      expect(tags).toEqual({ code: 'sqlite_vec_load', load_cause: 'not_found', vec_file_exists: 'no', ...expected });
    });

    it('carries only the code and the run when the message has neither a cause nor a file flag', async () => {
      const { tags } = await reportedTags({});
      expect(tags).toEqual({ code: 'sqlite_vec_load', first_run_after_update: 'unknown' });
    });

    // DESKTOP-4Q again: whether the rest of the update was missing too, and whether the file came late.
    it.each([
      { unpackedMissing: '0', fileAppeared: false, expected: { unpacked_missing: '0', vec_file_appeared: 'no' } },
      { unpackedMissing: '1', fileAppeared: true, expected: { unpacked_missing: '1', vec_file_appeared: 'yes' } },
      { unpackedMissing: '2-4', fileAppeared: false, expected: { unpacked_missing: '2-4', vec_file_appeared: 'no' } },
      { unpackedMissing: '>=5', fileAppeared: false, expected: { unpacked_missing: '>=5', vec_file_appeared: 'no' } },
    ])('says $unpackedMissing packages were missing and whether the file appeared', async ({ unpackedMissing, fileAppeared, expected }) => {
      const { tags } = await reportedTags({ loadCause: 'not_found', fileExists: false, dirExists: false, unpackedMissing, fileAppeared });
      expect(tags).toEqual({
        code: 'sqlite_vec_load', load_cause: 'not_found', vec_file_exists: 'no', vec_dir_exists: 'no', first_run_after_update: 'unknown', ...expected,
      });
      expect(mockSendHandledFailure.mock.calls[0][4]).toEqual(['retrieval-worker', 'sqlite_vec_load', 'ERR_DLOPEN_FAILED']);
    });

    // A late file that would not load must not send the same report as one that did.
    it.each([
      { lateLoad: 'loaded' },
      { lateLoad: 'bad_image' },
    ])('says how the late load ended: $lateLoad', async ({ lateLoad }) => {
      const { tags } = await reportedTags({ loadCause: 'not_found', fileExists: false, fileAppeared: true, lateLoad });
      expect(tags).toEqual({
        code: 'sqlite_vec_load', load_cause: 'not_found', vec_file_exists: 'no', vec_file_appeared: 'yes', vec_late_load: lateLoad, first_run_after_update: 'unknown',
      });
    });

    // DESKTOP-4Q on 0.75.0: the file came late and loaded, so search by meaning worked.
    it('sends a late load that worked as a warning in its own issue', async () => {
      await reportedTags({ loadCause: 'not_found', fileExists: false, fileAppeared: true, lateLoad: 'loaded' });
      const [, , , , fingerprint, level] = mockSendHandledFailure.mock.calls[0];
      expect(level).toBe('warning');
      expect(fingerprint).toEqual(['retrieval-worker', 'sqlite_vec_load', 'ERR_DLOPEN_FAILED', 'warning']);
    });

    it.each([
      { label: 'came late and would not load', extra: { fileAppeared: true, lateLoad: 'bad_image' } },
      { label: 'never came', extra: { fileAppeared: false } },
      { label: 'came late with no database open to take it', extra: { fileAppeared: true } },
    ])('sends an extension that $label as an error', async ({ extra }) => {
      await reportedTags({ loadCause: 'not_found', fileExists: false, ...extra });
      const [, , , , fingerprint, level] = mockSendHandledFailure.mock.calls[0];
      expect(level).toBe('error');
      expect(fingerprint).toEqual(['retrieval-worker', 'sqlite_vec_load', 'ERR_DLOPEN_FAILED']);
    });

    // A restarted worker loads again. Were the latch on the code alone, the recovered load
    // would silence this one for the rest of the run.
    it('still sends a load that failed for good after one that recovered', async () => {
      vi.resetModules();
      const freshClientModule = await import('../../src/main/retrieval/retrieval-client');
      const client = new freshClientModule.RetrievalClient();
      void client.call('projects.summaries', { projectIds: [] }).catch(() => undefined);
      const failure = { type: 'handledError', code: 'sqlite_vec_load', errorName: 'Error', errorCode: 'ERR_DLOPEN_FAILED' };
      lastChild().emit('message', { ...failure, lateLoad: 'loaded' });
      lastChild().emit('message', { ...failure, lateLoad: 'loaded' });
      lastChild().emit('message', failure);
      lastChild().emit('message', failure);
      client.dispose();

      expect(mockSendHandledFailure.mock.calls.map((call) => call[5])).toEqual(['warning', 'error']);
    });

    it('sends a late load outside the fixed words as other, and none of its text', async () => {
      const { tags, sentReport } = await reportedTags({ fileAppeared: true, lateLoad: 'secret detail at C:\\Users\\dev\\vec0.dll' });
      expect(tags).toEqual({ code: 'sqlite_vec_load', vec_file_appeared: 'yes', vec_late_load: 'other', first_run_after_update: 'unknown' });
      expect(sentReport).not.toContain('secret detail');
      expect(sentReport).not.toContain('Users');
    });

    it('sends no late load tag when the message has none, as with no database open', async () => {
      const { tags } = await reportedTags({ fileAppeared: true });
      expect(tags).not.toHaveProperty('vec_late_load');
    });

    it('drops a bucket and an answer outside the fixed ones', async () => {
      const { tags, sentReport } = await reportedTags({ unpackedMissing: 'onnxruntime-node at C:\\Users\\dev', fileAppeared: 'C:\\Users\\dev' });
      expect(tags).toEqual({ code: 'sqlite_vec_load', first_run_after_update: 'unknown' });
      expect(sentReport).not.toContain('Users');
    });

    it('sends a cause outside the six as other, and none of its text', async () => {
      const { tags, sentReport } = await reportedTags({ loadCause: 'secret detail at C:\\Users\\dev\\vec0.dll' });
      expect(tags).toEqual({ code: 'sqlite_vec_load', load_cause: 'other', first_run_after_update: 'unknown' });
      expect(sentReport).not.toContain('secret detail');
      expect(sentReport).not.toContain('Users');
    });
  });

  // Sentry DESKTOP-4P: a worker whose loop was held in a WAL checkpoint was killed on the
  // 15 s budget, the kill threw the copy away, and the next worker held on the same WAL:
  // five latches in 80 minutes. A PASSIVE checkpoint holds no write lock, which is what the
  // kill exists for, so such a worker is left to finish.
  //
  // Red-green: without `heldInCheckpoint` in `onTimeout`, the first case kills the worker and
  // records a request_timeout crash.
  describe('a worker held in a checkpoint', () => {
    async function readyWorker(policy: UtilityRestartPolicy): Promise<{ client: RetrievalClient; child: FakeChild }> {
      const client = new RetrievalClient(policy);
      void client.call('projects.summaries', { projectIds: [] }, { timeoutMs: null }).catch(() => undefined);
      const child = lastChild();
      child.emit('message', { type: 'ready' });
      await flush();
      return { client, child };
    }

    function writeWatchdogLine(child: FakeChild, step: string): void {
      child.stderr.emit('data', Buffer.from(`[retrieval-worker] event loop held 5 s in ${step}\n`));
    }

    it('fails the call without killing the worker or counting a crash', async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const policy = new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 3 });
      const recordCrash = vi.spyOn(policy, 'recordCrash');
      const { client, child } = await readyWorker(policy);
      try {
        const call = client.call('projects.summaries', { projectIds: ['project-1'] });
        await flush();
        writeWatchdogLine(child, 'db:checkpoint-tick');

        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);

        await expect(call).rejects.toThrow('The retrieval worker is checkpointing');
        await expect(call).rejects.toBeInstanceOf(RetrievalUnavailableError);
        expect(child.kill).not.toHaveBeenCalled();
        expect(recordCrash).not.toHaveBeenCalled();
        // The worker stays up: the next call goes to it, not to a new fork.
        const next = client.call('projects.summaries', { projectIds: [] });
        await flush();
        const request = sent(child, 'request').at(-1);
        child.emit('message', { type: 'reply', id: request?.id, ok: true, result: [] });
        await expect(next).resolves.toEqual([]);
        expect(forkedChildren).toHaveLength(1);
      } finally {
        client.dispose();
        warn.mockRestore();
      }
    });

    it('names the after-write checkpoint as a hold too', async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { client, child } = await readyWorker(new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 3 }));
      try {
        const call = client.call('projects.summaries', { projectIds: [] });
        await flush();
        writeWatchdogLine(child, 'db:checkpoint-after-write');
        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);
        await expect(call).rejects.toThrow('The retrieval worker is checkpointing');
        expect(child.kill).not.toHaveBeenCalled();
      } finally {
        client.dispose();
        warn.mockRestore();
      }
    });

    // The ceiling is time: calls pending together all time out within one budget, and a
    // count of calls would kill the worker as soon as a handful were waiting at once.
    //
    // Red-green: count timed-out calls against a ceiling of four and the fifth of these six
    // kills the worker inside the first budget.
    it('leaves it running however many calls were waiting when the hold began', async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const policy = new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 3 });
      const recordCrash = vi.spyOn(policy, 'recordCrash');
      const { client, child } = await readyWorker(policy);
      try {
        const calls = Array.from({ length: 6 }, () => client.call('projects.summaries', { projectIds: [] }));
        await flush();
        writeWatchdogLine(child, 'db:checkpoint-tick');

        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);

        for (const call of calls) await expect(call).rejects.toThrow('The retrieval worker is checkpointing');
        expect(child.kill).not.toHaveBeenCalled();
        expect(recordCrash).not.toHaveBeenCalled();
      } finally {
        client.dispose();
        warn.mockRestore();
      }
    });

    it('kills it anyway once the hold outlasts the ceiling', async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const policy = new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 3 });
      const recordCrash = vi.spyOn(policy, 'recordCrash');
      const { client, child } = await readyWorker(policy);
      try {
        writeWatchdogLine(child, 'db:checkpoint-tick');
        // The loop stays held: no message arrives between these calls. The first one
        // starts the ceiling's clock and each later one lands a budget further on, so
        // this many fit inside it.
        const callsInsideCeiling = CHECKPOINT_HOLD_MAX_MS / INTERACTIVE_TIMEOUT_MS;
        for (let index = 0; index < callsInsideCeiling; index += 1) {
          const call = client.call('projects.summaries', { projectIds: [] });
          await flush();
          vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);
          await expect(call).rejects.toThrow('The retrieval worker is checkpointing');
        }
        expect(child.kill).not.toHaveBeenCalled();

        const last = client.call('projects.summaries', { projectIds: [] });
        await flush();
        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);
        await expect(last).rejects.toThrow('did not answer projects.summaries in time');
        expect(child.kill).toHaveBeenCalledTimes(1);
        expect(recordCrash).toHaveBeenCalledWith(null, expect.anything(), expect.objectContaining({ cause: 'request_timeout' }));
      } finally {
        client.dispose();
        warn.mockRestore();
      }
    });

    it('still kills a worker held in any other step', async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { client, child } = await readyWorker(new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 3 }));
      try {
        const call = client.call('projects.summaries', { projectIds: [] });
        await flush();
        writeWatchdogLine(child, 'transcript:parse-codex');
        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);
        await expect(call).rejects.toThrow('did not answer projects.summaries in time');
        expect(child.kill).toHaveBeenCalledTimes(1);
      } finally {
        client.dispose();
        warn.mockRestore();
      }
    });

    // The ceiling counts one hold, not the worker's lifetime: a message from the worker means the
    // hold ended, so a later hold starts its own clock.
    //
    // Red-green: remove `this.checkpointHoldSince = null` from `onWorkerMessage` and the second
    // hold inherits the first one's start, is already past the ceiling, and the worker is killed.
    it('starts a new ceiling clock for a hold that follows a message from the worker', async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { client, child } = await readyWorker(new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 3 }));
      try {
        writeWatchdogLine(child, 'db:checkpoint-tick');
        const first = client.call('projects.summaries', { projectIds: [] });
        await flush();
        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);
        await expect(first).rejects.toThrow('The retrieval worker is checkpointing');

        // The hold is over: the worker answered something.
        child.emit('message', { type: 'event', event: 'graph-changed', projectId: 'project-1' });
        vi.advanceTimersByTime(CHECKPOINT_HOLD_MAX_MS + 1);

        writeWatchdogLine(child, 'db:checkpoint-tick');
        const second = client.call('projects.summaries', { projectIds: [] });
        await flush();
        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);
        await expect(second).rejects.toThrow('The retrieval worker is checkpointing');
        expect(child.kill).not.toHaveBeenCalled();
      } finally {
        client.dispose();
        warn.mockRestore();
      }
    });

    it('still kills a worker whose only checkpoint line came before its last message', async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { client, child } = await readyWorker(new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 3 }));
      try {
        // A hold that ended: the worker answered something after the line.
        writeWatchdogLine(child, 'db:checkpoint-tick');
        child.emit('message', { type: 'log', level: 'log', text: 'answering again' });
        const call = client.call('projects.summaries', { projectIds: [] });
        await flush();
        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);
        await expect(call).rejects.toThrow('did not answer projects.summaries in time');
        expect(child.kill).toHaveBeenCalledTimes(1);
      } finally {
        client.dispose();
        warn.mockRestore();
      }
    });
  });

  it('kills a worker that does not answer in time, and counts it as a crash', async () => {
    vi.useFakeTimers();
    const policy = new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 3 });
    const recordCrash = vi.spyOn(policy, 'recordCrash');
    const client = new RetrievalClient(policy);
    const call = client.call('projects.summaries', { projectIds: [] });
    const child = lastChild();
    child.emit('message', { type: 'ready' });
    await flush();

    vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);
    await expect(call).rejects.toBeInstanceOf(RetrievalUnavailableError);
    expect(child.kill).toHaveBeenCalled();

    child.emit('exit', 1);
    expect(recordCrash).toHaveBeenCalledTimes(1);
    client.dispose();
  });

  // DESKTOP-1Q: the latch said only "exit code unknown". A timed-out call now names the method
  // that did not answer and every other call still waiting, background jobs included, since a
  // background job holding the worker's event loop is the hypothesis the report has to test.
  it('tells the restart policy which method timed out and what else was pending', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // The default backoff, so the policy still refuses a respawn right after the
    // crash and `unavailableReason` says why.
    const policy = new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 5 });
    const recordCrash = vi.spyOn(policy, 'recordCrash');
    const client = new RetrievalClient(policy);
    try {
      const background = client.call('summary.candidates', { projectId: 'project-1', skip: [] }, { timeoutMs: null });
      const interactive = client.call('projects.summaries', { projectIds: [] });
      const child = lastChild();
      child.emit('message', { type: 'ready' });
      await flush();

      vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);
      await expect(interactive).rejects.toBeInstanceOf(RetrievalUnavailableError);
      await expect(background).rejects.toBeInstanceOf(RetrievalUnavailableError);

      expect(recordCrash).toHaveBeenCalledTimes(1);
      expect(recordCrash).toHaveBeenCalledWith(null, expect.anything(), {
        cause: 'request_timeout',
        method: 'projects.summaries',
        pendingMethods: ['summary.candidates'],
        requestTimerLate: 'on_time',
        workerNotScheduled: false,
        appNapActivity: 'unreported',
      });
      // What the Knowledge Graph shows: a hang, not "exited with code unknown".
      expect(client.unavailableReason).toBe('The retrieval worker stopped (did not answer projects.summaries in time)');
    } finally {
      client.dispose();
      warn.mockRestore();
    }
  });

  it('gives a background job no budget', async () => {
    vi.useFakeTimers();
    const client = new RetrievalClient();
    const call = client.call('projects.summaries', { projectIds: [] }, { timeoutMs: null });
    const child = lastChild();
    child.emit('message', { type: 'ready' });
    await flush();
    vi.advanceTimersByTime(10 * INTERACTIVE_TIMEOUT_MS);
    expect(child.kill).not.toHaveBeenCalled();
    const [request] = sent(child, 'request');
    child.emit('message', { type: 'reply', id: request.id, ok: true, result: [] });
    await expect(call).resolves.toEqual([]);
    client.dispose();
  });

  it('fails every pending call when the worker exits, and announces the next worker', async () => {
    const client = new RetrievalClient(new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 5, backoffMs: [0] }));
    const respawned = vi.fn();
    client.on('respawned', respawned);
    const first = client.call('projects.summaries', { projectIds: [] });
    const firstChild = lastChild();
    firstChild.emit('message', { type: 'ready' });
    await flush();
    expect(respawned).not.toHaveBeenCalled();
    firstChild.emit('exit', 3);
    await expect(first).rejects.toBeInstanceOf(RetrievalUnavailableError);

    const second = client.call('projects.summaries', { projectIds: [] });
    const secondChild = lastChild();
    expect(secondChild).not.toBe(firstChild);
    secondChild.emit('message', { type: 'ready' });
    await flush();
    expect(respawned).toHaveBeenCalledTimes(1);
    const [request] = sent(secondChild, 'request');
    secondChild.emit('message', { type: 'reply', id: request.id, ok: true, result: [] });
    await expect(second).resolves.toEqual([]);
    client.dispose();
  });

  it('latches off after repeated crashes and says why', async () => {
    // The policy logs each crash; keep that out of the test output.
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const policy = new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 2, backoffMs: [0] });
    const recordCrash = vi.spyOn(policy, 'recordCrash');
    const client = new RetrievalClient(policy);
    for (let attempt = 0; attempt < 2; attempt++) {
      const call = client.call('projects.summaries', { projectIds: [] });
      lastChild().emit('exit', 1);
      await expect(call).rejects.toBeInstanceOf(RetrievalUnavailableError);
    }
    expect(recordCrash).toHaveBeenCalledWith(1, expect.anything(), { cause: 'exit', appNapActivity: 'unreported' });
    await expect(client.call('projects.summaries', { projectIds: [] })).rejects.toBeInstanceOf(RetrievalUnavailableError);
    expect(forkedChildren).toHaveLength(2);
    expect(client.unavailableReason).toMatch(/stopped/);
    client.dispose();
    warn.mockRestore();
  });

  it('ignores the exit of a worker it already replaced', async () => {
    vi.useFakeTimers();
    const client = new RetrievalClient(new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 5, backoffMs: [0] }));
    const first = client.call('projects.summaries', { projectIds: [] });
    const firstChild = lastChild();
    firstChild.emit('message', { type: 'ready' });
    await flush();
    vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);
    await expect(first).rejects.toBeInstanceOf(RetrievalUnavailableError);
    // The stuck worker's exit is still pending when a new call forks again.
    const second = client.call('projects.summaries', { projectIds: [] });
    const secondChild = lastChild();
    expect(secondChild).not.toBe(firstChild);
    firstChild.emit('exit', 1);
    secondChild.emit('message', { type: 'ready' });
    await flush();
    const [request] = sent(secondChild, 'request');
    secondChild.emit('message', { type: 'reply', id: request.id, ok: true, result: [] });
    await expect(second).resolves.toEqual([]);
    client.dispose();
  });

  it('prints what the worker logged into main\'s log, leaving errors to the dev stderr passthrough', async () => {
    const client = new RetrievalClient();
    const log = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const error = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      void client.call('projects.summaries', { projectIds: [] }).catch(() => undefined);
      lastChild().emit('message', { type: 'log', level: 'log', text: '[knowledge-graph] map rebuilt: 300 conversations' });
      lastChild().emit('message', { type: 'log', level: 'error', text: 'boom' });
      expect(log).toHaveBeenCalledWith('[retrieval-worker] [knowledge-graph] map rebuilt: 300 conversations');
      // Not packaged here: the worker's stderr already reached the terminal.
      expect(error).not.toHaveBeenCalled();
    } finally {
      log.mockRestore();
      error.mockRestore();
      client.dispose();
    }
  });

  it('says when a worker is up and when it goes, once each', async () => {
    const client = new RetrievalClient(new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 5, backoffMs: [0] }));
    const seen: string[] = [];
    client.on('ready', () => seen.push('ready'));
    client.on('down', () => seen.push('down'));
    void client.call('projects.summaries', { projectIds: [] }).catch(() => undefined);
    lastChild().emit('message', { type: 'ready' });
    lastChild().emit('exit', 1);
    // A worker that never said ready was never up, so its exit says nothing.
    void client.call('projects.summaries', { projectIds: [] }).catch(() => undefined);
    lastChild().emit('exit', 1);
    void client.call('projects.summaries', { projectIds: [] }).catch(() => undefined);
    lastChild().emit('message', { type: 'ready' });
    client.dispose();
    expect(seen).toEqual(['ready', 'down', 'ready', 'down']);
  });

  // `respawned` is what makes the service replay the calls a dead worker failed
  // (the open project's sweep among them), so it must fire for the first worker
  // that SAYS ready after any earlier fork attempt, not only after a worker that
  // had itself said ready.
  //
  // Red-green: before the fix `respawned` followed "a worker said ready, then
  // exited". A first worker that died (or timed out) before it ever said ready
  // left the flag unset, so its replacement's ready emitted no `respawned` and
  // the `toHaveBeenCalledTimes(1)` assertions in the exit-before-ready, timeout
  // and two-failures tests below saw zero. Setting the flag at the fork
  // (`forkedBefore`) is what makes them green. The first-worker test is the
  // opposite guard, not a pin of the fix: it stays green before and after, and
  // fails only if the flag is set so early that a worker replaces nothing.
  describe('respawned', () => {
    it('is not emitted for the very first worker\'s ready, which replaces nothing', async () => {
      const client = new RetrievalClient(new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 5, backoffMs: [0] }));
      const ready = vi.fn();
      const respawned = vi.fn();
      client.on('ready', ready);
      client.on('respawned', respawned);
      void client.call('projects.summaries', { projectIds: [] }).catch(() => undefined);

      lastChild().emit('message', { type: 'ready' });

      expect(ready).toHaveBeenCalledTimes(1);
      expect(respawned).not.toHaveBeenCalled();
      expect(forkedChildren).toHaveLength(1);
      client.dispose();
    });

    it('is emitted once when a first worker exited before it ever said ready and its replacement says ready', async () => {
      const client = new RetrievalClient(new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 5, backoffMs: [0] }));
      const respawned = vi.fn();
      client.on('respawned', respawned);
      const first = client.call('projects.summaries', { projectIds: [] });
      const firstChild = lastChild();

      firstChild.emit('exit', 1);
      await expect(first).rejects.toBeInstanceOf(RetrievalUnavailableError);
      // The first worker never said ready, so nothing has announced anything yet.
      expect(respawned).not.toHaveBeenCalled();

      const second = client.call('projects.summaries', { projectIds: [] });
      expect(forkedChildren).toHaveLength(2);
      const secondChild = lastChild();
      expect(secondChild).not.toBe(firstChild);
      secondChild.emit('message', { type: 'ready' });
      await flush();

      expect(respawned).toHaveBeenCalledTimes(1);
      const [request] = sent(secondChild, 'request');
      secondChild.emit('message', { type: 'reply', id: request.id, ok: true, result: [] });
      await expect(second).resolves.toEqual([]);
      client.dispose();
    });

    it('is emitted once when a first worker timed out before it ever said ready and its replacement says ready', async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      // A zero backoff, or the fake clock keeps the policy from letting the next call fork.
      const client = new RetrievalClient(new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 5, backoffMs: [0] }));
      const respawned = vi.fn();
      client.on('respawned', respawned);
      try {
        const waiting = client.call('projects.summaries', { projectIds: [] });
        const stuckChild = lastChild();
        vi.advanceTimersByTime(READY_TIMEOUT_MS);
        runReadyTimerTurn();
        await expect(waiting).rejects.toBeInstanceOf(RetrievalUnavailableError);
        expect(respawned).not.toHaveBeenCalled();

        const next = client.call('projects.summaries', { projectIds: [] });
        expect(forkedChildren).toHaveLength(2);
        const freshChild = lastChild();
        expect(freshChild).not.toBe(stuckChild);
        freshChild.emit('message', { type: 'ready' });
        await flush();

        expect(respawned).toHaveBeenCalledTimes(1);
        const [request] = sent(freshChild, 'request');
        freshChild.emit('message', { type: 'reply', id: request.id, ok: true, result: [] });
        await expect(next).resolves.toEqual([]);
      } finally {
        client.dispose();
        warn.mockRestore();
      }
    });

    // A fork attempt that THROWS is a fork attempt too: `forkedBefore` is set
    // before `utilityProcess.fork` runs, so the worker that finally starts
    // replaces one that never could, and the service must replay what the
    // failed ones dropped.
    //
    // Red-green: move `this.forkedBefore = true` below the fork's try/catch
    // (so it is set only once a fork has succeeded). The throwing attempt then
    // leaves the flag unset, the second fork's `replacesWorker` is false, and
    // `respawned` is never emitted: the `toHaveBeenCalledTimes(1)` goes red.
    it('is emitted once when the first fork attempt threw and the next one starts a worker that says ready', async () => {
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      mockFork.mockImplementationOnce(() => {
        throw new Error('fork failed');
      });
      // A zero backoff, or the policy keeps the next call from forking.
      const policy = new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 5, backoffMs: [0] });
      const recordCrash = vi.spyOn(policy, 'recordCrash');
      const client = new RetrievalClient(policy);
      const respawned = vi.fn();
      client.on('respawned', respawned);
      try {
        await expect(client.call('projects.summaries', { projectIds: [] })).rejects.toBeInstanceOf(RetrievalUnavailableError);
        // Nothing started, so nothing is announced, and the failed fork counts
        // toward the crash cap: a fork that always throws must end in giving up.
        expect(mockFork).toHaveBeenCalledTimes(1);
        expect(forkedChildren).toHaveLength(0);
        expect(respawned).not.toHaveBeenCalled();
        expect(recordCrash).toHaveBeenCalledTimes(1);
        expect(recordCrash).toHaveBeenCalledWith(null, undefined, { cause: 'fork_failed' });

        const next = client.call('projects.summaries', { projectIds: [] });
        expect(mockFork).toHaveBeenCalledTimes(2);
        expect(forkedChildren).toHaveLength(1);
        lastChild().emit('message', { type: 'ready' });
        await settleMicrotasks();

        expect(respawned).toHaveBeenCalledTimes(1);
        const [request] = sent(lastChild(), 'request');
        lastChild().emit('message', { type: 'reply', id: request.id, ok: true, result: [] });
        await expect(next).resolves.toEqual([]);
      } finally {
        client.dispose();
        warn.mockRestore();
      }
    });

    it('is emitted once per replacement, and a worker that never says ready emits none of it', async () => {
      const client = new RetrievalClient(new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 5, backoffMs: [0] }));
      const respawned = vi.fn();
      client.on('respawned', respawned);
      // Two workers die before ready, then a third says it. One announcement,
      // not one per fork attempt.
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const failed = client.call('projects.summaries', { projectIds: [] });
        lastChild().emit('exit', 1);
        await expect(failed).rejects.toBeInstanceOf(RetrievalUnavailableError);
      }
      expect(respawned).not.toHaveBeenCalled();

      void client.call('projects.summaries', { projectIds: [] }).catch(() => undefined);
      expect(forkedChildren).toHaveLength(3);
      lastChild().emit('message', { type: 'ready' });

      expect(respawned).toHaveBeenCalledTimes(1);
      client.dispose();
    });
  });

  it('relays worker events, with a first build\'s progress when one comes', async () => {
    const client = new RetrievalClient();
    const events: Array<[string, string, unknown]> = [];
    client.on('event', (event, projectId, progress) => events.push([event, projectId, progress]));
    void client.call('projects.summaries', { projectIds: [] }).catch(() => undefined);
    lastChild().emit('message', { type: 'event', event: 'graph-changed', projectId: 'project-1' });
    const progress = { pass: 7, stage: 'reading', percent: 41 };
    lastChild().emit('message', { type: 'event', event: 'graph-progress', projectId: 'project-1', progress });
    expect(events).toEqual([
      ['graph-changed', 'project-1', undefined],
      ['graph-progress', 'project-1', progress],
    ]);
    client.dispose();
  });

  it('keeps a long write hold the worker posts, for a SQLITE_BUSY report to name (Sentry DESKTOP-5V)', () => {
    resetRetrievalWriteHolds();
    const client = new RetrievalClient();
    void client.call('projects.summaries', { projectIds: [] }).catch(() => undefined);
    lastChild().emit('message', { type: 'write-hold', heldMs: 9_400 });

    expect(longestRetrievalWriteHoldWithin(SQLITE_BUSY_LOOKBACK_MS)).toBe(9_400);
    resetRetrievalWriteHolds();
    client.dispose();
  });

  it('closes a project in a running worker, and forks none to do it', async () => {
    const idle = new RetrievalClient();
    await idle.closeProject('project-1');
    expect(forkedChildren).toHaveLength(0);

    const client = new RetrievalClient();
    void client.call('projects.summaries', { projectIds: [] }).catch(() => undefined);
    const child = lastChild();
    child.emit('message', { type: 'ready' });
    await flush();
    const closing = client.closeProject('project-1');
    await flush();
    const request = sent(child, 'request').find((message) => message.method === 'project.close');
    expect(request).toMatchObject({ params: { projectId: 'project-1' } });
    child.emit('message', { type: 'reply', id: request?.id, ok: true, result: undefined });
    await closing;
    expect(child.kill).not.toHaveBeenCalled();
    client.dispose();
  });

  it('shuts down a worker that does not close the project, and waits for it to exit', async () => {
    vi.useFakeTimers();
    const client = new RetrievalClient();
    void client.call('projects.summaries', { projectIds: [] }).catch(() => undefined);
    const child = lastChild();
    child.emit('message', { type: 'ready' });
    await flush();
    let closed = false;
    const closing = client.closeProject('project-1').then(() => { closed = true; });
    await flush();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(child.kill).toHaveBeenCalled();
    expect(closed).toBe(false);
    child.emit('exit', 1);
    await closing;
    expect(closed).toBe(true);
    client.dispose();
  });

  it('drops a worker that never says ready, fails the call waiting on it, and forks a new worker for the next call', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // A zero backoff, or the fake clock keeps the policy from letting the next call fork.
    const policy = new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 5, backoffMs: [0] });
    const recordCrash = vi.spyOn(policy, 'recordCrash');
    const client = new RetrievalClient(policy);
    try {
      // No budget of its own, so the ready timer is what ends its wait.
      const waiting = client.call('projects.summaries', { projectIds: [] }, { timeoutMs: null });
      const stuckChild = lastChild();

      // Inside the budget the worker is left alone.
      vi.advanceTimersByTime(READY_TIMEOUT_MS - 1);
      expect(stuckChild.kill).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      runReadyTimerTurn();

      await expect(waiting).rejects.toBeInstanceOf(RetrievalUnavailableError);
      await expect(waiting).rejects.toThrow('did not start in time');
      expect(stuckChild.kill).toHaveBeenCalledTimes(1);
      expect(sent(stuckChild, 'shutdown')).toHaveLength(1);
      expect(recordCrash).toHaveBeenCalledTimes(1);
      // The fake child never emitted `spawn`, and the fake clock fired the timer on time.
      expect(recordCrash).toHaveBeenCalledWith(null, expect.anything(), { cause: 'ready_timeout', spawned: false, readyTimerLate: 'on_time', workerNotScheduled: false, appNapActivity: 'unreported' });

      // The next call forks a new worker and gets its answer.
      const next = client.call('projects.summaries', { projectIds: [] });
      expect(forkedChildren).toHaveLength(2);
      const freshChild = lastChild();
      expect(freshChild).not.toBe(stuckChild);
      freshChild.emit('message', { type: 'ready' });
      await flush();
      const [request] = sent(freshChild, 'request');
      freshChild.emit('message', { type: 'reply', id: request.id, ok: true, result: [] });
      await expect(next).resolves.toEqual([]);

      // The dropped worker's exit, whenever it lands, is not a second crash.
      stuckChild.emit('exit', 1);
      expect(recordCrash).toHaveBeenCalledTimes(1);
    } finally {
      client.dispose();
      warn.mockRestore();
    }
  });

  // Sentry DESKTOP-63 on 0.66.0: main held its App Nap activity, the worker held none, and the
  // worker was the process that did not run. It now holds one on main's edges, and its crash
  // report says what it last said it held, since a worker that is not answering cannot be asked.
  describe('the worker\'s App Nap hold', () => {
    it('hands main\'s held state to each new worker in init, and tells a running one each change', async () => {
      const client = new RetrievalClient(new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 5, backoffMs: [0] }));
      try {
        client.setAppNapHeld(true);
        expect(forkedChildren).toHaveLength(0);
        const call = client.call('projects.summaries', { projectIds: [] });
        call.catch(() => undefined);
        const child = lastChild();
        expect(sent(child, 'init')[0]).toMatchObject({ appNapHeld: true });

        client.setAppNapHeld(false);
        client.setAppNapHeld(false);
        client.setAppNapHeld(true);
        expect(sent(child, 'appNapHeld')).toEqual([
          { type: 'appNapHeld', held: false },
          { type: 'appNapHeld', held: true },
        ]);
      } finally {
        client.dispose();
      }
    });

    it('puts the state the worker last told it in the crash record, and unreported for a new worker', async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const policy = new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 5, backoffMs: [0] });
      const recordCrash = vi.spyOn(policy, 'recordCrash');
      const client = new RetrievalClient(policy);
      try {
        const call = client.call('projects.summaries', { projectIds: [] });
        const child = lastChild();
        child.emit('message', { type: 'ready' });
        child.emit('message', { type: 'appNapState', state: 'held' });
        // A value that is not one of the fixed words is dropped, never stored.
        child.emit('message', { type: 'appNapState', state: '/private/path' });
        await flush();
        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);
        await expect(call).rejects.toBeInstanceOf(RetrievalUnavailableError);
        expect(recordCrash).toHaveBeenLastCalledWith(null, expect.anything(), expect.objectContaining({ cause: 'request_timeout', appNapActivity: 'held' }));

        // The next worker has said nothing yet.
        const next = client.call('projects.summaries', { projectIds: [] });
        const nextChild = lastChild();
        expect(nextChild).not.toBe(child);
        nextChild.emit('exit', 1);
        await expect(next).rejects.toBeInstanceOf(RetrievalUnavailableError);
        expect(recordCrash).toHaveBeenLastCalledWith(1, expect.anything(), { cause: 'exit', appNapActivity: 'unreported' });
      } finally {
        client.dispose();
        warn.mockRestore();
      }
    });
  });

  // Lead 4 of DESKTOP-63: the first 0.66.0 crash was a request timeout, and nothing said whether
  // main's call timer fired on time. A late one measured main, as the ready timer's does.
  describe('a call timer that did not measure the worker', () => {
    it('waits again once when main was held, and says how late the timer was when it does crash', async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
      const policy = new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 5, backoffMs: [0] });
      const recordCrash = vi.spyOn(policy, 'recordCrash');
      const client = new RetrievalClient(policy);
      try {
        const call = client.call('projects.summaries', { projectIds: [] });
        call.catch(() => undefined);
        const child = lastChild();
        child.emit('message', { type: 'ready' });
        await flush();

        // Main does not run for 21 s, so the timer fires that late.
        vi.setSystemTime(Date.now() + INTERACTIVE_TIMEOUT_MS + MAIN_TIMER_LATE_MS + 1_000);
        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);
        expect(recordCrash).not.toHaveBeenCalled();
        expect(child.kill).not.toHaveBeenCalled();
        expect(info).toHaveBeenCalledWith(expect.stringContaining('projects.summaries\'s timer fired 21 s late'));

        // The second budget runs on time and the worker still says nothing. The record keeps the
        // first firing's 21 s: an on-time reading here would blame the worker for main's hold.
        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);
        await expect(call).rejects.toBeInstanceOf(RetrievalUnavailableError);
        expect(recordCrash).toHaveBeenCalledTimes(1);
        expect(recordCrash).toHaveBeenCalledWith(null, expect.anything(), expect.objectContaining({ cause: 'request_timeout', requestTimerLate: '5-30s' }));
      } finally {
        client.dispose();
        warn.mockRestore();
        info.mockRestore();
      }
    });

    // Red-green: drop `!timing.rearmed` from `onTimeout` and a call on a main that stays held
    // re-arms forever, so its stuck worker is never killed. Keep only `lateBeforeRearmMs` in the
    // record and the second firing's longer hold reads as the first's shorter one.
    it('waits again only once, so a call whose second timer is also late still crashes', async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
      const policy = new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 5, backoffMs: [0] });
      const recordCrash = vi.spyOn(policy, 'recordCrash');
      const client = new RetrievalClient(policy);
      try {
        const call = client.call('projects.summaries', { projectIds: [] });
        call.catch(() => undefined);
        const child = lastChild();
        child.emit('message', { type: 'ready' });
        await flush();

        vi.setSystemTime(Date.now() + MAIN_TIMER_LATE_MS + 1_000);
        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);
        expect(recordCrash).not.toHaveBeenCalled();

        // Held again, for longer: no third budget, and the record keeps the later of the two.
        vi.setSystemTime(Date.now() + 31_000);
        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);
        expect(recordCrash).toHaveBeenCalledTimes(1);
        expect(recordCrash).toHaveBeenCalledWith(null, expect.anything(), expect.objectContaining({ cause: 'request_timeout', requestTimerLate: '30s+' }));
        expect(child.kill).toHaveBeenCalledTimes(1);
        await expect(call).rejects.toBeInstanceOf(RetrievalUnavailableError);
      } finally {
        client.dispose();
        warn.mockRestore();
        info.mockRestore();
      }
    });

    it('answers a reply that lands inside the second budget', async () => {
      vi.useFakeTimers();
      const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
      const policy = new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 5, backoffMs: [0] });
      const recordCrash = vi.spyOn(policy, 'recordCrash');
      const client = new RetrievalClient(policy);
      try {
        const call = client.call('projects.summaries', { projectIds: [] });
        const child = lastChild();
        child.emit('message', { type: 'ready' });
        await flush();
        vi.setSystemTime(Date.now() + INTERACTIVE_TIMEOUT_MS + MAIN_TIMER_LATE_MS + 1_000);
        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);

        const [request] = sent(child, 'request');
        child.emit('message', { type: 'reply', id: request.id, ok: true, result: [] });
        await expect(call).resolves.toEqual([]);
        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);
        expect(recordCrash).not.toHaveBeenCalled();
        expect(child.kill).not.toHaveBeenCalled();
      } finally {
        client.dispose();
        info.mockRestore();
      }
    });
  });

  // Sentry DESKTOP-63: twelve ready timeouts with no stderr, on a Mac in the background, in a
  // run where main's own timers fired up to 24 s late. The ready timer runs on main, so a timer
  // that late measured main, not the worker.
  describe('a ready timer that did not measure the worker', () => {
    function startWorker(): { client: RetrievalClient; recordCrash: ReturnType<typeof vi.spyOn>; call: Promise<unknown>; child: FakeChild } {
      const policy = new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 5, backoffMs: [0] });
      const recordCrash = vi.spyOn(policy, 'recordCrash');
      const client = new RetrievalClient(policy);
      // No call budget of its own, so only the ready timer could fail the call.
      const call = client.call('projects.summaries', { projectIds: [] }, { timeoutMs: null });
      // A failed case still disposes the client, which rejects a call it never awaited.
      call.catch(() => undefined);
      const child = lastChild();
      child.emit('spawn');
      return { client, recordCrash, call, child };
    }

    /** Main's loop does not run for `heldMs`: the clock moves and no timer fires. The fake
     *  clock moves its timers with it, so the next one fires `heldMs` late. */
    function holdMain(heldMs: number): void {
      vi.setSystemTime(Date.now() + heldMs);
    }

    function expireReadyTimer(): void {
      vi.advanceTimersByTime(READY_TIMEOUT_MS);
      runReadyTimerTurn();
    }

    // Red-green: before the late-timer guard this counted a crash and killed a worker
    // that then said ready.
    it('waits again, and counts no crash, when main was held past the whole budget', async () => {
      vi.useFakeTimers();
      const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
      const { client, recordCrash, call, child } = startWorker();
      try {
        holdMain(READY_TIMEOUT_MS + MAIN_TIMER_LATE_MS + 1_000);
        expireReadyTimer();

        expect(recordCrash).not.toHaveBeenCalled();
        expect(child.kill).not.toHaveBeenCalled();
        expect(info).toHaveBeenCalledWith(expect.stringContaining('fired 36 s late'));

        child.emit('message', { type: 'ready' });
        await flush();
        const [request] = sent(child, 'request');
        child.emit('message', { type: 'reply', id: request.id, ok: true, result: [] });
        await expect(call).resolves.toEqual([]);
        expect(recordCrash).not.toHaveBeenCalled();
      } finally {
        client.dispose();
        info.mockRestore();
      }
    });

    // Red-green: the record used to take the second firing's lateness only, so a held main
    // followed by an on-time wait read `on_time` and blamed the worker. The pty host's requests
    // keep the first firing's (`lateBeforeRearmMs`); so does this.
    it('keeps the first firing\'s lateness when the second fires on time', async () => {
      vi.useFakeTimers();
      const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { client, recordCrash, call } = startWorker();
      try {
        holdMain(READY_TIMEOUT_MS + MAIN_TIMER_LATE_MS + 1_000);
        expireReadyTimer();
        expect(recordCrash).not.toHaveBeenCalled();

        expireReadyTimer();
        expect(recordCrash).toHaveBeenCalledTimes(1);
        expect(recordCrash).toHaveBeenCalledWith(null, expect.anything(), { cause: 'ready_timeout', spawned: true, readyTimerLate: '30s+', workerNotScheduled: false, appNapActivity: 'unreported' });
        await expect(call).rejects.toThrow('did not start in time');
      } finally {
        client.dispose();
        info.mockRestore();
        warn.mockRestore();
      }
    });

    it('waits again only once, so a worker that stays silent through two late timers still crashes', async () => {
      vi.useFakeTimers();
      const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { client, recordCrash, call, child } = startWorker();
      try {
        holdMain(READY_TIMEOUT_MS);
        expireReadyTimer();
        expect(recordCrash).not.toHaveBeenCalled();

        holdMain(10_000);
        expireReadyTimer();

        expect(recordCrash).toHaveBeenCalledTimes(1);
        // The later of the two firings: the first, 30 s late.
        expect(recordCrash).toHaveBeenCalledWith(null, expect.anything(), { cause: 'ready_timeout', spawned: true, readyTimerLate: '30s+', workerNotScheduled: false, appNapActivity: 'unreported' });
        expect(child.kill).toHaveBeenCalledTimes(1);
        await expect(call).rejects.toThrow('did not start in time');
      } finally {
        client.dispose();
        info.mockRestore();
        warn.mockRestore();
      }
    });

    // The re-arm guard is strictly greater than MAIN_TIMER_LATE_MS, and the report's
    // '1-5s' bucket ends on the same value.
    it('counts the crash for a timer exactly MAIN_TIMER_LATE_MS late, and reports it as 1-5s', async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { client, recordCrash, call, child } = startWorker();
      try {
        holdMain(MAIN_TIMER_LATE_MS);
        expireReadyTimer();

        expect(recordCrash).toHaveBeenCalledTimes(1);
        expect(recordCrash).toHaveBeenCalledWith(null, expect.anything(), { cause: 'ready_timeout', spawned: true, readyTimerLate: '1-5s', workerNotScheduled: false, appNapActivity: 'unreported' });
        expect(child.kill).toHaveBeenCalledTimes(1);
        await expect(call).rejects.toThrow('did not start in time');
      } finally {
        client.dispose();
        warn.mockRestore();
      }
    });

    it('waits again, counting no crash, for a timer MAIN_TIMER_LATE_MS + 1 late', () => {
      vi.useFakeTimers();
      const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
      const { client, recordCrash, child } = startWorker();
      try {
        holdMain(MAIN_TIMER_LATE_MS + 1);
        expireReadyTimer();

        expect(recordCrash).not.toHaveBeenCalled();
        expect(child.kill).not.toHaveBeenCalled();
        expect(info).toHaveBeenCalledTimes(1);
      } finally {
        client.dispose();
        info.mockRestore();
      }
    });

    // The re-armed timer is the current one, so a ready in the second window has to clear it
    // or the worker is killed after it came up.
    it('clears the re-armed timer when ready arrives in the second window', async () => {
      vi.useFakeTimers();
      const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
      const { client, recordCrash, call, child } = startWorker();
      try {
        holdMain(READY_TIMEOUT_MS + MAIN_TIMER_LATE_MS + 1_000);
        expireReadyTimer();
        expect(recordCrash).not.toHaveBeenCalled();

        const timersBeforeReady = vi.getTimerCount();
        child.emit('message', { type: 'ready' });
        await flush();
        // The readySeen check alone would make a surviving timer a no-op, so count the timer:
        // the re-armed one must be cleared, not left to fire.
        expect(vi.getTimerCount()).toBe(timersBeforeReady - 1);

        // Past the whole second window and its turn: a live re-armed timer would crash here.
        expireReadyTimer();
        expireReadyTimer();
        expect(recordCrash).not.toHaveBeenCalled();
        expect(child.kill).not.toHaveBeenCalled();

        const [request] = sent(child, 'request');
        child.emit('message', { type: 'reply', id: request.id, ok: true, result: [] });
        await expect(call).resolves.toEqual([]);
      } finally {
        client.dispose();
        info.mockRestore();
      }
    });

    it('still crashes a worker that launched and stayed silent while main ran on time, and says it launched', async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { client, recordCrash, call } = startWorker();
      try {
        // Late, but inside the bound: 4 s is not a held main.
        holdMain(4_000);
        expireReadyTimer();

        expect(recordCrash).toHaveBeenCalledWith(null, expect.anything(), { cause: 'ready_timeout', spawned: true, readyTimerLate: '1-5s', workerNotScheduled: false, appNapActivity: 'unreported' });
        await expect(call).rejects.toThrow('did not start in time');
      } finally {
        client.dispose();
        warn.mockRestore();
      }
    });

    // Red-green: before the yield, the timer counted a crash with the ready already queued.
    // `setImmediate` stays real here, so the ready below is a message that arrived after the
    // timer was due and before its one turn ran, as one queued behind a held main does.
    it('lets a ready queued behind an on-time timer win, with one turn of the loop', async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
      const { client, recordCrash, call, child } = startWorker();
      try {
        vi.advanceTimersByTime(READY_TIMEOUT_MS);
        child.emit('message', { type: 'ready' });
        await new Promise<void>((resolve) => setImmediate(resolve));

        expect(recordCrash).not.toHaveBeenCalled();
        expect(child.kill).not.toHaveBeenCalled();
        await flush();
        const [request] = sent(child, 'request');
        child.emit('message', { type: 'reply', id: request.id, ok: true, result: [] });
        await expect(call).resolves.toEqual([]);
      } finally {
        client.dispose();
      }
    });
  });

  // Sentry DESKTOP-63 on 0.67.0: with every process holding its App Nap activity, a worker's
  // own watchdog wrote `process not scheduled for 4 s` and main, its timer on time, still killed
  // it as a failed start. A window that holds such a line measured the OS, not the worker.
  describe('a timer whose window the worker says the OS did not run it in', () => {
    const NOT_SCHEDULED_LINE = '[retrieval-worker] process not scheduled for 6 s\n';

    function writeNotScheduledLine(child: FakeChild): void {
      child.stderr.emit('data', Buffer.from(NOT_SCHEDULED_LINE));
    }

    function startWorker(): { client: RetrievalClient; recordCrash: ReturnType<typeof vi.spyOn>; call: Promise<unknown>; child: FakeChild } {
      const policy = new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 5, backoffMs: [0] });
      const recordCrash = vi.spyOn(policy, 'recordCrash');
      const client = new RetrievalClient(policy);
      // No call budget of its own, so only the ready timer could fail the call.
      const call = client.call('projects.summaries', { projectIds: [] }, { timeoutMs: null });
      call.catch(() => undefined);
      const child = lastChild();
      child.emit('spawn');
      return { client, recordCrash, call, child };
    }

    function expireReadyTimer(): void {
      vi.advanceTimersByTime(READY_TIMEOUT_MS);
      runReadyTimerTurn();
    }

    // Red-green: before the gap re-arm this counted a crash and killed a worker that then said ready.
    it('waits again, and counts no crash, when the starting worker wrote a not-scheduled line', async () => {
      vi.useFakeTimers();
      const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
      const { client, recordCrash, call, child } = startWorker();
      try {
        vi.advanceTimersByTime(10_000);
        writeNotScheduledLine(child);
        expireReadyTimer();

        expect(recordCrash).not.toHaveBeenCalled();
        expect(child.kill).not.toHaveBeenCalled();
        expect(info).toHaveBeenCalledWith(expect.stringContaining('not scheduled during its start'));

        child.emit('message', { type: 'ready' });
        await flush();
        const [request] = sent(child, 'request');
        child.emit('message', { type: 'reply', id: request.id, ok: true, result: [] });
        await expect(call).resolves.toEqual([]);
        expect(recordCrash).not.toHaveBeenCalled();
      } finally {
        client.dispose();
        info.mockRestore();
      }
    });

    it('waits only once, and the crash after says the worker was not scheduled', async () => {
      vi.useFakeTimers();
      const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { client, recordCrash, call, child } = startWorker();
      try {
        writeNotScheduledLine(child);
        expireReadyTimer();
        expect(recordCrash).not.toHaveBeenCalled();

        writeNotScheduledLine(child);
        expireReadyTimer();

        expect(recordCrash).toHaveBeenCalledTimes(1);
        expect(recordCrash).toHaveBeenCalledWith(null, expect.anything(), { cause: 'ready_timeout', spawned: true, readyTimerLate: 'on_time', workerNotScheduled: true, appNapActivity: 'unreported' });
        expect(child.kill).toHaveBeenCalledTimes(1);
        await expect(call).rejects.toThrow('did not start in time');
      } finally {
        client.dispose();
        info.mockRestore();
        warn.mockRestore();
      }
    });

    // A DESKTOP-63 crash on 0.67.0: its ready timer fired 30 s or more late, which used the
    // main-late re-arm, and the worker's own tail said `process not scheduled for 4 s`.
    it('gives a main-late timer its gap re-arm as well', async () => {
      vi.useFakeTimers();
      const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
      const { client, recordCrash, call, child } = startWorker();
      try {
        vi.setSystemTime(Date.now() + READY_TIMEOUT_MS);
        expireReadyTimer();
        expect(recordCrash).not.toHaveBeenCalled();

        writeNotScheduledLine(child);
        expireReadyTimer();
        expect(recordCrash).not.toHaveBeenCalled();
        expect(child.kill).not.toHaveBeenCalled();

        child.emit('message', { type: 'ready' });
        await flush();
        const [request] = sent(child, 'request');
        child.emit('message', { type: 'reply', id: request.id, ok: true, result: [] });
        await expect(call).resolves.toEqual([]);
      } finally {
        client.dispose();
        info.mockRestore();
      }
    });

    // The gap re-arm's own firing is on time, and must not overwrite what the main-late one
    // measured: DESKTOP-63 is triaged on this field.
    it('keeps a main-late first firing\'s lateness when both ready re-arms are spent', async () => {
      vi.useFakeTimers();
      const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { client, recordCrash, call, child } = startWorker();
      try {
        vi.setSystemTime(Date.now() + READY_TIMEOUT_MS);
        expireReadyTimer();
        writeNotScheduledLine(child);
        expireReadyTimer();
        expect(recordCrash).not.toHaveBeenCalled();

        expireReadyTimer();

        expect(recordCrash).toHaveBeenCalledTimes(1);
        expect(recordCrash).toHaveBeenCalledWith(null, expect.anything(), { cause: 'ready_timeout', spawned: true, readyTimerLate: '30s+', workerNotScheduled: true, appNapActivity: 'unreported' });
        await expect(call).rejects.toThrow('did not start in time');
      } finally {
        client.dispose();
        info.mockRestore();
        warn.mockRestore();
      }
    });

    // DESKTOP-63's silent shape: a fork the OS never ran far enough to start its watchdog
    // writes nothing, so its own tail cannot say the OS left it unrun. The worker before it can.
    // One extra budget for it lasted one release: on 0.70.0 a hidden Mac used it up (crash 2),
    // so the fork now waits for as long as the app stays behind, and counts only after one full
    // budget with the app in front.
    describe('a silent fork after a worker the OS did not run', () => {
      interface SilentForkSetup {
        held?: boolean;
        focused?: boolean;
        previousWroteGap?: boolean;
        /** Main's own App Nap activity when it differs from `held`: `unsupported` is any platform but macOS. */
        activity?: 'held' | 'none' | 'unsupported';
      }

      /** Whether the app is in front, read on every firing, so a case can bring it forward. */
      const appState = { focused: false };

      afterEach(() => {
        setRunStateSource(null);
        setAppNapActivitySource(null);
      });

      /** A first worker that wrote a gap line (or not) and exited, then a second fork that stays silent. */
      async function silentForkAfterGap({ held = true, focused = false, previousWroteGap = true, activity }: SilentForkSetup = {}) {
        appState.focused = focused;
        setRunStateSource({ mainWindow: () => null, appFocused: () => appState.focused });
        // Main's own activity: `held` only on macOS, where the holder's begin succeeded.
        const mainActivity = activity ?? (held ? 'held' : 'none');
        setAppNapActivitySource(() => mainActivity);
        const policy = new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 5, backoffMs: [0] });
        const recordCrash = vi.spyOn(policy, 'recordCrash');
        const client = new RetrievalClient(policy);
        client.setAppNapHeld(held);
        const firstCall = client.call('projects.summaries', { projectIds: [] }, { timeoutMs: null });
        firstCall.catch(() => undefined);
        const firstChild = lastChild();
        firstChild.emit('spawn');
        firstChild.emit('message', { type: 'ready' });
        await flush();
        if (previousWroteGap) writeNotScheduledLine(firstChild);
        firstChild.emit('exit', 1);
        await expect(firstCall).rejects.toBeInstanceOf(RetrievalUnavailableError);
        recordCrash.mockClear();

        const call = client.call('projects.summaries', { projectIds: [] }, { timeoutMs: null });
        call.catch(() => undefined);
        const child = lastChild();
        expect(child).not.toBe(firstChild);
        child.emit('spawn');
        return { client, recordCrash, call, child };
      }

      // Red-green: on 0.70.0 the fork got one extra budget and then counted with the app still
      // in the background (DESKTOP-63, crash 2: `ready_timer_late=1-5s worker_gap=no`).
      it('waits budget after budget in the background with main held, and counts no crash', async () => {
        vi.useFakeTimers();
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { client, recordCrash, call, child } = await silentForkAfterGap();
        try {
          expireReadyTimer();
          expireReadyTimer();
          expireReadyTimer();

          expect(recordCrash).not.toHaveBeenCalled();
          expect(child.kill).not.toHaveBeenCalled();
          // Said once, not once a budget.
          expect(info.mock.calls.filter(([line]) => String(line).includes('waiting until the app is in front'))).toHaveLength(1);

          child.emit('message', { type: 'ready' });
          await flush();
          const [request] = sent(child, 'request');
          child.emit('message', { type: 'reply', id: request.id, ok: true, result: [] });
          await expect(call).resolves.toEqual([]);
        } finally {
          client.dispose();
          info.mockRestore();
          warn.mockRestore();
        }
      });

      it('counts it one full budget after a firing finds the app in front', async () => {
        vi.useFakeTimers();
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { client, recordCrash, call, child } = await silentForkAfterGap();
        try {
          expireReadyTimer();
          expireReadyTimer();
          appState.focused = true;
          expireReadyTimer();
          expect(recordCrash).not.toHaveBeenCalled();
          expect(info).toHaveBeenCalledWith(expect.stringContaining('the app is in front and the retrieval worker has not started'));

          expireReadyTimer();
          expect(recordCrash).toHaveBeenCalledTimes(1);
          expect(recordCrash).toHaveBeenCalledWith(null, expect.anything(), { cause: 'ready_timeout', spawned: true, readyTimerLate: 'on_time', workerNotScheduled: false, appNapActivity: 'unreported' });
          expect(child.kill).toHaveBeenCalledTimes(1);
          await expect(call).rejects.toThrow('did not start in time');
        } finally {
          client.dispose();
          info.mockRestore();
          warn.mockRestore();
        }
      });

      it('gives each return to the front its own budget', async () => {
        vi.useFakeTimers();
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { client, recordCrash, child } = await silentForkAfterGap();
        try {
          expireReadyTimer();
          appState.focused = true;
          expireReadyTimer();
          appState.focused = false;
          expireReadyTimer();
          appState.focused = true;
          expireReadyTimer();
          expect(recordCrash).not.toHaveBeenCalled();

          expireReadyTimer();
          expect(recordCrash).toHaveBeenCalledTimes(1);
          expect(child.kill).toHaveBeenCalledTimes(1);
        } finally {
          client.dispose();
          info.mockRestore();
          warn.mockRestore();
        }
      });

      // Red-green, DESKTOP-63 on 0.70.0, crash 3 (`ready_timer_late=on_time worker_gap=no`): a
      // worker with gap lines went, then a silent fork went with no crash of its own, and its empty
      // tail cleared the evidence. The fork after it counted on its first budget.
      it('carries the gap across a silent fork that went with no crash', async () => {
        vi.useFakeTimers();
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        appState.focused = true;
        setRunStateSource({ mainWindow: () => null, appFocused: () => appState.focused });
        setAppNapActivitySource(() => 'held');
        const policy = new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 5, backoffMs: [0] });
        const recordCrash = vi.spyOn(policy, 'recordCrash');
        const client = new RetrievalClient(policy);
        client.setAppNapHeld(true);
        try {
          // Fork A writes a gap line and is killed for not starting, with the app in front.
          const callOnA = client.call('projects.summaries', { projectIds: [] }, { timeoutMs: null });
          callOnA.catch(() => undefined);
          const forkA = lastChild();
          forkA.emit('spawn');
          writeNotScheduledLine(forkA);
          expireReadyTimer();
          expireReadyTimer();
          expect(forkA.kill).toHaveBeenCalledTimes(1);
          recordCrash.mockClear();

          // Fork B never writes a line, and goes with no crash: a project close drops it.
          const callOnB = client.call('projects.summaries', { projectIds: [] }, { timeoutMs: null });
          callOnB.catch(() => undefined);
          const forkB = lastChild();
          expect(forkB).not.toBe(forkA);
          forkB.emit('spawn');
          const closing = client.closeProject('project-1');
          await vi.advanceTimersByTimeAsync(3_000);
          expect(forkB.kill).toHaveBeenCalledTimes(1);
          await vi.advanceTimersByTimeAsync(3_000);
          await closing;
          expect(recordCrash).not.toHaveBeenCalled();

          // Fork C stays silent in the background with main held.
          appState.focused = false;
          const callOnC = client.call('projects.summaries', { projectIds: [] }, { timeoutMs: null });
          callOnC.catch(() => undefined);
          const forkC = lastChild();
          expect(forkC).not.toBe(forkB);
          forkC.emit('spawn');
          expireReadyTimer();
          expireReadyTimer();
          expireReadyTimer();

          expect(recordCrash).not.toHaveBeenCalled();
          expect(forkC.kill).not.toHaveBeenCalled();
        } finally {
          client.dispose();
          info.mockRestore();
          warn.mockRestore();
        }
      });

      // A call does not wait with the fork: an MCP tool or the viewer degrades after its budget.
      it('fails a call queued on it after the call\'s own budget, and leaves the fork starting', async () => {
        vi.useFakeTimers();
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { client, recordCrash, child } = await silentForkAfterGap();
        try {
          const interactive = client.call('transcript.recapTail', { projectId: 'project-1', agentSessionId: 'session-1', maxChars: 100 });
          interactive.catch(() => undefined);
          await vi.advanceTimersByTimeAsync(INTERACTIVE_TIMEOUT_MS);

          await expect(interactive).rejects.toBeInstanceOf(RetrievalUnavailableError);
          await expect(interactive).rejects.toThrow('has not started');
          expect(recordCrash).not.toHaveBeenCalled();
          expect(child.kill).not.toHaveBeenCalled();
          expect(sent(child, 'shutdown')).toHaveLength(0);
        } finally {
          client.dispose();
          info.mockRestore();
          warn.mockRestore();
        }
      });

      // Red-green: gating the wait on `appNapHeld`, which `setAppNapHeld` sets on every platform,
      // makes both cases below wait forever off macOS, where no OS leaves the worker unrun.
      it('counts a silent fork on its first budget off macOS, whatever the held flag says', async () => {
        vi.useFakeTimers();
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { client, recordCrash, call, child } = await silentForkAfterGap({ activity: 'unsupported' });
        try {
          expireReadyTimer();

          expect(recordCrash).toHaveBeenCalledTimes(1);
          expect(recordCrash).toHaveBeenCalledWith(null, expect.anything(), expect.objectContaining({ cause: 'ready_timeout' }));
          expect(child.kill).toHaveBeenCalledTimes(1);
          await expect(call).rejects.toThrow('did not start in time');
        } finally {
          client.dispose();
          info.mockRestore();
          warn.mockRestore();
        }
      });

      it('gives a fork that wrote its own gap line one re-arm and then counts it off macOS', async () => {
        vi.useFakeTimers();
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { client, recordCrash, call, child } = await silentForkAfterGap({ activity: 'unsupported', previousWroteGap: false });
        try {
          writeNotScheduledLine(child);
          expireReadyTimer();
          expect(recordCrash).not.toHaveBeenCalled();
          expect(child.kill).not.toHaveBeenCalled();

          expireReadyTimer();
          expect(recordCrash).toHaveBeenCalledTimes(1);
          expect(recordCrash).toHaveBeenCalledWith(null, expect.anything(), expect.objectContaining({ cause: 'ready_timeout', workerNotScheduled: true }));
          expect(child.kill).toHaveBeenCalledTimes(1);
          await expect(call).rejects.toThrow('did not start in time');
        } finally {
          client.dispose();
          info.mockRestore();
          warn.mockRestore();
        }
      });

      // Red-green: without `gapRearmed = true` in the front-budget branch the fork's own gap
      // line buys a second budget in front.
      it('gives a fork with its own gap line exactly one budget once the app is in front', async () => {
        vi.useFakeTimers();
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { client, recordCrash, call, child } = await silentForkAfterGap({ previousWroteGap: false });
        try {
          writeNotScheduledLine(child);
          expireReadyTimer();
          expireReadyTimer();
          expireReadyTimer();
          expect(recordCrash).not.toHaveBeenCalled();
          expect(child.kill).not.toHaveBeenCalled();

          appState.focused = true;
          expireReadyTimer();
          expect(recordCrash).not.toHaveBeenCalled();

          expireReadyTimer();
          expect(recordCrash).toHaveBeenCalledTimes(1);
          expect(child.kill).toHaveBeenCalledTimes(1);
          await expect(call).rejects.toThrow('did not start in time');
        } finally {
          client.dispose();
          info.mockRestore();
          warn.mockRestore();
        }
      });

      // Red-green: if `markReady` did not clear the carry, fork C would inherit fork A's gap
      // line through B and wait in the background instead of counting.
      it('clears the carried gap when a fork says ready', async () => {
        vi.useFakeTimers();
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        appState.focused = false;
        setRunStateSource({ mainWindow: () => null, appFocused: () => appState.focused });
        setAppNapActivitySource(() => 'held');
        const policy = new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 5, backoffMs: [0] });
        const recordCrash = vi.spyOn(policy, 'recordCrash');
        const client = new RetrievalClient(policy);
        client.setAppNapHeld(true);
        try {
          // Fork A writes a gap line and exits before it is ready.
          const callOnA = client.call('projects.summaries', { projectIds: [] }, { timeoutMs: null });
          callOnA.catch(() => undefined);
          const forkA = lastChild();
          forkA.emit('spawn');
          writeNotScheduledLine(forkA);
          forkA.emit('exit', 1);
          await expect(callOnA).rejects.toBeInstanceOf(RetrievalUnavailableError);

          // Fork B says ready, which clears the carry, then exits with no gap line.
          const callOnB = client.call('projects.summaries', { projectIds: [] }, { timeoutMs: null });
          callOnB.catch(() => undefined);
          const forkB = lastChild();
          expect(forkB).not.toBe(forkA);
          forkB.emit('spawn');
          forkB.emit('message', { type: 'ready' });
          await flush();
          forkB.emit('exit', 1);
          await expect(callOnB).rejects.toBeInstanceOf(RetrievalUnavailableError);
          recordCrash.mockClear();

          // Fork C is silent in the background with main held: nothing says the OS left it unrun.
          const callOnC = client.call('projects.summaries', { projectIds: [] }, { timeoutMs: null });
          callOnC.catch(() => undefined);
          const forkC = lastChild();
          expect(forkC).not.toBe(forkB);
          forkC.emit('spawn');
          expireReadyTimer();

          expect(recordCrash).toHaveBeenCalledTimes(1);
          expect(recordCrash).toHaveBeenCalledWith(null, expect.anything(), expect.objectContaining({ cause: 'ready_timeout' }));
          expect(forkC.kill).toHaveBeenCalledTimes(1);
          await expect(callOnC).rejects.toThrow('did not start in time');
        } finally {
          client.dispose();
          info.mockRestore();
          warn.mockRestore();
        }
      });

      // A call's failure on its own budget is not the fork's: the fork's readiness still resolves.
      it('lets a new call use the fork once it says ready after a queued call failed on its budget', async () => {
        vi.useFakeTimers();
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { client, recordCrash, child } = await silentForkAfterGap();
        try {
          const queued = client.call('transcript.recapTail', { projectId: 'project-1', agentSessionId: 'session-1', maxChars: 100 });
          queued.catch(() => undefined);
          await vi.advanceTimersByTimeAsync(INTERACTIVE_TIMEOUT_MS);
          await expect(queued).rejects.toThrow('has not started');

          child.emit('message', { type: 'ready' });
          await flush();
          const next = client.call('transcript.recapTail', { projectId: 'project-1', agentSessionId: 'session-1', maxChars: 100 });
          await flush();
          const request = sent(child, 'request').at(-1);
          expect(request?.method).toBe('transcript.recapTail');
          child.emit('message', { type: 'reply', id: request?.id, ok: true, result: 'tail' });
          await expect(next).resolves.toBe('tail');
          expect(recordCrash).not.toHaveBeenCalled();
        } finally {
          client.dispose();
          info.mockRestore();
          warn.mockRestore();
        }
      });

      it('rejects a queued call from the fork\'s exit, and leaves no timer to fire after it', async () => {
        vi.useFakeTimers();
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { client, child } = await silentForkAfterGap();
        try {
          const queued = client.call('transcript.recapTail', { projectId: 'project-1', agentSessionId: 'session-1', maxChars: 100 });
          const outcome = queued.then(() => null, (error: unknown) => error);
          child.emit('exit', 1);

          const error = await outcome;
          expect(error).toBeInstanceOf(RetrievalUnavailableError);
          expect((error as Error).message).toContain('exited before it was ready');
          expect((error as Error).message).not.toContain('has not started');

          // The call's own budget timer was cleared by the settled readiness: a late firing
          // would reject a second time, which vitest reports as an unhandled rejection.
          await vi.advanceTimersByTimeAsync(INTERACTIVE_TIMEOUT_MS * 2);
        } finally {
          client.dispose();
          info.mockRestore();
          warn.mockRestore();
        }
      });

      it.each([
        { label: 'the app is in front', setup: { focused: true } },
        { label: 'main holds no App Nap activity', setup: { held: false } },
        { label: 'the worker before it wrote no gap line', setup: { previousWroteGap: false } },
      ])('counts the crash at once when $label', async ({ setup }) => {
        vi.useFakeTimers();
        const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
        const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { client, recordCrash, call, child } = await silentForkAfterGap(setup);
        try {
          expireReadyTimer();

          expect(recordCrash).toHaveBeenCalledTimes(1);
          expect(child.kill).toHaveBeenCalledTimes(1);
          await expect(call).rejects.toThrow('did not start in time');
        } finally {
          client.dispose();
          info.mockRestore();
          warn.mockRestore();
        }
      });
    });

    async function readyWorker():Promise<{ client: RetrievalClient; recordCrash: ReturnType<typeof vi.spyOn>; child: FakeChild }> {
      const policy = new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 3 });
      const recordCrash = vi.spyOn(policy, 'recordCrash');
      const client = new RetrievalClient(policy);
      void client.call('projects.summaries', { projectIds: [] }, { timeoutMs: null }).catch(() => undefined);
      const child = lastChild();
      child.emit('message', { type: 'ready' });
      await flush();
      return { client, recordCrash, child };
    }

    // Red-green: before the gap re-arm this killed the worker on the call's first budget.
    it('gives a call whose window holds a new not-scheduled line its budget once more', async () => {
      vi.useFakeTimers();
      const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
      const { client, recordCrash, child } = await readyWorker();
      try {
        const call = client.call('transcript.recapTail', { projectId: 'project-1', agentSessionId: 'session-1', maxChars: 100 });
        await flush();
        writeNotScheduledLine(child);
        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);

        expect(recordCrash).not.toHaveBeenCalled();
        expect(child.kill).not.toHaveBeenCalled();
        expect(info).toHaveBeenCalledWith(expect.stringContaining('not scheduled while transcript.recapTail waited'));

        const request = sent(child, 'request').at(-1);
        child.emit('message', { type: 'reply', id: request?.id, ok: true, result: 'tail' });
        await expect(call).resolves.toBe('tail');
      } finally {
        client.dispose();
        info.mockRestore();
      }
    });

    // A call gets both re-arms, one for a main-late firing and one for a not-scheduled window,
    // so three budgets in all. The first firing's lateness survives into the crash record.
    it('gives a call a main-late re-arm and a gap re-arm, and the crash keeps the first firing\'s lateness', async () => {
      vi.useFakeTimers();
      const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { client, recordCrash, child } = await readyWorker();
      try {
        const call = client.call('projects.summaries', { projectIds: ['project-1'] });
        call.catch(() => undefined);
        await flush();
        // Main's clock jumps 10 s past the budget, so the first firing is 10 s late.
        vi.setSystemTime(Date.now() + 10_000);
        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);
        expect(recordCrash).not.toHaveBeenCalled();
        expect(info).toHaveBeenCalledWith(expect.stringContaining('timer fired'));

        // The second window holds a new not-scheduled line: the gap re-arm, a third budget.
        writeNotScheduledLine(child);
        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);
        expect(recordCrash).not.toHaveBeenCalled();
        expect(child.kill).not.toHaveBeenCalled();
        expect(info).toHaveBeenCalledWith(expect.stringContaining('not scheduled while projects.summaries waited'));

        // The third budget is the last, and the line is the same one already counted.
        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);
        await expect(call).rejects.toBeInstanceOf(RetrievalUnavailableError);
        expect(recordCrash).toHaveBeenCalledTimes(1);
        expect(recordCrash).toHaveBeenCalledWith(null, expect.anything(), expect.objectContaining({
          cause: 'request_timeout',
          workerNotScheduled: true,
          requestTimerLate: '5-30s',
        }));
        expect(child.kill).toHaveBeenCalledTimes(1);
      } finally {
        client.dispose();
        info.mockRestore();
        warn.mockRestore();
      }
    });

    it('still kills a worker whose call misses the second budget too, and says it was not scheduled', async () => {
      vi.useFakeTimers();
      const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { client, recordCrash, child } = await readyWorker();
      try {
        const call = client.call('projects.summaries', { projectIds: ['project-1'] });
        await flush();
        writeNotScheduledLine(child);
        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);
        writeNotScheduledLine(child);
        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);

        await expect(call).rejects.toBeInstanceOf(RetrievalUnavailableError);
        expect(recordCrash).toHaveBeenCalledTimes(1);
        expect(recordCrash).toHaveBeenCalledWith(null, expect.anything(), expect.objectContaining({ cause: 'request_timeout', workerNotScheduled: true }));
        expect(child.kill).toHaveBeenCalledTimes(1);
      } finally {
        client.dispose();
        info.mockRestore();
        warn.mockRestore();
      }
    });

    it('does not count a not-scheduled line written before the call was sent', async () => {
      vi.useFakeTimers();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { client, recordCrash, child } = await readyWorker();
      try {
        writeNotScheduledLine(child);
        const call = client.call('projects.summaries', { projectIds: ['project-1'] });
        await flush();
        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);

        await expect(call).rejects.toBeInstanceOf(RetrievalUnavailableError);
        expect(recordCrash).toHaveBeenCalledWith(null, expect.anything(), expect.objectContaining({ cause: 'request_timeout', workerNotScheduled: false }));
        expect(child.kill).toHaveBeenCalledTimes(1);
      } finally {
        client.dispose();
        warn.mockRestore();
      }
    });
  });

  // Sentry DESKTOP-63 on 0.69.0: `request_timeout method=transcript.trailRead worker_gap=no
  // app_nap=held`, from a backgrounded Mac whose worker tail held eleven gap lines of 4 to 15 s.
  // The worker's stderr here comes from the watchdog's REAL thread source on a modeled schedule
  // (`watchdog-thread-model.ts`), so what decides whether a gap line exists is the shipped rule.
  describe('a gap the worker\'s own watchdog writes, on a modeled schedule', () => {
    /** Main's fake clock and the watchdog's modeled clock, moved together. */
    function modeledWorkerClock(child: FakeChild): { run: (toMs: number) => void; gap: (toMs: number) => void } {
      const model = startWatchdogThreadModel({ write: (text) => child.stderr.emit('data', Buffer.from(text)) });
      let nowMs = 0;
      return {
        // The OS runs the worker: a check every second, each on time.
        run(toMs: number): void {
          while (nowMs + WATCHDOG_CHECK_INTERVAL_MS <= toMs) {
            nowMs += WATCHDOG_CHECK_INTERVAL_MS;
            vi.advanceTimersByTime(WATCHDOG_CHECK_INTERVAL_MS);
            model.checkAt(nowMs);
          }
        },
        // The OS runs nothing of the worker until `toMs`, while main keeps running.
        gap(toMs: number): void {
          vi.advanceTimersByTime(toMs - nowMs);
          nowMs = toMs;
          model.checkAt(nowMs);
        },
      };
    }

    /** A ready worker that said it holds its activity, with the app focused, not, or unknown (null). */
    async function readyHeldWorker(focused: boolean | null, held = true): Promise<{ client: RetrievalClient; recordCrash: ReturnType<typeof vi.spyOn>; child: FakeChild }> {
      if (focused !== null) setRunStateSource({ mainWindow: () => null, appFocused: () => focused });
      const policy = new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 3 });
      const recordCrash = vi.spyOn(policy, 'recordCrash');
      const client = new RetrievalClient(policy);
      void client.call('projects.summaries', { projectIds: [] }, { timeoutMs: null }).catch(() => undefined);
      const child = lastChild();
      child.emit('message', { type: 'ready' });
      if (held) child.emit('message', { type: 'appNapState', state: 'held' });
      await flush();
      return { client, recordCrash, child };
    }

    function replyToLastRequest(child: FakeChild): void {
      const request = sent(child, 'request').at(-1);
      child.emit('message', { type: 'reply', id: request?.id, ok: true, result: [] });
    }

    let info: ReturnType<typeof vi.spyOn>;
    let warn: ReturnType<typeof vi.spyOn>;
    beforeEach(() => {
      vi.useFakeTimers();
      info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
      warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });
    afterEach(() => {
      setRunStateSource(null);
      info.mockRestore();
      warn.mockRestore();
    });

    // Red-green: the watchdog wrote at most one gap line a minute, so the gap inside this call's
    // window, 20 s after the last line, left no line, and the worker was killed as stuck.
    it('re-arms a call whose window holds a gap that came 20 s after the previous one', async () => {
      const { client, recordCrash, child } = await readyHeldWorker(null);
      const clock = modeledWorkerClock(child);
      try {
        clock.run(1_000);
        clock.gap(6_000);
        clock.run(26_000);
        const call = client.call('projects.summaries', { projectIds: ['project-1'] });
        await flush();
        clock.run(28_000);
        clock.gap(34_000);
        clock.run(41_000);

        expect(recordCrash).not.toHaveBeenCalled();
        expect(child.kill).not.toHaveBeenCalled();
        expect(info).toHaveBeenCalledWith(expect.stringContaining('not scheduled while projects.summaries waited'));
        replyToLastRequest(child);
        await expect(call).resolves.toEqual([]);
      } finally {
        client.dispose();
      }
    });

    it('does not fail the call with the app in front, and kills the worker as before', async () => {
      const { client, recordCrash, child } = await readyHeldWorker(true);
      client.setWriteLockProbe(() => false);
      const clock = modeledWorkerClock(child);
      try {
        const call = client.call('projects.summaries', { projectIds: ['project-1'] });
        call.catch(() => undefined);
        await flush();
        clock.run(12_000);
        clock.gap(22_000);

        await expect(call).rejects.toBeInstanceOf(RetrievalUnavailableError);
        expect(recordCrash).toHaveBeenCalledWith(null, expect.anything(), expect.objectContaining({ cause: 'request_timeout', workerNotScheduled: false, appNapActivity: 'held' }));
        expect(child.kill).toHaveBeenCalledTimes(1);
      } finally {
        client.dispose();
      }
    });

    it('kills a worker that did not say it holds its activity', async () => {
      const { client, recordCrash } = await readyHeldWorker(false, false);
      client.setWriteLockProbe(() => false);
      try {
        const call = client.call('projects.summaries', { projectIds: ['project-1'] });
        call.catch(() => undefined);
        await flush();
        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);

        await expect(call).rejects.toBeInstanceOf(RetrievalUnavailableError);
        expect(recordCrash).toHaveBeenCalledWith(null, expect.anything(), expect.objectContaining({ cause: 'request_timeout', appNapActivity: 'unreported' }));
      } finally {
        client.dispose();
      }
    });
  });

  // Sentry DESKTOP-63 on 0.70.0, crash 1: `request_timeout method=transcript.trailRead
  // request_timer_late=5-30s worker_gap=yes app_nap=held`. Main's timer was late (one re-arm), the
  // worker wrote a gap line (a second), and the call still had not answered. The tail was a
  // throttled worker working through a backlog, not a hung one, and the kill threw the work away.
  // In the background with the worker held and no write lock held, a timeout now fails the call
  // and leaves the worker running.
  describe('a call timeout in the background, with the worker\'s activity held', () => {
    const GAP_LINE = '[retrieval-worker] process not scheduled for 7 s\n';
    const HELD_STEP_LINE = '[retrieval-worker] event loop held 5 s in method:summary.fingerprint\n';
    /** What else was pending on that Mac, as background jobs with no budget of their own. */
    const BACKLOG = ['transcript.toolCounts', 'archive.session', 'embed.nextBatch', 'db.checkpoint'] as const;

    let appFocused: boolean;
    let info: ReturnType<typeof vi.spyOn>;
    let warn: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      vi.useFakeTimers();
      appFocused = false;
      setRunStateSource({ mainWindow: () => null, appFocused: () => appFocused });
      info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
      warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });
    afterEach(() => {
      setRunStateSource(null);
      info.mockRestore();
      warn.mockRestore();
    });

    /** A ready worker that holds its activity, with crash 1's backlog queued on it. */
    async function workerWithBacklog(): Promise<{ client: RetrievalClient; recordCrash: ReturnType<typeof vi.spyOn>; child: FakeChild; backlog: Array<Promise<unknown>> }> {
      const policy = new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 3 });
      const recordCrash = vi.spyOn(policy, 'recordCrash');
      const client = new RetrievalClient(policy);
      void client.call('projects.summaries', { projectIds: [] }, { timeoutMs: null }).catch(() => undefined);
      const child = lastChild();
      child.emit('message', { type: 'ready' });
      child.emit('message', { type: 'appNapState', state: 'held' });
      await flush();
      const backlog = BACKLOG.map((method) => {
        const pending = client.call(method, {} as never, { timeoutMs: null });
        pending.catch(() => undefined);
        return pending;
      });
      await flush();
      return { client, recordCrash, child, backlog };
    }

    /** Crash 1's call: main's timer fires late, then the worker writes a gap line and a held-step line. */
    async function replayCrashOne(client: RetrievalClient, child: FakeChild): Promise<{ call: Promise<unknown> }> {
      const call = client.call('transcript.trailRead', {} as never);
      call.catch(() => undefined);
      await flush();
      vi.setSystemTime(Date.now() + 8_000);
      vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);
      child.stderr.emit('data', Buffer.from(GAP_LINE));
      child.stderr.emit('data', Buffer.from(HELD_STEP_LINE));
      vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);
      return { call };
    }

    // Red-green: before this the call took its gap re-arm and then killed the worker.
    it('fails the call, keeps the worker and its backlog, and counts it in the log', async () => {
      const { client, recordCrash, child, backlog } = await workerWithBacklog();
      client.setWriteLockProbe(() => false);
      try {
        const { call } = await replayCrashOne(client, child);

        await expect(call).rejects.toBeInstanceOf(RetrievalUnavailableError);
        await expect(call).rejects.toThrow('is behind');
        expect(recordCrash).not.toHaveBeenCalled();
        expect(child.kill).not.toHaveBeenCalled();
        expect(sent(child, 'shutdown')).toHaveLength(0);
        expect(info).toHaveBeenCalledWith(expect.stringContaining('transcript.trailRead did not answer in time with the app in the background; the retrieval worker holds no write lock, left running (1 this run)'));

        // The backlog is still the worker's: a reply to it lands.
        const requests = sent(child, 'request');
        const toolCounts = requests.find((request) => request.method === 'transcript.toolCounts');
        child.emit('message', { type: 'reply', id: toolCounts?.id, ok: true, result: 'counts' });
        await expect(backlog[0]).resolves.toBe('counts');
      } finally {
        client.dispose();
      }
    });

    it('fails each later call the same way, and keeps counting', async () => {
      const { client, recordCrash, child } = await workerWithBacklog();
      client.setWriteLockProbe(() => false);
      try {
        await replayCrashOne(client, child);
        const second = client.call('transcript.trailRead', {} as never);
        second.catch(() => undefined);
        await flush();
        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);

        await expect(second).rejects.toThrow('is behind');
        expect(recordCrash).not.toHaveBeenCalled();
        expect(info).toHaveBeenCalledWith(expect.stringContaining('left running (2 this run)'));
      } finally {
        client.dispose();
      }
    });

    it.each([
      { label: 'the app is in front', arrange: (client: RetrievalClient) => { appFocused = true; client.setWriteLockProbe(() => false); } },
      { label: 'another connection holds the write lock', arrange: (client: RetrievalClient) => client.setWriteLockProbe(() => true) },
      { label: 'no probe is set', arrange: () => undefined },
    ])('kills the worker as before when $label', async ({ arrange }) => {
      const { client, recordCrash, child } = await workerWithBacklog();
      arrange(client);
      try {
        const { call } = await replayCrashOne(client, child);
        // The gap line earned the call its second re-arm, as on 0.70.0; the third firing kills.
        expect(child.kill).not.toHaveBeenCalled();
        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);

        await expect(call).rejects.toThrow('did not answer transcript.trailRead in time');
        expect(recordCrash).toHaveBeenCalledTimes(1);
        expect(recordCrash).toHaveBeenCalledWith(null, expect.anything(), expect.objectContaining({
          cause: 'request_timeout',
          method: 'transcript.trailRead',
          requestTimerLate: '5-30s',
          workerNotScheduled: true,
          appNapActivity: 'held',
        }));
        expect(child.kill).toHaveBeenCalledTimes(1);
      } finally {
        client.dispose();
      }
    });

    it('kills the worker, and reports the probe, when the probe cannot answer', async () => {
      const { client, recordCrash, child } = await workerWithBacklog();
      const probeFailure = Object.assign(new Error('The database connection is not open'), { name: 'TypeError' });
      client.setWriteLockProbe(() => { throw probeFailure; });
      try {
        const { call } = await replayCrashOne(client, child);
        vi.advanceTimersByTime(INTERACTIVE_TIMEOUT_MS);

        await expect(call).rejects.toThrow('did not answer transcript.trailRead in time');
        expect(recordCrash).toHaveBeenCalledTimes(1);
        expect(child.kill).toHaveBeenCalledTimes(1);
        expect(mockReportHandledError).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({ source: 'retrieval_write_lock_probe', stage: 'call_timeout' }),
          expect.anything(),
          undefined,
          'error',
        );
      } finally {
        client.dispose();
      }
    });
  });

  it('leaves a worker that says ready inside its budget running, however long it then lives', async () => {
    vi.useFakeTimers();
    const client = new RetrievalClient();
    // No call budget of its own, so only the ready timer could kill the worker.
    const call = client.call('projects.summaries', { projectIds: [] }, { timeoutMs: null });
    const child = lastChild();

    vi.advanceTimersByTime(READY_TIMEOUT_MS - 1);
    child.emit('message', { type: 'ready' });
    await flush();
    vi.advanceTimersByTime(10 * READY_TIMEOUT_MS);

    expect(child.kill).not.toHaveBeenCalled();
    const [request] = sent(child, 'request');
    child.emit('message', { type: 'reply', id: request.id, ok: true, result: [] });
    await expect(call).resolves.toEqual([]);
    client.dispose();
  });

  it('returns from closeProject at once, not after its timeout, when the worker exits while the close is pending', async () => {
    vi.useFakeTimers();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const client = new RetrievalClient(new UtilityRestartPolicy({ service: 'test-retrieval', maxCrashes: 5, backoffMs: [0] }));
    try {
      void client.call('projects.summaries', { projectIds: [] }).catch(() => undefined);
      const child = lastChild();
      child.emit('message', { type: 'ready' });
      await flush();
      let closed = false;
      const closing = client.closeProject('project-1').then(() => { closed = true; });
      await settleMicrotasks();
      expect(sent(child, 'request').some((message) => message.method === 'project.close')).toBe(true);
      expect(closed).toBe(false);

      child.emit('exit', 1);
      // No timer is advanced: a close that waited out its timeout stays pending here.
      await settleMicrotasks();

      expect(closed).toBe(true);
      // A worker that already exited holds no handle, so there is nothing to stop.
      expect(child.kill).not.toHaveBeenCalled();
      await closing;
    } finally {
      client.dispose();
      warn.mockRestore();
    }
  });

  it('disposes synchronously: kills the worker, fails pending calls, and refuses new ones', async () => {
    const client = new RetrievalClient();
    const call = client.call('projects.summaries', { projectIds: [] });
    const child = lastChild();
    client.dispose();
    expect(child.kill).toHaveBeenCalled();
    expect(sent(child, 'shutdown')).toHaveLength(1);
    await expect(call).rejects.toBeInstanceOf(RetrievalUnavailableError);
    await expect(client.call('projects.summaries', { projectIds: [] })).rejects.toBeInstanceOf(RetrievalUnavailableError);
    // The disposal kill is not a crash.
    child.emit('exit', 0);
    expect(forkedChildren).toHaveLength(1);
  });
});

// The watchdog's own tests override every interval, so none of them would notice a production
// default drifting past the kill. These pin the defaults against the 15 s kill they were chosen for.
describe('event-loop watchdog production defaults against the interactive kill', () => {
  it('writes its line well inside INTERACTIVE_TIMEOUT_MS', () => {
    // One extra check: the first check after a hold begins can still see the last heartbeat.
    const worstCaseFirstLineMs = (WATCHDOG_HELD_CHECKS + 1) * WATCHDOG_CHECK_INTERVAL_MS;
    expect(worstCaseFirstLineMs).toBeLessThan(INTERACTIVE_TIMEOUT_MS);
  });

  it('beats more often than it checks, so a healthy loop never reads as held', () => {
    expect(HEARTBEAT_INTERVAL_MS).toBeLessThan(WATCHDOG_CHECK_INTERVAL_MS);
  });
});
