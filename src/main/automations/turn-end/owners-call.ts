import type { TranscriptAnchor } from '../../agent/shared/transcript-anchor';
import { isCommandTerminalSession, type SessionOwnerFields } from '../../../shared/sessions/session-owner';
import { turnStartedByOwner } from './owner-turn';

/** What `isOwnersCall` needs of the live sessions. `SessionManager` is one. */
export interface OwnersCallSessions {
  getSession(sessionId: string): (SessionOwnerFields & { projectId: string }) | undefined;
  currentTurnAnchor(sessionId: string): TranscriptAnchor | null;
}

/**
 * Whether an MCP call is the owner's, decided from the session it came from and
 * never from anything the agent passed. The one test behind an agent's move the
 * owner asked for (`ownerRequested` on `kangentic_move_task`) and an agent's
 * resume of a paused task (`kangentic_resume_task`).
 *
 * - No caller session: a client the owner runs outside Kangentic. Every agent
 *   Kangentic starts names its session in its MCP URL (`appendCallerSession`).
 * - A Command Terminal: the owner's, as a drag is (#1150). Asking one is the
 *   usual way the owner acts on a task from a terminal.
 * - Any other session: the owner's only in a turn the owner started
 *   (`turnStartedByOwner`), read from its transcript.
 *
 * Never rejects: `turnStartedByOwner` reports its own failures and answers false.
 */
export function isOwnersCall(sessions: OwnersCallSessions, callerSessionId: string | undefined): Promise<boolean> {
  if (!callerSessionId) return Promise.resolve(true);
  const callerSession = sessions.getSession(callerSessionId);
  if (callerSession !== undefined && isCommandTerminalSession(callerSession)) return Promise.resolve(true);
  return turnStartedByOwner(sessions, callerSessionId);
}
