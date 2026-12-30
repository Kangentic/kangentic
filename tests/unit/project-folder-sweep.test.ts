/**
 * The orphan sweep on a real folder and a real database. The incident's numbers
 * came from `pruneOrphanedDirectories` deleting everything no row named, so these
 * tests run it with nothing mocked between the sweep and the disk: an instance
 * that does not own a folder gets no proof, and what an owner clears can still be
 * put back.
 *
 * Tier: Unit. Nothing Electron-specific is involved.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import type Database from 'better-sqlite3';
import { runProjectMigrations } from '../../src/main/db/migrations';
import { SessionRepository } from '../../src/main/db/repositories/session-repository';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import { TaskMoveRepository } from '../../src/main/db/repositories/task-move-repository';
import { AutomationRunRepository } from '../../src/main/db/repositories/automation-run-repository';
import { cleanupStaleResourcesAsync, pruneOrphanedDirectories } from '../../src/main/transition-engine/resource-cleanup';
import { verifyProjectOwnership, type VerifiedOwnership } from '../../src/main/project-ownership/project-ownership';
import {
  SET_ASIDE_RETENTION_MS,
  moveIntoSetAside,
  purgeExpiredSetAside,
} from '../../src/main/project-ownership/set-aside';
import { asideTimeOf } from '../../src/main/git/removed-worktrees';
import { setRemoteGitResolver, type RemoteGitRunner } from '../../src/main/git/remote-git';
import { readTaskMark } from '../../src/main/git/worktree-task-mark';
import { makeSessionRecord } from './helpers/session-record-fixture';
import { openTestDatabase } from './helpers/test-database';
import { ownershipOf } from './helpers/verified-ownership';

const ONE_DAY_MS = 24 * 60 * 60 * 1000;
const sessionManager = { listSessions: () => [] };

let workspace: string;
let projectPath: string;
let kangentic: string;
let database: Database.Database;
let tasks: TaskRepository;
let sessions: SessionRepository;
let swimlaneId: string;

/** A folder past the sweep's grace, holding a file, as an old entry would. */
function oldFolder(relative: string, fileName = 'note.txt'): string {
  const folder = path.join(kangentic, relative);
  fs.mkdirSync(folder, { recursive: true });
  fs.writeFileSync(path.join(folder, fileName), 'real data');
  const past = new Date(Date.now() - ONE_DAY_MS);
  fs.utimesSync(folder, past, past);
  return folder;
}

function setAsideNames(kind: string): string[] {
  const root = path.join(kangentic, 'set-aside', kind);
  return fs.existsSync(root) ? fs.readdirSync(root) : [];
}

function sweep(ownership: VerifiedOwnership): Promise<void> {
  return pruneOrphanedDirectories(ownership, tasks, sessions, sessionManager as never);
}

