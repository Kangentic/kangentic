import { describe, it, expect, afterEach, vi } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The utility processes' event-loop watchdog (Sentry DESKTOP-1Q, DESKTOP-43). A
 * retrieval worker that hangs is killed after 15 s and its latch report used to
 * say only "exit code unknown"; a pty host that misses its heartbeat reported
 * only the threshold. The watchdog thread writes which step held the loop to
 * stderr, which the restart policy and the host's stall report put in the report.
 *
 * These run a REAL worker thread and hold this thread's loop with a busy wait,
 * because the property that matters is that the line leaves while the loop is
 * held: a thread's console is forwarded through the thread that is hung, so only
 * a direct `fs.writeSync` gets out, and nothing short of a real thread shows it.
 */

import {
  startEventLoopWatchdog,
  LABEL_BYTES,
  WATCHDOG_BUFFER_BYTES,
  WATCHDOG_THREAD_SOURCE,
  type EventLoopWatchdog,
  type EventLoopWatchdogOptions,
} from '../../src/main/utility-process/event-loop-watchdog';
import { watchdogLine, watchdogLineCount } from '../../src/main/utility-process/stderr-tail';
import { startWatchdogThreadModel } from './helpers/watchdog-thread-model';
import * as eventLoopLag from '../../src/main/diagnostics/event-loop-lag';
import { setSyncSpanLabelSink, timeSyncWork } from '../../src/main/diagnostics/event-loop-lag';
import { readFinalReply, readTrail, type MessageTrailAdapter } from '../../src/main/agent/message-trail-read';
import { resetForTests as resetTranscriptCache } from '../../src/main/agent/transcript-cache';
import { parseCodexTranscript } from '../../src/main/agent/adapters/codex/transcript-parser';
import { parseQwenTranscriptWindow } from '../../src/main/agent/adapters/qwen-code/transcript-parser';
import type { TranscriptEntry } from '../../src/shared/types';

const CHECK_INTERVAL_MS = 50;
const HELD_CHECKS = 4;
/** Far past HELD_CHECKS * CHECK_INTERVAL_MS (200 ms), so a loaded CI runner still sees the line. */
const HOLD_MS = 1_000;

