import type Database from 'better-sqlite3';
import type { PerToolStat, SessionRecord, SessionRecordStatus, SessionSummary, StartBlockedReason, SuspendedBy } from '../../../shared/types';
import { mergeToolBreakdowns, type ToolCallTotals } from '../../usage-stats/tool-call-totals';
import { HELD_PAUSE_SOURCES } from '../../transition-engine/held-pause';
import { serializeOwedMessages, type OwedMessage } from '../../transition-engine/owed-messages';
import { writeTransaction } from '../transaction';
import { tableExists } from '../table-exists';

/**
 * Fields accepted by insert(). Caller must provide `id` (the PTY session ID)
 * to unify the DB record key with the SessionManager/TranscriptWriter key.
 * Excludes metric columns (set via updateMetrics), the applied model/effort
 * (set via updateAppliedSettings, mirroring how metrics are maintained), and
 * the PTY grid (set via updatePtyGrid from the session manager's grid events).
 * `cli_target` is optional: only a spawn whose CLI runs in a WSL distro passes one.
 * `transcript_path` is optional: the path the session's agent had already
 * reported when its record is written, which only a record written after the
 * agent started can have (an adopted early agent). A record that passes none
 * inherits its conversation's last reported path in insert(). After the
 * insert, setTranscriptPath writes the status line's path and
 * fillTranscriptPath the SessionStart hook's.
 */
type SessionInsertInput = Omit<SessionRecord,
  'total_cost_usd' | 'total_input_tokens' | 'total_output_tokens' | 'model_id' | 'model_display_name' | 'used_percentage' | 'applied_model' | 'applied_effort' | 'total_duration_ms' | 'tool_call_count' | 'lines_added' | 'lines_removed' | 'files_changed' | 'tool_breakdown' | 'compaction_count' | 'last_pty_cols' | 'last_pty_rows' | 'result_tokens_read_at' | 'transcript_path' | 'cli_target' | 'start_head_sha' | 'launch_failed_at' | 'agent_never_ran_at' | 'conversation_missing_at' | 'prompt_owed_swimlane_id' | 'owed_messages' | 'queued_at' | 'start_blocked_reason' | 'open_turn' | 'carried_owner_turn'
> & { cli_target?: string | null; start_head_sha?: string | null; transcript_path?: string | null };

/**
 * Where a turn began in a session's transcript (`TranscriptAnchor`) and when
 * (UTC ISO), as `sessions.open_turn` stores it. A position, never the words.
 */
export interface StoredTurnPosition {
  agentSessionId: string;
  byteOffset: number;
  startedAt: string;
  /**
   * The turn is a fresh spawn's first, anchored at byte 0 of the conversation
   * Kangentic opened (`TranscriptAnchor.opensConversation`). Kept across a
   * restart so the carried read still leaves the opening prompt out.
   */
  opensConversation?: true;
}

/**
 * A turn a restart cut off before its Stop, carried into the record a
 * recovery resume started (`sessions.carried_owner_turn`). `recordIds` are the
 * records the read spans before this one, oldest first: Kangentic's own texts
 * typed under any of them are left out of the owner's messages.
 */
export interface CarriedOwnerTurn extends StoredTurnPosition {
  recordIds: string[];
}

/** A stored column's JSON as a plain object, or null for none, a value that does not parse, or a non-object. */
function parseStoredObject(raw: string | null | undefined): Record<string, unknown> | null {
  if (!raw) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // report-ok: a column only this repository writes; a value that does not parse reads as none, the closed direction.
    return null;
  }
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed as Record<string, unknown> : null;
}

function storedTurnPositionFrom(candidate: Record<string, unknown>): StoredTurnPosition | null {
  const { agentSessionId, byteOffset, startedAt, opensConversation } = candidate;
  if (typeof agentSessionId !== 'string' || agentSessionId === '') return null;
  if (typeof byteOffset !== 'number' || !Number.isInteger(byteOffset) || byteOffset < 0) return null;
  if (typeof startedAt !== 'string' || Number.isNaN(Date.parse(startedAt))) return null;
  if (opensConversation !== true) return { agentSessionId, byteOffset, startedAt };
  // The opening flag means byte 0; anywhere else no reader could honor it, so the value reads as none.
  if (byteOffset !== 0) return null;
  return { agentSessionId, byteOffset, startedAt, opensConversation };
}

function isNonEmptyStringList(value: unknown): value is string[] {
  return Array.isArray(value) && value.length > 0 && value.every((entry) => typeof entry === 'string' && entry !== '');
}

/** A stored turn position, or null for none or a value that does not parse. */
export function parseStoredTurnPosition(raw: string | null | undefined): StoredTurnPosition | null {
  const candidate = parseStoredObject(raw);
  return candidate ? storedTurnPositionFrom(candidate) : null;
}

/** A carried turn, or null for none or a value that does not parse. */
export function parseCarriedOwnerTurn(raw: string | null | undefined): CarriedOwnerTurn | null {
  const candidate = parseStoredObject(raw);
  if (!candidate) return null;
  const position = storedTurnPositionFrom(candidate);
  if (!position || !isNonEmptyStringList(candidate.recordIds)) return null;
  return { ...position, recordIds: [...candidate.recordIds] };
}

export interface SessionMetricsInput {
  totalCostUsd: number | null;
  totalInputTokens: number | null;
  totalOutputTokens: number | null;
  modelId: string | null;
  modelDisplayName: string | null;
  totalDurationMs: number | null;
  toolCallCount: number | null;
  /** JSON-serialized PerToolStat[]; null for sessions with no tool events. */
  toolBreakdown: string | null;
  /** Context compactions during this run (PreCompact hooks). Defaults to 0. */
  compactionCount: number;
  /** Occupancy last reported (the card's percent). Null when never known. */
  usedPercentage: number | null;
}

/**
 * Type guard for a single tool_breakdown entry. Required fields must be
 * present and correctly typed; optional fields (waitedCount / costUsd /
 * inputTokens / outputTokens / resultTokens) are only validated when present
 * so future writers can extend the shape without tripping the guard.
 */
function isPerToolStat(value: unknown): value is PerToolStat {
  if (value === null || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.toolName !== 'string') return false;
  if (typeof candidate.callCount !== 'number') return false;
  if (typeof candidate.totalDurationMs !== 'number') return false;
  if (typeof candidate.interruptedCount !== 'number') return false;
  if (candidate.waitedCount !== undefined && typeof candidate.waitedCount !== 'number') return false;
  if (candidate.costUsd !== undefined && typeof candidate.costUsd !== 'number') return false;
  if (candidate.inputTokens !== undefined && typeof candidate.inputTokens !== 'number') return false;
  if (candidate.outputTokens !== undefined && typeof candidate.outputTokens !== 'number') return false;
  if (candidate.resultTokens !== undefined && typeof candidate.resultTokens !== 'number') return false;
  return true;
}

/**
 * Parse a `tool_breakdown` JSON column into typed `PerToolStat[]`. Tolerant
 * of malformed payloads (rows from older versions or hand-edited DBs) so
 * one corrupt record can't crash the completed task view. Entries that
 * fail the shape guard are dropped silently rather than rendered as blank
 * rows with undefined React keys.
 */
export function parseToolBreakdown(raw: string | null): PerToolStat[] {
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(isPerToolStat);
  } catch {
    // report-ok: malformed tool_breakdown JSON in a column only Kangentic writes reads as
    // no tool stats.
    return [];
  }
}

/**
 * The columns of an earlier run's record that the track's tool totals and the
 * earlier-run Tokens fill read. The tool-call popover reads its track on every
 * tool call, so the large text columns (`prompt`, `command`) are not selected.
 */
export type EarlierRunRecord = Pick<SessionRecord,
  'id' | 'session_type' | 'agent_session_id' | 'cwd' | 'started_at' | 'tool_call_count' | 'tool_breakdown' | 'result_tokens_read_at'
  | 'cli_target'
