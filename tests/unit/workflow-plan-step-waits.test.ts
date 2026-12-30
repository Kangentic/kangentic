/**
 * #1352: on a workflow task, a Wait on a column that runs in plan mode is the
 * task's plan approval. Naming one in a wait list sets plan approval Manual and
 * stores no Asked Wait; with planApproval "automatic" in the same call it is
 * refused. Driven through the real service, view service and command handlers
 * on real, migrated SQLite.
 *
 * The save_workflow and set_task_route happy paths are pinned in
 * workflow-commands-wait.test.ts. This file pins the started-task rules
 * (a task past Planning, in Done), the draft view edit, add_workflow_task, and
 * how the read models report a plan step.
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
vi.mock('../../src/main/workflows/workflow-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/workflows/workflow-runtime')>()),
  requireWorkflowRuntimeContext: () => harness.runtime,
}));

const { runProjectMigrations } = await import('../../src/main/db/migrations/project-schema');
const { TaskRepository } = await import('../../src/main/db/repositories/task-repository');
const { SwimlaneRepository } = await import('../../src/main/db/repositories/swimlane-repository');
const { AutomationRepository } = await import('../../src/main/db/repositories/automation-repository');
const service = await import('../../src/main/workflows/workflow-service');
const view = await import('../../src/main/workflows/workflow-view-service');
const { commandHandlers } = await import('../../src/main/agent/commands');

import { openTestDatabase } from './helpers/test-database';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { CommandContext } from '../../src/main/agent/commands/types';

const PROJECT_ID = 'home';

describe('a plan-mode column in a workflow task\'s wait list (#1352)', () => {
  let database: Database.Database;
  let context: IpcContext;
  const commandContext = { projectId: PROJECT_ID, onLabelColorsChanged: vi.fn() } as unknown as CommandContext;

  beforeEach(() => {
    harness.dbs.clear();
    database = openTestDatabase();
    database.exec('PRAGMA foreign_keys = ON');
    runProjectMigrations(database);
    harness.dbs.set(PROJECT_ID, database);
    const projects = [{ id: PROJECT_ID, name: 'kangentic', path: '/projects/home' }];
    context = {
      projectRepo: {
        listHidden: () => [],
        list: () => projects,
        getById: (id: string) => projects.find((project) => project.id === id),
      },
      boardEvents: { emitBoardChanged: vi.fn() },
      boardConfigManager: { getBoardProfiles: () => [] },
      mainWindow: { isDestroyed: () => false, webContents: { send: vi.fn() } },
      configManager: { load: () => ({}) },
      sessionManager: {
        listSessions: () => [],
        getActivityCache: () => ({}),
        findLiveSessionByTaskId: () => undefined,
        hasLiveOrStartingSession: () => false,
        isTurnHeldByBackgroundWork: () => false,
        automatedKeysBlocker: () => null,
      },
      terminalSubmitScheduler: { hasPending: () => false },
    } as unknown as IpcContext;
    harness.runtime = context;
  });

  afterEach(() => {
    database.close();
    harness.dbs.clear();
  });

  const tasks = () => new TaskRepository(database);
  const lanes = () => new SwimlaneRepository(database);
  const laneId = (name: string) => {
    const found = lanes().listAll().find((lane) => lane.name === name);
    if (!found) throw new Error(`No column ${name}`);
    return found.id;
  };
  const makePlanningAutomatic = () => lanes().update({ id: laneId('Planning'), plan_approval: 'automatic' });
  const moveTo = (taskId: string, columnName: string) => {
    database.prepare('UPDATE tasks SET swimlane_id = ? WHERE id = ?').run(laneId(columnName), taskId);
  };

  async function startedTask() {
    const workflow = service.createWorkflow(PROJECT_ID, {});
    service.savePlan(context, PROJECT_ID, workflow.id, { title: 'Usage budgets', tasks: [{ key: 'api', title: 'Budgets API' }], links: [] });
    await service.startWorkflow(context, PROJECT_ID, workflow.id);
    return { workflow, task: tasks().listByWorkflow(workflow.id)[0] };
  }

  const setWaits = (workflowId: string, taskId: string, waits: string[]) =>
    service.setTaskWaitsByIds(context, PROJECT_ID, workflowId, { taskId, projectId: PROJECT_ID, waits });

  describe('on a started task', () => {
    it('setTaskWaitsByIds with Planning on an Automatic task stores Manual and no Asked Wait for it', async () => {
      makePlanningAutomatic();
      const { workflow, task } = await startedTask();
      expect(task.plan_approval).toBeNull();

      setWaits(workflow.id, task.id, [laneId('Planning'), laneId('Code Review')]);

      const stored = tasks().getById(task.id)!;
      expect(stored.plan_approval).toBe('manual');
      expect(stored.wait_swimlane_ids).toEqual([laneId('Code Review')]);
    });

    it('re-sending Planning on a task that is already Manual and past Planning succeeds', async () => {
      makePlanningAutomatic();
      const { workflow, task } = await startedTask();
      tasks().setPlanApproval(task.id, 'manual');
      moveTo(task.id, 'Executing');

      expect(() => setWaits(workflow.id, task.id, [laneId('Planning')])).not.toThrow();
      expect(tasks().getById(task.id)!.plan_approval).toBe('manual');
    });

    it('refuses Planning on an Automatic task past Planning, and changes nothing', async () => {
      makePlanningAutomatic();
      const { workflow, task } = await startedTask();
      moveTo(task.id, 'Executing');
      tasks().setWaits(task.id, [laneId('Testing')]);

      expect(() => setWaits(workflow.id, task.id, [laneId('Planning'), laneId('Code Review')]))
        .toThrow(`#${task.display_id} has passed Planning. Its plan approval can no longer change.`);

      const stored = tasks().getById(task.id)!;
      expect(stored.wait_swimlane_ids).toEqual([laneId('Testing')]);
      expect(stored.plan_approval).toBeNull();
    });

    it('refuses Planning on a task in Done', async () => {
      makePlanningAutomatic();
      const { workflow, task } = await startedTask();
      moveTo(task.id, 'Done');

      expect(() => setWaits(workflow.id, task.id, [laneId('Planning')]))
        .toThrow(`#${task.display_id} is done. Its plan approval can no longer change.`);
      expect(tasks().getById(task.id)!.plan_approval).toBeNull();
    });

    it('setTaskRoute with no wait leaves plan approval alone, and with wait sets it', async () => {
      makePlanningAutomatic();
      const { workflow, task } = await startedTask();
      tasks().setPlanApproval(task.id, 'automatic');

      service.setTaskRoute(context, PROJECT_ID, workflow.id, { task: String(task.display_id), skip: ['Testing'] });
      expect(tasks().getById(task.id)!.plan_approval).toBe('automatic');

      service.setTaskRoute(context, PROJECT_ID, workflow.id, { task: String(task.display_id), wait: ['Planning'] });
      expect(tasks().getById(task.id)!.plan_approval).toBe('manual');
    });

    it('the set_task_route reply says nothing of plan approval when only routeLast or skip is passed', async () => {
      makePlanningAutomatic();
      const { workflow, task } = await startedTask();
      tasks().setPlanApproval(task.id, 'manual');

      const skipped = await commandHandlers.set_task_route(
        { workflow: workflow.id, task: String(task.display_id), skip: ['Testing'] },
        commandContext,
      );
      expect(skipped.success).toBe(true);
      expect(skipped.message).not.toContain('Plan approval:');

      const ended = await commandHandlers.set_task_route(
        { workflow: workflow.id, task: String(task.display_id), routeLast: 'Code Review' },
        commandContext,
      );
      expect(ended.success).toBe(true);
      expect(ended.message).not.toContain('Plan approval:');

      const waited = await commandHandlers.set_task_route(
        { workflow: workflow.id, task: String(task.display_id), wait: ['Planning'] },
        commandContext,
      );
      expect(waited.message).toContain('Plan approval:');
    });
  });

  describe('in the Workflows view of a draft', () => {
    function draftTask() {
      const workflow = service.createWorkflow(PROJECT_ID, {});
      const key = view.addViewTask(context, PROJECT_ID, workflow.id, { title: 'Budgets API' });
      const planned = () => view.readWorkflowDetail(context, PROJECT_ID, workflow.id).tasks.find((task) => task.key === key)!.planned!;
      return { workflow, key, planned };
    }

    it('keeps Planning out of the Asked Waits and sets Manual when the column is Automatic', () => {
      makePlanningAutomatic();
      const { workflow, key, planned } = draftTask();

      view.setViewWait(context, PROJECT_ID, workflow.id, key, [laneId('Planning')]);

      expect(planned().wait_swimlane_ids).toEqual([]);
      expect(planned().plan_approval).toBe('manual');
    });

    it('stores null when the column is already Manual, and keeps only the other column of a mixed list', () => {
      const { workflow, key, planned } = draftTask();

      view.setViewWait(context, PROJECT_ID, workflow.id, key, [laneId('Planning'), laneId('Code Review')]);

      expect(planned().wait_swimlane_ids).toEqual([laneId('Code Review')]);
      expect(planned().plan_approval).toBeNull();
    });
  });

  describe('kangentic_add_workflow_task on a started workflow', () => {
    it('creates the task Manual with no Asked Wait for a plan step in wait', async () => {
      makePlanningAutomatic();
      const { workflow } = await startedTask();

      const created = service.addWorkflowTask(context, PROJECT_ID, workflow.id, { title: 'Budgets UI', wait: ['Planning'] });

      expect(created.plan_approval).toBe('manual');
      expect(created.wait_swimlane_ids).toEqual([]);
    });

    it('refuses the plan step beside planApproval "automatic" and creates no task', async () => {
      const { workflow } = await startedTask();
      const before = tasks().listByWorkflow(workflow.id).length;

      expect(() => service.addWorkflowTask(context, PROJECT_ID, workflow.id, { title: 'Budgets UI', wait: ['Planning'], planApproval: 'automatic' }))
        .toThrow('Planning runs in plan mode, so a Wait there is manual plan approval. Pass planApproval "manual", or take Planning out of wait.');

      expect(tasks().listByWorkflow(workflow.id)).toHaveLength(before);
    });
  });

  describe('the read models', () => {
    const taskView = (workflowId: string) => service.readWorkflow(context, PROJECT_ID, workflowId)!.tasks[0];
    const stepsOf = (workflowId: string) => view.readWorkflowDetail(context, PROJECT_ID, workflowId).tasks[0].steps;

    it('lists a plan column in planWait when the task is Automatic but its agent cannot approve plans', async () => {
      makePlanningAutomatic();
      const { workflow } = await startedTask();
      expect(taskView(workflow.id).planWait).toEqual([]);

      lanes().update({ id: laneId('Planning'), agent_override: 'codex' });

      expect(taskView(workflow.id).planWait).toEqual(['Planning']);
    });

    it('reports a plan column that is also a Board Wait in boardWait only', async () => {
      lanes().update({ id: laneId('Code Review'), permission_mode: 'plan' });
      new AutomationRepository(database).replaceForColumn(laneId('Code Review'), [{
        name: 'Back',
        type: 'move_to_column',
        trigger: 'turn_end',
        enabled: true,
        config: { targetColumn: 'Executing' },
        final_line: 'Verdict: Blocked',
      }]);
      const { workflow } = await startedTask();

      const task = taskView(workflow.id);
      expect(task.boardWait).toEqual(['Code Review']);
      expect(task.planWait).toEqual(['Planning']);
    });

    it('does not report a stored Asked Wait on a plan lane in wait, and the view step has no wait but a plan', async () => {
      const { workflow, task } = await startedTask();
      tasks().setWaits(task.id, [laneId('Planning'), laneId('Code Review')]);

      expect(taskView(workflow.id).wait).toEqual(['Code Review']);
      const steps = stepsOf(workflow.id);
      const planning = steps.find((step) => step.name === 'Planning')!;
      expect(planning.wait).toBeNull();
      expect(planning.plan).not.toBeNull();
      // A step that is not a plan step keeps its Asked Wait.
      const review = steps.find((step) => step.name === 'Code Review')!;
      expect(review.wait).toBe('asked');
      expect(review.plan).toBeNull();
    });

    it('a skipped plan column still carries its plan in the view model', async () => {
      const { workflow, task } = await startedTask();
      tasks().setRoute(task.id, { route_start_swimlane_id: null, route_last_swimlane_id: null, skipped_swimlane_ids: [laneId('Planning')] });

      const planning = stepsOf(workflow.id).find((step) => step.name === 'Planning')!;
      expect(planning.state).toBe('skipped');
      expect(planning.plan).not.toBeNull();
    });
  });
});
