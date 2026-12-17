import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { handleGetActivityIntervals } from '../../src/main/agent/commands/activity-interval-commands';
import type { CommandContext } from '../../src/main/agent/commands/types';

interface FakeIntervalRow {
  id: number;
  session_id: string;
  task_id: string | null;
  disposition: string;
  state: string;
  previous_state: string;
  enter_trigger: string;
  started_ms: number;
  started_at: string;
  ended_ms: number | null;
  ended_at: string | null;
  duration_ms: number | null;
  exit_trigger: string | null;
  recorded_at: string;
}

function row(overrides: Partial<FakeIntervalRow> = {}): FakeIntervalRow {
  return {
    id: 1,
    session_id: 'sess-1',
    task_id: 'task-uuid-1',
    disposition: 'idle',
    state: 'idle',
    previous_state: 'thinking',
    enter_trigger: 'event:idle',
    started_ms: 1000,
    started_at: new Date(1000).toISOString(),
    ended_ms: 5000,
    ended_at: new Date(5000).toISOString(),
    duration_ms: 4000,
    exit_trigger: 'event:prompt',
    recorded_at: '2026-07-22T00:00:00.000Z',
    ...overrides,
  };
}

function createDb(options: {
  intervalsByTask?: Record<string, FakeIntervalRow[]>;
  intervalsBySession?: Record<string, FakeIntervalRow[]>;
  /** A task's Design agent rows, which the store reads with `agent = 'design'` (#1497). */
  designIntervalsByTask?: Record<string, FakeIntervalRow[]>;
  tasks?: Array<{ id: string; display_id: number; title: string }>;
}) {
  const intervalsByTask = options.intervalsByTask ?? {};
  const designIntervalsByTask = options.designIntervalsByTask ?? {};
  const intervalsBySession = options.intervalsBySession ?? {};
  const tasks = options.tasks ?? [];

  return {
    prepare: vi.fn((sql: string) => {
      if (sql.includes('FROM session_activity_intervals') && sql.includes('WHERE task_id = ?')) {
        return {
          all: vi.fn((taskId: string, agent?: string) => (agent === 'design' ? designIntervalsByTask : intervalsByTask)[taskId] ?? []),
        };
      }
      if (sql.includes('FROM session_activity_intervals') && sql.includes('WHERE session_id = ?')) {
        return { all: vi.fn((sessionId: string) => intervalsBySession[sessionId] ?? []) };
      }
      if (sql.includes('FROM tasks') && sql.includes('WHERE t.display_id')) {
        return { get: vi.fn((displayId: number) => tasks.find((task) => task.display_id === displayId)) };
      }
      if (sql.includes('FROM tasks') && sql.includes('WHERE t.id')) {
        return { get: vi.fn((taskId: string) => tasks.find((task) => task.id === taskId)) };
      }
      throw new Error(`unexpected SQL: ${sql}`);
    }),
  };
}

