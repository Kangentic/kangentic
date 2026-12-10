/**
 * How a background holder's end reaches the open-work ledger, through the real
 * SessionTelemetry: its activity engine, its ledger and its bg-shell watcher,
 * wired as production wires them (src/main/activity-engine/session-telemetry.ts).
 *
 * Two ends used to be lost, and a workflow's step check then read dead
 * holders as running work for hours:
 * - A holder the engine drained on a guess kept its ledger entry, and the
 *   transcript's own end notice for it never reached the ledger: the watcher
 *   asked only about ids the engine still tracked.
 * - A Monitor whose end notice the CLI reworded was never seen ending at all.
 *   Its own `timeoutMs` now bounds it.
 *
 * Test tier: Unit. The probe reports the CLI's root as alive with no
 * descendants, and the transcript is a scripted callback, so no OS process
 * and no file is involved.
 */
import { describe, it, expect, afterEach, vi, beforeEach } from 'vitest';
import { SessionTelemetry } from '../../src/main/activity-engine/session-telemetry';
import { BACKGROUND_HOLD_ID } from '../../src/main/activity-engine/background-shell/background-hold-id';
import type { ProcessInfo, ProcessTreeProbe } from '../../src/main/activity-engine/background-shell/process-tree';
import { EventType, type SessionEvent } from '../../src/shared/types';

const SESSION_ID = 'session-1';
const ROOT_PID = 4321;
const MINUTE = 60_000;

/** The CLI's root process, alive, with nothing under it but what a test adds. */
class RootOnlyProbe implements ProcessTreeProbe {
  children: ProcessInfo[] = [];
  isAlive(pid: number): boolean {
    return pid === ROOT_PID;
  }
  async listAllProcesses(): Promise<ProcessInfo[]> {
    return [{ pid: ROOT_PID, ppid: 1, comm: 'claude' }, ...this.children];
  }
  async listDescendants(): Promise<ProcessInfo[]> {
    return [];
  }
  dispose(): void {
    // Nothing long-lived to release.
  }
}

