/** What main hands the picture thread, and what it answers. One picture per thread. */

/** The byte order of a bitmap's pixels: Chromium's own differs by platform. */
export type BitmapOrder = 'rgba' | 'bgra';

/** Pixels main already holds, to encode as a PNG (#1527). Four bytes a pixel, alpha premultiplied. */
export interface BitmapShape {
  width: number;
  height: number;
  order: BitmapOrder;
}

/** The thread's `workerData`. */
export interface PictureThreadRequest {
  /** A picture file to decode, or the pixels to encode when `bitmap` says their shape. */
  bytes: Uint8Array;
  bitmap?: BitmapShape;
}

export type PictureThreadReply =
  | { type: 'picture'; png: Uint8Array; width: number; height: number }
  /** The file is not a picture the decoder can read: the card, nothing to report. */
  | { type: 'unreadable' }
  /** The decode or the encode failed on a bug. Only the error's class name crosses, and main reports it. */
  | { type: 'failed'; errorName: string };
