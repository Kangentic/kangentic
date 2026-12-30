import path from 'node:path';
import type Database from 'better-sqlite3';
import { TaskRepository } from '../../db/repositories/task-repository';
import { sessionOutputPaths } from '../../transition-engine/session-paths';
import { SessionRepository } from '../../db/repositories/session-repository';
import { SwimlaneRepository } from '../../db/repositories/swimlane-repository';
import { BacklogRepository } from '../../db/repositories/backlog-repository';
import { AutomationRepository } from '../../db/repositories/automation-repository';
import { AUTOMATION_TRIGGER_LABELS, AUTOMATION_TRIGGERS } from '../../../shared/automations/automation-manifest';
import { DEFAULT_FIRST_MESSAGE } from '../../../shared/automations/first-message';
import { englishI18n, englishText } from '../../../shared/i18n/english';
import { describeFirstMessageConditionMark, textMatchRule } from '../../../shared/automations/automation-describe';
import { taskFilterToBoard } from '../../../shared/automations/automation-filter';
import { boardPriorityLevels } from '../../config/board-config/priority-levels';
import { resolveColumnMessage } from '../../transition-engine/column-strategy';
import { agentRegistry } from '../../agent/agent-registry';
import { placeOfRecord } from '../shared/cli-target';
import { agentPathsOf } from '../../remote/host-paths';
import { retrievalClient } from '../../retrieval/retrieval-client';
import { boardsToRead, columnsByBoard } from './board-resolver';
import { listActiveSwimlanes, listBoardColumns, isBoardColumn } from './column-resolver';
import { columnTasksInOrder } from './column-task-order';
import { readBoundedTail } from './bounded-tail-read';
import { resolveTask } from './task-resolver';
import { legDeltas } from '../../usage-stats/leg-deltas';
import { DEFAULT_CONFIG } from '../../../shared/types';
import type { SessionSummary, SubagentUsageTotals, Swimlane, Task, TaskFanOut, TaskReportAgentKind, TaskReportAgentUsage } from '../../../shared/types';
import { mcpCommandReporter } from '../mcp-http/tool-reporting';
import type { AgentSlotsReading, CommandContext, CommandHandler, CommandResponse } from './types';
import { describePriorityScale, labelColorsOf, priorityScaleOf } from './label-and-priority';
import { describeLabelPalette } from '../../../shared/board/label-palette';
import { tallyLabelUsage } from '../../../shared/board/label-usage';

/** Fan-out rows printed before collapsing the tail into a "+N more" line. The
 *  rows are heaviest-first, so the cap keeps the expensive ones. */
const MAX_FAN_OUT_LINES = 5;

/** Each agent's name in the cost split. Agent text stays English. */
const AGENT_KIND_NAMES: Record<TaskReportAgentKind, string> = { main: 'Main', isolated: 'Isolated', design: 'Design' };

/**
 * The task's per-agent rows (#1453), from the database alone: the split needs
 * no index, so the read never waits on the worker. Empty where the context
 * cannot read the report (a test context) or the read fails.
 */
async function taskAgentsFor(context: CommandContext, taskId: string): Promise<TaskReportAgentUsage[]> {
  if (!context.readTaskReport) return [];
  try {
    const report = await context.readTaskReport(taskId, { includeLedger: false, includeIndex: false });
    return report.agents;
  } catch (error) {
    // The stats print without the split, as they did before it.
    mcpCommandReporter.report(error, { tags: { command: 'get_task_stats', stage: 'agents' } });
    return [];
  }
}

/**
 * "Main $1.0200, Isolated $0.0800, Design $10.0400": the agents that spent,
 * once two or more did. Null otherwise, since one agent's share is the total.
 */
export function formatCostSplit(agents: ReadonlyArray<TaskReportAgentUsage>): string | null {
  const spent = agents.filter((agent) => agent.costUsd !== null && agent.costUsd > 0);
  if (spent.length < 2) return null;
  return spent.map((agent) => `${AGENT_KIND_NAMES[agent.kind]} $${(agent.costUsd ?? 0).toFixed(4)}`).join(', ');
}

/** Every task's session summary: from the retrieval worker where the context
 *  offers it (it aggregates every session row), read here in a test context. */
function sessionSummariesFor(context: CommandContext, sessionRepo: SessionRepository): Promise<Record<string, SessionSummary>> {
  return context.listSessionSummaries ? context.listSessionSummaries() : Promise.resolve(sessionRepo.listAllSummaries());
}

