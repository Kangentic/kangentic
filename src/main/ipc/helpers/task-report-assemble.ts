/**
 * The completed task view's report, assembled from rows (`sessions.getTaskReport`).
 *
 * Pure: rows in, report out, so its rules are unit tested on plain data.
 * `task-report.ts` reads the rows (the project database on main, and the
 * retrieval worker for what only the index holds) and calls `assembleTaskReport`.
 */

import type {
  AutomationRun,
  BackgroundCallJob,
  SessionSummary,
  Swimlane,
  TaskMoveRecord,
  TaskReport,
  TaskReportActivity,
  TaskReportActivityKind,
  TaskReportActivitySplit,
  TaskReportBackgroundCall,
  TaskReportBackgroundCallsTotal,
  TaskReportCallOutcome,
  TaskReportColumn,
  TaskReportConversation,
  TaskReportKnowledge,
  TaskReportAgentKind,
  TaskReportAgentTokenSource,
  TaskReportAgentUsage,
  TaskReportAgentsTotal,
  TaskReportRouteColumn,
  TaskReportRun,
  TaskReportRunsTotal,
  TaskReportSummaryState,
  TaskReportTotals,
} from '../../../shared/types';
import { legDeltas } from '../../usage-stats/leg-deltas';
import { baseModelLabel, parseModelId } from '../../../shared/agent/model-id';
import { isBackgroundCallJob } from '../../../shared/usage-stats/background-call-jobs';
import { parseToolBreakdown, type TaskReportSessionRecord } from '../../db/repositories/session-repository';
import type { TaskBackgroundCallRow } from '../../db/repositories/background-call-repository';
import type { TaskConversationUsageRow } from '../../retrieval/conversation/conversation-usage-store';
import type { DesignAgentUsageRow } from '../../db/repositories/design-agent-usage-repository';
import type { TaskKnowledge } from '../../retrieval/task-knowledge';
import type { SessionActivityInterval } from '../../activity-engine/activity-interval-store';

export interface TaskReportInput {
  /** Every session row of the task, in any order. */
  sessions: ReadonlyArray<TaskReportSessionRecord>;
  swimlanes: ReadonlyArray<Swimlane>;
  /** The task's column moves, oldest first. */
  moves: ReadonlyArray<TaskMoveRecord>;
  /**
   * The task's activity intervals (`ActivityIntervalStore.getForTask`), oldest
   * first. Absent reads as none: the report then carries no split.
   */
  intervals?: ReadonlyArray<SessionActivityInterval>;
  summary: SessionSummary | null;
  automationRuns: ReadonlyArray<AutomationRun>;
  /** Each automation's Condition text, by automation id. */
  conditionsByAutomationId: ReadonlyMap<string, string>;
  backgroundCalls: ReadonlyArray<TaskBackgroundCallRow>;
  /** Null when the turn ledger could not be read. */
  ledger: ReadonlyArray<TaskConversationUsageRow> | null;
  /** The task's Design agent sessions (`design_agent_usage`). Absent reads as none. */
  designAgentUsage?: ReadonlyArray<DesignAgentUsageRow>;
  knowledge: TaskKnowledge | null;
  summaryState: TaskReportSummaryState;
  /** Epoch ms, standing in for the end of a stay or a run that has not ended. */
  nowMs: number;
}

interface Interval {
  column: TaskReportColumn;
  startMs: number;
  endMs: number;
}

function toColumn(swimlane: Swimlane): TaskReportColumn {
  return { swimlaneId: swimlane.id, name: swimlane.name, color: swimlane.color, icon: swimlane.icon, role: swimlane.role };
}

function isWorkingColumn(column: TaskReportColumn): boolean {
  return column.role !== 'todo' && column.role !== 'done';
}

function endOf(record: TaskReportSessionRecord): string | null {
  return record.suspended_at ?? record.exited_at;
}

/** Each stay in a column, from one move to the next. The last stay runs to now. */
function stays(moves: ReadonlyArray<TaskMoveRecord>, columnsById: ReadonlyMap<string, TaskReportColumn>, nowMs: number): Interval[] {
  const intervals: Interval[] = [];
  moves.forEach((move, index) => {
    const column = columnsById.get(move.to_swimlane_id);
    if (!column) return;
    const startMs = Date.parse(move.at);
    const next = moves[index + 1];
    const endMs = next ? Date.parse(next.at) : nowMs;
    if (Number.isNaN(startMs) || Number.isNaN(endMs)) return;
    intervals.push({ column, startMs, endMs: Math.max(startMs, endMs) });
  });
  return intervals;
}

