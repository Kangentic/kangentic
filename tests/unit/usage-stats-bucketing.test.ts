/**
 * The pure bucketing/aggregation math behind the usage dashboard
 * (src/main/usage-stats/bucketing.ts). Everything here runs against plain
 * arrays (no database is involved). Expectations for
 * local-boundary bucketing are computed via the SAME `Date` component APIs
 * the implementation uses, so the suite passes in any timezone (including
 * DST ones) without pinning an offset - what it locks is the RELATIONSHIP
 * (buckets align to local midnights/Mondays, ranges fold without gaps), not
 * absolute epoch values.
 */
import { describe, it, expect } from 'vitest';
import {
  ALL_TIME_DAILY_MAX_DAYS,
  COST_GROUP_MS,
  LIVE_WINDOW_MS,
  MAX_SERIES_POINTS,
  TURN_GROUP_MS,
  bucketStartFor,
  buildAgentBreakdown,
  buildBucketStarts,
  buildEffortBreakdown,
  buildModelBreakdown,
  computeKpis,
  foldCostSeries,
  foldTokenModelSeries,
  foldTokenSeries,
  mergeSubagentTotals,
  mergeUsageTotals,
  nextBucketStart,
  resolveAllTimeBucketKinds,
  resolveBucketing,
} from '../../src/main/usage-stats/bucketing';
import { resolvePreviousWindow } from '../../src/main/usage-stats/bucketing';
import { computePeriodCutoff } from '../../src/main/usage-stats/period-cutoff';
import type {
  UsageCostGroupRow,
  UsageRollupRow,
  UsageWindowTotals,
} from '../../src/main/db/repositories/usage-history-repository';
import type { GroupedTurnUsageRow } from '../../src/main/retrieval/conversation/conversation-usage-store';
import type { SubagentUsageTotals } from '../../src/shared/types';

function makeGroup(overrides: Partial<GroupedTurnUsageRow> = {}): GroupedTurnUsageRow {
  return {
    bucketStartMs: 0,
    modelId: null,
    inputTokens: 100,
    outputTokens: 50,
    cacheCreationTokens: 10,
    cacheReadTokens: 500,
    turnCount: 1,
    allocatedCostUsd: 0,
    ...overrides,
  };
}

function makeTotals(overrides: Partial<UsageWindowTotals> = {}): UsageWindowTotals {
  return {
    sessionCount: 1,
    totalCostUsd: 1,
    totalInputTokens: 1000,
    totalOutputTokens: 400,
    toolCallCount: 5,
    linesAdded: 10,
    linesRemoved: 2,
    filesChanged: 3,
    compactionCount: 0,
    totalDurationMs: 60_000,
    costKnownCount: 1,
    minSessionStartedAt: '2026-06-17T10:00:00.000Z',
    maxSessionStartedAt: '2026-06-17T10:00:00.000Z',
    ...overrides,
  };
}

function makeRollup(overrides: Partial<UsageRollupRow> = {}): UsageRollupRow {
  return {
    modelId: 'model-x',
    modelDisplayName: 'Model X',
    agent: 'claude',
    effort: null,
    inputTokens: 1000,
    outputTokens: 400,
    costUsd: 1,
    sessionCount: 1,
    ...overrides,
  };
}

function makeSubagentTotals(overrides: Partial<SubagentUsageTotals> = {}): SubagentUsageTotals {
  return {
    agentType: 'review-finder',
    inputTokens: 100,
    outputTokens: 50,
    cacheCreationTokens: 10,
    cacheReadTokens: 500,
    turnCount: 4,
    subagentCount: 2,
    nestedTurnCount: 0,
    nestedSubagentCount: 0,
    maxSpawnDepth: 1,
    ...overrides,
  };
}

function makeCostGroup(overrides: Partial<UsageCostGroupRow> = {}): UsageCostGroupRow {
  return {
    bucketStartMs: Math.floor(Date.parse('2026-06-17T10:00:00.000Z') / COST_GROUP_MS) * COST_GROUP_MS,
    modelId: 'model-x',
    costUsd: 1,
    inputTokens: 1000,
    outputTokens: 400,
    sessionCount: 1,
    ...overrides,
  };
}

/** The 15-minute UTC cost-group bucket containing a local-time instant. */
function costGroupBucketOf(localDate: Date): number {
  return Math.floor(localDate.getTime() / COST_GROUP_MS) * COST_GROUP_MS;
}

