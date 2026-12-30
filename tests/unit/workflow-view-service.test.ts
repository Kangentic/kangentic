/**
 * The Workflows view's operations on real, migrated SQLite: the read model the
 * canvas and inspector draw, the planned-workflow edits addressed by key and
 * column id, the positions write that changes no plan, and the change push.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type Database from 'better-sqlite3';

const harness = vi.hoisted(() => ({ dbs: new Map<string, unknown>(), sent: [] as Array<{ channel: string; payload: unknown }> }));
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
vi.mock('../../src/main/ipc/send-to-renderer', () => ({ sendToRenderer: vi.fn() }));
vi.mock('../../src/main/pop-out/window-broadcast', () => ({
  broadcast: (_window: unknown, channel: string, payload: unknown) => harness.sent.push({ channel, payload }),
}));

const { runProjectMigrations } = await import('../../src/main/db/migrations/project-schema');
const { TaskRepository } = await import('../../src/main/db/repositories/task-repository');
const { SwimlaneRepository } = await import('../../src/main/db/repositories/swimlane-repository');
const { WorkflowRepository } = await import('../../src/main/db/repositories/workflow-repository');
const { SessionRepository } = await import('../../src/main/db/repositories/session-repository');
const { AutomationRunRepository } = await import('../../src/main/db/repositories/automation-run-repository');
const { AutomationRepository } = await import('../../src/main/db/repositories/automation-repository');
const service = await import('../../src/main/workflows/workflow-service');
const view = await import('../../src/main/workflows/workflow-view-service');
const lock = await import('../../src/main/workflows/workflow-lock-check');
const { setWorkflowChangedWindow } = await import('../../src/main/workflows/workflow-changed');
const { IPC } = await import('../../src/shared/ipc-channels');

import { openTestDatabase } from './helpers/test-database';
import type { IpcContext } from '../../src/main/ipc/ipc-context';

describe('the Workflows view operations', () => {
  let context: IpcContext;

  function database(projectId: string): Database.Database {
    const db = openTestDatabase();
    db.exec('PRAGMA foreign_keys = ON');
    runProjectMigrations(db);
    harness.dbs.set(projectId, db);
    return db;
  }

  beforeEach(() => {
    harness.dbs.clear();
    harness.sent.length = 0;
    database('home');
    database('mobile');
    const projects = [
      { id: 'home', name: 'kangentic', path: '/projects/home' },
      { id: 'mobile', name: 'kangentic-mobile', path: '/projects/mobile' },
    ];
    context = {
      projectRepo: {
        listHidden: () => [],
        list: () => projects,
        getById: (id: string) => projects.find((project) => project.id === id),
      },
      boardEvents: { emitBoardChanged: vi.fn() },
      mainWindow: { isDestroyed: () => false, webContents: { send: vi.fn() } },
      configManager: { load: () => ({}) },
      // The workflow agents: none unless a test adds one. A task has an agent
      // only when a test names it in `workingTaskIds`, and that agent is working.
      sessionManager: {
        listSessions: () => agentSessions,
        getActivityCache: () => ({ ...agentActivity, [WORKING_SESSION_ID]: 'thinking' }),
        findLiveSessionByTaskId: (taskId: string) => (workingTaskIds.has(taskId) ? { id: WORKING_SESSION_ID, status: 'running' } : undefined),
        hasLiveOrStartingSession: (taskId: string) => workingTaskIds.has(taskId),
        isTurnHeldByBackgroundWork: () => false,
        automatedKeysBlocker: () => null,
      },
      terminalSubmitScheduler: { hasPending: () => false },
    } as unknown as IpcContext;
    workingTaskIds.clear();
    agentSessions.length = 0;
    for (const key of Object.keys(agentActivity)) delete agentActivity[key];
  });

  const agentSessions: Array<{ id: string; workflowId: string; status: string }> = [];
  const agentActivity: Record<string, string> = {};
  const WORKING_SESSION_ID = 'session-working';
  const workingTaskIds = new Set<string>();

  afterEach(() => {
    setWorkflowChangedWindow(null);
    vi.useRealTimers();
  });

  const homeDb = () => harness.dbs.get('home') as Database.Database;
  const lanesOf = (projectId: string) => new SwimlaneRepository(harness.dbs.get(projectId) as Database.Database).listAll();
  const laneId = (projectId: string, name: string) => lanesOf(projectId).find((lane) => lane.name === name)!.id;

  it('names the workflow agent\'s state for the picker: none, active, idle or paused', () => {
    const workflow = service.createWorkflow('home', {});
    const agentOf = () => view.listWorkflowSummaries(context, 'home').find((summary) => summary.workflow.id === workflow.id)!.agent;
    expect(agentOf()).toBeNull();
    agentSessions.push({ id: 'agent-1', workflowId: workflow.id, status: 'running' });
    agentActivity['agent-1'] = 'thinking';
    expect(agentOf()).toEqual({ state: 'active', lastReplyAt: null, startedOverSessionId: null });
    agentActivity['agent-1'] = 'idle';
    expect(agentOf()?.state).toBe('idle');
    agentSessions[0].status = 'suspended';
    expect(agentOf()?.state).toBe('paused');
    agentSessions[0].status = 'exited';
    expect(agentOf()).toBeNull();
  });

  it('adds planned tasks by key, every route column ahead', () => {
    const workflow = service.createWorkflow('home', {});
    const first = view.addViewTask(context, 'home', workflow.id, { title: 'Budgets API' });
    const second = view.addViewTask(context, 'home', workflow.id, { title: 'Budgets UI', labels: ['ui'] });
    expect([first, second]).toEqual(['task-1', 'task-2']);

    const detail = view.readWorkflowDetail(context, 'home', workflow.id);
    expect(detail.tasks.map((task) => task.place)).toEqual(['planned', 'planned']);
    expect(detail.tasks[0].steps.map((step) => step.name)).toEqual(['Planning', 'Executing', 'Code Review', 'Testing', 'Merge']);
    expect(detail.tasks[0].steps.every((step) => step.state === 'ahead')).toBe(true);
    expect(detail.tasks[1].planned?.labels).toEqual(['ui']);
  });

  it('reads each planned task\'s plan approval from the plan columns on its own route, across boards', () => {
    // The seeded boards plan in Planning, Manual by default.
    const workflow = service.createWorkflow('home', {});
    const apiKey = view.addViewTask(context, 'home', workflow.id, { title: 'Budgets API' });
    const phoneKey = view.addViewTask(context, 'home', workflow.id, { title: 'Budgets on the phone', projectId: 'mobile' });
    const approvalOf = (key: string) => view.readWorkflowDetail(context, 'home', workflow.id).tasks.find((task) => task.key === key)!.planApproval;
    expect(approvalOf(apiKey)).toMatchObject({ value: 'manual', set: null, canApprove: true, passed: false });

    // One board's Planning on Automatic moves only the task on that board.
    new SwimlaneRepository(homeDb()).update({ id: laneId('home', 'Planning'), plan_approval: 'automatic' });
    expect(approvalOf(apiKey)).toMatchObject({ value: 'automatic', column: { name: 'Planning', boardName: 'kangentic' } });
    expect(approvalOf(phoneKey)).toMatchObject({ value: 'manual', column: { name: 'Planning', boardName: 'kangentic-mobile' } });

    // A plan column on an agent that cannot approve plans makes it Manual, with Automatic off.
    new SwimlaneRepository(homeDb()).update({ id: laneId('home', 'Planning'), agent_override: 'codex' });
    expect(approvalOf(apiKey)).toMatchObject({ value: 'manual', canApprove: false });
  });

  it('sets a planned task\'s own plan approval, storing its column\'s own value as nothing', () => {
    const workflow = service.createWorkflow('home', {});
    const key = view.addViewTask(context, 'home', workflow.id, { title: 'Budgets API' });
    const plannedValue = () => view.readWorkflowDetail(context, 'home', workflow.id).tasks.find((task) => task.key === key)!.planned!.plan_approval;

    view.setViewPlanApproval(context, 'home', workflow.id, key, 'automatic');
    expect(plannedValue()).toBe('automatic');

    // The seeded Planning column is Manual: picking it goes back to following the column.
    view.setViewPlanApproval(context, 'home', workflow.id, key, 'manual');
    expect(plannedValue()).toBeNull();
  });

  it('refuses a plan approval for a key that is no longer in the plan, writing nothing', () => {
    const workflow = service.createWorkflow('home', {});
    const key = view.addViewTask(context, 'home', workflow.id, { title: 'Budgets API' });
    const before = new WorkflowRepository(homeDb()).getById(workflow.id)!;

    expect(() => view.setViewPlanApproval(context, 'home', workflow.id, 'task-9', 'automatic')).toThrow(/no longer in the plan/);

    const after = new WorkflowRepository(homeDb()).getById(workflow.id)!;
    expect(after.revision).toBe(before.revision);
    expect(after.draft?.tasks.find((task) => task.key === key)?.plan_approval).toBeNull();
  });

  it('a planned task moved to another board drops its own plan approval and follows the new board\'s columns', () => {
    const workflow = service.createWorkflow('home', {});
    const key = view.addViewTask(context, 'home', workflow.id, { title: 'Budgets API' });
    view.setViewPlanApproval(context, 'home', workflow.id, key, 'automatic');

    view.updatePlannedTask(context, 'home', workflow.id, key, { projectId: 'mobile' });

    expect(view.readWorkflowDetail(context, 'home', workflow.id).tasks.find((task) => task.key === key)!.planned!.plan_approval).toBeNull();
  });

  it('sets a route from the switched-on columns, open at the ends, and refuses an empty one', () => {
    const workflow = service.createWorkflow('home', {});
    const key = view.addViewTask(context, 'home', workflow.id, { title: 'Budgets API' });
    view.setViewRoute(context, 'home', workflow.id, key, [laneId('home', 'Executing'), laneId('home', 'Code Review')]);
    const planned = new WorkflowRepository(homeDb()).getById(workflow.id)!.draft!.tasks[0];
    expect(planned.route_start_swimlane_id).toBe(laneId('home', 'Executing'));
    expect(planned.route_last_swimlane_id).toBe(laneId('home', 'Code Review'));
    expect(planned.skipped_swimlane_ids).toEqual([]);

    const steps = view.readWorkflowDetail(context, 'home', workflow.id).tasks[0].steps;
    expect(steps.map((step) => step.state)).toEqual(['skipped', 'ahead', 'ahead', 'skipped', 'skipped']);

    // Every column on again is the open route a task nobody customized has.
    view.setViewRoute(context, 'home', workflow.id, key, lanesOf('home').filter((lane) => lane.role === null).map((lane) => lane.id));
    const reopened = new WorkflowRepository(homeDb()).getById(workflow.id)!.draft!.tasks[0];
    expect(reopened.route_start_swimlane_id).toBeNull();
    expect(reopened.route_last_swimlane_id).toBeNull();

    expect(() => view.setViewRoute(context, 'home', workflow.id, key, [])).toThrow(/at least one column/);
  });

  // #1333: the inspector's Wait checkbox.
  describe('a planned task\'s Waits', () => {
    const waitOf = (workflowId: string) => view.readWorkflowDetail(context, 'home', workflowId).tasks[0].steps
      .map((step) => [step.name, step.wait]);

    it('stores the Asked Waits the checkboxes send and draws each step\'s Wait', () => {
      const workflow = service.createWorkflow('home', {});
      const key = view.addViewTask(context, 'home', workflow.id, { title: 'Budgets API' });

      view.setViewWait(context, 'home', workflow.id, key, [laneId('home', 'Code Review')]);

      expect(new WorkflowRepository(homeDb()).getById(workflow.id)!.draft!.tasks[0].wait_swimlane_ids).toEqual([laneId('home', 'Code Review')]);
      expect(waitOf(workflow.id)).toEqual([
        ['Planning', null], ['Executing', null], ['Code Review', 'asked'], ['Testing', null], ['Merge', null],
      ]);
    });

    it('drops a Wait when Run turns its column off', () => {
      const workflow = service.createWorkflow('home', {});
      const key = view.addViewTask(context, 'home', workflow.id, { title: 'Budgets API' });
      view.setViewWait(context, 'home', workflow.id, key, [laneId('home', 'Testing')]);

      view.setViewRoute(context, 'home', workflow.id, key, [laneId('home', 'Executing'), laneId('home', 'Code Review')]);

      expect(new WorkflowRepository(homeDb()).getById(workflow.id)!.draft!.tasks[0].wait_swimlane_ids).toEqual([]);
    });

    it('refuses a Wait on a skipped column, writing nothing', () => {
      const workflow = service.createWorkflow('home', {});
      const key = view.addViewTask(context, 'home', workflow.id, { title: 'Budgets API' });
      view.setViewRoute(context, 'home', workflow.id, key, [laneId('home', 'Executing'), laneId('home', 'Code Review')]);

      expect(() => view.setViewWait(context, 'home', workflow.id, key, [laneId('home', 'Testing')])).toThrow(/is not on "Budgets API"'s route/);
      expect(new WorkflowRepository(homeDb()).getById(workflow.id)!.draft!.tasks[0].wait_swimlane_ids).toEqual([]);
    });

    it('refuses the To Do column, the Done column and an unknown id on a planned task, writing nothing', () => {
      const workflow = service.createWorkflow('home', {});
      const key = view.addViewTask(context, 'home', workflow.id, { title: 'Budgets API' });

      for (const id of [laneId('home', 'To Do'), laneId('home', 'Done'), 'no-such-column']) {
        expect(() => view.setViewWait(context, 'home', workflow.id, key, [id])).toThrow(/Only a column between To Do and Done can be in wait\./);
      }
      expect(new WorkflowRepository(homeDb()).getById(workflow.id)!.draft!.tasks[0].wait_swimlane_ids).toEqual([]);
    });

    it('refuses a non-array and a non-string entry on a planned task, keeping its stored Waits', () => {
      const workflow = service.createWorkflow('home', {});
      const key = view.addViewTask(context, 'home', workflow.id, { title: 'Budgets API' });
      view.setViewWait(context, 'home', workflow.id, key, [laneId('home', 'Testing')]);

      expect(() => view.setViewWait(context, 'home', workflow.id, key, undefined as never)).toThrow(/list of column ids/);
      expect(() => view.setViewWait(context, 'home', workflow.id, key, [1] as never)).toThrow(/list of column ids/);

      expect(new WorkflowRepository(homeDb()).getById(workflow.id)!.draft!.tasks[0].wait_swimlane_ids).toEqual([laneId('home', 'Testing')]);
    });

    it('draws a Board Wait from the column\'s own send-back row, and never stores it', () => {
      new AutomationRepository(homeDb()).replaceForColumn(laneId('home', 'Code Review'), [{
        name: 'Back', type: 'move_to_column', trigger: 'turn_end', enabled: true,
        config: { targetColumn: 'Executing' }, final_line: 'Verdict: Blocked',
      }]);
      const workflow = service.createWorkflow('home', {});
      const key = view.addViewTask(context, 'home', workflow.id, { title: 'Budgets API' });

      view.setViewWait(context, 'home', workflow.id, key, [laneId('home', 'Code Review')]);

      expect(new WorkflowRepository(homeDb()).getById(workflow.id)!.draft!.tasks[0].wait_swimlane_ids).toEqual([]);
      expect(waitOf(workflow.id)).toContainEqual(['Code Review', 'board']);
    });
  });

  it('links planned tasks, refuses a loop or a self-link, and unlinks', () => {
    const workflow = service.createWorkflow('home', {});
    const api = view.addViewTask(context, 'home', workflow.id, { title: 'API' });
    const ui = view.addViewTask(context, 'home', workflow.id, { title: 'UI' });
    view.setViewLink(context, 'home', workflow.id, api, ui, true);
    view.setViewLink(context, 'home', workflow.id, api, ui, true);
    expect(view.readWorkflowDetail(context, 'home', workflow.id).links).toEqual([{ blockerKey: api, blockedKey: ui }]);
    expect(() => view.setViewLink(context, 'home', workflow.id, ui, api, true)).toThrow(/loop/);
    expect(() => view.setViewLink(context, 'home', workflow.id, api, api, true)).toThrow(/itself/);
    view.setViewLink(context, 'home', workflow.id, api, ui, false);
    expect(view.readWorkflowDetail(context, 'home', workflow.id).links).toEqual([]);
  });

  // #1211: Add blocker's tasks outside the workflow, and picking one.
  describe('a board task outside the workflow', () => {
    const boardTask = (projectId: string, title: string, laneName: string) =>
      new TaskRepository(harness.dbs.get(projectId) as Database.Database).create({ title, description: '', swimlane_id: laneId(projectId, laneName) });

    it('lists the board\'s tasks that can join, newest first: not Done, not archived, in no workflow, not already planned', async () => {
      const other = service.createWorkflow('home', {});
      service.savePlan(context, 'home', other.id, { tasks: [{ key: 'x', title: 'Theirs' }], links: [] });
      await service.startWorkflow(context, 'home', other.id);
      const toDo = boardTask('home', 'Waiting', 'To Do');
      const inReview = boardTask('home', 'In review', 'Code Review');
      boardTask('home', 'Shipped', 'Done');
      const archived = boardTask('home', 'Archived', 'Executing');
      homeDb().prepare('UPDATE tasks SET archived_at = ? WHERE id = ?').run(new Date().toISOString(), archived.id);
      const planned = boardTask('home', 'Already planned', 'Executing');
      const workflow = service.createWorkflow('home', {});
      const key = view.addViewTask(context, 'home', workflow.id, { title: 'Release' });
      view.addCardBlocker(context, 'home', workflow.id, key, 'home', planned.id);

      const candidates = view.listJoinCandidates(context, 'home', workflow.id, 'home');

      expect(candidates.map((candidate) => candidate.taskId)).toEqual([inReview.id, toDo.id]);
      expect(candidates[0]).toMatchObject({ projectId: 'home', displayId: inReview.display_id, place: 'working', column: { name: 'Code Review' } });
      expect(candidates[1]).toMatchObject({ place: 'todo', column: { name: 'To Do' } });
      // Another board's tasks are that board's list, not this one's.
      boardTask('mobile', 'On the phone board', 'Executing');
      expect(view.listJoinCandidates(context, 'home', workflow.id, 'mobile').map((candidate) => candidate.title)).toEqual(['On the phone board']);
    });

    it('before Start, adds the task to the plan as one taken in at Start, linked as the blocker', () => {
      const workflow = service.createWorkflow('home', {});
      const key = view.addViewTask(context, 'home', workflow.id, { title: 'Release' });
      const inFlight = boardTask('mobile', 'Bump the protocol', 'Executing');

      view.addCardBlocker(context, 'home', workflow.id, key, 'mobile', inFlight.id);

      const draft = new WorkflowRepository(homeDb()).getById(workflow.id)!.draft!;
      const takenIn = draft.tasks.find((task) => task.existing_task_id === inFlight.id)!;
      expect(takenIn).toMatchObject({ title: 'Bump the protocol', project_id: 'mobile', route_start_swimlane_id: null });
      expect(draft.links).toEqual([{ blocker: takenIn.key, blocked: key }]);
      expect(() => view.addCardBlocker(context, 'home', workflow.id, key, 'mobile', inFlight.id)).toThrow(/already in this plan/);
    });

    it('after Start, takes the task in where it is and makes the task wait for it', async () => {
      const workflow = service.createWorkflow('home', {});
      service.savePlan(context, 'home', workflow.id, { tasks: [{ key: 'release', title: 'Release' }], links: [] });
      await service.startWorkflow(context, 'home', workflow.id);
      const release = new TaskRepository(homeDb()).listByWorkflow(workflow.id)[0];
      const inReview = boardTask('home', 'Fix the notes link', 'Code Review');

      view.addCardBlocker(context, 'home', workflow.id, release.id, 'home', inReview.id);

      const detail = view.readWorkflowDetail(context, 'home', workflow.id);
      expect(detail.tasks.find((task) => task.key === inReview.id)).toMatchObject({ place: 'working' });
      expect(detail.links).toEqual([{ blockerKey: inReview.id, blockedKey: release.id }]);
    });

    it('refuses a task in Done', () => {
      const workflow = service.createWorkflow('home', {});
      const key = view.addViewTask(context, 'home', workflow.id, { title: 'Release' });
      const shipped = boardTask('home', 'Shipped', 'Done');
      expect(() => view.addCardBlocker(context, 'home', workflow.id, key, 'home', shipped.id)).toThrow(/is done/);
      expect(new WorkflowRepository(homeDb()).getById(workflow.id)!.draft!.tasks).toHaveLength(1);
    });
  });

  it('edits a planned task, and moving it to another board resets its route', () => {
    const workflow = service.createWorkflow('home', {});
    const key = view.addViewTask(context, 'home', workflow.id, { title: 'Phone' });
    view.setViewRoute(context, 'home', workflow.id, key, [laneId('home', 'Executing')]);
    view.updatePlannedTask(context, 'home', workflow.id, key, { title: 'Phone budgets', projectId: 'mobile' });
    const planned = new WorkflowRepository(homeDb()).getById(workflow.id)!.draft!.tasks[0];
    expect(planned.title).toBe('Phone budgets');
    expect(planned.project_id).toBe('mobile');
    expect(planned.route_start_swimlane_id).toBeNull();
    expect(planned.route_last_swimlane_id).toBeNull();
    expect(view.readWorkflowDetail(context, 'home', workflow.id).projectNames).toEqual({ home: 'kangentic', mobile: 'kangentic-mobile' });
    expect(() => view.updatePlannedTask(context, 'home', workflow.id, key, { title: '  ' })).toThrow(/needs a title/);
  });

  it('carries each board\'s To Do and Done columns, planned and started, so a card on another board draws its own ends', async () => {
    (harness.dbs.get('mobile') as Database.Database).prepare("UPDATE swimlanes SET color = ? WHERE role = 'done'").run('#a855f7');
    const homeDone = lanesOf('home').find((lane) => lane.role === 'done')!.color;
    expect(homeDone).not.toBe('#a855f7');
    const checkEndsAndReadDoneColors = (projectIds: string[]) => {
      const ends = view.readWorkflowDetail(context, 'home', workflow.id).boardEnds;
      const boardIdOf = (projectId: string) => lanesOf(projectId)[0].board_id;
      expect(Object.keys(ends).sort()).toEqual(projectIds.map(boardIdOf).sort());
      // Each board names both ends, with its own columns.
      for (const projectId of projectIds) {
        expect(ends[boardIdOf(projectId)].todo?.swimlaneId).toBe(lanesOf(projectId).find((lane) => lane.role === 'todo')!.id);
        expect(ends[boardIdOf(projectId)].done?.swimlaneId).toBe(lanesOf(projectId).find((lane) => lane.role === 'done')!.id);
      }
      return Object.fromEntries(projectIds.map((projectId) => [projectId, ends[boardIdOf(projectId)].done?.color ?? null]));
    };
    const workflow = service.createWorkflow('home', {});
    // A workflow on one board carries that board's alone.
    expect(checkEndsAndReadDoneColors(['home'])).toEqual({ home: homeDone });
    service.savePlan(context, 'home', workflow.id, {
      tasks: [{ key: 'api', title: 'Budgets API' }, { key: 'phone', title: 'Budgets on the phone', project: 'kangentic-mobile' }],
      links: [],
    });
    expect(checkEndsAndReadDoneColors(['home', 'mobile'])).toEqual({ home: homeDone, mobile: '#a855f7' });
    await service.startWorkflow(context, 'home', workflow.id);
    expect(checkEndsAndReadDoneColors(['home', 'mobile'])).toEqual({ home: homeDone, mobile: '#a855f7' });
  });

  it('removes a planned task with its links', () => {
    const workflow = service.createWorkflow('home', {});
    const api = view.addViewTask(context, 'home', workflow.id, { title: 'API' });
    const ui = view.addViewTask(context, 'home', workflow.id, { title: 'UI' });
    view.setViewLink(context, 'home', workflow.id, api, ui, true);
    view.removeViewTask(context, 'home', workflow.id, api);
    const detail = view.readWorkflowDetail(context, 'home', workflow.id);
    expect(detail.tasks.map((task) => task.key)).toEqual([ui]);
    expect(detail.links).toEqual([]);
  });

  it('stores card positions without changing the plan revision', () => {
    const workflow = service.createWorkflow('home', {});
    const key = view.addViewTask(context, 'home', workflow.id, { title: 'API' });
    const before = new WorkflowRepository(homeDb()).getById(workflow.id)!.revision;
    view.setViewPositions(context, 'home', workflow.id, [{ key, x: 120.4, y: 80.6 }]);
    const after = new WorkflowRepository(homeDb()).getById(workflow.id)!;
    expect(after.revision).toBe(before);
    expect(after.draft!.tasks[0]).toMatchObject({ canvas_x: 120, canvas_y: 81 });
    // A save the agent built on its last read still goes through.
    expect(() => service.savePlan(context, 'home', workflow.id, {
      tasks: [{ key, title: 'API' }], links: [], revision: before,
    })).not.toThrow();
    // ...and keeps where the hand put the card.
    expect(new WorkflowRepository(homeDb()).getById(workflow.id)!.draft!.tasks[0].canvas_x).toBe(120);
  });

  describe('once started', () => {
    async function started() {
      const workflow = service.createWorkflow('home', {});
      service.savePlan(context, 'home', workflow.id, {
        tasks: [
          { key: 'api', title: 'Budgets API' },
          { key: 'ui', title: 'Budgets UI' },
          { key: 'docs', title: 'Budgets docs' },
        ],
        links: [{ blocker: 'api', blocked: 'ui' }],
      });
      await service.startWorkflow(context, 'home', workflow.id);
      const tasks = new TaskRepository(homeDb()).listByWorkflow(workflow.id);
      const byTitle = (title: string) => tasks.find((task) => task.title === title)!;
      return { workflow, api: byTitle('Budgets API'), ui: byTitle('Budgets UI'), docs: byTitle('Budgets docs') };
    }

    it('reads tasks by id, with their place, steps and links', async () => {
      const { workflow, api, ui, docs } = await started();
      const detail = view.readWorkflowDetail(context, 'home', workflow.id);
      expect(detail.tasks.map((task) => task.key).sort()).toEqual([api.id, ui.id, docs.id].sort());
      expect(detail.tasks.every((task) => task.place === 'todo' && task.task?.id === task.key)).toBe(true);
      expect(detail.links).toEqual([{ blockerKey: api.id, blockedKey: ui.id }]);
    });

    it('sets a started task\'s Wait ahead, and refuses one at the column it has reached', async () => {
      const { workflow, api } = await started();
      const tasks = new TaskRepository(homeDb());

      view.setViewWait(context, 'home', workflow.id, api.id, [laneId('home', 'Code Review')]);
      expect(tasks.getById(api.id)!.wait_swimlane_ids).toEqual([laneId('home', 'Code Review')]);

      tasks.move({ taskId: api.id, targetSwimlaneId: laneId('home', 'Code Review'), targetPosition: 0 }, { origin: 'workflow' });
      expect(() => view.setViewWait(context, 'home', workflow.id, api.id, [])).toThrow(/has reached Code Review/);
      expect(tasks.getById(api.id)!.wait_swimlane_ids).toEqual([laneId('home', 'Code Review')]);
    });

    it('counts what waits and what is ready for the picker', async () => {
      const { workflow } = await started();
      const [summary] = view.listWorkflowSummaries(context, 'home');
      expect(summary.workflow.id).toBe(workflow.id);
      expect(summary).toMatchObject({ taskCount: 3, doneCount: 0, inProgressCount: 0, queuedCount: 2, blockedCount: 1 });
    });

    it('counts the tasks the Delete confirm may delete: in To Do and never started', async () => {
      const { workflow, api, ui } = await started();
      const tasks = new TaskRepository(homeDb());
      // One that left To Do and came back: the reset wiped what it ran, but not its moves.
      const lanes = new SwimlaneRepository(homeDb()).listAll();
      const planning = lanes.find((lane) => lane.name === 'Planning')!;
      const todo = lanes.find((lane) => lane.role === 'todo')!;
      tasks.move({ taskId: api.id, targetSwimlaneId: planning.id, targetPosition: 0 }, { origin: 'renderer' });
      tasks.move({ taskId: api.id, targetSwimlaneId: todo.id, targetPosition: 0 }, { origin: 'renderer' });
      // And one with a worktree.
      tasks.update({ id: ui.id, worktree_path: '/projects/home/.kangentic/worktrees/ui' });

      const summary = view.listWorkflowSummaries(context, 'home').find((candidate) => candidate.workflow.id === workflow.id);
      expect(summary?.neverStartedCount).toBe(1);
    });

    it('gives each board card what it waits for, where a hand may move it, and whether it has links', async () => {
      const { workflow, api, ui, docs } = await started();
      const [before] = view.listWorkflowSummaries(context, 'home');
      expect(before.boardTasks[ui.id]).toEqual({ displayId: ui.display_id, waitingFor: [`#${api.display_id}`], hasLinks: true, stallReason: null });
      // Docs has no link either way, so its strip offers none to show.
      expect(before.boardTasks[docs.id]).toEqual({ displayId: docs.display_id, waitingFor: [], hasLinks: false, stallReason: null });

      // In a column whose work no agent can judge (here, none is chosen), a person drags it on.
      new TaskRepository(homeDb()).move(
        { taskId: api.id, targetSwimlaneId: laneId('home', 'Executing'), targetPosition: 0 },
        { origin: 'renderer' },
      );
      const [after] = view.listWorkflowSummaries(context, 'home');
      // A blocker has links too: the link is read from either end.
      expect(after.boardTasks[api.id]).toEqual({ displayId: api.display_id, waitingFor: [], hasLinks: true, stallReason: null });
      expect(after.workflow).toMatchObject({ id: workflow.id, state: 'running' });
    });

    // A stall is read from the run log (`listStalledTasks`), so the mark
    // survives a restart and an automatic pause, and a later judged turn or a
    // move clears it with no other state to keep in step.
    it('marks a task the workflow stalled on, until a turn is judged or it moves', async () => {
      const { workflow, api } = await started();
      const executing = laneId('home', 'Executing');
      new TaskRepository(homeDb()).move({ taskId: api.id, targetSwimlaneId: executing, targetPosition: 0 }, { origin: 'workflow' });
      const runs = new AutomationRunRepository(homeDb());
      runs.recordWorkflowStall({ taskId: api.id, swimlaneId: executing, workflowId: workflow.id, reason: 'the step check could not run.', countedNudges: 0 });

      const [stalled] = view.listWorkflowSummaries(context, 'home');
      expect(stalled.stalledTasks).toEqual([{ taskId: api.id, displayId: api.display_id, reason: 'the step check could not run.' }]);
      expect(stalled.boardTasks[api.id].stallReason).toBe('the step check could not run.');
      expect(view.readWorkflowDetail(context, 'home', workflow.id).tasks.find((task) => task.key === api.id)!.stallReason)
        .toBe('the step check could not run.');
      expect(service.readWorkflow(context, 'home', workflow.id).tasks.find((task) => task.taskId === api.id)!.stalled)
        .toBe('the step check could not run.');

      // A paused workflow says Paused, not Stalled.
      new WorkflowRepository(homeDb()).setState(workflow.id, 'paused');
      expect(view.listWorkflowSummaries(context, 'home')[0].stalledTasks).toEqual([]);
      new WorkflowRepository(homeDb()).setState(workflow.id, 'running');

      // A later turn the step check judged clears it.
      await new Promise<void>((resolve) => setTimeout(resolve, 5));
      runs.recordWorkflowStep({ taskId: api.id, swimlaneId: executing, workflowId: workflow.id, met: false, reason: 'Not yet.', detail: 'Not done yet: Not yet.' });
      expect(view.listWorkflowSummaries(context, 'home')[0].stalledTasks).toEqual([]);
      expect(view.listWorkflowSummaries(context, 'home')[0].boardTasks[api.id].stallReason).toBeNull();
    });

    // #1358: what workflowShownState reads to show a running workflow Paused.
    it('lists a working task whose agent a person or the idle timeout paused, with its column, and no other', async () => {
      const { api } = await started();
      new TaskRepository(homeDb()).move({ taskId: api.id, targetSwimlaneId: laneId('home', 'Executing'), targetPosition: 0 }, { origin: 'workflow' });
      const taskRows = agentSessions as unknown as Array<Record<string, unknown>>;
      const pausedOf = () => view.listWorkflowSummaries(context, 'home')[0].pausedTasks;

      taskRows.push({ id: 'paused-api', taskId: api.id, status: 'suspended', suspendedBy: 'auto' });
      expect(pausedOf()).toEqual([{ taskId: api.id, displayId: api.display_id, columnName: 'Executing', suspendedBy: 'auto', pausedAt: null }]);

      // The pause time is the session record's, which the registry row does not carry.
      new SessionRepository(homeDb()).insert({
        id: 'paused-api', task_id: api.id, session_type: 'claude_agent', isolated_swimlane_id: null,
        agent_session_id: 'agent-paused-api', command: 'claude', cwd: '/mock/worktree', permission_mode: null,
        prompt: null, status: 'suspended', exit_code: null, started_at: '2026-12-06T01:00:00.000Z',
        suspended_at: '2026-12-06T03:00:00.000Z', exited_at: null, suspended_by: 'auto',
      });
      expect(pausedOf()[0].pausedAt).toBe('2026-12-06T03:00:00.000Z');

      // A pause the app made (a quit, a move) is not one a person made.
      taskRows[0].suspendedBy = 'system';
      expect(pausedOf()).toEqual([]);

      // A live agent beside the paused row is working.
      taskRows[0].suspendedBy = 'user';
      taskRows.push({ id: 'live-api', taskId: api.id, status: 'running' });
      expect(pausedOf()).toEqual([]);
    });

    // A pause on a task that is not being worked is not "the workflow is paused":
    // a To Do card waits, and a Done card is finished.
    it('leaves out a paused agent on a task that is in To Do or Done', async () => {
      const { api, ui } = await started();
      const taskRows = agentSessions as unknown as Array<Record<string, unknown>>;
      const pausedOf = () => view.listWorkflowSummaries(context, 'home')[0].pausedTasks;
      taskRows.push({ id: 'paused-api', taskId: api.id, status: 'suspended', suspendedBy: 'user' });
      taskRows.push({ id: 'paused-ui', taskId: ui.id, status: 'suspended', suspendedBy: 'user' });

      // Both are still in To Do.
      expect(pausedOf()).toEqual([]);

      // One is in a working column, the other in Done: only the working one counts.
      const tasks = new TaskRepository(homeDb());
      tasks.move({ taskId: api.id, targetSwimlaneId: laneId('home', 'Executing'), targetPosition: 0 }, { origin: 'workflow' });
      tasks.move({ taskId: ui.id, targetSwimlaneId: laneId('home', 'Done'), targetPosition: 0 }, { origin: 'workflow' });
      expect(pausedOf().map((entry) => entry.taskId)).toEqual([api.id]);
    });

    describe('when a blocker on another board is missing from the read', () => {
      /** Budgets UI waits for Budgets API, which is on the mobile board. */
      async function startedAcrossBoards() {
        const workflow = service.createWorkflow('home', {});
        service.savePlan(context, 'home', workflow.id, {
          tasks: [
            { key: 'api', title: 'Budgets API', project: 'mobile' },
            { key: 'ui', title: 'Budgets UI' },
          ],
          links: [{ blocker: 'api', blocked: 'ui' }],
        });
        await service.startWorkflow(context, 'home', workflow.id);
        const api = new TaskRepository(harness.dbs.get('mobile') as Database.Database).listByWorkflow(workflow.id)[0];
        const ui = new TaskRepository(homeDb()).listByWorkflow(workflow.id)[0];
        return { workflow, api, ui };
      }

      const uiOf = (workflowId: string, uiId: string) => view.readWorkflowDetail(context, 'home', workflowId).tasks.find((task) => task.key === uiId)!;
      const summaryOf = (workflowId: string) => view.listWorkflowSummaries(context, 'home').find((summary) => summary.workflow.id === workflowId)!;
      const waitsForOf = (workflowId: string, uiId: string) =>
        service.readWorkflow(context, 'home', workflowId).tasks.find((task) => task.taskId === uiId)!.waitsFor;

      it('names a live blocker by its number, on its board', async () => {
        const { workflow, api, ui } = await startedAcrossBoards();
        expect(uiOf(workflow.id, ui.id).unnamedBlockerCount).toBe(0);
        expect(summaryOf(workflow.id).boardTasks[ui.id].waitingFor).toEqual([`#${api.display_id}`]);
        expect(waitsForOf(workflow.id, ui.id)).toEqual([`#${api.display_id} on "kangentic-mobile"`]);
      });

      it('leaves out a blocker that is provably gone, since the engine drops its link', async () => {
        const { workflow, api, ui } = await startedAcrossBoards();
        // Deleted without the remover: what a delete whose home write threw leaves.
        (harness.dbs.get('mobile') as Database.Database).prepare('DELETE FROM tasks WHERE id = ?').run(api.id);

        const detail = view.readWorkflowDetail(context, 'home', workflow.id);
        expect(detail.links).toEqual([]);
        expect(detail.tasks.find((task) => task.key === ui.id)!.unnamedBlockerCount).toBe(0);
        const summary = summaryOf(workflow.id);
        expect(summary.boardTasks[ui.id].waitingFor).toEqual([]);
        expect(summary).toMatchObject({ queuedCount: 1, blockedCount: 0 });
        expect(waitsForOf(workflow.id, ui.id)).toEqual([]);
      });

      it('counts a blocker whose project will not open as an unnamed one that still holds', async () => {
        const { workflow, ui } = await startedAcrossBoards();
        (harness.dbs.get('mobile') as Database.Database).close();
        harness.dbs.delete('mobile');

        const detail = view.readWorkflowDetail(context, 'home', workflow.id);
        expect(detail.links).toEqual([]);
        expect(detail.tasks.find((task) => task.key === ui.id)!.unnamedBlockerCount).toBe(1);
        const summary = summaryOf(workflow.id);
        expect(summary.boardTasks[ui.id].waitingFor).toEqual(['a task']);
        expect(summary).toMatchObject({ queuedCount: 0, blockedCount: 1 });
        expect(waitsForOf(workflow.id, ui.id)).toEqual(['a task on "kangentic-mobile" that could not be read']);
      });

      it('counts two blockers on one task as two, one per missing blocker', async () => {
        const workflow = service.createWorkflow('home', {});
        service.savePlan(context, 'home', workflow.id, {
          tasks: [
            { key: 'api', title: 'Budgets API', project: 'mobile' },
            { key: 'schema', title: 'Budgets schema', project: 'mobile' },
            { key: 'ui', title: 'Budgets UI' },
          ],
          links: [{ blocker: 'api', blocked: 'ui' }, { blocker: 'schema', blocked: 'ui' }],
        });
        await service.startWorkflow(context, 'home', workflow.id);
        const ui = new TaskRepository(homeDb()).listByWorkflow(workflow.id)[0];
        const mobileTasks = new TaskRepository(harness.dbs.get('mobile') as Database.Database).listByWorkflow(workflow.id);
        expect(mobileTasks).toHaveLength(2);
        // The control: both blockers read, so both are named and none is unnamed.
        expect(uiOf(workflow.id, ui.id).unnamedBlockerCount).toBe(0);
        expect(summaryOf(workflow.id).boardTasks[ui.id].waitingFor).toHaveLength(2);

        (harness.dbs.get('mobile') as Database.Database).close();
        harness.dbs.delete('mobile');

        expect(uiOf(workflow.id, ui.id).unnamedBlockerCount).toBe(2);
        const summary = summaryOf(workflow.id);
        expect(summary.boardTasks[ui.id].waitingFor).toEqual(['a task', 'a task']);
        expect(summary).toMatchObject({ queuedCount: 0, blockedCount: 1 });
        expect(waitsForOf(workflow.id, ui.id)).toEqual([
          'a task on "kangentic-mobile" that could not be read',
          'a task on "kangentic-mobile" that could not be read',
        ]);
      });

      it('names a held blocker on this board as "this board", since the home board has no name to give', async () => {
        const workflow = service.createWorkflow('home', {});
        service.savePlan(context, 'home', workflow.id, {
          tasks: [
            { key: 'api', title: 'Budgets API' },
            { key: 'ui', title: 'Budgets UI' },
          ],
          links: [{ blocker: 'api', blocked: 'ui' }],
        });
        await service.startWorkflow(context, 'home', workflow.id);
        const tasks = new TaskRepository(homeDb()).listByWorkflow(workflow.id);
        const api = tasks.find((task) => task.title === 'Budgets API')!;
        const ui = tasks.find((task) => task.title === 'Budgets UI')!;
        // The control: read, a blocker on this board is named by its number alone.
        expect(waitsForOf(workflow.id, ui.id)).toEqual([`#${api.display_id}`]);

        // The blocker keeps this workflow's id, so it is held, but its row names another
        // home, so the read leaves it out: missing from the read without being gone.
        homeDb().prepare('UPDATE tasks SET workflow_project_id = ? WHERE id = ?').run('elsewhere', api.id);

        expect(waitsForOf(workflow.id, ui.id)).toEqual(['a task on "this board" that could not be read']);
        expect(uiOf(workflow.id, ui.id).unnamedBlockerCount).toBe(1);
        expect(summaryOf(workflow.id).boardTasks[ui.id].waitingFor).toEqual(['a task']);
      });
    });

    it('lets a hand take a stopped card anywhere but To Do, locks one in motion, and never takes a task out of To Do', async () => {
      const { api, ui, docs } = await started();
      const tasks = new TaskRepository(homeDb());
      const byHand = (taskId: string, column: string) => lock.checkWorkflowMove(context, {
        projectId: 'home',
        task: tasks.getById(taskId)!,
        toSwimlaneId: laneId('home', column),
        origin: 'renderer',
        moverIsTaskAgent: false,
      });
      // To Do runs no agent, but it is the queue: a ready task and a waiting one
      // both stay for the engine, as the board's lock shows them.
      expect(byHand(docs.id, 'Planning')).toBe('Pause the workflow to move tasks.');
      expect(byHand(ui.id, 'Planning')).toBe('Pause the workflow to move tasks.');

      // Started, with no agent: stopped, so the owner's to move.
      tasks.move({ taskId: api.id, targetSwimlaneId: laneId('home', 'Executing'), targetPosition: 0 }, { origin: 'workflow' });
      expect(byHand(api.id, 'Code Review')).toBeNull();
      expect(byHand(api.id, 'Testing')).toBeNull();
      expect(byHand(api.id, 'Done')).toBeNull();
      expect(byHand(api.id, 'To Do')).toBe('Pause the workflow to move tasks.');

      // The same card with its agent working: in motion, so locked.
      workingTaskIds.add(api.id);
      expect(byHand(api.id, 'Code Review')).toBe('Pause the workflow to move tasks.');
    });

    describe('when the lock cannot read the task\'s workflow', () => {
      /** An agent that is not the task's own, moving it out of To Do: the lock's plain refusal while the workflow reads. */
      async function startedTaskMove() {
        const { api } = await started();
        const task = new TaskRepository(homeDb()).getById(api.id)!;
        const move = () => lock.checkWorkflowMove(context, {
          projectId: 'home',
          task,
          toSwimlaneId: laneId('home', 'Executing'),
          origin: 'agent',
          moverIsTaskAgent: false,
        });
        return { task, move };
      }

      it('allows the move and logs the read failure, naming the workflow, the task and the error', async () => {
        const { task, move } = await startedTaskMove();
        // The control: the same move is refused while the workflow can be read.
        expect(move()).toMatch(/is locked while/);

        const readFailure = new Error('database disk image is malformed');
        const readSpy = vi.spyOn(WorkflowRepository.prototype, 'getById').mockImplementation(() => {
          throw readFailure;
        });
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
          expect(move()).toBeNull();

          expect(warnSpy).toHaveBeenCalledTimes(1);
          const [message, logged] = warnSpy.mock.calls[0];
          expect(message).toMatch(/^\[WORKFLOW-LOCK\] Could not read workflow .*, so the move is allowed:$/);
          expect(message).toContain(task.workflow_id);
          expect(message).toContain(task.id.slice(0, 8));
          expect(logged).toBe(readFailure);
        } finally {
          warnSpy.mockRestore();
          readSpy.mockRestore();
        }
      });

      it('allows the move without a log when the workflow is gone: an ordinary task, not a failed read', async () => {
        const { move } = await startedTaskMove();
        const readSpy = vi.spyOn(WorkflowRepository.prototype, 'getById').mockReturnValue(undefined);
        const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
        try {
          expect(move()).toBeNull();
          expect(warnSpy).not.toHaveBeenCalled();
        } finally {
          warnSpy.mockRestore();
          readSpy.mockRestore();
        }
      });
    });

    it('shows a moved task as current, the columns before it done and the rest ahead', async () => {
      const { workflow, api } = await started();
      const tasks = new TaskRepository(homeDb());
      tasks.move({ taskId: api.id, targetSwimlaneId: laneId('home', 'Planning'), targetPosition: 0 }, { origin: 'workflow' });
      tasks.move({ taskId: api.id, targetSwimlaneId: laneId('home', 'Code Review'), targetPosition: 0 }, { origin: 'workflow' });
      const task = view.readWorkflowDetail(context, 'home', workflow.id).tasks.find((candidate) => candidate.key === api.id)!;
      expect(task.place).toBe('working');
      expect(task.steps.map((step) => step.state)).toEqual(['done', 'done', 'current', 'ahead', 'ahead']);
      expect(task.steps[0].finishedAt).not.toBeNull();
    });

    it('links, routes and removes started tasks through the same rules an agent gets', async () => {
      const { workflow, api, ui, docs } = await started();
      view.setViewLink(context, 'home', workflow.id, docs.id, ui.id, true);
      expect(view.readWorkflowDetail(context, 'home', workflow.id).links).toHaveLength(2);
      view.setViewLink(context, 'home', workflow.id, docs.id, ui.id, false);

      view.setViewRoute(context, 'home', workflow.id, api.id, [laneId('home', 'Executing')]);
      expect(new TaskRepository(homeDb()).getById(api.id)!.route_start_swimlane_id).toBe(laneId('home', 'Executing'));

      view.removeViewTask(context, 'home', workflow.id, ui.id);
      const after = new TaskRepository(homeDb()).getById(ui.id)!;
      expect(after.workflow_id).toBeNull();
      expect(view.readWorkflowDetail(context, 'home', workflow.id).links).toEqual([]);
    });

    // #1333: the Wait checkbox's refusals on the id path, for a started task.
    describe('a started task\'s Wait refusals', () => {
      const storedWaits = (taskId: string) => new TaskRepository(homeDb()).getById(taskId)!.wait_swimlane_ids;

      it('stores an Asked Wait on a route column (control for the refusals below)', async () => {
        const { workflow, api } = await started();
        view.setViewWait(context, 'home', workflow.id, api.id, [laneId('home', 'Testing')]);
        expect(storedWaits(api.id)).toEqual([laneId('home', 'Testing')]);
      });

      it('refuses the To Do column, the Done column and an unknown id, storing nothing', async () => {
        const { workflow, api } = await started();
        for (const id of [laneId('home', 'To Do'), laneId('home', 'Done'), 'no-such-column']) {
          expect(() => view.setViewWait(context, 'home', workflow.id, api.id, [id])).toThrow(/Only a column between To Do and Done can be in wait\./);
        }
        expect(storedWaits(api.id)).toEqual([]);
      });

      it('refuses a Wait for a task in Done, storing nothing', async () => {
        const { workflow, api } = await started();
        new TaskRepository(homeDb()).move({ taskId: api.id, targetSwimlaneId: laneId('home', 'Done'), targetPosition: 0 }, { origin: 'workflow' });

        expect(() => view.setViewWait(context, 'home', workflow.id, api.id, [laneId('home', 'Testing')]))
          .toThrow(/is done and stays with its workflow\./);
        expect(storedWaits(api.id)).toEqual([]);
      });

      it('refuses a malformed payload and leaves the stored Waits unchanged', async () => {
        const { workflow, api } = await started();
        view.setViewWait(context, 'home', workflow.id, api.id, [laneId('home', 'Testing')]);

        expect(() => view.setViewWait(context, 'home', workflow.id, api.id, undefined as never)).toThrow(/list of column ids/);
        expect(() => view.setViewWait(context, 'home', workflow.id, api.id, [1] as never)).toThrow(/list of column ids/);

        expect(storedWaits(api.id)).toEqual([laneId('home', 'Testing')]);
      });
    });

    describe('setting a started task\'s plan approval from the view', () => {
      /** The task row's own value, read raw around the repository's narrowing. */
      const storedApproval = (taskId: string): unknown =>
        (homeDb().prepare('SELECT plan_approval FROM tasks WHERE id = ?').get(taskId) as { plan_approval: unknown }).plan_approval;

      it('writes the task row by its id, storing the plan column\'s own value as nothing', async () => {
        const { workflow, api, ui } = await started();
        expect(storedApproval(api.id)).toBeNull();

        // The seeded Planning column is Manual, so Automatic is an override worth storing.
        view.setViewPlanApproval(context, 'home', workflow.id, api.id, 'automatic');
        expect(storedApproval(api.id)).toBe('automatic');
        // Only the task it names.
        expect(storedApproval(ui.id)).toBeNull();

        // Picking the column's own value goes back to following the column.
        view.setViewPlanApproval(context, 'home', workflow.id, api.id, 'manual');
        expect(storedApproval(api.id)).toBeNull();

        view.setViewPlanApproval(context, 'home', workflow.id, api.id, 'automatic');
        view.setViewPlanApproval(context, 'home', workflow.id, api.id, null);
        expect(storedApproval(api.id)).toBeNull();
      });

      it('shows the stored value in the read model it draws from', async () => {
        const { workflow, api } = await started();

        view.setViewPlanApproval(context, 'home', workflow.id, api.id, 'automatic');

        const task = view.readWorkflowDetail(context, 'home', workflow.id).tasks.find((candidate) => candidate.key === api.id)!;
        expect(task.planApproval).toMatchObject({ set: 'automatic', value: 'automatic' });
      });

      it('refuses a key that is no task of the workflow, writing nothing', async () => {
        const { workflow, api, ui } = await started();

        // The view's key for a started task is its id: the number an agent reads is not one.
        expect(() => view.setViewPlanApproval(context, 'home', workflow.id, `#${api.display_id}`, 'automatic'))
          .toThrow(/That task is no longer in this workflow\./);
        expect(() => view.setViewPlanApproval(context, 'home', workflow.id, 'no-such-task', 'automatic'))
          .toThrow(/That task is no longer in this workflow\./);

        expect(storedApproval(api.id)).toBeNull();
        expect(storedApproval(ui.id)).toBeNull();
      });

      it('refuses a finished workflow, leaving the row as it was', async () => {
        const { workflow, api } = await started();
        view.setViewPlanApproval(context, 'home', workflow.id, api.id, 'automatic');
        new WorkflowRepository(homeDb()).setState(workflow.id, 'done');

        // The only hold `requireViewMayChange` has today. Its docblock says the hold on an
        // edit while the workflow agent works is still to come, so none is pinned here.
        expect(() => view.setViewPlanApproval(context, 'home', workflow.id, api.id, null)).toThrow(/complete/);

        expect(storedApproval(api.id)).toBe('automatic');
      });
    });

    it('adds a task to a running workflow in To Do', async () => {
      const { workflow } = await started();
      const key = view.addViewTask(context, 'home', workflow.id, { title: 'Budgets alerts' });
      const added = new TaskRepository(homeDb()).getById(key)!;
      expect(added.workflow_id).toBe(workflow.id);
      expect(lanesOf('home').find((lane) => lane.id === added.swimlane_id)?.role).toBe('todo');
    });

    it('stores a started card position without touching updated_at', async () => {
      const { workflow, api } = await started();
      const before = new TaskRepository(homeDb()).getById(api.id)!.updated_at;
      view.setViewPositions(context, 'home', workflow.id, [{ key: api.id, x: 40, y: 60 }]);
      const after = new TaskRepository(homeDb()).getById(api.id)!;
      expect(after.canvas_x).toBe(40);
      expect(after.updated_at).toBe(before);
      view.setViewPositions(context, 'home', workflow.id, null);
      expect(new TaskRepository(homeDb()).getById(api.id)!.canvas_x).toBeNull();
    });

    it('refuses an edit on a finished workflow', async () => {
      const { workflow } = await started();
      new WorkflowRepository(homeDb()).setState(workflow.id, 'done');
      expect(() => view.addViewTask(context, 'home', workflow.id, { title: 'Late' })).toThrow(/complete/);
    });
  });

  it('makes a workflow from a To Do task, its title and description the brief', () => {
    const todo = lanesOf('home').find((lane) => lane.role === 'todo')!;
    const source = new TaskRepository(homeDb()).create({ title: 'Usage budgets', description: 'Cap spend per project.', swimlane_id: todo.id });
    const workflow = view.createWorkflowForView(context, 'home', source.id);
    expect(workflow.brief).toBe('Usage budgets\n\nCap spend per project.');
    expect(workflow.source_task_id).toBe(source.id);

    const executing = laneId('home', 'Executing');
    const started = new TaskRepository(homeDb()).create({ title: 'Already going', description: '', swimlane_id: executing });
    expect(() => view.createWorkflowForView(context, 'home', started.id)).toThrow(/Only a task in To Do/);
  });

  describe('the Workflows page list, every project at once (#1351)', () => {
    it('lists every home\'s workflows, a finished one included, unlike the board\'s own list', () => {
      const open = service.createWorkflow('home', {});
      const finished = service.createWorkflow('home', {});
      new WorkflowRepository(homeDb()).setState(finished.id, 'done');
      const elsewhere = service.createWorkflow('mobile', {});

      const entries = view.listAllWorkflowSummaries(context);
      const homeOf = Object.fromEntries(entries.map((entry) => [entry.summary.workflow.id, entry.homeProjectId]));
      expect(homeOf).toEqual({ [open.id]: 'home', [finished.id]: 'home', [elsewhere.id]: 'mobile' });
      // The board's list leaves the finished one out; the page keeps it for its Finished section.
      expect(view.listWorkflowSummaries(context, 'home').map((summary) => summary.workflow.id)).toEqual([open.id]);
    });

    it('names the home first, then each other board a planned task goes on, once', () => {
      const workflow = service.createWorkflow('home', {});
      view.addViewTask(context, 'home', workflow.id, { title: 'Phone' });
      const second = view.addViewTask(context, 'home', workflow.id, { title: 'Phone budgets' });
      const third = view.addViewTask(context, 'home', workflow.id, { title: 'Phone sync' });
      view.updatePlannedTask(context, 'home', workflow.id, second, { title: 'Phone budgets', projectId: 'mobile' });
      view.updatePlannedTask(context, 'home', workflow.id, third, { title: 'Phone sync', projectId: 'mobile' });

      const entry = view.listAllWorkflowSummaries(context).find((candidate) => candidate.summary.workflow.id === workflow.id)!;
      expect(entry.projectIds).toEqual(['home', 'mobile']);
      expect(entry.summary.taskCount).toBe(3);
    });

    it('skips a home whose database will not open, reports it, and still lists the rest', async () => {
      const { workflowEngineReporter } = await import('../../src/main/workflows/workflow-report');
      const report = vi.spyOn(workflowEngineReporter, 'report').mockImplementation(() => undefined);
      const kept = service.createWorkflow('home', {});
      harness.dbs.set('mobile', { prepare: () => { throw new Error('SQLITE_CORRUPT'); } });

      expect(view.listAllWorkflowSummaries(context).map((entry) => entry.summary.workflow.id)).toEqual([kept.id]);
      expect(report).toHaveBeenCalledWith(expect.any(Error), { tags: { stage: 'view_list_all' } });
      report.mockRestore();
    });

    it('leaves out a workflow that cannot be summarized, reports it, and still lists the others', async () => {
      const { workflowEngineReporter } = await import('../../src/main/workflows/workflow-report');
      const report = vi.spyOn(workflowEngineReporter, 'report').mockImplementation(() => undefined);
      const kept = service.createWorkflow('home', {});
      const broken = service.createWorkflow('home', {});
      const elsewhere = service.createWorkflow('mobile', {});
      // A row whose plan cannot be read: summarizing a planned workflow reads its draft.
      const listAll = WorkflowRepository.prototype.listAll;
      const listAllSpy = vi.spyOn(WorkflowRepository.prototype, 'listAll').mockImplementation(function (this: InstanceType<typeof WorkflowRepository>) {
        return listAll.call(this).map((workflow) => (workflow.id === broken.id
          ? Object.create(workflow, { draft: { get: () => { throw new Error('unreadable plan'); } } })
          : workflow));
      });

      try {
        const ids = view.listAllWorkflowSummaries(context).map((entry) => entry.summary.workflow.id);
        expect(ids).toHaveLength(2);
        expect(ids).toEqual(expect.arrayContaining([kept.id, elsewhere.id]));
        expect(ids).not.toContain(broken.id);
        expect(report).toHaveBeenCalledTimes(1);
        expect(report).toHaveBeenCalledWith(expect.any(Error), { tags: { stage: 'view_list_all_summary' } });
      } finally {
        listAllSpy.mockRestore();
        report.mockRestore();
      }
    });

    it('lists a started workflow\'s projects with the home first, then each other in the order first seen, once', async () => {
      database('web');
      const projects = [
        { id: 'web', name: 'kangentic-web', path: '/projects/web' },
        { id: 'mobile', name: 'kangentic-mobile', path: '/projects/mobile' },
        { id: 'home', name: 'kangentic', path: '/projects/home' },
      ];
      // The read walks the projects in this order, so the cards come back web, mobile, home.
      context.projectRepo = {
        listHidden: () => [],
        list: () => projects,
        getById: (id: string) => projects.find((project) => project.id === id),
      } as unknown as IpcContext['projectRepo'];
      const workflow = service.createWorkflow('home', {});
      service.savePlan(context, 'home', workflow.id, {
        tasks: [
          { key: 'web-one', title: 'Web one', project: 'web' },
          { key: 'web-two', title: 'Web two', project: 'web' },
          { key: 'phone', title: 'Phone', project: 'mobile' },
          { key: 'home-one', title: 'Home one' },
        ],
        links: [],
      });
      await service.startWorkflow(context, 'home', workflow.id);

      const entry = view.listAllWorkflowSummaries(context).find((candidate) => candidate.summary.workflow.id === workflow.id)!;

      expect(entry.summary.taskCount).toBe(4);
      expect(entry.projectIds).toEqual(['home', 'web', 'mobile']);
    });

    it('lists nothing for a project whose database file is gone, and still lists the rest', () => {
      harness.dbs.delete('mobile');
      const kept = service.createWorkflow('home', {});
      expect(view.listAllWorkflowSummaries(context).map((entry) => entry.summary.workflow.id)).toEqual([kept.id]);
    });
  });

  it('pushes one coalesced change per workflow to the window', () => {
    vi.useFakeTimers();
    setWorkflowChangedWindow(() => context.mainWindow);
    const workflow = service.createWorkflow('home', {});
    view.addViewTask(context, 'home', workflow.id, { title: 'API' });
    view.addViewTask(context, 'home', workflow.id, { title: 'UI' });
    expect(harness.sent).toEqual([]);
    vi.advanceTimersByTime(50);
    expect(harness.sent).toEqual([{ channel: IPC.WORKFLOW_CHANGED, payload: { projectId: 'home', workflowId: workflow.id } }]);
  });
});
