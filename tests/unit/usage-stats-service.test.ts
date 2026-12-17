/**
 * The usage-stats service orchestration (src/main/usage-stats/
 * usage-stats-service.ts) through its DI seam: which cutoffs reach the
 * readers, the app-wide project loop's guards, and the composite payload
 * shape. The math itself is covered by usage-stats-bucketing.test.ts and the
 * real-DB aggregate suites; the critical contract HERE is the
 * missing-DB-file guard - `getProjectDb` CREATES a database for a missing
 * file, so the loop must never touch a project whose DB file does not exist.
 *
 * The fake reader is a tiny reference implementation: it derives the
 * SQL-shaped aggregates (window totals, dimension rollup, cost groups, cost
 * allocation) from plain row fixtures, applying the same [since, until)
 * session_started_at window the real queries apply. The real SQL is pinned
 * separately by usage-history-aggregates.test.ts and
 * conversation-usage-cost-allocation.test.ts.
 */
import { describe, it, expect, vi } from 'vitest';
import { createUsageStatsService, type ProjectUsageReader } from '../../src/main/usage-stats/usage-stats-service';
import { COST_GROUP_MS, LIVE_WINDOW_MS, TURN_GROUP_MS } from '../../src/main/usage-stats/bucketing';
import { computePeriodCutoff } from '../../src/main/usage-stats/period-cutoff';
// The real class, not a vi.mock stand-in: the service imports this same module,
// so its `instanceof` check sees the error the fake reader throws.
import { RetrievalUnavailableError } from '../../src/main/retrieval/retrieval-client';
import type {
  DesignAgentGroupRow,
  UsageCostGroupRow,
  UsageRollupRow,
  UsageWindowTotals,
} from '../../src/main/db/repositories/usage-history-repository';
import type { GroupedTurnUsageRow } from '../../src/main/retrieval/conversation/conversation-usage-store';
import type { BackgroundCallGroupRow } from '../../src/main/db/repositories/background-call-repository';
import type { LiveSessionRow, SubagentUsageTotals } from '../../src/shared/types';

/** Plain fixture row mirroring one usage_history row. */
interface FixtureRow {
  sessionRecordId: string;
  sessionStartedAt: string;
  totalCostUsd: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalDurationMs: number | null;
  toolCallCount: number;
  modelId: string | null;
  modelDisplayName: string | null;
  linesAdded: number;
  linesRemoved: number;
  filesChanged: number;
  compactionCount: number;
  agent: string | null;
  effort: string | null;
}

function makeRow(overrides: Partial<FixtureRow> = {}): FixtureRow {
  return {
    sessionRecordId: 'session-1',
    // "Now", not now-minus-an-hour: the fake reader applies real window
    // filtering, and a fixed offset would fall outside the 'today' window
    // when the suite runs within that offset of local midnight.
    sessionStartedAt: new Date().toISOString(),
    totalCostUsd: 1,
    totalInputTokens: 100,
    totalOutputTokens: 40,
    totalDurationMs: 1000,
    toolCallCount: 2,
    modelId: 'model-x',
    modelDisplayName: 'Model X',
    linesAdded: 1,
    linesRemoved: 1,
    filesChanged: 1,
    compactionCount: 0,
    agent: 'claude',
    effort: null,
    ...overrides,
  };
}

function makeLiveSession(overrides: Partial<LiveSessionRow> = {}): LiveSessionRow {
  return {
    sessionRecordId: 'live-1',
    projectId: 'p1',
    startedAtIso: new Date().toISOString(),
    inputTokens: 10,
    outputTokens: 5,
    costUsd: 0,
    totalDurationMs: null,
    toolCallCount: 1,
    modelId: null,
    modelDisplayName: null,
    agent: null,
    effort: null,
    ...overrides,
  };
}

/** Per-session turn fixture: the fake reader allocates cost from the
 *  project's rows and folds to one row per bucket and model, like the real
 *  SQL does. */
interface FixtureGroup {
  bucketStartMs: number;
  sessionId: string | null;
  modelId: string | null;
  inputTokens: number;
  outputTokens: number;
  cacheCreationTokens: number;
  cacheReadTokens: number;
  turnCount: number;
}

function makeGroup(overrides: Partial<FixtureGroup> = {}): FixtureGroup {
  return {
    // The bucket holding "now", for the reason makeRow gives: the fake reader keeps a group only
    // when its bucket starts at or after the period's cutoff, so a fixed offset fell before local
    // midnight for the first half hour of every day and a 'today' read saw no tokens (it failed
    // CI at 00:22 UTC). Local midnight sits on this grid, since every UTC offset is a multiple
    // of 15 minutes, so the bucket that holds "now" always starts inside today.
    bucketStartMs: Math.floor(Date.now() / TURN_GROUP_MS) * TURN_GROUP_MS,
    sessionId: 'session-1',
    modelId: 'model-x',
    inputTokens: 50,
    outputTokens: 25,
    cacheCreationTokens: 0,
    cacheReadTokens: 0,
    turnCount: 1,
    ...overrides,
  };
}

function inWindow(row: FixtureRow, sinceIso: string | null, untilIso: string | null): boolean {
  if (sinceIso !== null && row.sessionStartedAt < sinceIso) return false;
  if (untilIso !== null && row.sessionStartedAt >= untilIso) return false;
  return true;
}

function computeTotals(rows: FixtureRow[]): UsageWindowTotals {
  const totals: UsageWindowTotals = {
    sessionCount: rows.length,
    totalCostUsd: 0,
    totalInputTokens: 0,
    totalOutputTokens: 0,
    toolCallCount: 0,
    linesAdded: 0,
    linesRemoved: 0,
    filesChanged: 0,
    compactionCount: 0,
    totalDurationMs: 0,
    costKnownCount: 0,
    minSessionStartedAt: null,
    maxSessionStartedAt: null,
  };
  for (const row of rows) {
    totals.totalCostUsd += row.totalCostUsd;
    totals.totalInputTokens += row.totalInputTokens;
    totals.totalOutputTokens += row.totalOutputTokens;
    totals.toolCallCount += row.toolCallCount;
    totals.linesAdded += row.linesAdded;
    totals.linesRemoved += row.linesRemoved;
    totals.filesChanged += row.filesChanged;
    totals.compactionCount += row.compactionCount;
    totals.totalDurationMs += row.totalDurationMs ?? 0;
    if (row.totalCostUsd > 0) totals.costKnownCount += 1;
    if (totals.minSessionStartedAt === null || row.sessionStartedAt < totals.minSessionStartedAt) {
      totals.minSessionStartedAt = row.sessionStartedAt;
    }
    if (totals.maxSessionStartedAt === null || row.sessionStartedAt > totals.maxSessionStartedAt) {
      totals.maxSessionStartedAt = row.sessionStartedAt;
    }
  }
  return totals;
}

function computeRollup(rows: FixtureRow[]): UsageRollupRow[] {
  const sorted = [...rows].sort((first, second) => first.sessionStartedAt.localeCompare(second.sessionStartedAt));
  const byCombo = new Map<string, UsageRollupRow>();
  for (const row of sorted) {
    const key = JSON.stringify([row.modelId, row.modelDisplayName, row.agent, row.effort]);
    let entry = byCombo.get(key);
    if (!entry) {
      entry = {
        modelId: row.modelId,
        modelDisplayName: row.modelDisplayName,
        agent: row.agent,
        effort: row.effort,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
        sessionCount: 0,
      };
      byCombo.set(key, entry);
    }
    entry.inputTokens += row.totalInputTokens;
    entry.outputTokens += row.totalOutputTokens;
    entry.costUsd += row.totalCostUsd;
    entry.sessionCount += 1;
  }
  return [...byCombo.values()];
}

function computeCostGroups(rows: FixtureRow[]): UsageCostGroupRow[] {
  const sorted = [...rows].sort((first, second) => first.sessionStartedAt.localeCompare(second.sessionStartedAt));
  const byBucketAndModel = new Map<string, UsageCostGroupRow>();
  for (const row of sorted) {
    const startedMs = Date.parse(row.sessionStartedAt);
    if (Number.isNaN(startedMs)) continue;
    const bucketStartMs = Math.floor(startedMs / COST_GROUP_MS) * COST_GROUP_MS;
    const key = `${bucketStartMs}::${row.modelId ?? ''}`;
    let entry = byBucketAndModel.get(key);
    if (!entry) {
      entry = { bucketStartMs, modelId: row.modelId, costUsd: 0, inputTokens: 0, outputTokens: 0, sessionCount: 0 };
      byBucketAndModel.set(key, entry);
    }
    entry.costUsd += row.totalCostUsd;
    entry.inputTokens += row.totalInputTokens;
    entry.outputTokens += row.totalOutputTokens;
    entry.sessionCount += 1;
  }
  return [...byBucketAndModel.values()].sort((first, second) => first.bucketStartMs - second.bucketStartMs);
}

