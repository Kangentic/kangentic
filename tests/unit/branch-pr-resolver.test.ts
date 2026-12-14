import fs from 'node:fs';
import path from 'node:path';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { UNNAMED_FORK_REPOSITORY } from '../../src/shared/types';
import type { GhPrListItem, GhRulesetBypassMode } from '../../src/main/boards/adapters/github-common/gh-client';

/**
 * Unit tests for the authoritative branch->PR resolver.
 *
 * Group A exercises GitHubImporter.resolvePRByBranch against a mocked `gh`
 * binary (which detection + execFile), covering invocation shape, JSON parse,
 * and the unavailable/auth degradation contract.
 *
 * Group B exercises the connector's disambiguation + state mapping by stubbing
 * resolvePRByBranch directly, so it is independent of the gh exec details.
 */

const state = vi.hoisted(() => ({
  whichResult: '/usr/bin/gh' as string | Error,
  ghStdout: '[]',
  ghError: null as Error | null,
  lastArgs: [] as readonly string[],
  lastCwd: undefined as string | undefined,
  lastOptions: undefined as { cwd?: string; timeout?: number; maxBuffer?: number; env?: Record<string, string> } | undefined,
}));

/**
 * `resolveByCommit` probes local git to reject a candidate PR whose own base
 * already contains the commit. Stub that probe so the connector never shells out
 * to a real git in these tests: a resolver unit test that depends on the machine's
 * git state is green locally and arbitrary on CI (.claude/rules/cross-platform-parity.md).
 *
 * Keys are `<baseRefName>..<sha>`; an unset key yields `null` (undetermined),
 * which is the production fall-back-to-the-hint-rule path, so every pre-existing
 * case keeps its original behavior with no per-test setup.
 *
 * The stub itself is a `vi.fn()`, not a plain async function, so tests can assert
 * call count and arguments - this is what makes the per-base-ref memoization
 * (`containmentByBaseRef` in dropCandidatesSharingBaseHistory) and the
 * empty-base-ref shortcut observable; a plain function makes both silently
 * unfalsifiable, since the containment Map alone yields the same answer whether
 * the caller probes once or once per candidate.
 */
const gitRefs = vi.hoisted(() => {
  const containment = new Map<string, boolean | null>();
  const isShaContainedInRef = vi.fn(async (_repoCwd: string, ref: string, sha: string) =>
    containment.get(`${ref}..${sha}`) ?? null);
  return { containment, isShaContainedInRef };
});

// Spread the real module so the three exports this test does not stub
// (readWorktreeHead, readWorktreeHeadUnqueued, hasCommitsAheadOfBase) stay live.
// A flat factory would leave them `undefined`, which costs nothing today but
// breaks confusingly the first time ladder-level coverage grows into this file:
// pr-linking.ts imports two of them from this same path.
vi.mock('../../src/main/git/worktree-head', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/git/worktree-head')>()),
  isShaContainedInRef: gitRefs.isShaContainedInRef,
}));

/**
 * The registry dispatches only to connectors that OWN the repo's remote, so a
 * registry-level call reads `git remote -v` first. Stub it to a GitHub remote:
 * these tests use a synthetic cwd (`/r`) that is not a repository, and without
 * this the gate correctly refuses to name an owner and throws before any
 * connector runs.
 */
const remotes = vi.hoisted(() => ({ urls: ['https://github.com/owner/repo.git'] as readonly string[] | null }));
vi.mock('../../src/main/git/git-remotes', () => ({
  readRemoteUrls: async () => remotes.urls,
  invalidateRemoteUrlsCache: () => {},
}));

const remoteGit = vi.hoisted(() => ({ remote: false }));
vi.mock('../../src/main/git/remote-git', () => ({
  remoteGitRunnerFor: () => (remoteGit.remote ? ({} as never) : null),
}));

vi.mock('which', () => ({
  default: async () => {
    if (state.whichResult instanceof Error) throw state.whichResult;
    return state.whichResult;
  },
}));

vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  // Mirror Node's native execFile, which exposes a `util.promisify.custom`
  // returning `{ stdout, stderr }`, so `const { stdout } = await execFileAsync(...)`
  // works against the mock without touching the real CLI.
  const promisifyCustom = Symbol.for('nodejs.util.promisify.custom');
  const mockExecFile = Object.assign(
    (...mockArgs: unknown[]) => {
      const callback = mockArgs.find((candidate): candidate is (err: Error | null, result?: unknown) => void => typeof candidate === 'function');
      if (callback) callback(state.ghError, { stdout: state.ghStdout, stderr: '' });
    },
    {
      [promisifyCustom]: (
        _file: string,
        args?: readonly string[] | unknown,
        opts?: { cwd?: string; timeout?: number; maxBuffer?: number; env?: Record<string, string> },
      ) => {
        state.lastArgs = Array.isArray(args) ? (args as readonly string[]) : [];
        state.lastCwd = opts?.cwd;
        state.lastOptions = opts;
        if (state.ghError) return Promise.reject(state.ghError);
        return Promise.resolve({ stdout: state.ghStdout, stderr: '' });
      },
    },
  );
  return { ...original, execFile: mockExecFile };
});

import { GitHubImporter, GhUnavailableError, GhTransientError } from '../../src/main/boards/adapters/github-common/gh-client';
import { gitHubPRConnector, resetBaseRuleCachesForTests } from '../../src/main/pr/adapters/github/github-connector';
import { resolvePRForBranch, resolvePRByNumber, resolvePRByCommit, PRResolverUnavailableError, PRResolverTransientError } from '../../src/main/pr/pr-registry';
import type { PRResolveOptions } from '../../src/main/pr/pr-registry';

const NAMED_REPO = { repository: 'github.com/owner/repo', hostname: 'github.com' } as const;

function pr(overrides: Partial<GhPrListItem>): GhPrListItem {
  return {
    number: 1,
    url: 'https://github.com/owner/repo/pull/1',
    state: 'OPEN',
    isDraft: false,
    headRefName: 'feat',
    baseRefName: 'main',
    updatedAt: '2026-01-01T00:00:00Z',
    isCrossRepository: false,
    ...overrides,
  };
}

describe('GitHubImporter.resolvePRByBranch', () => {
  beforeEach(() => {
    state.whichResult = '/usr/bin/gh';
    state.ghStdout = '[]';
    state.ghError = null;
  });

  it('throws GhUnavailableError when gh is not installed', async () => {
    state.whichResult = new Error('not found');
    const importer = new GitHubImporter();
    await expect(importer.resolvePRByBranch('/repo', 'feat')).rejects.toBeInstanceOf(GhUnavailableError);
  });

  it('queries gh pr list scoped to the branch + cwd and returns parsed items', async () => {
    state.ghStdout = JSON.stringify([pr({ number: 5 })]);
    const importer = new GitHubImporter();
    const result = await importer.resolvePRByBranch('/repo/worktree', 'feat');

    expect(result).toHaveLength(1);
    expect(result[0].number).toBe(5);
    expect(state.lastArgs).toEqual(expect.arrayContaining(['pr', 'list', '--head', 'feat', '--state', 'all']));
    expect(state.lastCwd).toBe('/repo/worktree');
    // The check rollup rides the same list call, so the in-flight distinction
    // costs no extra call on the branch tier either.
    const jsonFields = state.lastArgs[state.lastArgs.indexOf('--json') + 1];
    expect(jsonFields.split(',')).toEqual(expect.arrayContaining(['mergeStateStatus', 'statusCheckRollup']));
    // statusCheckRollup is a per-check-run array (~7KB on a PR with 26 checks),
    // which can pass Node's 1MB execFile default on a busy branch.
    expect(state.lastOptions?.maxBuffer).toBe(10 * 1024 * 1024);
  });

  it('names the repository with --repo and does not use cwd as a checkout', async () => {
    state.ghStdout = JSON.stringify([pr({ number: 5 })]);
    const importer = new GitHubImporter();
    await importer.resolvePRByBranch('/empty/stand-in', 'feat', NAMED_REPO);

    expect(state.lastArgs).toEqual(expect.arrayContaining([
      'pr', 'list', '--repo=github.com/owner/repo', '--head', 'feat', '--state', 'all',
    ]));
    expect(state.lastCwd).toBeUndefined();
    expect(state.lastOptions?.env?.GH_REPO).toBeUndefined();
  });

  it('returns [] when gh fails for a non-auth reason (no PR / not a gh repo)', async () => {
    state.ghError = new Error('no pull requests match');
    const importer = new GitHubImporter();
    await expect(importer.resolvePRByBranch('/repo', 'feat')).resolves.toEqual([]);
  });

  it('throws GhUnavailableError when gh cannot see a git repository', async () => {
    state.ghError = Object.assign(new Error('failed to run git'), {
      stderr: 'fatal: not a git repository (or any of the parent directories): .git\n',
    });
    const importer = new GitHubImporter();
    await expect(importer.resolvePRByBranch('/empty/stand-in', 'feat')).rejects.toBeInstanceOf(GhUnavailableError);
  });

  it('throws GhUnavailableError on a gh usage error, not a clean miss', async () => {
    state.ghError = Object.assign(new Error('unknown flag: --repo'), {
      stderr: 'unknown flag: --repo\n\nUsage:  gh api <endpoint> [flags]\n',
    });
    const importer = new GitHubImporter();
    const failure = await importer.resolvePRByBranch('/repo', 'feat').catch((error: Error) => error);
    expect(failure).toBeInstanceOf(GhUnavailableError);
    expect((failure as Error).message).toMatch(/rejected the command/i);
    expect((failure as Error).message).not.toMatch(/not authenticated/i);
  });

  it('throws GhUnavailableError on an auth failure (degrade to scraper)', async () => {
    state.ghError = new Error('gh auth login required (HTTP 401)');
    const importer = new GitHubImporter();
    await expect(importer.resolvePRByBranch('/repo', 'feat')).rejects.toBeInstanceOf(GhUnavailableError);
  });

  /**
   * gh's repo-mismatch message ENDS with "please use `gh auth login`", so the
   * auth classifier read a permanent host mismatch as "gh is not authenticated"
   * and told the user to re-login while gh was working perfectly. The branch
   * ordering is what this pins: the input literally contains that phrase.
   *
   * It stays UNAVAILABLE rather than becoming not-found. With the ownership gate
   * this is only reachable when our remote read says GitHub owns the repo and gh
   * disagrees, so gh did not run cleanly and a clean not-found would let the
   * linker clear the task's link.
   */
  it('reports a non-GitHub remote as a repo mismatch, not an auth failure', async () => {
    state.ghError = new Error(
      'none of the git remotes configured for this repository point to a known GitHub host. ' +
        'To tell gh about a new GitHub host, please use `gh auth login`',
    );
    const importer = new GitHubImporter();
    const failure = await importer.resolvePRByBranch('/repo', 'feat').catch((error: Error) => error);
    expect(failure).toBeInstanceOf(GhUnavailableError);
    expect((failure as Error).message).toMatch(/do not point at a GitHub host/i);
    expect((failure as Error).message).not.toMatch(/not authenticated/i);
  });
});

describe('gitHubPRConnector names the repo only for a remote project', () => {
  const defaultRemotes = remotes.urls;

  beforeEach(() => {
    vi.restoreAllMocks();
    state.whichResult = '/usr/bin/gh';
    state.ghError = null;
    state.lastArgs = [];
    state.lastCwd = undefined;
    remotes.urls = ['git@github.com:owner/repo.git'];
    remoteGit.remote = false;
  });

  afterEach(() => {
    remotes.urls = defaultRemotes;
    remoteGit.remote = false;
  });

  it('on a local checkout runs gh in the folder and does not pass --repo', async () => {
    state.ghStdout = JSON.stringify([pr({ number: 4, headRefName: 'feat', state: 'OPEN' })]);
    const result = await gitHubPRConnector.resolveForBranch!('/repo', 'feat');
    expect(result?.number).toBe(4);
    expect(state.lastArgs).not.toContain('--repo=github.com/owner/repo');
    expect(state.lastCwd).toBe('/repo');
  });

  it('on a remote stand-in passes --repo from the primary remote and omits cwd', async () => {
    remoteGit.remote = true;
    state.ghStdout = JSON.stringify([pr({ number: 4, headRefName: 'task-abcd1234', state: 'OPEN' })]);
    const result = await gitHubPRConnector.resolveForBranch!('/empty/stand-in', 'task-abcd1234');
    expect(result?.number).toBe(4);
    expect(state.lastArgs).toContain('--repo=github.com/owner/repo');
    expect(state.lastCwd).toBeUndefined();
  });

  it('on a remote stand-in throws when the primary remote is not GitHub', async () => {
    remoteGit.remote = true;
    remotes.urls = ['https://gitlab.com/group/project.git'];
    await expect(gitHubPRConnector.resolveForBranch!('/empty/stand-in', 'feat'))
      .rejects.toBeInstanceOf(PRResolverUnavailableError);
  });

  it('on a remote stand-in names gh api with GH_REPO and --hostname, never --repo', async () => {
    remoteGit.remote = true;
    state.ghStdout = JSON.stringify([]);
    await gitHubPRConnector.resolveByCommit!('/empty/stand-in', 'abc123');
    expect(state.lastArgs[0]).toBe('api');
    expect(state.lastArgs[1]).toBe('--hostname=github.com');
    expect(state.lastArgs.some((argument) => argument.startsWith('--repo='))).toBe(false);
    expect(state.lastCwd).toBeUndefined();
    expect(state.lastOptions?.env?.GH_REPO).toBe('github.com/owner/repo');
  });

  // #1369: a task's own PR in another repository is read by its URL. The
  // checkout is a local one here, which would otherwise leave gh unnamed and
  // read the PR number in the project's own repository.
  it('resolveByUrl names the repository the URL names, not the checkout, and runs gh outside the checkout', async () => {
    state.ghStdout = JSON.stringify(pr({ number: 9, url: 'https://github.com/other-org/other-repo/pull/9', state: 'MERGED' }));
    const result = await gitHubPRConnector.resolveByUrl!('https://github.com/other-org/other-repo/pull/9', '/repo');
    expect(result?.number).toBe(9);
    expect(state.lastArgs).toContain('--repo=github.com/other-org/other-repo');
    expect(state.lastArgs).not.toContain('--repo=github.com/owner/repo');
    expect(state.lastArgs).toEqual(expect.arrayContaining(['pr', 'view', '9']));
    expect(state.lastCwd).toBeUndefined();
  });
});

describe('gitHubPRConnector.resolveForBranch (disambiguation + state mapping)', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  function stub(items: GhPrListItem[]) {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByBranch').mockResolvedValue(items);
  }

  it('maps MERGED -> merged', async () => {
    stub([pr({ state: 'MERGED' })]);
    expect((await gitHubPRConnector.resolveForBranch!('/r', 'feat'))?.state).toBe('merged');
  });

  it('maps CLOSED -> closed', async () => {
    stub([pr({ state: 'CLOSED' })]);
    expect((await gitHubPRConnector.resolveForBranch!('/r', 'feat'))?.state).toBe('closed');
  });

  it('maps OPEN + isDraft -> draft', async () => {
    stub([pr({ state: 'OPEN', isDraft: true })]);
    expect((await gitHubPRConnector.resolveForBranch!('/r', 'feat'))?.state).toBe('draft');
  });

  it('maps OPEN -> open', async () => {
    stub([pr({ state: 'OPEN' })]);
    expect((await gitHubPRConnector.resolveForBranch!('/r', 'feat'))?.state).toBe('open');
  });

  it('prefers an OPEN PR over a merged/closed one', async () => {
    stub([
      pr({ number: 1, state: 'MERGED', updatedAt: '2026-05-01T00:00:00Z' }),
      pr({ number: 2, state: 'OPEN', updatedAt: '2026-01-01T00:00:00Z' }),
    ]);
    const result = await gitHubPRConnector.resolveForBranch!('/r', 'feat');
    expect(result?.number).toBe(2);
    expect(result?.state).toBe('open');
  });

  it('prefers the PR whose base ref matches the requested base branch', async () => {
    stub([
      pr({ number: 1, state: 'OPEN', baseRefName: 'develop', updatedAt: '2026-05-01T00:00:00Z' }),
      pr({ number: 2, state: 'OPEN', baseRefName: 'main', updatedAt: '2026-01-01T00:00:00Z' }),
    ]);
    const result = await gitHubPRConnector.resolveForBranch!('/r', 'feat', 'main');
    expect(result?.number).toBe(2);
  });

  it('falls back to the most recently updated PR', async () => {
    stub([
      pr({ number: 1, state: 'OPEN', updatedAt: '2026-01-01T00:00:00Z' }),
      pr({ number: 2, state: 'OPEN', updatedAt: '2026-05-01T00:00:00Z' }),
    ]);
    expect((await gitHubPRConnector.resolveForBranch!('/r', 'feat'))?.number).toBe(2);
  });

  it('returns null when no PR matches the head ref', async () => {
    stub([]);
    expect(await gitHubPRConnector.resolveForBranch!('/r', 'feat')).toBeNull();
  });
});

// The caller word names who asked, so a background pass is reported as a warning. A connector
// that drops it hands the client no caller, and every GitHub defect reads as a person's.
describe('gitHubPRConnector forwards lookupCaller to the client', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('resolveByNumber', async () => {
    const read = vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(null);
    await gitHubPRConnector.resolveByNumber!('/r', 42, { lookupCaller: 'refresh_poll' });
    expect(read.mock.calls[0][3]).toBe('refresh_poll');
  });

  it('resolveForBranch', async () => {
    const read = vi.spyOn(GitHubImporter.prototype, 'resolvePRByBranch').mockResolvedValue([]);
    await gitHubPRConnector.resolveForBranch!('/r', 'feat', undefined, { lookupCaller: 'link_pass' });
    expect(read.mock.calls[0][3]).toBe('link_pass');
  });

  it('resolveByCommit', async () => {
    const read = vi.spyOn(GitHubImporter.prototype, 'resolvePRByCommit').mockResolvedValue([]);
    await gitHubPRConnector.resolveByCommit!('/r', 'a'.repeat(40), undefined, { lookupCaller: 'agent' });
    expect(read.mock.calls[0][3]).toBe('agent');
  });
});

describe('resolvePRForBranch registry', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  it('delegates to the GitHub connector and returns its ResolvedPR', async () => {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByBranch').mockResolvedValue([
      pr({ number: 9, url: 'https://github.com/owner/repo/pull/9', state: 'OPEN' }),
    ]);
    const result = await resolvePRForBranch('/r', 'feat');
    expect(result).toEqual({
      url: 'https://github.com/owner/repo/pull/9',
      number: 9,
      state: 'open',
      baseRefName: 'main',
      updatedAt: '2026-01-01T00:00:00Z',
    });
  });
});

/**
 * `resolvePRForBranch` / `resolvePRByNumber` (pr-registry.ts) are pure
 * forwarding wrappers around `connector.resolveForBranch!` /
 * `connector.resolveByNumber!`, and nothing else in the suite exercises that
 * specific link. `pr-link-ladder.test.ts` mocks `pr-registry` wholesale, so
 * its options-forwarding tests only prove `pr-linking.ts` calls the MOCKED
 * registry function correctly - they never run the registry's own body. Every
 * connector-level options test in this file, in
 * `azure-devops-pr-resolver.test.ts`, and in `pr-connector-gate.test.ts` calls
 * `gitHubPRConnector.resolveForBranch!` / `.resolveByNumber!` (or Azure's
 * equivalents) directly, bypassing the registry wrapper entirely. So a
 * registry wrapper that dropped its `options` argument on the way to the
 * connector call - or defaulted it to `{}` when the caller passed nothing -
 * would ship with the whole suite green.
 */
