import { describe, it, expect, vi, beforeEach } from 'vitest';
import { registeredPRConnectors, commitAnchorSelfVerifies, commitWebLinks, isForeignPullRequest, type PRResolveOptions } from '../../src/main/pr/pr-registry';
import { PR_MERGE_READINESS_VALUES } from '../../src/shared/types';
import { GitHubImporter } from '../../src/main/boards/adapters/github-common/gh-client';
import { AzureDevOpsImporter } from '../../src/main/boards/adapters/azure-devops/client';
import { GitLabClient } from '../../src/main/boards/adapters/gitlab/client';
import type { GitLabCredential } from '../../src/main/boards/adapters/gitlab/credential-store';
import { BitbucketClient } from '../../src/main/boards/adapters/bitbucket/client';
import { BitbucketHttpError } from '../../src/main/boards/adapters/bitbucket/bitbucket-error';
import type { BitbucketCredential } from '../../src/main/boards/adapters/bitbucket/credential-store';

// The registry's only git touch. Stubbed so `commitAnchorSelfVerifies` can be
// driven over the REAL connectors with a chosen remote set and no repo on disk.
// Both this and the `vi.mock` below are hoisted above the imports by vitest.
const remotes = vi.hoisted(() => ({ urls: null as readonly string[] | null }));
vi.mock('../../src/main/git/git-remotes', () => ({
  // The empty-path guard is the real function's, mirrored here rather than
  // stubbed away: `readRemoteUrls('') === null` is pinned in
  // `git-remotes.test.ts`, and dropping it here would let this file assert an
  // answer the composed chain does not actually give.
  readRemoteUrls: async (repoCwd: string) => (repoCwd ? remotes.urls : null),
  invalidateRemoteUrlsCache: () => {},
}));

// The GitLab connector reads Import's saved sign-ins. One gitlab.com token, with
// its scopes known, so the readiness rows below reach the merge request read.
const GITLAB_TOKEN: GitLabCredential = {
  site: 'https://gitlab.com', method: 'token', secret: 'glpat-test', account: 'dev',
  savedAt: '2026-12-06T00:00:00.000Z', scopes: ['api'],
};
vi.mock('../../src/main/boards/adapters/gitlab/credential-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/boards/adapters/gitlab/credential-store')>()),
  cachedGitLabCredentials: async () => ({ [GITLAB_TOKEN.site]: GITLAB_TOKEN }),
}));

// The Bitbucket connector reads Import's saved sign-ins too: one bitbucket.org API token.
const BITBUCKET_TOKEN: BitbucketCredential = {
  site: 'https://bitbucket.org', method: 'api-token', secret: 'ATATT-test', email: 'dev@example.com',
  account: 'dev', savedAt: '2026-12-06T00:00:00.000Z',
};
vi.mock('../../src/main/boards/adapters/bitbucket/credential-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/boards/adapters/bitbucket/credential-store')>()),
  cachedBitbucketCredentials: async () => ({ [BITBUCKET_TOKEN.site]: BITBUCKET_TOKEN }),
}));

/**
 * CI backstop for `PRConnector.matchesRemote`.
 *
 * The contract can require the member but not that it DISCRIMINATES. A
 * connector written as `matchesRemote: () => true` type-checks, is eligible on
 * every remote, and therefore can report a clean `not-found` for a repo it does
 * not host - which `pr-linking.ts` acts on by CLEARING the task's PR link.
 *
 * These tests run against the REAL `connectors` array, not a copy, so appending
 * a third provider with a lazy gate fails here rather than in production. This
 * is the mechanical guard `.claude/rules/agent-adapters-boundary.md`-style
 * conventions are supposed to carry; without it the gate's correctness rested
 * on two literal assertions a reviewer could delete with nothing going red.
 */

/** One representative remote per hosting provider we know how to spell. */
const PROVIDER_REMOTES: Record<string, string[]> = {
  github: ['https://github.com/owner/repo.git', 'git@github.com:owner/repo.git'],
  azure: [
    'git@ssh.dev.azure.com:v3/my-org/My%20Project/my-repo',
    'https://dev.azure.com/my-org/My%20Project/_git/my-repo',
  ],
  gitlab: [
    'https://gitlab.com/group/project.git',
    'git@gitlab.com:group/sub/project.git',
    'https://gitlab.example.com/group/project.git',
  ],
  bitbucket: [
    'https://bitbucket.org/owner/repo.git',
    'git@bitbucket.org:owner/repo.git',
    'https://bitbucket.example.com/scm/proj/repo.git',
    'ssh://git@bitbucket.example.com:7999/proj/repo.git',
  ],
};