function allocateGroups(
  groups: FixtureGroup[],
  costRows: FixtureRow[],
): GroupedTurnUsageRow[] {
  const costBySession = new Map(costRows.map((row) => [row.sessionRecordId, row.totalCostUsd]));
  const tokensBySession = new Map<string, number>();
  for (const group of groups) {
    if (group.sessionId === null) continue;
    tokensBySession.set(group.sessionId, (tokensBySession.get(group.sessionId) ?? 0) + group.inputTokens + group.outputTokens);
  }
  // Keyed by bucket and model, never by session: the share denominator above
  // is the whole session, whichever models it used.
  const byBucketAndModel = new Map<string, GroupedTurnUsageRow>();
  for (const group of groups) {
    const cost = group.sessionId === null ? undefined : costBySession.get(group.sessionId);
    const totalTokens = group.sessionId === null ? undefined : tokensBySession.get(group.sessionId);
    const allocatedCostUsd = !cost || !totalTokens ? 0 : cost * ((group.inputTokens + group.outputTokens) / totalTokens);
    const key = `${group.bucketStartMs}::${group.modelId ?? ''}`;
    let bucket = byBucketAndModel.get(key);
    if (!bucket) {
      bucket = {
        bucketStartMs: group.bucketStartMs,
        modelId: group.modelId,
        inputTokens: 0,
        outputTokens: 0,
        cacheCreationTokens: 0,
        cacheReadTokens: 0,
        turnCount: 0,
        allocatedCostUsd: 0,
      };
      byBucketAndModel.set(key, bucket);
    }
    bucket.inputTokens += group.inputTokens;
    bucket.outputTokens += group.outputTokens;
    bucket.cacheCreationTokens += group.cacheCreationTokens;
    bucket.cacheReadTokens += group.cacheReadTokens;
    bucket.turnCount += group.turnCount;
    bucket.allocatedCostUsd += allocatedCostUsd;
  }
  return [...byBucketAndModel.values()].sort((first, second) => first.bucketStartMs - second.bucketStartMs);
}

/** One subagent-type rollup row, plus the ts the fake reader windows it on
 *  (the real query windows on each turn's ts; the fixture collapses that to one
 *  timestamp per rollup row, which is all the service's use of it needs). */
type FixtureSubagentRow = SubagentUsageTotals & { tsMs: number | null };

interface FakeProject {
  id: string;
  name: string;
  exists?: boolean;
  rows?: FixtureRow[];
  groups?: FixtureGroup[];
  subagents?: FixtureSubagentRow[];
  /** Active-time ledger totals for this project (window-independent in the
   *  fixture; the service only sums whatever the reader returns). Ignored
   *  when `activeIntervals` is set. */
  activeTotals?: { activeMs: number; waitingMs?: number; sessionsCovered: number };
  /** Windowed active-time fixture, mirroring the real interval-ledger SQL: each
   *  entry contributes only when its `tsMs` falls inside the requested
   *  [sinceMs, untilMs) window, letting a test give the CURRENT and PREVIOUS
   *  windows genuinely different totals (the static `activeTotals` above
   *  cannot, since it answers every window identically). */
  activeIntervals?: Array<{ tsMs: number; activeMs: number; waitingMs?: number; sessionId: string }>;
  earliestTurnMs?: number | null;
  /** Background call groups this project's ledger returns, whatever the window. */
  backgroundGroups?: BackgroundCallGroupRow[];
  /** Design agent groups this project's ledger returns, whatever the window. */
  designAgentGroups?: DesignAgentGroupRow[];
  throws?: boolean;
  /** One read that throws, the way the worker-backed reader fails: on a call,
   *  never in `openReader`. It throws on EVERY call of that method unless `when`
   *  is given: `when` sees the call's arguments and returns whether this call
   *  throws, so a method read once per window can fail on one window only (the
   *  other calls reach the normal fake). */
  readError?: {
    method: ReaderCall['method'];
    error: Error;
    when?: (callArguments: unknown[]) => boolean;
  };
}

interface ReaderCall {
  projectId: string;
  method:
    | 'getUsageTotals'
    | 'listUsageRollup'
    | 'listUsageCostGroups'
    | 'listTurnGroups'
    | 'countSessionsRepresented'
    | 'sumSessionsRepresented'
    | 'getActivityTotals'
    | 'getEarliestTurnMs'
    | 'listSubagentTotals'
    | 'listBackgroundCallGroups'
    | 'listDesignAgentGroups';
  sinceIso?: string | null;
  untilIso?: string | null;
  sinceMs?: number | null;
  untilMs?: number | null;
  groupMs?: number;
  costSinceIso?: string | null;
  costUntilIso?: string | null;
  sessionRecordIds?: string[];
}

function makeService(projects: FakeProject[], nowMs = Date.now()) {
  const readerCalls: ReaderCall[] = [];
  const openReader = vi.fn((projectId: string): ProjectUsageReader => {
    const project = projects.find((candidate) => candidate.id === projectId);
    if (!project) throw new Error(`unknown project ${projectId}`);
    if (project.throws) throw new Error('corrupt database');
    const allRows = project.rows ?? [];
    const allGroups = project.groups ?? [];
    const reader: ProjectUsageReader = {
      getUsageTotals: (sinceIso, untilIso) => {
        readerCalls.push({ projectId, method: 'getUsageTotals', sinceIso, untilIso });
        return computeTotals(allRows.filter((row) => inWindow(row, sinceIso, untilIso)));
      },
      listUsageRollup: (sinceIso, untilIso) => {
        readerCalls.push({ projectId, method: 'listUsageRollup', sinceIso, untilIso });
        return computeRollup(allRows.filter((row) => inWindow(row, sinceIso, untilIso)));
      },
      listUsageCostGroups: (sinceIso, untilIso, groupMs) => {
        readerCalls.push({ projectId, method: 'listUsageCostGroups', sinceIso, untilIso, groupMs });
        return computeCostGroups(allRows.filter((row) => inWindow(row, sinceIso, untilIso)));
      },
      listTurnGroups: (sinceMs, groupMs, untilMs, costSinceIso, costUntilIso) => {
        readerCalls.push({ projectId, method: 'listTurnGroups', sinceMs, untilMs, groupMs, costSinceIso, costUntilIso });
        const windowed = allGroups.filter((group) =>
          (sinceMs === null || group.bucketStartMs >= sinceMs) && (untilMs === null || group.bucketStartMs < untilMs));
        return allocateGroups(windowed, allRows.filter((row) => inWindow(row, costSinceIso, costUntilIso)));
      },
      countSessionsRepresented: (sinceIso, untilIso, sessionRecordIds) => {
        readerCalls.push({ projectId, method: 'countSessionsRepresented', sinceIso, untilIso, sessionRecordIds });
        const windowedIds = new Set(
          allRows.filter((row) => inWindow(row, sinceIso, untilIso)).map((row) => row.sessionRecordId),
        );
        return sessionRecordIds.filter((recordId) => windowedIds.has(recordId)).length;
      },
      sumSessionsRepresented: (sinceIso, untilIso, sessionRecordIds) => {
        readerCalls.push({ projectId, method: 'sumSessionsRepresented', sinceIso, untilIso, sessionRecordIds });
        const ids = new Set(sessionRecordIds);
        return allRows
          .filter((row) => inWindow(row, sinceIso, untilIso) && ids.has(row.sessionRecordId))
          .reduce(
            (sum, row) => ({
              costUsd: sum.costUsd + row.totalCostUsd,
              inputTokens: sum.inputTokens + row.totalInputTokens,
              outputTokens: sum.outputTokens + row.totalOutputTokens,
            }),
            { costUsd: 0, inputTokens: 0, outputTokens: 0 },
          );
      },
      getActivityTotals: (sinceMs, untilMs) => {
        readerCalls.push({ projectId, method: 'getActivityTotals', sinceMs, untilMs });
        if (project.activeIntervals) {
          const matching = project.activeIntervals.filter((interval) =>
            (sinceMs === null || interval.tsMs >= sinceMs) && (untilMs === null || interval.tsMs < untilMs));
          return {
            activeMs: matching.reduce((sum, interval) => sum + interval.activeMs, 0),
            waitingMs: matching.reduce((sum, interval) => sum + (interval.waitingMs ?? 0), 0),
            sessionsCovered: new Set(matching.map((interval) => interval.sessionId)).size,
          };
        }
        const totals = project.activeTotals ?? { activeMs: 0, sessionsCovered: 0 };
        return { activeMs: totals.activeMs, waitingMs: totals.waitingMs ?? 0, sessionsCovered: totals.sessionsCovered };
      },
      getEarliestTurnMs: () => {
        readerCalls.push({ projectId, method: 'getEarliestTurnMs' });
        return project.earliestTurnMs ?? null;
      },
      listSubagentTotals: (sinceMs, untilMs) => {
        readerCalls.push({ projectId, method: 'listSubagentTotals', sinceMs, untilMs });
        // Windowed on the fixture's own ts, mirroring the SQL. Rows with no ts
        // survive only the unbounded query, as in getSubagentTotalsByType.
        return (project.subagents ?? [])
          .filter((row) =>
            (sinceMs === null || (row.tsMs !== null && row.tsMs >= sinceMs))
            && (untilMs === null || (row.tsMs !== null && row.tsMs < untilMs)))
          .map(({ tsMs: _tsMs, ...totals }) => totals);
      },
      listBackgroundCallGroups: (sinceIso, untilIso, groupMs) => {
        readerCalls.push({ projectId, method: 'listBackgroundCallGroups', sinceIso, untilIso, groupMs });
        return project.backgroundGroups ?? [];
      },
      listDesignAgentGroups: (sinceIso, untilIso, sinceMs, untilMs) => {
        readerCalls.push({ projectId, method: 'listDesignAgentGroups', sinceIso, untilIso, sinceMs, untilMs });
        return project.designAgentGroups ?? [];
      },
    };
    const readError = project.readError;
    if (!readError) return reader;
    const normalRead = reader[readError.method] as (...callArguments: unknown[]) => unknown;
    return {
      ...reader,
      [readError.method]: (...callArguments: unknown[]) => {
        if (readError.when && !readError.when(callArguments)) return normalRead(...callArguments);
        readerCalls.push({ projectId, method: readError.method });
        throw readError.error;
      },
    };
  });
  const service = createUsageStatsService({
    openReader,
    listProjects: () => projects.map((project) => ({ id: project.id, name: project.name })),
    projectDbExists: (projectId) => projects.find((candidate) => candidate.id === projectId)?.exists !== false,
    // Mirrors the real registry: only the Claude adapter implements subagent
    // capture, so every other agent in a range is reported as blind.
    reportsSubagentUsage: (agent) => agent === 'claude',
    now: () => nowMs,
  });
  return { service, openReader, readerCalls };
}

