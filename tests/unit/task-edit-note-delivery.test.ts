/**
 * How a note about another agent's edit reaches the task's agent (#1501), and the agent state the
 * task reads print.
 *
 * What an owner loses if these go: a note pasted into an agent mid-turn, a note lost because the
 * paste never landed, a paused agent that resumes and plans from the old description (a resume
 * never sends it again), or a note held for a task whose first agent reads the description anyway.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

const { mockPaste, mockHold, laneRoles, latestRecords } = vi.hoisted(() => ({
  mockPaste: vi.fn(),
  mockHold: vi.fn(),
  laneRoles: new Map<string, string | null>(),
  latestRecords: new Map<string, Record<string, unknown>>(),
}));

vi.mock('../../src/main/db/database', () => ({ getProjectDb: vi.fn(() => ({})) }));
vi.mock('../../src/main/db/repositories/swimlane-repository', () => ({
  SwimlaneRepository: class {
    getById(id: string) {
      return laneRoles.has(id) ? { id, role: laneRoles.get(id) } : undefined;
    }
  },
}));
vi.mock('../../src/main/db/repositories/session-repository', () => ({
  SessionRepository: class {
    getLatestForTask(taskId: string) {
      return latestRecords.get(taskId);
    }
  },
}));
vi.mock('../../src/main/automations/turn-end/agent-message-delivery', () => ({ pasteAgentMessageInBackground: mockPaste }));
vi.mock('../../src/main/held-messages/held-messages', () => ({ holdTaskMessage: mockHold }));

import { deliverTaskEditNote, taskAgentState } from '../../src/main/held-messages/task-edit-note-delivery';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { Task } from '../../src/shared/types';

interface LiveSession { id: string; status: string }

function makeContext(live: LiveSession | undefined, options: { writable?: boolean; startPending?: boolean } = {}): IpcContext {
  return {
    sessionManager: {
      findLiveSessionByTaskId: vi.fn(() => live),
      isWritable: vi.fn(() => options.writable ?? true),
      agentStartPending: vi.fn(() => options.startPending ?? false),
    },
  } as unknown as IpcContext;
}

const TASK = { id: 'task-1', display_id: 12, swimlane_id: 'lane-design', archived_at: null } as unknown as Task;
const RESUMABLE = { id: 'record-1', task_id: 'task-1', status: 'suspended', agent_session_id: 'claude-1', session_type: 'claude_agent' };

beforeEach(() => {
  vi.clearAllMocks();
  laneRoles.clear();
  latestRecords.clear();
  laneRoles.set('lane-design', null);
  laneRoles.set('lane-todo', 'todo');
  laneRoles.set('lane-done', 'done');
  mockHold.mockReturnValue({ status: 'held', displayId: 12, rowId: 'held-1' });
});

describe('taskAgentState', () => {
  it('reads a live, writable agent as running, from the registry and never the task row', () => {
    expect(taskAgentState(makeContext({ id: 's1', status: 'running' }), 'p1', TASK)).toBe('running');
  });

  it('reads a live session that cannot take input yet, or whose agent has not shown it started, as starting', () => {
    expect(taskAgentState(makeContext({ id: 's1', status: 'running' }, { writable: false }), 'p1', TASK)).toBe('starting');
    expect(taskAgentState(makeContext({ id: 's1', status: 'running' }, { startPending: true }), 'p1', TASK)).toBe('starting');
  });

  it('reads a queued session as queued, live or recorded', () => {
    expect(taskAgentState(makeContext({ id: 's1', status: 'queued' }), 'p1', TASK)).toBe('queued');
    latestRecords.set('task-1', { ...RESUMABLE, status: 'queued' });
    expect(taskAgentState(makeContext(undefined), 'p1', TASK)).toBe('queued');
  });

  it('reads a conversation a later start resumes as suspended', () => {
    latestRecords.set('task-1', RESUMABLE);
    expect(taskAgentState(makeContext(undefined), 'p1', TASK)).toBe('suspended');
  });

  it('reads none for a task that never ran an agent, and for To Do, Done and archived tasks', () => {
    expect(taskAgentState(makeContext(undefined), 'p1', TASK)).toBe('none');
    latestRecords.set('task-1', RESUMABLE);
    expect(taskAgentState(makeContext(undefined), 'p1', { ...TASK, swimlane_id: 'lane-todo' })).toBe('none');
    expect(taskAgentState(makeContext(undefined), 'p1', { ...TASK, swimlane_id: 'lane-done' })).toBe('none');
    expect(taskAgentState(makeContext(undefined), 'p1', { ...TASK, archived_at: '2026-12-18T00:00:00.000Z' })).toBe('none');
  });
});

describe('deliverTaskEditNote', () => {
  it('pastes into a running agent after its turn, and holds the note when the text never reached it', () => {
    const state = deliverTaskEditNote(makeContext({ id: 's1', status: 'running' }), 'p1', TASK, 'Re-read your task.');

    expect(state).toBe('running');
    expect(mockPaste).toHaveBeenCalledOnce();
    const input = mockPaste.mock.calls[0][1] as { taskId: string; sessionId: string; message: string; onOutcome: (report: Record<string, unknown>) => void };
    expect(input).toMatchObject({ taskId: 'task-1', sessionId: 's1', message: 'Re-read your task.' });
    expect(mockHold).not.toHaveBeenCalled();

    input.onOutcome({ outcome: 'confirmed' });
    input.onOutcome({ outcome: 'unconfirmed' });
    expect(mockHold).not.toHaveBeenCalled();

    input.onOutcome({ outcome: 'failed', textReachedAgent: false });
    expect(mockHold).toHaveBeenCalledWith(expect.anything(), { projectId: 'p1', taskId: 'task-1', message: 'Re-read your task.' });
  });

  it.each([
    ['suspended', undefined, RESUMABLE],
    ['queued', { id: 's1', status: 'queued' }, undefined],
    ['starting', { id: 's1', status: 'running' }, undefined],
  ])('holds the note for a %s agent\'s next start, naming no session', (expected, live, record) => {
    if (record) latestRecords.set('task-1', record);
    const context = makeContext(live as LiveSession | undefined, { writable: expected !== 'starting' });

    expect(deliverTaskEditNote(context, 'p1', TASK, 'Re-read your task.')).toBe(expected);
    expect(mockPaste).not.toHaveBeenCalled();
    expect(mockHold).toHaveBeenCalledWith(context, { projectId: 'p1', taskId: 'task-1', message: 'Re-read your task.' });
  });

  it('still returns the routed state and warns when the hold is refused', () => {
    latestRecords.set('task-1', RESUMABLE);
    mockHold.mockReturnValue({ status: 'refused', error: 'x' });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      expect(deliverTaskEditNote(makeContext(undefined), 'p1', TASK, 'Re-read your task.')).toBe('suspended');
      expect(warn).toHaveBeenCalledOnce();
      expect(String(warn.mock.calls[0][0])).toContain('#12');
    } finally {
      warn.mockRestore();
    }
  });

  it('sends nothing to a task whose agent never started', () => {
    expect(deliverTaskEditNote(makeContext(undefined), 'p1', TASK, 'Re-read your task.')).toBe('none');
    expect(mockPaste).not.toHaveBeenCalled();
    expect(mockHold).not.toHaveBeenCalled();
  });
});
