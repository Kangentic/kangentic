/**
 * Which turn end answers what the Artifacts view sent (`artifact-answer-turns.ts`).
 *
 * The first two cases are the two sends of one Design agent session on kangentic.com
 * #188 (UTC 2026-12-17), read off its transcript. At 04:45:48.671 the notes went in
 * while the turn wrote its final text: no tool ran after, the turn stopped, and Claude
 * ran the notes as the next turn. At 04:50:03 the notes went in between tool calls and
 * the tool result at 04:50:11 carried them into the running turn. A user loses the
 * "turn ended without saving" line shown while the agent still works (the first) and a
 * build that never ends (the second).
 */

import { describe, expect, it, vi } from 'vitest';
import { agentTurnEventOf, createArtifactAnswerTurns, type ArtifactAnswerTurnsDeps } from '../../src/main/artifacts/local/artifact-answer-turns';
import { EventType, IdleReason, PromptReason, type ArtifactBuildEndedEvent } from '../../src/shared/types';

const SEND = { projectId: 'project-1', taskId: 'task-1', artifactId: 'artifact-1', sessionId: 'design-session' };
const ENDED: ArtifactBuildEndedEvent = { ...SEND };

function tracker(takesPasteAtToolResult = true) {
  const ended = vi.fn<(event: ArtifactBuildEndedEvent) => void>();
  const deps: ArtifactAnswerTurnsDeps = { takesPasteAtToolResult: () => takesPasteAtToolResult, ended };
  return { answerTurns: createArtifactAnswerTurns(deps), ended };
}

