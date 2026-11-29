import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveDispatchRef } from '../../scripts/verify-dispatch-ref.mjs';

// The guard in front of every checkout of a workflow_dispatch `ref` input (app-nap-probe.yml and
// deploy-demo.yml). Its one property is that a fork's code never gets built in a run with main's
// cache scope, and nothing else would notice it gone: CodeQL flags the guarded step either way,
// because it credits no guard on a dispatch run.
//
// The fixture is a real origin with a branch, a feature branch, an annotated tag, and a commit only
// `refs/pull/1/head` reaches (a fork's pull request), cloned the way actions/checkout clones with
// fetch-depth: 0: every branch under refs/remotes/origin and every tag, never refs/pull.
//
// Tier: Unit. Real git, the same on Windows, macOS and Linux.

let fixtureRoot = '';
let cloneDirectory = '';
const commits = { first: '', second: '', feature: '', pullOnly: '', fetchedPullOnly: '' };

function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    ['-c', 'user.name=Kangentic Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'tag.gpgsign=false', ...args],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  ).trim();
}

function commitFile(cwd: string, fileName: string, message: string): string {
  fs.writeFileSync(path.join(cwd, fileName), `${message}\n`);
  git(cwd, ['add', fileName]);
  git(cwd, ['commit', '-q', '-m', message]);
  return git(cwd, ['rev-parse', 'HEAD']);
}

beforeAll(() => {
  fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-dispatch-ref-'));
  const originDirectory = path.join(fixtureRoot, 'origin');
  fs.mkdirSync(originDirectory);
  git(originDirectory, ['init', '-q', '-b', 'main']);
  commits.first = commitFile(originDirectory, 'a.txt', 'first');
  git(originDirectory, ['tag', '-a', 'v1.0.0', '-m', 'Release v1.0.0']);
  commits.second = commitFile(originDirectory, 'b.txt', 'second');
  git(originDirectory, ['checkout', '-q', '-b', 'feature/probe']);
  commits.feature = commitFile(originDirectory, 'c.txt', 'feature');
  git(originDirectory, ['checkout', '-q', '--detach', commits.second]);
  commits.pullOnly = commitFile(originDirectory, 'd.txt', 'from a fork');
  git(originDirectory, ['update-ref', 'refs/pull/1/head', commits.pullOnly]);
  git(originDirectory, ['checkout', '-q', '--detach', commits.second]);
  commits.fetchedPullOnly = commitFile(originDirectory, 'e.txt', 'another fork commit');
  git(originDirectory, ['update-ref', 'refs/pull/2/head', commits.fetchedPullOnly]);
  git(originDirectory, ['checkout', '-q', 'main']);

  cloneDirectory = path.join(fixtureRoot, 'clone');
  // --no-local: a plain local clone copies the whole object store, fork commits included, where a
  // fetch over a transport (what actions/checkout does) brings only what the branches and tags reach.
  git(fixtureRoot, ['clone', '-q', '--no-local', '--no-checkout', originDirectory, cloneDirectory]);
  // A fork commit that is in the object store without being on any branch or tag, as when someone
  // fetched a pull ref by hand. Only the reachability check stands between it and the build.
  git(cloneDirectory, ['fetch', '-q', 'origin', 'refs/pull/2/head:refs/pull/2/head']);
});

afterAll(() => {
  if (fixtureRoot) fs.rmSync(fixtureRoot, { recursive: true, force: true });
});

function resolve(ref: string) {
  return resolveDispatchRef({ ref, gitDirectory: cloneDirectory });
}

describe('resolveDispatchRef accepts this repository\'s own code', () => {
  it.each([
    ['a branch name', 'main', () => commits.second, /branch main/],
    ['a full branch ref', 'refs/heads/main', () => commits.second, /branch main/],
    ['a branch name with a slash', 'feature/probe', () => commits.feature, /branch feature\/probe/],
    ['an annotated tag, peeled to its commit', 'v1.0.0', () => commits.first, /tag v1\.0\.0/],
    ['a full tag ref (what release.yml passes)', 'refs/tags/v1.0.0', () => commits.first, /tag v1\.0\.0/],
  ])('%s', (_label, ref, expectedSha, reason) => {
    const resolution = resolve(ref);
    expect(resolution).toMatchObject({ accepted: true, sha: expectedSha() });
    expect(resolution.reason).toMatch(reason);
  });

  it('an older commit on main, full and abbreviated (the probe\'s "before" run)', () => {
    for (const ref of [commits.first, commits.first.slice(0, 10)]) {
      const resolution = resolve(ref);
      expect(resolution).toMatchObject({ accepted: true, sha: commits.first });
      expect(resolution.reason).toMatch(/reachable from refs\/(remotes\/origin|tags)\//);
    }
  });

  it('a commit only a feature branch reaches', () => {
    expect(resolve(commits.feature)).toMatchObject({ accepted: true, sha: commits.feature });
  });
});

describe('resolveDispatchRef refuses anything else', () => {
  it.each([
    ['a fork pull request ref', 'refs/pull/1/head', /outside refs\/heads and refs\/tags/],
    ['a fork commit the clone never fetched', 'PULL_ONLY', /no commit on a branch or tag/],
    ['a fork commit in the object store that no branch or tag reaches', 'FETCHED_PULL_ONLY', /no branch or tag of this repository reaches/],
    ['a value git would read as an option', '--upload-pack=touch-owned', /starts with a dash/],
    ['a value with whitespace', 'main ', /whitespace/],
    ['an empty value', '', /is empty/],
    ['an unknown name', 'no-such-branch', /no branch, tag or commit/],
    ['revision syntax on a branch', 'main~1', /no branch, tag or commit/],
    ['a full branch ref that does not exist', 'refs/heads/no-such-branch', /not a branch/],
    ['a tag ref that does not exist', 'refs/tags/v9.9.9', /not a tag/],
  ])('%s', (_label, rawRef, reason) => {
    const ref = rawRef === 'PULL_ONLY' ? commits.pullOnly : rawRef === 'FETCHED_PULL_ONLY' ? commits.fetchedPullOnly : rawRef;
    const resolution = resolve(ref);
    expect(resolution.accepted).toBe(false);
    expect(resolution.reason).toMatch(reason);
    expect(resolution.reason).toContain('Dispatch with a branch or tag of this repository');
  });

  it('really has the fetched fork commit in the clone, so the reachability case tests reachability', () => {
    expect(git(cloneDirectory, ['cat-file', '-t', commits.fetchedPullOnly])).toBe('commit');
    expect(() => git(cloneDirectory, ['cat-file', '-t', commits.pullOnly])).toThrow();
  });
});
