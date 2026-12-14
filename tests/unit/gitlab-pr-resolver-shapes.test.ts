/**
 * The GitLab merge request connector against GitLab's documented response
 * shapes, plus the holes a review found around it: the merge readiness fold row
 * by row, how each failure becomes a shared error, which sign-in a remote uses,
 * the project read shared between concurrent callers, the Create block reason,
 * and the job log line cleanup.
 *
 * Shapes in tests/fixtures/gitlab-*.json come from the example responses in
 * docs.gitlab.com/api/merge_requests, /api/jobs, /api/oauth2 and
 * /api/personal_access_tokens, with the host and names replaced by examples.
 * The connector is run against them as they are, so a renamed field it reads
 * fails here and not in a user's checks list.
 */
import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { GitLabCredential } from '../../src/main/boards/adapters/gitlab/credential-store';

const state = vi.hoisted(() => ({
  remotes: ['git@gitlab.com:group/sub/project.git'] as readonly string[] | null,
  credentials: {} as Record<string, GitLabCredential>,
  routes: [] as Array<{ method: string; path: RegExp; status?: number; body: unknown }>,
  requests: [] as Array<{ method: string; url: string; body: string | null }>,
  fetchError: null as Error | null,
}));

vi.mock('../../src/main/git/git-remotes', () => ({
  readRemoteUrls: async () => state.remotes,
  invalidateRemoteUrlsCache: () => {},
}));
vi.mock('../../src/main/boards/adapters/gitlab/credential-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/boards/adapters/gitlab/credential-store')>()),
  cachedGitLabCredentials: async () => state.credentials,
  saveGitLabCredential: async () => {},
}));
const reportHandledError = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError }));
vi.mock('../../src/main/pr/shared/pr-base-history', () => ({
  dropCandidatesSharingBaseHistory: async (_cwd: string, _sha: string, items: unknown[]) => items,
}));

import { gitLabMRConnector, clearGitLabProjectsSeen, foldGitLabMergeReadiness, stripGitLabLogLine } from '../../src/main/pr/adapters/gitlab/gitlab-connector';
import { clearAskedGitLabScopes } from '../../src/main/boards/adapters/gitlab/credential-scopes';
import { prReporter } from '../../src/main/pr/pr-report';
import { PRCreateError, PRResolverTransientError, PRResolverUnavailableError, PRSignInRequiredError } from '../../src/main/pr/shared/pr-errors';

const FIXTURES = path.join(__dirname, '..', 'fixtures');

function fixture<T>(name: string): T {
  return JSON.parse(fs.readFileSync(path.join(FIXTURES, name), 'utf-8')) as T;
}

const TOKEN: GitLabCredential = {
  site: 'https://gitlab.com', method: 'token', secret: 'glpat-test', account: 'dev',
  savedAt: '2026-12-06T00:00:00.000Z', scopes: ['api'],
};
const PROJECT = /\/api\/v4\/projects\/group%2Fsub%2Fproject$/;

function answer(method: string, pathPattern: RegExp, body: unknown, status = 200): void {
  state.routes.push({ method, path: pathPattern, body, status });
}

function projectReads(pattern: RegExp = PROJECT): number {
  return state.requests.filter((request) => request.method === 'GET' && pattern.test(new URL(request.url).pathname)).length;
}

const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const method = init?.method ?? 'GET';
  state.requests.push({ method, url, body: typeof init?.body === 'string' ? init.body : null });
  if (state.fetchError) throw state.fetchError;
  const route = state.routes.find((candidate) => candidate.method === method && candidate.path.test(new URL(url).pathname));
  if (!route) return new Response('{"message":"404 Not Found"}', { status: 404 });
  const text = typeof route.body === 'string' ? route.body : JSON.stringify(route.body);
  return new Response(text, { status: route.status ?? 200, headers: { 'retry-after': '0' } });
}) as typeof fetch;

function mr(fields: Record<string, unknown> = {}) {
  return {
    iid: 31, state: 'opened', draft: false, source_branch: 'feature', target_branch: 'main',
    source_project_id: 1, target_project_id: 1,
    web_url: 'https://gitlab.com/group/sub/project/-/merge_requests/31',
    updated_at: '2026-12-01T00:00:00Z',
    ...fields,
  };
}

