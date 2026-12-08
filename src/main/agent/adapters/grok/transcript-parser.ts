import fs from 'node:fs';
import type {
  TranscriptEntry,
  TranscriptBlock,
  TranscriptUsage,
  TranscriptToolCounts,
  PerToolStat,
} from '../../../../shared/types';
import type { ParsedTranscriptWindow, TranscriptPageReadRequest, TranscriptPageReadResult } from '../../agent-adapter';
import { readJsonlWindow, streamJsonlRecords } from '../../shared/history-scan';
import { jsonlEarlierHistory, readJsonlHistoryPage, splitJsonlLines, stampOrigin, type JsonlLine } from '../../shared/jsonl-history-page';
import { parseWindowBytes, prependTruncationMarker } from '../../shared/transcript-truncation';
import { timeSyncWork } from '../../../diagnostics/event-loop-lag';
import { grokAgentHostUsageJsonPath, grokTranscriptReadPath, grokUpdatesJsonlPath } from './session-paths';
import { cursorDisplayedUserText, parseCursorClock } from '../cursor/transcript-parser';
import type { CliPlace } from '../../shared/cli-target';

/** Grok uuids number lines (see below), so the tail, its notice and every page count them. */
const UUIDS_NUMBER_LINES = true;

/**
 * Parse Grok Build's native session files into agent-agnostic structures.
 *
 * Conversation files:
 *
 * - Grok 1.x `chat_history.jsonl` under
 *   `~/.grok/sessions/<encodeURIComponent(cwd)>/<sessionId>/`. Record schema
 *   (verified against real grok 1.0.0 sessions):
 *     { type: 'system' | 'user' | 'assistant' | 'reasoning' | 'tool_result',
 *       content: string | {type:'text',text} | blocks[],
 *       synthetic_reason?, tool_calls?, tool_call_id?, model_id?,
 *       reasoning_effort?, summary?, status? }
 *   Genuine user turns have NO `synthetic_reason` (synthetic records carry
 *   `project_instructions` / `system_reminder` and are injected context,
 *   not conversation) and wrap the typed text in `<user_query>` tags.
 *   Assistant tool calls ride `tool_calls: [{id, name, arguments}]` where
 *   `arguments` is a JSON-encoded string. A `reasoning` record's summary is
 *   a thinking entry of its own. Records carry NO timestamps - entries get
 *   a single parse-time stamp (the Droid fallback precedent) and
 *   synthesized `<sessionId>:<line>` uuids.
 *
 * - Grok 2.x unified `agent-transcripts/<id>/<id>.jsonl`, Cursor's
 *   `{ role, message.content }` JSONL. User lines wrap the typed prompt in
 *   `<timestamp>` then `<user_query>`. Assistant lines carry `text` and
 *   `tool_use` blocks. The 2.x path wins when both generations are on disk.
 *
 * - `updates.jsonl` (1.x) -> `TranscriptUsage` / `TranscriptToolCounts` for
 *   the lifetime rollup. `turn_completed.usage` is CUMULATIVE across the
 *   session, which is exactly what the lifetime rollup wants - the LAST
 *   turn_completed wins. Tool calls are counted from distinct `tool_call`
 *   update ids. Grok 2.x has no updates.jsonl; `usage.json` supplies the
 *   token totals when that file is present locally.
 */
