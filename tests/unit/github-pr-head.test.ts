/**
 * The head a task stores for a GitHub pull request (#1397), over a stubbed `gh`.
 *
 * Fixtures follow the shapes GitHub documents, not hand-picked ones the code
 * would be fitted to:
 * - `gh pr view --json` answers `headRepository` and `headRepositoryOwner` as
 *   objects (`{ id, name }` and `{ id, login, name }`), `null` for a deleted
 *   fork, and `isCrossRepository` for a fork.
 * - The GraphQL schema types `Repository.viewerPermission` as the
 *   `RepositoryPermission` enum (ADMIN, MAINTAIN, WRITE, TRIAGE, READ) or null,
 *   and `PullRequest.headRepository` as nullable, so a deleted fork answers
 *   `headRepository: null`. A failed query answers `{"data":null,"errors":[...]}`.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { UNNAMED_FORK_REPOSITORY } from '../../src/shared/types';

const state = vi.hoisted(() => ({
  prView: '' as string,
  permissionReply: '' as string | Error,
  calls: [] as Array<readonly string[]>,
}));

vi.mock('../../src/main/git/git-remotes', () => ({
  readRemoteUrls: async () => ['https://github.com/base-org/repo.git'],
  invalidateRemoteUrlsCache: () => {},
}));
vi.mock('../../src/main/git/remote-git', () => ({ remoteGitRunnerFor: () => null }));
vi.mock('which', () => ({ default: async () => '/usr/bin/gh' }));
vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const promisifyCustom = Symbol.for('nodejs.util.promisify.custom');
  const mockExecFile = Object.assign(() => undefined, {
    [promisifyCustom]: async (_file: string, args?: readonly string[]) => {
      const argv = Array.isArray(args) ? args : [];
      state.calls.push(argv);
      if (argv[0] === 'pr' && (argv[1] === 'view' || argv[1] === 'list')) return { stdout: state.prView, stderr: '' };
      if (argv[0] === 'api' && argv.some((argument) => argument.includes('viewerPermission'))) {
        if (state.permissionReply instanceof Error) throw state.permissionReply;
        return { stdout: state.permissionReply, stderr: '' };
      }
      // The merge-bypass and required-checks reads: GitHub's answer for a query that failed.
      return { stdout: '{"data":null}', stderr: '' };
    },
  });
  return { ...original, execFile: mockExecFile };
});

const { GitHubImporter } = await import('../../src/main/boards/adapters/github-common/gh-client');
const { gitHubPRConnector } = await import('../../src/main/pr/adapters/github/github-connector');

const HEAD_SHA = 'abcdef1234567890abcdef1234567890abcdef12';

function permissionReplyFor(viewerPermission: string): string {
  return JSON.stringify({ data: { repository: { pullRequest: { headRepository: { viewerPermission } } } } });
}

/** A `gh pr view --json` payload for a PR whose head is in a fork. */
function forkPrView(fields: Record<string, unknown> = {}): string {
  return JSON.stringify({
    number: 31, url: 'https://github.com/base-org/repo/pull/31', state: 'OPEN', isDraft: false,
    headRefName: 'fork-branch', baseRefName: 'main', updatedAt: '2026-12-01T00:00:00Z',
    isCrossRepository: true, headRefOid: HEAD_SHA,
    headRepository: { id: 'R_kgDOExample', name: 'repo' },
    headRepositoryOwner: { id: 'MDQ6VXNlcjE=', login: 'contributor', name: 'Contributor' },
    maintainerCanModify: false,
    ...fields,
  });
}

function permissionCalls(): number {
  return state.calls.filter((argv) => argv[0] === 'api' && argv.some((argument) => argument.includes('viewerPermission'))).length;
}

beforeEach(() => {
  state.prView = forkPrView();
  state.permissionReply = permissionReplyFor('READ');
  state.calls = [];
});

describe('GitHubImporter.resolveHeadRepositoryPermission', () => {
  it('reads the viewer permission off the GraphQL envelope', async () => {
    state.permissionReply = permissionReplyFor('READ');
    await expect(new GitHubImporter().resolveHeadRepositoryPermission('/repo', 31)).resolves.toBe('READ');
  });

  it.each([
    ['a deleted fork (headRepository null)', JSON.stringify({ data: { repository: { pullRequest: { headRepository: null } } } })],
    ['a null pull request', JSON.stringify({ data: { repository: { pullRequest: null } } })],
    ['a failed query (data null)', '{"data":null,"errors":[{"type":"NOT_FOUND","message":"Could not resolve to a PullRequest"}]}'],
    ['a literal data null reply', '{"data":null}'],
    ['a permission that is not a string', JSON.stringify({ data: { repository: { pullRequest: { headRepository: { viewerPermission: 3 } } } } })],
    ['output that is not JSON', 'gh: HTTP 502 <html>Bad Gateway</html>'],
    ['JSON null', 'null'],
  ])('answers null for %s', async (_label, reply) => {
    state.permissionReply = reply;
    await expect(new GitHubImporter().resolveHeadRepositoryPermission('/repo', 31)).resolves.toBeNull();
  });

  it('answers null when gh fails, and never throws', async () => {
    state.permissionReply = Object.assign(new Error('Command failed: gh'), { stderr: 'HTTP 401', code: 1 });
    await expect(new GitHubImporter().resolveHeadRepositoryPermission('/repo', 31)).resolves.toBeNull();
  });

  it.each([0, -1, 1.5, Number.NaN])('asks nothing for the PR number %s', async (prNumber) => {
    await expect(new GitHubImporter().resolveHeadRepositoryPermission('/repo', prNumber)).resolves.toBeNull();
    expect(permissionCalls()).toBe(0);
  });
});