function holdEventLoop(milliseconds: number): void {
  const until = Date.now() + milliseconds;
  while (Date.now() < until) {
    // Busy wait: nothing else on this thread runs, the heartbeat included.
  }
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/** The text of `file` from byte `offset` on. */
function readFrom(file: string, offset: number): string {
  return fs.readFileSync(file).subarray(offset).toString('utf8');
}

/**
 * Hold the loop inside `JSON.parse` of the record holding `sentinel`. That is
 * real parser code running after the real `readJsonlWindow` has awaited, the
 * place DESKTOP-1Q could not name, and no adapter needs a test seam for it.
 */
function holdLoopWhileParsing(sentinel: string): void {
  const originalParse = JSON.parse;
  vi.spyOn(JSON, 'parse').mockImplementation((text, reviver) => {
    if (typeof text === 'string' && text.includes(sentinel)) holdEventLoop(HOLD_MS);
    return originalParse(text, reviver);
  });
}

/** `src/main` TypeScript files whose text matches `pattern`, as sorted forward-slash paths. */
function sourceFilesContaining(pattern: RegExp): string[] {
  const sourceRoot = path.join(__dirname, '..', '..', 'src', 'main');
  const matches: string[] = [];
  const walk = (directoryPath: string): void => {
    for (const entry of fs.readdirSync(directoryPath, { withFileTypes: true })) {
      const fullPath = path.join(directoryPath, entry.name);
      if (entry.isDirectory()) walk(fullPath);
      else if (entry.name.endsWith('.ts') && pattern.test(fs.readFileSync(fullPath, 'utf8'))) {
        matches.push(path.relative(sourceRoot, fullPath).split(path.sep).join('/'));
      }
    }
  };
  walk(sourceRoot);
  return matches.sort();
}

describe('event-loop watchdog', () => {
  let directory: string | null = null;
  let descriptor: number | null = null;
  let watchdog: EventLoopWatchdog | null = null;

  async function start(overrides: EventLoopWatchdogOptions = {}): Promise<string> {
    directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-watchdog-'));
    const file = path.join(directory, 'stderr.txt');
    descriptor = fs.openSync(file, 'w');
    watchdog = startEventLoopWatchdog({
      fd: descriptor,
      prefix: '[test-watchdog]',
      heartbeatIntervalMs: 10,
      checkIntervalMs: CHECK_INTERVAL_MS,
      heldChecks: HELD_CHECKS,
      ...overrides,
    });
    await watchdog.online;
    // Let the thread see a few heartbeats, so a hold starts from a re-armed watchdog.
    await delay(CHECK_INTERVAL_MS * 2);
    return file;
  }

  afterEach(async () => {
    vi.restoreAllMocks();
    await watchdog?.stop();
    watchdog = null;
    if (descriptor !== null) fs.closeSync(descriptor);
    descriptor = null;
    if (directory) fs.rmSync(directory, { recursive: true, force: true });
    directory = null;
  });

  // The hold tests assert only on the bytes written after the hold began: a CI runner that
  // starves this thread for 200 ms before the hold would otherwise leave a stray line.
  it('names the labelled step that held the loop, while it is still held', async () => {
    const file = await start();
    const sizeBeforeHold = fs.statSync(file).size;
    let writtenDuringHold = '';
    timeSyncWork('test:held-step', () => {
      holdEventLoop(HOLD_MS);
      // Read before the span ends and the loop is free: the line has to be out already.
      writtenDuringHold = readFrom(file, sizeBeforeHold);
    });

    expect(writtenDuringHold).toMatch(/\[test-watchdog\] event loop held \d+ s in test:held-step\n/);
    // Writer-to-reader round trip: main's reader finds the line the real thread wrote.
    expect(watchdogLine(writtenDuringHold)).toMatch(/^\[test-watchdog\] event loop held \d+ s in test:held-step$/);
  });

  it('says so when the loop is held outside any labelled step', async () => {
    const file = await start();
    const sizeBeforeHold = fs.statSync(file).size;
    holdEventLoop(HOLD_MS);
    const written = readFrom(file, sizeBeforeHold);
    expect(written).toMatch(/event loop held \d+ s outside any labelled step\n/);
    // A held loop never delays the watchdog's own thread, so it must not read as a process
    // the OS did not schedule: the two lines mean different things in a report.
    expect(written).not.toContain('process not scheduled for');
  });

  // The not-scheduled line is the thread's own check running late, which no busy wait on this
  // thread can cause, so a negative threshold stands in for a starved process. This runs on
  // every platform, unlike the SIGSTOP test below.
  // One line per late check, so a reader's window sees a gap whenever its last line was written
  // (Sentry DESKTOP-63 on 0.69.0: at most one a minute hid a gap inside a 15 s call window).
  it('writes the not-scheduled line, in its format, for every check that runs late', { timeout: 15_000 }, async () => {
    const file = await start({ checkIntervalMs: 20, heldChecks: 100_000, notScheduledMs: -1_000 });
    const lineCount = (): number => fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.length > 0).length;
    await expect.poll(lineCount, { timeout: 5_000 }).toBeGreaterThan(2);

    const written = fs.readFileSync(file, 'utf8');
    for (const line of written.split('\n').filter((entry) => entry.length > 0)) {
      expect(line).toMatch(/^\[test-watchdog\] process not scheduled for \d+ s$/);
    }
    expect(written).not.toContain('event loop held');
  });

  // The thread's own source, run on a modeled clock: a throttled process whose last gap line was
  // written 20 s ago, then a 6 s gap. Red on the once-a-minute source, which wrote nothing for it.
  it('writes a gap that comes under a minute after the previous one', () => {
    const lines: string[] = [];
    const model = startWatchdogThreadModel({ prefix: '[model]', write: (text) => lines.push(text) });
    model.checkAt(1_000);
    model.checkAt(6_000);
    expect(lines).toEqual(['[model] process not scheduled for 5 s\n']);
    for (let at = 7_000; at <= 26_000; at += 1_000) model.checkAt(at);
    model.checkAt(32_000);
    expect(lines).toEqual(['[model] process not scheduled for 5 s\n', '[model] process not scheduled for 6 s\n']);
    // On-time checks and a check under the threshold write nothing.
    model.checkAt(33_000);
    model.checkAt(36_000);
    expect(lines).toHaveLength(2);
  });

  it('names the enclosing step once an inner one has finished', async () => {
    const file = await start();
    const sizeBeforeHold = fs.statSync(file).size;
    timeSyncWork('test:outer', () => {
      timeSyncWork('test:inner', () => undefined);
      holdEventLoop(HOLD_MS);
    });
    expect(readFrom(file, sizeBeforeHold)).toContain('in test:outer\n');
  });

  describe('a message trail read that holds the loop after its first await', () => {
    const HELD_RECORD_TEXT = 'held-record-sentinel';
    const facts = { sessionType: 'test-agent', agentSessionId: 'session-held', cwd: '/mock/project' };

    /** A transcript beside the watchdog's output, whose one line holds the sentinel. */
    function writeTranscript(line: unknown): string {
      if (!directory) throw new Error('start() has not run');
      const transcriptPath = path.join(directory, 'transcript.jsonl');
      fs.writeFileSync(transcriptPath, `${JSON.stringify(line)}\n`);
      return transcriptPath;
    }

    // Red-green: delete the span in parseQwenLines and this reads `outside any labelled
    // step`. So does a span around `parseWindow.call` in readWindows, which is why that
    // is not the fix: the adapter's first await is readJsonlWindow, and the span ends there.
    it('names the parse for an agent with a window reader', async () => {
      const file = await start();
      const transcriptPath = writeTranscript({
        uuid: 'qwen-record',
        type: 'assistant',
        timestamp: '2026-10-25T00:00:00.000Z',
        message: { role: 'model', parts: [{ text: HELD_RECORD_TEXT }] },
      });
      const adapter: MessageTrailAdapter = {
        locateSessionHistoryFile: async () => transcriptPath,
        parseTranscriptWindow: async (agentSessionId, _cwd, startByte, maxBytes) => ({
          ...await parseQwenTranscriptWindow(agentSessionId, transcriptPath, startByte, maxBytes),
          sourcePath: transcriptPath,
        }),
      };
      holdLoopWhileParsing(HELD_RECORD_TEXT);
      const sizeBeforeHold = fs.statSync(file).size;

      const read = await readTrail(adapter, facts, null);

      // The parse really ran, so a label below is not from some other step.
      expect(read.previews.map((preview) => preview.text)).toEqual([HELD_RECORD_TEXT]);
      expect(readFrom(file, sizeBeforeHold)).toContain('in transcript:parse-qwen\n');
    });

    // Red-green: delete the span in parseCodexLines. A span around the loader in
    // getCachedTranscript does not help, since the loader is async too.
    it('names the parse for an agent read through the cached whole-tail fallback', async () => {
      const file = await start();
      resetTranscriptCache();
      const transcriptPath = writeTranscript({
        timestamp: '2026-10-25T00:00:00.000Z',
        type: 'response_item',
        payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: HELD_RECORD_TEXT }] },
      });
      const adapter: MessageTrailAdapter = {
        locateSessionHistoryFile: async () => transcriptPath,
        parseTranscript: async (agentSessionId) => ({
          entries: await parseCodexTranscript(agentSessionId, transcriptPath),
          sourcePath: transcriptPath,
        }),
      };
      holdLoopWhileParsing(HELD_RECORD_TEXT);
      const sizeBeforeHold = fs.statSync(file).size;

      const read = await readTrail(adapter, facts, null);

      expect(read.usedFallback).toBe(true);
      expect(read.previews.map((preview) => preview.text)).toEqual([HELD_RECORD_TEXT]);
      expect(readFrom(file, sizeBeforeHold)).toContain('in transcript:parse-codex\n');
    });

    // Red-green: delete the span in previewsOf and this reads `outside any labelled step`.
    it('names the preview step, which runs after the last window resolved', async () => {
      const file = await start();
      const heldEntry = {
        kind: 'assistant',
        uuid: 'entry-held',
        ts: 0,
        get blocks() {
          holdEventLoop(HOLD_MS);
          return [{ type: 'text', text: 'preview text' }];
        },
      } as TranscriptEntry;
      const adapter: MessageTrailAdapter = {
        locateSessionHistoryFile: async () => '/mock/transcript.jsonl',
        parseTranscriptWindow: async () => ({
          entries: [heldEntry],
          sourcePath: '/mock/transcript.jsonl',
          nextByteOffset: 0,
          totalBytes: 0,
          firstByteOffset: 0,
          endByte: 0,
        }),
      };
      const sizeBeforeHold = fs.statSync(file).size;

      await readTrail(adapter, facts, null, async () => 0);

      expect(readFrom(file, sizeBeforeHold)).toContain('in transcript:previews\n');
    });

    // Red-green: delete the span in replyOf and this reads `outside any labelled step`.
    it('names the final reply step, which runs after the last window resolved', async () => {
      const file = await start();
      const heldEntry = {
        kind: 'assistant',
        uuid: 'entry-held',
        ts: 0,
        get blocks() {
          holdEventLoop(HOLD_MS);
          return [{ type: 'text', text: 'final reply text' }];
        },
      } as TranscriptEntry;
      const adapter: MessageTrailAdapter = {
        locateSessionHistoryFile: async () => '/mock/transcript.jsonl',
        parseTranscriptWindow: async () => ({
          entries: [heldEntry],
          sourcePath: '/mock/transcript.jsonl',
          nextByteOffset: 0,
          totalBytes: 0,
          firstByteOffset: 0,
          endByte: 0,
        }),
      };
      const sizeBeforeHold = fs.statSync(file).size;

      const reply = await readFinalReply(adapter, facts, null, async () => 0);

      expect(reply?.text).toBe('final reply text');
      expect(readFrom(file, sizeBeforeHold)).toContain('in transcript:final-reply\n');
    });

    it('is covered for every adapter that reads a transcript window, since each parses in its own code', () => {
      const spanned = new Set(sourceFilesContaining(/timeSyncWork\('transcript:parse-/));
      const readers = sourceFilesContaining(/readJsonlWindow\(/).filter((file) => file.startsWith('agent/adapters/'));
      expect(readers.length).toBeGreaterThan(0);
      expect(
        readers.filter((file) => !spanned.has(file)),
        'These adapters parse after `await readJsonlWindow(...)` with no span, so a hold in their parse reads as outside any labelled step. Wrap the parse in timeSyncWork.',
      ).toEqual([]);
    });
  });

  it('truncates a label longer than the label buffer instead of overflowing it', async () => {
    const file = await start();
    const sizeBeforeHold = fs.statSync(file).size;
    // The buffer holds LABEL_BYTES UTF-8 bytes; this label is ASCII, so one byte per character.
    const longLabel = 'test:' + 'x'.repeat(LABEL_BYTES * 2);
    let writtenDuringHold = '';
    timeSyncWork(longLabel, () => {
      holdEventLoop(HOLD_MS);
      writtenDuringHold = readFrom(file, sizeBeforeHold);
    });

    expect(writtenDuringHold).toContain('in ' + longLabel.slice(0, LABEL_BYTES) + '\n');
  });

  it('reports only a short label that follows a long one, not the long one\'s leftover bytes', async () => {
    const file = await start();
    const longLabel = 'test:' + 'y'.repeat(75);
    timeSyncWork(longLabel, () => undefined);
    const sizeBeforeHold = fs.statSync(file).size;
    let writtenDuringHold = '';
    timeSyncWork('test:short', () => {
      holdEventLoop(HOLD_MS);
      writtenDuringHold = readFrom(file, sizeBeforeHold);
    });

    expect(writtenDuringHold.endsWith('in test:short\n')).toBe(true);
    expect(writtenDuringHold).not.toContain('yyy');
  });

  it('writes once per hold, and writes nothing while the loop is free', { timeout: 15_000 }, async () => {
    // A one second threshold, so a CI stall of a few hundred ms cannot write a line in the free wait.
    const thresholdMs = 1_000;
    const file = await start({ checkIntervalMs: CHECK_INTERVAL_MS, heldChecks: thresholdMs / CHECK_INTERVAL_MS });
    // Free for twice the threshold: the heartbeat keeps moving.
    await delay(thresholdMs * 2);
    expect(fs.readFileSync(file, 'utf8')).toBe('');

    holdEventLoop(thresholdMs * 2);
    const lines = fs.readFileSync(file, 'utf8').split('\n').filter((line) => line.length > 0);
    expect(lines).toHaveLength(1);
  });

  it('writes again for a second hold once the heartbeat has resumed', { timeout: 15_000 }, async () => {
    const file = await start();
    holdEventLoop(HOLD_MS);
    expect(fs.statSync(file).size).toBeGreaterThan(0);

    // Free long enough for the thread to see a beat and re-arm, with room for a CI
    // runner that starves the watchdog thread for a while: nothing signals the re-arm.
    await delay(HOLD_MS);
    const sizeBeforeSecondHold = fs.statSync(file).size;
    holdEventLoop(HOLD_MS);
    // Grew, not "exactly two lines": a stall in the gap could add one.
    expect(fs.statSync(file).size).toBeGreaterThan(sizeBeforeSecondHold);
  });

  it('requires only node built-ins in the thread, since a native module is unsafe in a worker thread', () => {
    const requires = [...WATCHDOG_THREAD_SOURCE.matchAll(/require\('([^']+)'\)/g)].map((match) => match[1]);
    expect(requires.length).toBeGreaterThan(0);
    for (const moduleName of requires) expect(moduleName.startsWith('node:')).toBe(true);
  });

  it('is one of the known worker-thread users in src/main', () => {
    // The pty host's entry starts the spawn worker, which keeps process starts off
    // the thread that carries terminal I/O. Its graph is held to built-ins and pure
    // modules by pty-host-boundary.test.ts. The retrieval worker's checkpoint runner
    // starts the checkpoint thread, which keeps WAL checkpoints off the worker's
    // request loop (Sentry DESKTOP-4P). The pty host's transcript worker keeps its
    // database work off the terminal thread (Sentry DESKTOP-43). Those two load a
    // native module, better-sqlite3, held to that alone by
    // retrieval-out-of-process-boundary.test.ts and pty-host-boundary.test.ts, and
    // proven under the packaged Electron by the afterPack probes. The artifact picture thread is the one that
    // runs in main's own process: a TIFF or HEIC decode off main's event loop, ended
    // after each picture. It loads no native module (UTIF and libheif's WebAssembly
    // build), so it can throw but cannot take main down; its imports are pinned by
    // the picture thread gate in verify-unpacked-worker.test.ts.
    expect(
      sourceFilesContaining(/['"](node:)?worker_threads['"]/),
      'A new worker thread in src/main: see .claude/rules/retrieval-out-of-process.md and pty-host-out-of-process.md before adding one, and update this list if it is deliberate.',
    ).toEqual([
      'artifacts/local/picture/picture-thread-client.ts',
      'artifacts/local/picture/picture-thread-entry.ts',
      'pty/host/pty-host-entry.ts',
      'pty/host/spawn-worker/spawn-worker-entry.ts',
      'pty/host/transcript-worker/transcript-worker-entry.ts',
      'retrieval/worker/checkpoint-runner.ts',
      'retrieval/worker/checkpoint-thread/checkpoint-thread-entry.ts',
      'utility-process/event-loop-watchdog.ts',
    ]);
  });

  it('writes its line to stderr when stderr is a pipe, as the utility process forks it', { timeout: 15_000 }, async () => {
    // The tests above pass a file descriptor. The worker's real stderr is fd 2 on a pipe
    // (UTILITY_PROCESS_STDIO), so this runs the thread source in a child whose stderr is one.
    // The heartbeat never beats here, so the line comes after the held checks.
    const childScript = [
      `const { Worker } = require('node:worker_threads');`,
      `const buffer = new SharedArrayBuffer(${WATCHDOG_BUFFER_BYTES});`,
      `const watchdog = new Worker(${JSON.stringify(WATCHDOG_THREAD_SOURCE)}, {`,
      `  eval: true,`,
      `  workerData: { buffer, fd: 2, checkIntervalMs: ${CHECK_INTERVAL_MS}, heldChecks: ${HELD_CHECKS}, prefix: '[pipe-watchdog]' },`,
      `});`,
      `watchdog.once('online', () => {`,
      `  const until = Date.now() + ${HOLD_MS};`,
      `  while (Date.now() < until) {}`,
      `  process.exit(0);`,
      `});`,
    ].join('\n');
    const child = spawn(process.execPath, ['-e', childScript], { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderrText = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderrText += chunk.toString('utf8');
    });
    const exitCode = await new Promise<number | null>((resolve) => child.on('close', resolve));

    expect(exitCode).toBe(0);
    expect(stderrText).toMatch(/\[pipe-watchdog\] event loop held \d+ s outside any labelled step\n/);
  });

  // Sentry DESKTOP-43 on 0.65.0: the host answered 16 s late in the background with no held
  // line, so nothing said the OS had stopped running the whole process. The watchdog's own check
  // then fires late, which no option can simulate in this process: holding this thread's loop
  // never delays the watchdog's thread. Stopping a child process does, so this runs the thread
  // source in one and stops it with SIGSTOP. Node cannot suspend a process on Windows, so it runs
  // on POSIX only, which includes CI's Linux runner.
  it.skipIf(process.platform === 'win32')(
    'writes that the process was not scheduled when its own check fires late, and no held line',
    { timeout: 15_000 },
    async () => {
      const childScript = [
        `const { Worker } = require('node:worker_threads');`,
        `const buffer = new SharedArrayBuffer(${WATCHDOG_BUFFER_BYTES});`,
        `const header = new Int32Array(buffer, 0, 2);`,
        `setInterval(() => Atomics.add(header, 0, 1), 10);`,
        `const watchdog = new Worker(${JSON.stringify(WATCHDOG_THREAD_SOURCE)}, {`,
        `  eval: true,`,
        `  workerData: { buffer, fd: 2, checkIntervalMs: ${CHECK_INTERVAL_MS}, heldChecks: 1000, notScheduledMs: 500, prefix: '[stopped-watchdog]' },`,
        `});`,
        `watchdog.once('online', () => process.stdout.write('online\\n'));`,
      ].join('\n');
      const child = spawn(process.execPath, ['-e', childScript], { stdio: ['ignore', 'pipe', 'pipe'] });
      let stderrText = '';
      child.stderr.on('data', (chunk: Buffer) => {
        stderrText += chunk.toString('utf8');
      });
      try {
        await new Promise<void>((resolve) => child.stdout.once('data', () => resolve()));
        // A few checks on time first, so the thread is past its first interval.
        await delay(CHECK_INTERVAL_MS * 4);
        child.kill('SIGSTOP');
        await delay(1_500);
        child.kill('SIGCONT');
        await expect.poll(() => stderrText, { timeout: 5_000 }).toMatch(/\[stopped-watchdog\] process not scheduled for \d+ s\n/);
        expect(stderrText).not.toContain('event loop held');
      } finally {
        child.kill('SIGKILL');
      }
    },
  );

  it('keeps the not-scheduled line out of every reader of held lines', () => {
    // The pty host voids a late beat with no new held line, and the retrieval client reads the
    // newest held line for a checkpoint hold. Counting this line would change both.
    const tail = '[pty-host] event loop held 5 s in pty:data\n[pty-host] process not scheduled for 12 s\n';
    expect(watchdogLineCount(tail)).toBe(1);
    expect(watchdogLine(tail)).toBe('[pty-host] event loop held 5 s in pty:data');
    expect(watchdogLineCount('[pty-host] process not scheduled for 12 s\n')).toBe(0);
  });

  // Both utility processes run it, the retrieval worker and the pty host (Sentry DESKTOP-43:
  // a heartbeat stall could not say what held the host). The entries cannot be imported in a
  // test (each reads `process.parentPort` at module scope), so this reads their source.
  it.each([
    ['retrieval worker', ['retrieval', 'worker', 'retrieval-worker.ts'], '[retrieval-worker]', 'configureProjectDbAccess('],
    ['pty host', ['pty', 'host', 'pty-host-entry.ts'], '[pty-host]', 'setMainExecutable('],
  ])('is started first in the %s\'s initialize()', (_name, segments, prefix, firstWork) => {
    const fileName = segments[segments.length - 1];
    const workerSource = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'main', ...segments), 'utf8');
    const layoutChanged =
      `${fileName} no longer has a top-level initialize() calling both functions; update this scan to the new layout.`;
    const functionStart = workerSource.indexOf('function initialize(');
    expect(functionStart, layoutChanged).toBeGreaterThanOrEqual(0);
    // A top-level function ends at the first closing brace in column 0.
    const functionEnd = workerSource.indexOf('\n}\n', functionStart);
    expect(functionEnd, layoutChanged).toBeGreaterThan(functionStart);
    const initializeBody = workerSource.slice(functionStart, functionEnd);

    const watchdogCall = initializeBody.indexOf('startEventLoopWatchdog(');
    const firstWorkCall = initializeBody.indexOf(firstWork);
    expect(watchdogCall, layoutChanged).toBeGreaterThanOrEqual(0);
    expect(firstWorkCall, layoutChanged).toBeGreaterThanOrEqual(0);
    expect(watchdogCall, 'startEventLoopWatchdog() must run before the entry does any work.').toBeLessThan(firstWorkCall);
    // Each process names itself, so a tail says whose loop was held.
    expect(initializeBody).toContain(`prefix: '${prefix}'`);
  });
});

describe('event-loop watchdog stop()', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    setSyncSpanLabelSink(null);
  });

  it('clears the span-label sink it installed, so spans stop writing into a buffer nobody reads', async () => {
    // Forwarding spy: the real sink still gets installed, so the spans below behave as in the worker.
    const sinkSpy = vi.spyOn(eventLoopLag, 'setSyncSpanLabelSink');
    const watchdog = startEventLoopWatchdog({ fd: 2, heartbeatIntervalMs: 10, checkIntervalMs: 1_000, heldChecks: 1_000 });
    await watchdog.online;
    expect(sinkSpy).toHaveBeenCalledTimes(1);
    expect(sinkSpy.mock.calls[0][0]).toEqual(expect.any(Function));

    await watchdog.stop();

    expect(sinkSpy).toHaveBeenCalledTimes(2);
    expect(sinkSpy.mock.calls[1][0]).toBeNull();
  });
});

