/**
 * `convertFile` for main's callers: a reader that failed on its own bug is
 * reported here, so the pure converter imports no Sentry. The file still comes
 * back as its card, so the person's drop or the agent's save goes through.
 */

import { createChokepointReporter } from '../../analytics/handled-report';
import { convertFile, type ConvertedFile } from './file-originals';

const fileConversionReporter = createChokepointReporter('artifact_file_conversion');

export function convertFileReporting(fileName: string, bytes: Buffer): Omit<ConvertedFile, 'defect'> {
  const { defect, ...converted } = convertFile(fileName, bytes);
  if (defect) fileConversionReporter.report(defect.error, { tags: { office_kind: defect.format } });
  return converted;
}
