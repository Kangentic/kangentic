/**
 * Two installations can share a project folder, and each numbers its tasks alike, so `worktrees/<n>`
 * can be another installation's worktree. Its git admin folder holds that task's id, and nothing
 * here may delete a folder marked for another task: not a creation, and not a cleanup.
 *
 * Real git, real folders and a real database, so each answer is read off the disk.
 *
 * Tier: Unit. Nothing Electron-specific is involved.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import type Database from 'better-sqlite3';
import { runProjectMigrations } from '../../src/main/db/migrations';
import { AutomationRunRepository } from '../../src/main/db/repositories/automation-run-repository';
import { SessionRepository } from '../../src/main/db/repositories/session-repository';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { TaskMoveRepository } from '../../src/main/db/repositories/task-move-repository';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import { clearFetchCache } from '../../src/main/git/fetch-throttle';
import { WorktreeNotOursError } from '../../src/main/git/remote-worktree';
import { WorktreeManager, prepareStaleWorktreeForCreation } from '../../src/main/git/worktree-manager';
import { runWorktreeCreation } from '../../src/main/git/worktree-creation-registry';
import { avoidFolderOfAnotherTask } from '../../src/main/git/worktree-task-mark';
import { ensureTaskWorktree } from '../../src/main/ipc/helpers/task-git';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import { cleanupStaleResources } from '../../src/main/transition-engine/resource-cleanup';
import { DEFAULT_CONFIG } from '../../src/shared/types';
import { openTestDatabase } from './helpers/test-database';
import { ownershipOf } from './helpers/verified-ownership';

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const OTHER_TASK_ID = 'ffff9999-0000-4000-8000-000000000000';

let workspace: string;
let projectPath: string;
let database: Database.Database;
let tasks: TaskRepository;
let swimlanes: SwimlaneRepository;

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, { cwd, windowsHide: true }).toString().trim();
}

function worktreeFolder(name: string | number): string {
  return path.join(projectPath, '.kangentic', 'worktrees', String(name));
}

/** A real worktree at `worktrees/<name>`, on a branch of its own, holding work nobody committed. */
function otherWorktree(name: string | number, mark: string | null | 'unreadable'): string {
  const folder = worktreeFolder(name);
  git(projectPath, ['worktree', 'add', '-q', '-b', `other-board-${name}`, folder, 'main']);
  fs.writeFileSync(path.join(folder, 'uncommitted.txt'), 'their work');
  fs.mkdirSync(path.join(folder, 'node_modules', 'left-pad'), { recursive: true });
  fs.writeFileSync(path.join(folder, 'node_modules', 'left-pad', 'index.js'), 'module.exports = 1;');
  const markFile = path.resolve(folder, git(folder, ['rev-parse', '--git-path', 'kangentic-task']));
  if (mark === 'unreadable') fs.mkdirSync(markFile);
  else if (mark !== null) fs.writeFileSync(markFile, `${mark}\n`);
  return folder;
}

function expectUntouched(folder: string): void {
  expect(fs.readFileSync(path.join(folder, 'uncommitted.txt'), 'utf-8')).toBe('their work');
  expect(fs.existsSync(path.join(folder, 'node_modules', 'left-pad', 'index.js'))).toBe(true);
}

