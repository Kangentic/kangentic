/**
 * The filter behind `/release`'s sweep of leftover workflow runs (scripts/sweep-orphan-workflow-runs.mjs).
 * It deletes runs on GitHub, which cannot be undone, so a run it should have kept is the expensive
 * miss: a workflow still being worked on in a branch or an open pull request, a fork's included,
 * or one GitHub manages. The other miss is quieter: App Nap probe's two runs were dispatched on
 * main, and a filter that let any live branch protect a workflow would keep them listed forever.
 *
 * Tier: Unit. Fixture lists shaped like the gh output the script reads.
 */
import { describe, it, expect } from 'vitest';
import { planOrphanRunSweep, parseArguments, runSweep } from '../../scripts/sweep-orphan-workflow-runs.mjs';

interface Workflow {
  id: number;
  name: string;
  path: string;
}

interface WorkflowRun {
  id: number;
  status: string;
  headBranch: string | null;
  headOwner: string | null;
}

const CI: Workflow = { id: 1, name: 'CI', path: '.github/workflows/ci.yml' };
const APP_NAP_PROBE: Workflow = { id: 2, name: 'App Nap probe', path: '.github/workflows/app-nap-probe.yml' };
const BRANCH_PROBE: Workflow = { id: 3, name: 'Branch probe', path: '.github/workflows/branch-probe.yml' };
const GONE_BRANCH_PROBE: Workflow = { id: 4, name: 'Gone branch probe', path: '.github/workflows/gone-branch-probe.yml' };
const FORK_PROBE: Workflow = { id: 5, name: 'Fork probe', path: '.github/workflows/fork-probe.yml' };
const DEPENDABOT: Workflow = { id: 6, name: 'Dependabot Updates', path: 'dynamic/dependabot/dependabot-updates' };

function completedRun(id: number, headBranch: string | null, headOwner: string | null = 'Kangentic'): WorkflowRun {
  return { id, status: 'completed', headBranch, headOwner };
}

function plan(workflows: Workflow[], runs: Record<number, WorkflowRun[]>, overrides: {
  originBranches?: string[];
  openPullRequests?: { headRefName: string; headOwner: string | null }[];
} = {}) {
  return planOrphanRunSweep({
    workflows,
    workflowFilesOnDefault: ['.github/workflows/ci.yml'],
    defaultBranch: 'main',
    repositoryOwner: 'Kangentic',
    runsByWorkflowId: new Map(Object.entries(runs).map(([id, list]) => [Number(id), list])),
    originBranches: overrides.originBranches ?? ['main', 'feature-live'],
    openPullRequests: overrides.openPullRequests ?? [],
  });
}

const deletedNames = (result: ReturnType<typeof plan>) => result.deletions.map((deletion) => deletion.workflow.name);
const skippedNames = (result: ReturnType<typeof plan>) => result.skipped.map((skip) => skip.workflow.name);

