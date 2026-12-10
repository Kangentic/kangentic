import { describe, it, expect } from 'vitest';
import {
  azureWorkItemFromRemote,
  githubIssueFromRemote,
  isPullRequestLink,
  isSamePullRequest,
  issueLinkKey,
  NO_CONNECTED_SERVERS,
  parseIssueLink,
  parseIssueReference,
  type IssueLinkServers,
} from '../../src/shared/issue-links/issue-reference';

describe('issueLinkKey', () => {
  it('gives an Azure DevOps work item one key under any project segment and organization casing', () => {
    const key = issueLinkKey('https://dev.azure.com/acme/web/_workitems/edit/42');
    for (const url of [
      'https://dev.azure.com/ACME/web/_workitems/edit/42',
      'https://dev.azure.com/acme/Web%20Site/_workitems/edit/42',
      'https://dev.azure.com/acme/11111111-2222-3333-4444-555555555555/_workitems/edit/42',
    ]) {
      expect(issueLinkKey(url)).toBe(key);
    }
    expect(issueLinkKey('https://dev.azure.com/acme/web/_workitems/edit/43')).not.toBe(key);
    expect(issueLinkKey('https://dev.azure.com/other/web/_workitems/edit/42')).not.toBe(key);
  });

  it('matches the work item urls the parser and the remote builder make', () => {
    const key = issueLinkKey('https://dev.azure.com/acme/web/_workitems/edit/42');
    const urls = [
      azureWorkItemFromRemote({ org: 'acme', project: 'Web Site' }, '42').url,
      parseIssueLink('https://dev.azure.com/acme/Web%20Site/_workitems/edit/42/', NO_CONNECTED_SERVERS)?.url,
      parseIssueLink('https://acme.visualstudio.com/Web%20Site/_workitems/edit/42?view=x', NO_CONNECTED_SERVERS)?.url,
    ];
    expect(urls.map((url) => issueLinkKey(url ?? 'not parsed'))).toEqual([key, key, key]);
  });

  it('leaves every other link as its url', () => {
    for (const url of [
      'https://dev.azure.com/acme/web/_git/site/pullrequest/42',
      'https://github.com/acme/web/issues/42',
    ]) {
      expect(issueLinkKey(url)).toBe(url);
    }
  });
});

