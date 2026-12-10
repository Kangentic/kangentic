/**
 * Where the pty host's raw transcript chunks go (`TranscriptWriter`): to the
 * transcript worker's thread (`transcript-worker/transcript-worker-entry.ts`),
 * never to a database on the host's own, which carries every terminal's input
 * and output. A project database's first open there froze every terminal for at
 * least 15 s (Sentry DESKTOP-43), so `appendChunk` posts the chunk and returns.
 * Posting 64K characters to a thread measured 0.09 to 0.14 ms at p50.
 *
 * - The worker starts at the first chunk. One that dies is started again on the
 *   next use, and what it had queued is lost: sending it again could write a
 *   chunk twice. Past `MAX_WORKER_CRASHES`, or if it cannot start at all, the
 *   same store runs on this thread, where each locked project holds the
 *   terminals for at most its 100 ms busy timeout a second.
 * - A chunk for a project closed for deletion goes nowhere, so nothing opens
 *   the file again before main unlinks it.
 * - What the worker relays as `transcript_open` or `transcript_flush` goes to
 *   main through `HostHandledErrors`, as does the fallback
 *   (`transcript_worker_fallback`).
 *
 * Its own module so a unit test can run it: `pty-host-entry.ts` reads
 * `process.parentPort` when it loads. Host-safe: no `electron`, no analytics.
 */

import type { TranscriptSink } from '../buffer/transcript-writer';
import type { HostHandledErrors } from './host-handled-error';
import { fromPtyHostError } from './protocol';
import type { FromTranscriptWorkerMessage, ToTranscriptWorkerMessage, TranscriptWorkerData } from './transcript-worker/protocol';
import { TranscriptStore } from './transcript-worker/transcript-store';

/** Worker deaths after which the chunks are written on this thread. */
export const MAX_WORKER_CRASHES = 3;

/** The part of a `worker_threads` Worker the sink uses, so a test can stand one in. */
export interface TranscriptWorkerHandle {
  postMessage(message: ToTranscriptWorkerMessage): void;
  on(event: 'message', listener: (message: FromTranscriptWorkerMessage) => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'exit', listener: (exitCode: number) => void): unknown;
  unref(): void;
}

export interface HostTranscriptSinkOptions {
  projectsDir: string;
  /** Starts the worker. Throws when it cannot (main named no bundle). */
  createWorker(data: TranscriptWorkerData): TranscriptWorkerHandle;
  /** Dev builds: a span of 16 ms or more on the worker's thread, labelled `transcript-worker:<label>`. */
  onSlowSpan?: (label: string, ms: number) => void;
}

/** A project's sink, and what the host needs of all of them. */
export interface TranscriptSinkFor {
  (projectId: string): TranscriptSink | null;
  /** Let go of a project's database before main deletes it, and never open it again this run. */
  closeProject(projectId: string): Promise<void>;
  /** Resolves once every chunk handed over is written, or the worker holding it is gone. */
  drain(): Promise<void>;
}

class HostTranscripts {
  private worker: TranscriptWorkerHandle | null = null;
  private crashes = 0;
  private fallback: TranscriptStore | null = null;
  private nextId = 1;
  /** The closes and drains the worker has yet to answer. */
  private readonly pending = new Map<number, () => void>();
  /** Kept here as well as in the store, since a worker started after a crash knows of no close. */
  private readonly closed = new Set<string>();

  constructor(
    private readonly handledErrors: Pick<HostHandledErrors, 'report'>,
    private readonly options: HostTranscriptSinkOptions,
  ) {}

  append(projectId: string, sessionId: string, chunk: string): void {
    if (this.closed.has(projectId)) return;
    const worker = this.ensureWorker();
    if (worker) this.send(worker, { type: 'append', projectId, sessionId, chunk });
    else this.ensureFallback().append(projectId, sessionId, chunk);
  }

  async closeProject(projectId: string): Promise<void> {
    this.closed.add(projectId);
    this.fallback?.close(projectId);
    const worker = this.worker;
    if (worker) await this.ask(worker, (id) => ({ type: 'close', id, projectId }));
  }

  async drain(): Promise<void> {
    const worker = this.worker;
    await Promise.all([
      this.fallback?.drain(),
      worker ? this.ask(worker, (id) => ({ type: 'drain', id })) : undefined,
    ]);
  }

