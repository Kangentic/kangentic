import type Database from 'better-sqlite3';
import { TranscriptRepository } from '../../db/repositories/transcript-repository';
import { SessionRepository } from '../../db/repositories/session-repository';
import { TaskRepository } from '../../db/repositories/task-repository';
import { resolveTask } from './task-resolver';
import { agentRegistry } from '../agent-registry';
import {
  TRANSCRIPT_CHAR_BUDGET,
  TRANSCRIPT_CHAR_BUDGET_MAX,
  TRANSCRIPT_TAIL_MAX,
  TRANSCRIPT_DATA_NOTE,
  type TranscriptView,
} from '../../../shared/conversation/transcript-format';
import { retrievalClient } from '../../retrieval/retrieval-client';
import { collectRemoteTargets } from '../../retrieval/remote-targets';
import type { CommandContext, CommandResponse } from './types';
import type { SessionRecord } from '../../../shared/types';
import { resolveWorkflow, WorkflowRequestError } from '../../workflows/workflow-service';
import { workflowAgentSessionRecord } from '../../workflows/workflow-agent-record';
import { designAgentSessionRecords, findDesignAgentSessionRecord, type DesignAgentSessionRecord } from '../../artifacts/design-agent-record';
import { sliceKeepingPairs } from '../shared/slice-keeping-pairs';

type TranscriptFormat = 'structured' | 'raw';

/** A Design agent's session in the shape the transcript readers take (it has no `sessions` row). */
function sessionRecordOfDesignAgent(session: DesignAgentSessionRecord): SessionRecord {
  const { id, taskId, agentSessionId, sessionType, cwd, cliTarget, startedAt } = session;
  return {
    ...workflowAgentSessionRecord({ agentSessionId: agentSessionId ?? '', sessionType, cwd, cliTarget, startedAt: startedAt ?? '' }),
    id,
    task_id: taskId,
    agent_session_id: agentSessionId,
  };
}

/**
 * MCP command handler: get_transcript
 *
 * Lets any agent inspect what the agent on another task (or another project)
 * said. Resolves a task's most recent session (or an older one via
 * `sessionIndex`, or an explicit `sessionId`) and returns its transcript.
 *
 * Two formats:
 *
 * - `structured` (default): the parsed conversation - user prompts,
 *   assistant text, tool calls and results - rendered as clean markdown.
 *   Sourced from each agent's native session history via the adapter's
 *   optional `parseTranscript` capability (no agent-name branching here).
 *   Adapters without that capability (Copilot, and agents whose history
 *   location is unknown) report that the structured format is unsupported
 *   and point at `format: "raw"`.
 *
 * - `raw`: the verbatim ANSI-stripped PTY scrollback - exactly what hit the
 *   terminal, including TUI redraws. Useful for debugging the terminal layer
 *   or for inspecting agents without a structured parser.
 *
 * Structured output is shaped by three agent-agnostic levers (filtering the
 * parsed `TranscriptEntry[]`, so no adapter branching):
 * - `view`: `full` (default), `responses` (assistant text only), or `result`
 *   (the final assistant text - the Agent SDK `ResultMessage.result`).
 * - `tail`: the last N entries (most recent messages).
 * - `search`: keep only entries containing a term (find occurrences of X).
 * Output is bounded by a character budget (default TRANSCRIPT_CHAR_BUDGET,
 * raise via `maxChars`); over-budget output keeps the most recent entries and
 * notes how many were omitted. The budget also caps `raw` scrollback;
 * `view`/`tail`/`search` do not apply to `raw`.
 */
