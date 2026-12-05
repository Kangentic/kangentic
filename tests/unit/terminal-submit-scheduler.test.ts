/**
 * Unit tests for src/main/transition-engine/terminal-submit-scheduler.ts.
 *
 * `TerminalSubmitScheduler` adds task-keyed lifecycle on top of
 * `TerminalSubmit.submitKeystrokes`. Its responsibilities:
 *
 *   1. Existing session, immediate mode: deliver now. If a burst is in flight,
 *      the new request QUEUES behind it - nothing is dropped.
 *   2. Existing session, deferred mode: hold until the agent's current turn
 *      genuinely completes, then deliver.
 *   3. Freshly spawned / queued: wait until the CLI can take keys (thinking
 *      or idle on a fresh spawn; idle after a queued session starts), with a
 *      30s fallback and a hard timeout that starts only once it is running.
 *   4. Cancel: tears down listeners and timers AND aborts an in-flight burst.
 *   5. Report a definite outcome for every scheduled burst, escalating a
 *      confirmed failure to a restart-with-prompt.
 *
 * The byte-pushing path (write order, prompt-state policy, verification) is
 * tested in `terminal-submit.test.ts`. These tests focus on scheduling
 * decisions, lifecycle, and reporting.
 */
import { describe, it, expect, vi, beforeEach, afterEach, type Mock } from 'vitest';
import { EventEmitter } from 'node:events';
import {
  TerminalSubmitScheduler,
  type InjectionReport,
} from '../../src/main/transition-engine/terminal-submit-scheduler';
import type {
  InjectionCommand,
  SubmitKeystrokesOptions,
  SubmitKeystrokesResult,
  TerminalSubmit,
} from '../../src/main/pty/terminal-submit';
import type { ActivityState } from '../../src/shared/types';

/** Build a plain unverifiable command, the common case in these tests. */
function plain(text: string): InjectionCommand {
  return { text, verify: 'none' };
}

class MockSessionManager extends EventEmitter {
  registry = new Map<string, { status: string }>();
  activity: Record<string, ActivityState> = {};
  drafts = new Map<string, string>();

  getSession(id: string): { status: string } | undefined {
    return this.registry.get(id);
  }

  getActivityCache(): Record<string, ActivityState> {
    return this.activity;
  }

  getPendingDraft(id: string): string | null {
    return this.drafts.get(id) ?? null;
  }

  readPendingDraft(id: string): Promise<string | null> {
    return Promise.resolve(this.getPendingDraft(id));
  }

  emitActivity(id: string, state: ActivityState): void {
    this.activity[id] = state;
    this.emit('activity', id, state);
  }

  emitSessionChanged(id: string, session: { status: string }): void {
    this.emit('session-changed', id, session);
  }

  emitExit(id: string): void {
    this.emit('exit', id);
  }

  emitOutput(id: string): void {
    this.emit('output-seen', id);
    this.emit('data-tap', id, 'x');
  }

  subscribeDataTap(): () => void {
    return () => undefined;
  }

  /** Sessions whose agent has not launched yet (`isAgentLaunching`). */
  launching = new Set<string>();
  launchWaits: Array<{ id: string; timeoutMs: number; resolve: (launched: boolean) => void }> = [];

  isAgentLaunching(id: string): boolean {
    return this.launching.has(id);
  }

  awaitAgentLaunched(id: string, timeoutMs: number, signal?: AbortSignal): Promise<boolean> {
    if (!this.launching.has(id)) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      this.launchWaits.push({ id, timeoutMs, resolve });
      signal?.addEventListener('abort', () => resolve(false), { once: true });
    });
  }

  /** The agent launched (true) or the wait gave up (false: a timeout or an exit). */
  finishLaunch(id: string, launched = true): void {
    if (launched) this.launching.delete(id);
    for (const wait of this.launchWaits.filter((entry) => entry.id === id)) wait.resolve(launched);
    this.launchWaits = this.launchWaits.filter((entry) => entry.id !== id);
  }
}

class MockTerminalSubmit {
  /** Each call captures the args and a controllable resolve / abort hook. */
  calls: Array<{
    sessionId: string;
    commands: readonly (string | InjectionCommand)[];
    opts: SubmitKeystrokesOptions;
    resolve: (result: SubmitKeystrokesResult) => void;
    aborted: boolean;
    /** Tracked so `finishLatest` advances instead of re-resolving call 0. */
    settled: boolean;
  }> = [];

  /** Result handed to the next resolved call. */
  nextResult: SubmitKeystrokesResult = {
    outcome: 'unconfirmed',
    unconfirmedCommands: [],
    deliveries: [],
    discardedDraft: null,
    interruptedTurn: false,
  };

  submitKeystrokes(
    sessionId: string,
    commands: readonly (string | InjectionCommand)[],
    opts: SubmitKeystrokesOptions,
  ): Promise<SubmitKeystrokesResult> {
    return new Promise<SubmitKeystrokesResult>((resolve) => {
      const call = { sessionId, commands, opts, resolve, aborted: false, settled: false };
      this.calls.push(call);
      if (opts.signal) {
        if (opts.signal.aborted) {
          call.aborted = true;
          call.settled = true;
          resolve({ ...this.nextResult, outcome: 'aborted' });
          return;
        }
        opts.signal.addEventListener('abort', () => {
          call.aborted = true;
          call.settled = true;
          resolve({ ...this.nextResult, outcome: 'aborted' });
        });
      }
    });
  }

  /** Resolve the oldest still-pending call - simulates a delivery finishing. */
  finishLatest(result?: Partial<SubmitKeystrokesResult>): void {
    const pending = this.calls.find((call) => !call.settled);
    if (!pending) return;
    pending.settled = true;
    pending.resolve({ ...this.nextResult, ...result });
  }

  /** Text of the commands a call received, for readable assertions. */
  static texts(call: { commands: readonly (string | InjectionCommand)[] }): string[] {
    return call.commands.map((entry) => (typeof entry === 'string' ? entry : entry.text));
  }

  submitContent = vi.fn();
}

async function tick(): Promise<void> {
  await Promise.resolve();
  await Promise.resolve();
  await Promise.resolve();
}

