/**
 * The Bitbucket pull request connector over a stubbed REST API, for Bitbucket Cloud
 * (bitbucket.org, `api.bitbucket.org/2.0`) and Bitbucket Data Center (a server the
 * customer runs, `/rest/api/1.0`): which pull request a branch, number or commit
 * resolves to, what its checks and logs read, what a create sends, and how each
 * Bitbucket answer becomes one of the shared errors the linker and the Create
 * button act on. A wrong mapping clears a task's link (a refusal read as "no PR")
 * or sends the user to the wrong fix.
 *
 * Bodies follow Bitbucket's published REST shapes. The board client, the remote
 * parser and the error classes are the real ones; only `fetch`, the saved sign-ins,
 * the git remotes and the local base-history check are stood in for.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UNNAMED_FORK_REPOSITORY } from '../../src/shared/types';
import type { BitbucketCredential } from '../../src/main/boards/adapters/bitbucket/credential-store';
import type { PRMergeReadiness } from '../../src/main/pr/shared/pr-connector';

const state = vi.hoisted(() => ({
  remotes: [] as readonly string[] | null,
  credentials: {} as Record<string, BitbucketCredential>,
  routes: [] as Array<{ method: string; path: RegExp; status?: number; body: unknown; when?: (url: URL) => boolean }>,
  requests: [] as Array<{ method: string; url: string; body: string | null; headers: Record<string, string> }>,
}));

vi.mock('../../src/main/git/git-remotes', () => ({
  readRemoteUrls: async () => state.remotes,
  invalidateRemoteUrlsCache: () => {},
}));
const saveBitbucketCredential = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('../../src/main/boards/adapters/bitbucket/credential-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/boards/adapters/bitbucket/credential-store')>()),
  cachedBitbucketCredentials: async () => state.credentials,
  saveBitbucketCredential,
}));
const reportHandledError = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError }));

// Base history is git's answer about a local checkout, covered with the GitHub
// connector that shares it. Here it is a spy that keeps every candidate unless a
// test says otherwise, so what the connector hands it can be read.
const dropCandidates = vi.hoisted(() => vi.fn(async (
  _repoCwd: string,
  _commitSha: string,
  items: unknown[],
  _options: { isMerged: (candidate: unknown) => boolean; baseRefOf: (candidate: unknown) => string | undefined },
) => items));
vi.mock('../../src/main/pr/shared/pr-base-history', () => ({ dropCandidatesSharingBaseHistory: dropCandidates }));

import {
  bitbucketPRConnector,
  clearBitbucketRepositoriesSeen,
  foldCloudMergeReadiness,
  foldDataCenterMergeReadiness,
  resetRefusedBitbucketSignIns,
  type CloudMergeCheckRaw,
  type CloudStatusRaw,
  type DataCenterBuildStatsRaw,
  type DataCenterMergeRaw,
} from '../../src/main/pr/adapters/bitbucket/bitbucket-connector';
import { prReporter } from '../../src/main/pr/pr-report';
import { PRCreateError, PRResolverTransientError, PRResolverUnavailableError, PRSignInRequiredError } from '../../src/main/pr/shared/pr-errors';

const CLOUD_TOKEN: BitbucketCredential = {
  site: 'https://bitbucket.org', method: 'api-token', secret: 'ATATT-test', email: 'dev@example.com',
  account: 'dev', savedAt: '2026-12-06T00:00:00.000Z',
};
const DATA_CENTER_TOKEN: BitbucketCredential = {
  site: 'https://bitbucket.example.com', method: 'http-token', secret: 'bbdc-test-token',
  account: 'dev', savedAt: '2026-12-06T00:00:00.000Z',
};

const HEAD_SHA = 'abcdef1234567890abcdef1234567890abcdef12';
const OTHER_SHA = '0123456789abcdef0123456789abcdef01234567';
const RECONNECT = 'Reconnect Bitbucket in Backlog > Import Tasks.';

interface Shape {
  id?: number;
  state?: string;
  draft?: boolean;
  branch?: string;
  base?: string;
  headSha?: string;
  mergeSha?: string;
  fork?: boolean;
  updated?: string;
}

function withDefaults(shape: Shape): Required<Omit<Shape, 'mergeSha'>> & { mergeSha?: string } {
  return {
    id: 31, state: 'OPEN', draft: false, branch: 'feature', base: 'main', headSha: HEAD_SHA,
    fork: false, updated: '2026-12-01T00:00:00.000Z', ...shape,
  };
}

/** A pull request as Bitbucket Cloud 2.0 answers it (hashes cut to 12 characters, as Cloud does). */
function cloudPullRequest(shape: Shape = {}): Record<string, unknown> {
  const pull = withDefaults(shape);
  return {
    type: 'pullrequest',
    id: pull.id,
    state: pull.state,
    draft: pull.draft,
    source: {
      branch: { name: pull.branch },
      commit: { hash: pull.headSha.slice(0, 12) },
      repository: { full_name: pull.fork ? 'fork/repo' : 'ws/repo' },
    },
    destination: { branch: { name: pull.base }, repository: { full_name: 'ws/repo' } },
    ...(pull.mergeSha ? { merge_commit: { hash: pull.mergeSha.slice(0, 12) } } : {}),
    links: { html: { href: `https://bitbucket.org/ws/repo/pull-requests/${pull.id}` } },
    updated_on: pull.updated,
  };
}

/** A pull request as Bitbucket Data Center answers it. */
function dataCenterPullRequest(shape: Shape = {}): Record<string, unknown> {
  const pull = withDefaults(shape);
  const repository = { slug: 'repo', project: { key: 'PROJ' } };
  return {
    id: pull.id,
    version: 1,
    state: pull.state,
    draft: pull.draft,
    fromRef: {
      id: `refs/heads/${pull.branch}`,
      displayId: pull.branch,
      latestCommit: pull.headSha,
      repository: pull.fork ? { slug: 'repo', project: { key: '~fork' } } : repository,
    },
    toRef: { id: `refs/heads/${pull.base}`, displayId: pull.base, latestCommit: OTHER_SHA, repository },
    ...(pull.mergeSha ? { properties: { mergeCommit: { id: pull.mergeSha, displayId: pull.mergeSha.slice(0, 11) } } } : {}),
    links: { self: [{ href: `https://bitbucket.example.com/projects/PROJ/repos/repo/pull-requests/${pull.id}` }] },
    updatedDate: Date.parse(pull.updated),
  };
}

interface Flavor {
  label: string;
  remotes: string[];
  credential: BitbucketCredential;
  host: string;
  apiRoot: string;
  authorization: string;
  repository: RegExp;
  repositoryBody: unknown;
  repositoryLabel: string;
  pullRequestRoute: (number: number) => RegExp;
  listRoute: RegExp;
  commitRoute: RegExp;
  rawPullRequest: (shape?: Shape) => Record<string, unknown>;
  page: (values: unknown[]) => unknown;
  forbidden: { body: unknown; message: string };
  unauthorized: unknown;
  createRoute: RegExp;
  createRefusal: { status: number; body: unknown; message: string };
  createdBody: (number: number) => unknown;
  webPullRequestUrl: (number: number) => string;
  /** Answers what a verdict for pull request `number` reads, saying the merge is ready. */
  answerReady: (number: number) => void;
  /** Answers the list so that the first page is `first` and a second page holds `second`. */
  answerTwoPages: (first: unknown[], second: unknown[]) => void;
}

function answer(method: string, path: RegExp, body: unknown, status = 200, when?: (url: URL) => boolean): void {
  // Newest first, so a test overrides what the flavor's setup answered.
  state.routes.unshift({ method, path, body, status, when });
}

const CLOUD: Flavor = {
  label: 'Cloud',
  remotes: ['git@bitbucket.org:ws/repo.git'],
  credential: CLOUD_TOKEN,
  host: 'bitbucket.org',
  apiRoot: 'https://api.bitbucket.org/2.0',
  authorization: `Basic ${Buffer.from('dev@example.com:ATATT-test', 'utf8').toString('base64')}`,
  repository: /\/2\.0\/repositories\/ws\/repo$/,
  repositoryBody: { type: 'repository', full_name: 'ws/repo', slug: 'repo' },
  repositoryLabel: 'ws/repo',
  pullRequestRoute: (number) => new RegExp(`/2\\.0/repositories/ws/repo/pullrequests/${number}$`),
  listRoute: /\/2\.0\/repositories\/ws\/repo\/pullrequests$/,
  commitRoute: /\/2\.0\/repositories\/ws\/repo\/commit\/[0-9a-f]+\/pullrequests$/,
  rawPullRequest: cloudPullRequest,
  page: (values) => ({ pagelen: 50, page: 1, size: values.length, values }),
  forbidden: {
    body: { type: 'error', error: { message: 'Your credentials lack one or more required privilege scopes.' } },
    message: 'Your credentials lack one or more required privilege scopes.',
  },
  unauthorized: { type: 'error', error: { message: 'Invalid credentials' } },
  createRoute: /\/2\.0\/repositories\/ws\/repo\/pullrequests$/,
  createRefusal: {
    status: 400,
    body: { type: 'error', error: { message: 'There are no changes to be pulled' } },
    message: 'There are no changes to be pulled',
  },
  createdBody: (number) => ({ type: 'pullrequest', id: number, links: { html: { href: `https://bitbucket.org/ws/repo/pull-requests/${number}` } } }),
  webPullRequestUrl: (number) => `https://bitbucket.org/ws/repo/pull-requests/${number}`,
  answerReady: (number) => {
    answer('GET', new RegExp(`/pullrequests/${number}/mergeability/checks$`), { values: [] });
    answer('GET', new RegExp(`/pullrequests/${number}/statuses$`), { values: [] });
  },
  answerTwoPages: (first, second) => {
    answer('GET', CLOUD.listRoute, {
      values: second,
    }, 200, (url) => url.searchParams.get('page') === '2');
    answer('GET', CLOUD.listRoute, {
      values: first,
      next: 'https://api.bitbucket.org/2.0/repositories/ws/repo/pullrequests?page=2&pagelen=50',
    }, 200, (url) => url.searchParams.get('page') === null);
  },
};

