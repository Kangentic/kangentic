/**
 * `handleGetTaskStats`'s subagent breakdown (src/main/agent/commands/analytics-commands.ts,
 * the `bySubagentType` block).
 *
 * The single-task branch folds `ConversationUsageStore.getSubagentTotalsByType(null, null,
 * taskId)` into `data.bySubagentType` and, only when the task actually has subagent turns,
 * appends a `Subagents: ...` summary line plus one per-type line to the rendered message. A
 * task with no subagent rows must render neither line - the block must be fully omitted, not
 * printed with zeroes.
 *
 * Mocking the repositories mirrors board-profile-commands.test.ts / inventory-commands-list-
 * tasks.test.ts: the handler runs with no database involved, so the test pins the handler's own
 * branching rather than SQL. `ConversationUsageStore` is instantiated directly inside the
 * handler (not routed through `CommandContext`), so it is mocked the same way as the repository
 * classes.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CommandContext } from '../../src/main/agent/commands/types';
import type { SessionSummary, SubagentUsageTotals, TaskReport, TaskReportAgentKind, TaskReportAgentUsage } from '../../src/shared/types';

const {
  mockGetById,
  mockGetSummaryForTask,
  mockGetSubagentTotalsByType,
  mockGetTaskFanOuts,
  mockListArchived,
  mockList,
  mockListAllSummaries,
} = vi.hoisted(() => ({
  mockGetById: vi.fn(),
  mockGetSummaryForTask: vi.fn(),
  mockGetSubagentTotalsByType: vi.fn(),
  mockGetTaskFanOuts: vi.fn(),
  mockListArchived: vi.fn(),
  mockList: vi.fn(),
  mockListAllSummaries: vi.fn(),
}));

vi.mock('../../src/main/db/repositories/task-repository', () => ({
  TaskRepository: class {
    getById = mockGetById;
    getByDisplayId = vi.fn();
    list = mockList;
    listArchived = mockListArchived;
  },
}));

vi.mock('../../src/main/db/repositories/session-repository', () => ({
  SessionRepository: class {
    getSummaryForTask = mockGetSummaryForTask;
    listAllSummaries = mockListAllSummaries;
  },
}));

// The aggregate branch walks the board's lanes for its active tasks.
vi.mock('../../src/main/agent/commands/column-resolver', () => ({
  listActiveSwimlanes: () => [{ id: 'lane-work', name: 'In Progress' }],
  listBoardColumns: vi.fn(),
  isBoardColumn: vi.fn(),
}));

vi.mock('../../src/main/retrieval/conversation/conversation-usage-store', () => ({
  ConversationUsageStore: class {
    getSubagentTotalsByType = mockGetSubagentTotalsByType;
    getTaskFanOuts = mockGetTaskFanOuts;
  },
}));

// The ledger is read in the retrieval worker. Here a call runs the worker's own
// handler in process, so the store mock above stands behind it as before.
vi.mock('../../src/main/retrieval/retrieval-client', async () => {
  const { retrievalHandlers } = await import('../../src/main/retrieval/worker/methods');
  const context = { getDb: () => ({}), closeDb: () => undefined, emit: () => undefined, vecLoadError: () => null };
  return {
    retrievalClient: {
      call: async (method: keyof typeof retrievalHandlers, params: unknown) => (
        (retrievalHandlers[method] as (params: unknown, handlerContext: unknown) => unknown)(params, context)
      ),
    },
  };
});

import { formatCostSplit, handleGetTaskStats } from '../../src/main/agent/commands/analytics-commands';

const TASK = { id: 'task-uuid-1', title: 'Fix the flaky test', display_id: 42 };

function makeSummary(overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    sessionId: 'session-1',
    totalCostUsd: 1.2345,
    totalInputTokens: 1000,
    totalOutputTokens: 500,
    modelDisplayName: 'Sonnet 5',
    durationMs: 60000,
    toolCallCount: 12,
    compactionCount: 0,
    linesAdded: 10,
    linesRemoved: 3,
    filesChanged: 2,
    taskCreatedAt: '2026-01-01T00:00:00.000Z',
    startedAt: '2026-01-01T00:00:00.000Z',
    exitedAt: '2026-01-01T00:05:00.000Z',
    exitCode: 0,
    toolBreakdown: [],
    ...overrides,
  };
}

function makeContext(): CommandContext {
  return { getProjectDb: vi.fn(() => ({}) as never) } as unknown as CommandContext;
}

beforeEach(() => {
  vi.clearAllMocks();
  mockGetById.mockReturnValue(TASK);
  mockGetSummaryForTask.mockReturnValue(makeSummary());
  mockGetTaskFanOuts.mockReturnValue([]);
});

describe('handleGetTaskStats subagent breakdown', () => {
  it('folds bySubagentType into data and renders a summary line plus per-type lines when the task has subagent rows', async () => {
    const rows: SubagentUsageTotals[] = [
      { agentType: 'review-finder', inputTokens: 400, outputTokens: 800, cacheCreationTokens: 10, cacheReadTokens: 5000, turnCount: 7, subagentCount: 2, nestedTurnCount: 0, nestedSubagentCount: 0, maxSpawnDepth: 1 },
      { agentType: 'test-builder', inputTokens: 50, outputTokens: 60, cacheCreationTokens: 0, cacheReadTokens: 300, turnCount: 3, subagentCount: 1, nestedTurnCount: 0, nestedSubagentCount: 0, maxSpawnDepth: 1 },
    ];
    mockGetSubagentTotalsByType.mockReturnValue(rows);

    const response = await handleGetTaskStats({ taskId: TASK.id }, makeContext());

    expect(response.success).toBe(true);
    expect(mockGetSubagentTotalsByType).toHaveBeenCalledWith(null, null, TASK.id);
    const data = response.data as { bySubagentType: SubagentUsageTotals[] };
    expect(data.bySubagentType).toEqual(rows);

    // subagentCount summed (2 + 1 = 3) across turnCount summed (7 + 3 = 10).
    expect(response.message).toContain('Subagents: 3 across 10 turn(s)');
    expect(response.message).toContain('review-finder');
    expect(response.message).toContain('test-builder');
    // No nesting in this fixture, so the clause must be absent rather than ", 0 nested".
    expect(response.message).not.toContain('nested');
  });

  it('names the nested count on the summary and the per-type line when depth 2 is present', async () => {
    mockGetSubagentTotalsByType.mockReturnValue([
      { agentType: 'review-finder', inputTokens: 400, outputTokens: 800, cacheCreationTokens: 10, cacheReadTokens: 5000, turnCount: 7, subagentCount: 3, nestedTurnCount: 2, nestedSubagentCount: 1, maxSpawnDepth: 2 },
    ] satisfies SubagentUsageTotals[]);

    const response = await handleGetTaskStats({ taskId: TASK.id }, makeContext());

    expect(response.message).toContain('Subagents: 3 across 7 turn(s), 1 nested');
    expect(response.message).toContain('(1 nested)');
  });

  it('renders a Fan-outs section grouped by driver turn, and marks the unresolved bucket', async () => {
    mockGetSubagentTotalsByType.mockReturnValue([
      { agentType: 'review-finder', inputTokens: 400, outputTokens: 800, cacheCreationTokens: 10, cacheReadTokens: 5000, turnCount: 7, subagentCount: 3, nestedTurnCount: 0, nestedSubagentCount: 0, maxSpawnDepth: 1 },
    ] satisfies SubagentUsageTotals[]);
    mockGetTaskFanOuts.mockReturnValue([
      { driverTurnUuid: 'driver-1', driverTs: Date.UTC(2026, 8, 15, 14, 32), inputTokens: 300, outputTokens: 600, cacheCreationTokens: 8, cacheReadTokens: 4000, turnCount: 5, subagentCount: 2, maxSpawnDepth: 1, agentTypes: ['review-finder'] },
      { driverTurnUuid: null, driverTs: null, inputTokens: 100, outputTokens: 200, cacheCreationTokens: 2, cacheReadTokens: 1000, turnCount: 2, subagentCount: 1, maxSpawnDepth: 1, agentTypes: ['review-finder'] },
    ]);

    const response = await handleGetTaskStats({ taskId: TASK.id }, makeContext());

    expect(response.message).toContain('Fan-outs: 2');
    expect(response.message).toContain('14:32 - review-finder x2');
    // The unresolved group is reported, not dropped: its tokens are real and
    // the rows have to keep summing to the per-type totals above.
    expect(response.message).toContain('(unlinked) - review-finder x1');
  });

  describe('aggregate rows', () => {
    const ARCHIVED_TASK = { id: 'task-archived', title: 'Fix the flaky test', description: '', display_id: 42, archived_at: '2026-09-01T00:00:00.000Z' };
    const ACTIVE_TASK = { id: 'task-active', title: 'Add relay pairing', description: '', display_id: 7, archived_at: null };
    const UNMEASURED_TASK = { id: 'task-unmeasured', title: 'Never ran an agent', description: '', display_id: 9, archived_at: null };

    beforeEach(() => {
      mockListArchived.mockReturnValue([ARCHIVED_TASK]);
      mockList.mockReturnValue([ACTIVE_TASK, UNMEASURED_TASK]);
      mockListAllSummaries.mockReturnValue({
        [ARCHIVED_TASK.id]: makeSummary({ totalInputTokens: 9000, totalOutputTokens: 1000 }),
        [ACTIVE_TASK.id]: makeSummary({ totalInputTokens: 100, totalOutputTokens: 50 }),
      });
    });

    it('starts each row with the task\'s #N, so an answer can name the task by its ticket', async () => {
      const response = await handleGetTaskStats({}, makeContext());

      expect(response.success).toBe(true);
      const rows = (response.message ?? '').split('\n').filter((line) => line.startsWith('- '));
      expect(rows).toHaveLength(2);
      // Sorted by tokens, most first.
      expect(rows[0]).toMatch(/^- #42 Fix the flaky test \[done\]: /);
      expect(rows[1]).toMatch(/^- #7 Add relay pairing \[active\]: /);
    });

    it('leaves out a task no session measured', async () => {
      const response = await handleGetTaskStats({}, makeContext());
      expect(response.message).not.toContain('Never ran an agent');
      expect(response.message).toContain('2 task(s) with metrics');
    });

    it('carries the ticket number in the data rows too', async () => {
      const response = await handleGetTaskStats({}, makeContext());
      const data = response.data as { tasks: Array<{ displayId: number; title: string }> };
      expect(data.tasks.map((task) => [task.displayId, task.title])).toEqual([
        [42, 'Fix the flaky test'],
        [7, 'Add relay pairing'],
      ]);
    });
  });

  describe('the Cost line split by agent (#1453)', () => {
    function agent(kind: TaskReportAgentKind, costUsd: number | null): TaskReportAgentUsage {
      return { kind, model: 'Opus 5.5', effort: 'high', conversationCount: 1, inputTokens: null, outputTokens: null, cacheReadTokens: null, toolCallCount: 0, costUsd };
    }

    function contextWithAgents(agents: TaskReportAgentUsage[] | Error): { context: CommandContext; readTaskReport: ReturnType<typeof vi.fn> } {
      const readTaskReport = vi.fn(async () => {
        if (agents instanceof Error) throw agents;
        return { agents } as unknown as TaskReport;
      });
      return { context: { getProjectDb: vi.fn(() => ({}) as never), readTaskReport } as unknown as CommandContext, readTaskReport };
    }

    beforeEach(() => {
      mockGetSubagentTotalsByType.mockReturnValue([]);
      mockGetSummaryForTask.mockReturnValue(makeSummary({ totalCostUsd: 11.16 }));
    });

    it('prints each agent that spent after the Cost, from a report read that waits on no index', async () => {
      const { context, readTaskReport } = contextWithAgents([agent('main', 1.04), agent('isolated', 0.08), agent('design', 10.04)]);

      const response = await handleGetTaskStats({ taskId: TASK.id }, context);

      expect(response.message).toContain('Cost: $11.1600 (Main $1.0400, Isolated $0.0800, Design $10.0400)');
      expect(readTaskReport).toHaveBeenCalledWith(TASK.id, { includeLedger: false, includeIndex: false });
      expect((response.data as { agents: TaskReportAgentUsage[] }).agents.map((entry) => entry.kind)).toEqual(['main', 'isolated', 'design']);
    });

    it('prints the plain Cost when only one agent spent, since its share is the whole', async () => {
      const { context } = contextWithAgents([agent('main', 11.16), agent('isolated', 0)]);

      const response = await handleGetTaskStats({ taskId: TASK.id }, context);

      expect(response.message).toMatch(/Cost: \$11\.1600$/m);
    });

    it('prints the plain Cost when the report cannot be read', async () => {
      const { context } = contextWithAgents(new Error('database is closed'));

      const response = await handleGetTaskStats({ taskId: TASK.id }, context);

      expect(response.success).toBe(true);
      expect(response.message).toMatch(/Cost: \$11\.1600$/m);
    });

    it('formats the split from the agents alone', () => {
      expect(formatCostSplit([agent('main', 2), agent('design', null)])).toBeNull();
      expect(formatCostSplit([agent('main', 2), agent('design', 0.5)])).toBe('Main $2.0000, Design $0.5000');
    });
  });

  it('omits the subagent block entirely for a task with zero subagent rows', async () => {
    mockGetSubagentTotalsByType.mockReturnValue([]);

    const response = await handleGetTaskStats({ taskId: TASK.id }, makeContext());

    expect(response.success).toBe(true);
    const data = response.data as { bySubagentType: SubagentUsageTotals[] };
    expect(data.bySubagentType).toEqual([]);
    expect(response.message).not.toContain('Subagents:');
    // The fan-out read is skipped entirely when nothing fanned out.
    expect(mockGetTaskFanOuts).not.toHaveBeenCalled();
    expect(response.message).not.toContain('Fan-outs:');
  });
});
