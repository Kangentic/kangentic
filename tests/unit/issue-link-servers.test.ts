import { describe, it, expect, vi, beforeEach } from 'vitest';

const sites = new Set<string>();
const warmGitLabCredentialCache = vi.fn<() => Promise<void>>();
const reportMock = vi.fn();

vi.mock('../../src/main/boards/adapters/gitlab/credential-store', () => ({
  connectedGitLabSites: () => new Set(sites),
  warmGitLabCredentialCache: () => warmGitLabCredentialCache(),
}));

vi.mock('../../src/main/analytics/handled-report', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../src/main/analytics/handled-report')>();
  return { ...actual, createChokepointReporter: () => ({ report: reportMock, reset: vi.fn() }) };
});

const { issueLinkServers, readyIssueLinkServers } = await import('../../src/main/issue-links/issue-link-servers');

const SELF_MANAGED = 'https://corp.example.com/gitlab';

describe('readyIssueLinkServers', () => {
  beforeEach(() => {
    sites.clear();
    warmGitLabCredentialCache.mockReset();
    reportMock.mockReset();
  });

  it('reads the connected sites as they are for the synchronous reader', () => {
    sites.add(SELF_MANAGED);
    expect(issueLinkServers()).toEqual({ gitlab: new Set([SELF_MANAGED]) });
  });

  it('waits for the sign-ins to be read, so a site the read adds is in the result', async () => {
    warmGitLabCredentialCache.mockImplementation(async () => {
      await Promise.resolve();
      sites.add(SELF_MANAGED);
    });

    expect(await readyIssueLinkServers()).toEqual({ gitlab: new Set([SELF_MANAGED]) });
    expect(reportMock).not.toHaveBeenCalled();
  });

  it('reports a failed read once under the servers_warm stage and still resolves with the known servers', async () => {
    sites.add(SELF_MANAGED);
    const failure = new Error('keychain locked');
    warmGitLabCredentialCache.mockRejectedValue(failure);

    expect(await readyIssueLinkServers()).toEqual({ gitlab: new Set([SELF_MANAGED]) });
    expect(reportMock).toHaveBeenCalledTimes(1);
    expect(reportMock).toHaveBeenCalledWith(failure, { tags: { stage: 'servers_warm' } });
  });
});
