/**
 * The Bitbucket REST client: how it signs requests in for each sign-in method,
 * which API root each host gets, how it pages, what it retries, and what it does
 * with Bitbucket's error bodies (shown to people as sent). The error bodies are
 * the shapes Cloud, Data Center and the OAuth endpoint send.
 */
import { describe, expect, it } from 'vitest';
import { BitbucketClient } from '../../src/main/boards/adapters/bitbucket/client';
import { BitbucketHttpError, bitbucketMessageFrom, isAuthRefusal } from '../../src/main/boards/adapters/bitbucket/bitbucket-error';
import type { BitbucketCredential } from '../../src/main/boards/adapters/bitbucket/credential-store';
import { RefusalError } from '../../src/shared/error-reporting/refusal';

const SAVED_AT = '2026-11-17T00:00:00.000Z';

const API_TOKEN: BitbucketCredential = {
  site: 'https://bitbucket.org', method: 'api-token', secret: 'atlassian-token', email: 'dev@example.com', account: 'Dev', savedAt: SAVED_AT,
};
const BROWSER_SIGN_IN: BitbucketCredential = {
  site: 'https://bitbucket.org', method: 'oauth', secret: 'oauth-access', refreshToken: 'oauth-refresh', account: 'Dev', savedAt: SAVED_AT,
};
const HTTP_TOKEN: BitbucketCredential = {
  site: 'https://bitbucket.example.com', method: 'http-token', secret: 'dc-token', account: 'dev', savedAt: SAVED_AT,
};
const HTTP_TOKEN_IN_CONTEXT: BitbucketCredential = { ...HTTP_TOKEN, site: 'https://example.com/bitbucket' };

interface Answer {
  status?: number;
  body?: unknown;
  text?: string;
  headers?: Record<string, string>;
}

interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | null;
}

/** A fetch that answers in order from `answers` (the last repeats), recording every request. */
function sequenceFetch(answers: Answer[]) {
  const requests: Recorded[] = [];
  let index = 0;
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    requests.push({
      url: String(input),
      method: init?.method ?? 'GET',
      headers: (init?.headers ?? {}) as Record<string, string>,
      body: typeof init?.body === 'string' ? init.body : null,
    });
    const answer = answers[Math.min(index, answers.length - 1)];
    index++;
    return new Response(answer.text ?? JSON.stringify(answer.body ?? {}), { status: answer.status ?? 200, headers: answer.headers });
  }) as typeof fetch;
  return { fetchImpl, requests };
}

describe('BitbucketClient addressing', () => {
  it('reads Cloud at api.bitbucket.org and Data Center under the server, context path included', () => {
    const cloud = new BitbucketClient(API_TOKEN, sequenceFetch([{}]).fetchImpl);
    expect(cloud.flavor).toBe('cloud');
    expect(cloud.apiBase).toBe('https://api.bitbucket.org/2.0');
    expect(cloud.hostLabel).toBe('bitbucket.org');
    const dataCenter = new BitbucketClient(HTTP_TOKEN_IN_CONTEXT, sequenceFetch([{}]).fetchImpl);
    expect(dataCenter.flavor).toBe('data-center');
    expect(dataCenter.apiBase).toBe('https://example.com/bitbucket/rest/api/1.0');
    expect(dataCenter.hostLabel).toBe('example.com');
  });

  it('treats a differently cased bitbucket.org as Cloud', () => {
    expect(new BitbucketClient({ ...API_TOKEN, site: 'https://Bitbucket.org' }).flavor).toBe('cloud');
  });
});

