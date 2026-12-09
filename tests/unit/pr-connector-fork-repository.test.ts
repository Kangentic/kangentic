/**
 * `forkRepositoryOf` decides a PR head's repository. A fork must never read as
 * null: null means "a branch of origin", which would offer the fork's branch for
 * publishing to the wrong repository.
 */
import { describe, expect, it } from 'vitest';
import { forkRepositoryOf } from '../../src/main/pr/shared/pr-connector';
import { UNNAMED_FORK_REPOSITORY } from '../../src/shared/types';

describe('forkRepositoryOf', () => {
  it.each([
    [false, 'contributor/project'],
    [false, null],
    [null, 'contributor/project'],
    [undefined, undefined],
  ])('is null for a head in the base repository (cross-repository %j, named %j)', (isCrossRepository, named) => {
    expect(forkRepositoryOf(isCrossRepository, named)).toBeNull();
  });

  it('is the name for a fork the host names', () => {
    expect(forkRepositoryOf(true, 'contributor/project')).toBe('contributor/project');
  });

  it.each([null, undefined, ''])('is the unnamed-fork marker for a fork with name %j, never null', (named) => {
    expect(forkRepositoryOf(true, named)).toBe(UNNAMED_FORK_REPOSITORY);
  });
});