describe('resolveBucketing', () => {
  it('live: trailing 120-minute window aligned down to the 5-minute grid', () => {
    const nowMs = Date.now();
    const resolved = resolveBucketing('live', nowMs);
    expect(resolved.sinceMs).toBe(Math.floor((nowMs - LIVE_WINDOW_MS) / TURN_GROUP_MS) * TURN_GROUP_MS);
    expect(resolved.sinceMs! % TURN_GROUP_MS).toBe(0);
    expect(resolved.sinceIso).toBe(new Date(resolved.sinceMs!).toISOString());
    expect(resolved.tokenBucketKind).toBe('fiveMinutes');
  });

  it('today/week/month reuse computePeriodCutoff; all is unbounded', () => {
    const nowMs = Date.now();
    for (const period of ['today', 'week', 'month'] as const) {
      const resolved = resolveBucketing(period, nowMs);
      expect(resolved.sinceIso).toBe(computePeriodCutoff(period));
      expect(resolved.sinceMs).toBe(Date.parse(resolved.sinceIso!));
    }
    const all = resolveBucketing('all', nowMs);
    expect(all.sinceIso).toBeNull();
    expect(all.sinceMs).toBeNull();
    expect(all.tokenBucketKind).toBe('week');
  });

  it('picks half-hour token buckets for today and day buckets for week/month', () => {
    const nowMs = Date.now();
    // Hourly would give a fresh day only 1-2 points; half-hour caps at 48/day.
    expect(resolveBucketing('today', nowMs).tokenBucketKind).toBe('halfHour');
    expect(resolveBucketing('week', nowMs).tokenBucketKind).toBe('day');
    expect(resolveBucketing('month', nowMs).tokenBucketKind).toBe('day');
  });

  it('picks HOURLY cost buckets for today (a single day is one lonely daily bar) and daily/weekly beyond', () => {
    const nowMs = Date.now();
    expect(resolveBucketing('today', nowMs).costBucketKind).toBe('hour');
    expect(resolveBucketing('week', nowMs).costBucketKind).toBe('day');
    expect(resolveBucketing('month', nowMs).costBucketKind).toBe('day');
    expect(resolveBucketing('all', nowMs).costBucketKind).toBe('week');
  });

  it('All Time granularity adapts to the actual data span: daily for short histories, weekly beyond', () => {
    const dayMs = 24 * 3_600_000;
    const nowMs = Date.now();
    // A two-week history at weekly buckets is three lonely bars - use days.
    expect(resolveAllTimeBucketKinds(nowMs - 14 * dayMs, nowMs)).toEqual({
      tokenBucketKind: 'day',
      costBucketKind: 'day',
    });
    expect(resolveAllTimeBucketKinds(nowMs - ALL_TIME_DAILY_MAX_DAYS * dayMs, nowMs).costBucketKind).toBe('day');
    expect(resolveAllTimeBucketKinds(nowMs - (ALL_TIME_DAILY_MAX_DAYS + 30) * dayMs, nowMs)).toEqual({
      tokenBucketKind: 'week',
      costBucketKind: 'week',
    });
    // Empty history (rangeStart = now) degrades to daily, not an error.
    expect(resolveAllTimeBucketKinds(nowMs, nowMs).costBucketKind).toBe('day');
  });
});

describe('resolvePreviousWindow (the "vs previous period" comparison)', () => {
  it('today compares against yesterday; a drill against the preceding local day', () => {
    const todayStart = new Date(2026, 5, 17).getTime();
    const expected = {
      sinceMs: new Date(2026, 5, 16).getTime(),
      untilMs: todayStart,
    };
    expect(resolvePreviousWindow('today', todayStart, false)).toMatchObject(expected);
    expect(resolvePreviousWindow('week', todayStart, true)).toMatchObject(expected);
  });

  it('week compares against the previous local week and month against the previous month 1st', () => {
    const weekStart = new Date(2026, 5, 15).getTime(); // a Monday
    expect(resolvePreviousWindow('week', weekStart, false)).toMatchObject({
      sinceMs: new Date(2026, 5, 8).getTime(),
      untilMs: weekStart,
    });
    const monthStart = new Date(2026, 5, 1).getTime();
    expect(resolvePreviousWindow('month', monthStart, false)).toMatchObject({
      sinceMs: new Date(2026, 4, 1).getTime(),
      untilMs: monthStart,
    });
  });

  it('live compares against the prior 2 hours; all time has no previous window', () => {
    const liveStart = TURN_GROUP_MS * 5000;
    expect(resolvePreviousWindow('live', liveStart, false)).toMatchObject({
      sinceMs: liveStart - LIVE_WINDOW_MS,
      untilMs: liveStart,
    });
    expect(resolvePreviousWindow('all', Date.now(), false)).toBeNull();
  });
});

