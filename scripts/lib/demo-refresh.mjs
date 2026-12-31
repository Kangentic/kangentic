/**
 * The decisions behind publishing the web demo: which revision a deploy is, whether it may go live,
 * whether the poster gate must run, and what the site's scenes.json says about it. Pure, so
 * tests/unit/demo-refresh.test.ts runs every branch without git or a network.
 * scripts/demo-refresh.mjs is the command and does the reading.
 *
 * This file and scripts/demo-refresh.mjs import Node built-ins only. deploy-demo.yml's dispatch-ref
 * job runs them from a sparse checkout with no `npm ci`, before anything from the ref is installed.
 *
 * The names (demo/README.md, "Shipping a demo change between releases"):
 *   demo/<version>            the branch a refresh ships from, cut from tag v<version>
 *   demo-v<version>-r<N>      the tag a revision gets once it is confirmed live
 *   r0                        the demo the app release itself shipped
 */

/** Where the demo is served. scenes.json, readme/ and posters/ sit directly under it. */
export const DEMO_SITE_URL = 'https://kangentic.github.io/kangentic/';

const VERSION = String.raw`\d+\.\d+\.\d+`;
const RELEASE_TAG = new RegExp(`^v(${VERSION})$`);
const DEMO_TAG = new RegExp(String.raw`^demo-v(${VERSION})-r(\d+)$`);
const DEMO_BRANCH = new RegExp(`^demo/(${VERSION})$`);

/** The README images, by the still each is: the dark one is the board in rust, the light one in clay. */
export const README_STILLS = [
  { shot: 'board.rust.frame.png', served: 'readme/board-dark.png' },
  { shot: 'board.clay.frame.png', served: 'readme/board-light.png' },
];

/** Hex characters of the zip's sha256 that go in its file name, so a new set never reuses a cached URL. */
const POSTER_HASH_LENGTH = 12;

export function releaseTagName(version) {
  return `v${version}`;
}

export function demoTagName(version, revision) {
  return `demo-v${version}-r${revision}`;
}

export function demoBranchName(version) {
  return `demo/${version}`;
}

/** `0.76.0-r2` as { version, revision }, or null. */
export function parseRevisionName(name) {
  const match = new RegExp(String.raw`^(${VERSION})-r(\d+)$`).exec(name);
  return match ? { version: match[1], revision: Number(match[2]) } : null;
}

/**
 * What a ref names, and the full ref it has to be. A name that is none of the three is `other`,
 * which can be built and gated but never published.
 *
 * @param {string} ref
 * @returns {{ kind: 'release-tag' | 'demo-branch', version: string, fullRef: string }
 *   | { kind: 'demo-tag', version: string, revision: number, fullRef: string }
 *   | { kind: 'other' }}
 */
