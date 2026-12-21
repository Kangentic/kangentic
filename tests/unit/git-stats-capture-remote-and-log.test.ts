/**
 * What a user loses if these break: an SSH project's tasks never get their lines changed
 * written to Stats (its worktree folder here is an empty stand-in with no `.git`, and a
 * guard that forgot that skips every one of them), and the local log line for a failed
 * churn read either says nothing useful or leaks file text from git's stdout. A git read
 * refused for a moment also drops the last count an agent's run gets, and files a report.
 *
 * Runs the real `captureGitChurn` with the diff read and the read queue replaced, the
 * remote resolver registered through its real seam, and real folders under os.tmpdir().
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { captureGitChurn, waitForChurnRead } from '../../src/main/ipc/handlers/git-stats-capture';
import { handlerStepReporter } from '../../src/main/ipc/helpers/handler-step-report';
import { reportHandledError } from '../../src/main/analytics/error-reporting';
import { GitCommandError } from '../../src/main/git/git-command-error';
import { setRemoteGitResolver, type RemoteGitRunner } from '../../src/main/git/remote-git';

const churnRead = vi.hoisted(() => ({
  directories: [] as string[],
  outcome: { kind: 'churn' } as { kind: 'churn' } | { kind: 'failure'; failure: unknown },
  /** Failures of the next reads, in order, ahead of `outcome`. */
  nextFailures: [] as unknown[],
  /** Runs inside a read that succeeds, just before it returns its counts. */
  whileReading: null as (() => void) | null,
}));

vi.mock('../../src/main/analytics/error-reporting', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/analytics/error-reporting')>()),
  reportHandledError: vi.fn(),
}));

vi.mock('../../src/main/git/diff-service', () => ({
  DiffService: class {
    constructor(directory: string) {
      churnRead.directories.push(directory);
    }
    async getChurnSummary(): Promise<{ linesAdded: number; linesRemoved: number; filesChanged: number }> {
      if (churnRead.nextFailures.length > 0) throw churnRead.nextFailures.shift();
      if (churnRead.outcome.kind === 'failure') throw churnRead.outcome.failure;
      churnRead.whileReading?.();
      return { linesAdded: 12, linesRemoved: 3, filesChanged: 2 };
    }
  },
}));

vi.mock('../../src/main/git/git-read-queue', () => ({
  GitReadPriority: { BACKGROUND: 0 },
  viaGitRead: <Result>(read: () => Promise<Result>) => read(),
}));

const TASK_ID = 'task-abcdef12';
const LOG_PREFIX = '[GIT_STATS] Churn read failed for task task-abc: ';

function captureArguments(worktreePath: string) {
  const sessionRepo = {
    listForTaskNewestFirst: () => [{ id: 'record-1' }],
    setTaskGitStats: vi.fn(),
  };
  const usageHistoryRepo = { setTaskGitStats: vi.fn() };
  const task = { id: TASK_ID, title: 'Task', worktree_path: worktreePath, pr_state: null, archived_at: null, base_branch: null };
  return { sessionRepo, usageHistoryRepo, task };
}

function capture(worktreePath: string) {
  const { sessionRepo, usageHistoryRepo, task } = captureArguments(worktreePath);
  captureGitChurn(task as never, sessionRepo as never, usageHistoryRepo as never, 'record-1', '/mock/project', 'main');
  return { sessionRepo, usageHistoryRepo };
}

/** Give a read that was never started the turns it would have needed. */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

const temporaryFolders: string[] = [];

function emptyFolder(): string {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'churn-standin-'));
  temporaryFolders.push(folder);
  return folder;
}

beforeEach(() => {
  churnRead.directories.length = 0;
  churnRead.outcome = { kind: 'churn' };
  churnRead.nextFailures.length = 0;
  churnRead.whileReading = null;
  vi.mocked(reportHandledError).mockClear();
  // Its latch would let an earlier test hide a report this one must see.
  handlerStepReporter.reset();
});

