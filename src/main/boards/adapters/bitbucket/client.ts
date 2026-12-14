import { RefusalError } from '../../../../shared/error-reporting/refusal';
import { retryAfterMsFrom, withBackoff } from '../../shared/rate-limit';
import { BitbucketHttpError, bitbucketMessageFrom } from './bitbucket-error';
import {
  BITBUCKET_CLOUD_API,
  BITBUCKET_CLOUD_MAX_PAGE,
  BITBUCKET_DATA_CENTER_MAX_PAGE,
  BITBUCKET_REQUEST_TIMEOUT_MS,
} from './constants';
import type { BitbucketCredential } from './credential-store';
import { isBitbucketCloud } from './url-parser';

/**
 * A REST client for one Bitbucket server, Cloud or Data Center, signed in with
 * one saved credential. The pull request import reads with it, and the pull
 * request connector (`pr/adapters/bitbucket/`) reads and creates with it:
 * `request`, `requestText`, `send` and `paginate` are generic and return
 * Bitbucket's raw fields. Nothing here maps a pull request.
 *
 * The two hosts are different APIs that share a name. Cloud lives at
 * `api.bitbucket.org/2.0` and names a repository `workspace/repo`; Data Center
 * lives at `<server>/rest/api/1.0` and names one `projects/KEY/repos/slug`.
 * Paths passed here are relative to the host's API root.
 */

export type BitbucketFlavor = 'cloud' | 'data-center';

type QueryValue = string | number | readonly string[] | undefined;
export type BitbucketQuery = Record<string, QueryValue>;

/** How many attempts a read gets on a 429 or a 5xx, and the longest wait between them. */
const MAX_ATTEMPTS = 3;
const MAX_RETRY_DELAY_MS = 60_000;

const RETRY_OPTIONS = {
  maxAttempts: MAX_ATTEMPTS,
  maxDelayMs: MAX_RETRY_DELAY_MS,
  shouldRetry: (error: unknown) => error instanceof BitbucketHttpError && (error.status === 429 || error.status >= 500),
  retryAfterMs: (error: unknown) => (error instanceof BitbucketHttpError ? error.retryAfterMs : undefined),
};

/** The most pages one `paginate` follows, so a runaway `next` cannot loop forever. */
const MAX_PAGES = 50;

async function httpErrorFor(response: Response): Promise<BitbucketHttpError> {
  // report-ok: a body that is not JSON leaves the error with its status alone
  const body: unknown = await response.json().catch(() => null);
  return new BitbucketHttpError(response.status, bitbucketMessageFrom(body), retryAfterMsFrom(response.headers.get('retry-after')));
}

function applyQuery(url: URL, query: BitbucketQuery | undefined): URL {
  for (const [key, value] of Object.entries(query ?? {})) {
    if (value === undefined) continue;
    if (Array.isArray(value)) {
      // Cloud takes a repeated parameter for several values (`state=OPEN&state=MERGED`).
      for (const item of value) url.searchParams.append(key, String(item));
    } else {
      url.searchParams.set(key, String(value));
    }
  }
  return url;
}

interface CloudPage<T> {
  values?: T[];
  next?: string;
}

interface DataCenterPage<T> {
  values?: T[];
  isLastPage?: boolean;
  nextPageStart?: number;
}

