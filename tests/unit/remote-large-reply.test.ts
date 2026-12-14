/**
 * A reply or a port message from the SSH helper that is larger than one frame (Sentry DESKTOP-6X). A frame's
 * JSON body is capped at 256 KiB and its raw body at 1 MiB, and a TUI's scrollback ring passes both long
 * before its trim: ESC is six bytes once escaped in JSON and box drawing is three in UTF-8. The helper used to
 * answer such a read with the codec's own `RangeError`, so every by-session read of a long remote session
 * (the startup failure notice, the suspend id scan, artifact links, the desktop replay) got nothing.
 *
 * The real `HelperServer` around the real `PtyHostCore`, a real `RemoteLink`, and the real frame codec over an
 * in-memory pair: what crosses here is what crosses an `ssh` pipe.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { duplexPair, type Duplex } from 'node:stream';
import { RemoteLink, fromHelperReplyError } from '../../src/main/remote/link/remote-link';
import { PtyHostClient } from '../../src/main/pty/host/pty-host-client';
import type { RendererPort } from '../../src/main/pty/host/protocol';
import type { FromPtyHostPortMessage } from '../../src/shared/pty/pty-port-protocol';
import { MAX_FRAME_JSON_BYTES, MAX_FRAME_RAW_BYTES } from '../../src/main/remote/protocol/frame-codec';
import { ResumeEndpoint } from '../../src/main/remote/protocol/resume-endpoint';
import { MessagePartError, MessagePartJoiner, splitMessage } from '../../src/main/remote/protocol/message-parts';
import { HOST_REPLY_TOO_LARGE_CODE, HOST_REPLY_TOO_LARGE_ERROR_NAME } from '../../src/main/remote/protocol/host-reply-too-large-error';
import { dialHelper, makeHelperRig, settle, spawnParams, type HelperRig } from './helpers/remote-link-rig';

const teardown: Array<() => void> = [];

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  for (const undo of teardown.splice(0)) undo();
  vi.useRealTimers();
});

interface Rig {
  helperRig: HelperRig;
  link: RemoteLink;
  client: PtyHostClient;
}

function makeRig(maxSplitMessageBytes?: number): Rig {
  const helperRig = makeHelperRig(1, maxSplitMessageBytes === undefined ? {} : { maxSplitMessageBytes });
  const link = new RemoteLink({
    identity: { installId: 'install-a', bootId: 'boot-1', label: 'a test computer' },
    connect: async () => dialHelper(helperRig),
    reconnect: { initialDelayMs: 100, maxDelayMs: 400 },
    requestTimeoutMs: 600_000,
  });
  link.start();
  teardown.push(() => link.stop(), () => helperRig.helper.dispose());
  return { helperRig, link, client: new PtyHostClient(link) };
}

async function ask<T>(promise: Promise<T>): Promise<T> {
  await settle();
  return promise;
}

/**
 * One line of a TUI frame: a 256-color escape, a full-width rule of box drawing (an agent's input box draws
 * one across the terminal), a reset, and a body between vertical bars.
 */
const TUI_LINE = `\x1b[38;5;208m┌${'─'.repeat(60)}┐\x1b[0m │ working │ \x1b[2m42%\x1b[22m\r\n`;
/** Under the ring's trim threshold (512K plus 256K of slack), so the whole feed stays in the ring. */
const RING_CHARACTERS = 700_000;

/** Feed the fake PTY a TUI's output in the pieces a real PTY reads, until the ring holds about RING_CHARACTERS. */
async function fillRing(rig: Rig): Promise<void> {
  const piece = TUI_LINE.repeat(Math.ceil(64_000 / TUI_LINE.length));
  for (let fed = 0; fed < RING_CHARACTERS; fed += piece.length) {
    rig.helperRig.fakes[0].feed(piece);
    await settle(0);
  }
  await settle();
}

async function spawnAndFill(rig: Rig): Promise<string> {
  await settle();
  const spawned = await ask(rig.client.spawn(spawnParams('s1', 'task-1')));
  expect(spawned.ok).toBe(true);
  await fillRing(rig);
  return rig.helperRig.helper.core.getRawScrollback('s1');
}

