/**
 * The conversation a task's Design agent is in (#1370): what a stored record reads back as,
 * where it is kept, and when the next Design agent may carry it on. The owner loses a
 * designer that forgot its work, or one that resumes a conversation of another agent.
 */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runProjectMigrations } from '../../src/main/db/migrations';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import type { AgentAdapter } from '../../src/main/agent/agent-adapter';
import type { CliPlace } from '../../src/main/agent/shared/cli-target';

const mocks = vi.hoisted(() => ({
  database: null as unknown,
  report: vi.fn(),
}));

vi.mock('../../src/main/db/database', () => ({ getExistingProjectDb: () => mocks.database }));
vi.mock('../../src/main/analytics/handled-report', () => ({ createChokepointReporter: () => ({ report: mocks.report }) }));

import {
  canResumeDesignAgentConversation,
  parseDesignAgentConversation,
  storeDesignAgentConversation,
  type DesignAgentConversation,
} from '../../src/main/artifacts/design-agent-conversation';

const TASK_ONE = 'task-one';
const TASK_TWO = 'task-two';
const CREATED_AT = '2026-01-01T00:00:00.000Z';

const conversation: DesignAgentConversation = {
  agentName: 'claude',
  agentSessionId: 'conversation-1',
  sessionId: 'session-1',
  cwd: '/work/trees/one',
  cliTarget: null,
  accountId: null,
  lastTurnMs: null,
};

describe('parseDesignAgentConversation', () => {
  it('reads back what was stored, and fills the optional fields with null', () => {
    expect(parseDesignAgentConversation(JSON.stringify(conversation))).toEqual(conversation);
    const { cliTarget: _cliTarget, accountId: _accountId, lastTurnMs: _lastTurnMs, ...required } = conversation;
    expect(parseDesignAgentConversation(JSON.stringify(required))).toEqual(conversation);
    expect(parseDesignAgentConversation(JSON.stringify({ ...conversation, cliTarget: 7, accountId: {} }))).toEqual(conversation);
  });

  it('keeps the length of the last turn, and reads one that is no length as none', () => {
    expect(parseDesignAgentConversation(JSON.stringify({ ...conversation, lastTurnMs: 48_000 }))?.lastTurnMs).toBe(48_000);
    expect(parseDesignAgentConversation(JSON.stringify({ ...conversation, lastTurnMs: 0 }))?.lastTurnMs).toBe(0);
    expect(parseDesignAgentConversation(JSON.stringify({ ...conversation, lastTurnMs: -1 }))?.lastTurnMs).toBeNull();
    expect(parseDesignAgentConversation(JSON.stringify({ ...conversation, lastTurnMs: '48' }))?.lastTurnMs).toBeNull();
  });

  it.each([
    ['nothing', null],
    ['an empty string', ''],
    ['text that is not JSON', '{ not json'],
    ['a number', '3'],
    ['null', 'null'],
    ['no agent name', JSON.stringify({ ...conversation, agentName: undefined })],
    ['an agent session id that is not text', JSON.stringify({ ...conversation, agentSessionId: 4 })],
    ['no session id', JSON.stringify({ ...conversation, sessionId: undefined })],
    ['no folder', JSON.stringify({ ...conversation, cwd: undefined })],
  ])('reads %s as no conversation', (_what, stored) => {
    expect(parseDesignAgentConversation(stored)).toBeNull();
  });
});

