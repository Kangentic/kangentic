/**
 * Unit tests for hydrateDetailViewStateForTasks in task-changes-panel-slice.ts.
 *
 * Three behaviors pinned:
 *
 * 1. Idempotency guard (hydratedDetailViewTasks + the unseen filter):
 *    A task already in the guard set is skipped on re-hydration, so a live
 *    edit made after first hydration (e.g. the user closes the Changes panel)
 *    survives a subsequent board refresh that carries the original blob.
 *    Red condition: remove the `!alreadyHydrated.has(task.id)` predicate from
 *    the `unseen` filter and the second hydrate re-opens the panel.
 *
 * 2. Malformed-blob skip (the try/catch with continue):
 *    A task whose detail_view_state fails JSON.parse is skipped without
 *    throwing, yet is still added to hydratedDetailViewTasks so it is never
 *    retried. Valid tasks in the same batch hydrate normally.
 *    Red condition: change `continue` in the catch block to `throw` and the
 *    test fails with an exception.
 *
 * 3. changesSelectedCommit round-trips through the persisted detail_view_state
 *    blob (buildDetailViewBlob's write side, hydrateDetailViewStateForTasks's
 *    read side): setChangesSelectedCommit(id, '<oid>') schedules a debounced
 *    save whose blob carries `changesSelectedCommit: '<oid>'`; the default
 *    (null - "Uncommitted changes") is never written (mirrors
 *    changesOpen/browserOpen, which also only persist when set). Hydrating a
 *    blob with `changesSelectedCommit: '<oid>'` restores it.
 *    Red condition (write): remove the
 *    `if (selectedCommit) blob.changesSelectedCommit = selectedCommit;`
 *    line from buildDetailViewBlob and the persist test's captured blob loses
 *    the key. Red condition (read): remove the
 *    `if (blob.changesSelectedCommit !== undefined) changesSelectedCommit[task.id] = blob.changesSelectedCommit;`
 *    line from hydrateDetailViewStateForTasks and the hydrate test fails.
 *
 * All tests drive the Zustand store directly. window.electronAPI is stubbed
 * before importing the store. vi.useFakeTimers() prevents the debounced-save
 * setTimeout (triggered by setter calls like toggleChangesOpen) from
 * firing during or between tests unless a test explicitly advances timers
 * (the changesSelectedCommit persistence tests do, to flush the debounced save
 * and inspect the blob it would have sent over IPC).
 */

import { describe, it, expect, beforeAll, beforeEach, afterAll, vi } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/shared/types';
import type { Task, TaskDetailViewState } from '../../src/shared/types';

// ---------------------------------------------------------------------------
// Stub window.electronAPI before importing the store.
// hydrateDetailViewStateForTasks is synchronous and does not call any IPC,
// but the store module reads window.electronAPI at module load time.
// setDetailViewStateMock captures every debounced-save payload so the
// changesSelectedCommit persistence tests can inspect the blob that would
// have been sent to the main process.
// ---------------------------------------------------------------------------

const setDetailViewStateMock = vi.fn(async (_taskId: string, _state: TaskDetailViewState | null, _projectId?: string | null) => {});

