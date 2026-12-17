/**
 * `handleGetUsageStats`'s subagent section of the CLI message
 * (src/main/agent/commands/usage-commands.ts, `formatUsageMessage`'s
 * `kpis.subagentTurnCount > 0` block).
 *
 * A stats payload carrying subagent traffic must render both a `Subagents: ...`
 * roll-up line and a `Top subagent types: ...` line; a payload with no subagent
 * traffic (`subagentTurnCount === 0`) must render neither. Both lines are gated
 * on the same condition, so a payload predating subagent capture (all
 * subagent* fields zero, `bySubagentType` empty) renders exactly like today's
 * message with no new noise.
 *
 * `usageStatsService` is a module-level singleton constructed from real
 * dependencies at import time (see usage-stats-service.ts), so the whole
 * module is mocked rather than instantiated - `handleGetUsageStats` only ever
 * calls `.getDashboardStats(scope, period)` on it, so a stubbed return value
 * is all the seam needs.
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { CommandContext } from '../../src/main/agent/commands/types';
import type { SubagentUsageTotals } from '../../src/shared/types';
import { makeUsageKpis as makeKpis, makeUsageStats as makeStats } from './helpers/usage-stats-fixture';

const { mockGetDashboardStats } = vi.hoisted(() => ({
  mockGetDashboardStats: vi.fn(),
}));

vi.mock('../../src/main/usage-stats/usage-stats-service', () => ({
  usageStatsService: { getDashboardStats: mockGetDashboardStats },
}));

import { handleGetUsageStats } from '../../src/main/agent/commands/usage-commands';

function makeContext(): CommandContext {
  return {} as unknown as CommandContext;
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('handleGetUsageStats subagent message section', () => {
  it('renders the Subagents line and the Top subagent types line when subagentTurnCount > 0', async () => {
    const bySubagentType: SubagentUsageTotals[] = [
      { agentType: 'review-finder', inputTokens: 400, outputTokens: 800, cacheCreationTokens: 10, cacheReadTokens: 5000, turnCount: 7, subagentCount: 2, nestedTurnCount: 0, nestedSubagentCount: 0, maxSpawnDepth: 1 },
      { agentType: 'test-builder', inputTokens: 50, outputTokens: 60, cacheCreationTokens: 0, cacheReadTokens: 300, turnCount: 3, subagentCount: 1, nestedTurnCount: 0, nestedSubagentCount: 0, maxSpawnDepth: 1 },
    ];
    mockGetDashboardStats.mockReturnValue(makeStats({
      kpis: makeKpis({
        subagentInputTokens: 450,
        subagentOutputTokens: 860,
        subagentCacheCreationTokens: 10,
        subagentCacheReadTokens: 5300,
        subagentTurnCount: 10,
        subagentCount: 3,
      }),
      bySubagentType,
    }));

    const response = await handleGetUsageStats({ allProjects: true }, makeContext());

    expect(response.success).toBe(true);
    expect(response.message).toContain('Subagents: 3 across 10 turn(s)');
    expect(response.message).toContain('Top subagent types:');
    expect(response.message).toContain('review-finder');
    expect(response.message).toContain('test-builder');
  });

  it('renders neither line when subagentTurnCount is 0', async () => {
    mockGetDashboardStats.mockReturnValue(makeStats());

    const response = await handleGetUsageStats({ allProjects: true }, makeContext());

    expect(response.success).toBe(true);
    expect(response.message).not.toContain('Subagents:');
    expect(response.message).not.toContain('Top subagent types:');
    // No blind agents either, so no caveat: an all-Claude range measures
    // everything and must not imply otherwise.
    expect(response.message).not.toContain('Not counted:');
  });

  it('names agents that cannot report subagent usage, so an empty breakdown is not read as a measurement', async () => {
    mockGetDashboardStats.mockReturnValue(makeStats({ subagentBlindAgents: ['codex'] }));

    const response = await handleGetUsageStats({ allProjects: true }, makeContext());

    // Singular agent takes a singular verb.
    expect(response.message).toContain('Not counted: codex does not report subagent usage');
  });

  it('gives an agent the time waiting on you beside the active time, over the same covered sessions', async () => {
    mockGetDashboardStats.mockReturnValue(makeStats({
      kpis: makeKpis({ activeMs: 90 * 60_000, waitingMs: 30 * 60_000, activeSessionsCovered: 3 }),
    }));

    const response = await handleGetUsageStats({ allProjects: true }, makeContext());

    expect(response.message).toContain('Active time: 90 min total, 30 min avg; waiting on you: 30 min total, 10 min avg; over 3 session(s) with activity tracking');
  });

  it('says how much of the totals the Design agents spent, by model and effort, and nothing when they spent none (#1453)', async () => {
    mockGetDashboardStats.mockReturnValue(makeStats({
      designAgents: {
        totals: { costUsd: 64.3, toolCallCount: 1_240, inputTokens: 900_000, outputTokens: 100_000, sessionCount: 4 },
        byModelEffort: [
          { agent: 'claude', modelId: 'claude-opus-5-5', modelDisplayName: 'Opus 5.5', effort: 'high', costUsd: 38.4, toolCallCount: 800, inputTokens: 600_000, outputTokens: 60_000, sessionCount: 2 },
          { agent: 'claude', modelId: 'claude-sonnet-5-5', modelDisplayName: 'Sonnet 5.5', effort: null, costUsd: 25.9, toolCallCount: 440, inputTokens: 300_000, outputTokens: 40_000, sessionCount: 2 },
        ],
      },
    }));
    const spent = await handleGetUsageStats({ allProjects: true }, makeContext());
    expect(spent.message).toContain('Design agents (in the totals above): $64.30, 1,240 tool calls, ');
    expect(spent.message).toContain('By model: Opus 5.5 high $38.40, Sonnet 5.5 (default) $25.90.');

    mockGetDashboardStats.mockReturnValue(makeStats({
      designAgents: { totals: { costUsd: 0, toolCallCount: 0, inputTokens: 0, outputTokens: 0, sessionCount: 0 }, byModelEffort: [] },
    }));
    const none = await handleGetUsageStats({ allProjects: true }, makeContext());
    expect(none.message).not.toContain('Design agents');
  });

  it('pluralizes the caveat for several blind agents', async () => {
    mockGetDashboardStats.mockReturnValue(makeStats({ subagentBlindAgents: ['codex', 'gemini'] }));

    const response = await handleGetUsageStats({ allProjects: true }, makeContext());

    expect(response.message).toContain('Not counted: codex, gemini do not report subagent usage');
  });
});
