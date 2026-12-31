/**
 * What decides whether a web demo deploy goes live (scripts/lib/demo-refresh.mjs), the git it reads
 * (scripts/demo-refresh.mjs, planFromClone), and the site it publishes
 * (scripts/assemble-demo-site.mjs). A wrong answer here publishes unreleased app changes, loses a
 * fix at the next release, or gives two demos one revision number, and every job would be green.
 *
 * Tier: Unit. Real git in a temp folder, no network.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { builtinModules } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  DEMO_SITE_URL,
  cherryPickSources,
  classifyRef,
  findUnlanded,
  liveName,
  liveProblems,
  newestReleaseVersion,
  nextRevision,
  planDeploy,
  posterSiteFile,
  readLiveDemo,
  rollbackRevision,
  sortPaths,
  stalePlanProblem,
  stampScenes,
} from '../../scripts/lib/demo-refresh.mjs';
import { fetchLiveDemo, listUnlanded, liveFileProblems, planFromClone } from '../../scripts/demo-refresh.mjs';
import { assembleDemoSite } from '../../scripts/assemble-demo-site.mjs';

const REPO_ROOT = path.resolve(__dirname, '../..');
const SHA256 = 'ab'.repeat(32);

function live(version: string, revision: number) {
  return readLiveDemo({ version, revision, posters: { file: posterSiteFile(version, revision, SHA256), sha256: SHA256, bytes: 10 } });
}

/** A publish of demo/0.76.0 that is allowed; each case changes one thing about it. */
const ALLOWED = {
  ref: 'demo/0.76.0',
  publish: true,
  rollback: false,
  version: '0.76.0',
  tags: ['v0.75.1', 'v0.76.0', 'demo-v0.76.0-r0', 'protocol-v9.0.0'],
  live: live('0.76.0', 0),
  refMatches: true,
  descends: true,
  unlanded: [] as { sha: string; subject: string; message: string }[],
};

/** Runs one of the scripts as a workflow does. `nodeArguments` go to node, ahead of the script. */
function runScript(script: string, scriptArguments: string[], options: { cwd?: string; env?: Record<string, string>; nodeArguments?: string[] } = {}) {
  return spawnSync(process.execPath, [...(options.nodeArguments ?? []), path.join(REPO_ROOT, 'scripts', script), ...scriptArguments], {
    cwd: options.cwd ?? REPO_ROOT,
    encoding: 'utf8',
    // CI sets the first two, and an inherited GITHUB_OUTPUT would be written into the real job.
    env: { ...process.env, GITHUB_OUTPUT: '', GITHUB_ACTIONS: '', VERSION: '', REVISION: '', PLANNED_LIVE: '', ...options.env },
  });
}

describe('revisions', () => {
  it('starts at 1 with no tags, and takes one past the highest tag of that version', () => {
    expect(nextRevision('0.76.0', [])).toBe(1);
    expect(nextRevision('0.76.0', ['demo-v0.76.0-r0'])).toBe(1);
    expect(nextRevision('0.76.0', ['demo-v0.76.0-r9', 'demo-v0.76.0-r10', 'demo-v0.75.1-r40'])).toBe(11);
  });

  it('does not reuse a number after a rollback', () => {
    const tags = [...ALLOWED.tags, 'demo-v0.76.0-r1', 'demo-v0.76.0-r2'];
    expect(planDeploy({ ...ALLOWED, tags, live: live('0.76.0', 1) })).toMatchObject({ accepted: true, revision: 3 });
  });

  it('rolls back to the revision below the live one, never to the one that was just undone', () => {
    const tags = ['demo-v0.76.0-r0', 'demo-v0.76.0-r1', 'demo-v0.76.0-r2'];
    expect(rollbackRevision(live('0.76.0', 2), tags)).toBe(1);
    expect(rollbackRevision(live('0.76.0', 1), tags)).toBe(0);
    expect(rollbackRevision(live('0.76.0', 0), tags)).toBeNull();
  });

  it('reads the newest release by number and ignores tags of other kinds', () => {
    expect(newestReleaseVersion(['v0.9.0', 'v0.10.0', 'v0.11.0-rc1', 'protocol-v9.0.0', 'demo-v8.0.0-r1'])).toBe('0.10.0');
    expect(newestReleaseVersion([])).toBeNull();
  });
});

