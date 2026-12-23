/**
 * Pins monitorSurface's config-store subscription guard
 * (src/renderer/pop-out/surfaces/monitor-surface.tsx): a config:changed
 * broadcast anywhere in the app hands this window a FRESH structured-clone
 * config, so `config.monitor` is a new object reference on every write, monitor
 * or not. Comparing by reference used to re-hydrate the monitor's view on every
 * one of those broadcasts, which clobbered a view edit still inside setView's
 * 400ms persist debounce - a just-toggled Projects checkbox visibly reverted,
 * and a further edit made in that reverted state persisted the stale base.
 * `deepEqual` is what makes this a no-op unless the monitor view itself
 * actually changed on disk.
 *
 * window.electronAPI is stubbed globally before importing any store, mirroring
 * monitor-store.test.ts's pattern for a Node (non-jsdom) test environment.
 * useSessionStore and PopOutMonitorRoot are mocked away: bootstrap's calls into
 * them are incidental to this guard (session sync, the detached window's React
 * tree) and mocking them keeps the test from having to stand up session-store's
 * full IPC surface or drag in the monitor's whole component tree.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { DEFAULT_CONFIG } from '../../src/shared/types';
import type { ArtifactPublishEndedEvent, BrowserOffscreenSurface, WorkflowChangedEvent } from '../../src/shared/types';

const monitorSubscribeMock = vi.fn();
const monitorUnsubscribeMock = vi.fn();
const monitorGetSnapshotMock = vi.fn();
const monitorOnChangedMock = vi.fn();
const sessionsOnActivityMock = vi.fn();
// A hosted task detail's launch overlay lifts only on the first-output push,
// which bootstrap subscribes to; without it bootstrap throws before any test
// reaches its subject.
const sessionsOnFirstOutputMock = vi.fn();
const markFirstOutputMock = vi.fn();
const configSetMock = vi.fn();
const configGetMock = vi.fn();
const configGetGlobalMock = vi.fn();
// This window never mounts App.tsx, so it is the ONLY thing that seeds and
// subscribes to the offscreen-surfaces set for a task detail hosted here (see
// src/renderer/pop-out/surfaces/monitor-surface.tsx's own comment on the
// call). Before these were added, calling this mock's getState() with no
// override at all threw `loadBrowserOffscreenTasks is not a function`
// straight out of bootstrap() - both tests below failed before they reached
// their own subject.
const onOffscreenSurfacesMock = vi.fn();
const syncSessionsMock = vi.fn().mockResolvedValue(undefined);
const loadBrowserOffscreenTasksMock = vi.fn().mockResolvedValue(undefined);
const setBrowserOffscreenTasksMock = vi.fn();
// The stopped-page map (task #1226): the hosted pill's badge and the cards'
// globes turn red from it, and this window reads and follows it itself.
const onCrashedSurfacesMock = vi.fn();
const loadBrowserCrashedTasksMock = vi.fn().mockResolvedValue(undefined);
const setBrowserCrashedTasksMock = vi.fn();
// The table's Agent, Model and Permission cells read the installed agents, and
// nothing else in this window loads them, so bootstrap and hmrResync call the
// real config store's loadAgentList, which reads `agents.list`.
const agentsListMock = vi.fn();
// Main says when its own read of an agent differs from the list a launch showed,
// and this window lists again.
const agentsOnListChangedMock = vi.fn();
// A queued card's place in line and a hosted detail's line of tasks. This window
// runs no App.tsx, so bootstrap reads the line and follows the push itself.
const sessionsOnQueueChangedMock = vi.fn();
const syncQueueSnapshotMock = vi.fn().mockResolvedValue(undefined);
const setQueueSnapshotMock = vi.fn();
// A hosted task detail's Artifacts view lists from this window's own store, and
// this window has no App.tsx, so bootstrap follows the artifacts push itself.
const localArtifactsOnChangedMock = vi.fn();
const localArtifactsListMock = vi.fn();
// A Publish's end reaches this window's store the same way (#1370).
const localArtifactsOnPublishEndedMock = vi.fn();
const localArtifactsOnBuildEndedMock = vi.fn(() => () => {});
const localArtifactsPublishingMock = vi.fn();
// A hosted task detail's workflow pane follows its task on the workflow push, which
// this window hears itself (#1351).
const workflowsOnChangedMock = vi.fn((_callback: (event: WorkflowChangedEvent) => void) => () => {});
const workflowsListAllMock = vi.fn(async () => []);
const workflowsGetMock = vi.fn(async () => ({ workflow: { id: 'workflow-1' }, tasks: [] }));

(globalThis as Record<string, unknown>).window = {
  electronAPI: {
    localArtifacts: { onChanged: localArtifactsOnChangedMock, list: localArtifactsListMock, onPublishEnded: localArtifactsOnPublishEndedMock, onBuildEnded: localArtifactsOnBuildEndedMock, publishing: localArtifactsPublishingMock },
    workflows: { onChanged: workflowsOnChangedMock, listAll: workflowsListAllMock, get: workflowsGetMock },
    agents: { list: agentsListMock, onListChanged: agentsOnListChangedMock },
    config: { get: configGetMock, getGlobal: configGetGlobalMock, set: configSetMock },
    monitor: {
      subscribe: monitorSubscribeMock,
      unsubscribe: monitorUnsubscribeMock,
      getSnapshot: monitorGetSnapshotMock,
      onChanged: monitorOnChangedMock,
    },
    sessions: { onActivity: sessionsOnActivityMock, onFirstOutput: sessionsOnFirstOutputMock, onQueueChanged: sessionsOnQueueChangedMock },
    browser: { onOffscreenSurfaces: onOffscreenSurfacesMock, onCrashedSurfaces: onCrashedSurfacesMock },
  },
};

vi.mock('../../src/renderer/stores/session-store', () => ({
  useSessionStore: {
    getState: () => ({
      syncSessions: syncSessionsMock,
      loadBrowserOffscreenTasks: loadBrowserOffscreenTasksMock,
      setBrowserOffscreenTasks: setBrowserOffscreenTasksMock,
      loadBrowserCrashedTasks: loadBrowserCrashedTasksMock,
      setBrowserCrashedTasks: setBrowserCrashedTasksMock,
      markFirstOutput: markFirstOutputMock,
      syncQueueSnapshot: syncQueueSnapshotMock,
      setQueueSnapshot: setQueueSnapshotMock,
    }),
  },
}));

// Avoids dragging in the monitor's whole component tree (LazyMonitor,
// MonitorDetailLayer, window-manager, ...) for a test that never reads Root.
vi.mock('../../src/renderer/pop-out/roots/PopOutMonitorRoot', () => ({
  PopOutMonitorRoot: () => null,
}));

// Imported after the stubs/mocks above, mirroring monitor-store.test.ts.
import { useConfigStore } from '../../src/renderer/stores/config-store';
import { useMonitorStore } from '../../src/renderer/stores/monitor-store';
import { useLocalArtifactsStore } from '../../src/renderer/stores/local-artifacts-store';
import { useWorkflowStore } from '../../src/renderer/stores/workflow-store';
import { monitorSurface } from '../../src/renderer/pop-out/surfaces/monitor-surface';
import { POP_OUT_SURFACES } from '../../src/shared/pop-out/pop-out';
import { IPC } from '../../src/shared/ipc-channels';

function resetStores(): void {
  useConfigStore.setState({
    config: DEFAULT_CONFIG,
    globalConfig: DEFAULT_CONFIG,
    workspaceSeeded: true,
    loading: false,
  });
  useMonitorStore.setState({
    view: DEFAULT_CONFIG.monitor,
    rows: [],
    loaded: false,
    monitorOpen: false,
    snapshotGeneration: 0,
  });
}

describe('monitorSurface bootstrap: config-store subscription guard', () => {
  let controller: AbortController;

  beforeEach(() => {
    vi.clearAllMocks();
    monitorSubscribeMock.mockResolvedValue({ rows: [], generatedAt: 'boot' });
    monitorUnsubscribeMock.mockResolvedValue(undefined);
    monitorGetSnapshotMock.mockResolvedValue({ rows: [], generatedAt: 'boot' });
    monitorOnChangedMock.mockReturnValue(() => {});
    sessionsOnActivityMock.mockReturnValue(() => {});
    sessionsOnFirstOutputMock.mockReturnValue(() => {});
    sessionsOnQueueChangedMock.mockReturnValue(() => {});
    onOffscreenSurfacesMock.mockReturnValue(() => {});
    localArtifactsOnChangedMock.mockReturnValue(() => {});
    localArtifactsOnPublishEndedMock.mockReturnValue(() => {});
    localArtifactsPublishingMock.mockResolvedValue([]);
    loadBrowserOffscreenTasksMock.mockResolvedValue(undefined);
    agentsListMock.mockResolvedValue([]);
    agentsOnListChangedMock.mockReturnValue(() => {});
    configSetMock.mockResolvedValue(undefined);
    resetStores();
    controller = new AbortController();
  });

  afterEach(() => {
    // Tear down this test's subscription so a leftover listener from an
    // earlier test cannot mask what the NEXT test's assertions are actually
    // exercising.
    controller.abort();
  });

  it('does not re-hydrate when config.monitor is a fresh object with identical values, so an in-flight local edit survives', () => {
    monitorSurface.bootstrap({}, { signal: controller.signal });

    // A local edit still inside setView's persist debounce - the exact
    // just-toggled-Projects-checkbox scenario from the bug report.
    useMonitorStore.getState().setView({ projectFilter: ['proj-a'] });
    expect(useMonitorStore.getState().view.projectFilter).toEqual(['proj-a']);

    // An unrelated config write elsewhere in the app: loadConfig() sets a
    // FRESH structured-clone config on every config:changed broadcast, so
    // `config.monitor` is a new object reference carrying the SAME values.
    useConfigStore.setState((state) => ({
      config: { ...state.config, monitor: { ...state.config.monitor } },
    }));

    // The guard must treat this as a no-op: the local edit survives.
    expect(useMonitorStore.getState().view.projectFilter).toEqual(['proj-a']);
  });

  it('re-hydrates when config.monitor genuinely differs by value', () => {
    monitorSurface.bootstrap({}, { signal: controller.signal });

    useMonitorStore.getState().setView({ projectFilter: ['proj-a'] });
    expect(useMonitorStore.getState().view.projectFilter).toEqual(['proj-a']);

    // The main window actually wrote a different monitor view to disk.
    useConfigStore.setState((state) => ({
      config: { ...state.config, monitor: { ...state.config.monitor, projectFilter: ['proj-b'] } },
    }));

    expect(useMonitorStore.getState().view.projectFilter).toEqual(['proj-b']);
  });
});

/**
 * The offscreen-surfaces wiring monitorSurface adds on top of the config
 * guard above: this window never mounts App.tsx (PopOutMonitorRoot renders a
 * task detail directly), so it is the ONLY place that seeds and subscribes to
 * `browserOffscreenTasks` for a task detail hosted here. Its own comment says
 * so. Nothing before this pinned that bootstrap() and hmrResync() actually
 * make those calls - the two tests above merely happened to reach past the
 * call without asserting on it, which is what let it throw silently broken
 * (see the fixed `useSessionStore` mock above: it lacked both methods).
 */
