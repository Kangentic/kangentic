/**
 * What the completed task view shows (`sessions.getTaskReport`), read in one
 * call so the view does not stitch it together from a dozen IPC round trips.
 *
 * `readTaskReport` reads the rows: the project database on main (sessions,
 * column moves, automation runs, background calls) and the retrieval worker for
 * what only the index holds (the turn ledger, the written summary, linked
 * commits and changed files). A worker that is down or restarting costs those
 * sections, never the report. `assembleTaskReport` (`task-report-assemble.ts`)
 * turns the rows into the report.
 */

import type { AppConfig, TaskLastMessage, TaskReport, TaskReportRouteColumn, TaskReportSummaryState } from '../../../shared/types';
import { taskSummariesOn } from '../../../shared/retrieval/answer-agent';
import { SessionRepository } from '../../db/repositories/session-repository';
import { DesignAgentUsageRepository } from '../../db/repositories/design-agent-usage-repository';
import { ActivityIntervalStore } from '../../activity-engine/activity-interval-store';
import { getProjectDb } from '../../db/database';
import { retrievalClient } from '../../retrieval/retrieval-client';
import { collectRemoteTargets } from '../../retrieval/remote-targets';
import { agentRegistry } from '../../agent/agent-registry';
import { parseStoredCliTarget } from '../../agent/shared/cli-target';
import { getProjectRepos } from './project-repos';
import { handlerStepReporter } from './handler-step-report';
import { assembleTaskReport, assembleTaskRoute } from './task-report-assemble';
import type { IpcContext } from '../ipc-context';

/** How long the view waits on the index before it shows the report without it. */
const INDEX_WAIT_MS = 8_000;
/** The closing message is a transcript parse; a long one is worth waiting for, within reason. */
const LAST_MESSAGE_TIMEOUT_MS = 15_000;
/** Runs from a single automation-runs page: the log keeps at most a few hundred rows. */
const AUTOMATION_RUNS_READ = 1_000;
/** The linked commits the view's Commits card lists; it says "20 of N" past that. */
const DEFAULT_COMMIT_LIMIT = 20;

/**
 * What a caller other than the view reads. The phone's report
 * (`get_task_report`) lists more commits and has no Usage tab, so it skips
 * the turn ledger.
 */
export interface TaskReportReadOptions {
  commitLimit?: number;
  includeLedger?: boolean;
  /**
   * False reads nothing from the index (no ledger, summary or commits), so
   * the read never waits on the worker. `get_task_stats` wants only the
   * cost split, which the database holds.
   */
  includeIndex?: boolean;
}

/**
 * Null on any failure, or once the view has waited `INDEX_WAIT_MS`: a worker
 * that is down, restarting or busy costs its section only. The wait is the
 * view's own and the read keeps the client's interactive budget, because a
 * call that runs out of its budget restarts the worker for every caller.
 */
async function readFromIndex<Result>(read: () => Promise<Result>): Promise<Result | null> {
  const reading = read().catch((error: unknown) => {
    // The report shows without this section: its usage ledger, its summary, or its linked
    // commits and files. The retrieval client reports a defect or a SQLite failure itself
    // and the reporter skips a worker that is down.
    handlerStepReporter.report(error, { tags: { area: 'transcripts', step: 'task_report_index_read' } });
    console.warn('[task-report] index read failed:', error instanceof Error ? error.message : error);
    return null;
  });
  let waitTimer: ReturnType<typeof setTimeout> | undefined;
  const waited = new Promise<null>((resolve) => {
    waitTimer = setTimeout(() => resolve(null), INDEX_WAIT_MS);
  });
  try {
    return await Promise.race([reading, waited]);
  } finally {
    clearTimeout(waitTimer);
  }
}

