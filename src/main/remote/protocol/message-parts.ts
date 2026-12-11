/**
 * A message from the helper too large for one frame crosses the link in parts (Sentry DESKTOP-6X). A frame
 * carries at most 256 KiB of JSON and 1 MiB of raw bytes, and a TUI's scrollback ring passes both: ESC is six
 * bytes once escaped in JSON, and box drawing is three in UTF-8.
 *
 * The whole message is packed into one buffer (a 4-byte JSON length, the JSON as UTF-8, then the raw bytes)
 * and cut into pieces that each ride as the raw body of a `{ t: 'part' }` frame. The receiver joins the bytes
 * before it decodes anything, so a cut through a multi-byte character is whole again, and no base64 is needed.
 * The joined message is then handled as if it had come in one frame.
 *
 * - The sequenced stream keeps the parts in order and sends them back to back, so a join needs only the next
 *   index. A part out of order, or a total past the cap, is the peer's encoder at fault, never the wire.
 * - The total is capped well below the endpoint's 24 MiB retention, so a drop in the middle of a message can still
 *   replay every part of it.
 * - Only a link that says it joins parts is sent them (`joinsParts` in its hello). An older one drops an
 *   unknown message kind, so it gets a named error instead (`HostReplyTooLargeError`).
 *
 * Pure module: it imports nothing of electron, so the helper's bundle can carry it.
 */

/** Raw bytes in one part, under the frame's 1 MiB raw cap with room to spare. */
export const MESSAGE_PART_BYTES = 512 * 1024;
/** The largest message sent in parts. Below the endpoint's 24 MiB retention, so a resume can replay all of it. */
export const MAX_SPLIT_MESSAGE_BYTES = 6 * 1024 * 1024;
/** What a link puts in its hello identity to say it joins parts. */
export const JOINS_PARTS_IDENTITY_KEY = 'joinsParts';

const LENGTH_PREFIX_BYTES = 4;

export interface MessagePart {
  json: { t: 'part'; splitId: number; index: number; last: boolean };
  raw: Buffer;
}

/**
 * The size the packed message would be, to check it against the cap before anything is built. It takes the
 * byte counts the frame codec already measured (`FrameTooLargeError`), so the JSON is not serialized again.
 */
export function packedMessageBytes(jsonByteCount: number, rawByteCount: number): number {
  return LENGTH_PREFIX_BYTES + jsonByteCount + rawByteCount;
}

/** Cut one message into parts of at most `partBytes` raw bytes each. */
export function splitMessage(splitId: number, json: unknown, raw: Uint8Array | undefined, partBytes = MESSAGE_PART_BYTES): MessagePart[] {
  const jsonBytes = Buffer.from(JSON.stringify(json), 'utf8');
  const rawBytes = raw ? Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength) : Buffer.alloc(0);
  const prefix = Buffer.alloc(LENGTH_PREFIX_BYTES);
  prefix.writeUInt32BE(jsonBytes.length, 0);
  const packed = Buffer.concat([prefix, jsonBytes, rawBytes]);
  const parts: MessagePart[] = [];
  for (let start = 0, index = 0; start < packed.length; start += partBytes, index += 1) {
    const end = Math.min(start + partBytes, packed.length);
    parts.push({ json: { t: 'part', splitId, index, last: end === packed.length }, raw: packed.subarray(start, end) });
  }
  return parts;
}

/** A part that breaks the protocol: out of order, or a message past the cap. */
export class MessagePartError extends Error {
  /** `message` is fixed text and numbers only: a joined body can hold a terminal's output. */
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'MessagePartError';
  }
}

/** Joins the parts of one message at a time, in the order the stream delivers them. */
export class MessagePartJoiner {
  private splitId: number | null = null;
  private nextIndex = 0;
  private pieces: Buffer[] = [];
  private byteCount = 0;
  /** A gap lost the start of a message: its remaining parts are dropped until the next message begins. */
  private discarding = false;

  constructor(private readonly maxBytes = MAX_SPLIT_MESSAGE_BYTES) {}

  /** Add a part. Returns the joined message once its last part is in, or null while more are to come. */
  push(header: { splitId: number; index: number; last: boolean }, raw: Buffer): { json: unknown; raw: Buffer } | null {
    if (header.index === 0) {
      this.reset();
      this.splitId = header.splitId;
    } else if (this.discarding) {
      return null;
    } else if (header.splitId !== this.splitId || header.index !== this.nextIndex) {
      // The rest of this message is dropped quietly, so one fault is one report, not one per part.
      this.abandon();
      throw new MessagePartError(`part ${header.index} of message ${header.splitId} arrived out of order`);
    }
    this.byteCount += raw.length;
    if (this.byteCount > this.maxBytes) {
      this.abandon();
      throw new MessagePartError(`a message in parts passed the ${this.maxBytes} byte limit`);
    }
    this.pieces.push(raw);
    this.nextIndex = header.index + 1;
    if (!header.last) return null;
    const packed = Buffer.concat(this.pieces, this.byteCount);
    this.reset();
    if (packed.length < LENGTH_PREFIX_BYTES) throw new MessagePartError('a message in parts is shorter than its length prefix');
    const jsonLength = packed.readUInt32BE(0);
    const jsonEnd = LENGTH_PREFIX_BYTES + jsonLength;
    if (jsonEnd > packed.length) throw new MessagePartError('a message in parts names more JSON than it holds');
    let json: unknown;
    try {
      json = JSON.parse(packed.subarray(LENGTH_PREFIX_BYTES, jsonEnd).toString('utf8'));
    } catch (error) {
      // The parser's text quotes the input, so it rides as the cause, never in the message.
      throw new MessagePartError('a message in parts does not parse', { cause: error });
    }
    // A view, not a copy: `packed` is this message's own buffer, which nothing else holds.
    return { json, raw: packed.subarray(jsonEnd) };
  }

  /**
   * The stream skipped bytes (a gap), or a part broke the protocol, so a message being joined, or one whose
   * first parts fell in the gap, can never be whole. Its parts are dropped until the next message's first
   * part, without a fault.
   */
  abandon(): void {
    this.reset();
    this.discarding = true;
  }

  private reset(): void {
    this.splitId = null;
    this.nextIndex = 0;
    this.pieces = [];
    this.byteCount = 0;
    this.discarding = false;
  }
}
