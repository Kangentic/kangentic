import fs from 'node:fs';
import path from 'node:path';
import {
  EventType,
  AgentTool,
  type RateLimitWindow,
  type SessionHistoryParseResult,
  type SessionUsage,
  type SessionEvent,
  type SessionIdStoreEvidence,
  type SessionIdStoreEvidenceOptions,
  type StoredCliTarget,
} from '../../../../shared/types';
import { NO_ACTIVITY_HOLD_FLAG } from '../../../../shared/activity-engine/background-shell-hold';
import { codexHomeDir } from './config-toml';
import { parseCodexRateLimits } from './rate-limits';
import { cliPathForTarget, placeFromStored, type CliPlace } from '../../shared/cli-target';
import { pathStoreEvidence } from '../../shared/store-evidence';
import { nextFirstMessageScanDelayMs } from '../../shared/first-message-scan';

/**
 * Parser for Codex CLI's native session history files (rollout JSONL).
 *
 * Path: `~/.codex/sessions/<YYYY>/<MM>/<DD>/rollout-<ts>-<sessionId>.jsonl`, dated by the
 * local clock (`codexRecentSessionsDirs`)
 *
 * File format: append-only JSONL, one JSON object per line. Each entry
 * has `timestamp`, `type`, and `payload` fields. Recognized types we care
 * about for telemetry:
 *
 * - `session_meta`     → session UUID + cli_version + cwd (line 1)
 * - `task_started`     → `model_context_window` (context window size)
 * - `turn_context`     → `model` field, follows mid-session `/model` changes
 * - `token_count`      → `info.total_token_usage` (input/output/cached totals), and the
 *                        plan's `rate_limits` windows (`rate-limits.ts`, task #1057)
 * - `task_complete`    → TurnFailed when it carries an `error` (no Stop hook fires then)
 * - `turn_aborted`     → Interrupted (an Esc interrupt fires no hook)
 * - `response_item`    → `function_call` / `function_call_output` → background
 *                        command starts and ends (see `backgroundEventOfOutput`)
 *
 * Turn starts, tool calls and turn ends are the hooks' (task #859, Codex
 * 0.163.0): this file reports what no hook does.
 *
 * All other entries are ignored. Defensive parsing throughout: any
 * malformed line is skipped without throwing.
 *
 * Cross-platform: uses Codex's home (`codexHomeDir`) + path.join for all filesystem
 * operations. No shell-outs. CRLF-tolerant line splitting.
 */