describe('pr-registry wrappers forward options untouched to the connector', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
  });

  /**
   * `toBe` on the options argument (not just `toHaveBeenCalledWith`'s
   * structural equality) is deliberate: the header comment on
   * `resolvePRByNumber` in pr-registry.ts promises "options is forwarded
   * untouched", and a structural check alone would still pass a registry that
   * reconstructed `{ bypassCountsAsReady: options?.bypassCountsAsReady }`
   * instead of forwarding the same reference.
   */
  it('resolvePRForBranch forwards the exact options object to connector.resolveForBranch', async () => {
    const spy = vi.spyOn(gitHubPRConnector, 'resolveForBranch').mockResolvedValue(null);
    const options: PRResolveOptions = { bypassCountsAsReady: true };

    await resolvePRForBranch('/r', 'feat', 'main', options);

    expect(spy).toHaveBeenCalledWith('/r', 'feat', 'main', options);
    expect(spy.mock.calls[0][3]).toBe(options); // same reference, not a rebuilt copy
  });

  it('resolvePRByNumber forwards the exact options object to connector.resolveByNumber', async () => {
    const spy = vi.spyOn(gitHubPRConnector, 'resolveByNumber').mockResolvedValue(null);
    const options: PRResolveOptions = { bypassCountsAsReady: true };

    await resolvePRByNumber('/r', 42, options);

    expect(spy).toHaveBeenCalledWith('/r', 42, options);
    expect(spy.mock.calls[0][2]).toBe(options);
  });

  /**
   * A caller that omits `options` (every production call site except
   * pr-linking.ts's readiness-aware ladder tiers) must reach the connector as
   * literal `undefined`, never a registry-invented `{}`. A connector's gate
   * reads `options?.bypassCountsAsReady === true`, so `undefined` and `{}`
   * are behaviorally identical there today - but this pins the distinction at
   * the one layer that could otherwise silently erase it for every future
   * caller and every future gate.
   */
  it('resolvePRForBranch and resolvePRByNumber forward undefined when no options are given', async () => {
    const branchSpy = vi.spyOn(gitHubPRConnector, 'resolveForBranch').mockResolvedValue(null);
    const numberSpy = vi.spyOn(gitHubPRConnector, 'resolveByNumber').mockResolvedValue(null);

    await resolvePRForBranch('/r', 'feat');
    await resolvePRByNumber('/r', 42);

    expect(branchSpy).toHaveBeenCalledWith('/r', 'feat', undefined, undefined);
    expect(numberSpy).toHaveBeenCalledWith('/r', 42, undefined);
  });
});

describe('GitHubImporter.resolvePRByNumber', () => {
  beforeEach(() => {
    state.whichResult = '/usr/bin/gh';
    state.ghError = null;
  });

  it('returns the single PR from gh pr view', async () => {
    state.ghStdout = JSON.stringify(pr({ number: 42, url: 'https://github.com/owner/repo/pull/42', state: 'MERGED' }));
    const importer = new GitHubImporter();
    const result = await importer.resolvePRByNumber('/repo', 42);
    expect(result?.number).toBe(42);
    expect(state.lastArgs).toEqual(expect.arrayContaining(['pr', 'view', '42']));
  });

  it('requests the mergeability triple and the check rollup on the number tier', async () => {
    // The number tier is Tier 1 for an already-linked PR, so it is the hot path
    // that keeps merge readiness fresh; the fields ride the same `gh pr view`.
    // `statusCheckRollup` is what tells a required check still running apart
    // from one that failed, which `mergeStateStatus` folds into one BLOCKED.
    state.ghStdout = JSON.stringify(pr({ number: 42 }));
    const importer = new GitHubImporter();
    await importer.resolvePRByNumber('/repo', 42);
    const jsonFields = state.lastArgs[state.lastArgs.indexOf('--json') + 1];
    expect(jsonFields.split(',')).toEqual(
      expect.arrayContaining(['mergeable', 'mergeStateStatus', 'reviewDecision', 'statusCheckRollup']),
    );
    // Same buffer bound as the branch tier, for the same reason: the rollup can
    // pass Node's 1MB execFile default on a busy PR.
    expect(state.lastOptions?.maxBuffer).toBe(10 * 1024 * 1024);
  });

  it('throws GhUnavailableError when gh is not installed', async () => {
    state.whichResult = new Error('not found');
    const importer = new GitHubImporter();
    await expect(importer.resolvePRByNumber('/repo', 42)).rejects.toBeInstanceOf(GhUnavailableError);
  });

  it('returns null when the number no longer resolves', async () => {
    state.ghError = new Error('no pull requests found for number 42');
    const importer = new GitHubImporter();
    await expect(importer.resolvePRByNumber('/repo', 42)).resolves.toBeNull();
  });

  it('names the repository with --repo and does not use cwd as a checkout', async () => {
    state.ghStdout = JSON.stringify(pr({ number: 42 }));
    const importer = new GitHubImporter();
    await importer.resolvePRByNumber('/empty/stand-in', 42, NAMED_REPO);
    expect(state.lastArgs).toContain('--repo=github.com/owner/repo');
    expect(state.lastCwd).toBeUndefined();
    expect(state.lastOptions?.env?.GH_REPO).toBeUndefined();
  });

  it('throws GhUnavailableError when gh cannot see a git repository', async () => {
    state.ghError = Object.assign(new Error('failed to run git'), {
      stderr: 'fatal: not a git repository (or any of the parent directories): .git\n',
    });
    const importer = new GitHubImporter();
    await expect(importer.resolvePRByNumber('/empty/stand-in', 42)).rejects.toBeInstanceOf(GhUnavailableError);
  });
});

/**
 * The viewer's merge bypass and the base branch's required checks are the two
 * readiness inputs `gh pr view --json` cannot project, so they share one
 * `gh api graphql` call. Every failure is contained as `null`: this enriches a
 * resolve that already succeeded, and a throw here would fail that resolve and
 * freeze `pr_state` for the sweep.
 */
describe('GitHubImporter.resolveMergeBypass', () => {
  const answer = (viewerCanMergeAsAdmin: unknown, requiredStatusCheckContexts: unknown = null) =>
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            viewerCanMergeAsAdmin,
            baseRef: {
              branchProtectionRule: requiredStatusCheckContexts === null
                ? null
                : { requiredStatusCheckContexts },
            },
          },
        },
      },
    });

  beforeEach(() => {
    vi.restoreAllMocks();
    // Every contained failure warns once; keep the run quiet and observable.
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    state.whichResult = '/usr/bin/gh';
    state.ghError = null;
    state.lastArgs = [];
    state.lastCwd = undefined;
  });

  it('asks GraphQL with gh placeholder substitution, a typed number, and the repo cwd', async () => {
    state.ghStdout = answer(true, ['cla']);
    const importer = new GitHubImporter();
    await expect(importer.resolveMergeBypass('/repo', 393)).resolves.toEqual({
      viewerCanMergeAsAdmin: true,
      requiredStatusCheckContexts: ['cla'],
      branchHasNoClassicRule: false,
    });
    // `{owner}` / `{repo}` are gh's own placeholders, filled from the remote of
    // the repo at `cwd`: no owner/name parsing anywhere in this code. `-F` (not
    // `-f`) on `number` is what makes it an Int for the `Int!` variable.
    expect(state.lastArgs.slice(0, 7)).toEqual([
      'api', 'graphql', '-F', 'owner={owner}', '-F', 'name={repo}', '-F',
    ]);
    expect(state.lastArgs[7]).toBe('number=393');
    expect(state.lastArgs[8]).toBe('-f');
    expect(state.lastArgs[9]).toMatch(/^query=query\(\$owner:String!,\$name:String!,\$number:Int!\)/);
    expect(state.lastArgs[9]).toContain('viewerCanMergeAsAdmin');
    // Off `baseRef`, never `refUpdateRule`: that one reports the rules as they
    // apply to the VIEWER and answers an empty list for a bypassing admin,
    // which is exactly the viewer this call serves.
    expect(state.lastArgs[9]).toContain('baseRef{branchProtectionRule{requiredStatusCheckContexts}}');
    expect(state.lastArgs[9]).not.toContain('refUpdateRule');
    expect(state.lastCwd).toBe('/repo');
    expect(state.lastOptions?.env?.GH_REPO).toBeUndefined();
  });

  it('names the repository with GH_REPO and --hostname, never --repo', async () => {
    state.ghStdout = answer(true, ['cla']);
    const importer = new GitHubImporter();
    await importer.resolveMergeBypass('/empty/stand-in', 393, NAMED_REPO);
    expect(state.lastArgs[0]).toBe('api');
    expect(state.lastArgs[1]).toBe('--hostname=github.com');
    expect(state.lastArgs[2]).toBe('graphql');
    expect(state.lastArgs.some((argument) => argument.startsWith('--repo='))).toBe(false);
    expect(state.lastCwd).toBeUndefined();
    expect(state.lastOptions?.env?.GH_REPO).toBe('github.com/owner/repo');
  });

  /**
   * Real-shape fixture per the external-input-parser convention (the
   * `codex-rollout-event-msg.jsonl` pattern): every other case in this
   * describe block builds the envelope with the hand-written `answer()`
   * helper, so gh's actual `gh api graphql` stdout is never JSON.parse'd here.
   * This drives a literal, realistic stdout string (this repo's own public CI
   * job names; the query returns no owner/repo/PR fields to sanitize) through
   * the real parse -> field read path.
   */
  it('parses a literal gh api graphql stdout into GhMergeBypass', async () => {
    state.ghStdout = '{"data":{"repository":{"pullRequest":{"viewerCanMergeAsAdmin":true,'
      + '"baseRef":{"branchProtectionRule":{"requiredStatusCheckContexts":'
      + '["cla","Lint, Typecheck, Build","Unit tests (Vitest)","UI tests (Playwright)","E2E tests (Electron)"]}}}}}}';
    const importer = new GitHubImporter();
    await expect(importer.resolveMergeBypass('/repo', 393)).resolves.toEqual({
      viewerCanMergeAsAdmin: true,
      requiredStatusCheckContexts: ['cla', 'Lint, Typecheck, Build', 'Unit tests (Vitest)', 'UI tests (Playwright)', 'E2E tests (Electron)'],
      branchHasNoClassicRule: false,
    });
  });

  it('returns false when the viewer cannot bypass', async () => {
    state.ghStdout = answer(false, ['cla']);
    await expect(new GitHubImporter().resolveMergeBypass('/repo', 7)).resolves.toEqual({
      viewerCanMergeAsAdmin: false,
      requiredStatusCheckContexts: ['cla'],
      branchHasNoClassicRule: false,
    });
  });

  it('reads a protected branch that requires no status checks as an empty list, not as unreadable', async () => {
    state.ghStdout = answer(true, []);
    await expect(new GitHubImporter().resolveMergeBypass('/repo', 7)).resolves.toEqual({
      viewerCanMergeAsAdmin: true,
      requiredStatusCheckContexts: [],
      branchHasNoClassicRule: false,
    });
  });

  // `branchHasNoClassicRule` is true ONLY for GitHub's own `branchProtectionRule:
  // null`. Every other unreadable shape leaves it false, because the connector
  // asks about rulesets on that flag alone and an unreadable payload must not
  // read as "no classic rule".
  it.each([
    // A branch with no classic protection; a repo on rulesets answers this too.
    ['a null branch protection rule', answer(true, null), true],
    ['a null baseRef', JSON.stringify({ data: { repository: { pullRequest: { viewerCanMergeAsAdmin: true, baseRef: null } } } }), false],
    ['an absent baseRef', JSON.stringify({ data: { repository: { pullRequest: { viewerCanMergeAsAdmin: true } } } }), false],
    ['a non-array context list', answer(true, 'cla'), false],
    // Fails the WHOLE list closed: a partially-read list looks complete and
    // would under-require.
    ['a list carrying a non-string', answer(true, ['cla', 7]), false],
  ] as Array<[string, string, boolean]>)('answers requiredStatusCheckContexts null for %s, keeping the bypass', async (_label, stdout, branchHasNoClassicRule) => {
    state.ghStdout = stdout;
    await expect(new GitHubImporter().resolveMergeBypass('/repo', 7)).resolves.toEqual({
      viewerCanMergeAsAdmin: true,
      requiredStatusCheckContexts: null,
      branchHasNoClassicRule,
    });
  });

  it.each([
    ['a non-boolean at the path', answer('yes')],
    ['a null pull request (no such PR)', JSON.stringify({ data: { repository: { pullRequest: null } } })],
    ['a null repository', JSON.stringify({ data: { repository: null } })],
    ['an envelope with no data', JSON.stringify({ errors: [{ message: 'Could not resolve' }] })],
    ['an empty stdout', ''],
    ['a bare null', 'null'],
  ])('returns null for %s instead of guessing', async (_label, stdout) => {
    state.ghStdout = stdout;
    await expect(new GitHubImporter().resolveMergeBypass('/repo', 7)).resolves.toBeNull();
  });

  it('returns null and never throws when gh fails, warning once per cause', async () => {
    const warn = vi.mocked(console.warn);
    const failure = Object.assign(new Error('Command failed: gh api graphql -F number=7'), {
      stderr: 'gh: Resource not accessible by integration (HTTP 403)\n',
    });
    state.ghError = failure;
    const importer = new GitHubImporter();
    await expect(importer.resolveMergeBypass('/repo', 7)).resolves.toBeNull();
    await expect(importer.resolveMergeBypass('/repo', 8)).resolves.toBeNull();
    // Keyed on the stderr line, not the message (which embeds the PR number),
    // so one repo-wide cause prints once however many PRs it touches.
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('gh: Resource not accessible by integration (HTTP 403)');
    expect(warn.mock.calls[0][0]).toContain('merge readiness stays blocked');
  });

  /**
   * `bypassProbeWarningsShown` is bounded at MAX_WARNING_CAUSES_SHOWN (32) with
   * oldest-first eviction, and the test above only proves same-cause dedupe (two
   * calls, one cause, one warning) - nothing drives the Set past 32 distinct
   * causes, so the eviction branch itself has never run in this suite.
   *
   * The Set is module-level and shared with every other test in this file, so
   * this test uses stderr text unique to it (a `BOUND-TEST-CAUSE-` marker) to
   * avoid pre-seeding or colliding with the once-per-cause test's exact stderr
   * string above. Whatever else already occupies the Set when this test starts,
   * inserting exactly 32 new distinct causes fills the bound with only this
   * test's own entries (any pre-existing entries are the ones evicted first,
   * since they were inserted earlier) - so the 33rd new cause evicts this
   * test's own oldest entry, and re-triggering that first cause is what proves
   * eviction really happened rather than the bound being decorative. Reverting
   * the bound to an unbounded Set (or dropping the eviction inside
   * `warnOncePerCause`) fails the final assertion: the re-triggered first
   * cause would still be in the Set and would stay silent instead of warning a
   * 34th time.
   */
  it('evicts the oldest bypass-probe warning cause once the 32-entry cap is exceeded', async () => {
    const warn = vi.mocked(console.warn);
    const importer = new GitHubImporter();
    const causeStderr = (index: number) => `BOUND-TEST-CAUSE-${index}: gh api graphql failed\n`;

    for (let index = 0; index < 32; index += 1) {
      state.ghError = Object.assign(new Error('Command failed: gh api graphql'), { stderr: causeStderr(index) });
      await expect(importer.resolveMergeBypass('/repo', 7)).resolves.toBeNull();
    }
    expect(warn).toHaveBeenCalledTimes(32);

    // A 33rd distinct cause still warns: the cap is not silently refusing new causes.
    state.ghError = Object.assign(new Error('Command failed: gh api graphql'), { stderr: causeStderr(32) });
    await expect(importer.resolveMergeBypass('/repo', 7)).resolves.toBeNull();
    expect(warn).toHaveBeenCalledTimes(33);

    // Re-trigger the FIRST of the 32 causes. If it was actually evicted, this
    // warns again; if the bound never evicted anything, it is still in the Set
    // and this call stays silent.
    state.ghError = Object.assign(new Error('Command failed: gh api graphql'), { stderr: causeStderr(0) });
    await expect(importer.resolveMergeBypass('/repo', 7)).resolves.toBeNull();
    expect(warn).toHaveBeenCalledTimes(34);
  });

  /**
   * Every other failure test in this describe block rejects with an `Error`.
   * `describeGhFailure` falls back to `String(error)` for a rejection that
   * carries neither `stderr` nor a `message` at all, and that branch has never
   * run: reverting it to assume an Error shape (an unguarded `error.message`)
   * would throw a TypeError out of the catch instead of resolving null.
   */
  it.each([
    ['a bare string rejection', 'ENOTFOUND api.github.com', 'ENOTFOUND api.github.com'],
    ['a plain object rejection with no message or stderr', {}, '[object Object]'],
  ] as Array<[string, unknown, string]>)(
    'resolves null and warns with the stringified cause for %s',
    async (_label, rejection, expectedCause) => {
      const warn = vi.mocked(console.warn);
      state.ghError = rejection as unknown as Error;
      const importer = new GitHubImporter();
      await expect(importer.resolveMergeBypass('/repo', 7)).resolves.toBeNull();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toContain(expectedCause);
    },
  );

  it('returns null without throwing when gh is not installed', async () => {
    state.whichResult = new Error('not found');
    await expect(new GitHubImporter().resolveMergeBypass('/repo', 7)).resolves.toBeNull();
    expect(state.lastArgs).toEqual([]);
  });

  it.each([0, -1, 1.5, Number.NaN])('rejects PR number %s before spawning anything', async (prNumber) => {
    state.ghStdout = answer(true);
    await expect(new GitHubImporter().resolveMergeBypass('/repo', prNumber)).resolves.toBeNull();
    expect(state.lastArgs).toEqual([]);
  });
});

/**
 * The per-BRANCH required-checks read the connector caches, so a just-opened PR
 * whose CI has not created its runs reads `queued` instead of `blocked`. The
 * three literal stdouts are what `gh api graphql` printed against this repo:
 * `main` (protected), a feature branch (unprotected), and a ref that does not
 * exist.
 */
