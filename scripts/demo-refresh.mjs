#!/usr/bin/env node
/**
 * Reads git and the live demo, and answers the questions a web demo deploy or refresh asks. The
 * decisions are in scripts/lib/demo-refresh.mjs. deploy-demo.yml runs `plan` and `recheck`; /refresh-demo,
 * /demo-workflow and /release run the rest from a branch cut from main, because a demo branch is
 * cut from a release tag and may not have this file. So every command takes refs, never HEAD.
 *
 *   plan                      REF, SHA, PUBLISH, ROLLBACK from the environment. Writes version,
 *                             revision, gate and live to GITHUB_OUTPUT, or exits 1 saying why not.
 *   recheck                   PLANNED_LIVE, VERSION, REVISION from the environment. Exits 1 when the
 *                             live demo changed since `plan` read it.
 *   next                      What is live, the next revision, and where a rollback goes.
 *   paths <base> <ref>        Files <ref> changed since it left <base>. Exits 1 when any is not the
 *                             demo's own.
 *   unlanded [version]        Commits on origin/demo/<version> that are not on main. Exits 1 on any.
 *   live <version>-r<N>       Waits for that revision to be served, then checks the poster set's
 *                             hash and the README's two images. Exits 1 when it is not live in time.
 *
 * Node built-ins only: see scripts/lib/demo-refresh.mjs.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';
import { isEntrypoint } from './lib/is-entrypoint.mjs';
import {
  DEMO_SITE_URL,
  README_STILLS,
  classifyRef,
  demoBranchName,
  demoTagName,
  findUnlanded,
  liveName,
  liveProblems,
  newestReleaseVersion,
  nextRevision,
  parseRevisionName,
  planDeploy,
  readLiveDemo,
  releaseTagName,
  rollbackRevision,
  sortPaths,
  stalePlanProblem,
} from './lib/demo-refresh.mjs';

const MAIN_REF = 'refs/remotes/origin/main';
/** GitHub Pages serves scenes.json with max-age=600, so an edge may answer with the old one this long. */
const LIVE_WAIT_MS = 9 * 60_000;
const LIVE_POLL_MS = 20_000;
const FETCH_TIMEOUT_MS = 120_000;