/** Remotes no registered connector should ever claim. */
const FOREIGN_REMOTES = [
  'https://codeberg.org/owner/repo.git',
  // A self-managed GitLab whose host does not say so, with no sign-in saved for it.
  'https://git.example.com/group/project.git',
  'https://git.sr.ht/~owner/repo',
  'C:\\Users\\dev\\some\\local\\repo',
  '/home/dev/some/local/repo',
];

describe('every registered connector has a discriminating remote gate', () => {
  it('registers at least two connectors, so these assertions are not vacuous', () => {
    expect(registeredPRConnectors.length).toBeGreaterThanOrEqual(2);
  });

  // A `() => true` gate fails here: it claims every provider's remote.
  it.each(Object.entries(PROVIDER_REMOTES).flatMap(([provider, urls]) => urls.map((url) => [provider, url])))(
    'at most one connector claims the %s remote %s',
    (_provider, url) => {
      const claimants = registeredPRConnectors.filter((connector) => connector.matchesRemote([url]));
      expect(claimants.map((connector) => connector.name)).toHaveLength(1);
    },
  );

  // A `() => true` gate also fails here.
  it.each(FOREIGN_REMOTES)('no connector claims %s', (url) => {
    const claimants = registeredPRConnectors.filter((connector) => connector.matchesRemote([url]));
    expect(claimants.map((connector) => connector.name)).toEqual([]);
  });

  it('no connector claims an empty remote list', () => {
    for (const connector of registeredPRConnectors) {
      expect(connector.matchesRemote([])).toBe(false);
    }
  });

  it('every connector claims at least one remote, so none is dead weight', () => {
    const allKnown = Object.values(PROVIDER_REMOTES).flat();
    for (const connector of registeredPRConnectors) {
      expect(allKnown.some((url) => connector.matchesRemote([url]))).toBe(true);
    }
  });

  // `matchesRemote` must be pure - the registry calls it inside a filter, with
  // remotes it already read, and a subprocess there would spawn per connector
  // per dispatch.
  it('matchesRemote is synchronous', () => {
    for (const connector of registeredPRConnectors) {
      expect(connector.matchesRemote(['https://github.com/owner/repo.git'])).toBeTypeOf('boolean');
    }
  });

  // The commit anchor is the one tier the linker cannot police on its own: its
  // commits-ahead-of-base gate measures against a base the task may never have
  // recorded, and it cannot tell a PR's own work from history that PR merely
  // inherited. Only the connector knows, so it has to say so out loud.
  //
  // Omission is a valid ANSWER (the linker then skips the tier), but it must not
  // be a valid way to avoid the QUESTION - a new adapter that pastes an existing
  // one and drops this line would otherwise silently lose the commit tier, or,
  // if the default were ever flipped, silently gain an unverified one.
  it('every connector implementing resolveByCommit declares whether it verifies commit ownership', () => {
    const commitCapable = registeredPRConnectors.filter((connector) => connector.resolveByCommit);
    expect(commitCapable.length).toBeGreaterThan(0);
    for (const connector of commitCapable) {
      expect(
        typeof connector.verifiesCommitOwnership,
        `${connector.name} implements resolveByCommit but does not declare verifiesCommitOwnership. `
        + 'Declare true only if a hit proves the commit is that PR\'s own work (see PRConnector).',
      ).toBe('boolean');
    }
  });
});

/**
 * The foreign-PR pin (#1369) asks the connector that owns a PR's URL for its
 * repository. If two connectors claimed one URL, or one claimed a URL it cannot
 * read, a task's PR would be resolved by the wrong host, or never pinned.
 */