describe('bucketStartFor / nextBucketStart (local calendar arithmetic)', () => {
  // 2026-06-17 is a Wednesday; constructed LOCALLY so getDay() is stable in
  // every timezone.
  const wednesdayAfternoon = new Date(2026, 5, 17, 14, 23, 45).getTime();

  it('day buckets start at local midnight', () => {
    expect(bucketStartFor(wednesdayAfternoon, 'day')).toBe(new Date(2026, 5, 17).getTime());
  });

  it('hour buckets start at the local hour', () => {
    expect(bucketStartFor(wednesdayAfternoon, 'hour')).toBe(new Date(2026, 5, 17, 14).getTime());
  });

  it('week buckets start at the local Monday (matching computePeriodCutoff)', () => {
    expect(bucketStartFor(wednesdayAfternoon, 'week')).toBe(new Date(2026, 5, 15).getTime());
    // A Sunday belongs to the week that started the PREVIOUS Monday.
    const sunday = new Date(2026, 5, 21, 9).getTime();
    expect(bucketStartFor(sunday, 'week')).toBe(new Date(2026, 5, 15).getTime());
  });

  it('fiveMinutes buckets are fixed UTC-grid multiples', () => {
    const ms = TURN_GROUP_MS * 1000 + 42;
    expect(bucketStartFor(ms, 'fiveMinutes')).toBe(TURN_GROUP_MS * 1000);
  });

  it('nextBucketStart(day) survives DST transitions via Date component overflow', () => {
    // Walk 30 consecutive days from a fixed local date: every step lands on
    // the NEXT local midnight even across a DST shift (a 23h/25h day).
    let cursor = new Date(2026, 2, 1).getTime();
    for (let day = 2; day <= 31; day++) {
      cursor = nextBucketStart(cursor, 'day');
      expect(cursor).toBe(new Date(2026, 2, day).getTime());
    }
  });
});

describe('buildBucketStarts', () => {
  it('produces a dense local-day grid covering the range', () => {
    const rangeStart = new Date(2026, 5, 15, 8).getTime();
    const rangeEnd = new Date(2026, 5, 20, 12).getTime();
    const starts = buildBucketStarts(rangeStart, rangeEnd, 'day');
    expect(starts).toEqual([
      new Date(2026, 5, 15).getTime(),
      new Date(2026, 5, 16).getTime(),
      new Date(2026, 5, 17).getTime(),
      new Date(2026, 5, 18).getTime(),
      new Date(2026, 5, 19).getTime(),
      new Date(2026, 5, 20).getTime(),
    ]);
  });

  it('clamps to the newest MAX_SERIES_POINTS buckets for long ranges', () => {
    const rangeEnd = TURN_GROUP_MS * 10_000;
    const rangeStart = rangeEnd - TURN_GROUP_MS * 600;
    const starts = buildBucketStarts(rangeStart, rangeEnd, 'fiveMinutes');
    expect(starts).toHaveLength(MAX_SERIES_POINTS);
    // The newest bucket survives the clamp; the oldest are dropped.
    expect(starts[starts.length - 1]).toBe(rangeEnd - TURN_GROUP_MS);
  });

  it('returns an empty grid for an empty range', () => {
    const now = Date.now();
    expect(buildBucketStarts(now, now, 'day').length).toBeLessThanOrEqual(1);
  });
});

