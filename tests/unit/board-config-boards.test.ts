/**
 * A project's boards in kangentic.json (GitHub #1075).
 *
 * The file is shared through git, so it is read by installs that made their own
 * boards, on branches older and newer than the boards themselves. What is lost
 * when this breaks is somebody's columns: another board's, a teammate's, or the
 * ones an older branch still has.
 *
 * Drives the real BoardConfigManager over real SQLite and real files. Each
 * install has its own database, and the project folder stands for the checkout.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type Database from 'better-sqlite3';

const hoisted = vi.hoisted(() => ({ databases: new Map<string, unknown>() }));
vi.mock('../../src/main/db/database', () => ({
  getProjectDb: (projectId: string) => hoisted.databases.get(projectId),
}));

import { BoardConfigManager } from '../../src/main/config/board-config-manager';
import { LOCAL_FILE, TEAM_FILE, validateBoardConfig } from '../../src/main/config/board-config/config-helpers';
import { AutomationRepository } from '../../src/main/db/repositories/automation-repository';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import type { BoardConfig } from '../../src/shared/types';
import { openTestDatabase } from './helpers/test-database';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { BoardRepository } from '../../src/main/db/repositories/board-repository';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { openTwoBoards } from './helpers/two-boards';

interface Install {
  db: Database.Database;
  boards: BoardRepository;
  swimlanes: SwimlaneRepository;
  /** Apply then export, as a project open does. Returns the apply's warnings. */
  open: () => string[];
  /** The export a board edit runs. */
  save: () => string | null;
  names: () => Array<string | null>;
  columnNames: (boardName: string | null) => string[];
}

