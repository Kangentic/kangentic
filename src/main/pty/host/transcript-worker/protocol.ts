/**
 * The messages between the pty host's terminal thread and its transcript
 * worker (`transcript-worker-entry.ts`), the `worker_threads` Worker that
 * opens every project database the host writes raw transcripts to.
 *
 * Every field is plain data: the worker port structured-clones it.
 */

import type { PtyHostError } from '../protocol';

/** What the worker is given when it starts (`workerData`). */
export interface TranscriptWorkerData {
  /** Where the project databases are (`<projectsDir>/<projectId>.db`). */
  projectsDir: string;
  /** Dev builds: relay spans of 16 ms or more, for the lag report. */
  relaySlowSpans: boolean;
}

/** The failures the worker relays, each a `PtyHostHandledErrorCode`. */
export type TranscriptFailureCode = 'transcript_open' | 'transcript_flush';

/** Terminal thread to worker. */
export type ToTranscriptWorkerMessage =
  | { type: 'append'; projectId: string; sessionId: string; chunk: string }
  /** The project is being deleted: let go of its file. Answered with `closed`. */
  | { type: 'close'; id: number; projectId: string }
  /** The app is quitting: answered with `drained` once nothing waits to be written. */
  | { type: 'drain'; id: number };

/** Worker to terminal thread. */
export type FromTranscriptWorkerMessage =
  | { type: 'closed'; id: number }
  | { type: 'drained'; id: number }
  | { type: 'failed'; code: TranscriptFailureCode; error: PtyHostError }
  /** A span of 16 ms or more on the worker's thread (dev builds only). */
  | { type: 'slow-span'; label: string; ms: number }
  /** A line for main's log. */
  | { type: 'log'; text: string };
