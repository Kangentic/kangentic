/**
 * The `git_cause`, `git_os_reason` and `git_stderr` tags on a worktree launch report (Sentry
 * DESKTOP-4N: `worktree_other` on Windows could not say why git refused).
 *
 * The tags come from a real `GitCommandError`, read by shape, and only when the
 * value is a short lower-case word, so no path, branch or sentence of git's can
 * leave. They are detail on an event, not part of what makes two events one: the
 * latch key and the fingerprint are built from stage, cause, attempt and agent.
 */
import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';

const { reportHandledError, trackEvent } = vi.hoisted(() => ({ reportHandledError: vi.fn(), trackEvent: vi.fn() }));

vi.mock('electron', () => ({ app: { getPath: () => '/mock', isPackaged: false } }));
vi.mock('../../src/main/analytics/error-reporting', () => ({ reportHandledError }));
vi.mock('../../src/main/analytics/analytics', () => ({ trackEvent }));
vi.mock('../../src/main/shutdown-state', () => ({ isShuttingDown: () => false }));

import { notifySpawnBlocked } from '../../src/main/ipc/helpers/task-git';
import { GitCommandError } from '../../src/main/git/git-command-error';
import { resetLaunchReports } from '../../src/main/pty/agent-launch-report';
import type { WorktreeLeft } from '../../src/main/git/git-command-error';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { Task } from '../../src/shared/types';

const task = { id: 'task-1', title: 'Fix Acme billing', agent: 'claude', agent_override: null } as unknown as Task;

const context = {
  mainWindow: { isDestroyed: () => false, webContents: { send: vi.fn() } },
  currentProjectId: 'project-1',
} as unknown as IpcContext;

const FILENAME_TOO_LONG = "error: unable to create file src/acme.ts: Filename too long\nfatal: Could not reset index file to revision 'HEAD'.\n";
const BAD_OBJECT = 'fatal: bad object 0123456789abcdef0123456789abcdef01234567\n';

function gitError(stderr: string): GitCommandError {
  return new GitCommandError({ stdout: '', stderr, exitCode: 128 });
}

function report(error: Error): void {
  notifySpawnBlocked(context, task, 'worktree', error, 'project-1');
}

function lastTags(): Record<string, string> {
  return reportHandledError.mock.calls.at(-1)?.[1] as Record<string, string>;
}

