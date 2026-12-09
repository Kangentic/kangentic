/**
 * The workflow engine's pure parts: a task's route, the start and completion
 * plan, the loop check, and the move lock. No database, no Electron.
 */
import { describe, it, expect } from 'vitest';
import {
  nextOnRoute,
  routeCandidates,
  routeColumns,
  startColumn,
  type RouteColumn,
  type RouteFields,
} from '../../src/shared/workflows/workflow-route';
import {
  blockersDone,
  inFlightKey,
  isComplete,
  planPass,
  reopenResume,
  readyTasks,
  wouldCreateCycle,
  type CoreTask,
  type CoreWorkflow,
} from '../../src/main/workflows/engine/workflow-engine-core';
import { workflowMoveRefusal, workflowMoveRefusalMessage, type WorkflowMoveCheck } from '../../src/shared/workflows/workflow-lock';
import { englishText } from '../../src/shared/i18n/english';
import { translateText } from '../../src/renderer/i18n/translate';

function column(id: string, position: number, role: RouteColumn['role'] = null, extra: Partial<RouteColumn> = {}): RouteColumn {
  return { id, position, role, is_archived: false, is_ghost: false, ...extra };
}

// To Do, Planning, Executing, Code Review, Testing, Done
const BOARD: RouteColumn[] = [
  column('todo', 0, 'todo'),
  column('planning', 1),
  column('executing', 2),
  column('review', 3),
  column('testing', 4),
  column('done', 5, 'done'),
];

const OPEN_ROUTE: RouteFields = { route_start_swimlane_id: null, route_last_swimlane_id: null, skipped_swimlane_ids: [] };

describe('a task route', () => {
  it('defaults to every column between To Do and Done', () => {
    expect(routeColumns(BOARD, OPEN_ROUTE).map((entry) => entry.id)).toEqual(['planning', 'executing', 'review', 'testing']);
  });

  it('leaves out archived and ghost columns', () => {
    const board = [...BOARD, column('ghost', 6, null, { is_ghost: true }), column('old', 7, null, { is_archived: true })];
    expect(routeCandidates(board).map((entry) => entry.id)).toEqual(['planning', 'executing', 'review', 'testing']);
  });

  it('starts, ends and skips where the task says', () => {
    const route: RouteFields = { route_start_swimlane_id: 'executing', route_last_swimlane_id: 'review', skipped_swimlane_ids: [] };
    expect(routeColumns(BOARD, route).map((entry) => entry.id)).toEqual(['executing', 'review']);
    const skipping: RouteFields = { ...OPEN_ROUTE, skipped_swimlane_ids: ['planning', 'review'] };
    expect(routeColumns(BOARD, skipping).map((entry) => entry.id)).toEqual(['executing', 'testing']);
  });

  it('falls back to the open end when a named start or last column is gone', () => {
    const route: RouteFields = { route_start_swimlane_id: 'deleted', route_last_swimlane_id: 'also-deleted', skipped_swimlane_ids: [] };
    expect(routeColumns(BOARD, route).map((entry) => entry.id)).toEqual(['planning', 'executing', 'review', 'testing']);
  });

  it('includes a column added inside the range later, by default', () => {
    const grown = [...BOARD, column('security', 3.5)];
    expect(routeColumns(grown, OPEN_ROUTE).map((entry) => entry.id)).toContain('security');
  });

  it('starts in the first route column, from To Do', () => {
    const skipping: RouteFields = { ...OPEN_ROUTE, skipped_swimlane_ids: ['planning'] };
    expect(startColumn(BOARD, skipping)?.id).toBe('executing');
    expect(nextOnRoute(BOARD, skipping, 'todo')?.id).toBe('executing');
  });

  it('moves on to the next route column, and to Done after the last', () => {
    const route: RouteFields = { ...OPEN_ROUTE, route_last_swimlane_id: 'review' };
    expect(nextOnRoute(BOARD, route, 'executing')?.id).toBe('review');
    expect(nextOnRoute(BOARD, route, 'review')?.id).toBe('done');
  });

  it('continues from a skipped column a task was moved into', () => {
    const skipping: RouteFields = { ...OPEN_ROUTE, skipped_swimlane_ids: ['review'] };
    expect(nextOnRoute(BOARD, skipping, 'review')?.id).toBe('testing');
  });

  it('starts an empty route in Done, and has nothing after Done', () => {
    const empty: RouteFields = { route_start_swimlane_id: 'testing', route_last_swimlane_id: 'planning', skipped_swimlane_ids: [] };
    expect(startColumn(BOARD, empty)?.id).toBe('done');
    expect(nextOnRoute(BOARD, OPEN_ROUTE, 'done')).toBeNull();
  });
});

