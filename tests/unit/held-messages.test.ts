/**
 * Held messages (src/main/held-messages/held-messages.ts): a message for a task
 * whose agent is not running waits in the sent-messages log for the task's next
 * agent. Runs the REAL module over a REAL migrated in-memory database; only the
 * two delivery primitives are observed, and the session manager is a stub.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import Database from 'better-sqlite3';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import type { InjectionReport } from '../../src/main/transition-engine/terminal-submit-scheduler';
import type { HeldClaim } from '../../src/main/held-messages/held-messages';
import { MOVE_MESSAGE_MAX_CHARS } from '../../src/main/agent/commands/move-message-limit';
import { designGuideBlock } from '../../src/main/artifacts/design-guide-block';

let database: Database.Database;

vi.mock('../../src/main/db/database', () => ({
  getProjectDb: () => database,
}));

const mockPaste = vi.hoisted(() => vi.fn());
const mockDeliver = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/automations/turn-end/agent-message-delivery', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/automations/turn-end/agent-message-delivery')>();
  return { ...original, pasteAgentMessageInBackground: mockPaste, deliverAgentMessageInBackground: mockDeliver };
});

// The variable catalog needs the whole project (repos, git, ports). What this file
// pins is WHICH held rows are interpolated, so the resolver hands back the task's title.
vi.mock('../../src/main/board-prompts/prompt-template', () => ({
  promptTemplateVarsForTask: () => ({ title: 'Retry the sync' }),
}));

const {
  claimHeldMessages,
  clearHeldMessages,
  commitWhenSessionRuns,
  holdUndeliveredOpening,
  composeOpeningMessage,
  deferHeldUntilTurnEnd,
  deliverOpeningRemainder,
  flushHeldIfLive,
  formatHeldMessages,
  handOverHeldMessages,
  hasHeldDeliveryPending,
  holdTaskMessage,
  isHeldRowClaimed,
  onHeldPasteEntered,
  pasteHeldAfterTurn,
  registerHeldMessageFlush,
  resetHeldMessagesForTests,
  rideHeldCarriedByReplay,
  settleClaimFromReport,
} = await import('../../src/main/held-messages/held-messages');
const { SentSessionMessageRepository } = await import('../../src/main/db/repositories/sent-session-message-repository');
const { markRecapSession, resetRecapSessionsForTests } = await import('../../src/main/automations/turn-end/recap-turns');

const PROJECT_ID = 'project-held';
const TASK_ID = 'task-held';

interface StubSession {
  id: string;
  status: 'running' | 'queued';
  writable: boolean;
}

/** A session manager stub: the task's live session (if any) and the events the flush listens to. */
function makeContext(live: StubSession | null = null) {
  const emitter = new EventEmitter();
  let current = live;
  let startPending = false;
  const sessionManager = {
    agentStartPending: vi.fn(() => startPending),
    findLiveSessionByTaskId: vi.fn(() => (current ? { id: current.id, transient: false } : undefined)),
    isWritable: vi.fn((sessionId: string) => current?.id === sessionId && current.writable),
    getSession: vi.fn((sessionId: string) => (current?.id === sessionId ? { id: current.id, status: current.status } : undefined)),
    on: emitter.on.bind(emitter),
    off: emitter.off.bind(emitter),
    emit: emitter.emit.bind(emitter),
    listenerCount: emitter.listenerCount.bind(emitter),
  };
  return {
    context: { sessionManager } as never,
    sessionManager,
    setLive: (session: StubSession | null) => { current = session; },
    /** An adapter that reports its start, and whose agent has not shown it ran. */
    setStartPending: (pending: boolean) => { startPending = pending; },
  };
}

function laneId(name: string): string {
  return (database.prepare('SELECT id FROM swimlanes WHERE name = ?').get(name) as { id: string }).id;
}

function seedTask(options: { lane?: string; archived?: boolean; displayId?: number } = {}): void {
  const now = new Date().toISOString();
  database.prepare(`
    INSERT INTO tasks (id, display_id, title, swimlane_id, position, created_at, updated_at, archived_at)
    VALUES (?, ?, ?, ?, 0, ?, ?, ?)
  `).run(TASK_ID, options.displayId ?? 412, 'Retry the sync', laneId(options.lane ?? 'Executing'), now, now, options.archived ? now : null);
}

function seedSession(sessionId: string): void {
  database.prepare(`
    INSERT INTO sessions (id, task_id, session_type, command, cwd, status, started_at)
    VALUES (?, ?, 'claude_agent', 'claude', '/mock/project', 'running', ?)
  `).run(sessionId, TASK_ID, new Date().toISOString());
}

function statuses(): string[] {
  return new SentSessionMessageRepository(database).listForTask(TASK_ID).map((row) => row.status);
}

function report(fields: Partial<InjectionReport>): InjectionReport {
  return {
    taskId: TASK_ID,
    sessionId: 'session-next',
    commands: [],
    outcome: 'unconfirmed',
    unconfirmedCommands: [],
    discardedDraft: null,
    interruptedTurn: false,
    escalated: false,
    ...fields,
  };
}

beforeEach(() => {
  database = new Database(':memory:');
  database.pragma('foreign_keys = ON');
  runProjectMigrations(database);
  resetHeldMessagesForTests();
  resetRecapSessionsForTests();
  mockPaste.mockReset();
  mockDeliver.mockReset();
});

afterEach(() => {
  database.close();
  vi.useRealTimers();
});

describe('formatting the opening message', () => {
  it('sends a single held message as written, with no number', () => {
    expect(formatHeldMessages(['Lower the cap to 3.'])).toBe('Lower the cap to 3.');
  });

  it('numbers several, oldest first, with a blank line between', () => {
    expect(formatHeldMessages(['Two findings need a decision.\n- The retry cap is 5.', 'Lower the cap to 3.']))
      .toBe('1. Two findings need a decision.\n- The retry cap is 5.\n\n2. Lower the cap to 3.');
  });

  it('gives several artifact notes one design guide, the newest, ahead of the first of them', () => {
    const note = (guide: string, text: string) => `<artifact>\n${designGuideBlock(guide)}\n${text}\n</artifact>`;
    const both = `1. ${note('One decision per board.', 'Make it blue.')}\n\n2. <artifact>\nMake it wider.\n</artifact>`;
    expect(formatHeldMessages([note('One decision per board.', 'Make it blue.'), note('One decision per board.', 'Make it wider.')])).toBe(both);
    // Edited in Settings between the two: the agent gets only the guide that holds now.
    expect(formatHeldMessages([note('An older guide.', 'Make it blue.'), note('One decision per board.', 'Make it wider.')])).toBe(both);
    expect(formatHeldMessages([note('One decision per board.', 'Make it blue.')])).toBe(note('One decision per board.', 'Make it blue.'));
    // The newest message ends with its guide, so its block has no line end. The older note keeps its own
    // line end after the moved block, and the newest keeps the line end that stood before its block.
    const guideLast = `<artifact>\nMake it wider.\n${designGuideBlock('One decision per board.')}`;
    const moved = formatHeldMessages([note('An older guide.', 'Make it blue.'), guideLast]);
    expect(moved).toBe(`1. ${note('One decision per board.', 'Make it blue.')}\n\n2. <artifact>\nMake it wider.\n`);
    expect(moved).toContain('</design_guide>\nMake it blue.');
    expect(moved.match(/<design_guide>/g)).toHaveLength(1);
    // A guide that ends the first message stays its end, with no line added after it.
    expect(formatHeldMessages([guideLast, note('One decision per board.', 'Make it blue.')]).startsWith(`1. ${guideLast}\n\n2. `)).toBe(true);
  });

  it('puts the held messages after the column\'s message, a blank line between', () => {
    expect(composeOpeningMessage('Address the review findings, then push a fix.', '1. a\n\n2. b')).toEqual({
      prompt: 'Address the review findings, then push a fix.\n\n1. a\n\n2. b',
      heldAfterTurn: false,
    });
  });

  it('makes the held messages the whole opening message when there is no column message', () => {
    expect(composeOpeningMessage(undefined, 'Lower the cap.')).toEqual({ prompt: 'Lower the cap.', heldAfterTurn: false });
    expect(composeOpeningMessage('   ', 'Lower the cap.')).toEqual({ prompt: 'Lower the cap.', heldAfterTurn: false });
  });

  it('keeps them apart from a slash command, whose arguments they would become', () => {
    expect(composeOpeningMessage('/code-review main', 'Lower the cap.')).toEqual({ prompt: '/code-review main', heldAfterTurn: true });
  });

  it('leaves the lead alone with nothing held', () => {
    expect(composeOpeningMessage('/code-review', undefined)).toEqual({ prompt: '/code-review', heldAfterTurn: false });
  });
});

