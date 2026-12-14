/**
 * Unit tests for SessionManager.registerSuspendedPlaceholder() emit behavior.
 *
 * The bug fixed in this branch: after a rapid project switch the renderer held
 * a stale "running" session entry for a task whose PTY had already been killed.
 * When the user clicked Resume, main threw "Task already has an active session".
 *
 * The fix (session-manager.ts:758) emits 'session-changed' immediately after
 * registering the placeholder so the renderer's onStatus handler can evict the
 * stale entry without waiting for the next syncSessions() poll.
 *
 * These tests verify that the emit happens, carries the correct payload, and
 * that the returned session matches the emitted one.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// node-pty must be mocked before importing SessionManager
vi.mock('node-pty', () => ({
  spawn: vi.fn(),
}));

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
  isUncPath: (p: string) => /^[\\/]{2}[^\\/]/.test(p),
}));

vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: vi.fn(),
  sanitizeErrorMessage: (message: string) => message,
}));

import type { Session } from '../../src/shared/types';
import { SessionManager } from '../../src/main/pty/session-manager';
import type { ManagedSession, SessionRegistry } from '../../src/main/pty/session-registry';
import type { PtyHostClient } from '../../src/main/pty/host/pty-host-client';
import type { SessionTelemetry } from '../../src/main/activity-engine/session-telemetry';
import type { FirstOutputTracker } from '../../src/main/pty/lifecycle/first-output-tracker';
import type { SessionFileManager } from '../../src/main/pty/lifecycle/session-file-manager';
import type { SessionIdManager } from '../../src/main/pty/lifecycle/session-id-manager';

describe('SessionManager.registerSuspendedPlaceholder emit', () => {
  let manager: SessionManager;

  beforeEach(() => {
    vi.clearAllMocks();
    manager = new SessionManager();
  });

  it('emits session-changed exactly once when registering a suspended placeholder', () => {
    const emittedEvents: Array<{ sessionId: string; session: Session }> = [];
    manager.on('session-changed', (sessionId: string, session: Session) => {
      emittedEvents.push({ sessionId, session });
    });

    manager.registerSuspendedPlaceholder({
      taskId: 'task-placeholder-1',
      projectId: 'project-placeholder-1',
      cwd: '/mock/cwd',
    });

    expect(emittedEvents).toHaveLength(1);
  });

  it('emitted session-changed first arg matches the returned session id', () => {
    const emittedIds: string[] = [];
    manager.on('session-changed', (sessionId: string) => {
      emittedIds.push(sessionId);
    });

    const returned = manager.registerSuspendedPlaceholder({
      taskId: 'task-placeholder-2',
      projectId: 'project-placeholder-2',
      cwd: '/mock/cwd',
    });

    expect(emittedIds).toHaveLength(1);
    expect(emittedIds[0]).toBe(returned!.id);
  });

  it('emitted session payload has status suspended, correct taskId and projectId', () => {
    const emittedSessions: Session[] = [];
    manager.on('session-changed', (_sessionId: string, session: Session) => {
      emittedSessions.push(session);
    });

    manager.registerSuspendedPlaceholder({
      taskId: 'task-placeholder-3',
      projectId: 'project-placeholder-3',
      cwd: '/mock/cwd',
    });

    expect(emittedSessions).toHaveLength(1);
    const emitted = emittedSessions[0];
    expect(emitted.status).toBe('suspended');
    expect(emitted.taskId).toBe('task-placeholder-3');
    expect(emitted.projectId).toBe('project-placeholder-3');
  });

  it('carries who paused the record, so a restored card keeps its words', () => {
    const emittedSessions: Session[] = [];
    manager.on('session-changed', (_sessionId: string, session: Session) => {
      emittedSessions.push(session);
    });

    manager.registerSuspendedPlaceholder({
      taskId: 'task-placeholder-paused-by',
      projectId: 'project-placeholder-paused-by',
      cwd: '/mock/cwd',
      suspendedBy: 'auto',
    });

    expect(emittedSessions.map((session) => session.suspendedBy)).toEqual(['auto']);
  });

  it('returned session matches the emitted session in full', () => {
    let emittedSession: Session | null = null;
    manager.on('session-changed', (_sessionId: string, session: Session) => {
      emittedSession = session;
    });

    const returned = manager.registerSuspendedPlaceholder({
      taskId: 'task-placeholder-4',
      projectId: 'project-placeholder-4',
      cwd: '/mock/cwd',
    });

    expect(emittedSession).not.toBeNull();
    expect(returned!.id).toBe(emittedSession!.id);
    expect(returned!.status).toBe(emittedSession!.status);
    expect(returned!.taskId).toBe(emittedSession!.taskId);
    expect(returned!.projectId).toBe(emittedSession!.projectId);
  });

  it('a second call for the same task emits nothing, inserts nothing, and returns null', () => {
    // Recovery can run twice for a project in one process (an explicit open
    // during startup activation). Each pass used to add a placeholder, and the
    // spawn that eventually replaced them drained only one.
    const emittedIds: string[] = [];
    manager.on('session-changed', (sessionId: string) => {
      emittedIds.push(sessionId);
    });
    const input = { taskId: 'task-placeholder-6', projectId: 'project-placeholder-6', cwd: '/mock/cwd' };

    const first = manager.registerSuspendedPlaceholder(input);
    const second = manager.registerSuspendedPlaceholder(input);

    expect(second).toBeNull();
    expect(emittedIds).toEqual([first!.id]);
    const rowsForTask = manager.listSessions().filter((session) => session.taskId === 'task-placeholder-6');
    expect(rowsForTask.map((session) => session.id)).toEqual([first!.id]);
  });

  it('emits session-changed synchronously before registerSuspendedPlaceholder returns', () => {
    let emitFiredBeforeReturn = false;
    let returned: Session | null | undefined;

    manager.on('session-changed', () => {
      // At the moment of emit, returned is still undefined because
      // registerSuspendedPlaceholder has not returned yet.
      emitFiredBeforeReturn = returned === undefined;
    });

    returned = manager.registerSuspendedPlaceholder({
      taskId: 'task-placeholder-5',
      projectId: 'project-placeholder-5',
      cwd: '/mock/cwd',
    });

    expect(emitFiredBeforeReturn).toBe(true);
    // Returned must still be defined after the call completes.
    expect(returned).toBeDefined();
    expect(returned!.id).toBeTruthy();
  });

  it('clears the evicted exited row\'s per-session caches (buffer, telemetry, first-output tracker, resize manager, session files, session-id manager)', () => {
    // registerSuspendedPlaceholder replaces an exited row rather than leaving
    // it stranded (the DB record was just upgraded to suspended, so the task
    // must be resumable). The manager's eviction loop must also drop what the
    // auxiliary modules still hold for that dead id - otherwise stale
    // scrollback/usage/first-output/resize/session-file/session-id state from
    // the crashed session would survive under an id nothing in the registry
    // references anymore. This exercises all six modules the eviction loop
    // touches: three via the shared `clearSessionCaches` tail (buffer,
    // telemetry, first-output tracker) and three the loop calls directly
    // ahead of that tail (session-id manager, session files, and resize
    // manager, which is also reached via `clearSessionCaches`).
    const exitedSessionId = 'sess-exited-cache-test';
    const registryAccess = (manager as unknown as { registry: SessionRegistry }).registry;
    registryAccess.set(exitedSessionId, {
      id: exitedSessionId,
      taskId: 'task-exit-cache',
      projectId: 'project-exit-cache',
      pty: null,
      status: 'exited',
      shell: '',
      cwd: '/mock/cwd',
      startedAt: new Date().toISOString(),
      exitCode: 1,
      resuming: false,
      transient: false,
      exitSequence: ['\x03'],
    } as ManagedSession);

    const privateManager = manager as unknown as {
      host: PtyHostClient;
      telemetry: SessionTelemetry;
      firstOutputTracker: FirstOutputTracker;
      sessionFiles: SessionFileManager;
      sessionIdManager: SessionIdManager;
    };
    // The ring, the transcript, the host's first-output latch and the redraw
    // filter's state live in the pty host; one removeSession drops them all.
    const hostPostSpy = vi.spyOn(privateManager.host, 'post');
    const telemetryRemoveSpy = vi.spyOn(privateManager.telemetry, 'removeSession');
    const firstOutputRemoveSpy = vi.spyOn(privateManager.firstOutputTracker, 'removeSession');
    const sessionFilesRemoveSpy = vi.spyOn(privateManager.sessionFiles, 'removeSession');
    const sessionIdRemoveSpy = vi.spyOn(privateManager.sessionIdManager, 'removeSession');

    const placeholder = manager.registerSuspendedPlaceholder({
      taskId: 'task-exit-cache',
      projectId: 'project-exit-cache',
      cwd: '/mock/cwd',
    });

    expect(placeholder).not.toBeNull();
    expect(placeholder!.status).toBe('suspended');
    expect(hostPostSpy).toHaveBeenCalledWith({ type: 'removeSession', sessionId: exitedSessionId });
    expect(telemetryRemoveSpy).toHaveBeenCalledWith(exitedSessionId);
    expect(firstOutputRemoveSpy).toHaveBeenCalledWith(exitedSessionId);
    expect(sessionFilesRemoveSpy).toHaveBeenCalledWith(exitedSessionId);
    expect(sessionIdRemoveSpy).toHaveBeenCalledWith(exitedSessionId);
  });

  it('announces the evicted exited row on session-removed, before the placeholder\'s status push', () => {
    // Every row that leaves the registry announces it (remove() does the
    // same). The placeholder's status push alone makes it the task's only row
    // in the renderer, but only a removal drops the evicted id's per-session
    // map entries; without it a dead session's usage stays behind under an id
    // nothing references (#661's context bar, by another route).
    const exitedSessionId = 'sess-exited-announce';
    const registryAccess = (manager as unknown as { registry: SessionRegistry }).registry;
    registryAccess.set(exitedSessionId, {
      id: exitedSessionId,
      taskId: 'task-exit-announce',
      projectId: 'project-exit-announce',
      pty: null,
      status: 'exited',
      shell: '',
      cwd: '/mock/cwd',
      startedAt: new Date().toISOString(),
      exitCode: 1,
      resuming: false,
      transient: false,
      exitSequence: ['\x03'],
    } as ManagedSession);
    const emitted: Array<{ event: string; sessionId: string; taskId: string }> = [];
    manager.on('session-removed', (sessionId: string, session: Session) => {
      emitted.push({ event: 'session-removed', sessionId, taskId: session.taskId });
    });
    manager.on('session-changed', (sessionId: string, session: Session) => {
      emitted.push({ event: 'session-changed', sessionId, taskId: session.taskId });
    });

    const placeholder = manager.registerSuspendedPlaceholder({
      taskId: 'task-exit-announce',
      projectId: 'project-exit-announce',
      cwd: '/mock/cwd',
    });

    expect(placeholder).not.toBeNull();
    expect(emitted).toEqual([
      { event: 'session-removed', sessionId: exitedSessionId, taskId: 'task-exit-announce' },
      { event: 'session-changed', sessionId: placeholder!.id, taskId: 'task-exit-announce' },
    ]);
  });

  it('emits no session-removed when there was no exited row to evict', () => {
    const removedIds: string[] = [];
    manager.on('session-removed', (sessionId: string) => {
      removedIds.push(sessionId);
    });

    manager.registerSuspendedPlaceholder({
      taskId: 'task-placeholder-clean',
      projectId: 'project-placeholder-clean',
      cwd: '/mock/cwd',
    });

    expect(removedIds).toEqual([]);
  });
});