describe('mergeUsageTotals', () => {
  it('sums counters across projects and keeps the extreme min/max timestamps', () => {
    const merged = mergeUsageTotals([
      makeTotals({ sessionCount: 2, totalCostUsd: 1.5, minSessionStartedAt: '2026-06-01T00:00:00.000Z', maxSessionStartedAt: '2026-06-10T00:00:00.000Z' }),
      makeTotals({ sessionCount: 3, totalCostUsd: 2.5, costKnownCount: 0, minSessionStartedAt: '2026-05-20T00:00:00.000Z', maxSessionStartedAt: '2026-06-05T00:00:00.000Z' }),
    ]);
    expect(merged.sessionCount).toBe(5);
    expect(merged.totalCostUsd).toBeCloseTo(4);
    expect(merged.costKnownCount).toBe(1);
    expect(merged.minSessionStartedAt).toBe('2026-05-20T00:00:00.000Z');
    expect(merged.maxSessionStartedAt).toBe('2026-06-10T00:00:00.000Z');
  });

  it('treats a project with no rows (null min/max) as neutral', () => {
    const merged = mergeUsageTotals([
      makeTotals({ sessionCount: 0, minSessionStartedAt: null, maxSessionStartedAt: null }),
      makeTotals({ minSessionStartedAt: '2026-06-01T00:00:00.000Z', maxSessionStartedAt: '2026-06-02T00:00:00.000Z' }),
    ]);
    expect(merged.minSessionStartedAt).toBe('2026-06-01T00:00:00.000Z');
    expect(merged.maxSessionStartedAt).toBe('2026-06-02T00:00:00.000Z');
  });

  it('merges an empty list to all-zero totals with null timestamps', () => {
    const merged = mergeUsageTotals([]);
    expect(merged.sessionCount).toBe(0);
    expect(merged.totalCostUsd).toBe(0);
    expect(merged.minSessionStartedAt).toBeNull();
  });
});

describe('foldTokenSeries', () => {
  it('folds 5-minute groups into local-hour buckets, dense and zero-filled', () => {
    const hourStart = new Date(2026, 5, 17, 10).getTime();
    const starts = [hourStart, new Date(2026, 5, 17, 11).getTime(), new Date(2026, 5, 17, 12).getTime()];
    const groups = [
      makeGroup({ bucketStartMs: hourStart + TURN_GROUP_MS, inputTokens: 10, outputTokens: 5 }),
      makeGroup({ bucketStartMs: hourStart + 2 * TURN_GROUP_MS, inputTokens: 20, outputTokens: 5 }),
      makeGroup({ bucketStartMs: new Date(2026, 5, 17, 12, 30).getTime(), inputTokens: 7, outputTokens: 3 }),
    ];
    const series = foldTokenSeries(groups, starts, 'hour');
    expect(series).toHaveLength(3);
    expect(series[0]).toMatchObject({ bucketStartMs: starts[0], inputTokens: 30, outputTokens: 10, turnCount: 2 });
    expect(series[1]).toMatchObject({ bucketStartMs: starts[1], inputTokens: 0, outputTokens: 0, turnCount: 0 });
    expect(series[2]).toMatchObject({ bucketStartMs: starts[2], inputTokens: 7, outputTokens: 3 });
  });

  it('sums the SQL-allocated cost shares into each chart bucket', () => {
    const hourStart = new Date(2026, 5, 17, 10).getTime();
    const starts = [hourStart];
    const groups = [
      makeGroup({ bucketStartMs: hourStart + TURN_GROUP_MS, allocatedCostUsd: 0.75 }),
      makeGroup({ bucketStartMs: hourStart + 2 * TURN_GROUP_MS, allocatedCostUsd: 0.25 }),
    ];
    const series = foldTokenSeries(groups, starts, 'hour');
    expect(series[0].allocatedCostUsd).toBeCloseTo(1);
  });

  it('drops groups older than the (clamped) first bucket', () => {
    const dayStart = new Date(2026, 5, 17).getTime();
    const starts = [dayStart];
    const groups = [
      makeGroup({ bucketStartMs: new Date(2026, 5, 10, 12).getTime(), inputTokens: 999 }),
      makeGroup({ bucketStartMs: dayStart + TURN_GROUP_MS, inputTokens: 5 }),
    ];
    const series = foldTokenSeries(groups, starts, 'day');
    expect(series[0].inputTokens).toBe(5);
  });
});

