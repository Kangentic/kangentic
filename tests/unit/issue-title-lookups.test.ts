/**
 * The issue title lookups behind a task's issue links (#1317):
 * GitHubImporter.viewIssue (gh) and AzureDevOpsImporter.viewWorkItemTitle (az).
 *
 * CLI answers used: `gh issue view <n> --repo <repo> --json title` prints
 * {"title":"..."}; `az boards work-item show --fields System.Title --output json`
 * prints {"fields":{"System.Title":"..."}, ...}. Both run through a mocked
 * `which` and `execFile`, the same shim as tests/unit/gh-client-import.test.ts
 * and tests/unit/azure-devops-fetch-work-item-ids.test.ts.
 *
 * The regression this guards: Node's exec error message opens with the whole
 * command line, which carries the repository or organization. A repository
 * named oauth-app reads as "auth" and an organization named network-ops reads
 * as "network", so a lookup that classified on the message turned a missing
 * issue into an unavailable or transient failure. Lookups classify on stderr only.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';

const state = vi.hoisted(() => ({
  whichResult: '/usr/bin/cli' as string | Error,
  stdout: '{}',
  failure: null as Error | null,
  calls: [] as Array<readonly string[]>,
}));

vi.mock('which', () => ({
  default: async () => {
    if (state.whichResult instanceof Error) throw state.whichResult;
    return state.whichResult;
  },
}));

vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const promisifyCustom = Symbol.for('nodejs.util.promisify.custom');
  const mockExecFile = Object.assign(
    (...mockArgs: unknown[]) => {
      const callback = mockArgs[mockArgs.length - 1];
      if (typeof callback === 'function') callback(null, { stdout: '{}', stderr: '' });
    },
    {
      [promisifyCustom]: async (_file: string, args?: readonly string[] | unknown) => {
        state.calls.push(Array.isArray(args) ? (args as readonly string[]) : []);
        if (state.failure) throw state.failure;
        return { stdout: state.stdout, stderr: '' };
      },
    },
  );
  return { ...original, execFile: mockExecFile };
});

const { GitHubImporter, GhUnavailableError, GhTransientError } = await import('../../src/main/boards/adapters/github-common/gh-client');
const { AzureDevOpsImporter, AzUnavailableError, AzTransientError } = await import('../../src/main/boards/adapters/azure-devops/client');

/** A rejection shaped like execFile's: the message opens with the command line, then the CLI's stderr. */
function execFailure(commandLine: string, stderr: string, extra: Record<string, unknown> = {}): Error {
  return Object.assign(new Error(`Command failed: ${commandLine}\n${stderr}`), {
    code: 1, killed: false, signal: null, stdout: '', stderr, ...extra,
  });
}

beforeEach(() => {
  state.whichResult = '/usr/bin/cli';
  state.stdout = '{}';
  state.failure = null;
  state.calls = [];
});

describe('GitHubImporter.viewIssue', () => {
  const GH_COMMAND = 'gh issue view 7 --repo acme/oauth-app --json title';
  const GH_NOT_FOUND = 'GraphQL: Could not resolve to an issue or pull request with the number of 99999. (repository.issue)';

  it('returns the title from gh\'s answer and asks for it by number and repository', async () => {
    state.stdout = JSON.stringify({ title: 'Crash on save' });
    const result = await new GitHubImporter().viewIssue('acme/web', '12');
    expect(result).toEqual({ title: 'Crash on save' });
    expect(state.calls).toHaveLength(1);
    const args = state.calls[0];
    expect(args).toEqual(expect.arrayContaining(['issue', 'view', '12', '--repo', 'acme/web', '--json', 'title']));
  });

  it('returns null when the answer carries no string title', async () => {
    state.stdout = JSON.stringify({ title: 5 });
    expect(await new GitHubImporter().viewIssue('acme/web', '12')).toBeNull();
  });

  it('returns null for an issue gh cannot find', async () => {
    state.failure = execFailure('gh issue view 99999 --repo acme/web --json title', GH_NOT_FOUND);
    expect(await new GitHubImporter().viewIssue('acme/web', '99999')).toBeNull();
  });

  it('still returns null for a missing issue when the command line names oauth-app (stderr only)', async () => {
    state.failure = execFailure(GH_COMMAND, GH_NOT_FOUND);
    expect(state.failure.message).toContain('--repo acme/oauth-app');
    expect(await new GitHubImporter().viewIssue('acme/oauth-app', '7')).toBeNull();
  });

  it('throws GhUnavailableError when stderr says the sign-in failed', async () => {
    state.failure = execFailure(GH_COMMAND, 'HTTP 401: Bad credentials (https://api.github.com/graphql)');
    await expect(new GitHubImporter().viewIssue('acme/oauth-app', '7')).rejects.toBeInstanceOf(GhUnavailableError);
  });

  it('throws GhTransientError when the call timed out', async () => {
    state.failure = execFailure(GH_COMMAND, '', { killed: true, signal: 'SIGTERM', code: null });
    await expect(new GitHubImporter().viewIssue('acme/web', '7')).rejects.toBeInstanceOf(GhTransientError);
  });

  it('throws GhUnavailableError when gh is not installed', async () => {
    state.whichResult = new Error('not found: gh');
    await expect(new GitHubImporter().viewIssue('acme/web', '7')).rejects.toBeInstanceOf(GhUnavailableError);
  });

  it('returns null without running gh for a number that is not digits or a repository starting with a dash', async () => {
    const importer = new GitHubImporter();
    expect(await importer.viewIssue('acme/web', '12a')).toBeNull();
    expect(await importer.viewIssue('acme/web', '')).toBeNull();
    expect(await importer.viewIssue('acme/web', '1234567890')).toBeNull();
    expect(await importer.viewIssue('--hostname=evil/x', '12')).toBeNull();
    expect(state.calls).toEqual([]);
  });
});

