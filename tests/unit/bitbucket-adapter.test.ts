/**
 * The Bitbucket board adapter end to end over a fake server: which pasted links
 * open Connect and which are refused, how a source is checked and named before
 * it is saved, a page of open pull requests from each host with its mapped
 * fields, and the keep-alive pass over saved browser sign-ins. Shapes are the
 * ones Bitbucket Cloud and Data Center list pull requests in.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BitbucketAdapter } from '../../src/main/boards/adapters/bitbucket/adapter';
import { clearBitbucketProbeCache } from '../../src/main/boards/adapters/bitbucket/instance';
import { clearBitbucketRenewals } from '../../src/main/boards/adapters/bitbucket/fresh-credential';
import type { BitbucketCredential } from '../../src/main/boards/adapters/bitbucket/credential-store';
import {
  bitbucketExternalId,
  bitbucketSection,
  mapBitbucketPullRequest,
  summarizeCloudPullRequest,
  summarizeDataCenterPullRequest,
  type BitbucketPullRequestSummary,
} from '../../src/main/boards/adapters/bitbucket/mapper';
import { BitbucketHttpError } from '../../src/main/boards/adapters/bitbucket/bitbucket-error';
import { RefusalError, SignInRefusedError } from '../../src/shared/error-reporting/refusal';
import type { ParsedIssueLink } from '../../src/shared/issue-links/issue-reference';

const SAVED_AT = '2026-11-17T00:00:00.000Z';
const CLOUD_TOKEN: BitbucketCredential = {
  site: 'https://bitbucket.org', method: 'api-token', secret: 'atlassian-token', email: 'dev@example.com', account: 'Dev', savedAt: SAVED_AT,
};
const DATA_CENTER_TOKEN: BitbucketCredential = {
  site: 'https://bitbucket.example.com', method: 'http-token', secret: 'dc-token', account: 'dev', savedAt: SAVED_AT,
};
const CLOUD_REPOSITORY = 'https://bitbucket.org|acme/web';
const DATA_CENTER_REPOSITORY = 'https://bitbucket.example.com|PROJ/api';

type Answer = { status?: number; body?: unknown; headers?: Record<string, string> };
type Handler = (url: URL, headers: Record<string, string>) => Answer | undefined;

function fakeServer(handler: Handler) {
  const requests: Array<{ url: URL; authorization?: string }> = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const headers = (init?.headers ?? {}) as Record<string, string>;
    requests.push({ url, authorization: headers.Authorization });
    const answer = handler(url, headers) ?? { status: 404, body: { type: 'error', error: { message: 'Not found' } } };
    return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status ?? 200, headers: answer.headers });
  }) as typeof fetch;
  return { fetchImpl, requests };
}

function adapterWith(credentials: Record<string, BitbucketCredential>, handler: Handler) {
  const server = fakeServer(handler);
  const saved: BitbucketCredential[] = [];
  const adapter = new BitbucketAdapter({
    loadCredentials: async () => credentials,
    saveCredential: async (credential) => { saved.push(credential); },
    fetchImpl: server.fetchImpl,
  });
  return { adapter, requests: server.requests, saved };
}

const withBoth = { [CLOUD_TOKEN.site]: CLOUD_TOKEN, [DATA_CENTER_TOKEN.site]: DATA_CENTER_TOKEN };

const CLOUD_PULL_REQUEST = {
  id: 7,
  title: 'Add retry to the importer',
  description: 'Retries a 429.',
  state: 'OPEN',
  author: { display_name: 'Dev Person', nickname: 'dev' },
  source: { branch: { name: 'feature/retry' } },
  destination: { branch: { name: 'main' } },
  links: { html: { href: 'https://bitbucket.org/acme/web/pull-requests/7' } },
  created_on: '2026-11-01T10:00:00.000000+00:00',
  updated_on: '2026-11-02T10:00:00.000000+00:00',
};

const DATA_CENTER_PULL_REQUEST = {
  id: 12,
  title: 'Fix the paging',
  description: 'Starts at zero.',
  state: 'OPEN',
  draft: true,
  author: { user: { name: 'dev', displayName: 'Dev Person' } },
  fromRef: { displayId: 'bugfix/paging' },
  toRef: { displayId: 'main' },
  links: { self: [{ href: 'https://bitbucket.example.com/projects/PROJ/repos/api/pull-requests/12' }] },
  createdDate: Date.parse('2026-11-01T10:00:00.000Z'),
  updatedDate: Date.parse('2026-11-02T10:00:00.000Z'),
};

beforeEach(() => {
  clearBitbucketProbeCache();
  clearBitbucketRenewals();
});

describe('getAuthStatus with no target', () => {
  it('is connected when any server has a sign-in, and not when none does', async () => {
    expect(await adapterWith(withBoth, () => undefined).adapter.getAuthStatus()).toEqual({ connected: true });
    expect(await adapterWith({}, () => undefined).adapter.getAuthStatus('  ')).toEqual({ connected: false, reason: 'none' });
  });
});

describe('getAuthStatus with a saved sign-in', () => {
  it('names a Cloud sign-in with the email Connect fills in, and asks no one', async () => {
    const { adapter, requests } = adapterWith(withBoth, () => undefined);
    expect(await adapter.getAuthStatus('https://bitbucket.org/acme/web/pull-requests/7')).toEqual({
      connected: true,
      site: 'https://bitbucket.org',
      deployment: 'cloud',
      account: 'Dev',
      prefill: { site: 'bitbucket.org', email: 'dev@example.com' },
    });
    expect(requests).toEqual([]);
  });

  it('names a Data Center sign-in with no email, from a pasted link or a saved repository', async () => {
    const { adapter } = adapterWith(withBoth, () => undefined);
    const expected = {
      connected: true,
      site: 'https://bitbucket.example.com',
      deployment: 'datacenter',
      account: 'dev',
      prefill: { site: 'bitbucket.example.com' },
    };
    expect(await adapter.getAuthStatus('https://bitbucket.example.com/projects/PROJ/repos/api/browse')).toEqual(expected);
    expect(await adapter.getAuthStatus(DATA_CENTER_REPOSITORY)).toEqual(expected);
  });

  it('finds a personal repository under /users on a saved server', async () => {
    const { adapter } = adapterWith(withBoth, () => undefined);
    expect(await adapter.getAuthStatus('https://bitbucket.example.com/users/dev/repos/notes')).toMatchObject({ connected: true, deployment: 'datacenter' });
  });
});

describe('getAuthStatus with no sign-in for the server', () => {
  it('opens Connect for bitbucket.org without asking it', async () => {
    const { adapter, requests } = adapterWith({}, () => undefined);
    expect(await adapter.getAuthStatus('https://bitbucket.org/acme/web')).toEqual({
      connected: false, reason: 'none', site: 'https://bitbucket.org', deployment: 'cloud', prefill: { site: 'bitbucket.org' },
    });
    expect(requests).toEqual([]);
  });

  it('opens Connect with the server a Data Center link names once the server says it is Bitbucket', async () => {
    const { adapter } = adapterWith({}, (url) =>
      url.pathname === '/rest/api/1.0/application-properties' ? { body: { version: '8.19.4', displayName: 'Bitbucket' } } : undefined);
    expect(await adapter.getAuthStatus('https://bitbucket.example.com/projects/PROJ/repos/api')).toEqual({
      connected: false, reason: 'none', site: 'https://bitbucket.example.com', deployment: 'datacenter', prefill: { site: 'bitbucket.example.com' },
    });
  });

  it('refuses a link whose server is not Bitbucket', async () => {
    const { adapter } = adapterWith({}, () => undefined);
    await expect(adapter.getAuthStatus('https://jira.example.com/projects/K/repos/r')).rejects.toThrow('jira.example.com is not a Bitbucket server.');
  });

  it('refuses a link whose server does not answer', async () => {
    const adapter = new BitbucketAdapter({
      loadCredentials: async () => ({}),
      saveCredential: async () => {},
      fetchImpl: (async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); }) as typeof fetch,
    });
    const error = await adapter.getAuthStatus('https://down.example.com/projects/K/repos/r').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RefusalError);
    expect((error as RefusalError).message).toBe("Couldn't reach down.example.com.");
  });

  it('refuses text that is not a Bitbucket link', async () => {
    const { adapter } = adapterWith({}, () => undefined);
    await expect(adapter.getAuthStatus('https://bitbucket.org/dashboard')).rejects.toBeInstanceOf(RefusalError);
  });
});

describe('checkPrerequisites', () => {
  it('says whether anything is connected when no repository is named', async () => {
    expect(await adapterWith(withBoth, () => undefined).adapter.checkPrerequisites()).toEqual({ cliOk: true, authOk: true });
    expect(await adapterWith({}, () => undefined).adapter.checkPrerequisites()).toEqual({ cliOk: true, authOk: false, message: 'Not connected to Bitbucket.' });
  });

  it('names the server when the repository\'s has no sign-in', async () => {
    const { adapter } = adapterWith({ [CLOUD_TOKEN.site]: CLOUD_TOKEN }, () => undefined);
    expect(await adapter.checkPrerequisites(DATA_CENTER_REPOSITORY)).toEqual({
      cliOk: true, authOk: false, message: 'Not connected to bitbucket.example.com.',
    });
  });

  it('is ready when the server names who the sign-in is', async () => {
    const { adapter, requests } = adapterWith(withBoth, (url) =>
      url.pathname === '/2.0/user' ? { body: { display_name: 'Dev Person' } } : undefined);
    expect(await adapter.checkPrerequisites(CLOUD_REPOSITORY)).toEqual({ cliOk: true, authOk: true });
    expect(requests[0].authorization).toBe(`Basic ${Buffer.from('dev@example.com:atlassian-token', 'utf8').toString('base64')}`);
  });

  it('carries Bitbucket\'s own text when it refuses the sign-in (401)', async () => {
    const { adapter } = adapterWith(withBoth, () => ({ status: 401, body: { type: 'error', error: { message: 'Token is invalid or expired' } } }));
    expect(await adapter.checkPrerequisites(CLOUD_REPOSITORY)).toEqual({ cliOk: true, authOk: false, message: 'Token is invalid or expired' });
  });

  it('falls back to a fixed line when a 401 carries no text', async () => {
    const { adapter } = adapterWith(withBoth, () => ({ status: 401, body: {} }));
    expect(await adapter.checkPrerequisites(DATA_CENTER_REPOSITORY)).toEqual({
      cliOk: true, authOk: false, message: 'Bitbucket rejected the saved token.',
    });
  });

  it('leaves any other failure to the fetch that follows', async () => {
    const { adapter } = adapterWith(withBoth, () => ({ status: 403, body: {} }));
    expect(await adapter.checkPrerequisites(CLOUD_REPOSITORY)).toEqual({ cliOk: true, authOk: true });
  });

  it('maps to the Import dialog\'s check shape through checkCli', async () => {
    const { adapter } = adapterWith(withBoth, () => ({ status: 401, body: {} }));
    expect(await adapter.checkCli(CLOUD_REPOSITORY)).toMatchObject({ available: true, authenticated: false });
  });
});

describe('prepareSource', () => {
  it('names a Cloud repository, with no host', async () => {
    const { adapter, requests } = adapterWith(withBoth, (url) =>
      url.pathname === '/2.0/repositories/acme/web' ? { body: { slug: 'web' } } : undefined);
    expect(await adapter.prepareSource(CLOUD_REPOSITORY)).toEqual({ label: 'acme/web', repository: CLOUD_REPOSITORY, host: undefined });
    expect(requests[0].url.host).toBe('api.bitbucket.org');
  });

  it('names a Data Center repository with its server as the host', async () => {
    const { adapter } = adapterWith(withBoth, (url) =>
      url.pathname === '/rest/api/1.0/projects/PROJ/repos/api' ? { body: { slug: 'api' } } : undefined);
    expect(await adapter.prepareSource(DATA_CENTER_REPOSITORY)).toEqual({
      label: 'PROJ/api', repository: DATA_CENTER_REPOSITORY, host: 'bitbucket.example.com',
    });
  });

  it('refuses a repository the account cannot open (404)', async () => {
    const { adapter } = adapterWith(withBoth, () => undefined);
    const error = await adapter.prepareSource(CLOUD_REPOSITORY).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RefusalError);
    expect((error as RefusalError).message).toBe('No repository acme/web that this account can open.');
  });

  it('tells Add Source the sign-in was refused on a 401, so it can offer Connect again', async () => {
    const { adapter } = adapterWith(withBoth, () => ({ status: 401, body: { errors: [{ message: 'Authentication failed.' }] } }));
    const error = await adapter.prepareSource(DATA_CENTER_REPOSITORY).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SignInRefusedError);
    expect((error as SignInRefusedError).message).toBe('Authentication failed.');
  });

  it('tells Add Source a browser sign-in whose renewal Bitbucket refuses with a 401 was refused', async () => {
    const lapsed: BitbucketCredential = {
      site: 'https://bitbucket.org', method: 'oauth', secret: 'old-access', refreshToken: 'revoked-refresh',
      expiresAt: '2020-01-01T00:00:00.000Z', account: 'Dev', savedAt: SAVED_AT,
    };
    const { adapter, requests, saved } = adapterWith({ [lapsed.site]: lapsed }, () => ({
      status: 401, body: { error: 'invalid_grant', error_description: 'Invalid refresh_token' },
    }));
    const error = await adapter.prepareSource(CLOUD_REPOSITORY).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SignInRefusedError);
    // Only the renewal was asked; the repository was never read with the lapsed token.
    expect(requests).toHaveLength(1);
    expect(saved).toEqual([]);
  });

  it('shows Bitbucket\'s own text for another refusal', async () => {
    const { adapter } = adapterWith(withBoth, () => ({ status: 403, body: { type: 'error', error: { message: 'Insufficient scope' } } }));
    const error = await adapter.prepareSource(CLOUD_REPOSITORY).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RefusalError);
    expect(error).not.toBeInstanceOf(SignInRefusedError);
    expect((error as RefusalError).message).toBe('Insufficient scope');
  });

  it('refuses a server with no saved sign-in, naming it', async () => {
    const { adapter } = adapterWith({}, () => undefined);
    await expect(adapter.prepareSource(DATA_CENTER_REPOSITORY)).rejects.toThrow('Not connected to bitbucket.example.com.');
  });
});

describe('fetch from Bitbucket Cloud', () => {
  const input = { source: 'bitbucket' as const, repository: CLOUD_REPOSITORY, page: 2, perPage: 25 };

  it('asks for open pull requests, newest change first, one page at a time', async () => {
    const { adapter, requests } = adapterWith(withBoth, () => ({ body: { values: [], pagelen: 25 } }));
    await adapter.fetch(input, () => new Set());
    expect(requests[0].url.pathname).toBe('/2.0/repositories/acme/web/pullrequests');
    expect(Object.fromEntries(requests[0].url.searchParams)).toEqual({ state: 'OPEN', sort: '-updated_on', pagelen: '25', page: '2' });
  });

  it('clamps the page length to what Cloud serves, and to at least one', async () => {
    const { adapter, requests } = adapterWith(withBoth, () => ({ body: { values: [] } }));
    await adapter.fetch({ ...input, perPage: 500 }, () => new Set());
    await adapter.fetch({ ...input, perPage: 0 }, () => new Set());
    expect(requests.map((request) => request.url.searchParams.get('pagelen'))).toEqual(['50', '1']);
  });

  it('maps a pull request and says there is a next page when Cloud sends a link', async () => {
    const { adapter } = adapterWith(withBoth, () => ({
      body: { values: [CLOUD_PULL_REQUEST], next: 'https://api.bitbucket.org/2.0/repositories/acme/web/pullrequests?page=3' },
    }));
    const asked: string[][] = [];
    const result = await adapter.fetch(input, (_source, externalIds) => { asked.push(externalIds); return new Set(['bitbucket.org:acme/web#7']); });
    expect(asked).toEqual([['bitbucket.org:acme/web#7']]);
    expect(result.hasNextPage).toBe(true);
    expect(result.issues).toEqual([{
      externalId: 'bitbucket.org:acme/web#7',
      externalSource: 'bitbucket',
      externalUrl: 'https://bitbucket.org/acme/web/pull-requests/7',
      title: 'Add retry to the importer',
      body: 'Retries a 429.\n\n## Bitbucket\n\n- **Branch**: feature/retry into main\n- **Author**: Dev Person',
      labels: [],
      assignee: 'Dev Person',
      state: 'Open',
      stateCategory: 'open',
      workItemType: 'Pull request',
      displayId: '#7',
      createdAt: '2026-11-01T10:00:00.000000+00:00',
      updatedAt: '2026-11-02T10:00:00.000000+00:00',
      alreadyImported: true,
      attachmentCount: 0,
    }]);
  });

  it('has no next page when Cloud sends no link, and marks nothing imported when none is', async () => {
    const { adapter } = adapterWith(withBoth, () => ({ body: { values: [CLOUD_PULL_REQUEST] } }));
    const result = await adapter.fetch(input, () => new Set());
    expect(result.hasNextPage).toBe(false);
    expect(result.issues[0].alreadyImported).toBe(false);
  });

  it('refuses an answer that is not a page of pull requests', async () => {
    const { adapter } = adapterWith(withBoth, () => ({ body: { message: 'hello' } }));
    await expect(adapter.fetch(input, () => new Set())).rejects.toThrow('bitbucket.org did not answer like Bitbucket.');
  });

  it('tells Add Source the sign-in was refused on a 401', async () => {
    const { adapter } = adapterWith(withBoth, () => ({ status: 401, body: { type: 'error', error: { message: 'Token is invalid or expired' } } }));
    const error = await adapter.fetch(input, () => new Set()).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(SignInRefusedError);
    expect((error as SignInRefusedError).message).toBe('Token is invalid or expired');
  });

  it('falls back to the fixed refusal line for a 401 with no text', async () => {
    const { adapter } = adapterWith(withBoth, () => ({ status: 401, body: {} }));
    await expect(adapter.fetch(input, () => new Set())).rejects.toThrow('Bitbucket rejected the saved token.');
  });

  it('refuses a repository on a server with no saved sign-in', async () => {
    const { adapter } = adapterWith({}, () => undefined);
    await expect(adapter.fetch(input, () => new Set())).rejects.toThrow('Not connected to bitbucket.org.');
  });
});

describe('fetch from Bitbucket Data Center', () => {
  const input = { source: 'bitbucket' as const, repository: DATA_CENTER_REPOSITORY, page: 3, perPage: 20 };

  it('asks for open pull requests, newest first, from the page\'s offset', async () => {
    const { adapter, requests } = adapterWith(withBoth, () => ({ body: { values: [], isLastPage: true } }));
    await adapter.fetch(input, () => new Set());
    expect(requests[0].url.pathname).toBe('/rest/api/1.0/projects/PROJ/repos/api/pull-requests');
    expect(Object.fromEntries(requests[0].url.searchParams)).toEqual({ state: 'OPEN', order: 'NEWEST', limit: '20', start: '40' });
  });

  it('clamps the limit to what Data Center serves, and a page below one starts at zero', async () => {
    const { adapter, requests } = adapterWith(withBoth, () => ({ body: { values: [], isLastPage: true } }));
    await adapter.fetch({ ...input, perPage: 500, page: 2 }, () => new Set());
    await adapter.fetch({ ...input, perPage: 10, page: 0 }, () => new Set());
    expect(requests.map((request) => Object.fromEntries(request.url.searchParams))).toEqual([
      { state: 'OPEN', order: 'NEWEST', limit: '100', start: '100' },
      { state: 'OPEN', order: 'NEWEST', limit: '10', start: '0' },
    ]);
  });

  it('maps a draft pull request and reads isLastPage false as another page', async () => {
    // A full page of one, starting at 2 (page 3), with the server's next start after it.
    const { adapter } = adapterWith(withBoth, () => ({ body: { values: [DATA_CENTER_PULL_REQUEST], isLastPage: false, nextPageStart: 3 } }));
    const result = await adapter.fetch({ ...input, perPage: 1 }, () => new Set());
    expect(result.hasNextPage).toBe(true);
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0]).toMatchObject({
      externalId: 'bitbucket.example.com:PROJ/api#12',
      externalUrl: 'https://bitbucket.example.com/projects/PROJ/repos/api/pull-requests/12',
      title: 'Fix the paging',
      body: 'Starts at zero.\n\n## Bitbucket\n\n- **Branch**: bugfix/paging into main\n- **Author**: Dev Person\n- **Draft**: yes',
      assignee: 'Dev Person',
      state: 'Draft',
      stateCategory: 'open',
      displayId: '#12',
      createdAt: '2026-11-01T10:00:00.000Z',
      updatedAt: '2026-11-02T10:00:00.000Z',
    });
  });

  describe('a server that serves fewer than the limit', () => {
    const TOTAL = 9;
    const CAP = 2;
    /** A server holding TOTAL pull requests (ids 1..TOTAL) that answers at most CAP per request. */
    function cappedServer(): Handler {
      return (url) => {
        const start = Number(url.searchParams.get('start'));
        const limit = Number(url.searchParams.get('limit'));
        const count = Math.max(0, Math.min(limit, CAP, TOTAL - start));
        const values = Array.from({ length: count }, (_unused, offset) => ({ ...DATA_CENTER_PULL_REQUEST, id: start + offset + 1 }));
        const next = start + count;
        return { body: { values, isLastPage: next >= TOTAL, ...(next < TOTAL ? { nextPageStart: next } : {}) } };
      };
    }

    it('fills the page by following nextPageStart, with no gap or repeat, and reads hasNextPage off the last answer', async () => {
      const { adapter, requests } = adapterWith(withBoth, cappedServer());
      const result = await adapter.fetch({ ...input, page: 1, perPage: 5 }, () => new Set());
      expect(requests.map((request) => [request.url.searchParams.get('start'), request.url.searchParams.get('limit')])).toEqual([
        ['0', '5'], ['2', '3'], ['4', '1'],
      ]);
      expect(result.issues.map((issue) => issue.displayId)).toEqual(['#1', '#2', '#3', '#4', '#5']);
      expect(result.hasNextPage).toBe(true);
    });

    it('starts page two where page one ended and says the list ended when the server does', async () => {
      const { adapter, requests } = adapterWith(withBoth, cappedServer());
      const result = await adapter.fetch({ ...input, page: 2, perPage: 5 }, () => new Set());
      expect(requests[0].url.searchParams.get('start')).toBe('5');
      expect(result.issues.map((issue) => issue.displayId)).toEqual(['#6', '#7', '#8', '#9']);
      expect(result.hasNextPage).toBe(false);
    });

    it('stops rather than loops when nextPageStart does not advance', async () => {
      const { adapter, requests } = adapterWith(withBoth, (url) => ({
        body: { values: [{ ...DATA_CENTER_PULL_REQUEST, id: 1 }], isLastPage: false, nextPageStart: Number(url.searchParams.get('start')) },
      }));
      const result = await adapter.fetch({ ...input, page: 1, perPage: 5 }, () => new Set());
      expect(requests).toHaveLength(1);
      expect(result.issues).toHaveLength(1);
      expect(result.hasNextPage).toBe(false);
    });
  });

  it('has no next page on the last page', async () => {
    const { adapter } = adapterWith(withBoth, () => ({ body: { values: [DATA_CENTER_PULL_REQUEST], isLastPage: true } }));
    expect((await adapter.fetch(input, () => new Set())).hasNextPage).toBe(false);
  });

  it('signs a Data Center request in as Bearer', async () => {
    const { adapter, requests } = adapterWith(withBoth, () => ({ body: { values: [], isLastPage: true } }));
    await adapter.fetch(input, () => new Set());
    expect(requests[0].authorization).toBe('Bearer dc-token');
  });
});