describe('the live demo', () => {
  it('reads a demo deployed before revisions existed as r0 with no poster file', () => {
    expect(readLiveDemo({ version: '0.76.0', scenes: [] })).toEqual({ version: '0.76.0', revision: 0, posters: null });
  });

  it('refuses an answer it cannot read rather than guessing r0', () => {
    expect(() => readLiveDemo({})).toThrow(/no x\.y\.z version/);
    expect(() => readLiveDemo({ version: '0.76.0', revision: '1' })).toThrow(/not a whole number/);
  });

  it('counts as live only at the right version and revision, with a poster set named by its hash', () => {
    const expected = { version: '0.76.0', revision: 1 };
    expect(liveProblems(live('0.76.0', 1), expected)).toEqual([]);
    expect(liveProblems(live('0.76.0', 0), expected)[0]).toContain('0.76.0 r0, not 0.76.0 r1');
    expect(liveProblems(readLiveDemo({ version: '0.76.0', revision: 1 }), expected)[0]).toContain('names no poster set');
    const renamed = { ...live('0.76.0', 1), posters: { file: 'posters/other.zip', sha256: SHA256, bytes: 10 } };
    expect(liveProblems(renamed, expected)[0]).toContain('posters/other.zip');
  });
});

// `gh run rerun --failed` keeps the first attempt's plan, so the deploy job asks again before it
// replaces the site. The last column is the two demos a refusal has to name.
describe('a deploy goes ahead only over the demo its plan saw', () => {
  it.each([
    ['live is what was planned', '0.76.0-r1', live('0.76.0', 1), { version: '0.76.0', revision: 2 }, null],
    ['an earlier attempt already deployed this run', '0.76.0-r1', live('0.76.0', 2), { version: '0.76.0', revision: 2 }, null],
    ['r0 planned over an older release, after r1 of this one went out', '0.75.1-r0', live('0.76.0', 1), { version: '0.76.0', revision: 0 }, ['0.76.0-r1', '0.76.0-r0']],
    ['a rollback planned over r2, after r3 went out', '0.76.0-r2', live('0.76.0', 3), { version: '0.76.0', revision: 1 }, ['0.76.0-r3', '0.76.0-r1']],
    ['nothing live then or now', 'none', null, { version: '0.76.0', revision: 0 }, null],
    ['nothing live then, another demo live now', 'none', live('0.76.0', 1), { version: '0.76.0', revision: 0 }, ['0.76.0-r1', '0.76.0-r0']],
  ])('%s', (_label, plannedLive, now, target, refused) => {
    const problem = stalePlanProblem({ plannedLive, live: now, ...target });
    if (refused === null) {
      expect(problem).toBeNull();
      return;
    }
    for (const name of refused) expect(problem).toContain(name);
  });

  it('names a demo as <version>-r<N>, and nothing deployed as none', () => {
    expect(liveName(live('0.76.0', 2))).toBe('0.76.0-r2');
    expect(liveName(null)).toBe('none');
  });
});

describe('planDeploy publishes', () => {
  it('a demo branch as the next revision, with the gate', () => {
    expect(planDeploy(ALLOWED)).toMatchObject({ accepted: true, revision: 1, gate: 'required' });
  });

  it('a release\'s own tag as r0, from the full ref release.yml passes', () => {
    const plan = planDeploy({ ...ALLOWED, ref: 'refs/tags/v0.76.0', live: live('0.75.1', 3) });
    expect(plan).toMatchObject({ accepted: true, revision: 0, gate: 'required' });
  });

  it('a release re-run over its own r0, and a first deploy with nothing live', () => {
    expect(planDeploy({ ...ALLOWED, ref: 'v0.76.0' })).toMatchObject({ accepted: true, revision: 0 });
    expect(planDeploy({ ...ALLOWED, live: null })).toMatchObject({ accepted: true, revision: 1 });
  });

  it('a rollback to a tag as that tag\'s revision, without the gate', () => {
    const tags = [...ALLOWED.tags, 'demo-v0.76.0-r1'];
    expect(planDeploy({ ...ALLOWED, ref: 'demo-v0.76.0-r0', rollback: true, tags, live: live('0.76.0', 1) }))
      .toMatchObject({ accepted: true, revision: 0, gate: 'skip' });
  });

  it('nothing for a preview, which any ref may be and which still runs the gate', () => {
    for (const ref of ['demo-candidate/0.76.0', 'some-feature', 'main', 'demo/0.76.0']) {
      const plan = planDeploy({ ...ALLOWED, ref, publish: false, unlanded: [{ sha: 'a'.repeat(40), subject: 'x', message: 'x' }] });
      expect(plan, ref).toMatchObject({ accepted: true, gate: 'required' });
      expect(plan.reason).toContain('Nothing is published');
    }
  });
});