beforeEach(() => {
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-sweep-'));
  projectPath = path.join(workspace, 'project');
  kangentic = path.join(projectPath, '.kangentic');
  fs.mkdirSync(kangentic, { recursive: true });
  database = openTestDatabase(path.join(workspace, 'project.db'));
  runProjectMigrations(database);
  tasks = new TaskRepository(database);
  sessions = new SessionRepository(database);
  swimlaneId = new SwimlaneRepository(database).listAll()[0].id;
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  database.close();
  await fs.promises.rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('the incident: a fresh database beside a populated .kangentic', () => {
  it('earns no proof, so no sweep can run and every folder stays', async () => {
    const entries = [
      oldFolder('worktrees/1003'),
      oldFolder('sessions/00779af3-9d51-4581-9ad8-927167febc51'),
      oldFolder('tasks/bc8be4d3-485d-475b-9bb4-d04810711229', 'attachment.png'),
    ];

    const standing = await verifyProjectOwnership(projectPath, path.join(workspace, 'project.db'), database, tasks, sessions);

    expect(standing.kind).not.toBe('owned');
    for (const entry of entries) expect(fs.existsSync(entry)).toBe(true);
  });
});

describe('an owner\'s sweep', () => {
  it('moves worktrees and task folders aside whole, attachments and uncommitted files included', async () => {
    const task = tasks.create({ title: 'Kept', description: '', swimlane_id: swimlaneId });
    oldFolder(path.join('tasks', task.id));
    const orphanTask = oldFolder('tasks/orphan-task', 'attachment.png');
    const orphanWorktree = oldFolder('worktrees/old', 'uncommitted.ts');

    await sweep(ownershipOf(projectPath));

    expect(fs.existsSync(orphanTask)).toBe(false);
    expect(fs.existsSync(orphanWorktree)).toBe(false);
    const [taskEntry] = setAsideNames('tasks');
    const [worktreeEntry] = setAsideNames('worktrees');
    expect(fs.readFileSync(path.join(kangentic, 'set-aside', 'tasks', taskEntry, 'attachment.png'), 'utf-8')).toBe('real data');
    expect(fs.readFileSync(path.join(kangentic, 'set-aside', 'worktrees', worktreeEntry, 'uncommitted.ts'), 'utf-8')).toBe('real data');
  });

  it('sets a deleted task\'s local artifacts aside, then purges them past the retention', async () => {
    const task = tasks.create({ title: 'Kept', description: '', swimlane_id: swimlaneId });
    const kept = oldFolder(path.join('artifacts', task.id, 'aaaaaaaaaaaa', 'v1'), 'index.html');
    const orphan = oldFolder('artifacts/0b8c1c43-1111-4222-8333-444455556666', 'index.html');

    await sweep(ownershipOf(projectPath));

    expect(fs.existsSync(kept)).toBe(true);
    expect(fs.existsSync(orphan)).toBe(false);
    const [entry] = setAsideNames('artifacts');
    expect(fs.readFileSync(path.join(kangentic, 'set-aside', 'artifacts', entry, 'index.html'), 'utf-8')).toBe('real data');

    const movedAt = asideTimeOf(entry) as number;
    expect(await purgeExpiredSetAside(ownershipOf(projectPath), movedAt + SET_ASIDE_RETENTION_MS)).toBe(1);
    expect(setAsideNames('artifacts')).toEqual([]);
  });

  it('deletes an orphaned session folder, which holds nothing a person cannot rebuild', async () => {
    const orphan = oldFolder('sessions/dead-session');

    await sweep(ownershipOf(projectPath));

    expect(fs.existsSync(orphan)).toBe(false);
    expect(setAsideNames('sessions')).toEqual([]);
  });

  it('leaves a populated folder alone when its database names almost none of it', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const task = tasks.create({ title: 'One row', description: '', swimlane_id: swimlaneId });
    oldFolder(path.join('tasks', task.id));
    const orphans = ['a', 'b', 'c', 'd', 'e'].map((name) => oldFolder(`tasks/${name}`));

    await sweep(ownershipOf(projectPath));

    for (const orphan of orphans) expect(fs.existsSync(orphan)).toBe(true);
    expect(setAsideNames('tasks')).toEqual([]);
  });
});

// Two installations can share a folder on a host, and each board knows only its own tasks. The
// host script marks every worktree it makes with its task's id (Sentry DESKTOP-89, #1194).
describe('a worktree marked with a task\'s id', () => {
  /** An old worktree folder whose `.git` file names an admin folder, holding `mark` when given. */
  function markedWorktree(name: string, mark: string | null, options: { relative?: boolean } = {}): { folder: string; markFile: string } {
    const folder = oldFolder(path.join('worktrees', name));
    const adminFolder = path.join(projectPath, '.git', 'worktrees', name);
    fs.mkdirSync(adminFolder, { recursive: true });
    const markFile = path.join(adminFolder, 'kangentic-task');
    if (mark !== null) fs.writeFileSync(markFile, mark);
    fs.writeFileSync(path.join(folder, '.git'), `gitdir: ${options.relative ? path.relative(folder, adminFolder) : adminFolder}\n`);
    const past = new Date(Date.now() - ONE_DAY_MS);
    fs.utimesSync(folder, past, past);
    return { folder, markFile };
  }

  it.each([['an absolute', false], ['a relative', true]])('stays when no task here has that id, through %s .git path', async (_label, relative) => {
    const { folder } = markedWorktree('5', 'task-of-another-board\n', { relative });
    const unmarked = oldFolder('worktrees/6');

    await sweep(ownershipOf(projectPath));

    expect(fs.existsSync(folder)).toBe(true);
    expect(fs.existsSync(unmarked)).toBe(false);
    expect(setAsideNames('worktrees')).toHaveLength(1);
  });

  it('is set aside when the mark names a task here, or says nothing', async () => {
    const task = tasks.create({ title: 'Kept', description: '', swimlane_id: swimlaneId });
    const known = markedWorktree('1', `${task.id}\n`).folder;
    const empty = markedWorktree('2', '\n').folder;
    const none = markedWorktree('3', null).folder;

    await sweep(ownershipOf(projectPath));

    for (const folder of [known, empty, none]) expect(fs.existsSync(folder)).toBe(false);
    expect(setAsideNames('worktrees')).toHaveLength(3);
  });

  it('stays when the mark is there and cannot be read', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { folder, markFile } = markedWorktree('5', null);
    // A folder where the file should be fails the read on every OS, root included.
    fs.mkdirSync(markFile);

    await sweep(ownershipOf(projectPath));

    expect(fs.existsSync(folder)).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('EISDIR'));
  });

  /** Back past the sweep's grace, which writing into the folder reset. */
  function age(folder: string): void {
    const past = new Date(Date.now() - ONE_DAY_MS);
    fs.utimesSync(folder, past, past);
  }

  it('reads the mark inside a whole clone\'s own .git folder', async () => {
    const marked = oldFolder('worktrees/5');
    fs.mkdirSync(path.join(marked, '.git'));
    fs.writeFileSync(path.join(marked, '.git', 'kangentic-task'), 'task-of-another-board\n');
    const unmarked = oldFolder('worktrees/6');
    fs.mkdirSync(path.join(unmarked, '.git'));
    age(marked);
    age(unmarked);

    await sweep(ownershipOf(projectPath));

    expect(fs.existsSync(marked)).toBe(true);
    expect(fs.existsSync(unmarked)).toBe(false);
    expect(setAsideNames('worktrees')).toHaveLength(1);
  });

  // The sweep itself keeps such a folder for its unreadable link record, so the reader is asked.
  it('reads a .git file with no gitdir line as unmarked', async () => {
    const folder = oldFolder('worktrees/5');
    fs.writeFileSync(path.join(folder, '.git'), 'not a pointer\n');

    await expect(readTaskMark(folder)).resolves.toBeNull();
  });

  // WSL and Windows can share a folder. This system cannot follow the other's path to the mark.
  it('stays when its .git file names a folder in the other operating system\'s form', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const otherForm = process.platform === 'win32' ? '/mnt/c/shared/.git/worktrees/5' : 'C:/shared/.git/worktrees/5';
    const folder = oldFolder('worktrees/5');
    fs.writeFileSync(path.join(folder, '.git'), `gitdir: ${otherForm}\n`);
    age(folder);

    await sweep(ownershipOf(projectPath));

    expect(fs.existsSync(folder)).toBe(true);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('another operating system'));
  });

  it.each([
    ['win32', '/mnt/c/shared/.git/worktrees/5'],
    ['linux', 'C:/shared/.git/worktrees/5'],
  ] as const)('cannot be read on %s through the path %s', async (platform, gitDirectory) => {
    const folder = oldFolder('worktrees/5');
    fs.writeFileSync(path.join(folder, '.git'), `gitdir: ${gitDirectory}\n`);

    await expect(readTaskMark(folder, platform)).rejects.toThrow('another operating system');
  });

  // A UNC-like path starts with a slash too, and Windows writes it.
  it('is read on win32 through a path that starts with two slashes', async () => {
    const { folder } = markedWorktree('5', 'task-of-another-board\n');
    const adminFolder = path.join(projectPath, '.git', 'worktrees', '5');
    // A local path in that form, so no network share is looked up.
    const twoSlashForm = process.platform === 'win32' ? `//?/${adminFolder.replace(/\\/g, '/')}` : `/${adminFolder}`;
    fs.writeFileSync(path.join(folder, '.git'), `gitdir: ${twoSlashForm}\n`);

    await expect(readTaskMark(folder, 'win32')).resolves.toBe('task-of-another-board');
  });
});

