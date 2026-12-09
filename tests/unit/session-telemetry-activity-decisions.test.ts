/**
 * Activity-decision tests for SessionTelemetry. The orchestrator's wiring is
 * covered by session-telemetry-wiring.test.ts; this file pins the three places
 * SessionTelemetry makes its OWN activity decision rather than delegating to
 * the engine's predicate:
 *
 *  - forceActivity(): the generic force primitive (PTY tracker / external).
 *  - processStatusUpdate(): heartbeat recovery - tokens grew while idle for
 *    >1s means the agent silently resumed, so force thinking.
 *  - checkIdleTimeouts(): the per-minute sweep that auto-suspends a session
 *    idle past the configured timeout, and skips one exempt from it (a
 *    Command Terminal) and one whose task is open, whose wait starts over when
 *    the task closes.
 *  - handlePtyIdle(), reached through the PTY tracker: silence while a
 *    background shell is tracked ends the turn but keeps the shell (task #859).
 *  - ingestEvents({ suppressesPtyTracker }): whether a turn-initiating event
 *    turns the PTY fallback off.
 *
 * The bg-shell watcher is disabled (no OS process enumeration needed) and
 * engine timings are collapsed so transitions are synchronous.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { SessionTelemetry } from '../../src/main/activity-engine/session-telemetry';
import type { SessionTelemetryOptions } from '../../src/main/activity-engine/session-telemetry';
import { EventType, Activity, IdleReason, PromptReason } from '../../src/shared/types';
import type { ActivityState, ActivityReason, AgentParser, SessionEvent, SessionUsage } from '../../src/shared/types';
import { NO_ACTIVITY_HOLD_FLAG } from '../../src/shared/activity-engine/background-shell-hold';

interface DecisionLog {
  activityChanges: Array<{ sessionId: string; activity: ActivityState; reason: ActivityReason }>;
  events: Array<{ sessionId: string; event: SessionEvent }>;
  suspends: string[];
  idleTimeouts: string[];
}

function makeTelemetry(
  log: DecisionLog,
  notRunning: Set<string>,
  engineOverrides: Partial<NonNullable<SessionTelemetryOptions['activityEngineOptions']>> = {},
  idleTimeoutExempt: Set<string> = new Set(),
  onAgentSessionId?: (sessionId: string, agentSessionId: string) => void,
  openTasks: Set<string> = new Set(),
): SessionTelemetry {
  const staleThinkingTimeoutMs = engineOverrides.staleThinkingTimeoutMs ?? 600_000;
  const options: SessionTelemetryOptions = {
    disableBgShellWatcher: true,
    activityEngineOptions: {
      bgShellEscapeHatchMs: 600_000,
      staleThinkingTimeoutMs,
      // Default to the resolved staleThinkingTimeoutMs (not the production
      // 30s fast-heal default) so tests that override staleThinkingTimeoutMs
      // to a short test window and expect a heartbeat-forced turn to reclaim
      // on that same window (e.g. the #331 resume-picker suite below) are
      // unaffected by the heartbeat-forced short grace.
      staleAfterHeartbeatForcedMs: staleThinkingTimeoutMs,
      idleStabilityWindowMs: 0,
      ...engineOverrides,
    },
  };
  return new SessionTelemetry(
    {
      onUsageChange: () => {},
      onActivityChange: (sessionId, activity, reason) => {
        log.activityChanges.push({ sessionId, activity, reason });
      },
      onEvent: (sessionId, event) => {
        log.events.push({ sessionId, event });
      },
      onIdleTimeout: (sessionId) => {
        log.idleTimeouts.push(sessionId);
      },
      onPlanExit: () => {},
      onPRCandidate: () => {},
      requestSuspend: (sessionId) => {
        log.suspends.push(sessionId);
      },
      isSessionRunning: (sessionId) => !notRunning.has(sessionId),
      isIdleTimeoutExempt: (sessionId) => idleTimeoutExempt.has(sessionId),
      isTaskOpen: (sessionId) => openTasks.has(sessionId),
      ...(onAgentSessionId ? { onAgentSessionId } : {}),
    },
    options,
  );
}

/** Build a minimal valid SessionUsage with the given cumulative token totals. */
function usage(totalInputTokens: number, totalOutputTokens: number): SessionUsage {
  return {
    contextWindow: {
      usedPercentage: 0,
      usedTokens: totalInputTokens,
      cacheTokens: 0,
      totalInputTokens,
      totalOutputTokens,
      contextWindowSize: 200_000,
    },
    cost: { totalCostUsd: 0, totalDurationMs: 0 },
    model: { id: 'claude-opus-4-8', displayName: 'Opus' },
  };
}

