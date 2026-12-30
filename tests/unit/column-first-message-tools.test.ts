/**
 * The column's first message over MCP: `handleCreateColumn` takes and echoes
 * it, `handleUpdateColumn` counts it as a field, and `handleGetColumnDetail`
 * reads it back (a `Send first message:` line on an agent column only).
 * The update path's own cases live in column-commands-description.test.ts.
 */
import { passThroughTransaction } from './helpers/transaction-double';
import { describe, it, expect, vi } from 'vitest';
import { handleCreateColumn, handleUpdateColumn } from '../../src/main/agent/commands/column-commands';
import { handleGetColumnDetail } from '../../src/main/agent/commands/analytics-commands';
import { DEFAULT_FIRST_MESSAGE } from '../../src/shared/automations/first-message';
import type { CommandContext } from '../../src/main/agent/commands/types';

vi.mock('../../src/main/db/repositories/board-repository', () => import('./helpers/one-board-mock'));

interface SwimlaneRowDouble {
  id: string;
  name: string;
  description: string | null;
  role: string | null;
  position: number;
  color: string;
  icon: string | null;
  is_archived: number;
  is_ghost: number;
  permission_mode: string | null;
  auto_spawn: number;
  auto_command: string | null;
  auto_command_mode: string;
  plan_exit_target_id: string | null;
  agent_override: string | null;
  model_override: string | null;
  effort_override: string | null;
  handoff_context: number;
  session_target: string;
  session_spawn_strategy: string;
  first_message_enabled: number;
  first_message: string | null;
  first_message_filter: string | null;
  first_message_condition: string | null;
  created_at: string;
}

function makeRow(overrides: Partial<SwimlaneRowDouble> = {}): SwimlaneRowDouble {
  return {
    id: 'lane-planning',
    name: 'Planning',
    description: null,
    role: null,
    position: 1,
    color: '#3b82f6',
    icon: null,
    is_archived: 0,
    is_ghost: 0,
    permission_mode: null,
    auto_spawn: 1,
    auto_command: null,
    auto_command_mode: 'immediate',
    plan_exit_target_id: null,
    agent_override: null,
    model_override: null,
    effort_override: null,
    handoff_context: 0,
    session_target: 'main',
    session_spawn_strategy: 'create_or_resume',
    first_message_enabled: 1,
    first_message: null,
    first_message_filter: null,
    first_message_condition: null,
    created_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

function createMockDb(rows: SwimlaneRowDouble[]) {
  return {
    transaction: passThroughTransaction,
    prepare: vi.fn((sql: string) => {
      if (sql.includes('MAX(position)')) {
        return { get: vi.fn(() => ({ max: 0 })), all: vi.fn(() => []), run: vi.fn() };
      }
      if (sql.includes('FROM swimlanes') && sql.includes('ORDER BY board.position')) {
        return { all: vi.fn(() => rows.map((row) => ({ ...row, board_id: 'board-home' }))), get: vi.fn(() => undefined), run: vi.fn() };
      }
      if (sql.includes('FROM swimlanes') && sql.includes('WHERE lane.id = ?')) {
        return { get: vi.fn((rowId: string) => rows.find((row) => row.id === rowId)), all: vi.fn(() => rows), run: vi.fn() };
      }
      if (sql.includes('WHERE is_home = 1')) return { get: vi.fn(() => ({ id: 'board-home', name: null, position: 0, is_home: 1, created_at: '2026-01-01T00:00:00.000Z' })) };
      if (sql.startsWith('UPDATE swimlanes')) return { run: vi.fn() };
      if (sql.includes('FROM tasks') && sql.includes('swimlane_id = ?')) {
        return { all: vi.fn(() => []), get: vi.fn(() => undefined) };
      }
      if (sql.includes('COUNT(*)') && sql.includes('archived_at IS NOT NULL')) {
        return { get: vi.fn(() => ({ count: 0 })), all: vi.fn(() => []), run: vi.fn() };
      }
      return { all: vi.fn(() => []), get: vi.fn(() => undefined), run: vi.fn(() => ({ changes: 0 })) };
    }),
  };
}

function createContext(db: ReturnType<typeof createMockDb>): CommandContext {
  return {
    getProjectDb: () => db as never,
    getProjectPath: () => 'C:/Users/dev/project',
    onTaskCreated: vi.fn(),
    onTaskUpdated: vi.fn(),
    onTaskDeleted: vi.fn(),
    onTaskMove: vi.fn().mockResolvedValue(undefined),
    onTasksReordered: vi.fn(),
    onSwimlaneUpdated: vi.fn(),
    onSwimlaneDeleted: vi.fn(),
    onBacklogChanged: vi.fn(),
    onLabelColorsChanged: vi.fn(),
  };
}

const TODO_ROW = makeRow({ id: 'lane-todo', name: 'To Do', role: 'todo', position: 0 });
const DONE_ROW = makeRow({ id: 'lane-done', name: 'Done', role: 'done', position: 9, is_archived: 1 });

describe('handleCreateColumn - the first message', () => {
  const create = (params: Record<string, unknown>) =>
    handleCreateColumn({ name: 'Spec', ...params }, createContext(createMockDb([TODO_ROW, DONE_ROW])));

  it('stores the switch and the message, and echoes both', () => {
    const result = create({ firstMessageEnabled: false, firstMessage: '/opsx-explore {{title}}' });

    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ firstMessageEnabled: false, firstMessage: '/opsx-explore {{title}}' });
  });

  it('starts a column with the switch on and the default message when neither is given', () => {
    const result = create({});

    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ firstMessageEnabled: true, firstMessage: DEFAULT_FIRST_MESSAGE });
  });

  it('stores a message equal to the default as null, and echoes the default', () => {
    const context = createContext(createMockDb([TODO_ROW, DONE_ROW]));

    const result = handleCreateColumn({ name: 'Spec', firstMessage: DEFAULT_FIRST_MESSAGE }, context);

    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ firstMessage: DEFAULT_FIRST_MESSAGE });
    const written = (context.onSwimlaneUpdated as ReturnType<typeof vi.fn>).mock.calls[0][0] as { first_message: string | null };
    expect(written.first_message).toBeNull();
  });

  it('reads null as the default message', () => {
    const result = create({ firstMessage: null });

    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ firstMessage: DEFAULT_FIRST_MESSAGE });
  });

  it('truncates a message to 4000 characters', () => {
    const result = create({ firstMessage: 'm'.repeat(5000) });

    expect(result.success).toBe(true);
    expect((result.data as { firstMessage: string }).firstMessage).toHaveLength(4000);
  });

  it.each([
    [{ firstMessageEnabled: 'no' }, /true or false/],
    [{ firstMessageEnabled: 1 }, /true or false/],
    [{ firstMessage: 42 }, /text, or null/],
    [{ firstMessage: ['x'] }, /text, or null/],
  ])('refuses %j', (params, message) => {
    const result = create(params);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(message);
  });
});

