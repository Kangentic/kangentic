/**
 * A run-end write that lands after a project delete closed its database reports nothing
 * (Sentry DESKTOP-64).
 *
 * A project delete kills every session. Each exit fires `captureGitChurn`,
 * `refineTranscriptTokens` and `refineTranscriptToolCounts`, and their reads settle after
 * `closeProjectDb`. The write then runs on the closed handle, and better-sqlite3 throws
 * `TypeError: The database connection is not open`. The churn of a project that is gone has
 * nowhere to go, so that is not a defect. `fillEarlierRunResultTokens`, started at spawn and
 * queued behind the same reads, meets the same close.
 *
 * Each test closes a real better-sqlite3 database while the read is pending, so the error
 * the write meets is the driver's own. That is the point: it proves `isClosedConnectionError`
 * matches the exact text this better-sqlite3 version throws.
 *
 * Red-green, one reverted line per test:
 * - `git-stats-capture.ts`: drop `if (isClosedConnectionError(error)) return;` in the churn `.catch`.
 * - `session-metrics.ts`: drop the `!isClosedConnectionError(error)` guard on the report in
 *   `refineTranscriptTokens`, `refineTranscriptToolCounts`, `readEarlierRunWindow`'s write or
 *   `readEarlierRunToolResultTokens` (step `earlier_result_tokens`, covered by the
 *   `readTranscriptToolResultTokens` test).
 *
 * Tier: Unit.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';

const pending = vi.hoisted(() => {
  interface Deferred {
    promise: Promise<unknown>;
    resolve: (value: unknown) => void;
  }
  const deferred = (): Deferred => {
    let resolve: (value: unknown) => void = () => undefined;
    const promise = new Promise<unknown>((settle) => { resolve = settle; });
    return { promise, resolve };
  };
  // `retrieval` keeps the latest read per method. `calls` keeps every read, with its arguments,
  // for a test that has two reads of one method pending (the live run's and an earlier run's).
  const calls: Array<{ method: string; args: Record<string, unknown>; read: Deferred }> = [];
  return { deferred, churn: deferred(), retrieval: new Map<string, Deferred>(), calls };
});

vi.mock('../../src/main/git/diff-service', () => ({
  DiffService: class {
    getChurnSummary(): Promise<unknown> {
      return pending.churn.promise;
    }
  },
}));
vi.mock('../../src/main/git/git-read-queue', () => ({
  GitReadPriority: { BACKGROUND: 0 },
  viaGitRead: <Result>(read: () => Promise<Result>) => read(),
}));
// The project folder stands for one git can read.
vi.mock('../../src/main/git/git-checks', () => ({ isInsideGitCheckout: () => true }));

// Each transcript read waits on a promise the test settles, one per method.
vi.mock('../../src/main/retrieval/retrieval-client', () => ({
  RetrievalUnavailableError: class extends Error {},
  retrievalClient: {
    on: vi.fn(),
    call: vi.fn((method: string, args: Record<string, unknown>) => {
      const read = pending.deferred();
      pending.retrieval.set(method, read);
      pending.calls.push({ method, args, read });
      return read.promise;
    }),
    notifyRunning: vi.fn(),
    closeProject: vi.fn(async () => undefined),
    unavailableReason: null,
  },
}));

import { agentRegistry } from '../../src/main/agent/agent-registry';
import { captureGitChurn } from '../../src/main/ipc/handlers/git-stats-capture';
import {
  drainTranscriptReadQueueForTests,
  fillEarlierRunResultTokens,
  readTranscriptToolResultTokens,
  refineTranscriptTokens,
  refineTranscriptToolCounts,
  resetResultTokenFillsForTests,
} from '../../src/main/ipc/handlers/session-metrics';
import { handlerStepReporter } from '../../src/main/ipc/helpers/handler-step-report';
import { SessionRepository } from '../../src/main/db/repositories/session-repository';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import { UsageHistoryRepository } from '../../src/main/db/repositories/usage-history-repository';
import { insertSessionRecord, insertTask, openMigratedProjectDatabase } from './helpers/earlier-run-fixture';
import type { AgentAdapter } from '../../src/main/agent/agent-adapter';
import type { SessionManager } from '../../src/main/pty/session-manager';
import type { PerToolStat, Task } from '../../src/shared/types';

const TASK_ID = 'task-a';
const RECORD_ID = 'record-1';
const RUN_STARTED_AT = '2026-11-29T08:00:00.000Z';
const NON_ZERO_CHURN = { linesAdded: 42, linesRemoved: 7, filesChanged: 3 };

let database: Database.Database;
let report: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  pending.churn = pending.deferred();
  pending.retrieval.clear();
  pending.calls.length = 0;
  resetResultTokenFillsForTests();
  database = openMigratedProjectDatabase();
  insertTask(database, TASK_ID);
  report = vi.spyOn(handlerStepReporter, 'report');
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  if (database.open) database.close();
  vi.restoreAllMocks();
});

/** Let a settled read's `.then` and `.catch` run. */
function settle(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

/** The pending read of `method`, once the code under test has started it. */
async function pendingRead(method: string): Promise<{ resolve: (value: unknown) => void }> {
  await vi.waitFor(() => expect(pending.retrieval.has(method)).toBe(true));
  return pending.retrieval.get(method)!;
}

describe('captureGitChurn', () => {
  function capture(): void {
    const task = new TaskRepository(database).getById(TASK_ID) as Task;
    captureGitChurn({ ...task, worktree_path: null }, new SessionRepository(database), new UsageHistoryRepository(database), RECORD_ID, '/mock/project', 'main');
  }

  it('writes the churn when the database is still open', async () => {
    insertSessionRecord(database, { id: RECORD_ID, taskId: TASK_ID, startedAt: RUN_STARTED_AT });
    capture();
    pending.churn.resolve(NON_ZERO_CHURN);
    await settle();

    const row = database.prepare('SELECT lines_added, lines_removed, files_changed FROM sessions WHERE id = ?').get(RECORD_ID);
    expect(row).toEqual({ lines_added: 42, lines_removed: 7, files_changed: 3 });
    expect(report).not.toHaveBeenCalled();
  });

  it('reports nothing when a project delete closed the database before the read settled', async () => {
    insertSessionRecord(database, { id: RECORD_ID, taskId: TASK_ID, startedAt: RUN_STARTED_AT });
    capture();
    database.close();
    pending.churn.resolve(NON_ZERO_CHURN);

    await vi.waitFor(() => expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('[GIT_STATS] Churn read failed')));
    await settle();
    expect(console.warn).toHaveBeenCalledWith('[GIT_STATS] Churn read failed for task task-a: TypeError');
    expect(report).not.toHaveBeenCalled();
  });
});