export async function parseGrokTranscript(
  agentSessionId: string,
  cwd: string,
  place: CliPlace | null = null,
): Promise<{ entries: TranscriptEntry[]; sourcePath: string | null }> {
  const filePath = grokTranscriptReadPath(cwd, agentSessionId, place);
  // Bounded tail read rather than a whole-file one, and `countOmittedLines`
  // because Grok's uuids embed the ABSOLUTE physical line index (see below).
  const window = await readJsonlWindow(filePath, {
    maxBytes: parseWindowBytes(),
    countOmittedLines: UUIDS_NUMBER_LINES,
  });
  if (window.totalBytes === 0) {
    return { entries: [], sourcePath: null };
  }

  // Line indices must stay absolute within the FILE, not relative to the
  // window: these uuids are the persisted citation anchors that
  // `sliceTranscriptAroundUuid` resolves against, so renumbering them when a
  // transcript grows past the cap would silently break every stored citation.
  const entries = parseGrokLines(agentSessionId, splitJsonlLines(window.text, window.startByte, window.omittedLineCount));
  // The notice carries the cursor the Conversation viewer pages the left-out
  // history from (`readGrokTranscriptPage`), with the line count the uuids need.
  return {
    entries: prependTruncationMarker(entries, window.omittedBytes, window.totalBytes, jsonlEarlierHistory(agentSessionId, window, UUIDS_NUMBER_LINES)),
    sourcePath: filePath,
  };
}

/**
 * One bounded byte window of the conversation JSONL (2.x agent-host or 1.x
 * `chat_history.jsonl`), for the walks that cover a whole conversation
 * (`AgentAdapter.parseTranscriptWindow`: the conversation index, the
 * transcript archive, the message trail). Stateless. The lines before the
 * window are counted so every entry gets the uuid the tail parse and a
 * history page give its line (`<sessionId>:<physical line>`), which is
 * what a stored citation resolves against. Grok reports no usage per
 * line, so the caller's attribution carry is untouched.
 */
export async function parseGrokTranscriptWindow(
  agentSessionId: string,
  filePath: string,
  startByte: number,
  maxBytes: number,
): Promise<ParsedTranscriptWindow> {
  const window = await readJsonlWindow(filePath, { startByte, maxBytes, countOmittedLines: UUIDS_NUMBER_LINES });
  return {
    entries: parseGrokLines(agentSessionId, splitJsonlLines(window.text, window.startByte, window.omittedLineCount)),
    sourcePath: filePath,
    nextByteOffset: window.nextByteOffset,
    totalBytes: window.totalBytes,
    firstByteOffset: window.startByte,
    endByte: window.endByte,
  };
}

/**
 * One page of a Grok transcript's history for the Conversation viewer
 * (`AgentAdapter.readTranscriptPage`). Every uuid is named by its line, so
 * cursors carry a line count.
 */
export function readGrokTranscriptPage(
  agentSessionId: string,
  filePath: string,
  request: TranscriptPageReadRequest,
): Promise<TranscriptPageReadResult> {
  return readJsonlHistoryPage({
    filePath,
    request,
    countLines: UUIDS_NUMBER_LINES,
    parseLines: (lines) => parseGrokLines(agentSessionId, lines),
  });
}

/** Parse whole lines into entries, each stamped with the byte its line starts at. */
function parseGrokLines(agentSessionId: string, lines: ReadonlyArray<JsonlLine>): TranscriptEntry[] {
  return timeSyncWork('transcript:parse-grok', () => collectGrokEntries(agentSessionId, lines));
}

function collectGrokEntries(agentSessionId: string, lines: ReadonlyArray<JsonlLine>): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  const parseTimeTs = Date.now();
  let carriedTimestampMs = 0;
  for (const { text: line, byte, line: lineNumber } of lines) {
    if (line.length === 0) continue;
    const firstNew = entries.length;
    const userClockMs = parseGrokRecord(
      `${agentSessionId}:${lineNumber ?? 0}`,
      line,
      parseTimeTs,
      () => carriedTimestampMs,
      entries,
    );
    if (userClockMs > 0) carriedTimestampMs = userClockMs;
    stampOrigin(entries, firstNew, agentSessionId, byte);
  }
  return entries;
}

/** The minute mark for an entry stamped from a Grok 2.x user clock. None when there is no clock. */
function minuteMark(ts: number): { tsPrecision?: 'minute' } {
  return ts > 0 ? { tsPrecision: 'minute' } : {};
}

/**
 * Parse one JSONL record, appending what it yields. Returns the 2.x user
 * turn's own clock, or 0 (1.x records have no clock).
 */
