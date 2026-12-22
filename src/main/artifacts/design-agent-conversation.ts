/**
 * The conversation a task's Design agent is in, kept on the task
 * (`tasks.design_agent_conversation`) so the next Design agent carries it on
 * after a pause or a restart. Main-only: a Task sent to the renderer never has it.
 */

import type { AgentAdapter } from '../agent/agent-adapter';
import { isSameCliPlace, mayReadPlaceUnattended, type CliPlace } from '../agent/shared/cli-target';
import { canResumeConversationById } from '../agent/shared/workflow-agent-capability';
import { createChokepointReporter } from '../analytics/handled-report';
import { getExistingProjectDb } from '../db/database';
import { TaskRepository } from '../db/repositories/task-repository';

export const designAgentReporter = createChokepointReporter('design_agent');

export interface DesignAgentConversation {
  agentName: string;
  agentSessionId: string;
  /** The PTY session it last ran in, which a quit leaves running on an SSH host. */
  sessionId: string;
  /** The folder its CLI ran in. */
  cwd: string;
  /** Where its CLI ran, as a session row's `cli_target` holds it: null for this computer. */
  cliTarget: string | null;
  /** The account it ran on: null for the agent's own login. */
  accountId: string | null;
  /** How long its last turn took (`Session.designAgentLastTurnMs`): null while one runs, for none yet, or for one its session's end cut off. */
  lastTurnMs: number | null;
}

/** The stored form read back, or null for anything else. */
export function parseDesignAgentConversation(stored: string | null): DesignAgentConversation | null {
  if (!stored) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stored);
  } catch {
    // report-ok: only main writes this column, and text that is not JSON reads as no conversation, so the agent starts fresh.
    return null;
  }
  if (typeof parsed !== 'object' || parsed === null) return null;
  const { agentName, agentSessionId, sessionId, cwd, cliTarget, accountId, lastTurnMs } = parsed as Record<string, unknown>;
  if (typeof agentName !== 'string' || typeof agentSessionId !== 'string' || typeof sessionId !== 'string' || typeof cwd !== 'string') return null;
  return {
    agentName,
    agentSessionId,
    sessionId,
    cwd,
    cliTarget: typeof cliTarget === 'string' ? cliTarget : null,
    accountId: typeof accountId === 'string' ? accountId : null,
    lastTurnMs: typeof lastTurnMs === 'number' && Number.isFinite(lastTurnMs) && lastTurnMs >= 0 ? lastTurnMs : null,
  };
}

/** Keep a task's conversation, or forget it with null. A failure is reported: the next start is fresh, or resumes one that was left. */
export function storeDesignAgentConversation(projectId: string, taskId: string, conversation: DesignAgentConversation | null): boolean {
  try {
    const database = getExistingProjectDb(projectId);
    if (!database) return false;
    new TaskRepository(database).setDesignAgentConversation(taskId, conversation ? JSON.stringify(conversation) : null);
    return true;
  } catch (error) {
    designAgentReporter.report(error, { tags: { stage: conversation ? 'conversation_record' : 'conversation_forget' } });
    console.warn('[DESIGN-AGENT] Could not write the conversation of a Design agent:', error);
    return false;
  }
}

/** Whether `adapter`, about to start in `cwd` at `place`, can carry `conversation` on. */
export async function canResumeDesignAgentConversation(
  conversation: DesignAgentConversation,
  adapter: AgentAdapter,
  cwd: string,
  place: CliPlace | null,
): Promise<boolean> {
  if (conversation.agentName !== adapter.name || !canResumeConversationById(adapter)) return false;
  if (!isSameCliPlace(conversation.cliTarget, place)) return false;
  // Only the host proves a conversation gone: what this computer holds of one is a copy.
  if (place?.kind === 'ssh') return true;
  try {
    if (!await mayReadPlaceUnattended(place)) return true;
    return await adapter.locateSessionHistoryFile(conversation.agentSessionId, cwd, place) !== null;
  } catch (error) {
    // A lookup that threw has not shown the conversation gone. The resume finds out.
    designAgentReporter.report(error, { tags: { stage: 'history_locate' } });
    return true;
  }
}