export const handleGetTaskStats: CommandHandler = async (
  params: Record<string, unknown>,
  context: CommandContext,
): Promise<CommandResponse> => {
  const taskId = params.taskId as string | null;
  const query = (params.query as string | null)?.toLowerCase() ?? null;
  const sortBy = (params.sortBy as string) || 'tokens';

  const db = context.getProjectDb();
  const taskRepo = new TaskRepository(db);
  const sessionRepo = new SessionRepository(db);

  // Single task stats
  if (taskId) {
    const task = resolveTask(taskRepo, taskId);
    if (!task) {
      return { success: false, error: `Task "${taskId}" not found` };
    }

    const summary = sessionRepo.getSummaryForTask(task.id);
    if (!summary) {
      return {
        success: true,
        message: `No session metrics available for "${task.title}".`,
        data: null,
      };
    }

    // Subagent fan-out for this task, from the durable turn-usage ledger. It is
    // a different measurement from `summary` above (which reads the sessions
    // rollup's context-window snapshots) and reports NO cost: the session's
    // total_cost_usd already covers the whole session tree, so pricing these
    // tokens again would double count. On a /code-review or /test task this is
    // most of the traffic, and it is the only place the board can answer which
    // subagent was expensive.
    //
    // The fan-outs are grouped by the driver turn that STARTED each one, which
    // the per-type rollup cannot express: a /code-review task spawns the same
    // `review-finder` type from several different turns, and "what did this one
    // fan-out cost" is the question that distinguishes them. Both are read in
    // the retrieval worker, which owns the ledger.
    let bySubagentType: SubagentUsageTotals[] = [];
    let fanOuts: TaskFanOut[] = [];
    try {
      ({ bySubagentType, fanOuts } = await retrievalClient.call('usage.taskSubagents', { projectId: context.projectId, taskId: task.id }));
    } catch {
      // The index is restarting: the stats print without the subagent lines.
    }
    const subagentTurns = bySubagentType.reduce((total, row) => total + row.turnCount, 0);
    const agents = await taskAgentsFor(context, task.id);
    const costSplit = formatCostSplit(agents);

    const lines = [
      `Stats for "${task.title}":`,
      `  Tokens: ${summary.totalInputTokens.toLocaleString()} input + ${summary.totalOutputTokens.toLocaleString()} output = ${(summary.totalInputTokens + summary.totalOutputTokens).toLocaleString()} total`,
      `  Cost: $${summary.totalCostUsd.toFixed(4)}${costSplit === null ? '' : ` (${costSplit})`}`,
      `  Agent runtime: ${Math.round(summary.durationMs / 1000)}s`,
      `  Tool calls: ${summary.toolCallCount}`,
      `  Sessions compacted: ${summary.compactionCount}`,
      `  Lines: +${summary.linesAdded} / -${summary.linesRemoved} across ${summary.filesChanged} file(s)`,
      `  Model: ${summary.modelDisplayName}`,
    ];
    if (subagentTurns > 0) {
      const subagentCount = bySubagentType.reduce((total, row) => total + row.subagentCount, 0);
      const nestedCount = bySubagentType.reduce((total, row) => total + row.nestedSubagentCount, 0);
      const nestedNote = nestedCount > 0 ? `, ${nestedCount} nested` : '';
      lines.push(`  Subagents: ${subagentCount} across ${subagentTurns.toLocaleString()} turn(s)${nestedNote} (cost already included above)`);
      for (const row of bySubagentType) {
        const rowNested = row.nestedSubagentCount > 0 ? ` (${row.nestedSubagentCount} nested)` : '';
        lines.push(
          `    ${row.agentType ?? '(unknown)'}: ${row.subagentCount} x ${row.turnCount} turn(s)${rowNested}, ${(row.inputTokens + row.outputTokens).toLocaleString()} fresh tokens, ${row.cacheReadTokens.toLocaleString()} cache read`,
        );
      }
      // Capped: a long review fans out many times and the caller wants the
      // expensive ones, not a transcript. The rows are already heaviest-first.
      if (fanOuts.length > 0) {
        lines.push(`  Fan-outs: ${fanOuts.length}`);
        for (const fanOut of fanOuts.slice(0, MAX_FAN_OUT_LINES)) {
          const when = fanOut.driverTurnUuid === null
            ? '(unlinked)'
            : fanOut.driverTs === null
              ? '(no timestamp)'
              : new Date(fanOut.driverTs).toISOString().slice(11, 16);
          const types = fanOut.agentTypes.length > 0 ? fanOut.agentTypes.join(', ') : '(unknown)';
          lines.push(
            `    ${when} - ${types} x${fanOut.subagentCount}, ${(fanOut.inputTokens + fanOut.outputTokens).toLocaleString()} fresh tokens, ${fanOut.cacheReadTokens.toLocaleString()} cache read`,
          );
        }
        if (fanOuts.length > MAX_FAN_OUT_LINES) {
          lines.push(`    +${fanOuts.length - MAX_FAN_OUT_LINES} more`);
        }
      }
    }

    return {
      success: true,
      message: lines.join('\n'),
      data: { ...summary, bySubagentType, fanOuts, agents },
    };
  }

  // Aggregate stats across completed tasks (optionally filtered by query)
  const archivedTasks = taskRepo.listArchived();
  const allSummaries = await sessionSummariesFor(context, sessionRepo);

  const allSwimlanes = listActiveSwimlanes(db);
  const activeTasks: Task[] = [];
  for (const swimlane of allSwimlanes) {
    activeTasks.push(...taskRepo.list(swimlane.id));
  }

  const allTasks = [...archivedTasks, ...activeTasks];
  const matchesQuery = (task: Task) =>
    !query ||
    task.title.toLowerCase().includes(query) ||
    task.description.toLowerCase().includes(query);

  const taskStats: Array<{
    displayId: number;
    title: string;
    status: string;
    totalTokens: number;
    cost: number;
    duration: number;
    toolCalls: number;
    linesChanged: number;
  }> = [];

  let totalTokens = 0;
  let totalCost = 0;
  let totalDuration = 0;
  let totalToolCalls = 0;

  for (const task of allTasks) {
    if (!matchesQuery(task)) continue;
    const summary = allSummaries[task.id];
    if (!summary) continue;

    const tokens = summary.totalInputTokens + summary.totalOutputTokens;
    const isCompleted = task.archived_at !== null;

    taskStats.push({
      displayId: task.display_id,
      title: task.title,
      status: isCompleted ? 'completed' : 'active',
      totalTokens: tokens,
      cost: summary.totalCostUsd,
      duration: summary.durationMs,
      toolCalls: summary.toolCallCount,
      linesChanged: summary.linesAdded + summary.linesRemoved,
    });

    totalTokens += tokens;
    totalCost += summary.totalCostUsd;
    totalDuration += summary.durationMs;
    totalToolCalls += summary.toolCallCount;
  }

  // Sort by requested metric (descending)
  const sortKeys: Record<string, (item: (typeof taskStats)[0]) => number> = {
    tokens: (item) => item.totalTokens,
    cost: (item) => item.cost,
    duration: (item) => item.duration,
    toolCalls: (item) => item.toolCalls,
    linesChanged: (item) => item.linesChanged,
  };
  const sortFunction = sortKeys[sortBy] ?? sortKeys.tokens;
  taskStats.sort((a, b) => sortFunction(b) - sortFunction(a));

  if (taskStats.length === 0) {
    const filterNote = query ? ` matching "${query}"` : '';
    return {
      success: true,
      message: `No tasks with session metrics found${filterNote}.`,
      data: { tasks: [], totals: null },
    };
  }

  const filterNote = query ? ` matching "${query}"` : '';
  const lines = [
    `${taskStats.length} task(s)${filterNote} with metrics (sorted by ${sortBy}):`,
    '',
  ];
  for (const stat of taskStats.slice(0, 20)) {
    const statusTag = stat.status === 'completed' ? '[done]' : '[active]';
    lines.push(
      `- #${stat.displayId} ${stat.title} ${statusTag}: ${stat.totalTokens.toLocaleString()} tokens, $${stat.cost.toFixed(4)}, ${Math.round(stat.duration / 1000)}s, ${stat.toolCalls} tool calls, ${stat.linesChanged} lines changed`,
    );
  }
  if (taskStats.length > 20) {
    lines.push(`  ... and ${taskStats.length - 20} more`);
  }
  lines.push('');
  lines.push(`Totals: ${totalTokens.toLocaleString()} tokens, $${totalCost.toFixed(4)}, ${Math.round(totalDuration / 1000)}s, ${totalToolCalls} tool calls`);

  return {
    success: true,
    message: lines.join('\n'),
    data: { tasks: taskStats, totals: { totalTokens, totalCost, totalDuration, totalToolCalls } },
  };
};