describe('a reply past one frame', () => {
  it('carries a whole TUI ring back for getRawScrollback, byte for byte', async () => {
    const rig = makeRig();
    const ring = await spawnAndFill(rig);
    // The case the frame cap could not carry: over the JSON cap escaped, and over the raw cap as UTF-8.
    expect(ring.length).toBeGreaterThan(600_000);
    expect(Buffer.byteLength(JSON.stringify(ring))).toBeGreaterThan(MAX_FRAME_JSON_BYTES);
    expect(Buffer.byteLength(ring, 'utf8')).toBeGreaterThan(MAX_FRAME_RAW_BYTES);

    const answer = await ask(rig.client.getRawScrollback('s1'));
    expect(answer.length).toBe(ring.length);
    expect(answer === ring).toBe(true);
  });

  it('carries a desktop replay past the raw cap to the renderer port that asked', async () => {
    const rig = makeRig();
    await spawnAndFill(rig);
    const replay = await rig.helperRig.helper.core.getScrollback('s1', false);
    expect(Buffer.byteLength(replay, 'utf8')).toBeGreaterThan(MAX_FRAME_RAW_BYTES);

    const received: FromPtyHostPortMessage[] = [];
    const port: RendererPort = {
      postMessage: (message) => { received.push(message); },
      on: () => port,
      start: () => undefined,
      close: () => undefined,
    };
    rig.link.attachRendererPort(7, port);
    const answer = await ask(rig.link.request('getScrollbackForRenderer', { sessionId: 's1', settle: false, rendererId: 7, requestId: 3 }));
    await settle();
    expect(answer.sentToPort).toBe(true);
    const scrollback = received.find((message) => message.type === 'scrollback');
    expect(scrollback).toBeDefined();
    expect(scrollback && 'data' in scrollback ? scrollback.data === replay : false).toBe(true);
    expect(scrollback && 'requestId' in scrollback ? scrollback.requestId : null).toBe(3);
  });

  it('answers a reply past the parts cap with a named error, never the codec RangeError', async () => {
    const rig = makeRig(512 * 1024);
    await spawnAndFill(rig);
    const failure = await ask(rig.client.getRawScrollback('s1').catch((error: unknown) => error));
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).name).toBe(HOST_REPLY_TOO_LARGE_ERROR_NAME);
    expect((failure as NodeJS.ErrnoException).code).toBe(HOST_REPLY_TOO_LARGE_CODE);
    expect((failure as Error).message).toContain('getRawScrollback');
  });
});

describe('a drop in the middle of a message in parts', () => {
  /**
   * Join a link to the helper through a cut that lets `cutAfterBytes` of the helper's output through once
   * armed, then ends the connection: the link has the first part of the answer and not the rest.
   */
  function dialWithCut(rig: HelperRig): { stream: Duplex; arm(cutAfterBytes: number): void } {
    const [linkSide, linkInner] = duplexPair();
    const [helperInner, helperSide] = duplexPair();
    let budget: number | null = null;
    let cut = false;
    const cutAll = (): void => {
      for (const end of [linkSide, linkInner, helperInner, helperSide]) end.destroy();
    };
    linkInner.on('data', (chunk: Buffer) => { if (!cut) helperInner.write(chunk); });
    helperInner.on('data', (chunk: Buffer) => {
      if (cut) return;
      if (budget === null || chunk.length <= budget) {
        if (budget !== null) budget -= chunk.length;
        linkInner.write(chunk);
        return;
      }
      linkInner.write(chunk.subarray(0, budget));
      cut = true;
      // Late enough for the link to read what got through, as a socket's last bytes are read before its close.
      setTimeout(cutAll, 20);
    });
    linkSide.on('close', () => helperSide.destroy());
    helperSide.on('close', () => linkSide.destroy());
    rig.helper.accept(helperSide);
    return { stream: linkSide, arm: (cutAfterBytes) => { budget = cutAfterBytes; } };
  }

  it('keeps the parts that arrived, and joins the rest the resume replays', async () => {
    const helperRig = makeHelperRig(1);
    let firstDial: ReturnType<typeof dialWithCut> | null = null;
    const link = new RemoteLink({
      identity: { installId: 'install-a', bootId: 'boot-1', label: 'a test computer' },
      connect: async () => {
        if (firstDial) return dialHelper(helperRig);
        firstDial = dialWithCut(helperRig);
        return firstDial.stream;
      },
      reconnect: { initialDelayMs: 100, maxDelayMs: 400 },
      requestTimeoutMs: 600_000,
    });
    const relayed: string[] = [];
    link.setEventListener((event) => { if (event.type === 'handledError') relayed.push(event.code); });
    link.start();
    teardown.push(() => link.stop(), () => helperRig.helper.dispose());
    const rig: Rig = { helperRig, link, client: new PtyHostClient(link) };
    const ring = await spawnAndFill(rig);
    const states: string[] = [];
    link.setHandlers({ onStateChanged: (state) => states.push(state) });

    // Past the first 512 KiB part, inside the second: the link holds part 0 when the connection ends.
    firstDial!.arm(700_000);
    let joined: string | null = null;
    // A request still waiting when the test ends is failed by the link's stop: that is not this test's answer.
    void rig.client.getRawScrollback('s1').then((answer) => { joined = answer; }, () => undefined);
    await settle(2_000);
    expect(states).toContain('reconnecting');
    // A joiner that dropped part 0 at the drop never completes the answer: it waits out its timeout.
    expect(joined).not.toBeNull();
    expect(joined!.length).toBe(ring.length);
    expect(joined === ring).toBe(true);
    // A joiner that dropped part 0 at the drop would read part 1 as out of order and relay remote_frame.
    expect(relayed).toEqual([]);
  });
});

