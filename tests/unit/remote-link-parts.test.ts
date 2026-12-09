/**
 * How the desktop link and the SSH helper handle a message in parts (Sentry DESKTOP-6X), beyond the whole-ring
 * cases in remote-large-reply.test.ts. If this file goes, a gap that cuts a long scrollback reply could glue
 * its tail onto the wrong message or report a defect that is only a lost connection, a broken part sequence
 * could answer a request with garbage or take the link down with it, the helper could send parts or raw replies
 * to an older app that drops them, and a terminal replay that never arrived would leave the renderer waiting
 * forever on a blank panel.
 *
 * The real `RemoteLink` is driven by hand-made helper messages from a bare `ResumeEndpoint`, and the real
 * `HelperServer` is read through a bare `ResumeEndpoint` standing in for the link.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { duplexPair } from 'node:stream';
import { RemoteLink } from '../../src/main/remote/link/remote-link';
import type { PtyHostEvent, RendererPort } from '../../src/main/pty/host/protocol';
import type { FromPtyHostPortMessage } from '../../src/shared/pty/pty-port-protocol';
import { ResumeEndpoint, type GapInfo, type PeerHello } from '../../src/main/remote/protocol/resume-endpoint';
import { splitMessage } from '../../src/main/remote/protocol/message-parts';
import { makeHelperRig, settle, spawnParams } from './helpers/remote-link-rig';

const teardown: Array<() => void> = [];

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  for (const undo of teardown.splice(0)) undo();
  vi.useRealTimers();
});

interface Received {
  json: Record<string, unknown>;
  raw: Buffer;
}

interface BareSide {
  endpoint: ResumeEndpoint;
  received: Received[];
  peers: PeerHello[];
}

/** One end of the link standing in for the other, answering by hand. */
function makeBareSide(role: 'link' | 'helper', identity: Record<string, string | number> = {}): BareSide {
  const side: BareSide = { endpoint: undefined as unknown as ResumeEndpoint, received: [], peers: [] };
  side.endpoint = new ResumeEndpoint(
    {
      onMessage: (json, raw) => { side.received.push({ json: json as Record<string, unknown>, raw }); },
      onAttached: (info) => { side.peers.push(info.peer); },
      onDetached: () => undefined,
      onGap: () => undefined,
    },
    { role, protocol: { min: 1, max: 1 }, identity },
  );
  teardown.push(() => side.endpoint.detach('test over'));
  return side;
}

interface LinkRig {
  link: RemoteLink;
  /** The helpers the link dials, in order. A dial with none queued fails and the link backs off. */
  upcoming: ResumeEndpoint[];
  /** The link's end of every connection, oldest first. */
  linkStreams: Array<{ destroy(): void }>;
  events: PtyHostEvent[];
  gaps: GapInfo[];
}

function makeLinkRig(endpoint?: ConstructorParameters<typeof RemoteLink>[0]['endpoint']): LinkRig {
  const upcoming: ResumeEndpoint[] = [];
  const linkStreams: LinkRig['linkStreams'] = [];
  const link = new RemoteLink({
    identity: { installId: 'install-a', bootId: 'boot-1', label: 'a test computer' },
    connect: async () => {
      const helper = upcoming.shift();
      if (!helper) throw new Error('no helper queued to dial');
      const [linkSide, helperSide] = duplexPair();
      linkSide.on('close', () => helperSide.destroy());
      helperSide.on('close', () => linkSide.destroy());
      helper.attach(helperSide);
      linkStreams.push(linkSide);
      return linkSide;
    },
    reconnect: { initialDelayMs: 100, maxDelayMs: 400 },
    requestTimeoutMs: 600_000,
    ...(endpoint ? { endpoint } : {}),
  });
  const rig: LinkRig = { link, upcoming, linkStreams, events: [], gaps: [] };
  link.setEventListener((event) => { rig.events.push(event); });
  link.setHandlers({ onGap: (info) => { rig.gaps.push(info); } });
  teardown.push(() => link.stop());
  return rig;
}