describe('event-loop watchdog when the thread cannot start', () => {
  afterEach(() => {
    vi.doUnmock('node:worker_threads');
    vi.resetModules();
  });

  it('costs only the diagnostics: no throw, a warning, and spans still run their work', async () => {
    vi.resetModules();
    vi.doMock('node:worker_threads', () => ({
      Worker: class {
        constructor() {
          throw new Error('no threads');
        }
      },
    }));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const freshWatchdog = await import('../../src/main/utility-process/event-loop-watchdog');
      const freshLag = await import('../../src/main/diagnostics/event-loop-lag');

      let started: EventLoopWatchdog | undefined;
      let thrown: unknown;
      try {
        started = freshWatchdog.startEventLoopWatchdog();
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeUndefined();
      expect(started).toBeDefined();
      await expect(started?.online).resolves.toBeUndefined();
      await expect(started?.stop()).resolves.toBeUndefined();

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('did not start'), expect.any(Error));
      expect(freshLag.timeSyncWork('test:no-thread', () => 'work result')).toBe('work result');
    } finally {
      warnSpy.mockRestore();
    }
  });

  it.each([
    ['the given prefix', { prefix: '[pty-host]' }, '[pty-host] event-loop watchdog did not start'],
    ['the retrieval worker prefix when none is given', undefined, '[retrieval-worker] event-loop watchdog did not start'],
  ])('names its process in the start warning: %s', async (_name, options, expectedStart) => {
    vi.resetModules();
    vi.doMock('node:worker_threads', () => ({
      Worker: class {
        constructor() {
          throw new Error('no threads');
        }
      },
    }));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const freshWatchdog = await import('../../src/main/utility-process/event-loop-watchdog');
      const started = freshWatchdog.startEventLoopWatchdog(options);
      await started.stop();

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(String(warnSpy.mock.calls[0][0]).startsWith(expectedStart)).toBe(true);
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('logs an error event from the thread instead of throwing, since an unhandled one would take down the worker', async () => {
    // An EventEmitter with no 'error' listener throws on emit. Red-green: remove the
    // `watchdog.on('error', ...)` line and the emit below throws.
    const { EventEmitter } = await import('node:events');
    const constructed: { instance: EventEmitter | null } = { instance: null };
    vi.resetModules();
    vi.doMock('node:worker_threads', () => ({
      Worker: class extends EventEmitter {
        constructor() {
          super();
          constructed.instance = this;
        }
        unref(): void {}
        terminate(): Promise<number> {
          return Promise.resolve(0);
        }
      },
    }));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const freshLag = await import('../../src/main/diagnostics/event-loop-lag');
    let started: EventLoopWatchdog | undefined;
    try {
      const freshWatchdog = await import('../../src/main/utility-process/event-loop-watchdog');
      started = freshWatchdog.startEventLoopWatchdog();
      expect(constructed.instance).not.toBeNull();

      const threadError = new Error('thread crashed');
      expect(() => constructed.instance?.emit('error', threadError)).not.toThrow();

      expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining('stopped'), threadError);
    } finally {
      await started?.stop();
      freshLag.setSyncSpanLabelSink(null);
      warnSpy.mockRestore();
    }
  });

  // `online` must settle when the thread fails before it ever comes online, or a caller
  // that awaits it hangs forever. Each case emits only the failure event, never 'online'.
  // The race against a short timer turns a regression into a clear assertion failure
  // instead of a test timeout. Red-green: drop the matching `watchdog.once(...)` line in
  // startEventLoopWatchdog and the matching case reads 'still pending'.
  const ONLINE_SETTLE_BUDGET_MS = 500;

  async function settleStateOfOnlineAfter(failureEvent: 'error' | 'exit'): Promise<'settled' | 'still pending'> {
    const { EventEmitter } = await import('node:events');
    const constructed: { instance: EventEmitter | null } = { instance: null };
    vi.resetModules();
    vi.doMock('node:worker_threads', () => ({
      Worker: class extends EventEmitter {
        constructor() {
          super();
          constructed.instance = this;
        }
        unref(): void {}
        terminate(): Promise<number> {
          return Promise.resolve(0);
        }
      },
    }));
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const freshLag = await import('../../src/main/diagnostics/event-loop-lag');
    let started: EventLoopWatchdog | undefined;
    let budgetTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const freshWatchdog = await import('../../src/main/utility-process/event-loop-watchdog');
      started = freshWatchdog.startEventLoopWatchdog();
      expect(constructed.instance).not.toBeNull();

      if (failureEvent === 'error') constructed.instance?.emit('error', new Error('thread failed to start'));
      else constructed.instance?.emit('exit', 1);

      const budget = new Promise<'still pending'>((resolve) => {
        budgetTimer = setTimeout(() => resolve('still pending'), ONLINE_SETTLE_BUDGET_MS);
      });
      return await Promise.race([started.online.then(() => 'settled' as const), budget]);
    } finally {
      clearTimeout(budgetTimer);
      await started?.stop();
      freshLag.setSyncSpanLabelSink(null);
      warnSpy.mockRestore();
    }
  }

  it('settles online when the thread errors before it ever comes online', async () => {
    expect(await settleStateOfOnlineAfter('error')).toBe('settled');
  });

  it('settles online when the thread exits before it ever comes online', async () => {
    expect(await settleStateOfOnlineAfter('exit')).toBe('settled');
  });
});