/** Runs git and answers its trimmed stdout. Throws on a non-zero exit. */
function git(directory, args) {
  return execFileSync('git', args, { cwd: directory, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

/** The commit a ref names, or null when there is no such ref. */
function commitOf(directory, ref) {
  try {
    return git(directory, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
  } catch (error) {
    if (error?.status === 1) return null;
    throw error;
  }
}

/** Whether `ancestor` is reachable from `ref`. A commit this clone does not have is not. */
function isAncestor(directory, ancestor, ref) {
  if (commitOf(directory, ancestor) === null) return false;
  try {
    git(directory, ['merge-base', '--is-ancestor', ancestor, ref]);
    return true;
  } catch (error) {
    if (error?.status === 1) return false;
    throw error;
  }
}

function listTags(directory) {
  return git(directory, ['tag', '--list']).split('\n').filter(Boolean);
}

/** The commits on `ref` since `version`'s release tag that have not landed on main. */
export function listUnlanded(directory, version, ref) {
  const output = git(directory, ['log', '--reverse', '--format=%H%x1f%s%x1f%B%x1e', `refs/tags/${releaseTagName(version)}..${ref}`]);
  const commits = output.split('\x1e').map((record) => record.trim()).filter(Boolean).map((record) => {
    const [sha, subject, message] = record.split('\x1f');
    return { sha, subject, message };
  });
  return findUnlanded(commits, (source) => isAncestor(directory, source, MAIN_REF));
}

async function fetchFresh(file, timeoutMs = FETCH_TIMEOUT_MS) {
  const url = new URL(file, DEMO_SITE_URL);
  // A query of its own, so no cache on the way answers for an earlier deploy.
  url.searchParams.set('t', String(Date.now()));
  return fetch(url, { cache: 'no-store', signal: AbortSignal.timeout(timeoutMs) });
}

/** What is live, or null when nothing is deployed (a 404). Any other failure throws. */
export async function fetchLiveDemo(timeoutMs) {
  const response = await fetchFresh('scenes.json', timeoutMs);
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`${DEMO_SITE_URL}scenes.json answered ${response.status}`);
  return readLiveDemo(await response.json());
}

/** planDeploy over a clone's own refs. `live` is passed in, so a test needs no network. */
export function planFromClone({ directory, ref, sha, publish, rollback, live }) {
  const { version } = JSON.parse(git(directory, ['show', `${sha}:package.json`]));
  const target = classifyRef(ref);
  const isDemoBranch = target.kind === 'demo-branch';
  const plan = planDeploy({
    ref,
    publish,
    rollback,
    version,
    tags: listTags(directory),
    live,
    refMatches: target.kind === 'other' || commitOf(directory, target.fullRef) === sha,
    descends: !isDemoBranch || isAncestor(directory, `refs/tags/${releaseTagName(target.version)}`, sha),
    unlanded: isDemoBranch && commitOf(directory, `refs/tags/${releaseTagName(target.version)}`) !== null ? listUnlanded(directory, target.version, sha) : [],
  });
  return { version, ...plan };
}

/** A workflow input that must say true or false: anything else is a wiring mistake, not a default. */
function readFlag(name) {
  const value = process.env[name];
  if (value !== 'true' && value !== 'false') throw new Error(`${name} is '${value ?? ''}', and it must be true or false`);
  return value === 'true';
}

async function runPlan() {
  const { REF: ref = '', SHA: sha = '', GITHUB_OUTPUT: outputPath } = process.env;
  if (!/^[0-9a-f]{40}$/.test(sha)) throw new Error(`SHA is '${sha}', and it must be the full commit verify-dispatch-ref.mjs resolved`);
  const live = await fetchLiveDemo();
  console.log(live === null ? '[demo-refresh] nothing is live.' : `[demo-refresh] live now: ${live.version} r${live.revision}.`);
  const plan = planFromClone({ directory: process.cwd(), ref, sha, publish: readFlag('PUBLISH'), rollback: readFlag('ROLLBACK'), live });
  if (!plan.accepted) {
    console.log(`::error::${plan.reason}`);
    return 1;
  }
  console.log(`[demo-refresh] ${plan.reason} Built from ${sha}. Poster gate: ${plan.gate}.`);
  if (outputPath) appendFileSync(outputPath, `version=${plan.version}\nrevision=${plan.revision}\ngate=${plan.gate}\nlive=${liveName(live)}\n`);
  return 0;
}

/** The deploy job's last look before it replaces the site (stalePlanProblem). */
async function runRecheck() {
  const { PLANNED_LIVE: plannedLive = '', VERSION: version = '', REVISION: revisionText = '' } = process.env;
  if (plannedLive !== 'none' && parseRevisionName(plannedLive) === null) throw new Error(`PLANNED_LIVE is '${plannedLive}', and it must be none or <version>-r<N>`);
  const target = parseRevisionName(`${version}-r${revisionText}`);
  if (target === null) throw new Error(`VERSION is '${version}' and REVISION is '${revisionText}', and they must be x.y.z and a whole number`);
  const live = await fetchLiveDemo();
  const problem = stalePlanProblem({ plannedLive, live, ...target });
  if (problem !== null) {
    console.log(`::error::${problem}`);
    return 1;
  }
  console.log(`[demo-refresh] live now: ${liveName(live)}, planned over ${plannedLive}. Deploying ${liveName(target)}.`);
  return 0;
}

async function runNext() {
  const directory = process.cwd();
  const tags = listTags(directory);
  const live = await fetchLiveDemo();
  const version = newestReleaseVersion(tags);
  if (version === null) throw new Error('this clone has no v<version> tag; run git fetch --tags first');
  // A rollback stays within the newest release, so an older live version has nowhere to go back to.
  const previous = live?.version === version ? rollbackRevision(live, tags) : null;
  console.log(`live: ${live === null ? 'nothing' : `${live.version} r${live.revision}${!tags.includes(demoTagName(live.version, live.revision)) ? ' (no tag)' : ''}`}`);
  console.log(`newest release: ${version}`);
  console.log(`next refresh: ${version} r${nextRevision(version, tags)}`);
  console.log(`rollback goes to: ${previous === null ? 'nothing, no earlier revision of this version is tagged' : demoTagName(live.version, previous)}`);
  return 0;
}

function runPaths([base, ref]) {
  if (!base || !ref) throw new Error('usage: paths <base> <ref>');
  // --no-renames, so a file moved out of src/ is listed there too, not only where it went.
  const files = git(process.cwd(), ['diff', '--name-only', '--no-renames', '-z', `${base}...${ref}`]).split('\0').filter(Boolean);
  const { demo, other } = sortPaths(files);
  console.log(`${files.length} file(s) changed on ${ref} since it left ${base}: ${demo.length} demo, ${other.length} other.`);
  for (const file of demo) console.log(`  demo   ${file}`);
  for (const file of other) console.log(`  OTHER  ${file}`);
  return other.length > 0 ? 1 : 0;
}

function runUnlanded([requestedVersion]) {
  const directory = process.cwd();
  const version = requestedVersion ?? newestReleaseVersion(listTags(directory));
  if (version === null) throw new Error('this clone has no v<version> tag; run git fetch --tags first');
  const branch = `refs/remotes/origin/${demoBranchName(version)}`;
  if (commitOf(directory, branch) === null) {
    console.log(`There is no ${demoBranchName(version)} on origin, so nothing on it is unlanded.`);
    return 0;
  }
  const unlanded = listUnlanded(directory, version, branch);
  console.log(`${unlanded.length} commit(s) on ${demoBranchName(version)} have not landed on main.`);
  for (const commit of unlanded) console.log(`  ${commit.sha.slice(0, 9)} ${commit.subject}`);
  return unlanded.length > 0 ? 1 : 0;
}

async function fetchBytes(file, timeoutMs) {
  const response = await fetchFresh(file, timeoutMs);
  if (!response.ok) throw new Error(`${DEMO_SITE_URL}${file} answered ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
}

/**
 * What is wrong with the files a stamped scenes.json points at, one line each. `checkedZips` keeps a zip
 * that matched its hash, so a wait on the README images does not download 75 MB on every poll.
 */
export async function liveFileProblems(posters, { checkedZips = new Map(), timeLeft = () => FETCH_TIMEOUT_MS } = {}) {
  const zip = checkedZips.get(posters.sha256) ?? await fetchBytes(posters.file, timeLeft());
  const sha256 = createHash('sha256').update(zip).digest('hex');
  if (sha256 !== posters.sha256 || zip.length !== posters.bytes) {
    return [`${posters.file} is ${zip.length} bytes with sha256 ${sha256}, not the ${posters.bytes} bytes and ${posters.sha256} scenes.json names`];
  }
  checkedZips.set(posters.sha256, zip);
  const problems = [];
  for (const { served } of README_STILLS) {
    // The set stores its PNGs uncompressed (packPosterSet), so one it holds is in the zip byte for byte.
    if (!zip.includes(await fetchBytes(served, timeLeft()))) problems.push(`${served} is not a still of the live poster set`);
  }
  return problems;
}

async function runLive([name = '']) {
  const expected = parseRevisionName(name);
  if (expected === null) throw new Error('usage: live <version>-r<N>');
  const deadline = Date.now() + LIVE_WAIT_MS;
  // No fetch outlives the wait, so the command ends inside a caller's 10-minute limit.
  const timeLeft = () => Math.max(1, Math.min(FETCH_TIMEOUT_MS, deadline - Date.now()));
  const checkedZips = new Map();
  let problems;
  for (;;) {
    try {
      const live = await fetchLiveDemo(timeLeft());
      problems = live === null ? ['nothing is live'] : liveProblems(live, expected);
      if (problems.length === 0) problems = await liveFileProblems(live.posters, { checkedZips, timeLeft });
      if (problems.length === 0) {
        console.log(`${name} is live at ${DEMO_SITE_URL}: its poster set matches its hash and the README images come from it.`);
        return 0;
      }
    } catch (error) {
      problems = [error instanceof Error ? error.message : String(error)];
    }
    if (Date.now() + LIVE_POLL_MS > deadline) break;
    console.log(`not yet: ${problems.join('; ')}`);
    await delay(LIVE_POLL_MS);
  }
  console.error(`${name} is not live after ${LIVE_WAIT_MS / 60_000} minutes: ${problems.join('; ')}`);
  return 1;
}

const COMMANDS = { plan: runPlan, recheck: runRecheck, next: runNext, paths: runPaths, unlanded: runUnlanded, live: runLive };

async function main() {
  const [command = '', ...commandArguments] = process.argv.slice(2);
  if (!Object.hasOwn(COMMANDS, command)) {
    console.error(`usage: node scripts/demo-refresh.mjs <${Object.keys(COMMANDS).join('|')}>`);
    process.exitCode = 1;
    return;
  }
  try {
    process.exitCode = await COMMANDS[command](commandArguments);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(process.env.GITHUB_ACTIONS === 'true' ? `::error::${message}` : message);
    process.exitCode = 1;
  }
}

if (isEntrypoint(import.meta.url)) await main();
