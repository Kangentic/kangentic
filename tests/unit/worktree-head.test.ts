/**
 * Unit tests for readWorktreeHead - the helper that reads the live HEAD
 * branch and tip SHA from a worktree without a real git repository.
 *
 * The function wraps two `gitAt(path).revparse()` calls:
 *   1. `--abbrev-ref HEAD` -> the symbolic branch name, or the literal string
 *      "HEAD" when the repo is in a detached-HEAD state.
 *   2. `HEAD` -> the full commit SHA.
 *
 * `branch` is null when:
 *   - the abbrev-ref output is the literal string "HEAD" (detached HEAD)
 *   - the output is empty or only whitespace
 *   - any git error is thrown
 * `sha` is null only when a git error is thrown; it survives a detached HEAD.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// One shared mock object that both revparse and raw calls route through. The
// mocks are configured per-test to return the desired values.
const mockGit = {
  revparse: vi.fn<(args: string[]) => Promise<string>>(),
  raw: vi.fn<(args: string[]) => Promise<string>>(),
};

vi.mock('../../src/main/git/git-client', () => ({
  gitAt: vi.fn(() => mockGit),
}));

import { readWorktreeHead, readWorktreeHeadUnqueued, hasCommitsAheadOfBase, isShaContainedInRef, readRefsPointingAtSha, readLocalBranchSha, readCheckoutLoss } from '../../src/main/git/worktree-head';
import { viaGitRead } from '../../src/main/git/git-read-queue';
import { gitAt } from '../../src/main/git/git-client';

describe('readWorktreeHead', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the branch name and SHA for a normal (attached) HEAD', async () => {
    // First call: abbrev-ref returns the branch name.
    // Second call: HEAD returns the commit SHA.
    mockGit.revparse
      .mockResolvedValueOnce('feat/my-feature\n')
      .mockResolvedValueOnce('a1b2c3d4e5f67890a1b2c3d4e5f67890a1b2c3d4\n');

    const result = await readWorktreeHead('/mock/worktree');

    expect(result.branch).toBe('feat/my-feature');
    expect(result.sha).toBe('a1b2c3d4e5f67890a1b2c3d4e5f67890a1b2c3d4');
  });

  it('returns branch: null when abbrev-ref outputs the literal string "HEAD" (detached HEAD)', async () => {
    // In a detached-HEAD state git prints "HEAD" as the abbrev-ref output.
    // The SHA is still valid and should be returned.
    mockGit.revparse
      .mockResolvedValueOnce('HEAD\n')
      .mockResolvedValueOnce('deadbeef00000000000000000000000000000000\n');

    const result = await readWorktreeHead('/mock/worktree');

    expect(result.branch).toBeNull();
    expect(result.sha).toBe('deadbeef00000000000000000000000000000000');
  });

  it('returns branch: null when abbrev-ref outputs empty or whitespace-only', async () => {
    // Some git configurations emit an empty string instead of a branch name
    // when the repo has no commits yet (unborn branch).
    mockGit.revparse
      .mockResolvedValueOnce('   \n')
      .mockResolvedValueOnce('0000000000000000000000000000000000000000\n');

    const result = await readWorktreeHead('/mock/worktree');

    expect(result.branch).toBeNull();
    // SHA can still be valid in some unborn states (it may also be empty; test
    // only the branch null-guard here since that is the invariant under test).
  });

  it('returns { branch: null, sha: null } when git throws', async () => {
    // If the worktree directory is gone or not a git repo, gitAt throws.
    // The catch block returns the all-null safe default.
    mockGit.revparse.mockRejectedValue(new Error('not a git repository'));

    const result = await readWorktreeHead('/mock/missing-worktree');

    expect(result.branch).toBeNull();
    expect(result.sha).toBeNull();
  });

  it('invokes gitAt with the caller-supplied path', async () => {
    const { gitAt } = await import('../../src/main/git/git-client');
    mockGit.revparse
      .mockResolvedValueOnce('main\n')
      .mockResolvedValueOnce('cafebabe00000000000000000000000000000000\n');

    await readWorktreeHead('/mock/specific-path');

    expect(gitAt).toHaveBeenCalledWith('/mock/specific-path');
  });

  it('calls revparse with --abbrev-ref HEAD and HEAD in order', async () => {
    mockGit.revparse
      .mockResolvedValueOnce('main\n')
      .mockResolvedValueOnce('abc000\n');

    await readWorktreeHead('/mock/worktree');

    expect(mockGit.revparse).toHaveBeenNthCalledWith(1, ['--abbrev-ref', 'HEAD']);
    expect(mockGit.revparse).toHaveBeenNthCalledWith(2, ['HEAD']);
  });

  it('trims surrounding whitespace from the branch name and SHA', async () => {
    // Verify the trim() calls so callers can rely on clean output.
    mockGit.revparse
      .mockResolvedValueOnce('  release/v2.0  \n')
      .mockResolvedValueOnce('  beef1234  \n');

    const result = await readWorktreeHead('/mock/worktree');

    expect(result.branch).toBe('release/v2.0');
    expect(result.sha).toBe('beef1234');
  });
});

/**
 * hasCommitsAheadOfBase is the Tier-3 guard that keeps the PR confidence ladder
 * from attributing a base-branch tip (which a freshly-branched worktree sits on)
 * to the task. `rev-list --count <base>..<sha>` is the number of commits
 * reachable from <sha> but not from <base>: 0 means the commit is already
 * contained in base (a branchless worktree, or any rebase/squash/merge tip), so
 * the commit anchor must be skipped; >0 means the commit is the task's own work.
 */
