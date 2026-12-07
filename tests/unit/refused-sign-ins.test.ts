/**
 * The refused-sign-in mark both the GitLab and Bitbucket PR connectors keep: a
 * revoked token must read as "connect again" on the pill, and a host that is
 * merely failing must not.
 */
import { describe, it, expect } from 'vitest';
import { RefusedSignIns } from '../../src/main/pr/shared/refused-sign-ins';

const SIGN_IN = { site: 'https://bitbucket.example.com', savedAt: '2026-12-06T00:00:00.000Z' };

function refusedOnce(): RefusedSignIns {
  const refused = new RefusedSignIns();
  refused.noteAnswer(SIGN_IN, 401);
  return refused;
}

describe('RefusedSignIns', () => {
  it('marks a sign-in refused on a 401', () => {
    expect(refusedOnce().wasRefused(SIGN_IN)).toBe(true);
  });

  it('knows nothing of a sign-in it was never told about', () => {
    expect(new RefusedSignIns().wasRefused(SIGN_IN)).toBe(false);
  });

  it('does not treat a later save of the same server as refused', () => {
    const refused = refusedOnce();
    expect(refused.wasRefused({ ...SIGN_IN, savedAt: '2026-12-07T00:00:00.000Z' })).toBe(false);
  });

  it('keeps one mark per server', () => {
    const refused = refusedOnce();
    expect(refused.wasRefused({ site: 'https://other.example.com', savedAt: SIGN_IN.savedAt })).toBe(false);
  });

  it.each([null, 200, 403, 404])('clears the mark on an answer of %s', (status) => {
    const refused = refusedOnce();
    refused.noteAnswer(SIGN_IN, status);
    expect(refused.wasRefused(SIGN_IN)).toBe(false);
  });

  it.each([408, 429, 500, 502, 503])('leaves the mark on an answer of %s', (status) => {
    const refused = refusedOnce();
    refused.noteAnswer(SIGN_IN, status);
    expect(refused.wasRefused(SIGN_IN)).toBe(true);
  });

  it('clear() empties every mark', () => {
    const refused = refusedOnce();
    refused.clear();
    expect(refused.wasRefused(SIGN_IN)).toBe(false);
  });
});
