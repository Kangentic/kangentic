import { create, type StateCreator } from 'zustand';
import { ACTIVITY_TAB, type Session, type SessionUsage, type SessionEvent } from '../../shared/types';
import { reportRendererFailure } from '../utils/renderer-failure';
import { useProjectStore } from './project-store';
import { useUpdaterStore } from './updater-store';
import { useConfigStore } from './config-store';
import type { SessionStore, PendingTuiAnchor } from './session-store/types';
import { buildSessionByTaskId, hasSessionState, withSessionUpserted, withoutSessionsIndexed } from './session-store/session-index';
import { isLiveSessionStatus } from '../../shared/sessions/session-liveness';
import { createTaskChangesPanelSlice } from './session-store/task-changes-panel-slice';
import { createTransientSessionSlice, type TransientSessionEntry } from './session-store/transient-session-slice';
import { createShellPaneSlice, type PreservedShellPaneState } from './session-store/shell-pane-slice';
import { planTransientRecovery } from './session-store/transient-recovery';
import { registerSessionLifecycleHooks } from './session-lifecycle-hooks';
import { mergeRateLimitSnapshot } from '../utils/rate-limit-window';
import { claimArrivalFocus } from '../utils/terminal-arrival-focus';
import { forgetReasonStarts, noteReasonStart } from '../utils/activity-reason-start';
import { refreshPinnedStore, sharedModuleState } from './hmr-store-pin';

const MAX_EVENTS_PER_SESSION = 500;

/**
 * Reconcile a per-session cache map fetched from main against the
 * renderer store's snapshot of the same map.
 *
 * The cache (`cached`) is the authoritative key set: it contains
 * exactly the sessions that the main-process activity engine still
 * tracks. Any id present in `current` but absent from `cached` is
 * intentionally dropped - the main process has removed that session
 * (suspend, respawn, full removal) and the renderer entry is stale.
 *
 * For ids present in both maps, the store entry wins. An IPC push
 * (`onActivity`, `onUsage`, `onEvent`) may have delivered a fresher
 * value during the async gap between fetching the cache and applying
 * it; we don't want syncSessions to clobber that.
 *
 * Why not the simpler `{ ...cached, ...current }`: that variant
 * preserves entries that no longer exist in `cached`, leading to
 * indefinite leaks of `sessionActivity[id] = 'thinking'` (and
 * matching usage/events) for sessions the engine has already
 * dropped. HMR re-runs syncSessions on every renderer reload, so
 * the leak compounds across cycles.
 */
function reconcileCache<T>(
  cached: Record<string, T>,
  current: Record<string, T>,
): Record<string, T> {
  const result: Record<string, T> = {};
  for (const [sessionId, cachedValue] of Object.entries(cached)) {
    result[sessionId] = sessionId in current ? current[sessionId] : cachedValue;
  }
  return result;
}

/**
 * Like reconcileCache, but the LIVE SESSION LIST - not the fetched snapshot -
 * is the keyset authority for what counts as "still tracked".
 *
 * The plain reconcileCache evicts any store entry absent from `cached`. That
 * is correct for an UNSCOPED cache (it contains every live session), but wrong
 * for the PROJECT-SCOPED usage/events fetches: a live session in another
 * project (or one the project filter dropped because its projectId was
 * undefined mid-spawn) is absent from `cached` yet very much alive, and
 * dropping its last-known value flashes the card to the 0% baseline until the
 * next (buffered, throttled) push lands.
 *
 * So we additionally preserve any `current[id]` whose id is still in
 * `liveSessionIds`. Genuinely-gone sessions (absent from cached AND not live)
 * are still evicted, preserving the anti-'thinking'-leak contract that the
 * plain reconcileCache was built for.
 */
function reconcileLiveCache<T>(
  cached: Record<string, T>,
  current: Record<string, T>,
  liveSessionIds: Set<string>,
): Record<string, T> {
  const result = reconcileCache(cached, current);
  for (const [sessionId, currentValue] of Object.entries(current)) {
    if (!(sessionId in result) && liveSessionIds.has(sessionId)) {
      result[sessionId] = currentValue;
    }
  }
  return result;
}

/**
 * Apply what a sync learned about its own async gap to a reconciled
 * per-session map. The cache fetches are answered at the START of the sync,
 * alongside the list, so a session REMOVED during the gap is still in every
 * cache and `reconcileCache` would import its entry for a row the merge just
 * dropped (a dead session's usage back under an id nothing references, the
 * #661 context bar by another route); and a session that ARRIVED during the
 * gap is in no cache, so the value its push delivered would be dropped for a
 * row the merge kept. Both are the row-level gap rules mirrored onto the maps.
 * Found by the replica-convergence property test, not by a report.
 */
function settleSyncGap<T>(
  reconciled: Record<string, T>,
  current: Record<string, T>,
  removedDuringGap: ReadonlySet<string>,
  arrivedDuringGap: ReadonlySet<string>,
): Record<string, T> {
  if (removedDuringGap.size === 0 && arrivedDuringGap.size === 0) return reconciled;
  const result: Record<string, T> = {};
  for (const [sessionId, value] of Object.entries(reconciled)) {
    if (!removedDuringGap.has(sessionId)) result[sessionId] = value;
  }
  for (const sessionId of arrivedDuringGap) {
    if (sessionId in current && !(sessionId in result)) result[sessionId] = current[sessionId];
  }
  return result;
}

/**
 * Reconcile the spawn-progress map against the queryable main-process snapshot.
 *
 * The main map (`cached`) is the strict keyset authority - if main reports no
 * in-flight spawn for a task, the renderer must not show a "Starting agent..."
 * label for it. This is what clears the HMR-strand bug: a label whose clearing
 * push was lost in the listener gap (spawn finished, or spawn failed in the
 * catch path) is dropped on the next sync because main no longer reports it.
 *
 * Note the asymmetry vs reconcileLiveCache: a live session is a KEEP signal for
 * usage (the agent is alive, keep its numbers) but a DELETE signal for spawn
 * progress (the session exists, so the spawn is over - drop the label).
 *
 * We do NOT re-add a store-only label that main does not report, even with no
 * live session: that case is indistinguishable from a strand, and an actively
 * spawning task re-establishes its label via its next progress push within
 * milliseconds. For ids main DOES report, the store value wins (async-gap
 * preservation: a fresher phase label may have arrived during the fetch).
 */