/**
 * How many labels the board summary spells out before collapsing the tail
 * into a "... and N more" line. A mature board accumulates a long tail of
 * one-off labels; the head is what a caller needs to stay consistent with the
 * vocabulary, and printing all of it would swamp the rest of the summary.
 */
const BOARD_SUMMARY_LABEL_LIMIT = 30;

/** Soft wrap width for the label list, so a wide vocabulary stays readable. */
export const BOARD_SUMMARY_LABEL_WRAP_COLUMNS = 96;

/**
 * Order label entries most-used first, ties broken alphabetically. The tie
 * break compares codepoints rather than calling `localeCompare`: ICU collation
 * is not guaranteed identical between a developer's machine and CI, and this
 * is machine-facing MCP output whose order the tests pin, so a locale-
 * dependent comparator could sort two equally-used labels differently per
 * platform.
 *
 * Shared by the printed block and the structured `data.labels` array so the
 * two orderings cannot drift.
 */
function sortLabelEntries(counts: Map<string, number>): Array<[string, number]> {
  return [...counts.entries()].sort(
    (left, right) => right[1] - left[1] || (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0),
  );
}

/**
 * Render the label vocabulary block for the board summary: most-used first,
 * ties broken alphabetically so the output is stable across calls. A label with
 * a color prints it (`regression #f97316 (4)`), so an agent reusing a label can
 * see which ones are colored and which colors are taken.
 */
