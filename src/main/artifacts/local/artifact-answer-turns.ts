/**
 * Which turn end answers what the Artifacts view sent (#1482). The view shows the
 * version being built from a send until this says the turn that read the send ended,
 * and "The agent's turn ended without saving a version." if it saved none.
 *
 * A send can reach an agent in the middle of a turn. Claude Code takes such a paste
 * with the next tool result of that turn, and with no tool call left it runs the
 * paste as the next turn. Both happened in one Design agent session (kangentic.com
 * #188, UTC 2026-12-17):
 *
 * - 04:45:48.671 the notes were enqueued while the turn wrote its final text. No tool
 *   ran after, the turn stopped at 04:45:49.121, Claude dequeued the notes 12 ms
 *   later as a user line marked `promptSource: "queued"`, and that turn saved v8.
 * - 04:50:03 the notes were enqueued between tool calls, and the tool result at
 *   04:50:11 carried them into the running turn (a `queued_command` attachment).
 *
 * The answer is read off the agent's own hook events, never the activity engine's
 * turn ends. The engine reports a turn end only on thinking to idle, so a dequeued
 * turn that starts inside its settle window merges with the one before, and one that
 * fires no prompt hook and runs no tool is never seen at all. Claude's Stop hook
 * fires once per turn either way. So, for an agent that takes a paste at its next
 * tool result (`pasteQueuesMidTurn`):
 *
 * - The paste lands at its Enter (`PasteOptions.onEntered`). Whether a turn was
 *   running then is read from the agent's own events: a prompt or a tool since its
 *   last Stop.
 * - The first Stop after landing answers when no turn was running at landing, or
 *   when a tool of the agent's own (never a subagent's) ended after landing, or a
 *   prompt arrived after it.
 * - Otherwise that Stop ended the turn that never read the paste, and the next Stop
 *   answers. A Stop whose hook arrives just after the Enter for a turn that ended just
 *   before it reads the same way, which is right: the paste then started a turn of
 *   its own.
 *
 * Known imprecision: a tool that ended just before the Enter whose hook arrives after
 * it counts as one after landing, and ends the build at that turn's Stop. On an SSH
 * host the hooks cross the link, so that window is as wide as the link's delay.
 *
 * A held send (an agent still starting) lands when the held-message paste that carries
 * its row enters (`onHeldPasteEntered`), never at the send: the agent's opening turn,
 * and a paste of messages held before it, did not carry the notes. Its session has
 * started, so its opening message was built before the hold and cannot carry the row;
 * the row goes out through `flushHeldIfLive`, again after a paste that put it back on
 * hold. A row that a later session takes is that session's, and this one's end drops it.
 *
 * An agent that has not said how it takes a paste mid-turn ends at its first turn end
 * from the engine, as every agent did before. Events are timed by main's arrival
 * order, never the hook's clock, which a host's clock writes for a remote project.
 * Main-process memory only: after a restart nothing waits, and the view's own
 * fallback (the session gone) still ends a build.
 */

import { EventType, IdleReason, type ArtifactBuildEndedEvent, type SessionEvent } from '../../../shared/types';
import { isSyntheticSessionEvent } from '../../pty/session-registry';

export interface ArtifactAnswerSend {
  projectId: string;
  taskId: string;
  artifactId: string;
  sessionId: string;
  /** The held row, for an agent still starting: it lands with the paste that carries it (`noteHeldLanded`). */
  heldRowId?: string;
}

type SendIdentity = Pick<ArtifactAnswerSend, 'projectId' | 'taskId' | 'artifactId' | 'sessionId'>;

/** The agent's own hook events this reads, already filtered to the main agent. */
export type AgentTurnEvent = 'prompt' | 'tool-start' | 'tool-end' | 'stop';

/** A hook event of the agent's own as the tracker reads it, or null for one it does not. */
export function agentTurnEventOf(event: Pick<SessionEvent, 'type' | 'detail' | 'subagentId'>): AgentTurnEvent | null {
  // A subagent's tool results and stops are the subagent's; only the agent's own carry a queued paste in.
  if (event.subagentId !== undefined) return null;
  // Kangentic's own stand-ins (PTY output read as a prompt, a silence or a matched prompt read as
  // idle) are no hook: one would count a turn the agent never started or ended.
  if (isSyntheticSessionEvent(event)) return null;
  switch (event.type) {
    case EventType.Prompt: return 'prompt';
    case EventType.ToolStart: return 'tool-start';
    case EventType.ToolEnd: return 'tool-end';
    // A permission prompt arrives as an idle too, and the turn goes on after the answer.
    case EventType.Idle: return event.detail === IdleReason.Permission ? null : 'stop';
    // An Esc and a final API failure end the turn in place of a Stop.
    case EventType.Interrupted:
    case EventType.TurnFailed: return 'stop';
    default: return null;
  }
}

export interface ArtifactAnswerTurnsDeps {
  /** Whether the session's agent takes a paste typed mid-turn at its next tool result (`pasteQueuesMidTurn`). */
  takesPasteAtToolResult: (sessionId: string) => boolean;
  /** The send's turn ended: the push every window hears. */
  ended: (event: ArtifactBuildEndedEvent) => void;
}

