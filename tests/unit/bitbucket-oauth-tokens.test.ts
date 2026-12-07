/**
 * Bitbucket browser sign-in tokens: reading the answer, trading a refresh token
 * through kangentic.com (which holds the client secret), and renewing a
 * sign-in before it lapses. The renewal must run once for overlapping callers,
 * save the new pair before it is used, and never touch a token.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { BitbucketHttpError } from '../../src/main/boards/adapters/bitbucket/bitbucket-error';
import { BITBUCKET_OAUTH_REFRESH_URL } from '../../src/main/boards/adapters/bitbucket/constants';
import type { BitbucketCredential } from '../../src/main/boards/adapters/bitbucket/credential-store';
import { clearBitbucketRenewals, freshBitbucketCredential } from '../../src/main/boards/adapters/bitbucket/fresh-credential';
import { parseBitbucketTokenAnswer, refreshBitbucketTokens } from '../../src/main/boards/adapters/bitbucket/oauth-tokens';

const ONE_HOUR_MS = 60 * 60 * 1000;
const NOW = Date.parse('2026-11-17T00:00:00.000Z');

const TOKEN_ANSWER = JSON.stringify({
  access_token: 'new-access',
  refresh_token: 'new-refresh',
  expires_in: 7200,
  scopes: 'repository pullrequest',
  token_type: 'bearer',
});

interface Captured {
  url: string;
  method: string | undefined;
  contentType: string | undefined;
  body: unknown;
}

function fakeFetch(status: number, text: string) {
  const requests: Captured[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    requests.push({ url: String(input), method: init?.method, contentType: headers['content-type'], body: JSON.parse(String(init?.body ?? 'null')) });
    return new Response(text, { status });
  }) as typeof fetch;
  return { fetchImpl, requests };
}

async function catchError(action: Promise<unknown>): Promise<unknown> {
  try {
    await action;
  } catch (error) {
    return error;
  }
  throw new Error('expected the call to reject');
}

describe('parseBitbucketTokenAnswer', () => {
  it('keeps the three fields a sign-in needs and computes expiresAt from expires_in', () => {
    expect(parseBitbucketTokenAnswer(TOKEN_ANSWER, NOW)).toEqual({
      accessToken: 'new-access',
      refreshToken: 'new-refresh',
      expiresAt: new Date(NOW + 7200 * 1000).toISOString(),
    });
  });

  it.each([
    ['is missing', { access_token: 'a', refresh_token: 'r' }],
    ['is zero', { access_token: 'a', refresh_token: 'r', expires_in: 0 }],
    ['is negative', { access_token: 'a', refresh_token: 'r', expires_in: -5 }],
    ['is not a number', { access_token: 'a', refresh_token: 'r', expires_in: '7200' }],
  ])('defaults to one hour when expires_in %s', (_label, answer) => {
    expect(parseBitbucketTokenAnswer(JSON.stringify(answer), NOW)?.expiresAt).toBe(new Date(NOW + ONE_HOUR_MS).toISOString());
  });

  it.each([
    ['no refresh token', { access_token: 'a' }],
    ['an empty refresh token', { access_token: 'a', refresh_token: '' }],
    ['no access token', { refresh_token: 'r' }],
    ['an empty access token', { access_token: '', refresh_token: 'r' }],
  ])('refuses an answer with %s', (_label, answer) => {
    expect(parseBitbucketTokenAnswer(JSON.stringify(answer), NOW)).toBeNull();
  });

  it('refuses text that is not JSON, and JSON that is not an object', () => {
    expect(parseBitbucketTokenAnswer('<html>oops</html>', NOW)).toBeNull();
    expect(parseBitbucketTokenAnswer('null', NOW)).toBeNull();
    expect(parseBitbucketTokenAnswer('"token"', NOW)).toBeNull();
  });
});

describe('refreshBitbucketTokens', () => {
  it('posts the refresh token as JSON to kangentic.com and returns the new pair', async () => {
    const { fetchImpl, requests } = fakeFetch(200, TOKEN_ANSWER);
    const tokens = await refreshBitbucketTokens('old-refresh', fetchImpl);
    expect(requests).toEqual([{
      url: BITBUCKET_OAUTH_REFRESH_URL,
      method: 'POST',
      contentType: 'application/json',
      body: { refresh_token: 'old-refresh' },
    }]);
    expect(tokens.accessToken).toBe('new-access');
    expect(tokens.refreshToken).toBe('new-refresh');
  });

  it('reads a revoked grant as a 401 with Bitbucket\'s own description, whatever 4xx carried it', async () => {
    // The body Bitbucket sends through kangentic.com for a refresh token it will not take
    // (tests/fixtures/sign-in-check-live-answers.json, bitbucketRefreshKnownClient).
    const { fetchImpl } = fakeFetch(400, '{"error": "invalid_request", "error_description": "Invalid refresh_token"}');
    const error = await catchError(refreshBitbucketTokens('revoked', fetchImpl));
    expect(error).toBeInstanceOf(BitbucketHttpError);
    expect((error as BitbucketHttpError).status).toBe(401);
    expect((error as BitbucketHttpError).providerMessage).toBe('Invalid refresh_token');
  });

  it('reads a 4xx with no JSON body as a refusal with no message', async () => {
    const { fetchImpl } = fakeFetch(403, '<html>Forbidden</html>');
    const error = await catchError(refreshBitbucketTokens('r', fetchImpl));
    expect((error as BitbucketHttpError).status).toBe(401);
    expect((error as BitbucketHttpError).providerMessage).toBeUndefined();
  });

  it.each([408, 429, 500, 503])('keeps a %i as the status it was, since it says nothing about the token', async (status) => {
    const { fetchImpl } = fakeFetch(status, JSON.stringify({ error: 'temporarily_unavailable' }));
    const error = await catchError(refreshBitbucketTokens('r', fetchImpl));
    expect(error).toBeInstanceOf(BitbucketHttpError);
    expect((error as BitbucketHttpError).status).toBe(status);
  });

  it('reads a 200 that is not a token answer as a 502', async () => {
    const { fetchImpl } = fakeFetch(200, JSON.stringify({ access_token: 'only-access' }));
    const error = await catchError(refreshBitbucketTokens('r', fetchImpl));
    expect(error).toBeInstanceOf(BitbucketHttpError);
    expect((error as BitbucketHttpError).status).toBe(502);
  });
});

describe('freshBitbucketCredential', () => {
  const OAUTH: BitbucketCredential = {
    site: 'https://bitbucket.org',
    method: 'oauth',
    secret: 'old-access',
    refreshToken: 'old-refresh',
    expiresAt: new Date(NOW + 2 * 60_000).toISOString(),
    account: 'Dev',
    savedAt: '2026-11-16T22:00:00.000Z',
  };
  const now = () => NOW;

  function refreshingFetch() {
    const calls: unknown[] = [];
    const fetchImpl = (async (_input: string | URL | Request, init?: RequestInit) => {
      calls.push(JSON.parse(String(init?.body)));
      return new Response(TOKEN_ANSWER, { status: 200 });
    }) as typeof fetch;
    return { fetchImpl, calls };
  }

  beforeEach(() => clearBitbucketRenewals());

  it('renews a sign-in inside the five minute margin once for overlapping callers, and saves the new pair', async () => {
    const saved: BitbucketCredential[] = [];
    const { fetchImpl, calls } = refreshingFetch();
    const dependencies = { fetchImpl, save: async (credential: BitbucketCredential) => { saved.push(credential); }, now };
    const [first, second] = await Promise.all([
      freshBitbucketCredential(OAUTH, dependencies),
      freshBitbucketCredential(OAUTH, dependencies),
    ]);
    expect(calls).toEqual([{ refresh_token: 'old-refresh' }]);
    expect(first.secret).toBe('new-access');
    expect(second.refreshToken).toBe('new-refresh');
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({
      site: 'https://bitbucket.org', secret: 'new-access', refreshToken: 'new-refresh', account: 'Dev', method: 'oauth',
      savedAt: new Date(NOW).toISOString(),
    });
  });

  // A renewal dates savedAt and expiresAt from one clock, the injected `now`, so a renewal due
  // check never reads a sign-in as fresher or staler than Bitbucket made it.
  it('stamps expiresAt from the same clock as savedAt', async () => {
    const saved: BitbucketCredential[] = [];
    const { fetchImpl } = refreshingFetch();
    await freshBitbucketCredential(OAUTH, { fetchImpl, save: async (credential) => { saved.push(credential); }, now });
    expect(saved[0].expiresAt).toBe(new Date(NOW + 7200 * 1000).toISOString());
  });

  it('saves the new pair before it returns it', async () => {
    const order: string[] = [];
    const fetchImpl = (async () => new Response(TOKEN_ANSWER, { status: 200 })) as typeof fetch;
    const renewed = await freshBitbucketCredential(OAUTH, {
      fetchImpl,
      save: async () => { order.push('saved'); },
      now,
    });
    order.push(`returned ${renewed.secret}`);
    expect(order).toEqual(['saved', 'returned new-access']);
  });

  it('hands a caller holding the replaced pair the renewed one without renewing again', async () => {
    const { fetchImpl, calls } = refreshingFetch();
    const dependencies = { fetchImpl, save: async () => {}, now };
    await freshBitbucketCredential(OAUTH, dependencies);
    const second = await freshBitbucketCredential(OAUTH, dependencies);
    expect(calls).toHaveLength(1);
    expect(second.secret).toBe('new-access');
  });

  it('still returns the pair Bitbucket now honors when the save fails', async () => {
    const { fetchImpl } = refreshingFetch();
    await expect(freshBitbucketCredential(OAUTH, {
      fetchImpl,
      save: async () => { throw new Error('disk full'); },
      now,
    })).rejects.toThrow('disk full');
    const again = await freshBitbucketCredential(OAUTH, { fetchImpl: vi.fn() as unknown as typeof fetch, save: async () => {}, now });
    expect(again.secret).toBe('new-access');
  });

  it('throws a revoked sign-in as a 401 with Bitbucket\'s text and saves nothing', async () => {
    const save = vi.fn();
    const fetchImpl = (async () => new Response(
      JSON.stringify({ error: 'invalid_request', error_description: 'Invalid refresh_token' }),
      { status: 400 },
    )) as typeof fetch;
    const failure = await freshBitbucketCredential(OAUTH, { fetchImpl, save, now }).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(BitbucketHttpError);
    expect((failure as BitbucketHttpError).status).toBe(401);
    expect((failure as BitbucketHttpError).providerMessage).toBe('Invalid refresh_token');
    expect(save).not.toHaveBeenCalled();
  });

  it('leaves a token, a sign-in with time left, and a sign-in with no refresh token as they are', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    const dependencies = { fetchImpl, save: vi.fn(), now };
    const apiToken: BitbucketCredential = { ...OAUTH, method: 'api-token', email: 'dev@example.com' };
    const httpToken: BitbucketCredential = { ...OAUTH, method: 'http-token', site: 'https://bitbucket.example.com' };
    const later = { ...OAUTH, expiresAt: new Date(NOW + 10 * 60_000).toISOString() };
    const noRefresh: BitbucketCredential = { ...OAUTH, refreshToken: undefined };
    for (const credential of [apiToken, httpToken, later, noRefresh]) {
      expect(await freshBitbucketCredential(credential, dependencies)).toBe(credential);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('renews a sign-in with plenty of time left only when forced', async () => {
    const { fetchImpl, calls } = refreshingFetch();
    const later = { ...OAUTH, expiresAt: new Date(NOW + 60 * 60_000).toISOString() };
    const dependencies = { fetchImpl, save: async () => {}, now };
    expect(await freshBitbucketCredential(later, dependencies)).toBe(later);
    expect(calls).toHaveLength(0);
    const forced = await freshBitbucketCredential(later, dependencies, { force: true });
    expect(forced.secret).toBe('new-access');
    expect(calls).toHaveLength(1);
  });
});