export function formatLabelVocabulary(
  counts: Map<string, number>,
  labelledItems: number,
  labelColors: Record<string, string> = {},
): string[] {
  if (counts.size === 0) {
    return ['Labels in use: none yet.'];
  }
  const ordered = sortLabelEntries(counts);
  const shown = ordered.slice(0, BOARD_SUMMARY_LABEL_LIMIT);
  const lines = [
    `Labels in use (${counts.size} distinct, ${labelledItems} labelled item${labelledItems === 1 ? '' : 's'}):`,
  ];
  let currentLine = '';
  for (let index = 0; index < shown.length; index++) {
    const [name, count] = shown[index];
    const color = labelColors[name];
    const entry = `${name}${color ? ` ${color}` : ''} (${count})${index < shown.length - 1 ? ',' : ''}`;
    if (currentLine && `${currentLine} ${entry}`.length > BOARD_SUMMARY_LABEL_WRAP_COLUMNS) {
      lines.push(`  ${currentLine}`);
      currentLine = entry;
    } else {
      currentLine = currentLine ? `${currentLine} ${entry}` : entry;
    }
  }
  if (currentLine) lines.push(`  ${currentLine}`);
  if (ordered.length > shown.length) {
    lines.push(`  ... and ${ordered.length - shown.length} more`);
  }
  return lines;
}

/**
 * The live agent cap, so an agent stops reporting the docs' default as the cap (#1409). The
 * slots are this computer's and shared by every project, which the line says, since an agent
 * reads a board summary as the project's own.
 */
export function describeAgentSlots(slots: AgentSlotsReading): string {
  const scope = 'Agent slots (this computer, all projects)';
  // With no cap an entry can still wait on its column's own limit, so the queued count stays.
  if (slots.cap === null) return `${scope}: ${slots.running} running, ${slots.queued} queued, no limit.`;
  return `${scope}: ${slots.running} of ${slots.cap} running, ${slots.queued} queued. `
    + `Set by Max concurrent sessions (default ${DEFAULT_CONFIG.agent.maxConcurrentSessions}).`;
}

export const handleBoardSummary: CommandHandler = async (
  params: Record<string, unknown>,
  context: CommandContext,
): Promise<CommandResponse> => {
  const db = context.getProjectDb();
  const taskRepo = new TaskRepository(db);
  const sessionRepo = new SessionRepository(db);
  const backlogRepo = new BacklogRepository(db);

  // listBoardColumns, not a local !is_archived filter: this is the other board
  // orientation tool, and hiding the done lane here has the same effect it had
  // on kangentic_list_columns - an agent reads the ladder and takes the last
  // column it can see as the finish line.
  const read = boardsToRead(db, context, params.board);
  if ('error' in read) return { success: false, error: read.error };
  const boards = columnsByBoard(read, listBoardColumns(db));
  const archivedTasks = taskRepo.listArchived().filter((task) => read.covers(task.swimlane_id));
  const allSummaries = await sessionSummariesFor(context, sessionRepo);
  const backlogTasks = backlogRepo.list();

  let totalActiveTasks = 0;
  let activeSessions = 0;
  let lastBoardId: string | null = null;
  const columnLines: string[] = [];
  const columnData: Array<{ name: string; board?: string; role: string | null; taskCount: number; completedCount?: number }> = [];
  // Every label-bearing item on the board, gathered as we already walk each
  // source for its counts. No extra query and no new repository method.
  const labelLists: Array<readonly string[] | null | undefined> = [
    ...archivedTasks.map((task) => task.labels),
    ...backlogTasks.map((item) => item.labels),
  ];

  const coveredTaskIds = new Set(archivedTasks.map((task) => task.id));

  for (const { board, swimlane } of boards.flatMap(({ board: ofBoard, columns }) => columns.map((column) => ({ board: ofBoard, swimlane: column })))) {
    // Several boards can each have a Review, so each board's columns go under its name.
    const boardName = read.boardName(swimlane.id);
    if (boardName !== undefined && board.id !== lastBoardId) columnLines.push(`  ${boardName}:`);
    lastBoardId = board.id;
    const indent = boardName === undefined ? '  ' : '    ';
    const tasks = taskRepo.list(swimlane.id);
    for (const task of tasks) {
      labelLists.push(task.labels);
      coveredTaskIds.add(task.id);
    }
    totalActiveTasks += tasks.length;
    const sessionsInColumn = tasks.filter((task) => task.session_id !== null).length;
    activeSessions += sessionsInColumn;
    const sessionNote = sessionsInColumn > 0 ? ` (${sessionsInColumn} active session${sessionsInColumn > 1 ? 's' : ''})` : '';
    // The done lane holds no live tasks by construction, so print the archive
    // count there instead of a `0 task(s)` that reads as an empty column. It is
    // the same number the `Completed tasks:` line below reports; see
    // `TaskRepository.countArchived()` for why that stands in for the lane's own.
    const isDoneLane = swimlane.role === 'done';
    const completed = read.several ? archivedTasks.filter((task) => task.swimlane_id === swimlane.id).length : archivedTasks.length;
    columnLines.push(isDoneLane
      ? `${indent}${swimlane.name}: ${completed} completed`
      : `${indent}${swimlane.name}: ${tasks.length} task(s)${sessionNote}`);
    columnData.push({
      name: swimlane.name,
      ...(boardName === undefined ? {} : { board: boardName }),
      role: swimlane.role,
      taskCount: tasks.length,
      ...(isDoneLane ? { completedCount: completed } : {}),
    });
  }

  let totalCost = 0;
  let totalTokens = 0;
  let totalDuration = 0;
  let tasksWithMetrics = 0;

  // One board's figures when the call named one, else the project's.
  const summaries = params.board && read.several
    ? Object.entries(allSummaries).filter(([taskId]) => coveredTaskIds.has(taskId)).map(([, summary]) => summary)
    : Object.values(allSummaries);
  for (const summary of summaries) {
    totalCost += summary.totalCostUsd;
    totalTokens += summary.totalInputTokens + summary.totalOutputTokens;
    totalDuration += summary.durationMs;
    tasksWithMetrics++;
  }

  const { counts: labelCounts, labelledItems } = tallyLabelUsage(labelLists);
  const labelColors = labelColorsOf(context);
  const priorityScale = priorityScaleOf(context);
  const agentSlots = context.readAgentSlots?.() ?? null;

  const lines = [
    `Board Summary:`,
    ``,
    `Columns:`,
    ...columnLines,
    ``,
    ...formatLabelVocabulary(labelCounts, labelledItems, labelColors),
    `Label palette (pick one to color a label): ${describeLabelPalette()}`,
    `Priorities: ${describePriorityScale(priorityScale)} (0 shows nothing on a card)`,
    ``,
    `Active tasks: ${totalActiveTasks}`,
    `Backlog tasks: ${backlogTasks.length}`,
    `Completed tasks: ${archivedTasks.length}`,
    `Active sessions: ${activeSessions}`,
    ...(agentSlots ? [describeAgentSlots(agentSlots)] : []),
    ``,
    `Cumulative metrics (${tasksWithMetrics} task${tasksWithMetrics !== 1 ? 's' : ''} with data):`,
    `  Total cost: $${totalCost.toFixed(4)}`,
    `  Total tokens: ${totalTokens.toLocaleString()}`,
    `  Total duration: ${Math.round(totalDuration / 1000)}s`,
  ];

  return {
    success: true,
    message: lines.join('\n'),
    data: {
      columns: columnData,
      labels: sortLabelEntries(labelCounts).map(([name, count]) => ({ name, count, color: labelColors[name] ?? null })),
      priorities: priorityScale.map((entry, index) => ({ index, name: entry.label })),
      totalActiveTasks,
      backlogTasks: backlogTasks.length,
      completedTasks: archivedTasks.length,
      activeSessions,
      // A fact about this computer, not the project's host: an agent on an SSH host reads the
      // queue it shares with every project here.
      ...(agentSlots ? { agentSlots: { ...agentSlots, location: 'local' as const } } : {}),
      totalCost,
      totalTokens,
      totalDuration,
    },
  };
};

