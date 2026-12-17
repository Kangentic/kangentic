/**
 * Wait for an agent's turn to end (#1497), for `kangentic_wait_for_turn`.
 *
 * A watcher of another task's agent, or of a task's Design agent, could only
 * read its saves, which do not say whether it is still working: a Command
 * Terminal judged a Design agent "still mid-pass" from its saves after it had
 * finished. Main's activity engine knows, and this answers from it.
 *
 * The answer is about a TURN, not a state. An agent that is idle now may not
 * have started on the message just sent: a send to a Design agent that is not
 * up returns at once while the agent starts, and a `deliverWhen: "idle"` send
 * is held for the next idle. So idle counts only when a turn ended at or after
 * `since`, and after the Enter of the last message pasted into the agent, and
 * nothing is still on its way to it. The Enter check covers the gap between a
 * paste and the agent showing as working, when it still reads idle with nothing
 * pending and its previous turn's end would pass the other two. A permission prompt
 * counts whenever it began: the agent needs the owner, and waiting longer
 * cannot change that.
 *
 * Pure apart from the timers, behind a structural interface, so the unit tests
 * drive it with a stub engine.
 */

import type { ActivityState } from '../../../shared/types';
import { dispositionOf } from '../../../shared/activity-engine/activity-state';

/** The longest one call waits: under the MCP client's own call timeout (`kangentic_browser_wait` measured it, #1290). */
export const TURN_WAIT_MAX_TIMEOUT_MS = 45_000;
export const TURN_WAIT_DEFAULT_TIMEOUT_MS = 30_000;
/** A backstop read between events, for what emits none: a start finishing, a held send landing. */
export const TURN_WAIT_POLL_MS = 1_000;

/** How a wait ended. A caller's abort also reads `timeout`, with `TurnWaitResult.aborted` set. */
export type TurnWaitOutcome = 'idle' | 'permission' | 'exited' | 'not_running' | 'timeout';

/** The engine reads the wait needs (`SessionManager` provides them). */
export interface TurnWaitEngine {
  getActivityCache(): Record<string, ActivityState>;
  getActivityStatsSnapshot(sessionId: string): {
    recentTransitions: ReadonlyArray<{ ts: number; from: ActivityState; to: ActivityState }>;
  } | null;
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  off(event: string, listener: (...args: unknown[]) => void): unknown;
}

/** The agent waited on, read again at every check: a Design agent may start, or be replaced, during the wait. */
export interface TurnWaitTarget {
  /** Its live session's id now, or null while none runs. */
  currentSession(): string | null;
  /** A start of it, or a message to it, is still on its way: keep waiting rather than answer. */
  arriving(): boolean;
  /** Messages for the session that have not landed yet (`SessionSendCoordinator.pendingFor`). */
  pendingSends(sessionId: string): number;
  /**
   * When the Enter of the last message pasted into the session went in, or null
   * (`SessionSendCoordinator.lastEnteredAt`). Between that Enter and the agent
   * showing as working, it still reads idle with nothing pending, so a turn end
   * counts only after it.
   */
  lastEnteredAt(sessionId: string): number | null;
}

export interface TurnWaitOptions {
  /** Epoch ms. Only a turn that ends at or after it counts as the turn's end. */
  since: number;
  timeoutMs: number;
  signal?: AbortSignal;
  now?: () => number;
  pollMs?: number;
}

export interface TurnWaitResult {
  outcome: TurnWaitOutcome;
  /** The state at the answer, or null when no session runs. */
  state: ActivityState | null;
  sessionId: string | null;
  /** Epoch ms of the turn's end, when one ended at or after `since`. */
  turnEndedAt: number | null;
  /** Whether a turn started at or after `since` and the last message's Enter, or is in progress. */
  turnStarted: boolean;
  pendingSends: number;
  waitedMs: number;
  /** True when the caller's abort ended the wait. */
  aborted: boolean;
}

/** Clamp a requested timeout to (0, the ceiling], defaulting when unset. */
export function clampTurnWaitTimeout(requested: number | undefined): number {
  if (requested === undefined || !Number.isFinite(requested) || requested <= 0) return TURN_WAIT_DEFAULT_TIMEOUT_MS;
  return Math.min(Math.floor(requested), TURN_WAIT_MAX_TIMEOUT_MS);
}

type Transition = { ts: number; from: ActivityState; to: ActivityState };

/** The engine's ring of recent transitions for a session, read once per check. */
function transitionsOf(engine: TurnWaitEngine, sessionId: string): ReadonlyArray<Transition> {
  return engine.getActivityStatsSnapshot(sessionId)?.recentTransitions ?? [];
}

/** The newest real transition at or after `since` that `matches` accepts, scanning the ring newest first. */
function newestTransitionSince(
  transitions: ReadonlyArray<Transition>,
  since: number,
  matches: (transition: Transition) => boolean,
): Transition | null {
  for (let index = transitions.length - 1; index >= 0; index--) {
    const transition = transitions[index];
    if (transition.ts < since) return null;
    if (transition.from !== transition.to && matches(transition)) return transition;
  }
  return null;
}