describe('holdTaskMessage', () => {
  it('holds a message for a task with no running agent', () => {
    seedTask();
    const { context } = makeContext();

    const outcome = holdTaskMessage(context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'Lower the cap to 3.', callerSessionId: 'caller' });

    expect(outcome).toEqual({ status: 'held', displayId: 412, rowId: expect.any(String) });
    expect(new SentSessionMessageRepository(database).listHeldForTask(TASK_ID)).toEqual([
      expect.objectContaining({ message: 'Lower the cap to 3.', session_id: null, caller_session_id: 'caller', status: 'held' }),
    ]);
  });

  it('holds for a task in To Do: its first agent gets it', () => {
    seedTask({ lane: 'To Do' });
    expect(holdTaskMessage(makeContext().context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'x' }).status).toBe('held');
  });

  it.each([
    ['in Done', { lane: 'Done' }],
    ['archived', { archived: true }],
  ])('refuses a task %s, which holds nothing', (_label, taskFields) => {
    seedTask(taskFields);

    const outcome = holdTaskMessage(makeContext().context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'x' });

    expect(outcome).toEqual({ status: 'refused', error: expect.stringContaining('is in Done') });
    expect(statuses()).toEqual([]);
  });

  it('refuses a task that does not exist', () => {
    expect(holdTaskMessage(makeContext().context, { projectId: PROJECT_ID, taskId: 'missing', message: 'x' }).status).toBe('refused');
  });

  it('hands the message straight to an agent that went live meanwhile', () => {
    seedTask();
    seedSession('session-live');
    const { context } = makeContext({ id: 'session-live', status: 'running', writable: true });

    holdTaskMessage(context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'Lower the cap.' });

    // Logged as a held message, never as a column automation.
    expect(mockPaste).toHaveBeenCalledWith(context, expect.objectContaining({ sessionId: 'session-live', message: 'Lower the cap.', source: 'held-message' }));
    const onOutcome = (mockPaste.mock.calls[0][1] as { onOutcome: (report: InjectionReport) => void }).onOutcome;
    onOutcome(report({ sessionId: 'session-live', outcome: 'unconfirmed' }));
    expect(statuses()).toEqual(['delivered_from_hold']);
  });
});

describe('claims', () => {
  beforeEach(() => {
    seedTask();
    seedSession('session-next');
  });

  function hold(message: string): void {
    holdTaskMessage(makeContext().context, { projectId: PROJECT_ID, taskId: TASK_ID, message });
  }

  it('claims every held message once, as one numbered message', () => {
    hold('first');
    hold('second');
    const { context } = makeContext();

    const claim = claimHeldMessages(context, PROJECT_ID, TASK_ID);
    expect(claim?.text).toBe('1. first\n\n2. second');
    // A second start while the first is delivering gets nothing.
    expect(claimHeldMessages(context, PROJECT_ID, TASK_ID)).toBeNull();

    claim?.commit('session-next');
    expect(statuses()).toEqual(['delivered_from_hold', 'delivered_from_hold']);
    // Delivered once: a later agent does not receive them again.
    expect(claimHeldMessages(context, PROJECT_ID, TASK_ID)).toBeNull();
  });

  it('interpolates a held saved prompt at the claim, and sends every other held message exactly as written', () => {
    const { context } = makeContext();
    holdTaskMessage(context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'Plain text with {{title}} in it' });
    holdTaskMessage(context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'Look at {{title}} [{{nope}}]', template: true });

    // The stored rows keep the raw text: variables resolve when an agent gets them.
    const stored = new SentSessionMessageRepository(database).listHeldForTask(TASK_ID);
    expect(stored.map((row) => [row.message, row.template])).toEqual([
      ['Plain text with {{title}} in it', false],
      ['Look at {{title}} [{{nope}}]', true],
    ]);

    const claim = claimHeldMessages(context, PROJECT_ID, TASK_ID);
    expect(claim?.text).toBe('1. Plain text with {{title}} in it\n\n2. Look at Retry the sync []');
  });

  it('hands a lone held saved prompt over with its variables resolved and nothing prepended', () => {
    const { context } = makeContext();
    holdTaskMessage(context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'Review {{title}}.', template: true });

    expect(claimHeldMessages(context, PROJECT_ID, TASK_ID)?.text).toBe('Review Retry the sync.');
  });

  it('puts released messages back on hold for the next start', () => {
    hold('first');
    const { context } = makeContext();
    claimHeldMessages(context, PROJECT_ID, TASK_ID)?.release();

    expect(statuses()).toEqual(['held']);
    expect(claimHeldMessages(context, PROJECT_ID, TASK_ID)?.text).toBe('first');
  });

  it('settles once: the first outcome wins', () => {
    hold('first');
    const claim = claimHeldMessages(makeContext().context, PROJECT_ID, TASK_ID);
    claim?.fail('typed and lost');
    claim?.commit('session-next');

    expect(statuses()).toEqual(['failed']);
    expect(claim?.isSettled()).toBe(true);
  });

  it('keeps a cleared message cleared when its delivery settles after the clear', () => {
    hold('first');
    const claim = claimHeldMessages(makeContext().context, PROJECT_ID, TASK_ID);

    clearHeldMessages(PROJECT_ID, TASK_ID);
    claim?.commit('session-next');

    expect(statuses()).toEqual(['cleared']);
  });

  describe('settling from a delivery report', () => {
    it.each([
      ['confirmed', report({ outcome: 'confirmed' }), 'delivered_from_hold'],
      ['unconfirmed', report({ outcome: 'unconfirmed' }), 'delivered_from_hold'],
      ['superseded before typing', report({ outcome: 'cancelled', textReachedAgent: false }), 'held'],
      ['the session gone before typing', report({ outcome: 'failed', textReachedAgent: false, reason: 'gone' }), 'held'],
      ['a CLI that never came alive', report({ outcome: 'failed', textReachedAgent: false, reason: 'never ready' }), 'held'],
      ['a failure after typing began', report({ outcome: 'failed', reason: 'no submission evidence' }), 'failed'],
    ])('%s', (_label, deliveryReport, expected) => {
      hold('first');
      const claim = claimHeldMessages(makeContext().context, PROJECT_ID, TASK_ID);
      if (!claim) throw new Error('nothing claimed');

      settleClaimFromReport(claim, deliveryReport, { flushOnRelease: false });

      expect(statuses()).toEqual([expected]);
    });
  });
});

describe('command-line rides', () => {
  beforeEach(() => {
    seedTask();
    seedSession('session-next');
    holdTaskMessage(makeContext().context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'first' });
  });

  it('commits at once when the session already runs', () => {
    const { context } = makeContext({ id: 'session-next', status: 'running', writable: true });
    const claim = claimHeldMessages(context, PROJECT_ID, TASK_ID);
    if (!claim) throw new Error('nothing claimed');

    commitWhenSessionRuns(context, claim, 'session-next');

    expect(statuses()).toEqual(['delivered_from_hold']);
  });

  it('waits for a queued session to run before it commits', () => {
    const { context, sessionManager } = makeContext({ id: 'session-next', status: 'queued', writable: false });
    const unsubscribe = registerHeldMessageFlush(context);
    const claim = claimHeldMessages(context, PROJECT_ID, TASK_ID);
    if (!claim) throw new Error('nothing claimed');

    commitWhenSessionRuns(context, claim, 'session-next');
    expect(statuses()).toEqual(['held']);

    sessionManager.emit('session-changed', 'session-next', { status: 'running', taskId: TASK_ID, projectId: PROJECT_ID });
    expect(statuses()).toEqual(['delivered_from_hold']);
    unsubscribe();
  });

  it('puts them back on hold when the queued session is removed before it runs', () => {
    const { context, sessionManager } = makeContext({ id: 'session-next', status: 'queued', writable: false });
    const unsubscribe = registerHeldMessageFlush(context);
    const claim = claimHeldMessages(context, PROJECT_ID, TASK_ID);
    if (!claim) throw new Error('nothing claimed');

    commitWhenSessionRuns(context, claim, 'session-next');
    sessionManager.emit('session-removed', 'session-next', {});

    expect(statuses()).toEqual(['held']);
    expect(claimHeldMessages(context, PROJECT_ID, TASK_ID)?.text).toBe('first');
    unsubscribe();
  });
});

