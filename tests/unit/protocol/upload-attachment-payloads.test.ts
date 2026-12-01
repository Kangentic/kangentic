/**
 * The `upload-attachment` verb's wire shapes (protocol 0.32.0), and `uploadIds` on `send-user-message`: the parser
 * is the runtime trust boundary, so a phone's malformed upload request is refused before a handler reads it.
 */
import { describe, it, expect } from 'vitest';
import {
  UPLOAD_IDS_PER_REQUEST_MAX,
  UPLOAD_PIECE_MAX_BYTES,
  parseCapabilityRequestPayload,
  parseReadBoardResponsePayload,
  parseUploadAttachmentBeginResponsePayload,
  parseUploadAttachmentFinishResponsePayload,
  parseUploadAttachmentPieceResponsePayload,
  parseUploadAttachmentStatusResponsePayload,
} from '@kangentic/protocol';

describe('upload-attachment request', () => {
  it('parses each action and keeps only its own keys', () => {
    expect(parseCapabilityRequestPayload('upload-attachment', { action: 'begin', projectId: 'p', filename: 'a.jpg', mediaType: 'image/jpeg', sizeBytes: 5, path: 'C:/x' }))
      .toEqual({ action: 'begin', projectId: 'p', filename: 'a.jpg', mediaType: 'image/jpeg', sizeBytes: 5 });
    expect(parseCapabilityRequestPayload('upload-attachment', { action: 'piece', uploadId: 'u', offset: 0, data: 'AQID' }))
      .toEqual({ action: 'piece', uploadId: 'u', offset: 0, data: 'AQID' });
    for (const action of ['status', 'finish', 'discard']) {
      expect(parseCapabilityRequestPayload('upload-attachment', { action, uploadId: 'u', extra: 1 })).toEqual({ action, uploadId: 'u' });
    }
    expect(parseCapabilityRequestPayload('upload-attachment', { action: 'paste', sessionId: 's', uploadIds: ['u1', 'u2'] }))
      .toEqual({ action: 'paste', sessionId: 's', uploadIds: ['u1', 'u2'] });
  });

  it('refuses a missing or bad field on each action', () => {
    const bad: Array<Record<string, unknown>> = [
      { action: 'begin', projectId: 'p', filename: '', mediaType: '', sizeBytes: 1 },
      { action: 'begin', projectId: 'p', filename: 'a', mediaType: '', sizeBytes: -1 },
      { action: 'begin', projectId: 'p', filename: 'a', mediaType: '', sizeBytes: 1.5 },
      { action: 'begin', projectId: 'p', filename: 'a', sizeBytes: 1 },
      { action: 'piece', uploadId: 'u', offset: -1, data: 'AA' },
      { action: 'piece', uploadId: 'u', offset: 0, data: '' },
      { action: 'piece', uploadId: '', offset: 0, data: 'AA' },
      { action: 'status' },
      { action: 'paste', sessionId: 's', uploadIds: [] },
      { action: 'paste', sessionId: 's', uploadIds: [''] },
      { action: 'paste', sessionId: 's', uploadIds: Array.from({ length: UPLOAD_IDS_PER_REQUEST_MAX + 1 }, (_, index) => `u${index}`) },
      { action: 'read', uploadId: 'u' },
      { uploadId: 'u' },
    ];
    for (const payload of bad) {
      expect(() => parseCapabilityRequestPayload('upload-attachment', payload as never), JSON.stringify(payload).slice(0, 80)).toThrow();
    }
  });
});

describe('send-user-message uploadIds', () => {
  it('passes uploadIds through, and an empty text with them', () => {
    expect(parseCapabilityRequestPayload('send-user-message', { sessionId: 's', text: '', uploadIds: ['u'] }))
      .toEqual({ sessionId: 's', text: '', uploadIds: ['u'] });
    expect(parseCapabilityRequestPayload('send-user-message', { sessionId: 's', text: 'hi' })).toEqual({ sessionId: 's', text: 'hi' });
  });

  it('refuses an empty or malformed list', () => {
    expect(() => parseCapabilityRequestPayload('send-user-message', { sessionId: 's', text: 'hi', uploadIds: [] })).toThrow(/uploadIds/);
    expect(() => parseCapabilityRequestPayload('send-user-message', { sessionId: 's', text: 'hi', uploadIds: [1] } as never)).toThrow(/uploadIds/);
  });
});

describe('upload-attachment responses (phone-side guards)', () => {
  it('narrows each answer and caps the piece size the desktop asks for', () => {
    expect(parseUploadAttachmentBeginResponsePayload({ uploadId: 'u', pieceBytes: UPLOAD_PIECE_MAX_BYTES * 4 }))
      .toEqual({ uploadId: 'u', pieceBytes: UPLOAD_PIECE_MAX_BYTES });
    expect(() => parseUploadAttachmentBeginResponsePayload({ uploadId: 'u', pieceBytes: 0 })).toThrow();
    expect(parseUploadAttachmentPieceResponsePayload({ receivedBytes: 3 })).toEqual({ receivedBytes: 3 });
    expect(parseUploadAttachmentStatusResponsePayload({ receivedBytes: 3, finished: false })).toEqual({ receivedBytes: 3, finished: false });
    expect(parseUploadAttachmentFinishResponsePayload({ uploadId: 'u', sizeBytes: 3, mediaType: 'image/png' }))
      .toEqual({ uploadId: 'u', sizeBytes: 3, mediaType: 'image/png' });
  });

  it('reads attachmentsOffered off a snapshot, absent from an older desktop', () => {
    const snapshot = { projectId: 'p', columns: [], tasks: [] };
    expect(parseReadBoardResponsePayload({ ...snapshot, attachmentsOffered: true })).toMatchObject({ attachmentsOffered: true });
    expect(parseReadBoardResponsePayload(snapshot)).not.toHaveProperty('attachmentsOffered');
    expect(() => parseReadBoardResponsePayload({ ...snapshot, attachmentsOffered: 'yes' })).toThrow(/attachmentsOffered/);
  });
});