describe('getIssue for a linked pull request', () => {
  const link: ParsedIssueLink = {
    tracker: 'bitbucket', issueId: '7', displayId: '#7', repository: 'acme/web',
    url: 'https://bitbucket.org/acme/web/pull-requests/7', pullRequest: true,
  };

  it('reads the title with the bitbucket.org sign-in', async () => {
    const { adapter, requests } = adapterWith(withBoth, () => ({ body: CLOUD_PULL_REQUEST }));
    expect(await adapter.getIssue(link)).toEqual({ status: 'found', title: CLOUD_PULL_REQUEST.title });
    expect(requests).toHaveLength(1);
    expect(requests[0].url.href).toBe('https://api.bitbucket.org/2.0/repositories/acme/web/pullrequests/7');
    expect(requests[0].authorization).toBe(`Basic ${Buffer.from('dev@example.com:atlassian-token').toString('base64')}`);
  });

  it('answers not-found on a 404, which is also a pull request the sign-in cannot see', async () => {
    const { adapter } = adapterWith(withBoth, () => undefined);
    expect(await adapter.getIssue(link)).toEqual({ status: 'not-found' });
  });

  it('answers unavailable when Bitbucket refuses the sign-in', async () => {
    for (const status of [401, 403]) {
      const { adapter } = adapterWith(withBoth, () => ({ status, body: { type: 'error', error: { message: 'No' } } }));
      expect(await adapter.getIssue(link)).toEqual({ status: 'unavailable' });
    }
  });

  it('answers unavailable when Bitbucket cannot answer: a timeout, a rate limit, a server error', async () => {
    // retry-after: 0 makes the client's 429 and 5xx retries wait no time at all.
    for (const status of [408, 429, 500, 503]) {
      const { adapter, requests } = adapterWith(withBoth, () => ({
        status, body: { type: 'error', error: { message: 'Busy' } }, headers: { 'retry-after': '0' },
      }));
      expect(await adapter.getIssue(link), `status ${status}`).toEqual({ status: 'unavailable' });
      // 408 is not retried; 429 and 5xx get the client's three attempts.
      expect(requests).toHaveLength(status === 408 ? 1 : 3);
    }
  });

  it('answers unavailable when a 2xx is a page that is not JSON', async () => {
    const adapter = new BitbucketAdapter({
      loadCredentials: async () => withBoth,
      saveCredential: async () => {},
      fetchImpl: (async () => new Response('<html><body>Sign in to the network</body></html>', { status: 200 })) as typeof fetch,
    });
    expect(await adapter.getIssue(link)).toEqual({ status: 'unavailable' });
  });

  it('answers unavailable for an empty or blank title', async () => {
    for (const title of ['', '   ', '\n\t']) {
      const { adapter } = adapterWith(withBoth, () => ({ body: { ...CLOUD_PULL_REQUEST, title } }));
      expect(await adapter.getIssue(link), JSON.stringify(title)).toEqual({ status: 'unavailable' });
    }
  });

  it('rethrows a status that says nothing about sign-in or the pull request, such as a 400', async () => {
    const { adapter } = adapterWith(withBoth, () => ({ status: 400, body: { type: 'error', error: { message: 'Bad request' } } }));
    await expect(adapter.getIssue(link)).rejects.toBeInstanceOf(BitbucketHttpError);
  });

  it('answers unavailable for an answer with no title', async () => {
    const { adapter } = adapterWith(withBoth, () => ({ body: { id: 7 } }));
    expect(await adapter.getIssue(link)).toEqual({ status: 'unavailable' });
  });

  it('answers unavailable with no bitbucket.org sign-in, and asks no one', async () => {
    const { adapter, requests } = adapterWith({ [DATA_CENTER_TOKEN.site]: DATA_CENTER_TOKEN }, () => undefined);
    expect(await adapter.getIssue(link)).toEqual({ status: 'unavailable' });
    expect(requests).toHaveLength(0);
  });

  it('answers unavailable when the network is down', async () => {
    const adapter = new BitbucketAdapter({
      loadCredentials: async () => withBoth,
      saveCredential: async () => {},
      fetchImpl: (async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); }) as typeof fetch,
    });
    expect(await adapter.getIssue(link)).toEqual({ status: 'unavailable' });
  });

  it('answers unavailable for a link that is not a Bitbucket pull request', async () => {
    const { adapter, requests } = adapterWith(withBoth, () => undefined);
    expect(await adapter.getIssue({ ...link, pullRequest: undefined })).toEqual({ status: 'unavailable' });
    expect(await adapter.getIssue({ ...link, tracker: 'gitlab' })).toEqual({ status: 'unavailable' });
    expect(requests).toHaveLength(0);
  });
});