function exitEvent(exitCode: number): unknown {
  return { t: 'event', event: { type: 'exit', ptyId: 1, sessionId: 's1', exitCode, signal: null } };
}

function exitCodes(rig: LinkRig): number[] {
  return rig.events.flatMap((event) => (event.type === 'exit' ? [event.exitCode] : []));
}

function handledCodes(rig: LinkRig): string[] {
  return rig.events.flatMap((event) => (event.type === 'handledError' ? [event.code] : []));
}

function requestIds(side: BareSide, method: string): number[] {
  return side.received.filter((message) => message.json.t === 'request' && message.json.method === method).map((message) => message.json.id as number);
}

describe('the link and a message cut by a gap', () => {
  const PART_BYTES = 40;

  it('drops the rest of a half-joined message when an incoming gap cuts it, without reporting, and takes the next whole one', async () => {
    const rig = makeLinkRig();
    const first = makeBareSide('helper');
    rig.upcoming.push(first.endpoint);
    rig.link.start();
    await settle();

    const cut = splitMessage(1, exitEvent(1), undefined, PART_BYTES);
    const next = splitMessage(2, exitEvent(2), undefined, PART_BYTES);
    expect(cut.length).toBeGreaterThanOrEqual(3);
    first.endpoint.send(cut[0].json, cut[0].raw);
    await settle();

    // The helper process restarts and remembers nothing: it tells the link where its stream starts now, which
    // is an incoming gap, and then sends the tail of the message the link half holds and a whole new one.
    const restarted = makeBareSide('helper');
    for (const part of [...cut.slice(1), ...next]) restarted.endpoint.send(part.json, part.raw);
    rig.upcoming.push(restarted.endpoint);
    rig.linkStreams[0].destroy();
    await settle(1_000);

    expect(rig.gaps.map((gap) => gap.direction)).toEqual(['incoming']);
    // The tail of the cut message was dropped, not glued onto its first part.
    expect(exitCodes(rig)).toEqual([2]);
    expect(handledCodes(rig)).toEqual([]);
  });

  it('keeps a half-joined message across an outgoing gap, which loses nothing the link was sent', async () => {
    // The link keeps one frame for a replay, so a request it makes while down is a frame the helper cannot resume.
    const rig = makeLinkRig({ retainLimitBytes: 1 });
    const helper = makeBareSide('helper');
    rig.upcoming.push(helper.endpoint);
    rig.link.start();
    await settle();

    const straddling = splitMessage(1, exitEvent(1), undefined, PART_BYTES);
    const next = splitMessage(2, exitEvent(2), undefined, PART_BYTES);
    helper.endpoint.send(straddling[0].json, straddling[0].raw);
    await settle();

    rig.linkStreams[0].destroy();
    await settle(10);
    for (let count = 0; count < 3; count += 1) {
      // The link's stop fails what is still waiting then: not this test's answer.
      rig.link.requestHelper('hostInfo', {}).catch(() => undefined);
    }
    for (const part of [...straddling.slice(1), ...next]) helper.endpoint.send(part.json, part.raw);
    rig.upcoming.push(helper.endpoint);
    await settle(1_000);

    expect(rig.gaps.map((gap) => gap.direction)).toEqual(['outgoing']);
    expect(exitCodes(rig)).toEqual([1, 2]);
    expect(handledCodes(rig)).toEqual([]);
  });
});