// Sentry DESKTOP-89 (#1396): an agent's `git worktree add ../name` sits beside the task worktrees,
// and no row names it. Real git starts are slow on a loaded Windows machine, past the default 5 seconds.
describe('a git worktree Kangentic did not make', { timeout: 30_000 }, () => {
  const worktreesFolder = (): string => path.join(kangentic, 'worktrees');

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

  /** A worktree git made a day ago, holding a file nobody committed. */
  function gitWorktree(name: string): string {
    const folder = path.join(worktreesFolder(), name);
    runGit(projectPath, ['worktree', 'add', '-q', '--detach', folder]);
    fs.writeFileSync(path.join(folder, 'uncommitted.ts'), 'real work');
    age(folder);
    return folder;
  }

  function expectUntouched(folder: string): void {
    expect(fs.readFileSync(path.join(folder, 'uncommitted.ts'), 'utf-8')).toBe('real work');
  }

  // A later guard also keeps a folder whose link record cannot be read, so the log says which one did.
  function expectKeptBecause(name: string, reason: string): void {
    expect(console.log).toHaveBeenCalledWith(`[RESOURCE_CLEANUP] Kept worktree directory ${name}: ${reason}`);
  }

  const HAS_GIT_ENTRY = 'it has a .git, and Kangentic does not use that name';
  const HOLDS_WORKTREE = 'it holds a git worktree Kangentic did not make';

  afterEach(() => setRemoteGitResolver(null));

  it('stays in place with its uncommitted file, and git still has it', async () => {
    makeRepository();
    const folder = gitWorktree('spike-login');

    await sweep(ownershipOf(projectPath));

    expectUntouched(folder);
    expect(setAsideNames('worktrees')).toEqual([]);
    const listing = runGit(projectPath, ['worktree', 'list', '--porcelain']);
    expect(listing).toContain('/worktrees/spike-login');
    // Git goes on listing a worktree that was moved away, and marks it prunable.
    expect(listing).not.toContain('prunable');
  });

  it('stays when it sits in a folder of its own, as `git worktree add ../fix/login` makes it', async () => {
    makeRepository();
    const folder = gitWorktree(path.join('fix', 'login'));
    age(path.join(worktreesFolder(), 'fix'));

    await sweep(ownershipOf(projectPath));

    expectUntouched(folder);
  });

  it.each(['7', '7-1a2b3c4d', 'fix-login-1a2b3c4d'])('is told from a leftover of ours named %s, which is set aside though git lists it', async (name) => {
    makeRepository();
    const leftover = gitWorktree(name);

    await sweep(ownershipOf(projectPath));

    expect(fs.existsSync(leftover)).toBe(false);
    expect(setAsideNames('worktrees')).toHaveLength(1);
  });

  it('is told from a folder git does not list, which is set aside though its name begins a worktree\'s', async () => {
    makeRepository();
    const kept = gitWorktree(path.join('fix-ups', 'login'));
    age(path.join(worktreesFolder(), 'fix-ups'));
    const unlisted = [oldFolder('worktrees/notes'), oldFolder('worktrees/fix')];

    await sweep(ownershipOf(projectPath));

    expectUntouched(kept);
    expectKeptBecause('fix-ups', HOLDS_WORKTREE);
    expect(unlisted.filter((folder) => fs.existsSync(folder))).toEqual([]);
    expect(setAsideNames('worktrees')).toHaveLength(2);
  });

  it('stays by its own .git, so it needs no answer from git', async () => {
    makeRepository();
    const folder = gitWorktree('spike-login');
    // Git fails on this config. A missing .git would not do, since a later guard keeps that folder.
    fs.writeFileSync(path.join(projectPath, '.git', 'config'), '[not a config');

    await sweep(ownershipOf(projectPath));

    expectUntouched(folder);
    expectKeptBecause('spike-login', HAS_GIT_ENTRY);
  });

  it('stays when its real path cannot be read, which is not git leaving it out', async () => {
    // Spelled the way git prints it, so the paths match with no links resolved.
    projectPath = fs.realpathSync.native(projectPath);
    kangentic = path.join(projectPath, '.kangentic');
    makeRepository();
    // Nested, since a folder with its own .git is kept with no path resolved.
    const folder = gitWorktree(path.join('fix', 'login'));
    age(path.join(worktreesFolder(), 'fix'));
    const realpath = vi.spyOn(fs.promises, 'realpath')
      .mockRejectedValue(Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }));
    syncBuiltinESMExports();
    try {
      await sweep(ownershipOf(projectPath));
      expect(realpath).toHaveBeenCalled();
    } finally {
      realpath.mockRestore();
      syncBuiltinESMExports();
    }

    expectUntouched(folder);
    expectKeptBecause('fix', HOLDS_WORKTREE);
  });

  it('stays when its .git cannot be asked about, which does not show there is none', async () => {
    const folder = oldFolder('worktrees/notes');
    const gitEntry = path.join(folder, '.git');
    const originalLstat = fs.promises.lstat;
    const lstat = vi.spyOn(fs.promises, 'lstat').mockImplementation(((target: fs.PathLike, options?: fs.StatOptions) => (
      target === gitEntry
        ? Promise.reject(Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' }))
        : originalLstat(target, options)
    )) as typeof fs.promises.lstat);
    syncBuiltinESMExports();
    try {
      await sweep(ownershipOf(projectPath));
    } finally {
      lstat.mockRestore();
      syncBuiltinESMExports();
    }

    expect(fs.existsSync(folder)).toBe(true);
    expectKeptBecause('notes', HAS_GIT_ENTRY);
  });

  it('stays when the project was opened through a link, and git lists the real path', async () => {
    projectPath = fs.realpathSync.native(projectPath);
    kangentic = path.join(projectPath, '.kangentic');
    makeRepository();
    const folder = gitWorktree(path.join('fix', 'login'));
    age(path.join(worktreesFolder(), 'fix'));
    const link = path.join(workspace, 'linked-project');
    fs.symlinkSync(projectPath, link, 'junction');

    await sweep(ownershipOf(link));

    expectUntouched(folder);
    expectKeptBecause('fix', HOLDS_WORKTREE);
  });

  it('stays after its project folder moved, though git lists it at the old path', async () => {
    makeRepository();
    gitWorktree(path.join('fix', 'login'));
    age(path.join(worktreesFolder(), 'fix'));
    const relocated = path.join(workspace, 'relocated');
    fs.renameSync(projectPath, relocated);
    projectPath = relocated;
    kangentic = path.join(projectPath, '.kangentic');

    await sweep(ownershipOf(projectPath));

    expectUntouched(path.join(worktreesFolder(), 'fix', 'login'));
    expectKeptBecause('fix', HOLDS_WORKTREE);
  });

  it('stays when it is another repository\'s checkout, which git does not list here', async () => {
    runGit(projectPath, ['init', '-q']);
    const folder = oldFolder('worktrees/other-repo', 'uncommitted.ts');
    fs.writeFileSync(path.join(folder, 'uncommitted.ts'), 'real work');
    runGit(folder, ['init', '-q']);
    age(folder);

    await sweep(ownershipOf(projectPath));

    expectUntouched(folder);
    expectKeptBecause('other-repo', HAS_GIT_ENTRY);
  });

  const hostLists = (worktree: string) => () => Promise.resolve({
    code: 0,
    stdout: Buffer.from(`worktree /home/dev/project\n\nworktree /home/dev/project/.kangentic/worktrees/${worktree}\n\n`),
    stderr: '',
  });

  // The folders here are stand-ins for the host's, so an empty one proves nothing.
  it.each([
    [
      'the host cannot answer', 'spike-login', () => Promise.reject(new Error('the host did not answer')),
      'git could not say whether it is a worktree, and Kangentic does not use that name',
    ],
    ['the host lists it', 'spike-login', hostLists('spike-login'), 'git lists it as a worktree, and Kangentic did not make it'],
    ['the host lists a worktree inside it', 'fix', hostLists('fix/login'), HOLDS_WORKTREE],
  ])('stays on an SSH project when %s', async (_label, name, run, reason) => {
    const standIn = oldFolder(path.join('worktrees', name));
    setRemoteGitResolver(() => ({ run }) as unknown as RemoteGitRunner);

    await sweep(ownershipOf(projectPath));

    expect(fs.existsSync(standIn)).toBe(true);
    expectKeptBecause(name, reason);
  });

  it('counts on neither side of the refusal', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    // A folder with a .git is kept without git, so no worktree has to be made for each.
    const kept = Array.from({ length: 6 }, (_value, index) => {
      const folder = oldFolder(`worktrees/spike-${index}`);
      fs.mkdirSync(path.join(folder, '.git'));
      fs.writeFileSync(path.join(folder, 'uncommitted.ts'), 'real work');
      age(folder);
      return folder;
    });
    const leftovers = ['1', '2'].map((name) => oldFolder(`worktrees/${name}`));

    // Eight unnamed folders of eight, and only two are orphans: no refusal.
    await sweep(ownershipOf(projectPath));
    expect(leftovers.filter((folder) => fs.existsSync(folder))).toEqual([]);

    // Five orphans of eleven folders, and five of the five that are left: a refusal.
    const many = ['3', '4', '5', '6', '7'].map((name) => oldFolder(`worktrees/${name}`));
    await sweep(ownershipOf(projectPath));
    expect(many.filter((folder) => !fs.existsSync(folder))).toEqual([]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('Refused to clear 5 of 5 worktree directories'));

    kept.forEach(expectUntouched);
  });

  it('costs no git when every orphan has a name Kangentic makes', async () => {
    const leftovers = ['7', '7-1a2b3c4d', 'fix-login-1a2b3c4d'].map((name) => oldFolder(`worktrees/${name}`));
    const run = vi.fn(async () => ({ code: 0, stdout: Buffer.from(''), stderr: '' }));
    setRemoteGitResolver(() => ({ run }) as unknown as RemoteGitRunner);

    await sweep(ownershipOf(projectPath));

    expect(leftovers.filter((folder) => fs.existsSync(folder))).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });
});