export class CodexSessionHistoryParser {
  /**
   * Scan Codex's recent `sessions` folders (`codexRecentSessionsDirs`) for a rollout
   * whose `session_meta` says it was made by this spawn, and return its
   * session UUID. The only capture path for a Codex whose hooks did not load
   * and whose banner names no id.
   *
   * Codex makes the rollout at the first turn, and a Command Terminal has no
   * opening prompt, so the file appears whenever its user first types. The poll
   * therefore runs until `shouldContinue` answers no or the capture ceiling
   * passes, at the pace `nextFirstMessageScanDelayMs` sets. It stopped after
   * about 10 s, so a first message sent later was never captured (Sentry
   * DESKTOP-36 on 0.70.0, a hook-less Codex 0.162.1 typed into after that).
   *
   * Two filters:
   *   1. mtime >= spawnedAt - 30 s, a cheap pre-filter wide enough for a
   *      slow disk.
   *   2. `session_meta.payload.timestamp` within [spawnedAt - 1 s,
   *      launch + 30 s], and `session_meta.payload.cwd` this cwd. The launch
   *      is when the shell ran the typed line (`typedLineRanAt`), read on each
   *      pass, or the spawn while that is not known.
   *
   * The `payload.timestamp` is written once, so a prior Codex still running in
   * the same cwd, whose appends keep its mtime fresh, never matches. It is the
   * launch time even when the rollout appears at a first turn minutes later
   * (measured on 0.171.0, see `storeEvidence`), so the 30 s bound passes a late
   * first message and keeps out a sibling launched later in the same folder.
   * That bound is why the adapter declares `filesystemMatchWithinSpawnWindow`.
   * Codex launches only when the shell runs the line, and a slow zsh on macOS
   * ran it 30 to 60 s after the spawn, past a bound measured from the spawn
   * (Sentry DESKTOP-36 on 0.72.0, GitHub #1261). So the bound is measured from
   * the line's run, and the floor stays at the spawn.
   *
   * A rollout another session claimed (`claimedSessionIds`) is passed over by
   * its name, so a scan that runs this long never takes a sibling's. Each file
   * is stat'd and read at most once per scan: one ruled out by its age or its
   * complete first line stays ruled out, since neither changes, and only a first
   * line with no newline yet is read again. A rollout this spawn may have made is
   * kept with its stamp and tested again on each pass without a read, because the
   * answer can change: the line's time can arrive after a file stamped past the
   * current bound does, and a sibling that could own the file can get its own id.
   * A poll over a full day's folder then costs one readdir per folder.
   *
   * Two spawns in one cwd started close together can both match one rollout. So
   * the scan asks about each match before it takes it (`mayBeAnotherSessions`,
   * answered by `SessionIdManager` from the rollout's stamp), and one that may be
   * another session's is held and asked about again on each pass. It used to
   * return the match, and the manager dropped it for good (GitHub #1291). A
   * distro session is given no such question, and its match is checked once
   * (`SessionIdManager.folderMatchConflict`).
   */
  static async captureSessionIdFromFilesystem(options: {
    spawnedAt: Date;
    cwd: string;
    cliTarget?: StoredCliTarget | null;
    /** For tests. Without it the ceiling and `shouldContinue` end the poll. */
    maxAttempts?: number;
    shouldContinue?: () => boolean;
    claimedSessionIds?: () => ReadonlySet<string>;
    typedLineRanAt?: () => Date | null;
    mayBeAnotherSessions?: (candidate: { agentSessionId: string; startedAt: Date }) => boolean;
  }): Promise<string | null> {
    // A Codex in a WSL distro writes its rollouts in the distro's home and
    // records the cwd it was given, the `/mnt` form of ours.
    const place = placeFromStored(options.cliTarget ?? null);
    // A Codex on an SSH host writes its rollouts there, and this computer's mirror of the host's
    // home is empty, so nothing can appear: answer at once instead of polling.
    if (place?.kind === 'ssh') return null;
    const spawnedAtMs = options.spawnedAt.getTime();
    const normalizedCwd = normalizeCwdForCompare(cliPathForTarget(options.cwd, place));
    const scanState: RolloutScanState = { ruledOut: new Set<string>(), held: new Map() };
    const maxAttempts = options.maxAttempts ?? Infinity;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      // Read each pass: the shell may run the typed line while the scan polls.
      const typedLineRanAtMs = options.typedLineRanAt?.()?.getTime();
      const launchedAtMs = typedLineRanAtMs !== undefined && Number.isFinite(typedLineRanAtMs)
        ? Math.max(spawnedAtMs, typedLineRanAtMs)
        : spawnedAtMs;
      const matchWindow: RolloutMatchWindow = {
        normalizedCwd,
        mtimeFloorMs: spawnedAtMs - 30_000,
        createdFloorMs: spawnedAtMs - 1000,
        createdCeilMs: launchedAtMs + 30_000,
      };
      // Read each pass: a scan this long can cross midnight.
      const directories = codexRecentSessionsDirs(place);
      const found = findSpawnRollout(directories, matchWindow, scanState, options.claimedSessionIds?.(), options.mayBeAnotherSessions);
      if (found) return found;
      if (attempt + 1 >= maxAttempts) return null;
      const delayMs = nextFirstMessageScanDelayMs(spawnedAtMs);
      if (delayMs === null) return null;
      await sleep(delayMs);
      if (options.shouldContinue && !options.shouldContinue()) return null;
    }
    return null;
  }

  /**
   * Whether Codex wrote a rollout for this session, in the folders
   * `captureSessionIdFromFilesystem` reads (`codexRecentSessionsDirs`). For
   * the session-id report only: `absent` says this session has no conversation
   * on disk, which an id still missing would follow from. A fixed word, never a
   * path.
   *
   * With `spawnedAt`, `present` needs a rollout whose `session_meta` was made at
   * or after the spawn, in this session's cwd. The folder alone said nothing
   * about one session: it holds every run of the day, so any earlier Codex run
   * made it `present` (Sentry DESKTOP-36 and DESKTOP-4C on 0.62.0). The match
   * has no upper bound, because a Codex that waits for its first turn may make
   * its conversation minutes after the spawn. Without `spawnedAt` it is the
   * folder check.
   *
   * Two kinds of rollout are someone else's and never count. One is a rollout
   * whose id is in `claimedSessionIds`, an id another session of this run
   * captured: Sentry DESKTOP-36 on 0.63.0 was an untouched Command Terminal that
   * read `present` from the rollout of a Codex started 13 s later in the same
   * folder. The other is a subagent's rollout, whose parent keeps its own
   * rollout in the same cwd. A sibling whose id nobody captured still reads as
   * this session's, which only moves the answer toward `present`, the side that
   * reports. The match is not cut off at the next sibling's spawn instead: a
   * session typed into stamps its `session_meta` a few seconds after its own
   * spawn, so a sibling spawned inside that lag would hide this session's own
   * rollout and drop a real miss.
   *
   * Measured on 0.171.0 (Windows): `session_meta.payload.cwd` is the spawn's
   * cwd as given, backslashes and case kept, for a project root and a
   * worktree. A Command Terminal with no prompt writes no rollout and fires no
   * SessionStart, however long it waits, and writes none when it is closed
   * either (closed 32 s in). Typed into a minute later, it writes
   * the file at the prompt but stamps `session_meta` with its launch time, a few
   * seconds after the spawn: at or after this session's spawn, and before the
   * spawn of a sibling started after that stamp, so such a sibling never reads
   * it as its own.
   */
  static async storeEvidence(options: SessionIdStoreEvidenceOptions): Promise<SessionIdStoreEvidence> {
    const place = placeFromStored(options.cliTarget ?? null);
    if (place?.kind === 'ssh') return 'unknown';
    const directories = codexRecentSessionsDirs(place);
    const answers = await Promise.all(directories.map((directory) => pathStoreEvidence(directory, 'directory')));
    if (options.spawnedAt && answers.includes('present')) {
      const normalizedCwd = normalizeCwdForCompare(cliPathForTarget(options.cwd, place));
      if (hasRolloutCreatedSince(directories, normalizedCwd, options.spawnedAt.getTime(), options.claimedSessionIds)) return 'present';
      // A folder that could not be read may hold it, so only a clean miss is `absent`.
      return answers.includes('unknown') ? 'unknown' : 'absent';
    }
    if (answers.includes('present')) return 'present';
    return answers.includes('unknown') ? 'unknown' : 'absent';
  }

  /**
   * Locate the rollout JSONL file for a known session UUID. Called
   * after the session ID has been captured (via fromFilesystem or
   * hooks). Polls for up to 5 seconds to cover disk write latency.
   *
   * The filename suffix contains the session UUID, so a single
   * readdirSync + regex match is sufficient - no cross-session
   * ambiguity.
   */
  static async locate(options: {
    agentSessionId: string;
    cwd: string;
    cliTarget?: StoredCliTarget | null;
  }): Promise<string | null> {
    const { agentSessionId } = options;
    const place = placeFromStored(options.cliTarget ?? null);
    // As in captureSessionIdFromFilesystem: a host's rollouts are not on this computer.
    if (place?.kind === 'ssh') return null;
    // Embed the session UUID in the filename regex. Codex writes:
    //   rollout-<ISO-timestamp>-<sessionUUID>.jsonl
    // We don't know the timestamp prefix, but the UUID suffix is unique.
    const escapedId = agentSessionId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const pattern = new RegExp(`^rollout-.*-${escapedId}\\.jsonl$`);

    const maxAttempts = 10;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      // Every folder on every attempt: the file can still be unwritten, and the
      // local date it will be written under can be any of them.
      for (const directory of codexRecentSessionsDirs(place)) {
        const found = findMatchingFile(directory, pattern);
        if (found) return found;
      }
      await sleep(500);
    }
    return null;
  }

  /**
   * Parse newly-appended JSONL content (for append-only mode, Codex
   * isFullRewrite === false). Walks the entries in order and builds a
   * consolidated SessionHistoryParseResult representing the state after this
   * chunk. Usage fields are last-wins; events are append-only.
   */
  static parse(content: string, _mode: 'full' | 'append'): SessionHistoryParseResult {
    // State we accumulate across this chunk. Usage starts empty and
    // only gets populated if we see a relevant event.
    let modelId: string | undefined;
    let effort: string | undefined;
    let contextWindowSize: number | undefined;
    let totalInputTokens: number | undefined;
    let totalOutputTokens: number | undefined;
    let cachedInputTokens: number | undefined;
    let rateLimits: RateLimitWindow[] | undefined;
    const events: SessionEvent[] = [];

    // CRLF-tolerant split. Drops empty lines (final \n produces one).
    const lines = content.split(/\r?\n/).filter((line) => line.length > 0);

    for (const line of lines) {
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        // Malformed line (partial write mid-flush, corruption) - skip.
        continue;
      }
      if (!isRecord(entry)) continue;

      // Codex 0.118+ wraps lifecycle events (task_started, token_count,
      // task_complete, agent_message, user_message, ...) inside an
      // `event_msg` envelope. The real event name moved to `payload.type`
      // but the inner field layout (model_context_window, info.last_token_usage,
      // turn_id, ...) is unchanged. `response_item` and `turn_context` are
      // still emitted at the outer level, so the unwrap only fires when the
      // outer type is `event_msg` AND payload carries a `type` discriminator.
      const rawOuterType = entry.type;
      const payload = entry.payload;
      const rawDispatchType = rawOuterType === 'event_msg' && isRecord(payload) && typeof payload.type === 'string'
        ? payload.type
        : rawOuterType;
      // Narrow to the typed dispatch union. Unknown types (Codex
      // internal-only events we don't care about, future additions we
      // haven't taught the parser yet) are skipped silently here. The
      // typed `entryType` makes every comparison below a type-checked
      // string-literal match - mistyping a branch is a TS error.
      if (!isCodexDispatchType(rawDispatchType)) continue;
      const entryType: CodexDispatchType = rawDispatchType;
      const timestamp = parseTimestamp(entry.timestamp);

      if (entryType === 'turn_context' && isRecord(payload)) {
        const model = payload.model;
        if (typeof model === 'string' && model.length > 0) {
          modelId = model;
        }
        // The turn's reasoning effort, `effort` on `TurnContextItem`
        // (codex-cli 0.163.0 rollouts; absent for a model with none).
        const turnEffort = payload.effort;
        if (typeof turnEffort === 'string' && turnEffort.length > 0) {
          effort = turnEffort;
        }
      } else if (entryType === 'token_usage_record' && isRecord(payload)) {
        // Codex 0.163 writes one per model response
        // (`codex-rs/history/src/rollout_payload.rs` at rust-v0.163.0), where
        // older builds wrote a `token_count` after each one. Its `usage` is that
        // response's own request, the same reading as `last_token_usage`
        // below. A record of a thread other than the rollout's own session
        // (both ids are on the record) is a nested turn's, never this
        // session's context.
        const ownThread = typeof payload.thread_id !== 'string'
          || typeof payload.session_id !== 'string'
          || payload.thread_id === payload.session_id;
        const responseUsage = payload.usage;
        if (ownThread && isRecord(responseUsage)) {
          const input = responseUsage.input_tokens;
          const output = responseUsage.output_tokens;
          const cached = responseUsage.cached_input_tokens;
          if (typeof input === 'number') totalInputTokens = input;
          if (typeof output === 'number') totalOutputTokens = output;
          if (typeof cached === 'number') cachedInputTokens = cached;
        }
      } else if (entryType === 'task_started' && isRecord(payload)) {
        const windowSize = payload.model_context_window;
        if (typeof windowSize === 'number' && windowSize > 0) {
          contextWindowSize = windowSize;
        }
        // The turn's start is the UserPromptSubmit hook's (task #859).
      } else if (entryType === 'token_count' && isRecord(payload)) {
        // The plan's usage windows ride on the same record. A null snapshot (an API key, or a
        // record before the first reading) leaves the last windows in place.
        const windows = parseCodexRateLimits(payload.rate_limits, timestamp);
        if (windows) rateLimits = windows;
        const info = payload.info;
        if (isRecord(info)) {
          // IMPORTANT: use `last_token_usage`, NOT `total_token_usage`.
          // `total_token_usage.input_tokens` is cumulative billed input
          // across all turns and grows without bound. `last_token_usage`
          // is a per-turn snapshot of what was sent to the model on the
          // most recent turn, which is the authoritative measure of
          // current context occupancy. Verified empirically:
          //   total: 11214 → 22447 → 33693 (cumulative)
          //   last:  11214 → 11233 → 11246 (current context, grows slowly)
          // Using total would make the context % bar climb past 100% on
          // long sessions even though actual context barely changed.
          const lastTurn = info.last_token_usage;
          if (isRecord(lastTurn)) {
            const input = lastTurn.input_tokens;
            const output = lastTurn.output_tokens;
            const cached = lastTurn.cached_input_tokens;
            if (typeof input === 'number') totalInputTokens = input;
            if (typeof output === 'number') totalOutputTokens = output;
            if (typeof cached === 'number') cachedInputTokens = cached;
          }
          // task_started may have been missed if we joined mid-session;
          // prefer the live model_context_window if it's here too.
          const windowSize = info.model_context_window;
          if (typeof windowSize === 'number' && windowSize > 0) {
            contextWindowSize = windowSize;
          }
        }
      } else if (entryType === 'task_complete' && isRecord(payload)) {
        // A turn that ended normally is the Stop hook's. One whose model
        // request failed fires no Stop (measured on 0.163.0), and only this
        // record says so.
        const failure = payload.error;
        if (isRecord(failure)) {
          const message = typeof failure.message === 'string' ? failure.message : 'error';
          events.push({ ts: timestamp, type: EventType.TurnFailed, detail: message.slice(0, 200) });
        }
      } else if (entryType === 'turn_aborted') {
        // An Esc interrupt fires no hook at all (measured on 0.163.0).
        events.push({ ts: timestamp, type: EventType.Interrupted });
      } else if (entryType === 'response_item' && isRecord(payload)) {
        const responseType = payload.type;
        if (responseType === 'function_call') {
          rememberCodexCall(payload);
        } else if (responseType === 'function_call_output') {
          const event = backgroundEventOfOutput(payload, timestamp);
          if (event) events.push(event);
        }
      }
    }

    // Build usage if we captured any token/model signal in this chunk.
    const usage = buildUsage({
      modelId,
      effort,
      contextWindowSize,
      totalInputTokens,
      totalOutputTokens,
      cachedInputTokens,
      rateLimits,
    });

    // Activity is the hooks' (task #859): a forced idle here raced the Stop
    // hook's Idle and ended no turn for onTurnEnded.
    return { usage, events, activity: null };
  }
}

