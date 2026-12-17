/**
 * The `kangentic_wait_for_turn` registration (#1497): which agent it waits on,
 * the refusal of a wait on the caller's own turn, and the default reference
 * time read from the caller's newest message to that agent. The wait itself is
 * `turn-wait.test.ts`.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import type { ActivityState } from '../../src/shared/types';
import { fakeDesignAgent } from './helpers/design-agent-gateway';

const TASK = { id: 'task-uuid-7', display_id: 7, title: 'Draw the board', session_id: null };

vi.mock('../../src/main/db/repositories/task-repository', () => ({
  TaskRepository: class {
    getById(taskId: string) { return taskId === TASK.id ? TASK : undefined; }
    getByDisplayId(displayId: number) { return displayId === TASK.display_id ? TASK : undefined; }
  },
}));

/** What `newestLandedAt` was asked, and what it answers. */
const landedQueries: Array<{ target: unknown; callerSessionId: string | null }> = [];
let landedAt: number | null = null;

vi.mock('../../src/main/db/repositories/sent-session-message-repository', () => ({
  SentSessionMessageRepository: class {
    newestLandedAt(target: unknown, callerSessionId: string | null) {
      landedQueries.push({ target, callerSessionId });
      return landedAt;
    }
  },
}));

/** The `since` each wait was started with, read through a spy on the real wait. */
const waitSinceValues: number[] = [];

vi.mock('../../src/main/agent/mcp-http/turn-wait', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/agent/mcp-http/turn-wait')>();
  return {
    ...actual,
    waitForTurnEnd: ((...args: Parameters<typeof actual.waitForTurnEnd>) => {
      waitSinceValues.push(args[2].since);
      return actual.waitForTurnEnd(...args);
    }) as typeof actual.waitForTurnEnd,
  };
});

const { registerTurnWaitTools } = await import('../../src/main/agent/mcp-http/turn-wait-tools');
type Dependencies = Parameters<typeof registerTurnWaitTools>[2];
type ToolHandler = (args: Record<string, unknown>, extra: { signal?: AbortSignal }) => Promise<{ content: Array<{ text: string }>; isError?: boolean }>;

class StubEngine extends EventEmitter {
  states: Record<string, ActivityState> = {};
  transitions: Record<string, Array<{ ts: number; from: ActivityState; to: ActivityState }>> = {};
  getActivityCache() { return { ...this.states }; }
  getActivityStatsSnapshot(sessionId: string) { return { recentTransitions: this.transitions[sessionId] ?? [] }; }
}

const START = Date.parse('2026-12-17T12:00:00.000Z');

function capture(options: {
  callerSessionId?: string;
  /** The board task the caller's session runs on. */
  callerTaskId?: string;
  liveTaskSession?: string | null;
  designUp?: boolean;
  /** The project has no Design agent gateway at all. */
  noDesignAgent?: boolean;
  designSessionId?: string;
  enteredAt?: number;
  /** The coordinator's pending count, by session. */
  pending?: Record<string, number>;
  /** A gateway a test drives itself, in place of the fake one. */
  designGateway?: Dependencies['designAgent'];
  engine: StubEngine;
}): ToolHandler {
  let handler: ToolHandler | undefined;
  const server = { registerTool: (_name: string, _config: unknown, toolHandler: ToolHandler) => { handler = toolHandler; } };
  const resolver = { resolveProject: () => ({ context: { getProjectDb: () => 'db' }, projectId: 'project-1', projectName: 'p', isDefault: true }) };
  const dependencies = {
    coordinator: {
      pendingFor: (sessionId: string) => options.pending?.[sessionId] ?? 0,
      lastEnteredAt: () => options.enteredAt ?? null,
    },
    sessions: {
      findLiveSessionByTaskId: () => (options.liveTaskSession ? { id: options.liveTaskSession } : undefined),
      getSessionTaskId: (sessionId: string) => (sessionId === options.callerSessionId ? options.callerTaskId : undefined),
    },
    designAgent: options.noDesignAgent
      ? undefined
      : options.designGateway ?? fakeDesignAgent({ up: options.designUp, sessionId: options.designSessionId ?? 'design-session' }).gateway,
    callerSessionId: options.callerSessionId,
    engine: options.engine,
  } as unknown as Dependencies;
  registerTurnWaitTools(server as unknown as Parameters<typeof registerTurnWaitTools>[0], resolver as unknown as Parameters<typeof registerTurnWaitTools>[1], dependencies);
  if (!handler) throw new Error('registerTurnWaitTools registered nothing');
  return handler;
}