describe('every connector claims only its own pull request URLs', () => {
  const PR_URLS: Record<string, { url: string; remote: string }> = {
    GitHub: { url: 'https://github.com/microsoft/winget-pkgs/pull/474339', remote: 'git@github.com:microsoft/winget-pkgs.git' },
    GitLab: { url: 'https://gitlab.com/group/sub/project/-/merge_requests/3', remote: 'https://gitlab.com/group/sub/project.git' },
    'Azure DevOps': {
      url: 'https://dev.azure.com/contoso/Web%20App/_git/web/pullrequest/5',
      remote: 'git@ssh.dev.azure.com:v3/contoso/Web%20App/web',
    },
    Bitbucket: { url: 'https://bitbucket.org/acme/web/pull-requests/7', remote: 'git@bitbucket.org:acme/web.git' },
  };

  it('covers every connector that reads a pull request by its URL', () => {
    const readers = registeredPRConnectors.filter((connector) => connector.resolveByUrl).map((connector) => connector.name);
    expect(readers.sort()).toEqual(Object.keys(PR_URLS).sort());
  });

  // `isForeignPullRequest` needs all three: a connector missing `remoteRepository`
  // would never pin, and one missing `resolveByUrl` would pin a PR it cannot read.
  it('every connector implements the URL reads together or not at all', () => {
    for (const connector of registeredPRConnectors) {
      const implemented = [connector.pullRequestRepository, connector.remoteRepository, connector.resolveByUrl]
        .map((method) => typeof method === 'function');
      expect(new Set(implemented).size, connector.name).toBe(1);
    }
  });

  it('a GitHub Enterprise PR on a non-default web port belongs to its ssh remote', () => {
    expect(isForeignPullRequest('https://github.corp.example:8443/acme/web/pull/5', ['git@github.corp.example:acme/web.git'])).toBe(false);
  });

  it.each(Object.entries(PR_URLS))('only %s claims its pull request URL', (name, { url }) => {
    const claimants = registeredPRConnectors.filter((connector) => connector.pullRequestRepository?.(url));
    expect(claimants.map((connector) => connector.name)).toEqual([name]);
  });

  it.each(Object.entries(PR_URLS))('%s reads the same repository from the PR URL and from its remote', (name, { url, remote }) => {
    const connector = registeredPRConnectors.find((candidate) => candidate.name === name);
    const fromUrl = connector?.pullRequestRepository?.(url);
    expect(fromUrl).toBeTruthy();
    expect(connector?.remoteRepository?.(remote)).toBe(fromUrl);
  });

  // The pin skips the ladder, checks and the merged lookup, so a false "foreign"
  // costs a same-project PR all three, and a false "not foreign" lets the ladder
  // replace or clear another repository's PR.
  it.each([
    ['unreadable remotes', null, false],
    ['no remotes', [], false],
    ['its own repository', ['git@github.com:acme/web.git'], false],
    ['another repository', ['git@github.com:acme/other.git'], true],
    ['a fork checkout, origin the fork and upstream the PR repository', ['git@github.com:dev/web.git', 'https://github.com/acme/web.git'], false],
    ['a GitLab project', ['https://gitlab.com/acme/web.git'], true],
    // A remote names the host git reaches, not the web host the PR URL names.
    ['its own repository behind an ssh alias', ['git@github.com-work:acme/web.git'], false],
    ['its own repository over an ssh port', ['ssh://git@ssh.github.com:443/acme/web.git'], false],
  ] as const)('a GitHub PR on a project with %s is foreign: %s', (_label, remoteUrls, foreign) => {
    expect(isForeignPullRequest('https://github.com/acme/web/pull/12', remoteUrls)).toBe(foreign);
  });

  it('a URL no connector reads is never foreign', () => {
    expect(isForeignPullRequest('https://codeberg.org/acme/web/pulls/1', ['git@github.com:acme/other.git'])).toBe(false);
  });

  it('no connector claims an issue URL or another site', () => {
    for (const url of ['https://github.com/acme/web/issues/3', 'https://codeberg.org/owner/repo/pulls/1', 'not a url']) {
      for (const connector of registeredPRConnectors) {
        expect(connector.pullRequestRepository?.(url) ?? null).toBeNull();
      }
    }
  });
});

/**
 * The gate itself, over the REAL registry.
 *
 * The test above pins what each connector DECLARES; this one pins what
 * `commitAnchorSelfVerifies` does with those declarations, which is the part
 * `pr-linking.ts` actually calls. The ladder suite mocks it wholesale, so
 * without these its `capable.length > 0 && every(...)` logic has no direct
 * coverage anywhere.
 *
 * The never-rejects property is the load-bearing one. A rejection here reaches
 * `pr-linking.ts` as a non-`PRResolver*` error, which aborts the whole ladder
 * (losing Tiers 4, 5 and 6, the last chance for a task with no worktree) and
 * sets `resolveFailed`. It holds only because `readRemoteUrls` never rejects
 * and `matchesRemote` is synchronous and pure, both pinned elsewhere in this
 * file and in `git-remotes.test.ts`.
 *
 * One branch is deliberately uncovered: `every()` answering false needs an
 * owning, commit-capable connector that declares nothing, which the
 * declaration test above makes impossible to register.
 */