describe('planDeploy refuses', () => {
  const unlanded = [{ sha: 'c'.repeat(40), subject: 'fix(demo): a scene', message: '' }];
  it.each([
    ['main', { ref: 'main' }, /neither/],
    ['a candidate branch', { ref: 'demo-candidate/0.76.0' }, /neither/],
    ['a commit', { ref: 'c'.repeat(40) }, /neither/],
    ['a demo tag that is not a rollback', { ref: 'demo-v0.76.0-r0' }, /rollback: true/],
    ['a rollback to a branch', { rollback: true }, /takes the tag of a demo that was already live/],
    ['a rollback to a release tag', { ref: 'v0.76.0', rollback: true }, /takes the tag of a demo/],
    ['a rollback to an older version\'s demo', { ref: 'demo-v0.75.1-r0', rollback: true, version: '0.75.1' }, /newest release tag is v0\.76\.0/],
    ['a version that is not the newest release', { tags: [...ALLOWED.tags, 'v0.77.0'] }, /newest release tag is v0\.77\.0/],
    ['a ref whose package.json has another version', { version: '0.75.1' }, /names version 0\.76\.0, but its package\.json says 0\.75\.1/],
    ['a commit the named ref does not point at', { refMatches: false }, /dispatch with the full ref/],
    ['a demo branch that lost its release tag', { descends: false }, /does not contain v0\.76\.0/],
    ['a commit that has not landed on main', { unlanded }, /ccccccccc fix\(demo\): a scene/],
    ['a live revision nobody tagged', { live: live('0.76.0', 1) }, /has no tag/],
    ['a release re-run over a later revision', { ref: 'v0.76.0', tags: [...ALLOWED.tags, 'demo-v0.76.0-r1'], live: live('0.76.0', 1) }, /put the release's own demo back over it/],
  ])('%s', (_label, change, reason) => {
    const plan = planDeploy({ ...ALLOWED, ...change });
    expect(plan.accepted).toBe(false);
    expect(plan.reason).toMatch(reason);
  });
});

describe('refs, cherry-picks and paths', () => {
  it('reads a branch and a tag of one name apart by the full ref', () => {
    expect(classifyRef('refs/heads/v0.76.0')).toEqual({ kind: 'other' });
    expect(classifyRef('refs/heads/demo-v0.76.0-r1')).toEqual({ kind: 'other' });
    expect(classifyRef('refs/tags/demo/0.76.0')).toEqual({ kind: 'other' });
    expect(classifyRef('demo/0.76.0')).toMatchObject({ kind: 'demo-branch', fullRef: 'refs/remotes/origin/demo/0.76.0' });
    expect(classifyRef('demo-v0.76.0-r12')).toMatchObject({ kind: 'demo-tag', revision: 12 });
    expect(classifyRef('demo/0.76')).toEqual({ kind: 'other' });
  });

  it('counts a commit as landed only when its -x line names a commit on main', () => {
    const onMain = '1'.repeat(40);
    const elsewhere = '2'.repeat(40);
    const commit = (message: string) => ({ sha: '3'.repeat(40), subject: 'subject', message });
    expect(cherryPickSources(`subject\n\nbody\n\n(cherry picked from commit ${onMain})\n`)).toEqual([onMain]);
    expect(findUnlanded([commit(`s\n\n(cherry picked from commit ${onMain})`)], (sha) => sha === onMain)).toEqual([]);
    expect(findUnlanded([commit(`s\n\n(cherry picked from commit ${elsewhere})`)], (sha) => sha === onMain)).toHaveLength(1);
    expect(findUnlanded([commit('subject only')], () => true)).toHaveLength(1);
  });

  it('sorts the demo\'s own files from the app\'s', () => {
    const demo = ['demo/boot.js', 'tests/captures/scenes.ts', 'tests/demo/static-demo.spec.ts', 'tests/unit/scene-registry.test.ts', 'tests/unit/demo-fonts.test.ts'];
    const other = ['src/renderer/App.tsx', 'package.json', 'package-lock.json', 'demo.md', 'tests/ui/mock-electron-api.js', 'scripts/build-demo.js'];
    expect(sortPaths([...demo, ...other])).toEqual({ demo, other });
  });
});

// Each git call starts a process, which on a loaded Windows machine passes vitest's 10 s default.
const GIT_TIMEOUT_MS = 60_000;

describe('planFromClone over real git', { timeout: GIT_TIMEOUT_MS }, () => {
  let root = '';
  let origin = '';
  let clone = '';
  let hooks = '';
  let fetchStub = '';
  const commits = { release: '', fix: '', landed: '', unlanded: '' };

  const git = (cwd: string, ...args: string[]): string => execFileSync(
    'git',
    // An empty hooks folder, so a developer's global hooks never run on these commits.
    ['-c', `core.hooksPath=${hooks}`, '-c', 'user.name=Kangentic Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'core.autocrlf=false', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
  const commitFile = (name: string, content: string, message: string): string => {
    fs.writeFileSync(path.join(origin, name), content);
    git(origin, 'add', name);
    git(origin, 'commit', '-q', '-m', message);
    return git(origin, 'rev-parse', 'HEAD');
  };
  const plan = (ref: string, sha: string, change: Partial<{ publish: boolean; rollback: boolean }> = {}) => planFromClone({
    directory: clone, ref, sha, publish: true, rollback: false, live: readLiveDemo({ version: '1.0.0' }), ...change,
  });

  /** Points the clone's demo branch at `sha` while `run` reads it, then puts it back. */
  const withDemoBranchAt = <Outcome>(sha: string, run: () => Outcome): Outcome => {
    git(clone, 'update-ref', 'refs/remotes/origin/demo/1.0.0', sha);
    try {
      return run();
    } finally {
      git(clone, 'update-ref', 'refs/remotes/origin/demo/1.0.0', commits.landed);
    }
  };
  /** `plan` or `recheck` as deploy-demo.yml runs it, with global fetch answering for the live site. */
  const runCommand = (command: string, liveScenes: object, env: Record<string, string>) => runScript('demo-refresh.mjs', [command], {
    cwd: clone,
    env: { ...env, STUB_SCENES: JSON.stringify(liveScenes) },
    nodeArguments: ['--import', fetchStub],
  });

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-refresh-'));
    origin = path.join(root, 'origin');
    clone = path.join(root, 'clone');
    hooks = path.join(root, 'no-hooks');
    fs.mkdirSync(hooks);
    const stubPath = path.join(root, 'stub-fetch.mjs');
    fs.writeFileSync(stubPath, [
      'globalThis.fetch = async (input) => {',
      '  const url = new URL(String(input));',
      `  if (url.origin + url.pathname !== ${JSON.stringify(`${DEMO_SITE_URL}scenes.json`)}) throw new Error('no stub for ' + url);`,
      '  return new Response(process.env.STUB_SCENES);',
      '};',
    ].join('\n'));
    fetchStub = pathToFileURL(stubPath).href;
    fs.mkdirSync(origin);
    git(origin, 'init', '-q', '-b', 'main');
    commits.release = commitFile('package.json', '{"version":"1.0.0"}\n', 'chore(release): v1.0.0');
    git(origin, 'tag', '-a', 'v1.0.0', '-m', 'Release v1.0.0');
    commitFile('app.txt', 'unreleased\n', 'feat: an app change');
    commits.fix = commitFile('scene.txt', 'fixed\n', 'fix(demo): the scene');
    git(origin, 'checkout', '-q', '-b', 'demo/1.0.0', 'v1.0.0');
    git(origin, 'cherry-pick', '-x', commits.fix);
    commits.landed = git(origin, 'rev-parse', 'HEAD');
    git(origin, 'checkout', '-q', '-b', 'demo-candidate/1.0.0');
    commits.unlanded = commitFile('scene.txt', 'fixed again\n', 'fix(demo): not on main yet');
    // A file under src/, then the same bytes moved into demo/, for `paths`.
    git(origin, 'checkout', '-q', '-b', 'move-base', 'v1.0.0');
    fs.mkdirSync(path.join(origin, 'src'));
    commitFile('src/panel.ts', 'export const panel = 1;\n', 'feat: a panel');
    git(origin, 'checkout', '-q', '-b', 'move-head');
    fs.mkdirSync(path.join(origin, 'demo'));
    git(origin, 'mv', 'src/panel.ts', 'demo/panel.ts');
    git(origin, 'commit', '-q', '-m', 'refactor: move the panel');
    git(origin, 'checkout', '-q', '-b', 'demo-only', 'v1.0.0');
    fs.mkdirSync(path.join(origin, 'demo'), { recursive: true });
    commitFile('demo/boot.js', 'boot\n', 'fix(demo): boot');
    git(origin, 'checkout', '-q', 'main');
    git(root, 'clone', '-q', '--no-checkout', origin, clone);
  }, GIT_TIMEOUT_MS);

  afterAll(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  }, GIT_TIMEOUT_MS);

  it('publishes a branch whose cherry-picks are on main', () => {
    expect(plan('demo/1.0.0', commits.landed)).toMatchObject({ accepted: true, version: '1.0.0', revision: 1, gate: 'required' });
  });

  it('takes the version from the commit, and an annotated tag peeled to its commit', () => {
    expect(plan('refs/tags/v1.0.0', commits.release)).toMatchObject({ accepted: true, version: '1.0.0', revision: 0 });
  });

  // The release commit has the right version, holds the tag and has nothing unlanded, so only the
  // branch pointing elsewhere can refuse it.
  it('refuses a commit that is not the one the branch points at', () => {
    const refused = plan('demo/1.0.0', commits.release);
    expect(refused.accepted).toBe(false);
    expect(refused.reason).toMatch(/dispatch with the full ref/);
  });

  it('refuses a demo branch that does not contain its release tag', () => {
    const orphan = git(clone, 'commit-tree', `${commits.release}^{tree}`, '-m', 'a branch with no history');
    const refused = withDemoBranchAt(orphan, () => plan('demo/1.0.0', orphan));
    expect(refused.accepted).toBe(false);
    expect(refused.reason).toMatch(/does not contain v1\.0\.0/);
  });

  it('names the commit that has not landed, and not the one that has', () => {
    const unlanded = listUnlanded(clone, '1.0.0', commits.unlanded);
    expect(unlanded.map((commit: { subject: string }) => commit.subject)).toEqual(['fix(demo): not on main yet']);
  });

  it('refuses a demo branch moved onto main, whose commits carry no cherry-pick line', () => {
    const refused = withDemoBranchAt(commits.fix, () => plan('demo/1.0.0', commits.fix));
    expect(refused.accepted).toBe(false);
    expect(refused.reason).toContain('feat: an app change');
  });

  it.each([
    ['a commit that is only on a side branch', () => commits.unlanded],
    ['a commit this clone does not have', () => 'f'.repeat(40)],
  ])('lists a commit whose cherry-pick line names %s', (_label, source) => {
    const sha = git(clone, 'commit-tree', `${commits.landed}^{tree}`, '-p', commits.landed, '-m', 'fix(demo): picked from elsewhere', '-m', `(cherry picked from commit ${source()})`);
    const unlanded = listUnlanded(clone, '1.0.0', sha);
    expect(unlanded.map((commit: { subject: string }) => commit.subject)).toEqual(['fix(demo): picked from elsewhere']);
  });

  it.each([
    ['a file outside the demo changed', 'refs/tags/v1.0.0', 'origin/main', 1, /OTHER {2}app\.txt/],
    ['only demo files changed', 'refs/tags/v1.0.0', 'origin/demo-only', 0, /1 demo, 0 other/],
    ['a file moved out of src/ into demo/', 'origin/move-base', 'origin/move-head', 1, /OTHER {2}src\/panel\.ts/],
  ])('paths: %s', (_label, base, ref, status, output) => {
    const result = runScript('demo-refresh.mjs', ['paths', base, ref], { cwd: clone });
    expect(result.stdout).toMatch(output);
    expect(result.status).toBe(status);
  });

  it('unlanded: exits 1 only when the demo branch carries a commit that never landed', () => {
    const run = () => runScript('demo-refresh.mjs', ['unlanded'], { cwd: clone });
    const landed = run();
    expect(landed.stdout).toContain('0 commit(s) on demo/1.0.0');
    expect(landed.status).toBe(0);
    const unlanded = withDemoBranchAt(commits.unlanded, run);
    expect(unlanded.stdout).toContain('fix(demo): not on main yet');
    expect(unlanded.status).toBe(1);
    const noBranch = runScript('demo-refresh.mjs', ['unlanded', '9.9.9'], { cwd: clone });
    expect(noBranch.stdout).toContain('There is no demo/9.9.9 on origin');
    expect(noBranch.status).toBe(0);
  });

  // /demo-workflow and /refresh-demo take the revision, the rollback tag and the missing-tag stop from
  // these lines. planDeploy refuses a rollback to an older release's demo, so none may be offered.
  it('next: names the revisions of the newest release only, and marks a live demo with no tag', () => {
    const tags = ['demo-v1.0.0-r0', 'demo-v1.0.0-r1', 'demo-v1.0.0-r2', 'demo-v0.9.0-r0'];
    try {
      for (const tag of tags) git(clone, 'tag', tag, commits.release);
      const current = runCommand('next', { version: '1.0.0', revision: 1 }, {});
      expect(current.status, current.stderr).toBe(0);
      expect(current.stdout).toContain('live: 1.0.0 r1\n');
      expect(current.stdout).toContain('next refresh: 1.0.0 r3\n');
      expect(current.stdout).toContain('rollback goes to: demo-v1.0.0-r0\n');

      const older = runCommand('next', { version: '0.9.0', revision: 1 }, {});
      expect(older.status, older.stderr).toBe(0);
      expect(older.stdout).toContain('live: 0.9.0 r1 (no tag)\n');
      expect(older.stdout).toContain('newest release: 1.0.0\n');
      expect(older.stdout).toContain('rollback goes to: nothing');
    } finally {
      for (const tag of git(clone, 'tag', '--list', 'demo-v*').split('\n').filter(Boolean)) git(clone, 'tag', '-d', tag);
    }
  });

  const planEnvironment = (ref: string, outputPath: string) => ({ REF: ref, SHA: commits.landed, PUBLISH: 'true', ROLLBACK: 'false', GITHUB_OUTPUT: outputPath });

  it('plan: hands the later jobs the version, the revision, the gate and what was live', () => {
    const outputPath = path.join(root, 'accepted-output');
    const result = runCommand('plan', { version: '1.0.0' }, planEnvironment('demo/1.0.0', outputPath));
    expect(result.status, result.stderr).toBe(0);
    expect(fs.readFileSync(outputPath, 'utf8')).toBe('version=1.0.0\nrevision=1\ngate=required\nlive=1.0.0-r0\n');
  });

  it('plan: exits 1 on a refusal and writes no output', () => {
    const outputPath = path.join(root, 'refused-output');
    const result = runCommand('plan', { version: '1.0.0' }, planEnvironment('main', outputPath));
    expect(result.stdout).toMatch(/::error::.*neither/);
    expect(result.status).toBe(1);
    expect(fs.existsSync(outputPath)).toBe(false);
  });

  it.each([
    ['the live demo is the planned one', '1.0.0-r0', 0, 0, /Deploying 1\.0\.0-r1/],
    ['the live demo changed since the plan', '1.0.0-r0', 2, 1, /::error::.*1\.0\.0-r2 is live now/],
    ['the plan handed over nothing', '', 0, 1, /PLANNED_LIVE is ''/],
  ])('recheck: %s', (_label, plannedLive, liveRevision, status, output) => {
    const result = runCommand('recheck', { version: '1.0.0', revision: liveRevision }, { PLANNED_LIVE: plannedLive, VERSION: '1.0.0', REVISION: '1' });
    expect(`${result.stdout}${result.stderr}`).toMatch(output);
    expect(result.status).toBe(status);
  });
});

