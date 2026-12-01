/**
 * `SessionManager.localRunningSessionIds()` is what an update's restart counts
 * agents from (task #1264): only running sessions on this computer. A session on
 * an SSH host survives a quit, and one hidden until adopted is not announced yet.
 *
 * Against a real SessionManager with registry rows seeded directly, modelled on
 * session-manager-hidden-session.test.ts.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

vi.mock('node-pty', () => ({ spawn: vi.fn() }));

vi.mock('../../src/main/pty/spawn/shell-resolver', () => {
  class MockShellResolver {
    async getDefaultShell() { return '/bin/bash'; }
  }
  return { ShellResolver: MockShellResolver };
});

vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: vi.fn(),
  sanitizeErrorMessage: (message: string) => message,
}));

import { SessionManager } from '../../src/main/pty/session-manager';
import type { ManagedSession, SessionRegistry } from '../../src/main/pty/session-registry';

describe('SessionManager.localRunningSessionIds', () => {
  let manager: SessionManager;

  beforeEach(() => {
    vi.clearAllMocks();
    manager = new SessionManager();
  });

  function seedRow(id: string, overrides: Partial<ManagedSession> = {}): void {
    const registry = (manager as unknown as { registry: SessionRegistry }).registry;
    registry.set(id, {
      id,
      taskId: `task-${id}`,
      projectId: 'project-local',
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
    } as ManagedSession);
  }

  it('lists only running sessions on this computer, not queued, suspended, SSH-host or hidden ones', () => {
    seedRow('running-local');
    seedRow('queued', { status: 'queued' });
    seedRow('suspended', { status: 'suspended' });
    seedRow('exited', { status: 'exited' });
    seedRow('ssh-by-host-id', { hostId: 'host-1' } as Partial<ManagedSession>);
    seedRow('ssh-by-pty', { pty: { pid: null } as unknown as ManagedSession['pty'] });
    seedRow('local-with-pid', { pty: { pid: 4242 } as unknown as ManagedSession['pty'] });
    seedRow('hidden');
    (manager as unknown as { hiddenUntilAdopted: Set<string> }).hiddenUntilAdopted.add('hidden');

    expect(manager.localRunningSessionIds().sort()).toEqual(['local-with-pid', 'running-local']);
  });
});
