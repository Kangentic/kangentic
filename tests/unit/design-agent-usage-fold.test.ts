import { describe, it, expect } from 'vitest';
import { foldDesignAgentUsage } from '../../src/main/usage-stats/design-agent-usage-fold';
import type { DesignAgentGroupRow } from '../../src/main/db/repositories/usage-history-repository';

function group(overrides: Partial<DesignAgentGroupRow>): DesignAgentGroupRow {
  return {
    agent: 'claude',
    modelId: 'claude-opus-4-8',
    modelDisplayName: 'Opus 4.8',
    effort: 'high',
    inputTokens: 10,
    outputTokens: 5,
    costUsd: 1,
    toolCallCount: 2,
    sessionCount: 1,
    ...overrides,
  };
}

describe('foldDesignAgentUsage', () => {
  it('merges a context-window suffix into its base model and keeps the first display name', () => {
    const result = foldDesignAgentUsage([
      group({ modelId: 'claude-opus-4-8[1m]', modelDisplayName: 'Opus 4.8 (1M)', costUsd: 1 }),
      group({ modelId: 'claude-opus-4-8', modelDisplayName: 'Opus 4.8', costUsd: 2 }),
    ]);

    expect(result.byModelEffort).toHaveLength(1);
    expect(result.byModelEffort[0].modelDisplayName).toBe('Opus 4.8 (1M)');
    expect(result.byModelEffort[0].costUsd).toBe(3);
    expect(result.totals.costUsd).toBe(3);
  });

  it('keeps a group with a null model id as its own group without throwing', () => {
    const result = foldDesignAgentUsage([
      group({ modelId: null, modelDisplayName: null, costUsd: 5 }),
      group({ costUsd: 1 }),
    ]);

    expect(result.byModelEffort).toHaveLength(2);
    expect(result.byModelEffort[0]).toMatchObject({ modelId: null, costUsd: 5 });
    expect(result.byModelEffort[1]).toMatchObject({ modelId: 'claude-opus-4-8', costUsd: 1 });
    expect(result.totals.sessionCount).toBe(2);
  });
});
