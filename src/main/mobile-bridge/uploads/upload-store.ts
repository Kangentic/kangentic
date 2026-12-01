/**
 * Files a phone sends in pieces (`upload-attachment`, protocol 0.31.0), held on this computer until the phone
 * pastes them into a session or stores them on a task.
 *
 * Bytes come in and nothing is read back. The phone never names a path: the folder is the project's
 * `.kangentic/uploads/`, one folder per upload, named `<begin time base36>-<uploadId>`, holding one file under a
 * name made safe here. The id is random, so it says nothing about another upload.
 *
 * The registry is this process's own and is not kept across a restart: a phone that asks about an upload after
 * one is told it is gone and begins again. Every upload belongs to the device that began it and the project it
 * named, and every lookup asks for both, so another device's id reads exactly as a missing one.
 *
 * An upload nobody used is removed 24 hours after its last piece. A pasted one stays for 7 days after the paste,
 * because the agent reads a pasted file whenever it opens it, and a conversation resumed later still finds it.
 * One stored on a task is copied into the task's own store and removed here at once. These timers delete only
 * the folders this registry made; what a restart leaves is swept at the next open by `sweepExpiredUploads`, which
 * takes the folder's ownership proof.
 */

import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { mediaTypeForFilename } from '../../db/repositories/attachment-utils';
import { copyAttachmentsToHost } from '../../remote/host-attachments';
import { agentPathsForProjectPath } from '../../remote/host-paths';
import { sanitizeAttachmentFilename } from '../../../shared/attachment-filename';
import { mobileBridgeReporter } from '../mobile-bridge-report';

export const UPLOADS_FOLDER = 'uploads';
/** How long an upload nobody pasted or stored is kept after its last piece. */
export const UNUSED_UPLOAD_RETENTION_MS = 24 * 60 * 60 * 1000;
/** How long a pasted upload is kept after its paste. */
export const PASTED_UPLOAD_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** The file in a pasted upload's folder that says so, for the sweep after a restart. Holds the paste time. */
export const PASTED_MARKER = '.pasted';
/** What one device may hold at once: uploads in flight or finished and not yet stored. */
export const MAX_UPLOADS_PER_DEVICE = 8;
export const MAX_UPLOAD_BYTES_PER_DEVICE = 40 * 1024 * 1024;
/**
 * What one device may keep on this computer in all, pasted uploads included. A pasted upload is kept for its
 * agent for a week and no longer counts against the caps above, so without this a device that pastes in a loop
 * would fill the disk.
 */
export const MAX_KEPT_BYTES_PER_DEVICE = 1024 * 1024 * 1024;
/**
 * How long a paste waits for an upload's copy to a project's SSH host. The copy starts at `finish`, so it is
 * usually done by the paste, and a send still has its settle and evidence wait inside the phone's 10 s budget.
 */
export const HOST_COPY_WAIT_MS = 3_000;

/** Short enough that a project folder of about 130 characters still fits Windows' 260-character path limit. */
const MAX_STORED_NAME_LENGTH = 64;
const WINDOWS_DEVICE_NAMES = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])$/i;

export interface StagedUpload {
  readonly uploadId: string;
  readonly deviceId: string;
  readonly projectId: string;
  readonly projectPath: string;
  /** The name the phone gave, kept for a task attachment's display. */
  readonly displayName: string;
  /** The type the file's name says it holds, never the phone's claim. */
  readonly mediaType: string;
  readonly sizeBytes: number;
  readonly folderPath: string;
  readonly localPath: string;
  receivedBytes: number;
  lastPiece: { offset: number; length: number } | null;
  finished: boolean;
  pastedAt: number | null;
}

export type BeginOutcome = { kind: 'begun'; upload: StagedUpload } | { kind: 'limit' };

export type PieceOutcome =
  | { kind: 'appended'; receivedBytes: number }
  | { kind: 'repeat'; receivedBytes: number }
  | { kind: 'out-of-order' }
  | { kind: 'too-large' }
  | { kind: 'finished' };

/** Where the agent finds a pasted upload, or why it cannot. */
export type AgentPathOutcome = { kind: 'path'; agentPath: string } | { kind: 'not-on-host'; reason: string };

interface UploadRecord {
  upload: StagedUpload;
  expiry: ReturnType<typeof setTimeout> | null;
  /** Pieces write one after another, so two that arrive together cannot both pass the offset check. */
  writeChain: Promise<unknown>;
  /** The copy to the project's SSH host, started at finish. Null for a project on this computer. */
  hostCopy: Promise<AgentPathOutcome> | null;
  /** A board tool is storing the upload on a task, so a second call naming it is refused. */
  storing: boolean;
}

