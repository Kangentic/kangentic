/**
 * An HEIC or HEIF, a picture no browser draws (#1370 [43]). It is kept as the
 * Original and shown through a PNG made from it when it is added. The decode
 * runs on a worker thread (`picture-thread-client.ts`); this module holds only
 * the names, limits and types, so main loads no decoder.
 *
 * A TIFF is left as a file card on purpose. UTIF read 112 of 178 public test
 * files, and one looping file crashed the whole process from its worker thread.
 */

import { MAX_ARTIFACT_FILE_BYTES } from '../../../../shared/artifacts/local-artifacts';

/** Whether a lowercase extension (with its dot) is a picture shown through a PNG. */
export function isHeic(extension: string): boolean {
  return extension === '.heic' || extension === '.heif';
}

/** The most of a picture file read to draw it. A larger one is kept beside its card. */
export const MAX_PICTURE_FILE_BYTES = 200 * 1024 * 1024;
/** Pixels decoded at most: 64 MP holds a 48 MP phone photo. Past it, the card. */
export const MAX_PICTURE_PIXELS = 64_000_000;
/** The longest edge of the PNG shown. A larger picture is scaled down; the Original keeps every pixel. */
export const MAX_PICTURE_EDGE = 4096;
/** The PNG must fit as one file of a version. */
export const MAX_PICTURE_PNG_BYTES = MAX_ARTIFACT_FILE_BYTES;

export interface DecodedPicture {
  png: Buffer;
  width: number;
  height: number;
}

/** Turns a picture's bytes into the PNG shown for it. Rejects with `PictureFileError` for a file it cannot read. */
export type PictureDecoder = (bytes: Buffer) => Promise<DecodedPicture>;

/**
 * The file is not a picture the decoder can read: damaged, a kind of HEIC it
 * does not support, or past the pixel limit. An expected outcome, shown as the
 * file's card and never reported.
 */
export class PictureFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PictureFileError';
  }
}
