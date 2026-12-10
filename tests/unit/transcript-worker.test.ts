/**
 * The pty host's transcript worker (Sentry DESKTOP-43). The first open of a
 * project's database ran on the host's terminal thread, so a lock or a slow
 * disk froze every terminal, for at least 15 s on one Windows computer, and
 * the chunk it was for was lost. The databases are now opened and written on a
 * worker thread (`transcript-worker-entry.ts`), started by
 * `createTranscriptSinkFor`.
 *
 * Most cases run the real thread, bundled by esbuild as the build does, on real
 * WAL databases. The lock is a second connection that holds the whole file.
 *
 * Tier: Unit.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import * as esbuild from 'esbuild';
import Database from 'better-sqlite3';
import { TranscriptWriter } from '../../src/main/pty/buffer/transcript-writer';
import { createTranscriptSinkFor, MAX_WORKER_CRASHES, type TranscriptSinkFor, type TranscriptWorkerHandle } from '../../src/main/pty/host/host-transcript-sink';
import { waitToExit } from '../../src/main/pty/host/shutdown-wait';
import type { ToTranscriptWorkerMessage } from '../../src/main/pty/host/transcript-worker/protocol';
import { LOCK_RETRY_MS, MAX_QUEUED_CHARS, TranscriptStore } from '../../src/main/pty/host/transcript-worker/transcript-store';

const REPO_ROOT = path.resolve(__dirname, '..', '..');
/** Far under the 5 s the old busy timeout held the thread, far over a post to a worker. */
const RETURNS_AT_ONCE_MS = 500;

let directory: string;
let workerPath: string;
let projectsDir: string;
const workers: Worker[] = [];
/** The locks a test still holds, so one that fails while holding one leaves no open file. */
const heldLocks = new Set<() => void>();

beforeAll(async () => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-transcript-worker-'));
  workerPath = path.join(directory, 'pty-host-transcript-worker.js');
  const betterSqlite3 = path.join(REPO_ROOT, 'node_modules', 'better-sqlite3');
  await esbuild.build({
    bundle: true,
    platform: 'node',
    target: 'node24',
    format: 'cjs',
    conditions: ['require'],
    entryPoints: [path.join(REPO_ROOT, 'src/main/pty/host/transcript-worker/transcript-worker-entry.ts')],
    outfile: workerPath,
    logLevel: 'silent',
    // External as in the build, but by absolute path: the bundle sits in a temp
    // folder with no node_modules above it.
    plugins: [{
      name: 'better-sqlite3-from-repo',
      setup(build) {
        build.onResolve({ filter: /^better-sqlite3$/ }, () => ({ path: betterSqlite3, external: true }));
      },
    }],
  });
}, 60_000);

beforeEach(() => {
  projectsDir = fs.mkdtempSync(path.join(directory, 'projects-'));
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  for (const release of heldLocks) release();
  // Their connections go with them, so Windows lets the folder be deleted.
  await Promise.all(workers.splice(0).map((worker) => worker.terminate()));
  vi.restoreAllMocks();
});

afterAll(() => {
  fs.rmSync(directory, { recursive: true, force: true });
});

function databasePath(projectId: string): string {
  return path.join(projectsDir, `${projectId}.db`);
}

/** A project database as main leaves it: migrated, and in WAL mode. */
function createProjectDatabase(projectId: string): void {
  const db = new Database(databasePath(projectId));
  db.pragma('journal_mode = WAL');
  db.exec(`CREATE TABLE session_transcript_chunks (
    session_id TEXT NOT NULL, seq INTEGER NOT NULL, chars INTEGER NOT NULL, bytes INTEGER NOT NULL,
    created_at TEXT NOT NULL, text TEXT NOT NULL, PRIMARY KEY (session_id, seq)
  )`);
  db.close();
}

/** Hold the whole database, so any other connection's open has to wait. Returns the release. */
function lockDatabase(projectId: string): () => void {
  const holder = new Database(databasePath(projectId));
  holder.pragma('locking_mode = EXCLUSIVE');
  holder.exec('BEGIN IMMEDIATE; CREATE TABLE held (value TEXT)');
  const release = (): void => {
    if (!heldLocks.delete(release)) return;
    holder.exec('ROLLBACK');
    holder.close();
  };
  heldLocks.add(release);
  return release;
}

