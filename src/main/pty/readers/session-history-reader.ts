import { promises as fsPromises } from 'node:fs';
import { FileWatcher } from './file-watcher';
import { timeSyncWork } from '../../diagnostics/event-loop-lag';
import { Activity } from '../../../shared/types';
import type {
  SessionUsage,
  SessionEvent,
  SessionHistoryParseResult,
  AdapterRuntimeStrategy,
  StoredCliTarget,
} from '../../../shared/types';
import { isDefectOrEnvironmentFailure } from '../../analytics/handled-report';
import { sessionManagerReporter } from '../session-manager-report';

type SessionHistoryHook = NonNullable<AdapterRuntimeStrategy['sessionHistory']>;

/**
 * Generic callback primitives that SessionHistoryReader uses to push
 * parsed telemetry into the rest of the system. None of these mention
 * session-history - they're generic enough that SessionTelemetry (or any
 * future consumer) can implement them without knowing where the data
 * originated. This is the key separation of concerns that keeps
 * session-history logic isolated from core session infrastructure.
 */
export interface SessionHistoryReaderCallbacks {
  /** A usage snapshot arrived. Partial - merge with existing cache entry. */
  onUsageUpdate(sessionId: string, usage: Partial<SessionUsage>): void;
  /** New events to append to the session event log and dispatch through the state machine. */
  onEvents(sessionId: string, events: SessionEvent[]): void;
  /** Explicit activity transition hint. */
  onActivity(sessionId: string, activity: Activity): void;
  /**
   * Fired once per session the first time a parsed result arrives
   * successfully. Consumers use this to suppress any fallback
   * activity-detection mechanisms (e.g. PTY silence timers) now that
   * authoritative telemetry is flowing.
   */
  onFirstTelemetry(sessionId: string): void;
}

export interface SessionHistoryAttachOptions {
  sessionId: string;
  agentSessionId: string;
  cwd: string;
  hook: SessionHistoryHook;
  /** Optional agent name for diagnostic log messages. */
  agentName?: string;
  /** Where the session's CLI runs when it is not this machine (a WSL distro); its history file is there. */
  cliTarget?: StoredCliTarget | null;
  /** The session's own stamp (`ManagedSession.reportsBackgroundCommands`), handed to the hook's `createParse`. */
  reportsBackgroundCommands?: boolean;
  /**
   * Start tailing from END-OF-FILE instead of the start. Set for a RESUME of an
   * append-mode history: the pre-existing content is the PRE-suspend
   * conversation, whose last entry is STALE occupancy (Claude prunes/recomputes
   * context on resume). Starting at EOF means only entries appended AFTER this
   * resume produce usage, so the card shows honest post-resume tokens (or the
   * spawn-time model seed alone until the first fresh entry) instead of a stale
   * pre-suspend snapshot. Ignored for full-rewrite hooks (Gemini), which always
   * read the whole file.
   */
  startAtEnd?: boolean;
  /**
   * Keep locating a file that does not exist yet for as long as this returns
   * true, instead of falling back after the hook's own `locate` gives up. Set
   * for a conversation a SessionStart hook moved to (a `/clear`): Qwen creates
   * its chat file with the first record, the user's next prompt, which can come
   * at any point in the session's life. A PTY exit leaves the reader attached
   * (`detachOnPtyExit`), so this is what ends the wait there.
   */
  waitForFile?: () => boolean;
}

/** The pause between two `locate` rounds of a `waitForFile` attach. */
const WAIT_FOR_FILE_RETRY_MS = 1_000;

interface WatcherState {
  watcher: FileWatcher;
  filePath: string;
  cursor: number;
  handoffDone: boolean;
  parse: SessionHistoryHook['parse'];
  isFullRewrite: boolean;
  /** True when this watcher started at EOF (a resume). See attach options. */
  startedAtEnd: boolean;
  /**
   * True when a resume (startAtEnd) watcher could not stat the file to find EOF
   * at attach time (a transient race just after locate confirmed existence).
   * The first change establishes the cursor at the then-current EOF instead of
   * reading pre-existing (stale pre-suspend) content from byte 0.
   */
  deferEofInit: boolean;
  /** This session's reads, one after another, so changes dispatch in order. */
  chain: Promise<void>;
}