/**
 * One activity band while it is being assembled: a closed interval clipped to
 * the task's span and cut at each column move, still knowing its session.
 */
interface AssembledBand {
  sessionId: string;
  startMs: number;
  endMs: number;
  kind: TaskReportActivityKind;
  swimlaneId: string | null;
}

/**
 * An idle interval counts as an approval by the state it OPENED with: the
 * recorder does not close an idle row on an idle/permission crossing, since
 * both share the idle disposition.
 */
function kindOf(interval: SessionActivityInterval): TaskReportActivityKind {
  if (interval.disposition === 'active') return 'active';
  // activity-state-ok: granular, the approval share inside an idle interval, not the idle/active bucket.
  return interval.state === 'permission' ? 'approval' : 'waiting';
}

/**
 * The task's closed intervals as bands: each clipped to the task's span (an
 * open bound is not clipped) and cut at every stay boundary, so a band lies in
 * one column. Time before the first move has no column (`swimlaneId` null).
 */
function bandsOf(
  intervals: ReadonlyArray<SessionActivityInterval>,
  columnStays: ReadonlyArray<Interval>,
  spanStartMs: number | null,
  spanEndMs: number | null,
): AssembledBand[] {
  const bands: AssembledBand[] = [];
  for (const interval of intervals) {
    if (interval.durationMs === null || interval.endedMs === null) continue;
    const startMs = spanStartMs === null ? interval.startedMs : Math.max(interval.startedMs, spanStartMs);
    const endMs = spanEndMs === null ? interval.endedMs : Math.min(interval.endedMs, spanEndMs);
    if (endMs <= startMs) continue;
    const kind = kindOf(interval);
    const cuts = [startMs];
    for (const stay of columnStays) {
      if (stay.startMs > startMs && stay.startMs < endMs) cuts.push(stay.startMs);
      if (stay.endMs > startMs && stay.endMs < endMs) cuts.push(stay.endMs);
    }
    const boundaries = [...new Set(cuts)].sort((first, second) => first - second);
    boundaries.push(endMs);
    for (let index = 0; index < boundaries.length - 1; index += 1) {
      const pieceStartMs = boundaries[index];
      const pieceEndMs = boundaries[index + 1];
      if (pieceEndMs <= pieceStartMs) continue;
      const midpointMs = (pieceStartMs + pieceEndMs) / 2;
      const stay = columnStays.find((candidate) => candidate.startMs <= midpointMs && midpointMs < candidate.endMs);
      bands.push({ sessionId: interval.sessionId, startMs: pieceStartMs, endMs: pieceEndMs, kind, swimlaneId: stay?.column.swimlaneId ?? null });
    }
  }
  return bands.sort((first, second) => first.startMs - second.startMs);
}

/**
 * The bands on one line, the way the Route card's lane draws them: where two
 * sessions overlap (an isolated column's own beside the main one), the band
 * that started first keeps the overlap. The task's split is read from this,
 * so it never counts one stretch of the task twice and its legend adds up to
 * the lane. Input sorted by start, as `bandsOf` returns it.
 */
function onOneLine(bands: ReadonlyArray<AssembledBand>): AssembledBand[] {
  const line: AssembledBand[] = [];
  let reachedMs = Number.NEGATIVE_INFINITY;
  for (const band of bands) {
    const startMs = Math.max(band.startMs, reachedMs);
    if (band.endMs <= startMs) continue;
    line.push({ ...band, startMs });
    reachedMs = band.endMs;
  }
  return line;
}

/** Active and waiting time of the bands inside a window; approvals count as waiting. Bands sorted by start. */
function splitWithin(bands: ReadonlyArray<AssembledBand>, startMs: number, endMs: number): { activeMs: number; waitingMs: number } {
  let activeMs = 0;
  let waitingMs = 0;
  for (const band of bands) {
    if (band.startMs >= endMs) break;
    const overlapMs = Math.min(endMs, band.endMs) - Math.max(startMs, band.startMs);
    if (overlapMs <= 0) continue;
    if (band.kind === 'active') activeMs += overlapMs;
    else waitingMs += overlapMs;
  }
  return { activeMs, waitingMs };
}