afterEach(() => {
  vi.useRealTimers();
  setRemoteGitResolver(null);
  vi.restoreAllMocks();
  for (const folder of temporaryFolders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});

describe('captureGitChurn for a remote project worktree', () => {
  it('reads and writes the stats for the empty stand-in folder a remote project holds here', async () => {
    const standIn = emptyFolder();
    setRemoteGitResolver((directory) => (directory === standIn ? ({} as unknown as RemoteGitRunner) : null));

    const { sessionRepo, usageHistoryRepo } = capture(standIn);

    const expectedStats = { linesAdded: 12, linesRemoved: 3, filesChanged: 2 };
    await vi.waitFor(() => expect(sessionRepo.setTaskGitStats).toHaveBeenCalledWith(['record-1'], 'record-1', expectedStats));
    expect(usageHistoryRepo.setTaskGitStats).toHaveBeenCalledWith(['record-1'], 'record-1', expectedStats);
    expect(churnRead.directories).toEqual([standIn]);
  });

  it('starts no read for the same folder when no remote project owns it', async () => {
    const folderWithNoGitFile = emptyFolder();

    const { sessionRepo, usageHistoryRepo } = capture(folderWithNoGitFile);
    await settle();

    expect(churnRead.directories).toEqual([]);
    expect(sessionRepo.setTaskGitStats).not.toHaveBeenCalled();
    expect(usageHistoryRepo.setTaskGitStats).not.toHaveBeenCalled();
  });
});

describe('a churn read that succeeds after its worktree folder was deleted', () => {
  it('writes nothing to either repo and reports nothing', async () => {
    const worktree = emptyFolder();
    fs.writeFileSync(path.join(worktree, '.git'), 'gitdir: elsewhere\n');
    // Git may have walked up into the main checkout once the folder went.
    churnRead.whileReading = () => fs.rmSync(worktree, { recursive: true, force: true });

    const { sessionRepo, usageHistoryRepo } = capture(worktree);
    await waitForChurnRead(worktree);
    await settle();

    expect(churnRead.directories).toEqual([worktree]);
    expect(fs.existsSync(worktree)).toBe(false);
    expect(sessionRepo.setTaskGitStats).not.toHaveBeenCalled();
    expect(usageHistoryRepo.setTaskGitStats).not.toHaveBeenCalled();
    expect(reportHandledError).not.toHaveBeenCalled();
  });
});

describe('the local log line for a failed churn read', () => {
  async function loggedLineFor(failure: unknown): Promise<string> {
    churnRead.outcome = { kind: 'failure', failure };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    capture('/mock/worktree-that-does-not-exist');
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringContaining(LOG_PREFIX)));
    const logged = warn.mock.calls.map(([line]) => String(line)).find((line) => line.startsWith(LOG_PREFIX));
    return logged ?? '';
  }

  it('is the error line of a git failure that wrote one', async () => {
    const failure = new GitCommandError({ stdout: '', stderr: 'hint: something\nerror: pathspec did not match\n', exitCode: 1 });

    expect(await loggedLineFor(failure)).toBe(`${LOG_PREFIX}error: pathspec did not match`);
  });

  it('is the error name for a git failure with no fatal or error line, and never its stdout', async () => {
    const failure = new GitCommandError({ stdout: 'DISTINCTIVE-FILE-TEXT', stderr: 'warning: nothing to say\n', exitCode: 1 });

    const logged = await loggedLineFor(failure);

    expect(logged).toBe(`${LOG_PREFIX}GitCommandError`);
    expect(logged).not.toContain('DISTINCTIVE-FILE-TEXT');
  });

  it('is the name and code of a plain error that has a code', async () => {
    const failure = Object.assign(new Error('permission text'), { code: 'EACCES' });

    expect(await loggedLineFor(failure)).toBe(`${LOG_PREFIX}Error EACCES`);
  });

  it('is the name of a plain error with no code', async () => {
    expect(await loggedLineFor(new Error('some text'))).toBe(`${LOG_PREFIX}Error`);
  });

  it('is the type of a thrown value that is not an error', async () => {
    expect(await loggedLineFor('a thrown string')).toBe(`${LOG_PREFIX}string`);
  });
});

