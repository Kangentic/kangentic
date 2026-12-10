import { useLayoutEffect, useRef, useState } from 'react';
import { Bot, Info } from 'lucide-react';
import { i18n } from '@lingui/core';
import { msg } from '@lingui/core/macro';
import { Trans, useLingui } from '@lingui/react/macro';
import type { BackgroundCallJob, BackgroundCallTotals, BackgroundUsage } from '../../../shared/types';
import { BACKGROUND_CALL_JOB_LABELS } from '../../../shared/usage-stats/background-call-jobs';
import { translateText } from '../../i18n/translate';
import type { UsageMetricMode } from '../../stores/usage-dashboard-store';
import { formatTokenCount } from '../../utils/format-tokens';
import { formatCost } from '../../utils/format-session';
import { Tooltip } from '../Tooltip';
import {
  backgroundCallsTitle,
  backgroundJobTitle,
  backgroundMetricText,
  backgroundTokens,
  formatCallCount,
  legendColumns,
  rankBackgroundJobs,
  type LegendColumnStep,
  type RankedBackgroundJob,
} from './background-display';

/** Each job keeps one chart color whatever its rank, so a job reads the same
 *  on every range. The theme has six chart colors, one per job: a seventh job
 *  fails to typecheck here until it gets a color of its own. */
const JOB_COLOR_CLASS: Record<BackgroundCallJob, string> = {
  condition_check: 'bg-chart-1',
  workflow_step: 'bg-chart-2',
  task_summary: 'bg-chart-3',
  task_title: 'bg-chart-4',
  terminal_name: 'bg-chart-5',
  git_draft: 'bg-chart-6',
};

/** The legend's gap between entries on a line, in px (`gap-x-5`). */
const LEGEND_COLUMN_GAP_PX = 20;

/** The Total's last line: the metric the toggle is NOT showing, so both
 *  totals are on screen whichever way it is set. */
function otherMetricLine(totals: BackgroundCallTotals, metric: UsageMetricMode): string {
  if (metric === 'cost') {
    if (totals.reportedCalls === 0) return '';
    const tokenCount = formatTokenCount(backgroundTokens(totals));
    return i18n._(msg`${tokenCount} tokens`);
  }
  return totals.costUsd === null ? '' : formatCost(totals.costUsd);
}

interface DrawnJob extends RankedBackgroundJob {
  name: string;
  title: string;
  valueText: string | null;
  /** Whether the lane draws a band for the job. The legend's swatch is solid
   *  exactly when it is, so a swatch never names a band the lane lacks. */
  hasBand: boolean;
}

/**
 * One lane split by job, each band as wide as the job's share of the range:
 * 14px tall, 2px gaps and corners, and no transition, so a range or scope
 * change paints flat instead of animating. A job whose agent reported
 * nothing, or reported zero, has no band; with no band at all the lane is an
 * empty track.
 */
function BackgroundLane({ jobs }: { jobs: readonly DrawnJob[] }) {
  const banded = jobs.filter((job) => job.hasBand);
  const sum = banded.reduce((total, job) => total + (job.value ?? 0), 0);
  return (
    <div className="flex h-3.5 gap-0.5" data-testid="background-lane">
      {banded.length === 0 ? (
        <div className="flex-1 rounded-[2px] bg-surface-hover" />
      ) : banded.map((job) => (
        <Tooltip key={job.usage.job} label={job.title}>
          <div
            className={`min-w-[3px] basis-0 rounded-[2px] ${JOB_COLOR_CLASS[job.usage.job]}`}
            style={{ flexGrow: (job.value ?? 0) / sum }}
            data-testid={`background-band-${job.usage.job}`}
          />
        </Tooltip>
      ))}
    </div>
  );
}

/**
 * The legend under the lane: a swatch, the job and its value. One line while
 * it fits; past that, even columns filled top to bottom (`legendColumns`), so
 * no entry is left alone on a row. The step is measured from the entries'
 * own widths, because those follow the translated names.
 */
function BackgroundLegend({ jobs }: { jobs: readonly DrawnJob[] }) {
  const legendRef = useRef<HTMLDivElement>(null);
  const [step, setStep] = useState<LegendColumnStep | null>(null);
  // Re-measure when an entry's text changes, not only when the box resizes.
  const entriesKey = jobs.map((job) => `${job.name}\u0000${job.valueText ?? '-'}`).join('\u0001');

  useLayoutEffect(() => {
    const legend = legendRef.current;
    if (!legend) return;
    const measure = () => {
      const widths = Array.from(legend.children, (entry) => (entry as HTMLElement).offsetWidth);
      const next = legendColumns(widths, legend.clientWidth, LEGEND_COLUMN_GAP_PX);
      setStep((previous) => (
        previous?.columns === next?.columns && previous?.rows === next?.rows ? previous : next
      ));
    };
    // Measure here first: an update set in a layout effect renders before the
    // paint, so the legend never shows a wrapped frame before it settles into
    // columns. An update from the observer's callback renders after a paint,
    // so the observer only follows later resizes of the box.
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(legend);
    return () => observer.disconnect();
  }, [entriesKey]);

  return (
    <div
      ref={legendRef}
      className={step
        ? 'grid grid-flow-col justify-start justify-items-start gap-x-5 gap-y-1.5'
        : 'flex flex-wrap gap-x-5 gap-y-1.5'}
      style={step ? { gridTemplateRows: `repeat(${step.rows}, auto)` } : undefined}
      data-testid="background-legend"
      data-legend-columns={step ? step.columns : jobs.length}
    >
      {jobs.map((job) => (
        <Tooltip key={job.usage.job} label={job.title}>
          <span
            className="inline-flex items-center gap-1.5 text-xs whitespace-nowrap"
            data-testid={`background-job-${job.usage.job}`}
          >
            <span
              className={`w-2.5 h-2.5 rounded-[2px] flex-shrink-0 ${job.hasBand
                ? JOB_COLOR_CLASS[job.usage.job]
                : 'border border-fg-faint'}`}
              data-testid={`background-job-${job.usage.job}-swatch`}
              aria-hidden
            />
            <span className="text-fg-muted">{job.name}</span>
            <span
              className={`tabular-nums ${job.valueText === null ? 'text-fg-faint' : 'text-fg-secondary'}`}
              data-testid={`background-job-${job.usage.job}-value`}
            >
              {job.valueText ?? '-'}
            </span>
          </span>
        </Tooltip>
      ))}
    </div>
  );
}

