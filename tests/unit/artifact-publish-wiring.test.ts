/**
 * A Publish (#1370) ends on events from the Design agent's own session, which
 * is transient. A user loses: a Publish that never ends (a spinner until the
 * 10 minute deadline) when an event it waits on is one a transient session
 * never gets, or is wired under the wrong name.
 *
 * Two halves. The session manager gives a transient session's turn end its
 * own event, `'transient-turn-ended'`, and keeps it off `'turn-ended'`, whose
 * listeners act on a task's agent. And `registerArtifactPublishing` hands the
 * publisher each event the session manager really emits, under its real name
 * and shape.
 *
 * Red-green: put the publisher back on `'turn-ended'` and the turn end case
 * fails; drop the transient branch in the session manager's `onTurnEnded` and
 * the first case fails.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

const mocks = vi.hoisted(() => ({
  shuttingDown: false,
  publisherDependencies: [] as unknown[],
  publisher: {
    publish: vi.fn(),
    publishing: vi.fn(() => []),
    isPublishLink: vi.fn(() => false),
    onLinks: vi.fn(),
    onPublishWithoutLink: vi.fn(),
    onTurnEnded: vi.fn(),
    onSessionGone: vi.fn(),
  },
}));

vi.mock('node-pty', () => ({ spawn: vi.fn() }));
vi.mock('../../src/main/shutdown-state', () => ({ isShuttingDown: () => mocks.shuttingDown, setShuttingDown: vi.fn() }));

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

vi.mock('../../src/main/artifacts/local/artifact-publish', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/artifacts/local/artifact-publish')>()),
  createArtifactPublisher: (dependencies: unknown) => {
    mocks.publisherDependencies.push(dependencies);
    return mocks.publisher;
  },
}));

import { SessionManager, type TransientTurnEndedPayload, type TurnEndedPayload } from '../../src/main/pty/session-manager';
import type { ManagedSession, SessionRegistry } from '../../src/main/pty/session-registry';
import type { SessionTelemetry } from '../../src/main/activity-engine/session-telemetry';
import { registerArtifactPublishing } from '../../src/main/artifacts/local/artifact-publish-wiring';
import type { ArtifactPublisherDeps, BoundPublish } from '../../src/main/artifacts/local/artifact-publish';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import { PTY_HOST_LOST_EXIT_CODE } from '../../src/shared/pty/pty-host';

interface TurnEndCallback {
  onTurnEnded(sessionId: string, turnStartedAt: number | null, workSerial: number): void;
}

function turnEndCallback(manager: SessionManager): TurnEndCallback {
  const telemetry = (manager as unknown as { telemetry: SessionTelemetry }).telemetry;
  return (telemetry as unknown as { callbacks: TurnEndCallback }).callbacks;
}

describe('a transient session\'s turn end', () => {
  let manager: SessionManager;

  beforeEach(() => {
    manager = new SessionManager();
  });

  afterEach(() => manager.dispose());

  it('is its own event, never the board\'s turn-ended', () => {
    const session = manager.registerSuspendedPlaceholder({ taskId: 'task-1', projectId: 'project-1', cwd: '/mock/cwd' });
    if (!session) throw new Error('The placeholder was not registered.');
    const registry = (manager as unknown as { registry: SessionRegistry }).registry;
    (registry.get(session.id) as ManagedSession).transient = true;
    const boardTurnEnds: TurnEndedPayload[] = [];
    const transientTurnEnds: TransientTurnEndedPayload[] = [];
    manager.on('turn-ended', (payload: TurnEndedPayload) => boardTurnEnds.push(payload));
    manager.on('transient-turn-ended', (payload: TransientTurnEndedPayload) => transientTurnEnds.push(payload));

    turnEndCallback(manager).onTurnEnded(session.id, 4_000, 1);

    expect(boardTurnEnds).toEqual([]);
    expect(transientTurnEnds).toEqual([{ sessionId: session.id, turnStartedAt: 4_000 }]);
  });
});

describe('a publish that answered with no link', () => {
  it('reaches the publisher from the session manager under the name the wiring listens on', () => {
    mocks.publisher.onPublishWithoutLink.mockClear();
    const manager = new SessionManager();
    try {
      registerArtifactPublishing({ sessionManager: manager } as unknown as IpcContext);
      const telemetry = (manager as unknown as { telemetry: SessionTelemetry }).telemetry;
      const callbacks = (telemetry as unknown as { callbacks: { onArtifactPublishedWithoutLink(sessionId: string): void } }).callbacks;
      callbacks.onArtifactPublishedWithoutLink('design-1');
      expect(mocks.publisher.onPublishWithoutLink).toHaveBeenCalledWith('design-1');
    } finally {
      manager.dispose();
    }
  });
});

describe('whether an agent died with nobody asking', () => {
  const HOOK_END = JSON.stringify({ ts: 1, type: 'session_end' });
  const HOOK_START = JSON.stringify({ ts: 2, type: 'session_start' });
  let manager: SessionManager;
  let sessionId: string;

  beforeEach(() => {
    manager = new SessionManager();
    const placeholder = manager.registerSuspendedPlaceholder({ taskId: 'design-task', projectId: 'project-1', cwd: '/mock/cwd' });
    if (!placeholder) throw new Error('The placeholder was not registered.');
    sessionId = placeholder.id;
    Object.assign(row(), { status: 'exited', exitCode: 1, transient: true, designAgentFor: 'task-1' });
  });
  afterEach(() => {
    mocks.shuttingDown = false;
    manager.dispose();
  });

  const row = (): ManagedSession => (manager as unknown as { registry: SessionRegistry }).registry.get(sessionId) as ManagedSession;
  /** Lines the agent's own hook wrote, as the events file's reader hands them on. */
  const hookLines = (...lines: string[]): void => {
    const reader = (manager as unknown as { statusFileReader: { callbacks: { onEventsParsed(id: string, rawLines: string[], events: unknown[]): void } } }).statusFileReader;
    reader.callbacks.onEventsParsed(sessionId, lines, lines.map((line) => JSON.parse(line) as unknown));
  };

  it('is true for a process that went on its own, and for a shell the absence sweep ended after it', () => {
    expect(manager.agentDiedUnasked(sessionId)).toBe(true);
    // retireAgentlessSession's own marks: its kill() reads as deliberate, and the code is masked to 0.
    Object.assign(row(), { intentionalExit: true, overrideExitCode: 0, exitCode: 0 });
    expect(manager.agentDiedUnasked(sessionId)).toBe(true);
  });

  it('is false for a stop, a removed row, a lost pty host and a quit', () => {
    row().intentionalExit = true;
    expect(manager.agentDiedUnasked(sessionId)).toBe(false);
    row().intentionalExit = false;
    row().exitCode = PTY_HOST_LOST_EXIT_CODE;
    expect(manager.agentDiedUnasked(sessionId)).toBe(false);
    row().exitCode = 1;
    mocks.shuttingDown = true;
    expect(manager.agentDiedUnasked(sessionId)).toBe(false);
    mocks.shuttingDown = false;
    expect(manager.agentDiedUnasked('gone')).toBe(false);
  });

  it('is false once the agent\'s own hook said it was ending, and true again after it started over', () => {
    hookLines(HOOK_END);
    expect(manager.agentDiedUnasked(sessionId)).toBe(false);
    hookLines(HOOK_START);
    expect(manager.agentDiedUnasked(sessionId)).toBe(true);
  });

  it('does not take the SessionEnd Kangentic makes at every exit for the agent\'s own', () => {
    (manager as unknown as { telemetry: SessionTelemetry }).telemetry.emitSessionEnd(sessionId);
    expect(manager.agentDiedUnasked(sessionId)).toBe(true);
  });
});

