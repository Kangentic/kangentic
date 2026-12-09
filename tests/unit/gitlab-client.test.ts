/**
 * The GitLab REST client: how it signs requests in, what it does with GitLab's
 * error bodies (shown to people as sent), how it waits out a 429, and how it
 * pages. Error bodies are GitLab's own, read from gitlab.com and GitLab's source.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { GitLabClient, hasNextPage } from '../../src/main/boards/adapters/gitlab/client';
import { GitLabHttpError, gitLabMessageFrom } from '../../src/main/boards/adapters/gitlab/gitlab-error';
import { RefusalError } from '../../src/shared/error-reporting/refusal';
import { retryAfterMsFrom } from '../../src/main/boards/shared/rate-limit';
import type { GitLabCredential } from '../../src/main/boards/adapters/gitlab/credential-store';

const TOKEN_CREDENTIAL: GitLabCredential = {
  site: 'https://git.example.com',
  method: 'token',
  secret: 'glpat-test',
  account: 'dev',
  savedAt: '2026-11-17T00:00:00.000Z',
};

function fixtureText(name: string): string {
  return fs.readFileSync(path.join(__dirname, '..', 'fixtures', name), 'utf-8');
}

interface Answer {
  status?: number;
  body?: unknown;
  headers?: Record<string, string>;
}

/** A fetch that answers in order from `answers`, recording each request's URL and headers. */
function sequenceFetch(answers: Answer[]) {
  const requests: Array<{ url: string; headers: Record<string, string> }> = [];
  let index = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), headers: (init?.headers ?? {}) as Record<string, string> });
    const answer = answers[Math.min(index, answers.length - 1)];
    index++;
    return new Response(JSON.stringify(answer.body ?? {}), { status: answer.status ?? 200, headers: answer.headers });
  }) as typeof fetch;
  return { fetchImpl, requests };
}

describe('GitLabClient.request', () => {
  it('signs in with Authorization: Bearer, the header a cross-host redirect drops', async () => {
    const { fetchImpl, requests } = sequenceFetch([{ body: { id: 1, username: 'dev' } }]);
    await new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).currentUser();
    expect(requests[0].url).toBe('https://git.example.com/api/v4/user');
    expect(requests[0].headers.Authorization).toBe('Bearer glpat-test');
    expect(requests[0].headers['PRIVATE-TOKEN']).toBeUndefined();
  });

  it.each([
    [401, { message: '401 Unauthorized' }, '401 Unauthorized'],
    [401, { error: 'invalid_token', error_description: 'Token is expired. You can either do re-authorization or token refresh.' }, 'Token is expired. You can either do re-authorization or token refresh.'],
    [403, { error: 'insufficient_scope', error_description: 'The request requires higher privileges than provided by the access token.', scope: 'api read_api' }, 'The request requires higher privileges than provided by the access token.'],
  ])('keeps GitLab\'s own text for a %i', async (status, body, message) => {
    const { fetchImpl } = sequenceFetch([{ status, body }]);
    const error = await new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).currentUser().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GitLabHttpError);
    expect((error as GitLabHttpError).status).toBe(status);
    expect((error as GitLabHttpError).providerMessage).toBe(message);
  });

  it('waits out a 429 and tries again', async () => {
    const { fetchImpl, requests } = sequenceFetch([
      { status: 429, body: { message: 'Retry later' }, headers: { 'retry-after': '0' } },
      { body: { id: 1, username: 'dev' } },
    ]);
    const user = await new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).currentUser();
    expect(user.username).toBe('dev');
    expect(requests).toHaveLength(2);
  });

  it('retries a 503 and succeeds on the next answer', async () => {
    const { fetchImpl, requests } = sequenceFetch([
      { status: 503, body: { message: 'Service Unavailable' }, headers: { 'retry-after': '0' } },
      { body: { id: 1, username: 'dev' } },
    ]);
    const user = await new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).currentUser();
    expect(user.username).toBe('dev');
    expect(requests).toHaveLength(2);
  });

  it('gives up after three 500s with the last GitLabHttpError', async () => {
    const { fetchImpl, requests } = sequenceFetch([
      { status: 500, body: { message: '500 Internal Server Error' }, headers: { 'retry-after': '0' } },
    ]);
    const error = await new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).currentUser().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GitLabHttpError);
    expect((error as GitLabHttpError).status).toBe(500);
    expect(requests).toHaveLength(3);
  });

  it('refuses a 200 whose body is a web page, naming the host', async () => {
    const htmlFetch = (async () => new Response('<html><body>Sign in to continue</body></html>', { status: 200 })) as typeof fetch;
    const error = await new GitLabClient(TOKEN_CREDENTIAL, htmlFetch).currentUser().catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RefusalError);
    expect((error as RefusalError).message).toBe('git.example.com did not answer like GitLab.');
  });

  it('does not retry a 404', async () => {
    const { fetchImpl, requests } = sequenceFetch([{ status: 404, body: { message: '404 Project Not Found' } }]);
    await expect(new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).projectId('acme/web')).rejects.toBeInstanceOf(GitLabHttpError);
    expect(requests).toHaveLength(1);
  });
});

