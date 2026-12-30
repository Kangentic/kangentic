/**
 * `handleListTasks`'s `position` field: it reports the ORDINAL slot
 * (`list()`'s loop index), never the raw stored `tasks.position`.
 *
 * This is the feature's stated premise for the MCP task-placement surface -
 * `kangentic_move_task`'s `position` and `kangentic_reorder_tasks` both speak
 * ordinal slots, so `kangentic_list_tasks` has to report in the same
 * vocabulary for a read-before-reorder call to make sense. Gaps in the raw
 * value are the normal state (`archive()` leaves `position` untouched), so the
 * only test that actually distinguishes "ordinal" from "raw" is one against a
 * gapped column.
 *
 * Mocking the repositories mirrors mcp-task-placement-handlers.test.ts: the
 * handler runs with no database involved.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockTaskRepoList, mockSwimlaneRepoList } = vi.hoisted(() => ({
  mockTaskRepoList: vi.fn(),
  mockSwimlaneRepoList: vi.fn(),
}));

vi.mock('../../src/main/db/repositories/board-repository', () => import('./helpers/one-board-mock'));
vi.mock('../../src/main/db/repositories/task-repository', () => ({
  TaskRepository: class {
    list = mockTaskRepoList;
  },
}));

vi.mock('../../src/main/db/repositories/swimlane-repository', () => ({
  SwimlaneRepository: class {
    listHome = () => this.listAll();
    listAll = mockSwimlaneRepoList;
  },
}));

import { handleListTasks } from '../../src/main/agent/commands/inventory-commands';
import type { CommandContext } from '../../src/main/agent/commands/types';

const TODO_LANE = { id: 'lane-todo', name: 'To Do', role: 'todo', is_archived: false };
const REVIEW_LANE = { id: 'lane-review', name: 'Review', role: null, is_archived: false };

interface FixtureTask {
  id: string;
  display_id: number;
  title: string;
  description: string;
  swimlane_id: string;
  position: number;
}

/**
 * Live raw positions 0, 5, 9 - the shape archiving produces (`archive()`
 * leaves `position` untouched, and `create` takes MAX(position) + 1 over
 * archived rows). If `handleListTasks` reported the raw value, this column
 * would report positions 0, 5, 9; the whole point is that it reports the
 * ordinal 0, 1, 2 instead.
 */
const GAPPED_TODO_TASKS: FixtureTask[] = [
  { id: 'uuid-a', display_id: 11, title: 'Alpha', description: 'a', swimlane_id: TODO_LANE.id, position: 0 },
  { id: 'uuid-b', display_id: 12, title: 'Bravo', description: 'b', swimlane_id: TODO_LANE.id, position: 5 },
  { id: 'uuid-c', display_id: 13, title: 'Charlie', description: 'c', swimlane_id: TODO_LANE.id, position: 9 },
];

const GAPPED_REVIEW_TASKS: FixtureTask[] = [
  { id: 'uuid-r1', display_id: 21, title: 'Under review', description: 'r', swimlane_id: REVIEW_LANE.id, position: 2 },
  { id: 'uuid-r2', display_id: 22, title: 'Also reviewing', description: 's', swimlane_id: REVIEW_LANE.id, position: 7 },
];