const DATA_CENTER: Flavor = {
  label: 'Data Center',
  remotes: ['https://bitbucket.example.com/scm/proj/repo.git'],
  credential: DATA_CENTER_TOKEN,
  host: 'bitbucket.example.com',
  apiRoot: 'https://bitbucket.example.com/rest/api/1.0',
  authorization: 'Bearer bbdc-test-token',
  repository: /\/rest\/api\/1\.0\/projects\/PROJ\/repos\/repo$/,
  repositoryBody: { slug: 'repo', id: 1, project: { key: 'PROJ' } },
  repositoryLabel: 'PROJ/repo',
  pullRequestRoute: (number) => new RegExp(`/projects/PROJ/repos/repo/pull-requests/${number}$`),
  listRoute: /\/rest\/api\/1\.0\/projects\/PROJ\/repos\/repo\/pull-requests$/,
  commitRoute: /\/rest\/api\/1\.0\/projects\/PROJ\/repos\/repo\/commits\/[0-9a-f]+\/pull-requests$/,
  rawPullRequest: dataCenterPullRequest,
  page: (values) => ({ size: values.length, limit: 100, isLastPage: true, values, start: 0 }),
  forbidden: {
    body: { errors: [{ context: null, message: 'You are not permitted to access this resource', exceptionName: 'com.atlassian.bitbucket.AuthorisationException' }] },
    message: 'You are not permitted to access this resource',
  },
  unauthorized: { errors: [{ context: null, message: 'Authentication failed. Please check your credentials and try again.' }] },
  createRoute: /\/rest\/api\/1\.0\/projects\/PROJ\/repos\/repo\/pull-requests$/,
  createRefusal: {
    status: 409,
    body: { errors: [{ context: null, message: 'Only one pull request may be open for a given source and target branch', exceptionName: 'com.atlassian.bitbucket.pull.DuplicatePullRequestException' }] },
    message: 'Only one pull request may be open for a given source and target branch',
  },
  createdBody: (number) => ({
    id: number, version: 0,
    links: { self: [{ href: `https://bitbucket.example.com/projects/PROJ/repos/repo/pull-requests/${number}` }] },
  }),
  webPullRequestUrl: (number) => `https://bitbucket.example.com/projects/PROJ/repos/repo/pull-requests/${number}`,
  answerReady: (number) => {
    answer('GET', new RegExp(`/pull-requests/${number}/merge$`), { canMerge: true, conflicted: false, vetoes: [] });
    answer('GET', /\/rest\/build-status\/1\.0\/commits\/stats\/[0-9a-f]+$/, { successful: 1, failed: 0, inProgress: 0, cancelled: 0 });
  },
  answerTwoPages: (first, second) => {
    answer('GET', DATA_CENTER.listRoute, { values: second, isLastPage: true, start: 100 }, 200, (url) => url.searchParams.get('start') === '100');
    answer('GET', DATA_CENTER.listRoute, { values: first, isLastPage: false, nextPageStart: 100, start: 0 }, 200, (url) => url.searchParams.get('start') === '0');
  },
};

const FLAVORS: Flavor[] = [CLOUD, DATA_CENTER];

function useFlavor(flavor: Flavor): void {
  state.remotes = flavor.remotes;
  state.credentials = { [flavor.credential.site]: flavor.credential };
  state.routes = [];
  answer('GET', flavor.repository, flavor.repositoryBody);
}

const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = new URL(String(input));
  const method = init?.method ?? 'GET';
  state.requests.push({
    method,
    url: url.toString(),
    body: typeof init?.body === 'string' ? init.body : null,
    headers: { ...(init?.headers as Record<string, string> | undefined) },
  });
  const route = state.routes.find((candidate) => candidate.method === method && candidate.path.test(url.pathname) && (candidate.when ? candidate.when(url) : true));
  if (!route) return new Response('{"type":"error","error":{"message":"Resource not found"}}', { status: 404 });
  const text = typeof route.body === 'string' ? route.body : JSON.stringify(route.body);
  return new Response(text, { status: route.status ?? 200, headers: { 'retry-after': '0' } });
}) as typeof fetch;

function getsEndingWith(suffix: string): Array<{ method: string; url: string }> {
  return state.requests.filter((request) => request.method === 'GET' && new URL(request.url).pathname.endsWith(suffix));
}

beforeEach(() => {
  vi.stubGlobal('fetch', fakeFetch);
  clearBitbucketRepositoriesSeen();
  resetRefusedBitbucketSignIns();
  state.remotes = [];
  state.credentials = {};
  state.routes = [];
  state.requests = [];
  reportHandledError.mockReset();
  saveBitbucketCredential.mockClear();
  dropCandidates.mockReset();
  dropCandidates.mockImplementation(async (_repoCwd, _commitSha, items) => items);
  prReporter.reset();
});