function createContext(db: ReturnType<typeof createDb>): CommandContext {
  return {
    getProjectDb: () => db as never,
    getProjectPath: () => '/tmp/project',
    onTaskCreated: vi.fn(),
    onTaskUpdated: vi.fn(),
    onTaskDeleted: vi.fn(),
    onTaskMove: vi.fn(),
    onTasksReordered: vi.fn(),
    onSwimlaneUpdated: vi.fn(),
    onSwimlaneDeleted: vi.fn(),
    onBacklogChanged: vi.fn(),
    onLabelColorsChanged: vi.fn(),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-07-22T00:01:00.000Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('handleGetActivityIntervals: a task\'s Design agent (#1497)', () => {
  const tasks = [{ id: 'task-uuid-1', display_id: 42, title: 'Draw the board' }];
  const designRows = [
    row({ id: 7, session_id: 'sess-design', disposition: 'active', state: 'thinking', duration_ms: 9000 }),
    row({ id: 8, session_id: 'sess-design', disposition: 'idle', state: 'idle', ended_ms: null, ended_at: null, duration_ms: null, started_ms: 50_000 }),
  ];

  it('reads the Design agent\'s rows with agent "design", open interval included', () => {
    const db = createDb({ tasks, designIntervalsByTask: { 'task-uuid-1': designRows } });
    const result = handleGetActivityIntervals({ taskId: '42', agent: 'design' }, createContext(db)) as { success: boolean; message: string; data: Record<string, unknown> };

    expect(result.success).toBe(true);
    expect(result.message).toContain('the Design agent of task task-uuid-1');
    expect(result.data.agent).toBe('design');
    expect(result.data.totals).toEqual({ activeMs: 9000, idleMs: 0 });
    expect(result.data.openIntervals).toEqual([expect.objectContaining({ sessionId: 'sess-design', disposition: 'idle' })]);
  });

  it('with agent "design" and no taskId, reads the caller\'s own task', () => {
    const db = createDb({ tasks, designIntervalsByTask: { 'task-uuid-1': designRows } });
    const context = { ...createContext(db), callerTaskId: 'task-uuid-1' };
    const result = handleGetActivityIntervals({ agent: 'design' }, context) as { success: boolean; data: { intervals: unknown[] } };

    expect(result.success).toBe(true);
    expect(result.data.intervals).toHaveLength(2);
  });

  it('the task\'s own read leaves Design rows out, and says to pass agent "design" when only they exist', () => {
    const db = createDb({ tasks, designIntervalsByTask: { 'task-uuid-1': designRows } });
    const result = handleGetActivityIntervals({ taskId: '42' }, createContext(db)) as { success: boolean; message: string; data: Record<string, unknown> };

    expect(result.data.intervals).toEqual([]);
    expect(result.message).toContain('pass agent "design"');
    expect(result.data.note).toContain('agent "design"');
  });

  it('with a sessionId and agent "design", reads that session and never falls back to the caller\'s task', () => {
    const db = createDb({
      tasks,
      intervalsBySession: { 'sess-design': [row({ id: 9, session_id: 'sess-design', duration_ms: 1234 })] },
      designIntervalsByTask: { 'task-uuid-1': designRows },
    });
    const context = { ...createContext(db), callerTaskId: 'task-uuid-1' };
    const result = handleGetActivityIntervals({ sessionId: 'sess-design', agent: 'design' }, context) as { success: boolean; message: string; data: Record<string, unknown> };

    expect(result.success).toBe(true);
    expect(result.message).toContain('session sess-design');
    expect(result.data.intervals).toEqual([expect.objectContaining({ id: 9, sessionId: 'sess-design' })]);
    expect(result.data.totals).toEqual({ activeMs: 0, idleMs: 1234 });
    // A session read names no task, so it says nothing of an agent.
    expect(result.data).not.toHaveProperty('agent');
  });

  it('adds no note, and no hint to the message, when the task\'s own agent has rows, whatever its Design agent has', () => {
    const db = createDb({
      tasks,
      intervalsByTask: { 'task-uuid-1': [row({ id: 1, session_id: 'sess-1', duration_ms: 4000 })] },
      designIntervalsByTask: { 'task-uuid-1': designRows },
    });
    const result = handleGetActivityIntervals({ taskId: '42' }, createContext(db)) as { success: boolean; message: string; data: Record<string, unknown> };

    expect(result.data.intervals).toHaveLength(1);
    expect(result.data).not.toHaveProperty('note');
    expect(result.message).not.toContain('agent "design"');
    expect(result.data.agent).toBe('task');
  });
});

describe('handleGetActivityIntervals', () => {
  it('returns an error when neither taskId nor sessionId is given', () => {
    const db = createDb({});
    const result = handleGetActivityIntervals({}, createContext(db));
    expect(result).not.toBeInstanceOf(Promise);
    expect((result as { success: boolean }).success).toBe(false);
    expect((result as { error?: string }).error).toContain('taskId or sessionId');
  });

  it('resolves by sessionId directly, no task lookup', () => {
    const db = createDb({ intervalsBySession: { 'sess-1': [row()] } });
    const result = handleGetActivityIntervals({ sessionId: 'sess-1' }, createContext(db)) as { success: boolean; data: unknown };
    expect(result.success).toBe(true);
    const data = result.data as { intervals: unknown[]; totals: { activeMs: number; idleMs: number }; openIntervals: unknown[] };
    expect(data.intervals).toHaveLength(1);
    expect(data.totals).toEqual({ activeMs: 0, idleMs: 4000 });
    expect(data.openIntervals).toEqual([]);
  });

  it('resolves by numeric display_id and returns intervals across all the task\'s sessions', () => {
    const db = createDb({
      tasks: [{ id: 'task-uuid-1', display_id: 42, title: 'Fix the bug' }],
      intervalsByTask: {
        'task-uuid-1': [
          row({ id: 1, session_id: 'sess-1', disposition: 'active', state: 'thinking', duration_ms: 3000, ended_ms: 4000 }),
          row({ id: 2, session_id: 'sess-2', disposition: 'idle', state: 'idle', duration_ms: 4000, ended_ms: 5000 }),
        ],
      },
    });
    const result = handleGetActivityIntervals({ taskId: '42' }, createContext(db)) as { success: boolean; data: unknown };
    expect(result.success).toBe(true);
    const data = result.data as { intervals: Array<{ sessionId: string }>; totals: { activeMs: number; idleMs: number } };
    expect(data.intervals.map((interval) => interval.sessionId)).toEqual(['sess-1', 'sess-2']);
    expect(data.totals).toEqual({ activeMs: 3000, idleMs: 4000 });
  });

  it('returns an error when the task cannot be resolved', () => {
    const db = createDb({ tasks: [] });
    const result = handleGetActivityIntervals({ taskId: 'nonexistent' }, createContext(db)) as { success: boolean; error?: string };
    expect(result.success).toBe(false);
    expect(result.error).toContain('nonexistent');
  });

  it('separates a still-open interval into openIntervals with a live-computed elapsed time, excluded from totals', () => {
    const db = createDb({
      intervalsBySession: {
        'sess-1': [
          row({ id: 1, disposition: 'idle', duration_ms: 4000, ended_ms: 5000 }),
          row({
            id: 2,
            disposition: 'active',
            state: 'thinking',
            previous_state: 'idle',
            started_ms: 5000,
            started_at: new Date(5000).toISOString(),
            ended_ms: null,
            ended_at: null,
            duration_ms: null,
            exit_trigger: null,
          }),
        ],
      },
    });
    const result = handleGetActivityIntervals({ sessionId: 'sess-1' }, createContext(db)) as { success: boolean; data: unknown };
    const data = result.data as {
      totals: { activeMs: number; idleMs: number };
      openIntervals: Array<{ sessionId: string; disposition: string; startedMs: number; startedAt: string; liveElapsedMs: number }>;
    };
    // Only the closed 'idle' row counts toward totals; the open 'active' row does not.
    expect(data.totals).toEqual({ activeMs: 0, idleMs: 4000 });
    expect(data.openIntervals).toHaveLength(1);
    expect(data.openIntervals[0]).toMatchObject({
      sessionId: 'sess-1',
      disposition: 'active',
      startedMs: 5000,
      startedAt: new Date(5000).toISOString(),
    });
    // System time is frozen at 2026-07-22T00:01:00.000Z = epoch 1784685660000; startedMs 5000 -> elapsed = 1784685660000 - 5000.
    expect(data.openIntervals[0].liveElapsedMs).toBe(new Date('2026-07-22T00:01:00.000Z').getTime() - 5000);
  });
});