describe('storeDesignAgentConversation', () => {
  let database: Database.Database;

  beforeEach(() => {
    database = new Database(':memory:');
    runProjectMigrations(database);
    database.prepare(`INSERT INTO swimlanes (id, name, position, created_at) VALUES ('lane-1', 'Executing', 0, ?)`).run(CREATED_AT);
    for (const [index, taskId] of [TASK_ONE, TASK_TWO].entries()) {
      database.prepare(`INSERT INTO tasks (id, display_id, title, description, swimlane_id, position, created_at, updated_at) VALUES (?, ?, 'Task', '', 'lane-1', ?, ?, ?)`).run(taskId, index + 1, index, CREATED_AT, CREATED_AT);
    }
    mocks.database = database;
    mocks.report.mockReset();
  });

  afterEach(() => {
    database.close();
  });

  const storedFor = (taskId: string) => parseDesignAgentConversation(new TaskRepository(database).getDesignAgentConversation(taskId));

  it('keeps a conversation on its own task only, and forgets it with null', () => {
    expect(storeDesignAgentConversation('project-1', TASK_ONE, conversation)).toBe(true);
    expect(storedFor(TASK_ONE)).toEqual(conversation);
    expect(storedFor(TASK_TWO)).toBeNull();

    expect(storeDesignAgentConversation('project-1', TASK_ONE, null)).toBe(true);
    expect(storedFor(TASK_ONE)).toBeNull();
  });

  it('answers false and writes nothing for a project that is not open', () => {
    mocks.database = null;
    expect(storeDesignAgentConversation('project-1', TASK_ONE, conversation)).toBe(false);
    expect(storedFor(TASK_ONE)).toBeNull();
    expect(mocks.report).not.toHaveBeenCalled();
  });

  it('reports a failed write by its stage and answers false', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    database.close();
    try {
      expect(storeDesignAgentConversation('project-1', TASK_ONE, conversation)).toBe(false);
      expect(storeDesignAgentConversation('project-1', TASK_ONE, null)).toBe(false);
    } finally {
      warn.mockRestore();
      // The afterEach closes it again, which better-sqlite3 allows.
    }
    expect(mocks.report.mock.calls.map((call) => (call[1] as { tags: { stage: string } }).tags.stage)).toEqual(['conversation_record', 'conversation_forget']);
  });
});

describe('canResumeDesignAgentConversation', () => {
  const adapter = (overrides: Partial<AgentAdapter> = {}): AgentAdapter => ({
    name: 'claude',
    supportsCallerSessionId: true,
    locateSessionHistoryFile: vi.fn(async () => '/home/dev/conversation-1.jsonl'),
    ...overrides,
  } as unknown as AgentAdapter);

  beforeEach(() => { mocks.report.mockReset(); });

  it('resumes a conversation of the same agent, in the same place, whose history is still there', async () => {
    await expect(canResumeDesignAgentConversation(conversation, adapter(), conversation.cwd, null)).resolves.toBe(true);
  });

  it('does not resume the conversation of another agent, and never looks for its history', async () => {
    const other = adapter({ name: 'codex' });
    await expect(canResumeDesignAgentConversation(conversation, other, conversation.cwd, null)).resolves.toBe(false);
    expect(other.locateSessionHistoryFile).not.toHaveBeenCalled();
  });

  it('does not resume for an agent that cannot take a conversation by its id', async () => {
    const cannot = adapter({ supportsCallerSessionId: false });
    await expect(canResumeDesignAgentConversation(conversation, cannot, conversation.cwd, null)).resolves.toBe(false);
  });

  it('does not resume a conversation that ran somewhere else', async () => {
    const wsl: CliPlace = { kind: 'wsl', distro: 'Ubuntu' } as CliPlace;
    await expect(canResumeDesignAgentConversation({ ...conversation, cliTarget: null }, adapter(), conversation.cwd, wsl)).resolves.toBe(false);
  });

  it('does not resume once the agent no longer has the history', async () => {
    const gone = adapter({ locateSessionHistoryFile: vi.fn(async () => null) });
    await expect(canResumeDesignAgentConversation(conversation, gone, conversation.cwd, null)).resolves.toBe(false);
    expect(gone.locateSessionHistoryFile).toHaveBeenCalledWith('conversation-1', conversation.cwd, null);
  });

  it('resumes, and reports, when looking for the history threw, since the resume finds out', async () => {
    const throwing = adapter({ locateSessionHistoryFile: vi.fn(async () => { throw new Error('EACCES'); }) });
    await expect(canResumeDesignAgentConversation(conversation, throwing, conversation.cwd, null)).resolves.toBe(true);
    expect(mocks.report).toHaveBeenCalledTimes(1);
    expect(mocks.report.mock.calls[0][1]).toEqual({ tags: { stage: 'history_locate' } });
  });
});
