/**
 * Connects `artifact-answer-turns.ts` to the app: the agent's own hook events, the engine's
 * turn ends, the held-message hand-over's paste, the session's end, and the push that tells every
 * window a send's turn ended.
 * Registered once per run, with the publisher (`artifact-detection.ts`). Its listeners are never
 * removed, so a second registration would read every hook event twice and end a build a turn early.
 */

import { IPC } from '../../../shared/ipc-channels';
import type { SessionEvent } from '../../../shared/types';
import type { IpcContext } from '../../ipc/ipc-context';
import { broadcast } from '../../pop-out/window-broadcast';
import { onHeldPasteEntered } from '../../held-messages/held-messages';
import type { TransientTurnEndedPayload, TurnEndedPayload } from '../../pty/session-manager';
import { agentTurnEventOf, createArtifactAnswerTurns, setActiveArtifactAnswerTurns } from './artifact-answer-turns';

export function registerArtifactAnswerTurns(context: IpcContext): void {
  const answerTurns = createArtifactAnswerTurns({
    takesPasteAtToolResult: (sessionId) => context.sessionManager.pasteQueuesMidTurn(sessionId),
    ended: (event) => broadcast(context.mainWindow, IPC.ARTIFACTS_BUILD_ENDED, event),
  });
  setActiveArtifactAnswerTurns(answerTurns);

  // Every hook event of every session, the Design agent's transient one included.
  context.sessionManager.on('event', (sessionId: string, event: SessionEvent) => {
    const turnEvent = agentTurnEventOf(event);
    if (turnEvent) answerTurns.onAgentEvent(sessionId, turnEvent);
  });
  // The engine's turn ends answer only for an agent that does not take a paste mid-turn. The Design
  // agent's session is transient and ends its turns on the transient event.
  context.sessionManager.on('transient-turn-ended', (payload: TransientTurnEndedPayload) => answerTurns.onTurnEnded(payload.sessionId));
  context.sessionManager.on('turn-ended', (payload: TurnEndedPayload) => answerTurns.onTurnEnded(payload.sessionId));
  // Notes held for an agent still starting reach it with the hand-over's paste.
  onHeldPasteEntered((sessionId, rowIds) => answerTurns.noteHeldLanded(sessionId, rowIds));
  context.sessionManager.on('exit', (sessionId: string) => answerTurns.onSessionGone(sessionId));
  context.sessionManager.on('session-removed', (sessionId: string) => answerTurns.onSessionGone(sessionId));
}