describe('the link and a bad part sequence', () => {
  it('reports one remote_frame, leaves the request unanswered, and still takes the next reply', async () => {
    const rig = makeLinkRig();
    const helper = makeBareSide('helper');
    rig.upcoming.push(helper.endpoint);
    rig.link.start();
    await settle();

    let spoiled: 'pending' | 'resolved' | 'rejected' = 'pending';
    // The link's stop fails a request still waiting when the test ends: not this test's answer.
    void rig.link.requestHelper('hostInfo', {}).then(() => { spoiled = 'resolved'; }, () => { spoiled = 'rejected'; });
    const second = rig.link.requestHelper('hostInfo', {});
    second.catch(() => undefined);
    await settle();
    const [spoiledId, goodId] = requestIds(helper, 'hostInfo');

    const broken = splitMessage(1, { t: 'reply', id: spoiledId, ok: true, result: { filler: 'x'.repeat(300) } }, undefined, 100);
    expect(broken.length).toBeGreaterThanOrEqual(4);
    // Part 2 never arrives, so part 3 is out of order and every part after it is dropped quietly.
    for (const part of broken) {
      if (part.json.index !== 2) helper.endpoint.send(part.json, part.raw);
    }
    await settle();

    expect(handledCodes(rig)).toEqual(['remote_frame']);
    expect(spoiled).toBe('pending');

    for (const part of splitMessage(2, { t: 'reply', id: goodId, ok: true, result: { answer: 'good' } }, undefined, 20)) {
      helper.endpoint.send(part.json, part.raw);
    }
    await settle();
    await expect(second).resolves.toEqual({ answer: 'good' });
    expect(spoiled).toBe('pending');
    expect(handledCodes(rig)).toEqual(['remote_frame']);
  });
});

describe('what the helper puts on the wire for a reply', () => {
  /** A real helper with one PTY that has printed a little, asked over a bare endpoint with the given hello. */
  async function askHelper(identity: Record<string, string | number>): Promise<{ scrollbackReply: Received; objectReply: Received; ring: string }> {
    const helperRig = makeHelperRig(1);
    teardown.push(() => helperRig.helper.dispose());
    const link = makeBareSide('link', { installId: 'install-a', bootId: 'boot-1', label: 'a test computer', ...identity });
    const [linkSide, helperSide] = duplexPair();
    helperRig.helper.accept(helperSide);
    link.endpoint.attach(linkSide);
    await settle();

    link.endpoint.send({ t: 'request', id: 1, method: 'spawn', params: { ...spawnParams('s1', 'task-1'), ptyId: 1, sentAtMs: 0 } });
    await settle();
    helperRig.fakes[0].feed('a short line of output\r\n');
    await settle();
    link.endpoint.send({ t: 'request', id: 2, method: 'getRawScrollback', params: { sessionId: 's1' } });
    link.endpoint.send({ t: 'request', id: 3, method: 'hostInfo', params: {} });
    await settle();

    const reply = (id: number): Received => {
      const found = link.received.find((message) => message.json.t === 'reply' && message.json.id === id);
      if (!found) throw new Error(`no reply to request ${id}`);
      return found;
    };
    expect(link.received.some((message) => message.json.t === 'part')).toBe(false);
    return { scrollbackReply: reply(2), objectReply: reply(3), ring: helperRig.helper.core.getRawScrollback('s1') };
  }

  it('sends a small string as raw UTF-8 to a link whose hello says it joins parts, and an object as a result', async () => {
    const { scrollbackReply, objectReply, ring } = await askHelper({ joinsParts: 1 });
    expect(ring.length).toBeGreaterThan(0);
    expect(scrollbackReply.json).toMatchObject({ ok: true, rawResult: true });
    expect('result' in scrollbackReply.json).toBe(false);
    expect(scrollbackReply.raw.toString('utf8')).toBe(ring);
    expect(objectReply.json).toMatchObject({ ok: true });
    expect('rawResult' in objectReply.json).toBe(false);
    expect(typeof objectReply.json.result).toBe('object');
  });

  it.each([
    ['a hello with no joinsParts', {}],
    ['a joinsParts that is the string "true", not 1', { joinsParts: 'true' }],
  ])('sends the same string inside the JSON to %s', async (_label, identity) => {
    const { scrollbackReply, objectReply, ring } = await askHelper(identity);
    expect(ring.length).toBeGreaterThan(0);
    expect(scrollbackReply.json).toMatchObject({ ok: true, result: ring });
    expect('rawResult' in scrollbackReply.json).toBe(false);
    expect(scrollbackReply.raw.length).toBe(0);
    expect(typeof objectReply.json.result).toBe('object');
  });

  it('is told by the real link, whose hello says it joins parts', async () => {
    const rig = makeLinkRig();
    const helper = makeBareSide('helper');
    rig.upcoming.push(helper.endpoint);
    rig.link.start();
    await settle();
    expect(helper.peers).toHaveLength(1);
    expect(helper.peers[0].identity.joinsParts).toBe(1);
  });
});

