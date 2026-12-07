import fs from 'node:fs';
import path from 'node:path';
import type { RemoteTranscriptSearch, TranscriptEntry, TranscriptBlock, TranscriptTurnUsage } from '../../../../shared/types';
import type { TranscriptPageReadRequest, TranscriptPageReadResult } from '../../agent-adapter';
import { codexHomeDir } from './config-toml';
import { codexTurnUsage, isEmptyTurnUsage } from './transcript-usage';
import type { CliPlace } from '../../shared/cli-target';
import { touchBounded } from '../../shared/bounded-lru';
import { readJsonlWindow } from '../../shared/history-scan';
import { jsonlEarlierHistory, readJsonlHistoryPage, splitJsonlLines, stampOrigin, type JsonlLine } from '../../shared/jsonl-history-page';
import { parseWindowBytes, prependTruncationMarker } from '../../shared/transcript-truncation';
import { timeSyncWork } from '../../../diagnostics/event-loop-lag';

/** Codex uuids number lines (see `parseCodexRecord`), so the tail, its notice and every page count them. */
const UUIDS_NUMBER_LINES = true;

/**
 * Parse Codex CLI's native rollout JSONL into agent-agnostic
 * `TranscriptEntry[]` for the MCP `get_transcript` structured format.
 *
 * Schema (empirically verified against real Codex rollouts, 2026-06):
 * append-only JSONL, one object per line as `{ timestamp, type, payload }`.
 * The conversation lives in `type: "response_item"` entries; Codex also emits
 * a parallel `type: "event_msg"` stream that duplicates user/assistant text,
 * so we read `response_item` ONLY to avoid double-rendering every turn.
 *
 * `response_item` payload variants:
 *   - `message` with `role`:
 *       - `developer` / `system`: instruction wrappers - skipped.
 *       - `user`: `content[].input_text` joined. Codex injects an
 *         `<environment_context>` (and sometimes `<user_instructions>`)
 *         wrapper as a synthetic user turn; those are skipped.
 *       - `assistant`: `content[].output_text` joined -> assistant text.
 *   - `reasoning`: `summary[]` of `{ type: "summary_text", text }`. Real
 *     rollouts almost always carry an empty summary plus `encrypted_content`
 *     (no plaintext), so only non-empty summaries become thinking blocks.
 *   - `function_call`: `{ name, arguments (JSON string), call_id }` -> tool_use.
 *   - `custom_tool_call`: `{ name, input (raw text), call_id }` -> tool_use
 *     (every `apply_patch`).
 *   - `local_shell_call` / `web_search_call`: `{ action }` -> tool_use.
 *   - `function_call_output` / `custom_tool_call_output`: `{ call_id, output }`
 *     -> tool_result.
 *
 * Model is tracked from `turn_context` entries (`payload.model`) and attached
 * to the assistant entries that follow.
 *
 * `type: "token_usage_record"` lines (0.154.0 rollouts hold them, 0.141.0
 * ones do not) are one model response's usage each. The newest assistant entry of that response carries
 * it as `usage`, which is what puts the session's own turns in the turn ledger
 * (`attributeTurnUsage`).
 *
 * Defensive parsing throughout: a malformed line is skipped, never thrown.
 */
export async function parseCodexTranscript(
  agentSessionId: string,
  filePath: string,
): Promise<TranscriptEntry[]> {
  // Bounded tail read rather than a whole-file one: a transcript has no size
  // ceiling, and reading one whole is what OOM'd the main process.
  // `countOmittedLines` because the uuids below embed the ABSOLUTE physical
  // line index (see there). A rollout is append-only, so that index is stable.
  const window = await readJsonlWindow(filePath, {
    maxBytes: parseWindowBytes(),
    countOmittedLines: UUIDS_NUMBER_LINES,
  });
  if (window.totalBytes === 0) return [];

  // Line indices must stay absolute within the FILE, not relative to the
  // window (the Grok precedent), so the lines are numbered from the count
  // before it.
  const entries = parseCodexLines(
    agentSessionId,
    splitJsonlLines(window.text, window.startByte, window.omittedLineCount),
    { readsFromFileStart: window.omittedBytes === 0 },
  );
  // The notice carries the cursor the Conversation viewer pages the left-out
  // history from (`readCodexTranscriptPage`), with the line count the uuids need.
  return prependTruncationMarker(entries, window.omittedBytes, window.totalBytes, jsonlEarlierHistory(agentSessionId, window, UUIDS_NUMBER_LINES));
}