describe.each(FLAVORS)('$label sign-in and refusals', (flavor) => {
  beforeEach(() => useFlavor(flavor));

  it('names the server to connect when no sign-in is saved for it, sends nothing, and never reads as "no PR"', async () => {
    state.credentials = {};
    const error = await bitbucketPRConnector.resolveByNumber!('/repo', 31).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PRSignInRequiredError);
    expect(error).toBeInstanceOf(PRResolverUnavailableError);
    expect((error as PRSignInRequiredError).host).toBe(flavor.host);
    expect((error as Error).message).toBe(`Connect ${flavor.host} in Backlog > Import Tasks.`);
    expect(state.requests).toEqual([]);
  });

  it('reads a refused sign-in (401) as one to connect again', async () => {
    answer('GET', flavor.repository, flavor.unauthorized, 401);
    await expect(bitbucketPRConnector.resolveByNumber!('/repo', 31)).rejects.toBeInstanceOf(PRSignInRequiredError);
  });

  it('shows Bitbucket\'s own words for a 403 with where to reconnect, and does not ask to connect', async () => {
    answer('GET', flavor.repository, flavor.forbidden.body, 403);
    const error = await bitbucketPRConnector.resolveByNumber!('/repo', 31).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PRResolverUnavailableError);
    expect(error).not.toBeInstanceOf(PRSignInRequiredError);
    expect((error as Error).message).toBe(`${flavor.forbidden.message} ${RECONNECT}`);
  });

  it('says Bitbucket refused when a 403 carries no words of its own', async () => {
    answer('GET', flavor.repository, '', 403);
    const error = await bitbucketPRConnector.resolveByNumber!('/repo', 31).catch((caught: unknown) => caught);
    expect((error as Error).message).toBe(`Bitbucket refused this sign-in. ${RECONNECT}`);
  });

  // Bitbucket answers 404 for a private repository the sign-in cannot see: that is not "no PR".
  it('reads a repository it cannot open as unavailable, never as a clean miss', async () => {
    state.routes = [];
    const error = await bitbucketPRConnector.resolveByNumber!('/repo', 31).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PRResolverUnavailableError);
    expect(error).not.toBeInstanceOf(PRSignInRequiredError);
    expect((error as Error).message).toBe(`No repository ${flavor.repositoryLabel} on ${flavor.host} that this Bitbucket sign-in can open. ${RECONNECT}`);
  });

  it('reads a missing pull request in a repository it can open as no PR', async () => {
    await expect(bitbucketPRConnector.resolveByNumber!('/repo', 99)).resolves.toBeNull();
  });

  it('reads a rate limit (429) as transient so the link stays', async () => {
    answer('GET', flavor.repository, { message: 'Too many requests' }, 429);
    await expect(bitbucketPRConnector.resolveByNumber!('/repo', 31)).rejects.toBeInstanceOf(PRResolverTransientError);
  });

  it('reads a server that keeps failing (5xx) as transient so the link stays', async () => {
    answer('GET', flavor.repository, { message: 'Service unavailable' }, 503);
    await expect(bitbucketPRConnector.resolveByNumber!('/repo', 31)).rejects.toBeInstanceOf(PRResolverTransientError);
  });

  it('reads a page that is not Bitbucket\'s JSON (a proxy\'s sign-in page) as transient, with no report', async () => {
    answer('GET', flavor.pullRequestRoute(31), '<html>sign in to the proxy</html>');
    await expect(bitbucketPRConnector.resolveByNumber!('/repo', 31)).rejects.toBeInstanceOf(PRResolverTransientError);
    expect(reportHandledError).not.toHaveBeenCalled();
  });

  it('reads an answer with no pull request id as transient, never as a PR with a blank number', async () => {
    answer('GET', flavor.pullRequestRoute(31), { state: 'OPEN' });
    await expect(bitbucketPRConnector.resolveByNumber!('/repo', 31)).rejects.toBeInstanceOf(PRResolverTransientError);
  });

  // A throw of this class read as "no PR" would unlink a PR the task has (Sentry DESKTOP-6J).
  it('reports a well-formed answer of the wrong shape with fixed words only, and keeps the link by reading it as transient', async () => {
    answer('GET', flavor.listRoute, { ...(flavor.page([null]) as Record<string, unknown>) });
    await expect(bitbucketPRConnector.resolveForBranch('/repo', 'fix-acme-billing')).rejects.toBeInstanceOf(PRResolverTransientError);
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    const tags = reportHandledError.mock.calls[0][1] as Record<string, string>;
    expect(tags).toMatchObject({ provider: 'bitbucket', stage: 'pr_branch', error_name: 'TypeError' });
    expect(JSON.stringify(reportHandledError.mock.calls[0])).not.toContain('fix-acme-billing');
  });

  // The refresh poll keeps the link and shows nobody anything, so its defect is a warning.
  it.each([
    ['refresh_poll', 'warning', 'background'],
    ['link_pass', 'warning', 'background'],
    ['person', 'error', 'person'],
    ['agent', 'error', 'person'],
    [undefined, 'error', 'person'],
  ] as const)('reports a defect for caller %s at %s, requested by %s', async (lookupCaller, level, requestedBy) => {
    answer('GET', flavor.listRoute, { ...(flavor.page([null]) as Record<string, unknown>) });
    await expect(bitbucketPRConnector.resolveForBranch('/repo', 'feature', undefined, { lookupCaller })).rejects.toBeInstanceOf(PRResolverTransientError);
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    const tags = reportHandledError.mock.calls[0][1] as Record<string, string>;
    expect(tags).toMatchObject({ provider: 'bitbucket', stage: 'pr_branch', error_name: 'TypeError', requested_by: requestedBy });
    if (lookupCaller) expect(tags.caller).toBe(lookupCaller);
    else expect(tags).not.toHaveProperty('caller');
    expect(reportHandledError.mock.calls[0][4]).toBe(level);
  });

  it('reads a list that is not a list as transient', async () => {
    answer('GET', flavor.listRoute, { values: 'nope' });
    await expect(bitbucketPRConnector.resolveForBranch('/repo', 'feature')).rejects.toBeInstanceOf(PRResolverTransientError);
  });

  it('asks the repository once per poll window, not on every read', async () => {
    await bitbucketPRConnector.resolveByNumber!('/repo', 99);
    await bitbucketPRConnector.resolveByNumber!('/repo', 98);
    const repositoryReads = state.requests.filter((request) => flavor.repository.test(new URL(request.url).pathname));
    expect(repositoryReads).toHaveLength(1);
  });

  it('signs in with the saved token the way its server takes it, and never renews a token', async () => {
    // An API token or HTTP access token never refreshes, whatever expiry fields it carries.
    state.credentials = { [flavor.credential.site]: { ...flavor.credential, refreshToken: 'refresh', expiresAt: '2000-01-01T00:00:00.000Z' } };
    answer('GET', flavor.pullRequestRoute(31), flavor.rawPullRequest({ state: 'MERGED' }));
    await expect(bitbucketPRConnector.resolveByNumber!('/repo', 31)).resolves.toMatchObject({ number: 31, state: 'merged' });
    expect(state.requests.length).toBeGreaterThan(0);
    for (const request of state.requests) {
      expect(request.url.startsWith(flavor.apiRoot)).toBe(true);
      expect(request.headers.Authorization).toBe(flavor.authorization);
    }
    expect(saveBitbucketCredential).not.toHaveBeenCalled();
  });

  it('resolves nothing on a repository Bitbucket does not host', async () => {
    state.remotes = ['https://github.com/owner/repo.git'];
    await expect(bitbucketPRConnector.resolveForBranch('/repo', 'feature')).resolves.toBeNull();
    await expect(bitbucketPRConnector.resolveByNumber!('/repo', 31)).resolves.toBeNull();
    expect(state.requests).toEqual([]);
  });

  it('resolves nothing when git has no remote list for the folder', async () => {
    state.remotes = null;
    await expect(bitbucketPRConnector.resolveByNumber!('/repo', 31)).resolves.toBeNull();
    expect(state.requests).toEqual([]);
  });

  // A task's pull request in another repository: the checkout's remote says nothing about it.
  it('reads a pull request by its URL in the repository the URL names, whatever the checkout\'s remote is', async () => {
    state.remotes = ['https://github.com/owner/repo.git'];
    answer('GET', flavor.pullRequestRoute(31), flavor.rawPullRequest({ state: 'MERGED' }));
    await expect(bitbucketPRConnector.resolveByUrl!(flavor.webPullRequestUrl(31), '/repo'))
      .resolves.toMatchObject({ number: 31, state: 'merged' });
    await expect(bitbucketPRConnector.resolveByUrl!(flavor.webPullRequestUrl(99), '/repo')).resolves.toBeNull();
  });

  it('asks for a sign-in on the URL\'s server, never reading a missing one as "no PR"', async () => {
    state.credentials = {};
    await expect(bitbucketPRConnector.resolveByUrl!(flavor.webPullRequestUrl(31), '/repo'))
      .rejects.toBeInstanceOf(PRSignInRequiredError);
    expect(state.requests).toEqual([]);
  });
});

describe('commit lookup refusals', () => {
  it('reads Cloud\'s 202 (commits still indexing) as transient, never as a commit in no pull request', async () => {
    useFlavor(CLOUD);
    answer('GET', CLOUD.commitRoute, {}, 202);
    await expect(bitbucketPRConnector.resolveByCommit!('/repo', HEAD_SHA, 'feature')).rejects.toBeInstanceOf(PRResolverTransientError);
  });
});

describe.each(FLAVORS)('$label pull request state', (flavor) => {
  beforeEach(() => useFlavor(flavor));

  // SUPERSEDED is a Cloud state only: Data Center answers OPEN, MERGED and DECLINED.
  const states: Array<[string, boolean, string]> = [
    ['OPEN', false, 'open'],
    ['OPEN', true, 'draft'],
    ['MERGED', false, 'merged'],
    ['DECLINED', false, 'closed'],
    ...(flavor.label === 'Cloud' ? [['SUPERSEDED', false, 'closed'] as [string, boolean, string]] : []),
  ];
  it.each(states)('shows %s (draft %s) as %s', async (rawState, draft, expected) => {
    answer('GET', flavor.pullRequestRoute(31), flavor.rawPullRequest({ state: rawState, draft }));
    flavor.answerReady(31);
    const resolved = await bitbucketPRConnector.resolveByNumber!('/repo', 31);
    expect(resolved).toMatchObject({ number: 31, state: expected, url: flavor.webPullRequestUrl(31), baseRefName: 'main' });
    // Only an open pull request gets a verdict, so a merged one costs no merge read.
    expect(resolved && 'mergeReadiness' in resolved).toBe(rawState === 'OPEN');
  });

  it('keeps the update time, as an ISO time, for the linker\'s newest-first choice', async () => {
    answer('GET', flavor.pullRequestRoute(31), flavor.rawPullRequest({ state: 'MERGED', updated: '2026-12-03T10:20:30.000Z' }));
    await expect(bitbucketPRConnector.resolveByNumber!('/repo', 31)).resolves.toMatchObject({ updatedAt: '2026-12-03T10:20:30.000Z' });
  });
});

/**
 * #1397: the head a task stores for a pull request from a fork. Bitbucket does
 * not say who may push to a fork, so `maintainerCanPush` is always null. A fork
 * the answer does not name (a deleted one) has no head, so a stored head is kept
 * and the fork is never read as origin's own branch.
 */
describe.each(FLAVORS)('$label pull request head', (flavor) => {
  beforeEach(() => useFlavor(flavor));

  // Cloud cuts the hash to 12 characters, Data Center gives the whole one.
  const expectedSha = flavor.label === 'Cloud' ? HEAD_SHA.slice(0, 12) : HEAD_SHA;
  const forkRepository = flavor.label === 'Cloud' ? 'fork/repo' : '~fork/repo';

  it('a pull request inside the repository has the sha and branch, no repository and no push answer', async () => {
    answer('GET', flavor.pullRequestRoute(31), flavor.rawPullRequest({ state: 'MERGED' }));
    const resolved = await bitbucketPRConnector.resolveByNumber!('/repo', 31);
    expect(resolved?.head).toEqual({ sha: expectedSha, branch: 'feature', repository: null, maintainerCanPush: null });
  });

  it('a pull request from a fork names the fork\'s repository and leaves the push answer unknown', async () => {
    answer('GET', flavor.pullRequestRoute(31), flavor.rawPullRequest({ state: 'MERGED', fork: true, branch: 'fork-branch' }));
    const resolved = await bitbucketPRConnector.resolveByNumber!('/repo', 31);
    expect(resolved?.head).toEqual({ sha: expectedSha, branch: 'fork-branch', repository: forkRepository, maintainerCanPush: null });
  });

  it('a pull request from a fork the answer does not name is an unnamed fork, never a same-repository head', async () => {
    const raw = flavor.rawPullRequest({ state: 'MERGED', fork: true });
    const side = flavor.label === 'Cloud' ? (raw.source as Record<string, unknown>) : (raw.fromRef as Record<string, unknown>);
    delete side.repository;
    answer('GET', flavor.pullRequestRoute(31), raw);
    const resolved = await bitbucketPRConnector.resolveByNumber!('/repo', 31);
    expect(resolved).toMatchObject({ number: 31, state: 'merged' });
    expect(resolved?.head?.repository).toBe(UNNAMED_FORK_REPOSITORY);
  });
});