// #1235: a queued resume's command carried the column's message and the held
// messages after it. A quit forgot the ride, so their rows are still held, and
// the recovery that replays the owed message must not paste them a second time.
describe('held messages an owed column message replays', () => {
  const OWED = '/merge-pull-request\n\nfirst';

  beforeEach(() => {
    seedTask();
    seedSession('session-next');
    holdTaskMessage(makeContext().context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'first' });
  });

  it('rides the replayed session and commits when it runs, so the flush pastes nothing', () => {
    const { context } = makeContext({ id: 'session-next', status: 'running', writable: true });

    rideHeldCarriedByReplay(context, { projectId: PROJECT_ID, taskId: TASK_ID, sessionId: 'session-next', prompt: OWED });

    expect(statuses()).toEqual(['delivered_from_hold']);
    flushHeldIfLive(context, PROJECT_ID, TASK_ID);
    expect(mockPaste).not.toHaveBeenCalled();
  });

  it('waits for a replay queued behind the column\'s limit, as any queued ride does', () => {
    const { context, sessionManager } = makeContext({ id: 'session-next', status: 'queued', writable: false });
    const unsubscribe = registerHeldMessageFlush(context);

    rideHeldCarriedByReplay(context, { projectId: PROJECT_ID, taskId: TASK_ID, sessionId: 'session-next', prompt: OWED });
    expect(statuses()).toEqual(['held']);

    sessionManager.emit('session-changed', 'session-next', { status: 'running', taskId: TASK_ID, projectId: PROJECT_ID });
    expect(statuses()).toEqual(['delivered_from_hold']);
    unsubscribe();
  });

  // A message held since the queued command was built is in no prompt.
  it('leaves them held for the flush when the prompt does not carry them', () => {
    const { context } = makeContext({ id: 'session-next', status: 'running', writable: true });

    rideHeldCarriedByReplay(context, { projectId: PROJECT_ID, taskId: TASK_ID, sessionId: 'session-next', prompt: '/merge-pull-request' });

    expect(statuses()).toEqual(['held']);
    expect(claimHeldMessages(context, PROJECT_ID, TASK_ID)?.text).toBe('first');
  });
});

describe('a ride on a launch whose agent has not shown it started', () => {
  beforeEach(() => {
    seedTask();
    seedSession('session-next');
    holdTaskMessage(makeContext().context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'first' });
  });

  function rideOnRunningShell() {
    const stub = makeContext({ id: 'session-next', status: 'running', writable: false });
    stub.setStartPending(true);
    const unsubscribe = registerHeldMessageFlush(stub.context);
    const claim = claimHeldMessages(stub.context, PROJECT_ID, TASK_ID);
    if (!claim) throw new Error('nothing claimed');
    commitWhenSessionRuns(stub.context, claim, 'session-next');
    return { ...stub, unsubscribe };
  }

  it('waits for the agent, since a running PTY is only a shell', () => {
    const { sessionManager, setStartPending, unsubscribe } = rideOnRunningShell();
    expect(statuses()).toEqual(['held']);

    setStartPending(false);
    sessionManager.emit('agent-ran', 'session-next');

    expect(statuses()).toEqual(['delivered_from_hold']);
    unsubscribe();
  });

  it('puts them back for the retry of a failed resume, which replays no prompt', () => {
    const { context, sessionManager, unsubscribe } = rideOnRunningShell();

    sessionManager.emit('session-changed', 'session-next', { status: 'suspended' });

    expect(statuses()).toEqual(['held']);
    expect(claimHeldMessages(context, PROJECT_ID, TASK_ID)?.text).toBe('first');
    unsubscribe();
  });

  it('commits them for a fresh launch marked failed, whose replayed prompt holds them', () => {
    const { context, sessionManager, unsubscribe } = rideOnRunningShell();
    database.prepare('UPDATE sessions SET launch_failed_at = ? WHERE id = ?').run(new Date().toISOString(), 'session-next');

    sessionManager.emit('session-changed', 'session-next', { status: 'suspended' });

    expect(statuses()).toEqual(['delivered_from_hold']);
    expect(claimHeldMessages(context, PROJECT_ID, TASK_ID)).toBeNull();
    unsubscribe();
  });

  it('puts them back when the launch record cannot be read, since committing on a failed read loses them', () => {
    const { context, sessionManager, unsubscribe } = rideOnRunningShell();
    // The record says the launch failed, so only the failed read keeps these held.
    database.prepare('UPDATE sessions SET launch_failed_at = ? WHERE id = ?').run(new Date().toISOString(), 'session-next');
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const realPrepare = database.prepare.bind(database);
    vi.spyOn(database, 'prepare').mockImplementation(((sql: string) => {
      if (sql.includes('FROM sessions WHERE task_id')) throw new Error('database is locked');
      return realPrepare(sql);
    }) as typeof database.prepare);

    sessionManager.emit('session-changed', 'session-next', { status: 'suspended' });
    vi.restoreAllMocks();

    expect(logged).toHaveBeenCalled();
    expect(statuses()).toEqual(['held']);
    expect(claimHeldMessages(context, PROJECT_ID, TASK_ID)?.text).toBe('first');
    unsubscribe();
  });

  it('commits them when the session ends with evidence that came with no event', () => {
    const { sessionManager, setStartPending, unsubscribe } = rideOnRunningShell();

    setStartPending(false);
    sessionManager.emit('exit', 'session-next', 0);

    expect(statuses()).toEqual(['delivered_from_hold']);
    unsubscribe();
  });

  it('holds a queued session\'s ride past its promotion too', () => {
    const { context, sessionManager, setStartPending } = makeContext({ id: 'session-next', status: 'queued', writable: false });
    setStartPending(true);
    const unsubscribe = registerHeldMessageFlush(context);
    const claim = claimHeldMessages(context, PROJECT_ID, TASK_ID);
    if (!claim) throw new Error('nothing claimed');
    commitWhenSessionRuns(context, claim, 'session-next');

    sessionManager.emit('session-changed', 'session-next', { status: 'running', taskId: TASK_ID, projectId: PROJECT_ID });
    expect(statuses()).toEqual(['held']);

    sessionManager.emit('agent-ran', 'session-next');
    expect(statuses()).toEqual(['delivered_from_hold']);
    unsubscribe();
  });

  it('puts a waiting ride back when the listeners go', () => {
    const { context, unsubscribe } = rideOnRunningShell();
    unsubscribe();
    expect(claimHeldMessages(context, PROJECT_ID, TASK_ID)?.text).toBe('first');
  });
});

