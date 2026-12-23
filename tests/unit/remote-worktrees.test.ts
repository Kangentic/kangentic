/**
 * A task's git worktree on an SSH host (#913): what `HostWorktrees` asks the host to run, how it reads the
 * answer, the stand-in folder it leaves on this computer, how `WorktreeManager` hands a remote project's
 * operations to it, and, where a POSIX shell and git exist, the real script against real repositories.
 *
 * What a user loses if it breaks: two agents editing one folder on the host again, another installation's
 * uncommitted work deleted because its task has the same number (#1194), a worktree made from the wrong base,
 * uncommitted work removed without a word, or a remote task's Post-Worktree Script run on the wrong machine.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { HostWorktrees, createRemoteWorktreeResolver, hostWorktreePathFor } from '../../src/main/remote/remote-worktrees';
import { runHostCommand } from '../../src/main/remote/helper/host-command';
import { WorktreeNotOursError, remoteWorktreeBackendForWorktree, setRemoteWorktreeResolver, type RemoteWorktreeBackend } from '../../src/main/git/remote-worktree';
import { WorktreeManager, setWorktreeRemovedListener, setWorktreeRemovingListener } from '../../src/main/git/worktree-manager';
import { tryHoldWorktreeCreation } from '../../src/main/git/worktree-creation-registry';
import type { HostCommandRequest, HostCommandResult } from '../../src/main/remote/protocol/messages';

let scratch: string;
let shellFolder: string;

const HOST_REPO = '/home/dev/api';
const task = { id: 'abcdef12-0000-4000-8000-000000000000', title: 'Fix login bug', display_id: 7, worktree_path: null as string | null };
const gitConfig = { worktreesEnabled: true, defaultBaseBranch: 'main' };
const AUTO_BRANCH = 'fix-login-bug-abcdef12';
const owner = { id: task.id, branch: AUTO_BRANCH };
/** The script's own arguments, after `sh -c <script> kangentic-worktree`. */
const scriptArgs = (request: HostCommandRequest): string[] => request.args.slice(3);

beforeEach(() => {
  scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-host-worktree-'));
  shellFolder = path.join(scratch, 'shell');
  fs.mkdirSync(shellFolder, { recursive: true });
});

afterEach(() => {
  setRemoteWorktreeResolver(null);
  fs.rmSync(scratch, { recursive: true, force: true });
});

const answer = (stdout: string, extra: Partial<HostCommandResult> = {}): HostCommandResult => ({ code: 0, stdout, stderr: '', timedOut: false, ...extra });

function backendWith(runCommand: (request: HostCommandRequest) => Promise<HostCommandResult>) {
  const calls: HostCommandRequest[] = [];
  const backend = new HostWorktrees({
    hostRepoPath: HOST_REPO,
    shellFolder,
    runCommand: async (request) => { calls.push(request); return runCommand(request); },
  });
  return { backend, calls };
}

describe('the path a worktree has on the host', () => {
  it('is the project\'s folder on the host plus .kangentic/worktrees/<n>', () => {
    expect(hostWorktreePathFor(path.join(shellFolder, '.kangentic', 'worktrees', '7'), shellFolder, HOST_REPO)).toBe('/home/dev/api/.kangentic/worktrees/7');
  });

  it.each([
    ['the worktrees folder itself', ['.kangentic', 'worktrees']],
    ['a folder two below it', ['.kangentic', 'worktrees', '7', 'src']],
    ['the project folder', []],
    ['another folder of the project', ['src', 'worktrees', '7']],
  ])('is refused for %s, because the removal deletes it', (_label, segments) => {
    expect(() => hostWorktreePathFor(path.join(shellFolder, ...segments), shellFolder, HOST_REPO)).toThrow('not a worktree folder of this project');
  });

  it('is refused for a path that climbs out of the shell folder', () => {
    expect(() => hostWorktreePathFor(path.join(shellFolder, '..', 'elsewhere'), shellFolder, HOST_REPO)).toThrow('not a worktree folder');
  });
});

