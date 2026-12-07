import { BITBUCKET_REFRESH_MARGIN_MS } from './constants';
import type { BitbucketCredential } from './credential-store';
import { refreshBitbucketTokens } from './oauth-tokens';

export interface FreshCredentialDependencies {
  fetchImpl: typeof fetch;
  save: (credential: BitbucketCredential) => Promise<void>;
  now?: () => number;
}

/** Renewals under way, per server, so two calls that find the same sign-in lapsing renew it once. */
const renewals = new Map<string, Promise<BitbucketCredential>>();

/**
 * The last renewal per server, with the refresh token it replaced. A caller that
 * read the credentials before that renewal still holds the old pair, so it gets
 * the renewed pair instead of renewing again.
 */
const lastRenewals = new Map<string, { replacedRefreshToken: string; renewed: BitbucketCredential }>();

/** Forget every renewal. For tests. */
export function clearBitbucketRenewals(): void {
  renewals.clear();
  lastRenewals.clear();
}

/**
 * A credential that is good to send now. A token is returned as it is: when it
 * is revoked Bitbucket says so, and Import offers Connect. A browser sign-in
 * within `BITBUCKET_REFRESH_MARGIN_MS` of lapsing is renewed first, and the new
 * pair is saved before it is used. A renewal Bitbucket refuses throws as a 401.
 * `force` renews a browser sign-in however much time its access token has left,
 * which is how the keep-alive pass keeps an unused one from going stale.
 */
export async function freshBitbucketCredential(
  credential: BitbucketCredential,
  dependencies: FreshCredentialDependencies,
  options: { force?: boolean } = {},
): Promise<BitbucketCredential> {
  if (credential.method !== 'oauth' || !credential.refreshToken || !credential.expiresAt) return credential;
  const now = dependencies.now?.() ?? Date.now();
  if (!options.force && Date.parse(credential.expiresAt) - now > BITBUCKET_REFRESH_MARGIN_MS) return credential;

  const last = lastRenewals.get(credential.site);
  if (last && last.replacedRefreshToken === credential.refreshToken) return last.renewed;

  const pending = renewals.get(credential.site);
  if (pending) return pending;
  const replacedRefreshToken = credential.refreshToken;
  const renewal = (async () => {
    const tokens = await refreshBitbucketTokens(replacedRefreshToken, dependencies.fetchImpl, now);
    const renewed: BitbucketCredential = {
      ...credential,
      secret: tokens.accessToken,
      refreshToken: tokens.refreshToken,
      expiresAt: tokens.expiresAt,
      savedAt: new Date(now).toISOString(),
    };
    // Kept before the save, so a save that fails still leaves this run the pair
    // Bitbucket now honors.
    lastRenewals.set(credential.site, { replacedRefreshToken, renewed });
    await dependencies.save(renewed);
    return renewed;
  })();
  renewals.set(credential.site, renewal);
  try {
    return await renewal;
  } finally {
    renewals.delete(credential.site);
  }
}
