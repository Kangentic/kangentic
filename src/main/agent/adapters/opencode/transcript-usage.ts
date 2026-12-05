import type DatabaseType from 'better-sqlite3';
import type { PerToolStat, TranscriptToolCounts, TranscriptUsage } from '../../../../shared/types';
import { isMissingTableError, isRecord, openCodeTurnUsage, parseJsonRecord, storeOf, withDatabase } from './transcript-parser';

/**
 * Lifetime token usage and tool calls for one OpenCode session, read from the
 * local `opencode.db` (the store `storeOf` picks: OpenCode 1's `message` and
 * `part` tables, or OpenCode 2's `session_message`).
 *
 * Shapes, from `@opencode-ai/sdk` at v1.18.31 (`AssistantMessage`,
 * `ToolPart`) and the OpenCode 2 records `v2-messages.ts` reads:
 *  - an assistant message's `data` carries `tokens: { input, output,
 *    reasoning, cache: { read, write } }` and `cost`;
 *  - an OpenCode 1 tool part's `data` is `{ type: 'tool', callID, tool, state }`;
 *  - an OpenCode 2 assistant record's `content` holds `{ type: 'tool', id, name }`,
 *    and from 2.4.0 each block is a `session_part` row of `type` 'tool' instead,
 *    with `call_id` set to the block's `id`.
 *
 * The OpenCode 1 tables and fields were checked against a real 1.18.31
 * `opencode.db`, and the `session_part` rows against a real 2.4.5 one
 * (`tests/fixtures/opencode-2.4.5-session-rows.json`).
 */

/** Characters per estimated token, the rate Claude's tool-result estimate uses (`claude/tool-result-tokens.ts`). */
export const CHARS_PER_TOKEN = 4;

/**
 * One assistant message's tokens, the way Claude's transcript usage counts
 * them: input is what was sent (fresh input plus the cache read and written),
 * output is what came back (OpenCode keeps reasoning apart from output; both
 * are generated tokens).
 */
export function assistantUsage(tokens: unknown): TranscriptUsage | null {
  const usage = openCodeTurnUsage(tokens);
  if (!usage) return null;
  return {
    inputTokens: usage.inputTokens + usage.cacheReadInputTokens + usage.cacheCreationInputTokens,
    outputTokens: usage.outputTokens,
  };
}

/**
 * Sum every assistant message's tokens. Null when the session has none with
 * usage: OpenCode stores an answer with every count 0 when its step starts, so
 * a session whose only answer is still running keeps the caller's live numbers.
 */
export function readOpenCodeTranscriptUsageAtPath(dbPath: string, sessionId: string): TranscriptUsage | null {
  return withDatabase<TranscriptUsage | null>(dbPath, null, (database) => {
    // Only `tokens` leaves SQLite, so an OpenCode 2 record's content is never copied out.
    const rows = storeOf(database, sessionId) === 'v2'
      ? database
        .prepare<[string], { tokens: string | null }>(`SELECT json_extract(data, '$.tokens') AS tokens FROM session_message WHERE session_id = ? AND type = 'assistant'`)
        .all(sessionId)
      : database
        .prepare<[string], { tokens: string | null }>(`SELECT json_extract(data, '$.tokens') AS tokens FROM message WHERE session_id = ? AND json_extract(data, '$.role') = 'assistant'`)
        .all(sessionId);
    let messagesWithUsage = 0;
    const total: TranscriptUsage = { inputTokens: 0, outputTokens: 0 };
    for (const row of rows) {
      const usage = row.tokens ? assistantUsage(parseJsonRecord(row.tokens)) : null;
      if (!usage || usage.inputTokens + usage.outputTokens === 0) continue;
      messagesWithUsage += 1;
      total.inputTokens += usage.inputTokens;
      total.outputTokens += usage.outputTokens;
    }
    return messagesWithUsage > 0 ? total : null;
  });
}

/** A time window over `time_created`, both ends optional. */
interface TimeWindow {
  sinceMs?: number | null;
  untilMs?: number | null;
}

/** The SQL that keeps a query's rows to `timeWindow` by their `column` (`time_created`), and its bound values. */
function windowClause(timeWindow: TimeWindow, column: 'time_created' | 'part.time_created' = 'time_created'): { sql: string; values: number[] } {
  const parts: string[] = [];
  const values: number[] = [];
  if (typeof timeWindow.sinceMs === 'number') {
    parts.push(`${column} >= ?`);
    values.push(timeWindow.sinceMs);
  }
  if (typeof timeWindow.untilMs === 'number') {
    parts.push(`${column} < ?`);
    values.push(timeWindow.untilMs);
  }
  return { sql: parts.length > 0 ? ` AND ${parts.join(' AND ')}` : '', values };
}

