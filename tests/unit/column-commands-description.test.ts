import { passThroughTransaction } from './helpers/transaction-double';
import { describe, it, expect, vi } from 'vitest';
import { handleCreateColumn, handleUpdateColumn } from '../../src/main/agent/commands/column-commands';
import { handleGetColumnDetail } from '../../src/main/agent/commands/analytics-commands';
import { COLUMN_ENUM_FIELDS } from '../../src/main/agent/commands/column-enums';
import type { CommandContext } from '../../src/main/agent/commands/types';

vi.mock('../../src/main/db/repositories/board-repository', () => import('./helpers/one-board-mock'));

// ---------------------------------------------------------------------------
// Mock DB row shape
// Mirrors the private SwimlaneRow interface in swimlane-repository.ts so that
// SwimlaneRepository.mapRow() operates on it without any live SQLite database.
// ---------------------------------------------------------------------------

interface MockSwimlaneRow {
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
  created_at: string;
}

function makeSwimlaneRow(overrides: Partial<MockSwimlaneRow> = {}): MockSwimlaneRow {
  return {
    id: 'swimlane-todo',
    name: 'To Do',
    description: null,
    role: 'todo',
    position: 0,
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
    created_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Mock DB
//
// Pattern-matches on SQL substrings exactly like inspect-commands.test.ts does
// for its mock. The three patterns needed by these handlers are:
//   - listAll(): SELECT ... FROM swimlanes lane ... ORDER BY board.position ASC
//   - getById(): SELECT ... FROM swimlanes lane ... WHERE lane.id = ?
//   - update() : UPDATE swimlanes SET ...
//   - tasks    : SELECT ... FROM tasks ... swimlane_id = ? ...
//   - archive  : SELECT COUNT(*) ... FROM tasks WHERE archived_at IS NOT NULL
// ---------------------------------------------------------------------------

function createMockDb(swimlaneRows: MockSwimlaneRow[] = [], taskRows: unknown[] = [], archivedCount = 0) {
  return {
    // handleCreateColumn wraps the position shift and the insert in one
    // transaction; better-sqlite3's transaction(fn) returns a callable.
    transaction: passThroughTransaction,
    prepare: vi.fn((sql: string) => {
      // SwimlaneRepository.create() with no position asks for the current max.
      if (sql.includes('MAX(position)')) {
        return { get: vi.fn(() => ({ max: 0 })), all: vi.fn(() => []), run: vi.fn() };
      }
      // SwimlaneRepository.listAll() and listForBoard() - also used by listActiveSwimlanes (resolveColumn)
      if (sql.includes('FROM swimlanes') && sql.includes('ORDER BY board.position')) {
        return {
          all: vi.fn(() => swimlaneRows.map((row) => ({ ...row, board_id: 'board-home' }))),
          get: vi.fn(() => undefined),
          run: vi.fn(),
        };
      }
      // SwimlaneRepository.getById() - called inside update() to fetch existing row
      if (sql.includes('FROM swimlanes') && sql.includes('WHERE lane.id = ?')) {
        return {
          get: vi.fn((rowId: string) => swimlaneRows.find((row) => row.id === rowId) ?? undefined),
          all: vi.fn(() => swimlaneRows),
          run: vi.fn(),
        };
      }
      if (sql.includes('WHERE is_home = 1')) {
        return { get: vi.fn(() => ({ id: 'board-home', name: null, position: 0, is_home: 1, created_at: '2026-01-01T00:00:00.000Z' })) };
      }
      // SwimlaneRepository.update() - writes the merged row back
      if (sql.startsWith('UPDATE swimlanes')) {
        return { run: vi.fn() };
      }
      // TaskRepository.list(swimlaneId) - SELECT t.* ... WHERE t.swimlane_id = ? ...
      if (sql.includes('FROM tasks') && sql.includes('swimlane_id = ?')) {
        return {
          all: vi.fn(() => taskRows),
          get: vi.fn(() => undefined),
        };
      }
      // TaskRepository.countArchived() - the done column's Completed line
      if (sql.includes('COUNT(*)') && sql.includes('archived_at IS NOT NULL')) {
        return {
          get: vi.fn(() => ({ count: archivedCount })),
          all: vi.fn(() => []),
          run: vi.fn(),
        };
      }
      // Fallback for any other prepare call, such as the rename's rewrite of
      // automations naming the column. `run` answers as better-sqlite3 does.
      return { all: vi.fn(() => []), get: vi.fn(() => undefined), run: vi.fn(() => ({ changes: 0 })) };
    }),
  };
}

function createMockContext(db: ReturnType<typeof createMockDb>): CommandContext {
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

// ---------------------------------------------------------------------------
// handleUpdateColumn - description behaviors
// ---------------------------------------------------------------------------

describe('handleUpdateColumn - description field', () => {
  it('(a) passes description through to the swimlane update when a string is provided', () => {
    const swimlaneRow = makeSwimlaneRow({ description: null });
    const db = createMockDb([swimlaneRow]);
    const context = createMockContext(db);

    const result = handleUpdateColumn(
      { column: 'To Do', description: 'Documents the purpose of this column' },
      context,
    );

    expect(result.success).toBe(true);
    expect((result.data as Record<string, unknown>).description).toBe(
      'Documents the purpose of this column',
    );
    // 'description' must appear in the success message listing the changed fields
    expect(result.message).toContain('description');
  });

  it('(b) sets description to null when description: null is passed (clear the field)', () => {
    const swimlaneRow = makeSwimlaneRow({ description: 'old purpose text' });
    const db = createMockDb([swimlaneRow]);
    const context = createMockContext(db);

    const result = handleUpdateColumn({ column: 'To Do', description: null }, context);

    expect(result.success).toBe(true);
    expect((result.data as Record<string, unknown>).description).toBeNull();
    // Clearing description still counts as a changed field
    expect(result.message).toContain('description');
  });

  it('(c) truncates a description longer than 1000 characters to exactly 1000 characters', () => {
    const longDescription = 'c'.repeat(1500);
    const swimlaneRow = makeSwimlaneRow({ description: null });
    const db = createMockDb([swimlaneRow]);
    const context = createMockContext(db);

    const result = handleUpdateColumn({ column: 'To Do', description: longDescription }, context);

    expect(result.success).toBe(true);
    const storedDescription = (result.data as Record<string, unknown>).description as string;
    expect(storedDescription).toHaveLength(1000);
  });

  it('(d) omitting description does not add it to changedFields', () => {
    const swimlaneRow = makeSwimlaneRow({ description: 'should not be touched' });
    const db = createMockDb([swimlaneRow]);
    const context = createMockContext(db);

    // Only 'name' is supplied - description is deliberately absent from params
    const result = handleUpdateColumn({ column: 'To Do', name: 'Renamed Column' }, context);

    expect(result.success).toBe(true);
    // The success message enumerates changedFields; 'description' must not appear
    expect(result.message).toContain('name');
    expect(result.message).not.toContain('description');
  });

  it('(d-boundary) passing no updatable fields alongside no description returns the no-fields error', () => {
    const swimlaneRow = makeSwimlaneRow();
    const db = createMockDb([swimlaneRow]);
    const context = createMockContext(db);

    // Only the required 'column' identifier is present; no field will be changed
    const result = handleUpdateColumn({ column: 'To Do' }, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('No fields to update');
  });

  it('calls onSwimlaneUpdated with the updated swimlane carrying the new description', () => {
    const swimlaneRow = makeSwimlaneRow({ description: null });
    const db = createMockDb([swimlaneRow]);
    const context = createMockContext(db);

    handleUpdateColumn({ column: 'To Do', description: 'new description text' }, context);

    const onSwimlaneUpdated = context.onSwimlaneUpdated as ReturnType<typeof vi.fn>;
    expect(onSwimlaneUpdated).toHaveBeenCalledOnce();
    const updatedSwimlane = onSwimlaneUpdated.mock.calls[0][0] as Record<string, unknown>;
    expect(updatedSwimlane.description).toBe('new description text');
  });

  it('hands onSwimlaneUpdated the PRE-edit row as well, so the host can tell what changed', () => {
    // The MCP writer used to notify with the updated row alone, which is why it
    // propagated nothing to live sessions - not the auto_spawn reconcile, and
    // not even the model/effort injection the UI's SWIMLANE_UPDATE has had all
    // along. Without a before-row the host cannot compute a delta at all.
    const swimlaneRow = makeSwimlaneRow({ name: 'Planning', role: null, auto_spawn: 0 });
    const db = createMockDb([swimlaneRow]);
    const context = createMockContext(db);

    handleUpdateColumn({ column: 'Planning', autoSpawn: true }, context);

    const onSwimlaneUpdated = context.onSwimlaneUpdated as ReturnType<typeof vi.fn>;
    expect(onSwimlaneUpdated).toHaveBeenCalledOnce();
    const [updatedSwimlane, previousSwimlane] = onSwimlaneUpdated.mock.calls[0] as Array<Record<string, unknown>>;
    expect(updatedSwimlane.auto_spawn).toBe(true);
    expect(previousSwimlane).toBeTruthy();
    expect(previousSwimlane.auto_spawn).toBe(false);
  });

  it('does not include description in data when the field is not passed', () => {
    // Even though the stored row has a description, a name-only update must NOT
    // alter description. The returned data reflects whatever SwimlaneRepository.update
    // merges; since description was not in updates, it stays as the original value.
    // This pin guards against accidental zeroing of the field in future refactors.
    const swimlaneRow = makeSwimlaneRow({ description: 'preserved description' });
    const db = createMockDb([swimlaneRow]);
    const context = createMockContext(db);

    const result = handleUpdateColumn({ column: 'To Do', name: 'New Name' }, context);

    expect(result.success).toBe(true);
    // description is unchanged - it comes back from the merged swimlane
    expect((result.data as Record<string, unknown>).description).toBe('preserved description');
  });
});

// ---------------------------------------------------------------------------
// Column model overrides are stored exactly as given
// ---------------------------------------------------------------------------

describe('column handlers - model override stored as given', () => {
  // The handlers do not know which agent the column runs, so they never rewrite
  // a model: "Gemini 2.5" must not become `claude-gemini-2-5`. A friendly Claude
  // name ("Opus") is converted by the Claude adapter when it builds `--model`.
  const inputs = ['Opus', 'Opus 5.5', 'Gemini 2.5', 'GPT-5.5', 'claude-opus-5-5'];

  it.each(inputs)('update stores %s unchanged', (input) => {
    const swimlaneRow = makeSwimlaneRow({ name: 'Planning', role: null });
    const context = createMockContext(createMockDb([swimlaneRow]));

    const result = handleUpdateColumn({ column: 'Planning', modelOverride: input }, context);

    expect(result.success).toBe(true);
    expect((result.data as Record<string, unknown>).modelOverride).toBe(input);
  });

  it.each(inputs)('create stores %s unchanged', (input) => {
    const context = createMockContext(createMockDb([makeSwimlaneRow()]));

    const result = handleCreateColumn({ name: 'Planning', modelOverride: input }, context);

    expect(result.success).toBe(true);
    expect((result.data as Record<string, unknown>).modelOverride).toBe(input);
  });
});

// ---------------------------------------------------------------------------
// handleGetColumnDetail - description behaviors
// ---------------------------------------------------------------------------

describe('handleGetColumnDetail - description field', () => {
  it('(e) data.description matches the swimlane stored description', () => {
    const swimlaneRow = makeSwimlaneRow({ description: 'Column for incoming work items' });
    const db = createMockDb([swimlaneRow]);
    const context = createMockContext(db);

    const result = handleGetColumnDetail({ column: 'To Do' }, context);

    expect(result.success).toBe(true);
    expect((result.data as Record<string, unknown>).description).toBe(
      'Column for incoming work items',
    );
  });

  it('(f-present) a "Description:" line appears in the message when description is set', () => {
    const swimlaneRow = makeSwimlaneRow({ description: 'Column for incoming work items' });
    const db = createMockDb([swimlaneRow]);
    const context = createMockContext(db);

    const result = handleGetColumnDetail({ column: 'To Do' }, context);

    expect(result.success).toBe(true);
    expect(result.message).toContain('Description: Column for incoming work items');
  });

  it('(f-absent) the Description line is omitted from the message when description is null', () => {
    const swimlaneRow = makeSwimlaneRow({ description: null });
    const db = createMockDb([swimlaneRow]);
    const context = createMockContext(db);

    const result = handleGetColumnDetail({ column: 'To Do' }, context);

    expect(result.success).toBe(true);
    expect(result.message).not.toContain('Description:');
    // data payload still carries the field, as null
    expect((result.data as Record<string, unknown>).description).toBeNull();
  });

  it('reports the session track even when every value is the default', () => {
    // The read-back half of the isolated-column fix. These three print
    // unconditionally, unlike the overrides around them: an agent that sets
    // isolation and reads back nothing cannot tell a default column from a
    // write that silently did not take.
    const swimlaneRow = makeSwimlaneRow();
    const db = createMockDb([swimlaneRow]);
    const context = createMockContext(db);

    const result = handleGetColumnDetail({ column: 'To Do' }, context);

    expect(result.success).toBe(true);
    expect(result.message).toContain('Session: main (task conversation)');
    expect(result.message).toContain('On enter: create or resume');
    expect(result.message).toContain('Handoff context: no');
    expect(result.data).toMatchObject({
      sessionTarget: 'main',
      sessionSpawnStrategy: 'create_or_resume',
      handoffContext: false,
    });
  });

  it('reports an isolated column as isolated', () => {
    const swimlaneRow = makeSwimlaneRow({
      name: 'Code Review',
      role: null,
      session_target: 'isolated',
      session_spawn_strategy: 'always_spawn_new',
      handoff_context: 1,
    });
    const db = createMockDb([swimlaneRow]);
    const context = createMockContext(db);

    const result = handleGetColumnDetail({ column: 'Code Review' }, context);

    expect(result.success).toBe(true);
    expect(result.message).toContain('Session: isolated (own conversation)');
    expect(result.message).toContain('On enter: always spawn new');
    expect(result.message).toContain('Handoff context: yes');
    expect(result.data).toMatchObject({
      sessionTarget: 'isolated',
      sessionSpawnStrategy: 'always_spawn_new',
      handoffContext: true,
    });
  });

  it('data.description is null when description is null', () => {
    const swimlaneRow = makeSwimlaneRow({ description: null });
    const db = createMockDb([swimlaneRow]);
    const context = createMockContext(db);

    const result = handleGetColumnDetail({ column: 'To Do' }, context);

    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ description: null });
  });

  it('returns an error when the column name does not match any swimlane', () => {
    const swimlaneRow = makeSwimlaneRow({ name: 'To Do' });
    const db = createMockDb([swimlaneRow]);
    const context = createMockContext(db);

    const result = handleGetColumnDetail({ column: 'Nonexistent Column' }, context);

    expect(result.success).toBe(false);
    expect(result.error).toContain('Nonexistent Column');
  });

  it('column name matching is case-insensitive', () => {
    const swimlaneRow = makeSwimlaneRow({ name: 'To Do', description: 'case test' });
    const db = createMockDb([swimlaneRow]);
    const context = createMockContext(db);

    const result = handleGetColumnDetail({ column: 'to do' }, context);

    expect(result.success).toBe(true);
    expect((result.data as Record<string, unknown>).description).toBe('case test');
  });
});

// ---------------------------------------------------------------------------
// handleGetColumnDetail - the Done column
//
// Done is persisted `is_archived = 1` by construction, so a bare !is_archived
// filter drops it. That is what hid it from kangentic_list_columns and sent a
// finished task into Merge (task #642). Both surfaces here carry the same risk:
// the not-found suggestion list, and the `Tasks: 0` that a done column always
// reports because moving a task there archives it off the board.
// ---------------------------------------------------------------------------

describe('the Done column, across the column handlers', () => {
  const TODO_ROW = makeSwimlaneRow({ id: 'lane-todo', name: 'To Do', role: 'todo' });
  const DONE_ROW = makeSwimlaneRow({ id: 'lane-done', name: 'Done', role: 'done', is_archived: 1 });
  const HIDDEN_ROW = makeSwimlaneRow({ id: 'lane-hidden', name: 'Icebox', role: null, is_archived: 1 });

  it('lets handleUpdateColumn edit Done, which the Board Manager already allows', () => {
    // Done resolved as "not found" for update_column, so MCP could not rename or
    // recolor a column a human edits in the Board Manager. Nothing here can
    // damage it: the handler writes neither `role` nor `is_archived`.
    const db = createMockDb([TODO_ROW, DONE_ROW]);
    const context = createMockContext(db);

    const result = handleUpdateColumn({ column: 'Done', color: '#123456' }, context);

    expect(result.success).toBe(true);
    expect(context.onSwimlaneUpdated).toHaveBeenCalled();
  });

  it('names Done in the Available list on a miss, and never a user-archived lane', () => {
    const db = createMockDb([TODO_ROW, DONE_ROW, HIDDEN_ROW]);
    const context = createMockContext(db);

    const result = handleGetColumnDetail({ column: 'Nonexistent Column' }, context);

    expect(result.success).toBe(false);
    const available = (result.error ?? '').split('Available: ')[1];
    expect(available).toBe('To Do, Done');
  });

  it('reports the archive size so Tasks: 0 does not read as an empty column', () => {
    const db = createMockDb([TODO_ROW, DONE_ROW], [], 584);
    const context = createMockContext(db);

    const result = handleGetColumnDetail({ column: 'Done' }, context);

    expect(result.success).toBe(true);
    expect(result.message).toContain('Tasks: 0');
    expect(result.message).toContain('Completed: 584');
    expect((result.data as Record<string, unknown>).completedCount).toBe(584);
  });

  it('omits the Completed line for a column that is not the done role', () => {
    const db = createMockDb([TODO_ROW, DONE_ROW], [], 584);
    const context = createMockContext(db);

    const result = handleGetColumnDetail({ column: 'To Do' }, context);

    expect(result.success).toBe(true);
    expect(result.message).not.toContain('Completed:');
    expect((result.data as Record<string, unknown>).completedCount).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// handleGetColumnDetail - taskOrder
//
// This handler is the "read-before-reorder" call for kangentic_reorder_tasks
// and kangentic_move_task's `position`, so its taskOrder must speak the same
// ordinal vocabulary those tools consume, and the message's rendered lines
// must stay bounded even though data.taskOrder carries the whole column. Every
// other test in this file above passes an empty task list, which is why this
// never got covered.
// ---------------------------------------------------------------------------

describe('handleGetColumnDetail - taskOrder', () => {
  function makeTaskRow(index: number) {
    return {
      id: `task-${index}`,
      display_id: 100 + index,
      title: `Task ${index}`,
      labels: '[]',
    };
  }

  it('reports taskOrder as ordinal slots and renders a "Task order" line per task', () => {
    const swimlaneRow = makeSwimlaneRow();
    const taskRows = [makeTaskRow(0), makeTaskRow(1), makeTaskRow(2)];
    const db = createMockDb([swimlaneRow], taskRows);
    const context = createMockContext(db);

    const result = handleGetColumnDetail({ column: 'To Do' }, context);

    expect(result.success).toBe(true);
    expect((result.data as Record<string, unknown>).taskOrder).toEqual([
      { id: 'task-0', displayId: 100, title: 'Task 0', position: 0 },
      { id: 'task-1', displayId: 101, title: 'Task 1', position: 1 },
      { id: 'task-2', displayId: 102, title: 'Task 2', position: 2 },
    ]);
    expect(result.message).toContain('Task order (top to bottom):');
    expect(result.message).toContain('0. #100 Task 0');
    expect(result.message).toContain('2. #102 Task 2');
  });

  it('omits the "Task order" section entirely for an empty column', () => {
    const swimlaneRow = makeSwimlaneRow();
    const db = createMockDb([swimlaneRow], []);
    const context = createMockContext(db);

    const result = handleGetColumnDetail({ column: 'To Do' }, context);

    expect(result.success).toBe(true);
    expect((result.data as Record<string, unknown>).taskOrder).toEqual([]);
    expect(result.message).not.toContain('Task order');
  });

  it('caps the rendered lines at COLUMN_DETAIL_TASK_LIMIT (50) but keeps the FULL order in data.taskOrder', () => {
    const swimlaneRow = makeSwimlaneRow();
    const taskRows = Array.from({ length: 52 }, (_unused, index) => makeTaskRow(index));
    const db = createMockDb([swimlaneRow], taskRows);
    const context = createMockContext(db);

    const result = handleGetColumnDetail({ column: 'To Do' }, context);

    expect(result.success).toBe(true);
    const taskOrder = (result.data as Record<string, unknown>).taskOrder as unknown[];
    expect(taskOrder).toHaveLength(52);
    expect(result.message).toContain('49. #149 Task 49');
    expect(result.message).not.toContain('50. #150 Task 50');
    expect(result.message).toContain('... and 2 more (use kangentic_list_tasks for the full column)');
  });
});

// ---------------------------------------------------------------------------
// Enum narrowing in the HANDLER, which is rule 3 of
// .claude/rules/mcp-column-field-parity.md. The mobile bridge routes
// update_column straight into commandHandlers and board-tool.ts checks only
// that `params` is an object, so the zod schemas are not in that path and this
// handler is the only narrowing in front of the write.
// ---------------------------------------------------------------------------

describe('handleUpdateColumn - enum narrowing on the unvalidated path', () => {
  // Loops the declared map rather than listing fields, so an enum field added
  // to COLUMN_ENUM_FIELDS and wired into the schema but NOT narrowed in the
  // handler fails here instead of persisting a value mapRow will assert over.
  for (const [paramName, validValues] of Object.entries(COLUMN_ENUM_FIELDS)) {
    it(`rejects an invalid ${paramName} instead of writing it`, () => {
      const db = createMockDb([makeSwimlaneRow()]);
      const context = createMockContext(db);

      const result = handleUpdateColumn(
        { column: 'To Do', [paramName]: 'not-a-real-value' },
        context,
      );

      expect(result.success).toBe(false);
      // The error has to let a calling agent self-correct, so it names both the
      // value it sent and the set it should have chosen from.
      expect(result.error).toContain('not-a-real-value');
      for (const validValue of validValues) {
        expect(result.error).toContain(validValue);
      }
    });

    it(`rejects a non-string ${paramName} rather than coercing it`, () => {
      const db = createMockDb([makeSwimlaneRow()]);
      const context = createMockContext(db);

      // String(['isolated']) is 'isolated', so a coercing check would accept a
      // caller that sent an array instead of the string and write the value as
      // though the shape had been right.
      const result = handleUpdateColumn(
        { column: 'To Do', [paramName]: [validValues[0]] },
        context,
      );

      expect(result.success).toBe(false);
      expect(result.error).toContain(`Invalid ${paramName}`);
    });
  }
});

describe('handleUpdateColumn - agent limit on the unvalidated path', () => {
  // The mobile bridge reaches this handler with no zod in the way, and a limit
  // under one would hold every task in the column forever.
  it.each([0, -1, 1.5, '1', true])('refuses a maxAgents of %s', (value) => {
    const db = createMockDb([makeSwimlaneRow()]);

    const result = handleUpdateColumn({ column: 'To Do', maxAgents: value }, createMockContext(db));

    expect(result.success).toBe(false);
    expect(result.error).toContain('maxAgents');
  });

  it.each([1, null])('accepts a maxAgents of %s', (value) => {
    const db = createMockDb([makeSwimlaneRow()]);

    const result = handleUpdateColumn({ column: 'To Do', maxAgents: value }, createMockContext(db));

    expect(result.success).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// handleGetColumnDetail - auto-command timing
// ---------------------------------------------------------------------------

// The "auto-command timing" trio that used to sit here seeded
// `swimlanes.auto_command` / `auto_command_mode` and asserted an
// "Auto-command timing: ..." line in the detail output. Both the source and the
// line are gone: a column's message is its first enabled `send_message` enter
// automation now, and `handleGetColumnDetail` reads it through
// `AutomationRepository` + `resolveColumnMessage`, printing "Message to agent:"
// followed by the column's On enter / On exit lists. Seeding the retired lane
// fields would assert over a row nothing reads.
//
// Covered where it lives now, in `automation-commands.test.ts`: "reports a
// column's rows with their type, trigger, and settings", "echoes back the
// message it actually wrote, not the retired lane field", and "applies
// autoCommandMode to the row".

// ---------------------------------------------------------------------------
// The session-track pairing, on the mock harness.
//
// column-commands-create-delete.test.ts covers this against a real SQLite DB.
// These cases pin the same update-path behavior on the mock harness.
// ---------------------------------------------------------------------------

describe('handleUpdateColumn - session track pairing', () => {
  it('sends a column moving to an isolated track to a fresh session per entry', () => {
    const swimlaneRow = makeSwimlaneRow({
      session_target: 'main',
      session_spawn_strategy: 'create_or_resume',
    });
    const db = createMockDb([swimlaneRow]);
    const context = createMockContext(db);

    const result = handleUpdateColumn({ column: 'To Do', sessionTarget: 'isolated' }, context);

    expect(result.success).toBe(true);
    // The write has to be explicit: the repository update is read-modify-write
    // off the existing row, so leaving the strategy out re-persists the old one
    // and the isolated column resumes its own previous pass.
    expect((result.data as Record<string, unknown>).sessionSpawnStrategy).toBe('always_spawn_new');
    expect(result.message).toContain('sessionSpawnStrategy');
  });

  it('returns a column moving back to the main track to resuming', () => {
    const swimlaneRow = makeSwimlaneRow({
      session_target: 'isolated',
      session_spawn_strategy: 'always_spawn_new',
    });
    const db = createMockDb([swimlaneRow]);
    const context = createMockContext(db);

    const result = handleUpdateColumn({ column: 'To Do', sessionTarget: 'main' }, context);

    expect(result.success).toBe(true);
    expect((result.data as Record<string, unknown>).sessionSpawnStrategy).toBe('create_or_resume');
  });

  it('does not clobber a deliberate pairing when the target is merely restated', () => {
    // An MCP caller can pass sessionTarget for a column that already has it,
    // which the Column Manager's select never does. A persistent isolated track
    // is one deliberate setting, not a value to be helpfully corrected.
    const swimlaneRow = makeSwimlaneRow({
      session_target: 'isolated',
      session_spawn_strategy: 'create_or_resume',
    });
    const db = createMockDb([swimlaneRow]);
    const context = createMockContext(db);

    const result = handleUpdateColumn({ column: 'To Do', sessionTarget: 'isolated' }, context);

    expect(result.success).toBe(true);
    expect((result.data as Record<string, unknown>).sessionSpawnStrategy).toBe('create_or_resume');
    expect(result.message).not.toContain('sessionSpawnStrategy');
  });

  it('lets an explicit strategy win over the pairing default', () => {
    const swimlaneRow = makeSwimlaneRow({
      session_target: 'main',
      session_spawn_strategy: 'create_or_resume',
    });
    const db = createMockDb([swimlaneRow]);
    const context = createMockContext(db);

    const result = handleUpdateColumn(
      { column: 'To Do', sessionTarget: 'isolated', sessionSpawnStrategy: 'create_or_resume' },
      context,
    );

    expect(result.success).toBe(true);
    expect((result.data as Record<string, unknown>).sessionTarget).toBe('isolated');
    expect((result.data as Record<string, unknown>).sessionSpawnStrategy).toBe('create_or_resume');
  });
});

// The column's built-in first message over MCP (#965). Checked in the handler,
// because the mobile bridge reaches it with no zod schema in front.
describe('handleUpdateColumn - the first message', () => {
  const agentColumn = () => makeSwimlaneRow({ id: 'swimlane-planning', name: 'Planning', role: null, position: 1 });

  it('sets the message and the switch, and echoes both', () => {
    const db = createMockDb([makeSwimlaneRow(), agentColumn()]);
    const result = handleUpdateColumn({ column: 'Planning', firstMessage: '/opsx-explore {{title}}', firstMessageEnabled: false }, createMockContext(db));
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ firstMessage: '/opsx-explore {{title}}', firstMessageEnabled: false });
  });

  it('reads null as the default message', () => {
    const db = createMockDb([makeSwimlaneRow(), agentColumn()]);
    const result = handleUpdateColumn({ column: 'Planning', firstMessage: null }, createMockContext(db));
    expect(result.success).toBe(true);
    expect(result.data).toMatchObject({ firstMessage: '{{task_xml}}{{workflow_xml}}{{attachments}}' });
  });

  it.each([
    [{ firstMessageEnabled: 'no' }, /true or false/],
    [{ firstMessage: 42 }, /text, or null/],
  ])('refuses %j', (params, message) => {
    const db = createMockDb([makeSwimlaneRow(), agentColumn()]);
    const result = handleUpdateColumn({ column: 'Planning', ...params }, createMockContext(db));
    expect(result.success).toBe(false);
    expect(result.error).toMatch(message);
  });

  // #1303: the Evaluation shares a row's cap. Over it is refused, never cut:
  // a cut sentence asks the Automation agent a different question.
  it('accepts a firstMessageCondition of 2000 characters and refuses one of 2001', () => {
    const accepted = handleUpdateColumn(
      { column: 'Planning', firstMessageCondition: 'a'.repeat(2000) },
      createMockContext(createMockDb([makeSwimlaneRow(), agentColumn()])),
    );
    expect(accepted.success).toBe(true);
    expect((accepted.data as Record<string, unknown>).firstMessageCondition).toBe('a'.repeat(2000));

    const refused = handleUpdateColumn(
      { column: 'Planning', firstMessageCondition: 'a'.repeat(2001) },
      createMockContext(createMockDb([makeSwimlaneRow(), agentColumn()])),
    );
    expect(refused.success).toBe(false);
    expect(refused.error).toContain('2000');
  });

  it('refuses a firstMessageFilter with an unknown key rather than saving no filter', () => {
    const result = handleUpdateColumn(
      { column: 'Planning', firstMessageFilter: { label: ['bug'] } },
      createMockContext(createMockDb([makeSwimlaneRow(), agentColumn()])),
    );
    expect(result.success).toBe(false);
    expect(result.error).toContain('Nothing was saved');
  });

  // Red trigger: drop the role check and To Do stores a first message nothing reads.
  it('refuses both on To Do, which starts no agent', () => {
    const db = createMockDb([makeSwimlaneRow()]);
    const result = handleUpdateColumn({ column: 'To Do', firstMessageEnabled: false }, createMockContext(db));
    expect(result.success).toBe(false);
    expect(result.error).toMatch(/no first message/);
  });
});
