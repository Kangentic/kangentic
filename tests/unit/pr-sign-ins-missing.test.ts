/**
 * `pullRequestSignInsMissing`, the read behind a PR pill's "Connect Bitbucket in
 * Backlog > Import Tasks" line (pick 6A). It runs over the real registered
 * connectors, so each link reaches the connector that claims it, a host whose
 * connector has no sign-in of its own (GitHub, Azure DevOps) never gets a line,
 * and a failed read neither breaks the other links nor escapes to the renderer.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { BitbucketCredential } from '../../src/main/boards/adapters/bitbucket/credential-store';
import type { GitLabCredential } from '../../src/main/boards/adapters/gitlab/credential-store';

const state = vi.hoisted(() => ({
  bitbucket: {} as Record<string, BitbucketCredential>,
  gitLab: {} as Record<string, GitLabCredential>,
  bitbucketReadFails: false,
}));

vi.mock('../../src/main/boards/adapters/bitbucket/credential-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/boards/adapters/bitbucket/credential-store')>()),
  cachedBitbucketCredentials: async () => {
    if (state.bitbucketReadFails) throw new TypeError('credential file unreadable');
    return state.bitbucket;
  },
}));
vi.mock('../../src/main/boards/adapters/gitlab/credential-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/boards/adapters/gitlab/credential-store')>()),
  cachedGitLabCredentials: async () => state.gitLab,
}));
const reportHandledError = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError }));

import { pullRequestSignInsMissing } from '../../src/main/pr/pr-registry';
import { prReporter } from '../../src/main/pr/pr-report';

const BITBUCKET_PR = 'https://bitbucket.org/acme/web/pull-requests/7';
const GITLAB_MR = 'https://gitlab.com/group/project/-/merge_requests/3';
const GITHUB_PR = 'https://github.com/owner/repo/pull/12';

const BITBUCKET_SIGN_IN: BitbucketCredential = {
  site: 'https://bitbucket.org', method: 'api-token', secret: 'token', email: 'dev@example.com', account: 'dev',
  savedAt: '2026-12-06T00:00:00.000Z',
};

beforeEach(() => {
  state.bitbucket = {};
  state.gitLab = {};
  state.bitbucketReadFails = false;
  reportHandledError.mockReset();
  prReporter.reset();
});

describe('pullRequestSignInsMissing', () => {
  it('names the host of each link Kangentic holds no sign-in for, and skips hosts that sign in another way', async () => {
    await expect(pullRequestSignInsMissing([BITBUCKET_PR, GITLAB_MR, GITHUB_PR])).resolves.toEqual({
      [BITBUCKET_PR]: 'Bitbucket',
      [GITLAB_MR]: 'GitLab',
    });
  });

  it('leaves out a link whose host is connected', async () => {
    state.bitbucket = { [BITBUCKET_SIGN_IN.site]: BITBUCKET_SIGN_IN };
    await expect(pullRequestSignInsMissing([BITBUCKET_PR, GITLAB_MR])).resolves.toEqual({ [GITLAB_MR]: 'GitLab' });
  });

  it('reports a failed read and still answers for the other links', async () => {
    state.bitbucketReadFails = true;
    await expect(pullRequestSignInsMissing([BITBUCKET_PR, GITLAB_MR])).resolves.toEqual({ [GITLAB_MR]: 'GitLab' });
    expect(reportHandledError).toHaveBeenCalledTimes(1);
  });

  it('answers nothing for no links, or a link no connector claims', async () => {
    await expect(pullRequestSignInsMissing([])).resolves.toEqual({});
    await expect(pullRequestSignInsMissing(['https://example.com/not/a/pr'])).resolves.toEqual({});
  });
});
