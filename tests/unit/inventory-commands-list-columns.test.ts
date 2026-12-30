/**
 * `handleListColumns` reports the board a human sees, which includes the Done
 * column.
 *
 * Done is persisted `is_archived = 1` by construction (the board renders it as
 * the collapsed DoneSwimlane, not a normal column). `handleListColumns` used to
 * list only non-archived lanes, so Done never appeared - and an agent asking
 * "where does finished work go" picked the last column it could see, which on
 * the default board is Merge, an auto_spawn column running
 * `/merge-pull-request`. That misroute happened for real on task #642.
 *
 * The carve-out is the `done` ROLE, not "any archived lane": a lane a user
 * archived deliberately must stay hidden. The first test below is the one that
 * makes this file non-vacuous - without it, deleting the archived filter
 * outright still passes.
 *
 * Mocking the repositories mirrors inventory-commands-list-tasks.test.ts: the
 * handler runs with no database involved.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockTaskRepoList, mockTaskRepoCountArchived, mockSwimlaneRepoList, mockTurnEndRows } = vi.hoisted(() => ({
  mockTaskRepoList: vi.fn(),
  mockTaskRepoCountArchived: vi.fn(),
  mockSwimlaneRepoList: vi.fn(),
  mockTurnEndRows: vi.fn(),
}));

vi.mock('../../src/main/db/repositories/board-repository', () => import('./helpers/one-board-mock'));
vi.mock('../../src/main/db/repositories/automation-repository', () => ({
  AutomationRepository: class {
    getForTrigger = mockTurnEndRows;
  },
}));

vi.mock('../../src/main/db/repositories/task-repository', () => ({
  TaskRepository: class {
    list = mockTaskRepoList;
    countArchived = mockTaskRepoCountArchived;
  },
}));

vi.mock('../../src/main/db/repositories/swimlane-repository', () => ({
  SwimlaneRepository: class {
    listHome = () => this.listAll();
    listAll = mockSwimlaneRepoList;
  },
}));

import { handleListColumns, handleListTasks } from '../../src/main/agent/commands/inventory-commands';
import type { CommandContext } from '../../src/main/agent/commands/types';

const TODO_LANE = { id: 'lane-todo', name: 'To Do', role: 'todo', is_archived: false };
const MERGE_LANE = { id: 'lane-merge', name: 'Merge', role: null, is_archived: false };
/** Persisted archived by construction. This is the lane the bug hid. */
const DONE_LANE = { id: 'lane-done', name: 'Done', role: 'done', is_archived: true };
/** Archived by a USER, to hide it. Must never surface. */
const HIDDEN_LANE = { id: 'lane-hidden', name: 'Icebox', role: null, is_archived: true };
/** Runs its own conversation, so a reviewer is not the agent that wrote the code. */
const REVIEW_LANE = {
  id: 'lane-review', name: 'Code Review', role: null, is_archived: false, session_target: 'isolated',
};

interface ListedColumn {
  name: string;
  role: string | null;
  taskCount: number;
  completedCount?: number;
  sessionTarget?: 'isolated';
}

function makeContext(): CommandContext {
  return { getProjectDb: vi.fn(() => ({}) as never) } as unknown as CommandContext;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockTaskRepoList.mockReturnValue([]);
  mockTaskRepoCountArchived.mockReturnValue(0);
  mockTurnEndRows.mockReturnValue([]);
});

describe('handleListColumns archived-lane handling', () => {
  it('excludes a lane a user archived, while including the done-role lane', () => {
    mockSwimlaneRepoList.mockReturnValue([TODO_LANE, MERGE_LANE, DONE_LANE, HIDDEN_LANE]);

    const response = handleListColumns({}, makeContext());

    expect(response.success).toBe(true);
    const names = (response.data as ListedColumn[]).map((column) => column.name);
    // Both halves matter. Dropping the filter entirely would leak "Icebox";
    // keeping the old filter would drop "Done".
    expect(names).toEqual(['To Do', 'Merge', 'Done']);
  });

  it('tags the done column with its role, so an agent can find it without guessing', () => {
    mockSwimlaneRepoList.mockReturnValue([TODO_LANE, MERGE_LANE, DONE_LANE]);

    const response = handleListColumns({}, makeContext());

    const done = (response.data as ListedColumn[]).find((column) => column.name === 'Done');
    expect(done?.role).toBe('done');
  });

  it('lists every column when the board has no done lane at all', () => {
    mockSwimlaneRepoList.mockReturnValue([TODO_LANE, MERGE_LANE]);

    const response = handleListColumns({}, makeContext());

    expect((response.data as ListedColumn[]).map((column) => column.name)).toEqual(['To Do', 'Merge']);
    // No done lane means nothing to count, so the archive query is never run.
    expect(mockTaskRepoCountArchived).not.toHaveBeenCalled();
  });
});