describe('bitbucketPRConnector.headRepositoryUrl', () => {
  it.each([
    ['a Cloud https remote', CLOUD, 'https://bitbucket.org/ws/repo.git', 'fork/repo', 'https://bitbucket.org/fork/repo.git'],
    ['a Cloud ssh remote', CLOUD, 'git@bitbucket.org:ws/repo.git', 'fork/repo', 'git@bitbucket.org:fork/repo.git'],
    ['a Data Center https remote', DATA_CENTER, 'https://bitbucket.example.com/scm/proj/repo.git', '~fork/repo', 'https://bitbucket.example.com/scm/~fork/repo.git'],
    ['a Data Center ssh remote with a port', DATA_CENTER, 'ssh://git@bitbucket.example.com:7999/proj/repo.git', '~fork/repo', 'ssh://git@bitbucket.example.com:7999/~fork/repo.git'],
  ])('builds the fork URL from %s', async (_label, flavor, originUrl, repository, expected) => {
    useFlavor(flavor);
    expect(bitbucketPRConnector.headRepositoryUrl!(originUrl, repository)).toBe(expected);
  });

  it.each([
    ['an origin on another provider', 'https://github.com/owner/repo.git', 'fork/repo'],
    ['a repository path that climbs out', 'https://bitbucket.org/ws/repo.git', 'fork/../repo'],
  ])('builds nothing for %s', (_label, originUrl, repository) => {
    useFlavor(CLOUD);
    expect(bitbucketPRConnector.headRepositoryUrl!(originUrl, repository)).toBeNull();
  });
});

describe('merge readiness, Cloud', () => {
  const FAILED_BUILD: CloudStatusRaw = { key: 'build', state: 'FAILED', updated_on: '2026-12-06T10:00:00Z' };
  // Real shapes from Bitbucket's published OpenAPI document: pullrequest_mergeability_check
  // requires type, status, required and blocking. A git check Bitbucket could not evaluate is
  // UNKNOWN with no `reason`, which does not mean the pull request is conflict-free. Declared
  // apart from the rows so the fields the fold never reads stay on the fixture.
  const UNKNOWN_GIT_CHECK = { type: 'git_mergeability_check', status: 'UNKNOWN', required: true, blocking: true };
  const FAILED_STANDARD_CHECK = { type: 'standard_merge_check', status: 'FAILED', required: true, blocking: true };
  const rows: Array<[string, { draft: boolean; checks: CloudMergeCheckRaw[] | null; statuses: CloudStatusRaw[] }, PRMergeReadiness]> = [
    ['a stopping git check Bitbucket could not evaluate', { draft: false, checks: [UNKNOWN_GIT_CHECK], statuses: [] }, 'unknown'],
    ['an unevaluated git check beside a failed branch restriction after a build reported', { draft: false, checks: [UNKNOWN_GIT_CHECK, FAILED_STANDARD_CHECK], statuses: [{ key: 'build', state: 'SUCCESSFUL' }] }, 'blocked'],
    ['an unevaluated git check with a failed build', { draft: false, checks: [UNKNOWN_GIT_CHECK], statuses: [FAILED_BUILD] }, 'failing'],
    ['a stopping merge-conflict check', { draft: false, checks: [{ type: 'git_mergeability_check', status: 'FAILED', blocking: true }], statuses: [] }, 'conflicting'],
    ['a conflict that outranks a failed build', { draft: false, checks: [{ type: 'git_mergeability_check', status: 'FAILED', blocking: true }], statuses: [FAILED_BUILD] }, 'conflicting'],
    ['a failed build', { draft: false, checks: [], statuses: [FAILED_BUILD] }, 'failing'],
    ['a stopped build', { draft: false, checks: [], statuses: [{ key: 'build', state: 'STOPPED' }] }, 'failing'],
    ['a failed build on a draft', { draft: true, checks: [], statuses: [FAILED_BUILD] }, 'blocked'],
    ['checks Bitbucket could not compute', { draft: false, checks: null, statuses: [] }, 'unknown'],
    ['a failed build with checks Bitbucket could not compute', { draft: false, checks: null, statuses: [FAILED_BUILD] }, 'failing'],
    ['no check stopping the merge', { draft: false, checks: [{ type: 'pullrequest_state_check', status: 'PASSED', blocking: true }], statuses: [{ key: 'build', state: 'SUCCESSFUL' }] }, 'ready'],
    ['a stopping check that does not block', { draft: false, checks: [{ type: 'standard_merge_check', status: 'FAILED', blocking: false }], statuses: [] }, 'ready'],
    ['no check on a draft', { draft: true, checks: [], statuses: [] }, 'blocked'],
    ['a stopping check while a build runs', { draft: false, checks: [{ type: 'standard_merge_check', status: 'FAILED', blocking: true }], statuses: [{ key: 'build', state: 'INPROGRESS' }] }, 'running'],
    ['a stopping merge queue check', { draft: false, checks: [{ type: 'merge_queue_check', status: 'FAILED', blocking: true }], statuses: [{ key: 'build', state: 'SUCCESSFUL' }] }, 'queued'],
    ['a stopping branch restriction before any build reported', { draft: false, checks: [{ type: 'standard_merge_check', status: 'FAILED', blocking: true }], statuses: [] }, 'queued'],
    ['a stopping branch restriction after a build reported', { draft: false, checks: [{ type: 'standard_merge_check', status: 'FAILED', blocking: true }], statuses: [{ key: 'build', state: 'SUCCESSFUL' }] }, 'blocked'],
    ['a stopping check that does not say whether it blocks', { draft: false, checks: [{ type: 'pullrequest_state_check', status: 'FAILED' }], statuses: [{ key: 'build', state: 'SUCCESSFUL' }] }, 'blocked'],
  ];

  it.each(rows)('folds %s', (_name, input, verdict) => {
    expect(foldCloudMergeReadiness(input)).toBe(verdict);
  });

  describe('read through the connector', () => {
    beforeEach(() => {
      useFlavor(CLOUD);
      answer('GET', CLOUD.pullRequestRoute(31), cloudPullRequest());
    });

    it('lets only a build\'s newest result count, so a re-run that passed clears an old failure', async () => {
      answer('GET', /\/pullrequests\/31\/mergeability\/checks$/, { values: [] });
      answer('GET', /\/pullrequests\/31\/statuses$/, { values: [
        { key: 'build', state: 'FAILED', updated_on: '2026-12-06T10:00:00Z' },
        { key: 'build', state: 'SUCCESSFUL', updated_on: '2026-12-06T11:00:00Z' },
      ] });
      await expect(bitbucketPRConnector.resolveByNumber!('/repo', 31)).resolves.toMatchObject({ mergeReadiness: 'ready' });
    });

    it('reports a conflict from the mergeability checks', async () => {
      answer('GET', /\/pullrequests\/31\/mergeability\/checks$/, { values: [{ type: 'git_mergeability_check', status: 'FAILED', blocking: true }] });
      answer('GET', /\/pullrequests\/31\/statuses$/, { values: [] });
      await expect(bitbucketPRConnector.resolveByNumber!('/repo', 31)).resolves.toMatchObject({ mergeReadiness: 'conflicting' });
    });

    it('reports no verdict when Bitbucket cannot read a custom merge check yet (its 500), and keeps the link', async () => {
      answer('GET', /\/pullrequests\/31\/mergeability\/checks$/, { error: { message: 'Internal' } }, 500);
      answer('GET', /\/pullrequests\/31\/statuses$/, { values: [] });
      await expect(bitbucketPRConnector.resolveByNumber!('/repo', 31)).resolves.toMatchObject({ number: 31, mergeReadiness: 'unknown' });
    });

    it('reads a build status that cannot be read as transient, never as a missing PR', async () => {
      answer('GET', /\/pullrequests\/31\/mergeability\/checks$/, { values: [] });
      answer('GET', /\/pullrequests\/31\/statuses$/, { error: { message: 'Internal' } }, 500);
      await expect(bitbucketPRConnector.resolveByNumber!('/repo', 31)).rejects.toBeInstanceOf(PRResolverTransientError);
    });
  });
});

