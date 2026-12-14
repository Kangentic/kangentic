import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type Database from 'better-sqlite3';
import type { Project, SpawnSessionInput } from '../../src/shared/types';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { openTestDatabase } from './helpers/test-database';

let database: Database.Database;
vi.mock('../../src/main/db/database', () => ({
  getExistingProjectDb: () => database,
  getProjectDb: () => database,
}));
vi.mock('../../src/main/shutdown-state', () => ({ isShuttingDown: () => false }));
const registeredAgent = vi.hoisted(() => ({ get: vi.fn((): { name: string } | undefined => ({ name: 'codex' })) }));
vi.mock('../../src/main/agent/agent-registry', () => ({ agentRegistry: registeredAgent }));
const resolvedLaunch = vi.hoisted(() => ({
  resolve: vi.fn(async (): Promise<unknown> => ({
    remote: { hostId: 'host', cwd: '/srv/project', shellName: 'bash' },
    place: { kind: 'ssh', hostId: 'host', home: '/home/agent', shellName: 'bash', localHome: '/mirror', roots: [] },
  })),
}));
vi.mock('../../src/main/remote/remote-launch', () => ({
  resolveRemoteLaunch: () => resolvedLaunch.resolve(),
}));
vi.mock('../../src/main/remote/remote-report', () => ({ remoteHostReporter: { report: vi.fn() } }));

import {
  endRemoteCommandTerminal,
  listRemoteCommandTerminals,
  recordRemoteCommandTerminal,
  recoverRemoteCommandTerminals,
  remoteCommandTerminalSlots,
  settleFailedRemoteCommandTerminal,
  updateRemoteCommandTerminalConversation,
} from '../../src/main/ipc/helpers/remote-command-terminals';

const project = { id: 'project', path: '/checkout', remote: { hostId: 'host', path: '/srv/project' } } as Project;
const original = { sessionId: 'terminal', taskId: 'tag', projectId: project.id, alive: true };
const input: SpawnSessionInput = {
  id: original.sessionId,
  taskId: 'tag',
  projectId: project.id,
  cwd: project.path,
  remote: { hostId: 'host', cwd: '/srv/project', shellName: 'bash' },
  // This value must never enter durable recovery state.
  command: 'synthetic-opening-prompt',
  startPath: 'command_terminal',
  agentName: 'codex',
  commandTerminalSlot: 'slot-2',
  hasUserInput: true,
};

function makeContext() {
  const snapshot = vi.fn(async () => ({ sessions: [original] }));
  const adopt = vi.fn(async (_input: Partial<SpawnSessionInput>): Promise<{ id: string } | null> => ({ id: original.sessionId }));
  const context = {
    remoteHosting: { status: new Map([['host', { state: 'connected' }]]), hostService: { snapshot } },
    sessionManager: { getSession: () => undefined, adoptRemoteSession: adopt },
  } as unknown as IpcContext;
  return { context, snapshot, adopt };
}

