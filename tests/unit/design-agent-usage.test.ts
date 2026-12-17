/**
 * The Design agent's spend (src/main/artifacts/design-agent-usage.ts): the real
 * migration, the real repository and the real capture against an in-memory
 * database. A Design agent has no `sessions` row, so this table is the only
 * record of what it cost. Without these, a column the capture writes and the
 * migration lacks, or a capture that books a resumed conversation twice, would
 * pass every mocked test.
 */

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionUsage } from '../../src/shared/types';

const mocks = vi.hoisted(() => ({ report: vi.fn(), getExistingProjectDb: vi.fn() }));

vi.mock('../../src/main/analytics/handled-report', () => ({ createChokepointReporter: () => ({ report: mocks.report }) }));
vi.mock('../../src/main/db/database', () => ({ getExistingProjectDb: mocks.getExistingProjectDb }));
// The conversation module the reporter lives in reaches the agent registry, which this test does not need.
vi.mock('../../src/main/agent/shared/cli-target', () => ({ isSameCliPlace: () => true, mayReadPlaceUnattended: async () => true }));
vi.mock('../../src/main/agent/shared/workflow-agent-capability', () => ({ canResumeConversationById: () => true }));
vi.mock('../../src/main/db/repositories/task-repository', () => ({ TaskRepository: class {} }));

import { agentRegistry } from '../../src/main/agent/agent-registry';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { DesignAgentUsageRepository } from '../../src/main/db/repositories/design-agent-usage-repository';
import {
  captureDesignAgentUsage,
  captureDesignAgentUsageInProject,
  designAgentUsageRepos,
  forgetDesignAgentEffort,
  recordDesignAgentEffort,
  type DesignAgentUsageRepos,
} from '../../src/main/artifacts/design-agent-usage';

/** The ledger rows the Usage page reads, as each leg's own share of the conversation's cost. */
function ledgerLegs(database: Database.Database): Array<[string, string | null, number | null, string | null]> {
  return (database.prepare('SELECT session_record_id, conversation_id, total_cost_usd, effort FROM usage_history ORDER BY session_started_at, session_record_id').all() as Array<{
    session_record_id: string; conversation_id: string | null; total_cost_usd: number | null; effort: string | null;
  }>).map((row) => [row.session_record_id, row.conversation_id, row.total_cost_usd, row.effort]);
}

function usageOf(costUsd: number, overrides: { effort?: string; durationMs?: number } = {}): SessionUsage {
  return {
    contextWindow: { usedPercentage: 30, usedTokens: 300_000, cacheTokens: 0, totalInputTokens: 300_000, totalOutputTokens: 900, contextWindowSize: 1_000_000 },
    cost: { totalCostUsd: costUsd, totalDurationMs: overrides.durationMs ?? 60_000 },
    model: { id: 'model-id', displayName: 'Model', ...(overrides.effort ? { effort: overrides.effort } : {}) },
  } as SessionUsage;
}

