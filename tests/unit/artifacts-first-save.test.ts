/**
 * The Artifacts view opening by itself on an agent's save (#1370 [61]): it waits for a pause in
 * the owner's typing, opens once, and a newer ask for the same task replaces the older wait.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const openArtifacts = vi.fn();
const closeArtifacts = vi.fn();
const applyChanged = vi.fn();
const setArtifactsSelected = vi.fn();
const setArtifactsShowVersion = vi.fn();

/** What the task's view shows, as the session store holds it. */
const view = {
  artifactsOpenTasks: new Set<string>(),
  artifactsSelected: {} as Record<string, string>,
  artifactsLink: {} as Record<string, string>,
};
const fetchTask = vi.fn(async () => {});

vi.mock('../../src/renderer/stores/session-store', () => ({
  useSessionStore: {
    getState: () => ({
      openArtifacts,
      closeArtifacts,
      setArtifactsSelected,
      setArtifactsShowVersion,
      ...view,
      sessions: [],
    }),
  },
}));
vi.mock('../../src/renderer/stores/local-artifacts-store', () => ({
  useLocalArtifactsStore: { getState: () => ({ applyChanged, fetchTask }) },
}));
vi.mock('../../src/renderer/stores/config-store', () => ({
  useConfigStore: { getState: () => ({ config: { artifacts: {} } }) },
}));
vi.mock('../../src/renderer/utils/dictation-target', () => ({ getLastFocusedTerminalSessionId: () => null }));
vi.mock('../../src/renderer/utils/terminal-typing', () => ({ msSinceTerminalKeydown: () => Number.POSITIVE_INFINITY }));
vi.mock('../../src/renderer/components/artifacts/view/ArtifactAgentDrawer', () => ({ selectArtifactAgentSession: () => null }));

let typingInTask: string | null = null;
vi.mock('../../src/renderer/utils/terminal-arrival-focus', () => ({
  claimArrivalFocus: vi.fn(),
  focusIsInTypingSurface: () => typingInTask !== null,
}));

import { handleArtifactsChanged, openArtifactsForAgent } from '../../src/renderer/components/artifacts/artifacts-first-save';
import type { LocalArtifactsChangedEvent } from '../../src/shared/types';

function event(overrides: Partial<LocalArtifactsChangedEvent> = {}): LocalArtifactsChangedEvent {
  return { projectId: 'p1', taskId: 't1', artifactId: 'a1', version: 1, opens: true, ...overrides } as LocalArtifactsChangedEvent;
}

let keydownListeners: Array<() => void> = [];

function fieldIn(taskId: string): unknown {
  return {
    matches: () => false,
    closest: () => ({ getAttribute: () => taskId }),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  openArtifacts.mockClear();
  closeArtifacts.mockClear();
  applyChanged.mockClear();
  setArtifactsSelected.mockClear();
  setArtifactsShowVersion.mockClear();
  typingInTask = null;
  keydownListeners = [];
  view.artifactsOpenTasks = new Set<string>();
  view.artifactsSelected = {};
  view.artifactsLink = {};
  fetchTask.mockClear();
  vi.stubGlobal('window', {
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
    addEventListener: (_type: string, listener: () => void) => { keydownListeners.push(listener); },
    removeEventListener: (_type: string, listener: () => void) => { keydownListeners = keydownListeners.filter((entry) => entry !== listener); },
  });
  vi.stubGlobal('document', { get activeElement() { return typingInTask ? fieldIn(typingInTask) : null; } });
});