describe('registerArtifactPublishing', () => {
  let sessionManager: EventEmitter & { agentDiedUnasked: (sessionId: string) => boolean };

  beforeEach(() => {
    for (const method of Object.values(mocks.publisher)) method.mockClear();
    sessionManager = Object.assign(new EventEmitter(), { agentDiedUnasked: (sessionId: string) => sessionId === 'died-1' });
    registerArtifactPublishing({ sessionManager } as unknown as IpcContext);
  });

  it('hands the publisher the publish tool\'s link, as the hook reports it', () => {
    sessionManager.emit('artifact-links', 'design-1', { urls: ['https://claude.ai/artifact/AbC123'], title: 'Pricing page', source: 'publish' });
    expect(mocks.publisher.onLinks).toHaveBeenCalledWith('design-1', ['https://claude.ai/artifact/AbC123']);
  });

  it('ends a Publish on the Design agent\'s turn end, which is a transient one', () => {
    sessionManager.emit('turn-ended', { sessionId: 'design-1', turnStartedAt: 4_000 });
    expect(mocks.publisher.onTurnEnded).not.toHaveBeenCalled();
    sessionManager.emit('transient-turn-ended', { sessionId: 'design-1', turnStartedAt: 4_000 } satisfies TransientTurnEndedPayload);
    expect(mocks.publisher.onTurnEnded).toHaveBeenCalledWith('design-1', 4_000);
  });

  it('fails a Publish when the session exits or is removed, and calls only an unasked exit a death', () => {
    sessionManager.emit('exit', 'died-1', 1);
    sessionManager.emit('exit', 'design-1', 0);
    sessionManager.emit('session-removed', 'died-1');
    expect(mocks.publisher.onSessionGone.mock.calls).toEqual([['died-1', true], ['design-1', false], ['died-1']]);
  });

  // The next Publish updates the same link only from the record's form and file list.
  it('records what a Publish sent up: its link, its form and its files', async () => {
    const dependencies = mocks.publisherDependencies.at(-1) as ArtifactPublisherDeps;
    // No artifact comes back, so the bind ends at its refusal, after the record it asked for.
    const setPublished = vi.fn(async () => null);

    await expect(dependencies.bind({
      projectId: 'project-1',
      taskId: 'task-1',
      artifactId: 'abcdefghijkl',
      version: 2,
      url: 'https://claude.ai/artifact/AbC123',
      form: 'canvas',
      files: ['project/canvas.json', 'project/Main.dc.html'],
      store: { setPublished },
    } as unknown as BoundPublish)).rejects.toThrow();

    expect(setPublished).toHaveBeenCalledWith('task-1', 'abcdefghijkl', expect.objectContaining({
      url: 'https://claude.ai/artifact/AbC123',
      version: 2,
      form: 'canvas',
      files: ['project/canvas.json', 'project/Main.dc.html'],
    }));
  });
});
