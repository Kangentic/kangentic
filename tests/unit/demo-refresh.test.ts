/**
 * What decides whether a web demo deploy goes live (scripts/lib/demo-refresh.mjs), the git it reads
 * (scripts/demo-refresh.mjs, planFromClone), and the site it publishes
 * (scripts/assemble-demo-site.mjs). A wrong answer here publishes unreleased app changes, loses a
 * fix at the next release, or gives two demos one revision number, and every job would be green.
 *
 * Tier: Unit. Real git in a temp folder, no network.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { builtinModules } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import {
  cherryPickSources,
  classifyRef,
  findUnlanded,
  liveProblems,
  newestReleaseVersion,
  nextRevision,
  planDeploy,
  posterSiteFile,
  readLiveDemo,
  rollbackRevision,
  sortPaths,
  stampScenes,
} from '../../scripts/lib/demo-refresh.mjs';
import { listUnlanded, planFromClone } from '../../scripts/demo-refresh.mjs';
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

describe('planFromClone over real git', () => {
  let root = '';
  let origin = '';
  let clone = '';
  const commits = { release: '', fix: '', landed: '', unlanded: '' };

  const git = (cwd: string, ...args: string[]): string => execFileSync(
    'git',
    ['-c', 'user.name=Kangentic Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', '-c', 'core.autocrlf=false', ...args],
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

  beforeAll(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'demo-refresh-'));
    origin = path.join(root, 'origin');
    clone = path.join(root, 'clone');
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
    git(origin, 'checkout', '-q', 'main');
    git(root, 'clone', '-q', '--no-checkout', origin, clone);
  });

  afterAll(() => {
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  it('publishes a branch whose cherry-picks are on main', () => {
    expect(plan('demo/1.0.0', commits.landed)).toMatchObject({ accepted: true, version: '1.0.0', revision: 1, gate: 'required' });
  });

  it('takes the version from the commit, and an annotated tag peeled to its commit', () => {
    expect(plan('refs/tags/v1.0.0', commits.release)).toMatchObject({ accepted: true, version: '1.0.0', revision: 0 });
  });

  it('refuses a commit that is not the one the branch points at', () => {
    expect(plan('demo/1.0.0', commits.unlanded)).toMatchObject({ accepted: false });
  });

  it('names the commit that has not landed, and not the one that has', () => {
    const unlanded = listUnlanded(clone, '1.0.0', commits.unlanded);
    expect(unlanded.map((commit: { subject: string }) => commit.subject)).toEqual(['fix(demo): not on main yet']);
  });

  it('refuses a demo branch moved onto main, whose commits carry no cherry-pick line', () => {
    git(clone, 'update-ref', 'refs/remotes/origin/demo/1.0.0', commits.fix);
    const refused = plan('demo/1.0.0', commits.fix);
    git(clone, 'update-ref', 'refs/remotes/origin/demo/1.0.0', commits.landed);
    expect(refused.accepted).toBe(false);
    expect(refused.reason).toContain('feat: an app change');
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

  function writeDist(name: string, zip = Buffer.concat([dark, light])): string {
    const distDir = path.join(root, name);
    fs.mkdirSync(path.join(distDir, 'demo'), { recursive: true });
    fs.mkdirSync(path.join(distDir, 'demo-posters', 'scenes'), { recursive: true });
    fs.writeFileSync(path.join(distDir, 'demo', 'scenes.json'), JSON.stringify({ version: '0.76.0', frame: { width: 1600, height: 1000 }, scenes: [] }));
    fs.writeFileSync(path.join(distDir, 'demo-posters', 'scenes', 'board.rust.frame.png'), dark);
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