describe('a column message the failed launch never took', () => {
  beforeEach(() => {
    seedTask();
    seedSession('session-next');
  });

  const undelivered = report({ outcome: 'cancelled', textReachedAgent: false });
  const opening = { projectId: PROJECT_ID, taskId: TASK_ID, message: 'Address the findings.', report: undelivered, taskStayed: true };

  it('is held for the next agent', () => {
    const { context, setStartPending } = makeContext();
    setStartPending(true);

    holdUndeliveredOpening(context, opening);

    expect(statuses()).toEqual(['held']);
    expect(claimHeldMessages(context, PROJECT_ID, TASK_ID)?.text).toBe('Address the findings.');
  });

  it('is not held for a task that has left the column', () => {
    const { context, setStartPending } = makeContext();
    setStartPending(true);

    holdUndeliveredOpening(context, { ...opening, taskStayed: false });

    expect(statuses()).toEqual([]);
  });

  it('is not held when the agent ran, which keeps the notice and Run again', () => {
    holdUndeliveredOpening(makeContext().context, opening);
    expect(statuses()).toEqual([]);
  });

  it('is not held once any of it reached the agent', () => {
    const { context, setStartPending } = makeContext();
    setStartPending(true);

    holdUndeliveredOpening(context, { ...opening, report: report({ outcome: 'failed', textReachedAgent: true }) });

    expect(statuses()).toEqual([]);
  });
});

describe('the late flush', () => {
  beforeEach(() => {
    seedTask();
    seedSession('session-next');
    holdTaskMessage(makeContext().context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'first' });
  });

  it('does nothing without a live, writable agent', () => {
    flushHeldIfLive(makeContext().context, PROJECT_ID, TASK_ID);
    flushHeldIfLive(makeContext({ id: 'session-next', status: 'queued', writable: false }).context, PROJECT_ID, TASK_ID);

    expect(mockPaste).not.toHaveBeenCalled();
    expect(statuses()).toEqual(['held']);
  });

  it('leaves them held for an agent that opened on an expired conversation\'s recap', () => {
    markRecapSession('session-next');

    flushHeldIfLive(makeContext({ id: 'session-next', status: 'running', writable: true }).context, PROJECT_ID, TASK_ID);

    expect(mockPaste).not.toHaveBeenCalled();
  });

  it('pastes them to an agent that started outside spawnAgent, a beat after it first runs', () => {
    vi.useFakeTimers();
    const { context, sessionManager } = makeContext({ id: 'session-next', status: 'running', writable: true });
    const unsubscribe = registerHeldMessageFlush(context);

    sessionManager.emit('session-changed', 'session-next', { status: 'running', taskId: TASK_ID, projectId: PROJECT_ID });
    expect(mockPaste).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1_000);

    expect(mockPaste).toHaveBeenCalledWith(context, expect.objectContaining({ sessionId: 'session-next', message: 'first' }));
    unsubscribe();
  });

  it('never flushes again from its own release, so a paste that keeps failing cannot loop', () => {
    const { context } = makeContext({ id: 'session-next', status: 'running', writable: true });

    flushHeldIfLive(context, PROJECT_ID, TASK_ID);
    const onOutcome = (mockPaste.mock.calls[0][1] as { onOutcome: (report: InjectionReport) => void }).onOutcome;
    onOutcome(report({ outcome: 'failed', textReachedAgent: false, reason: 'turn wait timed out' }));

    expect(mockPaste).toHaveBeenCalledTimes(1);
    expect(statuses()).toEqual(['held']);
  });
});

describe('deliverOpeningRemainder', () => {
  beforeEach(() => {
    seedTask();
    seedSession('session-next');
    holdTaskMessage(makeContext().context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'Lower the cap.' });
  });

  it('types what the resume could not carry, and settles the held messages in it from its report', () => {
    const { context } = makeContext({ id: 'session-next', status: 'running', writable: true });
    const held = claimHeldMessages(context, PROJECT_ID, TASK_ID);

    deliverOpeningRemainder(context, {
      taskId: TASK_ID, sessionId: 'session-next', unsentPrompt: '/code-review\n\nLower the cap.',
      held, heldInPrompt: true, heldAfterTurn: false, verifier: null,
    });

    expect(mockDeliver).toHaveBeenCalledWith(context, expect.objectContaining({ message: '/code-review\n\nLower the cap.', freshlySpawned: true }));
    expect(statuses()).toEqual(['held']);
    (mockDeliver.mock.calls[0][1] as { onOutcome: (report: InjectionReport) => void }).onOutcome(report({ outcome: 'confirmed' }));
    expect(statuses()).toEqual(['delivered_from_hold']);
  });

  it('commits held messages that rode the command line', () => {
    const { context } = makeContext({ id: 'session-next', status: 'running', writable: true });
    const held = claimHeldMessages(context, PROJECT_ID, TASK_ID);

    deliverOpeningRemainder(context, {
      taskId: TASK_ID, sessionId: 'session-next', unsentPrompt: null,
      held, heldInPrompt: true, heldAfterTurn: false, verifier: null,
    });

    expect(mockDeliver).not.toHaveBeenCalled();
    expect(statuses()).toEqual(['delivered_from_hold']);
  });

  it('pastes held messages after a slash command\'s turn', () => {
    const { context } = makeContext({ id: 'session-next', status: 'running', writable: true });
    const held = claimHeldMessages(context, PROJECT_ID, TASK_ID);

    deliverOpeningRemainder(context, {
      taskId: TASK_ID, sessionId: 'session-next', unsentPrompt: null,
      held, heldInPrompt: false, heldAfterTurn: true, verifier: null,
    });

    expect(mockPaste).toHaveBeenCalledWith(context, expect.objectContaining({ message: 'Lower the cap.', source: 'held-message' }));
  });

  it('puts a claim that no delivery took back on hold instead of leaving it reserved', () => {
    // No live agent, so the release's flush has nothing to hand the rows to and
    // they are observable as claimable again.
    const { context, sessionManager } = makeContext();
    const held = claimHeldMessages(context, PROJECT_ID, TASK_ID);
    if (!held) throw new Error('nothing claimed');

    deliverOpeningRemainder(context, {
      taskId: TASK_ID, sessionId: 'session-next', unsentPrompt: null,
      held, heldInPrompt: false, heldAfterTurn: false, verifier: null,
    });

    expect(held.isSettled()).toBe(true);
    expect(mockDeliver).not.toHaveBeenCalled();
    expect(mockPaste).not.toHaveBeenCalled();
    // The release asked the flush to look for a live agent.
    expect(sessionManager.findLiveSessionByTaskId).toHaveBeenCalledWith(TASK_ID);
    expect(statuses()).toEqual(['held']);
    expect(claimHeldMessages(context, PROJECT_ID, TASK_ID)?.text).toBe('Lower the cap.');
  });
});

/** The payload of a `session-changed` report for a task session. */
function sessionChange(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { status: 'running', taskId: TASK_ID, projectId: PROJECT_ID, ...overrides };
}

