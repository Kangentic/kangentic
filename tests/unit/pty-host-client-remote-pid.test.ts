/**
 * A PTY on a remote host has no pid on this machine (#913). The helper answers a spawn with a pid on
 * ITS host; keeping it would let the quit drain, a kill, a wait or the lost-host cleanup signal an
 * unrelated process here (0 names Kangentic's own process group, -1 every process the user owns).
 *
 * Red-green: pass `result.pid` for a hostId spawn in `PtyHostClient.spawn`, or let `takeLiveHandles`
 * take a remote handle, and the matching test below fails.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PTY_HOST_LOST_EXIT_CODE, PtyHostClient } from '../../src/main/pty/host/pty-host-client';
import type { PtyHostLifecycleListener, PtyHostTransport } from '../../src/main/pty/host/pty-host-client';
import type { PtyHostEvent } from '../../src/main/pty/host/protocol';
import { fromPtyHostError, toPtyHostError } from '../../src/main/pty/host/protocol';
import { PtyHostTimeoutError } from '../../src/main/pty/host/pty-host-request-errors';
import { spawnParams } from './helpers/remote-link-rig';
import { LINK_REQUEST_TIMEOUT_MS } from '../../src/main/remote/link/link-request-timeout';
import { HostRequestUnansweredError, hostRequestWaitOf } from '../../src/main/remote/link/host-request-unanswered-error';

function fakeTransport(spawnedPid: number, request?: PtyHostTransport['request']) {
  let lifecycle: PtyHostLifecycleListener | undefined;
  let eventListener: ((event: PtyHostEvent) => void) | undefined;
  const stopLostPtyTree = vi.fn();
  const transport: PtyHostTransport = {
    post: () => undefined,
    attachRendererPort: () => undefined,
    request: request ?? (async () => ({ ok: true, pid: spawnedPid })) as unknown as PtyHostTransport['request'],
    setEventListener: (listener) => { eventListener = listener; },
    setLifecycleListener: (listener) => { lifecycle = listener; },
    stopLostPtyTree,
    hostPid: 1234,
    shutdown: () => undefined,
  };
  return { client: new PtyHostClient(transport), stopLostPtyTree, loseHost: () => lifecycle?.onHostDown(), emit: (event: PtyHostEvent) => eventListener?.(event) };
}

describe('the pid of a PTY handle', () => {
  it('is the real pid for a PTY on this machine', async () => {
    const { client } = fakeTransport(4321);
    const outcome = await client.spawn(spawnParams('local-1', 'task-1'));
    expect(outcome.ok && outcome.pty.pid).toBe(4321);
  });

  it('is null for a PTY on a remote host, whatever pid the host answered', async () => {
    const { client } = fakeTransport(4321);
    const outcome = await client.spawn(spawnParams('remote-1', 'task-1', 'host-a'));
    expect(outcome.ok && outcome.pty.pid).toBeNull();
  });
});

describe('a remote request', () => {
  /** A `run_script` on a host runs for minutes, and the transport's own 15 s default would fail it while it still ran. */
  it('waits as long as the link does when the request names a wait, and past it, so the link answers first', async () => {
    const request = vi.fn(async () => ({ ok: true }));
    const { client } = fakeTransport(4321, request as unknown as PtyHostTransport['request']);

    await client.remote({ op: 'helper', hostId: 'host-a', method: 'runCommand', params: {}, timeoutMs: 600_000 });

    const options = (request.mock.calls[0] as unknown[])[2] as { timeoutMs: number };
    expect(options.timeoutMs).toBeGreaterThan(600_000);
  });

  // Sentry DESKTOP-2P: with the transport's 15 s default, a helper request that named no wait failed in main
  // as a bare PtyHostTimeoutError before the link's own 30 s answer could name the helper call.
  it('waits past the link\'s own default for a request that names none, so the link answers first', async () => {
    const request = vi.fn(async () => ({ ok: true }));
    const { client } = fakeTransport(4321, request as unknown as PtyHostTransport['request']);

    await client.remote({ op: 'helper', hostId: 'host-a', method: 'hostInfo', params: {} });

    const options = (request.mock.calls[0] as unknown[])[2] as { timeoutMs: number };
    expect(options.timeoutMs).toBeGreaterThan(LINK_REQUEST_TIMEOUT_MS);
  });

  it('keeps the transport default for an op that is not a helper call', async () => {
    const request = vi.fn(async () => ({ ok: true }));
    const { client } = fakeTransport(4321, request as unknown as PtyHostTransport['request']);

    await client.remote({ op: 'removeHost', hostId: 'host-a' });

    expect((request.mock.calls[0] as unknown[])[2]).toBeUndefined();
  });
});