/**
 * List all session records for a task with metadata (times, costs, status).
 * Renamed from get_session_history to avoid confusion with the native
 * session file content returned by handleGetSessionHistory.
 */
export const handleListSessions: CommandHandler = (
  params: Record<string, unknown>,
  context: CommandContext,
): CommandResponse => {
  const taskId = params.taskId as string;
  if (!taskId) {
    return { success: false, error: 'taskId is required' };
  }

  const db = context.getProjectDb();
  const taskRepo = new TaskRepository(db);
  const task = resolveTask(taskRepo, taskId);
  if (!task) {
    return { success: false, error: `Task "${taskId}" not found` };
  }

  // host-value-ok: the events file is this computer's on any project, labeled local below
  const projectRoot = context.getProjectPath();
  const paths = agentPathsOf(context);
  const records = db.prepare(
    `SELECT * FROM sessions WHERE task_id = ? ORDER BY started_at ASC`
  ).all(task.id) as Array<{
    id: string;
    session_type: string;
    agent_session_id: string | null;
    cwd: string;
    status: string;
    exit_code: number | null;
    started_at: string;
    suspended_at: string | null;
    exited_at: string | null;
    suspended_by: string | null;
    permission_mode: string | null;
    total_cost_usd: number | null;
    total_input_tokens: number | null;
    total_output_tokens: number | null;
    total_duration_ms: number | null;
    tool_call_count: number | null;
  }>;

  if (records.length === 0) {
    return {
      success: true,
      message: `No sessions for "${task.title}".`,
      data: [],
    };
  }

  const lines = [`Sessions for "${task.title}" (${records.length} session${records.length !== 1 ? 's' : ''}):\n`];

  // A record's cost and duration are its conversation's CUMULATIVE reading, so
  // each line prints the record's own share (the rule usage_history applies),
  // and the lines add up to the task's total instead of counting a resumed
  // conversation once per leg.
  const shares = legDeltas(records.map((record) => ({
    recordId: record.id,
    lineageId: record.agent_session_id,
    startedAt: record.started_at,
    cumulativeCostUsd: record.total_cost_usd,
    cumulativeDurationMs: record.total_duration_ms,
  })));

  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    const share = shares.get(record.id);
    const endTime = record.exited_at ?? record.suspended_at ?? 'still running';
    const parts = [
      `#${index + 1}: ${record.status}`,
      `started: ${record.started_at}`,
      `ended: ${endTime}`,
    ];
    if (record.exit_code !== null) parts.push(`exit code: ${record.exit_code}`);
    if (record.suspended_by) parts.push(`suspended by: ${record.suspended_by}`);
    if (record.permission_mode) parts.push(`permissions: ${record.permission_mode}`);
    if (share?.costUsd != null) parts.push(`cost: $${share.costUsd.toFixed(4)}`);
    if (record.total_input_tokens !== null && record.total_output_tokens !== null) {
      parts.push(`tokens: ${(record.total_input_tokens + record.total_output_tokens).toLocaleString()}`);
    }
    if (record.tool_call_count !== null) parts.push(`tool calls: ${record.tool_call_count}`);
    if (share?.durationMs != null) parts.push(`runtime: ${Math.round(share.durationMs / 1000)}s`);
    lines.push(`  ${parts.join(' | ')}`);
  }

  return {
    success: true,
    message: lines.join('\n'),
    data: records.map((record) => ({
      id: record.id,
      agentSessionId: record.agent_session_id,
      cwd: paths.toAgent(record.cwd),
      location: paths.location,
      // host-value-ok: the stand-in, in the field named for it
      ...(paths.location === 'host' ? { localCwd: record.cwd } : {}),
      // Written here from what a host relays: this computer's file on any project.
      eventsJsonlPath: sessionOutputPaths(
        path.join(projectRoot, '.kangentic', 'sessions', record.id),
      ).eventsOutputPath,
      eventsLocation: 'local' as const,
      sessionType: record.session_type,
      status: record.status,
      exitCode: record.exit_code,
      startedAt: record.started_at,
      endedAt: record.exited_at ?? record.suspended_at,
      suspendedBy: record.suspended_by,
      permissionMode: record.permission_mode,
      // This record's own share; the conversation's running total is kept beside it.
      cost: shares.get(record.id)?.costUsd ?? null,
      cumulativeCost: record.total_cost_usd,
      tokens: record.total_input_tokens !== null && record.total_output_tokens !== null
        ? record.total_input_tokens + record.total_output_tokens
        : null,
      toolCalls: record.tool_call_count,
      durationMs: shares.get(record.id)?.durationMs ?? null,
      cumulativeDurationMs: record.total_duration_ms,
    })),
  };
};