/** The newest turn end (an active-to-idle transition) at or after `since`. */
function turnEndSince(transitions: ReadonlyArray<Transition>, since: number): number | null {
  return newestTransitionSince(
    transitions,
    since,
    (transition) => dispositionOf(transition.from) === 'active' && dispositionOf(transition.to) === 'idle',
  )?.ts ?? null;
}

/** Whether a turn began at or after `since`: an idle-to-active transition. */
function turnStartSince(transitions: ReadonlyArray<Transition>, since: number): boolean {
  return newestTransitionSince(transitions, since, (transition) => dispositionOf(transition.to) === 'active') !== null;
}

export function waitForTurnEnd(
  engine: TurnWaitEngine,
  target: TurnWaitTarget,
  options: TurnWaitOptions,
): Promise<TurnWaitResult> {
  const now = options.now ?? Date.now;
  const startedAt = now();
  const { since } = options;

  return new Promise<TurnWaitResult>((resolve) => {
    /** The session this wait has seen, so its end reads as an exit rather than as no agent. */
    let seenSessionId: string | null = null;
    let settled = false;
    let deadline: ReturnType<typeof setTimeout> | null = null;
    let poll: ReturnType<typeof setInterval> | null = null;

    /** The turn that counts starts after both the reference time and the last message's Enter. */
    const countsFrom = (sessionId: string): number => Math.max(since, target.lastEnteredAt(sessionId) ?? since);

    const snapshot = (outcome: TurnWaitOutcome, aborted = false): TurnWaitResult => {
      const live = target.currentSession();
      const waitedMs = now() - startedAt;
      if (!live) {
        return {
          outcome,
          state: null,
          sessionId: outcome === 'exited' ? seenSessionId : null,
          turnEndedAt: null,
          turnStarted: false,
          pendingSends: 0,
          waitedMs,
          aborted,
        };
      }
      const state = engine.getActivityCache()[live] ?? null;
      const transitions = transitionsOf(engine, live);
      const countsFromMs = countsFrom(live);
      return {
        outcome,
        state,
        sessionId: live,
        turnEndedAt: turnEndSince(transitions, countsFromMs),
        turnStarted: (state !== null && dispositionOf(state) === 'active') || turnStartSince(transitions, countsFromMs),
        pendingSends: target.pendingSends(live),
        waitedMs,
        aborted,
      };
    };

    const finish = (outcome: TurnWaitOutcome, aborted = false): void => {
      if (settled) return;
      settled = true;
      if (deadline) clearTimeout(deadline);
      if (poll) clearInterval(poll);
      engine.off('activity', onEngineEvent);
      engine.off('exit', onEngineEvent);
      engine.off('session-removed', onEngineEvent);
      options.signal?.removeEventListener('abort', onAbort);
      resolve(snapshot(outcome, aborted));
    };

    /** The answer, if the agent's state gives one now. */
    function decide(): TurnWaitOutcome | null {
      const sessionId = target.currentSession();
      if (!sessionId) {
        if (target.arriving()) return null;
        return seenSessionId ? 'exited' : 'not_running';
      }
      seenSessionId = sessionId;
      const state = engine.getActivityCache()[sessionId];
      if (state === undefined) return null;
      // activity-state-ok: granular, a prompt for the owner answers the wait however long ago it opened.
      if (state === 'permission') return 'permission';
      if (dispositionOf(state) === 'active') return null;
      if (turnEndSince(transitionsOf(engine, sessionId), countsFrom(sessionId)) === null) return null;
      if (target.pendingSends(sessionId) > 0 || target.arriving()) return null;
      return 'idle';
    }

    function check(): void {
      if (settled) return;
      const outcome = decide();
      if (outcome) finish(outcome);
    }

    /**
     * Every session's events reach this, so another session's are dropped before
     * the full check. Each event's first argument is its session id. One about a
     * session this wait has not seen still checks when it is the target now: a
     * Design agent that just started.
     */
    function onEngineEvent(...args: unknown[]): void {
      if (settled) return;
      const eventSessionId = args[0];
      if (typeof eventSessionId === 'string' && eventSessionId !== seenSessionId && eventSessionId !== target.currentSession()) return;
      check();
    }

    function onAbort(): void {
      finish('timeout', true);
    }

    if (options.signal?.aborted) {
      finish('timeout', true);
      return;
    }
    check();
    if (settled) return;
    engine.on('activity', onEngineEvent);
    engine.on('exit', onEngineEvent);
    engine.on('session-removed', onEngineEvent);
    options.signal?.addEventListener('abort', onAbort, { once: true });
    deadline = setTimeout(() => finish('timeout'), options.timeoutMs);
    poll = setInterval(check, options.pollMs ?? TURN_WAIT_POLL_MS);
  });
}