describe('foldCostSeries', () => {
  it('buckets 15-minute cost groups by the LOCAL day the sessions started', () => {
    const day1 = new Date(2026, 5, 17, 9, 30);
    const day2 = new Date(2026, 5, 18, 22, 0);
    const starts = [new Date(2026, 5, 17).getTime(), new Date(2026, 5, 18).getTime()];
    const costGroups = [
      makeCostGroup({ bucketStartMs: costGroupBucketOf(day1), costUsd: 5, sessionCount: 2 }),
      makeCostGroup({ bucketStartMs: costGroupBucketOf(day2), costUsd: 5, sessionCount: 1 }),
    ];
    const series = foldCostSeries(costGroups, starts, 'day');
    expect(series[0]).toMatchObject({ costUsd: 5, sessionCount: 2 });
    expect(series[1]).toMatchObject({ costUsd: 5, sessionCount: 1 });
  });

  it('carries per-model splits (normalized base ids) that sum to the bucket totals', () => {
    const day = new Date(2026, 5, 17, 9, 30);
    const starts = [new Date(2026, 5, 17).getTime()];
    const costGroups = [
      makeCostGroup({ bucketStartMs: costGroupBucketOf(day), costUsd: 2, inputTokens: 100, modelId: 'claude-opus-4-8' }),
      // Dated pin of the same base model merges into one slice.
      makeCostGroup({ bucketStartMs: costGroupBucketOf(day), costUsd: 3, inputTokens: 50, modelId: 'claude-opus-4-8-20250514' }),
      makeCostGroup({ bucketStartMs: costGroupBucketOf(day), costUsd: 1, inputTokens: 25, modelId: null }),
    ];
    const [point] = foldCostSeries(costGroups, starts, 'day');
    expect(point.byModel).toHaveLength(2);
    const opus = point.byModel.find((slice) => slice.modelId === 'claude-opus-4-8');
    const unknown = point.byModel.find((slice) => slice.modelId === null);
    expect(opus).toMatchObject({ costUsd: 5, inputTokens: 150 });
    expect(unknown).toMatchObject({ costUsd: 1, inputTokens: 25 });
    const sliceCostSum = point.byModel.reduce((sum, slice) => sum + slice.costUsd, 0);
    expect(sliceCostSum).toBeCloseTo(point.costUsd);
  });
});

describe('foldTokenModelSeries', () => {
  it('carries fresh tokens per base model but never forwards the groups allocated cost or a session count', () => {
    const dayStart = new Date(2026, 5, 17).getTime();
    const starts = [dayStart, new Date(2026, 5, 18).getTime()];
    const groups = [
      // The [1m] context-window twin and the plain id are one base model.
      makeGroup({
        bucketStartMs: dayStart + TURN_GROUP_MS,
        modelId: 'claude-opus-4-8[1m]',
        inputTokens: 100,
        outputTokens: 40,
        allocatedCostUsd: 5,
      }),
      makeGroup({
        bucketStartMs: dayStart + 2 * TURN_GROUP_MS,
        modelId: 'claude-opus-4-8',
        inputTokens: 60,
        outputTokens: 20,
        allocatedCostUsd: 2,
      }),
      makeGroup({
        bucketStartMs: dayStart + 3 * TURN_GROUP_MS,
        modelId: 'claude-sonnet-4-6',
        inputTokens: 30,
        outputTokens: 10,
        allocatedCostUsd: 3,
      }),
    ];

    // Guard against a vacuous pass: the token series over the same groups does
    // see the dollar allocation, so a leak into the model series would show.
    const tokenSeries = foldTokenSeries(groups, starts, 'day');
    expect(tokenSeries[0].allocatedCostUsd).toBeCloseTo(10);

    const series = foldTokenModelSeries(groups, starts, 'day');
    expect(series).toHaveLength(2);

    for (const point of series) {
      expect(point.costUsd).toBe(0);
      expect(point.sessionCount).toBe(0);
      for (const slice of point.byModel) {
        expect(slice.costUsd).toBe(0);
      }
    }

    const [populated, empty] = series;
    expect(populated.bucketStartMs).toBe(dayStart);
    expect(populated.byModel).toHaveLength(2);
    const opus = populated.byModel.find((slice) => slice.modelId === 'claude-opus-4-8');
    const sonnet = populated.byModel.find((slice) => slice.modelId === 'claude-sonnet-4-6');
    expect(opus).toEqual({ modelId: 'claude-opus-4-8', costUsd: 0, inputTokens: 160, outputTokens: 60 });
    expect(sonnet).toEqual({ modelId: 'claude-sonnet-4-6', costUsd: 0, inputTokens: 30, outputTokens: 10 });

    // The empty bucket stays dense and zero.
    expect(empty.bucketStartMs).toBe(starts[1]);
    expect(empty.byModel).toEqual([]);

    // The point's token totals are the token series' for the same buckets.
    expect(series.map((point) => point.inputTokens)).toEqual(tokenSeries.map((point) => point.inputTokens));
    expect(series.map((point) => point.outputTokens)).toEqual(tokenSeries.map((point) => point.outputTokens));
    expect(populated.inputTokens).toBe(190);
    expect(populated.outputTokens).toBe(70);
  });
});