const MAX_SESSION_HISTORY_BYTES = 200_000;

/**
 * Locate and read the agent's native session history file for a task.
 * Returns the raw file content (JSONL for Claude/Codex, JSON for Gemini),
 * truncated to the most recent portion if the file is very large.
 */
export async function handleGetSessionHistory(
  params: Record<string, unknown>,
  context: CommandContext,
): Promise<CommandResponse> {
  const taskId = params.taskId as string;
  if (!taskId) {
    return { success: false, error: 'taskId is required' };
  }

  const db = context.getProjectDb();
  const taskRepo = new TaskRepository(db);
  const task = resolveTask(taskRepo, taskId);
  if (!task) {
    return { success: false, error: `Task "${taskId}" not found` };
  }

  // Find the latest session with an agent_session_id
  const record = db.prepare(
    `SELECT id, session_type, agent_session_id, cwd, cli_target, transcript_path FROM sessions
     WHERE task_id = ? AND agent_session_id IS NOT NULL
     ORDER BY started_at DESC LIMIT 1`
  ).get(task.id) as {
    id: string;
    session_type: string;
    agent_session_id: string;
    cwd: string;
    cli_target: string | null;
    transcript_path: string | null;
  } | undefined;

  if (!record) {
    return { success: true, message: `No session with a captured agent session ID for "${task.title}".` };
  }

  const adapter = agentRegistry.getBySessionType(record.session_type);
  if (!adapter) {
    return { success: false, error: `No adapter registered for session type "${record.session_type}"` };
  }

  const filePath = await adapter.locateSessionHistoryFile(
    // host-value-ok: the adapter reads this computer's copy by the folder the row records
    record.agent_session_id, record.cwd, placeOfRecord(record), record.transcript_path,
  );
  if (!filePath) {
    return {
      success: true,
      message: `Could not locate the native session file for ${adapter.displayName} session ${record.agent_session_id.slice(0, 8)}.`,
      data: { agentSessionId: record.agent_session_id, agent: adapter.name, filePath: null },
    };
  }

  // On a host this reads this computer's copy, which holds what has arrived so far. The agent can open the original.
  const paths = agentPathsOf(context);
  const onHost = paths.location === 'host';
  const originalPath = paths.sessionFileToAgent(filePath, record);

  // Read the file, truncating from the beginning if too large
  let content: string;
  try {
    const tailResult = await readBoundedTail(filePath, MAX_SESSION_HISTORY_BYTES);
    content = tailResult.truncated
      ? `[Truncated - showing last ${Math.round(MAX_SESSION_HISTORY_BYTES / 1024)}KB of ${Math.round(tailResult.totalBytes / 1024)}KB]\n${tailResult.content}`
      : tailResult.content;
  } catch (readError) {
    const reason = readError instanceof Error ? readError.message : String(readError);
    return {
      success: false,
      error: onHost
        ? `This computer has no readable copy of ${originalPath} on the host yet: ${reason}`
        : `Failed to read session file at ${filePath}: ${reason}`,
    };
  }

  return {
    success: true,
    message: onHost ? `[A copy of ${originalPath} on the host, as far as it has arrived]\n${content}` : content,
    data: {
      agentSessionId: record.agent_session_id,
      agent: adapter.name,
      filePath: originalPath,
      location: paths.location,
      ...(onHost ? { localFilePath: filePath, copy: true } : {}),
    },
  };
}

