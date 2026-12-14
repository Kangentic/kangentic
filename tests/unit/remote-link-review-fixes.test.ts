/**
 * Fixes a review pass made to the #913 SSH link, each pinned through the real hub, link and helper
 * over in-memory pairs: a repeat addHost keeps the live routes, a restarted hub rebinds the sessions
 * it is handed, a spawn that gets no answer is killed on its host, the helper refuses and ends spawns
 * that are still starting, and redialNow cuts a backoff short.
 */
import { Duplex } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { LinkHub } from '../../src/main/remote/link/link-hub';
import { RemoteLink } from '../../src/main/remote/link/remote-link';
import { PtyHostClient } from '../../src/main/pty/host/pty-host-client';
import type { HelperServer } from '../../src/main/remote/helper/helper-server';
import type { HelperSessionRecord } from '../../src/main/remote/protocol/messages';
import { dialHelper, makeHelperRig, settle, spawnParams, type HelperRig } from './helpers/remote-link-rig';
import { createFakeRendererPort, receivedOutput } from './helpers/fake-renderer-port';
import { isHostLinkDownError, isHostLinkStoppedError } from '../../src/main/remote/link/host-request-unanswered-error';
import { fromPtyHostError, toPtyHostError } from '../../src/main/pty/host/protocol';

const FAST = { initialDelayMs: 100, maxDelayMs: 400 };
const teardown: Array<() => void> = [];

function identity(bootId: string) {
  return { installId: 'install-a', bootId, label: 'a test computer' };
}

function addHostTo(hub: LinkHub, hostId: string, helper: HelperRig, bootId: string, sessions?: Array<{ sessionId: string; ptyId: number }>, requestTimeoutMs?: number): RemoteLink {
  const link = hub.addHost(hostId, {
    identity: identity(bootId),
    connect: async () => dialHelper(helper),
    reconnect: FAST,
    ...(requestTimeoutMs === undefined ? {} : { requestTimeoutMs }),
  }, sessions);
  teardown.push(() => hub.removeHost(hostId));
  return link;
}

/** Holds every spawn the helper's core is asked for until `release` is called. */
function holdCoreSpawns(helper: HelperServer): { release(): void } {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const original = helper.core.handleRequest.bind(helper.core) as (method: string, params: unknown) => unknown;
  vi.spyOn(helper.core, 'handleRequest').mockImplementation((async (method: string, params: unknown) => {
    if (method === 'spawn') await gate;
    return original(method, params);
  }) as unknown as typeof helper.core.handleRequest);
  return { release };
}

beforeEach(() => vi.useFakeTimers());

