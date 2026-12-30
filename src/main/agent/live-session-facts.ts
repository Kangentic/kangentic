import type { Session } from '../../shared/types';
import type { SessionManager } from '../pty/session-manager';
import { agentRegistry } from './agent-registry';
import type { MessageTrailSessionFacts } from './message-trail-tracker';

/** What this needs of the live sessions. `SessionManager` is one. */
type LiveSessions = Pick<SessionManager, 'getSessionAgentName' | 'getSessionCliTarget' | 'getAgentReportedTranscriptPath'>;

/**
 * Where a live session's conversation is, from main's registry and not from a
 * session record, which a Command Terminal does not have. An agent no adapter
 * answers for gets an empty `sessionType`, which has no parser: the worker then
 * reads nothing.
 */
export function liveSessionFacts(sessions: LiveSessions, session: Session): MessageTrailSessionFacts {
  return {
    sessionType: agentRegistry.get(sessions.getSessionAgentName(session.id) ?? '')?.sessionType ?? '',
    agentSessionId: session.agentSessionId ?? null,
    cwd: session.cwd,
    cliTarget: sessions.getSessionCliTarget(session.id),
    transcriptPath: sessions.getAgentReportedTranscriptPath(session.id),
  };
}