describe('hasCommitsAheadOfBase', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns true when the commit has commits of its own ahead of base (count > 0)', async () => {
    mockGit.raw.mockResolvedValue('3');
    expect(await hasCommitsAheadOfBase('/mock/repo', 'main', 'abc123')).toBe(true);
  });

  it('returns false when the commit is already contained in base (count 0)', async () => {
    // A fresh worktree sits on base's tip: 0 commits ahead -> skip the anchor so
    // the last-merged PR is never attributed to the task.
    mockGit.raw.mockResolvedValue('0');
    expect(await hasCommitsAheadOfBase('/mock/repo', 'main', 'base-tip')).toBe(false);
  });

  it('tolerates surrounding whitespace and a trailing newline', async () => {
    mockGit.raw.mockResolvedValue('  2\n');
    expect(await hasCommitsAheadOfBase('/mock/repo', 'main', 'abc123')).toBe(true);
  });

  it('returns false when git throws (fails safe -> skip the anchor, never fails open)', async () => {
    mockGit.raw.mockRejectedValue(new Error('fatal: bad revision main..missing'));
    expect(await hasCommitsAheadOfBase('/mock/repo', 'main', 'missing')).toBe(false);
  });

  it('queries rev-list --count for <base>..<sha>', async () => {
    mockGit.raw.mockResolvedValue('1');
    await hasCommitsAheadOfBase('/mock/repo', 'develop', 'abc123');
    expect(mockGit.raw).toHaveBeenCalledWith(['rev-list', '--count', 'develop..abc123']);
  });
});

/**
 * isShaContainedInRef asks the inverse question about someone ELSE's branch: is
 * this commit already contained in that branch? The PR connector uses it to drop
 * a sibling PR that merely branched off the same base tip, whose head therefore
 * contains the commit as inherited base history rather than as its own work.
 *
 * Two contract points differ from hasCommitsAheadOfBase and are what these tests
 * pin: it is TRI-STATE (null = cannot tell, so the caller falls back instead of
 * reading a git failure as an answer), and it prefers `origin/<ref>` over the
 * bare local ref, because a local branch that is BEHIND origin reports commits
 * ahead that the remote base already contains.
 */
describe('isShaContainedInRef', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns true when the commit is already contained in the ref (count 0)', async () => {
    mockGit.raw.mockResolvedValue('0');
    expect(await isShaContainedInRef('/mock/repo', 'feature/estimation', 'base-tip')).toBe(true);
  });

  it('returns false when the commit is ahead of the ref (count > 0)', async () => {
    mockGit.raw.mockResolvedValue('1');
    expect(await isShaContainedInRef('/mock/repo', 'feature/estimation', 'own-work')).toBe(false);
  });

  it('tolerates surrounding whitespace and a trailing newline', async () => {
    mockGit.raw.mockResolvedValue('  0\n');
    expect(await isShaContainedInRef('/mock/repo', 'develop', 'abc123')).toBe(true);
  });

  it('queries origin/<ref> FIRST, before the bare local ref', async () => {
    // Load-bearing: the caller names a branch that lives on the remote, and a
    // stale local branch answers the wrong question in the fail-open direction.
    mockGit.raw.mockResolvedValue('0');

    await isShaContainedInRef('/mock/repo', 'feature/estimation', 'base-tip');

    expect(mockGit.raw).toHaveBeenCalledTimes(1);
    expect(mockGit.raw).toHaveBeenNthCalledWith(1, ['rev-list', '--count', 'origin/feature/estimation..base-tip']);
  });

  it('falls back to the bare local ref when origin/<ref> does not resolve', async () => {
    // No remote, or the base was never fetched: the local branch still answers.
    mockGit.raw
      .mockRejectedValueOnce(new Error('fatal: bad revision origin/develop..abc123'))
      .mockResolvedValueOnce('0');

    expect(await isShaContainedInRef('/mock/repo', 'develop', 'abc123')).toBe(true);
    expect(mockGit.raw).toHaveBeenNthCalledWith(2, ['rev-list', '--count', 'develop..abc123']);
  });

  it('returns null when neither ref form resolves (undetermined, not an answer)', async () => {
    mockGit.raw.mockRejectedValue(new Error('fatal: bad revision'));
    expect(await isShaContainedInRef('/mock/repo', 'never-fetched', 'abc123')).toBeNull();
  });

  it('tries BOTH ref forms before giving up when the sha itself is the bad object', async () => {
    // git errors on the whole range, so a missing sha (a stored head_sha whose
    // object was pruned, or a commit that only ever existed in a deleted
    // worktree) looks identical to a missing ref on the first attempt. The
    // fallback must still run. Red-green: fails if `continue` is ever swapped
    // for an early `return null` on the first throw.
    mockGit.raw.mockRejectedValue(new Error("fatal: bad object 'gone-sha'"));

    expect(await isShaContainedInRef('/mock/repo', 'develop', 'gone-sha')).toBeNull();
    expect(mockGit.raw).toHaveBeenCalledTimes(2);
    expect(mockGit.raw).toHaveBeenNthCalledWith(1, ['rev-list', '--count', 'origin/develop..gone-sha']);
    expect(mockGit.raw).toHaveBeenNthCalledWith(2, ['rev-list', '--count', 'develop..gone-sha']);
  });

  it('returns null when the count output is not a number', async () => {
    mockGit.raw.mockResolvedValue('not-a-count');
    expect(await isShaContainedInRef('/mock/repo', 'main', 'abc123')).toBeNull();
  });

  it('returns null without touching git when the ref is empty', async () => {
    // gh-client's normalizeCommitPull defaults a missing base.ref to '', which
    // would otherwise build a malformed `..<sha>` range.
    expect(await isShaContainedInRef('/mock/repo', '', 'abc123')).toBeNull();
    expect(mockGit.raw).not.toHaveBeenCalled();
  });

  it('returns null without touching git when the sha is empty', async () => {
    expect(await isShaContainedInRef('/mock/repo', 'main', '')).toBeNull();
    expect(mockGit.raw).not.toHaveBeenCalled();
  });

  it('refuses an option-shaped ref without touching git (git argument injection)', async () => {
    // `ref` is remote-controlled (`baseRefName` off the GitHub REST payload) and
    // git permits a leading dash in a ref name. Without the guard, the bare-ref
    // fallback hands `rev-list` a token starting with `-`, which it parses as an
    // OPTION: `--output=<file>..<sha>` creates and truncates that file as this
    // process's user. Verified against the real CLI, not assumed.
    //
    // Red-green: the `toBeNull()` half passes either way (a rejected probe also
    // yields null), so `not.toHaveBeenCalled()` is the assertion that fails if
    // the `ref.startsWith('-')` guard is dropped.
    expect(await isShaContainedInRef('/mock/repo', '--output=escaped-file', 'abc123')).toBeNull();
    expect(mockGit.raw).not.toHaveBeenCalled();
  });

  it('resolves null (never rejects) when the gitAt factory itself throws', async () => {
    // gitAt(baseDir) throws synchronously when baseDir
    // does not exist (a relocated project, a reclaimed worktree). Red-green:
    // fails if the outer try/catch wrapping `gitAt(repoCwd)` is ever
    // removed, since the rejection would then escape the queued job and reach
    // dropCandidatesSharingBaseHistory -> resolveByCommit -> viaGh untranslated,
    // landing in pr-linking.ts's generic catch-all, which clears the task's
    // existing PR link.
    const { gitAt } = await import('../../src/main/git/git-client');
    vi.mocked(gitAt).mockImplementationOnce(() => {
      throw new Error('fatal: cwd does not exist');
    });

    await expect(isShaContainedInRef('/mock/missing-repo', 'develop', 'abc123')).resolves.toBeNull();

    expect(gitAt).toHaveBeenCalledTimes(1);
    expect(mockGit.raw).not.toHaveBeenCalled();
  });
});