describe('handleListColumns counts', () => {
  it('keeps taskCount as live cards and carries the archive in completedCount', () => {
    mockSwimlaneRepoList.mockReturnValue([TODO_LANE, DONE_LANE]);
    mockTaskRepoList.mockImplementation((swimlaneId: string) =>
      swimlaneId === TODO_LANE.id ? [{ id: 'a' }, { id: 'b' }] : []);
    mockTaskRepoCountArchived.mockReturnValue(584);

    const response = handleListColumns({}, makeContext());

    expect(response.data).toEqual([
      { name: 'To Do', role: 'todo', taskCount: 2 },
      { name: 'Done', role: 'done', taskCount: 0, completedCount: 584 },
    ]);
  });

  it('does not put completedCount on a non-done column', () => {
    mockSwimlaneRepoList.mockReturnValue([TODO_LANE, MERGE_LANE, DONE_LANE]);
    mockTaskRepoCountArchived.mockReturnValue(7);

    const response = handleListColumns({}, makeContext());

    const withCount = (response.data as ListedColumn[]).filter(
      (column) => column.completedCount !== undefined,
    );
    expect(withCount.map((column) => column.name)).toEqual(['Done']);
  });

  it('counts the archive once, not once per column', () => {
    mockSwimlaneRepoList.mockReturnValue([TODO_LANE, MERGE_LANE, DONE_LANE]);

    handleListColumns({}, makeContext());

    expect(mockTaskRepoCountArchived).toHaveBeenCalledTimes(1);
  });
});

/**
 * The sibling read tool has to agree. Shipping the fix in `list_columns` alone
 * would advertise "Done (done)" and then answer `Column "Done" not found` for
 * the very name it just printed.
 */
describe('handleListTasks resolves the done column', () => {
  it('returns an empty list rather than a not-found error for Done', () => {
    mockSwimlaneRepoList.mockReturnValue([TODO_LANE, MERGE_LANE, DONE_LANE]);

    const response = handleListTasks({ column: 'Done' }, makeContext());

    expect(response.success).toBe(true);
    expect(response.data).toEqual([]);
  });

  it('returns only live tasks when no column is named, even though Done is now walked', () => {
    // The unfiltered branch iterates every lane this tool resolves, so adding
    // Done widened it from six lanes to seven. It contributes nothing only
    // because TaskRepository.list() filters archived rows; if that ever stops
    // being true, a plain listing would start carrying the whole archive.
    mockSwimlaneRepoList.mockReturnValue([TODO_LANE, MERGE_LANE, DONE_LANE]);
    mockTaskRepoList.mockImplementation((swimlaneId: string) =>
      swimlaneId === TODO_LANE.id
        ? [{ id: 'uuid-a', display_id: 1, title: 'Live', description: '', swimlane_id: TODO_LANE.id, position: 0, labels: [] }]
        : []);

    const response = handleListTasks({ column: null }, makeContext());

    expect(response.success).toBe(true);
    expect(response.data).toEqual([
      { id: 'uuid-a', displayId: 1, title: 'Live', description: '', column: 'To Do', position: 0, labels: [] },
    ]);
  });

  it('still rejects a lane a user archived', () => {
    mockSwimlaneRepoList.mockReturnValue([TODO_LANE, DONE_LANE, HIDDEN_LANE]);

    const response = handleListTasks({ column: 'Icebox' }, makeContext());

    expect(response.success).toBe(false);
    // The suggestion list names Done (so a caller that mistyped can retry) and
    // never names the lane the user hid.
    const available = (response.error ?? '').split('Available columns: ')[1];
    expect(available).toBe('To Do, Done');
  });
});