function parseGrokRecord(
  uuid: string,
  line: string,
  parseTimeTs: number,
  readCarriedClockMs: () => number,
  entries: TranscriptEntry[],
): number {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return 0;
  }
  if (!isRecord(raw)) return 0;

  if (raw.role === 'user' && isRecord(raw.message)) {
    const stored = extractTextContent(raw.message.content) ?? '';
    const text = cursorDisplayedUserText(stored);
    if (!text) return 0;
    const ownClockMs = grokAgentHostUserClockMs(stored);
    const ts = ownClockMs > 0 ? ownClockMs : readCarriedClockMs();
    entries.push({ kind: 'user', uuid, ts, ...minuteMark(ts), text });
    return ownClockMs;
  }
  if (raw.role === 'assistant' && isRecord(raw.message)) {
    const blocks = grokAgentHostAssistantBlocks(raw.message.content, uuid);
    if (blocks.length === 0) return 0;
    const ts = readCarriedClockMs();
    entries.push({ kind: 'assistant', uuid, ts, ...minuteMark(ts), blocks });
    return 0;
  }

  const model = typeof raw.model_id === 'string' && raw.model_id.length > 0 ? raw.model_id : undefined;

  if (raw.type === 'user') {
    if (typeof raw.synthetic_reason === 'string' && raw.synthetic_reason.length > 0) return 0;
    const text = extractTextContent(raw.content);
    if (!text) return 0;
    entries.push({ kind: 'user', uuid, ts: parseTimeTs, text: unwrapUserQuery(text) });
  } else if (raw.type === 'reasoning') {
    // A reasoning record precedes the assistant record it belongs to, and is
    // its own thinking entry rather than a block carried onto that assistant.
    // Carrying it made a line's entries depend on the line before, so a tail
    // or history page that started between the two lost the thinking.
    const summaryText = extractReasoningSummary(raw.summary);
    if (!summaryText) return 0;
    entries.push({ kind: 'assistant', uuid, ts: parseTimeTs, model, blocks: [{ type: 'thinking', text: summaryText }] });
  } else if (raw.type === 'assistant') {
    const blocks: TranscriptBlock[] = [];
    const text = extractTextContent(raw.content);
    if (text) blocks.push({ type: 'text', text });
    if (Array.isArray(raw.tool_calls)) {
      for (const call of raw.tool_calls) {
        if (!isRecord(call)) continue;
        blocks.push({
          type: 'tool_use',
          id: typeof call.id === 'string' ? call.id : '',
          name: typeof call.name === 'string' ? call.name : 'tool',
          input: parseToolArguments(call.arguments),
        });
      }
    }
    if (blocks.length === 0) return 0;
    entries.push({ kind: 'assistant', uuid, ts: parseTimeTs, model, blocks });
  } else if (raw.type === 'tool_result') {
    entries.push({
      kind: 'tool_result',
      uuid,
      ts: parseTimeTs,
      toolUseId: typeof raw.tool_call_id === 'string' ? raw.tool_call_id : '',
      content: extractTextContent(raw.content) ?? '',
    });
  }
  // 'system' (the system prompt) is deliberately skipped: TranscriptEntry
  // has no system-prompt kind, and the viewer renders conversation.
  return 0;
}

function grokAgentHostUserClockMs(text: string): number {
  const match = text.match(/<timestamp>\s*([\s\S]*?)\s*<\/timestamp>/);
  if (!match) return 0;
  return parseCursorClock(match[1]);
}

function grokAgentHostAssistantBlocks(content: unknown, uuid: string): TranscriptBlock[] {
  if (!Array.isArray(content)) {
    const text = typeof content === 'string' ? content.trim() : '';
    return text.length > 0 ? [{ type: 'text', text }] : [];
  }
  const blocks: TranscriptBlock[] = [];
  let toolIndex = 0;
  for (const block of content) {
    if (!isRecord(block)) continue;
    if (block.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0) {
      blocks.push({ type: 'text', text: block.text });
      continue;
    }
    if (block.type === 'tool_use' && typeof block.name === 'string' && block.name.length > 0) {
      const recordedId = typeof block.id === 'string' && block.id.length > 0 ? block.id : `${uuid}:tool:${toolIndex}`;
      toolIndex += 1;
      blocks.push({
        type: 'tool_use',
        id: recordedId,
        name: block.name,
        input: block.input ?? {},
      });
    }
  }
  return blocks;
}

