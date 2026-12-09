/** What main hands the picture thread, and what it answers. One picture per thread. */

import type { PictureFormat } from './picture-formats';

/** The thread's `workerData`. */
export interface PictureThreadRequest {
  format: PictureFormat;
  bytes: Uint8Array;
}

export type PictureThreadReply =
  | { type: 'picture'; png: Uint8Array; width: number; height: number }
  /** The file is not a picture the decoder can read: the card, nothing to report. */
  | { type: 'unreadable' }
  /** The decode failed on a bug. Only the error's class name crosses, and main reports it. */
  | { type: 'failed'; errorName: string };
