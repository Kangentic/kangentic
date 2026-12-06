import { describe, it, expect } from 'vitest';
import { buildGitHubCommitWebUrl, firstGitHubRemote, githubRepositorySpec, parseGitHubPullRequestUrl, parseGitHubRemote } from '../../src/main/pr/adapters/github/github-remote';
import { buildAzureCommitWebUrl, parseAzurePullRequestUrl, parseAzureRemote } from '../../src/main/pr/adapters/azure-devops/azure-remote';
import { gitLabRepositoryKey, parseGitLabMergeRequestUrl, parseGitLabRemote } from '../../src/main/pr/adapters/gitlab/gitlab-remote';

const SHA = 'f4657fd6cf9f208ad2fe4e4bc9fae99f0edfca55';

describe('parseGitHubRemote', () => {
  it.each([
    ['https://github.com/owner/repo.git', { host: 'github.com', owner: 'owner', repo: 'repo' }],
    ['https://github.com/owner/repo', { host: 'github.com', owner: 'owner', repo: 'repo' }],
    ['https://github.com/owner/repo/', { host: 'github.com', owner: 'owner', repo: 'repo' }],
    ['https://user:token@github.com/owner/repo.git', { host: 'github.com', owner: 'owner', repo: 'repo' }],
    ['git@github.com:owner/repo.git', { host: 'github.com', owner: 'owner', repo: 'repo' }],
    ['ssh://git@github.com/owner/repo.git', { host: 'github.com', owner: 'owner', repo: 'repo' }],
    ['ssh://git@ssh.github.com:443/owner/repo.git', { host: 'github.com', owner: 'owner', repo: 'repo' }],
    ['https://github.mycorp.com/team/service.git', { host: 'github.mycorp.com', owner: 'team', repo: 'service' }],
    ['git@github.mycorp.com:team/service.git', { host: 'github.mycorp.com', owner: 'team', repo: 'service' }],
    // An https port serves the web pages, so it stays with the host.
    ['https://github.example.com:8443/org/repo.git', { host: 'github.example.com:8443', owner: 'org', repo: 'repo' }],
    ['https://user:token@github.example.com:8443/org/repo.git', { host: 'github.example.com:8443', owner: 'org', repo: 'repo' }],
    // An ssh port is the ssh daemon's, which serves no web pages, so it is dropped.
    ['ssh://git@github.example.com:2222/org/repo.git', { host: 'github.example.com', owner: 'org', repo: 'repo' }],
  ])('parses %s', (url, expected) => {
    expect(parseGitHubRemote(url)).toEqual(expected);
  });

  it.each([
    'https://gitlab.com/group/project.git',
    'git@bitbucket.org:owner/repo.git',
    'https://dev.azure.com/my-org/My%20Project/_git/my-repo',
    'C:\\Users\\dev\\some\\local\\repo',
    '/home/dev/some/local/repo',
    'https://github.com/owner',
    '',
  ])('returns null for %s', (url) => {
    expect(parseGitHubRemote(url)).toBeNull();
  });

  it('firstGitHubRemote skips the remotes that are not GitHub\'s', () => {
    expect(firstGitHubRemote(['https://gitlab.com/group/project.git', 'git@github.com:owner/repo.git'])).toEqual({ host: 'github.com', owner: 'owner', repo: 'repo' });
    expect(firstGitHubRemote([])).toBeNull();
  });

  it('githubRepositorySpec is the [HOST/]OWNER/REPO value gh --repo takes', () => {
    expect(githubRepositorySpec({ host: 'github.com', owner: 'owner', repo: 'repo' }))
      .toBe('github.com/owner/repo');
    expect(githubRepositorySpec({ host: 'github.mycorp.com', owner: 'team', repo: 'service' }))
      .toBe('github.mycorp.com/team/service');
  });
});

describe('commit web URLs', () => {
  it('GitHub', () => {
    expect(buildGitHubCommitWebUrl({ host: 'github.com', owner: 'Kangentic', repo: 'kangentic' }, SHA))
      .toBe(`https://github.com/Kangentic/kangentic/commit/${SHA}`);
  });

  it('GitHub, keeping the port of an https remote so the link reaches the same web server', () => {
    // Built from the parser's output rather than a hand-written remote, so the
    // port reaching the URL is proven end to end, not just interpolated.
    const remote = parseGitHubRemote('https://github.example.com:8443/org/repo.git');
    expect(remote).not.toBeNull();
    expect(buildGitHubCommitWebUrl(remote!, SHA)).toBe(`https://github.example.com:8443/org/repo/commit/${SHA}`);
  });

  it('GitHub, dropping the ssh port from the link, since the web pages are not served there', () => {
    const remote = parseGitHubRemote('ssh://git@github.example.com:2222/org/repo.git');
    expect(remote).not.toBeNull();
    expect(buildGitHubCommitWebUrl(remote!, SHA)).toBe(`https://github.example.com/org/repo/commit/${SHA}`);
  });

  it('Azure DevOps, re-encoding the segments parseAzureRemote decoded', () => {
    const remote = parseAzureRemote('git@ssh.dev.azure.com:v3/my-org/My%20Project/my-repo');
    expect(remote).not.toBeNull();
    expect(buildAzureCommitWebUrl(remote!, SHA)).toBe(`https://dev.azure.com/my-org/My%20Project/_git/my-repo/commit/${SHA}`);
  });
});

