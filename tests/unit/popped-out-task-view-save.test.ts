/**
 * Which window saves a task's view while the task is in a window of its own (#1457). The task's
 * own window saves it, and the main window's copy is stale until that one closes. Without this the
 * main window writes its stale blob over the notes and the place the owner just left there.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/shared/types';

const setDetailViewState = vi.fn(async () => {});

(globalThis as Record<string, unknown>).window = {
  electronAPI: {
    config: {
      set: vi.fn(),
      get: async () => DEFAULT_CONFIG,
      getGlobal: async () => DEFAULT_CONFIG,
      getProjectOverrides: async () => null,
    },
    projects: { list: async () => [] },
    tasks: { getSpawnProgress: async () => ({}), setDetailViewState },
  },
};

import { taskDetailPopOutKey } from '../../src/shared/pop-out/pop-out';
import { usePopOutStore } from '../../src/renderer/stores/pop-out-store';
import { useSessionStore } from '../../src/renderer/stores/session-store';
import { setDetailViewSaveProject } from '../../src/renderer/stores/session-store/task-changes-panel-slice';

const PAST_THE_DEBOUNCE_MS = 5_000;

beforeAll(() => {
  vi.useFakeTimers();
  setDetailViewSaveProject('project-1');
});
afterAll(() => { vi.useRealTimers(); });
beforeEach(() => {
  setDetailViewState.mockClear();
  usePopOutStore.getState().setOpen([]);
});

describe('a view change in the main window', () => {
  it('is not saved while the task is in its own window, and is saved again once that window closes', () => {
    usePopOutStore.getState().setOpen([taskDetailPopOutKey('project-1', 'task-1')]);
    useSessionStore.getState().toggleChangesOpen('task-1');
    vi.advanceTimersByTime(PAST_THE_DEBOUNCE_MS);
    expect(setDetailViewState).not.toHaveBeenCalled();

    usePopOutStore.getState().setOpen([]);
    useSessionStore.getState().toggleChangesOpen('task-1');
    vi.advanceTimersByTime(PAST_THE_DEBOUNCE_MS);
    expect(setDetailViewState).toHaveBeenCalledExactlyOnceWith('task-1', expect.any(Object), 'project-1');
  });

  it('is saved for a task that is not popped out while another one is', () => {
    usePopOutStore.getState().setOpen([taskDetailPopOutKey('project-1', 'task-1')]);
    useSessionStore.getState().toggleChangesOpen('task-2');
    vi.advanceTimersByTime(PAST_THE_DEBOUNCE_MS);
    expect(setDetailViewState).toHaveBeenCalledExactlyOnceWith('task-2', expect.any(Object), 'project-1');
  });
});