/**
 * The headless agent calls Kangentic made on the user's behalf in the range
 * (the six jobs in `BACKGROUND_CALL_JOBS`), as their own card under the KPI
 * strip. These are never added to the session tiles above: none of them is a
 * session.
 *
 * The Total on the left, then one lane split by job and a legend of job and
 * value, ranked largest first in the selected metric. A job with no calls in
 * the range is left out, so the card holds however many jobs there are. Each
 * job's calls and models are in its tooltip. Under 640px of card the Total
 * stacks above the lane; it collapses on the card's own width, so it holds at
 * the 964x600 window floor and in the popped-out Usage window.
 */
export function BackgroundCard({ background, metric, loading = false }: {
  background: BackgroundUsage | undefined;
  metric: UsageMetricMode;
  /** No figures for the range yet: the row pulses a bar where its content goes. */
  loading?: boolean;
}) {
  const { t } = useLingui();
  // Optional: a payload cached from an older build has no Background figures,
  // which reads the same as a range with no calls.
  const totals = background?.totals;
  const hasCalls = totals !== undefined && totals.calls > 0;
  const allModels = background ? background.byJob.flatMap((job) => job.models) : [];
  const jobs: DrawnJob[] = background
    ? rankBackgroundJobs(background.byJob, metric).map((ranked) => {
        const name = translateText(BACKGROUND_CALL_JOB_LABELS[ranked.usage.job]);
        return {
          ...ranked,
          name,
          title: backgroundJobTitle(name, ranked.usage, ranked.usage.models),
          valueText: backgroundMetricText(ranked.usage, metric),
          hasBand: ranked.value !== null && ranked.value > 0,
        };
      })
    : [];
  const totalValue = totals ? backgroundMetricText(totals, metric) : null;
  const totalOtherLine = totals ? otherMetricLine(totals, metric) : '';

  return (
    <section
      aria-label={t`Background calls`}
      className="@container bg-surface-raised border border-edge rounded-lg px-4 py-3"
      data-testid="background-card"
    >
      <div className="flex items-center gap-2 min-w-0">
        <Bot size={14} className="text-fg-muted flex-shrink-0" aria-hidden />
        <span className="text-[11px] uppercase tracking-wider text-fg-muted flex-shrink-0"><Trans>Background</Trans></span>
        <Tooltip label={t`Headless agent calls Kangentic makes for you, kept out of the totals above`}>
          <button
            type="button"
            aria-label={t`About background calls`}
            className="flex items-center text-fg-faint hover:text-fg-muted cursor-help"
            data-testid="background-card-about"
          >
            <Info size={12} aria-hidden />
          </button>
        </Tooltip>
      </div>
      {loading ? (
        // The sentence's own box (a text-sm line), so the row keeps its height
        // and never says the range had no calls while its read is out.
        <div className="pt-3.5 pb-1" aria-busy="true" data-testid="background-card-loading">
          <div className="h-5 w-56 max-w-full rounded bg-surface-hover animate-pulse" />
        </div>
      ) : !hasCalls || !background ? (
        <div className="text-sm text-fg-faint pt-3.5 pb-1" data-testid="background-card-empty">
          <Trans>No background calls in this range</Trans>
        </div>
      ) : (
        <div className="flex flex-col mt-2.5 @[640px]:flex-row">
          <Tooltip label={backgroundCallsTitle(background.totals, allModels)}>
            <div
              className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 min-w-0 pb-2.5 mb-3 border-b border-edge @[640px]:flex-col @[640px]:flex-nowrap @[640px]:items-start @[640px]:w-[168px] @[640px]:flex-shrink-0 @[640px]:pb-0 @[640px]:mb-0 @[640px]:pr-4 @[640px]:mr-4 @[640px]:border-b-0 @[640px]:border-r"
              data-testid="background-total"
            >
              <span className="text-[11px] uppercase tracking-wider text-fg-muted"><Trans>Total</Trans></span>
              <span
                className={`text-2xl font-semibold tabular-nums leading-8 ${totalValue === null ? 'text-fg-faint' : 'text-fg'}`}
                data-testid="background-total-value"
              >
                {totalValue ?? '-'}
              </span>
              <span className="text-[11px] text-fg-muted tabular-nums">{formatCallCount(background.totals.calls)}</span>
              {totalOtherLine && <span className="text-[11px] text-fg-faint tabular-nums">{totalOtherLine}</span>}
            </div>
          </Tooltip>
          <div className="flex-1 min-w-0 flex flex-col justify-center gap-2.5">
            <BackgroundLane jobs={jobs} />
            <BackgroundLegend jobs={jobs} />
          </div>
        </div>
      )}
    </section>
  );
}