/** What `agentPathFor` reads when its wait ran out before the copy settled. */
const COPY_STILL_RUNNING = Symbol('copy-still-running');

/** A name safe on every filesystem, short, never a dot-only name or a Windows device name, its extension kept. */
export function storedUploadName(filename: string): string {
  const baseName = filename.split(/[\\/]/).pop() ?? '';
  let safe = sanitizeAttachmentFilename(baseName);
  if (/^\.*$/.test(safe)) safe = 'upload';
  // Windows reads a device name before the FIRST dot as the device, so `nul.tar.gz` is `nul`.
  if (WINDOWS_DEVICE_NAMES.test(safe.split('.')[0])) safe = `_${safe}`;
  if (safe.length <= MAX_STORED_NAME_LENGTH) return safe;
  const extension = path.extname(safe);
  const keptExtension = extension.length <= 16 ? extension : '';
  return safe.slice(0, MAX_STORED_NAME_LENGTH - keptExtension.length) + keptExtension;
}

/** The phone's name for display: one line, no folder, bounded. */
function displayNameOf(filename: string): string {
  const oneLine = (filename.split(/[\\/]/).pop() ?? '').replace(/[\u0000-\u001f\u007f]/g, '').trim();
  return (oneLine || 'upload').slice(0, 255);
}

/** The upload folder's name, and back: `<begin time base36>-<uploadId>`. */
export function uploadFolderName(begunAtMs: number, uploadId: string): string {
  return `${begunAtMs.toString(36)}-${uploadId}`;
}

/**
 * Older than anything `begin` wrote, so a name whose "time" reads earlier is a word, not a time. Set years
 * before uploads shipped, so a computer whose clock runs behind still writes names the sweep can read.
 */
const EARLIEST_UPLOAD_TIME_MS = Date.UTC(2020, 0, 1);

/** The begin time and id in an upload folder's name, or null for any name `begin` did not write. */
export function parseUploadFolderName(name: string): { begunAtMs: number; uploadId: string } | null {
  // An id is 16 random bytes as base64url: exactly 22 characters.
  const match = /^([0-9a-z]+)-([A-Za-z0-9_-]{22})$/.exec(name);
  if (!match) return null;
  const begunAtMs = parseInt(match[1], 36);
  return Number.isFinite(begunAtMs) && begunAtMs >= EARLIEST_UPLOAD_TIME_MS ? { begunAtMs, uploadId: match[2] } : null;
}

export function uploadsRootFor(projectPath: string): string {
  return path.join(projectPath, '.kangentic', UPLOADS_FOLDER);
}

export class UploadStore {
  private readonly records = new Map<string, UploadRecord>();

  constructor(private readonly now: () => number = Date.now) {}

  /** Make the folder and an empty file, or refuse when the device already holds as much as it may. */
  async begin(input: { deviceId: string; projectId: string; projectPath: string; filename: string; sizeBytes: number }): Promise<BeginOutcome> {
    const kept = [...this.records.values()].filter((record) => record.upload.deviceId === input.deviceId);
    const held = kept.filter((record) => record.upload.pastedAt === null);
    const heldBytes = held.reduce((total, record) => total + record.upload.sizeBytes, 0);
    const keptBytes = kept.reduce((total, record) => total + record.upload.sizeBytes, 0);
    if (held.length >= MAX_UPLOADS_PER_DEVICE
      || heldBytes + input.sizeBytes > MAX_UPLOAD_BYTES_PER_DEVICE
      || keptBytes + input.sizeBytes > MAX_KEPT_BYTES_PER_DEVICE) {
      return { kind: 'limit' };
    }

    const uploadId = randomBytes(16).toString('base64url');
    const folderPath = path.join(uploadsRootFor(input.projectPath), uploadFolderName(this.now(), uploadId));
    const storedName = storedUploadName(input.filename);
    const localPath = path.join(folderPath, storedName);
    const upload: StagedUpload = {
      uploadId,
      deviceId: input.deviceId,
      projectId: input.projectId,
      projectPath: input.projectPath,
      displayName: displayNameOf(input.filename),
      mediaType: mediaTypeForFilename(storedName),
      sizeBytes: input.sizeBytes,
      folderPath,
      localPath,
      receivedBytes: 0,
      lastPiece: null,
      finished: input.sizeBytes === 0,
      pastedAt: null,
    };
    const record: UploadRecord = { upload, expiry: null, writeChain: Promise.resolve(), hostCopy: null, storing: false };
    // Held before the first await, so begins that arrive together each see the others against the caps. No
    // other call can name the id yet: the phone learns it from this answer.
    this.records.set(uploadId, record);
    try {
      await fs.mkdir(folderPath, { recursive: true });
      await fs.writeFile(localPath, new Uint8Array(0));
    } catch (error) {
      this.records.delete(uploadId);
      // report-ok: the begin's own error is rethrown to the router, which reports it; this only tidies its folder.
      await fs.rm(folderPath, { recursive: true, force: true }).catch(() => undefined);
      throw error;
    }
    this.armExpiry(record, UNUSED_UPLOAD_RETENTION_MS);
    return { kind: 'begun', upload };
  }