describe('making a worktree on the host', () => {
  it('runs one script on the host with the task, the two folders it may take, the branch and the base candidates, and leaves a stand-in here', async () => {
    const { backend, calls } = backendWith(async () => answer('KG:created\nKG:folder:7\nKG:branch:fix-login-bug-abcdef12\nKG:base:main\nKG:sha:0123abcd\n'));

    const result = await backend.ensureWorktree(task, gitConfig);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ file: 'sh', cwd: HOST_REPO });
    // A large checkout's create runs long, so the request names a wait that covers it (Sentry DESKTOP-4N).
    expect(calls[0].timeoutMs).toBe(240_000);
    expect(calls[0].args.slice(0, 1)).toEqual(['-c']);
    expect(calls[0].args[2]).toBe('kangentic-worktree');
    expect(scriptArgs(calls[0])).toEqual([HOST_REPO, task.id, AUTO_BRANCH, '0', AUTO_BRANCH, 'first', '7', '7-abcdef12', 'main', 'master']);
    const localPath = path.join(shellFolder, '.kangentic', 'worktrees', '7');
    expect(result).toEqual({ worktreePath: localPath, branchName: 'fix-login-bug-abcdef12', worktreeFolder: '7', baseBranch: 'main', forkPointSha: '0123abcd' });
    expect(fs.statSync(localPath).isDirectory()).toBe(true);
  });

  it('takes the folder the host chose, in the path, the folder and the stand-in alike', async () => {
    const { backend } = backendWith(async () => answer('KG:created\nKG:folder:7-abcdef12\nKG:branch:b\n'));

    const result = await backend.ensureWorktree(task, gitConfig);

    const localPath = path.join(shellFolder, '.kangentic', 'worktrees', '7-abcdef12');
    expect(result).toMatchObject({ worktreePath: localPath, worktreeFolder: '7-abcdef12' });
    expect(fs.existsSync(localPath)).toBe(true);
    expect(fs.existsSync(path.join(shellFolder, '.kangentic', 'worktrees', '7'))).toBe(false);
  });

  it('logs an add that finished and exited non-zero, on this computer only, and keeps the worktree', async () => {
    const lines: string[] = [];
    const backend = new HostWorktrees({
      hostRepoPath: HOST_REPO,
      shellFolder,
      runCommand: async () => answer('KG:created\nKG:folder:7\nKG:branch:b\nKG:add-exit:3\nKG:add-said:hook says no\n'),
      log: (line) => { lines.push(line); },
    });

    expect(await backend.ensureWorktree(task, gitConfig)).toMatchObject({ worktreeFolder: '7' });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^\[WORKTREE\].*exited 3.*hook says no/s);
  });

  it.each(['8', '../7', ''])('records nothing for a folder it did not offer (%j)', async (folder) => {
    const { backend } = backendWith(async () => answer(`KG:created\nKG:folder:${folder}\nKG:branch:b\n`));

    await expect(backend.ensureWorktree(task, gitConfig)).rejects.toThrow('did not say which folder');
    expect(fs.existsSync(path.join(shellFolder, '.kangentic'))).toBe(false);
  });

  // A name a person typed can be the other installation's branch too, so it proves nothing at a first creation.
  it('names no proving branch at a first creation on a branch a person chose', async () => {
    const { backend, calls } = backendWith(async () => answer('KG:created\nKG:folder:7\nKG:branch:feature/mine\n'));

    await backend.ensureWorktree({ ...task, branch_name: 'feature/mine' }, gitConfig);

    expect(scriptArgs(calls[0]).slice(2, 6)).toEqual(['feature/mine', '0', '', 'first']);
  });

  it('removes the new worktree when its stand-in cannot be made here, since no row will name it', async () => {
    fs.writeFileSync(path.join(shellFolder, '.kangentic'), 'a file where the folder goes');
    const { backend, calls } = backendWith(async () => answer(calls.length === 1 ? 'KG:created\nKG:folder:7-abcdef12\nKG:branch:b\n' : 'KG:removed\n'));

    await expect(backend.ensureWorktree(task, gitConfig)).rejects.toThrow();

    expect(calls).toHaveLength(2);
    expect(scriptArgs(calls[1])).toEqual([HOST_REPO, '/home/dev/api/.kangentic/worktrees/7-abcdef12', task.id, AUTO_BRANCH]);
  });

  // The base name reaches `git fetch` as an argument. After `--` git reads it as a ref, never as an option, even
  // if the name check in front of the script ever lets a dash-leading name through.
  it('fetches the base after `--`, so a base name is never read by git as an option', async () => {
    const { backend, calls } = backendWith(async () => answer('KG:created\nKG:folder:7\nKG:branch:b\nKG:base:main\nKG:sha:aa\n'));

    await backend.ensureWorktree(task, gitConfig);

    expect(calls[0].args[1]).toContain('origin -- "$first"');
  });

  it('cuts from the base the task names, and from nothing else', async () => {
    const { backend, calls } = backendWith(async () => answer('KG:created\nKG:folder:7\nKG:branch:b\nKG:base:release\nKG:sha:aa\n'));

    await backend.ensureWorktree({ ...task, base_branch: 'release' }, gitConfig);

    expect(scriptArgs(calls[0])[3]).toBe('1');
    expect(scriptArgs(calls[0]).slice(8)).toEqual(['release']);
  });

  it('keeps the branch name the task already has, and reports no base for a branch that existed', async () => {
    const { backend, calls } = backendWith(async () => answer('KG:created\nKG:folder:7\nKG:branch:feature/mine\n'));

    const result = await backend.ensureWorktree({ ...task, branch_name: 'feature/mine' }, gitConfig);

    expect(scriptArgs(calls[0])[2]).toBe('feature/mine');
    expect(result).toMatchObject({ branchName: 'feature/mine', baseBranch: null, forkPointSha: null });
  });

  it('keeps the folder a task has always used, and offers the host no other', async () => {
    const { backend, calls } = backendWith(async () => answer('KG:created\nKG:folder:legacy-1a2b3c4d\nKG:branch:b\n'));

    const result = await backend.ensureWorktree({ ...task, worktree_folder: 'legacy-1a2b3c4d' }, gitConfig);

    expect(scriptArgs(calls[0]).slice(5, 8)).toEqual(['recorded', 'legacy-1a2b3c4d', '']);
    expect(result).toMatchObject({ worktreeFolder: 'legacy-1a2b3c4d' });
  });

  it('makes nothing, and asks the host nothing, when worktrees are off for the task', async () => {
    const { backend, calls } = backendWith(async () => answer(''));

    expect(await backend.ensureWorktree({ ...task, use_worktree: 0 }, gitConfig)).toEqual({ skipped: true, reason: 'disabled' });
    expect(await backend.ensureWorktree(task, { ...gitConfig, worktreesEnabled: false })).toEqual({ skipped: true, reason: 'disabled' });
    expect(calls).toEqual([]);
  });

  it.each(['not-a-repo', 'nested-worktree', 'no-commits'] as const)('says %s when the host does, and leaves no stand-in', async (reason) => {
    const { backend } = backendWith(async () => answer(`KG:skip:${reason}\n`));

    expect(await backend.ensureWorktree(task, gitConfig)).toEqual({ skipped: true, reason });
    expect(fs.existsSync(path.join(shellFolder, '.kangentic'))).toBe(false);
  });

  it('keeps a worktree the task already has, when the host says it is this task\'s', async () => {
    const { backend, calls } = backendWith(async () => answer('KG:owner:ours\n'));

    const result = await backend.ensureWorktree({ ...task, worktree_path: path.join(shellFolder, '.kangentic', 'worktrees', '7') }, gitConfig);

    expect(result).toEqual({ skipped: true, reason: 'reused' });
    expect(calls).toHaveLength(1);
    expect(scriptArgs(calls[0])).toEqual(['/home/dev/api/.kangentic/worktrees/7', task.id, AUTO_BRANCH]);
  });

  it.each([
    ['another task\'s', 'other-task', /belongs to another task, from another Kangentic installation/],
    ['unmarked and on another branch', 'other-branch', /not on this task's branch.*switch it back to fix-login-bug-abcdef12/],
    ['files with no worktree', 'husk', /holds files but no git worktree/],
  ])('refuses to reuse a folder that is %s, and makes nothing in it', async (_label, state, text) => {
    const { backend, calls } = backendWith(async () => answer(`KG:owner:${state}\n`));

    const start = backend.ensureWorktree({ ...task, worktree_path: path.join(shellFolder, '.kangentic', 'worktrees', '7') }, gitConfig);

    await expect(start).rejects.toBeInstanceOf(WorktreeNotOursError);
    await expect(start).rejects.toThrow(text);
    expect(calls).toHaveLength(1);
  });

  it('refuses when the host finds the recorded folder is another task\'s as it goes to make it', async () => {
    const { backend } = backendWith(async () => answer('KG:refused:other-task\nKG:folder:7\n'));

    await expect(backend.ensureWorktree({ ...task, worktree_folder: '7' }, gitConfig)).rejects.toBeInstanceOf(WorktreeNotOursError);
    expect(fs.existsSync(path.join(shellFolder, '.kangentic'))).toBe(false);
  });

  it('makes a new one when the task\'s worktree is gone from the host, in the same place', async () => {
    const { backend, calls } = backendWith(async () => answer(calls.length === 1 ? 'KG:owner:free\n' : 'KG:created\nKG:folder:7\nKG:branch:b\nKG:base:main\nKG:sha:aa\n'));

    const result = await backend.ensureWorktree({ ...task, worktree_path: path.join(shellFolder, '.kangentic', 'worktrees', '7') }, gitConfig);

    expect(calls).toHaveLength(2);
    expect(scriptArgs(calls[1]).slice(5, 8)).toEqual(['recorded', '7', '']);
    expect(result).toMatchObject({ worktreePath: path.join(shellFolder, '.kangentic', 'worktrees', '7') });
  });

  it('is an error, and makes nothing, when the host cannot say whose the worktree is', async () => {
    const run = vi.fn(async (): Promise<HostCommandResult> => { throw new Error('Lab box is not connected.'); });
    const { backend } = backendWith(run);
    const reused = { ...task, worktree_path: path.join(shellFolder, '.kangentic', 'worktrees', '7') };

    await expect(backend.ensureWorktree(reused, gitConfig)).rejects.toThrow('Lab box is not connected.');
    expect(run).toHaveBeenCalledTimes(1);
    await expect(backendWith(async () => answer('some banner\n')).backend.ensureWorktree(reused, gitConfig)).rejects.toThrow('did not say whose');
  });

  it.each([
    ['the host\'s own words', answer('KG:error:fatal: a branch named x already exists\n', { code: 3 }), 'fatal: a branch named x already exists'],
    ['a refusal to run', { code: null, stdout: '', stderr: '', timedOut: false, error: 'The folder /home/dev/api does not exist on this host.' } as HostCommandResult, 'does not exist on this host'],
    ['a timeout', { code: null, stdout: '', stderr: '', timedOut: true } as HostCommandResult, 'took too long'],
    ['a shell that failed with no marker', answer('', { code: 127, stderr: 'sh: git: not found' }), 'git: not found'],
  ])('fails with %s and leaves no stand-in', async (_label, result, text) => {
    const { backend } = backendWith(async () => result);

    await expect(backend.ensureWorktree(task, gitConfig)).rejects.toThrow(text);
    expect(fs.existsSync(path.join(shellFolder, '.kangentic'))).toBe(false);
  });

  it.each([
    ['branch_name', { ...task, branch_name: '-fetch-hook' }, gitConfig],
    ['base_branch', { ...task, base_branch: '--upload-pack=evil' }, gitConfig],
    ['the default base branch', task, { ...gitConfig, defaultBaseBranch: '-evil' }],
  ])('refuses a %s that starts with a dash before the host is asked, since git would read it as an option', async (_label, refusedTask, refusedConfig) => {
    const run = vi.fn(async () => answer('KG:created\n'));
    const { backend } = backendWith(run);

    await expect(backend.ensureWorktree(refusedTask, refusedConfig)).rejects.toThrow('is not a usable branch name');
    expect(run).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(shellFolder, '.kangentic'))).toBe(false);
  });

  it('does not record a worktree the host never said it made', async () => {
    const { backend } = backendWith(async () => answer('some banner\n'));

    await expect(backend.ensureWorktree(task, gitConfig)).rejects.toThrow('did not say the worktree was made');
  });

  it('stops when told to abort, before the host is asked', async () => {
    const run = vi.fn(async () => answer('KG:created\n'));
    const { backend } = backendWith(run);
    const controller = new AbortController();
    controller.abort();

    await expect(backend.ensureWorktree(task, gitConfig, { signal: controller.signal })).rejects.toThrow();
    expect(run).not.toHaveBeenCalled();
  });

  // The task let go of the worktree while git ran, so no row will ever name it. Only the host's `created`
  // proves a worktree is there to take back.
  it('asks the host to remove a worktree it made after the signal aborted, and rejects as aborted', async () => {
    const controller = new AbortController();
    const { backend, calls } = backendWith(async (request) => {
      if (calls.length === 1) {
        controller.abort();
        return answer('KG:created\nKG:folder:7-abcdef12\nKG:branch:fix-login-bug-abcdef12\n');
      }
      expect(scriptArgs(request)[1]).toBe('/home/dev/api/.kangentic/worktrees/7-abcdef12');
      return answer('KG:removed\n');
    });

    await expect(backend.ensureWorktree(task, gitConfig, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });

    expect(calls).toHaveLength(2);
    expect(scriptArgs(calls[1])).toEqual([HOST_REPO, '/home/dev/api/.kangentic/worktrees/7-abcdef12', task.id, AUTO_BRANCH]);
    expect(calls[1].args[1]).toContain('worktree remove');
    expect(calls[1].args[1]).not.toBe(calls[0].args[1]);
  });

  it('sends no removal when the script did not say it made the worktree, and still rejects as aborted', async () => {
    const controller = new AbortController();
    const { backend, calls } = backendWith(async () => {
      controller.abort();
      return answer('KG:skip:not-a-repo\n');
    });

    await expect(backend.ensureWorktree(task, gitConfig, { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });

    expect(calls).toHaveLength(1);
  });
});

