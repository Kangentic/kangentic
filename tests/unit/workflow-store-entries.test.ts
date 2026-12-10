/**
 * The workflow store's list of every project's workflows, which the Workflows page and the app
 * rail's mark read. What a user loses if it breaks: a list that re-renders every row on each push,
 * a push burst that starts one full read per push, a created workflow the page cannot open because
 * the list was read before it existed, or a push for the open workflow that never reaches the page
 * because its home is not the board's project.
 *
 * Driven through the real store with a hand-held `listAll`, so each answer lands when the test says.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { WorkflowDetail, WorkflowListEntry, WorkflowSummary } from '../../src/shared/types';

vi.mock('../../src/renderer/stores/project-store', () => ({
  useProjectStore: { getState: () => ({ currentProject: { id: 'board' } }) },
}));
vi.mock('../../src/renderer/stores/toast-store', () => ({
  useToastStore: { getState: () => ({ addToast: vi.fn() }) },
}));

const { useWorkflowStore, shareEntries, summaryOf } = await import('../../src/renderer/stores/workflow-store');

function summaryFor(workflowId: string, title = 'Usage budgets'): WorkflowSummary {
  return {
    workflow: {
      id: workflowId, title, brief: null, source_task_id: null, state: 'draft', draft: null,
      color_slot: 1, revision: 1, created_at: '', started_at: null, finished_at: null,
    },
    taskCount: 0,
    doneCount: 0,
    inProgressCount: 0,
    queuedCount: 0,
    blockedCount: 0,
    boardTasks: {},
    agent: null,
  };
}

function entryFor(workflowId: string, title = 'Usage budgets'): WorkflowListEntry {
  return { homeProjectId: 'home', projectIds: ['home'], summary: summaryFor(workflowId, title) };
}

interface Deferred<Value> {
  promise: Promise<Value>;
  resolve: (value: Value) => void;
  reject: (reason: Error) => void;
}

function deferred<Value>(): Deferred<Value> {
  let resolve: (value: Value) => void = () => undefined;
  let reject: (reason: Error) => void = () => undefined;
  const promise = new Promise<Value>((settle, fail) => { resolve = settle; reject = fail; });
  return { promise, resolve, reject };
}

interface WorkflowsBridge {
  listAll: ReturnType<typeof vi.fn>;
  list: ReturnType<typeof vi.fn>;
  get: ReturnType<typeof vi.fn>;
  listSupersessions: ReturnType<typeof vi.fn>;
}

function installBridge(): WorkflowsBridge {
  const workflows: WorkflowsBridge = {
    listAll: vi.fn(),
    list: vi.fn().mockResolvedValue([]),
    get: vi.fn(),
    listSupersessions: vi.fn().mockResolvedValue([]),
  };
  (globalThis as unknown as { window: { electronAPI: { workflows: WorkflowsBridge } } }).window = {
    electronAPI: { workflows },
  };
  return workflows;
}

const state = () => useWorkflowStore.getState();

beforeEach(() => {
  useWorkflowStore.setState({
    projectId: null, viewProjectId: null, selectedWorkflowId: null, detail: null, entries: [], entriesLoaded: false,
    entriesLoadFailed: false,
  });
});

describe('shareEntries', () => {
  it('returns the next list when there is nothing to share against', () => {
    const next = [entryFor('a')];
    expect(shareEntries([], next)).toBe(next);
  });

  it('returns the previous list itself when no row changed', () => {
    const previous = [entryFor('a'), entryFor('b')];
    const next = [entryFor('a'), entryFor('b')];

    expect(shareEntries(previous, next)).toBe(previous);
  });

  it('keeps the identity of unchanged rows and takes the changed one', () => {
    const previous = [entryFor('a'), entryFor('b')];
    const next = [entryFor('a'), entryFor('b', 'Renamed')];

    const shared = shareEntries(previous, next);

    expect(shared).not.toBe(previous);
    expect(shared[0]).toBe(previous[0]);
    expect(shared[1]).toBe(next[1]);
    expect(shared[1].summary.workflow.title).toBe('Renamed');
  });

  it('is a new list when a row left, with the rest kept', () => {
    const previous = [entryFor('a'), entryFor('b')];

    const shared = shareEntries(previous, [entryFor('b')]);

    expect(shared).not.toBe(previous);
    expect(shared).toHaveLength(1);
    expect(shared[0]).toBe(previous[1]);
  });

  it('is a new list when a row arrived', () => {
    const previous = [entryFor('a')];

    const shared = shareEntries(previous, [entryFor('a'), entryFor('b')]);

    expect(shared).not.toBe(previous);
    expect(shared[0]).toBe(previous[0]);
    expect(shared[1].summary.workflow.id).toBe('b');
  });
});

describe('summaryOf', () => {
  it('finds a workflow\'s summary by id across every project', () => {
    const entries = [entryFor('a'), entryFor('b')];

    expect(summaryOf(entries, 'b')).toBe(entries[1].summary);
  });

  it('is null for no id and for an id that is not listed', () => {
    const entries = [entryFor('a')];

    expect(summaryOf(entries, null)).toBeNull();
    expect(summaryOf(entries, 'missing')).toBeNull();
  });
});

describe('loadAllWorkflows', () => {
  it('reads once for three calls made while a read is pending, and each call waits for the trailing read', async () => {
    const bridge = installBridge();
    const first = deferred<WorkflowListEntry[]>();
    const second = deferred<WorkflowListEntry[]>();
    bridge.listAll.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);

    const settled = [false, false, false];
    const calls = [0, 1, 2].map((index) => state().loadAllWorkflows().then(() => { settled[index] = true; }));
    expect(bridge.listAll).toHaveBeenCalledTimes(1);

    first.resolve([entryFor('a')]);
    // The trailing read starts once the first lands, and nobody is released before it answers.
    await vi.waitFor(() => expect(bridge.listAll).toHaveBeenCalledTimes(2));
    expect(state().entries.map((entry) => entry.summary.workflow.id)).toEqual(['a']);
    await Promise.resolve();
    expect(settled).toEqual([false, false, false]);

    second.resolve([entryFor('a'), entryFor('b')]);
    await Promise.all(calls);

    expect(bridge.listAll).toHaveBeenCalledTimes(2);
    expect(settled).toEqual([true, true, true]);
    expect(state().entries.map((entry) => entry.summary.workflow.id)).toEqual(['a', 'b']);
  });

  it('starts a fresh read for a call made after everything settled', async () => {
    const bridge = installBridge();
    bridge.listAll.mockResolvedValueOnce([entryFor('a')]).mockResolvedValueOnce([entryFor('a'), entryFor('b')]);

    await state().loadAllWorkflows();
    expect(bridge.listAll).toHaveBeenCalledTimes(1);

    await state().loadAllWorkflows();
    expect(bridge.listAll).toHaveBeenCalledTimes(2);
    expect(state().entries).toHaveLength(2);
  });

  it('says the first answer has landed, even when it is an empty list', async () => {
    const bridge = installBridge();
    const answer = deferred<WorkflowListEntry[]>();
    bridge.listAll.mockReturnValueOnce(answer.promise);
    expect(state().entriesLoaded).toBe(false);

    const loading = state().loadAllWorkflows();
    expect(state().entriesLoaded).toBe(false);
    answer.resolve([]);
    await loading;

    expect(state().entriesLoaded).toBe(true);
    expect(state().entries).toEqual([]);
  });

  it('keeps the last list when a read fails, and still runs the read a pending call asked for', async () => {
    const bridge = installBridge();
    const failing = deferred<WorkflowListEntry[]>();
    const trailing = deferred<WorkflowListEntry[]>();
    bridge.listAll.mockReturnValueOnce(failing.promise).mockReturnValueOnce(trailing.promise);
    useWorkflowStore.setState({ entries: [entryFor('kept')], entriesLoaded: true });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    const first = state().loadAllWorkflows();
    const second = state().loadAllWorkflows();
    failing.reject(new Error('every project is busy'));

    await vi.waitFor(() => expect(bridge.listAll).toHaveBeenCalledTimes(2));
    expect(state().entries.map((entry) => entry.summary.workflow.id)).toEqual(['kept']);

    trailing.resolve([entryFor('kept'), entryFor('new')]);
    await Promise.all([first, second]);
    logged.mockRestore();

    expect(state().entries.map((entry) => entry.summary.workflow.id)).toEqual(['kept', 'new']);
  });

  it('does not say the list loaded when the only read failed', async () => {
    const bridge = installBridge();
    bridge.listAll.mockRejectedValueOnce(new Error('every project is busy'));
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await state().loadAllWorkflows();
    logged.mockRestore();

    expect(state().entriesLoaded).toBe(false);
    expect(state().entries).toEqual([]);
  });

  // The Workflows page spins while its list is being read. A read that failed
  // is not on its way, so the page must be able to tell and stop spinning.
  it('says the only read failed, and takes that back once a read answers', async () => {
    const bridge = installBridge();
    bridge.listAll.mockRejectedValueOnce(new Error('every project is busy')).mockResolvedValueOnce([entryFor('read')]);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(state().entriesLoadFailed).toBe(false);

    await state().loadAllWorkflows();
    logged.mockRestore();
    expect(state().entriesLoadFailed).toBe(true);

    await state().loadAllWorkflows();
    expect(state().entriesLoadFailed).toBe(false);
    expect(state().entriesLoaded).toBe(true);
  });

  // The failure line has a Retry. Pressing it must bring the spinner back at once, so the flag
  // clears as the next read starts, not when it answers.
  it('takes the failed flag back as the next read starts, before it answers', async () => {
    const bridge = installBridge();
    const answer = deferred<WorkflowListEntry[]>();
    bridge.listAll.mockRejectedValueOnce(new Error('every project is busy')).mockReturnValueOnce(answer.promise);
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await state().loadAllWorkflows();
    logged.mockRestore();
    expect(state().entriesLoadFailed).toBe(true);

    const retry = state().loadAllWorkflows();
    expect(bridge.listAll).toHaveBeenCalledTimes(2);
    expect(state().entriesLoadFailed).toBe(false);
    expect(state().entriesLoaded).toBe(false);

    answer.resolve([entryFor('read')]);
    await retry;
    expect(state().entriesLoaded).toBe(true);
  });

  it('does not say a refresh failed the list when one was already read', async () => {
    const bridge = installBridge();
    bridge.listAll.mockRejectedValueOnce(new Error('every project is busy'));
    useWorkflowStore.setState({ entries: [entryFor('kept')], entriesLoaded: true });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined);

    await state().loadAllWorkflows();
    logged.mockRestore();

    expect(state().entriesLoadFailed).toBe(false);
  });

  it('writes nothing when a read answers what the store already holds', async () => {
    const bridge = installBridge();
    bridge.listAll.mockResolvedValue([entryFor('a')]);
    await state().loadAllWorkflows();
    const held = state().entries;

    await state().loadAllWorkflows();

    expect(state().entries).toBe(held);
  });
});

describe('handleChanged for the open workflow of another project', () => {
  it('reloads the detail and every project\'s list, and leaves the board\'s list alone', async () => {
    const bridge = installBridge();
    const detail = { workflow: summaryFor('w').workflow, homeProjectId: 'view', tasks: [], links: [], projectNames: {} } as WorkflowDetail;
    bridge.get.mockResolvedValue(detail);
    bridge.listAll.mockResolvedValue([]);
    useWorkflowStore.setState({ projectId: 'board', viewProjectId: 'view', selectedWorkflowId: 'w', detail: null });

    state().handleChanged({ projectId: 'view', workflowId: 'w' });

    expect(bridge.get).toHaveBeenCalledWith('view', 'w');
    expect(bridge.listAll).toHaveBeenCalledTimes(1);
    expect(bridge.list).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(state().detail?.workflow.id).toBe('w'));
  });

  it('reloads only the lists for another workflow of that project', async () => {
    const bridge = installBridge();
    bridge.listAll.mockResolvedValue([]);
    useWorkflowStore.setState({ projectId: 'board', viewProjectId: 'view', selectedWorkflowId: 'w' });

    state().handleChanged({ projectId: 'view', workflowId: 'other' });

    expect(bridge.get).not.toHaveBeenCalled();
    expect(bridge.listAll).toHaveBeenCalledTimes(1);
    expect(bridge.list).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(state().entriesLoaded).toBe(true));
  });
});
