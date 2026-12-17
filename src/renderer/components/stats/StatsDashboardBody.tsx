import { startTransition, useCallback, useEffect } from 'react';
import { Info } from 'lucide-react';
import { select } from '@lingui/core/macro';
import { Plural, Trans, useLingui } from '@lingui/react/macro';
import { useProjectStore } from '../../stores/project-store';
import { useSessionStore } from '../../stores/session-store';
import { resolveCostKnown, useUsageDashboardStore } from '../../stores/usage-dashboard-store';
import { formatTokenCount } from '../../utils/format-tokens';
import { ChartCard } from './ChartCard';
import { Tooltip } from '../Tooltip';
import { KpiTiles } from './KpiTiles';
import { BackgroundCard } from './BackgroundCard';
import { DesignAgentsCard } from './DesignAgentsCard';
import { BackgroundHistoryCard } from './BackgroundHistoryCard';
import { BreakdownCard } from './BreakdownCard';
import { PerProjectTable } from './PerProjectTable';
import { StatsFilterRow } from './StatsFilterRow';
import { StatsMetricToggle, StatsMetricTogglePlaceholder } from './StatsMetricToggle';
import { StatsScopePicker } from './StatsScopePicker';
import { useWindowResizing } from '../../hooks/useWindowResizing';
import { motionReduced } from '../../utils/motion-reduced';
import { KngLineAreaChart } from './charts/KngLineAreaChart';
import { KngBarChart } from './charts/KngBarChart';
import { formatBucketLabel, isModelStackEmpty, useStatsData } from './useStatsData';

/** Poll cadence while the page is visible (live watches the trailing window). */
const LIVE_POLL_MS = 15_000;
const PERIOD_POLL_MS = 30_000;
/** Debounce for usage-push-driven refetches (watch new turns land). */
const USAGE_PUSH_DEBOUNCE_MS = 2_000;

function axisCostFormatter(value: number): string {
  if (value >= 100) return `$${Math.round(value)}`;
  if (value >= 1) return `$${value.toFixed(0)}`;
  return `$${value.toFixed(2)}`;
}

/** The cache hit rate axis, fitted to the data, so a band like 96 to 100
 *  keeps a tenth of a percent. */
