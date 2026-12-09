/**
 * A shell pane (#1302) is a transient session row whose `shellFor` is set. It runs a
 * plain shell with no agent, so through a real SessionManager and the mock PTY:
 *
 *  - kill() types no exit sequence into it (an agent row still gets one),
 *  - the activity engine never hears its pty idle / data signals,
 *  - its PTY exit removes its row (`session-removed`), except during a quit,
 *  - it reserves no spawn slot.
 *
 * Same mock prelude as session-manager-deferred-kill.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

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
  isUncPath: (candidatePath: string) => /^[\\/]{2}[^\\/]/.test(candidatePath),
}));

vi.mock('../../src/main/analytics/analytics', () => ({
  trackEvent: vi.fn(),
  sanitizeErrorMessage: (message: string) => message,
}));

// A quit flag a test can flip after the spawn and flip back.
const shutdownState = vi.hoisted(() => ({ shuttingDown: false }));
vi.mock('../../src/main/shutdown-state', () => ({
  isShuttingDown: () => shutdownState.shuttingDown,
  setShuttingDown: () => { shutdownState.shuttingDown = true; },
}));

import * as pty from 'node-pty';
import { SessionManager } from '../../src/main/pty/session-manager';
import type { PtyHostEvent } from '../../src/main/pty/host/protocol';
import type { SpawnSessionInput } from '../../src/shared/types';

const EXIT_SEQUENCE = ['\x03', '/exit\r'];

let tmpDir: string;

function createMockPty(pid = 12345) {
  let exitHandler: ((exitEvent: { exitCode: number }) => void) | null = null;
  const mockPty = {
    pid,
    cols: 120,
    rows: 30,
    onData: vi.fn(),
    onExit: vi.fn((callback: (exitEvent: { exitCode: number }) => void) => {
      exitHandler = callback;
    }),
    write: vi.fn(),
    resize: vi.fn(),
    kill: vi.fn(() => {
      if (exitHandler) setTimeout(() => exitHandler!({ exitCode: 0 }), 0);
    }),
  };
  return { mockPty, triggerExit: (exitCode = 0) => exitHandler?.({ exitCode }) };
}

/** The manager's private seams this file reads, typed so no `any` is needed. */
interface ManagerInternals {
  handleHostEvent(event: PtyHostEvent): void;
  telemetry: { notifyPtyIdle(sessionId: string): void; notifyPtyData(sessionId: string): void };
  spawningCount: number;
  doSpawn(input: SpawnSessionInput): Promise<unknown>;
}

function internalsOf(manager: SessionManager): ManagerInternals {
  return manager as unknown as ManagerInternals;
}

async function spawnSession(manager: SessionManager, taskId: string, overrides: Partial<SpawnSessionInput> = {}) {
  const mock = createMockPty();
  vi.mocked(pty.spawn).mockReturnValue(mock.mockPty as unknown as pty.IPty);
  const session = await manager.spawn({ taskId, command: '', cwd: tmpDir, exitSequence: EXIT_SEQUENCE, ...overrides });
  return { session, ...mock };
}

