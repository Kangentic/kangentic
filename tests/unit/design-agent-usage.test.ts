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

import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { DesignAgentUsageRepository } from '../../src/main/db/repositories/design-agent-usage-repository';
import {
  captureDesignAgentUsage,
  captureDesignAgentUsageInProject,
  forgetDesignAgentEffort,
  recordDesignAgentEffort,
} from '../../src/main/artifacts/design-agent-usage';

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
    repository = new DesignAgentUsageRepository(database);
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
    captureDesignAgentUsage(sessionManager, repository, session('session-1'));

    expect(() => runProjectMigrations(database)).not.toThrow();

    expect(repository.listForTask('task-1')).toHaveLength(1);
  });

  it('writes one row per session, keyed on the task it draws for, and a later capture replaces its readings', () => {
    usageCache['session-1'] = usageOf(1.5);
    toolCalls = 4;
    captureDesignAgentUsage(sessionManager, repository, session('session-1'));
    usageCache['session-1'] = usageOf(4.25, { durationMs: 240_000 });
    toolCalls = 19;
    captureDesignAgentUsage(sessionManager, repository, session('session-1'));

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
    captureDesignAgentUsage(sessionManager, repository, session('session-1'));
    // The CLI carries its running cost on into the resumed session.
    usageCache['session-2'] = usageOf(10.04);
    captureDesignAgentUsage(sessionManager, repository, session('session-2', { startedAt: '2026-12-14T04:00:00.000Z' }));

    expect(repository.listForTask('task-1').map((row) => [row.sessionId, row.conversationId, row.cumulativeCostUsd])).toEqual([
      ['session-1', 'conversation-1', 6],
      ['session-2', 'conversation-1', 10.04],
    ]);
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
      captureDesignAgentUsage(sessionManager, repository, session(id, { agentSessionId: `conversation-${id}` }));
    }

    expect(Object.fromEntries(repository.listForTask('task-1').map((row) => [row.sessionId, row.effort]))).toEqual({
      'session-started': 'high',
      'session-reported': 'medium',
      'session-forgotten': null,
    });
  });

  it('keeps the conversation a session already had when a later capture has none', () => {
    usageCache['session-1'] = usageOf(2);
    captureDesignAgentUsage(sessionManager, repository, session('session-1'));
    captureDesignAgentUsage(sessionManager, repository, session('session-1', { agentSessionId: null }));

    expect(repository.listForTask('task-1')[0].conversationId).toBe('conversation-1');
  });

  it('writes nothing for a session with no usage, or one that is not a Design agent', () => {
    captureDesignAgentUsage(sessionManager, repository, session('session-silent'));
    usageCache['session-task'] = usageOf(3);
    captureDesignAgentUsage(sessionManager, repository, session('session-task', { designAgentFor: null }));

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

    expect(() => captureDesignAgentUsage(sessionManager, repository, session('session-1'))).not.toThrow();

    expect(mocks.report).toHaveBeenCalledWith(expect.anything(), { tags: { stage: 'usage_capture' } });
  });
});
