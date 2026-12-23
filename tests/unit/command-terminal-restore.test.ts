/**
 * The pass that brings a project's running Command Terminals back after a
 * restart or a pty host crash (src/main/ipc/handlers/command-terminal-restore.ts),
 * over a real migrated project database and the real history record. Only the
 * start is a stand-in: what a start does with a restore is pinned in
 * transient-session-resume.test.ts.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type DatabaseType from 'better-sqlite3';

const hoisted = vi.hoisted(() => ({
  startCommandTerminal: vi.fn(),
  isCommandTerminalSlotStarting: vi.fn((_projectId: string, _slot: string) => false),
  reapTaskLeftovers: vi.fn(async (..._args: unknown[]) => ({ tasksLeftRunningInWorktree: new Set<string>() })),
  stopBackgroundSession: vi.fn(async () => undefined),
  listRemoteCommandTerminals: vi.fn<() => Array<{ hostId: string; sessionId: string }>>(),
  recoverRemoteCommandTerminals: vi.fn<() => Promise<void>>(),
  launchingRemoteTerminals: new Set<string>(),
  shuttingDown: false,
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: (...args: unknown[]) => unknown) => hoisted.handlers.set(channel, handler) },
}));

vi.mock('../../src/main/shutdown-state', () => ({ isShuttingDown: () => hoisted.shuttingDown }));
vi.mock('../../src/main/ipc/helpers/task-cleanup', () => ({ reapTaskLeftovers: hoisted.reapTaskLeftovers }));
vi.mock('../../src/main/ipc/helpers/command-terminal-background-session', () => ({
  stopEndedCommandTerminalBackgroundSession: hoisted.stopBackgroundSession,
}));
vi.mock('../../src/main/ipc/helpers/remote-command-terminals', () => ({
  listRemoteCommandTerminals: hoisted.listRemoteCommandTerminals,
  recoverRemoteCommandTerminals: hoisted.recoverRemoteCommandTerminals,
  isRemoteCommandTerminalLaunching: (sessionId: string) => hoisted.launchingRemoteTerminals.has(sessionId),
}));

// The browser cleanup's leaves, so the real `endCommandTerminalBrowserIfSlotEmpty`
// runs and its effect is observed on the lanes and the saved layout.
vi.mock('../../src/main/browser/browser-pane-registry', () => ({
  browserPaneRegistry: { getByTaskId: vi.fn(() => []), markDeliberateClose: vi.fn(), forgetIdleClose: vi.fn() },
}));
vi.mock('../../src/main/browser/browser-lane-manager', () => ({ destroyLanesForTask: vi.fn(() => 0) }));
vi.mock('../../src/main/browser/browser-url-store', () => ({ browserUrlStore: { clear: vi.fn() } }));
vi.mock('../../src/main/browser/command-terminal-browser-store', () => ({ commandTerminalBrowserStore: { clear: vi.fn() } }));
vi.mock('../../src/main/browser/viewport-override', () => ({ releaseViewportOverridesForSession: vi.fn(async () => undefined) }));
vi.mock('../../src/main/pop-out/pop-out-window-manager', () => ({
  popOutWindowManager: { has: vi.fn(() => false), close: vi.fn() },
}));
vi.mock('../../src/main/pop-out/window-broadcast', () => ({ broadcast: vi.fn() }));

vi.mock('../../src/main/ipc/handlers/transient-sessions', () => {
  class CommandTerminalStartError extends Error {
    constructor(readonly code: string, message: string) {
      super(message);
    }
  }
  return { CommandTerminalStartError, startCommandTerminal: hoisted.startCommandTerminal, isCommandTerminalSlotStarting: hoisted.isCommandTerminalSlotStarting };
});

import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { CommandTerminalHistoryRepository } from '../../src/main/db/repositories/command-terminal-history-repository';
import { CommandTerminalHistory } from '../../src/main/ipc/helpers/command-terminal-history';
import {
  claimCommandTerminalRestore,
  claimLostCommandTerminal,
  forgetCommandTerminalRestore,
  isRestorableAfterHostLoss,
  registerCommandTerminalRestoreHandlers,
  restoreLostCommandTerminals,
  skipCommandTerminalRestore,
  startCommandTerminalRestore,
  waitForCommandTerminalRestore,
  type LostCommandTerminal,
} from '../../src/main/ipc/handlers/command-terminal-restore';
import { CommandTerminalStartError } from '../../src/main/ipc/handlers/transient-sessions';
import { destroyLanesForTask } from '../../src/main/browser/browser-lane-manager';
import { commandTerminalBrowserStore } from '../../src/main/browser/command-terminal-browser-store';
import { broadcast } from '../../src/main/pop-out/window-broadcast';
import { commandTerminalBrowserOwner } from '../../src/shared/browser/browser-owner';
import { IPC } from '../../src/shared/ipc-channels';
import { PTY_HOST_LOST_EXIT_CODE } from '../../src/shared/pty/pty-host';
import type { Session, StoredCliTarget } from '../../src/shared/types';
import { openTestDatabase } from './helpers/test-database';

const PROJECT_ID = 'project-1';
const openDatabases: DatabaseType.Database[] = [];
const histories: CommandTerminalHistory[] = [];
const temporaryFolders: string[] = [];
const startMock = hoisted.startCommandTerminal;

class FakeSessions extends EventEmitter {
  readonly sessions = new Map<string, Session>();
  getSession(sessionId: string): Session | undefined {
    return this.sessions.get(sessionId);
  }
  getSessionAgentName(): string {
    return 'claude';
  }
  cliTarget: StoredCliTarget | null = null;
  getSessionCliTarget(): StoredCliTarget | null {
    return this.cliTarget;
  }
  listSessions(): Session[] {
    return [...this.sessions.values()];
  }
  /** Slots (`projectId::slot`) a terminal runs in once the restore pass is over. */
  readonly liveSlots = new Set<string>();
  findLiveCommandTerminalSession(projectId: string, slot: string): Session | undefined {
    return this.liveSlots.has(`${projectId}::${slot}`) ? ({ id: 'restored' } as Session) : undefined;
  }
  /** Task tags a session runs or is starting under. */
  readonly liveTags = new Set<string>();
  hasLiveOrStartingSession(taskId: string): boolean {
    return this.liveTags.has(taskId);
  }
}

