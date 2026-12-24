/**
 * Session-update coalescer.
 *
 * Single funnel for every session-store push mutation that can re-render a
 * board TaskCard (usage, activity-log events, spawn progress, session status,
 * activity state, first output, exit, idle-timeout). It does two jobs:
 *
 *   1. Coalesce. High-frequency usage/event pushes are batched into one
 *      microtask flush, so N pushes that arrive in the same event-loop turn
 *      cause one React render instead of N. (React 19 auto-batches the set()
 *      calls in flush.)
 *   2. Drag gate, for RELOADS ONLY. Session pushes are NOT held during a drag:
 *      usage, activity events, spawn progress, status, first output, and exit all
 *      apply immediately, because a card that stops reporting while an unrelated
 *      task is dragged reads as the app hanging, and a re-render never disturbs
 *      dnd-kit anyway (droppables register in a `useEffect(..., [id])` and the
 *      default measuring strategy is WhileDragging, so only a card HEIGHT change
 *      re-measures, and every card is height-stable by construction). What IS
 *      held is a background-originated full reload (`enqueueReload`): an
 *      agent-driven `loadBoard()` / `loadBacklog()` / `loadConfig()` landing
 *      mid-drag replaces the sortable item set, and `SortableContext` compares
 *      `items` as id strings by value, so a mid-gesture reconcile re-measures the
 *      lane and disables transforms, snapping displaced cards. Reloads are parked
 *      while a drag is active and flushed once on drag end, deduped by key so N
 *      agent events that each requested a reload collapse to one. When idle they
 *      run immediately. User-initiated reloads (drop, detail-dialog actions,
 *      project switch, confirm dialogs, drag-cancel) do NOT route through here;
 *      they already fire at or after drag end. The optimistic move/drop never
 *      routes through here either (it lives in board-store).
 *   3. Drag-end signal. `onBoardDragEnd` lets another renderer subsystem defer
 *      its own expensive work for the length of a gesture and resume when the
 *      gate clears, including via the watchdog and blur backstops below.
 *
 * Usage and events keep their dedicated batch store actions (`batchUpdateUsage`
 * / `batchAddEvents`) for efficient last-write-wins / append semantics. The
 * side-effect-bearing handlers (auto-focus, notifications, auto-name) run their
 * thunk synchronously in `enqueueSessionUpdate`; `pendingThunks` is retained as
 * the documented mechanism should a hold ever be reintroduced, and it flushes in
 * arrival order so lifecycle ordering would stay correct (`upsertSession` clears
 * `spawnProgress[taskId]`).
 *
 * HMR: a board drag never survives a module reload (every `<DndContext>`
 * re-keys via `hmrGeneration`), and App.tsx's `vite:afterUpdate` handler
 * re-fetches authoritative state from the main process, which supersedes any
 * buffered renderer-side push. So on HMR we DISCARD buffers and reset the gate -
 * `resetCoalescerForHmr()` is called from that handler. The buffers and the gate
 * are still ONE object for every evaluation of this module (Pattern A). The effect
 * that asks for agent-driven reloads keeps the copy it was mounted with, while the
 * board's drag handlers pick up the newest one, so a gate of its own would let a
 * reload land mid-drag.
 */
import type { SessionEvent, SessionUsage } from '../../shared/types';
import { sharedModuleState } from '../stores/hmr-store-pin';
import { useSessionStore } from '../stores/session-store';

/**
 * The closed set of background reloads that route through the drag gate. The
 * shared 'board' key (used by both auto-move in App.tsx and agent invalidation
 * in useAgentDrivenInvalidation.ts) is what collapses their reloads to one.
 */
export type ReloadKey = 'board' | 'backlog' | 'config' | 'applyConfig';