function axisPercentFormatter(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

const DAY_MS = 86_400_000;

/**
 * A series' bucket width, for a chart title's "per <bucket>". Each title is one
 * whole message that selects on `unit` (minutes fall to its `other` branch),
 * so a translation never pastes a noun into a sentence.
 */
interface BucketWidth {
  unit: 'minutes' | 'hour' | 'day' | 'week';
  minutes: number;
}

function bucketWidth(bucketSizeMs: number): BucketWidth {
  const minutes = Math.round(bucketSizeMs / 60_000);
  if (bucketSizeMs < 3_600_000) return { unit: 'minutes', minutes };
  if (bucketSizeMs < DAY_MS) return { unit: 'hour', minutes };
  if (bucketSizeMs < 7 * DAY_MS) return { unit: 'day', minutes };
  return { unit: 'week', minutes };
}

/**
 * The usage dashboard's toolbar + charts + live-update pipeline (poll floor,
 * usage-push debounce, chart-animation gate), reading purely from stores. Shared
 * between the in-app overlay (StatsPage, which wraps this in its fixed/z-42 chrome)
 * and the pop-out window root (PopOutStatsRoot, which wraps this in
 * PopOutWindowFrame) - the live pipeline is single-sourced here so both hosts get
 * identical behavior with zero duplication.
 */
export function StatsDashboardBody() {
  const { t, i18n } = useLingui();
  const period = useUsageDashboardStore((state) => state.period);
  const scopeKind = useUsageDashboardStore((state) => state.scopeKind);
  const viewedProjectId = useUsageDashboardStore((state) => state.viewedProjectId);
  const drill = useUsageDashboardStore((state) => state.drill);
  const customWindow = useUsageDashboardStore((state) => state.customWindow);
  const metric = useUsageDashboardStore((state) => state.metric);
  const setPeriod = useUsageDashboardStore((state) => state.setPeriod);
  const setScopeKind = useUsageDashboardStore((state) => state.setScopeKind);
  const setViewedProject = useUsageDashboardStore((state) => state.setViewedProject);
  const setDrill = useUsageDashboardStore((state) => state.setDrill);
  const setCustomWindow = useUsageDashboardStore((state) => state.setCustomWindow);
  const setMetric = useUsageDashboardStore((state) => state.setMetric);
  const error = useUsageDashboardStore((state) => state.error);
  const indexRestarting = useUsageDashboardStore((state) => state.indexRestarting);
  const loadDashboardStats = useUsageDashboardStore((state) => state.loadDashboardStats);

  const currentProject = useProjectStore((state) => state.currentProject);
  const projects = useProjectStore((state) => state.projects);
  // Suspend chart data animations while the OS window is actively resizing so
  // layout tracks the drag crisply (a tween re-triggering per resize tick
  // reads as stutter). Animations off, or the web build's reduced motion, turns
  // them off for good: the `.no-motion` class the setting sets reaches CSS
  // only, and these tweens are the chart library's own script. Read on each
  // render, which is when a tween starts.
  const windowResizing = useWindowResizing();
  const animateCharts = !windowResizing && !motionReduced();

  // Poll floor while visible (pause when the window is hidden).
  useEffect(() => {
    const intervalMs = period === 'live' ? LIVE_POLL_MS : PERIOD_POLL_MS;
    const interval = setInterval(() => {
      if (!document.hidden) void loadDashboardStats({ force: true });
    }, intervalMs);
    return () => clearInterval(interval);
  }, [period, loadDashboardStats]);

  // Watch-it-happen: new usage pushes (tokens ticking on running sessions) OR
  // the live session list itself changing (a new spawn, or one finalizing)
  // trigger a debounced refetch - either means the server-merged live overlay
  // (usage-stats-service's liveSessions param) will differ in the next payload.
  useEffect(() => {
    let debounce: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = useSessionStore.subscribe((state, previous) => {
      if (state.sessionUsage === previous.sessionUsage && state.sessions === previous.sessions) return;
      if (debounce) clearTimeout(debounce);
      debounce = setTimeout(() => {
        if (!document.hidden) void loadDashboardStats({ force: true });
      }, USAGE_PUSH_DEBOUNCE_MS);
    });
    return () => {
      unsubscribe();
      if (debounce) clearTimeout(debounce);
    };
  }, [loadDashboardStats]);

  // The effectively-viewed project: an explicit pick from the scope Select
  // wins; otherwise the app's current project.
  const effectiveProjectId = viewedProjectId ?? currentProject?.id ?? null;
  const effectiveScopeKind = scopeKind === 'project' && effectiveProjectId ? 'project' : 'all';
  // The active range's answer, and while its read is out the newest read
  // range's, so the Cost / Tokens switch keeps its place across a range change.
  const costKnownState = useUsageDashboardStore(
    (state) => resolveCostKnown(state.activeKey, state.cache, state.error),
  );
  const costKnown = costKnownState === 'known';
  const effectiveMetric = costKnown ? metric : 'tokens';
  const data = useStatsData(effectiveMetric);
  const payload = data.payload;

  // No figures for this range yet, and none refused: every tile, the Background
  // row and every chart pulse where their content goes, so the page never
  // claims the range recorded nothing while its read is out. That covers the
  // read in flight, the index restarting with nothing cached, and the moment
  // before a window's first read starts. A read that failed shows its error
  // over the empty figures, as before.
  const coldLoading = !payload && !error;
  // A drill or custom window bounds its own range, so live-specific
  // presentation (empty cost cards, token-series-derived chart data) does not apply.
  const isLivePeriod = period === 'live' && !drill && !customWindow;
  const xFormatter = useCallback(
    (ms: number) => formatBucketLabel(ms, payload?.bucketSizeMs ?? 3_600_000),
    [payload?.bucketSizeMs],
  );
  const yFormatter = effectiveMetric === 'cost' ? axisCostFormatter : formatTokenCount;
  // The cumulative chart's x-axis follows the COST-bucket width (not the token
  // width the burn chart's `xFormatter` uses); memoized so KngLineAreaChart's
  // React.memo holds across unrelated StatsDashboardBody re-renders.
  const costXFormatter = useCallback(
    (ms: number) => formatBucketLabel(ms, payload?.costBucketSizeMs ?? DAY_MS),
    [payload?.costBucketSizeMs],
  );
  // The Cost view's stacked bars follow the payload's cost-bucket width: hourly
  // inside a single day ('today' / a day drill), daily for week/month, weekly
  // for all time.
  const costBucket = bucketWidth(payload?.costBucketSizeMs ?? DAY_MS);
  const costBucketUnit = costBucket.unit;
  const costBucketMinutes = costBucket.minutes;

  // Day drill-down: clickable whenever the chart's buckets ARE local days
  // (week/month and short-history All Time). Inside a drill or sub-day
  // granularity there is nothing coarser to drill into.
  const canDrillCostBuckets = !drill && payload?.costBucketSizeMs === DAY_MS;
  const canDrillTokenBuckets = !drill && payload?.bucketSizeMs === DAY_MS;
  const handleDrillDay = useCallback(
    (bucketStartMs: number) => setDrill({ dayStartMs: bucketStartMs }),
    [setDrill],
  );
  // The session's language, as src/renderer/lib/datetime.ts formats dates (an empty locale throws).
  const drillLabel = drill
    ? new Date(drill.dayStartMs).toLocaleDateString(i18n.locale || undefined, { weekday: 'short', month: 'short', day: 'numeric' })
    : null;

  // The two views differ, not only in units. The Cost view charts the session
  // ledger's cost by model and its running total. The Tokens view charts the
  // per-turn ledger, the same source as the Tokens tile, so its bars sum to
  // the tile: tokens by model, then the cache hit rate, which asks what the
  // Cost view cannot (is caching holding up). Both Tokens charts share the
  // token series' grid.
  const isTokensView = effectiveMetric === 'tokens';
  // Live has no finalized costSeries, so its first card is the token-type
  // stack in both views, and the Cost view's running total comes from tokenSeries.
  const perBucketStack = isLivePeriod
    ? data.tokenTypeStack
    : isTokensView ? data.tokenModelStack : data.modelStack;
  // Every series here is dense (a row per bucket, quiet ones at zero), so
  // emptiness is a value check, not a row count.
  const perBucketEmpty = isModelStackEmpty(perBucketStack);
  const cumulativePoints = isLivePeriod ? data.cumulativeFromTokens : data.cumulative;
  const cumulativeEmpty = cumulativePoints.every((point) => point.y === 0);
  // The legend names only series with a bar somewhere: a model with cost and
  // no turn tokens has a slice, and so a series, in both views.
  const legendSeries = perBucketStack.series.filter((entry) =>
    perBucketStack.rows.some((row) => (row[entry.key] as number) > 0));
  const tokenBucket = bucketWidth(payload?.bucketSizeMs ?? DAY_MS);
  const tokenBucketUnit = tokenBucket.unit;
  const tokenBucketMinutes = tokenBucket.minutes;
  // Live buckets are 5 minutes wide: a click would mint a bogus day drill on
  // a 5-minute boundary, so neither Live card is drillable.
  const canDrillTimeCards = !isLivePeriod && (isTokensView ? canDrillTokenBuckets : canDrillCostBuckets);
  const backgroundDays = payload?.background?.byDay ?? [];

  // Chart titles and labels, one whole message per bucket width and metric.
  const tokensPerBucketTitle = select(tokenBucketUnit, {
    hour: 'Tokens per hour by model',
    day: 'Tokens per day by model',
    week: 'Tokens per week by model',
    other: `Tokens per ${tokenBucketMinutes} minutes by model`,
  });
  const costPerBucketTitle = select(costBucketUnit, {
    hour: 'Cost per hour by model',
    day: 'Cost per day by model',
    week: 'Cost per week by model',
    other: `Cost per ${costBucketMinutes} minutes by model`,
  });
  const tokensPerBucketAriaLabel = select(tokenBucketUnit, {
    hour: 'tokens per hour, stacked by model',
    day: 'tokens per day, stacked by model',
    week: 'tokens per week, stacked by model',
    other: `tokens per ${tokenBucketMinutes} minutes, stacked by model`,
  });
  const costPerBucketAriaLabel = select(costBucketUnit, {
    hour: 'cost per hour, stacked by model',
    day: 'cost per day, stacked by model',
    week: 'cost per week, stacked by model',
    other: `cost per ${costBucketMinutes} minutes, stacked by model`,
  });
  const cacheHitRateTitle = select(tokenBucketUnit, {
    hour: 'Cache hit rate per hour',
    day: 'Cache hit rate per day',
    week: 'Cache hit rate per week',
    other: `Cache hit rate per ${tokenBucketMinutes} minutes`,
  });
  const cacheHitRateAriaLabel = select(tokenBucketUnit, {
    hour: 'Cache hit rate per hour over the selected range',
    day: 'Cache hit rate per day over the selected range',
    week: 'Cache hit rate per week over the selected range',
    other: `Cache hit rate per ${tokenBucketMinutes} minutes over the selected range`,
  });
  const byCostMetric = effectiveMetric === 'cost';
  const burnRateTitle = byCostMetric ? t`Burn rate (cost/hr)` : t`Burn rate (tokens/hr)`;
  const burnRateSeriesLabel = byCostMetric ? t`cost/hr` : t`tokens/hr`;
  const burnRateAriaLabel = byCostMetric ? t`Burn rate over time in cost per hour` : t`Burn rate over time in tokens per hour`;
  const skippedProjects = payload?.skippedProjects ?? [];
  const skippedCount = skippedProjects.length;
  const skippedNames = skippedProjects.map((project) => project.projectName || project.projectId).join(', ');

  return (
    <>
      <div className="flex items-center gap-3 flex-wrap px-4 pt-3 pb-2 flex-shrink-0">
        {/* Selecting a project here views its stats without switching the
            app; the metric toggle is hidden when no agent reported cost
            (tokens is forced). */}
        <StatsScopePicker
          projects={projects}
          activeProjectId={effectiveScopeKind === 'project' ? effectiveProjectId : null}
          onSelectAll={() => setScopeKind('all')}
          onSelectProject={setViewedProject}
        />
        {costKnown && (
          <StatsMetricToggle
            metric={effectiveMetric}
            // Non-urgent: re-keying every chart to the other metric is a
            // heavy render; the transition keeps the toggle responsive and
            // lets React time-slice the charts instead of janking the click.
            onChange={(nextMetric) => startTransition(() => setMetric(nextMetric))}
          />
        )}
        {/* Nothing read yet, so whether there is a cost is not known: the
            switch's own size pulses where it goes. */}
        {costKnownState === 'awaiting' && <StatsMetricTogglePlaceholder />}
        <div className="h-4 w-px bg-edge/60 flex-shrink-0" aria-hidden />
        <StatsFilterRow
          period={period}
          onPeriodChange={setPeriod}
          customWindow={customWindow}
          onCustomWindowApply={setCustomWindow}
          onCustomWindowClear={() => setCustomWindow(null)}
          drillLabel={drillLabel}
          onDrillClear={() => setDrill(null)}
        />
      </div>

      <div className="flex-1 overflow-y-auto px-4 pb-4 space-y-3">
        {error && (
          <div className="bg-surface-raised border border-edge rounded-lg px-3 py-2 text-xs text-red-400 flex items-center gap-3" data-testid="stats-error">
            <span className="flex-1"><Trans>Failed to load usage stats: {error}</Trans></span>
            <button
              type="button"
              onClick={() => void loadDashboardStats({ force: true })}
              className="text-fg-muted hover:text-fg cursor-pointer"
            >
              <Trans context="Action">Retry</Trans>
            </button>
          </div>
        )}

        {/* Not an error banner: the worker comes back on its own, and the
            polling above picks it up with no click. */}
        {indexRestarting && (
          <p className="text-xs text-fg-muted" data-testid="stats-index-restarting">
            <Trans>The Knowledge Graph index is restarting. The figures refresh when it is back.</Trans>
          </p>
        )}

        <KpiTiles
          payload={payload}
          period={period}
          scopeKind={effectiveScopeKind}
          effectiveProjectId={effectiveProjectId}
          includeLive={!drill && !customWindow}
          hasCustomWindow={customWindow !== null}
          metric={effectiveMetric}
          tokenSparkline={data.tokenSparkline}
          costSparkline={data.costSparkline}
          burnSparkline={data.burnRate}
          animate={animateCharts}
          loading={coldLoading}
        />

        <BackgroundCard background={payload?.background} metric={effectiveMetric} loading={coldLoading} />

        {/* Live shows the running sessions alone, and Design agents stay out of them (#1453). */}
        {!isLivePeriod && !coldLoading && payload?.designAgents && payload.designAgents.totals.costUsd > 0 && (
          <DesignAgentsCard designAgents={payload.designAgents} metric={effectiveMetric} />
        )}

        <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
          <ChartCard
            title={isLivePeriod
              ? t`Tokens by type`
              : isTokensView ? tokensPerBucketTitle : costPerBucketTitle}
            loading={coldLoading}
            empty={!coldLoading && perBucketEmpty}
            emptyMessage={isLivePeriod ? t`No agent turns recorded in the last 2 hours` : t`No usage recorded yet`}
            testId="chart-daily"
          >
            <div className="h-full flex flex-col">
              {legendSeries.length > 1 && (
                <div className="flex flex-wrap gap-x-3 gap-y-0.5 mb-1 flex-shrink-0" data-testid="chart-daily-legend">
                  {legendSeries.map((entry) => (
                    <span key={entry.key} className="flex items-center gap-1 text-[11px] text-fg-muted">
                      <span
                        aria-hidden
                        className="inline-block w-2 h-2 rounded-full flex-shrink-0"
                        style={{ backgroundColor: `var(${entry.colorVar})` }}
                      />
                      {entry.label}
                    </span>
                  ))}
                </div>
              )}
              <div className="flex-1 min-h-0">
                <KngBarChart
                  series={perBucketStack.series}
                  rows={perBucketStack.rows}
                  yFormatter={isLivePeriod ? formatTokenCount : yFormatter}
                  ariaLabel={isLivePeriod
                    ? t`tokens per 5 minutes, stacked by token type`
                    : isTokensView ? tokensPerBucketAriaLabel : costPerBucketAriaLabel}
                  onBucketClick={canDrillTimeCards ? handleDrillDay : undefined}
                  animate={animateCharts}
                />
              </div>
            </div>
          </ChartCard>

          {isTokensView ? (
            <ChartCard
              title={cacheHitRateTitle}
              subtitle={t`Cache read over all input`}
              loading={coldLoading}
              empty={!coldLoading && data.cacheHitRate.length === 0}
              emptyMessage={isLivePeriod ? t`No input recorded in the last 2 hours` : t`No input recorded in this range`}
              testId="chart-cache-hit-rate"
            >
              <KngLineAreaChart
                points={data.cacheHitRate}
                yDomain={data.cacheHitRateDomain}
                colorVar="--kng-accent"
                yFormatter={axisPercentFormatter}
                xFormatter={xFormatter}
                seriesLabel={t`cache hit rate`}
                ariaLabel={cacheHitRateAriaLabel}
                onBucketClick={canDrillTimeCards ? handleDrillDay : undefined}
                animate={animateCharts}
              />
            </ChartCard>
          ) : (
            <ChartCard
              title={t`Cumulative spend`}
              loading={coldLoading}
              empty={!coldLoading && cumulativeEmpty}
              emptyMessage={isLivePeriod ? t`No spend recorded in the last 2 hours` : t`No usage recorded yet`}
              testId="chart-cumulative"
            >
              <KngLineAreaChart
                points={cumulativePoints}
                colorVar="--kng-accent"
                yFormatter={yFormatter}
                xFormatter={isLivePeriod ? xFormatter : costXFormatter}
                seriesLabel={t`cumulative cost`}
                ariaLabel={t`Cumulative cost over the selected range`}
                onBucketClick={canDrillTimeCards ? handleDrillDay : undefined}
                animate={animateCharts}
              />
            </ChartCard>
          )}
        </div>

        {/* Four columns only when there is a subagent card to fill the fourth;
            otherwise a lone card would sit in a half-empty second row. */}
        <div className={data.bySubagentSlices.length > 0
          ? 'grid grid-cols-1 lg:grid-cols-4 gap-3'
          : 'grid grid-cols-1 lg:grid-cols-3 gap-3'}
        >
          <BreakdownCard
            title={t`By agent`}
            slices={data.byAgentSlices}
            costKnown={costKnown}
            loading={coldLoading}
            testId="breakdown-agent"
            metric={effectiveMetric}
            animate={animateCharts}
          />
          <BreakdownCard
            title={t`By model`}
            slices={data.byModelSlices}
            costKnown={costKnown}
            loading={coldLoading}
            testId="breakdown-model"
            metric={effectiveMetric}
            animate={animateCharts}
          />
          <BreakdownCard
            title={t`By effort`}
            slices={data.byEffortSlices}
            costKnown={costKnown}
            loading={coldLoading}
            testId="breakdown-effort"
            metric={effectiveMetric}
            animate={animateCharts}
          />
          {data.bySubagentSlices.length > 0 && (
            <BreakdownCard
              title={t`By subagent`}
              slices={data.bySubagentSlices}
              // Always false: these rows genuinely have no cost of their own, so
              // this keeps the card on tokens even while the page metric is cost,
              // rather than rendering an all-zero donut.
              costKnown={false}
              loading={coldLoading}
              testId="breakdown-subagent"
              metric={effectiveMetric}
              animate={animateCharts}
            />
          )}
        </div>

        <ChartCard
          title={burnRateTitle}
          loading={coldLoading}
          empty={!coldLoading && data.burnRate.every((point) => point.y === 0)}
          emptyMessage={t`No agent turns recorded in this range`}
          bodyClassName="h-52"
          testId="chart-burn-rate"
        >
          <KngLineAreaChart
            points={data.burnRate}
            colorVar="--kng-accent"
            yFormatter={yFormatter}
            xFormatter={xFormatter}
            seriesLabel={burnRateSeriesLabel}
            ariaLabel={burnRateAriaLabel}
            onBucketClick={canDrillTokenBuckets ? handleDrillDay : undefined}
            animate={animateCharts}
          />
        </ChartCard>

        {/* Hidden with no calls: the Background card above already says so. */}
        {backgroundDays.length > 0 && <BackgroundHistoryCard days={backgroundDays} />}

        {effectiveScopeKind === 'all' && payload?.perProject && (
          <PerProjectTable projects={payload.perProject} metric={effectiveMetric} onProjectClick={setViewedProject} />
        )}

        {skippedCount > 0 && (
          <div className="text-[11px] text-fg-faint" data-testid="stats-skipped-projects">
            <Plural
              value={skippedCount}
              one={`Skipped # project with an unreadable database: ${skippedNames}`}
              other={`Skipped # projects with unreadable databases: ${skippedNames}`}
            />
          </div>
        )}

        {/* First-read caveats collapsed behind an info affordance (visual
            subtraction): the full explanation lives in the hover tooltip. */}
        <Tooltip
          label={[
            t`Cost is API-equivalent list price for the tokens each agent reported, not what a subscription was billed; subscription sessions may report $0.`,
            t`Cost covers finalized sessions plus any currently running, refreshed live as they progress.`,
            t`Tokens are counted per turn and kept apart by type, because cache reads are far larger and far cheaper than fresh input. Per-turn counting started later than cost, so a long range covers less of it.`,
            t`Avg Active is time the agent was working, over the sessions with activity tracking, which is fewer than the Sessions count.`,
            t`Background calls are headless agent calls Kangentic makes for you, such as Condition checks and task titles. None is a session, so none is in the session figures.`,
            t`Design agents draw each task's designs. They are sessions, so their spend is in every figure above, outside Live.`,
          ].join('\n')}
        >
          <p
            className="flex items-center gap-1.5 text-[11px] text-fg-faint w-fit cursor-help"
            data-testid="stats-about-numbers"
          >
            <Info size={12} aria-hidden />
            <Trans>About these numbers</Trans>
          </p>
        </Tooltip>
      </div>
    </>
  );
}