describe('reading the live site', () => {
  const dark = Buffer.from('the dark still');
  const light = Buffer.from('the light still');
  const zip = Buffer.concat([dark, light]);
  const posters = { file: 'posters/set.zip', sha256: createHash('sha256').update(zip).digest('hex'), bytes: zip.length };
  const served: Record<string, Buffer> = { 'posters/set.zip': zip, 'readme/board-dark.png': dark, 'readme/board-light.png': light };

  /** Answers each file under the demo's address, and 404 for the rest. Returns the files asked for. */
  function stubSite(files: Record<string, Buffer | string>, status = 200): string[] {
    const requested: string[] = [];
    vi.stubGlobal('fetch', async (input: URL) => {
      const file = input.href.slice(DEMO_SITE_URL.length, input.href.indexOf('?'));
      requested.push(file);
      const body = files[file];
      return body === undefined ? new Response('', { status: 404 }) : new Response(new Uint8Array(Buffer.from(body)), { status });
    });
    return requested;
  }
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('reads nothing deployed as null, and throws on any other failure', async () => {
    stubSite({});
    await expect(fetchLiveDemo()).resolves.toBeNull();
    stubSite({ 'scenes.json': '{}' }, 500);
    await expect(fetchLiveDemo()).rejects.toThrow(/answered 500/);
  });

  it.each([
    ['a stamped scenes.json', { version: '0.76.0', revision: 2, posters, frame: { width: 1600, height: 1000 }, scenes: [] }, { version: '0.76.0', revision: 2, posters }],
    ['one deployed before revisions existed', { version: '0.76.0', frame: { width: 1600, height: 1000 }, scenes: [] }, { version: '0.76.0', revision: 0, posters: null }],
  ])('reads %s', async (_label, scenesJson, expected) => {
    stubSite({ 'scenes.json': JSON.stringify(scenesJson) });
    await expect(fetchLiveDemo()).resolves.toEqual(expected);
  });

  it.each([
    ['a whole set', served, []],
    ['a zip with another hash', { ...served, 'posters/set.zip': Buffer.concat([light, dark]) }, [/posters\/set\.zip is \d+ bytes with sha256/]],
    ['a README image the set does not hold', { ...served, 'readme/board-light.png': Buffer.from('an older shoot') }, [/readme\/board-light\.png is not a still/]],
  ])('checks the files a stamped scenes.json points at: %s', async (_label, files, expected) => {
    stubSite(files);
    const problems = await liveFileProblems(posters);
    expect(problems).toHaveLength(expected.length);
    expected.forEach((pattern, index) => expect(problems[index]).toMatch(pattern));
  });

  it('does not download a zip that already matched its hash', async () => {
    const requested = stubSite(served);
    const checkedZips = new Map<string, Buffer>();
    await liveFileProblems(posters, { checkedZips });
    await expect(liveFileProblems(posters, { checkedZips })).resolves.toEqual([]);
    expect(requested.filter((file) => file === posters.file)).toHaveLength(1);
  });
});