describe('artifact answer turns', () => {
  it('skips the Stop of a turn that was running at landing and ran no tool after (04:45)', () => {
    const { answerTurns, ended } = tracker();
    answerTurns.onAgentEvent(SEND.sessionId, 'prompt');
    answerTurns.onAgentEvent(SEND.sessionId, 'tool-start');
    answerTurns.onAgentEvent(SEND.sessionId, 'tool-end');
    answerTurns.noteSent(SEND);
    answerTurns.noteLanded(SEND);
    answerTurns.onAgentEvent(SEND.sessionId, 'stop');
    expect(ended).not.toHaveBeenCalled();

    // Claude ran the notes as the next turn, which saved v8 and stopped.
    answerTurns.onAgentEvent(SEND.sessionId, 'tool-start');
    answerTurns.onAgentEvent(SEND.sessionId, 'tool-end');
    answerTurns.onAgentEvent(SEND.sessionId, 'stop');
    expect(ended).toHaveBeenCalledExactlyOnceWith(ENDED);
  });

  it('ends at a text-only next turn that fires no prompt hook and runs no tool', () => {
    const { answerTurns, ended } = tracker();
    answerTurns.onAgentEvent(SEND.sessionId, 'prompt');
    answerTurns.noteSent(SEND);
    answerTurns.noteLanded(SEND);
    answerTurns.onAgentEvent(SEND.sessionId, 'stop');
    expect(ended).not.toHaveBeenCalled();
    // The dequeued turn answered with a question: its Stop is all the agent reports.
    answerTurns.onAgentEvent(SEND.sessionId, 'stop');
    expect(ended).toHaveBeenCalledExactlyOnceWith(ENDED);
  });

  it('ends at the running turn whose tool result took the notes in (04:50)', () => {
    const { answerTurns, ended } = tracker();
    answerTurns.onAgentEvent(SEND.sessionId, 'prompt');
    answerTurns.onAgentEvent(SEND.sessionId, 'tool-start');
    answerTurns.noteSent(SEND);
    answerTurns.noteLanded(SEND);
    answerTurns.onAgentEvent(SEND.sessionId, 'tool-end');
    answerTurns.onAgentEvent(SEND.sessionId, 'stop');
    expect(ended).toHaveBeenCalledExactlyOnceWith(ENDED);
  });

  it('counts no tool that ended while the paste was still being typed', () => {
    const { answerTurns, ended } = tracker();
    answerTurns.onAgentEvent(SEND.sessionId, 'prompt');
    answerTurns.noteSent(SEND);
    answerTurns.onAgentEvent(SEND.sessionId, 'tool-end');
    answerTurns.noteLanded(SEND);
    answerTurns.onAgentEvent(SEND.sessionId, 'stop');
    expect(ended).not.toHaveBeenCalled();
  });

  it('ends at the first Stop when the notes reached an idle agent', () => {
    const { answerTurns, ended } = tracker();
    answerTurns.onAgentEvent(SEND.sessionId, 'prompt');
    answerTurns.onAgentEvent(SEND.sessionId, 'stop');
    answerTurns.noteSent(SEND);
    answerTurns.noteLanded(SEND);
    answerTurns.onAgentEvent(SEND.sessionId, 'prompt');
    answerTurns.onAgentEvent(SEND.sessionId, 'stop');
    expect(ended).toHaveBeenCalledExactlyOnceWith(ENDED);
  });

  it('waits past a Stop whose hook arrived just after the Enter for a turn that ended before it', () => {
    const { answerTurns, ended } = tracker();
    answerTurns.onAgentEvent(SEND.sessionId, 'prompt');
    answerTurns.noteSent(SEND);
    answerTurns.noteLanded(SEND);
    answerTurns.onAgentEvent(SEND.sessionId, 'stop');
    // The paste met an idle agent, which began a turn for it.
    answerTurns.onAgentEvent(SEND.sessionId, 'prompt');
    expect(ended).not.toHaveBeenCalled();
    answerTurns.onAgentEvent(SEND.sessionId, 'stop');
    expect(ended).toHaveBeenCalledExactlyOnceWith(ENDED);
  });

  it('answers a held send at the turn its hand-over paste began, never the opening turn', () => {
    const { answerTurns, ended } = tracker();
    // Notes sent while the agent was still starting, before its opening prompt went in.
    answerTurns.noteSent({ ...SEND, heldRowId: 'row-notes' });
    answerTurns.onAgentEvent(SEND.sessionId, 'prompt');
    answerTurns.onAgentEvent(SEND.sessionId, 'tool-end');
    answerTurns.onAgentEvent(SEND.sessionId, 'stop');
    // A paste of the delivery's own would not land a held send either.
    answerTurns.noteLanded(SEND);
    // A message held earlier went out first, in a paste of its own that does not carry the notes.
    answerTurns.noteHeldLanded(SEND.sessionId, ['row-earlier']);
    answerTurns.onAgentEvent(SEND.sessionId, 'prompt');
    answerTurns.onAgentEvent(SEND.sessionId, 'stop');
    expect(ended).not.toHaveBeenCalled();

    // The paste that carries the notes' row.
    answerTurns.noteHeldLanded(SEND.sessionId, ['row-notes']);
    answerTurns.onAgentEvent(SEND.sessionId, 'prompt');
    answerTurns.onAgentEvent(SEND.sessionId, 'stop');
    expect(ended).toHaveBeenCalledExactlyOnceWith(ENDED);
  });

  it('ends no held send at an engine turn end before its paste, for an agent that takes no paste mid-turn', () => {
    const { answerTurns, ended } = tracker(false);
    answerTurns.noteSent({ ...SEND, heldRowId: 'row-notes' });
    answerTurns.onTurnEnded(SEND.sessionId);
    expect(ended).not.toHaveBeenCalled();
    answerTurns.noteHeldLanded(SEND.sessionId, ['row-earlier', 'row-notes']);
    answerTurns.onTurnEnded(SEND.sessionId);
    expect(ended).toHaveBeenCalledExactlyOnceWith(ENDED);
  });

  it('reads only the engine turn end for an agent that has not said how it takes a paste mid-turn', () => {
    const { answerTurns, ended } = tracker(false);
    answerTurns.onAgentEvent(SEND.sessionId, 'prompt');
    answerTurns.noteSent(SEND);
    answerTurns.noteLanded(SEND);
    answerTurns.onAgentEvent(SEND.sessionId, 'stop');
    expect(ended).not.toHaveBeenCalled();
    answerTurns.onTurnEnded(SEND.sessionId);
    expect(ended).toHaveBeenCalledExactlyOnceWith(ENDED);
  });

  it('ignores the engine turn end for an agent that takes a paste mid-turn', () => {
    const { answerTurns, ended } = tracker();
    answerTurns.onAgentEvent(SEND.sessionId, 'prompt');
    answerTurns.noteSent(SEND);
    answerTurns.noteLanded(SEND);
    answerTurns.onTurnEnded(SEND.sessionId);
    expect(ended).not.toHaveBeenCalled();
  });

  it('answers only the newest send for an artifact, and nothing for another session', () => {
    const { answerTurns, ended } = tracker();
    answerTurns.noteSent(SEND);
    answerTurns.noteLanded(SEND);
    answerTurns.noteSent(SEND);
    // The second send has not landed yet, so this Stop is not its answer.
    answerTurns.onAgentEvent(SEND.sessionId, 'stop');
    answerTurns.onAgentEvent('other-session', 'stop');
    expect(ended).not.toHaveBeenCalled();
    answerTurns.noteLanded(SEND);
    answerTurns.onAgentEvent(SEND.sessionId, 'stop');
    expect(ended).toHaveBeenCalledExactlyOnceWith(ENDED);
  });

  it('forgets a send whose paste failed', () => {
    const { answerTurns, ended } = tracker();
    answerTurns.noteSent(SEND);
    answerTurns.noteLanded(SEND);
    answerTurns.forgetSend(SEND);
    answerTurns.onAgentEvent(SEND.sessionId, 'stop');
    expect(ended).not.toHaveBeenCalled();
  });

  it('ends the sends of a session that ended, once, landed or not', () => {
    const { answerTurns, ended } = tracker();
    answerTurns.noteSent(SEND);
    answerTurns.noteSent({ ...SEND, artifactId: 'artifact-2', heldRowId: 'row-notes' });
    answerTurns.noteLanded(SEND);
    answerTurns.onSessionGone(SEND.sessionId);
    expect(ended).toHaveBeenCalledTimes(2);
    expect(ended).toHaveBeenCalledWith(ENDED);
    expect(ended).toHaveBeenCalledWith({ ...ENDED, artifactId: 'artifact-2' });
    answerTurns.onAgentEvent(SEND.sessionId, 'stop');
    answerTurns.onSessionGone(SEND.sessionId);
    expect(ended).toHaveBeenCalledTimes(2);
  });

  it('keeps reading turns for a session while no send waits', () => {
    const { answerTurns, ended } = tracker();
    // The turn starts with nothing waiting; a send that lands during it must still see it running.
    answerTurns.onAgentEvent(SEND.sessionId, 'prompt');
    answerTurns.noteSent(SEND);
    answerTurns.noteLanded(SEND);
    answerTurns.onAgentEvent(SEND.sessionId, 'stop');
    expect(ended).not.toHaveBeenCalled();
  });
});

