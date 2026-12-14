/**
 * The GitLab merge request connector over a stubbed GitLab REST API: which
 * merge request a branch, number or commit resolves to, what its checks and
 * logs read, what a create sends, and how each GitLab answer becomes one of the
 * shared errors the linker and the Create button act on. A wrong mapping clears
 * a task's link (a refusal read as "no PR") or sends the user to the wrong fix.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { UNNAMED_FORK_REPOSITORY } from '../../src/shared/types';
import type { GitLabCredential } from '../../src/main/boards/adapters/gitlab/credential-store';

const state = vi.hoisted(() => ({
  remotes: ['git@gitlab.com:group/sub/project.git'] as readonly string[] | null,
  credentials: {} as Record<string, GitLabCredential>,
  routes: [] as Array<{ method: string; path: RegExp; status?: number; body: unknown; text?: string }>,
  requests: [] as Array<{ method: string; url: string; body: string | null }>,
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

// Base history is git's answer about a local checkout, covered with the GitHub
// connector that shares it; here every candidate survives it.
vi.mock('../../src/main/pr/shared/pr-base-history', () => ({
  dropCandidatesSharingBaseHistory: async (_cwd: string, _sha: string, items: unknown[]) => items,
}));

import { gitLabMRConnector, clearGitLabProjectsSeen, clearGitLabSourceProjects, foldGitLabMergeReadiness, resetRefusedGitLabSignIns, stripGitLabLogLine } from '../../src/main/pr/adapters/gitlab/gitlab-connector';
import { clearAskedGitLabScopes } from '../../src/main/boards/adapters/gitlab/credential-scopes';
import { prReporter } from '../../src/main/pr/pr-report';
import { PRCreateError, PRResolverTransientError, PRResolverUnavailableError, PRSignInRequiredError } from '../../src/main/pr/shared/pr-errors';

const TOKEN: GitLabCredential = {
  site: 'https://gitlab.com', method: 'token', secret: 'glpat-test', account: 'dev',
  savedAt: '2026-12-06T00:00:00.000Z', scopes: ['api'],
};
const PROJECT = /\/api\/v4\/projects\/group%2Fsub%2Fproject$/;

function mr(fields: Record<string, unknown> = {}) {
  return {
    iid: 31, state: 'opened', draft: false, source_branch: 'feature', target_branch: 'main',
    source_project_id: 1, target_project_id: 1,
    web_url: 'https://gitlab.com/group/sub/project/-/merge_requests/31',
    updated_at: '2026-12-01T00:00:00Z',
    ...fields,
  };
}

function answer(method: string, path: RegExp, body: unknown, status = 200): void {
  state.routes.push({ method, path, body, status });
}

const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
  const url = String(input);
  const method = init?.method ?? 'GET';
  state.requests.push({ method, url, body: typeof init?.body === 'string' ? init.body : null });
  const pathAndQuery = new URL(url).pathname;
  const route = state.routes.find((candidate) => candidate.method === method && candidate.path.test(pathAndQuery));
  if (!route) return new Response('{"message":"404 Not Found"}', { status: 404 });
  const text = typeof route.body === 'string' ? route.body : JSON.stringify(route.body);
  return new Response(text, { status: route.status ?? 200, headers: { 'retry-after': '0' } });
}) as typeof fetch;

beforeEach(() => {
  vi.stubGlobal('fetch', fakeFetch);
  clearGitLabProjectsSeen();
  clearAskedGitLabScopes();
  resetRefusedGitLabSignIns();
  state.remotes = ['git@gitlab.com:group/sub/project.git'];
  state.credentials = { [TOKEN.site]: TOKEN };
  state.routes = [];
  state.requests = [];
  reportHandledError.mockReset();
  prReporter.reset();
  answer('GET', PROJECT, { id: 1 });
});

describe('sign-in', () => {
  it('names the server to connect when no sign-in is saved for it, and never reads as "no PR"', async () => {
    state.credentials = {};
    const error = await gitLabMRConnector.resolveByNumber!('/repo', 31).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PRSignInRequiredError);
    expect(error).toBeInstanceOf(PRResolverUnavailableError);
    expect((error as PRSignInRequiredError).host).toBe('gitlab.com');
    expect((error as Error).message).toBe('Connect gitlab.com in Backlog > Import Tasks.');
    expect(state.requests).toEqual([]);
  });

  it('reads a refused sign-in (401) as one to connect again', async () => {
    state.routes = [];
    answer('GET', PROJECT, { message: '401 Unauthorized' }, 401);
    await expect(gitLabMRConnector.resolveByNumber!('/repo', 31)).rejects.toBeInstanceOf(PRSignInRequiredError);
  });

  it('shows GitLab\'s own refusal for a 403, and where to reconnect, on one line', async () => {
    state.routes = [];
    answer('GET', PROJECT, { error: 'insufficient_scope', error_description: 'The request requires higher privileges than provided by the access token.' }, 403);
    const error = await gitLabMRConnector.resolveByNumber!('/repo', 31).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PRResolverUnavailableError);
    expect(error).not.toBeInstanceOf(PRSignInRequiredError);
    expect((error as Error).message).toBe('The request requires higher privileges than provided by the access token. Reconnect GitLab in Backlog > Import Tasks.');
  });

  // GitLab answers 404 for a private project the sign-in cannot see: that is not "no PR".
  it('reads a project it cannot open as unavailable, never as a clean miss', async () => {
    state.routes = [];
    await expect(gitLabMRConnector.resolveByNumber!('/repo', 31)).rejects.toBeInstanceOf(PRResolverUnavailableError);
  });

  it('reads a server that keeps failing as transient', async () => {
    state.routes = [];
    answer('GET', PROJECT, { message: '503 Service Unavailable' }, 503);
    await expect(gitLabMRConnector.resolveByNumber!('/repo', 31)).rejects.toBeInstanceOf(PRResolverTransientError);
  });
});

describe('what GitLab never said', () => {
  // A throw of this code read as "no PR" would unlink a PR the task has (Sentry DESKTOP-6J).
  it('reports a defect with fixed words only, and keeps the link by reading it as transient', async () => {
    answer('GET', /\/merge_requests$/, [null]);
    await expect(gitLabMRConnector.resolveForBranch('/repo', 'fix-acme-billing')).rejects.toBeInstanceOf(PRResolverTransientError);
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    const tags = reportHandledError.mock.calls[0][1] as Record<string, string>;
    expect(tags).toMatchObject({ provider: 'gitlab', stage: 'mr_branch', error_name: 'TypeError' });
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
    answer('GET', /\/merge_requests$/, [null]);
    await expect(gitLabMRConnector.resolveForBranch('/repo', 'feature', undefined, { lookupCaller })).rejects.toBeInstanceOf(PRResolverTransientError);
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    const tags = reportHandledError.mock.calls[0][1] as Record<string, string>;
    expect(tags).toMatchObject({ provider: 'gitlab', stage: 'mr_branch', error_name: 'TypeError', requested_by: requestedBy });
    if (lookupCaller) expect(tags.caller).toBe(lookupCaller);
    else expect(tags).not.toHaveProperty('caller');
    expect(reportHandledError.mock.calls[0][4]).toBe(level);
  });

  it('reads a page that is not GitLab\'s JSON (a proxy\'s sign-in page) as transient, with no report', async () => {
    answer('GET', /\/merge_requests\/31$/, '<html>sign in to the proxy</html>');
    await expect(gitLabMRConnector.resolveByNumber!('/repo', 31)).rejects.toBeInstanceOf(PRResolverTransientError);
    expect(reportHandledError).not.toHaveBeenCalled();
  });
});

/**
 * #1397: the head a task stores for a merge request from a fork. A fork is a
 * different source project than target, and its path and the viewer's push right
 * come from one read of that project. `maintainerCanPush` is true when the author
 * allows collaboration or the viewer is a Developer on the fork, false only when
 * GitLab says both are no, and null when it cannot be told.
 */