(globalThis as Record<string, unknown>).window = {
  electronAPI: {
    config: {
      set: vi.fn(),
      get: async () => DEFAULT_CONFIG,
      getGlobal: async () => DEFAULT_CONFIG,
      getProjectOverrides: async () => null,
    },
    projects: {
      list: async () => [],
    },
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

// Import after the global stub so the store module sees the mocked window.
import { useSessionStore } from '../../src/renderer/stores/session-store';
import {
  COMPLETED_CHANGES_ENTITY_PREFIX,
  commandTerminalChangesEntityId,
} from '../../src/renderer/stores/session-store/task-changes-panel-slice';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * Build a minimal Task carrying only the two fields hydrateDetailViewStateForTasks
 * reads: `id` and `detail_view_state`. All other required Task fields are absent and
 * cast away so test construction stays concise without enumerating the full shape.
 */
function makeTask(id: string, detailViewState: string | null): Task {
  return { id, detail_view_state: detailViewState } as unknown as Task;
}

/**
 * Reset only the TaskChangesPanelSlice fields touched by these tests to their
 * initial values, preventing cross-test state leakage.
 */
function resetSliceState(): void {
  useSessionStore.setState({
    changesOpenTasks: new Set<string>(),
    changesSelectedFile: {},
    changesScope: {},
    changesFileTreeWidth: {},
    changesViewedFiles: {},
    changesViewMode: {},
    changesSelectedCommit: {},
    changesHistoryHeight: {},
    dividerRatio: {},
    browserOpenTasks: new Set<string>(),
    browserHeldTasks: new Set<string>(),
    artifactsOpenTasks: new Set<string>(),
    artifactsSelected: {},
    artifactsLink: {},
    artifactsPlace: {},
    maximizedTasks: new Set<string>(),
    hydratedDetailViewTasks: new Set<string>(),
  });
  setDetailViewStateMock.mockClear();
}

// ---------------------------------------------------------------------------
// Fake timers for the whole file.
//
// toggleChangesOpen calls scheduleDetailViewSave which enqueues a setTimeout.
// With fake timers the callback never fires mid-test, preventing the debounced
// IPC write from racing with store assertions.
// ---------------------------------------------------------------------------

beforeAll(() => {
  vi.useFakeTimers();
});

afterAll(() => {
  vi.useRealTimers();
});

// ---------------------------------------------------------------------------
// An agent's first save opens the Artifacts view (openArtifacts)
// ---------------------------------------------------------------------------

describe('openArtifacts', () => {
  beforeEach(() => {
    resetSliceState();
  });

  it('opens on the artifact, holds the Browser pane, closes Changes, and saves under the task\'s project', () => {
    useSessionStore.getState().hydrateDetailViewStateForTasks([
      makeTask('task-a', JSON.stringify({ dividerRatio: 0.4, changesOpen: true, browserOpen: true })),
    ]);
    useSessionStore.getState().openArtifacts('task-a', 'art-1', 'project-other');

    const state = useSessionStore.getState();
    expect(state.artifactsOpenTasks.has('task-a')).toBe(true);
    expect(state.changesOpenTasks.has('task-a')).toBe(false);
    expect(state.browserOpenTasks.has('task-a')).toBe(false);
    expect(state.browserHeldTasks.has('task-a')).toBe(true);
    vi.runAllTimers();
    expect(setDetailViewStateMock).toHaveBeenCalledTimes(1);
    expect(setDetailViewStateMock).toHaveBeenCalledWith('task-a', { dividerRatio: 0.4, artifactsOpen: true, artifactsSelected: 'art-1' }, 'project-other');
  });

  it('saves nothing for a task no board has loaded, whose state only the database holds', () => {
    useSessionStore.getState().openArtifacts('task-far', 'art-1', 'project-other');
    vi.runAllTimers();
    expect(setDetailViewStateMock).not.toHaveBeenCalled();

    // The board loads later. Its saved state fills in around the open view.
    useSessionStore.getState().hydrateDetailViewStateForTasks([
      makeTask('task-far', JSON.stringify({ dividerRatio: 0.3, artifactsOpen: true, artifactsSelected: 'art-1' })),
    ]);
    expect(useSessionStore.getState().artifactsOpenTasks.has('task-far')).toBe(true);
    expect(useSessionStore.getState().dividerRatio['task-far']).toBe(0.3);
  });
});

// ---------------------------------------------------------------------------
// A move between two agent columns closes the view (closeArtifacts)
// ---------------------------------------------------------------------------

describe('closeArtifacts', () => {
  beforeEach(() => {
    resetSliceState();
  });

  it('closes the view, keeps the open artifact, and saves nothing, since main cleared the saved flag', () => {
    useSessionStore.getState().hydrateDetailViewStateForTasks([
      makeTask('task-a', JSON.stringify({ artifactsOpen: true, artifactsSelected: 'art-1' })),
    ]);
    useSessionStore.getState().closeArtifacts('task-a', 'project-other');

    expect(useSessionStore.getState().artifactsOpenTasks.has('task-a')).toBe(false);
    expect(useSessionStore.getState().artifactsSelected['task-a']).toBe('art-1');
    vi.runAllTimers();
    expect(setDetailViewStateMock).not.toHaveBeenCalled();
  });

  it('replaces a save still waiting that says open', () => {
    useSessionStore.getState().hydrateDetailViewStateForTasks([makeTask('task-a', null)]);
    useSessionStore.getState().openArtifacts('task-a', 'art-1', 'project-other');
    useSessionStore.getState().closeArtifacts('task-a', 'project-other');
    vi.runAllTimers();
    expect(setDetailViewStateMock).toHaveBeenCalledTimes(1);
    expect(setDetailViewStateMock).toHaveBeenCalledWith('task-a', { artifactsSelected: 'art-1' }, 'project-other');
  });

  it('does nothing for a task whose view is not open, or that no board has loaded', () => {
    const before = useSessionStore.getState().artifactsOpenTasks;
    useSessionStore.getState().closeArtifacts('task-far', 'project-other');
    vi.runAllTimers();
    expect(useSessionStore.getState().artifactsOpenTasks).toBe(before);
    expect(setDetailViewStateMock).not.toHaveBeenCalled();
  });

  it('saves the view closed again when a save saying open is on its way and main has not answered', async () => {
    let answerFirstSave: () => void = () => {};
    setDetailViewStateMock.mockImplementationOnce(() => new Promise<void>((resolve) => { answerFirstSave = resolve; }));
    useSessionStore.getState().hydrateDetailViewStateForTasks([makeTask('task-a', null)]);
    useSessionStore.getState().openArtifacts('task-a', 'art-1', 'project-other');
    vi.runAllTimers();
    expect(setDetailViewStateMock).toHaveBeenCalledTimes(1);
    expect(setDetailViewStateMock.mock.calls[0][1]).toEqual({ artifactsOpen: true, artifactsSelected: 'art-1' });

    // Main cleared the flag for the move, and this window's first save is still unanswered.
    useSessionStore.getState().closeArtifacts('task-a', 'project-other');
    vi.runAllTimers();

    expect(setDetailViewStateMock).toHaveBeenCalledTimes(2);
    expect(setDetailViewStateMock).toHaveBeenLastCalledWith('task-a', { artifactsSelected: 'art-1' }, 'project-other');

    answerFirstSave();
    await vi.runAllTimersAsync();
  });

  it('saves nothing more once the earlier save has been answered', async () => {
    useSessionStore.getState().hydrateDetailViewStateForTasks([makeTask('task-a', null)]);
    useSessionStore.getState().openArtifacts('task-a', 'art-1', 'project-other');
    await vi.runAllTimersAsync();
    expect(setDetailViewStateMock).toHaveBeenCalledTimes(1);

    useSessionStore.getState().closeArtifacts('task-a', 'project-other');
    await vi.runAllTimersAsync();
    expect(setDetailViewStateMock).toHaveBeenCalledTimes(1);
  });
});

// ---------------------------------------------------------------------------
// A link being opened in the Artifacts view (artifactsLink, #1470). It is
// per task, session only, and each way the person or an agent moves the view
// away from it ends it for that task alone.
// Red condition: drop the setArtifactsLink(taskId, null) call from any one of
// toggleArtifactsOpen, openArtifacts, closeArtifacts or setArtifactsSelected,
// or the artifactsLink line from reloadDetailViewState, and its case fails.
// Moving the setArtifactsSelected clear below its unchanged check fails the
// null-to-null case.
// ---------------------------------------------------------------------------

describe('artifactsLink - ended per task by each way out, never saved', () => {
  const LINK_A = 'https://example.com/first';
  const LINK_B = 'https://example.com/second';

  beforeEach(() => {
    vi.advanceTimersByTime(1000);
    resetSliceState();
  });

  const ways: Array<[string, () => void]> = [
    ['toggling the view', () => useSessionStore.getState().toggleArtifactsOpen('task-a')],
    ['an agent opening the view on a task whose view was closed', () => useSessionStore.getState().openArtifacts('task-a', 'art-1')],
    ['closing the view', () => {
      useSessionStore.getState().openArtifacts('task-a', 'art-1');
      useSessionStore.getState().setArtifactsLink('task-a', LINK_A);
      useSessionStore.getState().closeArtifacts('task-a');
    }],
    ['Back with the selection already empty (null to null)', () => useSessionStore.getState().setArtifactsSelected('task-a', null)],
    ['picking another artifact', () => useSessionStore.getState().setArtifactsSelected('task-a', 'art-2')],
    ['forgetting the task', () => useSessionStore.getState().reloadDetailViewState('task-a', null)],
  ];

  it.each(ways)('%s ends that task\'s link and leaves another task\'s link', (_label, way) => {
    useSessionStore.getState().setArtifactsLink('task-a', LINK_A);
    useSessionStore.getState().setArtifactsLink('task-b', LINK_B);

    way();

    expect(useSessionStore.getState().artifactsLink['task-a']).toBeUndefined();
    expect(useSessionStore.getState().artifactsLink['task-b']).toBe(LINK_B);
  });

  it('setting the same link again changes no state', () => {
    useSessionStore.getState().setArtifactsLink('task-a', LINK_A);
    const before = useSessionStore.getState().artifactsLink;
    useSessionStore.getState().setArtifactsLink('task-a', LINK_A);
    expect(useSessionStore.getState().artifactsLink).toBe(before);
  });

  it('is never written to the saved detail view state', () => {
    useSessionStore.getState().hydrateDetailViewStateForTasks([makeTask('task-a', null)]);
    useSessionStore.getState().setArtifactsLink('task-a', LINK_A);
    useSessionStore.getState().setArtifactsPlace('task-a', { artifactId: 'art-1', x: 1, y: 2, zoom: 1 });
    vi.advanceTimersByTime(1000);

    expect(setDetailViewStateMock).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(setDetailViewStateMock.mock.calls[0][1])).not.toContain('example.com');
  });
});

// ---------------------------------------------------------------------------
// Text typed in an artifact's view and not sent (setArtifactsTyped)
// ---------------------------------------------------------------------------

describe('setArtifactsTyped', () => {
  const typedMessage = { message: 'hello', markText: '', editing: null };
  const typedMark = { message: '', markText: 'a note', editing: null };
  const cleared = { message: '', markText: '', editing: null };

  beforeEach(() => {
    resetSliceState();
    useSessionStore.setState({ artifactsTyped: {} });
  });

  it('keeps each artifact\'s text apart within one task', () => {
    useSessionStore.getState().setArtifactsTyped('task-a', 'art-1', typedMessage, 'project-a');
    useSessionStore.getState().setArtifactsTyped('task-a', 'art-2', typedMark, 'project-a');
    useSessionStore.getState().setArtifactsTyped('task-a', 'art-1', { ...typedMessage, message: 'hello again' }, 'project-a');

    expect(useSessionStore.getState().artifactsTyped['task-a']).toEqual({
      'art-1': { ...typedMessage, message: 'hello again' },
      'art-2': typedMark,
    });
  });

  it('drops only the artifact whose text was emptied', () => {
    useSessionStore.getState().setArtifactsTyped('task-a', 'art-1', typedMessage, 'project-a');
    useSessionStore.getState().setArtifactsTyped('task-a', 'art-2', typedMark, 'project-a');
    useSessionStore.getState().setArtifactsTyped('task-a', 'art-1', cleared, 'project-a');

    expect(useSessionStore.getState().artifactsTyped['task-a']).toEqual({ 'art-2': typedMark });
  });

  it('changes no state when empty text arrives for an artifact with no entry', () => {
    useSessionStore.getState().setArtifactsTyped('task-a', 'art-2', typedMark, 'project-a');
    const before = useSessionStore.getState().artifactsTyped;
    useSessionStore.getState().setArtifactsTyped('task-a', 'art-1', cleared, 'project-a');

    expect(useSessionStore.getState().artifactsTyped).toBe(before);
  });

  // A message half typed was gone after a restart, while the notes beside it came back.
  it('saves what is typed with the task, and a restart brings it back', () => {
    useSessionStore.getState().hydrateDetailViewStateForTasks([makeTask('task-a', null)]);
    const reopened = { message: 'hello', markText: '', editing: { noteId: 'note-1', text: 'half a no' } };
    useSessionStore.getState().setArtifactsTyped('task-a', 'art-1', reopened, 'project-a');
    vi.runAllTimers();
    expect(setDetailViewStateMock).toHaveBeenLastCalledWith('task-a', { artifactsTyped: { 'art-1': reopened } }, 'project-a');
    const saved = JSON.stringify(setDetailViewStateMock.mock.lastCall?.[1]);

    resetSliceState();
    useSessionStore.setState({ artifactsTyped: {} });
    useSessionStore.getState().hydrateDetailViewStateForTasks([makeTask('task-a', saved)]);
    expect(useSessionStore.getState().artifactsTyped['task-a']).toEqual({ 'art-1': reopened });
  });

  it('reads back only text from a damaged save', () => {
    useSessionStore.getState().hydrateDetailViewStateForTasks([
      makeTask('task-a', JSON.stringify({ artifactsTyped: { 'art-1': { message: 4, markText: 'kept', editing: { noteId: 1 } }, 'art-2': null, 'art-3': {} } })),
    ]);
    expect(useSessionStore.getState().artifactsTyped['task-a']).toEqual({ 'art-1': { message: '', markText: 'kept', editing: null } });
  });
});

// ---------------------------------------------------------------------------
// Behavior 1: Idempotency guard
// ---------------------------------------------------------------------------

describe('hydrateDetailViewStateForTasks - idempotency guard', () => {
  beforeEach(resetSliceState);

  it('opens the Changes panel on first hydration when the blob has changesOpen: true', () => {
    const task = makeTask('task-1', JSON.stringify({ changesOpen: true }));

    useSessionStore.getState().hydrateDetailViewStateForTasks([task]);

    expect(useSessionStore.getState().changesOpenTasks.has('task-1')).toBe(true);
  });

  it('does not re-open the Changes panel after a live toggle-close, even with the same blob on re-hydration', () => {
    // Arrange: first hydration plants the blob, opening the Changes panel.
    const task = makeTask('task-1', JSON.stringify({ changesOpen: true }));
    useSessionStore.getState().hydrateDetailViewStateForTasks([task]);
    expect(useSessionStore.getState().changesOpenTasks.has('task-1')).toBe(true);

    // Act: user closes the panel (live edit recorded in store).
    useSessionStore.getState().toggleChangesOpen('task-1');
    expect(useSessionStore.getState().changesOpenTasks.has('task-1')).toBe(false);

    // Act: board refresh fires hydrateDetailViewStateForTasks again with the same blob.
    // The guard (hydratedDetailViewTasks already contains task-1) must prevent
    // re-hydration from clobbering the live edit.
    useSessionStore.getState().hydrateDetailViewStateForTasks([task]);

    // Assert: the live edit (panel closed) survives.
    expect(useSessionStore.getState().changesOpenTasks.has('task-1')).toBe(false);
  });

  it('marks every newly-seen task hydrated regardless of whether it has a blob', () => {
    const taskWithBlob = makeTask('task-blob', JSON.stringify({ changesOpen: true }));
    const taskNullBlob = makeTask('task-null', null);

    useSessionStore.getState().hydrateDetailViewStateForTasks([taskWithBlob, taskNullBlob]);

    const hydrated = useSessionStore.getState().hydratedDetailViewTasks;
    expect(hydrated.has('task-blob')).toBe(true);
    expect(hydrated.has('task-null')).toBe(true);
  });

  it('returns immediately without mutating state when all tasks are already hydrated', () => {
    const task = makeTask('task-1', JSON.stringify({ changesOpen: true }));

    // Seed the guard set directly so the task appears already hydrated.
    useSessionStore.setState({
      hydratedDetailViewTasks: new Set<string>(['task-1']),
    });

    // Capture current state references.
    const stateBeforeRef = useSessionStore.getState();
    const hydratedBefore = stateBeforeRef.hydratedDetailViewTasks;
    const changesOpenBefore = stateBeforeRef.changesOpenTasks;

    useSessionStore.getState().hydrateDetailViewStateForTasks([task]);

    // The guard must have returned early: changesOpenTasks unchanged (blob NOT applied),
    // and the hydratedDetailViewTasks reference is the same Set (no setState call).
    const stateAfter = useSessionStore.getState();
    expect(stateAfter.changesOpenTasks).toBe(changesOpenBefore);
    expect(stateAfter.hydratedDetailViewTasks).toBe(hydratedBefore);
  });
});

// ---------------------------------------------------------------------------
// Behavior 2: Malformed-blob skip
// ---------------------------------------------------------------------------

describe('hydrateDetailViewStateForTasks - malformed-blob skip', () => {
  beforeEach(resetSliceState);

  it('does not throw when a task carries an invalid JSON blob', () => {
    const task = makeTask('task-bad', 'not-json');

    expect(() => {
      useSessionStore.getState().hydrateDetailViewStateForTasks([task]);
    }).not.toThrow();
  });

  it('hydrates the valid task and skips the malformed one in the same batch', () => {
    const malformedTask = makeTask('task-bad', 'not-json');
    const validTask = makeTask('task-good', JSON.stringify({ dividerRatio: 0.6 }));

    expect(() => {
      useSessionStore.getState().hydrateDetailViewStateForTasks([malformedTask, validTask]);
    }).not.toThrow();

    const state = useSessionStore.getState();

    // Valid task hydrated: dividerRatio is set.
    expect(state.dividerRatio['task-good']).toBe(0.6);

    // Malformed task produced no state change (blob was skipped via continue).
    expect(state.dividerRatio['task-bad']).toBeUndefined();
  });

  it('adds both the malformed and the valid task to hydratedDetailViewTasks', () => {
    // The guard must mark the malformed task hydrated so it is never retried,
    // even though its blob was skipped by the catch/continue branch.
    const malformedTask = makeTask('task-bad', 'not-json');
    const validTask = makeTask('task-good', JSON.stringify({ dividerRatio: 0.6 }));

    useSessionStore.getState().hydrateDetailViewStateForTasks([malformedTask, validTask]);

    const hydrated = useSessionStore.getState().hydratedDetailViewTasks;
    expect(hydrated.has('task-bad')).toBe(true);
    expect(hydrated.has('task-good')).toBe(true);
  });

  it('does not retry a malformed-blob task on subsequent hydration calls', () => {
    const malformedTask = makeTask('task-bad', 'not-json');

    // First call: blob skipped, task marked hydrated.
    useSessionStore.getState().hydrateDetailViewStateForTasks([malformedTask]);
    expect(useSessionStore.getState().hydratedDetailViewTasks.has('task-bad')).toBe(true);

    // Capture the Set reference after the first call.
    const hydratedAfterFirst = useSessionStore.getState().hydratedDetailViewTasks;

    // Second call: task already in the guard set, so the function must return
    // early (unseen is empty) without calling setState again.
    useSessionStore.getState().hydrateDetailViewStateForTasks([malformedTask]);

    // Same reference means no new setState was issued for the malformed task.
    expect(useSessionStore.getState().hydratedDetailViewTasks).toBe(hydratedAfterFirst);
  });
});

// ---------------------------------------------------------------------------
// Behavior 3: changesSelectedCommit round-trips through the persisted blob
// ---------------------------------------------------------------------------

describe('changesSelectedCommit - persists to and hydrates from detail_view_state', () => {
  beforeEach(() => {
    // Flush any debounced saves left pending by earlier tests first: the
    // save-scheduling maps in task-changes-panel-slice.ts (detailViewPendingSaves /
    // detailViewSaveTimers) are module-scope singletons, not part of the
    // Zustand store state resetSliceState clears, so a stray timer from an
    // earlier describe block (e.g. toggleChangesOpen('task-1')) would
    // otherwise fire alongside this test's own save and inflate the call
    // count. Advancing first lets it fire and clear itself; resetSliceState's
    // trailing mockClear() then establishes a clean baseline for this test.
    vi.advanceTimersByTime(1000);
    resetSliceState();
  });

  it('persists changesSelectedCommit into the saved blob after setChangesSelectedCommit(id, oid)', () => {
    useSessionStore.getState().setChangesSelectedCommit('task-commit', 'a1b2c3d');

    // Flush the debounced save (500ms in the real slice); advance well past it.
    vi.advanceTimersByTime(1000);

    expect(setDetailViewStateMock).toHaveBeenCalledTimes(1);
    const [taskId, blob] = setDetailViewStateMock.mock.calls[0];
    expect(taskId).toBe('task-commit');
    expect(blob).toMatchObject({ changesSelectedCommit: 'a1b2c3d' });
  });

  it('does not persist changesSelectedCommit when set to null (Uncommitted changes, the default)', () => {
    useSessionStore.getState().setChangesSelectedCommit('task-uncommitted', null);

    vi.advanceTimersByTime(1000);

    expect(setDetailViewStateMock).toHaveBeenCalledTimes(1);
    const [, blob] = setDetailViewStateMock.mock.calls[0];
    expect(blob?.changesSelectedCommit).toBeUndefined();
  });

  it('hydrates changesSelectedCommit from a persisted blob back into the store', () => {
    const task = makeTask('task-hydrate-commit', JSON.stringify({ changesSelectedCommit: 'a1b2c3d' }));

    useSessionStore.getState().hydrateDetailViewStateForTasks([task]);

    expect(useSessionStore.getState().changesSelectedCommit['task-hydrate-commit']).toBe('a1b2c3d');
  });

  it('leaves changesSelectedCommit unset when the persisted blob omits it (Uncommitted stays the effective default)', () => {
    const task = makeTask('task-hydrate-default', JSON.stringify({ dividerRatio: 0.5 }));

    useSessionStore.getState().hydrateDetailViewStateForTasks([task]);

    expect(useSessionStore.getState().changesSelectedCommit['task-hydrate-default']).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// The Artifacts view's open state and picked artifact round-trip through the
// persisted blob (#1370), like browserOpen: written only when set, restored by
// hydration.
// Red condition: drop either artifacts line from buildDetailViewBlob or from
// hydrateDetailViewStateForTasks and the matching test fails.
// ---------------------------------------------------------------------------

describe('artifactsOpen and artifactsSelected - persist to and hydrate from detail_view_state', () => {
  beforeEach(() => {
    vi.advanceTimersByTime(1000);
    resetSliceState();
  });

  it('persists artifactsOpen and the selected artifact id into the saved blob', () => {
    useSessionStore.getState().toggleArtifactsOpen('task-art');
    useSessionStore.getState().setArtifactsSelected('task-art', 'artifact-7');

    vi.advanceTimersByTime(1000);

    expect(setDetailViewStateMock).toHaveBeenCalledTimes(1);
    const [taskId, blob] = setDetailViewStateMock.mock.calls[0];
    expect(taskId).toBe('task-art');
    expect(blob).toMatchObject({ artifactsOpen: true, artifactsSelected: 'artifact-7' });
  });

  it('writes neither key once the view is closed and the selection cleared', () => {
    useSessionStore.getState().toggleArtifactsOpen('task-art');
    useSessionStore.getState().setArtifactsSelected('task-art', 'artifact-7');
    useSessionStore.getState().toggleArtifactsOpen('task-art');
    useSessionStore.getState().setArtifactsSelected('task-art', null);

    vi.advanceTimersByTime(1000);

    const [, blob] = setDetailViewStateMock.mock.calls[0];
    expect(blob).not.toHaveProperty('artifactsOpen');
    expect(blob).not.toHaveProperty('artifactsSelected');
    expect('task-art' in useSessionStore.getState().artifactsSelected).toBe(false);
  });

  it('hydrates both back into the store from a persisted blob', () => {
    const task = makeTask('task-art-hydrate', JSON.stringify({ artifactsOpen: true, artifactsSelected: 'artifact-7' }));

    useSessionStore.getState().hydrateDetailViewStateForTasks([task]);

    const state = useSessionStore.getState();
    expect(state.artifactsOpenTasks.has('task-art-hydrate')).toBe(true);
    expect(state.artifactsSelected['task-art-hydrate']).toBe('artifact-7');
  });
});

// ---------------------------------------------------------------------------
// History's open state is one remembered choice for every task (AppConfig
// changesHistoryOpen), no longer per task. A blob written before carries
// changesHistoryCollapsed (or, older, changesHistoryOpen); hydrating it must
// restore no per-task fold, and the next save must not write the key back.
// Red condition: restore the hydration line or the blob write, and the two
// assertions below fail.
// ---------------------------------------------------------------------------

describe('retired per-task History fold - ignored on hydrate, never written back', () => {
  beforeEach(() => {
    vi.advanceTimersByTime(1000);
    resetSliceState();
  });

  it('hydrates a blob with the retired keys and writes neither back on the next save', () => {
    const task = makeTask('task-retired-fold', JSON.stringify({ changesHistoryCollapsed: true, changesHistoryOpen: true, dividerRatio: 0.5 }));

    useSessionStore.getState().hydrateDetailViewStateForTasks([task]);
    expect('changesHistoryCollapsed' in useSessionStore.getState()).toBe(false);

    useSessionStore.getState().setChangesHistoryHeight('task-retired-fold', 240);
    vi.advanceTimersByTime(1000);

    expect(setDetailViewStateMock).toHaveBeenCalledTimes(1);
    const [, blob] = setDetailViewStateMock.mock.calls[0];
    expect(blob).toMatchObject({ dividerRatio: 0.5, changesHistoryHeight: 240 });
    expect(blob).not.toHaveProperty('changesHistoryCollapsed');
    expect(blob).not.toHaveProperty('changesHistoryOpen');
  });
});

// ---------------------------------------------------------------------------
// setChangesFileTreeWidth / setChangesHistoryHeight: `null` CLEARS the stored
// value (backs double-click-to-reset on the two resizers) rather than storing
// it. Both setters destructure the taskId key out of the record when the
// argument is null, so the key is DELETED, not set to null - buildDetailViewBlob
// writes the key only when `!== undefined`, so a stored `null` would still
// (wrongly) persist into the blob.
// Red condition: stop special-casing `null` in either setter (store it as a
// value like every other branch does) and the corresponding key-absence and
// blob-omission assertions below fail.
// ---------------------------------------------------------------------------

describe('setChangesFileTreeWidth - null clears the stored width', () => {
  beforeEach(() => {
    // Flush any debounced saves left pending by earlier tests (see the
    // changesSelectedCommit block's comment for why this is needed).
    vi.advanceTimersByTime(1000);
    resetSliceState();
  });

  it('removes the taskId key from changesFileTreeWidth when set to null after being set to a number', () => {
    useSessionStore.getState().setChangesFileTreeWidth('task-tree-width', 300);
    expect(useSessionStore.getState().changesFileTreeWidth['task-tree-width']).toBe(300);

    useSessionStore.getState().setChangesFileTreeWidth('task-tree-width', null);

    expect('task-tree-width' in useSessionStore.getState().changesFileTreeWidth).toBe(false);
  });

  it('omits changesFileTreeWidth from the persisted blob after being cleared to null', () => {
    useSessionStore.getState().setChangesFileTreeWidth('task-tree-width', 300);
    useSessionStore.getState().setChangesFileTreeWidth('task-tree-width', null);

    vi.advanceTimersByTime(1000);

    // Both setter calls coalesce into one debounced save carrying the final state.
    expect(setDetailViewStateMock).toHaveBeenCalledTimes(1);
    const [, blob] = setDetailViewStateMock.mock.calls[0];
    expect(blob?.changesFileTreeWidth).toBeUndefined();
  });
});

describe('setChangesHistoryHeight - null clears the stored height', () => {
  beforeEach(() => {
    vi.advanceTimersByTime(1000);
    resetSliceState();
  });

  it('removes the taskId key from changesHistoryHeight when set to null after being set to a number', () => {
    useSessionStore.getState().setChangesHistoryHeight('task-history-height', 240);
    expect(useSessionStore.getState().changesHistoryHeight['task-history-height']).toBe(240);

    useSessionStore.getState().setChangesHistoryHeight('task-history-height', null);

    expect('task-history-height' in useSessionStore.getState().changesHistoryHeight).toBe(false);
  });

  it('omits changesHistoryHeight from the persisted blob after being cleared to null', () => {
    useSessionStore.getState().setChangesHistoryHeight('task-history-height', 240);
    useSessionStore.getState().setChangesHistoryHeight('task-history-height', null);

    vi.advanceTimersByTime(1000);

    expect(setDetailViewStateMock).toHaveBeenCalledTimes(1);
    const [, blob] = setDetailViewStateMock.mock.calls[0];
    expect(blob?.changesHistoryHeight).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// Behavior 4: a Command Terminal window's entity id is excluded from
// detail_view_state persistence, the same as the old shared 'command-terminal'
// sentinel was. Each window gets its own id, by project and slot, via
// commandTerminalChangesEntityId (e.g. 'command-terminal::proj-a::slot-1'), so the
// exclusion check must recognize the whole family, not just the single old literal.
// Red condition: revert isNonTaskDetailViewId to a bare
// `NON_TASK_DETAIL_VIEW_IDS.has(taskId)` (no Command Terminal check) and this test
// fails - the window's id no longer matches, so scheduleDetailViewSave stops
// skipping it and setDetailViewStateMock is called twice instead of once.
//
// The second test below pins the OTHER branch of isNonTaskDetailViewId's OR: the
// fixed-literal NON_TASK_DETAIL_VIEW_IDS.has(entityId) set (the create dialogs and
// the Edit Columns dialog), which the first test does not exercise.
// Red condition: drop 'board-manager-dialog' from NON_TASK_DETAIL_VIEW_IDS (or
// break the `||` into only the startsWith check) and this test fails -
// scheduleDetailViewSave stops skipping the sentinel id and setDetailViewStateMock
// is called twice instead of once.
// ---------------------------------------------------------------------------

describe('commandTerminalChangesEntityId - excluded from detail_view_state persistence', () => {
  beforeEach(() => {
    vi.advanceTimersByTime(1000);
    resetSliceState();
  });

  it('does not schedule a setDetailViewState save for a Command Terminal id, but does for a real task id', () => {
    const slotOneEntityId = commandTerminalChangesEntityId('proj-a', 'slot-1');
    const slotTwoEntityId = commandTerminalChangesEntityId('proj-a', 'slot-2');

    useSessionStore.getState().toggleChangesOpen(slotOneEntityId);
    useSessionStore.getState().toggleChangesOpen(slotTwoEntityId);
    useSessionStore.getState().toggleChangesOpen('task-1');

    vi.advanceTimersByTime(1000);

    expect(setDetailViewStateMock).toHaveBeenCalledTimes(1);
    const [taskId] = setDetailViewStateMock.mock.calls[0];
    expect(taskId).toBe('task-1');
  });

  it('does not schedule a setDetailViewState save for a fixed sentinel id (board-manager-dialog), but does for a real task id', () => {
    useSessionStore.getState().toggleChangesOpen('board-manager-dialog');
    useSessionStore.getState().toggleChangesOpen('task-1');

    vi.advanceTimersByTime(1000);

    expect(setDetailViewStateMock).toHaveBeenCalledTimes(1);
    const [taskId] = setDetailViewStateMock.mock.calls[0];
    expect(taskId).toBe('task-1');
  });
});

// ---------------------------------------------------------------------------
// Behavior 5: the prefixed entity ids of a task's OTHER Changes hosts are
// excluded from detail_view_state persistence too. The standalone dialog
// (`dialog-<id>`), the detached window (`popout-<id>`) and a completed task's
// Changes tab (`completed-<id>`, built from the exported
// COMPLETED_CHANGES_ENTITY_PREFIX) all share the Changes-panel setters but name
// no `tasks` row, so a save would be an IPC write whose UPDATE matches nothing.
// Each id is driven through three different setters, each of which ends in
// scheduleDetailViewSave, so the exclusion is pinned at its one chokepoint
// rather than at one call site. The store state still updates for the excluded
// id (its state lives for the session): that assertion is what stops the test
// passing because a setter silently no-oped.
// Red condition: drop 'dialog-', 'popout-' and COMPLETED_CHANGES_ENTITY_PREFIX
// from NON_TASK_DETAIL_VIEW_PREFIXES and every excluded-id case fails -
// setDetailViewStateMock is called twice instead of once.
// ---------------------------------------------------------------------------

describe('prefixed Changes host entity ids - excluded from detail_view_state persistence', () => {
  beforeEach(() => {
    vi.advanceTimersByTime(1000);
    resetSliceState();
  });

  const excludedEntityIds: Array<[string, string]> = [
    ['completed- prefix (COMPLETED_CHANGES_ENTITY_PREFIX)', `${COMPLETED_CHANGES_ENTITY_PREFIX}task-1`],
    ['popout- prefix', 'popout-task-1'],
    ['dialog- prefix', 'dialog-task-1'],
  ];

  interface ChangesSetterCase {
    name: string;
    apply: (entityId: string) => void;
    appliedToStore: (entityId: string) => boolean;
  }

  const changesSetterCases: ChangesSetterCase[] = [
    {
      name: 'toggleChangesOpen',
      apply: (entityId) => useSessionStore.getState().toggleChangesOpen(entityId),
      appliedToStore: (entityId) => useSessionStore.getState().changesOpenTasks.has(entityId),
    },
    {
      name: 'setChangesSelectedCommit',
      apply: (entityId) => useSessionStore.getState().setChangesSelectedCommit(entityId, 'a1b2c3d'),
      appliedToStore: (entityId) => useSessionStore.getState().changesSelectedCommit[entityId] === 'a1b2c3d',
    },
    {
      name: 'setChangesHistoryHeight',
      apply: (entityId) => useSessionStore.getState().setChangesHistoryHeight(entityId, 240),
      appliedToStore: (entityId) => useSessionStore.getState().changesHistoryHeight[entityId] === 240,
    },
  ];

  describe.each(excludedEntityIds)('%s', (_label, excludedEntityId) => {
    it.each(changesSetterCases)(
      '$name does not schedule a setDetailViewState save for the prefixed id, but does for a real task id',
      ({ apply, appliedToStore }) => {
        apply(excludedEntityId);
        apply('task-1');

        // The excluded id's state is kept for the session; only its save is skipped.
        expect(appliedToStore(excludedEntityId)).toBe(true);

        vi.advanceTimersByTime(1000);

        expect(setDetailViewStateMock).toHaveBeenCalledTimes(1);
        const [taskId] = setDetailViewStateMock.mock.calls[0];
        expect(taskId).toBe('task-1');
      },
    );
  });

  it('matches the prefixes at the START of the id only, so a real task id that merely contains one still persists', () => {
    const containsAPrefixMidId = ['task-popout-1', 'task-dialog-1', `task-${COMPLETED_CHANGES_ENTITY_PREFIX}1`];
    for (const taskId of containsAPrefixMidId) {
      useSessionStore.getState().toggleChangesOpen(taskId);
    }

    vi.advanceTimersByTime(1000);

    const savedTaskIds = setDetailViewStateMock.mock.calls.map(([taskId]) => taskId).sort();
    expect(savedTaskIds).toEqual([...containsAPrefixMidId].sort());
  });
});
