import { Info, Wallpaper } from 'lucide-react';
import { i18n } from '@lingui/core';
import { msg, plural } from '@lingui/core/macro';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import type { DesignAgentModelEffortUsage, DesignAgentUsage } from '../../../shared/types';
import { baseModelLabel } from '../../../shared/agent/model-id';
import type { UsageMetricMode } from '../../stores/usage-dashboard-store';
import { formatTokenCount } from '../../utils/format-tokens';
import { formatCost } from '../../utils/format-session';
import { Tooltip } from '../Tooltip';

/** One chart color per rank; a seventh model and effort reuses the last. */
const RANK_COLOR_CLASS = ['bg-chart-1', 'bg-chart-2', 'bg-chart-3', 'bg-chart-4', 'bg-chart-5', 'bg-chart-6'] as const;

function colorFor(rank: number): string {
  return RANK_COLOR_CLASS[Math.min(rank, RANK_COLOR_CLASS.length - 1)];
}

/** "Opus 5.5 High": the model's base label and the effort, which reads "default" when the CLI chose it. */
function designAgentEntryName(entry: Pick<DesignAgentModelEffortUsage, 'modelId' | 'modelDisplayName' | 'effort'>): string {
  const model = entry.modelId === null ? i18n._(msg`Unknown model`) : baseModelLabel(entry.modelDisplayName, entry.modelId);
  const effort = entry.effort === null
    ? i18n._(msg({ message: 'default', context: 'agent effort level' }))
    : `${entry.effort.charAt(0).toUpperCase()}${entry.effort.slice(1)}`;
  return `${model} ${effort}`;
}

function entryValue(entry: DesignAgentModelEffortUsage, metric: UsageMetricMode): number {
  return metric === 'cost' ? entry.costUsd : entry.inputTokens + entry.outputTokens;
}

function metricText(value: number, metric: UsageMetricMode): string {
  return metric === 'cost' ? formatCost(value) : formatTokenCount(value);
}

interface DrawnEntry {
  key: string;
  name: string;
  value: number;
  valueText: string;
  title: string;
  colorClass: string;
}

/**
 * What the tasks' Design agents spent in the range (#1453), as its own card
 * beside Background. Unlike Background, this spend is already counted in the
 * tiles and breakdowns above: the card says how much of them it was. The
 * Total on the left, then a lane split by model and effort and its legend,
 * largest first in the selected metric. Under 640px of card the Total stacks
 * above the lane.
 */
export function DesignAgentsCard({ designAgents, metric }: {
  designAgents: DesignAgentUsage;
  metric: UsageMetricMode;
}) {
  const { t } = useLingui();
  const { totals } = designAgents;
  const totalTokens = totals.inputTokens + totals.outputTokens;
  const entries: DrawnEntry[] = [...designAgents.byModelEffort]
    .sort((first, second) => entryValue(second, metric) - entryValue(first, metric))
    .map((entry, rank) => {
      const name = designAgentEntryName(entry);
      const value = entryValue(entry, metric);
      const costText = formatCost(entry.costUsd);
      const toolCallCount = entry.toolCallCount;
      const toolCalls = plural(toolCallCount, { one: '# tool call', other: '# tool calls' });
      const tokens = formatTokenCount(entry.inputTokens + entry.outputTokens);
      return {
        key: `${entry.agent ?? ''}\n${entry.modelId ?? ''}\n${entry.effort ?? ''}`,
        name,
        value,
        valueText: metricText(value, metric),
        title: t`${name}: ${costText}, ${toolCalls}, ${tokens} tokens`,
        colorClass: colorFor(rank),
      };
    });
  const banded = entries.filter((entry) => entry.value > 0);
  const bandSum = banded.reduce((sum, entry) => sum + entry.value, 0);
  const totalValue = metric === 'cost' ? formatCost(totals.costUsd) : formatTokenCount(totalTokens);
  const totalTokensText = formatTokenCount(totalTokens);
  const otherLine = metric === 'cost' ? t`${totalTokensText} tokens` : formatCost(totals.costUsd);

  return (
    <section
      aria-label={t`Design agents`}
      className="@container bg-surface-raised border border-edge rounded-lg px-4 py-3"
      data-testid="design-agents-card"
    >
      <div className="flex items-center gap-2 min-w-0">
        <Wallpaper size={14} className="text-fg-muted flex-shrink-0" aria-hidden />
        <span className="text-[11px] uppercase tracking-wider text-fg-muted flex-shrink-0"><Trans>Design agents</Trans></span>
        <Tooltip label={t`The agents that draw each task's designs, already counted in the totals above`}>
          <button
            type="button"
            aria-label={t`About Design agents`}
            className="flex items-center text-fg-faint hover:text-fg-muted cursor-help"
            data-testid="design-agents-card-about"
          >
            <Info size={12} aria-hidden />
          </button>
        </Tooltip>
      </div>
      <div className="flex flex-col mt-2.5 @[640px]:flex-row">
        <div
          className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 min-w-0 pb-2.5 mb-3 border-b border-edge @[640px]:flex-col @[640px]:flex-nowrap @[640px]:items-start @[640px]:w-[168px] @[640px]:flex-shrink-0 @[640px]:pb-0 @[640px]:mb-0 @[640px]:pr-4 @[640px]:mr-4 @[640px]:border-b-0 @[640px]:border-r"
          data-testid="design-agents-total"
        >
          <span className="text-[11px] uppercase tracking-wider text-fg-muted"><Trans>Total</Trans></span>
          <span className="text-2xl font-semibold tabular-nums leading-8 text-fg" data-testid="design-agents-total-value">{totalValue}</span>
          <span className="text-[11px] text-fg-muted tabular-nums"><Plural value={totals.toolCallCount} one="# tool call" other="# tool calls" /></span>
          <span className="text-[11px] text-fg-faint tabular-nums">{otherLine}</span>
        </div>
        <div className="flex-1 min-w-0 flex flex-col justify-center gap-2.5">
          <div className="flex h-3.5 gap-0.5" data-testid="design-agents-lane">
            {banded.length === 0 ? (
              <div className="flex-1 rounded-[2px] bg-surface-hover" />
            ) : banded.map((entry) => (
              <Tooltip key={entry.key} label={entry.title}>
                <div
                  className={`min-w-[3px] basis-0 rounded-[2px] ${entry.colorClass}`}
                  style={{ flexGrow: entry.value / bandSum }}
                />
              </Tooltip>
            ))}
          </div>
          <div className="flex flex-wrap gap-x-5 gap-y-1.5" data-testid="design-agents-legend">
            {entries.map((entry) => (
              <Tooltip key={entry.key} label={entry.title}>
                <span className="inline-flex items-center gap-1.5 text-xs whitespace-nowrap" data-testid="design-agents-entry">
                  <span
                    className={`w-2.5 h-2.5 rounded-[2px] flex-shrink-0 ${entry.value > 0 ? entry.colorClass : 'border border-fg-faint'}`}
                    aria-hidden
                  />
                  <span className="text-fg-muted">{entry.name}</span>
                  <span className="tabular-nums text-fg-secondary">{entry.valueText}</span>
                </span>
              </Tooltip>
            ))}
          </div>
        </div>
      </div>
    </section>
  );
}