describe('the merge request head', () => {
  const HEAD_SHA = 'abcdef1234567890abcdef1234567890abcdef12';
  const SOURCE_PROJECT = /\/api\/v4\/projects\/2$/;
  const MR_ROUTE = /\/merge_requests\/31$/;

  function forkMr(fields: Record<string, unknown> = {}) {
    return mr({ sha: HEAD_SHA, source_branch: 'fork-branch', source_project_id: 2, target_project_id: 1, ...fields });
  }

  function sourceProjectReads(): number {
    return state.requests.filter((request) => request.method === 'GET' && SOURCE_PROJECT.test(new URL(request.url).pathname)).length;
  }

  beforeEach(() => {
    clearGitLabSourceProjects();
  });

  it('a merge request inside the project has the sha and branch, no repository and no push answer, and reads no source project', async () => {
    answer('GET', MR_ROUTE, mr({ sha: HEAD_SHA, allow_collaboration: false }));
    const resolved = await gitLabMRConnector.resolveByNumber!('/repo', 31);
    expect(resolved?.head).toEqual({ sha: HEAD_SHA, branch: 'feature', repository: null, maintainerCanPush: null });
    expect(state.requests.some((request) => /\/projects\/\d+$/.test(new URL(request.url).pathname))).toBe(false);
  });

  it('a merge request with no head sha has no head', async () => {
    answer('GET', MR_ROUTE, mr());
    expect(await gitLabMRConnector.resolveByNumber!('/repo', 31)).not.toHaveProperty('head');
  });

  it('a fork names the source project\'s path and can be pushed to when the author allows collaboration', async () => {
    answer('GET', SOURCE_PROJECT, { id: 2, path_with_namespace: 'contributor/project', permissions: { project_access: null, group_access: null } });
    answer('GET', MR_ROUTE, forkMr({ allow_collaboration: true }));
    const resolved = await gitLabMRConnector.resolveByNumber!('/repo', 31);
    expect(resolved?.head).toEqual({ sha: HEAD_SHA, branch: 'fork-branch', repository: 'contributor/project', maintainerCanPush: true });
  });

  it.each([
    ['project access', { project_access: { access_level: 30 }, group_access: null }],
    ['group access', { project_access: null, group_access: { access_level: 40 } }],
  ])('a fork with collaboration off can still be pushed to by a Developer or above through %s', async (_label, permissions) => {
    answer('GET', SOURCE_PROJECT, { id: 2, path_with_namespace: 'contributor/project', permissions });
    answer('GET', MR_ROUTE, forkMr({ allow_collaboration: false }));
    const resolved = await gitLabMRConnector.resolveByNumber!('/repo', 31);
    expect(resolved?.head).toMatchObject({ repository: 'contributor/project', maintainerCanPush: true });
  });

  it('a fork with collaboration off cannot be pushed to by a Reporter', async () => {
    answer('GET', SOURCE_PROJECT, { id: 2, path_with_namespace: 'contributor/project', permissions: { project_access: { access_level: 20 }, group_access: null } });
    answer('GET', MR_ROUTE, forkMr({ allow_collaboration: false }));
    const resolved = await gitLabMRConnector.resolveByNumber!('/repo', 31);
    expect(resolved?.head).toMatchObject({ repository: 'contributor/project', maintainerCanPush: false });
  });

  it.each([
    ['collaboration unstated and the viewer a Reporter', {}, { project_access: { access_level: 20 }, group_access: null }],
    ['collaboration off and no permissions in the answer', { allow_collaboration: false }, undefined],
  ])('a fork is unknown, never false, with %s', async (_label, mrFields, permissions) => {
    answer('GET', SOURCE_PROJECT, { id: 2, path_with_namespace: 'contributor/project', ...(permissions ? { permissions } : {}) });
    answer('GET', MR_ROUTE, forkMr(mrFields));
    const resolved = await gitLabMRConnector.resolveByNumber!('/repo', 31);
    expect(resolved?.head).toMatchObject({ repository: 'contributor/project', maintainerCanPush: null });
  });

  it('reads the source project once for a second resolve of the same fork', async () => {
    answer('GET', SOURCE_PROJECT, { id: 2, path_with_namespace: 'contributor/project', permissions: { project_access: { access_level: 30 } } });
    answer('GET', MR_ROUTE, forkMr({ allow_collaboration: false }));
    await gitLabMRConnector.resolveByNumber!('/repo', 31);
    const second = await gitLabMRConnector.resolveByNumber!('/repo', 31);
    expect(second?.head).toMatchObject({ repository: 'contributor/project', maintainerCanPush: true });
    expect(sourceProjectReads()).toBe(1);
  });

  it('a fork whose source project GitLab will not open is an unnamed fork, never the project branch', async () => {
    answer('GET', SOURCE_PROJECT, { message: '404 Project Not Found' }, 404);
    answer('GET', MR_ROUTE, forkMr({ allow_collaboration: true }));
    const resolved = await gitLabMRConnector.resolveByNumber!('/repo', 31);
    expect(resolved).toMatchObject({ number: 31 });
    expect(resolved?.head).toEqual(expect.objectContaining({ repository: UNNAMED_FORK_REPOSITORY, maintainerCanPush: null }));
  });

  it('a fork whose source project GitLab refuses to show (403) is an unnamed fork, and the merge request still links', async () => {
    answer('GET', SOURCE_PROJECT, { message: '403 Forbidden' }, 403);
    answer('GET', MR_ROUTE, forkMr({ allow_collaboration: true }));
    const resolved = await gitLabMRConnector.resolveByNumber!('/repo', 31);
    expect(resolved).toMatchObject({ number: 31 });
    expect(resolved?.head).toEqual(expect.objectContaining({ repository: UNNAMED_FORK_REPOSITORY, maintainerCanPush: null }));
    expect(reportHandledError).not.toHaveBeenCalled();
  });

  it('remembers a refused source project, so a second resolve does not read it again', async () => {
    answer('GET', SOURCE_PROJECT, { message: '403 Forbidden' }, 403);
    answer('GET', MR_ROUTE, forkMr({ allow_collaboration: true }));
    await gitLabMRConnector.resolveByNumber!('/repo', 31);
    await gitLabMRConnector.resolveByNumber!('/repo', 31);
    expect(sourceProjectReads()).toBe(1);
  });

  it('any other status on the source project still fails the resolve, as a transient answer', async () => {
    answer('GET', SOURCE_PROJECT, { message: '500 Internal Server Error' }, 500);
    answer('GET', MR_ROUTE, forkMr({ allow_collaboration: true }));
    await expect(gitLabMRConnector.resolveByNumber!('/repo', 31)).rejects.toBeInstanceOf(PRResolverTransientError);
  });

  it('a fork whose source project names no path is an unnamed fork', async () => {
    answer('GET', SOURCE_PROJECT, { id: 2 });
    answer('GET', MR_ROUTE, forkMr({ allow_collaboration: true }));
    const resolved = await gitLabMRConnector.resolveByNumber!('/repo', 31);
    expect(resolved?.head?.repository).toBe(UNNAMED_FORK_REPOSITORY);
  });
});