/** Read every row the report needs, then assemble it. */
export async function readTaskReport(context: IpcContext, projectId: string, taskId: string, options: TaskReportReadOptions = {}): Promise<TaskReport> {
  const commitLimit = options.commitLimit ?? DEFAULT_COMMIT_LIMIT;
  const includeLedger = options.includeLedger ?? true;
  const repos = getProjectRepos(context, projectId);
  const projectDb = getProjectDb(projectId);
  const sessionRepo = new SessionRepository(projectDb);
  const sessions = sessionRepo.listTaskReportRecords(taskId);
  const intervals = new ActivityIntervalStore(projectDb).getForTask(taskId);
  const automationRuns = repos.automationRuns.listForTask(taskId, AUTOMATION_RUNS_READ);
  const conditionsByAutomationId = new Map<string, string>();
  for (const automation of repos.automations.listAll()) {
    if (automation.condition) conditionsByAutomationId.set(automation.id, automation.condition);
  }

  let knowledgeGraph: AppConfig['knowledgeGraph'];
  try {
    knowledgeGraph = context.configManager.load().knowledgeGraph;
  } catch {
    // report-ok: an unreadable config reads as the default, with indexing on.
    // ConfigManager.load degrades an unreadable file to defaults itself.
    knowledgeGraph = undefined;
  }
  const indexingOn = knowledgeGraph?.indexingEnabled !== false;
  const readIndex = indexingOn && options.includeIndex !== false;

  // The index holds the ledger, the written summary, and the linked commits and
  // files. With indexing off it is not read at all, as MCP's task reads do.
  const [ledger, knowledgeByTask, summaryText] = readIndex
    ? await Promise.all([
      includeLedger ? readFromIndex(() => retrievalClient.call('usage.taskConversations', { projectId, taskId })) : null,
      readFromIndex(() => retrievalClient.call('task.knowledge', { projectId, taskIds: [taskId], limits: { commits: commitLimit, files: null } })),
      readFromIndex(() => retrievalClient.call('summary.forTask', { projectId, taskId })),
    ])
    : [null, null, null];

  // A written summary shows whatever the switch says now, as MCP shows it.
  let summaryState: TaskReportSummaryState;
  if (summaryText) summaryState = { kind: 'written', text: summaryText };
  else if (!indexingOn) summaryState = { kind: 'indexing-off' };
  else if (knowledgeGraph?.enabled !== true || !taskSummariesOn(knowledgeGraph)) summaryState = { kind: 'off' };
  else summaryState = { kind: 'pending' };

  return assembleTaskReport({
    sessions,
    swimlanes: repos.swimlanes.listAll(),
    moves: repos.taskMoves.listForTask(taskId),
    intervals,
    summary: sessionRepo.getSummaryForTask(taskId),
    automationRuns,
    conditionsByAutomationId,
    backgroundCalls: repos.backgroundCalls.listForTask(taskId),
    ledger,
    designAgentUsage: new DesignAgentUsageRepository(projectDb).listForTask(taskId),
    knowledge: knowledgeByTask?.get(taskId) ?? null,
    summaryState,
    nowMs: Date.now(),
  });
}

/**
 * The task's route alone (`sessions.getTaskRoute`): the conversation window's
 * column tabs. Database rows only, so it is cheap enough to re-read on every
 * new transcript revision of a live task, where `readTaskReport` waits on the
 * index.
 */
export function readTaskRoute(context: IpcContext, projectId: string, taskId: string): TaskReportRouteColumn[] {
  const repos = getProjectRepos(context, projectId);
  return assembleTaskRoute({
    swimlanes: repos.swimlanes.listAll(),
    moves: repos.taskMoves.listForTask(taskId),
    nowMs: Date.now(),
  });
}

/**
 * The agent's last message in the task's newest conversation: its final reply,
 * from the transcript reader, which works with indexing off. Read only when no
 * summary is written, and apart from the report, so a long transcript never
 * holds the view up. Null when there is none or it cannot be read.
 */
export async function readTaskLastMessage(projectId: string, taskId: string): Promise<TaskLastMessage | null> {
  // An empty id would open a database file named for nothing.
  if (!projectId) return null;
  const sessionRepo = new SessionRepository(getProjectDb(projectId));
  const newest = sessionRepo.getLatestAgentSessionForTask(taskId);
  if (!newest?.agent_session_id) return null;
  try {
    const reply = await retrievalClient.call(
      'transcript.finalReply',
      {
        facts: {
          sessionType: newest.session_type,
          agentSessionId: newest.agent_session_id,
          cwd: newest.cwd,
          cliTarget: parseStoredCliTarget(newest.cli_target),
          // What the agent reported it is writing: a resumed conversation can
          // stay outside the folder its cwd maps to.
          transcriptPath: newest.transcript_path,
        },
        remoteTargets: collectRemoteTargets(agentRegistry),
      },
      { timeoutMs: LAST_MESSAGE_TIMEOUT_MS },
    );
    if (!reply) return null;
    return { text: reply.text, writtenAt: Number.isFinite(reply.ts) ? new Date(reply.ts).toISOString() : null };
  } catch (error) {
    // The report shows no closing message for a task with no written summary.
    handlerStepReporter.report(error, { tags: { area: 'transcripts', step: 'task_last_message_read' } });
    console.warn('[task-report] last message read failed:', error instanceof Error ? error.message : error);
    return null;
  }
}