/**
 * Dispatch a parsed SessionHistoryParseResult into the callback primitives.
 *
 * Extracted as a standalone exported function so unit tests can verify
 * the fan-out logic without setting up real filesystem state. Pure -
 * no I/O, no timers, no side effects beyond the callbacks themselves.
 */
export function dispatchSessionHistoryResult(
  sessionId: string,
  result: SessionHistoryParseResult,
  callbacks: SessionHistoryReaderCallbacks,
): void {
  if (result.usage) {
    callbacks.onUsageUpdate(sessionId, result.usage);
  }
  if (result.events.length > 0) {
    callbacks.onEvents(sessionId, result.events);
  }
  if (result.activity === Activity.Thinking || result.activity === Activity.Idle) {
    callbacks.onActivity(sessionId, result.activity);
  }
}

/**
 * Watches each active session's native session history file (Codex
 * rollout.jsonl, Gemini session.json), tails new content on change,
 * and dispatches parsed telemetry via the generic callback primitives.
 *
 * Owns all session-history-specific logic in one place so SessionManager
 * and SessionTelemetry can remain free of session-history vocabulary.
 * Composed by SessionManager alongside SessionTelemetry, PtyBufferManager,
 * and the other per-session subsystems.
 *
 * Cross-platform: uses FileWatcher (fs.watch + polling fallback) so
 * behavior is identical on macOS, Linux, and Windows. No shell-outs.
 * CRLF-tolerant (handled by the adapter parsers).
 */
export class SessionHistoryReader {
  private states = new Map<string, WatcherState>();
  /**
   * Sessions with an attach() in flight (the async locate() and the first
   * read), each with that call's token. detach() drops the entry, which
   * cancels the call: it checks its token after every await and bails once
   * it no longer owns the entry. An attach() after that detach starts clean
   * instead of returning early behind the cancelled one, which is how a moved
   * conversation's detach-then-attach works while the first attach still runs.
   */
  private pending = new Map<string, symbol>();

  constructor(private readonly callbacks: SessionHistoryReaderCallbacks) {}