describe('removing a worktree from the host', () => {
  const localPath = (): string => path.join(shellFolder, '.kangentic', 'worktrees', '7');

  it('removes it there and deletes the stand-in here', async () => {
    fs.mkdirSync(localPath(), { recursive: true });
    const { backend, calls } = backendWith(async () => answer('KG:removed\n'));

    expect(await backend.removeWorktree(localPath(), owner)).toBe('removed');

    expect(scriptArgs(calls[0])).toEqual([HOST_REPO, '/home/dev/api/.kangentic/worktrees/7', task.id, AUTO_BRANCH]);
    expect(fs.existsSync(localPath())).toBe(false);
  });

  it.each(['other-task', 'other-branch', 'husk'])('answers not-ours for %s, and drops only the stand-in', async (state) => {
    fs.mkdirSync(localPath(), { recursive: true });
    const { backend } = backendWith(async () => answer(`KG:not-ours:${state}\n`));

    expect(await backend.removeWorktree(localPath(), owner)).toBe('not-ours');
    expect(fs.existsSync(localPath())).toBe(false);
  });

  it('is failed, and keeps the stand-in, when git on the host refuses or the host cannot be reached', async () => {
    fs.mkdirSync(localPath(), { recursive: true });

    expect(await backendWith(async () => answer('KG:error:Could not remove it.\n', { code: 3 })).backend.removeWorktree(localPath(), owner)).toBe('failed');
    expect(await backendWith(async () => { throw new Error('link is down'); }).backend.removeWorktree(localPath(), owner)).toBe('failed');
    expect(await backendWith(async () => answer('')).backend.removeWorktree(localPath(), owner)).toBe('failed');
    expect(fs.existsSync(localPath())).toBe(true);
  });

  it('refuses a path that is not a worktree of the project, and asks the host nothing', async () => {
    const run = vi.fn(async () => answer('KG:removed\n'));
    const { backend } = backendWith(run);

    expect(await backend.removeWorktree(path.join(shellFolder, 'src'), owner)).toBe('failed');
    expect(await backend.removeWorktree(shellFolder, owner)).toBe('failed');
    expect(run).not.toHaveBeenCalled();
  });
});

describe('what a removal would destroy', () => {
  const localPath = (): string => path.join(shellFolder, '.kangentic', 'worktrees', '7');

  it('is the host\'s count of uncommitted files and the branch it is on', async () => {
    const { backend, calls } = backendWith(async () => answer('KG:uncommitted:3\nKG:branch:fix-login\n'));

    expect(await backend.pendingChanges(localPath(), owner)).toEqual({ uncommittedFileCount: 3, currentBranch: 'fix-login' });
    expect(scriptArgs(calls[0])).toEqual(['/home/dev/api/.kangentic/worktrees/7', task.id, AUTO_BRANCH]);
  });

  it('has no branch on a detached head, and rejects rather than reading a count it cannot read as zero', async () => {
    expect(await backendWith(async () => answer('KG:uncommitted:0\nKG:branch:\n')).backend.pendingChanges(localPath(), owner)).toEqual({ uncommittedFileCount: 0, currentBranch: null });
    await expect(backendWith(async () => answer('KG:uncommitted:\n')).backend.pendingChanges(localPath(), owner)).rejects.toThrow('did not say how many');
    await expect(backendWith(async () => answer('KG:error:The worktree is not on this host.\n', { code: 3 })).backend.pendingChanges(localPath(), owner)).rejects.toThrow('not on this host');
  });
});

describe('finding the host of a worktree\'s stand-in folder', () => {
  it('maps the folder back to its project, and only a folder exactly one below the marker', () => {
    setRemoteWorktreeResolver((projectPath) => (projectPath === shellFolder ? ({ marker: 'remote' } as unknown as RemoteWorktreeBackend) : null));

    expect(remoteWorktreeBackendForWorktree(path.join(shellFolder, '.kangentic', 'worktrees', '7'))).not.toBeNull();
    expect(remoteWorktreeBackendForWorktree(path.join(shellFolder, '.kangentic', 'worktrees', '7', 'src'))).toBeNull();
    expect(remoteWorktreeBackendForWorktree(path.join(shellFolder, '.kangentic', 'worktrees'))).toBeNull();
    expect(remoteWorktreeBackendForWorktree(path.join(scratch, 'local-project', '.kangentic', 'worktrees', '7'))).toBeNull();
  });
});

