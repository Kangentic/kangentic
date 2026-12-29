/**
 * A refresh of a task that holds a PR, when the provider CLI answers with output this app
 * cannot read (Sentry DESKTOP-6J, DESKTOP-6H, GitHub #1045).
 *
 * `gh pr view --json` exited 0 and printed something that is not JSON. The client reported
 * the SyntaxError and then answered "no PR", the same answer as a clean miss, so a background
 * refresh (which never passes `preserveLinkOnNotFound`) cleared the task's `pr_url` and
 * `pr_number`. These run the REAL linker, registry, connectors and clients over a stubbed
 * `execFile`, so the whole path from the CLI's bytes to the task row is the one that shipped.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Task } from '../../src/shared/types';

const cli = vi.hoisted(() => ({
  /** Answers one CLI call from its argv: a string is stdout, a thrown error is the exec's rejection. */
  respond: (() => 'not json') as (args: readonly string[]) => string,
  /** The environment each CLI call was started with, in call order. */
  environments: [] as Array<Record<string, string | undefined>>,
}));

const remotes = vi.hoisted(() => ({ urls: ['https://github.com/owner/repo.git'] as readonly string[] }));

const reportHandledError = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError }));

vi.mock('../../src/main/git/git-remotes', () => ({
  readRemoteUrls: async () => remotes.urls,
  invalidateRemoteUrlsCache: () => {},
}));

vi.mock('which', () => ({ default: async () => '/usr/bin/cli' }));

vi.mock('node:child_process', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:child_process')>();
  const promisifyCustom = Symbol.for('nodejs.util.promisify.custom');
  const mockExecFile = Object.assign(() => undefined, {
    [promisifyCustom]: async (_file: string, args?: readonly string[], options?: { env?: Record<string, string | undefined> }) => {
      cli.environments.push(options?.env ?? {});
      const argv = Array.isArray(args) ? args : [];
      // On Windows `execAz` runs `cmd.exe /c az ...`; answer from the az argv either way.
      const tail = argv[0] === '/c' && argv[1] === 'az' ? argv.slice(2) : argv;
      return { stdout: cli.respond(tail), stderr: '' };
    },
  });
  return { ...original, execFile: mockExecFile };
});

// The task below has no worktree and no commit, so no git read runs; stub the client anyway
// so a regression that reached one fails here rather than shelling out.
vi.mock('../../src/main/git/git-client', () => ({
  gitAt: () => ({
    revparse: async () => { throw new Error('no git read expected'); },
    raw: async () => { throw new Error('no git read expected'); },
  }),
}));
vi.mock('../../src/main/ipc/helpers/project-repos', () => ({ getProjectRepos: () => ({}) }));
vi.mock('../../src/main/diagnostics/ipc-recorder', () => ({ recordPush: vi.fn() }));
vi.mock('../../src/main/analytics/usage', () => ({ trackFeatureUsed: vi.fn() }));

const { linkPRForTask, clearPRCheckStamps } = await import('../../src/main/pr/pr-linking');
const { prReporter } = await import('../../src/main/pr/pr-report');

const GITHUB_PR_URL = 'https://github.com/owner/repo/pull/42';
const AZURE_REMOTE = 'git@ssh.dev.azure.com:v3/my-org/My%20Project/my-repo';
const AZURE_PR_URL = 'https://dev.azure.com/my-org/My%20Project/_git/my-repo/pullrequest/42';

/**
 * A task that ran with no worktree and holds a linked PR: only Tier 1 (by number) has an
 * anchor, so the one CLI read below decides the result.
 */
function linkedTask(prUrl: string): Task {
  return {
    id: 'task-linked', display_id: 7, title: 'Fix Acme billing', description: '', swimlane_id: 'lane', position: 0,
    agent: null, session_id: null, worktree_path: null, worktree_folder: null, worktree_skip_reason: 'disabled',
    branch_name: null, pr_number: 42, pr_url: prUrl, pr_state: 'open', pr_merge_readiness: 'ready', head_sha: null,
    pushed_branch: null, resolved_base_branch: null, external_id: null, external_source: null, external_url: null,
    base_branch: 'main', use_worktree: 0, labels: [], priority: 0, model_override: null, effort_override: null,
    agent_override: null, attachment_count: 0, archived_at: null, created_at: 't', updated_at: 't',
  } as Task;
}

/** A background refresh: no `preserveLinkOnNotFound`, as `pr-refresh-scheduler.ts` calls it. */
function refreshDeps(task: Task) {
  const update = vi.fn((patch: Partial<Task>) => { Object.assign(task, patch); return { ...task }; });
  return {
    update,
    deps: {
      tasks: {
        getById: () => task,
        update,
        listByPRNumber: () => [],
        listByBranchOrPushedBranch: () => [],
      } as never,
      projectPath: '/repo',
      onLinked: vi.fn(),
      // Past the coalesce window, so each call really reads the CLI.
      force: true,
    },
  };
}

beforeEach(() => {
  clearPRCheckStamps();
  prReporter.reset();
  reportHandledError.mockReset();
  remotes.urls = ['https://github.com/owner/repo.git'];
  cli.respond = () => 'not json';
  cli.environments = [];
});

