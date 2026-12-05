/**
 * `AdapterRuntimeStrategy.pasteQueuesMidTurn` and its lookup, `SessionManager.pasteQueuesMidTurn`.
 *
 * What a user loses if these go: a card pulled back mid-turn either has its message held until the
 * turn ends when the agent would have queued it (Claude), or is pasted into an agent that takes it
 * as a mid-turn interjection it never queued. Only an agent whose paste was measured to queue sets
 * the flag, so a new adapter must leave it unset until someone measures it.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('../../src/main/pty/spawn/shell-resolver', () => {
  class MockShellResolver {
    async getDefaultShell() { return '/bin/bash'; }
  }
  return { ShellResolver: MockShellResolver };
});
vi.mock('../../src/main/analytics/analytics', () => ({ trackEvent: vi.fn(), sanitizeErrorMessage: (message: string) => message }));
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError: vi.fn() }));

import os from 'node:os';
import { agentRegistry } from '../../src/main/agent/agent-registry';
import { SessionManager } from '../../src/main/pty/session-manager';
import type { ManagedSession } from '../../src/main/pty/session-registry';

describe('the adapters\' pasteQueuesMidTurn flag', () => {
  it('is set by Claude', () => {
    expect(agentRegistry.getOrThrow('claude').runtime.pasteQueuesMidTurn).toBe(true);
  });

  it('is left unset by every other registered adapter', () => {
    const names = agentRegistry.list().filter((name) => name !== 'claude');
    expect(names.length).toBeGreaterThan(0);
    for (const name of names) {
      expect(agentRegistry.getOrThrow(name).runtime.pasteQueuesMidTurn, name).toBeUndefined();
    }
  });
});

describe('SessionManager.pasteQueuesMidTurn', () => {
  function seed(manager: SessionManager, sessionId: string, runtime: { pasteQueuesMidTurn?: boolean } | undefined): void {
    const registry = (manager as unknown as { registry: { set(id: string, session: ManagedSession): void } }).registry;
    const session = {
      id: sessionId,
      taskId: `task-${sessionId}`,
      projectId: 'project-1',
      pty: null,
      status: 'running',
      shell: '/bin/bash',
      cwd: os.tmpdir(),
      startedAt: new Date().toISOString(),
      exitCode: null,
      resuming: false,
      transient: false,
      exitSequence: ['\x03'],
      agentParser: runtime === undefined ? undefined : { runtime },
    } as unknown as ManagedSession;
    registry.set(sessionId, session);
  }

  it('is true for a session whose parser runtime sets it, false for one without, and false for an unknown id', () => {
    const manager = new SessionManager();
    seed(manager, 'queues', { pasteQueuesMidTurn: true });
    seed(manager, 'unset', {});
    seed(manager, 'explicit-false', { pasteQueuesMidTurn: false });
    seed(manager, 'no-parser', undefined);

    expect(manager.pasteQueuesMidTurn('queues')).toBe(true);
    expect(manager.pasteQueuesMidTurn('unset')).toBe(false);
    expect(manager.pasteQueuesMidTurn('explicit-false')).toBe(false);
    expect(manager.pasteQueuesMidTurn('no-parser')).toBe(false);
    expect(manager.pasteQueuesMidTurn('no-such-session')).toBe(false);
  });
});