beforeEach(() => {
  workspace = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'kangentic-taskmark-')));
  projectPath = path.join(workspace, 'project');
  fs.mkdirSync(projectPath);
  git(projectPath, ['init', '-q', '-b', 'main']);
  git(projectPath, ['config', 'user.email', 'dev@example.com']);
  git(projectPath, ['config', 'user.name', 'Dev']);
  git(projectPath, ['config', 'commit.gpgsign', 'false']);
  git(projectPath, ['config', 'core.autocrlf', 'false']);
  fs.writeFileSync(path.join(projectPath, '.gitignore'), '.kangentic/\nnode_modules/\n');
  git(projectPath, ['add', '-A']);
  git(projectPath, ['commit', '-q', '-m', 'initial']);
  database = openTestDatabase(path.join(workspace, 'project.db'));
  runProjectMigrations(database);
  tasks = new TaskRepository(database);
  swimlanes = new SwimlaneRepository(database);
  clearFetchCache();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  vi.restoreAllMocks();
  clearFetchCache();
  database.close();
  await fs.promises.rm(workspace, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

describe('avoidFolderOfAnotherTask', () => {
  const task = { id: 'aaaa1111-0000-4000-8000-000000000000', display_id: 5, worktree_path: null };

  it.each([
    ['marked for another task', OTHER_TASK_ID, '5-aaaa1111'],
    ['with a mark that cannot be read', 'unreadable', '5-aaaa1111'],
    ['marked for this task', task.id, undefined],
    ['with no mark', null, undefined],
  ] as const)('answers for a folder %s', async (_label, mark, expectedFolder) => {
    const folder = otherWorktree(5, mark);
    const candidate: Parameters<typeof avoidFolderOfAnotherTask>[0] = { ...task };

    await avoidFolderOfAnotherTask(candidate, projectPath);

    expect(candidate.worktree_folder).toBe(expectedFolder);
    expectUntouched(folder);
  });

  it('leaves a task unpinned when there is no folder at its number', async () => {
    const candidate: Parameters<typeof avoidFolderOfAnotherTask>[0] = { ...task };

    await avoidFolderOfAnotherTask(candidate, projectPath);

    expect(candidate.worktree_folder).toBeUndefined();
  });

  it('never moves a task that already has a folder', async () => {
    otherWorktree(5, OTHER_TASK_ID);
    const pinned = { ...task, worktree_folder: '5' };
    const recorded: Parameters<typeof avoidFolderOfAnotherTask>[0] = { ...task, worktree_path: worktreeFolder(5) };

    await avoidFolderOfAnotherTask(pinned, projectPath);
    await avoidFolderOfAnotherTask(recorded, projectPath);

    expect(pinned.worktree_folder).toBe('5');
    expect(recorded.worktree_folder).toBeUndefined();
  });
});

describe('a first creation beside a folder marked for another task', () => {
  it('leaves that folder whole and makes the worktree at the spare name', async () => {
    const task = tasks.create({ title: 'Mine', description: '', swimlane_id: swimlanes.listAll()[0].id });
    const theirs = otherWorktree(task.display_id, OTHER_TASK_ID);
    const context = {
      currentProjectPath: null,
      configManager: {
        getEffectiveConfig: () => ({ ...DEFAULT_CONFIG, git: { ...DEFAULT_CONFIG.git, worktreesEnabled: true } }),
      },
      boardConfigManager: { getDefaultBaseBranchForPath: () => undefined },
      mainWindow: { isDestroyed: () => false, webContents: { send: () => undefined } },
      projectRepo: { list: () => [] },
      sessionManager: { listSessions: () => [] },
    } as unknown as IpcContext;

    await ensureTaskWorktree(context, task, tasks, projectPath);

    const spare = worktreeFolder(`${task.display_id}-${task.id.slice(0, 8)}`);
    expectUntouched(theirs);
    expect(git(theirs, ['rev-parse', '--abbrev-ref', 'HEAD'])).toBe(`other-board-${task.display_id}`);
    expect(fs.existsSync(path.join(spare, '.git'))).toBe(true);
    const row = tasks.getById(task.id);
    expect(path.resolve(row?.worktree_path ?? '')).toBe(path.resolve(spare));
    expect(row?.worktree_folder).toBe(path.basename(spare));
  });
});

// A task pinned to the folder keeps its conversation under that path, so it cannot step aside.
describe('a task pinned to a folder marked for another task', () => {
  const pinnedTask = {
    id: 'bbbb2222-0000-4000-8000-000000000000',
    title: 'Pinned',
    display_id: 7,
    worktree_path: null,
    worktree_folder: '7',
    branch_name: null,
  };

  it('is refused its worktree, and nothing is deleted', async () => {
    const theirs = otherWorktree(7, OTHER_TASK_ID);
    const manager = new WorktreeManager(projectPath);

    await expect(manager.withLock(() => manager.createWorktree({ ...pinnedTask }, 'main')))
      .rejects.toBeInstanceOf(WorktreeNotOursError);

    expectUntouched(theirs);
  });

  it('has no stale folder to clear ahead of a creation, so its node_modules stays', async () => {
    const theirs = otherWorktree(7, OTHER_TASK_ID);

    await expect(prepareStaleWorktreeForCreation({ ...pinnedTask }, projectPath, { worktreesEnabled: true }))
      .resolves.toBe(false);

    expectUntouched(theirs);
  });

  it('still clears node_modules from an unmarked folder, its own leftover', async () => {
    const leftover = otherWorktree(7, null);

    await expect(prepareStaleWorktreeForCreation({ ...pinnedTask }, projectPath, { worktreesEnabled: true }))
      .resolves.toBe(true);

    expect(fs.existsSync(path.join(leftover, 'node_modules'))).toBe(false);
  });
});

describe('the To Do cleanup pass', () => {
  function cleanUp(): Promise<unknown> {
    return cleanupStaleResources(
      ownershipOf(projectPath),
      tasks,
      new TaskMoveRepository(database),
      swimlanes,
      new SessionRepository(database),
      { listSessions: () => [], kill: () => undefined, awaitExit: async () => undefined, remove: () => undefined } as never,
      new AutomationRunRepository(database),
    );
  }

  // The row names no folder until the creation is recorded, so only the guessed names can find it.
  it('leaves a task whole while a creation holds the folder it stepped aside to', async () => {
    const todoLane = swimlanes.listAll().find((lane) => lane.role === 'todo');
    const task = tasks.create({ title: 'Stepped aside', description: '', swimlane_id: todoLane?.id ?? '' });
    tasks.update({ id: task.id, branch_name: 'stepped-aside' });
    const theirs = otherWorktree(task.display_id, OTHER_TASK_ID);
    const spare = otherWorktree(`${task.display_id}-${task.id.slice(0, 8)}`, null);
    let finishCreation: () => void = () => undefined;
    const creation = runWorktreeCreation(spare, undefined, () => new Promise<void>((resolve) => { finishCreation = resolve; }));

    try {
      await cleanUp();
      expect(tasks.getById(task.id)?.branch_name).toBe('stepped-aside');
      expectUntouched(spare);
      expectUntouched(theirs);
    } finally {
      finishCreation();
      await creation;
    }

    // With the creation over, what it left is the task's own to clear.
    await cleanUp();
    expect(tasks.getById(task.id)?.branch_name).toBeNull();
    expect(fs.existsSync(spare)).toBe(false);
    expectUntouched(theirs);
  });

  it('leaves a numeric folder marked for another task, and removes an unmarked one', async () => {
    const todoLane = swimlanes.listAll().find((lane) => lane.role === 'todo');
    const first = tasks.create({ title: 'First', description: '', swimlane_id: todoLane?.id ?? '' });
    const second = tasks.create({ title: 'Second', description: '', swimlane_id: todoLane?.id ?? '' });
    const theirs = otherWorktree(first.display_id, OTHER_TASK_ID);
    const leftover = otherWorktree(second.display_id, null);

    await cleanUp();

    expectUntouched(theirs);
    expect(fs.existsSync(leftover)).toBe(false);
    // The orphan sweep runs in the same call and moves folders here. The To Do pass removed this one.
    expect(fs.existsSync(path.join(projectPath, '.kangentic', 'set-aside', 'worktrees'))).toBe(false);
  });
});
