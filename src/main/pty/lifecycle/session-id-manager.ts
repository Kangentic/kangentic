import path from 'node:path';
import { stripAnsiEscapes } from '../buffer/transcript-writer';
import { AGENT_START_CEILING_MS } from './agent-output-tracker';
import { KILL_GRACE_MS } from './deferred-kill';
import { matchUnquotedSessionId } from './quoted-session-ids';
import type { AgentParser, FolderScanCandidate, StoredCliTarget } from '../../../shared/types';

/**
 * Chunk-boundary-safe scanner for extracting agent session IDs from PTY output.
 *
 * PTY data arrives in arbitrary chunks. On Windows ConPTY that flushes at
 * ~4KB boundaries, a UUID printed at exactly the boundary splits across two
 * chunks and a per-chunk regex misses it. This scanner maintains a rolling
 * window (default 8KB = 2x ConPTY chunk size) of the most recent output and
 * runs the adapter's regex against the concatenation, so matches spanning any
 * single chunk boundary are preserved.
 *
 * ANSI escape sequences are stripped before matching so Windows ConPTY
 * cursor-positioning that interleaves with printable characters doesn't
 * break regexes that work on Unix pty.
 *
 * Used exclusively by SessionIdManager below. Exported so tests can
 * drive it directly against edge cases.
 */
export class SessionIdScanner {
  /** Rolling buffer of the most recent PTY output (capped at `bufferMax`). */
  private buffer = '';

  constructor(private readonly bufferMax: number = 8192) {}

  /**
   * Feed a raw PTY chunk. Returns the captured session ID on first match,
   * or null. Caller should stop invoking after a non-null return.
   *
   * `quotedSessionIds` are the ids Kangentic sent to the session, which its
   * terminal echoes (`quotedIdTokens`). They are passed over in the text that
   * is matched, never in the buffer, so an id that is only half in is judged
   * again with the next chunk.
   */
  scanChunk(
    data: string,
    fromOutput: (text: string) => string | null,
    quotedSessionIds: readonly string[] = [],
  ): string | null {
    let combined = this.buffer + data;
    if (combined.length > this.bufferMax) {
      combined = combined.slice(combined.length - this.bufferMax);
    }
    this.buffer = combined;
    return matchUnquotedSessionId(stripAnsiEscapes(combined), fromOutput, quotedSessionIds);
  }

  /**
   * Scan the PTY's own output once at suspend time. Does not mutate
   * the rolling buffer. Used as the last-resort fallback after the PTY exits.
   */
  scanScrollback(
    scrollback: string,
    fromOutput: (text: string) => string | null,
    quotedSessionIds: readonly string[] = [],
  ): string | null {
    return matchUnquotedSessionId(stripAnsiEscapes(scrollback), fromOutput, quotedSessionIds);
  }

  /** Free the rolling buffer once a capture has succeeded. */
  reset(): void {
    this.buffer = '';
  }
}

/**
 * Which capture path delivered an agent session id. `hook` is the agent's own
 * hook payload (`sessionId.fromHook`), `status` its status line,
 * `status_first` a status line's id taken only as the first one
 * (`SessionUsage.firstCaptureSessionId`, Antigravity), `output` the
 * live PTY stream scan, `scrollback` the suspend-time scan of the whole
 * scrollback, `filesystem` a file the agent wrote, `index` an id worked out
 * from a CLI's session index on a host. `unknown` is an id the row holds that
 * reached no `noteCaptured`. The late report sends it, so a report says which
 * path the id finally came through (Sentry DESKTOP-4J could not).
 */
export const SESSION_ID_CAPTURE_SOURCES = ['hook', 'status', 'status_first', 'output', 'scrollback', 'filesystem', 'index', 'unknown'] as const;
export type SessionIdCaptureSource = typeof SESSION_ID_CAPTURE_SOURCES[number];

