/**
 * The counts a left panel row shows (#1075): which agents a board, a project or
 * a folded group counts, and when the paused count gives up its place.
 *
 * Tier: Unit (vitest, no browser, no Electron).
 */
import { describe, it, expect } from 'vitest';
import type { ActivityState, Session } from '../../src/shared/types';
import {
  countRunningAgents,
  pausedCountFits,
  rollUpCommandTerminals,
} from '../../src/renderer/components/sidebar/project-sidebar/sidebar-counts';

function makeSession(id: string, overrides: Partial<Session> = {}): Session {
  return {
    id,
    taskId: `task-${id}`,
    projectId: 'project-a',
    pid: 1000,
    status: 'running',
    shell: 'bash',
    cwd: '/tmp',
    startedAt: '2026-12-30T00:00:00.000Z',
    exitCode: null,
    resuming: false,
    transient: false,
    ...overrides,
  };
}

const terminal = (id: string, projectId: string) => makeSession(id, { taskId: '', projectId, transient: true, commandTerminalSlot: 'slot-1' });

function storeOf(sessions: Session[], sessionActivity: Record<string, ActivityState>) {
  return { sessions, sessionActivity };
}

describe('countRunningAgents', () => {
  const store = storeOf(
    [
      makeSession('works'),
      makeSession('waits'),
      makeSession('asks'),
      makeSession('paused', { status: 'suspended' }),
      makeSession('elsewhere', { projectId: 'project-b' }),
      terminal('shell', 'project-a'),
    ],
    { works: 'thinking', waits: 'idle', asks: 'permission', elsewhere: 'thinking', shell: 'thinking' },
  );

  it('splits the running agents it is asked for, leaving out paused ones and Command Terminals', () => {
    expect(countRunningAgents(store, (session) => session.projectId === 'project-a')).toEqual({ idleCount: 2, thinkingCount: 1 });
  });

  it('counts one board by the tasks on it', () => {
    const boardIdByTaskId: Record<string, string> = { 'task-works': 'bugfix', 'task-waits': 'default' };
    expect(countRunningAgents(store, (session) => boardIdByTaskId[session.taskId] === 'bugfix')).toEqual({ idleCount: 0, thinkingCount: 1 });
  });
});

describe('rollUpCommandTerminals', () => {
  it('adds up a folded group and opens the project whose terminal set the tone', () => {
    const store = storeOf(
      [terminal('idle-1', 'project-a'), terminal('busy', 'project-b'), terminal('outside', 'project-c')],
      { 'idle-1': 'idle', busy: 'thinking', outside: 'thinking' },
    );
    expect(rollUpCommandTerminals(store, ['project-a', 'project-b'])).toEqual({
      terminalCount: 2, terminalTone: 'thinking', terminalProjectId: 'project-b',
    });
  });

  it('names no project when none has a terminal', () => {
    expect(rollUpCommandTerminals(storeOf([], {}), ['project-a']).terminalProjectId).toBeNull();
  });
});

describe('pausedCountFits', () => {
  it('drops the paused count only when three other counts show', () => {
    expect(pausedCountFits({ idleCount: 1, thinkingCount: 2, terminalCount: 1 })).toBe(false);
    expect(pausedCountFits({ idleCount: 1, thinkingCount: 2, terminalCount: 0 })).toBe(true);
    expect(pausedCountFits({ idleCount: 0, thinkingCount: 0, terminalCount: 0 })).toBe(true);
  });
});
