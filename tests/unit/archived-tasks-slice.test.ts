/**
 * Unit tests for the archived-tasks-slice Zustand slice
 * (`src/renderer/stores/board-store/archived-tasks-slice.ts`).
 *
 * Two behaviors are pinned here:
 *
 *  A. `archivedTotalCount` accounting. It is the authoritative archived
 *     count, threaded through every mutation with a "decrement only when the
 *     row was actually held in the loaded `archivedTasks` array" guard - a
 *     preview that holds only the newest-N must not skew the count when an
 *     id it never held is removed. Covers `archiveTask`, `deleteArchivedTask`
 *     (held vs. preview-miss), `bulkDeleteArchivedTasks`,
 *     `bulkUnarchiveTasks`, and the IPC-failure rollback path.
 *
 *  B. `loadArchivedTasks` project-switch guard. It captures the current
 *     project id at start and drops a result that resolves after a project
 *     switch, so project A's archive fetch can never overwrite project B's
 *     `archivedTasks` / `archivedTotalCount` or latch `archivedFullyLoaded`
 *     true for B.
 *
 *  C. `bulkUnarchiveTasks` session eviction, scoped to a `role === 'todo'`
 *     target lane. Restoring into To Do tears the suspended session down on
 *     the backend, and the renderer must drop it optimistically too (see
 *     `tests/ui/unarchive-to-todo-no-paused-row.spec.ts` for the singular
 *     `unarchiveTask` path's end-to-end coverage of the same mechanism) - a
 *     restore into any OTHER lane must not touch sessions at all.
 *
 * The slice is a Zustand `StateCreator` - a plain function of (set, get,
 * api). We drive it directly via a minimal in-memory harness (the same
 * pattern used by `board-manager-slice.test.ts` and
 * `task-changes-panel-slice.test.ts`), so no real board store, Electron, or
 * DOM is required. `useProjectStore` / `useToastStore` / `useSessionStore`
 * are mocked via `vi.mock` (the slice imports them directly for the
 * project-id stamp, toast surfacing, and session cleanup side effects).
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Task, Swimlane } from '../../src/shared/types';

// ---------------------------------------------------------------------------
// Hoisted store mocks - vi.mock factories below run before this file's other
// top-level statements, so mutable mock state must be created via vi.hoisted.
// ---------------------------------------------------------------------------

const storeMocks = vi.hoisted(() => ({
  useProjectStore: { getState: vi.fn() },
  useToastStore: { getState: vi.fn() },
  useSessionStore: { getState: vi.fn(), setState: vi.fn() },
}));

vi.mock('../../src/renderer/stores/project-store', () => ({ useProjectStore: storeMocks.useProjectStore }));
vi.mock('../../src/renderer/stores/toast-store', () => ({ useToastStore: storeMocks.useToastStore }));
vi.mock('../../src/renderer/stores/session-store', () => ({ useSessionStore: storeMocks.useSessionStore }));

const { useProjectStore, useToastStore, useSessionStore } = storeMocks;

// window.electronAPI stub. vitest's default (node) environment has no
// `window`, so we attach it to globalThis before importing the slice -
// mirrors the pattern in `session-store-cache-reconcile.test.ts`.
const tasksApi = {
  delete: vi.fn(),
  bulkDelete: vi.fn(),
  bulkUnarchive: vi.fn(),
  unarchive: vi.fn(),
  list: vi.fn(),
  listArchived: vi.fn(),
  listArchivedPreview: vi.fn(),
  onBulkDeleteProgress: vi.fn(),
};

(globalThis as Record<string, unknown>).window = {
  electronAPI: { tasks: tasksApi },
};

// Imported after the mocks/stub so the slice module resolves the mocked
// stores and the stubbed window.
import { createArchivedTasksSlice } from '../../src/renderer/stores/board-store/archived-tasks-slice';
import type { ArchivedTasksSlice } from '../../src/renderer/stores/board-store/archived-tasks-slice';
import { EMPTY_LANE_PINS, type LanePin } from '../../src/renderer/stores/board-store/lane-pins';
import { useWorkflowStore } from '../../src/renderer/stores/workflow-store';
import { WORKFLOW_REFUSALS } from '../../src/shared/workflows/workflow-refusals';

// ---------------------------------------------------------------------------
// Fixture builders
// ---------------------------------------------------------------------------

function makeTask(overrides: Partial<Task> & Pick<Task, 'id'>): Task {
  return {
    display_id: 1,
    title: 'A task',
    description: '',
    swimlane_id: 'swim-1',
    position: 0,
    agent: null,
    session_id: null,
    worktree_path: null,
    branch_name: null,
    pr_number: null,
    pr_url: null,
    pr_state: null,
    head_sha: null,
    external_id: null,
    external_source: null,
    external_url: null,
    base_branch: null,
    use_worktree: null,
    labels: [],
    priority: 0,
    model_override: null,
    effort_override: null,
    agent_override: null,
    attachment_count: 0,
    detail_view_state: null,
    archived_at: null,
    created_at: '2026-01-01T00:00:00.000Z',
    updated_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Slice harness - constructs the slice with a closure-backed set/get, plus
// the sibling `tasks` / `swimlanes` / `lanePins` fields the slice reads (and,
// for `lanePins`, reconciles via `applyTaskListPayload`) from other
// board-store slices in the real app.
// ---------------------------------------------------------------------------

type HarnessState = ArchivedTasksSlice & { tasks: Task[]; swimlanes: Swimlane[]; lanePins: ReadonlyMap<string, LanePin> };

function buildHarness(initial: Partial<HarnessState> = {}): {
  getState: () => HarnessState;
  setState: (partial: Partial<HarnessState> | ((state: HarnessState) => Partial<HarnessState>)) => void;
} {
  let state: HarnessState;

  const set = (
    updater: Partial<HarnessState> | ((state: HarnessState) => Partial<HarnessState>),
  ) => {
    const patch = typeof updater === 'function' ? updater(state) : updater;
    state = { ...state, ...patch };
  };

  const get = () => state;

  // StateCreator signature: (set, get, api). Only set/get are exercised by
  // the tests below, so the api position is stubbed.
  const slice = createArchivedTasksSlice(set as never, get as never, {} as never);

  state = {
    tasks: [],
    swimlanes: [],
    lanePins: EMPTY_LANE_PINS,
    ...slice,
    ...initial,
  };

  return { getState: get, setState: set };
}

beforeEach(() => {
  vi.resetAllMocks();
  tasksApi.onBulkDeleteProgress.mockImplementation(() => () => {});
  useToastStore.getState.mockReturnValue({ addToast: vi.fn() });
  useSessionStore.getState.mockReturnValue({ setSpawnProgress: vi.fn() });
  useSessionStore.setState.mockImplementation(() => {});
  useProjectStore.getState.mockReturnValue({ currentProject: null });
});

// ---------------------------------------------------------------------------
// A. archivedTotalCount accounting
// ---------------------------------------------------------------------------

describe('archiveTask', () => {
  it('moves the task from tasks to the front of archivedTasks and increments archivedTotalCount by 1', () => {
    const movingTask = makeTask({ id: 'moving' });
    const existingArchived = makeTask({ id: 'already-archived' });
    const { getState } = buildHarness({
      tasks: [movingTask],
      archivedTasks: [existingArchived],
      archivedTotalCount: 1,
    });

    getState().archiveTask('moving');

    const state = getState();
    expect(state.tasks.find((t) => t.id === 'moving')).toBeUndefined();
    expect(state.archivedTasks).toHaveLength(2);
    // Prepended - the newly archived task is the newest, so it sits at the front.
    expect(state.archivedTasks[0].id).toBe('moving');
    expect(state.archivedTasks[0].archived_at).not.toBeNull();
    expect(state.archivedTasks[1]).toBe(existingArchived);
    expect(state.archivedTotalCount).toBe(2);
  });

  it('is a no-op when the id is not found in tasks (does not touch archivedTotalCount)', () => {
    const { getState } = buildHarness({
      tasks: [],
      archivedTasks: [],
      archivedTotalCount: 4,
    });

    getState().archiveTask('missing-id');

    expect(getState().archivedTotalCount).toBe(4);
  });
});

describe('deleteArchivedTask', () => {
  it('decrements archivedTotalCount when the id IS held in archivedTasks', async () => {
    tasksApi.delete.mockResolvedValueOnce(undefined);
    const held = makeTask({ id: 'held' });
    const { getState } = buildHarness({
      archivedTasks: [held],
      archivedTotalCount: 3,
    });

    await getState().deleteArchivedTask('held');

    const state = getState();
    expect(state.archivedTasks).toEqual([]);
    expect(state.archivedTotalCount).toBe(2);
  });

  it('leaves archivedTotalCount UNCHANGED when the id is a preview miss (not in archivedTasks)', async () => {
    tasksApi.delete.mockResolvedValueOnce(undefined);
    const { getState } = buildHarness({
      archivedTasks: [],
      archivedTotalCount: 5,
    });

    await getState().deleteArchivedTask('not-previewed');

    const state = getState();
    expect(state.archivedTasks).toEqual([]);
    // A preview miss must not skew the authoritative count.
    expect(state.archivedTotalCount).toBe(5);
  });

  it('rolls back the optimistic removal and restores archivedTotalCount on IPC failure', async () => {
    tasksApi.delete.mockRejectedValueOnce(new Error('delete failed'));
    const held = makeTask({ id: 'held' });
    const { getState } = buildHarness({
      archivedTasks: [held],
      archivedTotalCount: 7,
    });

    await getState().deleteArchivedTask('held');

    const state = getState();
    expect(state.archivedTasks).toEqual([held]);
    expect(state.archivedTotalCount).toBe(7);
  });
});

describe('bulkDeleteArchivedTasks', () => {
  it('decrements archivedTotalCount by the number of ids ACTUALLY present in archivedTasks, not ids.length', async () => {
    tasksApi.bulkDelete.mockResolvedValueOnce({ deleted: 2, failures: [] });
    const held1 = makeTask({ id: 'held-1' });
    const held2 = makeTask({ id: 'held-2' });
    const { getState } = buildHarness({
      archivedTasks: [held1, held2],
      // Total includes tasks beyond what the (preview) archivedTasks array holds.
      archivedTotalCount: 5,
    });

    // Third id is a preview miss - present on the backend's full archive but
    // never held in this loaded archivedTasks array.
    await getState().bulkDeleteArchivedTasks(['held-1', 'held-2', 'preview-miss']);

    const state = getState();
    expect(state.archivedTasks).toEqual([]);
    // Decrement by 2 (rows actually held), NOT by ids.length (3): 5 - 2 = 3.
    expect(state.archivedTotalCount).toBe(3);
  });

  it('rolls back the optimistic removal and restores archivedTotalCount on IPC failure', async () => {
    tasksApi.bulkDelete.mockRejectedValueOnce(new Error('bulk delete failed'));
    const held = makeTask({ id: 'held' });
    const { getState } = buildHarness({
      archivedTasks: [held],
      archivedTotalCount: 9,
    });

    await getState().bulkDeleteArchivedTasks(['held']);

    const state = getState();
    expect(state.archivedTasks).toEqual([held]);
    expect(state.archivedTotalCount).toBe(9);
  });
});

describe('bulkUnarchiveTasks', () => {
  it('decrements archivedTotalCount by the number of ids ACTUALLY present in archivedTasks, not ids.length', async () => {
    tasksApi.bulkUnarchive.mockResolvedValueOnce(undefined);
    tasksApi.list.mockResolvedValueOnce([]);
    const held = makeTask({ id: 'held-1' });
    const { getState } = buildHarness({
      archivedTasks: [held],
      archivedTotalCount: 4,
      swimlanes: [],
    });

    await getState().bulkUnarchiveTasks(['held-1', 'preview-miss'], 'lane-todo');

    const state = getState();
    expect(state.archivedTasks).toEqual([]);
    // Only 1 of the 2 ids was actually held: 4 - 1 = 3, not 4 - 2 = 2.
    expect(state.archivedTotalCount).toBe(3);
  });

  it('rolls back the optimistic removal and restores archivedTotalCount on IPC failure', async () => {
    tasksApi.bulkUnarchive.mockRejectedValueOnce(new Error('bulk unarchive failed'));
    const held = makeTask({ id: 'held' });
    const { getState } = buildHarness({
      tasks: [],
      archivedTasks: [held],
      archivedTotalCount: 6,
      swimlanes: [],
      // loadBoard is called in the catch branch; stub it directly on state
      // since it belongs to a sibling slice not under test here.
      loadBoard: vi.fn(async () => {}),
    } as never);

    await getState().bulkUnarchiveTasks(['held'], 'lane-todo');

    const state = getState();
    expect(state.archivedTasks).toEqual([held]);
    expect(state.archivedTotalCount).toBe(6);
  });
});

// ---------------------------------------------------------------------------
// bulkUnarchiveTasks - session eviction for a To Do target, and the
// applyTaskListPayload switch (see the module header for both mechanisms;
// this is the bulk path's own coverage - the singular unarchiveTask path is
// covered end-to-end by tests/ui/unarchive-to-todo-no-paused-row.spec.ts, but
// that spec has no bulk equivalent).
// ---------------------------------------------------------------------------

function makeSwimlane(id: string, role: Swimlane['role']): Swimlane {
  return { id, role } as Swimlane;
}

describe('bulkUnarchiveTasks - session eviction scoped to a To Do target', () => {
  it("evicts sessions for EVERY restored task id when the target lane is role 'todo'", async () => {
    tasksApi.bulkUnarchive.mockResolvedValueOnce(undefined);
    tasksApi.list.mockResolvedValueOnce([]);
    const held1 = makeTask({ id: 'task-1' });
    const held2 = makeTask({ id: 'task-2' });
    const { getState } = buildHarness({
      archivedTasks: [held1, held2],
      archivedTotalCount: 2,
      swimlanes: [makeSwimlane('lane-todo', 'todo')],
    });

    await getState().bulkUnarchiveTasks(['task-1', 'task-2'], 'lane-todo');

    // The slice hands `useSessionStore.setState` an updater rather than
    // mutating state directly (real `set` semantics); the mock is a no-op, so
    // apply the captured updater ourselves against a seeded session list to
    // observe what it WOULD have evicted.
    expect(useSessionStore.setState).toHaveBeenCalledTimes(1);
    const evictionUpdater = useSessionStore.setState.mock.calls[0][0] as (
      state: { sessions: Array<{ id: string; taskId: string }> },
    ) => { sessions: Array<{ id: string; taskId: string }> };
    const seededSessions = [
      { id: 'sess-1', taskId: 'task-1' },
      { id: 'sess-2', taskId: 'task-2' },
      { id: 'sess-3', taskId: 'other-task' },
    ];
    const result = evictionUpdater({ sessions: seededSessions });
    // Both restored tasks' sessions are dropped; the unrelated task's survives.
    expect(result.sessions.map((session) => session.id)).toEqual(['sess-3']);
  });

  it("does NOT evict any session when the target lane is not role 'todo' (e.g. an auto-spawn column)", async () => {
    tasksApi.bulkUnarchive.mockResolvedValueOnce(undefined);
    tasksApi.list.mockResolvedValueOnce([]);
    const held = makeTask({ id: 'task-1' });
    const { getState } = buildHarness({
      archivedTasks: [held],
      archivedTotalCount: 1,
      swimlanes: [makeSwimlane('lane-executing', null)],
    });

    await getState().bulkUnarchiveTasks(['task-1'], 'lane-executing');

    // bulkUnarchiveTasks has exactly one useSessionStore.setState call site
    // (the role==='todo' eviction), so "not called at all" is the correct
    // negative assertion for a restore into a non-todo lane.
    expect(useSessionStore.setState).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------
// B. loadArchivedTasks project-switch guard
// ---------------------------------------------------------------------------

describe('loadArchivedTasks - project-switch guard', () => {
  it('drops a result that resolves AFTER a project switch (does not overwrite archivedTasks or latch archivedFullyLoaded)', async () => {
    useProjectStore.getState.mockReturnValue({ currentProject: { id: 'project-a' } });

    let resolveFetch: (tasks: Task[]) => void = () => {};
    tasksApi.listArchived.mockReturnValueOnce(
      new Promise<Task[]>((resolve) => { resolveFetch = resolve; }),
    );

    const { getState } = buildHarness({
      archivedTasks: [],
      archivedTotalCount: 0,
      archivedFullyLoaded: false,
    });

    const loadPromise = getState().loadArchivedTasks();

    // The user switches to project B while project A's fetch is still in flight.
    useProjectStore.getState.mockReturnValue({ currentProject: { id: 'project-b' } });

    // Project A's fetch resolves now - AFTER the switch.
    resolveFetch([makeTask({ id: 'project-a-task' })]);
    await loadPromise;

    const state = getState();
    expect(state.archivedTasks).toEqual([]);
    expect(state.archivedTotalCount).toBe(0);
    expect(state.archivedFullyLoaded).toBe(false);
  });

  it('applies the result when the project has NOT switched (contrast case)', async () => {
    useProjectStore.getState.mockReturnValue({ currentProject: { id: 'project-a' } });

    const fetchedTasks = [makeTask({ id: 'project-a-task' })];
    tasksApi.listArchived.mockResolvedValueOnce(fetchedTasks);

    const { getState } = buildHarness({
      archivedTasks: [],
      archivedTotalCount: 0,
      archivedFullyLoaded: false,
    });

    await getState().loadArchivedTasks();

    const state = getState();
    expect(state.archivedTasks).toEqual(fetchedTasks);
    expect(state.archivedTotalCount).toBe(1);
    expect(state.archivedFullyLoaded).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// unarchiveTask's optimistic placement. A card dragged out of Done onto a lane
// restores at the slot that lane's cards parted at (board-drop-preview.ts);
// main honors a position from 0 to the lane's length (the end slot included)
// and puts the card last otherwise, writing the whole lane back as dense
// positions (TASK_UNARCHIVE), and the optimistic write mirrors that rule. The
// IPC is held open so the assertions read the optimistic state alone.
// ---------------------------------------------------------------------------

describe('unarchiveTask - optimistic placement', () => {
  function laneOrder(tasks: Task[], laneId: string): string[] {
    return tasks
      .filter((task) => task.swimlane_id === laneId)
      .sort((firstTask, secondTask) => firstTask.position - secondTask.position)
      .map((task) => task.id);
  }

  function seeded() {
    return buildHarness({
      tasks: [
        makeTask({ id: 'first', swimlane_id: 'lane-planning', position: 0 }),
        makeTask({ id: 'second', swimlane_id: 'lane-planning', position: 1 }),
        makeTask({ id: 'third', swimlane_id: 'lane-planning', position: 2 }),
      ],
      swimlanes: [{ id: 'lane-planning', role: null, auto_spawn: false } as Swimlane],
      archivedTasks: [makeTask({ id: 'restored', swimlane_id: 'lane-done', archived_at: '2026-01-02T00:00:00.000Z' })],
      archivedTotalCount: 1,
    });
  }

  it('places the restored card at the position and moves the later cards down one', () => {
    tasksApi.unarchive.mockReturnValue(new Promise(() => {}));
    const { getState } = seeded();

    void getState().unarchiveTask({ id: 'restored', targetSwimlaneId: 'lane-planning', position: 1 });

    const state = getState();
    expect(laneOrder(state.tasks, 'lane-planning')).toEqual(['first', 'restored', 'second', 'third']);
    expect(state.tasks.map((task) => task.position).sort()).toEqual([0, 1, 2, 3]);
    expect(state.archivedTasks).toEqual([]);
  });

  it('puts the card last with no position, with the end slot, or with one outside the lane, as main does', () => {
    for (const position of [undefined, 3, 9, -1, 1.5, Number.NaN]) {
      tasksApi.unarchive.mockReturnValue(new Promise(() => {}));
      const { getState } = seeded();

      void getState().unarchiveTask({ id: 'restored', targetSwimlaneId: 'lane-planning', position });

      expect(laneOrder(getState().tasks, 'lane-planning')).toEqual(['first', 'second', 'third', 'restored']);
    }
  });

  // Archiving a card leaves its siblings' positions as they were
  // (`TaskRepository.archive`), so a live lane is not always 0..n-1. `position`
  // is an INDEX into the lane's order (main writes the lane back as dense
  // positions), never a value to compare against the siblings' stored positions.
  function seededGapped() {
    return buildHarness({
      tasks: [
        makeTask({ id: 'first', swimlane_id: 'lane-planning', position: 0 }),
        makeTask({ id: 'second', swimlane_id: 'lane-planning', position: 5 }),
        makeTask({ id: 'third', swimlane_id: 'lane-planning', position: 9 }),
      ],
      swimlanes: [{ id: 'lane-planning', role: null, auto_spawn: false } as Swimlane],
      archivedTasks: [makeTask({ id: 'restored', swimlane_id: 'lane-done', archived_at: '2026-01-02T00:00:00.000Z' })],
      archivedTotalCount: 1,
    });
  }

  function positionsById(tasks: Task[], laneId: string): Record<string, number> {
    return Object.fromEntries(
      tasks.filter((task) => task.swimlane_id === laneId).map((task) => [task.id, task.position]),
    );
  }

  it('places a restore at index 2 of a gapped lane (0, 5, 9) after the second card, with the lane renumbered densely', () => {
    tasksApi.unarchive.mockReturnValue(new Promise(() => {}));
    const { getState } = seededGapped();

    void getState().unarchiveTask({ id: 'restored', targetSwimlaneId: 'lane-planning', position: 2 });

    const state = getState();
    // The raw-position shift (`position >= 2`) left second at 6, third at 10
    // and the restored card at 2, so it rendered at index 1 while main's
    // handler wrote it at index 2.
    expect(laneOrder(state.tasks, 'lane-planning')).toEqual(['first', 'second', 'restored', 'third']);
    expect(positionsById(state.tasks, 'lane-planning')).toEqual({ first: 0, second: 1, restored: 2, third: 3 });
  });

  it('places a restore at every index of a gapped lane by that index, not by the siblings stored positions', () => {
    const expectedOrders: Array<[number, string[]]> = [
      [0, ['restored', 'first', 'second', 'third']],
      [1, ['first', 'restored', 'second', 'third']],
      [2, ['first', 'second', 'restored', 'third']],
    ];
    for (const [position, expectedOrder] of expectedOrders) {
      tasksApi.unarchive.mockReturnValue(new Promise(() => {}));
      const { getState } = seededGapped();

      void getState().unarchiveTask({ id: 'restored', targetSwimlaneId: 'lane-planning', position });

      const state = getState();
      expect(laneOrder(state.tasks, 'lane-planning')).toEqual(expectedOrder);
      expect(expectedOrder.map((taskId) => positionsById(state.tasks, 'lane-planning')[taskId])).toEqual([0, 1, 2, 3]);
    }
  });

  it('puts the restored card last on a gapped lane, renumbering it densely, when the position is omitted or outside the lane', () => {
    for (const position of [undefined, 9, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
      tasksApi.unarchive.mockReturnValue(new Promise(() => {}));
      const { getState } = seededGapped();

      void getState().unarchiveTask({ id: 'restored', targetSwimlaneId: 'lane-planning', position });

      // Main writes the whole lane back as dense positions, so "last" is last
      // here too. Leaving the siblings at 0, 5, 9 and writing the new card at
      // the lane length (3) would sort it second.
      const state = getState();
      expect(positionsById(state.tasks, 'lane-planning'), `position ${String(position)}`)
        .toEqual({ first: 0, second: 1, third: 2, restored: 3 });
      expect(laneOrder(state.tasks, 'lane-planning')).toEqual(['first', 'second', 'third', 'restored']);
    }
  });

  it('puts the restored card last on a gapped lane for the end slot (index 3 on 0, 5, 9), renumbered densely', () => {
    tasksApi.unarchive.mockReturnValue(new Promise(() => {}));
    const { getState } = seededGapped();

    void getState().unarchiveTask({ id: 'restored', targetSwimlaneId: 'lane-planning', position: 3 });

    const state = getState();
    expect(positionsById(state.tasks, 'lane-planning')).toEqual({ first: 0, second: 1, third: 2, restored: 3 });
    expect(laneOrder(state.tasks, 'lane-planning')).toEqual(['first', 'second', 'third', 'restored']);
  });
});

// ---------------------------------------------------------------------------
// unarchiveTask's answer. The task detail closes its window only on a restore
// that landed, so every way a restore can fail has to resolve `ok: false`.
// ---------------------------------------------------------------------------

describe('unarchiveTask - result', () => {
  const addToast = vi.fn();
  const inWorkflow = { workflow_id: 'workflow-1', workflow_project_id: 'home' };

  beforeEach(() => {
    useToastStore.getState.mockReturnValue({ addToast });
    useSessionStore.getState.mockReturnValue({ setSpawnProgress: vi.fn(), syncSessions: vi.fn() });
    useProjectStore.getState.mockReturnValue({ currentProject: { id: 'home' } });
    useWorkflowStore.setState({ summaries: [], homeSummaries: {}, showLinks: vi.fn(async () => {}) });
  });

  function runningWorkflow(): void {
    useWorkflowStore.setState({
      summaries: [{
        workflow: {
          id: 'workflow-1', title: 'Ship it', brief: null, source_task_id: null, state: 'running', draft: null,
          color_slot: 0, revision: 1, created_at: '', started_at: null, finished_at: null,
        },
        taskCount: 1, doneCount: 1, inProgressCount: 0, queuedCount: 0, blockedCount: 0, boardTasks: {},
      }],
    });
  }

  function restoreHarness(overrides: Partial<Task> = {}) {
    return buildHarness({
      archivedTasks: [makeTask({ id: 'held', ...overrides })],
      archivedTotalCount: 1,
      swimlanes: [makeSwimlane('lane-todo', 'todo'), makeSwimlane('lane-executing', null)],
      // A sibling slice's action, called when a restore is rolled back.
      loadBoard: vi.fn(async () => {}),
    } as never);
  }

  it('resolves ok: true on a restore that lands', async () => {
    tasksApi.unarchive.mockResolvedValueOnce(undefined);
    tasksApi.list.mockResolvedValueOnce([]);
    tasksApi.listArchivedPreview.mockResolvedValueOnce({ tasks: [], totalCount: 0, olderLabelCounts: [], olderCountByBoard: {} });
    const { getState } = restoreHarness();

    const result = await getState().unarchiveTask({ id: 'held', targetSwimlaneId: 'lane-executing' });

    expect(result).toEqual({ ok: true });
  });

  it('resolves ok: false when the IPC rejects', async () => {
    tasksApi.unarchive.mockRejectedValueOnce(new Error('unarchive failed'));
    const { getState } = restoreHarness();

    const result = await getState().unarchiveTask({ id: 'held', targetSwimlaneId: 'lane-executing' });

    expect(result).toEqual({ ok: false });
    expect(addToast.mock.calls.map(([toast]) => toast.title)).toEqual(["Couldn't restore task"]);
  });

  it('resolves ok: false with no IPC call when the workflow lock refuses', async () => {
    runningWorkflow();
    const { getState } = restoreHarness(inWorkflow);

    const result = await getState().unarchiveTask({ id: 'held', targetSwimlaneId: 'lane-todo' });

    expect(result).toEqual({ ok: false });
    expect(tasksApi.unarchive).not.toHaveBeenCalled();
  });

  it("resolves ok: false when main refuses with the lock's message", async () => {
    runningWorkflow();
    tasksApi.unarchive.mockRejectedValueOnce(
      new Error(`Error invoking remote method 'task:unarchive': Error: ${WORKFLOW_REFUSALS.pauseToMove}`),
    );
    const { getState } = restoreHarness(inWorkflow);

    const result = await getState().unarchiveTask({ id: 'held', targetSwimlaneId: 'lane-executing' });

    expect(tasksApi.unarchive).toHaveBeenCalledTimes(1);
    expect(result).toEqual({ ok: false });
    expect(addToast.mock.calls.map(([toast]) => toast.title)).toEqual(['Workflow running']);
  });

  it('says why and resolves ok: false, with no IPC call, when the archived record is gone', async () => {
    const { getState } = restoreHarness();

    const result = await getState().unarchiveTask({ id: 'restored-elsewhere', targetSwimlaneId: 'lane-executing' });

    expect(result).toEqual({ ok: false });
    expect(addToast).toHaveBeenCalledTimes(1);
    expect(addToast).toHaveBeenCalledWith(expect.objectContaining({ title: "Couldn't restore task", variant: 'error' }));
    expect(tasksApi.unarchive).not.toHaveBeenCalled();
  });
});