function writtenChunks(projectId: string): string[] {
  const reader = new Database(databasePath(projectId));
  try {
    return (reader.prepare('SELECT text FROM session_transcript_chunks ORDER BY session_id, seq').all() as Array<{ text: string }>).map((row) => row.text);
  } finally {
    reader.close();
  }
}

function startSinks(report = vi.fn()): { sinkFor: TranscriptSinkFor; report: ReturnType<typeof vi.fn> } {
  const sinkFor = createTranscriptSinkFor({ report }, {
    projectsDir,
    createWorker: (data): TranscriptWorkerHandle => {
      const worker = new Worker(workerPath, { workerData: data });
      workers.push(worker);
      return worker;
    },
  });
  return { sinkFor, report };
}

describe('the transcript worker on a real database', { timeout: 30_000 }, () => {
  // Red on 0.72.0's host sink: the flush held the thread for 5,492 ms, the chunk was gone, and
  // the open's SQLITE_BUSY was reported.
  it('returns from a flush at once while the database is locked, and writes the chunk after', async () => {
    createProjectDatabase('project-a');
    const release = lockDatabase('project-a');
    const { sinkFor, report } = startSinks();
    const writer = new TranscriptWriter(() => 'project-a', sinkFor);

    writer.onData('session-1', 'hello from the terminal\n');
    const startedAt = performance.now();
    writer.flush('session-1');
    expect(performance.now() - startedAt).toBeLessThan(RETURNS_AT_ONCE_MS);

    // Long enough for the worker to have met the lock, and for a chunk it dropped to be gone.
    await new Promise((resolve) => setTimeout(resolve, 600));
    release();

    await expect.poll(() => writtenChunks('project-a'), { timeout: 10_000 }).toEqual(['hello from the terminal\n']);
    expect(report).not.toHaveBeenCalled();
  });

  it('keeps every chunk a lock refuses, in order', async () => {
    createProjectDatabase('project-a');
    const release = lockDatabase('project-a');
    const { sinkFor } = startSinks();
    const chunks = ['one', 'two', 'three', 'four'];
    for (const chunk of chunks) sinkFor('project-a')?.appendChunk('session-1', chunk);
    await new Promise((resolve) => setTimeout(resolve, 300));
    release();

    await sinkFor.drain();

    expect(writtenChunks('project-a')).toEqual(chunks);
  });

  it('does not hold one project\'s chunks behind another\'s lock', async () => {
    createProjectDatabase('project-locked');
    createProjectDatabase('project-free');
    const release = lockDatabase('project-locked');
    try {
      const { sinkFor } = startSinks();
      sinkFor('project-locked')?.appendChunk('session-1', 'waits');
      sinkFor('project-free')?.appendChunk('session-2', 'lands');

      await expect.poll(() => writtenChunks('project-free'), { timeout: 10_000 }).toEqual(['lands']);
    } finally {
      release();
    }
  });

  it('creates no file for a project that was deleted, and reports nothing', async () => {
    const { sinkFor, report } = startSinks();

    sinkFor('project-deleted')?.appendChunk('session-1', 'late');
    await sinkFor.drain();

    expect(fs.readdirSync(projectsDir)).toEqual([]);
    expect(report).not.toHaveBeenCalled();
  });

  it('lets go of a closed project\'s file and never opens it again', async () => {
    createProjectDatabase('project-a');
    const { sinkFor } = startSinks();
    sinkFor('project-a')?.appendChunk('session-1', 'before');
    await sinkFor.drain();
    // SQLite deletes the WAL when the last connection closes, so the worker's is open now and
    // closed below. That holds on every OS, where the delete proves it only on Windows.
    expect(fs.existsSync(`${databasePath('project-a')}-wal`)).toBe(true);

    await sinkFor.closeProject('project-a');
    expect(fs.existsSync(`${databasePath('project-a')}-wal`)).toBe(false);

    // The race a late exit makes: after the close, before main unlinks the file.
    sinkFor('project-a')?.appendChunk('session-1', 'late');
    await sinkFor.drain();
    expect(writtenChunks('project-a')).toEqual(['before']);
    fs.rmSync(databasePath('project-a'));
    sinkFor('project-a')?.appendChunk('session-1', 'later');
    await sinkFor.drain();
    expect(fs.readdirSync(projectsDir)).toEqual([]);
  });

  it('answers a close while the database is locked, dropping what was queued', async () => {
    createProjectDatabase('project-a');
    const release = lockDatabase('project-a');
    const { sinkFor } = startSinks();
    sinkFor('project-a')?.appendChunk('session-1', 'queued');

    await sinkFor.closeProject('project-a');
    release();
    await sinkFor.drain();

    expect(writtenChunks('project-a')).toEqual([]);
  });

  it('relays transcript_open for a file that is no database', async () => {
    fs.writeFileSync(databasePath('project-a'), 'this is not a database\n'.repeat(64));
    const { sinkFor, report } = startSinks();

    sinkFor('project-a')?.appendChunk('session-1', 'lost');
    await sinkFor.drain();

    expect(report).toHaveBeenCalledWith('transcript_open', expect.objectContaining({ name: 'SqliteError', code: 'SQLITE_NOTADB' }));
  });

  it('writes the last chunk before the host exits with the app', async () => {
    createProjectDatabase('project-a');
    const { sinkFor } = startSinks();
    const writer = new TranscriptWriter(() => 'project-a', sinkFor);
    let liveChildCount = 1;
    // A shell that exits after the shutdown began, whose exit flushes its last output.
    setTimeout(() => {
      writer.onData('session-1', 'the last line\n');
      writer.finalizeAll();
      liveChildCount = 0;
    }, 100);

    await waitToExit({ waitMs: 10_000, liveChildCount: () => liveChildCount, drainTranscripts: () => sinkFor.drain() });

    expect(writtenChunks('project-a')).toEqual(['the last line\n']);
  });

  it('keeps the host\'s exit inside its bound when the database stays locked', async () => {
    createProjectDatabase('project-a');
    const release = lockDatabase('project-a');
    try {
      const { sinkFor } = startSinks();
      sinkFor('project-a')?.appendChunk('session-1', 'stuck');
      const startedAt = performance.now();

      await waitToExit({ waitMs: 700, liveChildCount: () => 0, drainTranscripts: () => sinkFor.drain() });

      const waitedMs = performance.now() - startedAt;
      // It did wait for the chunk, and not past its bound.
      expect(waitedMs).toBeGreaterThan(500);
      expect(waitedMs).toBeLessThan(3_000);
    } finally {
      release();
    }
  });
});