// Sentry DESKTOP-50: the To Do pass deleted the rows and left the folders, in the
// same cold open whose sweep then refused to clear them.
describe('the To Do pass and the sweep, in one cold open', () => {
  it('leaves nothing to refuse after the pass resets five tasks with two sessions each', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const todoLane = new SwimlaneRepository(database).listAll().find((lane) => lane.role === 'todo');
    const folders: string[] = [];
    for (let index = 0; index < 5; index++) {
      const task = tasks.create({ title: `Stale ${index}`, description: '', swimlane_id: todoLane?.id ?? '' });
      const rows = [
        { id: `older-${index}`, status: 'exited', startedAt: '2026-11-20T10:00:00.000Z' },
        { id: `paused-${index}`, status: 'suspended', startedAt: '2026-11-21T10:00:00.000Z' },
      ] as const;
      for (const row of rows) {
        sessions.insert(makeSessionRecord({
          id: row.id, task_id: task.id, agent_session_id: null, cwd: projectPath, status: row.status, started_at: row.startedAt,
        }));
        folders.push(oldFolder(path.join('sessions', row.id)));
      }
      tasks.update({ id: task.id, session_id: `paused-${index}` });
    }

    await cleanupStaleResourcesAsync(
      ownershipOf(projectPath),
      tasks,
      new TaskMoveRepository(database),
      new SwimlaneRepository(database),
      sessions,
      { ...sessionManager, kill: () => undefined, awaitExit: async () => undefined, remove: () => undefined } as never,
      new AutomationRunRepository(database),
      () => undefined,
      { stoppingEnabled: () => false, onReport: () => undefined },
    );

    expect(sessions.listAllSessionIds()).toEqual([]);
    expect(folders.filter((folder) => fs.existsSync(folder))).toEqual([]);
    expect(warn.mock.calls.filter((call) => String(call[0]).includes('Refused to clear'))).toEqual([]);
  });
});

