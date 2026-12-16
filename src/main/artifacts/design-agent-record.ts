/**
 * A task's Design agent sessions, for the tools that read a session's conversation and
 * files. A Design agent has no `sessions` row, so they are put together from the two
 * places that do know it: the conversation its task keeps (`design-agent-conversation.ts`),
 * and the spend each of its sessions recorded (`design_agent_usage`), which outlives the
 * conversation when the task ends.
 */

import type Database from 'better-sqlite3';
import { agentRegistry } from '../agent/agent-registry';
import { DesignAgentUsageRepository } from '../db/repositories/design-agent-usage-repository';
import { SessionRepository } from '../db/repositories/session-repository';
import { TaskRepository } from '../db/repositories/task-repository';
import { parseDesignAgentConversation } from './design-agent-conversation';

export interface DesignAgentSessionRecord {
  /** The PTY session id, which names its `.kangentic/sessions/<id>` folder. */
  id: string;
  taskId: string;
  sessionType: string;
  agentSessionId: string | null;
  /** The folder its CLI ran in, as a `sessions` row holds it. */
  cwd: string;
  /** Where its CLI ran (`StoredCliTarget` JSON), or null for this computer. */
  cliTarget: string | null;
  /** Null when it has reported no usage yet, the only record of when it started. */
  startedAt: string | null;
}

/** Every Design agent session recorded for a task, newest first. */
export function designAgentSessionRecords(database: Database.Database, taskId: string, projectPath: string): DesignAgentSessionRecord[] {
  const tasks = new TaskRepository(database);
  const conversation = parseDesignAgentConversation(tasks.getDesignAgentConversation(taskId));
  const usage = new DesignAgentUsageRepository(database).listForTask(taskId).reverse();
  if (!conversation && usage.length === 0) return [];

  // It runs in its task's own folder. A finished task's worktree is gone from the task, and stays on its sessions.
  const taskSession = new SessionRepository(database).listForTaskNewestFirst(taskId)[0];
  const ranIn = conversation ?? {
    cwd: taskSession?.cwd ?? tasks.getById(taskId)?.worktree_path ?? projectPath,
    cliTarget: taskSession?.cli_target ?? null,
  };
  const records: DesignAgentSessionRecord[] = [];
  const add = (session: { id: string; agent: string | null; agentSessionId: string | null; startedAt: string | null }): void => {
    const adapter = session.agent ? agentRegistry.get(session.agent) : undefined;
    if (!adapter) return;
    const { id, agentSessionId, startedAt } = session;
    records.push({ id, taskId, sessionType: adapter.sessionType, agentSessionId, cwd: ranIn.cwd, cliTarget: ranIn.cliTarget, startedAt });
  };
  if (conversation && !usage.some((row) => row.sessionId === conversation.sessionId)) {
    add({ id: conversation.sessionId, agent: conversation.agentName, agentSessionId: conversation.agentSessionId, startedAt: null });
  }
  for (const row of usage) {
    const current = conversation?.sessionId === row.sessionId ? conversation.agentSessionId : null;
    add({ id: row.sessionId, agent: row.agent, agentSessionId: row.conversationId ?? current, startedAt: row.sessionStartedAt });
  }
  return records;
}

/** The Design agent session `anyId` names, by its session id or its agent's conversation id. */
export function findDesignAgentSessionRecord(database: Database.Database, anyId: string, projectPath: string): DesignAgentSessionRecord | undefined {
  const taskId = new DesignAgentUsageRepository(database).taskOfSession(anyId)
    ?? new TaskRepository(database).listDesignAgentConversations().find((row) => {
      const conversation = parseDesignAgentConversation(row.conversation);
      return conversation?.sessionId === anyId || conversation?.agentSessionId === anyId;
    })?.taskId;
  if (!taskId) return undefined;
  return designAgentSessionRecords(database, taskId, projectPath).find((record) => record.id === anyId || record.agentSessionId === anyId);
}