describe('AzureDevOpsImporter.viewWorkItemTitle', () => {
  const AZ_COMMAND = 'az boards work-item show --organization https://dev.azure.com/network-ops --id 7 --fields System.Title';
  const AZ_NOT_FOUND = 'ERROR: TF401232: Work item 99999 does not exist, or you do not have permissions to read it.';

  it('returns the System.Title field from az\'s answer', async () => {
    state.stdout = JSON.stringify({ id: 12, fields: { 'System.Title': 'Login page is slow' } });
    const result = await new AzureDevOpsImporter().viewWorkItemTitle('acme', '12');
    expect(result).toBe('Login page is slow');
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]).toEqual(expect.arrayContaining(['boards', 'work-item', 'show', '--id', '12', '--fields', 'System.Title']));
  });

  it('returns null when the answer has no string title', async () => {
    state.stdout = JSON.stringify({ fields: {} });
    expect(await new AzureDevOpsImporter().viewWorkItemTitle('acme', '12')).toBeNull();
  });

  it('returns null for a work item az cannot find', async () => {
    state.failure = execFailure('az boards work-item show --id 99999', AZ_NOT_FOUND);
    expect(await new AzureDevOpsImporter().viewWorkItemTitle('acme', '99999')).toBeNull();
  });

  it('still returns null for a missing work item when the command line names network-ops (stderr only)', async () => {
    state.failure = execFailure(AZ_COMMAND, AZ_NOT_FOUND);
    expect(state.failure.message).toContain('network-ops');
    expect(await new AzureDevOpsImporter().viewWorkItemTitle('network-ops', '7')).toBeNull();
  });

  it('throws AzUnavailableError when stderr says to run az login', async () => {
    state.failure = execFailure(AZ_COMMAND, 'ERROR: Please run \'az login\' to setup account.');
    await expect(new AzureDevOpsImporter().viewWorkItemTitle('network-ops', '7')).rejects.toBeInstanceOf(AzUnavailableError);
  });

  it('throws AzTransientError when the call timed out', async () => {
    state.failure = execFailure(AZ_COMMAND, '', { killed: true, signal: 'SIGTERM', code: null });
    await expect(new AzureDevOpsImporter().viewWorkItemTitle('acme', '7')).rejects.toBeInstanceOf(AzTransientError);
  });

  it('throws AzUnavailableError when az is not installed', async () => {
    state.whichResult = new Error('not found: az');
    await expect(new AzureDevOpsImporter().viewWorkItemTitle('acme', '7')).rejects.toBeInstanceOf(AzUnavailableError);
  });

  it('returns null without running az for an id that is not digits', async () => {
    const importer = new AzureDevOpsImporter();
    expect(await importer.viewWorkItemTitle('acme', '12a')).toBeNull();
    expect(await importer.viewWorkItemTitle('acme', '')).toBeNull();
    expect(state.calls).toEqual([]);
  });
});

// A pull request linked as an issue (#1369). Its id is not a work item's, so
// asking `az boards` for it would title a different item.
describe('AzureDevOpsImporter.viewPullRequestTitle', () => {
  it('reads the title with az repos pr show, by id in the organization', async () => {
    state.stdout = JSON.stringify('Pin the build image');
    const result = await new AzureDevOpsImporter().viewPullRequestTitle('acme', '5');
    expect(result).toBe('Pin the build image');
    expect(state.calls).toHaveLength(1);
    expect(state.calls[0]).toEqual(expect.arrayContaining(['repos', 'pr', 'show', '--id', '5', '--query', 'title']));
    expect(state.calls[0]).not.toContain('work-item');
  });

  it('throws AzUnavailableError when stderr says to run az login', async () => {
    state.failure = execFailure('az repos pr show --id 5', 'ERROR: Please run \'az login\' to setup account.');
    await expect(new AzureDevOpsImporter().viewPullRequestTitle('acme', '5')).rejects.toBeInstanceOf(AzUnavailableError);
  });

  it('returns null without running az for an id that is not digits', async () => {
    expect(await new AzureDevOpsImporter().viewPullRequestTitle('acme', '5a')).toBeNull();
    expect(state.calls).toEqual([]);
  });
});
