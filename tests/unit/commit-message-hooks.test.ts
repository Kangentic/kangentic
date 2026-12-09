/**
 * Pins the two husky hooks that stop a leftover `.kangentic/COMMIT_MSG.tmp` from committing under
 * the previous commit's message. Why they exist: the Commit Conventions section of
 * docs/releases/deployment.md.
 *
 * - `.husky/post-commit` deletes the message file after every commit.
 * - `.husky/commit-msg` refuses a message identical to HEAD's, except for an amend (it keeps HEAD's
 *   author date, which git exports to the hook), a merge, and a cherry-pick finished with
 *   `git commit` while CHERRY_PICK_HEAD exists. A rebase, including --continue after a conflict,
 *   never runs the hook. Git calls rebase hook behavior an accident of its implementation, so the
 *   rebase cases pin it here.
 *
 * These tests run the real hook files against a throwaway repo, the way husky's `.husky/_/h` runs
 * them (`sh -e <hook>`). The commitlint line is stubbed with a no-op `npx`, since
 * review-ledger-commitlint.test.ts covers commitlint itself.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const REPO_ROOT = path.resolve(__dirname, '../..');
/** Must match the path `.husky/post-commit` deletes. */
const MESSAGE_FILE = path.join('.kangentic', 'COMMIT_MSG.tmp');
/** Must match the start of the refusal `.husky/commit-msg` prints. */
const REPEAT_ERROR = "This commit repeats the previous commit's message.";
const GIT_TEST_TIMEOUT_MS = 60_000;

interface GitResult {
  status: number | null;
  stdout: string;
  stderr: string;
}

let scratchDirectory = '';
let repositoryDirectory = '';
let gitEnvironment: NodeJS.ProcessEnv = {};
let authorSecond = 0;

function toShellPath(filePath: string): string {
  return filePath.split(path.sep).join('/');
}

/** Quote a value for a POSIX shell, so a checkout path with an apostrophe still works. */
function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * An environment free of the caller's git state. Identity and config go through environment
 * variables rather than `git config` calls, which saves four process starts per test.
 */
function buildGitEnvironment(binDirectory: string, globalConfigPath: string, hooksDirectory: string): NodeJS.ProcessEnv {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith('GIT_') || key === 'HUSKY') continue;
    environment[key] = value;
  }
  const pathKey = Object.keys(environment).find((key) => key.toUpperCase() === 'PATH') ?? 'PATH';
  environment[pathKey] = `${binDirectory}${path.delimiter}${environment[pathKey] ?? ''}`;
  environment.GIT_CONFIG_GLOBAL = globalConfigPath;
  environment.GIT_CONFIG_NOSYSTEM = '1';
  environment.GIT_EDITOR = 'true';
  environment.GIT_AUTHOR_NAME = 'Test Author';
  environment.GIT_AUTHOR_EMAIL = 'test@example.com';
  environment.GIT_COMMITTER_NAME = 'Test Author';
  environment.GIT_COMMITTER_EMAIL = 'test@example.com';
  environment.GIT_CONFIG_COUNT = '2';
  environment.GIT_CONFIG_KEY_0 = 'core.hooksPath';
  environment.GIT_CONFIG_VALUE_0 = toShellPath(hooksDirectory);
  environment.GIT_CONFIG_KEY_1 = 'commit.gpgsign';
  environment.GIT_CONFIG_VALUE_1 = 'false';
  return environment;
}