function spawnShellPane(manager: SessionManager, ownerTaskId: string) {
  return spawnSession(manager, `shell-${ownerTaskId}`, {
    transient: true,
    shellFor: { kind: 'task', taskId: ownerTaskId },
    processTag: ownerTaskId,
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers();
  shutdownState.shuttingDown = false;
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-shell-pane-'));
});

afterEach(() => {
  shutdownState.shuttingDown = false;
  vi.useRealTimers();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('kill() of a young shell pane', () => {
  it('types nothing into the shell and kills it at once, where a young agent row is typed into and parked', async () => {
    const manager = new SessionManager();
    const shell = await spawnShellPane(manager, 'task-owner');
    const agent = await spawnSession(manager, 'task-agent');
    const shellWritesBefore = shell.mockPty.write.mock.calls.length;
    const agentWritesBefore = agent.mockPty.write.mock.calls.length;

    manager.kill(shell.session.id);
    manager.kill(agent.session.id);

    expect(shell.mockPty.write.mock.calls.slice(shellWritesBefore)).toEqual([]);
    expect(shell.mockPty.kill).toHaveBeenCalledTimes(1);
    // The agent is the control: it is young, so it gets its exit sequence and the grace.
    expect(agent.mockPty.write.mock.calls.slice(agentWritesBefore).map((call) => call[0])).toEqual(EXIT_SEQUENCE);
    expect(agent.mockPty.kill).not.toHaveBeenCalled();

    manager.killAll();
  });
});

describe('the activity engine and a shell pane', () => {
  it('hears no pty idle or data signal for a shell pane, and both for an agent row', async () => {
    const manager = new SessionManager();
    const shell = await spawnShellPane(manager, 'task-owner');
    const agent = await spawnSession(manager, 'task-agent');
    const internals = internalsOf(manager);
    const notifyIdle = vi.spyOn(internals.telemetry, 'notifyPtyIdle').mockImplementation(() => {});
    const notifyData = vi.spyOn(internals.telemetry, 'notifyPtyData').mockImplementation(() => {});

    internals.handleHostEvent({ type: 'ptyIdle', sessionId: shell.session.id });
    internals.handleHostEvent({ type: 'ptyData', sessionId: shell.session.id });
    expect(notifyIdle).not.toHaveBeenCalled();
    expect(notifyData).not.toHaveBeenCalled();

    internals.handleHostEvent({ type: 'ptyIdle', sessionId: agent.session.id });
    internals.handleHostEvent({ type: 'ptyData', sessionId: agent.session.id });
    expect(notifyIdle).toHaveBeenCalledWith(agent.session.id);
    expect(notifyData).toHaveBeenCalledWith(agent.session.id);

    manager.killAll();
  });
});

describe('a shell pane whose PTY exits', () => {
  it('removes its row and announces session-removed, the next Show starting a new shell', async () => {
    const manager = new SessionManager();
    const shell = await spawnShellPane(manager, 'task-owner');
    const removedIds: string[] = [];
    manager.on('session-removed', (sessionId: string) => removedIds.push(sessionId));

    shell.triggerExit(0);

    expect(removedIds).toEqual([shell.session.id]);
    expect(manager.getSession(shell.session.id)).toBeUndefined();
  });

  it('keeps an agent row after its PTY exits: only a shell pane ends with its PTY', async () => {
    const manager = new SessionManager();
    const agent = await spawnSession(manager, 'task-agent');
    const removedIds: string[] = [];
    manager.on('session-removed', (sessionId: string) => removedIds.push(sessionId));

    agent.triggerExit(0);

    expect(removedIds).toEqual([]);
    expect(manager.getSession(agent.session.id)).toBeDefined();
  });

  it('leaves its row alone during a quit, which kills every PTY itself', async () => {
    const manager = new SessionManager();
    const shell = await spawnShellPane(manager, 'task-owner');
    const removedIds: string[] = [];
    manager.on('session-removed', (sessionId: string) => removedIds.push(sessionId));

    shutdownState.shuttingDown = true;
    shell.triggerExit(0);

    expect(removedIds).toEqual([]);
    expect(manager.getSession(shell.session.id)).toBeDefined();
  });
});

describe('the spawn slot a shell pane does not take', () => {
  it('reserves no slot while its spawn is in flight, where an agent spawn reserves one', async () => {
    const manager = new SessionManager();
    const internals = internalsOf(manager);
    const countsSeenInDoSpawn: number[] = [];
    vi.spyOn(internals, 'doSpawn').mockImplementation(async () => {
      countsSeenInDoSpawn.push(internals.spawningCount);
      return {};
    });

    await manager.spawn({ taskId: 'shell-owner', command: '', cwd: tmpDir, transient: true, shellFor: { kind: 'task', taskId: 'owner' } });
    await manager.spawn({ taskId: 'task-agent', command: '', cwd: tmpDir });

    expect(countsSeenInDoSpawn).toEqual([0, 1]);
    expect(internals.spawningCount).toBe(0);
  });
});
