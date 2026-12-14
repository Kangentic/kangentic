/**
 * countLocalOnlyCommits against real git: a squash-merged branch on a task with
 * no linked PR. The squash leaves the branch's commits on no remote, and its
 * patch-id matches none of them, so before the content check the Done move
 * warned that every one would be lost (Code Review #1058). The mocked tier
 * (`local-only-commits.test.ts`) owns the ladder and failure cases. This file
 * proves what only real git can: which squash shapes `merge-tree` clears and
 * which it keeps.
 */
import { describe, it, expect, vi, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// No linked PR in any case here, and no `gh` may run.
const mockResolvePRByNumber = vi.fn();
vi.mock('../../src/main/pr/pr-registry', () => ({
  resolvePRByNumber: (...args: unknown[]) => mockResolvePRByNumber(...args),
}));

import { countLocalOnlyCommits } from '../../src/main/git/local-only-commits';

vi.setConfig({ testTimeout: 60_000 });

let workspace: string;
let scenarioCount = 0;

function run(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, windowsHide: true }).toString().trim();
}

function configure(directory: string): void {
  run(directory, ['config', 'user.email', 'dev@example.com']);
  run(directory, ['config', 'user.name', 'Dev']);
  run(directory, ['config', 'commit.gpgsign', 'false']);
  run(directory, ['config', 'core.autocrlf', 'false']);
}

function commitFile(directory: string, fileName: string, content: string, message: string): void {
  fs.writeFileSync(path.join(directory, fileName), content);
  run(directory, ['add', '-A']);
  run(directory, ['commit', '-q', '-m', message]);
}

/**
 * A clone of a bare origin whose `feature` branch (two commits) was
 * squash-merged into origin/main, checked out on `feature`. Each scenario seeds
 * its own text, so two clones built in the same second never share a commit
 * pair in branchAddsNothing's answer cache.
 */
