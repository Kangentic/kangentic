import { useEffect, useRef } from 'react';
import { SquareActivity, X } from 'lucide-react';
import { Trans, useLingui } from '@lingui/react/macro';
import { useOverlayPhase } from '../../hooks/useOverlayPhase';
import { useConfigStore } from '../../stores/config-store';
import { useMonitorStore } from '../../stores/monitor-store';
import { useBoardStore } from '../../stores/board-store';
import { useProjectStore } from '../../stores/project-store';
import { DetachableSurfaceHeader } from '../../pop-out/DetachableSurfaceHeader';
import { resyncBoardAfterMonitorWrite } from './resync-board-after-monitor-write';
import { Tooltip } from '../Tooltip';
import { LazyMonitor } from './LazyMonitor';
import { MonitorDetailLayer } from './MonitorDetailLayer';
import { BESIDE_RAIL_CLASS, PAGE_SHELL_CLASS, PAGE_SLIDE_CLASS } from '../layout/app-chrome';

/** Coalescing window for board-driven refetches while the monitor is open. */
const BOARD_REFETCH_DEBOUNCE_MS = 300;

/**
 * The Agent Monitor: a full-surface overlay between the title bar and status bar,
 * aggregating every live and recently-finished agent session across ALL projects.
 *
 * It deliberately reuses StatsPage's `z-[42]` rather than claiming a new slot in
 * the documented ladder (board windows 40, stats 42, command terminal 45, dialogs
 * 50, toasts 60). That is safe precisely because the two are mutually exclusive:
 * AppLayout closes one when the other opens, so they can never be mounted at
 * once. Do not widen the ladder for this surface.
 *
 * The Command Terminal layer is ABOVE this one (45), so AppLayout hides it when
 * the monitor opens. That is not tidiness: without it the monitor mounts under the
 * terminal's backdrop, which swallows every click, so the surface is present but
 * inert and the terminal appears to refuse to close. Its PTYs keep running, so
 * reopening the layer reattaches them.
 *
 * The pop-out button detaches it into its own OS window (PopOutMonitorRoot,
 * sharing MonitorBody so both hosts behave identically). AppLayout suppresses
 * this overlay whenever that pop-out is open.
 */
