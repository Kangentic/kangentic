/**
 * The GitLab credential cache: the merge request connector reads the saved
 * sign-ins every few seconds, so the file is read once and kept until a save,
 * and the set of connected host names its synchronous `matchesRemote` asks stays
 * right across a save that lands while a read is still in flight.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitLabCredential } from '../../src/main/boards/adapters/gitlab/credential-store';

const storeControl = vi.hoisted(() => ({
  load: vi.fn(),
  save: vi.fn(),
}));

vi.mock('../../src/main/boards/shared/site-credential-store', () => ({
  createSiteCredentialStore: () => ({
    load: (...args: unknown[]) => storeControl.load(...args),
    save: (...args: unknown[]) => storeControl.save(...args),
  }),
}));

vi.mock('../../src/main/config/paths', () => ({
  PATHS: { configDir: 'config-dir-for-tests' },
}));

function credential(site: string): GitLabCredential {
  return { site, method: 'token', secret: `secret-${site}`, account: 'dev', savedAt: '2026-11-01T00:00:00.000Z' };
}

type CredentialMap = Record<string, GitLabCredential>;

async function freshStore() {
  vi.resetModules();
  return import('../../src/main/boards/adapters/gitlab/credential-store');
}

beforeEach(() => {
  storeControl.load.mockReset();
  storeControl.save.mockReset();
  storeControl.save.mockResolvedValue(undefined);
});

describe('cachedGitLabCredentials', () => {
  it('reads the file once and reuses the answer', async () => {
    const credentials: CredentialMap = { 'https://gitlab.com': credential('https://gitlab.com') };
    storeControl.load.mockResolvedValue(credentials);
    const store = await freshStore();
    expect(await store.cachedGitLabCredentials()).toBe(credentials);
    expect(await store.cachedGitLabCredentials()).toBe(credentials);
    expect(storeControl.load).toHaveBeenCalledTimes(1);
  });

  it('does not keep a rejected read, so the next call loads again', async () => {
    const credentials: CredentialMap = { 'https://gitlab.com': credential('https://gitlab.com') };
    storeControl.load.mockRejectedValueOnce(new Error('keychain refused'));
    storeControl.load.mockResolvedValueOnce(credentials);
    const store = await freshStore();
    await expect(store.cachedGitLabCredentials()).rejects.toThrow('keychain refused');
    // The cache entry is dropped on the rejection's own microtask turn.
    await Promise.resolve();
    expect(await store.cachedGitLabCredentials()).toBe(credentials);
    expect(storeControl.load).toHaveBeenCalledTimes(2);
  });
});

describe('connectedGitLabHosts', () => {
  it('is empty before the first read', async () => {
    const store = await freshStore();
    expect([...store.connectedGitLabHosts()]).toEqual([]);
  });

  it('holds lowercased host names without a port after a read, and skips a site that is not a URL', async () => {
    storeControl.load.mockResolvedValue({
      'https://GitLab.Example.com:8443/team': credential('https://GitLab.Example.com:8443/team'),
      'https://gitlab.com': credential('https://gitlab.com'),
      'not a url': credential('not a url'),
    });
    const store = await freshStore();
    await store.cachedGitLabCredentials();
    expect([...store.connectedGitLabHosts()].sort()).toEqual(['gitlab.com', 'gitlab.example.com']);
  });

  it('adds a saved sign-in host at once and forgets the cache so the next read reloads', async () => {
    storeControl.load.mockResolvedValue({ 'https://gitlab.com': credential('https://gitlab.com') });
    const store = await freshStore();
    await store.cachedGitLabCredentials();
    await store.saveGitLabCredential(credential('https://Git.Example.com'));
    expect(store.connectedGitLabHosts().has('git.example.com')).toBe(true);
    expect(store.connectedGitLabHosts().has('gitlab.com')).toBe(true);
    expect(storeControl.save).toHaveBeenCalledTimes(1);

    await store.cachedGitLabCredentials();
    expect(storeControl.load).toHaveBeenCalledTimes(2);
  });

  it('forgets the cache when the save throws, and adds no host', async () => {
    storeControl.load.mockResolvedValue({});
    storeControl.save.mockRejectedValue(new Error('disk full'));
    const store = await freshStore();
    await store.cachedGitLabCredentials();
    await expect(store.saveGitLabCredential(credential('https://git.example.com'))).rejects.toThrow('disk full');
    expect(store.connectedGitLabHosts().has('git.example.com')).toBe(false);
    await store.cachedGitLabCredentials();
    expect(storeControl.load).toHaveBeenCalledTimes(2);
  });

  it('keeps a host saved while an older read was in flight when that read resolves', async () => {
    let resolveOldRead: (credentials: CredentialMap) => void = () => {};
    storeControl.load.mockImplementationOnce(() => new Promise<CredentialMap>((resolve) => { resolveOldRead = resolve; }));
    const store = await freshStore();
    const oldRead = store.cachedGitLabCredentials();

    await store.saveGitLabCredential(credential('https://git.example.com'));
    expect(store.connectedGitLabHosts().has('git.example.com')).toBe(true);

    // The read started before the save, so its snapshot does not hold the new server.
    resolveOldRead({ 'https://gitlab.com': credential('https://gitlab.com') });
    await oldRead;

    expect(store.connectedGitLabHosts().has('git.example.com')).toBe(true);
    expect(store.connectedGitLabHosts().has('gitlab.com')).toBe(true);
  });
});

describe('connectedGitLabSites', () => {
  it('is empty before the first read', async () => {
    const store = await freshStore();
    expect([...store.connectedGitLabSites()]).toEqual([]);
  });

  it('holds the whole base URL of each saved server after a warm read, path prefix included', async () => {
    storeControl.load.mockResolvedValue({
      'https://gitlab.com': credential('https://gitlab.com'),
      'https://corp.example.com/gitlab': credential('https://corp.example.com/gitlab'),
    });
    const store = await freshStore();
    await store.warmGitLabCredentialCache();
    expect([...store.connectedGitLabSites()].sort()).toEqual(['https://corp.example.com/gitlab', 'https://gitlab.com']);
  });

  it('a save adds its site to the sites and its lowercased, port-less host to the hosts', async () => {
    storeControl.load.mockResolvedValue({ 'https://gitlab.com': credential('https://gitlab.com') });
    const store = await freshStore();
    await store.warmGitLabCredentialCache();
    await store.saveGitLabCredential(credential('https://Git.Example.com:8443/gl'));
    expect(store.connectedGitLabSites().has('https://Git.Example.com:8443/gl')).toBe(true);
    expect(store.connectedGitLabSites().has('https://gitlab.com')).toBe(true);
    expect(store.connectedGitLabHosts().has('git.example.com')).toBe(true);
    expect(store.connectedGitLabHosts().has('gitlab.com')).toBe(true);
  });

  it('keeps a site saved while an older read was in flight when that read resolves', async () => {
    let resolveOldRead: (credentials: CredentialMap) => void = () => {};
    storeControl.load.mockImplementationOnce(() => new Promise<CredentialMap>((resolve) => { resolveOldRead = resolve; }));
    const store = await freshStore();
    const oldRead = store.cachedGitLabCredentials();
    await store.saveGitLabCredential(credential('https://git.example.com'));
    resolveOldRead({ 'https://gitlab.com': credential('https://gitlab.com') });
    await oldRead;
    expect([...store.connectedGitLabSites()].sort()).toEqual(['https://git.example.com', 'https://gitlab.com']);
  });
});
