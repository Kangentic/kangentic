/**
 * `dropCandidatesSharingBaseHistory`: a PR whose own base branch already holds
 * the commit a task sits on shares only base history with it, and must not be
 * linked. Dropping one that is not (a merged PR, an unfetched base) unlinks a
 * task's real PR. Git's answer is stubbed; the decision is the code under test.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const isShaContainedInRef = vi.hoisted(() => vi.fn<(cwd: string, ref: string, sha: string) => Promise<boolean | null>>());
vi.mock('../../src/main/git/worktree-head', () => ({ isShaContainedInRef }));

import { dropCandidatesSharingBaseHistory } from '../../src/main/pr/shared/pr-base-history';

interface Candidate {
  id: string;
  base?: string;
  merged?: boolean;
}

const read = {
  isMerged: (candidate: Candidate) => candidate.merged === true,
  baseRefOf: (candidate: Candidate) => candidate.base,
};

function survivorIds(items: Candidate[]): Promise<string[]> {
  return dropCandidatesSharingBaseHistory('/repo', 'abc123', items, read).then((survivors) => survivors.map((candidate) => candidate.id));
}

beforeEach(() => {
  isShaContainedInRef.mockReset();
});

describe('dropCandidatesSharingBaseHistory', () => {
  it('returns nothing for nothing, and asks git nothing', async () => {
    await expect(survivorIds([])).resolves.toEqual([]);
    expect(isShaContainedInRef).not.toHaveBeenCalled();
  });

  it('drops a candidate whose base already contains the commit', async () => {
    isShaContainedInRef.mockResolvedValue(true);
    await expect(survivorIds([{ id: 'sibling', base: 'main' }])).resolves.toEqual([]);
    expect(isShaContainedInRef).toHaveBeenCalledWith('/repo', 'main', 'abc123');
  });

  it('keeps a candidate whose base does not contain the commit', async () => {
    isShaContainedInRef.mockResolvedValue(false);
    await expect(survivorIds([{ id: 'own', base: 'main' }])).resolves.toEqual(['own']);
  });

  it('keeps a candidate whose base git cannot judge (never fetched)', async () => {
    isShaContainedInRef.mockResolvedValue(null);
    await expect(survivorIds([{ id: 'unknown', base: 'release' }])).resolves.toEqual(['unknown']);
  });

  it('keeps a merged candidate without asking: its own commits are in its base now', async () => {
    isShaContainedInRef.mockResolvedValue(true);
    await expect(survivorIds([{ id: 'merged', base: 'main', merged: true }])).resolves.toEqual(['merged']);
    expect(isShaContainedInRef).not.toHaveBeenCalled();
  });

  it('keeps a candidate that names no base without asking', async () => {
    isShaContainedInRef.mockResolvedValue(true);
    await expect(survivorIds([{ id: 'baseless' }])).resolves.toEqual(['baseless']);
    expect(isShaContainedInRef).not.toHaveBeenCalled();
  });

  it('asks once per base ref, and keeps the order of the survivors', async () => {
    isShaContainedInRef.mockImplementation(async (_cwd, ref) => ref === 'main');
    const survivors = await survivorIds([
      { id: 'a', base: 'main' },
      { id: 'b', base: 'release' },
      { id: 'c', base: 'main' },
      { id: 'd', base: 'release' },
    ]);
    expect(survivors).toEqual(['b', 'd']);
    expect(isShaContainedInRef.mock.calls.map((call) => call[1])).toEqual(['main', 'release']);
  });
});
