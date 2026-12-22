/**
 * readRefsPointingAtSha against real git (Sentry DESKTOP-6B, issue #1022). A ref
 * that names an object the repository does not hold used to fail the whole
 * read: `for-each-ref --points-at` parses every listed ref's object, prints
 * `fatal: malformed object at '<ref>'` and exits 128. The read then answered no
 * branches, so PR linking's remote-tip tier never ran for any task in that
 * repository, and a PR pushed under a team-convention branch name never linked.
 *
 * Each case writes the broken ref straight into the files ref store, since
 * `update-ref` refuses to point a ref at an object that is not there. The mock
 * tier (`worktree-head.test.ts`) owns the parsing cases. This file proves what
 * only real git can: which reads survive a broken ref, that an annotated
 * base tag is still read through to its commit, that an abbreviated sha resolves
 * (and that one naming no commit answers empty without a report), and that a
 * remote HEAD symref at the sha signals a base tip.
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isAncestorInCheckout, readRefsPointingAtSha } from '../../src/main/git/worktree-head';
import { gitWorktreeReporter } from '../../src/main/git/git-worktree-report';
import type { GitCommandError } from '../../src/main/git/git-command-error';

vi.setConfig({ testTimeout: 60_000 });

/** A full hash no repository here holds. */
const GONE = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';

let workspace: string;
let repositoryCount = 0;
// git prints its refusals in the locale's language. Set for the read under test too.
let previousLocale: string | undefined;

function run(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, windowsHide: true }).toString().trim();
}

/** A repository on the files ref backend with one commit, and that commit's sha. */
function repositoryWithOneCommit(): { directory: string; headSha: string } {
  repositoryCount += 1;
  const directory = path.join(workspace, `acme-refs-${repositoryCount}`);
  fs.mkdirSync(directory);
  // The files ref backend, so a broken ref can be written as a loose file.
  run(directory, ['-c', 'init.defaultRefFormat=files', 'init', '-b', 'main']);
  run(directory, ['config', 'user.email', 'dev@example.com']);
  run(directory, ['config', 'user.name', 'Dev']);
  run(directory, ['config', 'commit.gpgsign', 'false']);
  run(directory, ['config', 'tag.gpgsign', 'false']);
  run(directory, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(directory, 'README.md'), 'project\n');
  run(directory, ['add', '-A']);
  run(directory, ['commit', '-q', '-m', 'initial']);
  return { directory, headSha: run(directory, ['rev-parse', 'HEAD']) };
}

/** Write `refName` as a loose ref naming GONE. */
function writeLooseBrokenRef(directory: string, refName: string): void {
  const refFile = path.join(directory, '.git', ...refName.split('/'));
  fs.mkdirSync(path.dirname(refFile), { recursive: true });
  fs.writeFileSync(refFile, `${GONE}\n`);
}

/** Write `refName` as a packed ref naming GONE. */
function writePackedBrokenRef(directory: string, refName: string): void {
  const packedRefs = path.join(directory, '.git', 'packed-refs');
  const existing = fs.existsSync(packedRefs) ? fs.readFileSync(packedRefs, 'utf8') : '# pack-refs with: peeled fully-peeled sorted \n';
  fs.writeFileSync(packedRefs, `${existing}${GONE} ${refName}\n`);
}

beforeAll(() => {
  previousLocale = process.env.LC_ALL;
  process.env.LC_ALL = 'C';
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-refs-at-sha-')));
});

