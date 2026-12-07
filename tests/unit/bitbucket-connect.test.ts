/**
 * Connect Bitbucket in main: a token or a browser sign-in is checked against the
 * server by asking who it signs in as, saved only when Bitbucket accepts it, and
 * Bitbucket's refusal comes back with its own text so the dialog shows it as sent.
 *
 * The browser sign-in's return runs over a real loopback listener, with
 * kangentic.com's side played by `helpers/kangentic-token-service.ts`. Nothing
 * else exercises that handoff while the client id is empty.
 */
import http from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  ipcMain: { handle: vi.fn() },
  shell: { openExternal: vi.fn() },
}));

const constants = vi.hoisted(() => ({ signInAvailable: false }));
vi.mock('../../src/main/boards/adapters/bitbucket/constants', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/main/boards/adapters/bitbucket/constants')>();
  return { ...original, isBitbucketSignInAvailable: () => constants.signInAvailable };
});

const { connectBitbucketToken, detectBitbucketServer, normalizeBitbucketBase, signInToBitbucket } =
  await import('../../src/main/boards/adapters/bitbucket/ipc-handlers');
const { clearBitbucketProbeCache } = await import('../../src/main/boards/adapters/bitbucket/instance');
const { buildBitbucketAuthorizeUrl, cancelBitbucketSignIn, describeBitbucketSignInError, signInWithBitbucket } =
  await import('../../src/main/boards/adapters/bitbucket/oauth');
const { serviceRedirect } = await import('./helpers/kangentic-token-service');
type BitbucketCredential = import('../../src/main/boards/adapters/bitbucket/credential-store').BitbucketCredential;

type Answer = { status: number; body: unknown; headers?: Record<string, string> };

function fakeServer(answers: Record<string, Answer>) {
  const asked: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    const url = String(input);
    asked.push(url);
    const answer = answers[url] ?? { status: 404, body: { type: 'error', error: { message: 'Not found' } } };
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: answer.headers });
  }) as typeof fetch;
  return { fetchImpl, asked };
}

const PROPERTIES = 'https://bitbucket.example.com/rest/api/1.0/application-properties';
const INBOX = 'https://bitbucket.example.com/rest/api/1.0/inbox/pull-requests/count';
const CLOUD_USER = 'https://api.bitbucket.org/2.0/user';
const DATA_CENTER_PROBE: Answer = { status: 200, body: { version: '8.19.4', displayName: 'Bitbucket' } };

beforeEach(() => {
  clearBitbucketProbeCache();
  constants.signInAvailable = false;
});

describe('normalizeBitbucketBase', () => {
  it('lowercases the host, adds https and drops a trailing slash', () => {
    expect(normalizeBitbucketBase('Bitbucket.Example.com/')).toBe('https://bitbucket.example.com');
  });

  it('keeps a port and a context path', () => {
    expect(normalizeBitbucketBase('https://example.com:7990/bitbucket/')).toBe('https://example.com:7990/bitbucket');
  });

  it('cuts a pasted page link back to the context path in front of Bitbucket\'s own routes', () => {
    expect(normalizeBitbucketBase('https://example.com/bitbucket/projects/PROJ/repos/api/browse')).toBe('https://example.com/bitbucket');
    expect(normalizeBitbucketBase('https://bitbucket.example.com/dashboard')).toBe('https://bitbucket.example.com');
    expect(normalizeBitbucketBase('https://bitbucket.example.com/users/dev/repos/notes')).toBe('https://bitbucket.example.com');
  });

  it('treats any bitbucket.org link, www included, as bitbucket.org over https', () => {
    expect(normalizeBitbucketBase('http://www.bitbucket.org/acme/web')).toBe('https://bitbucket.org');
    expect(normalizeBitbucketBase('bitbucket.org')).toBe('https://bitbucket.org');
  });

  it('returns null for text that is no address', () => {
    expect(normalizeBitbucketBase('')).toBeNull();
    expect(normalizeBitbucketBase('   ')).toBeNull();
  });
});