/** OpenCode 1 tool parts in the window: only the call id and tool name leave SQLite. */
function v1ToolCalls(database: DatabaseType.Database, sessionId: string, timeWindow: TimeWindow): Array<{ id: string; name: string }> {
  const clause = windowClause(timeWindow);
  const rows = database
    .prepare<Array<string | number>, { callId: unknown; tool: unknown }>(
      `SELECT json_extract(data, '$.callID') AS callId, json_extract(data, '$.tool') AS tool
       FROM part WHERE session_id = ? AND json_extract(data, '$.type') = 'tool'${clause.sql}`,
    )
    .all(sessionId, ...clause.values);
  const calls: Array<{ id: string; name: string }> = [];
  for (const row of rows) {
    if (typeof row.callId === 'string' && typeof row.tool === 'string') calls.push({ id: row.callId, name: row.tool });
  }
  return calls;
}

/** One OpenCode 2 tool call: its id, tool name, the characters it returned, and where it is stored. */
interface V2ToolCall {
  id: string;
  name: string;
  characters: number;
  seq: number;
  index: number;
}

/**
 * The characters a `session_part` tool block returned, sized in SQLite from
 * the same fields `toolResultText` reads: `state.output`, else the text of
 * `state.content`, else `state.error` or its `message`. SQLite's `length`
 * counts code points and JavaScript counts UTF-16 units, so text outside the
 * Basic Multilingual Plane (an emoji) sizes one character smaller here.
 */
const PART_RESULT_CHARACTERS = `CASE
  WHEN json_type(part.data, '$.state.output') = 'text' THEN length(json_extract(part.data, '$.state.output'))
  WHEN json_type(part.data, '$.state.content') = 'array' THEN (
    SELECT coalesce(SUM(length(json_extract(item.value, '$.text'))), 0) FROM json_each(part.data, '$.state.content') AS item
  )
  WHEN json_type(part.data, '$.state.error') = 'text' THEN length(json_extract(part.data, '$.state.error'))
  ELSE length(coalesce(json_extract(part.data, '$.state.error.message'), ''))
END`;

/**
 * OpenCode 2's tool calls in the window, in stored order (message `seq`, then
 * the block's place in it). From 2.4.0 a call is a `session_part` row, sized in
 * SQLite and windowed on the part's own `time_created`, as V1 windows `part`,
 * so a session's tool outputs never leave SQLite. A message written before 2.4
 * keeps its calls inline in `content`, which is walked here as it always was.
 *
 * A row whose `data` is not JSON is skipped, as `parseJsonRecord` skips it,
 * rather than failing the whole session's read. The result sizes are counted
 * only `withCharacters`: the tool counts need ids and names alone.
 */
function v2ToolCalls(database: DatabaseType.Database, sessionId: string, timeWindow: TimeWindow, withCharacters: boolean): V2ToolCall[] {
  const calls: V2ToolCall[] = [];
  const inlineClause = windowClause(timeWindow);
  const rows = database
    .prepare<Array<string | number>, { seq: number; data: string }>(`SELECT seq, data FROM session_message WHERE session_id = ? AND type = 'assistant'
       AND CASE WHEN json_valid(data) THEN json_array_length(data, '$.content') ELSE 0 END > 0${inlineClause.sql} ORDER BY seq ASC`)
    .all(sessionId, ...inlineClause.values);
  for (const row of rows) {
    const content = parseJsonRecord(row.data)?.content;
    if (!Array.isArray(content)) continue;
    content.forEach((item, index) => {
      if (isRecord(item) && item.type === 'tool' && typeof item.id === 'string' && typeof item.name === 'string') {
        const characters = withCharacters ? toolResultText(item.state).length : 0;
        calls.push({ id: item.id, name: item.name, characters, seq: row.seq, index });
      }
    });
  }
  const partClause = windowClause(timeWindow, 'part.time_created');
  try {
    const partRows = database
      .prepare<Array<string | number>, { callId: unknown; tool: unknown; characters: number | null; seq: number; ordinal: number }>(
        `SELECT coalesce(part.call_id, json_extract(part.data, '$.id')) AS callId, json_extract(part.data, '$.name') AS tool,
                ${withCharacters ? PART_RESULT_CHARACTERS : '0'} AS characters, message.seq AS seq, part.ordinal AS ordinal
         FROM session_part AS part JOIN session_message AS message ON message.id = part.message_id
         WHERE part.session_id = ? AND part.type = 'tool' AND json_valid(part.data)${partClause.sql}`,
      )
      .all(sessionId, ...partClause.values);
    for (const row of partRows) {
      if (typeof row.callId !== 'string' || typeof row.tool !== 'string') continue;
      calls.push({ id: row.callId, name: row.tool, characters: row.characters ?? 0, seq: row.seq, index: row.ordinal });
    }
  } catch (error) {
    // A database from before 2.4.0 has no `session_part`, and its calls are all inline.
    if (!isMissingTableError(error)) throw error;
  }
  return calls.sort((left, right) => left.seq - right.seq || left.index - right.index);
}

