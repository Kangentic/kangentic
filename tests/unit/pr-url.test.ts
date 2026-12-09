import { describe, it, expect } from 'vitest';
import { prNumberFromUrl, pullRequestUrlWithoutSuffix } from '../../src/shared/git/pr-url';

describe('prNumberFromUrl', () => {
  it('reads a GitHub /pull/<n> URL', () => {
    expect(prNumberFromUrl('https://github.com/owner/repo/pull/42')).toBe(42);
  });

  it('reads an Azure DevOps /pullrequest/<n> URL', () => {
    expect(
      prNumberFromUrl('https://dev.azure.com/my-org/My%20Project/_git/my-repo/pullrequest/1343'),
    ).toBe(1343);
  });

  it('reads a legacy visualstudio.com Azure PR URL', () => {
    expect(
      prNumberFromUrl('https://my-org.visualstudio.com/My%20Project/_git/my-repo/pullrequest/1343'),
    ).toBe(1343);
  });

  it('reads a GitLab /-/merge_requests/<n> URL, under any depth of groups', () => {
    expect(prNumberFromUrl('https://gitlab.com/group/sub/project/-/merge_requests/31')).toBe(31);
    expect(prNumberFromUrl('https://gitlab.example.com/team/app/-/merge_requests/7/pipelines')).toBe(7);
  });

  it('reads the older GitLab /merge_requests/<n> URL with no dash segment', () => {
    expect(prNumberFromUrl('https://gitlab.com/group/project/merge_requests/3')).toBe(3);
  });

  it('reads a Bitbucket /pull-requests/<n> URL, Cloud and Data Center, and not its create link', () => {
    expect(prNumberFromUrl('https://bitbucket.org/acme/web/pull-requests/12')).toBe(12);
    expect(prNumberFromUrl('https://bitbucket.example.com/projects/PROJ/repos/app/pull-requests/8/overview')).toBe(8);
    expect(prNumberFromUrl('https://bitbucket.org/acme/web/pull-requests/new?source=feature')).toBeNull();
    expect(pullRequestUrlWithoutSuffix('https://bitbucket.org/acme/web/pull-requests/12/diff?w=1'))
      .toBe('https://bitbucket.org/acme/web/pull-requests/12');
  });

  it('ignores a trailing path after the number', () => {
    expect(prNumberFromUrl('https://github.com/owner/repo/pull/42/files')).toBe(42);
  });

  // `git push` prints this; it names a branch to open a PR for, not a PR.
  it('returns null for the /pull/new/<branch> push hint', () => {
    expect(prNumberFromUrl('https://github.com/owner/repo/pull/new/feature-branch')).toBeNull();
  });

  it('returns null for a branch segment that merely starts with digits', () => {
    expect(prNumberFromUrl('https://github.com/owner/repo/pull/new/123-fix')).toBeNull();
  });

  it('returns null for the owner/repo#123 short form', () => {
    expect(prNumberFromUrl('owner/repo#123')).toBeNull();
  });

  it('returns null for a repo URL carrying no PR', () => {
    expect(prNumberFromUrl('https://dev.azure.com/my-org/My%20Project/_git/my-repo')).toBeNull();
  });

  it('returns null for an empty string', () => {
    expect(prNumberFromUrl('')).toBeNull();
  });
});

describe('pullRequestUrlWithoutSuffix', () => {
  it('cuts a pull request URL after its number', () => {
    expect(pullRequestUrlWithoutSuffix('https://github.com/owner/repo/pull/42/files')).toBe('https://github.com/owner/repo/pull/42');
    expect(pullRequestUrlWithoutSuffix('https://github.com/owner/repo/pull/42#issuecomment-1')).toBe('https://github.com/owner/repo/pull/42');
    expect(pullRequestUrlWithoutSuffix('https://gitlab.example.com/team/app/-/merge_requests/7/pipelines')).toBe('https://gitlab.example.com/team/app/-/merge_requests/7');
  });

  it('keeps a URL that names no pull request number as given', () => {
    expect(pullRequestUrlWithoutSuffix('https://github.com/owner/repo/pull/new/feature')).toBe('https://github.com/owner/repo/pull/new/feature');
  });
});