describe('detectBitbucketServer', () => {
  it('offers the browser sign-in on bitbucket.org only in a build with a client id', async () => {
    const { fetchImpl } = fakeServer({});
    expect(await detectBitbucketServer('bitbucket.org', fetchImpl)).toEqual({ ok: true, site: 'https://bitbucket.org', deployment: 'cloud', signInAvailable: false });
    constants.signInAvailable = true;
    expect(await detectBitbucketServer('https://bitbucket.org/', fetchImpl)).toMatchObject({ signInAvailable: true });
  });

  it('never offers it on a Data Center server', async () => {
    constants.signInAvailable = true;
    const { fetchImpl } = fakeServer({ [PROPERTIES]: DATA_CENTER_PROBE });
    expect(await detectBitbucketServer('bitbucket.example.com', fetchImpl)).toEqual({
      ok: true, site: 'https://bitbucket.example.com', deployment: 'datacenter', signInAvailable: false,
    });
  });

  it('says when the server is not Bitbucket, and when it is no address', async () => {
    const { fetchImpl } = fakeServer({});
    expect(await detectBitbucketServer('jira.example.com', fetchImpl)).toEqual({ ok: false, code: 'not-bitbucket', site: 'jira.example.com' });
    expect(await detectBitbucketServer('', fetchImpl)).toEqual({ ok: false, code: 'invalid' });
  });

  it('says when the server does not answer, with the errno', async () => {
    const fetchImpl = (async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }); }) as typeof fetch;
    expect(await detectBitbucketServer('down.example.com', fetchImpl)).toEqual({ ok: false, code: 'unreachable', site: 'down.example.com', detail: 'ENOTFOUND' });
  });
});

describe('connectBitbucketToken', () => {
  it('saves a Cloud API token Bitbucket accepts, with the email, under bitbucket.org, named by the account', async () => {
    const saved: BitbucketCredential[] = [];
    const { fetchImpl } = fakeServer({ [CLOUD_USER]: { status: 200, body: { display_name: 'Dev Person' } } });
    const result = await connectBitbucketToken(
      { site: 'bitbucket.org', token: ' atlassian-token ', email: ' dev@example.com ' },
      fetchImpl,
      async (credential) => { saved.push(credential); },
    );
    expect(result).toEqual({ ok: true, site: 'bitbucket.org', account: 'Dev Person' });
    expect(saved).toHaveLength(1);
    expect(saved[0]).toMatchObject({ site: 'https://bitbucket.org', method: 'api-token', secret: 'atlassian-token', email: 'dev@example.com', account: 'Dev Person' });
    expect(Number.isNaN(Date.parse(saved[0].savedAt))).toBe(false);
  });

  it('saves a Data Center HTTP access token under its server, named by the user slug', async () => {
    const saved: BitbucketCredential[] = [];
    const { fetchImpl } = fakeServer({
      [PROPERTIES]: DATA_CENTER_PROBE,
      [INBOX]: { status: 200, body: { count: 0 }, headers: { 'x-ausername': 'dev' } },
    });
    const result = await connectBitbucketToken(
      { site: 'https://bitbucket.example.com/projects/PROJ/repos/api', token: 'dc-token' },
      fetchImpl,
      async (credential) => { saved.push(credential); },
    );
    expect(result).toEqual({ ok: true, site: 'bitbucket.example.com', account: 'dev' });
    expect(saved[0]).toMatchObject({ site: 'https://bitbucket.example.com', method: 'http-token', secret: 'dc-token', account: 'dev' });
    expect('email' in saved[0]).toBe(false);
  });

  it('refuses a Cloud token with no email before asking Bitbucket, saving nothing', async () => {
    const save = vi.fn();
    const { fetchImpl, asked } = fakeServer({});
    expect(await connectBitbucketToken({ site: 'bitbucket.org', token: 'atlassian-token', email: '  ' }, fetchImpl, save))
      .toEqual({ ok: false, code: 'invalid', site: 'bitbucket.org' });
    expect(asked).toEqual([]);
    expect(save).not.toHaveBeenCalled();
  });

  it('refuses an empty token before asking anyone', async () => {
    const { fetchImpl, asked } = fakeServer({});
    expect(await connectBitbucketToken({ site: 'bitbucket.org', token: '  ' }, fetchImpl)).toEqual({ ok: false, code: 'invalid' });
    expect(asked).toEqual([]);
  });

  it('returns Bitbucket\'s refusal as sent, for a 401 and for a 403 scope refusal, and saves nothing', async () => {
    for (const status of [401, 403]) {
      const save = vi.fn();
      const message = status === 401 ? 'Token is invalid or expired' : 'Your credentials lack one or more required privilege scopes.';
      const { fetchImpl } = fakeServer({ [CLOUD_USER]: { status, body: { type: 'error', error: { message } } } });
      expect(await connectBitbucketToken({ site: 'bitbucket.org', token: 't', email: 'dev@example.com' }, fetchImpl, save))
        .toEqual({ ok: false, code: 'rejected', site: 'bitbucket.org', message });
      expect(save).not.toHaveBeenCalled();
    }
  });

  it('returns a Data Center refusal in its own error shape', async () => {
    const save = vi.fn();
    const { fetchImpl } = fakeServer({
      [PROPERTIES]: DATA_CENTER_PROBE,
      [INBOX]: { status: 401, body: { errors: [{ message: 'Authentication failed. Please check your credentials.' }] } },
    });
    expect(await connectBitbucketToken({ site: 'bitbucket.example.com', token: 'bad' }, fetchImpl, save))
      .toEqual({ ok: false, code: 'rejected', site: 'bitbucket.example.com', message: 'Authentication failed. Please check your credentials.' });
    expect(save).not.toHaveBeenCalled();
  });

  it('reports a network failure on the user call as unreachable with its errno', async () => {
    const save = vi.fn();
    const fetchImpl = (async () => { throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } }); }) as typeof fetch;
    // bitbucket.org is never probed, so the first request is the user call.
    expect(await connectBitbucketToken({ site: 'bitbucket.org', token: 't', email: 'dev@example.com' }, fetchImpl, save))
      .toMatchObject({ ok: false, code: 'unreachable', detail: 'ECONNREFUSED' });
    expect(save).not.toHaveBeenCalled();
  });

  it('reports a 502 on the user call as unreachable with the status', async () => {
    const save = vi.fn();
    const { fetchImpl } = fakeServer({ [CLOUD_USER]: { status: 502, body: {} } });
    expect(await connectBitbucketToken({ site: 'bitbucket.org', token: 't', email: 'dev@example.com' }, fetchImpl, save))
      .toMatchObject({ ok: false, code: 'unreachable', detail: '502' });
    expect(save).not.toHaveBeenCalled();
  });

  it('answers not-bitbucket, not a rejection, when the user call is a 2xx web page', async () => {
    const save = vi.fn();
    const fetchImpl = (async () => new Response('<html><body>Sign in to continue</body></html>', {
      status: 200, headers: { 'content-type': 'text/html' },
    })) as typeof fetch;
    expect(await connectBitbucketToken({ site: 'bitbucket.org', token: 't', email: 'dev@example.com' }, fetchImpl, save))
      .toMatchObject({ ok: false, code: 'not-bitbucket' });
    expect(save).not.toHaveBeenCalled();
  });

  it('carries a failed detection through, saving nothing', async () => {
    const save = vi.fn();
    const { fetchImpl } = fakeServer({});
    expect(await connectBitbucketToken({ site: 'jira.example.com', token: 't' }, fetchImpl, save))
      .toEqual({ ok: false, code: 'not-bitbucket', site: 'jira.example.com', detail: undefined });
    expect(save).not.toHaveBeenCalled();
  });
});