/**
 * All three helpers run through the global git read queue (viaGitRead), so a
 * burst of callers (batch Done-moves, PR-link fan-in) never spawns unbounded git
 * children. Red-green: these fail if a refactor silently unwraps the queue.
 */
describe('git read queue wiring', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('caps concurrent readWorktreeHead jobs at the queue concurrency (2)', async () => {
    const gates: Array<() => void> = [];
    // The FIRST revparse of each job blocks on a gate; a job's second revparse
    // resolves immediately. Jobs admitted = gates created.
    mockGit.revparse.mockImplementation((args: string[]) => {
      if (args[0] === '--abbrev-ref') {
        return new Promise<string>((resolve) => {
          gates.push(() => resolve('main\n'));
        });
      }
      return Promise.resolve('abc123\n');
    });

    const jobs = Array.from({ length: 4 }, () => readWorktreeHead('/mock/worktree'));

    await expect.poll(() => gates.length).toBe(2);
    // Let any stray microtasks run; still only 2 admitted.
    await new Promise((resolve) => setImmediate(resolve));
    expect(gates.length).toBe(2);

    // Draining the gates admits the remaining jobs.
    while (gates.length > 0) {
      gates.shift()!();
      await new Promise((resolve) => setImmediate(resolve));
    }
    const results = await Promise.all(jobs);
    expect(results).toHaveLength(4);
    for (const result of results) {
      expect(result).toEqual({ branch: 'main', sha: 'abc123' });
    }
  });

  it('caps concurrent hasCommitsAheadOfBase jobs at the queue concurrency (2)', async () => {
    // Every hasCommitsAheadOfBase call blocks on a gate; jobs admitted = gates
    // created. Red-green: fails (4 gates instead of 2) if viaGitRead is ever
    // unwrapped from hasCommitsAheadOfBase.
    const gates: Array<() => void> = [];
    mockGit.raw.mockImplementation(() => {
      return new Promise<string>((resolve) => {
        gates.push(() => resolve('3'));
      });
    });

    const jobs = Array.from({ length: 4 }, (_, index) =>
      hasCommitsAheadOfBase('/mock/repo', 'main', `sha-${index}`),
    );

    await expect.poll(() => gates.length).toBe(2);
    // Let any stray microtasks run; still only 2 admitted.
    await new Promise((resolve) => setImmediate(resolve));
    expect(gates.length).toBe(2);

    // Draining the gates admits the remaining jobs.
    while (gates.length > 0) {
      gates.shift()!();
      await new Promise((resolve) => setImmediate(resolve));
    }
    const results = await Promise.all(jobs);
    expect(results).toEqual([true, true, true, true]);
  });

  it('caps concurrent isShaContainedInRef jobs at the queue concurrency (2)', async () => {
    // The connector fires one of these per candidate PR from inside a gh-queue
    // slot. Red-green: fails (4 gates instead of 2) if viaGitRead is ever
    // unwrapped from isShaContainedInRef.
    const gates: Array<() => void> = [];
    mockGit.raw.mockImplementation(() => {
      return new Promise<string>((resolve) => {
        gates.push(() => resolve('0'));
      });
    });

    const jobs = Array.from({ length: 4 }, (_, index) =>
      isShaContainedInRef('/mock/repo', 'main', `sha-${index}`),
    );

    await expect.poll(() => gates.length).toBe(2);
    // Let any stray microtasks run; still only 2 admitted.
    await new Promise((resolve) => setImmediate(resolve));
    expect(gates.length).toBe(2);

    // Draining the gates admits the remaining jobs.
    while (gates.length > 0) {
      gates.shift()!();
      await new Promise((resolve) => setImmediate(resolve));
    }
    const results = await Promise.all(jobs);
    expect(results).toEqual([true, true, true, true]);
  });

  it('readWorktreeHeadUnqueued bypasses the global read queue entirely', async () => {
    // Interactive single-flight panel paths (branch-summary.ts,
    // commit-graph.ts) must not wait behind a BACKGROUND churn capture
    // holding both queue slots. Saturate both slots with jobs that never
    // resolve on their own, then confirm readWorktreeHeadUnqueued still
    // resolves. Red-green: fails (times out) if the unqueued variant is
    // ever re-wrapped in viaGitRead.
    const blockerGates: Array<() => void> = [];
    const blockerJobs = Array.from({ length: 2 }, () =>
      viaGitRead(() => new Promise<void>((resolve) => { blockerGates.push(resolve); })),
    );
    await expect.poll(() => blockerGates.length).toBe(2);

    mockGit.revparse
      .mockResolvedValueOnce('feat/unqueued\n')
      .mockResolvedValueOnce('deadbeef00000000000000000000000000000000\n');

    const result = await readWorktreeHeadUnqueued('/mock/worktree-unqueued');

    expect(result).toEqual({
      branch: 'feat/unqueued',
      sha: 'deadbeef00000000000000000000000000000000',
    });

    // Clean up so the shared queue starts the next test empty.
    for (const release of blockerGates) release();
    await Promise.all(blockerJobs);
  });
});

