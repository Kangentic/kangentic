import path from 'node:path';
import { app, utilityProcess, type UtilityProcess } from 'electron';
import { UtilityRestartPolicy } from '../../utility-process/restart-policy';
import { StderrTail, UTILITY_PROCESS_STDIO, captureWorkerStderr } from '../../utility-process/stderr-tail';
import { unpacked } from '../../utility-process/paths';
import { gitWorktreeReporter } from '../git-worktree-report';
import type { LineCountEntry, LineCountHandledError } from './line-count-worker';

/** Per-request timeout. The worker bounds each file's read to
 *  LARGE_FILE_CAP_BYTES (count-lines.ts), so no one file can hold a batch, but
 *  a batch's time still grows with its file count: 150,000 small files took
 *  about 5 s from a warm disk cache. Past the timeout main counts inline, and
 *  the worker is stopped so its batch does not go on beside main's. */
const DEFAULT_TIMEOUT_MS = 15_000;
/** Kill the worker after this long idle. Unlike the embedding worker, this
 *  process holds no expensive warm state (no loaded model) - a short idle
 *  window still avoids paying fork overhead repeatedly during a burst of
 *  closely-spaced diff refreshes, without holding a process open for no
 *  reason once the Changes panel is no longer in view. */
const IDLE_SHUTDOWN_MS = 60_000;
/** After this many crashes inside the policy's decay window, stop trying to
 *  offload - callers fall back to inline counting (see diff-service.ts). The
 *  window (rather than the whole app run) is what stops one transient burst
 *  disabling offload until restart; this client is a module singleton nothing
 *  ever replaces, so a permanent latch here lasted the whole session. */
const MAX_CRASHES = 3;
const SERVICE_NAME = 'kangentic-line-count';

interface PendingRequest {
  resolve: (entries: LineCountEntry[] | null) => void;
  timer: NodeJS.Timeout;
}

/**
 * Client for the line-count utilityProcess worker. Spawns lazily on first
 * demand, shuts the worker down when idle, and restarts it (with a crash cap)
 * after an unexpected exit. Every failure path - not spawned, crashed, timed
 * out - resolves `null` so callers degrade to inline (main-thread, bounded)
 * counting rather than throwing. A request that times out also stops the
 * worker, which a later request forks again. `dispose()` is synchronous for
 * the shutdown path (mirrors EmbedClient).
 */
export class LineCountClient {
  private child: UtilityProcess | null = null;
  private nextRequestId = 1;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly restartPolicy: UtilityRestartPolicy;
  private disposed = false;
  private idleTimer: NodeJS.Timeout | null = null;

  constructor(restartPolicy?: UtilityRestartPolicy) {
    this.restartPolicy = restartPolicy
      ?? new UtilityRestartPolicy({ service: SERVICE_NAME, maxCrashes: MAX_CRASHES });
  }

  get crashed(): boolean {
    return this.restartPolicy.exhausted;
  }

  /** Count newline-derived insertions (and detect binary content) for a batch
   *  of absolute file paths. Returns `null` on any failure (not spawned,
   *  crashed, timed out) so the caller falls back to inline counting. */
  async countFiles(absolutePaths: string[], timeoutMs = DEFAULT_TIMEOUT_MS): Promise<LineCountEntry[] | null> {
    if (absolutePaths.length === 0) return [];
    if (this.disposed || this.crashed) return null;

    const child = this.ensureSpawned();
    if (!child) return null;

    this.clearIdleTimer();
    try {
      return await this.sendCount(child, absolutePaths, timeoutMs);
    } finally {
      this.armIdleShutdown();
    }
  }

  private ensureSpawned(): UtilityProcess | null {
    if (this.child) return this.child;
    if (this.disposed) return null;
    // Covers both "given up" and "still inside the post-crash backoff window".
    // Returning null here is not a new failure mode: the caller already
    // degrades to inline counting whenever the worker is unavailable.
    if (!this.restartPolicy.maySpawn()) return null;

    const workerPath = unpacked(path.join(__dirname, 'line-count-worker.js'));
    let child: UtilityProcess;
    try {
      child = utilityProcess.fork(workerPath, [], { serviceName: SERVICE_NAME, stdio: UTILITY_PROCESS_STDIO });
    } catch (error) {
      // report-ok: restartPolicy.recordCrash below reports it, and the caller counts inline.
      // A fork that throws is a crash like any other, so it goes through the
      // policy rather than latching the cap directly - otherwise one transient
      // fork failure disabled offload permanently, with no decay.
      console.warn('[git] line-count worker fork failed:', error);
      this.restartPolicy.recordCrash(null, undefined, { cause: 'fork_failed' });
      return null;
    }
    this.child = child;
    // stderr is piped and drained from the first tick: an undrained pipe
    // blocks the worker, and the tail is what names a crash in the project
    // log and the Sentry report (see stderr-tail.ts).
    const stderrTail = new StderrTail();
    captureWorkerStderr(child, stderrTail, !app.isPackaged);
    child.on('message', (message: unknown) => this.onWorkerMessage(message));
    child.on('exit', (code: number) => this.onWorkerExit(child, code, stderrTail));
    return child;
  }

