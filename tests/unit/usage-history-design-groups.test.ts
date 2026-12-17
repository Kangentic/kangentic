/**
 * Red-green coverage for the Design agent ledger (#1453): the grouped read
 * (`UsageHistoryRepository.listDesignAgentGroups`) and the open-time backfill
 * (`backfillDesignAgentLedger`, run inside `runProjectMigrations`). Real
 * in-memory SQLite, migrated the way a project database is.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { UsageHistoryRepository } from '../../src/main/db/repositories/usage-history-repository';

const SINCE_ISO = '2026-02-01T00:00:00.000Z';
const UNTIL_ISO = '2026-03-01T00:00:00.000Z';
const SINCE_MS = Date.parse(SINCE_ISO);
const UNTIL_MS = Date.parse(UNTIL_ISO);
const INSIDE_ISO = '2026-02-10T00:00:00.000Z';
const INSIDE_MS = Date.parse(INSIDE_ISO);

describe('Design agent ledger', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    runProjectMigrations(db);
  });

  afterEach(() => {
    db?.close();
  });

  function insertLedgerRow(
    sessionId: string,
    options: { effort?: string; startedAt?: string; costUsd?: number; conversationId?: string | null; cumulativeCostUsd?: number | null } = {},
  ): void {
    db.prepare(`
      INSERT INTO usage_history (
        id, session_record_id, recorded_at, session_started_at, session_type,
        total_cost_usd, tool_call_count, model_id, model_display_name, agent, effort,
        conversation_id, cumulative_cost_usd
      ) VALUES (?, ?, ?, ?, NULL, ?, 2, 'claude-opus-5-5', 'Opus 5.5', 'claude', ?, ?, ?)
    `).run(
      `ledger-${sessionId}`,
      sessionId,
      options.startedAt ?? INSIDE_ISO,
      options.startedAt ?? INSIDE_ISO,
      options.costUsd ?? 1,
      options.effort ?? 'high',
      options.conversationId ?? null,
      options.cumulativeCostUsd ?? null,
    );
  }

  function insertDesignRow(sessionId: string): void {
    db.prepare(`
      INSERT INTO design_agent_usage (
        session_id, task_id, conversation_id, agent, model_id, model_display_name, effort,
        session_started_at, recorded_at, cumulative_cost_usd, cumulative_duration_ms,
        context_input_tokens, context_output_tokens, tool_call_count, compaction_count
      ) VALUES (?, 'task-1', ?, 'claude', 'claude-opus-5-5', 'Opus 5.5', 'high', ?, ?, 1, 1000, 1, 1, 2, 0)
    `).run(sessionId, `conversation-${sessionId}`, INSIDE_ISO, INSIDE_ISO);
  }

  function insertTurn(turnUuid: string, sessionId: string, timestampMs: number, inputTokens: number, outputTokens: number, subagentId: string | null = null): void {
    db.prepare(`
      INSERT INTO conversation_turn_usage (turn_uuid, session_id, ts, input_tokens, output_tokens, recorded_at, subagent_id)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(turnUuid, sessionId, timestampMs, inputTokens, outputTokens, INSIDE_ISO, subagentId);
  }

  describe('listDesignAgentGroups', () => {
    it('counts only main-thread turns inside the window, and only of Design sessions', () => {
      const repository = new UsageHistoryRepository(db);
      insertLedgerRow('design-1');
      insertDesignRow('design-1');
      insertLedgerRow('task-agent-1');
      insertTurn('t-main', 'design-1', INSIDE_MS, 100, 10);
      insertTurn('t-subagent', 'design-1', INSIDE_MS, 1000, 1000, 'sub-1');
      insertTurn('t-before', 'design-1', SINCE_MS - 1, 2000, 2000);
      insertTurn('t-at-until', 'design-1', UNTIL_MS, 4000, 4000);
      insertTurn('t-other-session', 'task-agent-1', INSIDE_MS, 8000, 8000);

      const groups = repository.listDesignAgentGroups(SINCE_ISO, UNTIL_ISO, SINCE_MS, UNTIL_MS);

      expect(groups).toHaveLength(1);
      expect(groups[0]).toMatchObject({ inputTokens: 100, outputTokens: 10, sessionCount: 1 });
    });

    it('leaves out a ledger row that is not a Design session', () => {
      const repository = new UsageHistoryRepository(db);
      insertLedgerRow('task-agent-only');
      insertTurn('t-1', 'task-agent-only', INSIDE_MS, 50, 5);

      expect(repository.listDesignAgentGroups(SINCE_ISO, UNTIL_ISO, SINCE_MS, UNTIL_MS)).toEqual([]);
    });

    it('makes one group per effort for the same agent and model', () => {
      const repository = new UsageHistoryRepository(db);
      insertLedgerRow('design-high', { effort: 'high', costUsd: 1 });
      insertDesignRow('design-high');
      insertLedgerRow('design-low', { effort: 'low', costUsd: 2 });
      insertDesignRow('design-low');

      const groups = repository.listDesignAgentGroups(SINCE_ISO, UNTIL_ISO, SINCE_MS, UNTIL_MS);

      expect(groups.map((group) => [group.effort, group.costUsd]).sort()).toEqual([['high', 1], ['low', 2]]);
    });

    it('returns an empty list, without throwing, when design_agent_usage does not exist', () => {
      const repository = new UsageHistoryRepository(db);
      db.exec('DROP TABLE design_agent_usage');

      expect(repository.listDesignAgentGroups(null, null, null, null)).toEqual([]);
    });
  });

  describe('backfillDesignAgentLedger through runProjectMigrations', () => {
    function insertDesignLeg(sessionId: string, conversationId: string | null, cumulativeCostUsd: number, startedAt: string): void {
      db.prepare(`
        INSERT INTO design_agent_usage (
          session_id, task_id, conversation_id, agent, model_id, model_display_name, effort,
          session_started_at, recorded_at, cumulative_cost_usd, cumulative_duration_ms,
          context_input_tokens, context_output_tokens, tool_call_count, compaction_count
        ) VALUES (?, 'task-1', ?, 'claude', 'claude-opus-5-5', 'Opus 5.5', 'high', ?, ?, ?, 1000, 1, 1, 2, 0)
      `).run(sessionId, conversationId, startedAt, startedAt, cumulativeCostUsd);
    }

    function ledgerRows(): Array<Record<string, unknown>> {
      return db.prepare('SELECT * FROM usage_history ORDER BY session_record_id').all() as Array<Record<string, unknown>>;
    }

    it('inserts only the missing leg of a lineage, with its own share of the cost, and is idempotent', () => {
      const earlierStart = '2026-02-10T00:00:00.000Z';
      const laterStart = '2026-02-11T00:00:00.000Z';
      insertDesignLeg('leg-1', 'conversation-a', 4, earlierStart);
      insertDesignLeg('leg-2', 'conversation-a', 10, laterStart);
      // Leg 1 was already booked by the capture, with its cumulative reading.
      insertLedgerRow('leg-1', { startedAt: earlierStart, costUsd: 4, conversationId: 'conversation-a', cumulativeCostUsd: 4 });

      runProjectMigrations(db);

      const afterFirst = ledgerRows();
      expect(afterFirst.map((row) => row.session_record_id)).toEqual(['leg-1', 'leg-2']);
      expect(afterFirst[0].id).toBe('ledger-leg-1');
      expect(afterFirst[0].total_cost_usd).toBeCloseTo(4, 6);
      expect(afterFirst[1].total_cost_usd).toBeCloseTo(6, 6);
      expect(afterFirst[1].cumulative_cost_usd).toBeCloseTo(10, 6);
      expect(afterFirst[1].session_type).toBeNull();

      runProjectMigrations(db);

      expect(ledgerRows()).toEqual(afterFirst);
    });

    it('never copies a Design row with no conversation', () => {
      insertDesignLeg('no-conversation', null, 3, INSIDE_ISO);

      runProjectMigrations(db);

      expect(ledgerRows()).toEqual([]);
    });
  });
});