afterEach(() => {
  for (const undo of teardown.splice(0)) undo();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('LinkHub.addHost on a host it already has', () => {
  it('keeps the link and its routes, so later commands and session requests still reach the host', async () => {
    const hub = new LinkHub();
    const client = new PtyHostClient(hub);
    const helper = makeHelperRig(1);
    teardown.push(() => helper.helper.dispose());
    const first = addHostTo(hub, 'host-a', helper, 'boot-1');
    await settle();
    const spawning = client.spawn(spawnParams('s1', 'task-1', 'host-a'));
    await settle();
    const outcome = await spawning;
    if (!outcome.ok) throw outcome.error;

    const second = addHostTo(hub, 'host-a', helper, 'boot-1');
    await settle();
    expect(second).toBe(first);
    expect(hub.hostOfSession('s1')).toBe('host-a');

    outcome.pty.write('after the repeat add');
    helper.fakes[0].feed('still on the host');
    await settle();
    expect(helper.fakes[0].write).toHaveBeenCalledWith('after the repeat add');
    const scrollback = client.getScrollback('s1', false);
    await settle();
    expect(await scrollback).toContain('still on the host');
  });
});

describe('LinkHub.addHost for a new host with sessions it already holds', () => {
  it('rebinds them on connect, so a write to the old PTY id reaches the PTY on the host', async () => {
    const helper = makeHelperRig(1);
    teardown.push(() => helper.helper.dispose());

    const firstHub = new LinkHub();
    const firstClient = new PtyHostClient(firstHub);
    addHostTo(firstHub, 'host-a', helper, 'boot-1');
    await settle();
    const spawning = firstClient.spawn(spawnParams('s1', 'task-1', 'host-a'));
    await settle();
    const outcome = await spawning;
    if (!outcome.ok) throw outcome.error;
    const ptyId = outcome.pty.ptyId;
    firstHub.removeHost('host-a');
    await settle();

    // The process holding the links restarted: a new hub, a new boot id, the sessions main still holds.
    const secondHub = new LinkHub();
    const adoptable: HelperSessionRecord[][] = [];
    secondHub.setHandlers({ onAdoptable: (records) => adoptable.push(records) });
    addHostTo(secondHub, 'host-a', helper, 'boot-2', [{ sessionId: 's1', ptyId }]);
    await settle();

    expect(adoptable).toEqual([]);
    secondHub.post({ type: 'write', ptyId, data: 'typed after restart' });
    await settle();
    expect(helper.fakes[0].write).toHaveBeenCalledWith('typed after restart');
  });

  it('shows the session\'s output in a renderer whose focus was posted before the host was re-added', async () => {
    const helper = makeHelperRig(1);
    teardown.push(() => helper.helper.dispose());

    const firstHub = new LinkHub();
    const firstClient = new PtyHostClient(firstHub);
    addHostTo(firstHub, 'host-a', helper, 'boot-1');
    await settle();
    const spawning = firstClient.spawn(spawnParams('s1', 'task-1', 'host-a'));
    await settle();
    const outcome = await spawning;
    if (!outcome.ok) throw outcome.error;
    firstHub.removeHost('host-a');
    await settle();

    // A restarted pty host gets a renderer's port and focus first, and its hosts only seconds later.
    const secondHub = new LinkHub();
    const renderer = createFakeRendererPort();
    secondHub.attachRendererPort(7, renderer.port);
    secondHub.post({ type: 'setRendererFocus', rendererId: 7, sessionIds: ['s1'] });
    addHostTo(secondHub, 'host-a', helper, 'boot-2', [{ sessionId: 's1', ptyId: outcome.pty.ptyId }]);
    await settle();

    helper.fakes[0].feed('output after the restart');
    await settle();
    expect(receivedOutput(renderer).map((message) => message.data).join('')).toContain('output after the restart');
  });
});

describe('LinkHub.spawn when the host gives no answer', () => {
  it('sends that link a kill for the PTY, so the agent does not run on unowned', async () => {
    const hub = new LinkHub();
    const helper = makeHelperRig(1);
    teardown.push(() => helper.helper.dispose());
    const held = holdCoreSpawns(helper.helper);
    addHostTo(hub, 'host-a', helper, 'boot-1', undefined, 200);
    await settle();

    const wireParams = { ...spawnParams('s1', 'task-1', 'host-a'), ptyId: 41, sentAtMs: Date.now() };
    const spawning = hub.request('spawn', wireParams);
    const rejection = expect(spawning).rejects.toThrow('did not answer spawn');
    // A wait that ran out says so in its code, which a launch report still files (Sentry DESKTOP-4N).
    const coded = expect(spawning).rejects.toMatchObject({ name: 'HostRequestUnansweredError', code: 'HOST_NO_ANSWER' });
    await settle(300);
    await rejection;
    await coded;
    expect(hub.hostOfSession('s1')).toBeNull();

    // The core now answers: the helper must already know the spawn was killed, and end the PTY.
    held.release();
    await settle();
    expect(helper.fakes[0].kill).toHaveBeenCalledTimes(1);
    expect(helper.helper.liveSessionCount).toBe(0);
  });
});

describe('HelperServer spawns that are still starting', () => {
  async function connectedLink(helper: HelperRig): Promise<RemoteLink> {
    const link = new RemoteLink({ identity: identity('boot-1'), connect: async () => dialHelper(helper), reconnect: FAST });
    teardown.push(() => link.stop());
    link.start();
    await settle();
    return link;
  }

  function spawnOver(link: RemoteLink, sessionId: string, taskId: string, ptyId: number) {
    return link.request('spawn', { ...spawnParams(sessionId, taskId), ptyId, sentAtMs: Date.now() });
  }

  it('refuses a second spawn for the same task before the first has answered', async () => {
    const helper = makeHelperRig(2);
    teardown.push(() => helper.helper.dispose());
    const held = holdCoreSpawns(helper.helper);
    const link = await connectedLink(helper);

    const first = spawnOver(link, 's1', 'task-1', 1);
    const second = spawnOver(link, 's2', 'task-1', 2);
    await settle();
    const refused = await second;
    expect(refused.ok).toBe(false);
    expect(refused.ok === false && refused.error.code).toBe('SPAWN_REFUSED_LIVE');

    held.release();
    await settle();
    expect((await first).ok).toBe(true);
    expect(helper.spawnPty).toHaveBeenCalledTimes(1);
  });

  it('ends a spawn that was killed while it started, and never ledgers it alive', async () => {
    const helper = makeHelperRig(1);
    teardown.push(() => helper.helper.dispose());
    const held = holdCoreSpawns(helper.helper);
    const link = await connectedLink(helper);

    const spawning = spawnOver(link, 's1', 'task-1', 1);
    await settle();
    link.post({ type: 'kill', ptyId: 1 });
    await settle();
    held.release();
    await settle();
    expect((await spawning).ok).toBe(true);

    expect(helper.fakes[0].kill).toHaveBeenCalledTimes(1);
    expect(helper.helper.liveSessionCount).toBe(0);
    expect(helper.helper.snapshot().sessions.filter((record) => record.alive)).toEqual([]);
  });

  it('ends a spawn that was still starting when a suspendAll for the current epoch arrived', async () => {
    const helper = makeHelperRig(1);
    teardown.push(() => helper.helper.dispose());
    const held = holdCoreSpawns(helper.helper);
    const link = await connectedLink(helper);

    const spawning = spawnOver(link, 's1', 'task-1', 1);
    await settle();
    const suspended = await link.requestHelper('suspendAll', { ownerEpoch: helper.helper.snapshot().ownerEpoch, sessions: [] });
    expect(suspended).toMatchObject({ ignored: false, suspended: 1 });
    held.release();
    await settle();
    await spawning;

    expect(helper.fakes[0].kill).toHaveBeenCalledTimes(1);
    expect(helper.helper.liveSessionCount).toBe(0);
  });
});

/**
 * Sentry DESKTOP-6M: a start for a task whose earlier PTY the host still held alive was refused. The fake
 * PTY's kill emits no exit until `exit` is called, so a kill whose exit has not landed yet is the default.
 */
describe('HelperServer refuses a start while the task\'s earlier PTY is alive', () => {
  async function connectedLink(helper: HelperRig, bootId = 'boot-1'): Promise<RemoteLink> {
    const link = new RemoteLink({ identity: identity(bootId), connect: async () => dialHelper(helper), reconnect: FAST });
    teardown.push(() => link.stop());
    link.start();
    await settle();
    return link;
  }

  function spawnOver(link: RemoteLink, sessionId: string, taskId: string, ptyId: number) {
    return link.request('spawn', { ...spawnParams(sessionId, taskId), ptyId, sentAtMs: Date.now() });
  }

  it('(a) refuses while a killed PTY is still exiting, and starts once its exit lands', async () => {
    const helper = makeHelperRig(2);
    teardown.push(() => helper.helper.dispose());
    const link = await connectedLink(helper);
    expect((await spawnOver(link, 's1', 'task-1', 1)).ok).toBe(true);

    link.post({ type: 'kill', ptyId: 1 });
    await settle();
    expect(helper.fakes[0].kill).toHaveBeenCalledTimes(1);
    const refused = await spawnOver(link, 's2', 'task-1', 2);
    expect(refused.ok === false && refused.error.code).toBe('SPAWN_REFUSED_LIVE');

    helper.fakes[0].exit(0);
    await settle();
    expect((await spawnOver(link, 's3', 'task-1', 3)).ok).toBe(true);
  });

  it('(b) refuses while a PTY a new boot never rebound is alive, since its old wire id reaches nothing', async () => {
    const helper = makeHelperRig(2);
    teardown.push(() => helper.helper.dispose());
    const first = await connectedLink(helper, 'boot-1');
    expect((await spawnOver(first, 's1', 'task-1', 1)).ok).toBe(true);
    first.stop();
    await settle();

    const second = await connectedLink(helper, 'boot-2');
    second.post({ type: 'kill', ptyId: 1 });
    await settle();
    expect(helper.fakes[0].kill).not.toHaveBeenCalled();
    const refused = await spawnOver(second, 's2', 'task-1', 1);
    expect(refused.ok === false && refused.error.code).toBe('SPAWN_REFUSED_LIVE');
    expect(helper.helper.snapshot().sessions).toEqual([expect.objectContaining({ sessionId: 's1', alive: true, wirePtyId: null })]);
  });

  it('(c) keeps guarding a live PTY whose session main removed, until it exits', async () => {
    const helper = makeHelperRig(2);
    teardown.push(() => helper.helper.dispose());
    const link = await connectedLink(helper);
    expect((await spawnOver(link, 's1', 'task-1', 1)).ok).toBe(true);

    // A refused start's sibling drain posts this for the row the live PTY belongs to.
    link.post({ type: 'removeSession', sessionId: 's1' });
    await settle();
    const refused = await spawnOver(link, 's2', 'task-1', 2);
    expect(refused.ok === false && refused.error.code).toBe('SPAWN_REFUSED_LIVE');
    expect(helper.spawnPty).toHaveBeenCalledTimes(1);
    expect(helper.helper.snapshot().sessions).toEqual([expect.objectContaining({ sessionId: 's1', alive: true })]);

    // Its exit lets the entry go, so the next start runs and the ledger holds only the new one.
    helper.fakes[0].exit(0);
    await settle();
    expect((await spawnOver(link, 's3', 'task-1', 3)).ok).toBe(true);
    expect(helper.helper.snapshot().sessions.map((record) => record.sessionId)).toEqual(['s3']);
  });
});

describe('RemoteLink state reports and a link that was stopped', () => {
  async function connectedLink(helper: HelperRig): Promise<{ link: RemoteLink; states: string[] }> {
    const states: string[] = [];
    const link = new RemoteLink({ identity: identity('boot-1'), connect: async () => dialHelper(helper), reconnect: FAST });
    link.setHandlers({ onStateChanged: (state) => states.push(state) });
    teardown.push(() => link.stop());
    link.start();
    await settle();
    expect(link.state).toBe('connected');
    states.length = 0;
    return { link, states };
  }

  it('reports stopped, and never reconnecting, when a connected link is stopped', async () => {
    const helper = makeHelperRig(0);
    teardown.push(() => helper.helper.dispose());
    const { link, states } = await connectedLink(helper);

    link.stop();
    await settle();

    expect(states).toContain('stopped');
    expect(states).not.toContain('reconnecting');
    expect(link.state).toBe('stopped');
  });

  it('rejects a request still out at a stop as link-stopped, which holds across the pty host transport (Sentry DESKTOP-4N)', async () => {
    const helper = makeHelperRig(1);
    teardown.push(() => helper.helper.dispose());
    const held = holdCoreSpawns(helper.helper);
    teardown.push(() => held.release());
    const { link } = await connectedLink(helper);

    const spawning = link.request('spawn', { ...spawnParams('s1', 'task-1'), ptyId: 1, sentAtMs: Date.now() });
    await settle();
    link.stop();
    const rejected = await spawning.then(() => null, (error: unknown) => error);

    expect(rejected).toMatchObject({ name: 'HostRequestUnansweredError', code: 'HOST_LINK_STOPPED' });
    expect(isHostLinkStoppedError(fromPtyHostError(toPtyHostError(rejected)))).toBe(true);
  });

  // A request stays pending across a drop and rejects on its own timer. One whose wait ran out while the
  // link was down never had a host to answer it, so it says so, and a launch report reads it as the
  // drop it is (Sentry DESKTOP-4N on 0.69.0: a `pathPresence` that sat out its 30 s while the link
  // reconnected filed as a slow host).
  describe('a request whose wait runs out', () => {
    async function linkWithReachability(helper: HelperRig, requestTimeoutMs: number): Promise<{ link: RemoteLink; reachability: { reachable: boolean } }> {
      const reachability = { reachable: true };
      const link = new RemoteLink({
        identity: identity('boot-1'),
        connect: async () => {
          if (!reachability.reachable) throw new Error('the host is out of reach');
          return dialHelper(helper);
        },
        reconnect: FAST,
        requestTimeoutMs,
      });
      teardown.push(() => link.stop());
      link.start();
      await settle();
      expect(link.state).toBe('connected');
      return { link, reachability };
    }

    function spawnHeld(link: RemoteLink): Promise<unknown> {
      return link.request('spawn', { ...spawnParams('s1', 'task-1'), ptyId: 1, sentAtMs: Date.now() }).then(() => null, (error: unknown) => error);
    }

    it('says the link was down when it dropped and stayed down for the wait, which holds across the pty host transport', async () => {
      const helper = makeHelperRig(1);
      teardown.push(() => helper.helper.dispose());
      const held = holdCoreSpawns(helper.helper);
      teardown.push(() => held.release());
      const { link, reachability } = await linkWithReachability(helper, 2_000);

      const rejection = spawnHeld(link);
      await settle();
      reachability.reachable = false;
      helper.linkStreams.at(-1)?.destroy();
      await settle(2_500);

      const rejected = await rejection;
      expect(link.state).not.toBe('connected');
      expect(rejected).toMatchObject({ name: 'HostRequestUnansweredError', code: 'HOST_LINK_DOWN' });
      expect(isHostLinkDownError(fromPtyHostError(toPtyHostError(rejected)))).toBe(true);
    });

    it('says the link was down when it came back with less of the wait left than it was gone for', async () => {
      const helper = makeHelperRig(1);
      teardown.push(() => helper.helper.dispose());
      const held = holdCoreSpawns(helper.helper);
      teardown.push(() => held.release());
      const { link, reachability } = await linkWithReachability(helper, 4_000);

      const rejection = spawnHeld(link);
      await settle();
      reachability.reachable = false;
      helper.linkStreams.at(-1)?.destroy();
      await settle(3_000);
      reachability.reachable = true;
      await settle(1_500);

      expect(link.state).toBe('connected');
      expect(await rejection).toMatchObject({ name: 'HostRequestUnansweredError', code: 'HOST_LINK_DOWN' });
    });

    it('says the link was down for a request made while it was already down, when it came back with the wait half gone', async () => {
      const helper = makeHelperRig(1);
      teardown.push(() => helper.helper.dispose());
      const held = holdCoreSpawns(helper.helper);
      teardown.push(() => held.release());
      const { link, reachability } = await linkWithReachability(helper, 4_000);

      reachability.reachable = false;
      helper.linkStreams.at(-1)?.destroy();
      await settle(200);
      expect(link.state).not.toBe('connected');
      const rejection = spawnHeld(link);
      await settle(2_500);
      reachability.reachable = true;
      await settle(1_500);

      expect(link.state).toBe('connected');
      expect(await rejection).toMatchObject({ name: 'HostRequestUnansweredError', code: 'HOST_LINK_DOWN' });
    });

    it('adds up the time the link was down across drops that are each under half the wait', async () => {
      const helper = makeHelperRig(1);
      teardown.push(() => helper.helper.dispose());
      const held = holdCoreSpawns(helper.helper);
      teardown.push(() => held.release());
      const { link, reachability } = await linkWithReachability(helper, 6_000);

      const rejection = spawnHeld(link);
      await settle();
      for (let drop = 0; drop < 2; drop += 1) {
        reachability.reachable = false;
        helper.linkStreams.at(-1)?.destroy();
        await settle(2_100);
        reachability.reachable = true;
        await settle(600);
        expect(link.state).toBe('connected');
      }
      await settle(1_000);

      expect(await rejection).toMatchObject({ name: 'HostRequestUnansweredError', code: 'HOST_LINK_DOWN' });
    });

    it('stays a host with no answer when the link was up the whole wait', async () => {
      const helper = makeHelperRig(1);
      teardown.push(() => helper.helper.dispose());
      const held = holdCoreSpawns(helper.helper);
      teardown.push(() => held.release());
      const { link } = await linkWithReachability(helper, 2_000);

      const rejection = spawnHeld(link);
      await settle(2_500);

      expect(await rejection).toMatchObject({ name: 'HostRequestUnansweredError', code: 'HOST_NO_ANSWER' });
    });

    it('stays a host with no answer after a brief drop the link came back from', async () => {
      const helper = makeHelperRig(1);
      teardown.push(() => helper.helper.dispose());
      const held = holdCoreSpawns(helper.helper);
      teardown.push(() => held.release());
      const { link } = await linkWithReachability(helper, 4_000);

      const rejection = spawnHeld(link);
      await settle();
      helper.linkStreams.at(-1)?.destroy();
      await settle(4_500);

      expect(link.state).toBe('connected');
      const rejected = await rejection;
      expect(rejected).toMatchObject({ name: 'HostRequestUnansweredError', code: 'HOST_NO_ANSWER' });
      expect(isHostLinkDownError(rejected)).toBe(false);
    });
  });

  it('still reports reconnecting when a running link drops', async () => {
    const helper = makeHelperRig(0);
    teardown.push(() => helper.helper.dispose());
    const { link, states } = await connectedLink(helper);

    helper.linkStreams.at(-1)?.destroy();
    await settle(10);

    expect(states[0]).toBe('reconnecting');
    expect(link.state).not.toBe('stopped');
  });

  it('sends nothing for a renderer port message that arrives after stop', async () => {
    const helper = makeHelperRig(0);
    teardown.push(() => helper.helper.dispose());
    const { link } = await connectedLink(helper);
    const renderer = createFakeRendererPort();
    link.attachRendererPort(1, renderer.port);
    const sends = vi.spyOn((link as unknown as { endpoint: { send(message: unknown, raw?: Uint8Array): void } }).endpoint, 'send');

    renderer.send({ type: 'write', sessionId: 's1', data: 'while running' });
    expect(sends).toHaveBeenCalledTimes(1);

    link.stop();
    sends.mockClear();
    renderer.send({ type: 'write', sessionId: 's1', data: 'after stop' });
    expect(sends).not.toHaveBeenCalled();
  });

  it('sends the helper nothing at a quit and just lets go, so no agent is ended', async () => {
    const helper = makeHelperRig(0);
    teardown.push(() => helper.helper.dispose());
    const { link } = await connectedLink(helper);
    const requests = vi.spyOn(link, 'requestHelper');

    link.shutdown();
    await settle();

    expect(requests).not.toHaveBeenCalled();
    expect(link.state).toBe('stopped');
  });
});

describe('RemoteLink when a dial fails after stop', () => {
  it('stays stopped and never reports reconnecting, since nothing brings a stopped state back', async () => {
    let rejectDial: (error: Error) => void = () => undefined;
    const connect = vi.fn(() => new Promise<never>((_resolve, reject) => { rejectDial = reject; }));
    const states: string[] = [];
    const link = new RemoteLink({ identity: identity('boot-1'), connect, reconnect: FAST });
    link.setHandlers({ onStateChanged: (state) => states.push(state) });
    teardown.push(() => link.stop());
    link.start();
    await settle(10);
    expect(connect).toHaveBeenCalledTimes(1);

    link.stop();
    states.length = 0;
    rejectDial(new Error('host unreachable'));
    await settle(1_000);

    expect(link.state).toBe('stopped');
    expect(states).not.toContain('reconnecting');
    expect(connect).toHaveBeenCalledTimes(1);
  });
});

describe('RemoteLink.redialNow', () => {
  it('dials again at once instead of waiting out the backoff', async () => {
    const connect = vi.fn(async () => { throw new Error('host unreachable'); });
    const link = new RemoteLink({ identity: identity('boot-1'), connect, reconnect: { initialDelayMs: 60_000, maxDelayMs: 600_000 } });
    teardown.push(() => link.stop());
    link.start();
    await settle(10);
    expect(connect).toHaveBeenCalledTimes(1);

    await settle(1_000);
    expect(connect).toHaveBeenCalledTimes(1);
    link.redialNow();
    await settle(10);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it('drops a live connection and dials again, so a Reconnect is not a no-op while the helper still has this computer', async () => {
    const helper = makeHelperRig(0);
    teardown.push(() => helper.helper.dispose());
    const connect = vi.fn(async () => dialHelper(helper));
    const link = new RemoteLink({ identity: identity('boot-1'), connect, reconnect: FAST });
    teardown.push(() => link.stop());
    link.start();
    await settle();
    expect(link.state).toBe('connected');
    expect(connect).toHaveBeenCalledTimes(1);

    link.redialNow();
    await settle();

    expect(connect).toHaveBeenCalledTimes(2);
    expect(link.state).toBe('connected');
  });

  /** A link that stays connected, with a backoff so long that only a skipped wait can redial in time. */
  async function connectedLinkWithLongBackoff() {
    const helper = makeHelperRig(0);
    teardown.push(() => helper.helper.dispose());
    const connect = vi.fn(async () => dialHelper(helper));
    const reports: Array<{ state: string; detail: string | null }> = [];
    const link = new RemoteLink({ identity: identity('boot-1'), connect, reconnect: { initialDelayMs: 60_000, maxDelayMs: 600_000 } });
    link.setHandlers({ onStateChanged: (state, detail) => reports.push({ state, detail }) });
    teardown.push(() => link.stop());
    link.start();
    await settle();
    expect(link.state).toBe('connected');
    return { link, connect, helper, reports };
  }

  it('redials a live connection without waiting out the backoff', async () => {
    const { link, connect } = await connectedLinkWithLongBackoff();

    link.redialNow();
    await settle(200);

    expect(connect).toHaveBeenCalledTimes(2);
    expect(link.state).toBe('connected');
  });

  it('reports the drop it was asked for with no reason, so the row does not show reconnecting as a failure', async () => {
    const { link, reports } = await connectedLinkWithLongBackoff();
    reports.length = 0;

    link.redialNow();
    await settle(200);

    const drops = reports.filter((report) => report.state === 'reconnecting');
    expect(drops.length).toBeGreaterThan(0);
    for (const drop of drops) expect(drop.detail).toBeNull();
    expect(reports.some((report) => report.detail === 'reconnecting')).toBe(false);
  });

  it('reports no reason for every connection a redial drops, a pending handshake beside the active one included', async () => {
    const { link, connect, helper, reports } = await connectedLinkWithLongBackoff();
    const endpoint = (link as unknown as { endpoint: { attach(stream: Duplex): void } }).endpoint;
    // A stream that swallows the hello and never answers stays pending next to the active connection.
    endpoint.attach(new Duplex({ read() {}, write(_chunk, _encoding, done) { done(); } }));
    reports.length = 0;

    link.redialNow();

    // Both connections were dropped inside the call, so both reported, and neither with a reason.
    const dropReports = reports.filter((report) => report.state === 'reconnecting');
    expect(dropReports).toHaveLength(2);
    for (const report of reports) expect(report.detail).toBeNull();

    await settle(200);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(link.state).toBe('connected');
    reports.length = 0;

    // The quiet flag ended with the call: a later drop nobody asked for carries its reason.
    helper.linkStreams[helper.linkStreams.length - 1].destroy();
    await settle(200);

    const laterDrop = reports.find((report) => report.state === 'reconnecting');
    expect(laterDrop).toBeDefined();
    expect(laterDrop?.detail).not.toBeNull();
    expect(laterDrop?.detail).not.toBe('');
  });

  it('still reports the reason of a later drop nobody asked for', async () => {
    const { link, connect, helper, reports } = await connectedLinkWithLongBackoff();
    link.redialNow();
    await settle(200);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(link.state).toBe('connected');
    reports.length = 0;

    helper.linkStreams[helper.linkStreams.length - 1].destroy();
    await settle(200);

    const drop = reports.find((report) => report.state === 'reconnecting');
    expect(drop).toBeDefined();
    expect(drop?.detail).not.toBeNull();
    expect(drop?.detail).not.toBe('');
  });
});