describe('handleListColumns session isolation', () => {
  it('marks only the columns that run their own conversation', () => {
    mockSwimlaneRepoList.mockReturnValue([TODO_LANE, REVIEW_LANE, MERGE_LANE]);

    const response = handleListColumns({}, makeContext());

    const columns = response.data as ListedColumn[];
    // Sparse on purpose: a main-session column is the norm, so carrying the key
    // on every lane would bury the distinction rather than report it.
    expect(columns.find((column) => column.name === 'Code Review')?.sessionTarget).toBe('isolated');
    expect(columns.find((column) => column.name === 'To Do')).not.toHaveProperty('sessionTarget');
    expect(columns.find((column) => column.name === 'Merge')).not.toHaveProperty('sessionTarget');
  });

  it('carries a column\'s description, trimmed, and only when it has one', () => {
    mockSwimlaneRepoList.mockReturnValue([
      TODO_LANE,
      { ...MERGE_LANE, description: '  Merges the green PR.  ' },
      { ...REVIEW_LANE, description: '   ' },
    ]);

    const response = handleListColumns({}, makeContext());

    const columns = response.data as Array<ListedColumn & { description?: string }>;
    expect(columns.find((column) => column.name === 'Merge')?.description).toBe('Merges the green PR.');
    expect(columns.find((column) => column.name === 'Code Review')).not.toHaveProperty('description');
    expect(columns.find((column) => column.name === 'To Do')).not.toHaveProperty('description');
  });

  it('collapses a multi-line description to one single-spaced line', () => {
    mockSwimlaneRepoList.mockReturnValue([
      TODO_LANE,
      { ...MERGE_LANE, description: '  Merges the green PR.\nThen   pulls main.\r\n\r\nDone  ' },
    ]);

    const response = handleListColumns({}, makeContext());

    const columns = response.data as Array<ListedColumn & { description?: string }>;
    expect(columns.find((column) => column.name === 'Merge')?.description).toBe('Merges the green PR. Then pulls main. Done');
  });

  it('carries a plan-mode column\'s plan approval, and nothing on a column in any other mode', () => {
    // The ported Planning column that stopped a workflow card: without this an
    // agent could learn a column's value only by writing to it.
    mockSwimlaneRepoList.mockReturnValue([
      TODO_LANE,
      { id: 'lane-planning', name: 'Planning', role: null, is_archived: false, permission_mode: 'plan', plan_approval: 'manual' },
      { id: 'lane-design', name: 'Design', role: null, is_archived: false, permission_mode: 'plan', plan_approval: 'automatic' },
      // A stored Automatic on a column that does not plan decides nothing.
      { id: 'lane-executing', name: 'Executing', role: null, is_archived: false, permission_mode: 'acceptEdits', plan_approval: 'automatic' },
    ]);

    const response = handleListColumns({}, makeContext());

    const columns = response.data as Array<ListedColumn & { planApproval?: string }>;
    expect(columns.find((column) => column.name === 'Planning')?.planApproval).toBe('manual');
    expect(columns.find((column) => column.name === 'Design')?.planApproval).toBe('automatic');
    expect(columns.find((column) => column.name === 'Executing')).not.toHaveProperty('planApproval');
    expect(columns.find((column) => column.name === 'To Do')).not.toHaveProperty('planApproval');
  });

  // #1333: a column whose own rows only send a task back is a person's gate.
  // A planner reading the survey must see it, or it routes a card through a
  // column it then stops in unplanned.
  it('marks a column whose turn-end rows only send a task back as a person\'s gate', () => {
    const executing = { id: 'lane-executing', name: 'Executing', role: null, is_archived: false, position: 1, auto_spawn: true };
    const review = { ...REVIEW_LANE, position: 2, auto_spawn: true };
    mockSwimlaneRepoList.mockReturnValue([{ ...TODO_LANE, position: 0 }, executing, review, { ...DONE_LANE, position: 3 }]);
    mockTurnEndRows.mockImplementation((laneId: string) => (laneId === review.id
      ? [{ id: 'row-back', name: 'Back', type: 'move_to_column', trigger: 'turn_end', enabled: true, config: { targetColumn: 'Executing' }, final_line: 'Verdict: Blocked' }]
      : []));

    const response = handleListColumns({}, makeContext());

    const columns = response.data as Array<ListedColumn & { personGate?: true }>;
    expect(columns.find((column) => column.name === 'Code Review')?.personGate).toBe(true);
    expect(columns.find((column) => column.name === 'Executing')).not.toHaveProperty('personGate');
  });

  it('leaves a board with no isolated column byte-for-byte unchanged', () => {
    mockSwimlaneRepoList.mockReturnValue([TODO_LANE, MERGE_LANE]);

    const response = handleListColumns({}, makeContext());

    expect(response.data).toEqual([
      { name: 'To Do', role: 'todo', taskCount: 0 },
      { name: 'Merge', role: null, taskCount: 0 },
    ]);
  });
});
