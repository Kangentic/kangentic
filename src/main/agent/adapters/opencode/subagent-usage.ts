import type DatabaseType from 'better-sqlite3';
import type { ParsedSubagentUsage, SubagentSpawnLink, SubagentTranscriptSignature, SubagentUsageTurn } from '../../agent-adapter';
import { isMissingTableError, isRecord, openCodeTurnUsage, parseJsonRecord, storeOf, withDatabase, type MessageStore } from './transcript-parser';

/**
 * A session's subagents, read from `opencode.db`, for both majors.
 *
 * OpenCode 1's `task` tool runs a subagent in a CHILD session: it creates the
 * session with `parentID` set to the calling session, and its part's
 * `state.metadata.sessionId` names the child (`packages/opencode/src/tool/task.ts`
 * at v1.18.31). The child's row in the `session` table carries that parent in
 * `parent_id` (`packages/core/src/session/sql.ts`), and its messages and parts
 * are in `message` and `part` like any session's. These tables and fields were
 * checked against a real 1.18.31 `opencode.db`.
 *
 * OpenCode 2's tool is `subagent`. Its call names the child in
 * `state.metadata.sessionID` and the agent in `state.input.agent`, the child's
 * `session_v2` row carries the parent in `parent_id`, and the child's answers
 * are `session_message` rows of type `assistant` with `tokens` and
 * `model.id`. From 2.4.0 the call is a `session_part` row of type `tool`;
 * before it, an item of its message's inline `content`. The parent hears the
 * child's result later as a `synthetic` message, which this reader does not
 * need. Checked against a real 2.4.5 `opencode.db`
 * (`tests/fixtures/opencode-2.4.5-session-rows.json`).
 *
 * A subagent may spawn its own, so the children are walked to every depth, in
 * both session tables, and each child's messages are read from the store
 * `storeOf` picks for it.
 */

/** The deepest a subagent chain is followed. */
const MAX_DEPTH = 8;

/** The tools that spawn a subagent: OpenCode 1's `task`, and OpenCode 2's `subagent`. */
export const OPENCODE_V1_SUBAGENT_TOOL = 'task';
export const OPENCODE_V2_SUBAGENT_TOOL = 'subagent';
const SUBAGENT_TOOLS = [OPENCODE_V1_SUBAGENT_TOOL, OPENCODE_V2_SUBAGENT_TOOL] as const;

interface ChildSession {
  id: string;
  depth: number;
}

/**
 * A statement that lists a session's children from one session table, or
 * null when the database lacks that table or its `parent_id`.
 */
function childStatement(database: DatabaseType.Database, table: 'session' | 'session_v2'): DatabaseType.Statement<[string], { id: string }> | null {
  try {
    return database.prepare<[string], { id: string }>(`SELECT id FROM ${table} WHERE parent_id = ? ORDER BY time_created ASC, id ASC`);
  } catch (error) {
    // An OpenCode 1 database has no `session_v2`, and a fresh OpenCode 2 one may have no `session`.
    if (error instanceof Error && /no such (table|column)/i.test(error.message)) return null;
    throw error;
  }
}

/** Every session under `sessionId`, nearest first, from both session tables. */
function childSessions(database: DatabaseType.Database, sessionId: string): ChildSession[] {
  const statements = [childStatement(database, 'session_v2'), childStatement(database, 'session')]
    .filter((statement): statement is DatabaseType.Statement<[string], { id: string }> => statement !== null);
  if (statements.length === 0) return [];
  const children: ChildSession[] = [];
  let frontier: ChildSession[] = [{ id: sessionId, depth: 0 }];
  const seen = new Set([sessionId]);
  while (frontier.length > 0) {
    const next: ChildSession[] = [];
    for (const parent of frontier) {
      if (parent.depth >= MAX_DEPTH) continue;
      // The migration copies OpenCode 1 sessions into `session_v2`, so a child can be in both.
      for (const statement of statements) {
        for (const row of statement.all(parent.id)) {
          if (seen.has(row.id)) continue;
          seen.add(row.id);
          next.push({ id: row.id, depth: parent.depth + 1 });
        }
      }
    }
    children.push(...next);
    frontier = next;
  }
  return children;
}

function placeholders(count: number): string {
  return new Array(count).fill('?').join(', ');
}

/** The summed stored size and newest update of these sessions' rows in `table`, or zeros when the table is missing. */
function tableExtent(database: DatabaseType.Database, table: 'message' | 'part' | 'session_message' | 'session_part', ids: string[]): { size: number; newest: number } {
  try {
    const row = database
      .prepare<string[], { size: number | null; newest: number | null }>(
        `SELECT SUM(octet_length(data)) AS size, MAX(time_updated) AS newest FROM ${table} WHERE session_id IN (${placeholders(ids.length)})`,
      )
      .get(...ids);
    return { size: row?.size ?? 0, newest: row?.newest ?? 0 };
  } catch (error) {
    if (isMissingTableError(error)) return { size: 0, newest: 0 };
    throw error;
  }
}

