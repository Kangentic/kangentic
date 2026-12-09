/**
 * What a GitLab sign-in was granted, which decides whether Create pull request
 * is offered or disabled with "GitLab sign-in is read-only". A sign-in saved
 * before Kangentic recorded scopes is asked once and saved; one the server will
 * not describe stays unknown, and unknown never reads as read-only, because the
 * create's own 403 covers it. A refused or unanswered read is held for a window,
 * concurrent callers share one request, and a save never overwrites a newer sign-in.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearAskedGitLabScopes,
  isExpectedScopesFailure,
  SCOPES_RETRY_AFTER_MS,
  withKnownScopes,
} from '../../src/main/boards/adapters/gitlab/credential-scopes';
import { isReadOnlyGitLabCredential, type GitLabCredential } from '../../src/main/boards/adapters/gitlab/credential-store';
import { GitLabHttpError } from '../../src/main/boards/adapters/gitlab/gitlab-error';
import { RefusalError } from '../../src/shared/error-reporting/refusal';

const SAVED: GitLabCredential = {
  site: 'https://gitlab.com',
  method: 'token',
  secret: 'glpat-old',
  account: 'dev',
  savedAt: '2026-11-01T00:00:00.000Z',
};

function answering(status: number, body: unknown) {
  const calls: string[] = [];
  const fetchImpl = (async (input: string | URL | Request) => {
    calls.push(String(input));
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

/** The saved sign-ins as `load` returns them: the credential itself, under its site. */
function storing(credential: GitLabCredential) {
  return vi.fn(async () => ({ [credential.site]: credential }));
}

beforeEach(() => {
  clearAskedGitLabScopes();
});

describe('isReadOnlyGitLabCredential', () => {
  it('is read-only only when the scopes are known and lack api', () => {
    expect(isReadOnlyGitLabCredential({ scopes: ['read_api'] })).toBe(true);
    expect(isReadOnlyGitLabCredential({ scopes: ['api'] })).toBe(false);
    expect(isReadOnlyGitLabCredential({ scopes: ['read_api', 'api'] })).toBe(false);
    expect(isReadOnlyGitLabCredential({})).toBe(false);
  });
});

describe('isExpectedScopesFailure', () => {
  it('is true for a refusal, a RefusalError and a network failure, false for a defect', () => {
    expect(isExpectedScopesFailure(new GitLabHttpError(401, 'nope', undefined))).toBe(true);
    expect(isExpectedScopesFailure(new RefusalError('refused'))).toBe(true);
    expect(isExpectedScopesFailure(Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } }))).toBe(true);
    expect(isExpectedScopesFailure(new TypeError('fetchImpl is broken'))).toBe(false);
  });
});

