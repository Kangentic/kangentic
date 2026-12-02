/**
 * changesSelectedGroup round-trips through the per-task detail_view_state blob
 * (task-changes-panel-slice.ts). A file selected in the Staged Changes group
 * must come back selected in that group after a restart, or the panel would
 * reopen on the unstaged copy of the same path.
 *
 * Red conditions: drop the `changesSelectedGroup` line from buildDetailViewBlob
 * and the write test loses the key; drop the `=== 'staged'` line from
 * hydrateDetailViewStateForTasks and the hydrate test fails.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/shared/types';
import type { Task, TaskDetailViewState } from '../../src/shared/types';

const setDetailViewStateMock = vi.fn(async (_taskId: string, _state: TaskDetailViewState | null, _projectId?: string | null) => {});

(globalThis as Record<string, unknown>).window = {
  electronAPI: {
    config: {
      set: vi.fn(),
      get: async () => DEFAULT_CONFIG,
      getGlobal: async () => DEFAULT_CONFIG,
      getProjectOverrides: async () => null,
    },
    projects: { list: async () => [] },
    sessions: {
      list: async () => [],
      spawn: async () => ({}),
      kill: async () => {},
      reset: async () => {},
      suspend: async () => {},
      resume: async () => ({}),
      reconcile: async () => null,
      getUsage: async () => ({}),
      getActivity: async () => ({}),
      getActivityReasons: async () => ({}),
      getEventsCache: async () => ({}),
      getFirstOutput: async () => ({}),
    },
    tasks: {
      getSpawnProgress: async () => ({}),
      setDetailViewState: setDetailViewStateMock,
    },
  },
};

import { useSessionStore } from '../../src/renderer/stores/session-store';

function makeTask(id: string, detailViewState: string | null): Task {
  return { id, detail_view_state: detailViewState } as unknown as Task;
}

function resetSliceState(): void {
  useSessionStore.setState({
    changesOpenTasks: new Set<string>(),
    changesSelectedFile: {},
    changesSelectedGroup: {},
    changesScope: {},
    changesFileTreeWidth: {},
    changesViewedFiles: {},
    changesViewMode: {},
    changesSelectedCommit: {},
    changesHistoryHeight: {},
    dividerRatio: {},
    browserOpenTasks: new Set<string>(),
    maximizedTasks: new Set<string>(),
    hydratedDetailViewTasks: new Set<string>(),
  });
  setDetailViewStateMock.mockClear();
}

beforeAll(() => {
  vi.useFakeTimers();
});

afterAll(() => {
  vi.useRealTimers();
});

describe('changesSelectedGroup - persists to and hydrates from detail_view_state', () => {
  beforeEach(() => {
    // Let saves left pending by an earlier test fire before the baseline is cleared.
    vi.advanceTimersByTime(1000);
    resetSliceState();
  });

  it('writes the staged group into the saved blob next to the selected file', () => {
    useSessionStore.getState().setChangesSelectedFile('task-group', 'src/auth.ts', 'staged');
    expect(useSessionStore.getState().changesSelectedGroup['task-group']).toBe('staged');

    vi.advanceTimersByTime(1000);

    expect(setDetailViewStateMock).toHaveBeenCalledTimes(1);
    const [taskId, blob] = setDetailViewStateMock.mock.calls[0];
    expect(taskId).toBe('task-group');
    expect(blob).toMatchObject({ changesSelectedFile: 'src/auth.ts', changesSelectedGroup: 'staged' });
  });

  it('stores no group when the file is selected with none, and drops an earlier one', () => {
    useSessionStore.getState().setChangesSelectedFile('task-group', 'src/auth.ts', 'staged');
    useSessionStore.getState().setChangesSelectedFile('task-group', 'src/auth.ts');

    expect('task-group' in useSessionStore.getState().changesSelectedGroup).toBe(false);

    vi.advanceTimersByTime(1000);

    expect(setDetailViewStateMock).toHaveBeenCalledTimes(1);
    const [, blob] = setDetailViewStateMock.mock.calls[0];
    expect(blob?.changesSelectedFile).toBe('src/auth.ts');
    expect(blob).not.toHaveProperty('changesSelectedGroup');
  });

  it('drops the group when the selection is cleared', () => {
    useSessionStore.getState().setChangesSelectedFile('task-group', 'src/auth.ts', 'staged');
    useSessionStore.getState().setChangesSelectedFile('task-group', null);

    expect('task-group' in useSessionStore.getState().changesSelectedGroup).toBe(false);
    expect('task-group' in useSessionStore.getState().changesSelectedFile).toBe(false);
  });

  it('restores a staged group from a persisted blob', () => {
    const task = makeTask(
      'task-hydrate-group',
      JSON.stringify({ changesSelectedFile: 'src/auth.ts', changesSelectedGroup: 'staged' }),
    );

    useSessionStore.getState().hydrateDetailViewStateForTasks([task]);

    expect(useSessionStore.getState().changesSelectedFile['task-hydrate-group']).toBe('src/auth.ts');
    expect(useSessionStore.getState().changesSelectedGroup['task-hydrate-group']).toBe('staged');
  });

  it('leaves the group unset when the blob omits it or carries any other value', () => {
    const omitted = makeTask('task-omitted', JSON.stringify({ changesSelectedFile: 'a.ts' }));
    const other = makeTask('task-other', JSON.stringify({ changesSelectedFile: 'b.ts', changesSelectedGroup: 'changes' }));

    useSessionStore.getState().hydrateDetailViewStateForTasks([omitted, other]);

    expect('task-omitted' in useSessionStore.getState().changesSelectedGroup).toBe(false);
    expect('task-other' in useSessionStore.getState().changesSelectedGroup).toBe(false);
  });
});
