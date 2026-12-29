/**
 * The settler a refused start (SPAWN_REFUSED_LIVE, Sentry DESKTOP-6M) asks what became of the PTY beside it.
 * Runs the real settler over injected asks and a fake clock, so no timer and no shell runs.
 *
 * What a user loses if it breaks: a second agent started beside a live one on the same conversation (a hangup of a
 * PTY a record still names), a start refused for good when its sibling was merely exiting, or a task lock held for
 * twice the wait.
 */
import { describe, expect, it, vi } from 'vitest';
import type { HelperSessionRecord } from '../../src/main/remote/protocol/messages';
import {
  createLiveSpawnRefusalSettler,
  isClearedRefusal,
  siblingHostRemoval,
  type LetGoTerminal,
  type LiveSpawnRefusalDeps,
} from '../../src/main/remote/live-spawn-refusal';

const INPUT = { hostId: 'host-a', taskId: 'task-1', projectId: 'project-1', sessionId: 'session-new' };
const WAIT_MS = 1_000;
const POLL_MS = 100;

function record(sessionId: string, overrides: Partial<HelperSessionRecord> = {}): HelperSessionRecord {
  return { sessionId, taskId: 'task-1', projectId: 'project-1', pid: 4100, alive: true, exitCode: null, wirePtyId: null, inAltScreen: false, ...overrides } as HelperSessionRecord;
}

interface Rig {
  deps: LiveSpawnRefusalDeps;
  snapshot: ReturnType<typeof vi.fn>;
  hangUp: ReturnType<typeof vi.fn>;
  runningRecordIds: ReturnType<typeof vi.fn>;
  kill: ReturnType<typeof vi.fn>;
  settleGone: ReturnType<typeof vi.fn>;
  clock: { time: number };
}

/**
 * `snapshots` answers in turn (the last for good). A function entry lets a test change what the host holds as the
 * clock moves. A hangup that resolves takes its sessions off every later snapshot only when `hangUpClears` is set.
 */
function makeRig(options: {
  snapshots: Array<HelperSessionRecord[] | (() => HelperSessionRecord[]) | Error>;
  held?: string[];
  running?: string[] | Error;
  hangUp?: () => Promise<number>;
  /** The terminals this app has let go of, read as often as the settler asks. */
  letGo?: Map<string, LetGoTerminal>;
  waitMs?: number;
}): Rig {
  const clock = { time: 10_000 };
  let asked = 0;
  const snapshot = vi.fn(async () => {
    const answer = options.snapshots[Math.min(asked, options.snapshots.length - 1)];
    asked += 1;
    if (answer instanceof Error) throw answer;
    return { sessions: typeof answer === 'function' ? answer() : answer };
  });
  const runningRecordIds = vi.fn(() => {
    if (options.running instanceof Error) throw options.running;
    return new Set(options.running ?? []);
  });
  const hangUp = vi.fn(options.hangUp ?? (async () => 1));
  const kill = vi.fn();
  const settleGone = vi.fn();
  const deps: LiveSpawnRefusalDeps = {
    snapshot,
    heldHere: () => new Set(options.held ?? options.letGo?.keys() ?? []),
    letGo: () => options.letGo ?? new Map(),
    kill,
    settleGone,
    runningRecordIds,
    hangUp,
    now: () => clock.time,
    sleep: async (milliseconds) => { clock.time += milliseconds; },
    waitMs: options.waitMs ?? WAIT_MS,
    pollMs: POLL_MS,
  };
  return { deps, snapshot, hangUp, runningRecordIds, kill, settleGone, clock };
}

