/**
 * Which remotes the GitLab merge request connector owns, and the project it
 * names on each. A wrong owner either sends another host's repository to
 * GitLab or leaves a GitLab repository with no PR linking; a wrong path asks
 * GitLab about another project.
 */
import { describe, expect, it } from 'vitest';
import { buildGitLabCommitWebUrl, firstGitLabRemote, parseGitLabRemote } from '../../src/main/pr/adapters/gitlab/gitlab-remote';

const NONE: ReadonlySet<string> = new Set();

describe('parseGitLabRemote', () => {
  it.each([
    ['https://gitlab.com/group/project.git', { origin: 'https://gitlab.com', hostName: 'gitlab.com', path: 'group/project' }],
    ['https://gitlab.com/group/sub/deeper/project', { origin: 'https://gitlab.com', hostName: 'gitlab.com', path: 'group/sub/deeper/project' }],
    ['https://oauth2:glpat-secret@gitlab.com/group/project.git/', { origin: 'https://gitlab.com', hostName: 'gitlab.com', path: 'group/project' }],
    ['git@gitlab.com:group/sub/project.git', { origin: 'https://gitlab.com', hostName: 'gitlab.com', path: 'group/sub/project' }],
    ['ssh://git@altssh.gitlab.com:443/group/project.git', { origin: 'https://gitlab.com', hostName: 'gitlab.com', path: 'group/project' }],
    // An https remote's port is the web server's; an ssh one's is the daemon's.
    ['https://gitlab.example.com:8443/team/app.git', { origin: 'https://gitlab.example.com:8443', hostName: 'gitlab.example.com', path: 'team/app' }],
    ['ssh://git@gitlab.example.com:2222/team/app.git', { origin: 'https://gitlab.example.com', hostName: 'gitlab.example.com', path: 'team/app' }],
    ['http://gitlab.internal/team/app.git', { origin: 'http://gitlab.internal', hostName: 'gitlab.internal', path: 'team/app' }],
  ])('reads %s', (url, expected) => {
    expect(parseGitLabRemote(url, NONE)).toEqual(expected);
  });

  it.each([
    'https://github.com/owner/repo.git',
    'git@bitbucket.org:owner/repo.git',
    'https://dev.azure.com/org/project/_git/repo',
    'https://gitlab.com/project-only',
    'https://gitlab.com/group/-/project',
    'C:\\Users\\dev\\repo',
    // A drive letter is not an scp host: `C:/repo` has a slash after the colon, and
    // `c:group/project` names a host `c`, which is neither GitLab nor connected.
    'C:/repo',
    'c:group/project',
    '/home/dev/repo',
    '',
  ])('owns nothing at %s', (url) => {
    expect(parseGitLabRemote(url, NONE)).toBeNull();
  });

  // gitlab.com is always served over https, so an http remote for it still gets an https origin.
  it('reads an http remote for gitlab.com as an https origin, and keeps http for a self-managed server', () => {
    expect(parseGitLabRemote('http://gitlab.com/group/project.git', NONE)).toEqual({
      origin: 'https://gitlab.com', hostName: 'gitlab.com', path: 'group/project',
    });
    expect(parseGitLabRemote('http://gitlab.example.com/group/project.git', NONE)?.origin).toBe('http://gitlab.example.com');
  });

  // A self-managed server whose name does not say GitLab is known only once connected.
  it('owns a self-managed server whose name has no "gitlab" only once it is connected', () => {
    expect(parseGitLabRemote('git@code.example.com:team/app.git', NONE)).toBeNull();
    expect(parseGitLabRemote('git@code.example.com:team/app.git', new Set(['code.example.com']))).toEqual({
      origin: 'https://code.example.com', hostName: 'code.example.com', path: 'team/app',
    });
  });
});

describe('firstGitLabRemote', () => {
  it('takes the first remote GitLab owns, in order', () => {
    expect(firstGitLabRemote(['https://github.com/a/b.git', 'git@gitlab.com:c/d.git'], NONE)?.path).toBe('c/d');
    expect(firstGitLabRemote(['https://github.com/a/b.git'], NONE)).toBeNull();
  });
});

describe('buildGitLabCommitWebUrl', () => {
  it('links a commit under the project\'s /-/commit/ route, on the remote\'s own path and port', () => {
    const remote = parseGitLabRemote('https://gitlab.example.com:8443/team/sub/my_app.v2.git', NONE);
    expect(remote && buildGitLabCommitWebUrl(remote, 'abc123')).toBe('https://gitlab.example.com:8443/team/sub/my_app.v2/-/commit/abc123');
  });
});
