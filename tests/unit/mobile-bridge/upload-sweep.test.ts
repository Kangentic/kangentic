/**
 * The open-time sweep of `.kangentic/uploads/`, on a real folder: it removes what a quit or a crash left past
 * keeping (a day for an upload nobody pasted, a week after a paste), keeps anything the running registry holds or
 * that `begin` did not name, and runs from the owner's cold-open cleanup.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const hoisted = vi.hoisted(() => ({
  shuttingDown: false,
  failDeleteOf: null as string | null,
}));

vi.mock('../../../src/main/shutdown-state', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  isShuttingDown: () => hoisted.shuttingDown,
}));
vi.mock('../../../src/main/git/removed-worktrees', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../../src/main/git/removed-worktrees')>();
  return {
    ...original,
    deleteTreeWithoutFollowingLinks: (rootPath: string, deletion: Parameters<typeof original.deleteTreeWithoutFollowingLinks>[1]) => {
      if (hoisted.failDeleteOf !== null && rootPath.endsWith(hoisted.failDeleteOf)) return Promise.reject(new Error('the folder is held open'));
      return original.deleteTreeWithoutFollowingLinks(rootPath, deletion);
    },
  };
});

import { sweepExpiredUploads } from '../../../src/main/mobile-bridge/uploads/upload-sweep';
import {
  PASTED_MARKER,
  PASTED_UPLOAD_RETENTION_MS,
  UNUSED_UPLOAD_RETENTION_MS,
  UploadStore,
  parseUploadFolderName,
  uploadFolderName,
} from '../../../src/main/mobile-bridge/uploads/upload-store';
import { ownershipOf } from '../helpers/verified-ownership';

const NOW = Date.UTC(2026, 11, 1, 12);
const ID_A = 'AAAAAAAAAAAAAAAAAAAAAA';
const ID_B = 'BBBBBBBBBBBBBBBBBBBBBB';

let projectPath: string;
let uploadsRoot: string;

function uploadFolder(begunAtMs: number, uploadId: string, pastedAtMs?: number): string {
  const folder = path.join(uploadsRoot, uploadFolderName(begunAtMs, uploadId));
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, 'photo.jpg'), 'bytes');
  if (pastedAtMs !== undefined) fs.writeFileSync(path.join(folder, PASTED_MARKER), new Date(pastedAtMs).toISOString());
  return folder;
}

const holdsNothing = { holdsFolder: () => false };

beforeEach(() => {
  hoisted.shuttingDown = false;
  hoisted.failDeleteOf = null;
  projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-upload-sweep-'));
  uploadsRoot = path.join(projectPath, '.kangentic', 'uploads');
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(projectPath, { recursive: true, force: true });
});

describe('sweepExpiredUploads', () => {
  it('removes an unused upload a day after it began, and keeps a younger one', async () => {
    const old = uploadFolder(NOW - UNUSED_UPLOAD_RETENTION_MS, ID_A);
    const young = uploadFolder(NOW - UNUSED_UPLOAD_RETENTION_MS + 60_000, ID_B);

    expect(await sweepExpiredUploads(ownershipOf(projectPath), NOW, holdsNothing)).toBe(1);
    expect(fs.existsSync(old)).toBe(false);
    expect(fs.existsSync(young)).toBe(true);
  });

  it('keeps a pasted upload for a week after its paste, however long ago it began', async () => {
    const keptForItsAgent = uploadFolder(NOW - 5 * UNUSED_UPLOAD_RETENTION_MS, ID_A, NOW - PASTED_UPLOAD_RETENTION_MS + 60_000);
    const pastedLongAgo = uploadFolder(NOW - 30 * UNUSED_UPLOAD_RETENTION_MS, ID_B, NOW - PASTED_UPLOAD_RETENTION_MS);

    expect(await sweepExpiredUploads(ownershipOf(projectPath), NOW, holdsNothing)).toBe(1);
    expect(fs.existsSync(keptForItsAgent)).toBe(true);
    expect(fs.existsSync(pastedLongAgo)).toBe(false);
  });

  it('leaves an upload the running registry still holds, and a name begin did not write', async () => {
    const held = uploadFolder(NOW - 3 * UNUSED_UPLOAD_RETENTION_MS, ID_A);
    const handMade = path.join(uploadsRoot, 'restore-me');
    fs.mkdirSync(handMade, { recursive: true });

    await sweepExpiredUploads(ownershipOf(projectPath), NOW, { holdsFolder: (name) => name === path.basename(held) });
    expect(fs.existsSync(held)).toBe(true);
    expect(fs.existsSync(handMade)).toBe(true);
    expect(parseUploadFolderName('restore-me')).toBeNull();
  });

  it('removes by begin age a folder whose .pasted marker holds garbage', async () => {
    const garbage = uploadFolder(NOW - 2 * UNUSED_UPLOAD_RETENTION_MS, ID_A);
    fs.writeFileSync(path.join(garbage, PASTED_MARKER), 'not a date');
    const young = uploadFolder(NOW - 60_000, ID_B);
    fs.writeFileSync(path.join(young, PASTED_MARKER), 'not a date');

    expect(await sweepExpiredUploads(ownershipOf(projectPath), NOW, holdsNothing)).toBe(1);
    expect(fs.existsSync(garbage)).toBe(false);
    expect(fs.existsSync(young)).toBe(true);
  });

  it('stops the pass when the app is shutting down', async () => {
    const old = uploadFolder(NOW - 2 * UNUSED_UPLOAD_RETENTION_MS, ID_A);
    hoisted.shuttingDown = true;
    expect(await sweepExpiredUploads(ownershipOf(projectPath), NOW, holdsNothing)).toBe(0);
    expect(fs.existsSync(old)).toBe(true);
  });

  it('warns about a delete that throws and goes on to the later folders', async () => {
    const stuck = uploadFolder(NOW - 3 * UNUSED_UPLOAD_RETENTION_MS, ID_A);
    const other = uploadFolder(NOW - 2 * UNUSED_UPLOAD_RETENTION_MS, ID_B);
    hoisted.failDeleteOf = path.basename(stuck);
    // The stuck folder is listed first, whatever order the filesystem lists in.
    vi.spyOn(fs.promises, 'readdir').mockResolvedValueOnce([path.basename(stuck), path.basename(other)] as unknown as Awaited<ReturnType<typeof fs.promises.readdir>>);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    expect(await sweepExpiredUploads(ownershipOf(projectPath), NOW, holdsNothing)).toBe(1);
    expect(fs.existsSync(stuck)).toBe(true);
    expect(fs.existsSync(other)).toBe(false);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining(path.basename(stuck)));
  });

  it('is a no-op for a project no phone sent a file to', async () => {
    await expect(sweepExpiredUploads(ownershipOf(projectPath), NOW, holdsNothing)).resolves.toBe(0);
  });

  it('reads a folder the store made back to its time and id', async () => {
    const store = new UploadStore(() => NOW);
    const begun = await store.begin({ deviceId: 'device-1', projectId: 'proj-1', projectPath, filename: 'a.txt', sizeBytes: 1 });
    if (begun.kind !== 'begun') throw new Error('begin refused');
    expect(parseUploadFolderName(path.basename(begun.upload.folderPath))).toEqual({ begunAtMs: NOW, uploadId: begun.upload.uploadId });
    expect(store.holdsFolder(path.basename(begun.upload.folderPath))).toBe(true);
    store.clear();
  });
});