describe('SessionTelemetry activity decisions', () => {
  let log: DecisionLog;
  let notRunning: Set<string>;
  let idleTimeoutExempt: Set<string>;
  let openTasks: Set<string>;
  let telemetry: SessionTelemetry;

  beforeEach(() => {
    vi.useFakeTimers();
    log = { activityChanges: [], events: [], suspends: [], idleTimeouts: [] };
    notRunning = new Set();
    idleTimeoutExempt = new Set();
    openTasks = new Set();
    telemetry = makeTelemetry(log, notRunning, {}, idleTimeoutExempt, undefined, openTasks);
  });

  afterEach(() => {
    telemetry.dispose();
    vi.useRealTimers();
  });

  describe('forceActivity', () => {
    it('forces thinking and pushes a synthetic PTY-activity Prompt event', () => {
      telemetry.initSession('s1');
      telemetry.forceActivity('s1', Activity.Thinking);
      expect(telemetry.getActivityCache()['s1']).toBe('thinking');
      const last = log.events[log.events.length - 1].event;
      expect(last.type).toBe(EventType.Prompt);
      expect(last.detail).toBe(PromptReason.PtyActivity);
    });

    it('forces idle and pushes a synthetic Idle/Prompt event', () => {
      telemetry.initSession('s1');
      telemetry.forceActivity('s1', Activity.Thinking);
      telemetry.forceActivity('s1', Activity.Idle);
      expect(telemetry.getActivityCache()['s1']).toBe('idle');
      const last = log.events[log.events.length - 1].event;
      expect(last.type).toBe(EventType.Idle);
      expect(last.detail).toBe(IdleReason.Prompt);
    });

    // Task #859: a session history parser's turn-end hint (Grok's
    // updates.jsonl, Codex's rollout) must not wipe a background hold, or the
    // still-running process folds into the watcher's helper baseline.
    it('ends the turn without clearing a tracked background shell', () => {
      telemetry.initSession('s1');
      telemetry.ingestEvents('s1', [
        { ts: Date.now(), type: EventType.Prompt },
        { ts: Date.now(), type: EventType.ToolStart, tool: 'run_terminal_command' },
        { ts: Date.now(), type: EventType.BackgroundShellStart, tool: 'run_terminal_command', detail: 'task-1' },
        { ts: Date.now(), type: EventType.ToolEnd, tool: 'run_terminal_command' },
      ]);
      telemetry.forceActivity('s1', Activity.Idle);
      const state = telemetry.getActivityStatsSnapshot('s1');
      expect(state?.backgroundShellIds).toEqual(['task-1']);
      // The shell still holds the session, the turn itself is over.
      expect(telemetry.getActivityCache()['s1']).toBe('thinking');
      expect(state?.turnActive).toBe(false);
      // The hint went through the normal event path, so the log shows it.
      const last = log.events[log.events.length - 1].event;
      expect(last).toMatchObject({ type: EventType.Idle, detail: IdleReason.Prompt });
    });

    it('keeps an exempt shell through the hint too, and still reads idle', () => {
      telemetry.initSession('s1');
      telemetry.ingestEvents('s1', [
        { ts: Date.now(), type: EventType.Prompt },
        { ts: Date.now(), type: EventType.BackgroundShellStart, tool: 'powershell', detail: 'probe-server', noActivityHold: true },
      ]);
      telemetry.forceActivity('s1', Activity.Idle);
      expect(telemetry.getActivityStatsSnapshot('s1')?.exemptBackgroundShellIds).toEqual(['probe-server']);
      expect(telemetry.getActivityCache()['s1']).toBe('idle');
    });

    // A launch whose detail is a command string (not an id-shaped token) is
    // tracked as an anonymous slot, a count with no id. The hint must treat
    // that slot as a tracked shell too, or it takes the plain forceIdle path,
    // which zeroes the count and drops the hold.
    //
    // Red-green: drop `state.anonymousBackgroundShellCount` from the sum in
    // `tracksBackgroundShells` and this goes red (the count reads 0 and the
    // session reads idle).
    it('keeps an anonymous shell slot through the hint too', () => {
      telemetry.initSession('s1');
      telemetry.ingestEvents('s1', [
        { ts: Date.now(), type: EventType.Prompt },
        { ts: Date.now(), type: EventType.ToolStart, tool: 'run_terminal_command' },
        { ts: Date.now(), type: EventType.BackgroundShellStart, tool: 'run_terminal_command', detail: 'npm run dev' },
        { ts: Date.now(), type: EventType.ToolEnd, tool: 'run_terminal_command' },
      ]);
      const before = telemetry.getActivityStatsSnapshot('s1');
      // Precondition: the command string landed as an anonymous slot, not a named id.
      expect(before?.anonymousBackgroundShellCount).toBe(1);
      expect(before?.backgroundShellIds).toEqual([]);

      telemetry.forceActivity('s1', Activity.Idle);

      const after = telemetry.getActivityStatsSnapshot('s1');
      expect(after?.anonymousBackgroundShellCount).toBe(1);
      expect(after?.turnActive).toBe(false);
      // The slot still holds the session; the turn itself is over.
      expect(telemetry.getActivityCache()['s1']).toBe('thinking');
    });
  });

  // Task #859: a session history file can report background commands while the
  // PTY tracker still runs (Codex, whose hooks may never flow). The tracker's
  // silence is then the agent waiting on its command, not the agent being done,
  // so `handlePtyIdle` ends the turn but leaves the shells, the hold, and the
  // anchors their watchdogs read in place.
  describe('PTY silence while a background shell is tracked', () => {
    /** Longer than the PTY tracker's silence threshold (3s), shorter than every watchdog. */
    const PAST_PTY_SILENCE_MS = 5_000;

    beforeEach(() => {
      // Replace the outer instance with one whose bg-shell-only grace cannot
      // fire inside this block, so only the PTY path under test can end a hold.
      telemetry.dispose();
      telemetry = makeTelemetry(log, notRunning, { bgShellOnlyGraceMs: 600_000 });
      telemetry.initSession('s1');
      // markBackgroundShellsAsServices logs its outcome; keep the run quiet.
      vi.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterEach(() => {
      vi.restoreAllMocks();
    });

    /** A turn that launches a background command and finishes the launching tool call. */
    function launchBackgroundShell(detail: string, extra: Partial<SessionEvent> = {}): void {
      telemetry.ingestEvents('s1', [
        { ts: Date.now(), type: EventType.Prompt },
        { ts: Date.now(), type: EventType.ToolStart, tool: 'run_terminal_command' },
        { ts: Date.now(), type: EventType.BackgroundShellStart, tool: 'run_terminal_command', detail, ...extra },
        { ts: Date.now(), type: EventType.ToolEnd, tool: 'run_terminal_command' },
      ]);
    }

    /** Output, then silence: the tracker reaches `handlePtyIdle` through its silence timer. */
    function letPtyGoSilent(): void {
      telemetry.notifyPtyData('s1');
      vi.advanceTimersByTime(PAST_PTY_SILENCE_MS);
    }

    function ptyIdleWasReported(): boolean {
      return log.events.some(({ event }) => event.type === EventType.Idle && event.detail === IdleReason.Silence);
    }

    // Red-green: revert `handlePtyIdle` to a bare `forceIdle(sessionId)` and the
    // shell id is cleared, the session reads idle at once, and this goes red.
    it('keeps a named holding shell and the thinking hold, then idles when the shell ends', () => {
      launchBackgroundShell('88918');
      expect(telemetry.getActivityStatsSnapshot('s1')?.backgroundShellIds).toEqual(['88918']);

      letPtyGoSilent();

      // Precondition: the silence really reached the idle handler.
      expect(ptyIdleWasReported()).toBe(true);
      const held = telemetry.getActivityStatsSnapshot('s1');
      expect(held?.backgroundShellIds).toEqual(['88918']);
      expect(held?.turnActive).toBe(false);
      expect(telemetry.getActivityCache()['s1']).toBe('thinking');

      // The shell exiting is what finally releases the session.
      telemetry.ingestEvents('s1', [{ ts: Date.now(), type: EventType.BackgroundShellEnd, detail: '88918' }]);
      expect(telemetry.getActivityStatsSnapshot('s1')?.backgroundShellIds).toEqual([]);
      expect(telemetry.getActivityCache()['s1']).toBe('idle');
    });

    // Red-green: drop `if (!keepBackgroundShells)` around the two anchor
    // resets in `ActivityEngine.forceIdle` and both anchors read null.
    it('keeps the liveness anchors the shell watchdogs read', () => {
      launchBackgroundShell('88918');
      telemetry.activityEngine.markPtyOutput('s1');
      const stateBefore = telemetry.activityEngine.getState('s1');
      const lastSignalAtBefore = stateBefore?.lastSignalAt;
      const lastPtyOutputAtBefore = stateBefore?.lastPtyOutputAt;
      expect(lastSignalAtBefore).not.toBeNull();
      expect(lastPtyOutputAtBefore).not.toBeNull();

      telemetry.notifyPtyData('s1');
      vi.advanceTimersByTime(PAST_PTY_SILENCE_MS);

      expect(ptyIdleWasReported()).toBe(true);
      const stateAfter = telemetry.activityEngine.getState('s1');
      expect(stateAfter?.lastSignalAt).toBe(lastSignalAtBefore);
      expect(stateAfter?.lastPtyOutputAt).toBe(lastPtyOutputAtBefore);
    });

    // Red-green: drop `if (!keepBackgroundShells)` around the five clears in
    // `ActivityEngine.forceIdle` and each of these reads empty / 0.
    it('keeps every shell set and memo: named, exempt, anonymous, and the two pending memos', () => {
      launchBackgroundShell('88918');
      telemetry.ingestEvents('s1', [
        // Named, flagged at launch: lands in the exempt set. Ingested before the
        // anonymous launch below, so it cannot consume that slot as a promotion.
        { ts: Date.now(), type: EventType.BackgroundShellStart, tool: 'run_terminal_command', detail: 'probe-server', noActivityHold: true },
        // Anonymous launch flagged no-activity-hold: counts as a slot and
        // remembers its tool id until the shell's id arrives.
        {
          ts: Date.now(),
          type: EventType.BackgroundShellStart,
          tool: 'run_terminal_command',
          toolId: 'tool-flagged',
          detail: `npm run dev ${NO_ACTIVITY_HOLD_FLAG}`,
        },
      ]);
      // The agent marks an id as a service before the engine has seen it start.
      telemetry.activityEngine.markBackgroundShellsAsServices('s1', ['svc-pending']);
      const stateBefore = telemetry.activityEngine.getState('s1');
      // Preconditions: all five collections hold something.
      expect([...(stateBefore?.activeBackgroundShellIds ?? [])]).toEqual(['88918']);
      expect([...(stateBefore?.exemptBackgroundShellIds ?? [])]).toEqual(['probe-server']);
      expect(stateBefore?.anonymousBackgroundShellCount).toBe(1);
      expect([...(stateBefore?.pendingExemptShellToolIds ?? [])]).toEqual(['tool-flagged']);
      expect([...(stateBefore?.pendingServiceShellIds ?? [])]).toEqual(['svc-pending']);

      letPtyGoSilent();

      expect(ptyIdleWasReported()).toBe(true);
      const stateAfter = telemetry.activityEngine.getState('s1');
      expect([...(stateAfter?.activeBackgroundShellIds ?? [])]).toEqual(['88918']);
      expect([...(stateAfter?.exemptBackgroundShellIds ?? [])]).toEqual(['probe-server']);
      expect(stateAfter?.anonymousBackgroundShellCount).toBe(1);
      expect([...(stateAfter?.pendingExemptShellToolIds ?? [])]).toEqual(['tool-flagged']);
      expect([...(stateAfter?.pendingServiceShellIds ?? [])]).toEqual(['svc-pending']);
      expect(telemetry.getActivityCache()['s1']).toBe('thinking');
    });

    // An exempt shell is tracked (its process is alive, the watcher counts it)
    // but never holds the session. PTY silence still ends the turn, and the
    // session goes idle with the exempt entry intact.
    //
    // Red-green: revert `handlePtyIdle` to a bare `forceIdle(sessionId)` and the
    // session still reads idle, but the exempt set is cleared, so the id
    // assertion goes red.
    it('leaves an exempt-only shell tracked and goes idle', () => {
      launchBackgroundShell('probe-server', { noActivityHold: true });
      expect(telemetry.getActivityStatsSnapshot('s1')?.exemptBackgroundShellIds).toEqual(['probe-server']);

      letPtyGoSilent();

      expect(ptyIdleWasReported()).toBe(true);
      expect(telemetry.getActivityStatsSnapshot('s1')?.exemptBackgroundShellIds).toEqual(['probe-server']);
      expect(telemetry.getActivityCache()['s1']).toBe('idle');
    });

    // Control: with nothing tracked the PTY idle is the unchanged hard idle.
    it('with no shell tracked, goes idle at once and clears the anchors and memos', () => {
      telemetry.ingestEvents('s1', [{ ts: Date.now(), type: EventType.Prompt }]);
      // A memo for a shell the engine never saw start does not count as tracked.
      telemetry.activityEngine.markBackgroundShellsAsServices('s1', ['svc-pending']);
      telemetry.activityEngine.markPtyOutput('s1');
      expect(telemetry.getActivityCache()['s1']).toBe('thinking');
      expect(telemetry.activityEngine.getState('s1')?.pendingServiceShellIds.size).toBe(1);

      letPtyGoSilent();

      expect(ptyIdleWasReported()).toBe(true);
      expect(telemetry.getActivityCache()['s1']).toBe('idle');
      const stateAfter = telemetry.activityEngine.getState('s1');
      expect(stateAfter?.lastSignalAt).toBeNull();
      expect(stateAfter?.lastPtyOutputAt).toBeNull();
      expect(stateAfter?.pendingServiceShellIds.size).toBe(0);
    });
  });

  // `SessionManager` passes `{ suppressesPtyTracker: false }` for a session
  // history file that carries only part of the activity picture (Codex's
  // rollout). A turn-initiating event from such a file must leave the PTY
  // fallback running; the default, which every hook source uses, turns it off.
  describe('ingestEvents suppressesPtyTracker option', () => {
    const PAST_PTY_SILENCE_MS = 5_000;
    /** The only part of the parser `maybeSuppressPtyTracker` reads. */
    const hooksAndPtyParser = {
      runtime: { activity: { kind: 'hooks_and_pty' } },
    } as unknown as AgentParser;

    function promptThenPtySilence(options?: { suppressesPtyTracker?: boolean }): void {
      telemetry.initSession('s1', hooksAndPtyParser);
      telemetry.ingestEvents('s1', [{ ts: Date.now(), type: EventType.Prompt }], options);
      // Precondition: the prompt started a turn.
      expect(telemetry.getActivityCache()['s1']).toBe('thinking');
      telemetry.notifyPtyData('s1');
      vi.advanceTimersByTime(PAST_PTY_SILENCE_MS);
    }

    // Red-green: replace `options.suppressesPtyTracker !== false` in
    // `ingestEvents` with `false` and this goes red (the tracker stays on and
    // the silence idles the session).
    it('suppresses the PTY tracker on a turn-initiating event by default', () => {
      promptThenPtySilence();
      // Hooks proved themselves, so PTY silence is no longer read as idle.
      expect(telemetry.getActivityCache()['s1']).toBe('thinking');
    });

    // Red-green: replace `options.suppressesPtyTracker !== false` in
    // `ingestEvents` with `true` and this goes red (the prompt turns the
    // tracker off and the session stays thinking through the silence).
    it('leaves the PTY tracker running when the batch opts out', () => {
      promptThenPtySilence({ suppressesPtyTracker: false });
      expect(telemetry.getActivityCache()['s1']).toBe('idle');
    });
  });

  describe('processStatusUpdate heartbeat recovery', () => {
    it('forces thinking when output tokens grow while idle for >1s', () => {
      telemetry.initSession('s1'); // idle, idleTimestamp = now
      telemetry.processStatusUpdate('s1', usage(100, 50)); // seeds previousUsage
      expect(telemetry.getActivityCache()['s1']).toBe('idle');
      vi.advanceTimersByTime(1_500); // idle for >1s
      telemetry.processStatusUpdate('s1', usage(200, 100)); // output tokens grew
      expect(telemetry.getActivityCache()['s1']).toBe('thinking');
    });

    it('does NOT recover within the 1s grace (race guard)', () => {
      telemetry.initSession('s1');
      telemetry.processStatusUpdate('s1', usage(100, 50));
      vi.advanceTimersByTime(500); // under the 1s grace
      telemetry.processStatusUpdate('s1', usage(200, 100));
      expect(telemetry.getActivityCache()['s1']).toBe('idle');
    });

    it('does NOT recover when tokens did not grow', () => {
      telemetry.initSession('s1');
      telemetry.processStatusUpdate('s1', usage(100, 50));
      vi.advanceTimersByTime(1_500);
      telemetry.processStatusUpdate('s1', usage(100, 50)); // same totals
      expect(telemetry.getActivityCache()['s1']).toBe('idle');
    });

    // Claude's totalInputTokens is current context-window occupancy (cache +
    // input), which climbs while a session is parked at its prompt (cache
    // settling, pending/pasted input, statusline) with no generation. Heartbeat
    // recovery must compare OUTPUT tokens only, or that context-fill alone
    // false-flips a correct hook-derived idle to thinking. Values mirror the real
    // #295 window-2 capture: output frozen at 4111 while context drifted up.
    it('does NOT recover when only input (context occupancy) grows', () => {
      telemetry.initSession('s1');
      telemetry.processStatusUpdate('s1', usage(443667, 4111));
      vi.advanceTimersByTime(1_500);
      telemetry.processStatusUpdate('s1', usage(447789, 4111)); // context grew, output frozen
      expect(telemetry.getActivityCache()['s1']).toBe('idle');
    });

    it('recovers when output grows even if input is flat (real generation)', () => {
      telemetry.initSession('s1');
      telemetry.processStatusUpdate('s1', usage(447789, 200));
      vi.advanceTimersByTime(1_500);
      telemetry.processStatusUpdate('s1', usage(447789, 959)); // output grew: the agent resumed
      expect(telemetry.getActivityCache()['s1']).toBe('thinking');
    });

    // Contract: heartbeat recovery compares OUTPUT tokens only. A drop in
    // output tokens must never flip idle to thinking, regardless of how
    // much input (context-window occupancy) grew. This directly pins the
    // diff that replaced summed-token comparison with output-only comparison.
    //
    // Red-green: the old summed-token logic would compute
    //   (500 + 90) = 590 > (100 + 100) = 200 -> force thinking (wrong).
    // The current output-only logic computes
    //   90 > 100 -> false -> stays idle (correct).
    it('does NOT recover when output tokens drop even if input grows substantially', () => {
      telemetry.initSession('s1');
      telemetry.processStatusUpdate('s1', usage(100, 100)); // seed: input=100, output=100
      vi.advanceTimersByTime(1_500); // idle for >1s, past the grace window
      telemetry.processStatusUpdate('s1', usage(500, 90)); // input rose, output DROPPED
      expect(telemetry.getActivityCache()['s1']).toBe('idle');
    });

    it('keeps a thinking session warm without forcing a transition when output grows', () => {
      telemetry.initSession('s1');
      telemetry.ingestEvents('s1', [{ ts: Date.now(), type: EventType.Prompt }]);
      expect(telemetry.getActivityCache()['s1']).toBe('thinking');
      telemetry.processStatusUpdate('s1', usage(100, 50)); // seed previousUsage
      log.activityChanges.length = 0;
      telemetry.processStatusUpdate('s1', usage(120, 90)); // output grew: markThinkingSignal branch
      expect(telemetry.getActivityCache()['s1']).toBe('thinking');
      expect(log.activityChanges).toHaveLength(0);
    });

    // Task #294: a parked Claude session ticks total_output_tokens upward on
    // background housekeeping (compaction/summarization) with NO turn-start hook.
    // When the idle was hook-AUTHORITATIVE (a real Idle/Stop or idle_hint that
    // ended the turn), that output growth must NOT force-think it back to active -
    // the agent told us it is parked. (The fresh-initSession idle in the tests
    // above is NON-authoritative, which is why it correctly recovers; this is the
    // provenance distinction.)
    //
    // Red-green: drop the `!state.idleAuthoritative` guard in processStatusUpdate
    // and this goes red (the second status update force-thinks the parked agent).
    it('does NOT recover when output grows but the idle is hook-authoritative (parked agent)', () => {
      telemetry.initSession('s1');
      telemetry.ingestEvents('s1', [{ ts: Date.now(), type: EventType.Prompt }]); // thinking
      telemetry.ingestEvents('s1', [{ ts: Date.now(), type: EventType.Idle }]); // hook-authoritative idle
      expect(telemetry.getActivityCache()['s1']).toBe('idle');
      telemetry.processStatusUpdate('s1', usage(602813, 1273)); // seed previousUsage
      vi.advanceTimersByTime(1_500); // idle for >1s, past the grace
      telemetry.processStatusUpdate('s1', usage(610402, 1400)); // output grew (housekeeping)
      expect(telemetry.getActivityCache()['s1']).toBe('idle');
    });

    // The guard is provenance-scoped, not a blanket suppression: a FALLBACK idle
    // (here the stale-thinking watchdog reclaimed a stuck turn) still recovers
    // when output grows, since the engine only GUESSED the turn ended. This pins
    // that the heartbeat's real job (waking a non-authoritative idle whose agent
    // is actually generating) survives the fix.
    it('STILL recovers when output grows on a non-authoritative (watchdog) idle', () => {
      const localLog: DecisionLog = { activityChanges: [], events: [], suspends: [], idleTimeouts: [] };
      const localTelemetry = makeTelemetry(localLog, new Set(), { staleThinkingTimeoutMs: 1_000 });
      localTelemetry.initSession('s1');
      localTelemetry.ingestEvents('s1', [{ ts: Date.now(), type: EventType.Prompt }]); // thinking
      vi.advanceTimersByTime(1_100); // stale-thinking watchdog reclaims -> fallback idle
      expect(localTelemetry.getActivityCache()['s1']).toBe('idle');
      localTelemetry.processStatusUpdate('s1', usage(100, 50)); // seed previousUsage
      vi.advanceTimersByTime(1_500);
      localTelemetry.processStatusUpdate('s1', usage(100, 120)); // output grew: real generation
      expect(localTelemetry.getActivityCache()['s1']).toBe('thinking');
      localTelemetry.dispose();
    });

    /**
     * The settings-change restart (a ContextBar MODEL switch, and a column-config
     * model edit) suspends the session and respawns it with `--resume`. Its
     * documented contract is that the session resumes IDLE - no prompt, no
     * auto_command - but the CLI still runs its resume-picker context reload:
     * a CLI-INTERNAL turn that fires no hooks while `total_output_tokens` grows.
     * A freshly-initialised session's idle is non-authoritative, so the
     * heartbeat force-thought it and the board painted `thinking` for a fixed
     * 30s (`DEFAULT_STALE_AFTER_HEARTBEAT_FORCED_MS`) with the agent parked the
     * whole time.
     *
     * Reproduced live on a Sonnet 5 -> Opus -> Sonnet 5 switch: one interval,
     * `enterTrigger: force-thinking`, `durationMs: 30005`,
     * `exitTrigger: timer:stale-thinking`, `forceThinking: 1`, `staleThinking: 1`,
     * every other counter 0.
     */
    it('force-thinks a freshly resumed session on resume-picker output growth (the defect)', () => {
      telemetry.initSession('s1');
      expect(telemetry.getActivityCache()['s1']).toBe('idle');
      telemetry.processStatusUpdate('s1', usage(90_000, 100)); // seed previousUsage
      vi.advanceTimersByTime(1_500); // past the 1s grace
      telemetry.processStatusUpdate('s1', usage(96_000, 1_400)); // reload grows output
      expect(telemetry.getActivityCache()['s1']).toBe('thinking');
    });

    it('markIdleAuthoritative suppresses that, so a settings restart stays idle', () => {
      telemetry.initSession('s1');
      // What restartSessionForSettingsChange asserts after the respawn.
      telemetry.markIdleAuthoritative('s1');
      telemetry.processStatusUpdate('s1', usage(90_000, 100));
      vi.advanceTimersByTime(1_500);
      telemetry.processStatusUpdate('s1', usage(96_000, 1_400));
      expect(telemetry.getActivityCache()['s1']).toBe('idle');
    });

    it('markIdleAuthoritative is not sticky: a real turn restores normal recovery', () => {
      // The assertion is about THIS resume being parked, not about the session
      // forever. The flag is not cleared by the turn-initiating hook itself; it
      // is rewritten by whichever path commits the NEXT idle. Here that is the
      // watchdog hatch, which sets it false, so a later fallback idle whose
      // agent really is generating still recovers.
      const localLog: DecisionLog = { activityChanges: [], events: [], suspends: [], idleTimeouts: [] };
      const localTelemetry = makeTelemetry(localLog, new Set(), { staleThinkingTimeoutMs: 1_000 });
      localTelemetry.initSession('s1');
      localTelemetry.markIdleAuthoritative('s1');
      localTelemetry.ingestEvents('s1', [{ ts: Date.now(), type: EventType.Prompt }]); // real turn
      vi.advanceTimersByTime(1_100); // watchdog reclaims -> non-authoritative idle
      expect(localTelemetry.getActivityCache()['s1']).toBe('idle');
      localTelemetry.processStatusUpdate('s1', usage(100, 50));
      vi.advanceTimersByTime(1_500);
      localTelemetry.processStatusUpdate('s1', usage(100, 120)); // real generation
      expect(localTelemetry.getActivityCache()['s1']).toBe('thinking');
      localTelemetry.dispose();
    });

    it('markIdleAuthoritative is a no-op while the session is thinking', () => {
      telemetry.initSession('s1');
      telemetry.ingestEvents('s1', [{ ts: Date.now(), type: EventType.Prompt }]);
      expect(telemetry.getActivityCache()['s1']).toBe('thinking');
      telemetry.markIdleAuthoritative('s1');
      expect(telemetry.getActivityCache()['s1']).toBe('thinking');
    });

    // Task #294 part 2: once idle_hint is pending, status.json churn is parked-TUI
    // statusline noise, not proof of work - the heartbeat must NOT keep refreshing
    // lastSignalAt, or it re-blinds the stale-thinking net and pins a stuck turn.
    // This holds EVEN WHEN output grows (background compaction/summarization ticks
    // total_output_tokens up while parked, #294's real housekeeping: 1273 -> 1400),
    // so a `previousUsage` is seeded and the mid-window write GROWS output - making
    // the `!idleHintPending` guard the only thing that keeps this idle (the #331
    // growth gate alone would not, since output grew).
    //
    // Red-green: drop the `&& !state.idleHintPending` guard on the markThinkingSignal
    // call and this goes red (the growing-output heartbeat re-arms the watchdog, so
    // the stuck turn never idles within the window).
    it('heartbeat does NOT keep a stuck turnActive warm once idle_hint is pending, even as output grows (part 2)', () => {
      const localLog: DecisionLog = { activityChanges: [], events: [], suspends: [], idleTimeouts: [] };
      const localTelemetry = makeTelemetry(localLog, new Set(), { staleThinkingTimeoutMs: 1_000 });
      const now = Date.now();
      localTelemetry.initSession('s1');
      localTelemetry.ingestEvents('s1', [{ ts: now, type: EventType.Prompt }]); // thinking
      localTelemetry.ingestEvents('s1', [{ ts: now, type: EventType.ToolStart, tool: 'Bash', toolId: 't1' }]);
      localTelemetry.processStatusUpdate('s1', usage(602813, 1273)); // seed previousUsage (real #294 endpoint)
      localTelemetry.ingestEvents('s1', [{ ts: now, type: EventType.IdleHint, detail: 'Claude is waiting for your input' }]);
      localTelemetry.ingestEvents('s1', [{ ts: now, type: EventType.ToolEnd, tool: 'Bash', toolId: 't1' }]);
      // Stuck: turnActive true, counters zero, idle_hint pending; lastSignalAt
      // frozen at the ToolEnd, the stale-thinking timer armed for 1000ms.
      expect(localTelemetry.getActivityCache()['s1']).toBe('thinking');

      vi.advanceTimersByTime(600); // a heartbeat lands BEFORE the stale window
      localTelemetry.processStatusUpdate('s1', usage(610402, 1400)); // output GREW (housekeeping)
      vi.advanceTimersByTime(600); // total 1200ms > the 1000ms stale window
      expect(localTelemetry.getActivityCache()['s1']).toBe('idle');
      localTelemetry.dispose();
    });

    // Task #331: a `--resume` resume-picker reload force-thinks on real output
    // growth, then finishes and parks with NO idle_hint (a CLI-internal turn fires
    // no turn hooks). The parked statusline keeps rewriting status.json with FROZEN
    // output. That churn is not proof of work, so it must NOT keep re-warming
    // lastSignalAt - otherwise the 180s stale-thinking net is starved and the card
    // pins ACTIVE forever. Gating keep-warm on output GROWTH lets the frozen churn
    // stop re-warming so the net self-heals to idle.
    //
    // Red-green: revert the keep-warm gate to `!state.idleHintPending` only (drop
    // the `&& outputGrew` condition) and this goes red - the frozen-output churn
    // re-arms the watchdog (no idle_hint here to gate it), so the stuck turn never
    // idles within the window.
    it('heartbeat does NOT keep a force-thinked turn warm when output freezes after a resume-picker park (#331)', () => {
      const localLog: DecisionLog = { activityChanges: [], events: [], suspends: [], idleTimeouts: [] };
      const localTelemetry = makeTelemetry(localLog, new Set(), { staleThinkingTimeoutMs: 1_000 });
      localTelemetry.initSession('s1'); // non-authoritative idle (resume)
      localTelemetry.processStatusUpdate('s1', usage(216810, 0)); // seed previousUsage (transcript-fallback baseline)
      vi.advanceTimersByTime(1_500); // idle for >1s
      localTelemetry.processStatusUpdate('s1', usage(216810, 1144)); // output grew: reload force-thinks
      expect(localTelemetry.getActivityCache()['s1']).toBe('thinking');
      // Reload finished, Claude parks: statusline churn with FROZEN output and NO
      // idle_hint (a CLI-internal resume turn fires none).
      vi.advanceTimersByTime(600); // a heartbeat lands BEFORE the stale window
      localTelemetry.processStatusUpdate('s1', usage(216810, 1144)); // frozen output: must not re-warm
      vi.advanceTimersByTime(600); // total 1200ms > the 1000ms stale window
      expect(localTelemetry.getActivityCache()['s1']).toBe('idle');
      localTelemetry.dispose();
    });

    // Task #331 companion: the growth gate must not over-fire. While the resume
    // reload is genuinely still generating (output keeps growing), the heartbeat
    // SHOULD keep re-warming lastSignalAt, so the turn stays thinking past the
    // original watchdog deadline. This pins that the fix preserves live generation.
    it('heartbeat DOES keep a force-thinked turn warm while output keeps growing (#331)', () => {
      const localLog: DecisionLog = { activityChanges: [], events: [], suspends: [], idleTimeouts: [] };
      const localTelemetry = makeTelemetry(localLog, new Set(), { staleThinkingTimeoutMs: 1_000 });
      localTelemetry.initSession('s1');
      localTelemetry.processStatusUpdate('s1', usage(216810, 0)); // seed previousUsage
      vi.advanceTimersByTime(1_500);
      localTelemetry.processStatusUpdate('s1', usage(216810, 1144)); // force-think
      expect(localTelemetry.getActivityCache()['s1']).toBe('thinking');
      vi.advanceTimersByTime(600); // before the original 1000ms deadline
      localTelemetry.processStatusUpdate('s1', usage(216810, 1600)); // output GREW: real generation
      vi.advanceTimersByTime(600); // past the ORIGINAL deadline (would fire without the re-warm)
      expect(localTelemetry.getActivityCache()['s1']).toBe('thinking');
      localTelemetry.dispose();
    });

    // The `outputGrew` gate requires `previousUsage !== undefined` before
    // comparing output totals at all. This is not just a null-safety nicety:
    // a plausible-looking regression (falling back to a `?? 0` baseline
    // instead of requiring a real previous write) would silently treat ANY
    // output-token count on the very FIRST status write as "growth",
    // re-warming a session before it has ever established a baseline. Pin
    // that the first-ever write for an already-thinking session does not
    // push the stale-thinking deadline out, no matter how large its output
    // token count is.
    //
    // Red-green: replace `previousUsage !== undefined` with
    // `(previousUsage?.contextWindow.totalOutputTokens ?? 0)` and this goes
    // red - the first write (baseline 0 -> 5000) reads as growth, re-arms the
    // 1000ms watchdog at t=600, and the session is still thinking at t=1100.
    it('does not warm on the very first status write, even with a large output-token count', () => {
      const localLog: DecisionLog = { activityChanges: [], events: [], suspends: [], idleTimeouts: [] };
      const localTelemetry = makeTelemetry(localLog, new Set(), { staleThinkingTimeoutMs: 1_000 });
      localTelemetry.initSession('s1');
      localTelemetry.ingestEvents('s1', [{ ts: Date.now(), type: EventType.Prompt }]); // thinking, arms the 1000ms stale-thinking watchdog
      vi.advanceTimersByTime(600);
      localTelemetry.processStatusUpdate('s1', usage(0, 5000)); // first-ever write: no previousUsage baseline yet
      vi.advanceTimersByTime(500); // total 1100ms since the Prompt event > the 1000ms stale window
      expect(localTelemetry.getActivityCache()['s1']).toBe('idle');
      localTelemetry.dispose();
    });

    // A `/resume` (or `/clear`) inside a terminal makes the status file report
    // another conversation, whose totals have nothing to do with the last
    // write's. Red-green: drop `conversationSwitched` from the baseline choice
    // and the switch reads as 50 -> 4000 output growth, so the heartbeat forces
    // a parked terminal "working" for the forced-turn grace.
    it('sets a new baseline, never a heartbeat, when the status reports another conversation', () => {
      const localLog: DecisionLog = { activityChanges: [], events: [], suspends: [], idleTimeouts: [] };
      const localTelemetry = makeTelemetry(localLog, new Set(), {}, new Set(), () => {});
      localTelemetry.initSession('s1');
      localTelemetry.processStatusUpdate('s1', { ...usage(100, 50), sessionId: 'conversation-a' });
      vi.advanceTimersByTime(1_500);
      localTelemetry.processStatusUpdate('s1', { ...usage(90_000, 4_000), sessionId: 'conversation-b' });
      expect(localTelemetry.getActivityCache()['s1']).toBe('idle');
      // The new conversation's own growth still counts once it is the baseline.
      vi.advanceTimersByTime(1_500);
      localTelemetry.processStatusUpdate('s1', { ...usage(90_000, 4_400), sessionId: 'conversation-b' });
      expect(localTelemetry.getActivityCache()['s1']).toBe('thinking');
      localTelemetry.dispose();
    });

    // A resumed terminal's spawn seeds usage with the model alone, and its
    // agent's first status reports the resumed conversation's whole output.
    // Red-green: drop `firstStatusWrite` from the baseline choice and that
    // first report reads as 0 -> 4000 growth over the seed.
    it("treats a session's first status write as the baseline even over a seeded usage", () => {
      telemetry.initSession('s1');
      telemetry.setSessionUsage('s1', { model: { id: 'claude-opus-4-8', displayName: 'Opus' } });
      vi.advanceTimersByTime(1_500);
      telemetry.processStatusUpdate('s1', usage(90_000, 4_000));
      expect(telemetry.getActivityCache()['s1']).toBe('idle');
    });
  });

  describe('checkIdleTimeouts sweep', () => {
    // setIdleTimeout(1) arms a 60s sweep; advancing past two sweeps (plus a 1s
    // margin) lets the second sweep see the session's idle age exceed the 60s
    // timeout.
    const PAST_TWO_SWEEPS_MS = 121_000;

    it('suspends a session idle past the timeout', () => {
      telemetry.initSession('s1'); // idle at t0
      telemetry.setIdleTimeout(1); // 1 minute; arms the 60s sweep interval
      vi.advanceTimersByTime(PAST_TWO_SWEEPS_MS); // second sweep: idle age > 60s
      expect(log.suspends).toContain('s1');
      expect(log.idleTimeouts).toContain('s1');
    });

    it('does not suspend a thinking session', () => {
      telemetry.initSession('s1');
      telemetry.ingestEvents('s1', [{ ts: Date.now(), type: EventType.Prompt }]); // thinking
      telemetry.setIdleTimeout(1);
      vi.advanceTimersByTime(PAST_TWO_SWEEPS_MS);
      expect(log.suspends).not.toContain('s1');
    });

    it('does not suspend a session that is no longer running', () => {
      telemetry.initSession('s1');
      notRunning.add('s1');
      telemetry.setIdleTimeout(1);
      vi.advanceTimersByTime(PAST_TWO_SWEEPS_MS);
      expect(log.suspends).not.toContain('s1');
    });

    // A Command Terminal: a suspend ends it and loses its conversation, so the
    // sweep must not time it out at all. Not just the suspend: an idle-timeout
    // report would reach the renderer and mark the live row suspended.
    it('never times out an exempt session, while a task session idle beside it still times out', () => {
      idleTimeoutExempt.add('terminal');
      telemetry.initSession('terminal');
      telemetry.initSession('task');
      telemetry.setIdleTimeout(1);
      vi.advanceTimersByTime(PAST_TWO_SWEEPS_MS);
      expect(log.suspends).not.toContain('terminal');
      expect(log.idleTimeouts).not.toContain('terminal');
      expect(log.suspends).toContain('task');
      expect(log.idleTimeouts).toContain('task');
    });

    it('never times out a session whose task is open, while one idle beside it still times out', () => {
      openTasks.add('open');
      telemetry.initSession('open');
      telemetry.initSession('closed');
      telemetry.setIdleTimeout(30);
      vi.advanceTimersByTime(12 * 60 * 60_000);
      expect(log.suspends).not.toContain('open');
      expect(log.idleTimeouts).not.toContain('open');
      expect(log.suspends).toContain('closed');
      expect(log.idleTimeouts).toContain('closed');
    });

    // Counted from when the agent went idle, a task open for two hours would be
    // paused within a minute of its window closing. The three closes land right
    // after a sweep, between two, and right before one.
    it.each([1, 30_000, 59_999])('a task that closes %d ms after a sweep waits the whole timeout from its close', (closesAfterSweepMs) => {
      openTasks.add('s1');
      telemetry.initSession('s1');
      telemetry.setIdleTimeout(30);
      vi.advanceTimersByTime(2 * 60 * 60_000 + closesAfterSweepMs);
      openTasks.delete('s1');
      // A real interval runs a little late, so thirty sweeps are more than thirty
      // minutes. Fake timers never drift, so the clock is nudged instead.
      vi.setSystemTime(Date.now() + 5);

      vi.advanceTimersByTime(30 * 60_000);
      expect(log.idleTimeouts).toEqual([]);

      // And is paused after it, within the sweep's own granularity.
      vi.advanceTimersByTime(3 * 60_000);
      expect(log.idleTimeouts).toContain('s1');
    });

    // The last sample of an open task is stale once the agent works for a while
    // after the window closed. The new idle then starts later than that sample,
    // and the wait counts from it. Red-green: replace the Math.max in
    // checkIdleTimeouts with `seenOpenAt + IDLE_SWEEP_MS` and the 29-minute
    // assertion fails, since the stale sample makes the fresh idle look an hour old.
    it('counts the wait from a newer idle, not from the stale sample of the task being open', () => {
      openTasks.add('s1');
      telemetry.initSession('s1');
      telemetry.setIdleTimeout(30);
      vi.advanceTimersByTime(2 * 60 * 60_000); // open and idle: a sweep stamps it open
      openTasks.delete('s1');

      // Works for an hour after the close. A sweep passes over a thinking session
      // and the stamp stays where the last open sweep left it.
      for (let minute = 0; minute < 60; minute++) {
        telemetry.ingestEvents('s1', [{ ts: Date.now(), type: EventType.Prompt }]);
        vi.advanceTimersByTime(60_000);
      }
      expect(telemetry.getActivityCache()['s1']).toBe('thinking');
      telemetry.ingestEvents('s1', [{ ts: Date.now(), type: EventType.Idle }]);
      expect(telemetry.getActivityCache()['s1']).toBe('idle');
      expect(log.idleTimeouts).toEqual([]);

      vi.advanceTimersByTime(29 * 60_000);
      expect(log.idleTimeouts).toEqual([]);

      vi.advanceTimersByTime(3 * 60_000);
      expect(log.idleTimeouts).toContain('s1');
    });

    it('leaves when the agent went idle as it is, so the card still shows its real wait', () => {
      telemetry.initSession('s1');
      const since = telemetry.getActivityReasonsCache()['s1'];
      openTasks.add('s1');
      telemetry.setIdleTimeout(1);
      vi.advanceTimersByTime(10 * 60_000);
      expect(log.activityChanges.filter((change) => change.sessionId === 's1').length).toBeLessThanOrEqual(1);
      expect(telemetry.getActivityReasonsCache()['s1']).toEqual(since);
    });

    it('setIdleTimeout(0) cancels the sweep so an enrolled idle session is never suspended', () => {
      telemetry.initSession('s1'); // idle at t0
      telemetry.setIdleTimeout(1); // arm the 60s sweep interval
      telemetry.setIdleTimeout(0); // disarm: clears the interval, does not re-arm
      vi.advanceTimersByTime(PAST_TWO_SWEEPS_MS);
      expect(log.suspends).not.toContain('s1');
      expect(log.idleTimeouts).not.toContain('s1');
    });
  });
});