// ---------- Background commands (task #859) ----------

/**
 * What an `exec_command` answers when its command is still running at the
 * yield: `Process running with session ID 88918`. The number is Codex's own
 * exec session, which `write_stdin` takes, not an OS process id. Read from
 * the status block only (`execStatusOf`), one whole line.
 */
const PROCESS_RUNNING_PATTERN = /^Process running with session ID (\d+)\r?$/m;

/** What a poll of a session whose process ended answers, also a status line. */
const PROCESS_EXITED_PATTERN = /^Process exited with code -?\d+\r?$/m;

/** The tools whose result carries an exec session's status block. */
const EXEC_TOOL_NAMES: ReadonlySet<string> = new Set(['exec_command', 'write_stdin']);

/**
 * The status block of an exec result: the lines before its `Output:` line.
 * The command's own output follows that line, so a foreground command that
 * prints "Process running with session ID 1" (a `cat` of this file) is never
 * read as a launch. Empty when the result has no `Output:` line, which every
 * exec result in the captured rollouts has.
 */
function execStatusOf(output: string): string {
  const outputLine = output.search(/^Output:\r?$/m);
  return outputLine < 0 ? '' : output.slice(0, outputLine);
}

/** What one function_call was, kept until its output arrives (a later read). */
interface CodexCallMemo {
  name: string;
  /** The `exec_command` command carried `--kangentic-no-activity-hold`. */
  flagged: boolean;
  /** The exec session a `write_stdin` call polled. */
  execSessionId: string | null;
}