describe('usage-stats service: the Tokens view by-model series', () => {
  it('folds the turn groups by base model on the token grid, merging projects and context-window twins', async () => {
    const { service, readerCalls } = makeService([
      {
        id: 'p1',
        name: 'One',
        groups: [
          makeGroup({ modelId: 'claude-opus-4-8[1m]', inputTokens: 100, outputTokens: 900 }),
          makeGroup({ modelId: 'claude-haiku-5-5', inputTokens: 10, outputTokens: 40 }),
        ],
      },
      {
        id: 'p2',
        name: 'Two',
        groups: [makeGroup({ modelId: 'claude-opus-4-8', inputTokens: 50, outputTokens: 450 })],
      },
    ]);

    const stats = await service.getDashboardStats({ kind: 'all' }, 'today');

    expect(stats.skippedProjects).toBeUndefined();
    const series = stats.tokenModelSeries ?? [];
    // Same grid as the token series, so the two charts share an x axis.
    expect(series.map((point) => point.bucketStartMs)).toEqual(stats.tokenSeries.map((point) => point.bucketStartMs));
    const slices = series.flatMap((point) => point.byModel);
    const opus = slices.filter((slice) => slice.modelId === 'claude-opus-4-8');
    expect(opus).toHaveLength(1);
    expect(opus[0]).toMatchObject({ inputTokens: 150, outputTokens: 1350, costUsd: 0 });
    expect(slices.find((slice) => slice.modelId === 'claude-haiku-5-5')).toMatchObject({ inputTokens: 10, outputTokens: 40, costUsd: 0 });
    // Built from the token series' own groups, so every bucket's slices add up
    // to that bucket of the token series, and the whole chart to the Tokens tile.
    series.forEach((point, index) => {
      const sliceTokens = point.byModel.reduce((sum, slice) => sum + slice.inputTokens + slice.outputTokens, 0);
      expect(sliceTokens).toBe(stats.tokenSeries[index].inputTokens + stats.tokenSeries[index].outputTokens);
    });
    expect(slices.reduce((sum, slice) => sum + slice.inputTokens + slice.outputTokens, 0))
      .toBe(stats.kpis.turnInputTokens + stats.kpis.turnOutputTokens);
    // One turn read per project for the current window: the bars cost no
    // second scan of the turn ledger.
    const turnReads = readerCalls.filter((call) => call.method === 'listTurnGroups');
    const currentSinceMs = turnReads[0].sinceMs;
    expect(turnReads.filter((call) => call.sinceMs === currentSinceMs).map((call) => call.projectId)).toEqual(['p1', 'p2']);
  });
});

/**
 * A minute before `nowMs`, but never before that day's local midnight, where
 * the 'today' window starts. A run in the first minute after midnight put the
 * plain minute-ago seed in yesterday, outside the window, and the window read 0.
 */
function aMinuteAgoToday(nowMs: number = Date.now()): number {
  const midnight = new Date(nowMs);
  midnight.setHours(0, 0, 0, 0);
  return Math.max(midnight.getTime(), nowMs - 60_000);
}

const backgroundGroup = (overrides: Partial<BackgroundCallGroupRow> = {}): BackgroundCallGroupRow => ({
  bucketStartMs: aMinuteAgoToday(),
  job: 'condition_check',
  agent: 'claude',
  modelId: 'claude-haiku-5-5',
  calls: 3,
  failedCalls: 0,
  reportedCalls: 3,
  inputTokens: 300,
  cacheCreationInputTokens: 7000,
  cacheReadInputTokens: 1500,
  outputTokens: 90,
  costUsd: 0.0015,
  durationMs: 3600,
  ...overrides,
});

describe('usage-stats service: background calls', () => {
  it('merges every project\'s calls into the Background figures and never into the session KPIs', async () => {
    const { service, readerCalls } = makeService([
      { id: 'p1', name: 'One', backgroundGroups: [backgroundGroup()] },
      { id: 'p2', name: 'Two', backgroundGroups: [backgroundGroup({ job: 'task_title', calls: 1, costUsd: 0.0004 })] },
    ]);

    const stats = await service.getDashboardStats({ kind: 'all' }, 'today');

    expect(stats.background?.totals.calls).toBe(4);
    expect(stats.background?.totals.costUsd).toBeCloseTo(0.0019, 6);
    expect(stats.background?.byJob.find((job) => job.job === 'task_title')?.calls).toBe(1);
    // Kept apart: no session figure moves.
    expect(stats.kpis.totalCostUsd).toBe(0);
    expect(stats.kpis.turnInputTokens).toBe(0);
    expect(stats.kpis.sessionCount).toBe(0);
    // Read on the same window as the session ledger, on the 15-minute grid.
    const backgroundCall = readerCalls.find((call) => call.method === 'listBackgroundCallGroups');
    expect(backgroundCall?.sinceIso).toBe(computePeriodCutoff('today'));
    expect(backgroundCall?.groupMs).toBe(COST_GROUP_MS);
  });

  it('reports an empty Background, not a missing one, when nothing ran', async () => {
    const { service } = makeService([{ id: 'p1', name: 'One' }]);

    const stats = await service.getDashboardStats({ kind: 'project', projectId: 'p1' }, 'today');

    expect(stats.background?.totals).toMatchObject({ calls: 0, costUsd: null });
    expect(stats.background?.byJob).toHaveLength(6);
    expect(stats.background?.byDay).toEqual([]);
  });
});

const designAgentGroup = (overrides: Partial<DesignAgentGroupRow> = {}): DesignAgentGroupRow => ({
  agent: 'claude',
  modelId: 'claude-opus-5-5',
  modelDisplayName: 'Opus 5.5',
  effort: 'high',
  inputTokens: 40_000,
  outputTokens: 1_200,
  costUsd: 6,
  toolCallCount: 30,
  sessionCount: 1,
  ...overrides,
});

describe('usage-stats service: Design agents', () => {
  it('folds every project\'s Design agent sessions by base model and effort, read on the session window', async () => {
    const { service, readerCalls } = makeService([
      { id: 'p1', name: 'One', designAgentGroups: [designAgentGroup(), designAgentGroup({ effort: 'medium', costUsd: 1.5, toolCallCount: 4 })] },
      // The same model with its context-window suffix is the same model.
      { id: 'p2', name: 'Two', designAgentGroups: [designAgentGroup({ modelId: 'claude-opus-5-5[1m]', costUsd: 4.04, toolCallCount: 11 })] },
    ]);

    const stats = await service.getDashboardStats({ kind: 'all' }, 'today');

    expect(stats.designAgents?.totals).toMatchObject({ toolCallCount: 45, sessionCount: 3 });
    expect(stats.designAgents?.totals.costUsd).toBeCloseTo(11.54, 6);
    expect(stats.designAgents?.byModelEffort.map((entry) => [entry.modelId, entry.effort, entry.toolCallCount])).toEqual([
      ['claude-opus-5-5', 'high', 41],
      ['claude-opus-5-5', 'medium', 4],
    ]);
    const call = readerCalls.find((readerCall) => readerCall.method === 'listDesignAgentGroups');
    expect(call?.sinceIso).toBe(computePeriodCutoff('today'));
  });

  it('bounds the Design agent read to a custom window on both clocks, once per project', async () => {
    const sinceMs = new Date(2026, 3, 1).getTime();
    const untilMs = new Date(2026, 5, 1).getTime();
    const { service, readerCalls } = makeService([{ id: 'p1', name: 'One' }]);

    await service.getDashboardStats({ kind: 'project', projectId: 'p1' }, 'month', null, { sinceMs, untilMs });

    // One read: the previous window has no Design agents card. The ISO pair bounds the
    // sessions and the ms pair bounds their turns' tokens.
    expect(readerCalls.filter((readerCall) => readerCall.method === 'listDesignAgentGroups')).toEqual([{
      projectId: 'p1',
      method: 'listDesignAgentGroups',
      sinceIso: new Date(sinceMs).toISOString(),
      untilIso: new Date(untilMs).toISOString(),
      sinceMs,
      untilMs,
    }]);
  });

  it('reports an empty Design agents block when none ran', async () => {
    const { service } = makeService([{ id: 'p1', name: 'One' }]);

    const stats = await service.getDashboardStats({ kind: 'project', projectId: 'p1' }, 'today');

    expect(stats.designAgents).toEqual({ totals: { costUsd: 0, toolCallCount: 0, inputTokens: 0, outputTokens: 0, sessionCount: 0 }, byModelEffort: [] });
  });
});