describe('GitLabClient item titles', () => {
  // A merge request's iid is not an issue's: asking the issue route for it
  // titles a different item, or none (#1369).
  it('reads a merge request title from its own route, never the issue of that iid', async () => {
    const { fetchImpl, requests } = sequenceFetch([{ body: { iid: 3, title: 'Add the release job' } }]);
    expect(await new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).mergeRequestTitle('group/sub/project', '3')).toBe('Add the release job');
    expect(requests[0].url).toBe('https://git.example.com/api/v4/projects/group%2Fsub%2Fproject/merge_requests/3');
  });

  it('reads an issue title from the issue route', async () => {
    const { fetchImpl, requests } = sequenceFetch([{ body: { iid: 3, title: 'Crash on save' } }]);
    expect(await new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).issueTitle('acme/web', '3')).toBe('Crash on save');
    expect(requests[0].url).toBe('https://git.example.com/api/v4/projects/acme%2Fweb/issues/3');
  });

  it('answers null for a merge request GitLab cannot find', async () => {
    const { fetchImpl } = sequenceFetch([{ status: 404, body: { message: '404 Not found' } }]);
    expect(await new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).mergeRequestTitle('acme/web', '99')).toBeNull();
  });
});

describe('GitLabClient.resolveNamespace', () => {
  it('reads a project first', async () => {
    const { fetchImpl, requests } = sequenceFetch([{ body: { id: 7, path_with_namespace: 'acme/web' } }]);
    expect(await new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).resolveNamespace('acme/web'))
      .toEqual({ kind: 'project', id: 7, fullPath: 'acme/web' });
    expect(requests[0].url).toBe('https://git.example.com/api/v4/projects/acme%2Fweb');
  });

  it('falls back to a group when no project has the path', async () => {
    const { fetchImpl, requests } = sequenceFetch([
      { status: 404, body: { message: '404 Project Not Found' } },
      { body: { id: 3, full_path: 'acme' } },
    ]);
    expect(await new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).resolveNamespace('acme'))
      .toEqual({ kind: 'group', id: 3, fullPath: 'acme' });
    expect(requests[1].url).toBe('https://git.example.com/api/v4/groups/acme');
  });

  it('answers null when neither exists', async () => {
    const { fetchImpl } = sequenceFetch([{ status: 404 }, { status: 404 }]);
    expect(await new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).resolveNamespace('nobody/here')).toBeNull();
  });
});

