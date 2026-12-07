import { BitbucketHttpError, bitbucketMessageFrom } from './bitbucket-error';
import { BITBUCKET_OAUTH_REFRESH_URL, BITBUCKET_REQUEST_TIMEOUT_MS } from './constants';

/** Bitbucket's access token lifetime (1 hour), for an answer with no usable `expires_in`. */
const DEFAULT_ACCESS_TOKEN_LIFETIME_SECONDS = 60 * 60;

export interface BitbucketTokenSet {
  accessToken: string;
  refreshToken: string;
  /** ISO 8601 UTC time the access token stops working. */
  expiresAt: string;
}

/**
 * Bitbucket's token answer, read loosely: it carries more keys than these
 * (`scopes`, `token_type`), and only the three a sign-in needs are kept. Null
 * when the access or refresh token is missing, or the text is not JSON.
 */
export function parseBitbucketTokenAnswer(text: string, now: number = Date.now()): BitbucketTokenSet | null {
  let answer: unknown;
  try {
    answer = JSON.parse(text);
  } catch { // report-ok: a body that is not JSON is no token answer, which the caller says
    return null;
  }
  if (typeof answer !== 'object' || answer === null) return null;
  const { access_token: accessToken, refresh_token: refreshToken, expires_in: expiresIn } = answer as Record<string, unknown>;
  if (typeof accessToken !== 'string' || accessToken.length === 0) return null;
  if (typeof refreshToken !== 'string' || refreshToken.length === 0) return null;
  const seconds = typeof expiresIn === 'number' && Number.isFinite(expiresIn) && expiresIn > 0
    ? expiresIn
    : DEFAULT_ACCESS_TOKEN_LIFETIME_SECONDS;
  return { accessToken, refreshToken, expiresAt: new Date(now + seconds * 1000).toISOString() };
}

/**
 * Trade a refresh token for a new pair through kangentic.com, which holds the
 * client's secret. A refusal (a revoked grant, which Bitbucket answers 400
 * `invalid_request` "Invalid refresh_token", not OAuth's `invalid_grant`) throws as a
 * 401 `BitbucketHttpError`, so every caller reads it as a refused sign-in and
 * offers Connect; an outage, a rate limit or a body that is not a token answer
 * keeps its status, which callers read as Bitbucket not answering. `now` dates
 * the new `expiresAt` from the caller's clock, the one its `savedAt` comes from.
 */
export async function refreshBitbucketTokens(
  refreshToken: string,
  fetchImpl: typeof fetch = fetch,
  now: number = Date.now(),
): Promise<BitbucketTokenSet> {
  const response = await fetchImpl(BITBUCKET_OAUTH_REFRESH_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ refresh_token: refreshToken }),
    signal: AbortSignal.timeout(BITBUCKET_REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  if (response.ok) {
    const tokens = parseBitbucketTokenAnswer(text, now);
    if (!tokens) throw new BitbucketHttpError(502, undefined, undefined);
    return tokens;
  }
  let message: string | undefined;
  try {
    message = bitbucketMessageFrom(JSON.parse(text));
  } catch { // report-ok: an error body that is not JSON carries no message, and the status alone is thrown
    message = undefined;
  }
  // A rate limit, a timeout or an outage says nothing about the token; every other 4xx is a refusal.
  if (response.status >= 500 || response.status === 408 || response.status === 429) {
    throw new BitbucketHttpError(response.status, message, undefined);
  }
  throw new BitbucketHttpError(401, message, undefined);
}
