/**
 * A shell pane (#1302, a session whose `shellFor` is set) runs no agent, so it takes
 * no agent slot: the queue never holds it back at the global limit or at a gate,
 * it is exempt from every column limit, and the registry's running count ignores it.
 *
 * A Design agent (#1370, `designAgentFor` set) runs beside the cap the same way, so the owner
 * can keep as many Artifacts views working as they open without one queueing behind the board.
 */
import { describe, it, expect, vi } from 'vitest';
import { SessionQueue, isColumnExempt, type QueueGate } from '../../src/main/pty/session-queue';
import { SessionRegistry, type ManagedSession } from '../../src/main/pty/session-registry';
import type { ShellPaneOwner } from '../../src/shared/types';

const TASK_SHELL_OWNER: ShellPaneOwner = { kind: 'task', taskId: 'task-1' };
const TERMINAL_SHELL_OWNER: ShellPaneOwner = { kind: 'command-terminal', slot: 'slot-a' };

function makeQueue(options: { activeCount: number; maxConcurrent: number }): SessionQueue {
  return new SessionQueue({
    spawner: vi.fn().mockResolvedValue(undefined),
    getActiveCount: () => options.activeCount,
    maxConcurrent: options.maxConcurrent,
  });
}

describe('SessionQueue and a shell pane', () => {
  it('queues an agent start at the global limit, but never a shell pane of either owner kind', () => {
    const queue = makeQueue({ activeCount: 2, maxConcurrent: 2 });

    expect(queue.shouldQueue({ taskId: 'task-1', projectId: 'project-1' })).toBe(true);
    expect(queue.shouldQueue({ taskId: 'shell-1', projectId: 'project-1', transient: true, shellFor: TASK_SHELL_OWNER })).toBe(false);
    expect(queue.shouldQueue({ taskId: 'shell-2', projectId: 'project-1', transient: true, shellFor: TERMINAL_SHELL_OWNER })).toBe(false);
  });

  it('does not ask the gate about a shell pane, so an agent limit never holds it', () => {
    const queue = makeQueue({ activeCount: 0, maxConcurrent: 5 });
    const mustWait = vi.fn(() => true);
    const gate: QueueGate = { mustWait, pick: () => -1, countBlocked: () => 0 };
    queue.setGate(gate);

    expect(queue.shouldQueue({ taskId: 'task-1', projectId: 'project-1' })).toBe(true);
    expect(queue.shouldQueue({ taskId: 'shell-1', projectId: 'project-1', transient: true, shellFor: TASK_SHELL_OWNER })).toBe(false);
    expect(mustWait).toHaveBeenCalledTimes(1);
  });
});

describe('SessionQueue and a Design agent', () => {
  it('never queues a Design agent, at the global limit or at a gate', () => {
    const queue = makeQueue({ activeCount: 2, maxConcurrent: 2 });
    const mustWait = vi.fn(() => true);
    queue.setGate({ mustWait, pick: () => -1, countBlocked: () => 0 });

    expect(queue.shouldQueue({ taskId: 'design-1', projectId: 'project-1', transient: true, designAgentFor: 'task-1' })).toBe(false);
    expect(mustWait).not.toHaveBeenCalled();
  });
});

describe('isColumnExempt', () => {
  it('exempts a shell pane, a Command Terminal and a workflow agent, and not a task agent', () => {
    expect(isColumnExempt({ shellFor: TASK_SHELL_OWNER })).toBe(true);
    expect(isColumnExempt({ shellFor: TERMINAL_SHELL_OWNER })).toBe(true);
    expect(isColumnExempt({ transient: true })).toBe(true);
    expect(isColumnExempt({ workflowId: 'workflow-1' })).toBe(true);
    expect(isColumnExempt({})).toBe(false);
    expect(isColumnExempt({ shellFor: null })).toBe(false);
  });
});

describe('SessionRegistry.countRunning and a shell pane', () => {
  function row(id: string, overrides: Partial<ManagedSession>): ManagedSession {
    return {
      id,
      taskId: `task-${id}`,
      projectId: 'project-1',
      pty: null,
      status: 'running',
      shell: '',
      cwd: '/mock/cwd',
      startedAt: new Date().toISOString(),
      exitCode: null,
      resuming: false,
      transient: false,
      exitSequence: ['\x03'],
      ...overrides,
    } as ManagedSession;
  }

  it('counts running agent rows and leaves a running shell pane and Design agent out', () => {
    const registry = new SessionRegistry();
    registry.set('agent-1', row('agent-1', {}));
    registry.set('agent-2', row('agent-2', {}));
    registry.set('shell-1', row('shell-1', { transient: true, shellFor: TASK_SHELL_OWNER }));
    registry.set('shell-2', row('shell-2', { transient: true, shellFor: TERMINAL_SHELL_OWNER }));
    registry.set('design-1', row('design-1', { transient: true, designAgentFor: 'task-agent-1' }));

    expect(registry.countRunning()).toBe(2);
  });
});
