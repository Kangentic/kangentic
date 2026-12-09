/**
 * `pullRequestHeadLocation` says where a fork PR's head can be fetched from: a
 * configured remote that already points at the fork (so git reuses its name and
 * credentials), else the fork's URL built from origin's host and protocol. A
 * wrong answer fetches or pushes a fork PR's branch from the wrong place.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UNNAMED_FORK_REPOSITORY } from '../../src/shared/types';

const state = vi.hoisted(() => ({
  remotes: null as ReadonlyArray<{ name: string; url: string }> | null,
}));

vi.mock('../../src/main/git/git-remotes', () => ({
  readRemotes: async () => state.remotes,
  readRemoteUrls: async () => state.remotes?.map((remote) => remote.url) ?? null,
  invalidateRemoteUrlsCache: () => {},
}));

import { pullRequestHeadLocation } from '../../src/main/pr/pr-registry';

const ORIGIN = { name: 'origin', url: 'https://github.com/base-org/repo.git' };

beforeEach(() => {
  state.remotes = [ORIGIN];
});

describe('pullRequestHeadLocation', () => {
  it('names a configured remote that points at the fork, whatever its protocol', async () => {
    state.remotes = [ORIGIN, { name: 'upstream-clone', url: 'git@github.com:contributor/repo.git' }];
    await expect(pullRequestHeadLocation('/repo', 'contributor/repo')).resolves.toEqual({ remote: 'upstream-clone' });
  });

  it('builds the fork URL from origin when no remote points at the fork', async () => {
    state.remotes = [ORIGIN, { name: 'someone-else', url: 'https://github.com/other/repo.git' }];
    await expect(pullRequestHeadLocation('/repo', 'contributor/repo')).resolves.toEqual({ url: 'https://github.com/contributor/repo.git' });
  });

  it('keeps origin\'s own protocol in the built URL', async () => {
    state.remotes = [{ name: 'origin', url: 'git@github.com:base-org/repo.git' }];
    await expect(pullRequestHeadLocation('/repo', 'contributor/repo')).resolves.toEqual({ url: 'git@github.com:contributor/repo.git' });
  });

  it('never names origin for a fork, which is a different repository', async () => {
    const location = await pullRequestHeadLocation('/repo', 'contributor/repo');
    expect(location).not.toEqual({ remote: 'origin' });
  });

  it('answers null for an unnamed fork, without reading anything into a URL', async () => {
    await expect(pullRequestHeadLocation('/repo', UNNAMED_FORK_REPOSITORY)).resolves.toBeNull();
  });

  it.each([
    ['no readable remotes', null],
    ['no remotes', []],
    ['an origin no connector owns', [{ name: 'origin', url: 'https://example.invalid/base-org/repo.git' }]],
  ])('answers null with %s', async (_label, remotes) => {
    state.remotes = remotes;
    await expect(pullRequestHeadLocation('/repo', 'contributor/repo')).resolves.toBeNull();
  });

  it('answers null for a repository path the connector refuses to build', async () => {
    await expect(pullRequestHeadLocation('/repo', 'contributor/../repo')).resolves.toBeNull();
  });
});
