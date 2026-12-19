/**
 * `isOwnersCall`: whether an MCP call is the owner's, decided from the calling session and never
 * from anything the agent passed. It gates `kangentic_resume_task` (an agent may resume a paused
 * task only at the owner's request) and `kangentic_move_task`'s `ownerRequested`. If a Command
 * Terminal or an outside client reads as not the owner's, the owner's own ask is refused. If a
 * task agent's own turn reads as the owner's, an agent resumes tasks on its own.
 *
 * The transcript read is pinned in owner-turn.test.ts, so it is a stub here.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const turnStartedByOwnerSpy = vi.hoisted(() => vi.fn((..._args: unknown[]) => Promise.resolve(false)));
vi.mock('../../src/main/automations/turn-end/owner-turn', () => ({
  turnStartedByOwner: turnStartedByOwnerSpy,
}));

import { isOwnersCall, type OwnersCallSessions } from '../../src/main/automations/turn-end/owners-call';

function sessionsWith(session: Record<string, unknown> | undefined): OwnersCallSessions {
  return {
    getSession: vi.fn(() => (session === undefined ? undefined : { projectId: 'project-a', ...session })),
    currentTurnAnchor: vi.fn(() => null),
  };
}

beforeEach(() => {
  turnStartedByOwnerSpy.mockReset();
  turnStartedByOwnerSpy.mockResolvedValue(false);
});

describe('isOwnersCall', () => {
  it('is the owner\'s when no session made the call, without reading a turn', async () => {
    const sessions = sessionsWith(undefined);

    expect(await isOwnersCall(sessions, undefined)).toBe(true);
    expect(sessions.getSession).not.toHaveBeenCalled();
    expect(turnStartedByOwnerSpy).not.toHaveBeenCalled();
  });

  it('is the owner\'s when a Command Terminal made the call, without reading a turn', async () => {
    const sessions = sessionsWith({ id: 'session-terminal', transient: true, workflowId: null });

    expect(await isOwnersCall(sessions, 'session-terminal')).toBe(true);
    expect(turnStartedByOwnerSpy).not.toHaveBeenCalled();
  });

  it('reads the turn for a task agent and follows its answer', async () => {
    const sessions = sessionsWith({ id: 'session-task', taskId: 'task-1' });

    turnStartedByOwnerSpy.mockResolvedValueOnce(true);
    expect(await isOwnersCall(sessions, 'session-task')).toBe(true);
    expect(turnStartedByOwnerSpy).toHaveBeenCalledWith(sessions, 'session-task');

    turnStartedByOwnerSpy.mockResolvedValueOnce(false);
    expect(await isOwnersCall(sessions, 'session-task')).toBe(false);
  });

  it.each([
    ['a workflow agent', { transient: true, workflowId: 'workflow-1' }],
    ['a shell pane', { transient: true, shellFor: { kind: 'task', taskId: 'task-1' } }],
    ['a Design agent', { transient: true, designAgentFor: 'task-1' }],
  ])('reads the turn for %s, since it is transient but no Command Terminal', async (_label, fields) => {
    const sessions = sessionsWith({ id: 'session-other', ...fields });

    expect(await isOwnersCall(sessions, 'session-other')).toBe(false);
    expect(turnStartedByOwnerSpy).toHaveBeenCalledWith(sessions, 'session-other');
  });

  it('reads the turn when the caller session is no longer registered', async () => {
    const sessions = sessionsWith(undefined);

    expect(await isOwnersCall(sessions, 'session-gone')).toBe(false);
    expect(turnStartedByOwnerSpy).toHaveBeenCalledWith(sessions, 'session-gone');
  });
});