describe('assembleDemoSite', () => {
  const png = (fill: number): Buffer => Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, fill)]);
  const dark = png(1);
  const light = png(2);
  let root = '';

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'assemble-demo-'));
  });
  afterAll(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function writeDist(name: string, zip = Buffer.concat([dark, light]), darkStill = dark): string {
    const distDir = path.join(root, name);
    fs.mkdirSync(path.join(distDir, 'demo'), { recursive: true });
    fs.mkdirSync(path.join(distDir, 'demo-posters', 'scenes'), { recursive: true });
    fs.writeFileSync(path.join(distDir, 'demo', 'scenes.json'), JSON.stringify({ version: '0.76.0', frame: { width: 1600, height: 1000 }, scenes: [] }));
    fs.writeFileSync(path.join(distDir, 'demo-posters', 'scenes', 'board.rust.frame.png'), darkStill);
    fs.writeFileSync(path.join(distDir, 'demo-posters', 'scenes', 'board.clay.frame.png'), light);
    fs.writeFileSync(path.join(distDir, 'demo-posters-0.76.0.zip'), zip);
    return distDir;
  }

  it('serves the zip under its hash, names it in scenes.json, and takes the README images from the set', () => {
    const distDir = writeDist('whole');
    const { posters } = assembleDemoSite({ distDir, version: '0.76.0', revision: 2 });
    const served = fs.readFileSync(path.join(distDir, 'demo', ...posters.file.split('/')));
    expect(createHash('sha256').update(served).digest('hex')).toBe(posters.sha256);
    expect(posters.file).toBe(`posters/demo-posters-0.76.0-r2-${posters.sha256.slice(0, 12)}.zip`);
    const scenes = JSON.parse(fs.readFileSync(path.join(distDir, 'demo', 'scenes.json'), 'utf8'));
    expect(scenes).toEqual({ version: '0.76.0', revision: 2, posters, frame: { width: 1600, height: 1000 }, scenes: [] });
    expect(liveProblems(readLiveDemo(scenes), { version: '0.76.0', revision: 2 })).toEqual([]);
    expect(fs.readFileSync(path.join(distDir, 'demo', 'readme', 'board-dark.png')).equals(dark)).toBe(true);
    expect(fs.readFileSync(path.join(distDir, 'demo', 'readme', 'board-light.png')).equals(light)).toBe(true);
  });

  it('refuses another version, a second stamp, and a still that is not the zip\'s, writing nothing', () => {
    const distDir = writeDist('refused');
    expect(() => assembleDemoSite({ distDir, version: '0.77.0', revision: 0 })).toThrow(/the build is version 0\.76\.0/);
    expect(() => assembleDemoSite({ distDir: writeDist('mixed', light), version: '0.76.0', revision: 0 })).toThrow(/two shoots/);
    expect(fs.existsSync(path.join(root, 'mixed', 'demo', 'readme'))).toBe(false);
    assembleDemoSite({ distDir, version: '0.76.0', revision: 0 });
    expect(() => assembleDemoSite({ distDir, version: '0.76.0', revision: 1 })).toThrow(/already carries a revision/);
    expect(() => stampScenes({ version: '0.76.0', posters: null }, { revision: 1, posters: { file: '', sha256: '', bytes: 0 } })).toThrow(/stamped before/);
  });

  // The zip holds the same bytes, so only the PNG check can refuse it.
  it('refuses a README still that is not a PNG', () => {
    const notPng = Buffer.from('<html>not a picture</html>');
    const distDir = writeDist('not-png', Buffer.concat([notPng, light]), notPng);
    expect(() => assembleDemoSite({ distDir, version: '0.76.0', revision: 0 })).toThrow(/is not a PNG/);
  });

  it.each([
    ['a VERSION that is not x.y.z', 'v0.76.0', '1', /VERSION is 'v0\.76\.0', not x\.y\.z/],
    ['a blank REVISION, which would otherwise read as r0', '0.76.0', '', /REVISION is '', not a whole number/],
  ])('the command exits 1 for %s', { timeout: 60_000 }, (_label, version, revision, message) => {
    const distDir = writeDist(`command-${version}`);
    const result = runScript('assemble-demo-site.mjs', [distDir], { env: { VERSION: version, REVISION: revision } });
    expect(result.stdout).toMatch(message);
    expect(result.status).toBe(1);
    expect(JSON.parse(fs.readFileSync(path.join(distDir, 'demo', 'scenes.json'), 'utf8'))).not.toHaveProperty('revision');
  });
});