describe('SessionTelemetry: a background holder\'s end reaches the open-work ledger', () => {
  let telemetry: SessionTelemetry;
  /** Shell ids whose end notice the transcript holds. */
  let endedInTranscript: Set<string>;
  /** What the activity log got. */
  let logged: SessionEvent[];
  let probe: RootOnlyProbe;
  let turnEnds: number;

  beforeEach(() => {
    vi.useFakeTimers();
    endedInTranscript = new Set();
    logged = [];
    probe = new RootOnlyProbe();
    turnEnds = 0;
    telemetry = new SessionTelemetry(
      {
        onUsageChange: () => {},
        onActivityChange: () => {},
        onEvent: (_sessionId, event) => { logged.push(event); },
        onIdleTimeout: () => {},
        onPlanExit: () => {},
        onPRCandidate: () => {},
        requestSuspend: () => {},
        onTurnEnded: () => { turnEnds += 1; },
        isSessionRunning: () => true,
        getSessionRootPid: () => ROOT_PID,
        reportTerminatedBackgroundShells: (_sessionId, shellIds) => shellIds.filter((shellId) => endedInTranscript.has(shellId)),
      },
      { processTreeProbe: probe },
    );
    telemetry.initSession(SESSION_ID);
    telemetry.notifySessionSpawned(SESSION_ID);
  });

  afterEach(() => {
    telemetry.dispose();
    vi.useRealTimers();
  });

  function monitorLaunch(taskId: string, expiresAfterMs?: number): SessionEvent[] {
    const now = Date.now();
    return [
      { ts: now, type: EventType.Prompt, detail: 'watch the build' },
      { ts: now, type: EventType.ToolStart, tool: 'Monitor', toolId: `toolu_${taskId}`, detail: 'tail -f build.log' },
      {
        ts: now,
        type: EventType.BackgroundShellStart,
        tool: 'Monitor',
        toolId: `toolu_${taskId}`,
        detail: taskId,
        ...(expiresAfterMs !== undefined ? { expiresAfterMs } : {}),
      },
      { ts: now, type: EventType.Idle },
    ];
  }

  const openShellIds = (): string[] => telemetry.getOpenWork(SESSION_ID).backgroundShells.map((shell) => shell.id);

  it('ends a Monitor at its own time limit, a grace past it, with no end notice the parser knows', async () => {
    telemetry.ingestEvents(SESSION_ID, monitorLaunch('b3mntbkwh', 3 * MINUTE));
    expect(openShellIds()).toEqual(['b3mntbkwh']);
    expect(telemetry.getOpenWork(SESSION_ID).backgroundShells[0].command).toBe('tail -f build.log');
    expect(telemetry.getSessionActivity(SESSION_ID)).toBe('thinking');

    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(openShellIds()).toEqual(['b3mntbkwh']);

    await vi.advanceTimersByTimeAsync(MINUTE + 5_000);
    expect(openShellIds()).toEqual([]);
    expect(telemetry.activityEngine.getState(SESSION_ID)!.activeBackgroundShellIds.size).toBe(0);
  });

  it('closes the ledger on the transcript\'s end notice even after the engine drained the shell on a guess', async () => {
    telemetry.ingestEvents(SESSION_ID, monitorLaunch('bguessed1'));
    // An engine-only drain, as the quiet-output reclaim does: the ledger keeps it.
    telemetry.activityEngine.markBackgroundShellEnded(SESSION_ID, 'bguessed1');
    expect(telemetry.activityEngine.getState(SESSION_ID)!.activeBackgroundShellIds.has('bguessed1')).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(openShellIds()).toEqual(['bguessed1']);

    endedInTranscript.add('bguessed1');
    await vi.advanceTimersByTimeAsync(10_000);

    expect(openShellIds()).toEqual([]);
  });

  it('logs the end of a hold the agent marked a service, which the engine and ledger no longer count as open', () => {
    // isEndOfUnopenedHold drops an end for a hold nothing has open, but the
    // engine still tracks a service in its exempt set, so its end is real.
    const now = Date.now();
    telemetry.ingestEvents(SESSION_ID, [
      { ts: now, type: EventType.Prompt, detail: 'start the server' },
      { ts: now, type: EventType.BackgroundShellStart, detail: BACKGROUND_HOLD_ID },
      { ts: now, type: EventType.Idle },
    ]);
    telemetry.markBackgroundShellsAsServices(SESSION_ID, [BACKGROUND_HOLD_ID]);
    const state = telemetry.activityEngine.getState(SESSION_ID)!;
    expect(state.exemptBackgroundShellIds.has(BACKGROUND_HOLD_ID)).toBe(true);
    expect(openShellIds()).toEqual([]);

    telemetry.ingestEvents(SESSION_ID, [{ ts: now + 1, type: EventType.BackgroundShellEnd, detail: BACKGROUND_HOLD_ID }]);
    expect(logged.filter((event) => event.type === EventType.BackgroundShellEnd).map((event) => event.detail)).toEqual([BACKGROUND_HOLD_ID]);
  });

  // An agent that says only whether everything is done (Antigravity's `fullyIdle`), on its turn end,
  // as `appendBackgroundHold` writes it. Nothing fires when the work ends by itself, so a missed
  // close must end some other way, or it holds the task and a workflow's step check for good.
  describe('the one hold of an agent that reports "all done" as a boolean', () => {
    const LIMIT = 30 * MINUTE;

    function turn(fullyIdle: boolean): SessionEvent[] {
      const now = Date.now();
      return [
        { ts: now, type: EventType.Prompt, detail: 'run the tests' },
        fullyIdle
          ? { ts: now, type: EventType.BackgroundShellEnd, detail: BACKGROUND_HOLD_ID }
          : { ts: now, type: EventType.BackgroundShellStart, detail: BACKGROUND_HOLD_ID, expiresAfterMs: LIMIT },
        { ts: now, type: EventType.Idle },
      ];
    }
    const engineHolds = (): boolean => telemetry.activityEngine.getState(SESSION_ID)!.activeBackgroundShellIds.has(BACKGROUND_HOLD_ID);

    /** The activity once a turn end has settled. */
    async function settledActivity(): Promise<string | undefined> {
      await vi.advanceTimersByTimeAsync(10_000);
      return telemetry.getSessionActivity(SESSION_ID);
    }

    it('holds the task past the turn end, until a turn that ends with nothing running', async () => {
      telemetry.ingestEvents(SESSION_ID, turn(false));
      expect(await settledActivity()).toBe('thinking');
      expect(openShellIds()).toEqual([BACKGROUND_HOLD_ID]);

      telemetry.ingestEvents(SESSION_ID, turn(true));
      expect(await settledActivity()).toBe('idle');
      expect(openShellIds()).toEqual([]);
    });

    // A session on an SSH host has no pid here, so no watcher cycle ends its holders.
    it('counts as over a minute past its limit with no watcher to end it', async () => {
      telemetry.notifySessionEnded(SESSION_ID);
      telemetry.ingestEvents(SESSION_ID, turn(false));
      await vi.advanceTimersByTimeAsync(LIMIT + MINUTE - 1_000);
      expect(openShellIds()).toEqual([BACKGROUND_HOLD_ID]);

      await vi.advanceTimersByTimeAsync(1_000);
      expect(openShellIds()).toEqual([]);
    });

    it('keeps the hold open through a second turn, taking the later limit', async () => {
      telemetry.ingestEvents(SESSION_ID, turn(false));
      await vi.advanceTimersByTimeAsync(25 * MINUTE);
      telemetry.ingestEvents(SESSION_ID, turn(false));
      // 35 minutes in: past the first limit and its grace, inside the second limit.
      await vi.advanceTimersByTimeAsync(10 * MINUTE);
      expect(openShellIds()).toEqual([BACKGROUND_HOLD_ID]);

      // The second limit is 25 + 30 = 55 minutes in; its grace ends a minute later.
      await vi.advanceTimersByTimeAsync(20 * MINUTE - 1_000);
      expect(openShellIds()).toEqual([BACKGROUND_HOLD_ID]);
      await vi.advanceTimersByTimeAsync(MINUTE + 1_000);
      expect(openShellIds()).toEqual([]);
    });

    it('opens the hold again at a turn after its limit and grace passed, with no watcher to close it', async () => {
      telemetry.notifySessionEnded(SESSION_ID);
      telemetry.ingestEvents(SESSION_ID, turn(false));
      const firstSince = telemetry.getOpenWork(SESSION_ID).backgroundShells[0].since;
      // Limit and grace pass without the expiry timer closing it.
      vi.setSystemTime(Date.now() + LIMIT + MINUTE + 1_000);
      telemetry.ingestEvents(SESSION_ID, turn(false));

      const holds = telemetry.getOpenWork(SESSION_ID).backgroundShells;
      expect(holds.map((shell) => shell.id)).toEqual([BACKGROUND_HOLD_ID]);
      expect(holds[0].since).toBe(Date.now());
      expect(holds[0].since).toBeGreaterThan(firstSince);
    });

    it('logs no end for an ordinary turn, which opened no hold', async () => {
      telemetry.ingestEvents(SESSION_ID, turn(true));
      expect(logged.map((event) => event.type)).toEqual([EventType.Prompt, EventType.Idle]);
      expect(await settledActivity()).toBe('idle');
    });

    it('lets the task go after five quiet minutes, and a later end still closes the record of it', async () => {
      telemetry.ingestEvents(SESSION_ID, turn(false));
      await vi.advanceTimersByTimeAsync(4 * MINUTE);
      expect(turnEnds).toBe(0);
      await vi.advanceTimersByTimeAsync(2 * MINUTE);
      expect(engineHolds()).toBe(false);
      // The turn end the column's rows and a workflow's held move wait for.
      expect(turnEnds).toBe(1);
      expect(telemetry.getSessionActivity(SESSION_ID)).toBe('idle');
      expect(openShellIds()).toEqual([BACKGROUND_HOLD_ID]);

      telemetry.ingestEvents(SESSION_ID, turn(true));
      expect(openShellIds()).toEqual([]);
    });

    // Measured on agy 1.5.28: a subagent's own commands are the session's shells too, so the watcher adopts
    // the first one, and its exit says nothing about the subagent, which had not reported yet.
    it('holds past five minutes while a command runs, and is not ended by that one process exiting', async () => {
      await settledActivity();
      probe.children = [{ pid: 5000, ppid: ROOT_PID, comm: 'bash' }];
      telemetry.ingestEvents(SESSION_ID, turn(false));
      await vi.advanceTimersByTimeAsync(12 * MINUTE);
      expect(engineHolds()).toBe(true);
      expect(turnEnds).toBe(0);

      probe.children = [];
      expect(await settledActivity()).toBe('thinking');
      expect(openShellIds()).toEqual([BACKGROUND_HOLD_ID]);
      expect(turnEnds).toBe(0);

      // The end agy reports, here as its status line does for a command killed from `/tasks`.
      telemetry.ingestEvents(SESSION_ID, [{ ts: Date.now(), type: EventType.BackgroundShellEnd, detail: BACKGROUND_HOLD_ID }]);
      expect(await settledActivity()).toBe('idle');
      expect(openShellIds()).toEqual([]);
      expect(turnEnds).toBe(1);
    });

    it('closes its record at its own time limit when no end ever comes', async () => {
      telemetry.ingestEvents(SESSION_ID, turn(false));
      await vi.advanceTimersByTimeAsync(LIMIT);
      expect(openShellIds()).toEqual([BACKGROUND_HOLD_ID]);
      await vi.advanceTimersByTimeAsync(MINUTE + 5_000);
      expect(openShellIds()).toEqual([]);
    });

    it('releases the task on an interrupt, and the next full stop closes the record', () => {
      telemetry.ingestEvents(SESSION_ID, turn(false));
      telemetry.ingestEvents(SESSION_ID, [{ ts: Date.now(), type: EventType.Interrupted }]);
      expect(engineHolds()).toBe(false);
      expect(telemetry.getSessionActivity(SESSION_ID)).toBe('idle');

      telemetry.ingestEvents(SESSION_ID, turn(true));
      expect(openShellIds()).toEqual([]);
    });

    it('holds again, with a full time limit, after the last hold ended', async () => {
      telemetry.ingestEvents(SESSION_ID, turn(false));
      await vi.advanceTimersByTimeAsync(20 * MINUTE);
      telemetry.ingestEvents(SESSION_ID, turn(true));
      telemetry.ingestEvents(SESSION_ID, turn(false));
      expect(await settledActivity()).toBe('thinking');
      await vi.advanceTimersByTimeAsync(20 * MINUTE);
      expect(openShellIds()).toEqual([BACKGROUND_HOLD_ID]);
    });
  });
});
