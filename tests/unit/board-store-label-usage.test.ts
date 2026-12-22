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
  const deleteTask = vi.fn();
  vi.stubGlobal('window', {
    electronAPI: {
      tasks: {
        list: async () => structuredClone(served.open),
        listArchived: async () => structuredClone(served.done),
        listArchivedPreview: async (limit: number) => ({
          totalCount: served.done.length,
          tasks: structuredClone(served.done.slice(0, limit)),
          olderLabelCounts: [...tallyLabelUsage(served.done.slice(limit).map((task) => task.labels)).counts],
        }),
        unarchive,
        delete: deleteTask,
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
  return { served, store, sharedCount, deleteTask };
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

  it('are the same after a Done card is restored to the board', async () => {
    const { store, sharedCount } = harness();
    await store.getState().loadBoard();

    await store.getState().unarchiveTask({ id: 'done-0', targetSwimlaneId: 'lane-todo', targetPosition: 0 });
    expect(store.getState().tasks.map((task) => task.id).sort()).toEqual(['done-0', 'open']);
    expect(sharedCount()).toBe(3);
  });

  it('go back when a delete fails after the full archive loaded under it', async () => {
    const { store, sharedCount, deleteTask } = harness();
    await store.getState().loadBoard();

    // The rollback puts the preview's rows back, so the counts that go with them come too.
    deleteTask.mockImplementation(async () => {
      await store.getState().loadArchivedTasks();
      throw new Error('refused');
    });
    await store.getState().deleteArchivedTask('done-0');
    expect(store.getState().archivedTasks).toHaveLength(PREVIEW_LIMIT);
    expect(sharedCount()).toBe(3);
  });
});

describe('boardLabelUsage', () => {
  it('lists a label with only a saved color at zero, and never resets a counted one', () => {
    const usage = boardLabelUsage({
      itemLabelLists: [['bug'], undefined, null],
      olderLabelCounts: [['bug', 2], ['constructor', 1]],
      coloredLabels: ['bug', 'unused'],
    });
    expect([...usage]).toEqual([['bug', 3], ['constructor', 1], ['unused', 0]]);
  });
});