/**
 * Calls by `call_id`, which Codex makes unique across sessions. A call and its
 * output land in different reads of the rollout, so the parse cannot pair them
 * within one chunk. Bounded, oldest out first.
 */
const callMemos = new Map<string, CodexCallMemo>();
const CALL_MEMO_LIMIT = 512;

function rememberCodexCall(payload: Record<string, unknown>): void {
  const callId = payload.call_id;
  if (typeof callId !== 'string' || callId.length === 0) return;
  const name = typeof payload.name === 'string' ? payload.name : '';
  let parsedArguments: unknown = null;
  if (typeof payload.arguments === 'string') {
    try {
      parsedArguments = JSON.parse(payload.arguments);
    } catch {
      parsedArguments = null;
    }
  }
  const command = isRecord(parsedArguments) && typeof parsedArguments.cmd === 'string' ? parsedArguments.cmd : '';
  const polledSession = isRecord(parsedArguments) ? parsedArguments.session_id : undefined;
  callMemos.set(callId, {
    name,
    flagged: command.includes(NO_ACTIVITY_HOLD_FLAG),
    execSessionId: typeof polledSession === 'number' || typeof polledSession === 'string' ? String(polledSession) : null,
  });
  while (callMemos.size > CALL_MEMO_LIMIT) {
    const oldest = callMemos.keys().next().value;
    if (oldest === undefined) break;
    callMemos.delete(oldest);
  }
}

