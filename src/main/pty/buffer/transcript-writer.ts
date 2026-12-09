/** Where one project's transcript pieces go (`TranscriptRepository`). */
export interface TranscriptSink {
  appendChunk(sessionId: string, chunk: string): void;
}

// The ANSI/control-code stripper now lives in shared/ so the renderer and the
// shared transcript formatter can reuse it. Re-exported here to keep the PTY
// lifecycle import sites (resize-manager, session-id-manager, tests) stable.
import { TRAILING_PARTIAL_ESCAPE, carryForPartialEscape, stripAnsiEscapes } from '../../../shared/terminal/ansi-strip';
import { timeSyncWork } from '../../diagnostics/event-loop-lag';
export { stripAnsiEscapes };

/**
 * Splits a chunk of raw PTY data around alternate-screen toggles, returning
 * only the segments emitted while NOT in the alternate buffer.
 *
 * TUI agents (Claude Code, Codex, etc.) enter the alt buffer then redraw
 * the entire screen on every keystroke and animation frame. The redrawn
 * plain text is identical each time, so without filtering the transcript
 * would fill with dozens of duplicated copies. We treat alt-screen content
 * as ephemeral and drop it; only the pre-TUI banner and post-TUI exit
 * messages persist.
 *
 * Recognized toggle sequences:
 *   ESC [ ? 1049 h/l - smcup-style alt-screen on/off (modern, used by xterm)
 *   ESC [ ? 1047 h/l - older alt-screen on/off
 *   ESC [ ?   47 h/l - oldest alt-screen on/off (vt220)
 *
 * Threads the alt-screen state across calls via the `inAltAtStart` flag and
 * returns the resulting state via `inAltAtEnd`. The regex is constructed
 * inside the function so callers can never accidentally inherit a stale
 * `lastIndex` from another caller.
 *
 * Exported for unit testing.
 */