beforeEach(() => {
  reportHandledError.mockClear();
  trackEvent.mockClear();
  resetLaunchReports();
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('git fact tags on a worktree launch report', () => {
  it('carries what git refused on and the OS reason from a GitCommandError passed directly', () => {
    report(gitError(FILENAME_TOO_LONG));

    expect(reportHandledError).toHaveBeenCalledTimes(1);
    // No phrase of the cause list matches this stderr, so git's own cause is `other`.
    expect(lastTags()).toMatchObject({ git_cause: 'other', git_os_reason: 'filename_too_long', git_stderr: 'fatal_line' });
  });

  it('carries them from a GitCommandError one level down a cause', () => {
    report(new Error('Worktree setup failed', { cause: gitError(FILENAME_TOO_LONG) }));

    expect(lastTags()).toMatchObject({ git_os_reason: 'filename_too_long' });
  });

  it('ignores gitCause and osReason on an error that is not named GitCommandError', () => {
    report(Object.assign(new Error('boom'), { gitCause: 'permission', osReason: 'busy' }));

    expect(reportHandledError).toHaveBeenCalledTimes(1);
    expect(lastTags()).not.toHaveProperty('git_cause');
    expect(lastTags()).not.toHaveProperty('git_os_reason');
  });

  it('drops a value that is not a short lower-case word, so no name or path can leave', () => {
    const forged = Object.assign(new Error('boom'), {
      name: 'GitCommandError',
      gitCause: 'Acme/Billing export',
      osReason: 'C:\\Users\\dev\\acme',
      stderrKind: 'acme',
      gitSubcommand: 'worktree add Acme',
      exitCode: '128 Acme',
      worktreeLeft: 'acme',
    });

    report(forged);

    expect(reportHandledError).toHaveBeenCalledTimes(1);
    for (const tag of ['git_cause', 'git_os_reason', 'git_stderr', 'git_subcommand', 'git_exit_code', 'worktree_left']) {
      expect(lastTags()).not.toHaveProperty(tag);
    }
  });

  it('carries which git command failed, its exit code and what the add left, passed directly or one level down', () => {
    const failure = (): GitCommandError => Object.assign(
      new GitCommandError({ stdout: '', stderr: BAD_OBJECT, exitCode: 128, args: ['-c', 'core.longpaths=true', 'worktree', 'add', 'x'] }),
      { worktreeLeft: 'partial' as WorktreeLeft },
    );
    const expected = { git_subcommand: 'worktree', git_exit_code: '128', worktree_left: 'partial' };

    report(failure());
    expect(lastTags()).toMatchObject(expected);
    resetLaunchReports();
    report(new Error('Worktree setup failed', { cause: failure() }));
    expect(lastTags()).toMatchObject(expected);
    // `exit_code` is the agent's own exit in a launch report.
    expect(lastTags()).not.toHaveProperty('exit_code');
  });

  // Sentry DESKTOP-4N, 8P: `other` twice could not say whether git wrote anything to read.
  it('tells a refusal it does not recognise from one with nothing to read, and sends none of the text', () => {
    const kinds = ['fatal: Acme billing\n', 'error: Acme billing\n', 'Acme billing\n', ' \r\n'].map((stderr) => {
      resetLaunchReports();
      report(new Error('Worktree setup failed', { cause: gitError(stderr) }));
      expect(lastTags()).toMatchObject({ git_cause: 'other', git_os_reason: 'other' });
      return lastTags().git_stderr;
    });

    expect(kinds).toEqual(['fatal_line', 'error_line', 'other_text', 'empty']);
    const sent = reportHandledError.mock.calls.map(([error, ...rest]) => [(error as Error).message, (error as Error).stack, ...rest]);
    expect(JSON.stringify(sent)).not.toContain('Acme');
  });

  it('sends no event for a start the Xcode license stopped, bare or wrapped by a move', () => {
    const refusal = (): GitCommandError => new GitCommandError({
      stdout: '', stderr: "You have not agreed to the Xcode license agreements. Please run 'sudo xcodebuild -license'.\n", exitCode: 69, args: ['worktree', 'add'],
    });

    report(refusal());
    report(new Error('Worktree setup failed', { cause: refusal() }));

    expect(reportHandledError).not.toHaveBeenCalled();
    expect(trackEvent).toHaveBeenCalledWith('spawn_failed', expect.objectContaining({ reason: 'worktree_xcode_license' }));
  });

  it('sends no worktree_left for a git command that was not an add', () => {
    report(gitError(BAD_OBJECT));

    expect(lastTags()).not.toHaveProperty('worktree_left');
  });
});

describe('git fact tags stay out of the fingerprint and the latch key', () => {
  it('gives two failures with different git facts the same fingerprint', () => {
    report(Object.assign(gitError(FILENAME_TOO_LONG), { worktreeLeft: 'none' as WorktreeLeft }));
    resetLaunchReports();
    report(Object.assign(new GitCommandError({ stdout: '', stderr: BAD_OBJECT, exitCode: 1, args: ['fetch'] }), { worktreeLeft: 'modified' as WorktreeLeft }));

    expect(reportHandledError).toHaveBeenCalledTimes(2);
    const [first, second] = reportHandledError.mock.calls;
    expect((first[1] as Record<string, string>).git_cause).toBe('other');
    expect((second[1] as Record<string, string>).git_cause).toBe('missing_object');
    expect(first[3]).toEqual(second[3]);
    // Both are the same worktree cause, so the same issue.
    expect((first[1] as Record<string, string>).cause).toBe((second[1] as Record<string, string>).cause);
  });

  it('latches a second failure with different git facts, since the tags are not part of the key', () => {
    report(gitError(FILENAME_TOO_LONG));
    report(gitError(BAD_OBJECT));

    expect(reportHandledError).toHaveBeenCalledTimes(1);
  });
});
