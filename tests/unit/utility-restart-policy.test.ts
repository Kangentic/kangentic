import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

/**
 * UtilityRestartPolicy - the backoff / decay / reporting contract shared by the
 * utility processes Kangentic owns (kangentic-embeddings, kangentic-line-count,
 * kangentic-worktree-copy, kangentic-dictation, kangentic-retrieval,
 * kangentic-pty-host).
 *
 * The bug this exists to prevent: both clients used to re-fork immediately on
 * the next request, bounded only by a crash cap, so a worker that died on
 * startup burned its entire cap in milliseconds - three exits inside four
 * seconds - and then stayed dead for the rest of the app run with no in-app
 * signal. That is the signature that reached error reporting as three
 * un-attributable "'Utility' process exited with 'abnormal-exit'" events.
 *
 * The load-bearing assertions are therefore:
 *   - a crash burst CANNOT happen (backoff blocks the immediate respawn),
 *   - the latch is not permanent (decay), and
 *   - exactly ONE Sentry report is produced per latch, not one per crash,
 *     while usage analytics sees at most TWO events per service per app run: the
 *     first crash (installs affected) and the latch (installs whose subsystem
 *     gave up). It used to tick on every crash, which read as "71 crashes a
 *     day" when it was a handful of installs looping.
 */

const { mockTrackEvent, mockReportHandledError } = vi.hoisted(() => ({
  mockTrackEvent: vi.fn(),
  mockReportHandledError: vi.fn(),
}));

vi.mock('../../src/main/analytics/analytics', () => ({ trackEvent: mockTrackEvent }));
vi.mock('../../src/main/analytics/error-reporting', () => ({
  reportHandledError: mockReportHandledError,
}));

import { EventEmitter } from 'node:events';
import os from 'node:os';
import { WORKTREE_FOLDER_PLACEHOLDER } from '../../src/main/analytics/redact-event-paths';
import {
  STDERR_DRAIN_BOUND_MS,
  UtilityRestartPolicy,
  resetUtilityCrashTelemetryForTests,
} from '../../src/main/utility-process/restart-policy';
import { StderrTail, captureWorkerStderr } from '../../src/main/utility-process/stderr-tail';