beforeEach(() => {
  vi.stubGlobal('fetch', fakeFetch);
  clearGitLabProjectsSeen();
  clearAskedGitLabScopes();
  state.remotes = ['git@gitlab.com:group/sub/project.git'];
  state.credentials = { [TOKEN.site]: TOKEN };
  state.routes = [];
  state.requests = [];
  state.fetchError = null;
  reportHandledError.mockReset();
  prReporter.reset();
  answer('GET', PROJECT, { id: 1 });
});

describe('GitLab documented response shapes', () => {
  const EXAMPLE_TOKEN: GitLabCredential = { ...TOKEN, site: 'https://gitlab.example.com' };
  const EXAMPLE_PROJECT = /\/api\/v4\/projects\/group%2Ftest-project$/;
  const PIPELINE_URL = 'https://gitlab.example.com/group/test-project/-/pipelines/538317940';

  beforeEach(() => {
    state.remotes = ['git@gitlab.example.com:group/test-project.git'];
    state.credentials = { [EXAMPLE_TOKEN.site]: EXAMPLE_TOKEN };
    state.routes = [];
    answer('GET', EXAMPLE_PROJECT, { id: 15513260 });
  });

  it('resolves the documented merge request by number: open, with the failed head pipeline read as failing', async () => {
    answer('GET', /\/merge_requests\/133$/, fixture('gitlab-merge-request.json'));
    await expect(gitLabMRConnector.resolveByNumber!('/repo', 133)).resolves.toEqual({
      url: 'https://gitlab.example.com/group/test-project/-/merge_requests/133',
      number: 133,
      state: 'open',
      baseRefName: 'main',
      updatedAt: '2020-04-15T00:00:00.000Z',
      // detailed_merge_status is `mergeable`, but the head pipeline failed, and a red pipeline outranks it.
      mergeReadiness: 'failing',
      // Source and target are one project, so the head has no repository of its own.
      head: { sha: 'e82eb4a098e32c796079ca3915e07487fc4db24c', branch: 'manual-job-rules', repository: null, maintainerCanPush: null },
    });
  });

  it('resolves the documented merge request by branch from the list, then reads it whole', async () => {
    const full = fixture<Record<string, unknown>>('gitlab-merge-request.json');
    answer('GET', /\/merge_requests$/, [{ ...full, head_pipeline: undefined, detailed_merge_status: undefined }]);
    answer('GET', /\/merge_requests\/133$/, full);
    await expect(gitLabMRConnector.resolveForBranch('/repo', 'manual-job-rules', 'main')).resolves.toMatchObject({
      number: 133, state: 'open', mergeReadiness: 'failing',
    });
  });

  it('resolves it by commit without a verdict, though the payload carries one', async () => {
    const full = fixture<{ sha: string }>('gitlab-merge-request.json');
    answer('GET', /\/repository\/commits\/[^/]+\/merge_requests$/, [full]);
    const resolved = await gitLabMRConnector.resolveByCommit!('/repo', full.sha, 'manual-job-rules');
    expect(resolved).toMatchObject({ number: 133, state: 'open' });
    expect(resolved && 'mergeReadiness' in resolved).toBe(false);
  });

  it('lists each documented job as a check, and the trigger job as a check with no log', async () => {
    answer('GET', /\/merge_requests\/133$/, fixture('gitlab-merge-request.json'));
    answer('GET', /\/pipelines\/538317940\/jobs$/, fixture('gitlab-pipeline-jobs.json'));
    answer('GET', /\/pipelines\/538317940\/bridges$/, fixture('gitlab-trigger-jobs.json'));
    const listed = await gitLabMRConnector.listChecks!('/repo', 133);
    expect(listed?.checksPageUrl).toBe('https://gitlab.example.com/group/test-project/-/merge_requests/133/pipelines');
    expect(listed?.checks).toEqual([
      { id: 'job-6', name: 'rspec:other', group: 'test', url: 'https://gitlab.example.com/group/test-project/-/jobs/6', status: 'failed', hasLog: true },
      { id: 'job-7', name: 'teaspoon', group: 'test', url: 'https://gitlab.example.com/group/test-project/-/jobs/7', status: 'failed', hasLog: true },
      // The documented trigger job carries no web_url of its own, so it links to the head pipeline.
      { id: 'bridge-7', name: 'teaspoon', group: 'test', url: PIPELINE_URL, status: 'pending', hasLog: false },
    ]);
    // Pins the route: the connector asks `bridges`, not `trigger_jobs`.
    expect(state.requests.some((request) => new URL(request.url).pathname.endsWith('/pipelines/538317940/bridges'))).toBe(true);
    expect(state.requests.some((request) => request.url.includes('trigger_jobs'))).toBe(false);
  });
});

