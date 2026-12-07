import { describe, it, expect } from 'vitest';
import {
  azureWorkItemFromRemote,
  githubIssueFromRemote,
  isPullRequestLink,
  isSamePullRequest,
  parseIssueLink,
  parseIssueReference,
} from '../../src/shared/issue-reference';

describe('parseIssueReference', () => {
  it('reads a GitHub issue URL into its canonical link', () => {
    expect(parseIssueReference('https://github.com/acme/web/issues/1089')).toEqual({
      kind: 'url', tracker: 'github', issueId: '1089', displayId: '#1089',
      repository: 'acme/web', url: 'https://github.com/acme/web/issues/1089',
    });
  });

  it('canonicalizes a trailing slash, a query, a fragment and a www host to one link', () => {
    const variants = [
      'https://github.com/acme/web/issues/7/',
      'https://www.github.com/acme/web/issues/7?foo=bar#issuecomment-1',
      '  https://github.com/acme/web/issues/7  ',
      '<https://github.com/acme/web/issues/7>',
    ];
    for (const variant of variants) {
      const reference = parseIssueReference(variant);
      expect(reference.kind).toBe('url');
      if (reference.kind === 'url') expect(reference.url).toBe('https://github.com/acme/web/issues/7');
    }
  });

  it('reads an Azure DevOps work item, new and legacy hosts alike', () => {
    const expected = {
      kind: 'url', tracker: 'azuredevops', issueId: '55', displayId: '#55',
      repository: 'contoso/Platform', url: 'https://dev.azure.com/contoso/Platform/_workitems/edit/55',
    };
    expect(parseIssueReference('https://dev.azure.com/contoso/Platform/_workitems/edit/55')).toEqual(expected);
    expect(parseIssueReference('https://contoso.visualstudio.com/Platform/_workitems/edit/55')).toEqual(expected);
  });

  it('reads a Jira browse URL and a board link that names the issue', () => {
    const expected = {
      kind: 'url', tracker: 'jira', issueId: 'PROJ-4', displayId: 'PROJ-4',
      repository: 'acme.atlassian.net', url: 'https://acme.atlassian.net/browse/PROJ-4',
    };
    expect(parseIssueReference('https://acme.atlassian.net/browse/PROJ-4')).toEqual(expected);
    expect(parseIssueReference('https://acme.atlassian.net/jira/software/projects/PROJ/boards/1?selectedIssue=PROJ-4')).toEqual(expected);
  });

  it('refuses a Jira URL with no issue key', () => {
    expect(parseIssueReference('https://acme.atlassian.net/jira/dashboards')).toEqual({ kind: 'refused', reason: 'not-an-issue' });
  });

  it('reads a Linear issue and upper-cases its key, dropping the slug', () => {
    expect(parseIssueReference('https://linear.app/acme/issue/eng-12/fix-the-thing')).toEqual({
      kind: 'url', tracker: 'linear', issueId: 'ENG-12', displayId: 'ENG-12',
      repository: 'acme', url: 'https://linear.app/acme/issue/ENG-12',
    });
  });

  it('reads a GitLab issue in a nested group, and a work item as an issue', () => {
    const expected = {
      kind: 'url', tracker: 'gitlab', issueId: '12', displayId: '#12',
      repository: 'group/sub/project', url: 'https://gitlab.com/group/sub/project/-/issues/12',
    };
    expect(parseIssueReference('https://gitlab.com/group/sub/project/-/issues/12')).toEqual(expected);
    expect(parseIssueReference('https://gitlab.com/group/sub/project/-/work_items/12')).toEqual(expected);
  });

  it('reads a GitLab merge request as a pull request link, shown as !n', () => {
    expect(parseIssueReference('https://gitlab.com/group/project/-/merge_requests/3')).toEqual({
      kind: 'url', tracker: 'gitlab', issueId: '3', displayId: '!3', repository: 'group/project',
      url: 'https://gitlab.com/group/project/-/merge_requests/3', pullRequest: true,
    });
  });

  it('reads a Bitbucket Cloud pull request as #n, stored lower case with its page dropped', () => {
    const expected = {
      kind: 'url', tracker: 'bitbucket', issueId: '7', displayId: '#7', repository: 'acme/web',
      url: 'https://bitbucket.org/acme/web/pull-requests/7', pullRequest: true,
    };
    expect(parseIssueReference('https://bitbucket.org/acme/web/pull-requests/7')).toEqual(expected);
    expect(parseIssueReference('https://www.bitbucket.org/Acme/Web/pull-requests/7/diff')).toEqual(expected);
    expect(parseIssueReference('https://bitbucket.org/acme/web/pull-requests/7/commits?tab=1')).toEqual(expected);
  });

  it('refuses a Bitbucket link that is not a pull request: bitbucket.org has no issues', () => {
    for (const link of [
      'https://bitbucket.org/acme/web/issues/3',
      'https://bitbucket.org/acme/web',
      'https://bitbucket.org/acme/web/pull-requests',
      'https://bitbucket.org/acme/web/pull-requests/abc',
      'https://bitbucket.example.com/projects/PROJ/repos/web/pull-requests/7',
    ]) {
      expect(parseIssueReference(link)).toEqual({ kind: 'refused', reason: 'not-an-issue' });
    }
  });

  it('reads a Trello card, taking its number from the slug when it has one', () => {
    expect(parseIssueReference('https://trello.com/c/AbCd1234/42-write-the-docs')).toEqual({
      kind: 'url', tracker: 'trello', issueId: 'AbCd1234', displayId: '#42',
      repository: null, url: 'https://trello.com/c/AbCd1234',
    });
    const bare = parseIssueReference('https://trello.com/c/AbCd1234');
    expect(bare).toMatchObject({ kind: 'url', tracker: 'trello', displayId: 'AbCd1234' });
  });

  it('reads #n as a short reference, dropping leading zeros', () => {
    expect(parseIssueReference('#42')).toEqual({ kind: 'short', number: '42' });
    expect(parseIssueReference('  #007 ')).toEqual({ kind: 'short', number: '7' });
  });

  it('refuses a #n it cannot read', () => {
    expect(parseIssueReference('#')).toEqual({ kind: 'refused', reason: 'not-an-issue' });
    expect(parseIssueReference('#abc')).toEqual({ kind: 'refused', reason: 'not-an-issue' });
    expect(parseIssueReference('# 4')).toEqual({ kind: 'refused', reason: 'not-an-issue' });
  });

  it('reads a GitHub pull request as a link, keeping #n and dropping its tab', () => {
    const expected = {
      kind: 'url', tracker: 'github', issueId: '474339', displayId: '#474339', repository: 'microsoft/winget-pkgs',
      url: 'https://github.com/microsoft/winget-pkgs/pull/474339', pullRequest: true,
    };
    expect(parseIssueReference('https://github.com/microsoft/winget-pkgs/pull/474339')).toEqual(expected);
    expect(parseIssueReference('https://github.com/microsoft/winget-pkgs/pull/474339/files')).toEqual(expected);
  });

  it('refuses empty and whitespace-only input as empty', () => {
    expect(parseIssueReference('')).toEqual({ kind: 'refused', reason: 'empty' });
    expect(parseIssueReference('   \n\t ')).toEqual({ kind: 'refused', reason: 'empty' });
  });

  it('refuses a URL that is not an issue and text that is not a URL', () => {
    expect(parseIssueReference('https://example.com/acme/web/issues/1')).toEqual({ kind: 'refused', reason: 'not-an-issue' });
    expect(parseIssueReference('https://github.com/acme/web')).toEqual({ kind: 'refused', reason: 'not-an-issue' });
    expect(parseIssueReference('https://github.com/acme/web/issues/abc')).toEqual({ kind: 'refused', reason: 'not-an-issue' });
    expect(parseIssueReference('just some words')).toEqual({ kind: 'refused', reason: 'not-an-issue' });
  });
});