describe('the session listeners of registerHeldMessageFlush', () => {
  beforeEach(() => {
    // A `running` report schedules a real one second timer; fake timers keep a
    // stray one from flushing into a later test's database.
    vi.useFakeTimers();
    seedTask();
    seedSession('session-next');
    holdTaskMessage(makeContext().context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'first' });
  });

  /** Claim what is held and hand the claim to a queued session, as a command line ride. */
  function rideOnQueuedSession(context: ReturnType<typeof makeContext>['context'], sessionId: string): HeldClaim {
    const claim = claimHeldMessages(context, PROJECT_ID, TASK_ID);
    if (!claim) throw new Error('nothing claimed');
    commitWhenSessionRuns(context, claim, sessionId);
    return claim;
  }

  it('flushes once when the same session reports running twice', () => {
    const { context, sessionManager } = makeContext({ id: 'session-next', status: 'running', writable: true });
    const unsubscribe = registerHeldMessageFlush(context);

    sessionManager.emit('session-changed', 'session-next', sessionChange());
    sessionManager.emit('session-changed', 'session-next', sessionChange());
    vi.advanceTimersByTime(1_000);

    // The paste count alone cannot tell: a second flush finds the rows already
    // reserved and pastes nothing. The lookup of the live agent is the flush.
    expect(sessionManager.findLiveSessionByTaskId).toHaveBeenCalledTimes(1);
    expect(mockPaste).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  // Opening a task resumes its agent, and opening must not spend a turn.
  describe('a session a task\'s opening resumed (deferHeldUntilTurnEnd)', () => {
    function resumedByOpening() {
      const stub = makeContext({ id: 'session-next', status: 'running', writable: true });
      stub.sessionManager.getSession.mockImplementation((sessionId: string) => (
        { id: sessionId, status: 'running', taskId: TASK_ID, projectId: PROJECT_ID } as never
      ));
      deferHeldUntilTurnEnd('session-next');
      const unsubscribe = registerHeldMessageFlush(stub.context);
      stub.sessionManager.emit('session-changed', 'session-next', sessionChange());
      vi.advanceTimersByTime(1_000);
      return { ...stub, unsubscribe };
    }

    it('pastes nothing when it starts, so the message stays held', () => {
      const { unsubscribe } = resumedByOpening();

      expect(mockPaste).not.toHaveBeenCalled();
      expect(statuses()).toEqual(['held']);
      unsubscribe();
    });

    it('pastes once the agent ends a turn', () => {
      const { sessionManager, unsubscribe } = resumedByOpening();

      sessionManager.emit('turn-ended', { sessionId: 'session-next', taskId: TASK_ID, projectId: PROJECT_ID });

      expect(mockPaste).toHaveBeenCalledTimes(1);
      // An idle turn end: the paste waits for idle, as every other flush does.
      expect(mockPaste.mock.calls[0][1].acceptHeld).toBeFalsy();
      unsubscribe();
    });

    // An agent running background shells ends every turn held, and the drain can
    // be hours and many turns away. Waiting for it held a week-old note through a
    // whole session and pasted it into the user's reply slot.
    it('pastes at a turn end held by background shells, accepting the held turn', () => {
      const { context, sessionManager, unsubscribe } = resumedByOpening();

      sessionManager.emit('turn-ended-held', { sessionId: 'session-next', taskId: TASK_ID, projectId: PROJECT_ID });

      expect(mockPaste).toHaveBeenCalledTimes(1);
      expect(mockPaste).toHaveBeenCalledWith(
        context,
        expect.objectContaining({ sessionId: 'session-next', message: 'first', acceptHeld: true }),
      );
      unsubscribe();
    });

    it('pastes once across a held turn end and the drain that follows it', () => {
      const { sessionManager, unsubscribe } = resumedByOpening();

      sessionManager.emit('turn-ended-held', { sessionId: 'session-next', taskId: TASK_ID, projectId: PROJECT_ID });
      sessionManager.emit('turn-ended', { sessionId: 'session-next', taskId: TASK_ID, projectId: PROJECT_ID, heldReported: true });

      expect(mockPaste).toHaveBeenCalledTimes(1);
      unsubscribe();
    });

    it('pastes nothing for another session\'s held turn end', () => {
      const { sessionManager, unsubscribe } = resumedByOpening();

      sessionManager.emit('turn-ended-held', { sessionId: 'session-other', taskId: TASK_ID, projectId: PROJECT_ID });

      expect(mockPaste).not.toHaveBeenCalled();
      expect(statuses()).toEqual(['held']);
      unsubscribe();
    });

    // Only a session whose opening resumed it is owed a paste at a held turn end.
    // If an ordinary session's held turn end flushed too, a note held for later
    // would land in the reply slot of a user mid-conversation.
    it('pastes nothing at a held turn end of a session that was not deferred', () => {
      const { context, sessionManager } = makeContext({ id: 'session-next', status: 'running', writable: true });
      const unsubscribe = registerHeldMessageFlush(context);
      sessionManager.emit('session-changed', 'session-next', sessionChange());
      vi.advanceTimersByTime(1_000);
      // The ordinary first-running flush took the row held in beforeEach.
      expect(mockPaste).toHaveBeenCalledTimes(1);
      mockPaste.mockClear();
      // Hold a new row through a context with no live agent, so it stays unclaimed.
      holdTaskMessage(makeContext().context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'second' });

      sessionManager.emit('turn-ended-held', { sessionId: 'session-next', taskId: TASK_ID, projectId: PROJECT_ID });

      expect(mockPaste).not.toHaveBeenCalled();
      unsubscribe();
    });

    it('stops listening for held turn ends once unsubscribed', () => {
      const { sessionManager, unsubscribe } = resumedByOpening();
      unsubscribe();

      sessionManager.emit('turn-ended-held', { sessionId: 'session-next', taskId: TASK_ID, projectId: PROJECT_ID });

      expect(mockPaste).not.toHaveBeenCalled();
    });

    // A resumed Claude reloads its context with no hook, the status heartbeat reads
    // that as thinking, and a watchdog idles it: no turn ran, so nothing is owed.
    it('pastes nothing when the session reads active and idle with no turn ended', () => {
      const { sessionManager, unsubscribe } = resumedByOpening();

      sessionManager.emit('activity', 'session-next', 'thinking');
      sessionManager.emit('activity', 'session-next', 'idle');

      expect(mockPaste).not.toHaveBeenCalled();
      expect(statuses()).toEqual(['held']);
      unsubscribe();
    });

    it('pastes nothing for another session\'s turn end', () => {
      const { sessionManager, unsubscribe } = resumedByOpening();

      sessionManager.emit('turn-ended', { sessionId: 'session-other', taskId: TASK_ID, projectId: PROJECT_ID });

      expect(mockPaste).not.toHaveBeenCalled();
      unsubscribe();
    });

    it('keeps the message for the next start when the session ends with no turn', () => {
      const { sessionManager, unsubscribe } = resumedByOpening();

      sessionManager.emit('exit', 'session-next');

      expect(mockPaste).not.toHaveBeenCalled();
      expect(statuses()).toEqual(['held']);
      unsubscribe();
    });

    // The mark belongs to the session. Once the session is gone, a flush that finds
    // a live agent under the same id must treat it as unmarked, or the mark would
    // outlive the session it was made for and hold a later flush off for good.
    it.each([
      ['it exits', 'exit', ['session-next']],
      ['it is removed', 'session-removed', ['session-next']],
      ['it is suspended', 'session-changed', ['session-next', sessionChange({ status: 'suspended' })]],
    ])('forgets the mark when %s', (_label, eventName, eventArguments) => {
      const { context, sessionManager, unsubscribe } = resumedByOpening();

      sessionManager.emit(eventName, ...eventArguments);
      flushHeldIfLive(context, PROJECT_ID, TASK_ID);

      expect(mockPaste).toHaveBeenCalledTimes(1);
      expect(mockPaste).toHaveBeenCalledWith(context, expect.objectContaining({ sessionId: 'session-next', message: 'first' }));
      unsubscribe();
    });

    // A resume queued behind a full column is promoted later, and is still the
    // session the task's opening resumed.
    it('keeps the mark while the session is queued', () => {
      const { context, sessionManager, unsubscribe } = resumedByOpening();

      sessionManager.emit('session-changed', 'session-next', sessionChange({ status: 'queued' }));
      flushHeldIfLive(context, PROJECT_ID, TASK_ID);

      expect(mockPaste).not.toHaveBeenCalled();
      expect(statuses()).toEqual(['held']);
      unsubscribe();
    });
  });

  // A phone message sent while the agent boots is held, and the phone is told it
  // was delivered. The session it was sent to has to get it, even one that keeps
  // other held messages waiting (DESKTOP-7P).
  describe('a message a person sent to a session that has not started yet (sentToSession)', () => {
    function sendTo(context: ReturnType<typeof makeContext>['context'], sentToSession?: string): void {
      holdTaskMessage(context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'second', ...(sentToSession ? { sentToSession } : {}) });
    }

    it('goes to a session the task\'s opening resumed without waiting for a turn to end', () => {
      const { context } = makeContext({ id: 'session-next', status: 'running', writable: true });
      deferHeldUntilTurnEnd('session-next');

      sendTo(context, 'session-next');

      // What was already held goes along, oldest first.
      expect(mockPaste).toHaveBeenCalledTimes(1);
      expect(mockPaste).toHaveBeenCalledWith(context, expect.objectContaining({ sessionId: 'session-next', message: '1. first\n\n2. second' }));
    });

    it('opens the session for that one hand-over: a later message nobody sent to it waits again', () => {
      const { context } = makeContext({ id: 'session-next', status: 'running', writable: true });
      deferHeldUntilTurnEnd('session-next');
      sendTo(context, 'session-next');
      mockPaste.mockClear();

      holdTaskMessage(context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'a note for later' });
      expect(mockPaste).not.toHaveBeenCalled();

      sendTo(context, 'session-next');
      expect(mockPaste).toHaveBeenCalledTimes(1);
    });

    it('waits for the turn end when nobody sent it to the session', () => {
      const { context } = makeContext({ id: 'session-next', status: 'running', writable: true });
      deferHeldUntilTurnEnd('session-next');

      sendTo(context);

      expect(mockPaste).not.toHaveBeenCalled();
      expect(statuses()).toEqual(['held', 'held']);
    });

    it('goes to a session that opened on an expired conversation\'s recap', () => {
      const { context } = makeContext({ id: 'session-next', status: 'running', writable: true });
      markRecapSession('session-next');

      sendTo(context, 'session-next');

      expect(mockPaste).toHaveBeenCalledTimes(1);
    });

    it('goes to a queued session the task\'s opening resumed once it runs', () => {
      const { context, sessionManager, setLive } = makeContext({ id: 'session-next', status: 'queued', writable: false });
      deferHeldUntilTurnEnd('session-next');
      const unsubscribe = registerHeldMessageFlush(context);

      sendTo(context, 'session-next');
      expect(mockPaste).not.toHaveBeenCalled();

      setLive({ id: 'session-next', status: 'running', writable: true });
      sessionManager.emit('session-changed', 'session-next', sessionChange());
      vi.advanceTimersByTime(1_000);

      expect(mockPaste).toHaveBeenCalledTimes(1);
      unsubscribe();
    });

    it('keeps the person\'s mark while the session reads queued, so the promotion still delivers', () => {
      const { context, sessionManager, setLive } = makeContext({ id: 'session-next', status: 'queued', writable: false });
      deferHeldUntilTurnEnd('session-next');
      const unsubscribe = registerHeldMessageFlush(context);

      sendTo(context, 'session-next');
      sessionManager.emit('session-changed', 'session-next', sessionChange({ status: 'queued' }));
      expect(mockPaste).not.toHaveBeenCalled();

      setLive({ id: 'session-next', status: 'running', writable: true });
      sessionManager.emit('session-changed', 'session-next', sessionChange());
      vi.advanceTimersByTime(1_000);

      expect(mockPaste).toHaveBeenCalledTimes(1);
      expect(mockPaste).toHaveBeenCalledWith(context, expect.objectContaining({ sessionId: 'session-next', message: '1. first\n\n2. second' }));
      unsubscribe();
    });

    it('hands an already-held message over only when told which session it was sent to (handOverHeldMessages)', () => {
      const { context } = makeContext({ id: 'session-next', status: 'running', writable: true });
      deferHeldUntilTurnEnd('session-next');

      handOverHeldMessages(context, { projectId: PROJECT_ID, taskId: TASK_ID });
      expect(mockPaste).not.toHaveBeenCalled();
      expect(statuses()).toEqual(['held']);

      handOverHeldMessages(context, { projectId: PROJECT_ID, taskId: TASK_ID, sentToSession: 'session-next' });
      expect(mockPaste).toHaveBeenCalledTimes(1);
      expect(mockPaste).toHaveBeenCalledWith(context, expect.objectContaining({ sessionId: 'session-next', message: 'first' }));
    });

    it.each([
      ['it exits', 'exit', ['session-next']],
      ['it is removed', 'session-removed', ['session-next']],
      ['it is suspended', 'session-changed', ['session-next', sessionChange({ status: 'suspended' })]],
    ])('is forgotten with the session when %s', (_label, eventName, eventArguments) => {
      const { context, sessionManager, setLive } = makeContext({ id: 'session-next', status: 'queued', writable: false });
      const unsubscribe = registerHeldMessageFlush(context);
      sendTo(context, 'session-next');

      sessionManager.emit(eventName, ...eventArguments);
      // The same id, opened again with nothing sent to it.
      setLive({ id: 'session-next', status: 'running', writable: true });
      deferHeldUntilTurnEnd('session-next');
      flushHeldIfLive(context, PROJECT_ID, TASK_ID);

      expect(mockPaste).not.toHaveBeenCalled();
      expect(statuses()).toEqual(['held', 'held']);
      unsubscribe();
    });
  });

  it.each([
    ['a transient session', { transient: true }],
    ['a session with no task', { taskId: undefined }],
    ['a session with no project', { projectId: undefined }],
  ])('runs no flush when %s reports running', (_label, overrides) => {
    // Live and writable, so a flush that did run would paste the held message.
    const { context, sessionManager } = makeContext({ id: 'session-next', status: 'running', writable: true });
    const unsubscribe = registerHeldMessageFlush(context);

    sessionManager.emit('session-changed', 'session-excluded', sessionChange(overrides));
    vi.advanceTimersByTime(1_000);

    expect(sessionManager.findLiveSessionByTaskId).not.toHaveBeenCalled();
    expect(mockPaste).not.toHaveBeenCalled();

    // Control: an ordinary task session in the same run does flush.
    sessionManager.emit('session-changed', 'session-control', sessionChange());
    vi.advanceTimersByTime(1_000);

    expect(sessionManager.findLiveSessionByTaskId).toHaveBeenCalledTimes(1);
    expect(mockPaste).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('puts a queued session\'s ride back on hold when the session exits', () => {
    const { context, sessionManager } = makeContext({ id: 'session-next', status: 'queued', writable: false });
    const unsubscribe = registerHeldMessageFlush(context);
    const claim = rideOnQueuedSession(context, 'session-next');
    // Still riding: reserved, so nothing else can claim it.
    expect(claimHeldMessages(context, PROJECT_ID, TASK_ID)).toBeNull();

    sessionManager.emit('exit', 'session-next', 1);

    expect(claim.isSettled()).toBe(true);
    expect(statuses()).toEqual(['held']);
    expect(claimHeldMessages(context, PROJECT_ID, TASK_ID)?.text).toBe('first');
    unsubscribe();
  });

  it.each(['suspended', 'exited'])('puts a queued session\'s ride back on hold when it reports %s without ever running', (status) => {
    // Still queued and not writable in the stub, so the release's flush finds
    // nothing to paste to and the rows are observable as claimable again.
    const { context, sessionManager } = makeContext({ id: 'session-next', status: 'queued', writable: false });
    const unsubscribe = registerHeldMessageFlush(context);
    const claim = rideOnQueuedSession(context, 'session-next');
    expect(sessionManager.findLiveSessionByTaskId).not.toHaveBeenCalled();

    sessionManager.emit('session-changed', 'session-next', sessionChange({ status }));

    expect(claim.isSettled()).toBe(true);
    // The release asked the flush to look for a live agent.
    expect(sessionManager.findLiveSessionByTaskId).toHaveBeenCalledWith(TASK_ID);
    expect(statuses()).toEqual(['held']);
    expect(claimHeldMessages(context, PROJECT_ID, TASK_ID)?.text).toBe('first');
    unsubscribe();
  });

  it('keeps a queued session\'s ride when it reports queued again, and commits it once the session runs', () => {
    const { context, sessionManager } = makeContext({ id: 'session-next', status: 'queued', writable: false });
    const unsubscribe = registerHeldMessageFlush(context);
    const claim = rideOnQueuedSession(context, 'session-next');

    sessionManager.emit('session-changed', 'session-next', sessionChange({ status: 'queued' }));

    expect(claim.isSettled()).toBe(false);
    expect(sessionManager.findLiveSessionByTaskId).not.toHaveBeenCalled();
    expect(statuses()).toEqual(['held']);
    expect(claimHeldMessages(context, PROJECT_ID, TASK_ID)).toBeNull();

    sessionManager.emit('session-changed', 'session-next', sessionChange({ status: 'running' }));

    expect(claim.isSettled()).toBe(true);
    expect(statuses()).toEqual(['delivered_from_hold']);
    unsubscribe();
  });

  it('detaches its listeners and puts every waiting ride back on hold without a flush', () => {
    const { context, sessionManager, setLive } = makeContext({ id: 'session-a', status: 'queued', writable: false });
    sessionManager.getSession.mockImplementation((sessionId: string) => ({ id: sessionId, status: 'queued' as const }));
    const unsubscribe = registerHeldMessageFlush(context);
    const firstRide = rideOnQueuedSession(context, 'session-a');
    holdTaskMessage(makeContext().context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'second' });
    const secondRide = rideOnQueuedSession(context, 'session-b');
    for (const eventName of ['session-changed', 'session-removed', 'exit']) {
      expect(sessionManager.listenerCount(eventName)).toBe(1);
    }
    // A live, writable agent: a release that flushed would hand the rows to it.
    setLive({ id: 'session-a', status: 'running', writable: true });

    unsubscribe();

    for (const eventName of ['session-changed', 'session-removed', 'exit']) {
      expect(sessionManager.listenerCount(eventName)).toBe(0);
    }
    expect(firstRide.isSettled()).toBe(true);
    expect(secondRide.isSettled()).toBe(true);
    expect(sessionManager.findLiveSessionByTaskId).not.toHaveBeenCalled();
    expect(mockPaste).not.toHaveBeenCalled();
    expect(statuses()).toEqual(['held', 'held']);
    expect(claimHeldMessages(context, PROJECT_ID, TASK_ID)?.text).toBe('1. first\n\n2. second');
  });

  it('releases the first ride when a second claim rides the same queued session', () => {
    const { context, sessionManager } = makeContext({ id: 'session-next', status: 'queued', writable: false });
    const unsubscribe = registerHeldMessageFlush(context);
    const firstRide = rideOnQueuedSession(context, 'session-next');
    holdTaskMessage(makeContext().context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'second' });
    const secondRide = rideOnQueuedSession(context, 'session-next');

    // The first claim is settled, not dropped: its row is claimable again, and
    // the second claim, still riding, keeps its own row reserved.
    expect(firstRide.isSettled()).toBe(true);
    expect(secondRide.isSettled()).toBe(false);
    expect(sessionManager.findLiveSessionByTaskId).not.toHaveBeenCalled();
    const reclaimed = claimHeldMessages(context, PROJECT_ID, TASK_ID);
    expect(reclaimed?.text).toBe('first');

    // The second claim is the one that waits for the session to run.
    sessionManager.emit('session-changed', 'session-next', sessionChange({ status: 'running' }));
    expect(secondRide.isSettled()).toBe(true);
    expect(statuses()).toEqual(['held', 'delivered_from_hold']);
    unsubscribe();
  });
});

