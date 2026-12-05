import { describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import {
  StderrTail,
  DEFAULT_STDERR_TAIL_BYTES,
  NOT_SCHEDULED_LINES_KEPT,
  UTILITY_PROCESS_STDIO,
  captureWorkerStderr,
  redactHomeDirectory,
  summarizeStderrTail,
  watchdogLine,
  watchdogLineCount,
} from '../../src/main/utility-process/stderr-tail';

/**
 * StderrTail - the bounded stderr capture behind the utility-process crash
 * report (DESKTOP-H). The Sentry event for a worker that died at module load
 * carried only "exit code 1" because the worker's stderr was inherited into a
 * GUI process with no console. These pin the three properties the capture
 * must have: it keeps the NEWEST bytes, it never leaks the home directory,
 * and it summarizes to the line that names the error.
 */

const POSIX_HOME = '/home/dev';

function makeTail(maxBytes = DEFAULT_STDERR_TAIL_BYTES): StderrTail {
  return new StderrTail(maxBytes, POSIX_HOME, false);
}

describe('StderrTail', () => {
  it('keeps everything under the byte budget verbatim, minus trailing whitespace', () => {
    const tail = makeTail();
    tail.append('first line\n');
    tail.append(Buffer.from('second line\n'));
    expect(tail.snapshot()).toBe('first line\nsecond line');
  });

  it('drops whole oldest lines once over budget, so the newest lines survive intact', () => {
    // Eight 8-byte lines fill a 64-byte budget exactly; every line after that
    // evicts the oldest one.
    const tail = makeTail(64);
    for (let index = 0; index < 20; index += 1) {
      tail.append(`line-${String(index).padStart(2, '0')}\n`);
    }
    const snapshot = tail.snapshot();
    expect(Buffer.byteLength(snapshot, 'utf8')).toBeLessThanOrEqual(64);
    expect(snapshot.startsWith('line-12\n')).toBe(true);
    expect(snapshot.endsWith('line-19')).toBe(true);
    expect(snapshot).not.toContain('line-11');
  });

  it('keeps the newest bytes of a single line larger than the whole budget', () => {
    const tail = makeTail(16);
    tail.append(`${'a'.repeat(40)}END`);
    expect(tail.snapshot()).toBe(`${'a'.repeat(13)}END`);
  });

  it('keeps the newest bytes of an oversized single line of multi-byte text', () => {
    // The over-budget cut point is a BYTE count. Using it as a string index
    // overshoots as soon as a character costs more than one UTF-16 unit, and
    // for an all-emoji line it cut past the end and left the tail empty - so
    // the crash report lost the whole diagnostic it exists to carry.
    const tail = makeTail(10);
    tail.append('\u{1F600}'.repeat(5)); // 5 emoji: 20 bytes, 10 UTF-16 units.
    const snapshot = tail.snapshot();
    expect(snapshot).toBe('\u{1F600}\u{1F600}');
    expect(Buffer.byteLength(snapshot, 'utf8')).toBeLessThanOrEqual(10);
    // The cut lands on a character boundary, so nothing decodes to U+FFFD.
    expect(snapshot).not.toContain('�');
  });

  it('reassembles a multi-byte character split across two chunks', () => {
    const bytes = Buffer.from('caf\u00e9 error\n', 'utf8');
    const tail = makeTail();
    // 'caf' plus the first byte of the two-byte e-acute.
    tail.append(bytes.subarray(0, 4));
    tail.append(bytes.subarray(4));
    expect(tail.snapshot()).toBe('caf\u00e9 error');
  });

  it('redacts the home directory in the snapshot', () => {
    const tail = makeTail();
    tail.append('Require stack:\n- /home/dev/app/resources/app.asar.unpacked/x.js\n');
    expect(tail.snapshot()).toBe('Require stack:\n- ~/app/resources/app.asar.unpacked/x.js');
  });

  it('clear() empties it', () => {
    const tail = makeTail();
    tail.append('boom\n');
    tail.clear();
    expect(tail.snapshot()).toBe('');
  });

  describe('watchdogLinesSeen', () => {
    const LINE = '[pty-host] event loop held 5 s in a\n';

    it('never goes down when a trim drops a watchdog line, so a new line still reads as new', () => {
      const tail = makeTail(64);
      tail.append(LINE);
      expect(tail.watchdogLinesSeen()).toBe(1);

      tail.append(`${'z'.repeat(60)}\n`);
      expect(tail.watchdogLineCount(), 'the retained text lost the line').toBe(0);
      expect(tail.watchdogLinesSeen()).toBe(1);

      tail.append(LINE);
      expect(tail.watchdogLinesSeen()).toBe(2);
    });

    it('keeps the count across clear()', () => {
      const tail = makeTail();
      tail.append(LINE);
      tail.clear();
      expect(tail.watchdogLineCount()).toBe(0);
      expect(tail.watchdogLinesSeen()).toBe(1);
      tail.append(LINE);
      expect(tail.watchdogLinesSeen()).toBe(2);
    });
  });

  // The retrieval timers and the heartbeat count these to tell a gap the OS gave a worker from
  // a held loop (Sentry DESKTOP-63 and DESKTOP-43 on 0.67.0). One worker wrote six into the tail.
  describe('notScheduledLinesSeen', () => {
    const GAP_LINE = '[retrieval-worker] process not scheduled for 6 s\n';
    const HELD_LINE = '[retrieval-worker] event loop held 5 s in a\n';

    it('never goes down when a trim or clear() drops a not-scheduled line', () => {
      const tail = makeTail(64);
      tail.append(GAP_LINE);
      expect(tail.notScheduledLinesSeen()).toBe(1);

      tail.append(`${'z'.repeat(60)}\n`);
      expect(tail.snapshot(), 'the retained text lost the line').not.toContain('not scheduled');
      expect(tail.notScheduledLinesSeen()).toBe(1);

      tail.append(GAP_LINE);
      tail.clear();
      expect(tail.notScheduledLinesSeen()).toBe(2);
    });

    it('counts apart from held lines, which keep their own count', () => {
      const tail = makeTail();
      tail.append(GAP_LINE);
      tail.append(HELD_LINE);
      tail.append(GAP_LINE);
      expect(tail.notScheduledLinesSeen()).toBe(2);
      expect(tail.watchdogLinesSeen()).toBe(1);
    });

    // The watchdog writes one for every late check, so a throttled worker sends one every few
    // seconds for as long as it is throttled. The tail must still hold what else it wrote.
    it('keeps only the newest few, counts every one, and keeps the other lines', () => {
      const tail = makeTail();
      tail.append('[retrieval-worker] sqlite-vec unavailable\n');
      for (let index = 0; index < 200; index += 1) {
        tail.append(`[retrieval-worker] process not scheduled for ${index} s\n`);
      }
      const snapshot = tail.snapshot();
      expect(snapshot.split('\n').filter((line) => line.includes('not scheduled'))).toEqual(
        [196, 197, 198, 199].map((seconds) => `[retrieval-worker] process not scheduled for ${seconds} s`),
      );
      expect(NOT_SCHEDULED_LINES_KEPT).toBe(4);
      expect(tail.notScheduledLinesSeen()).toBe(200);
      expect(snapshot).toContain('sqlite-vec unavailable');
    });

    it('leaves a line still arriving whole, and counts it once it lands', () => {
      const tail = makeTail();
      for (let index = 0; index < 4; index += 1) tail.append(GAP_LINE);
      tail.append('[retrieval-worker] process not sch');
      tail.append('eduled for 7 s\n');
      expect(tail.notScheduledLinesSeen()).toBe(5);
      expect(tail.snapshot().endsWith('[retrieval-worker] process not scheduled for 7 s')).toBe(true);
      expect(tail.snapshot().split('\n')).toHaveLength(4);
    });
  });
});

describe('redactHomeDirectory', () => {
  it('replaces a Windows home path in either separator and any letter case with ~', () => {
    const text = 'Require stack:\n- C:\\Users\\dev\\AppData\\x.js\n- c:/users/DEV/app/y.js';
    expect(redactHomeDirectory(text, 'C:\\Users\\dev', true)).toBe(
      'Require stack:\n- ~\\AppData\\x.js\n- ~/app/y.js',
    );
  });

  it('replaces a POSIX home path and stays case-sensitive off Windows', () => {
    expect(redactHomeDirectory('at /home/dev/app/index.js', POSIX_HOME, false)).toBe('at ~/app/index.js');
    expect(redactHomeDirectory('at /home/DEV/app/index.js', POSIX_HOME, false)).toBe('at /home/DEV/app/index.js');
  });

  it('leaves a longer name that merely starts with the home path alone', () => {
    expect(redactHomeDirectory('/home/developer/x', POSIX_HOME, false)).toBe('/home/developer/x');
  });

  it('tolerates a trailing separator on the home path', () => {
    expect(redactHomeDirectory('/home/dev/x', '/home/dev/', false)).toBe('~/x');
  });

  it('is a no-op for an empty home directory or empty text', () => {
    expect(redactHomeDirectory('/home/dev/x', '', false)).toBe('/home/dev/x');
    expect(redactHomeDirectory('', POSIX_HOME, false)).toBe('');
  });

  // A file URL writes a space as `%20`, and some encoders write `C:` as `C%3A` or encode the
  // separators too. Matching only the raw spelling let a home folder with a space through.
  it('replaces a percent-encoded spelling of a home path, hex digits in either case', () => {
    const home = 'C:\\Users\\Dev User';
    expect(redactHomeDirectory('file:///C:/Users/Dev%20User/AppData/x.js', home, true)).toBe('file:///~/AppData/x.js');
    expect(redactHomeDirectory('file:///c%3a/Users/Dev%20User/y.js', home, true)).toBe('file:///~/y.js');
    expect(redactHomeDirectory('?path=C%3A%5CUsers%5CDev%20User%5Cz', home, true)).toBe('?path=~%5Cz');
    expect(redactHomeDirectory('?p=%2Fhome%2Fd%C3%A9v%2Fx and /home/d%c3%a9v/y', '/home/dév', false)).toBe(
      '?p=~%2Fx and ~/y',
    );
  });

  // URLSearchParams.toString() writes a space as `+`, not `%20`.
  it('replaces a form-encoded spelling of a home path, where a space is a plus', () => {
    const home = 'C:\\Users\\Dev User';
    expect(redactHomeDirectory('?path=C%3A%5CUsers%5CDev+User%5Cz', home, true)).toBe('?path=~%5Cz');
    expect(redactHomeDirectory(`?${new URLSearchParams({ path: `${home}\\z` }).toString()}`, home, true)).toBe(
      '?path=~%5Cz',
    );
  });

  // `encodeURIComponent` leaves `~` alone but `URLSearchParams` writes it `%7E`, and a Windows
  // short-name home (`DEVUSE~1`) carries one.
  it('replaces a home path whose tilde is percent-encoded as %7E, hex digits in either case', () => {
    const home = 'C:\\Users\\DEVUSE~1';
    expect(redactHomeDirectory('C%3A%5CUsers%5CDEVUSE%7E1%5Cx', home, true)).toBe('~%5Cx');
    expect(redactHomeDirectory('c%3a%5cusers%5cdevuse%7e1%5cx', home, true)).toBe('~%5cx');
    expect(redactHomeDirectory('C:\\Users\\DEVUSE~1\\x', home, true)).toBe('~\\x');
  });

  // `!`, `'`, `(`, `)` and `*` are raw in `encodeURIComponent`; `URLSearchParams` encodes all but `*`.
  it('replaces a home path holding punctuation in its raw, encodeURIComponent and URLSearchParams spellings', () => {
    const home = "C:\\Users\\Dev (1)\\App's!*";
    const formEncoded = new URLSearchParams({ path: home }).toString();
    expect(formEncoded).toBe('path=C%3A%5CUsers%5CDev+%281%29%5CApp%27s%21*');

    expect(redactHomeDirectory("C:\\Users\\Dev (1)\\App's!*\\z", home, true)).toBe('~\\z');
    expect(redactHomeDirectory(`${encodeURIComponent(home)}%5Cz`, home, true)).toBe('~%5Cz');
    expect(redactHomeDirectory(`${formEncoded}%5Cz`, home, true)).toBe('path=~%5Cz');
    // A third encoder writes the `*` too.
    expect(redactHomeDirectory('C%3A%5CUsers%5CDev%20%281%29%5CApp%27s%21%2A%5Cz', home, true)).toBe('~%5Cz');
  });

  it('replaces a home path whose separators are percent-encoded in lowercase hex', () => {
    expect(redactHomeDirectory('C%3a%5cUsers%5cDev%20User%5cz', 'C:\\Users\\Dev User', true)).toBe('~%5cz');
    expect(redactHomeDirectory('%2fhome%2fdev%2fx', POSIX_HOME, false)).toBe('~%2fx');
  });
});

describe('summarizeStderrTail', () => {
  it("picks the first line naming an error out of Node's module-load dump", () => {
    const dump = [
      'node:internal/modules/cjs/loader:1228',
      '  throw err;',
      '  ^',
      '',
      "Error: Cannot find module 'onnxruntime-common'",
      'Require stack:',
      '- ~/app/x.js',
    ].join('\n');
    expect(summarizeStderrTail(dump)).toBe("Error: Cannot find module 'onnxruntime-common'");
  });

  it('falls back to the first non-empty line when nothing names an error', () => {
    expect(summarizeStderrTail('\n\n  onnxruntime: warning about initializers  \nmore')).toBe(
      'onnxruntime: warning about initializers',
    );
  });

  it('returns null for blank input', () => {
    expect(summarizeStderrTail('')).toBeNull();
    expect(summarizeStderrTail('\n  \n')).toBeNull();
  });

  it('truncates a long line to the cap with an ellipsis', () => {
    const summary = summarizeStderrTail(`Error: ${'x'.repeat(300)}`, 40);
    expect(summary).not.toBeNull();
    expect(summary?.length).toBe(40);
    expect(summary?.endsWith('...')).toBe(true);
  });
});

describe('watchdogLine', () => {
  it('returns the trimmed line from a CRLF tail, with no carriage return', () => {
    const tail = 'warming up\r\n[retrieval] event loop held 3 s in transcript:parse-qwen\r\nexit\r\n';
    expect(watchdogLine(tail)).toBe('[retrieval] event loop held 3 s in transcript:parse-qwen');
  });

  it('returns the newest of two watchdog lines', () => {
    const tail = [
      '[retrieval] event loop held 2 s in first-step',
      'noise between',
      '[retrieval] event loop held 5 s in second-step',
      'trailing noise',
    ].join('\n');
    expect(watchdogLine(tail)).toBe('[retrieval] event loop held 5 s in second-step');
  });

  it('returns null when no line names a held loop', () => {
    expect(watchdogLine('Error: Cannot find module\n  at load\n')).toBeNull();
  });

  it('returns null for an empty tail', () => {
    expect(watchdogLine('')).toBeNull();
  });
});

describe('watchdogLineCount', () => {
  it('counts none, one and two watchdog lines', () => {
    expect(watchdogLineCount('')).toBe(0);
    expect(watchdogLineCount('Error: Cannot find module\n  at load')).toBe(0);
    expect(watchdogLineCount('[pty-host] event loop held 5 s in pty:data\n')).toBe(1);
    expect(
      watchdogLineCount('[pty-host] event loop held 5 s in a\nnoise\n[pty-host] event loop held 6 s in b\n'),
    ).toBe(2);
  });

  it('counts the phrase as written, even repeated on one line', () => {
    expect(watchdogLineCount('event loop held, event loop held')).toBe(2);
  });

  it('is exposed on StderrTail, counting the retained text', () => {
    const tail = makeTail();
    expect(tail.watchdogLineCount()).toBe(0);
    tail.append('[pty-host] event loop held 5 s in a\nnoise\n[pty-host] event loop held 6 s in b\n');
    expect(tail.watchdogLineCount()).toBe(2);
  });
});

describe('captureWorkerStderr', () => {
  function makeStream(): EventEmitter & { asReadable: () => NodeJS.ReadableStream } {
    const emitter = new EventEmitter() as EventEmitter & { asReadable: () => NodeJS.ReadableStream };
    emitter.asReadable = () => emitter as unknown as NodeJS.ReadableStream;
    return emitter;
  }

  it('drains a piped stderr into the tail', () => {
    const stream = makeStream();
    const tail = makeTail();
    captureWorkerStderr({ stderr: stream.asReadable() }, tail, false);
    stream.emit('data', Buffer.from('boom\n'));
    stream.emit('data', 'bang\n');
    expect(tail.snapshot()).toBe('boom\nbang');
  });

  it('is a no-op when the child has no stderr (stdio not piped)', () => {
    const tail = makeTail();
    expect(() => captureWorkerStderr({ stderr: null }, tail, true)).not.toThrow();
    expect(tail.snapshot()).toBe('');
  });

  it('passes chunks through to the raw process stderr only when asked (the dev-terminal parity path)', () => {
    const write = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const silent = makeStream();
      captureWorkerStderr({ stderr: silent.asReadable() }, makeTail(), false);
      silent.emit('data', 'quiet\n');
      expect(write).not.toHaveBeenCalled();

      const loud = makeStream();
      captureWorkerStderr({ stderr: loud.asReadable() }, makeTail(), true);
      loud.emit('data', 'loud\n');
      expect(write).toHaveBeenCalledWith('loud\n');
    } finally {
      write.mockRestore();
    }
  });

  it('swallows a stream error, since the exit handler owns a dying child', () => {
    const stream = makeStream();
    captureWorkerStderr({ stderr: stream.asReadable() }, makeTail(), false);
    // An EventEmitter with no 'error' listener would throw here.
    expect(() => stream.emit('error', new Error('EPIPE'))).not.toThrow();
  });
});

