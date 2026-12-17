/**
 * Real-DB tests for SessionRepository.listAllSummaries (the Completed Tasks
 * dialog aggregation, now pushed into SQL).
 *
 * The strongest pin is PARITY: getSummaryForTask is the semantic oracle, and
 * listAllSummaries must deep-equal it for every task (both run one shared
 * statement). On top of that, a few absolute assertions pin the semantics both
 * methods share, so a bug present in both cannot hide:
 *   - per-lineage roll-up (COALESCE(agent_session_id, id)): cost and duration
 *     take the lineage's final cumulative (MAX), tokens its latest row, summed
 *     across lineages - a flat SUM would bill a resumed conversation twice;
 *   - git churn read from every row, costed or not;
 *   - MAX(files_changed) vs SUM for the other counters;
 *   - latest-record scalars (model, exit code);
 *   - the tool breakdown merged by tool name over every costed record;
 *   - MIN(started_at) / MAX(COALESCE(exited_at, suspended_at)) timeline;
 *   - sessions with NULL total_cost_usd are excluded entirely.
 *
 * Uses a real in-memory better-sqlite3 DB bootstrapped via runProjectMigrations
 * so the schema matches production exactly.
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import Database from 'better-sqlite3';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { SessionRepository } from '../../src/main/db/repositories/session-repository';
import { DesignAgentUsageRepository } from '../../src/main/db/repositories/design-agent-usage-repository';
import { assembleTaskReport } from '../../src/main/ipc/helpers/task-report-assemble';

interface SessionFixture {
  id: string;
  taskId: string;
  agentSessionId?: string | null;
  startedAt: string;
  exitedAt?: string | null;
  suspendedAt?: string | null;
  exitCode?: number | null;
  totalCostUsd?: number | null;
  totalInputTokens?: number | null;
  totalOutputTokens?: number | null;
  totalDurationMs?: number | null;
  toolCallCount?: number | null;
  linesAdded?: number | null;
  linesRemoved?: number | null;
  filesChanged?: number | null;
  toolBreakdown?: string | null;
  /** NOT NULL DEFAULT 0 in the schema, so unlike the metrics above it has no NULL case. */
  compactionCount?: number;
  modelDisplayName?: string | null;
}

