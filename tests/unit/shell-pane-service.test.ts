/**
 * The shell pane's main-side service (#1302). Pins where a shell starts (the
 * task's worktree, the project folder when the worktree is gone, the project
 * folder for a Command Terminal), the process tag it carries (its owner's, so
 * the owner's reap stops what it leaves), that a start is idempotent (two
 * quick presses start one shell), and that the shell is a transient session
 * with its own registry task id, so it never collides with the task's agent.
 * Also pins how session-owner classifies a shell against a Command Terminal.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const projectPathHolder = { value: '' };
const taskRows = new Map<string, { id: string; worktree_path: string | null }>();

vi.mock('../../src/main/ipc/helpers/project-repos', () => ({
  resolveProjectContext: vi.fn(() => ({ projectId: 'project-1', projectPath: projectPathHolder.value })),
  getProjectRepos: vi.fn(() => ({ tasks: { getById: (taskId: string) => taskRows.get(taskId) } })),
}));
vi.mock('../../src/main/remote/remote-launch', () => ({ resolveShellRemote: vi.fn(async () => null) }));

import { resolveShellRemote } from '../../src/main/remote/remote-launch';
import { startShellPane, endTaskShellPanes, endCommandTerminalShellPane } from '../../src/main/shell-pane/shell-pane-service';
import {
  findLiveShellPaneSession,
  isCommandTerminalSession,
  isShellPaneSession,
  shellPaneOwnerMatches,
} from '../../src/shared/sessions/session-owner';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { Session, SpawnSessionInput } from '../../src/shared/types';

function makeSession(overrides: Partial<Session>): Session {
  return {
    id: 'session-x',
    taskId: 'task-x',
    projectId: 'project-1',
    pid: null,
    status: 'running',
    shell: 'bash',
    cwd: '/work',
    startedAt: new Date().toISOString(),
    exitCode: null,
    ...overrides,
  } as Session;
}

function makeContext(liveSessions: Session[] = []) {
  const spawned: SpawnSessionInput[] = [];
  let releaseSpawn: () => void = () => undefined;
  const spawnGate = new Promise<void>((resolve) => { releaseSpawn = resolve; });
  const sessionManager = {
    listSessions: vi.fn(() => liveSessions),
    findLiveShellPane: vi.fn((projectId: string, owner: Session['shellFor']) =>
      owner ? findLiveShellPaneSession(liveSessions, projectId, owner) : undefined),
    spawn: vi.fn(async (input: SpawnSessionInput) => {
      spawned.push(input);
      const sessionId = `shell-${spawned.length}`;
      await spawnGate;
      const shell = makeSession({ id: sessionId, taskId: input.taskId, shellFor: input.shellFor, transient: true });
      // The registry holds the row from here, as SessionManager's does.
      liveSessions.push(shell);
      return shell;
    }),
    listShellPanesOfTask: vi.fn((taskId: string) =>
      liveSessions.filter((session) => session.shellFor?.kind === 'task' && session.shellFor.taskId === taskId)),
    listShellPanes: vi.fn((owner: NonNullable<Session['shellFor']>, projectId?: string) =>
      liveSessions.filter((session) => !!session.shellFor
        && shellPaneOwnerMatches(session.shellFor, owner)
        && (projectId === undefined || session.projectId === projectId))),
    endShellPane: vi.fn(async (sessionId: string) => {
      const index = liveSessions.findIndex((session) => session.id === sessionId);
      if (index !== -1) liveSessions.splice(index, 1);
    }),
  };
  const context = {
    sessionManager,
    projectRepo: { getById: vi.fn(() => ({ id: 'project-1', remote: null })) },
  } as unknown as IpcContext;
  return { context, sessionManager, spawned, releaseSpawn };
}

describe('startShellPane', () => {
  let scratchRoot: string;

  beforeEach(() => {
    scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-pane-service-'));
    projectPathHolder.value = path.join(scratchRoot, 'project');
    fs.mkdirSync(projectPathHolder.value);
    taskRows.clear();
  });

  afterEach(() => {
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  });

  it('starts a task\'s shell in its worktree, tagged with the task, under an id of its own', async () => {
    const worktreePath = path.join(scratchRoot, 'worktree');
    fs.mkdirSync(worktreePath);
    taskRows.set('task-1', { id: 'task-1', worktree_path: worktreePath });
    const { context, spawned, releaseSpawn } = makeContext();
    releaseSpawn();
    await startShellPane(context, 'project-1', { kind: 'task', taskId: 'task-1' });
    expect(spawned).toHaveLength(1);
    expect(spawned[0].cwd).toBe(worktreePath);
    expect(spawned[0].processTag).toBe('task-1');
    expect(spawned[0].transient).toBe(true);
    expect(spawned[0].shellFor).toEqual({ kind: 'task', taskId: 'task-1' });
    // Never the task's own id: the agent and the shell must not share a registry key.
    expect(spawned[0].taskId).not.toBe('task-1');
    expect(spawned[0].command).toBe('');
  });

  it('falls back to the project folder when the worktree folder is gone', async () => {
    taskRows.set('task-1', { id: 'task-1', worktree_path: path.join(scratchRoot, 'missing-worktree') });
    const { context, spawned, releaseSpawn } = makeContext();
    releaseSpawn();
    await startShellPane(context, 'project-1', { kind: 'task', taskId: 'task-1' });
    expect(spawned[0].cwd).toBe(projectPathHolder.value);
  });

  it('starts a Command Terminal\'s shell in the project folder with the terminal\'s tag', async () => {
    const terminal = makeSession({ id: 'terminal-1', taskId: 'terminal-tag', transient: true, commandTerminalSlot: 'slot-1' });
    const { context, spawned, releaseSpawn } = makeContext([terminal]);
    releaseSpawn();
    await startShellPane(context, 'project-1', { kind: 'command-terminal', slot: 'slot-1' });
    expect(spawned[0].cwd).toBe(projectPathHolder.value);
    expect(spawned[0].processTag).toBe('terminal-tag');
  });

  it('refuses a Command Terminal that is not running', async () => {
    const { context, releaseSpawn } = makeContext();
    releaseSpawn();
    await expect(startShellPane(context, 'project-1', { kind: 'command-terminal', slot: 'slot-9' })).rejects.toThrow('not running');
  });

  it('starts one shell for two quick presses, and answers with a live one', async () => {
    taskRows.set('task-1', { id: 'task-1', worktree_path: null });
    const { context, spawned, releaseSpawn } = makeContext();
    const first = startShellPane(context, 'project-1', { kind: 'task', taskId: 'task-1' });
    const second = startShellPane(context, 'project-1', { kind: 'task', taskId: 'task-1' });
    releaseSpawn();
    const [firstShell, secondShell] = await Promise.all([first, second]);
    expect(spawned).toHaveLength(1);
    expect(secondShell.id).toBe(firstShell.id);

    const live = makeSession({ id: 'shell-live', shellFor: { kind: 'task', taskId: 'task-2' }, transient: true });
    const withLive = makeContext([live]);
    expect((await startShellPane(withLive.context, 'project-1', { kind: 'task', taskId: 'task-2' })).id).toBe('shell-live');
    expect(withLive.spawned).toHaveLength(0);
  });
});

describe('a start that an end or a delete lands on', () => {
  beforeEach(() => {
    taskRows.clear();
    projectPathHolder.value = os.tmpdir();
  });

  it('a task end during a start waits for the start and ends the shell it made', async () => {
    taskRows.set('task-1', { id: 'task-1', worktree_path: null });
    const { context, sessionManager, releaseSpawn } = makeContext();
    const start = startShellPane(context, 'project-1', { kind: 'task', taskId: 'task-1' });
    const end = endTaskShellPanes(context, 'task-1');
    releaseSpawn();
    const shell = await start;
    await end;
    expect(sessionManager.endShellPane).toHaveBeenCalledWith(shell.id);
  });

  it('a Command Terminal end during a start waits for the start and ends the shell it made', async () => {
    const terminal = makeSession({ id: 'terminal-1', taskId: 'terminal-tag', transient: true, commandTerminalSlot: 'slot-1' });
    const { context, sessionManager, releaseSpawn } = makeContext([terminal]);
    const start = startShellPane(context, 'project-1', { kind: 'command-terminal', slot: 'slot-1' });
    const end = endCommandTerminalShellPane(context, 'project-1', 'slot-1');
    releaseSpawn();
    const shell = await start;
    await end;
    expect(sessionManager.endShellPane).toHaveBeenCalledWith(shell.id);
  });

  it('a task deleted while its shell started ends that shell and refuses', async () => {
    taskRows.set('task-1', { id: 'task-1', worktree_path: null });
    const { context, sessionManager, releaseSpawn } = makeContext();
    const start = startShellPane(context, 'project-1', { kind: 'task', taskId: 'task-1' });
    taskRows.delete('task-1');
    releaseSpawn();
    await expect(start).rejects.toThrow('no longer exists');
    expect(sessionManager.endShellPane).toHaveBeenCalledWith('shell-1');
  });
});

describe('endTaskShellPanes', () => {
  it('ends every shell the task owns and no other', async () => {
    const mine = makeSession({ id: 'shell-mine', shellFor: { kind: 'task', taskId: 'task-1' }, transient: true });
    const theirs = makeSession({ id: 'shell-theirs', shellFor: { kind: 'task', taskId: 'task-2' }, transient: true });
    const { context, sessionManager } = makeContext([mine, theirs]);
    await endTaskShellPanes(context, 'task-1');
    expect(sessionManager.endShellPane).toHaveBeenCalledTimes(1);
    expect(sessionManager.endShellPane).toHaveBeenCalledWith('shell-mine');
  });
});

describe('endCommandTerminalShellPane', () => {
  it('ends only the shells of the matching project\'s matching slot', async () => {
    const wanted = makeSession({ id: 'wanted', projectId: 'project-1', shellFor: { kind: 'command-terminal', slot: 'slot-1' }, transient: true });
    const otherSlot = makeSession({ id: 'other-slot', projectId: 'project-1', shellFor: { kind: 'command-terminal', slot: 'slot-2' }, transient: true });
    const otherProject = makeSession({ id: 'other-project', projectId: 'project-2', shellFor: { kind: 'command-terminal', slot: 'slot-1' }, transient: true });
    const taskNamedLikeSlot = makeSession({ id: 'task-shell', projectId: 'project-1', shellFor: { kind: 'task', taskId: 'slot-1' }, transient: true });
    const { context, sessionManager } = makeContext([wanted, otherSlot, otherProject, taskNamedLikeSlot]);

    await endCommandTerminalShellPane(context, 'project-1', 'slot-1');

    expect(sessionManager.endShellPane).toHaveBeenCalledTimes(1);
    expect(sessionManager.endShellPane).toHaveBeenCalledWith('wanted');
  });

  it('ends nothing for a slot with no shell', async () => {
    const other = makeSession({ id: 'other-slot', projectId: 'project-1', shellFor: { kind: 'command-terminal', slot: 'slot-2' }, transient: true });
    const { context, sessionManager } = makeContext([other]);

    await endCommandTerminalShellPane(context, 'project-1', 'slot-1');

    expect(sessionManager.endShellPane).not.toHaveBeenCalled();
  });
});

describe('a shell pane on a remote project', () => {
  let scratchRoot: string;

  beforeEach(() => {
    scratchRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-pane-service-remote-'));
    projectPathHolder.value = path.join(scratchRoot, 'project');
    fs.mkdirSync(projectPathHolder.value);
    taskRows.clear();
  });

  afterEach(() => {
    fs.rmSync(scratchRoot, { recursive: true, force: true });
  });

  it('takes the worktree path as given when its stand-in folder is missing here, since only the host proves a path absent', async () => {
    const standIn = path.join(scratchRoot, 'project', '.kangentic', 'worktrees', 'task-1');
    taskRows.set('task-1', { id: 'task-1', worktree_path: standIn });
    expect(fs.existsSync(standIn)).toBe(false);
    const { context, spawned, releaseSpawn } = makeContext();
    (context.projectRepo.getById as ReturnType<typeof vi.fn>).mockReturnValue({
      id: 'project-1',
      remote: { hostId: 'host-a', path: '/home/dev/api' },
    });
    releaseSpawn();

    await startShellPane(context, 'project-1', { kind: 'task', taskId: 'task-1' });

    expect(spawned[0].cwd).toBe(standIn);
  });

  it('hands the spawn the host place the remote resolver answered', async () => {
    taskRows.set('task-1', { id: 'task-1', worktree_path: null });
    const place = { hostId: 'host-a', cwd: '/home/dev/api', shellName: 'fish' };
    vi.mocked(resolveShellRemote).mockResolvedValueOnce(place);
    const { context, spawned, releaseSpawn } = makeContext();
    releaseSpawn();

    await startShellPane(context, 'project-1', { kind: 'task', taskId: 'task-1' });

    expect(spawned[0].remote).toEqual(place);
  });
});

describe('session-owner and the shell pane', () => {
  it('a shell is transient but never a Command Terminal', () => {
    const shell = makeSession({ transient: true, shellFor: { kind: 'command-terminal', slot: 'slot-1' } });
    const terminal = makeSession({ transient: true, commandTerminalSlot: 'slot-1' });
    expect(isShellPaneSession(shell)).toBe(true);
    expect(isCommandTerminalSession(shell)).toBe(false);
    expect(isShellPaneSession(terminal)).toBe(false);
    expect(isCommandTerminalSession(terminal)).toBe(true);
  });

  it('finds only a live shell of the same owner in the same project', () => {
    const exited = makeSession({ id: 'old', status: 'exited', shellFor: { kind: 'task', taskId: 'task-1' } });
    const otherProject = makeSession({ id: 'elsewhere', projectId: 'project-2', shellFor: { kind: 'task', taskId: 'task-1' } });
    const sameSlotName = makeSession({ id: 'terminal-shell', shellFor: { kind: 'command-terminal', slot: 'task-1' } });
    const live = makeSession({ id: 'live', shellFor: { kind: 'task', taskId: 'task-1' } });
    const sessions = [exited, otherProject, sameSlotName, live];
    expect(findLiveShellPaneSession(sessions, 'project-1', { kind: 'task', taskId: 'task-1' })?.id).toBe('live');
    expect(findLiveShellPaneSession([exited, otherProject, sameSlotName], 'project-1', { kind: 'task', taskId: 'task-1' })).toBeUndefined();
  });
});