describe('how long main waits for a host', () => {
  /** The transport's own default, which a request that names no wait gets (`UtilityPtyHostTransport`). */
  const TRANSPORT_DEFAULT_MS = 15_000;

  afterEach(() => vi.useRealTimers());

  /** A transport that answers after `answerAfterMs`, unless the request's wait ends first. */
  function slowTransport(answerAfterMs: number) {
    const waits: Array<{ method: string; timeoutMs: number }> = [];
    const request = (method: string, _params: unknown, options?: { timeoutMs?: number }): Promise<unknown> => {
      const timeoutMs = options?.timeoutMs ?? TRANSPORT_DEFAULT_MS;
      waits.push({ method, timeoutMs });
      return new Promise((resolve, reject) => {
        setTimeout(() => resolve({ ok: true, pid: 4321 }), answerAfterMs);
        setTimeout(() => reject(new PtyHostTimeoutError(method)), timeoutMs);
      });
    };
    return { ...fakeTransport(4321, request as unknown as PtyHostTransport['request']), waits };
  }

  // Sentry DESKTOP-69: main gave a start on a host 15 s, the link 30 s. So main failed first, naming nothing.
  it('takes a terminal the host starts after 20 s, and still fails a local one at 15 s', async () => {
    vi.useFakeTimers();
    const { client } = slowTransport(20_000);

    const onHost = client.spawn(spawnParams('remote-1', 'task-1', 'host-a'));
    await vi.advanceTimersByTimeAsync(20_000);
    const hostOutcome = await onHost;
    expect(hostOutcome.ok && hostOutcome.pty.hostId).toBe('host-a');

    const local = client.spawn(spawnParams('local-1', 'task-2'));
    let localOutcome: Awaited<typeof local> | null = null;
    void local.then((outcome) => { localOutcome = outcome; });
    await vi.advanceTimersByTimeAsync(14_999);
    expect(localOutcome).toBeNull();
    await vi.advanceTimersByTimeAsync(1);
    expect(localOutcome).toMatchObject({ ok: false, error: { name: 'PtyHostTimeoutError' } });
  });

  it('outlasts the link for every read of a session on a host, and keeps the default for a local one', async () => {
    const { client, waits } = slowTransport(0);
    const remote = await client.spawn(spawnParams('remote-1', 'task-1', 'host-a'));
    const local = await client.spawn(spawnParams('local-1', 'task-2'));
    if (!remote.ok || !local.ok) throw new Error('spawn failed');
    const readAll = async (sessionId: string, ptyId: number): Promise<number[]> => {
      waits.length = 0;
      await client.getScrollback(sessionId, false);
      await client.getScrollbackForRenderer(sessionId, false, 1, 1);
      await client.drainWrites(ptyId);
      await client.getPromptDraft(sessionId);
      await client.getSerializedFrame(sessionId, false);
      await client.getSeedFrame(sessionId, false);
      await client.getRawScrollback(sessionId);
      await client.getOwnRawOutput(sessionId);
      await client.getOutputPeek(sessionId);
      await client.openHistoryView(sessionId);
      return waits.map((wait) => wait.timeoutMs);
    };

    const hostWaits = await readAll('remote-1', remote.pty.ptyId);
    expect(hostWaits).toHaveLength(10);
    expect(hostWaits.every((wait) => wait > LINK_REQUEST_TIMEOUT_MS)).toBe(true);
    expect(new Set(await readAll('local-1', local.pty.ptyId))).toEqual(new Set([TRANSPORT_DEFAULT_MS]));

    waits.length = 0;
    await client.getRawScrollback('remote-1', { timeoutMs: 500 });
    expect(waits[0].timeoutMs).toBe(500);
  });

  it('outlasts both of the link\'s waits when it takes sessions back', async () => {
    const request = vi.fn(async () => []);
    const { client } = fakeTransport(4321, request as unknown as PtyHostTransport['request']);

    await client.adoptRemoteSessions('host-a', [{ sessionId: 's1', cols: 80, rows: 24 }]);

    const options = (request.mock.calls[0] as unknown[])[2] as { timeoutMs: number };
    expect(options.timeoutMs).toBeGreaterThan(2 * LINK_REQUEST_TIMEOUT_MS);
  });

  it('names the call and the wait on a start the host never answered, so its report can say them', async () => {
    const unanswered = fromPtyHostError(toPtyHostError(new HostRequestUnansweredError('lost', 'reply_lost', { hostGap: 'yes', hostTookRequest: 'yes' })));
    const { client } = fakeTransport(4321, (async () => { throw unanswered; }) as unknown as PtyHostTransport['request']);

    const outcome = await client.spawn(spawnParams('remote-1', 'task-1', 'host-a'));

    expect(hostRequestWaitOf(outcome.ok ? null : outcome.error)).toMatchObject({ method: 'spawn', hostGap: 'yes', hostTookRequest: 'yes' });
  });
});