describe('TerminalSubmitScheduler', () => {
  let sessionManager: MockSessionManager;
  let terminalSubmit: MockTerminalSubmit;
  let scheduler: TerminalSubmitScheduler;

  beforeEach(() => {
    vi.useFakeTimers();
    sessionManager = new MockSessionManager();
    terminalSubmit = new MockTerminalSubmit();
    scheduler = new TerminalSubmitScheduler(
      sessionManager as never,
      terminalSubmit as unknown as TerminalSubmit,
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    sessionManager.removeAllListeners();
  });

  describe('existing session (immediate delivery)', () => {
    it('delivers a single command immediately', async () => {
      sessionManager.registry.set('s1', { status: 'running' });

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/test')]);
      await tick();

      expect(terminalSubmit.calls).toHaveLength(1);
      expect(terminalSubmit.calls[0].sessionId).toBe('s1');
      expect(MockTerminalSubmit.texts(terminalSubmit.calls[0])).toEqual(['/test']);
    });

    it('delivers a chained sequence in one call', async () => {
      sessionManager.registry.set('s1', { status: 'running' });

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/model opus'), plain('/effort high')]);
      await tick();

      expect(terminalSubmit.calls).toHaveLength(1);
      expect(MockTerminalSubmit.texts(terminalSubmit.calls[0])).toEqual(['/model opus', '/effort high']);
    });

    it('forwards the verifier and the session draft', async () => {
      sessionManager.registry.set('s1', { status: 'running' });
      sessionManager.drafts.set('s1', 'instead can we');
      const verifier = vi.fn();

      scheduler.scheduleKeystrokes('task-1', 's1', [
        { text: '/effort high', verify: 'command-match' },
        { text: '/code-review', verify: 'submitted' },
      ], { verifier });
      await tick();

      expect(terminalSubmit.calls[0].opts.verifier).toBe(verifier);
      expect(terminalSubmit.calls[0].opts.pendingDraft).toBe('instead can we');
    });

    it('flags an interrupted turn when the agent is thinking', async () => {
      sessionManager.registry.set('s1', { status: 'running' });
      sessionManager.activity.s1 = 'thinking';

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/test')]);
      await tick();

      expect(terminalSubmit.calls[0].opts.interruptingTurn).toBe(true);
    });
  });

  // An exit row's message reached a session two seconds after its column
  // spawned it: the caller did not flag it fresh, so the burst was typed into
  // the shell 1.4 s before the CLI started, and could never be confirmed.
  describe('existing session whose agent is still starting', () => {
    it('holds the burst until the agent has launched, then types it once', async () => {
      sessionManager.registry.set('s1', { status: 'running' });
      sessionManager.launching.add('s1');

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('Signed off')]);
      await tick();
      // Red: the burst was typed at once, into a shell with no agent.
      expect(terminalSubmit.calls).toHaveLength(0);
      expect(scheduler.hasPending('task-1')).toBe(true);

      sessionManager.finishLaunch('s1');
      await tick();
      expect(terminalSubmit.calls).toHaveLength(1);
      expect(MockTerminalSubmit.texts(terminalSubmit.calls[0])).toEqual(['Signed off']);
    });

    it('queues a later burst behind the held one and cancels neither', async () => {
      sessionManager.registry.set('s1', { status: 'running' });
      sessionManager.launching.add('s1');
      const outcomes: InjectionReport[] = [];
      const onOutcome = (report: InjectionReport): void => { outcomes.push(report); };

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/first')], { onOutcome });
      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/second')], { onOutcome });
      await tick();
      expect(terminalSubmit.calls).toHaveLength(0);

      sessionManager.finishLaunch('s1');
      await tick();
      terminalSubmit.finishLatest();
      await tick();
      terminalSubmit.finishLatest();
      await tick();

      expect(terminalSubmit.calls.map((call) => MockTerminalSubmit.texts(call)[0])).toEqual(['/first', '/second']);
      expect(outcomes.map((report) => report.outcome)).toEqual(['unconfirmed', 'unconfirmed']);
    });

    it('reports a burst whose agent never launched as failed, with nothing typed', async () => {
      sessionManager.registry.set('s1', { status: 'running' });
      sessionManager.launching.add('s1');
      const onOutcome = vi.fn();

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('Signed off')], { onOutcome, timeoutMs: 5_000 });
      await tick();
      expect(sessionManager.launchWaits[0].timeoutMs).toBe(5_000);
      sessionManager.finishLaunch('s1', false);
      await tick();

      expect(terminalSubmit.calls).toHaveLength(0);
      expect(onOutcome).toHaveBeenCalledTimes(1);
      expect(onOutcome.mock.calls[0][0]).toMatchObject({
        outcome: 'failed',
        textReachedAgent: false,
        reason: 'The agent had not started, so the message was not sent.',
      });
      expect(scheduler.hasPending('task-1')).toBe(false);
    });

    it('reports a burst whose session exited during the wait as failed, with nothing typed', async () => {
      sessionManager.registry.set('s1', { status: 'running' });
      sessionManager.launching.add('s1');
      const onOutcome = vi.fn();

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('Signed off')], { onOutcome });
      await tick();
      sessionManager.registry.set('s1', { status: 'exited' });
      sessionManager.finishLaunch('s1', false);
      await tick();

      expect(terminalSubmit.calls).toHaveLength(0);
      expect(onOutcome.mock.calls[0][0]).toMatchObject({ outcome: 'failed', textReachedAgent: false });
      expect(onOutcome.mock.calls[0][0].reason).toContain('exited');
    });

    it('cancel reports every held burst as cancelled and types nothing once the agent launches', async () => {
      sessionManager.registry.set('s1', { status: 'running' });
      sessionManager.launching.add('s1');
      const onOutcome = vi.fn();

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/first')], { onOutcome });
      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/second')], { onOutcome });
      await tick();
      scheduler.cancel('task-1');
      await tick();

      expect(onOutcome.mock.calls.map((call) => call[0].outcome)).toEqual(['cancelled', 'cancelled']);
      expect(scheduler.hasPending('task-1')).toBe(false);
      sessionManager.finishLaunch('s1');
      await tick();
      expect(terminalSubmit.calls).toHaveLength(0);
    });

    it('cancelAll drops a burst held for a starting agent, so nothing is typed once it launches', async () => {
      sessionManager.registry.set('s1', { status: 'running' });
      sessionManager.launching.add('s1');

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/held')]);
      await tick();
      expect(scheduler.hasPending('task-1')).toBe(true);

      scheduler.cancelAll();
      expect(scheduler.hasPending('task-1')).toBe(false);
      sessionManager.finishLaunch('s1');
      await tick();

      // Red: a held burst that survived `killAll` typed into the next agent.
      expect(terminalSubmit.calls).toHaveLength(0);
      expect(scheduler.hasPending('task-1')).toBe(false);
    });

    it('a freshly spawned burst for the task cancels the held one, which is never typed', async () => {
      sessionManager.registry.set('s1', { status: 'running' });
      sessionManager.registry.set('s2', { status: 'running' });
      sessionManager.launching.add('s1');
      const heldOutcome = vi.fn();

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/held')], { onOutcome: heldOutcome });
      await tick();
      scheduler.scheduleKeystrokes('task-1', 's2', [plain('/fresh')], { freshlySpawned: true });
      await tick();

      expect(heldOutcome).toHaveBeenCalledTimes(1);
      expect(heldOutcome.mock.calls[0][0]).toMatchObject({ outcome: 'cancelled', textReachedAgent: false });

      sessionManager.finishLaunch('s1');
      await tick();
      expect(terminalSubmit.calls.filter((call) => call.sessionId === 's1')).toHaveLength(0);
    });

    it('a burst for a different session of the task drops the held one and is typed at once', async () => {
      sessionManager.registry.set('s1', { status: 'running' });
      sessionManager.registry.set('s2', { status: 'running' });
      sessionManager.launching.add('s1');
      const heldOutcome = vi.fn();

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/old')], { onOutcome: heldOutcome });
      await tick();
      scheduler.scheduleKeystrokes('task-1', 's2', [plain('/new')]);
      await tick();

      expect(heldOutcome).toHaveBeenCalledTimes(1);
      expect(heldOutcome.mock.calls[0][0]).toMatchObject({
        outcome: 'cancelled',
        sessionId: 's1',
        reason: 'A newer command for this task replaced it before it was sent.',
      });
      // Red: the burst joined the wait on s1 and sat there, or the old one still ran.
      expect(terminalSubmit.calls).toHaveLength(1);
      expect(terminalSubmit.calls[0].sessionId).toBe('s2');
      expect(MockTerminalSubmit.texts(terminalSubmit.calls[0])).toEqual(['/new']);

      sessionManager.finishLaunch('s1');
      await tick();
      expect(terminalSubmit.calls).toHaveLength(1);
    });

    it('a deferred burst still waits for the turn once the agent has launched', async () => {
      sessionManager.registry.set('s1', { status: 'running' });
      sessionManager.launching.add('s1');
      sessionManager.activity.s1 = 'thinking';

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/later')], { mode: 'deferred' });
      await tick();
      sessionManager.finishLaunch('s1');
      await tick();

      expect(terminalSubmit.calls).toHaveLength(0);
      expect(scheduler.hasPending('task-1')).toBe(true);
    });
  });

  describe('drag-burst queueing', () => {
    it('queues a follow-up while a burst is in flight, then drains it', async () => {
      sessionManager.registry.set('s1', { status: 'running' });

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/first')]);
      await tick();
      expect(terminalSubmit.calls).toHaveLength(1);

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/second')]);
      await tick();
      expect(terminalSubmit.calls).toHaveLength(1); // not started yet

      terminalSubmit.finishLatest();
      await tick();
      expect(terminalSubmit.calls).toHaveLength(2);
      expect(MockTerminalSubmit.texts(terminalSubmit.calls[1])).toEqual(['/second']);
    });

    it('delivers EVERY burst of a drag-through, dropping none', async () => {
      // Regression: the scheduler used to keep a single overwritable `next`
      // slot, so dragging a task through two auto_command columns in quick
      // succession silently discarded the middle command with no record
      // anywhere. A queue is the whole point.
      sessionManager.registry.set('s1', { status: 'running' });

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/first')]);
      await tick();
      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/second')]);
      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/third')]);
      await tick();

      terminalSubmit.finishLatest();
      await tick();
      terminalSubmit.finishLatest();
      await tick();
      terminalSubmit.finishLatest();
      await tick();

      expect(terminalSubmit.calls.map((call) => MockTerminalSubmit.texts(call)[0])).toEqual([
        '/first',
        '/second',
        '/third',
      ]);
    });

    it('delivers a queued burst against ITS OWN session id', async () => {
      // The old stash dropped sessionId and the drain recursed with the
      // original closure's id, which would misdeliver to a dead session the
      // moment a respawn stopped taking the fresh-spawn branch.
      sessionManager.registry.set('s1', { status: 'running' });
      sessionManager.registry.set('s2', { status: 'running' });

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/first')]);
      await tick();
      scheduler.scheduleKeystrokes('task-1', 's2', [plain('/second')]);
      await tick();

      terminalSubmit.finishLatest();
      await tick();

      expect(terminalSubmit.calls[1].sessionId).toBe('s2');
    });
  });

  describe('freshlySpawned: wait for thinking event', () => {
    it('does not deliver until activity:thinking fires', async () => {
      sessionManager.registry.set('s1', { status: 'running' });

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/test')], { freshlySpawned: true });
      await tick();
      expect(terminalSubmit.calls).toHaveLength(0);

      sessionManager.emitActivity('s1', 'thinking');
      await tick();
      expect(terminalSubmit.calls).toHaveLength(1);
    });

    it('delivers at the first idle when the spawn was seeded thinking and shows no thinking edge', async () => {
      // A fresh spawn with a prompt is seeded thinking at boot, before the
      // scheduler listens, so its first event here is the idle its first turn
      // ends on. Red: waiting for thinking alone held the message 30s.
      sessionManager.registry.set('s1', { status: 'running' });

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/test')], { freshlySpawned: true });
      await tick();
      expect(terminalSubmit.calls).toHaveLength(0);

      sessionManager.emitActivity('s1', 'idle');
      await tick();
      expect(terminalSubmit.calls).toHaveLength(1);
    });

    it('never delivers into a permission prompt, where the keys would answer it', async () => {
      sessionManager.registry.set('s1', { status: 'running' });

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/test')], { freshlySpawned: true });
      await tick();
      sessionManager.emitActivity('s1', 'permission');
      await tick();
      expect(terminalSubmit.calls).toHaveLength(0);

      sessionManager.emitActivity('s1', 'thinking');
      await tick();
      expect(terminalSubmit.calls).toHaveLength(1);
    });

    it('30s fallback delivers anyway when thinking never fires', async () => {
      sessionManager.registry.set('s1', { status: 'running' });

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/test')], { freshlySpawned: true });
      await tick();

      vi.advanceTimersByTime(30_000);
      await tick();

      expect(terminalSubmit.calls).toHaveLength(1);
      expect(terminalSubmit.calls[0].opts.freshlySpawned).toBe(true);
    });

    it('hard timeout cancels and reports a failure when the CLI never starts', async () => {
      sessionManager.registry.set('s1', { status: 'running' });
      const reports: InjectionReport[] = [];

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/test')], {
        freshlySpawned: true,
        timeoutMs: 1000,
        onOutcome: (report) => reports.push(report),
      });
      await tick();

      vi.advanceTimersByTime(1500);
      await tick();
      sessionManager.emitActivity('s1', 'thinking');
      await tick();

      expect(terminalSubmit.calls).toHaveLength(0);
      // The old code cancelled with only a console.warn, so the user saw a task
      // that had quietly not run its command.
      expect(reports).toHaveLength(1);
      expect(reports[0].outcome).toBe('failed');
      expect(reports[0].reason).toContain('never became ready');
    });

    it('forwards freshlySpawned so the byte layer can skip the clear', async () => {
      // Regression: the scheduler used to hardcode a leading Ctrl+C, which on a
      // freshly-spawned Claude Code session landed mid-render of the initial
      // prompt turn and glued the next keystrokes onto it. The clear decision
      // now lives in submitKeystrokes; the scheduler only reports the context.
      sessionManager.registry.set('s1', { status: 'running' });

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/test')], { freshlySpawned: true });
      await tick();
      sessionManager.emitActivity('s1', 'thinking');
      await tick();

      expect(terminalSubmit.calls[0].opts.freshlySpawned).toBe(true);
    });
  });

  describe('queued session: wait for running then idle', () => {
    it('ignores activity before status:running, and thinking after it (boot paint)', async () => {
      sessionManager.registry.set('s1', { status: 'queued' });

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/test')], { freshlySpawned: true });
      await tick();

      sessionManager.emitActivity('s1', 'thinking');
      await tick();
      expect(terminalSubmit.calls).toHaveLength(0);

      sessionManager.emitSessionChanged('s1', { status: 'running' });
      sessionManager.emitActivity('s1', 'thinking');
      await tick();
      expect(terminalSubmit.calls).toHaveLength(0);

      sessionManager.emitActivity('s1', 'idle');
      await tick();
      expect(terminalSubmit.calls).toHaveLength(1);
    });

    it('does not spend the hard timeout while the session is still queued', async () => {
      sessionManager.registry.set('s1', { status: 'queued' });
      const reports: InjectionReport[] = [];

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/test')], {
        freshlySpawned: true,
        timeoutMs: 1000,
        onOutcome: (report) => reports.push(report),
      });
      await tick();

      vi.advanceTimersByTime(5000);
      await tick();
      expect(reports).toHaveLength(0);
      expect(terminalSubmit.calls).toHaveLength(0);

      sessionManager.emitSessionChanged('s1', { status: 'running' });
      sessionManager.emitActivity('s1', 'idle');
      await tick();
      expect(terminalSubmit.calls).toHaveLength(1);
      expect(reports).toHaveLength(0);
    });

    it.each(['suspended', 'exited'])('fails the burst at once when the queued session is %s before it ever runs', async (status) => {
      sessionManager.registry.set('s1', { status: 'queued' });
      const reports: InjectionReport[] = [];

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/test')], {
        freshlySpawned: true,
        onOutcome: (report) => reports.push(report),
      });
      await tick();

      sessionManager.emitSessionChanged('s1', { status });
      await tick();

      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        outcome: 'failed',
        commands: ['/test'],
        reason: 'The session stopped before it started, so the command was not sent.',
        textReachedAgent: false,
      });

      // Every later signal and both timers: nothing may deliver or report again.
      sessionManager.emitSessionChanged('s1', { status: 'running' });
      sessionManager.emitActivity('s1', 'idle');
      sessionManager.emitExit('s1');
      vi.advanceTimersByTime(130_000);
      await tick();

      expect(reports).toHaveLength(1);
      expect(terminalSubmit.calls).toHaveLength(0);
    });

    it('ignores another session stopping, starting, or going idle while this one is queued', async () => {
      sessionManager.registry.set('s1', { status: 'queued' });
      const reports: InjectionReport[] = [];

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/test')], {
        freshlySpawned: true,
        timeoutMs: 1000,
        onOutcome: (report) => reports.push(report),
      });
      await tick();

      // A sibling's stop must not fail this burst, and its start must neither
      // begin this burst's wait nor its hard timer.
      sessionManager.emitSessionChanged('other', { status: 'suspended' });
      sessionManager.emitSessionChanged('other', { status: 'running' });
      sessionManager.emitActivity('other', 'idle');
      vi.advanceTimersByTime(5000);
      await tick();
      expect(reports).toHaveLength(0);
      expect(terminalSubmit.calls).toHaveLength(0);

      sessionManager.emitSessionChanged('s1', { status: 'running' });
      sessionManager.emitActivity('s1', 'idle');
      await tick();
      expect(terminalSubmit.calls).toHaveLength(1);
      expect(reports).toHaveLength(0);
    });

    it('does not deliver on idle that arrives before the queued session is running', async () => {
      sessionManager.registry.set('s1', { status: 'queued' });

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/test')], { freshlySpawned: true });
      await tick();

      sessionManager.emitActivity('s1', 'idle');
      await tick();
      expect(terminalSubmit.calls).toHaveLength(0);

      sessionManager.emitSessionChanged('s1', { status: 'running' });
      await tick();
      expect(terminalSubmit.calls).toHaveLength(0);

      sessionManager.emitActivity('s1', 'idle');
      await tick();
      expect(terminalSubmit.calls).toHaveLength(1);
    });

    it('delivers a running queued session that never goes idle at the 30s fallback, and clears the hard timer', async () => {
      sessionManager.registry.set('s1', { status: 'queued' });
      const reports: InjectionReport[] = [];

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/test')], {
        freshlySpawned: true,
        onOutcome: (report) => reports.push(report),
      });
      await tick();

      sessionManager.emitSessionChanged('s1', { status: 'running' });
      await tick();

      vi.advanceTimersByTime(29_999);
      await tick();
      expect(terminalSubmit.calls).toHaveLength(0);

      vi.advanceTimersByTime(1);
      await tick();
      expect(terminalSubmit.calls).toHaveLength(1);

      // Delivery cleared the 120s hard timer: no failed report may follow.
      vi.advanceTimersByTime(130_000);
      await tick();
      expect(reports.filter((report) => report.outcome === 'failed')).toHaveLength(0);
    });
  });

  describe('deferred mode', () => {
    it('holds delivery while the agent is thinking', async () => {
      sessionManager.registry.set('s1', { status: 'running' });
      sessionManager.activity.s1 = 'thinking';

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/code-review')], { mode: 'deferred' });
      await tick();
      vi.advanceTimersByTime(10_000);
      await tick();

      expect(terminalSubmit.calls).toHaveLength(0);
    });

    it('delivers once the turn completes and the PTY goes quiet', async () => {
      sessionManager.registry.set('s1', { status: 'running' });
      sessionManager.activity.s1 = 'thinking';

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/code-review')], { mode: 'deferred' });
      await tick();

      sessionManager.emitActivity('s1', 'idle');
      await tick();
      vi.advanceTimersByTime(1600);
      await tick();

      expect(terminalSubmit.calls).toHaveLength(1);
    });

    it('does NOT deliver while output keeps arriving, even though activity says idle', async () => {
      // The sustained false-idle cases: an API retry backoff and a `Monitor`
      // wait both read as idle for minutes while the CLI keeps painting. A
      // stability window alone expires inside both; requiring PTY silence as a
      // second, independent signal is what actually holds delivery.
      sessionManager.registry.set('s1', { status: 'running' });
      sessionManager.activity.s1 = 'idle';

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/code-review')], { mode: 'deferred' });
      await tick();

      for (let index = 0; index < 10; index++) {
        vi.advanceTimersByTime(500);
        sessionManager.emitOutput('s1');
        await tick();
      }

      expect(terminalSubmit.calls).toHaveLength(0);

      // Once the repainting stops, delivery proceeds.
      vi.advanceTimersByTime(1600);
      await tick();
      expect(terminalSubmit.calls).toHaveLength(1);
    });

    it('never delivers into a pending permission prompt', async () => {
      // Injecting here would answer the prompt with the command text.
      sessionManager.registry.set('s1', { status: 'running' });
      sessionManager.activity.s1 = 'permission';

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/code-review')], { mode: 'deferred' });
      await tick();
      vi.advanceTimersByTime(10_000);
      await tick();

      expect(terminalSubmit.calls).toHaveLength(0);
    });

    it('delivers the newer burst, not the older, when two deferred bursts target the same task', async () => {
      // Regression: `PendingDeferred` used to carry no identity, so the two
      // waits raced on a bare `has(taskId)` presence check. Whichever turn-
      // completion promise settled first deleted the OTHER wait's map entry
      // and delivered its OWN (stale) burst, silently dropping the newer one.
      sessionManager.registry.set('s1', { status: 'running' });
      sessionManager.activity.s1 = 'thinking';

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/first')], { mode: 'deferred' });
      await tick();
      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/second')], { mode: 'deferred' });
      await tick();

      sessionManager.emitActivity('s1', 'idle');
      await tick();
      vi.advanceTimersByTime(1600);
      await tick();

      expect(terminalSubmit.calls).toHaveLength(1);
      expect(MockTerminalSubmit.texts(terminalSubmit.calls[0])).toEqual(['/second']);
    });

    it('reports both bursts of a same-task deferred double-schedule, never just one', async () => {
      // The pre-fix bug produced exactly ONE onOutcome call total: the second
      // burst's continuation found no map entry and returned without ever
      // reporting. This is the assertion that most directly pins the fix,
      // since "delivers the newer burst" alone would also pass on a design
      // that dropped the older burst's report entirely.
      sessionManager.registry.set('s1', { status: 'running' });
      sessionManager.activity.s1 = 'thinking';
      const reports: InjectionReport[] = [];

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/first')], {
        mode: 'deferred',
        onOutcome: (report) => reports.push(report),
      });
      await tick();
      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/second')], {
        mode: 'deferred',
        onOutcome: (report) => reports.push(report),
      });
      await tick();

      // The older burst is reported synchronously, the moment the newer one
      // supersedes it - well before the turn ever completes.
      expect(reports).toHaveLength(1);
      expect(reports[0].outcome).toBe('cancelled');
      expect(reports[0].commands).toEqual(['/first']);

      sessionManager.emitActivity('s1', 'idle');
      await tick();
      vi.advanceTimersByTime(1600);
      await tick();
      terminalSubmit.finishLatest({ outcome: 'confirmed' });
      await tick();

      expect(reports).toHaveLength(2);
      expect(reports[1].outcome).toBe('confirmed');
      expect(reports[1].commands).toEqual(['/second']);
    });

    it('still delivers the newer burst when a cancel intervenes between the two schedule calls', async () => {
      // The subtler half of the race: `cancel()` aborts the first wait
      // synchronously, but its `.then` continuation only runs a microtask
      // LATER - by which time the second `scheduleKeystrokes` call has already
      // installed the newer entry. A bare `has(taskId)` guard cannot tell its
      // own (now-stale) wait from the newer one that took its slot, so it
      // deleted the newer entry out from under it. All three calls here run
      // synchronously, exactly as they would from one drag-through, and the
      // microtask flush happens only afterward so the stale continuation is
      // actually exercised.
      sessionManager.registry.set('s1', { status: 'running' });
      sessionManager.activity.s1 = 'thinking';

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/first')], { mode: 'deferred' });
      scheduler.cancel('task-1');
      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/second')], { mode: 'deferred' });
      await tick();

      sessionManager.emitActivity('s1', 'idle');
      await tick();
      vi.advanceTimersByTime(1600);
      await tick();

      expect(terminalSubmit.calls).toHaveLength(1);
      expect(MockTerminalSubmit.texts(terminalSubmit.calls[0])).toEqual(['/second']);
    });
  });

  describe('outcome reporting and escalation', () => {
    it('reports a confirmed delivery', async () => {
      sessionManager.registry.set('s1', { status: 'running' });
      const reports: InjectionReport[] = [];

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/test')], {
        onOutcome: (report) => reports.push(report),
      });
      await tick();
      terminalSubmit.finishLatest({ outcome: 'confirmed' });
      await tick();

      expect(reports).toHaveLength(1);
      expect(reports[0].outcome).toBe('confirmed');
      expect(reports[0].escalated).toBe(false);
    });

    it('escalates a failed delivery once the turn is complete', async () => {
      sessionManager.registry.set('s1', { status: 'running' });
      sessionManager.activity.s1 = 'idle';
      const reports: InjectionReport[] = [];
      const escalate = vi.fn(async () => true);

      scheduler.scheduleKeystrokes('task-1', 's1', [{ text: '/code-review', verify: 'submitted' }], {
        escalate,
        onOutcome: (report) => reports.push(report),
      });
      await tick();
      terminalSubmit.finishLatest({ outcome: 'failed', unconfirmedCommands: ['/code-review'] });
      await tick();
      // Let the turn-completion quiet window elapse. The gate races the wait
      // against the late-confirmation poll and takes one last look at the
      // verifier before restarting, so the report is a few microtasks behind
      // the handler call.
      vi.advanceTimersByTime(1600);
      await tick();
      await tick();

      expect(escalate).toHaveBeenCalledWith(['/code-review']);
      expect(reports).toHaveLength(1);
      expect(reports[0].escalated).toBe(true);
      // NOT 'confirmed': the restart was issued, but no verifier saw the
      // command land. Claiming confirmation here would be the same silent
      // success this rebuild exists to remove.
      expect(reports[0].outcome).not.toBe('confirmed');
    });

    /**
     * #682: the burst reported the command unconfirmed, but it HAD gone in and
     * the transcript proved it later (a late flush, or a submission the CLI
     * queued behind a running turn and wrote at dequeue). The gate re-polls
     * the verifier against the burst's original first-Enter watermark, and a
     * confirmation cancels the restart that would run the command again.
     */
    describe('late confirmation at the escalation gate', () => {
      const FIRST_ENTER_AT = 1_000_000;

      it('does not restart when the verifier confirms during the turn-completion wait', async () => {
        sessionManager.registry.set('s1', { status: 'running' });
        // Mid-turn: the gate cannot complete, so only the poll can end it.
        sessionManager.activity.s1 = 'thinking';
        const reports: InjectionReport[] = [];
        const escalate = vi.fn(async () => true);
        let polls = 0;
        const verifier = vi.fn(async (command: string, sentAt: number) => {
          polls += 1;
          // The scheduler must ask about the original watermark, never a
          // newer stamp of its own.
          expect(command).toBe('/merge-pull-request');
          expect(sentAt).toBe(FIRST_ENTER_AT);
          return polls >= 3;
        });

        scheduler.scheduleKeystrokes('task-1', 's1', [{ text: '/merge-pull-request', verify: 'submitted' }], {
          verifier,
          escalate,
          onOutcome: (report) => reports.push(report),
        });
        await tick();
        terminalSubmit.finishLatest({
          outcome: 'failed',
          unconfirmedCommands: ['/merge-pull-request'],
          deliveries: [{ text: '/merge-pull-request', firstSentAt: FIRST_ENTER_AT, confirmed: false }],
        });
        await tick();
        expect(reports).toHaveLength(0);

        // Two 1s polls miss, the third confirms.
        vi.advanceTimersByTime(1000);
        await tick();
        vi.advanceTimersByTime(1000);
        await tick();
        await tick();

        expect(polls).toBe(3);
        expect(escalate).not.toHaveBeenCalled();
        expect(reports).toHaveLength(1);
        expect(reports[0].outcome).toBe('confirmed');
        expect(reports[0].escalated).toBe(false);
        expect(reports[0].unconfirmedCommands).toEqual([]);
      });

      it('does not restart when the last check at turn completion confirms', async () => {
        sessionManager.registry.set('s1', { status: 'running' });
        sessionManager.activity.s1 = 'idle';
        const reports: InjectionReport[] = [];
        const escalate = vi.fn(async () => true);
        // False on every poll, true only once the gate has opened: the entry
        // was written in the turn's final flush.
        let gateOpen = false;
        const verifier = vi.fn(async () => gateOpen);

        scheduler.scheduleKeystrokes('task-1', 's1', [{ text: '/merge-pull-request', verify: 'submitted' }], {
          verifier,
          escalate,
          onOutcome: (report) => reports.push(report),
        });
        await tick();
        terminalSubmit.finishLatest({
          outcome: 'failed',
          unconfirmedCommands: ['/merge-pull-request'],
          deliveries: [{ text: '/merge-pull-request', firstSentAt: FIRST_ENTER_AT, confirmed: false }],
        });
        await tick();
        gateOpen = true;
        // The quiet window elapses and the gate completes; the last check sees
        // the entry.
        vi.advanceTimersByTime(1600);
        await tick();
        await tick();

        expect(escalate).not.toHaveBeenCalled();
        expect(reports).toHaveLength(1);
        expect(reports[0].outcome).toBe('confirmed');
        expect(reports[0].escalated).toBe(false);
      });

      it('still restarts when the verifier never confirms', async () => {
        // The negative that keeps rung 3 real: a genuinely swallowed command
        // must still be delivered by the restart.
        sessionManager.registry.set('s1', { status: 'running' });
        sessionManager.activity.s1 = 'idle';
        const reports: InjectionReport[] = [];
        const escalate = vi.fn(async () => true);
        const verifier = vi.fn(async () => false);

        scheduler.scheduleKeystrokes('task-1', 's1', [{ text: '/merge-pull-request', verify: 'submitted' }], {
          verifier,
          escalate,
          onOutcome: (report) => reports.push(report),
        });
        await tick();
        terminalSubmit.finishLatest({
          outcome: 'failed',
          unconfirmedCommands: ['/merge-pull-request'],
          deliveries: [{ text: '/merge-pull-request', firstSentAt: FIRST_ENTER_AT, confirmed: false }],
        });
        await tick();
        vi.advanceTimersByTime(1600);
        await tick();
        await tick();

        expect(escalate).toHaveBeenCalledWith(['/merge-pull-request']);
        expect(reports).toHaveLength(1);
        expect(reports[0].escalated).toBe(true);
      });

      it('stops polling when the burst is cancelled mid-wait', async () => {
        sessionManager.registry.set('s1', { status: 'running' });
        sessionManager.activity.s1 = 'thinking';
        const reports: InjectionReport[] = [];
        const escalate = vi.fn(async () => true);
        const verifier = vi.fn(async () => false);

        scheduler.scheduleKeystrokes('task-1', 's1', [{ text: '/merge-pull-request', verify: 'submitted' }], {
          verifier,
          escalate,
          onOutcome: (report) => reports.push(report),
        });
        await tick();
        terminalSubmit.finishLatest({
          outcome: 'failed',
          unconfirmedCommands: ['/merge-pull-request'],
          deliveries: [{ text: '/merge-pull-request', firstSentAt: FIRST_ENTER_AT, confirmed: false }],
        });
        await tick();
        vi.advanceTimersByTime(1000);
        await tick();
        const pollsBeforeCancel = verifier.mock.calls.length;
        expect(pollsBeforeCancel).toBeGreaterThan(0);

        scheduler.cancel('task-1');
        await tick();
        await tick();
        vi.advanceTimersByTime(5000);
        await tick();

        expect(verifier.mock.calls.length).toBe(pollsBeforeCancel);
        expect(escalate).not.toHaveBeenCalled();
        expect(reports).toHaveLength(1);
        expect(reports[0].outcome).toBe('failed');
        expect(reports[0].reason).toContain('aborted');
      });

      it('treats a verifier throw during the wait as a miss and keeps polling, then confirms once it stops throwing', async () => {
        sessionManager.registry.set('s1', { status: 'running' });
        // Mid-turn: the gate cannot complete, so only the poll can end it.
        sessionManager.activity.s1 = 'thinking';
        const reports: InjectionReport[] = [];
        const escalate = vi.fn(async () => true);
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        let polls = 0;
        const verifier = vi.fn(async (command: string, sentAt: number) => {
          polls += 1;
          expect(command).toBe('/merge-pull-request');
          expect(sentAt).toBe(FIRST_ENTER_AT);
          if (polls === 1) throw new Error('transcript read exploded');
          return true;
        });

        scheduler.scheduleKeystrokes('task-1', 's1', [{ text: '/merge-pull-request', verify: 'submitted' }], {
          verifier,
          escalate,
          onOutcome: (report) => reports.push(report),
        });
        await tick();
        terminalSubmit.finishLatest({
          outcome: 'failed',
          unconfirmedCommands: ['/merge-pull-request'],
          deliveries: [{ text: '/merge-pull-request', firstSentAt: FIRST_ENTER_AT, confirmed: false }],
        });
        // The poll's first tick fires synchronously in the escalate cascade
        // (same accounting as the "does not restart..." tests above) and
        // throws. The throw must be swallowed here, not left to crash the
        // scheduler or stall the gate.
        await tick();
        expect(polls).toBe(1);
        expect(reports).toHaveLength(0);
        expect(consoleErrorSpy).toHaveBeenCalledTimes(1);
        expect(consoleErrorSpy.mock.calls[0][0]).toContain('late confirmation check threw');

        // The next 1s poll succeeds.
        vi.advanceTimersByTime(1000);
        await tick();
        await tick();

        expect(polls).toBe(2);
        expect(escalate).not.toHaveBeenCalled();
        expect(reports).toHaveLength(1);
        expect(reports[0].outcome).toBe('confirmed');
        expect(reports[0].escalated).toBe(false);
        expect(reports[0].unconfirmedCommands).toEqual([]);

        consoleErrorSpy.mockRestore();
      });

      /**
       * The ONE LAST check taken at turn completion (`if (await lateConfirm())`
       * in `escalate` itself) reads a verifier throw the same way the poll
       * does: a miss, not a verdict. Before that guard a throw there escaped
       * `escalate`, `runBurst`'s outer catch reported a generic failure, and
       * the restart handler was never called, so a command that was in fact
       * swallowed was never re-sent by the one path that authorizes it.
       */
      it('restarts when the verifier throws on the final check at turn completion, since a throw is no evidence either way', async () => {
        sessionManager.registry.set('s1', { status: 'running' });
        sessionManager.activity.s1 = 'idle';
        const reports: InjectionReport[] = [];
        const escalate = vi.fn(async () => true);
        const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
        const verifier = vi.fn(async () => { throw new Error('transcript unreadable at the final check'); });

        scheduler.scheduleKeystrokes('task-1', 's1', [{ text: '/merge-pull-request', verify: 'submitted' }], {
          verifier,
          escalate,
          onOutcome: (report) => reports.push(report),
        });
        await tick();
        terminalSubmit.finishLatest({
          outcome: 'failed',
          unconfirmedCommands: ['/merge-pull-request'],
          deliveries: [{ text: '/merge-pull-request', firstSentAt: FIRST_ENTER_AT, confirmed: false }],
        });
        await tick();
        // The turn-completion quiet window elapses; the poll has been missing
        // (throwing) the whole time and never wins the race.
        vi.advanceTimersByTime(1600);
        await tick();
        await tick();

        expect(escalate).toHaveBeenCalledWith(['/merge-pull-request']);
        expect(reports).toHaveLength(1);
        expect(reports[0].outcome).toBe('failed');
        expect(reports[0].escalated).toBe(true);
        // No generic burst failure carrying the throw's message: the escalated
        // report is the same one a clean miss produces.
        expect(reports[0].reason ?? '').not.toContain('transcript unreadable at the final check');
        // Every throw was logged, none was let out: the poll's ticks and the
        // final check all went through the same catch.
        expect(consoleErrorSpy).toHaveBeenCalled();
        for (const call of consoleErrorSpy.mock.calls) {
          expect(call[0]).toContain('late confirmation check threw');
        }

        consoleErrorSpy.mockRestore();
      });

      /**
       * #682 follow-up: a duplicate-text burst where only ONE delivery of two
       * identical commands failed must consume exactly one unconfirmed entry,
       * not match both commands against it. `unconfirmedCommands` holds one
       * entry per failed delivery; a membership test (`.includes`) would let
       * both commands claim that single entry, doubling `escalatable` and
       * breaking the late-confirm gate's length check against `lateChecks`.
       */
      const SECOND_ENTER_AT = FIRST_ENTER_AT + 5_000;

      it('polls the SECOND delivery watermark, not the first, for a duplicate-text burst', async () => {
        sessionManager.registry.set('s1', { status: 'running' });
        // Mid-turn: the gate cannot complete, so only the poll can end it.
        sessionManager.activity.s1 = 'thinking';
        const reports: InjectionReport[] = [];
        const escalate = vi.fn(async () => true);
        const verifier = vi.fn(async (command: string, sentAt: number) => {
          expect(command).toBe('/hello');
          expect(sentAt).toBe(SECOND_ENTER_AT);
          return true;
        });

        scheduler.scheduleKeystrokes('task-1', 's1', [
          { text: '/hello', verify: 'submitted' },
          { text: '/hello', verify: 'submitted' },
        ], {
          verifier,
          escalate,
          onOutcome: (report) => reports.push(report),
        });
        await tick();
        terminalSubmit.finishLatest({
          outcome: 'failed',
          // Only the second delivery failed - one entry, not two.
          unconfirmedCommands: ['/hello'],
          deliveries: [
            { text: '/hello', firstSentAt: FIRST_ENTER_AT, confirmed: true },
            { text: '/hello', firstSentAt: SECOND_ENTER_AT, confirmed: false },
          ],
        });
        await tick();

        vi.advanceTimersByTime(1000);
        await tick();
        await tick();

        expect(verifier).toHaveBeenCalledWith('/hello', SECOND_ENTER_AT, 'submitted');
        expect(escalate).not.toHaveBeenCalled();
        expect(reports).toHaveLength(1);
        expect(reports[0].outcome).toBe('confirmed');
        expect(reports[0].escalated).toBe(false);
        expect(reports[0].unconfirmedCommands).toEqual([]);
      });

      it('escalates exactly one command, not two, for a duplicate-text burst that never confirms', async () => {
        sessionManager.registry.set('s1', { status: 'running' });
        sessionManager.activity.s1 = 'idle';
        const reports: InjectionReport[] = [];
        const escalate = vi.fn(async () => true);
        const verifier = vi.fn(async () => false);

        scheduler.scheduleKeystrokes('task-1', 's1', [
          { text: '/hello', verify: 'submitted' },
          { text: '/hello', verify: 'submitted' },
        ], {
          verifier,
          escalate,
          onOutcome: (report) => reports.push(report),
        });
        await tick();
        terminalSubmit.finishLatest({
          outcome: 'failed',
          unconfirmedCommands: ['/hello'],
          deliveries: [
            { text: '/hello', firstSentAt: FIRST_ENTER_AT, confirmed: true },
            { text: '/hello', firstSentAt: SECOND_ENTER_AT, confirmed: false },
          ],
        });
        await tick();
        vi.advanceTimersByTime(1600);
        await tick();
        await tick();

        expect(escalate).toHaveBeenCalledWith(['/hello']);
        expect(reports).toHaveLength(1);
        expect(reports[0].escalated).toBe(true);
      });
    });

    it('escalates ONLY the user auto_command, never the settings prefix', async () => {
      // A settings write joined into an argv prompt stops being a slash
      // invocation and becomes literal text the agent reads as message content.
      sessionManager.registry.set('s1', { status: 'running' });
      sessionManager.activity.s1 = 'idle';
      const escalate = vi.fn(async () => true);

      scheduler.scheduleKeystrokes('task-1', 's1', [
        { text: '/effort xhigh', verify: 'command-match' },
        { text: '/code-review', verify: 'submitted' },
      ], { escalate });
      await tick();
      terminalSubmit.finishLatest({
        outcome: 'failed',
        unconfirmedCommands: ['/effort xhigh', '/code-review'],
      });
      await tick();
      vi.advanceTimersByTime(1600);
      await tick();

      expect(escalate).toHaveBeenCalledWith(['/code-review']);
    });

    it('does not restart the session for a failed settings write alone', async () => {
      // `--resume` preserves already-applied settings and a model change has its
      // own restart path, so respawning here would be churn for nothing.
      sessionManager.registry.set('s1', { status: 'running' });
      sessionManager.activity.s1 = 'idle';
      const escalate = vi.fn(async () => true);
      const reports: InjectionReport[] = [];

      scheduler.scheduleKeystrokes('task-1', 's1', [
        { text: '/effort xhigh', verify: 'command-match' },
      ], { escalate, onOutcome: (report) => reports.push(report) });
      await tick();
      terminalSubmit.finishLatest({ outcome: 'failed', unconfirmedCommands: ['/effort xhigh'] });
      await tick();
      vi.advanceTimersByTime(1600);
      await tick();

      expect(escalate).not.toHaveBeenCalled();
      expect(reports[0].outcome).toBe('failed');
    });

    it('reports failed without escalating when no handler is supplied', async () => {
      sessionManager.registry.set('s1', { status: 'running' });
      const reports: InjectionReport[] = [];

      scheduler.scheduleKeystrokes('task-1', 's1', [{ text: '/code-review', verify: 'submitted' }], {
        onOutcome: (report) => reports.push(report),
      });
      await tick();
      terminalSubmit.finishLatest({ outcome: 'failed', unconfirmedCommands: ['/code-review'] });
      await tick();

      expect(reports[0].outcome).toBe('failed');
      expect(reports[0].escalated).toBe(false);
    });

    it('reports a failure when the session is gone', () => {
      const reports: InjectionReport[] = [];
      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/test')], {
        onOutcome: (report) => reports.push(report),
      });

      expect(terminalSubmit.calls).toHaveLength(0);
      expect(reports).toHaveLength(1);
      expect(reports[0].outcome).toBe('failed');
    });
  });

  /**
   * A burst the byte layer reports as `failed` is normally escalated to a
   * restart. Two kinds of `failed` must never be: a burst held because the
   * session could not take keys (a restart would kill the very work it waited
   * on), and one whose Enter reached a permission prompt (a retry or a restart
   * would answer whatever came next). The setup is the one the escalation test
   * above restarts on: an idle session, a verifiable command and a handler, so
   * a restart is what would happen if the branch did not intervene.
   */
  describe('a failed burst that must not be restarted', () => {
    const PROMPT_OPEN = 'a permission prompt is open';
    const FIRST_ENTER_AT = 1_000_000;

    /** Schedule a verifiable command on an idle session and hand back what a restart would need. */
    function scheduleEscalatableBurst(): {
      reports: InjectionReport[];
      escalate: Mock<(commands: string[]) => Promise<boolean>>;
      verifier: Mock<(command: string) => Promise<boolean>>;
    } {
      sessionManager.registry.set('s1', { status: 'running' });
      sessionManager.activity.s1 = 'idle';
      const reports: InjectionReport[] = [];
      const escalate = vi.fn<(commands: string[]) => Promise<boolean>>(async () => true);
      const verifier = vi.fn<(command: string) => Promise<boolean>>(async () => false);
      scheduler.scheduleKeystrokes('task-1', 's1', [{ text: '/code-review', verify: 'submitted' }], {
        verifier,
        escalate,
        onOutcome: (report) => reports.push(report),
      });
      return { reports, escalate, verifier };
    }

    /** Past the turn-completion quiet window, where an escalation would have fired. */
    async function letEscalationWindowPass(): Promise<void> {
      await tick();
      vi.advanceTimersByTime(1600);
      await tick();
      await tick();
    }

    it('reports "Not sent: <reason>." with nothing typed, and does not restart, when the burst was held before it typed', async () => {
      const { reports, escalate, verifier } = scheduleEscalatableBurst();
      await tick();
      terminalSubmit.finishLatest({
        outcome: 'failed',
        unconfirmedCommands: ['/code-review'],
        deliveries: [],
        heldBy: PROMPT_OPEN,
      });
      await letEscalationWindowPass();

      expect(escalate).not.toHaveBeenCalled();
      expect(verifier).not.toHaveBeenCalled();
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        outcome: 'failed',
        commands: ['/code-review'],
        unconfirmedCommands: ['/code-review'],
        escalated: false,
        reason: `Not sent: ${PROMPT_OPEN}.`,
        textReachedAgent: false,
      });
      // One byte-layer call, not a retry.
      expect(terminalSubmit.calls).toHaveLength(1);
    });

    it('reports "Not sent: <reason>." without claiming nothing was typed, and does not restart, when the hold came after typing began', async () => {
      // The burst typed the text, then a prompt opened before the Enter. The
      // text is in the agent's prompt, so a held message must not be put back
      // on hold as if none of it had gone: the key stays absent.
      const { reports, escalate } = scheduleEscalatableBurst();
      await tick();
      terminalSubmit.finishLatest({
        outcome: 'failed',
        unconfirmedCommands: ['/code-review'],
        deliveries: [{ text: '/code-review', firstSentAt: null, confirmed: false }],
        heldBy: PROMPT_OPEN,
      });
      await letEscalationWindowPass();

      expect(escalate).not.toHaveBeenCalled();
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        outcome: 'failed',
        escalated: false,
        reason: `Not sent: ${PROMPT_OPEN}.`,
      });
      expect('textReachedAgent' in reports[0]).toBe(false);
    });

    it('reports an Enter that reached a permission prompt as its own failed outcome, never retried and never restarted', async () => {
      const { reports, escalate, verifier } = scheduleEscalatableBurst();
      await tick();
      terminalSubmit.finishLatest({
        outcome: 'failed',
        unconfirmedCommands: ['/code-review'],
        deliveries: [{ text: '/code-review', firstSentAt: FIRST_ENTER_AT, confirmed: false }],
        reachedPermissionPrompt: true,
      });
      await letEscalationWindowPass();
      // Long enough for a late-confirmation poll to have run if one were started.
      vi.advanceTimersByTime(5_000);
      await tick();

      expect(escalate).not.toHaveBeenCalled();
      expect(verifier).not.toHaveBeenCalled();
      expect(terminalSubmit.calls).toHaveLength(1);
      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        outcome: 'failed',
        escalated: false,
        reason: 'An Enter reached a permission prompt, so it may have answered it.',
        reachedPermissionPrompt: true,
      });
      // The Enter was pressed, so the text did reach the agent.
      expect('textReachedAgent' in reports[0]).toBe(false);
    });
  });

  describe('cancel', () => {
    it('aborts in-flight delivery via AbortController', async () => {
      sessionManager.registry.set('s1', { status: 'running' });

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/test')]);
      await tick();
      expect(terminalSubmit.calls[0].aborted).toBe(false);

      scheduler.cancel('task-1');
      await tick();

      expect(terminalSubmit.calls[0].aborted).toBe(true);
    });

    // A burst the keys guard is holding (a tool call still open) is aborted
    // before it types anything. Its report says nothing reached the agent, so
    // a superseded enter row reads "before the message was sent". Red: the
    // report left `textReachedAgent` unset, which reads as "while sending".
    it('reports an in-flight burst aborted before it typed a command as never reaching the agent', async () => {
      sessionManager.registry.set('s1', { status: 'running' });
      const onOutcome = vi.fn();

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('Start on this')], { onOutcome });
      await tick();
      scheduler.cancel('task-1');
      await tick();

      expect(onOutcome).toHaveBeenCalledTimes(1);
      expect(onOutcome.mock.calls[0][0]).toMatchObject({ outcome: 'cancelled', textReachedAgent: false });
    });

    it('reports an in-flight burst aborted after it typed a command without claiming nothing reached the agent', async () => {
      sessionManager.registry.set('s1', { status: 'running' });
      terminalSubmit.nextResult = { ...terminalSubmit.nextResult, deliveries: [{ text: 'Start on this', firstSentAt: null, confirmed: false }] };
      const onOutcome = vi.fn();

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('Start on this')], { onOutcome });
      await tick();
      scheduler.cancel('task-1');
      await tick();

      expect(onOutcome).toHaveBeenCalledTimes(1);
      expect(onOutcome.mock.calls[0][0].outcome).toBe('cancelled');
      expect(onOutcome.mock.calls[0][0].textReachedAgent).toBeUndefined();
    });

    it('drops queued follow-up sequences', async () => {
      sessionManager.registry.set('s1', { status: 'running' });

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/first')]);
      await tick();
      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/second')]);
      await tick();

      scheduler.cancel('task-1');
      terminalSubmit.finishLatest();
      await tick();

      expect(terminalSubmit.calls.some((call) => MockTerminalSubmit.texts(call).includes('/second'))).toBe(false);
    });

    it('removes deferred listeners (freshlySpawned was waiting)', async () => {
      sessionManager.registry.set('s1', { status: 'running' });

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/test')], { freshlySpawned: true });
      await tick();

      scheduler.cancel('task-1');
      sessionManager.emitActivity('s1', 'thinking');
      await tick();

      expect(terminalSubmit.calls).toHaveLength(0);
    });

    it('exit event during deferred wait cancels the injection', async () => {
      sessionManager.registry.set('s1', { status: 'running' });

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/test')], { freshlySpawned: true });
      await tick();
      sessionManager.emitExit('s1');
      sessionManager.emitActivity('s1', 'thinking');
      await tick();

      expect(terminalSubmit.calls).toHaveLength(0);
    });

    it('reports a waiting burst it drops as cancelled, with nothing typed', async () => {
      // A held message riding this burst settles from its report. Dropped in
      // silence, the burst left the message claimed with nothing to deliver it.
      sessionManager.registry.set('s1', { status: 'running' });
      const reports: InjectionReport[] = [];

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('Review the diff')], {
        freshlySpawned: true,
        onOutcome: (report) => reports.push(report),
      });
      await tick();
      scheduler.cancel('task-1');
      await tick();

      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({ outcome: 'cancelled', commands: ['Review the diff'], textReachedAgent: false });
      expect(terminalSubmit.calls).toHaveLength(0);
    });

    it('reports each queued follow-up it drops as cancelled', async () => {
      sessionManager.registry.set('s1', { status: 'running' });
      const followUpReports: InjectionReport[] = [];

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/first')]);
      await tick();
      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/second')], { onOutcome: (report) => followUpReports.push(report) });
      await tick();
      scheduler.cancel('task-1');
      terminalSubmit.finishLatest();
      await tick();

      expect(followUpReports).toEqual([expect.objectContaining({ outcome: 'cancelled', commands: ['/second'], textReachedAgent: false })]);
    });

    it('reports a burst whose session exits while it waits once, as failed with nothing typed', async () => {
      sessionManager.registry.set('s1', { status: 'running' });
      const reports: InjectionReport[] = [];

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/test')], {
        freshlySpawned: true,
        onOutcome: (report) => reports.push(report),
      });
      await tick();
      sessionManager.emitExit('s1');
      await tick();

      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({ outcome: 'failed', textReachedAgent: false });
    });
  });

  /**
   * `InjectionReport.textReachedAgent: false` is how a held message learns that
   * nothing of it reached the agent, so it goes back on hold instead of being
   * marked failed. Every report site that ends before the first keystroke must
   * set it, each burst must be reported exactly once, and a burst whose typing
   * began must carry no `textReachedAgent` key at all (absent means "typing
   * began, or the reporter cannot tell"; `false` would be a false claim there).
   * Each burst gets its own `reports` array so "exactly once" is attributable.
   */
  describe('textReachedAgent: reports for bursts that end before anything is typed', () => {
    it('reports a schedule against a session that is gone once, with nothing typed', () => {
      // No registry row at all. An `exited` row would take the immediate path
      // and start a burst, because the scheduler only checks for a missing row.
      const reports: InjectionReport[] = [];

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('Review the diff')], {
        onOutcome: (report) => reports.push(report),
      });

      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        outcome: 'failed',
        commands: ['Review the diff'],
        reason: 'The session was no longer running.',
        textReachedAgent: false,
      });
      expect(terminalSubmit.calls).toHaveLength(0);
    });

    it('reports a deferred burst whose session exits during the turn wait once, with nothing typed', async () => {
      sessionManager.registry.set('s1', { status: 'running' });
      // Thinking, so the quiet window can never complete the wait on its own.
      sessionManager.activity.s1 = 'thinking';
      const reports: InjectionReport[] = [];

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/code-review')], {
        mode: 'deferred',
        onOutcome: (report) => reports.push(report),
      });
      await tick();
      expect(reports).toHaveLength(0);

      sessionManager.emitExit('s1');
      await tick();

      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        outcome: 'failed',
        commands: ['/code-review'],
        reason: 'The session exited before its turn finished, so the command was not sent.',
        textReachedAgent: false,
      });

      // Run the clock past the 120s turn-wait timeout: an exit that fell through
      // to the timeout branch would deliver, or report a second time.
      vi.advanceTimersByTime(130_000);
      await tick();
      expect(reports).toHaveLength(1);
      expect(terminalSubmit.calls).toHaveLength(0);
      expect(scheduler.hasPending('task-1')).toBe(false);
    });

    it('reports a deferred burst a newer deferred burst supersedes once, as cancelled with nothing typed', async () => {
      sessionManager.registry.set('s1', { status: 'running' });
      sessionManager.activity.s1 = 'thinking';
      const supersededReports: InjectionReport[] = [];
      const replacementReports: InjectionReport[] = [];

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/first')], {
        mode: 'deferred',
        onOutcome: (report) => supersededReports.push(report),
      });
      await tick();
      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/second')], {
        mode: 'deferred',
        onOutcome: (report) => replacementReports.push(report),
      });

      // Reported synchronously, the moment the newer burst takes the slot.
      expect(supersededReports).toHaveLength(1);
      expect(supersededReports[0]).toMatchObject({
        outcome: 'cancelled',
        commands: ['/first'],
        reason: 'A newer command for this task replaced it before it was sent.',
        textReachedAgent: false,
      });
      expect(replacementReports).toHaveLength(0);

      // Let the replacement's turn complete and deliver. The superseded wait was
      // aborted, and its stale continuation must stay silent.
      await tick();
      sessionManager.emitActivity('s1', 'idle');
      await tick();
      vi.advanceTimersByTime(1600);
      await tick();
      terminalSubmit.finishLatest({ outcome: 'confirmed' });
      await tick();

      expect(supersededReports).toHaveLength(1);
      expect(replacementReports).toHaveLength(1);
      expect(replacementReports[0].outcome).toBe('confirmed');
    });

    it('reports a waiting fresh-spawn burst a newer fresh-spawn burst replaces once, as cancelled with nothing typed', async () => {
      // The second schedule must be freshlySpawned too. An immediate-mode second
      // schedule on a running session does not take this branch at all.
      sessionManager.registry.set('s1', { status: 'running' });
      const replacedReports: InjectionReport[] = [];
      const currentReports: InjectionReport[] = [];

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/first')], {
        freshlySpawned: true,
        onOutcome: (report) => replacedReports.push(report),
      });
      await tick();
      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/second')], {
        freshlySpawned: true,
        onOutcome: (report) => currentReports.push(report),
      });
      await tick();

      expect(replacedReports).toHaveLength(1);
      expect(replacedReports[0]).toMatchObject({
        outcome: 'cancelled',
        commands: ['/first'],
        reason: 'A newer command for this task replaced it before it was sent.',
        textReachedAgent: false,
      });
      expect(currentReports).toHaveLength(0);

      sessionManager.emitActivity('s1', 'thinking');
      await tick();
      expect(terminalSubmit.calls).toHaveLength(1);
      expect(MockTerminalSubmit.texts(terminalSubmit.calls[0])).toEqual(['/second']);
      terminalSubmit.finishLatest({ outcome: 'confirmed' });
      await tick();

      expect(replacedReports).toHaveLength(1);
      expect(currentReports).toHaveLength(1);
      expect(currentReports[0].outcome).toBe('confirmed');
    });

    it('reports the hard timeout while waiting on a freshly spawned session that shows no activity once, as failed with nothing typed', async () => {
      // Red for a double report: the hard-timer callback drops its own wait
      // before it calls `cancel`. Without that, `cancel` finds the pending wait
      // and reports it `cancelled` too, ahead of the `failed` report below.
      sessionManager.registry.set('s1', { status: 'running' });
      const reports: InjectionReport[] = [];

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/test')], {
        freshlySpawned: true,
        timeoutMs: 1000,
        onOutcome: (report) => reports.push(report),
      });
      await tick();

      vi.advanceTimersByTime(1500);
      await tick();

      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        outcome: 'failed',
        commands: ['/test'],
        reason: 'The agent never became ready, so the command was not sent.',
        textReachedAgent: false,
      });

      // Past the 30s fallback, then every late signal the dropped wait could
      // still have reacted to: none may report again or deliver.
      vi.advanceTimersByTime(60_000);
      sessionManager.emitSessionChanged('s1', { status: 'running' });
      sessionManager.emitActivity('s1', 'thinking');
      sessionManager.emitExit('s1');
      await tick();

      expect(reports).toHaveLength(1);
      expect(terminalSubmit.calls).toHaveLength(0);
    });

    it('reports the hard timeout after a queued session starts and still shows no activity', async () => {
      sessionManager.registry.set('s1', { status: 'queued' });
      const reports: InjectionReport[] = [];

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/test')], {
        freshlySpawned: true,
        timeoutMs: 1000,
        onOutcome: (report) => reports.push(report),
      });
      await tick();

      vi.advanceTimersByTime(5000);
      await tick();
      expect(reports).toHaveLength(0);

      sessionManager.emitSessionChanged('s1', { status: 'running' });
      await tick();
      vi.advanceTimersByTime(1500);
      await tick();

      expect(reports).toHaveLength(1);
      expect(reports[0]).toMatchObject({
        outcome: 'failed',
        commands: ['/test'],
        reason: 'The agent never became ready, so the command was not sent.',
        textReachedAgent: false,
      });
      expect(terminalSubmit.calls).toHaveLength(0);
    });

    it.each<{ label: string; result: Partial<SubmitKeystrokesResult> }>([
      { label: 'confirmed', result: { outcome: 'confirmed' } },
      { label: 'unconfirmed', result: { outcome: 'unconfirmed', unconfirmedCommands: ['/test'] } },
      { label: 'failed with no escalation handler', result: { outcome: 'failed', unconfirmedCommands: ['/test'] } },
    ])('leaves textReachedAgent off the report of a $label delivery, since typing began', async ({ result }) => {
      // Absent, not `false` and not `undefined`: the key must not exist, so a
      // held message does not mistake a typed command for one that never went.
      sessionManager.registry.set('s1', { status: 'running' });
      const reports: InjectionReport[] = [];

      scheduler.scheduleKeystrokes('task-1', 's1', [plain('/test')], {
        onOutcome: (report) => reports.push(report),
      });
      await tick();
      terminalSubmit.finishLatest(result);
      await tick();

      expect(reports).toHaveLength(1);
      expect(reports[0].outcome).toBe(result.outcome);
      expect('textReachedAgent' in reports[0]).toBe(false);
    });
  });

  describe('cancelAll', () => {
    it('aborts every pending and in-flight injection', async () => {
      sessionManager.registry.set('s1', { status: 'running' });
      sessionManager.registry.set('s2', { status: 'running' });

      scheduler.scheduleKeystrokes('task-a', 's1', [plain('/a')]);
      scheduler.scheduleKeystrokes('task-b', 's2', [plain('/b')], { freshlySpawned: true });
      await tick();

      scheduler.cancelAll();
      sessionManager.emitActivity('s1', 'thinking');
      sessionManager.emitActivity('s2', 'thinking');
      await tick();

      expect(terminalSubmit.calls.find((call) => MockTerminalSubmit.texts(call).includes('/a'))?.aborted).toBe(true);
      expect(terminalSubmit.calls.some((call) => MockTerminalSubmit.texts(call).includes('/b'))).toBe(false);
    });
  });

  describe('edge cases', () => {
    it('skips when commands array is empty', () => {
      sessionManager.registry.set('s1', { status: 'running' });
      scheduler.scheduleKeystrokes('task-1', 's1', []);
      expect(terminalSubmit.calls).toHaveLength(0);
    });
  });
});
