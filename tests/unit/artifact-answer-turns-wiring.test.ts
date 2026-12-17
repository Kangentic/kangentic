/**
 * `registerArtifactAnswerTurns` (artifact-answer-turns-wiring.ts) connects the answer tracker to the
 * app: the agent's hook events, the engine's turn ends, a held-message paste, a session's end, and the
 * push that tells every window a send's turn ended (#1482). The tracker's own rules are pinned in
 * artifact-answer-turns.test.ts. What an owner loses if this wiring goes: a "building" state in the
 * Artifacts view that never ends, or ends at a turn that never read the notes.
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const wiring = vi.hoisted(() => ({
  broadcasts: [] as Array<{ mainWindow: unknown; channel: string; payload: unknown }>,
  heldListeners: [] as Array<(sessionId: string, rowIds: readonly string[]) => void>,
}));
vi.mock('../../src/main/pop-out/window-broadcast', () => ({
  broadcast: (mainWindow: unknown, channel: string, payload: unknown) => { wiring.broadcasts.push({ mainWindow, channel, payload }); },
}));
vi.mock('../../src/main/held-messages/held-messages', () => ({
  onHeldPasteEntered: (listener: (sessionId: string, rowIds: readonly string[]) => void) => {
    wiring.heldListeners.push(listener);
    return () => undefined;
  },
}));

import { IPC } from '../../src/shared/ipc-channels';
import { EventType, IdleReason, type SessionEvent } from '../../src/shared/types';
import { registerArtifactAnswerTurns } from '../../src/main/artifacts/local/artifact-answer-turns-wiring';
import { noteArtifactLanded, noteArtifactSent, setActiveArtifactAnswerTurns } from '../../src/main/artifacts/local/artifact-answer-turns';
import type { IpcContext } from '../../src/main/ipc/ipc-context';

const MAIN_WINDOW = { name: 'main-window' };
const SESSION_ID = 'session-design';
const send = { projectId: 'project-1', taskId: 'task-1', artifactId: 'artifact-1', sessionId: SESSION_ID };
const ended = { channel: IPC.ARTIFACTS_BUILD_ENDED, payload: send };

function sessionEvent(type: SessionEvent['type'], extra: Partial<SessionEvent> = {}): SessionEvent {
  return { ts: 1, type, ...extra };
}

/** The session manager's event surface the wiring listens on, and the one answer it asks. */
function rig(takesPasteAtToolResult: boolean) {
  const sessionManager = Object.assign(new EventEmitter(), {
    pasteQueuesMidTurn: vi.fn(() => takesPasteAtToolResult),
  });
  registerArtifactAnswerTurns({ sessionManager, mainWindow: MAIN_WINDOW } as unknown as IpcContext);
  return sessionManager;
}

const pushes = () => wiring.broadcasts.map(({ channel, payload }) => ({ channel, payload }));

beforeEach(() => {
  wiring.broadcasts.length = 0;
  wiring.heldListeners.length = 0;
});
afterEach(() => { setActiveArtifactAnswerTurns(null); });

describe('an agent that takes a paste at its next tool result', () => {
  it('ends the build at the first Stop after the paste landed, with one push naming the send', () => {
    const sessionManager = rig(true);
    noteArtifactSent(send);
    noteArtifactLanded(send);

    sessionManager.emit('event', SESSION_ID, sessionEvent(EventType.Prompt));
    sessionManager.emit('event', SESSION_ID, sessionEvent(EventType.ToolEnd));
    expect(wiring.broadcasts).toEqual([]);

    sessionManager.emit('event', SESSION_ID, sessionEvent(EventType.Idle));

    expect(pushes()).toEqual([ended]);
    expect(wiring.broadcasts[0].mainWindow).toBe(MAIN_WINDOW);
    expect(sessionManager.pasteQueuesMidTurn).toHaveBeenCalledWith(SESSION_ID);
  });

  it('leaves the build running at the engine\'s turn ends, which only an agent without that behavior answers by', () => {
    const sessionManager = rig(true);
    noteArtifactSent(send);
    noteArtifactLanded(send);

    sessionManager.emit('turn-ended', { sessionId: SESSION_ID });
    sessionManager.emit('transient-turn-ended', { sessionId: SESSION_ID });

    expect(wiring.broadcasts).toEqual([]);
  });

  it('reads a permission prompt and a subagent\'s Stop as no Stop of the agent\'s own', () => {
    const sessionManager = rig(true);
    noteArtifactSent(send);
    noteArtifactLanded(send);

    sessionManager.emit('event', SESSION_ID, sessionEvent(EventType.Idle, { detail: IdleReason.Permission }));
    sessionManager.emit('event', SESSION_ID, sessionEvent(EventType.Idle, { subagentId: 'subagent-1' }));
    expect(wiring.broadcasts).toEqual([]);

    sessionManager.emit('event', SESSION_ID, sessionEvent(EventType.Idle));
    expect(pushes()).toEqual([ended]);
  });

  it('lands a held send with the held-message paste that carries its row, and ends it at the next Stop', () => {
    const sessionManager = rig(true);
    noteArtifactSent({ ...send, heldRowId: 'held-row-1' });
    expect(wiring.heldListeners).toHaveLength(1);

    // The agent's opening turn ends before the notes were pasted: no answer yet.
    sessionManager.emit('event', SESSION_ID, sessionEvent(EventType.Idle));
    expect(wiring.broadcasts).toEqual([]);

    wiring.heldListeners[0](SESSION_ID, ['held-row-1']);
    sessionManager.emit('event', SESSION_ID, sessionEvent(EventType.Idle));

    expect(pushes()).toEqual([ended]);
  });
});

describe('an agent that does not take a paste mid-turn', () => {
  it.each(['transient-turn-ended', 'turn-ended'])('ends the build at the engine\'s %s event', (eventName) => {
    const sessionManager = rig(false);
    noteArtifactSent(send);
    noteArtifactLanded(send);

    sessionManager.emit(eventName, { sessionId: SESSION_ID });

    expect(pushes()).toEqual([ended]);
  });

  it('ignores its hook events, which a Stop of an agent that queues a paste would answer by', () => {
    const sessionManager = rig(false);
    noteArtifactSent(send);
    noteArtifactLanded(send);

    sessionManager.emit('event', SESSION_ID, sessionEvent(EventType.Idle));

    expect(wiring.broadcasts).toEqual([]);
  });
});

describe('a session that ends while a send waits', () => {
  it.each(['exit', 'session-removed'])('ends the send at the session\'s %s', (eventName) => {
    const sessionManager = rig(true);
    noteArtifactSent(send);

    sessionManager.emit(eventName, SESSION_ID);

    expect(pushes()).toEqual([ended]);
  });

  it('leaves another session\'s send alone', () => {
    const sessionManager = rig(true);
    noteArtifactSent(send);

    sessionManager.emit('exit', 'some-other-session');

    expect(wiring.broadcasts).toEqual([]);
  });
});