export interface SessionIdManagerCallbacks {
  hasAgentSessionId(sessionId: string): boolean;
  notifyAgentSessionId(sessionId: string, capturedId: string, source: SessionIdCaptureSource): void;
  /** True if the session is still in the SessionManager map. Used to
   *  avoid logging a capture for a session that was killed while the
   *  filesystem promise was in flight. */
  sessionExists(sessionId: string): boolean;
  /** The agent session id a session already holds, or null. Read to tell
   *  whether a folder scan's match could be another session's, and whether an
   *  id was captured at all. */
  agentSessionIdOf(sessionId: string): string | null;
  /**
   * The agent session ids other sessions of this run hold or held, never this
   * session's own. Passed to a folder scan as `claimedSessionIds`, so a scan that
   * runs long passes over a sibling's conversation instead of taking it. Main
   * always passes it; a manager built without it (a unit test's) hands the scan
   * no getter, and the scan then skips nothing.
   */
  claimedSessionIdsBesides?(sessionId: string): ReadonlySet<string>;
  /**
   * When the session's shell ran the typed line (its `agentOutputAt`, epoch ms),
   * or null while it has not. A folder scan measures its window from it
   * (`typedLineRanAt`), and the folder-match check compares launches by it.
   * Without it (the pty host's copy, a unit test's) every launch reads as the spawn.
   */
  typedLineRanAt?(sessionId: string): number | null;
  /**
   * False only when nothing has gone into the session since its spawn: no opening
   * prompt, no key or paste, nothing Kangentic typed. Read for an agent that makes
   * its conversation at the first prompt, whose unprompted session owns no file.
   * Without it every session reads as prompted.
   */
  mayHaveBeenPrompted?(sessionId: string): boolean;
  /**
   * No capture path fired within the diagnostic window. Main snapshots the
   * session's facts here, while its row is certain to exist; it reports nothing
   * yet, since an id can still arrive. The pty host, which bundles this module
   * too, passes neither this nor `onCaptureOutcome`, and then nothing below the
   * window's local warning runs.
   */
  onCaptureWindowPassed?(sessionId: string): void;
  /** How a session past the window ended up: captured late, or never. Main reports it. */
  onCaptureOutcome?(sessionId: string, outcome: SessionIdCaptureOutcome): void;
}

/**
 * What the filesystem pathway did for a session. `dropped` is a match another
 * session could own (the folder-match check, or a scan that ended or is reported
 * while it still waits to learn whose a file is), `empty` a scan that found
 * nothing in its budget, `pending` one still polling.
 */
type FilesystemScanOutcome = 'none' | 'pending' | 'found' | 'empty' | 'dropped' | 'failed';

/** One spawn of a session with a capture strategy: where and when it started, and what its folder scan did. */
interface SpawnEntry {
  sessionId: string;
  folder: string;
  agentName: string;
  spawnedAt: number;
  filesystemScan: FilesystemScanOutcome;
  /** The adapter's `filesystemMatchWithinSpawnWindow`: its scan cannot take a session started a minute later. */
  matchWithinSpawnWindow: boolean;
  /** The adapter's `conversationStartsAtFirstPrompt`: an unprompted session of it owns no file. */
  startsAtFirstPrompt: boolean;
  /** The spawn's PTY exited (a suspend, a crash, the agent's own exit). Its folder scan stops. */
  exited: boolean;
  /** The spawn had an id of its own, kept for a removal that comes after its row is gone. */
  identified: boolean;
  /** Set once the session is removed. From then on its row is gone, or is another spawn's under the same id. */
  departure: SpawnDeparture | null;
  /** The files this spawn's scan asked about (`mayBeAnotherSessions`), by agent session id. */
  candidates: Map<string, FolderCandidate>;
}

/** What a spawn's row said as the session was removed. A row already gone reads as prompted, the side that gives no wrong id. */
interface SpawnDeparture {
  at: number;
  /** The latest its agent can have stamped a file: its PTY's exit, or the end of the kill's grace until that is seen. */
  lastStampAt: number;
  typedLineRanAt: number | null;
  neverPrompted: boolean;
}

/** What a scan was last told about one file it found. */
interface FolderCandidate {
  /**
   * `own`: no other session's, so the scan takes it. `in_doubt`: this session's
   * or a sibling's. `unprompted`: seen once, with no prompt recorded here yet.
   * `not_own`: there before this session's first prompt, which is final.
   */
  verdict: 'own' | 'in_doubt' | 'unprompted' | 'not_own';
  /** The drop was logged. Once for each file, since the scan asks on every pass. */
  warned: boolean;
}

/**
 * How long after its spawn a session may take to give its id before the miss is
 * noted. The report reads it too: a session started with no prompt gets the same
 * allowance counted from its first prompt (`reportSessionIdCaptureOutcome`).
 */
export const SESSION_ID_CAPTURE_WINDOW_MS = 30_000;

/**
 * How long after its spawn a session past the window may still report a late
 * capture. Past it, a session with no id (one paused and never removed, or a
 * long-running one) is reported as never captured. A folder scan that polls
 * until the first message (Kimi's) stops just inside it, so the report reads its
 * outcome settled.
 */
export const SESSION_ID_CAPTURE_CEILING_MS = 5 * 60_000;

/**
 * The end of a session whose id the diagnostic window did not see. Sentry
 * DESKTOP-36 reported at the window whether or not an id arrived after it, so it
 * could not tell late from never; this is reported once the answer is known.
 * Each carries the moment it was decided (`capturedAt`, `settledAt`, epoch ms),
 * so the report measures against the session's own timestamps without a clock.
 */
export type SessionIdCaptureOutcome =
  | { kind: 'late'; capturedAfterMs: number; capturedAt: number; capturedBy: SessionIdCaptureSource; filesystemScan: FilesystemScanOutcome }
  /** `removed`: the row went with no id. `ceiling`: still none `CAPTURE_CEILING_MS` after the spawn. */
  | { kind: 'never'; settledBy: 'removed' | 'ceiling'; settledAt: number; filesystemScan: FilesystemScanOutcome };

