/**
 * What a task's Design agent spent (#1449). It has no `sessions` row, so the
 * task's stats and the usage ledger never saw its cost. This writes each
 * session's readings to `design_agent_usage`, and nothing reads them into a
 * total yet.
 *
 * Synchronous and best-effort, like `captureSessionMetrics`: it runs on the
 * metrics snapshot, on the synchronous quit path, and as a Design agent ends,
 * before the session leaves the manager and its usage cache with it.
 */

import type { Session } from '../../shared/types';
import type { SessionManager } from '../pty/session-manager';
import { getExistingProjectDb } from '../db/database';
import { DesignAgentUsageRepository } from '../db/repositories/design-agent-usage-repository';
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

/** Write a Design agent session's latest readings. A session that has reported no usage writes nothing. */
export function captureDesignAgentUsage(
  sessionManager: UsageSource,
  usageRepo: DesignAgentUsageRepository,
  session: DesignAgentSession,
): void {
  try {
    const usage = sessionManager.getUsageCache()[session.id];
    if (!usage || !session.designAgentFor) return;
    usageRepo.record({
      sessionId: session.id,
      taskId: session.designAgentFor,
      conversationId: session.agentSessionId ?? null,
      agent: sessionManager.getSessionAgentName(session.id) ?? null,
      modelId: usage.model.id ?? null,
      modelDisplayName: usage.model.displayName ?? null,
      effort: usage.model.effort ?? startedEffort.get(session.id) ?? null,
      sessionStartedAt: session.startedAt,
      cumulativeCostUsd: usage.cost.totalCostUsd,
      cumulativeDurationMs: usage.cost.totalDurationMs ?? null,
      contextInputTokens: usage.contextWindow.totalInputTokens ?? 0,
      contextOutputTokens: usage.contextWindow.totalOutputTokens ?? 0,
      toolCallCount: sessionManager.getToolCallCount(session.id),
      compactionCount: sessionManager.getCompactionCount(session.id),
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
    captureDesignAgentUsage(sessionManager, new DesignAgentUsageRepository(database), session);
  } catch (error) {
    // The project's database could not be reached, so nothing was written.
    designAgentReporter.report(error, { tags: { stage: 'usage_capture' } });
  }
}
