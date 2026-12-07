import { describe, it, expect, vi, beforeEach } from 'vitest';
import { pullRequestBelongsToRepo } from '../../src/main/pr/pr-registry';
import { linkPromotedPullRequest, promotedPullRequestFields } from '../../src/main/pr/promoted-pull-request';
import type { TaskRepository } from '../../src/main/db/repositories/task-repository';
import type { Task } from '../../src/shared/types';

/**
 * A backlog item imported from a pull request becomes its task's linked PR, but
 * only when that PR lives in the project's own repository. The linker resolves
 * a stored PR number against the project's remote, so a link to another
 * repository's PR #5 would turn into the project's PR #5: the wrong PR, on the
 * card, for good.
 */

const remotes = vi.hoisted(() => ({ urls: null as readonly string[] | null }));
vi.mock('../../src/main/git/git-remotes', () => ({
  readRemoteUrls: async (repoCwd: string) => (repoCwd ? remotes.urls : null),
  invalidateRemoteUrlsCache: () => {},
}));

beforeEach(() => {
  remotes.urls = null;
});

describe('promotedPullRequestFields', () => {
  it.each([
    ['a GitHub issue', 'https://github.com/owner/repo/issues/12'],
    ['an Azure DevOps work item', 'https://dev.azure.com/org/project/_workitems/edit/7'],
    ['a Jira issue', 'https://example.atlassian.net/browse/KAN-4'],
    ['a GitLab issue', 'https://gitlab.com/group/project/-/issues/3'],
    ['a Bitbucket new pull request page', 'https://bitbucket.org/workspace/repo/pull-requests/new?source=feature'],
    ['no link', null],
  ])('is null for %s', (_name, link) => {
    expect(promotedPullRequestFields(link)).toBeNull();
  });

  it.each([
    ['a Bitbucket Cloud pull request', 'https://bitbucket.org/workspace/repo/pull-requests/42', 42],
    ['a GitLab merge request', 'https://gitlab.com/group/project/-/merge_requests/9', 9],
    ['a GitHub pull request', 'https://github.com/owner/repo/pull/17', 17],
    ['a Bitbucket Data Center pull request', 'https://bitbucket.example.com:7990/bitbucket/projects/PROJ/repos/repo/pull-requests/42', 42],
    ['a Bitbucket Data Center personal pull request', 'https://bitbucket.example.com/users/dev/repos/notes/pull-requests/3', 3],
  ])('carries the URL and number of %s', (_name, link, number) => {
    expect(promotedPullRequestFields(link)).toEqual({ pr_url: link, pr_number: number });
  });
});

describe('pullRequestBelongsToRepo', () => {
  it.each([
    ['GitHub', 'git@github.com:owner/repo.git', 'https://github.com/owner/repo/pull/17'],
    ['GitLab', 'https://gitlab.com/group/project.git', 'https://gitlab.com/group/project/-/merge_requests/9'],
    ['Bitbucket Cloud', 'git@bitbucket.org:workspace/repo.git', 'https://bitbucket.org/workspace/repo/pull-requests/42'],
    ['Azure DevOps', 'https://dev.azure.com/my-org/My%20Project/_git/my-repo', 'https://dev.azure.com/my-org/My%20Project/_git/my-repo/pullrequest/5'],
    // Data Center's web address is not its clone address: /scm/ becomes /projects/ or /users/.
    [
      'Bitbucket Data Center',
      'https://bitbucket.example.com:7990/bitbucket/scm/proj/repo.git',
      'https://bitbucket.example.com:7990/bitbucket/projects/PROJ/repos/repo/pull-requests/42',
    ],
    [
      'Bitbucket Data Center personal',
      'https://bitbucket.example.com/scm/~dev/notes.git',
      'https://bitbucket.example.com/users/dev/repos/notes/pull-requests/3',
    ],
  ])('accepts a %s pull request of the project repository', async (_name, remote, prUrl) => {
    remotes.urls = [remote];
    await expect(pullRequestBelongsToRepo('/mock/repo', prUrl)).resolves.toBe(true);
  });

  it('accepts a link that differs only in case and www', async () => {
    remotes.urls = ['https://github.com/Owner/Repo.git'];
    await expect(pullRequestBelongsToRepo('/mock/repo', 'https://www.github.com/owner/repo/pull/3')).resolves.toBe(true);
  });

  it.each([
    ['another repository on the same host', 'https://bitbucket.org/workspace/other/pull-requests/42'],
    ['a repository whose name starts with this one', 'https://bitbucket.org/workspace/repo-web/pull-requests/42'],
    ['another host', 'https://github.com/workspace/repo/pull/42'],
  ])('refuses a pull request in %s', async (_name, prUrl) => {
    remotes.urls = ['git@bitbucket.org:workspace/repo.git'];
    await expect(pullRequestBelongsToRepo('/mock/repo', prUrl)).resolves.toBe(false);
  });

  it('refuses a pull request in another project on the same Data Center server', async () => {
    remotes.urls = ['https://bitbucket.example.com/scm/proj/repo.git'];
    await expect(
      pullRequestBelongsToRepo('/mock/repo', 'https://bitbucket.example.com/projects/OTHER/repos/repo/pull-requests/42'),
    ).resolves.toBe(false);
  });

  it('refuses when the remotes cannot be read or no connector owns them', async () => {
    remotes.urls = null;
    await expect(pullRequestBelongsToRepo('/mock/repo', 'https://github.com/owner/repo/pull/1')).resolves.toBe(false);
    remotes.urls = ['https://codeberg.org/owner/repo.git'];
    await expect(pullRequestBelongsToRepo('/mock/repo', 'https://github.com/owner/repo/pull/1')).resolves.toBe(false);
  });
});