describe('merge readiness, one row per detailed_merge_status', () => {
  type PipelineStatus = string | null | undefined;
  function verdict(status: string | null | undefined, pipeline: PipelineStatus, extra: Record<string, unknown> = {}) {
    const fields: Record<string, unknown> = { ...extra };
    if (status !== undefined) fields.detailed_merge_status = status;
    if (pipeline === null) fields.head_pipeline = null;
    else if (pipeline !== undefined) fields.head_pipeline = { id: 1, status: pipeline };
    return foldGitLabMergeReadiness(mr(fields));
  }

  it.each<[string, PipelineStatus, string]>([
    ['mergeable', 'success', 'ready'],
    ['mergeable', null, 'ready'],
    ['mergeable', undefined, 'ready'],
    ['mergeable', 'running', 'ready'],
    ['mergeable', 'failed', 'failing'],
  ])('mergeable: %s with pipeline %s is %s', (status, pipeline, expected) => {
    expect(verdict(status, pipeline)).toBe(expected);
  });

  it.each<[PipelineStatus, string]>([
    [null, 'blocked'], ['success', 'blocked'], ['running', 'blocked'], ['pending', 'blocked'], ['failed', 'blocked'],
  ])('a draft with pipeline %s is %s, never a CI state or failing', (pipeline, expected) => {
    expect(verdict('draft_status', pipeline)).toBe(expected);
  });

  describe.each(['not_approved', 'discussions_not_resolved', 'requested_changes', 'need_rebase'])('%s waits on a person', (status) => {
    it.each<[PipelineStatus, string]>([
      [null, 'blocked'], [undefined, 'blocked'], ['success', 'blocked'], ['running', 'running'],
      ['pending', 'queued'], ['created', 'queued'], ['failed', 'failing'], ['canceled', 'failing'],
    ])('with pipeline %s it is %s', (pipeline, expected) => {
      expect(verdict(status, pipeline)).toBe(expected);
    });
  });

  it.each([
    'blocked_status', 'external_status_checks', 'jira_association_missing', 'merge_request_blocked', 'merge_time',
    'security_policy_violations', 'security_policy_pipeline_check', 'locked_paths', 'locked_lfs_files', 'title_regex', 'commits_status',
  ])('%s is blocked, and tracks a running pipeline', (status) => {
    expect(verdict(status, null)).toBe('blocked');
    expect(verdict(status, 'running')).toBe('running');
  });

  it.each([
    ['running', 'running'], ['pending', 'queued'], ['created', 'queued'], ['waiting_for_resource', 'queued'],
    ['preparing', 'queued'], ['scheduled', 'queued'], ['waiting_for_callback', 'queued'],
    ['failed', 'failing'], ['canceled', 'failing'],
    // A pipeline neither running nor queued (passed or manual) that GitLab has not caught up with: blocked.
    ['success', 'blocked'], ['manual', 'blocked'], ['skipped', 'blocked'],
  ])('ci_must_pass and ci_still_running with a %s pipeline read %s', (pipeline, expected) => {
    expect(verdict('ci_must_pass', pipeline)).toBe(expected);
    expect(verdict('ci_still_running', pipeline)).toBe(expected);
  });

  it('reads ci_must_pass and ci_still_running with no pipeline yet as queued', () => {
    for (const status of ['ci_must_pass', 'ci_still_running']) {
      expect(verdict(status, null)).toBe('queued');
      expect(verdict(status, undefined)).toBe('queued');
    }
  });

  it.each(['conflict'])('%s is conflicting whatever the pipeline did', (status) => {
    for (const pipeline of [null, 'running', 'failed', 'success'] as const) {
      expect(verdict(status, pipeline)).toBe('conflicting');
    }
  });

  it('reads has_conflicts as conflicting even on a mergeable status', () => {
    expect(verdict('mergeable', 'success', { has_conflicts: true })).toBe('conflicting');
  });

  it.each(['checking', 'unchecked', 'preparing', 'approvals_syncing'])('%s is unknown, even beside a running pipeline', (status) => {
    expect(verdict(status, null)).toBe('unknown');
    expect(verdict(status, 'running')).toBe('unknown');
    expect(verdict(status, 'success')).toBe('unknown');
  });

  it('lets a failed pipeline outrank a status GitLab has not settled', () => {
    expect(verdict('checking', 'failed')).toBe('failing');
  });

  it('reads not_open as unknown, and a red pipeline on it is not news', () => {
    expect(verdict('not_open', null)).toBe('unknown');
    expect(verdict('not_open', 'running')).toBe('unknown');
    expect(verdict('not_open', 'failed')).toBe('unknown');
  });

  it('reads a status newer than this list as unknown, and still fails on a red pipeline', () => {
    expect(verdict('a_status_gitlab_adds_later', null)).toBe('unknown');
    expect(verdict('a_status_gitlab_adds_later', 'running')).toBe('unknown');
    expect(verdict('a_status_gitlab_adds_later', 'failed')).toBe('failing');
  });

  it('reads a null status as unknown when only the pipeline came with the payload', () => {
    expect(verdict(null, 'success')).toBe('unknown');
    expect(verdict(null, 'failed')).toBe('failing');
  });
});