/**
 * One page of a Codex rollout's history for the Conversation viewer
 * (`AgentAdapter.readTranscriptPage`). Every uuid is named by its line, so
 * cursors carry a line count.
 */
export function readCodexTranscriptPage(
  agentSessionId: string,
  filePath: string,
  request: TranscriptPageReadRequest,
): Promise<TranscriptPageReadResult> {
  return readJsonlHistoryPage({
    filePath,
    request,
    countLines: UUIDS_NUMBER_LINES,
    parseLines: (lines) => parseCodexLines(agentSessionId, lines, null),
  });
}

/**
 * What one read carries from line to line: the model the last `turn_context`
 * named, and, on the read that feeds the turn ledger, where the next
 * `token_usage_record` belongs.
 */
interface CodexLineState {
  model: string | undefined;
  usage: CodexUsageState | null;
}

/**
 * A response's items are written before its `token_usage_record`, and the
 * record names no item, so its usage goes on the newest assistant entry no
 * earlier record claimed. That entry's uuid is the turn's ledger key.
 */
interface CodexUsageState {
  /** Index in the entries of the newest assistant entry no record has claimed, or null. */
  unclaimedAssistant: number | null;
  /** Usage of responses that left no assistant entry (reasoning with no summary), owed to the next one that does. */
  carried: TranscriptTurnUsage | null;
  /**
   * False while a record may close a response whose items the read began past: a tail of a rollout
   * over the read cap, until its first assistant entry. A read from the file's start begins true.
   */
  ownsNextRecord: boolean;
  seenResponses: Set<string>;
}

/** A response that reported no usage. */
const NO_TURN_USAGE: TranscriptTurnUsage = { inputTokens: 0, outputTokens: 0, cacheCreationInputTokens: 0, cacheReadInputTokens: 0 };

/** How a read attributes turn usage, or null for a read that carries none. */
type CodexTurnUsageRead = { readsFromFileStart: boolean } | null;

/**
 * Parse whole lines into entries, each stamped with the byte its line starts at.
 *
 * The model starts unknown on every call, so assistant entries before a read's
 * first `turn_context` carry none. The tail has always read its own start that
 * way, and a history page reads its start the same way: carrying the model in
 * from earlier lines would need state between reads, which a page keeps none
 * of. Rollouts measured on the dev machine were at most 0.3 MB, far under the
 * tail's cap, so in practice a rollout is read whole and never paged.
 *
 * `turnUsage` is set on the tail read, the one the conversation indexer walks:
 * its assistant entries carry each response's usage for the turn ledger. A
 * history page carries none, for the same reason it carries no earlier model:
 * a record's items can sit on the other side of a page's edge.
 */
function parseCodexLines(agentSessionId: string, lines: ReadonlyArray<JsonlLine>, turnUsage: CodexTurnUsageRead): TranscriptEntry[] {
  return timeSyncWork('transcript:parse-codex', () => collectCodexEntries(agentSessionId, lines, turnUsage));
}

