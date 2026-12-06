/**
 * The Workflows view hears about a member task's agent pausing or coming back
 * (#1358). A workflow reads Paused once every working task is paused, so
 * without this push the list and the header keep their last read until
 * something else about the workflow changes.
 *
 * Runs the real refresh against a real EventEmitter as the session manager,
 * with only the task read and the push itself doubled.
 */
import { EventEmitter } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '../../src/shared/types';

vi.mock('../../src/main/workflows/workflow-changed', () => ({ notifyWorkflowOfTask: vi.fn() }));

const { notifyWorkflowOfTask } = await import('../../src/main/workflows/workflow-changed');
const { registerWorkflowSessionRefresh } = await import('../../src/main/workflows/workflow-session-refresh');

const memberTask = { workflow_id: 'wf-1', workflow_project_id: 'home' };

function session(overrides: Partial<Session>): Session {
  return {
    id: 'session-1', taskId: 'task-1', projectId: 'home', pid: null, status: 'running', shell: 'bash', cwd: '/mock',
    startedAt: '2026-12-06T00:00:00.000Z', exitCode: null, resuming: false, ...overrides,
  } as Session;
}

describe('registerWorkflowSessionRefresh', () => {
  afterEach(() => vi.mocked(notifyWorkflowOfTask).mockReset());

  it('tells the task\'s workflow when its session\'s status changes, and only then', () => {
    const sessionManager = new EventEmitter();
    const readTask = vi.fn(() => memberTask);
    const stop = registerWorkflowSessionRefresh(sessionManager, readTask);

    sessionManager.emit('session-changed', 'session-1', session({ status: 'running' }));
    // A usage tick or a repeat push changes nothing a workflow shows.
    sessionManager.emit('session-changed', 'session-1', session({ status: 'running' }));
    sessionManager.emit('session-changed', 'session-1', session({ status: 'suspended', suspendedBy: 'auto' }));

    expect(vi.mocked(notifyWorkflowOfTask).mock.calls).toEqual([[memberTask, 'home'], [memberTask, 'home']]);
    expect(readTask).toHaveBeenCalledWith('home', 'task-1');
    stop();
  });

  it('tells it when a paused session\'s pauser changes, since only a person\'s or the idle timeout\'s pause shows Paused', () => {
    const sessionManager = new EventEmitter();
    const stop = registerWorkflowSessionRefresh(sessionManager, () => memberTask);

    // A quit's pause, then a person's Pause on the same suspended row (SessionManager.suspend keeps the status).
    sessionManager.emit('session-changed', 'session-1', session({ status: 'suspended', suspendedBy: 'system' }));
    sessionManager.emit('session-changed', 'session-1', session({ status: 'suspended', suspendedBy: 'user' }));

    expect(vi.mocked(notifyWorkflowOfTask).mock.calls).toEqual([[memberTask, 'home'], [memberTask, 'home']]);
    stop();
  });

  it('tells it when the session goes away, since a card\'s Resume drops the paused row', () => {
    const sessionManager = new EventEmitter();
    const stop = registerWorkflowSessionRefresh(sessionManager, () => memberTask);

    sessionManager.emit('session-removed', 'session-1', session({ status: 'suspended' }));

    expect(vi.mocked(notifyWorkflowOfTask).mock.calls).toEqual([[memberTask, 'home']]);
    stop();
  });

  it('never throws into the session manager\'s emit, so the listeners after it still run', () => {
    const sessionManager = new EventEmitter();
    const stop = registerWorkflowSessionRefresh(sessionManager, () => { throw new Error('database is closing'); });
    const later = vi.fn();
    sessionManager.on('session-changed', later);

    expect(() => sessionManager.emit('session-changed', 'session-1', session({ status: 'suspended' }))).not.toThrow();
    expect(later).toHaveBeenCalledTimes(1);
    expect(notifyWorkflowOfTask).not.toHaveBeenCalled();
    stop();
  });

  it('reads no task for a Command Terminal session, and stops listening once unsubscribed', () => {
    const sessionManager = new EventEmitter();
    const readTask = vi.fn(() => memberTask);
    const stop = registerWorkflowSessionRefresh(sessionManager, readTask);

    sessionManager.emit('session-changed', 'terminal-1', session({ id: 'terminal-1', taskId: '', transient: true }));
    expect(readTask).not.toHaveBeenCalled();

    stop();
    sessionManager.emit('session-changed', 'session-1', session({ status: 'suspended' }));
    expect(notifyWorkflowOfTask).not.toHaveBeenCalled();
  });
});