/** A controllable clock, so no test depends on wall time. */
function makeClock(start = 1_000) {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

function makePolicy(overrides: Partial<{ maxCrashes: number; decayMs: number; reportFirstCrash: boolean; service: string; latchOnLoadFailure: boolean }> = {}) {
  const clock = makeClock();
  const policy = new UtilityRestartPolicy({
    service: overrides.service ?? 'kangentic-test-worker',
    maxCrashes: overrides.maxCrashes ?? 3,
    backoffMs: [1_000, 5_000, 15_000],
    decayMs: overrides.decayMs ?? 300_000,
    now: clock.now,
    reportFirstCrash: overrides.reportFirstCrash,
    latchOnLoadFailure: overrides.latchOnLoadFailure,
  });
  return { policy, clock };
}

/** A crash's stderr as the policy holds it: by reference, so a test can make
 *  text land AFTER the crash was recorded, the way a still-draining pipe does. */
function makeStderrSource(initial = ''): { snapshot: () => string; set: (text: string) => void } {
  let text = initial;
  return {
    snapshot: () => text,
    set: (next: string) => {
      text = next;
    },
  };
}

describe('UtilityRestartPolicy', () => {
  let warnSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.clearAllMocks();
    // The analytics phase latches are per RUN (module scope), not per policy.
    resetUtilityCrashTelemetryForTests();
    // Every crash logs its stderr; keep that out of the test output.
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
  });

  describe('backoff - the crash-burst guard', () => {
    it('allows the first spawn with no waiting', () => {
      const { policy } = makePolicy();
      expect(policy.maySpawn()).toBe(true);
    });

    it('refuses an immediate respawn after a crash, and allows it once the delay elapses', () => {
      const { policy, clock } = makePolicy();
      policy.recordCrash(1);

      // This is the assertion that fails against the old immediate-refork code.
      expect(policy.maySpawn()).toBe(false);

      clock.advance(999);
      expect(policy.maySpawn()).toBe(false);

      clock.advance(1);
      expect(policy.maySpawn()).toBe(true);
    });

    it('grows the delay with each successive crash', () => {
      const { policy, clock } = makePolicy();

      policy.recordCrash(1);
      clock.advance(1_000);
      expect(policy.maySpawn()).toBe(true);

      policy.recordCrash(1);
      clock.advance(1_000);
      // The second crash waits 5000ms, so 1000 is no longer enough.
      expect(policy.maySpawn()).toBe(false);
      clock.advance(4_000);
      expect(policy.maySpawn()).toBe(true);
    });

    it('cannot reach the cap inside the four-second window the real incident showed', () => {
      const { policy, clock } = makePolicy();
      // Drive it exactly as a crash-looping worker would: try, crash, retry
      // the instant the caller next asks. Four seconds of that must not
      // exhaust a 3-crash cap, which it did before backoff existed.
      let crashes = 0;
      for (let elapsed = 0; elapsed < 4_000; elapsed += 100) {
        if (policy.maySpawn()) {
          policy.recordCrash(1);
          crashes += 1;
        }
        clock.advance(100);
      }
      expect(crashes).toBeLessThan(3);
      expect(policy.exhausted).toBe(false);
    });
  });

  describe('the cap', () => {
    it('exhausts after maxCrashes and refuses further spawns', () => {
      const { policy, clock } = makePolicy();
      for (let index = 0; index < 3; index++) {
        policy.recordCrash(1);
        clock.advance(4_000);
      }
      expect(policy.exhausted).toBe(true);
      expect(policy.maySpawn()).toBe(false);
    });

    it('is not exhausted before the cap is reached', () => {
      const { policy, clock } = makePolicy();
      policy.recordCrash(1);
      clock.advance(4_000);
      policy.recordCrash(1);
      expect(policy.exhausted).toBe(false);
    });
  });

  describe('decay - the latch must not be permanent', () => {
    it('clears the crash count after a quiet period, so the subsystem recovers', () => {
      const { policy, clock } = makePolicy({ decayMs: 300_000 });
      for (let index = 0; index < 3; index++) {
        policy.recordCrash(1);
        clock.advance(4_000);
      }
      expect(policy.exhausted).toBe(true);

      clock.advance(300_000);

      // Without decay this stayed true for the rest of the app run - which for
      // the line-count client (a module singleton nothing replaces) meant the
      // feature was gone until restart.
      expect(policy.exhausted).toBe(false);
      expect(policy.maySpawn()).toBe(true);
    });

    it('measures the quiet window from the LAST crash, not the first', () => {
      const { policy, clock } = makePolicy({ decayMs: 300_000 });
      // Three crashes spread over 200s. Total elapsed already exceeds nothing
      // relevant: what matters is the gap since the most recent one.
      policy.recordCrash(1);
      clock.advance(100_000);
      policy.recordCrash(1);
      clock.advance(100_000);
      policy.recordCrash(1);
      expect(policy.exhausted).toBe(true);

      clock.advance(299_999);
      expect(policy.exhausted).toBe(true);

      clock.advance(1);
      expect(policy.exhausted).toBe(false);
    });

    it('re-arms the latch report after a decay, so a second latch is reported again', () => {
      const { policy, clock } = makePolicy({ decayMs: 300_000 });
      for (let index = 0; index < 3; index++) {
        policy.recordCrash(1);
        clock.advance(4_000);
      }
      expect(mockReportHandledError).toHaveBeenCalledTimes(1);

      clock.advance(300_000);
      expect(policy.exhausted).toBe(false);

      for (let index = 0; index < 3; index++) {
        policy.recordCrash(1);
        clock.advance(4_000);
      }
      expect(mockReportHandledError).toHaveBeenCalledTimes(2);
    });
  });

  describe('telemetry split - two analytics events per service per run, issue once per latch', () => {
    it('sends the first crash once, with the service, exit code, and phase, and not the second', () => {
      const { policy, clock } = makePolicy();
      policy.recordCrash(9);
      clock.advance(4_000);
      policy.recordCrash(9);

      expect(mockTrackEvent).toHaveBeenCalledTimes(1);
      expect(mockTrackEvent).toHaveBeenCalledWith('utility_worker_crashed', {
        service: 'kangentic-test-worker',
        exitCode: 9,
        cause: 'exit',
        phase: 'first',
      });
    });

    it('reports a recoverable crash to usage analytics but NOT to Sentry', () => {
      const { policy } = makePolicy();
      policy.recordCrash(1);

      expect(mockTrackEvent).toHaveBeenCalledTimes(1);
      // A single self-healing crash is not actionable, so it must not become an
      // issue. This is the assertion that keeps the fix from simply relabelling
      // the three events it was meant to remove.
      expect(mockReportHandledError).not.toHaveBeenCalled();
    });

    it('reports exactly once at the latch, naming the service and exit code, and sends the latched phase at the same moment', () => {
      const { policy, clock } = makePolicy();
      for (let index = 0; index < 3; index++) {
        policy.recordCrash(137);
        clock.advance(4_000);
      }

      expect(mockReportHandledError).toHaveBeenCalledTimes(1);
      const [error, tags] = mockReportHandledError.mock.calls[0];
      expect(error).toBeInstanceOf(Error);
      // The acceptance criterion: the report names the service and its exit code.
      expect((error as Error).message).toContain('kangentic-test-worker');
      expect((error as Error).message).toContain('137');
      expect(tags).toEqual({
        source: 'utility_process',
        service: 'kangentic-test-worker',
        exitCode: '137',
        crashCount: '3',
        cause: 'exit',
      });

      // The analytics side: `first` on crash one, `latched` on crash three, and
      // nothing for crash two. The crash count is not on the event because it
      // is a constant per phase; the Sentry tag above carries it.
      expect(mockTrackEvent).toHaveBeenCalledTimes(2);
      expect(mockTrackEvent).toHaveBeenLastCalledWith('utility_worker_crashed', {
        service: 'kangentic-test-worker',
        exitCode: 137,
        cause: 'exit',
        phase: 'latched',
      });
    });

    it('does not re-report on further crashes after the latch, on either surface', () => {
      const { policy, clock } = makePolicy();
      for (let index = 0; index < 6; index++) {
        policy.recordCrash(1);
        clock.advance(4_000);
      }
      expect(mockReportHandledError).toHaveBeenCalledTimes(1);
      expect(mockTrackEvent).toHaveBeenCalledTimes(2);
    });

    it('records a fork failure (no exit code) without throwing', () => {
      const { policy } = makePolicy();
      policy.recordCrash(null, undefined, { cause: 'fork_failed' });
      expect(mockTrackEvent).toHaveBeenCalledWith('utility_worker_crashed', {
        service: 'kangentic-test-worker',
        exitCode: -1,
        cause: 'fork_failed',
        phase: 'first',
      });
    });

    it('a decay re-arms the Sentry latch but never the analytics phases: the cap is per run, not per window', () => {
      // Without this, a worker that crashes once every ten minutes would send
      // a "first crash" every ten minutes, which is the tick the reshape
      // exists to remove.
      const { policy, clock } = makePolicy({ decayMs: 300_000 });
      for (let index = 0; index < 3; index++) {
        policy.recordCrash(1);
        clock.advance(4_000);
      }
      clock.advance(300_000);
      expect(policy.exhausted).toBe(false);
      for (let index = 0; index < 3; index++) {
        policy.recordCrash(1);
        clock.advance(4_000);
      }

      expect(mockReportHandledError).toHaveBeenCalledTimes(2);
      expect(mockTrackEvent).toHaveBeenCalledTimes(2);
    });

    it('two policy instances for the same service share the per-run cap; a different service does not', () => {
      // The embed client builds a fresh policy on every model change and
      // project switch, so a per-instance latch would re-fire on each one.
      const first = makePolicy();
      first.policy.recordCrash(1);
      const second = makePolicy();
      second.policy.recordCrash(1);
      expect(mockTrackEvent).toHaveBeenCalledTimes(1);

      const other = new UtilityRestartPolicy({ service: 'kangentic-other-worker', maxCrashes: 3 });
      other.recordCrash(1);
      expect(mockTrackEvent).toHaveBeenCalledTimes(2);
      expect(mockTrackEvent).toHaveBeenLastCalledWith('utility_worker_crashed', {
        service: 'kangentic-other-worker',
        exitCode: 1,
        cause: 'exit',
        phase: 'first',
      });
    });
  });

  // DESKTOP-1Q: `kangentic-retrieval worker exited repeatedly (exit code unknown)`, with no stderr.
  // "Unknown" meant the worker never exited: the client killed it for not answering, and the
  // report kept only the last exit code, so it could not say which method hung or what the first
  // two crashes were. Each crash in the window now carries a fixed-value cause.
  describe('crash causes - what a latch says when the worker hung rather than exited', () => {
    it('lists every crash in the window with its cause and the method that did not answer, and tags the newest cause', () => {
      const { policy, clock } = makePolicy();
      policy.recordCrash(null, undefined, {
        cause: 'request_timeout',
        method: 'projects.summaries',
        pendingMethods: ['transcript.usage', 'index.rebuild', 'transcript.usage'],
      });
      clock.advance(4_000);
      policy.recordCrash(null, undefined, { cause: 'request_timeout', method: 'search.conversations' });
      clock.advance(4_000);
      policy.recordCrash(null, undefined, {
        cause: 'request_timeout',
        method: 'projects.summaries',
        pendingMethods: ['summary.candidates'],
      });

      expect(mockReportHandledError).toHaveBeenCalledTimes(1);
      const [error, tags, contexts] = mockReportHandledError.mock.calls[0];
      // The message drives grouping, so it stays exactly what the issue already carries.
      expect((error as Error).message).toBe('kangentic-test-worker worker exited repeatedly (exit code unknown)');
      expect(tags.cause).toBe('request_timeout');
      expect(contexts.utility_process.crashes).toEqual([
        'request_timeout method=projects.summaries pending=transcript.usage(2),index.rebuild',
        'request_timeout method=search.conversations',
        'request_timeout method=projects.summaries pending=summary.candidates',
      ]);
    });

    it('omits pending= when the timed-out call was the only one pending, and omits method= when none is named', () => {
      // The retrieval client passes pendingMethods: [] in the common single-call case.
      const { policy, clock } = makePolicy();
      policy.recordCrash(null, undefined, { cause: 'request_timeout', method: 'projects.summaries', pendingMethods: [] });
      clock.advance(4_000);
      policy.recordCrash(null, undefined, { cause: 'request_timeout', method: 'projects.summaries', pendingMethods: [] });
      clock.advance(4_000);
      policy.recordCrash(null, undefined, { cause: 'request_timeout' });

      const [, , contexts] = mockReportHandledError.mock.calls[0];
      expect(contexts.utility_process.crashes).toEqual([
        'request_timeout method=projects.summaries',
        'request_timeout method=projects.summaries',
        'request_timeout',
      ]);
    });

    it('keeps every context value a primitive or a list of primitives, which is all that survives Sentry\'s depth-3 normalization', () => {
      // Sentry normalizes event.contexts to depth 3: contexts, utility_process, a list, and an
      // object inside that list arrives as the string "[Object]". A crash record as an object
      // would pass every other assertion here and still reach Sentry unreadable.
      const { policy, clock } = makePolicy();
      policy.recordCrash(1, makeStderrSource('boom'));
      clock.advance(4_000);
      policy.recordCrash(null, undefined, { cause: 'ready_timeout' });
      clock.advance(4_000);
      policy.recordCrash(null, undefined, { cause: 'request_timeout', method: 'projects.summaries', pendingMethods: ['index.rebuild'] });

      const [, , contexts] = mockReportHandledError.mock.calls[0];
      const isPrimitive = (value: unknown): boolean => value === null || ['string', 'number', 'boolean'].includes(typeof value);
      for (const value of Object.values(contexts.utility_process as Record<string, unknown>)) {
        const survives = isPrimitive(value) || (Array.isArray(value) && value.every(isPrimitive));
        expect(survives).toBe(true);
      }
    });

    it('lists mixed causes oldest first and tags the latching one', () => {
      const { policy, clock } = makePolicy();
      policy.recordCrash(1);
      clock.advance(4_000);
      policy.recordCrash(null, undefined, { cause: 'ready_timeout' });
      clock.advance(4_000);
      policy.recordCrash(null, undefined, { cause: 'request_timeout', method: 'projects.summaries' });

      const [, tags, contexts] = mockReportHandledError.mock.calls[0];
      expect(tags.cause).toBe('request_timeout');
      expect(contexts.utility_process.crashes).toEqual([
        'exit code=1',
        'ready_timeout',
        'request_timeout method=projects.summaries',
      ]);
    });

    // Sentry DESKTOP-63: twelve ready timeouts could not say whether the worker ever launched,
    // or whether main's own timer was late. The latching crash's answers are tags, and each
    // crash's are on its line, while the issue still groups by service and cause.
    it('carries whether a ready timeout launched and how late its timer fired, on the line and as tags', () => {
      const { policy, clock } = makePolicy();
      policy.recordCrash(null, undefined, { cause: 'ready_timeout', spawned: false, readyTimerLate: 'on_time' });
      clock.advance(4_000);
      policy.recordCrash(1);
      clock.advance(4_000);
      policy.recordCrash(null, undefined, { cause: 'ready_timeout', spawned: true, readyTimerLate: '1-5s' });

      const [error, tags, contexts, fingerprint] = mockReportHandledError.mock.calls[0];
      expect(contexts.utility_process.crashes).toEqual([
        'ready_timeout spawned=no ready_timer_late=on_time',
        'exit code=1',
        'ready_timeout spawned=yes ready_timer_late=1-5s',
      ]);
      expect(tags).toMatchObject({ cause: 'ready_timeout', spawned: 'yes', ready_timer_late: '1-5s' });
      expect(fingerprint).toEqual(['utility-process-latched', 'kangentic-test-worker', 'ready_timeout']);
      expect((error as Error).message).toBe('kangentic-test-worker worker exited repeatedly (exit code unknown)');
    });

    // Sentry DESKTOP-63 on 0.67.0: a timer re-arms once when the worker's own watchdog says the
    // OS did not run it, so a crash line has to say whether a gap came before it.
    it('says on the line whether the worker reported a scheduling gap, before app_nap', () => {
      const { policy, clock } = makePolicy();
      policy.recordCrash(null, undefined, { cause: 'ready_timeout', spawned: true, readyTimerLate: 'on_time', workerNotScheduled: false, appNapActivity: 'unreported' });
      clock.advance(4_000);
      policy.recordCrash(1);
      clock.advance(4_000);
      policy.recordCrash(null, undefined, { cause: 'request_timeout', method: 'projects.summaries', requestTimerLate: 'on_time', workerNotScheduled: true, appNapActivity: 'held' });

      const [, , contexts] = mockReportHandledError.mock.calls[0];
      expect(contexts.utility_process.crashes).toEqual([
        'ready_timeout spawned=yes ready_timer_late=on_time worker_gap=no app_nap=unreported',
        'exit code=1',
        'request_timeout method=projects.summaries request_timer_late=on_time worker_gap=yes app_nap=held',
      ]);
    });

    it('tags a latching ready timeout that never launched as spawned no', () => {
      const { policy, clock } = makePolicy();
      policy.recordCrash(1);
      clock.advance(4_000);
      policy.recordCrash(1);
      clock.advance(4_000);
      policy.recordCrash(null, undefined, { cause: 'ready_timeout', spawned: false, readyTimerLate: 'on_time' });

      const [, tags] = mockReportHandledError.mock.calls[0];
      expect(tags).toMatchObject({ cause: 'ready_timeout', spawned: 'no', ready_timer_late: 'on_time' });
    });

    it('adds neither tag for a crash whose client did not say', () => {
      const { policy, clock } = makePolicy();
      policy.recordCrash(1);
      clock.advance(4_000);
      policy.recordCrash(1);
      clock.advance(4_000);
      policy.recordCrash(null, undefined, { cause: 'ready_timeout' });

      const [, tags, contexts] = mockReportHandledError.mock.calls[0];
      expect(tags).not.toHaveProperty('spawned');
      expect(tags).not.toHaveProperty('ready_timer_late');
      expect(tags).not.toHaveProperty('request_timer_late');
      // A service that holds no App Nap activity says nothing about one.
      expect(contexts.utility_process).not.toHaveProperty('appNapActivity');
      expect(contexts.utility_process.crashes.join(' ')).not.toContain('app_nap=');
    });

    it('reads a crash with no cause as an exit, with or without a code, so an exit never passes for a fork that threw', () => {
      const { policy, clock } = makePolicy();
      policy.recordCrash(137);
      clock.advance(4_000);
      policy.recordCrash(null);
      clock.advance(4_000);
      policy.recordCrash(undefined);

      const [, tags, contexts] = mockReportHandledError.mock.calls[0];
      expect(tags.cause).toBe('exit');
      expect(contexts.utility_process.crashes).toEqual(['exit code=137', 'exit', 'exit']);
      expect(policy.lastCrashDescription).toBe('exited with code unknown');
    });

    it('sends the cause with the analytics event, so a hang no longer counts as a fork failure', () => {
      // Both have no exit code, so both send -1. Before the cause rode along,
      // every retrieval timeout read on the dashboard as a fork that threw.
      const { policy, clock } = makePolicy();
      policy.recordCrash(null, undefined, { cause: 'request_timeout', method: 'projects.summaries' });
      clock.advance(4_000);
      policy.recordCrash(null, undefined, { cause: 'fork_failed' });
      clock.advance(4_000);
      policy.recordCrash(null, undefined, { cause: 'ready_timeout' });

      expect(mockTrackEvent).toHaveBeenCalledTimes(2);
      expect(mockTrackEvent).toHaveBeenNthCalledWith(1, 'utility_worker_crashed', {
        service: 'kangentic-test-worker',
        exitCode: -1,
        cause: 'request_timeout',
        phase: 'first',
      });
      expect(mockTrackEvent).toHaveBeenNthCalledWith(2, 'utility_worker_crashed', {
        service: 'kangentic-test-worker',
        exitCode: -1,
        cause: 'ready_timeout',
        phase: 'latched',
      });
    });

    it('logs a crash with no exit in the in-app words, keeping the suffix the package smoke matches', () => {
      const { policy } = makePolicy({ maxCrashes: 10 });
      policy.recordCrash(null, undefined, { cause: 'request_timeout', method: 'projects.summaries' });
      policy.recordCrash(null, undefined, { cause: 'ready_timeout' });
      policy.recordCrash(null, undefined, { cause: 'fork_failed' });

      const lines = warnSpy.mock.calls.map((call) => String(call[0]));
      expect(lines).toEqual([
        '[utility-process] kangentic-test-worker did not answer projects.summaries in time (crash 1 of 10)',
        '[utility-process] kangentic-test-worker did not start in time (crash 2 of 10)',
        '[utility-process] kangentic-test-worker failed to start (crash 3 of 10)',
      ]);
      for (const line of lines) expect(line).not.toContain('exited with code');
    });

    it('describes the newest crash in the in-app signal by what the worker failed to do, not by a code it never had', () => {
      // The Knowledge Graph used to say "exited with code unknown" for a worker
      // that was killed for hanging.
      const { policy } = makePolicy({ maxCrashes: 10 });
      policy.recordCrash(null, undefined, { cause: 'request_timeout', method: 'projects.summaries' });
      expect(policy.lastCrashDescription).toBe('did not answer projects.summaries in time');

      policy.recordCrash(null, undefined, { cause: 'request_timeout' });
      expect(policy.lastCrashDescription).toBe('did not answer in time');

      policy.recordCrash(null, makeStderrSource('Error: sqlite-vec failed to load'), { cause: 'ready_timeout' });
      expect(policy.lastCrashDescription).toBe('did not start in time: Error: sqlite-vec failed to load');

      policy.recordCrash(null, undefined, { cause: 'fork_failed' });
      // The ready timeout's stderr is still the newest non-empty tail.
      expect(policy.lastCrashDescription).toBe('failed to start: Error: sqlite-vec failed to load');

      policy.reset();
      policy.recordCrash(3);
      expect(policy.lastCrashDescription).toBe('exited with code 3');
    });

    it('says an exit with no code exited with code unknown, since that cause is the only one that claims a code', () => {
      const { policy } = makePolicy({ maxCrashes: 10 });
      policy.recordCrash(null, undefined, { cause: 'exit' });
      expect(policy.lastCrashDescription).toBe('exited with code unknown');

      const lines = warnSpy.mock.calls.map((call) => String(call[0]));
      expect(lines).toEqual([
        '[utility-process] kangentic-test-worker exited with code unknown (crash 1 of 10)',
      ]);
    });

    // DESKTOP-1Q latched on three crashes with one `stderrTail`, so the report could not say
    // which of the three printed its watchdog line. Each entry now carries its own crash's.
    describe('each crash\'s own watchdog line', () => {
      const firstLine = '[retrieval-worker] event loop held 5 s in method:sessions.summaries';
      const thirdLine = '[retrieval-worker] event loop held 5 s in transcript:parse-codex';

      it('says which of three crashes held the loop where, in the order the DESKTOP-1Q latch had them', () => {
        // A worker that never says ready can still print one: the watchdog starts first in initialize().
        const secondLine = '[retrieval-worker] event loop held 5 s in db:checkpoint-tick';
        const { policy, clock } = makePolicy();
        policy.recordCrash(null, makeStderrSource(firstLine), {
          cause: 'request_timeout',
          method: 'sessions.summaries',
          pendingMethods: ['transcript.trailRead', 'db.checkpoint'],
        });
        clock.advance(4_000);
        policy.recordCrash(null, makeStderrSource(secondLine), { cause: 'ready_timeout' });
        clock.advance(4_000);
        policy.recordCrash(null, makeStderrSource(thirdLine), {
          cause: 'request_timeout',
          method: 'transcript.trailRead',
          pendingMethods: ['index.sweep', 'db.checkpoint', 'transcript.trailRead'],
        });

        const [, , contexts] = mockReportHandledError.mock.calls[0];
        expect(contexts.utility_process.crashes).toEqual([
          `request_timeout method=sessions.summaries pending=transcript.trailRead,db.checkpoint watchdog="${firstLine}"`,
          `ready_timeout watchdog="${secondLine}"`,
          `request_timeout method=transcript.trailRead pending=index.sweep,db.checkpoint,transcript.trailRead watchdog="${thirdLine}"`,
        ]);
      });

      it('puts each crash\'s line on its own entry, leaving a crash that printed none alone', () => {
        const { policy, clock } = makePolicy();
        policy.recordCrash(null, makeStderrSource(firstLine), { cause: 'request_timeout', method: 'sessions.summaries' });
        clock.advance(4_000);
        policy.recordCrash(null, makeStderrSource(''), { cause: 'ready_timeout' });
        clock.advance(4_000);
        policy.recordCrash(null, makeStderrSource(thirdLine), { cause: 'request_timeout', method: 'transcript.trailRead' });

        const [, , contexts] = mockReportHandledError.mock.calls[0];
        expect(contexts.utility_process.crashes).toEqual([
          `request_timeout method=sessions.summaries watchdog="${firstLine}"`,
          'ready_timeout',
          `request_timeout method=transcript.trailRead watchdog="${thirdLine}"`,
        ]);
      });

      it('stays on its own crash when a fork that threw, with no stderr to hold, sits between them', () => {
        const { policy, clock } = makePolicy();
        policy.recordCrash(null, makeStderrSource(firstLine), { cause: 'request_timeout', method: 'sessions.summaries' });
        clock.advance(4_000);
        policy.recordCrash(null, undefined, { cause: 'fork_failed' });
        clock.advance(4_000);
        policy.recordCrash(null, makeStderrSource(thirdLine), { cause: 'request_timeout', method: 'transcript.trailRead' });

        const [, , contexts] = mockReportHandledError.mock.calls[0];
        expect(contexts.utility_process.crashes).toEqual([
          `request_timeout method=sessions.summaries watchdog="${firstLine}"`,
          'fork_failed',
          `request_timeout method=transcript.trailRead watchdog="${thirdLine}"`,
        ]);
      });

      it('reads the source at report time, so a line that lands after the crash was recorded is not lost', () => {
        const { policy, clock } = makePolicy();
        const draining = makeStderrSource('');
        policy.recordCrash(null, draining, { cause: 'request_timeout', method: 'sessions.summaries' });
        clock.advance(4_000);
        draining.set(firstLine);
        policy.recordCrash(null, undefined, { cause: 'ready_timeout' });
        clock.advance(4_000);
        policy.recordCrash(null, undefined, { cause: 'ready_timeout' });

        const [, , contexts] = mockReportHandledError.mock.calls[0];
        expect(contexts.utility_process.crashes[0]).toBe(`request_timeout method=sessions.summaries watchdog="${firstLine}"`);
      });

      it('keeps the newest line of a worker that held twice, and no other stderr', () => {
        const { policy, clock } = makePolicy();
        policy.recordCrash(null, makeStderrSource(`${firstLine}\n${thirdLine}\nError: an unrelated line\n`), {
          cause: 'request_timeout',
          method: 'transcript.trailRead',
        });
        clock.advance(4_000);
        policy.recordCrash(1, makeStderrSource('Error: Cannot find module \'sharp\''));
        clock.advance(4_000);
        policy.recordCrash(1);

        const [, , contexts] = mockReportHandledError.mock.calls[0];
        expect(contexts.utility_process.crashes).toEqual([
          `request_timeout method=transcript.trailRead watchdog="${thirdLine}"`,
          'exit code=1',
          'exit code=1',
        ]);
      });
    });

    it('starts a fresh list after the window decays', () => {
      const { policy, clock } = makePolicy({ decayMs: 300_000 });
      for (let index = 0; index < 3; index++) {
        policy.recordCrash(1);
        clock.advance(4_000);
      }
      clock.advance(300_000);
      for (let index = 0; index < 3; index++) {
        policy.recordCrash(null, undefined, { cause: 'ready_timeout' });
        clock.advance(4_000);
      }

      const [, , contexts] = mockReportHandledError.mock.calls[1];
      expect(contexts.utility_process.crashes).toEqual(['ready_timeout', 'ready_timeout', 'ready_timeout']);
    });
  });

  // A worktree folder is `slugify(task title)-<id>` and the home directory names the user, and a
  // worker's stderr holds both. The report runs the stderr and the crash lines through
  // redactEventText, so neither leaves the machine.
  describe('redaction - worker stderr never carries a task title or a home path', () => {
    const WORKTREE_PATH = '/home/dev/work/.kangentic/worktrees/fix-acme-billing-1a2b/src';
    const STDERR = [
      `Error: ENOENT: no such file or directory, open '${WORKTREE_PATH}'`,
      '    at read (/home/dev/notes/todo.txt:1:1)',
      `[retrieval-worker] event loop held 5 s in ${WORKTREE_PATH}`,
    ].join('\n');

    function expectRedacted(contexts: { utility_process: { stderrTail: string; crashes?: string[] } }): void {
      const sent = JSON.stringify(contexts);
      expect(contexts.utility_process.stderrTail).toContain(WORKTREE_FOLDER_PLACEHOLDER);
      expect(sent).not.toContain('acme');
      expect(sent).not.toContain('/home/dev');
    }

    let homedirSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
      // redactEventText reads the machine's home directory by default.
      homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue('/home/dev');
    });

    afterEach(() => {
      homedirSpy.mockRestore();
    });

    it('redacts the latch report\'s stderr tail and its per-crash watchdog lines', () => {
      const { policy, clock } = makePolicy();
      policy.recordCrash(1, makeStderrSource(STDERR));
      clock.advance(4_000);
      policy.recordCrash(1, makeStderrSource(''));
      clock.advance(4_000);
      policy.recordCrash(1, makeStderrSource(''));

      expect(mockReportHandledError).toHaveBeenCalledTimes(1);
      const [, , contexts] = mockReportHandledError.mock.calls[0];
      expectRedacted(contexts);
      // The watchdog text rides in the crash line, which is redacted on its own.
      expect(contexts.utility_process.crashes[0]).toContain('watchdog="');
      expect(contexts.utility_process.crashes[0]).toContain(WORKTREE_FOLDER_PLACEHOLDER);
    });

    it('redacts the first-crash report\'s stderr tail', () => {
      const { policy } = makePolicy({ reportFirstCrash: true });
      policy.recordCrash(1, makeStderrSource(STDERR));

      expect(mockReportHandledError).toHaveBeenCalledTimes(1);
      const [, , contexts] = mockReportHandledError.mock.calls[0];
      expectRedacted(contexts);
    });
  });

  describe('first-crash report - reportFirstCrash', () => {
    it('sends nothing on the first crash unless the service asked', () => {
      const { policy } = makePolicy();
      policy.recordCrash(1);
      expect(mockReportHandledError).not.toHaveBeenCalled();
    });

    it('reports the first crash once, under its own fingerprint, and the latch separately', () => {
      const { policy, clock } = makePolicy({ reportFirstCrash: true });
      policy.recordCrash(1);
      expect(mockReportHandledError).toHaveBeenCalledTimes(1);
      const [error, tags, , fingerprint] = mockReportHandledError.mock.calls[0];
      expect((error as Error).message).toBe('kangentic-test-worker worker exited (exit code 1)');
      expect(tags).toMatchObject({ phase: 'first', crashCount: '1' });
      expect(fingerprint).toEqual(['utility-process-first-crash', 'kangentic-test-worker', 'exit']);

      clock.advance(4_000);
      policy.recordCrash(1);
      // The second crash is neither the first nor the latch.
      expect(mockReportHandledError).toHaveBeenCalledTimes(1);

      clock.advance(4_000);
      policy.recordCrash(1);
      expect(mockReportHandledError).toHaveBeenCalledTimes(2);
      expect(mockReportHandledError.mock.calls[1][3]).toEqual(['utility-process-latched', 'kangentic-test-worker', 'exit']);
    });

    it('sends one report, the latch\'s, when the first crash is also the one that latches', () => {
      const { policy } = makePolicy({ reportFirstCrash: true, maxCrashes: 1 });
      policy.recordCrash(1);

      expect(mockReportHandledError).toHaveBeenCalledTimes(1);
      const [error, tags, , fingerprint] = mockReportHandledError.mock.calls[0];
      expect((error as Error).message).toContain('exited repeatedly');
      expect(tags).not.toHaveProperty('phase');
      expect(fingerprint).toEqual(['utility-process-latched', 'kangentic-test-worker', 'exit']);
    });

    it('sends the latch again after a decay, never a first-crash report, when the first crash latched', () => {
      const { policy, clock } = makePolicy({ reportFirstCrash: true, maxCrashes: 1 });
      policy.recordCrash(1);
      clock.advance(300_000);
      policy.recordCrash(1);
      const fingerprints = mockReportHandledError.mock.calls.map((call) => call[3][0]);
      expect(fingerprints).toEqual(['utility-process-latched', 'utility-process-latched']);
    });

    it('reports a second service\'s first crash separately from the first service\'s', () => {
      const first = makePolicy({ reportFirstCrash: true });
      first.policy.recordCrash(1);
      const second = makePolicy({ reportFirstCrash: true, service: 'kangentic-other-worker' });
      second.policy.recordCrash(1);
      // The same service again is the same run: already reported.
      const repeat = makePolicy({ reportFirstCrash: true });
      repeat.policy.recordCrash(1);

      expect(mockReportHandledError).toHaveBeenCalledTimes(2);
      expect(mockReportHandledError.mock.calls.map((call) => call[3])).toEqual([
        ['utility-process-first-crash', 'kangentic-test-worker', 'exit'],
        ['utility-process-first-crash', 'kangentic-other-worker', 'exit'],
      ]);
    });
  });

  describe('reset', () => {
    it('forgets the crash history and re-arms reporting', () => {
      const { policy, clock } = makePolicy();
      for (let index = 0; index < 3; index++) {
        policy.recordCrash(1);
        clock.advance(4_000);
      }
      expect(policy.exhausted).toBe(true);

      policy.reset();

      expect(policy.exhausted).toBe(false);
      expect(policy.maySpawn()).toBe(true);
    });
  });

  describe('stderr capture - what turns "exit code 1" into a diagnosis', () => {
    // DESKTOP-H: fourteen reports of `kangentic-embeddings worker exited
    // repeatedly (exit code 1)` and not one of them could say why, because the
    // worker's stderr was inherited into a GUI process with no console. The
    // tail now rides along as a Sentry CONTEXT (content), while the tags,
    // which drive grouping, stay exactly as they were.
    it('attaches the newest non-empty stderr to the latch report as a context, leaving the tags untouched', () => {
      const { policy, clock } = makePolicy();
      policy.recordCrash(1, makeStderrSource("Error: Cannot find module 'sharp'"));
      clock.advance(4_000);
      policy.recordCrash(1, makeStderrSource(''));
      clock.advance(4_000);
      policy.recordCrash(1, makeStderrSource(''));

      expect(mockReportHandledError).toHaveBeenCalledTimes(1);
      const [, tags, contexts] = mockReportHandledError.mock.calls[0];
      expect(tags).toEqual({
        source: 'utility_process',
        service: 'kangentic-test-worker',
        exitCode: '1',
        crashCount: '3',
        cause: 'exit',
      });
      expect(contexts).toEqual({
        utility_process: {
          service: 'kangentic-test-worker',
          exitCode: 1,
          crashCount: 3,
          stderrTail: "Error: Cannot find module 'sharp'",
          crashes: ['exit code=1', 'exit code=1', 'exit code=1'],
        },
      });
    });

    it('reads the tail at report time, so bytes that land after the exit event still reach the report', () => {
      // UtilityProcess has no 'close' event; its stderr pipe can still be
      // draining when 'exit' fires. The latch report comes two backoffs later,
      // so reading the source THEN, not at recordCrash, is what makes the
      // capture race-free.
      const { policy, clock } = makePolicy();
      const lateSource = makeStderrSource('');
      policy.recordCrash(1, lateSource);
      clock.advance(4_000);
      lateSource.set('late text');
      policy.recordCrash(1, makeStderrSource(''));
      clock.advance(4_000);
      policy.recordCrash(1, makeStderrSource(''));

      const [, , contexts] = mockReportHandledError.mock.calls[0];
      expect(contexts.utility_process.stderrTail).toBe('late text');
    });

    it('reports a placeholder when no tail was ever captured (the fork-failure path)', () => {
      const { policy, clock } = makePolicy();
      for (let index = 0; index < 3; index++) {
        policy.recordCrash(null, undefined, { cause: 'fork_failed' });
        clock.advance(4_000);
      }

      const [, , contexts] = mockReportHandledError.mock.calls[0];
      expect(contexts.utility_process).toEqual({
        service: 'kangentic-test-worker',
        exitCode: null,
        crashCount: 3,
        stderrTail: '(no stderr captured)',
        crashes: ['fork_failed', 'fork_failed', 'fork_failed'],
      });
    });

    it('logs every crash with its stderr to console.warn, so the project log has the text even with reporting off', () => {
      const { policy } = makePolicy();
      policy.recordCrash(9, makeStderrSource('boom'));

      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('kangentic-test-worker exited with code 9'),
        expect.stringContaining('boom'),
      );
    });

    it('describes the newest crash for the in-app signal, and forgets it on reset', () => {
      const { policy } = makePolicy();
      expect(policy.lastCrashDescription).toBeNull();

      policy.recordCrash(
        1,
        makeStderrSource("node:internal/modules/cjs/loader:1228\n  throw err;\n\nError: Cannot find module 'sharp'\nRequire stack:"),
      );
      expect(policy.lastCrashDescription).toBe("exited with code 1: Error: Cannot find module 'sharp'");

      policy.reset();
      expect(policy.lastCrashDescription).toBeNull();
    });

    it('drops the description once the quiet window has decayed, along with the count', () => {
      const { policy, clock } = makePolicy({ decayMs: 60_000 });
      policy.recordCrash(1, makeStderrSource('Error: boom'));
      clock.advance(60_000);

      expect(policy.lastCrashDescription).toBeNull();
    });

    it('describes a crash with no stderr by its exit code alone', () => {
      const { policy } = makePolicy();
      policy.recordCrash(137);
      expect(policy.lastCrashDescription).toBe('exited with code 137');
    });
  });

  // Electron 44.5.0 drains a utility process's stderr after `exit` (electron/electron#54278), so
  // the dying exception can land a few milliseconds after recordCrash ran. Logging at once printed
  // "(no stderr captured)" for exactly the crash whose text was on its way.
  describe('waiting for the dying worker\'s stderr to drain', () => {
    function attachedTail(): { tail: StderrTail; stream: EventEmitter } {
      const stream = new EventEmitter();
      const tail = new StderrTail(8 * 1024, '/home/dev', false);
      captureWorkerStderr({ stderr: stream as unknown as NodeJS.ReadableStream }, tail, false);
      return { tail, stream };
    }

    async function flushMicrotasks(): Promise<void> {
      for (let index = 0; index < 5; index++) await Promise.resolve();
    }

    it('logs the text that arrives after the exit, once the pipe ends', async () => {
      const { policy } = makePolicy();
      const { tail, stream } = attachedTail();

      policy.recordCrash(1, tail);
      expect(warnSpy).not.toHaveBeenCalled();

      stream.emit('data', "Error: Cannot find module 'sharp'\n");
      stream.emit('end');
      await flushMicrotasks();

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalledWith(
        expect.stringContaining('kangentic-test-worker exited with code 1 (crash 1 of 3)'),
        expect.stringContaining("Cannot find module 'sharp'"),
      );
    });

    it('keeps counting, backoff and telemetry synchronous while the log waits', async () => {
      const { policy } = makePolicy();
      const { tail, stream } = attachedTail();

      policy.recordCrash(1, tail);

      expect(warnSpy).not.toHaveBeenCalled();
      expect(policy.maySpawn()).toBe(false);
      expect(policy.lastCrashDescription).toBe('exited with code 1');
      expect(mockTrackEvent).toHaveBeenCalledWith('utility_worker_crashed', {
        service: 'kangentic-test-worker',
        exitCode: 1,
        cause: 'exit',
        phase: 'first',
      });

      // End the pipe so the pending log does not outlive this test.
      stream.emit('end');
      await flushMicrotasks();
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it('logs at the bound when the pipe never ends', async () => {
      vi.useFakeTimers();
      try {
        const { policy } = makePolicy();
        const { tail } = attachedTail();

        policy.recordCrash(1, tail);
        await vi.advanceTimersByTimeAsync(STDERR_DRAIN_BOUND_MS - 1);
        expect(warnSpy).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(1);
        expect(warnSpy).toHaveBeenCalledTimes(1);
        expect(warnSpy).toHaveBeenCalledWith(expect.any(String), '(no stderr captured)');
      } finally {
        vi.useRealTimers();
      }
    });

    it('decides the latch at once, and sends the report with the late text once the pipe ends', async () => {
      const { policy, clock } = makePolicy();
      policy.recordCrash(1, makeStderrSource(''));
      clock.advance(4_000);
      policy.recordCrash(1, makeStderrSource(''));
      clock.advance(4_000);
      const { tail, stream } = attachedTail();
      policy.recordCrash(137, tail);

      // The latch is decided now: the subsystem is exhausted and usage analytics already has it.
      expect(policy.exhausted).toBe(true);
      expect(mockTrackEvent).toHaveBeenLastCalledWith('utility_worker_crashed', {
        service: 'kangentic-test-worker',
        exitCode: 137,
        cause: 'exit',
        phase: 'latched',
      });
      expect(mockReportHandledError).not.toHaveBeenCalled();

      stream.emit('data', 'Fatal: out of memory in onnxruntime\n');
      stream.emit('end');
      await flushMicrotasks();

      expect(mockReportHandledError).toHaveBeenCalledTimes(1);
      const [, tags, contexts] = mockReportHandledError.mock.calls[0];
      expect(tags.crashCount).toBe('3');
      expect(contexts.utility_process.stderrTail).toBe('Fatal: out of memory in onnxruntime');

      // A crash after the latch still waits, and still does not re-report.
      const next = attachedTail();
      policy.recordCrash(137, next.tail);
      next.stream.emit('end');
      await flushMicrotasks();
      expect(mockReportHandledError).toHaveBeenCalledTimes(1);
    });

    it('labels each deferred log line with the crash number from when it was recorded, not the count at emit time', async () => {
      // Fake timers, deliberately: nothing may reach the 500 ms bound while two
      // crashes are pending, or a slow run would release the first waiter early
      // and let a regression pass. Promises are not faked, so the drain still
      // resolves through the microtask queue.
      vi.useFakeTimers();
      try {
        const { policy, clock } = makePolicy();
        const first = attachedTail();
        const second = attachedTail();

        policy.recordCrash(1, first.tail);
        clock.advance(1_000);
        // The second crash lands while the first one's pipe is still open, so
        // the policy's live count is 2 by the time the first line is printed.
        policy.recordCrash(1, second.tail);
        // Both crashes took the deferred path: nothing has been logged yet.
        expect(warnSpy).not.toHaveBeenCalled();

        first.stream.emit('data', 'first crash text\n');
        first.stream.emit('end');
        await flushMicrotasks();

        expect(warnSpy).toHaveBeenCalledTimes(1);
        const [firstLine] = warnSpy.mock.calls[0] as [string, string];
        expect(firstLine).toContain('(crash 1 of 3)');
        expect(firstLine).not.toContain('(crash 2 of 3)');

        second.stream.emit('data', 'second crash text\n');
        second.stream.emit('end');
        await flushMicrotasks();

        expect(warnSpy).toHaveBeenCalledTimes(2);
        const [secondLine] = warnSpy.mock.calls[1] as [string, string];
        expect(secondLine).toContain('(crash 2 of 3)');
      } finally {
        vi.useRealTimers();
      }
    });

    it('reports the latching crash as crash 3 even when a later crash is recorded before its pipe ends', async () => {
      // Same fake-timer reasoning as above. recordCrash has no exhausted guard,
      // so a crash after the latch is a real input (the test just before this
      // one records one), and it moves the live count past the cap while the
      // latching crash's report is still waiting.
      vi.useFakeTimers();
      try {
        const { policy, clock } = makePolicy();
        policy.recordCrash(1, makeStderrSource(''));
        clock.advance(4_000);
        policy.recordCrash(1, makeStderrSource(''));
        clock.advance(4_000);
        const latching = attachedTail();
        policy.recordCrash(137, latching.tail);
        clock.advance(1_000);
        const afterLatch = attachedTail();
        policy.recordCrash(null, afterLatch.tail, { cause: 'request_timeout', method: 'projects.summaries' });

        // The latch was decided at crash 3 and the report is held for its pipe.
        expect(policy.exhausted).toBe(true);
        expect(mockReportHandledError).not.toHaveBeenCalled();

        latching.stream.emit('data', 'Fatal: out of memory in onnxruntime\n');
        latching.stream.emit('end');
        await flushMicrotasks();

        expect(mockReportHandledError).toHaveBeenCalledTimes(1);
        const [, tags, contexts] = mockReportHandledError.mock.calls[0];
        expect(tags.crashCount).toBe('3');
        expect(contexts.utility_process.crashCount).toBe(3);
        // The crash list and cause are the latch's too, not the later crash's: it is a timeout,
        // and the bounded list would otherwise have shifted it in and the first crash out.
        expect(tags.cause).toBe('exit');
        expect(contexts.utility_process.crashes).toEqual(['exit code=1', 'exit code=1', 'exit code=137']);

        // The crash after the latch finishes draining and still does not re-report.
        afterLatch.stream.emit('end');
        await flushMicrotasks();
        expect(mockReportHandledError).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });

    it('logs to console.error, and leaks no unhandled rejection, when the deferred emit throws', async () => {
      // Real timers are fine here: whether the pipe ends or the bound releases
      // the waiter, the same emit runs and throws, so the outcome is identical.
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const unhandledReasons: unknown[] = [];
      const recordUnhandled = (reason: unknown): void => {
        unhandledReasons.push(reason);
      };
      process.on('unhandledRejection', recordUnhandled);
      try {
        const reportFailure = new Error('error reporting transport is down');
        mockReportHandledError.mockImplementationOnce(() => {
          throw reportFailure;
        });

        const { policy, clock } = makePolicy();
        policy.recordCrash(1, makeStderrSource(''));
        clock.advance(4_000);
        policy.recordCrash(1, makeStderrSource(''));
        clock.advance(4_000);
        const { tail, stream } = attachedTail();
        policy.recordCrash(137, tail);

        // The latch report is deferred behind the open pipe, so nothing threw yet.
        expect(mockReportHandledError).not.toHaveBeenCalled();
        expect(errorSpy).not.toHaveBeenCalled();

        stream.emit('data', 'Fatal: out of memory in onnxruntime\n');
        stream.emit('end');
        await flushMicrotasks();

        expect(mockReportHandledError).toHaveBeenCalledTimes(1);
        expect(errorSpy).toHaveBeenCalledTimes(1);
        expect(errorSpy).toHaveBeenCalledWith(
          '[utility-process] could not log a worker crash:',
          reportFailure,
        );

        // Node raises 'unhandledRejection' only once the microtask queue has
        // drained, which the awaits above never allow. A macrotask boundary
        // makes the empty-list assertion below mean something.
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(unhandledReasons).toEqual([]);
      } finally {
        process.off('unhandledRejection', recordUnhandled);
        errorSpy.mockRestore();
        // clearAllMocks in beforeEach does not drop an unconsumed once-implementation.
        mockReportHandledError.mockReset();
      }
    });
  });

  // DESKTOP-38: a native module that cannot load (a DLL the machine lacks) fails the same way
  // on every fork, so the decay window only re-forked a worker that could never start.
  describe('a native module that cannot load (latchOnLoadFailure)', () => {
    const DLOPEN_STDERR =
      'Error: The specified module could not be found.\n' +
      '\\\\?\\C:\\Users\\dev\\app.asar.unpacked\\node_modules\\onnxruntime-node\\bin\\napi-v6\\win32\\x64\\onnxruntime_binding.node\n' +
      "    at Object..node (node:internal/modules/cjs/loader:1921:18) {\n  code: 'ERR_DLOPEN_FAILED'\n}";

    it('stops spawning after one crash, holds through the decay window and a new policy, and reports once', () => {
      const { policy, clock } = makePolicy({ latchOnLoadFailure: true });
      policy.recordCrash(1, makeStderrSource(DLOPEN_STDERR));

      expect(policy.loadFailed).toBe(true);
      expect(policy.exhausted).toBe(true);
      expect(policy.maySpawn()).toBe(false);
      clock.advance(10 * 300_000);
      expect(policy.maySpawn()).toBe(false);
      expect(policy.lastCrashDescription).toBe('exited with code 1: Error: The specified module could not be found.');

      // The embed engine rebuilds its client, and so its policy, on a model change.
      const { policy: rebuilt } = makePolicy({ latchOnLoadFailure: true });
      expect(rebuilt.maySpawn()).toBe(false);
      expect(rebuilt.lastCrashDescription).toBe('exited with code 1: Error: The specified module could not be found.');

      expect(mockReportHandledError).toHaveBeenCalledTimes(1);
      const [error, tags, , fingerprint] = mockReportHandledError.mock.calls[0];
      expect((error as Error).message).toBe('kangentic-test-worker worker could not load a native module (ERR_DLOPEN_FAILED)');
      expect(tags).toMatchObject({ source: 'utility_process', service: 'kangentic-test-worker', code: 'ERR_DLOPEN_FAILED' });
      expect(fingerprint).toEqual(['handled-env', 'utility-process-load-failed', 'kangentic-test-worker', 'ERR_DLOPEN_FAILED']);
      expect(mockTrackEvent.mock.calls.map(([, properties]) => (properties as { phase: string }).phase)).toEqual(['first', 'latched']);
    });

    it('reads stderr that lands after the crash was recorded', () => {
      const { policy } = makePolicy({ latchOnLoadFailure: true });
      const stderr = makeStderrSource('');
      policy.recordCrash(1, stderr);
      expect(policy.exhausted).toBe(false);
      stderr.set(DLOPEN_STDERR);
      expect(policy.exhausted).toBe(true);
    });

    it('leaves any other crash to the backoff and decay', () => {
      const { policy, clock } = makePolicy({ latchOnLoadFailure: true });
      policy.recordCrash(1, makeStderrSource("Error: Cannot find module 'sharp'"));
      expect(policy.loadFailed).toBe(false);
      clock.advance(1_000);
      expect(policy.maySpawn()).toBe(true);
    });

    it('does nothing for a service that did not ask', () => {
      const { policy, clock } = makePolicy();
      policy.recordCrash(1, makeStderrSource(DLOPEN_STDERR));
      expect(policy.loadFailed).toBe(false);
      clock.advance(1_000);
      expect(policy.maySpawn()).toBe(true);
      expect(mockReportHandledError).not.toHaveBeenCalled();
    });

    // Red-green: drop the `return` after reportLoadFailure and the first-crash report fires as well.
    it('reports a load failure instead of the first crash for a service that asked for both', () => {
      const { policy } = makePolicy({ latchOnLoadFailure: true, reportFirstCrash: true });
      policy.recordCrash(1, makeStderrSource(DLOPEN_STDERR));

      expect(mockReportHandledError).toHaveBeenCalledTimes(1);
      const fingerprints = mockReportHandledError.mock.calls.map((call) => call[3]);
      expect(fingerprints[0]).toEqual(['handled-env', 'utility-process-load-failed', 'kangentic-test-worker', 'ERR_DLOPEN_FAILED']);
      expect(fingerprints).not.toContainEqual(expect.arrayContaining(['utility-process-first-crash']));
    });

    // Red-green: remove the loadFailed early return and the cap's latch report fires too.
    it('reports a load failure that is also the cap once, with no latch report', () => {
      const { policy } = makePolicy({ latchOnLoadFailure: true, maxCrashes: 1 });
      policy.recordCrash(1, makeStderrSource(DLOPEN_STDERR));

      expect(mockReportHandledError).toHaveBeenCalledTimes(1);
      const fingerprints = mockReportHandledError.mock.calls.map((call) => call[3]);
      expect(fingerprints[0][0]).toBe('handled-env');
      expect(fingerprints).not.toContainEqual(expect.arrayContaining(['utility-process-latched']));
    });

    // Red-green: make reset() clear the module-level load failure and maySpawn() turns true.
    it('keeps a load failure through reset()', () => {
      const { policy } = makePolicy({ latchOnLoadFailure: true });
      policy.recordCrash(1, makeStderrSource(DLOPEN_STDERR));
      expect(policy.loadFailed).toBe(true);

      policy.reset();

      expect(policy.maySpawn()).toBe(false);
      expect(policy.loadFailed).toBe(true);
    });

    // Red-green: report only from the crash's emit closure (not at the latch) and the count is 0.
    it('reports stderr that lands after the drain bound, when the latch is first read', async () => {
      const { policy } = makePolicy({ latchOnLoadFailure: true });
      let text = '';
      let release: () => void = () => {};
      const drained = new Promise<void>((resolve) => {
        release = resolve;
      });
      policy.recordCrash(1, { snapshot: () => text, whenDrained: () => drained });
      release();
      await drained;
      // emit ran against an empty snapshot, so nothing is latched or reported yet.
      expect(mockReportHandledError).not.toHaveBeenCalled();

      text = DLOPEN_STDERR;

      expect(policy.maySpawn()).toBe(false);
      expect(mockReportHandledError).toHaveBeenCalledTimes(1);
      expect(mockReportHandledError.mock.calls[0][3]).toEqual(
        ['handled-env', 'utility-process-load-failed', 'kangentic-test-worker', 'ERR_DLOPEN_FAILED'],
      );
      expect(mockTrackEvent.mock.calls.map(([, properties]) => (properties as { phase: string }).phase)).toContain('latched');
    });

    // Red-green: drop latchIfLoadFailed's loadFailures.has(service) early return and the second crash or rebuilt policy reports again.
    it('reports a load failure once per service per run, across crashes and rebuilt policies', () => {
      const { policy } = makePolicy({ latchOnLoadFailure: true });
      policy.recordCrash(1, makeStderrSource(DLOPEN_STDERR));
      expect(policy.loadFailed).toBe(true);

      policy.recordCrash(1, makeStderrSource(DLOPEN_STDERR));
      const { policy: rebuilt } = makePolicy({ latchOnLoadFailure: true });
      rebuilt.recordCrash(1, makeStderrSource(DLOPEN_STDERR));
      expect(rebuilt.loadFailed).toBe(true);

      expect(mockReportHandledError).toHaveBeenCalledTimes(1);
      const latchedEvents = mockTrackEvent.mock.calls.filter(([, properties]) => (properties as { phase: string }).phase === 'latched');
      expect(latchedEvents).toHaveLength(1);
    });

    // Red-green: make the loadFailed getter return loadFailures.has(service) alone and the plain policy reads true.
    it('leaves a policy that did not opt in alone when another policy for the service latched', () => {
      const { policy: optedIn } = makePolicy({ latchOnLoadFailure: true });
      optedIn.recordCrash(1, makeStderrSource(DLOPEN_STDERR));
      expect(optedIn.loadFailed).toBe(true);

      const { policy: plain } = makePolicy();

      expect(plain.loadFailed).toBe(false);
      expect(plain.exhausted).toBe(false);
      expect(plain.maySpawn()).toBe(true);
    });

    // Red-green: rename a tag or add a key to the context and the exact comparison fails.
    it('keeps the exact tags and context keys of the load-failure report', () => {
      const { policy } = makePolicy({ latchOnLoadFailure: true });
      policy.recordCrash(1, makeStderrSource(DLOPEN_STDERR));

      const [, tags, contexts] = mockReportHandledError.mock.calls[0];
      expect(tags).toEqual({
        source: 'utility_process',
        service: 'kangentic-test-worker',
        exitCode: '1',
        crashCount: '1',
        cause: 'exit',
        code: 'ERR_DLOPEN_FAILED',
      });
      expect(Object.keys((contexts as { utility_process: object }).utility_process).sort())
        .toEqual(['crashCount', 'exitCode', 'service', 'stderrTail']);
    });
  });
});