describe('a remote Command Terminal after desktop quit', () => {
  beforeEach(() => {
    database = openTestDatabase();
    runProjectMigrations(database);
  });
  afterEach(() => database?.close());

  it('adopts the same live PTY into its saved slot, even before the agent reports an id', async () => {
    const release = recordRemoteCommandTerminal(input);
    const { context, snapshot, adopt } = makeContext();
    await recoverRemoteCommandTerminals(context, project);
    expect(snapshot).not.toHaveBeenCalled();
    release();

    await Promise.all([recoverRemoteCommandTerminals(context, project), recoverRemoteCommandTerminals(context, project)]);
    expect(remoteCommandTerminalSlots(project.id)).toEqual(new Set(['slot-2']));
    expect(JSON.stringify(listRemoteCommandTerminals(project.id))).not.toContain(input.command);
    expect(adopt).toHaveBeenCalledTimes(1);
    expect(adopt).toHaveBeenCalledWith(expect.objectContaining({
      id: original.sessionId,
      command: '',
      transient: true,
      taskId: 'tag',
      commandTerminalSlot: 'slot-2',
      agentSessionId: null,
      hasUserInput: true,
    }));
  });

  it('saves the conversation the agent names after its start, and takes the terminal back with it', async () => {
    recordRemoteCommandTerminal(input)();
    updateRemoteCommandTerminalConversation(project.id, original.sessionId, 'conversation-new');
    expect(listRemoteCommandTerminals(project.id).map((record) => record.agentSessionId)).toEqual(['conversation-new']);

    const { context, adopt } = makeContext();
    await recoverRemoteCommandTerminals(context, project);
    expect(adopt).toHaveBeenCalledWith(expect.objectContaining({ agentSessionId: 'conversation-new' }));
  });

  it('holds the slot through a failed rebind until a host snapshot confirms exit', async () => {
    recordRemoteCommandTerminal(input)();
    const { context, snapshot, adopt } = makeContext();
    adopt.mockResolvedValue(null);
    await recoverRemoteCommandTerminals(context, project);
    expect(snapshot).toHaveBeenCalledTimes(2);
    expect(remoteCommandTerminalSlots(project.id)).toEqual(new Set(['slot-2']));

    snapshot.mockResolvedValue({ sessions: [] });
    await recoverRemoteCommandTerminals(context, project);
    expect(adopt).toHaveBeenCalledTimes(1);
    expect(remoteCommandTerminalSlots(project.id)).toEqual(new Set());
  });

  it('leaves a PTY with mismatched ownership alone', async () => {
    recordRemoteCommandTerminal(input)();
    const { context, snapshot, adopt } = makeContext();
    snapshot.mockResolvedValue({ sessions: [{ ...original, projectId: 'different-project' }] });
    await recoverRemoteCommandTerminals(context, project);
    expect(adopt).not.toHaveBeenCalled();
    expect(remoteCommandTerminalSlots(project.id)).toEqual(new Set(['slot-2']));
  });

  it('frees the slot of a live PTY whose agent this app can no longer adopt', async () => {
    recordRemoteCommandTerminal(input)();
    const { context, adopt } = makeContext();
    registeredAgent.get.mockReturnValueOnce(undefined);
    await recoverRemoteCommandTerminals(context, project);
    expect(adopt).not.toHaveBeenCalled();
    expect(remoteCommandTerminalSlots(project.id)).toEqual(new Set());
  });

  it('frees the slot of a live PTY whose saved slot is not a valid slot id', async () => {
    // Recording refuses a bad slot, so the row is one an older build left behind.
    recordRemoteCommandTerminal(input)();
    database.prepare('UPDATE remote_command_terminals SET slot = ? WHERE session_id = ?').run('not-a-slot', original.sessionId);
    const { context, adopt } = makeContext();
    await recoverRemoteCommandTerminals(context, project);
    expect(adopt).not.toHaveBeenCalled();
    expect(listRemoteCommandTerminals(project.id)).toEqual([]);
  });

  it('frees the slot of a live PTY when the project now resolves to a different host directory', async () => {
    recordRemoteCommandTerminal(input)();
    const { context, adopt } = makeContext();
    resolvedLaunch.resolve.mockResolvedValueOnce({
      remote: { hostId: 'host', cwd: '/srv/moved-project', shellName: 'bash' },
      place: { kind: 'ssh', hostId: 'host', home: '/home/agent', shellName: 'bash', localHome: '/mirror', roots: [] },
    });
    await recoverRemoteCommandTerminals(context, project);
    expect(adopt).not.toHaveBeenCalled();
    expect(remoteCommandTerminalSlots(project.id)).toEqual(new Set());
  });

  it('frees the slot of a live PTY when the project now resolves to a different host', async () => {
    recordRemoteCommandTerminal(input)();
    const { context, adopt } = makeContext();
    resolvedLaunch.resolve.mockResolvedValueOnce({
      remote: { hostId: 'other-host', cwd: '/srv/project', shellName: 'bash' },
      place: { kind: 'ssh', hostId: 'other-host', home: '/home/agent', shellName: 'bash', localHome: '/mirror', roots: [] },
    });
    await recoverRemoteCommandTerminals(context, project);
    expect(adopt).not.toHaveBeenCalled();
    expect(remoteCommandTerminalSlots(project.id)).toEqual(new Set());
  });

  it('frees the slot of a live PTY when the project no longer resolves to a remote launch', async () => {
    recordRemoteCommandTerminal(input)();
    const { context, adopt } = makeContext();
    resolvedLaunch.resolve.mockResolvedValueOnce(null);
    await recoverRemoteCommandTerminals(context, project);
    expect(adopt).not.toHaveBeenCalled();
    expect(remoteCommandTerminalSlots(project.id)).toEqual(new Set());
  });

  it('resolves without asking the host when hosting has no status book yet', async () => {
    recordRemoteCommandTerminal(input)();
    const { context, snapshot } = makeContext();
    const hosting = context.remoteHosting as unknown as { status?: unknown };
    delete hosting.status;
    await expect(recoverRemoteCommandTerminals(context, project)).resolves.toBeUndefined();
    expect(snapshot).not.toHaveBeenCalled();
    expect(remoteCommandTerminalSlots(project.id)).toEqual(new Set(['slot-2']));
  });

  it('holds each slot once, keeps a possibly live failed start and frees an explicitly ended terminal', async () => {
    recordRemoteCommandTerminal(input)();
    const { context, snapshot } = makeContext();

    expect(() => recordRemoteCommandTerminal({ ...input, id: 'another-pty' })).toThrow(/UNIQUE/);
    await settleFailedRemoteCommandTerminal(context, project, original.sessionId);
    expect(remoteCommandTerminalSlots(project.id)).toEqual(new Set(['slot-2']));
    snapshot.mockResolvedValue({ sessions: [] });
    await settleFailedRemoteCommandTerminal(context, project, original.sessionId);
    expect(remoteCommandTerminalSlots(project.id)).toEqual(new Set());

    recordRemoteCommandTerminal({ ...input, id: 'another-pty' })();
    endRemoteCommandTerminal(project.id, 'another-pty');
    expect(remoteCommandTerminalSlots(project.id)).toEqual(new Set());
  });
});