describe('withKnownScopes', () => {
  it('asks a sign-in saved without scopes once, saves the answer, and reads it from then on', async () => {
    const { fetchImpl, calls } = answering(200, { scopes: ['read_api'] });
    const save = vi.fn(async () => {});
    const load = storing(SAVED);
    const described = await withKnownScopes(SAVED, { fetchImpl, load, save });
    expect(described.scopes).toEqual(['read_api']);
    expect(isReadOnlyGitLabCredential(described)).toBe(true);
    expect(save).toHaveBeenCalledWith({ ...SAVED, scopes: ['read_api'] });
    // The next read of the same saved sign-in costs no request.
    await expect(withKnownScopes(SAVED, { fetchImpl, load, save })).resolves.toMatchObject({ scopes: ['read_api'] });
    expect(calls).toHaveLength(1);
  });

  it('never asks about a sign-in whose scopes are known', async () => {
    const { fetchImpl, calls } = answering(200, { scopes: ['read_api'] });
    const known = { ...SAVED, scopes: ['api'] };
    await expect(withKnownScopes(known, { fetchImpl, load: storing(SAVED), save: vi.fn() })).resolves.toBe(known);
    expect(calls).toEqual([]);
  });

  it('leaves the scopes unknown, and saves nothing, on a server that cannot describe its tokens', async () => {
    const { fetchImpl, calls } = answering(404, { message: '404 Not Found' });
    const save = vi.fn(async () => {});
    const load = storing(SAVED);
    const described = await withKnownScopes(SAVED, { fetchImpl, load, save });
    expect(described.scopes).toBeUndefined();
    expect(isReadOnlyGitLabCredential(described)).toBe(false);
    expect(save).not.toHaveBeenCalled();
    // An older server answers the same every time, so it is asked once, however long after.
    let clock = 0;
    const now = () => clock;
    await withKnownScopes(SAVED, { fetchImpl, load, save, now });
    clock += SCOPES_RETRY_AFTER_MS * 10;
    await withKnownScopes(SAVED, { fetchImpl, load, save, now });
    expect(calls).toHaveLength(1);
  });

  // Swallowed, a defect would read as "scopes unknown" forever and never reach a report.
  it('rethrows a defect of its own for the caller to report, and leaves no answer behind', async () => {
    const fetchImpl = (async () => { throw new TypeError('fetchImpl is broken'); }) as typeof fetch;
    const save = vi.fn(async () => {});
    await expect(withKnownScopes(SAVED, { fetchImpl, load: storing(SAVED), save })).rejects.toBeInstanceOf(TypeError);
    expect(save).not.toHaveBeenCalled();
    // Not held as a failure: the next call asks again.
    const { fetchImpl: working, calls } = answering(200, { scopes: ['api'] });
    await expect(withKnownScopes(SAVED, { fetchImpl: working, load: storing(SAVED), save })).resolves.toMatchObject({ scopes: ['api'] });
    expect(calls).toHaveLength(1);
  });

  it('holds a refused sign-in for the retry window, then asks again', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { fetchImpl, calls } = answering(401, { message: '401 Unauthorized' });
    const save = vi.fn(async () => {});
    const load = storing(SAVED);
    let clock = 1_000_000;
    const now = () => clock;
    await expect(withKnownScopes(SAVED, { fetchImpl, load, save, now })).resolves.toBe(SAVED);
    expect(calls).toHaveLength(1);

    clock += SCOPES_RETRY_AFTER_MS - 1;
    await expect(withKnownScopes(SAVED, { fetchImpl, load, save, now })).resolves.toBe(SAVED);
    expect(calls).toHaveLength(1);

    clock += 1;
    await withKnownScopes(SAVED, { fetchImpl, load, save, now });
    expect(calls).toHaveLength(2);
    expect(save).not.toHaveBeenCalled();
  });

  it('holds a network failure for the retry window too', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    let attempts = 0;
    const fetchImpl = (async () => {
      attempts++;
      throw Object.assign(new TypeError('fetch failed'), { cause: { code: 'ENOTFOUND' } });
    }) as typeof fetch;
    let clock = 5_000;
    const now = () => clock;
    const dependencies = { fetchImpl, load: storing(SAVED), save: vi.fn(), now };
    await expect(withKnownScopes(SAVED, dependencies)).resolves.toBe(SAVED);
    await expect(withKnownScopes(SAVED, dependencies)).resolves.toBe(SAVED);
    expect(attempts).toBe(1);
    clock += SCOPES_RETRY_AFTER_MS;
    await withKnownScopes(SAVED, dependencies);
    expect(attempts).toBe(2);
  });

  it('shares one request between callers that ask at the same time', async () => {
    const { fetchImpl, calls } = answering(200, { scopes: ['api'] });
    const save = vi.fn(async () => {});
    const load = storing(SAVED);
    const first = withKnownScopes(SAVED, { fetchImpl, load, save });
    const second = withKnownScopes(SAVED, { fetchImpl, load, save });
    const [firstResult, secondResult] = await Promise.all([first, second]);
    expect(calls).toHaveLength(1);
    expect(firstResult.scopes).toEqual(['api']);
    expect(secondResult.scopes).toEqual(['api']);
    expect(save).toHaveBeenCalledTimes(1);
  });

  it('saves the scopes onto the stored sign-in, keeping what was stored', async () => {
    const { fetchImpl } = answering(200, { scopes: ['read_api'] });
    const stored: GitLabCredential = { ...SAVED, account: 'renamed', refreshToken: 'stored-refresh', expiresAt: '2026-12-01T00:00:00.000Z' };
    const save = vi.fn(async () => {});
    const described = await withKnownScopes(SAVED, { fetchImpl, load: storing(stored), save });
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith({ ...stored, scopes: ['read_api'] });
    // The caller's own copy gets the scopes, not the stored fields.
    expect(described).toEqual({ ...SAVED, scopes: ['read_api'] });
  });

  it('saves nothing when the sign-in was renewed while the scopes were read, and still returns them', async () => {
    const { fetchImpl } = answering(200, { scopes: ['read_api'] });
    const renewed: GitLabCredential = { ...SAVED, secret: 'glpat-renewed' };
    const save = vi.fn(async () => {});
    const described = await withKnownScopes(SAVED, { fetchImpl, load: storing(renewed), save });
    expect(save).not.toHaveBeenCalled();
    expect(described.scopes).toEqual(['read_api']);
  });

  it('saves nothing when the sign-in was removed while the scopes were read', async () => {
    const { fetchImpl } = answering(200, { scopes: ['read_api'] });
    const save = vi.fn(async () => {});
    const described = await withKnownScopes(SAVED, { fetchImpl, load: async () => ({}), save });
    expect(save).not.toHaveBeenCalled();
    expect(described.scopes).toEqual(['read_api']);
  });
});
