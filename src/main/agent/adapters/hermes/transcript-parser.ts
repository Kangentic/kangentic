import type DatabaseType from 'better-sqlite3';
import type { TranscriptBlock, TranscriptEntry, TranscriptToolCounts, TranscriptUsage } from '../../../../shared/types';
import type { ParsedTranscript, TranscriptPageReadRequest, TranscriptPageReadResult } from '../../agent-adapter';
import { isPlainRecord } from '../../shared/plain-record';
import { MAX_PARSE_SOURCE_BYTES, parseWindowBytes, prependTruncationMarker } from '../../shared/transcript-truncation';
import { readHermesLineage, withHermesDatabase } from './state-store';

interface MessageRow {
  id: number;
  role: string;
  timestamp: number;
  content: string | null;
  tool_calls: string | null;
  tool_call_id: string | null;
}

const VISIBLE_MESSAGES = "active = 1 AND COALESCE(compacted, 0) = 0 AND role IN ('user', 'assistant', 'tool')";
const CONTENT_JSON_PREFIX = '\0json:';

function decodeJson(text: string, fallback: unknown): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // report-ok: native history can contain legacy literal content or malformed tool arguments.
    return fallback;
  }
}

function messageText(content: string | null): string {
  if (typeof content !== 'string') return '';
  if (!content.startsWith(CONTENT_JSON_PREFIX)) return content;
  const decoded = decodeJson(content.slice(CONTENT_JSON_PREFIX.length), content);
  if (typeof decoded === 'string') return decoded;
  if (!Array.isArray(decoded)) return '';
  return decoded
    .filter(isPlainRecord)
    .flatMap((part) => part.type === 'text' && typeof part.text === 'string' ? [part.text] : [])
    .join('\n');
}

function toolCalls(text: string | null): Extract<TranscriptBlock, { type: 'tool_use' }>[] {
  const decoded = text ? decodeJson(text, null) : null;
  if (!Array.isArray(decoded)) return [];
  return decoded.filter(isPlainRecord).flatMap((call) => {
    const fn = call.function;
    if (!isPlainRecord(fn) || typeof fn.name !== 'string' || !fn.name || typeof call.id !== 'string' || !call.id) return [];
    const input = typeof fn.arguments === 'string' ? decodeJson(fn.arguments, fn.arguments) : fn.arguments;
    return [{ type: 'tool_use', id: call.id, name: fn.name, input }];
  });
}

interface MessageExtent {
  id: number;
  position: number;
  size: number;
}

function messageExtents(database: DatabaseType.Database, tipId: string): MessageExtent[] {
  let position = 0;
  return database.prepare<[string], { id: number; size: number }>(`
    SELECT id, 1 + COALESCE(octet_length(content), 0) + COALESCE(octet_length(tool_calls), 0) AS size
    FROM messages WHERE session_id = ? AND ${VISIBLE_MESSAGES} ORDER BY id
  `).all(tipId).map(({ id, size }) => {
    const extent = { id, position, size };
    position += size;
    return extent;
  });
}

function cursorOf(extent?: MessageExtent): string {
  return extent ? `h:${extent.id}:${extent.position}` : 'h:end';
}

function readEntries(
  database: DatabaseType.Database,
  tipId: string,
  conversationId: string,
  model: string | null,
  extents: MessageExtent[],
): TranscriptEntry[] {
  if (!extents.length) return [];
  const positions = new Map(extents.map(({ id, position }) => [id, position]));
  const entries: TranscriptEntry[] = [];
  const rows = database.prepare<[string, number, number], MessageRow>(`
    SELECT id, role, timestamp, content, tool_calls, tool_call_id FROM messages
    WHERE session_id = ? AND id BETWEEN ? AND ? AND ${VISIBLE_MESSAGES} ORDER BY id
  `).iterate(tipId, extents[0].id, extents[extents.length - 1].id);
  for (const row of rows) {
    const position = positions.get(row.id);
    if (position === undefined || !Number.isFinite(row.timestamp)) continue;
    const base = { uuid: `hermes:${row.id}`, ts: Math.round(row.timestamp * 1000), origin: { conversationId, position } };
    const text = messageText(row.content);
    if (row.role === 'user' && text.trim()) entries.push({ ...base, kind: 'user', text });
    if (row.role === 'tool' && typeof row.tool_call_id === 'string') {
      entries.push({ ...base, kind: 'tool_result', toolUseId: row.tool_call_id, content: text });
    }
    if (row.role === 'assistant') {
      const blocks: TranscriptBlock[] = text.trim() ? [{ type: 'text', text }] : [];
      blocks.push(...toolCalls(row.tool_calls));
      if (blocks.length) entries.push({ ...base, kind: 'assistant', ...(model ? { model } : {}), blocks });
    }
  }
  return entries;
}

const EMPTY_TRANSCRIPT: ParsedTranscript = { entries: [], sourcePath: null, totalPosition: 0 };

export function readHermesTranscript(dbPath: string, sessionId: string): ParsedTranscript {
  return withHermesDatabase(dbPath, EMPTY_TRANSCRIPT, (database) => {
    const tip = readHermesLineage(database, sessionId).at(-1);
    if (!tip) return EMPTY_TRANSCRIPT;
    const extents = messageExtents(database, tip.id);
    const last = extents.at(-1);
    if (!last || last.size > MAX_PARSE_SOURCE_BYTES) return EMPTY_TRANSCRIPT;
    const totalPosition = last.position + last.size;
    const budget = parseWindowBytes();
    let start = extents.length - 1;
    while (start > 0 && totalPosition - extents[start - 1].position <= budget) start -= 1;
    const entries = readEntries(database, tip.id, sessionId, tip.model, extents.slice(start));
    prependTruncationMarker(entries, extents[start].position, totalPosition, {
      conversationId: sessionId,
      cursor: cursorOf(extents[start]),
    });
    // A shared database's main file may stay unchanged across commits to its WAL.
    return { entries, sourcePath: null, totalPosition };
  });
}