function coreTask(taskId: string, place: CoreTask['place'], extra: Partial<CoreTask> = {}): CoreTask {
  return {
    projectId: 'home',
    taskId,
    displayId: Number(taskId.replace(/\D/g, '')) || 1,
    place,
    todoPosition: 0,
    startColumnId: 'executing',
    startTakesSlot: true,
    archivedAt: place === 'done' ? '2026-10-03T00:00:00.000Z' : null,
    ...extra,
  };
}

function link(blocker: string, blocked: string) {
  return { blockerProjectId: 'home', blockerTaskId: blocker, blockedProjectId: 'home', blockedTaskId: blocked };
}

function workflow(tasks: CoreTask[], links = [] as ReturnType<typeof link>[], extra: Partial<CoreWorkflow> = {}): CoreWorkflow {
  return { workflowId: 'w1', homeProjectId: 'home', state: 'running', startedAt: '2026-10-04T00:00:00.000Z', tasks, links, goneLinks: [], reopenedTasks: null, ...extra };
}

describe('the start and completion plan', () => {
  it('starts a task only when every blocker is in Done', () => {
    const plan = workflow(
      [coreTask('t1', 'done'), coreTask('t2', 'working'), coreTask('t3', 'todo'), coreTask('t4', 'todo')],
      [link('t1', 't3'), link('t1', 't4'), link('t2', 't4')],
    );
    expect(readyTasks(plan).map((task) => task.taskId)).toEqual(['t3']);
  });

  it('never counts a blocker missing from the snapshot as done', () => {
    // What is left missing in `links` is a blocker the host could not read: its
    // project's database may be failing to open for a moment.
    const plan = workflow([coreTask('t2', 'todo')], [link('unread', 't2')]);
    expect(blockersDone(plan, plan.tasks[0])).toBe(false);
    expect(readyTasks(plan)).toEqual([]);
    expect(planPass([plan], 4, new Set())).toEqual([]);
  });

  it('drops a link whose end is provably gone, and starts its task in the same pass', () => {
    const plan = workflow([coreTask('t2', 'todo')], [], { goneLinks: [link('deleted', 't2')] });
    expect(planPass([plan], 1, new Set())).toEqual([
      { kind: 'drop-links', workflowId: 'w1', homeProjectId: 'home', links: [link('deleted', 't2')] },
      { kind: 'start', workflowId: 'w1', homeProjectId: 'home', projectId: 'home', taskId: 't2', toSwimlaneId: 'executing', takesSlot: true },
    ]);
  });

  it('starts no more into a limited column than it has room for, leaving the rest in To Do', () => {
    const plan = workflow([coreTask('t1', 'todo'), coreTask('t2', 'todo', { todoPosition: 1 })], []);
    const started = planPass([plan], 4, new Set(), () => 1).filter((intent) => intent.kind === 'start');
    expect(started.map((intent) => intent.kind === 'start' ? intent.taskId : null)).toEqual(['t1']);
  });

  it('starts nothing into a full column, and spends no slot on it', () => {
    const plan = workflow([coreTask('t1', 'todo'), coreTask('t2', 'todo', { todoPosition: 1, startColumnId: 'testing' })], []);
    const started = planPass([plan], 1, new Set(), (_projectId, column) => (column === 'executing' ? 0 : 1));
    expect(started.map((intent) => intent.kind === 'start' ? intent.taskId : null)).toEqual(['t2']);
  });

  it('asks no column about a start that takes no agent slot', () => {
    const plan = workflow([coreTask('t1', 'todo', { startTakesSlot: false })], []);
    expect(planPass([plan], 0, new Set(), () => 0).map((intent) => intent.kind)).toEqual(['start']);
  });

  it('drops gone links of a paused workflow too, and starts nothing there', () => {
    const plan = workflow([coreTask('t2', 'todo')], [], { state: 'paused', goneLinks: [link('deleted', 't2')] });
    expect(planPass([plan], 1, new Set()).map((intent) => intent.kind)).toEqual(['drop-links']);
  });

  it('keeps a task waiting on a live blocker after its gone link is dropped', () => {
    const plan = workflow(
      [coreTask('t1', 'working'), coreTask('t2', 'todo')],
      [link('t1', 't2')],
      { goneLinks: [link('deleted', 't2')] },
    );
    expect(planPass([plan], 4, new Set()).map((intent) => intent.kind)).toEqual(['drop-links']);
  });

  it('starts in To Do order, up to the free slots', () => {
    const plan = workflow([
      coreTask('t1', 'todo', { todoPosition: 2 }),
      coreTask('t2', 'todo', { todoPosition: 0 }),
      coreTask('t3', 'todo', { todoPosition: 1 }),
    ]);
    const intents = planPass([plan], 2, new Set());
    expect(intents.map((intent) => intent.kind === 'start' ? intent.taskId : intent.kind)).toEqual(['t2', 't3']);
  });

  it('lets a start into a column that runs no agent take no slot', () => {
    const plan = workflow([
      coreTask('t1', 'todo', { todoPosition: 0 }),
      coreTask('t2', 'todo', { todoPosition: 1, startTakesSlot: false }),
    ]);
    const intents = planPass([plan], 0, new Set());
    expect(intents.map((intent) => intent.kind === 'start' ? intent.taskId : intent.kind)).toEqual(['t2']);
  });

  it('says on each start whether it spends an agent slot, so the host can hold one back while it is in flight', () => {
    const plan = workflow([
      coreTask('t1', 'todo', { todoPosition: 0 }),
      coreTask('t2', 'todo', { todoPosition: 1, startTakesSlot: false, startColumnId: 'testing' }),
    ]);
    expect(planPass([plan], 4, new Set())).toEqual([
      { kind: 'start', workflowId: 'w1', homeProjectId: 'home', projectId: 'home', taskId: 't1', toSwimlaneId: 'executing', takesSlot: true },
      { kind: 'start', workflowId: 'w1', homeProjectId: 'home', projectId: 'home', taskId: 't2', toSwimlaneId: 'testing', takesSlot: false },
    ]);
  });

  it('does not issue a start already in flight', () => {
    const plan = workflow([coreTask('t1', 'todo')]);
    expect(planPass([plan], 4, new Set([inFlightKey('home', 't1')]))).toEqual([]);
  });

  it('starts nothing in a paused workflow, and completes one whose tasks are all done', () => {
    const paused = workflow([coreTask('t1', 'todo')], [], { state: 'paused' });
    expect(planPass([paused], 4, new Set())).toEqual([]);
    const finished = workflow([coreTask('t1', 'done'), coreTask('t2', 'done')], [], { state: 'paused' });
    expect(planPass([finished], 4, new Set())).toEqual([{ kind: 'complete', workflowId: 'w1', homeProjectId: 'home' }]);
  });

  it('never calls an empty workflow complete', () => {
    expect(isComplete(workflow([]))).toBe(false);
  });

  it('serves the workflow started first when slots are short', () => {
    const later = workflow([coreTask('late', 'todo')], [], { workflowId: 'w2', startedAt: '2026-10-04T02:00:00.000Z' });
    const earlier = workflow([coreTask('early', 'todo')], [], { workflowId: 'w1', startedAt: '2026-10-04T01:00:00.000Z' });
    const intents = planPass([later, earlier], 1, new Set());
    expect(intents).toHaveLength(1);
    expect(intents[0]).toMatchObject({ kind: 'start', taskId: 'early' });
  });
});