describe('the transcript refinements', () => {
  /** Resolves the transcript read for agent `stub-agent` from the record's id and cwd. */
  function stubManager(): SessionManager {
    vi.spyOn(agentRegistry, 'get').mockReturnValue({
      name: 'stub-agent',
      scopesTranscriptReadsByTime: true,
      transcriptUsage: vi.fn(),
      transcriptToolCounts: vi.fn(),
    } as unknown as AgentAdapter);
    return {
      getSessionAgentName: vi.fn(() => 'stub-agent'),
      getUsageCache: vi.fn(() => ({})),
      getSession: vi.fn(() => ({ startedAt: RUN_STARTED_AT })),
      remoteTranscriptSettled: vi.fn(() => null),
    } as unknown as SessionManager;
  }

  it('refineTranscriptTokens reports nothing for a write on the closed database', async () => {
    insertSessionRecord(database, { id: RECORD_ID, taskId: TASK_ID, startedAt: RUN_STARTED_AT });
    // Spies keep the real write, so the closed handle's own error is what it throws.
    const writeSpy = vi.spyOn(SessionRepository.prototype, 'updateTranscriptTokens');
    refineTranscriptTokens(stubManager(), new SessionRepository(database), RECORD_ID, RECORD_ID);
    const read = await pendingRead('transcript.usage');
    database.close();
    read.resolve({ inputTokens: 1_200, outputTokens: 340 });
    await drainTranscriptReadQueueForTests();
    await settle();

    // The write ran and met the closed handle, so the silence below is the guard's doing.
    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy.mock.results[0].type).toBe('throw');
    expect(writeSpy.mock.results[0].value).toBeInstanceOf(TypeError);
    expect(report).not.toHaveBeenCalled();
  });

  it('refineTranscriptToolCounts reports nothing for a write on the closed database', async () => {
    insertSessionRecord(database, { id: RECORD_ID, taskId: TASK_ID, startedAt: RUN_STARTED_AT });
    const writeSpy = vi.spyOn(SessionRepository.prototype, 'updateTranscriptToolCounts');
    refineTranscriptToolCounts(stubManager(), new SessionRepository(database), RECORD_ID, RECORD_ID);
    const read = await pendingRead('transcript.toolCounts');
    database.close();
    read.resolve({ toolCallCount: 4, toolBreakdown: [{ toolName: 'Bash', callCount: 4, totalDurationMs: 0, interruptedCount: 0 }] });
    await drainTranscriptReadQueueForTests();
    await settle();

    expect(writeSpy).toHaveBeenCalledTimes(1);
    expect(writeSpy.mock.results[0].type).toBe('throw');
    expect(writeSpy.mock.results[0].value).toBeInstanceOf(TypeError);
    expect(report).not.toHaveBeenCalled();
  });
});