afterEach(() => {
  // Let any wait a test left running finish, so it cannot reach the next test.
  typingInTask = null;
  vi.advanceTimersByTime(10_000);
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('openArtifactsForAgent', () => {
  it('opens at once when nobody is typing in the task\'s window', () => {
    openArtifactsForAgent(event());
    expect(openArtifacts).toHaveBeenCalledTimes(1);
    expect(openArtifacts).toHaveBeenCalledWith('t1', 'a1', 'p1');
  });

  it('waits for a pause in typing, then opens once', () => {
    typingInTask = 't1';
    openArtifactsForAgent(event());
    expect(openArtifacts).not.toHaveBeenCalled();

    vi.advanceTimersByTime(2000);
    expect(openArtifacts).not.toHaveBeenCalled();
    // A key restarts the pause.
    for (const listener of keydownListeners) listener();
    vi.advanceTimersByTime(2000);
    expect(openArtifacts).not.toHaveBeenCalled();

    vi.advanceTimersByTime(2000);
    expect(openArtifacts).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(10_000);
    expect(openArtifacts).toHaveBeenCalledTimes(1);
    expect(keydownListeners).toHaveLength(0);
  });

  it('does not wait for typing in another task\'s window', () => {
    typingInTask = 't-other';
    openArtifactsForAgent(event());
    expect(openArtifacts).toHaveBeenCalledTimes(1);
  });

  it('a newer ask for the same task replaces the older wait, so the newest one opens, once', () => {
    typingInTask = 't1';
    openArtifactsForAgent(event({ artifactId: 'old' }));
    vi.advanceTimersByTime(1000);
    openArtifactsForAgent(event({ artifactId: 'new' }));
    expect(keydownListeners).toHaveLength(1);
    vi.advanceTimersByTime(10_000);
    expect(openArtifacts).toHaveBeenCalledTimes(1);
    expect(openArtifacts).toHaveBeenCalledWith('t1', 'new', 'p1');
  });

  it('does nothing for an event with neither opens nor shows, or with no artifact id', () => {
    openArtifactsForAgent(event({ opens: undefined }));
    openArtifactsForAgent(event({ artifactId: null }));
    openArtifactsForAgent(event({ opens: false, shows: undefined }));
    vi.advanceTimersByTime(10_000);
    expect(openArtifacts).not.toHaveBeenCalled();
    expect(setArtifactsShowVersion).not.toHaveBeenCalled();
  });

  it('a show asks the view for that version before it opens', () => {
    openArtifactsForAgent(event({ opens: undefined, shows: { version: 2 } } as Partial<LocalArtifactsChangedEvent>));
    expect(setArtifactsShowVersion).toHaveBeenCalledWith('t1', { artifactId: 'a1', version: 2 });
    expect(openArtifacts).toHaveBeenCalledTimes(1);
  });
});

describe('a first save while the task\'s view is already open', () => {
  beforeEach(() => {
    view.artifactsOpenTasks = new Set(['t1']);
  });

  it('moves a view left on its overview, once the list holds the artifact', async () => {
    let answer: () => void = () => {};
    fetchTask.mockImplementationOnce(() => new Promise<void>((resolve) => { answer = resolve; }));
    openArtifactsForAgent(event());
    expect(fetchTask).toHaveBeenCalledWith('p1', 't1');
    expect(setArtifactsSelected).not.toHaveBeenCalled();

    answer();
    await vi.advanceTimersByTimeAsync(0);
    expect(setArtifactsSelected).toHaveBeenCalledWith('t1', 'a1');
  });

  // The jump #1470 removed: the view leaving what the owner is looking at.
  it.each([
    ['an artifact', () => { view.artifactsSelected = { t1: 'other' }; }],
    ['a link that is being opened', () => { view.artifactsLink = { t1: 'https://example.test/pricing' }; }],
  ])('leaves a view that shows %s', async (_what, show) => {
    show();
    openArtifactsForAgent(event());
    await vi.advanceTimersByTimeAsync(0);
    expect(setArtifactsSelected).not.toHaveBeenCalled();
  });

  it('leaves what the owner opened while the list was read', async () => {
    fetchTask.mockImplementationOnce(async () => { view.artifactsLink = { t1: 'https://example.test/pricing' }; });
    openArtifactsForAgent(event());
    await vi.advanceTimersByTimeAsync(0);
    expect(setArtifactsSelected).not.toHaveBeenCalled();
  });
});

describe('handleArtifactsChanged on a move between two agent columns', () => {
  const closes = { projectId: 'p1', taskId: 't1', artifactId: null, version: null, closes: true } as LocalArtifactsChangedEvent;

  it('closes at once while the owner types, and an open still waiting never undoes it', () => {
    typingInTask = 't1';
    handleArtifactsChanged(event());
    handleArtifactsChanged(closes);
    expect(closeArtifacts).toHaveBeenCalledWith('t1', 'p1');
    vi.advanceTimersByTime(10_000);
    expect(openArtifacts).not.toHaveBeenCalled();
    expect(keydownListeners).toHaveLength(0);
  });

  it('a close for one task leaves another task\'s wait for a pause in typing alone', () => {
    typingInTask = 't1';
    handleArtifactsChanged(event({ taskId: 't1', artifactId: 'a1' }));
    handleArtifactsChanged({ ...closes, taskId: 't2' } as LocalArtifactsChangedEvent);
    expect(closeArtifacts).toHaveBeenCalledWith('t2', 'p1');
    expect(openArtifacts).not.toHaveBeenCalled();
    typingInTask = null;
    vi.advanceTimersByTime(10_000);
    expect(openArtifacts).toHaveBeenCalledTimes(1);
    expect(openArtifacts).toHaveBeenCalledWith('t1', 'a1', 'p1');
  });

  it('lists nothing again, since no artifact changed', () => {
    handleArtifactsChanged(closes);
    expect(applyChanged).not.toHaveBeenCalled();
    handleArtifactsChanged(event());
    expect(applyChanged).toHaveBeenCalledTimes(1);
  });
});