/**
 * Cap on how many tasks the column's running order echoes into the message.
 * The full ordering still ships in `data.taskOrder`; this only bounds the
 * rendered text so a 200-card column does not swamp the tool response.
 */
const COLUMN_DETAIL_TASK_LIMIT = 50;

export const handleGetColumnDetail: CommandHandler = (
  params: Record<string, unknown>,
  context: CommandContext,
): CommandResponse => {
  const columnName = params.column as string;
  if (!columnName) {
    return { success: false, error: 'column name is required' };
  }

  const db = context.getProjectDb();
  const read = boardsToRead(db, context, params.board);
  if ('error' in read) return { success: false, error: read.error };
  const allSwimlanes = new SwimlaneRepository(db).listAll().filter((swimlane) => read.covers(swimlane.id));
  const named = allSwimlanes.filter((swimlane) => swimlane.name.toLowerCase() === columnName.toLowerCase());

  if (named.length === 0) {
    // isBoardColumn, not a bare !is_archived: the done lane is persisted
    // archived, and a suggestion list that omits it tells an agent the board has
    // nowhere to put finished work.
    const available = allSwimlanes.filter(isBoardColumn).map((swimlane) => read.columnLabel(swimlane.id, swimlane.name)).join(', ');
    return { success: false, error: `Column "${columnName}" not found. Available: ${available}` };
  }

  // One a board, since a name is unique there.
  const oneABoard = columnsByBoard(read, named).flatMap(({ columns }) => columns.slice(0, 1));
  const details = oneABoard.map((swimlane) => describeColumn(context, db, swimlane, {
    label: read.columnLabel(swimlane.id, swimlane.name),
    several: read.several,
  }));
  if (details.length === 1) return { success: true, ...details[0] };
  return {
    success: true,
    message: details.map((detail) => detail.message).join('\n\n'),
    data: { columns: details.map((detail) => detail.data) },
  };
};