/** The report's activity section, or null when no closed interval falls in the task's span. */
function activityOf(bands: ReadonlyArray<AssembledBand>): TaskReportActivity | null {
  if (bands.length === 0) return null;
  const activity: TaskReportActivity = { activeMs: 0, waitingMs: 0, approvalMs: 0, bands: [] };
  for (const band of bands) {
    const durationMs = band.endMs - band.startMs;
    if (band.kind === 'active') activity.activeMs += durationMs;
    else activity.waitingMs += durationMs;
    if (band.kind === 'approval') activity.approvalMs += durationMs;
    activity.bands.push({ startedAt: new Date(band.startMs).toISOString(), durationMs, kind: band.kind, swimlaneId: band.swimlaneId });
  }
  return activity;
}

/** A visit's or column's split: null when the task has no activity, else its measured share. */
function splitOf(bands: ReadonlyArray<AssembledBand> | null, startMs: number, endMs: number): TaskReportActivitySplit {
  if (bands === null) return { activeMs: null, waitingMs: null };
  return splitWithin(bands, startMs, endMs);
}

/**
 * The task's route: each working column it visited, in board order, with its
 * visits. With bands, each visit and column carries its active and waiting
 * time; with none, those are null.
 */
function routeOf(intervals: ReadonlyArray<Interval>, swimlanes: ReadonlyArray<Swimlane>, bands: ReadonlyArray<AssembledBand> | null): TaskReportRouteColumn[] {
  const byColumn = new Map<string, TaskReportRouteColumn>();
  for (const interval of intervals) {
    if (!isWorkingColumn(interval.column)) continue;
    const entry = byColumn.get(interval.column.swimlaneId)
      ?? { ...interval.column, totalMs: 0, visits: [], activeMs: bands === null ? null : 0, waitingMs: bands === null ? null : 0 };
    const durationMs = interval.endMs - interval.startMs;
    const split = splitOf(bands, interval.startMs, interval.endMs);
    entry.totalMs += durationMs;
    entry.visits.push({ startedAt: new Date(interval.startMs).toISOString(), durationMs, ...split });
    if (split.activeMs !== null) entry.activeMs = (entry.activeMs ?? 0) + split.activeMs;
    if (split.waitingMs !== null) entry.waitingMs = (entry.waitingMs ?? 0) + split.waitingMs;
    byColumn.set(interval.column.swimlaneId, entry);
  }
  // The order the columns come in, which is board by board. `position` restarts on each board.
  const positionOf = new Map(swimlanes.map((swimlane, index) => [swimlane.id, index]));
  return [...byColumn.values()].sort((first, second) => (positionOf.get(first.swimlaneId) ?? 0) - (positionOf.get(second.swimlaneId) ?? 0));
}

/** What a route is built from, and nothing the report's other sections read. */
export type TaskRouteInput = Pick<TaskReportInput, 'swimlanes' | 'moves' | 'nowMs'>;

/**
 * The task's route on its own (`sessions.getTaskRoute`), which the conversation
 * window reads for its column tabs without paying for the whole report. The
 * report's Route card is built by the same `routeOf` over the same stays, so
 * the card's pills and the window's tabs can never disagree. This one carries
 * no activity split: the window's tabs never show it.
 */
export function assembleTaskRoute(input: TaskRouteInput): TaskReportRouteColumn[] {
  const columnsById = new Map(input.swimlanes.map((swimlane) => [swimlane.id, toColumn(swimlane)]));
  return routeOf(stays(input.moves, columnsById, input.nowMs), input.swimlanes, null);
}

/** The base model's label for a session row, or null when it reported none. */
function modelLabelOf(record: TaskReportSessionRecord): string | null {
  if (!record.model_id && !record.model_display_name) return null;
  return baseModelLabel(record.model_display_name, parseModelId(record.model_id ?? '').baseId);
}

/**
 * How long a run must overlap a stay to have worked in that column. A move
 * suspends the run it ends a moment AFTER the move is logged (into an isolated
 * column, the main session stops once the move lands), so a bare overlap names
 * the next column too: on one dogfooding task, "Planning > Executing > Code
 * Review" for a run that ended as the task entered Code Review.
 */
const RUN_COLUMN_MIN_OVERLAP_MS = 10_000;

/**
 * The route columns a run worked in, in the order it reached them: each stay
 * it overlapped for `RUN_COLUMN_MIN_OVERLAP_MS` or more. A run shorter than
 * that is named for the stay it overlapped most.
 */
