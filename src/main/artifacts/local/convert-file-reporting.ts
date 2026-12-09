/**
 * `convertFileWithPictures` and `convertFileAt` for main's callers: a TIFF or
 * HEIC is decoded on the picture thread, and a reader or decoder that failed on
 * its own bug is reported here, so the pure converter imports no Sentry and no
 * thread. The file still comes back as its card, so the person's drop or the
 * agent's save goes through.
 */

import { createChokepointReporter } from '../../analytics/handled-report';
import { convertFileAt, convertFileWithPictures, type ConvertedFile, type FileAtPath } from './file-originals';
import type { PictureDecoder } from './picture/picture-formats';
import { PictureThreadError, decodePictureInThread } from './picture/picture-thread-client';

const fileConversionReporter = createChokepointReporter('artifact_file_conversion');

function reported({ defect, ...converted }: ConvertedFile): Omit<ConvertedFile, 'defect'> {
  if (defect) {
    const tags: Record<string, string> = { file_kind: defect.format };
    if (defect.error instanceof PictureThreadError) {
      tags.thread_outcome = defect.error.outcome;
      if (defect.error.threadErrorName) tags.thread_error = defect.error.threadErrorName;
    }
    fileConversionReporter.report(defect.error, { tags });
  }
  return converted;
}

export async function convertFileReporting(fileName: string, bytes: Buffer, decodePicture: PictureDecoder = decodePictureInThread): Promise<Omit<ConvertedFile, 'defect'>> {
  return reported(await convertFileWithPictures(fileName, bytes, decodePicture));
}

export async function convertFileAtReporting(file: FileAtPath, decodePicture: PictureDecoder = decodePictureInThread): Promise<Omit<ConvertedFile, 'defect'>> {
  return reported(await convertFileAt(file, decodePicture));
}