/**
 * A command still running at its yield is a background command: Codex fires
 * no PostToolUse for it (its PreToolUse did fire), so this start, keyed by the
 * call id the hook's `tool_start` carried, closes that pending tool. A poll that
 * finds the process exited ends it. A poll that finds it still running repeats
 * the start, which the engine reads as a duplicate.
 *
 * A call whose `function_call` line was written before the reader's cursor (a
 * resume starts at the end of the rollout) has no memo. Its output is still
 * read by the status block alone, but its start cannot carry the opt-out flag
 * from the memo. With hooks flowing, the PreToolUse `tool_start` that carried
 * the command still exempts it through the engine's tool-id memo.
 */
function backgroundEventOfOutput(payload: Record<string, unknown>, timestamp: number): SessionEvent | null {
  const callId = typeof payload.call_id === 'string' ? payload.call_id : undefined;
  const output = typeof payload.output === 'string' ? payload.output : '';
  const memo = callId ? callMemos.get(callId) : undefined;
  if (callId) callMemos.delete(callId);
  if (memo && !EXEC_TOOL_NAMES.has(memo.name)) return null;
  const status = execStatusOf(output);
  if (memo?.name === 'write_stdin' && memo.execSessionId && PROCESS_EXITED_PATTERN.test(status)) {
    return { ts: timestamp, type: EventType.BackgroundShellEnd, tool: AgentTool.Bash, detail: memo.execSessionId };
  }
  const running = PROCESS_RUNNING_PATTERN.exec(status);
  if (!running) return null;
  const execSessionId = running[1];
  return {
    ts: timestamp,
    type: EventType.BackgroundShellStart,
    tool: AgentTool.Bash,
    ...(callId ? { toolId: callId } : {}),
    detail: execSessionId,
    ...(memo?.flagged ? { noActivityHold: true } : {}),
  };
}

/** Forget every remembered call. For tests. */
export function resetCodexCallMemosForTests(): void {
  callMemos.clear();
}

// ---------- Internal helpers ----------

/**
 * Single source of truth for the Codex rollout entry types this parser
 * dispatches on. `event_msg` is intentionally absent - it's an envelope
 * that gets unwrapped to one of these inner types before dispatch, so it
 * never reaches the if/else chain. `session_meta` is also absent because
 * it's read separately by `captureSessionIdFromFilesystem` (first line
 * only) rather than through `parse()`.
 *
 * Adding a new entry type means: (1) add it here, (2) add an else-if
 * branch in `parse()`. TypeScript catches a typo in the branch literal
 * because the comparison narrows against `CodexDispatchType`.
 */
const CODEX_DISPATCH_TYPES = [
  'turn_context',
  'task_started',
  'token_count',
  'token_usage_record',
  'task_complete',
  'turn_aborted',
  'response_item',
] as const;

type CodexDispatchType = typeof CODEX_DISPATCH_TYPES[number];

function isCodexDispatchType(value: unknown): value is CodexDispatchType {
  return typeof value === 'string'
    && (CODEX_DISPATCH_TYPES as readonly string[]).includes(value);
}

/** Type guard for a plain JSON object (not null, not array). */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Parse an ISO timestamp string into epoch ms; fall back to Date.now() on bad input. */
function parseTimestamp(value: unknown): number {
  if (typeof value !== 'string') return Date.now();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

/**
 * The folders a rollout of a session running now can be in: UTC today's,
 * yesterday's and tomorrow's. Codex names the folder by the LOCAL date
 * (`now_local()` in `rollout/src/recorder.rs`, rust-v0.177.4), and a local date is
 * never more than a day off the UTC one, so the three hold every time zone's. A
 * distro's zone is not known here, which is why this computer's is not read
 * instead. UTC yesterday also covers a session that began before midnight.
 * Reading UTC today and yesterday alone missed every rollout written between
 * local and UTC midnight on a computer east of UTC.
 */
export function codexRecentSessionsDirs(place: CliPlace | null = null): string[] {
  const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000);
  return [codexSessionsDirForToday(place), codexSessionsDirForYesterday(place), codexSessionsDirForDate(tomorrow, place)];
}

/**
 * Compute `~/.codex/sessions/<YYYY>/<MM>/<DD>/` for the current UTC date.
 * Codex's own folder can be a day either side of it (`codexRecentSessionsDirs`).
 * Cross-platform path construction via path.join. `place` is where the
 * CLI runs when it is not this machine: a distro Codex writes under its own home.
 */
