/**
 * Replay tests: drive captured production events.jsonl files through
 * the activity engine in fast-time and assert expected end-state.
 *
 * These pin behavior against real-world data. A regression in the
 * engine that changes how it handles a real event sequence will diff
 * the expected outcome here.
 *
 * Fixtures live at `tests/fixtures/replay/*.jsonl` (sanitized - see
 * `tests/fixtures/replay/_sanitize.mjs`). Expected outcomes are
 * embedded in this test file (one describe block per fixture).
 *
 * Engine timing for replay is set to no-op windows (0/0/0) so each
 * event commits instantly and final state reflects the predicate
 * exactly. Production timing windows are out-of-scope for replay
 * tests - they're tested separately in activity-engine.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ActivityEngine } from '../../src/main/activity-engine/engine';
import { EventType } from '../../src/shared/types';
import type { ActivityReason, ActivityState, SessionEvent } from '../../src/shared/types';
import { NO_ACTIVITY_HOLD_FLAG } from '../../src/shared/activity-engine/background-shell-hold';

const FIXTURES_DIR = path.join(__dirname, '..', 'fixtures', 'replay');
const SESSION_ID = 'replay-session';

interface ReplayResult {
  finalActivity: ActivityState;
  totalTransitions: number;
  /** Every committed activity value, in order (one entry per onActivityChange). */
  transitions: ActivityState[];
  /**
   * The reason carried by each `onActivityChange`, index-aligned with
   * `transitions`. Real activity transitions only.
   */
  pushedReasons: ActivityReason[];
  /**
   * Reasons reported by `onReasonChange` - the kind moved while the activity
   * did not. With `pushedReasons` this is everything a consumer receives.
   */
  reasonReports: ActivityReason[];
  /**
   * The reason the engine WOULD report, sampled after every event rather than
   * only at a committed transition. The gap between this and `pushedReasons` is
   * the staleness a card sees: a long turn derives many reasons and pushes none
   * of them.
   */
  reasonSamples: ActivityReason[];
  finalState: {
    pendingToolCount: number;
    subagentDepth: number;
    activeBackgroundShellIds: string[];
    anonymousBackgroundShellCount: number;
    /** Shells that opted out of holding the session active via
     *  `NO_ACTIVITY_HOLD_FLAG`. Tracked, but not summed by the predicate. */
    exemptBackgroundShellIds: string[];
    turnActive: boolean;
    permissionPending: boolean;
  };
  staleThinkingCompensations: number;
  /** PTY-tracker / heartbeat forced-thinking transitions (the safety net). */
  forceThinkingCompensations: number;
  /** Unattributable `background_shell_end` events made no-ops by the engine
   *  invariant (a spurious end that matched no tracked shell). */
  unmatchedBgShellEndCompensations: number;
  /** Times the named/anonymous bg-shell escape hatch (5-min cap) fired. Zero
   *  in replay (no timers advanced) UNLESS the stream itself forces it. */
  bgShellHatchCompensations: number;
  /** Empty-string `subagent_stop` events ignored as spurious inner-loop Stops
   *  (the fix for task #237's false idle). */
  ignoredInnerSubagentStopCompensations: number;
  /** Named `subagent_stop` events ignored because their `subagentId` was
   *  already stopped (the fix for task #759's re-prompted subagent). */
  duplicateSubagentStopCompensations: number;
  /** Trigger of the last committed thinking->idle transition, or null. */
  lastThinkingToIdleTrigger: string | null;
}

function loadFixture(name: string): SessionEvent[] {
  const filePath = path.join(FIXTURES_DIR, name);
  const raw = fs.readFileSync(filePath, 'utf-8');
  const lines = raw.split('\n').filter((l) => l.trim().length > 0);
  return lines.map((line) => JSON.parse(line) as SessionEvent);
}

function replay(events: SessionEvent[]): ReplayResult {
  const transitions: ActivityState[] = [];
  const pushedReasons: ActivityReason[] = [];
  const reasonReports: ActivityReason[] = [];
  const reasonSamples: ActivityReason[] = [];
  const engine = new ActivityEngine(
    {
      onActivityChange(_sessionId, activity, reason) {
        transitions.push(activity);
        pushedReasons.push(reason);
      },
      onReasonChange(_sessionId, _activity, reason) {
        reasonReports.push(reason);
      },
    },
    {
      bgShellEscapeHatchMs: 1000,        // sane finite values for tick processing
      staleThinkingTimeoutMs: 60_000,
      idleStabilityWindowMs: 0,          // skip window for deterministic replay
    },
  );
  engine.initSession(SESSION_ID);
  for (const event of events) {
    engine.processEvent(SESSION_ID, event);
    const sampled = engine.getActivityReason(SESSION_ID);
    if (sampled) reasonSamples.push(sampled);
  }
  const state = engine.getState(SESSION_ID)!;
  const snapshot = engine.getStatsSnapshot(SESSION_ID)!;
  const lastThinkingToIdle = [...snapshot.recentTransitions]
    .reverse()
    .find((record) => record.from === 'thinking' && record.to === 'idle');
  const result: ReplayResult = {
    finalActivity: state.activity,
    totalTransitions: transitions.length,
    transitions: transitions.slice(),
    pushedReasons: pushedReasons.slice(),
    reasonReports: reasonReports.slice(),
    reasonSamples: reasonSamples.slice(),
    finalState: {
      pendingToolCount: state.pendingToolCount,
      subagentDepth: state.subagentDepth,
      activeBackgroundShellIds: Array.from(state.activeBackgroundShellIds),
      anonymousBackgroundShellCount: state.anonymousBackgroundShellCount,
      exemptBackgroundShellIds: Array.from(state.exemptBackgroundShellIds),
      turnActive: state.turnActive,
      permissionPending: state.permissionPending,
    },
    staleThinkingCompensations: snapshot.compensationCounters.staleThinking,
    forceThinkingCompensations: snapshot.compensationCounters.forceThinking,
    unmatchedBgShellEndCompensations: snapshot.compensationCounters.unmatchedBgShellEnd,
    bgShellHatchCompensations: snapshot.compensationCounters.bgShellHatch,
    ignoredInnerSubagentStopCompensations:
      snapshot.compensationCounters.ignoredInnerSubagentStop,
    duplicateSubagentStopCompensations: snapshot.compensationCounters.duplicateSubagentStop,
    lastThinkingToIdleTrigger: lastThinkingToIdle?.trigger ?? null,
  };
  engine.dispose();
  return result;
}