describe('signInToBitbucket', () => {
  const tokens = { accessToken: 'access', refreshToken: 'refresh', expiresAt: '2026-11-17T02:00:00.000Z' };

  it('refuses in a build without the client id, opening no browser', async () => {
    const signIn = vi.fn();
    expect(await signInToBitbucket({ signIn })).toEqual({ ok: false, code: 'invalid', site: 'bitbucket.org' });
    expect(signIn).not.toHaveBeenCalled();
  });

  it('saves the sign-in as an OAuth credential once Bitbucket accepts its token', async () => {
    constants.signInAvailable = true;
    const saved: BitbucketCredential[] = [];
    const { fetchImpl, asked } = fakeServer({ [CLOUD_USER]: { status: 200, body: { display_name: 'Dev Person' } } });
    const result = await signInToBitbucket({
      signIn: async () => ({ ok: true, value: tokens }),
      fetchImpl,
      save: async (credential) => { saved.push(credential); },
    });
    expect(result).toEqual({ ok: true, site: 'bitbucket.org', account: 'Dev Person' });
    expect(asked).toEqual([CLOUD_USER]);
    expect(saved[0]).toMatchObject({
      site: 'https://bitbucket.org', method: 'oauth', secret: 'access', refreshToken: 'refresh', expiresAt: tokens.expiresAt, account: 'Dev Person',
    });
  });

  it('saves nothing when Bitbucket refuses the new token', async () => {
    constants.signInAvailable = true;
    const save = vi.fn();
    const { fetchImpl } = fakeServer({ [CLOUD_USER]: { status: 401, body: { type: 'error', error: { message: 'Invalid token' } } } });
    expect(await signInToBitbucket({ signIn: async () => ({ ok: true, value: tokens }), fetchImpl, save }))
      .toEqual({ ok: false, code: 'rejected', site: 'bitbucket.org', message: 'Invalid token' });
    expect(save).not.toHaveBeenCalled();
  });

  it('reports a failed sign-in with its message', async () => {
    constants.signInAvailable = true;
    expect(await signInToBitbucket({ signIn: async () => ({ ok: false, cancelled: false, error: 'boom' }) }))
      .toEqual({ ok: false, code: 'sign-in-failed', message: 'boom' });
  });

  it('reports a cancel as cancelled, not as a failure', async () => {
    constants.signInAvailable = true;
    expect(await signInToBitbucket({ signIn: async () => ({ ok: false, cancelled: true }) }))
      .toEqual({ ok: false, code: 'cancelled' });
  });
});

