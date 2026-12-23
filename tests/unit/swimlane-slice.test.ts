/**
 * Unit tests for the swimlane-slice Zustand slice
 * (`src/renderer/stores/board-store/swimlane-slice.ts`).
 *
 * Focus: `deleteSwimlane`'s board-profile re-read, added by the column-
 * deletion work. The main-process delete IPC prunes the deleted column out of
 * the on-disk Board Profiles as a side effect, so the renderer's cached
 * `boardProfiles` (read by `ProfilePicker` and `AdvancedOverridesSection`) is
 * stale the instant the IPC resolves. `deleteSwimlane` re-reads it via
 * `loadBoardProfiles()` so those consumers see the pruned list without a
 * manual reload.
 *
 * The slice is a Zustand `StateCreator` - a plain function of (set, get,
 * api). Driven directly via a minimal in-memory harness (the same pattern
 * used by `archived-tasks-slice.test.ts` and `board-manager-slice.test.ts`),
 * so no real board store, Electron, or DOM is required. `window.electronAPI`
 * is stubbed directly on `globalThis` (vitest's default node environment has
 * no `window`), mirroring `archived-tasks-slice.test.ts`.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { BoardProfile, Swimlane } from '../../src/shared/types';

// Hoisted store mock - vi.mock factories run before this file's other
// top-level statements, so mutable mock state must be created via vi.hoisted.
// saveBoardProfiles's failure path raises a toast; mocking the store (rather
// than driving the real one) avoids pulling in config-store's DEFAULT_CONFIG
// dependency, matching the pattern in archived-tasks-slice.test.ts.
const storeMocks = vi.hoisted(() => ({
  useToastStore: { getState: vi.fn() },
  openProjectId: 'project-open' as string | null,
  invalidateProject: vi.fn(),
}));

vi.mock('../../src/renderer/stores/toast-store', () => ({ useToastStore: storeMocks.useToastStore }));
vi.mock('../../src/renderer/stores/project-store', () => ({
  useProjectStore: {
    getState: () => ({ currentProject: storeMocks.openProjectId ? { id: storeMocks.openProjectId } : null }),
  },
}));
vi.mock('../../src/renderer/stores/project-cache', () => ({ invalidateProject: storeMocks.invalidateProject }));

const { useToastStore } = storeMocks;

// window.electronAPI stub. vitest's default (node) environment has no
// `window`, so we attach it to globalThis before importing the slice.
const swimlanesApi = {
  create: vi.fn(),
  update: vi.fn(),
  delete: vi.fn(),
  reorder: vi.fn(),
};
const boardConfigApi = {
  getBoardProfiles: vi.fn(),
  setBoardProfiles: vi.fn(),
};

(globalThis as Record<string, unknown>).window = {
  electronAPI: { swimlanes: swimlanesApi, boardConfig: boardConfigApi },
};

// Imported after the window stub so the slice module resolves it at call time.
import { createSwimlaneSlice } from '../../src/renderer/stores/board-store/swimlane-slice';
import type { SwimlaneSlice } from '../../src/renderer/stores/board-store/swimlane-slice';

// ---------------------------------------------------------------------------
// Fixture builders
// ---------------------------------------------------------------------------

function makeSwimlane(overrides: Partial<Swimlane> & Pick<Swimlane, 'id' | 'name'>): Swimlane {
  return {
    description: null,
    role: null,
    position: 0,
    color: '#3b82f6',
    icon: null,
    is_archived: false,
    is_ghost: false,
    permission_mode: null,
    auto_spawn: true,
    auto_command: null,
    plan_exit_target_id: null,
    agent_override: null,
    model_override: null,
    effort_override: null,
    handoff_context: false,
    session_target: 'main',
    session_spawn_strategy: 'create_or_resume',
    created_at: '2026-01-01T00:00:00.000Z',
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// Slice harness
// ---------------------------------------------------------------------------

function buildHarness(initial: Partial<SwimlaneSlice> = {}): { getState: () => SwimlaneSlice } {
  let state: SwimlaneSlice;

  const set = (
    updater: Partial<SwimlaneSlice> | ((previousState: SwimlaneSlice) => Partial<SwimlaneSlice>),
  ) => {
    const patch = typeof updater === 'function' ? updater(state) : updater;
    state = { ...state, ...patch };
  };

  const get = () => state;

  // StateCreator signature: (set, get, api). Only set/get are exercised by
  // deleteSwimlane, so the api position is stubbed.
  const slice = createSwimlaneSlice(set as never, get as never, {} as never);

  state = { ...slice, ...initial };

  return { getState: get };
}

let addToast: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.resetAllMocks();
  storeMocks.openProjectId = 'project-open';
  addToast = vi.fn();
  useToastStore.getState.mockReturnValue({ addToast });
});

describe('deleteSwimlane', () => {
  it('removes the deleted lane from swimlanes', async () => {
    swimlanesApi.delete.mockResolvedValueOnce(undefined);
    boardConfigApi.getBoardProfiles.mockResolvedValueOnce([]);
    const doomed = makeSwimlane({ id: 'lane-doomed', name: 'Doomed' });
    const survivor = makeSwimlane({ id: 'lane-survivor', name: 'Survivor' });
    const { getState } = buildHarness({ swimlanes: [doomed, survivor], boardProfiles: [] });

    await getState().deleteSwimlane('lane-doomed');

    expect(swimlanesApi.delete).toHaveBeenCalledWith('lane-doomed', 'project-open');
    expect(getState().swimlanes).toEqual([survivor]);
  });

  it('re-reads boardProfiles from the IPC so a stale cached entry does not survive the delete', async () => {
    // The discriminating setup: the SEEDED store value and the freshly
    // returned IPC value must DIFFER. If both were `[]` (or identical), the
    // assertion would pass whether or not the re-read actually ran.
    //
    // Red trigger: delete the `await get().loadBoardProfiles();` line from
    // swimlane-slice.ts's deleteSwimlane - the store then keeps the stale
    // profile (with the dangling column-id entry) forever, since nothing else
    // in this direct-delete path refreshes it.
    swimlanesApi.delete.mockResolvedValueOnce(undefined);
    const doomed = makeSwimlane({ id: 'lane-doomed', name: 'Doomed' });
    const staleProfile: BoardProfile = {
      id: 'profile-1',
      name: 'Heavy',
      columns: { 'lane-doomed': { modelOverride: 'opus' } },
    };
    const prunedProfile: BoardProfile = {
      id: 'profile-1',
      name: 'Heavy',
      columns: {},
    };
    // Main process prunes the on-disk copy as part of the delete; a fresh
    // getBoardProfiles() call after the delete returns the pruned version.
    boardConfigApi.getBoardProfiles.mockResolvedValueOnce([prunedProfile]);

    const { getState } = buildHarness({ swimlanes: [doomed], boardProfiles: [staleProfile] });

    await getState().deleteSwimlane('lane-doomed');

    expect(boardConfigApi.getBoardProfiles).toHaveBeenCalledOnce();
    expect(getState().boardProfiles).toEqual([prunedProfile]);
    expect(getState().boardProfiles).not.toEqual([staleProfile]);
  });

  it('re-reads boardProfiles AFTER the delete IPC resolves, not before', async () => {
    const callOrder: string[] = [];
    swimlanesApi.delete.mockImplementationOnce(async () => {
      callOrder.push('delete');
    });
    boardConfigApi.getBoardProfiles.mockImplementationOnce(async () => {
      callOrder.push('getBoardProfiles');
      return [];
    });
    const doomed = makeSwimlane({ id: 'lane-doomed', name: 'Doomed' });
    const { getState } = buildHarness({ swimlanes: [doomed], boardProfiles: [] });

    await getState().deleteSwimlane('lane-doomed');

    expect(callOrder).toEqual(['delete', 'getBoardProfiles']);
  });
});

describe('loadBoardProfiles', () => {
  const profiles: BoardProfile[] = [{ id: 'profile-1', name: 'Heavy', columns: {} }];

  it('names the open project and marks the list loaded', async () => {
    boardConfigApi.getBoardProfiles.mockResolvedValueOnce(profiles);
    const { getState } = buildHarness();
    expect(getState().boardProfilesLoaded).toBe(false);

    await getState().loadBoardProfiles();

    expect(boardConfigApi.getBoardProfiles).toHaveBeenCalledWith('project-open');
    expect(getState().boardProfiles).toEqual(profiles);
    expect(getState().boardProfilesLoaded).toBe(true);
  });

  it('drops an answer that lands after the project changed', async () => {
    boardConfigApi.getBoardProfiles.mockImplementationOnce(async () => {
      storeMocks.openProjectId = 'project-other';
      return profiles;
    });
    const { getState } = buildHarness();

    await getState().loadBoardProfiles();

    expect(getState().boardProfiles).toEqual([]);
    expect(getState().boardProfilesLoaded).toBe(false);
  });

  it('leaves the list unloaded when the read fails, so nothing edits it', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    boardConfigApi.getBoardProfiles.mockRejectedValueOnce(new Error('unreadable'));
    const { getState } = buildHarness();

    await getState().loadBoardProfiles();

    expect(getState().boardProfilesLoaded).toBe(false);
    warn.mockRestore();
  });
});

describe('saveBoardProfiles', () => {
  const openBoardProfiles: BoardProfile[] = [{ id: 'profile-open', name: 'Open board', columns: {} }];
  const otherBoardProfiles: BoardProfile[] = [{ id: 'profile-other', name: 'Other board', columns: {} }];

  it('writes to the named project and leaves the open board\'s list alone', async () => {
    boardConfigApi.setBoardProfiles.mockResolvedValueOnce(undefined);
    const { getState } = buildHarness({ boardProfiles: openBoardProfiles });

    expect(await getState().saveBoardProfiles(otherBoardProfiles, 'project-other')).toBe(true);

    expect(boardConfigApi.setBoardProfiles).toHaveBeenCalledWith(otherBoardProfiles, 'project-other');
    expect(getState().boardProfiles).toBe(openBoardProfiles);
    expect(storeMocks.invalidateProject).toHaveBeenCalledWith('project-other');
  });

  it('does not reload the open board when a write to another project fails', async () => {
    boardConfigApi.setBoardProfiles.mockRejectedValueOnce(new Error('disk full'));
    const { getState } = buildHarness({ boardProfiles: openBoardProfiles });

    expect(await getState().saveBoardProfiles(otherBoardProfiles, 'project-other')).toBe(false);

    expect(boardConfigApi.getBoardProfiles).not.toHaveBeenCalled();
    expect(getState().boardProfiles).toBe(openBoardProfiles);
    expect(storeMocks.invalidateProject).toHaveBeenCalledWith('project-other');
    expect(addToast).toHaveBeenCalledOnce();
  });

  it.each([
    ['lands', true],
    ['fails', false],
  ])('drops the cached copy of the project it saved when the user switches before the write %s', async (_label, succeeds) => {
    boardConfigApi.setBoardProfiles.mockImplementationOnce(async () => {
      storeMocks.openProjectId = 'project-other';
      if (!succeeds) throw new Error('disk full');
    });
    const { getState } = buildHarness({ boardProfiles: [] });

    expect(await getState().saveBoardProfiles(openBoardProfiles)).toBe(succeeds);

    expect(storeMocks.invalidateProject).toHaveBeenCalledWith('project-open');
    expect(boardConfigApi.getBoardProfiles).not.toHaveBeenCalled();
  });

  it('resolves true and keeps the optimistic boardProfiles on a successful write', async () => {
    // Red trigger: delete the `return true;` on the success path (or change it
    // to `return false;`) in swimlane-slice.ts - `result` below would then be
    // `undefined` or `false`, not `true`.
    boardConfigApi.setBoardProfiles.mockResolvedValueOnce(undefined);
    const profiles: BoardProfile[] = [
      { id: 'profile-1', name: 'Heavy', columns: { 'lane-1': { modelOverride: 'opus' } } },
    ];
    const { getState } = buildHarness({ boardProfiles: [] });

    const result = await getState().saveBoardProfiles(profiles);

    expect(result).toBe(true);
    expect(boardConfigApi.setBoardProfiles).toHaveBeenCalledWith(profiles, 'project-open');
    expect(storeMocks.invalidateProject).not.toHaveBeenCalled();
    expect(getState().boardProfiles).toEqual(profiles);
    expect(addToast).not.toHaveBeenCalled();
  });

  it('resolves false, reloads boardProfiles, and raises an error toast on a failed write', async () => {
    // Red trigger: delete the `return false;` in the catch (or change it to
    // `return true;`) in swimlane-slice.ts - `result` below would then be
    // `undefined` or `true`, not `false`.
    boardConfigApi.setBoardProfiles.mockRejectedValueOnce(new Error('disk full'));
    const reloadedProfiles: BoardProfile[] = [{ id: 'profile-1', name: 'Heavy', columns: {} }];
    boardConfigApi.getBoardProfiles.mockResolvedValueOnce(reloadedProfiles);
    const attemptedProfiles: BoardProfile[] = [
      { id: 'profile-1', name: 'Heavy', columns: { 'lane-1': { modelOverride: 'opus' } } },
    ];
    const { getState } = buildHarness({ boardProfiles: [] });

    const result = await getState().saveBoardProfiles(attemptedProfiles);

    expect(result).toBe(false);
    expect(boardConfigApi.getBoardProfiles).toHaveBeenCalledOnce();
    expect(getState().boardProfiles).toEqual(reloadedProfiles);
    expect(addToast).toHaveBeenCalledOnce();
    const toastArgument = addToast.mock.calls[0][0] as { message: string; variant: string };
    expect(toastArgument.variant).toBe('error');
    expect(toastArgument.message).toBe('Disk full.');
  });
});

describe('column writes and a project switch', () => {
  const firstLane = makeSwimlane({ id: 'lane-1', name: 'Doing' });
  const secondLane = makeSwimlane({ id: 'lane-2', name: 'Review', position: 1 });

  function switchProject(): void {
    storeMocks.openProjectId = 'project-other';
  }

  it.each([
    ['create', async (slice: SwimlaneSlice) => {
      swimlanesApi.create.mockImplementationOnce(async () => {
        switchProject();
        return makeSwimlane({ id: 'lane-new', name: 'New' });
      });
      await slice.createSwimlane({ name: 'New' });
    }],
    ['update', async (slice: SwimlaneSlice) => {
      swimlanesApi.update.mockImplementationOnce(async () => {
        switchProject();
        return makeSwimlane({ id: 'lane-1', name: 'Renamed' });
      });
      await slice.updateSwimlane({ id: 'lane-1', name: 'Renamed' });
    }],
    ['delete', async (slice: SwimlaneSlice) => {
      swimlanesApi.delete.mockImplementationOnce(async () => switchProject());
      await slice.deleteSwimlane('lane-1');
    }],
  ])('a %s that lands after a switch leaves the store alone and drops the written project cache', async (_label, write) => {
    const lanes = [firstLane, secondLane];
    const { getState } = buildHarness({ swimlanes: lanes });

    await write(getState());

    expect(getState().swimlanes).toBe(lanes);
    expect(storeMocks.invalidateProject).toHaveBeenCalledWith('project-open');
    // A delete that stays on its board re-reads the profiles. This one must not.
    expect(boardConfigApi.getBoardProfiles).not.toHaveBeenCalled();
  });

  it('a reorder that lands after a switch drops the written project cache and leaves the new columns', async () => {
    const newBoardLanes = [makeSwimlane({ id: 'lane-other', name: 'Other board' })];
    const { getState } = buildHarness({ swimlanes: [firstLane, secondLane] });
    swimlanesApi.reorder.mockImplementationOnce(async () => {
      switchProject();
      getState().swimlanes = newBoardLanes;
    });

    await getState().reorderSwimlanes(['lane-2', 'lane-1']);

    expect(swimlanesApi.reorder).toHaveBeenCalledWith(['lane-2', 'lane-1'], 'project-open');
    expect(getState().swimlanes).toBe(newBoardLanes);
    expect(storeMocks.invalidateProject).toHaveBeenCalledWith('project-open');
  });

  it('a reorder for a project that is not open moves nothing in the store and toasts the refusal', async () => {
    swimlanesApi.reorder.mockRejectedValueOnce(new Error('Another project was opened'));
    const lanes = [firstLane];
    const loadBoard = vi.fn(async () => undefined);
    const { getState } = buildHarness({ swimlanes: lanes, loadBoard } as Partial<SwimlaneSlice>);

    // Ids the open board does not hold, which the optimistic move cannot place.
    await getState().reorderSwimlanes(['lane-far-b', 'lane-far-a'], 'project-other');

    expect(swimlanesApi.reorder).toHaveBeenCalledWith(['lane-far-b', 'lane-far-a'], 'project-other');
    expect(getState().swimlanes).toBe(lanes);
    expect(storeMocks.invalidateProject).toHaveBeenCalledWith('project-other');
    expect(loadBoard).not.toHaveBeenCalled();
    expect(addToast).toHaveBeenCalledOnce();
  });
});
