import os from 'node:os';
import { StringDecoder } from 'node:string_decoder';

/**
 * Bounded tail of a utility process's stderr, kept so a worker that dies can
 * say why.
 *
 * `utilityProcess.fork` defaults `stdio` to `inherit`, which on a packaged GUI
 * build sends the worker's stderr nowhere: the uncaught-exception dump that
 * names a crash was thrown away on every occurrence, and the crash report
 * could only say "exited with code 1" (DESKTOP-H). Every worker now forks with
 * stderr piped (`UTILITY_PROCESS_STDIO`) and drain it into one of these per
 * child; the restart policy reads it when it logs a crash and when it reports
 * the latch.
 *
 * Byte-bounded, not line-bounded: native onnxruntime output arrives with no
 * line discipline, and a bound on bytes is what keeps the Sentry context and
 * the log line small whatever the shape of the text. Old bytes are dropped
 * from the front at a line boundary once the budget is exceeded, so the newest
 * lines (the crash) always survive.
 *
 * The snapshot redacts the home directory. Node's `Require stack:` lines print
 * absolute install paths under the user's profile, and the Sentry SDK's path
 * normalizer rewrites stack frames only, never free text, so this is the one
 * scrub that has to happen at the capture site.
 */

/** stdio for both Kangentic utility processes: stdin must be `ignore`
 *  (Electron supports nothing else there), stderr is piped so
 *  `captureWorkerStderr` can drain it, and stdout must NOT be `inherit`.
 *
 *  Never mix `inherit` with a real handle across the stdout/stderr slots. On
 *  Windows, Electron gives `inherit` no branch at all, so that slot's handle
 *  stays null, and it hands both to `ServiceProcessHost` regardless. Electron's
 *  patch to `child_process_launcher_helper_win.cc` arms the child's inherit
 *  list when EITHER handle is valid, then fills the null slot from
 *  `GetStdHandle(STD_OUTPUT_HANDLE)`, which is NULL in a packaged GUI build
 *  with no console. `SetHandleInformation(NULL, ...)` then fails a PCHECK in
 *  `launch_win.cc` and takes the whole main process down (DESKTOP-S, 0.39.1).
 *
 *  All-`inherit` is safe (the list is never built) and all-real is safe; only
 *  the mix is fatal. Passing no `stdio` at all is the all-`inherit` case, which
 *  is why `['ignore', 'inherit', 'pipe']` looked like it was keeping a default
 *  it was in fact replacing. That default survives DESKTOP-S but drops the
 *  piped stderr DESKTOP-H needs, so both workers still have to pass this
 *  constant rather than omit `stdio`. Since stderr has to be piped, stdout goes
 *  to `ignore` (a real `NUL` handle on Windows, `/dev/null` elsewhere).
 *
 *  Almost nothing is lost by that: a packaged build had no console for
 *  `inherit` to reach anyway, and neither worker writes to stdout itself. A
 *  dependency loaded at module scope (transformers.js and onnxruntime, in the
 *  embed worker) could still print there, and that output reached the dev
 *  terminal under `inherit` and now goes to `NUL`. No crash report is affected:
 *  stderr is captured either way. */
export const UTILITY_PROCESS_STDIO: Array<'pipe' | 'ignore' | 'inherit'> = ['ignore', 'ignore', 'pipe'];

export const DEFAULT_STDERR_TAIL_BYTES = 8 * 1024;

/** What the restart policy holds per crash. Read lazily, by reference: the
 *  pipe can still be draining when the `exit` event that records the crash
 *  fires, and the latch report comes two backoffs after the first crash. */
export interface StderrSource {
  snapshot(): string;
  /** Resolves once the pipe feeding this source has ended, or after
   *  `timeoutMs`, whichever comes first; never rejects. Returns null when
   *  nothing is still arriving, so the caller can read the snapshot at once
   *  instead of waiting a microtask. Optional: a source with no pipe behind it
   *  is always complete. */
  whenDrained?(timeoutMs: number): Promise<void> | null;
}

export class StderrTail implements StderrSource {
  private readonly decoder = new StringDecoder('utf8');
  private text = '';
  /** Watchdog lines a trim or `clear` dropped, for `watchdogLinesSeen`. */
  private watchdogLinesDropped = 0;
  /** Not-scheduled lines a trim or `clear` dropped, for `notScheduledLinesSeen`. */
  private notScheduledLinesDropped = 0;
  /** True from `captureWorkerStderr` attaching a stream until that stream
   *  ends or closes. */
  private streamOpen = false;
  private drainWaiters: Array<() => void> = [];

  constructor(
    private readonly maxBytes: number = DEFAULT_STDERR_TAIL_BYTES,
    private readonly homeDirectory: string = os.homedir(),
    private readonly caseInsensitiveHome: boolean = process.platform === 'win32',
  ) {}