function collectCodexEntries(agentSessionId: string, lines: ReadonlyArray<JsonlLine>, turnUsage: CodexTurnUsageRead): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  const state: CodexLineState = {
    model: undefined,
    usage: turnUsage
      ? { unclaimedAssistant: null, carried: null, ownsNextRecord: turnUsage.readsFromFileStart, seenResponses: new Set() }
      : null,
  };
  for (const { text: line, byte, line: lineNumber } of lines) {
    if (line.length === 0) continue;
    const firstNew = entries.length;
    parseCodexRecord(agentSessionId, line, lineNumber ?? 0, state, entries);
    stampOrigin(entries, firstNew, agentSessionId, byte);
    if (state.usage) {
      for (let index = firstNew; index < entries.length; index += 1) {
        if (entries[index].kind !== 'assistant') continue;
        state.usage.unclaimedAssistant = index;
        state.usage.ownsNextRecord = true;
      }
    }
  }
  return entries;
}

/**
 * Put one `token_usage_record` on the response it closes. Once per
 * `response_id`, and only the session's own thread's. A response with no
 * tokens writes nothing.
 */
function attributeTurnUsage(
  agentSessionId: string,
  payload: Record<string, unknown>,
  lineNumber: number,
  state: CodexUsageState,
  entries: TranscriptEntry[],
): void {
  if (typeof payload.thread_id === 'string' && payload.thread_id !== agentSessionId) return;
  const responseId = typeof payload.response_id === 'string' && payload.response_id.length > 0 ? payload.response_id : `line-${lineNumber}`;
  if (state.seenResponses.has(responseId)) return;
  state.seenResponses.add(responseId);
  // A record with no usage still closes its response: read as zero tokens, it claims the
  // response's assistant entry, so a later response's tokens are never put on it.
  const usage = codexTurnUsage(payload.usage) ?? NO_TURN_USAGE;
  // The read began past this response's items (a tail of a rollout over the read cap). An earlier
  // read gave it its row, so carrying it onto the next response would count it twice.
  if (!state.ownsNextRecord) return;
  const owed: TranscriptTurnUsage = state.carried
    ? {
      inputTokens: state.carried.inputTokens + usage.inputTokens,
      outputTokens: state.carried.outputTokens + usage.outputTokens,
      cacheCreationInputTokens: state.carried.cacheCreationInputTokens + usage.cacheCreationInputTokens,
      cacheReadInputTokens: state.carried.cacheReadInputTokens + usage.cacheReadInputTokens,
    }
    : usage;
  const entry = state.unclaimedAssistant === null ? undefined : entries[state.unclaimedAssistant];
  if (!entry || entry.kind !== 'assistant') {
    state.carried = owed;
    return;
  }
  state.carried = null;
  state.unclaimedAssistant = null;
  if (!isEmptyTurnUsage(owed)) entry.usage = owed;
}