export function codexSessionsDirForToday(place: CliPlace | null = null): string {
  const now = new Date();
  return codexSessionsDirForDate(now, place);
}

export function codexSessionsDirForYesterday(place: CliPlace | null = null): string {
  const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000);
  return codexSessionsDirForDate(yesterday, place);
}

function codexSessionsDirForDate(date: Date, place: CliPlace | null): string {
  // toISOString() always returns UTC; slice(0, 10) → "YYYY-MM-DD".
  const iso = date.toISOString();
  const year = iso.slice(0, 4);
  const month = iso.slice(5, 7);
  const day = iso.slice(8, 10);
  return path.join(codexHomeDir(place), 'sessions', year, month, day);
}

/**
 * Find the first file in `directory` whose basename matches `pattern`.
 * Returns the absolute path, or null if the directory doesn't exist
 * or no file matches.
 */
export function findMatchingFile(directory: string, pattern: RegExp): string | null {
  let entries: string[];
  try {
    entries = fs.readdirSync(directory);
  } catch {
    return null;
  }
  const match = entries.find((name) => pattern.test(name));
  return match ? path.join(directory, match) : null;
}

/** rollout-<ISO-timestamp>-<UUID>.jsonl */
const ROLLOUT_FILE_PATTERN = /^rollout-.*-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/;

/** The longest `session_meta` line read. Past it the file is not read as a rollout. */
const SESSION_META_LINE_CAP_BYTES = 4 * 1024 * 1024;
const FIRST_LINE_READ_CHUNK_BYTES = 64 * 1024;

/**
 * `session_meta.payload.{id,cwd,timestamp}` from a rollout's first line.
 * `createdAtMs` is parsed from `payload.timestamp` (ISO8601 string written once
 * by Codex at session start) and is the authoritative "when did this session
 * begin" value.
 *
 * `isSubagent`: a `spawn_agent` child keeps a rollout of its own beside its
 * parent's, in the same cwd and seconds later, and says so with
 * `parent_thread_id` and `source.subagent` (measured on 0.171.0).
 */
interface SessionMeta {
  id: string;
  cwd: string;
  createdAtMs: number;
  isSubagent: boolean;
}

/**
 * What a rollout's first line says. `pending` while the line has no newline yet
 * or the file cannot be read, so a later read may still find a `session_meta`.
 * `not_session` for a complete line that is not one, or a line past the cap,
 * neither of which a later read changes.
 */
type SessionMetaRead =
  | { kind: 'meta'; meta: SessionMeta }
  | { kind: 'pending' }
  | { kind: 'not_session' };

/** The rollout's `session_meta`, or null for any file that has none now. */
function readSessionMeta(filePath: string): SessionMeta | null {
  const read = readSessionMetaOf(filePath);
  return read.kind === 'meta' ? read.meta : null;
}

function readSessionMetaOf(filePath: string): SessionMetaRead {
  const firstLine = readFirstLine(filePath);
  if (firstLine.kind === 'unreadable') return { kind: 'pending' };
  if (firstLine.kind === 'over_cap') return { kind: 'not_session' };
  const meta = parseSessionMeta(firstLine.text);
  if (meta) return { kind: 'meta', meta };
  return firstLine.complete ? { kind: 'not_session' } : { kind: 'pending' };
}

function parseSessionMeta(line: string): SessionMeta | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    // report-ok: a line that is not JSON has no session_meta; the caller decides whether a later read can differ.
    return null;
  }
  if (!isRecord(parsed) || parsed.type !== 'session_meta' || !isRecord(parsed.payload)) return null;
  const { id, cwd, timestamp, parent_thread_id: parentThreadId, source } = parsed.payload;
  if (typeof id !== 'string' || typeof cwd !== 'string' || typeof timestamp !== 'string') return null;
  const createdAtMs = Date.parse(timestamp);
  if (!Number.isFinite(createdAtMs)) return null;
  const isSubagent = typeof parentThreadId === 'string' || (isRecord(source) && 'subagent' in source);
  return { id, cwd, createdAtMs, isSubagent };
}

type FirstLineRead =
  | { kind: 'line'; text: string; complete: boolean }
  | { kind: 'over_cap' }
  | { kind: 'unreadable' };

/**
 * The file's first line, read in chunks up to its newline (`complete`), or the
 * whole file when it has none yet. A rollout grows for as long as its session
 * runs, so reading it whole to get one line cost a busy session's full
 * transcript on every poll. The line itself can be long: a recent
 * `session_meta` carries the base instructions and the project's AGENTS.md.
 */
