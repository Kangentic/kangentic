/**
 * Orchestrates the per-project warm-switch cache: snapshot the
 * outgoing project's slice state, restore the incoming project's
 * snapshot when available, fall through to the IPC fan-out + hard
 * reset on cold misses.
 *
 * Pairs with `src/renderer/stores/project-cache.ts`. The cache module
 * holds the map; this hook decides when to capture, when to restore,
 * and what cold-path reset looks like.
 *
 * Why a hook and not inline in App.tsx: this is the renderer-side
 * lifecycle of `project-cache.ts`. Co-locating them gives the cache
 * layer one home, lets the hook grow its own unit/integration tests
 * without going through the full app render, and keeps App.tsx
 * focused on top-level wiring rather than per-project lifecycle.
 *
 * The hook reads stores via `getState()` rather than selectors. The
 * effect only depends on `currentProject`; the store accessors must
 * not become reactive dependencies or the effect would re-run on
 * every unrelated store mutation and over-snapshot.
 */
import { useEffect, useRef } from 'react';
import type { Project, SessionEvent } from '../../shared/types';
import { useBoardStore } from '../stores/board-store';
import { savedOpenBoardId } from '../stores/board-store/open-board-slice';
import { EMPTY_LANE_PINS } from '../stores/board-store/lane-pins';
import { useBacklogStore } from '../stores/backlog-store';
import { useConfigStore } from '../stores/config-store';
import { useSessionStore, cancelSync } from '../stores/session-store';
import { useUsageDashboardStore } from '../stores/usage-dashboard-store';
import {
  isWarmProject,
  markProjectSeen,
  snapshotProject,
  getProjectSnapshot,
} from '../stores/project-cache';
import { restoreWorkspaceForProject, resumeRestoredTasks } from '../window-manager/persistence/restore-workspace';
import { reopenCommandTerminalPanelAfterRestart } from '../components/command-bar/reopen-panel';
import { captureRetainedTasks, pruneRetainedTasks, planWindowRetention } from '../window-manager/bridge/retained-task-snapshots';
import { useWindowStore } from '../window-manager/store/window-store';
import { showConversationExpiredNotices } from '../lib/conversation-expired-toast';
import { reportRendererFailure } from '../utils/renderer-failure';

