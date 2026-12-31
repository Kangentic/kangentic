/**
 * A project with two boards that use the same column names (#1075). Every
 * lookup below answered from the only board a project had. A lookup that
 * forgets the board still finds a column, just on the wrong board, so each test
 * asserts the column's id and never its name.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Database from 'better-sqlite3';
import type { BoardProfile, Swimlane, Task } from '../../src/shared/types';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import { BoardRepository } from '../../src/main/db/repositories/board-repository';
import { AutomationRepository } from '../../src/main/db/repositories/automation-repository';
import { SwimlaneRepository } from '../../src/main/db/repositories/swimlane-repository';
import { resolveMoveTarget } from '../../src/main/automations/move-target';
import { resolveColumn } from '../../src/main/agent/commands/column-resolver';
import { teardownOfColumn } from '../../src/main/agent/commands/running-work-guard';
import { boardMoveWaitRefusal, remapRouteToBoard, restoreRouteAfterRollback } from '../../src/main/workflows/workflow-board-remap';
import { pruneProfileReferencesForColumn } from '../../src/shared/board/board-profile-references';
import { openTwoBoards, type TwoBoards } from './helpers/two-boards';

describe('the boards migration', () => {
  let db: Database.Database;

  beforeEach(() => {
    db = new Database(':memory:');
    runProjectMigrations(db);
  });
  afterEach(() => db.close());

  it('makes one unnamed home board and puts every column on it', () => {
    const boards = new BoardRepository(db).list();
    expect(boards).toHaveLength(1);
    expect(boards[0]).toMatchObject({ name: null, is_home: true });
    const lanes = new SwimlaneRepository(db).listAll();
    expect(lanes.length).toBeGreaterThan(0);
    expect(new Set(lanes.map((lane) => lane.board_id))).toEqual(new Set([boards[0].id]));
  });

  it('changes nothing on a second open', () => {
    const before = { boards: new BoardRepository(db).list(), lanes: new SwimlaneRepository(db).listAll() };
    runProjectMigrations(db);
    expect({ boards: new BoardRepository(db).list(), lanes: new SwimlaneRepository(db).listAll() }).toEqual(before);
  });

  it('puts a column an older build added, or one whose board is gone, on the home board', () => {
    const swimlanes = new SwimlaneRepository(db);
    const boards = new BoardRepository(db);
    // Reordered, so the home board is not the first one.
    const other = boards.create({ name: 'Bugfix' });
    boards.reorder([other.id, boards.home().id]);
    const unowned = swimlanes.create({ name: 'Unowned' });
    const orphan = swimlanes.create({ name: 'Orphan' });
    db.prepare('UPDATE swimlanes SET board_id = NULL WHERE id = ?').run(unowned.id);
    db.prepare("UPDATE swimlanes SET board_id = 'gone' WHERE id = ?").run(orphan.id);

    // Read before the next open heals the rows, and after.
    expect(swimlanes.getById(unowned.id)?.board_id).toBe(boards.home().id);
    runProjectMigrations(db);
    const stored = db.prepare('SELECT board_id FROM swimlanes WHERE id IN (?, ?)').all(unowned.id, orphan.id);
    expect(stored).toEqual([{ board_id: boards.home().id }, { board_id: boards.home().id }]);
  });
});

describe('two boards with the same column names', () => {
  let project: TwoBoards;

  beforeEach(() => { project = openTwoBoards(); });
  afterEach(() => project.db.close());

  const positionsOf = (boardId: string) => project.swimlanes.listForBoard(boardId).map((lane) => [lane.name, lane.position]);

  it('adds a column before its own board\'s Done and leaves the other board alone', () => {
    const homeBefore = positionsOf(project.home.id);
    const created = project.swimlanes.create({ name: 'Triage', board_id: project.other.id });
    const names = project.swimlanes.listForBoard(project.other.id).map((lane) => lane.name);
    expect(names.indexOf('Triage')).toBe(names.indexOf('Done') - 1);
    expect(created.position).toBe(project.column('other', 'Done').position - 1);
    expect(positionsOf(project.home.id)).toEqual(homeBefore);
  });

  it('reorders one board, and refuses an order that spans two', () => {
    const homeBefore = positionsOf(project.home.id);
    const [todo, first, second, ...rest] = project.swimlanes.listForBoard(project.other.id).map((lane) => lane.id);
    project.swimlanes.reorder([todo, second, first, ...rest]);
    expect(project.swimlanes.listForBoard(project.other.id).map((lane) => lane.id)).toEqual([todo, second, first, ...rest]);
    expect(positionsOf(project.home.id)).toEqual(homeBefore);
    expect(() => project.swimlanes.reorder([todo, project.column('home', 'Planning').id])).toThrow('one board');
  });

  it.each(['home', 'other'] as const)('finds "next" and a named column on the %s board', (board) => {
    const columns = project.swimlanes.listAll();
    const planning = project.column(board, 'Planning');
    const next = resolveMoveTarget(columns, planning.id, null);
    const named = resolveMoveTarget(columns, planning.id, 'Testing');
    expect(next.ok && next.column.id).toBe(project.column(board, 'Executing').id);
    expect(named.ok && named.column.id).toBe(project.column(board, 'Testing').id);
  });

  it.each(['home', 'other'] as const)('resolves an agent\'s column name on the %s board', (board) => {
    const boardId = project[board].id;
    const resolved = resolveColumn(project.db, 'Done', boardId, 'todo', { includeArchivedDone: true });
    expect('swimlane' in resolved && resolved.swimlane.id).toBe(project.column(board, 'Done').id);
  });

  it('renames a Move to column target only on the renamed column\'s board', () => {
    const automations = new AutomationRepository(project.db);
    for (const board of ['home', 'other'] as const) {
      automations.replaceForColumn(project.column(board, 'Executing').id, [
        { name: 'Test it', type: 'move_to_column', trigger: 'turn_end', enabled: true, config: { targetColumn: 'Testing' } },
      ]);
    }
    project.swimlanes.update({ id: project.column('other', 'Testing').id, name: 'Verify' });
    const targetOn = (board: 'home' | 'other') => automations.listForColumn(project.column(board, 'Executing').id)[0].config.targetColumn;
    expect(targetOn('other')).toBe('Verify');
    expect(targetOn('home')).toBe('Testing');
  });

  it('clears a deleted column\'s plan exit target only for its own board', () => {
    const deleted = project.column('other', 'Testing');
    const profile: BoardProfile = {
      id: 'profile-1',
      name: 'Heavy',
      columns: {
        [project.column('home', 'Planning').id]: { planExitTarget: 'Testing' },
        [project.column('other', 'Planning').id]: { planExitTarget: 'Testing' },
      },
    };
    const { profiles, clearedPlanExitTargets } = pruneProfileReferencesForColumn([profile], {
      columnId: deleted.id,
      columnName: deleted.name,
      boardColumnIds: new Set(project.swimlanes.listForBoard(project.other.id).map((lane) => lane.id)),
    });
    expect(clearedPlanExitTargets).toBe(1);
    expect(profiles[0].columns[project.column('home', 'Planning').id]).toEqual({ planExitTarget: 'Testing' });
  });

  it('reads a move between To Do columns as no reset, and any other move to To Do as one', () => {
    const otherTodo = project.column('other', 'To Do');
    expect(teardownOfColumn(otherTodo, project.column('home', 'To Do'))).toBeNull();
    expect(teardownOfColumn(otherTodo, project.column('home', 'Planning'))).toMatchObject({ kind: 'todo' });
  });

  describe('a workflow task that changes board', () => {
    const workflowTask = (overrides: Partial<Task> = {}): Task => ({
      id: 'task-1',
      display_id: 12,
      title: 'Fix the login page',
      workflow_id: 'workflow-1',
      swimlane_id: project.column('home', 'Planning').id,
      route_start_swimlane_id: project.column('home', 'Planning').id,
      route_last_swimlane_id: project.column('home', 'Done').id,
      skipped_swimlane_ids: [project.column('home', 'Testing').id],
      wait_swimlane_ids: [project.column('home', 'Code Review').id],
      ...overrides,
    } as Task);
    const move = (task: Task, to: Swimlane) => {
      const tasks = { setRoute: vi.fn(), setWaits: vi.fn() };
      remapRouteToBoard(tasks, task, project.swimlanes.listAll(), to.id);
      return tasks;
    };

    it('points its route, skipped columns and waits at the new board', () => {
      const tasks = move(workflowTask(), project.column('other', 'Planning'));
      expect(tasks.setRoute).toHaveBeenCalledWith('task-1', {
        route_start_swimlane_id: project.column('other', 'Planning').id,
        route_last_swimlane_id: project.column('other', 'Done').id,
        skipped_swimlane_ids: [project.column('other', 'Testing').id],
      });
      expect(tasks.setWaits).toHaveBeenCalledWith('task-1', [project.column('other', 'Code Review').id]);
    });

    it('drops a skipped column the new board does not have, and opens a missing route end', () => {
      project.swimlanes.delete(project.column('other', 'Testing').id);
      const task = workflowTask({ route_last_swimlane_id: project.column('home', 'Testing').id });
      expect(move(task, project.column('other', 'Planning')).setRoute).toHaveBeenCalledWith('task-1', {
        route_start_swimlane_id: project.column('other', 'Planning').id,
        route_last_swimlane_id: null,
        skipped_swimlane_ids: [],
      });
    });

    it('refuses the move when the new board has no column for a wait, and names it', () => {
      project.swimlanes.delete(project.column('other', 'Code Review').id);
      const columns = project.swimlanes.listAll();
      expect(boardMoveWaitRefusal(workflowTask(), columns, project.column('other', 'Planning').id)).toContain('Code Review');
      expect(boardMoveWaitRefusal(workflowTask(), columns, project.column('home', 'Executing').id)).toBeNull();
    });

    it('lets a card leave once its wait is behind it, unless the move takes it back to To Do', () => {
      project.swimlanes.delete(project.column('other', 'Code Review').id);
      const columns = project.swimlanes.listAll();
      const reviewed = workflowTask({ swimlane_id: project.column('home', 'Testing').id });
      expect(boardMoveWaitRefusal(reviewed, columns, project.column('other', 'Testing').id)).toBeNull();
      expect(boardMoveWaitRefusal(reviewed, columns, project.column('other', 'Done').id)).toBeNull();
      expect(boardMoveWaitRefusal(reviewed, columns, project.column('other', 'Planning').id)).toContain('Code Review');
      expect(boardMoveWaitRefusal(reviewed, columns, project.column('other', 'To Do').id)).toContain('Code Review');
    });

    it('gives the card its own board\'s route and waits back when the move failed', () => {
      const tasks = { setRoute: vi.fn(), setWaits: vi.fn() };
      const task = workflowTask();
      restoreRouteAfterRollback(tasks, task, project.swimlanes.listAll(), project.column('home', 'Executing').id);
      expect(tasks.setRoute).not.toHaveBeenCalled();
      restoreRouteAfterRollback(tasks, task, project.swimlanes.listAll(), project.column('other', 'Planning').id);
      expect(tasks.setRoute).toHaveBeenCalledWith('task-1', {
        route_start_swimlane_id: task.route_start_swimlane_id,
        route_last_swimlane_id: task.route_last_swimlane_id,
        skipped_swimlane_ids: task.skipped_swimlane_ids,
      });
      expect(tasks.setWaits).toHaveBeenCalledWith('task-1', task.wait_swimlane_ids);
    });

    it('writes nothing on a move that stays on its board, or for a task in no workflow', () => {
      expect(move(workflowTask(), project.column('home', 'Executing')).setRoute).not.toHaveBeenCalled();
      expect(move(workflowTask({ workflow_id: null }), project.column('other', 'Planning')).setRoute).not.toHaveBeenCalled();
    });
  });
});
