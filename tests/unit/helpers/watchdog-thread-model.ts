import {
  WATCHDOG_BUFFER_BYTES,
  WATCHDOG_CHECK_INTERVAL_MS,
  WATCHDOG_NOT_SCHEDULED_MS,
  WATCHDOG_THREAD_SOURCE,
} from '../../../src/main/utility-process/event-loop-watchdog';

/**
 * The event-loop watchdog's REAL thread source, run on this thread with a
 * modeled clock instead of a timer. A test says when the OS ran the process
 * (`checkAt`), and gets exactly the lines the shipped thread writes for that
 * schedule. A test that writes a gap line by hand passes whatever the watchdog's
 * own rule is, and that rule is what hid DESKTOP-63's gap on 0.69.0.
 *
 * The loop is modeled as running: each check sees a new heartbeat, so only
 * not-scheduled lines are written.
 */
export interface WatchdogThreadModel {
  /** Run one of the thread's checks at `atMs` on its own clock, which starts at 0. */
  checkAt(atMs: number): void;
}

export interface WatchdogThreadModelOptions {
  prefix?: string;
  checkIntervalMs?: number;
  notScheduledMs?: number;
  /** Receives each line the thread writes, as written. */
  write: (text: string) => void;
}

type ThreadEntry = (
  require: (moduleName: string) => unknown,
  setInterval: (callback: () => void, intervalMs: number) => void,
  performance: { now: () => number },
) => void;

export function startWatchdogThreadModel(options: WatchdogThreadModelOptions): WatchdogThreadModel {
  const buffer = new SharedArrayBuffer(WATCHDOG_BUFFER_BYTES);
  const header = new Int32Array(buffer, 0, 2);
  let nowMs = 0;
  let check: (() => void) | null = null;
  const workerData = {
    buffer,
    fd: 2,
    checkIntervalMs: options.checkIntervalMs ?? WATCHDOG_CHECK_INTERVAL_MS,
    heldChecks: 5,
    notScheduledMs: options.notScheduledMs ?? WATCHDOG_NOT_SCHEDULED_MS,
    prefix: options.prefix ?? '[retrieval-worker]',
  };
  const stubRequire = (moduleName: string): unknown => {
    if (moduleName === 'node:worker_threads') return { workerData };
    if (moduleName === 'node:fs') return { writeSync: (_fd: number, text: string) => options.write(text) };
    throw new Error(`the watchdog thread required ${moduleName}`);
  };
  // Runs the shipped thread source as written, with its requires and its clock stubbed.
  const entry = new Function('require', 'setInterval', 'performance', WATCHDOG_THREAD_SOURCE) as ThreadEntry;
  entry(
    stubRequire,
    (callback) => {
      check = callback;
    },
    { now: () => nowMs },
  );
  return {
    checkAt(atMs: number): void {
      if (!check) throw new Error('the watchdog thread never scheduled its check');
      nowMs = atMs;
      Atomics.add(header, 0, 1);
      check();
    },
  };
}
