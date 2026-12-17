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

function capture(options: { callerSessionId?: string; liveTaskSession?: string | null; designUp?: boolean; enteredAt?: number; engine: StubEngine }): ToolHandler {
  let handler: ToolHandler | undefined;
  const server = { registerTool: (_name: string, _config: unknown, toolHandler: ToolHandler) => { handler = toolHandler; } };
  const resolver = { resolveProject: () => ({ context: { getProjectDb: () => 'db' }, projectId: 'project-1', projectName: 'p', isDefault: true }) };
  const dependencies = {
    coordinator: { pendingFor: () => 0, lastEnteredAt: () => options.enteredAt ?? null },
    sessions: {
      findLiveSessionByTaskId: () => (options.liveTaskSession ? { id: options.liveTaskSession } : undefined),
      getSessionTaskId: () => undefined,
    },
    designAgent: fakeDesignAgent({ up: options.designUp, sessionId: 'design-session' }).gateway,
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
});
