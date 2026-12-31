/**
 * The moves a workflow makes by itself for a task on a second board (#1075):
 * the step at a turn end and the engine's start. Real SQLite with two boards
 * whose columns have the same names, so a move that forgets the board lands on
 * the home board's column and the user's task leaves the board it was on.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import type { IpcContext } from '../../src/main/ipc/ipc-context';
import type { TurnEndedPayload } from '../../src/main/pty/session-manager';

interface MoveInput {
  taskId: string;
  targetSwimlaneId: string;
}

const harness = vi.hoisted(() => ({
  db: null as unknown,
  handleTaskMove: vi.fn(),
  checkAutomationConditions: vi.fn(),
}));

vi.mock('../../src/main/db/database', () => ({
  getProjectDb: () => harness.db,
  getExistingProjectDb: () => harness.db,
  getOpenProjectDb: () => harness.db,
  peekProjectDb: () => null,
}));
vi.mock('../../src/main/ipc/handlers/task-move', () => ({ handleTaskMove: harness.handleTaskMove }));
vi.mock('../../src/main/ipc/helpers/agent-spawn', () => ({ conditionCheckDeps: () => ({}) }));
vi.mock('../../src/main/automations/condition-check/condition-check', () => ({
  checkAutomationConditions: harness.checkAutomationConditions,
}));
vi.mock('../../src/main/git/fetch-throttle', () => ({ forgetRecentFetches: vi.fn() }));
vi.mock('../../src/main/ipc/helpers/task-git', () => ({
  BranchCheckoutBlockedError: class BranchCheckoutBlockedError extends Error {},
  notifySpawnBlocked: vi.fn(),
}));
vi.mock('../../src/main/workflows/workflow-agent', () => ({ endWorkflowAgent: vi.fn(async () => undefined) }));
vi.mock('../../src/main/workflows/workflow-complete', () => ({ announceWorkflowComplete: vi.fn() }));
vi.mock('../../src/main/workflows/workflow-changed', () => ({
  notifyWorkflowChanged: vi.fn(),
  setWorkflowChangedWindow: vi.fn(),
}));
vi.mock('../../src/main/workflows/workflow-runtime', () => ({ setWorkflowRuntimeContext: vi.fn() }));
vi.mock('../../src/main/workflows/workflow-recovery', () => ({ announceWorkflowStall: vi.fn() }));
vi.mock('../../src/main/workflows/workflow-reopen', () => ({ resumeAfterReopen: vi.fn(), forgetReopenWait: vi.fn() }));

const { TaskRepository } = await import('../../src/main/db/repositories/task-repository');
const { WorkflowRepository } = await import('../../src/main/db/repositories/workflow-repository');
const { runWorkflowStep, WORKFLOW_STEP_CHECK_ID } = await import('../../src/main/workflows/workflow-step');
const { registerWorkflowEngine, getWorkflowEngine } = await import('../../src/main/workflows/workflow-engine-host');
const { setHomeLinkRemover } = await import('../../src/main/db/repositories/workflow-home-links');
const { setWorkflowWake } = await import('../../src/main/workflows/workflow-wake');

import { openTwoBoards, type TwoBoards } from './helpers/two-boards';

const PROJECT_ID = 'shop';
const SESSION_ID = 'session-1';

describe('a workflow moving a task on a second board', () => {
  let shop: TwoBoards;
  let workflowId: string;

  const tasks = () => new TaskRepository(shop.db);

  /** A task of the running workflow, in a column of the second board. */
  function workflowTask(column: string): string {
    return tasks().create({
      title: 'Fix it',
      description: '',
      swimlane_id: shop.column('other', column).id,
      workflow: {
        workflow_id: workflowId,
        workflow_project_id: PROJECT_ID,
        route_start_swimlane_id: null,
        route_last_swimlane_id: null,
        skipped_swimlane_ids: [],
        canvas_x: null,
        canvas_y: null,
      },
    }).id;
  }

  const putIn = (taskId: string, swimlaneId: string): void => {
    shop.db.prepare('UPDATE tasks SET swimlane_id = ? WHERE id = ?').run(swimlaneId, taskId);
  };
  /** The columns each asked move aimed at, for one task. */
  const targetsOf = (taskId: string): string[] => harness.handleTaskMove.mock.calls
    .map(([, input]) => input as MoveInput)
    .filter((input) => input.taskId === taskId)
    .map((input) => input.targetSwimlaneId);

  beforeEach(() => {
    shop = openTwoBoards();
    harness.db = shop.db;
    const workflows = new WorkflowRepository(shop.db);
    workflowId = workflows.create({ title: 'Fixes' }).id;
    workflows.markStarted(workflowId);
    harness.handleTaskMove.mockReset();
    harness.handleTaskMove.mockImplementation(async (_context: unknown, input: MoveInput) => {
      putIn(input.taskId, input.targetSwimlaneId);
    });
  });

  afterEach(() => {
    shop.db.close();
  });

  describe('at a turn end', () => {
    const context = {
      projectRepo: { getById: () => ({ id: PROJECT_ID, path: '/mock/shop' }) },
      sessionManager: {
        isLatestTurn: () => true,
        getActivityCache: () => ({ [SESSION_ID]: 'idle' }),
        isTurnHeldByBackgroundWork: () => false,
        getHeldBackgroundShellIds: () => [],
      },
    } as unknown as IpcContext;

    beforeEach(() => {
      harness.checkAutomationConditions.mockReset();
      harness.checkAutomationConditions.mockResolvedValue({
        ok: true,
        answers: new Map([[WORKFLOW_STEP_CHECK_ID, { met: true, reason: 'Done.' }]]),
      });
    });

    it.each([
      { path: 'a step the check passes', reply: 'All done.', releaseHeldMove: undefined, target: 'Code Review' },
      { path: 'a held move released', reply: 'All done.', releaseHeldMove: 'step' as const, target: 'Code Review' },
      { path: 'a no-change line', reply: 'No changes needed: it already works.', releaseHeldMove: undefined, target: 'Done' },
    ])('moves it on its own board after $path', async ({ reply, releaseHeldMove, target }) => {
      const taskId = await runStepInExecuting(reply, releaseHeldMove);
      expect(targetsOf(taskId)).toEqual([shop.column('other', target).id]);
    });

    it('asks the check about its own board\'s route only', async () => {
      shop.swimlanes.update({ id: shop.column('home', 'Planning').id, name: 'Home only' });
      await runStepInExecuting('All done.');
      const asked = harness.checkAutomationConditions.mock.calls[0][1] as { rows: Array<{ condition: string }> };
      expect(asked.rows[0].condition).toContain('Executing (this step)');
      expect(asked.rows[0].condition).not.toContain('Home only');
    });

    /** A turn end of a task in the second board's Executing column. */
    async function runStepInExecuting(reply: string, releaseHeldMove?: 'step'): Promise<string> {
      const taskId = workflowTask('Executing');
      shop.db.prepare('UPDATE tasks SET session_id = ? WHERE id = ?').run(SESSION_ID, taskId);
      const payload: TurnEndedPayload = {
        sessionId: SESSION_ID,
        taskId,
        projectId: PROJECT_ID,
        agentSessionId: 'agent-session-1',
        isolatedSwimlaneId: null,
        turnStartedAt: null,
        workSerial: 1,
        transcriptAnchor: null,
      };

      await runWorkflowStep(context, {
        payload,
        columnId: shop.column('other', 'Executing').id,
        signal: new AbortController().signal,
        readAgentReply: async () => reply,
        releaseHeldMove,
      });
      return taskId;
    }
  });

  describe('starting a task from To Do', () => {
    beforeEach(() => {
      vi.useFakeTimers();
    });

    afterEach(() => {
      getWorkflowEngine()?.dispose();
      setHomeLinkRemover(null);
      setWorkflowWake(null);
      vi.useRealTimers();
    });

    /** Register the engine and let its boot wake's pass run. */
    async function runEngine(): Promise<void> {
      const project = { id: PROJECT_ID, name: 'storefront', path: '/mock/shop' };
      registerWorkflowEngine({
        projectRepo: { listHidden: () => [], list: () => [project], getById: () => project },
        sessionManager: Object.assign(new EventEmitter(), { getFreeAgentSlots: () => 10 }),
        boardEvents: { onBoardChanged: vi.fn() },
        mainWindow: { isDestroyed: () => false },
      } as unknown as IpcContext);
      await vi.advanceTimersByTimeAsync(1_000);
    }

    it('starts it in its own board\'s first route column', async () => {
      const taskId = workflowTask('To Do');
      await runEngine();
      expect(targetsOf(taskId)).toEqual([shop.column('other', 'Planning').id]);
    });

    // The first start's move stands in for a person dragging the second card
    // to the other To Do after the pass planned its start.
    it('does not pull a card back that moved to another board\'s To Do after the pass read it', async () => {
      const first = workflowTask('To Do');
      const dragged = workflowTask('To Do');
      harness.handleTaskMove.mockImplementationOnce(async (_context: unknown, input: MoveInput) => {
        putIn(input.taskId, input.targetSwimlaneId);
        putIn(dragged, shop.column('home', 'To Do').id);
      });

      await runEngine();

      expect(targetsOf(first)).toEqual([shop.column('other', 'Planning').id]);
      // The next pass starts it on the board it is on now.
      expect(targetsOf(dragged)).toEqual([shop.column('home', 'Planning').id]);
    });
  });
});