afterAll(async () => {
  if (previousLocale === undefined) delete process.env.LC_ALL;
  else process.env.LC_ALL = previousLocale;
  await fs.promises.rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('readRefsPointingAtSha in a repository with a broken ref', () => {
  it.each<[string, (directory: string, refName: string) => void]>([
    ['loose', writeLooseBrokenRef],
    ['packed', writePackedBrokenRef],
  ])('still names the remote branch at the sha beside a %s remote ref that names a missing object', async (_label, writeBrokenRef) => {
    const report = vi.spyOn(gitWorktreeReporter, 'report');
    const { directory, headSha } = repositoryWithOneCommit();
    run(directory, ['update-ref', 'refs/remotes/origin/team-branch', 'HEAD']);
    writeBrokenRef(directory, 'refs/remotes/origin/ghost');

    const result = await readRefsPointingAtSha(directory, headSha, 'develop');

    expect(result).toEqual({ remoteBranches: ['team-branch'], pointsAtBaseTip: false });
    expect(report).not.toHaveBeenCalled();
  });

  it.each<[string, string[]]>([
    ['a lightweight', ['tag', 'v1']],
    ['an annotated', ['tag', '-a', '-m', 'release', 'v1']],
  ])('still reads %s base tag at the sha beside an unrelated broken tag', async (_label, tagArgs) => {
    const report = vi.spyOn(gitWorktreeReporter, 'report');
    const { directory, headSha } = repositoryWithOneCommit();
    run(directory, ['update-ref', 'refs/remotes/origin/release/1', 'HEAD']);
    run(directory, tagArgs);
    writeLooseBrokenRef(directory, 'refs/tags/acme-broken');

    const result = await readRefsPointingAtSha(directory, headSha, 'v1');

    expect(result).toEqual({ remoteBranches: ['release/1'], pointsAtBaseTip: true });
    expect(report).not.toHaveBeenCalled();
  });

  it('answers the empty pair and reports broken_ref when the base\'s own tag is broken', async () => {
    // The branch read works here and the tag read dies, so the branches it found
    // must not come back beside a base signal nobody could check.
    const report = vi.spyOn(gitWorktreeReporter, 'report');
    const { directory, headSha } = repositoryWithOneCommit();
    run(directory, ['update-ref', 'refs/remotes/origin/release/1', 'HEAD']);
    writeLooseBrokenRef(directory, 'refs/tags/v1');

    const result = await readRefsPointingAtSha(directory, headSha, 'v1');

    expect(result).toEqual({ remoteBranches: [], pointsAtBaseTip: false });
    expect(report).toHaveBeenCalledTimes(1);
    const [reportedError, reportOptions] = report.mock.calls[0];
    expect(reportOptions).toEqual({ tags: { stage: 'refs_read' }, level: 'warning' });
    expect((reportedError as GitCommandError).gitCause).toBe('broken_ref');
  });
});

describe('readRefsPointingAtSha through the real git client', () => {
  it('resolves an abbreviated sha and names the remote branch at it', async () => {
    const report = vi.spyOn(gitWorktreeReporter, 'report');
    const { directory, headSha } = repositoryWithOneCommit();
    run(directory, ['update-ref', 'refs/remotes/origin/team-branch', 'HEAD']);

    const result = await readRefsPointingAtSha(directory, headSha.slice(0, 7), 'develop');

    expect(result).toEqual({ remoteBranches: ['team-branch'], pointsAtBaseTip: false });
    expect(report).not.toHaveBeenCalled();
  });

  it('answers empty without reporting for an abbreviated sha that names no commit', async () => {
    // `rev-parse --verify --quiet` exits non-zero with no stderr, which the client
    // must read as an empty answer rather than a failure to report.
    const report = vi.spyOn(gitWorktreeReporter, 'report');
    const { directory, headSha } = repositoryWithOneCommit();
    run(directory, ['update-ref', 'refs/remotes/origin/team-branch', 'HEAD']);
    const absentAbbreviation = 'deadbee';
    expect(headSha.startsWith(absentAbbreviation)).toBe(false);

    const result = await readRefsPointingAtSha(directory, absentAbbreviation, 'develop');

    expect(result).toEqual({ remoteBranches: [], pointsAtBaseTip: false });
    expect(report).not.toHaveBeenCalled();
  });

  it('treats a remote HEAD symref at the sha as a base tip and never as a branch', async () => {
    // for-each-ref prints a symref's TARGET object name, so the HEAD line matches
    // the sha and must set the bail signal even though the base names no ref.
    const report = vi.spyOn(gitWorktreeReporter, 'report');
    const { directory, headSha } = repositoryWithOneCommit();
    run(directory, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    run(directory, ['update-ref', 'refs/remotes/origin/team-branch', 'HEAD']);
    run(directory, ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main']);

    const result = await readRefsPointingAtSha(directory, headSha, 'develop');

    expect(result).toEqual({ remoteBranches: ['main', 'team-branch'], pointsAtBaseTip: true });
    expect(result.remoteBranches).not.toContain('HEAD');
    expect(report).not.toHaveBeenCalled();
  });
});

describe('isAncestorInCheckout through real git', () => {
  function commitOn(directory: string, message: string): string {
    fs.writeFileSync(path.join(directory, `${message.replace(/\W+/g, '-')}.txt`), `${message}\n`);
    run(directory, ['add', '-A']);
    run(directory, ['commit', '-q', '-m', message]);
    return run(directory, ['rev-parse', 'HEAD']);
  }

  it('is true for a commit that is an ancestor of the other, and false the other way round', async () => {
    const { directory, headSha: base } = repositoryWithOneCommit();
    const tip = commitOn(directory, 'second');

    expect(await isAncestorInCheckout(directory, base, tip)).toBe(true);
    expect(await isAncestorInCheckout(directory, tip, base)).toBe(false);
  });

  it('is true for a commit and itself', async () => {
    const { directory, headSha } = repositoryWithOneCommit();
    expect(await isAncestorInCheckout(directory, headSha, headSha)).toBe(true);
  });

  it('is false for two diverged branches', async () => {
    const { directory } = repositoryWithOneCommit();
    run(directory, ['checkout', '-q', '-b', 'left']);
    const left = commitOn(directory, 'left work');
    run(directory, ['checkout', '-q', 'main']);
    run(directory, ['checkout', '-q', '-b', 'right']);
    const right = commitOn(directory, 'right work');

    expect(await isAncestorInCheckout(directory, left, right)).toBe(false);
    expect(await isAncestorInCheckout(directory, right, left)).toBe(false);
  });

  it('is false for two root commits with no common ancestor', async () => {
    const { directory, headSha: firstRoot } = repositoryWithOneCommit();
    run(directory, ['checkout', '-q', '--orphan', 'unrelated']);
    run(directory, ['rm', '-rf', '-q', '.']);
    const secondRoot = commitOn(directory, 'unrelated root');

    expect(await isAncestorInCheckout(directory, firstRoot, secondRoot)).toBe(false);
    expect(await isAncestorInCheckout(directory, secondRoot, firstRoot)).toBe(false);
  });

  it('is false for an abbreviated sha, without asking git', async () => {
    const { directory, headSha: base } = repositoryWithOneCommit();
    const tip = commitOn(directory, 'second');

    expect(await isAncestorInCheckout(directory, base.slice(0, 7), tip)).toBe(false);
    expect(await isAncestorInCheckout(directory, base, tip.slice(0, 7))).toBe(false);
  });

  it('is false for a full sha the repository does not hold', async () => {
    const { directory, headSha } = repositoryWithOneCommit();
    expect(await isAncestorInCheckout(directory, GONE, headSha)).toBe(false);
  });

  it('is false for a folder that does not exist', async () => {
    const { headSha } = repositoryWithOneCommit();
    expect(await isAncestorInCheckout(path.join(workspace, 'no-such-folder'), headSha, headSha)).toBe(false);
  });
});