/** A folder, compared the way the file system compares it. */
function folderKey(cwd: string): string {
  const resolved = path.resolve(cwd);
  // Case-insensitive by default on Windows and macOS; a case-sensitive macOS
  // volume only makes two folders look like one, which drops a match, never
  // records a wrong one.
  return process.platform === 'linux' ? resolved : resolved.toLowerCase();
}

/**
 * Coordinates the pathways by which SessionManager learns an agent's
 * internal session ID (the value passed to `--resume`).
 *
 * Pathways, tried concurrently - first to produce a non-null ID wins:
 *   1. Filesystem - adapter polls a DB or rollout file (fire-and-forget
 *      Promise). Primary path for Codex 0.118 where PTY output and
 *      hooks are both unavailable.
 *   2. Stream/output - per-chunk rolling-buffer scanner matches a
 *      regex across chunk boundaries. Primary path for Claude.
 *   3. Scrollback fallback - at suspend time, scan the whole
 *      scrollback once. Catches late prints (Gemini's on-exit banner,
 *      Codex startup headers that the stream scanner missed).
 *   4. Hook (not handled here) - Claude Code's SessionStart hook
 *      writes the ID to status.json; read by StatusFileReader.
 *
 * Additionally, arm a 30s diagnostic timer on spawn. If none of the
 * capture paths fire by then, log a warning - regression canary for
 * adapter changes that silently break --resume. The report waits for the
 * answer: an id that arrives later is a late capture (`noteCaptured`), and a
 * session removed with none, or still without one at `CAPTURE_CEILING_MS`, is
 * one never captured (`onCaptureOutcome`).
 *
 * A filesystem match is the one pathway that can name ANOTHER session's id:
 * it finds the newest session file the agent wrote in a folder, and the
 * output and hook pathways read the session's own stream. So a folder match is
 * dropped when it could be another's: an id another session in the folder
 * already holds, or any match while another session of the same agent, with
 * no id yet, launched in the same folder close to this one or is still
 * scanning it (a scan that waits for a first message runs for minutes, so it
 * can see a session however far apart the two started). A launch is when the
 * shell ran the typed line (`typedLineRanAt`), or the spawn while that is not
 * known. A scan's window runs from its spawn to 30 s past its launch, so two
 * sessions spawned a minute apart can still both be in it when a slow shell
 * ran one's line late (Sentry DESKTOP-36 on 0.72.0, GitHub #1261). A dropped match
 * leaves the session with no id, which is recoverable (a workflow continues
 * from its saved plan, a task starts a new conversation); a wrong one would
 * make a Resume reopen another session's conversation. A session that ended or
 * was paused still counts while its row is registered: the file the scan found
 * may be the one it wrote before it stopped. Sessions running at once share a
 * folder only in a shared checkout (no-worktree tasks, Command Terminals, a
 * workflow's agent). In a task's own worktree they follow one another.
 *
 * A scan whose files carry their launch time (Codex's) is not judged on its
 * result but asks about each file while it polls (`mayBeAnotherSessions`), and
 * waits where the result would have been dropped. Dropping was final, and a
 * dropped session went on blocking the rest, so none of a group started together
 * ever got an id (Sentry DESKTOP-36, GitHub #1291). A file is not a sibling's
 * when the launches are over a minute apart, as above, or when any of these
 * facts holds:
 *   - the file's stamp is from before the sibling was spawned, or, once the
 *     sibling is removed, from after its PTY exited;
 *   - the sibling has another id;
 *   - the sibling was never prompted, for an agent that writes its file at the
 *     first prompt.
 * Here a sibling counts after its row is removed too (`departed`), unless it had
 * an id: the file may be the one it wrote, and nothing will ever say. A result
 * judged by `folderMatchConflict` alone (Kimi's, OpenCode's, a WSL distro's)
 * still counts registered rows only. It has no stamp to clear a closed sibling
 * by, so counting one would refuse a terminal reopened in its folder its id for
 * good.
 * A file that was there before this session's own first prompt is not its own
 * either, whoever made it.
 * There is no rule on how soon after a launch the stamp comes. It took 131 ms to
 * 58 s as the machine got busier (`scripts/probe-codex-stamp-lag.mjs`), so no
 * bound is both safe and useful. Two prompted sessions launched together
 * therefore wait on each other and get no id here.
 */
