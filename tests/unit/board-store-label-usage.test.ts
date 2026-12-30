/**
 * The board's label counts across every change of which Done cards it holds
 * (#1521). The store keeps the newest Done cards plus `olderLabelCounts` for the
 * rest, and the two are one fact: a write that applies one without the other
 * counts a card's labels twice, or drops them from the Labels popover.
 *
 * Runs the real board store over a fake `window.electronAPI` that serves the
 * preview the way main does, and reads the total the popover and the
 * suggestions read.
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { createBoardStore } from '../../src/renderer/stores/board-store';
import { boardLabelUsage, tallyLabelUsage } from '../../src/shared/board/label-usage';
import type { Swimlane, Task } from '../../src/shared/types';

const PREVIEW_LIMIT = 15;
const DONE_COUNT = 20;

function makeTask(id: string, labels: string[], archivedAt: string | null): Task {
  return {
    id, title: id, labels, archived_at: archivedAt,
    swimlane_id: archivedAt ? 'lane-done' : 'lane-todo', position: 0, session_id: null,
  } as Task;
}

/** `shared` is on an open card, on the newest Done card and on the oldest, which the preview leaves out. */
function buildServed(): { open: Task[]; done: Task[] } {
  const done = Array.from({ length: DONE_COUNT }, (_unused, index) => makeTask(
    `done-${index}`,
    index === 0 || index === DONE_COUNT - 1 ? ['shared'] : [],
    new Date(Date.UTC(2026, 2, 1) - index * 1000).toISOString(),
  ));
  return { open: [makeTask('open', ['shared'], null)], done };
}