describe('BitbucketClient authorization', () => {
  it('sends a Cloud API token as Basic email:token', () => {
    const header = new BitbucketClient(API_TOKEN).authorizationHeaders().Authorization;
    expect(header).toBe(`Basic ${Buffer.from('dev@example.com:atlassian-token', 'utf8').toString('base64')}`);
  });

  it('sends a Data Center HTTP access token and a browser sign-in as Bearer', () => {
    expect(new BitbucketClient(HTTP_TOKEN).authorizationHeaders()).toEqual({ Authorization: 'Bearer dc-token' });
    expect(new BitbucketClient(BROWSER_SIGN_IN).authorizationHeaders()).toEqual({ Authorization: 'Bearer oauth-access' });
  });

  it('puts the header on the wire for a read, a text read and a send', async () => {
    const { fetchImpl, requests } = sequenceFetch([{ body: { ok: true } }, { text: 'log' }, { status: 201, body: { id: 1 } }]);
    const client = new BitbucketClient(HTTP_TOKEN, fetchImpl);
    await client.request('/projects');
    await client.requestText('/log');
    await client.send('/pull-requests', {});
    expect(requests.map((request) => request.headers.Authorization)).toEqual(['Bearer dc-token', 'Bearer dc-token', 'Bearer dc-token']);
  });
});

describe('BitbucketClient.request', () => {
  it('reads against the API root, repeating a list-valued parameter and skipping an undefined one', async () => {
    const { fetchImpl, requests } = sequenceFetch([{ body: {} }]);
    await new BitbucketClient(API_TOKEN, fetchImpl).request('/repositories/acme/web/pullrequests', {
      state: ['OPEN', 'MERGED'], pagelen: 10, sort: undefined,
    });
    const url = new URL(requests[0].url);
    expect(url.origin + url.pathname).toBe('https://api.bitbucket.org/2.0/repositories/acme/web/pullrequests');
    expect(url.searchParams.getAll('state')).toEqual(['OPEN', 'MERGED']);
    expect(url.searchParams.get('pagelen')).toBe('10');
    expect(url.searchParams.has('sort')).toBe(false);
  });

  it('reads a path on the server itself, outside the API root', async () => {
    const { fetchImpl, requests } = sequenceFetch([{ body: {} }]);
    await new BitbucketClient(HTTP_TOKEN, fetchImpl).requestOnSite('/rest/build-status/1.0/commits/abc');
    expect(requests[0].url).toBe('https://bitbucket.example.com/rest/build-status/1.0/commits/abc');
  });

  it('returns the status and headers beside the body', async () => {
    const { fetchImpl } = sequenceFetch([{ status: 202, body: { a: 1 }, headers: { 'x-ausername': 'dev' } }]);
    const answer = await new BitbucketClient(HTTP_TOKEN, fetchImpl).request<{ a: number }>('/x');
    expect(answer.status).toBe(202);
    expect(answer.data).toEqual({ a: 1 });
    expect(answer.headers.get('x-ausername')).toBe('dev');
  });

  it('refuses a 200 whose body is a web page, naming the host', async () => {
    const { fetchImpl } = sequenceFetch([{ text: '<html>Sign in to continue</html>' }]);
    const error = await new BitbucketClient(HTTP_TOKEN, fetchImpl).request('/x').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(RefusalError);
    expect((error as RefusalError).message).toBe('bitbucket.example.com did not answer like Bitbucket.');
  });

  it.each([
    [401, { type: 'error', error: { message: 'Token is invalid or expired' } }, 'Token is invalid or expired'],
    [403, { type: 'error', error: { message: 'Your credentials lack one or more required privilege scopes.', detail: { required: ['repository'] } } }, 'Your credentials lack one or more required privilege scopes.'],
    [400, { type: 'error', error: { message: 'Bad request', detail: 'Branch is missing.', fields: { title: ['is required', 'is too short'] } } }, 'Bad request Branch is missing. title: is required, is too short'],
    [401, { errors: [{ context: null, message: 'Authentication failed. Please check your credentials.', exceptionName: 'com.atlassian.bitbucket.auth.IncorrectPasswordAuthenticationException' }] }, 'Authentication failed. Please check your credentials.'],
    [409, { errors: [{ message: 'First problem' }, { message: 'Second problem' }] }, 'First problem; Second problem'],
  ])('keeps Bitbucket\'s own text for a %i', async (status, body, message) => {
    const { fetchImpl } = sequenceFetch([{ status, body }]);
    const error = await new BitbucketClient(API_TOKEN, fetchImpl).request('/x').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BitbucketHttpError);
    expect((error as BitbucketHttpError).status).toBe(status);
    expect((error as BitbucketHttpError).providerMessage).toBe(message);
  });

  it('leaves a non-JSON error body with its status alone', async () => {
    const { fetchImpl } = sequenceFetch([{ status: 404, text: '<html>Not found</html>' }]);
    const error = await new BitbucketClient(API_TOKEN, fetchImpl).request('/x').catch((caught: unknown) => caught);
    expect((error as BitbucketHttpError).providerMessage).toBeUndefined();
    expect((error as BitbucketHttpError).message).toBe('Bitbucket request failed (404)');
  });

  it('does not retry a 404', async () => {
    const { fetchImpl, requests } = sequenceFetch([{ status: 404, body: { type: 'error', error: { message: 'No such repository' } } }]);
    await expect(new BitbucketClient(API_TOKEN, fetchImpl).request('/x')).rejects.toBeInstanceOf(BitbucketHttpError);
    expect(requests).toHaveLength(1);
  });

  it('waits out a 429 and tries again', async () => {
    const { fetchImpl, requests } = sequenceFetch([
      { status: 429, body: { type: 'error', error: { message: 'Too many requests' } }, headers: { 'retry-after': '0' } },
      { body: { ok: true } },
    ]);
    const answer = await new BitbucketClient(API_TOKEN, fetchImpl).request('/x');
    expect(answer.data).toEqual({ ok: true });
    expect(requests).toHaveLength(2);
  });

  it('retries a 503 and succeeds on the next answer', async () => {
    const { fetchImpl, requests } = sequenceFetch([
      { status: 503, body: { errors: [{ message: 'Maintenance' }] }, headers: { 'retry-after': '0' } },
      { body: { ok: true } },
    ]);
    await new BitbucketClient(HTTP_TOKEN, fetchImpl).request('/x');
    expect(requests).toHaveLength(2);
  });

  it('gives up after three 500s with the last BitbucketHttpError', async () => {
    const { fetchImpl, requests } = sequenceFetch([{ status: 500, body: {}, headers: { 'retry-after': '0' } }]);
    const error = await new BitbucketClient(HTTP_TOKEN, fetchImpl).request('/x').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(BitbucketHttpError);
    expect((error as BitbucketHttpError).status).toBe(500);
    expect(requests).toHaveLength(3);
  });

  it('does not retry a 401, a refusal of the sign-in itself', async () => {
    const { fetchImpl, requests } = sequenceFetch([{ status: 401, body: {} }]);
    const error = await new BitbucketClient(HTTP_TOKEN, fetchImpl).request('/x').catch((caught: unknown) => caught);
    expect(isAuthRefusal(error)).toBe(true);
    expect(requests).toHaveLength(1);
  });
});