export class SessionIdManager {
  /** Rolling buffer size for session-ID capture. Must be at least 2x the max
   *  PTY chunk size so any UUID straddling a single chunk boundary is preserved
   *  after slicing. Windows ConPTY flushes at 4KB, so 8KB gives a safe margin. */
  private static readonly BUFFER_MAX = 8192;
  /** Warn if capture hasn't fired by this timeout. */
  private static readonly DIAGNOSTIC_TIMEOUT_MS = SESSION_ID_CAPTURE_WINDOW_MS;
  /** A sibling of one agent in one folder that launched this close to a
   *  session's window (its spawn to its launch) makes that session's folder
   *  match ambiguous. Wider than any adapter's own slack around that window
   *  (OpenCode's is 5 s before the spawn to 30 s after; Codex's 1 s before the
   *  spawn to 30 s after the launch). */
  private static readonly FOLDER_SCAN_AMBIGUITY_MS = 60_000;
  /** How far a file's stamp may read before the spawn that made it. The same
   *  second Codex's scan allows below its own spawn (`createdFloorMs` in
   *  `captureSessionIdFromFilesystem`), so the two agree on whose a file can be. */
  private static readonly STAMP_SLACK_MS = 1_000;
  /** See `SESSION_ID_CAPTURE_CEILING_MS`. */
  static readonly CAPTURE_CEILING_MS = SESSION_ID_CAPTURE_CEILING_MS;

  private scanners = new Map<string, SessionIdScanner>();
  private diagnosticTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /** The current spawn of each session with a capture strategy. */
  private spawns = new Map<string, SpawnEntry>();
  /** Spawns removed with no id, for as long as a scan could still find a file one wrote. */
  private departed: SpawnEntry[] = [];
  /** Sessions past the window with no id, until the outcome is known. */
  private pastWindow = new Map<string, { spawnedAt: number; ceiling: ReturnType<typeof setTimeout> }>();

  constructor(private readonly callbacks: SessionIdManagerCallbacks) {}

  /**
   * Arm the diagnostic timer and kick off filesystem-based capture.
   * Call once at spawn time per session. Safe for adapters without a
   * session-ID strategy (returns early).
   *
   * `hasKnownAgentSessionId` lets the caller indicate that the agent
   * session ID is already known at spawn time (caller-owned UUID via
   * `--session-id` etc). When true, the diagnostic "not captured"
   * timer is skipped because the ID is fixed by us, not discovered
   * by the agent.
   */
  init(
    sessionId: string,
    agentParser: AgentParser | undefined,
    cwd: string,
    agentName: string,
    hasKnownAgentSessionId: boolean = false,
    cliTarget: StoredCliTarget | null = null,
  ): void {
    // An earlier spawn under this id still waiting past the window ended with no
    // id. Settled before anything else, so its ceiling never fires on this spawn.
    // Not through `settleNever`, whose late-capture check would read an id this
    // spawn starts with as the earlier spawn's.
    if (this.pastWindow.has(sessionId)) this.reportNever(sessionId, 'removed');
    const strategy = agentParser?.runtime?.sessionId;
    if (!strategy) return;
    const spawnedAt = new Date();
    const spawnEntry: SpawnEntry = {
      sessionId,
      folder: folderKey(cwd),
      agentName,
      spawnedAt: spawnedAt.getTime(),
      filesystemScan: strategy.fromFilesystem ? 'pending' : 'none',
      matchWithinSpawnWindow: strategy.filesystemMatchWithinSpawnWindow === true,
      startsAtFirstPrompt: strategy.conversationStartsAtFirstPrompt === true,
      exited: false,
      identified: hasKnownAgentSessionId,
      departure: null,
      candidates: new Map(),
    };
    this.spawns.set(sessionId, spawnEntry);

    const hasCapturePath = !!(strategy.fromHook || strategy.fromOutput || strategy.fromFilesystem);
    if (hasCapturePath && !hasKnownAgentSessionId) {
      const timer = setTimeout(() => {
        this.diagnosticTimers.delete(sessionId);
        if (this.holdsAgentSessionId(sessionId)) return;
        console.warn(
          `[session-manager] ${agentName} session ID not captured after `
          + `${SessionIdManager.DIAGNOSTIC_TIMEOUT_MS / 1000}s for session `
          + `${sessionId.slice(0, 8)} - --resume will not work.`,
        );
        if (this.callbacks.sessionExists(sessionId)) this.markPastWindow(sessionId, spawnEntry.spawnedAt);
      }, SessionIdManager.DIAGNOSTIC_TIMEOUT_MS);
      timer.unref();
      this.diagnosticTimers.set(sessionId, timer);
    }

    if (strategy.fromFilesystem) {
      // False where the result below would be dropped, or once the PTY exited:
      // an agent that is gone makes no session, and a scan that went on could
      // only find a sibling's. A resume holds an id from the start and reported
      // none yet, so its scan still runs. A status write with no id closed the
      // channel and got none, so its outcome is still worth knowing.
      const shouldContinue = (): boolean => this.spawns.get(sessionId) === spawnEntry
        && !spawnEntry.exited
        && this.callbacks.sessionExists(sessionId)
        && !(this.callbacks.hasAgentSessionId(sessionId) && this.holdsAgentSessionId(sessionId));
      // Each outcome is written to this spawn's own entry, so a scan that
      // settles after a respawn reused the id cannot mark the new session's.
      const claimedSessionIdsBesides = this.callbacks.claimedSessionIdsBesides;
      const claimedSessionIds = claimedSessionIdsBesides
        ? (): ReadonlySet<string> => claimedSessionIdsBesides(sessionId)
        : undefined;
      // Read on each poll: the shell may run the line while the scan waits. None
      // once a respawn replaced this spawn, whose row's line is not this one's.
      const typedLineRanAt = this.callbacks.typedLineRanAt
        ? (): Date | null => {
          if (this.spawns.get(sessionId) !== spawnEntry) return null;
          const ranAtMs = this.typedLineRanAtOf(spawnEntry);
          return ranAtMs === null ? null : new Date(ranAtMs);
        }
        : undefined;
      // A distro's clock can drift from this computer's, so its files' stamps are
      // compared with no spawn here, and its match is checked by launch alone.
      const mayBeAnotherSessions = cliTarget
        ? undefined
        : (candidate: FolderScanCandidate): boolean => this.mayBeAnotherSessions(spawnEntry, candidate);
      strategy.fromFilesystem({ spawnedAt, cwd, cliTarget, shouldContinue, claimedSessionIds, typedLineRanAt, mayBeAnotherSessions })
        .then((capturedId) => {
          if (!capturedId) {
            spawnEntry.filesystemScan = this.waitsOnAnotherSession(spawnEntry) ? 'dropped' : 'empty';
            return;
          }
          spawnEntry.filesystemScan = 'found';
          // A scan from a spawn since replaced under the same id found the old
          // spawn's file, never the new one's.
          if (this.spawns.get(sessionId) !== spawnEntry) return;
          if (this.callbacks.hasAgentSessionId(sessionId)) return;
          if (!this.callbacks.sessionExists(sessionId)) return;
          const conflict = this.folderMatchConflict(spawnEntry, capturedId);
          if (conflict) {
            spawnEntry.filesystemScan = 'dropped';
            console.warn(`[${agentName}] Dropped a session ID found in the folder for ${sessionId.slice(0, 8)}: ${conflict}.`);
            return;
          }
          console.log(`[${agentName}] Captured session ID from filesystem: ${capturedId.slice(0, 16)}...`);
          this.callbacks.notifyAgentSessionId(sessionId, capturedId, 'filesystem');
        })
        .catch((err) => {
          // report-ok: recorded as the `failed` scan, which the not-captured report sends as a fixed value.
          spawnEntry.filesystemScan = 'failed';
          console.warn(`[session-manager] fromFilesystem capture failed for session=${sessionId.slice(0, 8)}:`, err);
        });
    }
  }