describe('ActivityEngine replay tests', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  describe('session-001-bg-shell-orphans', () => {
    let result: ReplayResult;
    beforeEach(() => {
      const events = loadFixture('session-001-bg-shell-orphans.jsonl');
      result = replay(events);
    });

    it('processes the entire event stream without throwing', () => {
      expect(result.totalTransitions).toBeGreaterThan(0);
    });

    it('ends with 3 orphan bg shells tracked (started, never KillBashed)', () => {
      // session-001 has 3 background_shell_start events with command
      // strings as detail (e.g. "npm run test:unit"). With current
      // engine, these go into activeBackgroundShellIds with the command
      // as the id (because no shell_id directive yet - Subsystem C).
      // Total bg shells held = 3.
      const total =
        result.finalState.activeBackgroundShellIds.length
        + result.finalState.anonymousBackgroundShellCount;
      expect(total).toBe(3);
    });

    it('ends in thinking state because of orphan bg shells', () => {
      // 3 bg shells held -> predicate stays thinking. The escape
      // hatch would force-clear in production after 5 min.
      expect(result.finalActivity).toBe('thinking');
    });

    it('subagent depth balanced (4 starts + 4 stops = 0 net)', () => {
      expect(result.finalState.subagentDepth).toBe(0);
    });

    it('orphan tool_starts cleared by Idle clamp (production hook loss self-heals)', () => {
      // Real production sessions have unbalanced tool_start/tool_end
      // counts because of hook-loss edge cases. The engine self-heals:
      // every Idle event (Claude's Stop hook) clamps pendingToolCount
      // back to 0. Without the clamp, dropped PostToolUse hooks would
      // hold the predicate in 'thinking' indefinitely via the tool
      // reason. The bg-shell counts are independent and still gate
      // the predicate correctly.
      expect(result.finalState.pendingToolCount).toBe(0);
    });
  });

  describe('session-009-phantom-bg-shell-no-end', () => {
    // Real capture of the production bug (session 4632519c, task #175). The
    // agent ran `npm install` (anonymous) which was promoted to the named bg
    // shell `beg7osflu` as worktree setup, finished its turn (idle), and waited
    // for input - but no background_shell_end ever fired for it. The engine is
    // left holding one orphan: the exact precondition the timing-driven grace
    // reclaims (that recovery is exercised in activity-engine.test.ts).
    let result: ReplayResult;
    beforeEach(() => {
      const events = loadFixture('session-009-phantom-bg-shell-no-end.jsonl');
      result = replay(events);
    });

    it('ends with exactly 1 orphaned bg shell tracked (start with no end)', () => {
      const total =
        result.finalState.activeBackgroundShellIds.length
        + result.finalState.anonymousBackgroundShellCount;
      expect(total).toBe(1);
    });

    it('ends thinking, held only by the orphan after the turn is over', () => {
      expect(result.finalActivity).toBe('thinking');
      expect(result.finalState.turnActive).toBe(false);
      expect(result.finalState.pendingToolCount).toBe(0);
      expect(result.finalState.subagentDepth).toBe(0);
    });
  });

  describe('session-012-auto-bg-named-shell-live', () => {
    // Real capture of bug A (task #212). A foreground
    // `npx playwright test --project=electron` auto-backgrounds to the NAMED
    // shell `bx6k8r2cr`; the agent keeps working across several more turns
    // but never fires a background_shell_end for it. The named shell must
    // remain tracked the whole time (not spuriously dropped by an unrelated
    // idle or end), so the predicate keeps the task active while the shell
    // lives. The timing-driven hold split is covered in activity-engine.test.ts.
    let result: ReplayResult;
    beforeEach(() => {
      const events = loadFixture('session-012-auto-bg-named-shell-live.jsonl');
      result = replay(events);
    });

    it('keeps the named shell tracked through end of capture (never ended)', () => {
      expect(result.finalState.activeBackgroundShellIds).toContain('bx6k8r2cr');
      const total =
        result.finalState.activeBackgroundShellIds.length
        + result.finalState.anonymousBackgroundShellCount;
      expect(total).toBe(1);
    });

    it('ends thinking, held only by the live named shell after the last turn', () => {
      expect(result.finalActivity).toBe('thinking');
      expect(result.finalState.turnActive).toBe(false);
      expect(result.finalState.pendingToolCount).toBe(0);
      expect(result.finalState.subagentDepth).toBe(0);
    });

    it('never reclaimed the shell via a watchdog hatch during replay', () => {
      // Replay advances no timers, so a bg-shell-hatch trigger would only
      // appear if the engine spuriously dropped the shell. It must not.
      expect(result.lastThinkingToIdleTrigger).not.toBe('timer:bg-shell-hatch');
    });
  });

  describe('session-015-orphaned-named-bg-shell-no-pid', () => {
    // Real capture of task #225. A foreground `npm run build` auto-backgrounds
    // to the NAMED shell `benxug1zq` while a concurrent `npx vitest run` churns
    // the process tree, so Tier A PID capture stays ambiguous and is abandoned.
    // The agent never collects the build output, so its `background_shell_end`
    // hook never fires - contrast `bhflp7qsn` (a later bg shell) which DID get
    // its end. The pure event stream therefore leaves the engine holding the
    // orphan with no end. The engine is CORRECT to hold a named shell it has no
    // end for; detecting the DEAD OS process and draining it is the
    // BgShellWatcher's job (the watcher path that reclaims a PID-less,
    // output-quiescent named shell in deficit is covered in
    // bg-shell-watcher.test.ts - the replay harness drives only the engine, not
    // the watcher, so this fixture characterizes the engine's faithful hold of
    // the false-active condition, it is NOT the fix's red-green).
    let result: ReplayResult;
    beforeEach(() => {
      const events = loadFixture('session-015-orphaned-named-bg-shell-no-pid.jsonl');
      result = replay(events);
    });

    it('ends thinking, held solely by the orphaned named bg shell', () => {
      expect(result.finalActivity).toBe('thinking');
      expect(result.finalState.turnActive).toBe(false);
      expect(result.finalState.pendingToolCount).toBe(0);
      expect(result.finalState.subagentDepth).toBe(0);
      expect(result.finalState.permissionPending).toBe(false);
      // Held by named shells only (no anonymous count involved).
      expect(result.finalState.anonymousBackgroundShellCount).toBe(0);
    });

    it('keeps `benxug1zq` tracked (no end event) but drained `bhflp7qsn` (had its end)', () => {
      expect(result.finalState.activeBackgroundShellIds).toContain('benxug1zq');
      expect(result.finalState.activeBackgroundShellIds).not.toContain('bhflp7qsn');
    });

    it('the trailing idle_hint does NOT settle idle (and no bg-shell-hatch fires) while a bg shell holds the turn', () => {
      // The stream ends with a "Claude is waiting for your input" idle_hint, but
      // the orphan bg shell still holds the predicate, so the hint cannot flip
      // it to idle. This is exactly the user-visible false-active symptom.
      expect(result.finalActivity).toBe('thinking');
      expect(result.lastThinkingToIdleTrigger).not.toBe('timer:bg-shell-hatch');
    });
  });

  describe('session-002-many-bg-shells', () => {
    let result: ReplayResult;
    beforeEach(() => {
      const events = loadFixture('session-002-many-bg-shells.jsonl');
      result = replay(events);
    });

    it('processes the entire event stream without throwing', () => {
      expect(result.totalTransitions).toBeGreaterThan(0);
    });

    it('ends with non-zero bg shell count (orphans)', () => {
      const total =
        result.finalState.activeBackgroundShellIds.length
        + result.finalState.anonymousBackgroundShellCount;
      expect(total).toBeGreaterThan(0);
    });
  });

  describe('session-003-no-bg-shells', () => {
    let result: ReplayResult;
    beforeEach(() => {
      // Despite the filename mentioning killbash, this session captured
      // a long agent run with NO background shells. Useful for testing
      // the engine's handling of high-volume tool/subagent events.
      const events = loadFixture('session-003-with-killbash.jsonl');
      result = replay(events);
    });

    it('no bg shells present', () => {
      const total =
        result.finalState.activeBackgroundShellIds.length
        + result.finalState.anonymousBackgroundShellCount;
      expect(total).toBe(0);
    });

    it('subagent depth was overshot (more stops than starts: 4+9=net -5)', () => {
      // Real production sessions have unbalanced subagent events too.
      // Math.max(0, ...) clamps to 0 - never goes negative.
      expect(result.finalState.subagentDepth).toBe(0);
    });

    it('processes 900 events without throwing', () => {
      expect(result.totalTransitions).toBeGreaterThan(0);
    });
  });

  describe('session-004-large-22-bg-shells (stress test)', () => {
    let result: ReplayResult;
    beforeEach(() => {
      const events = loadFixture('session-004-large-22-bg-shells.jsonl');
      result = replay(events);
    });

    it('handles 22+ bg shells without counter corruption', () => {
      const total =
        result.finalState.activeBackgroundShellIds.length
        + result.finalState.anonymousBackgroundShellCount;
      expect(total).toBeGreaterThanOrEqual(0);
      expect(total).toBeLessThanOrEqual(22);
      expect(result.finalState.subagentDepth).toBeGreaterThanOrEqual(0);
      expect(result.finalState.pendingToolCount).toBeGreaterThanOrEqual(0);
    });

    it('processes all events without throwing', () => {
      expect(result.totalTransitions).toBeGreaterThan(0);
    });
  });

  describe('session-005-waiting-for-input-idle-hint', () => {
    // Derived from the trace of task #156's session
    // 2d75b9e3-4ebb-420c-9d63-7ec48ba46c4b (sanitized). The whole turn was
    // delegated to a subagent; when the subagent stopped, turnActive was still
    // true and the only signal that arrived was a "Claude is waiting for your
    // input" notification (classified at the source into idle_hint). With no
    // pending tools/subagents/bg-shells, the pre-fix engine had nothing to drive
    // idle except the 180s stale-thinking watchdog. The idle_hint now settles it.
    let result: ReplayResult;
    beforeEach(() => {
      const events = loadFixture('session-005-waiting-for-input-idle-hint.jsonl');
      result = replay(events);
    });

    it('reaches idle (not stuck thinking) after the waiting-for-input hint', () => {
      expect(result.finalActivity).toBe('idle');
      expect(result.finalState.turnActive).toBe(false);
    });

    it('settles via the idle_hint, NOT the 180s stale-thinking watchdog', () => {
      expect(result.lastThinkingToIdleTrigger).not.toBeNull();
      expect(result.lastThinkingToIdleTrigger).toMatch(/^event:idle_hint/);
      expect(result.lastThinkingToIdleTrigger).not.toBe('timer:stale-thinking');
    });

    it('never fires the stale-thinking compensation', () => {
      expect(result.staleThinkingCompensations).toBe(0);
    });

    it('all holders are clear at the end (no orphaned counters)', () => {
      expect(result.finalState.pendingToolCount).toBe(0);
      expect(result.finalState.subagentDepth).toBe(0);
      expect(
        result.finalState.activeBackgroundShellIds.length
        + result.finalState.anonymousBackgroundShellCount,
      ).toBe(0);
      expect(result.finalState.permissionPending).toBe(false);
    });
  });

  describe('session-006-ask-user-question-resume', () => {
    // Real capture from task #(fix-pr-linking) session
    // 037d97e9-ae42-49e7-ae69-b22b5016b848 (sanitized). The agent called
    // AskUserQuestion, which fired idle:permission (turnActive cleared). When
    // the user answered, the only signal was the AskUserQuestion tool_end at
    // depth 0 - a non-turn-initiating event that clears permissionPending but does
    // not re-arm turnActive. Pre-fix, the predicate dropped to idle and the card
    // sat idle (~65s observed) until the PTY force-thinking net caught up. The
    // resumed turn must show as thinking the instant the pause resolves.
    let result: ReplayResult;
    beforeEach(() => {
      const events = loadFixture('session-006-ask-user-question-resume.jsonl');
      result = replay(events);
    });

    it('resumes to thinking immediately when the permission pause resolves (NOT idle)', () => {
      expect(result.finalActivity).toBe('thinking');
      expect(result.finalState.turnActive).toBe(true);
      expect(result.finalState.permissionPending).toBe(false);
    });

    it('never dips to idle between the permission pause and the resumed turn', () => {
      // Once the turn goes active, the pause resolves permission -> thinking
      // directly. A pre-fix run records a permission -> idle dip here. The
      // leading entry is the pre-turn initial idle from initSession (expected).
      const firstActive = result.transitions.findIndex((activity) => activity !== 'idle');
      expect(firstActive).toBeGreaterThanOrEqual(0);
      expect(result.transitions.slice(firstActive)).not.toContain('idle');
      expect(result.transitions[result.transitions.length - 1]).toBe('thinking');
    });

    it('recovers via the tool_end hook, NOT the PTY force-thinking net', () => {
      // The whole point of the fix: the hook event restores the turn, so the
      // safety net never has to fire for the resume.
      expect(result.forceThinkingCompensations).toBe(0);
      expect(result.staleThinkingCompensations).toBe(0);
    });

    it('leaves no orphaned holders (clean counters at the resume)', () => {
      expect(result.finalState.pendingToolCount).toBe(0);
      expect(result.finalState.subagentDepth).toBe(0);
      expect(
        result.finalState.activeBackgroundShellIds.length
        + result.finalState.anonymousBackgroundShellCount,
      ).toBe(0);
    });
  });

  describe('session-007-exit-plan-mode-resume', () => {
    // Real capture from task #(fix-board) session
    // 83f6b918-0942-466f-b116-5c5bf51940d9 (sanitized). This session paused
    // TWICE: first an AskUserQuestion, then an ExitPlanMode plan-approval. Both
    // resolved via a depth-0 tool_end with no fresh prompt/tool_start hook;
    // pre-fix the ExitPlanMode resume sat idle ~83s until the PTY net fired.
    // Proves the fix is generic across permission-class pauses, not just
    // AskUserQuestion.
    let result: ReplayResult;
    beforeEach(() => {
      const events = loadFixture('session-007-exit-plan-mode-resume.jsonl');
      result = replay(events);
    });

    it('resumes to thinking after the ExitPlanMode plan-approval resolves', () => {
      expect(result.finalActivity).toBe('thinking');
      expect(result.finalState.turnActive).toBe(true);
      expect(result.finalState.permissionPending).toBe(false);
    });

    it('never dips to idle across EITHER permission pause (both cycles recover)', () => {
      // A pre-fix run records a permission -> idle dip twice (once per resolved
      // pause). The leading entry is the pre-turn initial idle (expected).
      const firstActive = result.transitions.findIndex((activity) => activity !== 'idle');
      expect(firstActive).toBeGreaterThanOrEqual(0);
      expect(result.transitions.slice(firstActive)).not.toContain('idle');
    });

    it('recovers via hooks, NOT the PTY force-thinking net (no compensation)', () => {
      expect(result.forceThinkingCompensations).toBe(0);
      expect(result.staleThinkingCompensations).toBe(0);
    });

    it('leaves no orphaned holders at the end', () => {
      expect(result.finalState.pendingToolCount).toBe(0);
      expect(result.finalState.subagentDepth).toBe(0);
      expect(
        result.finalState.activeBackgroundShellIds.length
        + result.finalState.anonymousBackgroundShellCount,
      ).toBe(0);
    });
  });

  describe('session-010-subagent-permission-resume', () => {
    // Real capture from task #194 session 4ee951bb (sanitized). A PowerShell
    // tool INSIDE a Plan subagent raised a permission prompt (idle:permission
    // at subagentDepth 1). The user approved it: the tool ran to completion
    // and its tool_end arrived carrying the same toolId - but at depth 1,
    // where the depth-0 clearing gate ignored it. The PTY net deliberately
    // exempts 'permission' (a live prompt repaints the TUI), so the card sat
    // in the needs-attention state for the remaining 77s of the subagent's
    // life. The awaited tool's own completion must clear the flag regardless
    // of depth.
    const FIXTURE = 'session-010-subagent-permission-resume.jsonl';
    const APPROVED_TOOL_ID = 'toolu_0159sz6ngCMPXwqAqi3CUUiV';

    function sliceThroughApprovedToolEnd(events: SessionEvent[]): SessionEvent[] {
      const approvedToolEndIndex = events.findIndex(
        (candidate) => candidate.type === EventType.ToolEnd && candidate.toolId === APPROVED_TOOL_ID,
      );
      expect(approvedToolEndIndex).toBeGreaterThan(0);
      return events.slice(0, approvedToolEndIndex + 1);
    }

    it('clears permission the moment the approved subagent tool completes', () => {
      // Red without the awaited-toolId clear: the depth-0 gate ignores the
      // approving tool_end and this slice replays to a stuck 'permission'.
      const events = loadFixture(FIXTURE);
      const result = replay(sliceThroughApprovedToolEnd(events));
      expect(result.finalActivity).toBe('thinking');
      expect(result.finalState.permissionPending).toBe(false);
      expect(result.finalState.turnActive).toBe(true);
      // The Plan subagent and its spawning Agent tool are still in flight.
      expect(result.finalState.subagentDepth).toBe(1);
      expect(result.finalState.pendingToolCount).toBe(1);
    });

    it('transitions idle -> thinking -> permission -> thinking with no idle dip', () => {
      const events = loadFixture(FIXTURE);
      const result = replay(sliceThroughApprovedToolEnd(events));
      // Leading idle is the initSession baseline. A pre-fix run ends on
      // 'permission' with no recovery entry.
      expect(result.transitions).toEqual(['idle', 'thinking', 'permission', 'thinking']);
    });

    it('full replay ends thinking with clean counters and no safety-net compensations', () => {
      const result = replay(loadFixture(FIXTURE));
      expect(result.finalActivity).toBe('thinking');
      expect(result.finalState.permissionPending).toBe(false);
      expect(result.finalState.pendingToolCount).toBe(0);
      expect(result.finalState.subagentDepth).toBe(0);
      expect(
        result.finalState.activeBackgroundShellIds.length
        + result.finalState.anonymousBackgroundShellCount,
      ).toBe(0);
      // Recovery came from the hook event, not the PTY net or watchdogs.
      expect(result.forceThinkingCompensations).toBe(0);
      expect(result.staleThinkingCompensations).toBe(0);
    });
  });

  describe('session-011-exit-plan-mode-rejected (task #640 red witness)', () => {
    // Real capture: `tool_start ExitPlanMode` -> `idle:permission` -> 38.9
    // SECONDS of zero events -> `prompt`. The rejection produced no PostToolUse
    // (the plan approval never ran) and no Stop (the turn aborted, so the model
    // was never re-invoked) - the only thing that ever cleared the flag in the
    // real session was the user typing something new. Sliced BEFORE that
    // `prompt` event, this fixture is the engine-level proof that a denied
    // permission prompt has no hook-driven or timer-driven recovery of its
    // own: `activity-engine.test.ts`'s "no blind timeout regression" test
    // proves this for a synthetic stream; this proves it against the real
    // capture that motivated the fix. Previously exercised only by
    // `plan-exit-approval-gate.test.ts` (which asserts the raw event shape,
    // not engine state) - no activity-engine test replayed it until now.
    const FIXTURE = 'session-011-exit-plan-mode-rejected.jsonl';

    function sliceThroughDeniedIdle(events: SessionEvent[]): SessionEvent[] {
      const deniedIdleIndex = events.findIndex(
        (candidate) => candidate.type === EventType.Idle && candidate.detail === 'permission',
      );
      expect(deniedIdleIndex).toBeGreaterThan(0);
      return events.slice(0, deniedIdleIndex + 1);
    }

    it('stays permission indefinitely with no recovery event (the bug, pinned)', () => {
      const events = loadFixture(FIXTURE);
      const result = replay(sliceThroughDeniedIdle(events));
      expect(result.finalActivity).toBe('permission');
      expect(result.finalState.permissionPending).toBe(true);
      // No watchdog compensation fired to rescue it - permission has none.
      expect(result.forceThinkingCompensations).toBe(0);
      expect(result.staleThinkingCompensations).toBe(0);
    });

    it('the full capture (including the self-healing prompt) does recover, confirming the slice above is the denial itself, not a fixture defect', () => {
      const result = replay(loadFixture(FIXTURE));
      expect(result.finalActivity).toBe('thinking');
      expect(result.finalState.permissionPending).toBe(false);
    });
  });

  // ───────────────────────────────────────────────────────────────────
  // The coupled tool-blind-remap bug (foreground Agent completion was
  // mis-mapped to background_shell_end). The two input-layer bugs
  // (over-decrement via the Agent mis-remap, over-increment via the failed
  // shell-id promotion) PARTIALLY CANCEL, so replaying the raw capture
  // looks fine. These three fixtures encode the bridge's output under the
  // full fix and under each deliberately-partial fix, so the harm and the
  // coupling are pinned at the engine level.
  // ───────────────────────────────────────────────────────────────────
  describe('session-008: coupled bg-shell / Agent-remap fix (GREEN, both fixes)', () => {
    const FIXTURE = 'session-008-coupled-bg-shell-corrected.jsonl';

    it('tracks the single backgrounded Bash with count 1 (named, not double-counted)', () => {
      // Replay up to (not including) the KillBash that ends the shell.
      const events = loadFixture(FIXTURE);
      const beforeKill = events.slice(0, -1);
      const result = replay(beforeKill);
      // The Pre+Post pair promoted the anonymous slot to a named slot:
      // exactly one shell, tracked by id, no anonymous double-count.
      expect(result.finalState.activeBackgroundShellIds).toEqual(['bash_1']);
      expect(result.finalState.anonymousBackgroundShellCount).toBe(0);
      // The Agent completion was a plain tool_end, so nothing decremented
      // the bg-shell count: no spurious end.
      expect(result.unmatchedBgShellEndCompensations).toBe(0);
    });

    it('stays thinking after the main Stop while the real shell runs', () => {
      const events = loadFixture(FIXTURE);
      const beforeKill = events.slice(0, -1);
      const result = replay(beforeKill);
      // turnActive cleared by the Idle, but the named shell holds thinking.
      expect(result.finalActivity).toBe('thinking');
      expect(result.finalState.turnActive).toBe(false);
    });

    it('idles only once the real shell actually exits, via the bg-shell-end trigger', () => {
      const result = replay(loadFixture(FIXTURE));
      expect(result.finalActivity).toBe('idle');
      expect(result.finalState.activeBackgroundShellIds).toEqual([]);
      expect(result.finalState.anonymousBackgroundShellCount).toBe(0);
      expect(result.unmatchedBgShellEndCompensations).toBe(0);
      expect(result.lastThinkingToIdleTrigger).toMatch(/^event:background_shell_end/);
    });
  });

  describe('session-008: RED, fix-1-only (status remaps removed, shell-id field still wrong)', () => {
    // With the field name still wrong, the PostToolUse promotion re-emit is
    // detail-less, so the single real shell is double-counted as anonymous.
    // Removing the Agent mis-remap ALONE leaves this over-count, which keeps
    // the session thinking for the WRONG reason (phantom shells). This is why
    // fix #2 must land with fix #1.
    it('over-counts the bg shell (anon=2) when the shell-id field is not fixed', () => {
      const result = replay(loadFixture('session-008-coupled-bg-shell-red-fix1-only.jsonl'));
      expect(result.finalState.anonymousBackgroundShellCount).toBe(2);
      expect(result.finalState.activeBackgroundShellIds).toEqual([]);
      expect(result.finalActivity).toBe('thinking');
    });
  });

  describe('session-008: RED, fix-2-only (promotion works, Agent mis-remap still present)', () => {
    // With promotion fixed, the real shell is tracked by id (bash_1). The
    // Agent completion still leaks as a spurious, detail-less
    // background_shell_end. WITHOUT the engine invariant (#6) the old
    // last-resort drain would have removed bash_1 -> bgShell 0 -> premature
    // idle / false "task done" while playwright still ran. WITH #6 the
    // unattributable end is a no-op that bumps a counter, so the real shell
    // survives. This fixture is the red-green for both fix #1 and the
    // engine invariant.
    it('makes the spurious Agent end a no-op (counter bumps) and keeps the real shell', () => {
      const result = replay(loadFixture('session-008-coupled-bg-shell-red-fix2-only.jsonl'));
      expect(result.unmatchedBgShellEndCompensations).toBe(1);
      expect(result.finalState.activeBackgroundShellIds).toEqual(['bash_1']);
      expect(result.finalState.anonymousBackgroundShellCount).toBe(0);
      // The real shell survives -> still thinking, NOT a premature idle.
      expect(result.finalActivity).toBe('thinking');
    });
  });

  // ───────────────────────────────────────────────────────────────────
  // Incident A (session f03f5e43): a NAMED bg shell whose OS PID was never
  // captured exits, but its end hook is lost. The watcher's named-shell
  // no-drain branch correctly refuses a count-based drain, so the shell is
  // held until the 5-min cap -> the task shows falsely ACTIVE.
  //
  // The original fix (a second UserPromptSubmit hook entry draining a
  // <task-notification>'s task id) turned out to be dead on arrival in
  // production (task #386): a background shell's terminal notification is
  // delivered as a queued_command attachment, which never fires
  // UserPromptSubmit - only subagent/Task completions (a genuine user turn)
  // do, and draining THOSE spuriously was the real, confirmed defect. The
  // corrected fixture below still pins the intended engine contract - given
  // a background_shell_end that correctly names the shell's own id, the
  // engine drains it and settles idle - it is just no longer produced by a
  // hook. It is produced by the bg-shell watcher's transcript drain (see
  // background-shell-transcript.ts and the bg-shell-watcher.test.ts /
  // session-telemetry-wiring.test.ts coverage of that path). The RAW
  // (missed-end) fixture below is, if anything, MORE faithful to production
  // now: no <task-notification> hook ever emits for a bg shell.
  // ───────────────────────────────────────────────────────────────────
  describe('session-013-task-notification-missed-end (RAW, the bug)', () => {
    let result: ReplayResult;
    beforeEach(() => {
      result = replay(loadFixture('session-013-task-notification-missed-end.jsonl'));
    });

    it('leaves both backgrounded shells orphaned (no end hook ever fired)', () => {
      // npm-run-build promoted to `bfp9mv8jh`, the E2E run is named `b9wh3dhov`;
      // neither fires a background_shell_end in the raw capture.
      expect(result.finalState.activeBackgroundShellIds).toContain('b9wh3dhov');
      expect(result.finalState.activeBackgroundShellIds).toContain('bfp9mv8jh');
      expect(result.finalState.anonymousBackgroundShellCount).toBe(0);
    });

    it('ends thinking, held only by the orphans after the turn is over (false ACTIVE)', () => {
      // This is exactly the precondition that the production engine reclaims
      // only at the 5-min cap. Replay advances no timers, so the orphan is
      // simply held here; the timing-driven cap is covered in
      // activity-engine.test.ts.
      expect(result.finalActivity).toBe('thinking');
      expect(result.finalState.turnActive).toBe(false);
      expect(result.finalState.pendingToolCount).toBe(0);
      expect(result.finalState.subagentDepth).toBe(0);
    });
  });

  describe('session-013-task-notification-missed-end-corrected (the fix drains it)', () => {
    let result: ReplayResult;
    beforeEach(() => {
      result = replay(loadFixture('session-013-task-notification-missed-end-corrected.jsonl'));
    });

    it('drains both shells and reaches clean idle (no orphans, no hatch)', () => {
      // The corrected stream carries the two background_shell_end events that
      // (in production) now come from the bg-shell watcher's transcript
      // drain, keyed by each shell's own id - not a hook. This fixture
      // exercises only the ENGINE'S side of that contract (an id-matching
      // background_shell_end drains the named shell). Both named shells
      // drain; the session settles to idle with no holders.
      expect(result.finalActivity).toBe('idle');
      expect(result.finalState.activeBackgroundShellIds).toEqual([]);
      expect(result.finalState.anonymousBackgroundShellCount).toBe(0);
      expect(result.bgShellHatchCompensations).toBe(0);
      expect(result.unmatchedBgShellEndCompensations).toBe(0);
    });

    it('settles via the background_shell_end, not a watchdog cap', () => {
      expect(result.lastThinkingToIdleTrigger).toMatch(/^event:background_shell_end/);
    });
  });

  describe('session-014-named-shell-output-liveness (Incident B, engine-level invariant)', () => {
    // Session e3b001cc: four backgrounded test shells, the last being the
    // electron E2E run `bikrml4pf`. The engine-replay tier cannot exercise the
    // process-tree watcher (where the output-file liveness fix lives), so this
    // fixture pins the session-012-style invariant: the named shell stays
    // tracked through the end of capture and is never spuriously dropped, so
    // the predicate keeps the task active while the shell lives.
    let result: ReplayResult;
    beforeEach(() => {
      result = replay(loadFixture('session-014-named-shell-output-liveness.jsonl'));
    });

    it('keeps the electron E2E shell tracked through end of capture', () => {
      expect(result.finalState.activeBackgroundShellIds).toContain('bikrml4pf');
    });

    it('ends thinking, held by the live named shells, never reclaimed by a hatch', () => {
      expect(result.finalActivity).toBe('thinking');
      expect(result.finalState.turnActive).toBe(false);
      expect(result.bgShellHatchCompensations).toBe(0);
      expect(result.lastThinkingToIdleTrigger).not.toBe('timer:bg-shell-hatch');
    });
  });

  // ───────────────────────────────────────────────────────────────────
  // A parent session shows IDLE while a subagent is still running. Real
  // capture (session bab8e0a8, a doc-auditor sync-docs audit): one
  // `subagent_start doc-auditor`, then the subagent's own inner Stop arrives
  // as `idle` while it is still live, then a spurious empty-detail
  // `subagent_stop` drops the counter to 0 ~50s before the real, named
  // terminal `subagent_stop doc-auditor`. Pre-fix, the `idle` cleared the
  // PARENT's turnActive AND the empty stop zeroed subagentDepth, so the board
  // went idle for the whole tail of the subagent's run. The fix gates the
  // Idle turn-end on subagentDepth === 0, so a subagent's inner Stop can no
  // longer end the parent turn; even though the empty stop still drains the
  // raw counter, turnActive (held by the gate) keeps the predicate thinking.
  // No watchdog is involved - the engine inputs are simply held correct.
  // ───────────────────────────────────────────────────────────────────
  describe('session-017-false-idle-during-live-subagent', () => {
    const FIXTURE = 'session-017-false-idle-during-live-subagent.jsonl';

    it('stays thinking through the subagent run (no false idle from its inner Stop)', () => {
      const result = replay(loadFixture(FIXTURE));
      // The parent turn is still active (about to consume the subagent
      // result), so the board must stay thinking. Pre-fix this was 'idle'.
      expect(result.finalActivity).toBe('thinking');
      expect(result.finalState.turnActive).toBe(true);
      // The empty/named stops drained the raw counter - harmless, because
      // turnActive (held by the gate) keeps the predicate thinking.
      expect(result.finalState.subagentDepth).toBe(0);
      // No thinking->idle transition ever committed: the subagent's inner Stop
      // did not end the parent turn (the leading 'idle' in `transitions` is the
      // engine's initial state before the first prompt, not a false idle).
      // Pre-fix this was a non-null `event:subagent_stop` trigger.
      expect(result.lastThinkingToIdleTrigger).toBeNull();
      // The inputs are correct, not force-recovered by a watchdog.
      expect(result.staleThinkingCompensations).toBe(0);
      expect(result.forceThinkingCompensations).toBe(0);
    });

    it('settles to idle once the PARENT fires its own Stop at depth 0', () => {
      // Append the parent's real Stop (an Idle arriving after the subagent has
      // fully returned, depth 0). It is NOT a subagent Stop, so it ends the
      // turn - guarding the inverse: the gate must not leave the turn stuck.
      const events = [
        ...loadFixture(FIXTURE),
        { ts: 1781459958000, type: EventType.Idle } as SessionEvent,
      ];
      const result = replay(events);
      expect(result.finalActivity).toBe('idle');
      expect(result.finalState.turnActive).toBe(false);
      expect(result.lastThinkingToIdleTrigger).toMatch(/^event:idle/);
    });
  });

  // ───────────────────────────────────────────────────────────────────
  // The harder ordering session-017 does NOT cover. Real capture (session
  // 87524f38, task #234's own plan-mode session running 3 parallel `Explore`
  // agents then a `Plan` agent). Each subagent emits TWO stops: a spurious
  // empty-detail ("") inner-loop Stop when its inner turn ends, then its
  // authoritative NAMED terminal Stop when the Task tool returns. The empty
  // inner stops arrive FIRST and drove `subagentDepth` to 0 while subagents
  // were still live. With depth prematurely 0:
  //   - a real `idle` (a subagent's inner Stop) cleared the parent turn ->
  //     the two `Explore` flickers, and
  //   - an `idle_hint` ("waiting for your input") ended the parent turn ->
  //     the ~69s `Plan` window.
  // session-017's c44ff281 depth-0 gate could not help because the count it
  // gates on was already corrupted. The fix ignores the empty-string inner
  // stops so `subagentDepth` stays accurate and those gates do their job. A
  // detail-LESS stop (session-008) still decrements; only `detail === ""` is
  // ignored. Pinned here; red with the empty-stop skip removed.
  // ───────────────────────────────────────────────────────────────────
  describe('session-018-parallel-subagent-false-idle', () => {
    const FIXTURE = 'session-018-parallel-subagent-false-idle.jsonl';

    it('stays thinking through the whole parallel+nested subagent run (no false idle)', () => {
      const result = replay(loadFixture(FIXTURE));
      // The parent turn is live the entire window (it resumes after each
      // subagent returns), so the board must stay thinking throughout.
      expect(result.finalActivity).toBe('thinking');
      expect(result.finalState.turnActive).toBe(true);
      // All named terminal stops landed: depth balances back to 0.
      expect(result.finalState.subagentDepth).toBe(0);
      // The crux: no thinking->idle ever committed. Pre-fix this was a real
      // `event:idle` (the Explore flickers) or `event:idle_hint` (the Plan
      // window), because the empty inner stops zeroed depth first.
      expect(result.lastThinkingToIdleTrigger).toBeNull();
      // Once the turn goes active it never dips back to idle (the leading
      // entry is the pre-turn initSession baseline idle, which is expected).
      const firstActive = result.transitions.findIndex((activity) => activity !== 'idle');
      expect(firstActive).toBeGreaterThanOrEqual(0);
      expect(result.transitions.slice(firstActive)).not.toContain('idle');
      // The empty-detail inner stops were recognized and discarded, not just
      // absent (4 in this stream: 3 Explore + 1 Plan).
      expect(result.ignoredInnerSubagentStopCompensations).toBe(4);
      // Held by correct inputs, not force-recovered by a watchdog.
      expect(result.staleThinkingCompensations).toBe(0);
      expect(result.forceThinkingCompensations).toBe(0);
    });

    it('still settles to idle once the PARENT fires its own Stop at depth 0 (inverse preserved)', () => {
      // Append the parent's real terminal Stop after every subagent has
      // returned (depth 0). It is NOT a subagent inner stop, so it ends the
      // turn: the fix must not leave the turn stuck thinking.
      const events = [
        ...loadFixture(FIXTURE),
        { ts: 1781496300000, type: EventType.Idle } as SessionEvent,
      ];
      const result = replay(events);
      expect(result.finalActivity).toBe('idle');
      expect(result.finalState.turnActive).toBe(false);
      expect(result.lastThinkingToIdleTrigger).toMatch(/^event:idle/);
    });

    it('classifies a trailing AskUserQuestion as permission, unchanged by the fix', () => {
      // The real capture's next state was a (correct) permission prompt. The
      // fix touches neither the permission flag nor derivePredicate, so an
      // idle:permission after the run still classifies as permission.
      const events = [
        ...loadFixture(FIXTURE),
        { ts: 1781496300000, type: EventType.Idle, detail: 'permission' } as SessionEvent,
      ];
      const result = replay(events);
      expect(result.finalActivity).toBe('permission');
      expect(result.finalState.permissionPending).toBe(true);
    });
  });

  describe('session-019-service-error-stuck-subagent', () => {
    // Condensed from the real task #277 stream (session 27582968): a
    // `test-builder` subagent's NAMED terminal stop is lost (only ignored empty
    // inner stops arrive), so subagentDepth is stuck at 1 across a later turn;
    // two Task-tool calls abort before spawning a subagent; the parent Stop
    // (gated by depth > 0) and a top-level idle_hint are both swallowed. The
    // turn was aborted by a service error, so Claude fires StopFailure, which
    // the adapter maps to `turn_failed` - the structured root-cause signal that
    // (with the fix) clears the stale counters and idles at once.
    const FIXTURE = 'session-019-service-error-stuck-subagent.jsonl';

    it('idles via the structured turn_failed signal, resetting the stuck subagentDepth', () => {
      const result = replay(loadFixture(FIXTURE));
      expect(result.finalActivity).toBe('idle');
      expect(result.finalState.subagentDepth).toBe(0);
      expect(result.finalState.pendingToolCount).toBe(0);
      expect(result.finalState.turnActive).toBe(false);
      // The last thinking->idle was driven by the service-error signal, with the
      // error type preserved for outage diagnosis (distinct from user-Esc).
      expect(result.lastThinkingToIdleTrigger).toBe('event:turn_failed:overloaded');
      // The three empty inner subagent stops were correctly ignored (task #237).
      expect(result.ignoredInnerSubagentStopCompensations).toBe(3);
      // No watchdog was needed: the structured signal recovered it directly.
      expect(result.staleThinkingCompensations).toBe(0);
    });

    it('without the turn_failed signal the stream ends stuck thinking (the bug it fixes)', () => {
      // Drop the final turn_failed: this is exactly the captured #277 shape, and
      // it reproduces the defect - subagentDepth stuck at 1 holds the session
      // thinking with no event-driven recovery (only the 5-min watchdog, which
      // replay does not advance, would eventually fire).
      const events = loadFixture(FIXTURE).filter((e) => e.type !== EventType.TurnFailed);
      const result = replay(events);
      expect(result.finalActivity).toBe('thinking');
      expect(result.finalState.subagentDepth).toBe(1);
    });
  });

  describe('session-023-false-idle-server-error-retry', () => {
    // Modeled on the real false-idle incident (kangentic.com session
    // fc2f1446): a prompt with an open Agent orchestrator + 3 Explore
    // subagents + an in-flight TaskOutput tool, then several
    // `turn_retrying:server_error`/`overloaded_error` events (the Claude
    // adapter's classification of a transient StopFailure the API auto-
    // retries), then the API recovers and the tool/turn resumes. Sibling of
    // `session-019-service-error-stuck-subagent`, which pins the DISTINCT and
    // correct case: a `turn_failed`-shaped abort AFTER the turn already wound
    // down, where forcing idle is the right cleanup.
    const FIXTURE = 'session-023-false-idle-server-error-retry.jsonl';
    // Index 10 is the third (last) turn_retrying event - the mid-backoff
    // snapshot, before the API recovers and the tool/turn resume.
    const MID_RETRY_SLICE_LENGTH = 10;

    it('stays thinking through the retry storm (no false idle mid-backoff)', () => {
      const midRetry = loadFixture(FIXTURE).slice(0, MID_RETRY_SLICE_LENGTH);
      const result = replay(midRetry);
      expect(result.finalActivity).toBe('thinking');
      // The fixture's 3 Explore subagents are never stopped, so they are still
      // LIVE mid-backoff. This asserted 0 until task #532: the retry hold
      // zeroed the depth it had no business touching, which is what let a later
      // idle / idle_hint end the parent's turn while those subagents worked.
      // The hold now preserves it - see `preserveSubagentDepth`.
      expect(result.finalState.subagentDepth).toBe(3);
      expect(result.finalState.pendingToolCount).toBe(0);
      expect(result.finalState.turnActive).toBe(true);
    });

    it('the same mid-retry snapshot idles if the events were terminal turn_failed instead (mechanical red-green)', () => {
      // Retyping ONLY the event type (not the error string) proves the
      // outcome pivots on the retryable-vs-terminal classification, not on
      // which error string was carried.
      const midRetryAsTerminal = loadFixture(FIXTURE)
        .slice(0, MID_RETRY_SLICE_LENGTH)
        .map((event) => (event.type === EventType.TurnRetrying ? { ...event, type: EventType.TurnFailed } : event));
      const result = replay(midRetryAsTerminal);
      expect(result.finalActivity).toBe('idle');
    });

    it('resumes cleanly once the API recovers (full replay)', () => {
      const result = replay(loadFixture(FIXTURE));
      expect(result.finalActivity).toBe('thinking');
      expect(result.finalState.pendingToolCount).toBe(0);
      expect(result.finalState.turnActive).toBe(true);
    });
  });

  describe('session-028-turn-retrying-wipes-subagent-depth', () => {
    // Task #532. Modeled on the real false-idle incident (session 7faa4308,
    // task #527's Code Review agent): the board read idle while the CLI footer
    // still reported `<- 1 agent` running `general-purpose` at 18m 53s, and the
    // session later resumed on its own with no user input.
    //
    // A live `turn_retrying:rate_limit` zeroed `subagentDepth` through the
    // shared `resetInFlightCounters`. Because the decrement is clamped
    // (`Math.max(0, depth - 1)`), the named terminal `SubagentStop`s that did
    // arrive could never restore it - depth stayed pinned at 0, so every later
    // idle / idle_hint sailed through the `subagentDepth === 0` turn-ending
    // gate. 11 turn-enders were let through in the real session while 2 to 11
    // subagents were live.
    //
    // Sibling of `session-023-false-idle-server-error-retry`, which pins the
    // retry hold itself (#367). This fixture pins what the hold must PRESERVE.
    // Timestamps are the real incident's epoch values and are DOCUMENTARY only:
    // this tier stamps `lastSignalAt` from `this.now()` under fake timers, not
    // from `event.ts`, and advances no timers.
    const FIXTURE = 'session-028-turn-retrying-wipes-subagent-depth.jsonl';
    // Index 5 is the `turn_retrying:rate_limit`; slicing through it is the
    // moment of the reset, before any of the turn-enders it wrongly unblocked.
    const AT_RETRY_SLICE_LENGTH = 6;

    it('preserves the live subagent depth across the retry hold', () => {
      const atRetry = loadFixture(FIXTURE).slice(0, AT_RETRY_SLICE_LENGTH);
      const result = replay(atRetry);
      expect(result.finalActivity).toBe('thinking');
      expect(result.finalState.subagentDepth).toBe(2);
      expect(result.finalState.turnActive).toBe(true);
    });

    it('the post-retry idle / idle_hint never commit idle while subagents are live', () => {
      const result = replay(loadFixture(FIXTURE));
      // The defect is a COMMITTED idle, not the counter that causes it: three
      // turn-enders (idle, idle_hint, idle) follow the retry while 2 subagents
      // are still running. None may end the parent's turn.
      expect(result.lastThinkingToIdleTrigger).toBeNull();
      const firstActive = result.transitions.findIndex((activity) => activity !== 'idle');
      expect(firstActive).toBeGreaterThanOrEqual(0);
      expect(result.transitions.slice(firstActive)).not.toContain('idle');
      // Still held, and held by the RIGHT thing: the surviving subagent, not a
      // watchdog papering over the gap.
      expect(result.finalActivity).toBe('thinking');
      expect(result.finalState.subagentDepth).toBe(1);
      expect(result.staleThinkingCompensations).toBe(0);
      expect(result.forceThinkingCompensations).toBe(0);
    });

    it('the same stream idles if the retry were a terminal turn_failed instead (mechanical red-green)', () => {
      // Retyping ONLY the event type proves the outcome pivots on the
      // retryable-vs-terminal classification: a terminal abort still zeroes the
      // depth through `applyInterruptedBypass`, so the following idle lands.
      const asTerminal = loadFixture(FIXTURE).map((event) =>
        event.type === EventType.TurnRetrying ? { ...event, type: EventType.TurnFailed } : event,
      );
      const result = replay(asTerminal);
      expect(result.finalActivity).toBe('idle');
      expect(result.finalState.subagentDepth).toBe(0);
    });
  });

  describe('session-025-false-idle-monitor-untracked', () => {
    // Modeled on the real false-idle incident (kangentic-mobile session
    // 63927ff2, task #23): the board read IDLE while the Claude CLI's own
    // footer in the same terminal said a Monitor was still running.
    //
    // Monitor is a background-wait tool. PreToolUse fires, the tool returns a
    // handle in ~300ms, PostToolUse fires, and the real wait continues for up
    // to its timeoutMs - 300s and 900s in that session. Structurally that is a
    // backgrounded Bash, but the adapter never classified it as one, because
    // Monitor's tool_response carries its id as `taskId` and the PostToolUse
    // remap only recognized shellId / shell_id / backgroundTaskId / bash_id.
    // So a 282ms foreground tool was all the engine ever saw, and the whole
    // wait derived idle from turnActive=false, pendingTools=0, bgShells=0.
    //
    // This fixture is deliberately a CLEAN single-Monitor stream with no
    // background shell present. The filed trace also had a live Metro shell
    // that was drained early by a separate watcher-level defect, so replaying
    // it verbatim would pin a two-defect interaction and leave a reader unable
    // to tell which fix this guards.
    const FIXTURE = 'session-025-false-idle-monitor-untracked.jsonl';

    it('stays thinking for the whole Monitor wait, held by the Monitor task itself', () => {
      const result = replay(loadFixture(FIXTURE));
      expect(result.finalActivity).toBe('thinking');
      expect(result.lastThinkingToIdleTrigger).toBeNull();
      // The hold is the Monitor task, not a leftover turn or pending tool: the
      // turn ENDED (Stop fired) and Monitor's foreground tool was closed by
      // correlation id when it converted to a background holder.
      expect(result.finalState.turnActive).toBe(false);
      expect(result.finalState.pendingToolCount).toBe(0);
      expect(result.finalState.subagentDepth).toBe(0);
      expect(result.finalState.activeBackgroundShellIds).toEqual(['bunv416j8']);
      // Named holder, so no anonymous slot was left dangling by the promotion.
      expect(result.finalState.anonymousBackgroundShellCount).toBe(0);
      expect(result.unmatchedBgShellEndCompensations).toBe(0);
    });

    it('false-idles for the entire wait if the Monitor start is dropped (mechanical red-green)', () => {
      // Removing ONLY the background_shell_start reproduces the pre-fix event
      // stream exactly: the adapter emitted a plain tool_end there, so the
      // engine saw a 282ms foreground tool and nothing else.
      const withoutMonitorHold = loadFixture(FIXTURE).filter(
        (event) => event.type !== EventType.BackgroundShellStart,
      );
      const result = replay(withoutMonitorHold);
      expect(result.finalActivity).toBe('idle');
      expect(result.finalState.activeBackgroundShellIds).toEqual([]);
    });

    it('settles to idle once the Monitor reaches a terminal state (inverse preserved)', () => {
      // The transcript drain reports the Monitor's terminal notification -
      // completed, stopped, or timed out - and the watcher turns that into a
      // background_shell_end for its id. Nothing about this fix keeps a
      // finished Monitor pinned.
      const events = loadFixture(FIXTURE);
      const lastEvent = events[events.length - 1];
      const result = replay([
        ...events,
        {
          ts: lastEvent.ts + 300_000,
          type: EventType.BackgroundShellEnd,
          detail: 'bunv416j8',
        },
      ]);
      expect(result.finalActivity).toBe('idle');
      expect(result.finalState.activeBackgroundShellIds).toEqual([]);
      expect(result.unmatchedBgShellEndCompensations).toBe(0);
    });
  });

  describe('session-026-false-active-injected-ctrl-c-kills-subagent', () => {
    // Captured live (preview project, Sonnet 5): flipping effort in the
    // ContextBar while the agent was mid-turn. The injected settings burst
    // leads with a programmatic Ctrl+C (`terminal-submit.ts`), which aborted
    // the running Task subagent. Claude emitted the subagent's empty-detail
    // inner stop - correctly ignored as spurious (task #237) - but never the
    // NAMED terminal `subagent_stop`, so `subagentDepth` stuck at 1.
    //
    // The fixture deliberately contains BOTH shapes so the contrast is local:
    // the first subagent drains cleanly (inner "" stop, then the named
    // `general-purpose` stop), the second never gets its named stop.
    //
    // This pins the SYMPTOM the engine reports. The fix is upstream of the
    // engine - the burst now waits for the agent to park instead of
    // interrupting it (`ScheduleKeystrokesOptions.waitForIdle`, red-green in
    // `terminal-submit-scheduler.test.ts`) - so this fixture must keep
    // reproducing: it is the guard that the engine still has no way to
    // recover on its own if some other path ever strands a subagent.
    const FIXTURE = 'session-026-false-active-injected-ctrl-c-kills-subagent.jsonl';

    it('pins thinking on a stranded subagent, and a later completed turn does NOT clear it', () => {
      const result = replay(loadFixture(FIXTURE));
      expect(result.finalActivity).toBe('thinking');
      expect(result.finalState.subagentDepth).toBe(1);
      // The stream ends with a full user turn (prompt then idle). `Idle`
      // clears `turnActive` only at depth 0, so the turn cannot rescue it.
      expect(result.finalState.turnActive).toBe(true);
      // Nothing else is holding the session.
      expect(result.finalState.pendingToolCount).toBe(0);
      expect(result.finalState.activeBackgroundShellIds).toEqual([]);
      expect(result.finalState.anonymousBackgroundShellCount).toBe(0);
    });

    /**
     * Index of the injected `/effort` prompt, i.e. where the aborted
     * subagent's NAMED stop would have gone had it not been killed. The
     * healthy first subagent in this same fixture has its named stop in
     * exactly this position relative to its own inner stop.
     */
    const ABORTED_SUBAGENT_NAMED_STOP_INDEX = 17;

    it('drains cleanly when the interrupted subagent gets its named stop (mechanical red-green)', () => {
      // Splicing in ONLY the missing named `subagent_stop` proves the pin is
      // that single lost hook and nothing else about the stream.
      const events = loadFixture(FIXTURE);
      // Fail loudly if the fixture is ever re-captured or reordered. A drifted
      // index would splice the stop at some other point and silently exercise a
      // different repair while still passing.
      expect(events[ABORTED_SUBAGENT_NAMED_STOP_INDEX]?.type).toBe(EventType.Prompt);
      const repaired = [
        ...events.slice(0, ABORTED_SUBAGENT_NAMED_STOP_INDEX),
        {
          ts: events[ABORTED_SUBAGENT_NAMED_STOP_INDEX].ts - 1,
          type: EventType.SubagentStop,
          detail: 'general-purpose',
        },
        ...events.slice(ABORTED_SUBAGENT_NAMED_STOP_INDEX),
      ];
      const result = replay(repaired);
      expect(result.finalActivity).toBe('idle');
      expect(result.finalState.subagentDepth).toBe(0);
      expect(result.finalState.turnActive).toBe(false);
    });

    it('is NOT healed by a late named stop, because turnActive was never cleared', () => {
      // Worth pinning explicitly: once the turn's own `Idle` has been swallowed
      // by the depth-0 gate, a `subagent_stop` arriving afterwards zeroes the
      // depth but leaves `turnActive` set, so the predicate still reads
      // thinking. That is precisely why nothing short of the `stuck-subagent`
      // watchdog (whose reset clears BOTH) reclaims this session, and why the
      // real fix is to not interrupt the turn in the first place.
      const events = loadFixture(FIXTURE);
      const lastEvent = events[events.length - 1];
      const result = replay([
        ...events,
        { ts: lastEvent.ts + 1_000, type: EventType.SubagentStop, detail: 'general-purpose' },
      ]);
      expect(result.finalState.subagentDepth).toBe(0);
      expect(result.finalState.turnActive).toBe(true);
      expect(result.finalActivity).toBe('thinking');
    });

    it('counts the aborted subagent inner stop as ignored, never as a drain', () => {
      const result = replay(loadFixture(FIXTURE));
      // Three empty-detail inner stops across the stream; the #237 guard must
      // ignore every one of them, including the aborted subagent's.
      expect(result.ignoredInnerSubagentStopCompensations).toBe(3);
    });
  });

  describe('session-027-preview-watcher (bg shell opting out of the activity hold)', () => {
    // Captured live (session 7b317a63, events.jsonl lines 245/246). `/preview`
    // launches its exit watcher as `Bash(run_in_background: true)`, and that
    // shell blocks for the preview's ENTIRE lifetime - hours. It therefore held
    // the predicate's background-shell term the whole time, so the board showed
    // the task ACTIVE and it never read idle. The agent literally emitted
    // "Claude is waiting for your input" while the engine still said thinking.
    //
    // The engine cannot infer this: the shell is genuinely alive and correctly
    // detected, exactly like a real `npm install`. Only the caller knows which
    // is which, so the caller declares it by putting NO_ACTIVITY_HOLD_FLAG in
    // the launching command.
    //
    // The two fixtures are byte-identical except for that flag, which is what
    // makes this a controlled red-green pair rather than two separate captures.
    const HOLDS = 'session-027-preview-watcher-holds-active.jsonl';
    const EXEMPT = 'session-027-preview-watcher-exempt.jsonl';

    it('pins the captured bug: an unflagged watcher holds the session thinking forever', () => {
      const result = replay(loadFixture(HOLDS));
      expect(result.finalActivity).toBe('thinking');
      // Nothing else is holding it. The turn ended (the `idle` event landed)
      // and no tool or subagent is in flight - the lone background shell is the
      // entire reason this session reads active.
      expect(result.finalState.turnActive).toBe(false);
      expect(result.finalState.pendingToolCount).toBe(0);
      expect(result.finalState.subagentDepth).toBe(0);
      expect(result.finalState.activeBackgroundShellIds).toEqual(['bw37v13wm']);
      expect(result.finalState.exemptBackgroundShellIds).toEqual([]);
    });

    it('reads idle when the same watcher declares the no-activity-hold flag', () => {
      const result = replay(loadFixture(EXEMPT));
      expect(result.finalActivity).toBe('idle');
      // The shell is still TRACKED - it just moved to the set the predicate
      // does not sum. Losing it entirely would break the process-tree watcher's
      // deficit math (see session-telemetry.ts).
      expect(result.finalState.exemptBackgroundShellIds).toEqual(['bw37v13wm']);
      expect(result.finalState.activeBackgroundShellIds).toEqual([]);
      // The promotion drained the anonymous slot the PreToolUse opened, so the
      // exemption did not leak a phantom count into the predicate's other term.
      expect(result.finalState.anonymousBackgroundShellCount).toBe(0);
      expect(result.unmatchedBgShellEndCompensations).toBe(0);
    });

    it('drains the exempt shell when the preview actually exits', () => {
      // The inverse of the fix: exempting a shell from the PREDICATE must not
      // exempt it from BOOKKEEPING. When the watcher reports the exit, the id
      // has to resolve, or it would count as an unattributable end and leak.
      const events = loadFixture(EXEMPT);
      const lastEvent = events[events.length - 1];
      const result = replay([
        ...events,
        { ts: lastEvent.ts + 3_600_000, type: EventType.BackgroundShellEnd, detail: 'bw37v13wm' },
      ]);
      expect(result.finalActivity).toBe('idle');
      expect(result.finalState.exemptBackgroundShellIds).toEqual([]);
      expect(result.unmatchedBgShellEndCompensations).toBe(0);
    });

    it('does not exempt a shell whose PreToolUse never carried the flag', () => {
      // Guards the correlation itself. The promotion is a detail-SHAPE
      // heuristic with no toolId correlation of its own, so if the exemption
      // were keyed on anything looser than the launching toolId, an ordinary
      // background shell running alongside a preview would inherit it - a false
      // IDLE, the mirror of the bug being fixed here.
      const events = loadFixture(EXEMPT).map((event) =>
        event.type === EventType.BackgroundShellStart && event.detail?.includes('--wait')
          ? { ...event, toolId: 'toolu_01UnrelatedOtherShell0001' }
          : event,
      );
      const result = replay(events);
      expect(result.finalActivity).toBe('thinking');
      expect(result.finalState.activeBackgroundShellIds).toEqual(['bw37v13wm']);
      expect(result.finalState.exemptBackgroundShellIds).toEqual([]);
    });

    it('keeps the exemption when a turn-ending event lands mid-promotion', () => {
      // The exemption is carried from PreToolUse to PostToolUse by a toolId
      // memo, and those two events are ~1.7s apart. A user Esc (or a
      // TurnFailed) inside that window runs `resetInFlightCounters`, so if
      // that reset drops the memo, the arriving PostToolUse finds no record
      // of the exemption and files the shell in the HOLDING set instead -
      // and `BackgroundShellStart` re-arms `turnActive`, so the preview
      // watcher pins the session thinking for its whole lifetime. That is
      // exactly the bug this feature exists to fix, silently reintroduced
      // on a plausible interleaving with no compensation counter to show it.
      //
      // The shell's OS process is still alive across a turn end (the reset
      // preserves `exemptBackgroundShellIds` for precisely that reason), so
      // its pending exemption must survive too.
      const events = loadFixture(EXEMPT);
      const preToolUseIndex = events.findIndex(
        (candidate) => candidate.type === EventType.BackgroundShellStart
          && candidate.detail?.includes(NO_ACTIVITY_HOLD_FLAG) === true,
      );
      expect(preToolUseIndex).toBeGreaterThanOrEqual(0);

      const interrupted: SessionEvent = {
        ts: events[preToolUseIndex].ts + 200,
        type: EventType.Interrupted,
        detail: 'user-ctrl-c',
      };
      const result = replay([
        ...events.slice(0, preToolUseIndex + 1),
        interrupted,
        ...events.slice(preToolUseIndex + 1),
      ]);

      expect(result.finalState.exemptBackgroundShellIds).toEqual(['bw37v13wm']);
      expect(result.finalState.activeBackgroundShellIds).toEqual([]);
      expect(result.finalActivity).toBe('idle');
    });
  });

  describe('session-034-powershell-watcher (the flag on a launch the PreToolUse remap does not cover)', () => {
    // Task #854's /preview watcher, flag included, launched through Claude's
    // PowerShell tool (session d1af24be, events.jsonl lines 1826/1827 and the
    // Stop at 2076/2077, verbatim; the session_start and prompt lines are
    // constructed). Claude's PreToolUse remap to background_shell_start is
    // Bash-only, so the launch arrived as a plain tool_start and only its
    // PostToolUse named the shell. The flag was read on the background_shell_start
    // arm alone, so the shell held the session through the Stop until the
    // session ended, and the column's turn-end automations never ran (task
    // #857). The twin is the same stream without the flag.
    const HOLDS = 'session-034-powershell-watcher-holds-active.jsonl';
    const EXEMPT = 'session-034-powershell-watcher-exempt.jsonl';

    it('an unflagged PowerShell watcher holds the session thinking after the Stop (the control)', () => {
      const result = replay(loadFixture(HOLDS));
      expect(result.finalActivity).toBe('thinking');
      expect(result.finalState.turnActive).toBe(false);
      expect(result.finalState.pendingToolCount).toBe(0);
      expect(result.finalState.activeBackgroundShellIds).toEqual(['bdrb9enzm']);
      expect(result.finalState.exemptBackgroundShellIds).toEqual([]);
    });

    it('reads idle when the PowerShell launch carries the no-activity-hold flag', () => {
      const result = replay(loadFixture(EXEMPT));
      expect(result.finalActivity).toBe('idle');
      expect(result.finalState.exemptBackgroundShellIds).toEqual(['bdrb9enzm']);
      expect(result.finalState.activeBackgroundShellIds).toEqual([]);
      // The promotion closed the pending PowerShell tool, so nothing is left
      // in flight and no anonymous slot leaked.
      expect(result.finalState.pendingToolCount).toBe(0);
      expect(result.finalState.anonymousBackgroundShellCount).toBe(0);
    });
  });

  describe('session-029-code-review-9-way-fanout (why a card freezes during a fan-out)', () => {
    // A real /code-review fan-out: the driver spawns 9 finders, says nothing for
    // minutes, and the card's message trail sits on the driver's last line the
    // whole time. This fixture exists to pin WHY, because the reason is two
    // independent mechanisms and fixing either one alone changes nothing.
    let events: SessionEvent[];
    let result: ReplayResult;
    beforeEach(() => {
      events = loadFixture('session-029-code-review-9-way-fanout.jsonl');
      result = replay(events);
    });

    it('is a 9-way fan-out whose subagents run their own tools through the PARENT stream', () => {
      const subagentStarts = events.filter((event) => event.type === EventType.SubagentStart);
      expect(subagentStarts).toHaveLength(9);
      // The driver itself issues 9 Agent calls. Everything beyond that is a
      // SUBAGENT's tool, hooked into the parent session's events.jsonl - which
      // is why the parent stream is busy rather than silent while the driver
      // says nothing, and why a directory walk on the trail's 300ms tick would
      // run continuously rather than occasionally.
      const toolStarts = events.filter((event) => event.type === EventType.ToolStart);
      expect(toolStarts.length).toBeGreaterThan(250);
      expect(toolStarts.filter((event) => event.tool === 'Agent')).toHaveLength(9);
    });

    // Mechanism 1: the ladder. `tool` outranks `subagent`, and with 9 finders
    // running concurrently there is almost always SOME tool in flight, so the
    // depth is masked far more aggressively than a single agent's tool/gap duty
    // cycle would suggest.
    it('masks the live depth behind kind:tool in 86% of derived reasons', () => {
      const toolKind = result.reasonSamples.filter((reason) => reason.kind === 'tool');
      const subagentKind = result.reasonSamples.filter((reason) => reason.kind === 'subagent');
      expect(result.reasonSamples).toHaveLength(711);
      expect(toolKind).toHaveLength(608);
      expect(subagentKind).toHaveLength(81);
      // So a consumer that reads only `kind === 'subagent'` sees the fan-out in
      // barely one sample in nine, and flickers in and out of it 176 times.
      const kindChanges = result.reasonSamples.filter(
        (reason, index) => index === 0 || reason.kind !== result.reasonSamples[index - 1].kind,
      );
      expect(kindChanges).toHaveLength(176);
    });

    // Mechanism 2: a session is `thinking` from before the first spawn until
    // after the last stop, and commitTransition returns early when the activity
    // is unchanged. Only three ACTIVITY transitions happen in the whole capture,
    // so an activity-transition-only consumer holds `turn-active` throughout.
    it('commits only 3 activity transitions across the whole capture', () => {
      expect(result.pushedReasons.map((reason) => reason.kind)).toEqual([
        'idle',
        'turn-active',
        'idle',
      ]);
      expect(result.pushedReasons.some((reason) => reason.kind === 'subagent')).toBe(false);
    });

    it('reports the reason as it moves, so a consumer is not stuck on turn-active', () => {
      // The fix for mechanism 2, and the reason this fixture is committed: the
      // engine DERIVES a reason on all 711 events and used to deliver three of
      // them, which is what left every card's hover tooltip frozen for the whole
      // of any long turn.
      expect(result.reasonReports.length).toBeGreaterThan(100);
      // A live fan-out reaches a consumer rather than being derived and dropped.
      expect(result.reasonReports.some((reason) => reason.kind === 'subagent')).toBe(true);
    });

    it('reports on a kind change only, never on tool churn', () => {
      // The narrowness that keeps this affordable. Well over 500 of the 711
      // events change `currentTool` or `pendingCount` without changing the kind;
      // a deep-equal gate would report on each one.
      expect(result.reasonReports.length).toBeLessThan(result.reasonSamples.length / 3);
      // And no two consecutive reports share a kind.
      const redundant = result.reasonReports.filter(
        (reason, index) => index > 0 && result.reasonReports[index - 1].kind === reason.kind,
      );
      expect(redundant).toEqual([]);
    });
  });

  describe('session-030-duplicate-named-subagent-stop', () => {
    // Task #759. Reduced from the real false-idle on task #757 (session
    // a0797fa5): `/code-review` fanned out 9 background agents, then the main
    // agent started a background `test-builder`. The correctness review-finder
    // ended its turn with plain text, fired a named stop, was re-prompted by
    // the CLI's `[handback-send-enforce]` message, and fired a SECOND named stop
    // after calling SubagentHandback. Counting both took test-builder's slot,
    // so the main Stop (the last event) committed idle for 49s while
    // test-builder was still running.
    //
    // The `subagentId` values are AUGMENTED: the bridge recorded only
    // `agent_type` at the time, so the real ids were never captured. One id per
    // start, named stops mapped by type, and the two stops at 1791242782151 and
    // 1791242794857 share one id (`a0000000000000008`), as they did in the
    // finder's single transcript file. The empty-detail stops stay id-less.
    // Tool and bg-shell events were dropped: the bg-shell watcher drained those
    // shells in production, and this harness does not drive the watcher.
    const FIXTURE = 'session-030-duplicate-named-subagent-stop.jsonl';
    const TEST_BUILDER_ID = 'a0000000000000010';

    it('stays thinking at the main Stop while test-builder is live', () => {
      const result = replay(loadFixture(FIXTURE));
      expect(result.finalActivity).toBe('thinking');
      expect(result.finalState.turnActive).toBe(true);
      // test-builder still holds its slot.
      expect(result.finalState.subagentDepth).toBe(1);
      // The crux: no thinking->idle ever committed. Pre-fix this was
      // `event:idle`, the main Stop passing the depth-0 gate.
      expect(result.lastThinkingToIdleTrigger).toBeNull();
      const firstActive = result.transitions.findIndex((activity) => activity !== 'idle');
      expect(firstActive).toBeGreaterThanOrEqual(0);
      expect(result.transitions.slice(firstActive)).not.toContain('idle');
      expect(result.duplicateSubagentStopCompensations).toBe(1);
      // The 20 empty-detail inner stops are still ignored by #237's guard,
      // which runs before the duplicate check.
      expect(result.ignoredInnerSubagentStopCompensations).toBe(20);
      expect(result.staleThinkingCompensations).toBe(0);
      expect(result.forceThinkingCompensations).toBe(0);
    });

    it('idles on the main Stop when the ids are stripped (mechanical red-green)', () => {
      // Without ids the engine is count-based, which is the pre-fix behavior:
      // the second named stop decrements, depth reaches 0 with test-builder
      // live, and the main Stop ends the turn.
      const withoutIds = loadFixture(FIXTURE).map(({ subagentId: _subagentId, ...event }) => event);
      const result = replay(withoutIds);
      expect(result.finalActivity).toBe('idle');
      expect(result.finalState.subagentDepth).toBe(0);
      expect(result.lastThinkingToIdleTrigger).toMatch(/^event:idle/);
      expect(result.duplicateSubagentStopCompensations).toBe(0);
    });

    it('settles to idle once test-builder stops and the parent Stops again (inverse preserved)', () => {
      const events = [
        ...loadFixture(FIXTURE),
        {
          ts: 1791243236627,
          type: EventType.SubagentStop,
          detail: 'test-builder',
          subagentId: TEST_BUILDER_ID,
        } as SessionEvent,
        { ts: 1791243240000, type: EventType.Idle } as SessionEvent,
      ];
      const result = replay(events);
      expect(result.finalActivity).toBe('idle');
      expect(result.finalState.subagentDepth).toBe(0);
      expect(result.finalState.turnActive).toBe(false);
      expect(result.lastThinkingToIdleTrigger).toMatch(/^event:idle/);
    });
  });

  describe('cross-fixture invariants', () => {
    it('all fixtures produce a deterministic outcome (no flakiness)', () => {
      const fixtures = [
        'session-001-bg-shell-orphans.jsonl',
        'session-002-many-bg-shells.jsonl',
        'session-003-with-killbash.jsonl',
        'session-004-large-22-bg-shells.jsonl',
        'session-006-ask-user-question-resume.jsonl',
        'session-007-exit-plan-mode-resume.jsonl',
        'session-010-subagent-permission-resume.jsonl',
        'session-011-exit-plan-mode-rejected.jsonl',
        'session-008-coupled-bg-shell-corrected.jsonl',
        'session-008-coupled-bg-shell-red-fix1-only.jsonl',
        'session-008-coupled-bg-shell-red-fix2-only.jsonl',
        'session-013-task-notification-missed-end.jsonl',
        'session-013-task-notification-missed-end-corrected.jsonl',
        'session-014-named-shell-output-liveness.jsonl',
        'session-017-false-idle-during-live-subagent.jsonl',
        'session-018-parallel-subagent-false-idle.jsonl',
        'session-019-service-error-stuck-subagent.jsonl',
        'session-023-false-idle-server-error-retry.jsonl',
        'session-025-false-idle-monitor-untracked.jsonl',
        'session-026-false-active-injected-ctrl-c-kills-subagent.jsonl',
        'session-027-preview-watcher-holds-active.jsonl',
        'session-027-preview-watcher-exempt.jsonl',
        'session-028-turn-retrying-wipes-subagent-depth.jsonl',
        'session-030-duplicate-named-subagent-stop.jsonl',
        'session-032-restarted-live-subagent.jsonl',
        'session-033-internal-agent-tool-after-stop.jsonl',
        'session-034-powershell-watcher-holds-active.jsonl',
        'session-034-powershell-watcher-exempt.jsonl',
      ];
      for (const name of fixtures) {
        const events = loadFixture(name);
        const r1 = replay(events);
        const r2 = replay(events);
        expect(r1).toEqual(r2);
      }
    });

    it('every fixture has a non-empty event stream', () => {
      const names = fs
        .readdirSync(FIXTURES_DIR)
        .filter((f) => f.endsWith('.jsonl'));
      expect(names.length).toBeGreaterThan(0);
      for (const name of names) {
        const events = loadFixture(name);
        expect(events.length).toBeGreaterThan(0);
        // First event should be session_start (Claude Code's invariant)
        expect(events[0].type).toBe(EventType.SessionStart);
      }
    });
  });
});

