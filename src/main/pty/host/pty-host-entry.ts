/**
 * The pty host: the `kangentic-pty-host` Electron utility process that owns
 * every node-pty instance, so PTY output never crosses the main process's
 * event loop (VS Code runs its terminals the same way). The work itself is in
 * `pty-host-core.ts`; this file adds the message loop, the two worker threads
 * the host starts (its child processes, and its raw transcripts' databases),
 * the event-loop watchdog (`utility-process/event-loop-watchdog.ts`), and the
 * dev-only relays.
 *
 * Bundled by esbuild as its own entry (`.vite/build/pty-host.js`) and forked
 * from the unpacked tree, so node-pty and better-sqlite3 load from real
 * directories. Kept free of `electron`'s main-only modules, analytics and
 * Sentry by `tests/unit/pty-host-boundary.test.ts`.
 */

import { format } from 'node:util';
import { Worker } from 'node:worker_threads';
import { agentRegistry } from '../../agent/agent-registry';
import {
  isBlockRecord,
  relaySlowSyncSpans,
  setLagRecordSink,
  startEventLoopLagMonitor,
} from '../../diagnostics/event-loop-lag';
import { startEventLoopWatchdog } from '../../utility-process/event-loop-watchdog';
import { setTerminalTraceRelay } from '../terminal-trace';
import { skipConsoleListHelper } from '../spawn/conpty-console-list';
import { loadWin32OrphanApi } from '../process-tag/win32-reader';
import { createTaggedProcessReader } from '../process-tag/reader-factory';
import { PtyHostCore } from './pty-host-core';
import { createAppNapActivity, importKoffiForAppNap } from '../../platform/app-nap-activity';
import { HostHandledErrors } from './host-handled-error';
import { createTranscriptSinkFor, type TranscriptSinkFor, type TranscriptWorkerHandle } from './host-transcript-sink';
import { waitToExit } from './shutdown-wait';
import { HostRouter } from '../../remote/host-router';
import { HostProcessTable } from './host-process-table';
import { setMainExecutable } from './host-exec';
import { runToolThrough, type SpawnServiceHooks } from './host-spawn-service';
import { WorkerSpawnService, relayWorkerSpan, type SpawnWorkerHandle } from './worker-spawn-service';
import { toPtyHostError, type FromPtyHostMessage, type PtyHostInitMessage, type PtyHostRequest, type ToPtyHostMessage } from './protocol';

// This process forks node-pty's Windows kill helper too, under the same
// RunAsNode fuse as main: without this a packaged build boots a second
// Kangentic.exe on every kill (see conpty-console-list.ts).
skipConsoleListHelper();

/** How long the host merges "output happened" events per session: a flood
 *  costs main a few messages a second instead of one per chunk. */
const COALESCE_MS = 250;
/** After a shutdown, how long to wait for the PTYs' exit callbacks before
 *  exiting anyway, when main names no bound. An exit callback that lands after
 *  Node has stopped crashes the process (Sentry DESKTOP-C), so the host waits
 *  for them first. Main normally sends the bound: its quit drain's deadline
 *  less a margin, so this process is gone before main stops waiting for it. */
const DEFAULT_SHUTDOWN_EXIT_WAIT_MS = 1300;
const MAX_SHUTDOWN_EXIT_WAIT_MS = 10_000;

const parentPort = process.parentPort;

function post(message: FromPtyHostMessage): void {
  parentPort.postMessage(message);
}

// The host's stdout is not captured and its stderr is kept for crash reports,
// so what it logs goes to main's log as messages. An error still writes to
// stderr too, where a crash report reads it.
for (const level of ['log', 'info', 'warn', 'error'] as const) {
  const original = console[level].bind(console);
  console[level] = (...args: unknown[]) => {
    try {
      post({ type: 'log', level, text: format(...args) });
    } catch {
      // report-ok: the port to main is gone because the host is exiting, so a log
      // line has nowhere to go.
    }
    if (level === 'error') original(...args);
  };
}

/** How long an uncaught throw waits for its report to leave before the host exits. */
const UNCAUGHT_REPORT_GRACE_MS = 100;

