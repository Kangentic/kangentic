import { describe, it, expect, vi } from 'vitest';
import { NO_CONNECTED_SERVERS, type IssueLinkServers, type ParsedIssueLink } from '../../src/shared/issue-links/issue-reference';
import type { TaskIssueLink } from '../../src/shared/types';

/** A self-managed GitLab under a path prefix, connected in Backlog > Import. */
const SELF_MANAGED: IssueLinkServers = { gitlab: new Set(['https://corp.example.com/gitlab']) };

const readyIssueLinkServersMock = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/issue-links/issue-link-servers', () => ({
  readyIssueLinkServers: readyIssueLinkServersMock,
  issueLinkServers: () => ({ gitlab: new Set<string>() }),
}));

const {
  canonicalIssueLinks,
  ISSUE_LINK_REFUSAL_MESSAGES,
  ISSUE_LINK_TITLE_MAX_LENGTH,
  issueLinkRemovals,
  lookUpIssue,
  resolveIssueLink,
} = await import('../../src/main/issue-links/resolve-issue-link');

const GITHUB_URL = 'https://github.com/acme/web/issues/12';

const remoteLink: ParsedIssueLink = {
  tracker: 'github', issueId: '12', displayId: '#12', repository: 'acme/web', url: GITHUB_URL,
};