function columnsOfRun(record: TaskReportSessionRecord, intervals: ReadonlyArray<Interval>, columnsById: ReadonlyMap<string, TaskReportColumn>, nowMs: number): TaskReportColumn[] {
  if (record.isolated_swimlane_id) {
    const isolated = columnsById.get(record.isolated_swimlane_id);
    return isolated ? [isolated] : [];
  }
  const startMs = Date.parse(record.started_at);
  const end = endOf(record);
  const endMs = end ? Date.parse(end) : nowMs;
  const overlaps = intervals
    .filter((interval) => isWorkingColumn(interval.column))
    .map((interval) => ({ column: interval.column, overlapMs: Math.min(endMs, interval.endMs) - Math.max(startMs, interval.startMs) }))
    .filter((entry) => entry.overlapMs > 0);
  let worked = overlaps.filter((entry) => entry.overlapMs >= RUN_COLUMN_MIN_OVERLAP_MS);
  if (worked.length === 0 && overlaps.length > 0) {
    worked = [overlaps.reduce((longest, entry) => (entry.overlapMs > longest.overlapMs ? entry : longest))];
  }
  const columns: TaskReportColumn[] = [];
  for (const entry of worked) {
    if (columns[columns.length - 1]?.swimlaneId === entry.column.swimlaneId) continue;
    columns.push(entry.column);
  }
  return columns;
}

/**
 * Each run's split, by session record id: its own session's bands, whole,
 * since a run's own time is not shared with another session's.
 */
function runSplitsOf(bands: ReadonlyArray<AssembledBand>): Map<string, TaskReportActivitySplit> {
  const splits = new Map<string, { activeMs: number; waitingMs: number }>();
  for (const band of bands) {
    const split = splits.get(band.sessionId) ?? { activeMs: 0, waitingMs: 0 };
    if (band.kind === 'active') split.activeMs += band.endMs - band.startMs;
    else split.waitingMs += band.endMs - band.startMs;
    splits.set(band.sessionId, split);
  }
  return splits;
}

function conversationsOf(
  input: TaskReportInput,
  intervals: ReadonlyArray<Interval>,
  columnsById: ReadonlyMap<string, TaskReportColumn>,
  bands: ReadonlyArray<AssembledBand>,
): TaskReportConversation[] {
  const runSplits = runSplitsOf(bands);
  const shares = legDeltas(input.sessions.map((record) => ({
    recordId: record.id,
    lineageId: record.agent_session_id,
    startedAt: record.started_at,
    cumulativeCostUsd: record.total_cost_usd,
    cumulativeDurationMs: record.total_duration_ms,
  })));
  // A run that never reported usage (a spawn that failed, a session with no
  // agent behind it) has nothing to show.
  const runs = input.sessions
    .filter((record) => record.total_cost_usd !== null)
    .sort((first, second) => first.started_at.localeCompare(second.started_at));
  const byConversation = new Map<string, TaskReportConversation>();
  for (const record of runs) {
    const conversationId = record.agent_session_id ?? record.id;
    const conversation = byConversation.get(conversationId) ?? {
      conversationId,
      isolatedColumn: record.isolated_swimlane_id ? columnsById.get(record.isolated_swimlane_id) ?? null : null,
      runs: [],
    };
    const share = shares.get(record.id);
    const run: TaskReportRun = {
      recordId: record.id,
      agent: record.session_type,
      startedAt: record.started_at,
      exitCode: record.exit_code,
      model: modelLabelOf(record),
      effort: record.applied_effort,
      permissionMode: record.permission_mode,
      costUsd: share?.costUsd ?? null,
      runtimeMs: share?.durationMs ?? null,
      ...(runSplits.get(record.id) ?? { activeMs: null, waitingMs: null }),
      toolCallCount: record.tool_call_count ?? 0,
      compactionCount: record.compaction_count ?? 0,
      toolBreakdown: parseToolBreakdown(record.tool_breakdown),
      columns: columnsOfRun(record, intervals, columnsById, input.nowMs),
    };
    conversation.runs.push(run);
    byConversation.set(conversationId, conversation);
  }
  return [...byConversation.values()];
}

/**
 * What happened to an automation a Condition check was asked about, or null
 * for a run no check was asked about (no Condition, a spent Frequency, a column
 * that cannot run it): it is not a check at all.
 *
 * A run with no answer but a check on record is a check that failed (the
 * runner keeps the call and records the row as skipped), so it reads as an
 * error, not a skip. Otherwise the run's own status decides: it succeeded, it
 * was skipped (the Condition was not met, or a later gate stopped it), or it
 * failed. An interrupted run did not complete, and a run still running has
 * started, so each reads as the nearer of error and ran.
 */