describe('how each GitLab answer becomes a shared error', () => {
  const INPUT = { head: 'feature', base: 'main', title: 'feat: add export', body: 'Adds the export.', draft: false };

  it('reads a 401 as a sign-in to redo, naming the host', async () => {
    state.routes = [];
    answer('GET', PROJECT, { message: '401 Unauthorized' }, 401);
    const error = await gitLabMRConnector.resolveByNumber!('/repo', 31).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PRSignInRequiredError);
    expect((error as PRSignInRequiredError).host).toBe('gitlab.com');
  });

  it('keeps the port in the host a refused sign-in names', async () => {
    state.remotes = ['https://gitlab.example.com:8443/group/sub/project.git'];
    state.credentials = {};
    const error = await gitLabMRConnector.resolveByNumber!('/repo', 31).catch((caught: unknown) => caught);
    expect((error as PRSignInRequiredError).host).toBe('gitlab.example.com:8443');
  });

  it('reads a 403 as unavailable with GitLab\'s words, and a stock line when it said none', async () => {
    state.routes = [];
    answer('GET', PROJECT, { message: '403 Forbidden' }, 403);
    const named = await gitLabMRConnector.resolveByNumber!('/repo', 31).catch((caught: unknown) => caught);
    expect(named).toBeInstanceOf(PRResolverUnavailableError);
    expect(named).not.toBeInstanceOf(PRSignInRequiredError);
    expect((named as Error).message).toBe('403 Forbidden Reconnect GitLab in Backlog > Import Tasks.');
    state.routes = [];
    clearGitLabProjectsSeen();
    answer('GET', PROJECT, {}, 403);
    const silent = await gitLabMRConnector.resolveByNumber!('/repo', 31).catch((caught: unknown) => caught);
    expect((silent as Error).message).toBe('GitLab refused this sign-in. Reconnect GitLab in Backlog > Import Tasks.');
  });

  it('reads a 404 on the project as unavailable, naming the project and the server', async () => {
    state.routes = [];
    const error = await gitLabMRConnector.resolveByNumber!('/repo', 31).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PRResolverUnavailableError);
    expect((error as Error).message).toBe('No project group/sub/project on gitlab.com that this GitLab sign-in can open. Reconnect GitLab in Backlog > Import Tasks.');
  });

  it('reads another 4xx as unavailable, with the error\'s own text', async () => {
    state.routes = [];
    answer('GET', PROJECT, { message: 'teapot' }, 418);
    const error = await gitLabMRConnector.resolveByNumber!('/repo', 31).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PRResolverUnavailableError);
    expect(error).not.toBeInstanceOf(PRResolverTransientError);
    expect((error as Error).message).toBe('GitLab 418: teapot');
  });

  it.each([429, 500, 502, 503])('reads a %i as transient', async (status) => {
    state.routes = [];
    answer('GET', PROJECT, { message: 'later' }, status);
    await expect(gitLabMRConnector.resolveByNumber!('/repo', 31)).rejects.toBeInstanceOf(PRResolverTransientError);
  });

  it('reads a 408 as transient and does not retry it', async () => {
    state.routes = [];
    answer('GET', PROJECT, { message: 'timeout' }, 408);
    await expect(gitLabMRConnector.resolveByNumber!('/repo', 31)).rejects.toBeInstanceOf(PRResolverTransientError);
    expect(projectReads()).toBe(1);
  });

  it('reads a failed connection as transient, naming the code and the host', async () => {
    // Node's fetch rejects an unreachable host with TypeError('fetch failed') and the errno on its cause.
    state.fetchError = Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNREFUSED' } });
    const error = await gitLabMRConnector.resolveByNumber!('/repo', 31).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PRResolverTransientError);
    expect((error as Error).message).toBe('Couldn\'t reach gitlab.com (ECONNREFUSED).');
    expect(reportHandledError).not.toHaveBeenCalled();
  });

  it('reads a request that ran out of time as transient', async () => {
    state.fetchError = Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' });
    const error = await gitLabMRConnector.resolveByNumber!('/repo', 31).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PRResolverTransientError);
    expect((error as Error).message).toBe('Couldn\'t reach gitlab.com (ETIMEDOUT).');
  });

  it('reads a list that is not a list as transient (GitLab did not answer)', async () => {
    answer('GET', /\/merge_requests$/, { message: 'not a list' });
    const error = await gitLabMRConnector.resolveForBranch('/repo', 'feature').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PRResolverTransientError);
    expect((error as Error).message).toBe('gitlab.com did not answer like GitLab.');
  });

  it.each([400, 409, 422])('hands a %i on create to the agent as GitLab\'s own text', async (status) => {
    answer('POST', /\/merge_requests$/, { message: ['No commits between main and feature'] }, status);
    const error = await gitLabMRConnector.createPullRequest!('/repo', INPUT).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PRCreateError);
    expect((error as PRCreateError).output).toContain('No commits between main and feature');
  });

  it('does not read a create\'s 401, 403 or 404 as a refusal of the merge request', async () => {
    answer('POST', /\/merge_requests$/, { message: '401 Unauthorized' }, 401);
    await expect(gitLabMRConnector.createPullRequest!('/repo', INPUT)).rejects.toBeInstanceOf(PRSignInRequiredError);
    state.routes = state.routes.filter((route) => route.method !== 'POST');
    answer('POST', /\/merge_requests$/, { message: '404 Project Not Found' }, 404);
    const missing = await gitLabMRConnector.createPullRequest!('/repo', INPUT).catch((caught: unknown) => caught);
    expect(missing).toBeInstanceOf(PRResolverUnavailableError);
    expect(missing).not.toBeInstanceOf(PRCreateError);
  });

  it('reads a create that answered 500 as transient, and sends it once', async () => {
    answer('POST', /\/merge_requests$/, { message: 'boom' }, 500);
    await expect(gitLabMRConnector.createPullRequest!('/repo', INPUT)).rejects.toBeInstanceOf(PRResolverTransientError);
    expect(state.requests.filter((request) => request.method === 'POST')).toHaveLength(1);
  });

  it('reads a create answered without an iid as transient: it may have happened', async () => {
    answer('POST', /\/merge_requests$/, { web_url: 'https://gitlab.com/group/sub/project/-/merge_requests/9' }, 201);
    await expect(gitLabMRConnector.createPullRequest!('/repo', INPUT)).rejects.toBeInstanceOf(PRResolverTransientError);
  });

  it('refuses a create on a repository with no GitLab remote as unavailable', async () => {
    state.remotes = ['https://github.com/owner/repo.git'];
    await expect(gitLabMRConnector.createPullRequest!('/repo', INPUT)).rejects.toBeInstanceOf(PRResolverUnavailableError);
  });
});