function reconcileSpawnProgress(
  cached: Record<string, string>,
  current: Record<string, string>,
  liveTaskIds: Set<string>,
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [taskId, cachedLabel] of Object.entries(cached)) {
    if (liveTaskIds.has(taskId)) continue; // session arrived -> spawn done
    result[taskId] = taskId in current ? current[taskId] : cachedLabel;
  }
  return result;
}

/**
 * HMR-resilient IPC fetch.
 *
 * Returns the resolved value on success, or `undefined` when:
 *   - The preload method does not exist (older preload bundle while the
 *     renderer has HMR'd to newer code that calls a freshly-added IPC).
 *   - The IPC call itself rejected.
 *
 * Callers handle `undefined` by preserving the existing store value
 * instead of treating a missing fetch as "the engine has nothing to
 * report" (which would evict every entry and blank out the session
 * list / terminal bindings).
 *
 * Triggered by the failure mode where adding a new preload method
 * (e.g. `getActivityReasons`) and HMR-reloading the renderer leaves the
 * renderer expecting a method the running preload doesn't have. Without
 * this wrapper, `Promise.all` rejects, `syncSessions` throws, and the
 * Zustand store stays at its post-HMR initial empty state - terminals
 * lose their session binding.
 */
async function safeFetch<T>(
  label: string,
  fn: () => Promise<T> | undefined,
): Promise<T | undefined> {
  try {
    return await fn();
  } catch (error) {
    console.warn(`[syncSessions] ${label} failed (likely HMR / preload skew):`, error);
    // A packaged build ships its renderer and preload together, so there it is
    // not skew: the replica stays stale, and it reports.
    if (!__KANGENTIC_DEV__) reportRendererFailure('session_sync', 'fetch', error, { session_sync: { fetch: label } });
    return undefined;
  }
}

/** This module's mutable state, ONE object shared by every evaluation of the
 *  module through `import.meta.hot.data` (see .claude/rules/hmr-patterns.md,
 *  Pattern E). The pin refreshes the store's actions on a re-eval, so an old
 *  action still in flight and its new replacement must read and write the same
 *  object, never two copies of a `let`.
 *
 *  `syncController` aborts an in-flight syncSessions() when the project
 *  switches, including one a previous evaluation started. */
interface SessionModuleState {
  syncController: AbortController | null;
}
const sessionModuleState = sharedModuleState<SessionModuleState>(
  // @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
  import.meta.hot?.data,
  'sessionModuleState',
  () => ({ syncController: null }),
);

/** Transient session state preserved across HMR. Without this, the
 *  transientSessions map resets to {} on module re-evaluation, orphaning
 *  live PTY processes in the main process and causing duplicate spawns. */
// @ts-expect-error -- Vite handles import.meta.hot
const hmrTransientData: Record<string, unknown> | undefined = import.meta.hot?.data?.transientState;
const preservedTransientState = hmrTransientData as {
  transientSessions: Record<string, TransientSessionEntry>;
} | undefined;

/** Spawn progress labels preserved across HMR. Without this, a main-process
 *  emitSpawnProgress push that arrives pre-reload is dropped when the store
 *  re-initializes to defaults - leaving a stale "Initializing..." state on
 *  the task card that the user can't clear without a full app restart. */
// @ts-expect-error -- Vite handles import.meta.hot
const preservedSpawnProgress: Record<string, string> = import.meta.hot?.data?.spawnProgress ?? {};
// @ts-expect-error -- Vite handles import.meta.hot
const preservedPendingCommandLabel: Record<string, string> = import.meta.hot?.data?.pendingCommandLabel ?? {};

/** Conversation-viewer nav signals preserved across HMR. Without this, an HMR
 *  that re-evaluates this module resets conversationSessionId to null;
 *  useConversationWindowBridge keys on that field and treats null as "the user
 *  closed it," silently closing an open Conversation window mid-edit. */
// @ts-expect-error -- Vite handles import.meta.hot
const preservedConversationSessionId: string | null = import.meta.hot?.data?.conversationSessionId ?? null;
// @ts-expect-error -- Vite handles import.meta.hot
const preservedScrollToTurnUuid: string | null = import.meta.hot?.data?.scrollToTurnUuid ?? null;
// @ts-expect-error -- Vite handles import.meta.hot
const preservedPendingTuiAnchor: PendingTuiAnchor | null = import.meta.hot?.data?.pendingTuiAnchor ?? null;

/** The shell pane's wanted flags, view modes and mount counts, preserved across
 *  HMR. Without the mount counts, a store rebuilt with no pinned instance drops
 *  a mounted shell from the focused set and its terminal stops receiving output. */
// @ts-expect-error -- Vite handles import.meta.hot
const preservedShellPaneState: PreservedShellPaneState | undefined = import.meta.hot?.data?.shellPaneState;

// @ts-expect-error -- Vite handles import.meta.hot
if (import.meta.hot) {
  // @ts-expect-error -- Vite handles import.meta.hot
  import.meta.hot.dispose((data: Record<string, unknown>) => {
    const state = useSessionStore.getState();
    data.transientState = {
      transientSessions: state.transientSessions,
    };
    data.spawnProgress = state.spawnProgress;
    data.pendingCommandLabel = state.pendingCommandLabel;
    data.conversationSessionId = state.conversationSessionId;
    data.scrollToTurnUuid = state.scrollToTurnUuid;
    data.pendingTuiAnchor = state.pendingTuiAnchor;
    data.shellPaneState = {
      shellOpenEntities: state.shellOpenEntities,
      shellViewMode: state.shellViewMode,
      mountedShellPanes: state.mountedShellPanes,
    };
  });
}

/** Cancel any in-flight syncSessions() call. Called on project switch. */
export function cancelSync(): void {
  sessionModuleState.syncController?.abort();
  sessionModuleState.syncController = null;
}

