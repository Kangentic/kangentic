/**
 * Whether Create pull request is offered for a repository, and why it is off:
 * the owner of the primary remote decides, and a reason that cannot be read
 * leaves Create on and is reported rather than thrown.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PRConnector, PRCreateBlock } from '../../src/main/pr/shared/pr-connector';

const state = vi.hoisted(() => ({
  remotes: [] as readonly string[],
  report: vi.fn(),
}));

vi.mock('../../src/main/git/git-remotes', () => ({
  readRemoteUrls: async () => state.remotes,
  invalidateRemoteUrlsCache: () => {},
}));
vi.mock('../../src/main/pr/pr-report', () => ({ prReporter: { report: state.report } }));

const registry = await import('../../src/main/pr/pr-registry');

const STUB_REMOTE = 'https://stub-host.example/team/repo.git';
const UNOWNED_REMOTE = 'https://nobody-owns-this.example/team/repo.git';
const BLOCK: PRCreateBlock = { kind: 'sign-in-read-only', provider: 'GitLab' };

function stubConnector(overrides: Partial<PRConnector>): PRConnector {
  return {
    name: 'Stub',
    matchesRemote: (remoteUrls) => remoteUrls.some((url) => url.includes('stub-host.example')),
    matchesCommand: () => false,
    extract: () => null,
    createPullRequest: async () => ({ number: 1, url: 'https://stub-host.example/pr/1' }),
    ...overrides,
  };
}

// The registry's own array, so the real dispatch runs; the stub sits first and is taken out again after each case.
const connectors = registry.registeredPRConnectors as PRConnector[];
let installed: PRConnector | null = null;

function install(connector: PRConnector): void {
  installed = connector;
  connectors.unshift(connector);
}

beforeEach(() => {
  state.report.mockReset();
  state.remotes = [STUB_REMOTE];
});

afterEach(() => {
  if (installed) connectors.splice(connectors.indexOf(installed), 1);
  installed = null;
});

describe('createPullRequestAvailability', () => {
  it('offers nothing when no connector owns the primary remote', async () => {
    state.remotes = [UNOWNED_REMOTE, STUB_REMOTE];
    install(stubConnector({}));
    await expect(registry.createPullRequestAvailability('/repo')).resolves.toEqual({ canCreate: false, blocked: null });
  });

  it('offers Create with no block when the owner has no reason to give', async () => {
    install(stubConnector({}));
    await expect(registry.createPullRequestAvailability('/repo')).resolves.toEqual({ canCreate: true, blocked: null });
  });

  it('carries the block the owner resolves', async () => {
    install(stubConnector({ createBlockedReason: async () => BLOCK }));
    await expect(registry.createPullRequestAvailability('/repo')).resolves.toEqual({ canCreate: true, blocked: BLOCK });
  });

  it('keeps Create on and reports, instead of throwing, when the owner cannot read its reason', async () => {
    const failure = new Error('credential store unreadable');
    install(stubConnector({ createBlockedReason: async () => { throw failure; } }));
    await expect(registry.createPullRequestAvailability('/repo')).resolves.toEqual({ canCreate: true, blocked: null });
    expect(state.report).toHaveBeenCalledWith(failure, { tags: { stage: 'create_blocked_reason' } });
  });
});