// A throw nothing caught (a command's handler, an output detector) ends the host,
// which ends every terminal. Main sees only the exit code, so the stack goes to it
// first, as a `handledError` it reports (`pty-host-report.ts`). The host still
// exits, as it did before the hook, after a short wait for the message to leave.
process.on('uncaughtException', (error) => {
  try {
    post({ type: 'handledError', code: 'uncaught', error: toPtyHostError(error) });
  } catch {
    // report-ok: the port to main is gone, so there is nowhere to report, and the host exits.
  }
  console.error('[pty-host] uncaught exception; the host exits:', error);
  setTimeout(() => process.exit(1), UNCAUGHT_REPORT_GRACE_MS);
});

/**
 * What every message from main goes to. The router sends a PTY or session that lives on an SSH host
 * to the link hub it holds (#913) and everything else to the core, so a remote terminal shares each
 * renderer's one port with the local ones.
 */
let router: HostRouter | null = null;
/** Set with the router. The shutdown waits for what it still has to write. */
let transcriptSinkFor: TranscriptSinkFor | null = null;

/**
 * Every child process this host starts runs on the spawn worker's thread, never
 * on this one, which carries every terminal's input and output: on Windows a
 * process start holds its thread for the whole CreateProcess, 190 to 454 ms a
 * git start under heavy disk IO (2026-10-25).
 */
function createSpawnService(message: PtyHostInitMessage, hooks: SpawnServiceHooks): WorkerSpawnService {
  return new WorkerSpawnService({
    ...hooks,
    mainExecutable: message.mainExecutable,
    createWorker: (data): SpawnWorkerHandle => {
      if (!message.spawnWorkerPath) throw new Error('main named no spawn worker');
      return new Worker(message.spawnWorkerPath, { workerData: data });
    },
    onSlowSpan: __KANGENTIC_DEV__
      ? relayWorkerSpan((label, ms) => post({ type: 'slow-span', label, ms: Math.round(ms) }))
      : undefined,
  });
}

/**
 * The raw transcripts' chunks go to the transcript worker's thread, never to a
 * database on this one: the first open of a project's database held it for at
 * least 15 s, and every terminal with it (Sentry DESKTOP-43).
 */
function createTranscriptSinks(message: PtyHostInitMessage): TranscriptSinkFor {
  return createTranscriptSinkFor(new HostHandledErrors(post), {
    projectsDir: message.projectsDir,
    createWorker: (data): TranscriptWorkerHandle => {
      if (!message.transcriptWorkerPath) throw new Error('main named no transcript worker');
      return new Worker(message.transcriptWorkerPath, { workerData: data });
    },
    onSlowSpan: __KANGENTIC_DEV__
      ? relayWorkerSpan((label, ms) => post({ type: 'slow-span', label, ms: Math.round(ms) }))
      : undefined,
  });
}