function outcomeOf(run: AutomationRun): TaskReportCallOutcome | null {
  if (run.condition_met === null && !run.check) return null;
  if (run.condition_met === null) return 'error';
  switch (run.status) {
    case 'succeeded':
    case 'running':
      return 'ran';
    case 'skipped':
      return 'skipped';
    case 'failed':
    case 'interrupted':
      return 'error';
  }
}

/**
 * Why the automation ended as it did. A met or not-met answer carries the
 * agent's reason. A run that did not follow its answer (a later gate skipped
 * it, or it failed) carries the recorded detail, and an error always does: a
 * met answer's reason would say why it should have run, not why it did not.
 */
function reasonOf(run: AutomationRun, outcome: TaskReportCallOutcome): string | null {
  const answeredReason = run.condition_reason ?? null;
  const detail = run.detail ?? null;
  if (outcome === 'error') return detail ?? answeredReason;
  if (outcome === 'skipped' && run.condition_met === true) return detail ?? answeredReason;
  return answeredReason ?? detail;
}

/**
 * The task's background calls, oldest first: one row per automation a
 * Condition check was asked about, whatever became of it (it ran, was skipped,
 * or ended in error), and each call of another job made for the task (a
 * title). One check answers every automation of its group, so rows can share a
 * call; `backgroundCallsTotalOf` counts each call once. A check no run names (a
 * failed check repeated in the same visit records no run) has no row. The job
 * comes from the call's own record, never from the automation's type.
 */
function backgroundCallsOf(input: TaskReportInput, columnsById: ReadonlyMap<string, TaskReportColumn>): TaskReportBackgroundCall[] {
  const callsById = new Map(input.backgroundCalls.map((call) => [call.id, call]));
  const automationCallIds = new Set<string>();
  for (const run of input.automationRuns) {
    if (run.check?.callId) automationCallIds.add(run.check.callId);
  }

  const rows: TaskReportBackgroundCall[] = [];
  for (const run of input.automationRuns) {
    const outcome = outcomeOf(run);
    if (outcome === null) continue;
    const check = run.check ?? null;
    const call = check ? callsById.get(check.callId) : undefined;
    const job: BackgroundCallJob = call && isBackgroundCallJob(call.job) ? call.job : 'condition_check';
    const tokenParts = check ? [check.inputTokens, check.outputTokens, check.cacheCreationInputTokens, check.cacheReadInputTokens] : [];
    const tokens = tokenParts.every((part) => part === null) ? null : tokenParts.reduce<number>((sum, part) => sum + (part ?? 0), 0);
    rows.push({
      callId: check?.callId ?? null,
      job,
      column: columnsById.get(run.swimlane_id) ?? null,
      automationName: run.automation_name,
      automationType: run.type,
      condition: input.conditionsByAutomationId.get(run.automation_id) ?? null,
      outcome,
      reason: reasonOf(run, outcome),
      startedAt: run.started_at,
      model: check?.model ? baseModelLabel(null, parseModelId(check.model).baseId) : null,
      effort: check?.effort ?? null,
      durationMs: check?.durationMs ?? null,
      costUsd: check?.costUsd ?? null,
      tokens,
    });
  }

  for (const call of input.backgroundCalls) {
    // A call an automation run names is shown through that run, or not at all.
    if (automationCallIds.has(call.id) || !isBackgroundCallJob(call.job)) continue;
    if (call.job === 'condition_check' || call.job === 'workflow_step') continue;
    rows.push({
      callId: call.id,
      job: call.job,
      column: call.swimlaneId ? columnsById.get(call.swimlaneId) ?? null : null,
      automationName: null,
      automationType: null,
      condition: null,
      outcome: null,
      reason: null,
      startedAt: call.startedAt,
      model: call.modelId ? baseModelLabel(null, parseModelId(call.modelId).baseId) : null,
      effort: call.effort,
      durationMs: call.durationMs,
      costUsd: call.costUsd,
      tokens: call.tokens,
    });
  }

  return rows.sort((first, second) => first.startedAt.localeCompare(second.startedAt));
}

/** Adds a reported value to a total that stays null until some value is reported. */
function addReported(total: number | null, value: number | null): number | null {
  return value === null ? total : (total ?? 0) + value;
}

/**
 * The Runs table's Total, over every run of every conversation. A figure no
 * run reported totals to null, never a measured zero, and a run that did not
 * report one leaves the others' sum as it is. Active and Waiting are the
 * task's whole split instead, so the Total reads what the header strip reads.
 */
