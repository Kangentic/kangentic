/**
 * The guards and failure routing of a push to, and a pull from, a pull request's
 * head (src/main/git-actions/commit-and-push.ts), with git itself stood in for:
 * what is asserted is which commands are built, which are never run, and who a
 * failure is for. The real-git round trips are in git-actions.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CapturedGitRun } from '../../src/main/git-actions/run-git-captured';

const runner = vi.hoisted(() => ({ run: vi.fn() }));
vi.mock('../../src/main/git-actions/run-git-captured', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git-actions/run-git-captured')>()),
  runGitCaptured: runner.run,
}));

import { pullPullRequestHead, pushCommits } from '../../src/main/git-actions/commit-and-push';
import type { GitWorkDetail } from '../../src/main/git/work-state';

const FULL_SHA = 'a'.repeat(40);
const ok: CapturedGitRun = { exitCode: 0, stdout: '', stderr: '', unfinished: null };
const failed = (stderr: string, stdout = ''): CapturedGitRun => ({ exitCode: 1, stdout, stderr, unfinished: null });

function workWith(change: Partial<GitWorkDetail>): GitWorkDetail {
  return {
    branch: 'task-branch', pushRemote: 'origin', pushUrl: null, pushTarget: 'topic', pullRequestHeadSha: FULL_SHA, ...change,
  } as unknown as GitWorkDetail;
}

beforeEach(() => {
  runner.run.mockReset();
  runner.run.mockResolvedValue(ok);
});

describe('pushCommits guards', () => {
  it('says the pull request names no branch when a fork URL has no branch', async () => {
    expect(await pushCommits('dir', workWith({ pushUrl: 'https://example.com/fork.git', pushTarget: null, pushRemote: null }))).toEqual({
      for: 'user', step: 'push', message: 'The pull request names no branch to push to',
    });
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('says there is no remote when there is neither a fork URL nor a remote', async () => {
    expect(await pushCommits('dir', workWith({ pushRemote: null }))).toEqual({
      for: 'user', step: 'push', message: 'This repository has no remote',
    });
    expect(runner.run).not.toHaveBeenCalled();
  });

  it.each([
    ['an option-shaped branch', 'origin', '--upload-pack=x', 'Git cannot push to origin/--upload-pack=x'],
    ['a branch with a colon', 'origin', 'a:b', 'Git cannot push to origin/a:b'],
    ['a branch with a space', 'origin', 'a b', 'Git cannot push to origin/a b'],
    ['a branch with ..', 'origin', 'a..b', 'Git cannot push to origin/a..b'],
  ])('refuses %s without running git', async (_name, remote, branch, message) => {
    expect(await pushCommits('dir', workWith({ pushRemote: remote, pushTarget: branch }))).toEqual({ for: 'user', step: 'push', message });
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('refuses an option-shaped fork URL, naming its owner and repository', async () => {
    const outcome = await pushCommits('dir', workWith({ pushUrl: '-oProxyCommand=x', pushRepository: 'contributor/repo', pushRemote: null }));
    expect(outcome).toEqual({ for: 'user', step: 'push', message: 'Git cannot push to contributor/repo/topic' });
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('pushes HEAD to the named branch, with -u only on a first publish', async () => {
    expect(await pushCommits('dir', workWith({}))).toBeNull();
    expect(runner.run).toHaveBeenLastCalledWith('dir', ['push', 'origin', 'HEAD:refs/heads/topic']);
    await pushCommits('dir', workWith({ pushTarget: null }));
    expect(runner.run).toHaveBeenLastCalledWith('dir', ['push', '-u', 'origin', 'HEAD:refs/heads/task-branch']);
  });
});

describe('pullPullRequestHead', () => {
  it('fetches the branch from the fork URL, else the remote, then fast-forwards to the named sha', async () => {
    const beforeMerge = vi.fn();
    expect(await pullPullRequestHead('dir', workWith({ pushUrl: 'https://example.com/fork.git', pushRemote: null }), beforeMerge)).toBeNull();
    expect(runner.run.mock.calls.map((call) => call[1])).toEqual([
      ['fetch', '--no-tags', 'https://example.com/fork.git', 'refs/heads/topic'],
      ['merge', '--ff-only', FULL_SHA],
    ]);
    runner.run.mockClear();
    await pullPullRequestHead('dir', workWith({}));
    expect(runner.run.mock.calls[0][1]).toEqual(['fetch', '--no-tags', 'origin', 'refs/heads/topic']);
  });

  it.each([
    ['an option-shaped source', { pushRemote: '-x' }],
    ['an unsafe branch', { pushTarget: 'a:b' }],
    ['a head that is not a sha', { pullRequestHeadSha: 'not-a-sha' }],
    ['a head that is an option', { pullRequestHeadSha: '--upload-pack=x' }],
  ])('refuses %s without running git', async (_name, change) => {
    expect(await pullPullRequestHead('dir', workWith(change))).toEqual({
      for: 'user', step: 'pull', message: 'The pull request names a branch git cannot pull from',
    });
    expect(runner.run).not.toHaveBeenCalled();
  });

  it.each([
    ['no source', { pushRemote: null }],
    ['no branch', { pushTarget: null }],
    ['no head sha', { pullRequestHeadSha: null }],
  ])('says the pull request names nothing to pull from with %s', async (_name, change) => {
    expect(await pullPullRequestHead('dir', workWith(change))).toEqual({
      for: 'user', step: 'pull', message: 'The pull request names no branch to pull from',
    });
    expect(runner.run).not.toHaveBeenCalled();
  });

  it('shows the user a fetch that never finished, and neither checks occupancy nor merges', async () => {
    runner.run.mockResolvedValueOnce({ exitCode: null, stdout: '', stderr: '', unfinished: 'timeout' });
    const beforeMerge = vi.fn();
    expect(await pullPullRequestHead('dir', workWith({}), beforeMerge)).toEqual({ for: 'user', step: 'pull', message: 'Git did not finish' });
    expect(beforeMerge).not.toHaveBeenCalled();
    expect(runner.run).toHaveBeenCalledTimes(1);
  });

  it('shows the user a failed fetch even when git\'s words would send it to the agent', async () => {
    runner.run.mockResolvedValueOnce(failed('fatal: something odd happened'));
    expect(await pullPullRequestHead('dir', workWith({}))).toEqual({ for: 'user', step: 'pull', message: 'something odd happened' });
    expect(runner.run).toHaveBeenCalledTimes(1);
  });

  it('runs beforeMerge between the fetch and the merge, and a throw from it stops the merge', async () => {
    const order: string[] = [];
    runner.run.mockImplementation(async (_directory: string, args: readonly string[]) => {
      order.push(args[0]);
      return ok;
    });
    await pullPullRequestHead('dir', workWith({}), () => { order.push('beforeMerge'); });
    expect(order).toEqual(['fetch', 'beforeMerge', 'merge']);

    order.length = 0;
    await expect(pullPullRequestHead('dir', workWith({}), () => { throw new Error('agent started'); })).rejects.toThrow('agent started');
    expect(order).toEqual(['fetch']);
  });

  it('hands a merge git refused to the agent, and shows the user one that never ran', async () => {
    runner.run.mockResolvedValueOnce(ok).mockResolvedValueOnce(failed('fatal: Not possible to fast-forward, aborting.'));
    expect(await pullPullRequestHead('dir', workWith({}))).toEqual({
      for: 'agent', step: 'pull', output: 'fatal: Not possible to fast-forward, aborting.',
    });
    runner.run.mockResolvedValueOnce(ok).mockResolvedValueOnce({ exitCode: null, stdout: '', stderr: '', unfinished: 'timeout' });
    expect(await pullPullRequestHead('dir', workWith({}))).toEqual({ for: 'user', step: 'pull', message: 'Git did not finish' });
  });
});
