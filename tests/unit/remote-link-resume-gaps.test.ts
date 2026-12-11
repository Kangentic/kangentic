/**
 * Three behaviors of the host link that no other test pins (#913), each run on the real code:
 *
 * - A reconnect replays every kept frame, and the send-queue cap leaves those bytes out only while they
 *   are queued. Once they have left, a later stall hits the cap alone.
 * - A new app boot counts request ids from 1 again. A request of the old boot that ends later neither
 *   answers nor un-lists the new boot's request with the same id.
 * - The link asks the helper to rebind every session it takes back at once, not one after another, so a
 *   host with many agents costs one wait.
 *
 * What a user loses if one goes: a connection that is dropped on every reconnect or never dropped when
 * it stalls, a request that is answered with another app's answer, a take-back that waits N times.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Duplex, duplexPair } from 'node:stream';
import { ResumeEndpoint } from '../../src/main/remote/protocol/resume-endpoint';
import { RemoteLink } from '../../src/main/remote/link/remote-link';
import { PtyHostClient } from '../../src/main/pty/host/pty-host-client';
import type { HelperServer } from '../../src/main/remote/helper/helper-server';
import { dialHelper, makeHelperRig, settle, spawnParams, type HelperRig } from './helpers/remote-link-rig';

const teardown: Array<() => void> = [];

beforeEach(() => vi.useFakeTimers());

afterEach(() => {
  for (const undo of teardown.splice(0)) undo();
  vi.useRealTimers();
});

describe('the send queue cap after a replay', () => {
  interface Side {
    endpoint: ResumeEndpoint;
    received: number;
    detached: string[];
  }

  function makeSide(role: 'link' | 'helper', options: ConstructorParameters<typeof ResumeEndpoint>[1] extends infer T ? Partial<T> : never = {}): Side {
    const side: Side = { endpoint: undefined as unknown as ResumeEndpoint, received: 0, detached: [] };
    side.endpoint = new ResumeEndpoint(
      {
        onMessage: () => { side.received += 1; },
        onAttached: () => undefined,
        onDetached: (reason) => side.detached.push(reason),
        onGap: () => undefined,
      },
      { role, protocol: { min: 1, max: 1 }, identity: { name: role }, ...options },
    );
    teardown.push(() => side.endpoint.detach('test over'));
    return side;
  }

  it('is the cap alone once the replayed frames have left the queue, not the cap plus the replay', async () => {
    const MAX_WRITABLE_BYTES = 2_000;
    const FRAME_RAW_BYTES = 1_000;
    const KEPT_FRAMES = 40;
    const helper = makeSide('helper', { maxWritableBytes: MAX_WRITABLE_BYTES, ackIntervalMs: 50, retainLimitBytes: 1_000_000, deadAfterMs: 600_000, heartbeatMs: 600_000 });
    const link = makeSide('link', { ackIntervalMs: 50, deadAfterMs: 600_000, heartbeatMs: 600_000 });
    // Far more than the cap, kept for a replay: the new connection gets all of it at once.
    for (let index = 0; index < KEPT_FRAMES; index += 1) helper.endpoint.send({ n: index }, Buffer.alloc(FRAME_RAW_BYTES, 1));

    const [helperStream, linkStream] = duplexPair();
    helperStream.on('close', () => linkStream.destroy());
    linkStream.on('close', () => helperStream.destroy());
    helper.endpoint.attach(helperStream);
    link.endpoint.attach(linkStream);
    await settle(200);
    expect(link.received).toBe(KEPT_FRAMES);
    expect(helper.detached).toEqual([]);
    expect(helperStream.writableLength).toBe(0);

    // The peer stops reading, so what the helper sends from here on stays queued.
    linkStream.pause();
    for (let index = 0; index < 30; index += 1) helper.endpoint.send({ n: 100 + index }, Buffer.alloc(FRAME_RAW_BYTES, 2));

    // The peer's own read buffer takes about 16 KiB before anything queues here. With the replay still
    // allowed, the queue could hold the cap plus about 40 KiB more, and 30 frames would not reach it.
    expect(helper.detached).toEqual([expect.stringContaining('send queue stopped draining')]);
  });

  it('leaves out what is still queued of a replay, so a slow link is not dropped while the replay is leaving', async () => {
    const KEPT_FRAMES = 40;
    const helper = makeSide('helper', { maxWritableBytes: 2_000, ackIntervalMs: 50, retainLimitBytes: 1_000_000, deadAfterMs: 600_000, heartbeatMs: 600_000 });
    const link = makeSide('link', { ackIntervalMs: 50, deadAfterMs: 600_000, heartbeatMs: 600_000 });
    for (let index = 0; index < KEPT_FRAMES; index += 1) helper.endpoint.send({ n: index }, Buffer.alloc(1_000, 1));

    // A link that carries as many of the helper's frames as `mayPass` says. The first is its hello.
    let mayPass = 1;
    let carryNext: (() => void) | null = null;
    const helperStream: Duplex = new Duplex({
      read: () => undefined,
      write: (chunk: Buffer, _encoding, callback) => {
        const carry = (): void => {
          mayPass -= 1;
          carryNext = null;
          linkStream.push(chunk);
          callback();
        };
        if (mayPass > 0) carry();
        else carryNext = carry;
      },
    });
    const linkStream: Duplex = new Duplex({
      read: () => undefined,
      write: (chunk: Buffer, _encoding, callback) => {
        helperStream.push(chunk);
        callback();
      },
    });
    helper.endpoint.attach(helperStream);
    link.endpoint.attach(linkStream);
    await settle(200);

    // All but one frame of the replay gets through, which leaves the queue under its cap.
    mayPass = KEPT_FRAMES - 1;
    (carryNext as (() => void) | null)?.();
    await settle(200);
    expect(link.received).toBe(KEPT_FRAMES - 1);
    expect(helperStream.writableLength).toBeGreaterThan(1_000);
    expect(helperStream.writableLength).toBeLessThan(2_000);

    // Over the cap with the replay's last frame counted, and under it without.
    helper.endpoint.send({ n: 100 }, Buffer.alloc(1_000, 2));
    expect(helperStream.writableLength).toBeGreaterThan(2_000);
    expect(helper.detached).toEqual([]);

    // Two frames that are no replay are over the cap by themselves.
    helper.endpoint.send({ n: 101 }, Buffer.alloc(1_000, 2));
    expect(helper.detached).toEqual([expect.stringContaining('send queue stopped draining')]);
  });
});

/** Make `hostInfo` requests wait. Each taken request can be answered or failed later. */
function holdRequests(helper: HelperServer): Array<{ resolve: (result: unknown) => void; reject: (error: Error) => void }> {
  const taken: Array<{ resolve: (result: unknown) => void; reject: (error: Error) => void }> = [];
  const internals = helper as unknown as { runRequest(method: string, params: unknown, raw: Buffer): unknown };
  const runRequest = internals.runRequest.bind(helper);
  vi.spyOn(internals, 'runRequest').mockImplementation((method, params, raw) => (
    method === 'hostInfo' ? new Promise((resolve, reject) => taken.push({ resolve, reject })) : runRequest(method, params, raw)
  ));
  return taken;
}