describe('parseIssueReference', () => {
  it('reads a GitHub issue URL into its canonical link', () => {
    expect(parseIssueReference('https://github.com/acme/web/issues/1089', NO_CONNECTED_SERVERS)).toEqual({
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
      const reference = parseIssueReference(variant, NO_CONNECTED_SERVERS);
      expect(reference.kind).toBe('url');
      if (reference.kind === 'url') expect(reference.url).toBe('https://github.com/acme/web/issues/7');
    }
  });

  it('reads an Azure DevOps work item, new and legacy hosts alike', () => {
    const expected = {
      kind: 'url', tracker: 'azuredevops', issueId: '55', displayId: '#55',
      repository: 'contoso/Platform', url: 'https://dev.azure.com/contoso/Platform/_workitems/edit/55',
    };
    expect(parseIssueReference('https://dev.azure.com/contoso/Platform/_workitems/edit/55', NO_CONNECTED_SERVERS)).toEqual(expected);
    expect(parseIssueReference('https://contoso.visualstudio.com/Platform/_workitems/edit/55', NO_CONNECTED_SERVERS)).toEqual(expected);
  });

  it('reads a Jira browse URL and a board link that names the issue', () => {
    const expected = {
      kind: 'url', tracker: 'jira', issueId: 'PROJ-4', displayId: 'PROJ-4',
      repository: 'acme.atlassian.net', url: 'https://acme.atlassian.net/browse/PROJ-4',
    };
    expect(parseIssueReference('https://acme.atlassian.net/browse/PROJ-4', NO_CONNECTED_SERVERS)).toEqual(expected);
    expect(parseIssueReference('https://acme.atlassian.net/jira/software/projects/PROJ/boards/1?selectedIssue=PROJ-4', NO_CONNECTED_SERVERS)).toEqual(expected);
  });

  it('refuses a Jira URL with no issue key', () => {
    expect(parseIssueReference('https://acme.atlassian.net/jira/dashboards', NO_CONNECTED_SERVERS)).toEqual({ kind: 'refused', reason: 'not-an-issue' });
  });

  it('reads a Linear issue and upper-cases its key, dropping the slug', () => {
    expect(parseIssueReference('https://linear.app/acme/issue/eng-12/fix-the-thing', NO_CONNECTED_SERVERS)).toEqual({
      kind: 'url', tracker: 'linear', issueId: 'ENG-12', displayId: 'ENG-12',
      repository: 'acme', url: 'https://linear.app/acme/issue/ENG-12',
    });
  });

  it('reads a GitLab issue in a nested group, and a work item as an issue', () => {
    const expected = {
      kind: 'url', tracker: 'gitlab', issueId: '12', displayId: '#12',
      repository: 'group/sub/project', url: 'https://gitlab.com/group/sub/project/-/issues/12',
    };
    expect(parseIssueReference('https://gitlab.com/group/sub/project/-/issues/12', NO_CONNECTED_SERVERS)).toEqual(expected);
    expect(parseIssueReference('https://gitlab.com/group/sub/project/-/work_items/12', NO_CONNECTED_SERVERS)).toEqual(expected);
  });

  it('reads a GitLab merge request as a pull request link, shown as !n', () => {
    expect(parseIssueReference('https://gitlab.com/group/project/-/merge_requests/3', NO_CONNECTED_SERVERS)).toEqual({
      kind: 'url', tracker: 'gitlab', issueId: '3', displayId: '!3', repository: 'group/project',
      url: 'https://gitlab.com/group/project/-/merge_requests/3', pullRequest: true,
    });
  });

  it('reads a Bitbucket Cloud pull request as #n, stored lower case with its page dropped', () => {
    const expected = {
      kind: 'url', tracker: 'bitbucket', issueId: '7', displayId: '#7', repository: 'acme/web',
      url: 'https://bitbucket.org/acme/web/pull-requests/7', pullRequest: true,
    };
    expect(parseIssueReference('https://bitbucket.org/acme/web/pull-requests/7', NO_CONNECTED_SERVERS)).toEqual(expected);
    expect(parseIssueReference('https://www.bitbucket.org/Acme/Web/pull-requests/7/diff', NO_CONNECTED_SERVERS)).toEqual(expected);
    expect(parseIssueReference('https://bitbucket.org/acme/web/pull-requests/7/commits?tab=1', NO_CONNECTED_SERVERS)).toEqual(expected);
  });

  it('refuses a Bitbucket link that is not a pull request: bitbucket.org has no issues', () => {
    for (const link of [
      'https://bitbucket.org/acme/web/issues/3',
      'https://bitbucket.org/acme/web',
      'https://bitbucket.org/acme/web/pull-requests',
      'https://bitbucket.org/acme/web/pull-requests/abc',
      'https://bitbucket.example.com/projects/PROJ/repos/web/pull-requests/7',
    ]) {
      expect(parseIssueReference(link, NO_CONNECTED_SERVERS)).toEqual({ kind: 'refused', reason: 'not-an-issue' });
    }
  });

  it('reads a Trello card, taking its number from the slug when it has one', () => {
    expect(parseIssueReference('https://trello.com/c/AbCd1234/42-write-the-docs', NO_CONNECTED_SERVERS)).toEqual({
      kind: 'url', tracker: 'trello', issueId: 'AbCd1234', displayId: '#42',
      repository: null, url: 'https://trello.com/c/AbCd1234',
    });
    const bare = parseIssueReference('https://trello.com/c/AbCd1234', NO_CONNECTED_SERVERS);
    expect(bare).toMatchObject({ kind: 'url', tracker: 'trello', displayId: 'AbCd1234' });
  });

  it('reads #n as a short reference, dropping leading zeros', () => {
    expect(parseIssueReference('#42', NO_CONNECTED_SERVERS)).toEqual({ kind: 'short', number: '42' });
    expect(parseIssueReference('  #007 ', NO_CONNECTED_SERVERS)).toEqual({ kind: 'short', number: '7' });
  });

  it('refuses a #n it cannot read', () => {
    expect(parseIssueReference('#', NO_CONNECTED_SERVERS)).toEqual({ kind: 'refused', reason: 'not-an-issue' });
    expect(parseIssueReference('#abc', NO_CONNECTED_SERVERS)).toEqual({ kind: 'refused', reason: 'not-an-issue' });
    expect(parseIssueReference('# 4', NO_CONNECTED_SERVERS)).toEqual({ kind: 'refused', reason: 'not-an-issue' });
  });

  it('reads a GitHub pull request as a link, keeping #n and dropping its tab', () => {
    const expected = {
      kind: 'url', tracker: 'github', issueId: '474339', displayId: '#474339', repository: 'microsoft/winget-pkgs',
      url: 'https://github.com/microsoft/winget-pkgs/pull/474339', pullRequest: true,
    };
    expect(parseIssueReference('https://github.com/microsoft/winget-pkgs/pull/474339', NO_CONNECTED_SERVERS)).toEqual(expected);
    expect(parseIssueReference('https://github.com/microsoft/winget-pkgs/pull/474339/files', NO_CONNECTED_SERVERS)).toEqual(expected);
  });

  it('refuses empty and whitespace-only input as empty', () => {
    expect(parseIssueReference('', NO_CONNECTED_SERVERS)).toEqual({ kind: 'refused', reason: 'empty' });
    expect(parseIssueReference('   \n\t ', NO_CONNECTED_SERVERS)).toEqual({ kind: 'refused', reason: 'empty' });
  });

  it('refuses a URL that is not an issue and text that is not a URL', () => {
    expect(parseIssueReference('https://example.com/acme/web/issues/1', NO_CONNECTED_SERVERS)).toEqual({ kind: 'refused', reason: 'not-an-issue' });
    expect(parseIssueReference('https://github.com/acme/web', NO_CONNECTED_SERVERS)).toEqual({ kind: 'refused', reason: 'not-an-issue' });
    expect(parseIssueReference('https://github.com/acme/web/issues/abc', NO_CONNECTED_SERVERS)).toEqual({ kind: 'refused', reason: 'not-an-issue' });
    expect(parseIssueReference('just some words', NO_CONNECTED_SERVERS)).toEqual({ kind: 'refused', reason: 'not-an-issue' });
  });
});

describe('parseIssueLink', () => {
  it('returns the parsed link for an issue URL, without the kind', () => {
    expect(parseIssueLink('https://github.com/acme/web/issues/3', NO_CONNECTED_SERVERS)).toEqual({
      tracker: 'github', issueId: '3', displayId: '#3', repository: 'acme/web',
      url: 'https://github.com/acme/web/issues/3',
    });
  });

  it('returns null for everything that is not an issue URL', () => {
    expect(parseIssueLink('#3', NO_CONNECTED_SERVERS)).toBeNull();
    expect(parseIssueLink('', NO_CONNECTED_SERVERS)).toBeNull();
    expect(parseIssueLink('https://example.com/x', NO_CONNECTED_SERVERS)).toBeNull();
  });

  it('returns null for a pull request unless asked, so an import never links one', () => {
    for (const link of [
      'https://github.com/acme/web/pull/3',
      'https://gitlab.com/group/project/-/merge_requests/3',
      'https://dev.azure.com/contoso/web/_git/web/pullrequest/5',
      // Every Bitbucket import is a pull request, so this is what keeps them unlinked.
      'https://bitbucket.org/acme/web/pull-requests/7',
    ]) {
      expect(parseIssueLink(link, NO_CONNECTED_SERVERS)).toBeNull();
      expect(parseIssueLink(link, NO_CONNECTED_SERVERS, { pullRequests: true })).toMatchObject({ pullRequest: true });
    }
  });
});

describe('pull request links', () => {
  it('isPullRequestLink tells a pull request from an issue', () => {
    expect(isPullRequestLink('https://github.com/acme/web/pull/3', NO_CONNECTED_SERVERS)).toBe(true);
    expect(isPullRequestLink('https://gitlab.com/group/project/-/merge_requests/3', NO_CONNECTED_SERVERS)).toBe(true);
    expect(isPullRequestLink('https://github.com/acme/web/issues/3', NO_CONNECTED_SERVERS)).toBe(false);
    expect(isPullRequestLink('#3', NO_CONNECTED_SERVERS)).toBe(false);
  });

  it('isSamePullRequest matches the task own pull request in the host spelling', () => {
    const own = 'https://github.com/Acme/Web/pull/12';
    expect(isSamePullRequest('https://github.com/acme/web/pull/12/files', own, NO_CONNECTED_SERVERS)).toBe(true);
    expect(isSamePullRequest('https://github.com/acme/web/pull/13', own, NO_CONNECTED_SERVERS)).toBe(false);
    expect(isSamePullRequest('https://github.com/other/web/pull/12', own, NO_CONNECTED_SERVERS)).toBe(false);
    // An issue of the same number is not the pull request.
    expect(isSamePullRequest('https://github.com/acme/web/issues/12', own, NO_CONNECTED_SERVERS)).toBe(false);
    expect(isSamePullRequest('https://github.com/acme/web/pull/12', null, NO_CONNECTED_SERVERS)).toBe(false);
  });

  it('isSamePullRequest matches a task own Bitbucket pull request in the host spelling', () => {
    const own = 'https://bitbucket.org/Acme/Web/pull-requests/7';
    expect(isSamePullRequest('https://bitbucket.org/acme/web/pull-requests/7/diff', own, NO_CONNECTED_SERVERS)).toBe(true);
    expect(isSamePullRequest('https://bitbucket.org/acme/web/pull-requests/8', own, NO_CONNECTED_SERVERS)).toBe(false);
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
    expect(parseIssueLink(built.url, NO_CONNECTED_SERVERS)).toEqual(built);
    const github = githubIssueFromRemote({ host: 'github.com', owner: 'acme', repo: 'web' }, '12');
    expect(parseIssueLink(github.url, NO_CONNECTED_SERVERS)).toEqual(github);
  });

  it('a #n link built from a GitHub Enterprise remote parses back to itself, so Save keeps it', () => {
    // parseGitHubRemote only accepts a host that names github, so that is the host #n builds on.
    const enterprise = githubIssueFromRemote({ host: 'github.example.test', owner: 'acme', repo: 'web' }, '12');
    expect(parseIssueLink(enterprise.url, NO_CONNECTED_SERVERS)).toEqual(enterprise);
  });
});

describe('parseIssueReference edge forms', () => {
  it('reads a Jira key with an underscore or typed in lowercase, stored in capitals', () => {
    expect(parseIssueLink('https://acme.atlassian.net/browse/MY_PROJ-12', NO_CONNECTED_SERVERS)?.url).toBe('https://acme.atlassian.net/browse/MY_PROJ-12');
    expect(parseIssueLink('https://acme.atlassian.net/browse/proj-4', NO_CONNECTED_SERVERS)).toMatchObject({
      issueId: 'PROJ-4', displayId: 'PROJ-4', url: 'https://acme.atlassian.net/browse/PROJ-4',
    });
  });

  it('reads an Azure DevOps pull request as !id, never the work item of that id', () => {
    expect(parseIssueReference('https://dev.azure.com/contoso/web/_git/web-app/pullrequest/5', NO_CONNECTED_SERVERS)).toEqual({
      kind: 'url', tracker: 'azuredevops', issueId: '5', displayId: '!5', repository: 'contoso/web',
      url: 'https://dev.azure.com/contoso/web/_git/web-app/pullrequest/5', pullRequest: true,
    });
  });

  it('reads the older GitLab form without the - segment, for an issue and a merge request', () => {
    expect(parseIssueLink('https://gitlab.com/group/project/issues/12', NO_CONNECTED_SERVERS)).toEqual({
      tracker: 'gitlab', issueId: '12', displayId: '#12', repository: 'group/project',
      url: 'https://gitlab.com/group/project/-/issues/12',
    });
    expect(parseIssueLink('https://gitlab.com/group/project/merge_requests/3', NO_CONNECTED_SERVERS, { pullRequests: true })?.url)
      .toBe('https://gitlab.com/group/project/-/merge_requests/3');
  });

  it('keeps an escaped character inside its segment, so the canonical link opens the same page', () => {
    const parsed = parseIssueLink('https://github.com/a%23b/c/issues/1', NO_CONNECTED_SERVERS);
    expect(parsed?.url).toBe('https://github.com/a%23b/c/issues/1');
    expect(parseIssueLink(parsed?.url ?? '', NO_CONNECTED_SERVERS)).toEqual(parsed);
  });

  it('leaves a Jira site whose name has github in it to Jira', () => {
    expect(parseIssueLink('https://github.atlassian.net/browse/PROJ-4', NO_CONNECTED_SERVERS)?.tracker).toBe('jira');
  });
});

describe('a connected self-managed GitLab server', () => {
  const servers: IssueLinkServers = {
    gitlab: new Set(['https://git.example.com', 'https://corp.example.com/gitlab', 'https://code.example.com:8443/']),
  };

  it('reads an issue on a server at its bare origin, keeping that origin', () => {
    expect(parseIssueReference('https://git.example.com/group/sub/project/-/issues/12', servers)).toEqual({
      kind: 'url', tracker: 'gitlab', issueId: '12', displayId: '#12', repository: 'group/sub/project',
      url: 'https://git.example.com/group/sub/project/-/issues/12',
    });
  });

  it('reads an issue under a path prefix, leaving the prefix out of the project path the API is asked for', () => {
    expect(parseIssueLink('https://corp.example.com/gitlab/group/project/-/issues/3', servers)).toEqual({
      tracker: 'gitlab', issueId: '3', displayId: '#3', repository: 'group/project',
      url: 'https://corp.example.com/gitlab/group/project/-/issues/3',
    });
  });

  it('keeps a port, and drops the saved site trailing slash', () => {
    expect(parseIssueLink('https://code.example.com:8443/group/project/-/work_items/4', servers)?.url)
      .toBe('https://code.example.com:8443/group/project/-/issues/4');
    // The same host on another port is another server.
    expect(parseIssueLink('https://code.example.com/group/project/-/issues/4', servers)).toBeNull();
  });

  it('picks the longest saved base when two match, whichever was saved first', () => {
    const bases = ['https://corp.example.com', 'https://corp.example.com/gitlab'];
    for (const saved of [bases, [...bases].reverse()]) {
      const nested: IssueLinkServers = { gitlab: new Set(saved) };
      expect(parseIssueLink('https://corp.example.com/gitlab/group/project/-/issues/3', nested)).toMatchObject({
        repository: 'group/project', url: 'https://corp.example.com/gitlab/group/project/-/issues/3',
      });
      expect(parseIssueLink('https://corp.example.com/group/project/-/issues/3', nested)).toMatchObject({
        repository: 'group/project', url: 'https://corp.example.com/group/project/-/issues/3',
      });
    }
  });

  it('reads a merge request and the older form without the - segment', () => {
    expect(parseIssueLink('https://corp.example.com/gitlab/group/project/-/merge_requests/7/diffs', servers, { pullRequests: true })).toEqual({
      tracker: 'gitlab', issueId: '7', displayId: '!7', repository: 'group/project',
      url: 'https://corp.example.com/gitlab/group/project/-/merge_requests/7', pullRequest: true,
    });
    expect(parseIssueLink('https://git.example.com/group/project/issues/12', servers)?.url)
      .toBe('https://git.example.com/group/project/-/issues/12');
  });

  it('stores a link as the saved site spells it, so the lookup finds that sign-in', () => {
    expect(parseIssueLink('http://CORP.example.com/GitLab/group/project/-/issues/3', servers)?.url)
      .toBe('https://corp.example.com/gitlab/group/project/-/issues/3');
  });

  it('parses every stored form back to itself, so Save keeps it', () => {
    for (const link of [
      'https://git.example.com/group/sub/project/-/issues/12',
      'https://corp.example.com/gitlab/group/project/-/issues/3',
      'https://code.example.com:8443/group/project/-/issues/4',
      'https://corp.example.com/gitlab/group/project/-/merge_requests/7',
    ]) {
      const parsed = parseIssueLink(link, servers, { pullRequests: true });
      expect(parsed?.url).toBe(link);
      expect(parseIssueLink(parsed?.url ?? '', servers, { pullRequests: true })).toEqual(parsed);
    }
  });

  it('refuses the same links when the server is not connected, and leaves gitlab.com as it was', () => {
    expect(parseIssueReference('https://corp.example.com/gitlab/group/project/-/issues/3', NO_CONNECTED_SERVERS))
      .toEqual({ kind: 'refused', reason: 'not-an-issue' });
    expect(parseIssueLink('https://gitlab.com/group/project/-/issues/12', servers)?.url)
      .toBe('https://gitlab.com/group/project/-/issues/12');
  });

  it('skips a saved site that is not a URL and still matches a good one beside it', () => {
    const mixed: IssueLinkServers = { gitlab: new Set(['not a url', 'https://corp.example.com/gitlab']) };
    expect(parseIssueLink('https://corp.example.com/gitlab/group/project/-/issues/3', mixed)).toMatchObject({
      repository: 'group/project', url: 'https://corp.example.com/gitlab/group/project/-/issues/3',
    });
    const onlyBad: IssueLinkServers = { gitlab: new Set(['not a url']) };
    expect(parseIssueLink('https://corp.example.com/gitlab/group/project/-/issues/3', onlyBad)).toBeNull();
  });

  it('trims whitespace around a saved site', () => {
    const padded: IssueLinkServers = { gitlab: new Set(['  https://corp.example.com/gitlab/  ']) };
    expect(parseIssueLink('https://corp.example.com/gitlab/group/project/-/issues/3', padded)?.url)
      .toBe('https://corp.example.com/gitlab/group/project/-/issues/3');
  });

  it('matches a prefix by whole path segment, not by string prefix', () => {
    const shorter: IssueLinkServers = { gitlab: new Set(['https://corp.example.com/git']) };
    expect(parseIssueLink('https://corp.example.com/gitlab/group/project/-/issues/3', shorter)).toBeNull();
  });

  it('refuses a link whose path is shorter than the saved prefix', () => {
    const deep: IssueLinkServers = { gitlab: new Set(['https://corp.example.com/a/b']) };
    expect(parseIssueLink('https://corp.example.com/a', deep)).toBeNull();
    expect(parseIssueReference('https://corp.example.com/a/group', deep)).toEqual({ kind: 'refused', reason: 'not-an-issue' });
  });

  it('matches a saved http site against an https link and stores the saved spelling', () => {
    const plain: IssueLinkServers = { gitlab: new Set(['http://corp.example.com/gitlab']) };
    expect(parseIssueLink('https://corp.example.com/gitlab/group/project/-/issues/3', plain)?.url)
      .toBe('http://corp.example.com/gitlab/group/project/-/issues/3');
  });

  it('reads a connected server whose name has github in it as GitLab', () => {
    const named: IssueLinkServers = { gitlab: new Set(['https://github-mirror.example.com']) };
    expect(parseIssueLink('https://github-mirror.example.com/group/project/-/issues/5', named)).toMatchObject({
      tracker: 'gitlab', repository: 'group/project',
    });
  });

  it('tells its merge request from an issue, and matches the task own merge request in the host spelling', () => {
    const own = 'https://corp.example.com/gitlab/Group/Project/-/merge_requests/7';
    expect(isPullRequestLink('https://corp.example.com/gitlab/group/project/-/merge_requests/7', servers)).toBe(true);
    expect(isPullRequestLink('https://corp.example.com/gitlab/group/project/-/issues/7', servers)).toBe(false);
    expect(isSamePullRequest('https://corp.example.com/gitlab/group/project/-/merge_requests/7/diffs', own, servers)).toBe(true);
    expect(isSamePullRequest('https://corp.example.com/gitlab/group/project/-/merge_requests/8', own, servers)).toBe(false);
  });
});