/**
 * Session store composition. Three self-contained concerns are
 * extracted to slices under ./session-store/ (task-changes-panel,
 * usage-period, transient-session). The rest (session CRUD, sync, usage/events/activity,
 * UI hints, derived helpers) stays inline here because it's tightly
 * coupled and hard to split cleanly.
 *
 * HMR, in two layers. The PRIMARY one is the Pattern E instance pin at the
 * bottom of this file: the whole store survives a re-eval, so none of the state
 * below resets. That is load-bearing beyond convenience. A slice edit used to
 * hand the mounted tree a second, empty store, and `browserOpenTasks` /
 * `browserHeldTasks` reading empty unmounted every live Browser pane - an
 * Electron `<webview>` guest dies with its DOM node, so the agent lost the
 * browser it was driving. Measured with `scripts/hmr-guest-probe.mjs`.
 *
 * The pin also REFRESHES the preserved store (`refreshPinnedStore`): a re-eval
 * runs this initializer once more and copies only its new or changed actions and
 * any key the live store lacks. The live data is never touched, so the values
 * the initializer reads back from the stash above only matter on the first
 * evaluation after a cold boot or a full reload. Module state that actions share
 * lives in `sessionModuleState`, never in a `let`.
 *
 * The FALLBACK layer is the `import.meta.hot.dispose` stash above: the
 * transient-session pointers, spawnProgress, pendingCommandLabel and the
 * conversation-viewer nav signals. It is the pre-pin protection, kept for a
 * path with no pinned instance to inherit. Do not add a new value here
 * expecting it to survive a re-eval. Pin it instead.
 *
 * HMR re-sync: the `vite:afterUpdate` handler in App.tsx calls
 * `syncSessions()` after hot reload. Renaming syncSessions would
 * require updating that handler + the hmr-resync.test.ts unit test.
 */