  append(chunk: Buffer | string): void {
    const decoded = typeof chunk === 'string' ? chunk : this.decoder.write(chunk);
    if (decoded.length === 0) return;
    this.text += decoded;
    this.collapseNotScheduledLines();
    this.trimToBudget();
  }

  /** Marks a stream as feeding this tail. Called by `captureWorkerStderr`. */
  markStreamOpen(): void {
    this.streamOpen = true;
  }

  /** Marks the feeding stream finished: flushes any multi-byte character the
   *  decoder was still holding and releases every `whenDrained` waiter.
   *  Idempotent, since a stream emits both `end` and `close`. */
  markStreamEnded(): void {
    if (!this.streamOpen) return;
    this.streamOpen = false;
    const remainder = this.decoder.end();
    if (remainder.length > 0) {
      this.text += remainder;
      this.trimToBudget();
    }
    const waiters = this.drainWaiters;
    this.drainWaiters = [];
    for (const release of waiters) release();
  }

  /** See `StderrSource.whenDrained`. Electron 44.5.0 (electron/electron#54278)
   *  drains a utility process's stdout and stderr after `exit`, so the dying
   *  exception text can land a few milliseconds after the crash is recorded.
   *  Measured on 44.5.1 on Windows and Linux: `end` follows `exit` by about
   *  3 ms. The bound covers a pipe that never ends. */
  whenDrained(timeoutMs: number): Promise<void> | null {
    if (!this.streamOpen) return null;
    return new Promise<void>((resolve) => {
      let settled = false;
      const release = (): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.drainWaiters = this.drainWaiters.filter((waiter) => waiter !== release);
        resolve();
      };
      const timer = setTimeout(release, timeoutMs);
      timer.unref?.();
      this.drainWaiters.push(release);
    });
  }

  /** `watchdogLineCount` of the retained text, without the redaction a
   *  snapshot pays for, since the count reads only the fixed phrase. */
  watchdogLineCount(): number {
    return watchdogLineCount(this.text);
  }

  /** Every watchdog line this tail was ever given, the ones a trim or `clear`
   *  dropped included. It never goes down, so a caller that counts before and
   *  after a stall sees a new line even when a trim took an old one with it. */
  watchdogLinesSeen(): number {
    return this.watchdogLinesDropped + watchdogLineCount(this.text);
  }

  /** Every not-scheduled line this tail was ever given, the ones a trim or
   *  `clear` dropped included. It never goes down, so a caller that counts
   *  before and after a timer's window sees a gap the process's own watchdog
   *  wrote inside it, even when a trim took an older line with it. */
  notScheduledLinesSeen(): number {
    return this.notScheduledLinesDropped + notScheduledLineCount(this.text);
  }

  /** The retained text, home directory redacted, trailing whitespace dropped. */
  snapshot(): string {
    return redactHomeDirectory(this.text, this.homeDirectory, this.caseInsensitiveHome).trimEnd();
  }

  clear(): void {
    this.watchdogLinesDropped += watchdogLineCount(this.text);
    this.notScheduledLinesDropped += notScheduledLineCount(this.text);
    this.text = '';
  }

  /** Drops all but the newest `NOT_SCHEDULED_LINES_KEPT` whole not-scheduled
   *  lines, counting each one dropped. A line still arriving is left alone. */
  private collapseNotScheduledLines(): void {
    if (notScheduledLineCount(this.text) <= NOT_SCHEDULED_LINES_KEPT) return;
    const completeEnd = this.text.lastIndexOf('\n') + 1;
    if (completeEnd === 0) return;
    const lines = this.text.slice(0, completeEnd).split('\n');
    const completeLineCount = lines.reduce((count, line) => count + (line.includes(PROCESS_NOT_SCHEDULED_PHRASE) ? 1 : 0), 0);
    let toDrop = completeLineCount - NOT_SCHEDULED_LINES_KEPT;
    if (toDrop <= 0) return;
    const keptLines: string[] = [];
    for (const line of lines) {
      if (toDrop > 0 && line.includes(PROCESS_NOT_SCHEDULED_PHRASE)) {
        toDrop -= 1;
        this.notScheduledLinesDropped += notScheduledLineCount(line);
        continue;
      }
      keptLines.push(line);
    }
    this.text = keptLines.join('\n') + this.text.slice(completeEnd);
  }

  private trimToBudget(): void {
    let bytes = Buffer.byteLength(this.text, 'utf8');
    if (bytes <= this.maxBytes) return;
    const watchdogLinesBefore = watchdogLineCount(this.text);
    const notScheduledLinesBefore = notScheduledLineCount(this.text);
    while (bytes > this.maxBytes) {
      const newlineIndex = this.text.indexOf('\n');
      if (newlineIndex !== -1 && newlineIndex < this.text.length - 1) {
        // Drop the oldest whole line.
        bytes -= Buffer.byteLength(this.text.slice(0, newlineIndex + 1), 'utf8');
        this.text = this.text.slice(newlineIndex + 1);
        continue;
      }
      // A single line larger than the whole budget: keep its newest bytes.
      // The cut is made on the encoded bytes, not on the string. A byte count
      // is not a valid code-unit index once the text stops being ASCII, and
      // using it as one overshoots: a tail of 4-byte emoji cuts to empty,
      // losing the whole diagnostic. Advancing past continuation bytes puts
      // the cut on a character boundary, so nothing is split and nothing
      // decodes to U+FFFD.
      const encoded = Buffer.from(this.text, 'utf8');
      let start = encoded.length - this.maxBytes;
      while (start < encoded.length && (encoded[start] & 0xc0) === 0x80) start += 1;
      this.text = encoded.subarray(start).toString('utf8');
      bytes = Buffer.byteLength(this.text, 'utf8');
    }
    this.watchdogLinesDropped += watchdogLinesBefore - watchdogLineCount(this.text);
    this.notScheduledLinesDropped += notScheduledLinesBefore - notScheduledLineCount(this.text);
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Either separator, raw or percent-encoded (a whole path passed through
 *  `encodeURIComponent`, as in a query string). */
const SEPARATOR_PATTERN = '(?:[\\\\/]|%2[Ff]|%5[Cc])+';

/** A path with its trailing separators cut off. A drive root (`D:\`, `/`)
 *  comes out as a bare drive letter or the empty string. */
export function trimTrailingSeparators(rawPath: string): string {
  return rawPath.replace(/[\\/]+$/, '');
}

/** One percent-encoded byte, its hex digits in either case. */
function encodedBytePattern(byte: number): string {
  const hexDigits = byte.toString(16).toUpperCase().padStart(2, '0');
  return `%${hexDigits.replace(/[A-F]/g, (hexLetter) => `[${hexLetter}${hexLetter.toLowerCase()}]`)}`;
}

/** One character, matching its percent-encoded UTF-8 bytes too, and for a
 *  space the `+` of a form-encoded query string. A file URL writes a space as
 *  `%20` and `C:` as `C%3A` in some encoders, so the raw spelling alone missed
 *  a home or project folder with a space or an accent in it. Encoders disagree
 *  on what they leave alone (`URLSearchParams` encodes `~`, `(` and `!`, and
 *  `encodeURIComponent` does not), so every character outside the set no
 *  encoder touches gets both spellings. */
function characterPattern(character: string): string {
  const literal = escapeRegExp(character);
  if (/^[A-Za-z0-9_.-]$/.test(character)) return literal;
  // A lone surrogate has no UTF-8 encoding; match it as written.
  if (/^[\uD800-\uDFFF]$/.test(character)) return literal;
  const spellings = [literal, Array.from(Buffer.from(character, 'utf8'), encodedBytePattern).join('')];
  if (character === ' ') spellings.push('\\+');
  return `(?:${spellings.join('|')})`;
}

/** A global pattern matching every spelling of `pathToRedact`: either
 *  separator, raw or percent-encoded characters, and when `caseInsensitive` any
 *  letter case. A longer name that merely starts with the path (`/home/dev`
 *  inside `/home/developer`) does not match. Null for an empty path, which
 *  would otherwise match everywhere. The Sentry event redaction
 *  (src/main/analytics/redact-event-paths.ts) builds its project-root and home
 *  patterns here too, so a change here changes both rewrites. */
export function pathPattern(pathToRedact: string, caseInsensitive: boolean): RegExp | null {
  const trimmedPath = trimTrailingSeparators(pathToRedact);
  if (trimmedPath.length === 0) return null;
  // Build each SEGMENT character by character and rejoin with the separator
  // pattern, so no escaped intermediate form has to be pattern-matched.
  const segmentPatterns = trimmedPath
    .split(/[\\/]+/)
    .map((segment) => Array.from(segment).map(characterPattern).join(''));
  return new RegExp(`${segmentPatterns.join(SEPARATOR_PATTERN)}(?![\\w-])`, caseInsensitive ? 'gi' : 'g');
}

/** Replace every spelling of the home directory that `pathPattern` matches
 *  (either separator, raw or percent-encoded characters, and on Windows any
 *  letter case) with `~`. A longer name that merely starts with the home path
 *  (`/home/dev` inside `/home/developer`) is left alone. */
export function redactHomeDirectory(
  text: string,
  homeDirectory: string = os.homedir(),
  caseInsensitive: boolean = process.platform === 'win32',
): string {
  if (text.length === 0) return text;
  const pattern = pathPattern(homeDirectory, caseInsensitive);
  return pattern ? text.replace(pattern, '~') : text;
}

/** The line that best explains a crash, for the in-app signal: the first line
 *  naming an error, else the first non-empty line, cut to `maxLength`. */
export function summarizeStderrTail(tail: string, maxLength = 160): string | null {
  const lines = tail
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (lines.length === 0) return null;
  const chosen = lines.find((line) => /error/i.test(line)) ?? lines[0];
  // Math.max, because a negative second argument to slice counts from the end
  // and would return nearly the whole line for a caller asking for a tiny cap.
  return chosen.length > maxLength ? `${chosen.slice(0, Math.max(0, maxLength - 3))}...` : chosen;
}

/** What every line the event-loop watchdog writes contains, in the retrieval
 *  worker and the pty host alike.
 *  The watchdog builds its line from this and `watchdogLine` looks for it, so
 *  the two cannot drift. Lives here because main reads it, and main must not
 *  import the watchdog's thread module. */
export const EVENT_LOOP_HELD_PHRASE = 'event loop held';

/** What the watchdog writes when its own check fired late: the whole process,
 *  both threads, was not run, which is not a held loop. Deliberately shares no
 *  words with `EVENT_LOOP_HELD_PHRASE`, so `watchdogLineCount` and
 *  `watchdogLine` never count it: the pty host's late-beat check and the
 *  retrieval client's checkpoint hold read only held lines (Sentry DESKTOP-43).
 *  `notScheduledLineCount` counts it on its own, for the timers that treat a
 *  gap the process reported as scheduling (Sentry DESKTOP-63 on 0.67.0). */
export const PROCESS_NOT_SCHEDULED_PHRASE = 'process not scheduled for';

/** How many not-scheduled lines a `StderrTail` keeps. The watchdog writes one
 *  for every late check, and a process the OS keeps throttling is late on
 *  nearly every check, so a line each time would fill the 8 KB tail and push
 *  out what else the worker wrote. The tail keeps the newest few for the report
 *  and `notScheduledLinesSeen` still counts every one. */
export const NOT_SCHEDULED_LINES_KEPT = 4;

/** How many not-scheduled lines a stderr tail holds. A caller deciding whether a
 *  gap landed inside a window counts with `StderrTail.notScheduledLinesSeen`. */
export function notScheduledLineCount(tail: string): number {
  return phraseCount(tail, PROCESS_NOT_SCHEDULED_PHRASE);
}

/** How many watchdog lines a stderr tail holds. A caller that counts before and
 *  after a stall can tell a line the stall wrote from an older one still in the
 *  tail. A trim can drop an old line as a new one lands, which reads as none.
 *  That only costs a label (the heartbeat report's `heldStep`); a caller that
 *  decides whether to report at all counts with `StderrTail.watchdogLinesSeen`. */
export function watchdogLineCount(tail: string): number {
  return phraseCount(tail, EVENT_LOOP_HELD_PHRASE);
}

function phraseCount(tail: string, phrase: string): number {
  let count = 0;
  let index = tail.indexOf(phrase);
  while (index !== -1) {
    count += 1;
    index = tail.indexOf(phrase, index + phrase.length);
  }
  return count;
}

/** The newest watchdog line in a stderr tail, or null when there is none. */
export function watchdogLine(tail: string): string | null {
  const lines = tail.split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    if (lines[index].includes(EVENT_LOOP_HELD_PHRASE)) return lines[index].trim();
  }
  return null;
}