export function classifyRef(ref) {
  const branchOnly = ref.startsWith('refs/heads/');
  const tagOnly = ref.startsWith('refs/tags/');
  const name = ref.replace(/^refs\/(?:heads|tags)\//, '');
  if (!branchOnly) {
    const release = RELEASE_TAG.exec(name);
    if (release) return { kind: 'release-tag', version: release[1], fullRef: `refs/tags/${name}` };
    const demoTag = DEMO_TAG.exec(name);
    if (demoTag) return { kind: 'demo-tag', version: demoTag[1], revision: Number(demoTag[2]), fullRef: `refs/tags/${name}` };
  }
  if (!tagOnly) {
    const branch = DEMO_BRANCH.exec(name);
    if (branch) return { kind: 'demo-branch', version: branch[1], fullRef: `refs/remotes/origin/${name}` };
  }
  return { kind: 'other' };
}

/** Orders two x.y.z versions by number, so 0.10.0 is above 0.9.0. Written out here because this file imports nothing. */
function compareVersions(left, right) {
  const leftParts = left.split('.').map(Number);
  const rightParts = right.split('.').map(Number);
  for (let index = 0; index < 3; index += 1) {
    if (leftParts[index] !== rightParts[index]) return leftParts[index] - rightParts[index];
  }
  return 0;
}

/** The highest version a plain vX.Y.Z tag names, or null. */
export function newestReleaseVersion(tags) {
  const versions = tags.map((tag) => RELEASE_TAG.exec(tag)?.[1]).filter((version) => version !== undefined);
  return versions.sort(compareVersions).at(-1) ?? null;
}

/** A version's tagged revisions, lowest first. */
function taggedRevisions(version, tags) {
  return tags
    .map((tag) => DEMO_TAG.exec(tag))
    .filter((match) => match !== null && match[1] === version)
    .map((match) => Number(match[2]))
    .sort((left, right) => left - right);
}

/**
 * The number the next refresh takes: 1, or one past the highest tag. Never one past what is live: a
 * rollback lowers that, and the number after it would name two different demos.
 */
export function nextRevision(version, tags) {
  return Math.max(0, ...taggedRevisions(version, tags)) + 1;
}

/** The revision a rollback with no number goes to: the highest tagged one below what is live, or null. */
export function rollbackRevision(live, tags) {
  if (live === null) return null;
  return taggedRevisions(live.version, tags).filter((revision) => revision < live.revision).at(-1) ?? null;
}

/**
 * What a served scenes.json says is live. A demo deployed before revisions existed has neither new
 * field and reads as r0 with no poster file.
 */
export function readLiveDemo(scenesJson) {
  if (typeof scenesJson?.version !== 'string' || !new RegExp(`^${VERSION}$`).test(scenesJson.version)) {
    throw new Error('the live scenes.json carries no x.y.z version');
  }
  const revision = scenesJson.revision ?? 0;
  if (!Number.isInteger(revision) || revision < 0) {
    throw new Error(`the live scenes.json carries revision ${JSON.stringify(scenesJson.revision)}, which is not a whole number`);
  }
  return { version: scenesJson.version, revision, posters: scenesJson.posters ?? null };
}

/** The commits a message says it was cherry-picked from with `git cherry-pick -x`. */
export function cherryPickSources(message) {
  return [...message.matchAll(/^\(cherry picked from commit ([0-9a-f]{40})\)\s*$/gm)].map((match) => match[1]);
}

/**
 * The commits that have not landed: none of their cherry-pick lines names a commit on main. A
 * commit with no such line is unlanded too, even one that is itself on main, because a demo branch
 * moved onto main would publish the app's unreleased changes under the released version.
 */
export function findUnlanded(commits, isOnMain) {
  return commits.filter((commit) => !cherryPickSources(commit.message).some(isOnMain));
}

/**
 * Whether a deploy may run, which revision it is, and whether the poster gate has to pass.
 *
 * `tags` is every tag, `live` is readLiveDemo's answer or null when nothing is deployed,
 * `refMatches` is whether the commit being built is the one the ref's tag or branch points at,
 * `descends` is whether a demo branch still contains its release tag, and `unlanded` is
 * findUnlanded's answer for it. The last two are read for a demo branch only.
 *
 * @returns {{ accepted: true, revision: number, gate: 'required' | 'skip', reason: string }
 *   | { accepted: false, reason: string }}
 */
export function planDeploy({ ref, publish, rollback, version, tags, live, refMatches, descends, unlanded }) {
  const refuse = (reason) => ({ accepted: false, reason });
  const target = classifyRef(ref);

  if (target.kind !== 'other') {
    if (!refMatches) return refuse(`'${ref}' names ${target.fullRef}, but the commit being built is another one. A branch and a tag may share the name; dispatch with the full ref.`);
    if (target.version !== version) return refuse(`'${ref}' names version ${target.version}, but its package.json says ${version}. Check that it points at the right commit.`);
  }

  const revision = target.kind === 'release-tag' ? 0
    : target.kind === 'demo-tag' ? target.revision
      : nextRevision(version, tags);

  if (rollback && target.kind !== 'demo-tag') {
    return refuse(`A rollback takes the tag of a demo that was already live (demo-v<version>-r<N>), and '${ref}' is not one.`);
  }
  if (!publish) {
    // Nothing goes live, so any ref may be built. The gate still runs: a preview exists to learn its answer.
    return { accepted: true, revision, gate: 'required', reason: `A preview of '${ref}' as ${version} r${revision}. Nothing is published.` };
  }
  if (!rollback && target.kind !== 'release-tag' && target.kind !== 'demo-branch') {
    return refuse(`Only a release tag (v<version>) or a demo branch (demo/<version>) can be published, and '${ref}' is neither. main carries app changes no release has shipped. Use publish: false to build it without deploying${target.kind === 'demo-tag' ? ', or rollback: true to put this tag back' : ''}.`);
  }

  const newest = newestReleaseVersion(tags);
  if (version !== newest) {
    return refuse(`The newest release tag is ${newest === null ? 'missing' : `v${newest}`}, and this would publish a demo of ${version}. The demo shows the released app.`);
  }
  if (live !== null && live.version === version && live.revision > 0 && !tags.includes(demoTagName(version, live.revision))) {
    return refuse(`r${live.revision} of ${version} is live and has no tag, so nothing could roll back to it and the next revision would reuse its number. Tag the commit its deploy run built as ${demoTagName(version, live.revision)}, push the tag, and run this again.`);
  }

  if (rollback) {
    return { accepted: true, revision, gate: 'skip', reason: `Rolling back to ${version} r${revision}. The poster gate is skipped: this demo passed it before it was tagged.` };
  }
  if (target.kind === 'release-tag') {
    if (live !== null && live.version === version && live.revision > 0) {
      return refuse(`r${live.revision} of ${version} is live, and this would put the release's own demo back over it. To do that on purpose, roll back to ${demoTagName(version, 0)}.`);
    }
    return { accepted: true, revision, gate: 'required', reason: `Publishing ${version} r0, the demo of the release itself.` };
  }
  if (!descends) return refuse(`${demoBranchName(version)} does not contain ${releaseTagName(version)}, so it is not the released demo plus changes. Cut it from the tag again.`);
  if (unlanded.length > 0) {
    const listed = unlanded.map((commit) => `${commit.sha.slice(0, 9)} ${commit.subject}`).join('; ');
    return refuse(`${demoBranchName(version)} carries ${unlanded.length} commit(s) that have not landed on main, so the next release would lose them: ${listed}. Land each one, then cherry-pick the landed commit with -x.`);
  }
  return { accepted: true, revision, gate: 'required', reason: `Publishing ${version} r${revision} from ${demoBranchName(version)}.` };
}

/** What readLiveDemo read, as the `<version>-r<N>` the plan hands to the deploy job, or `none`. */
export function liveName(live) {
  return live === null ? 'none' : `${live.version}-r${live.revision}`;
}

/**
 * Why a deploy must not go ahead on the plan it was given, or null. `gh run rerun --failed` keeps the
 * first attempt's plan, so a release run repaired days later would put r0 back over a refresh. The
 * deploy goes ahead only over the demo the plan saw, or over its own when an earlier attempt already
 * got that far.
 */
export function stalePlanProblem({ plannedLive, live, version, revision }) {
  const now = liveName(live);
  const target = liveName({ version, revision });
  if (now === plannedLive || now === target) return null;
  return `This run was planned when ${plannedLive} was live, and ${now} is live now, so deploying ${target} could undo a later demo. A re-run of failed jobs keeps the old plan. Dispatch deploy-demo.yml again if ${target} should still go out.`;
}

const DEMO_PATHS = [
  /^demo\//,
  /^tests\/captures\//,
  /^tests\/demo\//,
  /^tests\/unit\/(?:demo-[\w-]+|poster-gate|scene-registry|scene-url)\.test\.ts$/,
];

/** Sorts changed files into the demo's own and everything else, which the owner is asked about. */
export function sortPaths(files) {
  const demo = files.filter((file) => DEMO_PATHS.some((pattern) => pattern.test(file)));
  return { demo, other: files.filter((file) => !demo.includes(file)) };
}

/** The poster zip's path on the site, relative to the demo's address. */
export function posterSiteFile(version, revision, sha256) {
  return `posters/demo-posters-${version}-r${revision}-${sha256.slice(0, POSTER_HASH_LENGTH)}.zip`;
}

/**
 * The build's scenes.json with the two fields a deploy adds, right after `version`. A reader gets
 * both or neither: a local build has neither.
 */
export function stampScenes(scenesJson, { revision, posters }) {
  if ('revision' in scenesJson || 'posters' in scenesJson) {
    throw new Error('scenes.json already carries a revision or a poster set, so this build was stamped before. Start from the build the shoot made.');
  }
  const { version, ...rest } = scenesJson;
  return { version, revision, posters, ...rest };
}

/** Why what is live is not yet `version` r`revision`, one line each. Empty means it is. */
export function liveProblems(live, { version, revision }) {
  if (live.version !== version || live.revision !== revision) {
    return [`the live demo is ${live.version} r${live.revision}, not ${version} r${revision}`];
  }
  const { posters } = live;
  if (posters === null) return ['the live scenes.json names no poster set'];
  if (typeof posters.file !== 'string' || !/^[0-9a-f]{64}$/.test(posters.sha256) || !Number.isInteger(posters.bytes)) {
    return ['the live scenes.json names a poster set without a file, a sha256 and a size'];
  }
  if (posters.file !== posterSiteFile(version, revision, posters.sha256)) {
    return [`the live poster set is ${posters.file}, which is not the name its version, revision and hash give`];
  }
  return [];
}
