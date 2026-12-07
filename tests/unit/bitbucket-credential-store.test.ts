/**
 * The logic in src/main/boards/adapters/bitbucket/credential-store.ts that the
 * shared site store does not own: which entries are valid, which saved server a
 * link belongs to, the host map the synchronous PR connector reads, and the
 * cache that a save clears. Runs against a real temp config directory and a
 * fake safeStorage, so no keychain is touched.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const pathsState = vi.hoisted(() => ({ configDir: '' }));

vi.mock('electron', async () => {
  const { createFakeSafeStorage } = await import('./helpers/fake-safe-storage');
  return {
    app: { isReady: () => true, whenReady: () => Promise.resolve() },
    safeStorage: createFakeSafeStorage(),
  };
});

vi.mock('../../src/main/config/paths', () => ({
  PATHS: {
    get configDir() {
      return pathsState.configDir;
    },
  },
}));

type StoreModule = typeof import('../../src/main/boards/adapters/bitbucket/credential-store');
type BitbucketCredential = import('../../src/main/boards/adapters/bitbucket/credential-store').BitbucketCredential;

let store: StoreModule;

function credentialFor(site: string, secret: string, overrides: Partial<BitbucketCredential> = {}): BitbucketCredential {
  return { site, method: 'http-token', secret, account: 'dev', savedAt: '2026-11-17T00:00:00.000Z', ...overrides };
}

function storeFilePath(): string {
  return path.join(pathsState.configDir, 'bitbucket-credentials.json');
}

beforeEach(async () => {
  pathsState.configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bitbucket-credential-store-'));
  // The host map and the cache are module state, so each test gets a fresh module.
  vi.resetModules();
  store = await import('../../src/main/boards/adapters/bitbucket/credential-store');
});

afterEach(() => {
  fs.rmSync(pathsState.configDir, { recursive: true, force: true });
});

describe('save and load', () => {
  it('keeps one sign-in per server, replacing the same server and never writing a secret in plaintext', async () => {
    await store.saveBitbucketCredential(credentialFor('https://bitbucket.example.com', 'plaintext-marker-secret'));
    await store.saveBitbucketCredential(credentialFor('https://bitbucket.org', 'atlassian', { method: 'api-token', email: 'dev@example.com' }));
    await store.saveBitbucketCredential(credentialFor('https://bitbucket.example.com', 'replacement'));
    const loaded = await store.loadBitbucketCredentials();
    expect(Object.keys(loaded).sort()).toEqual(['https://bitbucket.example.com', 'https://bitbucket.org']);
    expect(loaded['https://bitbucket.example.com'].secret).toBe('replacement');
    const onDisk = fs.readFileSync(storeFilePath(), 'utf8');
    expect(onDisk).not.toContain('replacement');
    expect(onDisk).not.toContain('dev@example.com');
  });

  it('is empty when nothing is saved', async () => {
    expect(await store.loadBitbucketCredentials()).toEqual({});
  });

  it('drops an api-token with no email, an empty secret, an empty site and an unknown method, keeping the valid ones', async () => {
    const { encryptSecret } = await import('../../src/main/boards/shared/auth');
    const valid = credentialFor('https://bitbucket.example.com', 'good');
    const oauth = credentialFor('https://bitbucket.org', 'access', { method: 'oauth', refreshToken: 'refresh' });
    const stored = {
      sites: {
        [valid.site]: valid,
        [oauth.site]: oauth,
        'https://no-email.example.com': credentialFor('https://no-email.example.com', 'x', { method: 'api-token' }),
        'https://empty-email.example.com': credentialFor('https://empty-email.example.com', 'x', { method: 'api-token', email: '' }),
        'https://no-secret.example.com': credentialFor('https://no-secret.example.com', ''),
        'no-site': credentialFor('', 'x'),
        'https://bad-method.example.com': { ...credentialFor('https://bad-method.example.com', 'x'), method: 'password' },
      },
    };
    fs.writeFileSync(storeFilePath(), JSON.stringify({ encrypted: await encryptSecret(JSON.stringify(stored)) }));
    const loaded = await store.loadBitbucketCredentials();
    expect(Object.keys(loaded).sort()).toEqual(['https://bitbucket.example.com', 'https://bitbucket.org']);
  });
});

describe('credentialForUrl', () => {
  const cloud = credentialFor('https://bitbucket.org', 'cloud');

  it('matches the exact base and a link under it, case-insensitively', () => {
    const credentials = { [cloud.site]: cloud };
    expect(store.credentialForUrl(credentials, 'https://bitbucket.org')).toBe(cloud);
    expect(store.credentialForUrl(credentials, 'https://bitbucket.org/acme/web')).toBe(cloud);
    expect(store.credentialForUrl(credentials, 'https://Bitbucket.org/Acme/Web')).toBe(cloud);
  });

  it('does not match a look-alike host that merely starts with the base', () => {
    expect(store.credentialForUrl({ [cloud.site]: cloud }, 'https://bitbucket.org.evil.example/acme/web')).toBeUndefined();
  });

  it('picks the longest base when one server sits under a context path of another', () => {
    const bare = credentialFor('https://example.com', 'bare');
    const prefixed = credentialFor('https://example.com/bitbucket', 'prefixed');
    const credentials = { [bare.site]: bare, [prefixed.site]: prefixed };
    expect(store.credentialForUrl(credentials, 'https://example.com/bitbucket/projects/K/repos/r')).toBe(prefixed);
    expect(store.credentialForUrl(credentials, 'https://example.com/other/projects/K/repos/r')).toBe(bare);
  });

  it('picks the longest base whatever order the credentials were saved in', () => {
    const bare = credentialFor('https://example.com', 'bare');
    const prefixed = credentialFor('https://example.com/bitbucket', 'prefixed');
    expect(store.credentialForUrl({ [prefixed.site]: prefixed, [bare.site]: bare }, 'https://example.com/bitbucket/x')).toBe(prefixed);
  });

  it('returns undefined with no credentials', () => {
    expect(store.credentialForUrl({}, 'https://bitbucket.org/acme/web')).toBeUndefined();
  });
});

describe('hostNameOf', () => {
  it('lowercases the host and drops the port and path', () => {
    expect(store.hostNameOf('https://Bitbucket.Example.com:7990/context')).toBe('bitbucket.example.com');
  });

  it('is null for a site that is not a URL', () => {
    expect(store.hostNameOf('not a url')).toBeNull();
  });
});

describe('connectedBitbucketSites', () => {
  it('is empty until a read or a save', () => {
    expect(store.connectedBitbucketSites().size).toBe(0);
  });

  it('maps every saved server\'s host to its base once the cache is warmed', async () => {
    await store.saveBitbucketCredential(credentialFor('https://bitbucket.example.com:7990', 'a'));
    await store.saveBitbucketCredential(credentialFor('https://example.com/bitbucket', 'b'));
    store.forgetCachedBitbucketCredentials();
    await store.warmBitbucketCredentialCache();
    const sites = store.connectedBitbucketSites();
    expect(sites.get('bitbucket.example.com')).toBe('https://bitbucket.example.com:7990');
    expect(sites.get('example.com')).toBe('https://example.com/bitbucket');
  });

  it('adds a host the moment its sign-in is saved, with no read in between', async () => {
    await store.saveBitbucketCredential(credentialFor('https://bitbucket.example.com', 'a'));
    expect(store.connectedBitbucketSites().get('bitbucket.example.com')).toBe('https://bitbucket.example.com');
  });

  it('keeps the first server a host names right after the second is saved, as a fresh read of the file does', async () => {
    await store.saveBitbucketCredential(credentialFor('https://bitbucket.example.com/a', 'a'));
    await store.saveBitbucketCredential(credentialFor('https://bitbucket.example.com/b', 'b'));
    expect(store.connectedBitbucketSites().get('bitbucket.example.com')).toBe('https://bitbucket.example.com/a');
    store.forgetCachedBitbucketCredentials();
    await store.warmBitbucketCredentialCache();
    expect(store.connectedBitbucketSites().get('bitbucket.example.com')).toBe('https://bitbucket.example.com/a');
  });

  it('keeps the first server when two share a host', async () => {
    await store.saveBitbucketCredential(credentialFor('https://example.com/one', 'a'));
    await store.saveBitbucketCredential(credentialFor('https://example.com/two', 'b'));
    store.forgetCachedBitbucketCredentials();
    await store.warmBitbucketCredentialCache();
    expect(store.connectedBitbucketSites().get('example.com')).toBe('https://example.com/one');
  });
});

describe('the credential cache', () => {
  it('reads the file once until forgotten, and a save forgets it', async () => {
    await store.saveBitbucketCredential(credentialFor('https://bitbucket.example.com', 'first'));
    const first = await store.cachedBitbucketCredentials();
    // A change on disk that bypasses the store is not seen while the cache holds.
    fs.rmSync(storeFilePath());
    expect(await store.cachedBitbucketCredentials()).toBe(first);
    await store.saveBitbucketCredential(credentialFor('https://other.example.com', 'second'));
    const afterSave = await store.cachedBitbucketCredentials();
    expect(afterSave).not.toBe(first);
    expect(Object.keys(afterSave)).toEqual(['https://other.example.com']);
  });
});