describe('GitHubImporter.resolveRequiredStatusChecks', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    state.whichResult = '/usr/bin/gh';
    state.ghError = null;
    state.lastArgs = [];
    state.lastCwd = undefined;
  });

  it('asks GraphQL for the branch rule by qualified ref name, from the repo cwd', async () => {
    state.ghStdout = '{"data":{"repository":{"ref":{"branchProtectionRule":{"requiredStatusCheckContexts":'
      + '["cla","Unit tests (Vitest)","UI tests (Playwright)","E2E tests (Electron)","Lint, Typecheck, Build"]}}}}}';
    await expect(new GitHubImporter().resolveRequiredStatusChecks('/repo', 'main')).resolves.toEqual({
      contexts: ['cla', 'Unit tests (Vitest)', 'UI tests (Playwright)', 'E2E tests (Electron)', 'Lint, Typecheck, Build'],
    });
    expect(state.lastArgs.slice(0, 8)).toEqual([
      'api', 'graphql', '-F', 'owner={owner}', '-F', 'name={repo}', '-f', 'ref=refs/heads/main',
    ]);
    expect(state.lastOptions?.env?.GH_REPO).toBeUndefined();
    expect(state.lastArgs[8]).toBe('-f');
    expect(state.lastArgs[9]).toContain('ref(qualifiedName:$ref){branchProtectionRule{requiredStatusCheckContexts}}');
    expect(state.lastArgs[9]).not.toContain('refUpdateRule');
    expect(state.lastCwd).toBe('/repo');
  });

  it('names the repository with GH_REPO and --hostname, never --repo', async () => {
    state.ghStdout = '{"data":{"repository":{"ref":{"branchProtectionRule":{"requiredStatusCheckContexts":["cla"]}}}}}';
    await new GitHubImporter().resolveRequiredStatusChecks('/empty/stand-in', 'main', NAMED_REPO);
    expect(state.lastArgs[0]).toBe('api');
    expect(state.lastArgs[1]).toBe('--hostname=github.com');
    expect(state.lastArgs[2]).toBe('graphql');
    expect(state.lastArgs.some((argument) => argument.startsWith('--repo='))).toBe(false);
    expect(state.lastCwd).toBeUndefined();
    expect(state.lastOptions?.env?.GH_REPO).toBe('github.com/owner/repo');
  });

  it.each([
    ['an unprotected branch', '{"data":{"repository":{"ref":{"branchProtectionRule":null}}}}'],
    ['a ref that does not exist', '{"data":{"repository":{"ref":null}}}'],
    ['a list carrying a non-string', '{"data":{"repository":{"ref":{"branchProtectionRule":{"requiredStatusCheckContexts":["cla",7]}}}}}'],
  ])('answers "no readable rule" for %s', async (_label, stdout) => {
    state.ghStdout = stdout;
    await expect(new GitHubImporter().resolveRequiredStatusChecks('/repo', 'main')).resolves.toEqual({ contexts: null });
  });

  it('reads a protected branch that requires no checks as an empty list', async () => {
    state.ghStdout = '{"data":{"repository":{"ref":{"branchProtectionRule":{"requiredStatusCheckContexts":[]}}}}}';
    await expect(new GitHubImporter().resolveRequiredStatusChecks('/repo', 'main')).resolves.toEqual({ contexts: [] });
  });

  it.each([
    ['a null repository', '{"data":{"repository":null}}'],
    ['an envelope with no data', '{"errors":[{"message":"Could not resolve"}]}'],
    ['an empty stdout', ''],
  ])('fails (null, not "no rule") for %s', async (_label, stdout) => {
    state.ghStdout = stdout;
    await expect(new GitHubImporter().resolveRequiredStatusChecks('/repo', 'main')).resolves.toBeNull();
  });

  it('returns null and never throws when gh fails, warning once per cause', async () => {
    const warn = vi.mocked(console.warn);
    state.ghError = Object.assign(new Error('Command failed: gh api graphql'), {
      stderr: 'gh: REQUIRED-CHECKS-TEST-CAUSE (HTTP 502)\n',
    });
    const importer = new GitHubImporter();
    await expect(importer.resolveRequiredStatusChecks('/repo', 'main')).resolves.toBeNull();
    await expect(importer.resolveRequiredStatusChecks('/repo', 'develop')).resolves.toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('REQUIRED-CHECKS-TEST-CAUSE');
  });

  it.each(['', '-oops'])('rejects base name %j before spawning anything', async (baseRefName) => {
    await expect(new GitHubImporter().resolveRequiredStatusChecks('/repo', baseRefName)).resolves.toBeNull();
    expect(state.lastArgs).toEqual([]);
  });
});

/**
 * The two REST reads behind the ruleset bypass. Real-shape replay, per the
 * external-input-parser convention (the `codex-rollout-event-msg.jsonl` pattern):
 * `tests/fixtures/github-branch-rules.json` is a sanitized `gh api
 * repos/{owner}/{repo}/rules/branches/<branch>` answer (an organization
 * ruleset's Copilot and license rows beside a repository ruleset), and
 * `tests/fixtures/github-ruleset-organization.json` is a sanitized `gh api
 * repos/{owner}/{repo}/rulesets/<id>` answer for an organization ruleset. Their
 * text is replayed through the `execFile` mock. The inline rows elsewhere in
 * the block are hand-built variations, and a classic repo printed `[]`.
 */
describe('GitHubImporter.resolveBranchRules', () => {
  const pullRequestRule = (rulesetId: unknown) => ({ type: 'pull_request', parameters: { required_approving_review_count: 1 }, ruleset_id: rulesetId });
  const requiredChecksRule = (contexts: unknown[], rulesetId = 101) => ({
    type: 'required_status_checks',
    parameters: { required_status_checks: contexts.map((context) => ({ context })) },
    ruleset_id: rulesetId,
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    state.whichResult = '/usr/bin/gh';
    state.ghError = null;
    state.lastArgs = [];
    state.lastCwd = undefined;
  });

  it('reads the review rulesets and required contexts, from the repo cwd', async () => {
    state.ghStdout = JSON.stringify([
      { type: 'deletion', ruleset_id: 101 },
      { type: 'non_fast_forward', ruleset_id: 101 },
      pullRequestRule(101),
      requiredChecksRule(['lint', 'unit']),
    ]);
    await expect(new GitHubImporter().resolveBranchRules('/repo', 'develop')).resolves.toEqual({
      pullRequestRulesetIds: [101],
      mergeBlockingRulesetIds: [101],
      requiredStatusCheckContexts: ['lint', 'unit'],
    });
    expect(state.lastArgs).toEqual(['api', 'repos/{owner}/{repo}/rules/branches/develop?per_page=100']);
    expect(state.lastCwd).toBe('/repo');
    expect(state.lastOptions?.env?.GH_REPO).toBeUndefined();
  });

  it('names the repository with GH_REPO and --hostname, never --repo', async () => {
    state.ghStdout = JSON.stringify([]);
    await new GitHubImporter().resolveBranchRules('/empty/stand-in', 'develop', NAMED_REPO);
    expect(state.lastArgs).toEqual([
      'api', '--hostname=github.com', 'repos/{owner}/{repo}/rules/branches/develop?per_page=100',
    ]);
    expect(state.lastCwd).toBeUndefined();
    expect(state.lastOptions?.env?.GH_REPO).toBe('github.com/owner/repo');
  });

  it('encodes a slash in the branch name, so it stays one path segment', async () => {
    state.ghStdout = '[]';
    await new GitHubImporter().resolveBranchRules('/repo', 'release/1.0');
    expect(state.lastArgs[1]).toBe('repos/{owner}/{repo}/rules/branches/release%2F1.0?per_page=100');
  });

  it('merges several rulesets into distinct ids and distinct contexts', async () => {
    state.ghStdout = JSON.stringify([
      pullRequestRule(101),
      pullRequestRule(101),
      pullRequestRule(202),
      requiredChecksRule(['lint', 'unit'], 101),
      requiredChecksRule(['unit', 'e2e'], 202),
    ]);
    await expect(new GitHubImporter().resolveBranchRules('/repo', 'develop')).resolves.toEqual({
      pullRequestRulesetIds: [101, 202],
      mergeBlockingRulesetIds: [101, 202],
      requiredStatusCheckContexts: ['lint', 'unit', 'e2e'],
    });
  });

  it('reads a branch no ruleset covers as empty, which is what a classic repo answers', async () => {
    state.ghStdout = '[]';
    await expect(new GitHubImporter().resolveBranchRules('/repo', 'main')).resolves.toEqual({
      pullRequestRulesetIds: [],
      mergeBlockingRulesetIds: [],
      requiredStatusCheckContexts: [],
    });
  });

  it('replays a real branch-rules answer: a license row blocks, Copilot and a bare deletion row do not', async () => {
    state.ghStdout = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'github-branch-rules.json'), 'utf-8');
    await expect(new GitHubImporter().resolveBranchRules('/repo', 'main')).resolves.toEqual({
      pullRequestRulesetIds: [303],
      mergeBlockingRulesetIds: [302, 303],
      requiredStatusCheckContexts: ['lint', 'unit', 'playwright-tests (playwright-a11y)'],
    });
  });

  describe('which rules can stop a merge', () => {
    it('counts a row of an unknown future type that carries an integer id as blocking', async () => {
      state.ghStdout = JSON.stringify([{ type: 'some_future_rule', ruleset_id: 404 }]);
      await expect(new GitHubImporter().resolveBranchRules('/repo', 'main')).resolves.toEqual({
        pullRequestRulesetIds: [],
        mergeBlockingRulesetIds: [404],
        requiredStatusCheckContexts: [],
      });
    });

    it.each(['creation', 'deletion', 'non_fast_forward', 'required_status_checks', 'copilot_code_review'])(
      'leaves a %s row out of the blocking rulesets',
      async (type) => {
        const row = type === 'required_status_checks'
          ? requiredChecksRule(['lint'], 505)
          : { type, ruleset_id: 505 };
        state.ghStdout = JSON.stringify([row]);
        const rules = await new GitHubImporter().resolveBranchRules('/repo', 'main');
        expect(rules?.mergeBlockingRulesetIds).toEqual([]);
        expect(rules?.pullRequestRulesetIds).toEqual([]);
      },
    );

    it.each([
      ['a null row', JSON.stringify([null])],
      ['a row of a blocking type with no ruleset id', JSON.stringify([{ type: 'merge_queue' }])],
      ['a row of a blocking type with a non-integer ruleset id', JSON.stringify([{ type: 'merge_queue', ruleset_id: 1.5 }])],
      ['a row with neither a type nor a ruleset id', JSON.stringify([{}])],
    ])('fails the whole read closed for %s', async (_label, stdout) => {
      state.ghStdout = stdout;
      await expect(new GitHubImporter().resolveBranchRules('/repo', 'main')).resolves.toBeNull();
    });
  });

  // A full page may have more rows behind it, so it is unknown, not complete.
  describe('the page guard', () => {
    const rows = (count: number) => Array.from({ length: count }, () => ({ type: 'deletion', ruleset_id: 9 }));

    it('reads a 100-row answer as null', async () => {
      state.ghStdout = JSON.stringify(rows(100));
      await expect(new GitHubImporter().resolveBranchRules('/repo', 'main')).resolves.toBeNull();
    });

    it('reads a 99-row answer', async () => {
      state.ghStdout = JSON.stringify(rows(99));
      await expect(new GitHubImporter().resolveBranchRules('/repo', 'main')).resolves.not.toBeNull();
    });
  });

  // A partly read answer looks complete and would under-require.
  it.each([
    ['a payload that is not a list', '{"message":"Not Found"}'],
    ['a review rule with no ruleset id', JSON.stringify([pullRequestRule(undefined)])],
    ['a review rule with a non-integer ruleset id', JSON.stringify([pullRequestRule('101')])],
    ['a checks rule with no list', JSON.stringify([{ type: 'required_status_checks', ruleset_id: 101 }])],
    ['a checks rule with a non-string context', JSON.stringify([requiredChecksRule(['lint', 7])])],
    ['an empty stdout', ''],
  ])('fails the whole read for %s', async (_label, stdout) => {
    state.ghStdout = stdout;
    await expect(new GitHubImporter().resolveBranchRules('/repo', 'develop')).resolves.toBeNull();
  });

  it('returns null and never throws when gh fails, warning once per cause', async () => {
    const warn = vi.mocked(console.warn);
    state.ghError = Object.assign(new Error('Command failed: gh api repos/o/r/rules/branches/develop'), {
      stderr: 'gh: BRANCH-RULES-TEST-CAUSE (HTTP 502)\n',
    });
    const importer = new GitHubImporter();
    await expect(importer.resolveBranchRules('/repo', 'develop')).resolves.toBeNull();
    await expect(importer.resolveBranchRules('/repo', 'main')).resolves.toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('BRANCH-RULES-TEST-CAUSE');
  });

  it.each(['', '-oops'])('rejects base name %j before spawning anything', async (baseRefName) => {
    await expect(new GitHubImporter().resolveBranchRules('/repo', baseRefName)).resolves.toBeNull();
    expect(state.lastArgs).toEqual([]);
  });
});

describe('GitHubImporter.resolveRulesetBypass', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    state.whichResult = '/usr/bin/gh';
    state.ghError = null;
    state.lastArgs = [];
    state.lastCwd = undefined;
  });

  it.each(['always', 'pull_requests_only', 'exempt', 'never'])('reads %s off the single-ruleset endpoint', async (mode) => {
    state.ghStdout = JSON.stringify({ id: 101, current_user_can_bypass: mode });
    await expect(new GitHubImporter().resolveRulesetBypass('/repo', 101)).resolves.toEqual({ currentUserCanBypass: mode });
    expect(state.lastArgs).toEqual(['api', 'repos/{owner}/{repo}/rulesets/101']);
    expect(state.lastCwd).toBe('/repo');
  });

  it.each([
    ['null', '{"id":101,"current_user_can_bypass":null}'],
    ['an absent field, which is how the list endpoint answers', '{"id":101}'],
    ['a value this code does not know', '{"id":101,"current_user_can_bypass":"sometimes"}'],
  ])('answers no mode for %s', async (_label, stdout) => {
    state.ghStdout = stdout;
    await expect(new GitHubImporter().resolveRulesetBypass('/repo', 101)).resolves.toEqual({ currentUserCanBypass: null });
  });

  it('returns null and never throws when gh fails, warning once per cause', async () => {
    const warn = vi.mocked(console.warn);
    state.ghError = Object.assign(new Error('Command failed: gh api repos/o/r/rulesets/101'), {
      stderr: 'gh: RULESET-BYPASS-TEST-CAUSE (HTTP 404)\n',
    });
    const importer = new GitHubImporter();
    await expect(importer.resolveRulesetBypass('/repo', 101)).resolves.toBeNull();
    await expect(importer.resolveRulesetBypass('/repo', 202)).resolves.toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0][0]).toContain('RULESET-BYPASS-TEST-CAUSE');
  });

  it('replays a real organization ruleset answer: the viewer cannot bypass', async () => {
    state.ghStdout = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'github-ruleset-organization.json'), 'utf-8');
    await expect(new GitHubImporter().resolveRulesetBypass('/repo', 301)).resolves.toEqual({ currentUserCanBypass: 'never' });
  });

  it.each([0, -1, 1.5])('rejects ruleset id %s before spawning anything', async (rulesetId) => {
    await expect(new GitHubImporter().resolveRulesetBypass('/repo', rulesetId)).resolves.toBeNull();
    expect(state.lastArgs).toEqual([]);
  });
});

describe('GitHubImporter.resolvePRByCommit (REST normalization)', () => {
  beforeEach(() => {
    state.whichResult = '/usr/bin/gh';
    state.ghError = null;
  });

  it('queries the commits/{sha}/pulls endpoint and normalizes REST -> GhPrListItem', async () => {
    const sameRepo = { full_name: 'owner/repo' };
    state.ghStdout = JSON.stringify([
      { number: 1, html_url: 'u-merged', state: 'closed', draft: false, merged_at: '2026-02-01T00:00:00Z', merge_commit_sha: 'merge-sha-1', head: { ref: 'feat', repo: sameRepo }, base: { ref: 'main', repo: sameRepo }, updated_at: '2026-02-01T00:00:00Z' },
      { number: 2, html_url: 'u-open', state: 'open', draft: false, merged_at: null, head: { ref: 'feat', repo: sameRepo }, base: { ref: 'main', repo: sameRepo }, updated_at: '2026-01-01T00:00:00Z' },
      { number: 3, html_url: 'u-closed', state: 'closed', draft: false, merged_at: null, head: { ref: 'feat', repo: sameRepo }, base: { ref: 'main', repo: sameRepo }, updated_at: '2026-01-01T00:00:00Z' },
      { number: 4, html_url: 'u-draft', state: 'open', draft: true, merged_at: null, head: { ref: 'feat', repo: sameRepo }, base: { ref: 'main', repo: sameRepo }, updated_at: '2026-01-01T00:00:00Z' },
    ]);
    const importer = new GitHubImporter();
    const result = await importer.resolvePRByCommit('/repo', 'abc123');

    expect(state.lastArgs).toEqual(['api', 'repos/{owner}/{repo}/commits/abc123/pulls']);
    expect(result.map((item) => [item.number, item.state, item.isDraft])).toEqual([
      [1, 'MERGED', false],   // merged_at non-null -> MERGED even though REST state is 'closed'
      [2, 'OPEN', false],
      [3, 'CLOSED', false],
      [4, 'OPEN', true],      // draft preserved
    ]);
    expect(result[0].url).toBe('u-merged');
    expect(result[0].headRefName).toBe('feat');
    expect(result[0].mergeCommitOid).toBe('merge-sha-1');     // merge_commit_sha -> mergeCommitOid
    expect(result[1].mergeCommitOid).toBeUndefined();         // absent in raw -> undefined
    expect(result.every((item) => item.isCrossRepository === false)).toBe(true);
    expect(state.lastCwd).toBe('/repo');
    expect(state.lastOptions?.env?.GH_REPO).toBeUndefined();
    // The REST commit-pulls payload carries no mergeability, so the three raw
    // fields stay ABSENT (not empty strings): that absence is what tells the
    // connector "this tier cannot judge readiness" rather than "no verdict".
    for (const item of result) {
      expect(item).not.toHaveProperty('mergeable');
      expect(item).not.toHaveProperty('mergeStateStatus');
      expect(item).not.toHaveProperty('reviewDecision');
    }
  });

  it('names the repository with GH_REPO and --hostname, never --repo', async () => {
    state.ghStdout = JSON.stringify([]);
    const importer = new GitHubImporter();
    await importer.resolvePRByCommit('/empty/stand-in', 'abc123', NAMED_REPO);

    expect(state.lastArgs).toEqual(['api', '--hostname=github.com', 'repos/{owner}/{repo}/commits/abc123/pulls']);
    expect(state.lastCwd).toBeUndefined();
    expect(state.lastOptions?.env?.GH_REPO).toBe('github.com/owner/repo');
  });

  it('throws GhUnavailableError when gh cannot see a git repository', async () => {
    state.ghError = Object.assign(new Error('failed to run git'), {
      stderr: 'fatal: not a git repository (or any of the parent directories): .git\n',
    });
    const importer = new GitHubImporter();
    await expect(importer.resolvePRByCommit('/empty/stand-in', 'abc123')).rejects.toBeInstanceOf(GhUnavailableError);
  });

  it('throws GhUnavailableError on a gh usage error, not a clean miss', async () => {
    state.ghError = Object.assign(new Error('unknown flag: --repo'), {
      stderr: 'unknown flag: --repo\n\nUsage:  gh api <endpoint> [flags]\n',
    });
    const importer = new GitHubImporter();
    const failure = await importer.resolvePRByCommit('/repo', 'abc123').catch((error: Error) => error);
    expect(failure).toBeInstanceOf(GhUnavailableError);
    expect((failure as Error).message).toMatch(/rejected the command/i);
  });

  it('flags a fork PR as cross-repository when head and base repos differ', async () => {
    state.ghStdout = JSON.stringify([
      { number: 9, html_url: 'u-fork', state: 'open', draft: false, merged_at: null, head: { ref: 'feat', repo: { full_name: 'fork/repo' } }, base: { ref: 'main', repo: { full_name: 'owner/repo' } }, updated_at: '2026-01-01T00:00:00Z' },
    ]);
    const importer = new GitHubImporter();
    const result = await importer.resolvePRByCommit('/repo', 'abc123');
    expect(result[0].isCrossRepository).toBe(true);
  });

  // #1397: the head fields the connector maps come from `head.sha`, `head.repo.full_name`
  // and `maintainer_can_modify` on this tier, split into the owner and name `gh pr` gives.
  it('carries a fork PR\'s head commit, owner, name and maintainer edit switch', async () => {
    state.ghStdout = JSON.stringify([
      { number: 9, html_url: 'u-fork', state: 'open', draft: false, merged_at: null, maintainer_can_modify: false, head: { ref: 'feat', sha: 'abc123def456', repo: { full_name: 'fork/repo' } }, base: { ref: 'main', repo: { full_name: 'owner/repo' } }, updated_at: '2026-01-01T00:00:00Z' },
    ]);
    const importer = new GitHubImporter();
    const result = await importer.resolvePRByCommit('/repo', 'abc123');
    expect(result[0]).toMatchObject({
      headRefOid: 'abc123def456',
      headRepositoryOwner: { login: 'fork' },
      headRepository: { name: 'repo' },
      maintainerCanModify: false,
    });
  });

  it('classifies a transient gh failure (HTTP 5xx) as GhTransientError', async () => {
    state.ghError = new Error('HTTP 503: Service unavailable');
    const importer = new GitHubImporter();
    await expect(importer.resolvePRByCommit('/repo', 'abc123')).rejects.toBeInstanceOf(GhTransientError);
  });

  it('throws GhUnavailableError when gh is not installed', async () => {
    state.whichResult = new Error('not found');
    const importer = new GitHubImporter();
    await expect(importer.resolvePRByCommit('/repo', 'abc123')).rejects.toBeInstanceOf(GhUnavailableError);
  });
});