/**
 * Cumulative lifetime tokens from the LAST `turn_completed.usage` in
 * `updates.jsonl` (session-cumulative by measurement). Null when no turn
 * has completed yet or the file is missing/unreadable.
 */
export async function grokTranscriptUsage(
  agentSessionId: string,
  cwd: string,
  place: CliPlace | null = null,
): Promise<TranscriptUsage | null> {
  let latest: TranscriptUsage | null = null;
  const readWholeFile = await forEachUpdateRecord(agentSessionId, cwd, place, (update) => {
    if (update.sessionUpdate !== 'turn_completed') return;
    const usage = update.usage;
    if (!isRecord(usage)) return;
    const inputTokens = usage.inputTokens;
    const outputTokens = usage.outputTokens;
    if (typeof inputTokens !== 'number' || typeof outputTokens !== 'number') return;
    latest = { inputTokens, outputTokens };
  });
  // A truncated read can stop before the LAST turn_completed, which is the one
  // that carries the session's cumulative totals - so a partial read does not
  // under-report slightly, it reports an earlier turn's numbers as the latest.
  // Grok 2.x has no updates.jsonl; its totals sit in usage.json, which is
  // rewritten in place and is only read when the 1.x ledger is missing or
  // empty.
  if (readWholeFile && latest) return latest;
  return grokAgentHostUsage(agentSessionId, place);
}