describe('a new app boot that counts request ids from 1 again', () => {
  interface RawLink {
    endpoint: ResumeEndpoint;
    messages: Array<Record<string, unknown>>;
    replies(): Array<Record<string, unknown>>;
  }

  /** A link of one boot of the one installation, joined to the helper by a stream that ends when either end does. */
  function dialRaw(rig: HelperRig, bootId: string): RawLink {
    const messages: Array<Record<string, unknown>> = [];
    const endpoint = new ResumeEndpoint(
      {
        onMessage: (json) => { if (typeof json === 'object' && json !== null) messages.push(json as Record<string, unknown>); },
        onAttached: () => undefined,
        onDetached: () => undefined,
        onGap: () => undefined,
      },
      { role: 'link', protocol: { min: 1, max: 1 }, identity: { installId: 'install-a', bootId, label: 'a test computer' } },
    );
    const [linkSide, helperSide]: [Duplex, Duplex] = duplexPair();
    linkSide.on('close', () => helperSide.destroy());
    helperSide.on('close', () => linkSide.destroy());
    rig.helper.accept(helperSide);
    endpoint.attach(linkSide);
    teardown.push(() => endpoint.detach('test over'));
    return { endpoint, messages, replies: () => messages.filter((message) => message.t === 'reply') };
  }

  const request = { t: 'request', id: 1, method: 'hostInfo', params: {} };

  /** The old boot's request 1 is running when the new boot attaches and asks for its own request 1. */
  async function bothBootsAsking(): Promise<{ rig: HelperRig; newBoot: RawLink; taken: ReturnType<typeof holdRequests>; runningBeforeItAsks: number[] | undefined }> {
    const rig = makeHelperRig(0);
    teardown.push(() => rig.helper.dispose());
    const taken = holdRequests(rig.helper);
    const oldBoot = dialRaw(rig, 'boot-old');
    await settle();
    oldBoot.endpoint.send(request);
    await settle();
    expect(taken).toHaveLength(1);

    const newBoot = dialRaw(rig, 'boot-new');
    await settle();
    const runningBeforeItAsks = rig.helper.snapshot().running;
    newBoot.endpoint.send(request);
    await settle();
    expect(taken).toHaveLength(2);
    return { rig, newBoot, taken, runningBeforeItAsks };
  }

  it.each([
    ['an answer', (held: { resolve: (result: unknown) => void; reject: (error: Error) => void }) => held.resolve('the answer of the old app')],
    ['a failure', (held: { resolve: (result: unknown) => void; reject: (error: Error) => void }) => held.reject(new Error('the failure of the old app'))],
  ])('does not end the new request with the old request\'s %s, and ends it with its own', async (_label, endOld) => {
    const { newBoot, taken } = await bothBootsAsking();

    endOld(taken[0]);
    await settle();
    expect(newBoot.replies()).toEqual([]);

    taken[1].resolve('the answer of the new app');
    await settle();
    expect(newBoot.replies()).toEqual([{ t: 'reply', id: 1, ok: true, result: 'the answer of the new app' }]);
  });

  it('lists only its own requests as running, and the old request ending later does not take the same id out', async () => {
    const { rig, taken, runningBeforeItAsks } = await bothBootsAsking();
    // Nothing of the old boot is the new boot's to wait for.
    expect(runningBeforeItAsks).toEqual([]);
    expect(rig.helper.snapshot().running).toEqual([1]);

    taken[0].resolve('the answer of the old app');
    await settle();
    expect(rig.helper.snapshot().running).toEqual([1]);

    taken[1].resolve('the answer of the new app');
    await settle();
    expect(rig.helper.snapshot().running).toEqual([]);
  });
});

