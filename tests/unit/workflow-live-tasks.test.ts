/**
 * A Workflows row's live counts and Activity cell (#1407), read from each task's
 * own session rather than the column it sits in. A user loses the point of the
 * pill if a paused agent still draws a working dot, and the Activity cell's
 * point if it shows a working task while another has waited on them for hours.
 */

import { describe, expect, it } from 'vitest';
import type { Session } from '../../src/shared/types';
import { workflowLiveState, type WorkflowTaskSession } from '../../src/renderer/components/workflows/workflow-live-tasks';

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);

function session(id: string, status: Session['status'], suspendedBy: Session['suspendedBy'] = null): Session {
  return { id, taskId: `task-${id}`, status, suspendedBy } as Session;
}

function task(id: number, overrides: Partial<WorkflowTaskSession> = {}): WorkflowTaskSession {
  return { taskId: `task-${id}`, displayId: id, session: null, activity: null, reason: null, reasonStartedAt: null, reasonSettled: false, ...overrides };
}

describe('workflowLiveState', () => {
  it('counts working and waiting from live sessions, and nothing running for the rest', () => {
    const state = workflowLiveState({ total: 10, done: 3 }, [
      task(1, { session: session('a', 'running'), activity: 'thinking' }),
      task(2, { session: session('b', 'running'), activity: 'permission', reason: { kind: 'permission', since: NOW - 60_000 } }),
      task(3, { session: session('c', 'suspended', 'user'), activity: 'thinking' }),
      task(4, { session: session('d', 'queued') }),
      task(5),
    ], NOW);
    expect(state.counts).toEqual({ total: 10, done: 3, working: 1, needsYou: 1 });
    expect(state.live.map((live) => live.displayId)).toEqual([2, 1]);
  });

  it('puts the oldest wait first, then working tasks', () => {
    const state = workflowLiveState({ total: 3, done: 0 }, [
      task(7, { session: session('w', 'running'), activity: 'thinking' }),
      task(8, { session: session('new', 'running'), activity: 'idle', reason: { kind: 'idle', since: NOW - 60_000 } }),
      task(9, { session: session('old', 'running'), activity: 'permission', reason: { kind: 'permission', since: NOW - 3_600_000, waitKind: 'question' } }),
    ], NOW);
    expect(state.live.map((live) => [live.displayId, live.line.state])).toEqual([
      [9, 'needs-you'],
      [8, 'needs-you'],
      [7, 'working'],
    ]);
    expect(state.live[0].line.text).toBe('Asking you a question');
  });

  it('counts an agent ending its own call as working', () => {
    const state = workflowLiveState({ total: 1, done: 0 }, [
      task(1, { session: session('a', 'running'), activity: 'idle', reason: { kind: 'idle', since: NOW, inOwnCall: true } }),
    ], NOW);
    expect(state.counts).toMatchObject({ working: 1, needsYou: 0 });
  });
});