describe('commitAnchorSelfVerifies', () => {
  beforeEach(() => {
    remotes.urls = null;
  });

  it('is false, not a rejection, when the remotes cannot be read at all', async () => {
    remotes.urls = null;
    await expect(commitAnchorSelfVerifies('C:/repo')).resolves.toBe(false);
  });

  it('is false for a real repository with no remotes configured', async () => {
    remotes.urls = [];
    await expect(commitAnchorSelfVerifies('C:/repo')).resolves.toBe(false);
  });

  // No owner means no commit-capable owner, which is what the `capable.length
  // > 0` clause is for: without it an empty `every()` answers TRUE and hands
  // the commit tier to a repo nothing claims.
  it.each(FOREIGN_REMOTES)('is false for %s, which no connector owns', async (url) => {
    remotes.urls = [url];
    await expect(commitAnchorSelfVerifies('C:/repo')).resolves.toBe(false);
  });

  it.each(Object.entries(PROVIDER_REMOTES).flatMap(([provider, urls]) => urls.map((url) => [provider, url])))(
    'is true for the %s remote %s, whose owner declares verifiesCommitOwnership',
    async (_provider, url) => {
      remotes.urls = [url];
      await expect(commitAnchorSelfVerifies('C:/repo')).resolves.toBe(true);
    },
  );

  // The gate must select the same owners as the dispatch it gates.
  // `dispatchResolve` passes `allowSecondaryFallback: kind !== 'resolveByNumber'`,
  // so for `resolveByCommit` a claimed SECONDARY remote owns the repo. A gate
  // that refused the fallback would answer false for a repo the commit tier
  // would still dispatch to: safe, but silently drifted.
  it('follows the secondary remote when the primary is unrecognized, as the commit dispatch does', async () => {
    remotes.urls = ['https://codeberg.org/owner/repo.git', 'https://github.com/owner/repo.git'];
    await expect(commitAnchorSelfVerifies('C:/repo')).resolves.toBe(true);
  });

  it('is false for an empty repoCwd', async () => {
    remotes.urls = ['https://github.com/owner/repo.git'];
    await expect(commitAnchorSelfVerifies('')).resolves.toBe(false);
  });
});

/**
 * Commit web links. A connector's `commitWebUrl` is its own provider gate, so a
 * lazy one (a URL for any remote) would send a GitHub repo's History hashes to
 * another host. Driven over the REAL array, like the remote gate above.
 */
const SHA = '4f6fb55696d52b7963ffaa4f72733d101b3535cd';

describe('commit web links stay with the connector that owns the remote', () => {
  beforeEach(() => {
    remotes.urls = null;
  });

  it('at least one connector builds commit links, so these assertions are not vacuous', () => {
    expect(registeredPRConnectors.some((connector) => connector.commitWebUrl)).toBe(true);
  });

  it.each(Object.entries(PROVIDER_REMOTES).flatMap(([provider, urls]) => urls.map((url) => [provider, url])))(
    'only the owner of the %s remote %s builds a link for it',
    (_provider, url) => {
      const builders = registeredPRConnectors.filter((connector) => connector.commitWebUrl?.([url], SHA));
      expect(builders.map((connector) => connector.name)).toEqual(
        registeredPRConnectors.filter((connector) => connector.matchesRemote([url])).map((connector) => connector.name),
      );
    },
  );

  it.each(FOREIGN_REMOTES)('no connector builds a link for %s', (url) => {
    for (const connector of registeredPRConnectors) {
      expect(connector.commitWebUrl?.([url], SHA) ?? null).toBeNull();
    }
  });

  it('builds the expected page for each provider', () => {
    const github = registeredPRConnectors.find((connector) => connector.name === 'GitHub');
    const azure = registeredPRConnectors.find((connector) => connector.name === 'Azure DevOps');
    expect(github?.commitWebUrl?.(['git@github.com:owner/repo.git'], SHA)).toBe(`https://github.com/owner/repo/commit/${SHA}`);
    expect(azure?.commitWebUrl?.(['https://dev.azure.com/my-org/My%20Project/_git/my-repo'], SHA))
      .toBe(`https://dev.azure.com/my-org/My%20Project/_git/my-repo/commit/${SHA}`);
    const gitlab = registeredPRConnectors.find((connector) => connector.name === 'GitLab');
    expect(gitlab?.commitWebUrl?.(['git@gitlab.com:group/sub/project.git'], SHA)).toBe(`https://gitlab.com/group/sub/project/-/commit/${SHA}`);
    const bitbucket = registeredPRConnectors.find((connector) => connector.name === 'Bitbucket');
    expect(bitbucket?.commitWebUrl?.(['git@bitbucket.org:owner/repo.git'], SHA)).toBe(`https://bitbucket.org/owner/repo/commits/${SHA}`);
    expect(bitbucket?.commitWebUrl?.(['https://bitbucket.example.com/scm/proj/repo.git'], SHA))
      .toBe(`https://bitbucket.example.com/projects/PROJ/repos/repo/commits/${SHA}`);
  });

  it('commitWebLinks names the owner of the primary remote and builds from it', async () => {
    remotes.urls = ['https://github.com/owner/repo.git'];
    const links = await commitWebLinks('C:/repo');
    expect(links?.providerName).toBe('GitHub');
    expect(links?.url(SHA)).toBe(`https://github.com/owner/repo/commit/${SHA}`);
  });

  // Unlike the commit-anchor gate, links never follow a secondary remote: a
  // repo whose own `origin` no connector owns must not link to an upstream.
  it('commitWebLinks is null when only a secondary remote is owned', async () => {
    remotes.urls = ['https://codeberg.org/owner/repo.git', 'https://github.com/owner/repo.git'];
    await expect(commitWebLinks('C:/repo')).resolves.toBeNull();
  });

  it('commitWebLinks is null, not a rejection, when the remotes cannot be read or there are none', async () => {
    remotes.urls = null;
    await expect(commitWebLinks('C:/repo')).resolves.toBeNull();
    remotes.urls = [];
    await expect(commitWebLinks('C:/repo')).resolves.toBeNull();
  });
});

