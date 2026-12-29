import { AgentTool, EventType, IdleReason } from '../../../shared/types';
import type { ActivityState, ActivityReason, SessionEvent } from '../../../shared/types';
import { requiresUserInteraction } from '../../../shared/activity-engine/activity-state';
import {
  DEFAULT_BG_SHELL_ESCAPE_HATCH_MS,
  DEFAULT_BG_SHELL_ONLY_GRACE_MS,
  DEFAULT_STALE_THINKING_TIMEOUT_MS,
  DEFAULT_STALE_AFTER_IDLE_HINT_MS,
  DEFAULT_STALE_AFTER_HEARTBEAT_FORCED_MS,
  DEFAULT_IDLE_STABILITY_WINDOW_MS,
  HELD_WATCHDOG_RECHECK_MS,
  RECENT_TRANSITIONS_RING_SIZE,
  PTY_CHUNK_BUCKET_MS,
  PTY_CHUNK_WINDOW_MS,
  LOG_ONLY_EVENTS,
  TURN_INITIATING_EVENTS,
  TURN_ENDING_EVENTS,
} from './shapes';
import type {
  ActivityEngineOptions,
  ActivityEngineCallbacks,
  ActivityStatsSnapshot,
  BackgroundShellServiceOutcome,
  SessionEngineState,
  TransitionRecord,
  TransitionTrigger,
} from './shapes';
import { snapshotCounters, formatCounterDelta } from './counter-snapshot';
import { createSessionEngineState } from './state-factory';
import { derivePredicate, deriveReason, deriveActivityAndReason, idleHintEndsTurn, sameReasonShape } from './predicate';
import {
  updateCounters,
  updatePermissionFlag,
  clearPermissionWait,
  releaseSubagentSlots,
  isInternalAgentToolEvent,
  rememberPendingServiceShellId,
} from './event-handlers';
import { buildWatchdogHolds, findActiveWatchdogHold } from './watchdog';
import type { WatchdogHold } from './watchdog';

/**
 * Single-predicate activity engine.
 *
 * The state is `'thinking'` IFF:
 *   - permissionPending is false (permission is reported as `'permission'`)
 *   - AND any of:
 *     - turnActive (a thinking event fired and no idle event has fired since)
 *     - subagentDepth > 0
 *     - activeBackgroundShellIds.size + anonymousBackgroundShellCount > 0
 *
 * `Idle` events explicitly clear `turnActive` and re-evaluate the
 * predicate. If counters still hold, the session stays thinking. When
 * all counters clear, the predicate returns idle (subject to the
 * stability window).
 *
 * Background shells that exit naturally without firing a hook are
 * reclaimed by the bg-shell sole-holder grace (30s, `timer:bg-shell-hatch`,
 * anchored to `bgShellHoldSince`). The process-tree watcher (Subsystem B)
 * reports natural exits much faster via
 * `markBackgroundShellEnded(sessionId, shellId?)`, and conversely keeps a
 * genuinely-running bg shell active by refreshing the anchor via
 * `markBackgroundShellsAlive` on each cycle it still sees the shell alive.
 * The 5-min `bgShellEscapeHatchMs` now backs only the stuck-pending-tools
 * hatch.
 */
export class ActivityEngine {
  private readonly states = new Map<string, SessionEngineState>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  private readonly callbacks: ActivityEngineCallbacks;
  private readonly idleStabilityWindowMs: number;
  private readonly bgShellOnlyGraceMs: number;
  private readonly now: () => number;
  private readonly watchdogConfig: readonly WatchdogHold[];
  private readonly isHeld: ((sessionId: string) => boolean) | undefined;
  private disposed = false;

  constructor(callbacks: ActivityEngineCallbacks, options: ActivityEngineOptions = {}) {
    this.callbacks = callbacks;
    this.isHeld = options.isHeld;
    this.idleStabilityWindowMs = options.idleStabilityWindowMs ?? DEFAULT_IDLE_STABILITY_WINDOW_MS;
    this.bgShellOnlyGraceMs = options.bgShellOnlyGraceMs ?? DEFAULT_BG_SHELL_ONLY_GRACE_MS;
    this.now = options.now ?? Date.now;
    this.watchdogConfig = buildWatchdogHolds({
      bgShellEscapeHatchMs: options.bgShellEscapeHatchMs ?? DEFAULT_BG_SHELL_ESCAPE_HATCH_MS,
      bgShellOnlyGraceMs: this.bgShellOnlyGraceMs,
      staleThinkingTimeoutMs: options.staleThinkingTimeoutMs ?? DEFAULT_STALE_THINKING_TIMEOUT_MS,
      staleAfterIdleHintMs: options.staleAfterIdleHintMs ?? DEFAULT_STALE_AFTER_IDLE_HINT_MS,
      staleAfterHeartbeatForcedMs:
        options.staleAfterHeartbeatForcedMs ?? DEFAULT_STALE_AFTER_HEARTBEAT_FORCED_MS,
    });
  }

  // ==== Lifecycle ====

  /**
   * Initialize a session's engine state and emit its first activity transition.
   *
   * `initialTurnActive` seeds the turn as active for a FRESH agent spawn: a
   * just-spawned agent is already processing its initial prompt, so without this
   * the indicator flashes idle for the boot window (until the first hook event
   * flips `turnActive`). Resumes / command terminals / orphan recovery pass
   * false and start idle (waiting for the user). Orphaned sessions never reach
   * this path, so the renderer's idle default still backstops them.
   */
  initSession(sessionId: string, initialTurnActive = false): void {
    if (this.disposed) return;
    this.clearTimer(sessionId);
    const state = createSessionEngineState();
    const nowMs = this.now();
    if (initialTurnActive) {
      state.turnActive = true;
      // Anchor the liveness signal so the stale-thinking watchdog measures the
      // seeded turn from spawn, not from null.
      state.lastSignalAt = nowMs;
      // A spawn seeded thinking is a turn beginning now: its prompt rides the
      // command line, so no idle-to-thinking commit will stamp it.
      state.turnStartedAt = nowMs;
      this.callbacks.onTurnStarted?.(sessionId, nowMs, 'seed');
    } else {
      // Idle seed: stamp the idle clock so the idle-timeout sweep measures from
      // spawn. A seeded 'thinking' turn leaves idleTimestamp null, preserving
      // the invariant that idleTimestamp is non-null iff activity is 'idle'.
      state.idleTimestamp = nowMs;
      // The seed predicate below always resolves 'idle' (permissionPending
      // starts false), so this mirrors idleTimestamp: the elapsed-wait clock
      // measures from spawn too, not from whenever the first real transition
      // happens to land.
      state.needsUserSince = nowMs;
    }
    const { activity, reason } = deriveActivityAndReason(state);
    state.activity = activity;
    state.lastPushedReason = reason;
    this.states.set(sessionId, state);
    this.callbacks.onActivityChange(sessionId, activity, reason);
    // Arm the watchdog so a seeded 'thinking' turn that never emits a hook event
    // is still reclaimed to idle at the stale-thinking threshold. Every other
    // thinking-transition path schedules via commitTransition; the seed path must
    // too, or the stale-thinking hold it anchored above is never armed (a no-op
    // for an idle seed, where scheduleTimer returns without arming).
    this.scheduleTimer(sessionId, state);
  }

  deleteSession(sessionId: string): void {
    this.clearTimer(sessionId);
    this.states.delete(sessionId);
  }