/** Parse one JSONL record, appending what it yields and noting a new model. */
function parseCodexRecord(
  agentSessionId: string,
  line: string,
  lineNumber: number,
  state: CodexLineState,
  entries: TranscriptEntry[],
): void {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return;
  }
  if (!isRecord(raw)) return;

  const ts = parseTimestamp(raw.timestamp);

  if (raw.type === 'turn_context' && isRecord(raw.payload)) {
    const model = raw.payload.model;
    if (typeof model === 'string' && model.length > 0) state.model = model;
    return;
  }

  if (raw.type === 'token_usage_record' && isRecord(raw.payload)) {
    if (state.usage) attributeTurnUsage(agentSessionId, raw.payload, lineNumber, state.usage, entries);
    return;
  }

  if (raw.type !== 'response_item' || !isRecord(raw.payload)) return;
  const payload = raw.payload;
  // Session-scoped and ABSOLUTE. Both halves are load-bearing, and a rollout
  // carries no per-record id to derive either from (only `function_call` /
  // `function_call_output` have a `call_id`, and they share it as a pair).
  //   - absolute, because these uuids are the persisted citation anchors
  //     `sliceTranscriptAroundUuid` resolves against. The window-relative
  //     counter this replaced renumbered every turn once a transcript grew
  //     past the read cap and the tail window started sliding.
  //   - session-scoped, because `resolveTaskTranscript` stitches every
  //     session a task has had and dedups by uuid keeping the first. Two
  //     Codex sessions on one task both minted `codex-0..N`, so the second
  //     session's turns collided with the first's and vanished from the
  //     Conversation tab. That bug did not need a large transcript.
  const uuid = `${agentSessionId}:${lineNumber}`;

  if (payload.type === 'message') {
    const role = payload.role;
    if (role !== 'user' && role !== 'assistant') return; // skip developer/system
    const text = joinContentText(payload.content);
    if (text.length === 0) return;
    if (role === 'user') {
      // Skip Codex's injected context wrappers (not authored by the user).
      if (text.startsWith('<environment_context>') || text.startsWith('<user_instructions>')) {
        return;
      }
      entries.push({ kind: 'user', uuid, ts, text });
    } else {
      entries.push({ kind: 'assistant', uuid, ts, model: state.model, blocks: [{ type: 'text', text }] });
    }
    return;
  }

  if (payload.type === 'reasoning') {
    const blocks: TranscriptBlock[] = [];
    if (Array.isArray(payload.summary)) {
      for (const item of payload.summary) {
        if (isRecord(item) && typeof item.text === 'string' && item.text.length > 0) {
          blocks.push({ type: 'thinking', text: item.text });
        }
      }
    }
    if (blocks.length > 0) {
      entries.push({ kind: 'assistant', uuid, ts, model: state.model, blocks });
    }
    return;
  }

  if (payload.type === 'function_call') {
    const callId = typeof payload.call_id === 'string' ? payload.call_id : '';
    const name = typeof payload.name === 'string' ? payload.name : 'function';
    const input = typeof payload.arguments === 'string'
      ? (tryParseJson(payload.arguments) ?? payload.arguments)
      : payload.arguments;
    entries.push({
      kind: 'assistant',
      uuid,
      ts,
      model: state.model,
      blocks: [{ type: 'tool_use', id: callId, name, input }],
    });
    return;
  }

  // A freeform tool's call: `input` is raw text, not JSON. Every `apply_patch`
  // is one ("This is a FREEFORM tool, so do not wrap the patch in JSON",
  // `codex-rs/core/src/tools/handlers/apply_patch_spec.rs` at rust-v0.163.0).
  if (payload.type === 'custom_tool_call') {
    const callId = typeof payload.call_id === 'string' ? payload.call_id : '';
    const name = typeof payload.name === 'string' ? payload.name : 'tool';
    const text = typeof payload.input === 'string' ? payload.input : stringifyOutput(payload.input);
    const input = name === CODEX_PATCH_TOOL ? patchToolInput(text) : text;
    entries.push({
      kind: 'assistant',
      uuid,
      ts,
      model: state.model,
      blocks: [{ type: 'tool_use', id: callId, name, input }],
    });
    return;
  }

  // The shell tool of older models and the hosted web search
  // (`ResponseItem::LocalShellCall` / `WebSearchCall`, `codex-rs/protocol/src/models.rs`
  // at rust-v0.163.0). Each records what it did as `action`; a web search
  // carries no `call_id` and has no output item.
  if (payload.type === 'local_shell_call' || payload.type === 'web_search_call') {
    const callId = typeof payload.call_id === 'string' ? payload.call_id : '';
    const name = payload.type === 'local_shell_call' ? 'local_shell' : 'web_search';
    entries.push({
      kind: 'assistant',
      uuid,
      ts,
      model: state.model,
      blocks: [{ type: 'tool_use', id: callId, name, input: payload.action ?? {} }],
    });
    return;
  }

  if (payload.type === 'function_call_output' || payload.type === 'custom_tool_call_output') {
    const callId = typeof payload.call_id === 'string' ? payload.call_id : '';
    entries.push({
      kind: 'tool_result',
      uuid,
      ts,
      toolUseId: callId,
      content: stringifyOutput(payload.output),
    });
  }
}

/**
 * Locate the rollout JSONL for a known Codex session id. Unlike the
 * telemetry-side `CodexSessionHistoryParser.locate` (which polls only
 * today/yesterday for the post-spawn capture window), this walks the
 * `~/.codex/sessions/<YYYY>/<MM>/<DD>` tree newest-first so an older session
 * can be viewed on demand. Returns the absolute path, or null if not found.
 * `place` is where the CLI ran when it was not this machine (a WSL distro).
 */