/**
 * The merge-readiness half of `.claude/rules/agent-adapters-boundary.md`.
 *
 * Each connector folds its own platform's mergeability vocabulary into the
 * normalized `PRMergeReadiness` enum INSIDE its adapter, and nothing generic
 * ever sees a raw `BLOCKED` or `succeeded`. That is a promise the type system
 * cannot check on its own: the raw fields are plain strings on the item shapes,
 * so a pasted adapter that forwarded one through `ResolvedPR.mergeReadiness`
 * would type-check. This suite drives every registered connector's number
 * resolver over every raw value its platform can produce, plus an unrecognized
 * one and an absent one, and asserts the verdict is either omitted (the tier
 * cannot judge it) or a member of the enum.
 *
 * The driver table is keyed by connector name, in the same shape as
 * `PROVIDER_REMOTES` above: a third provider fails the first case until it
 * declares its own driver. Omission is a valid ANSWER on the wire (`undefined`
 * means preserve), but it must not be a way to skip the QUESTION here, exactly
 * as `verifiesCommitOwnership` cannot be skipped above.
 *
 * Every row stubs EVERY importer method its connector may call, whether or
 * not the row's gate lets the call happen: this suite mocks neither `which`
 * nor `child_process`, and `beforeEach` restores all mocks, so an unstubbed
 * secondary call (Azure's policy evaluations) would spawn the real CLI on a
 * developer machine and degrade silently on CI.
 */
interface ReadinessRow {
  /** The raw item the importer's number resolver answers with. */
  item: unknown;
  /** The per-resolve options the generic layer would forward. */
  options?: PRResolveOptions;
  /** Stub every importer method the connector may call for this row. */
  stub: () => void;
}

interface ReadinessDriver {
  /** Remotes the connector must own, so `remoteFor`-style self-gates pass. */
  remoteUrls: string[];
  /** Rows spanning every platform value, including absent and unrecognized, times every option. */
  rows: ReadinessRow[];
}

const GH_BASE_ITEM = {
  number: 1,
  url: 'https://github.com/owner/repo/pull/1',
  state: 'OPEN',
  isDraft: false,
  headRefName: 'feat',
  baseRefName: 'main',
  updatedAt: '2026-01-01T00:00:00Z',
  isCrossRepository: false,
};

const AZ_BASE_ITEM = {
  number: 1,
  state: 'active',
  isDraft: false,
  headRefName: 'feat',
  baseRefName: 'main',
  updatedAt: '2026-01-01T00:00:00Z',
  isCrossRepository: false,
  projectId: '00000000-0000-4000-8000-000000000001',
};

const BYPASS_COUNTS_AS_READY: PRResolveOptions = { bypassCountsAsReady: true };

/**
 * Every option the GitHub connector may be handed, paired with the answer its
 * bypass probe gives when the option opens it. `null` is "no answer" (the
 * probe failed or the option never opened it); a non-bypassing viewer is not a
 * separate row, because the connector treats it exactly as `null`, and the
 * on/off/false/null and required-context semantics live in
 * branch-pr-resolver.test.ts. `rulesetBypass` is the mode the ruleset reads give
 * a viewer the probe refused, so one row reaches that path too. The probe, the
 * required-status-checks read, and both ruleset reads are stubbed on EVERY
 * row, including the ones whose option never reaches them, for the reason the
 * suite comment gives.
 */