function makeContext(): CommandContext {
  return { getProjectDb: vi.fn(() => ({}) as never) } as unknown as CommandContext;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('handleListTasks position reporting', () => {
  it('reports the ordinal slot, not the raw gapped tasks.position, for a filtered column', () => {
    mockSwimlaneRepoList.mockReturnValue([TODO_LANE]);
    mockTaskRepoList.mockReturnValue(GAPPED_TODO_TASKS);

    const response = handleListTasks({ column: 'To Do' }, makeContext());

    expect(response.success).toBe(true);
    expect(response.data).toEqual([
      { id: 'uuid-a', displayId: 11, title: 'Alpha', description: 'a', column: 'To Do', position: 0 },
      { id: 'uuid-b', displayId: 12, title: 'Bravo', description: 'b', column: 'To Do', position: 1 },
      { id: 'uuid-c', displayId: 13, title: 'Charlie', description: 'c', column: 'To Do', position: 2 },
    ]);
  });

  it('lists a column with an agent limit in the order the board draws it', () => {
    mockSwimlaneRepoList.mockReturnValue([{ ...TODO_LANE, max_agents: 1 }]);
    mockTaskRepoList.mockReturnValue(GAPPED_TODO_TASKS);
    const context = {
      ...makeContext(),
      readRunGroups: () => (taskId: string) => ({ 'uuid-c': 'holding', 'uuid-b': 'inLine' } as const)[taskId] ?? 'parked',
    } as unknown as CommandContext;

    const response = handleListTasks({ column: 'To Do' }, context);

    expect((response.data as Array<{ id: string; position: number }>).map(({ id, position }) => [id, position]))
      .toEqual([['uuid-c', 0], ['uuid-b', 1], ['uuid-a', 2]]);
  });

  it('resets the ordinal per column when listing every column at once', () => {
    mockSwimlaneRepoList.mockReturnValue([TODO_LANE, REVIEW_LANE]);
    mockTaskRepoList.mockImplementation((swimlaneId: string) => {
      if (swimlaneId === TODO_LANE.id) return GAPPED_TODO_TASKS;
      if (swimlaneId === REVIEW_LANE.id) return GAPPED_REVIEW_TASKS;
      return [];
    });

    const response = handleListTasks({ column: null }, makeContext());

    expect(response.success).toBe(true);
    const positions = (response.data as Array<{ column: string; position: number }>).map(
      (task) => `${task.column}:${task.position}`,
    );
    // Review's raw positions are [2, 7], not [0, 1] - a leaked raw value or a
    // running counter across columns would both fail this.
    expect(positions).toEqual(['To Do:0', 'To Do:1', 'To Do:2', 'Review:0', 'Review:1']);
  });
});

/**
 * #1501: a caller about to change a task sees whose plan it changes. The tool prints the state
 * beside the column from this field (`task-tools.ts`), so a listing without it says nothing.
 */
describe('handleListTasks agent state', () => {
  it('reports each task\'s agent state when the context can read it, and leaves it out when it cannot', () => {
    mockSwimlaneRepoList.mockReturnValue([REVIEW_LANE]);
    mockTaskRepoList.mockReturnValue(GAPPED_REVIEW_TASKS);
    const context = {
      ...makeContext(),
      readTaskAgentState: (task: { id: string }) => (task.id === 'uuid-r1' ? 'running' : 'suspended'),
    } as unknown as CommandContext;

    const withState = handleListTasks({ column: 'Review' }, context).data as Array<{ agentState?: string }>;
    expect(withState.map((task) => task.agentState)).toEqual(['running', 'suspended']);

    const without = handleListTasks({ column: 'Review' }, makeContext()).data as Array<Record<string, unknown>>;
    for (const task of without) expect(task).not.toHaveProperty('agentState');
  });

  it('leaves it out for a task in To Do, where no agent runs', () => {
    mockSwimlaneRepoList.mockReturnValue([TODO_LANE]);
    mockTaskRepoList.mockReturnValue(GAPPED_REVIEW_TASKS.map((task) => ({ ...task, swimlane_id: TODO_LANE.id })));
    const readTaskAgentState = vi.fn(() => 'none');
    const context = { ...makeContext(), readTaskAgentState } as unknown as CommandContext;

    const listed = handleListTasks({ column: 'To Do' }, context).data as Array<Record<string, unknown>>;

    expect(listed.length).toBeGreaterThan(0);
    for (const task of listed) expect(task).not.toHaveProperty('agentState');
    expect(readTaskAgentState).not.toHaveBeenCalled();
  });

  it('leaves it out for a task in Done, where no agent runs', () => {
    const doneLane = { id: 'lane-done', name: 'Done', role: 'done', is_archived: false };
    mockSwimlaneRepoList.mockReturnValue([doneLane]);
    mockTaskRepoList.mockReturnValue(GAPPED_REVIEW_TASKS.map((task) => ({ ...task, swimlane_id: doneLane.id })));
    const readTaskAgentState = vi.fn(() => 'suspended');
    const context = { ...makeContext(), readTaskAgentState } as unknown as CommandContext;

    const listed = handleListTasks({ column: 'Done' }, context).data as Array<Record<string, unknown>>;

    expect(listed.length).toBeGreaterThan(0);
    for (const task of listed) expect(task).not.toHaveProperty('agentState');
    expect(readTaskAgentState).not.toHaveBeenCalled();
  });
});

/**
 * Labels were write-only on the board surface: settable via create/update,
 * stored, and returned by no read tool at all. A listing that shows them lets a
 * caller see how the board is labelled without a second call per task.
 */
describe('handleListTasks label reporting', () => {
  it('reports each task\'s labels', () => {
    mockSwimlaneRepoList.mockReturnValue([TODO_LANE]);
    mockTaskRepoList.mockReturnValue([
      { ...GAPPED_TODO_TASKS[0], labels: ['mcp', 'dx'] },
      { ...GAPPED_TODO_TASKS[1], labels: [] },
    ]);

    const response = handleListTasks({ column: 'To Do' }, makeContext());

    expect(response.success).toBe(true);
    const labels = (response.data as Array<{ labels: string[] }>).map((task) => task.labels);
    expect(labels).toEqual([['mcp', 'dx'], []]);
  });
});
