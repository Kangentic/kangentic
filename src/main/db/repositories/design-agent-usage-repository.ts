import type Database from 'better-sqlite3';

/** What one Design agent session spent, as its CLI last reported it. */
export interface DesignAgentUsageRow {
  /** The PTY session id: a Design agent has no `sessions` row. */
  sessionId: string;
  /** The task it draws for. */
  taskId: string;
  /** The agent's own conversation id, which a resumed session shares with the one before it. */
  conversationId: string | null;
  agent: string | null;
  modelId: string | null;
  modelDisplayName: string | null;
  /** The status line's effort, else the one it was started with. Null is the CLI's own level. */
  effort: string | null;
  sessionStartedAt: string;
  recordedAt: string;
  /**
   * The CLI's running cost for the whole conversation, not this session's
   * share: a resumed session starts from where the last one ended.
   */
  cumulativeCostUsd: number;
  /** The CLI's running duration for the conversation. See `cumulativeCostUsd`. */
  cumulativeDurationMs: number | null;
  /** The context window at the last capture, not tokens consumed. */
  contextInputTokens: number;
  contextOutputTokens: number;
  toolCallCount: number;
  compactionCount: number;
}

export type RecordDesignAgentUsageInput = Omit<DesignAgentUsageRow, 'recordedAt'>;

interface StoredRow {
  session_id: string;
  task_id: string;
  conversation_id: string | null;
  agent: string | null;
  model_id: string | null;
  model_display_name: string | null;
  effort: string | null;
  session_started_at: string;
  recorded_at: string;
  cumulative_cost_usd: number;
  cumulative_duration_ms: number | null;
  context_input_tokens: number;
  context_output_tokens: number;
  tool_call_count: number;
  compaction_count: number;
}

/**
 * What each Design agent session spent (#1449). A Design agent has no
 * `sessions` row, so these rows are where its spend lives: the task summary
 * and report read them, and each capture also writes the session's leg to
 * `usage_history` for the Usage page (#1453).
 */
export class DesignAgentUsageRepository {
  constructor(private db: Database.Database) {}

  /**
   * Write a session's latest readings. Every capture point calls it, so it
   * upserts. A value the CLI stopped reporting keeps the one already stored.
   */
  record(input: RecordDesignAgentUsageInput, now: Date = new Date()): void {
    this.db.prepare(`
      INSERT INTO design_agent_usage (
        session_id, task_id, conversation_id, agent, model_id, model_display_name, effort,
        session_started_at, recorded_at, cumulative_cost_usd, cumulative_duration_ms,
        context_input_tokens, context_output_tokens, tool_call_count, compaction_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        conversation_id = COALESCE(excluded.conversation_id, design_agent_usage.conversation_id),
        agent = COALESCE(excluded.agent, design_agent_usage.agent),
        model_id = COALESCE(excluded.model_id, design_agent_usage.model_id),
        model_display_name = COALESCE(excluded.model_display_name, design_agent_usage.model_display_name),
        effort = COALESCE(excluded.effort, design_agent_usage.effort),
        recorded_at = excluded.recorded_at,
        cumulative_cost_usd = excluded.cumulative_cost_usd,
        cumulative_duration_ms = COALESCE(excluded.cumulative_duration_ms, design_agent_usage.cumulative_duration_ms),
        context_input_tokens = excluded.context_input_tokens,
        context_output_tokens = excluded.context_output_tokens,
        tool_call_count = excluded.tool_call_count,
        compaction_count = excluded.compaction_count
    `).run(
      input.sessionId,
      input.taskId,
      input.conversationId,
      input.agent,
      input.modelId,
      input.modelDisplayName,
      input.effort,
      input.sessionStartedAt,
      now.toISOString(),
      input.cumulativeCostUsd,
      input.cumulativeDurationMs,
      input.contextInputTokens,
      input.contextOutputTokens,
      input.toolCallCount,
      input.compactionCount,
    );
  }

  /** The task a session drew for, by its session id or its conversation id. */
  taskOfSession(anyId: string): string | undefined {
    const row = this.db
      .prepare('SELECT task_id FROM design_agent_usage WHERE session_id = ? OR conversation_id = ? ORDER BY session_started_at DESC LIMIT 1')
      .get(anyId, anyId) as { task_id: string } | undefined;
    return row?.task_id;
  }

  /** A task's Design agent sessions, oldest first. */
  listForTask(taskId: string): DesignAgentUsageRow[] {
    const rows = this.db
      .prepare('SELECT * FROM design_agent_usage WHERE task_id = ? ORDER BY session_started_at, session_id')
      .all(taskId) as StoredRow[];
    return rows.map((row) => ({
      sessionId: row.session_id,
      taskId: row.task_id,
      conversationId: row.conversation_id,
      agent: row.agent,
      modelId: row.model_id,
      modelDisplayName: row.model_display_name,
      effort: row.effort,
      sessionStartedAt: row.session_started_at,
      recordedAt: row.recorded_at,
      cumulativeCostUsd: row.cumulative_cost_usd,
      cumulativeDurationMs: row.cumulative_duration_ms,
      contextInputTokens: row.context_input_tokens,
      contextOutputTokens: row.context_output_tokens,
      toolCallCount: row.tool_call_count,
      compactionCount: row.compaction_count,
    }));
  }
}