describe('paging', () => {
  it('follows x-next-page, and an empty one ends the list', () => {
    expect(hasNextPage(new Headers({ 'x-next-page': '2' }), 100, 100)).toBe(true);
    expect(hasNextPage(new Headers({ 'x-next-page': '' }), 100, 100)).toBe(false);
  });

  it('reads a full page as more when a proxy stripped the header', () => {
    expect(hasNextPage(new Headers(), 100, 100)).toBe(true);
    expect(hasNextPage(new Headers(), 40, 100)).toBe(false);
  });

  it('refuses a 200 whose JSON is an object, not a list', async () => {
    const { fetchImpl } = sequenceFetch([{ body: { message: 'not a list' } }]);
    const error = await new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).paginate('/projects/7/boards').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RefusalError);
    expect((error as RefusalError).message).toBe('git.example.com did not answer like GitLab.');
  });

  it('asks for every state, newest change first, and passes the incremental watermark', async () => {
    const { fetchImpl, requests } = sequenceFetch([{ body: [], headers: { 'x-next-page': '' } }]);
    await new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).issuesPage(
      { kind: 'group', id: 3 },
      { page: 2, perPage: 50, updatedAfter: '2026-11-01T00:00:00.000Z' },
    );
    const url = new URL(requests[0].url);
    expect(url.pathname).toBe('/api/v4/groups/3/issues');
    expect(Object.fromEntries(url.searchParams)).toEqual({
      state: 'all',
      scope: 'all',
      order_by: 'updated_at',
      sort: 'desc',
      per_page: '50',
      page: '2',
      updated_after: '2026-11-01T00:00:00.000Z',
    });
  });
});

describe('error helpers', () => {
  it('reads a field-error body', () => {
    expect(gitLabMessageFrom({ message: { state: ['is invalid'] } })).toBe('state is invalid');
  });

  it('reads Retry-After in seconds and as a date', () => {
    expect(retryAfterMsFrom('30')).toBe(30_000);
    expect(retryAfterMsFrom('Tue, 17 Nov 2026 00:00:10 GMT', Date.parse('Tue, 17 Nov 2026 00:00:00 GMT'))).toBe(10_000);
    expect(retryAfterMsFrom(null)).toBeUndefined();
  });
});

/** A fetch that answers in order with raw bodies, recording method, URL and body. */
function rawFetch(answers: Array<{ status?: number; text: string; headers?: Record<string, string> }>) {
  const requests: Array<{ url: string; method: string; body: string | null }> = [];
  let index = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({ url: String(input), method: init?.method ?? 'GET', body: typeof init?.body === 'string' ? init.body : null });
    const answer = answers[Math.min(index, answers.length - 1)];
    index++;
    return new Response(answer.text, { status: answer.status ?? 200, headers: answer.headers });
  }) as typeof fetch;
  return { fetchImpl, requests };
}

describe('GitLabClient.send', () => {
  it('posts the body as JSON and returns GitLab\'s answer', async () => {
    const { fetchImpl, requests } = rawFetch([{ status: 201, text: JSON.stringify({ iid: 31, web_url: 'https://git.example.com/a/b/-/merge_requests/31' }) }]);
    const created = await new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).send('/projects/a%2Fb/merge_requests', { title: 'x' });
    expect(created).toEqual({ iid: 31, web_url: 'https://git.example.com/a/b/-/merge_requests/31' });
    expect(requests).toEqual([{ url: 'https://git.example.com/api/v4/projects/a%2Fb/merge_requests', method: 'POST', body: '{"title":"x"}' }]);
  });

  // A create that failed on the server may still have happened: a second post would make two.
  it('never sends a create twice, even after a 503', async () => {
    const { fetchImpl, requests } = rawFetch([{ status: 503, text: '{"message":"Service Unavailable"}', headers: { 'retry-after': '0' } }]);
    const error = await new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).send('/projects/a%2Fb/merge_requests', {}).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(GitLabHttpError);
    expect(requests).toHaveLength(1);
  });

  it('keeps GitLab\'s refusal text for the agent', async () => {
    const { fetchImpl } = rawFetch([{ status: 409, text: JSON.stringify({ message: ['Another open merge request already exists for this source branch: !30'] }) }]);
    const error = await new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).send('/projects/a%2Fb/merge_requests', {}).catch((caught: unknown) => caught);
    expect((error as GitLabHttpError).status).toBe(409);
    expect((error as GitLabHttpError).providerMessage).toBe('Another open merge request already exists for this source branch: !30');
  });

  it('reads a 2xx page that is not JSON as a refusal, not a defect', async () => {
    const { fetchImpl } = rawFetch([{ status: 200, text: '<html>sign in to the proxy</html>' }]);
    await expect(new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).send('/x', {})).rejects.toBeInstanceOf(RefusalError);
  });
});