function git(args: string[], extraEnvironment: NodeJS.ProcessEnv = {}): GitResult {
  const result = spawnSync('git', args, {
    cwd: repositoryDirectory,
    env: { ...gitEnvironment, ...extraEnvironment },
    encoding: 'utf8',
  });
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function gitOk(args: string[], extraEnvironment: NodeJS.ProcessEnv = {}): string {
  const result = git(args, extraEnvironment);
  if (result.status !== 0) {
    throw new Error(`git ${args.join(' ')} exited ${result.status}: ${result.stderr}`);
  }
  return result.stdout.trim();
}

/** A distinct author date per new commit, so no two new commits can look like an amend. */
function nextAuthorDate(): NodeJS.ProcessEnv {
  authorSecond += 1;
  return { GIT_AUTHOR_DATE: `2026-01-01T00:00:${String(authorSecond).padStart(2, '0')}+00:00` };
}

function writeMessageFile(message: string): void {
  fs.mkdirSync(path.join(repositoryDirectory, '.kangentic'), { recursive: true });
  fs.writeFileSync(path.join(repositoryDirectory, MESSAGE_FILE), message);
}

function messageFileExists(): boolean {
  return fs.existsSync(path.join(repositoryDirectory, MESSAGE_FILE));
}

function stageFile(fileName: string, content = `${fileName}\n`): void {
  fs.writeFileSync(path.join(repositoryDirectory, fileName), content);
  gitOk(['add', fileName]);
}

/** Stage one file and commit it with `-m` and a fresh author date. */
function commitFile(fileName: string, message: string, content?: string): void {
  stageFile(fileName, content);
  gitOk(['commit', '-q', '-m', message], nextAuthorDate());
}

/** Write the message file and commit through it, as the commit skills do. */
function commitThroughMessageFile(message: string, fileName: string): GitResult {
  writeMessageFile(message);
  stageFile(fileName);
  return git(['commit', '-q', '-F', MESSAGE_FILE], nextAuthorDate());
}

function headSha(): string {
  return gitOk(['rev-parse', 'HEAD']);
}

/** Two branches off main whose commits share a message and conflict on one file. HEAD ends on main. */
function makeConflictingCommits(sharedMessage: string): void {
  gitOk(['checkout', '-q', '-b', 'topic']);
  commitFile('shared.txt', sharedMessage, 'topic side\n');
  gitOk(['checkout', '-q', 'main']);
  commitFile('shared.txt', sharedMessage, 'main side\n');
}

function resolveConflict(): void {
  stageFile('shared.txt', 'resolved\n');
}

beforeEach(() => {
  scratchDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-commit-hooks-'));
  repositoryDirectory = path.join(scratchDirectory, 'repo');
  const hooksDirectory = path.join(scratchDirectory, 'hooks');
  const binDirectory = path.join(scratchDirectory, 'bin');
  const globalConfigPath = path.join(scratchDirectory, 'empty-gitconfig');
  fs.mkdirSync(repositoryDirectory);
  fs.mkdirSync(hooksDirectory);
  fs.mkdirSync(binDirectory);
  fs.writeFileSync(globalConfigPath, '');
  authorSecond = 0;

  for (const hookName of ['commit-msg', 'post-commit']) {
    const hookSource = toShellPath(path.join(REPO_ROOT, '.husky', hookName));
    const wrapperPath = path.join(hooksDirectory, hookName);
    fs.writeFileSync(wrapperPath, `#!/bin/sh\nexec sh -e ${shellQuote(hookSource)} "$@"\n`);
    fs.chmodSync(wrapperPath, 0o755);
  }
  const npxStubPath = path.join(binDirectory, 'npx');
  fs.writeFileSync(npxStubPath, '#!/bin/sh\nexit 0\n');
  fs.chmodSync(npxStubPath, 0o755);

  gitEnvironment = buildGitEnvironment(binDirectory, globalConfigPath, hooksDirectory);
  gitOk(['init', '-q', '-b', 'main', '.']);
  commitFile('root.txt', 'chore: root');
}, GIT_TEST_TIMEOUT_MS);

afterEach(() => {
  // Windows can hold a handle on .git files briefly after git exits.
  fs.rmSync(scratchDirectory, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

// Each commit starts git, sh and the hook's own git calls; Windows process starts are slow.
describe('commit message hooks', { timeout: GIT_TEST_TIMEOUT_MS }, () => {
  it('commits a fresh message and deletes the message file afterwards', () => {
    const result = commitThroughMessageFile('feat: add the first feature\n', 'first.txt');
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(gitOk(['log', '-1', '--format=%s'])).toBe('feat: add the first feature');
    expect(messageFileExists()).toBe(false);
  });

  it('refuses a commit that repeats the previous commit\'s message', () => {
    const message = 'feat: add the first feature\n\nBody line.\n';
    expect(commitThroughMessageFile(message, 'first.txt').status).toBe(0);
    const shaBefore = headSha();

    const result = commitThroughMessageFile(message, 'second.txt');
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(REPEAT_ERROR);
    expect(headSha()).toBe(shaBefore);
    // A refused commit leaves the message file, so the next attempt can overwrite it.
    expect(messageFileExists()).toBe(true);

    writeMessageFile('feat: add the second feature\n');
    const retryResult = git(['commit', '-q', '-F', MESSAGE_FILE], nextAuthorDate());
    expect(retryResult.stderr).toBe('');
    expect(retryResult.status).toBe(0);
    expect(messageFileExists()).toBe(false);
  });

  it('refuses a repeat that differs only in trailing whitespace and blank lines', () => {
    const message = 'feat: add the first feature\n\nBody line.\n';
    expect(commitThroughMessageFile(message, 'first.txt').status).toBe(0);
    const shaBefore = headSha();

    // git hands the hook a cleaned copy of the message by default, which would hide the difference.
    // --cleanup=verbatim keeps the untidy text as written, so only git stripspace equates the two.
    writeMessageFile('feat: add the first feature  \n\nBody line.  \n\n\n');
    stageFile('second.txt');
    const result = git(['commit', '-q', '--cleanup=verbatim', '-F', MESSAGE_FILE], nextAuthorDate());
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain(REPEAT_ERROR);
    expect(headSha()).toBe(shaBefore);
  });

  it('commits the first commit of an orphan branch quietly, with no HEAD to compare against', () => {
    gitOk(['checkout', '-q', '--orphan', 'fresh']);
    // root.txt stays staged from main, which is enough to commit.
    writeMessageFile('chore: root\n');

    const result = git(['commit', '-q', '-F', MESSAGE_FILE], nextAuthorDate());
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(gitOk(['log', '-1', '--format=%s'])).toBe('chore: root');
    expect(messageFileExists()).toBe(false);
  });

  it('accepts the same subject with a different body, like two ledger-only review commits', () => {
    const subject = 'chore(review): record refuted findings and decisions';
    expect(commitThroughMessageFile(`${subject}\n\nRefuted: first pass\n`, 'first.txt').status).toBe(0);
    const result = commitThroughMessageFile(`${subject}\n\nRefuted: second pass\n`, 'second.txt');
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  it('lets an amend repeat HEAD\'s message, with --no-edit and with -F', () => {
    const message = 'feat: add the first feature\n';
    expect(commitThroughMessageFile(message, 'first.txt').status).toBe(0);

    stageFile('amended.txt');
    const noEditResult = git(['commit', '-q', '--amend', '--no-edit']);
    expect(noEditResult.stderr).toBe('');
    expect(noEditResult.status).toBe(0);

    writeMessageFile(message);
    const fileResult = git(['commit', '-q', '--amend', '-F', MESSAGE_FILE]);
    expect(fileResult.stderr).toBe('');
    expect(fileResult.status).toBe(0);
    expect(messageFileExists()).toBe(false);
  });

  it('lets a new commit made with -C HEAD repeat HEAD\'s message', () => {
    expect(commitThroughMessageFile('feat: add the first feature\n', 'first.txt').status).toBe(0);
    const shaBefore = headSha();

    stageFile('reused.txt');
    const result = git(['commit', '-q', '-C', 'HEAD']);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(headSha()).not.toBe(shaBefore);
    expect(gitOk(['log', '-1', '--format=%s'])).toBe('feat: add the first feature');
  });

  it('lets a rebase replay a commit onto a HEAD with the same message', () => {
    const sharedMessage = 'feat: same message on both branches';
    gitOk(['checkout', '-q', '-b', 'topic']);
    commitFile('topic.txt', sharedMessage);
    gitOk(['checkout', '-q', 'main']);
    commitFile('main.txt', sharedMessage);
    const mainSha = headSha();

    gitOk(['checkout', '-q', 'topic']);
    const result = git(['rebase', '-q', 'main']);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(gitOk(['rev-parse', 'HEAD~1'])).toBe(mainSha);
    expect(gitOk(['log', '-1', '--format=%s'])).toBe(sharedMessage);
  });

  it('lets a rebase continue after a conflict onto a HEAD with the same message', () => {
    const sharedMessage = 'feat: same message on both branches';
    makeConflictingCommits(sharedMessage);
    gitOk(['checkout', '-q', 'topic']);
    expect(git(['rebase', '-q', 'main']).status).not.toBe(0);
    resolveConflict();

    const result = git(['rebase', '--continue']);
    // A reworded refusal would slip past this check, but the status check below still catches it.
    expect(result.stderr).not.toContain(REPEAT_ERROR);
    expect(result.status).toBe(0);
    expect(gitOk(['log', '-1', '--format=%s'])).toBe(sharedMessage);
  });

  it('lets a conflicted cherry-pick finish under the picked commit\'s own message', () => {
    // `cherry-pick --continue` also runs the hook, but its message carries git's "# Conflicts:"
    // lines, so it never equals HEAD's. Finishing with `git commit -F` and the picked message
    // does, and only the CHERRY_PICK_HEAD exemption lets it through.
    const sharedMessage = 'feat: same message on both branches';
    makeConflictingCommits(sharedMessage);
    expect(git(['cherry-pick', 'topic']).status).not.toBe(0);
    resolveConflict();
    writeMessageFile(`${sharedMessage}\n`);

    const result = git(['commit', '-q', '-F', MESSAGE_FILE]);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(gitOk(['log', '-1', '--format=%s'])).toBe(sharedMessage);
    expect(git(['rev-parse', '-q', '--verify', 'CHERRY_PICK_HEAD']).status).not.toBe(0);
  });

  it('lets a merge commit repeat HEAD\'s message', () => {
    const mergeMessage = "Merge branch 'topic'";
    gitOk(['checkout', '-q', '-b', 'topic']);
    commitFile('topic.txt', 'feat: topic work');
    gitOk(['checkout', '-q', 'main']);
    commitFile('main.txt', mergeMessage);

    const result = git(['merge', '-q', '--no-ff', '--no-edit', '-m', mergeMessage, 'topic']);
    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
    expect(gitOk(['rev-list', '--parents', '-n', '1', 'HEAD']).split(' ')).toHaveLength(3);
  });
});
