/**
 * The automations slice names a project on its read and its write
 * (src/renderer/stores/board-store/automations-slice.ts). The late answer
 * that lands after a switch is pinned in board-store-reload-identity.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const storeMocks = vi.hoisted(() => ({
  openProjectId: 'project-open' as string | null,
  invalidateProject: vi.fn(),
}));

vi.mock('../../src/renderer/stores/project-store', () => ({
  useProjectStore: {
    getState: () => ({ currentProject: storeMocks.openProjectId ? { id: storeMocks.openProjectId } : null }),
  },
}));
vi.mock('../../src/renderer/stores/project-cache', () => ({ invalidateProject: storeMocks.invalidateProject }));

const automationsApi = {
  list: vi.fn(),
  replaceForColumn: vi.fn(),
};

(globalThis as Record<string, unknown>).window = { electronAPI: { automations: automationsApi } };

import { createAutomationsSlice } from '../../src/renderer/stores/board-store/automations-slice';
import type { AutomationsSlice } from '../../src/renderer/stores/board-store/automations-slice';

function buildSlice(): AutomationsSlice {
  let state: AutomationsSlice;
  const set = (updater: Partial<AutomationsSlice> | ((previous: AutomationsSlice) => Partial<AutomationsSlice>)) => {
    state = { ...state, ...(typeof updater === 'function' ? updater(state) : updater) };
  };
  state = createAutomationsSlice(set as never, (() => state) as never, {} as never);
  return state;
}

beforeEach(() => {
  vi.resetAllMocks();
  storeMocks.openProjectId = 'project-open';
  automationsApi.list.mockResolvedValue([]);
  automationsApi.replaceForColumn.mockResolvedValue([]);
});

describe('loadAutomations', () => {
  it('asks for the open project by id', async () => {
    await buildSlice().loadAutomations();

    expect(automationsApi.list).toHaveBeenCalledWith('project-open');
  });
});

describe('replaceAutomationsForColumn', () => {
  it('writes to the open project and reads the list again', async () => {
    await buildSlice().replaceAutomationsForColumn('lane-1', []);

    expect(automationsApi.replaceForColumn).toHaveBeenCalledWith('lane-1', [], 'project-open');
    expect(automationsApi.list).toHaveBeenCalledOnce();
    expect(storeMocks.invalidateProject).not.toHaveBeenCalled();
  });

  it('writes to a named project that is not open, drops its cached copy and reads nothing', async () => {
    await buildSlice().replaceAutomationsForColumn('lane-1', [], 'project-other');

    expect(automationsApi.replaceForColumn).toHaveBeenCalledWith('lane-1', [], 'project-other');
    expect(storeMocks.invalidateProject).toHaveBeenCalledWith('project-other');
    expect(automationsApi.list).not.toHaveBeenCalled();
  });

  it('drops the written project cache when the user switches during the write', async () => {
    automationsApi.replaceForColumn.mockImplementationOnce(async () => {
      storeMocks.openProjectId = 'project-other';
      return [];
    });

    await buildSlice().replaceAutomationsForColumn('lane-1', []);

    expect(storeMocks.invalidateProject).toHaveBeenCalledWith('project-open');
    expect(automationsApi.list).not.toHaveBeenCalled();
  });
});