describe('signInWithBitbucket, the return from kangentic.com', () => {
  // kangentic.com's side of the handoff, written out: a change to either value here
  // is a change the website has to make too.
  const CALLBACK_PATH = '/bitbucket/callback';
  const SEAL_INFO = 'kangentic-bitbucket-oauth-v1';
  const NOW = Date.parse('2026-11-17T00:00:00.000Z');
  const ANSWER = JSON.stringify({ access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 7200 });

  function get(url: string): Promise<number> {
    return new Promise((resolve, reject) => {
      http.get(url, { agent: false }, (response) => {
        response.resume();
        resolve(response.statusCode ?? 0);
      }).on('error', reject);
    });
  }

  /** Start a sign-in and resolve with the `state` the consent page carries to kangentic.com. */
  function startSignIn() {
    constants.signInAvailable = true;
    let resolveState: (state: string) => void = () => {};
    const state = new Promise<string>((resolve) => { resolveState = resolve; });
    const result = signInWithBitbucket({
      openExternal: async (url) => resolveState(new URL(url).searchParams.get('state') ?? ''),
      timeoutMs: 10_000,
      now: () => NOW,
    });
    return { state, result };
  }

  afterEach(() => {
    cancelBitbucketSignIn();
  });

  it('opens the tokens sealed to this attempt', async () => {
    const { state, result } = startSignIn();
    const redirect = await serviceRedirect(await state, CALLBACK_PATH, { plaintext: ANSWER, info: SEAL_INFO });
    expect(await get(redirect)).toBe(200);
    await expect(result).resolves.toEqual({
      ok: true,
      value: { accessToken: 'access-1', refreshToken: 'refresh-1', expiresAt: new Date(NOW + 7200 * 1000).toISOString() },
    });
  });

  it('keeps waiting through a forged error with the wrong nonce', async () => {
    const { state, result } = startSignIn();
    const real = new URL(await serviceRedirect(await state, CALLBACK_PATH, { plaintext: ANSWER, info: SEAL_INFO }));
    expect(await get(`http://127.0.0.1:${real.port}${CALLBACK_PATH}?error=access_denied&nonce=forged`)).toBe(400);
    expect(await get(real.toString())).toBe(200);
    expect((await result).ok).toBe(true);
  });

  it.each([
    ['a declined approval', { error: 'access_denied' }, 'Bitbucket sign-in was declined.'],
    ['an answer sealed for another provider', { plaintext: ANSWER, info: 'kangentic-jira-oauth-v1' }, "Kangentic's sign-in service failed."],
    ['an answer with no refresh token', { plaintext: JSON.stringify({ access_token: 'access-1' }), info: SEAL_INFO }, "Bitbucket's answer had no refresh token."],
  ])('ends %s with its line', async (_name, outcome, line) => {
    const { state, result } = startSignIn();
    await get(await serviceRedirect(await state, CALLBACK_PATH, outcome));
    await expect(result).resolves.toEqual({ ok: false, cancelled: false, error: line });
  });

  it('opens no browser in a build without the client id', async () => {
    const openExternal = vi.fn(async () => {});
    await expect(signInWithBitbucket({ openExternal, timeoutMs: 10_000 })).resolves.toEqual({
      ok: false, cancelled: false, error: 'Sign in with Bitbucket is not available in this build.',
    });
    expect(openExternal).not.toHaveBeenCalled();
  });
});

describe('the browser sign-in\'s own lines', () => {
  it('builds a consent URL that carries the state and asks for a code, and never a secret', () => {
    const url = new URL(buildBitbucketAuthorizeUrl('state-value'));
    expect(url.origin + url.pathname).toBe('https://bitbucket.org/site/oauth2/authorize');
    expect(url.searchParams.get('state')).toBe('state-value');
    expect(url.searchParams.get('response_type')).toBe('code');
    expect([...url.searchParams.keys()].sort()).toEqual(['client_id', 'response_type', 'state']);
  });

  it('shows Bitbucket\'s description first, then a plain line for a known code, then the code itself', () => {
    expect(describeBitbucketSignInError('access_denied', '  The user denied access.  ')).toBe('The user denied access.');
    expect(describeBitbucketSignInError('access_denied', null)).toBe('Bitbucket sign-in was declined.');
    expect(describeBitbucketSignInError('server_error', '')).toBe("Kangentic's sign-in service failed.");
    expect(describeBitbucketSignInError('weird_code', null)).toBe('weird_code');
  });
});
