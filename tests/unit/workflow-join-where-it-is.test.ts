/**
 * #1211: a board task outside a workflow joins it where it is, in To Do or
 * already started, through a link, an added task's waitsFor, a plan's
 * existingTask, or the Workflows view's Add blocker. These cases pin the
 * rules around that on real, migrated SQLite: what a join writes, what it
 * refuses, when the engine hears of it, and that only a task in To Do waits.
 *
 * The happy paths sit in workflow-service.test.ts. This file holds what a
 * review found untested around them.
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
const taskMove = vi.hoisted(() => ({ handleTaskMove: vi.fn() }));
vi.mock('../../src/main/ipc/handlers/task-move', () => taskMove);
vi.mock('../../src/main/ipc/handlers/session-pause', () => ({ pauseTaskSession: vi.fn() }));
vi.mock('../../src/main/ipc/send-to-renderer', () => ({ sendToRenderer: vi.fn() }));
vi.mock('../../src/main/workflows/workflow-runtime', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../src/main/workflows/workflow-runtime')>()),
  requireWorkflowRuntimeContext: () => harness.runtime,
}));

const { runProjectMigrations } = await import('../../src/main/db/migrations/project-schema');
const { TaskRepository } = await import('../../src/main/db/repositories/task-repository');
const { SwimlaneRepository } = await import('../../src/main/db/repositories/swimlane-repository');
const { TaskLinkRepository } = await import('../../src/main/db/repositories/task-link-repository');
const { WorkflowRepository } = await import('../../src/main/db/repositories/workflow-repository');
const service = await import('../../src/main/workflows/workflow-service');
const view = await import('../../src/main/workflows/workflow-view-service');
const { setWorkflowWake } = await import('../../src/main/workflows/workflow-wake');
const { MAX_WORKFLOW_TASKS } = await import('../../src/main/workflows/workflow-limits');
const { handleSendWorkflowTaskToTodo, handleStartWorkflow } = await import('../../src/main/agent/commands/workflow-commands');

import { openTestDatabase } from './helpers/test-database';
import type { CommandContext } from '../../src/main/agent/commands/types';
import type { IpcContext } from '../../src/main/ipc/ipc-context';

describe('a board task joining a workflow where it is', () => {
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
    taskMove.handleTaskMove.mockReset();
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
    } as unknown as IpcContext;
  });

  afterEach(() => {
    setWorkflowWake(null);
    for (const projectDatabase of harness.dbs.values()) (projectDatabase as Database.Database).close();
    harness.dbs.clear();
  });

  const dbOf = (projectId: string) => harness.dbs.get(projectId) as Database.Database;
  const tasksOf = (projectId: string) => new TaskRepository(dbOf(projectId));
  const lanesOf = (projectId: string) => new SwimlaneRepository(dbOf(projectId)).listAll();
  const lane = (projectId: string, name: string) => lanesOf(projectId).find((candidate) => candidate.name === name)!;
  const todoLane = (projectId: string) => lanesOf(projectId).find((candidate) => candidate.role === 'todo')!;
  const workflowLinks = (workflowId: string) => new TaskLinkRepository(dbOf('home')).listForWorkflow(workflowId);
  const place = (projectId: string, taskId: string, laneName: string) =>
    dbOf(projectId).prepare('UPDATE tasks SET swimlane_id = ? WHERE id = ?').run(lane(projectId, laneName).id, taskId);
  const createTask = (projectId: string, title: string, laneName?: string) => tasksOf(projectId).create({
    title,
    description: '',
    swimlane_id: laneName ? lane(projectId, laneName).id : todoLane(projectId).id,
  });

  /** A started workflow of one home task, "Budgets API", in To Do. */
  async function startedWithApi() {
    const workflow = service.createWorkflowWithPlan(context, 'home', {}, {
      title: 'Usage budgets',
      tasks: [{ key: 'api', title: 'Budgets API' }],
      links: [],
    });
    await service.startWorkflow(context, 'home', workflow.id);
    const api = tasksOf('home').listByWorkflow(workflow.id).find((task) => task.title === 'Budgets API')!;
    return { workflow, api };
  }

  describe('waitsFor naming the same outside task more than once', () => {
    it('writes one link and takes the task in once, whether named by its id twice or by its number and its id', async () => {
      const { workflow } = await startedWithApi();
      const outsider = createTask('mobile', 'Outside blocker');
      const emit = vi.mocked(context.boardEvents.emitBoardChanged);
      const announcementsFor = (projectId: string) => emit.mock.calls.filter(([event]) => event.projectId === projectId).length;

      const byIdTwice = service.addWorkflowTask(context, 'home', workflow.id, {
        key: 'first', title: 'Waits by id', waitsFor: [outsider.id, outsider.id],
      });
      expect(workflowLinks(workflow.id).filter((link) => link.blocked_task_id === byIdTwice.id)).toHaveLength(1);
      expect(announcementsFor('mobile')).toBe(1);
      expect(tasksOf('mobile').getById(outsider.id)?.workflow_id).toBe(workflow.id);

      // A second outsider, named by number on its board and by id.
      const second = createTask('mobile', 'Second outside blocker');
      emit.mockClear();
      const byNumberAndId = service.addWorkflowTask(context, 'home', workflow.id, {
        key: 'second',
        title: 'Waits by number and id',
        waitsFor: [{ task: String(second.display_id), project: 'kangentic-mobile' }, second.id],
      });
      const links = workflowLinks(workflow.id).filter((link) => link.blocked_task_id === byNumberAndId.id);
      expect(links).toHaveLength(1);
      expect(links[0]).toMatchObject({ blocker_task_id: second.id, blocker_project_id: 'mobile' });
      expect(announcementsFor('mobile')).toBe(1);
    });
  });

  describe('when linkTasks wakes the engine', () => {
    it('wakes it for a link that took a task in, and not for a link between two members', async () => {
      const { workflow, api } = await startedWithApi();
      const second = service.addWorkflowTask(context, 'home', workflow.id, { key: 'second', title: 'Second member' });
      const wake = vi.fn();
      setWorkflowWake(wake);

      service.linkTasks(context, 'home', workflow.id, { blocker: api.id, blocked: second.id });
      expect(wake).not.toHaveBeenCalled();

      const outsider = createTask('home', 'Outside blocker', 'Executing');
      const third = service.addWorkflowTask(context, 'home', workflow.id, { key: 'third', title: 'Third member' });
      wake.mockClear();
      service.linkTasks(context, 'home', workflow.id, { blocker: outsider.id, blocked: third.id });
      expect(wake).toHaveBeenCalled();
    });
  });

  describe('a board with no Done column', () => {
    beforeEach(() => {
      dbOf('mobile').prepare("UPDATE swimlanes SET role = NULL WHERE role = 'done'").run();
    });

    it('refuses a link that would take in its task, naming the missing column', async () => {
      const { workflow, api } = await startedWithApi();
      const outsider = createTask('mobile', 'On a board without Done');

      expect(() => service.linkTasks(context, 'home', workflow.id, { blocker: outsider.id, blocked: api.id }))
        .toThrow(/no To Do or no Done column/);

      expect(tasksOf('mobile').getById(outsider.id)?.workflow_id).toBeNull();
    });

    it('refuses a plan that takes its task in', () => {
      const outsider = createTask('mobile', 'On a board without Done');
      const workflow = service.createWorkflow('home', {});

      expect(() => service.savePlan(context, 'home', workflow.id, {
        tasks: [{ key: 'outside', title: 'Outside', project: 'kangentic-mobile', existingTask: outsider.id }],
        links: [],
      })).toThrow(/no To Do or no Done column/);
    });
  });

  describe('Start re-checking a task the plan takes in', () => {
    it('refuses one whose row is gone, and leaves the workflow a draft', async () => {
      const outsider = createTask('home', 'Taken in, then deleted');
      const workflow = service.createWorkflow('home', {});
      service.savePlan(context, 'home', workflow.id, {
        tasks: [{ key: 'gone', title: 'Taken in, then deleted', existingTask: outsider.id }],
        links: [],
      });
      dbOf('home').prepare('DELETE FROM tasks WHERE id = ?').run(outsider.id);

      await expect(service.startWorkflow(context, 'home', workflow.id)).rejects.toThrow(/is gone/);

      expect(new WorkflowRepository(dbOf('home')).getById(workflow.id)?.state).toBe('draft');
    });
  });

  describe('linking with both ends outside the workflow', () => {
    it('takes both in, each following its board\'s route', async () => {
      const { workflow } = await startedWithApi();
      const blocker = createTask('home', 'Outside blocker', 'Executing');
      const blocked = createTask('home', 'Outside waiter');

      const result = service.linkTasks(context, 'home', workflow.id, { blocker: blocker.id, blocked: blocked.id });

      expect(result.joined.map((task) => task.id).sort()).toEqual([blocker.id, blocked.id].sort());
      for (const task of [blocker, blocked]) {
        expect(tasksOf('home').getById(task.id)).toMatchObject({
          workflow_id: workflow.id,
          route_start_swimlane_id: null,
          route_last_swimlane_id: null,
          skipped_swimlane_ids: [],
        });
      }
    });

    it('writes nothing when the blocker names a task that is not on the board it names', async () => {
      const { workflow } = await startedWithApi();
      const blocked = createTask('home', 'Outside waiter');
      const linksBefore = workflowLinks(workflow.id).length;

      expect(() => service.linkTasks(context, 'home', workflow.id, {
        blocker: '999', blockerProject: 'kangentic-mobile', blocked: blocked.id,
      })).toThrow(/No task "999"/);

      expect(workflowLinks(workflow.id)).toHaveLength(linksBefore);
      expect(tasksOf('home').getById(blocked.id)?.workflow_id).toBeNull();
    });
  });

  describe('a started task that waits for another', () => {
    /** A draft where each started task waits for "Release", which Start creates. */
    function draftWithWaiters(...waiters: Array<{ id: string; title: string; project?: string }>) {
      return service.createWorkflowWithPlan(context, 'home', {}, {
        title: 'CSV import',
        tasks: [
          { key: 'release', title: 'Release' },
          ...waiters.map(({ id, title, project }, index) => ({ key: `w${index}`, title, existingTask: id, ...(project ? { project } : {}) })),
        ],
        links: waiters.map((_waiter, index) => ({ blocker: 'release', blocked: `w${index}` })),
      });
    }
    const stateOf = (workflowId: string) => new WorkflowRepository(dbOf('home')).getById(workflowId)?.state;
    /** What a move to To Do does to the row. */
    const moveRow = async (_context: unknown, input: { taskId: string; targetSwimlaneId: string }, _origin: unknown, projectId: string) => {
      dbOf(projectId).prepare('UPDATE tasks SET swimlane_id = ? WHERE id = ?').run(input.targetSwimlaneId, input.taskId);
    };

    it('counts only a started task that waits for one not finished', () => {
      const waiter = createTask('home', 'Waiter', 'Executing');
      const queued = createTask('home', 'Queued');
      const blocker = createTask('home', 'Blocker', 'Executing');
      const behindDone = createTask('home', 'Behind a finished one', 'Executing');
      const finished = createTask('home', 'Finished', 'Executing');
      const workflow = service.createWorkflowWithPlan(context, 'home', {}, {
        tasks: [waiter, queued, blocker, behindDone, finished].map((task) => ({ key: task.title, title: task.title, existingTask: task.id })),
        links: [
          { blocker: 'Blocker', blocked: 'Waiter' },
          { blocker: 'Blocker', blocked: 'Queued' },
          { blocker: 'Finished', blocked: 'Behind a finished one' },
        ],
      });
      place('home', finished.id, 'Done');

      expect(service.startedWaiters('home', workflow.draft!)).toEqual([
        { projectId: 'home', taskId: waiter.id, displayId: waiter.display_id },
      ]);
      expect(view.readWorkflowDetail(context, 'home', workflow.id).startedWaiters.map((found) => found.taskId)).toEqual([waiter.id]);
    });

    it('refuses a Start that was not told to reset every one, and resets none', async () => {
      const first = createTask('home', 'First', 'Executing');
      const second = createTask('home', 'Second', 'Code Review');
      const workflow = draftWithWaiters(first, second);

      await expect(service.startWorkflow(context, 'home', workflow.id)).rejects.toThrow(
        `Starting "CSV import" resets #${first.display_id}, #${second.display_id}. Start it again to confirm.`,
      );
      await expect(service.startWorkflow(context, 'home', workflow.id, { resetTaskIds: [first.id] })).rejects.toThrow('Start it again to confirm.');

      expect(taskMove.handleTaskMove).not.toHaveBeenCalled();
      expect(stateOf(workflow.id)).toBe('draft');
      expect(tasksOf('home').getById(first.id)?.workflow_id).toBeNull();
    });

    it('moves each to its own board\'s To Do before it joins, then starts', async () => {
      const first = createTask('home', 'First', 'Executing');
      const second = createTask('mobile', 'Second', 'Code Review');
      const workflow = draftWithWaiters(first, { id: second.id, title: second.title, project: 'kangentic-mobile' });
      const membershipAtMove: Array<string | null | undefined> = [];
      taskMove.handleTaskMove.mockImplementation(async (...args: Parameters<typeof moveRow>) => {
        membershipAtMove.push(tasksOf(args[3]).getById(args[1].taskId)?.workflow_id);
        await moveRow(...args);
      });

      await service.startWorkflow(context, 'home', workflow.id, { resetTaskIds: [first.id, second.id] });

      expect(taskMove.handleTaskMove.mock.calls.map(([, input, origin, projectId]) => [input, origin, projectId])).toEqual([
        [{ taskId: first.id, targetSwimlaneId: todoLane('home').id }, 'workflow', 'home'],
        [{ taskId: second.id, targetSwimlaneId: todoLane('mobile').id }, 'workflow', 'mobile'],
      ]);
      expect(membershipAtMove).toEqual([null, null]);
      expect(stateOf(workflow.id)).toBe('running');
      expect(tasksOf('home').getById(first.id)).toMatchObject({ workflow_id: workflow.id, swimlane_id: todoLane('home').id });
      expect(workflowLinks(workflow.id)).toHaveLength(2);
    });

    it('stops at a reset that fails, and names the tasks already reset', async () => {
      const first = createTask('home', 'First', 'Executing');
      const second = createTask('home', 'Second', 'Executing');
      const workflow = draftWithWaiters(first, second);
      taskMove.handleTaskMove.mockImplementationOnce(moveRow).mockRejectedValueOnce(new Error('The disk is full.'));

      await expect(service.startWorkflow(context, 'home', workflow.id, { resetTaskIds: [first.id, second.id] }))
        .rejects.toThrow(`The disk is full. Already reset to To Do: #${first.display_id}.`);

      expect(stateOf(workflow.id)).toBe('draft');
      expect(tasksOf('home').getById(first.id)?.workflow_id).toBeNull();
    });

    it('resets no task when the plan is refused for another reason', async () => {
      const waiter = createTask('home', 'Waiter', 'Executing');
      const gone = createTask('home', 'Gone');
      const workflow = service.createWorkflowWithPlan(context, 'home', {}, {
        tasks: [{ key: 'waiter', title: 'Waiter', existingTask: waiter.id }, { key: 'gone', title: 'Gone', existingTask: gone.id }],
        links: [{ blocker: 'gone', blocked: 'waiter' }],
      });
      dbOf('home').prepare('DELETE FROM tasks WHERE id = ?').run(gone.id);

      await expect(service.startWorkflow(context, 'home', workflow.id, { resetTaskIds: [waiter.id] })).rejects.toThrow(/is gone/);

      expect(taskMove.handleTaskMove).not.toHaveBeenCalled();
    });

    describe('asked for by an agent', () => {
      const ASK = 'Nothing has changed yet. Ask the user.';
      const resolveOwnerApproval = vi.fn();

      function agentContext(): CommandContext {
        harness.runtime = { ...context, boardConfigManager: { getBoardProfiles: () => [] }, sessionManager: { listSessions: () => [] } };
        return {
          projectId: 'home',
          getProjectDb: () => dbOf('home'),
          callerKind: 'agent',
          callerTaskId: null,
          callerSessionId: 'session-terminal',
          readTaskRunningWork: async () => ({ liveAgent: true, worktree: null }),
          resolveOwnerApproval,
        } as unknown as CommandContext;
      }

      it('asks the owner about every reset in one Start, then starts on their yes', async () => {
        const first = createTask('home', 'First', 'Executing');
        const second = createTask('mobile', 'Second', 'Code Review');
        const workflow = draftWithWaiters(first, { id: second.id, title: second.title, project: 'kangentic-mobile' });
        taskMove.handleTaskMove.mockImplementation(moveRow);
        const start = () => handleStartWorkflow({ workflow: workflow.id }, agentContext());

        resolveOwnerApproval.mockResolvedValueOnce({ kind: 'unapproved', reply: ASK });
        expect(await start()).toEqual({ success: false, error: ASK });
        expect(resolveOwnerApproval).toHaveBeenCalledWith('session-terminal', [
          { projectId: 'home', taskId: first.id, displayId: first.display_id },
          { projectId: 'mobile', taskId: second.id, displayId: second.display_id },
        ]);

        resolveOwnerApproval.mockResolvedValueOnce({ kind: 'refused' });
        expect((await start()).error).toContain(`resets running work: #${first.display_id} and #${second.display_id}. Nothing was changed.`);
        expect(taskMove.handleTaskMove).not.toHaveBeenCalled();
        expect(stateOf(workflow.id)).toBe('draft');

        resolveOwnerApproval.mockResolvedValueOnce({ kind: 'approved' });
        const started = await start();
        expect(started.success, started.error).toBe(true);
        expect(stateOf(workflow.id)).toBe('running');
      });

      it('asks the owner before it sends a paused workflow\'s running task back', async () => {
        const { workflow, api } = await startedWithApi();
        place('home', api.id, 'Executing');
        dbOf('home').prepare("UPDATE workflows SET state = 'paused' WHERE id = ?").run(workflow.id);
        taskMove.handleTaskMove.mockImplementation(moveRow);
        const sendBack = () => handleSendWorkflowTaskToTodo({ workflow: workflow.id, task: api.id }, agentContext());

        resolveOwnerApproval.mockResolvedValueOnce({ kind: 'unapproved', reply: ASK });
        expect(await sendBack()).toEqual({ success: false, error: ASK });
        expect(taskMove.handleTaskMove).not.toHaveBeenCalled();

        resolveOwnerApproval.mockResolvedValueOnce({ kind: 'approved' });
        const sent = await sendBack();
        expect(sent.success, sent.error).toBe(true);
        expect(taskMove.handleTaskMove).toHaveBeenCalledTimes(1);
      });
    });

    it('has the view refuse a link into, and a blocker for, a planned task that takes in a started task', () => {
      const inFlight = createTask('home', 'In flight', 'Executing');
      const card = createTask('home', 'A card to wait on');
      const workflow = service.createWorkflow('home', {});
      service.savePlan(context, 'home', workflow.id, {
        tasks: [{ key: 'inflight', title: 'In flight', existingTask: inFlight.id }, { key: 'other', title: 'Other' }],
        links: [],
      });

      expect(() => view.setViewLink(context, 'home', workflow.id, 'other', 'inflight', true)).toThrow('has started');
      expect(() => view.addCardBlocker(context, 'home', workflow.id, 'inflight', 'home', card.id)).toThrow('has started');

      const draft = new WorkflowRepository(dbOf('home')).getById(workflow.id)!.draft!;
      expect(draft.links).toEqual([]);
      expect(draft.tasks.map((task) => task.key)).toEqual(['inflight', 'other']);
    });
  });

  describe('the Workflows view adding a card as a blocker before Start', () => {
    function draftWithOther() {
      const workflow = service.createWorkflow('home', {});
      service.savePlan(context, 'home', workflow.id, { tasks: [{ key: 'other', title: 'Other' }], links: [] });
      return workflow;
    }

    it('refuses the same card twice, a card that is gone, and a plan already at its task limit', () => {
      const card = createTask('home', 'A card to wait on');
      const workflow = draftWithOther();

      view.addCardBlocker(context, 'home', workflow.id, 'other', 'home', card.id);
      expect(() => view.addCardBlocker(context, 'home', workflow.id, 'other', 'home', card.id)).toThrow(/already in this plan/);
      expect(() => view.addCardBlocker(context, 'home', workflow.id, 'other', 'home', 'no-such-task'))
        .toThrow('That task is no longer on its board.');

      const full = service.createWorkflowWithPlan(context, 'home', {}, {
        tasks: Array.from({ length: MAX_WORKFLOW_TASKS }, (_unused, index) => ({ key: `t${index}`, title: `Task ${index}` })),
        links: [],
      });
      const another = createTask('home', 'One too many');
      expect(() => view.addCardBlocker(context, 'home', full.id, 't0', 'home', another.id)).toThrow(/at most/);
      expect(new WorkflowRepository(dbOf('home')).getById(full.id)?.draft?.tasks).toHaveLength(MAX_WORKFLOW_TASKS);
    });

    it('carries the card\'s own plan approval into the plan as Start would store it', () => {
      // The seeded Planning column is Manual: Automatic is an override that is stored, Manual is the column's own value.
      const automatic = createTask('home', 'Approves its own plan');
      const manual = createTask('home', 'Follows the column');
      dbOf('home').prepare('UPDATE tasks SET plan_approval = ? WHERE id = ?').run('automatic', automatic.id);
      dbOf('home').prepare('UPDATE tasks SET plan_approval = ? WHERE id = ?').run('manual', manual.id);
      const workflow = draftWithOther();

      view.addCardBlocker(context, 'home', workflow.id, 'other', 'home', automatic.id);
      view.addCardBlocker(context, 'home', workflow.id, 'other', 'home', manual.id);

      const planned = new WorkflowRepository(dbOf('home')).getById(workflow.id)!.draft!.tasks;
      const approvalOf = (taskId: string) => planned.find((task) => task.existing_task_id === taskId)!.plan_approval;
      expect(approvalOf(automatic.id)).toBe('automatic');
      expect(approvalOf(manual.id)).toBeNull();
    });
  });
});