export function readHermesTranscriptPage(dbPath: string, sessionId: string, request: TranscriptPageReadRequest): TranscriptPageReadResult {
  return withHermesDatabase<TranscriptPageReadResult>(dbPath, { status: 'unavailable', reason: 'read_failed' }, (database) => {
    const tip = readHermesLineage(database, sessionId).at(-1);
    if (!tip) return { status: 'unavailable', reason: 'not_found' };
    const extents = messageExtents(database, tip.id);
    const last = extents.at(-1);
    if (!last) return { status: 'unavailable', reason: 'not_found' };
    const sourceToken = `hermes:${tip.id}:${extents[0].id}`;
    if (request.sourceToken && request.sourceToken !== sourceToken) return { status: 'reset' };

    const totalPosition = last.position + last.size;
    const positionOf = (index: number): number => extents[index]?.position ?? totalPosition;
    const until = request.untilPosition ?? totalPosition;
    const afterLimit = extents.findIndex((extent) => extent.position >= until);
    const limit = afterLimit < 0 ? extents.length : afterLimit;
    const budget = Math.max(1, Math.min(MAX_PARSE_SOURCE_BYTES, request.maxBytes));
    const cursorIndex = request.cursor === 'h:end' ? extents.length
      : extents.findIndex((extent) => cursorOf(extent) === request.cursor);
    if (request.direction !== 'around' && cursorIndex < 0) return { status: 'reset' };

    const around = extents.findIndex((extent) => extent.position + extent.size > (request.position ?? 0));
    let from = request.direction === 'around'
      ? Math.min(around < 0 ? limit : around, Math.max(0, limit - 1))
      : Math.min(cursorIndex, limit);
    let to = request.direction === 'around' ? Math.min(from + 1, limit) : from;
    if (request.direction !== 'after') {
      while (from > 0 && (from === to || positionOf(to) - positionOf(from - 1) <= budget)) from -= 1;
    }
    if (request.direction !== 'before') {
      while (to < limit && (from === to || positionOf(to + 1) - positionOf(from) <= budget)) to += 1;
    }
    if (positionOf(to) - positionOf(from) > MAX_PARSE_SOURCE_BYTES) return { status: 'unavailable', reason: 'record_too_large' };
    return {
      status: 'ok',
      page: {
        sourceToken,
        startCursor: cursorOf(extents[from]),
        endCursor: cursorOf(extents[to]),
        startPosition: positionOf(from),
        endPosition: positionOf(to),
        totalPosition,
        reachedStart: from === 0,
        reachedEnd: to >= limit,
        entries: readEntries(database, tip.id, sessionId, tip.model, extents.slice(from, to)),
      },
    };
  }, { missingFallback: { status: 'unavailable', reason: 'file_missing' } });
}

export function readHermesUsage(dbPath: string, sessionId: string): TranscriptUsage | null {
  return withHermesDatabase(dbPath, null, (database) => {
    const lineage = readHermesLineage(database, sessionId);
    if (!lineage.some((row) => typeof row.input_tokens === 'number' || typeof row.output_tokens === 'number')) return null;
    return lineage.reduce<TranscriptUsage>((usage, row) => ({
      inputTokens: usage.inputTokens + (typeof row.input_tokens === 'number' ? row.input_tokens : 0),
      outputTokens: usage.outputTokens + (typeof row.output_tokens === 'number' ? row.output_tokens : 0),
    }), { inputTokens: 0, outputTokens: 0 });
  });
}

export function readHermesToolCounts(
  dbPath: string,
  sessionId: string,
  sinceMs: number | null = null,
  untilMs: number | null = null,
): TranscriptToolCounts | null {
  return withHermesDatabase(dbPath, null, (database) => {
    const lineage = readHermesLineage(database, sessionId);
    const calls = database.prepare<[string, number | null, number | null], Pick<MessageRow, 'tool_calls'>>(`
      SELECT tool_calls FROM messages WHERE session_id = ? AND role = 'assistant' AND active = 1
      AND COALESCE(compacted, 0) = 0 AND tool_calls IS NOT NULL AND octet_length(tool_calls) <= ${MAX_PARSE_SOURCE_BYTES}
      AND timestamp >= COALESCE(?, timestamp) AND timestamp < COALESCE(?, 1e30)
    `);
    const counted = new Set<string>();
    const totals = new Map<string, number>();
    for (const row of lineage) {
      for (const message of calls.iterate(row.id, sinceMs === null ? null : sinceMs / 1000, untilMs === null ? null : untilMs / 1000)) {
        for (const call of toolCalls(message.tool_calls)) {
          if (counted.has(call.id)) continue;
          counted.add(call.id);
          totals.set(call.name, (totals.get(call.name) ?? 0) + 1);
        }
      }
    }
    return counted.size === 0 ? null : {
      toolCallCount: counted.size,
      toolBreakdown: [...totals].map(([toolName, callCount]) => ({ toolName, callCount, totalDurationMs: 0, interruptedCount: 0 })),
    };
  });
}