export function useProjectSwitchEffect(currentProject: Project | null): void {
  // Tracks the project we last rendered so we can snapshot its store
  // state at switch-away. Held in a ref rather than derived state so
  // the effect closure can read the previous id without becoming a
  // dependency (we only want to react to currentProject changes).
  const previousProjectIdRef = useRef<string | null>(null);

  useEffect(() => {
    const previousProjectId = previousProjectIdRef.current;

    // HMR parity: a Vite Fast Refresh runs App.tsx's `vite:afterUpdate` handler,
    // which calls `loadCurrent()` / `loadProjects()` and replaces `currentProject`
    // with a NEW object that has the SAME id. That reference change re-fires this
    // effect even though no project switch happened. Running the switch logic then
    // wrongly resets per-project view state - notably `dialogSessionIds: []`, which
    // wipes the claims of HMR-preserved detail windows. Those windows do not
    // re-claim (their claim effect is keyed on `session?.id`, unchanged across
    // HMR), so the bottom-panel focus set collapses and every non-active window's
    // PTY output is suppressed (a frozen, unresizable terminal). A same-id re-fire
    // is never a real switch, and `vite:afterUpdate` already re-syncs board /
    // config / sessions on its own, so this effect must be inert here.
    if (previousProjectId !== null && previousProjectId === (currentProject?.id ?? null)) {
      return;
    }

    // Capture the outgoing project's slice state before we mutate the
    // stores. Skip self-switches (same id) and the initial cold mount
    // (no previous project to snapshot).
    if (previousProjectId && previousProjectId !== (currentProject?.id ?? null)) {
      // Persist the OUTGOING project's window layout FIRST, before snapshotting its
      // config and before the incoming restore mutates the window store. The
      // per-window debounced save (useWorkspacePersistence) may not have fired yet -
      // e.g. a window closed in the last 500ms - so without this, switching away and
      // back would restore a stale, pre-close layout. Reading the live window store
      // here, keyed by the explicit outgoing id, keeps the two consistent (never a
      // cross-project write); doing it before the snapshot means the warm-switch
      // restore (which sets config from the snapshot) carries the corrected layout.
      useConfigStore.getState().saveWorkspaceForProject(
        previousProjectId,
        useWindowStore.getState().serializeWorkspace(),
      );

      // Now that the outgoing project's conversation windows are captured in its
      // blob, close them promptly: unlike task-detail windows (removed by
      // useWindowAutoCloseOnDone's board-membership check, which deliberately
      // skips conversation windows since their anchor is a session id, not a
      // taskId), nothing else removes a conversation window on switch. Closing
      // here - synchronously, before the incoming restore runs - means a
      // carried-over window never appears on the destination project, with no
      // cold-path flash. The destination's own conversation windows (if any)
      // are added back by restoreWorkspaceForProject below.
      const closeWindow = useWindowStore.getState().closeWindow;
      for (const managedWindow of Object.values(useWindowStore.getState().windows)) {
        if (managedWindow.kind === 'conversation') {
          closeWindow(managedWindow.id);
        }
      }

      // Retain the outgoing project's task-detail windows that host a MOUNTED
      // Browser pane: showing, or hidden and held after the user put it away.
      // An Electron <webview> guest dies the moment its DOM node is unmounted,
      // so this is the only way an agent in a backgrounded project can keep
      // driving its own pane. Everything else still closes: retention is
      // bounded to a surface the user deliberately opened, and a retained
      // window drops its terminal, so the standing cost is one composited
      // zero-opacity webview per pane and nothing else.
      // `retainAnchors` and `snapshotTaskIds` are deliberately different sets:
      // only THIS project's windows may be newly retained, but every already-
      // retained window's frozen row must survive the prune. See
      // `planWindowRetention` for why collapsing them breaks retention.
      const { browserOpenTasks, browserHeldTasks } = useSessionStore.getState();
      const { retainAnchors, snapshotTaskIds } = planWindowRetention(
        Object.values(useWindowStore.getState().windows),
        new Set([...browserOpenTasks, ...browserHeldTasks]),
      );
      // Freeze the rows these windows will render from: the board store is
      // project-scoped and is about to stop holding them. Only the outgoing
      // project's own rows are present here, so an already-retained window's
      // snapshot is carried by the prune set rather than re-captured.
      captureRetainedTasks(
        useBoardStore.getState().tasks.filter((candidate) => snapshotTaskIds.has(candidate.id)),
      );
      pruneRetainedTasks(snapshotTaskIds);
      useWindowStore.getState().retainWindows(previousProjectId, retainAnchors);

      const boardState = useBoardStore.getState();
      const backlogState = useBacklogStore.getState();
      const configState = useConfigStore.getState();
      const sessionState = useSessionStore.getState();
      snapshotProject(previousProjectId, {
        board: {
          tasks: boardState.tasks,
          swimlanes: boardState.swimlanes,
          archivedTasks: boardState.archivedTasks,
          archivedTotalCount: boardState.archivedTotalCount,
          olderLabelCounts: boardState.olderLabelCounts,
          olderCountByBoard: boardState.olderCountByBoard,
          archivedFullyLoaded: boardState.archivedFullyLoaded,
          shortcuts: boardState.shortcuts,
          automations: boardState.automations,
          boardProfiles: boardState.boardProfiles,
        },
        backlog: backlogState.items,
        config: configState.config,
        view: {
          detailTaskId: sessionState.detailTaskId,
          // activeSessionId is intentionally NOT snapshotted; see the
          // comment in ProjectSnapshot. Warm restore re-derives it from
          // config.lastActiveTaskByProject below.
        },
      });

      // The Column Manager edits one board. A notification click or a folder
      // open can switch projects under it, and left open it would save the
      // outgoing board's drafts into the incoming one.
      if (boardState.boardManagerOpen) boardState.closeBoardManager();
    }

    previousProjectIdRef.current = currentProject?.id ?? null;

    if (currentProject) {
      // Invalidate any in-flight syncSessions() calls from a previous
      // cold switch. Cheap; safe to run on warm switches too.
      cancelSync();

      // The kangentic.json warning banner belongs to one project. Clear the
      // outgoing project's at once, then fetch this one's last apply: the
      // open-time push is dropped when it lands before the project is current,
      // which is the order a launch restore and an open by folder path take.
      useBoardStore.getState().setConfigWarnings([]);
      void useBoardStore.getState().fetchOpenConfigWarnings(currentProject.id);

      // Expired-conversation notices main held for this project: a launch
      // restore's recovery reports before the project is current here, and a
      // background project's whenever it ran. Main hands each out once, so a
      // switch back never repeats one (lib/conversation-expired-toast.ts).
      void showConversationExpiredNotices(currentProject.id);

      // Arm the bottom terminal panel to render collapsed from the first frame if this project
      // will restore detail windows. `dialogSessionIds` is cleared synchronously just below and
      // only repopulated asynchronously by the (cold-path: doubly-deferred) workspace restore, so
      // without this the panel would flash expanded for that gap. `workspaceByProject` is
      // renderer-authoritative and preserved across config reloads, so it is readable
      // synchronously even on a cold switch. Arming to null for a no-window destination also
      // disarms any prior arm, so it can never leak into a switch to an expanded project. The arm
      // is cleared once the restore for this project completes (warm + cold below).
      //
      // Only a `task-detail` window (default kind for a window with no persisted `kind`, i.e.
      // every pre-existing blob) claims a PTY and forces the collapse - a persisted conversation
      // window never claims `dialogSessionIds` (useWindowSessionClaims skips it), so it must not
      // arm this signal or the panel would collapse-then-reopen for no reason while it restores.
      const destinationHasPersistedDetailWindows = (
        useConfigStore.getState().config.workspaceByProject?.[currentProject.id]?.windows ?? []
      ).some((window) => (window.kind ?? 'task-detail') === 'task-detail');
      useSessionStore.getState().setPendingDetailWindowsProjectId(
        destinationHasPersistedDetailWindows ? currentProject.id : null,
      );

      const warmCacheHit = isWarmProject(currentProject.id);

      if (warmCacheHit) {
        // Pointer-swap path. The slices we restore here cover the full
        // board/backlog/config/view state. Sessions, sessionActivity,
        // sessionUsage, and sessionEvents are deliberately NOT in the
        // cache: those span projects (or are pushed incrementally) and
        // are kept fresh by `onStatus`/`onActivity`/`onUsage`/`onEvent`
        // listeners regardless of which project is current.
        const snapshot = getProjectSnapshot(currentProject.id)!;
        useBoardStore.setState({
          tasks: snapshot.board.tasks,
          swimlanes: snapshot.board.swimlanes,
          openBoardId: savedOpenBoardId(currentProject.id),
          archivedTasks: snapshot.board.archivedTasks,
          archivedTotalCount: snapshot.board.archivedTotalCount,
          olderLabelCounts: snapshot.board.olderLabelCounts,
          olderCountByBoard: snapshot.board.olderCountByBoard,
          archivedFullyLoaded: snapshot.board.archivedFullyLoaded,
          shortcuts: snapshot.board.shortcuts,
          automations: snapshot.board.automations,
          boardProfiles: snapshot.board.boardProfiles,
          // Not loaded until the read below confirms it. The snapshot may have
          // been taken before the list arrived, or an agent may have changed it.
          boardProfilesLoaded: false,
          // A lane pin is transient in-flight state for THIS project's board and
          // must never survive a switch. The cold path self-heals (loadBoard's
          // reconcile sees the pinned task absent from the new project's
          // payload and drops it), but this is a direct setState, not a payload
          // application, so it needs the explicit clear - and clearing on both
          // branches makes "pins never cross a project" a statable invariant
          // rather than an incidental one.
          lanePins: EMPTY_LANE_PINS,
          hydrated: true,
          loading: false,
        });
        // All three load in the background behind a cold board, so a quick switch
        // away can have cached any of them before it arrived.
        void useBoardStore.getState().loadBoardProfiles();
        void useBoardStore.getState().loadAutomations();
        void useBoardStore.getState().loadShortcuts();
        useBacklogStore.setState({
          items: snapshot.backlog,
          hydrated: true,
          loading: false,
        });
        useConfigStore.setState({ config: snapshot.config, loading: false });

        useSessionStore.setState({
          detailTaskId: snapshot.view.detailTaskId,
          // Reset activeSessionId so the re-derivation below is not
          // shadowed by a stale carry-over from the project we are
          // leaving. The TerminalPanel auto-select effect runs child-first
          // and may have written the previous project's session id here;
          // clearing it lets the lastActiveTaskByProject lookup land.
          activeSessionId: null,
          // Window-owned session claims are per-window and re-claimed when a
          // detail window re-renders against the live session list, so they
          // need no separate restore - clear them on switch.
          dialogSessionIds: [],
          // The conversation signal ("open/focus this conversation now") is
          // per-project, so drop it on switch; the window itself persists via the
          // workspace blob and restores below. A cross-project handoff re-arms the
          // signal via `_pendingOpenConversation` below.
          conversationSessionId: null,
          scrollToTurnUuid: null,
          pendingTuiAnchor: null,
        });

        // Re-derive the active tab from config rather than the live
        // store: the user's persisted choice (`lastActiveTaskByProject`)
        // is the single source of truth. Same logic as the cold path's
        // syncSessions().then() callback.
        const rememberedTaskId =
          useConfigStore.getState().config.lastActiveTaskByProject?.[currentProject.id];
        if (rememberedTaskId) {
          const sessionForTask = useSessionStore.getState()._sessionByTaskId.get(rememberedTaskId);
          if (
            sessionForTask
            && sessionForTask.projectId === currentProject.id
            && sessionForTask.status === 'running'
            && !sessionForTask.transient
          ) {
            useSessionStore.getState().setActiveSession(sessionForTask.id);
          }
        }

        // Open task detail dialog if a notification click set a pending task ID
        const pendingTaskId = useSessionStore.getState()._pendingOpenTaskId;
        if (pendingTaskId) {
          useSessionStore.getState().setPendingOpenTaskId(null);
          // agent-focus-ok: `_pendingOpenTaskId` is parked by a user gesture that
          // had to cross a project switch first (a notification click, a monitor
          // row), so the detail it reopens SHOULD take focus. The agent's
          // kangentic_browser_open_pane cannot reach here - it refuses outright
          // when its project is not the open one (`project-not-open`) rather than
          // parking an id. If a future agent path ever DOES park one, it must
          // carry its origin through to here.
          // See .claude/rules/agent-driven-focus.md.
          useSessionStore.getState().setDetailTaskId(pendingTaskId);
        }

        // Open the conversation viewer if a cross-project search hit queued one.
        const pendingConversation = useSessionStore.getState()._pendingOpenConversation;
        if (pendingConversation) {
          const pendingScrollToTurnUuid = useSessionStore.getState()._pendingScrollToTurnUuid;
          useSessionStore.getState().setPendingOpenConversation(null);
          useSessionStore.getState().setPendingScrollToTurnUuid(null);
          // Arm the scroll target before the session id so it is set when the
          // conversation window mounts and consumes it.
          if (pendingScrollToTurnUuid) {
            useSessionStore.getState().setScrollToTurnUuid(pendingScrollToTurnUuid);
          }
          useSessionStore.getState().setConversationSessionId(pendingConversation);
        }

        // Restore the persisted window layout. Warm switches keep sessions live,
        // so this resolves synchronously; a cheap setState lets the restored
        // windows appear with the board (no flash) without blocking the swap.
        restoreWorkspaceForProject(currentProject.id);
        if (previousProjectId) resumeRestoredTasks(currentProject.id);

        // The destination's windows are now in the window store, so the live
        // `dialogSessionIds` (reconciled next frame by useWindowSessionClaims) takes over the
        // collapse decision. Disarm the pending signal. On the warm path this whole effect is
        // synchronous, so this is effectively a no-op (warm never flashed); kept for symmetry.
        useSessionStore.getState().setPendingDetailWindowsProjectId(null);
      } else {
        // Cold path: fire the IPC fan-out and reset stale per-project
        // view state. After loads resolve, mark the project as seen so
        // the next switch to it takes the warm path.
        //
        // Clear the archive state BEFORE loadBoard so a leftover
        // archivedFullyLoaded:true from the previous project can neither keep
        // the old archive visible nor make this project's first loadBoard
        // fetch the full archive. archiveViewers is intentionally NOT reset:
        // it is refcounted by live component mount/unmount, not by switches.
        // `lanePins` is cleared here as well as on the warm branch above, so
        // "a pin never crosses a project" holds by construction rather than by
        // relying on loadBoard()'s reconcile happening to find the pinned task
        // absent from the new project's payload.
        // `automations` is cleared for the same reason as `lanePins`: it rides
        // loadBoard() as a fire-and-forget call rather than one of the awaited
        // coldLoads, so without this the new project's columns paint against
        // the OUTGOING project's rows until that read lands. Ids are per
        // project, so the visible effect is a column header counting zero, not
        // one project's automations shown under another's column.
        // `boardProfiles` rides loadBoard() the same way, and there the outgoing
        // project's list would show in every profile picker. `shortcuts` loads
        // after it, so a quick switch away would cache the outgoing project's.
        useBoardStore.setState({
          archivedTasks: [], archivedTotalCount: 0, olderLabelCounts: [], olderCountByBoard: {}, archivedFullyLoaded: false,
          lanePins: EMPTY_LANE_PINS,
          automations: [], automationsLoaded: false,
          boardProfiles: [], boardProfilesLoaded: false,
          shortcuts: [],
        });
        const coldLoads = Promise.all([
          useBoardStore.getState().loadBoard(),
          useBacklogStore.getState().loadBacklog(),
          useConfigStore.getState().loadConfig(),
        ]);

        // Clear per-project view state before syncing. This prevents
        // stale data from the previous project leaking into the new
        // project's terminal/events. sessionActivity, sessions, and
        // sessionUsage are intentionally preserved (cross-project /
        // harmless stale keys / would cause a flash-to-0%). Preserve
        // sessionEvents for stashed transient sessions (they have no
        // DB backup).
        const currentSessionState = useSessionStore.getState();
        const stashedTransientSessionIds = new Set(
          Object.values(currentSessionState.transientSessions)
            .map((entry) => entry.sessionId),
        );
        const preservedEvents: Record<string, SessionEvent[]> = {};
        for (const [sessionId, events] of Object.entries(currentSessionState.sessionEvents)) {
          if (stashedTransientSessionIds.has(sessionId)) {
            preservedEvents[sessionId] = events;
          }
        }
        useSessionStore.setState({
          activeSessionId: null,
          dialogSessionIds: [],
          detailTaskId: null,
          conversationSessionId: null,
          scrollToTurnUuid: null,
          pendingTuiAnchor: null,
          sessionEvents: preservedEvents,
        });

        useSessionStore.getState().syncSessions().then((applied) => {
          if (!applied) {
            useSessionStore.getState().setPendingOpenTaskId(null);
            return;
          }

          // Restore the last user-selected task tab for this project.
          // If the task no longer has a running session, fall through and
          // let TerminalPanel's auto-select pick a default.
          const rememberedTaskId =
            useConfigStore.getState().config.lastActiveTaskByProject?.[currentProject.id];
          if (rememberedTaskId) {
            const sessionForTask = useSessionStore.getState()._sessionByTaskId.get(rememberedTaskId);
            if (
              sessionForTask
              && sessionForTask.projectId === currentProject.id
              && sessionForTask.status === 'running'
              && !sessionForTask.transient
            ) {
              useSessionStore.getState().setActiveSession(sessionForTask.id);
            }
          }

          // Open task detail dialog if a notification click set a pending task ID
          const pendingTaskId = useSessionStore.getState()._pendingOpenTaskId;
          if (pendingTaskId) {
            useSessionStore.getState().setPendingOpenTaskId(null);
            useSessionStore.getState().setDetailTaskId(pendingTaskId);
          }

          // Open the conversation viewer if a cross-project search hit queued one.
          const pendingConversation = useSessionStore.getState()._pendingOpenConversation;
          if (pendingConversation) {
            const pendingScrollToTurnUuid = useSessionStore.getState()._pendingScrollToTurnUuid;
            useSessionStore.getState().setPendingOpenConversation(null);
            useSessionStore.getState().setPendingScrollToTurnUuid(null);
            // Arm the scroll target before the session id so it is set when the
            // conversation window mounts and consumes it.
            if (pendingScrollToTurnUuid) {
              useSessionStore.getState().setScrollToTurnUuid(pendingScrollToTurnUuid);
            }
            useSessionStore.getState().setConversationSessionId(pendingConversation);
          }

          // Restore the persisted window layout once the board + config loads AND
          // sessions have all resolved, so windows re-bind to live sessions and the
          // task-existence check sees the real board. Deferred off the switch's
          // critical path (the board paints first); skipped if a newer switch has
          // superseded this one mid-load.
          void coldLoads.then(
            () => {
              if (previousProjectIdRef.current !== currentProject.id) return;
              // Seen only once its own board has landed. A project marked seen while its load
              // was still in flight (loadBoard waits on lucide's icon map for a non-core column
              // icon) is snapshotted on the next switch away holding the PREVIOUS project's
              // board, and every warm switch back would paint that.
              markProjectSeen(currentProject.id);
              restoreWorkspaceForProject(currentProject.id);
              // A switch, never the launch restore: a restart lifts no pause.
              if (previousProjectId) resumeRestoredTasks(currentProject.id);
              void reopenCommandTerminalPanelAfterRestart(currentProject.id);
              // Restore for this project is complete (its detail windows, if any, are now in the
              // window store). Disarm the pending collapse signal; the live `dialogSessionIds`
              // (reconciled by useWindowSessionClaims) drives the panel from here. Guarded above
              // so a superseding switch keeps its own newer arm.
              useSessionStore.getState().setPendingDetailWindowsProjectId(null);
            },
            (error: unknown) => {
              // The board and backlog loads catch and report their own failures, so this is
              // the config load: the project opens with none of its windows restored. A
              // rejection main saw is dropped by the reporter, which leaves a throw from the
              // renderer's own load code.
              reportRendererFailure('projects', 'switch_load', error);
              // A board / backlog / config load rejected: no workspace will restore, so disarm
              // rather than leave the panel stuck collapsed. Skip if a newer switch superseded
              // this one (it owns the signal now).
              if (previousProjectIdRef.current !== currentProject.id) return;
              useSessionStore.getState().setPendingDetailWindowsProjectId(null);
            },
          );
        });
      }

      // Usage dashboard (#316 fix): a project switch re-points the 'project'
      // scope at a different DB, so reset transient view state (drill,
      // explicitly-viewed project) and refetch UNCONDITIONALLY while the page
      // is open - the selected range persists (it is a global preference),
      // only the data refreshes. The old status-bar restore gated on
      // "saved !== selected" and skipped the refetch on same-period switches,
      // leaving the previous project's totals on screen. No-ops when closed.
      useUsageDashboardStore.getState().onProjectSwitched();

      // The agent inventory follows the project: a remote project's is what its host has installed,
      // and CLI paths are per project. Unforced, so it is the cached list unless the project differs.
      useConfigStore.getState().loadAgentList().catch(() => undefined);
    } else {
      useBoardStore.setState({
        tasks: [], swimlanes: [], archivedTasks: [], archivedTotalCount: 0, olderLabelCounts: [], olderCountByBoard: {}, archivedFullyLoaded: false,
        lanePins: EMPTY_LANE_PINS,
        automations: [], automationsLoaded: false,
        boardProfiles: [], boardProfilesLoaded: false,
        shortcuts: [],
        configWarnings: [],
      });
      useSessionStore.setState({
        activeSessionId: null,
        dialogSessionIds: [],
        detailTaskId: null,
        conversationSessionId: null,
        scrollToTurnUuid: null,
        pendingTuiAnchor: null,
        pendingDetailWindowsProjectId: null,
      });
      // Reset effective config to global defaults (no project overrides)
      useConfigStore.getState().loadConfig();
      useConfigStore.getState().loadAgentList().catch(() => undefined);
    }
  }, [currentProject]);
}