/**
 * readRefsPointingAtSha answers "which REMOTE branches have this exact commit as
 * their tip, and is that commit also a base tip?" from a listing of every branch
 * ref with its tip, plus a read of the base's own tag. It is the last tier of
 * the PR ladder, which rescues a task whose pushed PR branch differs from its
 * local worktree slug - the shape every other tier misses.
 *
 * Contract points these tests pin: local refs are a BAIL SIGNAL ONLY and never
 * candidates; `refs/remotes/<remote>/HEAD` is dropped as a candidate AND
 * promoted to a bail signal; the strict line shape, which is what stops an
 * unparseable line becoming a branch name; and the empty pair from any read
 * that fails. Which reads survive a broken ref is real git's to prove
 * (`worktree-head-real-git.test.ts`).
 */
describe('readRefsPointingAtSha', () => {
  const SHA = 'abc1234def5678abc1234def5678abc1234def56';
  const OTHER_SHA = '0123456789abcdef0123456789abcdef01234567';
  /** The branch read's output: every ref listed is at SHA. */
  const output = (...refs: string[]) => refs.map((ref) => `${SHA} ${ref}\n`).join('');
  /** The base tag read's output: refname, object name, peeled object name. */
  const tagOutput = (refname: string, objectName: string, peeledObjectName = '') => `${refname}\t${objectName}\t${peeledObjectName}\n`;
  /** Answer the branch read with `branchOutput` and the tag read with `tagReadOutput`. */
  const answerReads = (branchOutput: string, tagReadOutput = '') => {
    mockGit.raw.mockImplementation(async (args: string[]) => (
      args.some((arg) => arg.startsWith('refs/tags/')) ? tagReadOutput : branchOutput
    ));
  };

  beforeEach(() => {
    vi.clearAllMocks();
    // `clearAllMocks` resets call history but KEEPS a set implementation, and
    // the concurrency test below installs one that never resolves on its own.
    // Every test here supplies its own `raw` behaviour, so resetting it costs
    // nothing and stops that gate-holding implementation leaking into whatever
    // test is appended after it.
    mockGit.raw.mockReset();
  });

  it('returns remote branch names with the remote prefix stripped', async () => {
    mockGit.raw.mockResolvedValue(output(
      'refs/remotes/origin/maint/adopt-central-package-management',
      'refs/remotes/origin/feature/x',
    ));

    const result = await readRefsPointingAtSha('/mock/repo', SHA, 'develop');

    expect(result.remoteBranches).toEqual(['maint/adopt-central-package-management', 'feature/x']);
    expect(result.pointsAtBaseTip).toBe(false);
  });

  it('lists branch tips without --points-at, then reads only the base\'s own tag', async () => {
    // `--points-at` parses every listed ref's object, so one broken ref failed
    // the whole read (Sentry DESKTOP-6B). No call may list every tag either.
    answerReads(output('refs/remotes/origin/feature/x'));

    await readRefsPointingAtSha('/mock/repo', SHA, 'develop');

    expect(mockGit.raw.mock.calls).toEqual([
      [['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads/', 'refs/remotes/']],
      [['for-each-ref', '--format=%(refname)%09%(objectname)%09%(*objectname)', 'refs/tags/develop']],
    ]);
  });

  it('reads no tag when no remote branch is at the sha, since the signal could empty nothing', async () => {
    answerReads(`${OTHER_SHA} refs/remotes/origin/elsewhere\n`);

    const result = await readRefsPointingAtSha('/mock/repo', SHA, 'develop');

    expect(result).toEqual({ remoteBranches: [], pointsAtBaseTip: false });
    expect(mockGit.raw).toHaveBeenCalledTimes(1);
  });

  it('never returns a branch whose tip is another commit', async () => {
    answerReads(`${OTHER_SHA} refs/remotes/origin/elsewhere\n${SHA} refs/remotes/origin/here\n${OTHER_SHA} refs/heads/develop\n`);

    const result = await readRefsPointingAtSha('/mock/repo', SHA, 'develop');

    expect(result).toEqual({ remoteBranches: ['here'], pointsAtBaseTip: false });
  });

  it('matches the sha whatever its case', async () => {
    answerReads(output('refs/remotes/origin/feature/x'));

    const result = await readRefsPointingAtSha('/mock/repo', SHA.toUpperCase(), 'develop');

    expect(result.remoteBranches).toEqual(['feature/x']);
  });

  it('signals a base tip when the base is a tag that points at the sha, and never offers the tag as a candidate', async () => {
    // A worktree cut from tag v2.4.0 sits on its commit, which release/2.4 may
    // also have as its tip. Without the tag read, release/2.4's PR is linked.
    answerReads(output('refs/remotes/origin/release/2.4'), tagOutput('refs/tags/v2.4.0', SHA));

    const result = await readRefsPointingAtSha('/mock/repo', SHA, 'v2.4.0');

    expect(result.pointsAtBaseTip).toBe(true);
    expect(result.remoteBranches).toEqual(['release/2.4']);
  });

  it('signals a base tip when the base is an annotated tag whose commit is the sha', async () => {
    // An annotated tag's own object is the tag, so only its peeled field names the commit.
    answerReads(output('refs/remotes/origin/release/2.4'), tagOutput('refs/tags/v2.4.0', OTHER_SHA, SHA));

    const result = await readRefsPointingAtSha('/mock/repo', SHA, 'v2.4.0');

    expect(result).toEqual({ remoteBranches: ['release/2.4'], pointsAtBaseTip: true });
  });

  it('reads no signal from a tag below the base\'s name or at another commit', async () => {
    // for-each-ref matches a pattern up to a slash, so `refs/tags/v2` also lists `refs/tags/v2/rc`.
    answerReads(output('refs/remotes/origin/feature/x'), `${tagOutput('refs/tags/v2/rc', SHA)}${tagOutput('refs/tags/v2', OTHER_SHA, OTHER_SHA)}`);

    const result = await readRefsPointingAtSha('/mock/repo', SHA, 'v2');

    expect(result).toEqual({ remoteBranches: ['feature/x'], pointsAtBaseTip: false });
  });

  it('skips the tag read once a branch already signalled the base', async () => {
    answerReads(output('refs/remotes/origin/develop', 'refs/remotes/origin/sibling'));

    const result = await readRefsPointingAtSha('/mock/repo', SHA, 'develop');

    expect(result.pointsAtBaseTip).toBe(true);
    expect(mockGit.raw).toHaveBeenCalledTimes(1);
  });

  it('returns the empty result when the tag read fails after the branch read worked', async () => {
    // The branches alone beside a `false` the tag read could not check would turn
    // the base-tip bail into a fail-open, so the whole pair must come back empty.
    mockGit.raw
      .mockResolvedValueOnce(output('refs/remotes/origin/release/2.4'))
      .mockRejectedValueOnce(new Error('fatal: missing object for refs/tags/v2.4.0'));

    const result = await readRefsPointingAtSha('/mock/repo', SHA, 'v2.4.0');

    expect(result).toEqual({ remoteBranches: [], pointsAtBaseTip: false });
  });

  it('resolves an abbreviated sha to the full one before comparing', async () => {
    mockGit.raw.mockImplementation(async (args: string[]) => {
      if (args[0] === 'rev-parse') return `${SHA}\n`;
      return args.some((arg) => arg.startsWith('refs/tags/')) ? '' : output('refs/remotes/origin/feature/x');
    });

    const result = await readRefsPointingAtSha('/mock/repo', SHA.slice(0, 7), 'develop');

    expect(result.remoteBranches).toEqual(['feature/x']);
    expect(mockGit.raw.mock.calls[0]).toEqual([['rev-parse', '--verify', '--quiet', `${SHA.slice(0, 7)}^{commit}`]]);
  });

  it('signals a base tip when an abbreviated sha resolves to the commit the base names in full', async () => {
    // The base is compared with the resolved sha: the 7 characters passed in
    // cannot start with a 40-character base, and a miss here links a neighbour's PR.
    mockGit.raw.mockImplementation(async (args: string[]) => (
      args[0] === 'rev-parse' ? `${SHA}\n` : output('refs/remotes/origin/release/2.4')
    ));

    const result = await readRefsPointingAtSha('/mock/repo', SHA.slice(0, 7), SHA);

    expect(result).toEqual({ remoteBranches: ['release/2.4'], pointsAtBaseTip: true });
  });

  it('matches a full 64-hex SHA-256 object name without resolving it', async () => {
    const sha256 = `${SHA}${SHA.slice(0, 24)}`;
    mockGit.raw.mockImplementation(async (args: string[]) => (
      args.some((arg) => arg.startsWith('refs/tags/')) ? '' : `${sha256} refs/remotes/origin/feature/x\n`
    ));

    const result = await readRefsPointingAtSha('/mock/repo', sha256, 'develop');

    expect(result.remoteBranches).toEqual(['feature/x']);
    expect(mockGit.raw.mock.calls.some(([args]) => args[0] === 'rev-parse')).toBe(false);
  });

  it('reads no tag, and never a bare refs/tags/ pattern, when the base is empty', async () => {
    answerReads(output('refs/remotes/origin/feature/x'));

    const result = await readRefsPointingAtSha('/mock/repo', SHA, '');

    expect(result).toEqual({ remoteBranches: ['feature/x'], pointsAtBaseTip: false });
    const everyArgument = mockGit.raw.mock.calls.flatMap(([args]) => args as string[]);
    expect(everyArgument.some((arg) => arg.startsWith('refs/tags/'))).toBe(false);
  });

  it('returns the empty result for an abbreviated sha that names no commit, without listing refs', async () => {
    // A prefix compare would match refs on any commit that shares the prefix,
    // and a link made from this tier is permanent.
    mockGit.raw.mockResolvedValue('');

    const result = await readRefsPointingAtSha('/mock/repo', SHA.slice(0, 7), 'develop');

    expect(result).toEqual({ remoteBranches: [], pointsAtBaseTip: false });
    expect(mockGit.raw).toHaveBeenCalledTimes(1);
  });

  it('signals a base tip when the base is the sha itself, full or abbreviated', async () => {
    mockGit.raw.mockResolvedValue(output('refs/remotes/origin/release/2.4'));

    expect((await readRefsPointingAtSha('/mock/repo', SHA, SHA)).pointsAtBaseTip).toBe(true);
    expect((await readRefsPointingAtSha('/mock/repo', SHA, SHA.slice(0, 7).toUpperCase())).pointsAtBaseTip).toBe(true);
    expect((await readRefsPointingAtSha('/mock/repo', SHA, 'abc9999')).pointsAtBaseTip).toBe(false);
  });

  it('never reads a tag other than the base\'s own', async () => {
    // Over every tag, one broken tag failed the read. The base here is a branch,
    // so the only tag pattern is the one its name would have.
    answerReads(output('refs/remotes/origin/feature/x'));

    const result = await readRefsPointingAtSha('/mock/repo', SHA, 'develop');

    expect(result).toEqual({ remoteBranches: ['feature/x'], pointsAtBaseTip: false });
    const tagArguments = mockGit.raw.mock.calls.flatMap(([args]) => args.filter((arg) => arg.startsWith('refs/tags/')));
    expect(tagArguments).toEqual(['refs/tags/develop']);
  });

  it('never promotes a LOCAL branch to a candidate (a sibling worktree slug is not a PR source)', async () => {
    // Linked worktrees share the ref store, so several other tasks' slug
    // branches routinely sit on the same tip.
    mockGit.raw.mockResolvedValue(output(
      'refs/heads/some-other-task-1234abcd',
      'refs/heads/and-another-5678efgh',
      'refs/remotes/origin/real-branch',
    ));

    const result = await readRefsPointingAtSha('/mock/repo', SHA, 'develop');

    expect(result.remoteBranches).toEqual(['real-branch']);
  });

  it('signals a base tip when the LOCAL base points at the sha (worktree cut from a stale local base)', async () => {
    // Offline, origin/<base> has moved on and does not point at the sha.
    // Red-green: fails if refs/heads/ is dropped from the query.
    mockGit.raw.mockResolvedValue(output('refs/heads/develop', 'refs/remotes/origin/sibling'));

    const result = await readRefsPointingAtSha('/mock/repo', SHA, 'develop');

    expect(result.pointsAtBaseTip).toBe(true);
  });

  it('signals a base tip when a REMOTE base points at the sha', async () => {
    mockGit.raw.mockResolvedValue(output('refs/remotes/origin/develop'));

    const result = await readRefsPointingAtSha('/mock/repo', SHA, 'develop');

    expect(result.pointsAtBaseTip).toBe(true);
    expect(result.remoteBranches).toEqual([]);
  });

  it('accepts a base stored remote-qualified (origin/develop)', async () => {
    mockGit.raw.mockResolvedValue(output('refs/remotes/origin/develop'));

    const result = await readRefsPointingAtSha('/mock/repo', SHA, 'origin/develop');

    expect(result.pointsAtBaseTip).toBe(true);
  });

  it('drops a remote HEAD symref as a candidate AND treats it as a base tip', async () => {
    // `%(refname:short)` of refs/remotes/origin/HEAD is the literal string
    // "origin", which is not a branch. It also means the sha is the default
    // branch's tip, whatever the caller's base claims.
    mockGit.raw.mockResolvedValue(output('refs/remotes/origin/HEAD', 'refs/remotes/origin/sibling'));

    const result = await readRefsPointingAtSha('/mock/repo', SHA, 'develop');

    expect(result.remoteBranches).toEqual(['sibling']);
    expect(result.pointsAtBaseTip).toBe(true);
  });

  it('dedupes a branch that exists on two remotes', async () => {
    mockGit.raw.mockResolvedValue(output('refs/remotes/origin/x', 'refs/remotes/upstream/x'));

    const result = await readRefsPointingAtSha('/mock/repo', SHA, 'develop');

    expect(result.remoteBranches).toEqual(['x']);
  });

  it('drops an option-shaped branch name', async () => {
    // git permits a leading dash in a ref name, and a resolver CLI would parse
    // it as an option rather than a branch.
    mockGit.raw.mockResolvedValue(output('refs/remotes/origin/--output=pwned', 'refs/remotes/origin/ok'));

    const result = await readRefsPointingAtSha('/mock/repo', SHA, 'develop');

    expect(result.remoteBranches).toEqual(['ok']);
  });

  it('ignores a line that is not a refs/ path, and a bare remote with no branch', async () => {
    // Load-bearing, not defensive: several unit suites mock the git client's `raw`
    // with a single catch-all string, so a lenient parser would read "0" as a
    // branch name and spend a provider round trip on it.
    mockGit.raw.mockResolvedValue(`0\nnot-a-ref\nrefs/remotes/origin/bare-refname\n${SHA}\n${output('refs/tags/v1', 'refs/remotes/origin')}`);

    const result = await readRefsPointingAtSha('/mock/repo', SHA, 'develop');

    expect(result).toEqual({ remoteBranches: [], pointsAtBaseTip: false });
  });

  it('returns the empty result when git throws (fails safe, so the caller skips the tier)', async () => {
    mockGit.raw.mockRejectedValue(new Error('fatal: not a git repository'));

    const result = await readRefsPointingAtSha('/mock/repo', SHA, 'develop');

    expect(result).toEqual({ remoteBranches: [], pointsAtBaseTip: false });
  });

  it('resolves rather than rejects when the gitAt factory itself throws', async () => {
    // gitAt(baseDir) throws synchronously when baseDir does not exist (a
    // relocated project, a reclaimed worktree). Red-green: a rejection escaping
    // here reaches pr-linking.ts as a non-PRResolver error, which suppresses its
    // confident-not-found clear. Same contract as isShaContainedInRef.
    vi.mocked(gitAt).mockImplementationOnce(() => { throw new Error('fatal: cwd does not exist'); });

    await expect(readRefsPointingAtSha('/mock/missing', SHA, 'develop'))
      .resolves.toEqual({ remoteBranches: [], pointsAtBaseTip: false });
    expect(mockGit.raw).not.toHaveBeenCalled();
  });

  it('refuses a non-hex sha without touching git', async () => {
    const result = await readRefsPointingAtSha('/mock/repo', '--output=pwned', 'develop');

    expect(result).toEqual({ remoteBranches: [], pointsAtBaseTip: false });
    expect(mockGit.raw).not.toHaveBeenCalled();
  });

  it('refuses an empty sha without touching git', async () => {
    const result = await readRefsPointingAtSha('/mock/repo', '', 'develop');

    expect(result).toEqual({ remoteBranches: [], pointsAtBaseTip: false });
    expect(mockGit.raw).not.toHaveBeenCalled();
  });

  it('caps concurrent jobs at the queue concurrency (2)', async () => {
    // Red-green: fails (4 gates instead of 2) if viaGitRead is ever unwrapped.
    const gates: Array<() => void> = [];
    mockGit.raw.mockImplementation(() => new Promise<string>((resolve) => {
      gates.push(() => resolve(''));
    }));

    const jobs = Array.from({ length: 4 }, () => readRefsPointingAtSha('/mock/repo', SHA, 'develop'));

    await expect.poll(() => gates.length).toBe(2);
    await new Promise((resolve) => setImmediate(resolve));
    expect(gates.length).toBe(2);

    while (gates.length > 0) {
      gates.shift()!();
      await new Promise((resolve) => setImmediate(resolve));
    }
    const results = await Promise.all(jobs);
    expect(results).toHaveLength(4);
  });
});