describe('resolveIssueLink', () => {
  it('reads a self-managed link through the servers connected once the sign-ins are read, when none are passed', async () => {
    readyIssueLinkServersMock.mockResolvedValue(SELF_MANAGED);
    const url = 'https://corp.example.com/gitlab/group/project/-/issues/3';
    const lookUp = vi.fn().mockResolvedValue({ status: 'found', title: 'Fix the login' });

    const result = await resolveIssueLink(url, '/project', { lookUp });

    expect(readyIssueLinkServersMock).toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, link: { url, tracker: 'gitlab', repository: 'group/project', title: 'Fix the login' } });
  });

  it('returns the link with the tracker\'s title when the issue is found', async () => {
    const lookUp = vi.fn().mockResolvedValue({ status: 'found', title: 'Crash on save' });
    const result = await resolveIssueLink(GITHUB_URL, '/project', { lookUp });
    expect(result).toEqual({
      ok: true,
      link: {
        url: GITHUB_URL, tracker: 'github', issue_id: '12', display_id: '#12',
        repository: 'acme/web', title: 'Crash on save',
      },
    });
    expect(lookUp).toHaveBeenCalledWith(expect.objectContaining({ url: GITHUB_URL }));
  });

  it('refuses with not-found when the tracker says the issue does not exist', async () => {
    const lookUp = vi.fn().mockResolvedValue({ status: 'not-found' });
    const result = await resolveIssueLink(GITHUB_URL, '/project', { lookUp });
    expect(result).toEqual({ ok: false, refusal: 'not-found', message: ISSUE_LINK_REFUSAL_MESSAGES['not-found'] });
  });

  it('still links, with no title, when the tracker cannot be asked', async () => {
    const lookUp = vi.fn().mockResolvedValue({ status: 'unavailable' });
    const result = await resolveIssueLink(GITHUB_URL, '/project', { lookUp });
    expect(result).toMatchObject({ ok: true, link: { url: GITHUB_URL, title: null } });
  });

  it('resolves #n against the project remote before looking the issue up', async () => {
    const readRemoteLink = vi.fn().mockResolvedValue(remoteLink);
    const lookUp = vi.fn().mockResolvedValue({ status: 'found', title: 'From remote' });
    const result = await resolveIssueLink('#12', '/project', { readRemoteLink, lookUp });
    expect(readRemoteLink).toHaveBeenCalledWith('/project', '12');
    expect(lookUp).toHaveBeenCalledWith(remoteLink);
    expect(result).toMatchObject({ ok: true, link: { url: GITHUB_URL, display_id: '#12', title: 'From remote' } });
  });

  it('refuses #n with no-remote and never looks anything up', async () => {
    const readRemoteLink = vi.fn().mockResolvedValue(null);
    const lookUp = vi.fn();
    const result = await resolveIssueLink('#12', '/project', { readRemoteLink, lookUp });
    expect(result).toEqual({ ok: false, refusal: 'no-remote', message: ISSUE_LINK_REFUSAL_MESSAGES['no-remote'] });
    expect(lookUp).not.toHaveBeenCalled();
  });

  it('links a pull request that is not the task own, looking its title up like an issue (#1369)', async () => {
    const lookUp = vi.fn().mockResolvedValue({ status: 'found', title: 'New package: Kangentic.Kangentic version 0.55.0' });
    const url = 'https://github.com/microsoft/winget-pkgs/pull/474339';
    const result = await resolveIssueLink(url, '/project', { lookUp }, { ownPullRequestUrl: 'https://github.com/acme/web/pull/9' });
    expect(result).toEqual({
      ok: true,
      link: {
        url, tracker: 'github', issue_id: '474339', display_id: '#474339',
        repository: 'microsoft/winget-pkgs', title: 'New package: Kangentic.Kangentic version 0.55.0',
      },
    });
    expect(lookUp).toHaveBeenCalledWith(expect.objectContaining({ url, pullRequest: true }));
  });

  it('refuses the task own pull request, in the host spelling, and never looks anything up', async () => {
    const lookUp = vi.fn();
    const result = await resolveIssueLink(
      'https://github.com/acme/web/pull/9/files', '/project', { lookUp }, { ownPullRequestUrl: 'https://github.com/Acme/Web/pull/9' },
    );
    expect(result).toEqual({ ok: false, refusal: 'own-pull-request', message: ISSUE_LINK_REFUSAL_MESSAGES['own-pull-request'] });
    expect(lookUp).not.toHaveBeenCalled();
  });

  it('links a Bitbucket pull request and refuses the task own one', async () => {
    const lookUp = vi.fn().mockResolvedValue({ status: 'found', title: 'Add retry to the importer' });
    const ownPullRequestUrl = 'https://bitbucket.org/Acme/Web/pull-requests/7';
    const related = await resolveIssueLink('https://bitbucket.org/acme/api/pull-requests/3', '/project', { lookUp }, { ownPullRequestUrl });
    expect(related).toEqual({
      ok: true,
      link: {
        url: 'https://bitbucket.org/acme/api/pull-requests/3', tracker: 'bitbucket', issue_id: '3', display_id: '#3',
        repository: 'acme/api', title: 'Add retry to the importer',
      },
    });
    const own = await resolveIssueLink('https://bitbucket.org/acme/web/pull-requests/7/diff', '/project', { lookUp }, { ownPullRequestUrl });
    expect(own).toMatchObject({ ok: false, refusal: 'own-pull-request' });
    expect(lookUp).toHaveBeenCalledTimes(1);
  });

  it('asks the Bitbucket board adapter for a Bitbucket link', async () => {
    const getIssue = vi.fn().mockResolvedValue({ status: 'found', title: 'From Bitbucket' });
    const adapterFor = vi.fn().mockReturnValue({ getIssue });
    const link: ParsedIssueLink = {
      tracker: 'bitbucket', issueId: '3', displayId: '#3', repository: 'acme/api',
      url: 'https://bitbucket.org/acme/api/pull-requests/3', pullRequest: true,
    };
    expect(await lookUpIssue(link, adapterFor)).toEqual({ status: 'found', title: 'From Bitbucket' });
    expect(adapterFor).toHaveBeenCalledWith('bitbucket');
  });

  it('refuses empty and non-issue text with their own refusals', async () => {
    const lookUp = vi.fn();
    expect(await resolveIssueLink('  ', '/project', { lookUp })).toMatchObject({ ok: false, refusal: 'empty' });
    expect(await resolveIssueLink('https://example.com/x', '/project', { lookUp })).toMatchObject({ ok: false, refusal: 'not-an-issue' });
    expect(lookUp).not.toHaveBeenCalled();
  });

  it('links an issue on a connected self-managed GitLab, asking for the project path without the prefix', async () => {
    const lookUp = vi.fn().mockResolvedValue({ status: 'found', title: 'Fix the login' });
    const url = 'https://corp.example.com/gitlab/group/project/-/issues/3';
    const result = await resolveIssueLink(url, '/project', { lookUp, servers: SELF_MANAGED });
    expect(result).toEqual({
      ok: true,
      link: { url, tracker: 'gitlab', issue_id: '3', display_id: '#3', repository: 'group/project', title: 'Fix the login' },
    });
    // Not connected: refused as before.
    expect(await resolveIssueLink(url, '/project', { lookUp, servers: NO_CONNECTED_SERVERS }))
      .toMatchObject({ ok: false, refusal: 'not-an-issue' });
  });

  it('refuses the task own self-managed merge request, in the host spelling', async () => {
    const lookUp = vi.fn();
    const result = await resolveIssueLink(
      'https://corp.example.com/gitlab/group/project/-/merge_requests/7/diffs', '/project',
      { lookUp, servers: SELF_MANAGED },
      { ownPullRequestUrl: 'https://corp.example.com/gitlab/Group/Project/-/merge_requests/7' },
    );
    expect(result).toMatchObject({ ok: false, refusal: 'own-pull-request' });
    expect(lookUp).not.toHaveBeenCalled();
  });

  it('refuses #n with no-remote when the project has no path', async () => {
    const lookUp = vi.fn();
    // No readRemoteLink injected: the real reader must answer null for a null path.
    const result = await resolveIssueLink('#3', null, { lookUp });
    expect(result).toMatchObject({ ok: false, refusal: 'no-remote' });
  });
});

