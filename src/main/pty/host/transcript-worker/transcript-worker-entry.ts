/**
 * The pty host's transcript worker: a `worker_threads` Worker inside the
 * `kangentic-pty-host` utility process that opens the project databases and
 * writes the raw transcripts (`transcript-store.ts`). The host's own thread
 * carries every terminal's input and output, and better-sqlite3 is
 * synchronous: the first open of a project's database held that thread for at
 * least 15 s on one Windows computer, and every terminal with it (Sentry
 * DESKTOP-43, `transcript:open`). Here it holds only this thread.
 *
 * It loads one native module, better-sqlite3, which is context-aware and
 * documents worker-thread use, as the retrieval worker's checkpoint thread
 * does. `tests/unit/pty-host-boundary.test.ts` keeps every other one out of
 * its graph, and the afterPack probe (`verifyTranscriptWorkerLoads`) starts it
 * under the packaged Electron and fails the build when no chunk lands.
 *
 * Bundled by esbuild as its own entry (`.vite/build/pty-host-transcript-worker.js`,
 * unpacked in a packaged build) and started by `host-transcript-sink.ts`.
 */

import { parentPort, workerData } from 'node:worker_threads';
import { relaySlowSyncSpans } from '../../../diagnostics/event-loop-lag';
import { toPtyHostError } from '../protocol';
import type { FromTranscriptWorkerMessage, ToTranscriptWorkerMessage, TranscriptWorkerData } from './protocol';
import { TranscriptStore } from './transcript-store';

const port = parentPort;
if (!port) throw new Error('The pty host transcript worker runs only as a worker thread');

const data = workerData as TranscriptWorkerData;
const post = (message: FromTranscriptWorkerMessage): void => port.postMessage(message);

if (data.relaySlowSpans) {
  relaySlowSyncSpans((label, elapsedMs) => post({ type: 'slow-span', label, ms: Math.round(elapsedMs) }));
}

const store = new TranscriptStore({
  projectsDir: data.projectsDir,
  onFailed: (code, error) => post({ type: 'failed', code, error: toPtyHostError(error) }),
  log: (text) => post({ type: 'log', text }),
});

port.on('message', (message: ToTranscriptWorkerMessage) => {
  if (typeof message !== 'object' || message === null) return;
  switch (message.type) {
    case 'append':
      store.append(message.projectId, message.sessionId, message.chunk);
      return;
    case 'close':
      store.close(message.projectId);
      post({ type: 'closed', id: message.id });
      return;
    case 'drain':
      void store.drain().then(() => post({ type: 'drained', id: message.id }));
      return;
  }
});