type GhBypassAnswer = {
  viewerCanMergeAsAdmin: boolean;
  requiredStatusCheckContexts: string[] | null;
  branchHasNoClassicRule: boolean;
} | null;
const GH_OPTION_ROWS: Array<{ options: PRResolveOptions | undefined; bypassAnswer: GhBypassAnswer; rulesetBypass?: 'pull_requests_only' }> = [
  { options: undefined, bypassAnswer: null },
  { options: BYPASS_COUNTS_AS_READY, bypassAnswer: { viewerCanMergeAsAdmin: true, requiredStatusCheckContexts: null, branchHasNoClassicRule: true } },
  { options: BYPASS_COUNTS_AS_READY, bypassAnswer: { viewerCanMergeAsAdmin: true, requiredStatusCheckContexts: ['ci'], branchHasNoClassicRule: false } },
  // GitHub answered `branchProtectionRule: null`, so the ruleset reads run.
  { options: BYPASS_COUNTS_AS_READY, bypassAnswer: { viewerCanMergeAsAdmin: false, requiredStatusCheckContexts: null, branchHasNoClassicRule: true }, rulesetBypass: 'pull_requests_only' },
  { options: BYPASS_COUNTS_AS_READY, bypassAnswer: null },
];

function cartesian<T>(...axes: T[][]): T[][] {
  return axes.reduce<T[][]>((rows, axis) => rows.flatMap((row) => axis.map((value) => [...row, value])), [[]]);
}

/** Every shape a `statusCheckRollup` entry can take, with `undefined` meaning "key absent". */
const GH_ROLLUPS: unknown[] = [
  undefined,
  [],
  [{ __typename: 'CheckRun', name: 'ci', status: 'IN_PROGRESS', conclusion: null }],
  [{ __typename: 'CheckRun', name: 'ci', status: 'QUEUED', conclusion: null }],
  [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'SUCCESS' }],
  [{ __typename: 'CheckRun', name: 'ci', status: 'COMPLETED', conclusion: 'FAILURE' }, { __typename: 'CheckRun', name: 'ui', status: 'IN_PROGRESS', conclusion: null }],
  [{ __typename: 'StatusContext', context: 'ci', state: 'PENDING' }],
  [{ __typename: 'StatusContext', context: 'ci', state: 'ERROR' }],
  [{ __typename: 'CheckRun', name: 'ci', status: 'SOMETHING_NEW', conclusion: null }],
  [{ __typename: 'SomethingNew' }],
];

/**
 * Every combination of GitHub's three raw fields and the rollup, with
 * `undefined` meaning "key absent", each run under every option row: without
 * options, and with the bypass option under each answer its probe can give.
 */
function gitHubRows(): ReadinessRow[] {
  const mergeStateStatuses = ['CLEAN', 'HAS_HOOKS', 'UNSTABLE', 'BLOCKED', 'BEHIND', 'DRAFT', 'DIRTY', 'UNKNOWN', 'SOMETHING_NEW', undefined];
  const mergeables = ['MERGEABLE', 'CONFLICTING', 'UNKNOWN', undefined];
  const reviewDecisions = ['APPROVED', 'CHANGES_REQUESTED', 'REVIEW_REQUIRED', '', undefined];
  const items = cartesian<unknown>(mergeStateStatuses, mergeables, reviewDecisions, GH_ROLLUPS).map(
    ([mergeStateStatus, mergeable, reviewDecision, statusCheckRollup]) => ({
      ...GH_BASE_ITEM,
      ...(mergeStateStatus === undefined ? {} : { mergeStateStatus }),
      ...(mergeable === undefined ? {} : { mergeable }),
      ...(reviewDecision === undefined ? {} : { reviewDecision }),
      ...(statusCheckRollup === undefined ? {} : { statusCheckRollup }),
    }),
  );
  return items.flatMap((item) => GH_OPTION_ROWS.map(({ options, bypassAnswer, rulesetBypass }) => ({
    item,
    options,
    stub: () => {
      vi.spyOn(GitHubImporter.prototype, 'resolvePRByNumber').mockResolvedValue(item as never);
      // Stubbed on every row, including the ones whose gate never reaches
      // it (see the suite comment): the real method would spawn `gh`.
      vi.spyOn(GitHubImporter.prototype, 'resolveMergeBypass').mockResolvedValue(bypassAnswer);
      vi.spyOn(GitHubImporter.prototype, 'resolveRequiredStatusChecks').mockResolvedValue({ contexts: null });
      vi.spyOn(GitHubImporter.prototype, 'resolveBranchRules').mockResolvedValue(
        { pullRequestRulesetIds: [1], mergeBlockingRulesetIds: [1], requiredStatusCheckContexts: [] },
      );
      vi.spyOn(GitHubImporter.prototype, 'resolveRulesetBypass').mockResolvedValue(
        { currentUserCanBypass: rulesetBypass ?? 'never' },
      );
    },
  })));
}

