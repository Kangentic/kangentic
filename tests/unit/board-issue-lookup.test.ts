/**
 * `getIssue` on the Jira, Linear and GitLab adapters (#1317): the title a task's
 * issue link shows. What a user loses without each case: a found issue that
 * shows no title; a deleted issue that keeps a stale title forever; and, worst,
 * an outage, a rate limit or a missing sign-in read as "not found", which would
 * mark a live issue as gone. A link for a site with no saved sign-in must not
 * send anything, since no credential there can read it.
 *
 * Each provider is stubbed the way its neighboring tests stub it: Jira and
 * GitLab through the adapter's injected `fetchImpl`, Linear through the global
 * `fetch` its client calls. Bodies follow each provider's published REST or
 * GraphQL shapes, with generic sample data.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { JiraSiteCredential } from '../../src/main/boards/adapters/jira/credential-store';
import type { LinearCredential } from '../../src/main/boards/adapters/linear/credential-store';
import type { GitLabCredential } from '../../src/main/boards/adapters/gitlab/credential-store';
import type { IssueLookupResult } from '../../src/main/boards/shared/types';
import { parseIssueLink, type ParsedIssueLink } from '../../src/shared/issue-links/issue-reference';

vi.mock('electron', () => ({ app: { isReady: () => true }, safeStorage: {}, ipcMain: { handle: vi.fn() } }));

vi.mock('../../src/main/boards/adapters/jira/credential-store', () => ({
  loadJiraCredentials: async () => ({}),
  saveJiraCredential: async () => {},
}));

const linearStore = vi.hoisted(() => ({
  loadLinearCredential: vi.fn<() => Promise<LinearCredential | null>>(async () => null),
  saveLinearCredential: vi.fn<(credential: LinearCredential) => Promise<void>>(async () => {}),
  clearLinearCredential: vi.fn<() => void>(),
}));
vi.mock('../../src/main/boards/adapters/linear/credential-store', () => linearStore);

const { JiraAdapter } = await import('../../src/main/boards/adapters/jira/adapter');
const { LinearAdapter } = await import('../../src/main/boards/adapters/linear/adapter');
const { LinearClient, resetLinearRefreshForTests } = await import('../../src/main/boards/adapters/linear/client');
const { GitLabAdapter } = await import('../../src/main/boards/adapters/gitlab/adapter');
const { clearGitLabRenewals } = await import('../../src/main/boards/adapters/gitlab/fresh-credential');
const { AzureDevOpsAdapter } = await import('../../src/main/boards/adapters/azure-devops/adapter');
const { GitHubIssuesAdapter } = await import('../../src/main/boards/adapters/github-issues/adapter');
type AzureDevOpsImporter = import('../../src/main/boards/adapters/azure-devops/client').AzureDevOpsImporter;
type GitHubImporter = import('../../src/main/boards/adapters/github-common').GitHubImporter;

const UNAVAILABLE: IssueLookupResult = { status: 'unavailable' };
const NOT_FOUND: IssueLookupResult = { status: 'not-found' };

interface StubAnswer { status?: number; body?: unknown }

function jsonResponse(answer: StubAnswer): Response {
  return new Response(JSON.stringify(answer.body ?? {}), {
    status: answer.status ?? 200,
    headers: { 'content-type': 'application/json' },
  });
}

/** A fetch that answers every call from `route` and records each URL it was asked for. */
function stubFetch(route: (url: URL) => StubAnswer) {
  const urls: URL[] = [];
  const fetchImpl = vi.fn(async (input: string | URL | Request) => {
    const url = new URL(String(input));
    urls.push(url);
    return jsonResponse(route(url));
  });
  return { fetchImpl: fetchImpl as unknown as typeof fetch, urls, fetchSpy: fetchImpl };
}

/** What Node's fetch throws when the connection is refused. */
function connectionRefused(): TypeError {
  return new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
}