describe('planOrphanRunSweep', () => {
  it('keeps a workflow whose file is still on the default branch, whatever its runs', () => {
    const result = plan([CI], { 1: [completedRun(10, 'gone')] });
    expect(result).toEqual({ kept: 1, deletions: [], skipped: [] });
  });

  it('deletes every run of a workflow gone from main whose runs were all dispatched on main', () => {
    const result = plan([CI, APP_NAP_PROBE], { 2: [completedRun(46563165388, 'main'), completedRun(46565896737, 'main')] });
    expect(result.deletions).toEqual([{ workflow: APP_NAP_PROBE, runIds: [46563165388, 46565896737] }]);
    expect(result.kept).toBe(1);
  });

  it('skips a workflow with a run on a branch that still exists, naming the branch', () => {
    const result = plan([BRANCH_PROBE], { 3: [completedRun(30, 'feature-live')] });
    expect(result.deletions).toEqual([]);
    expect(result.skipped).toEqual([{ workflow: BRANCH_PROBE, reason: expect.stringContaining('feature-live') }]);
  });

  it('deletes a workflow whose runs are on branches that are gone', () => {
    const result = plan([GONE_BRANCH_PROBE], { 4: [completedRun(40, 'fix-desktop-46-recur-cb413737')] });
    expect(deletedNames(result)).toEqual(['Gone branch probe']);
  });

  it('skips the whole workflow when any one run is protected', () => {
    const result = plan([BRANCH_PROBE], { 3: [completedRun(31, 'gone'), completedRun(32, 'main'), completedRun(33, 'feature-live')] });
    expect(result.deletions).toEqual([]);
    expect(skippedNames(result)).toEqual(['Branch probe']);
  });

  it('skips a workflow with a run that has not completed, since GitHub would refuse the delete', () => {
    const result = plan([GONE_BRANCH_PROBE], { 4: [completedRun(41, 'gone'), { id: 42, status: 'in_progress', headBranch: 'main', headOwner: 'Kangentic' }] });
    expect(result.deletions).toEqual([]);
    expect(result.skipped).toEqual([{ workflow: GONE_BRANCH_PROBE, reason: expect.stringContaining('in_progress') }]);
  });

  it('skips a workflow with a run on an open fork pull request head, matched by owner and branch', () => {
    const runs = { 5: [completedRun(50, 'patch-1', 'contributor')] };
    const forkOpen = plan([FORK_PROBE], runs, { openPullRequests: [{ headRefName: 'patch-1', headOwner: 'contributor' }] });
    expect(forkOpen.skipped).toEqual([{ workflow: FORK_PROBE, reason: expect.stringContaining('contributor:patch-1') }]);

    const otherOwner = plan([FORK_PROBE], runs, { openPullRequests: [{ headRefName: 'patch-1', headOwner: 'someone-else' }] });
    expect(deletedNames(otherOwner)).toEqual(['Fork probe']);
  });

  it('does not let a fork branch that shares a name with a live branch here protect a workflow', () => {
    const result = plan([FORK_PROBE], { 5: [completedRun(51, 'feature-live', 'contributor')] });
    expect(deletedNames(result)).toEqual(['Fork probe']);
  });

  it('skips a path GitHub manages, such as Dependabot, and says why', () => {
    const result = plan([DEPENDABOT], { 6: [completedRun(60, 'dependabot/npm/x')] });
    expect(result.deletions).toEqual([]);
    expect(result.skipped).toEqual([{ workflow: DEPENDABOT, reason: expect.stringContaining('dynamic/dependabot') }]);
    expect(result.kept).toBe(0);
  });

  it('matches the repository owner on a live branch ignoring case', () => {
    const result = plan([BRANCH_PROBE], { 3: [completedRun(70, 'feature-live', 'kangentic')] });
    expect(result.deletions).toEqual([]);
    expect(result.skipped).toEqual([{ workflow: BRANCH_PROBE, reason: expect.stringContaining('feature-live') }]);
  });

  it('matches an open pull request head owner ignoring case', () => {
    const result = plan([FORK_PROBE], { 5: [completedRun(71, 'patch-1', 'contributor')] }, {
      openPullRequests: [{ headRefName: 'patch-1', headOwner: 'Contributor' }],
    });
    expect(result.deletions).toEqual([]);
    expect(result.skipped).toEqual([{ workflow: FORK_PROBE, reason: expect.stringContaining('open pull request') }]);
  });

  it('lets a same-owner open pull request head protect a branch missing from origin', () => {
    const result = plan([BRANCH_PROBE], { 3: [completedRun(72, 'feat-x', 'Kangentic')] }, {
      originBranches: ['main'],
      openPullRequests: [{ headRefName: 'feat-x', headOwner: 'Kangentic' }],
    });
    expect(result.deletions).toEqual([]);
    expect(result.skipped).toEqual([{ workflow: BRANCH_PROBE, reason: expect.stringContaining('open pull request') }]);
  });

  it('deletes a completed run with no head branch, since nothing protects it', () => {
    const result = plan([GONE_BRANCH_PROBE], { 4: [completedRun(73, null)] });
    expect(result.deletions).toEqual([{ workflow: GONE_BRANCH_PROBE, runIds: [73] }]);
  });

  it('reports an orphan with no runs rather than dropping it silently', () => {
    const result = plan([APP_NAP_PROBE], {});
    expect(result.deletions).toEqual([]);
    expect(skippedNames(result)).toEqual(['App Nap probe']);
  });

  it('deletes a run whose head repository is gone (no owner), since nothing can still hold it', () => {
    const result = plan([FORK_PROBE], { 5: [completedRun(52, 'patch-2', null)] }, {
      openPullRequests: [{ headRefName: 'patch-2', headOwner: null }],
    });
    expect(deletedNames(result)).toEqual(['Fork probe']);
  });
});

interface FakeGitHubData {
  repoView?: unknown;
  runsByWorkflowId?: Record<number, WorkflowRun[]>;
  openPullRequests?: { headRefName: string; headRepositoryOwner: { login: string } | null }[];
  failingDeleteRunIds?: number[];
}

const REPOSITORY = 'Kangentic/kangentic';

/** A gh runner that answers from canned data, records every call, and routes by the argument list. */
function createFakeGitHub(data: FakeGitHubData = {}) {
  const calls: string[][] = [];
  const lines: string[] = [];
  const workflows: Workflow[] = [CI, APP_NAP_PROBE, BRANCH_PROBE];
  const runsByWorkflowId = data.runsByWorkflowId ?? {};
  const runGh = (githubArguments: string[]): string => {
    calls.push(githubArguments);
    if (githubArguments[0] === 'repo') {
      return JSON.stringify(data.repoView ?? { nameWithOwner: REPOSITORY, defaultBranchRef: { name: 'main' } });
    }
    if (githubArguments[0] === 'pr') {
      return JSON.stringify(data.openPullRequests ?? []);
    }
    const url = githubArguments.find((argument) => argument.startsWith('repos/')) ?? '';
    if (githubArguments.includes('-X')) {
      const runId = Number(url.split('/').pop());
      if (data.failingDeleteRunIds?.includes(runId)) throw new Error(`gh api -X DELETE ${url} failed: HTTP 500`);
      return '';
    }
    if (url.includes('/actions/workflows?')) {
      return workflows.map((workflow) => JSON.stringify(workflow)).join('\n');
    }
    if (url.includes('/contents/')) return '.github/workflows/ci.yml\n';
    if (url.includes('/runs?')) {
      const workflowId = Number(url.split('/actions/workflows/')[1].split('/')[0]);
      return (runsByWorkflowId[workflowId] ?? []).map((run) => JSON.stringify(run)).join('\n');
    }
    if (url.includes('/branches?')) return 'main\nfeature-live\n';
    throw new Error(`unrouted gh call: ${githubArguments.join(' ')}`);
  };
  const deleteUrls = () => calls.filter((call) => call.includes('-X')).map((call) => call[call.length - 1]);
  return { calls, lines, runGh, log: (text: string) => { lines.push(text); }, deleteUrls };
}