/**
 * What an agent's project delete asks of each worktree before it goes. The real
 * answers run on real git in mcp-delete-project.test.ts, which cannot make git
 * answer nothing.
 */
describe('readCheckoutLoss', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // A killed git reads as an empty answer. Taken for a clean checkout, the
  // delete would remove a worktree with uncommitted files.
  it.each([
    ['its branch line and no change', 'none', '## task-1\0'],
    ['nothing at all', 'unreadable', ''],
  ])('reads a status that printed %s as %s', async (_answer, expected, statusOutput) => {
    mockGit.revparse.mockResolvedValue('');
    mockGit.raw.mockImplementation(async (args: string[]) => {
      if (args[0] === 'status') return statusOutput;
      if (args[0] === 'rev-list') return '0\n';
      return '/mock/repo/.git/worktrees/1\n/mock/repo/.git\n';
    });

    expect(await readCheckoutLoss('/mock/worktree')).toBe(expected);
  });
});

/**
 * readLocalBranchSha is the tip commit of a LOCAL branch by name, read from
 * the MAIN repo rather than a worktree - the anchor a caller reaches for once
 * a checkout's directory (and therefore its live HEAD) is already gone but
 * the branch ref itself survives in the shared ref store (the startup
 * worktree-missing fallbacks, the Backlog resource sweep).
 *
 * Every consumer test (auto-spawn-first-spawn-lock-wiring, resource-cleanup,
 * resume-suspended-profile-scoped) mocks this whole module, so the real body
 * - the `isSafeBranchName` pre-check, the `refs/heads/<branch>` prefix
 * construction, the `revparse --verify --quiet` call, the hex-sha
 * validation, and the try/catch returning null - never runs anywhere else.
 * This is that dedicated test.
 */
