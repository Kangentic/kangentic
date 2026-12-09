import { i18n } from '@lingui/core';
import { msg, plural } from '@lingui/core/runtime-macro';
import type { BackgroundCallTotals, BackgroundJobUsage, BackgroundModelCount } from '../../../shared/types';
import { BACKGROUND_CALL_JOBS } from '../../../shared/usage-stats/background-call-jobs';
import { baseModelLabel, parseModelId } from '../../../shared/agent/model-id';
import type { UsageMetricMode } from '../../stores/usage-dashboard-store';
import { agentShortName } from '../../utils/agent-display-name';
import { formatTokenCount } from '../../utils/format-tokens';
import { formatCost, formatDuration } from '../../utils/format-session';

/**
 * Display rules shared by the usage dashboard's Background card and its
 * "Background calls by day" table. Pure, so the "not reported" handling is
 * unit tested rather than read off a screenshot.
 *
 * A figure the agent did not report renders as null (the caller draws "-"),
 * never as 0 and never as an estimate: an agent whose CLI prints no usage is
 * stored with NULL tokens and cost, and a 0 here would claim the call was free.
 */

/** Fresh input plus output, the same "tokens" the Tokens tile means. */
export function backgroundTokens(totals: BackgroundCallTotals): number {
  return totals.inputTokens + totals.outputTokens;
}

/** The card's value for a set of calls in the selected metric, or null when
 *  no call in the set reported it. */
export function backgroundMetricText(totals: BackgroundCallTotals, metric: UsageMetricMode): string | null {
  if (metric === 'cost') return totals.costUsd === null ? null : formatCost(totals.costUsd);
  return totals.reportedCalls === 0 ? null : formatTokenCount(backgroundTokens(totals));
}

/** One model as a label: the base model's name (a context-window twin reads
 *  the same), or "<Agent> default" when the CLI reported none and none was
 *  asked for. */
export function backgroundModelLabel(model: BackgroundModelCount): string {
  if (model.modelId !== null) return baseModelLabel(null, parseModelId(model.modelId).baseId);
  const agentName = agentShortName(model.agent);
  return i18n._(msg`${{ agentName }} default`);
}

/** Every model a set of calls ran on, most calls first, without repeats. */
export function backgroundModelLine(models: readonly BackgroundModelCount[]): string {
  return [...new Set(models.map(backgroundModelLabel))].join(', ');
}

/** "N calls", singular at 1, with count separators. */
export function formatCallCount(calls: number): string {
  const callCount = calls.toLocaleString();
  return i18n._(msg`${plural({ calls }, {
    one: msg`${{ callCount }} call`,
    other: msg`${{ callCount }} calls`,
  })}`);
}

/** Average wall time per call: tenths of a second under a minute (a check
 *  takes about 2 s, so whole seconds would hide the difference that matters),
 *  the session duration format above that. */
export function formatAverageCallTime(durationMs: number, calls: number): string {
  if (calls === 0) return '-';
  const averageMs = durationMs / calls;
  return averageMs < 60_000 ? `${(averageMs / 1000).toFixed(1)}s` : formatDuration(averageMs);
}

/**
 * The hover text for a set of calls: what the value line cannot hold. Names
 * which agents reported nothing, rather than suffixing the value, so the
 * value line stays one figure.
 */
export function backgroundCallsTitle(totals: BackgroundCallTotals, models: readonly BackgroundModelCount[]): string {
  if (totals.calls === 0) return i18n._(msg`No calls in this range`);
  // Each part is one whole sentence, so a translation never joins pieces of one.
  const calls = totals.calls;
  const callCount = calls.toLocaleString();
  const failedCount = totals.failedCalls.toLocaleString();
  const parts = [
    totals.failedCalls > 0
      ? i18n._(msg`${plural({ calls }, {
          one: msg`${{ callCount }} call, ${{ failedCount }} failed or timed out (still paid for).`,
          other: msg`${{ callCount }} calls, ${{ failedCount }} failed or timed out (still paid for).`,
        })}`)
      : i18n._(msg`${plural({ calls }, {
          one: msg`${{ callCount }} call.`,
          other: msg`${{ callCount }} calls.`,
        })}`),
  ];
  if (totals.reportedCalls === 0) {
    const agents = [...new Set(models.map((model) => agentShortName(model.agent)))].join(', ');
    parts.push(agents
      ? i18n._(msg`${{ agents }} reported no usage for these calls, so their tokens and cost are not known.`)
      : i18n._(msg`The agent reported no usage for these calls, so their tokens and cost are not known.`));
  } else {
    if (totals.reportedCalls < totals.calls) {
      const reportedCount = totals.reportedCalls.toLocaleString();
      parts.push(i18n._(msg`Usage reported for ${{ reportedCount }} of them.`));
    }
    const freshInput = formatTokenCount(totals.inputTokens);
    const output = formatTokenCount(totals.outputTokens);
    const cacheWrite = formatTokenCount(totals.cacheCreationInputTokens);
    const cacheRead = formatTokenCount(totals.cacheReadInputTokens);
    parts.push(i18n._(msg`${{ freshInput }} fresh input, ${{ output }} output, ${{ cacheWrite }} cache write, ${{ cacheRead }} cache read.`));
  }
  const averageTime = formatAverageCallTime(totals.durationMs, totals.calls);
  parts.push(i18n._(msg`Average ${{ averageTime }} per call.`));
  return parts.join(' ');
}