describe('merge readiness, Data Center', () => {
  const rows: Array<[string, { draft: boolean; merge: DataCenterMergeRaw | null; stats: DataCenterBuildStatsRaw | null }, PRMergeReadiness]> = [
    ['a conflicted merge', { draft: false, merge: { canMerge: false, conflicted: true }, stats: null }, 'conflicting'],
    ['a conflict that outranks a failed build', { draft: false, merge: { conflicted: true }, stats: { failed: 2 } }, 'conflicting'],
    ['a failed build on a mergeable pull request', { draft: false, merge: { canMerge: true, conflicted: false }, stats: { failed: 1 } }, 'failing'],
    ['a failed build when the merge could not be tested', { draft: false, merge: null, stats: { failed: 1 } }, 'failing'],
    ['a failed build on a draft', { draft: true, merge: { canMerge: false, conflicted: false }, stats: { failed: 1 } }, 'blocked'],
    ['a merge that could not be tested', { draft: false, merge: null, stats: null }, 'unknown'],
    ['a cancelled build on a mergeable pull request', { draft: false, merge: { canMerge: true, conflicted: false }, stats: { cancelled: 1 } }, 'failing'],
    ['a merge Bitbucket would take', { draft: false, merge: { canMerge: true, conflicted: false }, stats: { successful: 1 } }, 'ready'],
    ['a merge Bitbucket would take with no build service', { draft: false, merge: { canMerge: true, conflicted: false }, stats: null }, 'ready'],
    ['a merge Bitbucket would take on a draft', { draft: true, merge: { canMerge: true, conflicted: false }, stats: null }, 'blocked'],
    ['a vetoed merge while a build runs', { draft: false, merge: { canMerge: false, conflicted: false, vetoes: [{}] }, stats: { inProgress: 1 } }, 'running'],
    ['a vetoed merge with no build running', { draft: false, merge: { canMerge: false, conflicted: false, vetoes: [{}] }, stats: { successful: 1 } }, 'blocked'],
  ];

  it.each(rows)('folds %s', (_name, input, verdict) => {
    expect(foldDataCenterMergeReadiness(input)).toBe(verdict);
  });

  describe('read through the connector', () => {
    const MERGE = /\/pull-requests\/31\/merge$/;
    const STATS = /\/rest\/build-status\/1\.0\/commits\/stats\/[0-9a-f]+$/;

    beforeEach(() => {
      useFlavor(DATA_CENTER);
      answer('GET', DATA_CENTER.pullRequestRoute(31), dataCenterPullRequest());
    });

    it('reports a conflict from the merge test', async () => {
      answer('GET', MERGE, { canMerge: false, conflicted: true, outcome: 'CONFLICTED', vetoes: [] });
      answer('GET', STATS, { successful: 0, failed: 0, inProgress: 0, cancelled: 0 });
      await expect(bitbucketPRConnector.resolveByNumber!('/repo', 31)).resolves.toMatchObject({ mergeReadiness: 'conflicting' });
    });

    it('reads the build counts of the source commit for a failure', async () => {
      answer('GET', MERGE, { canMerge: true, conflicted: false, vetoes: [] });
      answer('GET', STATS, { successful: 1, failed: 1, inProgress: 0, cancelled: 0 });
      await expect(bitbucketPRConnector.resolveByNumber!('/repo', 31)).resolves.toMatchObject({ mergeReadiness: 'failing' });
      expect(getsEndingWith(`/commits/stats/${HEAD_SHA}`)).toHaveLength(1);
    });

    it('reports no verdict when Bitbucket cannot test the merge now (its 409)', async () => {
      answer('GET', MERGE, { errors: [{ message: 'The pull request is not in a state to be merged' }] }, 409);
      answer('GET', STATS, { successful: 0, failed: 0, inProgress: 0, cancelled: 0 });
      await expect(bitbucketPRConnector.resolveByNumber!('/repo', 31)).resolves.toMatchObject({ number: 31, mergeReadiness: 'unknown' });
    });

    it('reads a server without the build status service as having no builds', async () => {
      answer('GET', MERGE, { canMerge: true, conflicted: false, vetoes: [] });
      await expect(bitbucketPRConnector.resolveByNumber!('/repo', 31)).resolves.toMatchObject({ mergeReadiness: 'ready' });
    });

    it('reads a vetoed merge with a build running as running', async () => {
      answer('GET', MERGE, { canMerge: false, conflicted: false, vetoes: [{ summaryMessage: 'Needs approval' }] });
      answer('GET', STATS, { successful: 0, failed: 0, inProgress: 1, cancelled: 0 });
      await expect(bitbucketPRConnector.resolveByNumber!('/repo', 31)).resolves.toMatchObject({ mergeReadiness: 'running' });
    });

    it('reads a merge test that cannot be read (5xx) as transient', async () => {
      answer('GET', MERGE, { errors: [{ message: 'Internal' }] }, 500);
      await expect(bitbucketPRConnector.resolveByNumber!('/repo', 31)).rejects.toBeInstanceOf(PRResolverTransientError);
    });
  });
});

describe.each(FLAVORS)('$label resolving by branch', (flavor) => {
  beforeEach(() => useFlavor(flavor));

  it('picks the branch\'s own pull request over a fork\'s, then reads it whole for the verdict', async () => {
    answer('GET', flavor.listRoute, flavor.page([
      flavor.rawPullRequest({ id: 40, fork: true, updated: '2026-12-05T00:00:00.000Z' }),
      flavor.rawPullRequest({ id: 31 }),
    ]));
    flavor.answerReady(31);
    await expect(bitbucketPRConnector.resolveForBranch('/repo', 'feature', 'main')).resolves.toMatchObject({
      number: 31, state: 'open', mergeReadiness: 'ready', url: flavor.webPullRequestUrl(31),
    });
  });

  it('never takes a pull request that only a fork opened from the same branch name', async () => {
    answer('GET', flavor.listRoute, flavor.page([flavor.rawPullRequest({ id: 40, fork: true })]));
    await expect(bitbucketPRConnector.resolveForBranch('/repo', 'feature')).resolves.toBeNull();
  });

  it('takes the newest of several pull requests on the branch', async () => {
    answer('GET', flavor.listRoute, flavor.page([
      flavor.rawPullRequest({ id: 31, updated: '2026-12-01T00:00:00.000Z' }),
      flavor.rawPullRequest({ id: 35, updated: '2026-12-05T00:00:00.000Z' }),
    ]));
    flavor.answerReady(35);
    await expect(bitbucketPRConnector.resolveForBranch('/repo', 'feature')).resolves.toMatchObject({ number: 35 });
  });

  it('prefers an open pull request over a newer merged one', async () => {
    answer('GET', flavor.listRoute, flavor.page([
      flavor.rawPullRequest({ id: 31 }),
      flavor.rawPullRequest({ id: 35, state: 'MERGED', updated: '2026-12-05T00:00:00.000Z' }),
    ]));
    flavor.answerReady(31);
    await expect(bitbucketPRConnector.resolveForBranch('/repo', 'feature')).resolves.toMatchObject({ number: 31, state: 'open' });
  });

  it('reads a branch with no pull request as no PR', async () => {
    answer('GET', flavor.listRoute, flavor.page([]));
    await expect(bitbucketPRConnector.resolveForBranch('/repo', 'feature')).resolves.toBeNull();
  });

  it('reads every page of the list, so a pull request past the first page is found', async () => {
    flavor.answerTwoPages(
      [flavor.rawPullRequest({ id: 40, fork: true })],
      [flavor.rawPullRequest({ id: 31 })],
    );
    flavor.answerReady(31);
    await expect(bitbucketPRConnector.resolveForBranch('/repo', 'feature')).resolves.toMatchObject({ number: 31 });
  });
});

describe('resolving by branch, query', () => {
  it('asks Cloud for the branch as the source, in every state, newest first', async () => {
    useFlavor(CLOUD);
    answer('GET', CLOUD.listRoute, CLOUD.page([]));
    await bitbucketPRConnector.resolveForBranch('/repo', 'feature');
    const list = new URL(getsEndingWith('/pullrequests')[0].url);
    expect(list.searchParams.get('q')).toBe('source.branch.name = "feature"');
    expect(list.searchParams.getAll('state')).toEqual(['OPEN', 'MERGED', 'DECLINED', 'SUPERSEDED']);
    expect(list.searchParams.get('sort')).toBe('-updated_on');
  });

  it('quotes a branch name that carries a quote in Cloud\'s filter', async () => {
    useFlavor(CLOUD);
    answer('GET', CLOUD.listRoute, CLOUD.page([]));
    await bitbucketPRConnector.resolveForBranch('/repo', 'feat/"x"');
    const list = new URL(getsEndingWith('/pullrequests')[0].url);
    expect(list.searchParams.get('q')).toBe('source.branch.name = "feat/\\"x\\""');
  });

  it('never follows a next link to another host, so the token goes nowhere else', async () => {
    useFlavor(CLOUD);
    answer('GET', CLOUD.listRoute, {
      values: [cloudPullRequest({ id: 31 })],
      next: 'https://evil.example.com/2.0/repositories/ws/repo/pullrequests?page=2',
    });
    CLOUD.answerReady(31);
    await expect(bitbucketPRConnector.resolveForBranch('/repo', 'feature')).resolves.toMatchObject({ number: 31 });
    expect(state.requests.some((request) => new URL(request.url).host === 'evil.example.com')).toBe(false);
  });

  it('asks Data Center for pull requests going out of the branch, in every state, newest first', async () => {
    useFlavor(DATA_CENTER);
    answer('GET', DATA_CENTER.listRoute, DATA_CENTER.page([]));
    await bitbucketPRConnector.resolveForBranch('/repo', 'feature');
    const list = new URL(getsEndingWith('/pull-requests')[0].url);
    expect(Object.fromEntries(list.searchParams)).toEqual({
      at: 'refs/heads/feature', direction: 'OUTGOING', state: 'ALL', order: 'NEWEST', limit: '100', start: '0',
    });
  });
});