describe('setSyncSpanLabelSink', () => {
  afterEach(() => {
    setSyncSpanLabelSink(null);
  });

  it('reports each span as it starts and restores the enclosing label as it ends, even when the work throws', () => {
    const seen: Array<string | null> = [];
    setSyncSpanLabelSink((label) => seen.push(label));

    timeSyncWork('outer', () => {
      timeSyncWork('inner', () => undefined);
      expect(() => timeSyncWork('failing', () => {
        throw new Error('boom');
      })).toThrow('boom');
    });

    expect(seen).toEqual(['outer', 'inner', 'outer', 'failing', 'outer', null]);
  });

  it('stops notifying the old sink once it is cleared with null', () => {
    const seen: Array<string | null> = [];
    setSyncSpanLabelSink((label) => seen.push(label));
    timeSyncWork('while-installed', () => undefined);
    expect(seen).toEqual(['while-installed', null]);

    setSyncSpanLabelSink(null);
    const callsBeforeClear = seen.length;
    const result = timeSyncWork('after-clear', () => 'work result');

    expect(result).toBe('work result');
    expect(seen).toHaveLength(callsBeforeClear);
  });

  it('forgets the enclosing label when a new sink replaces one mid-span, so the new sink restores to null', () => {
    // Red-green: delete `currentSpanLabel = null` from setSyncSpanLabelSink and the new sink
    // sees ['inner', 'outer'], a label for a span it was never told about.
    setSyncSpanLabelSink(() => undefined);
    const replacementSeen: Array<string | null> = [];
    timeSyncWork('outer', () => {
      setSyncSpanLabelSink((label) => replacementSeen.push(label));
      timeSyncWork('inner', () => undefined);
    });

    // The outer span's own finally reports to the sink it started with, not the replacement.
    expect(replacementSeen).toEqual(['inner', null]);
  });

  it('is set only by the utility processes\' watchdog, so main\'s spans keep their one null check', () => {
    expect(
      sourceFilesContaining(/setSyncSpanLabelSink\(/),
      'A new file mentions setSyncSpanLabelSink( (a caller, or prose in a comment). Main must not set a sink; update this list only if the new file is not one.',
    ).toEqual([
      'diagnostics/event-loop-lag.ts',
      'utility-process/event-loop-watchdog.ts',
    ]);
  });
});
