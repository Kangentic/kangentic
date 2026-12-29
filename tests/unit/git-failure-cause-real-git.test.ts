/**
 * What a failed git command tells a report (Sentry DESKTOP-4A: `git:diffFiles`
 * failed and the event said only `Error`). Each refusal here is produced by
 * real git through the git client, so the phrase `gitFailureCause` matches is
 * git's own and not a guess at it.
 *
 * Two causes are pinned as text at the bottom. No test can produce `no_space`, which would mean
 * filling a disk. `launcher_failed` comes from Git for Windows' small launcher, not from git, so
 * its text was captured from a launcher with no real git beside it. `permission`
 * needs a folder git cannot write, which `chmod` makes on POSIX only, so that
 * case runs off Windows. The worktree causes have the same two limits
 * (worktree-failure-cause-real-git.test.ts).
 */
import { describe, it, expect, vi, beforeAll, afterAll, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { runGitCommand, runRemoteGitCommand } from '../../src/main/git/git-client';
import type { RemoteGitRunner } from '../../src/main/git/remote-git';
import { GitCommandError, gitFailureCause, gitOsReason, gitStderrKind, gitSubcommandOfArgs } from '../../src/main/git/git-command-error';

vi.setConfig({ testTimeout: 60_000 });

/** Two full hashes no repository here holds. */
const GONE = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';
const ALSO_GONE = 'feedfacefeedfacefeedfacefeedfacefeedface';

let workspace: string;
let repository: string;
let unbornRepository: string;
// git prints its refusals in the locale's language, and the phrases are English.
let previousLocale: string | undefined;

function run(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, windowsHide: true }).toString();
}

function initRepository(name: string): string {
  const directory = path.join(workspace, name);
  fs.mkdirSync(directory);
  // The files ref backend, so the ref lock below is a `.lock` file under refs/heads.
  run(directory, ['-c', 'init.defaultRefFormat=files', 'init', '-b', 'main']);
  run(directory, ['config', 'user.email', 'dev@example.com']);
  run(directory, ['config', 'user.name', 'Dev']);
  run(directory, ['config', 'commit.gpgsign', 'false']);
  return directory;
}

function commitReadme(directory: string): void {
  fs.writeFileSync(path.join(directory, 'README.md'), 'project\n');
  run(directory, ['add', '-A']);
  run(directory, ['commit', '-q', '-m', 'initial']);
}

/** The error the git client throws for `git <args>`, or a failure when git did not refuse. */
async function refusalOf(cwd: string, args: string[]): Promise<GitCommandError> {
  try {
    await runGitCommand(cwd, args);
  } catch (error) {
    expect(error).toBeInstanceOf(GitCommandError);
    return error as GitCommandError;
  }
  throw new Error(`git ${args.join(' ')} did not refuse`);
}

beforeAll(() => {
  // Set directly, not stubbed: the cases below unstub their own variables, and
  // the locale must hold for every one of them.
  previousLocale = process.env.LC_ALL;
  process.env.LC_ALL = 'C';
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-git-causes-')));
  repository = initRepository('acme-project');
  commitReadme(repository);
  unbornRepository = initRepository('acme-unborn');
});