describe('settling a refused start', () => {
  it('is cleared when nothing else of the task is alive, ignoring other tasks, dead records and the start\'s own session', async () => {
    const rig = makeRig({
      snapshots: [[
        record('other-task', { taskId: 'task-2' }),
        record('own-session', { sessionId: 'session-new' }),
        record('finished', { alive: false }),
      ]],
    });

    const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

    expect(settlement.outcome).toBe('cleared');
    expect(rig.hangUp).not.toHaveBeenCalled();
    expect(rig.runningRecordIds).not.toHaveBeenCalled();
  });

  it('never hangs up another task\'s PTY or the refused start\'s own session beside a real sibling', async () => {
    const rig = makeRig({
      snapshots: [() => [record('sibling'), record('other-task', { taskId: 'task-2' }), record('session-new')], () => []],
    });

    const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

    expect(settlement.outcome).toBe('ended_unowned');
    expect([...rig.hangUp.mock.calls[0][2] as Set<string>]).toEqual(['sibling']);
  });

  it('could_not_ask when the project\'s records cannot be read, and hangs nothing up', async () => {
    const rig = makeRig({ snapshots: [[record('stray')]], running: new Error('the project\'s records are not open') });

    const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

    expect(settlement.outcome).toBe('could_not_ask');
    expect(rig.hangUp).not.toHaveBeenCalled();
  });

  it('hangup_failed when the hangup rejects', async () => {
    const rig = makeRig({ snapshots: [[record('stray')]], hangUp: async () => { throw new Error('still running'); } });

    const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

    expect(settlement.outcome).toBe('hangup_failed');
  });

  it('pending_take_back when a running record names the PTY, and ends nothing', async () => {
    const rig = makeRig({ snapshots: [[record('waiting')]], running: ['waiting'] });

    const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

    expect(settlement.outcome).toBe('pending_take_back');
    expect(rig.hangUp).not.toHaveBeenCalled();
    expect(settlement.liveSessionIds).toEqual(['waiting']);
  });

  it('is ended_unowned straight after a resolved hangup of only unowned records, with the remaining budget and no further poll', async () => {
    const rig = makeRig({
      snapshots: [[record('stray-a'), record('stray-b', { pid: 4200 })]],
      running: ['elsewhere'],
      hangUp: async () => {
        rig.clock.time += 300;
        return 2;
      },
    });

    const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

    expect(settlement.outcome).toBe('ended_unowned');
    expect(rig.snapshot).toHaveBeenCalledTimes(1);
    expect(rig.hangUp).toHaveBeenCalledTimes(1);
    const [hostId, projectId, sessionIds, keepSessionIds, waitMs] = rig.hangUp.mock.calls[0];
    expect([hostId, projectId]).toEqual(['host-a', 'project-1']);
    expect([...sessionIds as Set<string>].sort()).toEqual(['stray-a', 'stray-b']);
    expect([...keepSessionIds as Set<string>]).toEqual(['elsewhere']);
    // The hangup is handed the whole budget, as nothing has passed since the start.
    expect(waitMs).toBe(WAIT_MS);
    expect(settlement.liveSessionIds).toEqual([]);
    expect(settlement.ranForMs).toBe(300);
  });

  it('hands the hangup only what is left of the budget', async () => {
    const rig = makeRig({ snapshots: [[record('stray')]] });
    const askedAtStart = rig.deps.snapshot;
    rig.deps.snapshot = async (hostId) => {
      rig.clock.time += 400;
      return askedAtStart(hostId);
    };

    await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

    expect(rig.hangUp.mock.calls[0][4]).toBe(WAIT_MS - 400);
  });

  describe('beside a PTY this app holds', () => {
    it('is cleared_by_wait when it exits within the wait, and lists the last live ids it saw', async () => {
      const rig = makeRig({ snapshots: [[record('ours')], [record('ours')], []], held: ['ours'] });

      const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

      expect(settlement.outcome).toBe('cleared_by_wait');
      expect(rig.hangUp).not.toHaveBeenCalled();
      expect(rig.runningRecordIds).not.toHaveBeenCalled();
      expect(settlement.liveSessionIds).toEqual([]);
    });

    it('is still_live when it never exits, once the one budget has passed, naming the ids it last saw', async () => {
      const rig = makeRig({ snapshots: [[record('ours')]], held: ['ours'] });

      const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

      expect(settlement.outcome).toBe('still_live');
      expect(settlement.liveSessionIds).toEqual(['ours']);
      expect(settlement.ranForMs).toBeGreaterThanOrEqual(WAIT_MS);
      expect(settlement.ranForMs).toBeLessThan(WAIT_MS + POLL_MS * 2);
    });
  });

  // Sentry DESKTOP-6S: the settler only polled these, for a kill that had been lost or had not been enough.
  describe('beside a terminal this app has let go of', () => {
    const START_MS = 10_000;
    /** The settler's own budget, which has to hold a grace, a kill, another grace and the hangup. */
    const BUDGET_MS = 5_000;

    /** One let-go terminal, alive on the host until `gone` is called. */
    function letGoRig(terminal: LetGoTerminal, options: { running?: string[] | Error; waitMs?: number } = {}) {
      let alive = true;
      const letGo = new Map([['old', terminal]]);
      const gone = (): void => { alive = false; };
      const rig = makeRig({
        snapshots: [() => [record('old', { alive, exitCode: alive ? null : 129 })]],
        letGo,
        waitMs: options.waitMs ?? BUDGET_MS,
        ...(options.running ? { running: options.running } : {}),
        hangUp: async () => { gone(); return 1; },
      });
      return { ...rig, letGo, gone };
    }

    it('hangs one up at once when its kill was sent long ago, and the start goes on', async () => {
      const rig = letGoRig({ killSentAtMs: START_MS - 60 * 60_000, parked: false }, { running: ['elsewhere'] });

      const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

      expect(settlement).toMatchObject({ outcome: 'ended_let_go', oldKill: 'over_10m', ranForMs: 0 });
      expect(isClearedRefusal(settlement.outcome)).toBe(true);
      expect(rig.hangUp).toHaveBeenCalledTimes(1);
      const [, , sessionIds, keepSessionIds, waitMs] = rig.hangUp.mock.calls[0];
      expect([...sessionIds as Set<string>]).toEqual(['old']);
      expect([...keepSessionIds as Set<string>]).toEqual(['elsewhere']);
      expect(waitMs).toBe(BUDGET_MS);
      expect(rig.kill).not.toHaveBeenCalled();
      // The host lost the PTY's id over a restart in one of the two cases, and then delivers no exit for it.
      expect(rig.settleGone).toHaveBeenCalledWith('host-a', 'old', 129);
    });

    it('leaves one killed a moment ago the grace of any kill, and takes its own exit when it comes', async () => {
      const rig = letGoRig({ killSentAtMs: START_MS - 100, parked: false });
      const { sleep } = rig.deps;
      rig.deps.sleep = async (milliseconds) => {
        await sleep?.(milliseconds);
        if (rig.clock.time >= START_MS + 1_000) rig.gone();
      };

      const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

      expect(settlement).toMatchObject({ outcome: 'cleared_by_wait', oldKill: 'under_5s' });
      expect(rig.hangUp).not.toHaveBeenCalled();
    });

    it('waits out a parked terminal\'s grace and the kill\'s own after it, then hangs it up, inside the one budget', async () => {
      const rig = letGoRig({ killSentAtMs: null, parked: true });
      const { sleep } = rig.deps;
      rig.deps.sleep = async (milliseconds) => {
        await sleep?.(milliseconds);
        // The deferred kill fires.
        if (rig.clock.time === START_MS + 1_400) rig.letGo.set('old', { killSentAtMs: rig.clock.time, parked: false });
      };

      const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

      expect(settlement).toMatchObject({ outcome: 'ended_let_go', oldKill: 'parked' });
      expect(rig.kill).not.toHaveBeenCalled();
      expect(settlement.ranForMs).toBeGreaterThanOrEqual(2_900);
      expect(settlement.ranForMs).toBeLessThan(BUDGET_MS);
    });

    // It may have been let go of a moment ago, so neither step is taken at once.
    it('sends the ordinary kill to one that never got one, after a grace, and hangs it up after another', async () => {
      const rig = letGoRig({ killSentAtMs: null, parked: false });
      rig.kill.mockImplementation(() => { rig.letGo.set('old', { killSentAtMs: rig.clock.time, parked: false }); });

      const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

      expect(settlement).toMatchObject({ outcome: 'ended_let_go', oldKill: 'none' });
      expect(rig.kill).toHaveBeenCalledTimes(1);
      expect(rig.kill).toHaveBeenCalledWith('host-a', 'old');
      expect(settlement.ranForMs).toBeGreaterThanOrEqual(3_000);
      expect(settlement.ranForMs).toBeLessThan(BUDGET_MS);
    });

    it('is let_go_outlived when the hangup fails or it outlives the wait, and the start is not tried again', async () => {
      const rig = letGoRig({ killSentAtMs: START_MS - 30_000, parked: false });
      rig.hangUp.mockRejectedValue(new Error('still running'));

      const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

      expect(settlement).toMatchObject({ outcome: 'let_go_outlived', oldKill: 'under_1m', liveSessionIds: ['old'] });
      expect(isClearedRefusal(settlement.outcome)).toBe(false);
      expect(rig.settleGone).not.toHaveBeenCalled();
    });

    // A hangup rejects for a host it could not ask as well, and that says nothing about the terminal.
    it('is could_not_ask when the hangup fails and the host cannot be asked again', async () => {
      const rig = letGoRig({ killSentAtMs: START_MS - 30_000, parked: false });
      rig.hangUp.mockImplementation(async () => {
        rig.snapshot.mockRejectedValue(new Error('the link is down'));
        throw new Error('the link is down');
      });

      const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

      expect(settlement.outcome).toBe('could_not_ask');
      expect(rig.settleGone).not.toHaveBeenCalled();
    });

    it('is ended_let_go when the hangup ran out of time as the terminal went', async () => {
      const rig = letGoRig({ killSentAtMs: START_MS - 30_000, parked: false });
      rig.hangUp.mockImplementation(async () => {
        rig.gone();
        throw new Error('still running');
      });

      const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

      expect(settlement.outcome).toBe('ended_let_go');
      expect(rig.settleGone).toHaveBeenCalledWith('host-a', 'old', 129);
    });

    it('never hangs up one a running record names, and is still_live', async () => {
      const rig = letGoRig({ killSentAtMs: START_MS - 5 * 60_000, parked: false }, { running: ['old'] });

      const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

      expect(settlement).toMatchObject({ outcome: 'still_live', oldKill: 'under_10m' });
      expect(rig.hangUp).not.toHaveBeenCalled();
    });

    it('never sends the first kill to one a running record names either', async () => {
      const rig = letGoRig({ killSentAtMs: null, parked: false }, { running: ['old'] });

      const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

      expect(settlement.outcome).toBe('still_live');
      expect(rig.kill).not.toHaveBeenCalled();
      expect(rig.hangUp).not.toHaveBeenCalled();
    });

    // Its agent was sent its exit keys and is writing its last records, so ending it now loses them.
    it.each([
      { sent: 'a kill long ago', terminal: { killSentAtMs: START_MS - 60_000, parked: true } },
      { sent: 'no kill yet', terminal: { killSentAtMs: null, parked: true } },
    ])('neither kills nor hangs up a parked terminal whose other times say its grace is over: $sent', async ({ terminal }) => {
      const rig = letGoRig(terminal);

      const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

      expect(rig.hangUp).not.toHaveBeenCalled();
      expect(rig.kill).not.toHaveBeenCalled();
      expect(settlement).toMatchObject({ outcome: 'still_live', oldKill: 'parked' });
    });

    // The report would say the app ended a terminal it never touched, which hides what did end it.
    it('is cleared_by_wait when the hangup ended none and the terminal then exits by itself', async () => {
      const rig = letGoRig({ killSentAtMs: START_MS - 60_000, parked: false });
      rig.hangUp.mockResolvedValue(0);
      const { sleep } = rig.deps;
      rig.deps.sleep = async (milliseconds) => {
        await sleep?.(milliseconds);
        if (rig.clock.time >= START_MS + 3 * POLL_MS) rig.gone();
      };

      const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

      expect(rig.hangUp).toHaveBeenCalled();
      expect(settlement.outcome).toBe('cleared_by_wait');
    });

    // Its handle would otherwise count as live for the rest of the run, which holds the host's program update.
    it('settles one the host already says is gone at the first ask, and never another task\'s', async () => {
      const letGo = new Map([
        ['old', { killSentAtMs: START_MS - 60_000, parked: false }],
        ['elsewhere', { killSentAtMs: START_MS - 60_000, parked: false }],
        ['unlisted', { killSentAtMs: START_MS - 60_000, parked: false }],
      ]);
      const rig = makeRig({
        snapshots: [[record('old', { alive: false, exitCode: 129 }), record('elsewhere', { alive: false, taskId: 'task-2' })]],
        letGo,
      });

      const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

      expect(settlement.outcome).toBe('cleared');
      // An older program drops a live terminal's entry, so one with no record is not known to be gone.
      expect(rig.settleGone.mock.calls).toEqual([['host-a', 'old', 129]]);
    });

    // Its record can leave the host's list between two asks. Left unsettled, the handle counts as live for the whole run.
    it('settles one it saw alive whose record is gone at the next ask, with no exit code', async () => {
      const rig = makeRig({
        snapshots: [[record('old')], []],
        letGo: new Map([['old', { killSentAtMs: START_MS - 100, parked: false }]]),
      });

      const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

      expect(settlement.outcome).toBe('cleared_by_wait');
      expect(rig.settleGone.mock.calls).toEqual([['host-a', 'old', null]]);
      expect(rig.hangUp).not.toHaveBeenCalled();
    });

    it('hangs up a second one whose grace ends after the first was hung up, each once', async () => {
      const alive = new Set(['first', 'second']);
      const letGo = new Map([
        ['first', { killSentAtMs: START_MS - 60_000, parked: false }],
        ['second', { killSentAtMs: START_MS - 500, parked: false }],
      ]);
      const rig = makeRig({ snapshots: [() => [...alive].map((sessionId) => record(sessionId))], letGo, waitMs: BUDGET_MS });
      rig.hangUp.mockImplementation(async (_hostId: string, _projectId: string, sessionIds: Set<string>) => {
        for (const sessionId of sessionIds) alive.delete(sessionId);
        return sessionIds.size;
      });

      const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

      expect(settlement.outcome).toBe('ended_let_go');
      expect(rig.hangUp.mock.calls.map((call) => [...call[2] as Set<string>])).toEqual([['first'], ['second']]);
    });

    it('is could_not_ask when the records cannot be read, and hangs nothing up', async () => {
      const rig = letGoRig({ killSentAtMs: START_MS - 60_000, parked: false }, { running: new Error('the project\'s records are not open') });

      const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

      expect(settlement.outcome).toBe('could_not_ask');
      expect(rig.hangUp).not.toHaveBeenCalled();
    });

    it('is still_live when a session took it into use before the hangup, which then ended nothing', async () => {
      const rig = letGoRig({ killSentAtMs: START_MS - 60_000, parked: false });
      rig.hangUp.mockImplementation(async () => {
        rig.letGo.clear();
        return 0;
      });

      const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

      expect(settlement.outcome).toBe('still_live');
      expect(rig.hangUp).toHaveBeenCalledTimes(1);
    });
  });

  describe('beside a held PTY and an unowned one', () => {
    const both = (): HelperSessionRecord[] => [record('ours'), record('stray', { pid: 4200 })];

    it('hangs up the unowned one, then waits for the held one, and is ended_unowned when it clears', async () => {
      const rig = makeRig({
        snapshots: [both, [record('ours')], []],
        held: ['ours'],
      });

      const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

      expect(settlement.outcome).toBe('ended_unowned');
      expect([...rig.hangUp.mock.calls[0][2] as Set<string>]).toEqual(['stray']);
      expect(rig.snapshot).toHaveBeenCalledTimes(3);
    });

    it('stays one budget from the start: a slow hangup is not given a fresh wait afterwards', async () => {
      const rig = makeRig({
        snapshots: [both],
        held: ['ours'],
        hangUp: async () => {
          rig.clock.time += 900;
          return 1;
        },
      });

      const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

      expect(settlement.outcome).toBe('still_live');
      // The deadline is 1000 ms from the start, so the poll after a 900 ms hangup runs out within about 100 ms more.
      expect(settlement.ranForMs).toBeGreaterThanOrEqual(WAIT_MS);
      expect(settlement.ranForMs).toBeLessThan(WAIT_MS + POLL_MS * 2);
    });
  });

  describe('when the host cannot be asked', () => {
    it('is could_not_ask on the first ask, with no hangup', async () => {
      const rig = makeRig({ snapshots: [new Error('the link is down')] });

      const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

      expect(settlement.outcome).toBe('could_not_ask');
      expect(settlement).not.toHaveProperty('liveSessionIds');
      expect(rig.hangUp).not.toHaveBeenCalled();
    });

    it('is could_not_ask on a later poll, and never reads it as gone', async () => {
      const rig = makeRig({ snapshots: [[record('ours')], new Error('the link is down')], held: ['ours'] });

      const settlement = await createLiveSpawnRefusalSettler(rig.deps).settle(INPUT);

      expect(settlement.outcome).toBe('could_not_ask');
      expect(settlement.liveSessionIds).toEqual(['ours']);
    });
  });
});

describe('what a refused start\'s drain does with a sibling\'s session', () => {
  it('removes one this app holds when its exit lands', () => {
    expect(siblingHostRemoval('sibling', new Set(['sibling']), [])).toBe('at_exit');
    expect(siblingHostRemoval('sibling', new Set(['sibling']), undefined)).toBe('at_exit');
  });

  it('keeps every sibling nothing here holds when the host could not say which are alive', () => {
    expect(siblingHostRemoval('sibling', new Set(), undefined)).toBe('keep');
  });

  it('keeps one the host listed as alive, and removes one it did not list', () => {
    expect(siblingHostRemoval('sibling', new Set(), ['sibling'])).toBe('keep');
    expect(siblingHostRemoval('sibling', new Set(), ['another'])).toBe('now');
  });
});
