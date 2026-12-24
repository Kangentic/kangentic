/**
 * The saved place of a task's Artifacts view, read back from its detail_view_state blob (#1457).
 * What an owner loses without these: a canvas that reopens in a different fit than they left it,
 * or a blob with one bad field that costs the task its whole saved layout.
 *
 * The blob is JSON from disk, so each place is checked field by field. A place from before Fit
 * width and Fit view were two (`fitted`) is dropped, and the canvas opens in whichever fit suits it.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/shared/types';
import type { Task, TaskDetailViewState } from '../../src/shared/types';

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
      setDetailViewState: vi.fn(async () => {}),
    },
  },
};

import { useSessionStore } from '../../src/renderer/stores/session-store';

function taskWithBlob(id: string, blob: Record<string, unknown>): Task {
  return { id, detail_view_state: JSON.stringify(blob) } as unknown as Task;
}

const place = { artifactId: 'artifact-1', x: 12, y: -30, zoom: 0.5 };

beforeAll(() => { vi.useFakeTimers(); });
afterAll(() => { vi.useRealTimers(); });
beforeEach(() => {
  useSessionStore.setState({
    artifactsPlace: {},
    artifactsOpenTasks: new Set<string>(),
    artifactsSelected: {},
    changesOpenTasks: new Set<string>(),
    hydratedDetailViewTasks: new Set<string>(),
  });
});

describe('a saved Artifacts place', () => {
  it.each(['width', 'view'] as const)('keeps a fit of %s', (fit) => {
    const saved: NonNullable<TaskDetailViewState['artifactsPlace']> = { ...place, fit };
    useSessionStore.getState().hydrateDetailViewStateForTasks([taskWithBlob('task-fit', { artifactsPlace: saved })]);
    expect(useSessionStore.getState().artifactsPlace['task-fit']).toEqual(saved);
  });

  it('keeps the board whose own Fit was on, and is dropped when that is not a file name', () => {
    useSessionStore.getState().hydrateDetailViewStateForTasks([
      taskWithBlob('task-board-fit', { artifactsPlace: { ...place, fitBoard: 'boards/cart.html' } }),
      taskWithBlob('task-bad-board', { artifactsPlace: { ...place, fitBoard: 3 } }),
    ]);
    const { artifactsPlace } = useSessionStore.getState();
    expect(artifactsPlace['task-board-fit']).toEqual({ ...place, fitBoard: 'boards/cart.html' });
    expect(artifactsPlace['task-bad-board']).toBeUndefined();
  });

  it('keeps the board last fitted, and is dropped when that is not a file name', () => {
    useSessionStore.getState().hydrateDetailViewStateForTasks([
      taskWithBlob('task-board-rest', { artifactsPlace: { ...place, restBoard: 'boards/cart.html' } }),
      taskWithBlob('task-bad-rest', { artifactsPlace: { ...place, restBoard: 3 } }),
    ]);
    const { artifactsPlace } = useSessionStore.getState();
    expect(artifactsPlace['task-board-rest']).toEqual({ ...place, restBoard: 'boards/cart.html' });
    expect(artifactsPlace['task-bad-rest']).toBeUndefined();
  });

  // A board's Fit that turns on or off can leave the view exactly where it was. Unstored, the canvas
  // reopens in the fit before, or pulled back from a place past its edge.
  it.each(['fitBoard', 'restBoard'] as const)('stores a place that differs from the last one only in %s', (field) => {
    useSessionStore.getState().setArtifactsPlace('task-1', place);
    useSessionStore.getState().setArtifactsPlace('task-1', { ...place, [field]: 'boards/cart.html' });
    expect(useSessionStore.getState().artifactsPlace['task-1']).toEqual({ ...place, [field]: 'boards/cart.html' });
  });

  it('keeps a place that was in no fit', () => {
    useSessionStore.getState().hydrateDetailViewStateForTasks([taskWithBlob('task-nofit', { artifactsPlace: place })]);
    expect(useSessionStore.getState().artifactsPlace['task-nofit']).toEqual(place);
  });

  it('is dropped when it is a legacy place with fitted and no fit, and the rest of the blob still hydrates', () => {
    useSessionStore.getState().hydrateDetailViewStateForTasks([
      taskWithBlob('task-legacy', { artifactsOpen: true, artifactsSelected: 'artifact-1', changesOpen: true, artifactsPlace: { ...place, fitted: true } }),
    ]);
    const state = useSessionStore.getState();
    expect(state.artifactsPlace['task-legacy']).toBeUndefined();
    expect(state.artifactsOpenTasks.has('task-legacy')).toBe(true);
    expect(state.artifactsSelected['task-legacy']).toBe('artifact-1');
    expect(state.changesOpenTasks.has('task-legacy')).toBe(true);
  });

  it('is kept when fitted is false, since only fitted true is the old shape', () => {
    useSessionStore.getState().hydrateDetailViewStateForTasks([taskWithBlob('task-unfitted', { artifactsPlace: { ...place, fitted: false } })]);
    expect(useSessionStore.getState().artifactsPlace['task-unfitted']).toBeDefined();
  });

  it('is dropped when its fit is not one of the two, and the rest of the blob still hydrates', () => {
    useSessionStore.getState().hydrateDetailViewStateForTasks([
      taskWithBlob('task-bad-fit', { artifactsOpen: true, artifactsPlace: { ...place, fit: 'fill' } }),
    ]);
    const state = useSessionStore.getState();
    expect(state.artifactsPlace['task-bad-fit']).toBeUndefined();
    expect(state.artifactsOpenTasks.has('task-bad-fit')).toBe(true);
  });

  it('is dropped when a coordinate is not a finite number or the artifact is not named', () => {
    useSessionStore.getState().hydrateDetailViewStateForTasks([
      taskWithBlob('task-nan', { artifactsPlace: { ...place, x: null } }),
      taskWithBlob('task-string', { artifactsPlace: { ...place, zoom: '1' } }),
      taskWithBlob('task-unnamed', { artifactsPlace: { x: 1, y: 2, zoom: 1 } }),
    ]);
    expect(useSessionStore.getState().artifactsPlace).toEqual({});
  });
});
