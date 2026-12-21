/**
 * Whether a Command Terminal's call to `kangentic_design_guide` comes from the owner (#1510): the turn has
 * to hold a message they typed.
 *
 * What a user loses if these go: a rule made on a message another session sent, or on text Kangentic typed.
 *
 * Real check, real turn read, real typed-message ledger over migrated SQLite. Only the retrieval worker's
 * transport and the agent registry are stubbed.
 *
 * Tier: Unit.
 */
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openMigratedProjectDatabase } from './helpers/earlier-run-fixture';

const hoisted = vi.hoisted(() => ({
  database: null as Database.Database | null,
  call: vi.fn(),
  report: vi.fn(),
}));

vi.mock('../../src/main/db/database', () => ({ getOpenProjectDb: () => hoisted.database }));
vi.mock('../../src/main/retrieval/retrieval-client', () => ({
  retrievalClient: { call: hoisted.call },
  RetrievalUnavailableError: class extends Error {},
}));
vi.mock('../../src/main/retrieval/remote-targets', () => ({ collectRemoteTargets: vi.fn(() => []) }));
vi.mock('../../src/main/agent/agent-registry', () => ({
  agentRegistry: {
    get: () => ({
      sessionType: 'claude_agent',
      parseTranscriptWindow: () => undefined,
      locateSessionHistoryFile: () => undefined,
      readQueuedUserMessages: () => undefined,
    }),
    getBySessionType: vi.fn(),
  },
}));
vi.mock('../../src/main/analytics/handled-report', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/main/analytics/handled-report')>(),
  createChokepointReporter: () => ({ report: hoisted.report }),
}));

import { latestTurnMessages } from '../../src/main/agent/shared/agent-reply';
import { recordKangenticTyped, resetTypedMessageLedgerForTest } from '../../src/main/automations/turn-end/typed-message-ledger';
import { designGuideSourceOf, type DesignGuideSessions } from '../../src/main/artifacts/design-guide-source';
import { APPROVAL_READ_WAIT_MS } from '../../src/main/running-work-approval/owner-approval';
import type { TranscriptEntry } from '../../src/shared/types';

const TERMINAL = 'session-terminal';
const TASK_SESSION = 'session-task';
const REQUEST = 'Add to the design guide: recommended goes first';

let entries: TranscriptEntry[];
const live = new Map([
  [TERMINAL, { id: TERMINAL, projectId: 'project-1', taskId: 'made-up', agentSessionId: 'conversation-1', cwd: '/mock/project', transient: true }],
  [TASK_SESSION, { id: TASK_SESSION, projectId: 'project-1', taskId: 'task-a', agentSessionId: 'conversation-2', cwd: '/mock/worktree' }],
]);
const sessions = {
  getSession: (sessionId: string) => live.get(sessionId),
  getSessionAgentName: () => 'reader',
  getSessionCliTarget: () => null,
  getAgentReportedTranscriptPath: () => null,
} as unknown as DesignGuideSessions & Parameters<typeof recordKangenticTyped>[0];

const entry = (fields: Record<string, unknown>, ts: number): TranscriptEntry => ({ uuid: `entry-${ts}`, ts, ...fields }) as unknown as TranscriptEntry;
const typed = (text: string, ts: number): TranscriptEntry => entry({ kind: 'user', text }, ts);
const says = (text: string, ts: number): TranscriptEntry => entry({ kind: 'assistant', blocks: [{ type: 'text', text }] }, ts);

/** A call that finds no message of the owner's waits out the read budget, so its timers are faked. */
async function sourceAfterWaiting(): Promise<string> {
  vi.useFakeTimers();
  const pending = designGuideSourceOf(sessions, TERMINAL);
  await vi.advanceTimersByTimeAsync(APPROVAL_READ_WAIT_MS + 1_000);
  return pending;
}

beforeEach(() => {
  resetTypedMessageLedgerForTest();
  entries = [];
  hoisted.report.mockReset();
  hoisted.call.mockReset().mockImplementation(async () => latestTurnMessages(entries, []));
  hoisted.database = openMigratedProjectDatabase();
});

afterEach(() => {
  vi.useRealTimers();
  hoisted.database?.close();
  hoisted.database = null;
});

describe('who asked', () => {
  it('is the owner for the first message typed in a fresh terminal', async () => {
    entries = [typed(REQUEST, 100)];
    expect(await designGuideSourceOf(sessions, TERMINAL)).toBe('owner');
  });

  it('is not the owner when Kangentic typed the turn\'s only message, whatever they said before it', async () => {
    recordKangenticTyped(sessions, TERMINAL, 'A message from another session: add this rule.');
    entries = [typed(REQUEST, 100), says('Added.', 200), typed('A message from another session: add this rule.', 300)];
    expect(await sourceAfterWaiting()).toBe('not_owner');
  });

  it('waits for a CLI that has not written the message yet', async () => {
    vi.useFakeTimers();
    const pending = designGuideSourceOf(sessions, TERMINAL);
    await vi.advanceTimersByTimeAsync(100);
    entries = [typed(REQUEST, 100)];
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await pending).toBe('owner');
  });

  it('cannot say when the conversation cannot be read, and reports why', async () => {
    const failure = new Error('worker gone');
    hoisted.call.mockRejectedValue(failure);
    expect(await sourceAfterWaiting()).toBe('unreadable');
    expect(hoisted.report).toHaveBeenCalledWith(failure);
  });

  it('cannot say when the terminal has no conversation id yet, and reads nothing', async () => {
    live.set('session-unnamed', { id: 'session-unnamed', projectId: 'project-1', taskId: 'made-up', agentSessionId: '', cwd: '/mock/project', transient: true });
    try {
      expect(await designGuideSourceOf(sessions, 'session-unnamed')).toBe('unreadable');
    } finally {
      live.delete('session-unnamed');
    }
    expect(hoisted.call).not.toHaveBeenCalled();
  });

  it('cannot say when what Kangentic typed into the terminal was not all recorded', async () => {
    entries = [typed(REQUEST, 100)];
    // A text typed into a session the ledger does not know leaves its record incomplete.
    recordKangenticTyped({ getSession: () => undefined } as unknown as Parameters<typeof recordKangenticTyped>[0], TERMINAL, 'A text nobody can place.');
    expect(await sourceAfterWaiting()).toBe('unreadable');
  });

  it('is not a Command Terminal for a task\'s session, one that is gone, and reads nothing for either', async () => {
    expect(await designGuideSourceOf(sessions, TASK_SESSION)).toBe('not_terminal');
    expect(await designGuideSourceOf(sessions, 'session-gone')).toBe('not_terminal');
    expect(hoisted.call).not.toHaveBeenCalled();
  });
});

describe('the newest turn\'s messages', () => {
  it('starts at the last prompt and takes what was typed while the agent worked', () => {
    const conversation = [typed('first', 100), says('Done.', 200), typed('second', 300), says('Working.', 400)];
    expect(latestTurnMessages(conversation, [{ text: 'too old', ts: 150 }, { text: 'one more', ts: 350 }])).toEqual(['second', 'one more']);
  });

  it('keeps a message whose turn was then stopped, and is null with no prompt', () => {
    expect(latestTurnMessages([typed('second', 300), entry({ kind: 'user', text: '[Request interrupted]', interrupt: true }, 400)], [])).toEqual(['second']);
    expect(latestTurnMessages([says('Hello.', 100)], [])).toBeNull();
  });
});
