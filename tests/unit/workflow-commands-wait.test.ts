/**
 * #1333: the `wait` list of kangentic_save_workflow, kangentic_add_workflow_task
 * and kangentic_set_task_route, driven through the command handlers against real
 * migrated SQLite and the real workflow service.
 *
 * The service's own Wait rules are pinned in workflow-service.test.ts and the
 * clause text in workflow-commands-format.test.ts. This file pins the wiring
 * between them that only the handler holds: an omitted `wait` on set_task_route
 * keeps the stored Asked Waits while `[]` clears them, and the reply names a
 * listed Board Wait ("always waits") and a started task by its number.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';

const harness = vi.hoisted(() => ({ dbs: new Map<string, unknown>(), runtime: null as unknown }));
vi.mock('../../src/main/db/database', () => ({
  getExistingProjectDb: (projectId: string) => harness.dbs.get(projectId) ?? null,
  getProjectDb: (projectId: string) => {
    const db = harness.dbs.get(projectId);
    if (!db) throw new Error(`No database for ${projectId}`);
    return db;
  },
}));
vi.mock('../../src/main/ipc/handlers/task-move', () => ({ handleTaskMove: vi.fn() }));
vi.mock('../../src/main/ipc/handlers/session-pause', () => ({ pauseTaskSession: vi.fn() }));
vi.mock('../../src/main/ipc/handlers/session-resume', () => ({ resumeTaskSession: vi.fn() }));
vi.mock('../../src/main/ipc/handlers/session-reconcile', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/ipc/handlers/session-reconcile')>()),
  reconcileTaskSessionRef: vi.fn(),
}));
vi.mock('../../src/main/ipc/helpers/agent-spawn', () => ({ autoSpawnForTask: vi.fn() }));
vi.mock('../../src/main/ipc/helpers/task-git', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/ipc/helpers/task-git')>()),
  notifySpawnBlocked: vi.fn(),
}));
vi.mock('../../src/main/automations/turn-end/turn-end-passes', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/automations/turn-end/turn-end-passes')>()),
  supersedeTurnEndWork: vi.fn(),
}));
vi.mock('../../src/main/ipc/send-to-renderer', () => ({ sendToRenderer: vi.fn() }));
vi.mock('../../src/main/ipc/helpers/task-delete', () => ({ deleteTaskWithCleanup: vi.fn() }));
vi.mock('../../src/main/workflows/workflow-changed', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/workflows/workflow-changed')>()),
  notifyWorkflowChanged: vi.fn(),
}));
// The handlers ask for the runtime context; the real service reads the same
// projects list the harness gives it.
vi.mock('../../src/main/workflows/workflow-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/workflows/workflow-runtime')>()),
  requireWorkflowRuntimeContext: () => harness.runtime,
}));

const { runProjectMigrations } = await import('../../src/main/db/migrations/project-schema');
const { TaskRepository } = await import('../../src/main/db/repositories/task-repository');
const { SwimlaneRepository } = await import('../../src/main/db/repositories/swimlane-repository');
const { AutomationRepository } = await import('../../src/main/db/repositories/automation-repository');
const service = await import('../../src/main/workflows/workflow-service');
const { commandHandlers } = await import('../../src/main/agent/commands');

import { openTestDatabase } from './helpers/test-database';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { CommandContext } from '../../src/main/agent/commands/types';

const PROJECT_ID = 'home';

describe('the wait list on the workflow command handlers', () => {
  let database: Database.Database;
  let ipcContext: IpcContext;
  const commandContext = { projectId: PROJECT_ID, onLabelColorsChanged: vi.fn() } as unknown as CommandContext;

  beforeEach(() => {
    harness.dbs.clear();
    database = openTestDatabase();
    database.exec('PRAGMA foreign_keys = ON');
    runProjectMigrations(database);
    harness.dbs.set(PROJECT_ID, database);
    const projects = [{ id: PROJECT_ID, name: 'kangentic', path: '/projects/home' }];
    ipcContext = {
      projectRepo: {
        listHidden: () => [],
        list: () => projects,
        getById: (id: string) => projects.find((project) => project.id === id),
      },
      boardEvents: { emitBoardChanged: vi.fn() },
      mainWindow: { isDestroyed: () => false, webContents: { send: vi.fn() } },
      // A workflow read lists the live sessions to find the paused tasks.
      sessionManager: { listSessions: () => [] },
    } as unknown as IpcContext;
    harness.runtime = ipcContext;
  });

  afterEach(() => {
    database.close();
    harness.dbs.clear();
  });

  const tasks = () => new TaskRepository(database);
  const laneId = (name: string) => {
    const found = new SwimlaneRepository(database).listAll().find((lane) => lane.name === name);
    if (!found) throw new Error(`No column ${name}`);
    return found.id;
  };

  /** Code Review's only turn-end row sends the card back, so only a person moves it out: a Board Wait. */
  function makeCodeReviewAPersonsGate(): void {
    new AutomationRepository(database).replaceForColumn(laneId('Code Review'), [{
      name: 'Back',
      type: 'move_to_column',
      trigger: 'turn_end',
      enabled: true,
      config: { targetColumn: 'Executing' },
      final_line: 'Verdict: Blocked',
    }]);
  }

  async function startedWorkflow(taskPlans: service.PlanInput['tasks']) {
    const workflow = service.createWorkflow(PROJECT_ID, {});
    service.savePlan(ipcContext, PROJECT_ID, workflow.id, { title: 'Usage budgets', tasks: taskPlans, links: [] });
    await service.startWorkflow(ipcContext, PROJECT_ID, workflow.id);
    return workflow;
  }

  describe('kangentic_set_task_route', () => {
    it('keeps the stored Asked Waits when `wait` is omitted, and clears them only on `wait: []`', async () => {
      const workflow = await startedWorkflow([{ key: 'api', title: 'Budgets API', wait: ['Code Review'] }]);
      const api = tasks().listByWorkflow(workflow.id)[0];
      expect(api.wait_swimlane_ids).toEqual([laneId('Code Review')]);

      // A route-only change: no `wait` key at all.
      const routeOnly = await commandHandlers.set_task_route(
        { workflow: workflow.id, task: String(api.display_id), skip: ['Testing'] },
        commandContext,
      );
      expect(routeOnly.success).toBe(true);
      expect(tasks().getById(api.id)!.wait_swimlane_ids).toEqual([laneId('Code Review')]);

      const cleared = await commandHandlers.set_task_route(
        { workflow: workflow.id, task: String(api.display_id), wait: [] },
        commandContext,
      );
      expect(cleared.success).toBe(true);
      expect(tasks().getById(api.id)!.wait_swimlane_ids).toEqual([]);
    });

    it('names the task by its number in the Wait clause of its reply', async () => {
      const workflow = await startedWorkflow([{ key: 'api', title: 'Budgets API' }]);
      const api = tasks().listByWorkflow(workflow.id)[0];

      const response = await commandHandlers.set_task_route(
        { workflow: workflow.id, task: String(api.display_id), wait: ['Code Review'] },
        commandContext,
      );

      expect(response.success).toBe(true);
      expect(response.message).toContain(`Waits: #${api.display_id} in Code Review (asked).`);
    });
  });

  // #1352: a plan step's Wait is the task's plan approval.
  describe('a plan-mode column in `wait`', () => {
    /** Planning (plan mode) set to Automatic, so a stored Manual is visible on the task. */
    function makePlanningAutomatic(): void {
      new SwimlaneRepository(database).update({ id: laneId('Planning'), plan_approval: 'automatic' });
    }

    it('kangentic_save_workflow stores Manual plan approval and no Asked Wait, and the started task keeps it', async () => {
      makePlanningAutomatic();
      const workflow = service.createWorkflow(PROJECT_ID, {});
      const response = await commandHandlers.save_workflow(
        { workflow: workflow.id, tasks: [{ key: 'api', title: 'Budgets API', wait: ['Planning', 'Code Review'] }] },
        commandContext,
      );
      expect(response.success).toBe(true);
      await service.startWorkflow(ipcContext, PROJECT_ID, workflow.id);

      const api = tasks().listByWorkflow(workflow.id)[0];
      expect(api.plan_approval).toBe('manual');
      expect(api.wait_swimlane_ids).toEqual([laneId('Code Review')]);
    });

    it('is refused beside planApproval "automatic", with how to fix the call, and nothing is saved', async () => {
      const workflow = service.createWorkflow(PROJECT_ID, {});
      const response = await commandHandlers.save_workflow(
        { workflow: workflow.id, tasks: [{ key: 'api', title: 'Budgets API', wait: ['Planning'], planApproval: 'automatic' }] },
        commandContext,
      );
      expect(response.success).toBe(false);
      expect(response.error).toContain('Planning runs in plan mode, so a Wait there is manual plan approval. Pass planApproval "manual", or take Planning out of wait.');
      expect(service.readWorkflow(ipcContext, PROJECT_ID, workflow.id)?.draft?.tasks ?? []).toEqual([]);
    });

    it('kangentic_set_task_route on a started task sets Manual, and kangentic_get_workflow lists it in the Wait line', async () => {
      makePlanningAutomatic();
      const workflow = await startedWorkflow([{ key: 'api', title: 'Budgets API' }]);
      const api = tasks().listByWorkflow(workflow.id)[0];
      expect(api.plan_approval).toBeNull();

      const response = await commandHandlers.set_task_route(
        { workflow: workflow.id, task: String(api.display_id), wait: ['Planning'] },
        commandContext,
      );
      expect(response.success).toBe(true);
      expect(response.message).toContain('Plan approval: Manual, set for this task (its Planning column is Automatic).');
      const stored = tasks().getById(api.id)!;
      expect(stored.plan_approval).toBe('manual');
      expect(stored.wait_swimlane_ids).toEqual([]);

      const read = await commandHandlers.get_workflow({ workflow: workflow.id }, commandContext);
      expect(read.message).toContain('Planning (plan approval)');
    });
  });

  describe('reply clauses', () => {
    it('kangentic_save_workflow says a listed Board Wait column always waits', async () => {
      makeCodeReviewAPersonsGate();
      const workflow = service.createWorkflow(PROJECT_ID, {});

      const response = await commandHandlers.save_workflow(
        { workflow: workflow.id, tasks: [{ key: 'api', title: 'Budgets API', wait: ['Code Review'] }] },
        commandContext,
      );

      expect(response.success).toBe(true);
      expect(response.message).toContain('Code Review always waits: only a person moves a card out of it.');
    });

    it('kangentic_save_workflow adds no "always waits" note for a listed column that is only an Asked Wait', async () => {
      const workflow = service.createWorkflow(PROJECT_ID, {});

      const response = await commandHandlers.save_workflow(
        { workflow: workflow.id, tasks: [{ key: 'api', title: 'Budgets API', wait: ['Code Review'] }] },
        commandContext,
      );

      expect(response.success).toBe(true);
      expect(response.message).not.toContain('always waits');
      expect(response.message).toContain('[api] in Code Review (asked).');
    });

    it('kangentic_add_workflow_task names the added task by its number, and notes a listed Board Wait', async () => {
      makeCodeReviewAPersonsGate();
      const workflow = await startedWorkflow([{ key: 'api', title: 'Budgets API' }]);

      const response = await commandHandlers.add_workflow_task(
        { workflow: workflow.id, title: 'Budgets UI', wait: ['Code Review', 'Testing'] },
        commandContext,
      );

      expect(response.success).toBe(true);
      const added = tasks().listByWorkflow(workflow.id).find((task) => task.title === 'Budgets UI')!;
      expect(response.message).toContain(`#${added.display_id} in Code Review (only a person moves a card out of it)`);
      expect(response.message).toContain(`#${added.display_id} in Testing (asked)`);
      expect(response.message).toContain('Code Review always waits: only a person moves a card out of it.');
    });

    it('kangentic_set_task_route notes a listed Board Wait', async () => {
      makeCodeReviewAPersonsGate();
      const workflow = await startedWorkflow([{ key: 'api', title: 'Budgets API' }]);
      const api = tasks().listByWorkflow(workflow.id)[0];

      const response = await commandHandlers.set_task_route(
        { workflow: workflow.id, task: String(api.display_id), wait: ['Code Review'] },
        commandContext,
      );

      expect(response.success).toBe(true);
      expect(response.message).toContain('Code Review always waits: only a person moves a card out of it.');
    });
  });
});