/**
 * Staleness signature for a session's subagents: how many there are, the bytes
 * of their stored messages and parts, and the newest update. Null when the
 * session has none, or the database cannot be read. Synchronous, and the hang
 * check calls it on the main thread, so the size is `octet_length`, which
 * SQLite reads from each row's header without loading the value (a
 * character `length` would read every tool output).
 */
export function statOpenCodeSubagentsAtPath(dbPath: string, sessionId: string): SubagentTranscriptSignature | null {
  return withDatabase<SubagentTranscriptSignature | null>(dbPath, null, (database) => {
    const children = childSessions(database, sessionId);
    if (children.length === 0) return null;
    const ids = children.map((child) => child.id);
    const extents = (['message', 'part', 'session_message', 'session_part'] as const).map((table) => tableExtent(database, table, ids));
    return {
      fileCount: children.length,
      totalSize: extents.reduce((sum, extent) => sum + extent.size, 0),
      maxMtimeMs: Math.max(...extents.map((extent) => extent.newest)),
    };
  });
}

/** One spawning call: its id, the message that made it, the child session it ran, and its subagent type. */
interface SpawnCall {
  callId: string;
  messageId: string;
  childId: string | null;
  agentType: string | null;
}

interface SpawnCallRow {
  message_id: string;
  callId: unknown;
  childId: unknown;
  agentType: unknown;
}

/** Runs a spawning-call query, answering none when the database lacks its table. */
function spawnCallRows(database: DatabaseType.Database, sql: string, values: string[]): SpawnCallRow[] {
  try {
    return database.prepare<string[], SpawnCallRow>(sql).all(...values);
  } catch (error) {
    if (isMissingTableError(error)) return [];
    throw error;
  }
}

/** The spawning calls in these sessions, from OpenCode 1's `part`, OpenCode 2's `session_part`, and OpenCode 2's inline content. */
function spawnCalls(database: DatabaseType.Database, sessionIds: string[]): SpawnCall[] {
  if (sessionIds.length === 0) return [];
  const inSessions = placeholders(sessionIds.length);
  const inTools = placeholders(SUBAGENT_TOOLS.length);
  // Filtered and picked in SQLite, so no other block (a tool's output) is copied out and parsed.
  // `json_each` is handed only valid JSON with a `content` array: SQLite may run it before
  // the WHERE clause, and one malformed row would otherwise fail the whole read.
  const rows = [
    ...spawnCallRows(
      database,
      `SELECT message_id, json_extract(data, '$.callID') AS callId,
              json_extract(data, '$.state.metadata.sessionId') AS childId,
              json_extract(data, '$.state.input.subagent_type') AS agentType
       FROM part WHERE session_id IN (${inSessions})
         AND json_extract(data, '$.type') = 'tool' AND json_extract(data, '$.tool') = ?`,
      [...sessionIds, OPENCODE_V1_SUBAGENT_TOOL],
    ),
    ...spawnCallRows(
      database,
      `SELECT message_id, json_extract(data, '$.id') AS callId,
              coalesce(json_extract(data, '$.state.metadata.sessionID'), json_extract(data, '$.state.metadata.sessionId')) AS childId,
              coalesce(json_extract(data, '$.state.input.agent'), json_extract(data, '$.state.input.subagent_type')) AS agentType
       FROM session_part WHERE session_id IN (${inSessions})
         AND type = 'tool' AND json_extract(data, '$.name') IN (${inTools})`,
      [...sessionIds, ...SUBAGENT_TOOLS],
    ),
    ...spawnCallRows(
      database,
      `SELECT message.id AS message_id, json_extract(item.value, '$.id') AS callId,
              coalesce(json_extract(item.value, '$.state.metadata.sessionID'), json_extract(item.value, '$.state.metadata.sessionId')) AS childId,
              coalesce(json_extract(item.value, '$.state.input.agent'), json_extract(item.value, '$.state.input.subagent_type')) AS agentType
       FROM session_message AS message,
            json_each(CASE WHEN json_valid(message.data) AND json_type(message.data, '$.content') = 'array' THEN message.data ELSE '{"content":[]}' END, '$.content') AS item
       WHERE message.session_id IN (${inSessions}) AND message.type = 'assistant'
         AND json_extract(item.value, '$.type') = 'tool' AND json_extract(item.value, '$.name') IN (${inTools})`,
      [...sessionIds, ...SUBAGENT_TOOLS],
    ),
  ];
  const calls: SpawnCall[] = [];
  for (const row of rows) {
    if (typeof row.callId !== 'string') continue;
    calls.push({
      callId: row.callId,
      messageId: row.message_id,
      childId: typeof row.childId === 'string' ? row.childId : null,
      agentType: typeof row.agentType === 'string' ? row.agentType : null,
    });
  }
  return calls;
}

