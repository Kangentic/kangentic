/**
 * git runs a repository's `post-checkout` hook after it finished the worktree, and hands
 * the hook's exit code on as its own. A hook that exits non-zero therefore failed every
 * worktree start in the project, over a worktree with nothing wrong with it.
 *
 * Real git and real hooks: what git leaves behind, and when it runs the hook, is the
 * whole question. Every case that must still fail is here too, because taking a worktree
 * that is not finished would start an agent in half a checkout.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

vi.mock('electron', () => ({ app: { getPath: () => '/mock', isPackaged: false } }));

import { WorktreeManager } from '../../src/main/git/worktree-manager';
import { addWorktree, checkOutRef } from '../../src/main/git/worktree-add';
import { GitCommandError } from '../../src/main/git/git-command-error';
import { gitAt, type GitClient } from '../../src/main/git/git-client';
import { clearFetchCache } from '../../src/main/git/fetch-throttle';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const FAILING_HOOK = 'echo "acme hook says no" >&2\nexit 3\n';

let workspace: string;
let projectPath: string;
let warnings: string[];
let previousLocale: string | undefined;

function run(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
}

/** The repository's own hook folder, named outright so a developer's global `core.hooksPath` cannot hide it. */
function installHook(body: string): void {
  const hooksFolder = path.join(workspace, 'hooks');
  fs.mkdirSync(hooksFolder, { recursive: true });
  fs.writeFileSync(path.join(hooksFolder, 'post-checkout'), `#!/bin/sh\n${body}`, { mode: 0o755 });
  run(projectPath, ['config', 'core.hooksPath', hooksFolder.replace(/\\/g, '/')]);
}

function taskNumbered(displayId: number): { id: string; title: string; display_id: number; worktree_path: string | null; worktree_folder: string | null } {
  return { id: `${String(displayId).padStart(8, '0')}-0000-4000-8000-000000000000`, title: 'Hooked task', display_id: displayId, worktree_path: null, worktree_folder: null };
}

async function rejectionOf(attempt: Promise<unknown>): Promise<GitCommandError> {
  const outcome = await attempt.then(() => null, (error: unknown) => error);
  if (!(outcome instanceof GitCommandError)) throw new Error(`expected a GitCommandError, got ${String(outcome)}`);
  return outcome;
}

function worktreeAt(name: string): string {
  return path.join(projectPath, '.kangentic', 'worktrees', name);
}

beforeEach(() => {
  previousLocale = process.env.LC_ALL;
  process.env.LC_ALL = 'C';
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-hook-')));
  projectPath = path.join(workspace, 'project');
  fs.mkdirSync(projectPath);
  run(projectPath, ['init', '-b', 'main']);
  run(projectPath, ['config', 'user.email', 'dev@example.com']);
  run(projectPath, ['config', 'user.name', 'Dev']);
  run(projectPath, ['config', 'commit.gpgsign', 'false']);
  fs.writeFileSync(path.join(projectPath, '.gitignore'), '.kangentic/\n');
  fs.writeFileSync(path.join(projectPath, 'README.md'), 'project\n');
  run(projectPath, ['add', '-A']);
  run(projectPath, ['commit', '-q', '-m', 'initial']);
  clearFetchCache();
  warnings = [];
  vi.spyOn(console, 'warn').mockImplementation((...parts: unknown[]) => { warnings.push(parts.map(String).join(' ')); });
});