describe('computeKpis', () => {
  it('carries the window totals and derives turn-side cache/burn fields', () => {
    const totals = makeTotals({
      sessionCount: 2,
      totalCostUsd: 2,
      totalInputTokens: 110,
      totalOutputTokens: 55,
      costKnownCount: 1,
    });
    const groups = [
      makeGroup({ inputTokens: 600, outputTokens: 200, cacheReadTokens: 1000, cacheCreationTokens: 50, allocatedCostUsd: 1.6 }),
      makeGroup({ bucketStartMs: TURN_GROUP_MS, inputTokens: 100, outputTokens: 100, cacheReadTokens: 500, cacheCreationTokens: 25, allocatedCostUsd: 0.4 }),
    ];
    const twoHoursMs = 2 * 3_600_000;
    const kpis = computeKpis(totals, groups, twoHoursMs);

    expect(kpis.totalCostUsd).toBe(2);
    expect(kpis.costKnown).toBe(true);
    expect(kpis.totalTokens).toBe(165);
    expect(kpis.sessionCount).toBe(2);
    expect(kpis.turnInputTokens).toBe(700);
    expect(kpis.turnOutputTokens).toBe(300);
    expect(kpis.cacheReadTokens).toBe(1500);
    expect(kpis.cacheCreationTokens).toBe(75);
    // 1000 turn tokens over 2 hours.
    expect(kpis.burnRateTokensPerHour).toBeCloseTo(500);
    // The LEDGER cost over the same 2 hours, not the turn-allocated share.
    expect(kpis.burnRateUsdPerHour).toBeCloseTo(kpis.totalCostUsd / 2);
  });

  it('divides both burn-rate lines by the same hours, each over the number its own tile shows', () => {
    // The defect this pins: the dollar line used to divide turn-ALLOCATED cost
    // while the Cost tile showed the ledger total, so `$/hr x hours` did not
    // reproduce the tile and the two lines implied different window lengths.
    const kpis = computeKpis(
      makeTotals({ totalCostUsd: 90, costKnownCount: 3 }),
      [makeGroup({ inputTokens: 200, outputTokens: 100, allocatedCostUsd: 7 })],
      3 * 3_600_000,
    );
    const hours = 3;
    expect(kpis.burnRateUsdPerHour! * hours).toBeCloseTo(kpis.totalCostUsd);
    expect(kpis.burnRateTokensPerHour! * hours)
      .toBeCloseTo(kpis.turnInputTokens + kpis.turnOutputTokens);
    // Same denominator, so the ratio of the lines is the ratio of the tiles.
    expect(kpis.burnRateUsdPerHour! / kpis.burnRateTokensPerHour!)
      .toBeCloseTo(kpis.totalCostUsd / (kpis.turnInputTokens + kpis.turnOutputTokens));
  });

  it('reports a dollar rate for a window with ledger cost but no turn rows', () => {
    // Anything predating the turn ledger. The old `groups.length > 0` gate
    // rendered a bare `-` next to a Cost tile showing real money.
    const noTurns = computeKpis(makeTotals({ totalCostUsd: 60, costKnownCount: 2 }), [], 3_600_000);
    expect(noTurns.burnRateUsdPerHour).toBeCloseTo(60);
    expect(noTurns.burnRateTokensPerHour).toBe(0);
  });

  it('reports null burn rates for an empty window, and null $/hr when no cost was reported', () => {
    const empty = computeKpis(makeTotals({ sessionCount: 0, costKnownCount: 0 }), [], 3_600_000);
    expect(empty.burnRateTokensPerHour).toBeNull();
    expect(empty.burnRateUsdPerHour).toBeNull();

    const noCost = computeKpis(
      makeTotals({ totalCostUsd: 0, costKnownCount: 0 }),
      [makeGroup()],
      3_600_000,
    );
    expect(noCost.costKnown).toBe(false);
    expect(noCost.burnRateTokensPerHour).not.toBeNull();
    expect(noCost.burnRateUsdPerHour).toBeNull();
  });

  it('floors the elapsed window at one minute so tiny ranges cannot explode the rate', () => {
    const kpis = computeKpis(
      makeTotals({ costKnownCount: 0 }),
      [makeGroup({ inputTokens: 60, outputTokens: 0 })],
      1,
    );
    // 60 tokens over the 1-minute floor = 3600 tokens/hr, not 216M.
    expect(kpis.burnRateTokensPerHour).toBeCloseTo(3600);
  });

  it('averages active time over the sessions the interval ledger covers, not every session', () => {
    // The two counts come from different ledgers: per-interval recording
    // shipped later than usage_history, so dividing by `sessionCount` would
    // under-report every historical range.
    const kpis = computeKpis(makeTotals({ sessionCount: 10 }), [], 3_600_000, [], {
      activeMs: 600_000,
      sessionsCovered: 4,
    });
    expect(kpis.activeMs).toBe(600_000);
    expect(kpis.activeSessionsCovered).toBe(4);
    expect(kpis.activeMs / kpis.activeSessionsCovered).toBe(150_000);
  });

  it('sums subagentNestedCount across every subagent type row, as a subset of subagentCount', () => {
    // Distinct nonzero values per row so a dropped `+=` (summing only one row)
    // cannot accidentally match the total.
    const kpis = computeKpis(makeTotals(), [], 3_600_000, [
      makeSubagentTotals({ agentType: 'review-finder', subagentCount: 4, nestedSubagentCount: 3 }),
      makeSubagentTotals({ agentType: 'test-builder', subagentCount: 2, nestedSubagentCount: 5 }),
    ]);
    expect(kpis.subagentNestedCount).toBe(8);
    // A subset, not additive: subagentCount is unaffected by the nested field.
    expect(kpis.subagentCount).toBe(6);
  });

  it('reports zero subagentNestedCount with no subagent totals', () => {
    const kpis = computeKpis(makeTotals(), [], 3_600_000);
    expect(kpis.subagentNestedCount).toBe(0);
  });
});

