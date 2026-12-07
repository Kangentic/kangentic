/**
 * Bitbucket Cloud (bitbucket.org) and Bitbucket Data Center (a server the
 * customer runs). Cloud signs in with an Atlassian API token or a browser
 * sign-in; Data Center with an HTTP access token.
 *
 * Bitbucket Cloud's OAuth has no PKCE, so the code exchange and every refresh
 * need the client's secret. kangentic.com holds it (`functions/oauth/bitbucket/`),
 * trades the code, and seals Bitbucket's answer to this attempt's key before
 * redirecting to the loopback listener (`../../shared/sealed-token.ts`), as
 * Jira's sign-in does.
 */
import { DOCS_BASE_URL } from '../../../../shared/docs-links';

/** Bitbucket Cloud's web origin, the key its one saved sign-in is stored under. */
export const BITBUCKET_CLOUD_SITE = 'https://bitbucket.org';

/** Bitbucket Cloud's REST API. */
export const BITBUCKET_CLOUD_API = 'https://api.bitbucket.org/2.0';

/**
 * The client ID of the OAuth client registered for Kangentic in a Bitbucket
 * Cloud workspace. Not a secret: the consent page needs it, and the secret stays on
 * kangentic.com. While it is empty, Connect Bitbucket offers the API token
 * only, and nothing is sent to Bitbucket on the sign-in's behalf.
 */
export const BITBUCKET_OAUTH_CLIENT_ID = '';

export const BITBUCKET_OAUTH_AUTHORIZE_URL = 'https://bitbucket.org/site/oauth2/authorize';

/** The callback registered on the client: kangentic.com, never the loopback address. */
export const BITBUCKET_OAUTH_REDIRECT_URI = `${DOCS_BASE_URL}/oauth/bitbucket/callback`;

/** kangentic.com's refresh route: `{ "refresh_token" }` in, Bitbucket's answer out. */
export const BITBUCKET_OAUTH_REFRESH_URL = `${DOCS_BASE_URL}/oauth/bitbucket/refresh`;

/** Where kangentic.com sends the browser back to, on the loopback listener. */
export const BITBUCKET_OAUTH_CALLBACK_PATH = '/bitbucket/callback';

/** Where a Cloud user makes an API token: their Atlassian account's security page. */
export const BITBUCKET_API_TOKEN_PAGE = 'https://id.atlassian.com/manage-profile/security/api-tokens';

/**
 * The scopes a Cloud API token needs, listed in the Connect dialog: reading the
 * account and the repositories, reading and writing pull requests (a create
 * writes one), and reading pipelines for a failed step's log.
 */
export const BITBUCKET_API_TOKEN_SCOPES = [
  'read:user:bitbucket',
  'read:repository:bitbucket',
  'read:pullrequest:bitbucket',
  'write:pullrequest:bitbucket',
  'read:pipeline:bitbucket',
] as const;

/** How long a browser sign-in waits for Bitbucket to hand back. */
export const BITBUCKET_SIGN_IN_TIMEOUT_MS = 5 * 60 * 1000;

/** Renew a sign-in this long before it lapses (Bitbucket's access tokens last 2 hours). */
export const BITBUCKET_REFRESH_MARGIN_MS = 5 * 60 * 1000;

/** HTTP timeout for every API call. */
export const BITBUCKET_REQUEST_TIMEOUT_MS = 30_000;

/** How long the anonymous "is this Bitbucket Data Center" probe waits. */
export const BITBUCKET_PROBE_TIMEOUT_MS = 10_000;

/** The largest page each host serves: Cloud's `pagelen`, Data Center's `limit`. */
export const BITBUCKET_CLOUD_MAX_PAGE = 50;
export const BITBUCKET_DATA_CENTER_MAX_PAGE = 100;

export function isBitbucketSignInAvailable(): boolean {
  return BITBUCKET_OAUTH_CLIENT_ID.length > 0;
}