export function locateCodexTranscriptFile(agentSessionId: string, place: CliPlace | null = null): string | null {
  const root = path.join(codexHomeDir(place), 'sessions');
  const pattern = rolloutFilePattern(agentSessionId);

  for (const year of listDescending(root)) {
    const yearDir = path.join(root, year);
    for (const month of listDescending(yearDir)) {
      const monthDir = path.join(yearDir, month);
      for (const day of listDescending(monthDir)) {
        const dayDir = path.join(monthDir, day);
        let names: string[];
        try {
          names = fs.readdirSync(dayDir);
        } catch {
          continue;
        }
        const match = names.find((name) => pattern.test(name));
        if (match) return path.join(dayDir, match);
      }
    }
  }
  return null;
}

const FOUND_ROLLOUTS_LIMIT = 256;
const FOUND_ROLLOUTS_BYTE_BUDGET = 64 * 1024;
/** Where `findCodexTranscriptFile` found each rollout, by sessions folder and id. */
const foundRollouts = new Map<string, string>();

/**
 * The same newest-first walk on `fs.promises`, for the adapter's on-demand
 * `locateSessionHistoryFile`. Several of its callers run on main (the Command
 * Terminal's Earlier conversations once per row, the handoff, session files,
 * analytics), where a synchronous readdir per day folder would hold the loop.
 * It replaced the telemetry locate there, which looked only in today's and
 * yesterday's folders and polled 5 s for anything older, so every on-demand
 * read of an older conversation found nothing and an Earlier conversations
 * row for it was deleted.
 */
export async function findCodexTranscriptFile(agentSessionId: string, place: CliPlace | null = null): Promise<string | null> {
  const root = path.join(codexHomeDir(place), 'sessions');
  // An Earlier conversations list asks for the same rollouts each time it
  // opens; a found one is re-checked instead of walked to again.
  const key = `${root}\u0000${agentSessionId}`;
  const known = foundRollouts.get(key);
  // report-ok: a remembered rollout that is gone is the answer, and the walk below looks again.
  if (known && await fs.promises.stat(known).then(() => true, () => false)) return known;
  foundRollouts.delete(key);
  const pattern = rolloutFilePattern(agentSessionId);

  for (const year of await listDescendingAsync(root)) {
    const yearDir = path.join(root, year);
    for (const month of await listDescendingAsync(yearDir)) {
      const monthDir = path.join(yearDir, month);
      for (const day of await listDescendingAsync(monthDir)) {
        const dayDir = path.join(monthDir, day);
        const names = await fs.promises.readdir(dayDir).catch((): string[] => []);
        const match = names.find((name) => pattern.test(name));
        if (!match) continue;
        const filePath = path.join(dayDir, match);
        touchBounded(foundRollouts, key, filePath, {
          limit: FOUND_ROLLOUTS_LIMIT,
          byteBudget: FOUND_ROLLOUTS_BYTE_BUDGET,
          sizeOf: (held) => held.length,
          minRetained: 0,
        });
        return filePath;
      }
    }
  }
  return null;
}