describe('monitorSurface bootstrap: offscreen-surfaces wiring', () => {
  let controller: AbortController;

  beforeEach(() => {
    vi.clearAllMocks();
    monitorSubscribeMock.mockResolvedValue({ rows: [], generatedAt: 'boot' });
    monitorUnsubscribeMock.mockResolvedValue(undefined);
    monitorGetSnapshotMock.mockResolvedValue({ rows: [], generatedAt: 'boot' });
    monitorOnChangedMock.mockReturnValue(() => {});
    sessionsOnActivityMock.mockReturnValue(() => {});
    sessionsOnFirstOutputMock.mockReturnValue(() => {});
    sessionsOnQueueChangedMock.mockReturnValue(() => {});
    onOffscreenSurfacesMock.mockReturnValue(() => {});
    localArtifactsOnChangedMock.mockReturnValue(() => {});
    localArtifactsOnPublishEndedMock.mockReturnValue(() => {});
    localArtifactsPublishingMock.mockResolvedValue([]);
    loadBrowserOffscreenTasksMock.mockResolvedValue(undefined);
    agentsListMock.mockResolvedValue([]);
    agentsOnListChangedMock.mockReturnValue(() => {});
    configSetMock.mockResolvedValue(undefined);
    resetStores();
    controller = new AbortController();
  });

  afterEach(() => {
    controller.abort();
  });

  it('reads the offscreen-surfaces set on mount, for a surface that predates this window', () => {
    monitorSurface.bootstrap({}, { signal: controller.signal });

    expect(loadBrowserOffscreenTasksMock).toHaveBeenCalledTimes(1);
  });

  it('subscribes to the push and forwards every update to setBrowserOffscreenTasks', () => {
    let pushedCallback: ((surfaces: BrowserOffscreenSurface[]) => void) | undefined;
    onOffscreenSurfacesMock.mockImplementation((callback: (surfaces: BrowserOffscreenSurface[]) => void) => {
      pushedCallback = callback;
      return vi.fn();
    });

    monitorSurface.bootstrap({}, { signal: controller.signal });

    expect(onOffscreenSurfacesMock).toHaveBeenCalledTimes(1);
    expect(pushedCallback).toBeTypeOf('function');

    const surfaces = [{ taskId: 'task-a', driving: true }, { taskId: 'task-b', driving: false }];
    pushedCallback?.(surfaces);
    expect(setBrowserOffscreenTasksMock).toHaveBeenCalledWith(surfaces);
  });

  it('unsubscribes from the push when the bootstrap signal aborts', () => {
    const unsubscribe = vi.fn();
    onOffscreenSurfacesMock.mockReturnValue(unsubscribe);

    monitorSurface.bootstrap({}, { signal: controller.signal });
    expect(unsubscribe).not.toHaveBeenCalled();

    controller.abort();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('hmrResync re-reads the offscreen-surfaces set, so a Fast Refresh does not leave a hosted pill dark', () => {
    monitorSurface.hmrResync?.();

    expect(loadBrowserOffscreenTasksMock).toHaveBeenCalledTimes(1);
  });

  it('reads the stopped-page map on mount and follows its push, so a page that stops elsewhere turns this window red', () => {
    const unsubscribe = vi.fn();
    let pushedCallback: ((surfaces: Record<string, string>) => void) | undefined;
    onCrashedSurfacesMock.mockImplementation((callback: (surfaces: Record<string, string>) => void) => {
      pushedCallback = callback;
      return unsubscribe;
    });

    monitorSurface.bootstrap({}, { signal: controller.signal });
    expect(loadBrowserCrashedTasksMock).toHaveBeenCalledTimes(1);

    pushedCallback?.({ 'task-a': 'out-of-memory' });
    expect(setBrowserCrashedTasksMock).toHaveBeenCalledWith({ 'task-a': 'out-of-memory' });

    controller.abort();
    expect(unsubscribe).toHaveBeenCalledTimes(1);

    monitorSurface.hmrResync?.();
    expect(loadBrowserCrashedTasksMock).toHaveBeenCalledTimes(2);
  });

  it('declares the stopped-page push, or broadcast never reaches this window', () => {
    expect(POP_OUT_SURFACES.monitor.channels).toContain(IPC.BROWSER_CRASHED_SURFACES);
  });

  it('loads the installed agents on mount and again on a Fast Refresh, for the table\'s own labels', async () => {
    monitorSurface.bootstrap({}, { signal: controller.signal });
    expect(agentsListMock).toHaveBeenCalledTimes(1);

    monitorSurface.hmrResync?.();
    expect(agentsListMock).toHaveBeenCalledTimes(2);
    await Promise.resolve();
  });

  // The list a launch shows is the last launch's. Without this reload the table
  // keeps an old version, sign-in state or model list until the window reopens.
  it('lists the agents again when main says the list changed, and stops listening on abort', async () => {
    let listChanged: (() => void) | undefined;
    const unsubscribe = vi.fn();
    agentsOnListChangedMock.mockImplementation((callback: () => void) => {
      listChanged = callback;
      return unsubscribe;
    });

    monitorSurface.bootstrap({}, { signal: controller.signal });
    expect(agentsListMock).toHaveBeenCalledTimes(1);

    listChanged?.();
    expect(agentsListMock).toHaveBeenCalledTimes(2);
    expect(unsubscribe).not.toHaveBeenCalled();

    controller.abort();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
    await Promise.resolve();
  });

  it('is sent the list-changed push, which the surface must declare to receive', () => {
    expect(POP_OUT_SURFACES.monitor.channels).toContain(IPC.AGENT_LIST_CHANGED);
  });
});

/**
 * A task detail hosted in this window keeps its terminal behind the launch
 * overlay until `sessionFirstOutput` says the agent is on screen, and main
 * announces that once per session on SESSION_FIRST_OUTPUT. Usage no longer
 * lifts the overlay, so a missed announcement leaves the terminal covered.
 * Red-green: drop the channel from the monitor surface's list, the
 * subscription from bootstrap, or the syncSessions call from hmrResync, and
 * the matching test below reads red.
 */
describe('monitorSurface bootstrap: first-output wiring', () => {
  let controller: AbortController;

  beforeEach(() => {
    vi.clearAllMocks();
    monitorSubscribeMock.mockResolvedValue({ rows: [], generatedAt: 'boot' });
    monitorUnsubscribeMock.mockResolvedValue(undefined);
    monitorGetSnapshotMock.mockResolvedValue({ rows: [], generatedAt: 'boot' });
    monitorOnChangedMock.mockReturnValue(() => {});
    sessionsOnActivityMock.mockReturnValue(() => {});
    sessionsOnFirstOutputMock.mockReturnValue(() => {});
    sessionsOnQueueChangedMock.mockReturnValue(() => {});
    onOffscreenSurfacesMock.mockReturnValue(() => {});
    localArtifactsOnChangedMock.mockReturnValue(() => {});
    localArtifactsOnPublishEndedMock.mockReturnValue(() => {});
    localArtifactsPublishingMock.mockResolvedValue([]);
    loadBrowserOffscreenTasksMock.mockResolvedValue(undefined);
    agentsListMock.mockResolvedValue([]);
    agentsOnListChangedMock.mockReturnValue(() => {});
    configSetMock.mockResolvedValue(undefined);
    resetStores();
    controller = new AbortController();
  });

  afterEach(() => {
    controller.abort();
  });

  it('declares SESSION_FIRST_OUTPUT, so main broadcasts it to this window', () => {
    expect(POP_OUT_SURFACES.monitor.channels).toContain(IPC.SESSION_FIRST_OUTPUT);
  });

  it('marks first output in this window\'s session store on the push, and unsubscribes on abort', () => {
    let pushedCallback: ((sessionId: string) => void) | undefined;
    const unsubscribe = vi.fn();
    sessionsOnFirstOutputMock.mockImplementation((callback: (sessionId: string) => void) => {
      pushedCallback = callback;
      return unsubscribe;
    });

    monitorSurface.bootstrap({}, { signal: controller.signal });
    expect(sessionsOnFirstOutputMock).toHaveBeenCalledTimes(1);

    pushedCallback?.('session-hosted');
    expect(markFirstOutputMock).toHaveBeenCalledWith('session-hosted');

    expect(unsubscribe).not.toHaveBeenCalled();
    controller.abort();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('hmrResync re-reads the sessions, which rebuilds sessionFirstOutput from main\'s cache', () => {
    monitorSurface.hmrResync?.();

    expect(syncSessionsMock).toHaveBeenCalledTimes(1);
  });
});

/**
 * A queued card's place in line and a hosted task detail's line of tasks come
 * from main's queue snapshot. App.tsx reads it for the main window and this
 * window has no App.tsx, so without this wiring the Monitor pop-out shows a bare
 * "Queued..." with no count. Red-green: drop the channel, the subscription or
 * either sync, and the matching test reads red.
 */
describe('monitorSurface bootstrap: queue snapshot wiring', () => {
  let controller: AbortController;

  beforeEach(() => {
    vi.clearAllMocks();
    monitorSubscribeMock.mockResolvedValue({ rows: [], generatedAt: 'boot' });
    monitorUnsubscribeMock.mockResolvedValue(undefined);
    monitorGetSnapshotMock.mockResolvedValue({ rows: [], generatedAt: 'boot' });
    monitorOnChangedMock.mockReturnValue(() => {});
    sessionsOnActivityMock.mockReturnValue(() => {});
    sessionsOnFirstOutputMock.mockReturnValue(() => {});
    sessionsOnQueueChangedMock.mockReturnValue(() => {});
    onOffscreenSurfacesMock.mockReturnValue(() => {});
    localArtifactsOnChangedMock.mockReturnValue(() => {});
    localArtifactsOnPublishEndedMock.mockReturnValue(() => {});
    localArtifactsPublishingMock.mockResolvedValue([]);
    loadBrowserOffscreenTasksMock.mockResolvedValue(undefined);
    agentsListMock.mockResolvedValue([]);
    agentsOnListChangedMock.mockReturnValue(() => {});
    configSetMock.mockResolvedValue(undefined);
    resetStores();
    controller = new AbortController();
  });

  afterEach(() => {
    controller.abort();
  });

  it('declares SESSION_QUEUE_CHANGED, so main broadcasts it to this window', () => {
    expect(POP_OUT_SURFACES.monitor.channels).toContain(IPC.SESSION_QUEUE_CHANGED);
  });

  it('reads the line on mount, for a queue that predates this window', () => {
    monitorSurface.bootstrap({}, { signal: controller.signal });

    expect(syncQueueSnapshotMock).toHaveBeenCalledTimes(1);
  });

  it('follows the push into this window\'s session store, and unsubscribes on abort', () => {
    const snapshot = { columns: [], global: [] };
    let pushedCallback: ((pushed: typeof snapshot) => void) | undefined;
    const unsubscribe = vi.fn();
    sessionsOnQueueChangedMock.mockImplementation((callback: (pushed: typeof snapshot) => void) => {
      pushedCallback = callback;
      return unsubscribe;
    });

    monitorSurface.bootstrap({}, { signal: controller.signal });
    expect(sessionsOnQueueChangedMock).toHaveBeenCalledTimes(1);

    pushedCallback?.(snapshot);
    expect(setQueueSnapshotMock).toHaveBeenCalledWith(snapshot);

    expect(unsubscribe).not.toHaveBeenCalled();
    controller.abort();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('hmrResync re-reads the line, so a Fast Refresh does not leave a card without its count', () => {
    monitorSurface.hmrResync?.();

    expect(syncQueueSnapshotMock).toHaveBeenCalledTimes(1);
  });
});

/**
 * A task detail hosted in this window follows its workflow from this window's own
 * workflow store, and only while a workflow pane watches one: a list read covers
 * every project's workflows on main's thread.
 */
describe('monitorSurface bootstrap: workflow wiring', () => {
  let controller: AbortController;

  beforeEach(() => {
    vi.clearAllMocks();
    monitorSubscribeMock.mockResolvedValue({ rows: [], generatedAt: 'boot' });
    monitorGetSnapshotMock.mockResolvedValue({ rows: [], generatedAt: 'boot' });
    agentsListMock.mockResolvedValue([]);
    localArtifactsPublishingMock.mockResolvedValue([]);
    for (const subscribe of [
      monitorOnChangedMock, sessionsOnActivityMock, sessionsOnFirstOutputMock, sessionsOnQueueChangedMock,
      onOffscreenSurfacesMock, localArtifactsOnChangedMock, localArtifactsOnPublishEndedMock, agentsOnListChangedMock,
    ]) subscribe.mockReturnValue(() => {});
    resetStores();
    useWorkflowStore.setState({ watchedDetails: {} });
    controller = new AbortController();
  });

  afterEach(() => {
    controller.abort();
  });

  // Lets a list read finish, so the next one is not folded into it.
  const settle = () => new Promise((resolve) => setImmediate(resolve));

  function bootstrapAndTakePush(): (changed: WorkflowChangedEvent) => void {
    monitorSurface.bootstrap({}, { signal: controller.signal });
    const [push] = workflowsOnChangedMock.mock.calls[0];
    return push;
  }

  async function watch(homeProjectId: string, workflowId: string): Promise<void> {
    useWorkflowStore.getState().watchDetail(homeProjectId, workflowId);
    await settle();
    workflowsGetMock.mockClear();
  }

  it('declares WORKFLOW_CHANGED, so main broadcasts it to this window', () => {
    expect(POP_OUT_SURFACES.monitor.channels).toContain(IPC.WORKFLOW_CHANGED);
  });

  it('reads no workflow list on mount', () => {
    monitorSurface.bootstrap({}, { signal: controller.signal });

    expect(workflowsListAllMock).not.toHaveBeenCalled();
  });

  it('reads nothing on a push for a workflow no pane watches, even while another is watched', async () => {
    const push = bootstrapAndTakePush();

    push({ projectId: 'project-a', workflowId: 'workflow-1' });
    expect(workflowsListAllMock).not.toHaveBeenCalled();
    expect(workflowsGetMock).not.toHaveBeenCalled();

    await watch('project-a', 'workflow-1');
    push({ projectId: 'project-b', workflowId: 'workflow-2' });

    expect(workflowsListAllMock).not.toHaveBeenCalled();
    expect(workflowsGetMock).not.toHaveBeenCalled();
  });

  it('reads a watched workflow and the list on its push', async () => {
    const push = bootstrapAndTakePush();
    await watch('project-a', 'workflow-1');

    push({ projectId: 'project-a', workflowId: 'workflow-1' });

    expect(workflowsGetMock.mock.calls).toEqual([['project-a', 'workflow-1']]);
    expect(workflowsListAllMock).toHaveBeenCalledTimes(1);
    await settle();
  });

  it('unsubscribes from the push when the bootstrap signal aborts', () => {
    const unsubscribe = vi.fn();
    workflowsOnChangedMock.mockReturnValueOnce(unsubscribe);

    monitorSurface.bootstrap({}, { signal: controller.signal });
    expect(unsubscribe).not.toHaveBeenCalled();
    controller.abort();

    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  // A push sent while a Fast Refresh applies reaches no listener.
  it('hmrResync reads the list and every watched workflow again', async () => {
    await watch('project-a', 'workflow-1');
    await watch('project-b', 'workflow-2');

    monitorSurface.hmrResync?.();

    expect(workflowsGetMock.mock.calls).toEqual([['project-a', 'workflow-1'], ['project-b', 'workflow-2']]);
    expect(workflowsListAllMock).toHaveBeenCalledTimes(1);
    await settle();
  });

  it('hmrResync reads no workflow list while nothing is watched', () => {
    monitorSurface.hmrResync?.();

    expect(workflowsListAllMock).not.toHaveBeenCalled();
    expect(workflowsGetMock).not.toHaveBeenCalled();
  });
});

/**
 * A task detail hosted in this window shows its Artifacts view from this
 * window's own local artifacts store. App.tsx does this for the main window and
 * this window has no App.tsx, so without this wiring a save or delete never
 * reaches a hosted view, and a Fast Refresh leaves it with an old list.
 * Red-green: drop the channel, the subscription or the hmrResync read, and the
 * matching test reads red.
 */
describe('monitorSurface bootstrap: local artifacts wiring', () => {
  let controller: AbortController;

  beforeEach(() => {
    vi.clearAllMocks();
    monitorSubscribeMock.mockResolvedValue({ rows: [], generatedAt: 'boot' });
    monitorUnsubscribeMock.mockResolvedValue(undefined);
    monitorGetSnapshotMock.mockResolvedValue({ rows: [], generatedAt: 'boot' });
    monitorOnChangedMock.mockReturnValue(() => {});
    sessionsOnActivityMock.mockReturnValue(() => {});
    sessionsOnFirstOutputMock.mockReturnValue(() => {});
    sessionsOnQueueChangedMock.mockReturnValue(() => {});
    onOffscreenSurfacesMock.mockReturnValue(() => {});
    localArtifactsOnChangedMock.mockReturnValue(() => {});
    localArtifactsOnPublishEndedMock.mockReturnValue(() => {});
    localArtifactsPublishingMock.mockResolvedValue([]);
    localArtifactsListMock.mockResolvedValue([]);
    loadBrowserOffscreenTasksMock.mockResolvedValue(undefined);
    agentsListMock.mockResolvedValue([]);
    agentsOnListChangedMock.mockReturnValue(() => {});
    configSetMock.mockResolvedValue(undefined);
    resetStores();
    useLocalArtifactsStore.setState({ byKey: {}, requestNumbers: {} });
    controller = new AbortController();
  });

  afterEach(() => {
    controller.abort();
  });

  it('declares ARTIFACTS_CHANGED, so main broadcasts it to this window', () => {
    expect(POP_OUT_SURFACES.monitor.channels).toContain(IPC.ARTIFACTS_CHANGED);
  });

  it('lists a task it shows again on the push, and unsubscribes on abort', async () => {
    await useLocalArtifactsStore.getState().fetchTask('project-a', 'task-a');
    expect(localArtifactsListMock).toHaveBeenCalledTimes(1);

    let pushedCallback: ((changed: { projectId: string; taskId: string; artifactId: string | null; version: number | null }) => void) | undefined;
    const unsubscribe = vi.fn();
    localArtifactsOnChangedMock.mockImplementation((callback: typeof pushedCallback) => {
      pushedCallback = callback;
      return unsubscribe;
    });

    monitorSurface.bootstrap({}, { signal: controller.signal });
    expect(localArtifactsOnChangedMock).toHaveBeenCalledTimes(1);

    pushedCallback?.({ projectId: 'project-a', taskId: 'task-a', artifactId: null, version: null });
    expect(localArtifactsListMock).toHaveBeenCalledTimes(2);
    expect(localArtifactsListMock).toHaveBeenLastCalledWith('task-a', 'project-a');

    expect(unsubscribe).not.toHaveBeenCalled();
    controller.abort();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('ends a Publish in this window\'s store on the push, and unsubscribes on abort', () => {
    expect(POP_OUT_SURFACES.monitor.channels).toContain(IPC.ARTIFACTS_PUBLISH_ENDED);
    useLocalArtifactsStore.setState({ publishing: { 'project-a:task-a:art-1': 2 } });
    let pushedCallback: ((ended: ArtifactPublishEndedEvent) => void) | undefined;
    const unsubscribe = vi.fn();
    localArtifactsOnPublishEndedMock.mockImplementation((callback: typeof pushedCallback) => {
      pushedCallback = callback;
      return unsubscribe;
    });

    monitorSurface.bootstrap({}, { signal: controller.signal });
    pushedCallback?.({ projectId: 'project-a', taskId: 'task-a', artifactId: 'art-1', version: 2, outcome: 'failed', failure: 'no-link' });
    expect(useLocalArtifactsStore.getState().publishing).toEqual({});

    controller.abort();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('ends a build in this window\'s store on the push, and unsubscribes on abort', () => {
    expect(POP_OUT_SURFACES.monitor.channels).toContain(IPC.ARTIFACTS_BUILD_ENDED);
    useLocalArtifactsStore.setState({ building: { 'project-a:task-a': { sessionId: 'session-a', artifactId: 'art-1', latestAtSend: 2, startedAt: 0 } } });
    let pushedCallback: ((ended: { projectId: string; taskId: string; artifactId: string; sessionId: string }) => void) | undefined;
    const unsubscribe = vi.fn();
    localArtifactsOnBuildEndedMock.mockImplementation((callback: typeof pushedCallback) => {
      pushedCallback = callback;
      return unsubscribe;
    });

    monitorSurface.bootstrap({}, { signal: controller.signal });
    pushedCallback?.({ projectId: 'project-a', taskId: 'task-a', artifactId: 'art-1', sessionId: 'session-a' });
    expect(useLocalArtifactsStore.getState().building).toEqual({});

    controller.abort();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it('hmrResync lists every task the store holds again', async () => {
    await useLocalArtifactsStore.getState().fetchTask('project-a', 'task-a');
    await useLocalArtifactsStore.getState().fetchTask('project-a', 'task-b');
    expect(localArtifactsListMock).toHaveBeenCalledTimes(2);

    monitorSurface.hmrResync?.();

    expect(localArtifactsListMock).toHaveBeenCalledTimes(4);
    expect(localArtifactsListMock).toHaveBeenCalledWith('task-b', 'project-a');
  });
});