  /** Post a request and wait for its answer, or for the worker's end, which lets go of every file. */
  private ask(worker: TranscriptWorkerHandle, message: (id: number) => ToTranscriptWorkerMessage): Promise<void> {
    const id = this.nextId++;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      this.send(worker, message(id));
    });
  }

  private send(worker: TranscriptWorkerHandle, message: ToTranscriptWorkerMessage): void {
    try {
      worker.postMessage(message);
    } catch {
      // report-ok: the worker is exiting, and onWorkerExit settles every request it held.
    }
  }

  private ensureFallback(): TranscriptStore {
    this.fallback ??= new TranscriptStore({
      projectsDir: this.options.projectsDir,
      onFailed: (code, error) => this.handledErrors.report(code, error),
      // breadcrumb-ok: the store's one message is a fixed sentence and a rounded duration.
      log: (text) => console.warn(`[pty-host] ${text}`),
    });
    return this.fallback;
  }

  /** The running worker, starting one if none runs; null once this thread writes the chunks itself. */
  private ensureWorker(): TranscriptWorkerHandle | null {
    if (this.worker) return this.worker;
    if (this.crashes >= MAX_WORKER_CRASHES) return null;
    let worker: TranscriptWorkerHandle;
    try {
      worker = this.options.createWorker({
        projectsDir: this.options.projectsDir,
        relaySlowSpans: this.options.onSlowSpan !== undefined,
      });
    } catch (error) {
      // report-ok: the fixed code transcript_worker_fallback is relayed here, which main
      // reports. A missing bundle does not come back on a retry.
      this.crashes = MAX_WORKER_CRASHES;
      console.warn('[pty-host] the transcript worker could not start; transcripts are written on the terminal thread:', error instanceof Error ? error.message : String(error));
      this.handledErrors.report('transcript_worker_fallback', error);
      return null;
    }
    // The host exits on its own schedule (its shutdown), never held open by this.
    worker.unref();
    worker.on('message', (message) => this.onWorkerMessage(message));
    worker.on('error', (error) => {
      console.warn('[pty-host] the transcript worker failed:', error.message);
    });
    worker.on('exit', (exitCode) => this.onWorkerExit(exitCode));
    this.worker = worker;
    return worker;
  }

  private onWorkerMessage(message: FromTranscriptWorkerMessage): void {
    switch (message.type) {
      case 'closed':
      case 'drained': {
        const resolve = this.pending.get(message.id);
        this.pending.delete(message.id);
        resolve?.();
        return;
      }
      case 'failed':
        this.handledErrors.report(message.code, fromPtyHostError(message.error));
        return;
      case 'slow-span':
        this.options.onSlowSpan?.(`transcript-worker:${message.label}`, message.ms);
        return;
      case 'log':
        // breadcrumb-ok: the same fixed sentence and rounded duration, relayed from the worker.
        console.warn(`[pty-host] ${message.text}`);
        return;
      default: {
        const unknownMessage: never = message;
        console.warn('[pty-host] unknown transcript worker message:', unknownMessage);
      }
    }
  }

  private onWorkerExit(exitCode: number): void {
    this.worker = null;
    this.crashes += 1;
    const gaveUp = this.crashes >= MAX_WORKER_CRASHES;
    console.warn(`[pty-host] the transcript worker exited (code ${exitCode}); ${gaveUp ? 'transcripts are written on the terminal thread from now on' : 'it starts again on the next use'}`);
    if (gaveUp) {
      const exited = new Error(`The transcript worker exited with code ${exitCode}`);
      exited.name = 'TranscriptWorkerExitedError';
      this.handledErrors.report('transcript_worker_fallback', exited);
    }
    // The thread took its connections with it, so a close is done and a drain has nothing left.
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const resolve of waiting) resolve();
  }
}

export function createTranscriptSinkFor(
  handledErrors: Pick<HostHandledErrors, 'report'>,
  options: HostTranscriptSinkOptions,
): TranscriptSinkFor {
  const transcripts = new HostTranscripts(handledErrors, options);
  const sinkFor = (projectId: string): TranscriptSink => ({
    appendChunk: (sessionId, chunk) => transcripts.append(projectId, sessionId, chunk),
  });
  return Object.assign(sinkFor, {
    closeProject: (projectId: string) => transcripts.closeProject(projectId),
    drain: () => transcripts.drain(),
  });
}
