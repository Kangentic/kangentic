/**
 * The edges of a message sent in parts (Sentry DESKTOP-6X). If this file goes, a joiner that mishandles a
 * restart, a stray part or a malformed body goes unnoticed, and a user's remote session either reports one
 * fault per stray part, joins two messages into one, or leaks terminal text into an error report.
 * `remote-large-reply.test.ts` covers the round trip through the real helper and link.
 */
import { describe, expect, it } from 'vitest';
import { FRAME_OVERFLOW_MESSAGE, FrameKind, FrameTooLargeError, MAX_FRAME_JSON_BYTES, MAX_FRAME_RAW_BYTES, encodeFrame } from '../../src/main/remote/protocol/frame-codec';
import { MessagePartError, MessagePartJoiner, packedMessageBytes, splitMessage } from '../../src/main/remote/protocol/message-parts';
import { parseHelperMessage } from '../../src/main/remote/protocol/messages';
import { HOST_REPLY_TOO_LARGE_CODE, HOST_REPLY_TOO_LARGE_ERROR_NAME } from '../../src/main/remote/protocol/host-reply-too-large-error';
import { fromHelperReplyError } from '../../src/main/remote/link/remote-link';

type Joined = { json: unknown; raw: Buffer } | null;

function pushAll(joiner: MessagePartJoiner, parts: ReturnType<typeof splitMessage>): Joined {
  let joined: Joined = null;
  for (const part of parts) joined = joiner.push(part.json, part.raw);
  return joined;
}

/** The packed form of a message: a 4-byte JSON length, the JSON text, then the raw bytes. */
function pack(jsonText: string, raw: Buffer = Buffer.alloc(0)): Buffer {
  const jsonBytes = Buffer.from(jsonText, 'utf8');
  const prefix = Buffer.alloc(4);
  prefix.writeUInt32BE(jsonBytes.length, 0);
  return Buffer.concat([prefix, jsonBytes, raw]);
}

function catchError(action: () => unknown): unknown {
  try {
    action();
  } catch (error) {
    return error;
  }
  return null;
}

describe('joining the parts of a message', () => {
  it('joins a message that fits one part to the same JSON and raw bytes', () => {
    const json = { t: 'reply', id: 3, ok: true };
    const raw = Buffer.from('hello');
    const parts = splitMessage(1, json, raw);
    expect(parts).toHaveLength(1);
    expect(parts[0].json).toEqual({ t: 'part', splitId: 1, index: 0, last: true });
    const joined = new MessagePartJoiner().push(parts[0].json, parts[0].raw);
    expect(joined?.json).toEqual(json);
    expect(joined?.raw.equals(raw)).toBe(true);
  });

  it('restarts at a second index 0: the earlier half is discarded and the new message joins whole', () => {
    const first = splitMessage(1, { n: 1 }, Buffer.alloc(3_000, 1), 1_000);
    const second = splitMessage(2, { n: 2 }, Buffer.alloc(2_500, 2), 1_000);
    const joiner = new MessagePartJoiner();
    expect(joiner.push(first[0].json, first[0].raw)).toBeNull();
    expect(joiner.push(first[1].json, first[1].raw)).toBeNull();
    const joined = pushAll(joiner, second);
    expect(joined?.json).toEqual({ n: 2 });
    expect(joined?.raw.equals(Buffer.alloc(2_500, 2))).toBe(true);
  });

  it('refuses a part of another message at the expected next index', () => {
    const first = splitMessage(1, { n: 1 }, Buffer.alloc(3_000), 1_000);
    const stray = splitMessage(99, { n: 99 }, Buffer.alloc(3_000), 1_000);
    const joiner = new MessagePartJoiner();
    joiner.push(first[0].json, first[0].raw);
    expect(() => joiner.push(stray[1].json, stray[1].raw)).toThrow(MessagePartError);
  });

  it('abandons after an out-of-order fault: the rest is dropped without a throw and the next message joins', () => {
    const cut = splitMessage(1, { n: 1 }, Buffer.alloc(4_000, 1), 1_000);
    const next = splitMessage(2, { n: 2 }, Buffer.alloc(1_500, 2), 1_000);
    const joiner = new MessagePartJoiner();
    joiner.push(cut[0].json, cut[0].raw);
    expect(() => joiner.push(cut[2].json, cut[2].raw)).toThrow(MessagePartError);
    expect(joiner.push(cut[3].json, cut[3].raw)).toBeNull();
    expect(joiner.push(cut[4].json, cut[4].raw)).toBeNull();
    const joined = pushAll(joiner, next);
    expect(joined?.json).toEqual({ n: 2 });
    expect(joined?.raw.equals(Buffer.alloc(1_500, 2))).toBe(true);
  });

  it('abandons after a cap fault: the rest is dropped without a throw and the next message joins', () => {
    const cut = splitMessage(1, { n: 1 }, Buffer.alloc(4_000, 1), 1_000);
    const next = splitMessage(2, { n: 2 }, Buffer.alloc(500, 2), 1_000);
    const joiner = new MessagePartJoiner(2_500);
    joiner.push(cut[0].json, cut[0].raw);
    joiner.push(cut[1].json, cut[1].raw);
    expect(() => joiner.push(cut[2].json, cut[2].raw)).toThrow(MessagePartError);
    expect(joiner.push(cut[3].json, cut[3].raw)).toBeNull();
    expect(joiner.push(cut[4].json, cut[4].raw)).toBeNull();
    const joined = pushAll(joiner, next);
    expect(joined?.json).toEqual({ n: 2 });
    expect(joined?.raw.equals(Buffer.alloc(500, 2))).toBe(true);
  });

  it('refuses a last part whose packed bytes are malformed', () => {
    const header = { splitId: 1, index: 0, last: true };
    expect(() => new MessagePartJoiner().push(header, Buffer.from([0, 0, 1]))).toThrow(MessagePartError);

    const longerThanBuffer = Buffer.alloc(8);
    longerThanBuffer.writeUInt32BE(500, 0);
    expect(() => new MessagePartJoiner().push(header, longerThanBuffer)).toThrow(MessagePartError);
  });

  it('names a body that does not parse without quoting it, and keeps the parser error as the cause', () => {
    const marker = 'SECRET-TERMINAL-TEXT';
    const error = catchError(() => new MessagePartJoiner().push({ splitId: 1, index: 0, last: true }, pack(`{"a": ${marker}`)));
    expect(error).toBeInstanceOf(MessagePartError);
    const failure = error as MessagePartError;
    expect(failure.message).toBe('a message in parts does not parse');
    expect(failure.message).not.toContain(marker);
    expect(failure.cause).toBeInstanceOf(SyntaxError);
  });
});