function readFirstLine(filePath: string): FirstLineRead {
  let descriptor: number | null = null;
  try {
    descriptor = fs.openSync(filePath, 'r');
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    while (totalBytes < SESSION_META_LINE_CAP_BYTES) {
      // Unsafe is fine: only the bytes `readSync` wrote are kept.
      const chunk = Buffer.allocUnsafe(FIRST_LINE_READ_CHUNK_BYTES);
      const bytesRead = fs.readSync(descriptor, chunk, 0, chunk.length, totalBytes);
      if (bytesRead === 0) break;
      const newline = chunk.subarray(0, bytesRead).indexOf(0x0a);
      if (newline >= 0) {
        chunks.push(chunk.subarray(0, newline));
        return { kind: 'line', text: Buffer.concat(chunks).toString('utf-8'), complete: true };
      }
      chunks.push(chunk.subarray(0, bytesRead));
      totalBytes += bytesRead;
    }
    return totalBytes < SESSION_META_LINE_CAP_BYTES
      ? { kind: 'line', text: Buffer.concat(chunks).toString('utf-8'), complete: false }
      : { kind: 'over_cap' };
  } catch {
    // report-ok: a rollout that vanished or cannot be opened is skipped as a candidate, and the next poll reads it again.
    return { kind: 'unreadable' };
  } finally {
    if (descriptor !== null) fs.closeSync(descriptor);
  }
}

/** What a rollout must match to be this spawn's (`captureSessionIdFromFilesystem`). */
interface RolloutMatchWindow {
  normalizedCwd: string;
  mtimeFloorMs: number;
  createdFloorMs: number;
  createdCeilMs: number;
}

/** What one capture scan remembers between its passes (`findSpawnRollout`). */
interface RolloutScanState {
  /** Files that can never be this spawn's, by full path. */
  ruledOut: Set<string>;
  /** Rollouts this spawn may have made, by folder and floor, that no pass has taken yet: path to id and stamp. */
  held: Map<string, HeldRollout>;
}

interface HeldRollout {
  id: string;
  createdAtMs: number;
}

/**
 * One pass of the capture scan: the id of a rollout in these folders that this
 * spawn made, or null. A file ruled out by its age or its first line joins
 * `ruledOut` (its full path) and is never stat'd or read again by this scan.
 * Neither changes: a file last written before the floor existed before the
 * spawn, and a complete first line is written once. A first line with no
 * newline yet is read again on the next pass. A claimed id is skipped by its
 * name and not remembered. Any other rollout joins `held`, and each pass tests
 * it again without a read: its stamp against the bound, which moves once the
 * shell runs the typed line, then `mayBeAnotherSessions`, whose answer changes as
 * the siblings get their ids.
 */
function findSpawnRollout(
  directories: readonly string[],
  matchWindow: RolloutMatchWindow,
  scanState: RolloutScanState,
  claimedSessionIds: ReadonlySet<string> | undefined,
  mayBeAnotherSessions: ((candidate: { agentSessionId: string; startedAt: Date }) => boolean) | undefined,
): string | null {
  const { ruledOut, held } = scanState;
  const isOwn = (rollout: HeldRollout): boolean => rollout.createdAtMs <= matchWindow.createdCeilMs
    && !mayBeAnotherSessions?.({ agentSessionId: rollout.id, startedAt: new Date(rollout.createdAtMs) });
  for (const rollout of held.values()) {
    if (!claimedSessionIds?.has(rollout.id) && isOwn(rollout)) return rollout.id;
  }
  for (const directory of directories) {
    let names: string[];
    try {
      names = fs.readdirSync(directory);
    } catch {
      // report-ok: no folder yet (the first Codex run of a day, or a day that has not come) is the answer for this pass.
      continue;
    }
    for (const name of names) {
      const nameMatch = ROLLOUT_FILE_PATTERN.exec(name);
      if (!nameMatch) continue;
      const candidateId = nameMatch[1];
      if (claimedSessionIds?.has(candidateId)) continue;
      const filePath = path.join(directory, name);
      if (ruledOut.has(filePath) || held.has(filePath)) continue;
      let mtimeMs: number;
      try {
        mtimeMs = fs.statSync(filePath).mtimeMs;
      } catch {
        // report-ok: the file vanished between readdir and stat, so it is no candidate.
        continue;
      }
      if (mtimeMs < matchWindow.mtimeFloorMs) {
        ruledOut.add(filePath);
        continue;
      }
      const read = readSessionMetaOf(filePath);
      if (read.kind === 'pending') continue;
      const meta = read.kind === 'meta' ? read.meta : null;
      // A subagent's rollout: its id would resume the child, not the session.
      const mayBeThisSpawns = meta !== null
        && meta.id === candidateId
        && !meta.isSubagent
        && normalizeCwdForCompare(meta.cwd) === matchWindow.normalizedCwd
        && meta.createdAtMs >= matchWindow.createdFloorMs;
      if (!mayBeThisSpawns) {
        ruledOut.add(filePath);
        continue;
      }
      const rollout: HeldRollout = { id: candidateId, createdAtMs: meta.createdAtMs };
      held.set(filePath, rollout);
      if (isOwn(rollout)) return candidateId;
    }
  }
  return null;
}

/**
 * Normalize a path for cross-platform comparison. Codex writes
 * forward-slash paths in session_meta even on Windows, so we
 * convert backslashes and lowercase on win32 (case-insensitive fs).
 */
function normalizeCwdForCompare(raw: string): string {
  const slashed = raw.replace(/\\/g, '/');
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
}

/**
 * Read a directory and return each entry as `{ name, mtimeMs }`,
 * skipping anything that fails to stat. Used by `hasRolloutCreatedSince`
 * so it can filter by mtime before reading a candidate. Returns an empty
 * array when the directory does not exist (e.g. first-ever Codex run
 * on a new day).
 */
