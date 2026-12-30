/**
 * The orphan sweep refuses to clear most of a folder, and reports that refusal to
 * Sentry. The sweep runs at every project open, and a refusal repeats on each one
 * until the folder changes, so the report goes out once per folder kind per run.
 * Without that latch one wrong-database folder files an event on every open.
 *
 * Runs the real sweep on a real folder. Only the reporter is replaced.
 *
 * Tier: Unit. Nothing Electron-specific is involved.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';

const mockReportHandledError = vi.hoisted(() => vi.fn());
vi.mock('../../src/main/analytics/error-reporting', () => ({
  reportHandledError: mockReportHandledError,
}));

import { pruneOrphanedDirectories, resetSweepRefusalReports } from '../../src/main/transition-engine/resource-cleanup';
import { setRemoteGitResolver, type RemoteGitRunner } from '../../src/main/git/remote-git';
import { ownershipOf } from './helpers/verified-ownership';

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const ORPHAN_NAMES = ['a', 'b', 'c', 'd', 'e'];

let workspace: string;
let projectPath: string;

/** Five old folders under `.kangentic/<kind>`: no row names any, so all five are orphans of five. */
function populate(kind: 'tasks' | 'worktrees' | 'sessions', ageMs = ONE_DAY_MS): void {
  for (const name of ORPHAN_NAMES) {
    const folder = path.join(projectPath, '.kangentic', kind, name);
    fs.mkdirSync(folder, { recursive: true });
    const past = new Date(Date.now() - ageMs);
    fs.utimesSync(folder, past, past);
  }
}

/** Rows that name nothing on disk, as many as asked for, half of them archived. */
function sweep(taskCount = 0): Promise<void> {
  const rows = Array.from({ length: taskCount }, (_value, index) => ({ id: `row-${index}`, worktree_path: null, session_id: null }));
  const archivedCount = Math.floor(taskCount / 2);
  const noTasks = { list: () => rows.slice(archivedCount), listArchived: () => rows.slice(0, archivedCount) };
  const noSessions = { listAllSessionIds: () => [] };
  const noLiveSessions = { listSessions: () => [] };
  return pruneOrphanedDirectories(
    ownershipOf(projectPath),
    noTasks as never,
    noSessions as never,
    noLiveSessions as never,
  );
}