export class BitbucketClient {
  constructor(
    private readonly credential: Pick<BitbucketCredential, 'site' | 'method' | 'secret' | 'email'>,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** The server's base URL (`https://bitbucket.org` for Cloud). */
  get site(): string {
    return this.credential.site;
  }

  get flavor(): BitbucketFlavor {
    return isBitbucketCloud(this.credential.site) ? 'cloud' : 'data-center';
  }

  /** The REST root every relative path is read against. */
  get apiBase(): string {
    return this.flavor === 'cloud' ? BITBUCKET_CLOUD_API : `${this.credential.site}/rest/api/1.0`;
  }

  /** The server's host as people read it, for refusal lines. */
  get hostLabel(): string {
    return new URL(this.credential.site).host;
  }

  /**
   * The header that signs a request in. A Cloud API token goes with its
   * account's email as Basic; a Data Center HTTP access token and a browser
   * sign-in's access token go as Bearer. `fetch` drops `Authorization` on a
   * redirect to another origin, so a token never follows a pipeline log's
   * redirect to its storage host.
   */
  authorizationHeaders(): Record<string, string> {
    if (this.credential.method === 'api-token') {
      const pair = Buffer.from(`${this.credential.email ?? ''}:${this.credential.secret}`, 'utf8').toString('base64');
      return { Authorization: `Basic ${pair}` };
    }
    return { Authorization: `Bearer ${this.credential.secret}` };
  }

  private urlFor(path: string, query?: BitbucketQuery): URL {
    return applyQuery(new URL(`${this.apiBase}${path}`), query);
  }

  /** A 2xx response's JSON body. A 2xx that is not JSON is not Bitbucket answering. */
  private async jsonOf<T>(response: Response): Promise<T> {
    try {
      return (await response.json()) as T;
    } catch { // report-ok: a 2xx that is not JSON (a proxy's or captive portal's page) is the refusal below, not a defect
      throw new RefusalError(`${this.hostLabel} did not answer like Bitbucket.`);
    }
  }

  private async getJson<T>(url: URL): Promise<{ data: T; headers: Headers; status: number }> {
    return withBackoff(async () => {
      const response = await this.fetchImpl(url, {
        headers: { accept: 'application/json', ...this.authorizationHeaders() },
        signal: AbortSignal.timeout(BITBUCKET_REQUEST_TIMEOUT_MS),
      });
      if (!response.ok) throw await httpErrorFor(response);
      return { data: await this.jsonOf<T>(response), headers: response.headers, status: response.status };
    }, RETRY_OPTIONS);
  }

  /**
   * One GET against the API root. Retries a 429 (waiting out its
   * `Retry-After`) and a 5xx; any other error status throws
   * `BitbucketHttpError` with Bitbucket's own message. `status` tells a 202
   * (Cloud's commit index still building) from a 200.
   */
  request<T>(path: string, query?: BitbucketQuery): Promise<{ data: T; headers: Headers; status: number }> {
    return this.getJson<T>(this.urlFor(path, query));
  }

  /**
   * One GET against a path on the server itself rather than the API root: a
   * Data Center plugin's REST (`/rest/build-status/1.0/...`).
   */
  requestOnSite<T>(path: string, query?: BitbucketQuery): Promise<{ data: T; headers: Headers; status: number }> {
    return this.getJson<T>(applyQuery(new URL(`${this.credential.site}${path}`), query));
  }

  /**
   * One GET of a pipeline step's log as text, retried like `request`. Null on a
   * 404. Any other error status throws `BitbucketHttpError`. Cloud serves a log
   * as `application/octet-stream` and answers `text/plain` or JSON with a 406.
   */
  async requestText(path: string): Promise<string | null> {
    const url = this.urlFor(path);
    return withBackoff(async () => {
      const response = await this.fetchImpl(url, {
        headers: { accept: 'application/octet-stream', ...this.authorizationHeaders() },
        signal: AbortSignal.timeout(BITBUCKET_REQUEST_TIMEOUT_MS),
      });
      if (response.status === 404) return null;
      if (!response.ok) throw await httpErrorFor(response);
      return response.text();
    }, RETRY_OPTIONS);
  }

  /**
   * One POST of a JSON body. Never retried: a create that timed out may have
   * happened, and sending it again would make a second one. An error status
   * throws `BitbucketHttpError` with Bitbucket's own message.
   */
  async send<T>(path: string, body: Record<string, unknown>): Promise<T> {
    const response = await this.fetchImpl(this.urlFor(path), {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json', ...this.authorizationHeaders() },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(BITBUCKET_REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) throw await httpErrorFor(response);
    return this.jsonOf<T>(response);
  }

  /**
   * Every item of a paged list, up to `maxItems`. Cloud pages by a `next` link,
   * followed only while it stays on the API's own origin so the token is never
   * sent elsewhere; Data Center pages by `start`, until `isLastPage`.
   */
  async paginate<T>(path: string, query: BitbucketQuery = {}, maxItems = Number.POSITIVE_INFINITY): Promise<T[]> {
    const items: T[] = [];
    if (this.flavor === 'cloud') {
      let url: URL | null = this.urlFor(path, { pagelen: BITBUCKET_CLOUD_MAX_PAGE, ...query });
      const origin = new URL(BITBUCKET_CLOUD_API).origin;
      for (let page = 0; url && page < MAX_PAGES && items.length < maxItems; page++) {
        const answer: { data: CloudPage<T> } = await this.getJson<CloudPage<T>>(url);
        const data = answer.data;
        if (!data || !Array.isArray(data.values)) throw new RefusalError(`${this.hostLabel} did not answer like Bitbucket.`);
        items.push(...data.values);
        const next: URL | null = typeof data.next === 'string' ? new URL(data.next) : null;
        url = next && next.origin === origin ? next : null;
      }
      return items.slice(0, maxItems);
    }
    let start = 0;
    for (let page = 0; page < MAX_PAGES && items.length < maxItems; page++) {
      const { data } = await this.request<DataCenterPage<T>>(path, { limit: BITBUCKET_DATA_CENTER_MAX_PAGE, ...query, start });
      if (!data || !Array.isArray(data.values)) throw new RefusalError(`${this.hostLabel} did not answer like Bitbucket.`);
      items.push(...data.values);
      if (data.isLastPage !== false || typeof data.nextPageStart !== 'number') break;
      start = data.nextPageStart;
    }
    return items.slice(0, maxItems);
  }

  /**
   * Who this credential signs in as, for the Connect dialog. Cloud names the
   * account at `/user`. Data Center has no "me" resource: an authenticated call
   * carries the user's slug in its `X-AUSERNAME` header, and the pull request
   * inbox count is one that refuses an anonymous caller.
   */
  async currentUser(): Promise<{ account: string }> {
    if (this.flavor === 'cloud') {
      const { data } = await this.request<{ display_name?: unknown; nickname?: unknown; username?: unknown }>('/user');
      const name = [data?.display_name, data?.nickname, data?.username].find(
        (value): value is string => typeof value === 'string' && value.length > 0,
      );
      return { account: name ?? this.hostLabel };
    }
    const { headers } = await this.request<unknown>('/inbox/pull-requests/count');
    return { account: headers.get('x-ausername') ?? this.hostLabel };
  }
}