describe('gitLabMRConnector.headRepositoryUrl', () => {
  it.each([
    ['an https remote', 'https://gitlab.com/group/sub/project.git', 'contributor/project', 'https://gitlab.com/contributor/project.git'],
    ['an https remote without .git', 'https://gitlab.com/group/project', 'contributor/project', 'https://gitlab.com/contributor/project'],
    ['an scp-style ssh remote', 'git@gitlab.com:group/sub/project.git', 'contributor/project', 'git@gitlab.com:contributor/project.git'],
    ['an ssh:// remote', 'ssh://git@gitlab.com/group/project.git', 'contributor/project', 'ssh://git@gitlab.com/contributor/project.git'],
    ['a fork in a subgroup', 'https://gitlab.com/group/project.git', 'team/sub/project', 'https://gitlab.com/team/sub/project.git'],
  ])('swaps the whole project path of %s', (_label, originUrl, repository, expected) => {
    expect(gitLabMRConnector.headRepositoryUrl!(originUrl, repository)).toBe(expected);
  });

  it.each([
    ['an origin on another provider', 'https://github.com/owner/repo.git', 'contributor/project'],
    ['a repository path that climbs out', 'https://gitlab.com/group/project.git', 'contributor/../project'],
  ])('builds nothing for %s', (_label, originUrl, repository) => {
    expect(gitLabMRConnector.headRepositoryUrl!(originUrl, repository)).toBeNull();
  });
});