describe('usage-stats service: cutoffs and payload shape', () => {
  it('passes the ISO cutoff to usage aggregates and the epoch-ms cutoff to turn groups', async () => {
    const { service, readerCalls } = makeService([{ id: 'p1', name: 'One' }]);
    await service.getDashboardStats({ kind: 'project', projectId: 'p1' }, 'today');

    const totalsCall = readerCalls.find((call) => call.method === 'getUsageTotals');
    const groupCall = readerCalls.find((call) => call.method === 'listTurnGroups');
    expect(totalsCall?.sinceIso).toBe(computePeriodCutoff('today'));
    expect(groupCall?.sinceMs).toBe(Date.parse(computePeriodCutoff('today')!));
    // Non-Live periods group turns on the coarser 15-minute grid (nests into
    // every halfHour-and-up chart bucket; 3x fewer group rows on wide ranges).
    expect(groupCall?.groupMs).toBe(COST_GROUP_MS);
  });

  it('groups turns on the 5-minute grid ONLY for Live (its chart buckets sit on that grid)', async () => {
    const { service, readerCalls } = makeService([{ id: 'p1', name: 'One' }]);
    await service.getDashboardStats({ kind: 'project', projectId: 'p1' }, 'live');

    const groupCall = readerCalls.find((call) => call.method === 'listTurnGroups');
    expect(groupCall?.groupMs).toBe(TURN_GROUP_MS);
  });

  it('passes the SAME usage window to the turn-group cost allocation (a session outside it allocates $0)', async () => {
    const { service, readerCalls } = makeService([{ id: 'p1', name: 'One' }]);
    await service.getDashboardStats({ kind: 'project', projectId: 'p1' }, 'today');

    const totalsCall = readerCalls.find((call) => call.method === 'getUsageTotals');
    const groupCall = readerCalls.find((call) => call.method === 'listTurnGroups');
    expect(groupCall?.costSinceIso).toBe(totalsCall?.sinceIso);
    expect(groupCall?.costUntilIso).toBe(totalsCall?.untilIso ?? null);
  });

  it('requests cost groups on the 15-minute grid', async () => {
    const { service, readerCalls } = makeService([{ id: 'p1', name: 'One' }]);
    await service.getDashboardStats({ kind: 'project', projectId: 'p1' }, 'today');

    const costGroupCall = readerCalls.find((call) => call.method === 'listUsageCostGroups');
    expect(costGroupCall?.groupMs).toBe(COST_GROUP_MS);
  });

  it('live scopes both reads to the trailing window and returns an empty cost series', async () => {
    const nowMs = Date.now();
    const { service, readerCalls } = makeService([{ id: 'p1', name: 'One' }], nowMs);
    const stats = await service.getDashboardStats({ kind: 'project', projectId: 'p1' }, 'live');

    const groupCall = readerCalls.find((call) => call.method === 'listTurnGroups');
    expect(groupCall?.sinceMs).toBe(Math.floor((nowMs - LIVE_WINDOW_MS) / TURN_GROUP_MS) * TURN_GROUP_MS);
    expect(stats.costSeries).toEqual([]);
    expect(stats.rangeEndMs).toBe(nowMs);
    expect(stats.generatedAtMs).toBe(nowMs);
  });

  it('project scope carries no perProject/skippedProjects; series are dense', async () => {
    const { service } = makeService([
      { id: 'p1', name: 'One', rows: [makeRow()], groups: [makeGroup()] },
    ]);
    const stats = await service.getDashboardStats({ kind: 'project', projectId: 'p1' }, 'today');

    expect(stats.perProject).toBeUndefined();
    expect(stats.skippedProjects).toBeUndefined();
    expect(stats.tokenSeries.length).toBeGreaterThan(0);
    // Dense: every bucket present between range start and end.
    for (let index = 1; index < stats.tokenSeries.length; index++) {
      expect(stats.tokenSeries[index].bucketStartMs).toBeGreaterThan(stats.tokenSeries[index - 1].bucketStartMs);
    }
    expect(stats.kpis.totalTokens).toBe(140);
  });
});

