/**
 * An agent whose task is open is never paused for being idle (#1191). The sweep
 * paused one task four times in a day while its window was open, because nothing
 * asked whether it was.
 *
 * Runs the real sweep in a real SessionManager and SessionTelemetry, over the
 * real `DetailOwnerRegistry` a window's report reaches, with only the timers
 * faked. `register-all.ts` makes the same one-line lookup, which
 * `register-all-idempotency.test.ts` drives.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

vi.mock('node-pty', () => ({ spawn: vi.fn() }));

vi.mock('../../src/main/pty/spawn/shell-resolver', () => {
  class MockShellResolver {
    async getDefaultShell() { return '/bin/bash'; }
  }
  return { ShellResolver: MockShellResolver };
});

vi.mock('../../src/main/shared/paths', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/shared/paths')>()),
  adaptCommandForShell: (command: string) => command,
  buildSpawnClearPrelude: () => '',
  isUncPath: (candidatePath: string) => /^[\\/]{2}[^\\/]/.test(candidatePath),
}));

vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: vi.fn(),
  sanitizeErrorMessage: (message: string) => message,
}));

import { SessionManager } from '../../src/main/pty/session-manager';
import { DetailOwnerRegistry } from '../../src/main/task-detail/detail-owner-registry';
import { isTaskLeftOpenInBackground } from '../../src/main/task-detail/left-open-task-windows';
import { WORKSPACE_SCHEMA_VERSION } from '../../src/shared/types';
import type { SerializedWorkspace } from '../../src/shared/types';
import type { ManagedSession, SessionRegistry } from '../../src/main/pty/session-registry';
import type { SessionTelemetry } from '../../src/main/activity-engine/session-telemetry';

const PROJECT_ID = 'project-1';
const OPEN_TASK = 'task-open';
const OPEN_SESSION = 'sess-open';
const OTHER_SESSION = 'sess-other';
const MINUTE_MS = 60_000;

describe('the idle sweep and an open task', () => {
  let manager: SessionManager;
  let owners: DetailOwnerRegistry;
  let timedOut: string[];

  function seed(id: string, fields: Partial<ManagedSession>): void {
    (manager as unknown as { registry: SessionRegistry }).registry.set(id, {
      id, projectId: PROJECT_ID, pty: null, status: 'running', shell: '', cwd: '/mock/cwd',
      startedAt: new Date().toISOString(), exitCode: null, resuming: false, transient: false, exitSequence: ['\x03'],
      ...fields,
    } as ManagedSession);
    (manager as unknown as { telemetry: SessionTelemetry }).telemetry.initSession(id);
  }

  beforeEach(() => {
    vi.useFakeTimers();
    manager = new SessionManager();
    owners = new DetailOwnerRegistry();
    manager.setTaskWindowLookup((projectId, taskId) => owners.ownerOf(projectId, taskId) !== null);
    timedOut = [];
    manager.on('idle-timeout', (sessionId: string) => { timedOut.push(sessionId); });
    seed(OPEN_SESSION, { taskId: OPEN_TASK });
    seed(OTHER_SESSION, { taskId: 'task-other' });
    manager.setIdleTimeout(30);
  });

  afterEach(() => {
    manager.setIdleTimeout(0);
    vi.useRealTimers();
  });

  it.each([
    { where: 'on the board', webContentsId: 1, host: 'board' as const },
    { where: 'in the Agent Monitor', webContentsId: 1, host: 'monitor' as const },
    { where: 'in the detached Agent Monitor', webContentsId: 2, host: 'monitor' as const },
  ])('leaves a task alone while its window is open $where, and times it out after the window closes', ({ webContentsId, host }) => {
    owners.syncOwned(webContentsId, host, [{ projectId: PROJECT_ID, taskId: OPEN_TASK }]);

    vi.advanceTimersByTime(8 * 60 * MINUTE_MS);
    expect(timedOut).not.toContain(OPEN_SESSION);
    expect(timedOut).toContain(OTHER_SESSION);

    owners.syncOwned(webContentsId, host, []);
    vi.advanceTimersByTime(30 * MINUTE_MS);
    expect(timedOut).not.toContain(OPEN_SESSION);
    vi.advanceTimersByTime(3 * MINUTE_MS);
    expect(timedOut).toContain(OPEN_SESSION);
  });

  it('starts the wait over when the window goes away with its renderer', () => {
    owners.syncOwned(2, 'monitor', [{ projectId: PROJECT_ID, taskId: OPEN_TASK }]);
    vi.advanceTimersByTime(8 * 60 * MINUTE_MS);

    owners.releaseAllFor(2);
    vi.advanceTimersByTime(30 * MINUTE_MS);
    expect(timedOut).not.toContain(OPEN_SESSION);
  });

  it('leaves a task alone while a paired phone has its screen open', () => {
    let phoneShows: string | null = OPEN_SESSION;
    manager.setMobileTerminalProbe({ isSizeHeld: () => false, hasStreamSubscriber: (sessionId) => sessionId === phoneShows });

    vi.advanceTimersByTime(8 * 60 * MINUTE_MS);
    expect(timedOut).not.toContain(OPEN_SESSION);
    expect(timedOut).toContain(OTHER_SESSION);

    phoneShows = null;
    vi.advanceTimersByTime(33 * MINUTE_MS);
    expect(timedOut).toContain(OPEN_SESSION);
  });

  it('leaves a Design agent alone while the task it draws for is open, and times it out after', () => {
    seed('sess-design', { taskId: 'made-up', transient: true, designAgentFor: OPEN_TASK });
    owners.syncOwned(1, 'board', [{ projectId: PROJECT_ID, taskId: OPEN_TASK }]);
    vi.advanceTimersByTime(8 * 60 * MINUTE_MS);
    expect(timedOut).not.toContain('sess-design');

    owners.syncOwned(1, 'board', []);
    vi.advanceTimersByTime(33 * MINUTE_MS);
    expect(timedOut).toContain('sess-design');
  });

  it('counts only the window of the session\'s own project and task', () => {
    owners.syncOwned(1, 'board', [{ projectId: 'another-project', taskId: OPEN_TASK }, { projectId: PROJECT_ID, taskId: 'another-task' }]);

    expect(manager.isTaskOpen(OPEN_SESSION)).toBe(false);
    vi.advanceTimersByTime(33 * MINUTE_MS);
    expect(timedOut).toContain(OPEN_SESSION);
  });

  describe('a window left open in a project the owner switched away from', () => {
    // The lookup register-all.ts builds, over a layouts map and a front project the
    // test controls. `stillEligible`, the pause's re-check under the task lock, asks
    // the same `isTaskOpen` (session-idle-timeout.test.ts pins that it refuses on true).
    let layouts: Record<string, SerializedWorkspace>;
    let frontProjectId: string | null;

    function layoutWith(taskIds: string[]): SerializedWorkspace {
      return {
        version: WORKSPACE_SCHEMA_VERSION,
        windows: taskIds.map((taskId) => ({
          taskId, kind: 'task-detail' as const, title: taskId,
          geometry: { x: 0.1, y: 0.1, w: 0.5, h: 0.5 }, restoreGeometry: null, state: 'floating' as const,
        })),
        tileTree: null,
        tileTreeRect: { x: 0, y: 0, w: 1, h: 1 },
        focusedTaskId: null,
      };
    }

    beforeEach(() => {
      layouts = { [PROJECT_ID]: layoutWith([OPEN_TASK]) };
      frontProjectId = 'project-in-front';
      manager.setTaskWindowLookup((projectId, taskId) =>
        owners.ownerOf(projectId, taskId) !== null
        || isTaskLeftOpenInBackground(layouts, frontProjectId, projectId, taskId));
    });

    it('is open, so the sweep never pauses its agent while the owner is away', () => {
      expect(manager.isTaskOpen(OPEN_SESSION)).toBe(true);
      vi.advanceTimersByTime(8 * 60 * MINUTE_MS);
      expect(timedOut).not.toContain(OPEN_SESSION);
      expect(timedOut).toContain(OTHER_SESSION);
    });

    it('times out after the full wait once the owner closed the window', () => {
      vi.advanceTimersByTime(8 * 60 * MINUTE_MS);
      // Back to the project, the window closed, and away again: the saved layout
      // no longer names it.
      layouts = { [PROJECT_ID]: layoutWith([]) };
      expect(manager.isTaskOpen(OPEN_SESSION)).toBe(false);
      vi.advanceTimersByTime(30 * MINUTE_MS);
      expect(timedOut).not.toContain(OPEN_SESSION);
      vi.advanceTimersByTime(3 * MINUTE_MS);
      expect(timedOut).toContain(OPEN_SESSION);
    });

    it('reads the project in front from its live windows, never from its layout', () => {
      frontProjectId = PROJECT_ID;
      expect(manager.isTaskOpen(OPEN_SESSION)).toBe(false);
      vi.advanceTimersByTime(33 * MINUTE_MS);
      expect(timedOut).toContain(OPEN_SESSION);
    });
  });

  it('answers no for a session with no task, and for one it does not hold', () => {
    const everythingIsOpen = { isSizeHeld: () => false, hasStreamSubscriber: () => true };
    manager.setMobileTerminalProbe(everythingIsOpen);
    seed('sess-terminal', { taskId: 'terminal-1', transient: true });
    seed('sess-workflow', { taskId: 'workflow-1', transient: true, workflowId: 'workflow-1' });

    expect(manager.isTaskOpen(OPEN_SESSION)).toBe(true);
    expect(manager.isTaskOpen('sess-terminal')).toBe(false);
    expect(manager.isTaskOpen('sess-workflow')).toBe(false);
    expect(manager.isTaskOpen('sess-unknown')).toBe(false);
  });
});