describe('resolving', () => {
  it('reads one merge request by number, with its state and verdict', async () => {
    answer('GET', /\/merge_requests\/31$/, mr({ draft: true, detailed_merge_status: 'draft_status', head_pipeline: { id: 5, status: 'success' } }));
    await expect(gitLabMRConnector.resolveByNumber!('/repo', 31)).resolves.toMatchObject({
      number: 31, url: 'https://gitlab.com/group/sub/project/-/merge_requests/31', state: 'draft', baseRefName: 'main', mergeReadiness: 'blocked',
    });
    expect(state.requests[1].url).toBe('https://gitlab.com/api/v4/projects/group%2Fsub%2Fproject/merge_requests/31');
  });

  it('reads a missing merge request in a project it can open as no PR', async () => {
    await expect(gitLabMRConnector.resolveByNumber!('/repo', 99)).resolves.toBeNull();
  });

  // #1369: a task's own merge request in another project is read by its URL.
  // The checkout's project (group/sub/project) has an !8 of its own that must
  // never be the one read.
  it('resolveByUrl reads the project the URL names, not the checkout\'s', async () => {
    answer('GET', /\/projects\/other%2Fproj$/, { id: 2 });
    answer('GET', /\/projects\/other%2Fproj\/merge_requests\/8$/, mr({
      iid: 8, web_url: 'https://gitlab.com/other/proj/-/merge_requests/8', state: 'merged',
    }));
    await expect(gitLabMRConnector.resolveByUrl!('https://gitlab.com/other/proj/-/merge_requests/8', '/repo')).resolves.toMatchObject({
      number: 8, url: 'https://gitlab.com/other/proj/-/merge_requests/8', state: 'merged',
    });
    const paths = state.requests.map((request) => new URL(request.url).pathname);
    expect(paths).toContain('/api/v4/projects/other%2Fproj/merge_requests/8');
    expect(paths.some((requestPath) => requestPath.includes('group%2Fsub%2Fproject'))).toBe(false);
  });

  it('picks the branch\'s own merge request over a fork\'s, then reads it whole for the verdict', async () => {
    answer('GET', /\/merge_requests$/, [
      mr({ iid: 40, source_project_id: 9 }),
      mr({ iid: 31 }),
    ]);
    answer('GET', /\/merge_requests\/31$/, mr({ detailed_merge_status: 'mergeable', head_pipeline: { id: 5, status: 'success' } }));
    await expect(gitLabMRConnector.resolveForBranch('/repo', 'feature', 'main')).resolves.toMatchObject({ number: 31, mergeReadiness: 'ready' });
    const list = new URL(state.requests[1].url);
    expect(Object.fromEntries(list.searchParams)).toEqual({ source_branch: 'feature', state: 'all', per_page: '100' });
  });

  it('resolves nothing on a repository GitLab does not host', async () => {
    state.remotes = ['https://github.com/owner/repo.git'];
    await expect(gitLabMRConnector.resolveForBranch('/repo', 'feature')).resolves.toBeNull();
    expect(state.requests).toEqual([]);
  });

  it('never takes a merge request whose merge or squash product the commit is', async () => {
    answer('GET', /\/repository\/commits\/[^/]+\/merge_requests$/, [
      mr({ iid: 1, state: 'merged', merge_commit_sha: 'abc' }),
      mr({ iid: 2, state: 'merged', squash_commit_sha: 'abc' }),
    ]);
    await expect(gitLabMRConnector.resolveByCommit!('/repo', 'abc', 'feature')).resolves.toBeNull();
  });

  it('keeps a fast-forward merge only for the task on its branch, with no verdict', async () => {
    answer('GET', /\/repository\/commits\/[^/]+\/merge_requests$/, [
      mr({ iid: 7, state: 'merged', sha: 'abc', source_branch: 'other', detailed_merge_status: 'mergeable' }),
    ]);
    await expect(gitLabMRConnector.resolveByCommit!('/repo', 'abc', 'feature')).resolves.toBeNull();
    clearGitLabProjectsSeen();
    const owned = await gitLabMRConnector.resolveByCommit!('/repo', 'abc', 'other');
    expect(owned).toMatchObject({ number: 7, state: 'merged' });
    expect(owned && 'mergeReadiness' in owned).toBe(false);
  });
});