describe('which sign-in and project a remote uses', () => {
  const SERVER = /\/api\/v4\/projects\/group%2Fsub%2Fproject$/;

  function credential(site: string): GitLabCredential {
    return { ...TOKEN, site };
  }

  it('picks the sign-in whose server is the remote\'s web origin, port included', async () => {
    state.remotes = ['https://gitlab.example.com:8443/group/sub/project.git'];
    state.credentials = {
      'https://gitlab.example.com': credential('https://gitlab.example.com'),
      'https://gitlab.example.com:8443': credential('https://gitlab.example.com:8443'),
    };
    await gitLabMRConnector.resolveByNumber!('/repo', 31);
    expect(state.requests[0].url).toBe('https://gitlab.example.com:8443/api/v4/projects/group%2Fsub%2Fproject');
  });

  it('falls back to the sign-in on the same host when only the port differs (an ssh remote names no web port)', async () => {
    state.remotes = ['git@gitlab.example.com:group/sub/project.git'];
    state.credentials = { 'https://gitlab.example.com:8443': credential('https://gitlab.example.com:8443') };
    await gitLabMRConnector.resolveByNumber!('/repo', 31);
    expect(state.requests[0].url).toBe('https://gitlab.example.com:8443/api/v4/projects/group%2Fsub%2Fproject');
  });

  it('never uses a sign-in for another host', async () => {
    state.remotes = ['git@gitlab.example.com:group/sub/project.git'];
    state.credentials = { [TOKEN.site]: TOKEN };
    await expect(gitLabMRConnector.resolveByNumber!('/repo', 31)).rejects.toBeInstanceOf(PRSignInRequiredError);
    expect(state.requests).toEqual([]);
  });

  it('names the project relative to a server under a path prefix', async () => {
    state.remotes = ['https://gitlab.example.com/gl/group/sub/project.git'];
    state.credentials = { 'https://gitlab.example.com/gl': credential('https://gitlab.example.com/gl') };
    await gitLabMRConnector.resolveByNumber!('/repo', 31);
    expect(state.requests[0].url).toBe('https://gitlab.example.com/gl/api/v4/projects/group%2Fsub%2Fproject');
  });

  it('shares one project read between concurrent callers, and keeps the seen project for later ones', async () => {
    await Promise.all([gitLabMRConnector.resolveByNumber!('/repo', 31), gitLabMRConnector.resolveByNumber!('/repo', 32)]);
    expect(projectReads(SERVER)).toBe(1);
    await gitLabMRConnector.resolveByNumber!('/repo', 33);
    expect(projectReads(SERVER)).toBe(1);
  });

  it('forgets the seen project and the reads in flight when cleared', async () => {
    await gitLabMRConnector.resolveByNumber!('/repo', 31);
    clearGitLabProjectsSeen();
    await gitLabMRConnector.resolveByNumber!('/repo', 31);
    expect(projectReads(SERVER)).toBe(2);
  });

  it('does not remember a project it could not open', async () => {
    state.routes = [];
    await expect(gitLabMRConnector.resolveByNumber!('/repo', 31)).rejects.toBeInstanceOf(PRResolverUnavailableError);
    answer('GET', PROJECT, { id: 1 });
    await expect(gitLabMRConnector.resolveByNumber!('/repo', 31)).resolves.toBeNull();
    expect(projectReads(SERVER)).toBe(2);
  });
});