describe('BitbucketClient.send', () => {
  it('posts the body as JSON and returns Bitbucket\'s answer', async () => {
    const { fetchImpl, requests } = sequenceFetch([{ status: 201, body: { id: 31 } }]);
    const created = await new BitbucketClient(API_TOKEN, fetchImpl).send('/repositories/a/b/pullrequests', { title: 'x' });
    expect(created).toEqual({ id: 31 });
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({
      url: 'https://api.bitbucket.org/2.0/repositories/a/b/pullrequests', method: 'POST', body: '{"title":"x"}',
    });
    expect(requests[0].headers['content-type']).toBe('application/json');
  });

  // A create that failed on the server may still have happened: a second post would make two.
  it('never sends a create twice, even after a 503 or a 429', async () => {
    for (const status of [503, 429]) {
      const { fetchImpl, requests } = sequenceFetch([{ status, body: {}, headers: { 'retry-after': '0' } }]);
      const error = await new BitbucketClient(API_TOKEN, fetchImpl).send('/x', {}).catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(BitbucketHttpError);
      expect(requests).toHaveLength(1);
    }
  });

  it('keeps Bitbucket\'s refusal text for the agent', async () => {
    const { fetchImpl } = sequenceFetch([{ status: 409, body: { errors: [{ message: 'Only one pull request may be open for a given source and target branch' }] } }]);
    const error = await new BitbucketClient(HTTP_TOKEN, fetchImpl).send('/x', {}).catch((caught: unknown) => caught);
    expect((error as BitbucketHttpError).status).toBe(409);
    expect((error as BitbucketHttpError).providerMessage).toBe('Only one pull request may be open for a given source and target branch');
  });

  it('reads a 2xx page that is not JSON as a refusal, not a defect', async () => {
    const { fetchImpl } = sequenceFetch([{ text: '<html>proxy</html>' }]);
    await expect(new BitbucketClient(API_TOKEN, fetchImpl).send('/x', {})).rejects.toBeInstanceOf(RefusalError);
  });
});