describe('a claim whose database write fails', () => {
  let spies: Array<{ mockRestore(): void }>;

  beforeEach(() => {
    spies = [];
    seedTask();
    seedSession('session-next');
    holdTaskMessage(makeContext().context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'first' });
    spies.push(vi.spyOn(console, 'error').mockImplementation(() => undefined));
  });

  afterEach(() => {
    for (const spy of spies) spy.mockRestore();
  });

  const settlements = [
    [
      'commit',
      () => vi.spyOn(SentSessionMessageRepository.prototype, 'markDeliveredFromHold'),
      (claim: HeldClaim) => claim.commit('session-next'),
    ],
    [
      'fail',
      () => vi.spyOn(SentSessionMessageRepository.prototype, 'markHeldFailed'),
      (claim: HeldClaim) => claim.fail('typed and lost'),
    ],
  ] as const;

  it.each(settlements)('keeps the rows held and reserved when %s throws', (_label, spyOnWrite, settle) => {
    const { context } = makeContext();
    const claim = claimHeldMessages(context, PROJECT_ID, TASK_ID);
    if (!claim) throw new Error('nothing claimed');
    const write = spyOnWrite().mockImplementation(() => { throw new Error('database is locked'); });
    spies.push(write);

    expect(() => settle(claim)).not.toThrow();

    expect(write).toHaveBeenCalledTimes(1);
    expect(statuses()).toEqual(['held']);
    // Reserved: this process does not deliver them a second time.
    expect(claimHeldMessages(context, PROJECT_ID, TASK_ID)).toBeNull();
  });

  it.each(settlements)('unreserves the rows once %s writes', (_label, spyOnWrite, settle) => {
    const { context } = makeContext();
    const claim = claimHeldMessages(context, PROJECT_ID, TASK_ID);
    if (!claim) throw new Error('nothing claimed');
    // The write succeeds and changes nothing, so the row stays held: the only
    // thing left to stop a second claim is the reservation, and it is gone.
    const write = spyOnWrite().mockReturnValue(0);
    spies.push(write);

    settle(claim);

    expect(write).toHaveBeenCalledTimes(1);
    expect(statuses()).toEqual(['held']);
    expect(claimHeldMessages(context, PROJECT_ID, TASK_ID)?.text).toBe('first');
  });
});