describe('a terminal replay whose port message was lost', () => {
  const RENDERER_ID = 7;
  const RENDERER_REQUEST_ID = 3;

  interface ReplayRig {
    rig: LinkRig;
    helper: BareSide;
    posted: FromPtyHostPortMessage[];
    helperRequestId: number;
    replyId: number;
    asked: Promise<{ sentToPort: boolean }>;
  }

  async function askForReplay(): Promise<ReplayRig> {
    const rig = makeLinkRig();
    const helper = makeBareSide('helper');
    rig.upcoming.push(helper.endpoint);
    rig.link.start();
    await settle();
    const posted: FromPtyHostPortMessage[] = [];
    const port: RendererPort = {
      postMessage: (message) => { posted.push(message); },
      on: () => port,
      start: () => undefined,
      close: () => undefined,
    };
    rig.link.attachRendererPort(RENDERER_ID, port);
    const asked = rig.link.request('getScrollbackForRenderer', { sessionId: 's1', settle: false, rendererId: RENDERER_ID, requestId: RENDERER_REQUEST_ID });
    await settle();
    const request = helper.received.find((message) => message.json.t === 'request' && message.json.method === 'getScrollbackForRenderer');
    if (!request) throw new Error('the link never asked the helper for the replay');
    const helperRequestId = (request.json.params as { requestId: number }).requestId;
    // The helper is given its own id for the replay, not the renderer's, so the port message must echo it.
    expect(helperRequestId).not.toBe(RENDERER_REQUEST_ID);
    return { rig, helper, posted, helperRequestId, replyId: request.json.id as number, asked };
  }

  const answerSentToPort = (replay: ReplayRig): void => {
    replay.helper.endpoint.send({ t: 'reply', id: replay.replyId, ok: true, result: { sentToPort: true } });
  };

  it('tells the renderer that asked, by its own request id, when the port answer never arrived', async () => {
    const replay = await askForReplay();
    answerSentToPort(replay);
    await settle();
    await expect(replay.asked).resolves.toMatchObject({ sentToPort: true });
    expect(replay.posted).toHaveLength(1);
    expect(replay.posted[0]).toMatchObject({ type: 'scrollbackFailed', requestId: RENDERER_REQUEST_ID, message: expect.any(String) });
  });

  it('tells the renderer when the port answer arrived in parts with one missing', async () => {
    const replay = await askForReplay();
    const body = { t: 'port', message: { type: 'scrollback', requestId: replay.helperRequestId } };
    const parts = splitMessage(1, body, Buffer.from('r'.repeat(300)), 100);
    expect(parts.length).toBeGreaterThanOrEqual(4);
    for (const part of parts) {
      if (part.json.index !== 2) replay.helper.endpoint.send(part.json, part.raw);
    }
    answerSentToPort(replay);
    await settle();
    expect(replay.posted).toHaveLength(1);
    expect(replay.posted[0]).toMatchObject({ type: 'scrollbackFailed', requestId: RENDERER_REQUEST_ID });
  });

  it('posts no failure when the port answer arrived before the reply', async () => {
    const replay = await askForReplay();
    replay.helper.endpoint.send({ t: 'port', message: { type: 'scrollback', requestId: replay.helperRequestId } }, Buffer.from('the replay'));
    answerSentToPort(replay);
    await settle();
    await expect(replay.asked).resolves.toMatchObject({ sentToPort: true });
    expect(replay.posted).toEqual([{ type: 'scrollback', requestId: RENDERER_REQUEST_ID, data: 'the replay' }]);
  });
});