/**
 * session-035: the shape that held a finished workflow task nearly nine hours
 * (and another six). The agent's foreground `python -` sat on an empty stdin,
 * the CLI moved it to the background at its timeout, and the agent ended its
 * turn with the shell still alive. A tool-less wake of the same turn followed.
 * The session stays thinking on the shell alone, so no turn end ever fired
 * and no workflow step read the reply. Now the Stop is reported held once,
 * the wake reports nothing more, and the drain's own turn end says it was
 * already reported.
 */
describe('session-035-stop-with-live-shell: a Stop held by a live shell reaches the workflow once', () => {
  interface TurnEnd {
    workSerial: number;
    heldReported?: boolean;
  }

  function replayTurnEnds(): {
    engine: ActivityEngine;
    held: TurnEnd[];
    ended: TurnEnd[];
  } {
    const held: TurnEnd[] = [];
    const ended: TurnEnd[] = [];
    const engine = new ActivityEngine(
      {
        onActivityChange() {},
        onTurnEndedHeld(_sessionId, _turnStartedAt, workSerial) {
          held.push({ workSerial });
        },
        onTurnEnded(_sessionId, _turnStartedAt, workSerial, heldReported) {
          ended.push({ workSerial, heldReported });
        },
      },
      { bgShellEscapeHatchMs: 60 * 60_000, staleThinkingTimeoutMs: 60 * 60_000, idleStabilityWindowMs: 0 },
    );
    engine.initSession(SESSION_ID);
    for (const event of loadFixture('session-035-stop-with-live-shell.jsonl')) engine.processEvent(SESSION_ID, event);
    return { engine, held, ended };
  }

  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('reports the held turn end once, at the Stop, and not again for the tool-less wake', () => {
    const { engine, held, ended } = replayTurnEnds();
    expect(held).toHaveLength(1);
    expect(held[0].workSerial).toBe(engine.getState(SESSION_ID)!.workSerial);
    expect(ended).toEqual([]);
    // Held by the shell alone: the turn is over and its agent takes input.
    expect(engine.getState(SESSION_ID)!.activity).toBe('thinking');
    expect(engine.getActivityReason(SESSION_ID)?.kind).toBe('background-shell');
    expect(engine.isTurnHeldByBackgroundWork(SESSION_ID)).toBe(true);
    engine.dispose();
  });

  it('the drain fires the turn end with heldReported, so the workflow does not judge the turn again', () => {
    const { engine, held, ended } = replayTurnEnds();
    const workSerial = engine.getState(SESSION_ID)!.workSerial;

    engine.markBackgroundShellEnded(SESSION_ID, 'boeb2h7eo');

    expect(held).toHaveLength(1);
    expect(ended).toEqual([{ workSerial, heldReported: true }]);
    expect(engine.isTurnHeldByBackgroundWork(SESSION_ID)).toBe(false);
    engine.dispose();
  });

  it('new work after the held Stop is a new turn: its own Stop with the shell still alive is reported held again', () => {
    const { engine, held } = replayTurnEnds();
    engine.processEvent(SESSION_ID, { ts: 1793614500000, type: EventType.Prompt, detail: 'stop the hung python' });
    expect(engine.isTurnHeldByBackgroundWork(SESSION_ID)).toBe(false);
    engine.processEvent(SESSION_ID, { ts: 1793614510000, type: EventType.Idle });

    expect(held).toHaveLength(2);
    expect(held[1].workSerial).toBe(held[0].workSerial + 1);
    engine.dispose();
  });

  it('a compaction with no turn active is not a turn: no thinking, and the turn the step check reads stays put', () => {
    // An idle compaction showed one task working for 6.8 minutes and moved
    // its turn past the reply recovery had to read.
    const { engine } = replayTurnEnds();
    engine.markBackgroundShellEnded(SESSION_ID, 'boeb2h7eo');
    const workSerial = engine.getState(SESSION_ID)!.workSerial;

    engine.processEvent(SESSION_ID, { ts: 1793617200000, type: EventType.Compact });

    expect(engine.getState(SESSION_ID)!.activity).toBe('idle');
    expect(engine.getState(SESSION_ID)!.workSerial).toBe(workSerial);
    engine.dispose();
  });

  it('a compaction inside a turn still carries the turn as before', () => {
    const { engine } = replayTurnEnds();
    engine.processEvent(SESSION_ID, { ts: 1793614500000, type: EventType.Prompt, detail: 'go on' });
    const workSerial = engine.getState(SESSION_ID)!.workSerial;

    engine.processEvent(SESSION_ID, { ts: 1793614501000, type: EventType.Compact });

    expect(engine.getState(SESSION_ID)!.activity).toBe('thinking');
    expect(engine.getState(SESSION_ID)!.turnActive).toBe(true);
    expect(engine.getState(SESSION_ID)!.workSerial).toBe(workSerial + 1);
    engine.dispose();
  });
});