  /**
   * An id reached the session, by any pathway (`SessionManager`'s
   * `onAgentSessionId`, where every capture lands). For a session past the
   * window this is a late capture, and its outcome is known. `source` is the
   * path that delivered it.
   */
  noteCaptured(sessionId: string, source: SessionIdCaptureSource): void {
    const spawnEntry = this.spawns.get(sessionId);
    if (spawnEntry) spawnEntry.identified = true;
    const pending = this.pastWindow.get(sessionId);
    if (!pending) return;
    this.settlePastWindow(sessionId);
    const capturedAt = Date.now();
    this.callbacks.onCaptureOutcome?.(sessionId, {
      kind: 'late',
      capturedAfterMs: capturedAt - pending.spawnedAt,
      capturedAt,
      capturedBy: source,
      filesystemScan: this.filesystemScanOf(sessionId),
    });
  }

  /** An id the session holds. A status write with no id marks `hasAgentSessionId` true, so that alone is not one. */
  private holdsAgentSessionId(sessionId: string): boolean {
    return this.callbacks.agentSessionIdOf(sessionId) !== null;
  }

  /** When this spawn's shell ran its typed line, or null: not yet, not known, or a time before the spawn (another spawn's). */
  private typedLineRanAtOf(spawnEntry: SpawnEntry): number | null {
    if (spawnEntry.departure) return spawnEntry.departure.typedLineRanAt;
    const ranAtMs = this.callbacks.typedLineRanAt?.(spawnEntry.sessionId) ?? null;
    if (ranAtMs === null || !Number.isFinite(ranAtMs) || ranAtMs < spawnEntry.spawnedAt) return null;
    return ranAtMs;
  }

  private filesystemScanOf(sessionId: string): FilesystemScanOutcome {
    const spawnEntry = this.spawns.get(sessionId);
    if (!spawnEntry) return 'none';
    if (spawnEntry.filesystemScan === 'pending' && this.waitsOnAnotherSession(spawnEntry)) return 'dropped';
    return spawnEntry.filesystemScan;
  }