describe('resuming after a reopen', () => {
  const REOPENED_AT = '2026-10-05T00:00:00.000Z';
  const BEFORE = '2026-10-04T12:00:00.000Z';
  const AFTER = '2026-10-05T00:00:01.000Z';
  const reopened = (...taskIds: string[]) => taskIds.map((taskId) => ({ taskId, reopenedAt: REOPENED_AT }));
  const paused = (tasks: CoreTask[], reopenedTasks: CoreWorkflow['reopenedTasks']) =>
    workflow(tasks, [], { state: 'paused', reopenedTasks });
  const resume = (taskIds: string[], waitedOn: CoreWorkflow['reopenedTasks']) =>
    ({ kind: 'resume-reopened', workflowId: 'w1', homeProjectId: 'home', taskIds, waitedOn });

  it('resumes once every listed task entered Done after it was reopened, carrying the wait it read', () => {
    const plan = paused(
      [coreTask('t1', 'done', { archivedAt: AFTER }), coreTask('t2', 'done', { archivedAt: AFTER }), coreTask('t3', 'working')],
      reopened('t1', 't2'),
    );
    expect(reopenResume(plan)).toEqual(resume(['t1', 't2'], reopened('t1', 't2')));
    expect(planPass([plan], 4, new Set())).toEqual([resume(['t1', 't2'], reopened('t1', 't2'))]);
  });

  it('waits while one listed task is still out of Done', () => {
    const plan = paused(
      [coreTask('t1', 'done', { archivedAt: AFTER }), coreTask('t2', 'working'), coreTask('t3', 'working')],
      reopened('t1', 't2'),
    );
    expect(reopenResume(plan)).toBeNull();
    expect(planPass([plan], 4, new Set())).toEqual([]);
  });

  it('does not resume for a listed task still in Done from before the reopen: the pause came before the move committed', () => {
    for (const archivedAt of [BEFORE, REOPENED_AT]) {
      const plan = paused([coreTask('t1', 'done', { archivedAt }), coreTask('t2', 'working')], reopened('t1'));
      expect(reopenResume(plan)).toBeNull();
    }
  });

  it('holds while a listed task sits in To Do', () => {
    const plan = paused([coreTask('t1', 'todo'), coreTask('t2', 'working')], reopened('t1'));
    expect(reopenResume(plan)).toBeNull();
  });

  it('never resumes a pause by hand, or a workflow that runs', () => {
    const tasks = [coreTask('t1', 'done', { archivedAt: AFTER }), coreTask('t2', 'working')];
    expect(reopenResume(paused(tasks, null))).toBeNull();
    expect(reopenResume(paused(tasks, []))).toBeNull();
    expect(reopenResume(workflow(tasks, [], { state: 'running', reopenedTasks: reopened('t1') }))).toBeNull();
  });

  it('lets completion win over a resume', () => {
    const plan = paused(
      [coreTask('t1', 'done', { archivedAt: AFTER }), coreTask('t2', 'done', { archivedAt: AFTER })],
      reopened('t1'),
    );
    expect(planPass([plan], 4, new Set())).toEqual([{ kind: 'complete', workflowId: 'w1', homeProjectId: 'home' }]);
  });

  it('plans a resume with no task ids when every listed task is gone, so the host only forgets the wait', () => {
    const plan = paused([coreTask('t2', 'working')], reopened('t1'));
    expect(reopenResume(plan)).toEqual(resume([], reopened('t1')));
  });

  it('starts nothing while paused, even when a resume is planned', () => {
    const plan = paused(
      [coreTask('t1', 'done', { archivedAt: AFTER }), coreTask('t2', 'todo')],
      reopened('t1'),
    );
    expect(planPass([plan], 4, new Set())).toEqual([resume(['t1'], plan.reopenedTasks)]);
  });
});