describe('WorktreeManager for a project on a host', () => {
  function fakeBackend() {
    const backend: RemoteWorktreeBackend = {
      ensureWorktree: vi.fn(async () => ({ skipped: true as const, reason: 'reused' as const })),
      removeWorktree: vi.fn(async () => 'removed' as const),
      worktreeOwnership: vi.fn(async () => 'ours' as const),
      pendingChanges: vi.fn(async () => ({ uncommittedFileCount: 0, currentBranch: null })),
    };
    setRemoteWorktreeResolver((projectPath) => (projectPath === shellFolder ? backend : null));
    return backend;
  }

  it('hands creation to the host, with no check of this computer\'s disk for a repository', async () => {
    const backend = fakeBackend();

    const result = await new WorktreeManager(shellFolder).ensureWorktree(task, gitConfig);

    expect(result).toEqual({ skipped: true, reason: 'reused' });
    expect(backend.ensureWorktree).toHaveBeenCalledTimes(1);
  });

  it('hands removal and a move aside to the host, and refuses a path outside the project\'s worktrees first', async () => {
    const backend = fakeBackend();
    const manager = new WorktreeManager(shellFolder);
    const worktree = path.join(shellFolder, '.kangentic', 'worktrees', '7');

    expect(await manager.removeWorktree(worktree, { owner })).toBe(true);
    expect(await manager.moveWorktreeAside(worktree, { owner })).toBe(true);
    expect(backend.removeWorktree).toHaveBeenCalledTimes(2);
    expect(backend.removeWorktree).toHaveBeenCalledWith(worktree, owner);
    await expect(manager.removeWorktree(path.join(shellFolder, 'src'), { owner })).rejects.toThrow('not a direct child');
    expect(backend.removeWorktree).toHaveBeenCalledTimes(2);
  });

  // The task drops its path and nothing retries: there is nothing of this task's left to remove.
  it('counts a folder that is another task\'s as settled, and asks for nothing when no task is named', async () => {
    const backend = fakeBackend();
    vi.mocked(backend.removeWorktree).mockResolvedValue('not-ours');
    const manager = new WorktreeManager(shellFolder);
    const worktree = path.join(shellFolder, '.kangentic', 'worktrees', '7');

    expect(await manager.removeWorktree(worktree, { owner })).toBe(true);
    expect(await manager.moveWorktreeAside(worktree, { owner })).toBe(true);
    expect(backend.removeWorktree).toHaveBeenCalledTimes(2);

    expect(await manager.removeWorktree(worktree, { owner: null })).toBe(false);
    expect(backend.removeWorktree).toHaveBeenCalledTimes(2);
  });

  describe('a removal on the host', () => {
    const removalPath = (): string => path.join(shellFolder, '.kangentic', 'worktrees', '7');

    afterEach(() => {
      setWorktreeRemovingListener(null);
      setWorktreeRemovedListener(null);
    });

    it.each(['removeWorktree', 'moveWorktreeAside'] as const)('%s leaves a path whose creation is in flight, and never asks the host', async (method) => {
      const backend = fakeBackend();
      const release = tryHoldWorktreeCreation(removalPath());
      expect(release).not.toBeNull();
      const removing = vi.fn(async () => undefined);
      const removed = vi.fn(async () => undefined);
      setWorktreeRemovingListener(removing);
      setWorktreeRemovedListener(removed);
      try {
        expect(await new WorktreeManager(shellFolder)[method](removalPath(), { owner })).toBe(false);
      } finally {
        release!();
      }

      expect(backend.removeWorktree).not.toHaveBeenCalled();
      expect(removing).not.toHaveBeenCalled();
      expect(removed).not.toHaveBeenCalled();
    });

    it('removes the creation\'s own path when the caller says it holds it', async () => {
      const backend = fakeBackend();
      const release = tryHoldWorktreeCreation(removalPath());
      try {
        expect(await new WorktreeManager(shellFolder).removeWorktree(removalPath(), { owner, ownCreation: true })).toBe(true);
      } finally {
        release!();
      }
      expect(backend.removeWorktree).toHaveBeenCalledTimes(1);
    });

    it('tells the removing listener before the host is asked, and the removed listener after it succeeds', async () => {
      const backend = fakeBackend();
      const order: string[] = [];
      setWorktreeRemovingListener(async (target) => { order.push(`removing:${target}`); });
      vi.mocked(backend.removeWorktree).mockImplementation(async () => { order.push('host'); return 'removed'; });
      setWorktreeRemovedListener(async (target) => { order.push(`removed:${target}`); });

      expect(await new WorktreeManager(shellFolder).removeWorktree(removalPath(), { owner })).toBe(true);

      expect(order).toEqual([`removing:${removalPath()}`, 'host', `removed:${removalPath()}`]);
    });

    it('does not tell the removed listener when the host did not remove it', async () => {
      const backend = fakeBackend();
      vi.mocked(backend.removeWorktree).mockResolvedValue('failed');
      const removing = vi.fn(async () => undefined);
      const removed = vi.fn(async () => undefined);
      setWorktreeRemovingListener(removing);
      setWorktreeRemovedListener(removed);

      expect(await new WorktreeManager(shellFolder).moveWorktreeAside(removalPath(), { owner })).toBe(false);

      expect(removing).toHaveBeenCalledTimes(1);
      expect(removed).not.toHaveBeenCalled();
    });
  });

  it('reports a failed host removal as not removed, so the task keeps its path', async () => {
    const backend = fakeBackend();
    vi.mocked(backend.removeWorktree).mockResolvedValue('failed');

    expect(await new WorktreeManager(shellFolder).removeWorktree(path.join(shellFolder, '.kangentic', 'worktrees', '7'), { owner })).toBe(false);
  });

  it('runs no Post-Worktree Script and copies and links nothing here', async () => {
    fakeBackend();
    const marker = path.join(scratch, 'ran-here');
    const manager = new WorktreeManager(shellFolder);
    const setup = {
      copyFiles: ['.env'],
      linkNodeModules: true,
      initScript: `node -e "require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')"`,
      worktreesEnabled: true,
      defaultBaseBranch: 'main',
    };
    fs.writeFileSync(path.join(shellFolder, '.env'), 'SECRET=1');
    const worktree = path.join(shellFolder, '.kangentic', 'worktrees', '7');
    fs.mkdirSync(worktree, { recursive: true });

    await manager.setUpWorktree(worktree, setup);

    expect(fs.existsSync(marker)).toBe(false);
    expect(fs.existsSync(path.join(worktree, '.env'))).toBe(false);
  });

  it('is unchanged for a project that is not on a host', async () => {
    const backend = fakeBackend();
    const localProject = path.join(scratch, 'local-project');
    fs.mkdirSync(localProject, { recursive: true });

    // Not a repository, so the local rules decide, and the host backend is never asked.
    expect(await new WorktreeManager(localProject).ensureWorktree(task, gitConfig)).toEqual({ skipped: true, reason: 'not-a-repo' });
    expect(backend.ensureWorktree).not.toHaveBeenCalled();
  });
});

describe('the resolver', () => {
  it('builds a backend only for a path that is a remote project\'s shell folder, aimed at its host and folder', async () => {
    const runCommand = vi.fn(async (_hostId: string, _request: HostCommandRequest) => answer('KG:created\nKG:folder:7\nKG:branch:b\n'));
    const resolve = createRemoteWorktreeResolver({
      remoteOfProjectPath: (projectPath) => (projectPath === shellFolder ? { hostId: 'host-a', path: HOST_REPO } : null),
      runCommand,
    });

    expect(resolve(path.join(scratch, 'other'))).toBeNull();
    const backend = resolve(shellFolder)!;
    await backend.ensureWorktree(task, gitConfig);

    expect(runCommand.mock.calls[0][0]).toBe('host-a');
    expect(runCommand.mock.calls[0][1].cwd).toBe(HOST_REPO);
  });
});

// The real script, against real repositories, as the host's shell runs it. The host's folder is a temporary
// one standing in for it, so the paths are this machine's.
const hasShellAndGit = process.platform !== 'win32'
  && spawnSync('sh', ['-c', 'exit 0'], { stdio: 'ignore' }).status === 0
  && spawnSync('git', ['--version'], { stdio: 'ignore' }).status === 0;