  /**
   * Hold a session past the window until its outcome is known. Inert without
   * the callbacks (the pty host's copy): nothing is held and no timer is armed.
   */
  private markPastWindow(sessionId: string, spawnedAt: number): void {
    if (!this.callbacks.onCaptureOutcome) return;
    this.callbacks.onCaptureWindowPassed?.(sessionId);
    const untilCeiling = Math.max(0, spawnedAt + SessionIdManager.CAPTURE_CEILING_MS - Date.now());
    const ceiling = setTimeout(() => this.settleNever(sessionId, 'ceiling'), untilCeiling);
    ceiling.unref();
    this.pastWindow.set(sessionId, { spawnedAt, ceiling });
  }

  private settlePastWindow(sessionId: string): void {
    const pending = this.pastWindow.get(sessionId);
    if (!pending) return;
    clearTimeout(pending.ceiling);
    this.pastWindow.delete(sessionId);
  }

  private settleNever(sessionId: string, settledBy: 'removed' | 'ceiling'): void {
    if (!this.pastWindow.has(sessionId)) return;
    // An id that arrived through a path that never reached `noteCaptured` is
    // still a late capture, timed from when it was noticed here (an upper bound).
    if (this.holdsAgentSessionId(sessionId)) {
      this.noteCaptured(sessionId, 'unknown');
      return;
    }
    this.reportNever(sessionId, settledBy);
  }

  /** Stop holding a session past the window and report it never captured. */
  private reportNever(sessionId: string, settledBy: 'removed' | 'ceiling'): void {
    this.settlePastWindow(sessionId);
    this.callbacks.onCaptureOutcome?.(sessionId, {
      kind: 'never',
      settledBy,
      settledAt: Date.now(),
      filesystemScan: this.filesystemScanOf(sessionId),
    });
  }

  /**
   * Feed a fresh PTY chunk into the per-session rolling-buffer scanner.
   * No-op if the adapter has no `fromOutput` strategy, or if the ID has
   * already been captured via another pathway.
   */
  onData(sessionId: string, data: string, agentParser: AgentParser | undefined): void {
    const fromOutput = agentParser?.runtime?.sessionId?.fromOutput;
    if (!fromOutput) return;
    if (this.callbacks.hasAgentSessionId(sessionId)) return;

    let scanner = this.scanners.get(sessionId);
    if (!scanner) {
      scanner = new SessionIdScanner(SessionIdManager.BUFFER_MAX);
      this.scanners.set(sessionId, scanner);
    }
    const capturedId = scanner.scanChunk(data, fromOutput);
    if (capturedId) {
      scanner.reset();
      this.callbacks.notifyAgentSessionId(sessionId, capturedId, 'output');
    }
  }

  /**
   * Last-resort: scan the PTY's own output for the agent session ID at
   * suspend time. Catches late prints (Gemini's on-exit banner) and
   * startup headers that the streaming scanner missed. No-op if the
   * ID has already been captured. `quotedSessionIds` are the ids Kangentic
   * sent to the session, passed over as in the streaming scan.
   */
  scanScrollback(
    sessionId: string,
    agentParser: AgentParser | undefined,
    rawScrollback: string,
    quotedSessionIds: readonly string[] = [],
  ): void {
    const fromOutput = agentParser?.runtime?.sessionId?.fromOutput;
    if (!fromOutput) return;
    if (this.callbacks.hasAgentSessionId(sessionId)) return;

    const scanner = this.scanners.get(sessionId) ?? new SessionIdScanner();
    const capturedId = scanner.scanScrollback(rawScrollback, fromOutput, quotedSessionIds);
    if (capturedId) {
      this.callbacks.notifyAgentSessionId(sessionId, capturedId, 'scrollback');
    }
  }

  /**
   * The session's PTY exited. Its folder scan stops at its next poll, so a row
   * kept after the exit (suspended, or exited with no id) neither takes a
   * sibling's session nor reads as a sibling still scanning. The exit hint and
   * the scrollback scan still give its id. A session removed first exits a
   * moment later, and can have made no file stamped after that.
   */
  noteExited(sessionId: string): void {
    const spawnEntry = this.spawns.get(sessionId);
    if (spawnEntry) {
      spawnEntry.exited = true;
      return;
    }
    const now = Date.now();
    for (const { sessionId: departedId, departure } of this.departed) {
      if (departedId === sessionId && departure) departure.lastStampAt = Math.min(departure.lastStampAt, now);
    }
  }

