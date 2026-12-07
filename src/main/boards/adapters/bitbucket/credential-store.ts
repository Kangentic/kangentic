import path from 'node:path';
import { PATHS } from '../../../config/paths';
import type { EncryptedSecretFile } from '../../shared/encrypted-secret-file';
import { createSiteCredentialStore } from '../../shared/site-credential-store';

/**
 * One saved Bitbucket sign-in. A token or a sign-in is good on one server only
 * (bitbucket.org, or one Data Center server), so the store keeps one per server
 * base URL.
 */
export interface BitbucketCredential {
  /** The server's base URL, the store's key. `https://bitbucket.org` for Cloud. */
  site: string;
  /**
   * `api-token`: an Atlassian API token, sent with the account's email (Cloud).
   * `http-token`: a Data Center HTTP access token. `oauth`: a browser sign-in (Cloud).
   */
  method: 'api-token' | 'http-token' | 'oauth';
  /** The token, or the OAuth access token. */
  secret: string;
  /** `api-token` only: the Atlassian account email the token is sent with. */
  email?: string;
  /** OAuth only: the refresh token. */
  refreshToken?: string;
  /** OAuth only: ISO 8601 UTC time the access token stops working. */
  expiresAt?: string;
  /** Who signed in, shown in the UI: a display name or user slug. */
  account: string;
  savedAt: string;
}

const STORE_FILENAME = 'bitbucket-credentials.json';

function credentialFile(): EncryptedSecretFile {
  return {
    filePath: path.join(PATHS.configDir, STORE_FILENAME),
    writeSource: 'bitbucket_credential',
    logPrefix: '[bitbucket/credential-store]',
    noun: 'credentials',
  };
}

function isCredential(value: unknown): value is BitbucketCredential {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Partial<BitbucketCredential>;
  if (typeof candidate.site !== 'string' || candidate.site.length === 0) return false;
  if (typeof candidate.secret !== 'string' || candidate.secret.length === 0) return false;
  if (candidate.method === 'api-token') return typeof candidate.email === 'string' && candidate.email.length > 0;
  return candidate.method === 'http-token' || candidate.method === 'oauth';
}

const store = createSiteCredentialStore<BitbucketCredential>({ file: credentialFile, isCredential });

/** Every saved Bitbucket sign-in, keyed by server base URL. Empty when none is saved. */
export function loadBitbucketCredentials(): Promise<Record<string, BitbucketCredential>> {
  return store.load();
}

/**
 * The saved sign-ins, read once and kept until a save. The pull request
 * connector reads them on every git state read, which runs every few seconds,
 * so it must not decrypt the file each time. Import keeps reading the file
 * through `loadBitbucketCredentials`.
 */
let cachedCredentials: Promise<Record<string, BitbucketCredential>> | null = null;

/**
 * The host name (no port) of every server with a saved sign-in, mapped to that
 * server's base URL, as of the last read. The connector's `matchesRemote` and
 * `commitWebUrl` are synchronous and must not read a file, so they ask this: a
 * Data Center ssh remote names its host and the ssh port, never the web
 * address, which only the saved sign-in knows. Empty until the first read:
 * main warms it at boot (`warmBitbucketCredentialCache`).
 */
let connectedSites: ReadonlyMap<string, string> = new Map();

function sitesByHost(credentials: Iterable<BitbucketCredential>): Map<string, string> {
  const sites = new Map<string, string>();
  for (const credential of credentials) {
    const host = hostNameOf(credential.site);
    if (host && !sites.has(host)) sites.set(host, credential.site);
  }
  return sites;
}

/** Save or replace the sign-in for one server. */
export async function saveBitbucketCredential(credential: BitbucketCredential): Promise<void> {
  try {
    await store.save(credential);
    // A save only adds or replaces a server, so its host joins the map at once.
    // A host that already names a server keeps it, as a read of the file does
    // (`sitesByHost`), so a save and a read never disagree on two servers that
    // share a host under different context paths.
    const host = hostNameOf(credential.site);
    if (host && !connectedSites.has(host)) connectedSites = new Map([...connectedSites, [host, credential.site]]);
  } finally {
    // A failed save may still have written; the next read decides.
    forgetCachedBitbucketCredentials();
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

export function cachedBitbucketCredentials(): Promise<Record<string, BitbucketCredential>> {
  if (!cachedCredentials) {
    const loading = loadBitbucketCredentials().then((credentials) => {
      const loaded = sitesByHost(Object.values(credentials));
      // A save while this read was in flight already added its host and dropped
      // this read from the cache. The snapshot predates that save, so it adds to
      // the map rather than replacing it, or the new host would drop out.
      connectedSites = cachedCredentials === loading ? loaded : new Map([...loaded, ...connectedSites]);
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
export function forgetCachedBitbucketCredentials(): void {
  cachedCredentials = null;
}

/** Read the saved sign-ins into the cache, at boot. */
export function warmBitbucketCredentialCache(): Promise<void> {
  return cachedBitbucketCredentials().then(() => undefined);
}

/** Host name to base URL of every server with a saved sign-in. See `connectedSites`. */
export function connectedBitbucketSites(): ReadonlyMap<string, string> {
  return connectedSites;
}

/**
 * The saved sign-in whose server a link lives on: the credential whose base URL
 * the link starts with, the longest base first (a server under a context path
 * beside one at the bare origin).
 */
export function credentialForUrl(
  credentials: Record<string, BitbucketCredential>,
  url: string,
): BitbucketCredential | undefined {
  const lower = url.toLowerCase();
  return Object.values(credentials)
    .filter((credential) => {
      const base = credential.site.toLowerCase();
      return lower === base || lower.startsWith(`${base}/`);
    })
    .sort((first, second) => second.site.length - first.site.length)[0];
}