describe('waitToExit', () => {
  it('exits at its bound with a child still running, and asks for no drain', async () => {
    const drainTranscripts = vi.fn(() => Promise.resolve());
    await waitToExit({ waitMs: 60, liveChildCount: () => 1, drainTranscripts });
    expect(drainTranscripts).not.toHaveBeenCalled();
  });
});

describe('TranscriptStore under a lock that never ends', () => {
  it('caps the text it holds, keeps the newest, and reports the loss as transcript_flush', async () => {
    createProjectDatabase('project-a');
    const release = lockDatabase('project-a');
    const onFailed = vi.fn();
    const store = new TranscriptStore({ projectsDir, onFailed, log: vi.fn() });
    const piece = 'x'.repeat(MAX_QUEUED_CHARS / 4);
    for (let index = 0; index < 6; index += 1) store.append('project-a', 'session-1', `${index}${piece}`);
    release();
    await store.drain();
    store.close('project-a');

    expect(writtenChunks('project-a').map((chunk) => chunk[0])).toEqual(['3', '4', '5']);
    expect(onFailed).toHaveBeenCalledWith('transcript_flush', expect.objectContaining({ code: expect.stringMatching(/^SQLITE_BUSY/) }));
  });
});

/** A worker stand-in the test ends by hand. */
interface FakeWorker extends EventEmitter {
  posted: ToTranscriptWorkerMessage[];
  postMessage(message: ToTranscriptWorkerMessage): void;
  unref(): void;
}

