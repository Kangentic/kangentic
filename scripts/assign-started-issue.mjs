#!/usr/bin/env node
// Assigns a task's linked GitHub issue to whoever starts the task.
//
// The board's To Do column runs this as its "Assign issue" exit automation
// (kangentic.json), so it fires when a task leaves To Do. Kangentic passes the
// task's issue as KANGENTIC_ISSUE_URL: the issue it was imported from, else its
// first linked issue. The GitHub CLI signed in on this machine names the
// starter, and the starter's own role on the issue's repository decides:
//
// - Maintain or Admin: assigns the starter, replacing anyone else on it.
// - Write or Triage: assigns the starter only when nobody holds the issue.
// - Read or no access: changes nothing. The maintainer assigns them instead.
//
// It never fails the move. A missing or signed-out gh, a network error, a
// closed issue, a link that is not a GitHub issue, and a move straight to Done
// all end with exit code 0 and no change.
//
// By hand, to see what it would do without changing anything:
//   node scripts/assign-started-issue.mjs --dry-run <issue url>

import { execFile } from 'node:child_process';

// Each gh call's bound. The exit group gives the whole row a minute, and the
// move waits for it, so a hung network must not hold the move that long.
const GH_TIMEOUT_MS = 15_000;

const ISSUE_URL_PATTERN = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/issues\/(\d+)\/?(?:[?#].*)?$/;

const READ_QUERY = [
  'query($owner: String!, $name: String!, $number: Int!) {',
  '  viewer { login }',
  '  repository(owner: $owner, name: $name) {',
  '    viewerPermission',
  '    issue(number: $number) { state assignees(first: 20) { nodes { login } } }',
  '  }',
  '}',
].join(' ');

const ROLE_RANK = { READ: 0, TRIAGE: 1, WRITE: 2, MAINTAIN: 3, ADMIN: 4 };

function runGh(args) {
  return new Promise((resolve, reject) => {
    execFile('gh', args, { timeout: GH_TIMEOUT_MS, windowsHide: true, maxBuffer: 1024 * 1024 }, (error, stdout) => {
      if (error) reject(error);
      else resolve(stdout);
    });
  });
}

function describeFailure(error) {
  if (error?.code === 'ENOENT') return 'the GitHub CLI (gh) is not installed';
  if (error?.killed) return `gh did not answer within ${GH_TIMEOUT_MS / 1000} s`;
  if (typeof error?.code === 'number') return `gh exited with code ${error.code} (signed out, no access, or not an issue)`;
  return 'gh failed';
}

function parseArguments(argv) {
  const dryRun = argv.includes('--dry-run');
  const positional = argv.filter((argument) => !argument.startsWith('--'));
  // A URL on the command line is a run by hand, which names no move.
  const byHand = positional.length > 0;
  return { dryRun, byHand, issueUrl: positional[0] ?? process.env.KANGENTIC_ISSUE_URL ?? '' };
}

// Returns the sentence to print. Throws only on a failed gh call.
async function assignStartedIssue({ dryRun, byHand, issueUrl }) {
  // Kangentic passes the destination column's name. Only a start into a
  // working column assigns: a move straight to Done is not one, and neither
  // is a move whose destination it could not name.
  const destination = (process.env.KANGENTIC_TO_COLUMN ?? '').trim();
  if (destination.toLowerCase() === 'done') return 'Skipped: the task went straight to Done.';
  if (!destination && !byHand) return 'Skipped: the move named no destination column.';

  const match = ISSUE_URL_PATTERN.exec(issueUrl.trim());
  if (!match) return issueUrl ? 'Skipped: the link is not a GitHub issue.' : 'Skipped: the task has no linked issue.';
  const [, owner, name, number] = match;
  const issueName = `${owner}/${name}#${number}`;

  const response = JSON.parse(await runGh([
    'api', 'graphql',
    '-f', `query=${READ_QUERY}`,
    '-f', `owner=${owner}`,
    '-f', `name=${name}`,
    '-F', `number=${number}`,
  ]));
  const login = response?.data?.viewer?.login;
  const repository = response?.data?.repository;
  const issue = repository?.issue;
  if (!login || !issue) return `Skipped: ${issueName} could not be read.`;
  if (issue.state !== 'OPEN') return `Skipped: ${issueName} is closed.`;

  const assignees = (issue.assignees?.nodes ?? []).map((node) => node.login);
  if (assignees.some((assignee) => assignee.toLowerCase() === login.toLowerCase())) {
    return `Nothing to do: ${issueName} is already assigned to ${login}.`;
  }

  const rank = ROLE_RANK[repository.viewerPermission] ?? -1;
  if (rank < ROLE_RANK.TRIAGE) return `Skipped: ${login} cannot assign issues in ${owner}/${name}.`;

  const others = assignees.length > 0;
  if (others && rank < ROLE_RANK.MAINTAIN) {
    return `Skipped: ${issueName} is assigned to ${assignees.join(', ')}.`;
  }

  const verb = others ? `reassign ${issueName} from ${assignees.join(', ')} to ${login}` : `assign ${issueName} to ${login}`;
  if (dryRun) return `Would ${verb}.`;

  const issuePath = `repos/${owner}/${name}/issues/${number}`;
  if (others) {
    // PATCH replaces the whole set, so the starter ends up the only assignee.
    await runGh(['api', '-X', 'PATCH', issuePath, '-f', `assignees[]=${login}`]);
  } else {
    await runGh(['api', '-X', 'POST', `${issuePath}/assignees`, '-f', `assignees[]=${login}`]);
  }
  return `Done: ${verb.charAt(0).toUpperCase()}${verb.slice(1)}.`;
}

try {
  console.log(await assignStartedIssue(parseArguments(process.argv.slice(2))));
} catch (error) {
  // gh missing, signed out, offline or slow: the move goes on unassigned.
  console.log(`Skipped: ${describeFailure(error)}.`);
}
process.exitCode = 0;
