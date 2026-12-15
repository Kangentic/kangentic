/**
 * `upload-attachment` (protocol 0.32.0): a phone's file arrives in pieces into a folder this desktop chooses,
 * bound to the device and project that began it. Runs the real handler over the real UploadStore on a temporary
 * project folder; only the session manager and the paste are faked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_FRAME_LENGTH,
  UPLOAD_ATTACHMENT_MAX_BYTES,
  UPLOAD_PIECE_MAX_BYTES,
  base64UrlEncode,
  encodeMessage,
  type CapabilityRequestMessage,
  type CapabilityResponseMessage,
} from '@kangentic/protocol';
import { handleUploadAttachment } from '../../../src/main/mobile-bridge/handlers/upload-attachment';
import {
  MAX_UPLOADS_PER_DEVICE,
  PASTED_MARKER,
  PASTED_UPLOAD_RETENTION_MS,
  UNUSED_UPLOAD_RETENTION_MS,
  UploadStore,
  storedUploadName,
} from '../../../src/main/mobile-bridge/uploads/upload-store';
import { resolveFinishedUploads } from '../../../src/main/mobile-bridge/uploads/resolve-uploads';
import type { IpcContext } from '../../../src/main/ipc/ipc-context';

const phone = { deviceId: 'device-1' };
const otherPhone = { deviceId: 'device-2' };

let projectPath: string;
let store: UploadStore;
let requestCounter = 0;

function request(payload: Record<string, unknown>): CapabilityRequestMessage {
  requestCounter += 1;
  return { type: 'capability-request', requestId: `req-${requestCounter}`, verb: 'upload-attachment', payload };
}

function context(overrides: { writable?: boolean; starting?: boolean; sessionProjectId?: string; pasteContent?: ReturnType<typeof vi.fn>; bracketedPaste?: boolean | null; permissionPrompt?: boolean; shellPane?: boolean } = {}): IpcContext {
  const shellFor = overrides.shellPane ? { shellFor: { kind: 'task', taskId: 'task-1' } } : {};
  return {
    projectRepo: { getById: vi.fn((id: string) => (id === 'proj-1' || id === 'proj-2' ? { id, path: projectPath } : undefined)) },
    sessionManager: {
      getSession: vi.fn((id: string) => (id === 'sess-1' ? { id, status: 'running', taskId: 'task-1', projectId: overrides.sessionProjectId ?? 'proj-1', ...shellFor } : undefined)),
      isWritable: vi.fn(() => overrides.writable ?? true),
      agentStartPending: vi.fn(() => overrides.starting ?? false),
      getSessionPathContext: vi.fn(() => ({ shell: 'bash', commandCwd: projectPath, cliTarget: null, projectId: 'proj-1' })),
      getSessionAgentName: vi.fn(() => undefined),
      bracketedPasteMode: vi.fn(() => (overrides.bracketedPaste === undefined ? true : overrides.bracketedPaste)),
      permissionPromptOpen: vi.fn(() => overrides.permissionPrompt ?? false),
    },
    terminalSubmit: { pasteContent: overrides.pasteContent ?? vi.fn(() => Promise.resolve()) },
  } as unknown as IpcContext;
}

function payloadOf<Payload>(response: CapabilityResponseMessage): Payload {
  expect(response.ok).toBe(true);
  return response.payload as unknown as Payload;
}

async function begin(sizeBytes: number, filename = 'photo.jpg', session = phone, projectId = 'proj-1'): Promise<string> {
  const response = await handleUploadAttachment(request({ action: 'begin', projectId, filename, mediaType: 'image/heic', sizeBytes }), session, context(), store);
  return payloadOf<{ uploadId: string }>(response).uploadId;
}

async function piece(uploadId: string, offset: number, bytes: number[], session = phone): Promise<CapabilityResponseMessage> {
  return handleUploadAttachment(request({ action: 'piece', uploadId, offset, data: base64UrlEncode(new Uint8Array(bytes)) }), session, context(), store);
}

beforeEach(() => {
  projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-upload-attachment-'));
  store = new UploadStore();
});

afterEach(() => {
  vi.useRealTimers();
  store.clear();
  fs.rmSync(projectPath, { recursive: true, force: true });
});

describe('upload-attachment: begin', () => {
  it('makes a folder under the project\'s .kangentic/uploads and answers the piece size', async () => {
    const response = await handleUploadAttachment(request({ action: 'begin', projectId: 'proj-1', filename: 'photo.jpg', mediaType: 'image/jpeg', sizeBytes: 4 }), phone, context(), store);
    const answer = payloadOf<{ uploadId: string; pieceBytes: number }>(response);
    expect(answer.pieceBytes).toBe(UPLOAD_PIECE_MAX_BYTES);
    expect(answer.uploadId).toMatch(/^[A-Za-z0-9_-]{22}$/);
    const upload = store.resolve(answer.uploadId, 'device-1');
    expect(upload?.localPath.startsWith(path.join(projectPath, '.kangentic', 'uploads'))).toBe(true);
    expect(fs.existsSync(upload!.localPath)).toBe(true);
  });

  it('refuses an unknown project and a size over the cap, with their codes', async () => {
    expect(await handleUploadAttachment(request({ action: 'begin', projectId: 'ghost', filename: 'a', mediaType: '', sizeBytes: 1 }), phone, context(), store))
      .toMatchObject({ ok: false, code: 'unknown-project' });
    expect(await handleUploadAttachment(request({ action: 'begin', projectId: 'proj-1', filename: 'a', mediaType: '', sizeBytes: UPLOAD_ATTACHMENT_MAX_BYTES + 1 }), phone, context(), store))
      .toMatchObject({ ok: false, code: 'attachment-too-large' });
  });

  it('caps what one device holds, and another device is not counted against it', async () => {
    for (let index = 0; index < MAX_UPLOADS_PER_DEVICE; index += 1) await begin(1);
    expect(await handleUploadAttachment(request({ action: 'begin', projectId: 'proj-1', filename: 'a', mediaType: '', sizeBytes: 1 }), phone, context(), store))
      .toMatchObject({ ok: false, code: 'upload-limit' });
    expect((await handleUploadAttachment(request({ action: 'begin', projectId: 'proj-1', filename: 'a', mediaType: '', sizeBytes: 1 }), otherPhone, context(), store)).ok).toBe(true);
  });

  it('takes the stored type from the name, never the phone\'s claim', async () => {
    const uploadId = await begin(1, 'notes.md');
    expect(store.resolve(uploadId, 'device-1')?.mediaType).toBe('text/markdown');
  });

  it('makes any name safe: no folder, no dot-only name, no Windows device name', () => {
    expect(storedUploadName('..\\..\\evil.txt')).toBe('evil.txt');
    expect(storedUploadName('../..')).toBe('upload');
    expect(storedUploadName('CON.txt')).toBe('_CON.txt');
    // Windows reads the name before the FIRST dot, so a second extension does not hide the device.
    expect(storedUploadName('nul.tar.gz')).toBe('_nul.tar.gz');
    expect(storedUploadName('COM1.backup.zip')).toBe('_COM1.backup.zip');
    expect(storedUploadName('console.log')).toBe('console.log');
    expect(storedUploadName('photo (1).jpg')).toBe('photo__1_.jpg');
    expect(storedUploadName(`${'a'.repeat(300)}.png`)).toMatch(/^a+\.png$/);
    // Short enough for Windows' 260-character path limit under a long project folder.
    expect(storedUploadName(`${'a'.repeat(300)}.png`).length).toBe(64);
  });
});

describe('upload-attachment: pieces, status, finish', () => {
  it('appends pieces in order and finishes once every byte arrived', async () => {
    const uploadId = await begin(5);
    expect(payloadOf<{ receivedBytes: number }>(await piece(uploadId, 0, [1, 2, 3])).receivedBytes).toBe(3);
    expect(await handleUploadAttachment(request({ action: 'finish', uploadId }), phone, context(), store)).toMatchObject({ ok: false, code: 'upload-incomplete' });
    expect(payloadOf<{ receivedBytes: number }>(await piece(uploadId, 3, [4, 5])).receivedBytes).toBe(5);
    const finished = payloadOf<{ uploadId: string; sizeBytes: number; mediaType: string }>(await handleUploadAttachment(request({ action: 'finish', uploadId }), phone, context(), store));
    expect(finished).toEqual({ uploadId, sizeBytes: 5, mediaType: 'image/jpeg' });
    expect(payloadOf(await handleUploadAttachment(request({ action: 'status', uploadId }), phone, context(), store))).toEqual({ receivedBytes: 5, finished: true });
    expect([...fs.readFileSync(store.resolve(uploadId, 'device-1')!.localPath)]).toEqual([1, 2, 3, 4, 5]);
  });

  it('takes the last piece again as a no-op, so a piece whose answer was lost can be retried', async () => {
    const uploadId = await begin(4);
    await piece(uploadId, 0, [1, 2]);
    expect(payloadOf<{ receivedBytes: number }>(await piece(uploadId, 0, [1, 2])).receivedBytes).toBe(2);
    expect([...fs.readFileSync(store.resolve(uploadId, 'device-1')!.localPath)]).toEqual([1, 2]);
  });

  it('refuses a piece out of order, and status says where to resume', async () => {
    const uploadId = await begin(6);
    await piece(uploadId, 0, [1, 2]);
    expect(await piece(uploadId, 4, [5, 6])).toMatchObject({ ok: false, code: 'upload-out-of-order' });
    expect(payloadOf(await handleUploadAttachment(request({ action: 'status', uploadId }), phone, context(), store))).toEqual({ receivedBytes: 2, finished: false });
  });

  it('refuses a piece past the declared size, and one over the piece cap', async () => {
    const uploadId = await begin(2);
    expect(await piece(uploadId, 0, [1, 2, 3])).toMatchObject({ ok: false, code: 'attachment-too-large' });
    const bigId = await begin(UPLOAD_ATTACHMENT_MAX_BYTES);
    expect(await piece(bigId, 0, Array.from({ length: UPLOAD_PIECE_MAX_BYTES + 1 }, () => 7))).toMatchObject({ ok: false, code: 'attachment-too-large' });
  });

  it('refuses malformed base64url without writing a byte', async () => {
    const uploadId = await begin(3);
    for (const data of ['AA==', 'A A', 'A', 'AB+/']) {
      const response = await handleUploadAttachment(request({ action: 'piece', uploadId, offset: 0, data }), phone, context(), store);
      expect(response.ok, data).toBe(false);
    }
    expect(store.resolve(uploadId, 'device-1')?.receivedBytes).toBe(0);
  });

  it('reads another device\'s upload exactly as a missing one, on every action', async () => {
    const uploadId = await begin(1);
    for (const action of ['status', 'finish']) {
      expect(await handleUploadAttachment(request({ action, uploadId }), otherPhone, context(), store)).toMatchObject({ ok: false, code: 'unknown-upload' });
    }
    expect(await piece(uploadId, 0, [1], otherPhone)).toMatchObject({ ok: false, code: 'unknown-upload' });
    expect(payloadOf(await handleUploadAttachment(request({ action: 'discard', uploadId }), otherPhone, context(), store))).toEqual({ discarded: false });
    expect(store.resolve(uploadId, 'device-1')).not.toBeNull();
  });

  it('discards the device\'s own upload and its folder', async () => {
    const uploadId = await begin(1);
    const folder = store.resolve(uploadId, 'device-1')!.folderPath;
    expect(payloadOf(await handleUploadAttachment(request({ action: 'discard', uploadId }), phone, context(), store))).toEqual({ discarded: true });
    expect(fs.existsSync(folder)).toBe(false);
    expect(await handleUploadAttachment(request({ action: 'status', uploadId }), phone, context(), store)).toMatchObject({ ok: false, code: 'unknown-upload' });
  });

  it('fits a full piece in one frame through the real encoder (the measurement behind UPLOAD_PIECE_MAX_BYTES)', () => {
    // Random bytes: an already-compressed photo does not deflate.
    const bytes = new Uint8Array(UPLOAD_PIECE_MAX_BYTES);
    for (let index = 0; index < bytes.length; index += 1) bytes[index] = Math.floor(Math.random() * 256);
    const frame = encodeMessage(request({ action: 'piece', uploadId: 'A'.repeat(22), offset: UPLOAD_ATTACHMENT_MAX_BYTES - UPLOAD_PIECE_MAX_BYTES, data: base64UrlEncode(bytes) }));
    expect(frame.length).toBeLessThanOrEqual(MAX_FRAME_LENGTH);
    expect(frame.length).toBeLessThan(MAX_FRAME_LENGTH / 2);
  });
});

describe('upload-attachment: expiry', () => {
  it('removes an unused upload a day after its last piece', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const uploadId = await begin(1);
    const folder = store.resolve(uploadId, 'device-1')!.folderPath;
    await vi.advanceTimersByTimeAsync(UNUSED_UPLOAD_RETENTION_MS - 1000);
    expect(store.resolve(uploadId, 'device-1')).not.toBeNull();
    await vi.advanceTimersByTimeAsync(2000);
    expect(store.resolve(uploadId, 'device-1')).toBeNull();
    await vi.waitFor(() => expect(fs.existsSync(folder)).toBe(false));
  });

  it('keeps a pasted upload for a week after the paste, with a marker the open-time sweep reads', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const uploadId = await begin(1);
    await piece(uploadId, 0, [9]);
    await handleUploadAttachment(request({ action: 'finish', uploadId }), phone, context(), store);
    const response = await handleUploadAttachment(request({ action: 'paste', sessionId: 'sess-1', uploadIds: [uploadId] }), phone, context(), store);
    expect(payloadOf(response)).toEqual({ pasted: true });
    const folder = store.resolve(uploadId, 'device-1')!.folderPath;
    expect(fs.existsSync(path.join(folder, PASTED_MARKER))).toBe(true);
    await vi.advanceTimersByTimeAsync(UNUSED_UPLOAD_RETENTION_MS * 2);
    expect(store.resolve(uploadId, 'device-1')).not.toBeNull();
    await vi.advanceTimersByTimeAsync(PASTED_UPLOAD_RETENTION_MS);
    expect(store.resolve(uploadId, 'device-1')).toBeNull();
  });
});

describe('upload-attachment: paste', () => {
  async function finishedUpload(filename: string, session = phone, projectId = 'proj-1'): Promise<string> {
    const uploadId = await begin(2, filename, session, projectId);
    await piece(uploadId, 0, [1, 2], session);
    await handleUploadAttachment(request({ action: 'finish', uploadId }), session, context(), store);
    return uploadId;
  }

  it('pastes each upload as its own packet, quoted for the shell, with no Enter', async () => {
    const first = await finishedUpload('my file.txt');
    const second = await finishedUpload('b.txt');
    const pasteContent = vi.fn(() => Promise.resolve());
    const response = await handleUploadAttachment(request({ action: 'paste', sessionId: 'sess-1', uploadIds: [first, second] }), phone, context({ pasteContent }), store);

    expect(payloadOf(response)).toEqual({ pasted: true });
    expect(pasteContent).toHaveBeenCalledTimes(1);
    const [sessionId, packets, options] = pasteContent.mock.calls[0] as unknown as [string, string[], { bracketed: boolean }];
    expect(sessionId).toBe('sess-1');
    expect(packets).toHaveLength(2);
    expect(packets[0].endsWith(' ')).toBe(true);
    expect(packets[1].endsWith(' ')).toBe(false);
    expect(options.bracketed).toBe(true);
  });

  it('refuses before any byte reaches the session: a dead session, a foreign upload, an unfinished one', async () => {
    const own = await finishedUpload('a.txt');
    const foreign = await finishedUpload('b.txt', otherPhone);
    const otherProject = await finishedUpload('c.txt', phone, 'proj-2');
    const unfinished = await begin(9);
    const pasteContent = vi.fn(() => Promise.resolve());

    expect(await handleUploadAttachment(request({ action: 'paste', sessionId: 'ghost', uploadIds: [own] }), phone, context({ pasteContent }), store))
      .toMatchObject({ ok: false, code: 'unknown-session' });
    expect((await handleUploadAttachment(request({ action: 'paste', sessionId: 'sess-1', uploadIds: [own] }), phone, context({ writable: false, pasteContent }), store)).ok).toBe(false);
    expect(await handleUploadAttachment(request({ action: 'paste', sessionId: 'sess-1', uploadIds: [own, foreign] }), phone, context({ pasteContent }), store))
      .toMatchObject({ ok: false, code: 'unknown-upload' });
    expect(await handleUploadAttachment(request({ action: 'paste', sessionId: 'sess-1', uploadIds: [otherProject] }), phone, context({ pasteContent }), store))
      .toMatchObject({ ok: false, code: 'unknown-upload' });
    expect(await handleUploadAttachment(request({ action: 'paste', sessionId: 'sess-1', uploadIds: [unfinished] }), phone, context({ pasteContent }), store))
      .toMatchObject({ ok: false, code: 'upload-incomplete' });
    expect(pasteContent).not.toHaveBeenCalled();
  });

  it('refuses a shell pane exactly as a missing session, since a phone never sees one (#1302)', async () => {
    const own = await finishedUpload('a.txt');
    const pasteContent = vi.fn(() => Promise.resolve());
    const response = await handleUploadAttachment(request({ action: 'paste', sessionId: 'sess-1', uploadIds: [own] }), phone, context({ pasteContent, shellPane: true }), store);
    expect(response).toMatchObject({ ok: false, code: 'unknown-session' });
    expect(pasteContent).not.toHaveBeenCalled();
    expect(store.resolve(own, 'device-1')?.pastedAt).toBeNull();
  });

  it('pastes nothing while the agent has turned bracketed paste off (a prompt or dialog has focus)', async () => {
    const own = await finishedUpload('a.txt');
    const pasteContent = vi.fn(() => Promise.resolve());
    const response = await handleUploadAttachment(request({ action: 'paste', sessionId: 'sess-1', uploadIds: [own] }), phone, context({ pasteContent, bracketedPaste: false }), store);
    expect(response.ok).toBe(false);
    expect(response.error).toMatch(/prompt or dialog open/);
    expect(pasteContent).not.toHaveBeenCalled();
    expect(store.resolve(own, 'device-1')?.pastedAt).toBeNull();
    // Nothing was pasted, so nothing is kept for an agent: no marker on disk either.
    expect(fs.existsSync(path.join(store.resolve(own, 'device-1')!.folderPath, PASTED_MARKER))).toBe(false);
  });

  it('pastes nothing while a permission prompt is open, though bracketed paste still reads on', async () => {
    // Claude Code 2.1.333 kept bracketed paste on with an approval open, and the approval swallowed the paste.
    const own = await finishedUpload('a.txt');
    const pasteContent = vi.fn(() => Promise.resolve());
    const response = await handleUploadAttachment(request({ action: 'paste', sessionId: 'sess-1', uploadIds: [own] }), phone, context({ pasteContent, bracketedPaste: true, permissionPrompt: true }), store);
    expect(response.ok).toBe(false);
    expect(response.code).toBeUndefined();
    expect(response.error).toMatch(/prompt or dialog open/);
    expect(pasteContent).not.toHaveBeenCalled();
    const upload = store.resolve(own, 'device-1')!;
    expect(upload.pastedAt).toBeNull();
    expect(fs.existsSync(path.join(upload.folderPath, PASTED_MARKER))).toBe(false);
  });

  it('pastes nothing while the agent is still starting, and the same upload pastes once it has started', async () => {
    // The shell takes input before the agent does, and a paste then is lost.
    const own = await finishedUpload('a.txt');
    const pasteContent = vi.fn(() => Promise.resolve());
    const response = await handleUploadAttachment(request({ action: 'paste', sessionId: 'sess-1', uploadIds: [own] }), phone, context({ pasteContent, starting: true }), store);
    expect(response).toMatchObject({ ok: false, code: 'session-starting' });
    expect(pasteContent).not.toHaveBeenCalled();
    const upload = store.resolve(own, 'device-1')!;
    expect(upload.pastedAt).toBeNull();
    expect(fs.existsSync(path.join(upload.folderPath, PASTED_MARKER))).toBe(false);

    const retried = await handleUploadAttachment(request({ action: 'paste', sessionId: 'sess-1', uploadIds: [own] }), phone, context({ pasteContent, starting: false }), store);
    expect(payloadOf(retried)).toEqual({ pasted: true });
    expect(pasteContent).toHaveBeenCalledTimes(1);
  });

  it('refuses with upload-not-on-host when the host copy is not ready, pasting and keeping nothing', async () => {
    const own = await finishedUpload('a.txt');
    vi.spyOn(store, 'agentPathFor').mockResolvedValue({ kind: 'not-on-host', reason: 'the copy to the host did not finish in time' });
    const pasteContent = vi.fn(() => Promise.resolve());
    const response = await handleUploadAttachment(request({ action: 'paste', sessionId: 'sess-1', uploadIds: [own] }), phone, context({ pasteContent }), store);
    expect(response).toMatchObject({ ok: false, code: 'upload-not-on-host' });
    expect(pasteContent).not.toHaveBeenCalled();
    const upload = store.resolve(own, 'device-1')!;
    expect(upload.pastedAt).toBeNull();
    expect(fs.existsSync(path.join(upload.folderPath, PASTED_MARKER))).toBe(false);
  });

  it('keeps an upload as pasted when the paste itself fails partway, since the prompt may have received it', async () => {
    const own = await finishedUpload('a.txt');
    const pasteContent = vi.fn(() => Promise.reject(new Error('the write failed')));
    await expect(handleUploadAttachment(request({ action: 'paste', sessionId: 'sess-1', uploadIds: [own] }), phone, context({ pasteContent }), store))
      .rejects.toThrow('the write failed');
    const upload = store.resolve(own, 'device-1')!;
    expect(upload.pastedAt).not.toBeNull();
    expect(fs.existsSync(path.join(upload.folderPath, PASTED_MARKER))).toBe(true);
  });

  it('refuses a paste into a session with no project id as unknown-upload, even for the device\'s own finished upload', async () => {
    const own = await finishedUpload('a.txt');
    const pasteContent = vi.fn(() => Promise.resolve());
    const response = await handleUploadAttachment(request({ action: 'paste', sessionId: 'sess-1', uploadIds: [own] }), phone, context({ pasteContent, sessionProjectId: '' }), store);
    expect(response).toMatchObject({ ok: false, code: 'unknown-upload' });
    expect(pasteContent).not.toHaveBeenCalled();
  });
});

describe('upload-attachment: a piece after finish', () => {
  it('refuses a different piece as out of order and leaves the file as it was', async () => {
    const uploadId = await begin(2);
    await piece(uploadId, 0, [1, 2]);
    await handleUploadAttachment(request({ action: 'finish', uploadId }), phone, context(), store);
    const upload = store.resolve(uploadId, 'device-1')!;
    expect(await piece(uploadId, 0, [9])).toMatchObject({ ok: false, code: 'upload-out-of-order' });
    expect([...fs.readFileSync(upload.localPath)]).toEqual([1, 2]);
    expect(fs.statSync(upload.localPath).size).toBe(upload.receivedBytes);
  });
});

describe('resolveFinishedUploads', () => {
  it('refuses unknown-upload for an empty or missing project id, even for this device\'s own finished upload', async () => {
    const uploadId = await begin(1);
    await piece(uploadId, 0, [1]);
    await handleUploadAttachment(request({ action: 'finish', uploadId }), phone, context(), store);
    expect(resolveFinishedUploads(store, [uploadId], 'device-1', 'proj-1').kind).toBe('resolved');
    expect(resolveFinishedUploads(store, [uploadId], 'device-1', '')).toMatchObject({ kind: 'refused', code: 'unknown-upload' });
    expect(resolveFinishedUploads(store, [uploadId], 'device-1', undefined as unknown as string)).toMatchObject({ kind: 'refused', code: 'unknown-upload' });
  });
});