describe('usage-stats service: app-wide rollup', () => {
  it('NEVER opens a project whose DB file does not exist (getProjectDb would create it)', async () => {
    const { service, openReader } = makeService([
      { id: 'p1', name: 'One', rows: [makeRow()] },
      { id: 'p2', name: 'Never Opened', exists: false },
    ]);
    const stats = await service.getDashboardStats({ kind: 'all' }, 'all');

    expect(openReader).toHaveBeenCalledTimes(1);
    expect(openReader).toHaveBeenCalledWith('p1');
    // Missing DB = legitimately zero usage, not an error.
    expect(stats.skippedProjects).toBeUndefined();
    expect(stats.perProject).toHaveLength(1);
  });

  it('a project whose read throws lands in skippedProjects instead of failing the payload', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { service } = makeService([
        { id: 'p1', name: 'Good', rows: [makeRow()] },
        { id: 'p2', name: 'Corrupt', throws: true },
      ]);
      const stats = await service.getDashboardStats({ kind: 'all' }, 'all');

      expect(stats.skippedProjects).toEqual([{ projectId: 'p2', projectName: 'Corrupt' }]);
      expect(stats.perProject).toHaveLength(1);
      expect(stats.kpis.sessionCount).toBe(1);
      expect(stats.indexRestarting).toBeUndefined();
    } finally {
      consoleWarn.mockRestore();
    }
  });

  it('a project that fails on a later read is skipped whole: none of its earlier reads reach the totals', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { service } = makeService([
        { id: 'p1', name: 'Good', rows: [makeRow({ sessionRecordId: 'a', totalCostUsd: 2 })] },
        {
          id: 'p2',
          name: 'Corrupt',
          rows: [makeRow({ sessionRecordId: 'b', totalCostUsd: 3 })],
          readError: { method: 'listSubagentTotals', error: new Error('database disk image is malformed') },
        },
      ]);
      const stats = await service.getDashboardStats({ kind: 'all' }, 'all');

      expect(stats.skippedProjects).toEqual([{ projectId: 'p2', projectName: 'Corrupt' }]);
      // p2's totals were read before its subagent read threw; they must not count.
      expect(stats.kpis.sessionCount).toBe(1);
      expect(stats.kpis.totalCostUsd).toBe(2);
      expect(stats.perProject?.map((project) => project.projectId)).toEqual(['p1']);
      expect(stats.indexRestarting).toBeUndefined();
    } finally {
      consoleWarn.mockRestore();
    }
  });

  describe('a project that fails after its other reads answered', () => {
    // The part-way test above fails p2 on listSubagentTotals under 'all'. That
    // pins only the totals, rollup, cost-group, turn-group and subagent pushes
    // (everything after that read never ran in the old push-as-you-go code
    // either), and 'all' has no previous window. A regression that pushed any
    // later accumulator as it is read would still pass: the previous-window
    // lists, background groups, active time, the earliest turn, the live
    // session count and the live ledger baseline. So p2 here carries data for
    // every one of them, in both windows of 'today', and fails on one of its
    // LAST reads, after every earlier read has answered. Each aggregate must
    // equal what p1 alone produces.
    function buildFixture() {
      const nowMs = Date.now();
      // Yesterday noon sits inside the 'today' previous window at any local time.
      const yesterdayNoon = new Date(nowMs);
      yesterdayNoon.setDate(yesterdayNoon.getDate() - 1);
      yesterdayNoon.setHours(12, 0, 0, 0);
      const previousMs = yesterdayNoon.getTime();
      const previousIso = new Date(previousMs).toISOString();
      const previousBucketStartMs = Math.floor(previousMs / TURN_GROUP_MS) * TURN_GROUP_MS;
      const subagentRow = (overrides: Partial<FixtureSubagentRow> = {}): FixtureSubagentRow => ({
        tsMs: nowMs,
        agentType: 'review-finder',
        inputTokens: 100,
        outputTokens: 10,
        cacheCreationTokens: 1,
        cacheReadTokens: 500,
        turnCount: 4,
        subagentCount: 2,
        nestedTurnCount: 0,
        nestedSubagentCount: 0,
        maxSpawnDepth: 1,
        ...overrides,
      });

      const healthyProject: FakeProject = {
        id: 'p1',
        name: 'Good',
        rows: [
          makeRow({ sessionRecordId: 'a', totalCostUsd: 2 }),
          makeRow({ sessionRecordId: 'a-yesterday', sessionStartedAt: previousIso, totalCostUsd: 1.5 }),
        ],
        groups: [
          makeGroup({ sessionId: 'a' }),
          makeGroup({ sessionId: 'a-yesterday', bucketStartMs: previousBucketStartMs }),
        ],
        subagents: [subagentRow(), subagentRow({ tsMs: previousMs, inputTokens: 40 })],
        activeIntervals: [
          { tsMs: nowMs, activeMs: 600_000, waitingMs: 120_000, sessionId: 'a' },
          { tsMs: previousMs, activeMs: 300_000, waitingMs: 60_000, sessionId: 'a-yesterday' },
        ],
        // p1's is the larger one, p2's the smaller: the fold is a min, so a
        // leaked p2 value changes the answer.
        earliestTurnMs: 5000,
        backgroundGroups: [backgroundGroup({ calls: 3 })],
      };
      const corruptProject = (readError?: FakeProject['readError']): FakeProject => ({
        id: 'p2',
        name: 'Corrupt',
        rows: [
          makeRow({ sessionRecordId: 'b', totalCostUsd: 3 }),
          makeRow({ sessionRecordId: 'b-yesterday', sessionStartedAt: previousIso, totalCostUsd: 7 }),
        ],
        groups: [
          makeGroup({ sessionId: 'b', inputTokens: 70, outputTokens: 35 }),
          makeGroup({ sessionId: 'b-yesterday', bucketStartMs: previousBucketStartMs, inputTokens: 90, outputTokens: 45 }),
        ],
        subagents: [
          subagentRow({ agentType: 'planner', inputTokens: 200 }),
          subagentRow({ tsMs: previousMs, agentType: 'planner', inputTokens: 60 }),
        ],
        activeIntervals: [
          { tsMs: nowMs, activeMs: 400_000, waitingMs: 200_000, sessionId: 'b-1' },
          { tsMs: nowMs, activeMs: 500_000, sessionId: 'b-2' },
          { tsMs: previousMs, activeMs: 450_000, waitingMs: 90_000, sessionId: 'b-yesterday' },
        ],
        earliestTurnMs: 2000,
        backgroundGroups: [backgroundGroup({ job: 'task_title', calls: 5 })],
        readError,
      });
      // Each project has one live session its ledger already holds (so the
      // baseline sum runs and is non-zero) and one it does not (so the live
      // session count is non-zero after the dedup).
      const liveSessions = [
        makeLiveSession({ sessionRecordId: 'a', projectId: 'p1' }),
        makeLiveSession({ sessionRecordId: 'a-live-new', projectId: 'p1' }),
        makeLiveSession({ sessionRecordId: 'b', projectId: 'p2' }),
        makeLiveSession({ sessionRecordId: 'b-live-new', projectId: 'p2' }),
      ];
      return { nowMs, healthyProject, corruptProject, liveSessions };
    }

    function readTodayStats(projects: FakeProject[], nowMs: number, liveSessions: LiveSessionRow[]) {
      return makeService(projects, nowMs).service.getDashboardStats({ kind: 'all' }, 'today', null, null, liveSessions);
    }

    it('the fixture gives p2 a distinct share of every aggregate, so any leak would move a number', async () => {
      const { nowMs, healthyProject, corruptProject, liveSessions } = buildFixture();
      const alone = await readTodayStats([healthyProject], nowMs, liveSessions);
      const together = await readTodayStats([healthyProject, corruptProject()], nowMs, liveSessions);

      // p1 alone, from the fixture's own numbers: one ledger row and one live
      // session the ledger lacks; yesterday one row.
      expect(alone.kpis).toMatchObject({
        sessionCount: 2,
        totalCostUsd: 2,
        activeMs: 600_000,
        waitingMs: 120_000,
        activeSessionsCovered: 1,
        subagentInputTokens: 100,
      });
      expect(alone.previousKpis).toMatchObject({
        sessionCount: 1,
        totalCostUsd: 1.5,
        activeMs: 300_000,
        waitingMs: 60_000,
        activeSessionsCovered: 1,
        turnInputTokens: 50,
        subagentInputTokens: 40,
      });
      expect(alone.earliestTurnMs).toBe(5000);
      expect(alone.liveLedgerBaseline).toEqual({ costUsd: 2 });
      expect(alone.background?.totals.calls).toBe(3);
      expect(alone.bySubagentType.map((row) => row.agentType)).toEqual(['review-finder']);

      // p1 and a healthy p2: every one of those moves.
      expect(together.skippedProjects).toBeUndefined();
      expect(together.kpis).toMatchObject({
        sessionCount: 4,
        totalCostUsd: 5,
        activeMs: 1_500_000,
        waitingMs: 320_000,
        activeSessionsCovered: 3,
        subagentInputTokens: 300,
      });
      expect(together.previousKpis).toMatchObject({
        sessionCount: 2,
        totalCostUsd: 8.5,
        activeMs: 750_000,
        waitingMs: 150_000,
        activeSessionsCovered: 2,
        turnInputTokens: 140,
        subagentInputTokens: 100,
      });
      expect(together.earliestTurnMs).toBe(2000);
      expect(together.liveLedgerBaseline).toEqual({ costUsd: 5 });
      expect(together.background?.totals.calls).toBe(8);
      expect(together.bySubagentType.map((row) => row.agentType).sort()).toEqual(['planner', 'review-finder']);
    });

    // A second-window read has a non-null `untilMs` (the current 'today' window
    // is open-ended), which is how `when` picks the previous window's call.
    const failingReads: Array<{ label: string; readError: NonNullable<FakeProject['readError']> }> = [
      {
        label: 'sumSessionsRepresented, the last read',
        readError: { method: 'sumSessionsRepresented', error: new Error('database disk image is malformed') },
      },
      {
        label: 'countSessionsRepresented, after every previous-window read',
        readError: { method: 'countSessionsRepresented', error: new Error('database disk image is malformed') },
      },
      {
        label: 'the previous window getActivityTotals, after the current one answered',
        readError: {
          method: 'getActivityTotals',
          error: new Error('database disk image is malformed'),
          when: (callArguments) => callArguments[1] !== null,
        },
      },
      {
        label: 'the previous window listSubagentTotals, after its totals and turn groups answered',
        readError: {
          method: 'listSubagentTotals',
          error: new Error('database disk image is malformed'),
          when: (callArguments) => callArguments[1] !== null,
        },
      },
    ];

    it.each(failingReads)('fails on $label: the project is skipped whole and every aggregate equals p1 alone', async ({ readError }) => {
      const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
      try {
        const { nowMs, healthyProject, corruptProject, liveSessions } = buildFixture();
        const alone = await readTodayStats([healthyProject], nowMs, liveSessions);
        const stats = await readTodayStats([healthyProject, corruptProject(readError)], nowMs, liveSessions);

        expect(stats.skippedProjects).toEqual([{ projectId: 'p2', projectName: 'Corrupt' }]);
        expect(stats.indexRestarting).toBeUndefined();
        expect(stats.perProject?.map((project) => project.projectId)).toEqual(['p1']);
        expect(stats.kpis).toEqual(alone.kpis);
        expect(stats.previousKpis).toEqual(alone.previousKpis);
        expect(stats.earliestTurnMs).toBe(alone.earliestTurnMs);
        expect(stats.liveLedgerBaseline).toEqual(alone.liveLedgerBaseline);
        expect(stats.background).toEqual(alone.background);
        expect(stats.bySubagentType).toEqual(alone.bySubagentType);
        expect(stats.byModel).toEqual(alone.byModel);
        expect(stats.tokenSeries).toEqual(alone.tokenSeries);
        expect(stats.costSeries).toEqual(alone.costSeries);
      } finally {
        consoleWarn.mockRestore();
      }
    });
  });

  it('a down retrieval worker stops the read and flags the payload instead of blaming each project', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      // As at quit: the worker is disposed, so every project's first read fails.
      const shutDown = () => ({
        method: 'getUsageTotals' as const,
        error: new RetrievalUnavailableError('The retrieval worker was shut down'),
      });
      const { service, openReader } = makeService([
        { id: 'p1', name: 'One', rows: [makeRow()], readError: shutDown() },
        { id: 'p2', name: 'Two', rows: [makeRow()], readError: shutDown() },
        { id: 'p3', name: 'Three', rows: [makeRow()], readError: shutDown() },
      ]);
      const stats = await service.getDashboardStats({ kind: 'all' }, 'all');

      expect(stats.skippedProjects).toBeUndefined();
      expect(stats.indexRestarting).toBe(true);
      // The loop stopped at the first project rather than failing each in turn.
      expect(openReader).toHaveBeenCalledTimes(1);
      // One line, and no Error object handed to the console, so no stack.
      expect(consoleWarn).toHaveBeenCalledTimes(1);
      for (const argument of consoleWarn.mock.calls[0]) {
        expect(argument).not.toBeInstanceOf(Error);
      }
    } finally {
      consoleWarn.mockRestore();
    }
  });

  it('a down retrieval worker flags a single-project read too, rather than answering zeros', async () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { service } = makeService([
        {
          id: 'p1',
          name: 'One',
          rows: [makeRow()],
          readError: { method: 'listTurnGroups', error: new RetrievalUnavailableError('The retrieval worker exited') },
        },
      ]);
      const stats = await service.getDashboardStats({ kind: 'project', projectId: 'p1' }, 'today');

      expect(stats.indexRestarting).toBe(true);
      expect(stats.skippedProjects).toBeUndefined();
    } finally {
      consoleWarn.mockRestore();
    }
  });

  it('merges every project before one global fold: KPIs sum, breakdowns merge', async () => {
    const { service } = makeService([
      {
        id: 'p1',
        name: 'One',
        rows: [makeRow({ sessionRecordId: 'a', agent: 'claude', effort: 'high', totalCostUsd: 2 })],
        groups: [makeGroup({ sessionId: 'a' })],
      },
      {
        id: 'p2',
        name: 'Two',
        rows: [makeRow({ sessionRecordId: 'b', agent: 'codex', totalCostUsd: 3 })],
        groups: [makeGroup({ sessionId: 'b' })],
      },
    ]);
    const stats = await service.getDashboardStats({ kind: 'all' }, 'all');

    expect(stats.kpis.totalCostUsd).toBe(5);
    expect(stats.kpis.sessionCount).toBe(2);
    expect(stats.byAgent.map((entry) => entry.agent).sort()).toEqual(['claude', 'codex']);
    expect(stats.byEffort).toHaveLength(2);
    expect(stats.byEffort.map((entry) => entry.effort)).toEqual(expect.arrayContaining(['high', null]));
    expect(stats.perProject).toEqual([
      expect.objectContaining({ projectId: 'p1', projectName: 'One', costUsd: 2, sessionCount: 1, topAgent: 'claude' }),
      expect.objectContaining({ projectId: 'p2', projectName: 'Two', costUsd: 3, sessionCount: 1, topAgent: 'codex' }),
    ]);
  });

  it('sums filesChanged into each perProject summary (previously dropped)', async () => {
    const { service } = makeService([
      {
        id: 'p1',
        name: 'One',
        rows: [
          makeRow({ sessionRecordId: 'a', filesChanged: 2 }),
          makeRow({ sessionRecordId: 'b', filesChanged: 3 }),
        ],
      },
    ]);
    const stats = await service.getDashboardStats({ kind: 'all' }, 'all');

    expect(stats.perProject?.[0]).toEqual(expect.objectContaining({ filesChanged: 5 }));
  });

  it('perProject tokens and cache reads come from the TURN ledger (not the usage_history snapshot columns), and active time is PER PROJECT', async () => {
    // summarizeProject switched from totals.totalInputTokens/totalOutputTokens
    // (usage_history's context-window snapshot columns) to a fold over this
    // project's own turnGroups. makeRow's defaults (100/40) and makeGroup's
    // (50/25) are deliberately different so a reversion to the old columns is
    // caught by a wrong number, not a coincidentally-matching one. activeMs /
    // activeSessionsCovered come from `projectActive`, read per project inside
    // the loop - never the app-wide accumulator - so each project must show
    // its OWN reading, not the other project's or a summed one.
    //
    // cacheReadTokens is the same kind of fold: a project's cache reads are the
    // SUM of its own turn groups' cache reads. makeGroup defaults it to 0, so
    // the groups below set distinct non-zero values (a 0 would pass against a
    // dropped field). p1 has two groups in two buckets so the assertion is a
    // sum rather than a copy of one group; the second carries no fresh input or
    // output, so the token expectations below stay 50/25. That group's bucket
    // is the NEXT 5-minute bucket, never an earlier one: an earlier bucket
    // falls before local midnight for the first minutes of the day and the
    // 'today' read would drop it (a plain 'today' read has no upper bound).
    const currentBucketStartMs = Math.floor(Date.now() / TURN_GROUP_MS) * TURN_GROUP_MS;
    const { service } = makeService([
      {
        id: 'p1',
        name: 'One',
        rows: [makeRow({ sessionRecordId: 'a' })],
        groups: [
          makeGroup({ sessionId: 'a', cacheReadTokens: 300 }),
          makeGroup({
            sessionId: 'a',
            bucketStartMs: currentBucketStartMs + TURN_GROUP_MS,
            inputTokens: 0,
            outputTokens: 0,
            cacheReadTokens: 700,
          }),
        ],
        activeTotals: { activeMs: 600_000, waitingMs: 240_000, sessionsCovered: 3 },
      },
      {
        id: 'p2',
        name: 'Two',
        rows: [makeRow({ sessionRecordId: 'b', totalInputTokens: 200, totalOutputTokens: 80 })],
        groups: [makeGroup({ sessionId: 'b', inputTokens: 70, outputTokens: 35, cacheReadTokens: 40 })],
        activeTotals: { activeMs: 900_000, waitingMs: 100_000, sessionsCovered: 5 },
      },
    ]);
    const stats = await service.getDashboardStats({ kind: 'all' }, 'today');

    const p1 = stats.perProject!.find((project) => project.projectId === 'p1')!;
    const p2 = stats.perProject!.find((project) => project.projectId === 'p2')!;
    expect(p1.inputTokens).toBe(50);
    expect(p1.outputTokens).toBe(25);
    expect(p2.inputTokens).toBe(70);
    expect(p2.outputTokens).toBe(35);
    // Each project's own sum: p1 = 300 + 700, p2 = 40. Not the app-wide 1,040.
    expect(p1.cacheReadTokens).toBe(1000);
    expect(p2.cacheReadTokens).toBe(40);
    expect(p1.activeMs).toBe(600_000);
    expect(p1.activeSessionsCovered).toBe(3);
    expect(p1.waitingMs).toBe(240_000);
    expect(p2.activeMs).toBe(900_000);
    expect(p2.activeSessionsCovered).toBe(5);
    expect(p2.waitingMs).toBe(100_000);
  });

  it("All Time buckets adapt to the data span: a two-week history renders DAILY, not three weekly bars", async () => {
    const nowMs = Date.now();
    const dayMs = 24 * 3_600_000;
    const { service } = makeService([
      {
        id: 'p1',
        name: 'One',
        rows: [
          makeRow({ sessionRecordId: 'old', sessionStartedAt: new Date(nowMs - 14 * dayMs).toISOString() }),
          makeRow({ sessionRecordId: 'new', sessionStartedAt: new Date(nowMs - dayMs).toISOString() }),
        ],
      },
    ], nowMs);
    const stats = await service.getDashboardStats({ kind: 'project', projectId: 'p1' }, 'all');

    expect(stats.costBucketSizeMs).toBe(dayMs);
    expect(stats.bucketSizeMs).toBe(dayMs);
    // Dense daily grid across the ~2-week span (14-16 local-day buckets).
    expect(stats.costSeries.length).toBeGreaterThanOrEqual(14);
    expect(stats.costSeries.length).toBeLessThanOrEqual(16);
  });

  it('burn rate divides by the REPORTED (bucket-aligned) range start, matching the returned rangeStartMs', async () => {
    // 'all' period with a session that does NOT start at local midnight, so
    // the bucket-aligned start the payload REPORTS (stats.rangeStartMs) sits
    // strictly earlier than the raw session-start-derived range start.
    // Before this fix, computeKpis divided by the raw internal rangeStartMs
    // while the payload reported the bucket-aligned one, so
    // burnRateUsdPerHour * (rangeEndMs - rangeStartMs) did not reproduce
    // totalCostUsd - the tile and its own rate implied two different window
    // lengths. Anchored to a fixed local time so the misalignment (a session
    // starting mid-afternoon, not at local midnight) cannot depend on when
    // the suite happens to run.
    const nowMs = new Date(2026, 6, 10, 18, 0, 0).getTime();
    const sessionStartedAt = new Date(2026, 6, 5, 14, 30, 0);
    const { service } = makeService([
      {
        id: 'p1',
        name: 'One',
        rows: [makeRow({ sessionStartedAt: sessionStartedAt.toISOString(), totalCostUsd: 24 })],
      },
    ], nowMs);

    const stats = await service.getDashboardStats({ kind: 'project', projectId: 'p1' }, 'all');

    // The vacuity guard: prove the two really differ before trusting the
    // reproduction check below.
    expect(stats.rangeStartMs).toBeLessThan(sessionStartedAt.getTime());
    const hours = (stats.rangeEndMs - stats.rangeStartMs) / 3_600_000;
    expect(stats.kpis.burnRateUsdPerHour! * hours).toBeCloseTo(stats.kpis.totalCostUsd, 6);
  });

  it('a day drill bounds BOTH reads to the local day and re-scopes the range at hourly granularity', async () => {
    const nowMs = Date.now();
    const dayMs = 24 * 3_600_000;
    const { service, readerCalls } = makeService([{ id: 'p1', name: 'One' }], nowMs);

    // Drill into 3 local days ago (any ms within the day is accepted).
    const target = new Date(nowMs - 3 * dayMs);
    const dayStartMs = new Date(target.getFullYear(), target.getMonth(), target.getDate()).getTime();
    const dayEndMs = new Date(target.getFullYear(), target.getMonth(), target.getDate() + 1).getTime();
    const stats = await service.getDashboardStats(
      { kind: 'project', projectId: 'p1' },
      'all',
      { dayStartMs: dayStartMs + 5 * 3_600_000 },
    );

    const totalsCall = readerCalls.find((call) => call.method === 'getUsageTotals');
    const groupCall = readerCalls.find((call) => call.method === 'listTurnGroups');
    // Without the upper bound a past day's read would include every later session.
    expect(totalsCall?.sinceIso).toBe(new Date(dayStartMs).toISOString());
    expect(totalsCall?.untilIso).toBe(new Date(dayEndMs).toISOString());
    expect(groupCall?.sinceMs).toBe(dayStartMs);
    expect(groupCall?.untilMs).toBe(dayEndMs);

    expect(stats.rangeStartMs).toBe(dayStartMs);
    expect(stats.rangeEndMs).toBe(dayEndMs);
    // Today-style granularity inside the drilled day.
    expect(stats.costBucketSizeMs).toBe(3_600_000);
    expect(stats.bucketSizeMs).toBe(30 * 60_000);
    // A drill compares against the PRECEDING local day.
    expect(stats.previousKpis).not.toBeNull();
    const previousDayCall = readerCalls.find(
      (call) => call.method === 'getUsageTotals' && call.sinceIso === new Date(new Date(dayStartMs).setDate(new Date(dayStartMs).getDate() - 1)).toISOString(),
    );
    expect(previousDayCall?.untilIso).toBe(new Date(dayStartMs).toISOString());
  });

  it('the previous window reads KPI inputs only (previousKpis has no breakdowns or series)', async () => {
    const { service, readerCalls } = makeService([{ id: 'p1', name: 'One', rows: [makeRow()] }]);
    await service.getDashboardStats({ kind: 'project', projectId: 'p1' }, 'today');

    const currentSinceIso = computePeriodCutoff('today');
    // Of the ISO-windowed reads, only the usage_history totals repeat for the
    // previous window: no rollup (breakdowns) and no cost groups (series).
    const previousCalls = readerCalls.filter((call) => call.sinceIso !== undefined && call.sinceIso !== currentSinceIso);
    expect(previousCalls.length).toBeGreaterThan(0);
    expect(previousCalls.every((call) => call.method === 'getUsageTotals')).toBe(true);
    const previousGroupCalls = readerCalls.filter(
      (call) => call.method === 'listTurnGroups' && call.costSinceIso !== currentSinceIso,
    );
    expect(previousGroupCalls).toHaveLength(1);
  });

  it('reads subagent totals for the PREVIOUS window too, so its KPI fields are not zero', async () => {
    // Regression guard: every subagent* field lives on UsageKpis, which is also
    // the shape of previousKpis. Wiring the new read into the current-window
    // branch alone leaves them 0 there, and the tiles diff against
    // previousKpis - so a genuine "fan-out grew 20%" would render as a full-size
    // delta against nothing on every single load. The UI tier cannot catch this:
    // it renders whatever __dashboardStatsFixture supplies.
    const nowMs = Date.now();
    // The 'today' previous window is [local yesterday midnight, local today
    // midnight). Anchored to yesterday NOON so the fixture lands inside it at
    // whatever local time the suite happens to run - a fixed hour offset from
    // now falls out of the window when run near midnight.
    const yesterdayNoon = new Date(nowMs);
    yesterdayNoon.setDate(yesterdayNoon.getDate() - 1);
    yesterdayNoon.setHours(12, 0, 0, 0);
    const previousMs = yesterdayNoon.getTime();
    const { service, readerCalls } = makeService([{
      id: 'p1',
      name: 'One',
      rows: [
        makeRow({ sessionRecordId: 'today', sessionStartedAt: new Date(nowMs).toISOString() }),
        makeRow({ sessionRecordId: 'yesterday', sessionStartedAt: new Date(previousMs).toISOString() }),
      ],
      subagents: [
        { tsMs: nowMs, agentType: 'review-finder', inputTokens: 300, outputTokens: 120, cacheCreationTokens: 40, cacheReadTokens: 9000, turnCount: 12, subagentCount: 3, nestedTurnCount: 0, nestedSubagentCount: 0, maxSpawnDepth: 1 },
        { tsMs: previousMs, agentType: 'review-finder', inputTokens: 100, outputTokens: 50, cacheCreationTokens: 20, cacheReadTokens: 4000, turnCount: 5, subagentCount: 2, nestedTurnCount: 0, nestedSubagentCount: 0, maxSpawnDepth: 1 },
      ],
    }]);

    const stats = await service.getDashboardStats({ kind: 'project', projectId: 'p1' }, 'today');

    expect(stats.kpis.subagentInputTokens).toBe(300);
    expect(stats.kpis.subagentOutputTokens).toBe(120);
    expect(stats.kpis.subagentCount).toBe(3);
    expect(stats.previousKpis).not.toBeNull();
    expect(stats.previousKpis!.subagentInputTokens).toBe(100);
    expect(stats.previousKpis!.subagentOutputTokens).toBe(50);
    expect(stats.previousKpis!.subagentCount).toBe(2);
    // Two windows, two reads.
    expect(readerCalls.filter((call) => call.method === 'listSubagentTotals')).toHaveLength(2);
  });

  it('reads active-time totals for the PREVIOUS window too, so Avg Active is not zeroed out', async () => {
    // Same regression shape as the subagent test above, one field over: the
    // service accumulates previousActiveMsTotal/previousActiveSessionsCovered
    // in the `if (previousWindow)` branch, and a dropped read there leaves
    // previousKpis.activeMs at 0 even though the ledger genuinely has activity
    // - which renders as a full-size delta on the Avg Active tile every load.
    // Uses activeIntervals (not the static activeTotals) so the current and
    // previous windows get genuinely DIFFERENT numbers: a dropped read reads
    // as 0, not as a coincidence.
    const nowMs = Date.now();
    const yesterdayNoon = new Date(nowMs);
    yesterdayNoon.setDate(yesterdayNoon.getDate() - 1);
    yesterdayNoon.setHours(12, 0, 0, 0);
    const previousMs = yesterdayNoon.getTime();
    const { service, readerCalls } = makeService([{
      id: 'p1',
      name: 'One',
      rows: [
        makeRow({ sessionRecordId: 'today', sessionStartedAt: new Date(nowMs).toISOString() }),
        makeRow({ sessionRecordId: 'yesterday', sessionStartedAt: new Date(previousMs).toISOString() }),
      ],
      activeIntervals: [
        { tsMs: nowMs, activeMs: 600_000, sessionId: 'today-a' },
        { tsMs: previousMs, activeMs: 300_000, sessionId: 'yesterday-a' },
      ],
    }]);

    const stats = await service.getDashboardStats({ kind: 'project', projectId: 'p1' }, 'today');

    expect(stats.kpis.activeMs).toBe(600_000);
    expect(stats.kpis.activeSessionsCovered).toBe(1);
    expect(stats.previousKpis).not.toBeNull();
    expect(stats.previousKpis!.activeMs).toBe(300_000);
    expect(stats.previousKpis!.activeSessionsCovered).toBe(1);
    // Two windows, two reads.
    expect(readerCalls.filter((call) => call.method === 'getActivityTotals')).toHaveLength(2);
  });

  it('keeps subagent tokens OUT of the main-thread KPI fields and series', async () => {
    const seedMs = aMinuteAgoToday();
    const { service } = makeService([{
      id: 'p1',
      name: 'One',
      rows: [makeRow()],
      groups: [{ bucketStartMs: seedMs, modelId: 'model-x', inputTokens: 200, outputTokens: 100, cacheCreationTokens: 10, cacheReadTokens: 1000, turnCount: 2, sessionRecordId: 'session-1' }],
      // A realistic fan-out: an order of magnitude more than the driver.
      subagents: [
        { tsMs: seedMs, agentType: 'review-finder', inputTokens: 9000, outputTokens: 3000, cacheCreationTokens: 500, cacheReadTokens: 2_400_000, turnCount: 96, subagentCount: 4, nestedTurnCount: 0, nestedSubagentCount: 0, maxSpawnDepth: 1 },
      ],
    }]);

    const stats = await service.getDashboardStats({ kind: 'project', projectId: 'p1' }, 'today');

    // The four turn fields and the token series are the MAIN THREAD, which is
    // what makes them comparable back through the whole history.
    expect(stats.kpis.turnInputTokens).toBe(200);
    expect(stats.kpis.turnOutputTokens).toBe(100);
    expect(stats.kpis.cacheReadTokens).toBe(1000);
    expect(stats.tokenSeries.reduce((total, point) => total + point.inputTokens, 0)).toBe(200);
    // Additive, in their own fields.
    expect(stats.kpis.subagentInputTokens).toBe(9000);
    expect(stats.kpis.subagentCacheReadTokens).toBe(2_400_000);
    expect(stats.bySubagentType).toEqual([
      { agentType: 'review-finder', inputTokens: 9000, outputTokens: 3000, cacheCreationTokens: 500, cacheReadTokens: 2_400_000, turnCount: 96, subagentCount: 4, nestedTurnCount: 0, nestedSubagentCount: 0, maxSpawnDepth: 1 },
    ]);
  });

  it('merges one subagent type across projects in an app-wide rollup', async () => {
    const nowMs = Date.now();
    const { service } = makeService([
      {
        id: 'p1',
        name: 'One',
        rows: [makeRow()],
        subagents: [
          { tsMs: nowMs, agentType: 'review-finder', inputTokens: 100, outputTokens: 10, cacheCreationTokens: 1, cacheReadTokens: 500, turnCount: 4, subagentCount: 2, nestedTurnCount: 0, nestedSubagentCount: 0, maxSpawnDepth: 1 },
          { tsMs: nowMs, agentType: null, inputTokens: 7, outputTokens: 3, cacheCreationTokens: 0, cacheReadTokens: 9, turnCount: 1, subagentCount: 1, nestedTurnCount: 0, nestedSubagentCount: 0, maxSpawnDepth: 1 },
        ],
      },
      {
        id: 'p2',
        name: 'Two',
        rows: [makeRow({ sessionRecordId: 'session-2' })],
        subagents: [
          { tsMs: nowMs, agentType: 'review-finder', inputTokens: 50, outputTokens: 5, cacheCreationTokens: 2, cacheReadTokens: 900, turnCount: 3, subagentCount: 1, nestedTurnCount: 0, nestedSubagentCount: 0, maxSpawnDepth: 1 },
        ],
      },
    ]);

    const stats = await service.getDashboardStats({ kind: 'all' }, 'today');

    // SQL groups within one project DB, so the same type arrives once per
    // project and has to be merged here. Heaviest cache read leads.
    expect(stats.bySubagentType).toEqual([
      { agentType: 'review-finder', inputTokens: 150, outputTokens: 15, cacheCreationTokens: 3, cacheReadTokens: 1400, turnCount: 7, subagentCount: 3, nestedTurnCount: 0, nestedSubagentCount: 0, maxSpawnDepth: 1 },
      // A null type is a real bucket (no sidecar, no inline attribution), not a
      // row to drop.
      { agentType: null, inputTokens: 7, outputTokens: 3, cacheCreationTokens: 0, cacheReadTokens: 9, turnCount: 1, subagentCount: 1, nestedTurnCount: 0, nestedSubagentCount: 0, maxSpawnDepth: 1 },
    ]);
    expect(stats.kpis.subagentCount).toBe(4);
  });

  it('a custom month window bounds both reads, buckets daily, and compares against the preceding same-length window', async () => {
    const nowMs = new Date(2026, 6, 10, 12).getTime();
    const sinceMs = new Date(2026, 3, 1).getTime();
    const untilMs = new Date(2026, 5, 1).getTime();
    const { service, readerCalls } = makeService(
      [{ id: 'p1', name: 'One', rows: [makeRow({ sessionStartedAt: new Date(2026, 3, 10).toISOString() })] }],
      nowMs,
    );
    const stats = await service.getDashboardStats({ kind: 'project', projectId: 'p1' }, 'month', null, { sinceMs, untilMs });

    // Current-window reads carry the window's bounds.
    const totalsCall = readerCalls.find((call) => call.method === 'getUsageTotals' && call.sinceIso === new Date(sinceMs).toISOString());
    expect(totalsCall?.untilIso).toBe(new Date(untilMs).toISOString());
    // The range clamps to the (fully past) window at daily granularity
    // (61-day span stays under the weekly-widening threshold).
    expect(stats.rangeStartMs).toBe(sinceMs);
    expect(stats.rangeEndMs).toBe(untilMs);
    expect(stats.bucketSizeMs).toBe(24 * 3_600_000);
    expect(stats.costBucketSizeMs).toBe(24 * 3_600_000);
    // Deltas compare against the same-length window immediately preceding.
    const spanMs = untilMs - sinceMs;
    const previousTotalsCall = readerCalls.find(
      (call) => call.method === 'getUsageTotals' && call.sinceIso === new Date(sinceMs - spanMs).toISOString(),
    );
    expect(previousTotalsCall?.untilIso).toBe(new Date(sinceMs).toISOString());
    expect(stats.previousKpis).not.toBeNull();
  });

  it('ships previousKpis for bounded periods and null for All Time', async () => {
    const { service } = makeService([{ id: 'p1', name: 'One', rows: [makeRow()] }]);
    expect((await service.getDashboardStats({ kind: 'project', projectId: 'p1' }, 'week')).previousKpis).not.toBeNull();
    expect((await service.getDashboardStats({ kind: 'project', projectId: 'p1' }, 'all')).previousKpis).toBeNull();
  });

  it('returns an all-zero payload when no project has data', async () => {
    const nowMs = Date.now();
    const { service } = makeService([{ id: 'p1', name: 'One' }], nowMs);
    const stats = await service.getDashboardStats({ kind: 'all' }, 'all');

    expect(stats.kpis.totalTokens).toBe(0);
    expect(stats.kpis.burnRateTokensPerHour).toBeNull();
    expect(stats.byModel).toEqual([]);
    expect(stats.byAgent).toEqual([]);
    expect(stats.byEffort).toEqual([]);
  });

  it('stats.earliestTurnMs is the MIN across projects, skipping a project with none', async () => {
    // p1 is processed FIRST and carries the LARGER value (5000); p2 is
    // processed SECOND and carries the SMALLER one (2000). That ascending
    // fixture-vs-processing order is what discriminates a correct `<` from an
    // inverted `>`: with p1 alone (or with p2's value larger than p1's), a
    // flipped comparison would still land on the right answer by coincidence.
    const { service } = makeService([
      { id: 'p1', name: 'One', rows: [makeRow({ sessionRecordId: 'a' })], earliestTurnMs: 5000 },
      { id: 'p2', name: 'Two', rows: [makeRow({ sessionRecordId: 'b' })], earliestTurnMs: 2000 },
      // No turn data at all for this project - must not overwrite the real
      // minimum with null.
      { id: 'p3', name: 'Three', rows: [makeRow({ sessionRecordId: 'c' })], earliestTurnMs: null },
    ]);
    const stats = await service.getDashboardStats({ kind: 'all' }, 'today');

    expect(stats.earliestTurnMs).toBe(2000);
  });

  it('stats.earliestTurnMs is null when no scoped project has any turn data', async () => {
    const { service } = makeService([
      { id: 'p1', name: 'One', rows: [makeRow()], earliestTurnMs: null },
    ]);
    const stats = await service.getDashboardStats({ kind: 'project', projectId: 'p1' }, 'today');

    expect(stats.earliestTurnMs).toBeNull();
  });
});