describe('the loop check', () => {
  const links = [
    { blockerTaskId: 'a', blockedTaskId: 'b' },
    { blockerTaskId: 'b', blockedTaskId: 'c' },
  ];

  it('refuses a link that would close a loop, or link a task to itself', () => {
    expect(wouldCreateCycle(links, 'c', 'a')).toBe(true);
    expect(wouldCreateCycle(links, 'a', 'a')).toBe(true);
  });

  it('allows a link that adds no loop', () => {
    expect(wouldCreateCycle(links, 'a', 'c')).toBe(false);
    expect(wouldCreateCycle(links, 'd', 'a')).toBe(false);
  });
});

describe('the move lock', () => {
  function check(extra: Partial<WorkflowMoveCheck>): WorkflowMoveCheck {
    return {
      displayId: 414,
      workflowTitle: 'Usage budgets',
      workflowState: 'running',
      origin: 'renderer',
      fromSwimlaneId: 'executing',
      fromRole: null,
      toSwimlaneId: 'review',
      toRole: null,
      moverIsTaskAgent: false,
      taskStopped: false,
      ...extra,
    };
  }

  const LOCKED = '#414 is locked while Usage budgets runs.';
  const PAUSE_TO_MOVE = 'Pause the workflow to move tasks.';
  const SEND_BACK = '#414 is in Usage budgets. To send it back to To Do and keep its links, pause the workflow and call kangentic_send_workflow_task_to_todo.';

  it('refuses a drag of a running workflow task, telling the person to pause the workflow', () => {
    expect(workflowMoveRefusal(check({}))).toBe(PAUSE_TO_MOVE);
  });

  it('lets a person take a running workflow task out of Done, and refuses a card taken from any other column', () => {
    for (const origin of ['renderer', 'mobile'] as const) {
      expect(workflowMoveRefusal(check({ origin, fromSwimlaneId: 'done', fromRole: 'done' }))).toBeNull();
      expect(workflowMoveRefusal(check({ origin, fromSwimlaneId: 'planning', fromRole: null }))).toBe(PAUSE_TO_MOVE);
    }
  });

  it('refuses Done to To Do while the workflow runs: a reopen goes to a working column', () => {
    expect(workflowMoveRefusal(check({ fromSwimlaneId: 'done', fromRole: 'done', toSwimlaneId: 'todo', toRole: 'todo' }))).toBe(PAUSE_TO_MOVE);
  });

  it('lets a person move a paused workflow task to To Do, and out of Done', () => {
    expect(workflowMoveRefusal(check({ workflowState: 'paused', toSwimlaneId: 'todo', toRole: 'todo' }))).toBeNull();
    expect(workflowMoveRefusal(check({ workflowState: 'paused', origin: 'mobile', toSwimlaneId: 'todo', toRole: 'todo' }))).toBeNull();
    expect(workflowMoveRefusal(check({ workflowState: 'paused', fromSwimlaneId: 'done', fromRole: 'done' }))).toBeNull();
  });

  it('still refuses an agent taking a task out of Done while the workflow runs', () => {
    expect(workflowMoveRefusal(check({ origin: 'agent', fromSwimlaneId: 'done', fromRole: 'done' }))).toBe(LOCKED);
    expect(workflowMoveRefusal(check({ origin: 'agent', fromSwimlaneId: 'done', fromRole: 'done', toSwimlaneId: 'todo', toRole: 'todo' }))).toBe(SEND_BACK);
  });

  it('lets the workflow, its automations, plan exit and the task\'s own agent move it', () => {
    expect(workflowMoveRefusal(check({ origin: 'workflow' }))).toBeNull();
    expect(workflowMoveRefusal(check({ origin: 'automation' }))).toBeNull();
    expect(workflowMoveRefusal(check({ origin: 'auto-move' }))).toBeNull();
    expect(workflowMoveRefusal(check({ origin: 'agent', moverIsTaskAgent: true }))).toBeNull();
  });

  it('refuses another agent and the phone while it runs', () => {
    expect(workflowMoveRefusal(check({ origin: 'agent' }))).not.toBeNull();
    expect(workflowMoveRefusal(check({ origin: 'mobile' }))).not.toBeNull();
  });

  describe('a stopped card, which is the owner\'s to move', () => {
    it.each(['renderer', 'mobile'] as const)('lets a person (%s) move it to any column, a column its route skips included', (origin) => {
      for (const toSwimlaneId of ['review', 'testing', 'merge']) {
        expect(workflowMoveRefusal(check({ origin, toSwimlaneId, taskStopped: false }))).toBe(PAUSE_TO_MOVE);
        expect(workflowMoveRefusal(check({ origin, toSwimlaneId, taskStopped: true }))).toBeNull();
      }
    });

    it('lets a person move it to Done', () => {
      const toDone = { toSwimlaneId: 'done', toRole: 'done' as const };
      expect(workflowMoveRefusal(check({ ...toDone, taskStopped: false }))).toBe(PAUSE_TO_MOVE);
      expect(workflowMoveRefusal(check({ ...toDone, taskStopped: true }))).toBeNull();
    });

    it('still refuses To Do, with the sentence that says to pause the workflow', () => {
      expect(workflowMoveRefusal(check({ toSwimlaneId: 'todo', toRole: 'todo', taskStopped: true }))).toBe(PAUSE_TO_MOVE);
    });

    it('still refuses another task\'s agent: only a person may take a stopped card', () => {
      expect(workflowMoveRefusal(check({ origin: 'agent', taskStopped: true }))).toBe(LOCKED);
    });

    it('reads the same for a paused workflow, whose cards a person moves anyway', () => {
      expect(workflowMoveRefusal(check({ workflowState: 'paused', taskStopped: true }))).toBeNull();
    });
  });

  it('lets a paused workflow\'s cards move by hand, To Do included', () => {
    expect(workflowMoveRefusal(check({ workflowState: 'paused' }))).toBeNull();
    expect(workflowMoveRefusal(check({ workflowState: 'paused', origin: 'mobile' }))).toBeNull();
    expect(workflowMoveRefusal(check({ workflowState: 'paused', toSwimlaneId: 'todo', toRole: 'todo' }))).toBeNull();
  });

  it('refuses the paused workflow\'s own move, a step move or a start that raced the Pause', () => {
    expect(workflowMoveRefusal(check({ workflowState: 'paused', origin: 'workflow' })))
      .toBe('#414 is in Usage budgets, which is paused. Resume it to move its tasks.');
  });

  it('lets a card a person works while paused move as any card does: its automations, plan exit and its own agent', () => {
    // Decided 2026-10-27 (#925): a card a person touches during a pause is an
    // ordinary card, and may run on through its board.
    expect(workflowMoveRefusal(check({ workflowState: 'paused', origin: 'automation' }))).toBeNull();
    expect(workflowMoveRefusal(check({ workflowState: 'paused', origin: 'auto-move' }))).toBeNull();
    expect(workflowMoveRefusal(check({ workflowState: 'paused', origin: 'agent', moverIsTaskAgent: true }))).toBeNull();
  });

  it('refuses another task\'s agent while paused', () => {
    expect(workflowMoveRefusal(check({ workflowState: 'paused', origin: 'agent' })))
      .toBe('#414 is in Usage budgets, which is paused. Resume it to move its tasks.');
  });

  it('refuses To Do even for the task\'s own agent', () => {
    expect(workflowMoveRefusal(check({ origin: 'agent', moverIsTaskAgent: true, toSwimlaneId: 'todo', toRole: 'todo' }))).not.toBeNull();
  });

  it('says pause-to-move for a person moving a running card to To Do, and the send-back sentence to an agent', () => {
    const toDo = { toSwimlaneId: 'todo', toRole: 'todo' as const };
    expect(workflowMoveRefusal(check(toDo))).toBe(PAUSE_TO_MOVE);
    expect(workflowMoveRefusal(check({ ...toDo, origin: 'mobile' }))).toBe(PAUSE_TO_MOVE);
    expect(workflowMoveRefusal(check({ ...toDo, origin: 'agent', moverIsTaskAgent: true }))).toBe(SEND_BACK);
    expect(workflowMoveRefusal(check({ ...toDo, origin: 'workflow' }))).toBe(SEND_BACK);
  });

  it('never refuses a reorder, or a task in a finished workflow', () => {
    expect(workflowMoveRefusal(check({ toSwimlaneId: 'executing' }))).toBeNull();
    expect(workflowMoveRefusal(check({ workflowState: 'done' }))).toBeNull();
  });

  describe('as a message, for the board to show in the session language', () => {
    const TO_DO_NEEDS_REMOVE = SEND_BACK;
    const PAUSED_FOR_AGENTS = '#414 is in Usage budgets, which is paused. Resume it to move its tasks.';
    const toDo = { toSwimlaneId: 'todo', toRole: 'todo' as const };

    // The sentences are typed out, not read back from `WORKFLOW_REFUSALS`, so a change to
    // one of them fails here. The rows cover every refusing branch of
    // `workflowMoveRefusalMessage`.
    const REFUSING: Array<[string, Partial<WorkflowMoveCheck>, string]> = [
      ['a person dragging a running workflow task', {}, PAUSE_TO_MOVE],
      ['the phone moving a running workflow task', { origin: 'mobile' }, PAUSE_TO_MOVE],
      ['another agent moving a running workflow task', { origin: 'agent' }, LOCKED],
      ['a person moving a running workflow task to To Do', toDo, PAUSE_TO_MOVE],
      ['the phone moving a running workflow task to To Do', { ...toDo, origin: 'mobile' }, PAUSE_TO_MOVE],
      ['a person moving a done task of a running workflow to To Do', { ...toDo, fromSwimlaneId: 'done', fromRole: 'done' }, PAUSE_TO_MOVE],
      ['an agent moving a running workflow task to To Do', { ...toDo, origin: 'agent' }, TO_DO_NEEDS_REMOVE],
      ['the task\'s own agent moving a running workflow task to To Do', { ...toDo, origin: 'agent', moverIsTaskAgent: true }, TO_DO_NEEDS_REMOVE],
      ['the workflow moving a task to To Do', { ...toDo, origin: 'workflow' }, TO_DO_NEEDS_REMOVE],
      ['another agent moving a paused workflow task', { workflowState: 'paused', origin: 'agent' }, PAUSED_FOR_AGENTS],
    ];

    const ALLOWED: Array<[string, Partial<WorkflowMoveCheck>]> = [
      ['a reorder within one column', { toSwimlaneId: 'executing' }],
      ['a draft workflow', { workflowState: 'draft' }],
      ['a finished workflow', { workflowState: 'done' }],
      ['the workflow itself', { origin: 'workflow' }],
      ['an automation', { origin: 'automation' }],
      ['an auto-move', { origin: 'auto-move' }],
      ['the task\'s own agent', { origin: 'agent', moverIsTaskAgent: true }],
      ['a person moving a paused workflow task by hand', { workflowState: 'paused' }],
      ['the phone moving a paused workflow task by hand', { workflowState: 'paused', origin: 'mobile' }],
      ['a person moving a paused workflow task to To Do', { workflowState: 'paused', toSwimlaneId: 'todo', toRole: 'todo' }],
      ['a person reopening a done task of a running workflow', { fromSwimlaneId: 'done', fromRole: 'done' }],
      ['a person moving a stopped card to any other column', { taskStopped: true }],
      ['the phone moving a stopped card to any other column', { taskStopped: true, origin: 'mobile' }],
    ];

    it.each(REFUSING)('%s is refused with its sentence', (_name, extra, expected) => {
      const message = workflowMoveRefusalMessage(check(extra));
      expect(message).not.toBeNull();
      // The message resolves to the sentence in English, and in an English session on the board...
      expect(englishText(message ?? '')).toBe(expected);
      expect(translateText(message ?? '')).toBe(expected);
      // ...and the thrown form is that same English.
      expect(workflowMoveRefusal(check(extra))).toBe(expected);
    });

    it.each(ALLOWED)('is null for %s', (_name, extra) => {
      expect(workflowMoveRefusalMessage(check(extra))).toBeNull();
      expect(workflowMoveRefusal(check(extra))).toBeNull();
    });
  });
});