/** Codex writes `rollout-<ISO timestamp>-<session id>.jsonl`; the timestamp is unknown, the id unique. */
function rolloutFilePattern(agentSessionId: string): RegExp {
  const escapedId = agentSessionId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^rollout-.*-${escapedId}\\.jsonl$`);
}

/**
 * The folder rollouts copied from a host land in, under `sessions/`, three levels deep as the readers walk.
 * One date no rollout has: a resume on a later day reuses the copy instead of starting a second one, and the
 * date folder on the host could not be told from here anyway. It is the host's own clock, and a resume keeps
 * the folder of the day the session began.
 */
const HOST_COPY_FOLDERS = ['0000', '00', '00'];

/**
 * How a rollout on a host is found and where its copy goes. The host walks its whole sessions tree, because
 * a resume appends to the file of the day the session began, and Codex writes a new session's file only at its
 * first persist, so it may not be there yet. A plain `.jsonl` alone matches: Codex compresses a cold rollout to
 * `.jsonl.zst`, and a resume writes the plain file back before it appends.
 */
export function codexHostRolloutSearch(agentSessionId: string, place: CliPlace): RemoteTranscriptSearch {
  const sessions = path.join(codexHomeDir(place), 'sessions');
  return {
    directory: sessions,
    depth: HOST_COPY_FOLDERS.length,
    fileName: rolloutFilePattern(agentSessionId).source,
    localPath: path.join(sessions, ...HOST_COPY_FOLDERS, `rollout-copy-${agentSessionId}.jsonl`),
  };
}

function listDescending(directory: string): string[] {
  try {
    return fs.readdirSync(directory).sort(descending);
  } catch {
    return [];
  }
}

async function listDescendingAsync(directory: string): Promise<string[]> {
  try {
    return (await fs.promises.readdir(directory)).sort(descending);
  } catch {
    return [];
  }
}

function descending(left: string, right: string): number {
  return left < right ? 1 : left > right ? -1 : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseTimestamp(value: unknown): number {
  if (typeof value !== 'string') return Date.now();
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : Date.now();
}

/** Join the `text` fields of a Codex message `content[]` (input_text/output_text/text). */
function joinContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (isRecord(block) && typeof block.text === 'string') parts.push(block.text);
  }
  return parts.join('').trim();
}

function tryParseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

/** Codex's file-editing tool, a FREEFORM tool whose input is the patch text. */
export const CODEX_PATCH_TOOL = 'apply_patch';

/**
 * The input field that names the file an `apply_patch` call changes, for the
 * memory index's change corpus (`AgentAdapter.fileChangeTools`).
 */
export const CODEX_PATCH_PATH_FIELD = 'file_path';

/**
 * The files a patch names, in order: each `*** Add File:`, `*** Update File:`,
 * `*** Delete File:` header and a `*** Move to:` target. The grammar is the
 * `apply_patch` tool's own (`add_hunk`, `delete_hunk`, `update_hunk` and
 * `change_move` in codex-rs/core/assets/tools/apply_patch.lark at rust-v0.163.0,
 * which apply_patch_spec.rs loads).
 */
export function patchFilePaths(patch: string): string[] {
  const paths: string[] = [];
  for (const match of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+?)\s*$/gm)) {
    if (!paths.includes(match[1])) paths.push(match[1]);
  }
  return paths;
}

/**
 * An `apply_patch` call's input as a `tool_use` carries it: the first file the
 * patch names as `file_path`, ahead of the patch, so the memory index's change
 * corpus finds Codex's edits the way it finds Claude's `Edit` (its chunker
 * writes the input as JSON cut at 200 characters, so the path must come
 * first). A patch that touches several files is recorded under its first. A
 * patch naming no file stays the raw text.
 */
function patchToolInput(patch: string): string | { file_path: string; patch: string } {
  const [firstPath] = patchFilePaths(patch);
  return firstPath ? { file_path: firstPath, patch } : patch;
}

/**
 * A tool output's text. `output` is a string or an array of content items
 * (`FunctionCallOutputPayload`, `#[serde(untagged)]` in `codex-rs/protocol/src/models.rs`
 * at rust-v0.163.0), whose text items are joined; any other shape is stringified.
 */
function stringifyOutput(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value === undefined || value === null) return '';
  if (Array.isArray(value) && value.some((item) => isRecord(item) && typeof item.text === 'string')) {
    return value
      .filter((item): item is Record<string, unknown> & { text: string } => isRecord(item) && typeof item.text === 'string')
      .map((item) => item.text)
      .join('\n');
  }
  try {
    return JSON.stringify(value, null, 2);
  } catch {
    return String(value);
  }
}