  /**
   * Locate the session history file for a session and start tailing it.
   * Called once per session after the PTY scraper captures the
   * agent-reported UUID. Subsequent calls for the same sessionId are
   * no-ops.
   *
   * Fire-and-forget: all errors are logged and degrade gracefully
   * (the session still runs via whatever fallback the consumer has
   * configured - typically PtyActivityTracker).
   */
  async attach(options: SessionHistoryAttachOptions): Promise<void> {
    const { sessionId, agentSessionId, cwd, hook, agentName } = options;
    if (this.states.has(sessionId) || this.pending.has(sessionId)) return;

    const token = Symbol(sessionId);
    this.pending.set(sessionId, token);
    // False once a detach cancelled this attach (and maybe a newer one began).
    const isCurrent = (): boolean => this.pending.get(sessionId) === token;
    try {
      let resolvedPath: string | null;
      for (;;) {
        try {
          resolvedPath = await hook.locate({ agentSessionId, cwd, cliTarget: options.cliTarget ?? null });
        } catch (error) {
          // A file that is not there yet answers null, so a throw is the adapter's
          // locator: the session runs with no model, tokens or context shown. A locator
          // also runs other programs (a CLI's own listing, a distro's shell), whose
          // failure is a plain Error and theirs, so only a defect or an errno reports.
          if (isDefectOrEnvironmentFailure(error)) {
            sessionManagerReporter.report(error, { tags: { stage: 'history_locate' } });
          }
          console.warn(`[session-history] locate threw for session=${sessionId.slice(0, 8)}:`, error);
          return;
        }
        // Detach may have been called while we were awaiting locate.
        if (!isCurrent()) return;
        if (resolvedPath || !options.waitForFile?.()) break;
        await new Promise((resolve) => setTimeout(resolve, WAIT_FOR_FILE_RETRY_MS));
        if (!isCurrent()) return;
      }

      if (!resolvedPath) {
        console.log(`[session-history] no history file found for session=${sessionId.slice(0, 8)} agent=${agentName ?? 'unknown'} - falling back to PTY activity tracker`);
        return;
      }

      // For a resume of an append-mode history, start the cursor at EOF so the
      // stale pre-suspend content is never parsed - only fresh appended entries
      // produce usage. Full-rewrite hooks always read the whole file, so the
      // flag does not apply to them.
      const startAtEnd = options.startAtEnd === true && !hook.isFullRewrite;
      let initialCursor = 0;
      let deferEofInit = false;
      if (startAtEnd) {
        try {
          initialCursor = (await fsPromises.stat(resolvedPath)).size;
        } catch (err) {
          // report-ok: a transient lock or rename race on the stat, and the first change
          // re-anchors the cursor at the file's end, so nothing stale is read.
          // Could not stat to find EOF (a transient lock / AV / rename race in
          // the window between locate confirming existence and here). Reading
          // from 0 would surface the stale pre-suspend tail this flag exists to
          // suppress, so defer: leave the cursor at 0 but mark it so the first
          // change re-anchors to the then-current EOF instead of reading byte 0.
          console.warn(`[session-history] stat failed for startAtEnd resume of session=${sessionId.slice(0, 8)} - deferring EOF cursor to first change:`, err);
          initialCursor = 0;
          deferEofInit = true;
        }
      }

      const state: WatcherState = {
        // Placeholder - the FileWatcher reference is assigned below so
        // its onChange callback can close over the same state object.
        watcher: null as unknown as FileWatcher,
        filePath: resolvedPath,
        cursor: initialCursor,
        handoffDone: false,
        parse: hook.createParse?.({ reportsBackgroundCommands: options.reportsBackgroundCommands === true }) ?? hook.parse,
        isFullRewrite: hook.isFullRewrite,
        startedAtEnd: startAtEnd,
        deferEofInit,
        chain: Promise.resolve(),
      };

      // The stat above awaited too: a detach meanwhile cancels the attach.
      if (!isCurrent()) return;
      state.watcher = new FileWatcher({
        filePath: resolvedPath,
        onChange: () => this.scheduleChange(sessionId, state, 'history:change'),
      });
      this.states.set(sessionId, state);

      // Trigger an initial read immediately - FileWatcher only fires on
      // subsequent changes, but the file likely has content already. The
      // attach resolves once it has been read.
      this.scheduleChange(sessionId, state, 'history:initial');
      await state.chain;
    } finally {
      // A newer attach after a detach owns the entry now; leave it alone.
      if (isCurrent()) this.pending.delete(sessionId);
    }
  }

  /**
   * Stop watching a session's history file and release its state.
   * Idempotent - safe to call even if attach was never called or has
   * already been detached. Signals in-flight attach calls to bail.
   */
  detach(sessionId: string): void {
    // Cancel any in-flight attach: it bails once it no longer owns its entry.
    this.pending.delete(sessionId);
    const state = this.states.get(sessionId);
    if (!state) return;
    state.watcher.close();
    this.states.delete(sessionId);
  }

  /**
   * Close every active watcher and clear all state. Called during
   * shutdown to release fs.watch handles promptly.
   */
  disposeAll(): void {
    for (const state of this.states.values()) {
      state.watcher.close();
    }
    this.states.clear();
    this.pending.clear();
  }

  /**
   * True if a session currently has an active watcher. Used by
   * SessionManager to avoid redundant attach calls and by tests.
   */
  isAttached(sessionId: string): boolean {
    return this.states.has(sessionId);
  }

