import { RefusalError } from '../../../../shared/error-reporting/refusal';
import { networkCode } from '../../shared/network-error';
import { GitLabClient } from './client';
import type { GitLabCredential } from './credential-store';
import { GitLabHttpError } from './gitlab-error';

export interface CredentialScopesDependencies {
  fetchImpl: typeof fetch;
  /** The saved sign-ins as they are now, read again just before the answer is saved. */
  load: () => Promise<Record<string, GitLabCredential>>;
  save: (credential: GitLabCredential) => Promise<void>;
  /** The clock the retry window is measured on. For tests. */
  now?: () => number;
}

/**
 * How long a refused or unanswered scope read stands before the same sign-in is
 * asked again. The merge request connector asks on every git state read, which
 * runs every few seconds, so a revoked token or an offline machine must not cost
 * a request each time.
 */
export const SCOPES_RETRY_AFTER_MS = 5 * 60 * 1000;

/**
 * What was asked in this run, by server and secret. `answered` is what the
 * server said: a server that cannot describe its tokens (older than GitLab
 * 15.5) answers the same every time, so it is asked once. `failed` is a refused
 * or unanswered read, asked again once `SCOPES_RETRY_AFTER_MS` has passed.
 */
type AskedScopes =
  | { kind: 'answered'; scopes: string[] | undefined }
  | { kind: 'failed'; at: number };

const asked = new Map<string, AskedScopes>();

/** The read in flight for each key, so concurrent callers share one request. */
const inFlight = new Map<string, Promise<GitLabCredential>>();

/** Forget what was asked. For tests. */
export function clearAskedGitLabScopes(): void {
  asked.clear();
  inFlight.clear();
}

/**
 * A saved sign-in with its scopes filled in when GitLab will say them. A sign-in
 * saved before Kangentic recorded scopes is asked once, and the answer is saved,
 * so a `read_api` token from before the switch to `api` reads as read-only
 * everywhere. A sign-in GitLab refuses, or one the server will not describe,
 * comes back as it was: unknown scopes never read as read-only.
 */
export async function withKnownScopes(
  credential: GitLabCredential,
  dependencies: CredentialScopesDependencies,
): Promise<GitLabCredential> {
  if (credential.scopes !== undefined) return credential;
  const now = dependencies.now ?? Date.now;
  const key = `${credential.site}\u0000${credential.secret}`;
  const previous = asked.get(key);
  if (previous?.kind === 'answered') {
    return previous.scopes ? { ...credential, scopes: previous.scopes } : credential;
  }
  if (previous?.kind === 'failed' && now() - previous.at < SCOPES_RETRY_AFTER_MS) return credential;
  const pending = inFlight.get(key);
  if (pending) return pending;
  const reading = askScopes(credential, key, dependencies, now).finally(() => {
    inFlight.delete(key);
  });
  inFlight.set(key, reading);
  return reading;
}

async function askScopes(
  credential: GitLabCredential,
  key: string,
  dependencies: CredentialScopesDependencies,
  now: () => number,
): Promise<GitLabCredential> {
  let scopes: string[] | undefined;
  try {
    scopes = await new GitLabClient(credential, dependencies.fetchImpl).tokenScopes(credential.method);
  } catch (error) {
    // A refusal (401, 5xx after backoff), a page that is not GitLab's, or no
    // answer at all is an expected outcome: the scopes stay unknown, and
    // unknown never blocks. Anything else is a defect, rethrown for the caller
    // to report (the connector's `mr_scopes`, or the IPC wrap for Import).
    if (!isExpectedScopesFailure(error)) throw error;
    console.warn('[gitlab/scopes] token scopes unavailable', error instanceof Error ? error.name : 'unknown');
    asked.set(key, { kind: 'failed', at: now() });
    return credential;
  }
  asked.set(key, { kind: 'answered', scopes });
  if (!scopes) return credential;
  const described: GitLabCredential = { ...credential, scopes };
  // The read took a network round trip, in which a renewal or a Reconnect may
  // have saved a newer sign-in for this server. Write the scopes onto what is
  // saved now, and only while it is still the sign-in that was asked about, so
  // an older secret never overwrites a newer one.
  const stored = (await dependencies.load())[credential.site];
  if (stored && stored.secret === credential.secret) {
    await dependencies.save({ ...stored, scopes });
  }
  return described;
}

/**
 * True for what a scope read is expected to meet: GitLab's refusal, a page that
 * is not GitLab's, or no answer at all. Connect uses the same test, so a defect
 * there is reported rather than read as unknown scopes.
 */
export function isExpectedScopesFailure(error: unknown): boolean {
  return error instanceof GitLabHttpError || error instanceof RefusalError || networkCode(error) !== undefined;
}
