/**
 * The MCP board tools in a project with several boards (GitHub #1075).
 *
 * What a user loses if this breaks: a task filed on, or a column changed on, a
 * board they did not mean, with a reply that says it worked. Both boards of the
 * fixture use the same column names, so a lookup that forgets the board still
 * finds a column, and each case checks the row and not the name.
 *
 * Real tools, resolver, handlers and SQLite. Only the context's side effects
 * (spawning, pushes) are stubs.
 */
import type Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => ({ databases: new Map<string, unknown>(), contexts: new Map<string, unknown>() }));
vi.mock('../../src/main/db/database', () => ({
  getProjectDb: (projectId: string) => hoisted.databases.get(projectId),
  getOpenProjectDb: (projectId: string) => hoisted.databases.get(projectId) ?? null,
  peekProjectDb: () => null,
}));
vi.mock('../../src/main/agent/mcp-project-context', () => ({
  buildCommandContextForProject: (_ipcContext: unknown, projectId: string) => hoisted.contexts.get(projectId),
}));

import { commandHandlers, type CommandContext } from '../../src/main/agent/commands';
import { RequestResolver } from '../../src/main/agent/mcp-http/project-resolver';
import { registerAutomationTools } from '../../src/main/agent/mcp-http/automation-tools';
import { registerProfileTools } from '../../src/main/agent/mcp-http/profile-tools';
import { registerProjectTools } from '../../src/main/agent/mcp-http/project-tools';
import { registerSessionTools } from '../../src/main/agent/mcp-http/session-tools';
import { registerTaskTools } from '../../src/main/agent/mcp-http/task-tools';
import { AutomationRepository } from '../../src/main/db/repositories/automation-repository';
import { BacklogRepository } from '../../src/main/db/repositories/backlog-repository';
import { TaskRepository } from '../../src/main/db/repositories/task-repository';
import { findBoardsNamed } from '../../src/main/project-boards/boards-by-name';
import { runProjectMigrations } from '../../src/main/db/migrations/project-schema';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { BoardProfile, Project, Task } from '../../src/shared/types';
import { openTestDatabase } from './helpers/test-database';
import { openTwoBoards, type TwoBoards } from './helpers/two-boards';

type ToolResult = { content: Array<{ text: string }>; isError?: boolean };
type ToolHandler = (args: Record<string, unknown>) => Promise<ToolResult>;

const PROJECTS = [
  { id: 'storefront', name: 'storefront', path: '/mock/storefront', group_id: 'clients', last_opened: '2026-01-01T00:00:00.000Z' },
  { id: 'docs', name: 'docs-site', path: '/mock/docs', group_id: null, last_opened: '2026-01-01T00:00:00.000Z' },
  { id: 'billing', name: 'billing', path: '/mock/billing', group_id: null, last_opened: '2026-01-01T00:00:00.000Z' },
] as unknown as Project[];

