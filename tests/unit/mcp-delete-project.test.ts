/**
 * `kangentic_delete_project` (GitHub #1075): an agent deletes a project after
 * the user's yes.
 *
 * What a user loses if this breaks: a whole project with its worktrees gone
 * without their yes, or with one, but along with uncommitted work, a running
 * agent, or another install's files that nobody told them about.
 *
 * Real tool, resolver, guards, repositories, SQLite and git. Three things are
 * stand-ins: the answer read from the conversation (running-work-approval.test.ts),
 * the delete itself (the project-delete-*.test.ts files), and the sessions.
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  globalDb: null as unknown,
  databases: new Map<string, unknown>(),
  resolveDeedApproval: vi.fn(),
  deleteProject: vi.fn(),
  dataDir: '',
}));
vi.mock('../../src/main/db/database', () => ({
  getGlobalDb: () => hoisted.globalDb,
  getProjectDb: (projectId: string) => hoisted.databases.get(projectId),
  getOpenProjectDb: (projectId: string) => hoisted.databases.get(projectId) ?? null,
  getExistingProjectDb: (projectId: string) => hoisted.databases.get(projectId) ?? null,
  peekProjectDb: () => null,
  projectDbPath: (projectId: string) => `${hoisted.dataDir}/${projectId}.db`,
}));
vi.mock('../../src/main/agent/mcp-project-context', () => ({ buildCommandContextForProject: (_context: unknown, projectId: string) => ({ projectId }) }));
vi.mock('../../src/main/running-work-approval/owner-approval', () => ({ resolveDeedApproval: hoisted.resolveDeedApproval }));
vi.mock('../../src/main/ipc/handlers/projects', () => ({ deleteProject: hoisted.deleteProject }));

import type { CommandContext } from '../../src/main/agent/commands';
import { RequestResolver } from '../../src/main/agent/mcp-http/project-resolver';
import { registerProjectTools } from '../../src/main/agent/mcp-http/project-tools';
import { runGlobalMigrations } from '../../src/main/db/migrations/global-schema';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { BacklogRepository } from '../../src/main/db/repositories/backlog-repository';
import { ProjectRepository } from '../../src/main/db/repositories/project-repository';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import { WorkflowRepository } from '../../src/main/db/repositories/workflow-repository';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { ApprovalDeed } from '../../src/main/running-work-approval/owner-approval';
import { IPC } from '../../src/shared/ipc-channels';
import type { WorkflowDraftTask } from '../../src/shared/types';
import { verdictsOfYes } from './helpers/deed-verdicts';
import { openTestDatabase } from './helpers/test-database';

type ToolHandler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;

describe('kangentic_delete_project', () => {
  let root: string;
  let projectRepo: ProjectRepository;
  let ipcContext: IpcContext;
  let busyProjects: Set<string>;
  let callerProjectId: string;
  let pushed: string[];
  let storefront: string;
  let mobile: string;
  let mobilePath: string;
  let remove: (args?: Record<string, unknown>) => Promise<string>;

  function addProject(name: string): string {
    const projectPath = path.join(root, name);
    fs.mkdirSync(projectPath);
    const { id } = projectRepo.create({ name, path: projectPath });
    const db = openTestDatabase();
    runProjectMigrations(db);
    hoisted.databases.set(id, db);
    return id;
  }
  const dbOf = (projectId: string): Database.Database => hoisted.databases.get(projectId) as Database.Database;
  function addTask(projectId: string, title: string): string {
    const [column] = new SwimlaneRepository(dbOf(projectId)).listAll();
    return new TaskRepository(dbOf(projectId)).create({ title, description: '', swimlane_id: column.id }).id;
  }
  function git(cwd: string, ...args: string[]): void {
    execFileSync('git', ['-c', 'user.name=Dev', '-c', 'user.email=dev@example.com', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' });
  }
  function initRepo(): void {
    git(mobilePath, 'init', '-b', 'main');
    fs.writeFileSync(path.join(mobilePath, 'app.ts'), 'export {};\n');
    fs.writeFileSync(path.join(mobilePath, '.gitignore'), '.kangentic/\nignored.log\n');
    git(mobilePath, 'add', '.');
    git(mobilePath, 'commit', '-m', 'First');
  }
  function addWorktree(name: string, folder = 'worktrees'): string {
    const worktree = path.join(mobilePath, '.kangentic', folder, name);
    git(mobilePath, 'worktree', 'add', '-b', `task-${name}`, worktree);
    return worktree;
  }
  const deeds = (): ApprovalDeed[] => hoisted.resolveDeedApproval.mock.calls.map((args) => args[2] as ApprovalDeed);
  async function expectRefused(reason: string): Promise<void> {
    await expect(remove()).rejects.toThrow(reason);
    expect(hoisted.deleteProject).not.toHaveBeenCalled();
    // A refusal that comes before the question never asks one.
    expect(deeds()).toEqual([]);
  }

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-delete-project-'));
    hoisted.dataDir = path.join(root, 'data');
    fs.mkdirSync(hoisted.dataDir);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const globalDb = openTestDatabase();
    runGlobalMigrations(globalDb);
    hoisted.globalDb = globalDb;
    projectRepo = new ProjectRepository();
    mobile = addProject('mobile');
    mobilePath = path.join(root, 'mobile');
    storefront = addProject('storefront');
    busyProjects = new Set();
    callerProjectId = storefront;
    pushed = [];
    ipcContext = {
      projectRepo,
      currentProjectId: storefront,
      sessionManager: {
        getSession: () => ({ projectId: callerProjectId }),
        hasLiveOrStartingSessionInProject: (projectId: string) => busyProjects.has(projectId),
      },
      mainWindow: { isDestroyed: () => false, webContents: { send: (channel: string) => { pushed.push(channel); } } },
    } as unknown as IpcContext;
    hoisted.resolveDeedApproval.mockReset().mockResolvedValue({ kind: 'approved' });
    hoisted.deleteProject.mockReset().mockImplementation(async (_context: unknown, projectId: string, onRowDeleted: () => void) => {
      projectRepo.delete(projectId);
      onRowDeleted();
      return { folderLeft: null };
    });
    const handlers = new Map<string, ToolHandler>();
    const server = { registerTool: (name: string, _config: unknown, handler: ToolHandler) => { handlers.set(name, handler); } } as never;
    const resolver = new RequestResolver({
      ipcContext,
      defaultContext: { projectId: storefront, getProjectDb: () => dbOf(storefront) } as unknown as CommandContext,
      defaultProjectId: storefront,
      defaultProjectName: 'storefront',
    });
    registerProjectTools(server, resolver, 'session-1');
    remove = async (args = { project: 'mobile' }) => (await handlers.get('kangentic_delete_project')!(args)).content[0].text;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const db of [hoisted.globalDb, ...hoisted.databases.values()]) (db as Database.Database).close();
    hoisted.databases.clear();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  describe('the user\'s yes', () => {
    it('deletes nothing without one, and the question says what goes and what stays', async () => {
      initRepo();
      addWorktree('1');
      addTask(mobile, 'Open');
      new TaskRepository(dbOf(mobile)).archive(addTask(mobile, 'Finished'));
      new BacklogRepository(dbOf(mobile)).create({ title: 'Later' });
      hoisted.resolveDeedApproval.mockResolvedValue({ kind: 'unapproved', reply: 'Ask them.' });

      await expect(remove()).rejects.toThrow('Ask them.');

      expect(hoisted.deleteProject).not.toHaveBeenCalled();
      const [deed] = deeds();
      expect(deed.question).toBe(
        `This deletes the project "mobile" at ${mobilePath}, with its 1 board, 2 tasks, 1 backlog item, 1 worktree. `
        + 'The repository and its branches stay.\nDo you want to delete it?',
      );
      expect(deed).toMatchObject({ verb: 'delete', names: [{ kind: 'project', name: 'mobile' }, { kind: 'folder', path: mobilePath }] });
      expect(verdictsOfYes(deed)).toEqual(['approved', 'approved']);
    });

    it('deletes that project alone once they say it, and the left panel is told', async () => {
      expect(await remove()).toContain('Deleted project "mobile".');
      expect(projectRepo.list().map((project) => project.name)).toEqual(['storefront']);
      expect(pushed).toEqual([IPC.PROJECT_LIST_CHANGED]);
    });

    it('asks again when a task came in while they were answering', async () => {
      hoisted.resolveDeedApproval
        .mockImplementationOnce(async () => { addTask(mobile, 'New'); return { kind: 'approved' }; })
        .mockResolvedValue({ kind: 'unapproved', reply: 'Ask them again.' });
      await expect(remove()).rejects.toThrow('Ask them again.');
      expect(deeds()[1].question).toContain('1 task');
      expect(hoisted.deleteProject).not.toHaveBeenCalled();
    });

    it('checks every guard again after it', async () => {
      hoisted.resolveDeedApproval.mockImplementation(async () => { busyProjects.add(mobile); return { kind: 'approved' }; });
      await expect(remove()).rejects.toThrow('is running in "mobile"');
      expect(hoisted.deleteProject).not.toHaveBeenCalled();
    });

    it('names the folder another program kept', async () => {
      hoisted.deleteProject.mockResolvedValue({ folderLeft: { path: path.join(mobilePath, '.kangentic'), reported: false } });
      expect(await remove()).toContain(path.join(mobilePath, '.kangentic'));
    });

    it('tells the left panel when the delete stops partway', async () => {
      hoisted.deleteProject.mockRejectedValue(new Error('disk I/O error'));
      await expect(remove()).rejects.toThrow('disk I/O error');
      expect(pushed).toEqual([IPC.PROJECT_LIST_CHANGED]);
    });
  });

  describe('which project', () => {
    it('refuses the project the connection is for, and the one the caller runs in', async () => {
      await expect(remove({ project: 'storefront' })).rejects.toThrow('an agent cannot delete the project it works in');
      callerProjectId = mobile;
      await expectRefused('an agent cannot delete the project it works in');
    });

    it('refuses the project open in Kangentic', async () => {
      ipcContext.currentProjectId = mobile;
      await expectRefused('is the project open in Kangentic');
    });

    it('never falls back to a project when the name is blank or unknown', async () => {
      await expect(remove({ project: ' ' })).rejects.toThrow('Pass the project to delete.');
      await expect(remove({ project: 'nope' })).rejects.toThrow();
      expect(hoisted.deleteProject).not.toHaveBeenCalled();
    });

    it('refuses a folder another install owns, and leaves its marker as it was', async () => {
      const otherDatabase = path.join(root, 'other-install.db');
      fs.writeFileSync(otherDatabase, '');
      fs.mkdirSync(path.join(mobilePath, '.kangentic'));
      const markerPath = path.join(mobilePath, '.kangentic', 'project-owner.json');
      const marker = JSON.stringify({ token: 'theirs', database: otherDatabase, projectPath: mobilePath });
      fs.writeFileSync(markerPath, marker);
      await expectRefused('belongs to another Kangentic install');
      expect(fs.readFileSync(markerPath, 'utf-8')).toBe(marker);
    });
  });

  describe('work under way', () => {
    it('refuses while an agent or a terminal runs in it', async () => {
      busyProjects.add(mobile);
      await expectRefused('An agent or a terminal is running in "mobile"');
    });

    it('refuses while a workflow of its own is unfinished, a draft included', async () => {
      new WorkflowRepository(dbOf(mobile)).create({ title: 'Checkout' });
      await expectRefused('is used by 1 unfinished workflow: "Checkout"');
    });

    it('refuses while a workflow of another project plans a task in it', async () => {
      const workflows = new WorkflowRepository(dbOf(storefront));
      const { id } = workflows.create({ title: 'Launch' });
      workflows.saveDraft(id, { tasks: [{ key: 'a', title: 'App part', project_id: mobile } as WorkflowDraftTask], links: [] });
      await expectRefused('is used by 1 unfinished workflow: "Launch"');
    });

    it('refuses while a workflow of another project has a task in it', async () => {
      const { id } = new WorkflowRepository(dbOf(storefront)).create({ title: 'Launch' });
      const taskId = addTask(mobile, 'App part');
      dbOf(mobile).prepare('UPDATE tasks SET workflow_id = ?, workflow_project_id = ? WHERE id = ?').run(id, storefront, taskId);
      await expectRefused('is used by 1 unfinished workflow: "Launch"');
    });

    it('refuses when another project\'s workflows cannot be read', async () => {
      dbOf(storefront).exec('DROP TABLE workflows');
      await expect(remove()).rejects.toThrow('no such table');
      expect(hoisted.deleteProject).not.toHaveBeenCalled();
    });
  });

  describe('worktrees', () => {
    beforeEach(() => { initRepo(); });

    it('allows clean ones, and ignores what git ignores', async () => {
      fs.writeFileSync(path.join(addWorktree('1'), 'ignored.log'), 'noise');
      expect(await remove()).toContain('Deleted project "mobile".');
    });

    it('refuses uncommitted files, in a worktree no task names too', async () => {
      fs.writeFileSync(path.join(addWorktree('by-hand'), 'new.ts'), 'export {};\n');
      await expectRefused('These have uncommitted files: by-hand.');
    });

    it('refuses uncommitted files in one the sweep set aside', async () => {
      fs.writeFileSync(path.join(addWorktree('old', path.join('set-aside', 'worktrees')), 'new.ts'), 'export {};\n');
      await expectRefused('These have uncommitted files: old.');
    });

    it('refuses commits that are on no branch, since the branches are what stays', async () => {
      const worktree = addWorktree('2');
      git(worktree, 'checkout', '--detach');
      git(worktree, 'commit', '--allow-empty', '-m', 'Only here');
      await expectRefused('These have commits that are on no branch: 2.');
    });

    it('refuses a folder that is no checkout, and does not take the repository around it for one', async () => {
      const leftover = path.join(mobilePath, '.kangentic', 'worktrees', '3');
      fs.mkdirSync(leftover, { recursive: true });
      fs.writeFileSync(path.join(leftover, 'notes.md'), 'kept by hand');
      await expectRefused('These could not be read: 3.');
    });

    it('takes no notice of an empty folder a task still names, which a held removal leaves', async () => {
      const empty = path.join(mobilePath, '.kangentic', 'worktrees', '5');
      fs.mkdirSync(empty, { recursive: true });
      new TaskRepository(dbOf(mobile)).update({ id: addTask(mobile, 'Held open'), worktree_path: empty });
      expect(await remove()).toContain('Deleted project "mobile".');
    });

    it('counts the worktrees of a project on a host, and reads none of their stand-ins', async () => {
      const standIn = path.join(mobilePath, '.kangentic', 'worktrees', '6');
      fs.mkdirSync(standIn, { recursive: true });
      new TaskRepository(dbOf(mobile)).update({ id: addTask(mobile, 'On the host'), worktree_path: standIn });
      projectRepo.setRemote(mobile, { hostId: 'host-1', path: '/home/dev/mobile' });

      expect(await remove()).toContain('Deleted project "mobile".');
      expect(deeds()[0].question).toContain('1 worktree');
    });

    it('refuses a clone, whose branches would go with it', async () => {
      const clone = path.join(mobilePath, '.kangentic', 'worktrees', 'clone');
      git(mobilePath, 'clone', mobilePath, clone);
      git(clone, 'commit', '--allow-empty', '-m', 'Only in the clone');
      await expectRefused('These are repositories of their own: clone.');
    });

    it('refuses when the project folder is missing and a task has a worktree', async () => {
      const taskId = addTask(mobile, 'On a drive');
      new TaskRepository(dbOf(mobile)).update({ id: taskId, worktree_path: path.join(mobilePath, '.kangentic', 'worktrees', '4') });
      fs.rmSync(mobilePath, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      await expectRefused('These could not be read: 4.');
    });
  });
});