// @ts-expect-error -- Vite handles import.meta.hot; tsc's "module": "commonjs" doesn't support it
const hotData: Record<string, unknown> | undefined = import.meta.hot?.data;
const coalescer = sharedModuleState(hotData, 'sessionUpdateCoalescer', () => ({
  pendingUsage: new Map<string, SessionUsage>(),
  pendingEvents: [] as Array<{ sessionId: string; event: SessionEvent }>,
  pendingThunks: [] as Array<() => void>,
  /** Keyed so repeated reload requests during a drag (e.g. 'board') collapse to the last reload. */
  pendingReloads: new Map<ReloadKey, () => void>(),
  dragActive: false,
  /** Consumers own their subscriptions. A module that re-evaluates adds one more
   *  listener, and resuming a consumer with nothing deferred is a no-op. */
  dragEndListeners: new Set<() => void>(),
  flushScheduled: false,
  /** See `DRAG_GATE_WATCHDOG_MS`. */
  dragGateWatchdogTimer: null as ReturnType<typeof setTimeout> | null,
  /** The `blur` listener on `window` during a drag, so whichever copy ends the drag removes it. */
  blurListener: null as (() => void) | null,
}));
const { pendingUsage, pendingEvents, pendingThunks, pendingReloads, dragEndListeners } = coalescer;

/**
 * Whether a board drag is currently in progress. Read by a renderer subsystem
 * that defers expensive main-thread work for the length of a gesture. The xterm
 * WRITE queue deliberately does not read it (see `shouldHold` in useTerminal:
 * xterm writes cause no React render, and holding them only dumped the burst on
 * drop); xterm CONSTRUCTION is the kind of work this is for.
 */
export function isBoardDragActive(): boolean {
  return coalescer.dragActive;
}

/**
 * Subscribe to board-drag-end. Fires after `endBoardDrag()` has cleared the gate
 * and flushed (also via the 30s watchdog and the window-blur backstop, which
 * both route through `endBoardDrag`). Returns an unsubscribe function.
 */
export function onBoardDragEnd(listener: () => void): () => void {
  dragEndListeners.add(listener);
  return () => { dragEndListeners.delete(listener); };
}

function notifyDragEndListeners(): void {
  // Copy first so an unsubscribe during iteration cannot skip a listener.
  for (const listener of Array.from(dragEndListeners)) {
    try {
      listener();
    } catch {
      // A listener throwing must not block the others or the flush path.
    }
  }
}

/**
 * Backstop against a permanently stuck reload gate. dnd-kit does not fire
 * onDragEnd / onDragCancel when the <DndContext> unmounts mid-drag (a view or
 * project switch) or when the window loses a pointerup (Windows alt-tab to an
 * overlapping window). Either leaves dragActive stuck true, parking every
 * agent-driven loadBoard() forever - the "MCP-created task only appears after
 * the next drag" bug. The unmount cleanup in useBoardDragDrop and the blur
 * flush below recover promptly; this timer is the last-resort guarantee that
 * the gate cannot stay closed without a live drag. 30s is comfortably longer
 * than any real drag (including hover-to-autoscroll), so a premature fire only
 * costs one mid-drag reload's frame jitter, and the timer re-arms on the next
 * drag.
 */
const DRAG_GATE_WATCHDOG_MS = 30_000;

function clearDragGateWatchdog(): void {
  if (coalescer.dragGateWatchdogTimer !== null) {
    clearTimeout(coalescer.dragGateWatchdogTimer);
    coalescer.dragGateWatchdogTimer = null;
  }
}

/**
 * Flush the gate if the window loses focus mid-drag. A blurred window cannot
 * receive the pointerup that ends a drag, so dnd-kit may never fire onDragEnd
 * (it cancels on visibilitychange, but not on a plain blur such as alt-tab to
 * an overlapping window or a DevTools focus steal). Exported for unit tests.
 * Worst case if a real drag is mid-flight when focus is stolen: that one drag
 * loses jitter protection for its remainder, a perf nicety, not correctness.
 */
export function flushDragGateOnWindowBlur(): void {
  if (!coalescer.dragActive) return;
  console.warn('[reload-gate] window blur during active drag; flushing gate');
  endBoardDrag();
}

function removeBlurListener(): void {
  if (coalescer.blurListener !== null && typeof window !== 'undefined') {
    window.removeEventListener('blur', coalescer.blurListener);
  }
  coalescer.blurListener = null;
}