describe('handleUpdateColumn - a first message alone is a change', () => {
  it.each([
    [{ firstMessage: '/opsx-apply {{title}}' }, 'firstMessage'],
    [{ firstMessageEnabled: false }, 'firstMessageEnabled'],
  ])('does not refuse %j as "No fields to update"', (params, field) => {
    const context = createContext(createMockDb([TODO_ROW, makeRow(), DONE_ROW]));

    const result = handleUpdateColumn({ column: 'Planning', ...params }, context);

    expect(result.success).toBe(true);
    expect(result.error).toBeUndefined();
    expect(result.message).toContain(field);
  });

  it('truncates an updated message to 4000 characters', () => {
    const context = createContext(createMockDb([TODO_ROW, makeRow(), DONE_ROW]));

    const result = handleUpdateColumn({ column: 'Planning', firstMessage: 'm'.repeat(5000) }, context);

    expect((result.data as { firstMessage: string }).firstMessage).toHaveLength(4000);
  });
});

// #1303: the built-in row's Condition, Task lines by level name and an Evaluation.
describe('the first message Condition over MCP', () => {
  const create = (params: Record<string, unknown>) => {
    const context = createContext(createMockDb([TODO_ROW, DONE_ROW]));
    const result = handleCreateColumn({ name: 'Spec', ...params }, context);
    const written = (context.onSwimlaneUpdated as ReturnType<typeof vi.fn>).mock.calls[0]?.[0] as
      { first_message_filter: unknown; first_message_condition: unknown } | undefined;
    return { result, written };
  };

  it('stores the Task lines by level index and the Evaluation trimmed, and echoes them by name', () => {
    const { result, written } = create({
      firstMessageFilter: { priorities: ['urgent'], labels: { without: ['bug'] } },
      firstMessageCondition: '  The task is small  ',
    });

    expect(result.success).toBe(true);
    expect(written).toMatchObject({
      first_message_filter: { priorities: { with: [4], without: [] }, labels: { with: [], without: ['bug'] } },
      first_message_condition: 'The task is small',
    });
    expect(result.data).toMatchObject({
      firstMessageFilter: { priorities: ['Urgent'], labels: { without: ['bug'] } },
      firstMessageCondition: 'The task is small',
    });
  });

  it('echoes null for a column with no Condition', () => {
    const { result } = create({});
    expect(result.data).toMatchObject({ firstMessageFilter: null, firstMessageCondition: null });
  });

  it.each([
    [{ firstMessageFilter: { priorities: ['Critical'] } }, /not one of this project's priority levels \(None, Low, Medium, High, Urgent\)/],
    [{ firstMessageFilter: { labels: { maybe: ['bug'] } } }, /"with": \[\.\.\.\], "without": \[\.\.\.\]/],
    [{ firstMessageFilter: 'bug' }, /firstMessageFilter/],
    [{ firstMessageCondition: 42 }, /firstMessageCondition/],
  ])('refuses %j with an error the agent can act on, and saves nothing', (params, message) => {
    const { result, written } = create(params);

    expect(result.success).toBe(false);
    expect(result.error).toMatch(message);
    expect(written).toBeUndefined();
  });

  it.each([['To Do'], ['Done']])('refuses a Condition on %s, which starts no agent', (column) => {
    const context = createContext(createMockDb([TODO_ROW, makeRow(), DONE_ROW]));

    const result = handleUpdateColumn({ column, firstMessageCondition: 'The task is small' }, context);

    expect(result.success).toBe(false);
  });

  it.each([
    [{ firstMessageFilter: { labels: ['bug'] } }, 'firstMessageFilter'],
    [{ firstMessageCondition: null }, 'firstMessageCondition'],
  ])('does not refuse %j as "No fields to update"', (params, field) => {
    const context = createContext(createMockDb([TODO_ROW, makeRow(), DONE_ROW]));

    const result = handleUpdateColumn({ column: 'Planning', ...params }, context);

    expect(result.success).toBe(true);
    expect(result.message).toContain(field);
  });
});

describe('handleGetColumnDetail - the first message', () => {
  const detail = (column: string, rows: SwimlaneRowDouble[]) =>
    handleGetColumnDetail({ column }, createContext(createMockDb(rows)));

  it('prints on and the default for an untouched agent column', () => {
    const result = detail('Planning', [TODO_ROW, makeRow(), DONE_ROW]);

    expect(result.success).toBe(true);
    expect(result.message).toContain(`Send first message: on, default (${DEFAULT_FIRST_MESSAGE})`);
    expect(result.data).toMatchObject({ firstMessageEnabled: true, firstMessage: DEFAULT_FIRST_MESSAGE });
  });

  it('prints off and the reworded text for a column that turned it off with a message set', () => {
    const row = makeRow({ first_message_enabled: 0, first_message: '/opsx-apply {{title}}' });

    const result = detail('Planning', [TODO_ROW, row, DONE_ROW]);

    expect(result.message).toContain('Send first message: off, /opsx-apply {{title}}');
    expect(result.data).toMatchObject({ firstMessageEnabled: false, firstMessage: '/opsx-apply {{title}}' });
  });

  it('prints the row\'s Condition under its line, and returns it by level name (#1303)', () => {
    const row = makeRow({
      first_message_filter: JSON.stringify({ priorities: { with: [], without: [] }, labels: { with: [], without: ['bug', 'feature'] } }),
      first_message_condition: 'The task is small',
    });

    const result = detail('Planning', [TODO_ROW, row, DONE_ROW]);

    expect(result.message).toMatch(/Send first message: on[^\n]*\n {4}Condition: for label without "bug" or "feature"; only if the task is small\.\n/);
    expect(result.data).toMatchObject({ firstMessageFilter: { labels: { without: ['bug', 'feature'] } }, firstMessageCondition: 'The task is small' });
  });

  it.each([['To Do'], ['Done']])('prints no first message line for %s, which starts no agent', (column) => {
    const result = detail(column, [TODO_ROW, makeRow(), DONE_ROW]);

    expect(result.success).toBe(true);
    expect(result.message).not.toContain('Send first message:');
  });
});