describe('runSweep', () => {
  const ORPHAN_RUNS = { 2: [completedRun(201, 'main'), completedRun(202, 'main')] };

  it('with --dry-run deletes nothing and reports what it would delete', () => {
    const fake = createFakeGitHub({ runsByWorkflowId: ORPHAN_RUNS });
    runSweep({ argv: ['--dry-run'], runGh: fake.runGh, log: fake.log });
    expect(fake.calls.some((call) => call.includes('-X') || call.includes('DELETE'))).toBe(false);
    expect(fake.lines.some((line) => line.includes('would delete 2 run(s) of App Nap probe'))).toBe(true);
    const summary = fake.lines[fake.lines.length - 1];
    expect(summary).toContain('would delete 2 run(s) of 1 orphan workflow(s)');
  });

  it('deletes exactly one URL per planned run and leaves a workflow still on the default branch alone', () => {
    const fake = createFakeGitHub({ runsByWorkflowId: { ...ORPHAN_RUNS, 1: [completedRun(101, 'main')] } });
    runSweep({ argv: [], runGh: fake.runGh, log: fake.log });
    expect(fake.deleteUrls()).toEqual([
      `repos/${REPOSITORY}/actions/runs/201`,
      `repos/${REPOSITORY}/actions/runs/202`,
    ]);
    expect(fake.lines.some((line) => line.includes('deleted 2 run(s) of App Nap probe'))).toBe(true);
  });

  it('carries on after a failed delete, reports the partial count, and throws at the end', () => {
    const fake = createFakeGitHub({
      runsByWorkflowId: {
        2: [completedRun(301, 'main'), completedRun(302, 'main'), completedRun(303, 'main')],
        3: [completedRun(311, 'main')],
      },
      failingDeleteRunIds: [302],
    });
    expect(() => runSweep({ argv: [], runGh: fake.runGh, log: fake.log })).toThrow('failed for 1 workflow(s)');
    expect(fake.lines.some((line) => line.includes('deleted 1 of 3 run(s) of App Nap probe'))).toBe(true);
    expect(fake.deleteUrls()).toContain(`repos/${REPOSITORY}/actions/runs/311`);
    expect(fake.deleteUrls()).not.toContain(`repos/${REPOSITORY}/actions/runs/303`);
  });

  it('passes --repo to gh repo view as its third argument', () => {
    const fake = createFakeGitHub();
    runSweep({ argv: ['--repo', REPOSITORY], runGh: fake.runGh, log: fake.log });
    expect(fake.calls[0].slice(0, 3)).toEqual(['repo', 'view', REPOSITORY]);
  });

  it('throws before any delete when the repository reports no default branch', () => {
    const fake = createFakeGitHub({
      repoView: { nameWithOwner: REPOSITORY, defaultBranchRef: null },
      runsByWorkflowId: ORPHAN_RUNS,
    });
    expect(() => runSweep({ argv: [], runGh: fake.runGh, log: fake.log })).toThrow('no default branch');
    expect(fake.deleteUrls()).toEqual([]);
  });

  it('treats an open pull request with no head repository owner as protecting no run', () => {
    const fake = createFakeGitHub({
      runsByWorkflowId: { 3: [completedRun(401, 'patch-1', 'contributor')] },
      openPullRequests: [{ headRefName: 'patch-1', headRepositoryOwner: null }],
    });
    runSweep({ argv: [], runGh: fake.runGh, log: fake.log });
    expect(fake.deleteUrls()).toEqual([`repos/${REPOSITORY}/actions/runs/401`]);
  });
});

describe('parseArguments', () => {
  it('reads --repo and --dry-run', () => {
    expect(parseArguments(['--repo', REPOSITORY, '--dry-run'])).toEqual({ repo: REPOSITORY, dryRun: true });
  });

  it('throws on an unknown argument', () => {
    expect(() => parseArguments(['--bogus'])).toThrow('Unknown argument');
  });

  it('throws when --repo has no value', () => {
    expect(() => parseArguments(['--repo'])).toThrow();
    expect(() => parseArguments(['--repo', '--dry-run'])).toThrow();
  });
});
