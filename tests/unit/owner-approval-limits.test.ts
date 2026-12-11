/**
 * The edges of the owner's yes to an agent resetting running tasks (#1431). The main flow is in
 * running-work-approval.test.ts. This file holds the four ways a yes could be stretched past what
 * the owner said.
 *
 * What a user loses if these go: running work reset on a yes that was not theirs. A session whose
 * typed text cannot be told from theirs approves on text Kangentic typed. Two calls at once spend
 * one yes twice. A "yes, but leave #214 running" resets #214. An answered question takes more tasks
 * and a yes given for one is spent on another.
 *
 * Real resolveOwnerApproval, real marker read, real judge, real typed-message ledger over migrated
 * SQLite. Only the retrieval worker's transport and the agent registry are stubbed, as in the main
 * suite. The contrast case, a yes naming a task outside the question, is pinned there too
 * ('yes, but leave #215 running').
 *
 * Tier: Unit.
 */
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { insertTask, openMigratedProjectDatabase } from './helpers/earlier-run-fixture';

const hoisted = vi.hoisted(() => ({
  database: null as Database.Database | null,
  call: vi.fn(),
  startedByOwner: vi.fn(),
  agents: {} as Record<string, unknown>,
}));

vi.mock('../../src/main/db/database', () => ({ getOpenProjectDb: () => hoisted.database }));
vi.mock('../../src/main/retrieval/retrieval-client', () => ({
  retrievalClient: { call: hoisted.call },
  RetrievalUnavailableError: class extends Error {},
}));
vi.mock('../../src/main/retrieval/remote-targets', () => ({ collectRemoteTargets: vi.fn(() => []) }));
vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: { get: (name: string) => hoisted.agents[name], getBySessionType: vi.fn() },
}));
vi.mock('../../src/main/automations/turn-end/owner-turn', () => ({ turnStartedByOwner: hoisted.startedByOwner }));

import { ownerRepliesAfter } from '../../src/main/agent/shared/agent-reply';
import {
  recordKangenticTyped,
  resetTypedMessageLedgerForTest,
} from '../../src/main/automations/turn-end/typed-message-ledger';
import {
  APPROVAL_READ_WAIT_MS,
  resetOwnerApprovalForTest,
  resolveOwnerApproval,
  type ApprovalSessions,
  type ApprovalTask,
  type OwnerApproval,
} from '../../src/main/running-work-approval/owner-approval';
import type { TranscriptEntry } from '../../src/shared/types';

const PROJECT_ID = 'project-home';
const TERMINAL = 'session-terminal';
const TASK_SESSION = 'session-task';

const TASK_212: ApprovalTask = { taskId: 'task-212', displayId: 212, projectId: PROJECT_ID };
const TASK_214: ApprovalTask = { taskId: 'task-214', displayId: 214, projectId: PROJECT_ID };

interface LiveSession {
  id: string;
  projectId: string;
  taskId: string;
  agentSessionId: string | null;
  cwd: string;
  transient?: boolean;
}

let live: Map<string, LiveSession>;
let entries: TranscriptEntry[];
let clock: number;

const sessions = {
  getSession: (sessionId: string) => live.get(sessionId),
  getSessionAgentName: () => 'reader',
  getSessionCliTarget: () => null,
  getAgentReportedTranscriptPath: () => null,
  currentTurnAnchor: () => null,
} as unknown as ApprovalSessions;

const call = (tasks: ApprovalTask[], sessionId = TERMINAL): Promise<OwnerApproval> =>
  resolveOwnerApproval({ sessions, projectNameOf: () => null }, sessionId, tasks);

/** The agent's tool call, whose reply lands in the transcript, as an MCP tool result does. */
async function agentCalls(tasks: ApprovalTask[], sessionId = TERMINAL): Promise<OwnerApproval> {
  const approval = await call(tasks, sessionId);
  toolResult(approval.kind === 'unapproved' ? approval.reply : approval.kind);
  return approval;
}

/** A call whose read finds no usable answer waits out the read budget, so its timers are faked. */
async function callWhileWaiting(tasks: ApprovalTask[], sessionId: string): Promise<OwnerApproval> {
  vi.useFakeTimers();
  const pending = call(tasks, sessionId);
  await vi.advanceTimersByTimeAsync(APPROVAL_READ_WAIT_MS + 1_000);
  return pending;
}

const replyOf = (approval: OwnerApproval): string => (approval.kind === 'unapproved' ? approval.reply : `(${approval.kind})`);
const markerOf = (approval: OwnerApproval): string => /approval-[0-9a-f]+/.exec(replyOf(approval))?.[0] ?? '';

function push(entry: Record<string, unknown>): void {
  clock += 10;
  entries.push({ uuid: `entry-${clock}`, ts: clock, ...entry } as unknown as TranscriptEntry);
}
function toolResult(content: string): void {
  push({ kind: 'tool_result', toolUseId: `call-${clock}`, content });
}
function agentSays(text: string): void {
  push({ kind: 'assistant', blocks: [{ type: 'text', text }] });
}
function ownerSays(text: string): void {
  push({ kind: 'user', text });
}

const QUESTION = 'This resets 1 running task. Any progress will be lost.\n- Task #212\nDo you want to proceed?';
const TWO_TASK_QUESTION = 'This resets 2 running tasks. Any progress will be lost.\n- Task #212\n- Task #214\nDo you want to proceed?';

