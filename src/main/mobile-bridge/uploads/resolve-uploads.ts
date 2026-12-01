import { UNKNOWN_UPLOAD_ERROR_CODE, UPLOAD_INCOMPLETE_ERROR_CODE, type CapabilityErrorCode } from '@kangentic/protocol';
import type { StagedUpload, UploadStore } from './upload-store';

export type ResolvedUploads =
  | { kind: 'resolved'; uploads: StagedUpload[] }
  | { kind: 'refused'; code: CapabilityErrorCode; error: string };

/**
 * The finished uploads `uploadIds` name, every one this device's and in `projectId`, in order and each once. The
 * first id that is not refuses the whole request, before anything is pasted or stored: `unknown-upload` for one
 * that is gone or another device's or project's (which read the same), `upload-incomplete` for one still arriving.
 */
export function resolveFinishedUploads(
  store: Pick<UploadStore, 'resolve'>,
  uploadIds: readonly string[],
  deviceId: string,
  projectId: string,
): ResolvedUploads {
  // `resolve` skips the project check when it is given none, so a row with no project id must not reach it.
  if (!projectId) return { kind: 'refused', code: UNKNOWN_UPLOAD_ERROR_CODE, error: 'No such upload' };
  const uploads: StagedUpload[] = [];
  for (const uploadId of new Set(uploadIds)) {
    const upload = store.resolve(uploadId, deviceId, projectId);
    if (!upload) return { kind: 'refused', code: UNKNOWN_UPLOAD_ERROR_CODE, error: 'No such upload' };
    if (!upload.finished) return { kind: 'refused', code: UPLOAD_INCOMPLETE_ERROR_CODE, error: 'The upload has not finished' };
    uploads.push(upload);
  }
  return { kind: 'resolved', uploads };
}