describe.each(FLAVORS)('$label resolving by commit', (flavor) => {
  beforeEach(() => useFlavor(flavor));

  it('finds the open pull request that holds the commit, with no verdict and no merge read', async () => {
    answer('GET', flavor.commitRoute, flavor.page([flavor.rawPullRequest({ id: 31 })]));
    const resolved = await bitbucketPRConnector.resolveByCommit!('/repo', HEAD_SHA, 'feature');
    expect(resolved).toMatchObject({ number: 31, state: 'open' });
    expect(resolved && 'mergeReadiness' in resolved).toBe(false);
    expect(state.requests.some((request) => /\/merge(?:ability\/checks)?$|\/statuses$|\/commits\/stats\//.test(new URL(request.url).pathname))).toBe(false);
  });

  it('never takes a pull request whose merge product the commit is, even when the answer cuts the hash short', async () => {
    answer('GET', flavor.commitRoute, flavor.page([
      flavor.rawPullRequest({ id: 7, state: 'MERGED', headSha: OTHER_SHA, mergeSha: HEAD_SHA }),
    ]));
    await expect(bitbucketPRConnector.resolveByCommit!('/repo', HEAD_SHA, 'feature')).resolves.toBeNull();
  });

  it('keeps a fast-forward merge only for the task on its branch', async () => {
    answer('GET', flavor.commitRoute, flavor.page([
      flavor.rawPullRequest({ id: 7, state: 'MERGED', branch: 'other', headSha: HEAD_SHA }),
    ]));
    await expect(bitbucketPRConnector.resolveByCommit!('/repo', HEAD_SHA, 'feature')).resolves.toBeNull();
    clearBitbucketRepositoriesSeen();
    const owned = await bitbucketPRConnector.resolveByCommit!('/repo', HEAD_SHA, 'other');
    expect(owned).toMatchObject({ number: 7, state: 'merged' });
    expect(owned && 'mergeReadiness' in owned).toBe(false);
  });

  it('hands the base-history check only the pull requests that survived, and honors its verdict', async () => {
    answer('GET', flavor.commitRoute, flavor.page([
      flavor.rawPullRequest({ id: 7, state: 'MERGED', branch: 'feature', headSha: OTHER_SHA }),
      flavor.rawPullRequest({ id: 8, state: 'MERGED', branch: 'feature', headSha: OTHER_SHA, mergeSha: HEAD_SHA }),
    ]));
    await expect(bitbucketPRConnector.resolveByCommit!('/repo', HEAD_SHA, 'feature')).resolves.toMatchObject({ number: 7, state: 'merged' });
    expect(dropCandidates).toHaveBeenCalledTimes(1);
    const [repoCwd, commitSha, items, options] = dropCandidates.mock.calls[0];
    expect(repoCwd).toBe('/repo');
    expect(commitSha).toBe(HEAD_SHA);
    expect(items).toHaveLength(1);
    expect(options.isMerged(items[0])).toBe(true);
    expect(options.baseRefOf(items[0])).toBe('main');

    dropCandidates.mockImplementationOnce(async (_repoCwd, _commitSha, candidates, check) => candidates.filter((candidate) => !check.isMerged(candidate)));
    await expect(bitbucketPRConnector.resolveByCommit!('/repo', HEAD_SHA, 'feature')).resolves.toBeNull();
  });

  it('reads a commit the server does not have as in no pull request', async () => {
    await expect(bitbucketPRConnector.resolveByCommit!('/repo', HEAD_SHA, 'feature')).resolves.toBeNull();
  });

  it('declares that it earns commit ownership itself', () => {
    expect(bitbucketPRConnector.verifiesCommitOwnership).toBe(true);
  });
});

describe('checks and logs, Cloud', () => {
  beforeEach(() => {
    useFlavor(CLOUD);
    answer('GET', CLOUD.pullRequestRoute(31), cloudPullRequest());
  });

  it('lists the newest status per key, a Pipelines result with a readable log and another CI without', async () => {
    answer('GET', /\/pullrequests\/31\/statuses$/, { values: [
      { key: 'build', name: 'Unit', state: 'FAILED', url: 'https://ci.example.com/job/1', updated_on: '2026-12-06T10:00:00Z' },
      { key: 'build', name: 'Unit', state: 'SUCCESSFUL', url: 'https://ci.example.com/job/2', updated_on: '2026-12-06T11:00:00Z' },
      { key: 'pipeline', name: 'Pipeline #57', state: 'INPROGRESS', url: 'https://bitbucket.org/ws/repo/pipelines/results/57', updated_on: '2026-12-06T11:00:00Z' },
      { key: 'jenkins', name: 'Jenkins', state: 'STOPPED', url: 'https://ci.example.com/job/9', updated_on: '2026-12-06T11:00:00Z' },
      { key: 'lint', state: 'WHATEVER', updated_on: '2026-12-06T11:00:00Z' },
    ] });
    const listed = await bitbucketPRConnector.listChecks!('/repo', 31);
    expect(listed?.checksPageUrl).toBe('https://bitbucket.org/ws/repo/pull-requests/31');
    expect(listed?.checks).toEqual([
      { id: 'status-build', name: 'Unit', group: null, url: 'https://ci.example.com/job/2', status: 'passed', hasLog: false },
      { id: 'pipeline-57', name: 'Pipeline #57', group: null, url: 'https://bitbucket.org/ws/repo/pipelines/results/57', status: 'pending', hasLog: true },
      { id: 'status-jenkins', name: 'Jenkins', group: null, url: 'https://ci.example.com/job/9', status: 'failed', hasLog: false },
      { id: 'status-lint', name: 'lint', group: null, url: 'https://bitbucket.org/ws/repo/pull-requests/31', status: 'pending', hasLog: false },
    ]);
  });

  it('lists no checks for a pull request with no statuses', async () => {
    answer('GET', /\/pullrequests\/31\/statuses$/, { values: [] });
    await expect(bitbucketPRConnector.listChecks!('/repo', 31)).resolves.toEqual({
      checks: [], checksPageUrl: 'https://bitbucket.org/ws/repo/pull-requests/31',
    });
  });

  it('lists nothing for a pull request that is not there', async () => {
    await expect(bitbucketPRConnector.listChecks!('/repo', 99)).resolves.toBeNull();
  });

  it('reads every page of statuses', async () => {
    answer('GET', /\/pullrequests\/31\/statuses$/, { values: [{ key: 'second', state: 'SUCCESSFUL', updated_on: '2026-12-06T10:00:00Z' }] }, 200, (url) => url.searchParams.get('page') === '2');
    answer('GET', /\/pullrequests\/31\/statuses$/, {
      values: [{ key: 'first', state: 'FAILED', updated_on: '2026-12-06T10:00:00Z' }],
      next: 'https://api.bitbucket.org/2.0/repositories/ws/repo/pullrequests/31/statuses?page=2&pagelen=50',
    }, 200, (url) => url.searchParams.get('page') === null);
    const listed = await bitbucketPRConnector.listChecks!('/repo', 31);
    expect(listed?.checks.map((check) => [check.id, check.status])).toEqual([['status-first', 'failed'], ['status-second', 'passed']]);
  });

  it('reads the older add-on Pipelines link as a pipeline of this repository with a log', async () => {
    answer('GET', /\/pullrequests\/31\/statuses$/, { values: [
      { key: 'pipeline', name: 'Pipeline #57', state: 'SUCCESSFUL', url: 'https://bitbucket.org/ws/repo/addon/pipelines/home#!/results/57', updated_on: '2026-12-06T11:00:00Z' },
    ] });
    const listed = await bitbucketPRConnector.listChecks!('/repo', 31);
    expect(listed?.checks).toEqual([
      { id: 'pipeline-57', name: 'Pipeline #57', group: null, url: 'https://bitbucket.org/ws/repo/addon/pipelines/home#!/results/57', status: 'passed', hasLog: true },
    ]);
  });

  it('never reads a fork\'s pipeline as this repository\'s build, and asks for no log of it', async () => {
    const forkUrl = 'https://bitbucket.org/someone-else/repo/pipelines/results/57';
    answer('GET', /\/pullrequests\/31\/statuses$/, { values: [
      { key: 'pipeline', name: 'Pipeline #57', state: 'FAILED', url: forkUrl, updated_on: '2026-12-06T11:00:00Z' },
    ] });
    const listed = await bitbucketPRConnector.listChecks!('/repo', 31);
    expect(listed?.checks).toEqual([
      { id: 'status-pipeline', name: 'Pipeline #57', group: null, url: forkUrl, status: 'failed', hasLog: false },
    ]);

    const requestsBefore = state.requests.length;
    await expect(bitbucketPRConnector.fetchCheckLog!('/repo', 31, listed!.checks[0], 2000)).resolves.toBeNull();
    expect(state.requests.length).toBe(requestsBefore);
  });

  describe('a Pipelines log', () => {
    const CHECK ={ id: 'pipeline-57', name: 'Pipeline #57', group: null, url: null, status: 'failed' as const, hasLog: true };
    const LOG = [
      '2026-12-06T17:18:16.689Z Cloning into /repo',
      '2026-12-06T17:18:17.000Z npm test',
      '2026-12-06T17:18:48.000Z FAIL src/a.test.ts: expected 2, got 3',
      '',
    ].join('\n');

    beforeEach(() => {
      answer('GET', /\/pipelines\/57$/, { type: 'pipeline', uuid: '{pipe-uuid}', build_number: 57 });
    });

    it('reads the failed step\'s log, without its timestamps', async () => {
      answer('GET', /\/pipelines\/%7Bpipe-uuid%7D\/steps$/, { values: [
        { uuid: '{step-1}', state: { name: 'COMPLETED', result: { name: 'SUCCESSFUL' } } },
        { uuid: '{step-2}', state: { name: 'COMPLETED', result: { name: 'FAILED' } } },
        { uuid: '{step-3}', state: { name: 'PENDING' } },
      ] });
      answer('GET', /\/steps\/%7Bstep-2%7D\/log$/, LOG);
      await expect(bitbucketPRConnector.fetchCheckLog!('/repo', 31, CHECK, 2000)).resolves.toBe(
        'Cloning into /repo\nnpm test\nFAIL src/a.test.ts: expected 2, got 3',
      );
      expect(state.requests.some((request) => request.url.includes('%7Bstep-1%7D') || request.url.includes('%7Bstep-3%7D'))).toBe(false);
    });

    it('reads the last step when none failed', async () => {
      answer('GET', /\/pipelines\/%7Bpipe-uuid%7D\/steps$/, { values: [
        { uuid: '{step-1}', state: { name: 'COMPLETED', result: { name: 'SUCCESSFUL' } } },
        { uuid: '{step-2}', state: { name: 'COMPLETED', result: { name: 'SUCCESSFUL' } } },
      ] });
      answer('GET', /\/steps\/%7Bstep-2%7D\/log$/, LOG);
      await expect(bitbucketPRConnector.fetchCheckLog!('/repo', 31, CHECK, 2000)).resolves.toContain('npm test');
    });

    it('cuts the log to its tail at the cap, saying lines were cut', async () => {
      answer('GET', /\/pipelines\/%7Bpipe-uuid%7D\/steps$/, { values: [{ uuid: '{step-1}', state: { result: { name: 'FAILED' } } }] });
      answer('GET', /\/steps\/%7Bstep-1%7D\/log$/, LOG);
      await expect(bitbucketPRConnector.fetchCheckLog!('/repo', 31, CHECK, 60)).resolves.toBe(
        '[earlier lines cut]\nFAIL src/a.test.ts: expected 2, got 3',
      );
    });

    it('has no log for a pipeline Bitbucket does not know, or a step with no log', async () => {
      answer('GET', /\/pipelines\/57$/, { message: 'not found' }, 404);
      await expect(bitbucketPRConnector.fetchCheckLog!('/repo', 31, CHECK, 2000)).resolves.toBeNull();
      answer('GET', /\/pipelines\/57$/, { type: 'pipeline', uuid: '{pipe-uuid}' });
      answer('GET', /\/pipelines\/%7Bpipe-uuid%7D\/steps$/, { values: [{ uuid: '{step-1}' }] });
      await expect(bitbucketPRConnector.fetchCheckLog!('/repo', 31, CHECK, 2000)).resolves.toBeNull();
    });

    it('has no log for a status from another CI, and sends no request for one', async () => {
      const other = { id: 'status-jenkins', name: 'Jenkins', group: null, url: null, status: 'failed' as const, hasLog: false };
      await expect(bitbucketPRConnector.fetchCheckLog!('/repo', 31, other, 2000)).resolves.toBeNull();
      expect(state.requests).toEqual([]);
    });

    it('has no log for a pipeline id that is not a build number', async () => {
      const bad = { ...CHECK, id: 'pipeline-' };
      await expect(bitbucketPRConnector.fetchCheckLog!('/repo', 31, bad, 2000)).resolves.toBeNull();
      expect(state.requests).toEqual([]);
    });
  });
});

describe('checks and logs, Data Center', () => {
  const BUILDS = new RegExp(`/rest/build-status/1\\.0/commits/${HEAD_SHA}$`);

  beforeEach(() => {
    useFlavor(DATA_CENTER);
    answer('GET', DATA_CENTER.pullRequestRoute(31), dataCenterPullRequest());
  });

  it('lists the source commit\'s builds, none with a log (Data Center keeps no build logs)', async () => {
    answer('GET', BUILDS, { size: 3, limit: 100, isLastPage: true, start: 0, values: [
      { key: 'bamboo-1', name: 'Unit', state: 'SUCCESSFUL', url: 'https://ci.example.com/plan/1' },
      { key: 'bamboo-2', name: 'E2E', state: 'FAILED', url: 'https://ci.example.com/plan/2' },
      { key: 'bamboo-3', state: 'INPROGRESS' },
    ] });
    const listed = await bitbucketPRConnector.listChecks!('/repo', 31);
    expect(listed?.checksPageUrl).toBe('https://bitbucket.example.com/projects/PROJ/repos/repo/pull-requests/31');
    expect(listed?.checks).toEqual([
      { id: 'status-bamboo-1', name: 'Unit', group: null, url: 'https://ci.example.com/plan/1', status: 'passed', hasLog: false },
      { id: 'status-bamboo-2', name: 'E2E', group: null, url: 'https://ci.example.com/plan/2', status: 'failed', hasLog: false },
      { id: 'status-bamboo-3', name: 'bamboo-3', group: null, url: 'https://bitbucket.example.com/projects/PROJ/repos/repo/pull-requests/31', status: 'pending', hasLog: false },
    ]);
    expect(new URL(getsEndingWith(`/commits/${HEAD_SHA}`)[0].url).searchParams.get('limit')).toBe('100');
  });

  it('lists no checks for a server without the build status service', async () => {
    await expect(bitbucketPRConnector.listChecks!('/repo', 31)).resolves.toMatchObject({ checks: [] });
  });

  it('has no log to read, and sends no request for one', async () => {
    const check = { id: 'pipeline-57', name: 'Pipeline', group: null, url: null, status: 'failed' as const, hasLog: true };
    await expect(bitbucketPRConnector.fetchCheckLog!('/repo', 31, check, 2000)).resolves.toBeNull();
    expect(state.requests).toEqual([]);
  });
});

describe.each(FLAVORS)('$label creating', (flavor) => {
  const INPUT = { head: 'feature', base: 'main', title: 'feat: add export', body: 'Adds the export.', draft: false };

  beforeEach(() => useFlavor(flavor));

  it('posts the pull request as its server takes it, and reads its number and link', async () => {
    answer('POST', flavor.createRoute, flavor.createdBody(32), 201);
    await expect(bitbucketPRConnector.createPullRequest!('/repo', { ...INPUT, draft: true })).resolves.toEqual({
      number: 32, url: flavor.webPullRequestUrl(32),
    });
    const post = state.requests.find((request) => request.method === 'POST');
    expect(post?.headers.Authorization).toBe(flavor.authorization);
    expect(JSON.parse(post?.body ?? '{}')).toEqual(flavor === CLOUD
      ? {
        title: 'feat: add export', description: 'Adds the export.',
        source: { branch: { name: 'feature' } }, destination: { branch: { name: 'main' } }, draft: true,
      }
      : {
        title: 'feat: add export', description: 'Adds the export.',
        fromRef: { id: 'refs/heads/feature', repository: { slug: 'repo', project: { key: 'PROJ' } } },
        toRef: { id: 'refs/heads/main', repository: { slug: 'repo', project: { key: 'PROJ' } } },
        draft: true,
      });
  });

  it('builds the link itself when the answer names none', async () => {
    answer('POST', flavor.createRoute, { id: 33 }, 201);
    await expect(bitbucketPRConnector.createPullRequest!('/repo', INPUT)).resolves.toEqual({
      number: 33, url: flavor.webPullRequestUrl(33),
    });
  });

  it('hands the agent Bitbucket\'s refusal of the pull request itself', async () => {
    answer('POST', flavor.createRoute, flavor.createRefusal.body, flavor.createRefusal.status);
    const error = await bitbucketPRConnector.createPullRequest!('/repo', INPUT).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PRCreateError);
    expect((error as PRCreateError).output).toBe(flavor.createRefusal.message);
  });

  it('reads a created pull request with no id as transient, so Create is not repeated blindly', async () => {
    answer('POST', flavor.createRoute, {}, 201);
    await expect(bitbucketPRConnector.createPullRequest!('/repo', INPUT)).rejects.toBeInstanceOf(PRResolverTransientError);
  });

  it('shows the user a sign-in that cannot create, with where to reconnect', async () => {
    answer('POST', flavor.createRoute, flavor.forbidden.body, 403);
    const error = await bitbucketPRConnector.createPullRequest!('/repo', INPUT).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PRResolverUnavailableError);
    expect(error).not.toBeInstanceOf(PRCreateError);
    expect((error as Error).message).toBe(`${flavor.forbidden.message} ${RECONNECT}`);
  });

  it('never sends a create twice when the server answers a 5xx', async () => {
    answer('POST', flavor.createRoute, { message: 'Internal' }, 503);
    await expect(bitbucketPRConnector.createPullRequest!('/repo', INPUT)).rejects.toBeInstanceOf(PRResolverTransientError);
    expect(state.requests.filter((request) => request.method === 'POST')).toHaveLength(1);
  });

  it('refuses on a repository with no Bitbucket remote', async () => {
    state.remotes = ['https://github.com/owner/repo.git'];
    await expect(bitbucketPRConnector.createPullRequest!('/repo', INPUT)).rejects.toBeInstanceOf(PRResolverUnavailableError);
    expect(state.requests).toEqual([]);
  });
});