describe('SessionRepository.listAllSummaries (real DB)', () => {
  let db: Database.Database;
  let repository: SessionRepository;

  function insertTask(taskId: string, createdAt: string): void {
    const swimlaneId = (db.prepare('SELECT id FROM swimlanes LIMIT 1').get() as { id: string }).id;
    db.prepare(`
      INSERT INTO tasks (id, title, swimlane_id, position, created_at, updated_at)
      VALUES (?, ?, ?, 0, ?, ?)
    `).run(taskId, `Task ${taskId}`, swimlaneId, createdAt, createdAt);
  }

  function insertSession(fixture: SessionFixture): void {
    db.prepare(`
      INSERT INTO sessions (
        id, task_id, session_type, agent_session_id, command, cwd, started_at,
        exited_at, suspended_at, exit_code, total_cost_usd, total_input_tokens,
        total_output_tokens, total_duration_ms, tool_call_count, lines_added,
        lines_removed, files_changed, tool_breakdown, compaction_count,
        model_display_name
      ) VALUES (?, ?, 'agent', ?, 'claude', '/mock/project', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      fixture.id,
      fixture.taskId,
      fixture.agentSessionId ?? null,
      fixture.startedAt,
      fixture.exitedAt ?? null,
      fixture.suspendedAt ?? null,
      fixture.exitCode ?? null,
      fixture.totalCostUsd ?? null,
      fixture.totalInputTokens ?? null,
      fixture.totalOutputTokens ?? null,
      fixture.totalDurationMs ?? null,
      fixture.toolCallCount ?? null,
      fixture.linesAdded ?? null,
      fixture.linesRemoved ?? null,
      fixture.filesChanged ?? null,
      fixture.toolBreakdown ?? null,
      fixture.compactionCount ?? 0,
      fixture.modelDisplayName ?? null,
    );
  }

  beforeEach(() => {
    db = new Database(':memory:');
    runProjectMigrations(db);
    repository = new SessionRepository(db);
  });

  afterEach(() => {
    db?.close();
  });

  /**
   * Seeds the shared multi-task fixture:
   * - task-resumed: one lineage resumed across two records (shared
   *   agent_session_id) plus an isolated-swimlane lineage, mixed NULL metrics.
   * - task-single: one record with no agent_session_id (lineage falls back to
   *   the record id) and a suspended (never exited) end.
   * - task-uncosted: only a NULL-cost session (excluded everywhere).
   */
  function seedFixture(): void {
    insertTask('task-resumed', '2026-01-01T08:00:00.000Z');
    insertTask('task-single', '2026-01-02T08:00:00.000Z');
    insertTask('task-uncosted', '2026-01-03T08:00:00.000Z');

    // Lineage A, older record: stale cumulative tokens that MUST NOT count.
    insertSession({
      id: 'record-a1',
      taskId: 'task-resumed',
      agentSessionId: 'lineage-a',
      startedAt: '2026-01-01T09:00:00.000Z',
      exitedAt: '2026-01-01T10:00:00.000Z',
      exitCode: 0,
      totalCostUsd: 1.25,
      totalInputTokens: 1000,
      totalOutputTokens: 100,
      totalDurationMs: 60_000,
      toolCallCount: 5,
      linesAdded: 10,
      linesRemoved: 2,
      filesChanged: 3,
      toolBreakdown: JSON.stringify([
        { toolName: 'Bash', callCount: 2, totalDurationMs: 500, interruptedCount: 0 },
      ]),
      compactionCount: 1,
      modelDisplayName: 'Old Model',
    });
    // Lineage A, resumed (latest for the lineage AND the task): its cumulative
    // tokens supersede record-a1's; its scalars win for the whole task.
    insertSession({
      id: 'record-a2',
      taskId: 'task-resumed',
      agentSessionId: 'lineage-a',
      startedAt: '2026-01-01T11:00:00.000Z',
      exitedAt: '2026-01-01T12:30:00.000Z',
      exitCode: 1,
      totalCostUsd: 2.5,
      totalInputTokens: 5000,
      totalOutputTokens: 700,
      totalDurationMs: 90_000,
      toolCallCount: 8,
      linesAdded: 20,
      linesRemoved: 4,
      filesChanged: 7,
      toolBreakdown: JSON.stringify([
        { toolName: 'Edit', callCount: 4, totalDurationMs: 900, interruptedCount: 1 },
      ]),
      compactionCount: 0,
      modelDisplayName: 'Latest Model',
    });
    // Lineage B (isolated-swimlane session): additive tokens, NULL metrics
    // exercise the ?? 0 / SUM-ignores-NULL equivalence.
    insertSession({
      id: 'record-b1',
      taskId: 'task-resumed',
      agentSessionId: 'lineage-b',
      startedAt: '2026-01-01T10:15:00.000Z',
      suspendedAt: '2026-01-01T10:45:00.000Z',
      totalCostUsd: 0.75,
      totalInputTokens: 300,
      totalOutputTokens: 30,
      totalDurationMs: null,
      toolCallCount: null,
      linesAdded: null,
      linesRemoved: null,
      filesChanged: null,
    });

    insertSession({
      id: 'record-single',
      taskId: 'task-single',
      agentSessionId: null,
      startedAt: '2026-01-02T09:00:00.000Z',
      suspendedAt: '2026-01-02T09:30:00.000Z',
      exitCode: null,
      totalCostUsd: 0.1,
      totalInputTokens: 42,
      totalOutputTokens: 7,
      totalDurationMs: 1000,
      toolCallCount: 1,
      linesAdded: 1,
      linesRemoved: 0,
      filesChanged: 1,
      compactionCount: 0,
      modelDisplayName: 'Solo Model',
    });

    // Never finalized with cost: invisible to summaries.
    insertSession({
      id: 'record-uncosted',
      taskId: 'task-uncosted',
      agentSessionId: 'lineage-c',
      startedAt: '2026-01-03T09:00:00.000Z',
      totalCostUsd: null,
      totalInputTokens: 999,
      totalOutputTokens: 999,
    });
  }

  it('deep-equals getSummaryForTask for every task (parity with the per-task oracle)', () => {
    seedFixture();
    const summaries = repository.listAllSummaries();

    expect(Object.keys(summaries).sort()).toEqual(['task-resumed', 'task-single']);
    for (const taskId of Object.keys(summaries)) {
      expect(summaries[taskId]).toEqual(repository.getSummaryForTask(taskId));
    }
    expect(repository.getSummaryForTask('task-uncosted')).toBeNull();
  });

  it('dedups tokens per session lineage and sums across lineages', () => {
    seedFixture();
    const summary = repository.listAllSummaries()['task-resumed'];

    // Lineage A contributes only record-a2 (its latest); lineage B adds on top.
    expect(summary.totalInputTokens).toBe(5000 + 300);
    expect(summary.totalOutputTokens).toBe(700 + 30);
    // Cost and duration are each conversation's cumulative, so a lineage
    // counts its final (MAX) reading once: record-a2 already includes
    // record-a1's spend. Summing the two would bill lineage A twice.
    expect(summary.totalCostUsd).toBeCloseTo(2.5 + 0.75, 10);
    expect(summary.durationMs).toBe(90_000);
    // Tool calls, lines and compactions are per-process counters and SUM.
    expect(summary.toolCallCount).toBe(5 + 8);
    expect(summary.linesAdded).toBe(10 + 20);
    expect(summary.linesRemoved).toBe(2 + 4);
    expect(summary.compactionCount).toBe(1 + 0);
    // files_changed is MAX, not SUM (branch-cumulative snapshot).
    expect(summary.filesChanged).toBe(7);
  });

  it('takes scalars from the latest record and spans the full timeline', () => {
    seedFixture();
    const summary = repository.listAllSummaries()['task-resumed'];

    expect(summary.sessionId).toBe('lineage-a');
    expect(summary.modelDisplayName).toBe('Latest Model');
    expect(summary.exitCode).toBe(1);
    // Every run's rows. A resume is a new record, and the table must add up
    // across the same records toolCallCount sums.
    expect(summary.toolBreakdown).toEqual([
      { toolName: 'Edit', callCount: 4, totalDurationMs: 900, interruptedCount: 1 },
      { toolName: 'Bash', callCount: 2, totalDurationMs: 500, interruptedCount: 0 },
    ]);
    expect(summary.taskCreatedAt).toBe('2026-01-01T08:00:00.000Z');
    expect(summary.startedAt).toBe('2026-01-01T09:00:00.000Z');
    // Latest end across the task: record-a2 exited later than record-b1
    // suspended; suspended_at stands in for exited_at when a run never exited.
    expect(summary.exitedAt).toBe('2026-01-01T12:30:00.000Z');
  });

  it('falls back to the record id as the lineage key and session id when agent_session_id is NULL', () => {
    seedFixture();
    const summary = repository.listAllSummaries()['task-single'];

    expect(summary.sessionId).toBe('record-single');
    expect(summary.totalInputTokens).toBe(42);
    expect(summary.totalOutputTokens).toBe(7);
    // A suspended-only session still closes the timeline.
    expect(summary.exitedAt).toBe('2026-01-02T09:30:00.000Z');
    expect(summary.exitCode).toBeNull();
    expect(summary.toolBreakdown).toEqual([]);
  });

  it('merges the breakdown over exactly the records the tool-call count sums', () => {
    insertTask('task-mixed', '2026-01-06T08:00:00.000Z');
    insertSession({
      id: 'record-costed',
      taskId: 'task-mixed',
      startedAt: '2026-01-06T09:00:00.000Z',
      totalCostUsd: 0.5,
      toolCallCount: 3,
      toolBreakdown: JSON.stringify([{ toolName: 'Read', callCount: 3, totalDurationMs: 30, interruptedCount: 0 }]),
    });
    // No cost, so the count leaves it out; the table must too, or it would not
    // add up to the count it sits under.
    insertSession({
      id: 'record-uncosted-with-tools',
      taskId: 'task-mixed',
      startedAt: '2026-01-06T10:00:00.000Z',
      totalCostUsd: null,
      toolCallCount: 50,
      toolBreakdown: JSON.stringify([{ toolName: 'Read', callCount: 50, totalDurationMs: 500, interruptedCount: 0 }]),
    });

    const summary = repository.listAllSummaries()['task-mixed'];

    expect(summary.toolCallCount).toBe(3);
    expect(summary.toolBreakdown).toEqual([{ toolName: 'Read', callCount: 3, totalDurationMs: 30, interruptedCount: 0 }]);
    expect(summary).toEqual(repository.getSummaryForTask('task-mixed'));
  });

  it('matches the per-leg usage deltas: a three-leg lineage plus an isolated lineage', () => {
    insertTask('task-legs', '2026-01-07T08:00:00.000Z');
    // Three --resume legs of one conversation, each row the CLI's cumulative
    // reading at that leg's end, plus an isolated column's own conversation.
    const legs = [
      { id: 'leg-1', at: '2026-01-07T09:00:00.000Z', cost: 1.85, durationMs: 722_000 },
      { id: 'leg-2', at: '2026-01-07T10:00:00.000Z', cost: 26.04, durationMs: 4_622_000 },
      { id: 'leg-3', at: '2026-01-07T12:00:00.000Z', cost: 30.84, durationMs: 5_629_000 },
    ];
    for (const leg of legs) {
      insertSession({ id: leg.id, taskId: 'task-legs', agentSessionId: 'main', startedAt: leg.at, totalCostUsd: leg.cost, totalDurationMs: leg.durationMs });
    }
    insertSession({ id: 'review', taskId: 'task-legs', agentSessionId: 'review', startedAt: '2026-01-07T11:00:00.000Z', totalCostUsd: 16.74, totalDurationMs: 1_415_000 });

    // The SUM of each lineage's per-leg deltas is its last cumulative.
    const legDeltaCost = (1.85 - 0) + (26.04 - 1.85) + (30.84 - 26.04) + 16.74;
    const summary = repository.getSummaryForTask('task-legs');

    expect(summary?.totalCostUsd).toBeCloseTo(legDeltaCost, 10);
    expect(summary?.totalCostUsd).toBeCloseTo(47.58, 10);
    expect(summary?.durationMs).toBe(5_629_000 + 1_415_000);
    expect(repository.listAllSummaries()['task-legs']).toEqual(summary);
  });

  it('reads git churn from every row, including one with no cost', () => {
    insertTask('task-churn', '2026-01-08T08:00:00.000Z');
    insertSession({ id: 'costed-run', taskId: 'task-churn', startedAt: '2026-01-08T09:00:00.000Z', totalCostUsd: 0.4 });
    // The capture landed on a row whose run never reported usage.
    insertSession({ id: 'uncosted-run', taskId: 'task-churn', startedAt: '2026-01-08T10:00:00.000Z', totalCostUsd: null, linesAdded: 789, linesRemoved: 103, filesChanged: 13 });

    const summary = repository.getSummaryForTask('task-churn');

    expect(summary?.linesAdded).toBe(789);
    expect(summary?.linesRemoved).toBe(103);
    expect(summary?.filesChanged).toBe(13);
    expect(repository.listAllSummaries()['task-churn']).toEqual(summary);
  });

  it('returns an empty record when no session has cost data', () => {
    insertTask('task-empty', '2026-01-05T08:00:00.000Z');
    insertSession({
      id: 'record-empty',
      taskId: 'task-empty',
      startedAt: '2026-01-05T09:00:00.000Z',
      totalCostUsd: null,
    });

    expect(repository.listAllSummaries()).toEqual({});
  });

  describe('Design agent spend (#1453)', () => {
    function insertDesignReading(sessionId: string, taskId: string, conversationId: string | null, costUsd: number, startedAt: string): void {
      db.prepare(`
        INSERT INTO design_agent_usage (
          session_id, task_id, conversation_id, agent, model_id, model_display_name, effort,
          session_started_at, recorded_at, cumulative_cost_usd, cumulative_duration_ms,
          context_input_tokens, context_output_tokens, tool_call_count, compaction_count
        ) VALUES (?, ?, ?, 'claude', 'claude-opus-5-5', 'Opus 5.5', 'high', ?, ?, ?, 1000, 10, 5, 3, 0)
      `).run(sessionId, taskId, conversationId, startedAt, startedAt, costUsd);
    }

    it('adds each Design conversation\'s highest reading to the task cost, and nothing else', () => {
      insertTask('task-design', '2026-01-06T08:00:00.000Z');
      insertSession({ id: 'record-main', taskId: 'task-design', agentSessionId: 'main', startedAt: '2026-01-06T09:00:00.000Z', totalCostUsd: 1.02, toolCallCount: 7, totalInputTokens: 100, totalOutputTokens: 20 });
      // One Design conversation resumed across two PTY sessions, and a second one.
      insertDesignReading('pty-1', 'task-design', 'design-a', 6, '2026-01-06T08:30:00.000Z');
      insertDesignReading('pty-2', 'task-design', 'design-a', 10, '2026-01-06T08:40:00.000Z');
      insertDesignReading('pty-3', 'task-design', null, 0.04, '2026-01-06T08:50:00.000Z');

      const summary = repository.getSummaryForTask('task-design');
      expect(summary?.designAgentCostUsd).toBeCloseTo(10.04, 6);
      expect(summary?.totalCostUsd).toBeCloseTo(11.06, 6);
      // Tokens and tool calls stay the task agent's own.
      expect(summary?.toolCallCount).toBe(7);
      expect(summary?.totalInputTokens).toBe(100);
      expect(repository.listAllSummaries()['task-design']).toEqual(summary);
    });

    it('gives a task whose only spend is its Design agent a summary', () => {
      insertTask('task-design-only', '2026-01-07T08:00:00.000Z');
      insertDesignReading('pty-only', 'task-design-only', 'design-b', 2.5, '2026-01-07T09:00:00.000Z');

      const summary = repository.getSummaryForTask('task-design-only');
      expect(summary).toMatchObject({
        totalCostUsd: 2.5,
        designAgentCostUsd: 2.5,
        toolCallCount: 0,
        totalInputTokens: 0,
        startedAt: '2026-01-07T09:00:00.000Z',
        exitedAt: null,
        sessionId: 'pty-only',
      });
      expect(repository.listAllSummaries()['task-design-only']).toEqual(summary);
    });

    it('splits by agent into costs that add up to the summary: resumed main, isolated and resumed Design', () => {
      insertTask('task-split', '2026-01-08T08:00:00.000Z');
      // Main resumed across two records, each a cumulative reading of one conversation.
      insertSession({ id: 'main-1', taskId: 'task-split', agentSessionId: 'main', startedAt: '2026-01-08T09:00:00.000Z', suspendedAt: '2026-01-08T09:30:00.000Z', totalCostUsd: 0.4, totalDurationMs: 60_000, toolCallCount: 3 });
      insertSession({ id: 'main-2', taskId: 'task-split', agentSessionId: 'main', startedAt: '2026-01-08T10:00:00.000Z', exitedAt: '2026-01-08T10:30:00.000Z', totalCostUsd: 1.02, totalDurationMs: 120_000, toolCallCount: 4 });
      insertSession({ id: 'review-1', taskId: 'task-split', agentSessionId: 'review', startedAt: '2026-01-08T09:40:00.000Z', suspendedAt: '2026-01-08T09:50:00.000Z', totalCostUsd: 0.08, totalDurationMs: 30_000, toolCallCount: 2 });
      const reviewLane = (db.prepare('SELECT id FROM swimlanes LIMIT 1').get() as { id: string }).id;
      db.prepare('UPDATE sessions SET isolated_swimlane_id = ? WHERE id = ?').run(reviewLane, 'review-1');
      insertDesignReading('pty-a', 'task-split', 'design-a', 4, '2026-01-08T08:30:00.000Z');
      insertDesignReading('pty-b', 'task-split', 'design-a', 10.04, '2026-01-08T08:40:00.000Z');

      const summary = repository.getSummaryForTask('task-split');
      const report = assembleTaskReport({
        sessions: repository.listTaskReportRecords('task-split'),
        swimlanes: [],
        moves: [],
        summary,
        automationRuns: [],
        conditionsByAutomationId: new Map(),
        backgroundCalls: [],
        ledger: null,
        designAgentUsage: new DesignAgentUsageRepository(db).listForTask('task-split'),
        knowledge: null,
        summaryState: { kind: 'pending' },
        nowMs: Date.parse('2026-01-09T00:00:00.000Z'),
      });

      expect(report.agents.map((agent) => [agent.kind, agent.costUsd])).toEqual([
        ['main', expect.closeTo(1.02, 6)],
        ['isolated', expect.closeTo(0.08, 6)],
        ['design', expect.closeTo(10.04, 6)],
      ]);
      const agentsSum = report.agents.reduce((sum, agent) => sum + (agent.costUsd ?? 0), 0);
      expect(agentsSum).toBeCloseTo(summary?.totalCostUsd ?? 0, 6);
      expect(report.totals.agents.costUsd).toBeCloseTo(summary?.totalCostUsd ?? 0, 6);
      expect(report.agents.find((agent) => agent.kind === 'design')?.costUsd).toBeCloseTo(summary?.designAgentCostUsd ?? 0, 6);
    });

    it('reads no Design cost from a database without the ledger table', () => {
      seedFixture();
      const before = repository.listAllSummaries();
      db.exec('DROP TABLE design_agent_usage');
      const after = repository.listAllSummaries();
      expect(after).toEqual(before);
      for (const summary of Object.values(after)) expect(summary.designAgentCostUsd).toBe(0);
    });
  });
});