describe('the boards in kangentic.json', () => {
  let projectDir: string;
  const installs: Install[] = [];

  beforeEach(() => {
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'board-config-boards-'));
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const install of installs.splice(0)) install.db.close();
    hoisted.databases.clear();
    fs.rmSync(projectDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const teamPath = () => path.join(projectDir, TEAM_FILE);
  const localPath = () => path.join(projectDir, LOCAL_FILE);
  const readTeam = (): BoardConfig => JSON.parse(fs.readFileSync(teamPath(), 'utf-8')) as BoardConfig;
  const readText = (filePath: string): string => fs.readFileSync(filePath, 'utf-8');
  const write = (filePath: string, value: unknown) => fs.writeFileSync(filePath, JSON.stringify(value, null, 2));

  function install(db: Database.Database): Install {
    const projectId = `install-${installs.length}`;
    hoisted.databases.set(projectId, db);
    const manager = new BoardConfigManager({ ephemeral: false });
    const boards = new BoardRepository(db);
    const swimlanes = new SwimlaneRepository(db);
    const created: Install = {
      db, boards, swimlanes,
      open: () => {
        const { warnings } = manager.applyConfig(projectId, projectDir);
        manager.writeBackForProject(projectId, projectDir);
        return warnings;
      },
      save: () => manager.writeBackForProject(projectId, projectDir),
      names: () => boards.list().map((board) => board.name),
      columnNames: (boardName) => {
        const board = boards.list().find((candidate) => candidate.name === boardName);
        return board ? swimlanes.listForBoard(board.id).filter((lane) => !lane.is_ghost).map((lane) => lane.name) : [];
      },
    };
    installs.push(created);
    return created;
  }

  function oneBoard(): Install {
    const db = openTestDatabase();
    runProjectMigrations(db);
    return install(db);
  }

  /** Two boards with the same column names, the first named as creating the second one names it. */
  function twoBoards(): Install {
    const created = install(openTwoBoards().db);
    created.boards.rename(created.boards.home().id, 'Default');
    return created;
  }

  /** Every column of every board as rows, to compare a database before and after. */
  const rowsOf = (target: Install) => [target.boards.list(), target.swimlanes.listAll(), new AutomationRepository(target.db).listAll()];

  it('writes neither board key for a project with one board', () => {
    const only = oneBoard();
    only.open();
    expect(readTeam()).not.toHaveProperty('board');
    expect(readTeam()).not.toHaveProperty('boards');
    expect(readTeam().version).toBe(1);
  });

  it('writes the home board at the top level and the others under boards', () => {
    const project = twoBoards();
    project.save();
    const team = readTeam();
    expect(team.version).toBe(7);
    expect(team.board).toEqual({ id: project.boards.home().id, name: 'Default' });
    expect(team.boards?.map((board) => board.name)).toEqual(['Bugfix']);
    expect(team.columns.map((column) => column.name)).toEqual(project.columnNames('Default'));
    expect(team.boards?.[0].columns.map((column) => column.name)).toEqual(project.columnNames('Bugfix'));
    const text = readText(teamPath());
    project.open();
    expect(readText(teamPath())).toBe(text);
  });

  it('gives two installs the same boards, ids and order from one file', () => {
    const author = twoBoards();
    author.boards.reorder(author.boards.list().map((board) => board.id).reverse());
    author.save();
    const text = readText(teamPath());

    // A teammate whose own first board has another id, and other column ids.
    const teammate = oneBoard();
    expect(teammate.boards.home().id).not.toBe(author.boards.home().id);
    teammate.open();

    expect(teammate.boards.list().map(({ id, name, position, is_home }) => ({ id, name, position, is_home })))
      .toEqual(author.boards.list().map(({ id, name, position, is_home }) => ({ id, name, position, is_home })));
    expect(teammate.swimlanes.listAll().map((lane) => [lane.id, lane.board_id])).toEqual(author.swimlanes.listAll().map((lane) => [lane.id, lane.board_id]));
    expect({ ...JSON.parse(readText(teamPath())), _modifiedBy: null }).toEqual({ ...JSON.parse(text), _modifiedBy: null });
  });

  it('resolves a plan exit and a column move on the board they are on', () => {
    const project = twoBoards();
    const [first, second] = ['Default', 'Bugfix'].map((name) => {
      const board = project.boards.list().find((candidate) => candidate.name === name)!;
      const lanes = project.swimlanes.listForBoard(board.id);
      const planning = lanes.find((lane) => lane.name === 'Planning')!;
      const executing = lanes.find((lane) => lane.name === 'Executing')!;
      project.swimlanes.update({ id: planning.id, plan_exit_target_id: executing.id });
      return { planning, executing };
    });
    project.save();
    project.open();
    expect(project.swimlanes.getById(first.planning.id)?.plan_exit_target_id).toBe(first.executing.id);
    expect(project.swimlanes.getById(second.planning.id)?.plan_exit_target_id).toBe(second.executing.id);
  });

  describe('a branch whose file has no boards key', () => {
    /** The file as it was before the second board, with the home board's own column ids. */
    function olderBranch(project: Install): string {
      project.save();
      const { board: _board, boards: _boards, ...older } = readTeam();
      write(teamPath(), { ...older, version: 1 });
      return readText(teamPath());
    }

    it('removes no board, and is not given the boards on open', () => {
      const project = twoBoards();
      olderBranch(project);
      const before = rowsOf(project);
      project.open();
      expect(rowsOf(project)).toEqual(before);
      expect(readTeam()).not.toHaveProperty('boards');
    });

    it('keeps the key out for a home board edit, and writes every board for an edit to another', () => {
      const project = twoBoards();
      olderBranch(project);
      project.open();
      const lane = (boardName: string) => project.swimlanes
        .listForBoard(project.boards.list().find((board) => board.name === boardName)!.id)
        .find((candidate) => candidate.name === 'Planning')!;

      project.swimlanes.update({ id: lane('Default').id, description: 'Home edit' });
      project.save();
      expect(readTeam()).not.toHaveProperty('boards');
      expect(readTeam().columns.find((column) => column.name === 'Planning')?.description).toBe('Home edit');

      project.swimlanes.update({ id: lane('Bugfix').id, description: 'Bugfix edit' });
      project.save();
      expect(readTeam().boards?.[0].columns.find((column) => column.name === 'Planning')?.description).toBe('Bugfix edit');
      expect(project.boards.idsNeedingWrite()).toEqual([]);
    });

    it('leaves the file and the project alone when its columns are a board that was deleted', () => {
      const project = twoBoards();
      olderBranch(project);
      // Delete the home board: Bugfix takes its place.
      const [home, other] = project.boards.list();
      project.boards.setHome(other.id);
      for (const lane of project.swimlanes.listForBoard(home.id)) project.db.prepare('DELETE FROM swimlanes WHERE id = ?').run(lane.id);
      expect(project.boards.deleteIfEmpty(home.id)).toBe(true);

      const file = readText(teamPath());
      const before = rowsOf(project);
      expect(project.open()).toEqual([expect.stringContaining('columns of a deleted board')]);
      expect(readText(teamPath())).toBe(file);
      expect(rowsOf(project)).toEqual(before);
    });
  });

  describe('the columns only this computer has', () => {
    const localOf = (): Partial<BoardConfig> => JSON.parse(readText(localPath())) as Partial<BoardConfig>;
    const boardNamed = (project: Install, name: string) => project.boards.list().find((board) => board.name === name)!;
    const planningOn = (project: Install, name: string) =>
      project.swimlanes.listForBoard(boardNamed(project, name).id).find((lane) => lane.name === 'Planning')!;

    it('do not make a deleted board\'s file look like the board they are on', () => {
      const project = twoBoards();
      project.save();
      const { board: _board, boards: _boards, ...older } = readTeam();
      const [home, other] = project.boards.list();
      project.boards.setHome(other.id);
      for (const lane of project.swimlanes.listForBoard(home.id)) project.db.prepare('DELETE FROM swimlanes WHERE id = ?').run(lane.id);
      expect(project.boards.deleteIfEmpty(home.id)).toBe(true);
      write(teamPath(), { ...older, version: 1 });
      write(localPath(), { columns: [{ id: planningOn(project, 'Bugfix').id, name: 'My planning' }] });

      const before = rowsOf(project);
      project.open();
      expect(rowsOf(project)).toEqual(before);
    });

    it('stay off the board that takes the place of theirs, and come back with it', () => {
      const project = twoBoards();
      project.save();
      const full = readTeam();
      const planning = planningOn(project, 'Default');
      const mine = { id: planning.id, name: 'My planning', description: 'Mine' };
      write(localPath(), { columns: [mine] });
      project.open();
      expect(project.swimlanes.getById(planning.id)).toMatchObject({ name: 'My planning', description: 'Mine' });

      // A teammate deleted Default, so Bugfix is at the top of the file.
      const { columns, ...bugfix } = full.boards![0];
      write(teamPath(), { ...full, board: bugfix, columns, boards: [] });
      for (let opened = 0; opened < 2; opened += 1) {
        project.open();
        expect(project.names()).toEqual(['Bugfix']);
        expect(project.columnNames('Bugfix')).toEqual(columns.map((column) => column.name));
        expect(readTeam().columns.map((column) => column.name)).toEqual(columns.map((column) => column.name));
      }
      expect(localOf()).toEqual({ columns: [], boards: [{ id: full.board!.id, columns: [mine] }] });

      write(teamPath(), full);
      project.open();
      expect(project.swimlanes.getById(planning.id)).toMatchObject({ name: 'My planning', description: 'Mine' });
    });

    it('keep their settings out of the team file when the file has another board at its top', () => {
      const project = twoBoards();
      project.save();
      const full = readTeam();
      const planning = planningOn(project, 'Default');
      write(localPath(), { columns: [{ id: planning.id, description: 'Mine' }] });
      project.open();

      const { columns, ...bugfix } = full.boards![0];
      write(teamPath(), { ...full, board: { ...bugfix, position: 1 }, columns, boards: [{ ...full.board, columns: full.columns }] });
      project.open();
      expect(project.boards.home().name).toBe('Bugfix');
      expect(project.swimlanes.getById(planning.id)?.description).toBe('Mine');
      expect(readText(teamPath())).not.toContain('Mine');
    });
  });

  it('makes a home board of its own for a file that lists this project\'s home board among the others', () => {
    const project = oneBoard();
    project.open();
    const { columns, ...rest } = readTeam();
    const homeId = project.boards.home().id;
    write(teamPath(), {
      ...rest,
      version: 7,
      board: { name: 'Main' },
      columns: [{ name: 'To Do', role: 'todo' }, { name: 'Done', role: 'done' }],
      boards: [{ id: homeId, name: 'Older', columns }],
    });
    project.open();
    expect(project.names()).toEqual(['Main', 'Older']);
    expect(project.boards.home().name).toBe('Main');
    expect(project.columnNames('Main')).toEqual(['To Do', 'Done']);
    expect(project.columnNames('Older')).toEqual(columns.map((column) => column.name));
  });

  it('gives a new column its automations when the one it replaces moved to another board', () => {
    const project = twoBoards();
    project.save();
    const team = readTeam();
    const position = team.columns.findIndex((column) => column.name === 'Planning');
    const say = (message: string) => ({ onEnter: [{ name: 'Say', type: 'send_message', message }] });
    const [moved] = team.columns.splice(position, 1, { id: 'new-planning', name: 'Planning', automations: say('/plan') } as never);
    team.boards![0].columns.splice(1, 0, { ...moved, name: 'Triage', automations: say('/triage') } as never);
    write(teamPath(), team);
    project.open();
    const automations = new AutomationRepository(project.db);
    expect(automations.listForColumn('new-planning').map((row) => row.config)).toEqual([expect.objectContaining({ message: '/plan' })]);
    expect(automations.listForColumn(moved.id!).map((row) => row.config)).toEqual([expect.objectContaining({ message: '/triage' })]);
  });

  it('has nothing to write after the boards are put in the order they are in', () => {
    const project = twoBoards();
    project.save();
    project.boards.reorder(project.boards.list().map((board) => board.id));
    expect(project.boards.idsNeedingWrite()).toEqual([]);
  });

  describe('a board a teammate deleted', () => {
    it('goes when it holds no task', () => {
      const project = twoBoards();
      project.save();
      write(teamPath(), { ...readTeam(), boards: [] });
      project.open();
      expect(project.names()).toEqual(['Default']);
      expect(project.swimlanes.listAll()).toEqual(project.swimlanes.listHome());
      expect(readTeam().boards).toEqual([]);
      expect(readTeam().version).toBe(7);
    });

    it('keeps its tasks, off the file, and comes back with it', () => {
      const project = twoBoards();
      project.save();
      const full = readTeam();
      const bugfixId = full.boards![0].id!;
      const planning = project.swimlanes.listForBoard(bugfixId).find((lane) => lane.name === 'Planning')!;
      const tasks = new TaskRepository(project.db);
      const task = tasks.create({ title: 'Broken link', description: '', swimlane_id: planning.id });

      write(teamPath(), { ...full, boards: [] });
      project.open();
      expect(tasks.getById(task.id)?.swimlane_id).toBe(planning.id);
      expect(project.swimlanes.listForBoard(bugfixId)).toMatchObject([{ id: planning.id, is_ghost: true }]);
      expect(readTeam().boards).toEqual([]);

      write(teamPath(), full);
      project.open();
      expect(project.columnNames('Bugfix')).toEqual(full.boards![0].columns.map((column) => column.name));
      expect(tasks.getById(task.id)?.swimlane_id).toBe(planning.id);
    });

    it('stays when it was made here and never reached a file', () => {
      const project = twoBoards();
      project.save();
      const { id } = project.boards.create({ name: 'Spikes' });
      project.swimlanes.create({ board_id: id, name: 'To Do', role: 'todo', position: 0 });
      project.swimlanes.create({ board_id: id, name: 'Done', role: 'done', position: 1 });
      project.open();
      expect(project.names()).toEqual(['Default', 'Bugfix', 'Spikes']);
      expect(readTeam().boards?.map((board) => board.name)).toEqual(['Bugfix', 'Spikes']);
    });
  });

  // Measured against v0.75.1: it applies the top-level columns to the whole
  // project, so it deletes every other board's empty columns and makes a ghost
  // of each one that has tasks. It never writes the newer file.
  it('gives a board back the columns an older build removed', () => {
    const project = twoBoards();
    const bugfixId = project.boards.list().find((board) => board.name === 'Bugfix')!.id;
    const lanes = project.swimlanes.listForBoard(bugfixId);
    const laneNamed = (name: string) => lanes.find((lane) => lane.name === name)!;
    project.swimlanes.update({ id: laneNamed('Planning').id, plan_exit_target_id: laneNamed('Executing').id });
    new AutomationRepository(project.db).replaceForColumn(laneNamed('Executing').id, [
      { name: 'Say', type: 'send_message', trigger: 'enter', enabled: true, config: { message: '/fix' } },
    ]);
    const task = new TaskRepository(project.db).create({ title: 'Broken link', description: '', swimlane_id: laneNamed('Planning').id });
    project.save();
    project.open();
    const comparable = () => ({
      lanes: project.swimlanes.listAll().map(({ created_at: _createdAt, ...lane }) => lane),
      automations: new AutomationRepository(project.db).listAll().map((row) => [row.swimlane_id, row.name, row.config_json]),
    });
    const before = comparable();

    project.db.prepare('UPDATE swimlanes SET plan_exit_target_id = NULL WHERE board_id = ?').run(bugfixId);
    project.db.prepare('DELETE FROM column_automations WHERE swimlane_id IN (SELECT id FROM swimlanes WHERE board_id = ?)').run(bugfixId);
    project.db.prepare('DELETE FROM swimlanes WHERE board_id = ? AND id <> ?').run(bugfixId, task.swimlane_id);
    project.swimlanes.setGhost(task.swimlane_id, true);

    project.open();
    expect(comparable()).toEqual(before);
    expect(new TaskRepository(project.db).getById(task.id)?.swimlane_id).toBe(task.swimlane_id);
  });

  it('keeps a personal setting on another board out of the team file', () => {
    const project = twoBoards();
    project.save();
    const team = readText(teamPath());
    const bugfix = readTeam().boards![0];
    const planning = bugfix.columns.find((column) => column.name === 'Planning')!;
    write(localPath(), { boards: [{ id: bugfix.id, columns: [{ id: planning.id, description: 'Mine' }] }] });

    project.open();
    expect(project.swimlanes.getById(planning.id!)?.description).toBe('Mine');
    expect(readText(teamPath())).toBe(team);

    // An edit to the field goes to the file that sets it.
    project.swimlanes.update({ id: planning.id!, description: 'Still mine' });
    project.save();
    expect(readText(teamPath())).toBe(team);
    expect(JSON.parse(readText(localPath()))).toEqual({
      boards: [{ id: bugfix.id, columns: [{ id: planning.id, description: 'Still mine' }] }],
    });
  });

  it('moves a column the file has on another board, with its tasks', () => {
    const project = twoBoards();
    project.save();
    const team = readTeam();
    const [moved] = team.columns.splice(team.columns.findIndex((column) => column.name === 'Planning'), 1);
    team.boards![0].columns.splice(1, 0, { ...moved, name: 'Triage' });
    const task = new TaskRepository(project.db).create({ title: 'Plan it', description: '', swimlane_id: moved.id! });
    write(teamPath(), team);
    project.open();
    expect(project.swimlanes.getById(moved.id!)).toMatchObject({ name: 'Triage', board_id: team.boards![0].id });
    expect(new TaskRepository(project.db).getById(task.id)?.swimlane_id).toBe(moved.id);
  });

  describe('a file with one bad board is rejected whole', () => {
    const columns = (prefix: string) => [{ id: `${prefix}-todo`, name: 'To Do', role: 'todo' }, { id: `${prefix}-done`, name: 'Done', role: 'done' }];
    const file = (boards: unknown, board: unknown = { id: 'home', name: 'Default' }): BoardConfig =>
      ({ version: 7, board, columns: columns('home'), boards }) as unknown as BoardConfig;

    it.each([
      ['boards is not a list', file({})],
      ['a board is not an object', file(['Bugfix'])],
      ['a board has no name', file([{ id: 'b', columns: columns('b') }])],
      ['a board has no columns', file([{ id: 'b', name: 'Bugfix', columns: [] }])],
      ['two boards share a name, ignoring case', file([{ id: 'b', name: 'default', columns: columns('b') }])],
      ['the home board\'s name is not text', file([], { id: 'home', name: 5 })],
      ['a board\'s id is not text', file([{ id: 5, name: 'Bugfix', columns: columns('b') }])],
      ['a board has the name the unnamed home board gets', file([{ id: 'b', name: 'Default', columns: columns('b') }], { id: 'home' })],
      ['two boards share an id', file([{ id: 'home', name: 'Bugfix', columns: columns('b') }])],
      ['a column id is on two boards', file([{ id: 'b', name: 'Bugfix', columns: columns('home') }])],
      ['a board has two columns of one name', file([{ id: 'b', name: 'Bugfix', columns: [...columns('b'), { id: 'x', name: 'Done' }] }])],
    ])('%s', (_reason, config) => {
      expect(validateBoardConfig(config)).not.toBeNull();
    });

    it('and one with good boards is not', () => {
      expect(validateBoardConfig(file([{ id: 'b', name: 'Bugfix', columns: columns('b') }]))).toBeNull();
    });
  });
});
