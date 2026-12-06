/**
 * Pick the best PR from a candidate list for inferred (branch- or commit-based)
 * resolution, guarding against mislinks. Shared by the GitHub, Azure DevOps and
 * GitLab connectors:
 *   - drop fork (cross-repository) candidates: an inferred match on a shared
 *     branch name or commit is never reliably this task's PR (a by-number
 *     resolve skips this, since an explicit number is unambiguous),
 *   - with a `branchHint`, keep the candidates whose source branch is the hint;
 *     when none is and more than one candidate is left, return null rather than
 *     guess,
 *   - then prefer an open one (draft included), then a matching base branch,
 *     then the most recently updated.
 *
 * The `else if` below looks like a bug and is not. When `branchHint` matches no
 * candidate, a pool of MORE than one returns null (refuse to guess), but a pool
 * of exactly one FALLS THROUGH and that lone candidate wins. That is the anchor
 * for a task whose stored branch is not the PR's source branch, the case this was
 * written against: a worktree slug of `rework-dev-database-011d9fab` against a PR
 * source branch of `bugfix/7927-dev-database-managed-identity`. A "cleaner"
 * version that requires a hint match leaves such a task unlinked forever.
 */

export interface DisambiguationCandidate {
  isCrossRepository?: boolean;
  headRefName?: string;
  baseRefName?: string;
  updatedAt?: string;
}

export function disambiguatePRCandidates<Candidate extends DisambiguationCandidate>(
  items: readonly Candidate[],
  options: {
    /** True for a candidate that is still open, draft included. */
    isOpen: (candidate: Candidate) => boolean;
    baseBranch?: string;
    branchHint?: string;
  },
): Candidate | null {
  const { isOpen, baseBranch, branchHint } = options;
  let pool = items.filter((item) => !item.isCrossRepository);
  if (pool.length === 0) return null;

  if (branchHint) {
    const matching = pool.filter((item) => item.headRefName === branchHint);
    if (matching.length > 0) {
      pool = matching;
    } else if (pool.length > 1) {
      // Several PRs and none is on this task's branch: don't guess.
      return null;
    }
  }

  const score = (item: Candidate): number => {
    let value = 0;
    if (isOpen(item)) value += 100;
    if (baseBranch && item.baseRefName === baseBranch) value += 10;
    return value;
  };
  return [...pool].sort((left, right) => {
    const scoreDelta = score(right) - score(left);
    if (scoreDelta !== 0) return scoreDelta;
    return (right.updatedAt ?? '').localeCompare(left.updatedAt ?? '');
  })[0];
}