describe('the size of a message in parts', () => {
  it('packedMessageBytes equals the raw length of the parts for the sizes a real overflow reports', () => {
    const json = { t: 'reply', id: 1, ok: true, result: 'x'.repeat(300_000) };
    const raw = Buffer.alloc(1_234, 7);
    const error = catchError(() => encodeFrame({ kind: FrameKind.message, offset: 0, json, raw })) as FrameTooLargeError;
    expect(error).toBeInstanceOf(FrameTooLargeError);
    const parts = splitMessage(1, json, raw);
    const total = parts.reduce((sum, part) => sum + part.raw.length, 0);
    expect(packedMessageBytes(error.jsonBytes, error.rawBytes)).toBe(total);
  });
});

describe('a part header from the helper', () => {
  const valid = { t: 'part', splitId: 4, index: 2, last: false };

  it('is returned when it is whole', () => {
    expect(parseHelperMessage(valid)).toEqual(valid);
  });

  it.each([
    ['a negative index', { ...valid, index: -1 }],
    ['a negative splitId', { ...valid, splitId: -1 }],
    ['a string index', { ...valid, index: '2' }],
    ['a fractional index', { ...valid, index: 1.5 }],
    ['a NaN splitId', { ...valid, splitId: Number.NaN }],
    ['a missing splitId', { t: 'part', index: 2, last: false }],
    ['a missing last', { t: 'part', splitId: 4, index: 2 }],
    ['a non-boolean last', { ...valid, last: 'true' }],
  ])('is null with %s', (_label, message) => {
    expect(parseHelperMessage(message)).toBeNull();
  });
});

describe('an older helper overflow reply', () => {
  function overflowMessage(input: { json?: unknown; raw?: Uint8Array }): string {
    const error = catchError(() => encodeFrame({ kind: FrameKind.message, offset: 0, ...input }));
    expect(error).toBeInstanceOf(FrameTooLargeError);
    const message = (error as Error).message;
    expect(FRAME_OVERFLOW_MESSAGE.test(message)).toBe(true);
    return message;
  }

  it.each([
    ['JSON', () => overflowMessage({ json: { text: 'x'.repeat(MAX_FRAME_JSON_BYTES + 1) } })],
    ['raw', () => overflowMessage({ raw: Buffer.alloc(MAX_FRAME_RAW_BYTES + 1) })],
  ])('reads the codec text of a %s body overflow as the named error', (_label, makeMessage) => {
    const error = fromHelperReplyError('getRawScrollback', { name: 'RangeError', message: makeMessage() });
    expect(error.name).toBe(HOST_REPLY_TOO_LARGE_ERROR_NAME);
    expect((error as NodeJS.ErrnoException).code).toBe(HOST_REPLY_TOO_LARGE_CODE);
    expect(error.message).toContain('getRawScrollback');
  });

  it('passes a RangeError with other text through', () => {
    const error = fromHelperReplyError('getRawScrollback', { name: 'RangeError', message: 'frame kind 256 does not fit one byte' });
    expect(error.name).toBe('RangeError');
    expect(error.message).toBe('frame kind 256 does not fit one byte');
  });
});
