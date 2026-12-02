/**
 * dubiousOwnershipRefusalText: git's own refusal text for a folder another user
 * owns, shown on screen in place of an empty branch list. It must come from
 * stderr (stdout can hold file text), reach one level down a `cause`, and be
 * null for every other failure.
 */
import { describe, it, expect } from 'vitest';
import { GitCommandError, dubiousOwnershipRefusalText, isNotARepositoryError } from '../../src/main/git/git-command-error';

const DUBIOUS_STDERR = [
  "fatal: detected dubious ownership in repository at '//wsl.localhost/Ubuntu/home/dev/project'",
  "'//wsl.localhost/Ubuntu/home/dev/project' is owned by:",
  "\t'S-1-5-21-1-2-3-1000'",
  'but the current user is:',
  "\t'S-1-5-21-1-2-3-1001'",
  'To add an exception for this directory, call:',
  '',
  "\tgit config --global --add safe.directory '%(prefix)///wsl.localhost/Ubuntu/home/dev/project'",
  '',
].join('\n');

const REF_LOCK_STDERR =
  "fatal: cannot lock ref 'refs/heads/main': Unable to create '/repo/.git/refs/heads/main.lock': File exists.\n";

function dubiousError(): GitCommandError {
  return new GitCommandError({ stdout: 'FILE TEXT FROM STDOUT\n', stderr: DUBIOUS_STDERR, exitCode: 128 });
}

describe('dubiousOwnershipRefusalText', () => {
  it('returns the trimmed stderr of a dubious ownership refusal, never its stdout', () => {
    const error = dubiousError();
    expect(error.gitCause).toBe('dubious_ownership');
    const text = dubiousOwnershipRefusalText(error);
    expect(text).toBe(DUBIOUS_STDERR.trim());
    expect(text).not.toContain('FILE TEXT FROM STDOUT');
  });

  it('reads the refusal one level down a cause', () => {
    const wrapped = new Error('Worktree setup failed', { cause: dubiousError() });
    expect(dubiousOwnershipRefusalText(wrapped)).toBe(DUBIOUS_STDERR.trim());
  });

  it('does not look two levels down', () => {
    const twice = new Error('outer', { cause: new Error('inner', { cause: dubiousError() }) });
    expect(dubiousOwnershipRefusalText(twice)).toBeNull();
  });

  it('is null for a git failure with another cause', () => {
    const refLock = new GitCommandError({ stdout: '', stderr: REF_LOCK_STDERR, exitCode: 128 });
    expect(refLock.gitCause).toBe('ref_lock');
    expect(dubiousOwnershipRefusalText(refLock)).toBeNull();
    expect(dubiousOwnershipRefusalText(new Error('x', { cause: refLock }))).toBeNull();
  });

  it('is null for a plain error, null and undefined', () => {
    expect(dubiousOwnershipRefusalText(new Error('boom'))).toBeNull();
    expect(dubiousOwnershipRefusalText(null)).toBeNull();
    expect(dubiousOwnershipRefusalText(undefined)).toBeNull();
  });
});

describe('isNotARepositoryError', () => {
  const NOT_A_REPOSITORY_STDERR = 'fatal: not a git repository (or any of the parent directories): .git\n';

  it('is true for a git command that failed because the folder is no repository', () => {
    const error = new GitCommandError({ stdout: '', stderr: NOT_A_REPOSITORY_STDERR, exitCode: 128 });
    expect(isNotARepositoryError(error)).toBe(true);
  });

  it('is false for a plain error with the same message, another git cause, null and undefined', () => {
    expect(isNotARepositoryError(new Error(NOT_A_REPOSITORY_STDERR))).toBe(false);
    expect(isNotARepositoryError(new GitCommandError({ stdout: '', stderr: REF_LOCK_STDERR, exitCode: 128 }))).toBe(false);
    expect(isNotARepositoryError(dubiousError())).toBe(false);
    expect(isNotARepositoryError(null)).toBe(false);
    expect(isNotARepositoryError(undefined)).toBe(false);
  });
});