// dispatch-ref and assemble run these from a sparse checkout with no `npm ci`. A package import, or
// a file the sparse list lacks, fails every deploy at run time, after a release is already published.
describe('the scripts deploy-demo.yml runs without an install', () => {
  const workflow = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'deploy-demo.yml'), 'utf8').replace(/\r\n/g, '\n');

  function importClosure(entry: string, found = new Set<string>()): Set<string> {
    if (found.has(entry)) return found;
    found.add(entry);
    const source = fs.readFileSync(path.join(REPO_ROOT, entry), 'utf8');
    for (const match of source.matchAll(/(?:\bfrom\s+|\bimport\s*\(?\s*)'([^']+)'/g)) {
      const specifier = match[1];
      if (specifier.startsWith('.')) {
        importClosure(path.posix.join(path.posix.dirname(entry), specifier), found);
      } else {
        expect(builtinModules.includes(specifier.replace(/^node:/, '')), `${entry} imports ${specifier}, which is not a Node built-in`).toBe(true);
      }
    }
    return found;
  }

  it.each([
    ['dispatch-ref', ['scripts/verify-dispatch-ref.mjs', 'scripts/demo-refresh.mjs']],
    ['assemble', ['scripts/assemble-demo-site.mjs']],
    ['deploy', ['scripts/demo-refresh.mjs']],
  ])('%s checks out exactly what its scripts import, built-ins aside', (jobName, entries) => {
    const jobAt = workflow.indexOf(`\n  ${jobName}:\n`);
    expect(jobAt).toBeGreaterThan(-1);
    const sparse = /sparse-checkout: \|\n((?: {12}\S+\n)+)/.exec(workflow.slice(jobAt));
    const listed = (sparse?.[1] ?? '').split('\n').map((line) => line.trim()).filter(Boolean);
    const needed = new Set(entries.flatMap((entry) => [...importClosure(entry)]));
    expect(needed.size).toBeGreaterThan(entries.length);
    expect(listed.sort()).toEqual([...needed].sort());
    for (const entry of entries) expect(workflow.slice(jobAt)).toContain(`run: node ${entry}`);
  });
});