interface SeedRow {
  id: string;
  slot?: string | null;
  tag?: string | null;
  grid?: { cols: number; rows: number } | null;
  ended?: boolean;
  touched?: boolean;
  updatedAt?: string;
}

/** The mocked class, typed as what the test throws. */
function startError(code: string): Error {
  return new (CommandTerminalStartError as never as new (code: string, message: string) => Error)(code, code);
}

function makeRig(options: { rows?: SeedRow[]; enabled?: boolean; folderGone?: boolean; remote?: boolean } = {}) {
  const database = openTestDatabase();
  openDatabases.push(database);
  runProjectMigrations(database);
  const repository = new CommandTerminalHistoryRepository(database);
  for (const row of options.rows ?? []) {
    const now = row.updatedAt ?? new Date().toISOString();
    database.prepare(`
      INSERT INTO command_terminal_history
        (agent_session_id, agent_name, cwd, started_at, touched_at, ended_at, updated_at, slot, task_tag, last_pty_cols, last_pty_rows)
      VALUES (?, 'claude', '/projects/demo', ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      row.id, now, row.touched === false ? null : now, row.ended ? now : null, now,
      row.slot ?? null, row.tag ?? null, row.grid?.cols ?? null, row.grid?.rows ?? null,
    );
  }
  const projectPath = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-restore-'));
  temporaryFolders.push(projectPath);
  if (options.folderGone) fs.rmSync(projectPath, { recursive: true, force: true });
  const sessions = new FakeSessions();
  const notifyChanged = vi.fn();
  const remote = options.remote ? { hostId: 'host', path: '/remote-checkout' } : undefined;
  const projectRepo = { getById: vi.fn((id: string) => (id === PROJECT_ID ? { id, path: projectPath, remote } : undefined)) };
  const configManager = { load: vi.fn(() => ({ agent: { autoResumeSessionsOnRestart: options.enabled ?? true } })) };
  const context = {
    projectRepo,
    configManager,
    sessionManager: sessions,
    mainWindow: { isDestroyed: () => false },
    commandTerminalHistory: undefined as CommandTerminalHistory | undefined,
  };
  const history = new CommandTerminalHistory({
    sessionManager: sessions,
    getRepository: () => repository,
    conversationAvailable: async () => true,
    notifyChanged,
    conversationEnded: vi.fn(),
    searchText: async () => ({ indexingOff: false, hits: [] }),
    claimRestore: (projectId) => claimCommandTerminalRestore(context as never, projectId),
  });
  history.start();
  histories.push(history);
  context.commandTerminalHistory = history;
  return { context: context as never, history, repository, notifyChanged, sessions, projectRepo, configManager, projectPath };
}

const startedIds = (): string[] => startMock.mock.calls.map(([, input]) => input.resumeAgentSessionId);

beforeEach(() => {
  vi.mocked(destroyLanesForTask).mockClear();
  vi.mocked(commandTerminalBrowserStore.clear).mockClear();
  vi.mocked(broadcast).mockClear();
  startMock.mockReset();
  startMock.mockImplementation(async (_context, input) => ({ slot: input.slot ?? 'slot-9', session: { id: 'session' } }));
  hoisted.reapTaskLeftovers.mockClear();
  hoisted.stopBackgroundSession.mockClear();
  hoisted.isCommandTerminalSlotStarting.mockReset();
  hoisted.isCommandTerminalSlotStarting.mockReturnValue(false);
  hoisted.listRemoteCommandTerminals.mockReset().mockReturnValue([]);
  hoisted.recoverRemoteCommandTerminals.mockReset().mockResolvedValue(undefined);
  hoisted.launchingRemoteTerminals.clear();
  hoisted.shuttingDown = false;
  hoisted.handlers.clear();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
  for (const history of histories.splice(0)) history.dispose();
  for (const database of openDatabases.splice(0)) database.close();
  for (const folder of temporaryFolders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});

describe('claimCommandTerminalRestore', () => {
  it('claims synchronously, so a list in the same tick neither ends a row nor offers it', async () => {
    const { context, history, repository } = makeRig({ rows: [{ id: 'conversation-a', slot: 'slot-1' }] });
    claimCommandTerminalRestore(context, PROJECT_ID);
    expect(await history.list(PROJECT_ID)).toEqual([]);
    expect(repository.get('conversation-a')?.ended_at).toBeNull();
  });

  it('runs from a list too, which starts nothing: only a cold open spawns', async () => {
    const { history, repository } = makeRig({ rows: [{ id: 'conversation-a' }] });
    expect(await history.list(PROJECT_ID)).toEqual([]);
    expect(repository.get('conversation-a')?.ended_at).toBeNull();
    expect(startMock).not.toHaveBeenCalled();
  });

  it('leaves every row to the list with the setting off, so the terminals land in Earlier', async () => {
    const { context, history, repository } = makeRig({ enabled: false, rows: [{ id: 'conversation-a', slot: 'slot-1' }] });
    await startCommandTerminalRestore(context, PROJECT_ID);
    expect(startMock).not.toHaveBeenCalled();
    expect((await history.list(PROJECT_ID)).map((entry) => entry.agentSessionId)).toEqual(['conversation-a']);
    expect(repository.get('conversation-a')?.ended_at).not.toBeNull();
  });

  it('claims nothing for a project whose folder is gone', async () => {
    const { context } = makeRig({ folderGone: true, rows: [{ id: 'conversation-a' }] });
    await startCommandTerminalRestore(context, PROJECT_ID);
    expect(startMock).not.toHaveBeenCalled();
  });

  it('takes the newest the cap holds, and leaves an older one to the list', async () => {
    const rows = ['1', '2', '3', '4', '5'].map((minute) => ({
      id: `conversation-${minute}`,
      updatedAt: `2026-11-01T10:0${minute}:00.000Z`,
    }));
    const { context, history } = makeRig({ rows });
    await startCommandTerminalRestore(context, PROJECT_ID);
    expect(startedIds().sort()).toEqual(['conversation-2', 'conversation-3', 'conversation-4', 'conversation-5']);
    expect((await history.list(PROJECT_ID)).map((entry) => entry.agentSessionId)).toEqual(['conversation-1']);
  });

  it('skips a conversation a phone resumed first', async () => {
    const { context, history } = makeRig({ rows: [{ id: 'conversation-a' }, { id: 'conversation-b' }] });
    history.claimResume(PROJECT_ID, 'conversation-a');
    await startCommandTerminalRestore(context, PROJECT_ID);
    expect(startedIds()).toEqual(['conversation-b']);
  });

  it('gives a place the cap holds to the next row when one of the newest is held by something else', async () => {
    // Five open rows, the cap is four. A row another start holds takes no place
    // in it, so the fifth-newest row is claimed in its stead.
    const rows = ['1', '2', '3', '4', '5'].map((minute) => ({
      id: `conversation-${minute}`,
      updatedAt: `2026-11-01T10:0${minute}:00.000Z`,
    }));
    const { context, history } = makeRig({ rows });
    expect(history.claimResume(PROJECT_ID, 'conversation-4')).toBe(true);

    await startCommandTerminalRestore(context, PROJECT_ID);

    expect(startedIds().sort()).toEqual(['conversation-1', 'conversation-2', 'conversation-3', 'conversation-5']);
  });

  describe('when the claim cannot read its rows', () => {
    it('does not throw, warns, and leaves the rows to the list', async () => {
      const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { context, history, projectRepo } = makeRig({ rows: [{ id: 'conversation-a' }] });
      projectRepo.getById.mockImplementation(() => { throw new Error('index database unreadable'); });

      expect(() => claimCommandTerminalRestore(context, PROJECT_ID)).not.toThrow();
      await expect(history.list(PROJECT_ID)).resolves.toMatchObject([{ agentSessionId: 'conversation-a' }]);

      expect(warnSpy).toHaveBeenCalledWith('[COMMAND_TERMINAL] restore claim failed (non-fatal):', 'index database unreadable');
      expect(startMock).not.toHaveBeenCalled();
    });

    it('answers a waiter at once, not at the ceiling', async () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        const { context, configManager } = makeRig({ rows: [{ id: 'conversation-a' }] });
        configManager.load.mockImplementation(() => { throw new Error('config unreadable'); });
        let finished = false;
        const wait = waitForCommandTerminalRestore(context, PROJECT_ID).then(() => { finished = true; });

        // Far short of the 10 s ceiling.
        await vi.advanceTimersByTimeAsync(1);

        expect(finished).toBe(true);
        await wait;
      } finally {
        vi.useRealTimers();
      }
    });
  });

  it('puts the row back in Earlier and starts nothing when the folder goes between the claim and the start', async () => {
    const { context, history, projectPath } = makeRig({ rows: [{ id: 'conversation-a', slot: 'slot-1' }] });
    claimCommandTerminalRestore(context, PROJECT_ID);
    fs.rmSync(projectPath, { recursive: true, force: true });

    await startCommandTerminalRestore(context, PROJECT_ID);

    expect(startMock).not.toHaveBeenCalled();
    expect((await history.list(PROJECT_ID)).map((entry) => entry.agentSessionId)).toEqual(['conversation-a']);
    expect(history.claimResume(PROJECT_ID, 'conversation-a')).toBe(true);
  });
});

describe('startCommandTerminalRestore', () => {
  it('restores in the saved slot with the saved tag and grid', async () => {
    const { context } = makeRig({ rows: [{ id: 'conversation-a', slot: 'slot-3', tag: 'tag-a', grid: { cols: 180, rows: 44 } }] });
    await startCommandTerminalRestore(context, PROJECT_ID);
    expect(startMock).toHaveBeenCalledWith(
      context,
      { projectId: PROJECT_ID, slot: 'slot-3', resumeAgentSessionId: 'conversation-a' },
      { processTag: 'tag-a', grid: { cols: 180, rows: 44 } },
    );
  });

  it('runs once per launch', async () => {
    const { context } = makeRig({ rows: [{ id: 'conversation-a' }] });
    await startCommandTerminalRestore(context, PROJECT_ID);
    await startCommandTerminalRestore(context, PROJECT_ID);
    expect(startMock).toHaveBeenCalledTimes(1);
  });

  it('starts saved slots first, so a row from before the column cannot take one', async () => {
    const { context } = makeRig({
      rows: [
        { id: 'no-slot', updatedAt: '2026-11-01T10:04:00.000Z' },
        { id: 'slot-two', slot: 'slot-2', updatedAt: '2026-11-01T10:03:00.000Z' },
        { id: 'slot-one', slot: 'slot-1', updatedAt: '2026-11-01T10:02:00.000Z' },
      ],
    });
    await startCommandTerminalRestore(context, PROJECT_ID);
    expect(startedIds()).toEqual(['slot-one', 'slot-two', 'no-slot']);
  });

  it('falls back to the lowest free slot when its own is taken', async () => {
    const { context } = makeRig({ rows: [{ id: 'conversation-a', slot: 'slot-1' }] });
    startMock.mockRejectedValueOnce(startError('slot-taken'));
    await startCommandTerminalRestore(context, PROJECT_ID);
    expect(startMock).toHaveBeenCalledTimes(2);
    expect(startMock.mock.calls[1][1]).toMatchObject({ slot: undefined, resumeAgentSessionId: 'conversation-a' });
  });

  it('gives a refused conversation back to Earlier, quietly, and goes on to the next', async () => {
    const { context, history } = makeRig({
      rows: [
        { id: 'gone', slot: 'slot-1' },
        { id: 'kept', slot: 'slot-2' },
      ],
    });
    startMock.mockRejectedValueOnce(startError('conversation-gone'));
    await expect(startCommandTerminalRestore(context, PROJECT_ID)).resolves.toBeUndefined();
    expect(startedIds()).toEqual(['gone', 'kept']);
    expect((await history.list(PROJECT_ID)).map((entry) => entry.agentSessionId)).toEqual(['gone']);
  });

  it('settles a claim on any failure, never rejecting', async () => {
    const { context, history } = makeRig({ rows: [{ id: 'conversation-a' }] });
    startMock.mockRejectedValueOnce(new Error('agent CLI not found'));
    await expect(startCommandTerminalRestore(context, PROJECT_ID)).resolves.toBeUndefined();
    expect(history.claimResume(PROJECT_ID, 'conversation-a')).toBe(true);
  });

  it('drops a duplicate tag, which no two live sessions may share', async () => {
    const { context } = makeRig({
      rows: [
        { id: 'first', slot: 'slot-1', tag: 'shared-tag' },
        { id: 'second', slot: 'slot-2', tag: 'shared-tag' },
      ],
    });
    await startCommandTerminalRestore(context, PROJECT_ID);
    expect(startMock.mock.calls[0][2]).toMatchObject({ processTag: 'shared-tag' });
    expect(startMock.mock.calls[1][2]).toMatchObject({ processTag: null });
  });

  it('starts nothing once the app is quitting, and still settles its claims', async () => {
    const { context, history } = makeRig({ rows: [{ id: 'conversation-a' }] });
    claimCommandTerminalRestore(context, PROJECT_ID);
    hoisted.shuttingDown = true;
    await startCommandTerminalRestore(context, PROJECT_ID);
    expect(startMock).not.toHaveBeenCalled();
    expect(history.claimResume(PROJECT_ID, 'conversation-a')).toBe(true);
  });

  it('keeps rows that saved no slot in their listed order, newest first, after the ones that did', async () => {
    const { context } = makeRig({
      rows: [
        { id: 'no-slot-oldest', updatedAt: '2026-11-01T10:01:00.000Z' },
        { id: 'slot-two', slot: 'slot-2', updatedAt: '2026-11-01T10:02:00.000Z' },
        { id: 'no-slot-middle', updatedAt: '2026-11-01T10:03:00.000Z' },
        { id: 'no-slot-newest', updatedAt: '2026-11-01T10:04:00.000Z' },
      ],
    });
    await startCommandTerminalRestore(context, PROJECT_ID);
    expect(startedIds()).toEqual(['slot-two', 'no-slot-newest', 'no-slot-middle', 'no-slot-oldest']);
  });

  it('starts one at a time, so a row with no slot sees what the row before it took', async () => {
    const { context } = makeRig({ rows: [{ id: 'first', slot: 'slot-1' }, { id: 'second' }] });
    let release: () => void = () => undefined;
    startMock.mockImplementationOnce(() => new Promise((resolve) => {
      release = () => resolve({ slot: 'slot-1', session: { id: 'session' } });
    }));
    const pass = startCommandTerminalRestore(context, PROJECT_ID);
    await vi.waitFor(() => expect(startMock).toHaveBeenCalledTimes(1));
    release();
    await pass;
    expect(startMock).toHaveBeenCalledTimes(2);
  });
});

describe('skipCommandTerminalRestore', () => {
  it('answers the panel at once, starts nothing, and leaves the claimed rows open for the owning instance', async () => {
    vi.useFakeTimers();
    try {
      const { context, repository } = makeRig({ rows: [{ id: 'conversation-a', slot: 'slot-1' }, { id: 'conversation-b', slot: 'slot-2' }] });
      claimCommandTerminalRestore(context, PROJECT_ID);
      let finished = false;
      const wait = waitForCommandTerminalRestore(context, PROJECT_ID).then(() => { finished = true; });
      await vi.advanceTimersByTimeAsync(0);
      expect(finished).toBe(false);

      skipCommandTerminalRestore(context, PROJECT_ID);

      // Far short of the 10 s ceiling, so it is the skip that answered.
      await vi.advanceTimersByTimeAsync(1);
      await wait;
      expect(finished).toBe(true);
      // A later start finds the pass settled and spawns nothing.
      await startCommandTerminalRestore(context, PROJECT_ID);
      expect(startMock).not.toHaveBeenCalled();
      // Neither row was stamped ended: another instance that owns them can still restore them.
      expect(repository.get('conversation-a')?.ended_at).toBeNull();
      expect(repository.get('conversation-b')?.ended_at).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('waitForCommandTerminalRestore', () => {
  it('keeps a saved SSH panel pending until its own host reconnects and reattaches the terminal', async () => {
    const { context, sessions } = makeRig({ remote: true });
    let hostConnected = false;
    hoisted.listRemoteCommandTerminals.mockReturnValue([{ hostId: 'host', sessionId: 'original-pty' }]);
    hoisted.recoverRemoteCommandTerminals.mockImplementation(async () => {
      if (hostConnected) sessions.sessions.set('original-pty', { status: 'running' } as Session);
    });
    await startCommandTerminalRestore(context, PROJECT_ID);

    const wait = waitForCommandTerminalRestore(context, PROJECT_ID);
    await vi.waitFor(() => expect(sessions.listenerCount('remote-link')).toBe(1));
    sessions.emit('remote-link', { hostId: 'another-host', state: 'connected' });
    expect(sessions.listenerCount('remote-link')).toBe(1);
    hostConnected = true;
    sessions.emit('remote-link', { hostId: 'host', state: 'connected' });

    await expect(wait).resolves.toBe(true);
    expect(sessions.listenerCount('remote-link')).toBe(0);
    expect(startMock).not.toHaveBeenCalled();
  });

  it('bounds each wait on an unavailable SSH host and skips it for a foreign project', async () => {
    vi.useFakeTimers();
    try {
      hoisted.listRemoteCommandTerminals.mockReturnValue([{ hostId: 'host', sessionId: 'original-pty' }]);
      const { context, sessions } = makeRig({ remote: true });
      await startCommandTerminalRestore(context, PROJECT_ID);
      const wait = waitForCommandTerminalRestore(context, PROJECT_ID);
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(wait).resolves.toBe(false);
      expect(sessions.listenerCount('remote-link')).toBe(0);

      const foreign = makeRig({ remote: true });
      skipCommandTerminalRestore(foreign.context, PROJECT_ID);
      await expect(waitForCommandTerminalRestore(foreign.context, PROJECT_ID)).resolves.toBe(true);
      expect(foreign.sessions.listenerCount('remote-link')).toBe(0);
      expect(hoisted.recoverRemoteCommandTerminals).not.toHaveBeenCalledWith(foreign.context, expect.anything());
    } finally {
      vi.useRealTimers();
    }
  });

  it('answers at once, as still running, while the SSH host link is down', async () => {
    // A panel open must not sit at the ceiling on every press while the host is
    // away, and the reopen must not read the early answer as "over with nothing back".
    hoisted.listRemoteCommandTerminals.mockReturnValue([{ hostId: 'host', sessionId: 'original-pty' }]);
    const { context, sessions } = makeRig({ remote: true });
    (context as { remoteHosting?: unknown }).remoteHosting = {
      status: new Map([['host', { state: 'reconnecting' }]]),
    };
    await startCommandTerminalRestore(context, PROJECT_ID);
    await expect(waitForCommandTerminalRestore(context, PROJECT_ID)).resolves.toBe(false);
    expect(sessions.listenerCount('remote-link')).toBe(0);
  });

  it.each(['reconnecting', 'unreachable', 'stopped'])(
    'answers still running the moment the link goes %s while a terminal is pending',
    async (state) => {
      hoisted.listRemoteCommandTerminals.mockReturnValue([{ hostId: 'host', sessionId: 'original-pty' }]);
      const { context, sessions } = makeRig({ remote: true });
      await startCommandTerminalRestore(context, PROJECT_ID);

      const wait = waitForCommandTerminalRestore(context, PROJECT_ID);
      await vi.waitFor(() => expect(sessions.listenerCount('remote-link')).toBe(1));
      sessions.emit('remote-link', { hostId: 'another-host', state });
      expect(sessions.listenerCount('remote-link')).toBe(1);
      sessions.emit('remote-link', { hostId: 'host', state });

      await expect(wait).resolves.toBe(false);
      expect(sessions.listenerCount('remote-link')).toBe(0);
    },
  );

  it('answers still running, and listens no more, when the take-back inside the wait throws', async () => {
    hoisted.listRemoteCommandTerminals.mockReturnValue([{ hostId: 'host', sessionId: 'original-pty' }]);
    const { context, sessions } = makeRig({ remote: true });
    await startCommandTerminalRestore(context, PROJECT_ID);
    hoisted.recoverRemoteCommandTerminals.mockRejectedValueOnce(new TypeError('host status unreadable'));

    await expect(waitForCommandTerminalRestore(context, PROJECT_ID)).resolves.toBe(false);
    expect(sessions.listenerCount('remote-link')).toBe(0);
  });

  it('does not wait on an SSH terminal whose start is still in flight', async () => {
    // A new remote terminal is recorded before its PTY runs; no take-back adopts it,
    // so counting it would hold every panel open to the ceiling.
    hoisted.listRemoteCommandTerminals.mockReturnValue([{ hostId: 'host', sessionId: 'launching-pty' }]);
    hoisted.launchingRemoteTerminals.add('launching-pty');
    const { context, sessions } = makeRig({ remote: true });
    await startCommandTerminalRestore(context, PROJECT_ID);
    await expect(waitForCommandTerminalRestore(context, PROJECT_ID)).resolves.toBe(true);
    expect(sessions.listenerCount('remote-link')).toBe(0);
  });

  it('still restores the local conversations when the SSH take-back throws', async () => {
    hoisted.recoverRemoteCommandTerminals.mockRejectedValueOnce(new TypeError('host status unreadable'));
    const { context } = makeRig({ remote: true, rows: [{ id: 'conversation-a', slot: 'slot-1' }] });
    await expect(startCommandTerminalRestore(context, PROJECT_ID)).resolves.toBeUndefined();
    expect(startedIds()).toEqual(['conversation-a']);
  });

  it('resolves once the start is over', async () => {
    const { context } = makeRig({ rows: [{ id: 'conversation-a' }] });
    let finished = false;
    const wait = waitForCommandTerminalRestore(context, PROJECT_ID).then(() => { finished = true; });
    await Promise.resolve();
    expect(finished).toBe(false);
    await startCommandTerminalRestore(context, PROJECT_ID);
    await wait;
    expect(finished).toBe(true);
  });

  it('answers at once with nothing to restore, and says the restore is over', async () => {
    const { context } = makeRig();
    await expect(waitForCommandTerminalRestore(context, PROJECT_ID)).resolves.toBe(true);
  });

  it('says the restore is over once the start has finished', async () => {
    const { context } = makeRig({ rows: [{ id: 'conversation-a' }] });
    const wait = waitForCommandTerminalRestore(context, PROJECT_ID);
    await startCommandTerminalRestore(context, PROJECT_ID);
    await expect(wait).resolves.toBe(true);
  });

  it('never leaves the panel waiting past its ceiling, and says the restore is still running', async () => {
    // The panel's reopen reads this: "still running" must not look like "over
    // with nothing back", or a slow restore loses its panel and the record of it.
    vi.useFakeTimers();
    try {
      const { context } = makeRig({ rows: [{ id: 'conversation-a' }] });
      const wait = waitForCommandTerminalRestore(context, PROJECT_ID);
      await vi.advanceTimersByTimeAsync(10_000);
      await expect(wait).resolves.toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('is what the IPC channel answers, and an unknown project opens nothing', async () => {
    const { context } = makeRig();
    registerCommandTerminalRestoreHandlers(context);
    const handler = hoisted.handlers.get(IPC.COMMAND_TERMINAL_RESTORE_WAIT);
    await expect(handler?.(null, PROJECT_ID)).resolves.toBe(true);
    await expect(handler?.(null, 'no-such-project')).resolves.toBe(true);
    await expect(handler?.(null, 42)).resolves.toBe(true);
  });

  it('forgets a deleted project, so one re-added at its id gets a pass', async () => {
    const { context, history } = makeRig({ rows: [{ id: 'conversation-a' }] });
    await startCommandTerminalRestore(context, PROJECT_ID);
    history.settleResume(PROJECT_ID, 'conversation-a', null);
    forgetCommandTerminalRestore(context, PROJECT_ID);
    await startCommandTerminalRestore(context, PROJECT_ID);
    expect(startMock).toHaveBeenCalledTimes(2);
  });
});

describe('a pty host crash', () => {
  function lostTerminal(overrides: Partial<Session> = {}): Session {
    return {
      id: 'terminal-1',
      taskId: 'tag-1',
      projectId: PROJECT_ID,
      status: 'exited',
      exitCode: PTY_HOST_LOST_EXIT_CODE,
      transient: true,
      agentSessionId: 'conversation-a',
      hasUserInput: true,
      ...overrides,
    } as Session;
  }

  it('restores a terminal it took down that someone used', () => {
    const { context } = makeRig();
    expect(isRestorableAfterHostLoss(context, lostTerminal())).toBe(true);
  });

  it.each([
    ['one that exited on its own', { exitCode: 1 }],
    ['one nobody used', { hasUserInput: undefined }],
    ['one with no conversation yet', { agentSessionId: null }],
    ['a workflow agent', { workflowId: 'workflow-1' }],
    ["a task's session", { transient: false }],
  ])('leaves %s', (_name, overrides) => {
    const { context } = makeRig();
    expect(isRestorableAfterHostLoss(context, lostTerminal(overrides))).toBe(false);
  });

  it('leaves everything with the setting off', () => {
    const { context } = makeRig({ enabled: false });
    expect(isRestorableAfterHostLoss(context, lostTerminal())).toBe(false);
  });

  function claimed(context: never, overrides: Partial<Session> = {}): LostCommandTerminal {
    const lost = claimLostCommandTerminal(
      context,
      lostTerminal({ commandTerminalSlot: 'slot-2', cwd: '/projects/demo', shell: 'pwsh', ...overrides }),
    );
    if (!lost) throw new Error('expected the terminal to be claimed');
    return lost;
  }

  it("claims in the removal's own emit, so the row never shows in Earlier while the host restarts", async () => {
    const { context, history } = makeRig({ rows: [{ id: 'conversation-a', ended: true }] });
    expect(claimed(context)).toMatchObject({ agentSessionId: 'conversation-a', claimed: true });
    expect(await history.list(PROJECT_ID)).toEqual([]);
  });

  it('claims nothing for a terminal that does not come back', () => {
    const { context } = makeRig({ rows: [{ id: 'conversation-a', ended: true }] });
    expect(claimLostCommandTerminal(context, lostTerminal({ hasUserInput: undefined }))).toBeNull();
    expect(claimLostCommandTerminal(context, undefined)).toBeNull();
  });

  it('restores what it claimed, in the saved slot, and reaps nothing', async () => {
    const { context } = makeRig({ rows: [{ id: 'conversation-a', ended: true, slot: 'slot-2', tag: 'tag-1' }] });
    await restoreLostCommandTerminals(context, PROJECT_ID, [claimed(context)]);
    expect(startMock).toHaveBeenCalledWith(
      context,
      { projectId: PROJECT_ID, slot: 'slot-2', resumeAgentSessionId: 'conversation-a' },
      { processTag: 'tag-1', grid: null },
    );
    expect(hoisted.reapTaskLeftovers).not.toHaveBeenCalled();
  });

  it('reaps what a refused restore left running: the reaper skipped it, and it has ended', async () => {
    const { context } = makeRig({ rows: [{ id: 'conversation-a', ended: true, slot: 'slot-2', tag: 'tag-1' }] });
    startMock.mockRejectedValueOnce(startError('conversation-gone'));
    await restoreLostCommandTerminals(context, PROJECT_ID, [claimed(context)]);
    await vi.waitFor(() => expect(hoisted.reapTaskLeftovers).toHaveBeenCalledTimes(1));
    expect(hoisted.reapTaskLeftovers).toHaveBeenCalledWith(
      context,
      '/projects/demo',
      [{ id: 'tag-1', worktree_path: null, title: 'Command Terminal 2' }],
      { wslDistros: [], skipStopScript: true, caller: 'lost_command_terminal', reportHold: expect.anything(), onIncomplete: expect.any(Function) },
    );
    // The CLI stops a conversation's background session before the reap, as at any end.
    expect(hoisted.stopBackgroundSession).toHaveBeenCalledTimes(1);
    expect(hoisted.stopBackgroundSession.mock.invocationCallOrder[0]).toBeLessThan(hoisted.reapTaskLeftovers.mock.invocationCallOrder[0]);
  });

  it('reaps a terminal whose claim was refused: a Resume click got there first', async () => {
    const { context, history } = makeRig({ rows: [{ id: 'conversation-a', ended: true }] });
    history.claimResume(PROJECT_ID, 'conversation-a');
    const lost = claimed(context);
    expect(lost.claimed).toBe(false);
    await restoreLostCommandTerminals(context, PROJECT_ID, [lost]);
    expect(startMock).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(hoisted.reapTaskLeftovers).toHaveBeenCalledTimes(1));
    // The claim is the other start's, and stays.
    expect(history.claimResume(PROJECT_ID, 'conversation-a')).toBe(false);
  });

  it('lets go of a claim whose row went, and reaps', async () => {
    const { context, history } = makeRig();
    const lost = claimed(context);
    await restoreLostCommandTerminals(context, PROJECT_ID, [lost]);
    expect(startMock).not.toHaveBeenCalled();
    expect(history.claimResume(PROJECT_ID, 'conversation-a')).toBe(true);
    await vi.waitFor(() => expect(hoisted.reapTaskLeftovers).toHaveBeenCalledTimes(1));
  });

  describe("the lost terminal's Browser pane", () => {
    const OWNER = commandTerminalBrowserOwner(PROJECT_ID, 'slot-2');

    it('ends the slot browser when no terminal came back to the slot', async () => {
      const { context, projectPath } = makeRig({ rows: [{ id: 'conversation-a', ended: true, slot: 'slot-2' }] });
      startMock.mockRejectedValueOnce(startError('conversation-gone'));
      await restoreLostCommandTerminals(context, PROJECT_ID, [claimed(context)]);

      expect(destroyLanesForTask).toHaveBeenCalledWith(OWNER);
      expect(commandTerminalBrowserStore.clear).toHaveBeenCalledWith(projectPath, 'slot-2');
      expect(broadcast).toHaveBeenCalledWith(expect.anything(), IPC.BROWSER_PANE_CLOSE_REQUEST, PROJECT_ID, [OWNER]);
    });

    it('keeps the slot browser when a terminal runs in the slot after the pass', async () => {
      const { context, sessions } = makeRig({ rows: [{ id: 'conversation-a', ended: true, slot: 'slot-2' }] });
      sessions.liveSlots.add(`${PROJECT_ID}::slot-2`);
      await restoreLostCommandTerminals(context, PROJECT_ID, [claimed(context)]);

      expect(destroyLanesForTask).not.toHaveBeenCalled();
      expect(commandTerminalBrowserStore.clear).not.toHaveBeenCalled();
      expect(broadcast).not.toHaveBeenCalled();
    });

    it('ends nothing while the app is quitting, so the restart restore keeps the layout', async () => {
      const { context } = makeRig({ rows: [{ id: 'conversation-a', ended: true, slot: 'slot-2' }] });
      startMock.mockRejectedValueOnce(startError('conversation-gone'));
      const lost = claimed(context);
      hoisted.shuttingDown = true;
      await restoreLostCommandTerminals(context, PROJECT_ID, [lost]);

      expect(destroyLanesForTask).not.toHaveBeenCalled();
      expect(commandTerminalBrowserStore.clear).not.toHaveBeenCalled();
    });
  });

  it('reaps nothing once the app is quitting, as for any end', async () => {
    const { context } = makeRig({ rows: [{ id: 'conversation-a', ended: true }] });
    const lost = claimed(context);
    hoisted.shuttingDown = true;
    await restoreLostCommandTerminals(context, PROJECT_ID, [lost]);
    expect(hoisted.reapTaskLeftovers).not.toHaveBeenCalled();
  });

  it("names the distro of a WSL shell, so the refused terminal's leftovers are reaped inside it", async () => {
    const { context } = makeRig({ rows: [{ id: 'conversation-a', ended: true, slot: 'slot-2', tag: 'tag-1' }] });
    const lost = claimed(context, { shell: 'wsl -d Ubuntu' });
    expect(lost.wslDistros).toEqual(['Ubuntu']);

    startMock.mockRejectedValueOnce(startError('conversation-gone'));
    await restoreLostCommandTerminals(context, PROJECT_ID, [lost]);

    await vi.waitFor(() => expect(hoisted.reapTaskLeftovers).toHaveBeenCalledTimes(1));
    expect(hoisted.reapTaskLeftovers).toHaveBeenCalledWith(
      context,
      '/projects/demo',
      expect.anything(),
      { wslDistros: ['Ubuntu'], skipStopScript: true, caller: 'lost_command_terminal', reportHold: expect.anything(), onIncomplete: expect.any(Function) },
    );
  });

  it('names no distro for a shell that is not WSL', () => {
    const { context } = makeRig({ rows: [{ id: 'conversation-a', ended: true }] });
    expect(claimed(context, { shell: 'bash' }).wslDistros).toEqual([]);
  });

  it("carries the CLI's place the registry holds into the background session stop", () => {
    const { context, sessions } = makeRig({ rows: [{ id: 'conversation-a', ended: true }] });
    sessions.cliTarget = { kind: 'wsl', distro: 'Ubuntu' };

    const lost = claimed(context);

    expect(lost.ended).toEqual({
      agentName: 'claude',
      agentSessionId: 'conversation-a',
      cwd: '/projects/demo',
      cliTarget: { kind: 'wsl', distro: 'Ubuntu' },
    });
  });

  it('has no CLI place when the registry holds none', () => {
    const { context } = makeRig({ rows: [{ id: 'conversation-a', ended: true }] });
    expect(claimed(context).ended.cliTarget).toBeNull();
  });

  it('warns and rejects nothing when the background session stop fails', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { context } = makeRig({ rows: [{ id: 'conversation-a', ended: true }] });
    hoisted.stopBackgroundSession.mockRejectedValueOnce(new Error('claude stop failed'));
    startMock.mockRejectedValueOnce(startError('conversation-gone'));

    // An unhandled rejection from the fire-and-forget reap fails the whole run.
    await expect(restoreLostCommandTerminals(context, PROJECT_ID, [claimed(context)])).resolves.toBeUndefined();

    await vi.waitFor(() => expect(warnSpy).toHaveBeenCalledWith(
      '[COMMAND_TERMINAL] leftover reap failed (non-fatal):',
      'claude stop failed',
    ));
    await new Promise<void>((resolve) => setImmediate(resolve));
  });

  describe('the later reap of a refused terminal whose first reap did not finish', () => {
    // Nothing else reaches a Command Terminal's tag, so one that did not finish runs once more.
    // Only setTimeout is faked: the rig's database and promises stay real, and a macrotask flush
    // (setImmediate, never faked) settles every pending reap step.
    const flush = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));
    const RETRY_DELAY_MS = 60_000;

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const signalIncompleteOnce = (): void => {
      hoisted.reapTaskLeftovers.mockImplementationOnce(async (...args: unknown[]) => {
        (args[3] as { onIncomplete: () => void }).onIncomplete();
        return { tasksLeftRunningInWorktree: new Set<string>() };
      });
    };

    async function refuseRestoreWithIncompleteFirstReap() {
      const rig = makeRig({ rows: [{ id: 'conversation-a', ended: true, slot: 'slot-2', tag: 'tag-1' }] });
      startMock.mockRejectedValueOnce(startError('conversation-gone'));
      signalIncompleteOnce();
      await restoreLostCommandTerminals(rig.context, PROJECT_ID, [claimed(rig.context)]);
      await flush();
      expect(hoisted.reapTaskLeftovers).toHaveBeenCalledTimes(1);
      return rig;
    }

    it('reaps once more after the delay with the same arguments and does not stop the background session again', async () => {
      // Red-green: drop the setTimeout block and the second reap never happens; drop the `attempt === 'first'`
      // guard and the background session is stopped twice.
      const { context } = await refuseRestoreWithIncompleteFirstReap();
      expect(vi.getTimerCount()).toBe(1);

      await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS - 1);
      expect(hoisted.reapTaskLeftovers).toHaveBeenCalledTimes(1);

      await vi.advanceTimersByTimeAsync(1);
      await flush();
      expect(hoisted.reapTaskLeftovers).toHaveBeenCalledTimes(2);
      expect(hoisted.reapTaskLeftovers.mock.calls[1]).toEqual([
        context,
        '/projects/demo',
        [{ id: 'tag-1', worktree_path: null, title: 'Command Terminal 2' }],
        { wslDistros: [], skipStopScript: true, caller: 'lost_command_terminal', reportHold: expect.anything(), onIncomplete: expect.any(Function) },
      ]);
      // Both reaps share one hold, so the first one's failure waits for the later one (Sentry DESKTOP-71).
      const holdOf = (call: unknown[]): unknown => (call[3] as { reportHold: unknown }).reportHold;
      expect(holdOf(hoisted.reapTaskLeftovers.mock.calls[1])).toBe(holdOf(hoisted.reapTaskLeftovers.mock.calls[0]));
      expect(hoisted.stopBackgroundSession).toHaveBeenCalledTimes(1);
    });

    it('schedules nothing after a first reap that finished', async () => {
      const { context } = makeRig({ rows: [{ id: 'conversation-a', ended: true, slot: 'slot-2', tag: 'tag-1' }] });
      startMock.mockRejectedValueOnce(startError('conversation-gone'));
      await restoreLostCommandTerminals(context, PROJECT_ID, [claimed(context)]);
      await flush();
      expect(hoisted.reapTaskLeftovers).toHaveBeenCalledTimes(1);

      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS * 2);
      await flush();
      expect(hoisted.reapTaskLeftovers).toHaveBeenCalledTimes(1);
    });

    it('also reaps once more when the first reap threw', async () => {
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { context } = makeRig({ rows: [{ id: 'conversation-a', ended: true, slot: 'slot-2', tag: 'tag-1' }] });
      startMock.mockRejectedValueOnce(startError('conversation-gone'));
      hoisted.reapTaskLeftovers.mockRejectedValueOnce(new Error('reap exploded'));
      await restoreLostCommandTerminals(context, PROJECT_ID, [claimed(context)]);
      await flush();

      await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
      await flush();
      expect(hoisted.reapTaskLeftovers).toHaveBeenCalledTimes(2);
    });

    it('never schedules a third reap when the later one is incomplete too', async () => {
      await refuseRestoreWithIncompleteFirstReap();
      signalIncompleteOnce();

      await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
      await flush();
      expect(hoisted.reapTaskLeftovers).toHaveBeenCalledTimes(2);

      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS * 3);
      await flush();
      expect(hoisted.reapTaskLeftovers).toHaveBeenCalledTimes(2);
    });

    it('skips the later reap when the app is quitting', async () => {
      await refuseRestoreWithIncompleteFirstReap();
      hoisted.shuttingDown = true;
      await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
      await flush();
      expect(hoisted.reapTaskLeftovers).toHaveBeenCalledTimes(1);
    });

    it('skips the later reap when a session runs or starts under the tag again', async () => {
      const { sessions } = await refuseRestoreWithIncompleteFirstReap();
      sessions.liveTags.add('tag-1');
      await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
      await flush();
      expect(hoisted.reapTaskLeftovers).toHaveBeenCalledTimes(1);
    });

    it('skips the later reap while a start still holds the terminal\'s slot', async () => {
      await refuseRestoreWithIncompleteFirstReap();
      hoisted.isCommandTerminalSlotStarting.mockImplementation((projectId: string, slot: string) => projectId === PROJECT_ID && slot === 'slot-2');
      await vi.advanceTimersByTimeAsync(RETRY_DELAY_MS);
      await flush();
      expect(hoisted.isCommandTerminalSlotStarting).toHaveBeenCalledWith(PROJECT_ID, 'slot-2');
      expect(hoisted.reapTaskLeftovers).toHaveBeenCalledTimes(1);
    });
  });

  describe('the panel waiting during a host loss', () => {
    const flush = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));
    function trackSettled(promise: Promise<unknown>): () => boolean {
      let settled = false;
      void promise.then(() => { settled = true; });
      return () => settled;
    }

    it('holds until the restore has finished, and answers after it', async () => {
      const { context } = makeRig({ rows: [{ id: 'conversation-a', ended: true, slot: 'slot-2' }] });
      let releaseStart: () => void = () => undefined;
      startMock.mockImplementationOnce(() => new Promise((resolve) => {
        releaseStart = () => resolve({ slot: 'slot-2', session: { id: 'session' } });
      }));
      const lost = claimed(context);
      const wait = waitForCommandTerminalRestore(context, PROJECT_ID);
      const isWaitOver = trackSettled(wait);

      const restore = restoreLostCommandTerminals(context, PROJECT_ID, [lost]);
      await vi.waitFor(() => expect(startMock).toHaveBeenCalledTimes(1));
      await flush();
      expect(isWaitOver()).toBe(false);

      releaseStart();
      await restore;
      await wait;
      expect(isWaitOver()).toBe(true);
    });

    it('answers after a restore that refuses its row, too', async () => {
      const { context } = makeRig({ rows: [{ id: 'conversation-a', ended: true, slot: 'slot-2' }] });
      let refuseStart: () => void = () => undefined;
      startMock.mockImplementationOnce(() => new Promise((_resolve, reject) => {
        refuseStart = () => reject(startError('conversation-gone'));
      }));
      const lost = claimed(context);
      const wait = waitForCommandTerminalRestore(context, PROJECT_ID);
      const isWaitOver = trackSettled(wait);

      const restore = restoreLostCommandTerminals(context, PROJECT_ID, [lost]);
      await vi.waitFor(() => expect(startMock).toHaveBeenCalledTimes(1));
      await flush();
      expect(isWaitOver()).toBe(false);

      refuseStart();
      await restore;
      await wait;
      expect(isWaitOver()).toBe(true);
    });

    it('is released when the project is forgotten', async () => {
      const { context } = makeRig({ rows: [{ id: 'conversation-a', ended: true }] });
      claimed(context);
      const wait = waitForCommandTerminalRestore(context, PROJECT_ID);
      const isWaitOver = trackSettled(wait);
      await flush();
      expect(isWaitOver()).toBe(false);

      forgetCommandTerminalRestore(context, PROJECT_ID);

      await wait;
      expect(isWaitOver()).toBe(true);
    });

    it('is still answered at the ceiling when the restore never finishes', async () => {
      vi.useFakeTimers();
      try {
        const { context } = makeRig({ rows: [{ id: 'conversation-a', ended: true }] });
        claimed(context);
        const wait = waitForCommandTerminalRestore(context, PROJECT_ID);
        const isWaitOver = trackSettled(wait);

        await vi.advanceTimersByTimeAsync(9_999);
        expect(isWaitOver()).toBe(false);

        await vi.advanceTimersByTimeAsync(1);
        await wait;
        expect(isWaitOver()).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    });
  });
});