describe('createBlockedReason', () => {
  it('names a missing sign-in, and lets a saved one create', async () => {
    useFlavor(CLOUD);
    state.credentials = {};
    await expect(bitbucketPRConnector.createBlockedReason!('/repo')).resolves.toEqual({ kind: 'sign-in-missing', provider: 'Bitbucket' });
    state.credentials = { [CLOUD_TOKEN.site]: CLOUD_TOKEN };
    await expect(bitbucketPRConnector.createBlockedReason!('/repo')).resolves.toBeNull();
  });

  it('judges a Data Center server by its own sign-in, not by Cloud\'s', async () => {
    useFlavor(DATA_CENTER);
    state.credentials = { [CLOUD_TOKEN.site]: CLOUD_TOKEN };
    await expect(bitbucketPRConnector.createBlockedReason!('/repo')).resolves.toEqual({ kind: 'sign-in-missing', provider: 'Bitbucket' });
  });

  it('blocks nothing on a repository Bitbucket does not host', async () => {
    state.remotes = ['https://github.com/owner/repo.git'];
    await expect(bitbucketPRConnector.createBlockedReason!('/repo')).resolves.toBeNull();
  });
});

describe('signInMissingFor', () => {
  const CLOUD_PR_URL = 'https://bitbucket.org/ws/repo/pull-requests/31';
  const DATA_CENTER_PR_URL = 'https://bitbucket.example.com/projects/PROJ/repos/repo/pull-requests/31';

  it('names Bitbucket for a link with no saved sign-in, and nothing for one with', async () => {
    state.credentials = { [CLOUD_TOKEN.site]: CLOUD_TOKEN };
    await expect(bitbucketPRConnector.signInMissingFor!(CLOUD_PR_URL)).resolves.toBeNull();
    state.credentials = {};
    await expect(bitbucketPRConnector.signInMissingFor!(CLOUD_PR_URL)).resolves.toBe('Bitbucket');
  });

  it('names Bitbucket for a link on another server than the saved sign-in\'s', async () => {
    state.credentials = { [CLOUD_TOKEN.site]: CLOUD_TOKEN };
    await expect(bitbucketPRConnector.signInMissingFor!(DATA_CENTER_PR_URL)).resolves.toBe('Bitbucket');
    state.credentials = { [DATA_CENTER_TOKEN.site]: DATA_CENTER_TOKEN };
    await expect(bitbucketPRConnector.signInMissingFor!(CLOUD_PR_URL)).resolves.toBe('Bitbucket');
    await expect(bitbucketPRConnector.signInMissingFor!(DATA_CENTER_PR_URL)).resolves.toBeNull();
  });

  it('covers a server under a context path by the sign-in on its host', async () => {
    state.credentials = { 'https://git.example.com/bitbucket': { ...DATA_CENTER_TOKEN, site: 'https://git.example.com/bitbucket' } };
    await expect(bitbucketPRConnector.signInMissingFor!('https://git.example.com/bitbucket/projects/PROJ/repos/repo/pull-requests/4')).resolves.toBeNull();
    await expect(bitbucketPRConnector.signInMissingFor!('https://git.example.com/other/projects/PROJ/repos/repo/pull-requests/4')).resolves.toBeNull();
    await expect(bitbucketPRConnector.signInMissingFor!('https://other.example.com/projects/PROJ/repos/repo/pull-requests/4')).resolves.toBe('Bitbucket');
  });

  describe.each(FLAVORS)('$label refusal', (flavor) => {
    const LINK = flavor.webPullRequestUrl(31);

    beforeEach(() => useFlavor(flavor));

    // A revoked token is still saved: the pill, Create and the Changes panel must agree it needs connecting.
    it('names Bitbucket once Bitbucket refuses the saved sign-in, until it is saved again', async () => {
      await expect(bitbucketPRConnector.signInMissingFor!(LINK)).resolves.toBeNull();
      answer('GET', flavor.repository, flavor.unauthorized, 401);
      await expect(bitbucketPRConnector.resolveByNumber!('/repo', 31)).rejects.toBeInstanceOf(PRSignInRequiredError);
      await expect(bitbucketPRConnector.signInMissingFor!(LINK)).resolves.toBe('Bitbucket');
      await expect(bitbucketPRConnector.createBlockedReason!('/repo')).resolves.toEqual({ kind: 'sign-in-missing', provider: 'Bitbucket' });

      state.credentials = { [flavor.credential.site]: { ...flavor.credential, savedAt: '2026-12-07T00:00:00.000Z' } };
      await expect(bitbucketPRConnector.signInMissingFor!(LINK)).resolves.toBeNull();
      await expect(bitbucketPRConnector.createBlockedReason!('/repo')).resolves.toBeNull();
    });

    it('forgets the refusal once Bitbucket answers the same sign-in, and a failing server does not', async () => {
      answer('GET', flavor.repository, flavor.unauthorized, 401);
      await bitbucketPRConnector.resolveByNumber!('/repo', 31).catch(() => undefined);

      answer('GET', flavor.repository, { message: 'Service unavailable' }, 503);
      await bitbucketPRConnector.resolveByNumber!('/repo', 31).catch(() => undefined);
      await expect(bitbucketPRConnector.signInMissingFor!(LINK)).resolves.toBe('Bitbucket');

      answer('GET', flavor.repository, flavor.forbidden.body, 403);
      await bitbucketPRConnector.resolveByNumber!('/repo', 31).catch(() => undefined);
      await expect(bitbucketPRConnector.signInMissingFor!(LINK)).resolves.toBeNull();
    });

    it('forgets the refusal once a read with the same sign-in succeeds', async () => {
      answer('GET', flavor.repository, flavor.unauthorized, 401);
      await bitbucketPRConnector.resolveByNumber!('/repo', 31).catch(() => undefined);
      await expect(bitbucketPRConnector.signInMissingFor!(LINK)).resolves.toBe('Bitbucket');

      state.routes = [];
      answer('GET', flavor.repository, flavor.repositoryBody);
      await bitbucketPRConnector.resolveByNumber!('/repo', 31);
      await expect(bitbucketPRConnector.signInMissingFor!(LINK)).resolves.toBeNull();
    });
  });
});

