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
  siblingHostRemoval,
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
  const deps: LiveSpawnRefusalDeps = {
    snapshot,
    heldHere: () => new Set(options.held ?? []),
    runningRecordIds,
    hangUp,
    now: () => clock.time,
    sleep: async (milliseconds) => { clock.time += milliseconds; },
    waitMs: WAIT_MS,
    pollMs: POLL_MS,
  };
  return { deps, snapshot, hangUp, runningRecordIds, clock };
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