>;

/**
 * The columns of a session record the completed task view's report reads
 * (`assembleTaskReport`). The report reads every record of the task, so the
 * large text columns (`prompt`, `command`) are not selected.
 */
export type TaskReportSessionRecord = Pick<SessionRecord,
  | 'id' | 'session_type' | 'isolated_swimlane_id' | 'agent_session_id' | 'permission_mode'
  | 'started_at' | 'suspended_at' | 'exited_at' | 'exit_code'
  | 'total_cost_usd' | 'total_input_tokens' | 'total_output_tokens' | 'total_duration_ms'
  | 'model_id' | 'model_display_name' | 'applied_effort'
  | 'tool_call_count' | 'compaction_count' | 'tool_breakdown'
>;

/** One isolated-column session the task's main conversation never saw (`listIsolatedSince`). */
export type IsolatedRunRecord = Pick<SessionRecord, 'id' | 'isolated_swimlane_id' | 'agent_session_id' | 'start_head_sha' | 'started_at'>;

/** What reading a conversation's transcript needs: the newest record of the task that names one. */
export type LatestAgentSessionRecord = Pick<SessionRecord, 'session_type' | 'cwd' | 'cli_target' | 'transcript_path'> & { agent_session_id: string };

/**
 * Sum the stored tool columns of several records: the count from
 * `tool_call_count`, the rows merged by tool name. Each record holds one run.
 */
function sumRecordToolTotals(records: Array<Pick<SessionRecord, 'tool_call_count' | 'tool_breakdown'>>): ToolCallTotals {
  let toolCallCount = 0;
  for (const record of records) toolCallCount += record.tool_call_count ?? 0;
  return {
    toolCallCount,
    toolBreakdown: mergeToolBreakdowns(records.map((record) => parseToolBreakdown(record.tool_breakdown))),
  };
}

/** One task's row from `selectSummaryRows`. */
interface SummaryRow {
  task_id: string;
  task_created_at: string;
  total_cost_usd: number;
  design_agent_cost_usd: number;
  total_duration_ms: number;
  total_tool_calls: number;
  total_compactions: number;
  total_lines_added: number;
  total_lines_removed: number;
  max_files_changed: number;
  earliest_started_at: string;
  latest_ended_at: string | null;
  total_input_tokens: number;
  total_output_tokens: number;
  agent_session_id: string | null;
  record_id: string;
  model_display_name: string | null;
  exit_code: number | null;
}

function toSessionSummary(row: SummaryRow, toolBreakdown: PerToolStat[]): SessionSummary {
  return {
    sessionId: row.agent_session_id ?? row.record_id,
    totalCostUsd: row.total_cost_usd,
    designAgentCostUsd: row.design_agent_cost_usd,
    totalInputTokens: row.total_input_tokens,
    totalOutputTokens: row.total_output_tokens,
    modelDisplayName: row.model_display_name ?? '',
    durationMs: row.total_duration_ms,
    toolCallCount: row.total_tool_calls,
    compactionCount: row.total_compactions,
    linesAdded: row.total_lines_added,
    linesRemoved: row.total_lines_removed,
    filesChanged: row.max_files_changed,
    taskCreatedAt: row.task_created_at,
    startedAt: row.earliest_started_at,
    exitedAt: row.latest_ended_at,
    exitCode: row.exit_code,
    toolBreakdown,
  };
}

/** Task ids bound per `listCliTargetsOfTasks` query, well under SQLite's bound-parameter limit. */
const CLI_TARGET_QUERY_CHUNK = 500;

export class SessionRepository {
  constructor(private db: Database.Database) {}

