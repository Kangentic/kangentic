/**
 * Edge cases of src/main/git-actions/stage-files.ts on real git in a temp
 * repository: the unborn branch (no commit yet), path checking, a discard of an
 * untracked file whose name holds glob characters, a detached HEAD, and a task
 * whose worktree sits on another branch.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkedPaths, discardFileInTarget, snapshotFileInTarget, stageFilesInTarget } from '../../src/main/git-actions/stage-files';
import type { ResolvedGitTarget } from '../../src/main/git-actions/action-target';
import { RefusalError } from '../../src/shared/error-reporting/refusal';
import type { Task } from '../../src/shared/types';

let root: string;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
const write = (name: string, text: string): void => {
  fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  fs.writeFileSync(path.join(root, name), text);
};
const staged = (): string[] => git('diff', '--cached', '--name-only').split('\n').filter(Boolean).sort();

function target(task: Task | null = null): ResolvedGitTarget {
  return { target: { kind: 'terminal', slot: 'slot-1' }, projectId: 'project-1', projectPath: root, directory: root, task, baseBranch: 'main', sessionId: null };
}

function initRepo(): void {
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Dev');
  git('config', 'user.email', 'dev@example.com');
  git('config', 'core.autocrlf', 'false');
  git('config', 'commit.gpgsign', 'false');
}

function commitBase(): void {
  write('base.txt', 'base\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-stage-review-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('unstage on an unborn branch', () => {
  it('unstages a file that was edited after it was staged, and keeps the edit on disk', async () => {
    initRepo();
    write('first.txt', 'first\n');
    await stageFilesInTarget(target(), { paths: ['first.txt'], staged: true });
    expect(staged()).toEqual(['first.txt']);
    write('first.txt', 'first edited\n');

    await stageFilesInTarget(target(), { paths: ['first.txt'], staged: false });

    expect(staged()).toEqual([]);
    expect(fs.readFileSync(path.join(root, 'first.txt'), 'utf8')).toBe('first edited\n');
  });

  it('unstages two files at once when one of them was never staged', async () => {
    initRepo();
    write('first.txt', 'first\n');
    write('second.txt', 'second\n');
    await stageFilesInTarget(target(), { paths: ['first.txt'], staged: true });

    await expect(stageFilesInTarget(target(), { paths: ['first.txt', 'second.txt'], staged: false })).resolves.toBeUndefined();

    expect(staged()).toEqual([]);
    expect(fs.existsSync(path.join(root, 'second.txt'))).toBe(true);
  });
});

describe('checkedPaths', () => {
  it.each([
    ['the root', '.'],
    ['a path that normalizes to the root', 'a/..'],
    ['a path above the checkout', '../x'],
  ])('refuses %s', (_label, entry) => {
    expect(() => checkedPaths([entry])).toThrow(RefusalError);
  });

  it('refuses a string that is not a list, and an empty list', () => {
    expect(() => checkedPaths('a.ts' as unknown)).toThrow(RefusalError);
    expect(() => checkedPaths([])).toThrow(RefusalError);
  });

  it('returns the normalized form of a path', () => {
    expect(checkedPaths(['./a/b.ts'])).toEqual(['a/b.ts']);
  });
});

describe('discard of an untracked file with glob characters in its name', () => {
  it('deletes only the bracketed file, not the sibling its brackets would match', async () => {
    initRepo();
    write('app/[id]/page.tsx', 'page\n');
    write('app/i/page.tsx', 'other\n');
    const snapshot = await snapshotFileInTarget(target(), 'app/[id]/page.tsx');

    await discardFileInTarget(target(), { path: 'app/[id]/page.tsx', expectedObjectId: snapshot.objectId });

    expect(fs.existsSync(path.join(root, 'app/[id]/page.tsx'))).toBe(false);
    expect(fs.readFileSync(path.join(root, 'app/i/page.tsx'), 'utf8')).toBe('other\n');
  });
});

describe('a checkout staging may not touch', () => {
  it('rejects staging on a detached HEAD', async () => {
    initRepo();
    commitBase();
    git('checkout', '-q', '--detach');
    write('base.txt', 'changed\n');

    await expect(stageFilesInTarget(target(), { paths: ['base.txt'], staged: true })).rejects.toThrow('No branch is checked out');
    expect(staged()).toEqual([]);
  });

  it("refuses staging when a task's worktree is on another branch", async () => {
    initRepo();
    commitBase();
    write('base.txt', 'changed\n');
    const task = { worktree_path: root, branch_name: 'other' } as unknown as Task;

    await expect(stageFilesInTarget(target(task), { paths: ['base.txt'], staged: true })).rejects.toThrow("not this task's branch");
    expect(staged()).toEqual([]);
  });
});
