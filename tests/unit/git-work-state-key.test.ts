/**
 * The work-state cache key (src/renderer/hooks/git-work-state-key.ts). A read is cached per key, so
 * an input missing from the key leaves the Changes button showing an answer for a state that has
 * moved: a fork PR's new head would keep its old Push or Pull from pull request step.
 */
import { describe, expect, it } from 'vitest';
import { gitWorkStateFolderOf, gitWorkStateKeyOf } from '../../src/renderer/hooks/git-work-state-key';
import type { GitWorkStateRequest } from '../../src/renderer/hooks/useGitWorkState';

const baseRequest: GitWorkStateRequest = {
  worktreePath: '/mock/project/.kangentic/worktrees/fork-fix',
  projectPath: '/mock/project',
  baseBranch: 'main',
  prHead: {
    sha: 'a'.repeat(40),
    localSha: 'a'.repeat(40),
    branch: 'contributor-branch',
    repository: 'contributor/repo',
    maintainerCanPush: true,
  },
};

describe('gitWorkStateKeyOf', () => {
  it('is stable for the same request', () => {
    expect(gitWorkStateKeyOf({ ...baseRequest })).toBe(gitWorkStateKeyOf(baseRequest));
  });

  it.each([
    ['sha', { sha: 'b'.repeat(40) }],
    ['localSha', { localSha: null }],
    ['branch', { branch: 'other-branch' }],
    ['repository', { repository: 'someone-else/repo' }],
    ['maintainerCanPush', { maintainerCanPush: false }],
  ] as const)('changes when the PR head %s changes', (_field, change) => {
    const moved: GitWorkStateRequest = { ...baseRequest, prHead: { ...baseRequest.prHead!, ...change } };
    expect(gitWorkStateKeyOf(moved)).not.toBe(gitWorkStateKeyOf(baseRequest));
  });

  it('changes when the PR head goes away', () => {
    expect(gitWorkStateKeyOf({ ...baseRequest, prHead: null })).not.toBe(gitWorkStateKeyOf(baseRequest));
  });
});

describe('gitWorkStateFolderOf', () => {
  it('reads the worktree when the task has one, else the project folder', () => {
    expect(gitWorkStateFolderOf(baseRequest)).toBe('/mock/project/.kangentic/worktrees/fork-fix');
    expect(gitWorkStateFolderOf({ ...baseRequest, worktreePath: null })).toBe('/mock/project');
  });
});