  /** Queue a read behind any still running for this session. */
  private scheduleChange(sessionId: string, state: WatcherState, label: string): void {
    state.chain = state.chain.then(() => this.processChange(sessionId, state, label));
  }

  /**
   * Read new content from a session history file and dispatch parsed
   * telemetry via the callback primitives. Handles both append-mode
   * (Codex: cursor-tracked byte reads) and full-rewrite mode
   * (Gemini: whole-file reads). The reads are asynchronous; the parse and
   * dispatch are timed under `label`. All errors are swallowed with a WARN
   * log so watcher failures never break the session.
   */
  private async processChange(sessionId: string, state: WatcherState, label: string): Promise<void> {
    try {
      let chunk: string;
      let mode: 'full' | 'append';

      if (state.isFullRewrite) {
        chunk = await fsPromises.readFile(state.filePath, 'utf-8');
        mode = 'full';
      } else {
        const stat = await fsPromises.stat(state.filePath);
        if (this.states.get(sessionId) !== state) return;
        // A resume watcher whose attach-time stat failed: anchor the cursor at
        // the current EOF now (the stat here succeeded) and skip this round, so
        // pre-existing pre-suspend content is never read from byte 0. Only
        // entries appended after this point produce usage.
        if (state.deferEofInit) {
          state.deferEofInit = false;
          state.cursor = stat.size;
          return;
        }
        // Truncation guard: if the file shrank (log rotation, manual
        // edit, or a same-name replacement), re-read rather than skipping
        // content or reading garbage beyond EOF. For a normal watcher reset
        // to 0 (read from the start); for a resume watcher (started at EOF)
        // reset to the NEW size so pre-resume content is never re-parsed.
        if (stat.size < state.cursor) {
          const resetTo = state.startedAtEnd ? stat.size : 0;
          console.warn(`[session-history] ${state.filePath} shrank from ${state.cursor} to ${stat.size} bytes for session=${sessionId.slice(0, 8)} - resetting cursor to ${resetTo}`);
          state.cursor = resetTo;
        }
        if (stat.size <= state.cursor) return;
        const length = stat.size - state.cursor;
        const buffer = Buffer.alloc(length);
        const handle = await fsPromises.open(state.filePath, 'r');
        try {
          await handle.read(buffer, 0, length, state.cursor);
        } finally {
          await handle.close();
        }
        state.cursor = stat.size;
        chunk = buffer.toString('utf-8');
        mode = 'append';
      }
      // Detached while the read was out.
      if (this.states.get(sessionId) !== state || !chunk) return;

      try {
        timeSyncWork(label, () => {
          const result: SessionHistoryParseResult = state.parse(chunk, mode);
          dispatchSessionHistoryResult(sessionId, result, this.callbacks);
        });

        // First successful parse - notify the consumer so it can suppress
        // any fallback activity trackers now that authoritative telemetry
        // is flowing.
        if (!state.handoffDone) {
          state.handoffDone = true;
          this.callbacks.onFirstTelemetry(sessionId);
        }
      } catch (error) {
        // The read worked and the cursor has moved on, so this is the adapter's
        // parser or a consumer: this change's usage and events are lost, and the
        // card shows a stale model, token count or activity.
        sessionManagerReporter.report(error, { tags: { stage: 'history_parse' } });
        console.warn(`[session-history] processChange failed for session=${sessionId.slice(0, 8)}:`, error);
      }
    } catch (err) {
      // report-ok: only the file read reaches this catch, since the parse and the
      // dispatch report in their own above. A history file that is gone closes the
      // watcher, and one held for a moment is read again on the next change.
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        // A detached tail's queued read can land after a newer attach began, and
        // its file going away says nothing about the file the session tails now.
        if (this.states.get(sessionId) !== state) return;
        console.warn(`[session-history] ${state.filePath} disappeared for session=${sessionId.slice(0, 8)}, closing watcher`);
        this.detach(sessionId);
      } else {
        console.warn(`[session-history] processChange failed for session=${sessionId.slice(0, 8)}:`, err);
      }
    }
  }
}