describe('usage-stats service: subagentBlindAgents', () => {
  // Mirrors the fake reader's own capability stub above: only 'claude' reports.
  it('names the agent that ran but cannot report subagent usage, excludes the reporting agent, and drops a null agent', async () => {
    const { service } = makeService([
      {
        id: 'p1',
        name: 'One',
        rows: [
          makeRow({ sessionRecordId: 'a', agent: 'claude' }),
          makeRow({ sessionRecordId: 'b', agent: 'codex' }),
          makeRow({ sessionRecordId: 'c', agent: null }),
        ],
      },
    ]);
    const stats = await service.getDashboardStats({ kind: 'project', projectId: 'p1' }, 'today');

    expect(stats.subagentBlindAgents).toEqual(['codex']);
  });

  it('sorts and dedups several non-reporting agents even when multiple sessions share one', async () => {
    const { service } = makeService([
      {
        id: 'p1',
        name: 'One',
        rows: [
          makeRow({ sessionRecordId: 'a', agent: 'gemini' }),
          makeRow({ sessionRecordId: 'b', agent: 'codex' }),
          // A second 'codex' session must not produce a second 'codex' entry.
          makeRow({ sessionRecordId: 'c', agent: 'codex' }),
        ],
      },
    ]);
    const stats = await service.getDashboardStats({ kind: 'project', projectId: 'p1' }, 'today');

    expect(stats.subagentBlindAgents).toEqual(['codex', 'gemini']);
  });
});