describe('keepSignInAlive', () => {
  const NOW = Date.parse('2026-12-06T00:00:00.000Z');
  const STALE = '2026-11-20T00:00:00.000Z';
  const RECENT = '2026-12-05T00:00:00.000Z';
  const oauthCredential = (site: string, refreshToken: string, savedAt: string): BitbucketCredential => ({
    site, method: 'oauth', secret: 'old-access', refreshToken, expiresAt: '2026-12-06T10:00:00.000Z', account: 'Dev', savedAt,
  });
  const NEW_PAIR = { access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 7200 };

  it('renews a due sign-in whatever time its access token has left, and saves the new pair', async () => {
    const { adapter, requests, saved } = adapterWith(
      { 'https://bitbucket.org': oauthCredential('https://bitbucket.org', 'old-refresh', STALE) },
      () => ({ body: NEW_PAIR }),
    );
    await adapter.keepSignInAlive(NOW);
    expect(requests).toHaveLength(1);
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ secret: 'new-access', refreshToken: 'new-refresh', savedAt: new Date(NOW).toISOString() });
  });

  it('leaves a recent sign-in, and every token, alone', async () => {
    const { adapter, requests, saved } = adapterWith(
      {
        'https://bitbucket.org': oauthCredential('https://bitbucket.org', 'old-refresh', RECENT),
        [CLOUD_TOKEN.site + '/other']: { ...CLOUD_TOKEN, savedAt: STALE },
        [DATA_CENTER_TOKEN.site]: { ...DATA_CENTER_TOKEN, savedAt: STALE },
      },
      () => ({ body: NEW_PAIR }),
    );
    await adapter.keepSignInAlive(NOW);
    expect(requests).toEqual([]);
    expect(saved).toEqual([]);
  });

  it('renews a sign-in whose save time is unreadable', async () => {
    const { adapter, saved } = adapterWith(
      { 'https://bitbucket.org': oauthCredential('https://bitbucket.org', 'old-refresh', 'not a date') },
      () => ({ body: NEW_PAIR }),
    );
    await adapter.keepSignInAlive(NOW);
    expect(saved).toHaveLength(1);
  });

  it('carries on past a renewal Bitbucket refuses, without throwing', async () => {
    const saved: BitbucketCredential[] = [];
    const revokedFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      const refreshToken = (JSON.parse(String(init?.body)) as { refresh_token: string }).refresh_token;
      return refreshToken === 'revoked-refresh'
        ? new Response(JSON.stringify({ error: 'invalid_grant', error_description: 'Invalid refresh_token' }), { status: 400 })
        : new Response(JSON.stringify(NEW_PAIR), { status: 200 });
    }) as typeof fetch;
    const dependencies = {
      loadCredentials: async () => ({
        'https://first.example.com': oauthCredential('https://first.example.com', 'revoked-refresh', STALE),
        'https://second.example.com': oauthCredential('https://second.example.com', 'good-refresh', STALE),
      }),
      saveCredential: async (credential: BitbucketCredential) => { saved.push(credential); },
      fetchImpl: revokedFetch,
    };
    await expect(new BitbucketAdapter(dependencies).keepSignInAlive(NOW)).resolves.toBeUndefined();
    expect(saved.map((credential) => credential.site)).toEqual(['https://second.example.com']);
  });

  it('rethrows an unexpected failure, but only after every server was tried', async () => {
    const saved: BitbucketCredential[] = [];
    const defect = new RangeError('a defect');
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      const refreshToken = (JSON.parse(String(init?.body)) as { refresh_token: string }).refresh_token;
      if (refreshToken === 'broken-refresh') throw defect;
      return new Response(JSON.stringify(NEW_PAIR), { status: 200 });
    }) as typeof fetch;
    const adapter = new BitbucketAdapter({
      loadCredentials: async () => ({
        'https://first.example.com': oauthCredential('https://first.example.com', 'broken-refresh', STALE),
        'https://second.example.com': oauthCredential('https://second.example.com', 'good-refresh', STALE),
      }),
      saveCredential: async (credential) => { saved.push(credential); },
      fetchImpl,
    });
    await expect(adapter.keepSignInAlive(NOW)).rejects.toBe(defect);
    expect(saved.map((credential) => credential.site)).toEqual(['https://second.example.com']);
  });

  it('does nothing when nothing is saved', async () => {
    const saveCredential = vi.fn(async () => {});
    const adapter = new BitbucketAdapter({ loadCredentials: async () => ({}), saveCredential, fetchImpl: vi.fn() as unknown as typeof fetch });
    await adapter.keepSignInAlive(NOW);
    expect(saveCredential).not.toHaveBeenCalled();
  });
});