describe('a link that does not join parts', () => {
  it('gets the named error for an oversized reply, not parts it would drop', async () => {
    const helperRig = makeHelperRig(1);
    teardown.push(() => helperRig.helper.dispose());
    const replies: Array<Record<string, unknown>> = [];
    // An app from before parts: the same hello, with nothing saying it joins them.
    const olderLink = new ResumeEndpoint(
      {
        onMessage: (json) => {
          if (typeof json === 'object' && json !== null) replies.push(json as Record<string, unknown>);
        },
        onAttached: () => undefined,
        onDetached: () => undefined,
        onGap: () => undefined,
      },
      { role: 'link', protocol: { min: 1, max: 1 }, identity: { installId: 'install-old', bootId: 'boot-old', label: 'an older app' } },
    );
    const [linkSide, helperSide] = duplexPair();
    helperRig.helper.accept(helperSide);
    olderLink.attach(linkSide);
    teardown.push(() => olderLink.detach('done'));
    await settle();

    olderLink.send({ t: 'request', id: 1, method: 'spawn', params: { ...spawnParams('s1', 'task-1'), ptyId: 1, sentAtMs: 0 } });
    await settle();
    const piece = TUI_LINE.repeat(Math.ceil(64_000 / TUI_LINE.length));
    for (let fed = 0; fed < RING_CHARACTERS; fed += piece.length) {
      helperRig.fakes[0].feed(piece);
      await settle(0);
    }
    await settle();

    olderLink.send({ t: 'request', id: 2, method: 'getRawScrollback', params: { sessionId: 's1' } });
    await settle();
    expect(replies.some((message) => message.t === 'part')).toBe(false);
    const reply = replies.find((message) => message.t === 'reply' && message.id === 2);
    expect(reply).toMatchObject({ ok: false, error: { name: HOST_REPLY_TOO_LARGE_ERROR_NAME, code: HOST_REPLY_TOO_LARGE_CODE } });
  });
});

describe('splitting and joining a message', () => {
  it('rejoins a message cut through multi-byte characters into the same JSON and raw bytes', () => {
    const json = { t: 'reply', id: 9, ok: true, rawResult: true };
    // Odd part sizes put cuts inside the three-byte box characters and inside the JSON.
    const raw = Buffer.from('─│┌'.repeat(5_000), 'utf8');
    const parts = splitMessage(4, json, raw, 997);
    expect(parts.length).toBeGreaterThan(10);
    expect(parts.every((part) => part.raw.length <= 997)).toBe(true);
    expect(parts.filter((part) => part.json.last)).toHaveLength(1);
    const joiner = new MessagePartJoiner();
    let joined: { json: unknown; raw: Buffer } | null = null;
    for (const part of parts) joined = joiner.push(part.json, part.raw);
    expect(joined?.json).toEqual(json);
    expect(joined?.raw.equals(raw)).toBe(true);
  });

  it('refuses a part out of order, and a message past its cap', () => {
    const parts = splitMessage(1, { t: 'port' }, Buffer.alloc(3_000), 1_000);
    const outOfOrder = new MessagePartJoiner();
    outOfOrder.push(parts[0].json, parts[0].raw);
    expect(() => outOfOrder.push(parts[2].json, parts[2].raw)).toThrow(MessagePartError);
    const capped = new MessagePartJoiner(2_500);
    capped.push(parts[0].json, parts[0].raw);
    capped.push(parts[1].json, parts[1].raw);
    expect(() => capped.push(parts[2].json, parts[2].raw)).toThrow(MessagePartError);
  });

  it('drops what is left of a message a gap cut, and joins the next one whole', () => {
    const cut = splitMessage(1, { t: 'port', n: 1 }, Buffer.alloc(3_000, 1), 1_000);
    const next = splitMessage(2, { t: 'port', n: 2 }, Buffer.alloc(1_500, 2), 1_000);
    const joiner = new MessagePartJoiner();
    joiner.push(cut[0].json, cut[0].raw);
    joiner.abandon();
    // The gap took part 1; part 2 still arrives and is dropped without a fault.
    expect(joiner.push(cut[2].json, cut[2].raw)).toBeNull();
    let joined: { json: unknown; raw: Buffer } | null = null;
    for (const part of next) joined = joiner.push(part.json, part.raw);
    expect(joined?.json).toEqual({ t: 'port', n: 2 });
    expect(joined?.raw.equals(Buffer.alloc(1_500, 2))).toBe(true);
  });
});

describe('an older helper', () => {
  it('has its codec RangeError reply read as the named error', () => {
    const error = fromHelperReplyError('getRawScrollback', {
      name: 'RangeError',
      message: 'a 412345 byte JSON body is over the 262144 byte limit',
    });
    expect(error.name).toBe(HOST_REPLY_TOO_LARGE_ERROR_NAME);
    expect((error as NodeJS.ErrnoException).code).toBe(HOST_REPLY_TOO_LARGE_CODE);
    expect(error.message).toContain('getRawScrollback');
  });

  it('leaves any other error as the helper sent it', () => {
    const error = fromHelperReplyError('readFile', { name: 'Error', message: 'EACCES: permission denied', code: 'EACCES' });
    expect(error.name).toBe('Error');
    expect((error as NodeJS.ErrnoException).code).toBe('EACCES');
  });
});