describe('merge readiness', () => {
  it.each([
    [{ has_conflicts: true, detailed_merge_status: 'mergeable' }, 'conflicting'],
    [{ detailed_merge_status: 'ci_must_pass', head_pipeline: { id: 1, status: 'failed' } }, 'failing'],
    [{ detailed_merge_status: 'draft_status', head_pipeline: { id: 1, status: 'failed' } }, 'blocked'],
    [{ detailed_merge_status: 'ci_still_running', head_pipeline: { id: 1, status: 'running' } }, 'running'],
    [{ detailed_merge_status: 'not_approved', head_pipeline: { id: 1, status: 'pending' } }, 'queued'],
    [{ detailed_merge_status: 'ci_must_pass', head_pipeline: null }, 'queued'],
    [{ detailed_merge_status: 'mergeable', head_pipeline: { id: 1, status: 'success' } }, 'ready'],
    [{ detailed_merge_status: 'discussions_not_resolved' }, 'blocked'],
    [{ detailed_merge_status: 'checking' }, 'unknown'],
  ])('folds %j to %s', (fields, verdict) => {
    expect(foldGitLabMergeReadiness(mr(fields))).toBe(verdict);
  });

  it('gives no verdict for a payload that carries none', () => {
    expect(foldGitLabMergeReadiness(mr())).toBeUndefined();
  });
});