describe('GitLabClient.requestText', () => {
  it('returns a job log as text, and null for one that is gone', async () => {
    const { fetchImpl } = rawFetch([{ text: 'line one\nline two\n' }, { status: 404, text: '{"message":"404 Not Found"}' }]);
    const client = new GitLabClient(TOKEN_CREDENTIAL, fetchImpl);
    await expect(client.requestText('/projects/a%2Fb/jobs/1/trace')).resolves.toBe('line one\nline two\n');
    await expect(client.requestText('/projects/a%2Fb/jobs/2/trace')).resolves.toBeNull();
  });
});

describe('GitLabClient.tokenScopes', () => {
  it('reads a personal access token\'s scopes from personal_access_tokens/self', async () => {
    const { fetchImpl, requests } = rawFetch([{ text: JSON.stringify({ id: 4, scopes: ['read_api', 7] }) }]);
    await expect(new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).tokenScopes('token')).resolves.toEqual(['read_api']);
    expect(requests[0].url).toBe('https://git.example.com/api/v4/personal_access_tokens/self');
  });

  it('reads a browser sign-in\'s scopes from oauth/token/info, outside the API path', async () => {
    const { fetchImpl, requests } = rawFetch([{ text: JSON.stringify({ resource_owner_id: 1, scope: ['api'], expires_in: 7000 }) }]);
    await expect(new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).tokenScopes('oauth')).resolves.toEqual(['api']);
    expect(requests[0].url).toBe('https://git.example.com/oauth/token/info');
  });

  // Shapes from the example responses in docs.gitlab.com/api/oauth2 and /api/personal_access_tokens.
  it('reads the documented token info of a browser sign-in, aliases included', async () => {
    const { fetchImpl } = rawFetch([{ text: fixtureText('gitlab-oauth-token-info.json') }]);
    await expect(new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).tokenScopes('oauth')).resolves.toEqual(['api']);
  });

  it('reads a read_api browser sign-in as read-only scopes', async () => {
    const info = { ...JSON.parse(fixtureText('gitlab-oauth-token-info.json')) as Record<string, unknown>, scope: ['read_api'] };
    const { fetchImpl } = rawFetch([{ text: JSON.stringify(info) }]);
    await expect(new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).tokenScopes('oauth')).resolves.toEqual(['read_api']);
  });

  it('reads the documented personal access token', async () => {
    const { fetchImpl } = rawFetch([{ text: fixtureText('gitlab-personal-access-token.json') }]);
    await expect(new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).tokenScopes('token')).resolves.toEqual(['api']);
  });

  it('leaves the scopes unknown when the answer names none, or is not JSON', async () => {
    const { fetchImpl } = rawFetch([{ text: '{"id":4}' }]);
    await expect(new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).tokenScopes('token')).resolves.toBeUndefined();
    const { fetchImpl: htmlFetch } = rawFetch([{ text: '<html>sign in</html>' }]);
    await expect(new GitLabClient(TOKEN_CREDENTIAL, htmlFetch).tokenScopes('oauth')).resolves.toBeUndefined();
  });

  it.each([403, 404])('leaves the scopes unknown when the server answers %i', async (status) => {
    const { fetchImpl } = rawFetch([{ status, text: '{"message":"no"}' }]);
    await expect(new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).tokenScopes('token')).resolves.toBeUndefined();
    await expect(new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).tokenScopes('oauth')).resolves.toBeUndefined();
  });

  it('throws a refused sign-in, which is not an answer about scopes', async () => {
    const { fetchImpl } = rawFetch([{ status: 401, text: '{"message":"401 Unauthorized"}' }]);
    await expect(new GitLabClient(TOKEN_CREDENTIAL, fetchImpl).tokenScopes('token')).rejects.toBeInstanceOf(GitLabHttpError);
  });
});