describe('usage-stats service: live session count overlay', () => {
  // The originally-reported gap was specifically the SESSIONS KPI/Live view
  // undercounting live agents, so the live merge is scoped to `sessionCount`
  // ONLY (both the headline kpis and each perProject entry). Cost/tokens stay
  // purely ledger-derived: KpiTiles layers live cost/tokens itself client-side
  // (useLiveUsageAggregate, fed by pushed usage events with zero IPC
  // round-trip, required for instant reactivity) - merging them here too
  // would double-count against that client-side overlay.

  it('adds a live session (different id) to sessionCount, without touching cost/tokens', async () => {
    const { service } = makeService([
      { id: 'p1', name: 'One', rows: [makeRow({ sessionRecordId: 'finalized-1', totalInputTokens: 100, totalOutputTokens: 40, totalCostUsd: 1 })] },
    ]);
    const stats = await service.getDashboardStats(
      { kind: 'project', projectId: 'p1' },
      'today',
      null,
      null,
      [makeLiveSession({ sessionRecordId: 'live-1', projectId: 'p1', inputTokens: 500, outputTokens: 200, costUsd: 5 })],
    );

    expect(stats.kpis.sessionCount).toBe(2);
    expect(stats.kpis.totalInputTokens).toBe(100);
    expect(stats.kpis.totalOutputTokens).toBe(40);
    expect(stats.kpis.totalCostUsd).toBe(1);
  });

  it('does NOT double-count a live session already snapshotted into the ledger for the same id', async () => {
    const { service } = makeService([
      { id: 'p1', name: 'One', rows: [makeRow({ sessionRecordId: 'shared-id' })] },
    ]);
    const stats = await service.getDashboardStats(
      { kind: 'project', projectId: 'p1' },
      'today',
      null,
      null,
      [makeLiveSession({ sessionRecordId: 'shared-id', projectId: 'p1' })],
    );

    expect(stats.kpis.sessionCount).toBe(1);
  });

  it('dedups against the ledger via the windowed COUNT, not an unbounded one', async () => {
    const { service, readerCalls } = makeService([
      { id: 'p1', name: 'One', rows: [makeRow({ sessionRecordId: 'shared-id' })] },
    ]);
    await service.getDashboardStats(
      { kind: 'project', projectId: 'p1' },
      'today',
      null,
      null,
      [makeLiveSession({ sessionRecordId: 'shared-id', projectId: 'p1' })],
    );

    const dedupCall = readerCalls.find((call) => call.method === 'countSessionsRepresented');
    expect(dedupCall?.sessionRecordIds).toEqual(['shared-id']);
    expect(dedupCall?.sinceIso).toBe(computePeriodCutoff('today'));
  });

  it('skips the dedup query entirely when a project has no live sessions', async () => {
    const { service, readerCalls } = makeService([
      { id: 'p1', name: 'One', rows: [makeRow()] },
    ]);
    await service.getDashboardStats({ kind: 'project', projectId: 'p1' }, 'today');

    expect(readerCalls.some((call) => call.method === 'countSessionsRepresented')).toBe(false);
  });

  it('sums liveLedgerBaseline.costUsd across live sessions in DIFFERENT projects, windowed', async () => {
    // The `+=` accumulator is load-bearing: two projects each contribute a
    // live session already snapshotted into their own project's ledger, and
    // the total has to be the SUM (8), not the last project's value alone (5)
    // or the first's (3).
    const { service, readerCalls } = makeService([
      { id: 'p1', name: 'One', rows: [makeRow({ sessionRecordId: 'live-p1', totalCostUsd: 3 })] },
      { id: 'p2', name: 'Two', rows: [makeRow({ sessionRecordId: 'live-p2', totalCostUsd: 5 })] },
      // No live session here at all - the sum query must not even run.
      { id: 'p3', name: 'Three', rows: [] },
    ]);
    const stats = await service.getDashboardStats(
      { kind: 'all' },
      'today',
      null,
      null,
      [
        makeLiveSession({ sessionRecordId: 'live-p1', projectId: 'p1' }),
        makeLiveSession({ sessionRecordId: 'live-p2', projectId: 'p2' }),
      ],
    );

    expect(stats.liveLedgerBaseline).toEqual({ costUsd: 8 });
    expect(readerCalls.some((call) => call.projectId === 'p3' && call.method === 'sumSessionsRepresented')).toBe(false);
  });

  it('leaves liveLedgerBaseline at zero when no live session is in scope', async () => {
    const { service, readerCalls } = makeService([
      { id: 'p1', name: 'One', rows: [makeRow({ sessionRecordId: 'finalized-1', totalCostUsd: 9 })] },
    ]);
    const stats = await service.getDashboardStats({ kind: 'project', projectId: 'p1' }, 'today');

    expect(stats.liveLedgerBaseline).toEqual({ costUsd: 0 });
    expect(readerCalls.some((call) => call.method === 'sumSessionsRepresented')).toBe(false);
  });

  it('scopes live sessions to the matching project in an app-wide rollup, and rolls up into the headline count', async () => {
    const { service } = makeService([
      { id: 'p1', name: 'One', rows: [] },
      { id: 'p2', name: 'Two', rows: [] },
    ]);
    const stats = await service.getDashboardStats(
      { kind: 'all' },
      'today',
      null,
      null,
      [makeLiveSession({ sessionRecordId: 'live-p1', projectId: 'p1' })],
    );

    const p1Summary = stats.perProject?.find((project) => project.projectId === 'p1');
    const p2Summary = stats.perProject?.find((project) => project.projectId === 'p2');
    expect(p1Summary?.sessionCount).toBe(1);
    expect(p2Summary?.sessionCount).toBe(0);
    expect(stats.kpis.sessionCount).toBe(1);
  });

  it('defaults to no live overlay when liveSessions is omitted (MCP command handler call shape)', async () => {
    const { service } = makeService([
      { id: 'p1', name: 'One', rows: [makeRow({ sessionRecordId: 'finalized-1' })] },
    ]);
    const stats = await service.getDashboardStats({ kind: 'project', projectId: 'p1' }, 'today');

    expect(stats.kpis.sessionCount).toBe(1);
  });
});