export interface ArtifactAnswerTurns {
  /** A send left for an agent. A later send for the same artifact replaces it. */
  noteSent(send: ArtifactAnswerSend): void;
  /** The send's paste is in the agent's input (its Enter went in). */
  noteLanded(send: SendIdentity): void;
  /** A paste of the session's held messages entered, carrying these held rows. */
  noteHeldLanded(sessionId: string, rowIds: readonly string[]): void;
  /** The send never reached the agent: nothing will answer it. */
  forgetSend(send: SendIdentity): void;
  /** One of the agent's own hook events, in the order main received them. */
  onAgentEvent(sessionId: string, event: AgentTurnEvent): void;
  /** The engine's turn end, which answers only for an agent that does not take a paste mid-turn. */
  onTurnEnded(sessionId: string): void;
  /** The session ended: what it was sent will never be answered by it, so each of its sends ends now. */
  onSessionGone(sessionId: string): void;
}

interface WaitingSend extends SendIdentity {
  /** Lands with the held-message paste that carries this row, never with `noteLanded`. */
  heldRowId: string | null;
  landed: boolean;
  /**
   * A turn of the agent's own that was running when the paste landed has not ended yet, so its
   * Stop may come before the paste is read. Cleared at that Stop.
   */
  unreadTurnRunning: boolean;
  /** Since landing: a tool of the agent's own ended, or a prompt began a turn. */
  workAfterLanding: boolean;
}

function sendKey(send: Pick<SendIdentity, 'projectId' | 'taskId' | 'artifactId'>): string {
  return `${send.projectId}:${send.taskId}:${send.artifactId}`;
}

export function createArtifactAnswerTurns(deps: ArtifactAnswerTurnsDeps): ArtifactAnswerTurns {
  const waiting = new Map<string, WaitingSend>();
  /** Sessions whose agent has a turn running: a prompt or a tool since its last Stop. */
  const turnRunning = new Set<string>();

  const sendsOf = (sessionId: string): WaitingSend[] => [...waiting.values()].filter((send) => send.sessionId === sessionId);
  const owned = (send: SendIdentity): WaitingSend | null => {
    const waitingSend = waiting.get(sendKey(send));
    return waitingSend && waitingSend.sessionId === send.sessionId ? waitingSend : null;
  };
  const land = (send: WaitingSend): void => {
    if (send.landed) return;
    send.landed = true;
    send.unreadTurnRunning = turnRunning.has(send.sessionId);
  };
  const end = (send: WaitingSend): void => {
    waiting.delete(sendKey(send));
    deps.ended({ projectId: send.projectId, taskId: send.taskId, artifactId: send.artifactId, sessionId: send.sessionId });
  };

  return {
    noteSent(send) {
      const key = sendKey(send);
      waiting.delete(key);
      waiting.set(key, {
        projectId: send.projectId, taskId: send.taskId, artifactId: send.artifactId, sessionId: send.sessionId,
        heldRowId: send.heldRowId ?? null,
        landed: false,
        unreadTurnRunning: false,
        workAfterLanding: false,
      });
    },

    noteLanded(send) {
      const waitingSend = owned(send);
      if (waitingSend && waitingSend.heldRowId === null) land(waitingSend);
    },

    noteHeldLanded(sessionId, rowIds) {
      for (const send of sendsOf(sessionId)) {
        if (send.heldRowId !== null && rowIds.includes(send.heldRowId)) land(send);
      }
    },

    forgetSend(send) {
      if (owned(send)) waiting.delete(sendKey(send));
    },

    onAgentEvent(sessionId, event) {
      // Every hook event of every session comes here: the sends are read only when one waits, but
      // `turnRunning` is kept for every session, since a send that lands later reads it.
      const sends = waiting.size > 0 ? sendsOf(sessionId) : [];
      if (sends.length > 0 && deps.takesPasteAtToolResult(sessionId)) {
        for (const send of sends) {
          if (!send.landed) continue;
          if (event === 'prompt' || event === 'tool-end') {
            send.workAfterLanding = true;
          } else if (event === 'stop') {
            if (!send.unreadTurnRunning || send.workAfterLanding) {
              end(send);
            } else {
              // That turn ended without reading the paste, and Claude runs it as the next one.
              send.unreadTurnRunning = false;
            }
          }
        }
      }
      if (event === 'stop') turnRunning.delete(sessionId);
      else turnRunning.add(sessionId);
    },

    onTurnEnded(sessionId) {
      if (deps.takesPasteAtToolResult(sessionId)) return;
      for (const send of sendsOf(sessionId)) {
        // The opening turn of an agent still starting ran before its held notes were pasted.
        if (send.heldRowId === null || send.landed) end(send);
      }
    },

    onSessionGone(sessionId) {
      // Told to every window, so none waits on its own copy of the session row to end the build.
      for (const send of sendsOf(sessionId)) end(send);
      turnRunning.delete(sessionId);
    },
  };
}

/** The tracker main runs, once `registerArtifactAnswerTurns` has wired it. */
let activeAnswerTurns: ArtifactAnswerTurns | null = null;

export function setActiveArtifactAnswerTurns(answerTurns: ArtifactAnswerTurns | null): void {
  activeAnswerTurns = answerTurns;
}

/** For the delivery: a send that went to an agent. A no-op before the wiring, as in unit tests. */
export function noteArtifactSent(send: ArtifactAnswerSend): void {
  activeAnswerTurns?.noteSent(send);
}

/** For the delivery: the send's paste is in the agent's input. */
export function noteArtifactLanded(send: SendIdentity): void {
  activeAnswerTurns?.noteLanded(send);
}

/** For the delivery: a send whose paste failed. */
export function forgetArtifactSend(send: SendIdentity): void {
  activeAnswerTurns?.forgetSend(send);
}