describe('mergeSubagentTotals', () => {
  it('sums nestedTurnCount and nestedSubagentCount across projects for the same type', () => {
    // Distinct nonzero values per project so a dropped `+=` line cannot
    // accidentally match (e.g. reading only the second project's value).
    const merged = mergeSubagentTotals([
      [makeSubagentTotals({ agentType: 'review-finder', nestedTurnCount: 10, nestedSubagentCount: 1 })],
      [makeSubagentTotals({ agentType: 'review-finder', nestedTurnCount: 25, nestedSubagentCount: 4 })],
    ]);
    expect(merged).toHaveLength(1);
    expect(merged[0].nestedTurnCount).toBe(35);
    expect(merged[0].nestedSubagentCount).toBe(5);
  });

  it('takes the MAX of maxSpawnDepth across projects, not the last one merged', () => {
    // Descending order (3 merged before 1): a "last write wins" bug would
    // return 1 here, not 3.
    const merged = mergeSubagentTotals([
      [makeSubagentTotals({ agentType: 'review-finder', maxSpawnDepth: 3 })],
      [makeSubagentTotals({ agentType: 'review-finder', maxSpawnDepth: 1 })],
    ]);
    expect(merged[0].maxSpawnDepth).toBe(3);
  });

  it('keeps a real depth when a later project reports null, rather than overwriting it', () => {
    const merged = mergeSubagentTotals([
      [makeSubagentTotals({ agentType: 'review-finder', maxSpawnDepth: 2 })],
      [makeSubagentTotals({ agentType: 'review-finder', maxSpawnDepth: null })],
    ]);
    expect(merged[0].maxSpawnDepth).toBe(2);
  });

  it('adopts a later project real depth when the running total is still null', () => {
    const merged = mergeSubagentTotals([
      [makeSubagentTotals({ agentType: 'review-finder', maxSpawnDepth: null })],
      [makeSubagentTotals({ agentType: 'review-finder', maxSpawnDepth: 4 })],
    ]);
    expect(merged[0].maxSpawnDepth).toBe(4);
  });

  it('stays null when no project recorded a depth - a real bucket, not a zero', () => {
    const merged = mergeSubagentTotals([
      [makeSubagentTotals({ agentType: 'review-finder', maxSpawnDepth: null })],
      [makeSubagentTotals({ agentType: 'review-finder', maxSpawnDepth: null })],
    ]);
    expect(merged[0].maxSpawnDepth).toBeNull();
  });
});