const AZ_REVIEWER_TYPE = 'fa4e907d-c16b-4a4c-9dfa-4906e5d171dd';
const AZ_BUILD_TYPE = '0609b952-1397-4640-95ec-e00a01b2c241';
function azEvaluation(status: string, typeId = AZ_BUILD_TYPE, isBlocking = true) {
  return { status, typeId, isBlocking, isEnabled: true, isDeleted: false };
}

/**
 * Every answer the policy evaluations call can give. There is no "off" row:
 * the connector always asks wherever its gate lets the call through.
 */
const AZ_POLICY_ANSWERS: unknown[] = [
  null,
  [],
  [azEvaluation('approved')],
  [azEvaluation('rejected')],
  [azEvaluation('broken')],
  [azEvaluation('queued')],
  [azEvaluation('running')],
  [azEvaluation('notApplicable')],
  [azEvaluation('queued', AZ_REVIEWER_TYPE)],
  [azEvaluation('rejected', AZ_BUILD_TYPE, false)],
  [azEvaluation('somethingNew')],
];

function azureRows(): ReadinessRow[] {
  const mergeStatuses = ['succeeded', 'conflicts', 'rejectedByPolicy', 'failure', 'queued', 'notSet', null, 'somethingNew', undefined];
  return cartesian<unknown>(mergeStatuses, AZ_POLICY_ANSWERS).map(([mergeStatus, policyAnswer]) => {
    const item = { ...AZ_BASE_ITEM, ...(mergeStatus === undefined ? {} : { mergeStatus }) };
    return {
      item,
      options: undefined,
      stub: () => {
        vi.spyOn(AzureDevOpsImporter.prototype, 'resolvePRByNumber').mockResolvedValue(item as never);
        // Stubbed on every row, including the ones whose gate never reaches
        // it (see the suite comment): the real method would spawn `az`.
        vi.spyOn(AzureDevOpsImporter.prototype, 'resolvePolicyEvaluations').mockResolvedValue(
          policyAnswer as never,
        );
      },
    };
  });
}

/** Every `detailed_merge_status` GitLab documents that the fold names, plus none, an unknown one and an absent one. */
const GL_MERGE_STATUSES = [
  'mergeable', 'conflict', 'ci_must_pass', 'ci_still_running', 'not_approved', 'discussions_not_resolved',
  'draft_status', 'need_rebase', 'blocked_status', 'checking', 'unchecked', 'not_open', null, 'something_new', undefined,
];
const GL_PIPELINES = [undefined, null, 'running', 'pending', 'failed', 'canceled', 'success', 'manual'];

function gitLabRows(): ReadinessRow[] {
  return cartesian<unknown>(GL_MERGE_STATUSES, GL_PIPELINES, [false, true]).map(([status, pipeline, hasConflicts]) => {
    const item = {
      iid: 1, state: 'opened', source_branch: 'feature', target_branch: 'main',
      web_url: 'https://gitlab.com/group/project/-/merge_requests/1',
      has_conflicts: hasConflicts,
      ...(status === undefined ? {} : { detailed_merge_status: status }),
      ...(pipeline === undefined ? {} : { head_pipeline: pipeline === null ? null : { id: 7, status: pipeline } }),
    };
    return {
      item,
      options: undefined,
      stub: () => {
        // The project read, then the merge request: the only two calls a number resolve makes.
        vi.spyOn(GitLabClient.prototype, 'request').mockImplementation(async (route: string) => (
          { data: route.includes('/merge_requests/') ? item : { id: 1 } } as never
        ));
      },
    };
  });
}

/**
 * Every check list Bitbucket Cloud's `/mergeability/checks` can answer, plus
 * its 500 (custom checks not readable yet), an unrecognized type and an absent
 * `blocking`.
 */
const BB_CHECK_ANSWERS: Array<Array<Record<string, unknown>> | 'server-error'> = [
  'server-error',
  [],
  [{ type: 'pullrequest_state_check', status: 'PASSED', blocking: true }],
  [{ type: 'git_mergeability_check', status: 'FAILED', blocking: true }],
  [{ type: 'standard_merge_check', status: 'FAILED', blocking: true }],
  [{ type: 'merge_queue_check', status: 'FAILED', blocking: true }],
  [{ type: 'pullrequest_state_check', status: 'FAILED', blocking: true }],
  [{ type: 'standard_merge_check', status: 'FAILED', blocking: false }],
  [{ type: 'something_new', status: 'SOMETHING_NEW' }],
];
const BB_STATUS_STATES = [undefined, 'INPROGRESS', 'SUCCESSFUL', 'FAILED', 'STOPPED', 'SOMETHING_NEW'];

