/**
 * taskSendTarget (src/main/held-messages/send-target.ts): whether a message a person sends to a task's
 * agent is pasted or held. A shell takes input seconds before the agent in it does, and text pasted in
 * that window is lost, so a session whose agent has not started is held for. What a sender loses if this
 * goes wrong: a message that vanishes into a shell, or a "sent" answer for one that is only held.
 */
import { describe, it, expect } from 'vitest';
import { taskSendTarget } from '../../src/main/held-messages/send-target';
import type { IpcContext } from '../../src/main/ipc/ipc-context';

function contextWith(live: { writable: boolean; starting: boolean } | null): IpcContext {
  return {
    sessionManager: {
      findLiveSessionByTaskId: () => (live ? { id: 'session-1' } : undefined),
      isWritable: () => live?.writable === true,
      agentStartPending: () => live?.starting === true,
    },
  } as unknown as IpcContext;
}

describe('taskSendTarget', () => {
  it.each([
    ['no live session', null, { kind: 'hold', sessionId: undefined, outcome: 'held' }],
    ['a live session that cannot take a paste', { writable: false, starting: false }, { kind: 'hold', sessionId: 'session-1', outcome: 'held' }],
    ['a writable session whose agent is still starting', { writable: true, starting: true }, { kind: 'hold', sessionId: 'session-1', outcome: 'sent' }],
    ['a writable session whose agent has started', { writable: true, starting: false }, { kind: 'paste', sessionId: 'session-1' }],
  ])('answers for %s', (_case, live, expected) => {
    expect(taskSendTarget(contextWith(live), 'task-1')).toStrictEqual(expected);
  });
});