describe('connector resolveByNumber / resolveByCommit + error translation', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    gitRefs.containment.clear();
    gitRefs.isShaContainedInRef.mockClear();
    // Module-level and keyed by repo + base, which every `pr()` shares.
    resetBaseRuleCachesForTests();
    // Default: the required-checks read fails, so it never parses whatever
    // `state.ghStdout` an earlier test left behind. Under this default the
    // older rows here that name "a required context missing from the rollup"
    // and expect `blocked` describe a list that could not be read. With a
    // readable list the same PRs read `queued` (see the rows that stub it).
    vi.spyOn(GitHubImporter.prototype, 'resolveRequiredStatusChecks').mockResolvedValue(null);
    // Default: the ruleset reads fail, for the same reason. A viewer the probe
    // says cannot bypass reaches them on a branch with no classic rule.
    vi.spyOn(GitHubImporter.prototype, 'resolveBranchRules').mockResolvedValue(null);
    vi.spyOn(GitHubImporter.prototype, 'resolveRulesetBypass').mockResolvedValue(null);
  });

  it('resolveByNumber maps the gh item to a ResolvedPR', async () => {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(pr({ number: 42, state: 'MERGED' }));
    const result = await gitHubPRConnector.resolveByNumber!('/r', 42);
    expect(result).toMatchObject({ number: 42, state: 'merged' });
  });

  it('resolveByNumber keeps a fork (cross-repository) PR - an explicit number is unambiguous', async () => {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(
      pr({ number: 31, state: 'OPEN', isCrossRepository: true }),
    );
    const result = await gitHubPRConnector.resolveByNumber!('/r', 31);
    expect(result).toMatchObject({ number: 31, state: 'open' });
  });

  it('resolveByCommit disambiguates the associated PRs', async () => {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByCommit').mockResolvedValue([
      pr({ number: 1, state: 'MERGED', updatedAt: '2026-05-01T00:00:00Z' }),
      pr({ number: 2, state: 'OPEN', updatedAt: '2026-01-01T00:00:00Z' }),
    ]);
    const result = await gitHubPRConnector.resolveByCommit!('/r', 'sha');
    expect(result?.number).toBe(2); // prefers OPEN over merged
  });

  /**
   * The verdict is folded HERE, beside `mapState`, and never leaves the adapter
   * as a raw `mergeStateStatus`. The promise is "a Merge click would succeed",
   * read literally: UNSTABLE counts as ready because the button works with
   * failing non-required checks (required ones report BLOCKED), only a still
   * REQUIRED review downgrades a `ready` (CHANGES_REQUESTED without required
   * reviews leaves the button working, so it stays `ready`), and an
   * unrecognized status falls back to `mergeable`.
   */
  it.each([
    ['CLEAN', 'MERGEABLE', 'APPROVED', 'ready'],
    ['CLEAN', 'MERGEABLE', '', 'ready'],
    ['HAS_HOOKS', 'MERGEABLE', '', 'ready'],
    ['UNSTABLE', 'MERGEABLE', '', 'ready'],
    ['BLOCKED', 'MERGEABLE', 'APPROVED', 'blocked'],
    ['BEHIND', 'MERGEABLE', '', 'blocked'],
    ['DRAFT', 'MERGEABLE', '', 'blocked'],
    ['DIRTY', 'CONFLICTING', '', 'conflicting'],
    ['UNKNOWN', 'UNKNOWN', '', 'unknown'],
    ['CLEAN', 'MERGEABLE', 'REVIEW_REQUIRED', 'blocked'],
    ['UNSTABLE', 'MERGEABLE', 'REVIEW_REQUIRED', 'blocked'],
    ['CLEAN', 'MERGEABLE', 'CHANGES_REQUESTED', 'ready'],
    ['DIRTY', 'CONFLICTING', 'REVIEW_REQUIRED', 'conflicting'],
    ['SOMETHING_NEW', 'CONFLICTING', '', 'conflicting'],
    ['SOMETHING_NEW', 'MERGEABLE', '', 'unknown'],
    [undefined, 'CONFLICTING', '', 'conflicting'],
    [undefined, 'MERGEABLE', '', 'unknown'],
  ] as Array<[string | undefined, string, string, string]>)(
    'resolveByNumber folds mergeStateStatus=%s mergeable=%s reviewDecision=%s into %s',
    async (mergeStateStatus, mergeable, reviewDecision, expected) => {
      vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(
        pr({ number: 7, mergeStateStatus, mergeable, reviewDecision }),
      );
      const result = await gitHubPRConnector.resolveByNumber!('/r', 7);
      expect(result?.mergeReadiness).toBe(expected);
    },
  );

  /**
   * Real-shape fixture per the external-input-parser convention: every case in
   * the it.each table above stubs GitHubImporter.resolvePRByNumber directly, so
   * gh's actual `pr view --json` stdout is never JSON.parse'd here, and gh's
   * real rendering of a null review decision as an empty string is never
   * exercised. This drives a literal gh stdout string through the real
   * importer -> connector path, with no prototype spy.
   *
   * Only the first case proves the named revert target (deleting the BLOCKED
   * short-circuit in mapMergeReadiness, the `classifyRollup` /
   * `bypassClearsTheBlock` branch, falls through mapMergeStateStatus, which
   * maps no BLOCKED case, to `mapMergeable('MERGEABLE')` -> 'unknown', not
   * 'blocked'). The other two
   * guard adjacent behavior: the REVIEW_REQUIRED downgrade of an otherwise
   * clean/ready PR, and gh's '' rendering of "no review decision" read as
   * ready rather than as a truthy value.
   */
  it.each([
    [
      '{"baseRefName":"main","headRefName":"feat/readiness","isCrossRepository":false,"isDraft":false,"mergeStateStatus":"BLOCKED","mergeable":"MERGEABLE","number":42,"reviewDecision":"","state":"OPEN","updatedAt":"2026-09-04T16:54:23Z","url":"https://github.com/owner/repo/pull/42"}',
      'blocked',
    ],
    [
      '{"baseRefName":"main","headRefName":"feat/readiness","isCrossRepository":false,"isDraft":false,"mergeStateStatus":"CLEAN","mergeable":"MERGEABLE","number":43,"reviewDecision":"REVIEW_REQUIRED","state":"OPEN","updatedAt":"2026-09-04T16:54:23Z","url":"https://github.com/owner/repo/pull/43"}',
      'blocked',
    ],
    [
      '{"baseRefName":"main","headRefName":"feat/readiness","isCrossRepository":false,"isDraft":false,"mergeStateStatus":"CLEAN","mergeable":"MERGEABLE","number":44,"reviewDecision":"","state":"OPEN","updatedAt":"2026-09-04T16:54:23Z","url":"https://github.com/owner/repo/pull/44"}',
      'ready',
    ],
  ] as Array<[string, string]>)(
    'resolveByNumber parses literal gh stdout into mergeReadiness=%s',
    async (ghStdoutFixture, expectedReadiness) => {
      state.whichResult = '/usr/bin/gh';
      state.ghError = null;
      state.ghStdout = ghStdoutFixture;

      const result = await gitHubPRConnector.resolveByNumber!('/repo', 42);

      expect(result?.mergeReadiness).toBe(expectedReadiness);
      expect(result?.state).toBe('open');
    },
  );

  /** A `statusCheckRollup` entry as `gh` renders a GitHub Actions check run. */
  const checkRun = (status: string, conclusion: string | null = null, name = 'CI') => ({
    __typename: 'CheckRun', name, status, conclusion,
  });
  /** A legacy commit-status context entry. */
  const statusContext = (state: string, context = 'ci/legacy') => ({ __typename: 'StatusContext', context, state });

  /**
   * BLOCKED is the one `mergeStateStatus` the triple cannot split: a required
   * check still running, a required check that failed, and a review still
   * required all report it. The rollup splits the first from the others, and a
   * check in flight wins over a required review on purpose (the chip tracks CI
   * while it runs, then flips to `blocked` when only the review remains); a
   * failed check never yields to a running one. BEHIND takes the same branch,
   * because it is the value GitHub reports INSTEAD of BLOCKED once the base
   * moves. Every other state ignores the rollup: a CLEAN / UNSTABLE PR with
   * checks running is `ready`, because the Merge button works and the checks in
   * flight are therefore not required.
   */
  it.each([
    ['BLOCKED with no rollup key', 'BLOCKED', '', undefined, 'blocked'],
    ['BLOCKED with an empty rollup', 'BLOCKED', '', [], 'blocked'],
    ['BLOCKED with every check green', 'BLOCKED', '', [checkRun('COMPLETED', 'SUCCESS')], 'blocked'],
    ['BLOCKED with a check in progress', 'BLOCKED', '', [checkRun('COMPLETED', 'SUCCESS'), checkRun('IN_PROGRESS')], 'running'],
    ['BLOCKED with a queued check', 'BLOCKED', '', [checkRun('QUEUED')], 'queued'],
    ['BLOCKED with a pending check', 'BLOCKED', '', [checkRun('PENDING')], 'queued'],
    ['BLOCKED with a waiting check', 'BLOCKED', '', [checkRun('WAITING')], 'queued'],
    ['BLOCKED with a requested check', 'BLOCKED', '', [checkRun('REQUESTED')], 'queued'],
    ['BLOCKED with queued and in-progress checks', 'BLOCKED', '', [checkRun('QUEUED'), checkRun('IN_PROGRESS')], 'running'],
    ['BLOCKED with a pending status context', 'BLOCKED', '', [statusContext('PENDING')], 'queued'],
    ['BLOCKED with an expected status context', 'BLOCKED', '', [statusContext('EXPECTED')], 'queued'],
    ['BLOCKED with a failed check beside a running one', 'BLOCKED', '', [checkRun('COMPLETED', 'FAILURE'), checkRun('IN_PROGRESS')], 'failing'],
    ['BLOCKED with a timed-out check beside a queued one', 'BLOCKED', '', [checkRun('COMPLETED', 'TIMED_OUT'), checkRun('QUEUED')], 'failing'],
    ['BLOCKED with a cancelled check beside a running one', 'BLOCKED', '', [checkRun('COMPLETED', 'CANCELLED'), checkRun('IN_PROGRESS')], 'failing'],
    ['BLOCKED with an action-required check beside a running one', 'BLOCKED', '', [checkRun('COMPLETED', 'ACTION_REQUIRED'), checkRun('IN_PROGRESS')], 'failing'],
    ['BLOCKED with a startup-failed check beside a running one', 'BLOCKED', '', [checkRun('COMPLETED', 'STARTUP_FAILURE'), checkRun('IN_PROGRESS')], 'failing'],
    ['BLOCKED with an errored status context beside a running check', 'BLOCKED', '', [statusContext('ERROR'), checkRun('IN_PROGRESS')], 'failing'],
    ['BLOCKED with a failed status context beside a running check', 'BLOCKED', '', [statusContext('FAILURE'), checkRun('IN_PROGRESS')], 'failing'],
    ['BLOCKED with skipped and neutral checks beside a running one', 'BLOCKED', '', [checkRun('COMPLETED', 'SKIPPED'), checkRun('COMPLETED', 'NEUTRAL'), checkRun('IN_PROGRESS')], 'running'],
    ['BLOCKED by a required review with a check in progress', 'BLOCKED', 'REVIEW_REQUIRED', [checkRun('IN_PROGRESS')], 'running'],
    ['BLOCKED by a required review with a queued check', 'BLOCKED', 'REVIEW_REQUIRED', [checkRun('QUEUED')], 'queued'],
    ['BLOCKED by a required review with every check green', 'BLOCKED', 'REVIEW_REQUIRED', [checkRun('COMPLETED', 'SUCCESS')], 'blocked'],
    ['BLOCKED by a required review with a failed check running again', 'BLOCKED', 'REVIEW_REQUIRED', [checkRun('COMPLETED', 'FAILURE'), checkRun('IN_PROGRESS')], 'failing'],
    ['BLOCKED with an unrecognized check status', 'BLOCKED', '', [checkRun('SOMETHING_NEW')], 'blocked'],
    ['BLOCKED with an unrecognized conclusion', 'BLOCKED', '', [checkRun('COMPLETED', 'SOMETHING_NEW')], 'blocked'],
    ['CLEAN with a check in progress', 'CLEAN', '', [checkRun('IN_PROGRESS')], 'ready'],
    ['UNSTABLE with a queued check', 'UNSTABLE', '', [checkRun('QUEUED')], 'ready'],
    // UNSTABLE is a failing NON-required check. GitHub would merge it, but the
    // chip reads `failing` so the user can send the failure to the agent. With
    // every check green there is nothing to fix, so it stays `ready`.
    ['UNSTABLE with a failed non-required check and no required review', 'UNSTABLE', '', [checkRun('COMPLETED', 'SUCCESS'), checkRun('COMPLETED', 'FAILURE', 'Optional')], 'failing'],
    ['UNSTABLE with a failed non-required check and a required review', 'UNSTABLE', 'REVIEW_REQUIRED', [checkRun('COMPLETED', 'FAILURE', 'Optional')], 'failing'],
    ['UNSTABLE with a failed status context', 'UNSTABLE', '', [statusContext('FAILURE')], 'failing'],
    ['UNSTABLE with every check green', 'UNSTABLE', '', [checkRun('COMPLETED', 'SUCCESS'), checkRun('COMPLETED', 'SKIPPED', 'Docs')], 'ready'],
    ['CLEAN with a check in progress and a required review', 'CLEAN', 'REVIEW_REQUIRED', [checkRun('IN_PROGRESS')], 'blocked'],
    // BEHIND reads the rollup exactly as BLOCKED does, and this row is why:
    // GitHub reports BEHIND instead of BLOCKED once the base moves under an
    // otherwise identical PR, so a rollup branch that covered one and not the
    // other would flip the chip on a merge somebody else did. Unlike the fold
    // below, this is not gated on `bypassCountsAsReady`.
    ['BEHIND with a check in progress', 'BEHIND', '', [checkRun('IN_PROGRESS')], 'running'],
    ['BEHIND with a queued check', 'BEHIND', '', [checkRun('QUEUED')], 'queued'],
    ['BEHIND with every check green', 'BEHIND', '', [checkRun('COMPLETED', 'SUCCESS')], 'blocked'],
    ['BEHIND with a failed check beside a running one', 'BEHIND', '', [checkRun('COMPLETED', 'FAILURE'), checkRun('IN_PROGRESS')], 'failing'],
    ['DRAFT with a check in progress', 'DRAFT', '', [checkRun('IN_PROGRESS')], 'blocked'],
    ['DIRTY with a check in progress', 'DIRTY', '', [checkRun('IN_PROGRESS')], 'conflicting'],
    ['UNKNOWN with a check in progress', 'UNKNOWN', '', [checkRun('IN_PROGRESS')], 'unknown'],
  ] as Array<[string, string, string, unknown[] | undefined, string]>)(
    'resolveByNumber folds %s into %s',
    async (_label, mergeStateStatus, reviewDecision, statusCheckRollup, expected) => {
      vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(
        pr({
          number: 7,
          mergeStateStatus,
          mergeable: mergeStateStatus === 'DIRTY' ? 'CONFLICTING' : 'MERGEABLE',
          reviewDecision,
          ...(statusCheckRollup === undefined ? {} : { statusCheckRollup }),
        }),
      );
      const result = await gitHubPRConnector.resolveByNumber!('/r', 7);
      expect(result?.mergeReadiness).toBe(expected);
    },
  );

  /**
   * Observed live on a review-required repository: every check run COMPLETED
   * with SUCCESS, `mergeStateStatus` BLOCKED, `reviewDecision` REVIEW_REQUIRED.
   * The rollup shape is what `gh pr view --json statusCheckRollup` printed.
   */
  it('resolveByNumber parses a literal gh rollup with every check green into blocked', async () => {
    state.whichResult = '/usr/bin/gh';
    state.ghError = null;
    state.ghStdout = '{"baseRefName":"main","headRefName":"feat/readiness","isCrossRepository":false,"isDraft":false,'
      + '"mergeStateStatus":"BLOCKED","mergeable":"MERGEABLE","number":45,"reviewDecision":"REVIEW_REQUIRED","state":"OPEN",'
      + '"statusCheckRollup":[{"__typename":"CheckRun","completedAt":"2026-09-10T22:42:48Z","conclusion":"SUCCESS",'
      + '"detailsUrl":"https://github.com/owner/repo/actions/runs/1/job/2","name":"Lint, Typecheck, Build",'
      + '"startedAt":"2026-09-10T22:41:34Z","status":"COMPLETED","workflowName":"CI"},'
      + '{"__typename":"CheckRun","completedAt":"2026-09-10T22:43:28Z","conclusion":"SUCCESS",'
      + '"detailsUrl":"https://github.com/owner/repo/actions/runs/1/job/3","name":"Unit tests (Vitest)",'
      + '"startedAt":"2026-09-10T22:43:04Z","status":"COMPLETED","workflowName":"CI"}],'
      + '"updatedAt":"2026-09-10T22:57:32Z","url":"https://github.com/owner/repo/pull/45"}';
    const result = await gitHubPRConnector.resolveByNumber!('/repo', 45);
    expect(result?.mergeReadiness).toBe('blocked');
  });

  /**
   * The BEHIND shape, as `gh` printed it for a PR whose base moved after its
   * checks went green. Without a bypass answer it still reads `blocked`, so
   * this pins the parse rather than the fold: a viewer who cannot merge as
   * admin sees GitHub's own verdict for a stale base, unchanged.
   */
  it('resolveByNumber parses a literal gh BEHIND payload into blocked without a bypass', async () => {
    state.whichResult = '/usr/bin/gh';
    state.ghError = null;
    state.ghStdout = '{"baseRefName":"main","headRefName":"fix/push-notifier-stale-presence-delivery","isCrossRepository":false,"isDraft":false,'
      + '"mergeStateStatus":"BEHIND","mergeable":"MERGEABLE","number":47,"reviewDecision":"REVIEW_REQUIRED","state":"OPEN",'
      + '"statusCheckRollup":[{"__typename":"CheckRun","completedAt":"2026-09-13T18:12:03Z","conclusion":"SUCCESS",'
      + '"detailsUrl":"https://github.com/owner/repo/actions/runs/1/job/2","name":"Lint, Typecheck, Build",'
      + '"startedAt":"2026-09-13T18:10:41Z","status":"COMPLETED","workflowName":"CI"},'
      + '{"__typename":"CheckRun","completedAt":"2026-09-13T18:13:55Z","conclusion":"SUCCESS",'
      + '"detailsUrl":"https://github.com/owner/repo/actions/runs/1/job/3","name":"Unit tests (Vitest)",'
      + '"startedAt":"2026-09-13T18:12:20Z","status":"COMPLETED","workflowName":"CI"}],'
      + '"updatedAt":"2026-09-13T18:20:07Z","url":"https://github.com/owner/repo/pull/47"}';
    const result = await gitHubPRConnector.resolveByNumber!('/repo', 47);
    expect(result?.mergeReadiness).toBe('blocked');
    expect(result?.state).toBe('open');
  });

  /**
   * The same payload as above, differing only in the bypass answer: one
   * real-shape fixture pins both outcomes of the BEHIND branch, parse and
   * fold alike.
   */
  it('resolveByNumber folds the same literal gh BEHIND payload into ready under the bypass', async () => {
    state.whichResult = '/usr/bin/gh';
    state.ghError = null;
    state.ghStdout = '{"baseRefName":"main","headRefName":"fix/push-notifier-stale-presence-delivery","isCrossRepository":false,"isDraft":false,'
      + '"mergeStateStatus":"BEHIND","mergeable":"MERGEABLE","number":47,"reviewDecision":"REVIEW_REQUIRED","state":"OPEN",'
      + '"statusCheckRollup":[{"__typename":"CheckRun","completedAt":"2026-09-13T18:12:03Z","conclusion":"SUCCESS",'
      + '"detailsUrl":"https://github.com/owner/repo/actions/runs/1/job/2","name":"Lint, Typecheck, Build",'
      + '"startedAt":"2026-09-13T18:10:41Z","status":"COMPLETED","workflowName":"CI"},'
      + '{"__typename":"CheckRun","completedAt":"2026-09-13T18:13:55Z","conclusion":"SUCCESS",'
      + '"detailsUrl":"https://github.com/owner/repo/actions/runs/1/job/3","name":"Unit tests (Vitest)",'
      + '"startedAt":"2026-09-13T18:12:20Z","status":"COMPLETED","workflowName":"CI"}],'
      + '"updatedAt":"2026-09-13T18:20:07Z","url":"https://github.com/owner/repo/pull/47"}';
    const bypass = vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass').mockResolvedValue(
      canBypass(['Lint, Typecheck, Build', 'Unit tests (Vitest)']),
    );
    const result = await gitHubPRConnector.resolveByNumber!('/repo', 47, BYPASS_ON);
    expect(result?.mergeReadiness).toBe('ready');
    expect(bypass).toHaveBeenCalledTimes(1);
  });

  it('resolveByNumber parses a literal gh rollup with a check in progress into running', async () => {
    state.whichResult = '/usr/bin/gh';
    state.ghError = null;
    state.ghStdout = '{"baseRefName":"main","headRefName":"feat/readiness","isCrossRepository":false,"isDraft":false,'
      + '"mergeStateStatus":"BLOCKED","mergeable":"MERGEABLE","number":46,"reviewDecision":"REVIEW_REQUIRED","state":"OPEN",'
      + '"statusCheckRollup":[{"__typename":"CheckRun","completedAt":"2026-09-10T22:42:48Z","conclusion":"SUCCESS",'
      + '"detailsUrl":"https://github.com/owner/repo/actions/runs/1/job/2","name":"Lint, Typecheck, Build",'
      + '"startedAt":"2026-09-10T22:41:34Z","status":"COMPLETED","workflowName":"CI"},'
      + '{"__typename":"CheckRun","completedAt":null,"conclusion":null,'
      + '"detailsUrl":"https://github.com/owner/repo/actions/runs/1/job/3","name":"UI Test (1/11)",'
      + '"startedAt":"2026-09-10T22:43:04Z","status":"IN_PROGRESS","workflowName":"CI"}],'
      + '"updatedAt":"2026-09-10T22:57:32Z","url":"https://github.com/owner/repo/pull/46"}';
    const result = await gitHubPRConnector.resolveByNumber!('/repo', 46);
    expect(result?.mergeReadiness).toBe('running');
  });

  /**
   * The viewer's merge bypass, folded into `ready`. The board's Merge column
   * merges a green PR past its missing review with `gh pr merge --admin`, so
   * for a viewer who can do that the literal promise on a review-blocked green
   * PR is `ready`, not `blocked`. Every row below is red with the fold
   * reverted (the fold rows) or with its gate loosened (the `blocked` rows):
   * the failed-check row is the load-bearing one, because
   * `viewerCanMergeAsAdmin` is a capability that reads true on a red PR too,
   * observed live against a PR with a FAILURE check run.
   */
  const BYPASS_ON: PRResolveOptions = { bypassCountsAsReady: true };
  const green = [checkRun('COMPLETED', 'SUCCESS'), checkRun('COMPLETED', 'SKIPPED'), checkRun('COMPLETED', 'NEUTRAL'), statusContext('SUCCESS')];
  /**
   * What the probe answers. `requiredStatusCheckContexts` null is "no readable
   * rule" (an unprotected branch, or a repo on rulesets), where the fold falls
   * back to the rollup alone; a list is compared against the rollup's own
   * passing names, so a required context the rollup never carried refuses the
   * fold.
   */
  const canBypass = (requiredStatusCheckContexts: string[] | null = null) =>
    ({ viewerCanMergeAsAdmin: true, requiredStatusCheckContexts, branchHasNoClassicRule: false });
  // A viewer who cannot bypass and whose branch is under classic protection or
  // an unreadable payload, so the ruleset reads never run. `noClassicRule` is
  // the same viewer on a branch GitHub says has no classic rule.
  const cannotBypass = { viewerCanMergeAsAdmin: false, requiredStatusCheckContexts: null, branchHasNoClassicRule: false };
  const noClassicRule = { viewerCanMergeAsAdmin: false, requiredStatusCheckContexts: null, branchHasNoClassicRule: true };

  it.each([
    // [label, mergeStateStatus, reviewDecision, rollup, bypass answer, options, expected]
    ['BLOCKED by a required review with every check green', 'BLOCKED', 'REVIEW_REQUIRED', green, canBypass(), BYPASS_ON, 'ready'],
    ['the same PR with the option absent', 'BLOCKED', 'REVIEW_REQUIRED', green, canBypass(), undefined, 'blocked'],
    ['the same PR with the option off', 'BLOCKED', 'REVIEW_REQUIRED', green, canBypass(), { bypassCountsAsReady: false }, 'blocked'],
    ['the same PR when the viewer cannot bypass', 'BLOCKED', 'REVIEW_REQUIRED', green, cannotBypass, BYPASS_ON, 'blocked'],
    ['the same PR when the probe gave no answer', 'BLOCKED', 'REVIEW_REQUIRED', green, null, BYPASS_ON, 'blocked'],
    ['BLOCKED by a required review with a FAILED check, bypass or not', 'BLOCKED', 'REVIEW_REQUIRED', [checkRun('COMPLETED', 'FAILURE'), checkRun('COMPLETED', 'SUCCESS')], canBypass(), BYPASS_ON, 'failing'],
    ['BLOCKED by a required review with a failed status context', 'BLOCKED', 'REVIEW_REQUIRED', [statusContext('FAILURE'), checkRun('COMPLETED', 'SUCCESS')], canBypass(), BYPASS_ON, 'failing'],
    ['BLOCKED by a required review with an empty rollup (checks about to start)', 'BLOCKED', 'REVIEW_REQUIRED', [], canBypass(), BYPASS_ON, 'blocked'],
    ['BLOCKED by a required review with no rollup key', 'BLOCKED', 'REVIEW_REQUIRED', undefined, canBypass(), BYPASS_ON, 'blocked'],
    ['BLOCKED by a required review with a stale check beside green ones', 'BLOCKED', 'REVIEW_REQUIRED', [checkRun('COMPLETED', 'STALE'), checkRun('COMPLETED', 'SUCCESS')], canBypass(), BYPASS_ON, 'blocked'],
    ['BLOCKED by a required review with a completed check lacking a conclusion', 'BLOCKED', 'REVIEW_REQUIRED', [checkRun('COMPLETED', null)], canBypass(), BYPASS_ON, 'blocked'],
    ['BLOCKED by a required review with an unrecognized conclusion', 'BLOCKED', 'REVIEW_REQUIRED', [checkRun('COMPLETED', 'SOMETHING_NEW')], canBypass(), BYPASS_ON, 'blocked'],
    ['BLOCKED by a required review with an unrecognized status', 'BLOCKED', 'REVIEW_REQUIRED', [checkRun('SOMETHING_NEW')], canBypass(), BYPASS_ON, 'blocked'],
    ['BLOCKED by a required review with an unrecognized rollup entry', 'BLOCKED', 'REVIEW_REQUIRED', [{ __typename: 'SomethingNew' }], canBypass(), BYPASS_ON, 'blocked'],
    ['BLOCKED by a required review with a check in progress (in flight wins)', 'BLOCKED', 'REVIEW_REQUIRED', [checkRun('COMPLETED', 'SUCCESS'), checkRun('IN_PROGRESS')], canBypass(), BYPASS_ON, 'running'],
    ['BLOCKED by a required review with a queued check', 'BLOCKED', 'REVIEW_REQUIRED', [checkRun('QUEUED')], canBypass(), BYPASS_ON, 'queued'],
    ['BLOCKED with every check green and the review approved (something else blocks)', 'BLOCKED', 'APPROVED', green, canBypass(), BYPASS_ON, 'blocked'],
    ['BLOCKED with every check green and no review decision', 'BLOCKED', '', green, canBypass(), BYPASS_ON, 'blocked'],
    ['BLOCKED with every check green and changes requested', 'BLOCKED', 'CHANGES_REQUESTED', green, canBypass(), BYPASS_ON, 'blocked'],
    ['CLEAN with a required review and every check green', 'CLEAN', 'REVIEW_REQUIRED', green, canBypass(), BYPASS_ON, 'ready'],
    ['CLEAN with a required review and an empty rollup', 'CLEAN', 'REVIEW_REQUIRED', [], canBypass(), BYPASS_ON, 'blocked'],
    ['CLEAN with a required review when the viewer cannot bypass', 'CLEAN', 'REVIEW_REQUIRED', green, cannotBypass, BYPASS_ON, 'blocked'],
    ['UNSTABLE with a required review and a failed non-required check', 'UNSTABLE', 'REVIEW_REQUIRED', [checkRun('COMPLETED', 'FAILURE'), checkRun('COMPLETED', 'SUCCESS')], canBypass(), BYPASS_ON, 'failing'],
    // BEHIND folds exactly as BLOCKED does. It used to be excluded ("a stale
    // base never folds"), which made a green review-required PR read `ready`
    // until a sibling landed and `blocked` afterwards, with nothing about the
    // PR itself changing - GitHub reports one `mergeStateStatus` for a PR that
    // is behind AND review-blocked, and which one it names is decided by the
    // base moving. The rows under it are the same guards the BLOCKED fold
    // carries, so the widening stopped at these two states.
    ['BEHIND with a required review and every check green', 'BEHIND', 'REVIEW_REQUIRED', green, canBypass(), BYPASS_ON, 'ready'],
    ['the same BEHIND PR with the option off', 'BEHIND', 'REVIEW_REQUIRED', green, canBypass(), { bypassCountsAsReady: false }, 'blocked'],
    ['the same BEHIND PR when the viewer cannot bypass', 'BEHIND', 'REVIEW_REQUIRED', green, cannotBypass, BYPASS_ON, 'blocked'],
    ['BEHIND with a required review and a FAILED check, bypass or not', 'BEHIND', 'REVIEW_REQUIRED', [checkRun('COMPLETED', 'FAILURE'), checkRun('COMPLETED', 'SUCCESS')], canBypass(), BYPASS_ON, 'failing'],
    ['BEHIND with every check green and the review approved (something else blocks)', 'BEHIND', 'APPROVED', green, canBypass(), BYPASS_ON, 'blocked'],
    ['BEHIND with a required context missing from the rollup', 'BEHIND', 'REVIEW_REQUIRED', green, canBypass(['CI', 'Lint, Typecheck, Build']), BYPASS_ON, 'blocked'],
    // DRAFT and DIRTY are what BEHIND stopped being: a draft is the author's
    // own switch and a conflict is real, so no permission clears either.
    ['DRAFT with a required review and every check green', 'DRAFT', 'REVIEW_REQUIRED', green, canBypass(), BYPASS_ON, 'blocked'],
    ['DIRTY with a required review and every check green', 'DIRTY', 'REVIEW_REQUIRED', green, canBypass(), BYPASS_ON, 'conflicting'],
    // The required-context comparison. A `passing` rollup is "nothing here
    // failed", not "everything required ran": a check GitHub still EXPECTS is
    // absent from the rollup entirely, so the branch's own required list is
    // what decides.
    ['BLOCKED with every required context green', 'BLOCKED', 'REVIEW_REQUIRED', green, canBypass(['CI', 'ci/legacy']), BYPASS_ON, 'ready'],
    ['BLOCKED with a required context missing from the rollup', 'BLOCKED', 'REVIEW_REQUIRED', green, canBypass(['CI', 'Lint, Typecheck, Build']), BYPASS_ON, 'blocked'],
    // Every other "required context missing" row above names a CheckRun-shaped
    // context. `passingContextNames` reads `StatusContext.context` on a
    // separate branch from `CheckRun.name`, and until this row that branch was
    // only ever exercised as a context that IS satisfied ('ci/legacy' in the
    // all-green row above). Mirrors that row's shape (one satisfied, one
    // missing) but for a StatusContext-styled required name.
    ['BLOCKED with a required status-context name missing from the rollup', 'BLOCKED', 'REVIEW_REQUIRED', green, canBypass(['ci/legacy', 'ci/needs-secops-review']), BYPASS_ON, 'blocked'],
    ['BLOCKED with a protected branch that requires no checks', 'BLOCKED', 'REVIEW_REQUIRED', green, canBypass([]), BYPASS_ON, 'ready'],
    ['BLOCKED with no readable rule (rulesets or no protection)', 'BLOCKED', 'REVIEW_REQUIRED', green, canBypass(null), BYPASS_ON, 'ready'],
    ['CLEAN with a required context missing from the rollup', 'CLEAN', 'REVIEW_REQUIRED', green, canBypass(['cla']), BYPASS_ON, 'blocked'],
  ] as Array<[string, string, string, unknown[] | undefined, { viewerCanMergeAsAdmin: boolean; requiredStatusCheckContexts: string[] | null; branchHasNoClassicRule: boolean } | null, PRResolveOptions | undefined, string]>)(
    'resolveByNumber folds %s into %s',
    async (_label, mergeStateStatus, reviewDecision, statusCheckRollup, bypassAnswer, options, expected) => {
      vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(
        pr({
          number: 7,
          mergeStateStatus,
          mergeable: mergeStateStatus === 'DIRTY' ? 'CONFLICTING' : 'MERGEABLE',
          reviewDecision,
          ...(statusCheckRollup === undefined ? {} : { statusCheckRollup }),
        }),
      );
      vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass').mockResolvedValue(bypassAnswer);
      const result = await gitHubPRConnector.resolveByNumber!('/r', 7, options);
      expect(result?.mergeReadiness).toBe(expected);
    },
  );

  /**
   * The shape this repo produces on every PR it opens, and the reason the
   * required-context comparison exists. The CLA check runs in its own workflow
   * and finishes in seconds; CI's runs are created by a different workflow, so
   * for a moment the rollup holds ONE green check on a PR whose CI has not
   * started. `classifyRollup` calls that `passing` and cannot do better -
   * GitHub omits an expected-but-unreported required check from the rollup
   * entirely - so without the comparison this folds to `ready` with no CI run.
   *
   * With the branch's required list readable it is also not `blocked`: the
   * card read that for minutes on #479 while CI was only starting, and a
   * verdict that is not in flight never starts the linker's 30 s re-poll. It
   * reads `queued`. Without the list (the read failed, or rulesets) it keeps
   * GitHub's own `blocked`, and neither ever folds.
   */
  const REQUIRED = ['cla', 'Unit tests (Vitest)', 'UI tests (Playwright)', 'E2E tests (Electron)', 'Lint, Typecheck, Build'];
  const claOnly = () => pr({
    number: 395,
    mergeStateStatus: 'BLOCKED',
    mergeable: 'MERGEABLE',
    reviewDecision: 'REVIEW_REQUIRED',
    statusCheckRollup: [checkRun('COMPLETED', 'SUCCESS', 'cla')],
  });

  it('never folds a PR whose CLA check is green while CI has not created its runs', async () => {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(claOnly());
    vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass').mockResolvedValue(canBypass(REQUIRED));
    vi.spyOn(GitHubImporter.prototype, 'resolveRequiredStatusChecks').mockResolvedValue({ contexts: REQUIRED });
    const result = await gitHubPRConnector.resolveByNumber!('/r', 395, BYPASS_ON);
    expect(result?.mergeReadiness).toBe('queued');
  });

  it('keeps GitHub\'s blocked for that PR when the required list cannot be read', async () => {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(claOnly());
    vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass').mockResolvedValue(canBypass(REQUIRED));
    vi.spyOn(GitHubImporter.prototype, 'resolveRequiredStatusChecks').mockResolvedValue(null);
    const result = await gitHubPRConnector.resolveByNumber!('/r', 395, BYPASS_ON);
    expect(result?.mergeReadiness).toBe('blocked');
  });

  /**
   * A ruleset whose bypass actors are named users answers
   * `viewerCanMergeAsAdmin` false while GitHub's own page offers them the bypass
   * merge, measured on a BLOCKED + REVIEW_REQUIRED PR with every check green.
   * The viewer here is always that one: the probe says no and the branch has no
   * classic rule, so only the ruleset reads can clear the block.
   */
  describe('the ruleset bypass', () => {
    const REVIEW_RULESET = 101;
    const OTHER_REVIEW_RULESET = 202;
    const blockedByReview = (overrides: Record<string, unknown> = {}) => pr({
      number: 900,
      mergeStateStatus: 'BLOCKED',
      mergeable: 'MERGEABLE',
      reviewDecision: 'REVIEW_REQUIRED',
      statusCheckRollup: green,
      ...overrides,
    });
    const stubResolve = (item: GhPrListItem) => {
      vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(item);
      vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass').mockResolvedValue(noClassicRule);
    };
    // `mergeBlockingRulesetIds` is a superset of the review rulesets, so it
    // defaults to them and a test names a wider set when it needs one.
    const stubRules = (
      pullRequestRulesetIds: number[] = [REVIEW_RULESET],
      requiredStatusCheckContexts: string[] = [],
      mergeBlockingRulesetIds: number[] = pullRequestRulesetIds,
    ) => vi.spyOn(GitHubImporter.prototype, 'resolveBranchRules')
      .mockResolvedValue({ pullRequestRulesetIds, mergeBlockingRulesetIds, requiredStatusCheckContexts });
    const stubBypassModes = (modes: Record<number, GhRulesetBypassMode | null>) =>
      vi.spyOn(GitHubImporter.prototype, 'resolveRulesetBypass')
        .mockImplementation(async (_cwd, rulesetId) => ({ currentUserCanBypass: modes[rulesetId] ?? null }));

    it.each<GhRulesetBypassMode>(['always', 'pull_requests_only', 'exempt'])(
      'folds a review-blocked green PR to ready when the ruleset answers %s',
      async (mode) => {
        stubResolve(blockedByReview());
        stubRules();
        stubBypassModes({ [REVIEW_RULESET]: mode });
        const result = await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
        expect(result?.mergeReadiness).toBe('ready');
      },
    );

    it('folds BEHIND the same way, as a sibling landing must not flip the chip', async () => {
      stubResolve(blockedByReview({ mergeStateStatus: 'BEHIND' }));
      stubRules();
      stubBypassModes({ [REVIEW_RULESET]: 'pull_requests_only' });
      const result = await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      expect(result?.mergeReadiness).toBe('ready');
    });

    it.each<[string, GhRulesetBypassMode | null]>([
      ['never', 'never'],
      ['null', null],
    ])('keeps blocked when the ruleset answers %s', async (_label, mode) => {
      stubResolve(blockedByReview());
      stubRules();
      stubBypassModes({ [REVIEW_RULESET]: mode });
      const result = await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      expect(result?.mergeReadiness).toBe('blocked');
    });

    it('keeps blocked when one of two review rulesets cannot be bypassed', async () => {
      stubResolve(blockedByReview());
      stubRules([REVIEW_RULESET, OTHER_REVIEW_RULESET]);
      stubBypassModes({ [REVIEW_RULESET]: 'always', [OTHER_REVIEW_RULESET]: 'never' });
      const result = await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      expect(result?.mergeReadiness).toBe('blocked');
    });

    it('keeps blocked with no review ruleset on the branch, spending no ruleset call', async () => {
      stubResolve(blockedByReview());
      stubRules([]);
      const rulesetRead = stubBypassModes({});
      const result = await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      expect(result?.mergeReadiness).toBe('blocked');
      expect(rulesetRead).not.toHaveBeenCalled();
    });

    it('keeps blocked when a ruleset read fails', async () => {
      stubResolve(blockedByReview());
      stubRules();
      vi.spyOn(GitHubImporter.prototype, 'resolveRulesetBypass').mockResolvedValue(null);
      const result = await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      expect(result?.mergeReadiness).toBe('blocked');
    });

    it('keeps blocked when the branch rules cannot be read', async () => {
      stubResolve(blockedByReview());
      vi.spyOn(GitHubImporter.prototype, 'resolveBranchRules').mockResolvedValue(null);
      const rulesetRead = stubBypassModes({ [REVIEW_RULESET]: 'always' });
      const result = await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      expect(result?.mergeReadiness).toBe('blocked');
      expect(rulesetRead).not.toHaveBeenCalled();
    });

    // A bypassable ruleset does not lift a review classic protection also
    // requires, and the classic rule is the only thing that says so here.
    it('keeps blocked beside a classic rule, spending no ruleset call', async () => {
      vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(blockedByReview());
      vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass').mockResolvedValue(
        { viewerCanMergeAsAdmin: false, requiredStatusCheckContexts: [], branchHasNoClassicRule: false },
      );
      const rulesRead = stubRules();
      const rulesetRead = stubBypassModes({ [REVIEW_RULESET]: 'always' });
      const result = await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      expect(result?.mergeReadiness).toBe('blocked');
      expect(rulesRead).not.toHaveBeenCalled();
      expect(rulesetRead).not.toHaveBeenCalled();
    });

    it('spends no ruleset call when viewerCanMergeAsAdmin already says yes', async () => {
      vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(blockedByReview());
      vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass').mockResolvedValue(canBypass());
      const rulesRead = stubRules();
      const result = await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      expect(result?.mergeReadiness).toBe('ready');
      expect(rulesRead).not.toHaveBeenCalled();
    });

    /**
     * The reason the fold reads the rulesets' own required list. A ruleset repo
     * has no classic list, so the rollup alone would call this `passing` while
     * a slower workflow has not created its runs. Red if the fold falls back to
     * the rollup alone.
     */
    it('keeps blocked while a context a ruleset requires is missing from the rollup', async () => {
      stubResolve(blockedByReview());
      stubRules([REVIEW_RULESET], ['CI', 'a-slower-workflow']);
      stubBypassModes({ [REVIEW_RULESET]: 'always' });
      const result = await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      expect(result?.mergeReadiness).toBe('blocked');
    });

    it('folds once every context the rulesets require has reported green', async () => {
      stubResolve(blockedByReview());
      stubRules([REVIEW_RULESET], ['CI', 'ci/legacy']);
      stubBypassModes({ [REVIEW_RULESET]: 'always' });
      const result = await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      expect(result?.mergeReadiness).toBe('ready');
    });

    it('never folds past a failed check, and spends no probe on it', async () => {
      stubResolve(blockedByReview({ statusCheckRollup: [checkRun('COMPLETED', 'FAILURE')] }));
      const probe = vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass');
      const rulesRead = stubRules();
      stubBypassModes({ [REVIEW_RULESET]: 'always' });
      const result = await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      expect(result?.mergeReadiness).toBe('failing');
      expect(probe).not.toHaveBeenCalled();
      expect(rulesRead).not.toHaveBeenCalled();
    });

    it('never folds past a changes-requested review, and spends no probe on it', async () => {
      stubResolve(blockedByReview({ reviewDecision: 'CHANGES_REQUESTED' }));
      const probe = vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass');
      const rulesRead = stubRules();
      stubBypassModes({ [REVIEW_RULESET]: 'always' });
      const result = await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      expect(result?.mergeReadiness).toBe('blocked');
      expect(probe).not.toHaveBeenCalled();
      expect(rulesRead).not.toHaveBeenCalled();
    });

    it('with the option off keeps blocked and spends no ruleset call', async () => {
      stubResolve(blockedByReview());
      const rulesRead = stubRules();
      const rulesetRead = stubBypassModes({ [REVIEW_RULESET]: 'always' });
      const result = await gitHubPRConnector.resolveByNumber!('/r', 900, { bypassCountsAsReady: false });
      expect(result?.mergeReadiness).toBe('blocked');
      expect(rulesRead).not.toHaveBeenCalled();
      expect(rulesetRead).not.toHaveBeenCalled();
    });

    it('asks once per base while the answer is fresh', async () => {
      stubResolve(blockedByReview());
      const rulesRead = stubRules();
      const rulesetRead = stubBypassModes({ [REVIEW_RULESET]: 'always' });
      await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      const second = await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      expect(second?.mergeReadiness).toBe('ready');
      expect(rulesRead).toHaveBeenCalledTimes(1);
      expect(rulesetRead).toHaveBeenCalledTimes(1);
    });

    it('remembers a no as well, on an answer that read cleanly', async () => {
      stubResolve(blockedByReview());
      const rulesRead = stubRules();
      stubBypassModes({ [REVIEW_RULESET]: 'never' });
      await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      expect(rulesRead).toHaveBeenCalledTimes(1);
    });

    // A failed read is shared for two minutes (one sweep), so every PR on the
    // base reuses it instead of each spending its own read; then it asks again.
    it('shares a failed read while it is fresh, then asks again once two minutes have passed', async () => {
      vi.useFakeTimers();
      try {
        stubResolve(blockedByReview());
        const rulesRead = stubRules();
        const rulesetRead = vi.spyOn(GitHubImporter.prototype, 'resolveRulesetBypass').mockResolvedValueOnce(null);
        rulesetRead.mockResolvedValue({ currentUserCanBypass: 'always' });
        const first = await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
        expect(first?.mergeReadiness).toBe('blocked');

        vi.advanceTimersByTime(2 * 60_000 - 1);
        const second = await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
        expect(second?.mergeReadiness).toBe('blocked');
        expect(rulesRead).toHaveBeenCalledTimes(1);

        vi.advanceTimersByTime(1);
        const third = await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
        expect(third?.mergeReadiness).toBe('ready');
        expect(rulesRead).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    it('remembers an unreadable branch-rules answer for the same two minutes', async () => {
      vi.useFakeTimers();
      try {
        stubResolve(blockedByReview());
        const rulesRead = vi.spyOn(GitHubImporter.prototype, 'resolveBranchRules').mockResolvedValue(null);
        await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
        await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
        expect(rulesRead).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(2 * 60_000);
        await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
        expect(rulesRead).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    // The first ruleset says yes and the second read fails: the answer must be
    // blocked (canBypass not left true by the first), and remembered as a failure.
    it('keeps blocked when a later ruleset read fails after an earlier one said yes, and remembers it', async () => {
      vi.useFakeTimers();
      try {
        stubResolve(blockedByReview());
        const rulesRead = stubRules([REVIEW_RULESET, OTHER_REVIEW_RULESET]);
        const rulesetRead = vi.spyOn(GitHubImporter.prototype, 'resolveRulesetBypass')
          .mockImplementation(async (_cwd, rulesetId) =>
            (rulesetId === REVIEW_RULESET ? { currentUserCanBypass: 'always' } : null));
        const first = await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
        expect(first?.mergeReadiness).toBe('blocked');
        expect(rulesetRead.mock.calls.map(([, rulesetId]) => rulesetId)).toEqual([REVIEW_RULESET, OTHER_REVIEW_RULESET]);

        const second = await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
        expect(second?.mergeReadiness).toBe('blocked');
        expect(rulesRead).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(2 * 60_000);
        await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
        expect(rulesRead).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    // A clean answer, bypassable or not, is the long-lived one.
    it('reuses a clean answer until it is ten minutes old, then reads again', async () => {
      vi.useFakeTimers();
      try {
        stubResolve(blockedByReview());
        const rulesRead = stubRules();
        stubBypassModes({ [REVIEW_RULESET]: 'always' });
        await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
        vi.advanceTimersByTime(10 * 60_000 - 1);
        await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
        expect(rulesRead).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(1);
        await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
        expect(rulesRead).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    // Bounded at 32 entries, oldest inserted evicted first.
    it('evicts the oldest-inserted base once 33 distinct bases have been read', async () => {
      const byNumber = vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber');
      vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass').mockResolvedValue(noClassicRule);
      const rulesRead = stubRules();
      stubBypassModes({ [REVIEW_RULESET]: 'always' });
      const totalDistinctBases = 33;
      for (let baseIndex = 0; baseIndex < totalDistinctBases; baseIndex += 1) {
        byNumber.mockResolvedValue(blockedByReview({ baseRefName: `base-${baseIndex}` }));
        await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      }
      expect(rulesRead).toHaveBeenCalledTimes(totalDistinctBases);

      byNumber.mockResolvedValue(blockedByReview({ baseRefName: `base-${totalDistinctBases - 1}` }));
      await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      expect(rulesRead).toHaveBeenCalledTimes(totalDistinctBases);

      byNumber.mockResolvedValue(blockedByReview({ baseRefName: 'base-0' }));
      await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      expect(rulesRead).toHaveBeenCalledTimes(totalDistinctBases + 1);
    });

    // A full cache plus one expired entry: refreshing that entry must replace
    // it in place, not count it against the bound and push out an unrelated
    // (oldest) base whose answer is still fresh. The failed read also expires
    // on its own two-minute clock while the clean answers beside it survive.
    it('refreshing an expired failed-read base does not evict an unrelated fresh base from a full cache', async () => {
      vi.useFakeTimers();
      try {
        const byNumber = vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber');
        vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass').mockResolvedValue(noClassicRule);
        stubBypassModes({ [REVIEW_RULESET]: 'always' });
        const failingBases = new Set<string>(['base-5']);
        const rulesRead = vi.spyOn(GitHubImporter.prototype, 'resolveBranchRules')
          .mockImplementation(async (_cwd, baseRefName) => (failingBases.has(baseRefName)
            ? null
            : { pullRequestRulesetIds: [REVIEW_RULESET], mergeBlockingRulesetIds: [REVIEW_RULESET], requiredStatusCheckContexts: [] }));
        const resolveBase = async (baseIndex: number) => {
          byNumber.mockResolvedValue(blockedByReview({ baseRefName: `base-${baseIndex}` }));
          return gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
        };
        const fullCacheSize = 32;
        for (let baseIndex = 0; baseIndex < fullCacheSize; baseIndex += 1) await resolveBase(baseIndex);
        expect(rulesRead).toHaveBeenCalledTimes(fullCacheSize);

        // Two minutes on: only the failed read has expired.
        vi.advanceTimersByTime(2 * 60_000);
        failingBases.clear();
        const refreshed = await resolveBase(5);
        expect(refreshed?.mergeReadiness).toBe('ready');
        expect(rulesRead).toHaveBeenCalledTimes(fullCacheSize + 1);

        // The oldest base and the newest one are both still served from cache.
        await resolveBase(0);
        await resolveBase(fullCacheSize - 1);
        expect(rulesRead).toHaveBeenCalledTimes(fullCacheSize + 1);
      } finally {
        vi.useRealTimers();
      }
    });

    // Both entry points reach the ruleset path and share one per-base answer.
    it('resolveForBranch folds through the ruleset path and shares the answer with resolveByNumber', async () => {
      vi.spyOn(GitHubImporter.prototype, 'resolvePRByBranch').mockResolvedValue([blockedByReview({ state: 'OPEN' })]);
      vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(blockedByReview());
      vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass').mockResolvedValue(noClassicRule);
      const rulesRead = stubRules();
      const rulesetRead = stubBypassModes({ [REVIEW_RULESET]: 'always' });
      const byBranch = await gitHubPRConnector.resolveForBranch!('/r', 'feat', 'main', BYPASS_ON);
      expect(byBranch?.mergeReadiness).toBe('ready');
      const byNumber = await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      expect(byNumber?.mergeReadiness).toBe('ready');
      expect(rulesRead).toHaveBeenCalledTimes(1);
      expect(rulesetRead).toHaveBeenCalledTimes(1);
    });

    it('shares one read between a repo checkout and a task worktree of the same repo and base', async () => {
      stubResolve(blockedByReview());
      const rulesRead = stubRules();
      stubBypassModes({ [REVIEW_RULESET]: 'always' });
      await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      await gitHubPRConnector.resolveByNumber!('/r/.kangentic/worktrees/x', 900, BYPASS_ON);
      expect(rulesRead).toHaveBeenCalledTimes(1);
    });

    it('reads again for a different repo with the same base branch', async () => {
      const byNumber = vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber');
      vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass').mockResolvedValue(noClassicRule);
      const rulesRead = stubRules();
      stubBypassModes({ [REVIEW_RULESET]: 'always' });
      byNumber.mockResolvedValue(blockedByReview({ url: 'https://github.com/acme/widgets/pull/900' }));
      await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      byNumber.mockResolvedValue(blockedByReview({ url: 'https://github.com/acme/gadgets/pull/900' }));
      await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      expect(rulesRead).toHaveBeenCalledTimes(2);
    });

    describe('rulesets that block a merge without a review rule', () => {
      it('keeps blocked when another blocking ruleset cannot be bypassed', async () => {
        stubResolve(blockedByReview());
        stubRules([REVIEW_RULESET], [], [REVIEW_RULESET, OTHER_REVIEW_RULESET]);
        const rulesetRead = stubBypassModes({ [REVIEW_RULESET]: 'always', [OTHER_REVIEW_RULESET]: 'never' });
        const result = await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
        expect(result?.mergeReadiness).toBe('blocked');
        expect(rulesetRead.mock.calls.map(([, rulesetId]) => rulesetId)).toEqual([REVIEW_RULESET, OTHER_REVIEW_RULESET]);
      });

      it('folds to ready when every blocking ruleset can be bypassed', async () => {
        stubResolve(blockedByReview());
        stubRules([REVIEW_RULESET], [], [REVIEW_RULESET, OTHER_REVIEW_RULESET]);
        stubBypassModes({ [REVIEW_RULESET]: 'always', [OTHER_REVIEW_RULESET]: 'always' });
        const result = await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
        expect(result?.mergeReadiness).toBe('ready');
      });

      it('keeps blocked with no pull_request ruleset, spending no ruleset call', async () => {
        stubResolve(blockedByReview());
        stubRules([], [], [OTHER_REVIEW_RULESET]);
        const rulesetRead = stubBypassModes({ [OTHER_REVIEW_RULESET]: 'always' });
        const result = await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
        expect(result?.mergeReadiness).toBe('blocked');
        expect(rulesetRead).not.toHaveBeenCalled();
      });
    });

    // The probe could not read the rule at all (requiredStatusCheckContexts
    // null) but GitHub did not say the branch has none. That must not read as
    // "no classic rule", or a classic review would be waved through.
    it('keeps blocked on an unreadable classic payload, spending no ruleset read', async () => {
      vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(blockedByReview());
      vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass').mockResolvedValue(
        { viewerCanMergeAsAdmin: false, requiredStatusCheckContexts: null, branchHasNoClassicRule: false },
      );
      const rulesRead = stubRules();
      const rulesetRead = stubBypassModes({ [REVIEW_RULESET]: 'always' });
      const result = await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      expect(result?.mergeReadiness).toBe('blocked');
      expect(rulesRead).not.toHaveBeenCalled();
      expect(rulesetRead).not.toHaveBeenCalled();
    });

    // Reached through the real client guard: only the probe and the PR are
    // stubbed, and the rules answer would fold to ready if the client ever
    // spawned `gh` for an empty branch name.
    it('keeps blocked for an empty base branch name without running gh for the rules', async () => {
      vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(blockedByReview({ baseRefName: '' }));
      vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass').mockResolvedValue(noClassicRule);
      vi.spyOn(GitHubImporter.prototype, 'resolveBranchRules').mockRestore();
      stubBypassModes({ [REVIEW_RULESET]: 'always' });
      state.whichResult = '/usr/bin/gh';
      state.ghError = null;
      state.lastArgs = [];
      state.ghStdout = JSON.stringify([{ type: 'pull_request', ruleset_id: REVIEW_RULESET }]);
      const result = await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      expect(result?.mergeReadiness).toBe('blocked');
      expect(state.lastArgs).toEqual([]);
    });

    it('keeps one answer per base branch', async () => {
      const byNumber = vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber');
      vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass').mockResolvedValue(noClassicRule);
      const rulesRead = stubRules();
      stubBypassModes({ [REVIEW_RULESET]: 'always' });
      byNumber.mockResolvedValue(blockedByReview({ baseRefName: 'develop' }));
      await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      byNumber.mockResolvedValue(blockedByReview({ baseRefName: 'release/1.0' }));
      await gitHubPRConnector.resolveByNumber!('/r', 900, BYPASS_ON);
      expect(rulesRead.mock.calls.map(([, baseRefName]) => baseRefName)).toEqual(['develop', 'release/1.0']);
    });
  });

  it.each([
    // [label, mergeStateStatus, reviewDecision, rollup, required-checks answer, expected]
    ['BLOCKED with CI not started (CLA only)', 'BLOCKED', '', [checkRun('COMPLETED', 'SUCCESS', 'cla')], { contexts: REQUIRED }, 'queued'],
    ['BEHIND with CI not started (CLA only)', 'BEHIND', 'REVIEW_REQUIRED', [checkRun('COMPLETED', 'SUCCESS', 'cla')], { contexts: REQUIRED }, 'queued'],
    ['BLOCKED with an empty rollup', 'BLOCKED', '', [], { contexts: REQUIRED }, 'queued'],
    ['BLOCKED with no rollup key', 'BLOCKED', '', undefined, { contexts: REQUIRED }, 'queued'],
    ['BLOCKED with a required status context not reported', 'BLOCKED', '', [checkRun('COMPLETED', 'SUCCESS', 'cla')], { contexts: ['cla', 'ci/legacy'] }, 'queued'],
    // The join reads BOTH rollup entry shapes: a legacy commit-status context
    // (`StatusContext`, keyed by `.context`) counts as present exactly like a
    // `CheckRun` (keyed by `.name`) does. Without the `StatusContext` arm this
    // required context would read as missing and the row would flip to `queued`.
    ['BLOCKED with a required status context reported', 'BLOCKED', '', [checkRun('COMPLETED', 'SUCCESS', 'cla'), statusContext('SUCCESS', 'ci/legacy')], { contexts: ['cla', 'ci/legacy'] }, 'blocked'],
    ['BLOCKED with a required check present but stale', 'BLOCKED', '', [checkRun('COMPLETED', 'STALE', 'cla')], { contexts: ['cla'] }, 'blocked'],
    ['BLOCKED with every required check present and green', 'BLOCKED', '', REQUIRED.map((name) => checkRun('COMPLETED', 'SUCCESS', name)), { contexts: REQUIRED }, 'blocked'],
    ['BLOCKED with a failed check and a required one missing', 'BLOCKED', '', [checkRun('COMPLETED', 'FAILURE', 'cla')], { contexts: REQUIRED }, 'failing'],
    ['BLOCKED with no readable rule', 'BLOCKED', '', [checkRun('COMPLETED', 'SUCCESS', 'cla')], { contexts: null }, 'blocked'],
    ['BLOCKED on a branch that requires no checks', 'BLOCKED', '', [checkRun('COMPLETED', 'SUCCESS', 'cla')], { contexts: [] }, 'blocked'],
    ['BLOCKED when the read failed', 'BLOCKED', '', [checkRun('COMPLETED', 'SUCCESS', 'cla')], null, 'blocked'],
    // Outside the BLOCKED / BEHIND branch the list is never consulted.
    ['CLEAN with a required review and a required check missing', 'CLEAN', 'REVIEW_REQUIRED', [checkRun('COMPLETED', 'SUCCESS', 'cla')], { contexts: REQUIRED }, 'blocked'],
  ] as Array<[string, string, string, unknown[] | undefined, { contexts: string[] | null } | null, string]>)(
    'resolveByNumber reads %s by the required list',
    async (_label, mergeStateStatus, reviewDecision, statusCheckRollup, requiredAnswer, expected) => {
      vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(
        pr({
          number: 7,
          mergeStateStatus,
          mergeable: 'MERGEABLE',
          reviewDecision,
          ...(statusCheckRollup === undefined ? {} : { statusCheckRollup }),
        }),
      );
      vi.spyOn(GitHubImporter.prototype, 'resolveRequiredStatusChecks').mockResolvedValue(requiredAnswer);
      const result = await gitHubPRConnector.resolveByNumber!('/r', 7);
      expect(result?.mergeReadiness).toBe(expected);
    },
  );

  it.each([
    ['the PR is a draft', pr({ number: 7, isDraft: true, mergeStateStatus: 'BLOCKED', mergeable: 'MERGEABLE', statusCheckRollup: [] })],
    ['the PR is merged', pr({ number: 7, state: 'MERGED', mergeStateStatus: 'BLOCKED', mergeable: 'MERGEABLE', statusCheckRollup: [] })],
    ['a check is running', pr({ number: 7, mergeStateStatus: 'BLOCKED', mergeable: 'MERGEABLE', statusCheckRollup: [checkRun('IN_PROGRESS')] })],
    ['a check is queued', pr({ number: 7, mergeStateStatus: 'BLOCKED', mergeable: 'MERGEABLE', statusCheckRollup: [checkRun('QUEUED')] })],
    ['a check failed', pr({ number: 7, mergeStateStatus: 'BLOCKED', mergeable: 'MERGEABLE', statusCheckRollup: [checkRun('COMPLETED', 'FAILURE')] })],
    ['the PR is clean', pr({ number: 7, mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE', statusCheckRollup: [] })],
    ['the branch conflicts', pr({ number: 7, mergeStateStatus: 'DIRTY', mergeable: 'CONFLICTING', statusCheckRollup: [] })],
    ['the item carries no mergeability', pr({ number: 7 })],
  ] as Array<[string, GhPrListItem]>)('never reads the required checks when %s', async (_label, item) => {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(item);
    const read = vi.spyOn(GitHubImporter.prototype, 'resolveRequiredStatusChecks').mockResolvedValue({ contexts: REQUIRED });
    await gitHubPRConnector.resolveByNumber!('/r', 7);
    expect(read).not.toHaveBeenCalled();
  });

  it('resolveByCommit never reads the required checks', async () => {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByCommit').mockResolvedValue([
      pr({ number: 2, mergeStateStatus: 'BLOCKED', mergeable: 'MERGEABLE', statusCheckRollup: [] }),
    ]);
    const read = vi.spyOn(GitHubImporter.prototype, 'resolveRequiredStatusChecks').mockResolvedValue({ contexts: REQUIRED });
    await gitHubPRConnector.resolveByCommit!('/r', 'sha');
    expect(read).not.toHaveBeenCalled();
  });

  describe('the required-checks cache', () => {
    const settled = (number: number, baseRefName = 'main') => pr({
      number,
      url: `https://github.com/owner/repo/pull/${number}`,
      baseRefName,
      mergeStateStatus: 'BLOCKED',
      mergeable: 'MERGEABLE',
      statusCheckRollup: [checkRun('COMPLETED', 'SUCCESS', 'cla')],
    });

    it('reads once per repo and base, shared across PRs and across cwds', async () => {
      const byNumber = vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber');
      const read = vi.spyOn(GitHubImporter.prototype, 'resolveRequiredStatusChecks').mockResolvedValue({ contexts: REQUIRED });
      byNumber.mockResolvedValue(settled(7));
      await gitHubPRConnector.resolveByNumber!('/repo', 7);
      byNumber.mockResolvedValue(settled(8));
      const second = await gitHubPRConnector.resolveByNumber!('/worktrees/other-task', 8);
      expect(second?.mergeReadiness).toBe('queued');
      expect(read).toHaveBeenCalledTimes(1);
      expect(read).toHaveBeenCalledWith('/repo', 'main', undefined);

      byNumber.mockResolvedValue(settled(9, 'develop'));
      await gitHubPRConnector.resolveByNumber!('/repo', 9);
      expect(read).toHaveBeenCalledTimes(2);
      expect(read).toHaveBeenLastCalledWith('/repo', 'develop', undefined);
    });

    it('does not cache a failed read', async () => {
      vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(settled(7));
      const read = vi.spyOn(GitHubImporter.prototype, 'resolveRequiredStatusChecks').mockResolvedValue(null);
      await gitHubPRConnector.resolveByNumber!('/r', 7);
      await gitHubPRConnector.resolveByNumber!('/r', 7);
      expect(read).toHaveBeenCalledTimes(2);
    });

    it('reads again once the entry is ten minutes old', async () => {
      vi.useFakeTimers();
      try {
        vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(settled(7));
        const read = vi.spyOn(GitHubImporter.prototype, 'resolveRequiredStatusChecks').mockResolvedValue({ contexts: REQUIRED });
        await gitHubPRConnector.resolveByNumber!('/r', 7);
        vi.advanceTimersByTime(10 * 60_000 - 1);
        await gitHubPRConnector.resolveByNumber!('/r', 7);
        expect(read).toHaveBeenCalledTimes(1);
        vi.advanceTimersByTime(1);
        await gitHubPRConnector.resolveByNumber!('/r', 7);
        expect(read).toHaveBeenCalledTimes(2);
      } finally {
        vi.useRealTimers();
      }
    });

    /**
     * The cache is bounded at MAX_REQUIRED_CHECKS_ENTRIES (32) and evicts in
     * insertion order. Filling it with 33 distinct bases on one repo evicts the
     * first one inserted, so re-reading that base spends a fresh call while the
     * newest base still hits. An unbounded cache fails the final assertion.
     */
    it('evicts the oldest-inserted base once 33 distinct bases have been read', async () => {
      resetBaseRuleCachesForTests();
      const byNumber = vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber');
      const read = vi.spyOn(GitHubImporter.prototype, 'resolveRequiredStatusChecks').mockResolvedValue({ contexts: REQUIRED });
      const totalDistinctBases = 33;
      for (let baseIndex = 0; baseIndex < totalDistinctBases; baseIndex += 1) {
        byNumber.mockResolvedValue(settled(baseIndex, `base-${baseIndex}`));
        await gitHubPRConnector.resolveByNumber!('/r', baseIndex);
      }
      expect(read).toHaveBeenCalledTimes(totalDistinctBases);

      // The 33rd (most recently inserted) key is still cached: no fresh read.
      const mostRecentBaseIndex = totalDistinctBases - 1;
      byNumber.mockResolvedValue(settled(mostRecentBaseIndex, `base-${mostRecentBaseIndex}`));
      await gitHubPRConnector.resolveByNumber!('/r', mostRecentBaseIndex);
      expect(read).toHaveBeenCalledTimes(totalDistinctBases);

      // The first (oldest) key was evicted to make room for the 33rd: reading
      // it again spends a fresh call.
      byNumber.mockResolvedValue(settled(0, 'base-0'));
      await gitHubPRConnector.resolveByNumber!('/r', 0);
      expect(read).toHaveBeenCalledTimes(totalDistinctBases + 1);
    });
  });

  /**
   * The probe is spent only where its answer can change the verdict: the
   * option on, an open non-draft PR, the review still required, the merge
   * state one the bypass clears, and every check settled green. Never one call
   * per open PR per sweep, which is what lets the setting default on.
   */
  it.each([
    ['the option is absent', pr({ number: 7, mergeStateStatus: 'BLOCKED', mergeable: 'MERGEABLE', reviewDecision: 'REVIEW_REQUIRED', statusCheckRollup: green }), undefined],
    ['the option is off', pr({ number: 7, mergeStateStatus: 'BLOCKED', mergeable: 'MERGEABLE', reviewDecision: 'REVIEW_REQUIRED', statusCheckRollup: green }), { bypassCountsAsReady: false }],
    ['the PR is already ready', pr({ number: 7, mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE', reviewDecision: 'APPROVED', statusCheckRollup: green }), BYPASS_ON],
    ['a check failed', pr({ number: 7, mergeStateStatus: 'BLOCKED', mergeable: 'MERGEABLE', reviewDecision: 'REVIEW_REQUIRED', statusCheckRollup: [checkRun('COMPLETED', 'FAILURE')] }), BYPASS_ON],
    ['a check is in progress', pr({ number: 7, mergeStateStatus: 'BLOCKED', mergeable: 'MERGEABLE', reviewDecision: 'REVIEW_REQUIRED', statusCheckRollup: [checkRun('IN_PROGRESS')] }), BYPASS_ON],
    ['the rollup is empty', pr({ number: 7, mergeStateStatus: 'BLOCKED', mergeable: 'MERGEABLE', reviewDecision: 'REVIEW_REQUIRED', statusCheckRollup: [] }), BYPASS_ON],
    ['the review is approved and something else blocks', pr({ number: 7, mergeStateStatus: 'BLOCKED', mergeable: 'MERGEABLE', reviewDecision: 'APPROVED', statusCheckRollup: green }), BYPASS_ON],
    ['the PR is a draft', pr({ number: 7, isDraft: true, mergeStateStatus: 'DRAFT', mergeable: 'MERGEABLE', reviewDecision: 'REVIEW_REQUIRED', statusCheckRollup: green }), BYPASS_ON],
    ['the PR is merged', pr({ number: 7, state: 'MERGED', mergeStateStatus: 'BLOCKED', mergeable: 'MERGEABLE', reviewDecision: 'REVIEW_REQUIRED', statusCheckRollup: green }), BYPASS_ON],
    ['the branch conflicts', pr({ number: 7, mergeStateStatus: 'DIRTY', mergeable: 'CONFLICTING', reviewDecision: 'REVIEW_REQUIRED', statusCheckRollup: green }), BYPASS_ON],
    ['the item carries no mergeability', pr({ number: 7 }), BYPASS_ON],
  ] as Array<[string, GhPrListItem, PRResolveOptions | undefined]>)(
    'resolveByNumber never spends the bypass probe when %s',
    async (_label, item, options) => {
      vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(item);
      const bypass = vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass').mockResolvedValue(canBypass());
      await gitHubPRConnector.resolveByNumber!('/r', 7, options);
      expect(bypass).not.toHaveBeenCalled();
    },
  );

  it('resolveByNumber spends exactly one probe, for the resolved PR', async () => {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(
      pr({ number: 393, mergeStateStatus: 'BLOCKED', mergeable: 'MERGEABLE', reviewDecision: 'REVIEW_REQUIRED', statusCheckRollup: green }),
    );
    const bypass = vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass').mockResolvedValue(canBypass());
    const result = await gitHubPRConnector.resolveByNumber!('/r', 393, BYPASS_ON);
    expect(result?.mergeReadiness).toBe('ready');
    expect(bypass).toHaveBeenCalledTimes(1);
    expect(bypass).toHaveBeenCalledWith('/r', 393, undefined);
  });

  it('resolveByNumber on a remote stand-in passes the named repository into the bypass probe', async () => {
    remoteGit.remote = true;
    remotes.urls = ['git@github.com:owner/repo.git'];
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(
      pr({ number: 393, mergeStateStatus: 'BLOCKED', mergeable: 'MERGEABLE', reviewDecision: 'REVIEW_REQUIRED', statusCheckRollup: green }),
    );
    const bypass = vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass').mockResolvedValue(canBypass());
    await gitHubPRConnector.resolveByNumber!('/empty/stand-in', 393, BYPASS_ON);
    expect(bypass).toHaveBeenCalledWith('/empty/stand-in', 393, {
      repository: 'github.com/owner/repo',
      hostname: 'github.com',
    });
    remoteGit.remote = false;
  });

  /**
   * The BEHIND counterpart of the test above, and the one that is red with the
   * fold reverted: before BEHIND joined `isBypassClearableMergeState` the probe
   * gate rejected it, so this PR never spent a call and read `blocked`.
   * Measured live on a review-required repository with strict status checks:
   * BEHIND + MERGEABLE + REVIEW_REQUIRED, every required context green,
   * `viewerCanMergeAsAdmin` true, with GitHub's own PR page offering "Merge
   * without waiting for requirements to be met".
   */
  it('resolveByNumber spends the probe on a BEHIND PR whose base moved under it', async () => {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(
      pr({ number: 405, mergeStateStatus: 'BEHIND', mergeable: 'MERGEABLE', reviewDecision: 'REVIEW_REQUIRED', statusCheckRollup: green }),
    );
    const bypass = vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass').mockResolvedValue(canBypass(['CI', 'ci/legacy']));
    const result = await gitHubPRConnector.resolveByNumber!('/r', 405, BYPASS_ON);
    expect(result?.mergeReadiness).toBe('ready');
    expect(bypass).toHaveBeenCalledTimes(1);
    expect(bypass).toHaveBeenCalledWith('/r', 405, undefined);
  });

  it('resolveForBranch folds the bypass for the ONE chosen candidate', async () => {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByBranch').mockResolvedValue([
      pr({ number: 1, state: 'CLOSED', mergeStateStatus: 'BLOCKED', mergeable: 'MERGEABLE', reviewDecision: 'REVIEW_REQUIRED', statusCheckRollup: green }),
      pr({ number: 3, state: 'OPEN', mergeStateStatus: 'BLOCKED', mergeable: 'MERGEABLE', reviewDecision: 'REVIEW_REQUIRED', statusCheckRollup: green }),
    ]);
    const bypass = vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass').mockResolvedValue(canBypass());
    const result = await gitHubPRConnector.resolveForBranch!('/r', 'feat', 'main', BYPASS_ON);
    expect(result).toMatchObject({ number: 3, state: 'open', mergeReadiness: 'ready' });
    // Disambiguation runs first, so a branch shared by several PRs costs one call.
    expect(bypass).toHaveBeenCalledTimes(1);
    expect(bypass).toHaveBeenCalledWith('/r', 3, undefined);
  });

  /**
   * `disambiguate` refuses to guess when several candidates share the branch
   * query but none matches the branch hint, and returns null before there is
   * any "ONE chosen candidate" for `bypassFor` to probe. Reverting the early
   * `if (!best) return null;` to probe anyway (or to probe the disambiguation
   * pool's first entry regardless) would call `resolveMergeBypass` here.
   */
  it('resolveForBranch never spends the bypass probe when disambiguate finds no single candidate', async () => {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByBranch').mockResolvedValue([
      pr({ number: 1, headRefName: 'other-a' }),
      pr({ number: 2, headRefName: 'other-b' }),
    ]);
    const bypass = vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass').mockResolvedValue(canBypass());
    const result = await gitHubPRConnector.resolveForBranch!('/r', 'feat', 'main', BYPASS_ON);
    expect(result).toBeNull();
    expect(bypass).not.toHaveBeenCalled();
  });

  it('resolveByCommit never probes: the REST payload cannot judge readiness', async () => {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByCommit').mockResolvedValue([pr({ number: 2, state: 'OPEN' })]);
    const bypass = vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass').mockResolvedValue(canBypass());
    const result = await gitHubPRConnector.resolveByCommit!('/r', 'sha');
    expect(result?.number).toBe(2);
    expect(result).not.toHaveProperty('mergeReadiness');
    expect(bypass).not.toHaveBeenCalled();
  });

  /**
   * The live shape this was written against (PR #393): every check run
   * COMPLETED / SUCCESS, BLOCKED, REVIEW_REQUIRED, and a viewer whose
   * `viewerCanMergeAsAdmin` reads true. Drives the literal `gh pr view --json`
   * stdout through the real importer; only the GraphQL probe is stubbed, since
   * the child_process mock answers every spawn with the same stdout.
   */
  it('resolveByNumber parses a literal gh rollup with every check green into ready under the bypass', async () => {
    state.whichResult = '/usr/bin/gh';
    state.ghError = null;
    state.ghStdout = '{"baseRefName":"main","headRefName":"feat/readiness","isCrossRepository":false,"isDraft":false,'
      + '"mergeStateStatus":"BLOCKED","mergeable":"MERGEABLE","number":393,"reviewDecision":"REVIEW_REQUIRED","state":"OPEN",'
      + '"statusCheckRollup":[{"__typename":"CheckRun","completedAt":"2026-09-10T22:42:48Z","conclusion":"SUCCESS",'
      + '"detailsUrl":"https://github.com/owner/repo/actions/runs/1/job/2","name":"Lint, Typecheck, Build",'
      + '"startedAt":"2026-09-10T22:41:34Z","status":"COMPLETED","workflowName":"CI"},'
      + '{"__typename":"CheckRun","completedAt":"2026-09-10T22:43:28Z","conclusion":"SUCCESS",'
      + '"detailsUrl":"https://github.com/owner/repo/actions/runs/1/job/3","name":"Unit tests (Vitest)",'
      + '"startedAt":"2026-09-10T22:43:04Z","status":"COMPLETED","workflowName":"CI"}],'
      + '"updatedAt":"2026-09-10T22:57:32Z","url":"https://github.com/owner/repo/pull/393"}';
    vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass').mockResolvedValue(
      canBypass(['Lint, Typecheck, Build', 'Unit tests (Vitest)']),
    );
    const withBypass = await gitHubPRConnector.resolveByNumber!('/repo', 393, BYPASS_ON);
    expect(withBypass?.mergeReadiness).toBe('ready');
    // Same stdout, option off: GitHub's own answer stands.
    const without = await gitHubPRConnector.resolveByNumber!('/repo', 393);
    expect(without?.mergeReadiness).toBe('blocked');
  });

  it('resolveByNumber omits the verdict when the item carries no mergeability at all', async () => {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(pr({ number: 7 }));
    const result = await gitHubPRConnector.resolveByNumber!('/r', 7);
    // Absent key, not `mergeReadiness: undefined`: the linker reads an absent
    // verdict as "keep what is stored", and exact-shape callers see no key.
    expect(result).not.toHaveProperty('mergeReadiness');
  });

  it('resolveByCommit omits the verdict, since the REST payload cannot judge it', async () => {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByCommit').mockResolvedValue([pr({ number: 2, state: 'OPEN' })]);
    const result = await gitHubPRConnector.resolveByCommit!('/r', 'sha');
    expect(result?.number).toBe(2);
    expect(result).not.toHaveProperty('mergeReadiness');
  });

  it('resolveForBranch carries an in-flight verdict from the list tier', async () => {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByBranch').mockResolvedValue([
      pr({
        number: 3,
        mergeStateStatus: 'BLOCKED',
        mergeable: 'MERGEABLE',
        reviewDecision: 'REVIEW_REQUIRED',
        statusCheckRollup: [checkRun('IN_PROGRESS')],
      }),
    ]);
    const result = await gitHubPRConnector.resolveForBranch!('/r', 'feat');
    expect(result).toMatchObject({ number: 3, state: 'open', mergeReadiness: 'running' });
  });

  it('resolveForBranch carries the verdict from the list tier', async () => {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByBranch').mockResolvedValue([
      pr({ number: 3, mergeStateStatus: 'BLOCKED', mergeable: 'MERGEABLE', reviewDecision: 'REVIEW_REQUIRED' }),
    ]);
    const result = await gitHubPRConnector.resolveForBranch!('/r', 'feat');
    expect(result).toMatchObject({ number: 3, state: 'open', mergeReadiness: 'blocked' });
  });

  /**
   * `resolveForBranch` is how a just-opened PR is FIRST discovered (auto-link,
   * `link_pr` with no URL), before any `resolveByNumber` call ever happens for
   * it. `requiredChecksFor` has to gate and fold on this tier exactly as it
   * does on `resolveByNumber`'s, or the discovery path keeps reading `blocked`
   * for a required check CI has not created runs for yet, reproducing the
   * #479 lag specifically on discovery, where `resolveByNumber`'s own coverage
   * cannot see it.
   */
  it('resolveForBranch folds a required check not yet in the rollup into queued', async () => {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByBranch').mockResolvedValue([claOnly()]);
    vi.spyOn(GitHubImporter.prototype, 'resolveRequiredStatusChecks').mockResolvedValue({ contexts: REQUIRED });
    const result = await gitHubPRConnector.resolveForBranch!('/r', 'feat', 'main');
    expect(result?.mergeReadiness).toBe('queued');
  });

  it('translates GhUnavailableError into the generic PRResolverUnavailableError', async () => {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByBranch').mockRejectedValue(new GhUnavailableError('gh CLI not found'));
    await expect(gitHubPRConnector.resolveForBranch!('/r', 'feat')).rejects.toBeInstanceOf(PRResolverUnavailableError);
  });

  it('translates GhTransientError into the generic PRResolverTransientError', async () => {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByCommit').mockRejectedValue(new GhTransientError('HTTP 503'));
    await expect(gitHubPRConnector.resolveByCommit!('/r', 'sha')).rejects.toBeInstanceOf(PRResolverTransientError);
  });

  it('resolveForBranch filters out fork (cross-repository) PRs even when they are open', async () => {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByBranch').mockResolvedValue([
      pr({ number: 1, state: 'OPEN', isCrossRepository: true }),   // fork PR, would win on state
      pr({ number: 2, state: 'MERGED', isCrossRepository: false }),
    ]);
    const result = await gitHubPRConnector.resolveForBranch!('/r', 'feat');
    expect(result?.number).toBe(2); // the same-repo PR, not the fork
  });

  it('resolveByCommit returns null when the commit maps to multiple PRs and none is on the hinted branch', async () => {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByCommit').mockResolvedValue([
      pr({ number: 1, headRefName: 'other-a' }),
      pr({ number: 2, headRefName: 'other-b' }),
    ]);
    expect(await gitHubPRConnector.resolveByCommit!('/r', 'sha', 'feat')).toBeNull();
  });

  it('resolveByCommit picks the PR whose head ref matches the hint', async () => {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByCommit').mockResolvedValue([
      pr({ number: 1, headRefName: 'other' }),
      pr({ number: 2, headRefName: 'feat' }),
    ]);
    expect((await gitHubPRConnector.resolveByCommit!('/r', 'sha', 'feat'))?.number).toBe(2);
  });

  it('resolveByCommit returns the single PR when containment is undetermined and the hint does not match', async () => {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByCommit').mockResolvedValue([
      pr({ number: 5, headRefName: 'renamed-real-branch' }),
    ]);
    // Done-task case: stored slug != real branch, but a single PR for the commit is unambiguous.
    // With no containment entry the git probe is undetermined (the candidate's base ref was never
    // fetched locally), so the base-history filter abstains and this lenient hint path decides.
    // It is intentional and must stay: rejecting a single non-matching PR here would break the
    // renamed-branch case tier 3 exists for. The magnet bug is prevented by the base-history
    // filter below and the linker's commits-ahead-of-base guard, not by tightening the hint.
    expect((await gitHubPRConnector.resolveByCommit!('/r', 'sha', 'stale-slug'))?.number).toBe(5);
    // The probe DID run and abstained (no map entry yields null). Asserting that,
    // rather than that the map is empty, is what pins the path: it is the
    // abstention, not a skipped probe, that hands the decision to the hint rule.
    expect(gitRefs.isShaContainedInRef).toHaveBeenCalledWith('/r', 'main', 'sha');
  });

  it('resolveByCommit drops a candidate whose merge commit IS the resolved-from commit (base-tip magnet)', async () => {
    // The #77 magnet: a fresh worktree branched from develop sits on develop's tip,
    // which is the merge commit of the last-merged PR (716). resolveByCommit must not
    // link that sibling PR even though it is the only candidate, because the commit is
    // shared base history, not this task's own work.
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByCommit').mockResolvedValue([
      pr({ number: 716, headRefName: 'chore/715-claude-rules-and-hooks', mergeCommitOid: '5d503751' }),
    ]);
    expect(await gitHubPRConnector.resolveByCommit!('/r', '5d503751', 'ci-release-tickets-s-a66f2e5c')).toBeNull();
  });

  it('resolveByCommit keeps a candidate whose merge commit differs from the resolved-from commit (own work)', async () => {
    // A task's authored HEAD is never its own PR's merge product, so a real
    // commit-based discovery still resolves.
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByCommit').mockResolvedValue([
      pr({ number: 500, headRefName: 'feat', mergeCommitOid: 'other-sha' }),
    ]);
    expect((await gitHubPRConnector.resolveByCommit!('/r', 'head-sha', 'feat'))?.number).toBe(500);
  });

  it('resolveByCommit - multi-candidate: drops base-tip magnet that would win by recency, keeps the real PR', async () => {
    // Multi-candidate, no branchHint - the "base branch wrong or unknown" path.
    // Candidate #716 is the base-tip magnet: its mergeCommitOid equals the commit
    // being resolved from AND it is the more-recently-updated MERGED PR, so without
    // the filter disambiguate would return it by recency. The filter drops it and
    // #500 (the task's own PR, older updatedAt) survives.
    const resolvedFromSha = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
    const ownPrMergeCommitSha = '0000111122223333444455556666777788889999';
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByCommit').mockResolvedValue([
      pr({ number: 716, state: 'MERGED', updatedAt: '2026-05-01T00:00:00Z', headRefName: 'chore/last-merged', mergeCommitOid: resolvedFromSha }),
      pr({ number: 500, state: 'MERGED', updatedAt: '2026-01-01T00:00:00Z', headRefName: 'feat', mergeCommitOid: ownPrMergeCommitSha }),
    ]);
    const result = await gitHubPRConnector.resolveByCommit!('/r', resolvedFromSha);
    expect(result?.number).toBe(500);
  });

  it('resolveByCommit drops an open sibling PR whose own base already contains the commit', async () => {
    // The reported mislink: a task worktree with zero commits of its own sits on
    // the tip of feature/estimation, and an unrelated open PR branched from that
    // same tip, so its head branch contains the commit as inherited base history.
    // The mergeCommitOid filter does not catch it (that PR is open and unmerged)
    // and the lone surviving candidate slips past the lenient hint path, so the
    // per-candidate base-history check is the only thing that can reject it.
    const baseTipSha = '13c8f483';
    gitRefs.containment.set(`feature/estimation..${baseTipSha}`, true);
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByCommit').mockResolvedValue([
      pr({ number: 380, state: 'OPEN', headRefName: 'chore/update-mcp-sdk', baseRefName: 'feature/estimation' }),
    ]);
    expect(
      await gitHubPRConnector.resolveByCommit!('/r', baseTipSha, 'mcp-identityserver-c-e81ecf03'),
    ).toBeNull();
  });

  it('resolveByCommit drops a CLOSED sibling PR whose own base already contains the commit', async () => {
    // Same mislink as the OPEN case above, but for a CLOSED candidate. Only OPEN
    // (dropped) and MERGED (exempt) are exercised elsewhere: a plausible future
    // regression - widening the exemption from `item.state === 'MERGED'` to
    // `item.state === 'MERGED' || item.state === 'CLOSED'` - would pass every
    // other test in this file while reopening this exact mislink for a closed
    // sibling. Red-green: fails (resolves the sibling instead of null) under
    // that widened guard.
    const baseTipSha = '13c8f483';
    gitRefs.containment.set(`feature/estimation..${baseTipSha}`, true);
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByCommit').mockResolvedValue([
      pr({ number: 380, state: 'CLOSED', headRefName: 'chore/update-mcp-sdk', baseRefName: 'feature/estimation' }),
    ]);
    expect(
      await gitHubPRConnector.resolveByCommit!('/r', baseTipSha, 'mcp-identityserver-c-e81ecf03'),
    ).toBeNull();
  });

  it('resolveByCommit keeps a PR whose head is ahead of its base, even on a renamed branch', async () => {
    // The other half of the contract: the renamed-branch case tier 3 exists for.
    // A real PR head always has at least one commit its base does not, so a
    // non-matching branch hint must not cost the task its badge.
    gitRefs.containment.set('feature/estimation..own-work', false);
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByCommit').mockResolvedValue([
      pr({ number: 5, state: 'OPEN', headRefName: 'renamed-real-branch', baseRefName: 'feature/estimation' }),
    ]);
    expect(
      (await gitHubPRConnector.resolveByCommit!('/r', 'own-work', 'stale-slug'))?.number,
    ).toBe(5);
  });

  it('resolveByCommit keeps a MERGED candidate whose base contains the commit (own merged PR)', async () => {
    // A merged PR's own commits ARE in its base afterwards, so containment cannot
    // tell "this task's work, now merged" from "inherited base history". Rejecting
    // would clear a correct link for a task on a non-default base whose PR landed
    // via a real merge commit. The merged shape is covered by mergeCommitOid.
    gitRefs.containment.set('feature/estimation..merged-head', true);
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByCommit').mockResolvedValue([
      pr({ number: 77, state: 'MERGED', headRefName: 'feat', baseRefName: 'feature/estimation', mergeCommitOid: 'other-sha' }),
    ]);
    const result = await gitHubPRConnector.resolveByCommit!('/r', 'merged-head', 'feat');
    expect(result?.number).toBe(77);
    expect(result?.state).toBe('merged');
  });

  it('resolveByCommit keeps a candidate with an empty base ref (undetermined, never a malformed range)', async () => {
    // gh-client's normalizeCommitPull defaults a missing base.ref to ''.
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByCommit').mockResolvedValue([
      pr({ number: 12, state: 'OPEN', headRefName: 'feat', baseRefName: '' }),
    ]);
    expect((await gitHubPRConnector.resolveByCommit!('/r', 'sha', 'feat'))?.number).toBe(12);
    // The `!item.baseRefName` shortcut must skip the git probe entirely for an
    // empty base ref. Without this assertion the test above still passes even if
    // the shortcut is deleted, because the unset map key `..sha` also yields null
    // (undetermined), which the disambiguate/hint path also keeps. Red-green:
    // fails if the shortcut is removed, since the probe would then actually run.
    expect(gitRefs.isShaContainedInRef).not.toHaveBeenCalled();
  });

  it('resolveByCommit - multi-candidate: drops the base-contained sibling and keeps the real PR', async () => {
    // The sibling would win outright: it is OPEN, more recently updated, and no
    // branch hint is passed to break the tie by name. Only the base-history
    // filter separates them.
    gitRefs.containment.set('feature/estimation..own-work', false);
    gitRefs.containment.set('develop..own-work', true);
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByCommit').mockResolvedValue([
      pr({ number: 380, state: 'OPEN', updatedAt: '2026-05-01T00:00:00Z', headRefName: 'chore/sibling', baseRefName: 'develop' }),
      pr({ number: 500, state: 'OPEN', updatedAt: '2026-01-01T00:00:00Z', headRefName: 'renamed-real-branch', baseRefName: 'feature/estimation' }),
    ]);
    expect((await gitHubPRConnector.resolveByCommit!('/r', 'own-work'))?.number).toBe(500);
  });

  it('resolveByCommit memoizes containment per base ref: one probe for two candidates sharing a baseRefName', async () => {
    // Two OPEN candidates share baseRefName 'develop' and both sit on develop's
    // tip, so both are dropped as inherited base history, leaving no survivor
    // (`toBeNull()` documents that drop outcome, but is true regardless of
    // memoization - the containment Map answers the same either way). The
    // memoization itself is pinned ONLY by the call-count assertion below:
    // red-green: fails (2 calls instead of 1) if the per-base-ref memoization
    // (`containmentByBaseRef` in dropCandidatesSharingBaseHistory) is ever
    // deleted in favor of probing once per candidate.
    gitRefs.containment.set('develop..shared-sha', true);
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByCommit').mockResolvedValue([
      pr({ number: 1, state: 'OPEN', headRefName: 'feat-a', baseRefName: 'develop' }),
      pr({ number: 2, state: 'OPEN', headRefName: 'feat-b', baseRefName: 'develop' }),
    ]);

    const result = await gitHubPRConnector.resolveByCommit!('/r', 'shared-sha');

    expect(result).toBeNull();
    expect(gitRefs.isShaContainedInRef).toHaveBeenCalledTimes(1);
    expect(gitRefs.isShaContainedInRef).toHaveBeenCalledWith('/r', 'develop', 'shared-sha');
  });

  it('registry resolvePRByNumber / resolvePRByCommit delegate to the connector', async () => {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(pr({ number: 7, state: 'OPEN' }));
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByCommit').mockResolvedValue([pr({ number: 8, state: 'OPEN' })]);
    expect((await resolvePRByNumber('/r', 7))?.number).toBe(7);
    expect((await resolvePRByCommit('/r', 'sha'))?.number).toBe(8);
  });

  /**
   * `resolveVia`'s three call sites each pass a `kind` string alongside an
   * `invoke` closure, and the two must name the same resolver member. Every
   * other registry-level test in this file uses a PRIMARY-matching remote, so
   * `resolvePRByNumber` and `resolvePRForBranch` behave identically there and
   * a copy-paste of the wrong `kind` string is invisible. Only a SECONDARY
   * remote (no connector owns the primary) tells them apart, because
   * `selectOwningConnectors` refuses the secondary fallback for
   * `resolveByNumber` specifically (dispatchResolve's `allowSecondaryFallback:
   * kind !== 'resolveByNumber'`). This exercises that through the REAL
   * registry (both GitHub and Azure DevOps connectors registered), not the
   * `dispatchResolve` helper directly.
   *
   * Red-green: change `resolvePRByNumber`'s `resolveVia(repoCwd,
   * 'resolveByNumber', ...)` kind argument to `'resolveForBranch'` in
   * pr-registry.ts - the first assertion goes red (it resolves instead of
   * rejecting) while the second stays green, which is exactly the silent
   * mislink risk this test exists to catch.
   */
  it('resolveByNumber refuses the secondary-remote fallback through the real registry, unlike resolveForBranch', async () => {
    const originalRemotes = remotes.urls;
    remotes.urls = ['https://gitea.corp.example/owner/repo.git', 'https://github.com/owner/repo.git'];
    try {
      await expect(resolvePRByNumber('/r', 42)).rejects.toBeInstanceOf(PRResolverUnavailableError);

      vi.spyOn(GitHubImporter.prototype, 'resolvePRByBranch').mockResolvedValue([pr({ number: 42, state: 'OPEN' })]);
      const branchResult = await resolvePRForBranch('/r', 'feat');
      expect(branchResult?.number).toBe(42);
    } finally {
      remotes.urls = originalRemotes;
    }
  });
});