function flush(): void {
  coalescer.flushScheduled = false;

  const store = useSessionStore.getState();

  // Usage and activity-log events apply even mid-drag. Neither can change a card's
  // HEIGHT, which is the only thing that disturbs a drag: dnd-kit's ResizeObserver
  // is live only while dragging and re-measures the whole tail of a lane when a card
  // resizes. Freezing them instead froze every context bar on the board for the
  // length of the gesture, which is far more disruptive than the render it avoided.
  if (pendingUsage.size > 0) {
    const usageCopy = new Map(pendingUsage);
    pendingUsage.clear();
    store.batchUpdateUsage(usageCopy);
  }

  if (pendingEvents.length > 0) {
    const eventsCopy = [...pendingEvents];
    pendingEvents.length = 0;
    store.batchAddEvents(eventsCopy);
  }

  // Everything below stays parked for the drag. Thunks can mount the context footer
  // on a spawn (a real height change), and reloads can change the sortable item set
  // itself - `SortableContext` compares `items` as id strings by value, so a
  // mid-gesture reconcile re-measures the lane AND disables transforms, snapping
  // displaced cards. `endBoardDrag()` clears the flag and calls flush() directly.
  //
  // Parking thunks is all-or-nothing on purpose: they flush in arrival order, which
  // is what keeps lifecycle ordering correct (`upsertSession` clears
  // `spawnProgress[taskId]`). Letting some through mid-drag could invert that order.
  if (coalescer.dragActive) return;

  if (pendingThunks.length > 0) {
    const thunksCopy = [...pendingThunks];
    pendingThunks.length = 0;
    for (const thunk of thunksCopy) thunk();
  }

  // Reloads drain last. They are independent full re-fetches (loadBoard etc.)
  // with no ordering dependency on the session-push thunks above.
  if (pendingReloads.size > 0) {
    const reloadsCopy = [...pendingReloads.values()];
    pendingReloads.clear();
    for (const reload of reloadsCopy) reload();
  }
}

function schedule(): void {
  // NOT held during a board drag. Usage and activity-log events cannot disturb a
  // drag: `TaskCard` never subscribes to `events` at all, and the usage path only
  // moves the context bar's width and percent text inside a footer whose layout is
  // deliberately always rendered (see TaskCard's "card height is STABLE" note), so
  // no card changes height. Height is what actually matters here - dnd-kit's
  // ResizeObserver is live only while dragging and re-measures the whole tail of a
  // lane when a card resizes; a plain re-render never triggers it, because
  // droppables register in a `useEffect(..., [id])` and the default measuring
  // strategy is WhileDragging, not Always.
  //
  // The microtask coalescing below is the load-bearing half and stays.
  if (coalescer.flushScheduled) return;
  coalescer.flushScheduled = true;
  queueMicrotask(flush);
}

/** Queue a usage update (last write wins per session). */
export function enqueueUsage(sessionId: string, data: SessionUsage): void {
  pendingUsage.set(sessionId, data);
  schedule();
}

/** Queue an activity-log event (appended in arrival order). */
export function enqueueEvent(sessionId: string, event: SessionEvent): void {
  pendingEvents.push({ sessionId, event });
  schedule();
}

/**
 * Run a side-effect-bearing session push (activity, status, spawn progress, first
 * output). Runs immediately, preserving synchronous in-order behavior and keeping
 * intermediate states like spawn-progress phases visible.
 *
 * These used to be parked for the duration of a board drag, which froze every
 * card's activity indicator until the drop - agents are independent of a board
 * gesture, so a card that stops reporting while you drag an unrelated task reads as
 * the app hanging. The hold was justified by a claim that a re-render "forces
 * dnd-kit to re-measure on the pointer-move thread", which is not how dnd-kit
 * works: droppables register in a `useEffect(..., [id])` and the default measuring
 * strategy is WhileDragging, so a re-render re-measures nothing.
 *
 * What DOES disturb a drag is a card changing HEIGHT, because dnd-kit runs a
 * ResizeObserver while dragging that re-measures every card below the one that
 * resized. That is now prevented at the source: the activity mark is height-neutral
 * by construction, and TaskCard's running-state spinner is structurally identical
 * to `ContextUsageFooter`, so a resolving model name no longer grows the card.
 *
 * `pendingThunks` and the drain in `flush()` are retained: `endBoardDrag()` still
 * flushes anything parked by an older code path, and the buffer is the documented
 * mechanism for reintroducing a hold if one is ever needed again.
 */
