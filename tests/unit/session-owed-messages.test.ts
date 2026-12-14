/**
 * The column messages a queued start still has to type at its agent
 * (`sessions.owed_messages`). A column's slash command cannot follow the task's
 * prompt on the command line, so it is typed once the agent is up, and while
 * the start waits behind a full column nothing but its record holds it. Runs
 * the REAL repository, `promoteRecord`, `settleQueuedRecord` and
 * `owed-message-delivery` over a REAL migrated in-memory database.
 *
 * What a user loses without it: a Pause or a quit while the card waits brings
 * the agent back on the task's prompt alone, `/merge-pull-request` is never
 * sent, and the run log still says it was.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { SessionRepository } from '../../src/main/db/repositories/session-repository';
import { promoteRecord, settleQueuedRecord } from '../../src/main/transition-engine/session-lifecycle';
import { owedMessagesOf } from '../../src/main/transition-engine/owed-messages';
import type { InjectionReport } from '../../src/main/transition-engine/terminal-submit-scheduler';

const holder = vi.hoisted(() => ({ repos: null as unknown }));
vi.mock('../../src/main/ipc/helpers/project-repos', () => ({ getProjectRepos: () => holder.repos }));

import { deliverOwedMessages, isStillOwed, oweMessagesWhileQueued } from '../../src/main/ipc/helpers/owed-message-delivery';

const TASK_ID = 'task-owed';
const SESSION_ID = 'queued-start';
const COMMAND = '/merge-pull-request';

let database: Database.Database;
let sessionRepo: SessionRepository;
let mergeLane: string;
let otherLane: string;
let sessionStatus: 'queued' | 'running';
const scheduleKeystrokes = vi.fn();

function context() {
  return {
    mainWindow: { isDestroyed: () => true, webContents: { send: vi.fn() } },
    sessionManager: { getSession: () => ({ id: SESSION_ID, status: sessionStatus }) },
    terminalSubmitScheduler: { scheduleKeystrokes },
  } as never;
}

function insertRecord(status: 'queued' | 'running'): void {
  sessionRepo.insert({
    id: SESSION_ID,
    task_id: TASK_ID,
    session_type: 'claude_agent',
    isolated_swimlane_id: null,
    agent_session_id: 'minted-id',
    command: 'claude --session-id minted-id -- "Merge the green PR"',
    cwd: '/mock/project',
    permission_mode: 'default',
    prompt: 'Merge the green PR',
    status,
    exit_code: null,
    started_at: new Date().toISOString(),
    suspended_at: null,
    exited_at: null,
    suspended_by: null,
    account_id: null,
  });
}

function record() {
  return sessionRepo.findByAnyId(SESSION_ID)!;
}

function owe(message: string, runId?: string): boolean {
  return oweMessagesWhileQueued(context(), sessionRepo, {
    sessionId: SESSION_ID, swimlaneId: mergeLane, messages: [{ message, mode: 'immediate', ...(runId ? { runId } : {}) }],
  });
}

function report(fields: Partial<InjectionReport>): InjectionReport {
  return {
    taskId: TASK_ID, sessionId: SESSION_ID, commands: [COMMAND], outcome: 'failed', unconfirmedCommands: [COMMAND],
    discardedDraft: null, interruptedTurn: false, escalated: false, textReachedAgent: false, ...fields,
  };
}

beforeEach(() => {
  database = new Database(':memory:');
  runProjectMigrations(database);
  sessionRepo = new SessionRepository(database);
  const lanes = database.prepare('SELECT id, name FROM swimlanes').all() as Array<{ id: string; name: string }>;
  mergeLane = lanes.find((lane) => lane.name === 'Executing')!.id;
  otherLane = lanes.find((lane) => lane.name === 'Done')!.id;
  const now = new Date().toISOString();
  database.prepare(`
    INSERT INTO tasks (id, display_id, title, swimlane_id, position, created_at, updated_at)
    VALUES (?, 1416, 'Merge the green PR', ?, 0, ?, ?)
  `).run(TASK_ID, mergeLane, now, now);
  sessionStatus = 'queued';
  scheduleKeystrokes.mockReset();
});

afterEach(() => {
  database.close();
});

describe('messages a queued start owes', () => {
  it.each(['user', 'system'] as const)('stay on its record through a %s settle, in the order they were sent', (suspendedBy) => {
    insertRecord('queued');
    sessionRepo.markAgentNeverRan(SESSION_ID);
    expect(owe(COMMAND, 'run-1')).toBe(true);
    expect(owe('/second')).toBe(true);

    settleQueuedRecord(sessionRepo, record(), suspendedBy, 'keep');

    expect(record().status).toBe('suspended');
    expect(owedMessagesOf(record(), { swimlane_id: mergeLane })).toEqual([
      { message: COMMAND, mode: 'immediate', runId: 'run-1' },
      { message: '/second', mode: 'immediate' },
    ]);
  });

  it('come off at the promotion, since its agent is sent them now', () => {
    insertRecord('queued');
    owe(COMMAND);

    promoteRecord(sessionRepo, SESSION_ID);

    expect(record().owed_messages).toBeNull();
  });

  it('are owed only in the column that sent them', () => {
    insertRecord('queued');
    owe(COMMAND);

    expect(owedMessagesOf(record(), { swimlane_id: otherLane })).toEqual([]);
  });

  it('are never kept for a session that is running', () => {
    insertRecord('running');
    sessionStatus = 'running';
    expect(owe(COMMAND)).toBe(false);
    // Promoted between the registry's answer and the write.
    sessionStatus = 'queued';
    expect(owe(COMMAND)).toBe(false);
    expect(record().owed_messages).toBeNull();
  });

  it.each(['not json', '[]', '{"swimlaneId":"lane"}', '{"swimlaneId":"lane","messages":[{"message":""},{"mode":"immediate"},4]}'])(
    'read as none from %s',
    (stored) => {
      expect(owedMessagesOf({ owed_messages: stored }, { swimlane_id: 'lane' })).toEqual([]);
    },
  );
});

describe('isStillOwed', () => {
  const inMerge = () => ({ swimlane_id: mergeLane });

  it('is true for a delivery a pause ended before anything was typed', () => {
    insertRecord('queued');
    sessionRepo.markAgentNeverRan(SESSION_ID);
    owe(COMMAND);
    settleQueuedRecord(sessionRepo, record(), 'user', 'keep');

    expect(isStillOwed(sessionRepo, report({ outcome: 'failed' }), inMerge())).toBe(true);
    expect(isStillOwed(sessionRepo, report({ outcome: 'cancelled' }), inMerge())).toBe(true);
    // Some of it may have been typed: that is a real outcome.
    expect(isStillOwed(sessionRepo, report({ textReachedAgent: undefined }), inMerge())).toBe(false);
    // The task moved on, so nothing will send it.
    expect(isStillOwed(sessionRepo, report({}), { swimlane_id: otherLane })).toBe(false);
  });

  it('is false while the start still waits, and once a move ended it', () => {
    insertRecord('queued');
    sessionRepo.markAgentNeverRan(SESSION_ID);
    owe(COMMAND);
    expect(isStillOwed(sessionRepo, report({ outcome: 'cancelled' }), inMerge())).toBe(false);

    settleQueuedRecord(sessionRepo, record(), 'system', 'end');
    expect(isStillOwed(sessionRepo, report({}), inMerge())).toBe(false);
  });
});

describe('deliverOwedMessages', () => {
  const reviseOutcome = vi.fn(() => 'revised');
  const recordAutoCommandOutcome = vi.fn();

  function deliver(): (outcome: InjectionReport) => void {
    holder.repos = {
      tasks: { getById: () => ({ id: TASK_ID, title: 'Merge the green PR', swimlane_id: mergeLane }), recordAutoCommandOutcome },
      automationRuns: { reviseOutcome },
    };
    deliverOwedMessages(context(), sessionRepo, {
      projectId: 'project', taskId: TASK_ID, sessionId: SESSION_ID, verifier: null,
      messages: [{ message: COMMAND, mode: 'immediate', runId: 'run-1' }],
    });
    return (scheduleKeystrokes.mock.calls[0][3] as { onOutcome: (outcome: InjectionReport) => void }).onOutcome;
  }

  beforeEach(() => {
    reviseOutcome.mockClear();
    recordAutoCommandOutcome.mockClear();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('types the command at the new session, and a failure revises the row that sent it', () => {
    insertRecord('running');
    const settle = deliver();

    expect(scheduleKeystrokes.mock.calls[0].slice(0, 3)).toEqual([TASK_ID, SESSION_ID, [{ text: COMMAND, verify: 'submitted' }]]);
    settle(report({ reason: 'The session exited before the command could be sent.' }));
    expect(reviseOutcome).toHaveBeenCalledWith('run-1', 'failed', 'The session exited before the command could be sent.');
    expect(recordAutoCommandOutcome).toHaveBeenCalledTimes(1);
  });

  // What a user loses without it: a fresh scheduleKeystrokes cancels the one
  // before it, so sending both at once typed only the last message and the
  // first column command was never sent.
  describe('with several messages', () => {
    const THREE = [
      { message: '/first', mode: 'immediate' as const, runId: 'run-a' },
      { message: '/second', mode: 'immediate' as const, runId: 'run-b' },
      { message: '/third', mode: 'immediate' as const, runId: 'run-c' },
    ];

    function deliverAll(): void {
      holder.repos = {
        tasks: { getById: () => ({ id: TASK_ID, title: 'Merge the green PR', swimlane_id: mergeLane }), recordAutoCommandOutcome },
        automationRuns: { reviseOutcome },
      };
      deliverOwedMessages(context(), sessionRepo, {
        projectId: 'project', taskId: TASK_ID, sessionId: SESSION_ID, verifier: null, messages: THREE,
      });
    }

    function settleCall(index: number, fields: Partial<InjectionReport>): void {
      const options = scheduleKeystrokes.mock.calls[index][3] as { onOutcome: (outcome: InjectionReport) => void };
      options.onOutcome(report({ outcome: 'delivered' as InjectionReport['outcome'], textReachedAgent: true, ...fields }));
    }

    it('schedules the next only after the one before it settled, and only the first as fresh', () => {
      insertRecord('running');
      deliverAll();

      expect(scheduleKeystrokes).toHaveBeenCalledTimes(1);
      expect(scheduleKeystrokes.mock.calls[0][2]).toEqual([{ text: '/first', verify: 'submitted' }]);
      expect(scheduleKeystrokes.mock.calls[0][3]).toMatchObject({ freshlySpawned: true });

      settleCall(0, { commands: ['/first'] });
      expect(scheduleKeystrokes).toHaveBeenCalledTimes(2);
      expect(scheduleKeystrokes.mock.calls[1][2]).toEqual([{ text: '/second', verify: 'submitted' }]);
      expect(scheduleKeystrokes.mock.calls[1][3]).not.toHaveProperty('freshlySpawned');

      settleCall(1, { commands: ['/second'] });
      expect(scheduleKeystrokes).toHaveBeenCalledTimes(3);
      expect(scheduleKeystrokes.mock.calls[2][2]).toEqual([{ text: '/third', verify: 'submitted' }]);
    });

    it.each([
      ['cancelled', { outcome: 'cancelled' as const, textReachedAgent: true }],
      ['nothing typed', { outcome: 'failed' as const, textReachedAgent: false }],
    ])('never schedules the rest after the first ended %s, and settles each one\'s run row', (_label, fields) => {
      insertRecord('running');
      deliverAll();

      settleCall(0, { ...fields, commands: ['/first'], reason: 'The agent is gone.' });

      expect(scheduleKeystrokes).toHaveBeenCalledTimes(1);
      expect(reviseOutcome.mock.calls.map((call) => call[0])).toEqual(['run-a', 'run-b', 'run-c']);
      // Each unsent row reads as the first one did: how the run log words it is the log's business.
      const settledStatuses = reviseOutcome.mock.calls.map((call) => call[1]);
      expect(new Set(settledStatuses).size).toBe(1);
    });
  });

  it('reports nothing when the new session was paused in its turn, still owing it', () => {
    insertRecord('queued');
    sessionRepo.markAgentNeverRan(SESSION_ID);
    owe(COMMAND, 'run-1');
    const settle = deliver();
    settleQueuedRecord(sessionRepo, record(), 'user', 'keep');

    settle(report({}));

    expect(reviseOutcome).not.toHaveBeenCalled();
    expect(recordAutoCommandOutcome).not.toHaveBeenCalled();
  });
});

// What a user loses without it: startup resumes a waiting card before the
// agent that was working, and the board cannot tell how long a start has waited.
describe('sessions.queued_at', () => {
  it('is set on a queued insert and null on any other status', () => {
    insertRecord('queued');
    expect(record().queued_at).toEqual(expect.any(String));
    expect(Number.isNaN(Date.parse(record().queued_at as string))).toBe(false);

    database.prepare('DELETE FROM sessions').run();
    insertRecord('running');
    expect(record().queued_at).toBeNull();
  });

  it('is cleared by the promotion', () => {
    insertRecord('queued');
    promoteRecord(sessionRepo, SESSION_ID);
    expect(record().status).toBe('running');
    expect(record().queued_at).toBeNull();
  });

  it.each(['keep', 'end'] as const)('is kept through a settle that %ss the start', (fate) => {
    insertRecord('queued');
    const markedAt = record().queued_at;
    settleQueuedRecord(sessionRepo, record(), 'user', fate);
    expect(record().status).not.toBe('queued');
    expect(record().queued_at).toBe(markedAt);
  });
});

// What a user loses without it: a Resume after a move reopens the agent over
// a conversation an older row names, or a never-ran row hides that older one.
describe('getLatestForTaskByTypeAndIsolation passes over a queued launch that never ran', () => {
  function addRow(id: string, startedAt: string, fields: { status: 'exited' | 'suspended'; agentSessionId: string | null; owed: boolean }): void {
    sessionRepo.insert({
      id, task_id: TASK_ID, session_type: 'claude_agent', isolated_swimlane_id: null, agent_session_id: fields.agentSessionId,
      command: 'claude', cwd: '/mock/project', permission_mode: 'default', prompt: null,
      // Owed messages can only be written to a queued row, so every row starts queued and is then settled.
      status: 'queued', exit_code: null, started_at: startedAt,
      suspended_at: null, exited_at: null, suspended_by: null, account_id: null,
    });
    if (fields.owed) sessionRepo.markMessagesOwed(id, mergeLane, [{ message: COMMAND, mode: 'immediate' }]);
    database.prepare('UPDATE sessions SET status = ? WHERE id = ?').run(fields.status, id);
  }
  const latestId = (): string | undefined => sessionRepo.getLatestForTaskByTypeAndIsolation(TASK_ID, 'claude_agent', null)?.id;

  beforeEach(() => {
    addRow('older-conversation', '2026-01-01T00:00:00.000Z', { status: 'exited', agentSessionId: 'conversation-1', owed: false });
  });

  it('skips an exited row with no conversation whose only mark is owed messages', () => {
    addRow('never-ran', '2026-01-02T00:00:00.000Z', { status: 'exited', agentSessionId: null, owed: true });
    expect(latestId()).toBe('older-conversation');
  });

  it('keeps an exited row with no conversation and no mark: its id was never captured', () => {
    addRow('uncaptured', '2026-01-02T00:00:00.000Z', { status: 'exited', agentSessionId: null, owed: false });
    expect(latestId()).toBe('uncaptured');
  });

  it('keeps a row that names a conversation, and a row still in use, whatever they owe', () => {
    addRow('names-one', '2026-01-02T00:00:00.000Z', { status: 'exited', agentSessionId: 'conversation-2', owed: true });
    expect(latestId()).toBe('names-one');
    addRow('kept-start', '2026-01-03T00:00:00.000Z', { status: 'suspended', agentSessionId: null, owed: true });
    expect(latestId()).toBe('kept-start');
  });
});