describe('holdTaskMessage checks before it writes', () => {
  function hold(admit?: () => string | null, message = 'Lower the cap.') {
    return holdTaskMessage(makeContext().context, { projectId: PROJECT_ID, taskId: TASK_ID, message, admit });
  }

  it('refuses a message longer than a Move to column message may be, and writes no row', () => {
    seedTask();

    const outcome = hold(undefined, 'x'.repeat(MOVE_MESSAGE_MAX_CHARS + 1));

    expect(outcome).toEqual({ status: 'refused', error: expect.stringContaining(String(MOVE_MESSAGE_MAX_CHARS)) });
    expect(statuses()).toEqual([]);
  });

  it('holds a message of exactly the limit', () => {
    seedTask();

    const outcome = hold(undefined, 'x'.repeat(MOVE_MESSAGE_MAX_CHARS));

    expect(outcome.status).toBe('held');
    expect(statuses()).toEqual(['held']);
  });

  it('refuses with the producer\'s own error when admit answers a string, and writes no row', () => {
    seedTask();
    const admit = vi.fn(() => 'Wait 12 seconds before sending another message.');

    const outcome = hold(admit);

    expect(outcome).toEqual({ status: 'refused', error: 'Wait 12 seconds before sending another message.' });
    expect(admit).toHaveBeenCalledTimes(1);
    expect(statuses()).toEqual([]);
  });

  it('holds normally when admit answers null', () => {
    seedTask();
    const admit = vi.fn(() => null);

    const outcome = hold(admit);

    expect(outcome).toEqual({ status: 'held', displayId: 412, rowId: expect.any(String) });
    expect(admit).toHaveBeenCalledTimes(1);
    expect(statuses()).toEqual(['held']);
  });

  it.each([
    ['a task in Done', () => seedTask({ lane: 'Done' }), 'Lower the cap.', 'is in Done'],
    ['an archived task', () => seedTask({ archived: true }), 'Lower the cap.', 'is in Done'],
    ['a task that does not exist', () => undefined, 'Lower the cap.', 'No task found'],
    ['a message over the limit', () => seedTask(), 'x'.repeat(MOVE_MESSAGE_MAX_CHARS + 1), 'characters'],
  ])('never calls admit for a hold refused anyway: %s', (_label, seed, message, expectedError) => {
    seed();
    const admit = vi.fn(() => null);

    const outcome = hold(admit, message);

    expect(outcome).toEqual({ status: 'refused', error: expect.stringContaining(expectedError) });
    expect(admit).not.toHaveBeenCalled();
    expect(statuses()).toEqual([]);
  });

  it('still holds the message when looking for a live agent throws', () => {
    seedTask();
    const { context, sessionManager } = makeContext();
    sessionManager.findLiveSessionByTaskId.mockImplementation(() => { throw new Error('session registry unavailable'); });
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      const outcome = holdTaskMessage(context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'Lower the cap.' });

      expect(outcome).toEqual({ status: 'held', displayId: 412, rowId: expect.any(String) });
      // The throwing lookup was reached, so the guard is what kept the hold intact.
      expect(sessionManager.findLiveSessionByTaskId).toHaveBeenCalledWith(TASK_ID);
      expect(new SentSessionMessageRepository(database).listHeldForTask(TASK_ID)).toEqual([
        expect.objectContaining({ message: 'Lower the cap.', status: 'held' }),
      ]);
      expect(() => flushHeldIfLive(context, PROJECT_ID, TASK_ID)).not.toThrow();
    } finally {
      consoleError.mockRestore();
    }
  });
});

