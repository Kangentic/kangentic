/**
 * Copying a transcript from an SSH host over a link slower than the copy (Sentry DESKTOP-7F). The copy used to
 * fill the host's send queue until the connection was dropped, and every answer waiting in that queue was lost
 * with it, so an agent failed to start on a host that showed as connected.
 *
 * The real helper, link and file tail, over a stream that lets a set number of bytes a second out of the host.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Duplex } from 'node:stream';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { RemoteLink } from '../../src/main/remote/link/remote-link';
import { makeHelperRig } from './helpers/remote-link-rig';

/** What leaves the host: half of what the copy can read, so an unpaced copy falls behind at once. */
const BYTES_PER_SECOND = 700_000;
/** Above what a paced copy keeps in flight (about 450 KB), and filled by an unpaced one within a second. */
const QUEUE_CAP_BYTES = 600_000;
/** Well past a slow machine's pauses. An unpaced copy fails by the connection it drops, whatever this is. */
const REQUEST_WAIT_MS = 10_000;

const teardown: Array<() => void> = [];
let home: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-backfill-'));
});

afterEach(() => {
  for (const undo of teardown.splice(0)) undo();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

/**
 * The host's end and the link's end of a connection. A write by the host completes only once its bytes have
 * left at the set rate, so `writableLength` is the host's real queue. The other direction is free.
 */
function cappedPair(bytesPerSecond: number): { hostSide: Duplex; linkSide: Duplex } {
  let freeAt = 0;
  const hostSide: Duplex = new Duplex({
    read: () => undefined,
    write: (chunk: Buffer, _encoding, callback) => {
      // Absolute times, so a late timer sends what is due instead of lowering the rate.
      const startAt = Math.max(Date.now(), freeAt);
      freeAt = startAt + (chunk.length / bytesPerSecond) * 1000;
      let sent = 0;
      const step = (): void => {
        if (hostSide.destroyed) {
          callback();
          return;
        }
        const due = Math.min(chunk.length, Math.floor(((Date.now() - startAt) / 1000) * bytesPerSecond));
        if (due > sent) {
          if (!linkSide.destroyed) linkSide.push(Buffer.from(chunk.subarray(sent, due)));
          sent = due;
        }
        if (sent >= chunk.length) callback();
        else setTimeout(step, 1);
      };
      step();
    },
    destroy: (_error, callback) => {
      setImmediate(() => linkSide.destroy());
      callback(null);
    },
  });
  const linkSide: Duplex = new Duplex({
    read: () => undefined,
    write: (chunk: Buffer, _encoding, callback) => {
      setImmediate(() => {
        if (!hostSide.destroyed) hostSide.push(chunk);
        callback();
      });
    },
    destroy: (_error, callback) => {
      setImmediate(() => hostSide.destroy());
      callback(null);
    },
  });
  return { hostSide, linkSide };
}

describe('a transcript longer than a slow link can carry at once', () => {
  it('is copied whole while every request is answered in its wait, on one connection', async () => {
    const transcript = path.join(home, 'transcript.jsonl');
    fs.writeFileSync(transcript, Buffer.alloc(1_200_000, 'a line of a conversation\n'));
    const { helper } = makeHelperRig(0, { homeDirectory: home, endpoint: { maxWritableBytes: QUEUE_CAP_BYTES, retainLimitBytes: QUEUE_CAP_BYTES } });
    let connections = 0;
    const link = new RemoteLink({
      identity: { installId: 'install-a', bootId: 'boot-1', label: 'a test computer' },
      connect: async () => {
        connections += 1;
        const { hostSide, linkSide } = cappedPair(BYTES_PER_SECOND);
        helper.accept(hostSide);
        return linkSide;
      },
      reconnect: { initialDelayMs: 50, maxDelayMs: 50 },
      requestTimeoutMs: REQUEST_WAIT_MS,
    });
    teardown.push(() => link.stop(), () => helper.dispose());

    const size = fs.statSync(transcript).size;
    const copy = Buffer.alloc(size);
    let copied = 0;
    const holes: number[] = [];
    link.setEventListener((event) => {
      if (event.type !== 'fileChunk') return;
      if (event.offset > copied) holes.push(event.offset);
      copied = event.offset + Buffer.from(event.data, 'base64').copy(copy, event.offset);
    });
    link.start();
    await link.requestHelper('watchFiles', { sessionId: 's1', files: [{ key: '0', path: transcript }] });

    const failures: string[] = [];
    const answers: Array<Promise<unknown>> = [];
    const giveUpAt = Date.now() + 10_000;
    while (copied < size && Date.now() < giveUpAt) {
      answers.push(link.requestHelper('hostInfo', {}).catch((error: Error) => failures.push(error.message)));
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    await Promise.all(answers);

    expect(failures).toEqual([]);
    expect(connections).toBe(1);
    expect(holes).toEqual([]);
    expect(copied).toBe(size);
    expect(copy.equals(fs.readFileSync(transcript))).toBe(true);
    // Enough of them for some to have waited behind the copy.
    expect(answers.length).toBeGreaterThan(5);
  }, 30_000);
});