describe('kangentic_wait_for_turn', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
    landedQueries.length = 0;
    landedAt = null;
    waitSinceValues.length = 0;
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('refuses a wait on the caller\'s own session, whose turn cannot end while it waits', async () => {
    const engine = new StubEngine();
    const handler = capture({ callerSessionId: 'task-session', liveTaskSession: 'task-session', engine });

    const result = await handler({ taskId: '7' }, {});

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('your own turn');
  });

  it('waits on the Design agent from the caller\'s newest landed message, catching a turn that ended before the call', async () => {
    const engine = new StubEngine();
    engine.states['design-session'] = 'idle';
    engine.transitions['design-session'] = [
      { ts: START - 20_000, from: 'idle', to: 'thinking' },
      { ts: START - 4_000, from: 'thinking', to: 'idle' },
    ];
    landedAt = START - 21_000;
    const handler = capture({ callerSessionId: 'command-terminal', designUp: true, engine });

    const result = await handler({ taskId: '7', agent: 'design' }, {});

    expect(landedQueries).toEqual([{ target: { agent: 'design', taskId: TASK.id }, callerSessionId: 'command-terminal' }]);
    const text = result.content[0].text;
    expect(text.split('\n')[0]).toBe(`Task #7's Design agent finished its turn at ${new Date(START - 4_000).toISOString()} and is idle.`);
    expect(JSON.parse(text.slice(text.indexOf('{')))).toMatchObject({ outcome: 'idle', sessionId: 'design-session', turnStarted: true });
  });

  // Measured in a preview: the row is written once the paste proves it submitted,
  // after the turn it started was under way. A short turn can end before it too.
  it('times a running agent\'s turn from the message\'s Enter, not from its later row, so a short turn still counts', async () => {
    const engine = new StubEngine();
    engine.states['design-session'] = 'idle';
    engine.transitions['design-session'] = [
      { ts: START - 20_000, from: 'idle', to: 'thinking' },
      { ts: START - 16_000, from: 'thinking', to: 'idle' },
    ];
    landedAt = START - 15_000;
    const handler = capture({ callerSessionId: 'command-terminal', designUp: true, enteredAt: START - 20_500, engine });

    const result = await handler({ taskId: '7', agent: 'design', timeoutMs: 2_000 }, {});

    const text = result.content[0].text;
    expect(JSON.parse(text.slice(text.indexOf('{')))).toMatchObject({
      outcome: 'idle',
      turnEndedAt: new Date(START - 16_000).toISOString(),
      turnStarted: true,
    });
  });

  it('a task with no agent running and none coming answers not_running', async () => {
    const handler = capture({ liveTaskSession: null, engine: new StubEngine() });

    const result = await handler({ taskId: '7' }, {});

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain('"outcome": "not_running"');
  });

  it('agent "design" with no taskId waits on the caller\'s own task\'s Design agent', async () => {
    const engine = new StubEngine();
    engine.states['design-session'] = 'idle';
    engine.transitions['design-session'] = [
      { ts: START - 5_000, from: 'idle', to: 'thinking' },
      { ts: START - 2_000, from: 'thinking', to: 'idle' },
    ];
    landedAt = START - 6_000;
    const handler = capture({ callerSessionId: 'command-session', callerTaskId: TASK.id, designUp: true, engine });

    const result = await handler({ agent: 'design' }, {});

    expect(result.isError).toBeUndefined();
    expect(result.content[0].text).toContain(`Task #7's Design agent finished its turn`);
  });

  it('names the task to wait on when neither taskId nor a caller task is available', async () => {
    const taskResult = await capture({ engine: new StubEngine() })({}, {});
    const designResult = await capture({ engine: new StubEngine() })({ agent: 'design' }, {});

    expect(taskResult.isError).toBe(true);
    expect(taskResult.content[0].text).toBe('Name the task whose agent to wait on with taskId.');
    expect(designResult.isError).toBe(true);
    expect(designResult.content[0].text).toBe('Name the task whose Design agent to wait on with taskId.');
  });

  it('an unknown task is an error naming the reference', async () => {
    const result = await capture({ engine: new StubEngine() })({ taskId: '999' }, {});

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('No task found for "999"');
  });

  it('a Design wait with no Design agent gateway says it cannot be read here', async () => {
    const result = await capture({ noDesignAgent: true, engine: new StubEngine() })({ taskId: '7', agent: 'design' }, {});

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toBe('Task #7\'s Design agent cannot be read here.');
  });

  it('refuses a wait on the caller\'s own Design session', async () => {
    const engine = new StubEngine();
    const handler = capture({ callerSessionId: 'design-session', designUp: true, engine });

    const result = await handler({ taskId: '7', agent: 'design' }, {});

    expect(result.isError).toBe(true);
    expect(result.content[0].text).toContain('your own turn');
  });

  it('a live task agent\'s default reference is its newest landed message, queried by session and caller', async () => {
    const engine = new StubEngine();
    engine.states['task-session'] = 'idle';
    landedAt = START - 3_000;
    const handler = capture({ callerSessionId: 'command-terminal', liveTaskSession: 'task-session', engine });

    const pending = handler({ taskId: '7', timeoutMs: 1_000 }, {});
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;

    expect(landedQueries).toEqual([{ target: { agent: 'task', sessionId: 'task-session' }, callerSessionId: 'command-terminal' }]);
    expect(waitSinceValues).toEqual([START - 3_000]);
  });

  it('with no landed row a live task agent is waited on from the call\'s start, so an earlier turn end does not count', async () => {
    const engine = new StubEngine();
    engine.states['task-session'] = 'idle';
    engine.transitions['task-session'] = [
      { ts: START - 9_000, from: 'idle', to: 'thinking' },
      { ts: START - 4_000, from: 'thinking', to: 'idle' },
    ];
    const handler = capture({ callerSessionId: 'command-terminal', liveTaskSession: 'task-session', engine });

    const pending = handler({ taskId: '7', timeoutMs: 1_000 }, {});
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await pending;

    expect(waitSinceValues).toEqual([START]);
    expect(result.content[0].text).toContain('"outcome": "timeout"');
    expect(result.content[0].text).toContain('has not finished a turn yet');
  });

  it('waits for a Design agent that is still starting, asked by the resolved project and task, not reporting it not_running', async () => {
    const engine = new StubEngine();
    const start = { sessionId: null as string | null, arriving: true };
    const liveSession = vi.fn(() => start.sessionId);
    const arriving = vi.fn(() => start.arriving);
    const designGateway = { ...fakeDesignAgent().gateway, liveSession, arriving };
    const handler = capture({ callerSessionId: 'command-terminal', designGateway, engine });

    const pending = handler({ taskId: '7', agent: 'design' }, {});
    await vi.advanceTimersByTimeAsync(2_000);
    // Up: it takes its first turn and ends it.
    start.sessionId = 'design-session';
    start.arriving = false;
    engine.states['design-session'] = 'idle';
    engine.transitions['design-session'] = [
      { ts: START + 500, from: 'idle', to: 'thinking' },
      { ts: START + 1_500, from: 'thinking', to: 'idle' },
    ];
    await vi.advanceTimersByTimeAsync(1_000);
    const result = await pending;

    expect(result.content[0].text).toContain('"outcome": "idle"');
    expect(liveSession).toHaveBeenCalledWith(TASK.id);
    expect(arriving).toHaveBeenCalledWith('project-1', TASK.id);
  });

  it('keeps waiting while the coordinator still holds a message for the session, though a turn has ended', async () => {
    const engine = new StubEngine();
    engine.states['task-session'] = 'idle';
    engine.transitions['task-session'] = [
      { ts: START - 9_000, from: 'idle', to: 'thinking' },
      { ts: START - 4_000, from: 'thinking', to: 'idle' },
    ];
    landedAt = START - 10_000;
    const handler = capture({ callerSessionId: 'command-terminal', liveTaskSession: 'task-session', pending: { 'task-session': 1 }, engine });

    const pending = handler({ taskId: '7', timeoutMs: 1_000 }, {});
    await vi.advanceTimersByTimeAsync(1_000);
    const text = (await pending).content[0].text;

    expect(JSON.parse(text.slice(text.indexOf('{')))).toMatchObject({ outcome: 'timeout', pendingSends: 1 });
  });

  it('takes an explicit since as given, and still counts no turn that ended before the last message\'s Enter', async () => {
    const engine = new StubEngine();
    engine.states['task-session'] = 'idle';
    engine.transitions['task-session'] = [
      { ts: START - 40_000, from: 'idle', to: 'thinking' },
      { ts: START - 30_000, from: 'thinking', to: 'idle' },
    ];
    landedAt = START - 5_000;
    const handler = capture({ callerSessionId: 'command-terminal', liveTaskSession: 'task-session', enteredAt: START - 20_000, engine });

    const pending = handler({ taskId: '7', since: START - 60_000, timeoutMs: 1_000 }, {});
    await vi.advanceTimersByTimeAsync(1_000);
    const text = (await pending).content[0].text;

    expect(waitSinceValues).toEqual([START - 60_000]);
    expect(landedQueries).toEqual([]);
    expect(JSON.parse(text.slice(text.indexOf('{')))).toMatchObject({ outcome: 'timeout', turnEndedAt: null });
  });

  it('when a later message entered after the row landed, the wait counts from the row (the earlier of the two)', async () => {
    const engine = new StubEngine();
    engine.states['task-session'] = 'idle';
    landedAt = START - 10_000;
    const handler = capture({ callerSessionId: 'command-terminal', liveTaskSession: 'task-session', enteredAt: START - 1_000, engine });

    const pending = handler({ taskId: '7', timeoutMs: 1_000 }, {});
    await vi.advanceTimersByTimeAsync(1_000);
    await pending;

    expect(waitSinceValues).toEqual([START - 10_000]);
  });
});