describe('BitbucketClient.requestText', () => {
  it('returns a log as text, asking for an octet stream, and null for one that is gone', async () => {
    const { fetchImpl, requests } = sequenceFetch([{ text: 'line one\nline two\n' }, { status: 404, body: {} }]);
    const client = new BitbucketClient(API_TOKEN, fetchImpl);
    await expect(client.requestText('/a/log')).resolves.toBe('line one\nline two\n');
    await expect(client.requestText('/b/log')).resolves.toBeNull();
    expect(requests[0].headers.accept).toBe('application/octet-stream');
  });

  it('retries a 503 and throws any other error status', async () => {
    const retried = sequenceFetch([{ status: 503, body: {}, headers: { 'retry-after': '0' } }, { text: 'ok' }]);
    await expect(new BitbucketClient(API_TOKEN, retried.fetchImpl).requestText('/x')).resolves.toBe('ok');
    expect(retried.requests).toHaveLength(2);
    const refused = sequenceFetch([{ status: 403, body: { type: 'error', error: { message: 'no' } } }]);
    await expect(new BitbucketClient(API_TOKEN, refused.fetchImpl).requestText('/x')).rejects.toBeInstanceOf(BitbucketHttpError);
  });
});

describe('BitbucketClient.paginate on Cloud', () => {
  it('asks for the largest page and follows next while it stays on the API origin', async () => {
    const second = 'https://api.bitbucket.org/2.0/repositories/a/b/pullrequests?page=2';
    const { fetchImpl, requests } = sequenceFetch([
      { body: { values: [1, 2], next: second } },
      { body: { values: [3] } },
    ]);
    const items = await new BitbucketClient(API_TOKEN, fetchImpl).paginate<number>('/repositories/a/b/pullrequests', { state: 'OPEN' });
    expect(items).toEqual([1, 2, 3]);
    expect(requests).toHaveLength(2);
    const first = new URL(requests[0].url);
    expect(first.searchParams.get('pagelen')).toBe('50');
    expect(first.searchParams.get('state')).toBe('OPEN');
    expect(requests[1].url).toBe(second);
  });

  it('never sends the token to a next link on another host', async () => {
    const { fetchImpl, requests } = sequenceFetch([
      { body: { values: [1], next: 'https://evil.example.com/2.0/steal' } },
    ]);
    const items = await new BitbucketClient(API_TOKEN, fetchImpl).paginate<number>('/x');
    expect(items).toEqual([1]);
    expect(requests).toHaveLength(1);
  });

  it('stops at maxItems without reading further pages', async () => {
    const next = 'https://api.bitbucket.org/2.0/x?page=2';
    const { fetchImpl, requests } = sequenceFetch([{ body: { values: [1, 2, 3], next } }]);
    expect(await new BitbucketClient(API_TOKEN, fetchImpl).paginate<number>('/x', {}, 2)).toEqual([1, 2]);
    expect(requests).toHaveLength(1);
  });

  it('refuses an answer with no values list', async () => {
    const { fetchImpl } = sequenceFetch([{ body: { message: 'not a page' } }]);
    await expect(new BitbucketClient(API_TOKEN, fetchImpl).paginate('/x')).rejects.toBeInstanceOf(RefusalError);
  });
});

