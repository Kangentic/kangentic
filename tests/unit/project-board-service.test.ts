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
import type { IpcContext } from '../../src/main/ipc/ipc-context';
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
  const projects = new Map<string, TestProject>();

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'project-boards-'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    manager = new BoardConfigManager({ ephemeral: false });
    liveTaskIds = new Set();
    announced = [];
    const boardEvents = Object.assign(new EventEmitter(), {
      emitBoardChanged: (event: { projectId: string; change: string; ids: string[] }) => { announced.push(event); },
    });
    context = {
      projectRepo: { getById: (id: string) => projects.get(id) && { id, name: id, path: projects.get(id)?.path } },
      boardConfigManager: manager,
      sessionManager: { hasLiveOrStartingSession: (taskId: string) => liveTaskIds.has(taskId) },
      boardEvents,
    } as unknown as IpcContext;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    hoisted.deleteTask.current = null;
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
    it('adds To Do and Done, and names the first board once there are two', () => {
      const only = project('storefront');
      const homeColumns = only.columnsOf(only.boards.home().id);
      const { board, namedFirstBoard, notSavedReason } = createProjectBoard(context, only.id, '  Bugfix ');
      expect({ name: board.name, namedFirstBoard, notSavedReason }).toEqual({ name: 'Bugfix', namedFirstBoard: true, notSavedReason: null });
      expect(only.boards.list().map((entry) => entry.name)).toEqual(['Default', 'Bugfix']);
      expect(only.columnsOf(board.id).map(({ name, role, position, is_archived }) => ({ name, role, position, is_archived }))).toEqual([
        { name: 'To Do', role: 'todo', position: 0, is_archived: false },
        { name: 'Done', role: 'done', position: 1, is_archived: true },
      ]);
      expect(only.columnsOf(only.boards.home().id)).toEqual(homeColumns);
      expect(only.team().board?.name).toBe('Default');
      expect(only.team().boards?.map((entry) => entry.name)).toEqual(['Bugfix']);
      expect(createProjectBoard(context, only.id, 'Spike').namedFirstBoard).toBe(false);
    });

    it('refuses an empty name and a taken one in any case, the unnamed first board\'s included', () => {
      const only = project('storefront');
      expect(() => createProjectBoard(context, only.id, '  ')).toThrow('A board needs a name.');
      expect(() => createProjectBoard(context, only.id, 'default')).toThrow('A board named "Default" already exists.');
      expect(only.boards.list()).toHaveLength(1);
      createProjectBoard(context, only.id, 'Bugfix');
      expect(() => createProjectBoard(context, only.id, 'BUGFIX')).toThrow('A board named "Bugfix" already exists.');
    });
  });

  describe('duplicate', () => {
    it('copies columns, settings, automations and Board Profile entries, and no task', () => {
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

      const { board } = duplicateProjectBoard(context, source.id, home.id, 'Copy');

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
      expect(copied.flatMap((column) => source.tasks.listAllInSwimlane(column.id))).toEqual([]);
    });

    it('keeps a personal setting out of the team file', () => {
      const source = project('storefront');
      const home = source.boards.home();
      const planning = source.column(home.id, 'Planning');
      applyLocal(source, { columns: [{ id: planning.id, name: 'Planning', modelOverride: 'my-own-model' }] } as never);

      const { board } = duplicateProjectBoard(context, source.id, home.id, 'Copy');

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

    it('makes nothing when the local file has an edit the board has not taken', () => {
      const source = project('storefront');
      const home = source.boards.home();
      const planning = source.column(home.id, 'Planning');
      applyLocal(source, { columns: [{ id: planning.id, name: 'Planning', modelOverride: 'one' }] } as never);
      fs.writeFileSync(path.join(source.path, LOCAL_FILE), JSON.stringify({ columns: [{ id: planning.id, name: 'Planning', modelOverride: 'two' }] }));
      expect(() => duplicateProjectBoard(context, source.id, home.id, 'Copy')).toThrow(LOCAL_FILE);
      expect(source.boards.list().map((entry) => entry.name)).toEqual([null]);
    });

    it('rolls the board and the profile entries back when the local copy cannot be written', () => {
      const source = project('storefront');
      const home = source.boards.home();
      const planning = source.column(home.id, 'Planning');
      manager.setBoardProfiles([{ id: 'profile-1', name: 'Fast', columns: { [planning.id]: { modelOverride: 'haiku' } } }] as never, source.path);
      vi.spyOn(manager, 'copyLocalColumns').mockImplementation(() => { throw new Error('disk full'); });
      expect(() => duplicateProjectBoard(context, source.id, home.id, 'Copy')).toThrow('disk full');
      expect(source.boards.list().map((entry) => entry.name)).toEqual([null]);
      expect(source.swimlanes.listAll().every((column) => column.board_id === home.id)).toBe(true);
      expect(manager.getBoardProfiles(source.path)[0].columns).toEqual({ [planning.id]: { modelOverride: 'haiku' } });
    });
  });

  it('copies a board into another project with the team\'s values, and says what stayed behind', () => {
    const source = project('storefront');
    const target = project('mobile');
    const home = source.boards.home();
    const planning = source.column(home.id, 'Planning');
    source.swimlanes.update({ id: planning.id, model_override: 'team-model' });
    manager.writeBackForProject(source.id, source.path);
    applyLocal(source, { columns: [{ id: planning.id, name: 'Planning', modelOverride: 'my-own-model' }] } as never);
    const sourceText = fs.readFileSync(path.join(source.path, TEAM_FILE), 'utf-8');

    const { board, notes, namedFirstBoard } = copyBoardToProject(context, { projectId: source.id, boardId: home.id }, { projectId: target.id, name: 'From storefront' });

    expect(namedFirstBoard).toBe(true);
    expect(target.column(board.id, 'Planning').model_override).toBe('team-model');
    expect(target.columnsOf(board.id).map((column) => column.name)).toEqual(source.columnsOf(home.id).map((column) => column.name));
    expect(notes.join('\n')).toContain('"Planning"');
    expect(source.boards.list()).toHaveLength(1);
    expect(fs.readFileSync(path.join(source.path, TEAM_FILE), 'utf-8')).toBe(sourceText);
  });

  it('renames and reorders boards in the file too', () => {
    const only = project('storefront');
    const home = only.boards.home();
    const { board } = createProjectBoard(context, only.id, 'Bugfix');
    renameProjectBoard(context, only.id, board.id, 'Bugs');
    // Its own name in another case is not a clash.
    renameProjectBoard(context, only.id, board.id, 'BUGS');
    expect(() => renameProjectBoard(context, only.id, board.id, 'default')).toThrow('already exists');
    reorderProjectBoards(context, only.id, [board.id, home.id]);
    expect(only.boards.list().map((entry) => entry.name)).toEqual(['BUGS', 'Default']);
    expect(only.boards.home().id).toBe(home.id);
    expect(only.team().board).toMatchObject({ name: 'Default', position: 1 });
    expect(only.team().boards?.map((entry) => entry.name)).toEqual(['BUGS']);
  });

  describe('delete', () => {
    /** A project with a second board that holds one task in To Do and one in Done. */
    function twoBoards() {
      const target = project('storefront');
      const home = target.boards.home();
      const { board } = duplicateProjectBoard(context, target.id, home.id, 'Bugfix');
      const kept = target.addTask(home.id, 'To Do', 'On the first board');
      const open = target.addTask(board.id, 'To Do', 'Open');
      const finished = target.addTask(board.id, 'Done', 'Finished');
      target.tasks.archive(finished.id);
      announced = [];
      return { target, home, board, kept, open, finished };
    }

    it('deletes the board with every task on it, and nothing of another board', async () => {
      const { target, home, board, kept, open, finished } = twoBoards();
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
      expect(manager.getBoardProfiles(target.path)[0].columns).toEqual({ [planning.id]: { modelOverride: 'haiku' } });
      expect(announced.find((event) => event.change === 'task-deleted')?.ids.sort()).toEqual([open.id, finished.id].sort());
      // Opening the project again does not bring the board back.
      manager.applyConfig(target.id, target.path);
      expect(target.boards.list()).toHaveLength(1);
    });

    it('deletes the first board and puts the next one at the top of the file', async () => {
      const { target, home, board, kept, open } = twoBoards();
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
      const { board } = duplicateProjectBoard(context, target.id, home.id, 'Copy');
      await deleteProjectBoard(context, target.id, board.id);
      expect(target.local().columns).toHaveLength(1);
      expect((target.local().boards ?? []).flatMap((section) => section.columns)).toEqual([]);
    });

    it('never deletes the last board', async () => {
      const only = project('storefront');
      const task = only.addTask(only.boards.home().id, 'To Do', 'Kept');
      expect(await deleteProjectBoard(context, only.id, only.boards.home().id)).toEqual({ deleted: false, block: { kind: 'last-board' } });
      expect(only.tasks.getById(task.id)).toBeDefined();
    });

    it('is refused while an agent works on one of its tasks, and deletes none of them', async () => {
      const { target, board, open, finished } = twoBoards();
      liveTaskIds.add(open.id);
      expect(await deleteProjectBoard(context, target.id, board.id))
        .toEqual({ deleted: false, block: { kind: 'agents', tasks: [{ displayId: open.display_id, title: 'Open' }] } });
      expect(target.tasks.getById(finished.id)).toBeDefined();
    });

    it.each([['draft', false], ['running', false], ['paused', false], ['done', true]] as const)(
      'with a %s workflow on it, deletes: %s',
      async (state, deleted) => {
        const { target, board, open } = twoBoards();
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
      const { target, board, open } = twoBoards();
      hoisted.deleteTask.current = (taskId) => { if (taskId === open.id) throw new Error('The folder is in use.'); };
      expect(await deleteProjectBoard(context, target.id, board.id))
        .toEqual({ deleted: false, block: { kind: 'task-failed', displayId: open.display_id, reason: 'The folder is in use.' } });
      expect(target.boards.getById(board.id)).toBeDefined();
      expect(target.columnsOf(board.id).length).toBeGreaterThan(0);
      expect(target.tasks.getById(open.id)).toBeDefined();
    });

    it('leaves a task that moved to another board, and stops for an agent that started meanwhile', async () => {
      const { target, home, board, open } = twoBoards();
      hoisted.deleteTask.current = (taskId) => {
        if (taskId === open.id) target.db.prepare('UPDATE tasks SET swimlane_id = ? WHERE id = ?').run(target.column(home.id, 'To Do').id, open.id);
      };
      expect((await deleteProjectBoard(context, target.id, board.id)).deleted).toBe(true);
      expect(target.tasks.getById(open.id)).toBeDefined();

      const { board: second } = createProjectBoard(context, target.id, 'Second');
      const late = target.addTask(second.id, 'To Do', 'Late');
      hoisted.deleteTask.current = (taskId) => { liveTaskIds.add(taskId); };
      expect(await deleteProjectBoard(context, target.id, second.id))
        .toEqual({ deleted: false, block: { kind: 'agents', tasks: [{ displayId: late.display_id, title: 'Late' }] } });
      expect(target.tasks.getById(late.id)).toBeDefined();
    });

    it('keeps the board when a task arrives while its tasks are being deleted', async () => {
      const { target, board, open } = twoBoards();
      hoisted.deleteTask.current = (taskId) => {
        if (taskId === open.id) target.addTask(board.id, 'To Do', 'New arrival');
      };
      expect(await deleteProjectBoard(context, target.id, board.id)).toEqual({ deleted: false, block: { kind: 'tasks-added' } });
      expect(target.boards.getById(board.id)).toBeDefined();
    });
  });
});