function harness() {
  const served = buildServed();
  const unarchive = vi.fn(async (input: { id: string }) => {
    const restored = served.done.find((task) => task.id === input.id);
    if (!restored) throw new Error('not in Done');
    served.done = served.done.filter((task) => task.id !== input.id);
    served.open.push({ ...restored, archived_at: null, swimlane_id: 'lane-todo' });
  });
  // Main puts a card moved to Done at the front of the archive, as its newest.
  const move = vi.fn(async (input: { taskId: string }) => {
    const moved = served.open.find((task) => task.id === input.taskId);
    if (!moved) throw new Error('not on the board');
    served.open = served.open.filter((task) => task.id !== input.taskId);
    served.done.unshift({ ...moved, archived_at: new Date(Date.UTC(2026, 3, 1)).toISOString(), swimlane_id: 'lane-done' });
  });
  const listArchived = vi.fn(async () => structuredClone(served.done));
  const listArchivedPreview = vi.fn(async (limit: number) => ({
    totalCount: served.done.length,
    tasks: structuredClone(served.done.slice(0, limit)),
    olderLabelCounts: [...tallyLabelUsage(served.done.slice(limit).map((task) => task.labels)).counts],
    olderCountByBoard: {},
  }));
  const deleteTask = vi.fn();
  const bulkDelete = vi.fn();
  vi.stubGlobal('window', {
    electronAPI: {
      tasks: {
        list: async () => structuredClone(served.open),
        listArchived,
        listArchivedPreview,
        unarchive,
        move,
        delete: deleteTask,
        bulkDelete,
        onBulkDeleteProgress: () => () => undefined,
      },
      swimlanes: {
        list: async () => [{ id: 'lane-todo', role: null }, { id: 'lane-done', role: 'done' }] as Swimlane[],
      },
      boardConfig: { getShortcuts: async () => [], getBoardProfiles: async () => [] },
      automations: { list: async () => [] },
    },
  });
  const store = createBoardStore();
  const sharedCount = (): number | undefined => {
    const { tasks, archivedTasks, olderLabelCounts } = store.getState();
    return boardLabelUsage({
      itemLabelLists: [...tasks, ...archivedTasks].map((task) => task.labels),
      olderLabelCounts,
      coloredLabels: [],
    }).get('shared');
  };
  return { served, store, sharedCount, unarchive, listArchived, listArchivedPreview, deleteTask, bulkDelete };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('board label counts', () => {
  it('are the same with the preview, the full archive, and a reload in either state', async () => {
    const { store, sharedCount } = harness();
    await store.getState().loadBoard();
    expect(store.getState().archivedTasks).toHaveLength(PREVIEW_LIMIT);
    expect(sharedCount()).toBe(3);

    await store.getState().loadArchivedTasks();
    expect(store.getState().archivedTasks).toHaveLength(DONE_COUNT);
    expect(sharedCount()).toBe(3);

    // An open Completed dialog keeps the full archive across a reload.
    store.setState({ archiveViewers: 1 });
    await store.getState().loadBoard();
    expect(store.getState().archivedTasks).toHaveLength(DONE_COUNT);
    expect(sharedCount()).toBe(3);

    store.setState({ archiveViewers: 0 });
    await store.getState().loadBoard();
    expect(store.getState().archivedTasks).toHaveLength(PREVIEW_LIMIT);
    expect(sharedCount()).toBe(3);
  });

  it('drop a deleted label from a held full archive too', async () => {
    const { served, store, sharedCount } = harness();
    await store.getState().loadBoard();
    await store.getState().loadArchivedTasks();
    store.setState({ archiveViewers: 1 });
    expect(sharedCount()).toBe(3);

    for (const task of [...served.open, ...served.done]) task.labels = [];
    await store.getState().loadBoard();
    // The held archive is refreshed after the board paints.
    await vi.waitFor(() => expect(sharedCount()).toBeUndefined());
  });

  it('are the same after an open card moves to Done and pushes a card out of the preview', async () => {
    const { served, store, sharedCount } = harness();
    // The oldest card the preview holds, so the move pushes it out.
    served.done[14].labels = ['shared'];
    await store.getState().loadBoard();
    expect(sharedCount()).toBe(4);

    const result = await store.getState().moveTask({ taskId: 'open', targetSwimlaneId: 'lane-done' });
    // A failed move reloads the board, which would repair the counts by another path.
    expect(result).toEqual({ ok: true });
    const heldIds = store.getState().archivedTasks.map((task) => task.id);
    expect(heldIds).toContain('open');
    expect(heldIds).not.toContain('done-14');
    expect(sharedCount()).toBe(4);
  });

  it('are the same after a Done card is restored to the board and pulls a card into the preview', async () => {
    const { served, store, sharedCount, unarchive } = harness();
    // The newest card the preview leaves out, so the restore pulls it in.
    served.done[15].labels = ['shared'];
    await store.getState().loadBoard();
    expect(sharedCount()).toBe(4);

    await store.getState().unarchiveTask({ id: 'done-0', targetSwimlaneId: 'lane-todo', position: 0 });
    expect(unarchive).toHaveBeenCalledWith({ id: 'done-0', targetSwimlaneId: 'lane-todo', position: 0 }, null);
    expect(store.getState().tasks.map((task) => task.id).sort()).toEqual(['done-0', 'open']);
    expect(store.getState().archivedTasks.map((task) => task.id)).toContain('done-15');
    expect(sharedCount()).toBe(4);
  });

  it('are the same after a reload with an open viewer, before the full archive refresh lands', async () => {
    const { store, sharedCount, listArchived } = harness();
    await store.getState().loadBoard();
    await store.getState().loadArchivedTasks();
    store.setState({ archiveViewers: 1 });

    // The refresh never lands, so what is read here is what the reload itself wrote.
    listArchived.mockRejectedValueOnce(new Error('refresh failed'));
    await store.getState().loadBoard();
    expect(store.getState().archivedTasks).toHaveLength(DONE_COUNT);
    expect(sharedCount()).toBe(3);
    expect(listArchived).toHaveBeenCalledTimes(2);
    // Settled before the test ends, since the in-flight load is shared module state.
    await expect(listArchived.mock.results[1].value).rejects.toThrow('refresh failed');
  });

  it('keep a full archive that loaded while a move was reading the preview', async () => {
    const { store, sharedCount, listArchivedPreview } = harness();
    await store.getState().loadBoard();
    const readPreview = listArchivedPreview.getMockImplementation();
    if (!readPreview) throw new Error('the preview mock has no implementation');

    // A viewer opens between the move and the reload that follows it.
    listArchivedPreview.mockImplementationOnce(async (limit) => {
      const preview = await readPreview(limit);
      await store.getState().loadArchivedTasks();
      return preview;
    });
    const result = await store.getState().moveTask({ taskId: 'open', targetSwimlaneId: 'lane-done' });
    expect(result).toEqual({ ok: true });
    expect(store.getState().archivedFullyLoaded).toBe(true);
    expect(store.getState().archivedTasks).toHaveLength(DONE_COUNT + 1);
    expect(sharedCount()).toBe(3);
  });

  it('keep a full archive that loaded while a delete was failing', async () => {
    const { store, sharedCount, deleteTask } = harness();
    await store.getState().loadBoard();

    // Main's full list still holds the card, and an open viewer would not load it again.
    deleteTask.mockImplementation(async () => {
      await store.getState().loadArchivedTasks();
      throw new Error('refused');
    });
    await store.getState().deleteArchivedTask('done-0');
    expect(store.getState().archivedTasks).toHaveLength(DONE_COUNT);
    expect(store.getState().archivedFullyLoaded).toBe(true);
    expect(store.getState().archivedTasks.map((task) => task.id)).toContain('done-0');
    expect(sharedCount()).toBe(3);
  });

  type Harness = ReturnType<typeof harness>;

  it.each([
    {
      action: 'deleteArchivedTask',
      ipcMock: (fake: Harness) => fake.deleteTask,
      run: (fake: Harness) => fake.store.getState().deleteArchivedTask('done-0'),
    },
    {
      action: 'bulkDeleteArchivedTasks',
      ipcMock: (fake: Harness) => fake.bulkDelete,
      run: (fake: Harness) => fake.store.getState().bulkDeleteArchivedTasks(['done-0']),
    },
    {
      action: 'deleteTask',
      ipcMock: (fake: Harness) => fake.deleteTask,
      // It hands the failure on to its caller, unlike the two archive actions.
      run: (fake: Harness) => expect(fake.store.getState().deleteTask('done-0')).rejects.toThrow('refused'),
    },
  ])('go back with their rows when $action fails after a reload dropped to the preview', async ({ ipcMock, run }) => {
    const fake = harness();
    const { store, sharedCount } = fake;
    await store.getState().loadBoard();
    await store.getState().loadArchivedTasks();

    // Recorded here and asserted outside, since the store catches what the IPC throws.
    let heldDuringCall: { rows: number; fullyLoaded: boolean } | undefined;
    ipcMock(fake).mockImplementation(async () => {
      await store.getState().loadBoard();
      const { archivedTasks, archivedFullyLoaded } = store.getState();
      heldDuringCall = { rows: archivedTasks.length, fullyLoaded: archivedFullyLoaded };
      throw new Error('refused');
    });
    await run(fake);

    expect(heldDuringCall).toEqual({ rows: PREVIEW_LIMIT, fullyLoaded: false });
    expect(store.getState().archivedTasks).toHaveLength(DONE_COUNT);
    expect(store.getState().archivedFullyLoaded).toBe(true);
    expect(sharedCount()).toBe(3);
  });
});

describe('boardLabelUsage', () => {
  it('lists a label with only a saved color at zero, and never resets a counted one', () => {
    const usage = boardLabelUsage({
      itemLabelLists: [['bug'], undefined, null],
      olderLabelCounts: [['bug', 2], ['constructor', 1]],
      olderCountByBoard: {},
      coloredLabels: ['bug', 'unused'],
    });
    expect([...usage]).toEqual([['bug', 3], ['constructor', 1], ['unused', 0]]);
  });
});