function squashMergedClone(): { clone: string; label: string } {
  scenarioCount += 1;
  const label = `scenario-${scenarioCount}`;
  const origin = path.join(workspace, `${label}-origin.git`);
  const clone = path.join(workspace, `${label}-clone`);
  run(workspace, ['init', '-q', '--bare', '-b', 'main', origin]);
  run(workspace, ['clone', '-q', origin, clone]);
  configure(clone);
  // The clone of an empty origin is unborn on the machine's default branch name.
  run(clone, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
  commitFile(clone, 'notes.txt', `${label}\nline one\nline two\nline three\n`, 'initial');
  run(clone, ['push', '-q', 'origin', 'main']);

  run(clone, ['checkout', '-q', '-b', 'feature']);
  commitFile(clone, 'notes.txt', `${label}\nline one changed\nline two\nline three\n`, 'feature: first');
  commitFile(clone, 'notes.txt', `${label}\nline one changed\nline two\nline three changed\n`, 'feature: second');

  run(clone, ['checkout', '-q', 'main']);
  run(clone, ['merge', '-q', '--squash', 'feature']);
  run(clone, ['commit', '-q', '-m', 'feature (squashed)']);
  run(clone, ['push', '-q', 'origin', 'main']);
  run(clone, ['checkout', '-q', 'feature']);
  return { clone, label };
}

/** Commit on main, push it, and return to `feature`. */
function advanceMain(clone: string, fileName: string, content: string): void {
  run(clone, ['checkout', '-q', 'main']);
  commitFile(clone, fileName, content, `main: ${fileName}`);
  run(clone, ['push', '-q', 'origin', 'main']);
  run(clone, ['checkout', '-q', 'feature']);
}

describe('countLocalOnlyCommits with real git (squash merge, no linked PR)', () => {
  beforeAll(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-local-only-'));
  });

  afterAll(() => {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('reads a squash-merged branch as losing nothing', async () => {
    const { clone } = squashMergedClone();
    expect(await countLocalOnlyCommits(clone)).toBe(0);
    expect(mockResolvePRByNumber).not.toHaveBeenCalled();
  });

  it('still reads it as losing nothing after main gains an unrelated commit', async () => {
    const { clone, label } = squashMergedClone();
    advanceMain(clone, 'other.txt', `${label} unrelated\n`);
    expect(await countLocalOnlyCommits(clone)).toBe(0);
  });

  it('counts every commit git cherry left when the branch has a commit the squash lacks', async () => {
    const { clone, label } = squashMergedClone();
    commitFile(clone, 'extra.txt', `${label} after the squash\n`, 'feature: after the squash');
    // The check is all or nothing, so the two squashed commits count with the new one.
    expect(await countLocalOnlyCommits(clone)).toBe(3);
  });

  it('keeps the warning when main later rewrote the lines the branch changed', async () => {
    const { clone, label } = squashMergedClone();
    advanceMain(clone, 'notes.txt', `${label}\nline one rewritten\nline two\nline three rewritten\n`);
    expect(await countLocalOnlyCommits(clone)).toBe(2);
  });
});

describe('countLocalOnlyCommits with real git (a branch that is not checked out)', () => {
  const feature = { name: 'feature', baseBranch: 'main' };

  beforeAll(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-local-only-branch-'));
  });

  afterAll(() => {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  it('counts the named branch, not the checkout, and reads a squash merge as losing nothing', async () => {
    const { clone, label } = squashMergedClone();
    run(clone, ['checkout', '-q', 'main']);
    expect(await countLocalOnlyCommits(clone, undefined, feature)).toBe(0);

    run(clone, ['checkout', '-q', 'feature']);
    commitFile(clone, 'extra.txt', `${label} after the squash\n`, 'feature: after the squash');
    run(clone, ['checkout', '-q', 'main']);
    expect(await countLocalOnlyCommits(clone)).toBe(0);
    expect(await countLocalOnlyCommits(clone, undefined, feature)).toBe(3);

    run(clone, ['push', '-q', 'origin', 'feature']);
    expect(await countLocalOnlyCommits(clone, undefined, feature)).toBe(0);
  });

  it('reads the branch over a tag of the same name', async () => {
    const { clone, label } = squashMergedClone();
    commitFile(clone, 'extra.txt', `${label} after the squash\n`, 'feature: after the squash');
    run(clone, ['checkout', '-q', 'main']);
    run(clone, ['tag', 'feature']);
    expect(await countLocalOnlyCommits(clone, undefined, feature)).toBe(3);
  });

  it('counts a named branch that is its own base, which has no origin ref to compare with', async () => {
    const { clone } = squashMergedClone();
    // The remote is configured, but nothing on it holds main's two commits.
    run(clone, ['update-ref', '-d', 'refs/remotes/origin/main']);
    // The checkout is on feature, so main is named and not checked out.
    expect(await countLocalOnlyCommits(clone, undefined, { name: 'main', baseBranch: 'main' })).toBe(2);
  });
});

describe('countLocalOnlyCommits with real git (a fork pull request head)', () => {
  beforeAll(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-local-only-fork-'));
  });

  afterAll(() => {
    fs.rmSync(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  });

  /**
   * A `feature` branch of two commits that origin never saw, pushed by URL to a
   * fork's `contrib`, as a fork pull request's work is. No remote-tracking ref
   * moves, so only the PR's head says the work is safe.
   */
  function forkPushedClone(): { clone: string; head: string } {
    scenarioCount += 1;
    const label = `fork-${scenarioCount}`;
    const origin = path.join(workspace, `${label}-origin.git`);
    const fork = path.join(workspace, `${label}-fork.git`);
    const clone = path.join(workspace, `${label}-clone`);
    run(workspace, ['init', '-q', '--bare', '-b', 'main', origin]);
    run(workspace, ['init', '-q', '--bare', '-b', 'main', fork]);
    run(workspace, ['clone', '-q', origin, clone]);
    configure(clone);
    run(clone, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    commitFile(clone, 'notes.txt', `${label}\n`, 'initial');
    run(clone, ['push', '-q', 'origin', 'main']);
    run(clone, ['checkout', '-q', '-b', 'feature']);
    commitFile(clone, 'first.txt', `${label} first\n`, 'feature: first');
    commitFile(clone, 'second.txt', `${label} second\n`, 'feature: second');
    run(clone, ['push', '-q', fork, 'HEAD:refs/heads/contrib']);
    return { clone, head: run(clone, ['rev-parse', 'HEAD']) };
  }

  it('reads the work up to the pull request head as losing nothing', async () => {
    const { clone, head } = forkPushedClone();
    expect(await countLocalOnlyCommits(clone)).toBe(2);
    expect(await countLocalOnlyCommits(clone, { prHeadShas: [head] })).toBe(0);
    // A host's short sha names the same commit.
    expect(await countLocalOnlyCommits(clone, { prHeadShas: [head.slice(0, 12)] })).toBe(0);
  });

  it('still counts a commit made on top of the head', async () => {
    const { clone, head } = forkPushedClone();
    commitFile(clone, 'third.txt', 'third\n', 'feature: third');
    expect(await countLocalOnlyCommits(clone, { prHeadShas: [head] })).toBe(1);
  });

  it('ignores a head the checkout does not have, and a value that is not a sha', async () => {
    const { clone } = forkPushedClone();
    expect(await countLocalOnlyCommits(clone, { prHeadShas: ['f'.repeat(40), '--all'] })).toBe(2);
  });
});