  private sendCount(child: UtilityProcess, paths: string[], timeoutMs: number): Promise<LineCountEntry[] | null> {
    const requestId = this.nextRequestId++;
    return new Promise<LineCountEntry[] | null>((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        resolve(null);
        // The worker is still counting a batch nobody will read, while main counts the
        // same files inline, and the next refresh would send it another beside that one.
        // So it is stopped, unless another request still waits on it. killChild() makes
        // its exit a stale one, so the restart policy does not count a crash.
        if (child === this.child && this.pending.size === 0) this.killChild();
      }, timeoutMs);
      timer.unref();
      this.pending.set(requestId, { resolve, timer });
      child.postMessage({ type: 'count', id: requestId, paths });
    });
  }

  private onWorkerMessage(message: unknown): void {
    if (typeof message !== 'object' || message === null) return;
    const record = message as { type?: string; id?: number; entries?: LineCountEntry[] };
    if (record.type === 'handledError') {
      // Not an answer: the request it came from still resolves on its own result.
      reportWorkerCountFailure(message as RelayedCountFailure);
      return;
    }
    if ((record.type === 'result' || record.type === 'error') && typeof record.id === 'number') {
      const entry = this.pending.get(record.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(record.id);
      entry.resolve(record.type === 'result' ? record.entries ?? null : null);
    }
  }

  private onWorkerExit(child: UtilityProcess, exitCode?: number, stderrTail?: StderrTail): void {
    // Only the current child's exit is a crash. killChild() nulls this.child
    // before it kills, so an intentional exit (idle recycle, dispose) arrives
    // from a child that is no longer current, as does a killed predecessor's
    // exit landing after its replacement spawned. Dropping both here keeps
    // them from nulling the live child or resolving its requests. Do not add
    // an "intentional" flag beside this guard. Whichever exit lands next reads
    // it, so it hides the crash of a replacement that died before its
    // predecessor's exit landed.
    if (child !== this.child) return;
    this.child = null;
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.resolve(null);
    }
    this.pending.clear();
    if (!this.disposed) this.restartPolicy.recordCrash(exitCode, stderrTail);
  }

  private armIdleShutdown(): void {
    if (this.disposed || this.idleTimer || this.pending.size > 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.pending.size === 0) this.killChild();
    }, IDLE_SHUTDOWN_MS);
    this.idleTimer.unref();
  }

  private clearIdleTimer(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
  }

  private killChild(): void {
    const child = this.child;
    this.child = null;
    if (child) {
      try {
        child.postMessage({ type: 'shutdown' });
      } catch {
        // report-ok: the worker already exited, and the kill below is the real teardown.
      }
      child.kill();
    }
  }

  /** Synchronous shutdown for the before-quit path. */
  dispose(): void {
    this.disposed = true;
    this.clearIdleTimer();
    for (const entry of this.pending.values()) {
      clearTimeout(entry.timer);
      entry.resolve(null);
    }
    this.pending.clear();
    this.killChild();
  }
}

/** The worker's relay as it arrives: its fields are the interface's, and no value is trusted to be its type. */
type RelayedCountFailure = Partial<Record<keyof LineCountHandledError, unknown>>;

/**
 * A file the worker could not count, which it relayed because a worker cannot
 * report (`LineCountHandledError`). The file still lists, with no lines. Only
 * the failure's class, errno and syscall crossed, and a type does not survive
 * the wire, so each is put on the error as it arrived and the shared send takes
 * it only in its fixed shape: a class name, an errno constant or number, a syscall
 * word.
 * Anything else never becomes a tag.
 */
function reportWorkerCountFailure(relay: RelayedCountFailure): void {
  const { errorName, errorCode, errno, syscall } = relay;
  const error = new Error('The line-count worker could not count a file') as NodeJS.ErrnoException;
  if (typeof errorName === 'string') error.name = errorName;
  if (typeof errorCode === 'string') error.code = errorCode;
  if (typeof errno === 'number') error.errno = errno;
  if (typeof syscall === 'string') error.syscall = syscall;
  gitWorktreeReporter.report(error, {
    tags: { stage: 'untracked_count_worker' },
    // report-warning: the file still lists in Changes; only its line count is missing.
    level: 'warning',
  });
}

export const lineCountClient = new LineCountClient();