describe('fillEarlierRunResultTokens', () => {
  const LIVE_SESSION_ID = 'live-session';
  const LIVE_STARTED_AT = '2026-11-29T10:00:00.000Z';
  /** Calls, Time and Failed stored at quit, no Tokens. */
  const QUIT_ENDED_ROWS: PerToolStat[] = [{ toolName: 'Read', callCount: 26, totalDurationMs: 4400, interruptedCount: 0 }];

  it('reports nothing for the estimates write on the closed database, and answers unchanged', async () => {
    insertSessionRecord(database, { id: 'run-1', taskId: TASK_ID, startedAt: RUN_STARTED_AT, toolBreakdown: QUIT_ENDED_ROWS });
    insertSessionRecord(database, { id: LIVE_SESSION_ID, taskId: TASK_ID, startedAt: LIVE_STARTED_AT, toolBreakdown: null });
    const adapter = { name: 'stub-agent', sessionType: 'stub_agent', scopesTranscriptReadsByTime: true, transcriptToolResultTokens: vi.fn() } as unknown as AgentAdapter;
    vi.spyOn(agentRegistry, 'get').mockReturnValue(adapter);
    vi.spyOn(agentRegistry, 'getBySessionType').mockReturnValue(adapter);
    const manager = {
      getSession: vi.fn((sessionId: string) => (sessionId === LIVE_SESSION_ID
        ? { id: LIVE_SESSION_ID, taskId: TASK_ID, isolatedSwimlaneId: null, startedAt: LIVE_STARTED_AT }
        : undefined)),
      getSessionAgentName: vi.fn(() => 'stub-agent'),
      getUsageCache: vi.fn(() => ({})),
    } as unknown as SessionManager;

    const fill = fillEarlierRunResultTokens(manager, new SessionRepository(database), LIVE_SESSION_ID, { queued: false });
    const read = await pendingRead('transcript.toolResultTokens');
    database.close();
    read.resolve({ Read: 57_900 });

    expect(await fill).toBe(false);
    expect(report).not.toHaveBeenCalled();
  });

  it('readTranscriptToolResultTokens reports no earlier_result_tokens for the read after the fill on the closed database', async () => {
    insertSessionRecord(database, { id: 'run-1', taskId: TASK_ID, startedAt: RUN_STARTED_AT, toolBreakdown: QUIT_ENDED_ROWS });
    insertSessionRecord(database, { id: LIVE_SESSION_ID, taskId: TASK_ID, startedAt: LIVE_STARTED_AT, toolBreakdown: null });
    const adapter = { name: 'stub-agent', sessionType: 'stub_agent', scopesTranscriptReadsByTime: true, transcriptToolResultTokens: vi.fn() } as unknown as AgentAdapter;
    vi.spyOn(agentRegistry, 'get').mockReturnValue(adapter);
    vi.spyOn(agentRegistry, 'getBySessionType').mockReturnValue(adapter);
    const manager = {
      getSession: vi.fn((sessionId: string) => (sessionId === LIVE_SESSION_ID
        ? { id: LIVE_SESSION_ID, taskId: TASK_ID, isolatedSwimlaneId: null, startedAt: LIVE_STARTED_AT }
        : undefined)),
      getSessionAgentName: vi.fn(() => 'stub-agent'),
      getUsageCache: vi.fn(() => ({})),
    } as unknown as SessionManager;
    // The read after the fill is the one that meets the closed handle.
    const totalsSpy = vi.spyOn(SessionRepository.prototype, 'getEarlierRunToolTotals');

    const result = readTranscriptToolResultTokens(manager, new SessionRepository(database), LIVE_SESSION_ID);
    // Two reads of one method can be pending: the live run's, and the earlier run's, which has a window end.
    await vi.waitFor(() => expect(pending.calls.some((call) => call.args.untilMs !== undefined)).toBe(true));
    database.close();
    for (const call of pending.calls) call.read.resolve(null);

    await expect(result).resolves.toBeNull();
    expect(totalsSpy).toHaveBeenCalledTimes(1);
    expect(totalsSpy.mock.results[0].type).toBe('throw');
    expect(totalsSpy.mock.results[0].value).toBeInstanceOf(TypeError);
    const reportedSteps = report.mock.calls.map((reportCall) => (reportCall[1] as { tags: { step: string } }).tags.step);
    expect(reportedSteps).not.toContain('earlier_result_tokens');
    expect(reportedSteps).not.toContain('live_result_tokens');
  });
});
