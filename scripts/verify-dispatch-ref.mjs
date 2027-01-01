#!/usr/bin/env node
/**
 * Refuses a dispatch `ref` input that is not this repository's own code, before anything from it runs.
 *
 * A job that checks out a free-text `ref` runs that tree's install scripts and build. In
 * deploy-demo.yml that tree can become the live demo, and a workflow_dispatch run also gets the cache
 * scope of the branch it was dispatched on, normally main, unless the workflow sets
 * `cache-mode: none`, as deploy-demo.yml does. actions/checkout fetches more than this repository's
 * branches: a fork's `refs/pull/N/head`, or a fork commit by its SHA, since a fork's objects are
 * reachable through the parent's network. So the ref is resolved here against a clone that holds
 * only this repository's branches and tags, and the job checks out the commit this prints, never the
 * input.
 *
 * Accepted: a branch (`name` or `refs/heads/name`), a tag (`name` or `refs/tags/name`), or a hex
 * commit of 7 to 40 characters that a branch or tag reaches. Anything else is refused, and so is a
 * value git could read as an option. What is left trusts write access: pushing a branch or tag here
 * and dispatching the workflow both need it.
 *
 * CodeQL's actions/cache-poisoning/poisonable-step rule credits neither this guard nor `cache-mode`
 * on a workflow_dispatch run, so codeql.yml excludes it and says when to put it back. The guard is
 * pinned by tests/unit/verify-dispatch-ref.test.ts, and its use on every dispatch checkout, with
 * `cache-mode: none` beside it, by tests/unit/ci-workflow-hygiene.test.ts.
 *
 * Usage, in a checkout made with fetch-depth: 0 (every branch and tag, never refs/pull):
 *   REF=<input> node scripts/verify-dispatch-ref.mjs
 * Writes `sha=` to GITHUB_OUTPUT, prints which way it went, and exits 1 on a refusal.
 */
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { isEntrypoint } from './lib/is-entrypoint.mjs';

const ACCEPTED_FORMS = 'a branch or tag of this repository (name, refs/heads/name or refs/tags/name), '
  + 'or a commit of 7 to 40 hex characters that one of them reaches';

/**
 * @typedef {{ accepted: true, sha: string, reason: string } | { accepted: false, reason: string }} Resolution
 */

/**
 * @param {{ ref: string, gitDirectory: string }} options
 * @returns {Resolution}
 */
export function resolveDispatchRef({ ref, gitDirectory }) {
  const git = (args) => runGit(gitDirectory, args);
  const refuse = (why) => ({ accepted: false, reason: `Ref '${ref}' ${why}. Dispatch with ${ACCEPTED_FORMS}.` });

  if (ref === '') return refuse('is empty');
  if (/\s/.test(ref) || [...ref].some((character) => character.charCodeAt(0) < 0x20 || character.charCodeAt(0) === 0x7f)) {
    return refuse('contains whitespace or a control character');
  }
  if (ref.startsWith('-')) return refuse('starts with a dash, which git would read as an option');

  const accept = (sha, what) => ({ accepted: true, sha, reason: `Ref '${ref}' is ${what} at ${sha}` });

  if (ref.startsWith('refs/heads/')) {
    const name = ref.slice('refs/heads/'.length);
    const sha = lookUpBranch(git, name);
    return sha ? accept(sha, `branch ${name}`) : refuse('is not a branch of this repository');
  }
  if (ref.startsWith('refs/tags/')) {
    const name = ref.slice('refs/tags/'.length);
    const sha = lookUpTag(git, name);
    return sha ? accept(sha, `tag ${name}`) : refuse('is not a tag of this repository');
  }
  if (ref.startsWith('refs/')) return refuse('is outside refs/heads and refs/tags, such as a pull request ref');

  const branchSha = lookUpBranch(git, ref);
  if (branchSha) return accept(branchSha, `branch ${ref}`);
  const tagSha = lookUpTag(git, ref);
  if (tagSha) return accept(tagSha, `tag ${ref}`);

  if (/^[0-9a-f]{7,40}$/i.test(ref)) {
    const sha = git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
    if (sha === null) return refuse('is no commit on a branch or tag of this repository');
    const reachedBy = git(['for-each-ref', '--count=1', '--format=%(refname)', `--contains=${sha}`, 'refs/remotes/origin', 'refs/tags']);
    if (!reachedBy) return refuse('is a commit that no branch or tag of this repository reaches');
    return { accepted: true, sha, reason: `Ref '${ref}' is commit ${sha}, reachable from ${reachedBy}` };
  }

  return refuse('is no branch, tag or commit of this repository');
}

/** The commit of this repository's branch `name` (fetched as refs/remotes/origin/name), or null. */
function lookUpBranch(git, name) {
  if (!isValidRefName(git, `refs/heads/${name}`)) return null;
  return peelToCommit(git, `refs/remotes/origin/${name}`);
}

/** The commit tag `name` points at, peeled through an annotated tag, or null. */
function lookUpTag(git, name) {
  if (!isValidRefName(git, `refs/tags/${name}`)) return null;
  return peelToCommit(git, `refs/tags/${name}`);
}

/** A name that passes check-ref-format carries no revision syntax (`~`, `^`, `:`, `..`, `@{`). */
function isValidRefName(git, fullName) {
  return git(['check-ref-format', fullName]) !== null;
}

/** The commit an exact ref names, or null. show-ref reads the name as a ref only, never a revision. */
function peelToCommit(git, fullName) {
  const objectName = git(['show-ref', '--verify', '--hash', fullName]);
  if (objectName === null) return null;
  return git(['rev-parse', '--verify', '--quiet', `${objectName}^{commit}`]);
}

/** Runs git with an argument array (never a shell), and answers its trimmed stdout, or null on a non-zero exit. */
function runGit(gitDirectory, args) {
  try {
    return execFileSync('git', args, { cwd: gitDirectory, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  } catch (error) {
    if (error && typeof error === 'object' && 'status' in error && typeof error.status === 'number') return null;
    throw error;
  }
}

function main() {
  const { REF: ref = '', GITHUB_OUTPUT: outputPath } = process.env;
  const resolution = resolveDispatchRef({ ref, gitDirectory: process.cwd() });
  if (!resolution.accepted) {
    console.log(`::error::${resolution.reason}`);
    process.exitCode = 1;
    return;
  }
  console.log(`[dispatch-ref] checking out ${resolution.sha}: ${resolution.reason}`);
  if (outputPath) appendFileSync(outputPath, `sha=${resolution.sha}\n`);
}

if (isEntrypoint(import.meta.url)) {
  main();
}
