/**
 * Main's side of the picture thread: one thread per picture, one picture at a
 * time, each thread ended when it answers. A TIFF or HEIC dropped or saved
 * while another decodes waits its turn, so two large pictures never hold their
 * pixels at once.
 */

import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { unpacked } from '../../../utility-process/paths';
import { PictureFileError, type DecodedPicture, type PictureDecoder, type PictureFormat } from './picture-formats';
import type { PictureThreadReply, PictureThreadRequest } from './picture-thread-protocol';

export const PICTURE_THREAD_BUNDLE = 'artifact-picture-thread.js';
/** A 64 MP picture decodes, scales and encodes in a few seconds; past this the thread is ended. */
export const PICTURE_THREAD_TIMEOUT_MS = 120_000;

/** The part of a `worker_threads` Worker the client uses, so a test can stand one in. */
export interface PictureThread {
  once(event: 'message', listener: (message: unknown) => void): unknown;
  once(event: 'error', listener: (error: Error) => void): unknown;
  once(event: 'exit', listener: (exitCode: number) => void): unknown;
  terminate(): Promise<number>;
}

export type PictureThreadFactory = (request: PictureThreadRequest) => PictureThread;

/** The thread did not turn a picture into a PNG: it ran out of time, ended without answering, or failed on a bug. */
export class PictureThreadError extends Error {
  constructor(
    readonly outcome: 'timeout' | 'crash' | 'failed',
    readonly threadErrorName: string | null = null,
    options?: { cause?: unknown },
  ) {
    super(`The picture thread did not answer (${outcome}).`, options);
    this.name = 'PictureThreadError';
  }
}

function isReply(message: unknown): message is PictureThreadReply {
  return typeof message === 'object' && message !== null && typeof (message as { type?: unknown }).type === 'string';
}

export function createPictureDecoder(startThread: PictureThreadFactory, timeoutMs = PICTURE_THREAD_TIMEOUT_MS): PictureDecoder {
  let queue: Promise<unknown> = Promise.resolve();

  const decodeOne = (format: PictureFormat, bytes: Buffer) => new Promise<DecodedPicture>((resolve, reject) => {
    const thread = startThread({ format, bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength) });
    let settled = false;
    const finish = (outcome: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      // report-ok: ending a thread that already answered or failed; a failed end leaves nothing to clean up
      thread.terminate().catch(() => undefined);
      outcome();
    };
    const timer = setTimeout(() => finish(() => reject(new PictureThreadError('timeout'))), timeoutMs);
    thread.once('message', (message) => finish(() => {
      if (!isReply(message)) {
        reject(new PictureThreadError('failed', 'MalformedReply'));
      } else if (message.type === 'picture') {
        resolve({ png: Buffer.from(message.png.buffer, message.png.byteOffset, message.png.byteLength), width: message.width, height: message.height });
      } else if (message.type === 'unreadable') {
        reject(new PictureFileError('The picture could not be read.'));
      } else {
        reject(new PictureThreadError('failed', message.errorName));
      }
    }));
    thread.once('error', (error) => finish(() => reject(new PictureThreadError('crash', null, { cause: error }))));
    thread.once('exit', () => finish(() => reject(new PictureThreadError('crash'))));
  });

  return (format, bytes) => {
    const run = queue.then(() => decodeOne(format, bytes));
    // report-ok: the queue only orders the next picture after this one; the caller gets this one's rejection
    queue = run.catch(() => undefined);
    return run;
  };
}

/** The decoder main uses: the bundled thread, from the unpacked tree in a packaged build. */
export const decodePictureInThread: PictureDecoder = createPictureDecoder(
  (request) => new Worker(unpacked(path.join(__dirname, PICTURE_THREAD_BUNDLE)), { workerData: request }),
);