  /**
   * The upload, only when this device began it and, when a project is given, in that project. Every other case
   * is null, so an id of another device's reads as one that is gone.
   */
  resolve(uploadId: string, deviceId: string, projectId?: string): StagedUpload | null {
    const record = this.records.get(uploadId);
    if (!record || record.upload.deviceId !== deviceId) return null;
    if (projectId !== undefined && record.upload.projectId !== projectId) return null;
    return record.upload;
  }

  /** Append a piece that starts where the bytes so far end. The last piece sent again is a no-op. */
  appendPiece(upload: StagedUpload, offset: number, bytes: Uint8Array): Promise<PieceOutcome> {
    const record = this.records.get(upload.uploadId);
    if (!record) return Promise.resolve({ kind: 'out-of-order' });
    const write = record.writeChain.then(async (): Promise<PieceOutcome> => {
      if (upload.lastPiece && upload.lastPiece.offset === offset && upload.lastPiece.length === bytes.length) {
        return { kind: 'repeat', receivedBytes: upload.receivedBytes };
      }
      if (upload.finished) return { kind: 'finished' };
      if (offset + bytes.length > upload.sizeBytes) return { kind: 'too-large' };
      if (offset !== upload.receivedBytes) return { kind: 'out-of-order' };
      // Written at its offset, not appended: a write that failed partway leaves bytes past `receivedBytes`,
      // and the piece sent again overwrites them instead of landing after them.
      const handle = await fs.open(upload.localPath, 'r+');
      try {
        await handle.write(bytes, 0, bytes.length, offset);
      } finally {
        await handle.close();
      }
      upload.receivedBytes += bytes.length;
      upload.lastPiece = { offset, length: bytes.length };
      // A discard or expiry that ran while this piece waited has already forgotten the record.
      if (this.records.get(upload.uploadId) === record) this.armExpiry(record, UNUSED_UPLOAD_RETENTION_MS);
      return { kind: 'appended', receivedBytes: upload.receivedBytes };
    });
    // report-ok: the chain only orders the next piece behind this one; this piece's own failure reaches its caller through `write`.
    record.writeChain = write.catch(() => undefined);
    return write;
  }

  /**
   * Close an upload whose every byte arrived. For a project on an SSH host this starts the copy to the host, so
   * a paste soon after waits less. False while bytes are missing.
   */
  finish(upload: StagedUpload): boolean {
    if (upload.receivedBytes !== upload.sizeBytes) return false;
    upload.finished = true;
    const record = this.records.get(upload.uploadId);
    if (record && !record.hostCopy) record.hostCopy = this.startHostCopy(upload);
    return true;
  }

  /** Where the session's agent finds the file: the host's copy for a project on a host, else this computer's path. */
  async agentPathFor(upload: StagedUpload): Promise<AgentPathOutcome> {
    const record = this.records.get(upload.uploadId);
    if (!record) return { kind: 'not-on-host', reason: 'the upload is gone' };
    record.hostCopy ??= this.startHostCopy(upload);
    if (!record.hostCopy) return { kind: 'path', agentPath: upload.localPath };
    const hostCopy = record.hostCopy;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<typeof COPY_STILL_RUNNING>((resolve) => {
      timer = setTimeout(() => resolve(COPY_STILL_RUNNING), HOST_COPY_WAIT_MS);
    });
    try {
      const outcome = await Promise.race([hostCopy, timeout]);
      // Still running: the next paste waits on the same copy rather than starting a second one beside it.
      if (outcome === COPY_STILL_RUNNING) return { kind: 'not-on-host', reason: 'the copy to the host did not finish in time' };
      // A copy that failed is tried again on the next paste, not answered from the failure for good.
      if (outcome.kind === 'not-on-host' && record.hostCopy === hostCopy) record.hostCopy = null;
      return outcome;
    } finally {
      clearTimeout(timer);
    }
  }