// A task's own PR in another repository is read by its URL alone (#1369), so
// each parser must name the repository and number from the forms a host prints.
describe('pull request URLs', () => {
  it('GitHub: the PR page, its tabs and an enterprise host, and nothing else', () => {
    for (const url of [
      'https://github.com/microsoft/winget-pkgs/pull/474339',
      'https://github.com/microsoft/winget-pkgs/pull/474339/files',
      'https://github.com/microsoft/winget-pkgs/pull/474339#issuecomment-1',
    ]) {
      expect(parseGitHubPullRequestUrl(url)).toMatchObject({ number: 474339, remote: { owner: 'microsoft', repo: 'winget-pkgs' } });
    }
    expect(parseGitHubPullRequestUrl('https://github.example.com/org/repo/pull/3')).toMatchObject({ number: 3, remote: { host: 'github.example.com' } });
    expect(parseGitHubPullRequestUrl('https://github.com/acme/web/issues/3')).toBeNull();
    expect(parseGitHubPullRequestUrl('https://github.com/acme/web/pull/abc')).toBeNull();
  });

  it('GitLab: a nested group, the form without the - segment, and a connected self-managed host', () => {
    const none = new Set<string>();
    expect(parseGitLabMergeRequestUrl('https://gitlab.com/group/sub/project/-/merge_requests/3', none))
      .toMatchObject({ iid: 3, remote: { hostName: 'gitlab.com', path: 'group/sub/project' } });
    expect(parseGitLabMergeRequestUrl('https://gitlab.com/group/project/merge_requests/4/diffs', none))
      .toMatchObject({ iid: 4, remote: { path: 'group/project' } });
    expect(parseGitLabMergeRequestUrl('https://code.example.com/team/app/-/merge_requests/5', new Set(['code.example.com'])))
      .toMatchObject({ iid: 5, remote: { hostName: 'code.example.com', path: 'team/app' } });
    expect(parseGitLabMergeRequestUrl('https://code.example.com/team/app/-/merge_requests/5', none)).toBeNull();
    expect(parseGitLabMergeRequestUrl('https://gitlab.com/group/project/-/issues/3', none)).toBeNull();
  });

  // An ssh remote names no path prefix and a merge request URL does. Without the
  // saved site the keys differ, and the project's own merge request would read
  // as foreign, losing its checks and its merged lookup.
  it('GitLab under a path prefix: an ssh remote, an https remote and a merge request URL name one project', () => {
    const hosts = new Set(['code.example.com']);
    const sites = new Set(['https://code.example.com/gitlab']);
    const fromUrl = parseGitLabMergeRequestUrl('https://code.example.com/gitlab/team/app/-/merge_requests/5', hosts);
    const fromSsh = parseGitLabRemote('git@code.example.com:team/app.git', hosts);
    const fromHttps = parseGitLabRemote('https://code.example.com/gitlab/team/app.git', hosts);
    expect(fromUrl && fromSsh && fromHttps).toBeTruthy();
    const key = gitLabRepositoryKey(fromUrl!.remote, sites);
    expect(key).toBe('code.example.com/team/app');
    expect(gitLabRepositoryKey(fromSsh!, sites)).toBe(key);
    expect(gitLabRepositoryKey(fromHttps!, sites)).toBe(key);
    // A project at the bare origin of the same host keeps its own path.
    expect(gitLabRepositoryKey(parseGitLabRemote('https://code.example.com/team/app.git', hosts)!, sites)).toBe('code.example.com/team/app');
  });

  it('Azure DevOps: dev.azure.com and the older visualstudio.com host', () => {
    expect(parseAzurePullRequestUrl('https://dev.azure.com/contoso/Web%20App/_git/web/pullrequest/5'))
      .toMatchObject({ id: 5, remote: { org: 'contoso', project: 'Web App', repo: 'web' } });
    expect(parseAzurePullRequestUrl('https://contoso.visualstudio.com/Web/_git/web/pullrequest/6'))
      .toMatchObject({ id: 6, remote: { org: 'contoso', repo: 'web' } });
    expect(parseAzurePullRequestUrl('https://dev.azure.com/contoso/Web/_workitems/edit/5')).toBeNull();
  });
});
