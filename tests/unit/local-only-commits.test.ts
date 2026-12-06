/**
 * Unit tests for countLocalOnlyCommits -- the merge/remote-aware count behind
 * the Done-move probe. It reports only commits the move would actually destroy:
 * commits that exist solely on this local branch and nowhere recoverable (not
 * pushed, not merged into the base by content, not in a merged PR).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';

// The helper builds a gitAt client and drives everything through raw().
const mockGit = {
  raw: vi.fn<(args: string[]) => Promise<string>>(),
};

vi.mock('../../src/main/git/git-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/git-client')>()),
  gitAt: vi.fn(() => mockGit),
}));

// The squash signal calls the PR connector registry; mock it so no `gh` spawns.
const mockResolvePRByNumber = vi.fn<(repoCwd: string, prNumber: number) => Promise<{ state: string } | null>>();
const mockPullRequestIsForeignTo = vi.fn<(url: string, repoCwd: string) => Promise<boolean>>();
vi.mock('../../src/main/pr/pr-registry', () => ({
  resolvePRByNumber: (repoCwd: string, prNumber: number) => mockResolvePRByNumber(repoCwd, prNumber),
  pullRequestIsForeignTo: (url: string, repoCwd: string) => mockPullRequestIsForeignTo(url, repoCwd),
}));

import { countLocalOnlyCommits } from '../../src/main/git/local-only-commits';
import { RemoteGitUnavailableError } from '../../src/main/git/remote-git';

/** The git subcommands the content check and the on-base-branch probe issue. */
const CONTENT_CHECK_SUBCOMMANDS = ['rev-parse', 'merge-base', 'merge-tree', 'symbolic-ref'];

function callsTo(subcommand: string): string[][] {
  return mockGit.raw.mock.calls.map((call) => call[0]).filter((args) => args[0] === subcommand);
}

/**
 * Wire git.raw responses by subcommand. `cherry` may be a string (returned for
 * any upstream) or a map keyed by the upstream ref (for the ladder test); an
 * Error value (or a missing key) makes that `git cherry` invocation throw.
 */
function setGit(options: {
  revList: string;
  base?: string | Error;
  cherry?: string | Error | Record<string, string | Error>;
  /**
   * Answers for branchAddsNothing's content check. Without it those commands
   * throw, which reads as "adds something". The memo is module-level, so each
   * test gives its own sha pair.
   */
  contentCheck?: { baseSha: string; headSha: string; trees: string; mergeTree: string | Error };
  /** What `git symbolic-ref --short -q HEAD` answers: a branch name, or an Error for a detached HEAD. Unset throws. */
  head?: string | Error;
}): void {
  mockGit.raw.mockImplementation(async (args: string[]) => {
    const subcommand = args[0];
    if (subcommand === 'rev-list') return options.revList;
    if (subcommand === 'symbolic-ref') {
      if (options.head === undefined || options.head instanceof Error) throw new Error('fatal: ref HEAD is not a symbolic ref');
      return `${options.head}\n`;
    }
    const contentCheck = options.contentCheck;
    if (contentCheck && subcommand === 'rev-parse') {
      return args[1] === 'HEAD^{tree}' ? contentCheck.trees : `${contentCheck.baseSha}\n${contentCheck.headSha}\n`;
    }
    if (contentCheck && subcommand === 'merge-base') return 'fork-sha\n';
    if (contentCheck && subcommand === 'merge-tree') {
      if (contentCheck.mergeTree instanceof Error) throw contentCheck.mergeTree;
      return contentCheck.mergeTree;
    }
    if (subcommand === 'config') {
      if (options.base instanceof Error || options.base === undefined) throw new Error('key not set');
      return options.base;
    }
    if (subcommand === 'cherry') {
      const upstream = args[2];
      let value: string | Error | undefined = options.cherry as string | Error | undefined;
      if (options.cherry && typeof options.cherry === 'object' && !(options.cherry instanceof Error)) {
        value = options.cherry[upstream];
      }
      if (value === undefined || value instanceof Error) throw new Error(`no upstream ${upstream}`);
      return value;
    }
    throw new Error(`unexpected git args: ${args.join(' ')}`);
  });
}