afterAll(async () => {
  if (previousLocale === undefined) delete process.env.LC_ALL;
  else process.env.LC_ALL = previousLocale;
  await fs.promises.rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('a refusal from real git', () => {
  it('is a named error that keeps git\'s text for the callers that read it', async () => {
    const error = await refusalOf(unbornRepository, ['diff', '--name-status', 'HEAD']);

    expect(error.name).toBe('GitCommandError');
    expect(error.exitCode).toBe(128);
    expect(error.message).toContain("fatal: ambiguous argument 'HEAD'");
    // The exec's own rejection stays as the cause, and the throw site is the top
    // frame (git's message runs over several lines, so the frames start after it).
    expect(error.cause).toBeInstanceOf(Error);
    const firstFrame = error.stack?.split('\n').find((line) => /^\s+at /.test(line));
    expect(firstFrame).toContain('runGitCommand');
  });

  it.each<[string, () => string, string[]]>([
    ['a HEAD with no commit behind it', () => unbornRepository, ['diff', '--name-status', 'HEAD']],
    ['a branch that is gone, to diff', () => repository, ['diff', '--name-status', 'acme-missing']],
    ['a branch that is gone, to show', () => repository, ['show', 'acme-missing:README.md']],
    ['a branch that is gone, to rev-parse', () => repository, ['rev-parse', '--verify', 'acme-missing']],
    ['a branch that is gone, to merge-base', () => repository, ['merge-base', 'acme-missing', 'HEAD']],
    ['a commit that is gone, to merge-base', () => repository, ['merge-base', GONE, 'HEAD']],
  ])('names %s as a revision that names nothing', async (_label, directory, args) => {
    expect((await refusalOf(directory(), args)).gitCause).toBe('unknown_revision');
  });

  it.each<[string, string[]]>([
    ['a diff of two', ['diff', '--name-status', GONE, ALSO_GONE]],
    ['a diff against one', ['diff', '--stat=4096', GONE]],
    ['a show of one', ['show', GONE]],
  ])('names %s commits the repository no longer holds', async (_label, args) => {
    expect((await refusalOf(repository, args)).gitCause).toBe('missing_object');
  });

  // Sentry DESKTOP-6B: PR linking's ref read died on one broken remote ref. Its own
  // repository, so the broken ref cannot fail a later case's read of the shared one.
  it.each<[string, (headSha: string) => string[], RegExp]>([
    ['a points-at read', (headSha) => ['for-each-ref', '--format=%(refname)', `--points-at=${headSha}`, 'refs/remotes/'], /^fatal: malformed object at '/m],
    ['a peeled read', () => ['for-each-ref', '--format=%(*objectname)', 'refs/remotes/'], /^fatal: missing object [0-9a-f]+ for /m],
  ])('names a ref that names a missing object, to %s', async (label, args, gitLine) => {
    const brokenRefRepository = initRepository(`acme-broken-ref-${label.split(' ')[1]}`);
    commitReadme(brokenRefRepository);
    const headSha = run(brokenRefRepository, ['rev-parse', 'HEAD']).trim();
    // update-ref refuses to point a ref at an object that is not there.
    const ghostRef = path.join(brokenRefRepository, '.git', 'refs', 'remotes', 'origin', 'ghost');
    fs.mkdirSync(path.dirname(ghostRef), { recursive: true });
    fs.writeFileSync(ghostRef, `${GONE}\n`);

    const error = await refusalOf(brokenRefRepository, args(headSha));
    // Each of git's two lines for it is produced here, not only the cause.
    expect(error.stderr).toMatch(gitLine);
    expect(error.gitCause).toBe('broken_ref');
  });

  // Sentry DESKTOP-8P: a ref read and a diff that said only `other`. These are the lines real git
  // prints for them that nothing named. None is attributed to that issue.
  describe('a repository that is damaged', () => {
    const looseObject = (directory: string, sha: string): string => path.join(directory, '.git', 'objects', sha.slice(0, 2), sha.slice(2));
    const DIFF = ['diff', '--numstat', 'HEAD'];

    function damagedRepository(name: string): { directory: string; shaOf: (revision: string) => string } {
      const directory = initRepository(`acme-damaged-${name}`);
      commitReadme(directory);
      fs.writeFileSync(path.join(directory, 'README.md'), 'changed\n');
      return { directory, shaOf: (revision) => run(directory, ['rev-parse', revision]).trim() };
    }

    it.each<[string, string, string | null, RegExp]>([
      ['a commit whose file is not an object', 'HEAD', 'not zlib', /^fatal: loose object [0-9a-f]+ .*is corrupt/m],
      ['a commit whose file is empty', 'HEAD', '', /^error: object file .* is empty$/m],
      ['a tree that is gone', 'HEAD^{tree}', null, /^error: bad tree object HEAD$/m],
      ['a file that is gone', 'HEAD:README.md', null, /^fatal: unable to read [0-9a-f]+$/m],
    ])('names %s as an object it cannot read', async (label, revision, content, gitLine) => {
      const { directory, shaOf } = damagedRepository(label.replace(/ /g, '-'));
      const objectFile = looseObject(directory, shaOf(revision));
      fs.chmodSync(objectFile, 0o666);
      fs.rmSync(objectFile, { force: true });
      if (content !== null) fs.writeFileSync(objectFile, content);

      const error = await refusalOf(directory, DIFF);

      expect(error.stderr).toMatch(gitLine);
      expect(error.gitCause).toBe('unreadable_object');
    });

    it('names a subtree that is gone as an object it cannot read', async () => {
      const { directory, shaOf } = damagedRepository('subtree');
      const nestedFile = path.join(directory, 'sub', 'acme.txt');
      fs.mkdirSync(path.dirname(nestedFile));
      for (const content of ['one\n', 'two\n']) {
        fs.writeFileSync(nestedFile, content);
        run(directory, ['add', '-A']);
        run(directory, ['commit', '-q', '-m', content.trim()]);
      }
      const objectFile = looseObject(directory, shaOf('HEAD:sub'));
      fs.chmodSync(objectFile, 0o666);
      fs.rmSync(objectFile, { force: true });

      // Two commits, since a diff against the working tree never reads this tree.
      const error = await refusalOf(directory, ['diff', '--numstat', 'HEAD~1', 'HEAD']);

      expect(error.stderr).toMatch(/^fatal: unable to read tree \(?[0-9a-f]{40}/m);
      expect(error.gitCause).toBe('unreadable_object');
    });

    it('names a packed-refs line and a config line git cannot parse', async () => {
      const { directory } = damagedRepository('refs-and-config');
      const packedRefs = path.join(directory, '.git', 'packed-refs');
      fs.writeFileSync(packedRefs, 'garbage line\n');
      expect((await refusalOf(directory, ['for-each-ref'])).gitCause).toBe('corrupt_packed_refs');
      fs.rmSync(packedRefs, { force: true });

      fs.appendFileSync(path.join(directory, '.git', 'config'), '\n[broken\n');
      expect((await refusalOf(directory, ['for-each-ref'])).gitCause).toBe('bad_config');
    });
  });

  it('names a three-dot diff of two branches that share no commit', async () => {
    const unrelated = initRepository('acme-unrelated');
    commitReadme(unrelated);
    run(unrelated, ['checkout', '-q', '--orphan', 'other']);
    run(unrelated, ['commit', '-q', '-m', 'unrelated']);

    expect((await refusalOf(unrelated, ['diff', '--numstat', 'main...HEAD'])).gitCause).toBe('no_merge_base');
  });

  it('names a folder that is not a repository', async () => {
    const plainFolder = path.join(workspace, 'acme-plain');
    fs.mkdirSync(plainFolder);
    // Bounded at the workspace, so a repository above the temp folder cannot answer.
    vi.stubEnv('GIT_CEILING_DIRECTORIES', workspace);

    expect((await refusalOf(plainFolder, ['status', '--porcelain'])).gitCause).toBe('not_a_repository');
  });

  // Sentry DESKTOP-6V: outside a repository `git diff` does not print the fatal line.
  // It falls back to comparing two paths and prints that mode's usage, after a
  // warning, or after refusing an option only a repository diff takes, and exits 129.
  it.each<[string, string[], RegExp]>([
    ['a working-tree diff', ['diff', '--name-status'], /^warning: Not a git repository\. Use --no-index\b/m],
    ['a diff against a revision', ['diff', '--stat=4096', 'HEAD'], /^warning: Not a git repository\. Use --no-index\b/m],
    ['a staged diff', ['diff', '--cached', '--name-status'], /^error: unknown option `cached'/m],
  ])('names a folder that is not a repository from %s', async (label, args, firstLine) => {
    const plainFolder = path.join(workspace, `acme-plain-${label.split(' ')[1]}`);
    fs.mkdirSync(plainFolder);
    vi.stubEnv('GIT_CEILING_DIRECTORIES', workspace);

    const error = await refusalOf(plainFolder, args);

    expect(error.stderr).toMatch(firstLine);
    expect(error.stderr).toMatch(/^usage: git diff --no-index\b/m);
    expect(error.exitCode).toBe(129);
    expect(error.gitCause).toBe('not_a_repository');
  });

  // Read while probing for Sentry DESKTOP-5N, a churn read that died on a line the
  // classifier did not know. Not attributed to it: a removal deletes the file, and
  // only a write that stopped short leaves one like these.
  it.each<[string, string]>([
    ['empty', ''],
    ['cut short before its path', 'gitdir: '],
  ])('names a worktree whose .git file is %s', async (label, content) => {
    const worktree = path.join(workspace, `acme-gitfile-${label.split(' ')[0]}`);
    run(repository, ['worktree', 'add', '-q', '-b', `acme-gitfile-${label.split(' ')[0]}`, worktree]);
    const gitFile = path.join(worktree, '.git');
    // Windows marks the file hidden, which a plain overwrite refuses.
    fs.rmSync(gitFile, { force: true });
    fs.writeFileSync(gitFile, content);

    expect((await refusalOf(worktree, ['diff', '--stat=4096', 'HEAD'])).gitCause).toBe('broken_gitfile');
  });

  it('names a repository git reads as another user\'s', async () => {
    // git's own switch for this check, and no config that could list the folder as safe.
    const emptyConfig = path.join(workspace, 'empty-gitconfig');
    fs.writeFileSync(emptyConfig, '');
    vi.stubEnv('GIT_TEST_ASSUME_DIFFERENT_OWNER', '1');
    vi.stubEnv('GIT_CONFIG_GLOBAL', emptyConfig);
    vi.stubEnv('GIT_CONFIG_NOSYSTEM', '1');

    expect((await refusalOf(repository, ['status', '--porcelain'])).gitCause).toBe('dubious_ownership');
  });

  it('names a ref another git process holds the lock on', async () => {
    const lockFile = path.join(repository, '.git', 'refs', 'heads', 'acme-locked.lock');
    fs.writeFileSync(lockFile, '');
    try {
      // The line also says `Unable to create '...lock': File exists`, the index lock's words.
      expect((await refusalOf(repository, ['branch', 'acme-locked'])).gitCause).toBe('ref_lock');
    } finally {
      fs.rmSync(lockFile, { force: true });
    }
  });

  it('names an index another git process holds the lock on', async () => {
    const lockFile = path.join(repository, '.git', 'index.lock');
    fs.writeFileSync(path.join(repository, 'acme-new.txt'), 'x\n');
    fs.writeFileSync(lockFile, '');
    try {
      expect((await refusalOf(repository, ['add', 'acme-new.txt'])).gitCause).toBe('index_lock');
    } finally {
      fs.rmSync(lockFile, { force: true });
    }
  });

  it.each<[string, string]>([
    ['cut short', 'not an index'],
    ['overwritten', 'x'.repeat(200)],
  ])('names an index that was %s', async (label, content) => {
    const damaged = initRepository(`acme-index-${label.replace(' ', '-')}`);
    commitReadme(damaged);
    fs.writeFileSync(path.join(damaged, '.git', 'index'), content);

    expect((await refusalOf(damaged, ['status', '--porcelain'])).gitCause).toBe('corrupt_index');
  });

  // chmod denies only on POSIX, and never to root.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('names a folder git cannot write', async () => {
    const lockedRoot = path.join(workspace, 'acme-read-only');
    fs.mkdirSync(lockedRoot);
    fs.chmodSync(lockedRoot, 0o555);
    try {
      const error = await refusalOf(repository, ['worktree', 'add', '-b', 'acme-denied', path.join(lockedRoot, '1'), 'main']);
      expect(error.gitCause).toBe('permission');
    } finally {
      fs.chmodSync(lockedRoot, 0o755);
    }
  });
});

// Sentry DESKTOP-5N: a churn read's `git status` exited 128 on a line `gitFailureCause`
// did not know. Each way a linked worktree can stop reading is produced here with the
// churn read's exact arguments (`GitClient.status`), so the cause each one reads is
// git's, and a line that read `other` got a cause of its own.
describe('the churn read\'s git status in a linked worktree (Sentry DESKTOP-5N)', () => {
  const CHURN_STATUS = ['status', '--porcelain', '-b', '-u', '--null'];

  function linkedWorktree(name: string): { repository: string; worktree: string; adminFolder: string } {
    const owner = initRepository(`acme-5n-${name}`);
    commitReadme(owner);
    const worktree = path.join(workspace, `acme-5n-${name}-worktree`);
    run(owner, ['worktree', 'add', '-q', '-b', `acme-5n-${name}`, worktree]);
    const adminFolder = path.resolve(worktree, run(worktree, ['rev-parse', '--git-dir']).trim());
    // Bounded at the workspace, as the churn read bounds a worktree at its worktrees folder.
    vi.stubEnv('GIT_CEILING_DIRECTORIES', workspace);
    return { repository: owner, worktree, adminFolder };
  }

  async function churnRefusal(worktree: string): Promise<GitCommandError> {
    const error = await refusalOf(worktree, CHURN_STATUS);
    expect(error.exitCode).toBe(128);
    // The command that refused rides every report, whatever the cause.
    expect(error.gitSubcommand).toBe('status');
    return error;
  }

  /**
   * A `.git` file that points at nothing usable reads one of two ways, by git's version:
   * Windows git 2.51 says `not a git repository`, and CI's older git says `gitfile does not
   * point to a valid repository`. The second read `other` until it joined `broken_gitfile`.
   */
  function expectUnusableGitfileCause(error: GitCommandError): void {
    const newerWording = /^fatal: not a git repository: /m.test(error.stderr);
    const olderWording = /^fatal: gitfile does not point to a valid repository: /m.test(error.stderr);
    expect(newerWording || olderWording, error.stderr).toBe(true);
    expect(error.gitCause).toBe(newerWording ? 'not_a_repository' : 'broken_gitfile');
  }

  it('reads a worktree whose admin folder is gone as a repository git cannot find', async () => {
    const { worktree, adminFolder } = linkedWorktree('admin-gone');
    fs.rmSync(adminFolder, { recursive: true, force: true });

    expectUnusableGitfileCause(await churnRefusal(worktree));
  });

  it('reads a .git file that names a folder holding no repository as one git cannot find', async () => {
    const { worktree } = linkedWorktree('gitfile-elsewhere');
    const plainFolder = path.join(workspace, 'acme-5n-plain');
    fs.mkdirSync(plainFolder);
    const gitFile = path.join(worktree, '.git');
    fs.rmSync(gitFile, { force: true });
    fs.writeFileSync(gitFile, `gitdir: ${plainFolder}\n`);

    expectUnusableGitfileCause(await churnRefusal(worktree));
  });

  // The older wording, pinned on every git: the line is the exact text the CI git printed.
  it('names the older git wording for a gitfile that points at nothing usable', () => {
    const olderLine = 'fatal: gitfile does not point to a valid repository: /tmp/acme/worktree/.git\n';
    expect(gitFailureCause(olderLine)).toBe('broken_gitfile');
  });

  it('reads an index a newer git wrote, with a required extension this git does not know, as a corrupt index', async () => {
    const { worktree, adminFolder } = linkedWorktree('index-extension');
    // A lowercase signature marks an extension git must understand to read the index.
    const indexPath = path.join(adminFolder, 'index');
    const index = fs.readFileSync(indexPath);
    const extensionData = Buffer.from('acme');
    const extensionHeader = Buffer.alloc(8);
    extensionHeader.write('kgtx', 0, 'ascii');
    extensionHeader.writeUInt32BE(extensionData.length, 4);
    const body = Buffer.concat([index.subarray(0, index.length - 20), extensionHeader, extensionData]);
    fs.writeFileSync(indexPath, Buffer.concat([body, crypto.createHash('sha1').update(body).digest()]));

    const error = await churnRefusal(worktree);
    expect(error.stderr).toMatch(/^error: index uses kgtx extension, which we do not understand$/m);
    expect(error.gitCause).toBe('corrupt_index');
  });

  it('is not refused for an index entry whose object is gone, which status never reads', async () => {
    const { repository: owner, worktree } = linkedWorktree('missing-blob');
    fs.writeFileSync(path.join(worktree, 'acme.txt'), 'staged text\n');
    run(worktree, ['add', 'acme.txt']);
    const blob = run(worktree, ['rev-parse', ':acme.txt']).trim();
    fs.rmSync(path.join(owner, '.git', 'objects', blob.slice(0, 2), blob.slice(2)), { force: true });
    fs.writeFileSync(path.join(worktree, 'acme.txt'), 'changed text, longer\n');

    await expect(runGitCommand(worktree, CHURN_STATUS)).resolves.toContain('acme.txt');
  });

  it.each<[string, (owner: string) => void, RegExp]>([
    ['an extension this git does not know', (owner) => {
      run(owner, ['config', 'core.repositoryformatversion', '1']);
      run(owner, ['config', 'extensions.acmeFuture', 'true']);
    }, /^fatal: unknown repository extension found:$/m],
    // The version goes last in both of these: once git cannot read the repository,
    // it refuses its own config writes too.
    ['two extensions this git does not know', (owner) => {
      run(owner, ['config', 'extensions.acmeFuture', 'true']);
      run(owner, ['config', 'extensions.acmeLater', 'true']);
      run(owner, ['config', 'core.repositoryformatversion', '1']);
    }, /^fatal: unknown repository extensions found:$/m],
    ['a format version past this git\'s', (owner) => {
      run(owner, ['config', 'core.repositoryformatversion', '2']);
    }, /^fatal: Expected git repo version <= 1, found 2$/m],
  ])('names a repository with %s as a newer git\'s', async (label, change, gitLine) => {
    const { repository: owner, worktree } = linkedWorktree(`format-${label.split(' ')[0]}-${label.length}`);
    change(owner);

    const error = await churnRefusal(worktree);
    expect(error.stderr).toMatch(gitLine);
    expect(error.gitCause).toBe('newer_repository_format');
  });
});

describe('the subcommand a report names', () => {
  it.each<[string, string[] | undefined, string]>([
    ['the first word', ['status', '--porcelain'], 'status'],
    ['past the global options and their values', ['-c', 'core.quotepath=off', '-C', '/mock/acme', '--no-optional-locks', 'diff', '--stat'], 'diff'],
    ['a hyphenated command', ['merge-base', 'main', 'HEAD'], 'merge-base'],
    ['a command not on the list', ['bisect', 'start'], 'other'],
    ['a revision where a command would be', ['acme-branch'], 'other'],
    ['no arguments', [], 'unknown'],
    ['only global options', ['-C', '/mock/acme'], 'unknown'],
    ['a failure built without its arguments', undefined, 'unknown'],
  ])('reads %s', (_label, args, subcommand) => {
    expect(gitSubcommandOfArgs(args)).toBe(subcommand);
    expect(new GitCommandError({ stdout: '', stderr: 'fatal: x\n', exitCode: 128, args }).gitSubcommand).toBe(subcommand);
  });

  it('rides a host\'s refusal too', async () => {
    const runner: RemoteGitRunner = {
      run: async () => ({ code: 128, stdout: Buffer.from(''), stderr: 'fatal: unknown repository extension found:\n\tacmefuture\n' }),
      readObject: async () => { throw new Error('unused'); },
      readWorkingFile: async () => { throw new Error('unused'); },
      countUntracked: async () => { throw new Error('unused'); },
      fingerprint: async () => { throw new Error('unused'); },
    };
    const error = await runRemoteGitCommand(runner, ['status', '--porcelain']).catch((rejection: unknown) => rejection);
    expect(error).toMatchObject({ gitSubcommand: 'status', gitCause: 'newer_repository_format' });
  });
});

describe('a refusal from a host\'s git', () => {
  function runnerAnswering(code: number, stdout: string, stderr: string): RemoteGitRunner {
    const unused = async (): Promise<never> => { throw new Error('not used by a git run'); };
    return {
      run: async () => ({ code, stdout: Buffer.from(stdout, 'utf8'), stderr }),
      readObject: unused,
      readWorkingFile: unused,
      countUntracked: unused,
      fingerprint: unused,
    };
  }

  it('is a GitCommandError with the cause, exit code and git\'s text', async () => {
    const stderr = `fatal: bad object ${GONE}\n`;
    const runner = runnerAnswering(128, 'partial output\n', stderr);

    const error = await runRemoteGitCommand(runner, ['show', GONE]).then(
      () => { throw new Error('the host\'s refusal did not reject'); },
      (rejection: unknown) => rejection,
    );

    expect(error).toBeInstanceOf(GitCommandError);
    const refusal = error as GitCommandError;
    expect(refusal.gitCause).toBe('missing_object');
    expect(refusal.exitCode).toBe(128);
    expect(refusal.message).toBe(`partial output\n${stderr}`);
  });

  it('resolves with stdout when git exits non-zero and wrote nothing to stderr', async () => {
    const runner = runnerAnswering(1, 'acme-output\n', '');

    await expect(runRemoteGitCommand(runner, ['diff', '--quiet'])).resolves.toBe('acme-output\n');
  });
});

describe('git text no run here can produce', () => {
  it('pins the full disk on the OS text git passes on, since no test can fill a disk', () => {
    expect(gitFailureCause("error: unable to write file README.md: No space left on device\nfatal: Could not reset index file to revision 'HEAD'.\n")).toBe('no_space');
  });

  // Sentry DESKTOP-67 and 6B. The English text, its blank line and the exit code are what
  // `cmd\git.exe` of Git for Windows 2.51.0 printed when run with no real git beside it. Windows
  // writes the words after the colon, in its own language.
  it.each([
    ['an English', 'The system cannot find the path specified.'],
    ['a translated', 'Das System kann den angegebenen Pfad nicht finden.'],
  ])('names a git launcher that could not start the real git, with %s ending', (_label, ending) => {
    const error = new GitCommandError({ stdout: '', stderr: `error launching git: ${ending}\r\n\r\n`, exitCode: 1, args: ['branch', '-r'] });
    expect(error).toMatchObject({ gitCause: 'launcher_failed', osReason: 'other', exitCode: 1, gitSubcommand: 'branch' });
  });

  it('does not read the launcher\'s words from the middle of a line', () => {
    expect(gitFailureCause("fatal: couldn't find remote ref error launching git: acme\n")).toBe('other');
  });

  it('reads a failed smudge filter and an unstorable name ahead of anything a filter printed', () => {
    const filterWords = "fatal: not a git repository (or any of the parent directories): .git\nerror: open x: Permission denied\nNo space left on device\n";
    expect(gitFailureCause(`${filterWords}error: external filter 'x' failed 1\nfatal: a.bin: smudge filter lfs failed\n`)).toBe('smudge_filter');
    expect(gitFailureCause("error: invalid path 'aux.txt'\nfatal: Could not reset index file to revision 'HEAD'.\n")).toBe('invalid_path');
    // Only git's own whole line counts, never the words in the middle of one.
    expect(gitFailureCause('hint: the smudge filter lfs failed\nhint: invalid path here\n')).toBe('other');
  });

  it('reads other for a refusal it has no phrase for, and for a git that prints another language', () => {
    expect(gitFailureCause('fatal: refusing to merge unrelated histories\n')).toBe('other');
    expect(gitFailureCause("fatal: argument 'HEAD' ambigu : revision inconnue ou chemin inexistant.\n")).toBe('other');
    expect(gitFailureCause('')).toBe('other');
  });

  it('reads permission from git\'s own line, the Windows file-lock shape included', () => {
    expect(gitFailureCause("error: unable to unlink old '.git/objects/pack/pack-1a2b3c.idx': Permission denied\n")).toBe('permission');
    const couldNotCreate = "fatal: could not create leading directories of '/tmp/acme/.git': Permission denied\n";
    expect(gitFailureCause(couldNotCreate)).toBe('permission');
    expect(gitFailureCause(`Preparing worktree (new branch 'acme')\n${couldNotCreate}`)).toBe('permission');
    expect(gitFailureCause(`Preparing worktree (new branch 'acme')\n${couldNotCreate}`.replace(/\n/g, '\r\n'))).toBe('permission');
  });

  it('does not read permission from ssh\'s refused login or a warning about a file git skipped', () => {
    expect(gitFailureCause('git@example.com: Permission denied (publickey).\nfatal: Could not read from remote repository.\n')).toBe('other');
    expect(gitFailureCause('dev@example.com: Permission denied, please try again.\n')).toBe('other');
    expect(gitFailureCause("warning: unable to access '/home/dev/.config/git/attributes': Permission denied\nfatal: refusing to merge unrelated histories\n")).toBe('other');
  });

  it('reads what git wrote to stderr, never what it printed first', () => {
    // A failed `show` can print a file's text before it fails, and a file may say anything.
    const error = new GitCommandError({ stdout: 'log: Permission denied\n', stderr: 'fatal: refusing to merge unrelated histories\n', exitCode: 128 });

    expect(error.gitCause).toBe('other');
    expect(error.message).toBe('log: Permission denied\nfatal: refusing to merge unrelated histories\n');
  });
});

describe('the kind of text git wrote', () => {
  it.each<[string, string, string]>([
    ['nothing but white space', '\r\n \n', 'empty'],
    ['a fatal line nothing here names', "Preparing worktree (new branch 'acme')\r\nfatal: refusing to merge unrelated histories\r\n", 'fatal_line'],
    ['a fatal line after error lines', 'error: acme\nfatal: acme\n', 'fatal_line'],
    ['an error line alone', 'error: acme\n', 'error_line'],
    ['another program in git\'s place', 'xcrun: acme\n', 'other_text'],
    ['the word in the middle of a line', 'hint: fatal: acme\n', 'other_text'],
  ])('reads %s', (_label, stderr, kind) => {
    expect(gitStderrKind(stderr)).toBe(kind);
    expect(new GitCommandError({ stdout: 'fatal: acme\n', stderr, exitCode: 128 }).stderrKind).toBe(kind);
  });
});

// Sentry DESKTOP-4N: a Windows `git worktree add` failed with nothing to say why.
// The OS's words at the end of git's own line say it without any path.
describe('the OS reason on git\'s own lines', () => {
  it.each([
    ["error: unable to create file src/acme/billing-export-report.ts: Filename too long", 'filename_too_long'],
    ["error: unable to create file src/acme/billing-export-report.ts: File name too long", 'filename_too_long'],
    ["fatal: could not create leading directories of '/tmp/acme/.git': No such file or directory", 'no_such_file'],
    ["fatal: could not create leading directories of '/tmp/acme/.git': Not a directory", 'not_a_directory'],
    ["error: unable to unlink old 'acme.txt': Is a directory", 'is_a_directory'],
    ["fatal: could not create directory '/tmp/acme': File exists", 'file_exists'],
    ["error: unable to remove '/tmp/acme': Directory not empty", 'directory_not_empty'],
    ["error: unable to create file acme:billing.txt: Invalid argument", 'invalid_argument'],
    ["fatal: could not create work tree dir '/mnt/acme': Read-only file system", 'read_only'],
    ["error: unable to unlink old 'acme.dll': Device or resource busy", 'busy'],
    ["fatal: could not open '/tmp/acme/.git/HEAD': Too many open files", 'too_many_open_files'],
    ["error: unable to read sha1 file of acme.txt: Input/output error", 'io_error'],
  ])('reads %s', (line, reason) => {
    expect(gitOsReason(`${line}\n`)).toBe(reason);
  });

  it('reads the refused file\'s error: line ahead of the fatal: summary after it', () => {
    const stderr = "Preparing worktree (new branch 'acme')\r\nerror: unable to create file src/acme.ts: Filename too long\r\nfatal: Could not reset index file to revision 'HEAD'.\r\n";
    expect(gitOsReason(stderr)).toBe('filename_too_long');
  });

  it('reads other for a line with no OS reason, a git in another language, or nothing', () => {
    expect(gitOsReason("fatal: invalid reference: origin/acme\n")).toBe('other');
    expect(gitOsReason("fatal: impossible de créer le fichier 'acme': Nom de fichier trop long\n")).toBe('other');
    expect(gitOsReason('warning: could not open directory \'acme/\': Not a directory\n')).toBe('other');
    expect(gitOsReason('')).toBe('other');
  });

  it('is read from stderr, never from what git printed first', () => {
    const error = new GitCommandError({ stdout: 'error: acme: Filename too long\n', stderr: 'fatal: refusing to merge unrelated histories\n', exitCode: 128 });
    expect(error.osReason).toBe('other');
  });
});