function initialize(message: PtyHostInitMessage): void {
  // First, so a startup that hangs is named too, in production as well as dev.
  // A heartbeat stall report reads the line it writes from this host's stderr
  // (Sentry DESKTOP-43), and every `timeSyncWork` span here (`pty:spawn`,
  // `pty:data`, `pty:headless-parse`) names the step.
  startEventLoopWatchdog({ prefix: '[pty-host]' });
  setMainExecutable(message.mainExecutable);
  const transcripts = createTranscriptSinks(message);
  transcriptSinkFor = transcripts;
  let spawnService: WorkerSpawnService | null = null;
  const spawnServiceOf = (): WorkerSpawnService => {
    if (!spawnService) throw new Error('The pty host spawn service is not created yet');
    return spawnService;
  };
  /** POSIX: `ps` per call on the spawn worker (no child kept); unused on Windows. */
  const preKillProcessTable = new HostProcessTable({ createFallbackProbe: () => spawnServiceOf().processTableProbe() });
  const core = new PtyHostCore({
    emit: post,
    resolveAgent: (_sessionId, agentName) => (agentName ? agentRegistry.get(agentName) : undefined),
    transcriptSinkFor: transcripts,
    closeProject: (projectId) => transcripts.closeProject(projectId),
    coalesceMs: COALESCE_MS,
    createSpawnService: (hooks) => {
      spawnService = createSpawnService(message, hooks);
      return spawnService;
    },
    // macOS runs `lsappinfo` during a reap; it starts on the spawn worker too.
    createTaggedProcessReader: () => createTaggedProcessReader(process.platform, { runTool: runToolThrough(spawnServiceOf()) }),
    loadOrphanApi: () => loadWin32OrphanApi(),
    // macOS: this host's own App Nap opt-out while an agent works. koffi loads
    // here on darwin only, at the first begin or main's self-check.
    createAppNapActivity: (reporter, onStateChange) => createAppNapActivity({ platform: process.platform, loadKoffi: importKoffiForAppNap, reporter, onStateChange }),
    // POSIX only (the core ignores it on Windows): the shell's descendants
    // before a kill, for a reap's agent-exit wait (`exited-root-wait.ts`).
    listProcessesBeforeKill: () => preKillProcessTable.list(),
    onBatchStarted: (method) => post({ type: 'batch-started', method }),
  });
  router = new HostRouter({ core, emit: post, log: (line) => console.log(line) });
  if (__KANGENTIC_DEV__) {
    relaySlowSyncSpans((label, elapsedMs) => post({ type: 'slow-span', label, ms: Math.round(elapsedMs) }));
    setTerminalTraceRelay((sessionId, event, detail, ts) => post({ type: 'trace', sessionId, event, detail, ts }));
    // The host's own stall record (lag sampler, 1 ms delay histogram, GC), read
    // through `devLagReport`. The spans above only name wrapped work; this
    // catches a stall in anything else, the headless parse included.
    startEventLoopLagMonitor();
    // A stall here, and a delay window that held a block, also go to main as
    // they happen, where the lag journal keeps them past a restart. Spans
    // already travel as `slow-span`, and a quiet window says nothing.
    setLagRecordSink((record) => {
      if (isBlockRecord(record)) post({ type: 'lag-record', record });
    });
  }
  post({ type: 'ready' });
}

async function dispatchRequest(message: PtyHostRequest): Promise<void> {
  if (!router) {
    post({ type: 'reply', id: message.id, ok: false, error: { message: 'The pty host is not initialized' } });
    return;
  }
  try {
    const result = await router.handleRequest(message.method, message.params);
    post({ type: 'reply', id: message.id, ok: true, result });
  } catch (error) {
    // report-ok: sent back as the request's reply, and main's transport rejects the
    // waiting request with it, for its caller to handle.
    post({ type: 'reply', id: message.id, ok: false, error: toPtyHostError(error) });
  }
}

/**
 * The app is quitting: flush the transcripts and exit once every PTY's exit
 * callback has run (main posts the kills), so none is dispatched after Node
 * stops, and every chunk is written (`shutdown-wait.ts`).
 */
function shutdown(exitWaitMs: number | undefined): void {
  const hostRouter = router;
  if (!hostRouter) process.exit(0);
  const waitMs = typeof exitWaitMs === 'number' && Number.isFinite(exitWaitMs)
    ? Math.max(0, Math.min(MAX_SHUTDOWN_EXIT_WAIT_MS, exitWaitMs))
    : DEFAULT_SHUTDOWN_EXIT_WAIT_MS;
  // The links let go of their hosts at once; the agents there keep running (#913).
  hostRouter.beginShutdown();
  void waitToExit({
    waitMs,
    liveChildCount: () => hostRouter.liveChildCount,
    drainTranscripts: () => transcriptSinkFor?.drain() ?? Promise.resolve(),
  }).then(() => process.exit(0));
}

parentPort.on('message', (event: Electron.MessageEvent) => {
  const message = event.data as ToPtyHostMessage;
  // A malformed payload is ignored, never thrown inside the handler.
  if (typeof message !== 'object' || message === null) return;
  switch (message.type) {
    case 'init':
      initialize(message);
      return;
    case 'request':
      void dispatchRequest(message);
      return;
    case 'shutdown':
      shutdown(message.exitWaitMs);
      return;
    case 'attachRendererPort': {
      // A renderer's own port: its keystrokes and output skip main entirely.
      const port = event.ports[0];
      if (port) router?.attachRendererPort(message.rendererId, port);
      return;
    }
    default:
      router?.handleCommand(message);
  }
});
