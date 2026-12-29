/**
 * The settler `createRemoteHosting` hands the session manager for a start an SSH host refused beside a live PTY
 * (Sentry DESKTOP-6M): how its asks are wired to the project's records and to the host service.
 * `live-spawn-refusal.test.ts` drives the settler with fake asks, which would pass whatever this file wires.
 *
 * What a user loses if it breaks: a PTY a record still names (an agent waiting to be taken back) hung up because
 * the project's records could not be read, or a hangup that ends more than the one sibling, or waits past the budget.
 * The host service is spied, so no shell command runs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';

const database = vi.hoisted(() => ({ existing: null as object | null }));
vi.mock('../../src/main/db/database', () => ({
  getExistingProjectDb: () => database.existing,
}));
vi.mock('../../src/main/db/repositories/session-repository', () => ({
  SessionRepository: class {
    getRunningRemote() { return [{ id: 'waiting' }]; }
  },
}));
vi.mock('../../src/main/db/repositories/dev-port-repository', () => ({
  devPortRepository: { listAll: () => [], onChange: () => () => undefined },
}));
vi.mock('../../src/main/remote/link/host-installer', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/remote/link/host-installer')>()),
  installHost: async () => ({ directory: '/home/dev/.kangentic/host/1.0.0', relayCommand: 'node relay.js', installed: true }),
}));
vi.mock('../../src/main/remote/install-identity', () => ({ readInstallId: () => 'install-id-for-tests' }));
vi.mock('../../src/main/db/repositories/ssh-host-repository', () => ({
  SshHostRepository: class {
    list() { return []; }
    getById() { return undefined; }
  },
}));

import { createRemoteHosting } from '../../src/main/remote/remote-hosting';
import { RemoteHostService } from '../../src/main/remote/remote-host-service';
import { setRemoteLaunchResolver } from '../../src/main/remote/remote-launch';
import { setRemoteGitResolver } from '../../src/main/git/remote-git';
import type { HelperSessionRecord } from '../../src/main/remote/protocol/messages';
import type { LetGoTerminal, LiveSpawnRefusalSettler } from '../../src/main/remote/live-spawn-refusal';

const INPUT = { hostId: 'host-1', taskId: 'task-1', projectId: 'project-1', sessionId: 'session-new' };

function record(sessionId: string): HelperSessionRecord {
  return { sessionId, taskId: 'task-1', projectId: 'project-1', pid: 4100, alive: true, exitCode: null, wirePtyId: null, inAltScreen: false } as HelperSessionRecord;
}

function wireSettler(
  letGo: () => Map<string, LetGoTerminal> = () => new Map(),
  managerSpies: Record<string, ReturnType<typeof vi.fn>> = {},
): LiveSpawnRefusalSettler {
  const emitter = new EventEmitter();
  const setLiveSpawnRefusalSettler = vi.fn();
  const sessionManager = Object.assign(emitter, {
    setRemoteSessionRelay: vi.fn(),
    setLiveSpawnRefusalSettler,
    remoteHostRequest: vi.fn(async (_request: unknown) => undefined),
    liveRemotePtys: vi.fn(() => [...letGo().keys()].map((sessionId) => ({ sessionId, ptyId: 7 }))),
    letGoRemoteTerminals: vi.fn(letGo),
    killLetGoRemoteTerminal: vi.fn(),
    settleGoneRemoteTerminal: vi.fn(),
    ...managerSpies,
  });
  createRemoteHosting({
    sessionManager: sessionManager as never,
    projects: () => ({ list: () => [] as never, listIncludingHidden: () => [] as never }),
    log: () => undefined,
  });
  expect(setLiveSpawnRefusalSettler).toHaveBeenCalledTimes(1);
  return setLiveSpawnRefusalSettler.mock.calls[0][0] as LiveSpawnRefusalSettler;
}

beforeEach(() => {
  database.existing = null;
});
afterEach(() => {
  vi.restoreAllMocks();
  setRemoteLaunchResolver(null);
  setRemoteGitResolver(null);
});

describe('the live spawn refusal settler createRemoteHosting wires', () => {
  it('is could_not_ask and ends nothing when the project\'s records are not open', async () => {
    vi.spyOn(RemoteHostService.prototype, 'snapshot').mockResolvedValue({ ownerEpoch: 1, daemonPid: 1, daemonStartedAt: '', sessions: [record('stray')] } as never);
    const hangUp = vi.spyOn(RemoteHostService.prototype, 'endSessionsLeftRunning').mockResolvedValue(1);

    const settlement = await wireSettler().settle(INPUT);

    expect(settlement.outcome).toBe('could_not_ask');
    expect(hangUp).not.toHaveBeenCalled();
  });

  it('hangs up only the unowned sibling, keeping what a running record names, within the settler\'s budget', async () => {
    database.existing = {};
    vi.spyOn(RemoteHostService.prototype, 'snapshot').mockResolvedValue({ ownerEpoch: 1, daemonPid: 1, daemonStartedAt: '', sessions: [record('stray')] } as never);
    const hangUp = vi.spyOn(RemoteHostService.prototype, 'endSessionsLeftRunning').mockResolvedValue(1);

    const settlement = await wireSettler().settle(INPUT);

    expect(settlement.outcome).toBe('ended_unowned');
    expect(hangUp).toHaveBeenCalledTimes(1);
    const [hostId, projectIds, options] = hangUp.mock.calls[0];
    expect(hostId).toBe('host-1');
    expect([...projectIds]).toEqual(['project-1']);
    expect([...options?.onlySessionIds ?? []]).toEqual(['stray']);
    expect([...options?.keepSessionIds ?? []]).toEqual(['waiting']);
    expect(options?.timeoutMs).toBeGreaterThan(0);
    expect(options?.timeoutMs).toBeLessThanOrEqual(5_000);
  });

  // Wired to nothing, a terminal nothing ever killed stays on the host and its task never starts again.
  it('sends the first kill to a let-go terminal through the session manager', async () => {
    vi.useFakeTimers();
    try {
      database.existing = {};
      const snapshot = vi.spyOn(RemoteHostService.prototype, 'snapshot').mockResolvedValue({ ownerEpoch: 1, daemonPid: 1, daemonStartedAt: '', sessions: [record('old')] } as never);
      const kill = vi.fn(() => {
        snapshot.mockResolvedValue({ ownerEpoch: 1, daemonPid: 1, daemonStartedAt: '', sessions: [] } as never);
      });
      const letGo = new Map<string, LetGoTerminal>([['old', { killSentAtMs: null, parked: false }]]);

      const settling = wireSettler(() => letGo, { killLetGoRemoteTerminal: kill }).settle(INPUT);
      await vi.advanceTimersByTimeAsync(5_000);
      await settling;

      expect(kill).toHaveBeenCalledWith('host-1', 'old');
    } finally {
      vi.useRealTimers();
    }
  });

  // Wired to nothing, the handle of a terminal that is gone counts as live for the rest of the run.
  it('tells the session manager of a let-go terminal the host says is gone, with its exit code', async () => {
    const settleGone = vi.fn();
    vi.spyOn(RemoteHostService.prototype, 'snapshot').mockResolvedValue({ ownerEpoch: 1, daemonPid: 1, daemonStartedAt: '', sessions: [{ ...record('old'), alive: false, exitCode: 129 }] } as never);
    const letGo = new Map<string, LetGoTerminal>([['old', { killSentAtMs: Date.now() - 60_000, parked: false }]]);

    await wireSettler(() => letGo, { settleGoneRemoteTerminal: settleGone }).settle(INPUT);

    expect(settleGone).toHaveBeenCalledWith('host-1', 'old', 129);
  });

  it('hangs up a terminal the app has let go of, and asks the session manager again before it does', async () => {
    database.existing = {};
    const letGo = new Map<string, LetGoTerminal>([['old', { killSentAtMs: Date.now() - 60 * 60_000, parked: false }]]);
    const snapshot = vi.spyOn(RemoteHostService.prototype, 'snapshot').mockResolvedValue({ ownerEpoch: 1, daemonPid: 1, daemonStartedAt: '', sessions: [record('old')] } as never);
    const hangUp = vi.spyOn(RemoteHostService.prototype, 'endSessionsLeftRunning').mockImplementation(async () => {
      snapshot.mockResolvedValue({ ownerEpoch: 1, daemonPid: 1, daemonStartedAt: '', sessions: [] } as never);
      return 1;
    });

    const settlement = await wireSettler(() => letGo).settle(INPUT);

    expect(settlement).toMatchObject({ outcome: 'ended_let_go', oldKill: 'over_10m' });
    const options = hangUp.mock.calls[0][2];
    expect([...options?.onlySessionIds ?? []]).toEqual(['old']);
    expect(options?.isLetGo?.('old')).toBe(true);
    letGo.clear();
    expect(options?.isLetGo?.('old')).toBe(false);
  });
});