afterEach(async () => {
  vi.restoreAllMocks();
  clearFetchCache();
  if (previousLocale === undefined) delete process.env.LC_ALL;
  else process.env.LC_ALL = previousLocale;
  await fs.promises.rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('a post-checkout hook that exits non-zero', () => {
  it('leaves a first start with its worktree, on a new branch cut from the base', async () => {
    installHook(FAILING_HOOK);
    const manager = new WorktreeManager(projectPath);

    const created = await manager.withLock(() => manager.createWorktree(taskNumbered(5), 'main'));

    expect(fs.readFileSync(path.join(created.worktreePath, 'README.md'), 'utf8')).toContain('project');
    expect(run(created.worktreePath, ['symbolic-ref', '--short', 'HEAD'])).toBe(created.branchName);
    expect(created.baseBranch).toBe('main');
    expect(created.forkPointSha).toBe(run(projectPath, ['rev-parse', 'main']));
    // The configuration after the add ran as well, so the worktree is a whole one.
    expect(run(created.worktreePath, ['config', 'kangentic.baseBranch'])).toBe('main');
  });

  it('leaves a start on an existing branch with that branch and its commits', async () => {
    run(projectPath, ['branch', 'own-work']);
    const tree = run(projectPath, ['rev-parse', 'main^{tree}']);
    const commit = run(projectPath, ['commit-tree', tree, '-p', 'main', '-m', 'work']);
    run(projectPath, ['update-ref', 'refs/heads/own-work', commit]);
    installHook(FAILING_HOOK);
    const manager = new WorktreeManager(projectPath);

    const created = await manager.withLock(() => manager.createWorktree(taskNumbered(6), 'main', 'own-work'));

    expect(run(created.worktreePath, ['symbolic-ref', '--short', 'HEAD'])).toBe('own-work');
    expect(run(created.worktreePath, ['rev-parse', 'HEAD'])).toBe(commit);
  });

  it('writes one local log line with the exit code and the hook\'s own words', async () => {
    installHook(FAILING_HOOK);
    const manager = new WorktreeManager(projectPath);

    await manager.withLock(() => manager.createWorktree(taskNumbered(7), 'main'));

    const lines = warnings.filter((line) => line.startsWith('[WORKTREE]') && line.includes('exited 3'));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('acme hook says no');
  });

  it('leaves a spare built, and the claim of it on the task\'s new branch at the fetched base', async () => {
    installHook(FAILING_HOOK);
    const manager = new WorktreeManager(projectPath);

    const sparePath = await manager.withLock(() => manager.createSpareCheckout('spare-0a0a0a0a', 'main'));
    expect(run(sparePath, ['rev-parse', 'HEAD'])).toBe(run(projectPath, ['rev-parse', 'main']));

    // The base moved on after the build, so the claim has files to write as well as a branch to make.
    fs.writeFileSync(path.join(projectPath, 'later.txt'), 'later\n');
    run(projectPath, ['add', '-A']);
    run(projectPath, ['commit', '-q', '-m', 'later']);
    const tip = await manager.withLock(() => manager.switchSpareToNewBranch(sparePath, 'claimed-branch', 'main', 'main'));

    expect(tip).toBe(run(projectPath, ['rev-parse', 'main']));
    expect(run(sparePath, ['symbolic-ref', '--short', 'HEAD'])).toBe('claimed-branch');
    expect(fs.existsSync(path.join(sparePath, 'later.txt'))).toBe(true);
  });

  // Only Windows caps a path at 260 characters. The add lifts the cap for its own command, so a
  // check that forgot to would read every deep file as deleted.
  it.runIf(process.platform === 'win32')('keeps a worktree whose files pass the 260 character limit', async () => {
    const deepFile = `${Array.from({ length: 6 }, (_, level) => `folder-${level}-${'x'.repeat(32)}`).join('/')}/deep.txt`;
    const blob = run(projectPath, ['rev-parse', 'HEAD:README.md']);
    run(projectPath, ['update-index', '--add', '--cacheinfo', `100644,${blob},${deepFile}`]);
    run(projectPath, ['commit', '-q', '-m', 'a deep file']);
    installHook(FAILING_HOOK);

    const manager = new WorktreeManager(projectPath);

    const created = await manager.withLock(() => manager.createWorktree(taskNumbered(9), 'main'));

    expect(path.join(created.worktreePath, deepFile).length).toBeGreaterThan(260);
    expect(fs.existsSync(path.join(created.worktreePath, deepFile))).toBe(true);
  });

  /** An `origin` holding main, and a commit of main's own tree for a hook to move `origin/main` to. */
  function withOrigin(): { start: string; other: string } {
    const remotePath = path.join(workspace, 'origin.git');
    run(workspace, ['clone', '-q', '--bare', projectPath, remotePath]);
    run(projectPath, ['remote', 'add', 'origin', remotePath]);
    run(projectPath, ['fetch', '-q', 'origin']);
    const start = run(projectPath, ['rev-parse', 'origin/main']);
    const other = run(projectPath, ['commit-tree', run(projectPath, ['rev-parse', 'main^{tree}']), '-p', 'main', '-m', 'other']);
    return { start, other };
  }

  it('builds a spare at the commit origin had before git ran, when the hook moves origin', async () => {
    const { start, other } = withOrigin();
    installHook(`git update-ref refs/remotes/origin/main ${other}\nexit 1\n`);
    const manager = new WorktreeManager(projectPath);

    const sparePath = await manager.withLock(() => manager.createSpareCheckout('spare-0d0d0d0d', 'main'));

    expect(run(projectPath, ['rev-parse', 'origin/main'])).toBe(other);
    expect(run(sparePath, ['rev-parse', 'HEAD'])).toBe(start);
  });

  it('claims a spare at the commit origin had before git ran, when the hook moves origin', async () => {
    const { start, other } = withOrigin();
    const manager = new WorktreeManager(projectPath);
    const sparePath = await manager.withLock(() => manager.createSpareCheckout('spare-0e0e0e0e', 'main'));
    installHook(`git update-ref refs/remotes/origin/main ${other}\nexit 1\n`);

    const tip = await manager.withLock(() => manager.switchSpareToNewBranch(sparePath, 'claimed-branch', 'origin/main', 'main'));

    expect(run(projectPath, ['rev-parse', 'origin/main'])).toBe(other);
    expect(tip).toBe(start);
    expect(run(sparePath, ['symbolic-ref', '--short', 'HEAD'])).toBe('claimed-branch');
  });

  /** An empty folder at the task's path that the manager cannot delete, so it adds into it. */
  function managerReusingAnEmptyFolder(displayId: number): WorktreeManager {
    fs.mkdirSync(worktreeAt(String(displayId)), { recursive: true });
    const manager = new WorktreeManager(projectPath);
    vi.spyOn(
      manager as unknown as { removeWorktreeInternal: () => Promise<{ removed: boolean; timedOut: boolean; holders: never[] }> },
      'removeWorktreeInternal',
    ).mockResolvedValue({ removed: false, timedOut: false, holders: [] });
    return manager;
  }

  it('keeps a start that added into an empty folder it could not delete', async () => {
    installHook(FAILING_HOOK);
    const manager = managerReusingAnEmptyFolder(14);

    const created = await manager.withLock(() => manager.createWorktree(taskNumbered(14), 'main'));

    expect(created.worktreePath).toBe(worktreeAt('14'));
    expect(run(created.worktreePath, ['symbolic-ref', '--short', 'HEAD'])).toBe(created.branchName);
  });

  it('takes an empty folder the caller chose to reuse', async () => {
    installHook(FAILING_HOOK);
    fs.mkdirSync(worktreeAt('8'), { recursive: true });

    await addWorktree(gitAt(projectPath), {
      worktreePath: worktreeAt('8'), args: ['worktree', 'add', '--force', '-b', 'husk', worktreeAt('8'), 'main'], expected: { branch: 'husk' }, reusesEmptyFolder: true,
    });

    expect(run(worktreeAt('8'), ['symbolic-ref', '--short', 'HEAD'])).toBe('husk');
  });
});

describe('a checkout in the project folder under a post-checkout hook that exits non-zero', () => {
  function checkOutHere(ref: string): Promise<void> {
    return checkOutRef(gitAt(projectPath), { directory: projectPath, ref });
  }

  it('leaves a task with no worktree on its branch', async () => {
    run(projectPath, ['branch', 'own-work']);
    installHook(FAILING_HOOK);

    await new WorktreeManager(projectPath).checkoutBranch('own-work');

    expect(run(projectPath, ['symbolic-ref', '--short', 'HEAD'])).toBe('own-work');
    // Unlike `worktree add`, checkout answers 1 whatever the hook exited with.
    expect(warnings.filter((line) => line.startsWith('[WORKTREE] git checkout exited 1'))).toHaveLength(1);
  });

  it('takes a branch that exists only on the remote, and a tag', async () => {
    const remotePath = path.join(workspace, 'remote.git');
    run(workspace, ['clone', '-q', '--bare', projectPath, remotePath]);
    run(remotePath, ['branch', 'theirs', 'main']);
    run(projectPath, ['remote', 'add', 'origin', remotePath]);
    run(projectPath, ['fetch', '-q', 'origin']);
    run(projectPath, ['tag', 'v1']);
    installHook(FAILING_HOOK);

    await checkOutHere('theirs');
    expect(run(projectPath, ['symbolic-ref', '--short', 'HEAD'])).toBe('theirs');

    await checkOutHere('v1');
    expect(run(projectPath, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe('HEAD');
  });

  it('still fails when git refused the checkout', async () => {
    run(projectPath, ['checkout', '-q', '-b', 'own-work']);
    fs.writeFileSync(path.join(projectPath, 'README.md'), 'own work\n');
    run(projectPath, ['commit', '-q', '-am', 'own work']);
    run(projectPath, ['checkout', '-q', 'main']);
    fs.writeFileSync(path.join(projectPath, 'README.md'), 'not committed\n');
    installHook(FAILING_HOOK);

    await rejectionOf(checkOutHere('own-work'));
    await rejectionOf(checkOutHere('no-such-branch'));
    expect(run(projectPath, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
  });

  it('still fails when HEAD stayed detached at the commit the branch is on', async () => {
    run(projectPath, ['branch', 'own-work']);
    run(projectPath, ['checkout', '-q', '--detach']);
    fs.writeFileSync(path.join(projectPath, '.git', 'index.lock'), '');

    await rejectionOf(checkOutHere('own-work'));
  });

  it('still fails a refused tag checkout when HEAD is on a branch at the tag\'s commit', async () => {
    run(projectPath, ['tag', 'v1']);
    fs.writeFileSync(path.join(projectPath, '.git', 'index.lock'), '');

    await rejectionOf(checkOutHere('v1'));
    expect(run(projectPath, ['symbolic-ref', '--short', 'HEAD'])).toBe('main');
  });

  it('still fails a refused tag checkout when HEAD is detached at another commit', async () => {
    run(projectPath, ['tag', 'v1']);
    fs.writeFileSync(path.join(projectPath, 'later.txt'), 'later\n');
    run(projectPath, ['add', '-A']);
    run(projectPath, ['commit', '-q', '-m', 'later']);
    run(projectPath, ['checkout', '-q', '--detach']);
    fs.writeFileSync(path.join(projectPath, '.git', 'index.lock'), '');

    await rejectionOf(checkOutHere('v1'));
  });

  it('still fails a task\'s checkout when the hook left a tracked file changed', async () => {
    run(projectPath, ['branch', 'own-work']);
    installHook('echo changed > README.md\nexit 1\n');

    await rejectionOf(new WorktreeManager(projectPath).checkoutBranch('own-work'));
  });
});

describe('a failed add whose worktree is in doubt still fails', () => {
  it.each([
    ['changed a tracked file', 'echo changed > README.md\nexit 1\n'],
    ['left a file git does not ignore', 'echo new > left-behind.txt\nexit 1\n'],
    ['moved the worktree to another branch', 'git symbolic-ref HEAD refs/heads/elsewhere\nexit 1\n'],
  ])('when the hook %s', async (_what, body) => {
    run(projectPath, ['branch', 'elsewhere']);
    installHook(body);
    const manager = new WorktreeManager(projectPath);

    const error = await rejectionOf(manager.withLock(() => manager.createWorktree(taskNumbered(9), 'main')));

    expect(error.exitCode).toBe(1);
    expect(error.worktreeLeft).toBe('modified');
  });

  // git locks a worktree it is still making with a reason, which the list prints on the same line.
  it.each([
    ['with no reason', 'git worktree lock .\nexit 1\n'],
    ['with a reason', 'git worktree lock --reason initializing .\nexit 1\n'],
  ])('when the hook locked the worktree %s', async (_what, body) => {
    installHook(body);
    const manager = new WorktreeManager(projectPath);

    const error = await rejectionOf(manager.withLock(() => manager.createWorktree(taskNumbered(15), 'main')));

    expect(run(projectPath, ['worktree', 'list', '--porcelain'])).toContain('\nlocked');
    expect(error.worktreeLeft).toBe('partial');
  });

  it('when the start was called off during an add that the hook then failed', async () => {
    installHook(FAILING_HOOK);
    const manager = new WorktreeManager(projectPath);
    const controller = new AbortController();
    const { git } = manager as unknown as { git: GitClient };
    const runGit = git.raw.bind(git);
    vi.spyOn(git, 'raw').mockImplementation(async (args) => {
      try {
        return await runGit(args);
      } catch (error) {
        if (args.includes('add')) controller.abort();
        throw error;
      }
    });

    await rejectionOf(manager.withLock(() => manager.createWorktree(taskNumbered(16), 'main', null, { signal: controller.signal })));
    expect(controller.signal.aborted).toBe(true);
  });

  it('when a claimed spare is on the new branch but not at the start point', async () => {
    const manager = new WorktreeManager(projectPath);
    const sparePath = await manager.withLock(() => manager.createSpareCheckout('spare-0f0f0f0f', 'main'));
    installHook('git commit -q --allow-empty -m moved\nexit 1\n');

    await rejectionOf(manager.withLock(() => manager.switchSpareToNewBranch(sparePath, 'claimed-branch', 'main', 'main')));

    expect(run(sparePath, ['symbolic-ref', '--short', 'HEAD'])).toBe('claimed-branch');
    expect(run(sparePath, ['rev-parse', 'HEAD'])).not.toBe(run(projectPath, ['rev-parse', 'main']));
  });

  it('when the hook deleted the worktree\'s own git file, whose folder git can no longer read', async () => {
    installHook('rm -f .git\nexit 1\n');
    const manager = new WorktreeManager(projectPath);

    const error = await rejectionOf(manager.withLock(() => manager.createWorktree(taskNumbered(10), 'main')));

    expect(error.worktreeLeft).toBe('unknown');
  });

  it('when a worktree was already at the path, clean and on the branch asked for', async () => {
    run(projectPath, ['worktree', 'add', '-q', '-b', 'theirs', worktreeAt('11'), 'main']);

    const error = await rejectionOf(addWorktree(gitAt(projectPath), {
      worktreePath: worktreeAt('11'), args: ['worktree', 'add', worktreeAt('11'), 'theirs'], expected: { branch: 'theirs' }, reusesEmptyFolder: false,
    }));

    expect(error.worktreeLeft).toBe('unknown');
  });

  it('when a detached worktree is not at the start point\'s commit', async () => {
    const first = run(projectPath, ['rev-parse', 'main']);
    fs.writeFileSync(path.join(projectPath, 'later.txt'), 'later\n');
    run(projectPath, ['add', '-A']);
    run(projectPath, ['commit', '-q', '-m', 'later']);
    installHook(FAILING_HOOK);

    const error = await rejectionOf(addWorktree(gitAt(projectPath), {
      worktreePath: worktreeAt('12'), args: ['worktree', 'add', '--detach', worktreeAt('12'), 'main'], expected: { detachedAt: first }, reusesEmptyFolder: false,
    }));

    expect(error.worktreeLeft).toBe('modified');
  });

  it('when the start was called off while git ran', async () => {
    installHook(FAILING_HOOK);
    const controller = new AbortController();
    controller.abort();

    await rejectionOf(addWorktree(gitAt(projectPath), {
      worktreePath: worktreeAt('13'), args: ['worktree', 'add', '-b', 'stopped', worktreeAt('13'), 'main'], expected: { branch: 'stopped' }, reusesEmptyFolder: false, signal: controller.signal,
    }));
  });

  // The git client resolves a failed or killed command that wrote nothing to stderr with what it
  // printed. For a status that is nothing at all, which must not read as a clean tree.
  it('when git status answered with nothing, after an add and after a task\'s checkout', async () => {
    run(projectPath, ['branch', 'own-work']);
    installHook(FAILING_HOOK);
    // On the client's prototype: the add reads its status with a client of the new worktree's own.
    const client = Object.getPrototypeOf(gitAt(projectPath)) as GitClient;
    const runGit = client.raw;
    vi.spyOn(client, 'raw').mockImplementation(function (this: GitClient, args: string[]) {
      return args.includes('status') && args.includes('--branch') ? Promise.resolve('') : runGit.call(this, args);
    });
    const manager = new WorktreeManager(projectPath);

    const error = await rejectionOf(manager.withLock(() => manager.createWorktree(taskNumbered(17), 'main')));
    expect(error.worktreeLeft).toBe('unknown');

    await rejectionOf(manager.checkoutBranch('own-work'));
  });

  it('when a claimed spare is not on the new branch', async () => {
    const manager = new WorktreeManager(projectPath);
    const sparePath = await manager.withLock(() => manager.createSpareCheckout('spare-0b0b0b0b', 'main'));
    run(projectPath, ['branch', 'elsewhere']);
    installHook('git symbolic-ref HEAD refs/heads/elsewhere\nexit 1\n');

    await rejectionOf(manager.withLock(() => manager.switchSpareToNewBranch(sparePath, 'claimed-branch', 'main', 'main')));
  });

  it('when git refused the claim before it moved the spare', async () => {
    const manager = new WorktreeManager(projectPath);
    const sparePath = await manager.withLock(() => manager.createSpareCheckout('spare-0c0c0c0c', 'main'));
    run(projectPath, ['branch', 'claimed-branch']);

    await rejectionOf(manager.withLock(() => manager.switchSpareToNewBranch(sparePath, 'claimed-branch', 'main', 'main')));
  });
});