function describeColumn(
  context: CommandContext,
  db: Database.Database,
  matched: Swimlane,
  naming: { label: string; several: boolean },
): { message: string; data: Record<string, unknown> } {
  const swimlaneRepo = new SwimlaneRepository(db);
  const taskRepo = new TaskRepository(db);

  const tasks = matched.is_archived ? [] : columnTasksInOrder(context, taskRepo, matched);
  // Done always reports `Tasks: 0` - a task moved there is archived off the
  // board - so without this the column reads as dead. See
  // `TaskRepository.countArchived()` for why the board's count stands in for
  // the lane's own.
  const completedCount = matched.role === 'done' ? taskRepo.countArchived(naming.several ? matched.board_id : undefined) : null;

  // Resolve plan exit target name
  let planExitTargetName: string | null = null;
  if (matched.plan_exit_target_id) {
    const target = swimlaneRepo.getById(matched.plan_exit_target_id);
    planExitTargetName = target?.name ?? null;
  }

  const lines = [
    `Column: ${naming.label}`,
    `  Role: ${matched.role ?? 'custom'}`,
    `  Tasks: ${tasks.length}`,
    `  Auto-spawn: ${matched.auto_spawn ? 'yes' : 'no'}`,
    `  Permission mode: ${matched.permission_mode ?? 'default (inherited)'}`,
    // Unconditional, unlike the overrides below, because a default here is a
    // real answer a caller needs. Printing these only when non-default is the
    // original bug in reverse: an agent sets isolation, reads back, sees
    // nothing, and cannot tell a default column from a failed write.
    `  Session: ${matched.session_target === 'isolated' ? 'isolated (own conversation)' : 'main (task conversation)'}`,
    `  On enter: ${matched.session_spawn_strategy === 'always_spawn_new' ? 'always spawn new' : 'create or resume'}`,
    `  Handoff context: ${matched.handoff_context ? 'yes' : 'no'}`,
    `  Agents at once: ${matched.max_agents ?? 'no limit'}`,
    `  Plan approval: ${matched.plan_approval}${matched.permission_mode === 'plan' ? '' : ' (applies only while permission mode is plan)'}`,
  ];
  if (completedCount !== null) lines.push(`  Completed: ${completedCount}`);
  if (matched.description) lines.push(`  Description: ${matched.description}`);

  // The column's automations, which is where its message to the agent now
  // lives. Reported as the list rather than one command: a column can have four
  // of these, and reporting only the message would describe a quarter of what
  // happens when a task lands here.
  const automations = new AutomationRepository(db).listForColumn(matched.id);
  const columnMessage = resolveColumnMessage(automations)?.message ?? null;
  // Unconditional on an agent column, like Session above: the default is a real
  // answer, and it is the opening a task's first agent here gets.
  if (matched.role !== 'todo' && matched.role !== 'done') {
    lines.push(`  Send first message: ${matched.first_message_enabled ? 'on' : 'off'}, ${matched.first_message === null ? `default (${DEFAULT_FIRST_MESSAGE})` : matched.first_message}`);
    // Its Condition (#1303), in the words the automations list uses for a row's.
    const firstMessageMark = describeFirstMessageConditionMark(
      { filter: matched.first_message_filter, condition: matched.first_message_condition },
      englishI18n,
      boardPriorityLevels(context.projectId),
    );
    if (firstMessageMark) lines.push(`    ${firstMessageMark.label}`);
  }
  if (columnMessage) lines.push(`  Message to agent: ${columnMessage}`);
  for (const trigger of AUTOMATION_TRIGGERS) {
    const group = automations.filter((row) => row.trigger === trigger).sort((left, right) => left.position - right.position);
    if (group.length === 0) continue;
    lines.push(`  ${englishText(AUTOMATION_TRIGGER_LABELS[trigger])}:`);
    for (const row of group) {
      // A Text match in words ("does not read ..."), as the automations list
      // prints it: the stored patterns are one per line, which a raw quote
      // would break across this listing's lines.
      const textRule = row.trigger === 'turn_end' ? textMatchRule(row.final_line, englishI18n) : null;
      const guards = [
        textRule === null && row.condition ? `only if: ${row.condition}` : null,
        // Whose message it reads (#1078): an agent reading this must not take a
        // row on the user's message for one its own last line can trigger.
        textRule !== null ? `only if ${row.text_match_source === 'user' ? "the user's message" : 'the last line'} ${textRule}` : null,
        row.max_runs !== null ? `at most ${row.max_runs} per task` : null,
      ].filter((guard): guard is string => guard !== null);
      lines.push(
        `    ${row.position + 1}. ${row.name} (${row.type})`
        + (guards.length > 0 ? ` (${guards.join('; ')})` : '')
        + (row.enabled ? '' : ' [off]'),
      );
    }
  }
  if (matched.agent_override) lines.push(`  Agent override: ${matched.agent_override}`);
  if (matched.model_override) lines.push(`  Model override: ${matched.model_override}`);
  if (matched.effort_override) lines.push(`  Effort override: ${matched.effort_override}`);
  if (planExitTargetName) lines.push(`  Plan exit target: ${planExitTargetName}`);
  if (matched.is_archived) lines.push(`  Status: archived`);
  if (matched.is_ghost) lines.push(`  Status: ghost (removed from config but has tasks)`);
  lines.push(`  Color: ${matched.color}`);
  if (matched.icon) lines.push(`  Icon: ${matched.icon}`);

  // The column's running order, so this is a complete read-before-reorder call
  // for kangentic_reorder_tasks and kangentic_move_task's `position`. The index
  // IS each task's zero-based slot as the board draws it; report that ordinal,
  // not the raw stored position, which diverges from it once archiving has
  // gapped the column.
  const taskOrder = tasks.map((task, slot) => ({
    id: task.id,
    displayId: task.display_id,
    title: task.title,
    position: slot,
  }));
  if (taskOrder.length > 0) {
    lines.push('  Task order (top to bottom):');
    for (const entry of taskOrder.slice(0, COLUMN_DETAIL_TASK_LIMIT)) {
      lines.push(`    ${entry.position}. #${entry.displayId} ${entry.title}`);
    }
    if (taskOrder.length > COLUMN_DETAIL_TASK_LIMIT) {
      lines.push(`    ... and ${taskOrder.length - COLUMN_DETAIL_TASK_LIMIT} more (use kangentic_list_tasks for the full column)`);
    }
  }

  return {
    message: lines.join('\n'),
    data: {
      id: matched.id,
      name: matched.name,
      description: matched.description,
      role: matched.role,
      taskCount: tasks.length,
      completedCount,
      taskOrder,
      autoSpawn: matched.auto_spawn,
      permissionMode: matched.permission_mode,
      autoCommand: columnMessage,
      automations: automations.map((row) => ({
        id: row.id,
        name: row.name,
        type: row.type,
        trigger: row.trigger,
        position: row.position,
        enabled: row.enabled,
        config: row.config,
      })),
      agentOverride: matched.agent_override,
      modelOverride: matched.model_override,
      effortOverride: matched.effort_override,
      handoffContext: matched.handoff_context,
      maxAgents: matched.max_agents,
      firstMessageEnabled: matched.first_message_enabled,
      firstMessage: matched.first_message ?? DEFAULT_FIRST_MESSAGE,
      firstMessageFilter: taskFilterToBoard(matched.first_message_filter, boardPriorityLevels(context.projectId)),
      firstMessageCondition: matched.first_message_condition,
      sessionTarget: matched.session_target,
      sessionSpawnStrategy: matched.session_spawn_strategy,
      planExitTarget: planExitTargetName,
      planApproval: matched.plan_approval,
      color: matched.color,
      icon: matched.icon,
      isArchived: matched.is_archived,
      isGhost: matched.is_ghost,
    },
  };
}
