/**
 * A captured picture as a PNG, encoded off main's thread (#1527). `NativeImage.toPNG()` runs on
 * the thread that calls it: a 2954x2089 board took it 128 ms, and the sized copy an agent's answer
 * shows another 113 ms, each with main answering nothing. Reading the pixels takes 3 ms, and the
 * picture thread encodes them while main goes on.
 *
 * The pixels are the same and the bytes are not: the thread writes RGB for a picture with no
 * alpha, where Chromium writes RGBA. When the thread cannot be used, Chromium's encoder still is,
 * so a picture is never lost to it.
 */

import { nativeImage, type NativeImage } from 'electron';
import { createChokepointReporter, ranForBucket } from '../../analytics/handled-report';
import { encodeBitmapInThread, pictureThreadTags, type BitmapEncoder } from './picture/picture-thread-client';
import type { BitmapOrder } from './picture/picture-thread-protocol';

const picturePngReporter = createChokepointReporter('artifact_picture_png');

/** One pixel of pure red, to see which way Chromium's bitmaps hold red and blue here. */
const RED_PIXEL_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP5z8AAAAMRAQTFzuHFAAAAAElFTkSuQmCC';

/** Which picture is encoded, for the report when the thread fails. */
export type PicturePurpose = 'agent' | 'agent_sized' | 'motion_step' | 'motion_strip' | 'copy' | 'link_original';

let knownOrder: BitmapOrder | null | undefined;

/** The byte order of this platform's bitmaps, read from one known pixel. Null when it reads as neither. */
function bitmapOrder(): BitmapOrder | null {
  if (knownOrder !== undefined) return knownOrder;
  const pixel = nativeImage.createFromBuffer(Buffer.from(RED_PIXEL_PNG, 'base64')).toBitmap();
  const red = pixel.length === 4 && pixel[3] === 255 && pixel[1] === 0;
  knownOrder = red && pixel[0] === 255 && pixel[2] === 0 ? 'rgba' : red && pixel[2] === 255 && pixel[0] === 0 ? 'bgra' : null;
  return knownOrder;
}

/** `image` as a PNG. Never rejects for the thread's sake: Chromium's encoder is the way back. */
export async function imagePng(image: NativeImage, purpose: PicturePurpose, encode: BitmapEncoder = encodeBitmapInThread): Promise<Buffer> {
  const { width, height } = image.getSize();
  const order = bitmapOrder();
  const bitmap = order ? image.toBitmap() : null;
  // An image whose pixels are at another scale than its size is left to Chromium, which knows which it means.
  if (!order || !bitmap || bitmap.length === 0 || bitmap.length !== width * height * 4) return image.toPNG();
  const startedAt = Date.now();
  try {
    return await encode(bitmap, { width, height, order });
  } catch (error) {
    picturePngReporter.report(error, {
      tags: { stage: 'encode', ...pictureThreadTags(error) },
      // `ran_for` counts the wait for the pictures ahead of this one too.
      detailTags: { caller: purpose, ran_for: ranForBucket(Date.now() - startedAt) },
      // report-warning: the picture is still made, by Chromium's encoder on main, so nobody sees this fail
      level: 'warning',
    });
    return image.toPNG();
  }
}

/** For tests: read the byte order again. */
export function resetBitmapOrder(): void {
  knownOrder = undefined;
}
