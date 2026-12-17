/**
 * What a task's Design agent spent (#1449, #1453). It has no `sessions` row,
 * so this writes each session's readings twice: to `design_agent_usage`, which
 * the task's cost and the Usage page's Design agents card read, and to
 * `usage_history`, the ledger every Usage figure reads. The second write is the
 * one a workflow's agent makes (`captureWorkflowAgentUsage`): keyed by the PTY
 * session id, with the conversation as the lineage, so a resumed session books
 * only its own share of the running cost.
 *
 * Synchronous and best-effort, like `captureSessionMetrics`: it runs on the
 * metrics snapshot, on the synchronous quit path, and as a Design agent ends,
 * before the session leaves the manager and its usage cache with it.
 */

import type Database from 'better-sqlite3';
import type { Session } from '../../shared/types';
import type { SessionManager } from '../pty/session-manager';
import { getExistingProjectDb } from '../db/database';
import { DesignAgentUsageRepository } from '../db/repositories/design-agent-usage-repository';
import { UsageHistoryRepository } from '../db/repositories/usage-history-repository';
import { agentRegistry } from '../agent/agent-registry';
import { designAgentReporter } from './design-agent-conversation';

/**
 * The effort each running Design agent was started with, by session id. The
 * status line does not always report one, and there is no session record to
 * carry it. Null is the CLI's own level.
 */
const startedEffort = new Map<string, string | null>();

export function recordDesignAgentEffort(sessionId: string, effort: string | null): void {
  startedEffort.set(sessionId, effort);
}

export function forgetDesignAgentEffort(sessionId: string): void {
  startedEffort.delete(sessionId);
}

type UsageSource = Pick<SessionManager, 'getUsageCache' | 'getToolCallCount' | 'getCompactionCount' | 'getSessionAgentName'>;
type DesignAgentSession = Pick<Session, 'id' | 'startedAt' | 'agentSessionId' | 'designAgentFor'>;

/** The two tables a capture writes, from the same project database. */
export interface DesignAgentUsageRepos {
  designAgentUsage: DesignAgentUsageRepository;
  usageHistory: UsageHistoryRepository;
}

/** Both repositories over one project database. */
export function designAgentUsageRepos(database: Database.Database): DesignAgentUsageRepos {
  return { designAgentUsage: new DesignAgentUsageRepository(database), usageHistory: new UsageHistoryRepository(database) };
}

/** Write a Design agent session's latest readings. A session that has reported no usage writes nothing. */
export function captureDesignAgentUsage(
  sessionManager: UsageSource,
  repos: DesignAgentUsageRepos,
  session: DesignAgentSession,
): void {
  try {
    const usage = sessionManager.getUsageCache()[session.id];
    if (!usage || !session.designAgentFor) return;
    const agentName = sessionManager.getSessionAgentName(session.id) ?? null;
    const effort = usage.model.effort ?? startedEffort.get(session.id) ?? null;
    const toolCallCount = sessionManager.getToolCallCount(session.id);
    const compactionCount = sessionManager.getCompactionCount(session.id);
    repos.designAgentUsage.record({
      sessionId: session.id,
      taskId: session.designAgentFor,
      conversationId: session.agentSessionId ?? null,
      agent: agentName,
      modelId: usage.model.id ?? null,
      modelDisplayName: usage.model.displayName ?? null,
      effort,
      sessionStartedAt: session.startedAt,
      cumulativeCostUsd: usage.cost.totalCostUsd,
      cumulativeDurationMs: usage.cost.totalDurationMs ?? null,
      contextInputTokens: usage.contextWindow.totalInputTokens ?? 0,
      contextOutputTokens: usage.contextWindow.totalOutputTokens ?? 0,
      toolCallCount,
      compactionCount,
    });
    // No conversation id, no lineage: every leg would book the whole conversation again.
    if (!session.agentSessionId) return;
    repos.usageHistory.recordSessionUsage({
      sessionRecordId: session.id,
      sessionStartedAt: session.startedAt,
      sessionType: agentName ? agentRegistry.get(agentName)?.sessionType ?? null : null,
      conversationId: session.agentSessionId,
      cumulativeCostUsd: usage.cost.totalCostUsd,
      totalInputTokens: usage.contextWindow.totalInputTokens ?? 0,
      totalOutputTokens: usage.contextWindow.totalOutputTokens ?? 0,
      cumulativeDurationMs: usage.cost.totalDurationMs ?? null,
      toolCallCount,
      modelId: usage.model.id ?? null,
      modelDisplayName: usage.model.displayName ?? null,
      compactionCount,
      agent: agentName,
      effort,
    });
  } catch (error) {
    // Never break the calling flow. This session's readings are not written, so its cost
    // since the last capture is lost.
    designAgentReporter.report(error, { tags: { stage: 'usage_capture' } });
  }
}

/** {@link captureDesignAgentUsage} for a caller that holds no project database. */
export function captureDesignAgentUsageInProject(sessionManager: UsageSource, session: DesignAgentSession & Pick<Session, 'projectId'>): void {
  try {
    const database = getExistingProjectDb(session.projectId);
    if (!database) return;
    captureDesignAgentUsage(sessionManager, designAgentUsageRepos(database), session);
  } catch (error) {
    // The project's database could not be reached, so nothing was written.
    designAgentReporter.report(error, { tags: { stage: 'usage_capture' } });
  }
}