function reportedFolders(): string[] {
  return mockReportHandledError.mock.calls.map((call) => (call[1] as { folder: string }).folder);
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-sweep-report-'));
  projectPath = path.join(workspace, 'project');
  fs.mkdirSync(path.join(projectPath, '.kangentic'), { recursive: true });
  mockReportHandledError.mockClear();
  resetSweepRefusalReports();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.promises.rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('the refused orphan sweep report', () => {
  it('reports a refused folder once, however many project opens repeat the refusal', async () => {
    populate('tasks');

    await sweep();
    await sweep();
    await sweep();

    expect(reportedFolders()).toEqual(['task']);
    for (const name of ORPHAN_NAMES) expect(fs.existsSync(path.join(projectPath, '.kangentic', 'tasks', name))).toBe(true);
  });

  it('keeps one report per folder kind, so a second refused kind is not swallowed by the first', async () => {
    populate('tasks');
    populate('worktrees');

    await sweep();
    await sweep();

    expect([...reportedFolders()].sort()).toEqual(['task', 'worktree']);
  });

  it('reports again after the latch is reset, which is a new run', async () => {
    populate('tasks');

    await sweep();
    resetSweepRefusalReports();
    await sweep();

    expect(reportedFolders()).toEqual(['task', 'task']);
  });

  // Sentry DESKTOP-50 could not say which: a wrong database that passed the
  // ownership check, or leftovers of the right one.
  describe('what separates a wrong database from leftovers', () => {
    const HOUR_MS = 60 * 60 * 1000;

    function reportedSweep(): Record<string, unknown> {
      expect(mockReportHandledError).toHaveBeenCalledTimes(1);
      return (mockReportHandledError.mock.calls[0][2] as { orphan_sweep: Record<string, unknown> }).orphan_sweep;
    }

    it.each<[number, string]>([
      [0.5 * HOUR_MS, '<1h'],
      [2 * HOUR_MS, '1-24h'],
      [23 * HOUR_MS, '1-24h'],
      [25 * HOUR_MS, '1-7d'],
      [8 * ONE_DAY_MS, '7-30d'],
      [31 * ONE_DAY_MS, '>30d'],
    ])('buckets orphans %d ms old', async (ageMs, bucket) => {
      populate('tasks', ageMs);
      await sweep();
      expect(reportedSweep()).toEqual({ orphans: 5, directories: 5, newest_orphan_age: bucket, tasks: '0' });
    });

    it('takes the age from the newest orphan, not the oldest', async () => {
      populate('tasks', 40 * ONE_DAY_MS);
      const newer = new Date(Date.now() - 2 * HOUR_MS);
      fs.utimesSync(path.join(projectPath, '.kangentic', 'tasks', 'c'), newer, newer);
      await sweep();
      expect(reportedSweep().newest_orphan_age).toBe('1-24h');
    });

    it.each<[number, string]>([
      [0, '0'], [1, '1-4'], [4, '1-4'], [5, '5-19'], [19, '5-19'], [20, '20-99'], [99, '20-99'], [100, '>=100'],
    ])('buckets a database of %d tasks, archived ones included', async (taskCount, bucket) => {
      populate('tasks');
      await sweep(taskCount);
      expect(reportedSweep().tasks).toBe(bucket);
    });

    // Each folder kind reads the same count, archived rows included.
    it.each<['tasks' | 'worktrees' | 'sessions', string]>([
      ['worktrees', 'worktree'],
      ['sessions', 'session'],
      ['tasks', 'task'],
    ])('buckets the %s folder by the database\'s tasks too', async (kind, folder) => {
      populate(kind);
      await sweep(7);
      expect(reportedFolders()).toEqual([folder]);
      expect(reportedSweep().tasks).toBe('5-19');
    });

    // Sentry DESKTOP-89: 10 orphans of 10 folders, and nothing to say whose they were.
    describe('the counts of a refused worktree sweep', () => {
      interface Row { id: string; worktree_path: string | null; worktree_folder?: string | null; session_id: null }

      const worktreesFolder = (): string => path.join(projectPath, '.kangentic', 'worktrees');

      function runGit(directory: string, args: string[]): string {
        return execFileSync('git', args, { cwd: directory, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).toString();
      }

      function makeRepository(): void {
        runGit(projectPath, ['init', '-q', '-b', 'main']);
        runGit(projectPath, ['-c', 'user.email=dev@example.com', '-c', 'user.name=Dev', '-c', 'commit.gpgsign=false', 'commit', '-q', '--allow-empty', '-m', 'initial']);
      }

      function age(folder: string): void {
        const past = new Date(Date.now() - ONE_DAY_MS);
        fs.utimesSync(folder, past, past);
      }

      /** A worktree git made, marked with a task's id when one is given, as the host script marks it. */
      function gitWorktree(name: string, markedFor?: string): void {
        const folder = path.join(worktreesFolder(), name);
        runGit(projectPath, ['worktree', 'add', '-q', '--detach', folder]);
        if (markedFor) {
          const markFile = path.resolve(folder, runGit(folder, ['rev-parse', '--git-path', 'kangentic-task']).trim());
          fs.writeFileSync(markFile, `${markedFor}\n`);
        }
        age(folder);
      }

      function plainFolder(name: string): void {
        fs.mkdirSync(path.join(worktreesFolder(), name), { recursive: true });
        age(path.join(worktreesFolder(), name));
      }

      async function sweepRows(rows: Row[]): Promise<Record<string, unknown>> {
        await pruneOrphanedDirectories(
          ownershipOf(projectPath),
          { list: () => rows, listArchived: () => [] } as never,
          { listAllSessionIds: () => [] } as never,
          { listSessions: () => [] } as never,
        );
        return reportedSweep();
      }

      afterEach(() => setRemoteGitResolver(null));

      it('says what the rows name and what the orphans are', async () => {
        makeRepository();
        gitWorktree('1');
        gitWorktree('2', 'task-known');
        plainFolder('3');
        plainFolder('fix-acme-billing-1a2b3c4d');
        plainFolder('fix-acme-invoices-5e6f7a8b');
        gitWorktree('4', 'task-of-another-board');
        plainFolder('900');

        const context = await sweepRows([
          { id: 'task-live', worktree_path: path.join(worktreesFolder(), '900'), session_id: null },
          { id: 'task-unnamed', worktree_path: '/', session_id: null },
          { id: 'task-known', worktree_path: null, worktree_folder: '1', session_id: null },
        ]);

        expect(context).toEqual({
          orphans: 5,
          directories: 7,
          newest_orphan_age: '1-7d',
          tasks: '1-4',
          rows_with_path: 2,
          rows_unnamed: 1,
          orphans_in_worktree_folder: 1,
          orphans_numbered: 3,
          orphans_named: 2,
          orphans_listed_by_git: 2,
          orphans_marked: 1,
          kept_marked_elsewhere: 1,
          kept_mark_unreadable: 0,
          kept_foreign: 0,
        });
        expect(JSON.stringify(mockReportHandledError.mock.calls)).not.toMatch(/acme|task-/);
        expect(fs.readdirSync(worktreesFolder())).toHaveLength(7);
      });

      it('sends the rest when git cannot list the worktrees', async () => {
        populate('worktrees');

        const context = await sweepRows([]);

        expect(context).toMatchObject({ orphans: 5, orphans_listed_by_git: 'unknown', orphans_named: 5, orphans_marked: 0, kept_marked_elsewhere: 0 });
      });

      it('asks the host for a project on one, whose paths are not the ones here', async () => {
        for (const name of ['1', '2', '3', '4', '5']) plainFolder(name);
        const listing = ['/home/dev/project', '/home/dev/project/.kangentic/worktrees/2', '/home/dev/other/3']
          .map((worktree) => `worktree ${worktree}\nHEAD ${'a'.repeat(40)}\ndetached\n\n`).join('');
        const run = vi.fn(async () => ({ code: 0, stdout: Buffer.from(listing), stderr: '' }));
        setRemoteGitResolver(() => ({ run }) as unknown as RemoteGitRunner);

        const context = await sweepRows([]);

        expect(context.orphans_listed_by_git).toBe(1);
        expect(run).toHaveBeenCalledTimes(1);
      });

      it('works the counts out once, for the refusal it reports', async () => {
        for (const name of ['1', '2', '3', '4', '5']) plainFolder(name);
        const run = vi.fn(async () => ({ code: 0, stdout: Buffer.from(''), stderr: '' }));
        setRemoteGitResolver(() => ({ run }) as unknown as RemoteGitRunner);

        await sweep();
        await sweep();

        expect(run).toHaveBeenCalledTimes(1);
      });

      // A name Kangentic does not make is asked about before the refusal is known (#1396).
      it('asks git once for the folders with somebody else\'s name and the counts together', async () => {
        populate('worktrees');
        const run = vi.fn(async () => ({ code: 0, stdout: Buffer.from(''), stderr: '' }));
        setRemoteGitResolver(() => ({ run }) as unknown as RemoteGitRunner);

        expect(await sweepRows([])).toMatchObject({ orphans: 5, orphans_listed_by_git: 0 });

        expect(run).toHaveBeenCalledTimes(1);
      });

      it('starts no git for a sweep that is not refused', async () => {
        plainFolder('1');
        const run = vi.fn(async () => ({ code: 0, stdout: Buffer.from(''), stderr: '' }));
        setRemoteGitResolver(() => ({ run }) as unknown as RemoteGitRunner);

        await sweep();

        expect(run).not.toHaveBeenCalled();
        expect(mockReportHandledError).not.toHaveBeenCalled();
      });

      // Folders another board's tasks own are out of the question, on both sides of it: they
      // neither make a refusal nor hide that most of what is left would go.
      it('refuses on what is left once another board\'s worktrees are set aside', async () => {
        makeRepository();
        for (let index = 0; index < 6; index++) gitWorktree(`other-${index}`, `task-of-another-board-${index}`);
        populate('worktrees');

        expect(await sweepRows([])).toMatchObject({ orphans: 5, directories: 11, kept_marked_elsewhere: 6, kept_mark_unreadable: 0 });
      });

      // Six kept of eleven. Counted among the folders, they would hide that all five others would go.
      it('counts the checkouts it kept as somebody else\'s, and refuses on what is left', async () => {
        for (let index = 0; index < 6; index++) {
          const folder = path.join(worktreesFolder(), `other-${index}`);
          fs.mkdirSync(path.join(folder, '.git'), { recursive: true });
          age(folder);
        }
        for (const name of ['1', '2', '3', '4', '5']) plainFolder(name);

        expect(await sweepRows([])).toMatchObject({ orphans: 5, directories: 11, kept_foreign: 6 });
        expect(fs.readdirSync(worktreesFolder())).toHaveLength(11);
      });

      it('refuses on what is left once worktrees with an unreadable mark are kept', async () => {
        vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        for (let index = 0; index < 6; index++) {
          plainFolder(`unreadable-${index}`);
          const folder = path.join(worktreesFolder(), `unreadable-${index}`);
          const adminFolder = path.join(projectPath, 'admin', String(index));
          // A folder where the mark file should be fails the read on every OS, root included.
          fs.mkdirSync(path.join(adminFolder, 'kangentic-task'), { recursive: true });
          fs.writeFileSync(path.join(folder, '.git'), `gitdir: ${adminFolder}\n`);
          age(folder);
        }
        populate('worktrees');

        expect(await sweepRows([])).toMatchObject({ orphans: 5, directories: 11, kept_marked_elsewhere: 0, kept_mark_unreadable: 6 });
        expect(fs.readdirSync(worktreesFolder())).toHaveLength(11);
      });
    });

    it('keeps both out of the tags and the grouping', async () => {
      populate('tasks');
      await sweep(3);
      const [, tags, , fingerprint] = mockReportHandledError.mock.calls[0];
      expect(tags).toEqual({ source: 'orphan_sweep_refused', folder: 'task' });
      expect(fingerprint).toEqual(['orphan-sweep-refused', 'task']);
    });
  });
});
