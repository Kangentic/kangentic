import { deepEqual } from '../../../shared/config/object-utils';
import { useConfigStore } from '../../stores/config-store';
import { useLocalArtifactsStore } from '../../stores/local-artifacts-store';
import { handleArtifactsChanged } from '../../components/artifacts/artifacts-first-save';
import { useMonitorStore } from '../../stores/monitor-store';
import { useSessionStore } from '../../stores/session-store';
import { useWorkflowStore } from '../../stores/workflow-store';
import { PopOutMonitorRoot } from '../roots/PopOutMonitorRoot';
import type { SurfaceDescriptor } from '../surface-registry';

export const monitorSurface: SurfaceDescriptor<'monitor'> = {
  kind: 'monitor',
  Root: PopOutMonitorRoot,

  bootstrap: (_params, { signal }) => {
    // This window has its OWN store instances, so it must seed both the persisted
    // view preference and the first snapshot itself - nothing carries over from
    // the main window.
    const monitor = useMonitorStore.getState();
    monitor.hydrateView(useConfigStore.getState().config.monitor);
    monitor.open();

    // Seed the SESSION store too, not just the monitor's rows.
    //
    // The rows come from main's aggregator, but a task detail hosted in this
    // window resolves its session from `session-store.sessions`
    // (`useTaskSessionState`), and this renderer's copy of that store starts
    // empty - nothing carries over from the main window. Without this the detail
    // mounts, finds no session, and renders the no-session description branch
    // instead of the agent's terminal.
    //
    // `sessions.list()` is deliberately unscoped (it serves the sidebar's
    // cross-project counts), which is exactly what a cross-project host needs.
    void useSessionStore.getState().syncSessions();

    // The table's Agent, Model and Permission cells read each agent's own
    // labels from the installed agents list, and nothing else in this window
    // loads it. Without it every agent's permission read in Claude's wording.
    void useConfigStore.getState().loadAgentList();
    // The list a launch shows is the last launch's; main says when its own read differs.
    const unsubscribeAgentList = window.electronAPI.agents.onListChanged(() => {
      void useConfigStore.getState().loadAgentList();
    });
    signal.addEventListener('abort', unsubscribeAgentList);

    // Live activity is patched onto rows without a refetch, exactly as in the main
    // window. SESSION_ACTIVITY is declared in this surface's `channels`, so main
    // fans it out to this window directly.
    const unsubscribeActivity = window.electronAPI.sessions.onActivity((sessionId, state, reason) => {
      useMonitorStore.getState().applyActivity(sessionId, state, reason ?? null);
    });
    signal.addEventListener('abort', unsubscribeActivity);

    // The card slot's agent message trail, same route as activity: declared in
    // this surface's `channels`, seeded by the `syncSessions` above, patched
    // into this window's session store on push.
    const unsubscribeMessageTrail = window.electronAPI.sessions.onMessageTrail?.((sessionId, entries) => {
      useSessionStore.getState().updateMessageTrail(sessionId, entries);
    });
    if (unsubscribeMessageTrail) signal.addEventListener('abort', unsubscribeMessageTrail);

    // A hosted task detail's terminal stays behind its launch overlay until its
    // agent is on screen, which main announces once, on this push (declared in
    // this surface's `channels`). `syncSessions` covers only an agent that was
    // already up when it last ran.
    const unsubscribeFirstOutput = window.electronAPI.sessions.onFirstOutput((sessionId) => {
      useSessionStore.getState().markFirstOutput(sessionId);
    });
    signal.addEventListener('abort', unsubscribeFirstOutput);

    // A queued card's place in line and a hosted detail's line of tasks: this
    // window runs no App.tsx, so it reads the line and follows it itself.
    void useSessionStore.getState().syncQueueSnapshot();
    const unsubscribeQueue = window.electronAPI.sessions.onQueueChanged((snapshot) => {
      useSessionStore.getState().setQueueSnapshot(snapshot);
    });
    signal.addEventListener('abort', unsubscribeQueue);

    // Snapshot pushes for the DB-resident half (session spawned/exited, task
    // retitled or moved).
    const unsubscribeChanged = window.electronAPI.monitor.onChanged((snapshot) => {
      useMonitorStore.getState().applySnapshot(snapshot);
      // This push fires precisely when a session spawned, changed status, or
      // exited, which is exactly when the session list this window holds goes
      // stale. Riding it keeps a hosted task detail's terminal bound to the live
      // session without a second subscription or a timer.
      void useSessionStore.getState().syncSessions();
    });
    signal.addEventListener('abort', unsubscribeChanged);

    // Keep the view in sync when it is changed from the main window. Subscribe to
    // the config STORE, not the config:changed IPC event: usePopOutBootstrap
    // already handles that event by kicking off an async loadConfig(), so a second
    // IPC subscriber would read config.monitor while that reload is still in
    // flight and hydrate the PRE-change value. Waiting for the store to actually
    // update is the race-free version.
    // Compare the monitor slice by VALUE, not reference: loadConfig() sets a
    // fresh structured-clone config on every config:changed broadcast, so the
    // references differ on EVERY config write anywhere in the app, monitor or
    // not. Re-hydrating on those clobbered a view edit still inside setView's
    // 400ms persist debounce - the just-toggled Projects checkbox visibly
    // reverted, and a further edit made in that reverted state persisted the
    // stale base. Value equality re-hydrates only when the monitor view truly
    // changed on disk (i.e. the main window wrote it).
    // Which tasks hold their one browser surface OFFSCREEN. A task detail hosted
    // in this window renders the Browser pill, whose badge reads that set,
    // and this renderer never mounts App.tsx - so without seeding and
    // subscribing here the pill reads dark for a browser that exists. Read once
    // (the set can predate this window by hours), then live on the push, which
    // this surface declares in its `channels`.
    void useSessionStore.getState().loadBrowserOffscreenTasks();
    const unsubscribeOffscreen = window.electronAPI.browser?.onOffscreenSurfaces?.((surfaces) => {
      useSessionStore.getState().setBrowserOffscreenTasks(surfaces);
    });
    if (unsubscribeOffscreen) signal.addEventListener('abort', unsubscribeOffscreen);
    // Which owners' pages have stopped (task #1226): the hosted pill's badge and
    // the cards' globes turn red from it. The same read-then-push as above.
    void useSessionStore.getState().loadBrowserCrashedTasks();
    const unsubscribeCrashed = window.electronAPI.browser?.onCrashedSurfaces?.((surfaces) => {
      useSessionStore.getState().setBrowserCrashedTasks(surfaces);
    });
    if (unsubscribeCrashed) signal.addEventListener('abort', unsubscribeCrashed);

    // A hosted task detail's Artifacts view lists from this window's own store,
    // and this renderer never mounts App.tsx, so it follows the push itself
    // (declared in this surface's `channels`).
    const unsubscribeArtifacts = window.electronAPI.localArtifacts.onChanged(handleArtifactsChanged);
    signal.addEventListener('abort', unsubscribeArtifacts);
    const unsubscribePublishEnded = window.electronAPI.localArtifacts.onPublishEnded((ended) => {
      useLocalArtifactsStore.getState().applyPublishEnded(ended);
    });
    signal.addEventListener('abort', unsubscribePublishEnded);
    const unsubscribeBuildEnded = window.electronAPI.localArtifacts.onBuildEnded((ended) => {
      useLocalArtifactsStore.getState().applyBuildEnded(ended);
    });
    signal.addEventListener('abort', unsubscribeBuildEnded);

    // A hosted task detail's workflow pane follows its task on this push, whoever
    // moves it. Only for a workflow a pane shows: the store reads every project's
    // workflows on a push, and nothing else in this window draws one.
    const unsubscribeWorkflows = window.electronAPI.workflows.onChanged((changed) => {
      const workflows = useWorkflowStore.getState();
      if (workflows.watchedDetails[changed.workflowId]) workflows.handleChanged(changed);
    });
    signal.addEventListener('abort', unsubscribeWorkflows);

    const unsubscribeConfig = useConfigStore.subscribe((state, previous) => {
      if (deepEqual(state.config.monitor, previous.config.monitor)) return;
      useMonitorStore.getState().hydrateView(state.config.monitor);
    });
    signal.addEventListener('abort', unsubscribeConfig);
  },

  hmrResync: () => {
    void useMonitorStore.getState().loadSnapshot();
    // Pattern B, as App.tsx's handler does for the main window: a hosted
    // task detail's launch overlay lifts only on `sessionFirstOutput`, which
    // main announces once per session, so a Fast Refresh re-reads it from
    // main's cache rather than wait for the next snapshot push.
    void useSessionStore.getState().syncSessions();
    void useSessionStore.getState().syncQueueSnapshot();
    // Pattern B for this window: main is the only authority for the offscreen
    // set, and a surface can sit unchanged across the whole session, so the
    // push alone leaves a hosted pill dark after a Fast Refresh.
    void useSessionStore.getState().loadBrowserOffscreenTasks();
    void useSessionStore.getState().loadBrowserCrashedTasks();
    void useConfigStore.getState().loadAgentList();
    void useLocalArtifactsStore.getState().loadKnownTasks();
    if (Object.keys(useWorkflowStore.getState().watchedDetails).length > 0) void useWorkflowStore.getState().loadAllWorkflows();
    void useWorkflowStore.getState().loadWatchedDetails();
  },

  inAppSurface: 'monitor-overlay',
};