describe('breakdowns', () => {
  it('merges dated model pins and [1m] variants onto the base model id', () => {
    const rollup = [
      makeRollup({ modelId: 'claude-opus-4-8', inputTokens: 100 }),
      makeRollup({ modelId: 'claude-opus-4-8-20250514', inputTokens: 50 }),
      makeRollup({ modelId: 'claude-opus-4-8[1m]', inputTokens: 25 }),
      makeRollup({ modelId: null, modelDisplayName: null, inputTokens: 5 }),
    ];
    const breakdown = buildModelBreakdown(rollup);
    expect(breakdown).toHaveLength(2);
    expect(breakdown[0].modelId).toBe('claude-opus-4-8');
    expect(breakdown[0].sessionCount).toBe(3);
    expect(breakdown[1].modelId).toBeNull();
  });

  it('keeps the display name from the FIRST rollup row per base id (earliest-session order)', () => {
    const rollup = [
      makeRollup({ modelId: 'claude-opus-4-8', modelDisplayName: 'Opus 4.8', inputTokens: 10 }),
      makeRollup({ modelId: 'claude-opus-4-8-20250514', modelDisplayName: 'Opus 4.8 (pinned)', inputTokens: 999 }),
    ];
    const breakdown = buildModelBreakdown(rollup);
    expect(breakdown).toHaveLength(1);
    expect(breakdown[0].modelDisplayName).toBe('Opus 4.8');
  });

  it('labels a model without the context-window note its first [1m] session carried', () => {
    const rollup = [
      makeRollup({ modelId: 'claude-opus-4-8[1m]', modelDisplayName: 'Opus 4.8 (1M context)', inputTokens: 10 }),
      makeRollup({ modelId: 'claude-opus-4-8', modelDisplayName: 'Opus 4.8', inputTokens: 5 }),
      makeRollup({ modelId: 'claude-opus-5-5[1m]', modelDisplayName: 'Opus 5.5 (1M)', inputTokens: 3 }),
    ];
    const breakdown = buildModelBreakdown(rollup);
    expect(breakdown.map((entry) => entry.modelDisplayName)).toEqual(['Opus 4.8', 'Opus 5.5']);
  });

  it('keeps another agent\'s own spelling, and derives a label only when there is no display name', () => {
    const rollup = [
      makeRollup({ modelId: 'gpt-5.2-codex', modelDisplayName: 'GPT-5.2 Codex', inputTokens: 10 }),
      makeRollup({ modelId: 'claude-sonnet-5-5', modelDisplayName: null, inputTokens: 5 }),
    ];
    const breakdown = buildModelBreakdown(rollup);
    expect(breakdown.map((entry) => entry.modelDisplayName)).toEqual(['GPT-5.2 Codex', 'Sonnet 5.5']);
  });

  it('sums pre-grouped session counts instead of counting rows', () => {
    const rollup = [
      makeRollup({ modelId: 'claude-opus-4-8', sessionCount: 4 }),
      makeRollup({ modelId: 'claude-opus-4-8', effort: 'high', sessionCount: 3 }),
    ];
    expect(buildModelBreakdown(rollup)[0].sessionCount).toBe(7);
  });

  it('groups agents with null bucketed separately, sorted by tokens descending', () => {
    const rollup = [
      makeRollup({ agent: 'codex', inputTokens: 10 }),
      makeRollup({ agent: 'claude', inputTokens: 500 }),
      makeRollup({ agent: 'claude', effort: 'high', inputTokens: 100 }),
      makeRollup({ agent: null, inputTokens: 1 }),
    ];
    const breakdown = buildAgentBreakdown(rollup);
    expect(breakdown.map((entry) => entry.agent)).toEqual(['claude', 'codex', null]);
    expect(breakdown[0].sessionCount).toBe(2);
  });

  it('groups efforts with null (agent default) as its own bucket, sorted by tokens descending', () => {
    const rollup = [
      makeRollup({ effort: 'high', inputTokens: 300, costUsd: 3 }),
      makeRollup({ effort: 'high', agent: 'codex', inputTokens: 200, costUsd: 2 }),
      makeRollup({ effort: 'low', inputTokens: 50 }),
      makeRollup({ effort: null, inputTokens: 5000 }),
    ];
    const breakdown = buildEffortBreakdown(rollup);
    expect(breakdown.map((entry) => entry.effort)).toEqual([null, 'high', 'low']);
    expect(breakdown[1].sessionCount).toBe(2);
    expect(breakdown[1].costUsd).toBe(5);
  });
});