/** Token totals from Grok 2.x `usage.json`, which 1.x hosts do not write. */
function grokAgentHostUsage(agentSessionId: string, place: CliPlace | null): TranscriptUsage | null {
  let raw: string;
  try {
    raw = fs.readFileSync(grokAgentHostUsageJsonPath(agentSessionId, place), 'utf8');
  } catch { // report-ok: Grok 1.x has no usage.json; a missing file is no token totals
    return null;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch { // report-ok: a torn rewrite of usage.json is no token totals, not a defect
    return null;
  }
  if (!isRecord(parsed)) return null;
  const inputTokens = parsed.totalInputTokens ?? parsed.inputTokens;
  const outputTokens = parsed.totalOutputTokens ?? parsed.outputTokens;
  if (typeof inputTokens !== 'number' || typeof outputTokens !== 'number') return null;
  return { inputTokens, outputTokens };
}

/**
 * Distinct tool-call count + per-tool breakdown from `updates.jsonl`
 * `tool_call` events (each carries a unique `toolCallId` and the tool name
 * in `title` / `_meta['x.ai/tool'].name`). callCount-only breakdown, per
 * the TranscriptToolCounts contract.
 */
export async function grokTranscriptToolCounts(
  agentSessionId: string,
  cwd: string,
  place: CliPlace | null = null,
): Promise<TranscriptToolCounts | null> {
  const seenIds = new Set<string>();
  const countsByTool = new Map<string, number>();
  const readWholeFile = await forEachUpdateRecord(agentSessionId, cwd, place, (update) => {
    if (update.sessionUpdate !== 'tool_call') return;
    const toolCallId = typeof update.toolCallId === 'string' ? update.toolCallId : null;
    if (toolCallId) {
      if (seenIds.has(toolCallId)) return;
      seenIds.add(toolCallId);
    }
    const toolName = grokToolCallName(update);
    countsByTool.set(toolName, (countsByTool.get(toolName) ?? 0) + 1);
  });

  if (!readWholeFile) return null; // partial read undercounts; keep the live count
  if (seenIds.size === 0 && countsByTool.size === 0) return null;

  const toolBreakdown: PerToolStat[] = Array.from(countsByTool.entries())
    .map(([toolName, callCount]) => ({ toolName, callCount, totalDurationMs: 0, interruptedCount: 0 }))
    .sort((a, b) => b.callCount - a.callCount);
  const toolCallCount = toolBreakdown.reduce((sum, stat) => sum + stat.callCount, 0);
  return { toolCallCount, toolBreakdown };
}

// ---------- Internal helpers ----------

/**
 * Stream `updates.jsonl`, handing each `params.update` record to `onUpdate`.
 *
 * STREAMED and NOT windowed, deliberately. Both callers compute session-
 * CUMULATIVE aggregates (the last `turn_completed.usage`, distinct tool-call
 * ids), so a bounded tail read would under-report them - the same reason
 * Claude's usage and tool-count readers stream the whole file rather than
 * taking the parse cap. Streaming keeps the peak at one line instead of the
 * whole file plus an array of every record in it.
 *
 * A missing file simply yields no records. Both callers already return null
 * when they find nothing, so the previous explicit missing-file null is
 * behaviourally identical.
 *
 * Returns whether the file was read to the end, which a cumulative aggregate
 * must check: a partial read produces a plausible number rather than an
 * obviously absent one.
 */
async function forEachUpdateRecord(
  agentSessionId: string,
  cwd: string,
  place: CliPlace | null,
  onUpdate: (update: Record<string, unknown>) => void,
): Promise<boolean> {
  const filePath = grokUpdatesJsonlPath(cwd, agentSessionId, place);
  return streamJsonlRecords(filePath, (raw) => {
    if (!isRecord(raw.params) || !isRecord(raw.params.update)) return;
    onUpdate(raw.params.update);
  });
}

function grokToolCallName(update: Record<string, unknown>): string {
  const meta = update._meta;
  if (isRecord(meta)) {
    const toolMeta = meta['x.ai/tool'];
    if (isRecord(toolMeta) && typeof toolMeta.name === 'string' && toolMeta.name.length > 0) {
      return toolMeta.name;
    }
  }
  return typeof update.title === 'string' && update.title.length > 0 ? update.title : 'tool';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Content is a plain string, a single `{type:'text',text}` block, or an
 * array of blocks (whose items may themselves be plain strings). Exported
 * so `command-injection-verifier.ts` parses the same `chat_history.jsonl`
 * content shapes identically - a private copy there once diverged by
 * silently dropping plain-string array items.
 */
export function extractTextContent(content: unknown): string | null {
  if (typeof content === 'string') return content.length > 0 ? content : null;
  if (isRecord(content)) {
    return typeof content.text === 'string' && content.text.length > 0 ? content.text : null;
  }
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (typeof block === 'string') parts.push(block);
      else if (isRecord(block) && typeof block.text === 'string') parts.push(block.text);
    }
    const joined = parts.join('\n');
    return joined.length > 0 ? joined : null;
  }
  return null;
}

/** Strip the `<user_query>` wrapper grok stores around the typed prompt. */
export function unwrapUserQuery(text: string): string {
  const match = text.match(/^\s*<user_query>\r?\n?([\s\S]*?)\r?\n?<\/user_query>\s*$/);
  return match ? match[1] : text;
}

/** Reasoning `summary` is a string or an array of strings / text blocks. */
function extractReasoningSummary(summary: unknown): string | null {
  if (typeof summary === 'string') return summary.length > 0 ? summary : null;
  if (Array.isArray(summary)) {
    const parts: string[] = [];
    for (const block of summary) {
      if (typeof block === 'string') parts.push(block);
      else if (isRecord(block) && typeof block.text === 'string') parts.push(block.text);
    }
    const joined = parts.join('\n');
    return joined.length > 0 ? joined : null;
  }
  return null;
}

/** `tool_calls[].arguments` is a JSON-encoded string; fall back to the raw string. */
function parseToolArguments(argumentsValue: unknown): unknown {
  if (typeof argumentsValue !== 'string') return argumentsValue ?? {};
  try {
    return JSON.parse(argumentsValue);
  } catch {
    return argumentsValue;
  }
}
