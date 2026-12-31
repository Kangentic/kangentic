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
import { BgShellWatcher } from '../../src/main/activity-engine/background-shell/watcher';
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
  /** Null: the session's PTY is on an SSH host. */
  let rootPid: number | null;
  /** True while the session's SSH link is down. */
  let linkDown: boolean;

  beforeEach(() => {
    vi.useFakeTimers();
    endedInTranscript = new Set();
    logged = [];
    probe = new RootOnlyProbe();
    turnEnds = 0;
    rootPid = ROOT_PID;
    linkDown = false;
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
        getSessionRootPid: () => rootPid,
        isActivityHeld: () => linkDown,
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

  /** `now` is the clock of the machine that wrote the records. */
  function monitorLaunch(taskId: string, expiresAfterMs?: number, now: number = Date.now()): SessionEvent[] {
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

  it('counts a time limit from when the start was read, not from a host clock that is behind', async () => {
    // The host's clock is 5 minutes behind, further than the 3 minute limit.
    telemetry.ingestEvents(SESSION_ID, monitorLaunch('bskewed01', 3 * MINUTE, Date.now() - 5 * MINUTE));
    const engineHolds = (): boolean => telemetry.activityEngine.getState(SESSION_ID)!.activeBackgroundShellIds.has('bskewed01');
    expect(openShellIds()).toEqual(['bskewed01']);

    await vi.advanceTimersByTimeAsync(4 * MINUTE - 5_000);
    expect(openShellIds()).toEqual(['bskewed01']);
    expect(engineHolds()).toBe(true);

    await vi.advanceTimersByTimeAsync(10_000);
    expect(openShellIds()).toEqual([]);
    expect(engineHolds()).toBe(false);
  });

  it('keeps a host session\'s Monitor past its limit while the link is down, and a grace after it returns', async () => {
    rootPid = null;
    // Registering again moves the watched session onto the host.
    telemetry.notifySessionSpawned(SESSION_ID);
    telemetry.ingestEvents(SESSION_ID, monitorLaunch('bhostmon1', 3 * MINUTE));
    linkDown = true;

    // Past the limit and its grace, and past the engine's five minute cap.
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(turnEnds).toBe(0);
    expect(telemetry.activityEngine.getState(SESSION_ID)!.activeBackgroundShellIds.has('bhostmon1')).toBe(true);
    expect(openShellIds()).toEqual(['bhostmon1']);

    linkDown = false;
    telemetry.noteLinkRestored([SESSION_ID]);
    await vi.advanceTimersByTimeAsync(MINUTE - 5_000);
    expect(turnEnds).toBe(0);
    expect(telemetry.activityEngine.getState(SESSION_ID)!.activeBackgroundShellIds.has('bhostmon1')).toBe(true);
    expect(openShellIds()).toEqual(['bhostmon1']);

    await vi.advanceTimersByTimeAsync(15_000);
    expect(openShellIds()).toEqual([]);
    expect(turnEnds).toBe(1);
  });

  it('gives a host session\'s background shell a fresh five minutes when the link returns', async () => {
    rootPid = null;
    telemetry.notifySessionSpawned(SESSION_ID);
    telemetry.ingestEvents(SESSION_ID, monitorLaunch('bhostrun1'));
    linkDown = true;
    await vi.advanceTimersByTimeAsync(10 * MINUTE);

    linkDown = false;
    telemetry.noteLinkRestored([SESSION_ID]);
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(turnEnds).toBe(0);
    expect(telemetry.getSessionActivity(SESSION_ID)).toBe('thinking');

    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(turnEnds).toBe(1);
    expect(openShellIds()).toEqual(['bhostrun1']);
  });

  it('gives the watcher only a start that names a shell, not a command reported in place of its id', () => {
    const noted = vi.spyOn(BgShellWatcher.prototype, 'noteBackgroundShellStarted');
    const now = Date.now();
    telemetry.ingestEvents(SESSION_ID, [
      { ts: now, type: EventType.Prompt, detail: 'build it' },
      { ts: now, type: EventType.BackgroundShellStart, tool: 'Bash', toolId: 'toolu_make', detail: 'make', detailIsCommand: true },
      { ts: now, type: EventType.BackgroundShellStart, tool: 'Bash', toolId: 'toolu_make', detail: 'bmake0001' },
    ]);

    expect(noted.mock.calls.map((call) => call[1])).toEqual(['bmake0001']);
    noted.mockRestore();
  });

  it('closes the ledger on the transcript\'s end notice even after the engine drained the shell on a guess', async () => {
    telemetry.ingestEvents(SESSION_ID, monitorLaunch('bguessed1'));
    // An engine-only drain, as the escape hatch makes: the ledger keeps it.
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

  it('closes the ledger entry of an already drained shell the agent marks a service', () => {
    // The engine's cap drops a shell the ledger keeps, and a workflow's nudge
    // still tells the agent to mark it.
    telemetry.ingestEvents(SESSION_ID, monitorLaunch('bsvcdrain'));
    telemetry.activityEngine.markBackgroundShellEnded(SESSION_ID, 'bsvcdrain');
    expect(openShellIds()).toEqual(['bsvcdrain']);

    const outcomes = telemetry.markBackgroundShellsAsServices(SESSION_ID, ['bsvcdrain']);

    expect(outcomes).toEqual([{ shellId: 'bsvcdrain', outcome: 'pending' }]);
    expect(openShellIds()).toEqual([]);
  });

  it('opens no ledger entry for a shell marked a service before its start', () => {
    telemetry.markBackgroundShellsAsServices(SESSION_ID, ['bsvcearly']);
    telemetry.ingestEvents(SESSION_ID, monitorLaunch('bsvcearly'));

    // The engine tracks the shell as a service, so the start was processed.
    expect(telemetry.activityEngine.getState(SESSION_ID)!.exemptBackgroundShellIds.has('bsvcearly')).toBe(true);
    expect(openShellIds()).toEqual([]);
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

    // The watcher runs on a poll and can be switched off, so `getOpenWork` leaves out a holder past
    // its limit by itself.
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
