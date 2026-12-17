import type { DesignAgentModelEffortUsage, DesignAgentUsage, DesignAgentUsageTotals } from '../../shared/types';
import { parseModelId } from '../../shared/agent/model-id';
import type { DesignAgentGroupRow } from '../db/repositories/usage-history-repository';

/**
 * The usage dashboard's Design agents card (#1453), folded from every
 * project's `listDesignAgentGroups` rows. A model with a context-window suffix
 * (`claude-opus-4-8[1m]`) and its plain id are one model, as in the session
 * breakdowns, and the first display name met for a model is the one kept.
 */

function emptyTotals(): DesignAgentUsageTotals {
  return { costUsd: 0, toolCallCount: 0, inputTokens: 0, outputTokens: 0, sessionCount: 0 };
}

function addGroup(totals: DesignAgentUsageTotals, group: DesignAgentGroupRow): void {
  totals.costUsd += group.costUsd;
  totals.toolCallCount += group.toolCallCount;
  totals.inputTokens += group.inputTokens;
  totals.outputTokens += group.outputTokens;
  totals.sessionCount += group.sessionCount;
}

export function foldDesignAgentUsage(groups: readonly DesignAgentGroupRow[]): DesignAgentUsage {
  const totals = emptyTotals();
  const byKey = new Map<string, DesignAgentModelEffortUsage>();
  for (const group of groups) {
    addGroup(totals, group);
    const modelId = group.modelId === null ? null : parseModelId(group.modelId).baseId;
    const key = `${group.agent ?? ''}\n${modelId ?? ''}\n${group.effort ?? ''}`;
    let entry = byKey.get(key);
    if (!entry) {
      entry = { agent: group.agent, modelId, modelDisplayName: group.modelDisplayName, effort: group.effort, ...emptyTotals() };
      byKey.set(key, entry);
    }
    entry.modelDisplayName ??= group.modelDisplayName;
    addGroup(entry, group);
  }
  const byModelEffort = [...byKey.values()].sort((first, second) => second.costUsd - first.costUsd);
  return { totals, byModelEffort };
}
