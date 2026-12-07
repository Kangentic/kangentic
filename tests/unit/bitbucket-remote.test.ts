/**
 * Bitbucket git-remote parsing, the PR connector's provider gate. A Cloud or Data
 * Center remote it misreads links no pull request (or the wrong repository's),
 * and a remote of another host it claims would put Bitbucket's errors on a GitHub
 * or GitLab task. The web URL and REST route it builds are where every link and
 * request for the repository goes.
 */
import { describe, expect, it } from 'vitest';
import {
  bitbucketRepositoryKey,
  bitbucketRepositoryRoute,
  bitbucketRepositoryWebUrl,
  buildBitbucketCommitWebUrl,
  firstBitbucketRemote,
  parseBitbucketPullRequestUrl,
  parseBitbucketRemote,
} from '../../src/main/pr/adapters/bitbucket/bitbucket-remote';

const NONE = new Map<string, string>();

describe('Bitbucket Cloud remotes', () => {
  it.each([
    'https://bitbucket.org/acme/web.git',
    'https://dev@bitbucket.org/acme/web.git',
    'https://x-token-auth:secret@bitbucket.org/acme/web',
    'git@bitbucket.org:acme/web.git',
    'ssh://git@bitbucket.org/acme/web.git',
    'ssh://git@altssh.bitbucket.org:443/acme/web.git',
    'https://bitbucket.org/acme/web/',
  ])('reads %s as acme/web on bitbucket.org', (remoteUrl) => {
    expect(parseBitbucketRemote(remoteUrl, NONE)).toEqual({
      flavor: 'cloud', hostName: 'bitbucket.org', webBase: 'https://bitbucket.org', owner: 'acme', repo: 'web',
    });
  });

  it('refuses a Cloud path that is not workspace/repo', () => {
    expect(parseBitbucketRemote('https://bitbucket.org/acme.git', NONE)).toBeNull();
    expect(parseBitbucketRemote('https://bitbucket.org/acme/web/extra.git', NONE)).toBeNull();
    expect(parseBitbucketRemote('git@bitbucket.org:../web.git', NONE)).toBeNull();
  });
});

describe('Bitbucket Data Center remotes', () => {
  it('reads an https remote under /scm/, with its port and context path in the web base', () => {
    expect(parseBitbucketRemote('https://bitbucket.example.com:8443/stash/scm/proj/app.git', NONE)).toEqual({
      flavor: 'data-center', hostName: 'bitbucket.example.com', webBase: 'https://bitbucket.example.com:8443/stash', owner: 'PROJ', repo: 'app',
    });
  });

  it('reads an scp-form remote on a Bitbucket server', () => {
    expect(parseBitbucketRemote('git@bitbucket.example.com:PROJ/repo.git', NONE)).toEqual({
      flavor: 'data-center', hostName: 'bitbucket.example.com', webBase: 'https://bitbucket.example.com', owner: 'PROJ', repo: 'repo',
    });
  });

  it('keeps http:// in the web base of an http remote', () => {
    expect(parseBitbucketRemote('http://bitbucket.example.com/scm/proj/repo.git', NONE)?.webBase).toBe('http://bitbucket.example.com');
  });

  it('strips an upper-case .GIT suffix', () => {
    expect(parseBitbucketRemote('https://bitbucket.example.com/scm/proj/repo.GIT', NONE)?.repo).toBe('repo');
    expect(parseBitbucketRemote('https://bitbucket.org/acme/web.GIT', NONE)?.repo).toBe('web');
  });

  it('drops an explicit default port from the web base and keeps any other', () => {
    expect(parseBitbucketRemote('https://bitbucket.example.com:443/scm/proj/repo.git', NONE)?.webBase).toBe('https://bitbucket.example.com');
    expect(parseBitbucketRemote('https://bitbucket.example.com:8443/scm/proj/repo.git', NONE)?.webBase).toBe('https://bitbucket.example.com:8443');
  });

  it('keeps a personal repository\'s ~user key lower case', () => {
    expect(parseBitbucketRemote('https://bitbucket.example.com/scm/~Dev/notes.git', NONE)?.owner).toBe('~dev');
    expect(parseBitbucketRemote('ssh://git@bitbucket.example.com:7999/~dev/notes.git', NONE)?.owner).toBe('~dev');
  });

  it('takes an ssh remote\'s web base from the saved sign-in, since the ssh port says nothing about it', () => {
    const connected = new Map([['code.example.com', 'https://code.example.com/bitbucket']]);
    expect(parseBitbucketRemote('ssh://git@code.example.com:7999/proj/app.git', connected)).toEqual({
      flavor: 'data-center', hostName: 'code.example.com', webBase: 'https://code.example.com/bitbucket', owner: 'PROJ', repo: 'app',
    });
    expect(parseBitbucketRemote('ssh://git@bitbucket.example.com:7999/proj/app.git', NONE)?.webBase).toBe('https://bitbucket.example.com');
  });

  it('claims a server with no "bitbucket" in its name only once it is connected', () => {
    const remoteUrl = 'https://code.example.com/scm/proj/app.git';
    expect(parseBitbucketRemote(remoteUrl, NONE)).toBeNull();
    expect(parseBitbucketRemote(remoteUrl, new Map([['code.example.com', 'https://code.example.com']]))?.flavor).toBe('data-center');
  });

  it('refuses an https remote on a Bitbucket server that is not under /scm/', () => {
    expect(parseBitbucketRemote('https://bitbucket.example.com/proj/app.git', NONE)).toBeNull();
  });
});