describe('an owner\'s cold-open cleanup', () => {
  it('removes a phone upload a quit left unused past a day', async () => {
    const begunAt = Date.now() - 2 * ONE_DAY_MS;
    const upload = path.join(kangentic, 'uploads', `${begunAt.toString(36)}-AAAAAAAAAAAAAAAAAAAAAA`);
    fs.mkdirSync(upload, { recursive: true });
    fs.writeFileSync(path.join(upload, 'photo.jpg'), 'bytes');

    await cleanupStaleResourcesAsync(
      ownershipOf(projectPath),
      tasks,
      new TaskMoveRepository(database),
      new SwimlaneRepository(database),
      sessions,
      { ...sessionManager, kill: () => undefined, awaitExit: async () => undefined, remove: () => undefined } as never,
      new AutomationRunRepository(database),
      () => undefined,
      { stoppingEnabled: () => false, onReport: () => undefined },
    );

    expect(fs.existsSync(upload)).toBe(false);
  });
});

describe('moveIntoSetAside', () => {
  it('keeps the folder and reports null when the move fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const missing = path.join(kangentic, 'tasks', 'already-gone');

    expect(await moveIntoSetAside(projectPath, 'tasks', missing)).toBeNull();
  });

  it('gives each move its own name, with its time in it', async () => {
    const before = Date.now();
    const first = await moveIntoSetAside(projectPath, 'tasks', oldFolder('tasks/same-name'));
    const second = await moveIntoSetAside(projectPath, 'tasks', oldFolder('tasks/same-name'));

    expect(first).not.toBe(second);
    expect(asideTimeOf(path.basename(first as string))).toBeGreaterThanOrEqual(before);
  });
});