const sessionStoreInitializer: StateCreator<SessionStore> = (set, get, api) => ({
  sessions: [],
  _sessionByTaskId: new Map(),
  activeSessionId: null,
  detailTaskId: null,
  detailTaskInitialEdit: false,
  taskEditRequest: null,
  artifactsViewRequest: null,
  dialogSessionIds: [],
  remoteDetailTaskIds: [],
  mobileTerminalStreamedSessionIds: [],
  terminalsElsewhere: [],
  pendingDetailWindowsProjectId: null,
  sessionsHydrated: false,
  scrollToEventKey: null,
  conversationSessionId: preservedConversationSessionId,
  conversationTab: null,
  conversationRequestId: 0,
  scrollToTurnUuid: preservedScrollToTurnUuid,
  // hmr-safe: one-shot cross-project handoff, alive only during an async project
  // switch; dropping it on a coincident HMR only skips an auto-open, no visible close.
  _pendingOpenConversation: null,
  _pendingScrollToTurnUuid: null,
  pendingTuiAnchor: preservedPendingTuiAnchor,
  sessionUsage: {},
  latestRateLimits: null,
  sessionFirstOutput: {},
  sessionActivity: {},
  sessionActivityReason: {},
  sessionMessageTrails: {},
  sessionEvents: {},
  queueSnapshot: { columns: [], global: [] },
  pendingCommandLabel: preservedPendingCommandLabel,
  spawnProgress: preservedSpawnProgress,
  _pendingOpenTaskId: null,
  // hmr-safe: one-shot handoff, armed only across an async project switch; dropping
  // it on a coincident HMR just skips an auto-open (re-click the indicator), no
  // visible corruption. Same call as `_pendingOpenConversation` above.
  _pendingOpenCommandTerminal: false,
  setPendingOpenCommandTerminal: (value) => set({ _pendingOpenCommandTerminal: value }),

  setPendingOpenTaskId: (id) => set({ _pendingOpenTaskId: id }),

  syncSessions: async () => {
    // Abort any prior in-flight sync (e.g. user switched projects quickly)
    sessionModuleState.syncController?.abort();
    const controller = new AbortController();
    sessionModuleState.syncController = controller;
    const { signal } = controller;

    const currentProjectId = useProjectStore.getState().currentProject?.id;

    // Snapshot session references before async gap -- used to detect
    // IPC-delivered updates that arrive during the gap.
    const preAsyncSessions = new Map(get().sessions.map((s) => [s.id, s]));

    // Sessions list is always unscoped -- sidebar needs cross-project data.
    // Usage/events are scoped to current project; activity, first-output and
    // spawn-progress are unscoped (small maps; keyset reconciled against the
    // live session list below). Parallelize all IPC calls; they're independent.
    //
    // Each call is wrapped in safeFetch so a missing preload method (HMR
    // skew: renderer ahead of preload) or a transient IPC failure does
    // NOT throw out of Promise.all and leave the store at its post-HMR
    // initial empty state. Successful calls reconcile normally; missing
    // ones preserve the existing store snapshot. The optional-call
    // operator on the newer methods handles a running preload that predates
    // them.
    const sessionsApi = window.electronAPI.sessions;
    const tasksApi = window.electronAPI.tasks;
    const [
      freshSessions,
      cachedUsage,
      cachedActivity,
      cachedReasons,
      cachedEvents,
      cachedFirstOutput,
      cachedSpawnProgress,
      cachedMessageTrails,
    ] = await Promise.all([
      safeFetch('list', () => sessionsApi.list()),
      safeFetch('getUsage', () => sessionsApi.getUsage(currentProjectId)),
      safeFetch('getActivity', () => sessionsApi.getActivity()),
      safeFetch('getActivityReasons', () => sessionsApi.getActivityReasons?.()),
      safeFetch('getEventsCache', () => sessionsApi.getEventsCache(currentProjectId)),
      safeFetch('getFirstOutput', () => sessionsApi.getFirstOutput?.()),
      safeFetch('getSpawnProgress', () => tasksApi.getSpawnProgress?.()),
      safeFetch('getMessageTrails', () => sessionsApi.getMessageTrails?.()),
    ]);
    if (signal.aborted) return false;

    // Sessions list is foundational - if it failed, bail without
    // mutating store state. Better to keep stale data than to wipe the
    // session list and unmount every xterm.
    if (!freshSessions) {
      console.warn('[syncSessions] sessions.list() failed; preserving existing state');
      return false;
    }

    const currentState = get();
    const postAsyncSessions = new Map(currentState.sessions.map((s) => [s.id, s]));

    // Merge: use server data as base, but preserve IPC-delivered updates
    // that arrived during the async gap (detected by reference change).
    const mergedSessions: Session[] = [];
    for (const freshSession of freshSessions) {
      const preAsync = preAsyncSessions.get(freshSession.id);
      const postAsync = postAsyncSessions.get(freshSession.id);
      // Held when this sync started, gone now: the row was REMOVED during the
      // async gap (a removal push, a To Do eviction, a reset or resume that
      // replaced it under a new id), and main's list was issued before that
      // removal. Taking the stale copy would resurrect a session main has
      // already dropped. A session id is minted once per spawn, so "present
      // before, absent after" is only ever a removal, never a legitimate
      // return.
      if (preAsync && !postAsync) continue;
      // If the store's reference changed during the async gap,
      // an IPC listener updated this session -- keep the fresher version.
      if (postAsync && preAsync && postAsync !== preAsync) {
        mergedSessions.push(postAsync);
        continue;
      }
      mergedSessions.push(freshSession);
    }
    // The mirror case: a row NOT held when this sync started, held now, and
    // absent from main's list ARRIVED during the gap (a spawn's status push
    // landed after the list was issued). It is main's truth as of after the
    // snapshot, and a running session gets no further status push for as long
    // as it stays running, so dropping it here left a live agent invisible
    // until the next sync.
    const freshIds = new Set(freshSessions.map((session) => session.id));
    for (const [sessionId, postAsync] of postAsyncSessions) {
      if (!preAsyncSessions.has(sessionId) && !freshIds.has(sessionId)) mergedSessions.push(postAsync);
    }
    // The same two gap facts, applied to every per-session map below: the
    // cache snapshots were taken alongside the list and are exactly as stale.
    const removedDuringGap = new Set([...preAsyncSessions.keys()].filter((sessionId) => !postAsyncSessions.has(sessionId)));
    const arrivedDuringGap = new Set([...postAsyncSessions.keys()].filter((sessionId) => !preAsyncSessions.has(sessionId)));
    const settle = <T,>(reconciled: Record<string, T>, current: Record<string, T>): Record<string, T> =>
      settleSyncGap(reconciled, current, removedDuringGap, arrivedDuringGap);

    const stillExists = currentState.activeSessionId
      && mergedSessions.some((s) => s.id === currentState.activeSessionId);

    // Live sets: a session the engine still actively tracks. Using the shared
    // running||queued predicate so exited / suspended rows in the list stay
    // evictable. These - not the project-scoped fetch - are the keyset
    // authority for the per-session maps, so a live session never loses its
    // last-known derived state just because the project filter scoped its
    // usage out.
    const isLive = (session: Session) => isLiveSessionStatus(session.status);
    const liveSessionIds = new Set(mergedSessions.filter(isLive).map((s) => s.id));
    const liveTaskIds = new Set(mergedSessions.filter(isLive).map((s) => s.taskId));

    // spawnProgress: reconcile against the queryable main map. Cleared for any
    // task that now has a live session (spawn done) and for any label the main
    // map no longer holds (the clearing push may have been lost in an HMR
    // listener gap). HMR/preload skew (undefined fetch) -> preserve current
    // minus tasks that already have a live session.
    const nextSpawnProgress = cachedSpawnProgress
      ? reconcileSpawnProgress(cachedSpawnProgress, currentState.spawnProgress, liveTaskIds)
      : Object.fromEntries(
          Object.entries(currentState.spawnProgress).filter(([taskId]) => !liveTaskIds.has(taskId)),
        );

    // pendingCommandLabel (terminal overlay hint, no main-side source): prune
    // entries orphaned by HMR - a task with neither a live session nor an
    // in-flight spawn can never show its boot overlay again. Conservative: any
    // still-booting/live label is kept and cleared on the normal push path.
    const nextPendingCommandLabel = Object.fromEntries(
      Object.entries(currentState.pendingCommandLabel).filter(
        ([taskId]) => liveTaskIds.has(taskId) || taskId in nextSpawnProgress,
      ),
    );

    // For usage/events: reconcile via reconcileLiveCache - the live session
    // list is the keyset authority, so a running session keeps its last-known
    // value even when the project-scoped fetch omits it (cross-project, or a
    // mid-spawn undefined projectId). Genuinely-gone sessions are still
    // evicted, preserving the anti-'thinking'-leak contract.
    //
    // For activity/activityReason: keep plain reconcileCache. Those fetches
    // are UNSCOPED, so the cache already covers every live session; live-keep
    // would be a no-op and could mask a legitimate activity clear.
    //
    // For firstOutput: reconcile against the main tracker (authoritative,
    // unscoped) so a running session that already produced output is not
    // flashed back to its boot state after an HMR reset of this map.
    //
    // When a fetch returned undefined (HMR skew or transient failure),
    // we preserve the existing store map instead of treating it as an
    // empty cache. An empty cache would evict every entry, which is the
    // exact failure mode we're guarding against.
    //
    // latestRateLimits: fold every cached entry with rateLimits through the
    // per-window merge (order-independent for realistic inputs, where a genuine
    // rollover advances resetsAt by a whole window, far past the merge epsilon;
    // the epsilon relation is not strictly transitive at the boundary). This both
    // seeds the snapshot on first sync and, on a re-sync, never regresses it: an
    // IPC-delivered update that arrived during the async gap has already
    // populated the store, and the merge rejects a cached value that is not
    // fresher. Fresher means a higher reset generation (main stamps one per free
    // usage reset), else a higher same-window value. So a stale suspended entry
    // still carrying a pre-reset number cannot bring it back. Without this
    // fold the global snapshot would stay null until the next status update,
    // leaving a noticeable gap on app start. Reference identity is preserved
    // when nothing changed, so a no-op re-sync does not re-render ContextBars.
    // The merge also drops every window whose resetsAt has passed, so a
    // suspended session whose last report still carries a lapsed 5h window
    // cannot bring that bar back beside a session that reports only 7d.
    let nextLatestRateLimits = currentState.latestRateLimits;
    if (cachedUsage) {
      const nowMs = Date.now();
      for (const [sessionId, usage] of Object.entries(cachedUsage)) {
        if (usage.rateLimits) {
          nextLatestRateLimits = mergeRateLimitSnapshot(nextLatestRateLimits, {
            rateLimits: usage.rateLimits,
            capturedAt: nowMs,
            sourceSessionId: sessionId,
          }, nowMs);
        }
      }
    }
    if (cachedReasons) {
      const receivedAt = Date.now();
      for (const [sessionId, reason] of Object.entries(cachedReasons)) noteReasonStart(sessionId, reason, receivedAt);
    }
    set({
      sessions: mergedSessions,
      // In the same commit as the list, so the panel's switch key changes in the render
      // that changes its collapse, and the height snaps rather than slides (AppLayout).
      sessionsHydrated: true,
      _sessionByTaskId: buildSessionByTaskId(mergedSessions),
      activeSessionId: stillExists ? currentState.activeSessionId : null,
      sessionUsage: cachedUsage
        ? settle(reconcileLiveCache(cachedUsage, currentState.sessionUsage, liveSessionIds), currentState.sessionUsage)
        : currentState.sessionUsage,
      latestRateLimits: nextLatestRateLimits,
      sessionActivity: cachedActivity
        ? settle(reconcileCache(cachedActivity, currentState.sessionActivity), currentState.sessionActivity)
        : currentState.sessionActivity,
      sessionActivityReason: cachedReasons
        ? settle(reconcileCache(cachedReasons, currentState.sessionActivityReason), currentState.sessionActivityReason)
        : currentState.sessionActivityReason,
      // Message trails: unscoped and main-authoritative (main retains a trail
      // past exit and prunes on registry removal), so plain reconcileCache like
      // activity - the snapshot is the keyset, a push that landed during the
      // async gap keeps its fresher value.
      sessionMessageTrails: cachedMessageTrails
        ? settle(reconcileCache(cachedMessageTrails, currentState.sessionMessageTrails), currentState.sessionMessageTrails)
        : currentState.sessionMessageTrails,
      sessionEvents: cachedEvents
        ? settle(reconcileLiveCache(cachedEvents, currentState.sessionEvents, liveSessionIds), currentState.sessionEvents)
        : currentState.sessionEvents,
      sessionFirstOutput: cachedFirstOutput
        ? settle(reconcileCache(cachedFirstOutput, currentState.sessionFirstOutput), currentState.sessionFirstOutput)
        : currentState.sessionFirstOutput,
      spawnProgress: nextSpawnProgress,
      pendingCommandLabel: nextPendingCommandLabel,
    });

    // Re-pair surviving Command Terminal PTYs to their windows. Main keeps
    // transient PTYs alive across a renderer reload, but the (project, slot) map
    // is renderer-only memory - HMR preserves it via import.meta.hot.data, a full
    // reload does not - so without this a live conversation is left with nothing
    // pointing at it, and the project's terminal count exceeds its window count.
    //
    // Unconditional, per-slot, and cross-project by design. It used to be gated on
    // "this project has no tracked entries", so one freshly spawned terminal
    // permanently blocked re-pairing of that project's other survivors, and
    // wrapped in `if (currentProjectId)`, so a background project's terminals were
    // never recovered at all. It also dealt out `slot-1, slot-2, ...` over a
    // uuid-sorted list, which could put someone else's conversation under
    // "Command Terminal 1". The slot now arrives on the session row, so pairing is
    // exact; the planner keeps already-paired entries verbatim, which is what
    // makes running on every sync (Fast Refresh included) safe for their labels.
    const recoveredTransientSessions = planTransientRecovery({
      sessions: mergedSessions,
      transientSessions: get().transientSessions,
    });
    if (recoveredTransientSessions) set({ transientSessions: recoveredTransientSessions });

    return true;
  },

  spawnSession: async (input) => {
    const session = await window.electronAPI.sessions.spawn(input, useProjectStore.getState().currentProject?.id ?? null);
    set((s) => {
      const sessions = [...s.sessions.filter((sess) => sess.id !== session.id && sess.taskId !== session.taskId), session];
      return {
        sessions,
        _sessionByTaskId: buildSessionByTaskId(sessions),
        activeSessionId: session.id,
      };
    });
    return session;
  },

  killSession: async (id) => {
    await window.electronAPI.sessions.kill(id);
    set((s) => {
      const sessions = s.sessions.map((sess) =>
        sess.id === id ? { ...sess, status: 'exited' as const, exitCode: -1 } : sess
      );
      return { sessions, _sessionByTaskId: buildSessionByTaskId(sessions) };
    });
  },

  resetSession: async (taskId, projectId) => {
    await window.electronAPI.sessions.reset(taskId, projectId ?? useProjectStore.getState().currentProject?.id ?? null);
    set((s) => {
      const sessions = s.sessions.filter((session) => session.taskId !== taskId);
      return { sessions, _sessionByTaskId: buildSessionByTaskId(sessions) };
    });
  },

  suspendSession: async (taskId, projectId) => {
    const stampedProjectId = projectId ?? useProjectStore.getState().currentProject?.id ?? null;
    // Optimistically mark session as suspended, as the user's (main records the
    // Pause button's pause as `'user'`), so the window's line under Resume does
    // not arrive a frame after the button. A row already paused keeps who paused
    // it: main answers that Pause with no push, so nothing would correct a stamp.
    set((state) => {
      const sessions = state.sessions.map((session) => {
        if (session.taskId !== taskId) return session;
        const suspendedBy = session.status === 'suspended' ? session.suspendedBy : 'user' as const;
        return { ...session, status: 'suspended' as const, suspendedBy };
      });
      return { sessions, _sessionByTaskId: buildSessionByTaskId(sessions) };
    });
    try {
      await window.electronAPI.sessions.suspend(taskId, stampedProjectId);
    } catch (error) {
      // A refused suspend leaves the optimistic row claiming a pause main never
      // made, over an agent that is still running. Ask main for the live
      // session before rethrowing, so the card stops reading as paused. No
      // caller is left to run the task detail's reconcile probe: the detail
      // closes before the suspend settles, and the card menu has no window.
      await get().reconcileSession(taskId, stampedProjectId).catch((reconcileError: unknown) => {
        // Reports a throw from writing the answer into the replica, which
        // leaves the card reading paused over a running agent; a rejection main
        // saw is dropped by the reporter.
        reportRendererFailure('session_sync', 'reconcile_after_refused_suspend', reconcileError);
        console.warn('[session-store] reconcile after a refused suspend failed', reconcileError);
      });
      throw error;
    }
  },

  resumeSession: async (taskId, resumePrompt, projectId) => {
    const newSession = await window.electronAPI.sessions.resume(taskId, resumePrompt, projectId ?? useProjectStore.getState().currentProject?.id ?? null);
    // A cancelled resume (a newer one, a phone Resume included, or a suspend,
    // reset or relocation) resolves null. Whatever cancelled it pushes the
    // task's real state, so there is nothing to write here.
    if (!newSession) return null;
    set((s) => {
      const sessions = [
        ...s.sessions.filter((sess) => sess.taskId !== taskId),
        newSession,
      ];
      return {
        sessions,
        _sessionByTaskId: buildSessionByTaskId(sessions),
        activeSessionId: newSession.id,
      };
    });
    return newSession;
  },

  resumeOnOpen: (taskId, projectId) => {
    // Asked for every open, since only main knows why a task is paused. Optional
    // calls: a store test runs with no bridge, and this must never fail an open.
    void window.electronAPI?.sessions?.resumeOnOpen?.(taskId, projectId ?? useProjectStore.getState().currentProject?.id ?? null)
      ?.catch((error: unknown) => {
        // report-ok: main's IPC wrap reports a handler's rejection, and the task opens in the
        // state it was in.
        console.warn('[session-store] resume on open failed', error);
      });
  },

  reconcileSession: async (taskId, projectId) => {
    const liveSession = await window.electronAPI.sessions.reconcile(taskId, projectId ?? useProjectStore.getState().currentProject?.id ?? null);
    if (!liveSession) {
      // Main has no LIVE session for this task. That includes the legitimate
      // "session is suspended" case (reconcileTaskSessionRef only returns
      // running/queued sessions), so we deliberately leave the renderer
      // cache alone here. Evicting would erase the Resume button for every
      // genuinely-suspended dialog open. The probe is a positive-heal tool
      // only; cleanup of stale suspended rows is the job of syncSessions or
      // explicit Reset.
      return null;
    }
    set((state) => {
      // Live session exists on main: make it the task's only row, in place if
      // its id is already listed (an in-place status fix) or appended if not
      // (a respawn under a new id). The in-place case used to leave a stale
      // suspended sibling in front of the live row, which is exactly the
      // shape this probe exists to heal; see `withSessionUpserted`.
      //
      // Clear any in-flight spawn progress label for this task: a real
      // session has arrived, so the "Initializing..." indicator is done.
      // Mirrors upsertSession's behavior so a healed session doesn't leave
      // a stale spawnProgress entry stranded on the task card.
      const { [liveSession.taskId]: _removed, ...remainingProgress } = state.spawnProgress;
      return {
        ...withSessionUpserted(state.sessions, liveSession),
        spawnProgress: remainingProgress,
      };
    });
    return liveSession;
  },

  setActiveSession: (id) => set({ activeSessionId: id }),

  selectActiveSession: (id) => {
    // A tab click is a user gesture naming a terminal that has not mounted yet,
    // so it claims arrival focus. The bottom panel is not a window: clicking its
    // tab moves no layer's `focusedWindowId`, so without this claim the arbiter
    // would keep handing focus to an open detail window and the newly selected
    // tab would mount unfocused. ACTIVITY_TAB names no session, and passing null
    // clears any standing claim.
    claimArrivalFocus(id === ACTIVITY_TAB ? null : id);
    set({ activeSessionId: id });
    // Persist the user's tab choice to AppConfig so it survives project switch
    // and app restart. Skip non-persistable selections: null, the activity tab
    // sentinel, sessions outside the current project, or transient sessions.
    if (id === null || id === ACTIVITY_TAB) return;
    const session = get().sessions.find((s) => s.id === id);
    if (!session || session.transient) return;
    const currentProjectId = useProjectStore.getState().currentProject?.id;
    if (!currentProjectId || session.projectId !== currentProjectId) return;
    const existing = useConfigStore.getState().config.lastActiveTaskByProject ?? {};
    if (existing[currentProjectId] === session.taskId) return;
    const updated = { ...existing, [currentProjectId]: session.taskId };
    // Optimistically update the local config store so back-to-back calls
    // (e.g. rapid project-switch + tab-click) read the latest value rather
    // than a pre-IPC stale snapshot.
    useConfigStore.setState((state) => ({
      config: { ...state.config, lastActiveTaskByProject: updated },
      globalConfig: { ...state.globalConfig, lastActiveTaskByProject: updated },
    }));
    window.electronAPI.config.set({ lastActiveTaskByProject: updated });
  },

  // The edit flag resets when its option is absent, so a later open can never
  // inherit a stale edit intent from the open before it.
  //
  // Every click that opens a task passes through here, and nothing else does: a
  // project switch writes `detailTaskId` with `setState`, a restored window is
  // rebuilt without it, and an agent's `open_pane` never reaches it (see
  // `.claude/rules/agent-driven-focus.md`). So this is where an open resumes a
  // task the idle timeout paused. A switch back to a project asks for the windows
  // it restores on its own (`resumeRestoredTasks`). An edit open is the form,
  // not the agent. It is also where an open closes the Updates page, which a
  // launch can open on by itself and which would cover the task.
  //
  // An edit open also raises `taskEditRequest`, in the same write. The flag
  // above reaches only a window this open creates. A task whose window is
  // already open, or was closed while its Browser pane was live and so is only
  // parked, gets focused or un-parked instead, and without the request its
  // Edit did nothing.
  setDetailTaskId: (id, options) => {
    const editRequested = id !== null && !!options?.initialEdit;
    set((state) => ({
      detailTaskId: id,
      detailTaskInitialEdit: editRequested,
      taskEditRequest: editRequested ? { taskId: id } : state.taskEditRequest,
      // Only the chip's open carries it, and every other open drops it.
      artifactsViewRequest: id !== null && options?.artifactsView ? { taskId: id } : null,
    }));
    if (id) useUpdaterStore.getState().closePage();
    if (id && !options?.initialEdit) get().resumeOnOpen(id);
  },
  // A new object every time, which is what makes a repeat request a change.
  requestTaskEdit: (taskId) => set({ taskEditRequest: { taskId } }),
  takeArtifactsViewRequest: (taskId) => {
    if (get().artifactsViewRequest?.taskId === taskId) set({ artifactsViewRequest: null });
  },
  claimDialogSession: (sessionId) =>
    set((state) =>
      state.dialogSessionIds.includes(sessionId)
        ? state
        : { dialogSessionIds: [...state.dialogSessionIds, sessionId] },
    ),
  releaseDialogSession: (sessionId) =>
    set((state) => ({ dialogSessionIds: state.dialogSessionIds.filter((id) => id !== sessionId) })),
  setPendingDetailWindowsProjectId: (projectId) => set({ pendingDetailWindowsProjectId: projectId }),
  setScrollToEventKey: (key) => set({ scrollToEventKey: key }),
  setConversationSessionId: (id, tab = null) => set((state) => (id === null
    ? { conversationSessionId: null, conversationTab: null }
    : { conversationSessionId: id, conversationTab: tab, conversationRequestId: state.conversationRequestId + 1 })),
  setScrollToTurnUuid: (uuid) => set({ scrollToTurnUuid: uuid }),
  setPendingOpenConversation: (id) => set({ _pendingOpenConversation: id }),
  setPendingScrollToTurnUuid: (uuid) => set({ _pendingScrollToTurnUuid: uuid }),
  setPendingTuiAnchor: (anchor) => set({ pendingTuiAnchor: anchor }),

  upsertSession: (session) => {
    set((state) => {
      // The pushed row becomes its task's only row: replaced in place when its
      // id is already listed, appended on a respawn under a new id. See
      // `withSessionUpserted` for why the in-place case must evict too.
      //
      // Clear spawn progress when a real session arrives (progress is done) -
      // EXCEPT when the arriving row is itself 'suspended'. A suspended row is
      // not "a real session arrived", it is the opposite: main suspends a
      // session as the FIRST step of a respawn (model change, agent handoff,
      // effort respawn, session switch) and keeps the label in flight for the
      // whole unlocked Phase 2 gap that follows (see
      // suspendLiveSessionForRespawn in task-move.ts). Clearing here made the
      // renderer disagree with main's own queryable map
      // (TASK_GET_SPAWN_PROGRESS still held the label) and flashed the
      // "Resume session" Play button / "Paused" chip for that whole window.
      // Mirrors the carve-out getTaskProgress documents at
      // task-progress.ts:152-167. clearSpawnProgress is the sole authority for
      // retiring a label.
      //
      // KNOWN GAP, not a claim of completeness: only task-move.ts's two park
      // lanes (Done, auto_spawn=false) clear explicitly. The other genuine
      // parks suspend through applySuspendDbWrites (session-reconcile.ts) or
      // executeKillSession and never clear - SESSION_SUSPEND (a manual pause),
      // the idle-timeout suspend, the kill_session action, project-relocate,
      // and auto-spawn-reconcile. Before this carve-out the unconditional
      // clear below masked that; now a label still in flight when one of those
      // fires survives here and getTaskProgress renders it instead of the
      // Resume button, until the 120s TTL sweeps it. Fixing those call sites
      // is follow-up work in their own subsystems, not here. Note
      // restartSessionForSettingsChange shares applySuspendDbWrites and is a
      // RESPAWN, so a blanket clear inside that helper would be wrong.
      if (session.status === 'suspended') {
        return withSessionUpserted(state.sessions, session);
      }
      const { [session.taskId]: _removed, ...remainingProgress } = state.spawnProgress;
      return { ...withSessionUpserted(state.sessions, session), spawnProgress: remainingProgress };
    });
  },

  updateSessionStatus: (id, updates) => {
    set((s) => {
      const sessions = s.sessions.map((sess) =>
        sess.id === id ? { ...sess, ...updates } : sess
      );
      return { sessions, _sessionByTaskId: buildSessionByTaskId(sessions) };
    });
  },

  removeSession: (sessionId) => {
    forgetReasonStarts([sessionId]);
    set((state) => (
      // Same reference when nothing is held: Zustand skips the notify, so a
      // removal for a session this window never saw (another project's, or a
      // teardown that raced ahead of the row ever arriving) costs no render.
      hasSessionState(state, sessionId) ? withoutSessionsIndexed(state, [sessionId]) : state
    ));
  },

  updateUsage: (sessionId, data) => {
    set((s) => {
      const next: Partial<SessionStore> = {
        sessionUsage: { ...s.sessionUsage, [sessionId]: data },
      };
      if (data.rateLimits) {
        // Merge per window rather than overwriting: a sibling session carrying
        // a stale cached report must not clobber a fresher one, which is what
        // made the pill flip-flop every ~5s. A free usage reset still lands,
        // because main stamps it as a higher generation. Lapsed windows drop out.
        const nowMs = Date.now();
        const merged = mergeRateLimitSnapshot(s.latestRateLimits, {
          rateLimits: data.rateLimits,
          capturedAt: nowMs,
          sourceSessionId: sessionId,
        }, nowMs);
        if (merged !== s.latestRateLimits) {
          next.latestRateLimits = merged;
        }
      }
      return next;
    });
  },

  markFirstOutput: (sessionId) => {
    set((s) => ({
      sessionFirstOutput: { ...s.sessionFirstOutput, [sessionId]: true },
    }));
  },

  updateActivity: (sessionId, state, reason) => {
    // The Activity column names a reason only once it has lasted a while. Noted
    // before the set, so the updater stays pure.
    if (reason !== undefined) noteReasonStart(sessionId, reason, Date.now());
    set((s) => {
      const updates: Partial<SessionStore> = {
        sessionActivity: { ...s.sessionActivity, [sessionId]: state },
      };
      if (reason !== undefined) {
        updates.sessionActivityReason = { ...s.sessionActivityReason, [sessionId]: reason };
      }
      return updates;
    });
  },

  updateMessageTrail: (sessionId, entries) => {
    set((state) => ({ sessionMessageTrails: { ...state.sessionMessageTrails, [sessionId]: entries } }));
  },

  addEvent: (sessionId, event) => {
    set((s) => {
      const existing = s.sessionEvents[sessionId] || [];
      const updated = [...existing, event];
      // Cap at MAX_EVENTS_PER_SESSION to keep DOM bounded
      const capped = updated.length > MAX_EVENTS_PER_SESSION
        ? updated.slice(-MAX_EVENTS_PER_SESSION)
        : updated;
      return { sessionEvents: { ...s.sessionEvents, [sessionId]: capped } };
    });
  },

  batchUpdateUsage: (entries: Map<string, SessionUsage>) => {
    set((s) => {
      const merged = { ...s.sessionUsage };
      let latestRateLimits = s.latestRateLimits;
      const nowMs = Date.now();
      for (const [sessionId, data] of entries) {
        merged[sessionId] = data;
        if (data.rateLimits) {
          // Fold each entry through the per-window merge, so the
          // result is order-independent for realistic inputs (a genuine rollover
          // advances resetsAt by a whole window, far past the merge epsilon): a
          // stale entry iterated last cannot clobber a fresher one from earlier
          // in the batch. Lapsed windows drop out.
          latestRateLimits = mergeRateLimitSnapshot(latestRateLimits, {
            rateLimits: data.rateLimits,
            capturedAt: nowMs,
            sourceSessionId: sessionId,
          }, nowMs);
        }
      }
      const next: Partial<SessionStore> = { sessionUsage: merged };
      if (latestRateLimits !== s.latestRateLimits) {
        next.latestRateLimits = latestRateLimits;
      }
      return next;
    });
  },

  batchAddEvents: (entries: Array<{ sessionId: string; event: SessionEvent }>) => {
    set((s) => {
      const merged = { ...s.sessionEvents };
      for (const { sessionId, event } of entries) {
        const existing = merged[sessionId] || [];
        const updated = [...existing, event];
        merged[sessionId] = updated.length > MAX_EVENTS_PER_SESSION
          ? updated.slice(-MAX_EVENTS_PER_SESSION)
          : updated;
      }
      return { sessionEvents: merged };
    });
  },

  clearEvents: (sessionId) => {
    set((s) => {
      const { [sessionId]: _removed, ...rest } = s.sessionEvents;
      return { sessionEvents: rest };
    });
  },

  setPendingCommandLabel: (taskId, label) => {
    set((s) => ({ pendingCommandLabel: { ...s.pendingCommandLabel, [taskId]: label } }));
  },
  clearPendingCommandLabel: (taskId) => {
    set((s) => {
      const { [taskId]: _removed, ...rest } = s.pendingCommandLabel;
      return { pendingCommandLabel: rest };
    });
  },

  setSpawnProgress: (taskId, label) => {
    if (label === null) {
      set((s) => {
        const { [taskId]: _removed, ...rest } = s.spawnProgress;
        return { spawnProgress: rest };
      });
    } else {
      set((s) => ({ spawnProgress: { ...s.spawnProgress, [taskId]: label } }));
    }
  },

  getRunningCount: () => get().sessions.filter((s) => s.status === 'running').length,
  getQueuedCount: () => get().sessions.filter((s) => s.status === 'queued').length,
  setQueueSnapshot: (snapshot) => set({ queueSnapshot: snapshot }),
  syncQueueSnapshot: async () => {
    const snapshot = await window.electronAPI.sessions.getQueueSnapshot();
    set({ queueSnapshot: snapshot });
  },

  ...createTaskChangesPanelSlice(set, get, api),
  ...createTransientSessionSlice(preservedTransientState)(set, get, api),
  ...createShellPaneSlice(preservedShellPaneState, claimArrivalFocus)(set, get, api),
});

