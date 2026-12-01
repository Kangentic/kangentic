/**
 * The UploadStore's own rules, on a real temporary folder: the per-device caps (held count, held bytes, and the
 * kept-bytes cap that pasted uploads still count against), begins that arrive together, positional piece writes,
 * the 24 hour expiry re-armed by a piece and never re-armed after a removal, and the copy to a project's SSH host.
 * Only the SSH lookup and the copy itself are faked.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const hoisted = vi.hoisted(() => ({
  agentPaths: vi.fn(),
  copyAttachmentsToHost: vi.fn(),
}));

vi.mock('../../../src/main/remote/host-paths', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  agentPathsForProjectPath: hoisted.agentPaths,
}));
vi.mock('../../../src/main/remote/host-attachments', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  copyAttachmentsToHost: hoisted.copyAttachmentsToHost,
}));

import {
  HOST_COPY_WAIT_MS,
  MAX_KEPT_BYTES_PER_DEVICE,
  MAX_UPLOADS_PER_DEVICE,
  MAX_UPLOAD_BYTES_PER_DEVICE,
  UNUSED_UPLOAD_RETENTION_MS,
  UploadStore,
  parseUploadFolderName,
  uploadFolderName,
  type AgentPathOutcome,
  type StagedUpload,
} from '../../../src/main/mobile-bridge/uploads/upload-store';

const MEBIBYTE = 1024 * 1024;
const HOUR_MS = 60 * 60 * 1000;
const SOME_ID = 'AAAAAAAAAAAAAAAAAAAAAA';

let projectPath: string;
let store: UploadStore;

function deferred<Value>(): { promise: Promise<Value>; resolve: (value: Value) => void } {
  let resolve!: (value: Value) => void;
  const promise = new Promise<Value>((resolver) => {
    resolve = resolver;
  });
  return { promise, resolve };
}

async function begin(sizeBytes: number, deviceId = 'device-1', filename = 'a.bin'): Promise<StagedUpload | null> {
  const outcome = await store.begin({ deviceId, projectId: 'proj-1', projectPath, filename, sizeBytes });
  return outcome.kind === 'begun' ? outcome.upload : null;
}

async function mustBegin(sizeBytes: number, deviceId = 'device-1', filename = 'a.bin'): Promise<StagedUpload> {
  const upload = await begin(sizeBytes, deviceId, filename);
  if (!upload) throw new Error('begin refused');
  return upload;
}

function onHost(): void {
  hoisted.agentPaths.mockImplementation(() => ({ hostId: 'host-1', toAgent: (localPath: string) => `/host/${path.basename(localPath)}` }));
}

beforeEach(() => {
  projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-upload-store-'));
  store = new UploadStore();
  hoisted.agentPaths.mockReset();
  hoisted.agentPaths.mockImplementation(() => ({ hostId: null, toAgent: (localPath: string) => localPath }));
  hoisted.copyAttachmentsToHost.mockReset();
  hoisted.copyAttachmentsToHost.mockResolvedValue([]);
});

afterEach(() => {
  vi.useRealTimers();
  store.clear();
  fs.rmSync(projectPath, { recursive: true, force: true });
});

describe('UploadStore: per-device caps', () => {
  it('refuses a begin that would pass the held-bytes cap while a smaller one still succeeds', async () => {
    await mustBegin(30 * MEBIBYTE);
    expect(await begin(11 * MEBIBYTE)).toBeNull();
    expect(await begin(10 * MEBIBYTE)).not.toBeNull();
    expect(MAX_UPLOAD_BYTES_PER_DEVICE).toBe(40 * MEBIBYTE);
  });

  it('frees a slot of the count cap on a discard', async () => {
    const held: StagedUpload[] = [];
    for (let index = 0; index < MAX_UPLOADS_PER_DEVICE; index += 1) held.push(await mustBegin(1));
    expect(await begin(1)).toBeNull();
    expect(await store.discard(held[0].uploadId, 'device-1')).toBe(true);
    expect(await begin(1)).not.toBeNull();
  });

  it('frees a slot of the count cap, and the held bytes, when an upload is pasted', async () => {
    const held: StagedUpload[] = [];
    for (let index = 0; index < MAX_UPLOADS_PER_DEVICE; index += 1) held.push(await mustBegin(1));
    expect(await begin(1)).toBeNull();
    // An unfinished upload can be marked pasted: the caps do not look at `finished`.
    await store.markPasted(held[0]);
    expect(await begin(1)).not.toBeNull();

    const filler = await mustBegin(MAX_UPLOAD_BYTES_PER_DEVICE, 'device-3');
    expect(await begin(1, 'device-3')).toBeNull();
    await store.markPasted(filler);
    expect(await begin(1, 'device-3')).not.toBeNull();
  });

  it('frees a slot of the count cap when an upload is consumed', async () => {
    const held: StagedUpload[] = [];
    for (let index = 0; index < MAX_UPLOADS_PER_DEVICE; index += 1) held.push(await mustBegin(1));
    expect(await begin(1)).toBeNull();
    await store.consume(held[0]);
    expect(await begin(1)).not.toBeNull();
  });

  it('counts pasted uploads against the kept-bytes cap, so a device that pastes in a loop is stopped', async () => {
    const perUpload = MAX_UPLOAD_BYTES_PER_DEVICE;
    const pastedCount = Math.floor(MAX_KEPT_BYTES_PER_DEVICE / perUpload);
    for (let index = 0; index < pastedCount; index += 1) {
      const upload = await mustBegin(perUpload);
      await store.markPasted(upload);
    }
    const keptBytes = pastedCount * perUpload;
    const room = MAX_KEPT_BYTES_PER_DEVICE - keptBytes;
    // Nothing is held now (every upload is pasted), so only the kept cap can refuse this.
    expect(await begin(room + 1)).toBeNull();
    expect(await begin(room)).not.toBeNull();
    // Another device has its own allowance.
    expect(await begin(perUpload, 'device-2')).not.toBeNull();
  });
});

describe('UploadStore: a begin whose folder cannot be made', () => {
  it('counts nothing against the device, so failures never lock it out of the count cap', async () => {
    // A file where the `.kangentic` folder goes, so no upload folder can be made under it.
    const blocker = path.join(projectPath, '.kangentic');
    fs.writeFileSync(blocker, 'not a folder');
    for (let index = 0; index < MAX_UPLOADS_PER_DEVICE; index += 1) {
      await expect(begin(1)).rejects.toThrow();
    }

    fs.rmSync(blocker, { force: true });
    expect(await begin(1)).not.toBeNull();
  });
});

describe('UploadStore: the name shown for an upload', () => {
  it('is one line with no folder, bounded, and never empty', async () => {
    // A task stores this name for the attachment, so the phone's text is not taken as it came.
    expect((await mustBegin(1, 'device-1', 'C:\\dir\\a\u0007b\n.jpg')).displayName).toBe('ab.jpg');
    expect((await mustBegin(1, 'device-1', ' \n ')).displayName).toBe('upload');
    expect((await mustBegin(1, 'device-1', 'x'.repeat(300))).displayName).toHaveLength(255);
  });
});

describe('UploadStore: begins that arrive together', () => {
  it('cannot pass the count cap when fired without awaiting', async () => {
    const outcomes = await Promise.all(Array.from({ length: MAX_UPLOADS_PER_DEVICE * 2 }, () => store.begin({ deviceId: 'device-1', projectId: 'proj-1', projectPath, filename: 'a.bin', sizeBytes: 1 })));
    expect(outcomes.filter((outcome) => outcome.kind === 'begun')).toHaveLength(MAX_UPLOADS_PER_DEVICE);
    expect(outcomes.filter((outcome) => outcome.kind === 'limit')).toHaveLength(MAX_UPLOADS_PER_DEVICE);
  });

  it('cannot pass the byte cap when fired without awaiting', async () => {
    const outcomes = await Promise.all(Array.from({ length: 6 }, () => store.begin({ deviceId: 'device-1', projectId: 'proj-1', projectPath, filename: 'a.bin', sizeBytes: 10 * MEBIBYTE })));
    expect(outcomes.filter((outcome) => outcome.kind === 'begun')).toHaveLength(4);
  });
});

describe('UploadStore: pieces', () => {
  it('refuses a different piece after finish and leaves the bytes as they were', async () => {
    const upload = await mustBegin(2);
    await store.appendPiece(upload, 0, new Uint8Array([1, 2]));
    expect(store.finish(upload)).toBe(true);
    expect(await store.appendPiece(upload, 0, new Uint8Array([9]))).toEqual({ kind: 'finished' });
    expect([...fs.readFileSync(upload.localPath)]).toEqual([1, 2]);
    expect(fs.statSync(upload.localPath).size).toBe(upload.receivedBytes);
  });

  it('keeps the file size equal to receivedBytes after a repeat and after an out-of-order refusal', async () => {
    const upload = await mustBegin(6);
    await store.appendPiece(upload, 0, new Uint8Array([1, 2]));
    expect(await store.appendPiece(upload, 0, new Uint8Array([1, 2]))).toEqual({ kind: 'repeat', receivedBytes: 2 });
    expect(fs.statSync(upload.localPath).size).toBe(2);
    expect(await store.appendPiece(upload, 4, new Uint8Array([5, 6]))).toEqual({ kind: 'out-of-order' });
    expect(fs.statSync(upload.localPath).size).toBe(2);
    expect(upload.receivedBytes).toBe(2);
  });

  it('appends exactly one of two same-offset pieces fired together, and the file holds the bytes once', async () => {
    const upload = await mustBegin(4);
    const outcomes = await Promise.all([
      store.appendPiece(upload, 0, new Uint8Array([1, 2])),
      store.appendPiece(upload, 0, new Uint8Array([1, 2])),
    ]);
    expect(outcomes.map((outcome) => outcome.kind).sort()).toEqual(['appended', 'repeat']);
    expect([...fs.readFileSync(upload.localPath)]).toEqual([1, 2]);
    expect(upload.receivedBytes).toBe(2);
  });

  it('overwrites bytes a failed write left past receivedBytes instead of appending after them', async () => {
    const upload = await mustBegin(4);
    await store.appendPiece(upload, 0, new Uint8Array([1, 2]));
    // A write that failed partway: bytes landed past what the store counted.
    fs.appendFileSync(upload.localPath, new Uint8Array([9, 9]));
    expect(upload.receivedBytes).toBe(2);
    expect(await store.appendPiece(upload, 2, new Uint8Array([3, 4]))).toEqual({ kind: 'appended', receivedBytes: 4 });
    expect([...fs.readFileSync(upload.localPath)]).toEqual([1, 2, 3, 4]);
  });
});

describe('UploadStore: expiry', () => {
  it('re-arms the 24 hour expiry on every piece', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const upload = await mustBegin(2);
    await vi.advanceTimersByTimeAsync(23 * HOUR_MS);
    await store.appendPiece(upload, 0, new Uint8Array([1]));
    // 25 hours after begin, but only 2 hours after the piece.
    await vi.advanceTimersByTimeAsync(2 * HOUR_MS);
    expect(store.resolve(upload.uploadId, 'device-1')).not.toBeNull();
    // 24 hours after the piece.
    await vi.advanceTimersByTimeAsync(UNUSED_UPLOAD_RETENTION_MS - 2 * HOUR_MS + 1000);
    expect(store.resolve(upload.uploadId, 'device-1')).toBeNull();
    await vi.waitFor(() => expect(fs.existsSync(upload.folderPath)).toBe(false));
  });

  it('does not re-arm a timer for a piece that finishes after its upload was discarded', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const upload = await mustBegin(2);
    expect(vi.getTimerCount()).toBe(1);
    const queuedPiece = store.appendPiece(upload, 0, new Uint8Array([1]));
    const discarded = store.discard(upload.uploadId, 'device-1');
    await Promise.all([queuedPiece, discarded]);
    expect(store.resolve(upload.uploadId, 'device-1')).toBeNull();
    expect(store.holdsFolder(path.basename(upload.folderPath))).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('UploadStore: the copy to a project\'s SSH host', () => {
  async function finishedUpload(): Promise<StagedUpload> {
    const upload = await mustBegin(1);
    await store.appendPiece(upload, 0, new Uint8Array([1]));
    store.finish(upload);
    return upload;
  }

  it('starts one copy at finish for a host project, once however often finish is called, and none for a local one', async () => {
    onHost();
    const upload = await finishedUpload();
    store.finish(upload);
    expect(hoisted.copyAttachmentsToHost).toHaveBeenCalledTimes(1);
    expect(hoisted.copyAttachmentsToHost).toHaveBeenCalledWith(projectPath, [upload.localPath]);

    hoisted.copyAttachmentsToHost.mockClear();
    hoisted.agentPaths.mockImplementation(() => ({ hostId: null, toAgent: (localPath: string) => localPath }));
    const local = await finishedUpload();
    expect(hoisted.copyAttachmentsToHost).not.toHaveBeenCalled();
    expect(await store.agentPathFor(local)).toEqual({ kind: 'path', agentPath: local.localPath });
  });

  it('answers the host path once the copy succeeded', async () => {
    onHost();
    const upload = await finishedUpload();
    expect(await store.agentPathFor(upload)).toEqual({ kind: 'path', agentPath: '/host/a.bin' });
  });

  it('answers not-on-host after the wait, and a second ask waits on the same copy instead of starting another', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onHost();
    const copy = deferred<unknown[]>();
    hoisted.copyAttachmentsToHost.mockReturnValue(copy.promise);
    const upload = await finishedUpload();

    const first = store.agentPathFor(upload);
    await vi.advanceTimersByTimeAsync(HOST_COPY_WAIT_MS);
    expect(await first).toMatchObject({ kind: 'not-on-host' });
    const second = store.agentPathFor(upload);
    await vi.advanceTimersByTimeAsync(HOST_COPY_WAIT_MS);
    expect(await second).toMatchObject({ kind: 'not-on-host' });
    expect(hoisted.copyAttachmentsToHost).toHaveBeenCalledTimes(1);

    copy.resolve([]);
    expect(await store.agentPathFor(upload)).toEqual({ kind: 'path', agentPath: '/host/a.bin' });
    expect(hoisted.copyAttachmentsToHost).toHaveBeenCalledTimes(1);
  });

  it('retries a copy that settled to failure on the next ask', async () => {
    onHost();
    hoisted.copyAttachmentsToHost.mockResolvedValueOnce([{ localPath: 'x', reason: 'the host is not connected' }]);
    const upload = await finishedUpload();
    expect(await store.agentPathFor(upload)).toEqual({ kind: 'not-on-host', reason: 'the host is not connected' } satisfies AgentPathOutcome);
    expect(hoisted.copyAttachmentsToHost).toHaveBeenCalledTimes(1);
    expect(await store.agentPathFor(upload)).toEqual({ kind: 'path', agentPath: '/host/a.bin' });
    expect(hoisted.copyAttachmentsToHost).toHaveBeenCalledTimes(2);
  });

  it('answers a discard at once but keeps the folder until a running host copy settles', async () => {
    onHost();
    const copy = deferred<unknown[]>();
    hoisted.copyAttachmentsToHost.mockReturnValue(copy.promise);
    const upload = await finishedUpload();

    // A copy over a dropped link outlasts a phone request's budget, so the phone is not held for it.
    expect(await store.discard(upload.uploadId, 'device-1')).toBe(true);
    expect(store.resolve(upload.uploadId, 'device-1')).toBeNull();
    // The folder must outlast a real delay while the copy runs, not merely a microtask turn.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(fs.existsSync(upload.folderPath)).toBe(true);

    copy.resolve([]);
    await expect.poll(() => fs.existsSync(upload.folderPath)).toBe(false);
  });
});

describe('uploadFolderName and parseUploadFolderName', () => {
  it('parses a name whose time is in 2024, after the 2020 floor', () => {
    const begunAtMs = Date.UTC(2024, 5, 1);
    expect(parseUploadFolderName(uploadFolderName(begunAtMs, SOME_ID))).toEqual({ begunAtMs, uploadId: SOME_ID });
  });

  it('does not parse a word-like prefix that decodes before 2020, or a time just under the floor', () => {
    expect(parseUploadFolderName(`abc-${SOME_ID}`)).toBeNull();
    expect(parseUploadFolderName(uploadFolderName(Date.UTC(2019, 11, 31), SOME_ID))).toBeNull();
  });
});
