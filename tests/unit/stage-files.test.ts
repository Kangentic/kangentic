/**
 * Stage, unstage and discard whole files (src/main/git-actions/stage-files.ts)
 * on real git in a temp repository. A route file named with brackets proves the
 * named paths are literal, the discard check proves a file that changed since
 * it was shown is refused, and two stages at once prove the second waits
 * instead of failing on git's index lock.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discardFileInTarget, snapshotFileInTarget, stageFilesInTarget, stagingArgs } from '../../src/main/git-actions/stage-files';
import type { ResolvedGitTarget } from '../../src/main/git-actions/action-target';

let root: string;

function git(...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}
const write = (name: string, text: string): void => {
  fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  fs.writeFileSync(path.join(root, name), text);
};
const staged = (): string[] => git('diff', '--cached', '--name-only').split('\n').filter(Boolean).sort();

function target(): ResolvedGitTarget {
  return { target: { kind: 'terminal', slot: 'slot-1' }, projectId: 'project-1', projectPath: root, directory: root, task: null, baseBranch: 'main', sessionId: null };
}

function initRepo(withCommit: boolean): void {
  git('init', '-q', '-b', 'main');
  git('config', 'user.name', 'Dev');
  git('config', 'user.email', 'dev@example.com');
  git('config', 'core.autocrlf', 'false');
  git('config', 'commit.gpgsign', 'false');
  if (!withCommit) return;
  write('base.txt', 'base\n');
  write('app/[id]/page.tsx', 'page\n');
  write('app/i/page.tsx', 'other\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'base');
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'kng-stage-files-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('stagingArgs', () => {
  it('reads named paths literally and keeps the root magic for all', () => {
    expect(stagingArgs({ paths: ['a.ts'], staged: true }, true)).toEqual(['--literal-pathspecs', 'add', '-A', '--', 'a.ts']);
    expect(stagingArgs({ paths: 'all', staged: true }, true)).toEqual(['add', '-A', '--', ':/']);
    expect(stagingArgs({ paths: 'all', staged: false }, true)).toEqual(['restore', '--staged', '--', ':/']);
    expect(stagingArgs({ paths: ['a.ts'], staged: false }, false)).toEqual(['--literal-pathspecs', 'rm', '-r', '-f', '--cached', '-q', '--ignore-unmatch', '--', 'a.ts']);
  });

  it('refuses a path outside the checkout', () => {
    expect(() => stagingArgs({ paths: ['../escape.ts'], staged: true }, true)).toThrow('outside this checkout');
    expect(() => stagingArgs({ paths: ['/etc/passwd'], staged: true }, true)).toThrow('outside this checkout');
    expect(() => stagingArgs({ paths: [], staged: true }, true)).toThrow('No file was named');
  });
});

describe('stage and unstage', () => {
  it('stages the bracketed route file and not the one its brackets would match as a glob', async () => {
    initRepo(true);
    write('app/[id]/page.tsx', 'page edited\n');
    write('app/i/page.tsx', 'other edited\n');
    await stageFilesInTarget(target(), { paths: ['app/[id]/page.tsx'], staged: true });
    expect(staged()).toEqual(['app/[id]/page.tsx']);
    await stageFilesInTarget(target(), { paths: ['app/[id]/page.tsx'], staged: false });
    expect(staged()).toEqual([]);
  });

  it('stages and unstages everything, untracked files included', async () => {
    initRepo(true);
    write('base.txt', 'edited\n');
    write('new.txt', 'new\n');
    await stageFilesInTarget(target(), { paths: 'all', staged: true });
    expect(staged()).toEqual(['base.txt', 'new.txt']);
    await stageFilesInTarget(target(), { paths: 'all', staged: false });
    expect(staged()).toEqual([]);
  });

  it('unstages before the first commit, where there is no HEAD', async () => {
    initRepo(false);
    write('first.txt', 'first\n');
    await stageFilesInTarget(target(), { paths: ['first.txt'], staged: true });
    expect(staged()).toEqual(['first.txt']);
    await stageFilesInTarget(target(), { paths: ['first.txt'], staged: false });
    expect(staged()).toEqual([]);
    expect(fs.existsSync(path.join(root, 'first.txt'))).toBe(true);
  });

  it('runs two stages at once one after the other, so neither meets the index lock', async () => {
    initRepo(true);
    write('base.txt', 'edited\n');
    write('new.txt', 'new\n');
    await Promise.all([
      stageFilesInTarget(target(), { paths: ['base.txt'], staged: true }),
      stageFilesInTarget(target(), { paths: ['new.txt'], staged: true }),
    ]);
    expect(staged()).toEqual(['base.txt', 'new.txt']);
  });
});

describe('discard', () => {
  it('puts a tracked file back to its staged version', async () => {
    initRepo(true);
    write('base.txt', 'staged\n');
    git('add', 'base.txt');
    write('base.txt', 'staged then edited\n');
    const snapshot = await snapshotFileInTarget(target(), 'base.txt');
    await discardFileInTarget(target(), { path: 'base.txt', expectedObjectId: snapshot.objectId });
    expect(fs.readFileSync(path.join(root, 'base.txt'), 'utf8')).toBe('staged\n');
  });

  it('deletes an untracked file and nothing beside it', async () => {
    initRepo(true);
    write('scratch/a.txt', 'a\n');
    write('scratch/b.txt', 'b\n');
    const snapshot = await snapshotFileInTarget(target(), 'scratch/a.txt');
    await discardFileInTarget(target(), { path: 'scratch/a.txt', expectedObjectId: snapshot.objectId });
    expect(fs.existsSync(path.join(root, 'scratch/a.txt'))).toBe(false);
    expect(fs.existsSync(path.join(root, 'scratch/b.txt'))).toBe(true);
  });

  it('refuses a file that changed since it was shown, and leaves it alone', async () => {
    initRepo(true);
    write('base.txt', 'what the user saw\n');
    const snapshot = await snapshotFileInTarget(target(), 'base.txt');
    write('base.txt', 'what the agent wrote next\n');
    await expect(discardFileInTarget(target(), { path: 'base.txt', expectedObjectId: snapshot.objectId }))
      .rejects.toThrow('base.txt changed since it was shown');
    expect(fs.readFileSync(path.join(root, 'base.txt'), 'utf8')).toBe('what the agent wrote next\n');
  });

  it('snapshots a missing file as no object', async () => {
    initRepo(true);
    fs.rmSync(path.join(root, 'base.txt'));
    expect((await snapshotFileInTarget(target(), 'base.txt')).objectId).toBeNull();
  });
});
