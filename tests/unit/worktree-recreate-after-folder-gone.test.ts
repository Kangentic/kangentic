/**
 * A task's card outlives its worktree folder, so Resume has to be able to make
 * the folder again. Git refuses to add a path it still has registered ("missing
 * but already registered worktree"), and the branch reads as checked out there,
 * so without a prune first the card's only way back fails.
 *
 * Real git and a real temp repo: this pins what git itself does, which no mock
 * could. Red without the prune in `createWorktree`.
 */
import { describe, it, expect, beforeAll, beforeEach, afterAll, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { WorktreeManager } from '../../src/main/git/worktree-manager';
import { clearFetchCache } from '../../src/main/git/fetch-throttle';

vi.setConfig({ testTimeout: 60_000 });

let workspace: string;
let projectPath: string;

function run(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, windowsHide: true }).toString();
}

beforeAll(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-recreate-')));
  projectPath = path.join(workspace, 'project');
  fs.mkdirSync(projectPath);
  run(projectPath, ['init', '-b', 'main']);
  run(projectPath, ['config', 'user.email', 'dev@example.com']);
  run(projectPath, ['config', 'user.name', 'Dev']);
  fs.writeFileSync(path.join(projectPath, '.gitignore'), '.kangentic/\n');
  fs.writeFileSync(path.join(projectPath, 'README.md'), 'project\n');
  run(projectPath, ['add', '-A']);
  run(projectPath, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'initial']);
  clearFetchCache();
});

