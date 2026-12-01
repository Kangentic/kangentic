#!/usr/bin/env node
/**
 * Deletes the runs of every workflow whose file is no longer on the default branch.
 *
 * GitHub lists a workflow in the Actions sidebar for as long as any of its runs exist, even after
 * its file and its branch are gone. A probe workflow run once from a branch, or retired from main,
 * stays listed until someone deletes its runs by hand. `/release` runs this in its pre-flight, so
 * the list is swept every few days without a nightly job or a token that can delete runs.
 *
 * A workflow is left alone when:
 * - its path is not under `.github/workflows/` (`dynamic/...`, such as Dependabot, which GitHub
 *   manages);
 * - its file is still on the default branch;
 * - any of its runs is on a branch of this repository that still exists, other than the default
 *   branch (its file may live there, in a change still being worked on);
 * - any of its runs is on the head branch of an open pull request, a fork's included;
 * - any of its runs has not completed, which GitHub refuses to delete.
 * A run on the default branch protects nothing: the file is gone from it.
 *
 * Usage: node scripts/sweep-orphan-workflow-runs.mjs [--repo owner/name] [--dry-run]
 * Prints each workflow it deleted runs for and each one it skipped with the reason, then a summary
 * line. Exits 1 on a bad argument, a repository with no default branch, or a failed gh call, which
 * it names. A failed delete is reported with how many of that
 * workflow's runs went first, and the sweep carries on with the rest before it exits 1.
 *
 * Pinned by tests/unit/sweep-orphan-workflow-runs.test.ts. The rule is .claude/rules/scratch-probes.md.
 */
import { execFileSync } from 'node:child_process';
import { isEntrypoint } from './lib/is-entrypoint.mjs';

const WORKFLOW_DIRECTORY = '.github/workflows/';
const USAGE = 'Usage: node scripts/sweep-orphan-workflow-runs.mjs [--repo owner/name] [--dry-run]';

/**
 * @typedef {{ id: number, name: string, path: string }} Workflow
 * @typedef {{ id: number, status: string, headBranch: string | null, headOwner: string | null }} WorkflowRun
 * @typedef {{ headRefName: string, headOwner: string | null }} OpenPullRequest
 * @typedef {{ workflow: Workflow, runIds: number[] }} Deletion
 * @typedef {{ workflow: Workflow, reason: string }} Skip
 */

/** True when `workflow` is a repository workflow file that is no longer on the default branch. */
export function isOrphanWorkflow(workflow, workflowFilesOnDefault) {
  return workflow.path.startsWith(WORKFLOW_DIRECTORY) && !workflowFilesOnDefault.includes(workflow.path);
}

/** True when both owners are known and name the same account. GitHub logins ignore case. */
function ownersMatch(firstOwner, secondOwner) {
  return typeof firstOwner === 'string' && typeof secondOwner === 'string'
    && firstOwner.toLowerCase() === secondOwner.toLowerCase();
}

/**
 * Decides what to delete. Pure: every list comes from the caller.
 *
 * @param {{
 *   workflows: Workflow[],
 *   workflowFilesOnDefault: string[],
 *   defaultBranch: string,
 *   repositoryOwner: string,
 *   runsByWorkflowId: Map<number, WorkflowRun[]>,
 *   originBranches: string[],
 *   openPullRequests: OpenPullRequest[],
 * }} input
 * @returns {{ kept: number, deletions: Deletion[], skipped: Skip[] }}
 */
export function planOrphanRunSweep(input) {
  const liveBranches = new Set(input.originBranches);
  let kept = 0;
  /** @type {Deletion[]} */
  const deletions = [];
  /** @type {Skip[]} */
  const skipped = [];

  for (const workflow of input.workflows) {
    if (!workflow.path.startsWith(WORKFLOW_DIRECTORY)) {
      skipped.push({ workflow, reason: `path ${workflow.path} is not under ${WORKFLOW_DIRECTORY}, so GitHub manages it` });
      continue;
    }
    if (input.workflowFilesOnDefault.includes(workflow.path)) {
      kept += 1;
      continue;
    }
    const runs = input.runsByWorkflowId.get(workflow.id) ?? [];
    if (runs.length === 0) {
      skipped.push({ workflow, reason: 'its file is gone from the default branch, but it has no runs to delete' });
      continue;
    }
    const reason = protectingReason(runs, input, liveBranches);
    if (reason !== null) {
      skipped.push({ workflow, reason });
      continue;
    }
    deletions.push({ workflow, runIds: runs.map((run) => run.id) });
  }
  return { kept, deletions, skipped };
}

/** Why a run keeps its workflow, or null when none does. */
function protectingReason(runs, input, liveBranches) {
  for (const run of runs) {
    if (run.status !== 'completed') {
      return `run ${run.id} is ${run.status}, and GitHub deletes only a completed run`;
    }
  }
  for (const run of runs) {
    if (run.headBranch === null) continue;
    const onOpenPullRequestHead = input.openPullRequests.some((pullRequest) => pullRequest.headRefName === run.headBranch
      && ownersMatch(pullRequest.headOwner, run.headOwner));
    if (onOpenPullRequestHead) {
      return `run ${run.id} is on ${run.headOwner}:${run.headBranch}, the head of an open pull request`;
    }
    if (ownersMatch(run.headOwner, input.repositoryOwner) && run.headBranch !== input.defaultBranch && liveBranches.has(run.headBranch)) {
      return `run ${run.id} is on branch ${run.headBranch}, which still exists on origin`;
    }
  }
  return null;
}