describe('canonicalIssueLinks', () => {
  function stored(url: string, title: string | null, overrides: Partial<TaskIssueLink> = {}): TaskIssueLink {
    return { url, tracker: 'github', issue_id: 'x', display_id: 'x', repository: null, title, ...overrides };
  }

  it('re-reads each link from its own url, so the ids are the ones the url names', () => {
    const [link] = canonicalIssueLinks([stored('https://github.com/acme/web/issues/5/', 'Kept')], NO_CONNECTED_SERVERS);
    expect(link).toEqual({
      url: 'https://github.com/acme/web/issues/5', tracker: 'github', issue_id: '5',
      display_id: '#5', repository: 'acme/web', title: 'Kept',
    });
  });

  it('overrides a tracker the url does not name', () => {
    const [link] = canonicalIssueLinks([stored('https://linear.app/acme/issue/ENG-1', null, { tracker: 'github' })], NO_CONNECTED_SERVERS);
    expect(link.tracker).toBe('linear');
  });

  it('drops a link whose url Kangentic cannot parse and keeps the rest in order', () => {
    const links = canonicalIssueLinks([
      stored('https://github.com/acme/web/issues/1', null),
      stored('not a url', 'Orphan'),
      stored('https://github.com/acme/web/pull/2', null),
      stored('https://gitlab.com/group/project/-/merge_requests/4', null),
      stored('https://github.com/acme/web/issues/3', null),
    ], NO_CONNECTED_SERVERS);
    // A pull request link survives Save (#1369).
    expect(links.map((link) => link.display_id)).toEqual(['#1', '#2', '!4', '#3']);
  });

  it('turns a blank title into null', () => {
    const [link] = canonicalIssueLinks([stored('https://github.com/acme/web/issues/1', '   ')], NO_CONNECTED_SERVERS);
    expect(link.title).toBeNull();
  });

  it('drops entries that are not objects or have no string url, keeping the valid one', () => {
    const links = canonicalIssueLinks([
      null,
      undefined,
      'https://github.com/acme/web/issues/1',
      42,
      {},
      { url: 7 },
      { url: null, title: 'No url' },
      { url: 'https://github.com/acme/web/issues/4', title: 'Kept' },
    ], NO_CONNECTED_SERVERS);
    expect(links.map((link) => link.display_id)).toEqual(['#4']);
  });

  it('cuts a title over the limit to ISSUE_LINK_TITLE_MAX_LENGTH and keeps one at the limit', () => {
    const [cut, exact] = canonicalIssueLinks([
      stored('https://github.com/acme/web/issues/1', 'x'.repeat(ISSUE_LINK_TITLE_MAX_LENGTH + 100)),
      stored('https://github.com/acme/web/issues/2', 'y'.repeat(ISSUE_LINK_TITLE_MAX_LENGTH)),
    ], NO_CONNECTED_SERVERS);
    expect(cut.title).toHaveLength(ISSUE_LINK_TITLE_MAX_LENGTH);
    expect(exact.title).toBe('y'.repeat(ISSUE_LINK_TITLE_MAX_LENGTH));
  });

  it('keeps a self-managed GitLab link only while its server is connected', () => {
    const url = 'https://corp.example.com/gitlab/group/project/-/issues/3';
    expect(canonicalIssueLinks([stored(url, 'Fix the login')], SELF_MANAGED)).toEqual([{
      url, tracker: 'gitlab', issue_id: '3', display_id: '#3', repository: 'group/project', title: 'Fix the login',
    }]);
    expect(canonicalIssueLinks([stored(url, 'Fix the login')], NO_CONNECTED_SERVERS)).toEqual([]);
  });

  it('turns a title that is not a string into null', () => {
    const [link] = canonicalIssueLinks([{ url: 'https://github.com/acme/web/issues/1', title: 12 }], NO_CONNECTED_SERVERS);
    expect(link.title).toBeNull();
  });
});

describe('issueLinkRemovals', () => {
  it('keeps only the strings of a list', () => {
    expect(issueLinkRemovals([GITHUB_URL, 3, null, { url: GITHUB_URL }, '#4'])).toEqual([GITHUB_URL, '#4']);
  });

  it('answers an empty list for anything that is not an array', () => {
    expect(issueLinkRemovals(undefined)).toEqual([]);
    expect(issueLinkRemovals(null)).toEqual([]);
    expect(issueLinkRemovals(GITHUB_URL)).toEqual([]);
    expect(issueLinkRemovals({ 0: GITHUB_URL, length: 1 })).toEqual([]);
  });
});