  /** Keep a pasted upload for its agent, and say so on disk for the sweep after a restart. */
  async markPasted(upload: StagedUpload): Promise<void> {
    const record = this.records.get(upload.uploadId);
    if (!record) return;
    upload.pastedAt = this.now();
    this.armExpiry(record, PASTED_UPLOAD_RETENTION_MS);
    try {
      await fs.writeFile(path.join(upload.folderPath, PASTED_MARKER), new Date(upload.pastedAt).toISOString());
    } catch (error) {
      // The paste goes ahead. Without the marker, a sweep after a restart reads the upload as unused and
      // removes it a day after it began rather than after its 7 days, perhaps before the agent opens it.
      mobileBridgeReporter.report(error, { tags: { stage: 'upload_pasted_marker' } });
    }
  }

  /** Drop an upload this device holds. False when it holds no such upload. */
  async discard(uploadId: string, deviceId: string): Promise<boolean> {
    const upload = this.resolve(uploadId, deviceId);
    if (!upload) return false;
    await this.remove(uploadId);
    return true;
  }

  /** Remove an upload that was stored on a task: the task's store holds its own copy now. */
  async consume(upload: StagedUpload): Promise<void> {
    await this.remove(upload.uploadId);
  }

  /** Whether the registry still holds the upload a folder belongs to, so a sweep leaves it. */
  holdsFolder(folderName: string): boolean {
    const parsed = parseUploadFolderName(folderName);
    return parsed !== null && this.records.has(parsed.uploadId);
  }

  /**
   * Claim uploads for a board tool that is storing them on a task, so a second call naming one of them while
   * the first runs is refused rather than storing it twice. False, claiming nothing, when any is gone or claimed.
   */
  beginStoring(uploads: readonly StagedUpload[]): boolean {
    const records = uploads.map((upload) => this.records.get(upload.uploadId));
    if (records.some((record) => !record || record.storing)) return false;
    for (const record of records) if (record) record.storing = true;
    return true;
  }

  /** Release the claim `beginStoring` made, for the uploads the store still holds. */
  endStoring(uploads: readonly StagedUpload[]): void {
    for (const upload of uploads) {
      const record = this.records.get(upload.uploadId);
      if (record) record.storing = false;
    }
  }

  /** Forget everything and stop every timer, leaving the folders for the next sweep. For tests. */
  clear(): void {
    for (const record of this.records.values()) if (record.expiry) clearTimeout(record.expiry);
    this.records.clear();
  }

  private startHostCopy(upload: StagedUpload): Promise<AgentPathOutcome> | null {
    const paths = agentPathsForProjectPath(upload.projectPath);
    if (!paths.hostId) return null;
    const hostPath = paths.toAgent(upload.localPath);
    return copyAttachmentsToHost(upload.projectPath, [upload.localPath]).then(
      (failures): AgentPathOutcome => (failures.length === 0
        ? { kind: 'path', agentPath: hostPath }
        : { kind: 'not-on-host', reason: failures[0].reason }),
      (error: unknown): AgentPathOutcome => {
        mobileBridgeReporter.report(error, { tags: { stage: 'upload_host_copy' } });
        return { kind: 'not-on-host', reason: error instanceof Error ? error.message : String(error) };
      },
    );
  }

  private armExpiry(record: UploadRecord, afterMs: number): void {
    if (record.expiry) clearTimeout(record.expiry);
    record.expiry = setTimeout(() => {
      void this.remove(record.upload.uploadId);
    }, afterMs);
    record.expiry.unref?.();
  }

  private async remove(uploadId: string): Promise<void> {
    const record = this.records.get(uploadId);
    if (!record) return;
    if (record.expiry) clearTimeout(record.expiry);
    this.records.delete(uploadId);
    // Wait out a piece still writing, so the folder is not deleted under it. It never rejects.
    await record.writeChain;
    const deleteFolder = async (): Promise<void> => {
      try {
        // Retried, because on Windows an agent or a virus scanner can still hold a pasted file open.
        await fs.rm(record.upload.folderPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      } catch (error) {
        // The folder stays until the next open's sweep, which removes it by its age.
        mobileBridgeReporter.report(error, { tags: { stage: 'upload_remove' } });
      }
    };
    // A copy to an SSH host still reading the file: the folder goes once the copy settles, which never rejects.
    // The caller does not wait for it, since a copy over a dropped link outlasts a phone request's budget.
    if (record.hostCopy) {
      void record.hostCopy.then(deleteFolder);
      return;
    }
    await deleteFolder();
  }
}

/** The registry the bridge's handlers and the open-time sweep share. */
export const mobileUploadStore = new UploadStore();