describe.runIf(hasShellAndGit)('on a real repository', () => {
  let repo: string;
  let shell: string;

  function git(...args: string[]): string {
    const result = spawnSync('git', args, { cwd: repo, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')}: ${result.stderr}`);
    return result.stdout.trim();
  }

  let logLines: string[];

  function hostBackend(): HostWorktrees {
    return new HostWorktrees({
      hostRepoPath: repo,
      shellFolder: shell,
      runCommand: (request) => runHostCommand(request, { shellPath: '/bin/sh', cwd: request.cwd ?? repo, baseEnv: process.env }),
      log: (line) => { logLines.push(line); },
    });
  }

  function installPostCheckoutHook(body: string): void {
    const hook = path.join(repo, '.git', 'hooks', 'post-checkout');
    fs.mkdirSync(path.dirname(hook), { recursive: true });
    // A developer's own global `core.hooksPath` would otherwise be read instead of this folder.
    git('config', 'core.hooksPath', path.dirname(hook));
    fs.writeFileSync(hook, `#!/bin/sh\n${body}`, { mode: 0o755 });
  }

  beforeEach(() => {
    logLines = [];
    repo = path.join(scratch, 'host-repo');
    shell = path.join(scratch, 'real-shell');
    fs.mkdirSync(repo, { recursive: true });
    fs.mkdirSync(shell, { recursive: true });
    git('init', '-q', '-b', 'main');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'one\n');
    git('add', '.');
    git('commit', '-q', '-m', 'first');
  });

  it('makes a checkout on its own branch at the path the task row records, and removes it, keeping the branch', async () => {
    const backend = hostBackend();

    const created = await backend.ensureWorktree(task, gitConfig);
    if ('skipped' in created) throw new Error(`skipped: ${created.reason}`);

    const hostWorktree = path.join(repo, '.kangentic', 'worktrees', '7');
    expect(fs.readFileSync(path.join(hostWorktree, 'a.txt'), 'utf8')).toBe('one\n');
    expect(created.branchName).toBe('fix-login-bug-abcdef12');
    expect(created.baseBranch).toBe('main');
    expect(created.forkPointSha).toBe(git('rev-parse', 'main'));
    expect(git('-C', hostWorktree, 'symbolic-ref', '--short', 'HEAD')).toBe('fix-login-bug-abcdef12');
    expect(created.worktreePath).toBe(path.join(shell, '.kangentic', 'worktrees', '7'));
    expect(fs.existsSync(created.worktreePath)).toBe(true);

    expect(await backend.removeWorktree(created.worktreePath, owner)).toBe('removed');
    expect(fs.existsSync(hostWorktree)).toBe(false);
    expect(fs.existsSync(created.worktreePath)).toBe(false);
    expect(git('branch', '--list', 'fix-login-bug-abcdef12')).toContain('fix-login-bug-abcdef12');
  });

  it('gives two tasks two checkouts that do not share files', async () => {
    const backend = hostBackend();
    await backend.ensureWorktree(task, gitConfig);
    await backend.ensureWorktree({ ...task, id: '11111111-0000-4000-8000-000000000000', title: 'Other', display_id: 8 }, gitConfig);

    fs.writeFileSync(path.join(repo, '.kangentic', 'worktrees', '7', 'a.txt'), 'changed in 7\n');

    expect(fs.readFileSync(path.join(repo, '.kangentic', 'worktrees', '8', 'a.txt'), 'utf8')).toBe('one\n');
    expect(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8')).toBe('one\n');
  });

  // Another start's "git worktree prune" can delete the record an add is still writing. A shell function ahead
  // of the script plays that for the first add, as git leaves things, and the second try meets the real git.
  function backendLosingTheFirstAdd(lose: string): HostWorktrees {
    const gitThatLosesOneAdd = `git() {
  if [ "$1 $2" = "worktree add" ] && [ ! -e "$ADD_LOST" ]; then : > "$ADD_LOST"; ${lose}; fi
  command git "$@"
}`;
    return new HostWorktrees({
      hostRepoPath: repo,
      shellFolder: shell,
      runCommand: (request) => {
        const [flag, script, ...values] = request.args;
        return runHostCommand(
          { ...request, args: [flag, `${gitThatLosesOneAdd}\n${script}`, ...values] },
          { shellPath: '/bin/sh', cwd: request.cwd ?? repo, baseEnv: { ...process.env, ADD_LOST: path.join(scratch, 'add-lost') } },
        );
      },
      log: (line) => { logLines.push(line); },
    });
  }

  it.each([
    ['before git had locked it', `if [ "$3" = -b ]; then command git branch "$4" "$6"; fi; echo "fatal: could not open '.git/worktrees/7/locked' for writing"; return 128`],
    ['before git had made the worktree','if [ "$3" = -b ]; then command git branch "$4" "$6"; rmdir "$5"; fi; return 128'],
    ['after git said the worktree was made', 'command git "$@" || return; rm -rf .git/worktrees/7; return 0'],
  ])('makes the worktree on a second try when a prune takes its record %s', async (_when, lose) => {
    const backend = backendLosingTheFirstAdd(lose);

    const created = await backend.ensureWorktree(task, gitConfig);
    if ('skipped' in created) throw new Error(`skipped: ${created.reason}`);

    expect(fs.existsSync(path.join(scratch, 'add-lost'))).toBe(true);
    expect(created).toMatchObject({ worktreeFolder: '7', baseBranch: 'main', forkPointSha: git('rev-parse', 'main') });
    expect(git('-C', path.join(repo, '.kangentic', 'worktrees', '7'), 'symbolic-ref', '--short', 'HEAD')).toBe(AUTO_BRANCH);
    expect(await backend.worktreeOwnership(created.worktreePath, { ...owner, branch: null })).toBe('ours');
  });

  // git runs the hook after the worktree is finished and exits with the hook's code, so a hook that
  // exits non-zero failed every start of the project on this host.
  describe('with a post-checkout hook that exits non-zero', () => {
    const FAILING_HOOK = 'echo "hook says no" >&2\nexit 3\n';
    const hostWorktree = (): string => path.join(repo, '.kangentic', 'worktrees', '7');

    it('makes the worktree on a new branch, marks it, and logs the exit code and the hook\'s words here', async () => {
      installPostCheckoutHook(FAILING_HOOK);
      const backend = hostBackend();

      const created = await backend.ensureWorktree(task, gitConfig);
      if ('skipped' in created) throw new Error(`skipped: ${created.reason}`);

      expect(created).toMatchObject({ worktreeFolder: '7', branchName: AUTO_BRANCH, baseBranch: 'main', forkPointSha: git('rev-parse', 'main') });
      expect(fs.readFileSync(path.join(hostWorktree(), 'a.txt'), 'utf8')).toBe('one\n');
      expect(await backend.worktreeOwnership(created.worktreePath, { ...owner, branch: null })).toBe('ours');
      expect(logLines).toHaveLength(1);
      expect(logLines[0]).toMatch(/exited 3.*hook says no/s);
    });

    it('makes the worktree on a branch the task already has', async () => {
      git('branch', 'own-work');
      installPostCheckoutHook(FAILING_HOOK);

      expect(await hostBackend().ensureWorktree({ ...task, branch_name: 'own-work' }, gitConfig)).toMatchObject({ worktreeFolder: '7', branchName: 'own-work', baseBranch: null });
      expect(git('-C', hostWorktree(), 'symbolic-ref', '--short', 'HEAD')).toBe('own-work');
    });

    it('makes the worktree when only the second try reaches the hook', async () => {
      installPostCheckoutHook(FAILING_HOOK);
      const backend = backendLosingTheFirstAdd('if [ "$3" = -b ]; then command git branch "$4" "$6"; rmdir "$5"; fi; return 128');

      expect(await backend.ensureWorktree(task, gitConfig)).toMatchObject({ worktreeFolder: '7', branchName: AUTO_BRANCH });
      expect(logLines).toHaveLength(1);
      expect(logLines[0]).toContain('exited 3');
    });

    it.each([
      ['changed a tracked file', 'echo changed > a.txt\nexit 1\n'],
      ['left a file git does not ignore', 'echo new > left-behind.txt\nexit 1\n'],
      ['moved the worktree to another branch', 'git symbolic-ref HEAD refs/heads/elsewhere\nexit 1\n'],
      ['locked the worktree', 'git worktree lock .\nexit 1\n'],
      ['deleted the worktree\'s git file, so git answers for the repository around it', 'rm -f .git\nexit 1\n'],
    ])('still fails when the hook %s', async (_what, body) => {
      git('branch', 'elsewhere');
      installPostCheckoutHook(body);

      await expect(hostBackend().ensureWorktree(task, gitConfig)).rejects.toThrow('Could not make the worktree on the host');
      expect(logLines).toEqual([]);
      expect(fs.existsSync(path.join(shell, '.kangentic', 'worktrees', '7'))).toBe(false);
    });
  });

  it('still fails when a smudge filter stops the checkout', async () => {
    fs.writeFileSync(path.join(repo, '.gitattributes'), '*.big filter=big\n');
    fs.writeFileSync(path.join(repo, 'x.big'), 'x\n');
    git('add', '.');
    git('commit', '-q', '-m', 'filtered');
    git('config', 'filter.big.required', 'true');
    git('config', 'filter.big.clean', 'cat');
    git('config', 'filter.big.smudge', 'false');

    await expect(hostBackend().ensureWorktree(task, gitConfig)).rejects.toThrow('smudge filter big failed');
    expect(fs.existsSync(path.join(repo, '.kangentic', 'worktrees', '7'))).toBe(false);
    expect(logLines).toEqual([]);
  });

  it('says why git refused, and leaves no folder', async () => {
    git('worktree', 'add', '-q', '-b', 'taken', path.join(scratch, 'elsewhere'));

    await expect(hostBackend().ensureWorktree({ ...task, branch_name: 'taken' }, gitConfig)).rejects.toThrow(/Could not make the worktree on the host: .*'taken' is already/);
    expect(fs.existsSync(path.join(repo, '.kangentic', 'worktrees', '7'))).toBe(false);
  });

  it('reuses the branch a task already has and a base the host has only as a branch', async () => {
    git('branch', 'release');
    const backend = hostBackend();

    const onRelease = await backend.ensureWorktree({ ...task, base_branch: 'release' }, gitConfig);
    if ('skipped' in onRelease) throw new Error('skipped');
    expect(onRelease.baseBranch).toBe('release');
    await backend.removeWorktree(onRelease.worktreePath, owner);

    // The branch outlives the worktree, so the next creation attaches to it and reports no base.
    const again = await backend.ensureWorktree({ ...task, branch_name: onRelease.branchName }, gitConfig);
    if ('skipped' in again) throw new Error('skipped');
    expect(again.branchName).toBe(onRelease.branchName);
    expect(again.baseBranch).toBeNull();
    expect(again.forkPointSha).toBeNull();
  });

  it('falls back from a default base that is not there to master, then to the current branch', async () => {
    git('branch', '-m', 'main', 'master');
    const created = await hostBackend().ensureWorktree(task, gitConfig);
    if ('skipped' in created) throw new Error('skipped');
    expect(created.baseBranch).toBe('master');

    git('branch', '-m', 'master', 'trunk');
    fs.rmSync(path.join(repo, '.kangentic'), { recursive: true, force: true });
    git('worktree', 'prune');
    git('branch', '-D', created.branchName);
    const onTrunk = await hostBackend().ensureWorktree(task, gitConfig);
    if ('skipped' in onTrunk) throw new Error('skipped');
    expect(onTrunk.baseBranch).toBe('trunk');
  });

  it('refuses a base the task names that the host does not have, in words', async () => {
    await expect(hostBackend().ensureWorktree({ ...task, base_branch: 'nope' }, gitConfig)).rejects.toThrow('base branch nope does not exist in the repository on this host');
  });

  it('says not-a-repo for a folder that is not the top of a repository, and no-commits for an empty one', async () => {
    fs.mkdirSync(path.join(repo, 'sub'));
    const subBackend = new HostWorktrees({
      hostRepoPath: path.join(repo, 'sub'),
      shellFolder: shell,
      runCommand: (request) => runHostCommand(request, { shellPath: '/bin/sh', cwd: request.cwd ?? repo, baseEnv: process.env }),
    });
    expect(await subBackend.ensureWorktree(task, gitConfig)).toEqual({ skipped: true, reason: 'not-a-repo' });

    const empty = path.join(scratch, 'empty-repo');
    fs.mkdirSync(empty);
    spawnSync('git', ['init', '-q'], { cwd: empty });
    const emptyBackend = new HostWorktrees({
      hostRepoPath: empty,
      shellFolder: shell,
      runCommand: (request) => runHostCommand(request, { shellPath: '/bin/sh', cwd: request.cwd ?? empty, baseEnv: process.env }),
    });
    expect(await emptyBackend.ensureWorktree(task, gitConfig)).toEqual({ skipped: true, reason: 'no-commits' });
  });

  it('says nested-worktree when the project folder is itself a worktree', async () => {
    const linked = path.join(scratch, 'linked');
    git('worktree', 'add', '-q', '-b', 'other', linked);
    const backend = new HostWorktrees({
      hostRepoPath: linked,
      shellFolder: shell,
      runCommand: (request) => runHostCommand(request, { shellPath: '/bin/sh', cwd: request.cwd ?? linked, baseEnv: process.env }),
    });
    expect(await backend.ensureWorktree(task, gitConfig)).toEqual({ skipped: true, reason: 'nested-worktree' });
  });

  it('counts uncommitted files, and removing leaves nothing behind but the branch', async () => {
    const backend = hostBackend();
    const created = await backend.ensureWorktree(task, gitConfig);
    if ('skipped' in created) throw new Error('skipped');
    const hostWorktree = path.join(repo, '.kangentic', 'worktrees', '7');

    expect(await backend.pendingChanges(created.worktreePath, owner)).toEqual({ uncommittedFileCount: 0, currentBranch: created.branchName });
    fs.writeFileSync(path.join(hostWorktree, 'new.txt'), 'x');
    fs.writeFileSync(path.join(hostWorktree, 'a.txt'), 'edited');
    expect((await backend.pendingChanges(created.worktreePath, owner)).uncommittedFileCount).toBe(2);

    // The user confirmed the Done move that reached here, as for a local worktree: the removal is forced.
    expect(await backend.removeWorktree(created.worktreePath, owner)).toBe('removed');
    expect(fs.existsSync(hostWorktree)).toBe(false);
    expect(git('worktree', 'list', '--porcelain')).not.toContain('.kangentic/worktrees/7');
  });

  it('rejects, and never answers zero, for a worktree where git status fails', async () => {
    const backend = hostBackend();
    const created = await backend.ensureWorktree(task, gitConfig);
    if ('skipped' in created) throw new Error('skipped');
    const hostWorktree = path.join(repo, '.kangentic', 'worktrees', '7');
    // A damaged index: git still finds the top of the worktree, and its status cannot be read.
    fs.writeFileSync(path.join(repo, '.git', 'worktrees', '7', 'index'), 'not an index');
    expect(spawnSync('git', ['status', '--porcelain'], { cwd: hostWorktree }).status).not.toBe(0);

    await expect(backend.pendingChanges(created.worktreePath, owner)).rejects.toThrow('Git could not read');
  });

  it('rejects for a folder that is no worktree but sits inside a repository, which git would read as the parent', async () => {
    const backend = hostBackend();
    const hostFolder = path.join(repo, '.kangentic', 'worktrees', '9');
    fs.mkdirSync(hostFolder, { recursive: true });
    fs.writeFileSync(path.join(hostFolder, 'stray.txt'), 'x');
    fs.mkdirSync(path.join(shell, '.kangentic', 'worktrees', '9'), { recursive: true });

    await expect(backend.pendingChanges(path.join(shell, '.kangentic', 'worktrees', '9'), owner)).rejects.toThrow('not a worktree git can read');
  });

  it('leaves a husk at the path alone and takes the other folder', async () => {
    const backend = hostBackend();
    const hostWorktree = path.join(repo, '.kangentic', 'worktrees', '7');
    fs.mkdirSync(hostWorktree, { recursive: true });
    fs.writeFileSync(path.join(hostWorktree, 'stale.txt'), 'left over');

    const created = await backend.ensureWorktree(task, gitConfig);
    if ('skipped' in created) throw new Error('skipped');

    expect(created.worktreeFolder).toBe('7-abcdef12');
    expect(fs.readFileSync(path.join(hostWorktree, 'stale.txt'), 'utf8')).toBe('left over');
    expect(await backend.removeWorktree(path.join(shell, '.kangentic', 'worktrees', '7'), owner)).toBe('not-ours');
    expect(fs.readFileSync(path.join(hostWorktree, 'stale.txt'), 'utf8')).toBe('left over');
  });

  // Two installations, each with its own board and shell folder, on one host folder: both have a task 7 (#1194).
  describe('shared by two installations', () => {
    const theirTask = { ...task, id: '99999999-0000-4000-8000-000000000000', title: 'Their work' };
    const theirOwner = { id: theirTask.id, branch: 'their-work-99999999' };
    let theirShell: string;

    beforeEach(() => {
      theirShell = path.join(scratch, 'their-shell');
      fs.mkdirSync(theirShell, { recursive: true });
    });

    const hostFolder = (name: string): string => path.join(repo, '.kangentic', 'worktrees', name);
    const myPath = (name: string): string => path.join(shell, '.kangentic', 'worktrees', name);

    function theirBackend(): HostWorktrees {
      return new HostWorktrees({
        hostRepoPath: repo,
        shellFolder: theirShell,
        runCommand: (request) => runHostCommand(request, { shellPath: '/bin/sh', cwd: request.cwd ?? repo, baseEnv: process.env }),
      });
    }

    /** Their task 7, with a file nobody committed. */
    async function theirWorktree(): Promise<void> {
      const created = await theirBackend().ensureWorktree(theirTask, gitConfig);
      if ('skipped' in created) throw new Error('skipped');
      fs.writeFileSync(path.join(hostFolder('7'), 'unsaved.txt'), 'their work');
    }
    const theirWork = (): string => fs.readFileSync(path.join(hostFolder('7'), 'unsaved.txt'), 'utf8');

    it('gives the second task 7 a folder of its own, and the first keeps its uncommitted work', async () => {
      await theirWorktree();

      const mine = await hostBackend().ensureWorktree(task, gitConfig);
      if ('skipped' in mine) throw new Error('skipped');

      expect(mine.worktreeFolder).toBe('7-abcdef12');
      expect(mine.worktreePath).toBe(myPath('7-abcdef12'));
      expect(fs.existsSync(myPath('7-abcdef12'))).toBe(true);
      expect(git('-C', hostFolder('7-abcdef12'), 'symbolic-ref', '--short', 'HEAD')).toBe(AUTO_BRANCH);
      expect(theirWork()).toBe('their work');

      // From here on the task uses the folder it recorded.
      const recorded = { ...task, branch_name: mine.branchName, worktree_path: mine.worktreePath, worktree_folder: mine.worktreeFolder };
      expect(await hostBackend().ensureWorktree(recorded, gitConfig)).toEqual({ skipped: true, reason: 'reused' });
      expect(await hostBackend().removeWorktree(mine.worktreePath, owner)).toBe('removed');
      expect(theirWork()).toBe('their work');
    });

    it('leaves their worktree whole through a reuse, a remake, a count and a removal of a row that names it', async () => {
      await theirWorktree();
      const named = { ...task, branch_name: AUTO_BRANCH, worktree_path: myPath('7'), worktree_folder: '7' };

      await expect(hostBackend().ensureWorktree(named, gitConfig)).rejects.toBeInstanceOf(WorktreeNotOursError);
      await expect(hostBackend().ensureWorktree({ ...named, worktree_path: null }, gitConfig)).rejects.toBeInstanceOf(WorktreeNotOursError);
      expect(await hostBackend().worktreeOwnership(myPath('7'), owner)).toBe('not-ours');
      expect(await hostBackend().pendingChanges(myPath('7'), owner)).toEqual({ uncommittedFileCount: 0, currentBranch: null });
      expect(await hostBackend().removeWorktree(myPath('7'), owner)).toBe('not-ours');

      expect(theirWork()).toBe('their work');
      expect(await theirBackend().pendingChanges(path.join(theirShell, '.kangentic', 'worktrees', '7'), theirOwner)).toEqual({ uncommittedFileCount: 1, currentBranch: theirOwner.branch });
    });

    it('gives two creations at the same moment two folders, each marked with its own task', async () => {
      const [mine, theirs] = await Promise.all([hostBackend().ensureWorktree(task, gitConfig), theirBackend().ensureWorktree(theirTask, gitConfig)]);
      if ('skipped' in mine || 'skipped' in theirs) throw new Error('skipped');

      expect(mine.worktreeFolder).not.toBe(theirs.worktreeFolder);
      expect(await hostBackend().worktreeOwnership(mine.worktreePath, { ...owner, branch: null })).toBe('ours');
      expect(await theirBackend().worktreeOwnership(theirs.worktreePath, { ...theirOwner, branch: null })).toBe('ours');
    });

    it('fails a start whose recorded folder another creation has just claimed, and leaves the claim', async () => {
      fs.mkdirSync(hostFolder('7'), { recursive: true });
      const recorded = { ...task, branch_name: AUTO_BRANCH, worktree_folder: '7' };

      await expect(hostBackend().ensureWorktree(recorded, gitConfig)).rejects.toThrow('Try again in a minute');
      expect(fs.readdirSync(hostFolder('7'))).toEqual([]);

      const longAgo = new Date(Date.now() - 5 * 60_000);
      fs.utimesSync(hostFolder('7'), longAgo, longAgo);
      expect(await hostBackend().ensureWorktree(recorded, gitConfig)).toMatchObject({ worktreeFolder: '7' });
    });

    const ageFolder = (name: string): void => {
      const longAgo = new Date(Date.now() - 5 * 60_000);
      fs.utimesSync(hostFolder(name), longAgo, longAgo);
    };

    it('takes its own spare folder again when two killed creations left both folders empty, and never another claim or a spare that holds files', async () => {
      fs.mkdirSync(hostFolder('7'), { recursive: true });
      fs.mkdirSync(hostFolder('7-abcdef12'));
      ageFolder('7');
      ageFolder('7-abcdef12');

      const mine = await hostBackend().ensureWorktree(task, gitConfig);
      if ('skipped' in mine) throw new Error('skipped');
      expect(mine.worktreeFolder).toBe('7-abcdef12');
      expect(git('-C', hostFolder('7-abcdef12'), 'symbolic-ref', '--short', 'HEAD')).toBe(AUTO_BRANCH);
      // The plain number may be anyone's claim, so it is left as it was.
      expect(fs.readdirSync(hostFolder('7'))).toEqual([]);

      // A spare only just made may be this task's own creation still running: nothing is removed.
      fs.rmSync(hostFolder('7-abcdef12'), { recursive: true, force: true });
      git('worktree', 'prune');
      git('branch', '-D', AUTO_BRANCH);
      fs.mkdirSync(hostFolder('7-abcdef12'));
      await expect(hostBackend().ensureWorktree(task, gitConfig)).rejects.toThrow('Both are in use');
      expect(fs.existsSync(hostFolder('7-abcdef12'))).toBe(true);
      expect(fs.existsSync(hostFolder('7'))).toBe(true);

      // An old spare that holds a file is somebody's work, never reclaimed.
      fs.writeFileSync(path.join(hostFolder('7-abcdef12'), 'keep.txt'), 'unsaved');
      ageFolder('7-abcdef12');
      await expect(hostBackend().ensureWorktree(task, gitConfig)).rejects.toThrow('Both are in use');
      expect(fs.readFileSync(path.join(hostFolder('7-abcdef12'), 'keep.txt'), 'utf8')).toBe('unsaved');
    });

    it('clears and remakes the task\'s own leftover worktree, on a first creation and on a recorded one, and loses only what the task left there', async () => {
      const first = await hostBackend().ensureWorktree(task, gitConfig);
      if ('skipped' in first) throw new Error('skipped');
      fs.writeFileSync(path.join(hostFolder('7'), 'leftover.txt'), 'x');

      // No row recorded the worktree, so this is a first creation over the task's own folder.
      const again = await hostBackend().ensureWorktree(task, gitConfig);
      if ('skipped' in again) throw new Error('skipped');
      expect(again.worktreeFolder).toBe('7');
      expect(fs.existsSync(path.join(hostFolder('7'), 'leftover.txt'))).toBe(false);
      expect(fs.existsSync(path.join(hostFolder('7'), 'a.txt'))).toBe(true);
      expect(git('-C', hostFolder('7'), 'symbolic-ref', '--short', 'HEAD')).toBe(AUTO_BRANCH);

      // A row that names the folder but not the worktree path remakes it in the recorded folder.
      fs.writeFileSync(path.join(hostFolder('7'), 'leftover.txt'), 'x');
      const recorded = { ...task, branch_name: AUTO_BRANCH, worktree_folder: '7' };
      expect(await hostBackend().ensureWorktree(recorded, gitConfig)).toMatchObject({ worktreeFolder: '7' });
      expect(fs.existsSync(path.join(hostFolder('7'), 'leftover.txt'))).toBe(false);
      expect(git('-C', hostFolder('7'), 'symbolic-ref', '--short', 'HEAD')).toBe(AUTO_BRANCH);
    });

    it('counts every file of a worktree when no task is named, and none of another task\'s when one is', async () => {
      await theirWorktree();

      expect(await hostBackend().pendingChanges(myPath('7'), null)).toEqual({ uncommittedFileCount: 1, currentBranch: theirOwner.branch });
      expect(await hostBackend().pendingChanges(myPath('7'), owner)).toEqual({ uncommittedFileCount: 0, currentBranch: null });
    });

    it('fails a recorded start over a folder git cannot read, and leaves the folder alone', async () => {
      fs.mkdirSync(hostFolder('7'), { recursive: true });
      fs.writeFileSync(path.join(hostFolder('7'), '.git'), 'garbage');
      fs.writeFileSync(path.join(hostFolder('7'), 'keep.txt'), 'unsaved');
      const recorded = { ...task, branch_name: AUTO_BRANCH, worktree_folder: '7' };

      await expect(hostBackend().ensureWorktree(recorded, gitConfig)).rejects.toThrow('Git could not read');
      expect(fs.readFileSync(path.join(hostFolder('7'), 'keep.txt'), 'utf8')).toBe('unsaved');
      expect(fs.readFileSync(path.join(hostFolder('7'), '.git'), 'utf8')).toBe('garbage');
    });

    it('fails, and takes the worktree back off the host, when the task\'s mark cannot be written', async () => {
      // A post-checkout hook makes the mark's path a folder, so writing the mark fails without needing a root-only trick.
      const hook = path.join(repo, '.git', 'hooks', 'post-checkout');
      fs.mkdirSync(path.dirname(hook), { recursive: true });
      fs.writeFileSync(hook, '#!/bin/sh\nmkdir "$(git rev-parse --git-path kangentic-task)"\n', { mode: 0o755 });

      await expect(hostBackend().ensureWorktree(task, gitConfig)).rejects.toThrow('Could not mark');
      expect(fs.existsSync(hostFolder('7'))).toBe(false);
      expect(fs.existsSync(myPath('7'))).toBe(false);
      expect(git('worktree', 'list', '--porcelain')).not.toContain('.kangentic/worktrees/7');
    });

    it('still keeps, counts and removes the worktree of a task whose agent switched branches', async () => {
      const mine = await hostBackend().ensureWorktree(task, gitConfig);
      if ('skipped' in mine) throw new Error('skipped');
      git('-C', hostFolder('7'), 'switch', '-q', '-c', 'renamed');
      fs.writeFileSync(path.join(hostFolder('7'), 'new.txt'), 'x');

      expect(await hostBackend().ensureWorktree({ ...task, branch_name: AUTO_BRANCH, worktree_path: mine.worktreePath, worktree_folder: '7' }, gitConfig)).toEqual({ skipped: true, reason: 'reused' });
      expect(await hostBackend().pendingChanges(mine.worktreePath, owner)).toEqual({ uncommittedFileCount: 1, currentBranch: 'renamed' });
      expect(await hostBackend().removeWorktree(mine.worktreePath, owner)).toBe('removed');
      expect(fs.existsSync(hostFolder('7'))).toBe(false);
    });

    it('adopts an older version\'s unmarked worktree on the task\'s branch, and leaves one on any other branch alone', async () => {
      git('worktree', 'add', '-q', '-b', AUTO_BRANCH, hostFolder('7'));
      git('worktree', 'add', '-q', '-b', 'someone-else', hostFolder('8'));

      expect(await hostBackend().worktreeOwnership(myPath('8'), owner)).toBe('not-ours');
      expect(await hostBackend().removeWorktree(myPath('8'), owner)).toBe('not-ours');
      expect(fs.existsSync(path.join(hostFolder('8'), 'a.txt'))).toBe(true);

      expect(await hostBackend().worktreeOwnership(myPath('7'), owner)).toBe('ours');
      // Marked now, so the branch no longer decides, and the mark is not a change git reports.
      git('-C', hostFolder('7'), 'switch', '-q', '-c', 'renamed');
      expect(await hostBackend().worktreeOwnership(myPath('7'), owner)).toBe('ours');
      expect(await hostBackend().worktreeOwnership(myPath('7'), { id: theirTask.id, branch: 'renamed' })).toBe('not-ours');
      expect(git('-C', hostFolder('7'), 'status', '--porcelain')).toBe('');
    });

    it('finishes a removal that was cut short, since what is left still says whose it is', async () => {
      const mine = await hostBackend().ensureWorktree(task, gitConfig);
      if ('skipped' in mine) throw new Error('skipped');
      git('-C', hostFolder('7'), 'switch', '-q', '-c', 'renamed');
      fs.rmSync(path.join(hostFolder('7'), 'a.txt'), { force: true });

      expect(await hostBackend().removeWorktree(mine.worktreePath, owner)).toBe('removed');
      expect(fs.existsSync(hostFolder('7'))).toBe(false);
      // A retry that finds nothing is done too.
      expect(await hostBackend().removeWorktree(mine.worktreePath, owner)).toBe('removed');
    });

    it('rejects, and removes nothing, when git cannot read the folder', async () => {
      const mine = await hostBackend().ensureWorktree(task, gitConfig);
      if ('skipped' in mine) throw new Error('skipped');
      fs.writeFileSync(path.join(hostFolder('7'), '.git'), 'garbage');

      await expect(hostBackend().worktreeOwnership(mine.worktreePath, owner)).rejects.toThrow('Git could not read');
      expect(await hostBackend().removeWorktree(mine.worktreePath, owner)).toBe('failed');
      expect(fs.existsSync(path.join(hostFolder('7'), 'a.txt'))).toBe(true);
    });
  });

  it('puts no quote, space or dollar sign of a task title into the shell as code', async () => {
    const marker = path.join(scratch, 'pwned');
    const created = await hostBackend().ensureWorktree({ ...task, title: `x'; touch ${marker}; echo '` }, gitConfig);
    if ('skipped' in created) throw new Error('skipped');

    expect(fs.existsSync(marker)).toBe(false);
  });
});