function runsTotalOf(conversations: ReadonlyArray<TaskReportConversation>, activity: TaskReportActivity | null): TaskReportRunsTotal {
  const total: TaskReportRunsTotal = {
    runCount: 0,
    runtimeMs: null,
    activeMs: activity?.activeMs ?? null,
    waitingMs: activity?.waitingMs ?? null,
    costUsd: null,
    toolCallCount: 0,
    compactionCount: 0,
  };
  for (const run of conversations.flatMap((conversation) => conversation.runs)) {
    total.runCount += 1;
    total.runtimeMs = addReported(total.runtimeMs, run.runtimeMs);
    total.costUsd = addReported(total.costUsd, run.costUsd);
    total.toolCallCount += run.toolCallCount;
    total.compactionCount += run.compactionCount;
  }
  return total;
}

/** Distinct values in first-seen order, joined with ", "; null when there is none. */
function joinDistinct(values: ReadonlyArray<string | null>): string | null {
  const distinct = [...new Set(values.filter((value): value is string => value !== null && value !== ''))];
  return distinct.length > 0 ? distinct.join(', ') : null;
}

interface AgentTokens {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number | null;
}

function addTokens(tokensByKind: Map<TaskReportAgentKind, AgentTokens>, kind: TaskReportAgentKind, tokens: AgentTokens): void {
  const entry = tokensByKind.get(kind);
  if (!entry) {
    tokensByKind.set(kind, { ...tokens });
    return;
  }
  entry.inputTokens += tokens.inputTokens;
  entry.outputTokens += tokens.outputTokens;
  entry.cacheReadTokens = tokens.cacheReadTokens === null ? entry.cacheReadTokens : (entry.cacheReadTokens ?? 0) + tokens.cacheReadTokens;
}

/**
 * Main's and Isolated's tokens from the turn ledger. A ledger row is keyed by
 * the agent's conversation id, which a session record carries as
 * `agent_session_id`. A subagent's turns sit under the conversation that
 * spawned it, so they count there. A row no isolated record claims counts as
 * Main's, so the card never drops a turn the ledger holds.
 */
function ledgerTokensByKind(ledger: ReadonlyArray<TaskConversationUsageRow>, isolatedConversations: ReadonlySet<string>): Map<TaskReportAgentKind, AgentTokens> {
  const tokensByKind = new Map<TaskReportAgentKind, AgentTokens>();
  for (const row of ledger) {
    const kind: TaskReportAgentKind = row.agentSessionId !== null && isolatedConversations.has(row.agentSessionId) ? 'isolated' : 'main';
    // Input is fresh input and cache writes, so Input and Cache read add up to all of it.
    addTokens(tokensByKind, kind, { inputTokens: row.freshInputTokens + row.cacheWriteTokens, outputTokens: row.outputTokens, cacheReadTokens: row.cacheReadTokens });
  }
  return tokensByKind;
}

/**
 * Main's and Isolated's tokens from the session rows, when the ledger cannot
 * be read or holds nothing for the task: each conversation's latest reading, as
 * the summary takes it, over the records that reported usage (a cost) only.
 * Input includes cache, and there is no cache read figure. A conversation is
 * Isolated by the same set the conversation split uses, so its tokens and its
 * cost land on one row.
 */
function sessionTokensByKind(sessions: ReadonlyArray<TaskReportSessionRecord>, isolatedConversations: ReadonlySet<string>): Map<TaskReportAgentKind, AgentTokens> {
  const latestByConversation = new Map<string, TaskReportSessionRecord>();
  for (const record of sessions) {
    if (record.total_cost_usd === null) continue;
    if (record.total_input_tokens === null && record.total_output_tokens === null) continue;
    const conversationId = record.agent_session_id ?? record.id;
    const latest = latestByConversation.get(conversationId);
    // Equal start times break on the id, as the summary's `ORDER BY started_at DESC, id DESC` does.
    const isNewer = !latest || record.started_at > latest.started_at
      || (record.started_at === latest.started_at && record.id > latest.id);
    if (isNewer) latestByConversation.set(conversationId, record);
  }
  const tokensByKind = new Map<TaskReportAgentKind, AgentTokens>();
  for (const [conversationId, record] of latestByConversation) {
    addTokens(tokensByKind, isolatedConversations.has(conversationId) ? 'isolated' : 'main', {
      inputTokens: record.total_input_tokens ?? 0,
      outputTokens: record.total_output_tokens ?? 0,
      cacheReadTokens: null,
    });
  }
  return tokensByKind;
}