describe('Design agent usage capture', () => {
  let database: Database.Database;
  let repository: DesignAgentUsageRepository;
  let repos: DesignAgentUsageRepos;
  let usageCache: Record<string, SessionUsage>;
  let toolCalls: number;

  const sessionManager = {
    getUsageCache: () => usageCache,
    getToolCallCount: () => toolCalls,
    getCompactionCount: () => 1,
    getSessionAgentName: () => 'claude',
  };

  function session(id: string, overrides: { agentSessionId?: string | null; startedAt?: string; designAgentFor?: string | null } = {}) {
    return {
      id,
      projectId: 'project-1',
      startedAt: overrides.startedAt ?? '2026-12-14T03:00:00.000Z',
      agentSessionId: overrides.agentSessionId === undefined ? 'conversation-1' : overrides.agentSessionId,
      designAgentFor: overrides.designAgentFor === undefined ? 'task-1' : overrides.designAgentFor,
    };
  }

  beforeEach(() => {
    database = new Database(':memory:');
    runProjectMigrations(database);
    repos = designAgentUsageRepos(database);
    repository = repos.designAgentUsage;
    usageCache = {};
    toolCalls = 0;
    mocks.report.mockReset();
    mocks.getExistingProjectDb.mockReset();
    mocks.getExistingProjectDb.mockReturnValue(database);
  });

  afterEach(() => {
    database.close();
  });

  it('survives a second migration run with its rows', () => {
    usageCache['session-1'] = usageOf(1.5);
    captureDesignAgentUsage(sessionManager, repos, session('session-1'));

    expect(() => runProjectMigrations(database)).not.toThrow();

    expect(repository.listForTask('task-1')).toHaveLength(1);
  });

  it('writes one row per session, keyed on the task it draws for, and a later capture replaces its readings', () => {
    usageCache['session-1'] = usageOf(1.5);
    toolCalls = 4;
    captureDesignAgentUsage(sessionManager, repos, session('session-1'));
    usageCache['session-1'] = usageOf(4.25, { durationMs: 240_000 });
    toolCalls = 19;
    captureDesignAgentUsage(sessionManager, repos, session('session-1'));

    const rows = repository.listForTask('task-1');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      sessionId: 'session-1',
      taskId: 'task-1',
      conversationId: 'conversation-1',
      agent: 'claude',
      modelId: 'model-id',
      sessionStartedAt: '2026-12-14T03:00:00.000Z',
      cumulativeCostUsd: 4.25,
      cumulativeDurationMs: 240_000,
      contextInputTokens: 300_000,
      contextOutputTokens: 900,
      toolCallCount: 19,
      compactionCount: 1,
    });
    // UTC ISO 8601, never SQLite's naive CURRENT_TIMESTAMP.
    expect(rows[0].recordedAt).toMatch(/^\d{4}-\d{2}-\d{2}T.*Z$/);
    expect(repository.listForTask('task-2')).toEqual([]);
  });

  it('keeps a resumed session as a row of its own on the same conversation, so a reader can take the highest', () => {
    usageCache['session-1'] = usageOf(6);
    captureDesignAgentUsage(sessionManager, repos, session('session-1'));
    // The CLI carries its running cost on into the resumed session.
    usageCache['session-2'] = usageOf(10.04);
    captureDesignAgentUsage(sessionManager, repos, session('session-2', { startedAt: '2026-12-14T04:00:00.000Z' }));

    expect(repository.listForTask('task-1').map((row) => [row.sessionId, row.conversationId, row.cumulativeCostUsd])).toEqual([
      ['session-1', 'conversation-1', 6],
      ['session-2', 'conversation-1', 10.04],
    ]);
  });

  it('books each session\'s own share of a resumed conversation in the usage ledger, so the Usage page counts it once', () => {
    recordDesignAgentEffort('session-1', 'high');
    usageCache['session-1'] = usageOf(6);
    captureDesignAgentUsage(sessionManager, repos, session('session-1'));
    usageCache['session-1'] = usageOf(6.5);
    captureDesignAgentUsage(sessionManager, repos, session('session-1'));
    recordDesignAgentEffort('session-2', 'high');
    usageCache['session-2'] = usageOf(10.04);
    captureDesignAgentUsage(sessionManager, repos, session('session-2', { startedAt: '2026-12-14T04:00:00.000Z' }));

    const legs = ledgerLegs(database);
    expect(legs.map(([id, conversation, , effort]) => [id, conversation, effort])).toEqual([
      ['session-1', 'conversation-1', 'high'],
      ['session-2', 'conversation-1', 'high'],
    ]);
    expect(legs[0][2]).toBeCloseTo(6.5);
    expect(legs[1][2]).toBeCloseTo(3.54);
    forgetDesignAgentEffort('session-1');
    forgetDesignAgentEffort('session-2');
  });

  it('backfills the sessions captured before the ledger write, once, as per-leg shares', () => {
    // Rows as #1449 wrote them: the Design agent's table only.
    const recordOnly = (sessionId: string, conversationId: string | null, startedAt: string, cost: number): void => repository.record({
      sessionId, taskId: 'task-1', conversationId, agent: 'claude', modelId: 'model-id', modelDisplayName: 'Model', effort: 'high',
      sessionStartedAt: startedAt, cumulativeCostUsd: cost, cumulativeDurationMs: null,
      contextInputTokens: 0, contextOutputTokens: 0, toolCallCount: 3, compactionCount: 0,
    });
    recordOnly('session-1', 'conversation-1', '2026-12-14T03:00:00.000Z', 6);
    recordOnly('session-2', 'conversation-1', '2026-12-14T04:00:00.000Z', 10.04);
    recordOnly('session-lone', null, '2026-12-14T05:00:00.000Z', 1);

    runProjectMigrations(database);
    runProjectMigrations(database);

    const legs = ledgerLegs(database);
    expect(legs.map(([id]) => id)).toEqual(['session-1', 'session-2']);
    expect(legs[0][2]).toBeCloseTo(6);
    expect(legs[1][2]).toBeCloseTo(4.04);
  });

  it('reads the Usage page\'s Design agent groups from the ledger: each leg\'s share, in its own window, and no other session', () => {
    recordDesignAgentEffort('session-1', 'high');
    recordDesignAgentEffort('session-2', 'high');
    usageCache['session-1'] = usageOf(6);
    toolCalls = 10;
    captureDesignAgentUsage(sessionManager, repos, session('session-1', { startedAt: '2026-12-13T23:00:00.000Z' }));
    usageCache['session-2'] = usageOf(10.04);
    toolCalls = 4;
    captureDesignAgentUsage(sessionManager, repos, session('session-2', { startedAt: '2026-12-14T04:00:00.000Z' }));
    // A task's own session in the same ledger is not a Design agent's.
    repos.usageHistory.recordSessionUsage({
      sessionRecordId: 'task-session', sessionStartedAt: '2026-12-14T05:00:00.000Z', sessionType: null, conversationId: 'task-conversation',
      cumulativeCostUsd: 2, totalInputTokens: 0, totalOutputTokens: 0, cumulativeDurationMs: null, toolCallCount: 1,
      modelId: 'model-id', modelDisplayName: 'Model', compactionCount: 0, agent: 'claude', effort: 'high',
    });
    database.prepare(`INSERT INTO conversation_turn_usage (turn_uuid, agent_session_id, session_id, task_id, ts, model, input_tokens, output_tokens, cache_read_input_tokens, cache_creation_input_tokens, recorded_at)
      VALUES ('turn-1', 'conversation-1', 'session-2', NULL, ?, 'model-id', 500, 40, 0, 0, '2026-12-14T04:10:00.000Z')`).run(Date.parse('2026-12-14T04:10:00.000Z'));

    const all = repos.usageHistory.listDesignAgentGroups(null, null, null, null);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ agent: 'claude', modelId: 'model-id', effort: 'high', toolCallCount: 14, sessionCount: 2, inputTokens: 500, outputTokens: 40 });
    expect(all[0].costUsd).toBeCloseTo(10.04);

    const dayOfSecondLeg = repos.usageHistory.listDesignAgentGroups('2026-12-14T00:00:00.000Z', null, Date.parse('2026-12-14T00:00:00.000Z'), null);
    expect(dayOfSecondLeg[0].costUsd).toBeCloseTo(4.04);
    expect(dayOfSecondLeg[0].sessionCount).toBe(1);

    database.exec('DROP TABLE design_agent_usage');
    expect(repos.usageHistory.listDesignAgentGroups(null, null, null, null)).toEqual([]);
    forgetDesignAgentEffort('session-1');
    forgetDesignAgentEffort('session-2');
  });

  it('keeps a session with no conversation out of the ledger, where it would book the whole conversation again', () => {
    usageCache['session-1'] = usageOf(2);
    captureDesignAgentUsage(sessionManager, repos, session('session-1', { agentSessionId: null }));

    expect(repository.listForTask('task-1')).toHaveLength(1);
    expect(ledgerLegs(database)).toEqual([]);
  });

  it('books the ledger row under the agent registry\'s session type for the session\'s agent, and null for an unknown agent', () => {
    const expectedSessionType = agentRegistry.get('claude')?.sessionType;
    // Positive control: a null expectation would make the first assertion vacuous.
    expect(expectedSessionType).toBeTruthy();
    const sessionTypeOf = (sessionId: string) => (database.prepare('SELECT session_type FROM usage_history WHERE session_record_id = ?').get(sessionId) as { session_type: string | null }).session_type;

    usageCache['session-known'] = usageOf(1);
    captureDesignAgentUsage(sessionManager, repos, session('session-known', { agentSessionId: 'conversation-known' }));
    expect(sessionTypeOf('session-known')).toBe(expectedSessionType);

    usageCache['session-unknown'] = usageOf(1);
    const unknownAgentManager = { ...sessionManager, getSessionAgentName: () => 'no-such-agent' };
    captureDesignAgentUsage(unknownAgentManager, repos, session('session-unknown', { agentSessionId: 'conversation-unknown' }));
    expect(sessionTypeOf('session-unknown')).toBeNull();

    usageCache['session-nameless'] = usageOf(1);
    const namelessManager = { ...sessionManager, getSessionAgentName: () => undefined };
    captureDesignAgentUsage(namelessManager, repos, session('session-nameless', { agentSessionId: 'conversation-nameless' }));
    expect(sessionTypeOf('session-nameless')).toBeNull();
  });

  it('writes the effort the status line reports, else the one the session was started with', () => {
    recordDesignAgentEffort('session-started', 'high');
    recordDesignAgentEffort('session-reported', 'high');
    usageCache['session-started'] = usageOf(1);
    usageCache['session-reported'] = usageOf(1, { effort: 'medium' });
    usageCache['session-forgotten'] = usageOf(1);
    recordDesignAgentEffort('session-forgotten', 'high');
    forgetDesignAgentEffort('session-forgotten');

    for (const id of ['session-started', 'session-reported', 'session-forgotten']) {
      captureDesignAgentUsage(sessionManager, repos, session(id, { agentSessionId: `conversation-${id}` }));
    }

    expect(Object.fromEntries(repository.listForTask('task-1').map((row) => [row.sessionId, row.effort]))).toEqual({
      'session-started': 'high',
      'session-reported': 'medium',
      'session-forgotten': null,
    });
  });

  it('keeps the conversation a session already had when a later capture has none', () => {
    usageCache['session-1'] = usageOf(2);
    captureDesignAgentUsage(sessionManager, repos, session('session-1'));
    captureDesignAgentUsage(sessionManager, repos, session('session-1', { agentSessionId: null }));

    expect(repository.listForTask('task-1')[0].conversationId).toBe('conversation-1');
  });

  it('writes nothing for a session with no usage, or one that is not a Design agent', () => {
    captureDesignAgentUsage(sessionManager, repos, session('session-silent'));
    usageCache['session-task'] = usageOf(3);
    captureDesignAgentUsage(sessionManager, repos, session('session-task', { designAgentFor: null }));

    expect(database.prepare('SELECT COUNT(*) AS count FROM design_agent_usage').get()).toEqual({ count: 0 });
    expect(mocks.report).not.toHaveBeenCalled();
  });

  it('reaches the project\'s database for a caller that holds none, and writes nothing when the project has none', () => {
    usageCache['session-1'] = usageOf(2);
    captureDesignAgentUsageInProject(sessionManager, session('session-1'));
    expect(mocks.getExistingProjectDb).toHaveBeenCalledWith('project-1');
    expect(repository.listForTask('task-1')).toHaveLength(1);

    mocks.getExistingProjectDb.mockReturnValue(null);
    usageCache['session-2'] = usageOf(2);
    captureDesignAgentUsageInProject(sessionManager, session('session-2'));
    expect(repository.listForTask('task-1')).toHaveLength(1);
  });

  it('reports a write that fails and does not throw into the end or the quit that called it', () => {
    usageCache['session-1'] = usageOf(2);
    database.exec('DROP TABLE design_agent_usage');

    expect(() => captureDesignAgentUsage(sessionManager, repos, session('session-1'))).not.toThrow();

    expect(mocks.report).toHaveBeenCalledWith(expect.anything(), { tags: { stage: 'usage_capture' } });
  });
});