describe('a churn read git was refused permission for', () => {
  const EXPECTED_STATS = { linesAdded: 12, linesRemoved: 3, filesChanged: 2 };
  /** Past the pause before the second read, whatever it is. */
  const PAST_THE_RETRY_MS = 10_000;

  function permissionFailure(): GitCommandError {
    const failure = new GitCommandError({ stdout: '', stderr: 'fatal: unable to read index: Permission denied\n', exitCode: 128 });
    expect(failure.gitCause).toBe('permission');
    return failure;
  }

  function worktreeFolder(): string {
    const folder = emptyFolder();
    fs.writeFileSync(path.join(folder, '.git'), 'gitdir: elsewhere\n');
    return folder;
  }

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it('is read once more, and the counts of the second read are written with nothing reported', async () => {
    const worktree = worktreeFolder();
    churnRead.nextFailures.push(permissionFailure());

    const { sessionRepo, usageHistoryRepo } = capture(worktree);
    let waitedForRead = false;
    void waitForChurnRead(worktree, PAST_THE_RETRY_MS * 2).then(() => { waitedForRead = true; });
    await vi.advanceTimersByTimeAsync(0);
    expect(churnRead.directories).toHaveLength(1);
    // A worktree removal waiting on this capture waits for its second read too.
    expect(waitedForRead).toBe(false);
    await vi.advanceTimersByTimeAsync(PAST_THE_RETRY_MS);

    expect(waitedForRead).toBe(true);
    expect(churnRead.directories).toEqual([worktree, worktree]);
    expect(sessionRepo.setTaskGitStats).toHaveBeenCalledWith(['record-1'], 'record-1', EXPECTED_STATS);
    expect(usageHistoryRepo.setTaskGitStats).toHaveBeenCalledWith(['record-1'], 'record-1', EXPECTED_STATS);
    expect(reportHandledError).not.toHaveBeenCalled();
  });

  it('is reported once, as the second try, when the second read fails too', async () => {
    const worktree = worktreeFolder();
    churnRead.nextFailures.push(permissionFailure(), permissionFailure());

    const first = capture(worktree);
    const joined = capture(worktree);
    await vi.advanceTimersByTimeAsync(PAST_THE_RETRY_MS);

    expect(churnRead.directories).toHaveLength(2);
    expect(first.sessionRepo.setTaskGitStats).not.toHaveBeenCalled();
    expect(joined.sessionRepo.setTaskGitStats).not.toHaveBeenCalled();
    expect(reportHandledError).toHaveBeenCalledTimes(1);
    expect(vi.mocked(reportHandledError).mock.calls[0][1]).toMatchObject({ step: 'churn_write', git_cause: 'permission', attempts: '2' });
  });

  it('is neither read again nor reported when the worktree was deleted in between', async () => {
    const worktree = worktreeFolder();
    churnRead.nextFailures.push(permissionFailure());

    const { sessionRepo } = capture(worktree);
    await vi.advanceTimersByTimeAsync(0);
    fs.rmSync(worktree, { recursive: true, force: true });
    await vi.advanceTimersByTimeAsync(PAST_THE_RETRY_MS);

    expect(churnRead.directories).toHaveLength(1);
    expect(sessionRepo.setTaskGitStats).not.toHaveBeenCalled();
    expect(reportHandledError).not.toHaveBeenCalled();
  });

  // Its git would read the main checkout, whose churn is not the task's.
  it('is not read again once the worktree has lost its .git file', async () => {
    const worktree = worktreeFolder();
    churnRead.nextFailures.push(permissionFailure());

    capture(worktree);
    await vi.advanceTimersByTimeAsync(0);
    fs.rmSync(path.join(worktree, '.git'), { force: true });
    await vi.advanceTimersByTimeAsync(PAST_THE_RETRY_MS);

    expect(churnRead.directories).toHaveLength(1);
    expect(reportHandledError).not.toHaveBeenCalled();
  });

  it('is read again on a host, whose folder here is only a stand-in', async () => {
    const standInPath = path.join(emptyFolder(), 'never-created-here');
    setRemoteGitResolver((directory) => (directory === standInPath ? ({} as unknown as RemoteGitRunner) : null));
    churnRead.nextFailures.push(permissionFailure());

    const { sessionRepo } = capture(standInPath);
    await vi.advanceTimersByTimeAsync(PAST_THE_RETRY_MS);

    expect(sessionRepo.setTaskGitStats).toHaveBeenCalledWith(['record-1'], 'record-1', EXPECTED_STATS);
  });

  it('is not tried again for any other cause', async () => {
    const worktree = worktreeFolder();
    churnRead.nextFailures.push(new GitCommandError({ stdout: '', stderr: 'fatal: bad object HEAD\n', exitCode: 128 }));

    capture(worktree);
    await vi.advanceTimersByTimeAsync(PAST_THE_RETRY_MS);

    expect(churnRead.directories).toHaveLength(1);
    expect(vi.mocked(reportHandledError).mock.calls[0][1]).not.toHaveProperty('attempts');
  });
});
