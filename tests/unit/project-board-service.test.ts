/**
 * Creating, copying and deleting a project's boards (GitHub #1075).
 *
 * What a user loses if this breaks: tasks deleted from a board that then stays,
 * a personal setting committed to the team's kangentic.json, or a copy whose
 * columns point back at the board it was copied from.
 *
 * Real services, real BoardConfigManager, real SQLite, real files. Only the
 * delete of one task is a stand-in, because its worktree and session cleanup
 * has its own tests: this one asks `onlyIf` and deletes the row.
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({
  databases: new Map<string, unknown>(),
  deleteTask: { current: null as null | ((taskId: string) => void) },
}));
vi.mock('../../src/main/db/database', () => ({
  getProjectDb: (projectId: string) => hoisted.databases.get(projectId),
  getExistingProjectDb: (projectId: string) => hoisted.databases.get(projectId) ?? null,
}));
vi.mock('../../src/main/ipc/helpers/task-delete', async () => {
  const { TaskRepository: Tasks } = await import('../../src/main/db/repositories/task-repository');
  return {
    deleteTaskWithCleanup: async (_context: unknown, projectId: string, _path: string, taskId: string, onlyIf?: (task: unknown) => boolean) => {
      hoisted.deleteTask.current?.(taskId);
      const tasks = new Tasks(hoisted.databases.get(projectId) as Database.Database);
      const task = tasks.getById(taskId);
      if (task && onlyIf && !onlyIf(task)) return false;
      tasks.delete(taskId);
      return true;
    },
  };
});

import { BoardConfigManager } from '../../src/main/config/board-config-manager';
import { LOCAL_FILE, TEAM_FILE } from '../../src/main/config/board-config/config-helpers';
import { AutomationRepository } from '../../src/main/db/repositories/automation-repository';
import { BoardRepository } from '../../src/main/db/repositories/board-repository';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { setRemoteProjectLookup } from '../../src/main/remote/host-paths';
import { setRemoteTeamFileHost } from '../../src/main/remote/remote-board-config';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import { IPC } from '../../src/shared/ipc-channels';
import { deleteProjectBoard } from '../../src/main/project-boards/project-board-delete';
import {
  copyBoardToProject,
  createProjectBoard,
  duplicateProjectBoard,
  renameProjectBoard,
  reorderProjectBoards,
} from '../../src/main/project-boards/project-board-service';
import type { BoardConfig, Swimlane, Task } from '../../src/shared/types';
import { openTestDatabase } from './helpers/test-database';

interface TestProject {
  id: string;
  path: string;
  db: Database.Database;
  boards: BoardRepository;
  swimlanes: SwimlaneRepository;
  tasks: TaskRepository;
  automations: AutomationRepository;
  team: () => BoardConfig;
  local: () => Partial<BoardConfig>;
  columnsOf: (boardId: string) => Swimlane[];
  column: (boardId: string, name: string) => Swimlane;
  addTask: (boardId: string, columnName: string, title: string) => Task;
}

describe('project boards', () => {
  let root: string;
  let manager: BoardConfigManager;
  let context: IpcContext;
  let liveTaskIds: Set<string>;
  let announced: Array<{ projectId: string; change: string; ids: string[] }>;
  let windowReloads: string[];
  const projects = new Map<string, TestProject>();

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'project-boards-'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    manager = new BoardConfigManager({ ephemeral: false });
    liveTaskIds = new Set();
    announced = [];
    windowReloads = [];
    const boardEvents = Object.assign(new EventEmitter(), {
      emitBoardChanged: (event: { projectId: string; change: string; ids: string[] }) => { announced.push(event); },
    });
    context = {
      projectRepo: { list: () => [...projects.keys()].map((id) => ({ id, name: id })), getById: (id: string) => projects.get(id) && { id, name: id, path: projects.get(id)?.path } },
      boardConfigManager: manager,
      sessionManager: { hasLiveOrStartingSession: (taskId: string) => liveTaskIds.has(taskId) },
      boardEvents,
      mainWindow: {
        isDestroyed: () => false,
        webContents: { send: (channel: string, projectId: string) => { if (channel === IPC.TASK_CHANGED_IN_OTHER_WINDOW) windowReloads.push(projectId); } },
      },
    } as unknown as IpcContext;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    hoisted.deleteTask.current = null;
    manager.detach();
    setRemoteProjectLookup(null);
    setRemoteTeamFileHost(null);
    for (const project of projects.values()) project.db.close();
    projects.clear();
    hoisted.databases.clear();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  function project(id: string): TestProject {
    const db = openTestDatabase();
    runProjectMigrations(db);
    hoisted.databases.set(id, db);
    const projectPath = path.join(root, id);
    fs.mkdirSync(projectPath);
    const swimlanes = new SwimlaneRepository(db);
    const tasks = new TaskRepository(db);
    const read = <Value>(file: string): Value => JSON.parse(fs.readFileSync(path.join(projectPath, file), 'utf-8')) as Value;
    const column = (boardId: string, name: string): Swimlane => {
      const found = swimlanes.listForBoard(boardId).find((candidate) => candidate.name === name);
      if (!found) throw new Error(`No ${name} column`);
      return found;
    };
    const created: TestProject = {
      id, path: projectPath, db, swimlanes, tasks, column,
      boards: new BoardRepository(db),
      automations: new AutomationRepository(db),
      team: () => read<BoardConfig>(TEAM_FILE),
      local: () => read<Partial<BoardConfig>>(LOCAL_FILE),
      columnsOf: (boardId) => swimlanes.listForBoard(boardId),
      addTask: (boardId, columnName, title) => tasks.create({ title, description: '', swimlane_id: column(boardId, columnName).id }),
    };
    projects.set(id, created);
    manager.applyConfig(id, projectPath);
    manager.writeBackForProject(id, projectPath);
    return created;
  }

  /** Put an override in the local file and take it into the database, as a project open does. */
  function applyLocal(target: TestProject, local: Partial<BoardConfig>): void {
    fs.writeFileSync(path.join(target.path, LOCAL_FILE), JSON.stringify(local, null, 2));
    manager.applyConfig(target.id, target.path);
  }

  describe('create', () => {
    it('adds To Do and Done, and names the first board once there are two', async () => {
      const only = project('storefront');
      const homeColumns = only.columnsOf(only.boards.home().id);
      const { board, namedFirstBoard, notSavedReason } = await createProjectBoard(context, only.id, '  Bugfix ');
      expect({ name: board.name, namedFirstBoard, notSavedReason }).toEqual({ name: 'Bugfix', namedFirstBoard: true, notSavedReason: null });
      expect(only.boards.list().map((entry) => entry.name)).toEqual(['Default', 'Bugfix']);
      expect(only.columnsOf(board.id).map(({ name, role, position, is_archived }) => ({ name, role, position, is_archived }))).toEqual([
        { name: 'To Do', role: 'todo', position: 0, is_archived: false },
        { name: 'Done', role: 'done', position: 1, is_archived: true },
      ]);
      expect(only.columnsOf(only.boards.home().id)).toEqual(homeColumns);
      expect(only.team().board?.name).toBe('Default');
      expect(only.team().boards?.map((entry) => entry.name)).toEqual(['Bugfix']);
      expect((await createProjectBoard(context, only.id, 'Spike')).namedFirstBoard).toBe(false);
    });

    it('refuses an empty name and a taken one in any case, the unnamed first board\'s included', async () => {
      const only = project('storefront');
      await expect(createProjectBoard(context, only.id, '  ')).rejects.toThrow('A board needs a name.');
      await expect(createProjectBoard(context, only.id, 'default')).rejects.toThrow('A board named "Default" already exists.');
      expect(only.boards.list()).toHaveLength(1);
      await createProjectBoard(context, only.id, 'Bugfix');
      await expect(createProjectBoard(context, only.id, 'BUGFIX')).rejects.toThrow('A board named "Bugfix" already exists.');
    });
  });

  describe('duplicate', () => {
    it('copies columns, settings, automations and Board Profile entries, and no task', async () => {
      const source = project('storefront');
      const home = source.boards.home();
      const planning = source.column(home.id, 'Planning');
      const executing = source.column(home.id, 'Executing');
      source.swimlanes.update({ id: planning.id, plan_exit_target_id: executing.id, model_override: 'opus', color: '#123456' });
      source.automations.replaceForColumn(planning.id, [
        { name: 'Lint', type: 'run_script', trigger: 'enter', enabled: true, config: { script: 'npm run lint' } },
      ] as never);
      source.addTask(home.id, 'Planning', 'Stays put');
      manager.writeBackForProject(source.id, source.path);
      manager.setBoardProfiles([{ id: 'profile-1', name: 'Fast', columns: { [planning.id]: { modelOverride: 'haiku' } } }] as never, source.path);

      const { board } = await duplicateProjectBoard(context, source.id, home.id, 'Copy');

      const copied = source.columnsOf(board.id);
      expect(copied.map((column) => column.name)).toEqual(source.columnsOf(home.id).map((column) => column.name));
      const sourceIds = new Set(source.columnsOf(home.id).map((column) => column.id));
      expect(copied.some((column) => sourceIds.has(column.id))).toBe(false);
      const copy = source.column(board.id, 'Planning');
      expect(copy).toMatchObject({
        model_override: 'opus', color: '#123456',
        plan_exit_target_id: source.column(board.id, 'Executing').id,
        auto_spawn: planning.auto_spawn, permission_mode: planning.permission_mode,
      });
      expect(source.automations.listForColumn(copy.id).map(({ name, type, config }) => ({ name, type, config })))
        .toEqual(source.automations.listForColumn(planning.id).map(({ name, type, config }) => ({ name, type, config })));
      expect(source.automations.listForColumn(copy.id)).toHaveLength(1);
      expect(manager.getBoardProfiles(source.path)[0].columns).toEqual({
        [planning.id]: { modelOverride: 'haiku' },
        [copy.id]: { modelOverride: 'haiku' },
      });
      // The file keeps one profile list for the project. Its entries are keyed by
      // column id, so a build that knows one board never looks up the others'.
      const file = source.team();
      expect(file.board).toEqual({ id: home.id, name: 'Default' });
      expect(file.boards?.map((section) => section.id)).toEqual([board.id]);
      expect(file.version).toBe(7);
      expect(file.profiles?.map((profile) => Object.keys(profile.columns ?? {}))).toEqual([[planning.id, copy.id]]);
      expect(file.boards?.[0]).not.toHaveProperty('profiles');
      expect(copied.flatMap((column) => source.tasks.listAllInSwimlane(column.id))).toEqual([]);
    });

    it('keeps a personal setting out of the team file', async () => {
      const source = project('storefront');
      const home = source.boards.home();
      const planning = source.column(home.id, 'Planning');
      applyLocal(source, { columns: [{ id: planning.id, name: 'Planning', modelOverride: 'my-own-model' }] } as never);

      const { board } = await duplicateProjectBoard(context, source.id, home.id, 'Copy');

      const copy = source.column(board.id, 'Planning');
      expect(copy.model_override).toBe('my-own-model');
      expect(fs.readFileSync(path.join(source.path, TEAM_FILE), 'utf-8')).not.toContain('my-own-model');
      // Teammates get the column, without the value that is only this computer's.
      expect(source.team().boards?.[0].columns.find((column) => column.id === copy.id)?.name).toBe('Planning');
      expect(source.local().boards).toEqual([{ id: board.id, columns: [{ id: copy.id, name: 'Planning', modelOverride: 'my-own-model' }] }]);
      // A second open reads the same board back.
      manager.applyConfig(source.id, source.path);
      expect(source.column(board.id, 'Planning').model_override).toBe('my-own-model');
    });

    it('makes nothing on the open board when the local file has an edit it has not taken', async () => {
      const source = project('storefront');
      manager.attach(source.id, source.path);
      const home = source.boards.home();
      const planning = source.column(home.id, 'Planning');
      applyLocal(source, { columns: [{ id: planning.id, name: 'Planning', modelOverride: 'one' }] } as never);
      fs.writeFileSync(path.join(source.path, LOCAL_FILE), JSON.stringify({ columns: [{ id: planning.id, name: 'Planning', modelOverride: 'two' }] }));
      await expect(duplicateProjectBoard(context, source.id, home.id, 'Copy')).rejects.toThrow(LOCAL_FILE);
      expect(source.boards.list().map((entry) => entry.name)).toEqual([null]);
    });

    it('is refused while the team file cannot be read, since its Board Profiles cannot be copied', async () => {
      const source = project('storefront');
      const home = source.boards.home();
      fs.writeFileSync(path.join(source.path, TEAM_FILE), '{ "columns": [');
      await expect(duplicateProjectBoard(context, source.id, home.id, 'Copy')).rejects.toThrow(TEAM_FILE);
      expect(source.boards.list()).toHaveLength(1);
    });

    it('rolls the board and the profile entries back when the local copy cannot be written', async () => {
      const source = project('storefront');
      const home = source.boards.home();
      const planning = source.column(home.id, 'Planning');
      manager.setBoardProfiles([{ id: 'profile-1', name: 'Fast', columns: { [planning.id]: { modelOverride: 'haiku' } } }] as never, source.path);
      vi.spyOn(manager, 'copyLocalColumns').mockImplementation(() => { throw new Error('disk full'); });
      await expect(duplicateProjectBoard(context, source.id, home.id, 'Copy')).rejects.toThrow('disk full');
      expect(source.boards.list().map((entry) => entry.name)).toEqual([null]);
      expect(source.swimlanes.listAll().every((column) => column.board_id === home.id)).toBe(true);
      expect(manager.getBoardProfiles(source.path)[0].columns).toEqual({ [planning.id]: { modelOverride: 'haiku' } });
    });
  });

  it('copies a board into another project with the team\'s values, and says what stayed behind', async () => {
    const source = project('storefront');
    const target = project('mobile');
    const home = source.boards.home();
    const planning = source.column(home.id, 'Planning');
    source.swimlanes.update({ id: planning.id, model_override: 'team-model' });
    manager.writeBackForProject(source.id, source.path);
    applyLocal(source, { columns: [{ id: planning.id, name: 'Planning', modelOverride: 'my-own-model' }] } as never);
    const sourceText = fs.readFileSync(path.join(source.path, TEAM_FILE), 'utf-8');

    const { board, notes, namedFirstBoard } = await copyBoardToProject(context, { projectId: source.id, boardId: home.id }, { projectId: target.id, name: 'From storefront' });

    expect(namedFirstBoard).toBe(true);
    expect(target.column(board.id, 'Planning').model_override).toBe('team-model');
    expect(target.columnsOf(board.id).map((column) => column.name)).toEqual(source.columnsOf(home.id).map((column) => column.name));
    expect(notes.join('\n')).toContain('"Planning"');
    expect(source.boards.list()).toHaveLength(1);
    expect(fs.readFileSync(path.join(source.path, TEAM_FILE), 'utf-8')).toBe(sourceText);
  });

  it('renames and reorders boards in the file too', async () => {
    const only = project('storefront');
    const home = only.boards.home();
    const { board } = await createProjectBoard(context, only.id, 'Bugfix');
    await renameProjectBoard(context, only.id, board.id, 'Bugs');
    // Its own name in another case is not a clash.
    await renameProjectBoard(context, only.id, board.id, 'BUGS');
    await expect(renameProjectBoard(context, only.id, board.id, 'default')).rejects.toThrow('already exists');
    await reorderProjectBoards(context, only.id, [board.id, home.id]);
    expect(only.boards.list().map((entry) => entry.name)).toEqual(['BUGS', 'Default']);
    expect(only.boards.home().id).toBe(home.id);
    expect(only.team().board).toMatchObject({ name: 'Default', position: 1 });
    expect(only.team().boards?.map((entry) => entry.name)).toEqual(['BUGS']);
  });

  // An agent makes these too, and the window that shows the project has not asked for them.
  it('has the main window read the project again after a board is made, copied or deleted', async () => {
    const target = project('storefront');
    await createProjectBoard(context, target.id, 'Spike');
    const { board } = await duplicateProjectBoard(context, target.id, target.boards.home().id, 'Bugfix');
    expect(windowReloads).toEqual([target.id, target.id]);

    windowReloads = [];
    await deleteProjectBoard(context, target.id, board.id);
    expect(windowReloads).toContain(target.id);
  });

  it('refuses a column for a board that is gone', () => {
    const target = project('storefront');
    expect(() => target.swimlanes.create({ name: 'Lost', board_id: 'deleted-board' })).toThrow('This board no longer exists.');
  });

  it('keeps a saved workflow plan on its board when the file gives the board another id', () => {
    const target = project('storefront');
    const board = target.boards.create({ name: 'Bugfix' });
    target.db.prepare(`INSERT INTO workflows (id, title, brief, source_task_id, state, draft_json, color_slot, revision, created_at)
      VALUES ('plan', 'Plan', '', NULL, 'draft', ?, 0, 1, '2026-12-01T00:00:00.000Z')`)
      .run(JSON.stringify({ tasks: [{ title: 'One', board_id: board.id }, { title: 'Two', board_id: null }] }));

    target.boards.takeFileIdentity(board.id, { id: 'from-the-file', name: 'Bugfix' });

    const { draft_json: draft } = target.db.prepare("SELECT draft_json FROM workflows WHERE id = 'plan'").get() as { draft_json: string };
    expect(JSON.parse(draft)).toEqual({ tasks: [{ title: 'One', board_id: 'from-the-file' }, { title: 'Two', board_id: null }] });
  });

  describe('delete', () => {
    /** A project with a second board that holds one task in To Do and one in Done. */
    async function twoBoards() {
      const target = project('storefront');
      const home = target.boards.home();
      const { board } = await duplicateProjectBoard(context, target.id, home.id, 'Bugfix');
      const kept = target.addTask(home.id, 'To Do', 'On the first board');
      const open = target.addTask(board.id, 'To Do', 'Open');
      const finished = target.addTask(board.id, 'Done', 'Finished');
      target.tasks.archive(finished.id);
      announced = [];
      return { target, home, board, kept, open, finished };
    }

    it('keeps the second of two boards deleted at the same time, with its tasks', async () => {
      const { target, home, board, kept } = await twoBoards();
      const [first, second] = await Promise.all([
        deleteProjectBoard(context, target.id, board.id),
        deleteProjectBoard(context, target.id, home.id),
      ]);
      expect(first.deleted).toBe(true);
      expect(second).toEqual({ deleted: false, block: { kind: 'last-board' }, deletedTaskCount: 0 });
      expect(target.tasks.getById(kept.id)).toBeDefined();
    });

    it('deletes nothing when a task is not among the ones the user agreed to', async () => {
      const { target, board, open, finished } = await twoBoards();
      expect(await deleteProjectBoard(context, target.id, board.id, new Set([open.id])))
        .toEqual({ deleted: false, block: { kind: 'tasks-added' }, deletedTaskCount: 0 });
      expect(target.tasks.getById(open.id)).toBeDefined();
      expect(target.tasks.getById(finished.id)).toBeDefined();
    });

    it('has the main window read the project again when it stops part way', async () => {
      const { target, board, finished } = await twoBoards();
      windowReloads = [];
      hoisted.deleteTask.current = (taskId) => { if (taskId === finished.id) throw new Error('locked'); };
      expect((await deleteProjectBoard(context, target.id, board.id)).deleted).toBe(false);
      expect(windowReloads).toEqual([target.id]);
    });

    it('deletes the board with every task on it, and nothing of another board', async () => {
      const { target, home, board, kept, open, finished } = await twoBoards();
      const planning = target.column(home.id, 'Planning');
      const doomedPlanning = target.column(board.id, 'Planning');
      manager.setBoardProfiles([{
        id: 'profile-1', name: 'Fast',
        columns: { [planning.id]: { modelOverride: 'haiku' }, [doomedPlanning.id]: { modelOverride: 'haiku' } },
      }] as never, target.path);

      expect(await deleteProjectBoard(context, target.id, board.id)).toEqual({ deleted: true, notSavedReason: null });

      expect(target.boards.list().map((entry) => entry.id)).toEqual([home.id]);
      expect(target.swimlanes.listAll().every((column) => column.board_id === home.id)).toBe(true);
      expect(target.tasks.getById(open.id)).toBeUndefined();
      expect(target.tasks.getById(finished.id)).toBeUndefined();
      expect(target.tasks.getById(kept.id)?.title).toBe('On the first board');
      expect(target.team().boards).toEqual([]);
      expect(fs.readFileSync(path.join(target.path, TEAM_FILE), 'utf-8')).not.toContain(doomedPlanning.id);
      expect(manager.getBoardProfiles(target.path)[0].columns).toEqual({ [planning.id]: { modelOverride: 'haiku' } });
      expect(announced.find((event) => event.change === 'task-deleted')?.ids.sort()).toEqual([open.id, finished.id].sort());
      // Opening the project again does not bring the board back.
      manager.applyConfig(target.id, target.path);
      expect(target.boards.list()).toHaveLength(1);
    });

    it('deletes the first board and puts the next one at the top of the file', async () => {
      const { target, home, board, kept, open } = await twoBoards();
      expect(await deleteProjectBoard(context, target.id, home.id)).toEqual({ deleted: true, notSavedReason: null });
      expect(target.boards.home().id).toBe(board.id);
      expect(target.team().board).toEqual({ id: board.id, name: 'Bugfix' });
      expect(target.team().columns.map((column) => column.id)).toEqual(target.columnsOf(board.id).map((column) => column.id));
      expect(target.tasks.getById(kept.id)).toBeUndefined();
      manager.applyConfig(target.id, target.path);
      expect(target.boards.list().map((entry) => entry.id)).toEqual([board.id]);
      expect(target.tasks.getById(open.id)?.swimlane_id).toBe(target.column(board.id, 'To Do').id);
    });

    it('drops the board\'s personal settings', async () => {
      const target = project('storefront');
      const home = target.boards.home();
      const planning = target.column(home.id, 'Planning');
      applyLocal(target, { columns: [{ id: planning.id, name: 'Planning', modelOverride: 'mine' }] } as never);
      const { board } = await duplicateProjectBoard(context, target.id, home.id, 'Copy');
      await deleteProjectBoard(context, target.id, board.id);
      expect(target.local().columns).toHaveLength(1);
      expect((target.local().boards ?? []).flatMap((section) => section.columns)).toEqual([]);
    });

    it('never deletes the last board', async () => {
      const only = project('storefront');
      const task = only.addTask(only.boards.home().id, 'To Do', 'Kept');
      expect(await deleteProjectBoard(context, only.id, only.boards.home().id)).toEqual({ deleted: false, block: { kind: 'last-board' }, deletedTaskCount: 0 });
      expect(only.tasks.getById(task.id)).toBeDefined();
    });

    it('is refused while an agent works on one of its tasks, and deletes none of them', async () => {
      const { target, board, open, finished } = await twoBoards();
      liveTaskIds.add(open.id);
      expect(await deleteProjectBoard(context, target.id, board.id))
        .toEqual({ deleted: false, block: { kind: 'agents', tasks: [{ displayId: open.display_id, title: 'Open' }] }, deletedTaskCount: 0 });
      expect(target.tasks.getById(finished.id)).toBeDefined();
    });

    it.each([['draft', false], ['running', false], ['paused', false], ['done', true]] as const)(
      'with a %s workflow on it, deletes: %s',
      async (state, deleted) => {
        const { target, board, open } = await twoBoards();
        const { WorkflowRepository } = await import('../../src/main/db/repositories/workflow-repository');
        const workflow = new WorkflowRepository(target.db).create({ title: 'Checkout' } as never);
        target.db.prepare('UPDATE workflows SET state = ? WHERE id = ?').run(state, workflow.id);
        target.db.prepare('UPDATE tasks SET workflow_id = ? WHERE id = ?').run(workflow.id, open.id);
        const result = await deleteProjectBoard(context, target.id, board.id);
        expect(result.deleted).toBe(deleted);
        if (!result.deleted) expect(result.block).toEqual({ kind: 'workflows', titles: ['Checkout'] });
        expect(target.boards.list()).toHaveLength(deleted ? 1 : 2);
      },
    );

    it('stops at a task that cannot be deleted, and keeps the board with what is left', async () => {
      const { target, board, open } = await twoBoards();
      hoisted.deleteTask.current = (taskId) => { if (taskId === open.id) throw new Error('The folder is in use.'); };
      expect(await deleteProjectBoard(context, target.id, board.id))
        .toEqual({ deleted: false, block: { kind: 'task-failed', displayId: open.display_id, reason: 'The folder is in use.' }, deletedTaskCount: 1 });
      expect(target.boards.getById(board.id)).toBeDefined();
      expect(target.columnsOf(board.id).length).toBeGreaterThan(0);
      expect(target.tasks.getById(open.id)).toBeDefined();
    });

    it('leaves a task that moved to another board, and stops for an agent that started meanwhile', async () => {
      const { target, home, board, open } = await twoBoards();
      hoisted.deleteTask.current = (taskId) => {
        if (taskId === open.id) target.db.prepare('UPDATE tasks SET swimlane_id = ? WHERE id = ?').run(target.column(home.id, 'To Do').id, open.id);
      };
      expect((await deleteProjectBoard(context, target.id, board.id)).deleted).toBe(true);
      expect(target.tasks.getById(open.id)).toBeDefined();

      const { board: second } = await createProjectBoard(context, target.id, 'Second');
      const late = target.addTask(second.id, 'To Do', 'Late');
      hoisted.deleteTask.current = (taskId) => { liveTaskIds.add(taskId); };
      expect(await deleteProjectBoard(context, target.id, second.id))
        .toEqual({ deleted: false, block: { kind: 'agents', tasks: [{ displayId: late.display_id, title: 'Late' }] }, deletedTaskCount: 0 });
      expect(target.tasks.getById(late.id)).toBeDefined();
    });

    it('keeps the board when a task arrives while its tasks are being deleted', async () => {
      const { target, board, open } = await twoBoards();
      hoisted.deleteTask.current = (taskId) => {
        if (taskId === open.id) target.addTask(board.id, 'To Do', 'New arrival');
      };
      expect(await deleteProjectBoard(context, target.id, board.id)).toEqual({ deleted: false, block: { kind: 'tasks-added' }, deletedTaskCount: 2 });
      expect(target.boards.getById(board.id)).toBeDefined();
    });

    it('finishes when a Board Profile cannot be updated, and says the file was not saved', async () => {
      const { target, home, board } = await twoBoards();
      manager.setBoardProfiles([{ id: 'profile-1', name: 'Fast', columns: { [target.column(board.id, 'Planning').id]: { modelOverride: 'haiku' } } }] as never, target.path);
      makeNewer(target);
      const result = await deleteProjectBoard(context, target.id, board.id);
      expect(result).toEqual({ deleted: true, notSavedReason: expect.any(String) });
      expect(target.boards.list().map((entry) => entry.id)).toEqual([home.id]);
      expect(announced.some((event) => event.change === 'swimlane-updated')).toBe(true);
    });
  });

  /** A newer build saved the file: this one reads it and never writes it. Returns how to undo that. */
  function makeNewer(target: TestProject): () => void {
    const file = path.join(target.path, TEAM_FILE);
    const { version } = target.team();
    const save = (config: BoardConfig) => fs.writeFileSync(file, JSON.stringify(config, null, 2));
    save({ ...target.team(), version: 999 });
    return () => save({ ...target.team(), version });
  }

  /** The app started again: nothing this run applied is known any more. */
  function restart(): void {
    manager = new BoardConfigManager({ ephemeral: false });
    (context as unknown as { boardConfigManager: BoardConfigManager }).boardConfigManager = manager;
  }

  describe('in a project that is not open', () => {
    it.each(['create', 'duplicate', 'rename', 'reorder', 'delete'] as const)('%s keeps what a git pull added to the file', async (operation) => {
      const target = project('storefront');
      const home = target.boards.home();
      const { board } = await createProjectBoard(context, target.id, 'Bugfix');
      restart();
      const pulled = target.team();
      const file = path.join(target.path, TEAM_FILE);
      pulled.columns.splice(1, 0, { id: 'pulled-column', name: 'Pulled', color: '#123456' });
      pulled.boards?.push({
        id: 'pulled-board', name: 'Spike',
        columns: [{ id: 'spike-todo', name: 'To Do', role: 'todo' }, { id: 'spike-done', name: 'Done', role: 'done' }],
      });
      fs.writeFileSync(file, JSON.stringify(pulled, null, 2));

      if (operation === 'create') await createProjectBoard(context, target.id, 'Another');
      if (operation === 'duplicate') await duplicateProjectBoard(context, target.id, board.id, 'Another');
      if (operation === 'rename') await renameProjectBoard(context, target.id, board.id, 'Bugs');
      if (operation === 'reorder') await reorderProjectBoards(context, target.id, ['pulled-board', board.id, home.id]);
      if (operation === 'delete') expect(await deleteProjectBoard(context, target.id, board.id)).toMatchObject({ deleted: true });

      expect(target.team().columns.map((column) => column.id)).toContain('pulled-column');
      expect(target.team().boards?.map((entry) => entry.id)).toContain('pulled-board');
      expect(target.team().boards?.some((entry) => entry.id === board.id)).toBe(operation !== 'delete');
    });

    it('puts no old personal value in the team file after the local file was edited', async () => {
      const target = project('storefront');
      const planning = target.column(target.boards.home().id, 'Planning');
      applyLocal(target, { columns: [{ id: planning.id, name: 'Planning', modelOverride: 'my-own-model' }] } as never);
      restart();
      fs.writeFileSync(path.join(target.path, LOCAL_FILE), JSON.stringify({ columns: [{ id: planning.id, name: 'Planning', modelOverride: 'my-new-model' }] }));
      await duplicateProjectBoard(context, target.id, target.boards.home().id, 'Copy');
      const teamText = fs.readFileSync(path.join(target.path, TEAM_FILE), 'utf-8');
      expect(teamText).not.toContain('my-own-model');
      expect(teamText).not.toContain('my-new-model');
    });

    it('reads the file from the host first for a project over SSH', async () => {
      const source = project('storefront');
      const target = project('mobile');
      const hostFile = '/home/dev/storefront/' + TEAM_FILE;
      const pulled = source.team();
      pulled.columns.splice(1, 0, { id: 'pulled-column', name: 'Pulled', color: '#123456' });
      const hostFiles = new Map([[hostFile, JSON.stringify(pulled, null, 2)]]);
      // A remote project's folder here holds no team file.
      fs.rmSync(path.join(source.path, TEAM_FILE));
      setRemoteProjectLookup((projectPath) => (projectPath === source.path ? { hostId: 'host-1', path: '/home/dev/storefront' } : null));
      setRemoteTeamFileHost({
        readFile: async (_hostId, filePath) => ({ exists: hostFiles.has(filePath), content: hostFiles.get(filePath) ?? null }),
        writeFiles: async (_hostId, files) => {
          for (const file of files) hostFiles.set(file.path, file.content ?? '');
          return { conflicts: [] };
        },
      } as never);
      restart();

      const home = source.boards.home();
      const copied = await copyBoardToProject(context, { projectId: source.id, boardId: home.id }, { projectId: target.id, name: 'Copy' });
      expect(target.columnsOf(copied.board.id).map((column) => column.name)).toContain('Pulled');

      const { board, notSavedReason } = await createProjectBoard(context, source.id, 'Bugfix');
      expect(notSavedReason).toBeNull();
      await vi.waitFor(() => {
        const written = JSON.parse(hostFiles.get(hostFile) ?? '{}') as BoardConfig;
        expect(written.boards?.map((entry) => entry.id)).toEqual([board.id]);
        expect(written.columns.map((column) => column.id)).toContain('pulled-column');
      });
    });

    describe('over SSH, when the host stops answering', () => {
      /** A project on a host whose reads and writes can each be made to fail. */
      async function onHost() {
        const target = project('storefront');
        const hostFile = '/home/dev/storefront/' + TEAM_FILE;
        const hostFiles = new Map([[hostFile, fs.readFileSync(path.join(target.path, TEAM_FILE), 'utf-8')]]);
        fs.rmSync(path.join(target.path, TEAM_FILE));
        const failing = { reads: false, writes: false };
        setRemoteProjectLookup((projectPath) => (projectPath === target.path ? { hostId: 'host-1', path: '/home/dev/storefront' } : null));
        setRemoteTeamFileHost({
          readFile: async (_hostId, filePath) => {
            if (failing.reads) throw new Error('no answer');
            return { exists: hostFiles.has(filePath), content: hostFiles.get(filePath) ?? null };
          },
          writeFiles: async (_hostId, files) => {
            if (failing.writes) throw new Error('no answer');
            for (const file of files) hostFiles.set(file.path, file.content ?? '');
            return { conflicts: [] };
          },
        } as never);
        restart();
        const { board } = await createProjectBoard(context, target.id, 'Bugfix');
        const onHostNames = () => (JSON.parse(hostFiles.get(hostFile) ?? '{}') as BoardConfig).boards?.map((entry) => entry.name);
        await vi.waitFor(() => expect(onHostNames()).toEqual(['Bugfix']));
        return { target, board, failing, onHostNames };
      }

      it('notes the boards as written once the host has them, and not when the write failed', async () => {
        const { target, board, failing, onHostNames } = await onHost();
        await vi.waitFor(() => expect(target.boards.idsNeedingWrite()).toEqual([]));

        failing.writes = true;
        await renameProjectBoard(context, target.id, board.id, 'Bugs');
        await vi.waitFor(() => expect(console.warn).toHaveBeenCalled());
        expect(target.boards.idsNeedingWrite()).toEqual([board.id]);
        expect(onHostNames()).toEqual(['Bugfix']);
      });

      it('keeps an edit made while it was down through the next one', async () => {
        const { target, board, failing, onHostNames } = await onHost();
        failing.reads = true;
        const { notSavedReason } = await renameProjectBoard(context, target.id, board.id, 'Bugs');
        expect(notSavedReason).toEqual(expect.any(String));

        failing.reads = false;
        await createProjectBoard(context, target.id, 'Spike');
        expect(target.boards.list().map((entry) => entry.name)).toEqual(['Default', 'Bugs', 'Spike']);
        await vi.waitFor(() => expect(onHostNames()).toEqual(['Bugs', 'Spike']));
      });
    });
  });

  it.each([['lists boards', true], ['has one board', false]])(
    'keeps a copy whole when the file could not be written before a restart (a file that %s)',
    async (_name, listsBoards) => {
      const target = project('storefront');
      const home = target.boards.home();
      if (listsBoards) await createProjectBoard(context, target.id, 'Bugfix');
      const planning = target.column(home.id, 'Planning');
      applyLocal(target, { columns: [{ id: planning.id, name: 'Planning', modelOverride: 'my-own-model' }] } as never);
      const makeWritable = makeNewer(target);
      const { board, notSavedReason } = await duplicateProjectBoard(context, target.id, home.id, 'Copy');
      expect(notSavedReason).toEqual(expect.any(String));
      const names = target.columnsOf(board.id).map((column) => column.name);
      // An agent's copy into another project leaves this computer's value behind.
      const elsewhere = project('mobile');
      const { board: sent } = await copyBoardToProject(context, { projectId: target.id, boardId: board.id }, { projectId: elsewhere.id, name: 'Sent' });
      expect(elsewhere.columnsOf(sent.id).map((column) => column.name)).toEqual(names);
      expect(elsewhere.column(sent.id, 'Planning').model_override).toBeNull();

      restart();
      manager.applyConfig(target.id, target.path);
      expect(target.columnsOf(board.id).filter((column) => !column.is_ghost).map((column) => column.name)).toEqual(names);
      expect(target.column(board.id, 'Planning').model_override).toBe('my-own-model');

      makeWritable();
      expect(manager.writeBackForProject(target.id, target.path)).toBeNull();
      const written = target.team().boards?.find((entry) => entry.id === board.id);
      expect(written?.columns.map((column) => column.name)).toEqual(names);
      expect(fs.readFileSync(path.join(target.path, TEAM_FILE), 'utf-8')).not.toContain('my-own-model');
    },
  );
});