function bitbucketRows(): ReadinessRow[] {
  return cartesian<unknown>(['OPEN', 'MERGED', 'DECLINED', 'SOMETHING_NEW'], [false, true], BB_CHECK_ANSWERS, BB_STATUS_STATES)
    .map(([state, draft, checks, statusState]) => {
      const item = {
        id: 1, state, draft,
        source: { branch: { name: 'feature' }, commit: { hash: 'abcdef123456' }, repository: { full_name: 'owner/repo' } },
        destination: { branch: { name: 'main' }, repository: { full_name: 'owner/repo' } },
        links: { html: { href: 'https://bitbucket.org/owner/repo/pull-requests/1' } },
      };
      const statuses = statusState === undefined ? [] : [{ key: 'build', name: 'build', state: statusState, updated_on: '2026-12-06T00:00:00Z' }];
      return {
        item,
        options: undefined,
        stub: () => {
          // The repository read, then the pull request: the only two `request`s a number resolve makes.
          vi.spyOn(BitbucketClient.prototype, 'request').mockImplementation(async (route: string) => (
            { data: route.includes('/pullrequests/') ? item : { slug: 'repo' }, headers: new Headers(), status: 200 } as never
          ));
          vi.spyOn(BitbucketClient.prototype, 'paginate').mockImplementation(async (route: string) => {
            if (route.endsWith('/mergeability/checks')) {
              if (checks === 'server-error') throw new BitbucketHttpError(500, 'custom checks unavailable', undefined);
              return checks as never;
            }
            return statuses as never;
          });
        },
      };
    });
}

const READINESS_DRIVERS: Record<string, ReadinessDriver> = {
  GitHub: { remoteUrls: PROVIDER_REMOTES.github, rows: gitHubRows() },
  'Azure DevOps': { remoteUrls: PROVIDER_REMOTES.azure, rows: azureRows() },
  GitLab: { remoteUrls: PROVIDER_REMOTES.gitlab.slice(0, 1), rows: gitLabRows() },
  Bitbucket: { remoteUrls: PROVIDER_REMOTES.bitbucket.slice(0, 1), rows: bitbucketRows() },
};

describe('every registered connector reports merge readiness from the normalized enum', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    remotes.urls = null;
  });

  it('every registered connector has a readiness driver here', () => {
    for (const connector of registeredPRConnectors) {
      expect(
        READINESS_DRIVERS[connector.name],
        `${connector.name} has no readiness driver in this test. Add one carrying every raw `
        + 'platform value its resolvers may see, so the gate can prove it never leaks a raw string.',
      ).toBeDefined();
    }
  });

  it.each(registeredPRConnectors.map((connector) => [connector.name, connector] as const))(
    '%s never returns a raw platform readiness string',
    async (name, connector) => {
      const driver = READINESS_DRIVERS[name];
      expect(driver).toBeDefined();
      expect(connector.resolveByNumber).toBeDefined();
      remotes.urls = driver.remoteUrls;
      const verdicts = new Set<unknown>();
      for (const row of driver.rows) {
        row.stub();
        const resolvedPr = await connector.resolveByNumber!('C:/repo', 1, row.options);
        const rowLabel = `${JSON.stringify(row.item)} with options ${JSON.stringify(row.options)}`;
        expect(resolvedPr, `${name} resolved nothing for ${rowLabel}`).not.toBeNull();
        const verdict = resolvedPr?.mergeReadiness;
        verdicts.add(verdict);
        expect(
          verdict === undefined || (PR_MERGE_READINESS_VALUES as readonly string[]).includes(verdict),
          `${name} returned mergeReadiness ${String(verdict)} for ${rowLabel}`,
        ).toBe(true);
      }
      // Not vacuous, and not partial: a connector that omits the verdict for
      // every input would pass the loop above, so deleting the mapping must
      // fail here, and a member of the enum that no input can reach is a chip
      // word that never lights up (before branch-policy evaluation, Azure could
      // not reach `ready`; before the check rollup, neither host could reach
      // `queued` or `running`).
      for (const value of PR_MERGE_READINESS_VALUES) {
        expect(verdicts.has(value), `${name} never reports ${value}`).toBe(true);
      }
    },
  );
});
