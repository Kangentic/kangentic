/**
 * `remoteUrlWithRepository` and `remoteUrlWithSegments` point a remote URL at
 * another repository (a fork PR's head) while keeping its host, protocol, port
 * and `.git` spelling. A wrong swap sends a push or fetch to the wrong place; a
 * missing refusal lets a host's answer walk the path.
 */
import { describe, expect, it } from 'vitest';
import { remoteUrlWithRepository, remoteUrlWithSegments, splitRemoteUrl } from '../../src/main/pr/shared/remote-url-path';

describe('remoteUrlWithRepository', () => {
  it.each([
    ['an https remote', 'https://github.com/base/repo.git', 2, 'fork/repo', 'https://github.com/fork/repo.git'],
    ['an https remote without .git', 'https://github.com/base/repo', 2, 'fork/repo', 'https://github.com/fork/repo'],
    ['an scp-style ssh remote', 'git@github.com:base/repo.git', 2, 'fork/repo', 'git@github.com:fork/repo.git'],
    ['an ssh:// remote with a port', 'ssh://git@host.example:7999/scm/proj/repo.git', 2, 'fork/repo', 'ssh://git@host.example:7999/scm/fork/repo.git'],
    ['a remote with a trailing slash', 'https://github.com/base/repo.git/', 2, 'fork/repo', 'https://github.com/fork/repo.git'],
    ['an uppercase .GIT suffix, written back as .git', 'https://github.com/base/repo.GIT', 2, 'fork/repo', 'https://github.com/fork/repo.git'],
    ['a nested group path replaced in full', 'https://gitlab.example/group/sub/project.git', 3, 'team/other', 'https://gitlab.example/team/other.git'],
    ['a deeper replacement than the original', 'https://gitlab.example/group/project.git', 2, 'team/sub/project', 'https://gitlab.example/team/sub/project.git'],
  ])('swaps the path of %s', (_label, originUrl, replaced, repository, expected) => {
    expect(remoteUrlWithRepository(originUrl, replaced, repository)).toBe(expected);
  });

  it('keeps the segments before the replaced tail', () => {
    expect(remoteUrlWithRepository('https://host.example/scm/proj/repo.git', 1, 'fork')).toBe('https://host.example/scm/proj/fork.git');
  });

  it.each([
    ['too few path segments', 'https://github.com/repo', 2, 'fork/repo'],
    ['a Windows drive-letter path with forward slashes', 'C:/Users/dev/repo', 2, 'fork/repo'],
    ['a Windows drive-letter path with backslashes', 'C:\\Users\\dev\\repo', 2, 'fork/repo'],
    ['a POSIX local path', '/home/dev/repo', 2, 'fork/repo'],
    ['text that is no URL', 'not a url', 2, 'fork/repo'],
    ['an empty origin', '', 2, 'fork/repo'],
    ['a host with no path', 'https://github.com/', 1, 'fork'],
    ['a repository that climbs out', 'https://github.com/base/repo.git', 2, 'fork/../repo'],
    ['a repository with an empty segment', 'https://github.com/base/repo.git', 2, 'fork//repo'],
    ['an empty repository', 'https://github.com/base/repo.git', 2, ''],
    ['a repository holding a space', 'https://github.com/base/repo.git', 2, 'fork/re po'],
    ['a repository holding a backslash', 'https://github.com/base/repo.git', 2, 'fork\\repo'],
    ['a repository holding a colon', 'https://github.com/base/repo.git', 2, 'fork/repo:x'],
  ])('builds nothing for %s', (_label, originUrl, replaced, repository) => {
    expect(remoteUrlWithRepository(originUrl, replaced, repository)).toBeNull();
  });
});

describe('remoteUrlWithSegments', () => {
  it('swaps the last segments for the replacement list', () => {
    expect(remoteUrlWithSegments('git@github.com:base/repo.git', 2, ['fork', 'repo'])).toBe('git@github.com:fork/repo.git');
  });

  it.each(['', '.', '..', 'a b', 'a\tb', 'a\\b', 'a:b'])('refuses the replacement segment %j', (segment) => {
    expect(remoteUrlWithSegments('https://github.com/base/repo.git', 2, ['fork', segment])).toBeNull();
  });

  it('refuses when the origin has fewer segments than it is asked to replace', () => {
    expect(remoteUrlWithSegments('https://github.com/repo.git', 2, ['fork', 'repo'])).toBeNull();
  });
});

describe('splitRemoteUrl', () => {
  it('splits the prefix, the segments and whether the path ended in .git', () => {
    expect(splitRemoteUrl('ssh://git@host.example:7999/scm/proj/repo.git')).toEqual({
      prefix: 'ssh://git@host.example:7999/', segments: ['scm', 'proj', 'repo'], gitSuffix: true,
    });
    expect(splitRemoteUrl('git@github.com:base/repo')).toEqual({ prefix: 'git@github.com:', segments: ['base', 'repo'], gitSuffix: false });
  });
});