export async function handleGetTranscript(
  params: Record<string, unknown>,
  context: CommandContext,
): Promise<CommandResponse> {
  const wantsDesignAgent = params.agent === 'design';
  const sessionId = typeof params.sessionId === 'string' ? params.sessionId : undefined;
  // A task's own agent asking for the Design agent means its own task's, as a send to it does.
  const rawTaskId = typeof params.taskId === 'string' ? params.taskId : (wantsDesignAgent && !sessionId ? context.callerTaskId ?? undefined : undefined);

  // Validate format BEFORE narrowing - never cast user-supplied input
  // before checking it's in the allowed set. null/undefined both mean
  // "use the default" (the MCP layer forwards an absent format as null).
  const formatParam = params.format;
  if (
    formatParam !== undefined &&
    formatParam !== null &&
    formatParam !== 'structured' &&
    formatParam !== 'raw'
  ) {
    return { success: false, error: `Invalid format "${String(formatParam)}". Use "structured" or "raw".` };
  }
  const format: TranscriptFormat = formatParam === 'raw' ? 'raw' : 'structured';

  // Validate view the same way (allowed set before narrowing).
  const viewParam = params.view;
  if (
    viewParam !== undefined &&
    viewParam !== null &&
    viewParam !== 'full' &&
    viewParam !== 'responses' &&
    viewParam !== 'result'
  ) {
    return { success: false, error: `Invalid view "${String(viewParam)}". Use "full", "responses", or "result".` };
  }
  const view: TranscriptView = viewParam === 'responses' || viewParam === 'result' ? viewParam : 'full';

  const tail =
    typeof params.tail === 'number'
      ? Math.max(1, Math.min(TRANSCRIPT_TAIL_MAX, Math.floor(params.tail)))
      : undefined;
  const charBudget =
    typeof params.maxChars === 'number'
      ? Math.max(1000, Math.min(TRANSCRIPT_CHAR_BUDGET_MAX, Math.floor(params.maxChars)))
      : TRANSCRIPT_CHAR_BUDGET;
  const search =
    typeof params.search === 'string' && params.search.trim().length > 0 ? params.search : undefined;
  const aroundUuid =
    typeof params.aroundUuid === 'string' && params.aroundUuid.trim().length > 0 ? params.aroundUuid : undefined;
  const contextTurns =
    typeof params.context === 'number' && params.context >= 0 ? Math.min(50, Math.floor(params.context)) : 3;
  const sessionIndex =
    typeof params.sessionIndex === 'number' && params.sessionIndex >= 0 ? Math.floor(params.sessionIndex) : 0;

  const workflowSelector = typeof params.workflow === 'string' && params.workflow.trim() ? params.workflow : undefined;
  if (!rawTaskId && !sessionId && !workflowSelector) {
    return { success: false, error: 'Provide taskId, sessionId, or workflow.' };
  }

  try {
    const db = context.getProjectDb();
    const sessionRepo = new SessionRepository(db);

    // Single resolution path: produce one SessionRecord that both branches
    // agree on. This avoids the prior split where structured and raw could
    // disagree about whether a session exists.
    let record: SessionRecord | undefined;
    if (workflowSelector && !rawTaskId && !sessionId) {
      // A workflow's own agent has no sessions row: its conversation is on the
      // workflow, and no raw scrollback is kept for it.
      const workflow = resolveWorkflow(context.projectId, workflowSelector);
      const workflowAdapter = workflow.agent_name ? agentRegistry.get(workflow.agent_name) : undefined;
      if (!workflow.agent_session_id || !workflow.agent_cwd || !workflowAdapter) {
        return { success: true, message: `"${workflow.title}"'s agent has no conversation yet.` };
      }
      if (format === 'raw') {
        return { success: true, message: 'No raw terminal scrollback is kept for a workflow\'s agent. Use format="structured".' };
      }
      record = workflowAgentSessionRecord({
        agentSessionId: workflow.agent_session_id,
        sessionType: workflowAdapter.sessionType,
        cwd: workflow.agent_cwd,
        startedAt: workflow.created_at,
        cliTarget: workflow.agent_cli_target,
      });
    } else if (rawTaskId) {
      const taskRepo = new TaskRepository(db);
      const task = resolveTask(taskRepo, rawTaskId);
      if (!task) {
        return { success: false, error: `Task not found: ${rawTaskId}` };
      }
      // host-value-ok: the folder a finished task's Design agent ran in, read by the adapter on this computer
      const designSessions = designAgentSessionRecords(db, task.id, context.getProjectPath());
      const sessions = wantsDesignAgent ? designSessions.map(sessionRecordOfDesignAgent) : sessionRepo.listForTaskNewestFirst(task.id);
      if (sessions.length === 0) {
        if (wantsDesignAgent) return { success: true, message: 'This task\'s Design agent has no conversation yet.' };
        const hint = designSessions.length > 0 ? ' Its Design agent has one: pass agent "design" to read it.' : '';
        return { success: true, message: `No session found for this task.${hint}` };
      }
      record = sessions[sessionIndex];
      if (!record) {
        return {
          success: false,
          error: `sessionIndex ${sessionIndex} out of range (have ${sessions.length} sessions).`,
        };
      }
    } else if (sessionId) {
      record = sessionRepo.findByAnyId(sessionId);
      if (!record) {
        // host-value-ok: as above
        const designSession = findDesignAgentSessionRecord(db, sessionId, context.getProjectPath());
        if (designSession) record = sessionRecordOfDesignAgent(designSession);
      }
    }

    if (!record) {
      // A raw transcript outlives its session row (a deleted task keeps its
      // terminal history), so a raw read by session id still reaches it.
      if (format === 'raw' && sessionId && new TranscriptRepository(db).getSizeBytes(sessionId) > 0) {
        return rawTranscriptResponse(db, sessionId, charBudget, false);
      }
      return { success: true, message: 'No session found.' };
    }

    const targetSessionId = record.id;
    const adapter = agentRegistry.getBySessionType(record.session_type);

    if (format === 'structured') {
      // No structured parser for this agent: report it and point at raw.
      // Self-maintaining - new adapters that implement parseTranscript are
      // picked up here without touching this handler (agent-adapters-boundary).
      if (!adapter?.parseTranscript) {
        const label = adapter?.displayName ?? record.session_type;
        return {
          success: true,
          message: `Structured transcripts are not supported for ${label}. Re-run with format="raw" to get the terminal scrollback instead.`,
        };
      }

      if (!record.agent_session_id) {
        return {
          success: true,
          message: `Session ${targetSessionId.slice(0, 8)} has no agent_session_id - native history not yet written. Re-run with format="raw" for the terminal scrollback.`,
        };
      }

      // Parsed and rendered in the retrieval worker: main parses no transcript.
      return await retrievalClient.call('transcript.structured', {
        request: {
          record: {
            id: targetSessionId,
            sessionType: record.session_type,
            agentSessionId: record.agent_session_id,
            // host-value-ok: the adapter reads this computer's copy by the folder the row records
            cwd: record.cwd,
            cliTarget: record.cli_target,
            transcriptPath: record.transcript_path,
          },
          view,
          tail,
          charBudget,
          search,
          aroundUuid,
          contextTurns,
        },
        // A conversation whose file the agent deleted reads from this
        // project's archive, else its index.
        projectId: context.projectId,
        remoteTargets: collectRemoteTargets(agentRegistry),
      });
    }

    // format === 'raw' - view/tail/search do not apply, but the char budget does.
    return rawTranscriptResponse(db, targetSessionId, charBudget, Boolean(adapter?.parseTranscript));
  } catch (error) {
    // A workflow that does not resolve says how to find one.
    if (error instanceof WorkflowRequestError) return { success: false, error: error.message };
    return { success: false, error: `Failed to get transcript: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * A session's raw terminal transcript, its tail within `charBudget`. Fetches
 * only the tail via SQL, so a multi-MB transcript is never fully materialized
 * just to slice off its last characters.
 */
function rawTranscriptResponse(
  db: Database.Database,
  targetSessionId: string,
  charBudget: number,
  hasParsedView: boolean,
): CommandResponse {
  const transcriptRepo = new TranscriptRepository(db);
  const rawTail = transcriptRepo.getTranscriptTail(targetSessionId, charBudget);
  if (!rawTail || rawTail.fullLength === 0) {
    return { success: true, message: `No raw transcript captured for session ${targetSessionId.slice(0, 8)}.` };
  }

  const rawTruncated = rawTail.fullLength > charBudget;
  const rawBody = rawTail.tail;

  const sizeKb = (rawTail.sizeBytes / 1024).toFixed(1);
  let rawHeader = `Session: ${targetSessionId.slice(0, 8)}... | Format: raw | Size: ${sizeKb} KB | Updated: ${rawTail.updatedAt}`;
  // Raw is verbatim scrollback - mostly repeated terminal redraws. When a
  // parsed view exists for this agent, point the reader at it: structured is
  // far smaller and noise-free. Capability check, so this stays agent-agnostic.
  if (hasParsedView) {
    rawHeader +=
      `\nNote: raw is verbatim terminal scrollback (most of it is repeated redraws). ` +
      `A parsed "structured" view is available for this agent and is far smaller - pass format="structured" to evaluate the conversation.`;
  }
  if (rawTruncated) {
    const omittedKb = ((rawTail.fullLength - rawBody.length) / 1024).toFixed(1);
    rawHeader +=
      `\n[Truncated to the most recent ${Math.round(charBudget / 1000)}k chars; ` +
      `${omittedKb} KB of earlier scrollback omitted. Raise maxChars (up to ${TRANSCRIPT_CHAR_BUDGET_MAX}) for more.]`;
  }
  return {
    success: true,
    message: `${TRANSCRIPT_DATA_NOTE}\n${rawHeader}\n\n${rawBody}`,
    data: {
      sessionId: targetSessionId,
      format: 'raw',
      sizeBytes: rawTail.sizeBytes,
      truncated: rawTruncated,
      createdAt: rawTail.createdAt,
      updatedAt: rawTail.updatedAt,
    },
  };
}

/** Maximum rows returned by query_db to prevent accidental large result sets. */
const MAX_QUERY_ROWS = 100;
/** A cell's cap when the result is one row (task #952). */
export const MAX_CELL_CHARS_ONE_ROW = 20_000;
/** A cell's cap when the result has several rows. */
export const MAX_CELL_CHARS_MANY_ROWS = 1_000;

/** Strip a trailing `;` (and surrounding whitespace) so the SQL can be wrapped
 *  in a `SELECT * FROM (<sql>) LIMIT n` subquery without a syntax error. */
function stripTrailingSemicolon(sql: string): string {
  return sql.replace(/;\s*$/, '').trim();
}

/**
 * Escape one cell value for a markdown table row.
 *
 * Backslash first: it is the escape character in a markdown cell, so a value
 * already containing one would otherwise pair with the backslash added for the
 * pipe and let that pipe through, splitting the row.
 */
function escapeMarkdownCell(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\n/g, ' ');
}

/**
 * MCP command handler: query_db
 *
 * Runs a read-only SQL query against the current project's SQLite database.
 * Uses SQLite's PRAGMA query_only for bulletproof write protection - no regex
 * bypass is possible because the database engine itself rejects mutations.
 * Returns up to 100 rows in a formatted table.
 */
export function handleQueryDb(
  params: Record<string, unknown>,
  context: CommandContext,
): CommandResponse {
  const sql = (params.sql as string | undefined)?.trim();

  if (!sql) {
    return { success: false, error: 'sql parameter is required.' };
  }

  try {
    const db = context.getProjectDb();

    // Enable query_only mode - SQLite will reject any write operations
    // at the engine level (INSERT, UPDATE, DELETE, DROP, ALTER, etc.).
    // This is safer than regex pattern matching which can be bypassed.
    // Safe to toggle on a shared connection because better-sqlite3 is
    // synchronous - no other operations can interleave.
    db.pragma('query_only = ON');
    let rows: Record<string, unknown>[];
    try {
      // Cap the result in SQL so a `SELECT * FROM big_table` returns at most
      // MAX_QUERY_ROWS+1 rows (the +1 detects truncation) instead of
      // materializing the entire table into JS only to slice it. Wrapping in a
      // subquery works for any SELECT/CTE; queries that cannot be wrapped
      // (EXPLAIN, PRAGMA, multi-statement) fall back to the raw query, whose
      // own error surfaces if the SQL is genuinely invalid.
      const cappedSql = `SELECT * FROM (${stripTrailingSemicolon(sql)}) LIMIT ${MAX_QUERY_ROWS + 1}`;
      try {
        rows = db.prepare(cappedSql).all() as Record<string, unknown>[];
      } catch {
        rows = db.prepare(sql).all() as Record<string, unknown>[];
      }
    } finally {
      // Always restore write capability for other operations
      db.pragma('query_only = OFF');
    }

    if (rows.length === 0) {
      return { success: true, message: 'Query returned 0 rows.' };
    }

    const truncated = rows.length > MAX_QUERY_ROWS;
    const displayRows = truncated ? rows.slice(0, MAX_QUERY_ROWS) : rows;
    const columns = Object.keys(displayRows[0]);
    // A cell's cap: generous for one row, which is how an agent reads a long
    // value (a run's detail, a description), tighter across many, so a wide
    // result stays readable. The old flat 120 cut the very values asked for.
    const cellChars = displayRows.length === 1 ? MAX_CELL_CHARS_ONE_ROW : MAX_CELL_CHARS_MANY_ROWS;
    const cutColumns = new Set<string>();

    // Format as markdown table
    const lines: string[] = [];
    lines.push(`| ${columns.join(' | ')} |`);
    lines.push(`| ${columns.map(() => '---').join(' | ')} |`);
    for (const row of displayRows) {
      const values = columns.map((column) => {
        const value = row[column];
        if (value === null) return 'NULL';
        const stringValue = String(value);
        // Truncate long values (e.g. transcript text) BEFORE escaping, never
        // after: escaping first and slicing the result can cut a `\|` pair in
        // half and leave the row-splitting pipe behind. Truncating the raw
        // value and escaping the slice means every emitted cell is fully
        // escaped, whichever branch produced it.
        if (stringValue.length > cellChars) {
          cutColumns.add(column);
          return escapeMarkdownCell(sliceKeepingPairs(stringValue, cellChars - 3)) + '...';
        }
        return escapeMarkdownCell(stringValue);
      });
      lines.push(`| ${values.join(' | ')} |`);
    }

    const summary = truncated
      ? `Showing the first ${MAX_QUERY_ROWS} rows (more exist; add a LIMIT or WHERE to narrow the result).`
      : `${rows.length} row(s).`;
    lines.push('');
    lines.push(summary);
    if (cutColumns.size > 0) {
      const named = [...cutColumns].join(', ');
      lines.push(`Values longer than ${cellChars} characters were cut (${named}). Select one row for up to ${MAX_CELL_CHARS_ONE_ROW}, or substr(column, start, length) for any part.`);
    }

    return {
      success: true,
      message: lines.join('\n'),
      data: displayRows,
    };
  } catch (error) {
    return { success: false, error: `Query failed: ${error instanceof Error ? error.message : String(error)}` };
  }
}