describe('linkPromotedPullRequest', () => {
  function fakeTasks(initial: Partial<Task>): { repository: TaskRepository; row: () => Partial<Task> } {
    let row: Partial<Task> = { id: 'task-1', pr_url: null, pr_number: null, ...initial };
    const repository = {
      getById: (id: string) => (id === row.id ? row : undefined),
      update: (input: Partial<Task> & { id: string }) => {
        row = { ...row, ...input };
        return row;
      },
    } as unknown as TaskRepository;
    return { repository, row: () => row };
  }

  it('links a pull request of the project repository', async () => {
    remotes.urls = ['git@bitbucket.org:workspace/repo.git'];
    const tasks = fakeTasks({});
    const linked = await linkPromotedPullRequest(tasks.repository, 'task-1', 'https://bitbucket.org/workspace/repo/pull-requests/42', '/mock/repo');
    expect(linked).not.toBeNull();
    expect(tasks.row()).toMatchObject({ pr_url: 'https://bitbucket.org/workspace/repo/pull-requests/42', pr_number: 42 });
  });

  it('links a Data Center pull request on a server with a port and a context path', async () => {
    remotes.urls = ['https://bitbucket.example.com:7990/bitbucket/scm/proj/repo.git'];
    const prUrl = 'https://bitbucket.example.com:7990/bitbucket/projects/PROJ/repos/repo/pull-requests/42';
    const tasks = fakeTasks({});
    await linkPromotedPullRequest(tasks.repository, 'task-1', prUrl, '/mock/repo');
    expect(tasks.row()).toMatchObject({ pr_url: prUrl, pr_number: 42 });
  });

  it('leaves a pull request of another repository unlinked', async () => {
    remotes.urls = ['git@bitbucket.org:workspace/repo.git'];
    const tasks = fakeTasks({});
    const linked = await linkPromotedPullRequest(tasks.repository, 'task-1', 'https://bitbucket.org/workspace/other/pull-requests/42', '/mock/repo');
    expect(linked).toBeNull();
    expect(tasks.row()).toMatchObject({ pr_url: null, pr_number: null });
  });

  it('never writes over a link the task gained meanwhile', async () => {
    remotes.urls = ['git@bitbucket.org:workspace/repo.git'];
    const tasks = fakeTasks({ pr_url: 'https://bitbucket.org/workspace/repo/pull-requests/7', pr_number: 7 });
    const linked = await linkPromotedPullRequest(tasks.repository, 'task-1', 'https://bitbucket.org/workspace/repo/pull-requests/42', '/mock/repo');
    expect(linked).toBeNull();
    expect(tasks.row()).toMatchObject({ pr_number: 7 });
  });
});