export function MonitorPage() {
  const { t } = useLingui();
  const close = useMonitorStore((state) => state.close);
  const statusBarVisible = useConfigStore((state) => state.config.statusBarVisible !== false);

  const overlay = useOverlayPhase(close, { variant: 'panel', skipEnterOnHmr: true });
  // The stable callback, not `overlay`, which is a new object each render.
  const { requestClose } = overlay;

  // Structural Escape (the documented dialog-Escape exception to the keybindings
  // registry). Bubble phase so popovers' capture-phase Escape wins first; gated
  // so a Settings drawer stacked above keeps its own.
  //
  // Also gated on an open dialog or menu, the check PopOutWindowFrame makes for
  // the detached monitor. This listener registers when the overlay mounts, so it
  // runs BEFORE a dialog opened later (a row's Delete confirm), and without the
  // gate one Escape cancelled the dialog and closed the monitor too. The dialog
  // is still in the DOM during this dispatch, so the query sees it.
  useEffect(() => {
    function handleEscape(event: KeyboardEvent) {
      if (event.key !== 'Escape') return;
      if (useConfigStore.getState().settingsOpen) return;
      if (document.querySelector('[data-dismissable-layer]')) return;
      requestClose();
    }
    document.addEventListener('keydown', handleEscape);
    return () => document.removeEventListener('keydown', handleEscape);
  }, [requestClose]);

  // Main's MONITOR_CHANGED push covers session lifecycle and every task write
  // that announces on the BoardEventBus (agent edits, moves, and desktop task
  // writes), debounced. The open board is a second signal for what this store
  // holds: an optimistic board edit lands here before main's push does, so
  // subscribing to it here (the main-window-only host) keeps the rows current in
  // the meantime. Mounted with the overlay, so it costs nothing while closed.
  //
  // The monitor's own writes run the other way: its row menu and task details
  // write straight to the IPC, and resyncBoardAfterMonitorWrite brings this board
  // up to date afterwards (which then lands here and refetches the rows).
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = useBoardStore.subscribe((state, previous) => {
      if (state.tasks === previous.tasks) return;
      if (timer) return;
      timer = setTimeout(() => {
        timer = null;
        void useMonitorStore.getState().loadSnapshot();
      }, BOARD_REFETCH_DEBOUNCE_MS);
    });
    return () => {
      if (timer) clearTimeout(timer);
      unsubscribe();
    };
  }, []);

  // Those resyncs run when each write SETTLES, and a move to Done settles only
  // after its suspend, reap and worktree removal, which take seconds on a large
  // `node_modules`. The board is under this overlay until then, so closing the
  // monitor first showed the moved card in its old column, its paused session
  // offering a Resume main refused. The move committed at its start, so a reload
  // on the way out finds the task where it is.
  //
  // Deferred one tick, and cancelled by the effect running again. StrictMode
  // (dev and the UI tier) runs this cleanup right after the first mount, and a
  // reload then refetches the monitor snapshot over a peek or activity push that
  // has just landed. A real close has no remount to cancel it.
  const closeResyncTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    if (closeResyncTimerRef.current !== null) {
      clearTimeout(closeResyncTimerRef.current);
      closeResyncTimerRef.current = null;
    }
    return () => {
      closeResyncTimerRef.current = setTimeout(() => {
        closeResyncTimerRef.current = null;
        const openProjectId = useProjectStore.getState().currentProject?.id;
        if (openProjectId) resyncBoardAfterMonitorWrite(openProjectId);
      }, 0);
    };
  }, []);

  return (
    // `data-dismiss-layer="monitor"`: this overlay hosts task-detail windows of its own
    // (MonitorDetailLayer below), so its dead space is genuinely "behind" them and must
    // light-dismiss like a board background. Scoped to `monitor` because this overlay
    // COVERS the board: a click here is not a click on the board and must never close the
    // board's windows underneath. Declared on the root rather than on MonitorBody's
    // scroller so the header, summary cards, and toolbar dead space dismiss too.
    <div
      className={`fixed ${BESIDE_RAIL_CLASS} right-0 top-10 ${statusBarVisible ? 'bottom-9' : 'bottom-0'} z-[42] ${PAGE_SHELL_CLASS}`}
      data-testid="monitor-page"
      data-dismiss-layer="monitor"
    >
      <div
        className={`h-full bg-surface border-t border-edge flex flex-col ${PAGE_SLIDE_CLASS} ${overlay.contentClassName}`}
        onAnimationEnd={overlay.onAnimationEnd}
      >
        {/* Identity on the left, the pop-out control in its predictable top-right
            slot, then the overlay close. The surface's own four-axis toolbar lives
            inside MonitorBody, never mixed into this header. */}
        <DetachableSurfaceHeader
          kind="monitor"
          params={{}}
          className="px-4 py-2.5"
          trailing={
            <Tooltip label={t`Close agent monitor`} keys="dialog.dismiss">
              <button
                type="button"
                onClick={() => overlay.requestClose()}
                className="p-1.5 hover:bg-surface-hover rounded text-fg-muted hover:text-fg transition-colors"
                aria-label={t`Close agent monitor`}
                data-testid="monitor-close"
              >
                <X size={16} />
              </button>
            </Tooltip>
          }
        >
          {/* The feature's identity glyph, matching the title-bar toggle. Not a
              branding activity mark: those all mean a STATE, so one here would read
              as "this monitor is idle" rather than naming the surface. */}
          <SquareActivity size={18} className="text-fg-muted flex-shrink-0" aria-hidden />
          <h1 className="text-sm font-semibold text-fg"><Trans>Agent Monitor</Trans></h1>
        </DetachableSurfaceHeader>

        <LazyMonitor />
      </div>

      {/* The in-app monitor hosts task details too: a row click always opens the
          detail HERE rather than sending the user to the board, so this layer has
          to exist in both hosts. Rendered as a sibling of the overlay panel (not
          inside it) because the layer portals to its own body-level host and
          floats above the monitor's own chrome. */}
      <MonitorDetailLayer leftInsetClass={BESIDE_RAIL_CLASS} />
    </div>
  );
}