describe('BitbucketClient.paginate on Data Center', () => {
  it('pages by start until isLastPage, with the largest limit', async () => {
    const { fetchImpl, requests } = sequenceFetch([
      { body: { values: [1, 2], isLastPage: false, nextPageStart: 2 } },
      { body: { values: [3], isLastPage: true } },
    ]);
    const items = await new BitbucketClient(HTTP_TOKEN, fetchImpl).paginate<number>('/projects/K/repos/r/pull-requests', { state: 'OPEN' });
    expect(items).toEqual([1, 2, 3]);
    const params = requests.map((request) => Object.fromEntries(new URL(request.url).searchParams));
    expect(params).toEqual([
      { limit: '100', state: 'OPEN', start: '0' },
      { limit: '100', state: 'OPEN', start: '2' },
    ]);
  });

  it('stops when the answer is not marked as having more, or names no next start', async () => {
    const lastPage = sequenceFetch([{ body: { values: [1] } }]);
    expect(await new BitbucketClient(HTTP_TOKEN, lastPage.fetchImpl).paginate<number>('/x')).toEqual([1]);
    expect(lastPage.requests).toHaveLength(1);
    const noStart = sequenceFetch([{ body: { values: [1], isLastPage: false } }]);
    expect(await new BitbucketClient(HTTP_TOKEN, noStart.fetchImpl).paginate<number>('/x')).toEqual([1]);
    expect(noStart.requests).toHaveLength(1);
  });

  it('trims to maxItems and refuses an answer with no values list', async () => {
    const { fetchImpl } = sequenceFetch([{ body: { values: [1, 2, 3], isLastPage: true } }]);
    expect(await new BitbucketClient(HTTP_TOKEN, fetchImpl).paginate<number>('/x', {}, 2)).toEqual([1, 2]);
    const refused = sequenceFetch([{ body: {} }]);
    await expect(new BitbucketClient(HTTP_TOKEN, refused.fetchImpl).paginate('/x')).rejects.toBeInstanceOf(RefusalError);
  });
});

describe('BitbucketClient.currentUser', () => {
  it('names a Cloud account by its display name, then nickname, then username', async () => {
    const answers = [
      { display_name: 'Dev Person', nickname: 'dev' },
      { display_name: '', nickname: 'dev' },
      { username: 'legacy' },
    ];
    const names: string[] = [];
    for (const body of answers) {
      const { fetchImpl, requests } = sequenceFetch([{ body }]);
      names.push((await new BitbucketClient(API_TOKEN, fetchImpl).currentUser()).account);
      expect(requests[0].url).toBe('https://api.bitbucket.org/2.0/user');
    }
    expect(names).toEqual(['Dev Person', 'dev', 'legacy']);
  });

  it('falls back to the host when Cloud names nobody', async () => {
    const { fetchImpl } = sequenceFetch([{ body: {} }]);
    expect((await new BitbucketClient(API_TOKEN, fetchImpl).currentUser()).account).toBe('bitbucket.org');
  });

  it('reads a Data Center user from X-AUSERNAME on the inbox count, a call that refuses anonymous callers', async () => {
    const { fetchImpl, requests } = sequenceFetch([{ body: { count: 0 }, headers: { 'x-ausername': 'dev' } }]);
    expect((await new BitbucketClient(HTTP_TOKEN, fetchImpl).currentUser()).account).toBe('dev');
    expect(requests[0].url).toBe('https://bitbucket.example.com/rest/api/1.0/inbox/pull-requests/count');
  });

  it('falls back to the host when Data Center sends no user header', async () => {
    const { fetchImpl } = sequenceFetch([{ body: { count: 0 } }]);
    expect((await new BitbucketClient(HTTP_TOKEN, fetchImpl).currentUser()).account).toBe('bitbucket.example.com');
  });
});

describe('bitbucketMessageFrom', () => {
  it('reads an OAuth refusal description before its code', () => {
    expect(bitbucketMessageFrom({ error: 'invalid_grant', error_description: 'Invalid refresh_token' })).toBe('Invalid refresh_token');
    expect(bitbucketMessageFrom({ error: 'invalid_request' })).toBe('invalid_request');
  });

  it('reads a bare message and gives nothing for a body with no text', () => {
    expect(bitbucketMessageFrom({ message: 'Not Found' })).toBe('Not Found');
    expect(bitbucketMessageFrom({ errors: [] })).toBeUndefined();
    expect(bitbucketMessageFrom(null)).toBeUndefined();
    expect(bitbucketMessageFrom('text')).toBeUndefined();
  });
});
