/**
 * What a task shows while its Design agent works (#1457). Without these, a card whose agent
 * handed its brief to the Design agent says "your turn" while nothing is ready to review, or a
 * question from the task's own agent hides behind the Design agent's work.
 */
import { describe, expect, it } from 'vitest';
import { idleToastSubject, shownActivitySessionId, workingDesignAgentId } from '../../src/renderer/stores/session-store/design-agent-session';
import { cardTitleMark, titleRowMark } from '../../src/renderer/components/board/agent-wait';
import type { ActivityReason, ActivityState, Session } from '../../src/shared/types';

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: 'own', taskId: 'task-1', projectId: 'project-1', pid: 1, status: 'running', shell: 'bash', cwd: '/mock',
    startedAt: '2026-12-01T00:00:00.000Z', exitCode: null, resuming: false, transient: false, ...overrides,
  };
}

const DESIGN = session({ id: 'design', taskId: 'made-up', transient: true, designAgentFor: 'task-1' });
const STOPPED: ActivityReason = { kind: 'idle', since: 1, stopped: true };

function state(
  activity: Record<string, ActivityState>,
  sessions: Session[] = [session(), DESIGN],
  reasons: Record<string, ActivityReason> = {},
) {
  return { sessions, sessionActivity: activity, sessionActivityReason: reasons };
}

describe('the session a task shows', () => {
  it('is the Design agent once the task\'s agent ended its turn', () => {
    expect(shownActivitySessionId(state({ own: 'idle', design: 'thinking' }), 'task-1', 'own')).toBe('design');
  });

  it('is the task\'s own while it works, asks something, or the Design agent has stopped', () => {
    expect(shownActivitySessionId(state({ own: 'thinking', design: 'thinking' }), 'task-1', 'own')).toBe('own');
    expect(shownActivitySessionId(state({ own: 'permission', design: 'thinking' }), 'task-1', 'own')).toBe('own');
    expect(shownActivitySessionId(state({ own: 'idle', design: 'idle' }), 'task-1', 'own')).toBe('own');
    expect(shownActivitySessionId(state({ own: 'idle', design: 'permission' }), 'task-1', 'own')).toBe('own');
  });

  it('ignores another task\'s Design agent and one that ended', () => {
    expect(workingDesignAgentId(state({ design: 'thinking' }), 'task-2')).toBeNull();
    const ended = [session(), { ...DESIGN, status: 'exited' as const }];
    expect(workingDesignAgentId(state({ design: 'thinking' }, ended), 'task-1')).toBeNull();
  });
});

describe('the card\'s title mark with no session of its own running', () => {
  const paused = { kind: 'suspended' as const };

  it('shows the Design agent at work, over a stalled task\'s pennant too', () => {
    const row = titleRowMark(paused, undefined, true);
    expect(row).toMatchObject({ mark: 'agent-working', isThinking: true, isIdle: false, toneClass: 'text-active' });
    const card = cardTitleMark(paused, true, { shown: row.isThinking, mark: row.mark, reason: undefined });
    expect(card).toMatchObject({ shown: true, mark: 'agent-working' });
  });

  it('shows no mark, or the pennant of a stall, once the Design agent stops', () => {
    const row = titleRowMark(paused, undefined, false);
    expect(row.isThinking || row.isIdle).toBe(false);
    const quiet = { shown: false, mark: row.mark, reason: undefined };
    expect(cardTitleMark(paused, false, quiet).shown).toBe(false);
    expect(cardTitleMark(paused, true, quiet)).toMatchObject({ shown: true, mark: 'agent-stopped' });
  });
});

describe('whom an idle toast is about', () => {
  it('is nobody while the Design agent works, then the task\'s agent when it stops', () => {
    const working = state({ own: 'idle', design: 'thinking' }, undefined, { own: STOPPED });
    expect(idleToastSubject(working, 'own', 'idle', STOPPED)).toBeNull();

    const stopped = state({ own: 'idle', design: 'idle' }, undefined, { own: STOPPED });
    expect(idleToastSubject(stopped, 'design', 'idle', undefined)).toMatchObject({
      session: { id: 'own' }, state: 'idle', reason: STOPPED,
    });
  });

  it('is nobody when the Design agent starts a turn or reports on one', () => {
    const working = state({ own: 'idle', design: 'thinking' }, undefined, { own: STOPPED });
    expect(idleToastSubject(working, 'design', 'thinking', undefined)).toBeNull();
  });

  it('is nobody when the Design agent stops and the task\'s agent is at a prompt, which toasted by itself', () => {
    expect(idleToastSubject(state({ own: 'permission', design: 'idle' }), 'design', 'idle', undefined)).toBeNull();
  });

  it('is nobody when the Design agent stops and the task\'s agent works or is paused', () => {
    expect(idleToastSubject(state({ own: 'thinking', design: 'idle' }), 'design', 'idle', undefined)).toBeNull();
    const paused = [session({ status: 'suspended' }), DESIGN];
    expect(idleToastSubject(state({ own: 'idle', design: 'idle' }, paused), 'design', 'idle', undefined)).toBeNull();
  });

  it('is the task\'s agent at a prompt, whoever else works', () => {
    const asking = state({ own: 'permission', design: 'thinking' });
    expect(idleToastSubject(asking, 'own', 'permission', undefined)).toMatchObject({ session: { id: 'own' }, state: 'permission' });
  });
});