const createSessionStore = () => create<SessionStore>(sessionStoreInitializer);

// HMR instance pinning (Pattern E, see .claude/rules/hmr-patterns.md): this
// module's only runtime exports are the non-component `useSessionStore` and
// `cancelSync`, so it is not a React Fast Refresh boundary. A re-eval - most
// often an edit to one of the ./session-store/ slices, not to this file - would
// otherwise construct a SECOND store while the mounted tree re-binds to it,
// serving every consumer empty state for a commit. That is not a cosmetic
// flicker here: `browserOpenTasks` / `browserHeldTasks` reading empty makes
// TaskDetailBody drop its `browserSlot`, and an Electron `<webview>` guest dies
// with its DOM node, so the agent's live browser is destroyed and main stands up
// a hand-off lane.
// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
const preservedSessionStore: ReturnType<typeof createSessionStore> | undefined = import.meta.hot?.data?.sessionStore;
// The pinned instance takes this evaluation's new and changed actions, so an
// action a merge adds arrives with no reload (the #1052 gap).
if (preservedSessionStore) refreshPinnedStore(preservedSessionStore, sessionStoreInitializer);

export const useSessionStore = preservedSessionStore ?? createSessionStore();

// Hand project-store the session action it needs, rather than letting it
// import this module. That import used to close the renderer store graph's only
// cycle, and Vite answers a circular-import invalidate with a full page reload -
// which destroys every live Browser pane guest. See ./session-lifecycle-hooks.ts.
registerSessionLifecycleHooks({
  killTransientSessionForProject: (projectId) =>
    useSessionStore.getState().killTransientSessionForProject(projectId),
});

// Must stay BELOW the declaration above, in its own block: the dispose block
// near the top of this file runs its callback later (so its forward reference to
// useSessionStore is safe), but this assignment executes immediately and would
// hit the temporal dead zone if it were folded in there.
// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
if (import.meta.hot) {
  // @ts-expect-error -- Vite handles import.meta.hot
  import.meta.hot.data.sessionStore = useSessionStore;
  // Deliberately NO `accept(() => invalidate())` here, unlike the other Pattern E
  // stores. This module sits in an import CYCLE that cannot be designed away:
  // session-store needs the arrival-focus arbiter (`claimArrivalFocus`), the
  // arbiter needs `resolveFocusedWindowTerminal`, and resolving which terminal
  // the user is looking at needs session state - so utils/dictation-target.ts
  // imports back. Vite answers an `invalidate()` from inside a cycle with
  //     page reload src/renderer/stores/session-store.ts (circular import invalidate)
  // and a full page reload destroys every live Browser pane <webview> guest, which
  // is the exact bug the pin above exists to prevent. The refresh above is what
  // keeps an edit to this file from leaving stale actions; the re-eval reaches it
  // through the importers either way. Measured with `scripts/hmr-guest-probe.mjs`.
}