/** One request's two calls, put in one question, which the agent then shows. */
async function askAboutBothTasks(): Promise<void> {
  await agentCalls([TASK_212]);
  await agentCalls([TASK_214]);
  agentSays(TWO_TASK_QUESTION);
}

beforeEach(() => {
  resetOwnerApprovalForTest();
  resetTypedMessageLedgerForTest();
  entries = [];
  clock = 1_000;
  hoisted.agents = {
    reader: {
      sessionType: 'claude_agent',
      parseTranscriptWindow: () => undefined,
      locateSessionHistoryFile: () => undefined,
      readQueuedUserMessages: () => undefined,
    },
  };
  live = new Map([
    [TERMINAL, { id: TERMINAL, projectId: PROJECT_ID, taskId: 'made-up', agentSessionId: 'conversation-1', cwd: '/mock/project', transient: true }],
    [TASK_SESSION, { id: TASK_SESSION, projectId: PROJECT_ID, taskId: 'task-a', agentSessionId: 'conversation-2', cwd: '/mock/worktree' }],
  ]);
  hoisted.startedByOwner.mockReset().mockResolvedValue(true);
  hoisted.call.mockReset().mockImplementation(async (_method: string, { marker }: { marker: string }) => ownerRepliesAfter(entries, [], marker));
  hoisted.database = openMigratedProjectDatabase();
  insertTask(hoisted.database, 'task-a');
  hoisted.database.prepare(`
    INSERT INTO sessions (id, task_id, session_type, agent_session_id, command, cwd, status, started_at)
    VALUES (?, 'task-a', 'claude_agent', 'conversation-2', 'claude', '/mock/worktree', 'running', '2026-12-10T10:00:00.000Z')
  `).run(TASK_SESSION);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  hoisted.database?.close();
  hoisted.database = null;
});

describe('a session whose typed text cannot be told from the owner\'s', () => {
  async function asksAndIsAnswered(): Promise<void> {
    await agentCalls([TASK_212], TASK_SESSION);
    agentSays(QUESTION);
    ownerSays('yes');
  }

  it('never approves once a record of what Kangentic typed could not be written', async () => {
    await asksAndIsAnswered();
    // Typed text Kangentic could not record (no open database), so it may be what reads as "yes".
    const openDatabase = hoisted.database;
    hoisted.database = null;
    recordKangenticTyped(sessions, TASK_SESSION, 'yes');
    hoisted.database = openDatabase;

    const approval = await callWhileWaiting([TASK_212], TASK_SESSION);

    expect(approval.kind).toBe('unapproved');
    expect(replyOf(approval)).toContain('Nothing has changed yet');
  });

  it('never approves a task session whose project database is not open', async () => {
    await asksAndIsAnswered();
    hoisted.database?.close();
    hoisted.database = null;

    const approval = await callWhileWaiting([TASK_212], TASK_SESSION);

    expect(approval.kind).toBe('unapproved');
    expect(replyOf(approval)).toContain('Nothing has changed yet');
  });

  it('approves the same yes once its record is whole, so the two cases above are the cause', async () => {
    await asksAndIsAnswered();

    expect((await call([TASK_212], TASK_SESSION)).kind).toBe('approved');
  });
});

describe('two calls for one task at once', () => {
  it('spend one yes: exactly one is approved', async () => {
    await agentCalls([TASK_212]);
    agentSays(QUESTION);
    ownerSays('yes');

    const results = await Promise.all([call([TASK_212]), call([TASK_212])]);

    expect(results.filter((result) => result.kind === 'approved')).toHaveLength(1);
    expect(results.filter((result) => result.kind === 'unapproved')).toHaveLength(1);
  });
});

describe('a yes that names a task of the question', () => {
  it.each([
    ['yes, but leave #214 running', TASK_214],
    ['Yes, leave 214', TASK_214],
    ['yes, but only #214', TASK_212],
  ])('is asked again on "%s", whichever task asks', async (answer, asking) => {
    await askAboutBothTasks();
    ownerSays(answer);

    const approval = await call([asking]);

    expect(approval.kind).toBe('unapproved');
    expect(replyOf(approval)).toContain('not a yes or a no');
  });

  it('is asked again for every task of the question, whichever call reads it first', async () => {
    await askAboutBothTasks();
    ownerSays('yes, but only #212');

    const first = await agentCalls([TASK_212]);
    const second = await agentCalls([TASK_214]);

    expect([first.kind, second.kind]).toEqual(['unapproved', 'unapproved']);
    expect(replyOf(second)).toContain('not a yes or a no');
  });

  it('still approves a yes that names a task outside the question', async () => {
    await askAboutBothTasks();
    ownerSays('yes, but leave #215 running');

    expect([(await call([TASK_212])).kind]).toEqual(['approved']);
  });
});

describe('a question that was answered', () => {
  it('takes no more tasks: a call for another task gets a new marker, not a yes already spent', async () => {
    const first = await agentCalls([TASK_212]);
    agentSays(QUESTION);
    ownerSays('yes');
    expect((await agentCalls([TASK_212])).kind).toBe('approved');

    // Inside the two-minute join window, as an agent's next call would be.
    const second = await call([TASK_214]);

    expect(second.kind).toBe('unapproved');
    expect(markerOf(second)).not.toBe('');
    expect(markerOf(second)).not.toBe(markerOf(first));
    expect(replyOf(second)).not.toContain('#212');
  });
});