describe('a refresh whose CLI answer cannot be read keeps the task\'s PR link', () => {
  it('gh output that is not JSON degrades to transient-error, on every poll in the run', async () => {
    const task = linkedTask(GITHUB_PR_URL);
    const { deps, update } = refreshDeps(task);

    // The second poll is the one the reporter's latch keeps silent: it must keep the link too.
    for (let poll = 0; poll < 2; poll += 1) {
      const result = await linkPRForTask(task.id, deps);
      expect(result.status).toBe('transient-error');
      expect(result.message ?? '').not.toMatch(/not json/);
    }

    expect(task.pr_url).toBe(GITHUB_PR_URL);
    expect(task.pr_number).toBe(42);
    expect(update.mock.calls.some(([patch]) => 'pr_url' in patch || 'pr_number' in patch)).toBe(false);
    expect(reportHandledError).toHaveBeenCalledTimes(1);
  });

  it('az output that is not JSON degrades to transient-error and keeps the link', async () => {
    remotes.urls = [AZURE_REMOTE];
    const task = linkedTask(AZURE_PR_URL);
    const { deps, update } = refreshDeps(task);

    const result = await linkPRForTask(task.id, deps);

    expect(result.status).toBe('transient-error');
    expect(task.pr_url).toBe(AZURE_PR_URL);
    expect(task.pr_number).toBe(42);
    expect(update.mock.calls.some(([patch]) => 'pr_url' in patch || 'pr_number' in patch)).toBe(false);
  });

  // Sentry DESKTOP-8N: gh exited 0 and printed nothing. The link was kept, but the empty
  // answer was reported as output Kangentic could not read.
  it.each([
    { cliName: 'gh', remote: 'https://github.com/owner/repo.git', prUrl: GITHUB_PR_URL, stdout: '' },
    { cliName: 'gh', remote: 'https://github.com/owner/repo.git', prUrl: GITHUB_PR_URL, stdout: '\n' },
    { cliName: 'az', remote: AZURE_REMOTE, prUrl: AZURE_PR_URL, stdout: '' },
    { cliName: 'az', remote: AZURE_REMOTE, prUrl: AZURE_PR_URL, stdout: '\r\n' },
  ])('an empty $cliName answer ($stdout) keeps the link and reports nothing', async ({ remote, prUrl, stdout }) => {
    remotes.urls = [remote];
    cli.respond = () => stdout;
    const task = linkedTask(prUrl);
    const { deps, update } = refreshDeps(task);

    const result = await linkPRForTask(task.id, deps);

    expect(result.status).toBe('transient-error');
    expect(task.pr_url).toBe(prUrl);
    expect(task.pr_number).toBe(42);
    expect(update.mock.calls.some(([patch]) => 'pr_url' in patch || 'pr_number' in patch)).toBe(false);
    expect(reportHandledError).not.toHaveBeenCalled();
  });

  it('a throw of the az client\'s own keeps the link rather than reading as no PR', async () => {
    remotes.urls = [AZURE_REMOTE];
    cli.respond = () => { throw new ReferenceError('stripRefs is not defined'); };
    const task = linkedTask(AZURE_PR_URL);
    const { deps } = refreshDeps(task);

    const result = await linkPRForTask(task.id, deps);

    expect(result.status).toBe('transient-error');
    expect(task.pr_url).toBe(AZURE_PR_URL);
    expect(task.pr_number).toBe(42);
  });

  // One cause measured in a preview: with GH_FORCE_TTY or CLICOLOR_FORCE in the user's
  // environment, gh colors its --json output and every read fails. gh is started without them.
  it('starts gh without the variables that make it color piped output', async () => {
    const setForTest: Record<string, string> = { GH_FORCE_TTY: '1', CLICOLOR_FORCE: '1', KANGENTIC_TEST_KEEP_ME: 'kept' };
    const saved = Object.keys(setForTest).map((key) => [key, process.env[key]] as const);
    Object.assign(process.env, setForTest);
    try {
      const task = linkedTask(GITHUB_PR_URL);
      await linkPRForTask(task.id, refreshDeps(task).deps);
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    expect(cli.environments.length).toBeGreaterThan(0);
    for (const environment of cli.environments) {
      expect(environment).not.toHaveProperty('GH_FORCE_TTY');
      expect(environment).not.toHaveProperty('CLICOLOR_FORCE');
      expect(environment.KANGENTIC_TEST_KEEP_ME).toBe('kept');
    }
  });

  // Windows names are case-insensitive and POSIX ones are not, so a lower or mixed case
  // spelling must go too. On Linux this fails if the strip compares keys as written.
  it('starts gh without those variables however their names are cased', async () => {
    const setForTest: Record<string, string> = { gh_force_tty: '1', Clicolor_Force: '1', KANGENTIC_TEST_KEEP_ME: 'kept' };
    const saved = Object.keys(setForTest).map((key) => [key, process.env[key]] as const);
    Object.assign(process.env, setForTest);
    try {
      const task = linkedTask(GITHUB_PR_URL);
      await linkPRForTask(task.id, refreshDeps(task).deps);
    } finally {
      for (const [key, value] of saved) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    expect(cli.environments.length).toBeGreaterThan(0);
    for (const environment of cli.environments) {
      const colorKeys = Object.keys(environment).filter((key) => ['GH_FORCE_TTY', 'CLICOLOR_FORCE'].includes(key.toUpperCase()));
      expect(colorKeys).toEqual([]);
      expect(environment.KANGENTIC_TEST_KEEP_ME).toBe('kept');
    }
  });

  // The guard on the other side: gh ran cleanly and said there is no such PR.
  it('still clears the link when gh itself says the PR is not there', async () => {
    cli.respond = () => {
      throw Object.assign(new Error('Command failed: gh pr view 42\nno pull requests found'), {
        code: 1,
        stderr: 'GraphQL: Could not resolve to a PullRequest with the number of 42.',
      });
    };
    const task = linkedTask(GITHUB_PR_URL);
    const { deps } = refreshDeps(task);

    await linkPRForTask(task.id, deps);

    expect(task.pr_url).toBeNull();
    expect(task.pr_number).toBeNull();
    expect(reportHandledError).not.toHaveBeenCalled();
  });
});