describe('checks and logs', () => {
  it('lists the head pipeline\'s jobs and bridges, an allowed failure as skipped', async () => {
    answer('GET', /\/merge_requests\/31$/, mr({ head_pipeline: { id: 5, status: 'failed', web_url: 'https://gitlab.com/group/sub/project/-/pipelines/5' } }));
    answer('GET', /\/pipelines\/5\/jobs$/, [
      { id: 11, name: 'unit', stage: 'test', status: 'failed', web_url: 'https://gitlab.com/j/11' },
      { id: 12, name: 'lint', stage: 'test', status: 'failed', allow_failure: true },
      { id: 13, name: 'build', stage: 'build', status: 'success' },
      { id: 14, name: 'deploy', stage: 'deploy', status: 'manual' },
      { id: 15, name: 'e2e', stage: 'test', status: 'running' },
    ]);
    answer('GET', /\/pipelines\/5\/bridges$/, [{ id: 16, name: 'downstream', stage: 'deploy', status: 'canceled' }]);
    const listed = await gitLabMRConnector.listChecks!('/repo', 31);
    expect(listed?.checksPageUrl).toBe('https://gitlab.com/group/sub/project/-/merge_requests/31/pipelines');
    expect(listed?.checks.map((check) => [check.id, check.status, check.group, check.hasLog])).toEqual([
      ['job-11', 'failed', 'test', true],
      ['job-12', 'skipped', 'test', true],
      ['job-13', 'passed', 'build', true],
      ['job-14', 'skipped', 'deploy', true],
      ['job-15', 'pending', 'test', true],
      ['bridge-16', 'failed', 'deploy', false],
    ]);
    expect(listed?.checks[1].url).toBe('https://gitlab.com/group/sub/project/-/pipelines/5');
  });

  it('lists no checks for a merge request with no pipeline', async () => {
    answer('GET', /\/merge_requests\/31$/, mr());
    await expect(gitLabMRConnector.listChecks!('/repo', 31)).resolves.toEqual({
      checks: [], checksPageUrl: 'https://gitlab.com/group/sub/project/-/merge_requests/31/pipelines',
    });
  });

  it('reads a job\'s log as the runner showed it, without section markers or overwritten text', async () => {
    answer('GET', /\/jobs\/11\/trace$/, 'section_start:1700000000:step_script\r\u001b[0KRunning tests\nprogress 10%\rprogress 100%\nFAIL src/app.test.ts\nsection_end:1700000001:step_script\r\u001b[0K\n');
    const check = { id: 'job-11', name: 'unit', group: 'test', url: null, status: 'failed' as const, hasLog: true };
    const log = await gitLabMRConnector.fetchCheckLog!('/repo', 31, check, 2000);
    expect(log).toContain('Running tests');
    expect(log).toContain('progress 100%');
    expect(log).toContain('FAIL src/app.test.ts');
    expect(log).not.toContain('section_');
    expect(log).not.toContain('progress 10%');
  });

  it('has no log for a bridge', async () => {
    const check = { id: 'bridge-16', name: 'downstream', group: 'deploy', url: null, status: 'failed' as const, hasLog: false };
    await expect(gitLabMRConnector.fetchCheckLog!('/repo', 31, check, 2000)).resolves.toBeNull();
    expect(state.requests).toEqual([]);
  });

  // gitlab.com runners prefix every line with a timestamp, a stream and a continuation flag.
  // Left in, an agent reads "00O" and "01O+" on every line of the failure it is asked to fix.
  it('reads a timestamped runner log without the runner\'s line prefixes', async () => {
    answer('GET', /\/jobs\/11\/trace$/, [
      '2026-12-06T17:18:16.689379Z 00O \u001b[0KRunning with gitlab-runner 19.7.0\u001b[0;m',
      '2026-12-06T17:18:16.689456Z 00O section_start:1796577496:prepare_executor\r\u001b[0K',
      '2026-12-06T17:18:16.689460Z 00O+\u001b[0K\u001b[36;1mPreparing the executor\u001b[0;m',
      '2026-12-06T17:18:48.505564Z 01O expected 2, got 3',
      '2026-12-06T17:18:48.509000Z 01E npm ERR! code 1',
      '2026-12-06T17:18:48.913360Z 00O \u001b[31;1mERROR: Job failed: exit code 1\u001b[0;m',
      '',
    ].join('\n'));
    const check = { id: 'job-11', name: 'unit', group: 'test', url: null, status: 'failed' as const, hasLog: true };
    const log = await gitLabMRConnector.fetchCheckLog!('/repo', 31, check, 2000);
    expect(log?.split('\n')).toEqual(expect.arrayContaining([
      'Running with gitlab-runner 19.7.0',
      'Preparing the executor',
      'expected 2, got 3',
      'npm ERR! code 1',
      'ERROR: Job failed: exit code 1',
    ]));
    expect(log).not.toMatch(/\b0[01][OE]\b|\b00O\+|2026-12-06T|section_/);
  });

  it('strips one marker line the way GitLab draws it', () => {
    expect(stripGitLabLogLine('section_start:1700000000:prepare\r\u001b[0KPreparing')).toBe('\u001b[0KPreparing');
  });
});

