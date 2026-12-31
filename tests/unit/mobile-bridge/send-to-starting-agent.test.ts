/**
 * A phone message sent while a task's agent is still starting (Sentry
 * DESKTOP-7P, GitHub #1267), from the phone's request to the terminal.
 *
 * The phone is told the message was delivered before the agent can take it, so
 * what a user loses if this goes is the message itself. Runs the REAL handler,
 * hold, background paste, keys guard and paste engine over a REAL migrated
 * database. The session manager is a stub that says when the agent started, and
 * the agent's turn is always over.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import Database from 'better-sqlite3';
import type { CapabilityRequestMessage } from '@kangentic/protocol';
import { runProjectMigrations } from '../../../src/main/db/migrations/project-schema';

let database: Database.Database;

vi.mock('../../../src/main/db/database', () => ({ getProjectDb: () => database }));
vi.mock('../../../src/main/transition-engine/turn-completion', () => ({ waitForTurnCompletion: async () => 'completed' }));

const { handleSendUserMessage } = await import('../../../src/main/mobile-bridge/handlers/send-user-message');
const { deferHeldUntilTurnEnd, registerHeldMessageFlush, resetHeldMessagesForTests } = await import('../../../src/main/held-messages/held-messages');
const { SentSessionMessageRepository } = await import('../../../src/main/db/repositories/sent-session-message-repository');
const { createPasteEngine } = await import('../../../src/main/pty/paste-engine');
const { TerminalSubmit } = await import('../../../src/main/pty/terminal-submit');
const { resetAutomatedKeysGuardForTests } = await import('../../../src/main/pty/automated-keys-guard');

const PROJECT_ID = 'project-1';
const TASK_ID = 'task-starting';
const SESSION_ID = 'session-starting';

/** One session whose shell takes input and whose agent has not shown it started. */
class StartingSession extends EventEmitter {
  status: 'running' | 'exited' = 'running';
  started = false;
  readonly written: string[] = [];

  private row() {
    return { id: SESSION_ID, status: this.status, taskId: TASK_ID, projectId: PROJECT_ID };
  }

  getSession = () => this.row();
  findLiveSessionByTaskId = () => (this.status === 'running' ? this.row() : undefined);
  isWritable = () => this.status === 'running';
  agentStartPending = () => !this.started;
  automatedKeysBlocker = () => (this.started ? null : 'the agent has not shown it started');
  automatedKeysScreenBlocker = async () => null;
  expectsTurnAfterSubmit = () => false;
  pasteShownAs = () => undefined;
  // Both waits can end without the agent's own start signal, so the keys guard is the last check.
  awaitAgentLaunched = async () => true;
  awaitInputReady = async () => true;
  markUserInput = () => undefined;
  subscribeDataTap = () => () => undefined;
  drain = async () => undefined;
  noteSentText = () => undefined;
  writeRaw = (_sessionId: string, data: string) => { this.written.push(data); };
  write = (_sessionId: string, data: string) => {
    this.written.push(data);
    // The submit takes: the agent starts a turn.
    setTimeout(() => this.emit('activity', SESSION_ID, 'thinking', false), 10);
  };

  agentRan(): void {
    this.started = true;
    this.emit('agent-ran', SESSION_ID);
  }

  exit(): void {
    this.status = 'exited';
    this.emit('exit', SESSION_ID, 1);
  }
}

let session: StartingSession;
let unsubscribe: () => void;

function sendFromPhone(text: string) {
  const context = {
    sessionManager: session,
    terminalSubmit: new TerminalSubmit(session as never, createPasteEngine(session as never)),
    terminalSubmitScheduler: { hasPending: () => false },
  } as never;
  unsubscribe = registerHeldMessageFlush(context);
  const request: CapabilityRequestMessage = {
    type: 'capability-request', requestId: 'req-1', verb: 'send-user-message', payload: { sessionId: SESSION_ID, text },
  };
  return handleSendUserMessage(request, { deviceId: 'device-1' }, context);
}

function statuses(): string[] {
  return new SentSessionMessageRepository(database).listForTask(TASK_ID).map((row) => row.status);
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  database = new Database(':memory:');
  runProjectMigrations(database);
  const now = new Date().toISOString();
  const lane = database.prepare('SELECT id FROM swimlanes WHERE name = ?').get('Executing') as { id: string };
  database.prepare(`
    INSERT INTO tasks (id, display_id, title, swimlane_id, position, created_at, updated_at)
    VALUES (?, 7, 'Retry the sync', ?, 0, ?, ?)
  `).run(TASK_ID, lane.id, now, now);
  database.prepare(`
    INSERT INTO sessions (id, task_id, session_type, command, cwd, status, started_at)
    VALUES (?, ?, 'claude_agent', 'claude', '/mock/project', 'running', ?)
  `).run(SESSION_ID, TASK_ID, now);
  session = new StartingSession();
  unsubscribe = () => undefined;
  resetHeldMessagesForTests();
  resetAutomatedKeysGuardForTests();
});

afterEach(() => {
  unsubscribe();
  vi.useRealTimers();
  database.close();
});

describe('a phone message to an agent that is still starting', () => {
  it.each([
    ['a start that sends the agent something', false],
    ['a start that came from opening the task, which keeps held messages back', true],
  ])('answers at once, writes nothing until the agent runs, then submits it once: %s', async (_label, openedTheTask) => {
    if (openedTheTask) deferHeldUntilTurnEnd(SESSION_ID);

    const response = await sendFromPhone('please continue');
    expect(response).toMatchObject({ ok: true, payload: { delivered: true } });

    await vi.advanceTimersByTimeAsync(60_000);
    expect(session.written).toEqual([]);
    expect(statuses()).toEqual(['held']);

    session.agentRan();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(session.written).toEqual(['\x1b[200~please continue\x1b[201~', '\r']);
    expect(statuses()).toEqual(['delivered_from_hold']);
  });

  it('keeps the message for the next agent when the launch dies before the agent runs', async () => {
    const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    await sendFromPhone('please continue');
    await vi.advanceTimersByTimeAsync(5_000);

    session.exit();
    await vi.advanceTimersByTimeAsync(10_000);

    expect(session.written).toEqual([]);
    expect(statuses()).toEqual(['held']);
    consoleErrorSpy.mockRestore();
  });
});