export function filterAltScreenContent(
  data: string,
  inAltAtStart: boolean,
): { content: string; inAltAtEnd: boolean } {
  const toggleRegex = /\x1b\[\?(?:1049|1047|47)([hl])/g;
  let cursor = 0;
  let currentlyInAlt = inAltAtStart;
  let captured = '';
  let match: RegExpExecArray | null;
  while ((match = toggleRegex.exec(data)) !== null) {
    if (!currentlyInAlt && match.index > cursor) {
      captured += data.slice(cursor, match.index);
    }
    currentlyInAlt = match[1] === 'h';
    cursor = toggleRegex.lastIndex;
  }
  if (!currentlyInAlt && cursor < data.length) {
    captured += data.slice(cursor);
  }
  return { content: captured, inAltAtEnd: currentlyInAlt };
}

/**
 * Streams ANSI-stripped PTY output to SQLite incrementally.
 *
 * Hooks directly into the PTY data stream as a separate consumer
 * (alongside PtyBufferManager). Maintains its own pending buffer per session,
 * independent of PtyBufferManager's 512KB ring buffer. This ensures long
 * sessions (2+ hours) capture the full transcript even after the ring buffer
 * evicts old content.
 *
 * Drops content emitted while the agent is in the alternate-screen buffer
 * (TUI mode) since redraws would otherwise produce dozens of duplicate copies
 * of the same plain text. Pre-TUI banner and post-TUI exit messages survive.
 *
 * Flushes to the database every 30 seconds (debounced), or immediately once a
 * session's pending buffer exceeds 64KB. At worst, a crash loses the last 30
 * seconds or 64KB of output, whichever is smaller.
 *
 * Each session's flushes go to its OWN project's database, whichever project
 * is focused: the project is read once, on the session's first output, so the
 * final flush after the session leaves the registry still routes. (One writer
 * used to be rebound to the focused project on every open, which sent a
 * background project's live transcript into the wrong database.)
 */
export class TranscriptWriter {
  /** Per-session pending data not yet flushed to DB. */
  private pending = new Map<string, string>();
  private flushTimers = new Map<string, NodeJS.Timeout>();
  /** Each session's project, read on its first output. */
  private projectBySession = new Map<string, string>();
  /** Tracks whether each session is currently in the alternate-screen buffer.
   *  Threads across onData calls so a toggle in one chunk affects subsequent
   *  chunks. */
  private inAltScreen = new Map<string, boolean>();
  /** The escape sequence each session's last chunk ended inside, held for its next. */
  private partialEscape = new Map<string, string>();

  private static readonly FLUSH_INTERVAL_MS = 30_000;
  /** Early-flush threshold for the per-session pending buffer, in UTF-16 code
   *  units (string .length - same convention as PtyBufferManager's
   *  MAX_BYTES_PER_FLUSH). Every other PTY buffer is byte-capped; without this
   *  a high-volume session accumulates unbounded text for the full 30s
   *  debounce window. Alt-screen redraws are dropped before accumulation, so
   *  only genuinely large plain-text output trips the cap. 64KB, since a flush
   *  is one INSERT on main and a 256KB one measured up to 15 ms. Public (not
   *  private) so tests exercise the real threshold instead of mirroring it. */
  static readonly MAX_PENDING_CHARS = 64 * 1024;

  /**
   * @param projectOf the project a session belongs to, or null (a transient
   *   Command Terminal session, which keeps no transcript)
   * @param sinkFor where a project's transcripts are written, or null while
   *   its database is not open (a deleted project: the flush is dropped
   *   rather than creating the file again)
   */
  /** A flush that failed is logged once per writer: a database that refuses one refuses them all. */
  private flushFailureLogged = false;

  /**
   * @param onFlushFailed told of every failed flush, for the host to relay to main
   *   (`host-handled-error.ts`), which reports it once
   */
  constructor(
    private readonly projectOf: (sessionId: string) => string | null,
    private readonly sinkFor: (projectId: string) => TranscriptSink | null,
    private readonly onFlushFailed: (error: unknown) => void = () => undefined,
  ) {}

  /**
   * Called on every PTY data chunk (same event source as PtyBufferManager).
   * Filters out alternate-screen content, strips ANSI codes from what
   * remains, and accumulates in the pending buffer. Debounces DB writes to
   * every 30 seconds.
   */
  onData(sessionId: string, data: string): void {
    if (!this.projectBySession.has(sessionId)) {
      const projectId = this.projectOf(sessionId);
      if (projectId) this.projectBySession.set(sessionId, projectId);
    }
    const inAltAtStart = this.inAltScreen.get(sessionId) ?? false;
    const { content, inAltAtEnd } = filterAltScreenContent(data, inAltAtStart);
    this.inAltScreen.set(sessionId, inAltAtEnd);
    if (!content) return;

    // A stripper needs a sequence whole, so the part cut off at this chunk's end
    // waits for the next. Stripped apart, a split OSC 8 would store its URL as text.
    const held = (this.partialEscape.get(sessionId) ?? '') + content;
    const partial = held.match(TRAILING_PARTIAL_ESCAPE)?.[0] ?? '';
    this.partialEscape.set(sessionId, carryForPartialEscape(partial));
    const stripped = stripAnsiEscapes(partial ? held.slice(0, -partial.length) : held);
    if (!stripped) return;

    const existing = this.pending.get(sessionId) ?? '';
    const combined = existing + stripped;
    this.pending.set(sessionId, combined);

    // Early flush: don't let a flooding session hold an unbounded string for
    // the whole debounce window. flush() clears the pending timer itself.
    if (combined.length >= TranscriptWriter.MAX_PENDING_CHARS) {
      this.flush(sessionId);
      return;
    }

    // Debounce: schedule flush if not already scheduled
    if (!this.flushTimers.has(sessionId)) {
      const timer = setTimeout(() => this.flush(sessionId), TranscriptWriter.FLUSH_INTERVAL_MS);
      this.flushTimers.set(sessionId, timer);
    }
  }

  /** Flush pending data for a session to its project's database, as one piece. */
  flush(sessionId: string): void {
    const timer = this.flushTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.flushTimers.delete(sessionId);
    }

    const chunk = this.pending.get(sessionId);
    if (!chunk) return;
    this.pending.set(sessionId, '');

    const projectId = this.projectBySession.get(sessionId);
    if (!projectId) return;
    try {
      // The first flush for a project opens its database, and every flush runs
      // a synchronous INSERT, both on the host's terminal thread. Two labels in
      // the lag report, so a slow one says which. The one 1.3 s flush seen (1 of
      // 172) was all INSERT on a connection already open. Its cause was not
      // measured: no write transaction held the lock past 438 ms that day, so
      // the busy timeout stays as it is.
      const sink = timeSyncWork('transcript:open', () => this.sinkFor(projectId));
      timeSyncWork('transcript:flush', () => sink?.appendChunk(sessionId, chunk));
    } catch (error) {
      // report-ok: onFlushFailed below is the host core's relay of the fixed code
      // transcript_flush, which main reports. A failed DB write must not crash the
      // session. The chunk is lost to the viewer, search and the token ledger.
      if (!this.flushFailureLogged) {
        this.flushFailureLogged = true;
        console.error(`[TranscriptWriter] Failed to flush transcript for ${sessionId.slice(0, 8)}:`, error);
      }
      try {
        this.onFlushFailed(error);
      } catch {
        // report-ok: onFlushFailed is the report; its own throw must not replace the flush failure.
      }
    }
  }

  /**
   * Final flush at session suspend/exit. Ensures all pending data is written.
   */
  finalize(sessionId: string): void {
    this.flush(sessionId);
  }

  /**
   * Clean up on session removal. Flushes remaining data and clears state.
   */
  remove(sessionId: string): void {
    this.finalize(sessionId);
    this.pending.delete(sessionId);
    this.projectBySession.delete(sessionId);
    this.inAltScreen.delete(sessionId);
    this.partialEscape.delete(sessionId);
  }

  /**
   * Clean up all sessions. Called during shutdown.
   */
  finalizeAll(): void {
    for (const sessionId of this.pending.keys()) {
      this.finalize(sessionId);
    }
  }
}
