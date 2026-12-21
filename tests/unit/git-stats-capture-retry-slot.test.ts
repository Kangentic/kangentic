/**
 * What a user loses if this breaks: a churn read git refused for a moment sits out its pause
 * holding one of the two slots of the global git read queue, so a few Done moves in a row
 * stall every other background git read (PR linking, HEAD probes) for the length of the pauses.
 *
 * Runs the real `captureGitChurn` through the real read queue, with only the diff read replaced.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { captureGitChurn } from '../../src/main/ipc/handlers/git-stats-capture';
import { GIT_READ_CONCURRENCY, GitReadPriority, viaGitRead } from '../../src/main/git/git-read-queue';
import { GitCommandError } from '../../src/main/git/git-command-error';

const churnRead = vi.hoisted(() => ({
  /** The directories whose first read is refused permission. */
  refusedFirst: new Set<string>(),
  reads: [] as string[],
}));

vi.mock('../../src/main/analytics/error-reporting', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/analytics/error-reporting')>()),
  reportHandledError: vi.fn(),
}));

vi.mock('../../src/main/git/diff-service', () => ({
  DiffService: class {
    constructor(private readonly directory: string) {}
    async getChurnSummary(): Promise<{ linesAdded: number; linesRemoved: number; filesChanged: number }> {
      churnRead.reads.push(this.directory);
      if (churnRead.refusedFirst.delete(this.directory)) {
        throw new GitCommandError({ stdout: '', stderr: 'fatal: unable to read index: Permission denied\n', exitCode: 128 });
      }
      return { linesAdded: 1, linesRemoved: 0, filesChanged: 1 };
    }
  },
}));

const temporaryFolders: string[] = [];

function worktreeFolder(): string {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'churn-slot-'));
  temporaryFolders.push(folder);
  fs.writeFileSync(path.join(folder, '.git'), 'gitdir: elsewhere\n');
  return folder;
}

function capture(worktreePath: string): void {
  const sessionRepo = { listForTaskNewestFirst: () => [{ id: 'record-1' }], setTaskGitStats: vi.fn() };
  const usageHistoryRepo = { setTaskGitStats: vi.fn() };
  const task = { id: 'task-abcdef12', title: 'Task', worktree_path: worktreePath, pr_state: null, archived_at: null, base_branch: null };
  captureGitChurn(task as never, sessionRepo as never, usageHistoryRepo as never, 'record-1', '/mock/project', 'main');
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  churnRead.refusedFirst.clear();
  churnRead.reads.length = 0;
  for (const folder of temporaryFolders.splice(0)) fs.rmSync(folder, { recursive: true, force: true });
});

describe('the pause before a churn read is tried again', () => {
  it('holds no slot of the git read queue', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // One refused read per slot: if the pause held its slot, every slot would be taken.
    const pausedFolders = Array.from({ length: GIT_READ_CONCURRENCY }, () => worktreeFolder());
    for (const folder of pausedFolders) churnRead.refusedFirst.add(folder);
    for (const folder of pausedFolders) capture(folder);
    await vi.advanceTimersByTimeAsync(0);
    expect(churnRead.reads).toEqual(pausedFolders);

    let otherReadRan = false;
    void viaGitRead(async () => { otherReadRan = true; }, { priority: GitReadPriority.USER });
    await vi.advanceTimersByTimeAsync(0);

    expect(otherReadRan).toBe(true);
    // And the paused reads still take their second try afterwards.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(churnRead.reads).toEqual([...pausedFolders, ...pausedFolders]);
  });
});