describe('the head of a fork PR from gh pr view', () => {
  it('names the fork from its owner login over the repository name, and can push when the author allows edits, with no permission call', async () => {
    state.prView = forkPrView({ maintainerCanModify: true });
    const resolved = await gitHubPRConnector.resolveByNumber!('/repo', 31);
    expect(resolved?.head).toEqual({ sha: HEAD_SHA, branch: 'fork-branch', repository: 'contributor/repo', maintainerCanPush: true });
    expect(permissionCalls()).toBe(0);
  });

  it.each([
    ['READ', false],
    ['TRIAGE', false],
    ['WRITE', true],
    ['MAINTAIN', true],
    ['ADMIN', true],
  ])('with edits off and viewerPermission %s, maintainerCanPush is %s', async (permission, expected) => {
    state.permissionReply = permissionReplyFor(permission);
    const resolved = await gitHubPRConnector.resolveByNumber!('/repo', 31);
    expect(resolved?.head).toEqual({ sha: HEAD_SHA, branch: 'fork-branch', repository: 'contributor/repo', maintainerCanPush: expected });
    expect(permissionCalls()).toBe(1);
  });

  it.each([
    ['a null headRepository reply', JSON.stringify({ data: { repository: { pullRequest: { headRepository: null } } } })],
    ['a {"data":null} reply', '{"data":null}'],
    ['output that is not JSON', 'not json at all'],
    ['a permission value outside the enum', permissionReplyFor('SUPERUSER')],
  ])('with edits off and %s, maintainerCanPush is unknown, never false', async (_label, reply) => {
    state.permissionReply = reply;
    const resolved = await gitHubPRConnector.resolveByNumber!('/repo', 31);
    expect(resolved?.head).toEqual({ sha: HEAD_SHA, branch: 'fork-branch', repository: 'contributor/repo', maintainerCanPush: null });
  });

  it('a fork whose repository gh no longer names is an unnamed fork with no push answer, never the base branch', async () => {
    state.prView = forkPrView({ headRepository: null, headRepositoryOwner: null });
    const resolved = await gitHubPRConnector.resolveByNumber!('/repo', 31);
    expect(resolved?.head).toEqual({ sha: HEAD_SHA, branch: 'fork-branch', repository: UNNAMED_FORK_REPOSITORY, maintainerCanPush: null });
    // headOf drops any push answer for a fork it cannot name, so the permission call is skipped.
    expect(permissionCalls()).toBe(0);
  });

  it('a PR inside the base repository names no repository and has no push answer', async () => {
    state.prView = forkPrView({
      isCrossRepository: false,
      headRepository: { id: 'R_kgDOExample', name: 'repo' },
      headRepositoryOwner: { id: 'MDEyOk9yZ2FuaXphdGlvbjE=', login: 'base-org', name: 'Base Org' },
    });
    const resolved = await gitHubPRConnector.resolveByNumber!('/repo', 31);
    expect(resolved?.head).toEqual({ sha: HEAD_SHA, branch: 'fork-branch', repository: null, maintainerCanPush: null });
    expect(permissionCalls()).toBe(0);
  });

  it('a payload with no head commit has no head', async () => {
    state.prView = forkPrView({ headRefOid: undefined });
    const resolved = await gitHubPRConnector.resolveByNumber!('/repo', 31);
    expect(resolved).not.toHaveProperty('head');
  });
});

describe('the head of a fork PR from gh pr list', () => {
  it('asks for the fields the head is built from', async () => {
    state.prView = JSON.stringify([JSON.parse(forkPrView({ maintainerCanModify: true }))]);
    const items = await new GitHubImporter().resolvePRByBranch('/repo', 'fork-branch');
    const listCall = state.calls.find((argv) => argv[0] === 'pr' && argv[1] === 'list');
    const requestedFields = listCall?.[listCall.indexOf('--json') + 1] ?? '';
    for (const field of ['isCrossRepository', 'headRefOid', 'headRepository', 'headRepositoryOwner', 'maintainerCanModify']) {
      expect(requestedFields.split(',')).toContain(field);
    }
    expect(items).toHaveLength(1);
  });
});