describe('remote and link detection', () => {
  const SHA = HEAD_SHA;

  it('builds the commit page for each flavor, under a context path and for a personal repository', () => {
    const urlFor = (remote: string) => bitbucketPRConnector.commitWebUrl?.([remote], SHA) ?? null;
    expect(urlFor('git@bitbucket.org:ws/repo.git')).toBe(`https://bitbucket.org/ws/repo/commits/${SHA}`);
    expect(urlFor('https://bitbucket.example.com/scm/proj/repo.git')).toBe(`https://bitbucket.example.com/projects/PROJ/repos/repo/commits/${SHA}`);
    expect(urlFor('https://bitbucket.example.com/stash/scm/proj/repo.git')).toBe(`https://bitbucket.example.com/stash/projects/PROJ/repos/repo/commits/${SHA}`);
    expect(urlFor('https://bitbucket.example.com/scm/~dev/repo.git')).toBe(`https://bitbucket.example.com/users/dev/repos/repo/commits/${SHA}`);
  });

  it('builds no commit page for a repository Bitbucket does not host', () => {
    expect(bitbucketPRConnector.commitWebUrl?.(['git@github.com:owner/repo.git'], SHA) ?? null).toBeNull();
    expect(bitbucketPRConnector.matchesRemote(['git@github.com:owner/repo.git'])).toBe(false);
    expect(bitbucketPRConnector.matchesRemote(['git@bitbucket.org:ws/repo.git'])).toBe(true);
  });

  it('finds the last pull request link in an agent\'s output, on either flavor', () => {
    expect(bitbucketPRConnector.extract(
      'Created https://bitbucket.org/ws/repo/pull-requests/12 then https://bitbucket.example.com/projects/PROJ/repos/repo/pull-requests/41.',
    )).toEqual({ url: 'https://bitbucket.example.com/projects/PROJ/repos/repo/pull-requests/41', number: 41 });
    expect(bitbucketPRConnector.extract('see https://bitbucket.example.com/stash/projects/PROJ/repos/repo/pull-requests/8/overview'))
      .toEqual({ url: 'https://bitbucket.example.com/stash/projects/PROJ/repos/repo/pull-requests/8', number: 8 });
  });

  it('never reads the "open a pull request" page as a pull request', () => {
    expect(bitbucketPRConnector.extract('Create a pull request: https://bitbucket.org/ws/repo/pull-requests/new?source=feature')).toBeNull();
    expect(bitbucketPRConnector.extract('https://github.com/a/b/pull/3')).toBeNull();
    expect(bitbucketPRConnector.extract('')).toBeNull();
  });

  it.each([
    ['curl -X POST https://api.bitbucket.org/2.0/repositories/ws/repo/pullrequests', true],
    ['curl https://bitbucket.example.com/rest/api/1.0/projects/PROJ/repos/repo/pull-requests', true],
    ['curl https://bitbucket.example.com/rest/api/latest/projects/PROJ/repos/repo/pull-requests/4', true],
    ['gh pr create', false],
    ['git push origin feature', false],
  ])('matches the command %s: %s', (command, matched) => {
    expect(bitbucketPRConnector.matchesCommand!(command)).toBe(matched);
  });
});