// Electron 44.5.0 drains a utility process's stderr after `exit`, so the text that explains a
// crash can land just after the crash is recorded. The restart policy waits on whenDrained before
// it logs; these pin when that wait ends.
describe('StderrTail.whenDrained', () => {
  function makeStream(): EventEmitter & { asReadable: () => NodeJS.ReadableStream } {
    const emitter = new EventEmitter() as EventEmitter & { asReadable: () => NodeJS.ReadableStream };
    emitter.asReadable = () => emitter as unknown as NodeJS.ReadableStream;
    return emitter;
  }

  it('answers null when no stream feeds the tail, so a caller reads at once', () => {
    expect(makeTail().whenDrained(500)).toBeNull();
    const childWithoutStderr = makeTail();
    captureWorkerStderr({ stderr: null }, childWithoutStderr, false);
    expect(childWithoutStderr.whenDrained(500)).toBeNull();
  });

  it.each(['end', 'close'] as const)('resolves on the stream\'s %s, after text that arrived late', async (eventName) => {
    const stream = makeStream();
    const tail = makeTail();
    captureWorkerStderr({ stderr: stream.asReadable() }, tail, false);
    const drained = tail.whenDrained(500);
    expect(drained).toBeInstanceOf(Promise);

    stream.emit('data', 'Error: the worker died\n');
    stream.emit(eventName);
    await drained;

    expect(tail.snapshot()).toBe('Error: the worker died');
    expect(tail.whenDrained(500)).toBeNull();
  });

  it('resolves on a broken pipe, since nothing more will arrive', async () => {
    const stream = makeStream();
    const tail = makeTail();
    captureWorkerStderr({ stderr: stream.asReadable() }, tail, false);
    const drained = tail.whenDrained(500);
    stream.emit('error', new Error('EPIPE'));
    await expect(drained).resolves.toBeUndefined();
  });

  it('resolves at the bound when the stream never ends', async () => {
    vi.useFakeTimers();
    try {
      const stream = makeStream();
      const tail = makeTail();
      captureWorkerStderr({ stderr: stream.asReadable() }, tail, false);
      let resolved = false;
      void tail.whenDrained(500)?.then(() => {
        resolved = true;
      });

      await vi.advanceTimersByTimeAsync(499);
      expect(resolved).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(resolved).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('flushes the bytes the decoder was holding when the stream ends mid-character', () => {
    const stream = makeStream();
    const tail = makeTail();
    captureWorkerStderr({ stderr: stream.asReadable() }, tail, false);
    const encoded = Buffer.from('café', 'utf8');
    // A child killed mid-write: the last chunk stops inside the two-byte character, and the
    // decoder holds that byte back waiting for the rest.
    stream.emit('data', encoded.subarray(0, encoded.length - 1));
    expect(tail.snapshot()).toBe('caf');
    stream.emit('end');
    // The held byte is flushed (as U+FFFD) rather than silently dropped.
    expect(tail.snapshot()).toBe('caf�');
  });
});

describe('UTILITY_PROCESS_STDIO', () => {
  it('pipes stderr only, with stdin and stdout ignored', () => {
    expect(UTILITY_PROCESS_STDIO).toEqual(['ignore', 'ignore', 'pipe']);
  });

  it('never mixes inherit with a real handle in the stdout/stderr slots (DESKTOP-S)', () => {
    // Electron leaves an `inherit` slot's Windows handle null and passes both
    // to ServiceProcessHost anyway. Electron's own patch to
    // child_process_launcher_helper_win.cc (not stock Chromium) arms the
    // child's inherit list when EITHER handle is valid, then fills the null
    // slot from GetStdHandle(), which is NULL in a packaged GUI process with no
    // console. SetHandleInformation on that null handle then fails a PCHECK in
    // launch_win.cc and kills the main process. All-inherit is safe (the list
    // is never built) and all-real is safe, so this checks the mix rather than
    // banning `inherit` outright.
    const [stdin, ...outputs] = UTILITY_PROCESS_STDIO;
    expect(stdin).toBe('ignore'); // Electron supports nothing else here.
    const inheritCount = outputs.filter((mode) => mode === 'inherit').length;
    expect(inheritCount === 0 || inheritCount === outputs.length).toBe(true);
  });
});

/** How far past a `utilityProcess.fork(` call to look for its `stdio:` option.
 *  Generous enough for an options object that wraps over several lines, since a
 *  window that ends too early fails a call site that is in fact correct. */
const FORK_OPTIONS_WINDOW_LINES = 12;

/** 1-based line numbers of the `utilityProcess.fork(` calls in `source` that do
 *  not pass `stdio: UTILITY_PROCESS_STDIO`.
 *
 *  Split out from the tree scan below so the detection logic itself can be run
 *  against known-bad input. Scanning the real tree only ever proves the
 *  compliant case: both call sites today already pass the constant, so the
 *  assertion holds no matter what this function does, and a regex that silently
 *  stopped matching would keep the guard green forever. */
function findForkCallsMissingSharedStdio(source: string): number[] {
  const lines = source.split('\n');
  // `utilityProcess` and `.fork(` land on separate lines when a formatter
  // breaks the chain, so the call is matched against the whole source rather
  // than line by line.
  const forkCallPattern = /utilityProcess\s*\.\s*fork\s*\(/g;
  const callLineIndexes: number[] = [];
  let callMatch = forkCallPattern.exec(source);
  while (callMatch !== null) {
    callLineIndexes.push(source.slice(0, callMatch.index).split('\n').length - 1);
    callMatch = forkCallPattern.exec(source);
  }

  const offendingLineNumbers: number[] = [];
  callLineIndexes.forEach((lineIndex, callIndex) => {
    const nextCallLineIndex = callLineIndexes[callIndex + 1] ?? lines.length;
    // Never read past the next call: a shared window lets a compliant call a
    // few lines below mask a non-compliant one, which is the exact regression
    // this guard exists to catch.
    const windowEnd = Math.min(lineIndex + FORK_OPTIONS_WINDOW_LINES, Math.max(nextCallLineIndex, lineIndex + 1));
    const optionsWindow = lines.slice(lineIndex, windowEnd).join('\n');
    if (!/stdio:\s*UTILITY_PROCESS_STDIO\b/.test(optionsWindow)) {
      offendingLineNumbers.push(lineIndex + 1);
    }
  });
  return offendingLineNumbers;
}

describe('findForkCallsMissingSharedStdio', () => {
  // Red cases for the tree scan below, which can only ever go green against the
  // current tree. Each fixture is the shape of a real call site.

  it('accepts a single-line call that passes the shared constant', () => {
    const source = [
      `const child = utilityProcess.fork(workerPath, [], { serviceName: SERVICE_NAME, stdio: UTILITY_PROCESS_STDIO });`,
    ].join('\n');
    expect(findForkCallsMissingSharedStdio(source)).toEqual([]);
  });

  it('accepts an options object that wraps over more lines than a short window would cover', () => {
    const source = [
      `const child = utilityProcess.fork(workerPath, [], {`,
      `  serviceName: SERVICE_NAME,`,
      `  cwd: workerDirectory,`,
      `  env: workerEnvironment,`,
      `  stdio: UTILITY_PROCESS_STDIO,`,
      `});`,
    ].join('\n');
    expect(findForkCallsMissingSharedStdio(source)).toEqual([]);
  });

  it('flags a call that inlines its own stdio literal', () => {
    const source = [
      `const child = utilityProcess.fork(workerPath, [], {`,
      `  serviceName: SERVICE_NAME,`,
      `  stdio: ['ignore', 'inherit', 'pipe'],`,
      `});`,
    ].join('\n');
    expect(findForkCallsMissingSharedStdio(source)).toEqual([1]);
  });

  it('flags a call that passes no stdio at all', () => {
    // Omitting `stdio` is the all-`inherit` default, so it survives DESKTOP-S,
    // but it drops the piped stderr that DESKTOP-H added. Both workers need the
    // constant, so the absent case is an offender too.
    const source = [`const child = utilityProcess.fork(workerPath, [], { serviceName: SERVICE_NAME });`].join('\n');
    expect(findForkCallsMissingSharedStdio(source)).toEqual([1]);
  });

  it('flags a call whose method chain is split across lines', () => {
    const source = [
      `const child = utilityProcess`,
      `  .fork(workerPath, [], { serviceName: SERVICE_NAME, stdio: ['ignore', 'inherit', 'pipe'] });`,
    ].join('\n');
    expect(findForkCallsMissingSharedStdio(source)).toEqual([1]);
  });

  it('does not let a compliant call mask a non-compliant one a few lines above it', () => {
    const source = [
      `const first = utilityProcess.fork(firstWorker, [], { serviceName: 'a', stdio: ['ignore', 'inherit', 'pipe'] });`,
      `const second = utilityProcess.fork(secondWorker, [], { serviceName: 'b', stdio: UTILITY_PROCESS_STDIO });`,
    ].join('\n');
    expect(findForkCallsMissingSharedStdio(source)).toEqual([1]);
  });
});

/** Why `source` under-reports its fork failures, or null when it does not.
 *
 *  A `utilityProcess.fork` that throws never produced a process, so its catch
 *  must pass `{ cause: 'fork_failed' }` to `recordCrash`. Left bare, the cause
 *  defaults to 'exit' and a fork that threw reaches usage analytics and Sentry as an
 *  exit. The check is a count: a file needs at least as many `recordCrash(`
 *  calls carrying that cause as it has fork calls. Split out from the tree scan
 *  for the same reason as `findForkCallsMissingSharedStdio`. */
function findMissingForkFailedReport(source: string): string | null {
  const forkCallCount = (source.match(/utilityProcess\s*\.\s*fork\s*\(/g) ?? []).length;
  if (forkCallCount === 0) return null;
  // The arguments hold no closing paren, so `[^)]*` ends at the call's own.
  const recordCrashArguments = [...source.matchAll(/recordCrash\s*\(([^)]*)\)/g)].map((match) => match[1]);
  const forkFailedCount = recordCrashArguments.filter((argumentText) => /cause:\s*'fork_failed'/.test(argumentText)).length;
  if (forkFailedCount >= forkCallCount) return null;
  return `${forkCallCount} utilityProcess.fork call(s) but ${forkFailedCount} recordCrash call(s) with cause: 'fork_failed'`;
}

describe('findMissingForkFailedReport', () => {
  it('accepts a fork whose catch reports fork_failed', () => {
    const source = [
      `try {`,
      `  child = utilityProcess.fork(workerPath, [], { stdio: UTILITY_PROCESS_STDIO });`,
      `} catch (error) {`,
      `  this.restartPolicy.recordCrash(null, undefined, { cause: 'fork_failed' });`,
      `}`,
    ].join('\n');
    expect(findMissingForkFailedReport(source)).toBeNull();
  });

  it('flags a fork whose catch records a bare crash, which would report as an exit', () => {
    const source = [
      `try {`,
      `  child = utilityProcess.fork(workerPath, [], { stdio: UTILITY_PROCESS_STDIO });`,
      `} catch (error) {`,
      `  this.restartPolicy.recordCrash(null);`,
      `}`,
    ].join('\n');
    expect(findMissingForkFailedReport(source)).toContain('1 utilityProcess.fork call(s) but 0');
  });

  it('flags a fork whose catch never records a crash', () => {
    const source = `try { child = utilityProcess.fork(workerPath, []); } catch (error) { console.warn(error); }`;
    expect(findMissingForkFailedReport(source)).not.toBeNull();
  });

  it('flags a second fork that has no fork_failed report of its own', () => {
    const source = [
      `try { first = utilityProcess.fork(firstWorker, []); } catch { policy.recordCrash(null, undefined, { cause: 'fork_failed' }); }`,
      `try { second = utilityProcess.fork(secondWorker, []); } catch { policy.recordCrash(null); }`,
    ].join('\n');
    expect(findMissingForkFailedReport(source)).toContain('2 utilityProcess.fork call(s) but 1');
  });

  it('ignores a file that never forks', () => {
    expect(findMissingForkFailedReport(`policy.recordCrash(1);`)).toBeNull();
  });
});

function collectMainSourceFiles(directory: string): string[] {
  const files: string[] = [];
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectMainSourceFiles(fullPath));
    } else if (fullPath.endsWith('.ts') && !fullPath.endsWith('.d.ts')) {
      files.push(fullPath);
    }
  }
  return files;
}

describe('utilityProcess.fork failure reporting', () => {
  it('every file that forks reports a thrown fork as fork_failed, so it is not counted as an exit', () => {
    const repoRoot = path.resolve(__dirname, '../..');
    const offenders: string[] = [];
    for (const filePath of collectMainSourceFiles(path.join(repoRoot, 'src/main'))) {
      const reason = findMissingForkFailedReport(fs.readFileSync(filePath, 'utf-8'));
      if (reason !== null) offenders.push(`${path.relative(repoRoot, filePath).replace(/\\/g, '/')}: ${reason}`);
    }

    expect(
      offenders,
      `Every catch around utilityProcess.fork must call recordCrash(null, undefined, { cause: 'fork_failed' }); a bare recordCrash(null) reports a fork that threw as an exit (see restart-policy.ts, UtilityCrashCause). Offenders:\n${offenders.join('\n')}`,
    ).toEqual([]);
  });
});

describe('utilityProcess.fork call sites', () => {
  it('every utilityProcess.fork call passes the shared UTILITY_PROCESS_STDIO constant, never an inline literal', () => {
    // The value-level tests above (and the ones in embed-client.test.ts /
    // line-count-client.test.ts) only pin what UTILITY_PROCESS_STDIO equals -
    // they use deep equality, so a call site that inlines its own literal
    // array matching today's value would pass them silently. That defeats the
    // "one place this is decided" invariant this constant exists for: the
    // NEXT time it changes for a good reason, a duplicated literal is exactly
    // how DESKTOP-S (or its next variant) comes back at a call site nobody
    // remembered to update. This scans source text for the identifier itself.
    //
    // The scan root stays the whole of `src/main` rather than the directories
    // that fork today, because the call site this needs to catch is the one
    // nobody anticipated.
    const repoRoot = path.resolve(__dirname, '../..');
    const scanRoot = path.join(repoRoot, 'src/main');
    const offenders: string[] = [];

    for (const filePath of collectMainSourceFiles(scanRoot)) {
      const relativePath = path.relative(repoRoot, filePath).replace(/\\/g, '/');
      const source = fs.readFileSync(filePath, 'utf-8');
      for (const lineNumber of findForkCallsMissingSharedStdio(source)) {
        offenders.push(`${relativePath}:${lineNumber}`);
      }
    }

    expect(
      offenders,
      `Every utilityProcess.fork call must pass stdio: UTILITY_PROCESS_STDIO, never an inline array - see stderr-tail.ts for why the stdout/stderr slots must never mix inherit with a real handle (DESKTOP-S). Offenders:\n${offenders.join('\n')}`,
    ).toEqual([]);
  });
});
