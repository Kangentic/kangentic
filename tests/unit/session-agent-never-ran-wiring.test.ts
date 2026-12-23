/**
 * Wiring for the never-ran mark (Sentry DESKTOP-2M): the session manager's
 * `launch-ended-before-agent-ran` reaches `registerSessionHandlers`, which
 * marks the record through the real `SessionRepository` on a real database.
 * The write does not depend on the session still being in the registry, and
 * a resume record that shares its id is left alone.
 *
 * Harness modeled on session-exit-startup-failure-notice.test.ts, with the
 * repository left real.
 */
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import type Database from 'better-sqlite3';

const capturedSessionEventHandlers = new Map<string, (...args: unknown[]) => unknown>();

const hoisted = vi.hoisted(() => ({
  database: null as Database.Database | null,
  shuttingDown: false,
  getProjectDb: vi.fn(),
  report: vi.fn(),
}));

vi.mock('../../src/main/analytics/handled-report', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/analytics/handled-report')>();
  return { ...actual, createChokepointReporter: () => ({ report: hoisted.report, reset: vi.fn() }) };
});

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn(), on: vi.fn() },
}));

vi.mock('../../src/main/db/database', () => ({
  getProjectDb: (...args: unknown[]) => hoisted.getProjectDb(...args),
}));

vi.mock('../../src/main/shutdown-state', () => ({
  isShuttingDown: () => hoisted.shuttingDown,
}));

vi.mock('../../src/main/analytics/analytics', () => ({ trackEvent: vi.fn() }));
vi.mock('../../src/main/ipc/helpers', () => ({
  getProjectRepos: vi.fn(),
  ensureTaskWorktree: vi.fn(async () => {}),
  createTransitionEngine: vi.fn(),
  resolveSpawnOverrides: vi.fn(() => ({})),
  notifySpawnBlocked: vi.fn(),
}));
vi.mock('../../src/main/ipc/handlers/task-move', () => ({ handleTaskMove: vi.fn(async () => {}) }));

import { SessionRepository } from '../../src/main/db/repositories/session-repository';
import { registerSessionHandlers } from '../../src/main/ipc/handlers/sessions';
import { agentRegistry } from '../../src/main/agent/agent-registry';
import type { CliPlace } from '../../src/main/agent/shared/cli-target';
import { withTaskLock } from '../../src/main/ipc/task-lifecycle-lock';
import { retireRecord } from '../../src/main/transition-engine/session-lifecycle';
import { assessResumeConversationWithEvidence, resolveResumeLineage } from '../../src/main/transition-engine/resume-conversation-guard';
import { neverRanBaseRow, openProjectDatabase, readNeverRanAt as readNeverRanAtIn } from './helpers/never-ran-project-db';

const BASE_ROW = neverRanBaseRow('suspended');

function readNeverRanAt(id: string): string | null {
  return readNeverRanAtIn(hoisted.database!, id);
}

function registerAndFire(sessionId: string, event = 'launch-ended-before-agent-ran'): void {
  const context = {
    currentProjectId: 'proj-test',
    mainWindow: { isDestroyed: vi.fn(() => false), webContents: { send: vi.fn() } },
    sessionManager: {
      listSessions: vi.fn(() => []),
      // The session left the registry before the write: nothing here is asked about it.
      getSession: vi.fn(() => undefined),
      getSessionProjectId: vi.fn(() => undefined),
      on: vi.fn((event: string, handler: (...args: unknown[]) => unknown) => {
        capturedSessionEventHandlers.set(event, handler);
      }),
      off: vi.fn(),
    },
    configManager: { getEffectiveConfig: vi.fn(() => ({ git: { defaultBaseBranch: 'main' } })) },
    boardConfigManager: { getDefaultBaseBranch: vi.fn(() => null) },
    terminalSubmitScheduler: { scheduleKeystrokes: vi.fn(), cancel: vi.fn() },
    projectRepo: { getById: vi.fn(() => ({ id: 'proj-test', path: '/mock/project' })) },
  };
  registerSessionHandlers(context as never);
  const handler = capturedSessionEventHandlers.get(event);
  if (!handler) throw new Error(`${event} handler was not registered`);
  handler(sessionId, 'proj-test', 'task-1');
}