  /**
   * Cancel the diagnostic timer without dropping the scanner. Called
   * from the PTY exit handler so a spurious "not captured" warning
   * cannot fire after exit, but the scanner remains available for
   * the suspend-time scrollback fallback. A session already past the
   * window keeps waiting for its outcome: a paused row is never removed,
   * and its ceiling is what reports it.
   */
  clearDiagnostic(sessionId: string): void {
    const timer = this.diagnosticTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      this.diagnosticTimers.delete(sessionId);
    }
  }

  /**
   * Full cleanup. Called on remove() and during respawn teardown. A session
   * past the window that leaves with no id is one never captured. The report
   * carries the facts main took at the window (`onCaptureWindowPassed`), and
   * reads the row's status when the caller still has it (`removed` when not,
   * as after a suspended placeholder replaced an exited row).
   */
  removeSession(sessionId: string): void {
    this.settleNever(sessionId, 'removed');
    const spawnEntry = this.spawns.get(sessionId);
    if (spawnEntry) this.noteDeparted(spawnEntry);
    this.clearDiagnostic(sessionId);
    this.scanners.delete(sessionId);
    this.spawns.delete(sessionId);
  }

  /**
   * Keep what a sibling's scan needs to know of a spawn that leaves with no id.
   * Its row is read here for the last time, and may be gone already (a suspended
   * placeholder that replaced an exited row).
   */
  private noteDeparted(spawnEntry: SpawnEntry): void {
    const now = Date.now();
    // A scan started as a spawn closed is the last that can find its file, and ends at the ceiling.
    const longestWait = SessionIdManager.CAPTURE_CEILING_MS + KILL_GRACE_MS + SessionIdManager.STAMP_SLACK_MS;
    this.departed = this.departed.filter((other) => other.departure !== null && now - other.departure.at <= longestWait);
    if (spawnEntry.identified || this.holdsAgentSessionId(spawnEntry.sessionId)) return;
    spawnEntry.departure = {
      at: now,
      lastStampAt: spawnEntry.exited ? now : now + KILL_GRACE_MS,
      typedLineRanAt: this.typedLineRanAtOf(spawnEntry),
      neverPrompted: this.neverPrompted(spawnEntry),
    };
    this.departed.push(spawnEntry);
  }

  /**
   * Why a folder scan's match for this session could be another session's, or
   * null when it can only be its own. See the class comment. A match the scan
   * asked about before it took it was judged on more than the launches, so only
   * an id already held still drops it.
   */
  private folderMatchConflict(own: SpawnEntry, capturedId: string): string | null {
    const cleared = own.candidates.get(capturedId)?.verdict === 'own';
    for (const other of this.registeredSpawnsSharingFolder(own)) {
      const otherAgentSessionId = this.callbacks.agentSessionIdOf(other.sessionId);
      if (otherAgentSessionId === capturedId) return `session ${other.sessionId.slice(0, 8)} already holds it`;
      if (cleared || other.agentName !== own.agentName || otherAgentSessionId !== null) continue;
      const conflict = this.siblingConflict(own, other);
      if (conflict) return conflict;
    }
    return null;
  }

  /** The other sessions in this spawn's folder whose rows are still registered. */
  private registeredSpawnsSharingFolder(own: SpawnEntry): SpawnEntry[] {
    return [...this.spawns.values()].filter((other) => other.sessionId !== own.sessionId
      && other.folder === own.folder
      && this.callbacks.sessionExists(other.sessionId));
  }

  /** Why a sibling of the same agent with no id could own this session's match, by when the two started, or null. */
  private siblingConflict(own: SpawnEntry, other: SpawnEntry): string | null {
    // This session's window, with the ambiguity slack on each side: from its
    // spawn, where every scan's floor is, to its launch.
    const ownLaunchedAt = this.typedLineRanAtOf(own) ?? own.spawnedAt;
    const ownWindowStart = own.spawnedAt - SessionIdManager.FOLDER_SCAN_AMBIGUITY_MS;
    const ownWindowEnd = ownLaunchedAt + SessionIdManager.FOLDER_SCAN_AMBIGUITY_MS;
    const now = Date.now();
    const otherLaunch = this.possibleLaunchOf(other, now);
    const launchedClose = otherLaunch.latest >= ownWindowStart && otherLaunch.earliest <= ownWindowEnd;
    if (launchedClose) {
      return `session ${other.sessionId.slice(0, 8)} of the same agent launched in the same folder at nearly the same time`;
    }
    // A scan that waits for a first message (Kimi's, up to the ceiling) can see
    // a sibling's session however far apart the two started. So a sibling still
    // scanning, or one that dropped its own match and has not reached the
    // ceiling, could own this match too. A sibling whose scan only matches a
    // session made near its own launch (Codex's) is left to the check above.
    // That check covers one whose line has not run yet, whose launch can be any
    // time up to now.
    if (other.matchWithinSpawnWindow) return null;
    const siblingStillScanning = other.filesystemScan === 'pending'
      || (other.filesystemScan === 'dropped' && now - other.spawnedAt < SESSION_ID_CAPTURE_CEILING_MS);
    return siblingStillScanning
      ? `session ${other.sessionId.slice(0, 8)} of the same agent in the same folder is still waiting for its id`
      : null;
  }

  /**
   * A scan's `mayBeAnotherSessions`: whether a file it found could be a sibling's,
   * by the facts in the class comment. Asked again on each pass.
   *
   * "Never prompted" settles a file only from its second pass on. Input reaches
   * this process as an event, so on the pass that first sees a file the event of
   * the prompt that made it can still be waiting behind this read.
   */
  private mayBeAnotherSessions(own: SpawnEntry, file: FolderScanCandidate): boolean {
    const seenBefore = own.candidates.get(file.agentSessionId);
    if (seenBefore?.verdict === 'not_own') return true;
    const candidate: FolderCandidate = seenBefore ?? { verdict: 'unprompted', warned: false };
    own.candidates.set(file.agentSessionId, candidate);
    // A session nobody prompted made no conversation, so a file already there is
    // not its own, and its first prompt later must not make it so.
    if (this.neverPrompted(own)) {
      candidate.verdict = seenBefore ? 'not_own' : 'unprompted';
      return true;
    }

    candidate.verdict = 'own';
    let conflict: string | null = null;
    for (const other of this.possibleOwnersBesides(own, file)) {
      const siblingConflict = this.siblingConflict(own, other);
      if (!siblingConflict) continue;
      const neverPrompted = this.neverPrompted(other);
      if (neverPrompted && seenBefore) continue;
      candidate.verdict = 'in_doubt';
      if (!neverPrompted) conflict ??= siblingConflict;
    }
    if (conflict && !candidate.warned) {
      candidate.warned = true;
      console.warn(
        `[${own.agentName}] Dropped a session ID found in the folder for ${own.sessionId.slice(0, 8)}: ${conflict}. `
        + 'The scan asks again on each pass.',
      );
    }
    return candidate.verdict !== 'own';
  }

  /** The spawns of the same agent in this folder with no id, registered or departed, that were there when the file was stamped. */
  private possibleOwnersBesides(own: SpawnEntry, file: FolderScanCandidate): SpawnEntry[] {
    const stampedAt = file.startedAt.getTime();
    const registered = this.registeredSpawnsSharingFolder(own).filter((other) => !this.holdsAgentSessionId(other.sessionId));
    const departed = this.departed.filter((other) => other.folder === own.folder);
    return [...registered, ...departed].filter((other) => other.agentName === own.agentName
      && stampedAt >= other.spawnedAt - SessionIdManager.STAMP_SLACK_MS
      && stampedAt <= (other.departure?.lastStampAt ?? Infinity));
  }

  /** Nothing has gone into this session, and its agent makes a conversation only when something does. */
  private neverPrompted(spawnEntry: SpawnEntry): boolean {
    if (spawnEntry.departure) return spawnEntry.departure.neverPrompted;
    return spawnEntry.startsAtFirstPrompt && this.callbacks.mayHaveBeenPrompted?.(spawnEntry.sessionId) === false;
  }

  /** Whether this spawn's scan left a file that could be its own to a sibling, and nobody has claimed it since. */
  private waitsOnAnotherSession(spawnEntry: SpawnEntry): boolean {
    const claimed = this.callbacks.claimedSessionIdsBesides?.(spawnEntry.sessionId);
    return [...spawnEntry.candidates].some(([agentSessionId, candidate]) => candidate.verdict === 'in_doubt'
      && !claimed?.has(agentSessionId));
  }

  /**
   * When a sibling launched, or the span it may still launch in. Its line's run
   * when known. While its line has not run and the agent-output tracker still
   * watches for it (`AGENT_START_CEILING_MS`), any time from its spawn to now,
   * since its agent may be running before its first output. Otherwise its spawn,
   * as for a manager given no `typedLineRanAt`. The tracker counts its ceiling
   * from the session's first chunk, a little after this spawn, so a line run in
   * that last stretch reads here as its spawn until the row records it.
   *
   * The floor of a window stays at the spawn, so the check is not symmetric: of
   * A spawned at 0 s with its line run at 1 s and B spawned at 10 s with its line
   * run at 100 s, A keeps its match and B drops its own, since A's launch lies
   * inside B's slack.
   */
  private possibleLaunchOf(spawnEntry: SpawnEntry, now: number): { earliest: number; latest: number } {
    const ranAtMs = this.typedLineRanAtOf(spawnEntry);
    if (ranAtMs !== null) return { earliest: ranAtMs, latest: ranAtMs };
    // A departed spawn launched by the time it closed, if at all.
    const until = spawnEntry.departure?.at ?? now;
    const lineMayHaveRun = this.callbacks.typedLineRanAt !== undefined && until - spawnEntry.spawnedAt < AGENT_START_CEILING_MS;
    return { earliest: spawnEntry.spawnedAt, latest: lineMayHaveRun ? Math.max(spawnEntry.spawnedAt, until) : spawnEntry.spawnedAt };
  }
}