/**
 * #1397: the head a task stores for a fork PR. `repository` names the fork (null
 * for a same-repository PR, which is pushed like any branch of origin), and
 * `maintainerCanPush` is the three-valued answer the push button acts on: true
 * when the author allows maintainer edits or the viewer can write to the fork,
 * false only when GitHub says the viewer can only read or triage it, null when
 * it cannot be told. A wrong true sends a push GitHub refuses, a wrong false
 * hides a push that would have worked.
 */
describe('gitHubPRConnector.resolveByNumber maps the PR head', () => {
  const FORK_HEAD = {
    headRefOid: 'abcdef1234567890abcdef1234567890abcdef12',
    headRefName: 'fork-branch',
    headRepository: { name: 'repo' },
    headRepositoryOwner: { login: 'contributor' },
    isCrossRepository: true,
  } as const;

  let permissionRead: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.restoreAllMocks();
    resetBaseRuleCachesForTests();
    vi.spyOn(GitHubImporter.prototype, 'resolveRequiredStatusChecks').mockResolvedValue(null);
    vi.spyOn(GitHubImporter.prototype, 'resolveBranchRules').mockResolvedValue(null);
    vi.spyOn(GitHubImporter.prototype, 'resolveRulesetBypass').mockResolvedValue(null);
    vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass').mockResolvedValue(null);
    permissionRead = vi.spyOn(GitHubImporter.prototype, 'resolveHeadRepositoryPermission').mockResolvedValue(null);
  });

  async function resolveWith(overrides: Partial<GhPrListItem>) {
    vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(pr({ number: 31, state: 'OPEN', ...overrides }));
    return gitHubPRConnector.resolveByNumber!('/r', 31);
  }

  it('a same-repository PR has the sha and branch, no repository and no push answer, and asks nothing more', async () => {
    const resolved = await resolveWith({ headRefOid: FORK_HEAD.headRefOid, headRefName: 'feat', maintainerCanModify: false });
    expect(resolved?.head).toEqual({ sha: FORK_HEAD.headRefOid, branch: 'feat', repository: null, maintainerCanPush: null });
    expect(permissionRead).not.toHaveBeenCalled();
  });

  it('a payload with no head commit has no head, so a stored head is kept', async () => {
    const resolved = await resolveWith({});
    expect(resolved).not.toHaveProperty('head');
  });

  it('a fork PR names the fork as owner/name, and can be pushed to when the author allows maintainer edits, with no permission read', async () => {
    const resolved = await resolveWith({ ...FORK_HEAD, maintainerCanModify: true });
    expect(resolved?.head).toEqual({
      sha: FORK_HEAD.headRefOid, branch: 'fork-branch', repository: 'contributor/repo', maintainerCanPush: true,
    });
    expect(permissionRead).not.toHaveBeenCalled();
  });

  it.each(['ADMIN', 'MAINTAIN', 'WRITE'])('a fork PR with edits off can still be pushed to when the viewer has %s on the fork', async (permission) => {
    permissionRead.mockResolvedValue(permission);
    const resolved = await resolveWith({ ...FORK_HEAD, maintainerCanModify: false });
    expect(resolved?.head).toMatchObject({ repository: 'contributor/repo', maintainerCanPush: true });
    expect(permissionRead).toHaveBeenCalledTimes(1);
    expect(permissionRead.mock.calls[0].slice(0, 2)).toEqual(['/r', 31]);
  });

  it.each(['READ', 'TRIAGE'])('a fork PR with edits off cannot be pushed to when the viewer has only %s on the fork', async (permission) => {
    permissionRead.mockResolvedValue(permission);
    const resolved = await resolveWith({ ...FORK_HEAD, maintainerCanModify: false });
    expect(resolved?.head).toMatchObject({ repository: 'contributor/repo', maintainerCanPush: false });
  });

  it.each([
    ['a permission read that failed', null],
    ['a permission GitHub has not named before', 'SOMETHING_NEW'],
  ])('a fork PR with edits off is unknown, never false, on %s', async (_label, permission) => {
    permissionRead.mockResolvedValue(permission);
    const resolved = await resolveWith({ ...FORK_HEAD, maintainerCanModify: false });
    expect(resolved?.head).toMatchObject({ repository: 'contributor/repo', maintainerCanPush: null });
  });

  // Read as same-repo, its branch would be offered for publishing to origin (#1397).
  it('a fork PR whose fork gh does not name (a deleted fork) is an unnamed fork, never a same-repository head', async () => {
    const resolved = await resolveWith({ ...FORK_HEAD, headRepository: null, headRepositoryOwner: null, maintainerCanModify: true });
    expect(resolved?.head).toEqual(expect.objectContaining({ repository: UNNAMED_FORK_REPOSITORY, maintainerCanPush: null }));
  });

  it('a fork PR whose payload does not say whether edits are allowed is unknown, with no permission read', async () => {
    const resolved = await resolveWith({ ...FORK_HEAD });
    expect(resolved?.head).toMatchObject({ repository: 'contributor/repo', maintainerCanPush: null });
    expect(permissionRead).not.toHaveBeenCalled();
  });
});
