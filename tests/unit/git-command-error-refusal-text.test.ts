/**
 * gitFailureText: what a failed git said, shown on screen in place of an empty branch list.
 * It must come from stderr (stdout can hold file text), reach one level down a `cause`, and be
 * null for an error that is not git's. isXcodeLicenseRefusal: the one cause that keeps a
 * failure out of the reports, read from Apple's words and never from the exit code.
 */
import { describe, it, expect } from 'vitest';
import { GitCommandError, gitFailureText, isNotARepositoryError, isXcodeLicenseRefusal } from '../../src/main/git/git-command-error';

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

// Apple's words, as macOS's stand-in `git` prints them before it runs anything.
const XCODE_LICENSE_STDERR = "You have not agreed to the Xcode license agreements. Please run 'sudo xcodebuild -license' from within a Terminal window to review and agree to the Xcode and Apple SDKs license.\n";

const REF_LOCK_STDERR =
  "fatal: cannot lock ref 'refs/heads/main': Unable to create '/repo/.git/refs/heads/main.lock': File exists.\n";

function dubiousError(): GitCommandError {
  return new GitCommandError({ stdout: 'FILE TEXT FROM STDOUT\n', stderr: DUBIOUS_STDERR, exitCode: 128 });
}

describe('gitFailureText', () => {
  it('returns the trimmed stderr of a dubious ownership refusal, never its stdout', () => {
    const error = dubiousError();
    expect(error.gitCause).toBe('dubious_ownership');
    const text = gitFailureText(error);
    expect(text).toBe(DUBIOUS_STDERR.trim());
    expect(text).not.toContain('FILE TEXT FROM STDOUT');
  });

  it.each([
    ['for an admin', XCODE_LICENSE_STDERR],
    ['for anyone else', 'Agreeing to the Xcode/iOS license requires admin privileges, please run "sudo xcodebuild -license" and then retry this command.\n'],
  ])('returns Apple\'s license text %s, bare and one level down', (_label, stderr) => {
    const error = new GitCommandError({ stdout: '', stderr, exitCode: 69, args: ['branch', '-r'] });
    expect(error.gitCause).toBe('xcode_license');
    expect(gitFailureText(error)).toBe(stderr.trim());
    expect(gitFailureText(new Error('x', { cause: error }))).toBe(stderr.trim());
    expect(isXcodeLicenseRefusal(new Error('x', { cause: error }))).toBe(true);
    expect(isXcodeLicenseRefusal(dubiousError())).toBe(false);
  });

  // The text decides the cause. Another program can exit 69 on a Mac, and a filter can quote the
  // words. The user still reads what was said.
  it('does not read an exit 69 with other words, or the license quoted inside a line, as the license refusal', () => {
    const other = new GitCommandError({ stdout: '', stderr: 'xcode-select: something else\n', exitCode: 69 });
    const quoted = new GitCommandError({ stdout: '', stderr: 'hint: You have not agreed to the Xcode license agreements.\n', exitCode: 1 });
    for (const error of [other, quoted]) {
      expect(error.gitCause).toBe('other');
      expect(isXcodeLicenseRefusal(error)).toBe(false);
      expect(gitFailureText(error)).toBe(error.stderr.trim());
    }
  });

  it('reads the refusal one level down a cause', () => {
    const wrapped = new Error('Worktree setup failed', { cause: dubiousError() });
    expect(gitFailureText(wrapped)).toBe(DUBIOUS_STDERR.trim());
  });

  it('does not look two levels down', () => {
    const twice = new Error('outer', { cause: new Error('inner', { cause: dubiousError() }) });
    expect(gitFailureText(twice)).toBeNull();
  });

  it('returns the text of any other git failure, bare and one level down', () => {
    const refLock = new GitCommandError({ stdout: '', stderr: REF_LOCK_STDERR, exitCode: 128 });
    expect(refLock.gitCause).toBe('ref_lock');
    expect(gitFailureText(refLock)).toBe(REF_LOCK_STDERR.trim());
    expect(gitFailureText(new Error('x', { cause: refLock }))).toBe(REF_LOCK_STDERR.trim());
  });

  it('gives the exit code of a git that wrote only white space', () => {
    expect(gitFailureText(new GitCommandError({ stdout: 'FILE TEXT', stderr: ' \n', exitCode: 69 }))).toBe('git exited with code 69');
  });

  it('is null for a plain error, null and undefined', () => {
    expect(gitFailureText(new Error('boom'))).toBeNull();
    expect(gitFailureText(null)).toBeNull();
    expect(gitFailureText(undefined)).toBeNull();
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
