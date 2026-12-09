/**
 * `convertFile` and `convertFileAt` for main's callers: a reader that failed on
 * its own bug is reported here, so the pure converter imports no Sentry. The
 * file still comes back as its card, so the person's drop or the agent's save
 * goes through.
 */

import { createChokepointReporter } from '../../analytics/handled-report';
import { convertFile, convertFileAt, type ConvertedFile, type FileAtPath } from './file-originals';

const fileConversionReporter = createChokepointReporter('artifact_file_conversion');

function reported({ defect, ...converted }: ConvertedFile): Omit<ConvertedFile, 'defect'> {
  if (defect) fileConversionReporter.report(defect.error, { tags: { office_kind: defect.format } });
  return converted;
}

export function convertFileReporting(fileName: string, bytes: Buffer): Omit<ConvertedFile, 'defect'> {
  return reported(convertFile(fileName, bytes));
}

export async function convertFileAtReporting(file: FileAtPath): Promise<Omit<ConvertedFile, 'defect'>> {
  return reported(await convertFileAt(file));
}