function fakeWorker(): FakeWorker {
  const worker = new EventEmitter() as FakeWorker;
  worker.posted = [];
  worker.postMessage = (message) => { worker.posted.push(message); };
  worker.unref = () => undefined;
  return worker;
}

describe('createTranscriptSinkFor when its worker fails', () => {
  it('starts it again until it has died too often, then writes on this thread and says so once', async () => {
    createProjectDatabase('project-a');
    const started: FakeWorker[] = [];
    const report = vi.fn();
    const sinkFor = createTranscriptSinkFor({ report }, {
      projectsDir,
      createWorker: () => {
        started.push(fakeWorker());
        return started[started.length - 1];
      },
    });

    for (let crash = 1; crash <= MAX_WORKER_CRASHES; crash += 1) {
      expect(report).not.toHaveBeenCalled();
      sinkFor('project-a')?.appendChunk('session-1', `lost ${crash}`);
      expect(started).toHaveLength(crash);
      started[crash - 1].emit('exit', 1);
    }
    expect(report.mock.calls).toEqual([['transcript_worker_fallback', expect.objectContaining({ name: 'TranscriptWorkerExitedError' })]]);

    sinkFor('project-a')?.appendChunk('session-1', 'kept');
    await sinkFor.drain();
    await sinkFor.closeProject('project-a');

    expect(started).toHaveLength(MAX_WORKER_CRASHES);
    expect(writtenChunks('project-a')).toEqual(['kept']);
  });

  it('settles a close and a drain its worker died holding, only once the thread has ended', async () => {
    const worker = fakeWorker();
    const sinkFor = createTranscriptSinkFor({ report: vi.fn() }, { projectsDir, createWorker: () => worker });
    sinkFor('project-a')?.appendChunk('session-1', 'chunk');
    const settled: string[] = [];
    const closing = sinkFor.closeProject('project-a').then(() => settled.push('closed'));
    const draining = sinkFor.drain().then(() => settled.push('drained'));
    expect(worker.posted.map((message) => message.type)).toEqual(['append', 'close', 'drain']);

    // Its connections are still open here: Node ends the thread after this, and says so with `exit`.
    worker.emit('error', new Error('thread crashed'));
    await new Promise((resolve) => setImmediate(resolve));
    expect(settled).toEqual([]);

    worker.emit('exit', 1);
    await Promise.all([closing, draining]);
    expect(settled).toEqual(['closed', 'drained']);
  });

  it('writes nothing for a closed project after its worker exits, and starts a new worker for another', () => {
    const started: FakeWorker[] = [];
    const sinkFor = createTranscriptSinkFor({ report: vi.fn() }, {
      projectsDir,
      createWorker: () => {
        started.push(fakeWorker());
        return started[started.length - 1];
      },
    });
    sinkFor('p')?.appendChunk('session-1', 'before');
    void sinkFor.closeProject('p');
    started[0].emit('exit', 0);
    expect(started).toHaveLength(1);

    // The worker is gone, so only the sink's own record of the close keeps this chunk out.
    sinkFor('p')?.appendChunk('session-1', 'late');
    expect(started).toHaveLength(1);
    expect(started[0].posted.map((message) => message.type)).toEqual(['append', 'close']);

    sinkFor('q')?.appendChunk('session-2', 'other');
    expect(started).toHaveLength(2);
    expect(started[1].posted).toEqual([{ type: 'append', projectId: 'q', sessionId: 'session-2', chunk: 'other' }]);
  });
});

