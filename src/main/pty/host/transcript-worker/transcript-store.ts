/**
 * The database half of the raw transcript: it opens each project's database
 * and writes its sessions' chunks, in the order they came. It runs on the
 * transcript worker's thread (`transcript-worker-entry.ts`), and on the host's
 * own only when that worker cannot (`host-transcript-sink.ts`).
 *
 * - **A lock keeps the chunk.** A connection waits `BUSY_TIMEOUT_MS` inside
 *   SQLite and then retries on a timer. `process.exit` waits for a thread that
 *   is inside a native call (measured), so a long busy timeout here would hold
 *   the app's quit. Each project has its own queue, so one that is locked holds
 *   no other's, and a chunk never passes an earlier one: its `seq` is the next
 *   free number when it is written.
 * - **A backlog is written in slices.** What a lock held back is written
 *   `WRITE_SLICE_MS` at a time, so the host's own thread, when it writes, still
 *   carries its terminals meanwhile.
 * - **A missing file drops the chunks.** Opened with `fileMustExist` and no
 *   migrations (main opened and migrated it first), so a late flush for a
 *   deleted project never creates its file again.
 * - **No auto-checkpoint.** The retrieval worker runs the checkpoints.
 *
 * It opens the file itself rather than through `getProjectDb`, which brings
 * every migration with it. It does not switch to WAL: main did, the file keeps
 * the mode, and the statement takes a lock.
 */

import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { TranscriptRepository } from '../../../db/repositories/transcript-repository';
import { timeSyncWork } from '../../../diagnostics/event-loop-lag';
import type { TranscriptFailureCode } from './protocol';

/** How long one statement waits for another connection's lock, inside SQLite. */
const BUSY_TIMEOUT_MS = 100;
/** How long a chunk a lock refused waits before it is tried again. */
export const LOCK_RETRY_MS = 1_000;
/** The same while the app quits, when the whole wait is about a second. */
const DRAIN_RETRY_MS = 100;
/** How long one turn writes before it lets its thread do something else. */
const WRITE_SLICE_MS = 16;
/** The most text held for one project whose database stays locked. Past it the oldest goes. */
export const MAX_QUEUED_CHARS = 8 * 1024 * 1024;
/** An open this slow is logged: DESKTOP-43's report could not say why its open was. */
const SLOW_OPEN_MS = 1_000;
/** The size a WAL file is cut back to, as `database.ts` sets on every other connection. */
const JOURNAL_SIZE_LIMIT_BYTES = 64 * 1024 * 1024;

export interface TranscriptStoreOptions {
  projectsDir: string;
  /** Chunks were lost, and why. */
  onFailed(code: TranscriptFailureCode, error: unknown): void;
  log(text: string): void;
}

interface QueuedChunk {
  sessionId: string;
  chunk: string;
}

interface ProjectTranscripts {
  connection: { db: Database.Database; repository: TranscriptRepository } | null;
  queue: QueuedChunk[];
  queuedChars: number;
  /** The next try at what is queued: after a lock, or the next slice of a backlog. */
  writeTimer: ReturnType<typeof setTimeout> | null;
  /** The lock that refused the last attempt: what an overflowing queue reports. */
  lastLock: unknown;
}

/** Another connection holds a lock this one needs, so the same statement can work later. */
function isLockError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^SQLITE_(BUSY|LOCKED|PROTOCOL)/.test(code);
}

function closeQuietly(db: Database.Database): void {
  try {
    db.close();
  } catch {
    // report-ok: the connection is being abandoned, after a failed open or for a deleted
    // project, and the failure that matters is the one already handled.
  }
}

export class TranscriptStore {
  private readonly projects = new Map<string, ProjectTranscripts>();
  /** Projects closed for deletion. Never opened again this run, or a late chunk would hold
   *  the file while main unlinks it, which Windows refuses. */
  private readonly closed = new Set<string>();
  private readonly drainWaiters: Array<() => void> = [];

  constructor(private readonly options: TranscriptStoreOptions) {}

  /** Write a chunk, or keep it for later while a lock refuses it. */
  append(projectId: string, sessionId: string, chunk: string): void {
    if (this.closed.has(projectId)) return;
    const project = this.projectOf(projectId);
    project.queue.push({ sessionId, chunk });
    project.queuedChars += chunk.length;
    // A write is already waiting, and the chunks before this one go first.
    if (project.writeTimer) this.dropPastCap(project);
    else this.write(projectId, project);
  }

  /** Let go of a project's database, for its deletion. What is queued goes with it. */
  close(projectId: string): void {
    this.closed.add(projectId);
    const project = this.projects.get(projectId);
    if (!project) return;
    this.projects.delete(projectId);
    if (project.writeTimer) clearTimeout(project.writeTimer);
    if (project.connection) closeQuietly(project.connection.db);
    this.settleDrains();
  }