describe('purgeExpiredSetAside', () => {
  it('deletes what has been set aside past its retention and keeps the rest', async () => {
    const moved = await moveIntoSetAside(projectPath, 'tasks', oldFolder('tasks/older'));
    const movedAt = asideTimeOf(path.basename(moved as string)) as number;

    expect(await purgeExpiredSetAside(ownershipOf(projectPath), movedAt + SET_ASIDE_RETENTION_MS - 1)).toBe(0);
    expect(fs.existsSync(moved as string)).toBe(true);

    expect(await purgeExpiredSetAside(ownershipOf(projectPath), movedAt + SET_ASIDE_RETENTION_MS)).toBe(1);
    expect(fs.existsSync(moved as string)).toBe(false);
  });

  it('keeps a name it did not write', async () => {
    const handMade = path.join(kangentic, 'set-aside', 'tasks', 'restore-me');
    fs.mkdirSync(handMade, { recursive: true });

    await purgeExpiredSetAside(ownershipOf(projectPath), Date.now() + 10 * SET_ASIDE_RETENTION_MS);

    expect(fs.existsSync(handMade)).toBe(true);
  });

  it('keeps a name that fits the pattern but whose "time" is a word, however late it is', async () => {
    // "notes" reads as a base-36 number far before 2026, so it was never a move time.
    const handMade = path.join(kangentic, 'set-aside', 'tasks', 'draft-notes-abcdef');
    fs.mkdirSync(handMade, { recursive: true });

    expect(asideTimeOf('draft-notes-abcdef')).toBeNull();
    await purgeExpiredSetAside(ownershipOf(projectPath), Date.now() + 1000 * SET_ASIDE_RETENTION_MS);

    expect(fs.existsSync(handMade)).toBe(true);
  });

  it('is a no-op with nothing set aside', async () => {
    await expect(purgeExpiredSetAside(ownershipOf(projectPath))).resolves.toBe(0);
  });
});