describe('other hosts', () => {
  it.each([
    'https://github.com/owner/repo.git',
    'git@gitlab.com:group/project.git',
    'https://dev.azure.com/org/project/_git/repo',
    '',
    'not a url',
  ])('leaves %s alone', (remoteUrl) => {
    expect(parseBitbucketRemote(remoteUrl, NONE)).toBeNull();
  });

  it('takes the first Bitbucket remote among several', () => {
    expect(firstBitbucketRemote(['https://github.com/owner/repo.git', 'git@bitbucket.org:acme/web.git'], NONE)?.owner).toBe('acme');
    expect(firstBitbucketRemote(['https://github.com/owner/repo.git'], NONE)).toBeNull();
  });
});

/**
 * A pull request URL read back into its repository (resolve by URL). The key
 * decides whether a task's PR is the project's own or another repository's, so a
 * URL and a remote of one repository must key alike.
 */
describe('pull request URLs', () => {
  const keyOfUrl = (url: string, connected = NONE) => {
    const parsed = parseBitbucketPullRequestUrl(url, connected);
    return parsed ? bitbucketRepositoryKey(parsed.remote) : null;
  };
  const keyOfRemote = (remoteUrl: string) => bitbucketRepositoryKey(parseBitbucketRemote(remoteUrl, NONE)!);

  it.each([
    'https://bitbucket.org/Acme/Web/pull-requests/7',
    'https://www.bitbucket.org/acme/web/pull-requests/7/diff?w=1#comment-2',
  ])('reads %s as pull request 7 of Cloud\'s acme/web', (url) => {
    expect(parseBitbucketPullRequestUrl(url, NONE)).toEqual({
      remote: { flavor: 'cloud', hostName: 'bitbucket.org', webBase: 'https://bitbucket.org', owner: 'acme', repo: 'web' },
      number: 7,
    });
  });

  it('keeps a Data Center port and context path in the web base, and out of the key', () => {
    const url = 'https://bitbucket.example.com:8443/stash/projects/PROJ/repos/app/pull-requests/12/overview';
    expect(parseBitbucketPullRequestUrl(url, NONE)).toEqual({
      remote: { flavor: 'data-center', hostName: 'bitbucket.example.com', webBase: 'https://bitbucket.example.com:8443/stash', owner: 'PROJ', repo: 'app' },
      number: 12,
    });
    expect(keyOfUrl(url)).toBe(keyOfRemote('ssh://git@bitbucket.example.com:7999/proj/app.git'));
    expect(keyOfUrl(url)).toBe(keyOfRemote('https://bitbucket.example.com:8443/stash/scm/proj/app.git'));
  });

  it('reads a personal repository under /users as its ~slug project', () => {
    expect(keyOfUrl('https://bitbucket.example.com/users/Dev/repos/notes/pull-requests/1'))
      .toBe(keyOfRemote('https://bitbucket.example.com/scm/~dev/notes.git'));
  });

  it('claims a server with no "bitbucket" in its name only once it is connected', () => {
    const url = 'https://code.example.com/projects/PROJ/repos/app/pull-requests/3';
    expect(keyOfUrl(url)).toBeNull();
    expect(keyOfUrl(url, new Map([['code.example.com', 'https://code.example.com']]))).toBe('code.example.com/proj/app');
  });

  it.each([
    'https://bitbucket.org/acme/web/pull-requests/new?source=feature',
    'https://bitbucket.org/acme/web/pull-requests/',
    'https://bitbucket.org/acme/web/extra/pull-requests/1',
    'https://bitbucket.example.com/acme/web/pull-requests/1',
    'https://github.com/projects/PROJ/repos/app/pull-requests/1',
    'https://github.com/acme/web/pull/1',
  ])('leaves %s alone', (url) => {
    expect(parseBitbucketPullRequestUrl(url, NONE)).toBeNull();
  });
});

describe('where a repository lives', () => {
  it('builds Cloud\'s web, commit and REST addresses', () => {
    const remote = parseBitbucketRemote('git@bitbucket.org:acme/web.git', NONE)!;
    expect(bitbucketRepositoryWebUrl(remote)).toBe('https://bitbucket.org/acme/web');
    expect(buildBitbucketCommitWebUrl(remote, 'abc123')).toBe('https://bitbucket.org/acme/web/commits/abc123');
    expect(bitbucketRepositoryRoute(remote)).toBe('/repositories/acme/web');
  });

  it('files a Data Center project repository under /projects and a personal one under /users', () => {
    const project = parseBitbucketRemote('https://bitbucket.example.com/stash/scm/proj/app.git', NONE)!;
    expect(bitbucketRepositoryWebUrl(project)).toBe('https://bitbucket.example.com/stash/projects/PROJ/repos/app');
    expect(bitbucketRepositoryRoute(project)).toBe('/projects/PROJ/repos/app');

    const personal = parseBitbucketRemote('https://bitbucket.example.com/scm/~dev/notes.git', NONE)!;
    expect(bitbucketRepositoryWebUrl(personal)).toBe('https://bitbucket.example.com/users/dev/repos/notes');
    expect(bitbucketRepositoryRoute(personal)).toBe('/projects/~dev/repos/notes');
  });
});