describe('creating', () => {
  const INPUT = { head: 'feature', base: 'main', title: 'feat: add export', body: 'Adds the export.', draft: false };

  it('posts the merge request, with a Draft: title for a draft, and reads its number', async () => {
    answer('POST', /\/merge_requests$/, { iid: 32, web_url: 'https://gitlab.com/group/sub/project/-/merge_requests/32' }, 201);
    await expect(gitLabMRConnector.createPullRequest!('/repo', { ...INPUT, draft: true })).resolves.toEqual({
      number: 32, url: 'https://gitlab.com/group/sub/project/-/merge_requests/32',
    });
    const post = state.requests.find((request) => request.method === 'POST');
    expect(JSON.parse(post?.body ?? '{}')).toEqual({
      source_branch: 'feature', target_branch: 'main', title: 'Draft: feat: add export', description: 'Adds the export.',
    });
  });

  it('hands the agent GitLab\'s refusal of the merge request itself', async () => {
    answer('POST', /\/merge_requests$/, { message: ['Another open merge request already exists for this source branch: !31'] }, 409);
    const error = await gitLabMRConnector.createPullRequest!('/repo', INPUT).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PRCreateError);
    expect((error as PRCreateError).output).toContain('Another open merge request already exists');
  });

  // When the scopes were unknown, Create stays on, so GitLab's own refusal at Create is the fallback.
  it('shows the user a sign-in that cannot create, with where to reconnect, on one line', async () => {
    answer('POST', /\/merge_requests$/, { error: 'insufficient_scope', error_description: 'The request requires higher privileges than provided by the access token.' }, 403);
    const error = await gitLabMRConnector.createPullRequest!('/repo', INPUT).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PRResolverUnavailableError);
    expect((error as Error).message).not.toContain('\n');
    expect((error as Error).message).toContain('Reconnect GitLab in Backlog > Import Tasks.');
  });
});

describe('createBlockedReason', () => {
  it('names a missing sign-in, and a read-only one, and lets a writable one create', async () => {
    state.credentials = {};
    await expect(gitLabMRConnector.createBlockedReason!('/repo')).resolves.toEqual({ kind: 'sign-in-missing', provider: 'GitLab' });
    state.credentials = { [TOKEN.site]: { ...TOKEN, scopes: ['read_api'] } };
    await expect(gitLabMRConnector.createBlockedReason!('/repo')).resolves.toEqual({ kind: 'sign-in-read-only', provider: 'GitLab' });
    state.credentials = { [TOKEN.site]: TOKEN };
    await expect(gitLabMRConnector.createBlockedReason!('/repo')).resolves.toBeNull();
  });

  it('never blocks on scopes it does not know yet', async () => {
    state.credentials = { [TOKEN.site]: { ...TOKEN, scopes: undefined } };
    await expect(gitLabMRConnector.createBlockedReason!('/repo')).resolves.toBeNull();
  });

  it('blocks nothing on a repository GitLab does not host', async () => {
    state.remotes = ['https://github.com/owner/repo.git'];
    await expect(gitLabMRConnector.createBlockedReason!('/repo')).resolves.toBeNull();
  });
});