  /**
   * Tear down all per-session state and timers. Idempotent. Used by
   * `SessionTelemetry.dispose()` and tests.
   */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const timer of this.timers.values()) clearTimeout(timer);
    this.timers.clear();
    this.states.clear();
  }

  getOrCreateState(sessionId: string): SessionEngineState {
    let state = this.states.get(sessionId);
    if (!state) {
      state = createSessionEngineState();
      this.states.set(sessionId, state);
    }
    return state;
  }

  getState(sessionId: string): SessionEngineState | undefined {
    return this.states.get(sessionId);
  }

  /**
   * Iterate all sessions for read-only scans (idle-timeout sweep).
   * State is exposed as `Readonly` so callers cannot bypass the engine
   * by mutating fields directly.
   */
  forEachState(
    callback: (sessionId: string, state: Readonly<SessionEngineState>) => void,
  ): void {
    for (const [sessionId, state] of this.states) {
      callback(sessionId, state);
    }
  }

  /** Snapshot of just the activity field for IPC callers. */
  getActivityCache(): Record<string, ActivityState> {
    const result: Record<string, ActivityState> = {};
    for (const [sessionId, state] of this.states) {
      result[sessionId] = state.activity;
    }
    return result;
  }

  /** Latest reason for a single session, or null if the session is unknown. */
  getActivityReason(sessionId: string): ActivityReason | null {
    const state = this.states.get(sessionId);
    if (!state) return null;
    return deriveReason(state);
  }

  /**
   * Rich state snapshot for the debug overlay (Subsystem E). Includes
   * raw counters, ring buffer of recent transitions, and pending-idle
   * armed flag. Returns null if the session is unknown.
   */
  getStatsSnapshot(sessionId: string): ActivityStatsSnapshot | null {
    const state = this.states.get(sessionId);
    if (!state) return null;
    const lastSignalAt = state.lastSignalAt;
    const lastPtyOutputAt = state.lastPtyOutputAt;
    return {
      sessionId,
      activity: state.activity,
      reason: deriveReason(state),
      pendingToolCount: state.pendingToolCount,
      subagentDepth: state.subagentDepth,
      backgroundShellIds: Array.from(state.activeBackgroundShellIds),
      anonymousBackgroundShellCount: state.anonymousBackgroundShellCount,
      exemptBackgroundShellIds: Array.from(state.exemptBackgroundShellIds),
      turnActive: state.turnActive,
      permissionPending: state.permissionPending,
      permissionAwaitedToolId: state.permissionAwaitedToolId,
      permissionWaitKind: state.permissionWaitKind,
      msSinceLastSignal: lastSignalAt === null ? null : this.now() - lastSignalAt,
      lastSignalAt,
      lastPtyOutputAt,
      msSincePtyOutput: lastPtyOutputAt === null ? null : this.now() - lastPtyOutputAt,
      pendingIdleArmed: state.pendingIdleAt !== null,
      needsUserSince: state.needsUserSince,
      idleHintPending: state.idleHintPending,
      retryFailurePending: state.retryFailurePending,
      recentTransitions: state.recentTransitions.slice(),
      compensationCounters: { ...state.compensationCounters },
      recentPtyChunks: state.recentPtyChunks.slice(),
    };
  }

  // ==== Main event processing ====

  processEvent(sessionId: string, event: SessionEvent): void {
    if (this.disposed) return;
    const state = this.getOrCreateState(sessionId);

    // An internal CLI agent's tool event is logged and nothing more: no
    // counter, no liveness anchor, no `workSerial`, no turn. See
    // `isInternalAgentToolEvent`.
    if (isInternalAgentToolEvent(state, event)) {
      state.compensationCounters.internalAgentToolEvent += 1;
      return;
    }

    // Snapshot counters before any mutation so we can render an audit
    // log entry showing what changed during this step.
    const before = snapshotCounters(state);

    updateCounters(state, event);
    updatePermissionFlag(state, event);

    // Refresh the liveness anchor for every non-log-only event. ToolEnd is
    // deliberately NOT log-only (see LOG_ONLY_EVENTS): a PostToolUse hook is
    // proof the agent is alive, so a long foreground tool that ends while the
    // turn continues hands the stale-thinking hold a fresh anchor instead of
    // the frozen tool_start one.
    if (!LOG_ONLY_EVENTS.has(event.type)) {
      state.lastSignalAt = this.now();
    }

    if (TURN_INITIATING_EVENTS.has(event.type) && !isCompactionOutsideTurn(state, event)) {
      state.turnActive = true;
      // The agent reported work, so a turn end reported before now is no
      // longer its latest (`workSerial`).
      state.workSerial += 1;
      // A new turn: whatever ended the previous one no longer describes it.
      state.turnEndSource = null;
      // A real turn hook confirms the turn - it is no longer merely
      // heartbeat-forced (task #364).
      state.turnForcedByHeartbeat = false;
      // A fresh thinking signal cancels any pending stability-window idle.
      state.pendingIdleAt = null;
      // Genuine new work invalidates any earlier "waiting for input" hint, so
      // the stuck-counter watchdogs return to their full 5-min cap.
      state.idleHintPending = false;
      // A real turn hook confirms the retry resolved (the agent resumed) - the
      // stale-thinking watchdog's anchor-narrowing for a live retry hold no
      // longer applies.
      state.retryFailurePending = false;
    } else if (TURN_ENDING_EVENTS.has(event.type)) {
      // A subagent's inner-loop Stop arrives as `Idle` while the parent is
      // still blocked on the live subagent (subagentDepth > 0): it must NOT end
      // the PARENT's turn - the parent has not finished, it is about to consume
      // the subagent's result. (Verified against raw hook payloads: a
      // subagent-context Stop carries agent_id while the main agent's Stop does
      // not, so a Stop seen while a subagent is live is the subagent's, not the
      // parent's.) `Interrupted` is a hard abort, so this arm clears turnActive
      // regardless of depth: applyInterruptedBypass below resets the counters
      // and commits idle immediately but does NOT touch turnActive, so this is
      // the only path that clears it for an interrupt (without it, an interrupt
      // at subagentDepth > 0 would leave turnActive stuck true). `TurnFailed`
      // (a service-error abort) is the same: the whole turn died, so clear
      // turnActive regardless of depth and let the bypass reset the counters.
      if (
        event.type === EventType.Interrupted
        || event.type === EventType.TurnFailed
        || state.subagentDepth === 0
      ) {
        state.turnActive = false;
        state.turnForcedByHeartbeat = false;
        // The agent told us the turn ended (a real Idle / Interrupted /
        // TurnFailed hook), so the resulting idle is hook-authoritative - the
        // heartbeat recovery must NOT later force-think it on background
        // housekeeping output. Exclude the engine's OWN synthetic watchdog idle
        // (detail=Timeout): if it ever re-enters here it must stay a fallback,
        // matching the `idleAuthoritative = false` set in onTick's watchdog
        // branch.
        const isSyntheticWatchdogTimeout =
          event.type === EventType.Idle && event.detail === IdleReason.Timeout;
        if (!isSyntheticWatchdogTimeout) {
          state.idleAuthoritative = true;
        }
        // Only the agent's own turn-end hook ends a turn for the consumers of
        // `onTurnEnded`. A permission prompt reports as `Idle:permission` and is
        // the agent waiting mid-turn; an interrupt and a failed turn are not
        // finished work.
        state.turnEndSource = event.type === EventType.Idle
          && !isSyntheticWatchdogTimeout
          && event.detail !== IdleReason.Permission
          ? 'stop'
          : null;
      }
    } else if (event.type === EventType.IdleHint) {
      // The agent reported it is waiting for input. Record it so the
      // stuck-subagent / stuck-pending-tools watchdogs use their short grace:
      // a counter still stuck > 0 here means a named subagent_stop / tool_end
      // was lost in an aborted/errored turn. This is NOT proof the turn ended
      // (the notification can fire mid-subagent, task #237), so it only
      // shortens the watchdog; the signal-or-pty-output anchor still defers it
      // while live work streams output. Cleared by the next turn-initiating
      // event (above) or a reset (bypass / force-*).
      state.idleHintPending = true;
      if (idleHintEndsTurn(state)) {
        // Nothing else holds the turn (no pending tools, subagents, bg shells,
        // or permission): clear turnActive so the predicate flips to idle
        // through the normal stability window - instead of waiting out the 180s
        // stale-thinking watchdog because the Stop/Idle hook was dropped.
        state.turnActive = false;
        state.turnForcedByHeartbeat = false;
        // The agent reported it is waiting for input AND nothing else holds the
        // turn, so this idle is hook-authoritative (same provenance as a real
        // Idle hook): the heartbeat recovery must not force-think it.
        state.idleAuthoritative = true;
        // But not a turn end for `onTurnEnded`: Esc between tool calls fires
        // no hook and ends the turn exactly this way.
        state.turnEndSource = 'idle-hint';
      }
    }

    // A permission pause just resolved: its depth-0 wake signal cleared
    // permissionPending and the agent is resuming its turn. The resolving
    // event (e.g. an AskUserQuestion / ExitPlanMode tool_end) emits no fresh
    // prompt/tool_start hook, so restore turnActive here. Otherwise the
    // predicate sees no holder and drops to idle until the PTY force-thinking
    // net catches up seconds later. Genuine turn-enders (Idle/Interrupted)
    // are excluded - they legitimately end the turn.
    if (
      before.permissionPending
      && !state.permissionPending
      && !TURN_ENDING_EVENTS.has(event.type)
    ) {
      state.turnActive = true;
      state.turnForcedByHeartbeat = false;
      state.turnEndSource = null;
      state.pendingIdleAt = null;
      // A plan approval starts the turn's work again: the agent implements in
      // the turn that planned, so what ran before the approval was planning.
      // Stamped here, not on the call (`tool_start`), because only an approved
      // plan resolves the prompt with its `tool_end`; a rejected one never
      // does. A turn-end automation reads this to tell this column's work from
      // a carried-in turn, as for a task dragged in mid-plan and approved after.
      if (event.type === EventType.ToolEnd && event.tool === AgentTool.ExitPlanMode) {
        state.turnStartedAt = this.now();
        this.callbacks.onTurnStarted?.(sessionId, state.turnStartedAt, 'plan-approval');
      }
    }

    // A plan Kangentic approved never raised a permission pause (the pipeline
    // drops that idle, see `plan-approval-gate.ts`), so the branch above never
    // sees it. The auto-approval event that follows the plan exit's ToolEnd
    // stamps the same restart instead.
    if (event.type === EventType.PlanAutoApproved && state.turnActive) {
      state.turnStartedAt = this.now();
      this.callbacks.onTurnStarted?.(sessionId, state.turnStartedAt, 'plan-approval');
    }

    // TurnRetrying (a transient StopFailure error the agent is auto-retrying,
    // classified at the source by the adapter - see EventType.TurnRetrying) is
    // deliberately NOT in TURN_ENDING_EVENTS (the live-retry path below must
    // not touch turnActive), so it reaches here with turnActive/idleHintPending
    // still at their pre-event values. Decide liveness before dispatching:
    //   - genuinely live (turn still active, no preceding idle_hint) -> hold
    //     the session thinking through the retry (applyRetryableFailureHold).
    //   - the turn had already wound down (idle_hint) or already ended
    //     (!turnActive) -> treat exactly like a terminal TurnFailed: clear
    //     turnActive/permission and mark the idle hook-authoritative the same
    //     way the TURN_ENDING_EVENTS block does above for Interrupted/TurnFailed
    //     (this event never entered that block, so nothing has cleared them yet).
    if (event.type === EventType.TurnRetrying) {
      if (!state.idleHintPending && state.turnActive) {
        this.applyRetryableFailureHold(sessionId, state, before, event);
      } else {
        state.turnActive = false;
        state.turnForcedByHeartbeat = false;
        clearPermissionWait(state);
        state.idleAuthoritative = true;
        this.applyInterruptedBypass(sessionId, state, before, event);
      }
      return;
    }

    if (event.type === EventType.Interrupted || event.type === EventType.TurnFailed) {
      this.applyInterruptedBypass(sessionId, state, before, event);
      return;
    }

    const trigger = this.eventTrigger(event);
    const delta = formatCounterDelta(before, snapshotCounters(state));
    this.reevaluate(sessionId, state, trigger, delta);
  }

  /** Build the generic `event:<type>[:<detail>]` trigger label for an event. */
  private eventTrigger(event: SessionEvent): TransitionTrigger {
    return event.detail !== undefined && event.detail !== ''
      ? `event:${event.type}:${event.detail}`
      : `event:${event.type}`;
  }

  /**
   * Reset every in-flight counter/flag a hard turn-end or a retry-hold must
   * clear: pending tools, subagent depth, background shells, the pending
   * stability-window idle, and the idle-hint / retry-failure provenance
   * flags. Shared by `applyInterruptedBypass` (which additionally commits
   * idle) and `applyRetryableFailureHold` (which keeps the session thinking).
   *
   * `preserveSubagentDepth` keeps `state.subagentDepth` intact. It defaults to
   * OFF so the idle-committing bypass keeps its historical behavior untouched;
   * only the live-retry hold opts in. See the option's own doc below.
   *
   * `pendingToolCount` / `pendingToolStack` are deliberately NOT given the same
   * opt-out. They are the same shape of loss (a wiped count also lets an
   * `idle_hint` end the turn via `idleHintEndsTurn`), but they are weaker - the
   * count is not in `derivePredicate`, and the turn-ending gate above keys only
   * on `subagentDepth`, so a real parent Stop ends the turn either way - and
   * restoring the count without its id-matched `pendingToolStack` would leave
   * arriving `tool_end`s unable to match. Whether an in-flight FOREGROUND tool
   * call survives a rate-limit retry is unverified; task #532 captured only the
   * subagent case. Open question, deliberately left cleared.
   */
  private resetInFlightCounters(
    state: SessionEngineState,
    options: {
      /**
       * Keep `subagentDepth` (and the `subagentLifecycleById` ledger that
       * agrees with it) across the reset. Set only by
       * `applyRetryableFailureHold`: a live `turn_retrying` leaves the agent
       * CLI process RUNNING and its subagents with it - they survive the
       * parent's API retry and self-heal through their own terminal
       * `SubagentStop`. Zeroing the depth there discarded the only counter
       * proving live work exists, and the decrement's `Math.max(0, ...)` clamp
       * made the loss permanent, so every later idle / idle_hint sailed through
       * the `subagentDepth === 0` turn-ending gate (task #532). Same premise as
       * the `exemptBackgroundShellIds` carve-out below.
       */
      preserveSubagentDepth?: boolean;
    } = {},
  ): void {
    state.pendingIdleAt = null;
    state.pendingToolCount = 0;
    state.pendingToolStack.length = 0;
    if (!options.preserveSubagentDepth) {
      releaseSubagentSlots(state);
    }
    state.activeBackgroundShellIds.clear();
    state.anonymousBackgroundShellCount = 0;
    // Neither `exemptBackgroundShellIds` nor its two memos
    // (`pendingExemptShellToolIds`, `pendingServiceShellIds`) is cleared
    // here. Every caller of this method leaves the agent CLI process
    // RUNNING - `applyInterruptedBypass` hard-ends the turn, and
    // `applyRetryableFailureHold` deliberately keeps it alive across a retry -
    // so an exempt shell's OS process is still up either way. Dropping a live
    // shell out of `getActiveShellCount` shrinks the watcher's `expected`,
    // takes its surplus branch, and permanently folds a real process into
    // `preExistingHelpers`. Same reasoning as the watchdog resets. Only
    // `forceIdle`, whose caller is a dead root process, clears them.
    //
    // The memo is held to the same rule, and must be: a bg shell's PreToolUse
    // and PostToolUse are ~1.7s apart, so an interrupt landing between them
    // would drop the memo, leave the arriving PostToolUse no record of the
    // exemption, and file the still-running shell in the HOLDING set - pinning
    // the session thinking for the preview's whole lifetime, which is the bug
    // the exemption exists to prevent. `MAX_PENDING_EXEMPT_SHELL_TOOL_IDS`
    // already bounds the memo, so clearing it here bought no safety.
    // Pinned by the `mid-promotion` case in `activity-engine-replay.test.ts`.
    state.currentTool = null;
    state.idleHintPending = false;
    state.retryFailurePending = false;
    // An interrupt, a failed turn, and a retry each end or suspend the turn
    // without the agent saying it finished.
    state.turnEndSource = null;
  }

  /**
   * Interrupted (user Esc / Ctrl+C synthesizer), TurnFailed (a Claude
   * service-error abort), and a TurnRetrying whose turn had already wound
   * down or ended all force immediate idle, bypassing the stability window -
   * reset all counters and clear pending state. Matches forceIdle semantics:
   * a hard turn-end that should leave the session in a clean idle state
   * regardless of mid-flight tools, a stuck subagent, or detached background
   * work. The trigger label distinguishes the causes in the audit log
   * (`interrupted` vs `event:turn_failed:<error>` / `event:turn_retrying:<error>`).
   */
  private applyInterruptedBypass(
    sessionId: string,
    state: SessionEngineState,
    before: ReturnType<typeof snapshotCounters>,
    event: SessionEvent,
  ): void {
    this.resetInFlightCounters(state);
    // permissionPending and permissionAwaitedToolId are already cleared by
    // updatePermissionFlag, which processEvent runs before this bypass
    // (Interrupted and TurnFailed are permission-clearing signals;
    // TurnRetrying deliberately is not - see updatePermissionFlag).
    const trigger: TransitionTrigger = event.type === EventType.Interrupted
      ? 'interrupted'
      : this.eventTrigger(event);
    const delta = formatCounterDelta(before, snapshotCounters(state));
    this.commitTransition(sessionId, state, 'idle', trigger, delta);
  }

  /**
   * Hold the session `thinking` through a LIVE `turn_retrying` retry: reset the
   * in-flight counters (decoupled cleanup, same as `applyInterruptedBypass`)
   * EXCEPT `subagentDepth`, and KEEP `turnActive`, so a watchdog - not an
   * immediate idle - is the arbiter of whether the turn is actually still
   * alive. Each subsequent retry refreshes `lastSignalAt` (TurnRetrying is not
   * in `LOG_ONLY_EVENTS`), so the net fires from the LAST retry, not the first.
   * Sets `retryFailurePending` so the watchdog's `signal`-anchor narrowing
   * engages (see `watchdogBaseTime`) - a parked-TUI retry countdown must not
   * defer the net forever if the error turns out to be terminal.
   *
   * WHICH watchdog arbitrates depends on the preserved depth, and both are
   * anchor-narrowed by `retryFailurePending`:
   *   - depth 0: `turnActive` is the sole holder -> `timer:stale-thinking`
   *     (180s, `parkedAnchor: 'signal'`).
   *   - depth > 0: live subagents also hold -> `timer:stuck-subagent` (5 min,
   *     `parkedAnchor: 'signal'` via its `parkedWhen`). Task #532 preserved the
   *     depth, which made this hold reachable during a retry for the first
   *     time; without its own narrowing a parked TUI's repaints would defer it
   *     forever, reopening exactly what #367 closed for stale-thinking.
   */
  private applyRetryableFailureHold(
    sessionId: string,
    state: SessionEngineState,
    before: ReturnType<typeof snapshotCounters>,
    event: SessionEvent,
  ): void {
    // The retry is LIVE: the agent CLI process, and every subagent it
    // dispatched, is still running. Preserve the depth so a later idle /
    // idle_hint cannot slip through the `subagentDepth === 0` turn-ending gate
    // while those subagents work (task #532). They self-heal through their own
    // terminal `SubagentStop`, and `timer:stuck-subagent` is the backstop for a
    // dropped one.
    this.resetInFlightCounters(state, { preserveSubagentDepth: true });
    // resetInFlightCounters clears retryFailurePending (it is shared with the
    // idle-committing bypass, which wants it off); re-arm it here for the
    // live-hold path so the watchdog's `signal`-anchor narrowing engages.
    state.retryFailurePending = true;
    const trigger = this.eventTrigger(event);
    const delta = formatCounterDelta(before, snapshotCounters(state));
    this.reevaluate(sessionId, state, trigger, delta);
  }

  // ==== External force paths (PTY tracker, heartbeat recovery) ====

  /**
   * Force a transition to `'thinking'`. Used by the PTY tracker (PTY
   * data while idle) and heartbeat recovery (status.json tokens-up
   * while idle). Sets `turnActive=true` to match the semantics of an
   * external "agent is alive" signal.
   *
   * `forcedByHeartbeat` records provenance on `turnForcedByHeartbeat`: true only
   * for the status-heartbeat caller (its turn fired no turn-initiating hook, so
   * it can never produce an `idle_hint` when it parks - task #364). The PTY
   * tracker's callers leave it false, since a non-hooks agent already anchors
   * the stale-thinking hold on its own `lastPtyOutputAt` liveness signal and
   * must not have that anchor narrowed away.
   */
  forceThinking(sessionId: string, forcedByHeartbeat = false): void {
    if (this.disposed) return;
    const state = this.getOrCreateState(sessionId);
    const before = snapshotCounters(state);
    state.turnActive = true;
    state.turnForcedByHeartbeat = forcedByHeartbeat;
    state.turnEndSource = null;
    state.lastSignalAt = this.now();
    clearPermissionWait(state);
    state.pendingIdleAt = null;
    state.idleHintPending = false;
    state.retryFailurePending = false;
    state.compensationCounters.forceThinking += 1;
    const delta = formatCounterDelta(before, snapshotCounters(state));
    this.commitTransition(sessionId, state, 'thinking', 'force-thinking', delta);
  }

  /**
   * Force a transition to `'idle'`. Used by the PTY tracker (silence
   * timer or prompt detection). Resets all counters - the PTY's
   * "definitive idle" overrides our event-based bookkeeping.
   *
   * `keepBackgroundShells` ends the turn the same way but leaves every
   * background shell set, and the liveness anchors their watchdogs read, in
   * place. The predicate then decides: a holding shell keeps the session
   * `thinking` until it exits. `SessionTelemetry.handlePtyIdle` passes it while
   * the session tracks a shell (task #859).
   */
  forceIdle(sessionId: string, options: { keepBackgroundShells?: boolean } = {}): void {
    if (this.disposed) return;
    const keepBackgroundShells = options.keepBackgroundShells === true;
    const state = this.getOrCreateState(sessionId);
    const before = snapshotCounters(state);
    state.turnActive = false;
    state.turnForcedByHeartbeat = false;
    clearPermissionWait(state);
    if (!keepBackgroundShells) {
      state.lastSignalAt = null;
      state.lastPtyOutputAt = null;
    }
    state.pendingToolCount = 0;
    state.pendingToolStack.length = 0;
    releaseSubagentSlots(state);
    // Unlike `resetInFlightCounters`, this clear is for a dead agent process,
    // so every descendant shell is gone too - including the exempt ones.
    // Clearing them here keeps the watcher's `expected` honest rather than
    // corrupting it.
    //
    // `forceIdle` has two other callers (`handlePtyIdle` and `forceActivity`)
    // that do NOT imply a dead process, so neither may clear a tracked shell.
    // A Codex session whose hooks never flowed keeps its PTY tracker while its
    // rollout reports background commands (task #859), so `handlePtyIdle`
    // passes `keepBackgroundShells` whenever the session tracks a shell.
    // `SessionTelemetry.forceActivity` routes a history parser's idle as a
    // plain Idle event while any shell is tracked, so it never lands here.
    // That leaves `onRootProcessDied` as the only caller that clears a
    // non-empty set. A new caller must keep that true, or this clear drops
    // live shells, the corruption the sibling reset avoids.
    if (!keepBackgroundShells) {
      state.activeBackgroundShellIds.clear();
      state.anonymousBackgroundShellCount = 0;
      state.exemptBackgroundShellIds.clear();
      state.pendingExemptShellToolIds.clear();
      state.pendingServiceShellIds.clear();
    }
    state.currentTool = null;
    state.pendingIdleAt = null;
    state.idleHintPending = false;
    state.retryFailurePending = false;
    // PTY-silence / shutdown idle is a fallback, not a hook turn-end: leave the
    // heartbeat recovery free to wake a session that resumes generating.
    state.idleAuthoritative = false;
    // Nor a turn end for `onTurnEnded`: silence and a dead agent say nothing
    // about whether the work finished.
    state.turnEndSource = null;
    state.compensationCounters.forceIdle += 1;
    const delta = formatCounterDelta(before, snapshotCounters(state));
    if (keepBackgroundShells) {
      this.reevaluate(sessionId, state, 'force-idle', delta);
      return;
    }
    this.commitTransition(sessionId, state, 'idle', 'force-idle', delta);
  }

  /**
   * Drop the in-flight work a turn the user stopped with Ctrl+C left behind,
   * because a prompt submitted after the Ctrl+C began the next turn
   * (`UserInterruptCoordinator.notePromptSubmitted`, task #1149). Clears the
   * engine's share of what the synthetic `Interrupted` would have, the pending
   * tools and subagent slots whose ends the interrupt swallowed. The caller
   * closes the same calls in the open-work ledger. A stale slot would make the
   * new turn's own Stop read as a subagent's inner stop, and the turn would
   * never end.
   *
   * Commits nothing and leaves `turnActive` alone. The new prompt is processed
   * right after and keeps the turn going, so the board never shows the live
   * turn idle. Background shells stay too. A Ctrl+C does not end one, and
   * dropping a live shell from the counts folds it into the watcher's helper
   * baseline (see `resetInFlightCounters`).
   */
  discardInterruptedTurnWork(sessionId: string): void {
    if (this.disposed) return;
    const state = this.states.get(sessionId);
    if (!state) return;
    state.pendingToolCount = 0;
    state.pendingToolStack.length = 0;
    state.currentTool = null;
    releaseSubagentSlots(state);
    state.pendingIdleAt = null;
    state.idleHintPending = false;
    state.retryFailurePending = false;
  }

  /**
   * Reset `lastSignalAt` without firing a transition. Used by paths
   * that observe the agent is alive but don't want to flip state
   * (e.g. the status-file heartbeat keeping a thinking session warm
   * for the stale-thinking watchdog). Note: the bg-shell grace anchors
   * to `bgShellHoldSince`, NOT `lastSignalAt`, so this signal
   * deliberately cannot push that deadline out.
   */
  markThinkingSignal(sessionId: string): void {
    if (this.disposed) return;
    const state = this.states.get(sessionId);
    if (state) {
      state.lastSignalAt = this.now();
      if (state.activity === 'thinking') {
        this.scheduleTimer(sessionId, state);
      }
    }
  }

  /**
   * Mark the session's CURRENT idle as hook-authoritative without firing a
   * transition, i.e. "we know from outside the hook stream that this agent is
   * parked and started no work".
   *
   * The one caller is the settings-change restart
   * (`restartSessionForSettingsChange`), whose documented contract is that the
   * session resumes IDLE: it sends no prompt and re-runs no auto_command. But a
   * `--resume` respawn still runs the CLI's resume-picker context reload, a
   * CLI-INTERNAL turn that fires no hooks while growing `total_output_tokens`.
   * The status heartbeat's recovery gate (`session-telemetry.ts`) force-thinks
   * exactly that shape unless the idle is authoritative, so a user-initiated
   * model switch painted the card `thinking` for a fixed 30s
   * (`DEFAULT_STALE_AFTER_HEARTBEAT_FORCED_MS`) with the agent parked the whole
   * time - reproduced live, task-shows-active.
   *
   * Safe because it only asserts what the restart already guarantees, and it
   * cannot latch. The flag is provenance for the CURRENT idle, and every path
   * that commits the NEXT idle rewrites it: a hook turn-end sets it true,
   * `forceIdle` and the watchdog hatch set it false. An idle commit requires
   * `!turnActive`, and every site that clears `turnActive` also rewrites the
   * flag, so a `true` set here cannot survive into a later idle. Note the
   * turn-initiating branch does NOT clear it - the non-stickiness is structural,
   * not a per-hook reset. Deliberately narrower than `forceIdle`, which resets
   * counters and commits a transition; there is nothing to reset here.
   *
   * Two no-ops bound its reach, both silent by design. A respawn still `queued`
   * behind `SessionQueue` has no engine state yet (`initSession` runs only in
   * `performSpawn`), so the assertion is dropped and that resume can still be
   * force-thought. And a fresh-intent respawn is seeded `thinking`, so only the
   * resume-intent branch is covered.
   */
  markIdleAuthoritative(sessionId: string): void {
    if (this.disposed) return;
    const state = this.states.get(sessionId);
    if (!state) return;
    if (state.activity !== 'idle') return;
    state.idleAuthoritative = true;
  }

  /**
   * Start an idle session's idle clock (`idleTimestamp`, `needsUserSince`) over
   * from now. For an agent launched while its worktree's setup script ran and
   * adopted by its task once the script ended: it sat idle at its input box the
   * whole time with nothing to wait on, so the board must not show it as having
   * waited on the user since launch, and the idle-timeout sweep must not count
   * that time. Pushes the restamped reason, whose `since` is the clock. Returns
   * whether the session was idle; a no-op otherwise.
   */
  restartIdleClock(sessionId: string): boolean {
    if (this.disposed) return false;
    const state = this.states.get(sessionId);
    if (!state) return false;
    if (state.activity !== 'idle') return false;
    const nowMs = this.now();
    state.idleTimestamp = nowMs;
    if (state.needsUserSince !== null) state.needsUserSince = nowMs;
    const { activity, reason } = deriveActivityAndReason(state);
    state.lastPushedReason = reason;
    this.callbacks.onActivityChange(sessionId, activity, reason);
    return true;
  }

  /**
   * Watcher liveness keep-alive (Subsystem B). The process-tree watcher
   * confirmed every engine-tracked bg shell is still present in the OS tree
   * this cycle (no deficit). Unlike `markThinkingSignal` - which moves only
   * `lastSignalAt` and so cannot touch the bg-shell grace - this DELIBERATELY
   * advances the `bgShellHoldSince` anchor so a genuinely-running long bg
   * shell (e.g. a 10-min E2E whose `BackgroundShellEnd` hook was dropped) is
   * not false-idled at the 30s sole-holder grace.
   *
   * Safety rests on the watcher's gating, not the engine: the watcher fires
   * this ONLY on a no-deficit cycle, so a phantom (process gone) shows a
   * deficit, never refreshes, and is still reclaimed at the grace. Here we
   * no-op unless the bg-shell sole-holder hold is the active deadline
   * (`bgShellHoldSince !== null`, which `scheduleTimer` stamps only for that
   * hold), so a confirmation that races ahead of the hold cannot keep a
   * `turnActive` / pending-tools session warm.
   *
   * The one other caller is `SessionTelemetry.noteLinkRestored`, once per SSH
   * link return: the outage is not time in which the shells were quiet.
   */
  markBackgroundShellsAlive(sessionId: string): void {
    if (this.disposed) return;
    const state = this.states.get(sessionId);
    if (!state) return;
    if (state.activity !== 'thinking') return;
    // bgShellHoldSince is non-null exactly when the bg-shell sole-holder hold
    // is the active deadline. Write the anchor directly (scheduleTimer only
    // stamps it when null, so it would not advance an already-set anchor).
    if (state.bgShellHoldSince === null) return;
    state.bgShellHoldSince = this.now();
    this.scheduleTimer(sessionId, state);
  }

  /**
   * Record a PTY output chunk for the `signal-or-pty-output` watchdog
   * holds (Subsystem B/fix). Production behavior - NOT dev-gated, unlike
   * `markPtyChunk`. Called on every PTY chunk from the spawn flow,
   * independent of `PtyActivityTracker` suppression (which silences PTY
   * activity detection for hooks-based agents like Claude). The single
   * timestamp write lets the stuck-pending-tools hold treat streaming TUI
   * output as proof the foreground tool is still running, so a long quiet
   * test run (events and status-heartbeat both silent for >5 min while the
   * tool streams output) is no longer force-idled.
   *
   * Deliberately does NOT reschedule the watchdog timer: at ~60Hz that
   * would be wasteful churn. The armed timer re-reads the base time when it
   * fires and re-arms if the threshold has not been reached (see
   * `onTick`), so a forward-moving base is honored without per-chunk work.
   * The bg-shell holds ignore this field by design (they anchor on
   * `bgShellHoldSince`); stale-thinking, stuck-pending-tools, and
   * stuck-subagent all read it via the `signal-or-pty-output` anchor.
   *
   * No-op if the session is unknown.
   */
  markPtyOutput(sessionId: string): void {
    if (this.disposed) return;
    const state = this.states.get(sessionId);
    if (!state) return;
    state.lastPtyOutputAt = this.now();
  }

  /**
   * Record a PTY chunk arrival for the timeline-overlay visualization.
   * Chunks are aggregated into 100ms buckets so the ring stays small
   * (~1200 entries for the 120s window). Does NOT affect engine state -
   * this is observation-only, separate from the PtyActivityTracker
   * which decides whether a chunk is activity-worthy.
   *
   * Dev-only: the body is dead-code-eliminated in production builds
   * via `__KANGENTIC_DEV__`. The PTY data path runs at ~60Hz across
   * every session, so paying for the bucket bookkeeping in shipped
   * binaries (where `recentPtyChunks` is never read) is wasted work.
   *
   * No-op if the session is unknown. Older buckets are evicted on
   * each insert so the array length is bounded.
   */
  markPtyChunk(sessionId: string): void {
    if (!__KANGENTIC_DEV__) return;
    if (this.disposed) return;
    const state = this.states.get(sessionId);
    if (!state) return;
    const now = this.now();
    const bucket = Math.floor(now / PTY_CHUNK_BUCKET_MS) * PTY_CHUNK_BUCKET_MS;
    const ring = state.recentPtyChunks;
    const last = ring[ring.length - 1];
    if (last && last.tsBucket === bucket) {
      last.count += 1;
    } else {
      ring.push({ tsBucket: bucket, count: 1 });
    }
    // Evict buckets older than the window. Cheap because additions
    // are append-only and the array is sorted by tsBucket.
    const cutoff = now - PTY_CHUNK_WINDOW_MS;
    let removeCount = 0;
    while (removeCount < ring.length && ring[removeCount].tsBucket < cutoff) {
      removeCount += 1;
    }
    if (removeCount > 0) {
      ring.splice(0, removeCount);
    }
  }

  /**
   * Subsystem B/C entry point: external caller (process-tree watcher
   * or BashOutput hook) reports that a background shell ended.
   *
   * If `shellId` matches a tracked id in `activeBackgroundShellIds`,
   * remove it. Otherwise (anonymous bg shell), decrement
   * `anonymousBackgroundShellCount`. Re-evaluates the predicate -
   * may emit idle.
   *
   * `options.source: 'transcript'` labels a definitive drain confirmed
   * directly from the agent's durable session transcript (task #386) -
   * distinct from a Tier A PID-exit or a heuristic quiescence reclaim,
   * both of which also pass an id but carry no source. `'expired'` labels a
   * holder whose own time limit ran out (a Monitor's `timeoutMs`).
   */
  markBackgroundShellEnded(sessionId: string, shellId?: string, options?: { source?: 'transcript' | 'expired' }): void {
    if (this.disposed) return;
    const state = this.states.get(sessionId);
    if (!state) return;
    const before = snapshotCounters(state);
    if (shellId !== undefined) {
      // Identity-aware decrement. If the shell isn't tracked under
      // this id, treat as no-op - the caller named a specific shell,
      // falling through would silently corrupt the anonymous count.
      //
      // Exempt shells drain through here too: this is the path every
      // watcher-driven exit takes (Tier A PID exit, transcript termination,
      // quiescence reclaim), so it is what actually releases the preview
      // watcher when the preview stops.
      if (state.activeBackgroundShellIds.has(shellId)) {
        state.activeBackgroundShellIds.delete(shellId);
      } else if (state.exemptBackgroundShellIds.has(shellId)) {
        state.exemptBackgroundShellIds.delete(shellId);
      } else {
        return;
      }
    } else {
      // Anonymous decrement (count-based heuristic from the watcher).
      // The watcher saw N fewer descendants - SOMETHING ended. We drain
      // anonymous only; we do NOT fall back to draining a named entry,
      // because the watcher cannot prove the exit was a tracked named
      // shell vs. helper-process churn (MCP server, statusline worker).
      // Falling back would clobber a real, alive named bg shell every
      // time a helper exits. Genuinely stuck named entries are recovered
      // by the 5-min bg-shell escape hatch (watchdog.ts).
      if (state.anonymousBackgroundShellCount > 0) {
        state.anonymousBackgroundShellCount -= 1;
      } else {
        if (state.activeBackgroundShellIds.size > 0) {
          console.warn(
            `[activity-engine] ignoring ambiguous anonymous bg-shell decrement for ${sessionId}: ` +
            `anon=0, named=${state.activeBackgroundShellIds.size}`,
          );
        }
        return;
      }
    }
    const trigger: TransitionTrigger = options?.source !== undefined
      ? `event:bg-shell-ended:${options.source}`
      : shellId !== undefined
        ? `event:bg-shell-ended:${shellId}`
        : 'event:bg-shell-ended:watcher';
    const delta = formatCounterDelta(before, snapshotCounters(state));
    this.reevaluate(sessionId, state, trigger, delta);
  }

  /**
   * The agent says these background shells are services it is leaving up (a
   * dev server, a watcher), not work it is waiting on: the
   * `kangentic_mark_background_service` MCP tool (task #857). Only the agent
   * knows which a shell is, so this is the one way a running shell stops
   * holding the session other than the launch flag (`NO_ACTIVITY_HOLD_FLAG`).
   *
   * Each id moves from `activeBackgroundShellIds` to
   * `exemptBackgroundShellIds`, never out of tracking: the watcher sums both
   * sets, so the shell keeps its liveness and exit tracking and the watcher's
   * `expected` count is unchanged. An id the engine has not seen start yet is
   * remembered (`pendingServiceShellIds`) and lands exempt at its promotion.
   *
   * A held turn whose last holding shell moves here commits idle through the
   * stability window and fires `onTurnEnded`: the Stop left `turnEndSource`
   * set, and the shell no longer counts as work the turn is waiting on.
   *
   * Returns null for a session the engine does not track.
   */
  markBackgroundShellsAsServices(sessionId: string, shellIds: readonly string[]): BackgroundShellServiceOutcome[] | null {
    if (this.disposed) return null;
    const state = this.states.get(sessionId);
    if (!state) return null;
    const before = snapshotCounters(state);
    const outcomes: BackgroundShellServiceOutcome[] = [];
    for (const shellId of shellIds) {
      if (state.activeBackgroundShellIds.has(shellId)) {
        state.activeBackgroundShellIds.delete(shellId);
        state.exemptBackgroundShellIds.add(shellId);
        outcomes.push({ shellId, outcome: 'marked' });
      } else if (state.exemptBackgroundShellIds.has(shellId)) {
        outcomes.push({ shellId, outcome: 'already-marked' });
      } else {
        rememberPendingServiceShellId(state, shellId);
        outcomes.push({ shellId, outcome: 'pending' });
      }
    }
    console.log(
      `[activity-engine] background shells marked as services for ${sessionId}: `
      + outcomes.map((entry) => `${entry.shellId}=${entry.outcome}`).join(', '),
    );
    const delta = formatCounterDelta(before, snapshotCounters(state));
    this.reevaluate(sessionId, state, 'event:bg-shell-service:mcp', delta);
    return outcomes;
  }

  /**
   * Subsystem H entry point (task #640): the transcript poller
   * (`SessionTelemetry`) reports that a permission prompt was REJECTED, by a
   * user or by the CLI's own check - a signal Claude's hook protocol can never
   * deliver, since a denied tool never runs (no `PostToolUse`), and a user's
   * denial ABORTS the turn rather than ending it (no `Stop`). Without this,
   * `permissionPending` sticks until a human types into the session again, or
   * the turn ends. An agent that carries on from the CLI's denial reads idle
   * until its next tool call, which restarts the work; no turn end fires,
   * because no Stop set `turnEndSource`.
   *
   * No-op unless `toolId` matches the CURRENTLY awaited tool: a stale or
   * mismatched report (a later prompt already replaced it, or the flag
   * already cleared through the normal approved-tool path) must never
   * clear a live, different prompt.
   *
   * Deliberately does NOT touch `turnActive`. The rejected tool never ran,
   * so its own `pendingToolStack` entry is dropped here (mirroring the
   * "Idle clamp" in `updateCounters` - the entry is stale by definition;
   * permission idles normally leave the stack intact so an APPROVAL can
   * resume the same tool, but a rejection is the one path that must still
   * clear it). `turnActive` is left exactly as the initiating
   * `idle:permission` event already set it: false at the common top-level
   * depth-0 case (already cleared, so the predicate lands on `idle` once
   * `permissionPending` clears), or still true when the prompt was raised
   * inside a LIVE subagent (`subagentDepth > 0` keeps the parent's
   * `turnActive` set - see "Subagent depth" in docs/architecture/activity/predicate.md),
   * in which case the predicate correctly falls back to `thinking` rather
   * than `idle`. This mirrors the approved-tool clear, which also touches
   * neither field - a rejection and an approval leave identical downstream
   * behavior once the flag itself is cleared.
   */
  markPermissionRejected(sessionId: string, toolId: string): void {
    if (this.disposed) return;
    const state = this.states.get(sessionId);
    if (!state) return;
    if (!state.permissionPending || state.permissionAwaitedToolId !== toolId) return;
    const before = snapshotCounters(state);

    clearPermissionWait(state);

    const pendingIndex = state.pendingToolStack.findIndex((entry) => entry.id === toolId);
    if (pendingIndex >= 0) {
      state.pendingToolStack.splice(pendingIndex, 1);
      state.pendingToolCount = Math.max(0, state.pendingToolCount - 1);
      state.currentTool = state.pendingToolStack[state.pendingToolStack.length - 1]?.name ?? null;
      if (state.pendingToolCount === 0) {
        state.pendingToolStack.length = 0;
        state.currentTool = null;
      }
    }

    const delta = formatCounterDelta(before, snapshotCounters(state));
    this.reevaluate(sessionId, state, 'event:permission-rejected:transcript', delta);
  }

  /**
   * Subsystem G entry point: on Kangentic restart with a resumed
   * session whose Claude CLI has surviving descendant processes, adopt
   * those as anonymous bg shells. The watcher then prunes them as
   * they exit naturally.
   */
  adoptAnonymousBackgroundShells(sessionId: string, count: number): void {
    if (this.disposed) return;
    if (count <= 0) return;
    const state = this.getOrCreateState(sessionId);
    const before = snapshotCounters(state);
    state.anonymousBackgroundShellCount += count;
    const delta = formatCounterDelta(before, snapshotCounters(state));
    this.reevaluate(sessionId, state, 'event:bg-shells-adopted', delta);
  }

  // ==== Internal: re-evaluate after state mutation ====

  /**
   * Re-evaluate predicate after a state mutation. If activity should
   * change, commit the transition. The stability window applies to
   * any thinking->idle transition reached through the predicate path
   * (Stop event, SubagentStop, BackgroundShellEnd, watcher's
   * markBackgroundShellEnded). Forced idle paths (Interrupted,
   * forceIdle) bypass reevaluate entirely so the window doesn't
   * apply to them.
   */
  private reevaluate(
    sessionId: string,
    state: SessionEngineState,
    trigger: TransitionTrigger,
    counterDelta?: string,
  ): void {
    const fromActivity = state.activity;
    // Cheap predicate-only check: avoids allocating an ActivityReason
    // object on the common no-transition path. The reason is built
    // lazily below (only when we actually log or commit).
    const newActivity = derivePredicate(state);
    if (newActivity === fromActivity) {
      // No state change. Delegated to commitTransition rather than repeated
      // here: its own no-transition arm does exactly this (log the counter
      // delta, reschedule the timer) and now also reports a reason whose kind
      // moved. Two copies meant that report had two places to live.
      this.commitTransition(sessionId, state, newActivity, trigger, counterDelta);
      return;
    }
    // Stability window: only apply to thinking->idle. Idle->thinking
    // and ->permission are always immediate.
    const shouldDelayIdle =
      newActivity === 'idle'
      && state.activity === 'thinking'
      && this.idleStabilityWindowMs > 0;

    if (shouldDelayIdle) {
      // Idle deferred by stability window. The counter change that
      // would have flipped the state is real and worth logging now -
      // when the timer fires later, the actual transition gets its
      // own audit entry.
      if (counterDelta) {
        const reason = deriveReason(state);
        this.recordTransition(state, fromActivity, fromActivity, reason.kind, trigger, counterDelta);
      }
      state.pendingIdleAt = this.now() + this.idleStabilityWindowMs;
      this.scheduleTimer(sessionId, state);
      return;
    }

    this.commitTransition(sessionId, state, newActivity, trigger, counterDelta);
  }

  private commitTransition(
    sessionId: string,
    state: SessionEngineState,
    newActivity: ActivityState,
    trigger: TransitionTrigger,
    counterDelta?: string,
  ): void {
    if (state.activity === newActivity) {
      // No transition - but if counters changed, still log the step.
      if (counterDelta) {
        const reason = deriveReason(state);
        this.recordTransition(state, state.activity, state.activity, reason.kind, trigger, counterDelta);
      }
      // ...and if the REASON moved to a different kind, report it even though
      // the activity did not. Without this a session that stays `thinking` for
      // minutes reports nothing after the turn's first push.
      this.reportReasonIfChanged(sessionId, state);
      this.reportHeldTurnEnd(sessionId, state);
      this.scheduleTimer(sessionId, state);
      return;
    }
    const fromActivity = state.activity;
    state.activity = newActivity;
    state.pendingIdleAt = null;
    if (newActivity === 'idle') {
      state.idleTimestamp = this.now();
    } else {
      state.idleTimestamp = null;
    }
    // needsUserSince spans BOTH needs-user states (idle and permission), unlike
    // idleTimestamp above which is idle-only: stamp it only when entering a
    // needs-user state from thinking (a fresh park), leave it untouched on a
    // permission<->idle crossing (still the same park), and clear it on
    // entering thinking (the agent resumed).
    if (requiresUserInteraction(newActivity)) {
      if (!requiresUserInteraction(fromActivity)) state.needsUserSince = this.now();
    } else {
      state.needsUserSince = null;
    }
    // Entering thinking starts work the previous turn end does not describe
    // (a turn-initiating hook already cleared it; this also covers adopted
    // background shells, which start no turn).
    if (newActivity === 'thinking') state.turnEndSource = null;
    // A turn begins on idle to thinking. Permission back to thinking is the
    // same turn resuming, so it keeps the turn's start, except after a plan
    // approval, which re-stamps it where the prompt resolves (`processEvent`).
    if (newActivity === 'thinking' && fromActivity === 'idle') {
      state.turnStartedAt = this.now();
      this.callbacks.onTurnStarted?.(sessionId, state.turnStartedAt, 'idle');
    }
    const reason = deriveReason(state);
    this.recordTransition(state, fromActivity, newActivity, reason.kind, trigger, counterDelta);
    state.lastPushedReason = reason;
    this.callbacks.onActivityChange(sessionId, newActivity, reason);
    // A turn the agent ended, now fully settled (its stability window passed and
    // any background work it left has drained). Consumed so it reports once.
    if (fromActivity === 'thinking' && newActivity === 'idle' && state.turnEndSource === 'stop') {
      state.turnEndSource = null;
      const heldReported = state.heldTurnEndSerial === state.workSerial;
      this.callbacks.onTurnEnded?.(sessionId, state.turnStartedAt, state.workSerial, heldReported);
    }
    this.scheduleTimer(sessionId, state);
  }

  /**
   * The agent's Stop landed and only background work it left running keeps
   * the session thinking: report the turn end now, once per `workSerial`
   * (`onTurnEndedHeld`). The drain's own turn end still follows.
   */
  private reportHeldTurnEnd(sessionId: string, state: SessionEngineState): void {
    if (!isHeldByBackgroundWork(state) || state.heldTurnEndSerial === state.workSerial) return;
    state.heldTurnEndSerial = state.workSerial;
    this.callbacks.onTurnEndedHeld?.(sessionId, state.turnStartedAt, state.workSerial);
  }

  /**
   * Is the session's turn over, its end reported held, with only background
   * work it left keeping it thinking? A consumer that acts on the held turn end
   * asks this in place of "is it idle".
   */
  isTurnHeldByBackgroundWork(sessionId: string): boolean {
    const state = this.states.get(sessionId);
    return state !== undefined && isHeldByBackgroundWork(state) && state.heldTurnEndSerial === state.workSerial;
  }

  /**
   * Report the current reason when its KIND has moved since the last report,
   * with no activity transition to carry it.
   *
   * Kind only, never deep-equal. `pendingCount` and `currentTool` change on
   * nearly every event, so a deep-equal gate turns a channel that needs about
   * 180 reports over a five-minute turn into about a thousand. The one field
   * compared beside the kind is a permission wait's `waitKind`: a question
   * raised while an approval is open stays `permission` throughout, and the
   * card must still swap its mark.
   */
  private reportReasonIfChanged(sessionId: string, state: SessionEngineState): void {
    const reason = deriveReason(state);
    if (state.lastPushedReason && sameReasonShape(state.lastPushedReason, reason)) return;
    state.lastPushedReason = reason;
    this.callbacks.onReasonChange?.(sessionId, state.activity, reason);
  }

  private recordTransition(
    state: SessionEngineState,
    from: ActivityState,
    to: ActivityState,
    reasonKind: ActivityReason['kind'],
    trigger: TransitionTrigger,
    counterDelta?: string,
  ): void {
    const record: TransitionRecord = { ts: this.now(), from, to, reasonKind, trigger };
    if (counterDelta) record.counterDelta = counterDelta;
    state.recentTransitions.push(record);
    if (state.recentTransitions.length > RECENT_TRANSITIONS_RING_SIZE) {
      state.recentTransitions.splice(0, state.recentTransitions.length - RECENT_TRANSITIONS_RING_SIZE);
    }
  }

  // ==== Timers: stability window, bg-shell sole-holder grace, stale-thinking watchdog ====

  /**
   * The anchor time a watchdog hold's deadline is measured from. Single
   * source of truth shared by `scheduleTimer` (arming) and `onTick`
   * (firing) so the two cannot drift.
   *
   * - bg-shell holds: `bgShellHoldSince` (signal-only keep-alives like
   *   `markThinkingSignal` cannot push it out; only
   *   `markBackgroundShellsAlive` advances the anchor, on a watcher-confirmed
   *   cycle or a returned SSH link, so a phantom is still reclaimed at its
   *   threshold).
   * - `signal-or-pty-output` holds (stuck-pending-tools, stuck-subagent,
   *   stale-thinking): the FRESHER of `lastSignalAt` and `lastPtyOutputAt` -
   *   streaming TUI output keeps a genuinely-running turn from being
   *   force-idled even when hooks and the status heartbeat are both silent.
   * - `signal`: `lastSignalAt` only. Used by stale-thinking and stuck-subagent
   *   as their `parkedAnchor`: once the agent is BELIEVED parked, parked-TUI
   *   statusline repaints (PTY bytes) must stop deferring the net, so it
   *   ignores `lastPtyOutputAt`.
   *
   * A hold's `parkedAnchor` (when set) replaces `anchor` while the agent is
   * BELIEVED parked. The DEFAULT parked test is `state.idleHintPending` (it
   * said so), OR `state.turnForcedByHeartbeat` (a hook-less resume-picker turn
   * that can never fire an idle_hint - task #364), OR
   * `state.retryFailurePending` (a live `turn_retrying` hold - a parked-TUI
   * "retrying in Ns..." repaint during backoff must not defer the net forever
   * if the error is actually terminal). A hold may replace that test with its
   * own `parkedWhen`; `stuck-subagent` does, narrowing to `retryFailurePending`
   * alone so an idle_hint fired mid-subagent keeps the PTY anchor (task #237).
   * `fallback` is returned when the relevant anchor(s) are null.
   */
  private watchdogBaseTime(
    state: SessionEngineState,
    hold: WatchdogHold,
    fallback: number,
  ): number {
    // While the agent is believed parked, a hold may switch to a stricter
    // anchor (stale-thinking -> `signal`) so statusline PTY repaints stop
    // deferring it. Mirrors `effectiveThreshold`'s idle_hint short-grace
    // selection, but broadened beyond `idleHintPending` (see field doc above).
    // A hold may override which flags count as parked FOR IT (`parkedWhen`);
    // `stuck-subagent` narrows to `retryFailurePending` alone so #237's
    // idle_hint-mid-subagent case keeps the PTY anchor. See WatchdogHold.
    const believedParked = hold.parkedWhen !== undefined
      ? hold.parkedWhen(state)
      : state.idleHintPending || state.turnForcedByHeartbeat || state.retryFailurePending;
    const anchor = believedParked && hold.parkedAnchor !== undefined
      ? hold.parkedAnchor
      : hold.anchor;
    switch (anchor) {
      case 'bg-shell-hold-since':
        return state.bgShellHoldSince ?? fallback;
      case 'signal-or-pty-output': {
        const signals = [state.lastSignalAt, state.lastPtyOutputAt]
          .filter((timestamp): timestamp is number => timestamp !== null);
        return signals.length > 0 ? Math.max(...signals) : fallback;
      }
      case 'signal':
        return state.lastSignalAt ?? fallback;
    }
  }

  /**
   * The threshold a watchdog hold fires at, given the current state. Checked in
   * order:
   *
   * 1. `heartbeatForcedThresholdMs` (set only on stale-thinking) while
   *    `state.turnForcedByHeartbeat` is set: a hook-less resume-picker turn the
   *    status heartbeat force-thought and never confirmed by a real hook (task
   *    #331/#364) reclaims on this short grace instead of the general 180s.
   * 2. `idleHintThresholdMs` (set on stuck-subagent / stuck-pending-tools) while
   *    an `idle_hint` is pending: the agent reported it is waiting for input, so
   *    a counter still stuck > 0 is the aborted/errored-turn signature and
   *    should be reclaimed fast rather than at the 5-min cap.
   * 3. `hold.thresholdMs` otherwise.
   *
   * The two provenance flags are mutually exclusive in practice (both require a
   * real turn-initiating hook to have never fired), so the ordering above never
   * has to arbitrate a conflict. The anchor is unchanged by either branch, so a
   * genuinely-live holder that keeps streaming PTY output (or growing output
   * tokens) still defers the (shorter) deadline. Shared by arming
   * (`scheduleTimer`) and firing (`onTick`) so the two cannot drift.
   */
  private effectiveThreshold(hold: WatchdogHold, state: SessionEngineState): number {
    if (state.turnForcedByHeartbeat && hold.heartbeatForcedThresholdMs !== undefined) {
      return hold.heartbeatForcedThresholdMs;
    }
    if (state.idleHintPending && hold.idleHintThresholdMs !== undefined) {
      return hold.idleHintThresholdMs;
    }
    return hold.thresholdMs;
  }

  private scheduleTimer(sessionId: string, state: SessionEngineState): void {
    this.clearTimer(sessionId);
    if (this.disposed) return;

    const hold = state.activity === 'thinking'
      ? findActiveWatchdogHold(state, this.watchdogConfig)
      : undefined;

    // Maintain the bg-shell anchor before any early return, so it clears the
    // instant the bg-shell-only hold ends (another holder appears, or bg count
    // hits zero). Stamped here only when null, so signal-only keep-alives
    // (`markThinkingSignal`) re-run scheduleTimer but never advance it - that
    // immovability is what fixed the phantom-pin bug. The one path that DOES
    // advance it is `markBackgroundShellsAlive` (the watcher, on a confirmed-
    // alive cycle, or an SSH link that returned), which writes the anchor
    // directly before calling this.
    // A fresh BackgroundShellStart re-arms it: that event sets turnActive, so
    // the hold predicate briefly goes false (clearing the anchor here), then
    // the following Idle drops turnActive and the next scheduleTimer re-stamps.
    if (hold?.anchor === 'bg-shell-hold-since') {
      if (state.bgShellHoldSince === null) state.bgShellHoldSince = this.now();
    } else {
      state.bgShellHoldSince = null;
    }

    // Priority 1: pending stability-window idle has the soonest deadline.
    if (state.pendingIdleAt !== null) {
      const delay = Math.max(10, state.pendingIdleAt - this.now());
      this.armTimer(sessionId, delay);
      return;
    }

    if (state.activity !== 'thinking' || !hold) return;

    const baseTime = this.watchdogBaseTime(state, hold, this.now());
    const delay = Math.max(50, this.effectiveThreshold(hold, state) - (this.now() - baseTime));
    this.armTimer(sessionId, delay);
  }

  private armTimer(sessionId: string, delayMs: number): void {
    const timer = setTimeout(() => this.onTick(sessionId), delayMs);
    timer.unref();
    this.timers.set(sessionId, timer);
  }

  private clearTimer(sessionId: string): void {
    const existing = this.timers.get(sessionId);
    if (existing) {
      clearTimeout(existing);
      this.timers.delete(sessionId);
    }
  }

  private onTick(sessionId: string): void {
    this.timers.delete(sessionId);
    if (this.disposed) return;
    const state = this.states.get(sessionId);
    if (!state) return;

    // Stability-window idle commit.
    if (state.pendingIdleAt !== null && this.now() >= state.pendingIdleAt) {
      // Re-derive: if a new counter became active during the window, suppress.
      const { activity: derived } = deriveActivityAndReason(state);
      state.pendingIdleAt = null;
      if (derived === 'idle') {
        this.commitTransition(sessionId, state, 'idle', 'timer:stability');
      } else {
        this.scheduleTimer(sessionId, state);
      }
      return;
    }

    if (state.activity !== 'thinking') return;

    const hold = findActiveWatchdogHold(state, this.watchdogConfig);
    const baseTime = hold ? this.watchdogBaseTime(state, hold, 0) : 0;
    const sinceSignal = this.now() - baseTime;

    if (hold && sinceSignal >= this.effectiveThreshold(hold, state)) {
      // A session whose link is down sends no hooks and no output, so a due watchdog would read
      // that silence as a stuck agent and force idle on a turn that is still running on the host.
      if (this.isHeld?.(sessionId)) {
        this.armTimer(sessionId, HELD_WATCHDOG_RECHECK_MS);
        return;
      }
      const before = snapshotCounters(state);
      this.emitSyntheticIdleTimeout(sessionId);
      hold.reset(state);
      // A watchdog hatch GUESSED the turn ended (a holder was stuck past its
      // threshold); it is never a hook-authoritative idle. Set false here so it
      // persists through a deferred (stability-window) commit too - both the
      // immediate and the deferred watchdog idle stay fallbacks, keeping the
      // heartbeat recovery free to wake a session that is actually generating.
      state.idleAuthoritative = false;
      // Tally the compensation. The trigger label is the canonical
      // discriminator so future watchdogs added to the table are
      // counted automatically as long as their trigger key matches.
      if (hold.trigger === 'timer:stale-thinking') {
        state.compensationCounters.staleThinking += 1;
      } else if (hold.trigger === 'timer:bg-shell-hatch') {
        state.compensationCounters.bgShellHatch += 1;
      } else if (hold.trigger === 'timer:stuck-pending-tools') {
        state.compensationCounters.stuckPendingTools += 1;
      } else if (hold.trigger === 'timer:stuck-subagent') {
        state.compensationCounters.stuckSubagent += 1;
      }
      const delta = formatCounterDelta(before, snapshotCounters(state));
      // Schedule the idle commit through the stability window unless
      // the hold opted out (stale-thinking watchdog wants instant
      // emission, no flicker risk because turnActive was the only
      // holder and we just cleared it).
      if (hold.applyStabilityWindow && this.idleStabilityWindowMs > 0) {
        state.pendingIdleAt = this.now() + this.idleStabilityWindowMs;
        this.scheduleTimer(sessionId, state);
      } else {
        this.commitTransition(sessionId, state, 'idle', hold.trigger, delta);
      }
      return;
    }

    // Conditions changed since we armed, or threshold not reached - re-arm.
    this.scheduleTimer(sessionId, state);
  }

  private emitSyntheticIdleTimeout(sessionId: string): void {
    if (!this.callbacks.onSyntheticEvent) return;
    const syntheticEvent: SessionEvent = {
      ts: this.now(),
      type: EventType.Idle,
      detail: IdleReason.Timeout,
    };
    this.callbacks.onSyntheticEvent(sessionId, syntheticEvent);
  }

  /**
   * Predicate for `session-telemetry.ts:maybeSuppressPtyTracker` -
   * "is this event a thinking-initiating event?". Replaces the
   * vestigial `EventTypeActivity` map.
   */
  static isTurnInitiatingEvent(eventType: EventType): boolean {
    return TURN_INITIATING_EVENTS.has(eventType);
  }

  /**
   * Is this a tool event from an internal CLI agent, which the engine only
   * logs (`isInternalAgentToolEvent`)? Asked by `SessionTelemetry` before its
   * other consumers, so the usage count and the plan-exit, PR and push
   * detectors skip it too. Read before `processEvent`, which never changes
   * the answer for the event it is given.
   */
  isInternalAgentEvent(sessionId: string, event: SessionEvent): boolean {
    const state = this.states.get(sessionId);
    return isInternalAgentToolEvent(
      state ?? { subagentDepth: 0, subagentLifecycleById: new Map(), startedSubagentIds: new Set() },
      event,
    );
  }
}

/**
 * The agent ended its turn with its own Stop, and background work it left
 * running is all that keeps the session thinking: no turn, tool call,
 * subagent or permission prompt is open.
 */
function isHeldByBackgroundWork(state: SessionEngineState): boolean {
  return state.activity === 'thinking'
    && state.turnEndSource === 'stop'
    && !state.turnActive
    && deriveReason(state).kind === 'background-shell';
}

/**
 * A compaction that starts with no turn active: the CLI compacting an idle
 * session, or one held only by background work. It is not a turn. Counted as
 * one, an idle compaction showed a session working for 6.8 minutes until the
 * stale-thinking watchdog ended it, and its `workSerial` bump moved the turn
 * past the reply the workflow's step check had to read. A compaction inside a
 * turn changes nothing either way, since the turn already holds the session.
 */
function isCompactionOutsideTurn(state: SessionEngineState, event: SessionEvent): boolean {
  return event.type === EventType.Compact && !state.turnActive;
}
