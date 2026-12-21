/**
 * Whether a call to `kangentic_design_guide` from a Command Terminal comes from the owner (#1510): the
 * conversation's newest turn has to hold a message they typed. A message another session sent, or one
 * Kangentic typed, is not theirs.
 *
 * It proves the owner spoke this turn, not that they asked for this rule. The toast and Undo in Settings
 * cover the rest.
 */

import type { MessageTrailReadFacts } from '../agent/message-trail-tracker';
import { agentRegistry } from '../agent/agent-registry';
import { createChokepointReporter } from '../analytics/handled-report';
import { AGENT_REPLY_TIMEOUT_MS } from '../automations/turn-end/final-reply-reader';
import { ownersMessageCheck } from '../automations/turn-end/typed-message-ledger';
import { getOpenProjectDb } from '../db/database';
import { collectRemoteTargets } from '../retrieval/remote-targets';
import { retrievalClient } from '../retrieval/retrieval-client';
import { APPROVAL_READ_INTERVAL_MS, APPROVAL_READ_WAIT_MS, conversationFactsOf, type ApprovalSessions } from '../running-work-approval/owner-approval';
import { isCommandTerminalSession } from '../../shared/sessions/session-owner';

export type DesignGuideSource =
  /** Not a Command Terminal: the caller needs a note instead. */
  | 'not_terminal'
  | 'owner'
  | 'not_owner'
  /** The conversation cannot be read, so nobody can say who asked. */
  | 'unreadable';

/** What the check needs of the live sessions. `SessionManager` is one. */
export type DesignGuideSessions = Omit<ApprovalSessions, 'currentTurnAnchor'>;

const designGuideSourceReporter = createChokepointReporter('design_guide_source');

export async function designGuideSourceOf(sessions: DesignGuideSessions, sessionId: string): Promise<DesignGuideSource> {
  const session = sessions.getSession(sessionId);
  if (!session || !isCommandTerminalSession(session)) return 'not_terminal';
  const facts = conversationFactsOf(sessions, sessionId);
  if (!facts) return 'unreadable';
  // The agent can call before its CLI has written the message it is answering.
  const deadline = Date.now() + APPROVAL_READ_WAIT_MS;
  for (;;) {
    const source = await readSource(sessions, sessionId, facts);
    if (source === 'owner' || Date.now() >= deadline) return source;
    await new Promise((resolve) => setTimeout(resolve, APPROVAL_READ_INTERVAL_MS));
  }
}

async function readSource(sessions: DesignGuideSessions, sessionId: string, facts: MessageTrailReadFacts): Promise<DesignGuideSource> {
  try {
    const messages = await retrievalClient.call(
      'transcript.latestTurnMessages',
      { facts, remoteTargets: collectRemoteTargets(agentRegistry) },
      { timeoutMs: AGENT_REPLY_TIMEOUT_MS },
    );
    const session = sessions.getSession(sessionId);
    if (!messages || !session) return 'unreadable';
    const isOwners = ownersMessageCheck(session, getOpenProjectDb(session.projectId));
    // Nothing can say which of it Kangentic typed, so none of it counts.
    if (!isOwners) return 'unreadable';
    return messages.some(isOwners) ? 'owner' : 'not_owner';
  } catch (error) {
    designGuideSourceReporter.report(error);
    return 'unreadable';
  }
}