/** Build `git cherry -v` output lines: '-' = present upstream by patch-id, '+' = absent. */
function cherryLines(entries: Array<{ sign: '+' | '-'; sha: string }>): string {
  return entries.map((entry) => `${entry.sign} ${entry.sha} some subject`).join('\n');
}

describe('countLocalOnlyCommits', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolvePRByNumber.mockResolvedValue(null);
    mockPullRequestIsForeignTo.mockResolvedValue(false);
  });

  // The task's own PR is in another repository (#1369): this repository's #42
  // is some other PR, and its merged state says nothing about these commits.
  it('keeps the count for a PR in another repository and never looks up this repository PR of that number', async () => {
    setGit({
      revList: 'sha1\nsha2',
      base: 'main',
      cherry: cherryLines([
        { sign: '+', sha: 'sha1' },
        { sign: '+', sha: 'sha2' },
      ]),
    });
    mockPullRequestIsForeignTo.mockResolvedValue(true);
    mockResolvePRByNumber.mockResolvedValue({ state: 'merged' });
    const prUrl = 'https://github.com/microsoft/winget-pkgs/pull/42';

    expect(await countLocalOnlyCommits('/mock/worktree', { prNumber: 42, prState: 'open', prUrl })).toBe(2);
    expect(mockPullRequestIsForeignTo).toHaveBeenCalledWith(prUrl, '/mock/worktree');
    expect(mockResolvePRByNumber).not.toHaveBeenCalled();
  });

  it('still looks up a PR in this repository by its number when it carries a URL', async () => {
    setGit({
      revList: 'sha1',
      base: 'main',
      cherry: cherryLines([{ sign: '+', sha: 'sha1' }]),
    });
    mockResolvePRByNumber.mockResolvedValue({ state: 'merged' });

    const prUrl = 'https://github.com/acme/web/pull/42';
    expect(await countLocalOnlyCommits('/mock/worktree', { prNumber: 42, prState: 'open', prUrl })).toBe(0);
    expect(mockResolvePRByNumber).toHaveBeenCalledWith('/mock/worktree', 42);
  });

  it('returns 0 for a rebase-merged branch (commits present upstream by patch-id)', async () => {
    // The repro: the pre-rebase commits are unreachable from the remote by SHA,
    // but their rebased copies live on origin/main, so `git cherry` marks them -.
    setGit({
      revList: 'sha1\nsha2\nsha3',
      base: 'main',
      cherry: cherryLines([
        { sign: '-', sha: 'sha1' },
        { sign: '-', sha: 'sha2' },
        { sign: '-', sha: 'sha3' },
      ]),
    });

    const count = await countLocalOnlyCommits('/mock/worktree');

    expect(count).toBe(0);
    expect(mockResolvePRByNumber).not.toHaveBeenCalled();
  });

  it('counts genuinely unmerged local commits (all absent upstream)', async () => {
    setGit({
      revList: 'sha1\nsha2',
      base: 'main',
      cherry: cherryLines([
        { sign: '+', sha: 'sha1' },
        { sign: '+', sha: 'sha2' },
      ]),
    });

    expect(await countLocalOnlyCommits('/mock/worktree')).toBe(2);
  });

  it('counts only the commits absent upstream in a mixed branch', async () => {
    setGit({
      revList: 'sha1\nsha2\nsha3',
      base: 'main',
      cherry: cherryLines([
        { sign: '-', sha: 'sha1' },
        { sign: '+', sha: 'sha2' },
        { sign: '+', sha: 'sha3' },
      ]),
    });

    expect(await countLocalOnlyCommits('/mock/worktree')).toBe(2);
  });

  it('returns 0 and never runs git cherry when nothing is local-only', async () => {
    setGit({ revList: '', base: 'main' });

    expect(await countLocalOnlyCommits('/mock/worktree')).toBe(0);
    const cherryCalls = mockGit.raw.mock.calls.filter((call) => call[0][0] === 'cherry');
    expect(cherryCalls).toHaveLength(0);
  });

  it('falls back to the base ladder when origin/<base> is missing', async () => {
    setGit({
      revList: 'sha1',
      base: 'main',
      cherry: {
        'origin/main': new Error('no such ref'),
        main: cherryLines([{ sign: '-', sha: 'sha1' }]),
      },
    });

    expect(await countLocalOnlyCommits('/mock/worktree')).toBe(0);
  });

  it('defaults the base to main when kangentic.baseBranch is unset', async () => {
    setGit({
      revList: 'sha1',
      base: new Error('unset'),
      cherry: {
        'origin/main': cherryLines([{ sign: '-', sha: 'sha1' }]),
      },
    });

    expect(await countLocalOnlyCommits('/mock/worktree')).toBe(0);
  });

  it('treats a squash-merge as clean when the stored PR state is merged (no gh call)', async () => {
    // Squash collapses the commits into one whose patch-id matches none of them,
    // so cherry still marks them +; the linked PR's merged state is the signal.
    setGit({
      revList: 'sha1\nsha2',
      base: 'main',
      cherry: cherryLines([
        { sign: '+', sha: 'sha1' },
        { sign: '+', sha: 'sha2' },
      ]),
    });

    const count = await countLocalOnlyCommits('/mock/worktree', { prNumber: 42, prState: 'merged' });

    expect(count).toBe(0);
    expect(mockResolvePRByNumber).not.toHaveBeenCalled();
  });

  it('resolves a fresh PR state when the stored state is stale (merged just now)', async () => {
    setGit({
      revList: 'sha1\nsha2',
      base: 'main',
      cherry: cherryLines([
        { sign: '+', sha: 'sha1' },
        { sign: '+', sha: 'sha2' },
      ]),
    });
    mockResolvePRByNumber.mockResolvedValue({ state: 'merged' });

    const count = await countLocalOnlyCommits('/mock/worktree', { prNumber: 42, prState: 'open' });

    expect(count).toBe(0);
    expect(mockResolvePRByNumber).toHaveBeenCalledWith('/mock/worktree', 42);
  });

  it('keeps the count when the linked PR is open / not merged', async () => {
    setGit({
      revList: 'sha1\nsha2',
      base: 'main',
      cherry: cherryLines([
        { sign: '+', sha: 'sha1' },
        { sign: '+', sha: 'sha2' },
      ]),
    });
    mockResolvePRByNumber.mockResolvedValue({ state: 'open' });

    expect(await countLocalOnlyCommits('/mock/worktree', { prNumber: 42, prState: 'open' })).toBe(2);
  });

  it('treats a squash-merge as clean when merging the branch changes nothing, with no gh call', async () => {
    setGit({
      revList: 'sha1\nsha2',
      base: 'main',
      cherry: cherryLines([
        { sign: '+', sha: 'sha1' },
        { sign: '+', sha: 'sha2' },
      ]),
      contentCheck: { baseSha: 'a'.repeat(40), headSha: 'b'.repeat(40), trees: 'head-tree\nbase-tree\nfork-tree\n', mergeTree: 'base-tree\n' },
    });

    expect(await countLocalOnlyCommits('/mock/worktree', { prNumber: 42, prState: 'open' })).toBe(0);
    expect(mockResolvePRByNumber).not.toHaveBeenCalled();
  });

  it('keeps the count when merge-tree fails (a git older than 2.38)', async () => {
    setGit({
      revList: 'sha1\nsha2',
      base: 'main',
      cherry: cherryLines([
        { sign: '+', sha: 'sha1' },
        { sign: '+', sha: 'sha2' },
      ]),
      contentCheck: {
        baseSha: 'c'.repeat(40),
        headSha: 'd'.repeat(40),
        trees: 'head-tree\nbase-tree\nfork-tree\n',
        mergeTree: new Error("error: unknown option `write-tree'"),
      },
    });

    expect(await countLocalOnlyCommits('/mock/worktree')).toBe(2);
    const mergeTreeCalls = mockGit.raw.mock.calls.filter((call) => call[0][0] === 'merge-tree');
    expect(mergeTreeCalls).toHaveLength(1);
  });

  it('hands the configured base to the content check (origin/develop, not origin/main)', async () => {
    setGit({
      revList: 'sha1\nsha2',
      base: 'develop',
      cherry: cherryLines([
        { sign: '+', sha: 'sha1' },
        { sign: '+', sha: 'sha2' },
      ]),
      contentCheck: {
        baseSha: 'e'.repeat(40),
        headSha: 'f'.repeat(40),
        trees: 'head-tree\nbase-tree\nfork-tree\n',
        mergeTree: 'some-other-tree\n',
      },
    });

    expect(await countLocalOnlyCommits('/mock/worktree')).toBe(2);
    expect(callsTo('merge-base')).toEqual([['merge-base', 'origin/develop', 'HEAD']]);
    expect(callsTo('merge-tree')).toEqual([['merge-tree', '--write-tree', 'origin/develop', 'HEAD']]);
  });

  it('rejects when the host cannot be asked during the content check', async () => {
    setGit({
      revList: 'sha1\nsha2',
      base: 'main',
      cherry: cherryLines([
        { sign: '+', sha: 'sha1' },
        { sign: '+', sha: 'sha2' },
      ]),
      contentCheck: {
        baseSha: '1'.repeat(40),
        headSha: '2'.repeat(40),
        trees: 'head-tree\nbase-tree\nfork-tree\n',
        mergeTree: new RemoteGitUnavailableError('host is down'),
      },
    });

    await expect(countLocalOnlyCommits('/mock/worktree')).rejects.toBeInstanceOf(RemoteGitUnavailableError);
  });

  it('answers 0 for a stored merged PR before any content-check git call or gh lookup', async () => {
    setGit({
      revList: 'sha1\nsha2',
      base: 'main',
      cherry: cherryLines([
        { sign: '+', sha: 'sha1' },
        { sign: '+', sha: 'sha2' },
      ]),
      // Would read "adds something" if reached, so only the early return gives 0.
      contentCheck: {
        baseSha: '3'.repeat(40),
        headSha: '4'.repeat(40),
        trees: 'head-tree\nbase-tree\nfork-tree\n',
        mergeTree: 'some-other-tree\n',
      },
    });

    expect(await countLocalOnlyCommits('/mock/worktree', { prNumber: 42, prState: 'merged' })).toBe(0);
    for (const subcommand of CONTENT_CHECK_SUBCOMMANDS) {
      expect(callsTo(subcommand)).toHaveLength(0);
    }
    expect(mockResolvePRByNumber).not.toHaveBeenCalled();
  });

  it('skips the content check and keeps the count when HEAD is on the base branch itself', async () => {
    setGit({
      revList: 'sha1\nsha2',
      base: 'main',
      cherry: cherryLines([
        { sign: '+', sha: 'sha1' },
        { sign: '+', sha: 'sha2' },
      ]),
      head: 'main',
      // Trees equal the base's, so the check would clear every commit if it ran.
      contentCheck: {
        baseSha: '5'.repeat(40),
        headSha: '6'.repeat(40),
        trees: 'same-tree\nsame-tree\nfork-tree\n',
        mergeTree: 'same-tree\n',
      },
    });

    expect(await countLocalOnlyCommits('/mock/worktree')).toBe(2);
    expect(callsTo('merge-base')).toHaveLength(0);
    expect(callsTo('merge-tree')).toHaveLength(0);
  });

  it('still runs the content check on a detached HEAD', async () => {
    setGit({
      revList: 'sha1\nsha2',
      base: 'main',
      cherry: cherryLines([
        { sign: '+', sha: 'sha1' },
        { sign: '+', sha: 'sha2' },
      ]),
      head: new Error('detached'),
      contentCheck: {
        baseSha: '7'.repeat(40),
        headSha: '8'.repeat(40),
        trees: 'same-tree\nsame-tree\nfork-tree\n',
        mergeTree: 'same-tree\n',
      },
    });

    expect(await countLocalOnlyCommits('/mock/worktree')).toBe(0);
    expect(callsTo('merge-base')).toHaveLength(1);
  });

  it('falls back to the local-only count when git cherry fails entirely', async () => {
    // No content filtering possible -> never hide work: count all local-only.
    setGit({
      revList: 'sha1\nsha2',
      base: 'main',
      cherry: new Error('cherry blew up'),
    });

    expect(await countLocalOnlyCommits('/mock/worktree')).toBe(2);
  });

  it('keeps the count when the fresh PR lookup throws (gh missing / offline)', async () => {
    setGit({
      revList: 'sha1',
      base: 'main',
      cherry: cherryLines([{ sign: '+', sha: 'sha1' }]),
    });
    mockResolvePRByNumber.mockRejectedValue(new Error('gh not found'));

    expect(await countLocalOnlyCommits('/mock/worktree', { prNumber: 9, prState: 'open' })).toBe(1);
  });
});