afterAll(async () => {
  clearFetchCache();
  await fs.promises.rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('a worktree folder deleted behind git\'s back', () => {
  it('comes back at the same path, on the same branch, with its commits', async () => {
    const task = {
      id: 'aaaa1111-0000-0000-0000-000000000000',
      title: 'Recreate me',
      display_id: 42,
      worktree_path: null as string | null,
      worktree_folder: null as string | null,
      branch_name: null as string | null,
    };
    const manager = new WorktreeManager(projectPath);
    const first = await manager.withLock(() => manager.createWorktree(task, 'main'));
    fs.writeFileSync(path.join(first.worktreePath, 'work.txt'), 'committed work\n');
    run(first.worktreePath, ['add', '-A']);
    run(first.worktreePath, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'work']);
    const tip = run(first.worktreePath, ['rev-parse', 'HEAD']).trim();

    // What the sweep did: the folder goes, and git still has it registered.
    fs.rmSync(first.worktreePath, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    expect(run(projectPath, ['worktree', 'list', '--porcelain'])).toContain('prunable');

    const recreated = await manager.withLock(() => manager.createWorktree(
      { ...task, worktree_path: first.worktreePath, worktree_folder: first.worktreeFolder, branch_name: first.branchName },
      'main',
      first.branchName,
    ));

    expect(recreated.worktreePath).toBe(first.worktreePath);
    expect(run(recreated.worktreePath, ['rev-parse', 'HEAD']).trim()).toBe(tip);
    expect(fs.readFileSync(path.join(recreated.worktreePath, 'work.txt'), 'utf-8')).toContain('committed work');
  });

  it('a first creation runs no prune, so it adds no git process to every task\'s start', async () => {
    const manager = new WorktreeManager(projectPath);
    const task = {
      id: 'bbbb2222-0000-0000-0000-000000000000',
      title: 'First creation',
      display_id: 43,
      worktree_path: null as string | null,
      worktree_folder: null as string | null,
      branch_name: null as string | null,
    };
    const other = await manager.withLock(() => manager.createWorktree(
      { ...task, id: 'cccc3333-0000-0000-0000-000000000000', title: 'Other', display_id: 44 },
      'main',
    ));
    fs.rmSync(other.worktreePath, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });

    await manager.withLock(() => manager.createWorktree(task, 'main'));

    // Pruned, it would have dropped the other task's stale registration too.
    expect(run(projectPath, ['worktree', 'list', '--porcelain'])).toContain('prunable');
  });

  // Sentry DESKTOP-8M: the row held no path (a Done move clears it), so nothing pruned, and
  // startup recovery failed on the same registration at every launch.
  describe('when the task\'s row holds no worktree path', () => {
    const rowWithoutPath = (id: string, title: string, displayId: number) => ({
      id, title, display_id: displayId, worktree_path: null as string | null, worktree_folder: null as string | null, branch_name: null as string | null,
    });
    const removeFolder = (folder: string): void => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    /** The folder `createWorktree` gives a task with this number, as git prints it. */
    const folderOf = (displayId: number): string => path.join(projectPath, '.kangentic', 'worktrees', String(displayId));

    beforeEach(() => {
      vi.stubEnv('LC_ALL', 'C');
      vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    });

    afterEach(() => {
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
    });

    it('starts on its own branch, with its commits', async () => {
      const task = rowWithoutPath('dddd4444-0000-0000-0000-000000000000', 'Back from Done', 45);
      const manager = new WorktreeManager(projectPath);
      const first = await manager.withLock(() => manager.createWorktree(task, 'main'));
      fs.writeFileSync(path.join(first.worktreePath, 'done.txt'), 'finished work\n');
      run(first.worktreePath, ['add', '-A']);
      run(first.worktreePath, ['-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'done']);
      const tip = run(first.worktreePath, ['rev-parse', 'HEAD']).trim();
      removeFolder(first.worktreePath);

      const second = await manager.withLock(() => manager.createWorktree(task, 'main', first.branchName));

      expect(second.worktreePath).toBe(first.worktreePath);
      expect(run(second.worktreePath, ['rev-parse', 'HEAD']).trim()).toBe(tip);
      expect(run(second.worktreePath, ['branch', '--show-current']).trim()).toBe(first.branchName);
      // The branch was there before, so where it was cut is not known.
      expect(second.baseBranch).toBeNull();
    });

    // `worktree add -b` makes the branch and only then looks at the path, so the refused
    // attempt leaves the branch behind and a plain second `-b` would fail on it.
    it('starts on a new branch, and still says where that branch was cut', async () => {
      run(projectPath, ['worktree', 'add', '-b', 'held-by-the-old-folder', folderOf(46), 'main']);
      removeFolder(folderOf(46));
      const manager = new WorktreeManager(projectPath);

      const created = await manager.withLock(() => manager.createWorktree(
        rowWithoutPath('eeee5555-0000-0000-0000-000000000000', 'New branch', 46), 'main',
      ));

      expect(run(created.worktreePath, ['branch', '--show-current']).trim()).toBe(created.branchName);
      expect(created.baseBranch).toBe('main');
      expect(created.forkPointSha).toBe(run(projectPath, ['rev-parse', 'main']).trim());
    });

    it('leaves a worktree somebody locked alone, and fails with git\'s words', async () => {
      run(projectPath, ['worktree', 'add', '-b', 'on-a-removable-drive', folderOf(47), 'main']);
      run(projectPath, ['worktree', 'lock', folderOf(47)]);
      removeFolder(folderOf(47));
      const manager = new WorktreeManager(projectPath);

      await expect(manager.withLock(() => manager.createWorktree(
        rowWithoutPath('ffff6666-0000-0000-0000-000000000000', 'Locked', 47), 'main',
      ))).rejects.toThrow(/missing but locked worktree/);

      expect(run(projectPath, ['worktree', 'list', '--porcelain'])).toContain('refs/heads/on-a-removable-drive');
    });

    it('fails with git\'s refusal, not the prune\'s, when the prune fails', async () => {
      run(projectPath, ['worktree', 'add', '-b', 'prune-will-fail', folderOf(48), 'main']);
      removeFolder(folderOf(48));
      const manager = new WorktreeManager(projectPath);
      const client = (manager as unknown as { git: { raw(args: string[]): Promise<string> } }).git;
      const raw = client.raw.bind(client);
      vi.spyOn(client, 'raw').mockImplementation(async (args) => {
        if (args[0] === 'worktree' && args[1] === 'prune') throw new Error('the prune failed');
        return raw(args);
      });

      await expect(manager.withLock(() => manager.createWorktree(
        rowWithoutPath('abab7777-0000-0000-0000-000000000000', 'Prune fails', 48), 'main',
      ))).rejects.toThrow(/missing but already registered worktree/);
    });
  });
});

// The cleanup after a failed creation deletes with `git branch -D`, so git itself has to say that no
// commit goes with the branch.
describe('removeBranchIfNothingLost', () => {
  const branchNames = (): string[] => run(projectPath, ['for-each-ref', '--format=%(refname:short)', 'refs/heads/']).trim().split('\n');

  it('deletes a branch an attempt just cut, and keeps one that holds a commit nothing else has', async () => {
    const manager = new WorktreeManager(projectPath);
    run(projectPath, ['branch', 'just-cut', 'main']);
    const tree = run(projectPath, ['rev-parse', 'main^{tree}']).trim();
    const commit = run(projectPath, ['commit-tree', tree, '-p', 'main', '-m', 'never pushed']).trim();
    run(projectPath, ['branch', 'own-work', commit]);

    expect(await manager.removeBranchIfNothingLost('just-cut')).toBe(true);
    expect(await manager.removeBranchIfNothingLost('own-work')).toBe(false);
    expect(await manager.removeBranchIfNothingLost('never-made')).toBe(false);

    expect(branchNames()).toContain('own-work');
    expect(branchNames()).not.toContain('just-cut');

    // Once the commit is on another ref, deleting the branch loses nothing.
    run(projectPath, ['update-ref', 'refs/remotes/origin/own-work', commit]);
    expect(await manager.removeBranchIfNothingLost('own-work')).toBe(true);
  });
});