function runGitHubCli(githubArguments) {
  try {
    return execFileSync('gh', githubArguments, { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
  } catch (error) {
    const stderr = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr).trim() : '';
    throw new Error(`gh ${githubArguments.join(' ')} failed${stderr ? `: ${stderr}` : ''}`);
  }
}

function textLines(output) {
  return output.split('\n').map((line) => line.trim()).filter(Boolean);
}

/** One JSON value per output line, as `--jq '... | tojson'` prints them. */
function jsonLines(output) {
  return textLines(output).map((line) => JSON.parse(line));
}

/** Reads `--repo owner/name` and `--dry-run`, and throws on anything else. */
export function parseArguments(argv) {
  const options = { repo: null, dryRun: false };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    if (argument === '--dry-run') {
      options.dryRun = true;
    } else if (argument === '--repo') {
      const repository = argv[index + 1];
      if (typeof repository !== 'string' || repository === '' || repository.startsWith('--')) {
        throw new Error(`--repo needs a value such as owner/name. ${USAGE}`);
      }
      options.repo = repository;
      index += 1;
    } else {
      throw new Error(`Unknown argument ${argument}. ${USAGE}`);
    }
  }
  return options;
}

/**
 * Runs the sweep. `runGh` takes gh's argument list and returns its stdout, throwing an Error that
 * names the call when it fails; `log` prints one line. Throws when a delete failed, after every
 * workflow was tried.
 *
 * @param {{ argv: string[], runGh: (githubArguments: string[]) => string, log: (text: string) => void }} environment
 */
export function runSweep({ argv, runGh, log }) {
  const options = parseArguments(argv);
  const view = JSON.parse(runGh(['repo', 'view', ...(options.repo ? [options.repo] : []), '--json', 'nameWithOwner,defaultBranchRef']));
  const repository = view.nameWithOwner;
  const defaultBranch = view.defaultBranchRef?.name;
  if (typeof defaultBranch !== 'string' || defaultBranch === '') {
    throw new Error(`gh repo view ${repository} reported no default branch, so there is nothing to compare workflows against`);
  }
  const repositoryOwner = repository.split('/')[0];

  const workflows = jsonLines(runGh(['api', '--paginate', `repos/${repository}/actions/workflows?per_page=100`,
    '--jq', '.workflows[] | {id, name, path} | tojson']));
  const workflowFilesOnDefault = textLines(runGh(['api', `repos/${repository}/contents/.github/workflows?ref=${defaultBranch}`,
    '--jq', '.[].path']));

  const runsByWorkflowId = new Map();
  for (const workflow of workflows) {
    if (!isOrphanWorkflow(workflow, workflowFilesOnDefault)) continue;
    runsByWorkflowId.set(workflow.id, jsonLines(runGh(['api', '--paginate', `repos/${repository}/actions/workflows/${workflow.id}/runs?per_page=100`,
      '--jq', '.workflow_runs[] | {id, status, headBranch: .head_branch, headOwner: .head_repository.owner.login} | tojson'])));
  }
  const originBranches = textLines(runGh(['api', '--paginate', `repos/${repository}/branches?per_page=100`, '--jq', '.[].name']));
  const openPullRequests = JSON.parse(runGh(['pr', 'list', '--repo', repository, '--state', 'open', '--limit', '1000',
    '--json', 'headRefName,headRepositoryOwner']))
    .map((pullRequest) => ({ headRefName: pullRequest.headRefName, headOwner: pullRequest.headRepositoryOwner?.login ?? null }));

  const plan = planOrphanRunSweep({ workflows, workflowFilesOnDefault, defaultBranch, repositoryOwner, runsByWorkflowId, originBranches, openPullRequests });
  const say = (text) => log(`[sweep-orphan-workflow-runs] ${text}`);

  let deletedRuns = 0;
  let failedWorkflows = 0;
  for (const deletion of plan.deletions) {
    const label = `${deletion.workflow.name} (${deletion.workflow.path})`;
    if (options.dryRun) {
      say(`would delete ${deletion.runIds.length} run(s) of ${label}: its file is gone from ${defaultBranch} and no live branch or open pull request holds a run`);
      continue;
    }
    let deletedHere = 0;
    try {
      for (const runId of deletion.runIds) {
        runGh(['api', '-X', 'DELETE', `repos/${repository}/actions/runs/${runId}`]);
        deletedHere += 1;
      }
      say(`deleted ${deletedHere} run(s) of ${label}: its file is gone from ${defaultBranch}`);
    } catch (error) {
      failedWorkflows += 1;
      say(`deleted ${deletedHere} of ${deletion.runIds.length} run(s) of ${label}, then failed: ${error instanceof Error ? error.message : String(error)}`);
    }
    deletedRuns += deletedHere;
  }
  for (const skip of plan.skipped) {
    say(`skipped ${skip.workflow.name} (${skip.workflow.path}): ${skip.reason}`);
  }
  const verb = options.dryRun ? 'would delete' : 'deleted';
  const count = options.dryRun ? plan.deletions.reduce((total, deletion) => total + deletion.runIds.length, 0) : deletedRuns;
  say(`${repository}: ${plan.kept} workflow(s) still on ${defaultBranch}, ${verb} ${count} run(s) of ${plan.deletions.length} orphan workflow(s), skipped ${plan.skipped.length}`);
  if (failedWorkflows > 0) {
    throw new Error(`deleting runs failed for ${failedWorkflows} workflow(s); see the lines above`);
  }
}

if (isEntrypoint(import.meta.url)) {
  try {
    runSweep({ argv: process.argv.slice(2), runGh: runGitHubCli, log: (text) => console.log(text) });
  } catch (error) {
    console.error(`[sweep-orphan-workflow-runs] FAILED: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