describe('the mapper', () => {
  function summary(overrides: Partial<BitbucketPullRequestSummary> = {}): BitbucketPullRequestSummary {
    return {
      id: 5, title: 'T', description: '', draft: false, author: null, sourceBranch: '', destinationBranch: '',
      url: 'https://bitbucket.org/acme/web/pull-requests/5', createdAt: SAVED_AT, updatedAt: SAVED_AT, ...overrides,
    };
  }
  const context = { base: 'https://bitbucket.org', owner: 'acme', repo: 'web', alreadyImported: new Set<string>() };

  it('keys a pull request by server, repository and number, which is unique only within its repository', () => {
    expect(bitbucketExternalId('https://bitbucket.org', 'acme', 'web', 7)).toBe('bitbucket.org:acme/web#7');
    expect(bitbucketExternalId('https://bitbucket.example.com/context', 'PROJ', 'api', 7)).toBe('bitbucket.example.com/context:PROJ/api#7');
  });

  it('writes no section when no field has anything to say, and no branch line with one branch missing', () => {
    expect(bitbucketSection(summary())).toBe('');
    expect(bitbucketSection(summary({ sourceBranch: 'feature' }))).toBe('');
    expect(bitbucketSection(summary({ author: 'Dev' }))).toBe('## Bitbucket\n\n- **Author**: Dev');
  });

  it('is Open, and Draft for a draft', () => {
    expect(mapBitbucketPullRequest(summary(), context).state).toBe('Open');
    expect(mapBitbucketPullRequest(summary({ draft: true }), context).state).toBe('Draft');
  });

  it('joins a trimmed description and the section, and counts the images in the body', () => {
    const issue = mapBitbucketPullRequest(
      summary({ description: '  See ![shot](https://example.com/a.png)  ', author: 'Dev' }),
      context,
    );
    expect(issue.body).toBe('See ![shot](https://example.com/a.png)\n\n## Bitbucket\n\n- **Author**: Dev');
    expect(issue.attachmentCount).toBe(1);
    expect(issue.assignee).toBe('Dev');
  });

  it('has an empty body when there is neither text nor a field', () => {
    expect(mapBitbucketPullRequest(summary(), context).body).toBe('');
  });

  it('builds a Cloud pull request link when the list left it out, and reads a nickname when there is no display name', () => {
    const summarized = summarizeCloudPullRequest(
      { id: 9, title: 'x', state: 'OPEN', author: { nickname: 'dev' }, created_on: SAVED_AT, updated_on: SAVED_AT },
      'https://bitbucket.org/acme/web',
    );
    expect(summarized.url).toBe('https://bitbucket.org/acme/web/pull-requests/9');
    expect(summarized.author).toBe('dev');
    expect(summarized.description).toBe('');
    expect(summarized.draft).toBe(false);
  });

  it('builds a Data Center link when the list left it out, and reads the user name when there is no display name', () => {
    const summarized = summarizeDataCenterPullRequest(
      { id: 9, title: 'x', state: 'OPEN', author: { user: { name: 'dev' } }, createdDate: 0, updatedDate: 0 },
      'https://bitbucket.example.com/projects/PROJ/repos/api',
    );
    expect(summarized.url).toBe('https://bitbucket.example.com/projects/PROJ/repos/api/pull-requests/9');
    expect(summarized.author).toBe('dev');
    expect(summarized.createdAt).toBe('1970-01-01T00:00:00.000Z');
  });

  it('builds the link of a personal repository under /users', async () => {
    const { adapter, requests } = adapterWith(withBoth, () => ({
      body: { values: [{ id: 3, title: 'x', state: 'OPEN', createdDate: 0, updatedDate: 0 }], isLastPage: true },
    }));
    const result = await adapter.fetch({ source: 'bitbucket', repository: 'https://bitbucket.example.com|~dev/notes', page: 1, perPage: 10 }, () => new Set());
    expect(requests[0].url.pathname).toBe('/rest/api/1.0/projects/~dev/repos/notes/pull-requests');
    expect(result.issues[0].externalUrl).toBe('https://bitbucket.example.com/users/dev/repos/notes/pull-requests/3');
  });
});