describe('createBlockedReason by sign-in scopes', () => {
  it('blocks a read-only sign-in with the read-only reason', async () => {
    state.credentials = { [TOKEN.site]: { ...TOKEN, scopes: ['read_api'] } };
    await expect(gitLabMRConnector.createBlockedReason!('/repo')).resolves.toEqual({ kind: 'sign-in-read-only', provider: 'GitLab' });
  });

  it('lets an api sign-in create', async () => {
    await expect(gitLabMRConnector.createBlockedReason!('/repo')).resolves.toBeNull();
  });

  it('names the missing sign-in', async () => {
    state.credentials = {};
    await expect(gitLabMRConnector.createBlockedReason!('/repo')).resolves.toEqual({ kind: 'sign-in-missing', provider: 'GitLab' });
  });

  it('answers null at once for scopes it does not know, and asks the token about itself in the background', async () => {
    state.credentials = { [TOKEN.site]: { ...TOKEN, scopes: undefined } };
    await expect(gitLabMRConnector.createBlockedReason!('/repo')).resolves.toBeNull();
    await vi.waitFor(() => {
      expect(state.requests.map((request) => request.url)).toContain('https://gitlab.com/api/v4/personal_access_tokens/self');
    });
    expect(reportHandledError).not.toHaveBeenCalled();
  });

  it('asks a browser sign-in at oauth/token/info instead', async () => {
    state.credentials = { [TOKEN.site]: { ...TOKEN, method: 'oauth', scopes: undefined } };
    await expect(gitLabMRConnector.createBlockedReason!('/repo')).resolves.toBeNull();
    await vi.waitFor(() => {
      expect(state.requests.map((request) => request.url)).toContain('https://gitlab.com/oauth/token/info');
    });
  });

  it('asks nothing when the scopes are known', async () => {
    await gitLabMRConnector.createBlockedReason!('/repo');
    expect(state.requests).toEqual([]);
  });
});