/** One stored message of a child session, from whichever store holds it. */
interface ChildMessageRow {
  id: string;
  time_created: number;
  data: string;
  /** OpenCode 2's row type (`assistant`, `user`, ...); null for OpenCode 1, whose role is in `data`. */
  type: string | null;
}

/** A child session's messages in order from `store`, or none when the database lacks its table (a child with no messages yet). */
function childMessages(database: DatabaseType.Database, store: MessageStore, childId: string): ChildMessageRow[] {
  try {
    return store === 'v2'
      ? database
        .prepare<[string], ChildMessageRow>('SELECT id, time_created, data, type FROM session_message WHERE session_id = ? ORDER BY seq ASC, id ASC')
        .all(childId)
      : database
        .prepare<[string], ChildMessageRow>('SELECT id, time_created, data, NULL AS type FROM message WHERE session_id = ? ORDER BY time_created ASC, id ASC')
        .all(childId);
  } catch (error) {
    if (isMissingTableError(error)) return [];
    throw error;
  }
}

/**
 * Each subagent answer's tokens, one turn per assistant message (OpenCode
 * stores a message once and updates it in place, so there is nothing to fold),
 * keyed by the message id, which no main-thread turn shares. A turn names its
 * child session as the subagent, the call that spawned it, and the subagent's
 * type from that call. The calls the subagents make are the spawn links. An
 * answer with no tokens is left out.
 */
export function readOpenCodeSubagentUsageAtPath(dbPath: string, sessionId: string): ParsedSubagentUsage {
  const unread: ParsedSubagentUsage = { directoryPresent: false, complete: false, sourcePath: dbPath, turns: [], spawnLinks: [] };
  return withDatabase<ParsedSubagentUsage>(dbPath, unread, (database) => {
    const children = childSessions(database, sessionId);
    if (children.length === 0) return { directoryPresent: false, complete: true, sourcePath: dbPath, turns: [], spawnLinks: [] };
    const childIds = children.map((child) => child.id);

    // The calls that spawned these children are in their parents: the main
    // session and every child that spawned one of its own.
    const calls = spawnCalls(database, [sessionId, ...childIds]);
    const spawnByChild = new Map<string, { callId: string; agentType: string | null }>();
    for (const call of calls) {
      if (call.childId) spawnByChild.set(call.childId, { callId: call.callId, agentType: call.agentType });
    }
    const subagentMessageIds = new Set<string>();
    const turns: SubagentUsageTurn[] = [];
    for (const child of children) {
      const spawn = spawnByChild.get(child.id) ?? null;
      const store = storeOf(database, child.id);
      for (const row of childMessages(database, store, child.id)) {
        subagentMessageIds.add(row.id);
        const data = parseJsonRecord(row.data);
        const isAnswer = store === 'v2' ? row.type === 'assistant' : data?.role === 'assistant';
        if (!data || !isAnswer) continue;
        const usage = openCodeTurnUsage(data.tokens);
        if (!usage || usage.inputTokens + usage.outputTokens + usage.cacheCreationInputTokens + usage.cacheReadInputTokens === 0) continue;
        const created = isRecord(data.time) && typeof data.time.created === 'number' ? data.time.created : row.time_created;
        const ownAgent = store === 'v2' ? data.agent : data.mode;
        // OpenCode 2 names the model as `{ id, providerID }`, OpenCode 1 as a bare `modelID`.
        const v2Model = isRecord(data.model) ? data.model.id : null;
        const model = store === 'v2' ? v2Model : data.modelID;
        turns.push({
          turnUuid: row.id,
          subagentId: child.id,
          agentType: spawn?.agentType ?? (typeof ownAgent === 'string' ? ownAgent : null),
          spawnDepth: child.depth,
          parentToolUseId: spawn?.callId ?? null,
          ts: typeof created === 'number' ? created : null,
          model: typeof model === 'string' ? model : null,
          usage,
        });
      }
    }

    // A link is a spawning call a SUBAGENT made, whatever its turn's usage.
    const spawnLinks: SubagentSpawnLink[] = [];
    for (const call of calls) {
      if (subagentMessageIds.has(call.messageId)) spawnLinks.push({ toolUseId: call.callId, turnUuid: call.messageId });
    }
    return { directoryPresent: true, complete: true, sourcePath: dbPath, turns, spawnLinks };
  });
}
