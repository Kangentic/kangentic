import { networkCode } from '../../shared/network-error';
import { BITBUCKET_PROBE_TIMEOUT_MS } from './constants';
import { isBitbucketCloud } from './url-parser';

/**
 * What a server answered when asked whether it runs Bitbucket. `cloud` is
 * bitbucket.org, never asked. `datacenter`: a Data Center server at `base`.
 * `not-bitbucket`: it answered, but not as Bitbucket. `unreachable`: no answer.
 */
export type BitbucketProbeResult =
  | { kind: 'cloud'; base: string }
  | { kind: 'datacenter'; base: string }
  | { kind: 'not-bitbucket' }
  | { kind: 'unreachable'; detail?: string };

/** Answers already read, per base URL. Only a definitive answer is kept. */
const probeCache = new Map<string, boolean>();

function isTransientStatus(status: number): boolean {
  return status === 408 || status === 429 || status >= 500;
}

function jsonOrNull(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch { // report-ok: a body that is not JSON is not Bitbucket's API, which is the answer
    return null;
  }
}

/** Forget every cached answer. For tests. */
export function clearBitbucketProbeCache(): void {
  probeCache.clear();
}

/**
 * Whether `base` serves Bitbucket Data Center's REST API. Every Data Center
 * server answers `/rest/api/1.0/application-properties` without a sign-in, with
 * JSON naming `displayName: "Bitbucket"` and a `version`. Jira, Confluence and
 * the rest answer 404 or another product's name. Throws on a network failure, so
 * the caller can tell "no answer" from "not Bitbucket".
 */
async function servesBitbucketApi(base: string, fetchImpl: typeof fetch): Promise<boolean> {
  const cached = probeCache.get(base);
  if (cached !== undefined) return cached;
  const response = await fetchImpl(`${base}/rest/api/1.0/application-properties`, {
    headers: { accept: 'application/json' },
    signal: AbortSignal.timeout(BITBUCKET_PROBE_TIMEOUT_MS),
  });
  let answer = false;
  if (response.status === 200) {
    // A body that stops arriving (the timeout, a dropped connection) throws out
    // of here like a failed request, so it is no answer and nothing is cached.
    const body = jsonOrNull(await response.text());
    if (body !== null && typeof body === 'object') {
      const record = body as { displayName?: unknown; version?: unknown };
      answer = typeof record.version === 'string'
        && typeof record.displayName === 'string' && /bitbucket|stash/i.test(record.displayName);
    }
  }
  if (!isTransientStatus(response.status)) probeCache.set(base, answer);
  return answer;
}

/** Ask the server at `base` whether it runs Bitbucket. bitbucket.org is never asked. */
export async function probeBitbucketServer(base: string, fetchImpl: typeof fetch = fetch): Promise<BitbucketProbeResult> {
  if (isBitbucketCloud(base)) return { kind: 'cloud', base };
  try {
    return (await servesBitbucketApi(base, fetchImpl)) ? { kind: 'datacenter', base } : { kind: 'not-bitbucket' };
  } catch (error) {
    const code = networkCode(error);
    if (!code) throw error;
    return { kind: 'unreachable', detail: code };
  }
}