describe('job logs and checks, small cases', () => {
  const CHECK = { id: 'job-11', name: 'unit', group: 'test', url: null, status: 'failed' as const, hasLog: true };

  it.each(['job-0', 'job--3', 'job-abc', 'job-', 'job-1.5', 'job-9007199254740993', 'job-1e3x'])(
    'refuses the log of %s without a request',
    async (id) => {
      await expect(gitLabMRConnector.fetchCheckLog!('/repo', 31, { ...CHECK, id }, 2000)).resolves.toBeNull();
      expect(state.requests).toEqual([]);
    },
  );

  it('keeps the text of lines that end in \\r\\n or \\r\\r\\n', async () => {
    answer('GET', /\/jobs\/11\/trace$/, 'alpha\r\r\nbeta\r\nFAIL src/a.test.ts\r\r\n');
    const log = await gitLabMRConnector.fetchCheckLog!('/repo', 31, CHECK, 2000);
    expect(log?.split('\n')).toEqual(['alpha', 'beta', 'FAIL src/a.test.ts']);
  });

  it('keeps the last redraw of a progress line', async () => {
    answer('GET', /\/jobs\/11\/trace$/, 'Downloading 50%\r100%\nnext step\n');
    const log = await gitLabMRConnector.fetchCheckLog!('/repo', 31, CHECK, 2000);
    expect(log?.split('\n')).toEqual(['100%', 'next step']);
  });

  it('strips one line the way the runner redraws it', () => {
    expect(stripGitLabLogLine('50%\r100%')).toBe('100%');
    expect(stripGitLabLogLine('text\r\r')).toBe('text');
    expect(stripGitLabLogLine('cut after its return\r')).toBe('cut after its return');
  });

  it('returns no log for a trace GitLab no longer has', async () => {
    await expect(gitLabMRConnector.fetchCheckLog!('/repo', 31, CHECK, 2000)).resolves.toBeNull();
  });

  it('lists no checks, and the pipelines page of the merge request, when the head pipeline is null', async () => {
    answer('GET', /\/merge_requests\/31$/, mr({ head_pipeline: null }));
    await expect(gitLabMRConnector.listChecks!('/repo', 31)).resolves.toEqual({
      checks: [], checksPageUrl: 'https://gitlab.com/group/sub/project/-/merge_requests/31/pipelines',
    });
    expect(state.requests.some((request) => request.url.includes('/pipelines/'))).toBe(false);
  });

  it('lists no checks for a merge request that is gone', async () => {
    await expect(gitLabMRConnector.listChecks!('/repo', 99)).resolves.toBeNull();
  });
});