export function enqueueSessionUpdate(thunk: () => void): void {
  thunk();
}

/**
 * Run a background-originated full reload (`loadBoard` / `loadBacklog` /
 * `loadConfig` / `applyConfigChange`). When no board drag is active it runs
 * immediately, preserving the pre-existing behavior (callers keep their own
 * upstream debounce). While a drag is active it is held, keyed by `ReloadKey`
 * so repeated requests collapse to one reload, and flushed on drag end - so an
 * agent-driven reconcile never re-renders a sortable lane mid-gesture. Only
 * background pushes (agent invalidation, auto-move, kangentic.json / label-color
 * file watches) route through here; user-initiated reloads already fire at or
 * after drag end.
 */
export function enqueueReload(key: ReloadKey, thunk: () => void): void {
  if (coalescer.dragActive) {
    if (__KANGENTIC_DEV__) {
      console.debug('[reload-gate] parked reload', key, '(drag active, flushes on drag end)');
    }
    pendingReloads.set(key, thunk);
    return;
  }
  thunk();
}

/** Mark the start of a board drag. While active, background reloads are held. */
export function beginBoardDrag(): void {
  if (__KANGENTIC_DEV__) console.debug('[reload-gate] begin board drag');
  coalescer.dragActive = true;
  // Arm the stuck-gate backstop and listen for a focus-stealing blur that
  // would swallow the drag's pointerup. Both clear in endBoardDrag.
  clearDragGateWatchdog();
  coalescer.dragGateWatchdogTimer = setTimeout(() => {
    console.warn(
      '[reload-gate] watchdog fired after',
      DRAG_GATE_WATCHDOG_MS,
      'ms with no drag end; force-clearing a stuck drag gate',
    );
    endBoardDrag();
  }, DRAG_GATE_WATCHDOG_MS);
  // Remove before add so a stray begin without a paired end cannot stack a
  // second listener, mirroring the clearDragGateWatchdog() re-arm above.
  removeBlurListener();
  if (typeof window !== 'undefined') {
    window.addEventListener('blur', flushDragGateOnWindowBlur);
    coalescer.blurListener = flushDragGateOnWindowBlur;
  }
}

/**
 * Mark the end of a board drag and flush everything that was held. Call this
 * synchronously at the top of handleDragEnd / handleDragCancel, before any
 * await, so the buffer stops growing while the async drop resolves. Idempotent:
 * the watchdog or a blur flush may call it before the real drag end does.
 */
export function endBoardDrag(): void {
  if (__KANGENTIC_DEV__) {
    console.debug('[reload-gate] end board drag, held reloads:', pendingReloads.size);
  }
  clearDragGateWatchdog();
  removeBlurListener();
  coalescer.dragActive = false;
  flush();
  // Resume any consumer that deferred work for the drag.
  notifyDragEndListeners();
}

/**
 * Discard all buffered updates and reset the gate. Called from App.tsx's
 * `vite:afterUpdate` handler: the resync there re-fetches authoritative state
 * from the main process, so buffered renderer-side pushes are stale and must
 * not be applied.
 */
export function resetCoalescerForHmr(): void {
  pendingUsage.clear();
  pendingEvents.length = 0;
  pendingThunks.length = 0;
  pendingReloads.clear();
  clearDragGateWatchdog();
  removeBlurListener();
  coalescer.dragActive = false;
  coalescer.flushScheduled = false;
  // Notify (do NOT clear) so a deferred consumer resumes after the HMR reset.
  // A consumer that did not remount on the Fast Refresh keeps a valid
  // subscription; resuming one with nothing deferred is a no-op.
  notifyDragEndListeners();
}