/** A lookup whose client retries, run out on fake timers so its backoff does not wait in real time. */
async function settleWithBackoff(lookup: Promise<IssueLookupResult>): Promise<IssueLookupResult> {
  await vi.runAllTimersAsync();
  return lookup;
}

/** The self-managed GitLab the tests connect, under a path prefix. */
const PREFIXED_GITLAB = 'https://corp.example.com/gitlab';

function linkFor(url: string): ParsedIssueLink {
  const link = parseIssueLink(url, { gitlab: new Set([PREFIXED_GITLAB]) }, { pullRequests: true });
  if (!link) throw new Error(`not an issue link: ${url}`);
  return link;
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Jira getIssue', () => {
  const SITE = 'https://acme.atlassian.net';
  const LINK = linkFor(`${SITE}/browse/PROJ-4`);
  const CREDENTIAL: JiraSiteCredential = {
    site: SITE,
    deployment: 'cloud',
    method: 'api-token',
    email: 'dev@example.com',
    secret: 'token-value',
    account: 'dev@example.com',
    savedAt: '2026-11-17T00:00:00.000Z',
  };

  function adapterWith(credentials: Record<string, JiraSiteCredential>, route: (url: URL) => StubAnswer) {
    const stub = stubFetch(route);
    return { adapter: new JiraAdapter({ loadCredentials: async () => credentials, fetchImpl: stub.fetchImpl }), ...stub };
  }

  it('finds the summary with the sign-in saved for the link\'s site', async () => {
    const { adapter, urls } = adapterWith({ [SITE]: CREDENTIAL }, () => ({ body: { key: 'PROJ-4', fields: { summary: 'Retry webhook delivery' } } }));
    expect(await adapter.getIssue(LINK)).toEqual({ status: 'found', title: 'Retry webhook delivery' });
    expect(urls[0].toString()).toBe(`${SITE}/rest/api/3/issue/PROJ-4?fields=summary`);
  });

  it('is not-found when Jira answers 404', async () => {
    const { adapter } = adapterWith({ [SITE]: CREDENTIAL }, () => ({
      status: 404, body: { errorMessages: ['Issue does not exist or you do not have permission to see it.'] },
    }));
    expect(await adapter.getIssue(LINK)).toEqual(NOT_FOUND);
  });

  it('is unavailable with no sign-in for the link\'s site, and asks nothing', async () => {
    const { adapter, fetchSpy } = adapterWith({ 'https://other.atlassian.net': { ...CREDENTIAL, site: 'https://other.atlassian.net' } }, () => ({}));
    expect(await adapter.getIssue(LINK)).toEqual(UNAVAILABLE);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('is unavailable when Jira keeps answering 503', async () => {
    vi.useFakeTimers();
    const { adapter, fetchSpy } = adapterWith({ [SITE]: CREDENTIAL }, () => ({ status: 503, body: {} }));
    expect(await settleWithBackoff(adapter.getIssue(LINK))).toEqual(UNAVAILABLE);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('is unavailable when Jira refuses the saved token', async () => {
    const { adapter } = adapterWith({ [SITE]: CREDENTIAL }, () => ({ status: 401, body: {} }));
    expect(await adapter.getIssue(LINK)).toEqual(UNAVAILABLE);
  });

  it('is unavailable when a 200 is a sign-in page and not JSON', async () => {
    // A raw Response: `stubFetch` would encode the page as a JSON string.
    const adapter = new JiraAdapter({
      loadCredentials: async () => ({ [SITE]: CREDENTIAL }),
      fetchImpl: (async () => new Response('<html><body>Sign in</body></html>', { status: 200 })) as typeof fetch,
    });
    expect(await adapter.getIssue(LINK)).toEqual(UNAVAILABLE);
  });

  it('is unavailable when the network fails', async () => {
    const adapter = new JiraAdapter({
      loadCredentials: async () => ({ [SITE]: CREDENTIAL }),
      fetchImpl: (async () => { throw connectionRefused(); }) as typeof fetch,
    });
    expect(await adapter.getIssue(LINK)).toEqual(UNAVAILABLE);
  });

  it('throws an answer it cannot read, so the caller reports it', async () => {
    const { adapter } = adapterWith({ [SITE]: CREDENTIAL }, () => ({ body: { key: 'PROJ-4', fields: {} } }));
    await expect(adapter.getIssue(LINK)).rejects.toThrow('no summary');
  });

  it('is unavailable for another tracker\'s link', async () => {
    const { adapter, fetchSpy } = adapterWith({ [SITE]: CREDENTIAL }, () => ({}));
    expect(await adapter.getIssue(linkFor('https://linear.app/acme/issue/ENG-12'))).toEqual(UNAVAILABLE);
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe('Linear getIssue', () => {
  const LINK = linkFor('https://linear.app/acme/issue/eng-12/retry-webhooks');
  const CREDENTIAL: LinearCredential = {
    kind: 'api_key', apiKey: 'lin_api_test', userName: 'dana', organizationUrlKey: 'acme', savedAt: '2026-11-17T00:00:00.000Z',
  };

  let fetchSpy: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    resetLinearRefreshForTests();
    linearStore.loadLinearCredential.mockReset();
    linearStore.clearLinearCredential.mockReset();
    fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
  });

  function adapterWith(credential: LinearCredential) {
    return new LinearAdapter(new LinearClient(credential));
  }

  it('finds the title by the link\'s identifier', async () => {
    fetchSpy.mockImplementation(async () => jsonResponse({ body: { data: { issue: { title: 'Retry webhook delivery' } } } }));
    expect(await adapterWith(CREDENTIAL).getIssue(LINK)).toEqual({ status: 'found', title: 'Retry webhook delivery' });
    const request = JSON.parse(String((fetchSpy.mock.calls[0][1] as RequestInit).body)) as { variables: { id: string } };
    expect(request.variables.id).toBe('ENG-12');
  });

  it('is not-found when Linear answers that no such issue exists', async () => {
    fetchSpy.mockImplementation(async () => jsonResponse({
      body: { data: null, errors: [{ message: 'Entity not found: Issue', extensions: { code: 'INVALID_INPUT' } }] },
    }));
    expect(await adapterWith(CREDENTIAL).getIssue(LINK)).toEqual(NOT_FOUND);
  });

  it('is unavailable when the sign-in is for another workspace, and asks nothing', async () => {
    expect(await adapterWith({ ...CREDENTIAL, organizationUrlKey: 'other' }).getIssue(LINK)).toEqual(UNAVAILABLE);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('is unavailable when Linear keeps answering 503', async () => {
    vi.useFakeTimers();
    fetchSpy.mockImplementation(async () => jsonResponse({ status: 503, body: {} }));
    expect(await settleWithBackoff(adapterWith(CREDENTIAL).getIssue(LINK))).toEqual(UNAVAILABLE);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('is unavailable when Linear refuses the key', async () => {
    fetchSpy.mockImplementation(async () => jsonResponse({
      body: { errors: [{ message: 'Authentication required, not authenticated', extensions: { code: 'AUTHENTICATION_ERROR' } }] },
    }));
    expect(await adapterWith(CREDENTIAL).getIssue(LINK)).toEqual(UNAVAILABLE);
  });

  it('is unavailable when the network fails', async () => {
    fetchSpy.mockRejectedValue(connectionRefused());
    expect(await adapterWith(CREDENTIAL).getIssue(LINK)).toEqual(UNAVAILABLE);
  });

  it('throws a GraphQL error about the query itself, so the caller reports it', async () => {
    fetchSpy.mockImplementation(async () => jsonResponse({
      status: 400,
      body: { errors: [{ message: 'Cannot query field "titel" on type "Issue".', extensions: { code: 'GRAPHQL_VALIDATION_FAILED' } }] },
    }));
    await expect(adapterWith(CREDENTIAL).getIssue(LINK)).rejects.toThrow('Cannot query field');
  });
});

describe('GitLab getIssue', () => {
  const LINK = linkFor('https://gitlab.com/acme/platform/web/-/issues/12');
  const CREDENTIAL: GitLabCredential = {
    site: 'https://gitlab.com', method: 'token', secret: 'glpat-com', account: 'dev', savedAt: '2026-11-17T00:00:00.000Z',
  };
  const SELF_MANAGED: GitLabCredential = { ...CREDENTIAL, site: 'https://git.example.com', secret: 'glpat-self' };

  beforeEach(() => {
    clearGitLabRenewals();
  });

  function adapterWith(credentials: Record<string, GitLabCredential>, route: (url: URL) => StubAnswer) {
    const stub = stubFetch(route);
    const adapter = new GitLabAdapter({ loadCredentials: async () => credentials, saveCredential: async () => {}, fetchImpl: stub.fetchImpl });
    return { adapter, ...stub };
  }

  it('finds the title by the project path and iid', async () => {
    const { adapter, urls } = adapterWith({ [CREDENTIAL.site]: CREDENTIAL }, () => ({ body: { iid: 12, title: 'Retry webhook delivery' } }));
    expect(await adapter.getIssue(LINK)).toEqual({ status: 'found', title: 'Retry webhook delivery' });
    expect(urls[0].pathname).toBe('/api/v4/projects/acme%2Fplatform%2Fweb/issues/12');
  });

  it('is not-found when GitLab answers 404', async () => {
    const { adapter } = adapterWith({ [CREDENTIAL.site]: CREDENTIAL }, () => ({ status: 404, body: { message: '404 Not found' } }));
    expect(await adapter.getIssue(LINK)).toEqual(NOT_FOUND);
  });

  it('is unavailable with no sign-in for gitlab.com, and asks nothing', async () => {
    const { adapter, fetchSpy } = adapterWith({ [SELF_MANAGED.site]: SELF_MANAGED }, () => ({}));
    expect(await adapter.getIssue(LINK)).toEqual(UNAVAILABLE);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('is unavailable when GitLab keeps answering 503', async () => {
    vi.useFakeTimers();
    const { adapter, fetchSpy } = adapterWith({ [CREDENTIAL.site]: CREDENTIAL }, () => ({ status: 503, body: {} }));
    expect(await settleWithBackoff(adapter.getIssue(LINK))).toEqual(UNAVAILABLE);
    expect(fetchSpy).toHaveBeenCalledTimes(3);
  });

  it('is unavailable when GitLab refuses the token', async () => {
    const { adapter } = adapterWith({ [CREDENTIAL.site]: CREDENTIAL }, () => ({ status: 401, body: { message: '401 Unauthorized' } }));
    expect(await adapter.getIssue(LINK)).toEqual(UNAVAILABLE);
  });

  it('is unavailable when the network fails', async () => {
    const adapter = new GitLabAdapter({
      loadCredentials: async () => ({ [CREDENTIAL.site]: CREDENTIAL }),
      saveCredential: async () => {},
      fetchImpl: (async () => { throw connectionRefused(); }) as typeof fetch,
    });
    expect(await adapter.getIssue(LINK)).toEqual(UNAVAILABLE);
  });

  // #1369: a merge request linked as an issue has its own iid space, so it is
  // read from the merge_requests route, never the issues route.
  it('reads a merge request link\'s title from the merge_requests route', async () => {
    const mergeRequestLink = linkFor('https://gitlab.com/acme/platform/web/-/merge_requests/3');
    expect(mergeRequestLink.pullRequest).toBe(true);
    const { adapter, urls } = adapterWith({ [CREDENTIAL.site]: CREDENTIAL }, () => ({ body: { iid: 3, title: 'Add the release job' } }));
    expect(await adapter.getIssue(mergeRequestLink)).toEqual({ status: 'found', title: 'Add the release job' });
    expect(urls[0].pathname).toBe('/api/v4/projects/acme%2Fplatform%2Fweb/merge_requests/3');
  });

  it('reads a self-managed issue under a path prefix with that server\'s sign-in, asking for the path without the prefix', async () => {
    const prefixed: GitLabCredential = { ...CREDENTIAL, site: PREFIXED_GITLAB, secret: 'glpat-prefixed' };
    const { adapter, urls, fetchSpy } = adapterWith(
      { [CREDENTIAL.site]: CREDENTIAL, [prefixed.site]: prefixed },
      () => ({ body: { iid: 3, title: 'Fix the login' } }),
    );
    expect(await adapter.getIssue(linkFor(`${PREFIXED_GITLAB}/group/project/-/issues/3`))).toEqual({ status: 'found', title: 'Fix the login' });
    expect(urls[0].toString()).toBe(`${PREFIXED_GITLAB}/api/v4/projects/group%2Fproject/issues/3`);
    const headers = new Headers((fetchSpy.mock.calls[0] as unknown as [string, RequestInit])[1].headers);
    expect(headers.get('PRIVATE-TOKEN') ?? headers.get('Authorization')).toContain('glpat-prefixed');
  });

  it('is not-found when GitLab answers 404 for a merge request link', async () => {
    const { adapter } = adapterWith({ [CREDENTIAL.site]: CREDENTIAL }, () => ({ status: 404, body: { message: '404 Not found' } }));
    expect(await adapter.getIssue(linkFor('https://gitlab.com/acme/platform/web/-/merge_requests/3'))).toEqual(NOT_FOUND);
  });
});

describe('Azure DevOps getIssue for a pull request link', () => {
  function adapterWithStub() {
    const viewPullRequestTitle = vi.fn(async (_organization: string, _id: string): Promise<string | null> => 'Fix the login redirect');
    const viewWorkItemTitle = vi.fn(async (_organization: string, _id: string): Promise<string | null> => 'A work item');
    const adapter = new AzureDevOpsAdapter({ viewPullRequestTitle, viewWorkItemTitle } as unknown as AzureDevOpsImporter);
    return { adapter, viewPullRequestTitle, viewWorkItemTitle };
  }

  it('reads the pull request title in the link\'s organization, not the work item', async () => {
    const link = linkFor('https://dev.azure.com/acme/web/_git/api/pullrequest/5');
    expect(link.pullRequest).toBe(true);
    const { adapter, viewPullRequestTitle, viewWorkItemTitle } = adapterWithStub();
    expect(await adapter.getIssue(link)).toEqual({ status: 'found', title: 'Fix the login redirect' });
    expect(viewPullRequestTitle).toHaveBeenCalledWith('acme', '5');
    expect(viewWorkItemTitle).not.toHaveBeenCalled();
  });

  it('keeps reading a work item link as a work item', async () => {
    const link = linkFor('https://dev.azure.com/acme/web/_workitems/edit/42');
    const { adapter, viewPullRequestTitle, viewWorkItemTitle } = adapterWithStub();
    expect(await adapter.getIssue(link)).toEqual({ status: 'found', title: 'A work item' });
    expect(viewWorkItemTitle).toHaveBeenCalledWith('acme', '42');
    expect(viewPullRequestTitle).not.toHaveBeenCalled();
  });
});

describe('GitHub getIssue for a pull request link', () => {
  it('reads it with the same issue view a GitHub issue gets, by the link\'s repository and number', async () => {
    const link = linkFor('https://github.com/acme/web/pull/7');
    expect(link.pullRequest).toBe(true);
    const viewIssue = vi.fn(async (_repository: string, _id: string) => ({ title: 'Speed up the build' }));
    const adapter = new GitHubIssuesAdapter({ viewIssue } as unknown as GitHubImporter);
    expect(await adapter.getIssue(link)).toEqual({ status: 'found', title: 'Speed up the build' });
    expect(viewIssue).toHaveBeenCalledWith('acme/web', '7');
  });
});
