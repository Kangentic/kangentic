import {
  ATTACHMENT_TOO_LARGE_ERROR_CODE,
  UNKNOWN_PROJECT_ERROR_CODE,
  UNKNOWN_UPLOAD_ERROR_CODE,
  UPLOAD_ATTACHMENT_MAX_BYTES,
  UPLOAD_INCOMPLETE_ERROR_CODE,
  UPLOAD_LIMIT_ERROR_CODE,
  UPLOAD_OUT_OF_ORDER_ERROR_CODE,
  UPLOAD_PIECE_MAX_BYTES,
  base64UrlDecode,
  parseCapabilityRequestPayload,
  type CapabilityRequestMessage,
  type CapabilityResponseMessage,
  type UploadAttachmentResponsePayload,
} from '@kangentic/protocol';
import type { IpcContext } from '../../ipc/ipc-context';
import { isShellPaneSession } from '../../../shared/sessions/session-owner';
import type { BridgeSession } from '../session/bridge-session';
import { mobileUploadStore, type UploadStore } from '../uploads/upload-store';
import { pasteUploadsIntoSession } from '../uploads/paste-uploads';
import { resolveFinishedUploads } from '../uploads/resolve-uploads';
import { resolveKnownProject } from './known-project';
import { notAcceptingInputRefusal, pasteOutcomeRefusal, refuseWithCode, sessionStartingRefusal, unknownSessionRefusal } from './session-refusals';
import { toWireJson } from './wire-mappers';

function answer(request: CapabilityRequestMessage, payload: UploadAttachmentResponsePayload): CapabilityResponseMessage {
  return { type: 'capability-response', requestId: request.requestId, ok: true, payload: toWireJson(payload) };
}

function unknownUpload(request: CapabilityRequestMessage): CapabilityResponseMessage {
  return refuseWithCode(request, UNKNOWN_UPLOAD_ERROR_CODE, 'No such upload');
}

/**
 * `upload-attachment`: a phone sends a file in pieces into a folder this desktop chooses
 * (`.kangentic/uploads/` of the project it names), then pastes it into a live session or names it on a board tool
 * that stores it on a task. Bytes come in, nothing is read back, and every upload is this device's and its
 * project's alone. Refusals carry a code and are returned, never thrown.
 */
export async function handleUploadAttachment(
  request: CapabilityRequestMessage,
  session: Pick<BridgeSession, 'deviceId'>,
  context: IpcContext,
  store: UploadStore = mobileUploadStore,
): Promise<CapabilityResponseMessage> {
  const payload = parseCapabilityRequestPayload('upload-attachment', request.payload);
  const deviceId = session.deviceId;

  switch (payload.action) {
    case 'begin': {
      const project = resolveKnownProject(context, payload.projectId);
      if (!project) return refuseWithCode(request, UNKNOWN_PROJECT_ERROR_CODE, `No such project: ${payload.projectId}`);
      if (payload.sizeBytes > UPLOAD_ATTACHMENT_MAX_BYTES) {
        return refuseWithCode(request, ATTACHMENT_TOO_LARGE_ERROR_CODE, `An upload holds at most ${UPLOAD_ATTACHMENT_MAX_BYTES / 1024 / 1024}MB`);
      }
      const begun = await store.begin({
        deviceId,
        projectId: project.projectId,
        projectPath: project.projectPath,
        filename: payload.filename,
        sizeBytes: payload.sizeBytes,
      });
      if (begun.kind === 'limit') return refuseWithCode(request, UPLOAD_LIMIT_ERROR_CODE, 'This device holds as many uploads as the desktop keeps for one device');
      return answer(request, { uploadId: begun.upload.uploadId, pieceBytes: UPLOAD_PIECE_MAX_BYTES });
    }

    case 'piece': {
      const upload = store.resolve(payload.uploadId, deviceId);
      if (!upload) return unknownUpload(request);
      let bytes: Uint8Array;
      try {
        bytes = base64UrlDecode(payload.data);
      } catch {
        // report-ok: malformed bytes from a phone are a refusal of this request, not a desktop defect.
        return { type: 'capability-response', requestId: request.requestId, ok: false, error: 'upload-attachment piece has malformed "data"' };
      }
      if (bytes.length > UPLOAD_PIECE_MAX_BYTES) {
        return refuseWithCode(request, ATTACHMENT_TOO_LARGE_ERROR_CODE, `A piece holds at most ${UPLOAD_PIECE_MAX_BYTES} bytes`);
      }
      const appended = await store.appendPiece(upload, payload.offset, bytes);
      if (appended.kind === 'too-large') return refuseWithCode(request, ATTACHMENT_TOO_LARGE_ERROR_CODE, 'The piece runs past the declared size');
      if (appended.kind === 'out-of-order' || appended.kind === 'finished') {
        return refuseWithCode(request, UPLOAD_OUT_OF_ORDER_ERROR_CODE, `The desktop holds ${upload.receivedBytes} bytes of this upload`);
      }
      return answer(request, { receivedBytes: appended.receivedBytes });
    }

    case 'status': {
      const upload = store.resolve(payload.uploadId, deviceId);
      if (!upload) return unknownUpload(request);
      return answer(request, { receivedBytes: upload.receivedBytes, finished: upload.finished });
    }

    case 'finish': {
      const upload = store.resolve(payload.uploadId, deviceId);
      if (!upload) return unknownUpload(request);
      if (!store.finish(upload)) {
        return refuseWithCode(request, UPLOAD_INCOMPLETE_ERROR_CODE, `The desktop holds ${upload.receivedBytes} of ${upload.sizeBytes} bytes`);
      }
      return answer(request, { uploadId: upload.uploadId, sizeBytes: upload.sizeBytes, mediaType: upload.mediaType });
    }

    case 'discard':
      return answer(request, { discarded: await store.discard(payload.uploadId, deviceId) });

    case 'paste': {
      const target = context.sessionManager.getSession(payload.sessionId);
      // A phone never sees a shell pane (#1302): its id is no session to a phone.
      if (!target || isShellPaneSession(target)) return unknownSessionRefusal(request, payload.sessionId);
      // A paste with no Enter has nothing to hold for a later agent, so a session with no live terminal refuses it.
      if (!context.sessionManager.isWritable(payload.sessionId)) return notAcceptingInputRefusal(request, target);
      // Its shell takes input before its agent does, so the paths would be lost. The phone keeps the upload to paste again.
      if (context.sessionManager.agentStartPending(payload.sessionId)) return sessionStartingRefusal(request);
      const resolved = resolveFinishedUploads(store, payload.uploadIds, deviceId, target.projectId);
      if (resolved.kind === 'refused') return refuseWithCode(request, resolved.code, resolved.error);
      const pasted = await pasteUploadsIntoSession(context, store, payload.sessionId, resolved.uploads);
      return pasteOutcomeRefusal(request, pasted) ?? answer(request, { pasted: true });
    }
    default: {
      const exhaustiveCheck: never = payload;
      throw new Error(`Unknown upload-attachment action: ${String(exhaustiveCheck)}`);
    }
  }
}