/** The Main or Isolated row: its conversations' runs, and the tokens read for its kind. */
function taskAgentRow(kind: TaskReportAgentKind, conversations: ReadonlyArray<TaskReportConversation>, tokens: AgentTokens | undefined): TaskReportAgentUsage | null {
  if (conversations.length === 0 && !tokens) return null;
  const runs = conversations.flatMap((conversation) => conversation.runs);
  let costUsd: number | null = null;
  let toolCallCount = 0;
  for (const run of runs) {
    costUsd = addReported(costUsd, run.costUsd);
    toolCallCount += run.toolCallCount;
  }
  return {
    kind,
    model: joinDistinct(runs.map((run) => run.model)),
    effort: joinDistinct(runs.map((run) => run.effort)),
    conversationCount: conversations.length,
    inputTokens: tokens?.inputTokens ?? null,
    outputTokens: tokens?.outputTokens ?? null,
    cacheReadTokens: tokens?.cacheReadTokens ?? null,
    toolCallCount,
    costUsd,
  };
}

/**
 * The Design row (#1453). Its cost is each conversation's highest reading,
 * summed, by the rule the summary's SQL uses (`COALESCE(conversation_id,
 * session_id)`), so the card and the header strip add up. Tool calls are each
 * session's own count, summed. Its model and effort are the newest reading's.
 * Its turns are not the task's, so its tokens stay null.
 */
function designAgentRow(rows: ReadonlyArray<DesignAgentUsageRow>): TaskReportAgentUsage | null {
  if (rows.length === 0) return null;
  const highestByConversation = new Map<string, number>();
  let toolCallCount = 0;
  let newest = rows[0];
  for (const row of rows) {
    const conversationId = row.conversationId ?? row.sessionId;
    highestByConversation.set(conversationId, Math.max(highestByConversation.get(conversationId) ?? 0, row.cumulativeCostUsd));
    toolCallCount += row.toolCallCount;
    if (row.recordedAt > newest.recordedAt) newest = row;
  }
  let costUsd = 0;
  for (const highest of highestByConversation.values()) costUsd += highest;
  const model = (newest.modelId || newest.modelDisplayName)
    ? baseModelLabel(newest.modelDisplayName, parseModelId(newest.modelId ?? '').baseId)
    : null;
  return {
    kind: 'design',
    model,
    effort: newest.effort,
    conversationCount: highestByConversation.size,
    inputTokens: null,
    outputTokens: null,
    cacheReadTokens: null,
    toolCallCount,
    costUsd,
  };
}

/**
 * Where the Agents card's tokens come from: the ledger once it holds a turn of
 * the task, else the session rows. A ledger that reads but holds nothing yet
 * (the index has not caught up) falls back as an unreadable one does, so the
 * card never shows dashes over tokens the session rows hold.
 */
function agentTokenSourceOf(ledger: TaskReportInput['ledger']): TaskReportAgentTokenSource {
  return ledger !== null && ledger.length > 0 ? 'ledger' : 'sessions';
}

/**
 * The Agents card: Main, Isolated and Design, each only when it ran. A
 * conversation is Isolated by its records' own flag, never by its column,
 * which can since have been deleted: cost and tokens then still land on one row.
 */
function agentsOf(input: TaskReportInput, conversations: ReadonlyArray<TaskReportConversation>): TaskReportAgentUsage[] {
  const isolatedConversations = new Set<string>();
  for (const record of input.sessions) {
    if (record.isolated_swimlane_id) isolatedConversations.add(record.agent_session_id ?? record.id);
  }
  const tokensByKind = input.ledger !== null && agentTokenSourceOf(input.ledger) === 'ledger'
    ? ledgerTokensByKind(input.ledger, isolatedConversations)
    : sessionTokensByKind(input.sessions, isolatedConversations);
  const isIsolated = (conversation: TaskReportConversation) => isolatedConversations.has(conversation.conversationId);
  const rows = [
    taskAgentRow('main', conversations.filter((conversation) => !isIsolated(conversation)), tokensByKind.get('main')),
    taskAgentRow('isolated', conversations.filter(isIsolated), tokensByKind.get('isolated')),
    designAgentRow(input.designAgentUsage ?? []),
  ];
  return rows.filter((row): row is TaskReportAgentUsage => row !== null);
}

/** The Agents card's Total. A figure no row read totals to null. */
function agentsTotalOf(agents: ReadonlyArray<TaskReportAgentUsage>): TaskReportAgentsTotal {
  const total: TaskReportAgentsTotal = { inputTokens: null, outputTokens: null, cacheReadTokens: null, toolCallCount: 0, costUsd: null };
  for (const row of agents) {
    total.inputTokens = addReported(total.inputTokens, row.inputTokens);
    total.outputTokens = addReported(total.outputTokens, row.outputTokens);
    total.cacheReadTokens = addReported(total.cacheReadTokens, row.cacheReadTokens);
    total.toolCallCount += row.toolCallCount;
    total.costUsd = addReported(total.costUsd, row.costUsd);
  }
  return total;
}