describe('board tools with several boards', () => {
  let storefront: TwoBoards;
  let billing: TwoBoards;
  let docs: Database.Database;
  let profiles: BoardProfile[];
  let onTaskMove: ReturnType<typeof vi.fn>;
  let reserved: number;

  function contextFor(project: Project, db: Database.Database): CommandContext {
    return {
      projectId: project.id,
      getProjectDb: () => db,
      getProjectPath: () => project.path,
      onTaskCreated: vi.fn(),
      onTaskUpdated: vi.fn(),
      onTaskDeleted: vi.fn(),
      onTaskMove,
      onTasksReordered: vi.fn(),
      onSwimlaneUpdated: vi.fn(),
      onSwimlaneDeleted: vi.fn(),
      onBacklogChanged: vi.fn(),
      onLabelColorsChanged: vi.fn(),
      getBoardProfiles: () => profiles,
      setBoardProfiles: (next: BoardProfile[]) => { profiles = next.map((profile) => ({ ...profile, id: profile.id || `profile-${profile.name}` })); },
      findBoardsNamed: (name: string) => findBoardsNamed(PROJECTS, name, project.id),
    } as unknown as CommandContext;
  }

  /** The tools as one MCP request registers them, for an agent of `callerTask`, or a Command Terminal. */
  function tools(callerTask: string | null = null, projectId = 'storefront'): (name: string, args?: Record<string, unknown>) => Promise<ToolResult> {
    const handlers = new Map<string, ToolHandler>();
    const server = { registerTool: (name: string, _config: unknown, handler: ToolHandler) => { handlers.set(name, handler); } } as never;
    const resolver = new RequestResolver({
      ipcContext: {
        projectRepo: { list: () => PROJECTS, getById: (id: string) => PROJECTS.find((project) => project.id === id) },
        projectGroupRepo: { list: () => [{ id: 'clients', name: 'Client work', position: 0, is_collapsed: false }] },
        configManager: { load: () => ({}) },
      } as unknown as IpcContext,
      defaultContext: hoisted.contexts.get(projectId) as CommandContext,
      defaultProjectId: projectId,
      defaultProjectName: projectId,
    });
    resolver.setCallerTask(callerTask);
    registerTaskTools(server, resolver, { tryReserve: () => { reserved += 1; return true; }, limit: () => 100 } as never, undefined, callerTask, null);
    registerSessionTools(server, resolver, callerTask);
    registerAutomationTools(server, resolver, callerTask);
    registerProfileTools(server, resolver);
    registerProjectTools(server, resolver);
    return (name, args = {}) => {
      const handler = handlers.get(name);
      if (!handler) throw new Error(`${name} was not registered`);
      return handler(args);
    };
  }

  const text = (result: ToolResult): string => result.content[0].text;
  const tasksOf = (db: Database.Database): Task[] => new TaskRepository(db).list();
  const taskOn = (board: 'home' | 'other', column: string, title = `${board} ${column}`): Task => new TaskRepository(storefront.db).create({
    title, description: '', swimlane_id: storefront.column(board, column).id,
  });

  beforeEach(() => {
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    storefront = openTwoBoards();
    billing = openTwoBoards();
    billing.boards.rename(billing.other.id, 'Invoices');
    docs = openTestDatabase();
    runProjectMigrations(docs);
    profiles = [];
    reserved = 0;
    onTaskMove = vi.fn(async () => undefined);
    const databases = [storefront.db, docs, billing.db];
    PROJECTS.forEach((project, index) => {
      hoisted.databases.set(project.id, databases[index]);
      hoisted.contexts.set(project.id, contextFor(project, databases[index]));
    });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    storefront.db.close();
    billing.db.close();
    docs.close();
    hoisted.databases.clear();
    hoisted.contexts.clear();
  });

  describe('which board a create lands on', () => {
    it('refuses and lists the boards when nothing says which, and neither writes a row nor uses a slot', async () => {
      const result = await tools()('kangentic_create_task', { title: 'Login fails' });
      expect(result.isError).toBe(true);
      expect(text(result)).toContain('This project has several boards: "Default", "Bugfix". Pass `board` with the one the user means, or ask them which. No task was created.');
      expect(tasksOf(storefront.db)).toEqual([]);
      expect(reserved).toBe(0);
    });

    it.each([['a name in any case', 'bugfix'], ['an id', null]])('takes the board by %s, and its column there', async (_kind, name) => {
      const result = await tools()('kangentic_create_task', { title: 'Login fails', board: name ?? storefront.other.id, column: 'Planning' });
      expect(text(result)).toContain('in Planning column on the "Bugfix" board');
      expect(tasksOf(storefront.db).map((task) => task.swimlane_id)).toEqual([storefront.column('other', 'Planning').id]);
    });

    it('uses the board of the calling agent\'s own task, but only when it names no project', async () => {
      const own = taskOn('other', 'Executing');
      await tools(own.id)('kangentic_create_task', { title: 'Follow-up' });
      expect(tasksOf(storefront.db).find((task) => task.title === 'Follow-up')?.swimlane_id).toBe(storefront.column('other', 'To Do').id);

      const named = await tools(own.id)('kangentic_create_task', { title: 'Second', project: 'storefront' });
      expect(named.isError).toBe(true);
      expect(text(named)).toContain('several boards');
    });

    it('has no default for a caller whose task is gone', async () => {
      const result = await tools('deleted-task')('kangentic_create_task', { title: 'Follow-up' });
      expect(result.isError).toBe(true);
      expect(tasksOf(storefront.db)).toEqual([]);
    });

    it('needs no board for the backlog, which the boards share', async () => {
      const result = await tools()('kangentic_create_task', { title: 'Someday', column: 'Backlog' });
      expect(result.isError).toBeUndefined();
      expect(new BacklogRepository(storefront.db).list().map((item) => item.title)).toEqual(['Someday']);
    });

    it('names the project to pass for a board that is in another one', async () => {
      const result = await tools()('kangentic_create_task', { title: 'Invoice', board: 'invoices' });
      expect(text(result)).toContain('This project has no board named "invoices". "billing" has one: pass project: "billing" and board: "Invoices". No task was created.');
    });

    it('names the project by its id when another project has its name', async () => {
      const twin = openTwoBoards();
      twin.boards.rename(twin.other.id, 'Refunds');
      hoisted.databases.set('billing-2', twin.db);
      PROJECTS.push({ ...PROJECTS[2], id: 'billing-2' });
      try {
        const result = await tools()('kangentic_create_task', { title: 'Refund', board: 'refunds' });
        expect(text(result)).toContain('"billing" has one: pass project: "billing-2" and board: "Refunds".');
      } finally {
        PROJECTS.pop();
        twin.db.close();
      }
    });

    it('names both when a group and a board have the name passed as the project', async () => {
      billing.boards.rename(billing.other.id, 'Client work');
      expect(text(await tools()('kangentic_list_tasks', { project: 'client work' }))).toBe(
        '"Client work" is a group, not a project. Pass one of its projects: "storefront". '
        + 'It is a board\'s name too. "billing" has one: pass project: "billing" and board: "Client work".',
      );
    });

    it('refuses a board or a group passed as the project, saying what to pass', async () => {
      expect(text(await tools()('kangentic_list_tasks', { project: 'Invoices' })))
        .toBe('"Invoices" is a board, not a project. "billing" has one: pass project: "billing" and board: "Invoices".');
      expect(text(await tools()('kangentic_list_tasks', { project: 'client work' })))
        .toBe('"Client work" is a group, not a project. Pass one of its projects: "storefront".');
    });

    it('gives a phone the home board, the one it shows', async () => {
      const context = { ...hoisted.contexts.get('storefront') as CommandContext, via: 'phone' as const };
      storefront.boards.reorder([storefront.other.id, storefront.home.id]);
      expect(await commandHandlers.create_task({ title: 'From a phone' }, context)).toMatchObject({ success: true });
      expect(tasksOf(storefront.db)[0].swimlane_id).toBe(storefront.column('other', 'To Do').id);
    });
  });

  describe('changes to columns, automations and the backlog', () => {
    it.each([
      ['kangentic_update_column', { column: 'Planning', color: '#abcdef' }, 'No column was changed.'],
      ['kangentic_create_column', { name: 'QA' }, 'No column was created.'],
      ['kangentic_delete_column', { column: 'Triage' }, 'No column was deleted.'],
      ['kangentic_set_automations', { column: 'Planning', automations: [] }, 'No automation was changed.'],
    ])('%s refuses without a board, even for a name only one of them has', async (tool, args, consequence) => {
      storefront.swimlanes.create({ board_id: storefront.other.id, name: 'Triage' });
      const before = storefront.swimlanes.listAll();
      const result = await tools()(tool, args);
      expect(result.isError).toBe(true);
      expect(text(result)).toContain(consequence);
      expect(storefront.swimlanes.listAll()).toEqual(before);
    });

    it('changes the named board\'s column and leaves its twin alone', async () => {
      const twin = storefront.column('home', 'Planning');
      const call = tools();
      expect(text(await call('kangentic_update_column', { column: 'Planning', board: 'Bugfix', color: '#abcdef' }))).toContain('on the "Bugfix" board');
      expect(storefront.column('other', 'Planning').color).toBe('#abcdef');
      expect(storefront.column('home', 'Planning')).toEqual(twin);

      await call('kangentic_create_column', { name: 'QA', board: 'Bugfix' });
      expect(storefront.column('other', 'QA')).toBeDefined();
      expect(() => storefront.column('home', 'QA')).toThrow();

      const missing = await call('kangentic_update_column', { column: 'QA', board: 'Default', color: '#abcdef' });
      expect(text(missing)).toContain('Another board has a column of that name: pass board: "Bugfix" for it.');

      await call('kangentic_delete_column', { column: 'Code Review', board: 'Bugfix' });
      expect(() => storefront.column('other', 'Code Review')).toThrow();
      expect(storefront.column('home', 'Code Review')).toBeDefined();
    });

    it('promotes nothing until it knows the board', async () => {
      const item = new BacklogRepository(storefront.db).create({ title: 'Someday' });
      const refused = await tools()('kangentic_promote_backlog', { itemIds: [item.id] });
      expect(text(refused)).toContain('Nothing left the backlog.');
      expect(new BacklogRepository(storefront.db).list()).toHaveLength(1);

      await tools()('kangentic_promote_backlog', { itemIds: [item.id], board: 'Bugfix' });
      expect(tasksOf(storefront.db).map((task) => task.swimlane_id)).toEqual([storefront.column('other', 'To Do').id]);
    });
  });

  describe('moving a task', () => {
    const target = (): string => onTaskMove.mock.calls[0][0].targetSwimlaneId;

    it('stays on the task\'s own board when no board is named', async () => {
      const task = taskOn('other', 'Planning');
      await tools()('kangentic_move_task', { taskId: task.id, column: 'Executing' });
      expect(target()).toBe(storefront.column('other', 'Executing').id);
    });

    it('goes to the column of the same name when only a board is named, never to its To Do', async () => {
      const task = taskOn('home', 'Executing');
      const result = await tools()('kangentic_move_task', { taskId: task.id, board: 'Bugfix' });
      expect(target()).toBe(storefront.column('other', 'Executing').id);
      expect(text(result)).toContain('to Executing on the "Bugfix" board');
    });

    it('asks which column when the other board has none of that name', async () => {
      const task = taskOn('home', 'Planning');
      storefront.swimlanes.update({ id: storefront.column('other', 'Planning').id, name: 'Triage' });
      const result = await tools()('kangentic_move_task', { taskId: task.id, board: 'Bugfix' });
      expect(result.isError).toBe(true);
      expect(text(result)).toMatch(/That board has no "Planning" column.*Triage.*The task did not move\./);
      expect(onTaskMove).not.toHaveBeenCalled();
    });

    it('refuses "next" with another board, and neither a column nor a board', async () => {
      const task = taskOn('home', 'Planning');
      expect(text(await tools()('kangentic_move_task', { taskId: task.id, column: 'next', board: 'Bugfix' }))).toContain('"next" is a column of the task\'s own board');
      expect(text(await tools()('kangentic_move_task', { taskId: task.id }))).toBe('column is required');
      expect(onTaskMove).not.toHaveBeenCalled();
    });

    it('names the tool that reaches a board only another project has', async () => {
      const task = taskOn('home', 'To Do');
      const refused = await tools()('kangentic_move_task', { taskId: task.id, board: 'invoices' });
      expect(text(refused)).toContain('use kangentic_move_task_to_project with targetProject: "billing" and board: "Invoices"');
      expect(onTaskMove).not.toHaveBeenCalled();
    });

    it('to another project asks for that project\'s board, and keeps the task until it has one', async () => {
      const task = taskOn('home', 'To Do');
      const refused = await tools()('kangentic_move_task_to_project', { taskId: task.id, targetProject: 'billing' });
      expect(text(refused)).toContain('several boards: "Default", "Invoices"');
      expect(tasksOf(storefront.db)).toHaveLength(1);

      const moved = await tools()('kangentic_move_task_to_project', { taskId: task.id, targetProject: 'billing', board: 'Invoices' });
      expect(moved.isError).toBeUndefined();
      expect(tasksOf(billing.db).map((row) => row.swimlane_id)).toEqual([billing.column('other', 'To Do').id]);
      expect(tasksOf(storefront.db)).toEqual([]);
    });
  });

  describe('reads', () => {
    function archiveOn(board: 'home' | 'other'): void {
      const task = taskOn(board, 'Done');
      new TaskRepository(storefront.db).archive(task.id);
    }

    it('lists each board\'s columns under its name, with its own completed count', async () => {
      archiveOn('home');
      archiveOn('home');
      archiveOn('other');
      const listing = text(await tools()('kangentic_list_columns'));
      const [home, other] = listing.split('Board "Bugfix":');
      expect(home).toMatch(/^Board "Default":\n/);
      expect(home).toContain('- Done (done): 2 completed');
      expect(other).toContain('- Done (done): 1 completed');

      const summary = text(await tools()('kangentic_board_summary'));
      expect(summary).toMatch(/Default:\n[\s\S]*Done: 2 completed[\s\S]*Bugfix:\n[\s\S]*Done: 1 completed/);
      const one = text(await tools()('kangentic_board_summary', { board: 'Bugfix' }));
      expect(one).toContain('  Done: 1 completed');
      expect(one).not.toContain('Default:');
    });

    it('answers a column name with every board\'s column, or the named board\'s', async () => {
      taskOn('home', 'Planning', 'Feature');
      taskOn('other', 'Planning', 'Bug');
      const both = text(await tools()('kangentic_list_tasks', { column: 'Planning' }));
      expect(both).toContain('[Default > Planning] Feature');
      expect(both).toContain('[Bugfix > Planning] Bug');
      const one = text(await tools()('kangentic_list_tasks', { column: 'Planning', board: 'Bugfix' }));
      expect(one).toContain('[Planning] Bug');
      expect(one).not.toContain('Feature');

      const detail = text(await tools()('kangentic_get_column_detail', { column: 'Planning' }));
      expect(detail).toContain('Column: Default > Planning');
      expect(detail).toContain('Column: Bugfix > Planning');
      expect(text(await tools()('kangentic_search_tasks', { query: 'bug' }))).toContain('[Bugfix > Planning]');
      expect(text(await tools()('kangentic_find_task', { title: 'Bug' }))).toContain('[Bugfix > Planning');
    });

    it('reads one board\'s automations, or labels both', async () => {
      new AutomationRepository(storefront.db).replaceForColumn(storefront.column('other', 'Planning').id, [
        { name: 'Say hello', type: 'send_message', trigger: 'enter', enabled: true, config: { message: 'hello' } },
      ]);
      expect(text(await tools()('kangentic_list_automations', { column: 'Planning' }))).toMatch(/Default > Planning: no automations\.[\s\S]*Bugfix > Planning:/);
      const homeOnly = text(await tools()('kangentic_list_automations', { column: 'Planning', board: 'Default' }));
      expect(homeOnly).toContain('Planning: no automations.');
      expect(homeOnly).not.toContain('Bugfix');
    });

    it('prints groups, projects and boards', async () => {
      const listing = text(await tools()('kangentic_list_projects'));
      expect(listing).toMatch(/- storefront .*, group: "Client work", boards: "Default", "Bugfix"\)/);
      expect(listing).toMatch(/- docs-site .*lastOpened: 2026-01-01T00:00:00\.000Z\)\n/);
      expect(listing).toContain('Groups, in order: "Client work" (id: clients)');
    });
  });

  describe('Board Profiles, which cover every board', () => {
    it('refuses a column name two boards have, and takes it with a board or as a listing prints it', async () => {
      const call = tools();
      const refused = await call('kangentic_create_board_profile', { name: 'Heavy', columns: { Planning: { modelOverride: 'big' } } });
      expect(refused.isError).toBe(true);
      expect(text(refused)).toContain('Several boards have a "Planning" column.');
      expect(profiles).toEqual([]);

      await call('kangentic_create_board_profile', { name: 'Heavy', board: 'Bugfix', columns: { Planning: { modelOverride: 'big' } } });
      await call('kangentic_update_board_profile', { profile: 'Heavy', columns: { 'Default > Planning': { modelOverride: 'small' } } });
      const [home, other] = [storefront.column('home', 'Planning').id, storefront.column('other', 'Planning').id];
      expect(profiles[0].columns).toEqual({ [other]: { modelOverride: 'big' }, [home]: { modelOverride: 'small' } });
      expect(Object.keys(JSON.parse(text(await call('kangentic_list_board_profiles')))[0].columns)).toEqual(['Bugfix > Planning', 'Default > Planning']);

      // Replacing one board's settings keeps the other's.
      await call('kangentic_update_board_profile', { profile: 'Heavy', board: 'Bugfix', replaceColumns: true, columns: { Executing: { modelOverride: 'new' } } });
      expect(profiles[0].columns).toEqual({ [home]: { modelOverride: 'small' }, [storefront.column('other', 'Executing').id]: { modelOverride: 'new' } });
    });
  });

  it('never sets a column of a board nobody named, for an agent whose own board has none of that name', async () => {
    const ideas = storefront.boards.create({ name: 'Ideas' });
    const inbox = storefront.swimlanes.create({ board_id: ideas.id, name: 'Inbox', role: 'todo' });
    const task = new TaskRepository(storefront.db).create({ title: 'Idea', description: '', swimlane_id: inbox.id });
    const refused = await tools(task.id)('kangentic_create_board_profile', { name: 'Heavy', columns: { Planning: { modelOverride: 'big' } } });
    expect(text(refused)).toContain('the "Ideas" board has none. Name the one you mean: "Default > Planning", "Bugfix > Planning". Nothing was saved.');
    expect(profiles).toEqual([]);
  });

  it('says nothing about boards in a project with one', async () => {
    const call = tools(null, 'docs');
    const created = await call('kangentic_create_task', { title: 'Typo' });
    expect(text(created)).toMatch(/^Created task "Typo" in To Do column \(#1, id: /m);
    await call('kangentic_update_column', { column: 'Planning', color: '#abcdef' });
    const replies = [
      await call('kangentic_list_columns'), await call('kangentic_list_tasks'), await call('kangentic_board_summary'),
      await call('kangentic_get_column_detail', { column: 'Planning' }), await call('kangentic_find_task', { displayId: 1 }),
      await call('kangentic_update_column', { column: 'Planning', color: '#abcdee' }), await call('kangentic_list_automations'),
    ].map(text);
    for (const reply of replies) expect(reply).not.toMatch(/Default|Bugfix|on the "| > /);
    expect(text(await call('kangentic_list_tasks', { board: 'Bugfix' }))).toContain('This project has no board named "Bugfix"');
  });
});