describe('a local pty host that dies', () => {
  it('ends its own PTYs and stops their trees, and leaves a remote PTY running', async () => {
    const { client, stopLostPtyTree, loseHost } = fakeTransport(4321);
    const lostSessions: string[][] = [];
    client.setLifecycleHandler({ onHostLost: (ids) => lostSessions.push(ids), onHostRestarted: () => undefined });

    const local = await client.spawn(spawnParams('local-1', 'task-1'));
    const remote = await client.spawn(spawnParams('remote-1', 'task-2', 'host-a'));
    if (!local.ok || !remote.ok) throw new Error('spawn failed');
    const localExit = vi.fn();
    const remoteExit = vi.fn();
    client.onPtyExit(local.pty.ptyId, localExit);
    client.onPtyExit(remote.pty.ptyId, remoteExit);

    loseHost();

    expect(localExit).toHaveBeenCalledWith(PTY_HOST_LOST_EXIT_CODE);
    expect(stopLostPtyTree).toHaveBeenCalledTimes(1);
    expect(stopLostPtyTree).toHaveBeenCalledWith(4321);
    expect(remoteExit).not.toHaveBeenCalled();
    expect(remote.pty.hasExited).toBe(false);
    expect(lostSessions).toEqual([['local-1']]);
  });
});

describe('a remote PTY main ends or kills', () => {
  afterEach(() => vi.useRealTimers());

  // The host drops every kill after the first. Moved on by each repeat, the grace would start over and a
  // terminal that ignored its kill would never be hung up.
  it('keeps the time of its first kill when it is killed again', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const { client } = fakeTransport(4321);
    const outcome = await client.spawn(spawnParams('remote-1', 'task-1', 'host-a'));
    if (!outcome.ok) throw new Error('spawn failed');
    expect(outcome.pty.killSentAtMs).toBeNull();

    outcome.pty.kill();
    vi.setSystemTime(1_060_000);
    outcome.pty.kill();

    expect(outcome.pty.killSentAtMs).toBe(1_000_000);
  });

  // A host that lost the PTY's id has no exit code to give, and a session left without one reads as still running.
  it('ends a terminal its host says is gone with the lost-host code when the host has no exit code', async () => {
    const { client } = fakeTransport(4321);
    const outcome = await client.spawn(spawnParams('remote-1', 'task-1', 'host-a'));
    if (!outcome.ok) throw new Error('spawn failed');
    const exited = vi.fn();
    client.onPtyExit(outcome.pty.ptyId, exited);

    client.settleGoneRemoteHandle(outcome.pty, null);

    expect(exited).toHaveBeenCalledWith(PTY_HOST_LOST_EXIT_CODE);
    expect(client.liveRemotePtys('host-a')).toEqual([]);
  });
});

describe('liveRemotePtys', () => {
  it('lists exactly the live routes of the host asked, not another host, a local PTY or an exited one', async () => {
    const { client, emit } = fakeTransport(4321);
    const firstOnA = await client.spawn(spawnParams('a-1', 'task-1', 'host-a'));
    const exitedOnA = await client.spawn(spawnParams('a-2', 'task-2', 'host-a'));
    const secondOnA = await client.spawn(spawnParams('a-3', 'task-3', 'host-a'));
    const onB = await client.spawn(spawnParams('b-1', 'task-4', 'host-b'));
    const local = await client.spawn(spawnParams('local-1', 'task-5'));
    if (!firstOnA.ok || !exitedOnA.ok || !secondOnA.ok || !onB.ok || !local.ok) throw new Error('spawn failed');

    emit({ type: 'exit', ptyId: exitedOnA.pty.ptyId, exitCode: 0 } as PtyHostEvent);

    expect(client.liveRemotePtys('host-a')).toEqual([
      { sessionId: 'a-1', ptyId: firstOnA.pty.ptyId },
      { sessionId: 'a-3', ptyId: secondOnA.pty.ptyId },
    ]);
    expect(client.liveRemotePtys('host-b')).toEqual([{ sessionId: 'b-1', ptyId: onB.pty.ptyId }]);
    expect(client.liveRemotePtys('host-c')).toEqual([]);
  });
});