function safeReaddirWithStats(directory: string): Array<{ name: string; mtimeMs: number }> {
  let names: string[];
  try {
    names = fs.readdirSync(directory);
  } catch {
    return [];
  }
  const results: Array<{ name: string; mtimeMs: number }> = [];
  for (const name of names) {
    try {
      const stat = fs.statSync(path.join(directory, name));
      results.push({ name, mtimeMs: stat.mtimeMs });
    } catch {
      // File vanished between readdir and stat - skip.
    }
  }
  return results;
}

/**
 * Whether one of these folders holds a rollout in `normalizedCwd` whose
 * `session_meta` was made at or after the spawn (the same 1 s slack
 * `captureSessionIdFromFilesystem` allows). `storeEvidence`'s question, so it
 * has no upper bound and reads no cheap mtime away: a rollout this session made
 * has an mtime at or after the spawn, and the 30 s floor only spares reading
 * every historical file. A rollout another session claimed (`claimedSessionIds`)
 * is skipped by its file name, before it is read, and a subagent's rollout once
 * its `session_meta` says so.
 */
function hasRolloutCreatedSince(
  directories: string[],
  normalizedCwd: string,
  spawnedAtMs: number,
  claimedSessionIds?: ReadonlySet<string>,
): boolean {
  for (const directory of directories) {
    const entries = safeReaddirWithStats(directory)
      .filter((entry) => ROLLOUT_FILE_PATTERN.test(entry.name) && entry.mtimeMs >= spawnedAtMs - 30_000);
    for (const entry of entries) {
      const fileSessionId = entry.name.match(ROLLOUT_FILE_PATTERN)![1];
      if (claimedSessionIds?.has(fileSessionId)) continue;
      const meta = readSessionMeta(path.join(directory, entry.name));
      if (!meta || meta.id !== fileSessionId) continue;
      if (meta.isSubagent) continue;
      if (normalizeCwdForCompare(meta.cwd) !== normalizedCwd) continue;
      if (meta.createdAtMs >= spawnedAtMs - 1000) return true;
    }
  }
  return false;
}

/** Simple async sleep helper for polling loops. */
function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Build a sparse SessionUsage from the fields captured in a parse pass.
 * Returns null if no relevant fields were seen (avoids noisy no-op usage
 * updates).
 *
 * IMPORTANT: Only includes fields that were actually captured in this
 * chunk. Uncaptured fields are omitted entirely (not defaulted to 0) so
 * that the shallow spread merge in `UsageAccumulator.setSessionUsage()` does
 * not overwrite correct base values with zeros. For example, a chunk
 * containing only `turn_context` (model name) must NOT include
 * `contextWindowSize: 0` because that would overwrite a previously-set
 * window size from a `task_started` chunk.
 *
 * `usedPercentage` is never included - it's a derived value that
 * `setSessionUsage()` recalculates after merging, when both
 * `usedTokens` and `contextWindowSize` are available from potentially
 * different chunks.
 */
function buildUsage(captured: {
  modelId: string | undefined;
  effort?: string | undefined;
  contextWindowSize: number | undefined;
  totalInputTokens: number | undefined;
  totalOutputTokens: number | undefined;
  cachedInputTokens: number | undefined;
  rateLimits?: RateLimitWindow[] | undefined;
}): SessionUsage | null {
  const {
    modelId,
    effort,
    contextWindowSize,
    totalInputTokens,
    totalOutputTokens,
    cachedInputTokens,
    rateLimits,
  } = captured;

  const hasModel = modelId !== undefined;
  const hasTokens = totalInputTokens !== undefined || totalOutputTokens !== undefined;
  if (!hasModel && !hasTokens && contextWindowSize === undefined && rateLimits === undefined) {
    return null;
  }

  // Build a sparse contextWindow with only captured fields. Keys that
  // are absent from this object will not overwrite existing base values
  // when spread-merged in setSessionUsage().
  const contextWindow: Record<string, number> = {};
  if (totalInputTokens !== undefined) {
    contextWindow.usedTokens = totalInputTokens;
    contextWindow.totalInputTokens = totalInputTokens;
  }
  if (totalOutputTokens !== undefined) {
    contextWindow.totalOutputTokens = totalOutputTokens;
  }
  if (cachedInputTokens !== undefined) {
    contextWindow.cacheTokens = cachedInputTokens;
  }
  if (contextWindowSize !== undefined) {
    contextWindow.contextWindowSize = contextWindowSize;
  }
  // Calculate usedPercentage only when both values are in THIS chunk.
  // When they arrive in separate chunks, setSessionUsage() recalculates
  // after merge. Including it here when possible avoids a brief 0%
  // flash on full-chunk scenarios (e.g. token_count with model_context_window).
  if (contextWindowSize !== undefined && contextWindowSize > 0 && totalInputTokens !== undefined) {
    contextWindow.usedPercentage = (totalInputTokens / contextWindowSize) * 100;
  }

  const result: Record<string, unknown> = {};
  if (Object.keys(contextWindow).length > 0) {
    result.contextWindow = contextWindow;
  }
  if (rateLimits !== undefined) {
    result.rateLimits = rateLimits;
  }
  if (hasModel) {
    // The rollout is Codex's own record of the model a turn ran on, so this
    // block is agent-reported, not the `--model` the spawn seeded.
    result.model = {
      id: modelId,
      displayName: modelId,
      reportedByAgent: true,
      ...(effort !== undefined ? { effort } : {}),
    };
  }

  return result as unknown as SessionUsage;
}