describe('createTranscriptSinkFor relaying what its worker says', () => {
  it('hands a slow span to onSlowSpan with the worker\'s label, and a log line to console.warn', () => {
    const worker = fakeWorker();
    const onSlowSpan = vi.fn();
    const sinkFor = createTranscriptSinkFor({ report: vi.fn() }, { projectsDir, createWorker: () => worker, onSlowSpan });
    sinkFor('project-a')?.appendChunk('session-1', 'chunk');

    worker.emit('message', { type: 'slow-span', label: 'transcript:open', ms: 42 });
    worker.emit('message', { type: 'log', text: 'opening took a while' });

    expect(onSlowSpan).toHaveBeenCalledExactlyOnceWith('transcript-worker:transcript:open', 42);
    expect(console.warn).toHaveBeenCalledWith('[pty-host] opening took a while');
  });

  it('asks its worker to relay slow spans only when onSlowSpan is given', () => {
    const requests: boolean[] = [];
    const createWorker = (data: { relaySlowSpans: boolean }): FakeWorker => {
      requests.push(data.relaySlowSpans);
      return fakeWorker();
    };
    createTranscriptSinkFor({ report: vi.fn() }, { projectsDir, createWorker, onSlowSpan: vi.fn() })('project-a')?.appendChunk('session-1', 'chunk');
    createTranscriptSinkFor({ report: vi.fn() }, { projectsDir, createWorker })('project-a')?.appendChunk('session-1', 'chunk');

    expect(requests).toEqual([true, false]);
  });
});

describe('TranscriptStore timing and failures', () => {
  it('drops a chunk whose write fails for a reason that is no lock, reports it, and moves on', async () => {
    // A database with no transcript table: every insert fails, and no lock is involved.
    const db = new Database(databasePath('project-a'));
    db.pragma('journal_mode = WAL');
    db.close();
    const onFailed = vi.fn();
    const store = new TranscriptStore({ projectsDir, onFailed, log: vi.fn() });
    try {
      store.append('project-a', 'session-1', 'one');
      store.append('project-a', 'session-1', 'two');

      // Each was tried at once and dropped. A lock-style retry would have kept both for a timer.
      expect(onFailed.mock.calls.map(([code]) => code)).toEqual(['transcript_flush', 'transcript_flush']);
      const outcome = await Promise.race([
        store.drain().then(() => 'drained'),
        new Promise((resolve) => setTimeout(resolve, 2_000, 'stuck')),
      ]);
      expect(outcome).toBe('drained');
    } finally {
      store.close('project-a');
    }
  });

  it('retries a locked chunk soon once a drain is asked for, not after the usual wait', async () => {
    createProjectDatabase('project-a');
    const release = lockDatabase('project-a');
    const store = new TranscriptStore({ projectsDir, onFailed: vi.fn(), log: vi.fn() });
    try {
      // The lock refuses it, and it waits for the usual retry.
      store.append('project-a', 'session-1', 'held back');
      const startedAt = performance.now();
      const drained = store.drain();
      release();
      await drained;

      expect(writtenChunks('project-a')).toEqual(['held back']);
      // A drain retries after 100 ms, so even a loaded machine is done before the usual retry.
      expect(performance.now() - startedAt).toBeLessThan(LOCK_RETRY_MS);
    } finally {
      release();
      store.close('project-a');
    }
  });

  it('writes a backlog a lock held back in slices, in order, with a later chunk after it', async () => {
    createProjectDatabase('project-a');
    const release = lockDatabase('project-a');
    const store = new TranscriptStore({ projectsDir, onFailed: vi.fn(), log: vi.fn() });
    try {
      for (const chunk of ['one', 'two', 'three', 'four']) store.append('project-a', 'session-1', chunk);
      release();
      // Every read of the clock is 1 s past the last, so each slice is over after one chunk.
      let nowMs = 0;
      vi.spyOn(performance, 'now').mockImplementation(() => (nowMs += 1_000));

      const drained = store.drain();
      // The first turn wrote one chunk and gave the thread back.
      expect(writtenChunks('project-a')).toEqual(['one']);

      // It lands behind the three waiting, not in front of them.
      store.append('project-a', 'session-1', 'five');
      await drained;

      expect(writtenChunks('project-a')).toEqual(['one', 'two', 'three', 'four', 'five']);
    } finally {
      release();
      store.close('project-a');
    }
  });
});