  insert(record: SessionInsertInput): SessionRecord {
    // A resumed conversation keeps writing the file its agent last reported
    // (an agent can append a resume to a transcript outside the folder the new
    // cwd maps to), so the new row starts with that path rather than null until
    // its own status line paints. Every read that takes the
    // newest row, the turn-end reply among them, then follows the agent's
    // report from the first turn. Readers still check that the file is there.
    const inheritedTranscriptPath = record.agent_session_id
      ? (this.db.prepare(
        'SELECT transcript_path FROM sessions WHERE agent_session_id = ? AND transcript_path IS NOT NULL ORDER BY started_at DESC LIMIT 1',
      ).get(record.agent_session_id) as { transcript_path: string } | undefined)?.transcript_path ?? null
      : null;
    // What this session's own agent already reported comes first: it is this
    // run's word, where the inherited path is an earlier run's.
    const transcriptPath = record.transcript_path ?? inheritedTranscriptPath;
    const queuedAt = record.status === 'queued' ? new Date().toISOString() : null;
    this.db.prepare(`
      INSERT INTO sessions (id, task_id, session_type, isolated_swimlane_id, agent_session_id, command, cwd, permission_mode, prompt, status, exit_code, started_at, suspended_at, exited_at, suspended_by, cli_target, transcript_path, start_head_sha, account_id, queued_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      record.id,
      record.task_id,
      record.session_type,
      record.isolated_swimlane_id,
      record.agent_session_id,
      record.command,
      record.cwd,
      record.permission_mode,
      record.prompt,
      record.status,
      record.exit_code,
      record.started_at,
      record.suspended_at,
      record.exited_at,
      record.suspended_by,
      record.cli_target ?? null,
      transcriptPath,
      record.start_head_sha ?? null,
      record.account_id ?? null,
      queuedAt,
    );
    return {
      ...record,
      account_id: record.account_id ?? null,
      cli_target: record.cli_target ?? null,
      start_head_sha: record.start_head_sha ?? null,
      total_cost_usd: null,
      total_input_tokens: null,
      total_output_tokens: null,
      model_id: null,
      model_display_name: null,
      used_percentage: null,
      applied_model: null,
      applied_effort: null,
      total_duration_ms: null,
      tool_call_count: null,
      lines_added: null,
      lines_removed: null,
      files_changed: null,
      tool_breakdown: null,
      compaction_count: 0,
      launch_failed_at: null,
      agent_never_ran_at: null,
      conversation_missing_at: null,
      prompt_owed_swimlane_id: null,
      owed_messages: null,
      queued_at: queuedAt,
      start_blocked_reason: null,
      last_pty_cols: null,
      last_pty_rows: null,
      result_tokens_read_at: null,
      transcript_path: transcriptPath,
    };
  }

  /**
   * Atomic compare-and-set status transition. Only updates if the current
   * status matches one of the expected "from" statuses. Returns true if the
   * row was actually updated (transition succeeded), false if the current
   * status didn't match (transition rejected).
   *
   * This prevents race conditions between concurrent writers (e.g. suspend()
   * setting 'suspended' while onExit sets 'exited').
   */
  compareAndUpdateStatus(
    id: string,
    expectedFrom: SessionRecordStatus | SessionRecordStatus[],
    to: SessionRecordStatus,
    extra?: { exit_code?: number; suspended_at?: string; exited_at?: string; suspended_by?: SuspendedBy | null; agent_session_id?: null },
  ): boolean {
    const sets = ['status = ?'];
    const params: unknown[] = [to];

    if (extra?.agent_session_id === null) sets.push('agent_session_id = NULL');

    if (extra?.exit_code !== undefined) {
      sets.push('exit_code = ?');
      params.push(extra.exit_code);
    }
    if (extra?.suspended_at !== undefined) {
      sets.push('suspended_at = ?');
      params.push(extra.suspended_at);
    }
    if (extra?.exited_at !== undefined) {
      sets.push('exited_at = ?');
      params.push(extra.exited_at);
    }
    if (extra?.suspended_by !== undefined) {
      sets.push('suspended_by = ?');
      params.push(extra.suspended_by);
    }

    const fromList = Array.isArray(expectedFrom) ? expectedFrom : [expectedFrom];
    const placeholders = fromList.map(() => '?').join(', ');
    params.push(id, ...fromList);

    const result = this.db.prepare(
      `UPDATE sessions SET ${sets.join(', ')} WHERE id = ? AND status IN (${placeholders})`,
    ).run(...params);
    return result.changes > 0;
  }

  /** Update the agent_session_id for a session record (stale ID recovery). */
  updateAgentSessionId(id: string, agentSessionId: string): void {
    this.db.prepare('UPDATE sessions SET agent_session_id = ? WHERE id = ?').run(agentSessionId, id);
  }

  /**
   * Record the transcript path the agent reported for a session. The resume
   * check reads it once the session's own folder (status.json, events.jsonl)
   * has been deleted by a quit or a removal. A no-op for an id with no row
   * (a transient Command Terminal session). Returns whether a row was written.
   */
  setTranscriptPath(id: string, transcriptPath: string): boolean {
    return this.db.prepare('UPDATE sessions SET transcript_path = ? WHERE id = ?').run(transcriptPath, id).changes > 0;
  }

  /**
   * Record the transcript path the agent's SessionStart hook named, on a row
   * that has none. It never replaces a path: the status line's is the
   * authority (`setTranscriptPath`), and a resumed row starts with the path
   * that line last reported, which can sit outside the folder the new cwd maps
   * to. This is for the row the status line never reached. Returns whether a
   * row was written.
   */
  fillTranscriptPath(id: string, transcriptPath: string): boolean {
    return this.db.prepare('UPDATE sessions SET transcript_path = ? WHERE id = ? AND transcript_path IS NULL')
      .run(transcriptPath, id).changes > 0;
  }

  /**
   * Record where the session's open turn began, or clear it (null) when its
   * turn end took it. A no-op for an id with no row (a Command Terminal, or a
   * fresh spawn whose record is not written yet, which announces its seeded
   * turn again once it is), and for a value the row already holds.
   */
  setOpenTurn(id: string, position: StoredTurnPosition | null): void {
    const value = position ? JSON.stringify(position) : null;
    this.db.prepare('UPDATE sessions SET open_turn = ? WHERE id = ? AND open_turn IS NOT ?').run(value, id, value);
  }

  /**
   * Hand a recovery resume's new record the turn the restart cut off: the old
   * record's own carried turn when it still holds one (it began earlier, so a
   * read from it covers the later turn too), else its open turn. A carried
   * turn from another conversation than the open turn gives way to the open
   * turn: the old record started fresh, so no later read can use the earlier
   * conversation's position, and its own first turn would be lost. The old
   * record keeps neither, so nothing carries it twice. Returns what was
   * carried, or null when the old record had no turn to carry or the new
   * record has no row, in which case the old record is left as it was.
   */
  carryOpenTurn(fromRecordId: string, toRecordId: string): CarriedOwnerTurn | null {
    return writeTransaction(this.db, (): CarriedOwnerTurn | null => {
      const fromRow = this.db.prepare('SELECT open_turn, carried_owner_turn FROM sessions WHERE id = ?')
        .get(fromRecordId) as { open_turn: string | null; carried_owner_turn: string | null } | undefined;
      if (!fromRow) return null;
      const openTurn = parseStoredTurnPosition(fromRow.open_turn);
      const parsedCarriedTurn = parseCarriedOwnerTurn(fromRow.carried_owner_turn);
      const earlierCarriedTurn = parsedCarriedTurn && (!openTurn || parsedCarriedTurn.agentSessionId === openTurn.agentSessionId)
        ? parsedCarriedTurn
        : null;
      const carried: CarriedOwnerTurn | null = earlierCarriedTurn
        ? { ...earlierCarriedTurn, recordIds: [...earlierCarriedTurn.recordIds, fromRecordId] }
        : openTurn ? { ...openTurn, recordIds: [fromRecordId] } : null;
      if (carried) {
        const written = this.db.prepare('UPDATE sessions SET carried_owner_turn = ? WHERE id = ?')
          .run(JSON.stringify(carried), toRecordId).changes;
        if (written === 0) return null;
      }
      this.db.prepare('UPDATE sessions SET open_turn = NULL, carried_owner_turn = NULL WHERE id = ?').run(fromRecordId);
      return carried;
    })();
  }

  /**
   * The turn a recovery resume carried into this record, read and cleared at
   * once. Every settled turn end asks, and the column is almost always NULL,
   * so a plain read answers that case without taking the write lock.
   */
  takeCarriedOwnerTurn(id: string): CarriedOwnerTurn | null {
    const unlockedPeek = this.db.prepare('SELECT carried_owner_turn FROM sessions WHERE id = ?')
      .get(id) as { carried_owner_turn: string | null } | undefined;
    if (!unlockedPeek?.carried_owner_turn) return null;
    return writeTransaction(this.db, (): CarriedOwnerTurn | null => {
      const row = this.db.prepare('SELECT carried_owner_turn FROM sessions WHERE id = ?')
        .get(id) as { carried_owner_turn: string | null } | undefined;
      if (!row?.carried_owner_turn) return null;
      this.db.prepare('UPDATE sessions SET carried_owner_turn = NULL WHERE id = ?').run(id);
      return parseCarriedOwnerTurn(row.carried_owner_turn);
    })();
  }

  /** Get suspended agent sessions that can be resumed */
  getResumable(): SessionRecord[] {
    return this.db.prepare(
      `SELECT * FROM sessions WHERE status = 'suspended' AND session_type != 'run_script'`
    ).all() as SessionRecord[];
  }

  /** Mark all currently 'running' sessions as 'orphaned' (crash recovery) */
  markAllRunningAsOrphaned(): void {
    this.db.prepare(
      `UPDATE sessions SET status = 'orphaned' WHERE status IN ('running', 'queued')`
    ).run();
  }

  /**
   * Mark 'running' sessions as 'orphaned', but SKIP records whose task_id
   * is in the exclusion set. This prevents re-entrant recovery calls (e.g.
   * Vite hot-reload) from orphaning sessions that are actively running.
   */
  markRunningAsOrphanedExcluding(excludeTaskIds: Set<string>, keepSessionIds: ReadonlySet<string> = new Set()): void {
    if (excludeTaskIds.size === 0 && keepSessionIds.size === 0) {
      this.markAllRunningAsOrphaned();
      return;
    }
    const taskIds = Array.from(excludeTaskIds);
    const sessionIds = Array.from(keepSessionIds);
    const clauses = [
      ...(taskIds.length > 0 ? [`task_id NOT IN (${taskIds.map(() => '?').join(', ')})`] : []),
      ...(sessionIds.length > 0 ? [`id NOT IN (${sessionIds.map(() => '?').join(', ')})`] : []),
    ];
    this.db.prepare(
      `UPDATE sessions SET status = 'orphaned' WHERE status IN ('running', 'queued') AND ${clauses.join(' AND ')}`
    ).run(...taskIds, ...sessionIds);
  }

  /**
   * Mark a record whose fresh launch ended, or waits queued, with its CLI never
   * run, or ended with its agent never seen and no transcript of it found
   * (`SessionRecord.agent_never_ran_at`).
   *
   * The caller must first know that this launch minted the record's agent
   * session id (`SpawnSessionInput.mintedAgentSessionId`). This method checks
   * only the row, which must hold an id that no other row of its task holds. A
   * fresh launch mints its id and every resume of that conversation takes the
   * same id, so the minting row is the only one until a resume exists. A resume
   * that never ran proves nothing about the conversation an earlier launch
   * wrote. Session rows are deleted only with their task.
   *
   * A row already marked keeps its first time. True when the row was marked.
   */
  markAgentNeverRan(id: string): boolean {
    const result = this.db.prepare(
      `UPDATE sessions SET agent_never_ran_at = ?
        WHERE id = ?
          AND agent_never_ran_at IS NULL
          AND agent_session_id IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM sessions other
                           WHERE other.task_id = sessions.task_id
                             AND other.agent_session_id = sessions.agent_session_id
                             AND other.id <> sessions.id)`
    ).run(new Date().toISOString(), id);
    return result.changes > 0;
  }

  /**
   * Take the mark off a queued record whose CLI is starting now (its promotion
   * to running). Its launch ending again before the CLI runs marks it again.
   */
  clearAgentNeverRan(id: string): void {
    this.db.prepare('UPDATE sessions SET agent_never_ran_at = NULL WHERE id = ?').run(id);
  }

  /**
   * Mark a queued resume as owing its prompt in `swimlaneId`, the column it was
   * written for (`SessionRecord.prompt_owed_swimlane_id`). Only a queued row with
   * a prompt is marked: a running one has had its command run. A blank prompt
   * owes nothing, as `owedQueuedPromptOf` reads it.
   */
  markPromptOwed(id: string, swimlaneId: string): boolean {
    const result = this.db.prepare(
      `UPDATE sessions SET prompt_owed_swimlane_id = ?
        WHERE id = ? AND status = 'queued' AND prompt IS NOT NULL AND TRIM(prompt) <> ''`
    ).run(swimlaneId, id);
    return result.changes > 0;
  }

  /**
   * Keep the messages a queued record still has to type at its agent, with the
   * column that sent them (`SessionRecord.owed_messages`). Only a queued row is
   * marked: a running one's messages are being typed.
   */
  markMessagesOwed(id: string, swimlaneId: string, messages: ReadonlyArray<OwedMessage>): boolean {
    const result = this.db.prepare(
      "UPDATE sessions SET owed_messages = ? WHERE id = ? AND status = 'queued'"
    ).run(serializeOwedMessages(swimlaneId, messages), id);
    return result.changes > 0;
  }

  /**
   * Take a queued record's marks off it at its promotion: it waits no more, its
   * command runs now, and its typed messages are sent once its agent is up.
   */
  clearQueuedMarks(id: string): void {
    this.db.prepare(
      'UPDATE sessions SET prompt_owed_swimlane_id = NULL, owed_messages = NULL, queued_at = NULL WHERE id = ?'
    ).run(id);
  }

  /**
   * Agent sessions recorded as running whose agent ran on an SSH host (#913). A quit leaves such an agent
   * running on the host, so at the next launch the record is not a crash's leftover: its agent may still be
   * there. Startup asks the host before it orphans or resumes one (`rejoin-sessions.ts`).
   */
  getRunningRemote(): SessionRecord[] {
    return this.db.prepare(
      `SELECT * FROM sessions WHERE status = 'running' AND session_type != 'run_script' AND cli_target LIKE '%"kind":"ssh"%'`
    ).all() as SessionRecord[];
  }

  /** Get orphaned agent sessions */
  getOrphaned(): SessionRecord[] {
    return this.db.prepare(
      `SELECT * FROM sessions WHERE status = 'orphaned' AND session_type != 'run_script'`
    ).all() as SessionRecord[];
  }

  /**
   * Get OS-killed ("interrupted") agent sessions: status='exited' with an
   * ABNORMAL exit code, still resumable, that are the LATEST record for their
   * (task, session_type, isolation) group.
   *
   * A hard shutdown (OS restart, power loss, SIGKILL) kills the PTY before the
   * clean-quit path can mark the record 'suspended', so the onExit handler
   * records it 'exited' with an abnormal code (Windows 1073807364, Unix
   * 137/143/130). Those rows are invisible to getResumable()/getOrphaned(), so
   * startup recovery would otherwise abandon the conversation and spawn a fresh
   * empty session. This gather routes them through the same recovery pipeline.
   *
   * The abnormal predicate is the cross-platform `exit_code != 0` (treats every
   * OS's kill code uniformly; deliberately not keyed to any specific code). A
   * null code and a clean exit 0 are excluded: startup resumes interrupted
   * agents only, never ones the user deliberately /exit-ed. The latest-in-group
   * subquery prevents resurrecting an older abnormal session that a newer record
   * of any status (e.g. a later clean exit) has shadowed. `IS` is SQLite
   * null-safe equality, so the isolation match folds NULL (main) correctly.
   *
   * On the rare tie where two same-group records share an identical started_at,
   * both are returned; the startup dedup keeps one per track downstream.
   */
  getInterruptedExited(): SessionRecord[] {
    return this.db.prepare(
      `SELECT * FROM sessions AS s
       WHERE s.status = 'exited'
         AND s.session_type != 'run_script'
         AND s.agent_session_id IS NOT NULL
         AND s.exit_code IS NOT NULL
         AND s.exit_code != 0
         AND s.started_at = (
           SELECT MAX(s2.started_at) FROM sessions AS s2
           WHERE s2.task_id = s.task_id
             AND s2.session_type = s.session_type
             AND s2.isolated_swimlane_id IS s.isolated_swimlane_id
         )`
    ).all() as SessionRecord[];
  }

  /** The ids of a task's records, which name its session folders. Read before `deleteByTaskId` (`removeSessionFolders`). */
  listIdsForTask(taskId: string): string[] {
    const rows = this.db.prepare('SELECT id FROM sessions WHERE task_id = ?').all(taskId) as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  /** Delete all session records for a given task */
  deleteByTaskId(taskId: string): void {
    this.db.prepare('DELETE FROM sessions WHERE task_id = ?').run(taskId);
  }

  /** Update the working directory of a session record (e.g. after enabling a worktree). */
  updateCwd(id: string, cwd: string): void {
    this.db.prepare('UPDATE sessions SET cwd = ? WHERE id = ?').run(cwd, id);
  }

  /** All session records, regardless of status. Used by project relocation to rewrite stored cwds. */
  listAll(): SessionRecord[] {
    return this.db.prepare('SELECT * FROM sessions').all() as SessionRecord[];
  }

  /** Find the latest session record for a given task */
  getLatestForTask(taskId: string): SessionRecord | undefined {
    return this.db.prepare(
      `SELECT * FROM sessions WHERE task_id = ? ORDER BY started_at DESC LIMIT 1`
    ).get(taskId) as SessionRecord | undefined;
  }

  /** All session records for a task, newest first. Used by index-based pickers (sessionIndex). */
  listForTaskNewestFirst(taskId: string): SessionRecord[] {
    return this.db.prepare(
      `SELECT * FROM sessions WHERE task_id = ? ORDER BY started_at DESC`
    ).all(taskId) as SessionRecord[];
  }

  /** Every record of a task, newest first, with only the columns the completed task report reads. */
  listTaskReportRecords(taskId: string): TaskReportSessionRecord[] {
    return this.db.prepare(
      `SELECT id, session_type, isolated_swimlane_id, agent_session_id, permission_mode,
              started_at, suspended_at, exited_at, exit_code,
              total_cost_usd, total_input_tokens, total_output_tokens, total_duration_ms,
              model_id, model_display_name, applied_effort,
              tool_call_count, compaction_count, tool_breakdown
       FROM sessions WHERE task_id = ? ORDER BY started_at DESC, id DESC`
    ).all(taskId) as TaskReportSessionRecord[];
  }

  /**
   * Each distinct `cli_target` the given tasks' sessions ran under (stored JSON,
   * null left out). The task reap runs its in-distro pass in every WSL distro a
   * task's CLI ran in, which a session that ended before a restart still names.
   * Queried in chunks: the startup sweep passes every archived task, past
   * SQLite's limit on bound parameters.
   */
  listCliTargetsOfTasks(taskIds: readonly string[]): string[] {
    const targets = new Set<string>();
    for (let start = 0; start < taskIds.length; start += CLI_TARGET_QUERY_CHUNK) {
      const chunk = taskIds.slice(start, start + CLI_TARGET_QUERY_CHUNK);
      const rows = this.db.prepare(
        `SELECT DISTINCT cli_target FROM sessions WHERE cli_target IS NOT NULL AND task_id IN (${chunk.map(() => '?').join(', ')})`
      ).all(...chunk) as Array<{ cli_target: string }>;
      for (const row of rows) targets.add(row.cli_target);
    }
    return [...targets];
  }

  /**
   * The newest record of a task that names an agent conversation, with only
   * what reading that conversation's transcript needs. A newer record with no
   * `agent_session_id` (a spawn that never reported one) is passed over.
   */
  getLatestAgentSessionForTask(taskId: string): LatestAgentSessionRecord | undefined {
    return this.db.prepare(
      `SELECT session_type, agent_session_id, cwd, cli_target, transcript_path FROM sessions
       WHERE task_id = ? AND agent_session_id IS NOT NULL
       ORDER BY started_at DESC, id DESC LIMIT 1`
    ).get(taskId) as LatestAgentSessionRecord | undefined;
  }

  /**
   * Find the latest session record for a task, scoped to session_type AND the
   * isolated swimlane (null = the main session). This is the resume-decision
   * lookup: cross-agent (session_type) and cross-isolation mismatches are
   * structurally impossible. An isolated column resumes its own session while the
   * main session records stay untouched. Uses `IS ?` so a null param matches the
   * main-session rows (`isolated_swimlane_id IS NULL`).
   *
   * It passes over an exited row that names no conversation and that
   * Kangentic's own marks prove never ran one (`agent_never_ran_at`, or
   * `prompt_owed_swimlane_id` or `owed_messages`, which only a queued record
   * carries). Such a row is what a queued launch leaves when a move ends its wait
   * (`settleQueuedRecord`, `endKeptFreshStart`), and what a wrongly settled replay left on top of
   * a live conversation. Stopping at it started a fresh agent over a
   * conversation an older row still names. The skip reads `status` too, so a
   * caller that retires the answer never passes over a row still in use.
   *
   * A row with no id and no such mark is NOT passed over: it is an agent whose
   * id was never captured, and the task's newest work may be in it, so the
   * caller starts fresh as it always has.
   */
  getLatestForTaskByTypeAndIsolation(taskId: string, sessionType: string, isolatedSwimlaneId: string | null): SessionRecord | undefined {
    return this.db.prepare(
      `SELECT * FROM sessions
       WHERE task_id = ? AND session_type = ? AND isolated_swimlane_id IS ?
         AND NOT (status = 'exited' AND agent_session_id IS NULL
                  AND (agent_never_ran_at IS NOT NULL OR prompt_owed_swimlane_id IS NOT NULL OR owed_messages IS NOT NULL))
       ORDER BY started_at DESC LIMIT 1`
    ).get(taskId, sessionType, isolatedSwimlaneId) as SessionRecord | undefined;
  }

  /**
   * The task's isolated-column sessions that started at or after `sinceIso`,
   * oldest first: what ran while the task's main conversation was away (task
   * #952). A column re-entered after a send-back, and two isolated columns in a
   * row, are each one of them.
   */
  listIsolatedSince(taskId: string, sinceIso: string): IsolatedRunRecord[] {
    return this.db.prepare(
      `SELECT id, isolated_swimlane_id, agent_session_id, start_head_sha, started_at
       FROM sessions WHERE task_id = ? AND isolated_swimlane_id IS NOT NULL AND started_at >= ? ORDER BY started_at`
    ).all(taskId, sinceIso) as IsolatedRunRecord[];
  }

  /**
   * Every record on a session track except one, oldest first. A track is the
   * task plus its isolated swimlane (null = the main session), across agents:
   * the records a resumed session continues from. The excluded id is the live
   * record, whose stored tool columns are a snapshot of the live accumulator
   * and would otherwise count twice. `IS ?` matches a null swimlane.
   */
  listEarlierRunRecords(taskId: string, isolatedSwimlaneId: string | null, excludeRecordId: string): EarlierRunRecord[] {
    return this.db.prepare(
      `SELECT id, session_type, agent_session_id, cwd, started_at, tool_call_count, tool_breakdown, result_tokens_read_at, cli_target
       FROM sessions WHERE task_id = ? AND isolated_swimlane_id IS ? AND id != ? ORDER BY started_at`
    ).all(taskId, isolatedSwimlaneId, excludeRecordId) as EarlierRunRecord[];
  }

  /**
   * Whether a record that started before this one belongs to the same agent
   * conversation (`agent_session_id`), which makes this record a resume of it.
   * The CLI writes every run of a conversation to one transcript, so an agent
   * that cannot scope a transcript read by time counts those earlier runs'
   * calls too.
   */
  hasEarlierRecordOfConversation(recordId: string, agentSessionId: string): boolean {
    const row = this.db.prepare(
      `SELECT 1 AS found FROM sessions
       WHERE agent_session_id = ? AND id != ?
         AND started_at < (SELECT started_at FROM sessions WHERE id = ?)
       LIMIT 1`
    ).get(agentSessionId, recordId, recordId);
    return row !== undefined;
  }

  /** The stored tool totals of a track's earlier runs (see `listEarlierRunRecords`). */
  getEarlierRunToolTotals(taskId: string, isolatedSwimlaneId: string | null, excludeRecordId: string): ToolCallTotals {
    return sumRecordToolTotals(this.listEarlierRunRecords(taskId, isolatedSwimlaneId, excludeRecordId));
  }

  /**
   * Find a session record by either its Kangentic id or its agent_session_id.
   * Used by lookup paths that accept "any session identifier" - e.g. the
   * MCP get_transcript handler accepting either flavor of UUID. Picks the
   * most recent match if both columns happen to collide on the same id.
   */
  findByAnyId(sessionId: string): SessionRecord | undefined {
    return this.db.prepare(
      `SELECT * FROM sessions WHERE id = ? OR agent_session_id = ? ORDER BY started_at DESC LIMIT 1`
    ).get(sessionId, sessionId) as SessionRecord | undefined;
  }

  /**
   * Get task IDs whose latest session is a held pause: paused by the user or
   * by Kangentic, and waiting for the user to resume it (`isHeldPause`). For
   * the auto-spawn paths, which must not start such a task by themselves.
   */
  getHeldPausedTaskIds(): Set<string> {
    const placeholders = HELD_PAUSE_SOURCES.map(() => '?').join(', ');
    const rows = this.db.prepare(`
      SELECT s.task_id FROM sessions s
      INNER JOIN (
        SELECT task_id, MAX(started_at) as max_started_at
        FROM sessions GROUP BY task_id
      ) latest ON s.task_id = latest.task_id AND s.started_at = latest.max_started_at
      WHERE s.status = 'suspended' AND s.suspended_by IN (${placeholders})
    `).all(...HELD_PAUSE_SOURCES) as Array<{ task_id: string }>;
    return new Set(rows.map(r => r.task_id));
  }

  /** Get all distinct session record IDs (for stale directory cleanup). */
  listAllSessionIds(): string[] {
    const rows = this.db.prepare(
      `SELECT DISTINCT id FROM sessions`
    ).all() as Array<{ id: string }>;
    return rows.map(r => r.id);
  }

  /**
   * Update the metric columns for a session record with what its telemetry knows. No reading of usage keeps what the record holds: an agent taken back
   * from a host (#913) keeps its record, and this process has no usage for it until the agent next reports. Its
   * counts are restored at the take (`restoreRunTotals`), so they are written as read. Occupancy (`used_percentage`)
   * is the same: a take seeds the bar from it (`occupancySoFar`) until the agent reports again.
   */
  updateMetrics(id: string, metrics: SessionMetricsInput): void {
    this.db.prepare(`
      UPDATE sessions SET
        total_cost_usd = COALESCE(?, total_cost_usd),
        total_input_tokens = COALESCE(?, total_input_tokens),
        total_output_tokens = COALESCE(?, total_output_tokens),
        model_id = COALESCE(?, model_id),
        model_display_name = COALESCE(?, model_display_name),
        total_duration_ms = COALESCE(?, total_duration_ms),
        tool_call_count = ?,
        tool_breakdown = ?,
        compaction_count = ?,
        used_percentage = COALESCE(?, used_percentage)
      WHERE id = ?
    `).run(
      metrics.totalCostUsd,
      metrics.totalInputTokens,
      metrics.totalOutputTokens,
      metrics.modelId,
      metrics.modelDisplayName,
      metrics.totalDurationMs,
      metrics.toolCallCount,
      metrics.toolBreakdown,
      metrics.compactionCount,
      metrics.usedPercentage,
      id,
    );
  }

  /**
   * Record the model/effort the session was asked to run at. Called at
   * spawn/resume with the resolved spawn overrides; a model or effort change
   * on a live task session restarts it, so the respawn is what records the new
   * value. Only the provided field(s) are written. `null` means agent default /
   * no flag. `prepareInjectionPlan` diffs against this (behind the agent's own
   * reported effort, when it reports one).
   */
  updateAppliedSettings(id: string, applied: { model?: string | null; effort?: string | null }): void {
    const sets: string[] = [];
    const params: Array<string | null> = [];
    if (applied.model !== undefined) {
      sets.push('applied_model = ?');
      params.push(applied.model);
    }
    if (applied.effort !== undefined) {
      sets.push('applied_effort = ?');
      params.push(applied.effort);
    }
    if (sets.length === 0) return;
    params.push(id);
    this.db.prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE id = ?`).run(...params);
  }

  /**
   * Record the PTY grid the session now has, keyed by record id (which is the
   * PTY session id). Written from the session manager's grid events, so it
   * matches no row for a spawn announced before its record is inserted, and for
   * a Command Terminal session, which has no record; both are harmless no-ops.
   */
  updatePtyGrid(id: string, grid: { cols: number; rows: number }): void {
    this.db.prepare('UPDATE sessions SET last_pty_cols = ?, last_pty_rows = ? WHERE id = ?')
      .run(grid.cols, grid.rows, id);
  }

  /** Mark a fresh launch as never having started (`SessionRecord.launch_failed_at`). */
  markLaunchFailed(id: string): void {
    this.db.prepare('UPDATE sessions SET launch_failed_at = ? WHERE id = ?').run(new Date().toISOString(), id);
  }

  /** Mark a resume whose conversation is gone, by its CLI's word and its missing transcript (`SessionRecord.conversation_missing_at`). */
  markConversationMissing(id: string): void {
    this.db.prepare('UPDATE sessions SET conversation_missing_at = ? WHERE id = ?').run(new Date().toISOString(), id);
  }

  /** Record why this start never reached an agent (`SessionRecord.start_blocked_reason`). */
  setStartBlockedReason(id: string, reason: StartBlockedReason): void {
    this.db.prepare('UPDATE sessions SET start_blocked_reason = ? WHERE id = ?').run(reason, id);
  }

  /**
   * Override ONLY the cumulative token columns for a session record, with the
   * transcript-derived lifetime totals. Called fire-and-forget after the
   * snapshot capture (see `refineTranscriptTokens`): the live statusLine token
   * counts are a current-context snapshot, so the transcript is the
   * authoritative lifetime source on Claude Code 2.1.132+. Keyed by record id,
   * so it is safe to land after the session is removed from the manager.
   */
  updateTranscriptTokens(id: string, tokens: { totalInputTokens: number; totalOutputTokens: number }): void {
    this.db.prepare(
      'UPDATE sessions SET total_input_tokens = ?, total_output_tokens = ? WHERE id = ?',
    ).run(tokens.totalInputTokens, tokens.totalOutputTokens, id);
  }

  /**
   * Backfill the tool columns from the transcript-derived cumulative,
   * fire-and-forget after `captureSessionMetrics` (see
   * `refineTranscriptToolCounts` in `session-metrics.ts`). Two branches:
   *
   * - An EMPTY live count (NULL or 0) takes the transcript's count and rows
   *   outright. Count and breakdown are written together so
   *   `SUM(breakdown.callCount) == tool_call_count` stays consistent.
   * - A healthy live count is never overwritten: the live accumulator is
   *   higher fidelity when it worked (real durations + a separate interrupted
   *   tally). Only the transcript's `resultTokens` estimates are merged onto
   *   the live rows, matched by tool name, since the live hook events carry no
   *   token data at all.
   */
  updateTranscriptToolCounts(id: string, counts: { toolCallCount: number; toolBreakdown: PerToolStat[] }): void {
    const filled = this.db.prepare(
      `UPDATE sessions SET tool_call_count = ?, tool_breakdown = ?
       WHERE id = ? AND (tool_call_count IS NULL OR tool_call_count = 0)`,
    ).run(
      counts.toolCallCount,
      counts.toolBreakdown.length > 0 ? JSON.stringify(counts.toolBreakdown) : null,
      id,
    );
    if (filled.changes > 0) return;

    const resultTokensByTool: Record<string, number> = {};
    for (const stat of counts.toolBreakdown) {
      if (typeof stat.resultTokens === 'number') resultTokensByTool[stat.toolName] = stat.resultTokens;
    }
    this.mergeTranscriptResultTokens(id, resultTokensByTool);
  }

  /**
   * Put transcript-derived `resultTokens` estimates onto a record's stored
   * rows, matched by tool name. Counts, durations and every other field stay
   * as stored, and a tool with no stored row is dropped. Returns true when the
   * row changed.
   *
   * SETS each value, never adds to it. Two writers can reach the same record:
   * the run-end refine and the earlier-run Tokens fill
   * (`fillEarlierRunResultTokens`), both reading the same run's window, and
   * only setting keeps the second write from doubling the first.
   */
  mergeTranscriptResultTokens(id: string, resultTokensByTool: Record<string, number>): boolean {
    if (Object.keys(resultTokensByTool).length === 0) return false;
    const storedRows = this.readToolBreakdownForUpdate(id);
    if (!storedRows) return false;
    let changed = false;
    for (const storedRow of storedRows) {
      // Own keys only: a tool named like an Object.prototype member must not
      // read the inherited function.
      if (!Object.hasOwn(resultTokensByTool, storedRow.toolName)) continue;
      const resultTokens = resultTokensByTool[storedRow.toolName];
      if (typeof resultTokens === 'number' && storedRow.resultTokens !== resultTokens) {
        storedRow.resultTokens = resultTokens;
        changed = true;
      }
    }
    if (!changed) return false;
    this.db.prepare('UPDATE sessions SET tool_breakdown = ? WHERE id = ?').run(JSON.stringify(storedRows), id);
    return true;
  }

  /**
   * Record that a transcript read for this record's Tokens estimates answered
   * and left it nothing to keep, so the earlier-run fill does not read that
   * transcript again (see `SessionRecord.result_tokens_read_at`).
   */
  markResultTokensRead(id: string): void {
    this.db.prepare('UPDATE sessions SET result_tokens_read_at = ? WHERE id = ?').run(new Date().toISOString(), id);
  }

  /**
   * Ids of finished records (exited or suspended) that carry a stored
   * `tool_breakdown`: the rows the one-time duration repair replays. A running
   * record is still being measured and is left alone.
   */
  listToolBreakdownRecordIds(): string[] {
    const rows = this.db.prepare(
      `SELECT id FROM sessions
       WHERE tool_breakdown IS NOT NULL AND status IN ('exited', 'suspended')
       ORDER BY started_at`,
    ).all() as Array<{ id: string }>;
    return rows.map((row) => row.id);
  }

  /**
   * Replace a record's stored per-tool durations with ones replayed from its
   * own event log, for rows saved while tool events were paired by name.
   *
   * A row takes the replayed `totalDurationMs` and `waitedCount` only when the
   * replay saw the same calls (`callCount` and `interruptedCount` match), which
   * is what shows it replayed the same events; any other row keeps what it had.
   * The two travel together because the duration leaves out exactly the calls
   * the count names. Nothing else is touched: counts, `resultTokens` and every
   * other field stay as stored.
   * The current column is read here, at write time, so a value written since
   * the replay was computed is not lost. A stored array holding an entry the
   * shape guard rejects is left whole rather than rewritten without it.
   * Returns true when the row changed.
   */
  patchToolBreakdownDurations(id: string, replayed: PerToolStat[]): boolean {
    const stored = this.readToolBreakdownForUpdate(id);
    if (!stored) return false;
    const replayedByTool = new Map(replayed.map((stat) => [stat.toolName, stat]));
    let changed = false;
    for (const storedRow of stored) {
      const replayedRow = replayedByTool.get(storedRow.toolName);
      if (!replayedRow) continue;
      if (replayedRow.callCount !== storedRow.callCount || replayedRow.interruptedCount !== storedRow.interruptedCount) continue;
      if (replayedRow.totalDurationMs === storedRow.totalDurationMs && replayedRow.waitedCount === storedRow.waitedCount) continue;
      storedRow.totalDurationMs = replayedRow.totalDurationMs;
      if (replayedRow.waitedCount === undefined) delete storedRow.waitedCount;
      else storedRow.waitedCount = replayedRow.waitedCount;
      changed = true;
    }
    if (!changed) return false;
    this.db.prepare('UPDATE sessions SET tool_breakdown = ? WHERE id = ?').run(JSON.stringify(stored), id);
    return true;
  }

  /**
   * A record's stored `tool_breakdown`, read for a read-modify-write. Null when
   * the column is empty or unparseable, or holds an entry the shape guard
   * rejects: `parseToolBreakdown` drops such an entry, so a writer that wrote
   * its result back would delete it. Such a row is left whole instead.
   */
  private readToolBreakdownForUpdate(id: string): PerToolStat[] | null {
    const row = this.db.prepare('SELECT tool_breakdown FROM sessions WHERE id = ?')
      .get(id) as { tool_breakdown: string | null } | undefined;
    if (!row?.tool_breakdown) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(row.tool_breakdown);
    } catch {
      // report-ok: an unparseable tool_breakdown in a column only Kangentic writes is left
      // whole, never rewritten.
      return null;
    }
    if (!Array.isArray(parsed) || parsed.length === 0 || !parsed.every(isPerToolStat)) return null;
    return parsed as PerToolStat[];
  }

  /**
   * Update git diff stats for a single session record, unconditionally.
   * Superseded as the churn-write entry point by `setTaskGitStats` (which keeps
   * exactly one non-zero row per task lineage); kept as the low-level single-row
   * primitive, mirroring `UsageHistoryRepository.updateGitStats`.
   */
  updateGitStats(id: string, stats: { linesAdded: number; linesRemoved: number; filesChanged: number }): void {
    this.db.prepare(`
      UPDATE sessions SET lines_added = ?, lines_removed = ?, files_changed = ?
      WHERE id = ?
    `).run(stats.linesAdded, stats.linesRemoved, stats.filesChanged, id);
  }

  /**
   * Write git churn to exactly ONE row per task lineage: `canonicalRecordId`
   * gets the stats, every other record id in `recordIds` is zeroed. Mirrors
   * `UsageHistoryRepository.setTaskGitStats` for the `sessions` table. This
   * also fixes a latent over-count in `getSummaryForTask` / `listAllSummaries`,
   * which SUM `lines_added`/`lines_removed` across every record: once churn is
   * consolidated onto a single record, that SUM equals the branch's actual
   * churn instead of adding the same branch-cumulative number in more than
   * once across resume legs.
   *
   * Unlike `UsageHistoryRepository.setTaskGitStats`, this omits the
   * `changes === 0` guard on the canonical UPDATE: a task's `sessions` rows
   * always exist for every id in `recordIds` (they are read from
   * `listForTaskNewestFirst`) and are only ever deleted atomically as a whole
   * (`deleteByTaskId`), so the canonical UPDATE always matches a row.
   */
  setTaskGitStats(recordIds: string[], canonicalRecordId: string, stats: { linesAdded: number; linesRemoved: number; filesChanged: number }): void {
    const write = writeTransaction(this.db, (allRecordIds: string[], canonicalId: string) => {
      this.db.prepare(`
        UPDATE sessions SET lines_added = ?, lines_removed = ?, files_changed = ?
        WHERE id = ?
      `).run(stats.linesAdded, stats.linesRemoved, stats.filesChanged, canonicalId);

      const siblings = allRecordIds.filter((recordId) => recordId !== canonicalId);
      if (siblings.length === 0) return;
      const placeholders = siblings.map(() => '?').join(', ');
      this.db.prepare(`
        UPDATE sessions SET lines_added = 0, lines_removed = 0, files_changed = 0
        WHERE id IN (${placeholders})
      `).run(...siblings);
    });
    write(recordIds, canonicalRecordId);
  }

  /**
   * Get the LIFETIME session summary for a task, rolled up across every session
   * record so totals strictly increase as the task is worked across restarts.
   *
   * Each `--resume` is a fresh session row, and a row's cost, duration and
   * tokens are the CLI's CUMULATIVE reading for its whole conversation, not
   * that process's share. So they roll up per conversation lineage
   * (`COALESCE(agent_session_id, id)`), then add across lineages (a task's main
   * and isolated-column conversations are separate spend):
   *   - cost and duration take the lineage's MAX, its final cumulative. That
   *     equals the SUM of `usage_history`'s per-leg deltas for the lineage, and
   *     needs no join, so an older install with no usage rows still reads right;
   *   - tokens take the lineage's latest row that reported tokens, the
   *     transcript-derived cumulative `refineTranscriptTokens` writes (the
   *     statusLine counts are a current-context snapshot, not cumulative). A
   *     row with no tokens is no reading, so it never zeroes the lineage, and a
   *     task with no reading at all reads zero (`BOARD_TASK_FACTS_SQL`, which
   *     takes the same rows, reads null there);
   *   - tool calls and compactions are per-process counters and SUM across rows;
   *   - git churn is stored on one row per task (`setTaskGitStats` zeroes the
   *     others), so it is read from EVERY row, costed or not: lines SUM and
   *     files take the MAX;
   *   - the tool breakdown merges every costed row's per-tool stats by tool
   *     name, over the records the tool-call count sums, so the table adds up;
   *   - model and exit code come from the latest costed record, and the
   *     timeline spans the costed runs.
   */
  getSummaryForTask(taskId: string): SessionSummary | null {
    const row = this.selectSummaryRows(taskId)[0];
    if (!row) return null;
    return toSessionSummary(row, this.mergedToolBreakdownsByTask(taskId).get(taskId) ?? []);
  }

  /**
   * The summary roll-up in SQL, for one task or every task with a costed run.
   * See `getSummaryForTask` for what each field takes and why. One statement
   * either way, so the per-task and all-task summaries cannot drift apart.
   */
  private selectSummaryRows(taskId?: string): SummaryRow[] {
    const costedFilter = taskId === undefined ? '' : ' AND task_id = @taskId';
    const taskWhere = taskId === undefined ? '' : 'WHERE task_id = @taskId';
    const designSource = this.designTotalsSql(taskWhere);
    const statement = this.db.prepare(
      `WITH costed AS (
         SELECT id, task_id, agent_session_id, total_cost_usd, total_input_tokens,
                total_output_tokens, model_display_name, total_duration_ms, exit_code,
                started_at, exited_at, suspended_at, tool_call_count, compaction_count
         FROM sessions
         WHERE total_cost_usd IS NOT NULL${costedFilter}
       ),
       design_totals AS (
         ${designSource}
       ),
       -- A task whose only spend is its Design agent still gets a summary.
       summary_tasks AS (
         SELECT task_id FROM costed
         UNION
         SELECT task_id FROM design_totals
       ),
       lineage_totals AS (
         SELECT task_id,
                COALESCE(SUM(lineage_cost_usd), 0) AS total_cost_usd,
                COALESCE(SUM(lineage_duration_ms), 0) AS total_duration_ms
         FROM (
           SELECT task_id,
                  MAX(total_cost_usd) AS lineage_cost_usd,
                  MAX(total_duration_ms) AS lineage_duration_ms
           FROM costed
           GROUP BY task_id, COALESCE(agent_session_id, id)
         )
         GROUP BY task_id
       ),
       counters AS (
         SELECT task_id,
                COALESCE(SUM(tool_call_count), 0) AS total_tool_calls,
                COALESCE(SUM(compaction_count), 0) AS total_compactions,
                MIN(started_at) AS earliest_started_at,
                MAX(COALESCE(exited_at, suspended_at)) AS latest_ended_at
         FROM costed
         GROUP BY task_id
       ),
       churn AS (
         SELECT task_id,
                COALESCE(SUM(lines_added), 0) AS total_lines_added,
                COALESCE(SUM(lines_removed), 0) AS total_lines_removed,
                MAX(COALESCE(files_changed, 0)) AS max_files_changed
         FROM sessions
         ${taskWhere}
         GROUP BY task_id
       ),
       lineage_tokens AS (
         SELECT task_id,
                COALESCE(SUM(input_tokens), 0) AS total_input_tokens,
                COALESCE(SUM(output_tokens), 0) AS total_output_tokens
         FROM (
           SELECT task_id,
                  total_input_tokens AS input_tokens,
                  total_output_tokens AS output_tokens,
                  ROW_NUMBER() OVER (
                    PARTITION BY task_id, COALESCE(agent_session_id, id)
                    ORDER BY started_at DESC, id DESC
                  ) AS rn
           FROM costed
           -- A row with no tokens is no reading, not zero: the lineage keeps its last real one.
           WHERE total_input_tokens IS NOT NULL OR total_output_tokens IS NOT NULL
         )
         WHERE rn = 1
         GROUP BY task_id
       ),
       latest AS (
         SELECT task_id, agent_session_id, id AS record_id, model_display_name,
                exit_code,
                ROW_NUMBER() OVER (PARTITION BY task_id ORDER BY started_at DESC, id DESC) AS rn
         FROM costed
       )
       SELECT
         summary_tasks.task_id,
         t.created_at AS task_created_at,
         COALESCE(lineage_totals.total_cost_usd, 0) + COALESCE(design_totals.design_cost_usd, 0) AS total_cost_usd,
         COALESCE(design_totals.design_cost_usd, 0) AS design_agent_cost_usd,
         COALESCE(lineage_totals.total_duration_ms, 0) AS total_duration_ms,
         COALESCE(counters.total_tool_calls, 0) AS total_tool_calls,
         COALESCE(counters.total_compactions, 0) AS total_compactions,
         COALESCE(churn.total_lines_added, 0) AS total_lines_added,
         COALESCE(churn.total_lines_removed, 0) AS total_lines_removed,
         COALESCE(churn.max_files_changed, 0) AS max_files_changed,
         COALESCE(counters.earliest_started_at, design_totals.design_started_at) AS earliest_started_at,
         counters.latest_ended_at,
         COALESCE(lineage_tokens.total_input_tokens, 0) AS total_input_tokens,
         COALESCE(lineage_tokens.total_output_tokens, 0) AS total_output_tokens,
         latest.agent_session_id,
         COALESCE(latest.record_id, design_totals.design_session_id) AS record_id,
         latest.model_display_name,
         latest.exit_code
       FROM summary_tasks
       JOIN tasks t ON t.id = summary_tasks.task_id
       LEFT JOIN counters ON counters.task_id = summary_tasks.task_id
       LEFT JOIN lineage_totals ON lineage_totals.task_id = summary_tasks.task_id
       LEFT JOIN lineage_tokens ON lineage_tokens.task_id = summary_tasks.task_id
       LEFT JOIN latest ON latest.task_id = summary_tasks.task_id AND latest.rn = 1
       LEFT JOIN design_totals ON design_totals.task_id = summary_tasks.task_id
       LEFT JOIN churn ON churn.task_id = summary_tasks.task_id`
    );
    return (taskId === undefined ? statement.all() : statement.all({ taskId })) as SummaryRow[];
  }

  /**
   * The summary's `design_totals` source (#1453): each task's Design agent
   * spend. Its readings are cumulative per conversation, so each conversation's
   * highest reading, summed per task. The retrieval worker opens a database
   * without migrating it, so an older file has no table, and this source then
   * yields no rows and no Design cost.
   */
  private designTotalsSql(taskWhere: string): string {
    if (!tableExists(this.db, 'design_agent_usage')) {
      return 'SELECT NULL AS task_id, 0 AS design_cost_usd, NULL AS design_started_at, NULL AS design_session_id WHERE 0';
    }
    return `SELECT task_id,
                COALESCE(SUM(lineage_cost_usd), 0) AS design_cost_usd,
                MIN(lineage_started_at) AS design_started_at,
                MAX(lineage_session_id) AS design_session_id
         FROM (
           SELECT task_id,
                  MAX(cumulative_cost_usd) AS lineage_cost_usd,
                  MIN(session_started_at) AS lineage_started_at,
                  MAX(session_id) AS lineage_session_id
           FROM design_agent_usage
           ${taskWhere}
           GROUP BY task_id, COALESCE(conversation_id, session_id)
         )
         GROUP BY task_id`;
  }

  /**
   * Every costed record's per-tool rows merged by tool name, keyed by task:
   * the record set the summaries' `tool_call_count` sum covers, so each task's
   * table adds up to its count. One task's when `taskId` is given, else every
   * task's. Parsed in JS with the shared merge, so a malformed entry is dropped
   * the same way for both summaries.
   */
  private mergedToolBreakdownsByTask(taskId?: string): Map<string, PerToolStat[]> {
    const statement = this.db.prepare(
      `SELECT task_id, tool_breakdown FROM sessions
       WHERE total_cost_usd IS NOT NULL AND tool_breakdown IS NOT NULL${taskId === undefined ? '' : ' AND task_id = ?'}`
    );
    const breakdownRows = (taskId === undefined ? statement.all() : statement.all(taskId)) as Array<{ task_id: string; tool_breakdown: string }>;
    const breakdownsByTask = new Map<string, PerToolStat[][]>();
    for (const breakdownRow of breakdownRows) {
      const groups = breakdownsByTask.get(breakdownRow.task_id) ?? [];
      groups.push(parseToolBreakdown(breakdownRow.tool_breakdown));
      breakdownsByTask.set(breakdownRow.task_id, groups);
    }
    const mergedByTask = new Map<string, PerToolStat[]>();
    for (const [groupTaskId, groups] of breakdownsByTask) mergedByTask.set(groupTaskId, mergeToolBreakdowns(groups));
    return mergedByTask;
  }

  /**
   * Get summaries for all tasks that have metric data, keyed by task_id.
   *
   * The roll-up runs entirely in SQL (`selectSummaryRows` with no task filter,
   * the same statement `getSummaryForTask` runs for one task), so the
   * synchronous JS work is O(tasks), not O(historical session rows), and the two
   * summaries cannot disagree. The tool breakdown merges every costed row's
   * stats by tool name, in JS with the shared merge, so a malformed entry is
   * dropped exactly as getSummaryForTask drops it; that parse is O(rows with a
   * breakdown), which is why this runs in the retrieval worker.
   */
  listAllSummaries(): Record<string, SessionSummary> {
    const rows = this.selectSummaryRows();
    const mergedBreakdownsByTask = this.mergedToolBreakdownsByTask();
    const result: Record<string, SessionSummary> = {};
    for (const row of rows) {
      result[row.task_id] = toSessionSummary(row, mergedBreakdownsByTask.get(row.task_id) ?? []);
    }
    return result;
  }

}