describe('readLocalBranchSha', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the tip sha of a resolvable local branch', async () => {
    mockGit.revparse.mockResolvedValueOnce('a1b2c3d4e5f67890a1b2c3d4e5f67890a1b2c3d4\n');

    const result = await readLocalBranchSha('/mock/repo', 'feature/my-branch');

    expect(result).toBe('a1b2c3d4e5f67890a1b2c3d4e5f67890a1b2c3d4');
  });

  it('queries refs/heads/<branch> with --verify --quiet, so a leading dash on the branch cannot be read as an option', async () => {
    mockGit.revparse.mockResolvedValueOnce('cafebabe00000000000000000000000000000000\n');

    await readLocalBranchSha('/mock/repo', 'feature/my-branch');

    expect(mockGit.revparse).toHaveBeenCalledWith(['--verify', '--quiet', 'refs/heads/feature/my-branch']);
  });

  it('invokes gitAt with the caller-supplied repo path (the main repo, not a worktree)', async () => {
    mockGit.revparse.mockResolvedValueOnce('cafebabe00000000000000000000000000000000\n');

    await readLocalBranchSha('/mock/main-repo', 'main');

    expect(gitAt).toHaveBeenCalledWith('/mock/main-repo');
  });

  it('returns null when the branch does not exist (git exits non-zero; --quiet only suppresses the message)', async () => {
    mockGit.revparse.mockRejectedValueOnce(new Error('fatal: Needed a single revision'));

    const result = await readLocalBranchSha('/mock/repo', 'feature/never-existed');

    expect(result).toBeNull();
  });

  it('returns null WITHOUT reaching git for an unsafe branch name (leading dash)', async () => {
    // isSafeBranchName refuses this before viaGitRead/gitAt is ever
    // touched - a leading dash would otherwise let `--verify` parse the
    // "branch name" as a further option.
    const result = await readLocalBranchSha('/mock/repo', '--output=pwned');

    expect(result).toBeNull();
    expect(gitAt).not.toHaveBeenCalled();
    expect(mockGit.revparse).not.toHaveBeenCalled();
  });

  it('returns null WITHOUT reaching git for an unsafe branch name (path traversal ..)', async () => {
    const result = await readLocalBranchSha('/mock/repo', 'feature/../etc');

    expect(result).toBeNull();
    expect(gitAt).not.toHaveBeenCalled();
    expect(mockGit.revparse).not.toHaveBeenCalled();
  });

  it('returns null WITHOUT reaching git for an unsafe branch name (embedded whitespace, a shell/ref-format hostile character)', async () => {
    // A space is both an invalid git ref-name character and the word
    // separator a shell splits a command injection on, so isSafeBranchName's
    // `\s` refusal covers this class of unsafe name too.
    const result = await readLocalBranchSha('/mock/repo', 'feature; rm -rf');

    expect(result).toBeNull();
    expect(gitAt).not.toHaveBeenCalled();
    expect(mockGit.revparse).not.toHaveBeenCalled();
  });

  it('returns null when git resolves a non-hex value (never trusts unverified output as a sha)', async () => {
    mockGit.revparse.mockResolvedValueOnce('not-a-sha\n');

    const result = await readLocalBranchSha('/mock/repo', 'feature/weird-output');

    expect(result).toBeNull();
  });

  it('returns null (never rejects) when the gitAt factory itself throws (missing directory)', async () => {
    vi.mocked(gitAt).mockImplementationOnce(() => {
      throw new Error('fatal: cwd does not exist');
    });

    await expect(readLocalBranchSha('/mock/missing-repo', 'main')).resolves.toBeNull();
  });

  it('trims surrounding whitespace from the resolved sha', async () => {
    mockGit.revparse.mockResolvedValueOnce('  beef1234beef1234beef1234beef1234beef1234  \n');

    const result = await readLocalBranchSha('/mock/repo', 'main');

    expect(result).toBe('beef1234beef1234beef1234beef1234beef1234');
  });

  it('caps concurrent jobs at the queue concurrency (2), like its siblings', async () => {
    const gates: Array<() => void> = [];
    mockGit.revparse.mockImplementation(() => new Promise<string>((resolve) => {
      gates.push(() => resolve('abc1234abc1234abc1234abc1234abc1234abc1\n'));
    }));

    const jobs = Array.from({ length: 4 }, (_, index) => readLocalBranchSha('/mock/repo', `branch-${index}`));

    await expect.poll(() => gates.length).toBe(2);
    await new Promise((resolve) => setImmediate(resolve));
    expect(gates.length).toBe(2);

    while (gates.length > 0) {
      gates.shift()!();
      await new Promise((resolve) => setImmediate(resolve));
    }
    const results = await Promise.all(jobs);
    expect(results).toHaveLength(4);
    for (const result of results) {
      expect(result).toBe('abc1234abc1234abc1234abc1234abc1234abc1');
    }
  });
});
