/**
 * Reading a pasted Bitbucket link down to the repository an import source is
 * saved under. The link decides Cloud or Data Center (pick 3A), so a misread
 * saves a source on the wrong server, and a page bitbucket.org keeps for itself
 * read as a workspace saves a source that can never be fetched.
 */
import { describe, expect, it } from 'vitest';
import {
  buildBitbucketLabel,
  decodeBitbucketRepository,
  encodeBitbucketRepository,
  isBitbucketCloud,
  isBitbucketRepository,
  parseBitbucketUrl,
  repositoryRouteOf,
} from '../../src/main/boards/adapters/bitbucket/url-parser';
import { RefusalError } from '../../src/shared/error-reporting/refusal';

describe('Cloud links', () => {
  it.each([
    'https://bitbucket.org/acme/web',
    'bitbucket.org/acme/web',
    'https://www.bitbucket.org/acme/web/',
    'https://bitbucket.org/acme/web/pull-requests/7',
    'https://bitbucket.org/acme/web/pull-requests/',
    'https://bitbucket.org/acme/web/src/main/README.md',
    'https://bitbucket.org/acme/web.git',
    'http://bitbucket.org/acme/web',
  ])('reads %s as acme/web on bitbucket.org', (link) => {
    expect(parseBitbucketUrl(link)).toEqual({ repository: 'https://bitbucket.org|acme/web' });
  });

  it('saves one source for two casings of one repository, as the lower-case string', () => {
    const expected = { repository: 'https://bitbucket.org|myteam/my-repo' };
    expect(parseBitbucketUrl('https://bitbucket.org/MyTeam/My-Repo/pull-requests/3')).toEqual(expected);
    expect(parseBitbucketUrl('https://bitbucket.org/myteam/my-repo/pull-requests/3')).toEqual(expected);
  });

  it.each([
    'https://bitbucket.org/account/settings',
    'https://bitbucket.org/dashboard/overview',
    'https://bitbucket.org/acme',
  ])('refuses %s, which names no repository', (link) => {
    expect(() => parseBitbucketUrl(link)).toThrow(RefusalError);
  });
});

describe('Data Center links', () => {
  it('reads a project repository, with any context path in the server base', () => {
    expect(parseBitbucketUrl('https://code.example.com:8443/stash/projects/proj/repos/app/pull-requests/12/overview')).toEqual({
      repository: 'https://code.example.com:8443/stash|PROJ/app',
    });
    expect(parseBitbucketUrl('https://bitbucket.example.com/projects/PROJ/repos/app')).toEqual({
      repository: 'https://bitbucket.example.com|PROJ/app',
    });
  });

  it('reads a personal repository under /users as the ~user project', () => {
    expect(parseBitbucketUrl('https://bitbucket.example.com/users/Dev/repos/notes/browse')).toEqual({
      repository: 'https://bitbucket.example.com|~dev/notes',
    });
  });

  it.each([
    'https://bitbucket.example.com/projects/PROJ',
    'https://bitbucket.example.com/some/other/page',
    'https://bitbucket.example.com/projects/PROJ/repos/a%7Cb',
    'ftp://bitbucket.example.com/projects/PROJ/repos/app',
    '',
  ])('refuses %s', (link) => {
    expect(() => parseBitbucketUrl(link)).toThrow(RefusalError);
  });
});

describe('isBitbucketCloud', () => {
  it.each([
    ['https://bitbucket.org', true],
    ['https://BITBUCKET.org', true],
    ['https://bitbucket.example.com', false],
    ['https://bitbucket.org.evil.example', false],
  ])('reads %s as Cloud: %s', (base, expected) => {
    expect(isBitbucketCloud(base)).toBe(expected);
  });
});

describe('the saved repository string', () => {
  it('round-trips through encode and decode, and names the source owner/repo', () => {
    const repository = encodeBitbucketRepository({ base: 'https://code.example.com/stash', owner: 'PROJ', repo: 'app' });
    expect(isBitbucketRepository(repository)).toBe(true);
    expect(decodeBitbucketRepository(repository)).toEqual({ base: 'https://code.example.com/stash', owner: 'PROJ', repo: 'app' });
    expect(buildBitbucketLabel(repository)).toBe('PROJ/app');
  });

  it('tells a saved string from a pasted link, and refuses a malformed one', () => {
    expect(isBitbucketRepository('https://bitbucket.org/acme/web')).toBe(false);
    expect(() => decodeBitbucketRepository('https://bitbucket.org|acme')).toThrow(RefusalError);
    expect(() => decodeBitbucketRepository('bitbucket.org|acme/web')).toThrow(RefusalError);
    expect(buildBitbucketLabel('garbage')).toBe('garbage');
  });

  it('routes a source to its REST repository on each flavor', () => {
    expect(repositoryRouteOf({ base: 'https://bitbucket.org', owner: 'acme', repo: 'web' })).toBe('/repositories/acme/web');
    expect(repositoryRouteOf({ base: 'https://code.example.com', owner: '~dev', repo: 'notes' })).toBe('/projects/~dev/repos/notes');
  });
});