describe('agentTurnEventOf', () => {
  it('reads the agent own hooks and drops what would count a turn it never ran', () => {
    expect(agentTurnEventOf({ type: EventType.Prompt })).toBe('prompt');
    expect(agentTurnEventOf({ type: EventType.ToolEnd })).toBe('tool-end');
    expect(agentTurnEventOf({ type: EventType.Idle })).toBe('stop');
    expect(agentTurnEventOf({ type: EventType.Interrupted })).toBe('stop');
    expect(agentTurnEventOf({ type: EventType.TurnFailed })).toBe('stop');
    // PTY output standing in for a prompt, and the tracker's own idles: a Prompt here would
    // count work after the paste and bring back the 04:45 line; an Idle would be a second Stop.
    expect(agentTurnEventOf({ type: EventType.Prompt, detail: PromptReason.PtyActivity })).toBeNull();
    expect(agentTurnEventOf({ type: EventType.Idle, detail: IdleReason.Silence })).toBeNull();
    expect(agentTurnEventOf({ type: EventType.Idle, detail: IdleReason.Timeout })).toBeNull();
    expect(agentTurnEventOf({ type: EventType.Idle, detail: IdleReason.Prompt })).toBeNull();
    // A permission prompt pauses the turn; a subagent's stop is the subagent's.
    expect(agentTurnEventOf({ type: EventType.Idle, detail: IdleReason.Permission })).toBeNull();
    expect(agentTurnEventOf({ type: EventType.ToolEnd, subagentId: 'agent-1' })).toBeNull();
  });
});