/**
 * The Background calls card's Total. One check answers every automation of
 * its group, so a call counts once, however many rows it answered. A row whose
 * call is not on record (from before the call ledger) counts on its own and
 * carries no figures, so a field no row reported totals to null.
 */
function backgroundCallsTotalOf(calls: ReadonlyArray<TaskReportBackgroundCall>): TaskReportBackgroundCallsTotal {
  const total: TaskReportBackgroundCallsTotal = { durationMs: null, costUsd: null, tokens: null };
  const counted = new Set<string>();
  for (const call of calls) {
    if (call.callId !== null) {
      if (counted.has(call.callId)) continue;
      counted.add(call.callId);
    }
    total.durationMs = addReported(total.durationMs, call.durationMs);
    total.costUsd = addReported(total.costUsd, call.costUsd);
    total.tokens = addReported(total.tokens, call.tokens);
  }
  return total;
}

function knowledgeOf(knowledge: TaskKnowledge | null): TaskReportKnowledge | null {
  if (!knowledge) return null;
  return {
    commits: knowledge.commits,
    commitCount: knowledge.commitCount,
    changedFiles: knowledge.changedFiles,
    changedFileCount: knowledge.changedFileCount,
  };
}

/**
 * The task's span: the first move into a working column to the last move into
 * Done, else its sessions'. The start is the earlier of the first such move and
 * the first session, since the move log began after many tasks had already run
 * (on one dogfooding task the first logged move came 16 days after its first
 * session), and no session starts before the task left To Do.
 */
function spanOf(input: TaskReportInput, columnsById: ReadonlyMap<string, TaskReportColumn>): { startedAt: string | null; endedAt: string | null } {
  const columnOf = (move: TaskMoveRecord) => columnsById.get(move.to_swimlane_id);
  const firstWorking = input.moves.find((move) => {
    const column = columnOf(move);
    return column !== undefined && isWorkingColumn(column);
  });
  const lastDone = [...input.moves].reverse().find((move) => columnOf(move)?.role === 'done');

  const starts = input.sessions.map((record) => record.started_at).sort();
  const ends = input.sessions.map(endOf).filter((value): value is string => value !== null).sort();
  const candidates = [firstWorking?.at, starts[0]].filter((value): value is string => value !== undefined);
  const startedAt = candidates.length > 0 ? candidates.reduce((earliest, value) => (Date.parse(value) < Date.parse(earliest) ? value : earliest)) : null;
  return {
    startedAt,
    endedAt: lastDone?.at ?? ends[ends.length - 1] ?? null,
  };
}

export function assembleTaskReport(input: TaskReportInput): TaskReport {
  const columnsById = new Map(input.swimlanes.map((swimlane) => [swimlane.id, toColumn(swimlane)]));
  const intervals = stays(input.moves, columnsById, input.nowMs);
  const span = spanOf(input, columnsById);
  const spanStartMs = span.startedAt === null ? null : Date.parse(span.startedAt);
  const spanEndMs = span.endedAt === null ? null : Date.parse(span.endedAt);
  const bands = bandsOf(input.intervals ?? [], intervals, spanStartMs, spanEndMs);
  // The task's split and its route's are on its own clock, so overlap counts
  // once; each run keeps all of its own session's time.
  const laneBands = onOneLine(bands);
  const activity = activityOf(laneBands);
  const conversations = conversationsOf(input, intervals, columnsById, bands);
  const agents = agentsOf(input, conversations);
  const backgroundCalls = backgroundCallsOf(input, columnsById);
  const totals: TaskReportTotals = {
    runs: runsTotalOf(conversations, activity),
    agents: agentsTotalOf(agents),
    backgroundCalls: backgroundCallsTotalOf(backgroundCalls),
  };
  return {
    summary: input.summary,
    startedAt: span.startedAt,
    endedAt: span.endedAt,
    route: routeOf(intervals, input.swimlanes, activity === null ? null : laneBands),
    activity,
    conversations,
    agents,
    agentTokenSource: agentTokenSourceOf(input.ledger),
    backgroundCalls,
    totals,
    knowledge: knowledgeOf(input.knowledge),
    summaryState: input.summaryState,
  };
}