describe('parseIssueLink', () => {
  it('returns the parsed link for an issue URL, without the kind', () => {
    expect(parseIssueLink('https://github.com/acme/web/issues/3')).toEqual({
      tracker: 'github', issueId: '3', displayId: '#3', repository: 'acme/web',
      url: 'https://github.com/acme/web/issues/3',
    });
  });

  it('returns null for everything that is not an issue URL', () => {
    expect(parseIssueLink('#3')).toBeNull();
    expect(parseIssueLink('')).toBeNull();
    expect(parseIssueLink('https://example.com/x')).toBeNull();
  });

  it('returns null for a pull request unless asked, so an import never links one', () => {
    for (const link of [
      'https://github.com/acme/web/pull/3',
      'https://gitlab.com/group/project/-/merge_requests/3',
      'https://dev.azure.com/contoso/web/_git/web/pullrequest/5',
      // Every Bitbucket import is a pull request, so this is what keeps them unlinked.
      'https://bitbucket.org/acme/web/pull-requests/7',
    ]) {
      expect(parseIssueLink(link)).toBeNull();
      expect(parseIssueLink(link, { pullRequests: true })).toMatchObject({ pullRequest: true });
    }
  });
});

describe('pull request links', () => {
  it('isPullRequestLink tells a pull request from an issue', () => {
    expect(isPullRequestLink('https://github.com/acme/web/pull/3')).toBe(true);
    expect(isPullRequestLink('https://gitlab.com/group/project/-/merge_requests/3')).toBe(true);
    expect(isPullRequestLink('https://github.com/acme/web/issues/3')).toBe(false);
    expect(isPullRequestLink('#3')).toBe(false);
  });

  it('isSamePullRequest matches the task own pull request in the host spelling', () => {
    const own = 'https://github.com/Acme/Web/pull/12';
    expect(isSamePullRequest('https://github.com/acme/web/pull/12/files', own)).toBe(true);
    expect(isSamePullRequest('https://github.com/acme/web/pull/13', own)).toBe(false);
    expect(isSamePullRequest('https://github.com/other/web/pull/12', own)).toBe(false);
    // An issue of the same number is not the pull request.
    expect(isSamePullRequest('https://github.com/acme/web/issues/12', own)).toBe(false);
    expect(isSamePullRequest('https://github.com/acme/web/pull/12', null)).toBe(false);
  });

  it('isSamePullRequest matches a task own Bitbucket pull request in the host spelling', () => {
    const own = 'https://bitbucket.org/Acme/Web/pull-requests/7';
    expect(isSamePullRequest('https://bitbucket.org/acme/web/pull-requests/7/diff', own)).toBe(true);
    expect(isSamePullRequest('https://bitbucket.org/acme/web/pull-requests/8', own)).toBe(false);
  });
});