describe('taking back several sessions', () => {
  it('asks the helper to rebind all of them before any is answered', async () => {
    const SESSION_COUNT = 3;
    const rig = makeHelperRig(SESSION_COUNT);
    teardown.push(() => rig.helper.dispose());
    const link = new RemoteLink({
      identity: { installId: 'install-a', bootId: 'boot-1', label: 'a test computer' },
      connect: async () => dialHelper(rig),
      reconnect: { initialDelayMs: 100, maxDelayMs: 400 },
    });
    teardown.push(() => link.stop());
    const client = new PtyHostClient(link);
    link.start();
    await settle();
    expect(link.state).toBe('connected');
    const sessionIds = Array.from({ length: SESSION_COUNT }, (_unused, index) => `s${index + 1}`);
    for (const [index, sessionId] of sessionIds.entries()) {
      const spawning = client.spawn(spawnParams(sessionId, `task-${index + 1}`));
      await settle();
      const outcome = await spawning;
      expect(outcome.ok).toBe(true);
    }

    const taken: Array<(result: unknown) => void> = [];
    const internals = rig.helper as unknown as { runRequest(method: string, params: unknown, raw: Buffer): unknown };
    const runRequest = internals.runRequest.bind(rig.helper);
    vi.spyOn(internals, 'runRequest').mockImplementation((method, params, raw) => (
      method === 'rebind' ? new Promise((resolve) => taken.push(resolve)) : runRequest(method, params, raw)
    ));

    const rejoining = link.rejoinSessions(sessionIds.map((sessionId, index) => ({ sessionId, ptyId: 100 + index })));
    await settle();
    // One after another, only the first would be here, waiting for its answer.
    expect(taken).toHaveLength(SESSION_COUNT);

    for (const answer of taken) answer({ ok: true });
    await settle();
    expect(await rejoining).toEqual(sessionIds.map((sessionId) => ({ sessionId, rejoined: true })));
  });
});
