import path from 'node:path';
import { PATHS } from '../../../config/paths';
import type { EncryptedSecretFile } from '../../shared/encrypted-secret-file';
import { createSiteCredentialStore } from '../../shared/site-credential-store';
import { GITLAB_SCOPE } from './constants';

/**
 * One saved GitLab sign-in. A token or a sign-in is good on one server only
 * (gitlab.com, or one self-managed instance), so the store keeps one per server
 * base URL.
 */
export interface GitLabCredential {
  /** The server's base URL, the store's key. */
  site: string;
  /** `token`: a personal access token. `oauth`: a browser sign-in (gitlab.com). */
  method: 'token' | 'oauth';
  /** The personal access token, or the OAuth access token. */
  secret: string;
  /** OAuth only: the refresh token, replaced on every renewal. */
  refreshToken?: string;
  /** OAuth only: ISO 8601 UTC time the access token stops working. */
  expiresAt?: string;
  /** Who signed in: a GitLab username, shown in the UI. */
  account: string;
  savedAt: string;
  /**
   * The scopes GitLab granted (`api`, `read_api`, ...), when known. A sign-in
   * saved before Kangentic asked has none until `scopes.ts` reads them.
   */
  scopes?: string[];
}

/**
 * True when GitLab is known to have granted this sign-in less than `api` (the
 * scope a merge request is created with): a `read_api` token from before
 * Kangentic asked for `api`. Unknown scopes are never read-only, because
 * GitLab's own refusal at Create covers that case.
 */
export function isReadOnlyGitLabCredential(credential: Pick<GitLabCredential, 'scopes'>): boolean {
  return credential.scopes !== undefined && !credential.scopes.includes(GITLAB_SCOPE);
}

const STORE_FILENAME = 'gitlab-credentials.json';

function credentialFile(): EncryptedSecretFile {
  return {
    filePath: path.join(PATHS.configDir, STORE_FILENAME),
    writeSource: 'gitlab_credential',
    logPrefix: '[gitlab/credential-store]',
    noun: 'credentials',
  };
}

function isCredential(value: unknown): value is GitLabCredential {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<GitLabCredential>;
  return typeof candidate.site === 'string' && candidate.site.length > 0
    && typeof candidate.secret === 'string' && candidate.secret.length > 0
    && (candidate.method === 'token' || candidate.method === 'oauth');
}

const store = createSiteCredentialStore<GitLabCredential>({ file: credentialFile, isCredential });

/** Every saved GitLab sign-in, keyed by server base URL. Empty when none is saved. */
export function loadGitLabCredentials(): Promise<Record<string, GitLabCredential>> {
  return store.load();
}

/**
 * The saved sign-ins, read once and kept until a save. The merge request
 * connector reads them on every git state read, which runs every few seconds,
 * so it must not decrypt the file each time. Import keeps reading the file
 * through `loadGitLabCredentials`.
 */
let cachedCredentials: Promise<Record<string, GitLabCredential>> | null = null;

/**
 * The base URLs of every server with a saved sign-in, as of the last read. The
 * merge request connector's `matchesRemote` and its repository keys are
 * synchronous and must not read a file, so they ask this (or the host names
 * drawn from it). A server under `/gitlab` prints merge request URLs with that
 * prefix and its ssh remotes name none, so the keys need the whole base URL
 * (#1369). Empty until the first read: main warms it at boot
 * (`warmGitLabCredentialCache`).
 */
let connectedSites: ReadonlySet<string> = new Set();

/** `connectedSites` as host names, kept for the set it was drawn from. */
let connectedHosts: { sites: ReadonlySet<string>; hosts: ReadonlySet<string> } | null = null;

/** Save or replace the sign-in for one server. */
export async function saveGitLabCredential(credential: GitLabCredential): Promise<void> {
  try {
    await store.save(credential);
    // A save only adds or replaces a server, so its site joins the set at once.
    connectedSites = new Set([...connectedSites, credential.site]);
  } finally {
    // A failed save may still have written; the next read decides.
    forgetCachedGitLabCredentials();
  }
}

/** A saved site's host name, lowercased and without its port, or null when it is not a URL. */
export function hostNameOf(site: string): string | null {
  try {
    return new URL(site).hostname.toLowerCase();
  } catch { // report-ok: a saved site that is not a URL names no host, so no remote can match it
    return null;
  }
}

export function cachedGitLabCredentials(): Promise<Record<string, GitLabCredential>> {
  if (!cachedCredentials) {
    const loading = loadGitLabCredentials().then((credentials) => {
      // A save while this read was in flight already added its site and dropped
      // this read from the cache. The snapshot predates that save, so it adds to
      // the set rather than replacing it, or the new site would drop out.
      const loadedSites = Object.values(credentials).map((credential) => credential.site);
      connectedSites = cachedCredentials === loading
        ? new Set(loadedSites)
        : new Set([...connectedSites, ...loadedSites]);
      return credentials;
    });
    cachedCredentials = loading;
    // A failed read is not kept, so the next call tries the file again.
    loading.catch(() => { // report-ok: the caller's own promise carries the failure; this only drops the cache entry
      if (cachedCredentials === loading) cachedCredentials = null;
    });
  }
  return cachedCredentials;
}

/** Drop the cached sign-ins, so the next read is from the file. Saves call it; so do tests. */
export function forgetCachedGitLabCredentials(): void {
  cachedCredentials = null;
}

/** Read the saved sign-ins into the cache, at boot. */
export function warmGitLabCredentialCache(): Promise<void> {
  return cachedGitLabCredentials().then(() => undefined);
}

/** Host names (lowercased, no port) of the servers with a saved sign-in. See `connectedSites`. */
export function connectedGitLabHosts(): ReadonlySet<string> {
  if (connectedHosts?.sites !== connectedSites) {
    const hosts = [...connectedSites].map(hostNameOf).filter((host): host is string => host !== null);
    connectedHosts = { sites: connectedSites, hosts: new Set(hosts) };
  }
  return connectedHosts.hosts;
}

/** Base URLs of the servers with a saved sign-in. See `connectedSites`. */
export function connectedGitLabSites(): ReadonlySet<string> {
  return connectedSites;
}

/**
 * The saved sign-in whose server a link lives on: the credential whose base URL
 * the link starts with, the longest base first (an instance under a path prefix
 * beside one at the bare origin).
 */
export function credentialForUrl(
  credentials: Record<string, GitLabCredential>,
  url: string,
): GitLabCredential | undefined {
  const lower = url.toLowerCase();
  return Object.values(credentials)
    .filter((credential) => {
      const base = credential.site.toLowerCase();
      return lower === base || lower.startsWith(`${base}/`);
    })
    .sort((first, second) => second.site.length - first.site.length)[0];
}
