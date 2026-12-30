/**
 * #1375: a task's own agent saved a workflow over MCP with no routeStart or
 * skip, so its tasks were routed through a column only a person moves a card
 * out of, one whose purpose said it was for work the tasks were not. The reply
 * named the stop and not what the column was for, so the agent passed it on and
 * started the workflow.
 *
 * The save, start and add replies now end with the purpose of each such column
 * a route left at its default still reaches, and how to take it off. Driven
 * through the command handlers on real, migrated SQLite, since `callHandler`
 * sends the agent `message` alone.
 *
 * The seeded boards' Code Review column is made a person's gate here by a turn
 * end row that only sends a task back (`isSendBackOnly`).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';

const harness = vi.hoisted(() => ({
  dbs: new Map<string, unknown>(),
  runtime: null as unknown,
}));
vi.mock('../../src/main/db/database', () => ({
  getExistingProjectDb: (projectId: string) => harness.dbs.get(projectId) ?? null,
  getProjectDb: (projectId: string) => {
    const projectDatabase = harness.dbs.get(projectId);
    if (!projectDatabase) throw new Error(`No database for ${projectId}`);
    return projectDatabase;
  },
}));
vi.mock('../../src/main/ipc/handlers/task-move', () => ({ handleTaskMove: vi.fn() }));
vi.mock('../../src/main/ipc/handlers/session-pause', () => ({ pauseTaskSession: vi.fn() }));
vi.mock('../../src/main/ipc/send-to-renderer', () => ({ sendToRenderer: vi.fn() }));
vi.mock('../../src/main/workflows/workflow-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/workflows/workflow-runtime')>()),
  requireWorkflowRuntimeContext: () => harness.runtime,
}));

const { runProjectMigrations } = await import('../../src/main/db/migrations/project-schema');
const { SwimlaneRepository } = await import('../../src/main/db/repositories/swimlane-repository');
const { AutomationRepository } = await import('../../src/main/db/repositories/automation-repository');
const { TaskRepository } = await import('../../src/main/db/repositories/task-repository');
const { readWorkflow } = await import('../../src/main/workflows/workflow-service');
const { handleSaveWorkflow, handleStartWorkflow, handleAddWorkflowTask } = await import('../../src/main/agent/commands/workflow-commands');

import { openTestDatabase } from './helpers/test-database';
import type { CommandContext } from '../../src/main/agent/commands/types';
import type { IpcContext } from '../../src/main/ipc/ipc-context';

const HOME_PURPOSE = 'For work whose result a person reads in review.';
const SITE_PURPOSE = 'For work whose result a visitor looks at: the landing page, the docs theme.';
const CLAUSE_LEAD = 'Routes left at their default stop for the user in a column only a person moves a card out of:';

describe('the purposes of the person gates a defaulted route reaches', () => {
  let commandContext: CommandContext;

  function database(projectId: string): Database.Database {
    return harness.dbs.get(projectId) as Database.Database;
  }

  /** Make a board's Code Review a person's gate, with this purpose (or none). */
  function gateCodeReview(projectId: string, purpose: string | null): void {
    const lanes = new SwimlaneRepository(database(projectId));
    const review = lanes.listAll().find((lane) => lane.name === 'Code Review')!;
    lanes.update({ id: review.id, description: purpose });
    new AutomationRepository(database(projectId)).replaceForColumn(review.id, [{
      name: 'Back', type: 'move_to_column', trigger: 'turn_end', enabled: true,
      config: { targetColumn: 'Executing' }, final_line: 'Verdict: Blocked',
    }]);
  }

  async function save(tasks: Array<Record<string, unknown>>): Promise<{ message: string; id: string }> {
    const response = await handleSaveWorkflow({ title: 'Sign-in', tasks }, commandContext);
    expect(response.success, response.error).toBe(true);
    return { message: response.message ?? '', id: (response.data as { id: string }).id };
  }

  beforeEach(() => {
    harness.dbs.clear();
    for (const projectId of ['home', 'site']) {
      const projectDatabase = openTestDatabase();
      projectDatabase.exec('PRAGMA foreign_keys = ON');
      runProjectMigrations(projectDatabase);
      harness.dbs.set(projectId, projectDatabase);
    }
    const projects = [
      { id: 'home', name: 'kangentic', path: '/projects/home' },
      { id: 'site', name: 'kangentic.com', path: '/projects/site' },
    ];
    harness.runtime = {
      projectRepo: {
        listHidden: () => [],
        list: () => projects,
        getById: (id: string) => projects.find((project) => project.id === id),
      },
      boardEvents: { emitBoardChanged: vi.fn() },
      boardConfigManager: { getBoardProfiles: () => [] },
      mainWindow: { isDestroyed: () => false, webContents: { send: vi.fn() } },
      sessionManager: { listSessions: () => [] },
    } as unknown as IpcContext;
    commandContext = { projectId: 'home', getProjectDb: () => database('home'), onLabelColorsChanged: vi.fn() } as unknown as CommandContext;
  });

  afterEach(() => {
    for (const projectDatabase of harness.dbs.values()) (projectDatabase as Database.Database).close();
    harness.dbs.clear();
    harness.runtime = null;
  });

  it('gives a save that leaves a route at its default the gate\'s purpose and how to skip it', async () => {
    gateCodeReview('home', HOME_PURPOSE);

    const { message } = await save([{ key: 'api', title: 'OAuth routes' }, { key: 'ui', title: 'Sign-in button' }]);

    expect(message).toContain(`${CLAUSE_LEAD} [api] and [ui] in Code Review. Its purpose: ${HOME_PURPOSE} If a task`);
    expect(message).toContain('If a task is not that work, put the column in its skip and save again before Start.');
  });

  // Only a start column or a skip counts as choosing: a last column trims the end, and the gates before it still stop.
  it('still quotes a gate on a route that sets only its last column, and not one that column cuts off', async () => {
    gateCodeReview('home', HOME_PURPOSE);

    const reaching = await save([{ key: 'api', title: 'OAuth routes', routeLast: 'Testing' }]);
    expect(reaching.message).toContain(`${CLAUSE_LEAD} [api] in Code Review. Its purpose: ${HOME_PURPOSE}`);

    const cutOff = await save([{ key: 'api', title: 'OAuth routes', routeLast: 'Executing' }]);
    expect(cutOff.message).not.toContain(CLAUSE_LEAD);
  });

  it('says nothing for a route someone chose: a skip, or a start column', async () => {
    gateCodeReview('home', HOME_PURPOSE);

    const skipped = await save([{ key: 'api', title: 'OAuth routes', skip: ['Code Review'] }]);
    expect(skipped.message).not.toContain(CLAUSE_LEAD);

    // Code Review is still on this route, but the caller picked where it starts.
    const started = await save([{ key: 'api', title: 'OAuth routes', routeStart: 'Executing' }]);
    expect(started.message).toContain('[api] in Code Review (only a person moves a card out of it)');
    expect(started.message).not.toContain(CLAUSE_LEAD);
  });

  it('says nothing for a gate whose board wrote no purpose, which the Waits clause already names', async () => {
    gateCodeReview('home', null);

    const { message } = await save([{ key: 'api', title: 'OAuth routes' }]);

    expect(message).toContain('[api] in Code Review (only a person moves a card out of it)');
    expect(message).not.toContain(CLAUSE_LEAD);
  });

  it('quotes a task on another board with that board\'s own purpose, under its name', async () => {
    gateCodeReview('home', HOME_PURPOSE);
    gateCodeReview('site', SITE_PURPOSE);

    const { message } = await save([
      { key: 'api', title: 'OAuth routes', project: 'kangentic.com' },
      { key: 'const', title: 'Client id constant' },
    ]);

    expect(message).toContain(`[const] in Code Review. Its purpose: ${HOME_PURPOSE}`);
    expect(message).toContain(`[api] in Code Review on "kangentic.com". Its purpose: ${SITE_PURPOSE}`);
  });

  it('names started tasks by number on Start and Add, and points at kangentic_set_task_route', async () => {
    gateCodeReview('home', HOME_PURPOSE);
    const { id } = await save([{ key: 'api', title: 'OAuth routes' }]);

    const start = await handleStartWorkflow({ workflow: id }, commandContext);
    expect(start.success, start.error).toBe(true);
    expect(start.message).toMatch(new RegExp(`#\\d+ in Code Review\\. Its purpose: ${HOME_PURPOSE.replace(/\./g, '\\.')}`));
    expect(start.message).toContain('skip the column with kangentic_set_task_route, which changes any column the task has not reached.');

    const added = await handleAddWorkflowTask({ workflow: id, title: 'Sign-in check' }, commandContext);
    expect(added.success, added.error).toBe(true);
    expect(added.message).toContain(CLAUSE_LEAD);

    const addedSkipping = await handleAddWorkflowTask({ workflow: id, title: 'Docs', skip: ['Code Review'] }, commandContext);
    expect(addedSkipping.success, addedSkipping.error).toBe(true);
    expect(addedSkipping.message).not.toContain(CLAUSE_LEAD);
  });

  /** A board's column id by name or role. */
  function laneId(projectId: string, nameOrRole: string): string {
    const found = new SwimlaneRepository(database(projectId)).listAll().find((lane) => lane.name === nameOrRole || lane.role === nameOrRole);
    if (!found) throw new Error(`No column ${nameOrRole}`);
    return found.id;
  }

  function moveTask(taskId: string, nameOrRole: string): void {
    new TaskRepository(database('home')).move({ taskId, targetSwimlaneId: laneId('home', nameOrRole), targetPosition: 0 }, { origin: 'workflow' });
  }

  function gatesOfSavedTask(workflowId: string): string[] {
    const view = readWorkflow(harness.runtime as IpcContext, 'home', workflowId);
    expect(view.tasks).toHaveLength(1);
    return (view.tasks[0].defaultRouteGates ?? []).map((gate) => gate.column);
  }

  // A gate counts only while it is ahead of the column the task is in.
  describe('a task part way along its route', () => {
    async function startedTask(): Promise<{ workflowId: string; taskId: string }> {
      gateCodeReview('home', HOME_PURPOSE);
      const { id } = await save([{ key: 'api', title: 'OAuth routes' }]);
      const start = await handleStartWorkflow({ workflow: id }, commandContext);
      expect(start.success, start.error).toBe(true);
      const view = readWorkflow(harness.runtime as IpcContext, 'home', id);
      expect(view.tasks).toHaveLength(1);
      return { workflowId: id, taskId: view.tasks[0].taskId! };
    }

    it('lists Code Review from To Do and from Executing, and not once the task is in it or past it', async () => {
      const { workflowId, taskId } = await startedTask();
      expect(gatesOfSavedTask(workflowId)).toEqual(['Code Review']);

      moveTask(taskId, 'Executing');
      expect(gatesOfSavedTask(workflowId)).toEqual(['Code Review']);

      moveTask(taskId, 'Code Review');
      expect(gatesOfSavedTask(workflowId)).toEqual([]);

      moveTask(taskId, 'Testing');
      expect(gatesOfSavedTask(workflowId)).toEqual([]);
    });

    it('lists no gate for a task whose place is done', async () => {
      const { workflowId, taskId } = await startedTask();
      expect(gatesOfSavedTask(workflowId)).toEqual(['Code Review']);

      moveTask(taskId, 'done');

      const view = readWorkflow(harness.runtime as IpcContext, 'home', workflowId);
      expect(view.tasks[0].place).toBe('done');
      expect(view.tasks[0].defaultRouteGates).toEqual([]);
    });

    it('counts a draft take-in from the column it already sits in', async () => {
      gateCodeReview('home', HOME_PURPOSE);
      const tasks = new TaskRepository(database('home'));
      const inExecuting = tasks.create({ title: 'Already running', description: '', swimlane_id: laneId('home', 'Executing') });
      const inTesting = tasks.create({ title: 'Already reviewed', description: '', swimlane_id: laneId('home', 'Testing') });

      const ahead = await save([{ key: 'run', title: 'Already running', existingTask: String(inExecuting.display_id) }]);
      expect(ahead.message).toContain(`${CLAUSE_LEAD} [run] in Code Review. Its purpose: ${HOME_PURPOSE}`);
      expect(gatesOfSavedTask(ahead.id)).toEqual(['Code Review']);

      const past = await save([{ key: 'rev', title: 'Already reviewed', existingTask: String(inTesting.display_id) }]);
      expect(past.message).not.toContain(CLAUSE_LEAD);
      expect(gatesOfSavedTask(past.id)).toEqual([]);
    });
  });

  describe('how the purpose ends in the reply', () => {
    it('adds a period to a purpose with no final punctuation, and none to one ending in ? or !', async () => {
      const cases: Array<{ purpose: string; quoted: string }> = [
        { purpose: 'For work a person reads', quoted: 'Its purpose: For work a person reads. If a task' },
        { purpose: 'Is this work a person reads?', quoted: 'Its purpose: Is this work a person reads? If a task' },
        { purpose: 'A person reads this work!', quoted: 'Its purpose: A person reads this work! If a task' },
      ];
      for (const { purpose, quoted } of cases) {
        gateCodeReview('home', purpose);
        const { message } = await save([{ key: 'api', title: 'OAuth routes' }]);
        expect(message, purpose).toContain(quoted);
      }
    });
  });

  describe('a purpose that is only whitespace or spans lines', () => {
    it('is no purpose when it is only whitespace, so the reply has no clause', async () => {
      gateCodeReview('home', '  \n ');

      const { message } = await save([{ key: 'api', title: 'OAuth routes' }]);

      expect(message).toContain('[api] in Code Review (only a person moves a card out of it)');
      expect(message).not.toContain(CLAUSE_LEAD);
      expect(message).not.toContain('Its purpose:');
    });

    it('collapses a multi-line purpose to one line', async () => {
      gateCodeReview('home', 'Line one.\r\n  Line two.\n\nLine three.');

      const { message } = await save([{ key: 'api', title: 'OAuth routes' }]);

      expect(message).toContain('Its purpose: Line one. Line two. Line three. If a task');
    });
  });
});