/** The text a tool call returned: OpenCode 2's `state.content` text or `state.error.message` (OpenCode 1's is sized in SQL). */
export function toolResultText(state: unknown): string {
  if (!isRecord(state)) return '';
  if (typeof state.output === 'string') return state.output;
  if (Array.isArray(state.content)) {
    return state.content.map((item) => (isRecord(item) && typeof item.text === 'string' ? item.text : '')).join('');
  }
  if (typeof state.error === 'string') return state.error;
  if (isRecord(state.error) && typeof state.error.message === 'string') return state.error.message;
  return '';
}

/**
 * Estimated result tokens per tool name, for the calls made at or after
 * `sinceMs` and before `untilMs`: each call's returned text at
 * `CHARS_PER_TOKEN` characters a token. A call stored more than once counts
 * once, at its last stored result. Null only when the database cannot be read;
 * a session with no call answers an empty object.
 */
export function readOpenCodeToolResultTokensAtPath(dbPath: string, sessionId: string, timeWindow: TimeWindow = {}): Record<string, number> | null {
  return withDatabase<Record<string, number> | null>(dbPath, null, (database) => {
    const resultByCall = new Map<string, { name: string; characters: number }>();
    if (storeOf(database, sessionId) === 'v2') {
      for (const call of v2ToolCalls(database, sessionId, timeWindow, true)) {
        resultByCall.set(call.id, { name: call.name, characters: call.characters });
      }
    } else {
      // Sized in SQLite (`json_extract`), so a session's tool outputs are never
      // copied out and parsed on each of the popover's refetches.
      const clause = windowClause(timeWindow);
      const rows = database
        .prepare<Array<string | number>, { callId: unknown; tool: unknown; characters: number | null }>(
          `SELECT json_extract(data, '$.callID') AS callId, json_extract(data, '$.tool') AS tool,
                  length(coalesce(json_extract(data, '$.state.output'), json_extract(data, '$.state.error'), '')) AS characters
           FROM part WHERE session_id = ? AND json_extract(data, '$.type') = 'tool'${clause.sql}
           ORDER BY time_created ASC, id ASC`,
        )
        .all(sessionId, ...clause.values);
      for (const row of rows) {
        if (typeof row.callId !== 'string' || typeof row.tool !== 'string') continue;
        resultByCall.set(row.callId, { name: row.tool, characters: row.characters ?? 0 });
      }
    }
    const tokensByName: Record<string, number> = {};
    for (const { name, characters } of resultByCall.values()) {
      tokensByName[name] = (tokensByName[name] ?? 0) + Math.ceil(characters / CHARS_PER_TOKEN);
    }
    return tokensByName;
  });
}

/**
 * Distinct tool calls by name, made at or after `sinceMs` and before
 * `untilMs` (by the stored part's or message's `time_created`). Null when the
 * session has none, so the caller keeps its live count.
 */
export function readOpenCodeToolCountsAtPath(dbPath: string, sessionId: string, timeWindow: TimeWindow = {}): TranscriptToolCounts | null {
  return withDatabase<TranscriptToolCounts | null>(dbPath, null, (database) => {
    const calls = storeOf(database, sessionId) === 'v2' ? v2ToolCalls(database, sessionId, timeWindow, false) : v1ToolCalls(database, sessionId, timeWindow);
    const seen = new Set<string>();
    const countsByName = new Map<string, number>();
    for (const call of calls) {
      if (seen.has(call.id)) continue;
      seen.add(call.id);
      countsByName.set(call.name, (countsByName.get(call.name) ?? 0) + 1);
    }
    if (seen.size === 0) return null;
    const toolBreakdown: PerToolStat[] = [...countsByName]
      .map(([toolName, callCount]) => ({ toolName, callCount, totalDurationMs: 0, interruptedCount: 0 }))
      .sort((first, second) => second.callCount - first.callCount || first.toolName.localeCompare(second.toolName));
    return { toolCallCount: seen.size, toolBreakdown };
  });
}