describe('remote-derived links', () => {
  it('githubIssueFromRemote builds the canonical link for #n on the remote host', () => {
    expect(githubIssueFromRemote({ host: 'github.com', owner: 'acme', repo: 'web' }, '12')).toEqual({
      tracker: 'github', issueId: '12', displayId: '#12', repository: 'acme/web',
      url: 'https://github.com/acme/web/issues/12',
    });
  });

  it('githubIssueFromRemote keeps an enterprise host', () => {
    expect(githubIssueFromRemote({ host: 'git.example.test', owner: 'acme', repo: 'web' }, '1').url)
      .toBe('https://git.example.test/acme/web/issues/1');
  });

  it('azureWorkItemFromRemote builds the canonical link and escapes the segments', () => {
    expect(azureWorkItemFromRemote({ org: 'contoso', project: 'My Project' }, '8')).toEqual({
      tracker: 'azuredevops', issueId: '8', displayId: '#8', repository: 'contoso/My Project',
      url: 'https://dev.azure.com/contoso/My%20Project/_workitems/edit/8',
    });
  });

  it('a link built from a remote parses back to itself', () => {
    const built = azureWorkItemFromRemote({ org: 'contoso', project: 'My Project' }, '8');
    expect(parseIssueLink(built.url)).toEqual(built);
    const github = githubIssueFromRemote({ host: 'github.com', owner: 'acme', repo: 'web' }, '12');
    expect(parseIssueLink(github.url)).toEqual(github);
  });

  it('a #n link built from a GitHub Enterprise remote parses back to itself, so Save keeps it', () => {
    // parseGitHubRemote only accepts a host that names github, so that is the host #n builds on.
    const enterprise = githubIssueFromRemote({ host: 'github.example.test', owner: 'acme', repo: 'web' }, '12');
    expect(parseIssueLink(enterprise.url)).toEqual(enterprise);
  });
});

describe('parseIssueReference edge forms', () => {
  it('reads a Jira key with an underscore or typed in lowercase, stored in capitals', () => {
    expect(parseIssueLink('https://acme.atlassian.net/browse/MY_PROJ-12')?.url).toBe('https://acme.atlassian.net/browse/MY_PROJ-12');
    expect(parseIssueLink('https://acme.atlassian.net/browse/proj-4')).toMatchObject({
      issueId: 'PROJ-4', displayId: 'PROJ-4', url: 'https://acme.atlassian.net/browse/PROJ-4',
    });
  });

  it('reads an Azure DevOps pull request as !id, never the work item of that id', () => {
    expect(parseIssueReference('https://dev.azure.com/contoso/web/_git/web-app/pullrequest/5')).toEqual({
      kind: 'url', tracker: 'azuredevops', issueId: '5', displayId: '!5', repository: 'contoso/web',
      url: 'https://dev.azure.com/contoso/web/_git/web-app/pullrequest/5', pullRequest: true,
    });
  });

  it('reads the older GitLab form without the - segment, for an issue and a merge request', () => {
    expect(parseIssueLink('https://gitlab.com/group/project/issues/12')).toEqual({
      tracker: 'gitlab', issueId: '12', displayId: '#12', repository: 'group/project',
      url: 'https://gitlab.com/group/project/-/issues/12',
    });
    expect(parseIssueLink('https://gitlab.com/group/project/merge_requests/3', { pullRequests: true })?.url)
      .toBe('https://gitlab.com/group/project/-/merge_requests/3');
  });

  it('keeps an escaped character inside its segment, so the canonical link opens the same page', () => {
    const parsed = parseIssueLink('https://github.com/a%23b/c/issues/1');
    expect(parsed?.url).toBe('https://github.com/a%23b/c/issues/1');
    expect(parseIssueLink(parsed?.url ?? '')).toEqual(parsed);
  });

  it('leaves a Jira site whose name has github in it to Jira', () => {
    expect(parseIssueLink('https://github.atlassian.net/browse/PROJ-4')?.tracker).toBe('jira');
  });
});