/** One job's hover text: the job and the models it ran on, then the calls
 *  text every set of calls carries. The card shows only the job's value, so
 *  its call count and model live here. */
export function backgroundJobTitle(
  jobName: string,
  totals: BackgroundCallTotals,
  models: readonly BackgroundModelCount[],
): string {
  const modelLine = backgroundModelLine(models);
  const head = modelLine
    ? i18n._(msg`${{ jobName }}, ${{ modelLine }}.`)
    : i18n._(msg`${{ jobName }}.`);
  return `${head} ${backgroundCallsTitle(totals, models)}`;
}

/** The metric's value for a set of calls as a number, for sizing and
 *  ranking, or null when no call in the set reported it. */
function backgroundMetricValue(totals: BackgroundCallTotals, metric: UsageMetricMode): number | null {
  if (metric === 'cost') return totals.costUsd;
  return totals.reportedCalls === 0 ? null : backgroundTokens(totals);
}

export interface RankedBackgroundJob {
  usage: BackgroundJobUsage;
  /** The selected metric's value, or null when the agent reported none. */
  value: number | null;
}

/**
 * The jobs the Background card draws, in the order it draws them. A job with
 * no calls in the range is left out. The rest rank largest first in the
 * selected metric, so the Cost/Tokens toggle can reorder them, and a job
 * whose agent reported nothing goes last. Ties fall to the call count, then
 * to `BACKGROUND_CALL_JOBS` order, so the order never flickers between
 * renders.
 */
export function rankBackgroundJobs(
  byJob: readonly BackgroundJobUsage[],
  metric: UsageMetricMode,
): RankedBackgroundJob[] {
  return byJob
    .filter((usage) => usage.calls > 0)
    .map((usage) => ({ usage, value: backgroundMetricValue(usage, metric) }))
    .sort((first, second) => {
      if (first.value !== second.value) {
        if (first.value === null) return 1;
        if (second.value === null) return -1;
        return second.value - first.value;
      }
      if (first.usage.calls !== second.usage.calls) return second.usage.calls - first.usage.calls;
      return BACKGROUND_CALL_JOBS.indexOf(first.usage.job) - BACKGROUND_CALL_JOBS.indexOf(second.usage.job);
    });
}

export interface LegendColumnStep {
  columns: number;
  rows: number;
}

/**
 * How the Background card's legend lays out in the width it has. Null when
 * every entry fits on one line, which keeps the plain row. Otherwise columns
 * filled top to bottom: as many columns as the widest entry allows, then as
 * few rows as that needs, then as few columns as those rows need. Four entries
 * split two and two and six split three and three, where wrapping would have
 * left one entry alone under a row of three. Measured rather than set at fixed
 * widths, because the entries are as wide as their translated names.
 */
export function legendColumns(
  itemWidths: readonly number[],
  availableWidth: number,
  columnGap: number,
): LegendColumnStep | null {
  const count = itemWidths.length;
  if (count === 0) return null;
  const oneLine = itemWidths.reduce((sum, width) => sum + width, 0) + columnGap * (count - 1);
  if (oneLine <= availableWidth) return null;
  const widest = Math.max(...itemWidths);
  const fitting = Math.max(1, Math.floor((availableWidth + columnGap) / (widest + columnGap)));
  const rows = Math.ceil(count / Math.min(fitting, count));
  return { columns: Math.ceil(count / rows), rows };
}