describe('hasHeldDeliveryPending (what the host program update waits on)', () => {
  beforeEach(() => {
    seedTask();
    seedSession('session-next');
    holdTaskMessage(makeContext().context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'first' });
  });

  it('is false when nothing is on its way, even though a message is still held', () => {
    expect(hasHeldDeliveryPending('session-next', TASK_ID)).toBe(false);
    expect(hasHeldDeliveryPending('session-next', null)).toBe(false);
  });

  it('is true for the task while a delivery has claimed its rows, and false once it settles', () => {
    const { context } = makeContext();
    const claim = claimHeldMessages(context, PROJECT_ID, TASK_ID);
    if (!claim) throw new Error('nothing claimed');

    expect(hasHeldDeliveryPending('any-session', TASK_ID)).toBe(true);
    // The claim belongs to the task: another task, or no task, is not held up by it.
    expect(hasHeldDeliveryPending('any-session', 'another-task')).toBe(false);
    expect(hasHeldDeliveryPending('any-session', null)).toBe(false);

    claim.commit('session-next');
    expect(hasHeldDeliveryPending('any-session', TASK_ID)).toBe(false);
  });

  it('is true for a session whose queued start carries a message, with no task given', () => {
    const { context, sessionManager } = makeContext({ id: 'session-next', status: 'queued', writable: false });
    const unsubscribe = registerHeldMessageFlush(context);
    const claim = claimHeldMessages(context, PROJECT_ID, TASK_ID);
    if (!claim) throw new Error('nothing claimed');

    commitWhenSessionRuns(context, claim, 'session-next');
    expect(hasHeldDeliveryPending('session-next', null)).toBe(true);
    expect(hasHeldDeliveryPending('another-session', null)).toBe(false);

    sessionManager.emit('session-changed', 'session-next', { status: 'running', taskId: TASK_ID, projectId: PROJECT_ID });
    expect(hasHeldDeliveryPending('session-next', null)).toBe(false);
    unsubscribe();
  });

  it('is true for a session whose message rides a launch the agent has not shown started, with no task given', () => {
    const stub = makeContext({ id: 'session-next', status: 'running', writable: false });
    stub.setStartPending(true);
    const unsubscribe = registerHeldMessageFlush(stub.context);
    const claim = claimHeldMessages(stub.context, PROJECT_ID, TASK_ID);
    if (!claim) throw new Error('nothing claimed');

    commitWhenSessionRuns(stub.context, claim, 'session-next');
    expect(hasHeldDeliveryPending('session-next', null)).toBe(true);
    expect(hasHeldDeliveryPending('another-session', null)).toBe(false);

    stub.setStartPending(false);
    stub.sessionManager.emit('agent-ran', 'session-next');
    expect(hasHeldDeliveryPending('session-next', null)).toBe(false);
    unsubscribe();
  });

  it('is true for a session holding its task\'s messages until the agent ends a turn, with no task given', () => {
    deferHeldUntilTurnEnd('session-next');
    expect(hasHeldDeliveryPending('session-next', null)).toBe(true);
    expect(hasHeldDeliveryPending('another-session', null)).toBe(false);

    resetHeldMessagesForTests();
    expect(hasHeldDeliveryPending('session-next', null)).toBe(false);
  });
});

describe('isHeldRowClaimed', () => {
  beforeEach(() => {
    seedTask();
    seedSession('session-next');
  });

  function heldRowId(): string {
    return new SentSessionMessageRepository(database).listHeldForTask(TASK_ID)[0].id;
  }

  it('is true while a claim holds the row, and false once it commits', () => {
    holdTaskMessage(makeContext().context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'first' });
    const rowId = heldRowId();
    expect(isHeldRowClaimed(TASK_ID, rowId)).toBe(false);

    const claim = claimHeldMessages(makeContext().context, PROJECT_ID, TASK_ID);
    if (!claim) throw new Error('nothing claimed');
    expect(isHeldRowClaimed(TASK_ID, rowId)).toBe(true);
    expect(isHeldRowClaimed('another-task', rowId)).toBe(false);

    claim.commit('session-next');
    expect(isHeldRowClaimed(TASK_ID, rowId)).toBe(false);
  });

  it('is false again once the claim is released', () => {
    holdTaskMessage(makeContext().context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'first' });
    const rowId = heldRowId();
    const claim = claimHeldMessages(makeContext().context, PROJECT_ID, TASK_ID);
    if (!claim) throw new Error('nothing claimed');
    expect(isHeldRowClaimed(TASK_ID, rowId)).toBe(true);

    claim.release();
    expect(isHeldRowClaimed(TASK_ID, rowId)).toBe(false);
  });
});

describe('onHeldPasteEntered', () => {
  beforeEach(() => {
    seedTask();
    seedSession('session-next');
    holdTaskMessage(makeContext().context, { projectId: PROJECT_ID, taskId: TASK_ID, message: 'first' });
  });

  /** The `onEntered` the paste site handed to the delivery. */
  function capturedOnEntered(): () => void {
    const options = mockPaste.mock.calls[0][1] as { onEntered?: () => void };
    if (!options.onEntered) throw new Error('the paste site passed no onEntered');
    return options.onEntered;
  }

  it('tells a listener the session and the claimed row ids when pasteHeldAfterTurn\'s Enter went in', () => {
    const { context } = makeContext({ id: 'session-next', status: 'running', writable: true });
    const claim = claimHeldMessages(context, PROJECT_ID, TASK_ID);
    if (!claim) throw new Error('nothing claimed');
    const listener = vi.fn();
    const unsubscribe = onHeldPasteEntered(listener);
    try {
      pasteHeldAfterTurn(context, claim, 'session-next');
      expect(listener).not.toHaveBeenCalled();

      capturedOnEntered()();

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith('session-next', claim.ids);
      expect(claim.ids).toHaveLength(1);
    } finally {
      unsubscribe();
    }
  });

  it('tells a listener the live session and the claimed row ids when flushHeldIfLive pastes', () => {
    const { context } = makeContext({ id: 'session-live', status: 'running', writable: true });
    const listener = vi.fn();
    const unsubscribe = onHeldPasteEntered(listener);
    try {
      flushHeldIfLive(context, PROJECT_ID, TASK_ID);
      const rowId = new SentSessionMessageRepository(database).listHeldForTask(TASK_ID)[0].id;
      expect(listener).not.toHaveBeenCalled();

      capturedOnEntered()();

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith('session-live', [rowId]);
    } finally {
      unsubscribe();
    }
  });

  it('keeps calling the later listeners when one throws, and reports the throw', () => {
    const { context } = makeContext({ id: 'session-live', status: 'running', writable: true });
    const throwing = vi.fn(() => { throw new Error('listener failed'); });
    const later = vi.fn();
    const unsubscribeThrowing = onHeldPasteEntered(throwing);
    const unsubscribeLater = onHeldPasteEntered(later);
    try {
      flushHeldIfLive(context, PROJECT_ID, TASK_ID);
      expect(() => capturedOnEntered()()).not.toThrow();

      expect(throwing).toHaveBeenCalledTimes(1);
      expect(later).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribeThrowing();
      unsubscribeLater();
    }
  });

  it('stops delivering to a listener once it unsubscribes', () => {
    const { context } = makeContext({ id: 'session-live', status: 'running', writable: true });
    const stays = vi.fn();
    const leaves = vi.fn();
    const unsubscribeStays = onHeldPasteEntered(stays);
    const unsubscribeLeaves = onHeldPasteEntered(leaves);
    try {
      flushHeldIfLive(context, PROJECT_ID, TASK_ID);
      unsubscribeLeaves();

      capturedOnEntered()();

      expect(leaves).not.toHaveBeenCalled();
      expect(stays).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribeStays();
      unsubscribeLeaves();
    }
  });
});