  /** Resolves once nothing waits to be written, retrying sooner until then. */
  drain(): Promise<void> {
    const drained = new Promise<void>((resolve) => this.drainWaiters.push(resolve));
    for (const [projectId, project] of [...this.projects]) {
      if (!project.writeTimer) continue;
      clearTimeout(project.writeTimer);
      project.writeTimer = null;
      this.write(projectId, project);
    }
    this.settleDrains();
    return drained;
  }

  private projectOf(projectId: string): ProjectTranscripts {
    let project = this.projects.get(projectId);
    if (!project) {
      project = { connection: null, queue: [], queuedChars: 0, writeTimer: null, lastLock: null };
      this.projects.set(projectId, project);
    }
    return project;
  }

  /** Write what is queued, oldest first, until it is all written, a lock refuses it or the slice is over. */
  private write(projectId: string, project: ProjectTranscripts): void {
    const sliceEndsAt = performance.now() + WRITE_SLICE_MS;
    let wroteOne = false;
    while (project.queue.length > 0) {
      if (wroteOne && performance.now() >= sliceEndsAt) {
        this.writeLater(projectId, project, 0);
        return;
      }
      let repository: TranscriptRepository;
      try {
        repository = this.repositoryFor(projectId, project);
      } catch (error) {
        // report-ok: onFailed relays the fixed code transcript_open, which main reports. A lock
        // keeps the chunks, and a missing file is a deleted project, whose chunks are dropped.
        if (isLockError(error)) {
          this.retryLater(projectId, project, error);
          return;
        }
        if (fs.existsSync(this.pathOf(projectId))) this.options.onFailed('transcript_open', error);
        project.queue = [];
        project.queuedChars = 0;
        break;
      }
      const [next] = project.queue;
      try {
        timeSyncWork('transcript:flush', () => repository.appendChunk(next.sessionId, next.chunk));
      } catch (error) {
        // report-ok: onFailed relays the fixed code transcript_flush, which main reports, and
        // a lock keeps the chunk.
        if (isLockError(error)) {
          this.retryLater(projectId, project, error);
          return;
        }
        this.options.onFailed('transcript_flush', error);
      }
      this.dropOldest(project);
      wroteOne = true;
    }
    this.settleDrains();
  }

  private repositoryFor(projectId: string, project: ProjectTranscripts): TranscriptRepository {
    if (project.connection) return project.connection.repository;
    const startedAt = performance.now();
    try {
      const db = timeSyncWork('transcript:open', () => this.open(projectId));
      project.connection = { db, repository: new TranscriptRepository(db) };
      return project.connection.repository;
    } finally {
      const elapsedMs = performance.now() - startedAt;
      if (elapsedMs >= SLOW_OPEN_MS) this.options.log(`opening a project database for its transcripts took ${Math.round(elapsedMs)} ms`);
    }
  }

  private open(projectId: string): Database.Database {
    const db = new Database(this.pathOf(projectId), { fileMustExist: true, timeout: BUSY_TIMEOUT_MS });
    try {
      db.pragma('wal_autocheckpoint = 0');
      db.pragma(`journal_size_limit = ${JOURNAL_SIZE_LIMIT_BYTES}`);
      // SQLite reads nothing until a statement needs it. This reads the header, so a file that
      // is no database fails as an open that failed, not as a write.
      db.pragma('user_version');
      return db;
    } catch (error) {
      closeQuietly(db);
      throw error;
    }
  }

  private pathOf(projectId: string): string {
    return path.join(this.options.projectsDir, `${projectId}.db`);
  }

  private retryLater(projectId: string, project: ProjectTranscripts, lock: unknown): void {
    project.lastLock = lock;
    this.dropPastCap(project);
    this.writeLater(projectId, project, this.drainWaiters.length > 0 ? DRAIN_RETRY_MS : LOCK_RETRY_MS);
  }

  private writeLater(projectId: string, project: ProjectTranscripts, delayMs: number): void {
    project.writeTimer = setTimeout(() => {
      project.writeTimer = null;
      this.write(projectId, project);
    }, delayMs);
  }

  private dropPastCap(project: ProjectTranscripts): void {
    if (project.queuedChars <= MAX_QUEUED_CHARS) return;
    while (project.queuedChars > MAX_QUEUED_CHARS && project.queue.length > 1) this.dropOldest(project);
    this.options.onFailed('transcript_flush', project.lastLock);
  }

  private dropOldest(project: ProjectTranscripts): void {
    const oldest = project.queue.shift();
    if (oldest) project.queuedChars -= oldest.chunk.length;
  }

  private settleDrains(): void {
    for (const project of this.projects.values()) if (project.queue.length > 0) return;
    for (const resolve of this.drainWaiters.splice(0)) resolve();
  }
}