beforeEach(() => {
  capturedSessionEventHandlers.clear();
  hoisted.shuttingDown = false;
  hoisted.report.mockClear();
  hoisted.database = openProjectDatabase();
  hoisted.getProjectDb.mockImplementation(() => hoisted.database);
});

/**
 * Sentry DESKTOP-7D: a start whose line ran and whose agent never showed left no
 * mark, so the next start resumed an id no conversation was ever written under.
 * A Claude whose hooks were silent looks the same and holds a real conversation,
 * so the record is marked only when the agent's transcript is nowhere on disk.
 */
describe('launch-ended-agent-unseen', () => {
  const locate = vi.fn<(agentSessionId: string, cwd: string, place: CliPlace | null, transcriptPath?: string | null) => Promise<string | null>>();
  const locateForResume = vi.fn<(agentSessionId: string, cwd: string, place: CliPlace | null) => Promise<string | null>>();
  const runningHomeMayHold = vi.fn<(agentSessionId: string, place: CliPlace | null) => Promise<boolean>>();

  /** The adapter of the other cases has no `runningHomeMayHoldConversation`: this one does. */
  function useAdapterWithRunningHome(): void {
    vi.spyOn(agentRegistry, 'getBySessionType').mockReturnValue({
      locateSessionHistoryFile: locate,
      locateResumeHistoryFile: locateForResume,
      runningHomeMayHoldConversation: runningHomeMayHold,
    } as never);
  }

  beforeEach(() => {
    locate.mockReset();
    locateForResume.mockReset().mockResolvedValue(null);
    runningHomeMayHold.mockReset().mockResolvedValue(false);
    vi.spyOn(agentRegistry, 'getBySessionType').mockReturnValue({ locateSessionHistoryFile: locate, locateResumeHistoryFile: locateForResume } as never);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function verdictOfTheNextResume(repository: SessionRepository): Promise<unknown> {
    const { lineage } = resolveResumeLineage({
      taskRecords: repository.listForTaskNewestFirst('task-1'),
      retiringRecordId: 'session-fresh',
      resumedAgentSessionId: BASE_ROW.agent_session_id,
    });
    const { verdict, promptOwed, evidence } = await assessResumeConversationWithEvidence({
      adapter: { runtime: {} } as never, agentSessionId: BASE_ROW.agent_session_id, records: lineage, cwd: '/mock/project', projectPath: '/mock/project',
    });
    return { verdict, promptOwed, turns: evidence?.turns, transcript: evidence?.transcript };
  }

  it('marks the record with no transcript on disk, so the next start opens on its own prompt', async () => {
    const repository = new SessionRepository(hoisted.database!);
    repository.insert({ ...BASE_ROW, id: 'session-fresh' });
    // The DESKTOP-7D shape: this is what the report's tags said of the resume.
    expect(await verdictOfTheNextResume(repository)).toEqual({ verdict: 'unknown', promptOwed: undefined, turns: 'no', transcript: 'not_reported' });
    locate.mockResolvedValue(null);

    registerAndFire('session-fresh', 'launch-ended-agent-unseen');

    await vi.waitFor(() => expect(readNeverRanAt('session-fresh')).not.toBeNull());
    expect(locate.mock.calls[0].slice(0, 2)).toEqual([BASE_ROW.agent_session_id, BASE_ROW.cwd]);
    expect(await verdictOfTheNextResume(repository)).toMatchObject({ verdict: 'never-started', promptOwed: true });
  });

  async function fireAndSettle(): Promise<void> {
    registerAndFire('session-fresh', 'launch-ended-agent-unseen');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }

  it('leaves the record alone when the running CLI\'s own home may hold the conversation', async () => {
    new SessionRepository(hoisted.database!).insert({ ...BASE_ROW, id: 'session-fresh' });
    useAdapterWithRunningHome();
    locate.mockResolvedValue(null);
    runningHomeMayHold.mockResolvedValue(true);
    await fireAndSettle();
    expect(runningHomeMayHold).toHaveBeenCalledTimes(1);
    expect(readNeverRanAt('session-fresh')).toBeNull();
  });

  it('marks the record when the running CLI\'s own home cannot hold it either', async () => {
    new SessionRepository(hoisted.database!).insert({ ...BASE_ROW, id: 'session-fresh' });
    useAdapterWithRunningHome();
    locate.mockResolvedValue(null);
    await fireAndSettle();
    expect(runningHomeMayHold).toHaveBeenCalledTimes(1);
    expect(readNeverRanAt('session-fresh')).not.toBeNull();
  });

  it('leaves the record alone when the running home cannot be read, and reports it', async () => {
    new SessionRepository(hoisted.database!).insert({ ...BASE_ROW, id: 'session-fresh' });
    useAdapterWithRunningHome();
    locate.mockResolvedValue(null);
    const failure = new Error('home unreadable');
    runningHomeMayHold.mockRejectedValue(failure);
    await fireAndSettle();
    expect(runningHomeMayHold).toHaveBeenCalledTimes(1);
    expect(readNeverRanAt('session-fresh')).toBeNull();
    expect(hoisted.report).toHaveBeenCalledWith(failure, { tags: { stage: 'agent_never_ran_mark' } });
  });

  it('hands each lookup the record\'s recorded place, and the first one its transcript path', async () => {
    const transcriptPath = '/home/dev/.claude/projects/mock/recorded.jsonl';
    const homeUnc = '\\\\wsl.localhost\\Ubuntu\\home\\dev';
    const uncRoot = '\\\\wsl.localhost\\Ubuntu';
    const linuxCliPath = '/home/dev/.local/bin/claude';
    const cliTarget = JSON.stringify({ kind: 'wsl', distro: 'Ubuntu', homeLinux: '/home/dev', homeUnc, uncRoot, linuxCliPath });
    new SessionRepository(hoisted.database!).insert({ ...BASE_ROW, id: 'session-fresh', cli_target: cliTarget, transcript_path: transcriptPath });
    useAdapterWithRunningHome();
    locate.mockResolvedValue(null);

    await fireAndSettle();

    const recordedPlace = expect.objectContaining({
      kind: 'wsl',
      distro: 'Ubuntu',
      facts: expect.objectContaining({ homeUnc, uncRoot }),
      linuxCliPath,
    });
    expect(locate.mock.calls).toEqual([[BASE_ROW.agent_session_id, BASE_ROW.cwd, recordedPlace, transcriptPath]]);
    expect(locateForResume.mock.calls).toEqual([[BASE_ROW.agent_session_id, BASE_ROW.cwd, recordedPlace]]);
    expect(runningHomeMayHold.mock.calls).toEqual([[BASE_ROW.agent_session_id, recordedPlace]]);
  });

  it('leaves a record whose transcript is on disk alone: its hooks were silent, not its agent', async () => {
    new SessionRepository(hoisted.database!).insert({ ...BASE_ROW, id: 'session-fresh' });
    locate.mockResolvedValue('/home/dev/.claude/projects/mock/conversation.jsonl');
    await fireAndSettle();
    expect(locate).toHaveBeenCalledTimes(1);
    expect(readNeverRanAt('session-fresh')).toBeNull();
  });

  // The wide search remembers a miss for 30 s, and a project opened through a symlink has its
  // transcript outside the two paths that search always checks again.
  it('leaves the record alone when only the CLI\'s own resume lookup finds the transcript', async () => {
    new SessionRepository(hoisted.database!).insert({ ...BASE_ROW, id: 'session-fresh' });
    locate.mockResolvedValue(null);
    locateForResume.mockResolvedValue('/real/projects/mock/conversation.jsonl');
    await fireAndSettle();
    expect(locateForResume.mock.calls[0]?.slice(0, 2)).toEqual([BASE_ROW.agent_session_id, BASE_ROW.cwd]);
    expect(readNeverRanAt('session-fresh')).toBeNull();
  });

  it('leaves the record alone when the disk cannot be read, and reports it', async () => {
    new SessionRepository(hoisted.database!).insert({ ...BASE_ROW, id: 'session-fresh' });
    const failure = new Error('denied');
    locate.mockRejectedValue(failure);
    await fireAndSettle();
    expect(readNeverRanAt('session-fresh')).toBeNull();
    expect(hoisted.report).toHaveBeenCalledWith(failure, { tags: { stage: 'agent_never_ran_mark' } });
  });

  it('leaves the record alone once a resume holds its id', async () => {
    const repository = new SessionRepository(hoisted.database!);
    repository.insert({ ...BASE_ROW, id: 'session-fresh' });
    locate.mockImplementation(async () => {
      retireRecord(repository, 'session-fresh');
      repository.insert({ ...BASE_ROW, id: 'session-resume', started_at: '2026-01-01T00:00:05.000Z' });
      return null;
    });
    await fireAndSettle();
    expect(readNeverRanAt('session-fresh')).toBeNull();
  });

  // The shell's exit fires the event while a pause still waits, under the task lock, for the agent's own exit.
  it('looks and marks only once the task lock is free', async () => {
    new SessionRepository(hoisted.database!).insert({ ...BASE_ROW, id: 'session-fresh' });
    locate.mockResolvedValue(null);
    let release = (): void => undefined;
    const held = withTaskLock('task-1', () => new Promise<void>((resolve) => { release = resolve; }));
    await fireAndSettle();
    expect(locate).not.toHaveBeenCalled();
    expect(readNeverRanAt('session-fresh')).toBeNull();
    release();
    await held;
    await vi.waitFor(() => expect(readNeverRanAt('session-fresh')).not.toBeNull());
  });

  it('writes nothing once a quit began, which marks the record itself', async () => {
    new SessionRepository(hoisted.database!).insert({ ...BASE_ROW, id: 'session-fresh' });
    locate.mockImplementation(async () => { hoisted.shuttingDown = true; return null; });
    await fireAndSettle();
    expect(readNeverRanAt('session-fresh')).toBeNull();
  });
});

describe('launch-ended-before-agent-ran', () => {
  it('marks the record of the fresh launch, read by the project id the event carries', () => {
    new SessionRepository(hoisted.database!).insert({ ...BASE_ROW, id: 'session-fresh' });

    registerAndFire('session-fresh');

    expect(hoisted.getProjectDb).toHaveBeenCalledWith('proj-test');
    expect(readNeverRanAt('session-fresh')).not.toBeNull();
  });

  it('leaves a resume record that shares its id unmarked', () => {
    const repository = new SessionRepository(hoisted.database!);
    repository.insert({ ...BASE_ROW, id: 'session-fresh' });
    repository.insert({ ...BASE_ROW, id: 'session-resume', started_at: '2026-01-01T00:00:05.000Z' });

    registerAndFire('session-resume');

    expect(readNeverRanAt('session-resume')).toBeNull();
  });

  it('writes nothing during a quit, which marks the record itself', () => {
    new SessionRepository(hoisted.database!).insert({ ...BASE_ROW, id: 'session-fresh' });
    hoisted.shuttingDown = true;

    registerAndFire('session-fresh');

    expect(readNeverRanAt('session-fresh')).toBeNull();
  });

  it('survives a database that cannot be opened', () => {
    hoisted.getProjectDb.mockImplementation(() => { throw new Error('closed'); });
    expect(() => registerAndFire('session-fresh')).not.toThrow();
  });

  it('reports a database that cannot be opened, tagged by its stage', () => {
    const failure = new Error('closed');
    hoisted.getProjectDb.mockImplementation(() => { throw failure; });

    registerAndFire('session-fresh');

    expect(hoisted.report).toHaveBeenCalledWith(failure, { tags: { stage: 'agent_never_ran_mark' } });
  });
});