describe('signInMissingFor', () => {
  const MR_URL = 'https://gitlab.com/group/sub/project/-/merge_requests/31';

  it('names GitLab for a link on a server with no saved sign-in, and nothing for one with', async () => {
    await expect(gitLabMRConnector.signInMissingFor!(MR_URL)).resolves.toBeNull();
    await expect(gitLabMRConnector.signInMissingFor!('https://gitlab.example.com/team/app/-/merge_requests/4')).resolves.toBe('GitLab');
    state.credentials = {};
    await expect(gitLabMRConnector.signInMissingFor!(MR_URL)).resolves.toBe('GitLab');
  });

  it('covers a server under a context path by the sign-in on its host', async () => {
    state.credentials = { 'https://git.example.com/gitlab': { ...TOKEN, site: 'https://git.example.com/gitlab' } };
    await expect(gitLabMRConnector.signInMissingFor!('https://git.example.com/other/group/app/-/merge_requests/4')).resolves.toBeNull();
  });

  // A revoked token is still saved: the pill, Create and the Changes panel must agree it needs connecting.
  it('names GitLab once GitLab refuses the saved sign-in, until it is saved again', async () => {
    state.routes = [];
    answer('GET', PROJECT, { message: '401 Unauthorized' }, 401);
    await expect(gitLabMRConnector.resolveByNumber!('/repo', 31)).rejects.toBeInstanceOf(PRSignInRequiredError);
    await expect(gitLabMRConnector.signInMissingFor!(MR_URL)).resolves.toBe('GitLab');
    await expect(gitLabMRConnector.createBlockedReason!('/repo')).resolves.toEqual({ kind: 'sign-in-missing', provider: 'GitLab' });

    state.credentials = { [TOKEN.site]: { ...TOKEN, savedAt: '2026-12-07T00:00:00.000Z' } };
    await expect(gitLabMRConnector.signInMissingFor!(MR_URL)).resolves.toBeNull();
    await expect(gitLabMRConnector.createBlockedReason!('/repo')).resolves.toBeNull();
  });

  it('forgets the refusal once a request with the same sign-in succeeds', async () => {
    state.routes = [];
    answer('GET', PROJECT, { message: '401 Unauthorized' }, 401);
    await gitLabMRConnector.resolveByNumber!('/repo', 31).catch(() => undefined);
    await expect(gitLabMRConnector.signInMissingFor!(MR_URL)).resolves.toBe('GitLab');

    state.routes = [];
    answer('GET', PROJECT, { id: 1 });
    answer('GET', /\/merge_requests\/31$/, mr({ detailed_merge_status: 'mergeable', head_pipeline: { id: 5, status: 'success' } }));
    await expect(gitLabMRConnector.resolveByNumber!('/repo', 31)).resolves.toMatchObject({ number: 31 });
    await expect(gitLabMRConnector.signInMissingFor!(MR_URL)).resolves.toBeNull();
  });

  it('forgets the refusal once GitLab answers the same sign-in, and a failing server does not', async () => {
    state.routes = [];
    answer('GET', PROJECT, { message: '401 Unauthorized' }, 401);
    await gitLabMRConnector.resolveByNumber!('/repo', 31).catch(() => undefined);

    state.routes = [];
    answer('GET', PROJECT, { message: '503 Service Unavailable' }, 503);
    await gitLabMRConnector.resolveByNumber!('/repo', 31).catch(() => undefined);
    await expect(gitLabMRConnector.signInMissingFor!(MR_URL)).resolves.toBe('GitLab');

    state.routes = [];
    answer('GET', PROJECT, { message: '403 Forbidden' }, 403);
    await gitLabMRConnector.resolveByNumber!('/repo', 31).catch(() => undefined);
    await expect(gitLabMRConnector.signInMissingFor!(MR_URL)).resolves.toBeNull();
  });
});

describe('detection', () => {
  it('finds the last merge request link in an agent\'s output, under any depth of groups', () => {
    expect(gitLabMRConnector.extract('Created https://gitlab.com/a/b/-/merge_requests/3 then https://gitlab.example.com/x/y/z/-/merge_requests/41.'))
      .toEqual({ url: 'https://gitlab.example.com/x/y/z/-/merge_requests/41', number: 41 });
    expect(gitLabMRConnector.extract('https://github.com/a/b/pull/3')).toBeNull();
  });

  it.each([
    ['glab mr create --fill', true],
    ['glab mr view 31', true],
    ['curl -X POST https://gitlab.com/api/v4/projects/1/merge_requests', true],
    ['glab mr list', false],
    ['gh pr create', false],
  ])('matches the command %s: %s', (command, matched) => {
    expect(gitLabMRConnector.matchesCommand!(command)).toBe(matched);
  });
});