/** Drain a forked worker's piped stderr into `tail`. Draining is mandatory:
 *  once the OS pipe buffer fills, an undrained pipe blocks the child on its
 *  next write. `passThrough` re-emits each chunk on this process's stderr so a
 *  dev terminal still shows the worker's output the way `inherit` did; it
 *  writes the raw stream rather than `console.error`, so the log mirror does
 *  not persist every worker line as an error entry. The stream's end (or
 *  close, or a broken pipe) marks the tail drained, which is what the restart
 *  policy waits for before it logs a crash. */
export function captureWorkerStderr(
  child: { stderr: NodeJS.ReadableStream | null },
  tail: StderrTail,
  passThrough: boolean,
): void {
  const stream = child.stderr;
  if (!stream) return;
  tail.markStreamOpen();
  stream.on('data', (chunk: Buffer | string) => {
    tail.append(chunk);
    if (!passThrough) return;
    try {
      process.stderr.write(chunk);
    } catch {
      // A dev terminal that has gone away is not the worker's problem.
    }
  });
  const markEnded = (): void => tail.markStreamEnded();
  stream.on('end', markEnded);
  stream.on('close', markEnded);
  stream.on('error', () => {
    // A broken pipe from a dying child is expected; the exit handler owns it.
    // Nothing more will arrive, so the tail is as complete as it will get.
    markEnded();
  });
}
