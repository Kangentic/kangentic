/**
 * The MCP tools that change boards, groups and a project's place (GitHub #1075).
 *
 * What a user loses if this breaks: a board and its tasks deleted without their
 * yes, or with tasks they were never told about; a second project or group of
 * one name, which no tool can reach by name; and a left panel that does not
 * show what an agent changed.
 *
 * Real tools, resolver, services, repositories, SQLite and kangentic.json. Two
 * things are stand-ins: the answer read from the conversation, which has its
 * own tests (running-work-approval.test.ts), and one task's cleanup.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  globalDb: null as unknown,
  databases: new Map<string, unknown>(),
  resolveDeedApproval: vi.fn(),
}));
vi.mock('../../src/main/db/database', () => ({
  getGlobalDb: () => hoisted.globalDb,
  getProjectDb: (projectId: string) => hoisted.databases.get(projectId),
  getOpenProjectDb: (projectId: string) => hoisted.databases.get(projectId) ?? null,
  getExistingProjectDb: (projectId: string) => hoisted.databases.get(projectId) ?? null,
  peekProjectDb: () => null,
}));
vi.mock('../../src/main/agent/mcp-project-context', () => ({
  buildCommandContextForProject: (_ipcContext: unknown, projectId: string) => commandContext(projectId),
}));
vi.mock('../../src/main/running-work-approval/owner-approval', () => ({ resolveDeedApproval: hoisted.resolveDeedApproval }));
vi.mock('../../src/main/ipc/helpers/task-delete', async () => {
  const { TaskRepository: Tasks } = await import('../../src/main/db/repositories/task-repository');
  return {
    deleteTaskWithCleanup: async (_context: unknown, projectId: string, _path: string, taskId: string, onlyIf?: (task: unknown) => boolean) => {
      const tasks = new Tasks(hoisted.databases.get(projectId) as Database.Database);
      const task = tasks.getById(taskId);
      if (task && onlyIf && !onlyIf(task)) return false;
      tasks.delete(taskId);
      return true;
    },
  };
});

import type { CommandContext } from '../../src/main/agent/commands';
import { registerBoardTools } from '../../src/main/agent/mcp-http/board-tools';
import { registerGroupTools } from '../../src/main/agent/mcp-http/group-tools';
import { RequestResolver } from '../../src/main/agent/mcp-http/project-resolver';
import { registerProjectTools } from '../../src/main/agent/mcp-http/project-tools';
import { BoardConfigManager } from '../../src/main/config/board-config-manager';
import { runGlobalMigrations } from '../../src/main/db/migrations/global-schema';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { BoardRepository } from '../../src/main/db/repositories/board-repository';
import { ProjectGroupRepository } from '../../src/main/db/repositories/project-group-repository';
import { ProjectRepository } from '../../src/main/db/repositories/project-repository';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { ApprovalDeed } from '../../src/main/running-work-approval/owner-approval';
import { IPC } from '../../src/shared/ipc-channels';
import { verdictsOfYes } from './helpers/deed-verdicts';
import { openTestDatabase } from './helpers/test-database';

type ToolResult = { content: Array<{ text: string }>; structuredContent?: Record<string, unknown> };
type ToolHandler = (args: Record<string, unknown>) => Promise<ToolResult>;

function commandContext(projectId: string): CommandContext {
  return { projectId, getProjectDb: () => hoisted.databases.get(projectId) } as unknown as CommandContext;
}

describe('the tools for boards, groups and a project\'s place', () => {
  let root: string;
  let projectRepo: ProjectRepository;
  let groups: ProjectGroupRepository;
  let ipcContext: IpcContext;
  let live: Set<string>;
  let pushed: string[];
  let call: (name: string, args?: Record<string, unknown>) => Promise<string>;
  let storefront: string;
  let mobile: string;

  function addProject(name: string): string {
    const projectPath = path.join(root, name);
    fs.mkdirSync(projectPath);
    const { id } = projectRepo.create({ name, path: projectPath });
    const db = openTestDatabase();
    runProjectMigrations(db);
    hoisted.databases.set(id, db);
    return id;
  }

  const boardsOf = (projectId: string): BoardRepository => new BoardRepository(hoisted.databases.get(projectId) as Database.Database);
  const boardNames = (projectId: string): Array<string | null> => boardsOf(projectId).list().map((board) => board.name);
  const boardId = (projectId: string, name: string): string => boardsOf(projectId).list().find((board) => board.name === name)?.id ?? '';
  const tasksIn = (projectId: string): TaskRepository => new TaskRepository(hoisted.databases.get(projectId) as Database.Database);
  function addTask(projectId: string, board: string, title: string): string {
    const lanes = new SwimlaneRepository(hoisted.databases.get(projectId) as Database.Database).listForBoard(boardId(projectId, board));
    return tasksIn(projectId).create({ title, description: '', swimlane_id: lanes[0].id }).id;
  }
  /** The projects the left panel shows, in its order, with the group each is in. */
  const panel = (): string[] => projectRepo.list().map((project) => {
    const group = groups.list().find((candidate) => candidate.id === project.group_id);
    return group ? `${group.name}/${project.name}` : project.name;
  });
  const asked = (): ApprovalDeed[] => hoisted.resolveDeedApproval.mock.calls.map((args) => args[2] as ApprovalDeed);

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-place-tools-'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    const globalDb = openTestDatabase();
    runGlobalMigrations(globalDb);
    hoisted.globalDb = globalDb;
    projectRepo = new ProjectRepository();
    groups = new ProjectGroupRepository();
    // A new project goes on top.
    mobile = addProject('mobile');
    storefront = addProject('storefront');
    live = new Set();
    pushed = [];
    ipcContext = {
      projectRepo,
      projectGroupRepo: groups,
      boardConfigManager: new BoardConfigManager({ ephemeral: false }),
      sessionManager: { hasLiveOrStartingSession: (taskId: string) => live.has(taskId) },
      boardEvents: Object.assign(new EventEmitter(), { emitBoardChanged: vi.fn() }),
      mainWindow: { isDestroyed: () => false, webContents: { send: (channel: string) => { pushed.push(channel); } } },
    } as unknown as IpcContext;
    hoisted.resolveDeedApproval.mockReset().mockResolvedValue({ kind: 'approved' });
    const handlers = new Map<string, ToolHandler>();
    const server = { registerTool: (name: string, _config: unknown, handler: ToolHandler) => { handlers.set(name, handler); } } as never;
    const resolver = new RequestResolver({
      ipcContext, defaultContext: commandContext(storefront), defaultProjectId: storefront, defaultProjectName: 'storefront',
    });
    registerBoardTools(server, resolver, 'session-1');
    registerGroupTools(server, resolver, 'session-1');
    registerProjectTools(server, resolver);
    call = async (name, args = {}) => {
      const handler = handlers.get(name);
      if (!handler) throw new Error(`${name} was not registered`);
      return (await handler(args)).content[0].text;
    };
  });

  afterEach(() => {
    vi.restoreAllMocks();
    ipcContext.boardConfigManager.detach();
    for (const db of [hoisted.globalDb, ...hoisted.databases.values()]) (db as Database.Database).close();
    hoisted.databases.clear();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  describe('create_board', () => {
    it('adds To Do and Done, and says the first board now has a name', async () => {
      const reply = await call('kangentic_create_board', { name: 'Bugfix' });
      expect(reply).toContain('Created board "Bugfix" in "storefront"');
      expect(reply).toContain('Columns: To Do, Done.');
      expect(reply).toContain('the one it had is called "Default"');
      expect(boardNames(storefront)).toEqual(['Default', 'Bugfix']);
      expect(await call('kangentic_create_board', { name: 'Spike' })).not.toContain('first one');
    });

    it('duplicates a board without its tasks, here and into another project', async () => {
      await call('kangentic_create_board', { name: 'Bugfix' });
      addTask(storefront, 'Default', 'Stays');
      expect(await call('kangentic_create_board', { name: 'Copy', sourceBoard: 'default' })).toContain('a copy of "Default" without its tasks');
      expect(await call('kangentic_create_board', { name: 'From storefront', project: 'mobile', sourceProject: 'storefront', sourceBoard: 'Default' }))
        .toContain('in "mobile"');
      const columnsOf = (projectId: string, name: string): string[] =>
        new SwimlaneRepository(hoisted.databases.get(projectId) as Database.Database).listForBoard(boardId(projectId, name)).map((lane) => lane.name);
      expect(columnsOf(storefront, 'Copy')).toEqual(columnsOf(storefront, 'Default'));
      expect(columnsOf(mobile, 'From storefront')).toEqual(columnsOf(storefront, 'Default'));
      expect(tasksIn(storefront).list()).toHaveLength(1);
      expect(tasksIn(mobile).list()).toEqual([]);
    });

    it('asks which board when only the project to copy from is named and it has several', async () => {
      await call('kangentic_create_board', { name: 'Bugfix' });
      await expect(call('kangentic_create_board', { name: 'Copy', project: 'mobile', sourceProject: 'storefront' }))
        .rejects.toThrow('This project has several boards: "Default", "Bugfix".');
      expect(boardNames(mobile)).toEqual([null]);
    });
  });

  it('renames and moves a board, and lists the new order', async () => {
    await call('kangentic_create_board', { name: 'Bugfix' });
    await call('kangentic_create_board', { name: 'Spike' });
    expect(await call('kangentic_update_board', { board: 'spike', name: 'Research', position: 1 }))
      .toContain('Its boards, in order: "Research", "Default", "Bugfix".');
    // Past the end is the end.
    await call('kangentic_update_board', { board: 'Research', position: 99 });
    expect(boardNames(storefront)).toEqual(['Default', 'Bugfix', 'Research']);
    await expect(call('kangentic_update_board', { board: 'Bugfix' })).rejects.toThrow('Pass name, position, or both.');
  });

  describe('delete_board', () => {
    beforeEach(async () => { await call('kangentic_create_board', { name: 'Bugfix' }); });

    it('deletes nothing until the user says yes, and the question counts Done tasks too', async () => {
      addTask(storefront, 'Bugfix', 'Open');
      tasksIn(storefront).archive(addTask(storefront, 'Bugfix', 'Finished'));
      hoisted.resolveDeedApproval.mockResolvedValue({ kind: 'unapproved', reply: 'Ask them.' });
      await expect(call('kangentic_delete_board', { board: 'Bugfix' })).rejects.toThrow('Ask them.');
      expect(boardNames(storefront)).toEqual(['Default', 'Bugfix']);
      const [deed] = asked();
      expect(deed.question).toContain('This deletes the board "Bugfix" in the project "storefront" and its 2 tasks');
      expect(deed.names).toEqual([{ kind: 'board', name: 'Bugfix' }, { kind: 'project', name: 'storefront' }]);
      expect(verdictsOfYes(deed)).toEqual(['approved', 'approved']);
    });

    it('deletes the board and its tasks once they did, and nothing of another board', async () => {
      const kept = addTask(storefront, 'Default', 'Kept');
      addTask(storefront, 'Bugfix', 'Goes');
      expect(await call('kangentic_delete_board', { board: 'Bugfix' })).toContain('Deleted board "Bugfix" from "storefront" and its 1 task.');
      expect(boardNames(storefront)).toEqual(['Default']);
      expect(tasksIn(storefront).list().map((task) => task.id)).toEqual([kept]);
    });

    it('names the folder when another project is called the same', async () => {
      const { path: folder } = projectRepo.getById(storefront)!;
      projectRepo.rename(mobile, 'Storefront');
      await call('kangentic_delete_board', { board: 'Bugfix' });
      const [deed] = asked();
      expect(deed.question).toContain(`This deletes the board "Bugfix" in the project "storefront" at ${folder}`);
      expect(deed.names).toContainEqual({ kind: 'folder', path: folder });
      expect(verdictsOfYes(deed)).toEqual(['approved', 'approved']);
    });

    it.each(['kangentic_delete_board', 'kangentic_update_board'])('%s takes a blank name for no board', async (tool) => {
      await expect(call(tool, { board: ' ', name: 'New name' })).rejects.toThrow('The board\'s name is blank.');
      expect(asked()).toEqual([]);
      expect(boardNames(storefront)).toEqual(['Default', 'Bugfix']);
    });

    it('asks again when a task arrived while the yes was read', async () => {
      addTask(storefront, 'Bugfix', 'Told about');
      hoisted.resolveDeedApproval.mockImplementationOnce(async () => {
        addTask(storefront, 'Bugfix', 'New');
        return { kind: 'approved' };
      }).mockResolvedValueOnce({ kind: 'unapproved', reply: 'Ask about 2 tasks.' });
      await expect(call('kangentic_delete_board', { board: 'Bugfix' })).rejects.toThrow('Ask about 2 tasks.');
      expect(tasksIn(storefront).list()).toHaveLength(2);
      const [first, second] = asked();
      expect(second.key).not.toBe(first.key);
      expect(second.question).toContain('2 tasks');
    });

    it('refuses without asking while an agent works on it, and when one started during the answer', async () => {
      const task = addTask(storefront, 'Bugfix', 'Busy');
      live.add(task);
      await expect(call('kangentic_delete_board', { board: 'Bugfix' })).rejects.toThrow('An agent is working on #1.');
      expect(hoisted.resolveDeedApproval).not.toHaveBeenCalled();
      live.clear();
      hoisted.resolveDeedApproval.mockImplementationOnce(async () => { live.add(task); return { kind: 'approved' }; });
      await expect(call('kangentic_delete_board', { board: 'Bugfix' })).rejects.toThrow('An agent is working on #1.');
      expect(boardNames(storefront)).toEqual(['Default', 'Bugfix']);
    });

    it('refuses the only board, and a caller whose answers cannot be read', async () => {
      await expect(call('kangentic_delete_board', { project: 'mobile', board: 'Default' })).rejects.toThrow('A project keeps at least one board.');
      hoisted.resolveDeedApproval.mockResolvedValue({ kind: 'refused' });
      await expect(call('kangentic_delete_board', { board: 'Bugfix' })).rejects.toThrow('Only the user can decide this');
      expect(boardNames(storefront)).toEqual(['Default', 'Bugfix']);
    });
  });

  describe('groups', () => {
    it('creates, renames and reorders them, and tells the window each time', async () => {
      await call('kangentic_create_group', { name: 'Clients' });
      await call('kangentic_create_group', { name: 'Tools' });
      expect(await call('kangentic_update_group', { group: 'tools', name: 'Internal', position: 1 })).toContain('Groups, in order: "Internal", "Clients".');
      expect(pushed).toEqual([IPC.PROJECT_LIST_CHANGED, IPC.PROJECT_LIST_CHANGED, IPC.PROJECT_LIST_CHANGED]);
      await expect(call('kangentic_create_group', { name: 'clients' })).rejects.toThrow('A group named "Clients" already exists');
      await expect(call('kangentic_update_group', { group: 'Nope', position: 1 })).rejects.toThrow('No group matching "Nope".');
    });

    it('asks for the id when the user has two of one name', async () => {
      const first = groups.create({ name: 'Clients' });
      const second = groups.create({ name: 'Clients' });
      await expect(call('kangentic_update_group', { group: 'Clients', position: 1 })).rejects.toThrow(first.id);
      await call('kangentic_update_group', { group: second.id, position: 1 });
      expect(groups.list().map((group) => group.id)).toEqual([second.id, first.id]);
    });

    it('deletes one after the user\'s yes and keeps its projects', async () => {
      await call('kangentic_create_group', { name: 'Clients' });
      await call('kangentic_update_project', { project: 'mobile', group: 'Clients' });
      hoisted.resolveDeedApproval.mockResolvedValueOnce({ kind: 'unapproved', reply: 'Ask them.' });
      await expect(call('kangentic_delete_group', { group: 'Clients' })).rejects.toThrow('Ask them.');
      expect(groups.list()).toHaveLength(1);
      expect(asked()[0].question).toContain('This deletes the group "Clients". Its 1 project will be ungrouped');
      expect(verdictsOfYes(asked()[0])).toEqual(['approved', 'approved']);
      await call('kangentic_delete_group', { group: 'Clients' });
      expect(groups.list()).toEqual([]);
      expect(panel()).toEqual(['storefront', 'mobile']);
    });
  });

  describe('update_project', () => {
    it('renames it, and the new name works as project in the same request', async () => {
      await call('kangentic_update_project', { project: 'mobile', name: 'Mobile app' });
      expect(panel()).toEqual(['storefront', 'Mobile app']);
      expect(await call('kangentic_create_board', { project: 'mobile app', name: 'Bugfix' })).toContain('in "Mobile app"');
      expect(pushed).toContain(IPC.PROJECT_LIST_CHANGED);
    });

    it('moves it into a group and to a place there, and out again with null', async () => {
      addProject('docs');
      await call('kangentic_create_group', { name: 'Clients' });
      await call('kangentic_update_project', { project: 'mobile', group: 'Clients' });
      await call('kangentic_update_project', { project: 'docs', group: 'clients', position: 2 });
      expect(panel().filter((entry) => entry.startsWith('Clients/'))).toEqual(['Clients/mobile', 'Clients/docs']);
      await call('kangentic_update_project', { project: 'docs', group: null });
      expect(panel()).toContain('docs');
    });

    it('changes nothing when any part is refused', async () => {
      await expect(call('kangentic_update_project', { project: 'mobile', name: 'New name', group: 'Nope' })).rejects.toThrow('There are no groups.');
      await expect(call('kangentic_update_project', { project: 'mobile', name: 'STOREFRONT' })).rejects.toThrow('A project named "storefront" already exists');
      await expect(call('kangentic_update_project', { project: 'mobile' })).rejects.toThrow('Pass name, group, position');
      expect(panel()).toEqual(['storefront', 'mobile']);
      expect(pushed).toEqual([]);
    });
  });
});
